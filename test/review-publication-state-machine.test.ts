import { Database } from "bun:sqlite";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  canonicalPublicationIdentityV2,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationIdentityDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { migrations } from "../src/storage/schema.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { publishReview } from "../src/workers/publication.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const headSha = "a".repeat(40);
const headBSha = "e".repeat(40);
const baseSha = "b".repeat(40);
const policyDigest = "c".repeat(64);
const reviewConfigId = "d".repeat(64);
const requestEpoch = "2026-08-29T00:00:00.000Z";
const headBRequestEpoch = "2026-08-29T01:00:00.000Z";
const returnedHeadRequestEpoch = "2026-08-29T02:00:00.000Z";
const publicationReview = (target: "formal_review" | "pr_comment" = "formal_review", reviewHeadSha = headSha) => ({
  reviewId: 555,
  reviewHeadSha,
  reviewState: target === "pr_comment" ? ("COMMENTED" as const) : ("APPROVED" as const),
  submittedAt: requestEpoch,
});
const repository = {
  id: "outcomes-repo",
  provider: "github" as const,
  externalId: "acme/outcomes",
  owner: "acme",
  name: "outcomes",
  defaultBranch: "main",
  githubHost: "github.com",
  enabled: true,
  requirePassedCi: true,
  reviewConfigId,
  policyDigest,
};
const description = createDescriptionObservationV1({ title: "Publication state", body: "Exact publication authority" });
const ciFingerprint = sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status: "PASSED", running: false }));
const headBCiFingerprint = sha256Hex(
  canonicalizeJson({ headSha: headBSha.toLowerCase(), status: "PASSED", running: false }),
);
const changedCiFingerprint = sha256Hex("changed CI authorization");
const passingCiProof = {
  ciEvaluatorVersion: 1 as const,
  rollupState: "SUCCESS" as const,
  ciPolicyResult: "SATISFIED" as const,
};
const passingCiPolicy = { reviewConfigId, policyDigest, ...passingCiProof };

function nativePublicationFor(
  job: NonNullable<ReturnType<Repositories["claimNextReviewJob"]>>,
  descriptionSnapshotKey: string,
  publicationHeadSha = headSha,
) {
  const identity = {
    channel: "review" as const,
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: publicationHeadSha,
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
  const body = `native review\n${publicationMarkerV2(identity)}`;
  const nativeAuthority = {
    jobId: job.id,
    jobClaimToken: job.claimToken!,
    sourceSnapshotDigest: "1".repeat(64),
    acceptedSynthesisDigest: "2".repeat(64),
    bodyDigest: publicationBodyDigestV2(body),
  };
  return {
    input: {
      ...identity,
      body,
      nativeAuthority,
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
    },
    owner: { jobId: job.id, jobEpoch: job.evidenceEpoch!, jobClaimToken: job.claimToken! },
  };
}

function nativePublication(repositories: Repositories) {
  const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
  return nativePublicationFor(job, descriptionSnapshotKey);
}

function observeReviewHead(repositories: Repositories, headShaValue: string, epoch: string) {
  repositories.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: headShaValue,
    source: "poll",
    requestedAt: epoch,
    requestEpoch: epoch,
  });
}

function ensureHeadDescriptionSnapshot(repositories: Repositories, headShaValue: string) {
  const descriptionSnapshotKey = makeDescriptionSnapshotKey({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: headShaValue,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: headShaValue,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  return descriptionSnapshotKey;
}

function claimPassedHead(repositories: Repositories, headShaValue: string, epoch: string, fingerprint: string) {
  const descriptionSnapshotKey = ensureHeadDescriptionSnapshot(repositories, headShaValue);
  const queued = repositories.recordCiAndEnqueue(repository.id, 7, headShaValue, "PASSED", undefined, {
    ...passingCiProof,
    baseSha,
    reviewConfigId,
    policyDigest,
    requestEpoch: epoch,
    ciFingerprint: fingerprint,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  });
  if (!queued) throw new Error("expected passed-head publication admission");
  markLocalReady(repositories);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint)
    throw new Error("expected passed-head publication claim");
  return { queued, job, descriptionSnapshotKey };
}

function advanceNativeEpoch(
  repositories: Repositories,
  running?: { readonly jobId: string; readonly jobClaimToken: string },
) {
  // A claimed review keeps its epoch whatever the CI or request does. A worker
  // shutdown returns it to the queue, where newer authority is admitted into it.
  if (running !== undefined)
    expect(
      repositories.requeueInterruptedReviewJob(running.jobId, running.jobClaimToken, {
        phase: "operator",
        code: "claim_cancelled",
        reason: "review worker shutdown",
      }),
    ).toBeTrue();
  const nextRequest = "2026-08-30T00:00:00.000Z";
  repositories.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: nextRequest,
    requestEpoch: nextRequest,
  });
  repositories.recordCiAndEnqueue(
    repository.id,
    7,
    headSha,
    "PASSED",
    undefined,
    {
      baseSha,
      reviewConfigId,
      policyDigest,
      requestEpoch: nextRequest,
      // A newer request and different CI authority, same head and description.
      ciFingerprint: changedCiFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    false,
    false,
    0,
    undefined,
    passingCiPolicy,
  );
  markLocalReady(repositories);
  const next = repositories.claimNextReviewJob();
  if (!next?.claimToken || !next.evidenceEpoch) throw new Error("expected new epoch claim");
  return { jobId: next.id, jobEpoch: next.evidenceEpoch, jobClaimToken: next.claimToken, job: next };
}

function rediscoverChangedCi(repositories: Repositories, epoch = requestEpoch) {
  return repositories.recordCiAndEnqueue(
    repository.id,
    7,
    headSha,
    "PASSED",
    undefined,
    {
      baseSha,
      reviewConfigId,
      policyDigest,
      requestEpoch: epoch,
      // Changed CI authority alone must not conceal a predecessor owned by the
      // same request epoch.
      ciFingerprint: changedCiFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    false,
    false,
    0,
    undefined,
    passingCiPolicy,
  );
}

/**
 * While a same-head review POST is unresolved, changed CI authority must not
 * admit a successor: the owner row keeps its epoch and nothing new is reserved.
 */
function expectChangedCiWaitsForUnresolvedPost(
  database: ParangDatabase,
  repositories: Repositories,
  owner: { readonly jobId: string; readonly jobEpoch: string },
  epoch = requestEpoch,
) {
  markLocalReady(repositories);
  const unresolvedOwner = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    expect(rediscoverChangedCi(repositories, epoch)).toMatchObject({
      id: owner.jobId,
      state: "CANCELLED",
      evidenceEpoch: owner.jobEpoch,
    });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(unresolvedOwner);
    expect(repositories.claimNextReviewJob()).toBeNull();
  }
  expect(
    database.sqlite
      .query("SELECT count(*) AS count FROM action_reservations WHERE repository_id = ? AND pull_request_number = 7")
      .get(repository.id),
  ).toEqual({ count: 1 });
}

function admitChangedCiSuccessor(repositories: Repositories, epoch = requestEpoch) {
  const admitted = rediscoverChangedCi(repositories, epoch);
  if (!admitted) throw new Error("expected changed-CI successor admission");
  markLocalReady(repositories);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint)
    throw new Error("expected changed-CI successor claim");
  return { admitted, job };
}

for (const state of ["PENDING", "DEFERRED", "RESERVED"] as const) {
  test(`superseded native ${state} retires only under the exact current live claim`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation =
        state === "PENDING" ? null : repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (state === "DEFERRED") {
        expect(
          repositories.deferPublicationReservationV2(
            action.intentId,
            action.actionId,
            reservation!.claimToken,
            "2000-01-01T00:00:00.000Z",
            "transient preflight",
          ),
        ).toBeTrue();
      }
      expect(repositories.retireSupersededNativePublicationsV2(owner)).toBe(0);
      const next = advanceNativeEpoch(repositories, owner);
      expect(next.jobEpoch).not.toBe(owner.jobEpoch);
      for (const invalid of [
        { ...next, jobId: "foreign-owner" },
        { ...next, jobEpoch: owner.jobEpoch },
        { ...next, jobClaimToken: owner.jobClaimToken },
        { ...next, jobClaimToken: "invalid" },
      ])
        expect(repositories.retireSupersededNativePublicationsV2(invalid)).toBe(0);
      const lease = database.sqlite
        .query<{ lease_expires_at: string }, [string]>("SELECT lease_expires_at FROM review_jobs WHERE id = ?")
        .get(next.jobId)!.lease_expires_at;
      database.sqlite
        .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", next.jobId);
      expect(repositories.retireSupersededNativePublicationsV2(next)).toBe(0);
      database.sqlite.query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?").run(lease, next.jobId);
      if (reservation) {
        expect(
          repositories.fencePublicationV2({
            ...action,
            actionKey: publicationActionKeyV2(input),
            bodyDigest: input.nativeAuthority.bodyDigest,
            publisherUserId: input.publisherUserId,
            publisherHost: input.publisherHost,
            claimToken: reservation.claimToken,
            target: "formal_review",
          }),
        ).toBeFalse();
      }
      expect(repositories.retireSupersededNativePublicationsV2(next)).toBe(1);
      expect(repositories.retireSupersededNativePublicationsV2(next)).toBe(0);
      expect(
        database.sqlite
          .query(
            "SELECT state, owner_job_id, owner_job_epoch, owner_claim_token, last_error FROM action_reservations WHERE id = ?",
          )
          .get(action.actionId),
      ).toEqual({
        state: "RELEASED",
        owner_job_id: owner.jobId,
        owner_job_epoch: owner.jobEpoch,
        owner_claim_token: owner.jobClaimToken,
        last_error: "superseded_evidence_epoch",
      });
      expect(
        database.sqlite.query("SELECT state, body FROM review_publication_intents WHERE id = ?").get(action.intentId),
      ).toEqual({ state: "RELEASED", body: input.body });
    } finally {
      database.close();
    }
  });
}

test("a native post fence wins before epoch invalidation and remains reconciliation-owned", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)!;
    expect(
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(input),
        bodyDigest: input.nativeAuthority.bodyDigest,
        publisherUserId: input.publisherUserId,
        publisherHost: input.publisherHost,
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha,
        reviewConfigId,
        policyDigest,
        requestEpoch: "2026-08-30T00:00:00.000Z",
        ciFingerprint,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(repositories.retireSupersededNativePublicationsV2(owner)).toBe(0);
    expect(database.sqlite.query("SELECT evidence_epoch FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual({
      evidence_epoch: owner.jobEpoch,
    });
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
      state: "POST_FENCED",
    });
    expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBeTrue();
    expect(repositories.retireSupersededNativePublicationsV2(owner)).toBe(0);
  } finally {
    database.close();
  }
});

