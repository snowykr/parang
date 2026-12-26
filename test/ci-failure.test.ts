import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { dispatchDaemonWebhook } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { requiresPassedCi } from "../src/config/types.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { renderFormalReview } from "../src/review/renderer.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type CiProofFields,
  type FinalFindingV1,
  makeDescriptionSnapshotKey,
  publicationMarkerV2,
  type TypedLimitationV1,
} from "../src/storage/repository-types.js";
import type { CiObservation } from "../src/workers/ci-gate.js";
import { persistCiObservationSnapshot, processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { activeReviewJobs, seedRepositories } from "./fixtures/repositories.js";

const repositoryConfig = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  githubHost: "github.com",
};
const repository = {
  ...repositoryConfig,
  reviewConfigId: policyReviewConfigId(repositoryConfig, repositoryConfig.githubHost),
  policyDigest: gjcReviewPolicyDigest(),
};
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
test("CI ingress preserves captured policy context with or without an admission identity", () => {
  for (const formalReview of [false, true]) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const capturedPolicy = { reviewConfigId: repository.reviewConfigId, policyDigest: "f".repeat(64) };
      repositories.upsertRepository({ ...repository, requirePassedCi: true, ...capturedPolicy });
      const observation: CiObservation = {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: formalReview ? "PASSED" : "FAILED",
        ...capturedPolicy,
      };
      if (formalReview) {
        repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "RESOLVED",
          reviewState: "COMMENTED",
          verifiedCommentReview: true,
          submittedAt: "2026-08-20T00:00:00Z",
        });
        expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha)).toBeTrue();
      }
      repositories.upsertRepository({
        ...repository,
        requirePassedCi: true,
        reviewConfigId: "d".repeat(64),
        policyDigest: "e".repeat(64),
      });
      expect(processCiObservation(repositories, observation).job).toBeNull();
      expect(
        database.sqlite
          .query<{ review_config_id: string | null; policy_digest: string | null }, []>(
            "SELECT review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
          )
          .get(),
      ).toEqual({ review_config_id: capturedPolicy.reviewConfigId, policy_digest: capturedPolicy.policyDigest });
    } finally {
      database.close();
    }
  }
});
const renderedFinding = (
  sourceRole: "A1" | "A2" | "A3" | "A4" | "A5",
  severity: "P1" | "P3",
  title: string,
  targetId: string,
  explanation: string,
): FinalFindingV1 => ({
  schemaVersion: 1,
  findingId: "1".repeat(64),
  originRawFindingIds: ["2".repeat(64)],
  targetId,
  action: "Apply the required correction.",
  severity,
  title,
  explanation,
  evidence: {
    type: "host_policy",
    policyBundleDigest: "3".repeat(64),
    ruleId: "rendering-test",
    ruleVersion: 1,
    ruleDigest: "4".repeat(64),
  },
  evidenceDigest: "5".repeat(64),
  sourceRoles: [sourceRole],
  adjudicationReasonCode: "source_proven_policy_violation",
});
const renderedLimitation: TypedLimitationV1 = {
  schemaVersion: 1,
  limitationId: "6".repeat(64),
  category: "environment_unavailable",
  fact: "CMD_API_KEY was unavailable to A1.",
  preventedClaim: "A1 cannot execute the command-backed verification.",
  sourceRole: "A1",
};