for (const [reconcile, target] of [
  [false, "formal_review"],
  [true, "formal_review"],
  [false, "pr_comment"],
  [true, "pr_comment"],
] as const) {
  test(`native ${target} publication completes exact owner through ${reconcile ? "reconciliation" : "confirmation"}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      expect(
        database.sqlite
          .query(
            "SELECT source_tree_id, source_snapshot_digest, accepted_synthesis_digest FROM review_publication_intents WHERE id = ?",
          )
          .get(action.intentId),
      ).toEqual({
        source_tree_id: null,
        source_snapshot_digest: input.nativeAuthority.sourceSnapshotDigest,
        accepted_synthesis_digest: input.nativeAuthority.acceptedSynthesisDigest,
      });
      expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId)).toBeNull();
      expect(
        repositories.reservePublicationIntentV2(action.intentId, action.actionId, { ...owner, jobClaimToken: "stale" }),
      ).toBeNull();
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected native reservation");
      expect(() =>
        database.sqlite
          .query("UPDATE action_reservations SET publication_protocol = 'github_review_v1' WHERE id = ?")
          .run(action.actionId),
      ).toThrow("publication protocol");
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target,
        }),
      ).toBeTrue();
      expect(
        database.sqlite.query("SELECT publication_protocol FROM action_reservations WHERE id = ?").get(action.actionId),
      ).toEqual({ publication_protocol: "github_review_v1" });
      expect(repositories.materializePublicationIntentV2(input).actionId).toBe(action.actionId);
      expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
      const invalidReviews = [
        { ...publicationReview(target), reviewId: 0 },
        { ...publicationReview(target), reviewHeadSha: baseSha },
        { ...publicationReview(target), submittedAt: "invalid" },
        {
          ...publicationReview(target),
          reviewState: target === "pr_comment" ? ("APPROVED" as const) : ("COMMENTED" as const),
        },
      ];
      if (reconcile) {
        expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, target)).toBeTrue();
        expect(repositories.retireSupersededNativePublicationsV2(owner)).toBe(0);
        expect(repositories.materializePublicationIntentV2(input).actionId).toBe(action.actionId);
        expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
        const work = repositories.claimPublicationReconciliationWork(1)[0];
        if (!work) throw new Error("expected native reconciliation work");
        expect(repositories.retireSupersededNativePublicationsV2(owner)).toBe(0);
        expect(work.publicationProtocol).toBe("github_review_v1");
        for (const review of invalidReviews) {
          expect(() =>
            repositories.applyPublicationReconciliationObservation({ ...work, observation: "MATCH", review }),
          ).toThrow("sealed native review");
          expect(
            database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId),
          ).toEqual({ state: "RECONCILING" });
        }
        expect(
          repositories.applyPublicationReconciliationObservation({
            ...work,
            observation: "MATCH",
            review: publicationReview(target),
          }),
        ).toBe("confirmed");
      } else {
        for (const review of invalidReviews) {
          expect(() => repositories.confirmPublicationPostV2({ ...action, publicationTarget: target, review })).toThrow(
            "sealed native review",
          );
          expect(
            database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId),
          ).toEqual({ state: "POST_FENCED" });
        }
        expect(
          repositories.confirmPublicationPostV2({
            ...action,
            publicationTarget: target,
            review: publicationReview(target),
          }),
        ).toBeTrue();
      }
      expect(repositories.retireSupersededNativePublicationsV2(owner)).toBe(0);
      expect(database.sqlite.query("SELECT state, claim_token FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(
        { state: "COMPLETED", claim_token: null },
      );
      expect(database.sqlite.query("SELECT state FROM review_runs WHERE id = ?").get(owner.jobClaimToken)).toEqual({
        state: "COMPLETED",
      });
      expect(repositories.dashboardReviewExecutions()).toMatchObject([
        {
          jobId: owner.jobId,
          outcomeCode: reconcile ? "publication_reconciled" : "publication_confirmed",
          summary: "Review submitted to GitHub.",
          result: {
            reviewState: publicationReview(target).reviewState,
            headSha,
            submittedAt: requestEpoch,
            reviewUrl: "https://github.com/acme/outcomes/pull/7#pullrequestreview-555",
          },
        },
      ]);
    } finally {
      database.close();
    }
  });
}

for (const reconcile of [false, true]) {
  test(`native ${reconcile ? "reconciliation" : "confirmation"} preserves a later same-head request epoch`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)!;
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      const newerRequest = new Date(Date.parse(requestEpoch) + 1_000).toISOString();
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "webhook",
        requestedAt: newerRequest,
        requestEpoch: newerRequest,
      });
      const review = { ...publicationReview(), submittedAt: new Date(Date.parse(requestEpoch) + 2_000).toISOString() };
      let settle: () => unknown;
      if (reconcile) {
        expect(
          repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review"),
        ).toBeTrue();
        repositories.cancelReviewJob(owner.jobId, owner.jobClaimToken, "publication_ambiguous");
        const work = repositories.claimPublicationReconciliationWork(1)[0]!;
        settle = () =>
          repositories.applyPublicationReconciliationObservation({ ...work, observation: "MATCH", review });
      } else
        settle = () => repositories.confirmPublicationPostV2({ ...action, publicationTarget: "formal_review", review });
      // A snapshot failure must roll back the publication fence settlement too.
      database.sqlite.exec(
        "CREATE TRIGGER reject_completion_snapshot BEFORE INSERT ON completed_review_snapshots BEGIN SELECT RAISE(ABORT, 'injected snapshot failure'); END",
      );
      expect(settle).toThrow("injected snapshot failure");
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: reconcile ? "RECONCILING" : "POST_FENCED",
      });
      expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
      database.sqlite.exec("DROP TRIGGER reject_completion_snapshot");
      expect(settle()).toBe(reconcile ? "confirmed" : true);
      // No production callback/remote refresh runs here: this is the state a
      // restarted worker sees immediately after the settlement transaction.
      expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([{ submittedAt: review.submittedAt }]);
      expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([{ requestEpoch: requestEpoch }]);
      expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([{ requestEpoch: newerRequest }]);
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        {
          baseSha,
          reviewConfigId,
          policyDigest,
          requestEpoch: newerRequest,
          ciFingerprint,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        },
        false,
        false,
        0,
        undefined,
        passingCiPolicy,
      );
      const successor = repositories.claimNextReviewJob();
      expect(successor?.requestEpoch).toBe(newerRequest);
    } finally {
      database.close();
    }
  });
}

for (const reconcile of [false, true]) {
  test(`native ${reconcile ? "reconciliation" : "confirmation"} settles the same-head request its fence observed`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      // The newer same-head request is projected before the POST fence while
      // the admitted attempt keeps its original request epoch.
      const newerRequest = new Date(Date.parse(requestEpoch) + 1_000).toISOString();
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "webhook",
        requestedAt: newerRequest,
        requestEpoch: newerRequest,
      });
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)!;
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      const review = { ...publicationReview(), submittedAt: new Date(Date.parse(requestEpoch) + 2_000).toISOString() };
      if (reconcile) {
        expect(
          repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review"),
        ).toBeTrue();
        repositories.cancelReviewJob(owner.jobId, owner.jobClaimToken, "publication_ambiguous");
        const work = repositories.claimPublicationReconciliationWork(1)[0]!;
        expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: "MATCH", review })).toBe(
          "confirmed",
        );
      } else
        expect(
          repositories.confirmPublicationPostV2({ ...action, publicationTarget: "formal_review", review }),
        ).toBeTrue();
      // The completion still names the admitted epoch, but the review also
      // consumed the projection that was current when it was posted.
      expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([{ requestEpoch }]);
      expect(
        database.sqlite
          .query("SELECT request_epoch, cleared_reason FROM review_requests WHERE repository_id = ?")
          .all(repository.id),
      ).toEqual([{ request_epoch: newerRequest, cleared_reason: "review_submitted" }]);
      // A changed description under that answered request admits no successor.
      const edited = createDescriptionObservationV1({ title: "Review fixture", body: "Edited after publication" });
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: edited.observedDescriptionDigest,
        projectionDigest: edited.projection.projectionDigest,
        projection: edited.projection,
      });
      expect(
        repositories.recordCiAndEnqueue(
          repository.id,
          7,
          headSha,
          "PASSED",
          undefined,
          {
            baseSha,
            reviewConfigId,
            policyDigest,
            requestEpoch: newerRequest,
            ciFingerprint,
            observedDescriptionDigest: edited.observedDescriptionDigest,
            projectionDigest: edited.projection.projectionDigest,
          },
          false,
          false,
          0,
          undefined,
          passingCiPolicy,
        ),
      ).toBeNull();
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      database.close();
    }
  });
}

for (const priorCi of ["PENDING", "FAILED"] as const) {
  test(`a same-head re-request keeps the running attempt whose passed CI followed ${priorCi} CI`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job } = setupPublicationAuthority(repositories, priorCi);
      const jobRow = () =>
        database.sqlite.query("SELECT state, request_epoch, evidence_epoch FROM review_jobs WHERE id = ?").get(job.id);
      // The request is re-added at the same head before any CI rediscovery of
      // the admitted request: the claim holds the raw passed fingerprint
      // while admission binds it to the earlier revocation.
      const newerRequest = new Date(Date.parse(requestEpoch) + 60_000).toISOString();
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt: newerRequest,
      });
      const rediscover = (fingerprint: string) =>
        repositories.recordCiAndEnqueue(
          repository.id,
          7,
          headSha,
          "PASSED",
          undefined,
          {
            baseSha,
            reviewConfigId,
            policyDigest,
            requestEpoch: newerRequest,
            ciFingerprint: fingerprint,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
          },
          false,
          false,
          0,
          undefined,
          passingCiPolicy,
        );
      // A genuinely different CI authorization keeps the claimed attempt too:
      // it is the analysis of this head, and its row stays as claimed.
      for (const fingerprint of [ciFingerprint, ciFingerprint, changedCiFingerprint]) {
        expect(rediscover(fingerprint)).toMatchObject({
          id: job.id,
          state: "RUNNING",
          requestEpoch,
          evidenceEpoch: job.evidenceEpoch,
        });
        expect(repositories.hasLiveReviewClaim(job.id, job.claimToken!)).toBeTrue();
        expect(jobRow()).toEqual({ state: "RUNNING", request_epoch: requestEpoch, evidence_epoch: job.evidenceEpoch });
      }
    } finally {
      database.close();
    }
  });
}

for (const priorCi of ["PENDING", "FAILED"] as const)
  for (const rediscovered of ["the admitted request", "a newer same-head request"] as const)
    test(`a claimed attempt still fences after passed CI that followed ${priorCi} CI is rediscovered for ${rediscovered}`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories, priorCi);
        const liveRequest =
          rediscovered === "the admitted request"
            ? requestEpoch
            : new Date(Date.parse(requestEpoch) + 60_000).toISOString();
        if (liveRequest !== requestEpoch)
          repositories.upsertReviewRequest({
            requestAuthority: "assignment",
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            source: "poll",
            requestedAt: liveRequest,
          });
        // The worker holds the identity its claim sealed. An ordinary CI poll
        // of the same authorization during the run must leave the job row
        // naming that identity, or the exact-owner checks refuse to publish.
        for (let attempt = 0; attempt < 2; attempt += 1)
          expect(
            repositories.recordCiAndEnqueue(
              repository.id,
              7,
              headSha,
              "PASSED",
              undefined,
              {
                baseSha,
                reviewConfigId,
                policyDigest,
                requestEpoch: liveRequest,
                ciFingerprint,
                observedDescriptionDigest: description.observedDescriptionDigest,
                projectionDigest: description.projection.projectionDigest,
              },
              false,
              false,
              0,
              undefined,
              passingCiPolicy,
            ),
          ).toMatchObject({
            id: job.id,
            state: "RUNNING",
            requestEpoch,
            evidenceEpoch: job.evidenceEpoch,
            ciFingerprint: job.ciFingerprint,
          });
        expect(
          database.sqlite
            .query("SELECT state, request_epoch, evidence_epoch, ci_fingerprint FROM review_jobs WHERE id = ?")
            .get(job.id),
        ).toEqual({
          state: "RUNNING",
          request_epoch: requestEpoch,
          evidence_epoch: job.evidenceEpoch!,
          ci_fingerprint: job.ciFingerprint!,
        });
        const { input, owner } = nativePublicationFor(job, descriptionSnapshotKey);
        const action = repositories.materializePublicationIntentV2(input);
        const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
        if (!reservation) throw new Error("expected native reservation");
        expect(
          repositories.fencePublicationV2({
            ...action,
            actionKey: publicationActionKeyV2(input),
            bodyDigest: input.nativeAuthority.bodyDigest,
            publisherUserId: input.publisherUserId,
            publisherHost: input.publisherHost,
            claimToken: reservation.claimToken,
            target: "formal_review",
          }),
        ).toBeTrue();
        expect(
          repositories.confirmPublicationPostV2({
            ...action,
            publicationTarget: "formal_review",
            review: { ...publicationReview(), submittedAt: new Date(Date.parse(liveRequest) + 1_000).toISOString() },
          }),
        ).toBeTrue();
        expect(
          database.sqlite.query("SELECT state, publication_target FROM action_reservations ORDER BY created_at").all(),
        ).toEqual([{ state: "CONFIRMED", publication_target: "formal_review" }]);
        // The one review answered the request its fence observed.
        expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      } finally {
        database.close();
      }
    });

test("same-head pre-fence request waits for ambiguous publication settlement before admission", () => {
  const database = new ParangDatabase(":memory:");
  const clock = Date.now();
  setSystemTime(clock);
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const newerRequest = new Date(clock + 1_000).toISOString();
    // The newer same-head request is observed before the prior POST fence.
    // It is projection evidence only; it must not steal the unresolved action.
    setSystemTime(clock + 1_000);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: newerRequest,
      requestEpoch: newerRequest,
    });
    setSystemTime(clock + 2_000);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected native reservation");
    expect(
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(input),
        bodyDigest: input.nativeAuthority.bodyDigest,
        publisherUserId: input.publisherUserId,
        publisherHost: input.publisherHost,
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBeTrue();
    repositories.cancelReviewJob(owner.jobId, owner.jobClaimToken, "publication_ambiguous");
    const original = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId);
    expect(original).toMatchObject({
      state: "CANCELLED",
      evidence_epoch: owner.jobEpoch,
      request_epoch: requestEpoch,
    });
    const replayIdentity = {
      baseSha,
      reviewConfigId,
      policyDigest,
      requestEpoch: newerRequest,
      ciFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    // Repeated automatic CI rediscovery of the newer request must leave the
    // unresolved publication's owner row and epoch untouched.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const replay = repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        replayIdentity,
        false,
        false,
        0,
        undefined,
        passingCiPolicy,
      );
      expect(replay).toMatchObject({
        id: owner.jobId,
        state: "CANCELLED",
        evidenceEpoch: owner.jobEpoch,
        requestEpoch,
      });
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(original);
      expect(repositories.claimNextReviewJob()).toBeNull();
    }
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
      state: "AMBIGUOUS",
    });
    expect(
      database.sqlite
        .query("SELECT count(*) AS count FROM action_reservations WHERE repository_id = ? AND pull_request_number = 7")
        .get(repository.id),
    ).toEqual({ count: 1 });
    // Only the absence settlement releases the newer request for admission.
    const first = repositories.claimPublicationReconciliationWork(1)[0];
    if (!first) throw new Error("expected first reconciliation claim");
    expect(repositories.applyPublicationReconciliationObservation({ ...first, observation: "NOT_OBSERVED" })).toBe(
      "inconclusive",
    );
    // The repeated absence observation is only claimable after the quiescence window.
    setSystemTime(clock + 902_000);
    const second = repositories.claimPublicationReconciliationWork(1)[0];
    if (!second) throw new Error("expected second reconciliation claim");
    expect(repositories.applyPublicationReconciliationObservation({ ...second, observation: "NOT_OBSERVED" })).toBe(
      "absent",
    );
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
      state: "ABSENT",
    });
    const admitted = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      replayIdentity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(admitted).toMatchObject({ id: owner.jobId, state: "QUEUED", requestEpoch: newerRequest });
    expect(admitted?.evidenceEpoch).not.toBe(owner.jobEpoch);
    markLocalReady(repositories);
    const claimed = repositories.claimNextReviewJob();
    expect(claimed?.id).toBe(owner.jobId);
    expect(claimed?.requestEpoch).toBe(newerRequest);
  } finally {
    setSystemTime();
    database.close();
  }
});

test("confirmed COMMENT cannot be replayed by a stale pre-fence same-head request", () => {
  const database = new ParangDatabase(":memory:");
  const clock = Date.now();
  setSystemTime(clock);
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const newerRequest = new Date(clock + 1_000).toISOString();
    // The newer same-head request is projected before the COMMENT POST fence.
    setSystemTime(clock + 1_000);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: newerRequest,
      requestEpoch: newerRequest,
    });
    setSystemTime(clock + 2_000);
    const action = repositories.materializePublicationIntentV2(input);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected native reservation");
    expect(
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(input),
        bodyDigest: input.nativeAuthority.bodyDigest,
        publisherUserId: input.publisherUserId,
        publisherHost: input.publisherHost,
        claimToken: reservation.claimToken,
        target: "pr_comment",
      }),
    ).toBeTrue();
    expect(
      repositories.confirmPublicationPostV2({
        ...action,
        publicationTarget: "pr_comment",
        review: { ...publicationReview("pr_comment"), submittedAt: new Date(clock + 2_500).toISOString() },
      }),
    ).toBeTrue();
    const original = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId);
    expect(original).toMatchObject({
      state: "COMPLETED",
      completion_code: "completed_publication",
      evidence_epoch: owner.jobEpoch,
      request_epoch: requestEpoch,
    });
    const replayIdentity = {
      baseSha,
      reviewConfigId,
      policyDigest,
      requestEpoch: newerRequest,
      ciFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    // The confirmed COMMENT consumed the request its fence observed.
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    // Repeated automatic CI rediscovery of the stale pre-fence request must
    // not requeue the confirmed COMMENT or manufacture a successor run.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const replay = repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        replayIdentity,
        false,
        false,
        0,
        undefined,
        passingCiPolicy,
      );
      expect(replay).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(original);
      expect(repositories.claimNextReviewJob()).toBeNull();
    }
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
      state: "CONFIRMED",
    });
    expect(
      database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(action.intentId),
    ).toEqual({ state: "CONFIRMED" });
    // A genuinely later request observed after the fence remains admissible.
    const laterRequest = new Date(clock + 3_000).toISOString();
    setSystemTime(clock + 3_000);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: laterRequest,
      requestEpoch: laterRequest,
    });
    const admitted = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      {
        ...replayIdentity,
        requestEpoch: laterRequest,
      },
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(admitted).toMatchObject({ id: owner.jobId, state: "QUEUED", requestEpoch: laterRequest });
    expect(admitted?.evidenceEpoch).not.toBe(owner.jobEpoch);
    markLocalReady(repositories);
    const claimed = repositories.claimNextReviewJob();
    expect(claimed?.id).toBe(owner.jobId);
    expect(claimed?.requestEpoch).toBe(laterRequest);
  } finally {
    setSystemTime();
    database.close();
  }
});

for (const predecessorOutcome of ["MATCH", "ABSENT"] as const) {
  test(`changed-CI same-request successor waits for the unresolved predecessor and ${predecessorOutcome === "MATCH" ? "is not admitted" : "can fence"} after predecessor ${predecessorOutcome}`, () => {
    const database = new ParangDatabase(":memory:");
    const clock = Date.now();
    setSystemTime(clock);
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected predecessor reservation");
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBeTrue();
      repositories.cancelReviewJob(owner.jobId, owner.jobClaimToken, "publication_ambiguous");
      // Changed CI authority does not admit a successor while the predecessor
      // remains ambiguous: there is no second analysis and no second reservation.
      expectChangedCiWaitsForUnresolvedPost(database, repositories, owner);
      const work = repositories.claimPublicationReconciliationWork(1)[0];
      if (!work) throw new Error("expected predecessor reconciliation");
      if (predecessorOutcome === "MATCH") {
        expect(
          repositories.applyPublicationReconciliationObservation({
            ...work,
            observation: "MATCH",
            review: publicationReview(),
          }),
        ).toBe("confirmed");
        expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, requestEpoch)).toBeTrue();
        expect(
          database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId),
        ).toEqual({ state: "CONFIRMED" });
        // The confirmed predecessor answers the same request, so the changed
        // CI authority that waited buys no successor and no second POST.
        expect(rediscoverChangedCi(repositories)).toBeNull();
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(
          database.sqlite.query("SELECT state, evidence_epoch FROM review_jobs WHERE id = ?").get(owner.jobId),
        ).toEqual({ state: "COMPLETED", evidence_epoch: owner.jobEpoch });
        expect(
          database.sqlite
            .query(
              "SELECT count(*) AS count FROM action_reservations WHERE repository_id = ? AND pull_request_number = 7",
            )
            .get(repository.id),
        ).toEqual({ count: 1 });
        return;
      } else {
        expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: "NOT_OBSERVED" })).toBe(
          "inconclusive",
        );
        // The repeated absence observation is only claimable after the quiescence window.
        database.sqlite
          .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
          .run(new Date(clock - 900_000).toISOString(), action.actionId);
        const second = repositories.claimPublicationReconciliationWork(1)[0];
        if (!second) throw new Error("expected repeated predecessor observation");
        expect(repositories.applyPublicationReconciliationObservation({ ...second, observation: "NOT_OBSERVED" })).toBe(
          "absent",
        );
        expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, requestEpoch)).toBeFalse();
      }
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: "ABSENT",
      });
      // The predecessor is proven absent, so the changed CI authority that
      // waited is admitted by ordinary rediscovery under the same request epoch.
      const { job } = admitChangedCiSuccessor(repositories);
      expect(job.id).toBe(owner.jobId);
      expect(job.requestEpoch).toBe(requestEpoch);
      expect(job.evidenceEpoch).not.toBe(owner.jobEpoch);
      const { input: successorInput, owner: successorOwner } = nativePublicationFor(
        job,
        makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
        }),
      );
      const successorAction = repositories.materializePublicationIntentV2(successorInput);
      const successorReservation = repositories.reservePublicationIntentV2(
        successorAction.intentId,
        successorAction.actionId,
        successorOwner,
      );
      if (!successorReservation) throw new Error("expected successor reservation");
      expect(
        repositories.fencePublicationV2({
          ...successorAction,
          actionKey: publicationActionKeyV2(successorInput),
          bodyDigest: successorInput.nativeAuthority.bodyDigest,
          publisherUserId: successorInput.publisherUserId,
          publisherHost: successorInput.publisherHost,
          claimToken: successorReservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(
        database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(successorAction.actionId),
      ).toEqual({ state: "POST_FENCED" });
    } finally {
      setSystemTime();
      database.close();
    }
  });
}

test("changed-CI successor for a newer request epoch waits for the unresolved predecessor and fences after its MATCH", () => {
  const database = new ParangDatabase(":memory:");
  const clock = Date.now();
  setSystemTime(clock);
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected predecessor reservation");
    expect(
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(input),
        bodyDigest: input.nativeAuthority.bodyDigest,
        publisherUserId: input.publisherUserId,
        publisherHost: input.publisherHost,
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBeTrue();
    repositories.cancelReviewJob(owner.jobId, owner.jobClaimToken, "publication_ambiguous");
    // A newer request with changed CI authority is still a successor of the
    // unresolved POST: it waits instead of analyzing against a closed fence.
    const newerRequest = "2026-08-30T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: newerRequest,
      requestEpoch: newerRequest,
    });
    expectChangedCiWaitsForUnresolvedPost(database, repositories, owner, newerRequest);
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    if (!work) throw new Error("expected predecessor reconciliation");
    expect(
      repositories.applyPublicationReconciliationObservation({
        ...work,
        observation: "MATCH",
        review: publicationReview(),
      }),
    ).toBe("confirmed");
    const { job } = advanceNativeEpoch(repositories);
    expect(job.requestEpoch).toBe(newerRequest);
    const { input: successorInput, owner: successorOwner } = nativePublicationFor(
      job,
      makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
    );
    const successorAction = repositories.materializePublicationIntentV2(successorInput);
    const successorReservation = repositories.reservePublicationIntentV2(
      successorAction.intentId,
      successorAction.actionId,
      successorOwner,
    );
    if (!successorReservation) throw new Error("expected successor reservation");
    // The changed-CI successor answers a newer request epoch, so the
    // predecessor's exact completion must not close its publication fence.
    expect(
      repositories.fencePublicationV2({
        ...successorAction,
        actionKey: publicationActionKeyV2(successorInput),
        bodyDigest: successorInput.nativeAuthority.bodyDigest,
        publisherUserId: successorInput.publisherUserId,
        publisherHost: successorInput.publisherHost,
        claimToken: successorReservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(
      database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(successorAction.actionId),
    ).toEqual({ state: "POST_FENCED" });
  } finally {
    setSystemTime();
    database.close();
  }
});

test("confirmed native publication answers a pre-fence same-head request despite changed-CI rediscovery", () => {
  const database = new ParangDatabase(":memory:");
  const clock = Date.now();
  setSystemTime(clock);
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    // R2 is projected at the exact millisecond of the predecessor POST fence.
    // Wall-clock ordering alone cannot place it, so the fence's own captured
    // projection is the only durable ordering evidence.
    const newerRequest = new Date(clock).toISOString();
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: newerRequest,
      requestEpoch: newerRequest,
    });
    const action = repositories.materializePublicationIntentV2(input);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected native reservation");
    expect(
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(input),
        bodyDigest: input.nativeAuthority.bodyDigest,
        publisherUserId: input.publisherUserId,
        publisherHost: input.publisherHost,
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(
      database.sqlite
        .query<{ projected: string | null }, [string]>(
          "SELECT json_extract(detail_json, '$.projectedRequestEpochAtFence') AS projected FROM action_reservations WHERE id = ?",
        )
        .get(action.actionId),
    ).toEqual({ projected: newerRequest });
    // A delayed same-head withdrawal followed by the identical redelivery
    // restores the request at a later local clock: observed_at moves forward
    // while the request epoch itself is unchanged.
    setSystemTime(clock + 1_000);
    repositories.clearReviewRequest(repository.id, 7, "delayed_same_head_withdrawal", headSha);
    setSystemTime(clock + 2_000);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: newerRequest,
      requestEpoch: newerRequest,
    });
    const restored = database.sqlite
      .query<{ request_epoch: string | null; observed_at: string }, [string]>(
        "SELECT request_epoch, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = 7",
      )
      .get(repository.id);
    const predecessorFence = database.sqlite
      .query<{ post_fenced_at: string | null }, [string]>("SELECT post_fenced_at FROM action_reservations WHERE id = ?")
      .get(action.actionId);
    expect(restored).toEqual({
      request_epoch: newerRequest,
      observed_at: new Date(clock + 2_000).toISOString(),
    });
    expect(Date.parse(restored!.observed_at)).toBeGreaterThan(Date.parse(predecessorFence!.post_fenced_at!));
    setSystemTime(clock + 3_000);
    // The exact confirmed POST was submitted after the newer request epoch and
    // after the fence, so it answers that request while retaining R1 identity.
    const review = { ...publicationReview(), submittedAt: new Date(clock + 2_500).toISOString() };
    expect(repositories.confirmPublicationPostV2({ ...action, publicationTarget: "formal_review", review })).toBeTrue();
    const completedJob = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId);
    expect(completedJob).toMatchObject({
      state: "COMPLETED",
      completion_code: "completed_publication",
      evidence_epoch: owner.jobEpoch,
      request_epoch: requestEpoch,
    });
    expect(
      database.sqlite
        .query(
          "SELECT state, evidence_epoch, request_epoch, ci_fingerprint, outcome_code FROM review_runs WHERE id = ?",
        )
        .get(owner.jobClaimToken),
    ).toEqual({
      state: "COMPLETED",
      evidence_epoch: owner.jobEpoch,
      request_epoch: requestEpoch,
      ci_fingerprint: input.ciFingerprint,
      outcome_code: "publication_confirmed",
    });
    // The completed snapshot answers R1 only, so generic effective-review
    // authority cannot explain the changed-CI replay rejection below.
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, newerRequest)).toBeFalse();
    // The snapshot's own request epoch does not name the newer projection;
    // the durable confirmed fence proves it answered, and settles it. The
    // delayed restoration moved observed_at past the fence without changing R2.
    expect(
      database.sqlite
        .query("SELECT request_epoch, observed_at, cleared_reason FROM review_requests WHERE repository_id = ?")
        .all(repository.id),
    ).toEqual([
      {
        request_epoch: newerRequest,
        observed_at: new Date(clock + 2_000).toISOString(),
        cleared_reason: "review_submitted",
      },
    ]);
    setSystemTime(clock + 4_000);
    // Changed CI authority alone must not admit a replacement for a request the
    // confirmed native publication already answered.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const replay = repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        {
          baseSha,
          reviewConfigId,
          policyDigest,
          requestEpoch: newerRequest,
          ciFingerprint: changedCiFingerprint,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        },
        false,
        false,
        0,
        undefined,
        passingCiPolicy,
      );
      expect(replay).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(completedJob);
      expect(repositories.claimNextReviewJob()).toBeNull();
    }
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
      state: "CONFIRMED",
    });
    expect(
      database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(action.intentId),
    ).toEqual({ state: "CONFIRMED" });
    // A verified same-head withdrawal followed by an identical redelivery
    // restores R2 alone. The fence keeps its own captured projection, so
    // restoration neither rewrites nor extends what the confirmed POST owns.
    setSystemTime(clock + 5_000);
    repositories.clearReviewRequest(repository.id, 7, "verified_same_head_withdrawal", headSha);
    setSystemTime(clock + 6_000);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: newerRequest,
      requestEpoch: newerRequest,
    });
    expect(
      database.sqlite
        .query<{ request_epoch: string | null; observed_at: string; cleared_at: string | null }, [string]>(
          "SELECT request_epoch, observed_at, cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(repository.id),
    ).toEqual({
      request_epoch: newerRequest,
      observed_at: new Date(clock + 6_000).toISOString(),
      cleared_at: null,
    });
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([
      { requestEpoch: newerRequest, observedAt: new Date(clock + 6_000).toISOString() },
    ]);
    expect(
      database.sqlite
        .query<{ projected: string | null; state: string }, [string]>(
          "SELECT json_extract(detail_json, '$.projectedRequestEpochAtFence') AS projected, state FROM action_reservations WHERE id = ?",
        )
        .get(action.actionId),
    ).toEqual({ projected: newerRequest, state: "CONFIRMED" });
    setSystemTime(clock + 7_000);
    // The restored request still names the exact identity the confirmed POST
    // answered, so changed CI on that identity stays covered.
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        {
          baseSha,
          reviewConfigId,
          policyDigest,
          requestEpoch: newerRequest,
          ciFingerprint: changedCiFingerprint,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        },
        false,
        false,
        0,
        undefined,
        passingCiPolicy,
      ),
    ).toMatchObject({ id: owner.jobId, state: "COMPLETED", evidenceEpoch: owner.jobEpoch, requestEpoch });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(completedJob);
    expect(repositories.claimNextReviewJob()).toBeNull();
    // A genuinely changed base on the same head is a different review
    // identity: normal CI admission queues and claims it under the restored
    // request while the confirmed owner row is left untouched.
    const changedBaseSha = "e".repeat(40);
    const changedBaseCiFingerprint = sha256Hex("changed base CI authorization");
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha: changedBaseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    setSystemTime(clock + 8_000);
    const changedBaseJob = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha: changedBaseSha,
        reviewConfigId,
        policyDigest,
        requestEpoch: newerRequest,
        ciFingerprint: changedBaseCiFingerprint,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(changedBaseJob).toMatchObject({
      baseSha: changedBaseSha,
      reviewConfigId,
      policyDigest,
      state: "QUEUED",
      requestEpoch: newerRequest,
      ciFingerprint: changedBaseCiFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      requestAuthority: "assignment",
    });
    expect(changedBaseJob!.evidenceEpoch).not.toBe(owner.jobEpoch);
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: changedBaseJob!.id,
      baseSha: changedBaseSha,
      state: "RUNNING",
      requestEpoch: newerRequest,
      ciFingerprint: changedBaseCiFingerprint,
    });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(completedJob);
  } finally {
    setSystemTime();
    database.close();
  }
});

for (const predecessorOutcome of ["MATCH", "ABSENT"] as const) {
  test(`changed-CI successor for a pre-fence newer request waits for the unresolved predecessor and ${predecessorOutcome === "MATCH" ? "is not admitted" : "can fence"} after predecessor ${predecessorOutcome}`, () => {
    const database = new ParangDatabase(":memory:");
    const clock = Date.now();
    setSystemTime(clock);
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected predecessor reservation");
      // R2 is projected at the exact millisecond of the predecessor fence so
      // only the fence's captured projection can order the two observations.
      const newerRequest = new Date(clock).toISOString();
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "webhook",
        requestedAt: newerRequest,
        requestEpoch: newerRequest,
      });
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(
        database.sqlite
          .query<{ projected: string | null }, [string]>(
            "SELECT json_extract(detail_json, '$.projectedRequestEpochAtFence') AS projected FROM action_reservations WHERE id = ?",
          )
          .get(action.actionId),
      ).toEqual({ projected: newerRequest });
      // The ambiguous settlement writes its own detail object; the captured
      // projection must survive it.
      expect(
        repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review", {
          transport: "same_tick_fence",
        }),
      ).toBeTrue();
      repositories.cancelReviewJob(owner.jobId, owner.jobClaimToken, "publication_ambiguous");
      // A delayed withdrawal followed by the identical same-head redelivery
      // restores the projection at a later local clock: observed_at advances
      // while the request epoch does not.
      setSystemTime(clock + 1_000);
      repositories.clearReviewRequest(repository.id, 7, "delayed_same_head_withdrawal", headSha);
      setSystemTime(clock + 2_000);
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "webhook",
        requestedAt: newerRequest,
        requestEpoch: newerRequest,
      });
      const restored = database.sqlite
        .query<{ request_epoch: string | null; observed_at: string }, [string]>(
          "SELECT request_epoch, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(repository.id);
      const predecessorFence = database.sqlite
        .query<{ post_fenced_at: string | null }, [string]>(
          "SELECT post_fenced_at FROM action_reservations WHERE id = ?",
        )
        .get(action.actionId);
      expect(restored).toEqual({
        request_epoch: newerRequest,
        observed_at: new Date(clock + 2_000).toISOString(),
      });
      expect(Date.parse(restored!.observed_at)).toBeGreaterThan(Date.parse(predecessorFence!.post_fenced_at!));
      setSystemTime(clock + 3_000);
      // Changed CI authority for the newer projected request does not admit a
      // successor while the predecessor publication remains unresolved.
      expectChangedCiWaitsForUnresolvedPost(database, repositories, owner, newerRequest);
      const work = repositories.claimPublicationReconciliationWork(1)[0];
      if (!work) throw new Error("expected predecessor reconciliation");
      if (predecessorOutcome === "MATCH") {
        // An unconfirmed absence rewrites the ambiguous action detail; MATCH
        // must still read the fence's captured projection and own the
        // identical restored R2.
        expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: "NOT_OBSERVED" })).toBe(
          "inconclusive",
        );
        database.sqlite
          .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
          .run(new Date(clock - 900_000).toISOString(), action.actionId);
        const second = repositories.claimPublicationReconciliationWork(1)[0];
        if (!second) throw new Error("expected predecessor match claim");
        expect(
          repositories.applyPublicationReconciliationObservation({
            ...second,
            observation: "MATCH",
            // The confirmed POST landed after the same-tick projected request.
            review: { ...publicationReview(), submittedAt: new Date(clock + 2_500).toISOString() },
          }),
        ).toBe("confirmed");
        expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, requestEpoch)).toBeTrue();
        expect(
          database.sqlite
            .query<{ projected: string | null }, [string]>(
              "SELECT json_extract(detail_json, '$.projectedRequestEpochAtFence') AS projected FROM action_reservations WHERE id = ?",
            )
            .get(action.actionId),
        ).toEqual({ projected: newerRequest });
      } else {
        expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: "NOT_OBSERVED" })).toBe(
          "inconclusive",
        );
        // The repeated absence observation is only claimable after the quiescence window.
        database.sqlite
          .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
          .run(new Date(clock - 900_000).toISOString(), action.actionId);
        const second = repositories.claimPublicationReconciliationWork(1)[0];
        if (!second) throw new Error("expected repeated predecessor observation");
        expect(repositories.applyPublicationReconciliationObservation({ ...second, observation: "NOT_OBSERVED" })).toBe(
          "absent",
        );
        expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, requestEpoch)).toBeFalse();
      }
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: predecessorOutcome === "MATCH" ? "CONFIRMED" : "ABSENT",
      });
      const predecessorRun = () =>
        database.sqlite
          .query("SELECT state, evidence_epoch, request_epoch, ci_fingerprint FROM review_runs WHERE id = ?")
          .get(owner.jobClaimToken);
      if (predecessorOutcome === "MATCH") {
        // A confirmed predecessor that answers the projected newer request
        // denies the automatic successor at admission: the changed CI authority
        // that waited cannot replace the completed owner or buy a second POST.
        const completedJob = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId);
        expect(completedJob).toMatchObject({
          state: "COMPLETED",
          evidence_epoch: owner.jobEpoch,
          request_epoch: requestEpoch,
        });
        // Confirmation settled the request projection its fence observed, so
        // rediscovery has no open request to admit under and returns nothing.
        expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect(rediscoverChangedCi(repositories, newerRequest)).toBeNull();
          expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(
            completedJob,
          );
          expect(repositories.claimNextReviewJob()).toBeNull();
        }
        expect(predecessorRun()).toEqual({
          state: "COMPLETED",
          evidence_epoch: owner.jobEpoch,
          request_epoch: requestEpoch,
          ci_fingerprint: input.ciFingerprint,
        });
        expect(
          database.sqlite
            .query(
              "SELECT count(*) AS count FROM action_reservations WHERE repository_id = ? AND pull_request_number = 7",
            )
            .get(repository.id),
        ).toEqual({ count: 1 });
        return;
      }
      // The predecessor is proven absent, so ordinary rediscovery admits the
      // changed CI authority that waited, for the newer projected request.
      const { job } = admitChangedCiSuccessor(repositories, newerRequest);
      expect(job.requestEpoch).toBe(newerRequest);
      expect(job.evidenceEpoch).not.toBe(owner.jobEpoch);
      // Re-admission replaces only the mutable job epoch; the sealed predecessor
      // run and its CI authorization keep their exact R1 identity.
      expect(predecessorRun()).toEqual({
        state: "FAILED",
        evidence_epoch: owner.jobEpoch,
        request_epoch: requestEpoch,
        ci_fingerprint: input.ciFingerprint,
      });
      expect(
        database.sqlite
          .query("SELECT evidence_epoch, request_epoch, ci_fingerprint FROM review_jobs WHERE id = ?")
          .get(owner.jobId),
      ).toEqual({
        evidence_epoch: job.evidenceEpoch,
        request_epoch: newerRequest,
        ci_fingerprint: job.ciFingerprint,
      });
      const { input: successorInput, owner: successorOwner } = nativePublicationFor(
        job,
        makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
        }),
      );
      expect(successorInput.requestEpoch).toBe(newerRequest);
      const successorAction = repositories.materializePublicationIntentV2(successorInput);
      const successorReservation = repositories.reservePublicationIntentV2(
        successorAction.intentId,
        successorAction.actionId,
        successorOwner,
      );
      if (!successorReservation) throw new Error("expected successor reservation");
      expect(
        repositories.fencePublicationV2({
          ...successorAction,
          actionKey: publicationActionKeyV2(successorInput),
          bodyDigest: successorInput.nativeAuthority.bodyDigest,
          publisherUserId: successorInput.publisherUserId,
          publisherHost: successorInput.publisherHost,
          claimToken: successorReservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(
        database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(successorAction.actionId),
      ).toEqual({ state: "POST_FENCED" });
      expect(
        database.sqlite
          .query("SELECT state FROM review_publication_intents WHERE id = ?")
          .get(successorAction.intentId),
      ).toEqual({ state: "ACTIVE" });
    } finally {
      setSystemTime();
      database.close();
    }
  });
}

for (const settledState of ["CONFIRMED", "ABSENT"] as const) {
  test(`settled ${settledState} from an older native epoch does not block a fresh manual retry`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)!;
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      if (settledState === "CONFIRMED") {
        expect(
          repositories.confirmPublicationPostV2({
            ...action,
            publicationTarget: "formal_review",
            review: publicationReview(),
          }),
        ).toBeTrue();
      } else {
        const clock = Date.now();
        setSystemTime(clock);
        expect(
          repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review"),
        ).toBeTrue();
        const first = repositories.claimPublicationReconciliationWork(1)[0];
        if (!first) throw new Error("expected first reconciliation claim");
        expect(repositories.applyPublicationReconciliationObservation({ ...first, observation: "NOT_OBSERVED" })).toBe(
          "inconclusive",
        );
        setSystemTime(clock + 901_000);
        const second = repositories.claimPublicationReconciliationWork(1)[0];
        if (!second) throw new Error("expected second reconciliation claim");
        expect(repositories.applyPublicationReconciliationObservation({ ...second, observation: "NOT_OBSERVED" })).toBe(
          "absent",
        );
      }
      const settled = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId);
      expect(settled).toMatchObject({
        state: settledState,
        owner_job_id: owner.jobId,
        owner_job_epoch: owner.jobEpoch,
      });
      const successor = advanceNativeEpoch(repositories);
      expect(successor.jobId).toBe(owner.jobId);
      expect(successor.jobEpoch).not.toBe(owner.jobEpoch);
      repositories.failReviewJob(successor.jobId, successor.jobClaimToken, "successor failed before publication");
      expect(repositories.manualReviewRequestDisposition(repository.id, 7, headSha, baseSha)).toEqual({
        outcome: "admit",
      });
      const admitted = repositories.admitReviewIngress("manual", "fresh-manual-retry", "fresh-payload", () =>
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          headSha,
          {
            baseSha,
            reviewConfigId,
            policyDigest,
            requestEpoch: "2026-08-31T00:00:00.000Z",
            ciFingerprint,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
          },
          undefined,
          true,
          0,
          "manual",
        ),
      );
      expect(admitted).toMatchObject({ id: owner.jobId, state: "QUEUED", requestAuthority: "manual" });
      expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
        settled,
      );
    } finally {
      setSystemTime();
      database.close();
    }
  });
}

for (const observation of ["MATCH", "NOT_OBSERVED"] as const) {
  test(`historical native publication settles ${observation} without changing its successor`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)!;
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBeTrue();
      repositories.cancelReviewJob(owner.jobId, owner.jobClaimToken, "publication pending reconciliation");
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual({
        state: "CANCELLED",
      });
      // Changed CI cannot supersede the unresolved owner. An authenticated
      // description edit under a newer request is admitted outside CI admission
      // and is the successor that can exist while the old POST is unresolved.
      const nextRequest = "2026-08-30T00:00:00.000Z";
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt: nextRequest,
        requestEpoch: nextRequest,
      });
      expectChangedCiWaitsForUnresolvedPost(database, repositories, owner, nextRequest);
      const edited = createDescriptionObservationV1({ title: "Publication state", body: "Edited authority" });
      expect(
        repositories.reconcileAutomaticDescriptionEdit({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          reviewConfigId,
          policyDigest,
          requestAuthority: "assignment",
          requestEpoch: nextRequest,
          ciFingerprint: changedCiFingerprint,
          status: "PASSED",
          ...passingCiProof,
          observedDescriptionDigest: edited.observedDescriptionDigest,
          projectionDigest: edited.projection.projectionDigest,
          projection: edited.projection,
        }).outcome,
      ).toBe("requeued");
      const successorBefore = database.sqlite
        .query<{ state: string; evidence_epoch: string }, [string]>("SELECT * FROM review_jobs WHERE id = ?")
        .get(owner.jobId);
      expect(successorBefore).toMatchObject({ state: "QUEUED", request_epoch: nextRequest });
      expect(successorBefore!.evidence_epoch).not.toBe(owner.jobEpoch);
      // The successor waits unclaimed: it cannot analyze or reserve against the
      // fence that the unresolved historical POST keeps closed.
      expect(repositories.claimNextReviewJob()).toBeNull();
      // Even a fresh failure cannot imply that passing CI would suffice.
      database.sqlite.exec("SAVEPOINT failed_ci");
      database.sqlite.query("UPDATE repositories SET require_passed_ci = 1 WHERE id = ?").run(repository.id);
      repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
        reviewConfigId,
        policyDigest,
        displayCiObservedAt: new Date().toISOString(),
      });
      const read = repositories.captureDashboardHeadRead(repository.id, 7);
      expect(repositories.commitDashboardHeadRead(repository.id, 7, read, headSha)).toBeTrue();
      const job = createControlReviewReader(database).get(owner.jobId);
      expect(job?.state).toBe("QUEUED");
      expect(job).not.toHaveProperty("waitReason");
      const card = repositories.dashboardStatus().cards.find((row) => row.jobId === owner.jobId);
      if (card) expect(card).not.toHaveProperty("waitReason");
      database.sqlite.exec("ROLLBACK TO failed_ci; RELEASE failed_ci");
      const completed = repositories.dashboardReviewExecutionHistory({
        kind: "fresh",
        query: { states: ["COMPLETED"] },
      });
      expect(completed).toMatchObject({ kind: "page", total: 0 });
      let work = repositories.claimPublicationReconciliationWork(1)[0];
      if (!work) throw new Error("expected historical publication reconciliation");
      if (observation === "NOT_OBSERVED") {
        expect(repositories.applyPublicationReconciliationObservation({ ...work, observation })).toBe("inconclusive");
        database.sqlite
          .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
          .run(requestEpoch, action.actionId);
        const second = repositories.claimPublicationReconciliationWork(1)[0];
        if (!second) throw new Error("expected repeated historical absence observation");
        expect(second.reconciliationToken).not.toBe(work.reconciliationToken);
        work = second;
      }
      expect(
        repositories.applyPublicationReconciliationObservation({ ...work, observation, review: publicationReview() }),
      ).toBe(observation === "MATCH" ? "confirmed" : "absent");
      expect(
        repositories.dashboardReviewExecutionHistory({ kind: "poll", pageToken: completed.pageToken }),
      ).toMatchObject({ kind: "poll", newResults: observation === "MATCH" });
      const state = observation === "MATCH" ? "CONFIRMED" : "ABSENT";
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state,
      });
      expect(
        database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(action.intentId),
      ).toEqual({ state });
      expect(database.sqlite.query("SELECT state FROM review_runs WHERE id = ?").get(owner.jobClaimToken)).toEqual({
        state: observation === "MATCH" ? "COMPLETED" : "FAILED",
      });
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(successorBefore);
      expect(repositories.claimPublicationReconciliationWork(1)).toEqual([]);
      // Settlement releases the waiting successor to its own claim, and that
      // claim retires nothing of the settled historical publication.
      const successor = repositories.claimNextReviewJob();
      if (!successor?.claimToken || !successor.evidenceEpoch) throw new Error("expected released successor claim");
      expect(successor).toMatchObject({ id: owner.jobId, state: "RUNNING", requestEpoch: nextRequest });
      expect(successor.evidenceEpoch).not.toBe(owner.jobEpoch);
      expect(
        repositories.retireSupersededNativePublicationsV2({
          jobId: successor.id,
          jobEpoch: successor.evidenceEpoch,
          jobClaimToken: successor.claimToken,
        }),
      ).toBe(0);
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state,
      });
    } finally {
      database.close();
    }
  });
}

test("native publication rejects incomplete or stale authority and immutable source or body drift", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const { nativeAuthority, ...withoutAuthority } = input;
    expect(() => repositories.materializePublicationIntentV2(withoutAuthority)).toThrow();
    const { sourceSnapshotDigest: _missingDigest, ...partialAuthority } = nativeAuthority;
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...input,
        nativeAuthority: partialAuthority as typeof nativeAuthority,
      }),
    ).toThrow();
    const { jobClaimToken: _missingClaim, ...claimlessAuthority } = nativeAuthority;
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...input,
        nativeAuthority: claimlessAuthority as typeof nativeAuthority,
      }),
    ).toThrow();
    for (const invalid of [
      { ...nativeAuthority, jobClaimToken: "" },
      { ...nativeAuthority, jobClaimToken: "stale" },
      { ...nativeAuthority, sourceSnapshotDigest: "" },
      { ...nativeAuthority, sourceSnapshotDigest: "A".repeat(64) },
      { ...nativeAuthority, acceptedSynthesisDigest: "" },
      { ...nativeAuthority, bodyDigest: "3".repeat(64) },
    ])
      expect(() => repositories.materializePublicationIntentV2({ ...input, nativeAuthority: invalid })).toThrow();
    expect(() => repositories.materializePublicationIntentV2({ ...input, channel: "ci_failure" })).toThrow();
    for (const drift of [
      { requestEpoch: "different-request" },
      { ciFingerprint: "3".repeat(64) },
      { reviewConfigId: "different-config" },
      { policyDigest: "3".repeat(64) },
      { projectionDigest: "3".repeat(64) },
      { descriptionSnapshotKey: "different-description" },
    ])
      expect(() => repositories.materializePublicationIntentV2({ ...input, ...drift })).toThrow();
    const action = repositories.materializePublicationIntentV2(input);
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...input,
        nativeAuthority: { ...nativeAuthority, sourceSnapshotDigest: "3".repeat(64) },
      }),
    ).toThrow("publication identity conflicts");
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...input,
        nativeAuthority: { ...nativeAuthority, acceptedSynthesisDigest: "3".repeat(64) },
      }),
    ).toThrow("publication identity conflicts");
    const changedBody = `changed\n${publicationMarkerV2(input)}`;
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...input,
        body: changedBody,
        nativeAuthority: { ...nativeAuthority, bodyDigest: publicationBodyDigestV2(changedBody) },
      }),
    ).toThrow("publication identity conflicts");
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", owner.jobId);
    expect(() => repositories.materializePublicationIntentV2(input)).toThrow("exact live job authority");
    expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
  } finally {
    database.close();
  }
});

test("durable native provenance rejects malformed digests, foreign authority, and CI source metadata", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const row = database.sqlite
      .query<Record<string, string | number | null>, [string]>("SELECT * FROM review_publication_intents WHERE id = ?")
      .get(action.intentId)!;
    const insert = (overrides: Record<string, string | number | null>) => {
      const probe = {
        ...row,
        id: "probe",
        identity_digest: "f".repeat(64),
        action_key: `pub.v2:review:APPROVED:${"f".repeat(64)}`,
        marker: `<!-- parang:pub.v2:${"f".repeat(64)} -->`,
        ...overrides,
      };
      database.sqlite
        .query(
          `INSERT INTO review_publication_intents (${Object.keys(probe).join(", ")}) VALUES (${Object.keys(probe)
            .map(() => "?")
            .join(", ")})`,
        )
        .run(...Object.values(probe));
    };
    for (const field of ["source_snapshot_digest", "accepted_synthesis_digest"])
      for (const value of [null, "", "A".repeat(64), "1".repeat(63), "g".repeat(64)])
        expect(() => insert({ [field]: value })).toThrow("publication channel provenance is invalid");
    expect(() => insert({ channel: "ci_failure" })).toThrow("publication channel provenance is invalid");
    const foreignAuthority: Record<string, string | number | null>[] = [
      { head_sha: "e".repeat(40) },
      { base_sha: "e".repeat(40) },
      { evidence_epoch: "e".repeat(64) },
      { request_epoch: "foreign-request" },
      { ci_fingerprint: "e".repeat(64) },
      { review_config_id: "foreign-config" },
      { policy_digest: "e".repeat(64) },
      { observed_description_digest: "e".repeat(64) },
      { projection_digest: "e".repeat(64) },
      { description_snapshot_key: "foreign-description" },
      { state: "CONFIRMED" },
    ];
    for (const overrides of foreignAuthority)
      expect(() => insert(overrides)).toThrow("native publication requires exact live job authority");
    for (const field of ["source_tree_id", "source_snapshot_digest", "accepted_synthesis_digest"])
      expect(() =>
        database.sqlite
          .query(`UPDATE review_publication_intents SET ${field} = ? WHERE id = ?`)
          .run("changed", action.intentId),
      ).toThrow("publication v2 identity is immutable");
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_publication_intents").get()).toEqual({
      count: 1,
    });
    database.sqlite
      .query(`INSERT INTO review_agent_trees_v2
      (id, authority_digest, repository_id, pull_request_number, head_sha, base_sha, preset_id, review_config_id, policy_digest, snapshot_digest, state, created_at, updated_at)
      VALUES ('tree-probe', ?, ?, 7, ?, ?, 'test', ?, ?, ?, 'ADMITTED', ?, ?)`)
      .run(
        "4".repeat(64),
        repository.id,
        headSha,
        baseSha,
        reviewConfigId,
        policyDigest,
        input.nativeAuthority.sourceSnapshotDigest,
        requestEpoch,
        requestEpoch,
      );
    insert({ source_tree_id: "tree-probe" });
    database.sqlite
      .query(`INSERT INTO action_reservations
      (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key, state, created_at, updated_at)
      VALUES ('tree-action', 'probe', ?, ?, 7, ?, ?, 'PENDING', ?, ?)`)
      .run(
        "f".repeat(64),
        repository.id,
        headSha,
        `pub.v2:review:APPROVED:${"f".repeat(64)}`,
        requestEpoch,
        requestEpoch,
      );
    expect(() =>
      database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = 'tree-action'").run(),
    ).toThrow("native publication requires immutable source provenance");
    database.sqlite
      .query(
        "UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ? WHERE id = 'tree-action'",
      )
      .run(owner.jobId, owner.jobEpoch, owner.jobClaimToken);
    const { nativeAuthority: _nativeAuthority, ...ciBase } = input;
    const ciIdentity = { ...ciBase, channel: "ci_failure" as const };
    const ci = repositories.materializePublicationIntentV2({
      ...ciIdentity,
      body: `CI\n${publicationMarkerV2(ciIdentity)}`,
    });
    const ciReservation = repositories.reservePublicationIntentV2(ci.intentId, ci.actionId, owner);
    expect(ciReservation).not.toBeNull();
    const treeBefore = database.sqlite.query("SELECT * FROM action_reservations WHERE id = 'tree-action'").get();
    const ciBefore = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(ci.actionId);
    const next = advanceNativeEpoch(repositories, owner);
    expect(repositories.retireSupersededNativePublicationsV2(next)).toBe(1);
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = 'tree-action'").get()).toEqual(
      treeBefore,
    );
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(ci.actionId)).toEqual(ciBefore);
  } finally {
    database.close();
  }
});

test("native action ownership cannot be omitted, replaced, or used after lease expiry", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    for (const [field, value] of [
      ["owner_job_id", null],
      ["owner_job_epoch", "f".repeat(64)],
      ["owner_claim_token", "foreign-claim"],
    ] as const)
      expect(() =>
        database.sqlite.query(`UPDATE action_reservations SET ${field} = ? WHERE id = ?`).run(value, action.actionId),
      ).toThrow("native publication requires exact durable owner");
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", owner.jobId);
    expect(() =>
      database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ?").run(action.actionId),
    ).toThrow("native publication requires exact durable owner");
    expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
      state: "PENDING",
    });
    const row = database.sqlite
      .query<Record<string, string | number | null>, [string]>("SELECT * FROM review_publication_intents WHERE id = ?")
      .get(action.intentId)!;
    // A separate pending native intent may not activate without binding its owner.
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run("2999-01-01T00:00:00.000Z", owner.jobId);
    const probe = {
      ...row,
      id: "unowned",
      identity_digest: "f".repeat(64),
      action_key: `pub.v2:review:APPROVED:${"f".repeat(64)}`,
      marker: `<!-- parang:pub.v2:${"f".repeat(64)} -->`,
    };
    database.sqlite
      .query(
        `INSERT INTO review_publication_intents (${Object.keys(probe).join(", ")}) VALUES (${Object.keys(probe)
          .map(() => "?")
          .join(", ")})`,
      )
      .run(...Object.values(probe));
    const insertAction = (state: string) =>
      database.sqlite
        .query(`INSERT INTO action_reservations
      (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key, state, created_at, updated_at)
      VALUES ('unowned-action', 'unowned', ?, ?, 7, ?, ?, ?, ?, ?)`)
        .run("f".repeat(64), repository.id, headSha, probe.action_key, state, requestEpoch, requestEpoch);
    expect(() => insertAction("RESERVED")).toThrow("native publication action must begin unreserved");
    insertAction("PENDING");
    expect(() =>
      database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = 'unowned-action'").run(),
    ).toThrow("native publication requires exact durable owner");
  } finally {
    database.close();
  }
});

test("native unfenced reservation survives expired-lease recovery with its durable owner intact", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected native reservation");
    repositories.reconcileExpiredLeases();
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
      state: "RESERVED",
    });
    const expiredAt = "2000-01-01T00:00:00.000Z";
    // Expire the action first, while the native owner is still live.
    database.sqlite
      .query("UPDATE action_reservations SET lease_expires_at = ? WHERE id = ?")
      .run(expiredAt, action.actionId);
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?").run(expiredAt, owner.jobId);
    expect(() =>
      database.sqlite.query("UPDATE action_reservations SET state = 'DEFERRED' WHERE id = ?").run(action.actionId),
    ).toThrow("native publication requires exact durable owner");
    expect(() =>
      database.sqlite
        .query(`UPDATE action_reservations SET state = 'DEFERRED',
      claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, owner_claim_token = 'foreign-claim'
      WHERE id = ?`)
        .run(action.actionId),
    ).toThrow("native publication requires exact durable owner");
    repositories.reconcileExpiredLeases();
    expect(
      database.sqlite.query("SELECT state, claim_token, evidence_epoch FROM review_jobs WHERE id = ?").get(owner.jobId),
    ).toEqual({
      state: "QUEUED",
      claim_token: null,
      evidence_epoch: owner.jobEpoch,
    });
    expect(
      database.sqlite.query("SELECT state, outcome_code FROM review_runs WHERE id = ?").get(owner.jobClaimToken),
    ).toEqual({
      state: "CANCELLED",
      outcome_code: "sealed_result_recovery",
    });
    expect(
      database.sqlite
        .query(`SELECT state, owner_job_id, owner_job_epoch, owner_claim_token,
      claim_token, heartbeat_at, lease_expires_at, publication_target, post_fenced_at
      FROM action_reservations WHERE id = ?`)
        .get(action.actionId),
    ).toEqual({
      state: "DEFERRED",
      owner_job_id: owner.jobId,
      owner_job_epoch: owner.jobEpoch,
      owner_claim_token: owner.jobClaimToken,
      claim_token: null,
      heartbeat_at: null,
      lease_expires_at: null,
      publication_target: null,
      post_fenced_at: null,
    });
    expect(
      database.sqlite
        .query("SELECT state, last_error FROM review_publication_intents WHERE id = ?")
        .get(action.intentId),
    ).toEqual({ state: "DEFERRED", last_error: null });
    expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
    expect(() =>
      database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ?").run(action.actionId),
    ).toThrow("native publication requires exact durable owner");
    expect(() =>
      database.sqlite.query("UPDATE action_reservations SET state = 'POST_FENCED' WHERE id = ?").run(action.actionId),
    ).toThrow();
    expect(() => repositories.materializePublicationIntentV2(input)).toThrow("exact live job authority");
    // Re-running recovery is harmless and cannot lose the historical run tuple.
    repositories.reconcileExpiredLeases();
    expect(
      database.sqlite
        .query("SELECT owner_claim_token, state FROM action_reservations WHERE id = ?")
        .get(action.actionId),
    ).toEqual({ owner_claim_token: owner.jobClaimToken, state: "DEFERRED" });
  } finally {
    database.close();
  }
});

test("sealed native payload reader rejects corrupted body bytes independently of immutable storage", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const readInput = { ...input, ...owner };
    expect(repositories.readSealedNativePublicationV2(readInput)?.body).toBe(input.body);
    // Simulate damaged historical storage only in this isolated in-memory database.
    database.sqlite.exec("DROP TRIGGER review_publication_intents_v49_immutable");
    database.sqlite
      .query("UPDATE review_publication_intents SET body = ? WHERE id = ?")
      .run(`${input.body}\ndrift`, action.intentId);
    expect(() => repositories.readSealedNativePublicationV2(readInput)).toThrow();
  } finally {
    database.close();
  }
});

test("pre-intent deferrals after an earlier run deferred the intent are bounded and wait at least a minute", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected native reservation");
    const past = "2000-01-01T00:00:00.000Z";
    // A post-intent transient: this run deferred the intent, so the intent's own retry budget applies.
    expect(
      repositories.deferPublicationReservationV2(action.intentId, action.actionId, reservation.claimToken, past, "x"),
    ).toBeTrue();
    const transient = {
      kind: "retryable_lane_runtime_failure",
      code: "publication_prepost_transient",
      detail: { phase: "publication" },
      retry: "defer",
      phase: "publication",
    } as const;
    expect(repositories.deferReviewJob(owner.jobId, owner.jobClaimToken, transient, past)).toBeTrue();
    // The earlier run deferred the intent before any later run started; a later run
    // started in the same millisecond would otherwise own that deferral.
    database.sqlite
      .query("UPDATE review_publication_intents SET updated_at = ? WHERE id = ?")
      .run(past, action.intentId);
    // Later runs fail before the intent (a login pin mismatch): bounded at three, each at least a minute apart.
    const preIntent = { ...transient, code: "github_login_mismatch" } as const;
    const job = () =>
      database.sqlite
        .query<{ state: string; completion_code: string | null; retry_not_before: string | null }, [string]>(
          "SELECT state, completion_code, retry_not_before FROM review_jobs WHERE id = ?",
        )
        .get(owner.jobId)!;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      database.sqlite.query("UPDATE review_jobs SET retry_not_before = ? WHERE id = ?").run(past, owner.jobId);
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error(`expected claim ${attempt}`);
      const before = Date.now();
      expect(repositories.deferReviewJob(claimed.id, claimed.claimToken, preIntent)).toBe(attempt < 3);
      if (attempt < 3) expect(Date.parse(job().retry_not_before!)).toBeGreaterThanOrEqual(before + 59_000);
    }
    expect(job()).toMatchObject({ state: "FAILED", completion_code: "github_login_mismatch" });
  } finally {
    database.close();
  }
});

for (const state of ["PENDING", "DEFERRED", "RELEASED"] as const) {
  test(`native ${state} publication transfers only to the real successor claim before fencing`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const retryAt = "2000-01-01T00:00:00.000Z";
      if (state !== "PENDING") {
        const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
        if (!reservation) throw new Error("expected native reservation");
        expect(
          state === "DEFERRED"
            ? repositories.deferPublicationReservationV2(
                action.intentId,
                action.actionId,
                reservation.claimToken,
                retryAt,
                "second preflight failed",
              )
            : repositories.releasePublicationReservationV2(action.intentId, action.actionId, reservation.claimToken),
        ).toBeTrue();
      }
      // A competing token cannot displace a claim that is still live.
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...input,
          nativeAuthority: { ...input.nativeAuthority, jobClaimToken: "competing" },
        }),
      ).toThrow("exact live job authority");
      expect(
        repositories.deferReviewJob(
          owner.jobId,
          owner.jobClaimToken,
          {
            kind: "retryable_lane_runtime_failure",
            code: "publication_prepost_transient",
            detail: { phase: "publication" },
            retry: "defer",
            phase: "publication",
          },
          retryAt,
        ),
      ).toBeTrue();
      const successor = repositories.claimNextReviewJob();
      if (!successor?.claimToken) throw new Error("expected successor job claim");
      expect(successor.id).toBe(owner.jobId);
      expect(successor.evidenceEpoch).toBe(owner.jobEpoch);
      expect(successor.claimToken).not.toBe(owner.jobClaimToken);
      const nextInput = {
        ...input,
        nativeAuthority: { ...input.nativeAuthority, jobClaimToken: successor.claimToken },
      };
      const readInput = { ...input, jobId: successor.id, jobClaimToken: successor.claimToken };
      expect(repositories.readSealedNativePublicationV2(readInput)).toEqual({
        verdict: input.verdict,
        body: input.body,
        sourceSnapshotDigest: input.nativeAuthority.sourceSnapshotDigest,
        acceptedSynthesisDigest: input.nativeAuthority.acceptedSynthesisDigest,
      });
      for (const changed of [
        { jobId: "foreign-owner" },
        { jobClaimToken: owner.jobClaimToken },
        { evidenceEpoch: "f".repeat(64) },
        { headSha: "f".repeat(40) },
        { baseSha: "f".repeat(40) },
        { requestEpoch: "different-request" },
        { ciFingerprint: "f".repeat(64) },
        { reviewConfigId: "different-config" },
        { policyDigest: "f".repeat(64) },
        { observedDescriptionDigest: "f".repeat(64) },
        { projectionDigest: "f".repeat(64) },
        { descriptionSnapshotKey: "different-description" },
      ])
        expect(repositories.readSealedNativePublicationV2({ ...readInput, ...changed })).toBeNull();
      const changedBody = `${input.body}\nchanged`;
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...nextInput,
          body: changedBody,
          nativeAuthority: { ...nextInput.nativeAuthority, bodyDigest: publicationBodyDigestV2(changedBody) },
        }),
      ).toThrow();
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...nextInput,
          nativeAuthority: { ...nextInput.nativeAuthority, sourceSnapshotDigest: "3".repeat(64) },
        }),
      ).toThrow();
      expect(
        database.sqlite.query("SELECT owner_claim_token FROM action_reservations WHERE id = ?").get(action.actionId),
      ).toEqual({ owner_claim_token: owner.jobClaimToken });
      expect(repositories.materializePublicationIntentV2(nextInput).actionId).toBe(action.actionId);
      expect(() => repositories.materializePublicationIntentV2(input)).toThrow("exact live job authority");
      expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
      const nextOwner = { ...owner, jobClaimToken: successor.claimToken };
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, nextOwner);
      if (!reservation) throw new Error("expected successor publication reservation");
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      // Even a later live run cannot take ownership once the POST fence exists.
      expect(
        repositories.deferReviewJob(
          successor.id,
          successor.claimToken,
          {
            kind: "retryable_lane_runtime_failure",
            code: "publication_prepost_transient",
            detail: {},
            retry: "defer",
            phase: "publication",
          },
          retryAt,
        ),
      ).toBeTrue();
      const fencedSuccessor = repositories.claimNextReviewJob();
      if (!fencedSuccessor?.claimToken) throw new Error("expected later live claim");
      expect(
        repositories.readSealedNativePublicationV2({
          ...readInput,
          jobClaimToken: fencedSuccessor.claimToken,
        }),
      ).toBeNull();
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...input,
          nativeAuthority: { ...input.nativeAuthority, jobClaimToken: fencedSuccessor.claimToken! },
        }),
      ).toThrow();
      expect(() =>
        database.sqlite
          .query("UPDATE action_reservations SET owner_claim_token = ? WHERE id = ?")
          .run(fencedSuccessor.claimToken!, action.actionId),
      ).toThrow();
      expect(
        database.sqlite
          .query("SELECT owner_claim_token, state FROM action_reservations WHERE id = ?")
          .get(action.actionId),
      ).toEqual({ owner_claim_token: successor.claimToken, state: "POST_FENCED" });
    } finally {
      database.close();
    }
  });
}

test("v86 upgrades existing provenance triggers and retains both tree ledgers", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec("PRAGMA foreign_keys = ON");
    for (const migration of migrations.filter((entry) => entry.version <= 85)) {
      if (migration.version === 72) sqlite.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON");
      sqlite.exec(migration.sql);
      if (migration.version === 72) sqlite.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON");
    }
    const upgrade = migrations.find((entry) => entry.version === 86)!;
    expect(
      sqlite
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'review_publication_intents_v51_channel_provenance'",
        )
        .get(),
    ).not.toBeNull();
    sqlite.exec(upgrade.sql);
    expect(
      sqlite
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'review_publication_intents_v51_channel_provenance'",
        )
        .get(),
    ).toBeNull();
    const treeGuard = sqlite
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE name = 'action_reservations_v51_require_native_provenance'",
      )
      .get()!.sql;
    expect(treeGuard).toContain("i.source_tree_id IS NOT NULL");
    expect(treeGuard).toContain("review_publication_source_provenance_v1");
    expect(treeGuard).toContain("review_independent_publication_provenance_v1");
    expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    sqlite.close();
  }
});

test("v86 preserves proved formal fences while unknown endpoints and unproved fences remain fail-closed", () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-publication-protocol-"));
  const path = join(directory, "retained.sqlite");
  const sqlite = new Database(path);
  let database: ParangDatabase | undefined;
  try {
    sqlite.exec(
      "PRAGMA foreign_keys = ON; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
    sqlite.exec("BEGIN");
    for (const migration of migrations.filter((entry) => entry.version <= 85)) {
      if (migration.version === 72)
        sqlite.exec("COMMIT; PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN");
      sqlite.exec(migration.sql);
      if (migration.version === 72)
        sqlite.exec("COMMIT; PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON; BEGIN");
      sqlite.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, requestEpoch);
    }
    sqlite
      .query(`INSERT INTO repositories
      (id, provider, external_id, owner, name, default_branch, created_at, updated_at)
      VALUES (?, 'github', ?, ?, ?, 'main', ?, ?)`)
      .run(repository.id, repository.externalId, repository.owner, repository.name, requestEpoch, requestEpoch);
    const states = ["POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED", "ABSENT"] as const;
    const rows = (["comment", "formal", "unproved-formal"] as const).flatMap((kind) =>
      states.map((state) => ({ id: `${kind}-${state}`, kind, state })),
    );
    for (const [index, { id, kind, state }] of rows.entries()) {
      const digest = sha256Hex(id);
      const actionKey = `pub.v2:ci_failure:APPROVED:${digest}`;
      sqlite
        .query(`INSERT INTO review_publication_intents
        (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha,
         verdict, evidence_epoch, review_config_id, policy_digest, observed_description_digest, projection_digest,
         description_snapshot_key, action_key, marker, body, body_digest, state, created_at, updated_at)
        VALUES (?, 2, ?, 'ci_failure', ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id,
          digest,
          repository.id,
          index + 1,
          headSha,
          baseSha,
          digest,
          reviewConfigId,
          policyDigest,
          description.observedDescriptionDigest,
          description.projection.projectionDigest,
          "retained",
          actionKey,
          `<!-- parang:pub.v2:${digest} -->`,
          "retained publication",
          digest,
          state === "CONFIRMED" || state === "ABSENT" ? state : "ACTIVE",
          requestEpoch,
          requestEpoch,
        );
      sqlite
        .query(`INSERT INTO action_reservations
        (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key,
         state, publication_target, post_fenced_at, reconciliation_lease_expires_at, detail_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id,
          id,
          digest,
          repository.id,
          index + 1,
          headSha,
          actionKey,
          state,
          kind === "comment" ? "pr_comment" : "formal_review",
          kind === "unproved-formal" ? null : requestEpoch,
          requestEpoch,
          canonicalizeJson({ postFencedAt: requestEpoch }),
          requestEpoch,
          requestEpoch,
        );
    }
    sqlite.exec("COMMIT");
    sqlite.close();
    database = new ParangDatabase(path);
    const repositories = new Repositories(database);
    for (const { id, kind, state } of rows) {
      expect(
        database.sqlite
          .query(
            "SELECT publication_protocol, state, publication_target, post_fenced_at FROM action_reservations WHERE id = ?",
          )
          .get(id),
      ).toEqual({
        publication_protocol: kind === "formal" ? "github_review_v1" : null,
        state,
        publication_target: kind === "comment" ? "pr_comment" : "formal_review",
        post_fenced_at: kind === "unproved-formal" ? null : requestEpoch,
      });
      expect(() =>
        database!.sqlite
          .query("UPDATE action_reservations SET publication_protocol = ? WHERE id = ?")
          .run(kind === "formal" ? null : "github_review_v1", id),
      ).toThrow("publication protocol");
      if (kind === "comment") {
        expect(() =>
          database!.sqlite
            .query("UPDATE action_reservations SET publication_target = 'formal_review' WHERE id = ?")
            .run(id),
        ).toThrow("publication action is monotonic");
      }
      if (kind !== "formal" && state !== "CONFIRMED" && state !== "ABSENT") {
        expect(() =>
          database!.sqlite.query("UPDATE action_reservations SET state = 'CONFIRMED' WHERE id = ?").run(id),
        ).toThrow("publication protocol");
        expect(() =>
          database!.sqlite.query("UPDATE action_reservations SET state = 'ABSENT' WHERE id = ?").run(id),
        ).toThrow("publication protocol");
      }
      expect(repositories.reservePublicationIntentV2(id, id)).toBeNull();
    }
    expect(
      repositories.confirmPublicationPostV2({
        actionId: "comment-POST_FENCED",
        intentId: "comment-POST_FENCED",
        identityDigest: sha256Hex("comment-POST_FENCED"),
        publicationTarget: "pr_comment",
        review: publicationReview("pr_comment"),
      }),
    ).toBeFalse();
    for (const { id, kind } of rows.filter((row) => row.state === "POST_FENCED")) {
      expect(
        repositories.markPublicationPostAmbiguousV2(id, id, kind === "comment" ? "pr_comment" : "formal_review"),
      ).toBeTrue();
    }
    const work = repositories.claimPublicationReconciliationWork(20);
    expect(work).toHaveLength(9);
    for (const item of work) {
      if (item.actionId.startsWith("formal-")) {
        expect(item.publicationProtocol).toBe("github_review_v1");
        expect(
          repositories.applyPublicationReconciliationObservation({
            ...item,
            reconciliationToken: "stale-token",
            observation: "MATCH",
          }),
        ).toBe("conflict");
        if (item.actionId === "formal-AMBIGUOUS") {
          expect(repositories.applyPublicationReconciliationObservation({ ...item, observation: "NOT_OBSERVED" })).toBe(
            "inconclusive",
          );
          database.sqlite
            .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
            .run(requestEpoch, item.actionId);
          const second = repositories
            .claimPublicationReconciliationWork(1)
            .find((row) => row.actionId === item.actionId);
          if (!second) throw new Error("expected second formal absence observation");
          expect(second.reconciliationToken).not.toBe(item.reconciliationToken);
          expect(repositories.applyPublicationReconciliationObservation({ ...item, observation: "NOT_OBSERVED" })).toBe(
            "conflict",
          );
          expect(
            repositories.applyPublicationReconciliationObservation({ ...second, observation: "NOT_OBSERVED" }),
          ).toBe("absent");
        } else {
          expect(
            repositories.applyPublicationReconciliationObservation({
              ...item,
              observation: "MATCH",
              review: publicationReview(),
            }),
          ).toBe("confirmed");
        }
        expect(repositories.applyPublicationReconciliationObservation({ ...item, observation: "MATCH" })).toBe(
          "conflict",
        );
        const terminalState = item.actionId === "formal-AMBIGUOUS" ? "ABSENT" : "CONFIRMED";
        expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(item.actionId)).toEqual({
          state: terminalState,
        });
        expect(
          database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(item.intentId),
        ).toEqual({
          state: terminalState,
        });
        expect(repositories.reservePublicationIntentV2(item.intentId, item.actionId)).toBeNull();
        continue;
      }
      expect(item.publicationProtocol).toBeUndefined();
      for (const observation of ["MATCH", "NOT_OBSERVED"] as const) {
        expect(repositories.applyPublicationReconciliationObservation({ ...item, observation })).toBe("conflict");
      }
      expect(repositories.applyPublicationReconciliationObservation({ ...item, observation: "INCONCLUSIVE" })).toBe(
        "inconclusive",
      );
      expect(
        database.sqlite
          .query("SELECT state, publication_protocol, confirmed_at, absent_at FROM action_reservations WHERE id = ?")
          .get(item.actionId),
      ).toEqual({ state: "AMBIGUOUS", publication_protocol: null, confirmed_at: null, absent_at: null });
    }
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    if (database) database.close();
    else sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function setupPublicationAuthority(
  repositories: Repositories,
  priorCi?: "PENDING" | "FAILED",
  authority: "assignment" | "auto_self" = "assignment",
) {
  repositories.upsertRepository({ ...repository, autoSelfReview: true });
  const epoch =
    authority === "auto_self"
      ? makeAutoSelfReviewEpoch({
          host: "github.com",
          userId: "12345",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
        })
      : requestEpoch;
  const principal =
    authority === "auto_self" ? { autoSelfReviewUserId: "12345", autoSelfReviewHost: "github.com" } : {};
  repositories.upsertReviewRequest({
    requestAuthority: authority,
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch: epoch,
    ...principal,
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
  // With required CI the head is usually observed before its checks pass.
  if (priorCi !== undefined) {
    const priorFingerprint = sha256Hex(`${priorCi} CI authorization`);
    const revoked = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      priorCi,
      undefined,
      {
        baseSha,
        reviewConfigId,
        policyDigest,
        requestEpoch: epoch,
        ...principal,
        ciFingerprint: priorFingerprint,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      },
      false,
      false,
      0,
      priorFingerprint,
    );
    if (revoked !== null) throw new Error("expected unpassed CI to admit nothing");
  }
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
      requestEpoch: epoch,
      ...principal,
      ciFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    false,
    false,
    0,
    ciFingerprint,
    passingCiPolicy,
    authority,
  );
  if (!queued) throw new Error("expected publication job to be queued");
  markLocalReady(repositories);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint)
    throw new Error("expected publication job with exact durable authority");
  return { job, descriptionSnapshotKey };
}

for (const authority of ["auto_self", "manual"] as const) {
  test(`description replacement releases only pre-POST auto-self DEFERRED publication, preserving ${authority} custody`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories, undefined, "auto_self");
      if (authority === "manual")
        database.sqlite.query("UPDATE review_jobs SET request_authority = 'manual' WHERE id = ?").run(job.id);
      const { input, owner } = nativePublicationFor(job, descriptionSnapshotKey);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected original description reservation");
      expect(
        repositories.deferPublicationReservationV2(
          action.intentId,
          action.actionId,
          reservation.claimToken,
          "2000-01-01T00:00:00.000Z",
          "transient preflight",
        ),
      ).toBeTrue();
      if (authority === "manual") {
        repositories.failReviewJob(job.id, job.claimToken!, "prepost_failure");
      } else {
        expect(
          repositories.requeueInterruptedReviewJob(job.id, job.claimToken!, {
            phase: "operator",
            code: "claim_cancelled",
            reason: "review worker shutdown",
          }),
        ).toBeTrue();
      }
      const oldAction = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId);
      const oldIntent = database.sqlite
        .query("SELECT * FROM review_publication_intents WHERE id = ?")
        .get(action.intentId);
      expect(oldAction).toMatchObject({
        state: "DEFERRED",
        publication_target: null,
        owner_job_id: job.id,
        owner_job_epoch: job.evidenceEpoch,
        owner_claim_token: job.claimToken,
      });
      expect(oldIntent).toMatchObject({
        state: "DEFERRED",
        body: input.body,
        observed_description_digest: description.observedDescriptionDigest,
      });
      const edited = createDescriptionObservationV1({
        title: "Edited auto-self description",
        body: "Fresh authenticated prose",
      });
      expect(
        repositories.reconcileAutomaticDescriptionEdit({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          reviewConfigId,
          policyDigest,
          requestAuthority: "auto_self",
          requestEpoch: job.requestEpoch!,
          autoSelfReviewUserId: "12345",
          autoSelfReviewHost: "github.com",
          status: "PASSED",
          ...passingCiProof,
          observedDescriptionDigest: edited.observedDescriptionDigest,
          projectionDigest: edited.projection.projectionDigest,
          projection: edited.projection,
        }),
      ).toMatchObject({
        outcome: "requeued",
        job: {
          requestAuthority: "auto_self",
          requestEpoch: job.requestEpoch,
          observedDescriptionDigest: edited.observedDescriptionDigest,
          projectionDigest: edited.projection.projectionDigest,
        },
      });
      if (authority === "manual") {
        expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
          oldAction,
        );
        expect(
          database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId),
        ).toEqual(oldIntent);
      } else {
        expect(
          database.sqlite
            .query(`SELECT state, claim_token, heartbeat_at, lease_expires_at, publication_target,
          owner_job_id, owner_job_epoch, owner_claim_token, detail_json, released_at FROM action_reservations WHERE id = ?`)
            .get(action.actionId),
        ).toEqual({
          state: "RELEASED",
          claim_token: null,
          heartbeat_at: null,
          lease_expires_at: null,
          publication_target: null,
          owner_job_id: job.id,
          owner_job_epoch: job.evidenceEpoch,
          owner_claim_token: job.claimToken,
          detail_json: canonicalizeJson({ phase: "admission", code: "description_changed" }),
          released_at: expect.any(String),
        });
        expect(
          database.sqlite
            .query(`SELECT state, body, observed_description_digest, retry_not_before,
          last_error, released_at FROM review_publication_intents WHERE id = ?`)
            .get(action.intentId),
        ).toEqual({
          state: "RELEASED",
          body: input.body,
          observed_description_digest: description.observedDescriptionDigest,
          retry_not_before: null,
          last_error: "description_changed",
          released_at: expect.any(String),
        });
      }
      const replacement = repositories.claimNextReviewJob();
      expect(replacement).toMatchObject({
        requestAuthority: "auto_self",
        observedDescriptionDigest: edited.observedDescriptionDigest,
      });
      expect(replacement!.evidenceEpoch).not.toBe(job.evidenceEpoch);
      expect(repositories.hasLiveReviewClaim(owner.jobId, owner.jobClaimToken)).toBeFalse();
    } finally {
      database.close();
    }
  });
}

function setupDeferredAutoSelfPublication(repositories: Repositories, visibility: "visible" | "scheduling-hidden") {
  const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories, undefined, "auto_self");
  const { input, owner } = nativePublicationFor(job, descriptionSnapshotKey);
  const action = repositories.materializePublicationIntentV2(input);
  const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
  if (!reservation) throw new Error("expected original description reservation");
  const retryAt = "2000-01-01T00:00:00.000Z";
  expect(
    repositories.deferPublicationReservationV2(
      action.intentId,
      action.actionId,
      reservation.claimToken,
      retryAt,
      "transient preflight before POST",
    ),
  ).toBeTrue();
  expect(
    repositories.deferReviewJob(
      job.id,
      job.claimToken!,
      {
        kind: "retryable_lane_runtime_failure",
        code: "publication_prepost_transient",
        detail: { phase: "publication" },
        retry: "defer",
        phase: "publication",
      },
      retryAt,
    ),
  ).toBeTrue();
  repositories.upsertRepository({ ...repository, autoSelfReview: false });
  expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
  if (visibility === "scheduling-hidden") {
    repositories.clearReviewRequest(repository.id, 7, "projection_hidden", headSha, "auto_self");
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
  }
  return { job, input, owner, action };
}

for (const visibility of ["visible", "scheduling-hidden"] as const) {
  test(`auto-self OFF retires changed-description queued native payload without a successor (${visibility} request)`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, input, owner, action } = setupDeferredAutoSelfPublication(repositories, visibility);
      expect(
        database.sqlite
          .query("SELECT auto_self_review, enabled, review_config_id, policy_digest FROM repositories")
          .get(),
      ).toEqual({ auto_self_review: 0, enabled: 1, review_config_id: reviewConfigId, policy_digest: policyDigest });
      expect(database.sqlite.query("SELECT cleared_at FROM review_requests").get()).toEqual({
        cleared_at: visibility === "visible" ? null : expect.any(String),
      });
      // Scheduling and projection visibility alone do not revoke admitted work.
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "QUEUED",
      });
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: "DEFERRED",
      });
      const edited = createDescriptionObservationV1({ title: "Edited auto-self description", body: "D1 replaces D0" });
      expect(
        repositories.reconcileAutomaticDescriptionEdit({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          reviewConfigId,
          policyDigest,
          requestAuthority: "auto_self",
          requestEpoch: job.requestEpoch!,
          autoSelfReviewUserId: input.publisherUserId,
          autoSelfReviewHost: input.publisherHost,
          status: "PASSED",
          ...passingCiProof,
          ciFingerprint,
          observedDescriptionDigest: edited.observedDescriptionDigest,
          projectionDigest: edited.projection.projectionDigest,
          projection: edited.projection,
        }),
      ).toEqual({ outcome: "not_admitted" });
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "CANCELLED",
      });
      expect(
        database.sqlite
          .query(`SELECT state, claim_token, publication_target, post_fenced_at, owner_job_id,
        owner_job_epoch, owner_claim_token, detail_json FROM action_reservations WHERE id = ?`)
          .get(action.actionId),
      ).toEqual({
        state: "RELEASED",
        claim_token: null,
        publication_target: null,
        post_fenced_at: null,
        owner_job_id: job.id,
        owner_job_epoch: job.evidenceEpoch,
        owner_claim_token: job.claimToken,
        detail_json: canonicalizeJson({ phase: "admission", code: "description_changed" }),
      });
      expect(
        database.sqlite
          .query("SELECT state, body, last_error, retry_not_before FROM review_publication_intents WHERE id = ?")
          .get(action.intentId),
      ).toEqual({ state: "RELEASED", body: input.body, last_error: "description_changed", retry_not_before: null });
      expect(repositories.readSealedNativePublicationV2({ ...input, ...owner })).toBeNull();
      expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get()).toEqual({
        count: 1,
      });
    } finally {
      database.close();
    }
  });
}

function autoSelfDescriptionObservation(
  job: NonNullable<ReturnType<Repositories["claimNextReviewJob"]>>,
  observed: ReturnType<typeof createDescriptionObservationV1>,
) {
  const identity = {
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    reviewConfigId,
    policyDigest,
    requestAuthority: "auto_self" as const,
    requestEpoch: job.requestEpoch!,
    autoSelfReviewUserId: "12345",
    autoSelfReviewHost: "github.com",
    status: "PASSED" as const,
    ciFingerprint,
    observedDescriptionDigest: observed.observedDescriptionDigest,
    projectionDigest: observed.projection.projectionDigest,
  };
  return { ...identity, snapshotKey: makeDescriptionSnapshotKey(identity), intentProjection: observed.projection };
}

for (const visibility of ["visible", "scheduling-hidden"] as const) {
  test(`auto-self OFF direct passed-head enqueue retires changed-description deferred payload (${visibility} request)`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, input, owner, action } = setupDeferredAutoSelfPublication(repositories, visibility);
      const edited = createDescriptionObservationV1({
        title: "Publication state",
        body: "D1 observed by direct enqueue",
      });
      const observation = { ...autoSelfDescriptionObservation(job, edited), ...passingCiProof };
      repositories.insertOrGetReviewDescriptionSnapshot({
        ...observation,
        projection: edited.projection,
      });
      expect(job.ciFingerprint).toBe(ciFingerprint);
      expect(
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          headSha,
          observation,
          undefined,
          false,
          0,
          "auto_self",
        ),
      ).toBeNull();
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "CANCELLED",
      });
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: "RELEASED",
      });
      expect(
        database.sqlite
          .query("SELECT state, body, last_error FROM review_publication_intents WHERE id = ?")
          .get(action.intentId),
      ).toEqual({ state: "RELEASED", body: input.body, last_error: "description_changed" });
      expect(repositories.readSealedNativePublicationV2({ ...input, ...owner })).toBeNull();
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  test(`auto-self OFF restart generic CI retires D0 after D1 webhook already processed (${visibility} request)`, () => {
    const directory = mkdtempSync(join(tmpdir(), "parang-description-restart-"));
    const path = join(directory, "publication.sqlite");
    let database: ParangDatabase | undefined;
    try {
      database = new ParangDatabase(path);
      let repositories = new Repositories(database);
      const { job, input, owner, action } = setupDeferredAutoSelfPublication(repositories, visibility);
      const edited = createDescriptionObservationV1({
        title: "Publication state",
        body: "D1 processed before restart",
      });
      const observation = { ...autoSelfDescriptionObservation(job, edited), ...passingCiProof };
      const deliveryId = "processed-description-edit";
      const payloadHash = sha256Hex(
        canonicalizeJson({
          action: "edited",
          number: 7,
          title: "Publication state",
          body: "D1 processed before restart",
        }),
      );
      const claimToken = repositories.claimWebhookDelivery("github", deliveryId, payloadHash, 60_000);
      if (!claimToken) throw new Error("expected original webhook delivery claim");
      // Valid legacy state: the old controller persisted authenticated D1 and
      // consumed its delivery, but rejected fresh OFF admission before retiring
      // queued D0. Do not run the repaired handler and then restore stale rows.
      repositories.insertOrGetReviewDescriptionSnapshot({ ...observation, projection: edited.projection });
      repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED", undefined, false, ciFingerprint, observation);
      repositories.markWebhookProcessed(deliveryId, claimToken);
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "QUEUED",
      });
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: "DEFERRED",
      });
      database.close();
      database = undefined;
      database = new ParangDatabase(path);
      repositories = new Repositories(database);
      expect(repositories.claimWebhookDelivery("github", deliveryId, payloadHash, 60_000)).toBeFalsy();
      expect(database.sqlite.query("SELECT cleared_at FROM review_requests").get()).toEqual({
        cleared_at: visibility === "visible" ? null : expect.any(String),
      });
      expect(job.ciFingerprint).toBe(ciFingerprint);
      expect(
        database.sqlite.query("SELECT state, observed_description_digest FROM review_jobs WHERE id = ?").get(job.id),
      ).toEqual({ state: "QUEUED", observed_description_digest: description.observedDescriptionDigest });
      expect(
        database.sqlite.query("SELECT state, body FROM review_publication_intents WHERE id = ?").get(action.intentId),
      ).toEqual({
        state: "DEFERRED",
        body: input.body,
      });
      // A fresh poll/startup read, not a webhook replay, must finish cleanup.
      expect(processCiObservation(repositories, observation)).toEqual({ job: null });
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "CANCELLED",
      });
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: "RELEASED",
      });
      expect(
        database.sqlite
          .query("SELECT state, body, last_error FROM review_publication_intents WHERE id = ?")
          .get(action.intentId),
      ).toEqual({ state: "RELEASED", body: input.body, last_error: "description_changed" });
      expect(repositories.readSealedNativePublicationV2({ ...input, ...owner })).toBeNull();
      expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    } finally {
      database?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

for (const visibility of ["visible", "scheduling-hidden"] as const) {
  for (const [status, running] of [
    ["PENDING", false],
    ["PASSED", true],
  ] as const) {
    test(`auto-self OFF generic CI ${running ? "running" : "PENDING"} retires changed-description payload before eligibility (${visibility} request)`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const { job, input, owner, action } = setupDeferredAutoSelfPublication(repositories, visibility);
        const edited = createDescriptionObservationV1({
          title: "Publication state",
          body: "D1 while checks are unfinished",
        });
        const observation = {
          ...autoSelfDescriptionObservation(job, edited),
          status,
          running,
          ciFingerprint: sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status, running })),
        };
        expect(processCiObservation(repositories, observation)).toEqual({ job: null });
        // Claim refusal alone is insufficient: unfinished CI already blocks it.
        // The obsolete queued incarnation and sealed D0 must actually retire.
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
          state: "CANCELLED",
        });
        expect(
          database.sqlite
            .query("SELECT state, publication_target, post_fenced_at FROM action_reservations WHERE id = ?")
            .get(action.actionId),
        ).toEqual({ state: "RELEASED", publication_target: null, post_fenced_at: null });
        expect(
          database.sqlite
            .query("SELECT state, body, last_error FROM review_publication_intents WHERE id = ?")
            .get(action.intentId),
        ).toEqual({ state: "RELEASED", body: input.body, last_error: "description_changed" });
        expect(repositories.readSealedNativePublicationV2({ ...input, ...owner })).toBeNull();
        expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
      } finally {
        database.close();
      }
    });
  }
}

for (const ingress of ["generic CI", "direct enqueue"] as const) {
  test(`auto-self ON ${ingress} replaces deferred D0 with fresh D1 admission`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, input, owner, action } = setupDeferredAutoSelfPublication(repositories, "visible");
      repositories.upsertRepository({ ...repository, autoSelfReview: true });
      const edited = createDescriptionObservationV1({ title: "Publication state", body: "Fresh admitted D1" });
      const observation = { ...autoSelfDescriptionObservation(job, edited), ...passingCiProof };
      repositories.insertOrGetReviewDescriptionSnapshot({ ...observation, projection: edited.projection });
      const result =
        ingress === "generic CI"
          ? processCiObservation(repositories, observation).job
          : repositories.enqueueReviewForPassedHead(
              repository.id,
              7,
              headSha,
              observation,
              undefined,
              false,
              0,
              "auto_self",
            );
      expect(result).toMatchObject({
        state: "QUEUED",
        requestAuthority: "auto_self",
        requestEpoch: job.requestEpoch,
        observedDescriptionDigest: edited.observedDescriptionDigest,
        projectionDigest: edited.projection.projectionDigest,
      });
      expect(result!.evidenceEpoch).not.toBe(job.evidenceEpoch);
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: "RELEASED",
      });
      expect(
        database.sqlite
          .query("SELECT state, body, last_error FROM review_publication_intents WHERE id = ?")
          .get(action.intentId),
      ).toEqual({
        state: "RELEASED",
        body: input.body,
        last_error: "description_changed",
      });
      expect(repositories.readSealedNativePublicationV2({ ...input, ...owner })).toBeNull();
      expect(repositories.claimNextReviewJob()).toMatchObject({
        evidenceEpoch: result!.evidenceEpoch,
        observedDescriptionDigest: edited.observedDescriptionDigest,
      });
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });
}

for (const [enabled, visibility] of [
  [false, "scheduling-hidden"],
  [true, "visible"],
] as const) {
  for (const [mismatch, ingress] of [
    ["user ID", "description edit"],
    ["host", "description edit"],
    ["request epoch", "description edit"],
    ["user ID", "generic CI"],
    ["host", "generic CI"],
    ["request epoch", "generic CI"],
  ] as const) {
    test(`auto-self ${enabled ? "ON visible" : "OFF hidden"} ${ingress === "generic CI" ? "generic CI " : ""}deferred cleanup rejects wrong ${mismatch} without mutation`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const { job, action } = setupDeferredAutoSelfPublication(repositories, visibility);
        if (enabled) repositories.upsertRepository({ ...repository, autoSelfReview: true });
        expect(database.sqlite.query("SELECT cleared_at FROM review_requests").get()).toEqual({
          cleared_at: enabled ? null : expect.any(String),
        });
        const originalJob = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id);
        const originalIntent = database.sqlite
          .query("SELECT * FROM review_publication_intents WHERE id = ?")
          .get(action.intentId);
        const originalAction = database.sqlite
          .query("SELECT * FROM action_reservations WHERE id = ?")
          .get(action.actionId);
        const edited = createDescriptionObservationV1({
          title: "Edited auto-self description",
          body: "D1 replaces D0",
        });
        const wrongAuthority =
          mismatch === "user ID"
            ? { autoSelfReviewUserId: "98765" }
            : mismatch === "host"
              ? { autoSelfReviewHost: "ghe.example.com" }
              : { requestEpoch: new Date(Date.parse(job.requestEpoch!) + 1_000).toISOString() };
        const observation = { ...autoSelfDescriptionObservation(job, edited), ...passingCiProof, ...wrongAuthority };
        if (ingress === "generic CI") {
          expect(processCiObservation(repositories, observation)).toEqual({ job: null });
        } else {
          expect(
            repositories.reconcileAutomaticDescriptionEdit({ ...observation, projection: edited.projection }),
          ).toEqual({ outcome: "not_admitted" });
        }
        expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id)).toEqual(originalJob);
        expect(
          database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId),
        ).toEqual(originalIntent);
        expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
          originalAction,
        );
        expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
        expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get()).toEqual({
          count: 1,
        });
        expect(database.sqlite.query("SELECT COUNT(*) AS count FROM action_reservations").get()).toEqual({ count: 1 });
      } finally {
        database.close();
      }
    });
  }
}

for (const target of ["pr_comment", "formal_review"] as const) {
  test(`auto-self fence preserves admitted authority after scheduling removal and only permits COMMENT (${target})`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories, undefined, "auto_self");
      const { input, owner } = nativePublicationFor(job, descriptionSnapshotKey);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected native reservation");
      database.sqlite.exec("UPDATE repositories SET auto_self_review = 0, enabled = 0, listed = 0");
      repositories.clearReviewRequest(repository.id, 7, "projection_hidden", headSha, "auto_self");
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target,
        }),
      ).toBe(target === "pr_comment");
      expect(repositories.hasLiveReviewClaim(job.id, job.claimToken!)).toBeTrue();
    } finally {
      database.close();
    }
  });
}

for (const publisher of ["12345", "98765"] as const) {
  test(`auto-self atomic fence rechecks positive history for exact principal ${publisher}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories, undefined, "auto_self");
      const { input, owner } = nativePublicationFor(job, descriptionSnapshotKey);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected native reservation");
      // A separate authenticated completion arrives after admission/reservation,
      // while the last GitHub preflight was in flight. It has another epoch.
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "RESOLVED",
        reviewState: "COMMENTED",
        verifiedCommentReview: true,
        publisherUserId: publisher,
        githubHost: "github.com",
        submittedAt: "2026-09-01T00:00:00.000Z",
      });
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "pr_comment",
        }),
      ).toBe(publisher !== "12345");
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: publisher === "12345" ? "RESERVED" : "POST_FENCED",
      });
    } finally {
      database.close();
    }
  });
}

test("confirmed native manual COMMENT covers auto head after snapshots and mutable job identity move on", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'manual' WHERE id = ?").run(job.id);
    const { input, owner } = nativePublicationFor(job, descriptionSnapshotKey);
    const action = repositories.materializePublicationIntentV2(input);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected manual native reservation");
    expect(
      repositories.hasAutoSelfReviewCoverage(repository.id, 7, headSha, { host: "github.com", userId: "12345" }),
    ).toBeFalse();
    expect(
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(input),
        bodyDigest: input.nativeAuthority.bodyDigest,
        publisherUserId: input.publisherUserId,
        publisherHost: input.publisherHost,
        claimToken: reservation.claimToken,
        target: "pr_comment",
      }),
    ).toBeTrue();
    expect(
      repositories.hasAutoSelfReviewCoverage(repository.id, 7, headSha, { host: "github.com", userId: "12345" }),
    ).toBeFalse();
    expect(
      repositories.confirmPublicationPostV2({
        ...action,
        publicationTarget: "pr_comment",
        review: publicationReview("pr_comment"),
      }),
    ).toBeTrue();
    expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([
      {
        publisherUserId: "12345",
        githubHost: "github.com",
        verifiedCommentReview: true,
      },
    ]);
    // Retained native confirmation, not the latest dashboard snapshot or mutable
    // job row, is independently sufficient historical completion evidence.
    database.sqlite.exec("DELETE FROM completed_review_snapshots");
    const successor = advanceNativeEpoch(repositories);
    expect(successor.job.requestEpoch).not.toBe(job.requestEpoch);
    expect(
      repositories.hasAutoSelfReviewCoverage(repository.id, 7, headSha, { host: "github.com", userId: "12345" }),
    ).toBeTrue();
    expect(
      repositories.hasAutoSelfReviewCoverage(repository.id, 7, headSha, { host: "github.com", userId: "98765" }),
    ).toBeFalse();
    expect(
      repositories.hasAutoSelfReviewCoverage(repository.id, 7, headSha, { host: "ghe.example.com", userId: "12345" }),
    ).toBeFalse();
  } finally {
    database.close();
  }
});