function sealedDescriptionIdentity(
  repositories: Repositories,
  input: {
    readonly repositoryId?: string;
    readonly pullRequestNumber?: number;
    readonly headSha?: string;
    readonly baseSha?: string;
    readonly title?: string;
    readonly body?: string;
  } = {},
) {
  const repositoryId = input.repositoryId ?? repository.id;
  const pullRequestNumber = input.pullRequestNumber ?? 7;
  const exactHeadSha = input.headSha ?? headSha;
  const exactBaseSha = input.baseSha ?? baseSha;
  const currentRepository = repositories.getRepository(repositoryId);
  if (!currentRepository?.reviewConfigId || !currentRepository.policyDigest)
    throw new Error("expected current repository policy");
  const description = createDescriptionObservationV1({
    title: input.title ?? "CI review",
    body: input.body ?? "CI review body",
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId,
    pullRequestNumber,
    headSha: exactHeadSha,
    baseSha: exactBaseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  return {
    baseSha: exactBaseSha,
    reviewConfigId: currentRepository.reviewConfigId,
    policyDigest: currentRepository.policyDigest,
    snapshotKey: makeDescriptionSnapshotKey({
      repositoryId,
      pullRequestNumber,
      headSha: exactHeadSha,
      baseSha: exactBaseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    }),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    intentProjection: description.projection,
  };
}

function ciProofFor(status: CiObservation["status"]): Partial<CiProofFields> {
  if (status === "PASSED") return ciProof("SUCCESS", "SATISFIED");
  if (status === "FAILED") return ciProof("FAILURE", "NO_EVIDENCE");
  if (status === "PENDING") return ciProof("PENDING", "NO_EVIDENCE");
  return {};
}

function sealedCiObservation(
  repositories: Repositories,
  status: CiObservation["status"],
  input: {
    readonly running?: boolean;
    readonly reviewRequestAt?: string;
    readonly repositoryId?: string;
    readonly pullRequestNumber?: number;
    readonly headSha?: string;
    readonly baseSha?: string;
  } = {},
): CiObservation {
  const repositoryId = input.repositoryId ?? repository.id;
  const pullRequestNumber = input.pullRequestNumber ?? 7;
  const exactHeadSha = input.headSha ?? headSha;
  const running = input.running === true;
  const currentRepository = repositories.getRepository(repositoryId);
  const strict = currentRepository === undefined || requiresPassedCi(currentRepository);
  const identity = sealedDescriptionIdentity(repositories, {
    repositoryId,
    pullRequestNumber,
    headSha: exactHeadSha,
    ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
  });
  return {
    repositoryId,
    pullRequestNumber,
    headSha: exactHeadSha,
    status,
    running,
    ...identity,
    ...(status === "PASSED" && !strict ? {} : ciProofFor(status)),
    ciFingerprint: sha256Hex(canonicalizeJson({ headSha: exactHeadSha.toLowerCase(), status, running })),
    ...(input.reviewRequestAt === undefined ? {} : { reviewRequestAt: input.reviewRequestAt }),
  };
}

function recordSealedCi(
  repositories: Repositories,
  status: CiObservation["status"],
  input: { readonly running?: boolean } = {},
) {
  const observation = sealedCiObservation(repositories, status, input);
  return repositories.recordCiAndEnqueue(
    observation.repositoryId,
    observation.pullRequestNumber,
    observation.headSha,
    status,
    undefined,
    {
      baseSha: observation.baseSha!,
      reviewConfigId: observation.reviewConfigId!,
      policyDigest: observation.policyDigest!,
      ciFingerprint: observation.ciFingerprint!,
      observedDescriptionDigest: observation.observedDescriptionDigest!,
      projectionDigest: observation.projectionDigest!,
      ...ciProofFor(status),
    },
    observation.running === true,
  );
}

test("stale CI policy observations remain evidence without mutating current-policy work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const policyA = { reviewConfigId: "a".repeat(64), policyDigest: "d".repeat(64) };
    const policyB = { reviewConfigId: "b".repeat(64), policyDigest: "e".repeat(64) };
    repositories.upsertRepository({ ...repository, ...policyA, requirePassedCi: true });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: "2026-08-20T00:00:00Z",
    });

    const makeObservation = (
      status: CiObservation["status"],
      capturedPolicy: typeof policyA,
      running = false,
    ): CiObservation => ({
      ...sealedCiObservation(repositories, status, { running }),
      ...capturedPolicy,
    });
    const delayedPending = makeObservation("PENDING", policyA, true);

    repositories.upsertRepository({ ...repository, ...policyB, requirePassedCi: true });
    const currentPassed = makeObservation("PASSED", policyB);
    const currentJob = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha: currentPassed.baseSha!,
        reviewConfigId: policyB.reviewConfigId,
        policyDigest: policyB.policyDigest,
        ciFingerprint: currentPassed.ciFingerprint!,
        observedDescriptionDigest: currentPassed.observedDescriptionDigest!,
        projectionDigest: currentPassed.projectionDigest!,
        ...ciProofFor("PASSED"),
      },
      false,
      false,
      0,
      currentPassed.ciFingerprint,
      policyB,
    );
    expect(currentJob?.state).toBe("QUEUED");

    const currentJobRow = () =>
      database.sqlite
        .query<
          {
            id: string;
            state: string;
            claim_token: string | null;
            ci_snapshot_id: string | null;
            policy_digest: string | null;
          },
          [string, number, string]
        >(
          "SELECT id, state, claim_token, ci_snapshot_id, policy_digest FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
        )
        .get(repository.id, 7, headSha);
    const matchingJobCount = () =>
      database.sqlite
        .query<{ count: number }, [string, number, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
        )
        .get(repository.id, 7, headSha)?.count;
    const sideEffectCounts = () => ({
      intents: database.sqlite
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_publication_intents")
        .get()?.count,
      actions: database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations").get()
        ?.count,
    });
    const queuedBefore = currentJobRow();
    expect(matchingJobCount()).toBe(1);
    const sideEffectsBefore = sideEffectCounts();
    const expectCapturedSnapshot = (observation: CiObservation) => {
      if (!observation.reviewConfigId || !observation.policyDigest || !observation.ciFingerprint)
        throw new Error("expected complete captured policy and CI fingerprint");
      expect(
        database.sqlite
          .query<
            {
              status: string;
              running: number;
              review_config_id: string | null;
              policy_digest: string | null;
              authorization_fingerprint: string;
            },
            []
          >(
            "SELECT status, running, review_config_id, policy_digest, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
          )
          .get(),
      ).toEqual({
        status: observation.status,
        running: observation.running === true ? 1 : 0,
        review_config_id: observation.reviewConfigId,
        policy_digest: observation.policyDigest,
        authorization_fingerprint: observation.ciFingerprint,
      });
    };

    for (const observation of [
      delayedPending,
      makeObservation("FAILED", policyA),
      makeObservation("PASSED", policyA),
      makeObservation("FAILED", { reviewConfigId: policyB.reviewConfigId, policyDigest: policyA.policyDigest }),
      makeObservation("PASSED", { reviewConfigId: policyA.reviewConfigId, policyDigest: policyB.policyDigest }),
    ]) {
      expect(processCiObservation(repositories, observation).job).toBeNull();
      expectCapturedSnapshot(observation);
      expect(currentJobRow()).toEqual(queuedBefore);
      expect(matchingJobCount()).toBe(1);
      expect(sideEffectCounts()).toEqual(sideEffectsBefore);
    }

    // An admission identity resolved as current cannot override independently captured stale source policy.
    const independentlyStaleSource = makeObservation("PASSED", policyB);
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        {
          baseSha: independentlyStaleSource.baseSha!,
          reviewConfigId: policyB.reviewConfigId,
          policyDigest: policyB.policyDigest,
          ciFingerprint: independentlyStaleSource.ciFingerprint!,
          observedDescriptionDigest: independentlyStaleSource.observedDescriptionDigest!,
          projectionDigest: independentlyStaleSource.projectionDigest!,
          ...ciProofFor("PASSED"),
        },
        false,
        false,
        0,
        independentlyStaleSource.ciFingerprint,
        policyA,
      ),
    ).toBeNull();
    expectCapturedSnapshot({ ...independentlyStaleSource, ...policyA });
    expect(currentJobRow()).toEqual(queuedBefore);
    expect(matchingJobCount()).toBe(1);
    expect(sideEffectCounts()).toEqual(sideEffectsBefore);

    // Foreign-policy rows remain history and cannot mask the already-recorded current-policy PASS.
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.evidenceEpoch || !claimed.ciFingerprint)
      throw new Error("expected current-policy review job to be claimed");
    const claimedRow = currentJobRow();
    expect(claimedRow?.state).toBe("RUNNING");

    const publication = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha: currentPassed.baseSha!,
      verdict: "APPROVED" as const,
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ciFingerprint: claimed.ciFingerprint,
      ...policyB,
      observedDescriptionDigest: currentPassed.observedDescriptionDigest!,
      projectionDigest: currentPassed.projectionDigest!,
      descriptionSnapshotKey: currentPassed.snapshotKey!,
    };
    const intent = repositories.materializePublicationIntentV2({
      ...publication,
      body: publicationMarkerV2(publication),
      publisherUserId: "12345",
      publisherLogin: "reviewer",
      publisherHost: repository.githubHost,
    });
    const reservation = repositories.reservePublicationIntentV2(intent.intentId, intent.actionId, {
      jobId: claimed.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservation) throw new Error("expected current-policy publication ownership");
    const publicationBefore = database.sqlite
      .query("SELECT * FROM action_reservations WHERE id = ?")
      .get(intent.actionId);
    const ownedSideEffectsBefore = sideEffectCounts();

    const staleRunning = makeObservation("PENDING", policyA, true);
    expect(processCiObservation(repositories, staleRunning).job).toBeNull();
    expectCapturedSnapshot(staleRunning);
    expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeTrue();
    expect(currentJobRow()).toEqual(claimedRow);
    expect(matchingJobCount()).toBe(1);
    expect(sideEffectCounts()).toEqual(ownedSideEffectsBefore);
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(intent.actionId)).toEqual(
      publicationBefore,
    );
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM ci_snapshots WHERE review_config_id = ? AND policy_digest = ? AND status = 'PENDING' AND running = 1",
        )
        .get(policyA.reviewConfigId, policyA.policyDigest)?.count,
    ).toBe(2);

    // A current-policy failure is recorded as well; the claimed review keeps running.
    const currentFailure = makeObservation("FAILED", policyB);
    expect(processCiObservation(repositories, currentFailure).job).toBeNull();
    expectCapturedSnapshot(currentFailure);
    expect(currentJobRow()).toEqual(claimedRow);
    expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeTrue();
  } finally {
    database.close();
  }
});

test("claim selection does not fall back past a compatible wrong-head or unknown latest observation", () => {
  const policy = { reviewConfigId: "a".repeat(64), policyDigest: "d".repeat(64) };
  const scenarios: readonly {
    readonly headSha: string;
    readonly status: CiObservation["status"];
    readonly running: boolean;
    readonly policy?: Partial<typeof policy>;
  }[] = [
    { headSha: "f".repeat(40), status: "PASSED", running: false, policy },
    { headSha, status: "PENDING", running: true },
    { headSha, status: "PASSED", running: false },
    { headSha, status: "PASSED", running: false, policy: { reviewConfigId: policy.reviewConfigId } },
    { headSha, status: "PASSED", running: false, policy: { policyDigest: policy.policyDigest } },
    { headSha: "f".repeat(40), status: "PASSED", running: false },
  ];
  for (const scenario of scenarios) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository({ ...repository, ...policy, requirePassedCi: true });
      const requestEpoch = "2026-09-02T00:00:00.000Z";
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "webhook",
        requestedAt: requestEpoch,
        requestEpoch,
      });
      const current = sealedCiObservation(repositories, "PASSED");
      const queued = repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        {
          baseSha: current.baseSha!,
          reviewConfigId: policy.reviewConfigId,
          policyDigest: policy.policyDigest,
          requestEpoch,
          ciFingerprint: current.ciFingerprint!,
          observedDescriptionDigest: current.observedDescriptionDigest!,
          projectionDigest: current.projectionDigest!,
          ...ciProofFor("PASSED"),
        },
        false,
        false,
        0,
        current.ciFingerprint,
        policy,
      );
      if (!queued) throw new Error("expected queued current-policy job");
      const latestFingerprint = sha256Hex(
        canonicalizeJson({
          headSha: scenario.headSha.toLowerCase(),
          status: scenario.status,
          running: scenario.running,
        }),
      );
      repositories.recordCiSnapshot(
        repository.id,
        7,
        scenario.headSha,
        scenario.status,
        undefined,
        scenario.running,
        latestFingerprint,
        scenario.policy,
        false,
        undefined,
        ciProofFor(scenario.status),
      );

      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)).toMatchObject({
        state: "QUEUED",
      });
      const missingIdentity = !scenario.policy?.reviewConfigId || !scenario.policy.policyDigest;
      expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi()).toHaveLength(missingIdentity ? 1 : 0);
      if (missingIdentity) {
        repositories.recordCiSnapshot(
          repository.id,
          7,
          headSha,
          "PASSED",
          undefined,
          false,
          undefined,
          policy,
          false,
          undefined,
          ciProofFor("PASSED"),
        );
        expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi()).toEqual([]);
        expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued.id });
      }
    } finally {
      database.close();
    }
  }
});

test("compatible current-policy CI cannot authorize an older-digest queued job", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const oldPolicy = { reviewConfigId: "a".repeat(64), policyDigest: "d".repeat(64) };
    const currentPolicy = { reviewConfigId: oldPolicy.reviewConfigId, policyDigest: "e".repeat(64) };
    repositories.upsertRepository({ ...repository, ...oldPolicy, requirePassedCi: true });
    const requestEpoch = "2026-09-03T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    const oldPassed = sealedCiObservation(repositories, "PASSED");
    const oldJob = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha: oldPassed.baseSha!,
        reviewConfigId: oldPolicy.reviewConfigId,
        policyDigest: oldPolicy.policyDigest,
        requestEpoch,
        ciFingerprint: oldPassed.ciFingerprint!,
        observedDescriptionDigest: oldPassed.observedDescriptionDigest!,
        projectionDigest: oldPassed.projectionDigest!,
        ...ciProofFor("PASSED"),
      },
      false,
      false,
      0,
      oldPassed.ciFingerprint,
      oldPolicy,
    );
    if (!oldJob) throw new Error("expected old-policy job");

    repositories.upsertRepository({ ...repository, ...currentPolicy, requirePassedCi: true });
    repositories.recordCiSnapshot(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      false,
      oldPassed.ciFingerprint,
      {
        reviewConfigId: currentPolicy.reviewConfigId,
        policyDigest: currentPolicy.policyDigest,
      },
      false,
      undefined,
      ciProofFor("PASSED"),
    );

    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT state, policy_digest FROM review_jobs WHERE id = ?").get(oldJob.id)).toEqual({
      state: "QUEUED",
      policy_digest: oldPolicy.policyDigest,
    });
  } finally {
    database.close();
  }
});