for (const state of ["POST_FENCED", "AMBIGUOUS", "RECONCILING"] as const) {
  test(`auto-self ${state} retains original POST barrier across fresh description/CI and toggle cycles`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories, undefined, "auto_self");
      const { input, owner } = nativePublicationFor(job, descriptionSnapshotKey);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected native reservation");
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "pr_comment",
        }),
      ).toBeTrue();
      if (state !== "POST_FENCED")
        expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "pr_comment")).toBeTrue();
      repositories.cancelReviewJob(owner.jobId, owner.jobClaimToken, "publication_ambiguous");
      if (state === "RECONCILING") expect(repositories.claimPublicationReconciliationWork(1)).toHaveLength(1);
      const original = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id);
      const originalAction = database.sqlite
        .query("SELECT * FROM action_reservations WHERE id = ?")
        .get(action.actionId);
      const originalIntent = database.sqlite
        .query("SELECT * FROM review_publication_intents WHERE id = ?")
        .get(action.intentId);
      const edited = createDescriptionObservationV1({ title: "Auto-self edit", body: "Cannot escape unresolved POST" });
      expect(
        repositories.reconcileAutomaticDescriptionEdit({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          reviewConfigId,
          policyDigest,
          requestAuthority: "auto_self",
          requestEpoch: job.requestEpoch!,
          autoSelfReviewUserId: "12345",
          autoSelfReviewHost: "github.com",
          status: "PASSED",
          ...passingCiProof,
          observedDescriptionDigest: edited.observedDescriptionDigest,
          projectionDigest: edited.projection.projectionDigest,
          projection: edited.projection,
        }),
      ).toEqual({ outcome: "not_admitted" });
      for (const enabled of [0, 1]) {
        database.sqlite.query("UPDATE repositories SET auto_self_review = ?").run(enabled);
        repositories.recordCiAndEnqueue(
          repository.id,
          7,
          headSha,
          "PASSED",
          undefined,
          {
            baseSha,
            reviewConfigId,
            policyDigest,
            requestEpoch: job.requestEpoch!,
            autoSelfReviewUserId: "12345",
            autoSelfReviewHost: "github.com",
            ciFingerprint: changedCiFingerprint,
            observedDescriptionDigest: "f".repeat(64),
            projectionDigest: "e".repeat(64),
          },
          false,
          true,
          0,
          undefined,
          passingCiPolicy,
          "auto_self",
        );
        expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id)).toEqual(original);
        expect(repositories.claimNextReviewJob()).toBeNull();
      }
      expect(database.sqlite.query("SELECT state FROM action_reservations").all()).toEqual([{ state }]);
      expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
        originalAction,
      );
      expect(
        database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId),
      ).toEqual(originalIntent);
      expect(
        repositories.hasAutoSelfReviewCoverage(repository.id, 7, headSha, { host: "github.com", userId: "12345" }),
      ).toBeFalse();
    } finally {
      database.close();
    }
  });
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
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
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
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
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
      publisherUserId: identity.publisherUserId,
      publisherHost: identity.publisherHost,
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
    expect(
      database.sqlite.query("SELECT publication_protocol FROM action_reservations WHERE id = ?").get(action.actionId),
    ).toEqual({ publication_protocol: "github_review_v1" });
    expect(() =>
      database.sqlite
        .query("UPDATE action_reservations SET publication_protocol = NULL WHERE id = ?")
        .run(action.actionId),
    ).toThrow("publication protocol");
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
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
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
      ...passingCiProof,
    });

    expect(repositories.reservePublicationIntentV2(unreservedAction.intentId, unreservedAction.actionId)).toBeNull();
    expect(
      repositories.fencePublicationV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        publisherUserId: identity.publisherUserId,
        publisherHost: identity.publisherHost,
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

test("a compatible wrong-head CI observation is an owned fence barrier; a later failed or running CI of the same head is not", () => {
  const scenarios: readonly {
    readonly headSha: string;
    readonly status: "FAILED" | "PASSED" | "PENDING";
    readonly running: boolean;
    readonly sourcePolicy?: { readonly reviewConfigId: string; readonly policyDigest: string };
    readonly fences: boolean;
  }[] = [
    { headSha, status: "FAILED", running: false, sourcePolicy: { reviewConfigId, policyDigest }, fences: true },
    {
      headSha: "f".repeat(40),
      status: "PASSED",
      running: false,
      sourcePolicy: { reviewConfigId, policyDigest },
      fences: false,
    },
    { headSha, status: "PENDING", running: true, fences: true },
  ];
  for (const scenario of scenarios) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
      const identity = {
        channel: "ci_failure" as const,
        publisherUserId: "12345",
        publisherLogin: "parang-reviewer",
        publisherHost: "github.com",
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
          publisherUserId: identity.publisherUserId,
          publisherHost: identity.publisherHost,
        }),
      ).toBe(scenario.fences);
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
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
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
        publisherUserId: identity.publisherUserId,
        publisherHost: identity.publisherHost,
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
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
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
    // The worker that owned the claim is gone: its leases expire and recovery reclaims them.
    const expired = "2000-01-01T00:00:00.000Z";
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?").run(expired, job.id);
    database.sqlite
      .query("UPDATE action_reservations SET lease_expires_at = ? WHERE id = ?")
      .run(expired, action.actionId);
    repositories.reconcileExpiredLeases();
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
        publisherUserId: identity.publisherUserId,
        publisherHost: identity.publisherHost,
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
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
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
        publisherUserId: identity.publisherUserId,
        publisherHost: identity.publisherHost,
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
        publisherUserId: identity.publisherUserId,
        publisherHost: identity.publisherHost,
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
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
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
        publisherUserId: identity.publisherUserId,
        publisherHost: identity.publisherHost,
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

test("superseded pre-reserve native publication remains pending across a head change and never blocks the new head", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const originalAction = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId);
    const originalIntent = database.sqlite
      .query("SELECT * FROM review_publication_intents WHERE id = ?")
      .get(action.intentId);
    expect(originalAction).toMatchObject({
      state: "PENDING",
      owner_job_id: owner.jobId,
      owner_job_epoch: owner.jobEpoch,
      owner_claim_token: owner.jobClaimToken,
      claim_token: null,
      publication_target: null,
      post_fenced_at: null,
      released_at: null,
    });
    expect(originalIntent).toMatchObject({
      state: "PENDING",
      identity_digest: action.identityDigest,
      body: input.body,
      body_digest: input.nativeAuthority.bodyDigest,
      released_at: null,
    });
    const reader = createControlReviewReader(database);
    expect(reader.get(owner.jobId)).toMatchObject({
      publicationState: "PENDING",
      publication: { id: action.actionId, state: "PENDING", prePostDisposition: "LIVE" },
    });
    // Head B is observed before the A pair is reserved. The head change cancels
    // the live A owner but leaves its pre-fence intent/action pair untouched.
    observeReviewHead(repositories, headBSha, headBRequestEpoch);
    expect(
      database.sqlite
        .query("SELECT state, completion_code, claim_token, evidence_epoch FROM review_jobs WHERE id = ?")
        .get(owner.jobId),
    ).toEqual({
      state: "CANCELLED",
      completion_code: "head_changed",
      claim_token: null,
      evidence_epoch: owner.jobEpoch,
    });
    expect(
      database.sqlite
        .query("SELECT state, outcome_kind, outcome_code, phase FROM review_runs WHERE id = ?")
        .get(owner.jobClaimToken),
    ).toEqual({
      state: "CANCELLED",
      outcome_kind: "claim_cancelled",
      outcome_code: "head_changed",
      phase: "admission",
    });
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
      originalAction,
    );
    expect(database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId)).toEqual(
      originalIntent,
    );
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([
      { headSha: headBSha, requestEpoch: headBRequestEpoch },
    ]);
    for (const projected of [
      reader.get(owner.jobId),
      reader.list({ repositoryId: repository.id }).find((job) => job.id === owner.jobId),
    ]) {
      expect(projected).not.toHaveProperty("publicationState");
      expect(projected?.publication).toMatchObject({
        id: action.actionId,
        state: "PENDING",
        prePostDisposition: "SUPERSEDED_PRE_POST",
      });
    }
    const staleFence = () =>
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(input),
        bodyDigest: input.nativeAuthority.bodyDigest,
        publisherUserId: input.publisherUserId,
        publisherHost: input.publisherHost,
        claimToken: owner.jobClaimToken,
        target: "formal_review",
      });
    expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
    expect(staleFence()).toBeFalse();
    expect(repositories.publicationActionIsActiveV2(action.intentId, action.actionId)).toBeFalse();
    expect(repositories.claimPublicationReconciliationWork(1)).toEqual([]);
    expect(
      repositories.applyPublicationReconciliationObservation({
        reconciliationToken: "stale-reconciliation",
        actionId: action.actionId,
        intentId: action.intentId,
        identityDigest: action.identityDigest,
        publicationTarget: "formal_review",
        observation: "NOT_OBSERVED",
      }),
    ).toBe("conflict");
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
      originalAction,
    );
    expect(database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId)).toEqual(
      originalIntent,
    );
    // Head B is admitted and published while the retained A pair is still present.
    const headB = claimPassedHead(repositories, headBSha, headBRequestEpoch, headBCiFingerprint);
    expect(headB.job.id).not.toBe(owner.jobId);
    expect(headB.job.headSha).toBe(headBSha);
    const publicationB = nativePublicationFor(headB.job, headB.descriptionSnapshotKey, headBSha);
    const actionB = repositories.materializePublicationIntentV2(publicationB.input);
    expect(actionB.intentId).not.toBe(action.intentId);
    expect(actionB.actionId).not.toBe(action.actionId);
    const reservationB = repositories.reservePublicationIntentV2(
      actionB.intentId,
      actionB.actionId,
      publicationB.owner,
    );
    if (!reservationB) throw new Error("expected head B publication reservation");
    expect(
      repositories.fencePublicationV2({
        ...actionB,
        actionKey: publicationActionKeyV2(publicationB.input),
        bodyDigest: publicationB.input.nativeAuthority.bodyDigest,
        publisherUserId: publicationB.input.publisherUserId,
        publisherHost: publicationB.input.publisherHost,
        claimToken: reservationB.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(
      repositories.confirmPublicationPostV2({
        ...actionB,
        publicationTarget: "formal_review",
        review: publicationReview("formal_review", headBSha),
      }),
    ).toBeTrue();
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
      originalAction,
    );
    expect(database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId)).toEqual(
      originalIntent,
    );
    expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
    expect(staleFence()).toBeFalse();
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(actionB.actionId)).toEqual({
      state: "CONFIRMED",
    });
    expect(
      database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(actionB.intentId),
    ).toEqual({ state: "CONFIRMED" });
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([
      { headSha: headBSha, requestEpoch: headBRequestEpoch },
    ]);
    const executions = repositories.dashboardReviewExecutions();
    expect(executions.find((execution) => execution.jobId === owner.jobId)).toMatchObject({
      jobId: owner.jobId,
      headSha,
      state: "CANCELLED",
      cancellable: false,
      outcomeCode: "head_changed",
      summary: "Pull request head changed after admission.",
    });
    expect(executions.find((execution) => execution.jobId === headB.job.id)).toMatchObject({
      jobId: headB.job.id,
      headSha: headBSha,
      state: "COMPLETED",
      cancellable: false,
      outcomeCode: "publication_confirmed",
      summary: "Review submitted to GitHub.",
      result: {
        reviewState: "APPROVED",
        headSha: headBSha,
        submittedAt: requestEpoch,
        reviewUrl: "https://github.com/acme/outcomes/pull/7#pullrequestreview-555",
      },
    });
  } finally {
    database.close();
  }
});