test("foreign-policy revocations neither alter fresh-pass authority nor hide running capacity", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const policyA = { reviewConfigId: repository.reviewConfigId, policyDigest: "d".repeat(64) };
    const policyB = { reviewConfigId: repository.reviewConfigId, policyDigest: "e".repeat(64) };
    repositories.upsertRepository({ ...repository, ...policyB, requirePassedCi: true });
    setLocalLaneLimit(repositories, 1);

    const queuePassedJob = (pullRequestNumber: number, requestEpoch: string, seedRequest = true) => {
      if (seedRequest)
        repositories.upsertReviewRequest({
          requestAuthority: "assignment",
          repositoryId: repository.id,
          pullRequestNumber,
          headSha,
          source: "webhook",
          requestedAt: requestEpoch,
          requestEpoch,
        });
      const observation = sealedCiObservation(repositories, "PASSED", { pullRequestNumber });
      const fingerprint = sha256Hex(
        canonicalizeJson({ headSha: headSha.toLowerCase(), status: "PASSED", running: false }),
      );
      const queued = repositories.recordCiAndEnqueue(
        repository.id,
        pullRequestNumber,
        headSha,
        "PASSED",
        undefined,
        {
          baseSha: observation.baseSha!,
          reviewConfigId: policyB.reviewConfigId!,
          policyDigest: policyB.policyDigest,
          requestEpoch,
          ciFingerprint: fingerprint,
          observedDescriptionDigest: observation.observedDescriptionDigest!,
          projectionDigest: observation.projectionDigest!,
          ...ciProofFor("PASSED"),
        },
        false,
        false,
        0,
        fingerprint,
        policyB,
      );
      if (!queued) throw new Error("expected queued current-policy job");
      return { queued, fingerprint };
    };

    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: "2026-09-04T00:00:00.000Z",
      requestEpoch: "2026-09-04T00:00:00.000Z",
    });
    repositories.recordCiSnapshot(
      repository.id,
      7,
      headSha,
      "PENDING",
      undefined,
      true,
      undefined,
      policyA,
      false,
      undefined,
      ciProofFor("PENDING"),
    );
    const first = queuePassedJob(7, "2026-09-04T00:00:00.000Z", false);
    expect(first.queued.ciFingerprint).toBe(first.fingerprint);
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected first current-policy job to claim");
    expect(running.id).toBe(first.queued.id);

    repositories.recordCiSnapshot(
      repository.id,
      7,
      headSha,
      "PENDING",
      undefined,
      true,
      undefined,
      policyA,
      false,
      undefined,
      ciProofFor("PENDING"),
    );
    const second = queuePassedJob(8, "2026-09-05T00:00:00.000Z");
    expect(second.queued.ciFingerprint).toBe(second.fingerprint);
    const refreshed = queuePassedJob(7, "2026-09-04T00:00:00.000Z", false);
    expect(refreshed.queued.id).toBe(running.id);
    expect(refreshed.queued.ciFingerprint).toBe(first.fingerprint);
    expect(
      database.sqlite.query("SELECT state, ci_fingerprint, claim_token FROM review_jobs WHERE id = ?").get(running.id),
    ).toEqual({
      state: "RUNNING",
      ci_fingerprint: first.fingerprint,
      claim_token: running.claimToken,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(first.queued.id)).toMatchObject({
      state: "RUNNING",
    });
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(second.queued.id)).toMatchObject({
      state: "QUEUED",
    });
  } finally {
    database.close();
  }
});

for (const authority of ["assignment", "manual"] as const) {
  for (const freshCi of [false, true]) {
    test(`digest-only rotation retains live ${authority} capacity with ${freshCi ? "current" : "no current"} PR CI`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        markLocalReady(repositories);
        const policyD1 = { reviewConfigId: repository.reviewConfigId, policyDigest: "d".repeat(64) };
        const policyD2 = { ...policyD1, policyDigest: "e".repeat(64) };
        repositories.upsertRepository({ ...repository, ...policyD1, requirePassedCi: true });
        setLocalLaneLimit(repositories, 0);

        const queuePassedJob = (
          pullRequestNumber: number,
          policy: typeof policyD1,
          requestAuthority: "assignment" | "manual",
        ) => {
          const requestEpoch = `2026-09-0${pullRequestNumber - 6}T00:00:00.000Z`;
          if (requestAuthority === "assignment")
            repositories.upsertReviewRequest({
              requestAuthority: "assignment",
              repositoryId: repository.id,
              pullRequestNumber,
              headSha,
              source: "webhook",
              requestedAt: requestEpoch,
              requestEpoch,
            });
          const observation = sealedCiObservation(repositories, "PASSED", { pullRequestNumber });
          const snapshotId = repositories.recordCiSnapshot(
            repository.id,
            pullRequestNumber,
            headSha,
            "PASSED",
            undefined,
            false,
            observation.ciFingerprint,
            policy,
            false,
            undefined,
            ciProofFor("PASSED"),
          );
          const queued = repositories.enqueueReviewForPassedHead(
            repository.id,
            pullRequestNumber,
            headSha,
            {
              baseSha: observation.baseSha!,
              ...policy,
              requestEpoch,
              ciFingerprint: observation.ciFingerprint!,
              observedDescriptionDigest: observation.observedDescriptionDigest!,
              projectionDigest: observation.projectionDigest!,
            },
            snapshotId,
            requestAuthority === "manual",
            0,
            requestAuthority,
          );
          if (!queued) throw new Error("expected policy-bound queued job");
          return queued;
        };

        const first = queuePassedJob(7, policyD1, authority);
        expect(repositories.claimNextReviewJob()).toBeNull();
        setLocalLaneLimit(repositories, 1);
        const running = repositories.claimNextReviewJob();
        if (!running?.claimToken) throw new Error("expected D1 review claim");
        expect(running).toMatchObject({
          id: first.id,
          policyDigest: policyD1.policyDigest,
          requestAuthority: authority,
        });
        const originalJob = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id);
        const originalRun = database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claimToken);
        expect(originalJob).toMatchObject({
          state: "RUNNING",
          policy_digest: policyD1.policyDigest,
          claim_token: running.claimToken,
        });
        expect(originalRun).toMatchObject({ id: running.claimToken, job_id: running.id, state: "RUNNING" });

        expect(
          repositories.reconcileRepositoryPolicy(repository.id, policyD1.reviewConfigId, policyD2.policyDigest),
        ).toBeTrue();
        if (freshCi)
          repositories.recordCiSnapshot(
            repository.id,
            7,
            headSha,
            "PASSED",
            undefined,
            false,
            running.ciFingerprint,
            policyD2,
            false,
            undefined,
            ciProofFor("PASSED"),
          );
        const second = queuePassedJob(8, policyD2, "assignment");
        expect(second.policyDigest).toBe(policyD2.policyDigest);
        expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeTrue();
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id)).toEqual(originalJob);
        expect(database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claimToken)).toEqual(
          originalRun,
        );
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(second.id)).toEqual({
          state: "QUEUED",
        });

        if (freshCi) {
          expect(
            repositories.deferReviewJob(running.id, running.claimToken, {
              kind: "runtime_failure",
              code: "review_session_stale",
              detail: { reason: "original execution deferred" },
              retry: "defer",
              phase: "admission",
            }),
          ).toBeTrue();
          expect(database.sqlite.query("SELECT state FROM review_runs WHERE id = ?").get(running.claimToken)).toEqual({
            state: "CANCELLED",
          });
        } else {
          repositories.completeReviewJob(running.id, running.claimToken, "APPROVED", {
            reason: "original execution completed",
          });
          expect(database.sqlite.query("SELECT state FROM review_runs WHERE id = ?").get(running.claimToken)).toEqual({
            state: "COMPLETED",
          });
        }
        expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeFalse();
        setLocalLaneLimit(repositories, 0);
        expect(repositories.claimNextReviewJob()).toBeNull();
        setLocalLaneLimit(repositories, 1);
        expect(repositories.claimNextReviewJob()).toMatchObject({
          id: second.id,
          state: "RUNNING",
          policyDigest: policyD2.policyDigest,
        });
      } finally {
        database.close();
      }
    });
  }
}

test("same-config stale digest edits cannot replace current job or publication authority", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const currentPolicy = { reviewConfigId: repository.reviewConfigId, policyDigest: "e".repeat(64) };
    const requestEpoch = "2026-09-01T00:00:00.000Z";
    repositories.upsertRepository({ ...repository, ...currentPolicy, requirePassedCi: true });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: requestEpoch,
      requestEpoch,
    });

    const current = sealedCiObservation(repositories, "PASSED");
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha: current.baseSha!,
        reviewConfigId: currentPolicy.reviewConfigId!,
        policyDigest: currentPolicy.policyDigest,
        requestEpoch,
        ciFingerprint: current.ciFingerprint!,
        observedDescriptionDigest: current.observedDescriptionDigest!,
        projectionDigest: current.projectionDigest!,
        ...ciProofFor("PASSED"),
      },
      false,
      false,
      0,
      current.ciFingerprint,
      currentPolicy,
    );
    if (!job) throw new Error("expected current-policy job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.evidenceEpoch || !claimed.ciFingerprint)
      throw new Error("expected current-policy review claim");
    const publication = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha: current.baseSha!,
      verdict: "APPROVED" as const,
      evidenceEpoch: claimed.evidenceEpoch,
      requestEpoch: claimed.requestEpoch!,
      ciFingerprint: claimed.ciFingerprint,
      ...currentPolicy,
      observedDescriptionDigest: current.observedDescriptionDigest!,
      projectionDigest: current.projectionDigest!,
      descriptionSnapshotKey: current.snapshotKey!,
    };
    const body = `review\n${publicationMarkerV2(publication)}`;
    const intent = repositories.materializePublicationIntentV2({
      ...publication,
      body,
      publisherUserId: "12345",
      publisherLogin: "reviewer",
      publisherHost: repository.githubHost,
    });
    const reservation = repositories.reservePublicationIntentV2(intent.intentId, intent.actionId, {
      jobId: claimed.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservation) throw new Error("expected current-policy publication reservation");
    const jobBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(claimed.id);
    const reservationBefore = database.sqlite
      .query("SELECT * FROM action_reservations WHERE id = ?")
      .get(intent.actionId);

    const changedDescription = createDescriptionObservationV1({ title: "Edited title", body: "Edited body" });
    for (const policyDigest of ["d".repeat(64), undefined]) {
      expect(
        repositories.reconcileAutomaticDescriptionEdit({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha: current.baseSha!,
          reviewConfigId: currentPolicy.reviewConfigId!,
          requestAuthority: "assignment",
          requestEpoch,
          ...(policyDigest === undefined ? {} : { policyDigest }),
          ciFingerprint: current.ciFingerprint!,
          status: "PASSED",
          observedDescriptionDigest: changedDescription.observedDescriptionDigest,
          projectionDigest: changedDescription.projection.projectionDigest,
          projection: changedDescription.projection,
        }),
      ).toEqual({ outcome: "stale" });
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(claimed.id)).toEqual(jobBefore);
      expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeTrue();
      expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(intent.actionId)).toEqual(
        reservationBefore,
      );
      expect(
        database.sqlite
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM review_description_snapshots WHERE observed_description_digest = ?",
          )
          .get(changedDescription.observedDescriptionDigest)?.count,
      ).toBe(0);
    }
  } finally {
    database.close();
  }
});