test("a retained superseded pre-reserve publication does not satisfy or block A->B->A publication", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input: inputA, owner: ownerA } = nativePublication(repositories);
    const actionA = repositories.materializePublicationIntentV2(inputA);
    const originalActionA = database.sqlite
      .query("SELECT * FROM action_reservations WHERE id = ?")
      .get(actionA.actionId);
    const originalIntentA = database.sqlite
      .query("SELECT * FROM review_publication_intents WHERE id = ?")
      .get(actionA.intentId);
    observeReviewHead(repositories, headBSha, headBRequestEpoch);
    const headB = claimPassedHead(repositories, headBSha, headBRequestEpoch, headBCiFingerprint);
    const publicationB = nativePublicationFor(headB.job, headB.descriptionSnapshotKey, headBSha);
    const actionB = repositories.materializePublicationIntentV2(publicationB.input);
    const reservationB = repositories.reservePublicationIntentV2(
      actionB.intentId,
      actionB.actionId,
      publicationB.owner,
    );
    if (!reservationB) throw new Error("expected head B publication reservation");
    expect(
      repositories.fencePublicationV2({
        ...actionB,
        actionKey: publicationActionKeyV2(publicationB.input),
        bodyDigest: publicationB.input.nativeAuthority.bodyDigest,
        publisherUserId: publicationB.input.publisherUserId,
        publisherHost: publicationB.input.publisherHost,
        claimToken: reservationB.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(
      repositories.confirmPublicationPostV2({
        ...actionB,
        publicationTarget: "formal_review",
        review: publicationReview("formal_review", headBSha),
      }),
    ).toBeTrue();
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(actionA.actionId)).toEqual(
      originalActionA,
    );
    expect(
      database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(actionA.intentId),
    ).toEqual(originalIntentA);
    // B completed and its request was cleared, so neither an uncleared other-head
    // request nor live work witnesses another head. The valid retained A pair
    // falls back to UNKNOWN and keeps raw and top-level PENDING.
    const reader = createControlReviewReader(database);
    for (const projected of [
      reader.get(ownerA.jobId),
      reader.list({ repositoryId: repository.id }).find((job) => job.id === ownerA.jobId),
    ]) {
      expect(projected).toMatchObject({
        publicationState: "PENDING",
        publication: { id: actionA.actionId, state: "PENDING", prePostDisposition: "UNKNOWN" },
      });
    }
    // Returning to A reuses the durable A job row under a new request/evidence
    // epoch; the retained old A pair stays pending and neither answers nor blocks it.
    observeReviewHead(repositories, headSha, returnedHeadRequestEpoch);
    expect(reader.get(ownerA.jobId)?.publication).toMatchObject({
      id: actionA.actionId,
      state: "PENDING",
      prePostDisposition: "UNKNOWN",
    });
    const returnedHead = claimPassedHead(repositories, headSha, returnedHeadRequestEpoch, ciFingerprint);
    expect(reader.get(ownerA.jobId)?.publication).toBeUndefined();
    expect(returnedHead.job.id).toBe(ownerA.jobId);
    expect(returnedHead.job.headSha).toBe(headSha);
    expect(returnedHead.job.requestEpoch).toBe(returnedHeadRequestEpoch);
    expect(returnedHead.job.evidenceEpoch).not.toBe(ownerA.jobEpoch);
    expect(returnedHead.job.claimToken).not.toBe(ownerA.jobClaimToken);
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(actionA.actionId)).toEqual(
      originalActionA,
    );
    expect(
      database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(actionA.intentId),
    ).toEqual(originalIntentA);
    expect(repositories.reservePublicationIntentV2(actionA.intentId, actionA.actionId, ownerA)).toBeNull();
    expect(
      repositories.fencePublicationV2({
        ...actionA,
        actionKey: publicationActionKeyV2(inputA),
        bodyDigest: inputA.nativeAuthority.bodyDigest,
        publisherUserId: inputA.publisherUserId,
        publisherHost: inputA.publisherHost,
        claimToken: ownerA.jobClaimToken,
        target: "formal_review",
      }),
    ).toBeFalse();
    const publicationA2 = nativePublicationFor(returnedHead.job, returnedHead.descriptionSnapshotKey);
    const actionA2 = repositories.materializePublicationIntentV2(publicationA2.input);
    expect(actionA2.intentId).not.toBe(actionA.intentId);
    expect(actionA2.actionId).not.toBe(actionA.actionId);
    expect(actionA2.intentId).not.toBe(actionB.intentId);
    expect(actionA2.actionId).not.toBe(actionB.actionId);
    const reservationA2 = repositories.reservePublicationIntentV2(
      actionA2.intentId,
      actionA2.actionId,
      publicationA2.owner,
    );
    if (!reservationA2) throw new Error("expected returned head A publication reservation");
    expect(
      repositories.fencePublicationV2({
        ...actionA2,
        actionKey: publicationActionKeyV2(publicationA2.input),
        bodyDigest: publicationA2.input.nativeAuthority.bodyDigest,
        publisherUserId: publicationA2.input.publisherUserId,
        publisherHost: publicationA2.input.publisherHost,
        claimToken: reservationA2.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(
      repositories.confirmPublicationPostV2({
        ...actionA2,
        publicationTarget: "formal_review",
        review: publicationReview("formal_review", headSha),
      }),
    ).toBeTrue();
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(actionA.actionId)).toEqual(
      originalActionA,
    );
    expect(
      database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(actionA.intentId),
    ).toEqual(originalIntentA);
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(actionB.actionId)).toEqual({
      state: "CONFIRMED",
    });
    expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(actionA2.actionId)).toEqual({
      state: "CONFIRMED",
    });
    expect(
      database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(actionA2.intentId),
    ).toEqual({ state: "CONFIRMED" });
    expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([
      { headSha, requestEpoch: returnedHeadRequestEpoch },
    ]);
  } finally {
    database.close();
  }
});

for (const state of ["POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED", "ABSENT"] as const) {
  test(`a native ${state} publication survives a head change and remains settlement-owned`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected native publication reservation");
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(input),
          bodyDigest: input.nativeAuthority.bodyDigest,
          publisherUserId: input.publisherUserId,
          publisherHost: input.publisherHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      let reconciliationWork: ReturnType<Repositories["claimPublicationReconciliationWork"]>[number] | undefined;
      if (state === "AMBIGUOUS" || state === "RECONCILING" || state === "ABSENT")
        expect(
          repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review"),
        ).toBeTrue();
      if (state === "RECONCILING" || state === "ABSENT") {
        reconciliationWork = repositories.claimPublicationReconciliationWork(1)[0];
        if (!reconciliationWork) throw new Error("expected publication reconciliation work");
      }
      if (state === "ABSENT") {
        expect(
          repositories.applyPublicationReconciliationObservation({
            ...reconciliationWork!,
            observation: "NOT_OBSERVED",
          }),
        ).toBe("inconclusive");
        database.sqlite
          .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", action.actionId);
        const next = repositories.claimPublicationReconciliationWork(1)[0];
        if (!next) throw new Error("expected second publication reconciliation work");
        expect(repositories.applyPublicationReconciliationObservation({ ...next, observation: "NOT_OBSERVED" })).toBe(
          "absent",
        );
      }
      if (state === "CONFIRMED")
        expect(
          repositories.confirmPublicationPostV2({
            ...action,
            publicationTarget: "formal_review",
            review: publicationReview(),
          }),
        ).toBeTrue();
      const actionBefore = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId);
      const intentBefore = database.sqlite
        .query("SELECT * FROM review_publication_intents WHERE id = ?")
        .get(action.intentId);
      const jobBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId);
      const runBefore = database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(owner.jobClaimToken);
      expect(actionBefore).toMatchObject({ state, publication_target: "formal_review" });
      expect(intentBefore).toMatchObject({
        state: state === "POST_FENCED" || state === "AMBIGUOUS" || state === "RECONCILING" ? "ACTIVE" : state,
      });
      if (state === "POST_FENCED" || state === "AMBIGUOUS" || state === "RECONCILING") {
        expect(jobBefore).toMatchObject({ state: "RUNNING", claim_token: owner.jobClaimToken });
        expect(runBefore).toMatchObject({ state: "RUNNING" });
      } else if (state === "CONFIRMED") {
        expect(jobBefore).toMatchObject({
          state: "COMPLETED",
          completion_code: "completed_publication",
          claim_token: null,
        });
        expect(runBefore).toMatchObject({ state: "COMPLETED", outcome_code: "publication_confirmed" });
      } else {
        expect(jobBefore).toMatchObject({ state: "FAILED", completion_code: "publication_absent", claim_token: null });
        expect(runBefore).toMatchObject({ state: "FAILED", outcome_code: "publication_absent" });
      }
      // The head change must neither cancel the fenced owner nor release its pair.
      observeReviewHead(repositories, headBSha, headBRequestEpoch);
      expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
        actionBefore,
      );
      expect(
        database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId),
      ).toEqual(intentBefore);
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(owner.jobId)).toEqual(jobBefore);
      expect(database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(owner.jobClaimToken)).toEqual(
        runBefore,
      );
      expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([
        { headSha: headBSha, requestEpoch: headBRequestEpoch },
      ]);
      if (state === "POST_FENCED" || state === "AMBIGUOUS" || state === "RECONCILING") {
        if (state === "POST_FENCED") {
          expect(
            repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review"),
          ).toBeTrue();
          reconciliationWork = repositories.claimPublicationReconciliationWork(1)[0];
          if (!reconciliationWork) throw new Error("expected publication reconciliation work after head change");
        } else if (state === "AMBIGUOUS") {
          reconciliationWork = repositories.claimPublicationReconciliationWork(1)[0];
          if (!reconciliationWork) throw new Error("expected publication reconciliation work after head change");
        }
        expect(
          repositories.applyPublicationReconciliationObservation({
            ...reconciliationWork!,
            observation: "MATCH",
            review: publicationReview(),
          }),
        ).toBe("confirmed");
        expect(
          database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId),
        ).toEqual({ state: "CONFIRMED" });
        expect(
          database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(action.intentId),
        ).toEqual({ state: "CONFIRMED" });
        expect(
          database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(owner.jobId),
        ).toEqual({ state: "COMPLETED", completion_code: "completed_publication" });
        expect(
          database.sqlite.query("SELECT state, outcome_code FROM review_runs WHERE id = ?").get(owner.jobClaimToken),
        ).toEqual({ state: "COMPLETED", outcome_code: "publication_reconciled" });
        expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([
          { headSha: headBSha, requestEpoch: headBRequestEpoch },
        ]);
      }
    } finally {
      database.close();
    }
  });
}

function expectStructurallyUnclassifiedPrePost(
  database: ParangDatabase,
  reader: ReturnType<typeof createControlReviewReader>,
  jobId: string,
  actionId: string,
) {
  expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(actionId)).toEqual({
    state: "PENDING",
  });
  for (const projected of [
    reader.get(jobId),
    reader.list({ repositoryId: repository.id }).find((job) => job.id === jobId),
  ]) {
    expect(projected).toMatchObject({
      publicationState: "PENDING",
      publication: { id: actionId, state: "PENDING" },
    });
    expect(projected?.publication).not.toHaveProperty("prePostDisposition");
  }
}

function removeNativePublisherBinding(database: ParangDatabase, intentId: string) {
  database.sqlite.exec("DROP TRIGGER IF EXISTS review_publication_intents_publisher_immutable_v88");
  database.sqlite.exec("DROP TRIGGER IF EXISTS review_publication_intents_publisher_seal_v92");
  database.sqlite
    .query(
      "UPDATE review_publication_intents SET publisher_user_id = NULL, publisher_login = NULL, publisher_host = NULL WHERE id = ?",
    )
    .run(intentId);
}

function insertPrePostPublisherReceipt(
  database: ParangDatabase,
  intentId: string,
  actionId: string,
  override: {
    readonly receiptId?: string;
    readonly publisherLogin?: string;
    readonly publisherHost?: string;
    readonly identityDigest?: string;
    readonly actionKey?: string;
    readonly bodyDigest?: string;
    readonly marker?: string;
    readonly repositoryId?: string;
    readonly bypassExactTrigger?: boolean;
  } = {},
) {
  const intent = database.sqlite
    .query<
      { repository_id: string; identity_digest: string; action_key: string; body_digest: string; marker: string },
      [string]
    >(
      "SELECT repository_id, identity_digest, action_key, body_digest, marker FROM review_publication_intents WHERE id = ?",
    )
    .get(intentId);
  if (!intent) throw new Error("expected publication intent for pre-POST receipt");
  if (override.bypassExactTrigger)
    database.sqlite.exec("DROP TRIGGER IF EXISTS publication_pre_post_publishers_v1_exact_unfenced");
  database.sqlite
    .query(
      `INSERT INTO publication_pre_post_publishers_v1
        (receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
          marker, publisher_login, publisher_host, reason, evidence, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'runtime_pre_post_binding',
          'authenticated_publisher_exact_unfenced_intent', ?)`,
    )
    .run(
      override.receiptId ?? "prepost-proof-receipt",
      intentId,
      actionId,
      override.repositoryId ?? intent.repository_id,
      override.identityDigest ?? intent.identity_digest,
      override.actionKey ?? intent.action_key,
      override.bodyDigest ?? intent.body_digest,
      override.marker ?? intent.marker,
      override.publisherLogin ?? "parang-reviewer",
      override.publisherHost ?? "github.com",
      "2026-08-29T00:00:00.000Z",
    );
}

function attachRemoteOwnerReservation(
  database: ParangDatabase,
  repositories: Repositories,
  owner: { readonly jobId: string; readonly jobClaimToken: string },
  reservation: {
    readonly state: "RESERVED" | "RUNNING" | "RESULT_ACCEPTED";
    readonly sealIdentityDigest: string;
    readonly startedAt: string | null;
    readonly acceptedAt: string | null;
  },
) {
  const remote = repositories.computeEnvironments.add({
    label: "Remote publication verification",
    enabled: false,
    connection: { host: "review-worker" },
  });
  const changed = database.sqlite
    .query(
      `UPDATE compute_environment_reservations SET environment_id = ?, configuration_revision = ?,
        configuration_json = ?, state = ?, seal_identity_digest = ?, started_at = ?, accepted_at = ?
        WHERE claim_token = ? AND job_id = ?`,
    )
    .run(
      remote.id,
      remote.revision,
      JSON.stringify({ connection: { host: "review-worker" }, pinnedHostKey: null }),
      reservation.state,
      reservation.sealIdentityDigest,
      reservation.startedAt,
      reservation.acceptedAt,
      owner.jobClaimToken,
      owner.jobId,
    );
  expect(changed.changes).toBe(1);
  expect(
    database.sqlite
      .query("UPDATE review_runs SET environment_id = ? WHERE id = ? AND job_id = ?")
      .run(remote.id, owner.jobClaimToken, owner.jobId).changes,
  ).toBe(1);
  return remote;
}

function setupPostBoundaryNativePublication(
  database: ParangDatabase,
  repositories: Repositories,
  state: "POST_FENCED" | "AMBIGUOUS" | "RECONCILING" | "CONFIRMED" | "ABSENT",
) {
  const { input, owner } = nativePublication(repositories);
  const action = repositories.materializePublicationIntentV2(input);
  const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
  if (!reservation) throw new Error("expected native publication reservation");
  expect(
    repositories.fencePublicationV2({
      ...action,
      actionKey: publicationActionKeyV2(input),
      bodyDigest: input.nativeAuthority.bodyDigest,
      publisherUserId: input.publisherUserId,
      publisherHost: input.publisherHost,
      claimToken: reservation.claimToken,
      target: "formal_review",
    }),
  ).toBeTrue();
  let reconciliationWork: ReturnType<Repositories["claimPublicationReconciliationWork"]>[number] | undefined;
  if (state === "AMBIGUOUS" || state === "RECONCILING" || state === "ABSENT")
    expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBeTrue();
  if (state === "RECONCILING" || state === "ABSENT") {
    reconciliationWork = repositories.claimPublicationReconciliationWork(1)[0];
    if (!reconciliationWork) throw new Error("expected publication reconciliation work");
  }
  if (state === "ABSENT") {
    expect(
      repositories.applyPublicationReconciliationObservation({
        ...reconciliationWork!,
        observation: "NOT_OBSERVED",
      }),
    ).toBe("inconclusive");
    database.sqlite
      .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", action.actionId);
    const next = repositories.claimPublicationReconciliationWork(1)[0];
    if (!next) throw new Error("expected second publication reconciliation work");
    expect(repositories.applyPublicationReconciliationObservation({ ...next, observation: "NOT_OBSERVED" })).toBe(
      "absent",
    );
  }
  if (state === "CONFIRMED")
    expect(
      repositories.confirmPublicationPostV2({
        ...action,
        publicationTarget: "formal_review",
        review: publicationReview(),
      }),
    ).toBeTrue();
  return { action, owner };
}

for (const fixture of ["running", "cancelled"] as const) {
  for (const drift of [
    { label: "request epoch", column: "request_epoch", value: "1999-01-01T00:00:00.000Z" },
    { label: "CI fingerprint", column: "ci_fingerprint", value: "f".repeat(64) },
    { label: "NULL request epoch", column: "request_epoch", value: null },
    { label: "NULL CI fingerprint", column: "ci_fingerprint", value: null },
  ] as const) {
    test(`owner run ${drift.label} drift leaves a ${fixture} retained pre-POST pair structurally unclassified`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const { input, owner } = nativePublication(repositories);
        const action = repositories.materializePublicationIntentV2(input);
        if (fixture === "cancelled") observeReviewHead(repositories, headBSha, headBRequestEpoch);
        const reader = createControlReviewReader(database);
        if (fixture === "running")
          expect(reader.get(owner.jobId)).toMatchObject({
            publicationState: "PENDING",
            publication: { id: action.actionId, state: "PENDING", prePostDisposition: "LIVE" },
          });
        else {
          expect(reader.get(owner.jobId)).not.toHaveProperty("publicationState");
          expect(reader.get(owner.jobId)?.publication).toMatchObject({
            id: action.actionId,
            state: "PENDING",
            prePostDisposition: "SUPERSEDED_PRE_POST",
          });
        }
        database.sqlite
          .query(`UPDATE review_runs SET ${drift.column} = ? WHERE id = ?`)
          .run(drift.value, owner.jobClaimToken);
        expectStructurallyUnclassifiedPrePost(database, reader, owner.jobId, action.actionId);
      } finally {
        database.close();
      }
    });
  }
}

test("a valid pre-POST pair without live or supersession corroboration falls back to UNKNOWN", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const reader = createControlReviewReader(database);
    expect(reader.get(owner.jobId)?.publication).toMatchObject({ prePostDisposition: "LIVE" });
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", owner.jobId);
    for (const projected of [
      reader.get(owner.jobId),
      reader.list({ repositoryId: repository.id }).find((job) => job.id === owner.jobId),
    ]) {
      expect(projected).toMatchObject({
        publicationState: "PENDING",
        publication: { id: action.actionId, state: "PENDING", prePostDisposition: "UNKNOWN" },
      });
    }
  } finally {
    database.close();
  }
});

type CompetingPrePostScope = "live_same_head" | "live_other_head";
type CompetingLeaseCase = "expired" | "null" | "at" | "at+1ms" | "at-1ms" | "unexpired";
type CompetingRunCase = "running" | "missing" | "cancelled" | "other-job" | "none";
const competingJobBaseSha = "f".repeat(40);
const competingEvidenceEpoch = "3".repeat(64);
const competingRequestEpoch = requestEpoch;
const competingCiFingerprint = "4".repeat(64);

function setupCompetingPrePostPair(repositories: Repositories, scope: CompetingPrePostScope) {
  const { input, owner } = nativePublication(repositories);
  const action = repositories.materializePublicationIntentV2(input);
  observeReviewHead(repositories, headBSha, headBRequestEpoch);
  expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([
    { headSha: headBSha, requestEpoch: headBRequestEpoch },
  ]);
  if (scope === "live_other_head") {
    repositories.clearReviewRequest(repository.id, 7, "projection_hidden");
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
  }
  return { action, owner };
}

function insertReviewJobFixture(
  database: ParangDatabase,
  input: {
    readonly id: string;
    readonly headSha: string;
    readonly state: "QUEUED" | "RUNNING" | "CANCELLED";
    readonly claimToken: string | null;
    readonly leaseExpiresAt: string | null;
    readonly baseSha?: string;
  },
) {
  database.sqlite
    .query(
      `INSERT INTO review_jobs
        (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state,
          requested_at, evidence_epoch, request_epoch, ci_fingerprint, claim_token, lease_expires_at)
       VALUES (?, ?, 7, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      repository.id,
      input.headSha,
      input.baseSha ?? competingJobBaseSha,
      reviewConfigId,
      input.state,
      requestEpoch,
      competingEvidenceEpoch,
      competingRequestEpoch,
      competingCiFingerprint,
      input.claimToken,
      input.leaseExpiresAt,
    );
}

function insertReviewRunFixture(
  database: ParangDatabase,
  input: {
    readonly id: string;
    readonly jobId: string;
    readonly state: "RUNNING" | "CANCELLED";
  },
) {
  database.sqlite
    .query(
      `INSERT INTO review_runs
        (id, job_id, attempt, state, started_at, evidence_epoch, request_epoch, ci_fingerprint)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.jobId,
      input.state,
      requestEpoch,
      competingEvidenceEpoch,
      competingRequestEpoch,
      competingCiFingerprint,
    );
}

function insertCompetingFixture(
  database: ParangDatabase,
  input: {
    readonly jobId: string;
    readonly headSha: string;
    readonly state: "RUNNING" | "QUEUED";
    readonly leaseExpiresAt: string | null;
    readonly run: CompetingRunCase;
  },
) {
  const runId = `${input.jobId}-run`;
  const claimToken = input.run === "none" ? null : runId;
  insertReviewJobFixture(database, {
    id: input.jobId,
    headSha: input.headSha,
    state: input.state,
    claimToken,
    leaseExpiresAt: input.leaseExpiresAt,
  });
  if (input.run === "missing" || input.run === "none") return;
  if (input.run === "other-job") {
    const otherJobId = `${input.jobId}-other-job`;
    insertReviewJobFixture(database, {
      id: otherJobId,
      headSha: input.headSha,
      state: "CANCELLED",
      claimToken: null,
      leaseExpiresAt: null,
      baseSha: "9".repeat(40),
    });
    insertReviewRunFixture(database, { id: runId, jobId: otherJobId, state: "RUNNING" });
    return;
  }
  insertReviewRunFixture(database, {
    id: runId,
    jobId: input.jobId,
    state: input.run === "cancelled" ? "CANCELLED" : "RUNNING",
  });
}