const dispatchPassedReview =
  (repositories: Repositories) =>
  async (observation: CiObservation): Promise<void> => {
    if (
      observation.baseSha === undefined ||
      observation.reviewConfigId === undefined ||
      observation.observedDescriptionDigest === undefined ||
      observation.projectionDigest === undefined ||
      observation.intentProjection === undefined
    )
      return;
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: observation.repositoryId,
      pullRequestNumber: observation.pullRequestNumber,
      headSha: observation.headSha,
      baseSha: observation.baseSha,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projectionDigest,
      projection: observation.intentProjection,
    });
    repositories.recordCiAndEnqueue(
      observation.repositoryId,
      observation.pullRequestNumber,
      observation.headSha,
      "PASSED",
      undefined,
      {
        baseSha: observation.baseSha,
        reviewConfigId: observation.reviewConfigId,
        policyDigest: observation.policyDigest!,
        ...(observation.reviewRequestAt === undefined ? {} : { requestEpoch: observation.reviewRequestAt }),
        ciFingerprint: observation.ciFingerprint!,
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projectionDigest,
        ...ciProofFor("PASSED"),
      },
    );
  };

test("a repeated same-head CI failure updates status without publishing a review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true, requirePassedCi: true });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: "2026-08-20T00:00:00Z",
    });
    let cleared = 0;
    const statuses: Array<"FAILED" | "PASSED"> = ["FAILED", "FAILED", "PASSED", "FAILED"];
    const identity = sealedDescriptionIdentity(repositories);
    const runtime = {
      refreshCi: async () => {
        const status = statuses.shift() ?? "PASSED";
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status,
          ...identity,
          reviewRequestAt: "2026-08-20T00:00:00Z",
          ...ciProofFor(status),
          ciFingerprint: sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status, running: false })),
          failedChecks: [
            { name: "unit <failure>", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/run/1" },
          ],
        };
      },
      executeReview: async () => {
        throw new Error("code review must not run for failed CI");
      },
      clearCiFailure: async () => {
        cleared += 1;
      },
    };
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request",
      payload: {
        repository: {
          id: repository.externalId,
          full_name: repository.externalId,
          html_url: "https://github.com/acme/widget",
        },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });

    await dispatchDaemonWebhook(repositories, runtime, webhook("failed-1"));
    await dispatchDaemonWebhook(repositories, runtime, webhook("failed-2"));
    expect(
      database.sqlite
        .query<{ status: string }, []>("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({ status: "FAILED" });
    expect(repositories.claimNextReviewJob()).toBeNull();

    await dispatchDaemonWebhook(repositories, runtime, webhook("passed"), dispatchPassedReview(repositories));
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE repository_id = ?")
        .get(repository.id)?.state,
    ).toBe("QUEUED");
    expect(cleared).toBe(0);
    await dispatchDaemonWebhook(repositories, runtime, webhook("failed-3"));
    expect(
      database.sqlite
        .query<{ status: string }, []>("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({ status: "FAILED" });
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(repositories, runtime, webhook("passed-again"), dispatchPassedReview(repositories));
    expect(repositories.claimNextReviewJob()).toMatchObject({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
    });
  } finally {
    database.close();
  }
});
test("FAILED and a later PASSED leave a claimed same-head review running without a second run", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: true });
    recordSealedCi(repositories, "PASSED");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("review job was not claimed");
    let executions = 0;
    const work = () =>
      runOneReview(repositories, async () => {
        executions += 1;
        return { verdict: "APPROVED", detail: {} };
      });

    recordSealedCi(repositories, "FAILED");
    expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeTrue();
    expect(await work()).toBeFalse();
    recordSealedCi(repositories, "PASSED");
    expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeTrue();
    expect(await work()).toBeFalse();
    expect(executions).toBe(0);
    expect(activeReviewJobs(database, repositories, repository.id)).toEqual([
      expect.objectContaining({ id: running.id, state: "RUNNING" }),
    ]);
  } finally {
    database.close();
  }
});