function leaseExpiresAtFor(lease: CompetingLeaseCase, clock: number): string | null {
  switch (lease) {
    case "expired":
      return new Date(clock - 60_000).toISOString();
    case "null":
      return null;
    case "at":
      return new Date(clock).toISOString();
    case "at+1ms":
      return new Date(clock + 1).toISOString();
    case "at-1ms":
      return new Date(clock - 1).toISOString();
    case "unexpired":
      return new Date(clock + 60_000).toISOString();
  }
  throw new Error(`Unhandled competing lease case: ${lease}`);
}

function expectPrePostDisposition(
  reader: ReturnType<typeof createControlReviewReader>,
  ownerJobId: string,
  actionId: string,
  expected: "SUPERSEDED_PRE_POST" | "UNKNOWN",
) {
  for (const projected of [
    reader.get(ownerJobId),
    reader.list({ repositoryId: repository.id }).find((job) => job.id === ownerJobId),
  ]) {
    expect(projected?.publication).toMatchObject({
      id: actionId,
      state: "PENDING",
      prePostDisposition: expected,
    });
    if (expected === "SUPERSEDED_PRE_POST") expect(projected).not.toHaveProperty("publicationState");
    else expect(projected).toMatchObject({ publicationState: "PENDING" });
  }
}

function snapshotPrePostDatabase(database: ParangDatabase) {
  return {
    jobs: database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all(),
    runs: database.sqlite.query("SELECT * FROM review_runs ORDER BY id").all(),
    actions: database.sqlite.query("SELECT * FROM action_reservations ORDER BY id").all(),
    intents: database.sqlite.query("SELECT * FROM review_publication_intents ORDER BY id").all(),
    requests: database.sqlite.query("SELECT * FROM review_requests ORDER BY repository_id, pull_request_number").all(),
  };
}

test("expired competing RUNNING job is not live_other_head supersession proof and classification is read-only", () => {
  const clock = Date.now();
  setSystemTime(clock);
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { action, owner } = setupCompetingPrePostPair(repositories, "live_other_head");
    const competingJobId = "competing-other-head-running";
    const expiredLease = leaseExpiresAtFor("expired", clock);
    insertCompetingFixture(database, {
      jobId: competingJobId,
      headSha: headBSha,
      state: "RUNNING",
      leaseExpiresAt: expiredLease,
      run: "running",
    });
    const before = snapshotPrePostDatabase(database);
    const reader = createControlReviewReader(database);
    for (let read = 0; read < 2; read += 1) {
      expectPrePostDisposition(reader, owner.jobId, action.actionId, "UNKNOWN");
    }
    expect(snapshotPrePostDatabase(database)).toEqual(before);
    expect(
      database.sqlite.query("SELECT state, lease_expires_at FROM review_jobs WHERE id = ?").get(competingJobId),
    ).toEqual({ state: "RUNNING", lease_expires_at: expiredLease });
  } finally {
    setSystemTime();
    database.close();
  }
});

test("expired same-head RUNNING job is not live_same_head corroboration and classification is read-only", () => {
  const clock = Date.now();
  setSystemTime(clock);
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { action, owner } = setupCompetingPrePostPair(repositories, "live_same_head");
    const competingJobId = "competing-same-head-running";
    const expiredLease = leaseExpiresAtFor("expired", clock);
    insertCompetingFixture(database, {
      jobId: competingJobId,
      headSha,
      state: "RUNNING",
      leaseExpiresAt: expiredLease,
      run: "running",
    });
    const before = snapshotPrePostDatabase(database);
    const reader = createControlReviewReader(database);
    for (let read = 0; read < 2; read += 1) {
      expectPrePostDisposition(reader, owner.jobId, action.actionId, "SUPERSEDED_PRE_POST");
    }
    expect(snapshotPrePostDatabase(database)).toEqual(before);
    expect(
      database.sqlite.query("SELECT state, lease_expires_at FROM review_jobs WHERE id = ?").get(competingJobId),
    ).toEqual({ state: "RUNNING", lease_expires_at: expiredLease });
  } finally {
    setSystemTime();
    database.close();
  }
});

const competingLivenessCases: readonly {
  readonly label: string;
  readonly state: "RUNNING" | "QUEUED";
  readonly lease: CompetingLeaseCase;
  readonly run: CompetingRunCase;
  readonly live: boolean;
}[] = [
  { label: "NULL lease with RUNNING run", state: "RUNNING", lease: "null", run: "running", live: false },
  {
    label: "lease exactly at read time with RUNNING run",
    state: "RUNNING",
    lease: "at",
    run: "running",
    live: false,
  },
  {
    label: "lease one millisecond after read time with RUNNING run",
    state: "RUNNING",
    lease: "at+1ms",
    run: "running",
    live: true,
  },
  {
    label: "lease one millisecond before read time with RUNNING run",
    state: "RUNNING",
    lease: "at-1ms",
    run: "running",
    live: false,
  },
  {
    label: "unexpired lease without a review run",
    state: "RUNNING",
    lease: "unexpired",
    run: "missing",
    live: false,
  },
  {
    label: "unexpired lease with a cancelled review run",
    state: "RUNNING",
    lease: "unexpired",
    run: "cancelled",
    live: false,
  },
  {
    label: "unexpired lease with a review run bound to another job",
    state: "RUNNING",
    lease: "unexpired",
    run: "other-job",
    live: false,
  },
  {
    label: "unexpired lease without a claim token",
    state: "RUNNING",
    lease: "unexpired",
    run: "none",
    live: false,
  },
  {
    label: "unexpired lease with a RUNNING review run",
    state: "RUNNING",
    lease: "unexpired",
    run: "running",
    live: true,
  },
  { label: "QUEUED without lease or run", state: "QUEUED", lease: "null", run: "none", live: true },
];

for (const scope of ["live_same_head", "live_other_head"] as const) {
  for (const scenario of competingLivenessCases) {
    const outcome =
      scope === "live_same_head"
        ? scenario.live
          ? "prevents SUPERSEDED_PRE_POST"
          : "does not prevent SUPERSEDED_PRE_POST"
        : scenario.live
          ? "classifies SUPERSEDED_PRE_POST"
          : "stays UNKNOWN";
    test(`${scope} ${scenario.label} ${outcome}`, () => {
      const clock = Date.now();
      setSystemTime(clock);
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const { action, owner } = setupCompetingPrePostPair(repositories, scope);
        insertCompetingFixture(database, {
          jobId: `competing-${scope}-${scenario.lease}-${scenario.run}`,
          headSha: scope === "live_same_head" ? headSha : headBSha,
          state: scenario.state,
          leaseExpiresAt: leaseExpiresAtFor(scenario.lease, clock),
          run: scenario.run,
        });
        const reader = createControlReviewReader(database);
        const expected: "SUPERSEDED_PRE_POST" | "UNKNOWN" =
          scope === "live_same_head"
            ? scenario.live
              ? "UNKNOWN"
              : "SUPERSEDED_PRE_POST"
            : scenario.live
              ? "SUPERSEDED_PRE_POST"
              : "UNKNOWN";
        expectPrePostDisposition(reader, owner.jobId, action.actionId, expected);
      } finally {
        setSystemTime();
        database.close();
      }
    });
  }
}

const remoteProofTimestamp = "2026-08-29T00:00:00.000Z";
for (const fixture of ["running", "cancelled"] as const) {
  for (const contradiction of [
    "conflicting seal identity",
    "missing acceptance receipt",
    "missing start acknowledgement",
  ] as const) {
    test(`remote ${contradiction} leaves a ${fixture} retained pre-POST pair structurally unclassified`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const { input, owner } = nativePublication(repositories);
        const action = repositories.materializePublicationIntentV2(input);
        if (fixture === "cancelled") observeReviewHead(repositories, headBSha, headBRequestEpoch);
        const reservation =
          contradiction === "conflicting seal identity"
            ? {
                state: "RESULT_ACCEPTED" as const,
                sealIdentityDigest: "9".repeat(64),
                startedAt: remoteProofTimestamp,
                acceptedAt: remoteProofTimestamp,
              }
            : contradiction === "missing acceptance receipt"
              ? {
                  state: "RUNNING" as const,
                  sealIdentityDigest: action.identityDigest,
                  startedAt: remoteProofTimestamp,
                  acceptedAt: null,
                }
              : {
                  state: "RESERVED" as const,
                  sealIdentityDigest: action.identityDigest,
                  startedAt: null,
                  acceptedAt: null,
                };
        attachRemoteOwnerReservation(database, repositories, owner, reservation);
        expectStructurallyUnclassifiedPrePost(
          database,
          createControlReviewReader(database),
          owner.jobId,
          action.actionId,
        );
      } finally {
        database.close();
      }
    });
  }
  for (const mismatch of ["missing reservation", "local reservation", "local run"] as const) {
    test(`remote proof mismatch: ${mismatch} for ${fixture} never establishes disposition`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const { input, owner } = nativePublication(repositories);
        const action = repositories.materializePublicationIntentV2(input);
        if (fixture === "cancelled") observeReviewHead(repositories, headBSha, headBRequestEpoch);
        attachRemoteOwnerReservation(database, repositories, owner, {
          state: "RESULT_ACCEPTED",
          sealIdentityDigest: action.identityDigest,
          startedAt: remoteProofTimestamp,
          acceptedAt: remoteProofTimestamp,
        });
        const drift =
          mismatch === "missing reservation"
            ? "DELETE FROM compute_environment_reservations WHERE claim_token=?"
            : mismatch === "local run"
              ? "UPDATE review_runs SET environment_id='local' WHERE id=?"
              : "UPDATE compute_environment_reservations SET environment_id='local' WHERE claim_token=?";
        expect(database.sqlite.query(drift).run(owner.jobClaimToken).changes).toBe(1);
        expectStructurallyUnclassifiedPrePost(
          database,
          createControlReviewReader(database),
          owner.jobId,
          action.actionId,
        );
      } finally {
        database.close();
      }
    });
  }
  for (const shape of ["exact accepted remote seal", "local seal-only reservation"] as const) {
    test(`${shape} preserves a ${fixture} retained pre-POST pair`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const { input, owner } = nativePublication(repositories);
        const action = repositories.materializePublicationIntentV2(input);
        if (fixture === "cancelled") observeReviewHead(repositories, headBSha, headBRequestEpoch);
        if (shape === "exact accepted remote seal")
          attachRemoteOwnerReservation(database, repositories, owner, {
            state: "RESULT_ACCEPTED",
            sealIdentityDigest: action.identityDigest,
            startedAt: remoteProofTimestamp,
            acceptedAt: remoteProofTimestamp,
          });
        else
          database.sqlite
            .query(
              `UPDATE compute_environment_reservations SET environment_id = 'local',
                seal_identity_digest = ?, started_at = NULL, accepted_at = NULL WHERE claim_token = ?`,
            )
            .run("9".repeat(64), owner.jobClaimToken);
        const reader = createControlReviewReader(database);
        for (const projected of [
          reader.get(owner.jobId),
          reader.list({ repositoryId: repository.id }).find((job) => job.id === owner.jobId),
        ]) {
          if (fixture === "running")
            expect(projected).toMatchObject({
              publicationState: "PENDING",
              publication: { id: action.actionId, state: "PENDING", prePostDisposition: "LIVE" },
            });
          else {
            expect(projected).not.toHaveProperty("publicationState");
            expect(projected?.publication).toMatchObject({
              id: action.actionId,
              state: "PENDING",
              prePostDisposition: "SUPERSEDED_PRE_POST",
            });
          }
        }
      } finally {
        database.close();
      }
    });
  }
}