// Was: the stop blocked every later head. Now it holds the stopped head only; a later head is admitted.
test("an operator stop blocks CI rediscovery of the stopped head; a later head is admitted", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    seedRepositories(repositories, [{ ...repositoryConfig, requirePassedCi: false }]);
    const original = sealedCiObservation(repositories, "PASSED");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: original.headSha,
      source: "poll",
      requestedAt: "2026-08-20T00:00:00Z",
    });
    repositories.recordCiAndEnqueue(repository.id, 7, original.headSha, "PASSED", undefined, {
      baseSha: original.baseSha!,
      reviewConfigId: original.reviewConfigId!,
      policyDigest: original.policyDigest!,
      ciFingerprint: original.ciFingerprint!,
      observedDescriptionDigest: original.observedDescriptionDigest!,
      projectionDigest: original.projectionDigest!,
      ...ciProofFor("PASSED"),
    });
    const claimed = repositories.claimNextReviewJob();
    if (!claimed) throw new Error("expected a claimed review");
    repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard");
    // CI rediscovery of the stopped head admits nothing.
    expect(processCiObservation(repositories, original).job).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();

    const newerHead = "c".repeat(40);
    const newer = sealedCiObservation(repositories, "PASSED", { headSha: newerHead });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: newerHead,
      source: "poll",
      requestedAt: "2026-08-21T00:00:00Z",
    });
    const admitted = processCiObservation(repositories, newer).job;
    expect(admitted).toMatchObject({ headSha: newerHead, state: "QUEUED" });
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: admitted!.id, headSha: newerHead });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("normal CI rediscovery admits a successor after a superseded prestart cancellation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const store = repositories.computeEnvironments;
    const remote = store.add({ label: "Remote", connection: { host: "fixture" } });
    const encoded = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 1)]);
    const key = {
      publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
      fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
    };
    expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
    const ready = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
    expect(
      store.recordObservation(ready.id, {
        configurationRevision: ready.revision,
        agentId: "agent",
        agentIncarnation: "boot",
        status: "ready",
        ready: true,
        compatible: true,
        reconciled: true,
        heartbeatAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBeTrue();
    repositories.upsertRepository({ ...repository, requirePassedCi: true });
    const requestEpoch = "2026-08-20T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    const original = sealedCiObservation(repositories, "PASSED", { reviewRequestAt: requestEpoch });
    expect(processCiObservation(repositories, original).job).not.toBeNull();
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.environmentId) throw new Error("expected claimed review");
    const descriptorDigest = "d".repeat(64);
    expect(
      repositories.computeEnvironments.transitionReservation(job.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest,
        agentId: "agent",
        agentIncarnation: "boot",
      }),
    ).toBeTrue();
    const proof = {
      claimToken: job.claimToken,
      attemptId: job.claimToken,
      jobId: job.id,
      environmentId: job.environmentId,
      agentId: "agent",
      agentIncarnation: "boot",
      descriptorDigest,
      evidence: "not_started" as const,
      noResult: true,
    };
    expect(
      repositories.convergeRemoteReviewDrain({
        ...proof,
        admissionReceipt: { ...proof, decision: "never_admit", closedNoResult: true },
      }),
    ).toBeTrue();
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({ state: "QUEUED" });
    const changed = { ...original, ciFingerprint: "f".repeat(64) };
    expect(persistCiObservationSnapshot(repositories, changed)).toBeDefined();
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: "CANCELLED",
      completion_code: "superseded_evidence_epoch",
    });
    const successor = processCiObservation(repositories, changed).job;
    expect(successor).toMatchObject({ state: "QUEUED" });
    const claimed = repositories.claimNextReviewJob();
    expect(claimed?.evidenceEpoch).not.toBe(job.evidenceEpoch);
    expect(claimed?.id).toBe(successor!.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("PENDING and stale observations never publish a CI verdict", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true, requirePassedCi: true });
    let publications = 0;
    const observations: Array<CiObservation | undefined> = [
      sealedCiObservation(repositories, "PENDING", { reviewRequestAt: "2026-08-20T00:00:00Z" }),
      undefined,
    ];
    const runtime = {
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-08-20T00:00:00Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => observations.shift(),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      publishCiFailure: async () => {
        publications += 1;
      },
    };
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request",
      payload: {
        repository: {
          id: repository.externalId,
          full_name: repository.externalId,
          html_url: "https://github.com/acme/widget",
        },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });

    await dispatchDaemonWebhook(repositories, runtime, webhook("pending"));
    await dispatchDaemonWebhook(repositories, runtime, webhook("stale"));
    expect(observations).toEqual([]);
    expect(publications).toBe(0);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("cancelled CI observations are recorded without attempting to queue a review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true, requirePassedCi: true });
    const runtime = {
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-08-20T00:00:00Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => sealedCiObservation(repositories, "CANCELLED"),
      executeReview: async () => {
        throw new Error("cancelled CI must not start a review");
      },
    };
    const webhook = {
      deliveryId: "cancelled-ci",
      event: "pull_request",
      payload: {
        repository: {
          id: repository.externalId,
          full_name: repository.externalId,
          html_url: "https://github.com/acme/widget",
        },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };

    await dispatchDaemonWebhook(repositories, runtime, webhook);
    expect(
      database.sqlite
        .query<{ status: string }, []>("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({ status: "CANCELLED" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("an in-progress check defers review until the exact head has no running checks", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    seedRepositories(repositories, [{ ...repositoryConfig, requirePassedCi: true }]);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-20T00:00:00Z",
    });

    expect(
      processCiObservation(
        repositories,
        sealedCiObservation(repositories, "FAILED", { running: true, reviewRequestAt: "2026-08-20T00:00:00Z" }),
      ).job,
    ).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();

    expect(
      processCiObservation(
        repositories,
        sealedCiObservation(repositories, "PASSED", { reviewRequestAt: "2026-08-20T00:00:00Z" }),
      ).job,
    ).toMatchObject({ repositoryId: repository.id, headSha });
  } finally {
    database.close();
  }
});

test("a fresh review request requeues a failed review even when CI failed", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    seedRepositories(repositories, [{ ...repositoryConfig, requirePassedCi: false }]);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-20T00:00:00Z",
    });
    recordSealedCi(repositories, "FAILED");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected a claimed review");
    repositories.failReviewJob(running.id, running.claimToken, "prior publication failed");

    expect(
      processCiObservation(
        repositories,
        sealedCiObservation(repositories, "FAILED", { reviewRequestAt: "2026-08-20T00:00:00Z" }),
      ).job,
    ).toMatchObject({ state: "FAILED", headSha });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-21T00:00:00Z",
    });
    expect(
      processCiObservation(
        repositories,
        sealedCiObservation(repositories, "FAILED", { reviewRequestAt: "2026-08-21T00:00:00Z" }),
      ).job,
    ).toMatchObject({ state: "QUEUED", headSha });
  } finally {
    database.close();
  }
});

test("current request evidence is carried into pending FAILED CI admission", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    seedRepositories(repositories, [{ ...repositoryConfig, requirePassedCi: false }]);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2999-01-01T00:00:00.000Z",
    });
    expect(processCiObservation(repositories, sealedCiObservation(repositories, "FAILED")).job).toMatchObject({
      state: "QUEUED",
      headSha,
    });
    expect(repositories.listPendingCiObservations()).toMatchObject([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha, reviewRequestAt: "2999-01-01T00:00:00.000Z" },
    ]);
  } finally {
    database.close();
  }
});