for (const mutation of [
  "missing pre-v92 publisher binding",
  "mismatched intent publisher host",
  "mismatched repository host",
  "contradictory pre-POST receipt host",
  "human operator legacy publisher history",
] as const) {
  test(`publisher proof with ${mutation} leaves the retained pre-POST pair structurally unclassified`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      if (mutation === "missing pre-v92 publisher binding") removeNativePublisherBinding(database, action.intentId);
      else if (mutation === "mismatched intent publisher host") {
        database.sqlite.exec("DROP TRIGGER IF EXISTS review_publication_intents_publisher_immutable_v88");
        database.sqlite
          .query("UPDATE review_publication_intents SET publisher_host = ? WHERE id = ?")
          .run("elsewhere.example", action.intentId);
      } else if (mutation === "mismatched repository host") {
        database.sqlite
          .query("UPDATE repositories SET github_host = ? WHERE id = ?")
          .run("elsewhere.example", repository.id);
      } else if (mutation === "contradictory pre-POST receipt host") {
        removeNativePublisherBinding(database, action.intentId);
        insertPrePostPublisherReceipt(database, action.intentId, action.actionId, {
          publisherHost: "elsewhere.example",
          bypassExactTrigger: true,
        });
      } else {
        const intent = database.sqlite
          .query<{ identity_digest: string; action_key: string; body_digest: string; marker: string }, [string]>(
            "SELECT identity_digest, action_key, body_digest, marker FROM review_publication_intents WHERE id = ?",
          )
          .get(action.intentId);
        if (!intent) throw new Error("expected retained publication intent");
        database.sqlite
          .query(
            `INSERT INTO legacy_publication_publishers_v1
              (request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
                marker, publication_target, publication_protocol, publisher_login, publisher_host, operator,
                reason, evidence_reference, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'formal_review', 'github_review_v1', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            "operator-history-proof",
            action.intentId,
            action.actionId,
            repository.id,
            intent.identity_digest,
            intent.action_key,
            intent.body_digest,
            intent.marker,
            "parang-reviewer",
            "github.com",
            "oncall@example.test",
            "Human operator retained exact historical publication evidence",
            "audit://operator-history/proof",
            "2026-08-29T00:00:00.000Z",
          );
      }
      expectStructurallyUnclassifiedPrePost(
        database,
        createControlReviewReader(database),
        owner.jobId,
        action.actionId,
      );
    } finally {
      database.close();
    }
  });
}

for (const fixture of ["running", "cancelled"] as const) {
  test(`an exact pre-POST publisher receipt preserves a ${fixture} retained pre-POST pair`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      if (fixture === "cancelled") observeReviewHead(repositories, headBSha, headBRequestEpoch);
      removeNativePublisherBinding(database, action.intentId);
      insertPrePostPublisherReceipt(database, action.intentId, action.actionId);
      const reader = createControlReviewReader(database);
      for (const projected of [
        reader.get(owner.jobId),
        reader.list({ repositoryId: repository.id }).find((job) => job.id === owner.jobId),
      ]) {
        if (fixture === "running")
          expect(projected).toMatchObject({
            publicationState: "PENDING",
            publication: { id: action.actionId, state: "PENDING", prePostDisposition: "LIVE" },
          });
        else {
          expect(projected).not.toHaveProperty("publicationState");
          expect(projected?.publication).toMatchObject({
            id: action.actionId,
            state: "PENDING",
            prePostDisposition: "SUPERSEDED_PRE_POST",
          });
        }
      }
    } finally {
      database.close();
    }
  });
}

for (const pairState of ["DEFERRED", "RESERVED"] as const) {
  test(`reader classifies a retained ${pairState}/${pairState === "DEFERRED" ? "DEFERRED" : "ACTIVE"} pre-POST pair as LIVE with unchanged active semantics`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
      if (!reservation) throw new Error("expected native publication reservation");
      if (pairState === "DEFERRED")
        expect(
          repositories.deferPublicationReservationV2(
            action.intentId,
            action.actionId,
            reservation.claimToken,
            "2026-08-29T01:00:00.000Z",
            "transient pre-POST deferral",
          ),
        ).toBeTrue();
      const expectedActionState = pairState === "DEFERRED" ? "DEFERRED" : "RESERVED";
      const expectedIntentState = pairState === "DEFERRED" ? "DEFERRED" : "ACTIVE";
      expect(database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual({
        state: expectedActionState,
      });
      expect(
        database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(action.intentId),
      ).toEqual({ state: expectedIntentState });
      expect(repositories.publicationActionIsActiveV2(action.intentId, action.actionId)).toBe(pairState === "RESERVED");
      const reader = createControlReviewReader(database);
      for (const projected of [
        reader.get(owner.jobId),
        reader.list({ repositoryId: repository.id }).find((job) => job.id === owner.jobId),
      ]) {
        expect(projected).toMatchObject({
          publicationState: pairState === "DEFERRED" ? "DEFERRED" : "PENDING",
          publication: {
            id: action.actionId,
            state: expectedActionState,
            prePostDisposition: "LIVE",
          },
        });
      }
    } finally {
      database.close();
    }
  });
}

test("stale reserved-token fence refusal keeps the RESERVED/ACTIVE pre-POST pair active and live", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { input, owner } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    const first = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!first) throw new Error("expected first native publication reservation");
    expect(
      repositories.deferPublicationReservationV2(
        action.intentId,
        action.actionId,
        first.claimToken,
        "2026-08-29T01:00:00.000Z",
        "transient pre-POST deferral",
      ),
    ).toBeTrue();
    const second = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!second) throw new Error("expected second native publication reservation");
    expect(second.claimToken).not.toBe(first.claimToken);
    const actionBefore = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId);
    const intentBefore = database.sqlite
      .query("SELECT * FROM review_publication_intents WHERE id = ?")
      .get(action.intentId);
    expect(actionBefore).toMatchObject({ state: "RESERVED", claim_token: second.claimToken });
    expect(intentBefore).toMatchObject({ state: "ACTIVE" });
    expect(repositories.publicationActionIsActiveV2(action.intentId, action.actionId)).toBeTrue();
    expect(
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(input),
        bodyDigest: input.nativeAuthority.bodyDigest,
        publisherUserId: input.publisherUserId,
        publisherHost: input.publisherHost,
        claimToken: first.claimToken,
        target: "formal_review",
      }),
    ).toBeFalse();
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
      actionBefore,
    );
    expect(database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId)).toEqual(
      intentBefore,
    );
    expect(repositories.publicationActionIsActiveV2(action.intentId, action.actionId)).toBeTrue();
    const reader = createControlReviewReader(database);
    for (const projected of [
      reader.get(owner.jobId),
      reader.list({ repositoryId: repository.id }).find((job) => job.id === owner.jobId),
    ]) {
      expect(projected).toMatchObject({
        publicationState: "PENDING",
        publication: { id: action.actionId, state: "RESERVED", prePostDisposition: "LIVE" },
      });
    }
  } finally {
    database.close();
  }
});

const contradictoryPrePostMutations: readonly {
  readonly label: string;
  readonly apply: (
    database: ParangDatabase,
    action: { readonly actionId: string; readonly intentId: string },
    owner: { readonly jobId: string; readonly jobClaimToken: string },
  ) => void;
}[] = [
  {
    label: "active unknown-result hold",
    apply: (database, _action, owner) => {
      database.sqlite
        .query("INSERT INTO local_unknown_result_holds_v1 VALUES (?, ?, ?, ?)")
        .run(owner.jobClaimToken, repository.id, 7, headSha);
    },
  },
  {
    label: "post-fence timestamp on a pre-POST action",
    apply: (database, action) => {
      database.sqlite
        .query("UPDATE action_reservations SET post_fenced_at = ? WHERE id = ?")
        .run(remoteProofTimestamp, action.actionId);
    },
  },
  {
    label: "confirmed timestamp on a pre-POST action",
    apply: (database, action) => {
      database.sqlite
        .query("UPDATE action_reservations SET confirmed_at = ? WHERE id = ?")
        .run(remoteProofTimestamp, action.actionId);
    },
  },
  {
    label: "absent timestamp on a pre-POST action",
    apply: (database, action) => {
      database.sqlite
        .query("UPDATE action_reservations SET absent_at = ? WHERE id = ?")
        .run(remoteProofTimestamp, action.actionId);
    },
  },
  {
    label: "released timestamp on a pre-POST action",
    apply: (database, action) => {
      database.sqlite
        .query("UPDATE action_reservations SET released_at = ? WHERE id = ?")
        .run(remoteProofTimestamp, action.actionId);
    },
  },
  {
    label: "reconciliation token on a pre-POST action",
    apply: (database, action) => {
      database.sqlite
        .query("UPDATE action_reservations SET reconciliation_token = ? WHERE id = ?")
        .run("reconciliation-proof", action.actionId);
    },
  },
  {
    label: "confirmed timestamp on a pre-POST intent",
    apply: (database, action) => {
      database.sqlite
        .query("UPDATE review_publication_intents SET confirmed_at = ? WHERE id = ?")
        .run(remoteProofTimestamp, action.intentId);
    },
  },
  {
    label: "absent timestamp on a pre-POST intent",
    apply: (database, action) => {
      database.sqlite
        .query("UPDATE review_publication_intents SET absent_at = ? WHERE id = ?")
        .run(remoteProofTimestamp, action.intentId);
    },
  },
  {
    label: "released timestamp on a pre-POST intent",
    apply: (database, action) => {
      database.sqlite
        .query("UPDATE review_publication_intents SET released_at = ? WHERE id = ?")
        .run(remoteProofTimestamp, action.intentId);
    },
  },
];

for (const mutation of contradictoryPrePostMutations) {
  test(`contradictory pre-POST proof (${mutation.label}) leaves raw and top-level PENDING unclassified`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { input, owner } = nativePublication(repositories);
      const action = repositories.materializePublicationIntentV2(input);
      const reader = createControlReviewReader(database);
      expect(reader.get(owner.jobId)?.publication).toMatchObject({ prePostDisposition: "LIVE" });
      mutation.apply(database, action, owner);
      expectStructurallyUnclassifiedPrePost(database, reader, owner.jobId, action.actionId);
    } finally {
      database.close();
    }
  });
}

for (const state of ["POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED", "ABSENT"] as const) {
  test(`post-boundary ${state} native publication omits prePostDisposition and keeps existing projection`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { action, owner } = setupPostBoundaryNativePublication(database, repositories, state);
      const reader = createControlReviewReader(database);
      const expectedPublicationState =
        state === "POST_FENCED" || state === "AMBIGUOUS"
          ? "AMBIGUOUS"
          : state === "RECONCILING"
            ? "RECONCILING"
            : state === "CONFIRMED"
              ? "COMPLETED"
              : null;
      for (const projected of [
        reader.get(owner.jobId),
        reader.list({ repositoryId: repository.id }).find((job) => job.id === owner.jobId),
      ]) {
        expect(projected?.publication).toMatchObject({
          id: action.actionId,
          state,
          target: "formal_review",
          verdict: "APPROVED",
        });
        expect(projected?.publication).not.toHaveProperty("prePostDisposition");
        if (expectedPublicationState === null) expect(projected).not.toHaveProperty("publicationState");
        else expect(projected).toMatchObject({ publicationState: expectedPublicationState });
      }
    } finally {
      database.close();
    }
  });
}

test("cleared-request fallback after B confirmation stays UNKNOWN across repeated and reopened reads", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-pre-post-reopen-"));
  const path = join(root, "parang.sqlite");
  let ownerAJobId = "";
  let actionAId = "";
  try {
    const firstDatabase = new ParangDatabase(path);
    try {
      const repositories = new Repositories(firstDatabase);
      const { input: inputA, owner: ownerA } = nativePublication(repositories);
      const actionA = repositories.materializePublicationIntentV2(inputA);
      ownerAJobId = ownerA.jobId;
      actionAId = actionA.actionId;
      observeReviewHead(repositories, headBSha, headBRequestEpoch);
      const headB = claimPassedHead(repositories, headBSha, headBRequestEpoch, headBCiFingerprint);
      const publicationB = nativePublicationFor(headB.job, headB.descriptionSnapshotKey, headBSha);
      const actionB = repositories.materializePublicationIntentV2(publicationB.input);
      const reservationB = repositories.reservePublicationIntentV2(
        actionB.intentId,
        actionB.actionId,
        publicationB.owner,
      );
      if (!reservationB) throw new Error("expected head B publication reservation");
      expect(
        repositories.fencePublicationV2({
          ...actionB,
          actionKey: publicationActionKeyV2(publicationB.input),
          bodyDigest: publicationB.input.nativeAuthority.bodyDigest,
          publisherUserId: publicationB.input.publisherUserId,
          publisherHost: publicationB.input.publisherHost,
          claimToken: reservationB.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(
        repositories.confirmPublicationPostV2({
          ...actionB,
          publicationTarget: "formal_review",
          review: publicationReview("formal_review", headBSha),
        }),
      ).toBeTrue();
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      const reader = createControlReviewReader(firstDatabase);
      // B completed and its request is cleared, leaving neither request nor live
      // job evidence for another head; the valid retained A pair falls back to
      // UNKNOWN and keeps raw and top-level PENDING.
      for (let read = 0; read < 2; read++) {
        for (const projected of [
          reader.get(ownerA.jobId),
          reader.list({ repositoryId: repository.id }).find((job) => job.id === ownerA.jobId),
        ]) {
          expect(projected).toMatchObject({
            publicationState: "PENDING",
            publication: { id: actionA.actionId, state: "PENDING", prePostDisposition: "UNKNOWN" },
          });
        }
      }
      const executions = repositories.dashboardReviewExecutions();
      expect(executions.find((execution) => execution.jobId === ownerA.jobId)).toMatchObject({
        state: "CANCELLED",
        outcomeCode: "head_changed",
      });
      expect(executions.find((execution) => execution.jobId === headB.job.id)).toMatchObject({
        state: "COMPLETED",
        outcomeCode: "publication_confirmed",
      });
    } finally {
      firstDatabase.close();
    }
    const reopened = new ParangDatabase(path);
    try {
      const reader = createControlReviewReader(reopened);
      for (const projected of [
        reader.get(ownerAJobId),
        reader.list({ repositoryId: repository.id }).find((job) => job.id === ownerAJobId),
      ]) {
        expect(projected).toMatchObject({
          publicationState: "PENDING",
          publication: { id: actionAId, state: "PENDING", prePostDisposition: "UNKNOWN" },
        });
      }
      expect(reopened.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(actionAId)).toEqual({
        state: "PENDING",
      });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#422-follow deadline passed during a synchronous publication lock wait prevents POST and keeps pre-POST state", async () => {
  const database = new ParangDatabase(":memory:");
  const clock = Date.now();
  setSystemTime(clock);
  const deadline = clock + 30_000;
  const abortController = new AbortController();
  const abortTimer = setTimeout(
    () => abortController.abort(new DOMException("review execution deadline exceeded", "AbortError")),
    deadline - clock,
  );
  try {
    const repositories = new Repositories(database);
    const { input } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    let posts = 0;
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: input.publisherUserId, login: input.publisherLogin }),
      getPullRequest: async () => {
        throw new Error("unexpected pull request read");
      },
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) posts += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: 555,
            commit_id: headSha,
            state: "APPROVED",
            submitted_at: requestEpoch,
          }),
          stderr: "",
        };
      },
    };
    let fenceEntered = false;
    const originalFence = repositories.fencePublicationV2.bind(repositories);
    repositories.fencePublicationV2 = (fenceInput) => {
      fenceEntered = true;
      // Synchronous SQLite writer-lock wait: the event loop never yields, so the
      // abort timer cannot run while the wall clock crosses the deadline.
      setSystemTime(deadline + 1);
      expect(abortController.signal.aborted).toBe(false);
      const fenced = originalFence(fenceInput);
      expect(abortController.signal.aborted).toBe(false);
      return fenced;
    };
    const outcome = await publishReview("APPROVED", {
      repositories,
      repositoryId: repository.id,
      gateway,
      publisherUserId: input.publisherUserId,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
      isCurrent: async () => true,
      pr: { owner: repository.owner, repo: repository.name, number: 7, headSha },
      body: input.body,
      verifyMutationTarget: async () => "formal_review",
      mutationAllowed: () => !abortController.signal.aborted && Date.now() < deadline,
      jobId: input.nativeAuthority.jobId,
      jobClaimToken: input.nativeAuthority.jobClaimToken,
      evidenceEpoch: input.evidenceEpoch,
      requestEpoch: input.requestEpoch,
      ciFingerprint: input.ciFingerprint,
      baseSha: input.baseSha,
      reviewConfigId: input.reviewConfigId,
      policyDigest: input.policyDigest,
      channel: "review",
      descriptionIdentity: {
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
        snapshotKey: input.descriptionSnapshotKey,
      },
      sourceSnapshotDigest: input.nativeAuthority.sourceSnapshotDigest,
      acceptedSynthesisDigest: input.nativeAuthority.acceptedSynthesisDigest,
      nativeAuthority: input.nativeAuthority,
    });
    expect(fenceEntered).toBe(true);
    expect(posts).toBe(0);
    expect(["deferred", "stale"]).toContain(outcome.kind);
    const actionState = database.sqlite
      .query<
        {
          state: string;
          publication_target: string | null;
          post_fenced_at: string | null;
          confirmed_at: string | null;
        },
        [string]
      >("SELECT state, publication_target, post_fenced_at, confirmed_at FROM action_reservations WHERE id = ?")
      .get(action.actionId);
    expect(actionState).not.toBeNull();
    expect(["DEFERRED", "RELEASED"]).toContain(actionState!.state);
    expect(actionState).toMatchObject({
      publication_target: null,
      post_fenced_at: null,
      confirmed_at: null,
    });
    const intentState = database.sqlite
      .query<{ state: string; confirmed_at: string | null }, [string]>(
        "SELECT state, confirmed_at FROM review_publication_intents WHERE id = ?",
      )
      .get(action.intentId);
    expect(intentState).not.toBeNull();
    expect(["DEFERRED", "RELEASED"]).toContain(intentState!.state);
    expect(intentState?.confirmed_at).toBeNull();
    expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
  } finally {
    clearTimeout(abortTimer);
    setSystemTime();
    database.close();
  }
});

test("#422-commit deadline passed at the synchronous pre-COMMIT approval check prevents POST and restores pre-POST retry state", async () => {
  const database = new ParangDatabase(":memory:");
  const clock = Date.now();
  setSystemTime(clock);
  const deadline = clock + 30_000;
  const abortController = new AbortController();
  const abortTimer = setTimeout(
    () => abortController.abort(new DOMException("review execution deadline exceeded", "AbortError")),
    deadline - clock,
  );
  try {
    const repositories = new Repositories(database);
    const { input } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    let posts = 0;
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: input.publisherUserId, login: input.publisherLogin }),
      getPullRequest: async () => {
        throw new Error("unexpected pull request read");
      },
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) posts += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: 555,
            commit_id: headSha,
            state: "APPROVED",
            submitted_at: requestEpoch,
          }),
          stderr: "",
        };
      },
    };
    let fenceEntered = false;
    let fenceAccepted = false;
    const originalFence = repositories.fencePublicationV2.bind(repositories);
    repositories.fencePublicationV2 = (fenceInput) => {
      fenceEntered = true;
      const fenced = originalFence(fenceInput);
      fenceAccepted = fenced;
      // The synchronous pre-COMMIT approval check runs after the fence write in
      // the same turn; the wall clock has crossed the deadline by then, while
      // the abort timer still has not run.
      setSystemTime(deadline + 1);
      expect(abortController.signal.aborted).toBe(false);
      return fenced;
    };
    const outcome = await publishReview("APPROVED", {
      repositories,
      repositoryId: repository.id,
      gateway,
      publisherUserId: input.publisherUserId,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
      isCurrent: async () => true,
      pr: { owner: repository.owner, repo: repository.name, number: 7, headSha },
      body: input.body,
      verifyMutationTarget: async () => "formal_review",
      mutationAllowed: () => !abortController.signal.aborted && Date.now() < deadline,
      jobId: input.nativeAuthority.jobId,
      jobClaimToken: input.nativeAuthority.jobClaimToken,
      evidenceEpoch: input.evidenceEpoch,
      requestEpoch: input.requestEpoch,
      ciFingerprint: input.ciFingerprint,
      baseSha: input.baseSha,
      reviewConfigId: input.reviewConfigId,
      policyDigest: input.policyDigest,
      channel: "review",
      descriptionIdentity: {
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
        snapshotKey: input.descriptionSnapshotKey,
      },
      sourceSnapshotDigest: input.nativeAuthority.sourceSnapshotDigest,
      acceptedSynthesisDigest: input.nativeAuthority.acceptedSynthesisDigest,
      nativeAuthority: input.nativeAuthority,
    });
    expect(fenceEntered).toBe(true);
    expect(fenceAccepted).toBe(true);
    expect(posts).toBe(0);
    expect(["deferred", "stale"]).toContain(outcome.kind);
    expect(outcome.kind).not.toBe("ambiguous");
    expect(outcome.kind).not.toBe("published");
    const actionState = database.sqlite
      .query<
        {
          state: string;
          publication_target: string | null;
          post_fenced_at: string | null;
          confirmed_at: string | null;
        },
        [string]
      >("SELECT state, publication_target, post_fenced_at, confirmed_at FROM action_reservations WHERE id = ?")
      .get(action.actionId);
    expect(actionState).not.toBeNull();
    expect(["DEFERRED", "RELEASED"]).toContain(actionState!.state);
    expect(actionState).toMatchObject({
      publication_target: null,
      post_fenced_at: null,
      confirmed_at: null,
    });
    expect(repositories.publicationActionIsActiveV2(action.intentId, action.actionId)).toBeFalse();
    const intentState = database.sqlite
      .query<{ state: string; confirmed_at: string | null }, [string]>(
        "SELECT state, confirmed_at FROM review_publication_intents WHERE id = ?",
      )
      .get(action.intentId);
    expect(intentState).not.toBeNull();
    expect(["DEFERRED", "RELEASED"]).toContain(intentState!.state);
    expect(intentState?.confirmed_at).toBeNull();
    expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
    const retried = repositories.materializePublicationIntentV2(input);
    expect(
      repositories.reservePublicationIntentV2(retried.intentId, retried.actionId, {
        jobId: input.nativeAuthority.jobId,
        jobEpoch: input.evidenceEpoch,
        jobClaimToken: input.nativeAuthority.jobClaimToken,
      }),
    ).not.toBeNull();
  } finally {
    clearTimeout(abortTimer);
    setSystemTime();
    database.close();
  }
});

test("#422-commit successful COMMIT fsync delay confirms publication exactly once and preserves the sealed target and protocol", async () => {
  const database = new ParangDatabase(":memory:");
  const clock = Date.now();
  setSystemTime(clock);
  const deadline = clock + 30_000;
  const abortController = new AbortController();
  const abortTimer = setTimeout(
    () => abortController.abort(new DOMException("review execution deadline exceeded", "AbortError")),
    deadline - clock,
  );
  let restoreExec: (() => void) | undefined;
  try {
    const repositories = new Repositories(database);
    const { input } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    let posts = 0;
    const postArgs: string[][] = [];
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: input.publisherUserId, login: input.publisherLogin }),
      getPullRequest: async () => {
        throw new Error("unexpected pull request read");
      },
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) {
          posts += 1;
          postArgs.push([...args]);
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: 555,
            commit_id: headSha,
            state: "APPROVED",
            submitted_at: requestEpoch,
          }),
          stderr: "",
        };
      },
    };
    let fenceEntered = false;
    const originalFence = repositories.fencePublicationV2.bind(repositories);
    repositories.fencePublicationV2 = (fenceInput) => {
      fenceEntered = true;
      return originalFence(fenceInput);
    };
    const exec = database.sqlite.exec.bind(database.sqlite);
    let advancedAtCommit = false;
    const execSpy = spyOn(database.sqlite, "exec").mockImplementation((sql) => {
      if (sql === "COMMIT" && fenceEntered && !advancedAtCommit) {
        advancedAtCommit = true;
        // The wall clock crosses the deadline during the synchronous COMMIT
        // (fsync delay); the durable POST fence still commits successfully.
        setSystemTime(deadline + 1);
        expect(abortController.signal.aborted).toBe(false);
      }
      return exec(sql);
    });
    restoreExec = () => execSpy.mockRestore();
    const dependencies: Parameters<typeof publishReview>[1] = {
      repositories,
      repositoryId: repository.id,
      gateway,
      publisherUserId: input.publisherUserId,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
      isCurrent: async () => true,
      pr: { owner: repository.owner, repo: repository.name, number: 7, headSha },
      body: input.body,
      verifyMutationTarget: async () => "formal_review",
      mutationAllowed: () => !abortController.signal.aborted && Date.now() < deadline,
      jobId: input.nativeAuthority.jobId,
      jobClaimToken: input.nativeAuthority.jobClaimToken,
      evidenceEpoch: input.evidenceEpoch,
      requestEpoch: input.requestEpoch,
      ciFingerprint: input.ciFingerprint,
      baseSha: input.baseSha,
      reviewConfigId: input.reviewConfigId,
      policyDigest: input.policyDigest,
      channel: "review",
      descriptionIdentity: {
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
        snapshotKey: input.descriptionSnapshotKey,
      },
      sourceSnapshotDigest: input.nativeAuthority.sourceSnapshotDigest,
      acceptedSynthesisDigest: input.nativeAuthority.acceptedSynthesisDigest,
      nativeAuthority: input.nativeAuthority,
    };
    const outcome = await publishReview("APPROVED", dependencies);
    expect(fenceEntered).toBe(true);
    expect(advancedAtCommit).toBe(true);
    expect(posts).toBe(1);
    expect(postArgs).toEqual([["api", "repos/acme/outcomes/pulls/7/reviews", "--method", "POST", "--input", "-"]]);
    expect(outcome).toMatchObject({
      kind: "published",
      code: "publication_confirmed",
      publication: {
        publication: "formal_review",
        reviewId: 555,
        reviewHeadSha: headSha,
        reviewState: "APPROVED",
        submittedAt: requestEpoch,
      },
    });
    const actionState = database.sqlite
      .query<
        {
          state: string;
          publication_target: string | null;
          publication_protocol: string | null;
          post_fenced_at: string | null;
          confirmed_at: string | null;
          detail_json: string | null;
        },
        [string]
      >(
        "SELECT state, publication_target, publication_protocol, post_fenced_at, confirmed_at, detail_json FROM action_reservations WHERE id = ?",
      )
      .get(action.actionId);
    expect(actionState).not.toBeNull();
    expect(actionState).toMatchObject({
      state: "CONFIRMED",
      publication_target: "formal_review",
      publication_protocol: "github_review_v1",
      confirmed_at: expect.any(String),
    });
    expect(actionState?.post_fenced_at).not.toBeNull();
    expect(JSON.parse(actionState!.detail_json!)).toMatchObject({
      event: "post-confirmed",
      target: "formal_review",
      projectedRequestEpochAtFence: requestEpoch,
    });
    const intentState = database.sqlite
      .query<{ state: string; confirmed_at: string | null }, [string]>(
        "SELECT state, confirmed_at FROM review_publication_intents WHERE id = ?",
      )
      .get(action.intentId);
    expect(intentState).not.toBeNull();
    expect(intentState).toMatchObject({ state: "CONFIRMED", confirmed_at: expect.any(String) });
    expect(
      repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
        jobId: input.nativeAuthority.jobId,
        jobEpoch: input.evidenceEpoch,
        jobClaimToken: input.nativeAuthority.jobClaimToken,
      }),
    ).toBeNull();
    expect(posts).toBe(1);
  } finally {
    restoreExec?.();
    clearTimeout(abortTimer);
    setSystemTime();
    database.close();
  }
});

test("#422-commit successful COMMIT fsync delay followed by POST failure stays ambiguous and cannot republish", async () => {
  const database = new ParangDatabase(":memory:");
  const clock = Date.now();
  setSystemTime(clock);
  const deadline = clock + 30_000;
  const abortController = new AbortController();
  const abortTimer = setTimeout(
    () => abortController.abort(new DOMException("review execution deadline exceeded", "AbortError")),
    deadline - clock,
  );
  let restoreExec: (() => void) | undefined;
  try {
    const repositories = new Repositories(database);
    const { input } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    let posts = 0;
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: input.publisherUserId, login: input.publisherLogin }),
      getPullRequest: async () => {
        throw new Error("unexpected pull request read");
      },
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) {
          posts += 1;
          throw new Error("injected review POST failure after delayed COMMIT");
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: 555,
            commit_id: headSha,
            state: "APPROVED",
            submitted_at: requestEpoch,
          }),
          stderr: "",
        };
      },
    };
    let fenceEntered = false;
    const originalFence = repositories.fencePublicationV2.bind(repositories);
    repositories.fencePublicationV2 = (fenceInput) => {
      fenceEntered = true;
      return originalFence(fenceInput);
    };
    const exec = database.sqlite.exec.bind(database.sqlite);
    let advancedAtCommit = false;
    const execSpy = spyOn(database.sqlite, "exec").mockImplementation((sql) => {
      if (sql === "COMMIT" && fenceEntered && !advancedAtCommit) {
        advancedAtCommit = true;
        setSystemTime(deadline + 1);
        expect(abortController.signal.aborted).toBe(false);
      }
      return exec(sql);
    });
    restoreExec = () => execSpy.mockRestore();
    const dependencies: Parameters<typeof publishReview>[1] = {
      repositories,
      repositoryId: repository.id,
      gateway,
      publisherUserId: input.publisherUserId,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
      isCurrent: async () => true,
      pr: { owner: repository.owner, repo: repository.name, number: 7, headSha },
      body: input.body,
      verifyMutationTarget: async () => "formal_review",
      mutationAllowed: () => !abortController.signal.aborted && Date.now() < deadline,
      jobId: input.nativeAuthority.jobId,
      jobClaimToken: input.nativeAuthority.jobClaimToken,
      evidenceEpoch: input.evidenceEpoch,
      requestEpoch: input.requestEpoch,
      ciFingerprint: input.ciFingerprint,
      baseSha: input.baseSha,
      reviewConfigId: input.reviewConfigId,
      policyDigest: input.policyDigest,
      channel: "review",
      descriptionIdentity: {
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
        snapshotKey: input.descriptionSnapshotKey,
      },
      sourceSnapshotDigest: input.nativeAuthority.sourceSnapshotDigest,
      acceptedSynthesisDigest: input.nativeAuthority.acceptedSynthesisDigest,
      nativeAuthority: input.nativeAuthority,
    };
    const outcome = await publishReview("APPROVED", dependencies);
    expect(fenceEntered).toBe(true);
    expect(advancedAtCommit).toBe(true);
    expect(posts).toBe(1);
    expect(outcome).toMatchObject({ kind: "ambiguous", code: "publication_ambiguous" });
    const actionState = database.sqlite
      .query<
        {
          state: string;
          publication_target: string | null;
          publication_protocol: string | null;
          post_fenced_at: string | null;
          confirmed_at: string | null;
        },
        [string]
      >(
        "SELECT state, publication_target, publication_protocol, post_fenced_at, confirmed_at FROM action_reservations WHERE id = ?",
      )
      .get(action.actionId);
    expect(actionState).not.toBeNull();
    expect(actionState).toMatchObject({
      state: "AMBIGUOUS",
      publication_target: "formal_review",
      publication_protocol: "github_review_v1",
      confirmed_at: null,
    });
    expect(actionState?.post_fenced_at).not.toBeNull();
    const retried = repositories.materializePublicationIntentV2(input);
    expect(
      repositories.reservePublicationIntentV2(retried.intentId, retried.actionId, {
        jobId: input.nativeAuthority.jobId,
        jobEpoch: input.evidenceEpoch,
        jobClaimToken: input.nativeAuthority.jobClaimToken,
      }),
    ).toBeNull();
    const duplicate = await publishReview("APPROVED", dependencies);
    expect(duplicate).toMatchObject({ kind: "duplicate", code: "publication_duplicate_active" });
    expect(posts).toBe(1);
  } finally {
    restoreExec?.();
    clearTimeout(abortTimer);
    setSystemTime();
    database.close();
  }
});

test("#422-commit outer publication COMMIT rollback prevents POST, avoids ambiguous classification, and leaves pre-POST retry state", async () => {
  const database = new ParangDatabase(":memory:");
  let restoreExec: (() => void) | undefined;
  try {
    const repositories = new Repositories(database);
    const { input } = nativePublication(repositories);
    const action = repositories.materializePublicationIntentV2(input);
    let posts = 0;
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: input.publisherUserId, login: input.publisherLogin }),
      getPullRequest: async () => {
        throw new Error("unexpected pull request read");
      },
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) posts += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: 555,
            commit_id: headSha,
            state: "APPROVED",
            submitted_at: requestEpoch,
          }),
          stderr: "",
        };
      },
    };
    let fenceEntered = false;
    const originalFence = repositories.fencePublicationV2.bind(repositories);
    repositories.fencePublicationV2 = (fenceInput) => {
      fenceEntered = true;
      return originalFence(fenceInput);
    };
    const exec = database.sqlite.exec.bind(database.sqlite);
    let commitFailed = false;
    let rollbackState:
      | {
          state: string;
          publication_target: string | null;
          post_fenced_at: string | null;
          confirmed_at: string | null;
        }
      | null
      | undefined;
    const execSpy = spyOn(database.sqlite, "exec").mockImplementation((sql) => {
      if (sql === "COMMIT" && fenceEntered && !commitFailed) {
        commitFailed = true;
        throw new Error("injected outer publication COMMIT failure");
      }
      const result = exec(sql);
      if (sql === "ROLLBACK" && commitFailed && rollbackState === undefined) {
        rollbackState = database.sqlite
          .query<
            {
              state: string;
              publication_target: string | null;
              post_fenced_at: string | null;
              confirmed_at: string | null;
            },
            [string]
          >("SELECT state, publication_target, post_fenced_at, confirmed_at FROM action_reservations WHERE id = ?")
          .get(action.actionId);
      }
      return result;
    });
    restoreExec = () => execSpy.mockRestore();
    const outcome = await publishReview("APPROVED", {
      repositories,
      repositoryId: repository.id,
      gateway,
      publisherUserId: input.publisherUserId,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
      isCurrent: async () => true,
      pr: { owner: repository.owner, repo: repository.name, number: 7, headSha },
      body: input.body,
      verifyMutationTarget: async () => "formal_review",
      mutationAllowed: () => true,
      jobId: input.nativeAuthority.jobId,
      jobClaimToken: input.nativeAuthority.jobClaimToken,
      evidenceEpoch: input.evidenceEpoch,
      requestEpoch: input.requestEpoch,
      ciFingerprint: input.ciFingerprint,
      baseSha: input.baseSha,
      reviewConfigId: input.reviewConfigId,
      policyDigest: input.policyDigest,
      channel: "review",
      descriptionIdentity: {
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
        snapshotKey: input.descriptionSnapshotKey,
      },
      sourceSnapshotDigest: input.nativeAuthority.sourceSnapshotDigest,
      acceptedSynthesisDigest: input.nativeAuthority.acceptedSynthesisDigest,
      nativeAuthority: input.nativeAuthority,
    });
    expect(fenceEntered).toBe(true);
    expect(commitFailed).toBe(true);
    expect(rollbackState).toEqual({
      state: "RESERVED",
      publication_target: null,
      post_fenced_at: null,
      confirmed_at: null,
    });
    expect(posts).toBe(0);
    expect(outcome).toMatchObject({ kind: "deferred", code: "publication_prepost_transient" });
    const actionState = database.sqlite
      .query<
        {
          state: string;
          publication_target: string | null;
          post_fenced_at: string | null;
          confirmed_at: string | null;
        },
        [string]
      >("SELECT state, publication_target, post_fenced_at, confirmed_at FROM action_reservations WHERE id = ?")
      .get(action.actionId);
    expect(actionState).toEqual({
      state: "RELEASED",
      publication_target: null,
      post_fenced_at: null,
      confirmed_at: null,
    });
    expect(repositories.publicationActionIsActiveV2(action.intentId, action.actionId)).toBeFalse();
    const intentState = database.sqlite
      .query<{ state: string; confirmed_at: string | null; released_at: string | null }, [string]>(
        "SELECT state, confirmed_at, released_at FROM review_publication_intents WHERE id = ?",
      )
      .get(action.intentId);
    expect(intentState).not.toBeNull();
    expect(intentState).toMatchObject({ state: "RELEASED", confirmed_at: null });
    expect(intentState?.released_at).not.toBeNull();
    expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
    const retried = repositories.materializePublicationIntentV2(input);
    expect(
      repositories.reservePublicationIntentV2(retried.intentId, retried.actionId, {
        jobId: input.nativeAuthority.jobId,
        jobEpoch: input.evidenceEpoch,
        jobClaimToken: input.nativeAuthority.jobClaimToken,
      }),
    ).not.toBeNull();
  } finally {
    restoreExec?.();
    database.close();
  }
});