test("formal rendering follows the reference section order and preserves only valid finding references", () => {
  const rendered = renderFormalReview({
    verdict: "CHANGES_REQUESTED",
    summary: "A change is required.",
    findings: [
      renderedFinding(
        "A2",
        "P1",
        "Missing validation",
        "src/api.ts:42-44",
        "Validate the request before it reaches storage.",
      ),
      renderedFinding("A3", "P3", "Legacy finding without a source <tag>", "src/legacy.ts:1", "Informational only."),
    ],
    verification: ["Policy permits pending checks."],
    ciChecks: [
      { name: "needs-human approval", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/human" },
    ],
    limitations: [renderedLimitation, renderedLimitation],
    axisCoverage: {
      A1: "Reviewed contract.",
      A2: "Reviewed failures.",
      A3: "Reviewed trust.",
      A4: "Reviewed CI.",
      A5: "Reviewed platform.",
      A6: "Reviewed product experience.",
    },
    axisVerdicts: {
      A1: "APPROVED",
      A2: "CHANGES_REQUESTED",
      A3: "APPROVED",
      A4: "APPROVED",
      A5: "APPROVED",
      A6: "APPROVED",
    },
    reviewedHeadSha: headSha,
    baseSha,
    evidenceDigest: "f".repeat(64),
    marker: `review:${headSha}`,
  });

  expect(rendered.match(/^## .+$/gm)).toEqual([
    "## Verdict",
    "## Summary",
    "## Findings / Required Changes",
    "## CI / Verification",
    "## Axis Coverage",
    "## Limitations",
  ]);
  expect(rendered).toContain("**[P1] Missing validation.**  \n   **Reference:** `src/api.ts:42-44`  ");
  expect(rendered).toContain("**[P3] Legacy finding without a source &lt;tag&gt;.**");
  expect(rendered).toContain("| A2. Architecture / Correctness / Failure | CHANGES_REQUESTED | Reviewed failures. |");
  expect(rendered).toContain("1 needs-human check is non-gating and excluded from the verdict");
  expect(rendered.match(/CMD_API_KEY was unavailable to A1/g)).toHaveLength(1);
});

test("formal rendering never drops the canonical limitations section", () => {
  const rendered = renderFormalReview({
    verdict: "APPROVED",
    summary: "Reviewed.",
    findings: [],
    verification: [],
    limitations: [],
    axisCoverage: {
      A1: "Reviewed.",
      A2: "Reviewed.",
      A3: "Reviewed.",
      A4: "Reviewed.",
      A5: "Reviewed.",
      A6: "Reviewed.",
    },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED", A6: "APPROVED" },
    reviewedHeadSha: headSha,
    baseSha,
    evidenceDigest: "f".repeat(64),
    marker: `review:${headSha}`,
  });

  expect(rendered.match(/^## .+$/gm)).toEqual([
    "## Verdict",
    "## Summary",
    "## Findings / Required Changes",
    "## CI / Verification",
    "## Axis Coverage",
    "## Limitations",
  ]);
  expect(rendered).toContain("## Limitations\n\nNone.");
});

test("formal renderer consumes only accepted final finding fields", () => {
  const rendered = renderFormalReview({
    verdict: "CHANGES_REQUESTED",
    summary: "A change is required.",
    findings: [
      {
        ...renderedFinding("A1", "P1", "Claim mismatch", "attacker.ts:999", "Keep the behavior aligned."),
        evidence: {
          type: "intent_plus_implementation",
          intent: {
            type: "intent",
            snapshotDigest: "a".repeat(64),
            field: "title",
            projectionDigest: "a".repeat(64),
            startByte: 0,
            endByte: 1,
            receiptSequence: 0,
            receiptDigest: "7".repeat(64),
          },
          implementation: {
            type: "exact_text",
            snapshotDigest: "a".repeat(64),
            path: "src/guard.ts",
            startByte: 11,
            endByte: 32,
            startLine: 2,
            endLine: 2,
            receiptSequence: 1,
            receiptDigest: "8".repeat(64),
          },
        },
      },
    ],
    verification: [],
    limitations: [],
    axisCoverage: {
      A1: "Reviewed.",
      A2: "Reviewed.",
      A3: "Reviewed.",
      A4: "Reviewed.",
      A5: "Reviewed.",
      A6: "Reviewed.",
    },
    axisVerdicts: {
      A1: "CHANGES_REQUESTED",
      A2: "APPROVED",
      A3: "APPROVED",
      A4: "APPROVED",
      A5: "APPROVED",
      A6: "APPROVED",
    },
    reviewedHeadSha: headSha,
    baseSha,
    evidenceDigest: "f".repeat(64),
    marker: `review:${headSha}`,
  });
  expect(rendered).toContain("`attacker.ts:999`");
  expect(rendered).toContain("Keep the behavior aligned.");
});

test("formal CI summaries do not dump passing or pending check names", () => {
  const rendered = renderFormalReview({
    verdict: "APPROVED",
    summary: "Reviewed.",
    findings: [],
    verification: ["CI results were observed."],
    ciChecks: [
      ...Array.from({ length: 10 }, (_, index) => ({ name: `passing-${index}`, state: "SUCCESS", bucket: "pass" })),
      ...Array.from({ length: 10 }, (_, index) => ({ name: `pending-${index}`, state: "PENDING", bucket: "pending" })),
      { name: "failure-0", state: "FAILURE", bucket: "fail" },
    ],
    limitations: [],
    axisCoverage: {
      A1: "Reviewed.",
      A2: "Reviewed.",
      A3: "Reviewed.",
      A4: "Reviewed.",
      A5: "Reviewed.",
      A6: "Reviewed.",
    },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED", A6: "APPROVED" },
    reviewedHeadSha: headSha,
    baseSha,
    evidenceDigest: "f".repeat(64),
    marker: `review:${headSha}`,
  });

  expect(rendered).toContain("CI summary: 10 passing, 1 failing, 10 pending/cancelled/skipped.");
  expect(rendered).toContain("failure-0");
  expect(rendered).not.toContain("passing-0");
  expect(rendered).not.toContain("pending-0");
});
