import { Database } from "bun:sqlite";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { gjcReviewPolicyBinding, gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { evaluateCi } from "../src/runtime/production-command.js";
import { ResidentReviewAgent } from "../src/runtime/resident-review-agent.js";
import {
  encodeReviewAgentFrame,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
  type ReviewAttemptDescriptor,
  reviewAttemptDescriptorDigest,
} from "../src/runtime/review-agent-protocol.js";
import { ParangDatabase } from "../src/storage/database.js";
import { RemoteWorktreeCustody } from "../src/storage/remote-worktree-custody.js";
import { DeliverySecurityError, Repositories } from "../src/storage/repositories.js";
import { RepositoryIdentityConflictError } from "../src/storage/repository-lifecycle.js";
import {
  type CiProofFields,
  descriptionIdentityIsCurrent,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  optionalCiFingerprint,
  type PublicationIntentV2Identity,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationDescriptionIdentityIsCurrent,
  publicationIdentityDigestV2,
  publicationMarkerV2,
  RepositoryPausedError,
  ReviewIngressPayloadConflictError,
} from "../src/storage/repository-types.js";
import type { ReviewExtensionGrantInput } from "../src/storage/repository-work.js";
import { migrations, REVIEW_EXECUTION_EXTENSION_MS, SCHEMA_VERSION } from "../src/storage/schema.js";
import { persistCiObservationSnapshot, processCiObservation } from "../src/workers/ci-gate.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { deferClaimedReview } from "./fixtures/repositories.js";

const repositorySettings = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
};
const repository = {
  ...repositorySettings,
  reviewConfigId: policyReviewConfigId(repositorySettings, "github.com"),
  policyDigest: gjcReviewPolicyDigest(),
};
// The actual canonical payload before CI observations were bound to PR-rollup v1.
const preMarkerReviewConfigId = sha256Hex(
  canonicalizeJson({
    repository: {
      ...repositorySettings,
      enabled: true,
      requirePassedCi: true,
      requiredCiChecks: [],
      ciSource: "rest_check_runs",
    },
    githubHost: "github.com",
    reviewPolicy: { policyBinding: gjcReviewPolicyBinding(), policyBindingDigest: repository.policyDigest },
  }),
);
const reviewIdentity = {
  baseSha: "b".repeat(40),
  reviewConfigId: repository.reviewConfigId,
  policyDigest: repository.policyDigest,
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
};
const legacyReviewIdentity = { baseSha: reviewIdentity.baseSha, reviewConfigId: reviewIdentity.reviewConfigId };
const ciProof = {
  passed: { ciEvaluatorVersion: 1, rollupState: "SUCCESS", ciPolicyResult: "SATISFIED" } as const,
  failed: { ciEvaluatorVersion: 1, rollupState: "FAILURE", ciPolicyResult: "NO_EVIDENCE" } as const,
  pending: { ciEvaluatorVersion: 1, rollupState: "PENDING", ciPolicyResult: "NO_EVIDENCE" } as const,
};
function ciObservationPolicy(
  identity: { readonly reviewConfigId?: string; readonly policyDigest?: string },
  proof: Partial<CiProofFields>,
) {
  return {
    ...(identity.reviewConfigId === undefined ? {} : { reviewConfigId: identity.reviewConfigId }),
    ...(identity.policyDigest === undefined ? {} : { policyDigest: identity.policyDigest }),
    ...proof,
  };
}
function recordCurrentCiSnapshot(
  repositories: Repositories,
  ...args: Parameters<Repositories["recordCiSnapshot"]>
): string {
  const [repositoryId, pullRequestNumber, headSha, status, sourceUrl, running, authorizationFingerprint] = args;
  const current = repositories.getRepository(repositoryId);
  const proof: Partial<CiProofFields> =
    current?.requirePassedCi === true
      ? status === "PASSED"
        ? ciProof.passed
        : status === "FAILED"
          ? ciProof.failed
          : status === "PENDING"
            ? ciProof.pending
            : {}
      : {};
  const policy = args[7] ?? {
    ...(current?.reviewConfigId === undefined ? {} : { reviewConfigId: current.reviewConfigId }),
    ...(current?.policyDigest === undefined ? {} : { policyDigest: current.policyDigest }),
  };
  return repositories.recordCiSnapshot(
    repositoryId,
    pullRequestNumber,
    headSha,
    status,
    sourceUrl,
    running,
    authorizationFingerprint,
    { displayCiObservedAt: new Date().toISOString(), ...policy, ...proof },
    args[8],
    args[9],
    args[10],
  );
}
const LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE = "lane_context_undefined_field_v1";

const publisherIdentity = { publisherUserId: "12345678901234567890", publisherHost: "github.com" };

for (const retryState of ["sealed", "open"] as const)
  test(`startup recovers a superseded ${retryState} retry despite an older absent publication`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      const head = "a".repeat(40);
      const description = createDescriptionObservationV1({ title: "Prior absence", body: "Retry" });
      const identity = {
        ...reviewIdentity,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      };
      const snapshot = {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: head,
        baseSha: identity.baseSha,
        observedDescriptionDigest: identity.observedDescriptionDigest,
        projectionDigest: identity.projectionDigest,
        projection: description.projection,
      };
      repositories.insertOrGetReviewDescriptionSnapshot(snapshot);
      const queued = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, identity);
      const first = repositories.claimNextReviewJob();
      if (!queued || !first?.claimToken || !first.evidenceEpoch) throw new Error("expected first claim");
      const seal = (job: typeof first) => {
        const publication: PublicationIntentV2Identity = {
          ...identity,
          channel: "review",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: head,
          verdict: "APPROVED",
          evidenceEpoch: job.evidenceEpoch!,
          ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
          ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
          descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
        };
        const body = `Retry result\n${publicationMarkerV2(publication)}`;
        const action = repositories.materializePublicationIntentV2({
          ...publication,
          ...publisherIdentity,
          body,
          nativeAuthority: {
            jobId: job.id,
            jobClaimToken: job.claimToken!,
            sourceSnapshotDigest: "2".repeat(64),
            acceptedSynthesisDigest: "3".repeat(64),
            bodyDigest: publicationBodyDigestV2(body),
          },
        });
        return { action, publication, body };
      };
      const prior = seal(first);
      const reservation = repositories.reservePublicationIntentV2(prior.action.intentId, prior.action.actionId, {
        jobId: first.id,
        jobEpoch: first.evidenceEpoch,
        jobClaimToken: first.claimToken,
      });
      if (!reservation) throw new Error("expected first publication reservation");
      expect(
        repositories.fencePublicationV2({
          ...prior.action,
          ...publisherIdentity,
          actionKey: publicationActionKeyV2(prior.publication),
          bodyDigest: publicationBodyDigestV2(prior.body),
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(
        repositories.markPublicationPostAmbiguousV2(prior.action.intentId, prior.action.actionId, "formal_review"),
      ).toBeTrue();
      const firstObservation = repositories.claimPublicationReconciliationWork(1)[0];
      if (!firstObservation) throw new Error("expected reconciliation");
      expect(
        repositories.applyPublicationReconciliationObservation({ ...firstObservation, observation: "NOT_OBSERVED" }),
      ).toBe("inconclusive");
      database.sqlite
        .query("UPDATE action_reservations SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=?")
        .run(prior.action.actionId);
      const secondObservation = repositories.claimPublicationReconciliationWork(1)[0];
      if (!secondObservation) throw new Error("expected second reconciliation");
      expect(
        repositories.applyPublicationReconciliationObservation({ ...secondObservation, observation: "NOT_OBSERVED" }),
      ).toBe("absent");
      expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(first.id)).toEqual({
        state: "FAILED",
        completion_code: "publication_absent",
      });
      expect(repositories.computeEnvironments.releaseReservation(first.claimToken, "not_dispatched")).toBeTrue();
      expect(
        repositories.retryOperatorReview(first.id, undefined, head, () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            head,
            { ...identity, requestEpoch: new Date().toISOString() },
            undefined,
            true,
            0,
            "manual",
          ),
        ),
      ).toBe("requeued");
      const retry = repositories.claimNextReviewJob();
      if (!retry?.claimToken || !retry.evidenceEpoch) throw new Error("expected retry claim");
      expect(retry.id).toBe(first.id);
      expect(retry.claimToken).not.toBe(first.claimToken);
      expect(
        repositories.computeEnvironments.transitionReservation(retry.claimToken, "RESERVED", "DISPATCHING", {
          descriptorDigest: "a".repeat(64),
        }),
      ).toBeTrue();
      expect(repositories.registerLocalCommandCustody(retry.id, retry.claimToken)).toBeTrue();
      expect(repositories.openLocalResultHandoff(retry.id, retry.claimToken)).toBeTrue();
      const command = repositories.beginLocalCommandCustody(retry.id, retry.claimToken);
      database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
      const custody = {
        workspaceRoot: "/tmp/absent-startup",
        checkoutName: "checkout",
        jobId: retry.id,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: head,
        baseSha: retry.baseSha,
        markerDigest: "a".repeat(64),
        claimToken: retry.claimToken,
        evidenceEpoch: retry.evidenceEpoch,
      };
      repositories.controllerWorktrees.reserve(custody);
      const execution = repositories.controllerWorktrees.beginExecution(custody);
      database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
      database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      repositories.beginEnvironmentRequeue(
        "absent-startup",
        "local",
        repositories.computeEnvironments.get("local")!.revision,
        [{ jobId: retry.id, attempt: 2, pullRequestNumber: 7 }],
      );
      const current = retryState === "sealed" ? seal(retry) : undefined;
      if (current) expect(repositories.recordLocalResult(retry.id, retry.claimToken)).toBeTrue();
      const newBase = "c".repeat(40);
      repositories.insertOrGetReviewDescriptionSnapshot({ ...snapshot, baseSha: newBase });
      const successor = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, {
        ...identity,
        baseSha: newBase,
      });
      if (!successor) throw new Error("expected changed-base successor");
      expect(successor.id).not.toBe(retry.id);
      expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(retry.id)).toEqual({
        state: "CANCELLED",
        completion_code: "head_changed",
      });
      const oldAction = database.sqlite
        .query("SELECT * FROM action_reservations WHERE id=?")
        .get(prior.action.actionId);
      const oldIntent = database.sqlite
        .query("SELECT * FROM review_publication_intents WHERE id=?")
        .get(prior.action.intentId);
      const sealedAction =
        current && database.sqlite.query("SELECT * FROM action_reservations WHERE id=?").get(current.action.actionId);
      const sealedIntent =
        current &&
        database.sqlite.query("SELECT * FROM review_publication_intents WHERE id=?").get(current.action.intentId);
      const successorBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id);
      expect(repositories.recoverLocalPublicationRequeues()).toBe(1);
      expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
      expect(repositories.getEnvironmentRequeue("absent-startup")?.items[0]).toMatchObject({
        state: "excluded",
        reason: retryState === "open" ? "result_unknown" : "superseded",
      });
      expect(
        database.sqlite
          .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
          .get(retry.claimToken),
      ).toEqual({ state: "RELEASED" });
      expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id=?").get(prior.action.actionId)).toEqual(
        oldAction,
      );
      expect(
        database.sqlite.query("SELECT * FROM review_publication_intents WHERE id=?").get(prior.action.intentId),
      ).toEqual(oldIntent);
      if (current) {
        expect(
          database.sqlite.query("SELECT * FROM action_reservations WHERE id=?").get(current.action.actionId),
        ).toEqual(sealedAction);
        expect(
          database.sqlite.query("SELECT * FROM review_publication_intents WHERE id=?").get(current.action.intentId),
        ).toEqual(sealedIntent);
      } else {
        expect(
          database.sqlite
            .query("SELECT head_sha FROM active_local_unknown_result_holds_v1 WHERE claim_token=?")
            .get(retry.claimToken),
        ).toEqual({ head_sha: head });
      }
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id)).toEqual(successorBefore);
      const local = repositories.computeEnvironments.get("local")!;
      repositories.computeEnvironments.update("local", local.revision, { enabled: true });
      markLocalReady(repositories);
      if (retryState === "open") {
        expect(repositories.claimNextReviewJob()).toBeNull();
        const enqueue = () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            head,
            { ...identity, baseSha: newBase, requestEpoch: new Date().toISOString() },
            undefined,
            true,
            0,
            "manual",
          );
        expect(repositories.retryOperatorReview(retry.id, undefined, head, enqueue)).toBe("terminal");
        expect(
          repositories.retryOperatorReview(retry.id, undefined, head, enqueue, undefined, {
            headSha: head,
            attempt: 2,
          }),
        ).toBe("requeued");
      }
      const claim = repositories.claimNextReviewJob();
      if (!claim?.claimToken) throw new Error("Expected successor claim");
      expect(claim.id).toBe(successor.id);
      expect(claim.publicationOnly).toBeUndefined();
      expect(
        database.sqlite
          .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
          .get(claim.claimToken),
      ).toEqual({ state: "RESERVED" });
      expect(
        database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=? ORDER BY attempt").all(retry.id),
      ).toEqual([{ attempt: 1 }, { attempt: 2 }]);
    } finally {
      database.close();
    }
  });

test("environment requeue preserves exact confirmed attempts across replay and expired leases", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    if (!queued) throw new Error("expected queued job");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected claimed job");
    expect(
      repositories.computeEnvironments.transitionReservation(running.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const revision = repositories.computeEnvironments.get("local")!.revision;
    const targets = [
      { jobId: running.id, attempt: 1, pullRequestNumber: 7 },
      { jobId: running.id, attempt: 2, pullRequestNumber: 7 },
    ];
    expect(repositories.listEnvironmentRequeueTargets("local")).toEqual([targets[0]!]);
    const operation = repositories.beginEnvironmentRequeue("request-1", "local", revision, targets);
    expect(repositories.listEnvironmentRequeueTargets("local")).toEqual([]);
    expect(operation.items).toEqual([
      { jobId: running.id, attempt: 1, pullRequestNumber: 7, state: "checking", reason: null },
      { jobId: running.id, attempt: 2, pullRequestNumber: 7, state: "excluded", reason: "stale_or_publication_owned" },
    ]);
    expect(repositories.beginEnvironmentRequeue("request-1", "local", revision, [...targets].reverse())).toEqual(
      operation,
    );
    expect(() => repositories.beginEnvironmentRequeue("request-1", "local", revision, [targets[0]!])).toThrow();
    expect(() =>
      repositories.beginEnvironmentRequeue("request-1", "local", revision, [
        { ...targets[0]!, pullRequestNumber: 8 },
        targets[1]!,
      ]),
    ).toThrow();
    expect(
      repositories.beginEnvironmentRequeue("wrong-pr", "local", revision, [{ ...targets[0]!, pullRequestNumber: 8 }])
        .items[0],
    ).toMatchObject({ pullRequestNumber: 8, state: "excluded" });
    expect(repositories.getEnvironmentRequeue("request-1")).toEqual(operation);
    expect(
      JSON.parse(
        database.sqlite
          .query<{ targets_json: string }, [string]>(
            "SELECT targets_json FROM environment_requeue_operations WHERE id=?",
          )
          .get("request-1")!.targets_json,
      ),
    ).toEqual(targets);
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?")
      .run(running.id);
    repositories.reconcileExpiredLeases();
    expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id=?").get(running.id)).toEqual({
      state: "RUNNING",
      claim_token: running.claimToken,
    });
    expect(repositories.requeueInterruptedReviewJob(running.id, running.claimToken, {})).toBeFalse();
    expect(repositories.settleEnvironmentRequeue("request-1", targets[0]!)?.items[0]?.state).toBe("checking");
    expect(() =>
      database.sqlite.query("UPDATE review_jobs SET state='QUEUED',claim_token=NULL WHERE id=?").run(running.id),
    ).toThrow();
    database.sqlite.query("UPDATE review_jobs SET state='FAILED',claim_token=NULL WHERE id=?").run(running.id);
    expect(repositories.settleEnvironmentRequeue("request-1", targets[0]!)?.items[0]?.state).toBe("checking");
  } finally {
    database.close();
  }
});

test("environment requeue history retains checking operations beyond the latest 100 terminal operations", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 2);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const first = repositories.claimNextReviewJob();
    repositories.recordCiAndEnqueue(repository.id, 8, "c".repeat(40), "PASSED", undefined, reviewIdentity);
    const second = repositories.claimNextReviewJob();
    if (!first?.claimToken || !second?.claimToken) throw new Error("expected two claimed jobs");
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const revision = repositories.computeEnvironments.get("local")!.revision;
    const firstTarget = { jobId: first.id, attempt: 1, pullRequestNumber: 7 };
    const secondTarget = { jobId: second.id, attempt: 1, pullRequestNumber: 8 };
    const old = repositories.beginEnvironmentRequeue("checking-old", "local", revision, [firstTarget]);
    expect(old.items[0]?.state).toBe("checking");
    const inserted = ["checking-old"];
    for (let i = 0; i < 102; i++) {
      const id = `terminal-${i}`;
      const operation = repositories.beginEnvironmentRequeue(id, "local", revision, [firstTarget]);
      expect(operation.items[0]?.state).toBe("excluded");
      inserted.push(id);
      if (i === 50) {
        const checking = repositories.beginEnvironmentRequeue("checking-new", "local", revision, [secondTarget]);
        expect(checking.items[0]?.state).toBe("checking");
        inserted.push("checking-new");
      }
    }
    expect(repositories.requeueInterruptedReviewJob(first.id, first.claimToken, {})).toBeFalse();
    expect(() =>
      database.sqlite.query("UPDATE review_jobs SET state='QUEUED',claim_token=NULL WHERE id=?").run(first.id),
    ).toThrow("environment requeue attempt is awaiting termination proof");
    const expected = inserted.filter((id) => id !== "terminal-0" && id !== "terminal-1").reverse();
    const listed = repositories.listEnvironmentRequeues("local");
    expect(listed.map((operation) => operation.id)).toEqual(expected);
    expect(listed.find((operation) => operation.id === "checking-old")).toEqual(old);
    expect(listed.find((operation) => operation.id === "checking-new")?.items[0]?.state).toBe("checking");
  } finally {
    database.close();
  }
});

test("checking attempt refuses exact-identity readmission without losing CI or replay", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    const headA = "a".repeat(40);
    const headB = "c".repeat(40);
    repositories.recordCiAndEnqueue(repository.id, 7, headA, "PASSED", undefined, reviewIdentity);
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected claim");
    expect(
      repositories.computeEnvironments.transitionReservation(running.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const revision = repositories.computeEnvironments.get("local")!.revision;
    const target = { jobId: running.id, attempt: 1, pullRequestNumber: 7 };
    const operation = repositories.beginEnvironmentRequeue("checking-readmission", "local", revision, [target]);
    const next = repositories.recordCiAndEnqueue(repository.id, 7, headB, "PASSED", undefined, reviewIdentity);
    if (!next) throw new Error("expected changed head admission");
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(running.id)).toEqual({
      state: "CANCELLED",
    });
    expect(repositories.recordCiAndEnqueue(repository.id, 7, headA, "PASSED", undefined, reviewIdentity)).toBeNull();
    expect(database.sqlite.query("SELECT head_sha FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get()).toEqual({
      head_sha: headA,
    });
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(next.id)).toEqual({ state: "QUEUED" });
    database.sqlite.query("UPDATE review_jobs SET state='CANCELLED' WHERE id=?").run(next.id);
    expect(
      repositories.retryOperatorReview(running.id, undefined, headA, () =>
        repositories.enqueueReviewForPassedHead(repository.id, 7, headA, reviewIdentity, undefined, true, 0, "manual"),
      ),
    ).toBe("blocked_stale");
    expect(repositories.beginEnvironmentRequeue("checking-readmission", "local", revision, [target])).toEqual(
      operation,
    );
    expect(repositories.getEnvironmentRequeue("checking-readmission")?.items[0]?.state).toBe("checking");
    const otherIdentity = { ...reviewIdentity, baseSha: "f".repeat(40) };
    const other = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      headA,
      otherIdentity,
      undefined,
      true,
      0,
      "manual",
    );
    expect(other?.state).toBe("QUEUED");
    expect(other?.id).not.toBe(running.id);
  } finally {
    database.close();
  }
});

for (const mode of ["lost-claim", "existing-open", "committed"] as const) {
  test(`local dispatch and custody registration are atomic: ${mode}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken) throw new Error("expected local claim");
      if (mode === "lost-claim")
        database.sqlite.query("UPDATE review_jobs SET state='CANCELLED',claim_token=NULL WHERE id=?").run(job.id);
      if (mode === "existing-open") expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
      expect(repositories.reserveLocalExecution(job.id, job.claimToken, "a".repeat(64))).toBe(mode === "committed");
      expect(
        database.sqlite
          .query("SELECT state,descriptor_digest FROM compute_environment_reservations WHERE claim_token=?")
          .get(job.claimToken),
      ).toEqual({
        state: mode === "committed" ? "RUNNING" : "RESERVED",
        descriptor_digest: mode === "committed" ? "a".repeat(64) : null,
      });
      const custody = database.sqlite
        .query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?")
        .get(job.claimToken);
      expect(custody).toEqual(mode === "lost-claim" ? null : { state: "OPEN" });
      if (mode === "lost-claim") {
        expect(
          database.sqlite
            .query("SELECT count(*) AS count FROM local_command_attempts_v1 WHERE claim_token=?")
            .get(job.claimToken),
        ).toEqual({ count: 0 });
        expect(repositories.reserveLocalExecution(job.id, job.claimToken, "a".repeat(64))).toBeFalse();
      }
      if (mode !== "lost-claim") {
        database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
        const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
        repositories.beginEnvironmentRequeue(
          "atomic",
          "local",
          repositories.computeEnvironments.get("local")!.revision,
          [target],
        );
        expect(repositories.settleEnvironmentRequeue("atomic", target)?.items[0]?.state).toBe("checking");
        expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
        expect(
          database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(job.claimToken),
        ).toEqual({ state: "OPEN" });
      }
    } finally {
      database.close();
    }
  });
}

test("local checking atomically retires a reservation that never dispatched", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue(
      "local-undispatched",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [target],
    );
    expect(
      repositories.computeEnvironments.transitionReservation(job.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeFalse();
    expect(repositories.settleEnvironmentRequeue("local-undispatched", target)?.items[0]?.state).toBe("requeued");
    expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeFalse();
    expect(
      database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(job.claimToken),
    ).toEqual({ state: "CLOSED" });
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "RELEASED" });
    expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: "QUEUED",
      claim_token: null,
    });
    expect(
      repositories.computeEnvironments.transitionReservation(job.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeFalse();
  } finally {
    database.close();
  }
});

for (const mode of [
  "reserved",
  "superseded",
  "drained",
  "worktree",
  "worktree-not-started",
  "superseded-not-started",
  "worktree-mixed",
  "worktree-empty",
  "worktree-open",
  "open",
  "missing",
] as const) {
  test(`local startup recovers only proven pre-worktree attempts: ${mode}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken) throw new Error("expected claim");
      if (mode !== "reserved" && mode !== "superseded") {
        expect(
          repositories.computeEnvironments.transitionReservation(job.claimToken, "RESERVED", "DISPATCHING", {
            descriptorDigest: "a".repeat(64),
          }),
        ).toBeTrue();
        if (mode !== "missing") {
          expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
          const execution = repositories.beginLocalCommandCustody(job.id, job.claimToken);
          if (mode === "drained" || mode.startsWith("worktree") || mode === "superseded-not-started")
            database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
          if (mode.startsWith("worktree") || mode === "superseded-not-started") {
            if (!job.evidenceEpoch) throw new Error("missing epoch");
            const custody = {
              workspaceRoot: "/tmp/local-restart",
              checkoutName: "checkout",
              jobId: job.id,
              repositoryId: repository.id,
              pullRequestNumber: 7,
              headSha: job.headSha,
              baseSha: job.baseSha,
              markerDigest: "a".repeat(64),
              claimToken: job.claimToken,
              evidenceEpoch: job.evidenceEpoch,
            };
            repositories.controllerWorktrees.reserve(custody);
            if (mode !== "worktree-empty") {
              const worktree = repositories.controllerWorktrees.beginExecution(custody);
              if (mode === "worktree" || mode === "worktree-mixed")
                database.sqlite
                  .query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?")
                  .run(worktree);
              else if (mode !== "worktree-open")
                expect(repositories.controllerWorktrees.recordExecutionNotStarted(custody, worktree)).toBeTrue();
              if (mode === "worktree-mixed") {
                const notStarted = repositories.controllerWorktrees.beginExecution(custody);
                expect(repositories.controllerWorktrees.recordExecutionNotStarted(custody, notStarted)).toBeTrue();
              }
            }
          }
        }
      }
      database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
      repositories.beginEnvironmentRequeue(
        "restart-local",
        "local",
        repositories.computeEnvironments.get("local")!.revision,
        [target],
      );
      if (mode === "superseded" || mode === "superseded-not-started")
        database.sqlite.query("UPDATE review_jobs SET state='CANCELLED',claim_token=NULL WHERE id=?").run(job.id);
      const superseded = mode === "superseded" || mode === "superseded-not-started";
      // Restart plus drain does not prove that the producer closed its handoff.
      const recoverable = mode === "reserved" || mode === "superseded";
      expect(repositories.recoverLocalPublicationRequeues()).toBe(recoverable ? 1 : 0);
      expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
      expect(repositories.getEnvironmentRequeue("restart-local")?.items[0]?.state).toBe(
        recoverable && superseded ? "excluded" : recoverable ? "requeued" : "checking",
      );
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({
        state: superseded ? "CANCELLED" : recoverable ? "QUEUED" : "RUNNING",
      });
      expect(
        database.sqlite
          .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
          .get(job.claimToken),
      ).toEqual({ state: recoverable ? "RELEASED" : "DISPATCHING" });
    } finally {
      database.close();
    }
  });
}

for (const mode of [
  "no-result",
  "missing-command",
  "open-worktree",
  "seal",
  "seal-competing-owner",
  "seal-ci",
  "seal-epoch",
  "seal-defer-ci",
  "seal-shutdown-ci",
] as const) {
  test(`local startup recovers drained worktree handoffs: ${mode}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, mode === "seal-competing-owner" ? 2 : 1);
      const strictCi = mode === "seal-ci" || mode === "seal-defer-ci" || mode === "seal-shutdown-ci";
      repositories.upsertRepository({
        ...repository,
        enabled: true,
        githubHost: "github.com",
        requirePassedCi: strictCi,
      });
      const description = createDescriptionObservationV1({ title: "Startup seal", body: "Exact evidence" });
      const identity = {
        ...reviewIdentity,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      };
      const ciAuthority = strictCi ? ciObservationPolicy(identity, ciProof.passed) : undefined;
      const snapshot = {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: "a".repeat(40),
        baseSha: identity.baseSha,
        observedDescriptionDigest: identity.observedDescriptionDigest,
        projectionDigest: identity.projectionDigest,
        projection: description.projection,
      };
      repositories.insertOrGetReviewDescriptionSnapshot(snapshot);
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        snapshot.headSha,
        "PASSED",
        undefined,
        identity,
        false,
        false,
        0,
        undefined,
        ciAuthority,
      );
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken || !job.evidenceEpoch) throw new Error("expected claim");
      expect(
        repositories.computeEnvironments.transitionReservation(job.claimToken, "RESERVED", "DISPATCHING", {
          descriptorDigest: "a".repeat(64),
        }),
      ).toBeTrue();
      expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
      expect(repositories.openLocalResultHandoff(job.id, job.claimToken)).toBeTrue();
      if (mode !== "missing-command") {
        const command = repositories.beginLocalCommandCustody(job.id, job.claimToken);
        database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
      }
      const custody = {
        workspaceRoot: "/tmp/local-startup-recovery",
        checkoutName: "checkout",
        jobId: job.id,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: job.headSha,
        baseSha: job.baseSha,
        markerDigest: "a".repeat(64),
        claimToken: job.claimToken,
        evidenceEpoch: job.evidenceEpoch,
      };
      repositories.controllerWorktrees.reserve(custody);
      const execution = repositories.controllerWorktrees.beginExecution(custody);
      if (mode !== "open-worktree")
        database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
      let competingClaim: string | undefined;
      if (mode === "seal-competing-owner") {
        repositories.recordCiAndEnqueue(repository.id, 8, "c".repeat(40), "PASSED", undefined, identity);
        competingClaim = repositories.claimNextReviewJob()?.claimToken;
        if (!competingClaim) throw new Error("expected competing claim");
      }
      database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      repositories.beginEnvironmentRequeue(
        "startup-drained",
        "local",
        repositories.computeEnvironments.get("local")!.revision,
        [{ jobId: job.id, attempt: 1, pullRequestNumber: 7 }],
      );
      expect(repositories.getEnvironmentRequeue("startup-drained")?.items[0]?.state).toBe("checking");
      let action: { intentId: string; actionId: string } | undefined;
      if (mode.startsWith("seal")) {
        const publication: PublicationIntentV2Identity = {
          ...identity,
          channel: "review",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: job.headSha,
          verdict: "APPROVED",
          evidenceEpoch: job.evidenceEpoch,
          ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
          ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
          descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
        };
        const body = `Startup result\n${publicationMarkerV2(publication)}`;
        action = repositories.materializePublicationIntentV2({
          ...publication,
          ...publisherIdentity,
          body,
          nativeAuthority: {
            jobId: job.id,
            jobClaimToken: job.claimToken,
            sourceSnapshotDigest: "2".repeat(64),
            acceptedSynthesisDigest: "3".repeat(64),
            bodyDigest: publicationBodyDigestV2(body),
          },
        });
        expect(
          repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
            jobId: job.id,
            jobEpoch: job.evidenceEpoch,
            jobClaimToken: job.claimToken,
          }),
        ).not.toBeNull();
        expect(repositories.recordLocalResult(job.id, job.claimToken)).toBeTrue();
      } else {
        expect(repositories.closeLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
        expect(repositories.closeLocalResultNoResult(job.id, job.claimToken)).toBeTrue();
      }
      if (mode === "seal-competing-owner") {
        expect(() =>
          database.sqlite
            .query("UPDATE action_reservations SET owner_claim_token=? WHERE id=?")
            .run(competingClaim!, action!.actionId),
        ).toThrow("native publication requires exact durable owner");
        expect(
          database.sqlite.query("SELECT owner_claim_token FROM action_reservations WHERE id=?").get(action!.actionId),
        ).toEqual({ owner_claim_token: job.claimToken });
      }
      const beforeIntent =
        action && database.sqlite.query("SELECT * FROM review_publication_intents WHERE id=?").get(action.intentId);
      const beforeSeal =
        action &&
        database.sqlite
          .query("SELECT identity_digest,body FROM review_publication_intents WHERE id=?")
          .get(action.intentId);
      const beforeJob = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id);
      const beforeReservation = database.sqlite
        .query("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken);
      const recovered = mode === "no-result" || mode.startsWith("seal");
      expect(repositories.recoverLocalPublicationRequeues()).toBe(recovered ? 1 : 0);
      expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
      expect(repositories.getEnvironmentRequeue("startup-drained")?.items[0]?.state).toBe(
        mode === "no-result" ? "requeued" : mode.startsWith("seal") ? "excluded" : "checking",
      );
      if (!recovered) {
        expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id)).toEqual(beforeJob);
        expect(
          database.sqlite
            .query("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
            .get(job.claimToken),
        ).toEqual(beforeReservation);
        if (action)
          expect(
            database.sqlite.query("SELECT * FROM review_publication_intents WHERE id=?").get(action.intentId),
          ).toEqual(beforeIntent);
      } else {
        expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id=?").get(job.id)).toEqual({
          state: "QUEUED",
          claim_token: null,
        });
        expect(
          database.sqlite
            .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
            .get(job.claimToken),
        ).toEqual({ state: "RELEASED" });
        if (action) {
          expect(
            database.sqlite.query("SELECT state,outcome_code FROM review_runs WHERE id=?").get(job.claimToken),
          ).toEqual({ state: "CANCELLED", outcome_code: "sealed_result_recovery" });
          expect(
            database.sqlite
              .query("SELECT identity_digest,body FROM review_publication_intents WHERE id=?")
              .get(action.intentId),
          ).toEqual(beforeSeal);
          if (mode === "seal-ci" || mode === "seal-epoch" || mode === "seal-defer-ci" || mode === "seal-shutdown-ci") {
            if (mode === "seal-defer-ci" || mode === "seal-shutdown-ci") {
              const publicationClaim = repositories.claimNextReviewJob();
              if (!publicationClaim?.claimToken) throw new Error("Expected publication recovery claim");
              expect(publicationClaim.publicationOnly).toBeTrue();
              const requeued =
                mode === "seal-defer-ci"
                  ? repositories.deferReviewJob(
                      job.id,
                      publicationClaim.claimToken,
                      {
                        kind: "runtime_failure",
                        code: "github_rate_limited",
                        detail: { phase: "publication" },
                        retry: "defer",
                        phase: "publication",
                      },
                      new Date(0).toISOString(),
                    )
                  : repositories.requeueInterruptedReviewJob(job.id, publicationClaim.claimToken, {
                      reason: "shutdown",
                    });
              expect(requeued).toBeTrue();
              expect(database.sqlite.query("SELECT completion_code FROM review_jobs WHERE id=?").get(job.id)).toEqual({
                completion_code: mode === "seal-defer-ci" ? "github_rate_limited" : null,
              });
            }
            const original = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id);
            if (mode === "seal-epoch")
              database.sqlite
                .query(`INSERT INTO review_requests
                (repository_id,pull_request_number,head_sha,requested_at,source,observed_at,request_epoch,request_authority)
                VALUES (?,7,?,'2026-01-01T00:00:00.000Z','poll','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','assignment')`)
                .run(repository.id, job.headSha);
            else
              recordCurrentCiSnapshot(
                repositories,
                repository.id,
                7,
                job.headSha,
                "PASSED",
                undefined,
                false,
                "f".repeat(64),
              );
            // Admission must not rewrite the recovered owner even when the
            // latest observation changes the evidence used by the next claim.
            repositories.recordCiAndEnqueue(
              repository.id,
              7,
              job.headSha,
              "PASSED",
              undefined,
              identity,
              false,
              false,
              0,
              mode !== "seal-epoch" ? "f".repeat(64) : undefined,
              ciAuthority,
            );
            expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id)).toEqual(original);
            repositories.recordCiAndEnqueue(
              repository.id,
              8,
              "c".repeat(40),
              "PASSED",
              undefined,
              identity,
              false,
              false,
              0,
              undefined,
              ciAuthority,
            );
            database.sqlite
              .query("UPDATE compute_environments SET enabled=1,revision=revision+1 WHERE id='local'")
              .run();
            markLocalReady(repositories);
            const other = repositories.claimNextReviewJob();
            expect(other?.pullRequestNumber).toBe(8);
            expect(other?.publicationOnly).toBeUndefined();
            expect(
              database.sqlite.query("SELECT state,completion_code,claim_token FROM review_jobs WHERE id=?").get(job.id),
            ).toEqual({
              state: "CANCELLED",
              completion_code: "superseded_evidence_epoch",
              claim_token: null,
            });
            expect(
              database.sqlite
                .query("SELECT identity_digest,body FROM review_publication_intents WHERE id=?")
                .get(action.intentId),
            ).toEqual(beforeSeal);
            expect(
              database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs WHERE job_id=?").get(job.id),
            ).toEqual({ count: mode === "seal-defer-ci" || mode === "seal-shutdown-ci" ? 2 : 1 });
            if (mode === "seal-defer-ci" || mode === "seal-shutdown-ci") {
              const successor = repositories.recordCiAndEnqueue(
                repository.id,
                7,
                job.headSha,
                "PASSED",
                undefined,
                identity,
                false,
                false,
                0,
                "f".repeat(64),
                ciAuthority,
              );
              expect(successor?.state).toBe("QUEUED");
              expect(successor?.evidenceEpoch).not.toBe(job.evidenceEpoch);
            }
            return;
          }
          const publicationClaim = repositories.claimNextReviewJob();
          if (!publicationClaim?.claimToken) throw new Error("Expected exact publication recovery claim");
          expect(publicationClaim.publicationOnly).toBeTrue();
          expect(publicationClaim.id).toBe(job.id);
          expect(publicationClaim?.claimToken).not.toBe(job.claimToken);
          expect(
            database.sqlite.query("SELECT phase FROM review_runs WHERE id=?").get(publicationClaim.claimToken),
          ).toEqual({ phase: "publication_recovery" });
          expect(
            database.sqlite
              .query("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
              .get(publicationClaim.claimToken),
          ).toBeNull();
        }
      }
    } finally {
      database.close();
    }
  });
}

test("remote checking atomically prevents dispatch and retires never-dispatched reservations", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    const timestamp = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{}',?,?)`)
      .run(timestamp, timestamp);
    database.sqlite
      .query("UPDATE compute_environment_reservations SET environment_id='remote' WHERE claim_token=?")
      .run(job.claimToken);
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue("undispatched", "remote", 1, [target]);
    expect(
      repositories.computeEnvironments.fenceReservationDispatch(job.claimToken, () => ({
        descriptorDigest: "a".repeat(64),
      })),
    ).toBeNull();
    expect(repositories.settleEnvironmentRequeue("undispatched", target)?.items[0]?.state).toBe("requeued");
    expect(
      repositories.computeEnvironments.fenceReservationDispatch(job.claimToken, () => ({
        descriptorDigest: "a".repeat(64),
      })),
    ).toBeNull();
  } finally {
    database.close();
  }
});

test("committed dispatch wins before confirmation and cannot be inferred never-started", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    const timestamp = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{}',?,?)`)
      .run(timestamp, timestamp);
    database.sqlite
      .query("UPDATE compute_environment_reservations SET environment_id='remote' WHERE claim_token=?")
      .run(job.claimToken);
    expect(
      repositories.computeEnvironments.fenceReservationDispatch(job.claimToken, () => ({
        descriptorDigest: "a".repeat(64),
      })),
    ).not.toBeNull();
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue("dispatch-won", "remote", 1, [target]);
    expect(repositories.settleEnvironmentRequeue("dispatch-won", target)?.items[0]?.state).toBe("checking");
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "DISPATCHING" });
  } finally {
    database.close();
  }
});

test("remote never-dispatched requeue survives restart and competes with dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-requeue-restart-"));
  const path = join(directory, "db.sqlite");
  try {
    const database = new ParangDatabase(path);
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    const timestamp = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{}',?,?)`)
      .run(timestamp, timestamp);
    database.sqlite
      .query("UPDATE compute_environment_reservations SET environment_id='remote' WHERE claim_token=?")
      .run(job.claimToken);
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue("restart", "remote", 1, [target]);
    database.close();
    const reopened = new ParangDatabase(path);
    try {
      const recovered = new Repositories(reopened);
      expect(recovered.getEnvironmentRequeue("restart")?.items[0]?.state).toBe("checking");
      expect(
        recovered.computeEnvironments.fenceReservationDispatch(job.claimToken, () => ({
          descriptorDigest: "a".repeat(64),
        })),
      ).toBeNull();
      expect(recovered.settleEnvironmentRequeue("restart", target)?.items[0]?.state).toBe("requeued");
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const disposition of ["result", "superseded"] as const) {
  test.each([
    "supervisor_drained",
    "not_started",
  ] as const)(`remote requeue ${disposition} waits for exact %s drain then excludes`, (evidence) => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken) throw new Error("expected claim");
      const timestamp = new Date().toISOString();
      database.sqlite
        .query(`INSERT INTO compute_environments
        (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
        VALUES ('remote','Remote','ssh',0,1,0,1,'{}',?,?)`)
        .run(timestamp, timestamp);
      database.sqlite
        .query(`UPDATE compute_environment_reservations SET environment_id='remote',state='RUNNING',
        agent_id='agent',agent_incarnation='inc',descriptor_digest=? WHERE claim_token=?`)
        .run("a".repeat(64), job.claimToken);
      const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
      repositories.beginEnvironmentRequeue("operation", "remote", 1, [target]);
      const owner = {
        claimToken: job.claimToken,
        jobId: job.id,
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "inc",
        descriptorDigest: "a".repeat(64),
      };
      if (disposition === "result") {
        expect(
          repositories.recordEnvironmentRequeueResult({
            ...owner,
            agentId: "replacement",
            resultDigest: "b".repeat(64),
          }),
        ).toBeFalse();
        expect(repositories.recordEnvironmentRequeueResult({ ...owner, resultDigest: "b".repeat(64) })).toBeTrue();
      } else {
        database.sqlite.query("UPDATE review_jobs SET state='CANCELLED',claim_token=NULL WHERE id=?").run(job.id);
      }
      expect(repositories.settleEnvironmentRequeue("operation", target)?.items[0]?.state).toBe("checking");
      const receipt = {
        attemptId: job.claimToken,
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "inc",
        descriptorDigest: "a".repeat(64),
      };
      const proof = {
        ...owner,
        ...receipt,
        evidence,
        noResult: disposition !== "result",
        ...(disposition === "result"
          ? {}
          : { admissionReceipt: { ...receipt, decision: "admitted" as const, closedNoResult: true } }),
      };
      expect(repositories.settleEnvironmentRequeue("operation", target, proof)?.items[0]?.state).toBe("excluded");
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).not.toEqual({
        state: "QUEUED",
      });
      expect(
        database.sqlite
          .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
          .get(job.claimToken),
      ).toEqual({ state: "RELEASED" });
    } finally {
      database.close();
    }
  });
}

for (const ownership of ["validator", "accepted", "sealed", "negative", "orphan"] as const) {
  test(`remote retained-result drain preserves ${ownership} ownership`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken) throw new Error("expected claim");
      const timestamp = new Date().toISOString();
      database.sqlite
        .query(`INSERT INTO compute_environments
        (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
        VALUES ('remote','Remote','ssh',0,1,0,1,'{}',?,?)`)
        .run(timestamp, timestamp);
      database.sqlite
        .query(`UPDATE compute_environment_reservations SET environment_id='remote',state='RUNNING',
        agent_id='agent',agent_incarnation='inc',descriptor_digest=? WHERE claim_token=?`)
        .run("a".repeat(64), job.claimToken);
      const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
      repositories.beginEnvironmentRequeue("retained", "remote", 1, [target]);
      const owner = {
        claimToken: job.claimToken,
        jobId: job.id,
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "inc",
        descriptorDigest: "a".repeat(64),
      };
      expect(repositories.recordEnvironmentRequeueResult({ ...owner, resultDigest: "b".repeat(64) })).toBeTrue();
      if (ownership === "accepted")
        database.sqlite
          .query("UPDATE compute_environment_reservations SET accepted_at=?,result_digest=? WHERE claim_token=?")
          .run(timestamp, "b".repeat(64), job.claimToken);
      if (ownership === "negative") {
        database.sqlite
          .query("UPDATE compute_environment_reservations SET started_at=? WHERE claim_token=?")
          .run(timestamp, job.claimToken);
        expect(
          repositories.recordNegativeComputeResult({
            ...owner,
            resultDigest: "b".repeat(64),
            outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
          }),
        ).toBeTrue();
      }
      if (ownership === "sealed")
        database.sqlite
          .query("UPDATE compute_environment_reservations SET seal_identity_digest=? WHERE claim_token=?")
          .run("c".repeat(64), job.claimToken);
      const proof = { ...owner, attemptId: job.claimToken, evidence: "supervisor_drained" as const, noResult: false };
      expect(
        repositories.settleEnvironmentRequeue("retained", target, proof, {
          recoverWithoutValidator: ownership !== "validator",
        })?.items[0]?.state,
      ).toBe("excluded");
      const expectedState = ownership === "orphan" ? "FAILED" : "RUNNING";
      expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id=?").get(job.id)).toEqual({
        state: expectedState,
        claim_token: ownership === "orphan" ? null : job.claimToken,
      });
      expect(database.sqlite.query("SELECT state FROM review_runs WHERE id=?").get(job.claimToken)).toEqual({
        state: expectedState,
      });
      if (ownership === "negative") {
        expect(repositories.readNegativeComputeResult(job.claimToken)?.resultDigest).toBe("b".repeat(64));
        expect(repositories.readOrphanComputeResult(job.claimToken)).toBeNull();
        expect(
          database.sqlite
            .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
            .get(job.claimToken),
        ).toEqual({ state: "RELEASED" });
        expect(
          repositories.deferReviewJob(job.id, job.claimToken, {
            kind: "runtime_failure",
            code: "review_analysis_failed",
            detail: { code: "review_analysis_failed" },
            retry: "defer",
            phase: "controller",
          }),
        ).toBeTrue();
        expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id=?").get(job.id)).toEqual({
          state: "QUEUED",
          claim_token: null,
        });
      }
    } finally {
      database.close();
    }
  });
}

test("remote retained-result orphan cleanup after controller restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-retained-result-"));
  const path = join(directory, "state.sqlite");
  try {
    const database = new ParangDatabase(path);
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    const timestamp = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{}',?,?)`)
      .run(timestamp, timestamp);
    database.sqlite
      .query(`UPDATE compute_environment_reservations SET environment_id='remote',state='RUNNING',
      agent_id='agent',agent_incarnation='inc',descriptor_digest=? WHERE claim_token=?`)
      .run("a".repeat(64), job.claimToken);
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    const owner = {
      claimToken: job.claimToken,
      jobId: job.id,
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "inc",
      descriptorDigest: "a".repeat(64),
    };
    repositories.beginEnvironmentRequeue("restart-result", "remote", 1, [target]);
    expect(repositories.recordEnvironmentRequeueResult({ ...owner, resultDigest: "b".repeat(64) })).toBeTrue();
    database.close();
    const reopened = new ParangDatabase(path);
    try {
      const recovered = new Repositories(reopened);
      const proof = { ...owner, attemptId: job.claimToken, evidence: "supervisor_drained" as const, noResult: false };
      expect(
        recovered.settleEnvironmentRequeue("restart-result", target, proof, { recoverWithoutValidator: true })?.items[0]
          ?.state,
      ).toBe("excluded");
      expect(recovered.recordOrphanComputeResult({ ...owner, resultDigest: "b".repeat(64) })).toBeTrue();
      expect(recovered.readOrphanComputeResult(job.claimToken)?.resultDigest).toBe("b".repeat(64));
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local registered OPEN attempt prevents pre-registration retirement", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue(
      "registered",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [target],
    );
    expect(repositories.settleEnvironmentRequeue("registered", target)?.items[0]?.state).toBe("checking");
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "RESERVED" });
    expect(
      database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(job.claimToken),
    ).toEqual({ state: "OPEN" });
  } finally {
    database.close();
  }
});

test("local result handoff wins over no-result closure and cannot be requeued", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(repositories.openLocalResultHandoff(job.id, job.claimToken)).toBeTrue();
    expect(repositories.recordLocalResult("wrong", job.claimToken)).toBeFalse();
    expect(repositories.recordLocalResult(job.id, job.claimToken)).toBeTrue();
    expect(repositories.recordLocalResult(job.id, job.claimToken)).toBeTrue();
    expect(repositories.closeLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(repositories.closeLocalResultNoResult(job.id, job.claimToken)).toBeFalse();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue(
      "result-won",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [target],
    );
    const proof = {
      kind: "local_not_started" as const,
      resultObserved: false,
      jobId: job.id,
      claimToken: job.claimToken,
      workspaceRoot: "/tmp/none",
      checkoutName: "none",
    };
    expect(repositories.settleEnvironmentRequeue("result-won", target, proof)?.items[0]).toMatchObject({
      state: "excluded",
      reason: "completed_or_publication_owned",
    });
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({ state: "RUNNING" });
  } finally {
    database.close();
  }
});

test("ordinary local review cannot install an operator unknown-result hold", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(repositories.openLocalResultHandoff(job.id, job.claimToken)).toBeTrue();
    const execution = repositories.beginLocalCommandCustody(job.id, job.claimToken);
    expect(repositories.closeLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
    expect(repositories.closeLocalResultUnknown(job.id, job.claimToken)).toBeFalse();
    expect(database.sqlite.query("SELECT count(*) AS count FROM local_unknown_result_holds_v1").get()).toEqual({
      count: 0,
    });
    expect(repositories.requeueInterruptedReviewJob(job.id, job.claimToken, {})).toBeTrue();
  } finally {
    database.close();
  }
});

test("unknown local result requires closed producer and exact physical drain and fences replay", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.evidenceEpoch) throw new Error("expected exact claim");
    expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(repositories.openLocalResultHandoff(job.id, job.claimToken)).toBeTrue();
    const command = repositories.beginLocalCommandCustody(job.id, job.claimToken);
    const custody = {
      workspaceRoot: "/tmp/unknown",
      checkoutName: "checkout",
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: job.headSha,
      baseSha: job.baseSha,
      markerDigest: "a".repeat(64),
      claimToken: job.claimToken,
      evidenceEpoch: job.evidenceEpoch,
    };
    repositories.controllerWorktrees.reserve(custody);
    const execution = repositories.controllerWorktrees.beginExecution(custody);
    expect(repositories.closeLocalResultUnknown(job.id, job.claimToken)).toBeFalse();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue("unknown", "local", repositories.computeEnvironments.get("local")!.revision, [
      target,
    ]);
    const proof = {
      kind: "local_supervisor_drained" as const,
      resultObserved: false,
      jobId: job.id,
      claimToken: job.claimToken,
      workspaceRoot: custody.workspaceRoot,
      checkoutName: custody.checkoutName,
    };
    expect(repositories.closeLocalResultUnknown(job.id, job.claimToken)).toBeFalse();
    expect(repositories.closeLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(repositories.closeLocalResultUnknown(job.id, job.claimToken)).toBeFalse();
    database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
    expect(repositories.settleEnvironmentRequeue("unknown", target, proof)?.items[0]?.state).toBe("checking");
    expect(repositories.closeLocalResultUnknown(job.id, job.claimToken)).toBeTrue();
    expect(repositories.recordLocalResult(job.id, job.claimToken)).toBeFalse();
    expect(repositories.settleEnvironmentRequeue("unknown", target, proof)?.items[0]?.state).toBe("checking");
    database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
    expect(repositories.settleEnvironmentRequeue("unknown", target, proof)?.items[0]).toMatchObject({
      state: "excluded",
      reason: "result_unknown",
    });
    expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: "FAILED",
      completion_code: "result_unknown",
    });
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "RELEASED" });
    expect(() => database.sqlite.query("UPDATE review_jobs SET state='QUEUED' WHERE id=?").run(job.id)).toThrow();
    expect(() =>
      database.sqlite
        .query(`INSERT INTO review_jobs
      (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,priority,requested_at)
      VALUES ('same-head',?,7,?,?,?,'QUEUED',0,?)`)
        .run(repository.id, job.headSha.toUpperCase(), job.baseSha, job.reviewConfigId, new Date().toISOString()),
    ).toThrow();
    expect(repositories.settleEnvironmentRequeue("unknown", target, proof)?.items[0]?.reason).toBe("result_unknown");
    // Reproduce the historical unsealed placeholder without changing the hold.
    database.sqlite.query("UPDATE review_jobs SET state='CANCELLED',evidence_epoch=NULL WHERE id=?").run(job.id);
    const oldJob = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id);
    const newHead = "c".repeat(40);
    const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, newHead, "PASSED");
    expect(
      repositories.retryOperatorReview(job.id, undefined, newHead, () =>
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          newHead,
          { ...reviewIdentity, requestEpoch: new Date().toISOString() },
          snapshot,
          true,
          100,
          "manual",
        ),
      ),
    ).toBe("requeued");
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id)).toEqual(oldJob);
    expect(
      database.sqlite
        .query(
          "SELECT head_sha,state FROM review_jobs WHERE repository_id=? AND pull_request_number=7 AND lower(head_sha)=lower(?)",
        )
        .get(repository.id, newHead),
    ).toEqual({ head_sha: newHead, state: "QUEUED" });
    expect(
      database.sqlite
        .query("SELECT head_sha FROM local_unknown_result_holds_v1 WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ head_sha: job.headSha });
  } finally {
    database.close();
  }
});

test.each([
  "remote",
  "sealed",
])("operator acknowledgement admits exactly one physically drained unknown-result retry after restart and permits %s lease recovery", async (recovery) => {
  const directory = await mkdtemp(join(tmpdir(), "parang-unknown-ack-"));
  const path = join(directory, "state.sqlite");
  let database = new ParangDatabase(path);
  try {
    let repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.evidenceEpoch) throw new Error("expected exact claim");
    expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(repositories.openLocalResultHandoff(job.id, job.claimToken)).toBeTrue();
    const command = repositories.beginLocalCommandCustody(job.id, job.claimToken);
    const custody = {
      workspaceRoot: "/tmp/unknown-ack",
      checkoutName: "checkout",
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: job.headSha,
      baseSha: job.baseSha,
      markerDigest: "a".repeat(64),
      claimToken: job.claimToken,
      evidenceEpoch: job.evidenceEpoch,
    };
    repositories.controllerWorktrees.reserve(custody);
    const execution = repositories.controllerWorktrees.beginExecution(custody);
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue(
      "unknown-ack",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [target],
    );
    expect(repositories.closeLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
    expect(repositories.closeLocalResultUnknown(job.id, job.claimToken)).toBeTrue();
    database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
    const proof = {
      kind: "local_supervisor_drained" as const,
      resultObserved: false,
      jobId: job.id,
      claimToken: job.claimToken,
      workspaceRoot: custody.workspaceRoot,
      checkoutName: custody.checkoutName,
    };
    expect(repositories.settleEnvironmentRequeue("unknown-ack", target, proof)?.items[0]).toMatchObject({
      state: "excluded",
      reason: "result_unknown",
    });
    expect(
      database.sqlite.query("SELECT state,completion_code,claim_token FROM review_jobs WHERE id=?").get(job.id),
    ).toEqual({ state: "FAILED", completion_code: "result_unknown", claim_token: null });
    expect(
      database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(job.claimToken),
    ).toEqual({ state: "CLOSED_UNKNOWN" });
    database.close();
    database = new ParangDatabase(path);
    repositories = new Repositories(database);
    const hold = database.sqlite
      .query("SELECT * FROM local_unknown_result_holds_v1 WHERE claim_token=?")
      .get(job.claimToken);
    expect(hold).not.toBeNull();
    const claimToken = job.claimToken;
    if (!claimToken) throw new Error("Missing original claim");
    const active = () =>
      database.sqlite.query("SELECT * FROM active_local_unknown_result_holds_v1 WHERE claim_token=?").get(claimToken);
    const acknowledgements = () =>
      database.sqlite
        .query("SELECT * FROM local_unknown_result_acknowledgements_v1 WHERE claim_token=?")
        .all(claimToken);
    const description = createDescriptionObservationV1({ title: "Acknowledged retry", body: "Recovered evidence" });
    const identity = {
      ...reviewIdentity,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const descriptionSnapshot = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: job.headSha,
      baseSha: identity.baseSha,
      observedDescriptionDigest: identity.observedDescriptionDigest,
      projectionDigest: identity.projectionDigest,
      projection: description.projection,
    };
    repositories.insertOrGetReviewDescriptionSnapshot(descriptionSnapshot);
    const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, job.headSha, "PASSED");
    const enqueue = () =>
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        job.headSha,
        { ...identity, requestEpoch: new Date().toISOString() },
        snapshot,
        true,
        100,
        "manual",
      );
    const exact = { headSha: job.headSha, attempt: 1 };
    const assertHeld = () => {
      expect(active()).toEqual(hold);
      expect(acknowledgements()).toEqual([]);
    };
    expect(repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue)).toBe("blocked_stale");
    assertHeld();
    expect(
      repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue, undefined, { ...exact, attempt: 2 }),
    ).toBe("blocked_stale");
    assertHeld();
    expect(
      repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue, undefined, {
        ...exact,
        headSha: "b".repeat(40),
      }),
    ).toBe("blocked_head_changed");
    assertHeld();
    expect(repositories.setRepositoryManaged(repository.id, false, 0).kind).toBe("updated");
    expect(repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue, undefined, exact)).toBe("paused");
    assertHeld();
    expect(repositories.setRepositoryManaged(repository.id, true, 1).kind).toBe("updated");
    expect(
      repositories.retryOperatorReview(
        job.id,
        undefined,
        job.headSha,
        () => {
          expect(enqueue()?.state).toBe("QUEUED");
          return null;
        },
        undefined,
        exact,
      ),
    ).toBe("blocked_stale");
    assertHeld();
    expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: "FAILED",
      completion_code: "result_unknown",
    });
    expect(repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue, undefined, exact)).toBe(
      "requeued",
    );
    expect(active()).toBeNull();
    expect(
      database.sqlite.query("SELECT * FROM local_unknown_result_holds_v1 WHERE claim_token=?").get(job.claimToken),
    ).toEqual(hold);
    expect(acknowledgements()).toHaveLength(1);
    const acknowledgement = acknowledgements()[0];
    expect(acknowledgement).toMatchObject({ claim_token: job.claimToken });
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({ state: "QUEUED" });
    expect(repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue, undefined, exact)).toBe(
      "terminal",
    );
    expect(acknowledgements()).toEqual([acknowledgement]);
    expect(() =>
      database.sqlite
        .query("UPDATE local_unknown_result_holds_v1 SET head_sha=? WHERE claim_token=?")
        .run("b".repeat(40), claimToken),
    ).toThrow();
    expect(() =>
      database.sqlite.query("DELETE FROM local_unknown_result_holds_v1 WHERE claim_token=?").run(claimToken),
    ).toThrow();
    expect(() =>
      database.sqlite
        .query("UPDATE local_unknown_result_acknowledgements_v1 SET acknowledged_at=? WHERE claim_token=?")
        .run("changed", claimToken),
    ).toThrow();
    expect(() =>
      database.sqlite.query("DELETE FROM local_unknown_result_acknowledgements_v1 WHERE claim_token=?").run(claimToken),
    ).toThrow();
    expect(() =>
      database.sqlite
        .query("INSERT OR REPLACE INTO local_unknown_result_acknowledgements_v1 VALUES (?,?)")
        .run(claimToken, "changed"),
    ).toThrow();
    expect(acknowledgements()).toEqual([acknowledgement]);

    database.sqlite.query("UPDATE compute_environments SET enabled=1,revision=revision+1 WHERE id='local'").run();
    markLocalReady(repositories);
    const retry = repositories.claimNextReviewJob();
    if (!retry?.claimToken || !retry.evidenceEpoch) throw new Error("expected acknowledged retry claim");
    expect(retry.id).toBe(job.id);
    if (recovery === "sealed") {
      const publication: PublicationIntentV2Identity = {
        ...identity,
        channel: "review",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: retry.headSha,
        verdict: "APPROVED",
        evidenceEpoch: retry.evidenceEpoch,
        ...(retry.ciFingerprint === undefined ? {} : { ciFingerprint: retry.ciFingerprint }),
        ...(retry.requestEpoch === undefined ? {} : { requestEpoch: retry.requestEpoch }),
        descriptionSnapshotKey: makeDescriptionSnapshotKey(descriptionSnapshot),
      };
      const body = `Acknowledged result\n${publicationMarkerV2(publication)}`;
      const action = repositories.materializePublicationIntentV2({
        ...publication,
        ...publisherIdentity,
        body,
        nativeAuthority: {
          jobId: retry.id,
          jobClaimToken: retry.claimToken,
          sourceSnapshotDigest: "2".repeat(64),
          acceptedSynthesisDigest: "3".repeat(64),
          bodyDigest: publicationBodyDigestV2(body),
        },
      });
      expect(
        repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
          jobId: retry.id,
          jobEpoch: retry.evidenceEpoch,
          jobClaimToken: retry.claimToken,
        }),
      ).not.toBeNull();
    } else {
      const timestamp = new Date().toISOString();
      database.sqlite
        .query(`INSERT INTO compute_environments
        (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
        VALUES ('remote','Remote','ssh',0,1,0,1,'{"host":"review-worker"}',?,?)`)
        .run(timestamp, timestamp);
      database.sqlite
        .query(`UPDATE compute_environment_reservations SET environment_id='remote',state='RUNNING',
        agent_id='agent',agent_incarnation='inc',descriptor_digest=? WHERE claim_token=?`)
        .run("a".repeat(64), retry.claimToken);
    }
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
      .run(new Date(0).toISOString(), retry.id);
    expect(repositories.reconcileExpiredLeases()).toMatchObject({ recoveredReviewJobs: 1 });
    expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(retry.id)).toEqual({
      state: "QUEUED",
      completion_code: recovery === "sealed" ? "sealed_result_recovery" : "compute_environment_fault",
    });
    if (recovery === "sealed") {
      const publicationClaim = repositories.claimNextReviewJob();
      expect(publicationClaim?.id).toBe(retry.id);
      expect(publicationClaim?.publicationOnly).toBeTrue();
    } else {
      expect(
        database.sqlite
          .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
          .get(retry.claimToken),
      ).toEqual({ state: "UNRESOLVED" });
    }
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("remote terminal unknown requires exact acknowledgement after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-remote-unknown-ack-"));
  const path = join(directory, "state.sqlite");
  let database = new ParangDatabase(path);
  try {
    let repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected exact claim");
    const timestamp = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{}',?,?)`)
      .run(timestamp, timestamp);
    database.sqlite
      .query(`UPDATE compute_environment_reservations SET environment_id='remote',state='RUNNING',
      agent_id='agent',agent_incarnation='inc',descriptor_digest=? WHERE claim_token=?`)
      .run("a".repeat(64), job.claimToken);
    const claimToken = job.claimToken;
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue("remote-unknown-ack", "remote", 1, [target]);
    const proof = {
      claimToken: job.claimToken,
      attemptId: job.claimToken,
      jobId: job.id,
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "inc",
      descriptorDigest: "a".repeat(64),
      evidence: "supervisor_drained" as const,
      noResult: true,
    };
    expect(() =>
      database.sqlite
        .query("INSERT INTO remote_unknown_result_receipts_v1 VALUES (?,?,?,?,?)")
        .run(claimToken, "remote", "agent", "inc", "a".repeat(64)),
    ).toThrow();
    expect(repositories.settleEnvironmentRequeue("remote-unknown-ack", target, proof)?.items[0]?.state).toBe(
      "checking",
    );
    expect(
      repositories.settleEnvironmentRequeue("remote-unknown-ack", target, {
        ...proof,
        agentIncarnation: "wrong",
        terminalUnknown: true,
      })?.items[0]?.state,
    ).toBe("checking");
    expect(
      repositories.settleEnvironmentRequeue("remote-unknown-ack", target, {
        ...proof,
        terminalUnknown: true,
      })?.items[0],
    ).toMatchObject({ state: "excluded", reason: "result_unknown" });
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "RELEASED" });
    expect(() =>
      database.sqlite
        .query("UPDATE remote_unknown_result_receipts_v1 SET agent_id='other' WHERE claim_token=?")
        .run(claimToken),
    ).toThrow();
    expect(() =>
      database.sqlite.query("DELETE FROM remote_unknown_result_receipts_v1 WHERE claim_token=?").run(claimToken),
    ).toThrow();
    database.close();
    database = new ParangDatabase(path);
    repositories = new Repositories(database);
    const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, job.headSha, "PASSED");
    const enqueue = () =>
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        job.headSha,
        { ...reviewIdentity, requestEpoch: new Date().toISOString() },
        snapshot,
        true,
        100,
        "manual",
      );
    expect(repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue)).toBe("blocked_stale");
    expect(
      repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue, undefined, {
        headSha: job.headSha,
        attempt: 2,
      }),
    ).toBe("blocked_stale");
    const exact = { headSha: job.headSha, attempt: 1 };
    expect(repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue, undefined, exact)).toBe(
      "requeued",
    );
    expect(repositories.retryOperatorReview(job.id, undefined, job.headSha, enqueue, undefined, exact)).toBe(
      "terminal",
    );
    expect(database.sqlite.query("SELECT claim_token FROM local_unknown_result_acknowledgements_v1").all()).toEqual([
      { claim_token: job.claimToken },
    ]);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const successorKind of [
  "new head",
  "changed base",
  "policy rotation",
  "request withdrawn",
  "head A to B to A",
  "closed stale request",
  "failed claim",
  "dashboard stop",
  "chat stop",
] as const)
  test(`remote terminal unknown preserves ${successorKind}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({
        ...repository,
        enabled: true,
        githubHost: "github.com",
        requirePassedCi: successorKind === "policy rotation",
      });
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(reviewIdentity, ciProof.passed),
      );
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken) throw new Error("expected original claim");
      const timestamp = new Date().toISOString();
      database.sqlite
        .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{"host":"review-worker"}',?,?)`)
        .run(timestamp, timestamp);
      database.sqlite
        .query(`UPDATE compute_environment_reservations SET environment_id='remote',state='RUNNING',
      agent_id='agent',agent_incarnation='inc',descriptor_digest=? WHERE claim_token=?`)
        .run("a".repeat(64), job.claimToken);
      const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
      repositories.beginEnvironmentRequeue("remote-successor", "remote", 1, [target]);
      const head = successorKind === "new head" ? "c".repeat(40) : job.headSha;
      const identity =
        successorKind === "changed base" ? { ...reviewIdentity, baseSha: "c".repeat(40) } : reviewIdentity;
      const stopped = successorKind === "dashboard stop" || successorKind === "chat stop";
      if (stopped) {
        const result =
          successorKind === "dashboard stop"
            ? repositories.cancelDashboardExecution(job.id, "cancelled_by_dashboard", 1)
            : repositories.cancelDashboardJob(job.id, "cancelled_by_chat");
        expect(result.outcome).toBe("cancelled");
      }
      let successor: { id: string } | null;
      if (successorKind === "request withdrawn") {
        expect(repositories.recordCiAndEnqueue(repository.id, 7, head, "CANCELLED", undefined, identity)).toBeNull();
        successor = null;
      } else if (successorKind === "head A to B to A") {
        successor = repositories.recordCiAndEnqueue(repository.id, 7, "c".repeat(40), "PASSED", undefined, identity);
        expect(successor).not.toBeNull();
        repositories.upsertReviewRequest({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: head,
          source: "poll",
          requestAuthority: "assignment",
        });
        expect(repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, identity)).toBeNull();
        successor = null;
      } else if (successorKind === "closed stale request") {
        const detail = { phase: "controller", code: "pull_request_closed" };
        repositories.cancelReviewJob(job.id, job.claimToken, "pull_request_closed", detail, {
          kind: "stale_request",
          code: "pull_request_closed",
          detail,
          retry: "none",
          phase: "controller",
        });
        successor = null;
      } else if (successorKind === "failed claim") {
        repositories.failReviewJob(job.id, job.claimToken, "review_session_stale");
        successor = null;
      } else if (successorKind === "policy rotation") {
        const current = repositories.getRepository(repository.id)!;
        const input = { ...current, ciSource: "graphql_status_check_rollup" as const };
        const nextReviewConfigId = policyReviewConfigId(input, "github.com");
        expect(nextReviewConfigId).not.toBe(current.reviewConfigId);
        expect(
          repositories.applyRepositoryPolicy(repository.id, () => ({
            input,
            nextReviewConfigId,
            webhookIntent: undefined,
          })),
        ).toEqual({ reviewsRequeued: true });
        successor = database.sqlite
          .query<{ id: string }, [string, string]>(
            "SELECT id FROM review_jobs WHERE repository_id=? AND review_config_id=? AND state='QUEUED'",
          )
          .get(repository.id, nextReviewConfigId);
      } else {
        successor = stopped
          ? null
          : repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, identity);
      }
      if (
        !stopped &&
        !["request withdrawn", "head A to B to A", "closed stale request", "failed claim"].includes(successorKind) &&
        (!successor || successor.id === job.id)
      )
        throw new Error("expected distinct successor");
      const oldJob = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id);
      const oldRun = database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(job.claimToken);
      const queued = successor && database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id);
      const reservation = database.sqlite
        .query("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken);
      const reason = stopped
        ? successorKind === "dashboard stop"
          ? "cancelled_by_dashboard"
          : "cancelled_by_chat"
        : successorKind === "policy rotation"
          ? "superseded_evidence_epoch"
          : successorKind === "request withdrawn"
            ? "request_not_active"
            : successorKind === "closed stale request"
              ? "pull_request_closed"
              : successorKind === "failed claim"
                ? "review_session_stale"
                : "head_changed";
      const state = successorKind === "failed claim" ? "FAILED" : "CANCELLED";
      expect(oldJob).toMatchObject({ state, completion_code: reason });
      expect(oldRun).toMatchObject({ state, outcome_code: reason });
      if (successorKind === "closed stale request") expect(oldRun).toMatchObject({ outcome_kind: "stale_request" });
      const proof = {
        claimToken: job.claimToken,
        attemptId: job.claimToken,
        jobId: job.id,
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "inc",
        descriptorDigest: "a".repeat(64),
        evidence: "supervisor_drained" as const,
        noResult: true,
        terminalUnknown: true,
      };
      expect(
        repositories.settleEnvironmentRequeue("remote-successor", target, { ...proof, agentId: "other" })?.items[0]
          ?.state,
      ).toBe("checking");
      expect(
        repositories.settleEnvironmentRequeue("remote-successor", target, {
          ...proof,
          descriptorDigest: "b".repeat(64),
        })?.items[0]?.state,
      ).toBe("checking");
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id)).toEqual(oldJob);
      expect(database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(job.claimToken)).toEqual(oldRun);
      expect(
        database.sqlite.query("SELECT * FROM compute_environment_reservations WHERE claim_token=?").get(job.claimToken),
      ).toEqual(reservation);
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(repositories.settleEnvironmentRequeue("remote-successor", target, proof)?.items[0]).toMatchObject({
        state: "excluded",
        reason: "result_unknown",
      });
      expect(
        database.sqlite
          .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
          .get(job.claimToken),
      ).toEqual({ state: "RELEASED" });
      expect(
        database.sqlite
          .query("SELECT head_sha FROM active_local_unknown_result_holds_v1 WHERE claim_token=?")
          .get(job.claimToken),
      ).toEqual({ head_sha: job.headSha });
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id)).toEqual(oldJob);
      expect(database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(job.claimToken)).toEqual(oldRun);
      if (!successor) {
        expect(
          stopped ||
            ["request withdrawn", "head A to B to A", "closed stale request", "failed claim"].includes(successorKind),
        ).toBeTrue();
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(job.id)).toEqual([
          { attempt: 1 },
        ]);
        if (stopped || successorKind === "request withdrawn" || successorKind === "head A to B to A") {
          const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, head, "PASSED");
          const enqueue = () =>
            repositories.enqueueReviewForPassedHead(
              repository.id,
              7,
              head,
              { ...identity, requestEpoch: new Date().toISOString() },
              snapshot,
              true,
              0,
              "manual",
            );
          expect(enqueue()).toBeNull();
          const disposition = repositories.operatorRetryDisposition(job.id, undefined, head, false, {
            headSha: head,
            attempt: 1,
          });
          const stopToken = disposition.outcome === "retryable" ? disposition.stopToken : undefined;
          const exact = { headSha: head, attempt: 1 };
          expect(repositories.retryOperatorReview(job.id, stopToken, head, enqueue)).not.toBe("requeued");
          expect(repositories.retryOperatorReview(job.id, stopToken, head, enqueue, undefined, exact)).toBe(
            "blocked_stale",
          );
          expect(repositories.retryOperatorReview(job.id, stopToken, head, enqueue, undefined, exact, identity)).toBe(
            "requeued",
          );
          expect(
            repositories.retryOperatorReview(job.id, stopToken, head, enqueue, undefined, exact, identity),
          ).not.toBe("requeued");
          expect(database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(job.claimToken)).toEqual(oldRun);
          expect(
            database.sqlite.query("SELECT claim_token FROM local_unknown_result_acknowledgements_v1").all(),
          ).toEqual([{ claim_token: job.claimToken }]);
          expect(repositories.claimNextReviewJob()?.id).toBe(job.id);
          expect(repositories.claimNextReviewJob()).toBeNull();
          expect(
            database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=? ORDER BY attempt").all(job.id),
          ).toEqual([{ attempt: 1 }, { attempt: 2 }]);
        }
        return;
      }
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id)).toEqual(queued);
      if (successorKind === "changed base" || successorKind === "policy rotation") {
        expect(repositories.claimNextReviewJob()).toBeNull();
        const reviewConfigId = repositories.getRepository(repository.id)?.reviewConfigId;
        if (!reviewConfigId) throw new Error("expected a current review policy");
        const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, head, "PASSED");
        const enqueue = () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            head,
            {
              ...identity,
              reviewConfigId,
              requestEpoch: new Date().toISOString(),
            },
            snapshot,
            true,
            100,
            "manual",
          );
        expect(repositories.retryOperatorReview(job.id, undefined, head, enqueue)).toBe("terminal");
        expect(
          repositories.retryOperatorReview(job.id, undefined, head, enqueue, undefined, { headSha: head, attempt: 1 }),
        ).toBe("requeued");
      }
      expect(repositories.claimNextReviewJob()?.id).toBe(successor.id);
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(job.id)).toEqual([
        { attempt: 1 },
      ]);
      expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(successor.id)).toEqual([
        { attempt: 1 },
      ]);
    } finally {
      database.close();
    }
  });

test("description edit refuses a historical checking identity without disturbing newer queued work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    const head = "a".repeat(40);
    repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
    const original = repositories.claimNextReviewJob();
    if (!original?.claimToken) throw new Error("expected original claim");
    expect(
      repositories.computeEnvironments.transitionReservation(original.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const revision = repositories.computeEnvironments.get("local")!.revision;
    const target = { jobId: original.id, attempt: 1, pullRequestNumber: 7 };
    const operation = repositories.beginEnvironmentRequeue("historical-description", "local", revision, [target]);
    expect(operation.items[0]?.state).toBe("checking");
    const successor = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, {
      ...reviewIdentity,
      baseSha: "c".repeat(40),
    });
    if (!successor || successor.id === original.id) throw new Error("expected changed-base successor");
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
      state: "CANCELLED",
    });
    expect(successor.state).toBe("QUEUED");
    expect(successor.requestAuthority).toBe("assignment");
    const epoch = "2026-12-03T00:00:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      source: "poll",
      requestAuthority: "assignment",
      requestEpoch: epoch,
    });
    const description = createDescriptionObservationV1({ title: "Changed description", body: "Historical base" });
    const before = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id);
    const snapshotCount = database.sqlite
      .query<{ count: number }, []>("SELECT count(*) AS count FROM ci_snapshots")
      .get()!.count;
    expect(
      repositories.reconcileAutomaticDescriptionEdit({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: head,
        baseSha: reviewIdentity.baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        requestAuthority: "assignment",
        requestEpoch: epoch,
        status: "PASSED",
        sourceUrl: "https://example.com/historical-ci",
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        projection: description.projection,
      }),
    ).toEqual({ outcome: "not_admitted" });
    expect(database.sqlite.query("SELECT count(*) AS count FROM ci_snapshots").get()).toEqual({
      count: snapshotCount + 1,
    });
    expect(
      database.sqlite.query("SELECT head_sha,source_url FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get(),
    ).toEqual({
      head_sha: head,
      source_url: "https://example.com/historical-ci",
    });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id)).toEqual(before);
    expect(repositories.getEnvironmentRequeue("historical-description")).toEqual(operation);
    expect(repositories.beginEnvironmentRequeue("historical-description", "local", revision, [target])).toEqual(
      operation,
    );
  } finally {
    database.close();
  }
});

test("unknown-result hold skips an already queued same-head changed-base job without starving another PR", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 2);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    const head = "a".repeat(40);
    const original = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!original || !job?.claimToken || !job.evidenceEpoch) throw new Error("expected original claim");
    expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(repositories.openLocalResultHandoff(job.id, job.claimToken)).toBeTrue();
    const command = repositories.beginLocalCommandCustody(job.id, job.claimToken);
    const custody = {
      workspaceRoot: "/tmp/hold-race",
      checkoutName: "checkout",
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha: job.baseSha,
      markerDigest: "a".repeat(64),
      claimToken: job.claimToken,
      evidenceEpoch: job.evidenceEpoch,
    };
    repositories.controllerWorktrees.reserve(custody);
    const execution = repositories.controllerWorktrees.beginExecution(custody);
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue(
      "hold-race",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [target],
    );
    const successor = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      head,
      "PASSED",
      undefined,
      { ...reviewIdentity, baseSha: "c".repeat(40) },
      false,
      false,
      100,
    );
    const other = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      "d".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    if (!successor || !other) throw new Error("expected queued successor and unrelated PR");
    expect(successor.id).not.toBe(job.id);
    expect(repositories.closeLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
    database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
    expect(repositories.closeLocalResultUnknown(job.id, job.claimToken)).toBeTrue();
    const proof = {
      kind: "local_supervisor_drained" as const,
      resultObserved: false,
      jobId: job.id,
      claimToken: job.claimToken,
      workspaceRoot: custody.workspaceRoot,
      checkoutName: custody.checkoutName,
    };
    expect(repositories.settleEnvironmentRequeue("hold-race", target, proof)?.items[0]?.reason).toBe("result_unknown");
    expect(repositories.setReviewPriority(successor.id, 42)).toBe("updated");
    expect(database.sqlite.query("SELECT state,priority FROM review_jobs WHERE id=?").get(successor.id)).toEqual({
      state: "QUEUED",
      priority: 42,
    });
    const epoch = "2026-12-03T00:00:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      source: "poll",
      requestAuthority: "assignment",
      requestEpoch: epoch,
    });
    const description = createDescriptionObservationV1({ title: "Updated description", body: "Changed content" });
    const before = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id);
    expect(
      repositories.reconcileAutomaticDescriptionEdit({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: head,
        baseSha: successor.baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        requestAuthority: "assignment",
        requestEpoch: epoch,
        status: "PASSED",
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        projection: description.projection,
      }),
    ).toEqual({ outcome: "not_admitted" });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id)).toEqual(before);
    expect(
      database.sqlite
        .query(
          "SELECT count(*) AS count FROM review_description_snapshots WHERE repository_id=? AND observed_description_digest=?",
        )
        .get(repository.id, description.observedDescriptionDigest),
    ).toEqual({ count: 1 });
    expect(() => database.sqlite.query("UPDATE review_jobs SET state='QUEUED' WHERE id=?").run(successor.id)).toThrow();
    expect(
      repositories.enqueueReviewForPassedHead(repository.id, 7, head, { ...reviewIdentity, baseSha: "e".repeat(40) }),
    ).toBeNull();
    expect(
      repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, {
        ...reviewIdentity,
        baseSha: "e".repeat(40),
      }),
    ).toBeNull();
    const local = repositories.computeEnvironments.get("local")!;
    repositories.computeEnvironments.update("local", local.revision, { enabled: true });
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()?.id).toBe(other.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(successor.id)).toEqual({
      state: "QUEUED",
    });
    const claimToken = job.claimToken;
    const oldJob = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id);
    const oldRun = database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(claimToken);
    const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, head, "PASSED");
    const enqueue = () =>
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        head,
        { ...reviewIdentity, baseSha: successor.baseSha, requestEpoch: new Date().toISOString() },
        snapshot,
        true,
        100,
        "manual",
      );
    const exact = { headSha: head, attempt: 1 };
    const acknowledgements = () =>
      database.sqlite
        .query("SELECT * FROM local_unknown_result_acknowledgements_v1 WHERE claim_token=?")
        .all(claimToken);
    const queuedBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id);
    expect(repositories.retryOperatorReview(job.id, undefined, head, enqueue)).toBe("terminal");
    expect(
      repositories.retryOperatorReview(job.id, undefined, head, enqueue, undefined, { ...exact, attempt: 2 }),
    ).toBe("blocked_stale");
    expect(repositories.retryOperatorReview(job.id, undefined, "f".repeat(40), enqueue, undefined, exact)).toBe(
      "blocked_head_changed",
    );
    expect(
      repositories.retryOperatorReview(
        job.id,
        undefined,
        head,
        () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            head,
            { ...reviewIdentity, requestEpoch: new Date().toISOString() },
            snapshot,
            true,
            100,
            "manual",
          ),
        undefined,
        exact,
        { ...reviewIdentity, baseSha: successor.baseSha },
      ),
    ).toBe("blocked_stale");
    expect(
      repositories.retryOperatorReview(
        job.id,
        undefined,
        head,
        () => {
          enqueue();
          return null;
        },
        undefined,
        exact,
      ),
    ).toBe("blocked_stale");
    expect(acknowledgements()).toEqual([]);
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id)).toEqual(queuedBefore);
    expect(
      repositories.retryOperatorReview(job.id, undefined, head, enqueue, undefined, exact, {
        ...reviewIdentity,
        baseSha: successor.baseSha,
      }),
    ).toBe("requeued");
    expect(acknowledgements()).toHaveLength(1);
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id)).toEqual(oldJob);
    expect(database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(job.claimToken)).toEqual(oldRun);
  } finally {
    database.close();
  }
});

for (const mode of ["unknown result", "pre-worktree recovery"] as const)
  test(`${mode} settles a reused current owner despite a later historical job`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      const firstEpoch = "2026-01-01T00:00:00.000Z";
      const secondEpoch = "2026-01-02T00:00:00.000Z";
      const headA = "a".repeat(40),
        headB = "c".repeat(40);
      const admit = (head: string, epoch: string) =>
        repositories.recordCiAndEnqueue(
          repository.id,
          7,
          head,
          "PASSED",
          undefined,
          { ...reviewIdentity, requestEpoch: epoch },
          false,
          false,
          0,
          undefined,
          undefined,
          "manual",
        );
      const first = admit(headA, firstEpoch);
      const runA = repositories.claimNextReviewJob();
      if (!first || !runA?.claimToken) throw new Error("expected initial A");
      repositories.failReviewJob(runA.id, runA.claimToken, "fixture_failure");
      const second = admit(headB, firstEpoch);
      const runB = repositories.claimNextReviewJob();
      if (!second || !runB?.claimToken) throw new Error("expected B");
      repositories.failReviewJob(runB.id, runB.claimToken, "fixture_failure");
      const oldB = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(runB.id);
      const reused = admit(headA, secondEpoch);
      const current = repositories.claimNextReviewJob();
      if (!reused || !current?.claimToken || !current.evidenceEpoch) throw new Error("expected reused A");
      expect(reused.id).toBe(first.id);
      expect(current.id).toBe(first.id);
      expect(
        database.sqlite.query<{ rowid: number }, [string]>("SELECT rowid FROM review_jobs WHERE id=?").get(runB.id)!
          .rowid,
      ).toBeGreaterThan(
        database.sqlite.query<{ rowid: number }, [string]>("SELECT rowid FROM review_jobs WHERE id=?").get(current.id)!
          .rowid,
      );
      expect(repositories.registerLocalCommandCustody(current.id, current.claimToken)).toBeTrue();
      expect(repositories.openLocalResultHandoff(current.id, current.claimToken)).toBeTrue();
      const command = repositories.beginLocalCommandCustody(current.id, current.claimToken);
      if (mode === "pre-worktree recovery") {
        expect(
          repositories.computeEnvironments.transitionReservation(current.claimToken, "RESERVED", "DISPATCHING", {
            descriptorDigest: "a".repeat(64),
          }),
        ).toBeTrue();
        database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
        database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
        const target = { jobId: current.id, attempt: 2, pullRequestNumber: 7 };
        repositories.beginEnvironmentRequeue(
          "reused-startup",
          "local",
          repositories.computeEnvironments.get("local")!.revision,
          [target],
        );
        expect(repositories.recoverLocalPublicationRequeues()).toBe(1);
        expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
        expect(repositories.getEnvironmentRequeue("reused-startup")?.items[0]?.state).toBe("requeued");
        expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id=?").get(current.id)).toEqual({
          state: "QUEUED",
          claim_token: null,
        });
        expect(database.sqlite.query("SELECT state FROM review_runs WHERE id=?").get(current.claimToken)).toEqual({
          state: "CANCELLED",
        });
        expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(runB.id)).toEqual(oldB);
        return;
      }
      const custody = {
        workspaceRoot: "/tmp/reused-owner",
        checkoutName: "checkout",
        jobId: current.id,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: current.headSha,
        baseSha: current.baseSha,
        markerDigest: "a".repeat(64),
        claimToken: current.claimToken,
        evidenceEpoch: current.evidenceEpoch,
      };
      repositories.controllerWorktrees.reserve(custody);
      const execution = repositories.controllerWorktrees.beginExecution(custody);
      database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      const attempt = database.sqlite
        .query<{ attempt: number }, [string]>("SELECT attempt FROM review_runs WHERE id=?")
        .get(current.claimToken)!.attempt;
      const target = { jobId: current.id, attempt, pullRequestNumber: 7 };
      repositories.beginEnvironmentRequeue("reused", "local", repositories.computeEnvironments.get("local")!.revision, [
        target,
      ]);
      expect(repositories.closeLocalCommandCustody(current.id, current.claimToken)).toBeTrue();
      database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
      database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
      expect(repositories.closeLocalResultUnknown(current.id, current.claimToken)).toBeTrue();
      const proof = {
        kind: "local_supervisor_drained" as const,
        resultObserved: false,
        jobId: current.id,
        claimToken: current.claimToken,
        workspaceRoot: custody.workspaceRoot,
        checkoutName: custody.checkoutName,
      };
      expect(repositories.settleEnvironmentRequeue("reused", target, proof)?.items[0]?.reason).toBe("result_unknown");
      expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(current.id)).toEqual(
        {
          state: "FAILED",
          completion_code: "result_unknown",
        },
      );
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(runB.id)).toEqual(oldB);
      const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, headA, "PASSED");
      const enqueue = () =>
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          headA,
          { ...reviewIdentity, requestEpoch: new Date().toISOString() },
          snapshot,
          true,
          100,
          "manual",
        );
      expect(
        repositories.operatorRetryDisposition(current.id, undefined, headA, false, { headSha: headA, attempt }).outcome,
      ).toBe("retryable");
      expect(
        repositories.retryOperatorReview(current.id, undefined, headA, enqueue, undefined, { headSha: headA, attempt }),
      ).toBe("requeued");
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(runB.id)).toEqual(oldB);
      expect(
        database.sqlite
          .query("SELECT claim_token FROM local_unknown_result_acknowledgements_v1 WHERE claim_token=?")
          .get(current.claimToken),
      ).toEqual({ claim_token: current.claimToken });
    } finally {
      database.close();
    }
  });

for (const bOutcome of ["cancelled", "completed", "same-head newer"] as const)
  test(`unknown A can be acknowledged after B ${bOutcome} only without newer A execution`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      const headA = "a".repeat(40);
      const headB = "c".repeat(40);
      const admitted = repositories.recordCiAndEnqueue(repository.id, 7, headA, "PASSED", undefined, reviewIdentity);
      const a = repositories.claimNextReviewJob();
      if (!admitted || !a?.claimToken || !a.evidenceEpoch) throw new Error("expected A claim");
      const token = a.claimToken;
      expect(repositories.registerLocalCommandCustody(a.id, token)).toBeTrue();
      expect(repositories.openLocalResultHandoff(a.id, token)).toBeTrue();
      const command = repositories.beginLocalCommandCustody(a.id, token);
      const custody = {
        workspaceRoot: "/tmp/unknown-return-a",
        checkoutName: "checkout",
        jobId: a.id,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: headA,
        baseSha: a.baseSha,
        markerDigest: "a".repeat(64),
        claimToken: token,
        evidenceEpoch: a.evidenceEpoch,
      };
      repositories.controllerWorktrees.reserve(custody);
      const execution = repositories.controllerWorktrees.beginExecution(custody);
      database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      const target = { jobId: a.id, attempt: 1, pullRequestNumber: 7 };
      repositories.beginEnvironmentRequeue(
        "unknown-return-a",
        "local",
        repositories.computeEnvironments.get("local")!.revision,
        [target],
      );
      expect(repositories.closeLocalCommandCustody(a.id, token)).toBeTrue();
      database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
      database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
      expect(repositories.closeLocalResultUnknown(a.id, token)).toBeTrue();
      expect(
        repositories.settleEnvironmentRequeue("unknown-return-a", target, {
          kind: "local_supervisor_drained",
          resultObserved: false,
          jobId: a.id,
          claimToken: token,
          workspaceRoot: custody.workspaceRoot,
          checkoutName: custody.checkoutName,
        })?.items[0]?.reason,
      ).toBe("result_unknown");
      const local = repositories.computeEnvironments.get("local")!;
      repositories.computeEnvironments.update("local", local.revision, { enabled: true });
      markLocalReady(repositories);
      expect(
        repositories.recordCiAndEnqueue(repository.id, 7, headB, "PASSED", undefined, reviewIdentity),
      ).not.toBeNull();
      const b = repositories.claimNextReviewJob();
      if (!b?.claimToken) throw new Error("expected B claim");
      const exact = { headSha: headA, attempt: 1 };
      expect(repositories.retryOperatorReview(a.id, undefined, headB, () => null, undefined, exact)).toBe(
        "blocked_head_changed",
      );
      expect(repositories.retryOperatorReview(a.id, undefined, headA, () => null, undefined, exact)).toBe(
        "blocked_stale",
      );
      if (bOutcome === "completed") {
        repositories.completeReviewJob(b.id, b.claimToken, "APPROVED", { reason: "completed B" });
      } else {
        repositories.cancelReviewJob(b.id, b.claimToken, "fixture_cancelled");
      }
      expect(repositories.retryOperatorReview(a.id, undefined, headB, () => null, undefined, exact)).toBe(
        "blocked_head_changed",
      );
      expect(
        database.sqlite.query("SELECT count(*) AS count FROM local_unknown_result_acknowledgements_v1").get(),
      ).toEqual({ count: 0 });
      const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, headA, "PASSED");
      const enqueue = () =>
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          headA,
          { ...reviewIdentity, requestEpoch: new Date().toISOString() },
          snapshot,
          true,
          100,
          "manual",
        );
      expect(repositories.retryOperatorReview(a.id, undefined, headA, enqueue)).not.toBe("requeued");
      if (bOutcome === "same-head newer") {
        database.sqlite
          .query(`INSERT INTO review_runs (id, job_id, attempt, state, started_at)
          VALUES ('newer-a', ?, 2, 'CANCELLED', ?)`)
          .run(a.id, new Date().toISOString());
        expect(repositories.retryOperatorReview(a.id, undefined, headA, enqueue, undefined, exact)).toBe(
          "blocked_stale",
        );
        expect(
          database.sqlite.query("SELECT count(*) AS count FROM local_unknown_result_acknowledgements_v1").get(),
        ).toEqual({ count: 0 });
        return;
      }
      expect(repositories.retryOperatorReview(a.id, undefined, headA, enqueue, undefined, exact)).toBe("requeued");
      expect(repositories.retryOperatorReview(a.id, undefined, headA, enqueue, undefined, exact)).not.toBe("requeued");
      expect(database.sqlite.query("SELECT claim_token FROM local_unknown_result_acknowledgements_v1").all()).toEqual([
        { claim_token: token },
      ]);
      const retried = repositories.claimNextReviewJob();
      expect(retried?.headSha).toBe(headA);
      expect(retried?.claimToken).toBeTruthy();
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT count(*) AS count FROM review_runs WHERE job_id=?").get(a.id)).toEqual({
        count: 2,
      });
    } finally {
      database.close();
    }
  });

test("acknowledging a distinct-head hold preserves the other hold", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    const settle = (head: string, operation: string) => {
      const admitted = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
      const job = repositories.claimNextReviewJob();
      if (!admitted || !job?.claimToken || !job.evidenceEpoch) throw new Error("expected local claim");
      const token = job.claimToken;
      expect(repositories.registerLocalCommandCustody(job.id, token)).toBeTrue();
      expect(repositories.openLocalResultHandoff(job.id, token)).toBeTrue();
      const command = repositories.beginLocalCommandCustody(job.id, token);
      const custody = {
        workspaceRoot: `/tmp/${operation}`,
        checkoutName: "checkout",
        jobId: job.id,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: head,
        baseSha: job.baseSha,
        markerDigest: "a".repeat(64),
        claimToken: token,
        evidenceEpoch: job.evidenceEpoch,
      };
      repositories.controllerWorktrees.reserve(custody);
      const execution = repositories.controllerWorktrees.beginExecution(custody);
      database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
      repositories.beginEnvironmentRequeue(
        operation,
        "local",
        repositories.computeEnvironments.get("local")!.revision,
        [target],
      );
      expect(repositories.closeLocalCommandCustody(job.id, token)).toBeTrue();
      database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
      database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
      expect(repositories.closeLocalResultUnknown(job.id, token)).toBeTrue();
      expect(
        repositories.settleEnvironmentRequeue(operation, target, {
          kind: "local_supervisor_drained",
          resultObserved: false,
          jobId: job.id,
          claimToken: token,
          workspaceRoot: custody.workspaceRoot,
          checkoutName: custody.checkoutName,
        })?.items[0]?.reason,
      ).toBe("result_unknown");
      const local = repositories.computeEnvironments.get("local")!;
      repositories.computeEnvironments.update("local", local.revision, { enabled: true });
      markLocalReady(repositories);
      return { job, token };
    };
    const headA = "a".repeat(40),
      headB = "c".repeat(40);
    const a = settle(headA, "hold-old-a");
    const b = settle(headB, "hold-current-b");
    const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 7, headB, "PASSED");
    const enqueue = () =>
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        headB,
        { ...reviewIdentity, requestEpoch: new Date().toISOString() },
        snapshot,
        true,
        100,
        "manual",
      );
    expect(
      repositories.operatorRetryDisposition(a.job.id, undefined, headA, false, {
        headSha: headA,
        attempt: 1,
      }).outcome,
    ).toBe("retryable");
    expect(
      repositories.retryOperatorReview(a.job.id, undefined, headA, () => null, undefined, {
        headSha: headA,
        attempt: 1,
      }),
    ).toBe("blocked_stale");
    expect(
      repositories.retryOperatorReview(b.job.id, undefined, headB, enqueue, undefined, { headSha: headB, attempt: 1 }),
    ).toBe("requeued");
    expect(
      database.sqlite
        .query("SELECT claim_token FROM active_local_unknown_result_holds_v1 WHERE claim_token=?")
        .get(a.token),
    ).toEqual({ claim_token: a.token });
    expect(
      database.sqlite
        .query("SELECT claim_token FROM active_local_unknown_result_holds_v1 WHERE claim_token=?")
        .get(b.token),
    ).toBeNull();
    expect(
      database.sqlite
        .query("SELECT claim_token FROM local_unknown_result_acknowledgements_v1 ORDER BY claim_token")
        .all(),
    ).toEqual([{ claim_token: b.token }]);
    expect(database.sqlite.query("SELECT count(*) AS count FROM local_unknown_result_holds_v1").get()).toEqual({
      count: 2,
    });
  } finally {
    database.close();
  }
});

test("local environment requeue requires exact custody and drained supervisor executions", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.evidenceEpoch) throw new Error("expected local claim with evidence epoch");
    expect(repositories.registerLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(repositories.openLocalResultHandoff(job.id, job.claimToken)).toBeTrue();
    const command = repositories.beginLocalCommandCustody(job.id, job.claimToken);
    const custody = {
      workspaceRoot: "/tmp/requeue-test",
      checkoutName: "checkout",
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: job.headSha,
      baseSha: job.baseSha,
      markerDigest: "a".repeat(64),
      claimToken: job.claimToken,
      evidenceEpoch: job.evidenceEpoch,
    };
    repositories.controllerWorktrees.reserve(custody);
    const execution = repositories.controllerWorktrees.beginExecution(custody);
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const revision = repositories.computeEnvironments.get("local")!.revision;
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    expect(repositories.listEnvironmentRequeueTargets("local")).toEqual([target]);
    repositories.beginEnvironmentRequeue("local-proof", "local", revision, [target]);
    expect(repositories.listEnvironmentRequeues("local")[0]?.id).toBe("local-proof");
    const page = repositories.listCheckingEnvironmentRequeues(1);
    expect(page[0]).toMatchObject({
      operationId: "local-proof",
      claimToken: job.claimToken,
      jobId: target.jobId,
      attempt: target.attempt,
    });
    expect(repositories.listCheckingEnvironmentRequeues(1, page[0]!.cursor)).toEqual([]);
    const proof = {
      kind: "local_supervisor_drained" as const,
      resultObserved: false,
      jobId: job.id,
      claimToken: job.claimToken,
      workspaceRoot: custody.workspaceRoot,
      checkoutName: custody.checkoutName,
    };
    expect(repositories.settleEnvironmentRequeue("local-proof", target, proof)?.items[0]?.state).toBe("checking");
    expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
    expect(
      database.sqlite
        .query("SELECT evidence_json FROM environment_requeue_items WHERE operation_id='local-proof'")
        .get(),
    ).toEqual({ evidence_json: null });
    const notStarted = {
      kind: "local_not_started" as const,
      jobId: job.id,
      claimToken: job.claimToken,
      resultObserved: false,
      workspaceRoot: custody.workspaceRoot,
      checkoutName: custody.checkoutName,
    };
    expect(repositories.settleEnvironmentRequeue("local-proof", target, notStarted)?.items[0]?.state).toBe("checking");
    database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
    expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
    expect(
      database.sqlite
        .query("SELECT evidence_json FROM environment_requeue_items WHERE operation_id='local-proof'")
        .get(),
    ).toEqual({ evidence_json: null });
    expect(repositories.drainLocalCommandCustody(command)).toBeTrue();
    expect(repositories.closeLocalCommandCustody(job.id, job.claimToken)).toBeTrue();
    expect(() => repositories.beginLocalCommandCustody(job.id, job.claimToken!)).toThrow();
    expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
    expect(
      database.sqlite
        .query("SELECT evidence_json FROM environment_requeue_items WHERE operation_id='local-proof'")
        .get(),
    ).toEqual({ evidence_json: null }); // Physical drain alone does not establish publication ownership.
    expect(repositories.getEnvironmentRequeue("local-proof")?.items[0]?.state).toBe("checking");
    expect(repositories.settleEnvironmentRequeue("local-proof", target, proof)?.items[0]?.state).toBe("checking");
    expect(repositories.closeLocalResultNoResult(job.id, job.claimToken)).toBeTrue();
    expect(repositories.recordLocalResult(job.id, job.claimToken)).toBeFalse();
    expect(repositories.settleEnvironmentRequeue("local-proof", target, notStarted)?.items[0]?.state).toBe("checking");
    expect(
      repositories.settleEnvironmentRequeue("local-proof", target, { ...proof, checkoutName: "wrong" })?.items[0]
        ?.state,
    ).toBe("checking");
    expect(repositories.settleEnvironmentRequeue("local-proof", target, proof)?.items[0]?.state).toBe("requeued");
    expect(repositories.settleEnvironmentRequeue("local-proof", target, proof)?.items[0]?.state).toBe("requeued");
  } finally {
    database.close();
  }
});

test.each([
  "supervisor_drained",
  "not_started",
] as const)("environment requeue requires exact %s drain and closed no-result evidence", (evidence) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claimed job");
    const timestamp = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{"host":"review-worker"}',?,?)`)
      .run(timestamp, timestamp);
    database.sqlite
      .query(`UPDATE compute_environment_reservations SET environment_id='remote',agent_id='agent',
      agent_incarnation='incarnation',descriptor_digest=?,state='RUNNING' WHERE claim_token=?`)
      .run("a".repeat(64), job.claimToken);
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    expect(repositories.beginEnvironmentRequeue("remote-request", "remote", 1, [target]).items[0]?.state).toBe(
      "checking",
    );
    const owner = {
      attemptId: job.claimToken,
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      descriptorDigest: "a".repeat(64),
    };
    const proof = {
      ...owner,
      jobId: job.id,
      claimToken: job.claimToken,
      evidence,
      noResult: true,
      admissionReceipt: { ...owner, decision: "admitted" as const, closedNoResult: true },
    };
    expect(
      repositories.settleEnvironmentRequeue("remote-request", target, { ...proof, noResult: false })?.items[0]?.state,
    ).toBe("checking");
    expect(
      repositories.settleEnvironmentRequeue("remote-request", target, { ...proof, agentId: "other" })?.items[0]?.state,
    ).toBe("checking");
    const { admissionReceipt, ...proofWithoutAdmission } = proof;
    expect(
      repositories.settleEnvironmentRequeue("remote-request", target, proofWithoutAdmission)?.items[0]?.state,
    ).toBe("checking");
    expect(
      repositories.settleEnvironmentRequeue("remote-request", target, { ...proof, agentIncarnation: "wrong" })?.items[0]
        ?.state,
    ).toBe("checking");
    expect(
      repositories.settleEnvironmentRequeue("remote-request", target, { ...proof, descriptorDigest: "b".repeat(64) })
        ?.items[0]?.state,
    ).toBe("checking");
    expect(
      repositories.settleEnvironmentRequeue("remote-request", target, {
        ...proof,
        admissionReceipt: { ...admissionReceipt, closedNoResult: false },
      })?.items[0]?.state,
    ).toBe("checking");
    expect(repositories.settleEnvironmentRequeue("remote-request", target, proof)?.items[0]?.state).toBe("requeued");
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "RELEASED" });
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({ state: "QUEUED" });
    expect(database.sqlite.query("SELECT state FROM review_runs WHERE id=?").get(job.claimToken)).toEqual({
      state: "CANCELLED",
    });
    expect(repositories.settleEnvironmentRequeue("remote-request", target, proof)?.items[0]?.state).toBe("requeued");
    markLocalReady(repositories);
    const retry = repositories.claimNextReviewJob();
    expect(retry?.id).toBe(job.id);
    expect(retry?.claimToken).not.toBe(job.claimToken);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=? ORDER BY attempt").all(job.id),
    ).toEqual([{ attempt: 1 }, { attempt: 2 }]);
  } finally {
    database.close();
  }
});

test("admitted not-started stop preserves a queued successor", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    const timestamp = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{"host":"review-worker"}',?,?)`)
      .run(timestamp, timestamp);
    database.sqlite
      .query(`UPDATE compute_environment_reservations SET environment_id='remote',state='RUNNING',
      agent_id='agent',agent_incarnation='inc',descriptor_digest=? WHERE claim_token=?`)
      .run("a".repeat(64), job.claimToken);
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue("successor-not-started", "remote", 1, [target]);
    const successor = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "b".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    if (!successor || successor.id === job.id) throw new Error("expected successor");
    const before = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id);
    const owner = {
      attemptId: job.claimToken,
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "inc",
      descriptorDigest: "a".repeat(64),
    };
    const proof = {
      ...owner,
      jobId: job.id,
      claimToken: job.claimToken,
      evidence: "not_started" as const,
      noResult: true,
      admissionReceipt: { ...owner, decision: "admitted" as const, closedNoResult: true },
    };
    expect(repositories.settleEnvironmentRequeue("successor-not-started", target, proof)?.items[0]?.state).toBe(
      "excluded",
    );
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id)).toEqual(before);
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "RELEASED" });
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()?.id).toBe(successor.id);
  } finally {
    database.close();
  }
});

class DisplayTriggerRepositories extends Repositories {
  cancelLiveForTest(jobId: string): boolean {
    return this.cancelLiveReviewJob(jobId, "fixture_superseded");
  }
}

test("management CAS persists across connections and parks claims without changing policy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-management-"));
  const path = join(directory, "state.sqlite");
  const database = new ParangDatabase(path);
  const second = new ParangDatabase(path);
  try {
    const repositories = new Repositories(database);
    const other = new Repositories(second);
    setLocalLaneLimit(repositories, 2);
    repositories.upsertRepository({ ...repository, enabled: true, useWebhook: true, requirePassedCi: false });
    repositories.upsertRepository({
      ...repository,
      id: "repo-2",
      externalId: "456",
      enabled: true,
      requirePassedCi: false,
    });
    expect(other.getRepository(repository.id)).toMatchObject({ managed: true, managementRevision: 0 });
    const enqueue = (id: string, number: number, priority: number) =>
      repositories.recordCiAndEnqueue(
        id,
        number,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        priority,
        undefined,
        undefined,
        "manual",
      );
    expect(enqueue(repository.id, 1, 10)).not.toBeNull();
    expect(enqueue("repo-2", 2, 0)).not.toBeNull();
    expect(repositories.setRepositoryManaged(repository.id, false, 0)).toEqual({
      kind: "updated",
      managed: false,
      revision: 1,
    });
    expect(other.setRepositoryManaged(repository.id, true, 0)).toEqual({
      kind: "conflict",
      managed: false,
      revision: 1,
    });
    expect(other.setRepositoryManaged("missing", true, 0)).toEqual({ kind: "not_found" });
    expect(other.getRepository(repository.id)).toMatchObject({
      enabled: true,
      useWebhook: true,
      managed: false,
      managementRevision: 1,
    });
    expect(other.claimNextReviewJob()?.repositoryId).toBe("repo-2");
    expect(other.claimNextReviewJob()).toBeNull();
    expect(other.setRepositoryManaged(repository.id, true, 1)).toEqual({ kind: "updated", managed: true, revision: 2 });
    expect(repositories.claimNextReviewJob()?.repositoryId).toBe(repository.id);
  } finally {
    second.close();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("paused admission and notice authorization refuse before writes", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, enabled: true });
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!queued) throw new Error("expected queued review");
    const entry = {
      kind: "merge_conflict" as const,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      observedAt: new Date().toISOString(),
    };
    const notice = repositories.createPullRequestNotice(repository.id, 7, entry);
    if (!notice) throw new Error("expected pending notice");
    expect(repositories.setRepositoryManaged(repository.id, false, 0).kind).toBe("updated");
    const snapshots = database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get();
    expect(() =>
      repositories.recordCiAndEnqueue(repository.id, 8, "a".repeat(40), "PASSED", undefined, reviewIdentity),
    ).toThrow(RepositoryPausedError);
    expect(() => repositories.enqueueReviewForPassedHead(repository.id, 8, "a".repeat(40), reviewIdentity)).toThrow(
      RepositoryPausedError,
    );
    expect(
      repositories.recordCiObservationWithAuthority({
        repositoryId: repository.id,
        pullRequestNumber: 8,
        headSha: "a".repeat(40),
        status: "PASSED",
        identity: reviewIdentity,
      }),
    ).toEqual({ job: null, paused: true });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual(snapshots);
    let called = false;
    expect(
      repositories.retryOperatorReview(queued.id, undefined, "a".repeat(40), () => {
        called = true;
        return null;
      }),
    ).toBe("paused");
    expect(called).toBeFalse();
    expect(repositories.createPullRequestNotice(repository.id, 8, entry)).toBeUndefined();
    expect(repositories.beginPullRequestNoticePost(notice.id, "1", () => [entry])).toBeUndefined();
    repositories.abandonPullRequestNotice(notice.id, "not_due");
    expect(database.sqlite.query("SELECT state FROM pull_request_notices_v1 WHERE id = ?").get(notice.id)).toEqual({
      state: "PENDING",
    });
    expect(
      repositories.reconcileAutomaticDescriptionEdit({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: "a".repeat(40),
        baseSha: reviewIdentity.baseSha,
        requestAuthority: "assignment",
        requestEpoch: "epoch",
        status: "PASSED",
        observedDescriptionDigest: "d".repeat(64),
        projectionDigest: "e".repeat(64),
      }),
    ).toEqual({ outcome: "paused" });
  } finally {
    database.close();
  }
});

for (const count of [0, 1, 3]) {
  test(`schema100 recovery counts exactly ${count} expired jobs and reservations despite display invalidation`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, count + 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      const actions: { intentId: string; actionId: string }[] = [];
      for (let index = 0; index < count + 1; index++) {
        const number = index + 40;
        const headSha = "a".repeat(40);
        const queued = repositories.recordCiAndEnqueue(
          repository.id,
          number,
          headSha,
          "PASSED",
          undefined,
          reviewIdentity,
          false,
          false,
          0,
          undefined,
          undefined,
          "manual",
        );
        if (!queued) throw new Error("expected recovery fixture job");
        const job = repositories.claimNextReviewJob();
        if (!job?.claimToken) throw new Error("expected recovery fixture claim");
        const identity: PublicationIntentV2Identity = {
          ...reviewIdentity,
          channel: "ci_failure",
          repositoryId: repository.id,
          pullRequestNumber: number,
          headSha,
          evidenceEpoch: "f".repeat(64),
          verdict: "APPROVED",
          policyDigest: repository.policyDigest,
          descriptionSnapshotKey: makeDescriptionSnapshotKey({
            repositoryId: repository.id,
            pullRequestNumber: number,
            headSha,
            baseSha: reviewIdentity.baseSha,
            observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
          }),
        };
        const action = repositories.materializePublicationIntentV2({
          ...identity,
          ...publisherIdentity,
          body: `CI fixture\n${publicationMarkerV2(identity)}`,
        });
        const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId);
        expect(reservation).not.toBeNull();
        actions.push(action);
        if (index < count) {
          database.sqlite
            .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
            .run(job.id);
          database.sqlite
            .query("UPDATE action_reservations SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
            .run(action.actionId);
        }
      }
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM pull_request_mergeability_display_v1").get()).toEqual(
        { count: count + 1 },
      );
      const recovered = repositories.reconcileExpiredLeases();
      expect(recovered).toMatchObject({ recoveredReviewJobs: count, ambiguousActions: count });
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs WHERE state = 'RUNNING'").get()).toEqual({
        count: 1,
      });
      for (const [index, action] of actions.entries()) {
        expect(
          database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId),
        ).toEqual({ state: index < count ? "DEFERRED" : "RESERVED" });
        expect(
          database.sqlite.query("SELECT state FROM review_publication_intents WHERE id = ?").get(action.intentId),
        ).toEqual({ state: index < count ? "DEFERRED" : "ACTIVE" });
      }
      expect(repositories.reconcileExpiredLeases()).toMatchObject({ recoveredReviewJobs: 0, ambiguousActions: 0 });
    } finally {
      database.close();
    }
  });
}

test("schema100 lifecycle cancellation returns direct success once and policy CAS survives multiple display rows", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new DisplayTriggerRepositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    const jobs = [61, 62, 63].map((number) => {
      const job = repositories.recordCiAndEnqueue(
        repository.id,
        number,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        undefined,
        "manual",
      );
      if (!job) throw new Error("expected lifecycle fixture job");
      return job;
    });
    expect(repositories.cancelLiveForTest("missing-job")).toBeFalse();
    expect(repositories.cancelLiveForTest(jobs[0]!.id)).toBeTrue();
    expect(repositories.cancelLiveForTest(jobs[0]!.id)).toBeFalse();
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected lifecycle running fixture");
    expect(repositories.cancelLiveForTest(running.id)).toBeTrue();
    expect(repositories.cancelLiveForTest(running.id)).toBeFalse();
    expect(repositories.reconcileRepositoryPolicy(repository.id, "f".repeat(64), "e".repeat(64))).toBeTrue();
    expect(repositories.reconcileRepositoryPolicy(repository.id, "f".repeat(64), "e".repeat(64))).toBeFalse();
    expect(repositories.reconcileRepositoryPolicy("missing-repository", "f".repeat(64))).toBeFalse();
    for (const job of jobs)
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "CANCELLED",
      });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM pull_request_mergeability_display_v1").get()).toEqual({
      count: 3,
    });
  } finally {
    database.close();
  }
});

test.each(
  (["assignment", "auto_self"] as const).flatMap((authority) =>
    (
      [
        "both_null",
        "config_null",
        "digest_null",
        "wrong_config",
        "wrong_digest",
        "repository_config_null",
        "repository_digest_null",
        "repository_both_null",
      ] as const
    ).map((missing) => [authority, missing] as const),
  ),
)("automatic required-CI %s claim and refresh fail closed on %s identity", (authority, missing) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...autoSelfRepository, policyDigest: reviewIdentity.policyDigest });
    const request = autoSelfRequest();
    if (authority === "auto_self") repositories.upsertReviewRequest(request);
    const identity = authority === "auto_self" ? autoSelfIdentity() : reviewIdentity;
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      request.headSha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(identity, ciProof.passed),
      authority,
    );
    if (!queued) throw new Error("expected valid automatic fixture");
    const snapshot = database.sqlite.query<{ id: string }, []>("SELECT id FROM ci_snapshots").get()!;
    if (missing.startsWith("repository_")) {
      database.sqlite
        .query("UPDATE repositories SET review_config_id = ?, policy_digest = ?")
        .run(
          missing === "repository_digest_null" ? reviewIdentity.reviewConfigId : null,
          missing === "repository_config_null" ? reviewIdentity.policyDigest : null,
        );
    } else {
      database.sqlite
        .query("UPDATE ci_snapshots SET review_config_id = ?, policy_digest = ? WHERE id = ?")
        .run(
          missing === "wrong_config"
            ? "f".repeat(64)
            : missing === "config_null" || missing === "both_null"
              ? null
              : reviewIdentity.reviewConfigId,
          missing === "wrong_digest"
            ? "f".repeat(64)
            : missing === "digest_null" || missing === "both_null"
              ? null
              : reviewIdentity.policyDigest,
          snapshot.id,
        );
    }
    const retained = database.sqlite.query("SELECT * FROM ci_snapshots WHERE id = ?").get(snapshot.id);
    expect(
      repositories.captureQueuedCiRefreshAuthority({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: request.headSha,
        reviewConfigId: identity.reviewConfigId,
        policyDigest: identity.policyDigest,
      }),
    ).toBeUndefined();
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual([]);
    const pending = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: request.headSha,
      requestAuthority: authority,
    };
    expect(repositories.listPendingCiObservations(100, true)).toMatchObject([pending]);
    expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi()).toMatchObject([pending]);
    // Canonical identity recovery cannot relabel the retained observation.
    database.sqlite
      .query("UPDATE repositories SET review_config_id = ?, policy_digest = ?")
      .run(reviewIdentity.reviewConfigId, reviewIdentity.policyDigest);
    for (const [status, running] of [
      ["FAILED", false],
      ["PENDING", false],
      ["PASSED", true],
    ] as const) {
      repositories.recordCiSnapshot(
        repository.id,
        7,
        request.headSha,
        status,
        undefined,
        running,
        undefined,
        ciObservationPolicy(
          reviewIdentity,
          status === "FAILED" ? ciProof.failed : status === "PENDING" ? ciProof.pending : ciProof.passed,
        ),
      );
      expect(repositories.claimNextReviewJob()).toBeNull();
    }
    const fresh = repositories.recordCiSnapshot(
      repository.id,
      7,
      request.headSha,
      "PASSED",
      undefined,
      false,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi()).toEqual([]);
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued.id, requestAuthority: authority });
    expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      ci_snapshot_id: fresh,
    });
    expect(database.sqlite.query("SELECT * FROM ci_snapshots WHERE id = ?").get(snapshot.id)).toEqual(retained);
  } finally {
    database.close();
  }
});

test("a newer unbound head cannot hide required-CI queued-head refresh, but a current-policy newer head does", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const headSha = "a".repeat(40);
    const newerHead = "9".repeat(40);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!queued) throw new Error("expected queued automatic fixture");
    database.sqlite.exec("UPDATE ci_snapshots SET review_config_id = NULL, policy_digest = NULL");
    repositories.recordCiSnapshot(repository.id, 7, newerHead, "PASSED");
    expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi()).toMatchObject([{ headSha }]);
    expect(repositories.listPendingCiObservations(100, true)).toContainEqual({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      requestAuthority: "assignment",
      ...(queued.ciFingerprint === undefined ? {} : { ciFingerprint: queued.ciFingerprint }),
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.recordCiSnapshot(repository.id, 7, newerHead, "PASSED", undefined, false, undefined, reviewIdentity);
    expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi()).toEqual([]);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test.each(
  (["manual", "optional"] as const).flatMap((mode) =>
    (["both_null", "config_null", "digest_null"] as const).map((missing) => [mode, missing] as const),
  ),
)("%s claim retains the %s legacy-CI exemption", (mode, missing) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: mode !== "optional" });
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      undefined,
      mode === "manual" ? "manual" : "assignment",
    );
    if (!queued) throw new Error("expected exempt fixture");
    database.sqlite
      .query("UPDATE ci_snapshots SET review_config_id = ?, policy_digest = ?, status = 'FAILED', running = ?")
      .run(
        missing === "digest_null" ? reviewIdentity.reviewConfigId : null,
        missing === "config_null" ? reviewIdentity.policyDigest : null,
        mode === "manual" ? 1 : 0,
      );
    expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi()).toEqual([]);
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued.id });
  } finally {
    database.close();
  }
});

/** Seed historical v91 rows without weakening the guards used by the test itself. */
function withV91PublisherRules<T>(database: ParangDatabase, seed: () => T): T {
  const triggers = database.sqlite
    .query<{ name: string; sql: string }, []>(`SELECT name, sql FROM sqlite_master
    WHERE type = 'trigger' AND name IN ('review_publication_intents_publisher_insert_v92',
      'review_publication_intents_publisher_seal_v92', 'action_reservations_publisher_fence_v92')`)
    .all();
  return database.transaction(() => {
    for (const trigger of triggers) database.sqlite.exec(`DROP TRIGGER ${trigger.name}`);
    try {
      return seed();
    } finally {
      for (const trigger of triggers) database.sqlite.exec(trigger.sql);
    }
  });
}

function insertV91PublicationFixture(
  database: ParangDatabase,
  identity: PublicationIntentV2Identity & { body?: string },
  body = identity.body!,
  original: { publisherLogin?: string; publisherHost?: string } = {},
) {
  const identityDigest = publicationIdentityDigestV2(identity);
  const intentId = `intent-${identityDigest}`;
  const actionId = `action-${identityDigest}`;
  const timestamp = new Date().toISOString();
  withV91PublisherRules(database, () => {
    database.sqlite
      .query(`INSERT INTO review_publication_intents
      (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha,
        verdict, evidence_epoch, request_epoch, ci_fingerprint, review_config_id, policy_digest,
        observed_description_digest, projection_digest, description_snapshot_key, action_key, marker, body,
        body_digest, publisher_login, publisher_host, state, created_at, updated_at)
      VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
      .run(
        intentId,
        identityDigest,
        identity.channel,
        identity.repositoryId,
        identity.pullRequestNumber,
        identity.headSha,
        identity.baseSha,
        identity.verdict,
        identity.evidenceEpoch,
        identity.requestEpoch ?? null,
        identity.ciFingerprint ?? null,
        identity.reviewConfigId,
        identity.policyDigest,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        identity.descriptionSnapshotKey,
        publicationActionKeyV2(identity),
        publicationMarkerV2(identity),
        body,
        publicationBodyDigestV2(body),
        original.publisherLogin ?? null,
        original.publisherHost ?? null,
        timestamp,
        timestamp,
      );
    database.sqlite
      .query(`INSERT INTO action_reservations
      (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key,
        state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
      .run(
        actionId,
        intentId,
        identityDigest,
        identity.repositoryId,
        identity.pullRequestNumber,
        identity.headSha,
        publicationActionKeyV2(identity),
        timestamp,
        timestamp,
      );
  });
  return { intentId, actionId, identityDigest };
}

const autoSelfRepository = {
  ...repository,
  enabled: true,
  githubHost: "github.com",
  autoSelfReview: true,
  requirePassedCi: true,
  reviewConfigId: reviewIdentity.reviewConfigId,
};
const autoSelfPrincipal = { host: "github.com", userId: "12345" };

function autoSelfRequest(headSha = "a".repeat(40), pullRequestNumber = 7) {
  return {
    repositoryId: repository.id,
    pullRequestNumber,
    headSha,
    source: "poll" as const,
    requestAuthority: "auto_self" as const,
    autoSelfReviewUserId: autoSelfPrincipal.userId,
    autoSelfReviewHost: autoSelfPrincipal.host,
    requestEpoch: makeAutoSelfReviewEpoch({
      ...autoSelfPrincipal,
      repositoryId: repository.id,
      pullRequestNumber,
      headSha,
    }),
  };
}

function autoSelfIdentity(headSha = "a".repeat(40), pullRequestNumber = 7) {
  const request = autoSelfRequest(headSha, pullRequestNumber);
  return {
    ...reviewIdentity,
    requestEpoch: request.requestEpoch,
    autoSelfReviewUserId: request.autoSelfReviewUserId,
    autoSelfReviewHost: request.autoSelfReviewHost,
  };
}

function queuedCiRefreshFixture(mode: "assignment" | "auto_self" | "manual" | "optional" = "assignment") {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const settings = { ...autoSelfRepository, requirePassedCi: mode !== "optional" };
  const currentRepository = { ...settings, reviewConfigId: policyReviewConfigId(settings, "github.com") };
  repositories.upsertRepository(currentRepository);
  const request = autoSelfRequest();
  if (mode === "auto_self") repositories.upsertReviewRequest(request);
  const description = createDescriptionObservationV1({ title: "Queued CI refresh", body: "Bound current evidence" });
  const identity = {
    ...(mode === "auto_self" ? autoSelfIdentity() : reviewIdentity),
    reviewConfigId: currentRepository.reviewConfigId,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    ...ciProof.passed,
  };
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: request.headSha,
    ...identity,
    projection: description.projection,
  });
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    7,
    request.headSha,
    "PASSED",
    undefined,
    identity,
    false,
    false,
    0,
    undefined,
    ciObservationPolicy(identity, ciProof.passed),
    mode === "optional" ? "assignment" : mode,
  );
  if (!queued) throw new Error("expected queued CI refresh fixture");
  const input = {
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: request.headSha,
    reviewConfigId: identity.reviewConfigId,
    policyDigest: identity.policyDigest,
    ...ciProof.passed,
  };
  return { database, repositories, currentRepository, identity, queued, input };
}

// The refresh fence has no authority over any durable work or publication state.
function queuedCiRefreshWorkState(database: ParangDatabase) {
  return [
    "review_jobs",
    "review_runs",
    "review_requests",
    "review_publication_intents",
    "action_reservations",
    "controller_worktree_custody_v1",
    "controller_worktree_executions_v1",
  ].map((table) => database.sqlite.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

function ciCursorAdmissionState(database: ParangDatabase) {
  return [
    queuedCiRefreshWorkState(database),
    database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all(),
    database.sqlite.query("SELECT * FROM review_description_snapshots ORDER BY rowid").all(),
    database.sqlite.query("SELECT * FROM completed_review_snapshots ORDER BY rowid").all(),
  ];
}

test("v1 explicit unobserved CI is distinct from missing legacy proof and neither admits strict work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: true });
    const description = createDescriptionObservationV1({ title: "CI proof", body: "Explicit proof fields" });
    const identity = {
      ...reviewIdentity,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    for (const pullRequestNumber of [7, 8]) {
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: "a".repeat(40),
        baseSha: identity.baseSha,
        observedDescriptionDigest: identity.observedDescriptionDigest,
        projectionDigest: identity.projectionDigest,
        projection: description.projection,
      });
    }
    const successPolicy = {
      reviewConfigId: identity.reviewConfigId,
      policyDigest: identity.policyDigest,
      ciEvaluatorVersion: 1 as const,
      rollupState: "SUCCESS" as const,
      ciPolicyResult: "SATISFIED" as const,
    };
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      identity,
      false,
      false,
      10,
      undefined,
      successPolicy,
      "assignment",
    );
    if (!queued) throw new Error("expected strict queued fixture");
    repositories.recordCiAndEnqueue(
      repository.id,
      8,
      "a".repeat(40),
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      successPolicy,
      "assignment",
    );
    const unobserved = repositories.recordCiSnapshot(
      repository.id,
      7,
      "a".repeat(40),
      "PENDING",
      undefined,
      false,
      undefined,
      {
        reviewConfigId: identity.reviewConfigId,
        policyDigest: identity.policyDigest,
        ciEvaluatorVersion: 1,
        rollupState: null,
        ciPolicyResult: "NO_EVIDENCE",
      },
    );
    const legacy = repositories.recordCiSnapshot(
      repository.id,
      8,
      "a".repeat(40),
      "PASSED",
      undefined,
      false,
      undefined,
      { reviewConfigId: identity.reviewConfigId, policyDigest: identity.policyDigest },
    );
    expect(
      database.sqlite
        .query(
          "SELECT ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
        )
        .get(unobserved),
    ).toEqual({ ci_evaluator_version: 1, rollup_state: null, ci_policy_result: "NO_EVIDENCE", ci_activity: null });
    expect(
      database.sqlite
        .query(
          "SELECT ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
        )
        .get(legacy),
    ).toEqual({ ci_evaluator_version: null, rollup_state: null, ci_policy_result: null, ci_activity: null });
    expect(() =>
      repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PENDING", undefined, false, undefined, {
        reviewConfigId: identity.reviewConfigId,
        policyDigest: identity.policyDigest,
        ciEvaluatorVersion: 1,
      }),
    ).toThrow();
    expect(() =>
      repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PENDING", undefined, false, undefined, {
        reviewConfigId: identity.reviewConfigId,
        policyDigest: identity.policyDigest,
        ciEvaluatorVersion: 1,
        ciPolicyResult: "NO_EVIDENCE",
      }),
    ).toThrow();
    expect(() =>
      repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PENDING", undefined, false, undefined, {
        reviewConfigId: identity.reviewConfigId,
        policyDigest: identity.policyDigest,
        rollupState: "PENDING",
        ciPolicyResult: "NO_EVIDENCE",
      }),
    ).toThrow();
    expect(() =>
      repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PASSED", undefined, false, undefined, {
        reviewConfigId: identity.reviewConfigId,
        policyDigest: identity.policyDigest,
        ciEvaluatorVersion: 1,
        rollupState: "SUCCESS",
        ciPolicyResult: "SATISFIED",
        ciActivity: "queued",
      }),
    ).toThrow();
    expect(() =>
      repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PENDING", undefined, false, undefined, {
        reviewConfigId: identity.reviewConfigId,
        policyDigest: identity.policyDigest,
        ciEvaluatorVersion: 1,
        rollupState: null,
        ciPolicyResult: "NO_EVIDENCE",
        ciActivity: "pending",
      }),
    ).toThrow();
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.recordCiSnapshot(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      false,
      undefined,
      successPolicy,
    );
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued.id, state: "RUNNING" });
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.recordCiSnapshot(
      repository.id,
      8,
      "a".repeat(40),
      "PASSED",
      undefined,
      false,
      undefined,
      successPolicy,
    );
    expect(repositories.claimNextReviewJob()).toMatchObject({ pullRequestNumber: 8, state: "RUNNING" });
  } finally {
    database.close();
  }
});

test("same-context aggregate rerun creates distinct v1 CI evidence and the latest aggregate governs strict claims", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: true });
    const description = createDescriptionObservationV1({ title: "Rerun", body: "Same contexts, changed aggregate" });
    const identity = {
      ...reviewIdentity,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      baseSha: identity.baseSha,
      observedDescriptionDigest: identity.observedDescriptionDigest,
      projectionDigest: identity.projectionDigest,
      projection: description.projection,
    });
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const policy = { requirePassedCi: true, requiredCiChecks: [] as const };
    const checks = (rollupState: "SUCCESS" | "FAILURE" | "PENDING") =>
      Object.assign([{ name: "build", state: "COMPLETED", bucket: "pass", running: false }], { rollupState });
    const failed = evaluateCi(policy, head, base, checks("FAILURE"));
    const pending = evaluateCi(policy, head, base, checks("PENDING"));
    const success = evaluateCi(policy, head, base, checks("SUCCESS"));
    expect(failed).toMatchObject({
      status: "FAILED",
      rollupState: "FAILURE",
      ciPolicyResult: "SATISFIED",
      running: false,
    });
    expect(pending).toMatchObject({ status: "PENDING", rollupState: "PENDING", ciActivity: "pending" });
    expect(success).toMatchObject({ status: "PASSED", rollupState: "SUCCESS", ciPolicyResult: "SATISFIED" });
    expect(new Set([failed.ciFingerprint, pending.ciFingerprint, success.ciFingerprint]).size).toBe(3);
    const inProgressChecks = Object.assign(
      [{ name: "build", state: "IN_PROGRESS", bucket: "pending", running: true }],
      { rollupState: "PENDING" as const },
    );
    const inProgress = evaluateCi(policy, head, base, inProgressChecks);
    expect(inProgress).toMatchObject({ status: "PENDING", running: true, ciActivity: "in_progress" });
    const evidence = inProgressChecks
      .map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, running: check.running === true }))
      .sort((left, right) => canonicalizeJson(left).localeCompare(canonicalizeJson(right)));
    expect(inProgress.ciFingerprint).toBe(
      sha256Hex(
        canonicalizeJson({
          ciEvaluatorVersion: 1,
          rollupState: inProgress.rollupState,
          ciPolicyResult: inProgress.ciPolicyResult,
          headSha: head,
          baseSha: base,
          requiredChecks: [],
          evidence,
        }),
      ),
    );
    const failedWhileRunning = evaluateCi(
      policy,
      head,
      base,
      Object.assign([{ name: "build", state: "IN_PROGRESS", bucket: "pending", running: true }], {
        rollupState: "FAILURE" as const,
      }),
    );
    expect(failedWhileRunning).toMatchObject({ status: "FAILED", running: true, rollupState: "FAILURE" });
    expect(failedWhileRunning.ciActivity).toBeUndefined();
    const observationPolicy = (evaluated: typeof success) => ({
      reviewConfigId: identity.reviewConfigId,
      policyDigest: identity.policyDigest,
      ciEvaluatorVersion: evaluated.ciEvaluatorVersion,
      rollupState: evaluated.rollupState,
      ciPolicyResult: evaluated.ciPolicyResult,
      ...(evaluated.ciActivity === undefined ? {} : { ciActivity: evaluated.ciActivity }),
    });
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      head,
      success.status,
      undefined,
      identity,
      success.running,
      false,
      10,
      success.ciFingerprint,
      observationPolicy(success),
      "assignment",
    );
    if (!queued) throw new Error("expected queued rerun fixture");
    const failedId = repositories.recordCiSnapshot(
      repository.id,
      7,
      head,
      failed.status,
      undefined,
      failed.running,
      failed.ciFingerprint,
      observationPolicy(failed),
    );
    expect(
      database.sqlite
        .query(
          "SELECT authorization_fingerprint, ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots ORDER BY rowid",
        )
        .all(),
    ).toEqual([
      {
        authorization_fingerprint: success.ciFingerprint,
        ci_evaluator_version: 1,
        rollup_state: "SUCCESS",
        ci_policy_result: "SATISFIED",
      },
      {
        authorization_fingerprint: failed.ciFingerprint,
        ci_evaluator_version: 1,
        rollup_state: "FAILURE",
        ci_policy_result: "SATISFIED",
      },
    ]);
    expect(repositories.captureCiObservationCursor(repository.id, 7)).toBe(failedId);
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.recordCiSnapshot(
      repository.id,
      7,
      head,
      pending.status,
      undefined,
      pending.running,
      pending.ciFingerprint,
      observationPolicy(pending),
    );
    expect(repositories.claimNextReviewJob()).toBeNull();
    const rerunSuccessId = repositories.recordCiSnapshot(
      repository.id,
      7,
      head,
      success.status,
      undefined,
      success.running,
      success.ciFingerprint,
      observationPolicy(success),
    );
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued.id, state: "RUNNING" });
    expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      ci_snapshot_id: rerunSuccessId,
    });
  } finally {
    database.close();
  }
});

test("CI snapshot cursor preserves captured no-row, direct input, and unrelated PR isolation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const observation = {
      repositoryId: repository.id,
      pullRequestNumber: 701,
      headSha: "a".repeat(40),
      status: "PASSED" as const,
      running: true,
      ciFingerprint: "f".repeat(64),
      sourceUrl: "https://github.com/acme/widget/actions/runs/701",
      ciSnapshotCursor: repositories.captureCiObservationCursor(repository.id, 701),
    };
    expect(observation.ciSnapshotCursor).toBeNull();
    repositories.recordCiSnapshot(repository.id, 702, "b".repeat(40), "PENDING");
    const first = persistCiObservationSnapshot(repositories, observation);
    expect(typeof first).toBe("string");
    expect(repositories.captureCiObservationCursor(repository.id, 701)).toBe(first!);
    expect(database.sqlite.query("SELECT * FROM ci_snapshots WHERE id = ?").get(first!)).toMatchObject({
      running: 1,
      authorization_fingerprint: observation.ciFingerprint,
      source_url: observation.sourceUrl,
      review_config_id: null,
      policy_digest: null,
    });
    const before = ciCursorAdmissionState(database);
    expect(persistCiObservationSnapshot(repositories, observation)).toBeUndefined();
    expect(ciCursorAdmissionState(database)).toEqual(before);
    // Undefined is deliberately unguarded direct-event input, not captured null.
    const direct = repositories.recordCiSnapshotIfCurrent({
      repositoryId: repository.id,
      pullRequestNumber: 701,
      headSha: observation.headSha,
      status: "FAILED",
    });
    expect(typeof direct).toBe("string");
    expect(repositories.captureCiObservationCursor(repository.id, 701)).toBe(direct!);
    // Cursor comparison must not recheck after its own successful append.
    const current = repositories.recordCiSnapshotIfCurrent({
      repositoryId: repository.id,
      pullRequestNumber: 701,
      headSha: observation.headSha,
      status: "PASSED",
      ciSnapshotCursor: direct!,
    });
    expect(typeof current).toBe("string");
    expect(repositories.captureCiObservationCursor(repository.id, 701)).toBe(current!);
  } finally {
    database.close();
  }
});

test.each([
  "identical_pass",
  "new_head",
  "different_policy",
] as const)("guarded CI snapshot discards buffered PASS after %s append", (replacement) => {
  const { database, repositories, input } = queuedCiRefreshFixture();
  try {
    const cursor = repositories.captureCiObservationCursor(repository.id, 7);
    const latest = repositories.recordCiSnapshot(
      repository.id,
      7,
      replacement === "new_head" ? "9".repeat(40) : input.headSha,
      "PASSED",
      undefined,
      false,
      undefined,
      replacement === "different_policy" ? { reviewConfigId: "f".repeat(64), policyDigest: "e".repeat(64) } : input,
    );
    // The cursor includes all heads and policies, not just claim-compatible CI.
    expect(repositories.captureCiObservationCursor(repository.id, 7)).toBe(latest);
    const before = ciCursorAdmissionState(database);
    expect(
      repositories.recordCiSnapshotIfCurrent({
        ...input,
        status: "PASSED",
        observationPolicy: input,
        ciSnapshotCursor: cursor,
      }),
    ).toBeUndefined();
    expect(ciCursorAdmissionState(database)).toEqual(before);
  } finally {
    database.close();
  }
});

test("PENDING-start buffered PASS cannot undo a later failure fence and fresh refresh recovers", () => {
  const { database, repositories, input, identity, queued } = queuedCiRefreshFixture();
  try {
    repositories.recordCiSnapshot(repository.id, 7, input.headSha, "PENDING", undefined, false, undefined, input);
    const buffered = {
      ...input,
      status: "PASSED" as const,
      ciSnapshotCursor: repositories.captureCiObservationCursor(repository.id, 7),
    };
    repositories.recordCiSnapshot(repository.id, 7, input.headSha, "PASSED", undefined, false, undefined, input);
    const authority = repositories.captureQueuedCiRefreshAuthority(input);
    if (!authority) throw new Error("expected passing authority for independent unresolved refresh");
    expect(repositories.fenceUnresolvedQueuedCiRefresh(authority)).toBeTrue();
    const fenced = ciCursorAdmissionState(database);
    expect(persistCiObservationSnapshot(repositories, buffered)).toBeUndefined();
    expect(ciCursorAdmissionState(database)).toEqual(fenced);
    expect(repositories.claimNextReviewJob()).toBeNull();
    const fresh = persistCiObservationSnapshot(repositories, {
      ...buffered,
      ciFingerprint: "f".repeat(64),
      ciSnapshotCursor: repositories.captureCiObservationCursor(repository.id, 7),
      ...identity,
    });
    expect(typeof fresh).toBe("string");
    expect(repositories.claimNextReviewJob()?.id).toBe(queued.id);
    expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      ci_snapshot_id: fresh,
    });
  } finally {
    database.close();
  }
});

test.each([
  "PASSED",
  "CANCELLED",
] as const)("stale atomic %s CI admission has no snapshot, request, job, description or closure effects", (status) => {
  const { database, repositories, input, identity } = queuedCiRefreshFixture();
  try {
    const description = createDescriptionObservationV1({ title: "Stale refresh", body: "Do not admit" });
    const snapshot = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: input.headSha,
      baseSha: identity.baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    };
    const cursor = repositories.captureCiObservationCursor(repository.id, 7);
    repositories.recordCiSnapshot(repository.id, 7, input.headSha, "PENDING", undefined, false, undefined, input);
    const before = ciCursorAdmissionState(database);
    expect(
      processCiObservation(repositories, {
        ...input,
        ...snapshot,
        intentProjection: description.projection,
        snapshotKey: makeDescriptionSnapshotKey(snapshot),
        requestAuthority: "assignment",
        requestEpoch: "2026-11-01T00:00:00.000Z",
        ciFingerprint: "f".repeat(64),
        ciSnapshotCursor: cursor,
        status,
        ...(status === "CANCELLED"
          ? { endedPullRequest: { ...input, status: "STALE" as const, staleReason: "closed" } }
          : {}),
      }),
    ).toEqual({ job: null });
    expect(ciCursorAdmissionState(database)).toEqual(before);
  } finally {
    database.close();
  }
});

test("captured no-row atomic admission becomes stale when any CI row arrives", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const cursor = repositories.captureCiObservationCursor(repository.id, 703);
    expect(cursor).toBeNull();
    repositories.recordCiSnapshot(repository.id, 703, "9".repeat(40), "FAILED");
    const before = ciCursorAdmissionState(database);
    expect(
      processCiObservation(repositories, {
        repositoryId: repository.id,
        pullRequestNumber: 703,
        headSha: "a".repeat(40),
        status: "PASSED",
        baseSha: reviewIdentity.baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        ciSnapshotCursor: cursor,
      }),
    ).toEqual({ job: null });
    expect(ciCursorAdmissionState(database)).toEqual(before);
  } finally {
    database.close();
  }
});

test("current no-row cursor admits sealed CI once without rejecting its own append", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: "First refresh", body: "Current empty history" });
    const snapshot = {
      repositoryId: repository.id,
      pullRequestNumber: 704,
      headSha: "a".repeat(40),
      baseSha: reviewIdentity.baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const requestEpoch = "2026-11-01T00:00:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: snapshot.repositoryId,
      pullRequestNumber: snapshot.pullRequestNumber,
      headSha: snapshot.headSha,
      requestAuthority: "assignment",
      requestEpoch,
      source: "poll",
    });
    const observation = {
      ...snapshot,
      status: "PASSED" as const,
      ...ciProof.passed,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      requestEpoch,
      ciFingerprint: "f".repeat(64),
      intentProjection: description.projection,
      snapshotKey: makeDescriptionSnapshotKey(snapshot),
      ciSnapshotCursor: repositories.captureCiObservationCursor(repository.id, 704),
    };
    expect(observation.ciSnapshotCursor).toBeNull();
    expect(processCiObservation(repositories, observation).job).toMatchObject({ state: "QUEUED" });
    expect(database.sqlite.query("SELECT id FROM ci_snapshots").all()).toHaveLength(1);
    expect(database.sqlite.query("SELECT * FROM review_description_snapshots").all()).toHaveLength(1);
    const admitted = ciCursorAdmissionState(database);
    expect(processCiObservation(repositories, observation)).toEqual({ job: null });
    expect(ciCursorAdmissionState(database)).toEqual(admitted);
  } finally {
    database.close();
  }
});

test.each([
  "assignment",
  "auto_self",
] as const)("stale %s description edit cannot append CI, replace identity or cancel queued work", (mode) => {
  const { database, repositories, input, identity } = queuedCiRefreshFixture(mode);
  try {
    const requestEpoch = mode === "auto_self" ? autoSelfRequest().requestEpoch : "2026-11-01T00:00:00.000Z";
    if (mode === "assignment")
      repositories.upsertReviewRequest({ ...input, requestAuthority: mode, requestEpoch, source: "poll" });
    const description = createDescriptionObservationV1({ title: "Edited description", body: "Stale refresh" });
    const cursor = repositories.captureCiObservationCursor(repository.id, 7);
    repositories.recordCiSnapshot(repository.id, 7, input.headSha, "PENDING", undefined, false, undefined, input);
    const before = ciCursorAdmissionState(database);
    const edit = {
      ...input,
      ...identity,
      requestAuthority: mode,
      requestEpoch,
      status: "PASSED" as const,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
      ciSnapshotCursor: cursor,
    };
    expect(repositories.reconcileAutomaticDescriptionEdit(edit)).toEqual({ outcome: "stale" });
    expect(ciCursorAdmissionState(database)).toEqual(before);
    expect(
      repositories.reconcileAutomaticDescriptionEdit({
        ...edit,
        ciSnapshotCursor: repositories.captureCiObservationCursor(repository.id, 7),
      }),
    ).toMatchObject({ outcome: "requeued" });
  } finally {
    database.close();
  }
});

test("effective formal-review snapshot-only processing also rejects a stale refresh cursor", () => {
  const { database, repositories, input } = queuedCiRefreshFixture();
  try {
    const requestEpoch = "2026-11-01T00:00:00.000Z";
    repositories.recordCompletedReviewSnapshot({
      ...input,
      status: "RESOLVED",
      reviewState: "APPROVED",
      requestEpoch,
      submittedAt: "2026-11-01T00:01:00.000Z",
    });
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, input.headSha, requestEpoch)).toBeTrue();
    const cursor = repositories.captureCiObservationCursor(repository.id, 7);
    repositories.recordCiSnapshot(repository.id, 7, input.headSha, "PENDING", undefined, false, undefined, input);
    const before = ciCursorAdmissionState(database);
    expect(
      processCiObservation(repositories, {
        ...input,
        requestEpoch,
        status: "PASSED",
        ciSnapshotCursor: cursor,
      }),
    ).toEqual({ job: null });
    expect(ciCursorAdmissionState(database)).toEqual(before);
  } finally {
    database.close();
  }
});

test.each([
  "assignment",
  "auto_self",
] as const)("unresolved queued %s CI refresh withdraws only the captured PASS and recovers on fresh compatible PASS", (mode) => {
  const { database, repositories, identity, queued, input } = queuedCiRefreshFixture(mode);
  try {
    const authority = repositories.captureQueuedCiRefreshAuthority(input);
    if (!authority) throw new Error("expected captured PASS");
    // A newer incompatible-policy observation is not a compatible replacement.
    repositories.recordCiSnapshot(repository.id, 7, input.headSha, "PASSED", undefined, false, undefined, {
      reviewConfigId: "f".repeat(64),
      policyDigest: "e".repeat(64),
    });
    expect(repositories.captureQueuedCiRefreshAuthority(input)).toEqual(authority);
    const workBefore = queuedCiRefreshWorkState(database);
    expect(repositories.fenceUnresolvedQueuedCiRefresh(authority)).toBeTrue();
    expect(queuedCiRefreshWorkState(database)).toEqual(workBefore);
    const snapshots = database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all();
    expect(snapshots).toHaveLength(3);
    expect(snapshots[2]).toMatchObject({
      repository_id: repository.id,
      pull_request_number: 7,
      head_sha: input.headSha,
      status: "PENDING",
      running: 0,
      review_config_id: input.reviewConfigId,
      policy_digest: input.policyDigest,
    });
    expect(repositories.captureQueuedCiRefreshAuthority(input)).toBeUndefined();
    expect(repositories.fenceUnresolvedQueuedCiRefresh(authority)).toBeFalse();
    expect(database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all()).toEqual(snapshots);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.listPendingCiObservations(100, true)).toMatchObject([
      {
        repositoryId: input.repositoryId,
        pullRequestNumber: input.pullRequestNumber,
        headSha: input.headSha,
        requestAuthority: mode,
      },
    ]);
    const fresh = repositories.recordCiSnapshot(
      repository.id,
      7,
      input.headSha,
      "PASSED",
      undefined,
      false,
      undefined,
      identity,
    );
    expect(repositories.fenceUnresolvedQueuedCiRefresh(authority)).toBeFalse();
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued.id, requestAuthority: mode });
    expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      ci_snapshot_id: fresh,
    });
  } finally {
    database.close();
  }
});

test.each([
  "identical_pass",
  "new_head",
  "config",
  "digest",
  "optional",
  "running",
] as const)("queued CI refresh snapshot CAS rejects a concurrent %s replacement without writes", (change) => {
  const { database, repositories, queued, input, identity } = queuedCiRefreshFixture();
  try {
    const authority = repositories.captureQueuedCiRefreshAuthority(input);
    if (!authority) throw new Error("expected captured PASS");
    if (change === "identical_pass" || change === "new_head") {
      repositories.recordCiSnapshot(
        repository.id,
        7,
        change === "new_head" ? "9".repeat(40) : input.headSha,
        "PASSED",
        undefined,
        false,
        undefined,
        identity,
      );
    } else if (change === "config" || change === "digest") {
      database.sqlite
        .query(`UPDATE repositories SET ${change === "config" ? "review_config_id" : "policy_digest"} = ?`)
        .run("f".repeat(64));
    } else if (change === "optional") {
      database.sqlite.exec("UPDATE repositories SET require_passed_ci = 0");
    } else {
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued.id, state: "RUNNING" });
      expect(repositories.captureQueuedCiRefreshAuthority(input)).toBeUndefined();
    }
    const workBefore = queuedCiRefreshWorkState(database);
    const snapshots = database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all();
    expect(repositories.fenceUnresolvedQueuedCiRefresh(authority)).toBeFalse();
    expect(queuedCiRefreshWorkState(database)).toEqual(workBefore);
    expect(database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all()).toEqual(snapshots);
    if (change === "identical_pass") expect(repositories.claimNextReviewJob()?.id).toBe(queued.id);
  } finally {
    database.close();
  }
});

test.each(["manual", "optional"] as const)("queued %s work has no unresolved CI refresh authority", (mode) => {
  const { database, repositories, queued, input } = queuedCiRefreshFixture(mode);
  try {
    expect(repositories.captureQueuedCiRefreshAuthority(input)).toBeUndefined();
    const snapshot = database.sqlite.query<{ id: string }, []>("SELECT id FROM ci_snapshots").get()!;
    const before = queuedCiRefreshWorkState(database);
    expect(repositories.fenceUnresolvedQueuedCiRefresh({ ...input, snapshotId: snapshot.id })).toBeFalse();
    expect(queuedCiRefreshWorkState(database)).toEqual(before);
    expect(database.sqlite.query("SELECT id FROM ci_snapshots").all()).toEqual([snapshot]);
    expect(repositories.claimNextReviewJob()?.id).toBe(queued.id);
  } finally {
    database.close();
  }
});

test.each([
  "unbound_same_head",
  "unbound_new_head",
  "failed",
  "running",
  "pending",
] as const)("queued CI refresh does not reach behind latest compatible %s evidence", (latest) => {
  const { database, repositories, input, identity } = queuedCiRefreshFixture();
  try {
    const authority = repositories.captureQueuedCiRefreshAuthority(input);
    if (!authority) throw new Error("expected captured PASS");
    repositories.recordCiSnapshot(
      repository.id,
      7,
      latest === "unbound_new_head" ? "9".repeat(40) : input.headSha,
      latest === "failed" ? "FAILED" : latest === "pending" ? "PENDING" : "PASSED",
      undefined,
      latest === "running",
      undefined,
      latest.startsWith("unbound") ? undefined : identity,
    );
    expect(repositories.captureQueuedCiRefreshAuthority(input)).toBeUndefined();
    expect(repositories.fenceUnresolvedQueuedCiRefresh(authority)).toBeFalse();
    expect(database.sqlite.query("SELECT id FROM ci_snapshots").all()).toHaveLength(2);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test.each([
  "enabled",
  "listed",
  "auto_self_review",
] as const)("queued auto-self refresh fence ignores scheduling %s and leaves unrelated PR authority intact", (toggle) => {
  const { database, repositories, input, identity, queued } = queuedCiRefreshFixture("auto_self");
  try {
    const authority = repositories.captureQueuedCiRefreshAuthority(input);
    if (!authority) throw new Error("expected captured PASS");
    const other = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      input.headSha,
      "PASSED",
      undefined,
      { ...reviewIdentity, reviewConfigId: identity.reviewConfigId },
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(identity, ciProof.passed),
    );
    if (!other) throw new Error("expected unrelated queued PR");
    const otherSnapshot = database.sqlite.query("SELECT * FROM ci_snapshots WHERE pull_request_number = 8").get();
    database.sqlite.exec(`UPDATE repositories SET ${toggle} = 0`);
    expect(repositories.captureQueuedCiRefreshAuthority(input)).toEqual(authority);
    expect(repositories.fenceUnresolvedQueuedCiRefresh(authority)).toBeTrue();
    expect(database.sqlite.query("SELECT * FROM ci_snapshots WHERE pull_request_number = 8").get()).toEqual(
      otherSnapshot,
    );
    expect(repositories.claimNextReviewJob()?.id).toBe(other.id);
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      state: "QUEUED",
    });
  } finally {
    database.close();
  }
});

test.each(
  (["assignment", "auto_self", "manual", "optional"] as const).flatMap((mode) =>
    (
      [
        "both_null",
        "config_null",
        "digest_null",
        "repository_config_null",
        "repository_digest_null",
        "current",
      ] as const
    ).flatMap((evidence) =>
      (["bound", "unbound_same_head", "unbound_new_head"] as const).map((latest) => [mode, evidence, latest] as const),
    ),
  ),
)("%s publication checks actual claimed %s CI identity with %s latest evidence", (mode, evidence, latest) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...autoSelfRepository, requirePassedCi: mode !== "optional" });
    const request = autoSelfRequest();
    if (mode === "auto_self") repositories.upsertReviewRequest(request);
    const description = createDescriptionObservationV1({ title: "Claimed CI identity", body: "Exact evidence only" });
    const identity = {
      ...(mode === "auto_self" ? autoSelfIdentity() : reviewIdentity),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const descriptionSnapshot = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: request.headSha,
      baseSha: identity.baseSha,
      observedDescriptionDigest: identity.observedDescriptionDigest,
      projectionDigest: identity.projectionDigest,
      projection: description.projection,
    };
    repositories.insertOrGetReviewDescriptionSnapshot(descriptionSnapshot);
    const authority = mode === "optional" ? "assignment" : mode;
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      request.headSha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(identity, ciProof.passed),
      authority,
    );
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken || !running.evidenceEpoch) throw new Error("expected valid publication owner");
    const claimedSnapshot = database.sqlite
      .query<{ ci_snapshot_id: string }, [string]>("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?")
      .get(running.id)!.ci_snapshot_id;
    const publication: PublicationIntentV2Identity = {
      ...identity,
      channel: "review",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: request.headSha,
      verdict: "APPROVED",
      evidenceEpoch: running.evidenceEpoch,
      ...(running.ciFingerprint === undefined ? {} : { ciFingerprint: running.ciFingerprint }),
      ...(running.requestEpoch === undefined ? {} : { requestEpoch: running.requestEpoch }),
      descriptionSnapshotKey: makeDescriptionSnapshotKey(descriptionSnapshot),
    };
    const publisher =
      mode === "auto_self"
        ? { publisherUserId: autoSelfPrincipal.userId, publisherHost: autoSelfPrincipal.host }
        : publisherIdentity;
    const body = `Claimed policy proof\n${publicationMarkerV2(publication)}`;
    const action = repositories.materializePublicationIntentV2({
      ...publication,
      ...publisher,
      publisherLogin: "reviewer",
      body,
      nativeAuthority: {
        jobId: running.id,
        jobClaimToken: running.claimToken,
        sourceSnapshotDigest: "2".repeat(64),
        acceptedSynthesisDigest: "3".repeat(64),
        bodyDigest: publicationBodyDigestV2(body),
      },
    });
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
      jobId: running.id,
      jobEpoch: running.evidenceEpoch,
      jobClaimToken: running.claimToken,
    });
    if (!reservation) throw new Error("expected exact native reservation");
    // Reproduce an owner claimed by the old wildcard SQL without changing its
    // epoch, authority, native provenance or publication custody.
    if (evidence.startsWith("repository_")) {
      database.sqlite
        .query("UPDATE repositories SET review_config_id = ?, policy_digest = ?")
        .run(
          evidence === "repository_digest_null" ? identity.reviewConfigId : null,
          evidence === "repository_config_null" ? identity.policyDigest : null,
        );
    } else if (evidence !== "current") {
      database.sqlite
        .query("UPDATE ci_snapshots SET review_config_id = ?, policy_digest = ? WHERE id = ?")
        .run(
          evidence === "digest_null" ? identity.reviewConfigId : null,
          evidence === "config_null" ? identity.policyDigest : null,
          claimedSnapshot,
        );
    }
    // A fresh matching observation must not launder a legacy claimed snapshot.
    // Conversely FAILED/running updates cannot revoke a valid same-head claim.
    for (const [status, ciRunning] of [
      ["PASSED", false],
      ["FAILED", false],
      ["PASSED", true],
    ] as const) {
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        request.headSha,
        status,
        undefined,
        identity,
        ciRunning,
        false,
        0,
        undefined,
        ciObservationPolicy(identity, status === "FAILED" ? ciProof.failed : ciProof.passed),
        authority,
      );
      expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeTrue();
      expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(running.id)).toEqual({
        ci_snapshot_id: claimedSnapshot,
      });
    }
    const before = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId);
    if (latest !== "bound") {
      repositories.recordCiSnapshot(
        repository.id,
        7,
        latest === "unbound_new_head" ? "9".repeat(40) : request.headSha,
        "PENDING",
        undefined,
        true,
      );
    }
    const permitted =
      (mode === "manual" || mode === "optional" || evidence === "current") &&
      (latest !== "unbound_new_head" || mode === "manual");
    expect(
      repositories.fencePublicationV2({
        ...action,
        ...publisher,
        actionKey: publicationActionKeyV2(publication),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: reservation.claimToken,
        target: mode === "auto_self" ? "pr_comment" : "formal_review",
      }),
    ).toBe(permitted);
    if (!permitted) {
      expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
        before,
      );
    }
    expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeTrue();
  } finally {
    database.close();
  }
});

for (const column of ["auto_self_review", "enabled", "listed"] as const) {
  test(`auto-self ${column} OFF fences fresh CI and forced direct admission but not admitted retry/claim`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository(autoSelfRepository);
      const first = autoSelfRequest();
      repositories.upsertReviewRequest(first);
      const queued = repositories.recordCiAndEnqueue(
        repository.id,
        7,
        first.headSha,
        "PASSED",
        undefined,
        autoSelfIdentity(),
        false,
        false,
        17,
        undefined,
        ciObservationPolicy(autoSelfIdentity(), ciProof.passed),
        "auto_self",
      );
      if (!queued) throw new Error("expected admitted auto-self review");
      const admitted = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id);
      database.sqlite.exec(`UPDATE repositories SET ${column} = 0 WHERE id = 'repo-1'`);
      repositories.clearReviewRequest(repository.id, 7, "scheduling_visibility", first.headSha, "auto_self");
      expect(
        repositories.recordCiAndEnqueue(
          repository.id,
          7,
          first.headSha,
          "PASSED",
          undefined,
          autoSelfIdentity(),
          false,
          false,
          0,
          undefined,
          ciObservationPolicy(autoSelfIdentity(), ciProof.passed),
          "auto_self",
        )?.id,
      ).toBe(queued.id);
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(admitted);
      const running = repositories.claimNextReviewJob();
      expect(running).toMatchObject({
        id: queued.id,
        requestAuthority: "auto_self",
        requestEpoch: first.requestEpoch,
        priority: 17,
      });
      if (!running?.claimToken) throw new Error("expected admitted claim after scheduling OFF");
      expect(
        repositories.requeueInterruptedReviewJob(running.id, running.claimToken, {
          phase: "operator",
          code: "claim_cancelled",
          reason: "review worker shutdown",
        }),
      ).toBeTrue();
      expect(repositories.claimNextReviewJob()).toMatchObject({
        id: queued.id,
        requestAuthority: "auto_self",
        requestEpoch: first.requestEpoch,
      });
      const next = autoSelfRequest("f".repeat(40), 8);
      repositories.upsertReviewRequest(next);
      expect(
        repositories.recordCiAndEnqueue(
          repository.id,
          8,
          next.headSha,
          "PASSED",
          undefined,
          autoSelfIdentity(next.headSha, 8),
          false,
          true,
          0,
          undefined,
          ciObservationPolicy(autoSelfIdentity(next.headSha, 8), ciProof.passed),
          "auto_self",
        ),
      ).toBeNull();
      recordCurrentCiSnapshot(repositories, repository.id, 8, next.headSha, "PASSED");
      expect(
        repositories.enqueueReviewForPassedHead(
          repository.id,
          8,
          next.headSha,
          autoSelfIdentity(next.headSha, 8),
          undefined,
          true,
          0,
          "auto_self",
        ),
      ).toBeNull();
      expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });
}

for (const [state, autoSelfReview, cleared] of [
  ["QUEUED", true, false],
  ["RUNNING", true, false],
  ["QUEUED", false, false],
  ["RUNNING", false, false],
  ["RETRY", false, false],
  ["QUEUED", false, true],
  ["RUNNING", false, true],
  ["RETRY", false, true],
] as const) {
  test(`auto-self ${state} policy replacement after restart retains exact principal, epoch and priority with scheduling ${autoSelfReview ? "ON" : "OFF"} and projection ${cleared ? "cleared before upgrade" : "visible"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-auto-self-identity-restart-"));
    const path = join(root, "parang.sqlite");
    let database = new ParangDatabase(path);
    try {
      let repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository(autoSelfRepository);
      const request = autoSelfRequest();
      repositories.upsertReviewRequest(request);
      recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        false,
        17,
        "auto_self",
      );
      if (!initial) throw new Error("expected initial auto-self admission");
      const running = state !== "QUEUED" ? repositories.claimNextReviewJob() : undefined;
      if (state !== "QUEUED" && !running?.claimToken) throw new Error("expected initial auto-self claim");
      if (state === "RETRY") expect(deferClaimedReview(repositories, running!)).toBeTrue();
      repositories.upsertRepository({ ...autoSelfRepository, autoSelfReview });
      if (cleared) {
        // Base discovery could persist this visibility-only clear while OFF,
        // before upgrade startup reconciled the canonical review identity.
        repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active");
        expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
        expect(database.sqlite.query("SELECT cleared_at, cleared_reason FROM review_requests").get()).toEqual({
          cleared_at: expect.any(String),
          cleared_reason: "Review request is no longer active",
        });
      }
      const projection = database.sqlite.query("SELECT * FROM review_requests").all();
      database.close();
      database = new ParangDatabase(path);
      repositories = new Repositories(database);
      expect(repositories.getRepository(repository.id)?.autoSelfReview).toBe(autoSelfReview);
      expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(projection);
      const nextConfigId = "f".repeat(64);
      const nextPolicyDigest = "1".repeat(64);
      expect(repositories.reconcileRepositoryPolicy(repository.id, nextConfigId, nextPolicyDigest)).toBeTrue();
      const replacement = repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha);
      expect(replacement).toMatchObject({
        state: "QUEUED",
        headSha: request.headSha,
        baseSha: reviewIdentity.baseSha,
        reviewConfigId: nextConfigId,
        policyDigest: nextPolicyDigest,
        requestAuthority: "auto_self",
        requestEpoch: request.requestEpoch,
        priority: 17,
        observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
        projectionDigest: reviewIdentity.projectionDigest,
      });
      expect(replacement!.id).not.toBe(initial.id);
      expect(replacement!.evidenceEpoch).not.toBe(initial.evidenceEpoch);
      expect(
        database.sqlite
          .query("SELECT state, completion_code, claim_token FROM review_jobs WHERE id = ?")
          .get(initial.id),
      ).toEqual({ state: "CANCELLED", completion_code: "superseded_evidence_epoch", claim_token: null });
      expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(projection);
      if (running?.claimToken) {
        expect(repositories.heartbeatReviewJob(running.id, running.claimToken)).toBe("revoked");
        expect(
          database.sqlite
            .query("SELECT state, outcome_kind, outcome_code FROM review_runs WHERE job_id = ?")
            .all(initial.id),
        ).toEqual([
          {
            state: "CANCELLED",
            outcome_kind: state === "RETRY" ? "runtime_failure" : "claim_cancelled",
            outcome_code: state === "RETRY" ? "runtime_failure" : "superseded_evidence_epoch",
          },
        ]);
      }
      expect(repositories.claimNextReviewJob()).toBeNull();
      recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
      expect(repositories.claimNextReviewJob()).toMatchObject({
        id: replacement!.id,
        requestAuthority: "auto_self",
        requestEpoch: request.requestEpoch,
        priority: 17,
      });
      // Returning to an older policy reuses its durable row but must reseal
      // evidence, rather than mistake its temporary QUEUED placeholder for a retry.
      expect(
        repositories.reconcileRepositoryPolicy(
          repository.id,
          reviewIdentity.reviewConfigId,
          reviewIdentity.policyDigest,
        ),
      ).toBeTrue();
      const returned = repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha);
      expect(returned).toMatchObject({
        id: initial.id,
        state: "QUEUED",
        reviewConfigId: reviewIdentity.reviewConfigId,
        requestAuthority: "auto_self",
        requestEpoch: request.requestEpoch,
        priority: 17,
      });
      expect(returned!.evidenceEpoch).toEqual(expect.any(String));
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: initial.id, requestAuthority: "auto_self" });
      expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(projection);
      if (cleared) {
        expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
        const fresh = autoSelfRequest("9".repeat(40), 8);
        repositories.upsertReviewRequest(fresh);
        repositories.clearReviewRequest(repository.id, 8, "Review request is no longer active");
        recordCurrentCiSnapshot(repositories, repository.id, 8, fresh.headSha, "PASSED");
        for (const scheduling of [false, true]) {
          repositories.upsertRepository({ ...autoSelfRepository, autoSelfReview: scheduling });
          expect(
            repositories.enqueueReviewForPassedHead(
              repository.id,
              8,
              fresh.headSha,
              autoSelfIdentity(fresh.headSha, 8),
              undefined,
              true,
              0,
              "auto_self",
            ),
          ).toBeNull();
        }
        repositories.upsertRepository({ ...autoSelfRepository, autoSelfReview: false });
        expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
        expect(database.sqlite.query("SELECT * FROM review_requests WHERE pull_request_number = 7").all()).toEqual(
          projection,
        );
        expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 2 });
      }
      if (!autoSelfReview && !cleared) {
        // A successor head is new work, not a continuation of this admitted epoch.
        const next = autoSelfRequest("9".repeat(40));
        repositories.upsertReviewRequest(next);
        expect(
          repositories.recordCiAndEnqueue(
            repository.id,
            7,
            next.headSha,
            "PASSED",
            undefined,
            autoSelfIdentity(next.headSha),
            false,
            true,
            0,
            undefined,
            ciObservationPolicy(autoSelfIdentity(next.headSha), ciProof.passed),
            "auto_self",
          ),
        ).toBeNull();
        expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 2 });
      }
    } finally {
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("auto-self identity recovery with scheduling OFF uses the admitted source, not an older destination's manual authority", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(autoSelfRepository);
    const request = autoSelfRequest();
    repositories.upsertReviewRequest(request);
    recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
    const manual = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      request.headSha,
      { ...reviewIdentity, requestEpoch: "2026-11-01T00:00:00.000Z" },
      undefined,
      false,
      17,
      "manual",
    );
    if (!manual) throw new Error("expected historical manual admission");
    const nextConfigId = "f".repeat(64);
    const nextPolicyDigest = "1".repeat(64);
    expect(repositories.reconcileRepositoryPolicy(repository.id, nextConfigId, nextPolicyDigest)).toBeTrue();
    recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected successor manual claim");
    repositories.cancelReviewJob(running.id, running.claimToken, "pull_request_draft");
    const admitted = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      request.headSha,
      { ...autoSelfIdentity(), reviewConfigId: nextConfigId, policyDigest: nextPolicyDigest },
      undefined,
      true,
      17,
      "auto_self",
    );
    expect(admitted).toMatchObject({
      state: "QUEUED",
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
    });
    repositories.upsertRepository({
      ...autoSelfRepository,
      autoSelfReview: false,
      reviewConfigId: nextConfigId,
      policyDigest: nextPolicyDigest,
    });
    expect(
      repositories.reconcileRepositoryPolicy(repository.id, reviewIdentity.reviewConfigId, reviewIdentity.policyDigest),
    ).toBeTrue();
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toMatchObject({
      id: manual.id,
      state: "QUEUED",
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
    });
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: manual.id,
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
    });
  } finally {
    database.close();
  }
});

test("auto-self identity recovery with scheduling OFF never rewrites a completed destination", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(autoSelfRepository);
    const request = autoSelfRequest();
    repositories.upsertReviewRequest(request);
    recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
    const initial = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      request.headSha,
      autoSelfIdentity(),
      undefined,
      false,
      17,
      "auto_self",
    );
    if (!initial) throw new Error("expected initial auto-self admission");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected initial auto-self claim");
    repositories.completeReviewJob(running.id, running.claimToken, "APPROVED", { reason: "analysis completed" });
    const completed = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(initial.id);
    const completedRuns = database.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").all(initial.id);
    const nextConfigId = "f".repeat(64);
    const nextPolicyDigest = "1".repeat(64);
    repositories.upsertRepository({
      ...autoSelfRepository,
      reviewConfigId: nextConfigId,
      policyDigest: nextPolicyDigest,
    });
    const replacement = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      request.headSha,
      { ...autoSelfIdentity(), reviewConfigId: nextConfigId, policyDigest: nextPolicyDigest },
      undefined,
      false,
      17,
      "auto_self",
    );
    if (!replacement) throw new Error("expected successor identity admission");
    repositories.upsertRepository({
      ...autoSelfRepository,
      autoSelfReview: false,
      reviewConfigId: nextConfigId,
      policyDigest: nextPolicyDigest,
    });
    expect(
      repositories.reconcileRepositoryPolicy(repository.id, reviewIdentity.reviewConfigId, reviewIdentity.policyDigest),
    ).toBeTrue();
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(initial.id)).toEqual(completed);
    expect(database.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").all(initial.id)).toEqual(completedRuns);
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
    expect(
      database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(replacement.id),
    ).toEqual({ state: "CANCELLED", completion_code: "review_config_changed" });
  } finally {
    database.close();
  }
});

for (const state of ["POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED", "ABSENT"] as const) {
  test(`auto-self identity recovery with scheduling OFF preserves ${state} owner and proof history`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository(autoSelfRepository);
      const request = autoSelfRequest();
      const description = createDescriptionObservationV1({ title: "Native self review", body: "Retained description" });
      const admittedIdentity = {
        ...autoSelfIdentity(),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      };
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: request.headSha,
        baseSha: admittedIdentity.baseSha,
        observedDescriptionDigest: admittedIdentity.observedDescriptionDigest,
        projectionDigest: admittedIdentity.projectionDigest,
        projection: description.projection,
      });
      repositories.upsertReviewRequest(request);
      recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        admittedIdentity,
        undefined,
        false,
        17,
        "auto_self",
      );
      const running = repositories.claimNextReviewJob();
      if (!initial || !running?.claimToken || !running.evidenceEpoch) throw new Error("expected publication owner");
      const identity: PublicationIntentV2Identity = {
        ...admittedIdentity,
        channel: "review",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: request.headSha,
        verdict: "APPROVED",
        evidenceEpoch: running.evidenceEpoch,
        ciFingerprint: running.ciFingerprint!,
        policyDigest: running.policyDigest!,
        descriptionSnapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: request.headSha,
          ...admittedIdentity,
        }),
      };
      const body = `historical auto-self proof\n${publicationMarkerV2(identity)}`;
      const publisher = { publisherUserId: autoSelfPrincipal.userId, publisherHost: autoSelfPrincipal.host };
      const action = repositories.materializePublicationIntentV2({
        ...identity,
        ...publisher,
        publisherLogin: "reviewer",
        body,
        nativeAuthority: {
          jobId: running.id,
          jobClaimToken: running.claimToken,
          sourceSnapshotDigest: "2".repeat(64),
          acceptedSynthesisDigest: "3".repeat(64),
          bodyDigest: publicationBodyDigestV2(body),
        },
      });
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
        jobId: running.id,
        jobEpoch: running.evidenceEpoch,
        jobClaimToken: running.claimToken,
      });
      if (!reservation) throw new Error("expected exact native publication reservation");
      repositories.upsertRepository({ ...autoSelfRepository, autoSelfReview: false });
      expect(
        repositories.fencePublicationV2({
          ...action,
          ...publisher,
          actionKey: publicationActionKeyV2(identity),
          bodyDigest: publicationBodyDigestV2(body),
          claimToken: reservation.claimToken,
          target: "pr_comment",
        }),
      ).toBeTrue();
      database.sqlite.query("UPDATE action_reservations SET state = ? WHERE id = ?").run(state, action.actionId);
      const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
      const runs = database.sqlite.query("SELECT * FROM review_runs").all();
      const actions = database.sqlite.query("SELECT * FROM action_reservations").all();
      const intents = database.sqlite.query("SELECT * FROM review_publication_intents").all();
      expect(repositories.reconcileRepositoryPolicy(repository.id, "f".repeat(64), "1".repeat(64))).toBeTrue();
      expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
      expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
      expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual(actions);
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual(intents);
    } finally {
      database.close();
    }
  });
}

for (const column of ["enabled", "listed"] as const) {
  test(`auto-self policy replacement back to an old identity cannot bypass ${column} OFF as a retry`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository(autoSelfRepository);
      const request = autoSelfRequest();
      repositories.upsertReviewRequest(request);
      recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        false,
        17,
        "auto_self",
      );
      if (!initial) throw new Error("expected initial auto-self admission");
      expect(repositories.reconcileRepositoryPolicy(repository.id, "f".repeat(64), "1".repeat(64))).toBeTrue();
      const replacement = repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha);
      if (!replacement) throw new Error("expected ON policy replacement");
      const retired = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(initial.id);
      database.sqlite.exec(`UPDATE repositories SET ${column} = 0, auto_self_review = 0`);
      expect(
        repositories.reconcileRepositoryPolicy(
          repository.id,
          reviewIdentity.reviewConfigId,
          reviewIdentity.policyDigest,
        ),
      ).toBeTrue();
      expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(initial.id)).toEqual(retired);
      expect(
        database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(replacement.id),
      ).toEqual({ state: "CANCELLED", completion_code: "review_config_changed" });
      expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 2 });
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      database.close();
    }
  });
}

for (const column of ["enabled", "listed"] as const) {
  for (const running of [false, true]) {
    test(`startup rotates the pre-observation-contract identity and continues exact ${column} OFF auto-self running=${running} only with fresh passing CI`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        markLocalReady(repositories);
        const policyDigest = gjcReviewPolicyDigest();
        // Reproduce the actual canonical identity before the observation contract
        // marker, including ciSource, rather than seeding an arbitrary old hash.
        const preMarkerConfigId = preMarkerReviewConfigId;
        repositories.upsertRepository({ ...autoSelfRepository, reviewConfigId: preMarkerConfigId, policyDigest });
        const request = autoSelfRequest();
        repositories.upsertReviewRequest(request);
        recordCurrentCiSnapshot(
          repositories,
          repository.id,
          7,
          request.headSha,
          "PASSED",
          undefined,
          false,
          undefined,
          {
            reviewConfigId: preMarkerConfigId,
            policyDigest,
          },
        );
        const initial = repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          request.headSha,
          { ...autoSelfIdentity(), reviewConfigId: preMarkerConfigId, policyDigest },
          undefined,
          false,
          17,
          "auto_self",
        );
        if (!initial) throw new Error("expected initial auto-self admission");
        const claim = running ? repositories.claimNextReviewJob() : undefined;
        if (running && !claim?.claimToken) throw new Error("expected source claim");
        database.sqlite.exec(`UPDATE repositories SET ${column} = 0, auto_self_review = 0`);
        repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active");
        const projection = database.sqlite.query("SELECT * FROM review_requests").all();
        const snapshots = database.sqlite.query("SELECT * FROM ci_snapshots").all();
        const target = policyReviewConfigId(repositories.getRepository(repository.id)!, autoSelfPrincipal.host);
        expect(target).not.toBe(preMarkerConfigId);
        expect(repositories.reconcileRepositoryPolicyAtStartup(repository.id, autoSelfPrincipal.host)).toBeTrue();
        const replacement = repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha);
        expect(replacement).toMatchObject({
          state: "QUEUED",
          reviewConfigId: target,
          policyDigest,
          priority: 17,
          requestAuthority: "auto_self",
          requestEpoch: request.requestEpoch,
          baseSha: reviewIdentity.baseSha,
          observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
          projectionDigest: reviewIdentity.projectionDigest,
        });
        expect(replacement?.id).not.toBe(initial.id);
        expect(
          database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(initial.id),
        ).toEqual({ state: "CANCELLED", completion_code: "superseded_evidence_epoch" });
        if (claim?.claimToken)
          expect(database.sqlite.query("SELECT state FROM review_runs WHERE id = ?").get(claim.claimToken)).toEqual({
            state: "CANCELLED",
          });
        expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(projection);
        expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(snapshots);
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(repositories.reconcileRepositoryPolicyAtStartup(repository.id, autoSelfPrincipal.host)).toBeFalse();
        for (const [status, ciRunning] of [
          ["FAILED", false],
          ["PENDING", false],
          ["PENDING", true],
          ["PASSED", true],
        ] as const) {
          recordCurrentCiSnapshot(
            repositories,
            repository.id,
            7,
            request.headSha,
            status,
            undefined,
            ciRunning,
            undefined,
            {
              reviewConfigId: target,
              policyDigest,
            },
          );
          expect(repositories.claimNextReviewJob()).toBeNull();
        }
        recordCurrentCiSnapshot(
          repositories,
          repository.id,
          7,
          request.headSha,
          "PASSED",
          undefined,
          false,
          undefined,
          {
            reviewConfigId: target,
            policyDigest,
          },
        );
        expect(repositories.claimNextReviewJob()).toMatchObject({ id: replacement!.id, requestAuthority: "auto_self" });
        // The scoped exception is gone; neither fresh nor forced admission can borrow it.
        const fresh = autoSelfRequest("9".repeat(40), 8);
        repositories.upsertReviewRequest(fresh);
        recordCurrentCiSnapshot(repositories, repository.id, 8, fresh.headSha, "PASSED");
        expect(
          repositories.enqueueReviewForPassedHead(
            repository.id,
            8,
            fresh.headSha,
            { ...autoSelfIdentity(fresh.headSha, 8), reviewConfigId: target, policyDigest },
            undefined,
            true,
            17,
            "auto_self",
          ),
        ).toBeNull();
        // The next ordinary policy change must still obey listed/enabled, even with the same GJC digest.
        expect(
          repositories.reconcileRepositoryPolicy(repository.id, "f".repeat(64), policyDigest, autoSelfPrincipal.host),
        ).toBeTrue();
        expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
      } finally {
        database.close();
      }
    });
  }
  for (const entrypoint of ["reconcile", "apply"] as const) {
    test(`ordinary ${entrypoint} semantic policy changes retain strict ${column} OFF cancellation with unchanged GJC`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        markLocalReady(repositories);
        const policyDigest = gjcReviewPolicyDigest();
        const sourceConfig = policyReviewConfigId(autoSelfRepository, autoSelfPrincipal.host);
        repositories.upsertRepository({ ...autoSelfRepository, reviewConfigId: sourceConfig, policyDigest });
        const request = autoSelfRequest();
        repositories.upsertReviewRequest(request);
        recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
        const initial = repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          request.headSha,
          { ...autoSelfIdentity(), reviewConfigId: sourceConfig, policyDigest },
          undefined,
          false,
          17,
          "auto_self",
        );
        if (!initial) throw new Error("expected initial auto-self admission");
        database.sqlite.exec(`UPDATE repositories SET ${column} = 0`);
        const current = repositories.getRepository(repository.id)!;
        const input = { ...current, requiredCiChecks: ["new-required-check"] };
        const target = policyReviewConfigId(input, autoSelfPrincipal.host);
        expect(target).not.toBe(sourceConfig);
        if (entrypoint === "apply") {
          expect(
            repositories.applyRepositoryPolicy(repository.id, () => ({
              input,
              nextReviewConfigId: target,
              webhookIntent: undefined,
            })),
          ).toEqual({ reviewsRequeued: false });
        } else {
          repositories.upsertRepository(input);
          expect(
            repositories.reconcileRepositoryPolicy(repository.id, target, policyDigest, autoSelfPrincipal.host),
          ).toBeTrue();
        }
        expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
        expect(
          database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(initial.id),
        ).toEqual({ state: "CANCELLED", completion_code: "review_config_changed" });
        expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
        expect(repositories.claimNextReviewJob()).toBeNull();
      } finally {
        database.close();
      }
    });
  }
}

for (const mismatch of [
  "changed_gjc",
  "missing_gjc",
  "unbound_host",
  "changed_host",
  "source_config",
  "source_digest",
  "source_seal",
  "source_base",
  "source_description",
  "principal",
  "principal_host",
  "epoch",
  "head",
  "authority",
  "Stop",
  "coverage",
  "ci_failed",
  "ci_running",
  "ci_head",
] as const) {
  test(`startup continuation cannot bypass ${mismatch} with listed/enabled OFF`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const policyDigest = gjcReviewPolicyDigest();
      const sourceIdentity = { ...autoSelfIdentity(), reviewConfigId: preMarkerReviewConfigId, policyDigest };
      repositories.upsertRepository({ ...autoSelfRepository, reviewConfigId: preMarkerReviewConfigId, policyDigest });
      const request = autoSelfRequest();
      repositories.upsertReviewRequest(request);
      recordCurrentCiSnapshot(
        repositories,
        repository.id,
        7,
        request.headSha,
        "PASSED",
        undefined,
        false,
        undefined,
        sourceIdentity,
      );
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        sourceIdentity,
        undefined,
        false,
        17,
        "auto_self",
      );
      if (!initial) throw new Error("expected initial auto-self admission");
      database.sqlite.exec("UPDATE repositories SET listed = 0, enabled = 0, auto_self_review = 0");
      if (mismatch === "changed_gjc" || mismatch === "missing_gjc") {
        database.sqlite
          .query("UPDATE repositories SET policy_digest = ?")
          .run(mismatch === "changed_gjc" ? "1".repeat(64) : null);
      } else if (mismatch === "unbound_host" || mismatch === "changed_host") {
        database.sqlite
          .query("UPDATE repositories SET github_host = ?")
          .run(mismatch === "unbound_host" ? null : "ghe.example.com");
      } else if (mismatch === "source_config") {
        database.sqlite
          .query("UPDATE review_jobs SET review_config_id = ? WHERE id = ?")
          .run("f".repeat(64), initial.id);
      } else if (mismatch === "source_digest") {
        database.sqlite.query("UPDATE review_jobs SET policy_digest = ? WHERE id = ?").run("1".repeat(64), initial.id);
      } else if (mismatch === "source_seal") {
        database.sqlite.query("UPDATE review_jobs SET evidence_epoch = ? WHERE id = ?").run("9".repeat(64), initial.id);
      } else if (mismatch === "source_base") {
        database.sqlite.query("UPDATE review_jobs SET base_sha = ? WHERE id = ?").run("9".repeat(40), initial.id);
      } else if (mismatch === "source_description") {
        database.sqlite
          .query("UPDATE review_jobs SET projection_digest = ? WHERE id = ?")
          .run("9".repeat(64), initial.id);
      } else if (mismatch === "principal") {
        database.sqlite.query("UPDATE review_requests SET auto_self_review_user_id = ?").run("98765");
      } else if (mismatch === "principal_host") {
        database.sqlite.query("UPDATE review_requests SET auto_self_review_host = ?").run("ghe.example.com");
      } else if (mismatch === "epoch") {
        database.sqlite.query("UPDATE review_requests SET request_epoch = ?").run("2026-11-01T00:00:00.000Z");
      } else if (mismatch === "head") {
        database.sqlite.query("UPDATE review_requests SET head_sha = ?").run("9".repeat(40));
      } else if (mismatch === "authority") {
        repositories.upsertReviewRequest({
          ...request,
          requestAuthority: "assignment",
          requestEpoch: "2026-11-01T00:00:00.000Z",
        });
      } else if (mismatch === "Stop") {
        expect(repositories.cancelReviewJobById(initial.id, "cancelled_by_dashboard")).toBe("cancelled");
        // Model a delayed queued writer: the durable operator Stop must still win.
        database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED' WHERE id = ?").run(initial.id);
      } else if (mismatch === "ci_failed" || mismatch === "ci_running" || mismatch === "ci_head") {
        recordCurrentCiSnapshot(
          repositories,
          repository.id,
          7,
          mismatch === "ci_head" ? "9".repeat(40) : request.headSha,
          mismatch === "ci_failed" ? "FAILED" : "PASSED",
          undefined,
          mismatch === "ci_running",
        );
      } else {
        repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: request.headSha,
          status: "RESOLVED",
          reviewState: "COMMENTED",
          verifiedCommentReview: true,
          publisherUserId: autoSelfPrincipal.userId,
          githubHost: autoSelfPrincipal.host,
          submittedAt: "2026-11-01T00:00:00.000Z",
        });
      }
      repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active");
      const projection = database.sqlite.query("SELECT * FROM review_requests").all();
      const snapshots = database.sqlite.query("SELECT * FROM ci_snapshots").all();
      const stops = database.sqlite.query("SELECT * FROM audit_log").all();
      if (mismatch === "changed_host") {
        const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
        expect(() => repositories.reconcileRepositoryPolicyAtStartup(repository.id, autoSelfPrincipal.host)).toThrow(
          "is bound to GitHub host",
        );
        expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
        // A failed startup must restore the private scope too.
        database.sqlite.query("UPDATE repositories SET github_host = ?").run(autoSelfPrincipal.host);
        expect(
          repositories.reconcileRepositoryPolicy(repository.id, "f".repeat(64), policyDigest, autoSelfPrincipal.host),
        ).toBeTrue();
      } else {
        expect(repositories.reconcileRepositoryPolicyAtStartup(repository.id, autoSelfPrincipal.host)).toBeTrue();
      }
      expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
      expect(
        database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(initial.id),
      ).toEqual({ state: "CANCELLED", completion_code: "review_config_changed" });
      expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
      expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(projection);
      expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(snapshots);
      expect(database.sqlite.query("SELECT * FROM audit_log").all()).toEqual(stops);
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      database.close();
    }
  });
}

test("startup continuation preserves terminal destination history rather than reopening it", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const policyDigest = gjcReviewPolicyDigest();
    const sourceIdentity = { ...autoSelfIdentity(), reviewConfigId: preMarkerReviewConfigId, policyDigest };
    repositories.upsertRepository({ ...autoSelfRepository, reviewConfigId: preMarkerReviewConfigId, policyDigest });
    const request = autoSelfRequest();
    repositories.upsertReviewRequest(request);
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      7,
      request.headSha,
      "PASSED",
      undefined,
      false,
      undefined,
      sourceIdentity,
    );
    const initial = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      request.headSha,
      sourceIdentity,
      undefined,
      false,
      17,
      "auto_self",
    );
    if (!initial) throw new Error("expected initial auto-self admission");
    const target = policyReviewConfigId(repositories.getRepository(repository.id)!, autoSelfPrincipal.host);
    expect(
      repositories.reconcileRepositoryPolicy(repository.id, target, policyDigest, autoSelfPrincipal.host),
    ).toBeTrue();
    recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED", undefined, false, undefined, {
      reviewConfigId: target,
      policyDigest,
    });
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected destination claim");
    repositories.failReviewJob(running.id, running.claimToken, "terminal destination failure");
    const terminal = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id);
    const runs = database.sqlite.query("SELECT * FROM review_runs").all();
    expect(
      repositories.reconcileRepositoryPolicy(
        repository.id,
        preMarkerReviewConfigId,
        policyDigest,
        autoSelfPrincipal.host,
      ),
    ).toBeTrue();
    // A genuinely new CI authorization admits a live source under A; B's failed row stays sealed.
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      7,
      request.headSha,
      "PASSED",
      undefined,
      false,
      "8".repeat(64),
    );
    const source = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      request.headSha,
      sourceIdentity,
      undefined,
      false,
      17,
      "auto_self",
    );
    if (source?.state !== "QUEUED") throw new Error("expected fresh source admission");
    database.sqlite.exec("UPDATE repositories SET listed = 0, enabled = 0, auto_self_review = 0");
    expect(repositories.reconcileRepositoryPolicyAtStartup(repository.id, autoSelfPrincipal.host)).toBeTrue();
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id)).toEqual(terminal);
    expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(source.id)).toEqual(
      { state: "CANCELLED", completion_code: "review_config_changed" },
    );
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 2 });
  } finally {
    database.close();
  }
});

for (const reason of ["pull_request_closed", "pull_request_draft", "cancelled_by_dashboard"] as const) {
  test(`startup with unchanged GJC never revives terminal ${reason} history`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const policyDigest = gjcReviewPolicyDigest();
      const sourceIdentity = { ...autoSelfIdentity(), reviewConfigId: preMarkerReviewConfigId, policyDigest };
      repositories.upsertRepository({ ...autoSelfRepository, reviewConfigId: preMarkerReviewConfigId, policyDigest });
      const request = autoSelfRequest();
      repositories.upsertReviewRequest(request);
      recordCurrentCiSnapshot(
        repositories,
        repository.id,
        7,
        request.headSha,
        "PASSED",
        undefined,
        false,
        undefined,
        sourceIdentity,
      );
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        sourceIdentity,
        undefined,
        false,
        17,
        "auto_self",
      );
      const running = repositories.claimNextReviewJob();
      if (!initial || !running?.claimToken) throw new Error("expected auto-self claim");
      if (reason === "cancelled_by_dashboard")
        expect(repositories.cancelReviewJobById(running.id, reason)).toBe("cancelled");
      else repositories.cancelReviewJob(running.id, running.claimToken, reason);
      database.sqlite.exec("UPDATE repositories SET listed = 0, enabled = 0, auto_self_review = 0");
      repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active");
      const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
      const runs = database.sqlite.query("SELECT * FROM review_runs").all();
      const stops = database.sqlite.query("SELECT * FROM audit_log").all();
      const projection = database.sqlite.query("SELECT * FROM review_requests").all();
      expect(repositories.reconcileRepositoryPolicyAtStartup(repository.id, autoSelfPrincipal.host)).toBeTrue();
      expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
      expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
      expect(database.sqlite.query("SELECT * FROM audit_log").all()).toEqual(stops);
      expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(projection);
    } finally {
      database.close();
    }
  });
}

for (const running of [false, true]) {
  test(`auto-self policy replacement obeys newly required CI and running=${running}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository({ ...autoSelfRepository, requirePassedCi: false });
      const request = autoSelfRequest();
      repositories.upsertReviewRequest(request);
      recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "FAILED");
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        false,
        17,
        "auto_self",
      );
      if (!initial) throw new Error("expected CI-optional auto-self admission");
      if (running) recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED", undefined, true);
      const nextConfigId = "f".repeat(64);
      const nextPolicyDigest = "1".repeat(64);
      expect(
        repositories.applyRepositoryPolicy(repository.id, (current) => ({
          input: { ...current, autoSelfReview: false, requirePassedCi: true, policyDigest: nextPolicyDigest },
          nextReviewConfigId: nextConfigId,
          webhookIntent: undefined,
        })),
      ).toEqual({ reviewsRequeued: false });
      expect(repositories.getRepository(repository.id)).toMatchObject({
        reviewConfigId: nextConfigId,
        policyDigest: nextPolicyDigest,
        requirePassedCi: true,
      });
      expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
      expect(
        database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(initial.id),
      ).toEqual({ state: "CANCELLED", completion_code: "review_config_changed" });
      expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
      expect(repositories.claimNextReviewJob()).toBeNull();
      repositories.upsertRepository({
        ...repositories.getRepository(repository.id)!,
        autoSelfReview: true,
      });
      const admitted = repositories.recordCiAndEnqueue(
        repository.id,
        7,
        request.headSha,
        "PASSED",
        undefined,
        { ...autoSelfIdentity(), reviewConfigId: nextConfigId, policyDigest: nextPolicyDigest },
        false,
        false,
        17,
        undefined,
        ciObservationPolicy({ reviewConfigId: nextConfigId, policyDigest: nextPolicyDigest }, ciProof.passed),
        "auto_self",
      );
      expect(admitted).toMatchObject({
        state: "QUEUED",
        reviewConfigId: nextConfigId,
        requestAuthority: "auto_self",
        requestEpoch: request.requestEpoch,
      });
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: admitted!.id, requestAuthority: "auto_self" });
    } finally {
      database.close();
    }
  });
}

for (const mismatch of [
  "authority",
  "principal",
  "epoch",
  "head",
  "source",
  "host",
  "enabled",
  "listed",
  "coverage",
] as const) {
  test(`auto-self policy replacement with scheduling OFF and cleared projection rejects durable ${mismatch} mismatch instead of inventing evidence`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository(autoSelfRepository);
      const request = autoSelfRequest();
      repositories.upsertReviewRequest(request);
      recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        false,
        17,
        "auto_self",
      );
      if (!initial) throw new Error("expected initial auto-self admission");
      repositories.upsertRepository({ ...autoSelfRepository, autoSelfReview: false });
      if (mismatch === "host") {
        database.sqlite.exec("UPDATE repositories SET github_host = 'ghe.example.com'");
      } else if (mismatch === "coverage") {
        repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: request.headSha,
          status: "RESOLVED",
          reviewState: "COMMENTED",
          verifiedCommentReview: true,
          publisherUserId: autoSelfPrincipal.userId,
          githubHost: autoSelfPrincipal.host,
          submittedAt: "2026-11-01T00:00:00.000Z",
        });
      } else if (mismatch === "epoch") {
        database.sqlite.query("UPDATE review_requests SET request_epoch = ?").run("2026-11-01T00:00:00.000Z");
      } else if (mismatch === "head") {
        database.sqlite.query("UPDATE review_requests SET head_sha = ?").run("9".repeat(40));
      } else if (mismatch === "source") {
        database.sqlite.query("UPDATE review_jobs SET evidence_epoch = NULL WHERE id = ?").run(initial.id);
      } else if (mismatch === "enabled" || mismatch === "listed") {
        database.sqlite.exec(`UPDATE repositories SET ${mismatch} = 0`);
      } else if (mismatch === "authority") {
        repositories.upsertReviewRequest({
          ...request,
          requestAuthority: "assignment",
          requestEpoch: "2026-11-01T00:00:00.000Z",
        });
      } else {
        repositories.upsertReviewRequest({
          ...request,
          autoSelfReviewUserId: "98765",
          requestEpoch: makeAutoSelfReviewEpoch({
            ...autoSelfPrincipal,
            userId: "98765",
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: request.headSha,
          }),
        });
      }
      repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active");
      expect(repositories.reconcileRepositoryPolicy(repository.id, "2".repeat(64), "3".repeat(64))).toBeTrue();
      expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
      expect(
        database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(initial.id),
      ).toEqual({ state: "CANCELLED", completion_code: "review_config_changed" });
      expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });
}

test("cleared assignment identity recovery cannot use the private auto-self continuation exception", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(autoSelfRepository);
    const request = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      source: "poll" as const,
      requestAuthority: "assignment" as const,
      requestEpoch: "2026-11-01T00:00:00.000Z",
    };
    repositories.upsertReviewRequest(request);
    recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
    const initial = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      request.headSha,
      { ...reviewIdentity, requestEpoch: request.requestEpoch },
      undefined,
      false,
      17,
      "assignment",
    );
    if (!initial) throw new Error("expected assignment admission");
    repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active");
    const projection = database.sqlite.query("SELECT * FROM review_requests").all();
    expect(repositories.reconcileRepositoryPolicy(repository.id, "f".repeat(64), "1".repeat(64))).toBeTrue();
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
    expect(
      database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(initial.id),
    ).toEqual({ state: "CANCELLED", completion_code: "review_config_changed" });
    expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(projection);
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
  } finally {
    database.close();
  }
});

for (const reason of ["pull_request_closed", "pull_request_draft", "cancelled_by_dashboard"] as const) {
  test(`auto-self cleared projection and scheduling OFF never revive ${reason} after restart and identity reconciliation`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-auto-self-cancelled-restart-"));
    const path = join(root, "parang.sqlite");
    let database = new ParangDatabase(path);
    try {
      let repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository(autoSelfRepository);
      const request = autoSelfRequest();
      repositories.upsertReviewRequest(request);
      recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        false,
        17,
        "auto_self",
      );
      const running = repositories.claimNextReviewJob();
      if (!initial || !running?.claimToken) throw new Error("expected admitted auto-self claim");
      if (reason === "cancelled_by_dashboard")
        expect(repositories.cancelReviewJobById(running.id, reason)).toBe("cancelled");
      else repositories.cancelReviewJob(running.id, running.claimToken, reason);
      repositories.upsertRepository({ ...autoSelfRepository, autoSelfReview: false });
      repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active");
      const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
      const runs = database.sqlite.query("SELECT * FROM review_runs").all();
      const projection = database.sqlite.query("SELECT * FROM review_requests").all();
      const stops = database.sqlite.query("SELECT * FROM audit_log").all();
      expect(jobs).toMatchObject([{ id: initial.id, state: "CANCELLED" }]);
      database.close();
      database = new ParangDatabase(path);
      repositories = new Repositories(database);
      expect(repositories.getRepository(repository.id)?.autoSelfReview).toBeFalse();
      const nextConfigId = "f".repeat(64);
      const nextPolicyDigest = "1".repeat(64);
      expect(repositories.reconcileRepositoryPolicy(repository.id, nextConfigId, nextPolicyDigest)).toBeTrue();
      expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
      expect(
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          request.headSha,
          { ...autoSelfIdentity(), reviewConfigId: nextConfigId, policyDigest: nextPolicyDigest },
          undefined,
          true,
          17,
          "auto_self",
        ),
      ).toBeNull();
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
      expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
      expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(projection);
      expect(database.sqlite.query("SELECT * FROM audit_log").all()).toEqual(stops);
    } finally {
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("auto-self NEW admission rejects missing, foreign, stale and cleared projection authority", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(autoSelfRepository);
    const request = autoSelfRequest();
    recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
    expect(
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        true,
        0,
        "auto_self",
      ),
    ).toBeNull();
    repositories.upsertReviewRequest(request);
    const { autoSelfReviewUserId: _unverifiedUserId, ...withoutPrincipal } = autoSelfIdentity();
    for (const identity of [
      withoutPrincipal,
      { ...autoSelfIdentity(), autoSelfReviewUserId: "98765" },
      { ...autoSelfIdentity(), autoSelfReviewHost: "ghe.example.com" },
      { ...autoSelfIdentity(), requestEpoch: "2026-10-01T00:00:00.000Z" },
      { ...autoSelfIdentity(), reviewConfigId: "f".repeat(64) },
    ])
      expect(
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          request.headSha,
          identity,
          undefined,
          true,
          0,
          "auto_self",
        ),
      ).toBeNull();
    expect(
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        true,
        0,
        "assignment",
      ),
    ).toBeNull();
    repositories.clearReviewRequest(repository.id, 7, "projection_hidden", request.headSha, "auto_self");
    expect(
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        true,
        0,
        "auto_self",
      ),
    ).toBeNull();
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("auto-self CI observation carries explicit epoch and principal, waits for running CI, and survives withdrawal", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...autoSelfRepository, requirePassedCi: true });
    const request = autoSelfRequest();
    repositories.upsertReviewRequest(request);
    repositories.clearReviewRequest(repository.id, 7, "review_request_removed", request.headSha, "assignment");
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([request]);
    const description = createDescriptionObservationV1({
      title: "Auto-self CI",
      body: "Authenticated exact-head evidence",
    });
    const observation = {
      ...request,
      ...reviewIdentity,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
      snapshotKey: makeDescriptionSnapshotKey({
        ...request,
        baseSha: reviewIdentity.baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
      ciFingerprint: "f".repeat(64),
      status: "FAILED" as const,
      reviewRequestAt: "2026-11-01T00:00:00.000Z",
    };
    expect(processCiObservation(repositories, { ...observation, running: true }).job).toBeNull();
    expect(repositories.listPendingCiObservations()).toMatchObject([
      {
        requestAuthority: "auto_self",
        requestEpoch: request.requestEpoch,
        autoSelfReviewUserId: request.autoSelfReviewUserId,
        autoSelfReviewHost: request.autoSelfReviewHost,
      },
    ]);
    const queued = processCiObservation(repositories, {
      ...observation,
      status: "PASSED",
      running: false,
      ...ciProof.passed,
    }).job;
    expect(queued).toMatchObject({
      state: "QUEUED",
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
    });
    repositories.clearReviewRequest(repository.id, 7, "projection_hidden", request.headSha, "auto_self");
    database.sqlite.exec("UPDATE repositories SET enabled = 0, listed = 0, auto_self_review = 0");
    expect(repositories.listPendingCiObservations(100, true)).toMatchObject([
      {
        requestAuthority: "auto_self",
        requestEpoch: request.requestEpoch,
      },
    ]);
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued!.id, requestAuthority: "auto_self" });
  } finally {
    database.close();
  }
});

test("explicit requestEpoch is independent from display time and chronological cleared-row guards", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const request = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      source: "poll" as const,
      requestAuthority: "assignment" as const,
      requestedAt: "2026-01-01T00:00:00.000Z",
      requestEpoch: "2026-11-01T00:00:00.000Z",
    };
    repositories.upsertReviewRequest(request);
    const original = repositories.listOpenReviewRequests(repository.id)[0]!;
    const { requestEpoch: _explicitEpoch, ...rediscovered } = request;
    repositories.upsertReviewRequest(rediscovered);
    expect(repositories.listOpenReviewRequests(repository.id)[0]).toEqual(original);
    repositories.upsertReviewRequest({ ...request, requestedAt: "2026-02-01T00:00:00.000Z" });
    expect(repositories.listOpenReviewRequests(repository.id)[0]).toEqual(original);
    repositories.recordCompletedReviewSnapshot({
      ...request,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-11-02T00:00:00.000Z",
    });
    repositories.upsertReviewRequest({ ...request, requestedAt: "2026-12-01T00:00:00.000Z" });
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    const next = { ...request, requestEpoch: "2026-11-03T00:00:00.000Z" };
    repositories.upsertReviewRequest(next);
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([next]);
  } finally {
    database.close();
  }
});

test("implicit epochs with equal parsed milliseconds remain independent request identities", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const epochs = new Map<number, string>();
    let pair: readonly [string, string] | undefined;
    for (let number = 1; number <= 500; number += 1) {
      const epoch = makeAutoSelfReviewEpoch({
        ...autoSelfPrincipal,
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: "a".repeat(40),
      });
      const milliseconds = Date.parse(epoch);
      expect(Number.isFinite(milliseconds)).toBeTrue();
      const previous = epochs.get(milliseconds);
      if (previous !== undefined) {
        pair = [previous, epoch];
        break;
      }
      epochs.set(milliseconds, epoch);
    }
    if (!pair) throw new Error("expected deterministic submillisecond identity collision");
    expect(pair[0]).not.toBe(pair[1]);
    expect(Date.parse(pair[0])).toBe(Date.parse(pair[1]));
    const request = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      source: "poll" as const,
      requestAuthority: "assignment" as const,
      requestEpoch: pair[0],
    };
    repositories.upsertReviewRequest(request);
    repositories.recordCompletedReviewSnapshot({
      ...request,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-11-02T00:00:00.000Z",
    });
    repositories.upsertReviewRequest(request);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    repositories.upsertReviewRequest({ ...request, requestEpoch: pair[1] });
    expect(repositories.listOpenReviewRequests(repository.id)[0]?.requestEpoch).toBe(pair[1]);
  } finally {
    database.close();
  }
});

test("auto-self retained COMMENT coverage requires exact positive principal/host/head history and never gates requested review", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(autoSelfRepository);
    const request = autoSelfRequest();
    const completion = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: request.headSha,
      status: "RESOLVED" as const,
      reviewState: "COMMENTED" as const,
      verifiedCommentReview: true,
      publisherUserId: autoSelfPrincipal.userId,
      githubHost: autoSelfPrincipal.host,
      submittedAt: "2026-10-01T00:00:00.000Z",
    };
    const { publisherUserId: _unverifiedPublisher, githubHost: _unverifiedHost, ...withoutPrincipal } = completion;
    for (const candidate of [
      withoutPrincipal,
      { ...completion, publisherUserId: "98765" },
      { ...completion, githubHost: "ghe.example.com" },
      { ...completion, verifiedCommentReview: false },
      { ...completion, reviewState: "APPROVED" as const },
      { ...completion, submittedAt: "not-a-time" },
      { ...completion, headSha: "b".repeat(40) },
    ]) {
      repositories.recordCompletedReviewSnapshot(candidate);
      expect(repositories.hasAutoSelfReviewCoverage(repository.id, 7, request.headSha, autoSelfPrincipal)).toBeFalse();
    }
    repositories.recordCompletedReviewSnapshot(completion);
    repositories.recordCompletedReviewSnapshot({ ...completion, headSha: "b".repeat(40) });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: request.headSha,
      status: "STALE",
      staleReason: "dismissed",
    });
    expect(
      repositories.hasAutoSelfReviewCoverage(repository.id, 7, request.headSha.toUpperCase(), autoSelfPrincipal),
    ).toBeTrue();
    expect(repositories.hasAutoSelfReviewCoverage(repository.id, 7, "c".repeat(40), autoSelfPrincipal)).toBeFalse();
    repositories.upsertReviewRequest(request);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "PASSED");
    expect(
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        autoSelfIdentity(),
        undefined,
        true,
        0,
        "auto_self",
      ),
    ).toBeNull();
    const requested = { ...request, requestAuthority: "assignment" as const, requestEpoch: "2026-11-03T00:00:00.000Z" };
    repositories.upsertReviewRequest(requested);
    expect(
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        request.headSha,
        { ...reviewIdentity, requestEpoch: requested.requestEpoch },
        undefined,
        false,
        0,
        "assignment",
      ),
    ).toMatchObject({ requestAuthority: "assignment", state: "QUEUED" });
  } finally {
    database.close();
  }
});

test("auto-self description replacement is a NEW admission, while a claimed description keeps admitted identity after OFF", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(autoSelfRepository);
    const request = autoSelfRequest();
    repositories.upsertReviewRequest(request);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      request.headSha,
      "PASSED",
      undefined,
      autoSelfIdentity(),
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(autoSelfIdentity(), ciProof.passed),
      "auto_self",
    );
    if (!queued) throw new Error("expected auto-self queue");
    const edit = {
      ...request,
      ...autoSelfIdentity(),
      observedDescriptionDigest: "f".repeat(64),
      projectionDigest: "1".repeat(64),
      status: "PASSED" as const,
      ...ciProof.passed,
    };
    const assignment = {
      ...request,
      requestAuthority: "assignment" as const,
      requestEpoch: "2026-11-01T00:00:00.000Z",
    };
    repositories.upsertReviewRequest(assignment);
    expect(repositories.reconcileAutomaticDescriptionEdit({ ...edit, ...assignment })).toEqual({
      outcome: "not_admitted",
    });
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toMatchObject({
      id: queued.id,
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
    });
    repositories.upsertReviewRequest(request);
    database.sqlite.exec("UPDATE repositories SET auto_self_review = 0");
    expect(repositories.reconcileAutomaticDescriptionEdit(edit)).toEqual({ outcome: "not_admitted" });
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, request.headSha)).toBeUndefined();
    expect(
      database.sqlite
        .query("SELECT state, error, observed_description_digest FROM review_jobs WHERE id = ?")
        .get(queued.id),
    ).toEqual({
      state: "CANCELLED",
      error: "description_changed",
      observed_description_digest: reviewIdentity.observedDescriptionDigest,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    database.sqlite.exec("UPDATE repositories SET auto_self_review = 1");
    expect(repositories.reconcileAutomaticDescriptionEdit(edit)).toMatchObject({
      outcome: "requeued",
      job: { requestAuthority: "auto_self", requestEpoch: request.requestEpoch },
    });
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected edited auto-self claim");
    const claimed = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id);
    database.sqlite.exec("UPDATE repositories SET auto_self_review = 0, enabled = 0, listed = 0");
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        request.headSha,
        "PASSED",
        undefined,
        { ...autoSelfIdentity(), observedDescriptionDigest: "2".repeat(64), projectionDigest: "3".repeat(64) },
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(autoSelfIdentity(), ciProof.passed),
        "auto_self",
      ),
    ).toMatchObject({ id: running.id, state: "RUNNING" });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id)).toEqual(claimed);
    expect(deferClaimedReview(repositories, running)).toBeTrue();
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: running.id,
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
    });
  } finally {
    database.close();
  }
});

for (const reason of ["pull_request_draft", "pull_request_closed"] as const) {
  test(`auto-self ${reason} can bootstrap the same stable epoch when positively rediscovered ready/open`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository(autoSelfRepository);
      const request = autoSelfRequest();
      repositories.upsertReviewRequest(request);
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        request.headSha,
        "PASSED",
        undefined,
        autoSelfIdentity(),
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(autoSelfIdentity(), ciProof.passed),
        "auto_self",
      );
      const running = repositories.claimNextReviewJob();
      if (!running?.claimToken) throw new Error("expected automatic claim");
      repositories.cancelReviewJob(running.id, running.claimToken, reason);
      recordCurrentCiSnapshot(repositories, repository.id, 7, request.headSha, "CANCELLED");
      repositories.clearReviewRequest(repository.id, 7, reason, request.headSha);
      repositories.upsertReviewRequest(request);
      expect(repositories.listReviewRequestsNeedingCi(repository.id)).toMatchObject([request]);
      expect(
        repositories.recordCiAndEnqueue(
          repository.id,
          7,
          request.headSha,
          "PASSED",
          undefined,
          autoSelfIdentity(),
          false,
          false,
          0,
          undefined,
          ciObservationPolicy(autoSelfIdentity(), ciProof.passed),
          "auto_self",
        ),
      ).toMatchObject({
        id: running.id,
        state: "QUEUED",
        requestAuthority: "auto_self",
        requestEpoch: request.requestEpoch,
      });
    } finally {
      database.close();
    }
  });
}

test("auto-self replacement head needs fresh flags even after its predecessor was admitted", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(autoSelfRepository);
    const first = autoSelfRequest();
    repositories.upsertReviewRequest(first);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      first.headSha,
      "PASSED",
      undefined,
      autoSelfIdentity(),
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(autoSelfIdentity(), ciProof.passed),
      "auto_self",
    );
    const next = autoSelfRequest("f".repeat(40));
    repositories.upsertReviewRequest(next);
    database.sqlite.exec("UPDATE repositories SET auto_self_review = 0");
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        next.headSha,
        "PASSED",
        undefined,
        autoSelfIdentity(next.headSha),
        false,
        true,
        0,
        undefined,
        ciObservationPolicy(autoSelfIdentity(next.headSha), ciProof.passed),
        "auto_self",
      ),
    ).toBeNull();
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, first.headSha)).toBeUndefined();
    database.sqlite.exec("UPDATE repositories SET auto_self_review = 1");
    const replacement = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      next.headSha,
      "PASSED",
      undefined,
      autoSelfIdentity(next.headSha),
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(autoSelfIdentity(next.headSha), ciProof.passed),
      "auto_self",
    );
    expect(replacement).toMatchObject({
      headSha: next.headSha,
      requestAuthority: "auto_self",
      requestEpoch: next.requestEpoch,
    });
    expect(replacement?.id).not.toBe(queued?.id);
  } finally {
    database.close();
  }
});

test.each(["github", "slack", "discord"])("%s ingress retains immutable delivery payload identity", (source) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    let admissions = 0;
    const admit = () => ++admissions;
    expect(repositories.admitReviewIngress(source, "event-1", "payload-1", admit)).toBe(1);
    const receipt = database.sqlite.query("SELECT * FROM review_ingress").get();
    expect(repositories.admitReviewIngress(source, "event-1", "payload-1", admit)).toBeUndefined();
    expect(() => repositories.admitReviewIngress(source, "event-1", "payload-2", admit)).toThrow(
      ReviewIngressPayloadConflictError,
    );
    expect(admissions).toBe(1);
    expect(database.sqlite.query("SELECT * FROM review_ingress").all()).toEqual([receipt]);
  } finally {
    database.close();
  }
});

test("a manual receipt records the latest request and never refuses one; a refused admission rolls it back", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    let admissions = 0;
    expect(repositories.admitReviewIngress("manual", "target-head", "payload-1", () => ++admissions)).toBe(1);
    const receipt = database.sqlite.query<{ id: string }, []>("SELECT * FROM review_ingress").get();
    // The same and a changed payload are both admitted again: a manual key names a target, not a delivery.
    expect(repositories.admitReviewIngress("manual", "target-head", "payload-1", () => ++admissions)).toBe(2);
    const refusal = new Error("admission refused");
    expect(() =>
      repositories.admitReviewIngress("manual", "target-head", "payload-2", () => {
        throw refusal;
      }),
    ).toThrow(refusal);
    expect(database.sqlite.query("SELECT payload_hash FROM review_ingress").get()).toEqual({
      payload_hash: "payload-1",
    });
    expect(repositories.admitReviewIngress("manual", "target-head", "payload-2", () => ++admissions)).toBe(3);
    expect(database.sqlite.query("SELECT payload_hash FROM review_ingress").get()).toEqual({
      payload_hash: "payload-2",
    });
    expect(database.sqlite.query("SELECT id FROM review_ingress").get()).toEqual({ id: receipt?.id });
  } finally {
    database.close();
  }
});

test("a manual admission holds the writer lock; a competing request then finds the admitted review live", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-manual-ingress-contention-"));
  const path = join(root, "shared.sqlite");
  const database = new ParangDatabase(path);
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, enabled: true, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "a".repeat(40);
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      false,
      undefined,
      reviewIdentity,
    );
    const queue = (requestEpoch: string) =>
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        headSha,
        { ...reviewIdentity, requestEpoch },
        undefined,
        true,
        0,
        "manual",
      );
    expect(
      repositories.admitReviewIngress("manual", "target-head", "original", () => queue("2026-08-01T00:00:00.000Z")),
    ).toMatchObject({ state: "QUEUED", requestAuthority: "manual" });
    const old = repositories.claimNextReviewJob();
    if (!old?.claimToken) throw new Error("expected initial manual claim");
    repositories.failReviewJob(old.id, old.claimToken, "transient failure");
    const compete = () => {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `import { ParangDatabase } from ${JSON.stringify(new URL("../src/storage/database.ts", import.meta.url).href)};
         import { Repositories } from ${JSON.stringify(new URL("../src/storage/repositories.ts", import.meta.url).href)};
         const database = new ParangDatabase(process.env.PARANG_TEST_DATABASE_PATH);
         database.sqlite.exec("PRAGMA busy_timeout = 0");
         const repositories = new Repositories(database);
         const receipt = database.sqlite.query("SELECT payload_hash FROM review_ingress").get().payload_hash;
         const disposition = () => repositories.manualReviewRequestDisposition("repo-1", 7, "a".repeat(40), "b".repeat(40)).outcome;
         const preflight = disposition();
         let admissions = 0;
         let checks = 0;
         let outcome;
         try {
           outcome = repositories.admitReviewIngress("manual", "target-head", "competitor", () => {
             checks++;
             const decided = disposition();
             if (decided === "admit") admissions++;
             return decided;
           });
         } catch (error) {
           if (/^SQLITE_(BUSY|LOCKED)/.test(error.code ?? "") || /database is (locked|busy)/i.test(error.message)) outcome = "busy";
           else throw error;
         }
         console.log(JSON.stringify({ receipt, preflight, checks, admissions, outcome }));
         database.close();`,
        ],
        {
          env: { ...process.env, PARANG_TEST_DATABASE_PATH: path },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 8_000,
          killSignal: "SIGKILL",
        },
      );
      expect(child.stderr.toString()).toBe("");
      expect(child.exitCode).toBe(0);
      return JSON.parse(child.stdout.toString());
    };
    const retried = repositories.admitReviewIngress("manual", "target-head", "winner", () => {
      // The competing process sees the old terminal snapshot, but cannot decide
      // or replace the receipt while this transaction owns it.
      expect(database.sqlite.inTransaction).toBeTrue();
      expect(compete()).toEqual({ receipt: "original", preflight: "admit", checks: 0, admissions: 0, outcome: "busy" });
      return queue("2026-08-02T00:00:00.000Z");
    });
    expect(retried).toMatchObject({ id: old.id, state: "QUEUED" });
    const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
    // After the commit the competitor decides under the lock and finds the admitted review live.
    expect(compete()).toEqual({ receipt: "winner", preflight: "live", checks: 1, admissions: 0, outcome: "live" });
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
    const next = repositories.claimNextReviewJob();
    expect(next).toMatchObject({ id: old.id, state: "RUNNING" });
    expect(next?.evidenceEpoch).not.toBe(old.evidenceEpoch);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.hasLiveReviewClaim(old.id, old.claimToken)).toBeFalse();
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("schema migration v59 fail-closes admitted trees without custody", () => {
  expect(SCHEMA_VERSION).toBe(migrations.at(-1)!.version);
  expect(migrations.find((migration) => migration.version === 78)?.sql).toContain("controller_worktree_custody_v1");
  expect(migrations.find((migration) => migration.version === 53)?.sql).toContain("review_tree_snapshot_blobs_v1");
  expect(migrations.find((migration) => migration.version === 54)?.sql).toContain("legacy_custody_unknown");
  expect(migrations.find((migration) => migration.version === 55)?.sql).toContain("snapshot custody quota exceeded");
  expect(migrations.find((migration) => migration.version === 72)?.sql).toContain("attempt BETWEEN 1 AND 10");
  expect(migrations.find((migration) => migration.version === 59)?.sql).toContain("admitted_launch_material_absent");
  expect(migrations.find((migration) => migration.version === 56)?.sql).toContain(
    "review_tree_state_custody_receipts_v1",
  );
  expect(migrations.find((migration) => migration.version === 57)?.sql).toContain("review_tree_superseded_launches_v1");
  expect(migrations.find((migration) => migration.version === 58)?.sql).toContain("final_evidence_digest v2");
});

test("failed dashboard projection offers the operator retry and is scoped by resolved and newer evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      id: "retry-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const headSha = "a".repeat(40);
    const queued = repositories.recordCiAndEnqueue(
      configured.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!queued) throw new Error("review job was not queued");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("review job was not claimed");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "transient lane failure");
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ id: claimed.id }]);
    expect(repositories.dashboardStatus().jobs[0]).toMatchObject({ retryable: true });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-21T00:00:00.000Z",
    });
    expect(repositories.dashboardStatus().jobs.some((job) => job.id === claimed.id)).toBeFalse();
    const secondHead = "b".repeat(40);
    repositories.recordCiAndEnqueue(
      configured.id,
      7,
      secondHead,
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    expect(repositories.dashboardStatus().jobs.some((job) => job.id === claimed.id)).toBeFalse();
  } finally {
    database.close();
  }
});

test("#5050 fenced owner epoch A is terminal while owner epoch B remains independently admissible", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      id: "reconcile-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: "9".repeat(64),
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const headSha = "c".repeat(40);
    const requestA = "2026-08-29T08:00:00.000Z";
    const observationA = createDescriptionObservationV1({ title: "Epoch A", body: "first authority" });
    const descriptionA = makeDescriptionSnapshotKey({
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      baseSha: reviewIdentity.baseSha,
      observedDescriptionDigest: observationA.observedDescriptionDigest,
    });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      baseSha: reviewIdentity.baseSha,
      observedDescriptionDigest: observationA.observedDescriptionDigest,
      projectionDigest: observationA.projection.projectionDigest,
      projection: observationA.projection,
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      source: "poll",
      requestedAt: requestA,
    });
    const queued = repositories.recordCiAndEnqueue(
      configured.id,
      8,
      headSha,
      "PASSED",
      undefined,
      {
        ...reviewIdentity,
        policyDigest: configured.policyDigest,
        observedDescriptionDigest: observationA.observedDescriptionDigest,
        projectionDigest: observationA.projection.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(
        { reviewConfigId: reviewIdentity.reviewConfigId, policyDigest: configured.policyDigest },
        ciProof.passed,
      ),
    );
    if (!queued) throw new Error("review job was not queued");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("review job was not claimed");
    const identity = (
      evidenceEpoch: string,
      requestEpoch: string,
      observedDescriptionDigest: string,
      projectionDigest: string,
      descriptionSnapshotKey: string,
    ): PublicationIntentV2Identity => ({
      channel: "ci_failure",
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      baseSha: reviewIdentity.baseSha,
      verdict: "APPROVED",
      evidenceEpoch,
      requestEpoch,
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: configured.policyDigest,
      observedDescriptionDigest,
      projectionDigest,
      descriptionSnapshotKey,
    });
    const epochA = identity(
      claimed.evidenceEpoch!,
      requestA,
      observationA.observedDescriptionDigest,
      observationA.projection.projectionDigest,
      descriptionA,
    );
    const bodyA = `epoch A\n${publicationMarkerV2(epochA)}`;
    database.sqlite.exec("UPDATE repositories SET github_host = 'github.com'");
    const actionA = repositories.materializePublicationIntentV2({ ...epochA, ...publisherIdentity, body: bodyA });
    const reservationA = repositories.reservePublicationIntentV2(actionA.intentId, actionA.actionId, {
      jobId: claimed.id,
      jobEpoch: claimed.evidenceEpoch!,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservationA) throw new Error("expected owner epoch A reservation");
    expect(
      database.sqlite
        .query<{ owner_claim_token: string }, [string]>(
          "SELECT owner_claim_token FROM action_reservations WHERE id = ?",
        )
        .get(actionA.actionId),
    ).toEqual({ owner_claim_token: claimed.claimToken });
    database.sqlite
      .query("UPDATE review_jobs SET claim_token = ? WHERE id = ?")
      .run("reclaimed-worker-token", claimed.id);
    expect(
      repositories.fencePublicationV2({
        ...actionA,
        ...publisherIdentity,
        actionKey: publicationActionKeyV2(epochA),
        bodyDigest: publicationBodyDigestV2(bodyA),
        claimToken: reservationA.claimToken,
        target: "formal_review",
      }),
    ).toBeFalse();
    database.sqlite.query("UPDATE review_jobs SET claim_token = ? WHERE id = ?").run(claimed.claimToken, claimed.id);
    expect(
      repositories.fencePublicationV2({
        ...actionA,
        ...publisherIdentity,
        actionKey: publicationActionKeyV2(epochA),
        bodyDigest: publicationBodyDigestV2(bodyA),
        claimToken: reservationA.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(repositories.markPublicationPostAmbiguousV2(actionA.intentId, actionA.actionId, "formal_review")).toBeTrue();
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
    expect(
      repositories.reservePublicationIntentV2(actionA.intentId, actionA.actionId, {
        jobId: claimed.id,
        jobEpoch: claimed.evidenceEpoch!,
        jobClaimToken: claimed.claimToken,
      }),
    ).toBeNull();
    repositories.failReviewJob(claimed.id, claimed.claimToken, "epoch A terminal");
    const requestB = "2026-08-29T08:01:00.000Z";
    const observationB = createDescriptionObservationV1({ title: "Epoch B", body: "new authority" });
    const descriptionB = makeDescriptionSnapshotKey({
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      baseSha: reviewIdentity.baseSha,
      observedDescriptionDigest: observationB.observedDescriptionDigest,
    });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      baseSha: reviewIdentity.baseSha,
      observedDescriptionDigest: observationB.observedDescriptionDigest,
      projectionDigest: observationB.projection.projectionDigest,
      projection: observationB.projection,
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      source: "poll",
      requestedAt: requestB,
    });
    repositories.recordCiAndEnqueue(
      configured.id,
      8,
      headSha,
      "PASSED",
      undefined,
      {
        ...reviewIdentity,
        policyDigest: configured.policyDigest,
        observedDescriptionDigest: observationB.observedDescriptionDigest,
        projectionDigest: observationB.projection.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(
        { reviewConfigId: reviewIdentity.reviewConfigId, policyDigest: configured.policyDigest },
        ciProof.passed,
      ),
    );
    const claimedB = repositories.claimNextReviewJob();
    if (!claimedB?.claimToken) throw new Error("owner epoch B was not claimed");
    const epochB = identity(
      claimedB.evidenceEpoch!,
      requestB,
      observationB.observedDescriptionDigest,
      observationB.projection.projectionDigest,
      descriptionB,
    );
    const bodyB = `epoch B\n${publicationMarkerV2(epochB)}`;
    const actionB = repositories.materializePublicationIntentV2({ ...epochB, ...publisherIdentity, body: bodyB });
    const reservationB = repositories.reservePublicationIntentV2(actionB.intentId, actionB.actionId, {
      jobId: claimedB.id,
      jobEpoch: claimedB.evidenceEpoch!,
      jobClaimToken: claimedB.claimToken,
    });
    expect(reservationB).not.toBeNull();
    expect(actionB.identityDigest).not.toBe(actionA.identityDigest);
  } finally {
    database.close();
  }
});

test("jobless CI failure fence loses request, repository config, and policy revocation races", () => {
  for (const revoke of ["none", "request", "config", "policy"] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const configured = {
        ...repository,
        id: `ci-fence-${revoke}`,
        externalId: `ci-fence-${revoke}`,
        reviewConfigId: reviewIdentity.reviewConfigId,
        policyDigest: "9".repeat(64),
        enabled: true,
      };
      repositories.upsertRepository(configured);
      const pullRequestNumber = 90;
      const headSha = "a".repeat(40);
      const baseSha = "b".repeat(40);
      const requestEpoch = `2026-08-29T09:0${revoke === "none" ? 0 : revoke === "request" ? 1 : revoke === "config" ? 2 : 3}:00.000Z`;
      const observation = createDescriptionObservationV1({ title: "CI failed", body: revoke });
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: configured.id,
        pullRequestNumber,
        headSha,
        baseSha,
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projection.projectionDigest,
        projection: observation.projection,
      });
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: configured.id,
        pullRequestNumber,
        headSha,
        source: "poll",
        requestedAt: requestEpoch,
      });
      const snapshotId = recordCurrentCiSnapshot(
        repositories,
        configured.id,
        pullRequestNumber,
        headSha,
        "FAILED",
        undefined,
        false,
        `authorization-${revoke}`,
      );
      const ciFingerprint = database.sqlite
        .query<{ authorization_fingerprint: string }, [string]>(
          "SELECT authorization_fingerprint FROM ci_snapshots WHERE id = ?",
        )
        .get(snapshotId)!.authorization_fingerprint;
      const descriptionSnapshotKey = makeDescriptionSnapshotKey({
        repositoryId: configured.id,
        pullRequestNumber,
        headSha,
        baseSha,
        observedDescriptionDigest: observation.observedDescriptionDigest,
      });
      const identity: PublicationIntentV2Identity = {
        channel: "ci_failure",
        repositoryId: configured.id,
        pullRequestNumber,
        headSha,
        baseSha,
        verdict: "CHANGES_REQUESTED",
        evidenceEpoch: "8".repeat(64),
        requestEpoch,
        ciFingerprint,
        reviewConfigId: configured.reviewConfigId,
        policyDigest: configured.policyDigest,
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projection.projectionDigest,
        descriptionSnapshotKey,
      };
      const body = `CI failure\n${publicationMarkerV2(identity)}`;
      database.sqlite.exec("UPDATE repositories SET github_host = 'github.com'");
      const action = repositories.materializePublicationIntentV2({ ...identity, ...publisherIdentity, body });
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId);
      if (!reservation) throw new Error("expected jobless CI reservation");
      if (revoke === "request")
        database.sqlite
          .query(
            "UPDATE review_requests SET cleared_at = ?, cleared_reason = 'test' WHERE repository_id = ? AND pull_request_number = ?",
          )
          .run(new Date().toISOString(), configured.id, pullRequestNumber);
      else if (revoke === "config")
        database.sqlite
          .query("UPDATE repositories SET review_config_id = ? WHERE id = ?")
          .run("7".repeat(64), configured.id);
      else if (revoke === "policy")
        database.sqlite
          .query("UPDATE repositories SET policy_digest = ? WHERE id = ?")
          .run("6".repeat(64), configured.id);
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(identity),
          ...publisherIdentity,
          bodyDigest: publicationBodyDigestV2(body),
          claimToken: reservation.claimToken,
          target: "pr_comment",
        }),
      ).toBe(revoke === "none");
    } finally {
      database.close();
    }
  }
});

test("CI schedules only a passed current head and delivery recording is idempotent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const deliveryClaim = repositories.claimWebhookDelivery("github", "delivery-1", "digest-a");
    expect(deliveryClaim).not.toBeNull();
    if (deliveryClaim === null) throw new Error("delivery claim was not acquired");
    repositories.markWebhookProcessed("delivery-1", deliveryClaim);
    expect(repositories.claimWebhookDelivery("github", "delivery-1", "digest-a")).toBeNull();
    expect(() => repositories.claimWebhookDelivery("github", "delivery-1", "digest-b")).toThrow(DeliverySecurityError);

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
    database.sqlite
      .query(
        "UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
      )
      .run("2000-01-01T00:00:00.000Z", repository.id, 7, "old-head");
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "current-head",
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    expect(job?.state).toBe("QUEUED");
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        "current-head",
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(reviewIdentity, ciProof.passed),
      )?.id,
    ).toBe(job?.id);
    recordCurrentCiSnapshot(repositories, repository.id, 7, "new-head", "PENDING");
    database.sqlite
      .query(
        "UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
      )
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
    markLocalReady(repositories);
    const head = "a".repeat(40);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    expect(repositories.listRepositories()).toEqual([
      {
        ...repository,
        enabled: true,
        listed: true,
        managed: true,
        managementRevision: 0,
        ciPolicyRevision: 0,
        ciEnforcementGeneration: 0,
        prNotices: true,
        useWebhook: false,
        ciSource: "rest_check_runs",
        webhookState: "disabled",
        webhookAttempts: 0,
        requirePassedCi: false,
        requiredCiChecks: [],
        autoSelfReview: true,
      },
    ]);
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
test("repository review policy persists required CI checks", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requiredCiChecks: ["unit", "lint"] });
    expect(repositories.listRepositories()).toMatchObject([{ ...repository, requiredCiChecks: ["unit", "lint"] }]);
    expect(
      database.sqlite
        .query<{ required_ci_checks: string }, [string]>("SELECT required_ci_checks FROM repositories WHERE id = ?")
        .get(repository.id),
    ).toEqual({ required_ci_checks: '["unit","lint"]' });
  } finally {
    database.close();
  }
});
test("webhook intent is durable and known-hook cleanup is idempotent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({
      ...repository,
      useWebhook: true,
      webhookId: 17,
      webhookUrl: "https://parang.example/webhook",
      webhookState: "enabled",
    });
    expect(repositories.listRepositories()[0]).toMatchObject({
      useWebhook: true,
      webhookId: 17,
      webhookState: "enabled",
    });
    expect(repositories.setUseWebhookIntent(repository.id, false)).toBe("updated");
    expect(repositories.listRepositories()[0]).toMatchObject({
      useWebhook: false,
      webhookId: 17,
      webhookState: "disabling",
    });
    expect(repositories.completeWebhookLifecycle(repository.id, false, { id: 17 })).toBeTrue();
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
    legacy.exec("PRAGMA foreign_keys = ON");
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.filter(({ version }) => version <= 108)) {
      const rewritesSchema = migration.version === 72 || migration.version === 108;
      if (rewritesSchema) legacy.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON");
      try {
        legacy.transaction(() => {
          legacy.exec(migration.sql);
          if (migration.version === 108) expect(legacy.query("PRAGMA foreign_key_check").all()).toEqual([]);
          legacy
            .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .run(migration.version, "2000-01-01T00:00:00.000Z");
        })();
      } finally {
        if (rewritesSchema) legacy.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON");
      }
    }
    expect(legacy.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 108 });
    legacy
      .query(
        "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, 1, 1, ?, ?)",
      )
      .run(
        repository.id,
        repository.externalId,
        repository.owner,
        repository.name,
        repository.defaultBranch,
        "2000-01-01T00:00:00.000Z",
        "2000-01-01T00:00:00.000Z",
      );
    legacy
      .query(
        "INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, head_sha, status, review_state, submitted_at, observed_at) VALUES (?, ?, ?, ?, 'RESOLVED', 'APPROVED', ?, ?)",
      )
      .run("snapshot-v26", repository.id, 7, "a".repeat(40), "2000-01-01T00:01:00.000Z", "2000-01-01T00:02:00.000Z");
    const repositoryBefore = legacy.query("SELECT * FROM repositories WHERE id = ?").get(repository.id);
    const snapshotBefore = legacy.query("SELECT * FROM completed_review_snapshots WHERE id = ?").get("snapshot-v26");
    expect(legacy.query("PRAGMA foreign_key_check").all()).toEqual([]);
    legacy.close();
    const migrated = new ParangDatabase(path);
    expect(migrated.sqlite.query("SELECT * FROM repositories WHERE id = ?").get(repository.id)).toEqual({
      ...(repositoryBefore as Record<string, unknown>),
      managed: 1,
      management_revision: 0,
      ci_policy_revision: 0,
      ci_enforcement_generation: 0,
    });
    expect(migrated.sqlite.query("SELECT * FROM completed_review_snapshots WHERE id = ?").get("snapshot-v26")).toEqual(
      snapshotBefore,
    );
    expect(migrated.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    expect(migrated.sqlite.query("SELECT * FROM compute_orphan_result_receipts").all()).toEqual([]);
    expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(new Repositories(migrated).listRepositories()[0]).toMatchObject({
      requiredCiChecks: [],
      useWebhook: false,
      ciSource: "rest_check_runs",
      webhookState: "disabled",
    });
    expect(
      migrated.sqlite
        .query<{ status: string }, [string]>("SELECT status FROM completed_review_snapshots WHERE id = ?")
        .get("snapshot-v26"),
    ).toEqual({ status: "RESOLVED" });
    expect(
      migrated.sqlite
        .query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1")
        .get(),
    ).toEqual({ version: SCHEMA_VERSION });
    migrated.sqlite
      .query(
        "INSERT INTO merged_review_dismissals (id, repository_id, pull_request_number, head_sha, submitted_at, dismissed_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("dismissal-v28", repository.id, 7, "a".repeat(40), "2000-01-01T00:01:00.000Z", "2000-01-01T00:03:00.000Z");
    expect(
      migrated.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM merged_review_dismissals WHERE repository_id = ?")
        .get(repository.id),
    ).toEqual({ id: "dismissal-v28" });
    migrated.sqlite.query("DELETE FROM repositories WHERE id = ?").run(repository.id);
    expect(
      migrated.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM merged_review_dismissals WHERE repository_id = ?",
        )
        .get(repository.id),
    ).toEqual({ count: 0 });
    migrated.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("review description snapshots migrate, insert idempotently, and read only bounded projections", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const observation = createDescriptionObservationV1({
      title: "Add cache",
      body: `${"x".repeat(16_384)} suffix-not-retained`,
    });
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
    const second = repositories.insertOrGetReviewDescriptionSnapshot({
      ...input,
      observedAt: "2026-08-25T00:01:00.000Z",
    });
    expect(second).toEqual(first);
    expect(
      database.sqlite
        .query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1")
        .get(),
    ).toEqual({ version: SCHEMA_VERSION });
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_description_snapshots").get(),
    ).toEqual({ count: 1 });
    const stored = database.sqlite
      .query<{ projection_json: string }, [string]>(
        "SELECT projection_json FROM review_description_snapshots WHERE repository_id = ?",
      )
      .get(repository.id);
    expect(stored?.projection_json.includes("suffix-not-retained")).toBeFalse();
    expect(() =>
      repositories.insertOrGetReviewDescriptionSnapshot({
        ...input,
        projection: {
          ...input.projection,
          title: {
            ...input.projection.title,
            text: "Different",
            retainedUtf8Bytes: 9,
            totalUtf8Bytes: 9,
            omittedUtf8Bytes: 0,
          },
        },
      }),
    ).toThrow(/digest|conflicts/);
  } finally {
    database.close();
  }
});

test("review description snapshots distinguish full-observation and retained-projection digests", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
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
    expect(
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 8,
        headSha,
        baseSha,
        observedDescriptionDigest: secondObservation.observedDescriptionDigest,
        projectionDigest: secondObservation.projection.projectionDigest,
        projection: secondObservation.projection,
      }),
    ).toMatchObject({ observedDescriptionDigest: secondObservation.observedDescriptionDigest });
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_description_snapshots").get(),
    ).toEqual({ count: 2 });
    expect(() =>
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 8,
        headSha,
        baseSha,
        observedDescriptionDigest: "not-a-digest",
        projectionDigest: firstObservation.projection.projectionDigest,
        projection: firstObservation.projection,
      }),
    ).toThrow(/digest/);
  } finally {
    database.close();
  }
});

test("description identity changes produce a distinct same-head evidence epoch and durable job identity", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "e".repeat(40);
    const firstObservation = createDescriptionObservationV1({ title: "Title", body: `${"x".repeat(16_384)} first` });
    const secondObservation = createDescriptionObservationV1({ title: "Title", body: `${"x".repeat(16_384)} second` });
    const first = repositories.recordCiAndEnqueue(
      repository.id,
      81,
      headSha,
      "PASSED",
      undefined,
      {
        ...reviewIdentity,
        observedDescriptionDigest: firstObservation.observedDescriptionDigest,
        projectionDigest: firstObservation.projection.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    const second = repositories.recordCiAndEnqueue(
      repository.id,
      81,
      headSha,
      "PASSED",
      undefined,
      {
        ...reviewIdentity,
        observedDescriptionDigest: secondObservation.observedDescriptionDigest,
        projectionDigest: secondObservation.projection.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    expect(first?.evidenceEpoch).toBeDefined();
    expect(second?.evidenceEpoch).toBeDefined();
    expect(second!.evidenceEpoch).not.toBe(first!.evidenceEpoch);
    expect(second?.observedDescriptionDigest).toBe(secondObservation.observedDescriptionDigest);
    expect(second?.projectionDigest).toBe(secondObservation.projection.projectionDigest);
    expect(
      repositories.getReviewEvidenceEpoch(repository.id, 81, headSha, {
        ...reviewIdentity,
        observedDescriptionDigest: secondObservation.observedDescriptionDigest,
        projectionDigest: secondObservation.projection.projectionDigest,
      }).digest,
    ).toBe(second!.evidenceEpoch!);
    expect(repositories.getActiveReviewJobForHead(repository.id, 81, headSha)).toMatchObject({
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "f".repeat(40);
    const legacy = repositories.recordCiAndEnqueue(
      repository.id,
      82,
      headSha,
      "PASSED",
      undefined,
      legacyReviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(legacyReviewIdentity, ciProof.passed),
    );
    expect(legacy).toBeDefined();
    expect(descriptionIdentityIsCurrent(legacy ?? {})).toBeFalse();
    expect(
      descriptionIdentityIsCurrent({ observedDescriptionDigest: "a".repeat(64), projectionDigest: "b".repeat(64) }),
    ).toBeTrue();
    expect(
      descriptionIdentityIsCurrent({ observedDescriptionDigest: "A".repeat(64), projectionDigest: "b".repeat(64) }),
    ).toBeFalse();
  } finally {
    database.close();
  }
});

test("claiming terminalizes queued jobs without a complete description identity", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      id: "legacy-claim-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(
      configured.id,
      83,
      "f".repeat(40),
      "PASSED",
      undefined,
      legacyReviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(legacyReviewIdentity, ciProof.passed),
    );
    if (!queued) throw new Error("expected an unsealed queued review job");

    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query<
          {
            state: string;
            error: string | null;
            completion_code: string | null;
            claim_token: string | null;
            lease_expires_at: string | null;
          },
          [string]
        >("SELECT state, error, completion_code, claim_token, lease_expires_at FROM review_jobs WHERE id = ?")
        .get(queued.id),
    ).toEqual({
      state: "CANCELLED",
      error: "description_changed",
      completion_code: "description_changed",
      claim_token: null,
      lease_expires_at: null,
    });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ? AND state = 'RUNNING'",
        )
        .get(queued.id),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("publication description identity rejects malformed keys and binds available exact-head context", () => {
  const observedDescriptionDigest = "a".repeat(64);
  const projectionDigest = "b".repeat(64);
  expect(
    publicationDescriptionIdentityIsCurrent({
      observedDescriptionDigest,
      projectionDigest,
      descriptionSnapshotKey: "not-a-snapshot-key",
    }),
  ).toBeFalse();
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
    markLocalReady(repositories);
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
    const descriptionSnapshotKey = makeDescriptionSnapshotKey({
      repositoryId: repository.id,
      pullRequestNumber: 83,
      headSha,
      baseSha,
      observedDescriptionDigest: observation.observedDescriptionDigest,
    });
    const identity: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: repository.id,
      pullRequestNumber: 83,
      headSha,
      baseSha,
      verdict: "APPROVED",
      evidenceEpoch: "3".repeat(64),
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: "4".repeat(64),
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review body\n${publicationMarkerV2(identity)}`;
    database.sqlite.exec("UPDATE repositories SET github_host = 'github.com'");
    const intent = repositories.materializePublicationIntentV2({ ...identity, ...publisherIdentity, body });
    expect(
      database.sqlite
        .query<
          { observed_description_digest: string; projection_digest: string; description_snapshot_key: string },
          [string]
        >(
          "SELECT observed_description_digest, projection_digest, description_snapshot_key FROM review_publication_intents WHERE id = ?",
        )
        .get(intent.intentId),
    ).toEqual({
      observed_description_digest: observation.observedDescriptionDigest,
      projection_digest: observation.projection.projectionDigest,
      description_snapshot_key: descriptionSnapshotKey,
    });

    const timestamp = new Date().toISOString();
    database.sqlite
      .query(
        "UPDATE review_publication_intents SET state = 'ACTIVE', updated_at = ? WHERE id = ? AND identity_digest = ?",
      )
      .run(timestamp, intent.intentId, intent.identityDigest);
    database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ?").run(intent.actionId);
    database.sqlite
      .query(
        "UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'formal_review', publication_protocol = 'github_review_v1', post_fenced_at = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ?",
      )
      .run(timestamp, timestamp, intent.actionId, intent.intentId, intent.identityDigest);
    expect(repositories.markPublicationPostAmbiguousV2(intent.intentId, intent.actionId, "formal_review")).toBeTrue();
    expect(repositories.claimPublicationReconciliationWork(1)).toMatchObject([
      {
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projection.projectionDigest,
        descriptionSnapshotKey,
      },
    ]);
  } finally {
    database.close();
  }
});

test("v48 publication rows migrate to forensic-only v49 evidence with no live job timestamp", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-publication-identity-migration-"));
  const path = join(root, "parang.sqlite");
  const timestamp = "2000-01-01T00:00:00.000Z";
  try {
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.filter((item) => item.version <= 48)) {
      legacy.exec(migration.sql);
      legacy
        .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, timestamp);
    }
    legacy
      .query(
        "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, 1, 1, ?, ?)",
      )
      .run(
        repository.id,
        repository.externalId,
        repository.owner,
        repository.name,
        repository.defaultBranch,
        timestamp,
        timestamp,
      );
    legacy
      .query(
        "INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', ?, 'PENDING', ?, ?)",
      )
      .run(
        "legacy-intent-identity",
        repository.id,
        84,
        "3".repeat(40),
        "4".repeat(40),
        reviewIdentity.reviewConfigId,
        "5".repeat(64),
        "publish:APPROVED:legacy-identity",
        "legacy body <!-- parang:legacy-identity -->",
        timestamp,
        timestamp,
      );
    legacy
      .query(
        "INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at) VALUES (?, ?, ?, ?, ?, 'AMBIGUOUS', ?)",
      )
      .run("legacy-action-identity", repository.id, 84, "3".repeat(40), "publish:APPROVED:legacy-identity", timestamp);
    const exactMarker = "<!-- parang:legacy-exact -->";
    const exactBody = `legacy exact body\n${exactMarker}`;
    const exactMarkerDigest = createHash("sha256").update(exactMarker).digest("hex");
    legacy
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, error, completion_code, evidence_epoch, policy_digest) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?, ?, 'Formal review publication became stale', 'publication_ambiguous', ?, ?)",
      )
      .run(
        "legacy-exact-job",
        repository.id,
        85,
        "6".repeat(40),
        "7".repeat(40),
        reviewIdentity.reviewConfigId,
        timestamp,
        timestamp,
        "8".repeat(64),
        "9".repeat(64),
      );
    legacy
      .query(
        "INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, 'AMBIGUOUS', ?, ?)",
      )
      .run(
        "legacy-exact-intent",
        repository.id,
        85,
        "6".repeat(40),
        "7".repeat(40),
        reviewIdentity.reviewConfigId,
        "9".repeat(64),
        "8".repeat(64),
        "publish:APPROVED:legacy-exact",
        exactBody,
        "legacy-exact-job",
        timestamp,
        timestamp,
      );
    legacy
      .query(
        "INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, job_id, evidence_epoch, detail_json) VALUES (?, ?, ?, ?, ?, 'AMBIGUOUS', ?, ?, ?, ?)",
      )
      .run(
        "legacy-exact-action",
        repository.id,
        85,
        "6".repeat(40),
        "publish:APPROVED:legacy-exact",
        timestamp,
        "legacy-exact-job",
        "8".repeat(64),
        JSON.stringify({ target: "formal_review", verdict: "APPROVED", markerDigest: exactMarkerDigest }),
      );
    for (const [index, mismatch] of ["marker", "verdict", "identity", "job_epoch"].entries()) {
      const pullRequestNumber = 86 + index;
      const suffix = `legacy-mismatch-${mismatch}`;
      const jobId = `${suffix}-job`;
      const intentId = `${suffix}-intent`;
      const actionKey = `publish:APPROVED:${suffix}`;
      const intentKey = mismatch === "identity" ? `${actionKey}:other` : actionKey;
      legacy
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, error, completion_code, evidence_epoch, policy_digest) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?, ?, 'Formal review publication became stale', 'publication_ambiguous', ?, ?)",
        )
        .run(
          jobId,
          repository.id,
          pullRequestNumber,
          "6".repeat(40),
          "7".repeat(40),
          reviewIdentity.reviewConfigId,
          timestamp,
          timestamp,
          (mismatch === "job_epoch" ? "0" : "8").repeat(64),
          "9".repeat(64),
        );
      legacy
        .query(
          "INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, 'AMBIGUOUS', ?, ?)",
        )
        .run(
          intentId,
          repository.id,
          pullRequestNumber,
          "6".repeat(40),
          "7".repeat(40),
          reviewIdentity.reviewConfigId,
          "9".repeat(64),
          "8".repeat(64),
          intentKey,
          exactBody,
          jobId,
          timestamp,
          timestamp,
        );
      legacy
        .query(
          "INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, job_id, evidence_epoch, detail_json) VALUES (?, ?, ?, ?, ?, 'AMBIGUOUS', ?, ?, ?, ?)",
        )
        .run(
          `${suffix}-action`,
          repository.id,
          pullRequestNumber,
          "6".repeat(40),
          actionKey,
          timestamp,
          jobId,
          "8".repeat(64),
          JSON.stringify({
            target: "formal_review",
            verdict: mismatch === "verdict" ? "CHANGES_REQUESTED" : "APPROVED",
            markerDigest: mismatch === "marker" ? "0".repeat(64) : exactMarkerDigest,
          }),
        );
    }
    legacy.close();

    const migrated = new ParangDatabase(path);
    const repositories = new Repositories(migrated);
    expect(repositories.claimPublicationReconciliationWork(10)).toEqual([]);
    expect(
      migrated.sqlite
        .query<{ classification: string }, []>(
          "SELECT classification FROM legacy_publication_forensics_v49 ORDER BY classification LIMIT 1",
        )
        .get(),
    ).toEqual({ classification: "LEGACY_PRE_FENCE_RETIRED" });
    expect(
      migrated.sqlite
        .query<
          { body_digest: string; marker_digest: string; publication_target: string; classification: string },
          [string]
        >(
          "SELECT body_digest, marker_digest, publication_target, classification FROM legacy_publication_forensics_v49 WHERE legacy_action_id = ?",
        )
        .get("legacy-exact-action"),
    ).toEqual({
      body_digest: createHash("sha256").update(exactBody).digest("hex"),
      marker_digest: exactMarkerDigest,
      publication_target: "formal_review",
      classification: "LEGACY_READ_ONLY_RECONCILING",
    });
    expect(
      migrated.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM legacy_publication_forensics_v49 WHERE legacy_action_id LIKE 'legacy-mismatch-%-action' AND classification = 'LEGACY_PUBLICATION_UNPROVABLE'",
        )
        .get(),
    ).toEqual({ count: 4 });
    expect(
      migrated.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM pragma_table_info('review_jobs') WHERE name = 'publication_committed_at'",
        )
        .get(),
    ).toEqual({ count: 0 });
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
    for (const migration of migrations.filter((candidate) => candidate.version < 44)) {
      legacy.exec(migration.sql);
      legacy
        .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, timestamp);
    }
    legacy
      .query(
        "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, 'acme', 'unsealed', 'main', 1, 1, ?, ?)",
      )
      .run("unsealed-repo", "acme/unsealed", timestamp, timestamp);
    const insertJob = (
      id: string,
      pullRequestNumber: number,
      state: "QUEUED" | "FAILED",
      error: string | null,
    ): void => {
      legacy
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, error, completion_code) VALUES (?, 'unsealed-repo', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          pullRequestNumber,
          `${pullRequestNumber}`.repeat(40),
          "b".repeat(40),
          "c".repeat(64),
          state,
          timestamp,
          state === "FAILED" ? timestamp : null,
          error,
          error,
        );
    };
    insertJob("legacy-live-unsealed", 201, "QUEUED", null);
    insertJob("legacy-retry-unsealed", 202, "FAILED", "transient failure");
    insertJob("legacy-boundary-unsealed", 203, "FAILED", "publication_ambiguous");
    legacy
      .query(
        "INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, 'unsealed-repo', ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?)",
      )
      .run(
        "legacy-pending-unsealed",
        202,
        "202".repeat(20),
        "b".repeat(40),
        "c".repeat(64),
        "e".repeat(64),
        "publish:APPROVED:pending",
        "pending <!-- parang:pending-unsealed -->",
        "legacy-retry-unsealed",
        "PENDING",
        timestamp,
        timestamp,
      );
    legacy
      .query(
        "INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, 'unsealed-repo', ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?)",
      )
      .run(
        "legacy-deferred-unsealed",
        202,
        "202".repeat(20),
        "b".repeat(40),
        "c".repeat(64),
        "e".repeat(64),
        "publish:APPROVED:deferred",
        "deferred <!-- parang:deferred-unsealed -->",
        "legacy-retry-unsealed",
        "DEFERRED",
        timestamp,
        timestamp,
      );
    legacy
      .query(
        "INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, 'unsealed-repo', ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?)",
      )
      .run(
        "legacy-ambiguous-unsealed",
        203,
        "203".repeat(20),
        "b".repeat(40),
        "c".repeat(64),
        "e".repeat(64),
        "publish:APPROVED:ambiguous",
        "ambiguous <!-- parang:ambiguous-unsealed -->",
        "legacy-boundary-unsealed",
        "AMBIGUOUS",
        timestamp,
        timestamp,
      );
    legacy
      .query(
        "INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, job_id) VALUES (?, 'unsealed-repo', ?, ?, ?, 'RESERVED', ?, ?)",
      )
      .run(
        "legacy-reserved-unsealed",
        202,
        "202".repeat(20),
        "publish:APPROVED:pending",
        timestamp,
        "legacy-retry-unsealed",
      );
    legacy
      .query(
        "INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, job_id) VALUES (?, 'unsealed-repo', ?, ?, ?, 'AMBIGUOUS', ?, ?)",
      )
      .run(
        "legacy-ambiguous-action",
        203,
        "203".repeat(20),
        "publish:APPROVED:ambiguous",
        timestamp,
        "legacy-boundary-unsealed",
      );
    legacy.close();

    const migrated = new ParangDatabase(path);
    expect(
      migrated.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get("legacy-live-unsealed"),
    ).toEqual({ state: "CANCELLED", completion_code: "orchestration_migration" });
    expect(
      migrated.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get("legacy-retry-unsealed"),
    ).toEqual({ state: "FAILED", completion_code: "transient failure" });
    const repositories = new Repositories(migrated);
    const local = repositories.computeEnvironments.get("local")!;
    repositories.computeEnvironments.confirmLocal(local.revision, { laneLimit: 3, resumeAdmission: true });
    markLocalReady(repositories);
    expect(repositories.computeEnvironments.admissionHold().held).toBeFalse();
    expect(
      migrated.sqlite
        .query<{ classification: string; count: number }, []>(
          "SELECT classification, COUNT(*) AS count FROM legacy_publication_forensics_v49 WHERE classification = 'LEGACY_PUBLICATION_UNPROVABLE'",
        )
        .get(),
    ).toEqual({ classification: "LEGACY_PUBLICATION_UNPROVABLE", count: 1 });
    expect(
      migrated.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM pragma_table_info('review_jobs') WHERE name = 'publication_committed_at'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(repositories.claimPublicationReconciliationWork(10)).toEqual([]);
    expect(repositories.claimNextReviewJob()).toBeNull();
    migrated.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("description edits do not release CI publication state and preserve ambiguous boundaries", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, id: "edit-cleanup-repo", reviewConfigId: reviewIdentity.reviewConfigId };
    repositories.upsertRepository(configured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 301,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const firstObservation = createDescriptionObservationV1({ title: "First", body: "before edit" });
    const secondObservation = createDescriptionObservationV1({ title: "Second", body: "after edit" });
    const initial = repositories.recordCiAndEnqueue(
      configured.id,
      301,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha,
        reviewConfigId: configured.reviewConfigId!,
        policyDigest: configured.policyDigest,
        observedDescriptionDigest: firstObservation.observedDescriptionDigest,
        projectionDigest: firstObservation.projection.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(
        { reviewConfigId: configured.reviewConfigId!, policyDigest: configured.policyDigest },
        ciProof.passed,
      ),
    );
    if (!initial) throw new Error("expected initial automatic job");
    const identity = (evidenceEpoch: string): PublicationIntentV2Identity => ({
      channel: "ci_failure",
      repositoryId: configured.id,
      pullRequestNumber: 301,
      headSha,
      baseSha,
      verdict: "APPROVED",
      evidenceEpoch,
      requestEpoch,
      reviewConfigId: configured.reviewConfigId!,
      policyDigest: configured.policyDigest,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: configured.id,
        pullRequestNumber: 301,
        headSha,
        baseSha,
        observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      }),
    });
    const materialize = (label: string, evidenceEpoch: string) => {
      const publicationIdentity = identity(evidenceEpoch);
      const body = `${label}\n${publicationMarkerV2(publicationIdentity)}`;
      database.sqlite.exec("UPDATE repositories SET github_host = 'github.com'");
      return {
        publicationIdentity,
        body,
        action: repositories.materializePublicationIntentV2({ ...publicationIdentity, ...publisherIdentity, body }),
      };
    };
    const pending = materialize("pending", "1".repeat(64));
    const deferred = materialize("deferred", "2".repeat(64));
    const deferredReservation = repositories.reservePublicationIntentV2(
      deferred.action.intentId,
      deferred.action.actionId,
    );
    if (!deferredReservation) throw new Error("expected deferred reservation");
    expect(
      repositories.deferPublicationReservationV2(
        deferred.action.intentId,
        deferred.action.actionId,
        deferredReservation.claimToken,
        "2999-01-01T00:00:00.000Z",
        "rate_limited",
      ),
    ).toBeTrue();
    const ambiguous = materialize("ambiguous", "3".repeat(64));
    const timestamp = new Date().toISOString();
    database.sqlite
      .query(
        "UPDATE review_publication_intents SET state = 'ACTIVE', updated_at = ? WHERE id = ? AND identity_digest = ?",
      )
      .run(timestamp, ambiguous.action.intentId, ambiguous.action.identityDigest);
    database.sqlite
      .query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ?")
      .run(ambiguous.action.actionId);
    database.sqlite
      .query(
        "UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'formal_review', publication_protocol = 'github_review_v1', post_fenced_at = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ?",
      )
      .run(timestamp, timestamp, ambiguous.action.actionId, ambiguous.action.intentId, ambiguous.action.identityDigest);
    expect(
      repositories.markPublicationPostAmbiguousV2(
        ambiguous.action.intentId,
        ambiguous.action.actionId,
        "formal_review",
      ),
    ).toBeTrue();

    const outcome = repositories.reconcileAutomaticDescriptionEdit({
      repositoryId: configured.id,
      pullRequestNumber: 301,
      headSha,
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      policyDigest: configured.policyDigest,
      requestAuthority: "assignment",
      requestEpoch,
      status: "PASSED",
      ...ciProof.passed,
      observedDescriptionDigest: secondObservation.observedDescriptionDigest,
      projectionDigest: secondObservation.projection.projectionDigest,
      projection: secondObservation.projection,
    });
    expect(outcome).toMatchObject({
      outcome: "requeued",
      job: { id: initial.id, observedDescriptionDigest: secondObservation.observedDescriptionDigest },
    });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_publication_intents WHERE id = ?")
        .get(pending.action.intentId),
    ).toEqual({ state: "PENDING" });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_publication_intents WHERE id = ?")
        .get(deferred.action.intentId),
    ).toEqual({ state: "DEFERRED" });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE id = ?")
        .get(pending.action.actionId),
    ).toEqual({ state: "PENDING" });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE id = ?")
        .get(deferred.action.actionId),
    ).toEqual({ state: "DEFERRED" });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE id = ?")
        .get(ambiguous.action.actionId),
    ).toEqual({ state: "AMBIGUOUS" });
  } finally {
    database.close();
  }
});

test("legacy lane-context migration stamps only exact preexisting complete generations", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-lane-context-migration-"));
  const path = join(root, "parang.sqlite");
  const timestamp = "2000-01-01T00:00:00.000Z";
  const headFor = (number: number): string => number.toString(16).padStart(2, "0").repeat(20);
  const diagnostic = (lane: string, overrides: Record<string, unknown> = {}): string =>
    JSON.stringify({
      lane,
      category: "transport_error",
      rootError: "lane context contains a non-JSON value",
      retryable: false,
      ...overrides,
    });
  try {
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.filter((candidate) => candidate.version < 36)) {
      legacy.exec(migration.sql);
      legacy
        .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, timestamp);
    }
    legacy
      .query(
        "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, 1, 1, ?, ?)",
      )
      .run("lane-context-repo", "lane-context-external", "acme", "lane-context", "main", timestamp, timestamp);
    const insertJob = (jobId: string, pullRequestNumber: number): void => {
      legacy
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, error, completion_code) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?, ?, 'controller_lanes_exhausted', 'controller_lanes_exhausted')",
        )
        .run(
          jobId,
          "lane-context-repo",
          pullRequestNumber,
          headFor(pullRequestNumber),
          reviewIdentity.baseSha,
          reviewIdentity.reviewConfigId,
          timestamp,
          timestamp,
        );
    };
    const insertGeneration = (
      _jobId: string,
      pullRequestNumber: number,
      sessionId: string,
      generation: number,
      jobOwner: string | null,
      laneDiagnostics: readonly string[],
      state = "FAILED",
    ): void => {
      legacy
        .query(
          "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          sessionId,
          "lane-context-repo",
          pullRequestNumber,
          headFor(pullRequestNumber),
          reviewIdentity.baseSha,
          reviewIdentity.reviewConfigId,
          generation,
          `${sessionId}-task`,
          jobOwner,
          state,
          timestamp,
          timestamp,
          timestamp,
        );
      for (const [index, lane] of ["A1", "A2", "A3", "A4", "A5"].entries()) {
        const terminalJson = laneDiagnostics[index];
        if (terminalJson === undefined) continue;
        legacy
          .query(
            "INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, terminal_json, created_at, updated_at, finished_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES (?, ?, ?, ?, 1, 2, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            `${sessionId}-${lane}`,
            sessionId,
            generation,
            lane,
            state,
            terminalJson,
            timestamp,
            timestamp,
            timestamp,
            `${sessionId}-protocol`,
            `${sessionId}-${lane}-protocol`,
            "d".repeat(64),
          );
      }
    };

    insertJob("legacy-exact", 101);
    insertGeneration("legacy-exact", 101, "legacy-exact-session", 1, "legacy-exact", [
      diagnostic("A1"),
      diagnostic("A2"),
      diagnostic("A3"),
      diagnostic("A4"),
      diagnostic("A5"),
    ]);

    insertJob("legacy-mixed", 102);
    insertGeneration("legacy-mixed", 102, "legacy-mixed-session", 1, "legacy-mixed", [
      diagnostic("A1"),
      diagnostic("A2"),
      diagnostic("A3", { category: "assistant_error" }),
      diagnostic("A4", { category: "completion_schema", rootError: "schema mismatch" }),
      diagnostic("A5"),
    ]);

    insertJob("legacy-partial", 103);
    insertGeneration("legacy-partial", 103, "legacy-partial-session", 1, "legacy-partial", [
      diagnostic("A1"),
      diagnostic("A2"),
      diagnostic("A3"),
      diagnostic("A4"),
    ]);

    insertJob("legacy-publication-owned", 104);
    insertGeneration(
      "legacy-publication-owned",
      104,
      "legacy-publication-owned-session",
      1,
      "legacy-publication-owned",
      [diagnostic("A1"), diagnostic("A2"), diagnostic("A3"), diagnostic("A4"), diagnostic("A5")],
    );
    legacy
      .query(
        "INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', 'legacy publication', ?, 'PENDING', ?, ?)",
      )
      .run(
        "legacy-publication-intent",
        "lane-context-repo",
        104,
        headFor(104),
        reviewIdentity.baseSha,
        reviewIdentity.reviewConfigId,
        "e".repeat(64),
        "publish:APPROVED:legacy",
        "legacy-publication-owned",
        timestamp,
        timestamp,
      );

    insertJob("legacy-detached", 105);
    insertGeneration("legacy-detached", 105, "legacy-detached-session", 1, null, [
      diagnostic("A1"),
      diagnostic("A2"),
      diagnostic("A3"),
      diagnostic("A4"),
      diagnostic("A5"),
    ]);

    insertJob("legacy-owned-partial", 106);
    insertGeneration("legacy-owned-partial", 106, "legacy-owned-partial-old", 1, null, [
      diagnostic("A1"),
      diagnostic("A2"),
      diagnostic("A3"),
      diagnostic("A4"),
      diagnostic("A5"),
    ]);
    insertGeneration("legacy-owned-partial", 106, "legacy-owned-partial-current", 2, "legacy-owned-partial", [
      diagnostic("A1"),
      diagnostic("A2"),
      diagnostic("A3"),
      diagnostic("A4"),
    ]);
    legacy.close();

    const migrated = new ParangDatabase(path);
    const readSignature = (sessionId: string, lane: string): string | null =>
      migrated.sqlite
        .query<{ legacy_signature: string | null }, [string, string]>(
          "SELECT json_extract(terminal_json, '$.legacySignature') AS legacy_signature FROM review_lane_allocations WHERE session_id = ? AND lane = ?",
        )
        .get(sessionId, lane)?.legacy_signature ?? null;
    expect(["A1", "A2", "A3", "A4", "A5"].map((lane) => readSignature("legacy-exact-session", lane))).toEqual([
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
    ]);
    expect(["A1", "A2", "A3", "A4", "A5"].map((lane) => readSignature("legacy-detached-session", lane))).toEqual([
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
      LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
    ]);
    for (const sessionId of [
      "legacy-mixed-session",
      "legacy-partial-session",
      "legacy-publication-owned-session",
      "legacy-owned-partial-old",
      "legacy-owned-partial-current",
    ]) {
      expect(
        migrated.sqlite
          .query<{ count: number }, [string, string]>(
            "SELECT COUNT(*) AS count FROM review_lane_allocations WHERE session_id = ? AND json_extract(terminal_json, '$.legacySignature') = ?",
          )
          .get(sessionId, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE),
      ).toEqual({ count: 0 });
    }
    migrated.close();

    const reopened = new ParangDatabase(path);
    expect(
      reopened.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_lane_allocations WHERE session_id = ? AND json_extract(terminal_json, '$.legacySignature') = ?",
        )
        .get("legacy-exact-session", LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE),
    ).toEqual({ count: 5 });
    expect(
      reopened.sqlite
        .query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1")
        .get(),
    ).toEqual({ version: SCHEMA_VERSION });
    reopened.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("lane-context migration does not authorize generic failures created after migration", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({
      ...repository,
      id: "post-migration-lane-context",
      reviewConfigId: reviewIdentity.reviewConfigId,
    });
    const timestamp = new Date().toISOString();
    const headSha = "f".repeat(40);
    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, error, completion_code) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?, ?, 'controller_lanes_exhausted', 'controller_lanes_exhausted')",
      )
      .run(
        "post-migration-job",
        "post-migration-lane-context",
        107,
        headSha,
        reviewIdentity.baseSha,
        reviewIdentity.reviewConfigId,
        timestamp,
        timestamp,
      );
    database.sqlite
      .query(
        "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'FAILED', ?, ?, ?)",
      )
      .run(
        "post-migration-session",
        "post-migration-lane-context",
        107,
        headSha,
        reviewIdentity.baseSha,
        reviewIdentity.reviewConfigId,
        "post-migration-session-task",
        "post-migration-job",
        timestamp,
        timestamp,
        timestamp,
      );
    for (const lane of ["A1", "A2", "A3", "A4", "A5"])
      database.sqlite
        .query(
          "INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, terminal_json, created_at, updated_at, finished_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES (?, ?, 1, ?, 1, 2, 'FAILED', ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          `post-migration-${lane}`,
          "post-migration-session",
          lane,
          JSON.stringify({
            category: "transport_error",
            rootError: "lane context contains a non-JSON value",
            retryable: false,
          }),
          timestamp,
          timestamp,
          timestamp,
          "post-migration-session-protocol",
          `post-migration-${lane}-protocol`,
          "d".repeat(64),
        );
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_lane_allocations WHERE session_id = ? AND json_extract(terminal_json, '$.legacySignature') = ?",
        )
        .get("post-migration-session", LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("repository identity conflicts preserve the original row and its foreign-key work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    recordCurrentCiSnapshot(repositories, repository.id, 7, "a".repeat(40), "PENDING");

    expect(() => repositories.upsertRepository({ ...repository, id: "repo-2", owner: "other" })).toThrow(
      RepositoryIdentityConflictError,
    );
    expect(repositories.listRepositories()).toMatchObject([repository]);
    expect(repositories.listPendingCiObservations()).toMatchObject([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha: "a".repeat(40), requestAuthority: "assignment" },
    ]);
  } finally {
    database.close();
  }
});

test("repository metadata updates preserve an explicitly disabled self-review policy", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    expect(repositories.createRepository({ ...repository, autoSelfReview: false })).toBe(true);
    repositories.upsertRepository({ ...repository, defaultBranch: "release" });
    expect(repositories.listRepositories()).toMatchObject([
      { id: repository.id, defaultBranch: "release", autoSelfReview: false },
    ]);
  } finally {
    database.close();
  }
});

test("repository creation leaves an existing row, listed or not, exactly as it is", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    expect(repositories.createRepository(repository)).toBe(true);
    expect(repositories.createRepository({ ...repository, owner: "changed" })).toBe(false);
    expect(repositories.listRepositories()).toMatchObject([repository]);
    expect(repositories.createRepository({ ...repository, id: "repo-2" })).toBe(false);
    expect(repositories.listRepositories()).toMatchObject([repository]);

    repositories.removeRepository(repository.id);
    const removed = database.sqlite.query("SELECT * FROM repositories").get();
    // Creating it again leaves the removed row exactly as it is: not listed, automatic reviews off.
    expect(repositories.createRepository(repository)).toBe(false);
    expect(database.sqlite.query("SELECT * FROM repositories").get()).toEqual(removed);
    expect(repositories.listEnabledRepositories()).toEqual([]);
    expect(repositories.listRepositories()).toMatchObject([{ id: repository.id, listed: false, enabled: false }]);
  } finally {
    database.close();
  }
});

const legacyHostBinding = {
  repositoryId: repository.id,
  expectedIdentity: { id: repository.id, provider: repository.provider, externalId: repository.externalId },
  fromHost: null,
  toHost: "github.enterprise.example",
  operator: "upgrade-operator@example.com",
  reason: "Verified the legacy repository external ID against the enterprise host using operator credentials",
  requestReceiptId: "legacy-host-upgrade-1",
};

test("legacy host binding preserves NULL policy and repository settings with an append-only receipt", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({
      ...repositorySettings,
      enabled: false,
      useWebhook: true,
      webhookId: 17,
    });
    repositories.failWebhookLifecycle(repository.id, "existing webhook error", true);
    const before = database.sqlite.query<Record<string, unknown>, []>("SELECT * FROM repositories").get();
    const receipt = repositories.bindLegacyRepositoryHostV1(legacyHostBinding);
    expect(receipt).toEqual({ ...legacyHostBinding, schemaVersion: 1, createdAt: expect.any(String) });
    expect(database.sqlite.query("SELECT * FROM repositories").get()).toEqual({
      ...before,
      github_host: legacyHostBinding.toHost,
      updated_at: expect.any(String),
    });
    expect(database.sqlite.query("SELECT review_config_id, policy_digest FROM repositories").get()).toEqual({
      review_config_id: null,
      policy_digest: null,
    });
    const audit = database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").get();
    expect(audit).toEqual({
      request_receipt_id: legacyHostBinding.requestReceiptId,
      repository_id: repository.id,
      provider: repository.provider,
      external_id: repository.externalId,
      from_host: null,
      to_host: legacyHostBinding.toHost,
      operator: legacyHostBinding.operator,
      reason: legacyHostBinding.reason,
      created_at: receipt.createdAt,
    });
    expect(() => database.sqlite.exec("UPDATE legacy_repository_host_bindings_v1 SET reason = 'changed'")).toThrow(
      "append-only",
    );
    expect(() => database.sqlite.exec("DELETE FROM legacy_repository_host_bindings_v1")).toThrow("append-only");
    expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([audit]);
    const bound = database.sqlite.query("SELECT * FROM repositories").get();
    expect(repositories.bindLegacyRepositoryHostV1(legacyHostBinding)).toEqual(receipt);
    expect(database.sqlite.query("SELECT * FROM repositories").get()).toEqual(bound);
    expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([audit]);
  } finally {
    database.close();
  }
});

test("legacy host binding audit rejects replacement through either unique key and preserves exact replay", () => {
  const database = new ParangDatabase(":memory:");
  try {
    database.sqlite.exec("PRAGMA recursive_triggers = OFF");
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    repositories.upsertRepository({ ...repository, id: "repo-2", externalId: "other-repository" });
    const receipt = repositories.bindLegacyRepositoryHostV1(legacyHostBinding);
    const audit = database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").get();
    for (const [requestReceiptId, repositoryId] of [
      [legacyHostBinding.requestReceiptId, "repo-2"],
      ["replacement-receipt", repository.id],
    ] as const) {
      expect(() =>
        database.sqlite
          .query(`INSERT OR REPLACE INTO legacy_repository_host_bindings_v1
            SELECT ?, ?, provider, external_id, from_host, to_host, operator, 'changed', created_at
            FROM legacy_repository_host_bindings_v1`)
          .run(requestReceiptId, repositoryId),
      ).toThrow("append-only");
      expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([audit]);
      expect(repositories.bindLegacyRepositoryHostV1(legacyHostBinding)).toEqual(receipt);
      expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([audit]);
    }
  } finally {
    database.close();
  }
});

test("legacy host binding refuses missing rows, identity mismatches and conflicting receipts or hosts", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    expect(() => repositories.bindLegacyRepositoryHostV1(legacyHostBinding)).toThrow("does not exist");
    repositories.upsertRepository(repository);
    for (const expectedIdentity of [
      { ...legacyHostBinding.expectedIdentity, id: "another-local-id" },
      { ...legacyHostBinding.expectedIdentity, externalId: "another-external-id" },
    ]) {
      expect(() => repositories.bindLegacyRepositoryHostV1({ ...legacyHostBinding, expectedIdentity })).toThrow(
        "identity mismatch",
      );
    }
    expect(database.sqlite.query("SELECT github_host FROM repositories").get()).toEqual({ github_host: null });
    expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([]);
    repositories.bindLegacyRepositoryHostV1(legacyHostBinding);
    const before = database.sqlite.query("SELECT * FROM repositories").get();
    for (const request of [
      { ...legacyHostBinding, toHost: "different.enterprise.example" },
      { ...legacyHostBinding, reason: "Different attestation" },
      { ...legacyHostBinding, operator: "different-operator" },
      { ...legacyHostBinding, requestReceiptId: "new-receipt" },
    ])
      expect(() => repositories.bindLegacyRepositoryHostV1(request)).toThrow();
    repositories.upsertRepository({
      ...repository,
      id: "repo-2",
      externalId: "456",
      githubHost: legacyHostBinding.toHost,
    });
    expect(() =>
      repositories.bindLegacyRepositoryHostV1({
        ...legacyHostBinding,
        repositoryId: "repo-2",
        requestReceiptId: "new-receipt",
        expectedIdentity: { ...legacyHostBinding.expectedIdentity, id: "repo-2", externalId: "456" },
      }),
    ).toThrow("already bound");
    expect(database.sqlite.query("SELECT * FROM repositories WHERE id = 'repo-1'").get()).toEqual(before);
    expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toHaveLength(1);
  } finally {
    database.close();
  }
});

test("legacy host binding rejects malformed hosts and unbounded or malformed attestations", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    for (const toHost of [
      "",
      "https://github.enterprise.example",
      "GitHub.com",
      "api.github.com",
      "github.com/",
      "github.com.",
      "user@github.com",
      "github.com?query",
      "github.com#fragment",
      "bad host",
      "-invalid.example",
    ]) {
      expect(() => repositories.bindLegacyRepositoryHostV1({ ...legacyHostBinding, toHost })).toThrow(TypeError);
    }
    for (const reason of [
      "",
      " ",
      " leading",
      "trailing ",
      "control\ncharacter",
      "x".repeat(2_001),
      "가".repeat(667),
    ]) {
      expect(() => repositories.bindLegacyRepositoryHostV1({ ...legacyHostBinding, reason })).toThrow(TypeError);
    }
    for (const operator of ["", "operator\u0000", "x".repeat(257)]) {
      expect(() => repositories.bindLegacyRepositoryHostV1({ ...legacyHostBinding, operator })).toThrow(TypeError);
    }
    for (const requestReceiptId of ["", " x", "x".repeat(257)]) {
      expect(() => repositories.bindLegacyRepositoryHostV1({ ...legacyHostBinding, requestReceiptId })).toThrow(
        TypeError,
      );
    }
    expect(database.sqlite.query("SELECT github_host FROM repositories").get()).toEqual({ github_host: null });
    expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("legacy host binding stops live work through policy reconciliation and rolls back if auditing fails", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!job) throw new Error("expected queued legacy work");
    const running = repositories.claimNextReviewJob();
    if (!running) throw new Error("expected running legacy work");
    // Retain the genuinely unbound repository shape of an already-running legacy job.
    database.sqlite.exec("UPDATE repositories SET review_config_id = NULL, policy_digest = NULL");
    const before = database.sqlite.query("SELECT * FROM review_jobs").all();
    database.sqlite.exec(`CREATE TRIGGER reject_host_binding_audit BEFORE INSERT ON legacy_repository_host_bindings_v1
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;`);
    expect(() => repositories.bindLegacyRepositoryHostV1(legacyHostBinding)).toThrow("audit unavailable");
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(before);
    expect(database.sqlite.query("SELECT github_host, review_config_id FROM repositories").get()).toEqual({
      github_host: null,
      review_config_id: null,
    });
    expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([]);
    database.sqlite.exec("DROP TRIGGER reject_host_binding_audit");
    repositories.bindLegacyRepositoryHostV1(legacyHostBinding);
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs").get()).toEqual({
      state: "CANCELLED",
      completion_code: "review_config_changed",
    });
    expect(database.sqlite.query("SELECT review_config_id FROM repositories").get()).toEqual({
      review_config_id: null,
    });
  } finally {
    database.close();
  }
});

test.each([
  "POST_FENCED",
  "AMBIGUOUS",
  "RECONCILING",
  "CONFIRMED",
  "ABSENT",
])("legacy host binding preserves a %s publication owner without resolving the POST", (state) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = queueDashboardJob(repositories);
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken || !running.evidenceEpoch) throw new Error("expected publication owner");
    // Model legacy repository metadata only after obtaining a policy-bound claim.
    // Host binding must preserve the NULL policy and already-committed custody.
    database.sqlite.exec("UPDATE repositories SET review_config_id = NULL, policy_digest = NULL");
    const identity: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: job.headSha,
      baseSha: reviewIdentity.baseSha,
      verdict: "APPROVED",
      evidenceEpoch: running.evidenceEpoch,
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: "f".repeat(64),
      observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
      projectionDigest: reviewIdentity.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: job.headSha,
        baseSha: reviewIdentity.baseSha,
        observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
      }),
    };
    const action = insertV91PublicationFixture(database, {
      ...identity,
      body: `legacy host binding fence\n${publicationMarkerV2(identity)}`,
    });
    database.sqlite.query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ?").run(action.intentId);
    database.sqlite
      .query(`UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ?,
        owner_claim_token = ?, state = 'RESERVED' WHERE id = ?`)
      .run(job.id, running.evidenceEpoch, running.claimToken, action.actionId);
    const timestamp = new Date().toISOString();
    withV91PublisherRules(database, () =>
      database.sqlite
        .query(`UPDATE action_reservations SET state = 'POST_FENCED',
        publication_target = 'formal_review', publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ?`)
        .run(timestamp, action.actionId),
    );
    database.sqlite.query(`UPDATE action_reservations SET state = ? WHERE id = ?`).run(state, action.actionId);
    const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
    const actions = database.sqlite.query("SELECT * FROM action_reservations").all();
    const repo = database.sqlite.query("SELECT * FROM repositories").get();
    const intents = database.sqlite.query("SELECT * FROM review_publication_intents").all();
    if (state === "CONFIRMED" || state === "ABSENT") {
      expect(() => repositories.bindLegacyRepositoryHostV1(legacyHostBinding)).toThrow();
      expect(database.sqlite.query("SELECT * FROM repositories").get()).toEqual(repo);
      expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([]);
    } else {
      expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV2()).toEqual([]);
      database.sqlite.exec(`CREATE TRIGGER reject_host_binding_audit BEFORE INSERT ON legacy_repository_host_bindings_v1
        BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;`);
      expect(() => repositories.bindLegacyRepositoryHostV1(legacyHostBinding)).toThrow("audit unavailable");
      expect(database.sqlite.query("SELECT * FROM repositories").get()).toEqual(repo);
      expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([]);
      database.sqlite.exec("DROP TRIGGER reject_host_binding_audit");
      const receipt = repositories.bindLegacyRepositoryHostV1(legacyHostBinding);
      expect(database.sqlite.query("SELECT * FROM repositories").get()).toMatchObject({
        github_host: legacyHostBinding.toHost,
        review_config_id: null,
        policy_digest: null,
      });
      expect(repositories.bindLegacyRepositoryHostV1(legacyHostBinding)).toEqual(receipt);
      expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toHaveLength(1);
      expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV2()).toEqual([
        expect.objectContaining({
          intentId: action.intentId,
          actionId: action.actionId,
          actionState: state,
          publisherLogin: null,
          publisherHost: null,
        }),
      ]);
    }
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
    expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual(actions);
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual(intents);
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("legacy host binding audit and replay survive reopening the database", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-legacy-host-binding-"));
  const path = join(root, "parang.sqlite");
  try {
    const first = new ParangDatabase(path);
    let receipt: ReturnType<Repositories["bindLegacyRepositoryHostV1"]> | undefined;
    try {
      const repositories = new Repositories(first);
      repositories.upsertRepository(repository);
      receipt = repositories.bindLegacyRepositoryHostV1(legacyHostBinding);
    } finally {
      first.close();
    }
    const second = new ParangDatabase(path);
    try {
      expect(new Repositories(second).bindLegacyRepositoryHostV1(legacyHostBinding)).toEqual(receipt);
      expect(second.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toHaveLength(1);
    } finally {
      second.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function legacyPublisherAttestationFixture(
  original: { publisherLogin?: string; publisherHost?: string } = {},
  fenced = true,
) {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  repositories.upsertRepository({
    ...repository,
    githubHost: "github.com",
    reviewConfigId: reviewIdentity.reviewConfigId,
  });
  const observation = createDescriptionObservationV1({ title: "Legacy publisher", body: "bounded description" });
  const snapshot = {
    repositoryId: repository.id,
    pullRequestNumber: 83,
    headSha: "1".repeat(40),
    baseSha: "2".repeat(40),
    observedDescriptionDigest: observation.observedDescriptionDigest,
    projectionDigest: observation.projection.projectionDigest,
  };
  repositories.insertOrGetReviewDescriptionSnapshot({ ...snapshot, projection: observation.projection });
  const identity: PublicationIntentV2Identity = {
    ...snapshot,
    channel: "ci_failure",
    verdict: "APPROVED",
    evidenceEpoch: "3".repeat(64),
    reviewConfigId: reviewIdentity.reviewConfigId,
    policyDigest: "4".repeat(64),
    descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
  };
  const body = `Legacy exact review\n${publicationMarkerV2(identity)}`;
  const intent = insertV91PublicationFixture(database, identity, body, original);
  const timestamp = new Date().toISOString();
  database.sqlite.query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ?").run(intent.intentId);
  database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ?").run(intent.actionId);
  if (fenced) {
    withV91PublisherRules(database, () =>
      database.sqlite
        .query(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'formal_review',
      publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ?`)
        .run(timestamp, intent.actionId),
    );
    repositories.markPublicationPostAmbiguousV2(intent.intentId, intent.actionId, "formal_review");
  }
  const input = {
    ...intent,
    actionKey: publicationActionKeyV2(identity),
    bodyDigest: publicationBodyDigestV2(body),
    publicationTarget: "formal_review" as const,
    publicationProtocol: "github_review_v1" as const,
    publisherLogin: "operator-bot[bot]",
    publisherHost: "github.com",
    operator: "oncall@example.test",
    reason: "Verified the original publisher against retained execution evidence",
    evidenceReference: "audit://incident-35/exact-intent",
    requestReceiptId: "legacy-publisher-35",
  };
  return { database, repositories, input, identity };
}

/** Retains a publisher attestation row as an earlier version's legacy attestation command wrote it. */
function retainLegacyPublisherAttestationV1(
  database: ParangDatabase,
  input: ReturnType<typeof legacyPublisherAttestationFixture>["input"],
): void {
  const intent = database.sqlite
    .query<{ repository_id: string; marker: string }, [string]>(
      "SELECT repository_id, marker FROM review_publication_intents WHERE id = ?",
    )
    .get(input.intentId);
  if (!intent) throw new Error("expected the attested publication intent");
  database.sqlite
    .query(`INSERT INTO legacy_publication_publishers_v1
      (request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
        marker, publication_target, publication_protocol, publisher_login, publisher_host, operator,
        reason, evidence_reference, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      input.requestReceiptId,
      input.intentId,
      input.actionId,
      intent.repository_id,
      input.identityDigest,
      input.actionKey,
      input.bodyDigest,
      intent.marker,
      input.publicationTarget,
      input.publicationProtocol,
      input.publisherLogin,
      input.publisherHost,
      input.operator,
      input.reason,
      input.evidenceReference,
      new Date().toISOString(),
    );
}

function legacyPublisherIdFixture(shape: "login" | "attested" | "prepost" = "login") {
  const fixture = legacyPublisherAttestationFixture(
    shape === "login" ? { publisherLogin: "operator-bot[bot]", publisherHost: "github.com" } : {},
    false,
  );
  const { database, repositories, input, identity } = fixture;
  if (shape === "prepost")
    database.sqlite
      .query(`INSERT INTO publication_pre_post_publishers_v1
    (receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest, marker,
      publisher_login, publisher_host, reason, evidence, created_at)
    VALUES ('prepost-old', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'runtime_pre_post_binding',
      'authenticated_publisher_exact_unfenced_intent', ?)`)
      .run(
        input.intentId,
        input.actionId,
        identity.repositoryId,
        input.identityDigest,
        input.actionKey,
        input.bodyDigest,
        publicationMarkerV2(identity),
        input.publisherLogin,
        input.publisherHost,
        new Date().toISOString(),
      );
  withV91PublisherRules(database, () =>
    database.sqlite
      .query(`UPDATE action_reservations SET state = 'POST_FENCED',
    publication_target = 'formal_review', publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), input.actionId),
  );
  repositories.markPublicationPostAmbiguousV2(input.intentId, input.actionId, "formal_review");
  if (shape === "attested") retainLegacyPublisherAttestationV1(database, input);
  const candidate = repositories.listLegacyPublicationPublisherAttestationCandidatesV2()[0]!;
  const mapping = {
    ...input,
    publisherUserId: publisherIdentity.publisherUserId,
    marker: candidate.marker,
    postFencedAt: candidate.postFencedAt,
    legacyReceiptId: candidate.legacyReceiptId,
    prePostReceiptId: candidate.prePostReceiptId,
    requestReceiptId: "publisher-id-v2",
  };
  return { ...fixture, candidate, mapping };
}

test.each(["login", "attested", "prepost"] as const)("v2 maps every ID-less fenced shape exactly once: %s", (shape) => {
  const { database, repositories, candidate, mapping } = legacyPublisherIdFixture(shape);
  try {
    const tables = database.sqlite
      .query<{ name: string }, []>(`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name <> 'legacy_publication_publishers_v2' ORDER BY name`)
      .all()
      .map((row) => row.name);
    const snapshot = () => tables.map((table) => database.sqlite.query(`SELECT * FROM "${table}"`).all());
    const before = snapshot();
    expect(candidate.publisherAttestationReceiptId).toBeNull();
    expect(candidate.postFencedAt).toBe(mapping.postFencedAt);
    expect(candidate).not.toHaveProperty("body");
    const receipt = repositories.attestLegacyPublicationPublisherV2(mapping);
    expect(receipt).toMatchObject(mapping);
    expect(repositories.attestLegacyPublicationPublisherV2(mapping)).toEqual(receipt);
    expect(snapshot()).toEqual(before);
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v2").all()).toHaveLength(1);
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV2()[0]).toMatchObject({
      publisherAttestationReceiptId: mapping.requestReceiptId,
    });
    for (const change of [
      { publisherUserId: "999" },
      { publisherHost: "elsewhere.example" },
      { requestReceiptId: "different-receipt" },
      { publisherLogin: "other" },
    ])
      expect(() => repositories.attestLegacyPublicationPublisherV2({ ...mapping, ...change })).toThrow();
    for (const sql of [
      "UPDATE legacy_publication_publishers_v2 SET publisher_user_id = '999'",
      "DELETE FROM legacy_publication_publishers_v2",
      "INSERT OR REPLACE INTO legacy_publication_publishers_v2 SELECT * FROM legacy_publication_publishers_v2",
    ])
      expect(() => database.sqlite.exec(sql)).toThrow();
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    expect(work).toMatchObject({
      publisherUserId: mapping.publisherUserId,
      publisherHost: mapping.publisherHost,
      publisherLogin: mapping.publisherLogin,
      publisherAttestationReceiptId: mapping.requestReceiptId,
    });
  } finally {
    database.close();
  }
});

test.each(["login", "attested", "prepost"] as const)("v1 provenance alone never supplies stable ID: %s", (shape) => {
  const { database, repositories } = legacyPublisherIdFixture(shape);
  try {
    expect(repositories.claimPublicationReconciliationWork(1)[0]?.publisherUserId).toBeUndefined();
  } finally {
    database.close();
  }
});

test.each([
  { publisherUserId: "0" },
  { publisherUserId: "01" },
  { publisherUserId: "+1" },
  { publisherUserId: "1.0" },
  { publisherUserId: "1e3" },
  { publisherUserId: " 1" },
  { publisherUserId: "1\n" },
  { publisherUserId: "" },
  { publisherHost: "GitHub.com" },
  { publisherHost: "github.com/path" },
  { publisherHost: "elsewhere.example" },
  { publisherLogin: "other" },
  { identityDigest: "f".repeat(64) },
  { bodyDigest: "f".repeat(64) },
  { actionKey: "wrong" },
  { actionId: "wrong" },
  { intentId: "wrong" },
  { marker: "<!-- wrong -->" },
  { publicationTarget: "pr_comment" as const },
  { publicationProtocol: "other" as "github_review_v1" },
  { postFencedAt: "2020-01-01T00:00:00.000Z" },
  { legacyReceiptId: "wrong" },
  { prePostReceiptId: "wrong" },
  { requestReceiptId: "bad receipt" },
  { operator: "" },
  { reason: "" },
  { evidenceReference: "" },
])("v2 rejects incorrect exact fence or account mapping: %j", (change) => {
  const { database, repositories, mapping } = legacyPublisherIdFixture();
  try {
    expect(() => repositories.attestLegacyPublicationPublisherV2({ ...mapping, ...change })).toThrow();
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v2").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  "UPDATE review_publication_intents SET state = 'CONFIRMED'",
  "UPDATE review_publication_intents SET confirmed_at = '2020-01-01'",
  "UPDATE action_reservations SET state = 'ABSENT'",
  "UPDATE action_reservations SET absent_at = '2020-01-01'",
  "UPDATE action_reservations SET post_fenced_at = NULL",
  "UPDATE repositories SET github_host = 'elsewhere.example'",
])("v2 attestation rejects terminal or changed fence: %s", (mutation) => {
  const { database, repositories, mapping } = legacyPublisherIdFixture();
  try {
    database.sqlite.exec(mutation);
    expect(() => repositories.attestLegacyPublicationPublisherV2(mapping)).toThrow();
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v2").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("v2 attestation checks retained body bytes, not only its stored digest", () => {
  const { database, repositories, mapping } = legacyPublisherIdFixture();
  try {
    database.sqlite.exec(
      "DROP TRIGGER review_publication_intents_v49_immutable; UPDATE review_publication_intents SET body = 'corrupt retained body'",
    );
    expect(() => repositories.attestLegacyPublicationPublisherV2(mapping)).toThrow();
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v2").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  "legacy_receipt_id",
  "pre_post_receipt_id",
])("v2 requires references to retained exact v1 evidence: %s", (column) => {
  const { database, repositories, mapping } = legacyPublisherIdFixture(
    column === "legacy_receipt_id" ? "attested" : "prepost",
  );
  try {
    expect(() =>
      repositories.attestLegacyPublicationPublisherV2({
        ...mapping,
        ...(column === "legacy_receipt_id" ? { legacyReceiptId: null } : { prePostReceiptId: null }),
      }),
    ).toThrow();
    repositories.attestLegacyPublicationPublisherV2(mapping);
  } finally {
    database.close();
  }
});

test.each([
  ["publisher_user_id", "01"],
  ["publisher_host", "elsewhere.example"],
  ["publisher_login", "other"],
  ["identity_digest", "f".repeat(64)],
  ["action_key", "wrong"],
  ["body_digest", "f".repeat(64)],
  ["marker", "<!-- wrong -->"],
  ["action_id", "wrong"],
  ["publication_target", "pr_comment"],
  ["publication_protocol", "other"],
  ["post_fenced_at", "2020-01-01T00:00:00.000Z"],
  ["legacy_receipt_id", "wrong"],
  ["pre_post_receipt_id", "wrong"],
])("v2 SQL receipt guard rejects wrong %s", (field, value) => {
  const { database, repositories, mapping, identity } = legacyPublisherIdFixture();
  try {
    const fields: Record<string, string | null> = {
      request_receipt_id: mapping.requestReceiptId,
      intent_id: mapping.intentId,
      action_id: mapping.actionId,
      repository_id: identity.repositoryId,
      identity_digest: mapping.identityDigest,
      action_key: mapping.actionKey,
      body_digest: mapping.bodyDigest,
      marker: mapping.marker,
      publication_target: mapping.publicationTarget,
      publication_protocol: mapping.publicationProtocol,
      post_fenced_at: mapping.postFencedAt,
      publisher_user_id: mapping.publisherUserId,
      publisher_host: mapping.publisherHost,
      publisher_login: mapping.publisherLogin,
      legacy_receipt_id: mapping.legacyReceiptId,
      pre_post_receipt_id: mapping.prePostReceiptId,
      operator: mapping.operator,
      reason: mapping.reason,
      evidence_reference: mapping.evidenceReference,
      created_at: new Date().toISOString(),
    };
    fields[field] = value;
    expect(() =>
      database.sqlite
        .query(`INSERT INTO legacy_publication_publishers_v2
      (${Object.keys(fields).join(", ")}) VALUES (${Object.keys(fields)
        .map(() => "?")
        .join(", ")})`)
        .run(...Object.values(fields)),
    ).toThrow();
    repositories.attestLegacyPublicationPublisherV2(mapping);
  } finally {
    database.close();
  }
});

test.each([
  "legacy_publication_publishers_v1",
  "publication_pre_post_publishers_v1",
])("v2 reconciliation fails closed on contradictory retained receipt: %s", (table) => {
  const { database, repositories, mapping } = legacyPublisherIdFixture(
    table === "legacy_publication_publishers_v1" ? "attested" : "prepost",
  );
  try {
    repositories.attestLegacyPublicationPublisherV2(mapping);
    database.sqlite.exec(`DROP TRIGGER ${table}_no_update; UPDATE ${table} SET publisher_login = 'contradiction'`);
    expect(() => repositories.attestLegacyPublicationPublisherV2(mapping)).toThrow();
    expect(repositories.claimPublicationReconciliationWork(1)[0]?.publisherUserId).toBeUndefined();
  } finally {
    database.close();
  }
});

test("new materialization and POST fence require valid exact host-scoped account IDs", () => {
  const { database, repositories, identity, input } = legacyPublisherAttestationFixture({}, false);
  try {
    const next = { ...identity, evidenceEpoch: "7".repeat(64), ...publisherIdentity };
    const request = { ...next, body: `new publisher\n${publicationMarkerV2(next)}` };
    for (const publisherUserId of [undefined, "", "0", "01", "-1", "1.0", 123])
      expect(() =>
        repositories.materializePublicationIntentV2({ ...request, publisherUserId: publisherUserId as string }),
      ).toThrow();
    for (const publisherHost of [undefined, "GitHub.com", "elsewhere.example", "github.com/path"])
      expect(() =>
        repositories.materializePublicationIntentV2({ ...request, publisherHost: publisherHost as string }),
      ).toThrow();
    expect(() =>
      database.sqlite
        .query("UPDATE review_publication_intents SET publisher_user_id = ? WHERE id = ?")
        .run("01", input.intentId),
    ).toThrow();
    expect(() =>
      database.sqlite
        .query(`UPDATE action_reservations SET state = 'POST_FENCED',
      publication_target = 'formal_review', publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), input.actionId),
    ).toThrow();
    const materialized = repositories.materializePublicationIntentV2(request);
    database.sqlite
      .query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ?")
      .run(materialized.intentId);
    database.sqlite
      .query(`UPDATE action_reservations SET state = 'RESERVED', claim_token = 'claim',
      lease_expires_at = '2999-01-01' WHERE id = ?`)
      .run(materialized.actionId);
    for (const change of [{ publisherUserId: "999" }, { publisherHost: "elsewhere.example" }])
      expect(
        repositories.fencePublicationV2({
          ...materialized,
          ...publisherIdentity,
          ...change,
          actionKey: publicationActionKeyV2(next),
          bodyDigest: publicationBodyDigestV2(request.body),
          claimToken: "claim",
          target: "formal_review",
        }),
      ).toBe(false);
    expect(
      database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(materialized.actionId),
    ).toEqual({ state: "RESERVED" });
  } finally {
    database.close();
  }
});

test("an unfenced login-populated v91 intent seals ID without rewriting any other field", () => {
  const { database, repositories, input, identity } = legacyPublisherAttestationFixture(
    {
      publisherLogin: "operator-bot[bot]",
      publisherHost: "github.com",
    },
    false,
  );
  try {
    const before = database.sqlite
      .query<Record<string, unknown>, []>("SELECT * FROM review_publication_intents")
      .get()!;
    repositories.materializePublicationIntentV2({
      ...identity,
      ...publisherIdentity,
      publisherLogin: input.publisherLogin,
      body: `Legacy exact review\n${publicationMarkerV2(identity)}`,
    });
    const after = database.sqlite.query<Record<string, unknown>, []>("SELECT * FROM review_publication_intents").get()!;
    expect(after).toEqual({ ...before, publisher_user_id: publisherIdentity.publisherUserId });
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual([]);
    expect(() => database.sqlite.exec("UPDATE review_publication_intents SET publisher_user_id = '999'")).toThrow();
  } finally {
    database.close();
  }
});

test("runtime pre-POST publisher ID seal is exact, immutable and changes only intent provenance", () => {
  const { database, repositories, input, identity } = legacyPublisherAttestationFixture({}, false);
  try {
    const body = `Legacy exact review\n${publicationMarkerV2(identity)}`;
    const request = { ...identity, ...publisherIdentity, body, publisherLogin: input.publisherLogin };
    const tables = [
      "repositories",
      "action_reservations",
      "review_jobs",
      "review_runs",
      "legacy_publication_publishers_v1",
    ];
    const snapshot = () => tables.map((table) => database.sqlite.query(`SELECT * FROM ${table}`).all());
    const before = snapshot();
    expect(repositories.materializePublicationIntentV2(request)).toMatchObject({
      intentId: input.intentId,
      actionId: input.actionId,
      identityDigest: input.identityDigest,
    });
    expect(snapshot()).toEqual(before);
    expect(
      database.sqlite
        .query("SELECT publisher_user_id, publisher_login, publisher_host FROM review_publication_intents")
        .get(),
    ).toEqual({
      publisher_user_id: publisherIdentity.publisherUserId,
      publisher_login: null,
      publisher_host: null,
    });
    const receipts = database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      intent_id: input.intentId,
      action_id: input.actionId,
      publisher_login: input.publisherLogin,
      publisher_host: input.publisherHost,
    });
    repositories.materializePublicationIntentV2(request);
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual(receipts);
    expect(repositories.materializePublicationIntentV2({ ...request, publisherLogin: "other" })).toMatchObject({
      intentId: input.intentId,
      actionId: input.actionId,
    });
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual(receipts);
    for (const sql of [
      "UPDATE review_publication_intents SET publisher_user_id = '999'",
      "UPDATE review_publication_intents SET publisher_user_id = NULL",
      "UPDATE review_publication_intents SET publisher_host = 'elsewhere.example'",
      "UPDATE publication_pre_post_publishers_v1 SET publisher_login = 'other'",
      "DELETE FROM publication_pre_post_publishers_v1",
      "INSERT OR REPLACE INTO publication_pre_post_publishers_v1 SELECT * FROM publication_pre_post_publishers_v1",
    ])
      expect(() => database.sqlite.exec(sql)).toThrow();
    expect(snapshot()).toEqual(before);
    expect(repositories.claimPublicationReconciliationWork(1)).toEqual([]);
    database.sqlite
      .query(`UPDATE action_reservations SET state = 'POST_FENCED',
      publication_target = 'formal_review', publication_protocol = 'github_review_v1',
      post_fenced_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), input.actionId);
    repositories.markPublicationPostAmbiguousV2(input.intentId, input.actionId, "formal_review");
    expect(repositories.materializePublicationIntentV2(request)).toMatchObject({ intentId: input.intentId });
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    expect(work).toMatchObject({
      intentId: input.intentId,
      actionId: input.actionId,
      identityDigest: input.identityDigest,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
      publisherUserId: publisherIdentity.publisherUserId,
    });
    expect(work?.publisherAttestationReceiptId).toBeUndefined();
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("runtime pre-POST binding never invents a publisher for an existing fence", () => {
  const { database, repositories, identity, input } = legacyPublisherAttestationFixture();
  try {
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...identity,
        ...publisherIdentity,
        body: `Legacy exact review\n${publicationMarkerV2(identity)}`,
        publisherLogin: input.publisherLogin,
        publisherHost: input.publisherHost,
      }),
    ).toThrow();
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual([]);
    retainLegacyPublisherAttestationV1(database, input);
    expect(repositories.claimPublicationReconciliationWork(1)[0]).toMatchObject({
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
      publisherAttestationReceiptId: input.requestReceiptId,
    });
  } finally {
    database.close();
  }
});

test.each(["PENDING", "DEFERRED", "RESERVED"])("runtime pre-POST binding accepts never-posted %s actions", (state) => {
  const { database, repositories, identity, input } = legacyPublisherAttestationFixture({}, false);
  try {
    database.sqlite.query("UPDATE action_reservations SET state = ? WHERE id = ?").run(state, input.actionId);
    repositories.materializePublicationIntentV2({
      ...identity,
      ...publisherIdentity,
      body: `Legacy exact review\n${publicationMarkerV2(identity)}`,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
    });
    expect(database.sqlite.query("SELECT state FROM action_reservations").get()).toEqual({ state });
    expect(database.sqlite.query("SELECT publisher_user_id FROM review_publication_intents").get()).toEqual({
      publisher_user_id: publisherIdentity.publisherUserId,
    });
  } finally {
    database.close();
  }
});

test.each([
  { publisherHost: "elsewhere.example" },
  { publisherHost: "GitHub.com" },
  { publisherHost: "github.com/path" },
  { publisherLogin: "Bad Login" },
  { body: "mismatched body" },
])("runtime pre-POST binding rejects mismatched current provenance: %j", (change) => {
  const { database, repositories, identity, input } = legacyPublisherAttestationFixture({}, false);
  try {
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...identity,
        ...publisherIdentity,
        body: `Legacy exact review\n${publicationMarkerV2(identity)}`,
        publisherLogin: input.publisherLogin,
        publisherHost: input.publisherHost,
        ...change,
      }),
    ).toThrow();
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  "UPDATE repositories SET github_host = 'elsewhere.example'",
  "UPDATE repositories SET github_host = NULL",
  "UPDATE action_reservations SET post_fenced_at = NULL",
  `DROP TRIGGER action_reservations_v86_protocol_update;
    UPDATE action_reservations SET publication_protocol = NULL`,
])("runtime pre-POST reconciliation fails closed on changed fence or host: %s", (mutation) => {
  const { database, repositories, identity, input } = legacyPublisherAttestationFixture({}, false);
  try {
    repositories.materializePublicationIntentV2({
      ...identity,
      ...publisherIdentity,
      body: `Legacy exact review\n${publicationMarkerV2(identity)}`,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
    });
    database.sqlite
      .query(`UPDATE action_reservations SET state = 'POST_FENCED',
      publication_target = 'formal_review', publication_protocol = 'github_review_v1',
      post_fenced_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), input.actionId);
    repositories.markPublicationPostAmbiguousV2(input.intentId, input.actionId, "formal_review");
    database.sqlite.exec(mutation);
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    expect(work).toBeDefined();
    expect(work?.publisherUserId).toBeUndefined();
  } finally {
    database.close();
  }
});

test.each([
  "UPDATE repositories SET github_host = NULL",
  "UPDATE repositories SET github_host = 'elsewhere.example'",

  "UPDATE review_publication_intents SET confirmed_at = '2020-01-01'",
  "UPDATE review_publication_intents SET absent_at = '2020-01-01'",
  "UPDATE review_publication_intents SET released_at = '2020-01-01'",
  "UPDATE action_reservations SET confirmed_at = '2020-01-01'",
  "UPDATE action_reservations SET absent_at = '2020-01-01'",
  "UPDATE action_reservations SET released_at = '2020-01-01'",
])("runtime pre-POST publisher binding rejects unsafe provenance: %s", (mutation) => {
  const { database, repositories, identity, input } = legacyPublisherAttestationFixture({}, false);
  try {
    database.sqlite.exec(mutation);
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...identity,
        ...publisherIdentity,
        body: `Legacy exact review\n${publicationMarkerV2(identity)}`,
        publisherLogin: input.publisherLogin,
        publisherHost: input.publisherHost,
      }),
    ).toThrow();
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  { publisherLogin: "original" },
  { publisherHost: "elsewhere.example" },
])("runtime pre-POST publisher binding rejects partial original provenance: %j", (original) => {
  const { database, repositories, identity, input } = legacyPublisherAttestationFixture(original, false);
  try {
    expect(() =>
      repositories.materializePublicationIntentV2({
        ...identity,
        ...publisherIdentity,
        body: `Legacy exact review\n${publicationMarkerV2(identity)}`,
        publisherLogin: input.publisherLogin,
        publisherHost: input.publisherHost,
      }),
    ).toThrow();
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  { publisherLogin: "original" },
  { publisherHost: "github.com" },
  { publisherLogin: "original", publisherHost: "github.com" },
])("reconciliation keeps partial or non-null original publisher provenance: %j", (original) => {
  const { database, repositories } = legacyPublisherAttestationFixture(original);
  try {
    const item = repositories.claimPublicationReconciliationWork(1)[0];
    expect(item?.publisherLogin).toBe(original.publisherLogin);
    expect(item?.publisherHost).toBe(original.publisherHost);
    expect(item?.publisherAttestationReceiptId).toBeUndefined();
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("legacy null publisher remains inconclusive until attested, then resolves only through existing reconciliation", () => {
  const { database, repositories, input, identity } = legacyPublisherAttestationFixture();
  try {
    const initial = repositories.claimPublicationReconciliationWork(1)[0];
    if (!initial) throw new Error("expected legacy reconciliation work");
    expect(initial.publisherLogin).toBeUndefined();
    expect(initial.publisherHost).toBeUndefined();
    expect(initial.publisherAttestationReceiptId).toBeUndefined();
    expect(repositories.applyPublicationReconciliationObservation({ ...initial, observation: "INCONCLUSIVE" })).toBe(
      "inconclusive",
    );
    retainLegacyPublisherAttestationV1(database, input);
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    if (!work) throw new Error("expected attested reconciliation work");
    expect(work).toMatchObject({
      actionId: input.actionId,
      intentId: input.intentId,
      publisherLogin: input.publisherLogin,
      publisherHost: input.publisherHost,
      publisherAttestationReceiptId: input.requestReceiptId,
    });
    expect(
      database.sqlite.query("SELECT publisher_login, publisher_host FROM review_publication_intents").get(),
    ).toEqual({ publisher_login: null, publisher_host: null });
    expect(repositories.reservePublicationIntentV2(input.intentId, input.actionId)).toBeNull();
    expect(
      repositories.applyPublicationReconciliationObservation({
        ...work,
        observation: "MATCH",
        review: {
          reviewId: 35,
          reviewHeadSha: identity.headSha,
          reviewState: "APPROVED",
          submittedAt: "2026-10-27T00:00:00.000Z",
        },
      }),
    ).toBe("confirmed");
    expect(repositories.claimPublicationReconciliationWork(1)).toEqual([]);
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  "identity_digest",
  "action_key",
  "body_digest",
  "marker",
  "publication_target",
  "action_id",
])("reconciliation ignores an attestation with a mismatched %s", (mismatch) => {
  const { database, repositories, input, identity } = legacyPublisherAttestationFixture();
  try {
    const otherIdentity = { ...identity, evidenceEpoch: "5".repeat(64) };
    const other = insertV91PublicationFixture(database, {
      ...otherIdentity,
      body: `Other intent\n${publicationMarkerV2(otherIdentity)}`,
    });
    const fields: Record<string, string> = {
      identity_digest: input.identityDigest,
      action_key: input.actionKey,
      body_digest: input.bodyDigest,
      marker: publicationMarkerV2(identity),
      publication_target: input.publicationTarget,
      action_id: input.actionId,
    };
    fields[mismatch] =
      mismatch === "action_id"
        ? other.actionId
        : mismatch === "publication_target"
          ? "pr_comment"
          : mismatch.endsWith("digest")
            ? "a".repeat(64)
            : "wrong-binding";
    database.sqlite
      .query(`INSERT INTO legacy_publication_publishers_v1
        (request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
          marker, publication_target, publication_protocol, publisher_login, publisher_host, operator,
          reason, evidence_reference, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.requestReceiptId,
        input.intentId,
        fields.action_id!,
        repository.id,
        fields.identity_digest!,
        fields.action_key!,
        fields.body_digest!,
        fields.marker!,
        fields.publication_target!,
        input.publicationProtocol,
        input.publisherLogin,
        input.publisherHost,
        input.operator,
        input.reason,
        input.evidenceReference,
        new Date().toISOString(),
      );
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    expect(work?.intentId).toBe(input.intentId);
    expect(work?.publisherLogin).toBeUndefined();
    expect(work?.publisherHost).toBeUndefined();
    expect(work?.publisherAttestationReceiptId).toBeUndefined();
  } finally {
    database.close();
  }
});

test("PASSED enqueue rejects blank, legacy, and malformed review identities without a job row", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const oldPolicy = "a".repeat(64);
    repositories.upsertRepository({ ...repository, reviewConfigId: oldPolicy });
    for (const identity of [
      { baseSha: "", reviewConfigId: oldPolicy },
      { baseSha: "c".repeat(40), reviewConfigId: "legacy" },
      { baseSha: "not-a-commit-sha", reviewConfigId: oldPolicy },
    ]) {
      expect(() =>
        repositories.recordCiAndEnqueue(repository.id, 7, "d".repeat(40), "PASSED", undefined, identity),
      ).toThrow(TypeError);
    }
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 0,
    });
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({
      count: 0,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("claiming never executes queued work whose policy no longer matches the repository", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const oldPolicy = "a".repeat(64);
    const currentPolicy = "b".repeat(64);
    repositories.upsertRepository({ ...repository, reviewConfigId: oldPolicy });
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "d".repeat(40),
      "PASSED",
      undefined,
      {
        baseSha: "e".repeat(40),
        reviewConfigId: oldPolicy,
        observedDescriptionDigest: "d".repeat(64),
        projectionDigest: "e".repeat(64),
      },
      false,
      false,
      0,
      undefined,
      ciObservationPolicy({ reviewConfigId: oldPolicy }, ciProof.passed),
    );
    database.sqlite
      .query("UPDATE repositories SET review_config_id = ? WHERE id = ?")
      .run(currentPolicy, repository.id);

    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE repository_id = ?")
        .get(repository.id),
    ).toEqual({ state: "QUEUED" });
  } finally {
    database.close();
  }
});

for (const authority of ["manual", "assignment"] as const) {
  test(`newer ${authority} request survives policy A→B→A after remote completion of an older manual request`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const headSha = "a".repeat(40);
      const firstRequestEpoch = "2026-08-21T00:00:00.000Z";
      const submittedAt = "2026-08-21T00:01:00.000Z";
      const newerRequestEpoch = "2026-08-21T00:02:00.000Z";
      const policyA = reviewIdentity.reviewConfigId;
      const policyB = "f".repeat(64);
      const policyDigestB = "1".repeat(64);
      repositories.upsertRepository({
        ...repository,
        enabled: true,
        requirePassedCi: true,
        reviewConfigId: policyA,
        policyDigest: policyA,
      });
      recordCurrentCiSnapshot(repositories, repository.id, 7, headSha, "PASSED");
      const initial = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        headSha,
        { ...reviewIdentity, policyDigest: policyA, requestEpoch: firstRequestEpoch },
        undefined,
        true,
        17,
        "manual",
      );
      if (!initial) throw new Error("expected initial manual admission under policy A");
      const running = repositories.claimNextReviewJob();
      if (!running?.claimToken) throw new Error("expected initial manual claim");
      // Preserve real attempt history: the worker failed before a remote
      // APPROVED observation settled only the older request, e1 < s1 < e2.
      repositories.failReviewJob(running.id, running.claimToken, "worker failed before observing remote review");
      const completionId = repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "RESOLVED",
        reviewState: "APPROVED",
        requestEpoch: firstRequestEpoch,
        submittedAt,
      });
      const completed = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(initial.id);
      expect(completed).toMatchObject({
        state: "COMPLETED",
        completion_code: "remote_review_verified",
        request_authority: "manual",
        request_epoch: firstRequestEpoch,
      });
      const oldRun = database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claimToken);
      expect(oldRun).toMatchObject({ job_id: initial.id, state: "FAILED", request_epoch: firstRequestEpoch });
      const proof = database.sqlite.query("SELECT * FROM completed_review_snapshots WHERE id = ?").get(completionId);
      expect(proof).toMatchObject({
        status: "RESOLVED",
        review_state: "APPROVED",
        request_epoch: firstRequestEpoch,
        submitted_at: submittedAt,
      });
      expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, firstRequestEpoch)).toBeTrue();
      expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, newerRequestEpoch)).toBeFalse();
      expect(repositories.reconcileRepositoryPolicy(repository.id, policyB, policyDigestB)).toBeTrue();
      if (authority === "assignment") {
        repositories.upsertReviewRequest({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          source: "webhook",
          requestAuthority: "assignment",
          requestedAt: newerRequestEpoch,
          requestEpoch: newerRequestEpoch,
        });
        expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([
          { headSha, requestAuthority: "assignment", requestEpoch: newerRequestEpoch },
        ]);
      } else {
        // Manual authority is admitted by the public API, not a fabricated
        // assignment projection or a direct mutation of review_jobs.
        expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      }
      const newer = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        headSha,
        {
          ...reviewIdentity,
          reviewConfigId: policyB,
          policyDigest: policyDigestB,
          requestEpoch: newerRequestEpoch,
        },
        undefined,
        authority === "manual",
        17,
        authority,
      );
      if (!newer) throw new Error("expected genuine newer request admission under policy B");
      expect(newer).toMatchObject({
        state: "QUEUED",
        reviewConfigId: policyB,
        requestAuthority: authority,
        requestEpoch: newerRequestEpoch,
      });
      expect(newer.id).not.toBe(initial.id);
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(initial.id)).toEqual(completed);
      // Neither request crossed a POST boundary; an unresolved publication
      // must not be mistaken for the reason this newer request disappears.
      expect(
        database.sqlite
          .query(`SELECT COUNT(*) AS count FROM action_reservations
            WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?
              AND state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')`)
          .get(repository.id, 7, headSha),
      ).toEqual({ count: 0 });
      expect(repositories.reconcileRepositoryPolicy(repository.id, policyA, policyA)).toBeTrue();
      expect(database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claimToken)).toEqual(oldRun);
      expect(database.sqlite.query("SELECT * FROM completed_review_snapshots WHERE id = ?").get(completionId)).toEqual(
        proof,
      );
      expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, newerRequestEpoch)).toBeFalse();
      // Regression boundary: an unconditional sealed-destination veto instead
      // cancels B as review_config_changed and leaves no active request job.
      const returned = repositories.getActiveReviewJobForHead(repository.id, 7, headSha);
      expect(returned).toMatchObject({
        id: initial.id,
        state: "QUEUED",
        headSha,
        baseSha: reviewIdentity.baseSha,
        reviewConfigId: policyA,
        policyDigest: policyA,
        observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
        projectionDigest: reviewIdentity.projectionDigest,
        requestAuthority: authority,
        requestEpoch: newerRequestEpoch,
        priority: 17,
      });
      expect(repositories.claimNextReviewJob()).toMatchObject({
        id: initial.id,
        state: "RUNNING",
        requestAuthority: authority,
        requestEpoch: newerRequestEpoch,
      });
      expect(database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claimToken)).toEqual(oldRun);
      expect(database.sqlite.query("SELECT * FROM completed_review_snapshots WHERE id = ?").get(completionId)).toEqual(
        proof,
      );
    } finally {
      database.close();
    }
  });
}

test("manual authority survives claiming without a reviewer-assignment row", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    recordCurrentCiSnapshot(repositories, repository.id, 7, "a".repeat(40), "PASSED");
    const requestEpoch = new Date().toISOString();
    const job = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      "a".repeat(40),
      { ...reviewIdentity, requestEpoch },
      undefined,
      true,
      0,
      "manual",
    );
    expect(job?.requestEpoch).toBe(requestEpoch);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    const claim = repositories.claimNextReviewJob();
    expect(claim?.id).toBe(job?.id);
    expect(claim?.requestEpoch).toBe(requestEpoch);
    expect(database.sqlite.query("SELECT request_epoch FROM review_runs WHERE job_id = ?").get(job!.id)).toEqual({
      request_epoch: requestEpoch,
    });
    const refreshed = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    expect(refreshed).toMatchObject({ id: job!.id, state: "RUNNING", requestEpoch });
    expect(repositories.hasLiveReviewClaim(claim!.id, claim!.claimToken!)).toBeTrue();
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_runs WHERE job_id = ?").get(job!.id)).toEqual({
      count: 1,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("idle claims and heartbeats release the WAL writer with accumulated CI history", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-storage-claim-lock-"));
  const path = join(root, "state.sqlite");
  const worker = new ParangDatabase(path);
  const control = new ParangDatabase(path);
  try {
    control.sqlite.exec("PRAGMA busy_timeout = 0; CREATE TABLE writer_probe (value INTEGER)");
    const repositories = new Repositories(worker);
    const controlRepositories = new Repositories(control);
    controlRepositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    setLocalLaneLimit(controlRepositories, 1);
    control.transaction(() => {
      for (let index = 0; index < 4_000; index += 1)
        recordCurrentCiSnapshot(controlRepositories, repository.id, 7, "a".repeat(40), "PASSED");
    });
    const assertOtherCanWrite = (): void => {
      expect(worker.sqlite.inTransaction).toBeFalse();
      expect(control.sqlite.query("INSERT INTO writer_probe VALUES (1)").run().changes).toBe(1);
      const writer = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `import { Database } from "bun:sqlite";
         const database = new Database(process.env.PARANG_TEST_DATABASE_PATH);
         database.exec("PRAGMA busy_timeout = 0; INSERT INTO writer_probe VALUES (2)");
         database.close();`,
        ],
        {
          env: { ...process.env, PARANG_TEST_DATABASE_PATH: path },
          stdout: "ignore",
          stderr: "pipe",
          timeout: 2_000,
        },
      );
      expect(writer.exitCode).toBe(0);
    };
    assertOtherCanWrite();
    const idleStartedAt = performance.now();
    for (let poll = 0; poll < 3; poll += 1) {
      expect(repositories.claimNextReviewJob()).toBeNull();
      assertOtherCanWrite();
    }
    expect(performance.now() - idleStartedAt).toBeLessThan(1_000);
    const queued = controlRepositories.recordCiAndEnqueue(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    const failedCi = recordCurrentCiSnapshot(controlRepositories, repository.id, 7, "a".repeat(40), "FAILED");
    control.sqlite.query("UPDATE ci_snapshots SET observed_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(failedCi);
    // Newest insertion, not greatest observed_at or id, authorizes this head.
    const blockedStartedAt = performance.now();
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(performance.now() - blockedStartedAt).toBeLessThan(1_000);
    assertOtherCanWrite();
    recordCurrentCiSnapshot(controlRepositories, repository.id, 7, "a".repeat(40), "PASSED");
    const claimStartedAt = performance.now();
    const claimed = repositories.claimNextReviewJob();
    expect(performance.now() - claimStartedAt).toBeLessThan(1_000);
    expect(claimed?.id).toBe(queued?.id);
    if (!claimed?.claimToken) throw new Error("expected a review claim");
    assertOtherCanWrite();
    expect(repositories.heartbeatReviewJob(claimed.id, claimed.claimToken)).toBe("renewed");
    assertOtherCanWrite();
    expect(repositories.heartbeatReviewJob(claimed.id, "stale-claim")).toBe("revoked");
    assertOtherCanWrite();
    const waiting = controlRepositories.recordCiAndEnqueue(
      repository.id,
      8,
      "b".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    expect(waiting).not.toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();
    assertOtherCanWrite();
    repositories.failReviewJob(claimed.id, claimed.claimToken, "test failure");
    assertOtherCanWrite();
    const next = repositories.claimNextReviewJob();
    expect(next?.id).toBe(waiting?.id);
    if (!next?.claimToken) throw new Error("expected waiting review claim");
    assertOtherCanWrite();
    control.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(next.id);
    expect(repositories.heartbeatReviewJob(next.id, next.claimToken)).toBe("expired");
    assertOtherCanWrite();
  } finally {
    control.close();
    worker.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("empty claim polls skip writer acquisition and operator-stop history scans", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-storage-idle-history-"));
  const path = join(root, "state.sqlite");
  const control = new ParangDatabase(path);
  try {
    const repositories = new Repositories(control);
    repositories.upsertRepository(repository);
    setLocalLaneLimit(repositories, 7);
    control.sqlite.exec(`WITH RECURSIVE history(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 120000
    ) INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at)
      SELECT 'history-' || n, 'repo-1', 7, '${"a".repeat(40)}', 'PASSED',
        '2026-08-21T00:00:00.000Z' FROM history`);
    control.sqlite.exec(`WITH RECURSIVE history(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 40000
    ) INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at)
      SELECT 'stop-' || n, 'repo-1', 'review.operator_stopped', 'job-1',
        '{"jobId":"job-1","pullRequestNumber":7,"headSha":"${"a".repeat(40)}","reason":"cancelled_by_dashboard"}',
        '2026-08-21T00:00:00.000Z' FROM history`);
    // Bound the worker process itself: a synchronous history scan cannot
    // be interrupted by the test runner's JavaScript timeout on that thread.
    const worker = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { ParangDatabase } from ${JSON.stringify(new URL("../src/storage/database.ts", import.meta.url).href)};
       import { Repositories } from ${JSON.stringify(new URL("../src/storage/repositories.ts", import.meta.url).href)};
       const database = new ParangDatabase(process.env.PARANG_TEST_DATABASE_PATH);
       const repositories = new Repositories(database);
       const exec = database.sqlite.exec.bind(database.sqlite);
       let begins = 0;
       database.sqlite.exec = (sql, ...args) => {
         if (sql === "BEGIN IMMEDIATE") begins++;
         return exec(sql, ...args);
       };
       const startedAt = performance.now();
       for (let poll = 0; poll < 7; poll++) {
         if (repositories.claimNextReviewJob() !== null) throw new Error("unexpected claim");
         if (database.sqlite.inTransaction) throw new Error("leaked transaction");
       }
       if (begins !== 0) throw new Error("empty poll acquired the writer " + begins + " times");
       console.log(performance.now() - startedAt);
       database.close();`,
      ],
      {
        env: { ...process.env, PARANG_TEST_DATABASE_PATH: path },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 3_000,
        killSignal: "SIGKILL",
      },
    );
    expect(worker.exitCode).toBe(0);
    expect(Number(worker.stdout.toString().trim())).toBeLessThan(1_000);
  } finally {
    control.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("a positive empty-poll probe does not bypass the atomic claim recheck", () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const exec = database.sqlite.exec.bind(database.sqlite);
  let competingClaim: ReturnType<Repositories["claimNextReviewJob"]> = null;
  try {
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!queued) throw new Error("expected queued job");
    const transactionSpy = spyOn(database.sqlite, "exec").mockImplementation((sql) => {
      transactionSpy.mockRestore();
      // Another worker wins after the advisory read but before acquisition.
      competingClaim = repositories.claimNextReviewJob();
      return exec(sql);
    });
    try {
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(competingClaim).toMatchObject({ id: queued.id, state: "RUNNING" });
      expect(
        database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ?").get(queued.id),
      ).toEqual({ count: 1 });
    } finally {
      transactionSpy.mockRestore();
    }
  } finally {
    database.close();
  }
});

test("a seven-lane worker pump stops after its first empty claim", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  setLocalLaneLimit(repositories, 7);
  const claim = spyOn(repositories, "claimNextReviewJob");
  const stop = startReviewWorkerLifecycle(repositories, {
    reviewPollIntervalMs: 60_000,
    executeReview: async () => {
      throw new Error("empty worker must not execute a review");
    },
  });
  try {
    await stop.startupReady;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(claim).toHaveBeenCalledTimes(1);
  } finally {
    await stop();
    claim.mockRestore();
    database.close();
  }
});

test("resolved COMMENTED self review consumes only its answered request and prevents duplicate claiming", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "a".repeat(40);
    const requestedAt = "2026-08-21T00:00:00.000Z";
    const submittedAt = "2026-08-21T00:01:00.000Z";
    const request = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook" as const,
      requestAuthority: "assignment" as const,
      requestedAt,
    };
    repositories.upsertReviewRequest(request);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!queued) throw new Error("expected queued review");
    // Only the authenticated production observer may assert RESOLVED COMMENTED.
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "RESOLVED",
      reviewState: "COMMENTED",
      verifiedCommentReview: true,
      requestEpoch: requestedAt,
      submittedAt,
    });
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(
      {
        state: "COMPLETED",
        completion_code: "remote_review_verified",
      },
    );
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, requestedAt)).toBeTrue();
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, "b".repeat(40), requestedAt)).toBeFalse();
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(reviewIdentity, ciProof.passed),
      ),
    ).toBeNull();
    repositories.upsertReviewRequest(request);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([{ headSha, reviewState: "COMMENTED" }]);
    // An already queued delayed writer must also lose at the claim boundary.
    database.sqlite
      .query("UPDATE review_jobs SET state = 'QUEUED', request_authority = 'manual' WHERE id = ?")
      .run(queued.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
    const newerRequestAt = "2026-08-21T00:02:00.000Z";
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, newerRequestAt)).toBeFalse();
    repositories.upsertReviewRequest({ ...request, requestedAt: newerRequestAt });
    expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
  } finally {
    database.close();
  }
});

test("outbox delivery can be claimed and sent only once", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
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

function claimDashboardExecution(repositories: Repositories, pullRequestNumber = 7) {
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    pullRequestNumber,
    "a".repeat(40),
    "PASSED",
    undefined,
    reviewIdentity,
    false,
    false,
    0,
    undefined,
    ciObservationPolicy(reviewIdentity, ciProof.passed),
  );
  if (!queued) throw new Error("expected queued dashboard execution");
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || job.id !== queued.id) throw new Error("expected claimed dashboard execution");
  return { ...job, claimToken: job.claimToken };
}

function queueDashboardJob(repositories: Repositories) {
  const headSha = "a".repeat(40);
  const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 7, headSha, "PASSED");
  const job = repositories.enqueueReviewForPassedHead(
    repository.id,
    7,
    headSha,
    reviewIdentity,
    snapshotId,
    true,
    0,
    "manual",
  );
  if (!job) throw new Error("expected queued dashboard job");
  return job;
}

function dashboardCancellationState(database: ParangDatabase) {
  return {
    jobs: database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all(),
    runs: database.sqlite.query("SELECT * FROM review_runs ORDER BY id").all(),
    audit: database.sqlite.query("SELECT * FROM audit_log ORDER BY id").all(),
    sessions: database.sqlite.query("SELECT * FROM review_sessions ORDER BY id").all(),
    allocations: database.sqlite.query("SELECT * FROM review_lane_allocations ORDER BY id").all(),
    publications: database.sqlite.query("SELECT * FROM review_publication_intents ORDER BY id").all(),
    actions: database.sqlite.query("SELECT * FROM action_reservations ORDER BY id").all(),
  };
}

test("dashboard review executions expose live runs without legacy sessions or claim authority", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = claimDashboardExecution(repositories);
    const startedAt = "2026-09-01T12:00:00.000Z";
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(startedAt, job.claimToken);
    database.sqlite.query("UPDATE review_jobs SET started_at = NULL WHERE id = ?").run(job.id);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_sessions").get()).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_agent_trees_v2").get()).toEqual({ count: 0 });
    const executions = repositories.dashboardReviewExecutions();
    expect(executions).toEqual([
      {
        jobId: job.id,
        repositoryId: repository.id,
        repositoryLabel: "acme/widget",
        pullRequestNumber: 7,
        pullRequestUrl: "https://github.com/acme/widget/pull/7",
        headSha: "a".repeat(40),
        attempt: 1,
        state: "RUNNING",
        startedAt,
        environmentId: "local",
        environmentLabel: "Local",
        cancellable: true,
        summary: "Review is running.",
      },
    ]);
    expect(JSON.stringify(executions)).not.toContain(job.claimToken);
    expect(JSON.stringify(executions)).not.toContain(job.evidenceEpoch!);
    const query = spyOn(database.sqlite, "query");
    try {
      repositories.dashboardReviewExecutions();
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]?.[0]).not.toMatch(/review_sessions|review_agent_trees|completed_review_snapshots/);
    } finally {
      query.mockRestore();
    }
  } finally {
    database.close();
  }
});

test("dashboard review executions retain verified APPROVED, CHANGES_REQUESTED, and advanced-head COMMENTED results", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.enterprise.example" });
    const states = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"] as const;
    for (const [index, reviewState] of states.entries()) {
      const job = claimDashboardExecution(repositories, index + 1);
      const reviewHeadSha = reviewState === "COMMENTED" ? "B".repeat(40) : job.headSha;
      const submittedAt = "2026-09-01T12:00:01+01:00";
      const detail = {
        reviewId: index + 41,
        reviewState,
        reviewHeadSha,
        submittedAt,
        admittedHeadSha: job.headSha,
        pullRequestUrl: "https://attacker.invalid/secret",
        reviewUrl: "javascript:secret",
        stdout: "secret-output",
        stderr: "secret-error",
      };
      repositories.completeReviewJobAfterGjc(job.id, job.claimToken, detail, {
        kind: "review_submitted",
        code: "gjc_formal_review_submitted",
        phase: "agent",
        retry: "none",
        detail,
      });
      // A later mutable PR snapshot must never rewrite this attempt's evidence.
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: index + 1,
        headSha: "c".repeat(40),
        status: "RESOLVED",
        reviewState: "CHANGES_REQUESTED",
        submittedAt: "2026-09-02T00:00:00Z",
      });
      const execution = repositories.dashboardReviewExecutions().find((row) => row.jobId === job.id);
      expect(execution).toMatchObject({
        state: "COMPLETED",
        headSha: job.headSha,
        cancellable: false,
        outcomeCode: "gjc_formal_review_submitted",
        summary: "Review submitted to GitHub.",
        result: {
          reviewState,
          headSha: reviewHeadSha,
          submittedAt,
          reviewUrl: `https://github.enterprise.example/acme/widget/pull/${index + 1}#pullrequestreview-${index + 41}`,
        },
      });
      expect(JSON.stringify(execution)).not.toContain("secret");
      expect(JSON.stringify(execution)).not.toContain(job.claimToken);
      database.sqlite
        .query("UPDATE review_runs SET detail_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...detail, admittedHeadSha: "d".repeat(40) }), job.claimToken);
      expect(repositories.dashboardReviewExecutions().find((row) => row.jobId === job.id)?.headSha).toBe(
        "d".repeat(40),
      );
      database.sqlite
        .query("UPDATE review_runs SET detail_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...detail, admittedHeadSha: "secret" }), job.claimToken);
      expect(repositories.dashboardReviewExecutions().find((row) => row.jobId === job.id)?.headSha).toBe(job.headSha);
    }
  } finally {
    database.close();
  }
});

test("dashboard review executions leave missing or malformed submission evidence Completed without a result", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = claimDashboardExecution(repositories);
    const valid = {
      reviewId: 17,
      reviewState: "APPROVED",
      reviewHeadSha: job.headSha,
      submittedAt: "2026-09-01T00:00:00Z",
    };
    repositories.completeReviewJobAfterGjc(job.id, job.claimToken, valid, {
      kind: "review_submitted",
      code: "gjc_formal_review_submitted",
      phase: "agent",
      retry: "none",
      detail: valid,
    });
    database.sqlite.query("UPDATE review_runs SET finished_at = NULL WHERE id = ?").run(job.claimToken);
    const malformed = [
      null,
      "{",
      "null",
      "[]",
      "{}",
      ...[
        { reviewState: "DISMISSED" },
        { reviewState: null },
        { reviewId: 0 },
        { reviewId: -1 },
        { reviewId: 1.5 },
        { reviewId: Number.MAX_SAFE_INTEGER + 1 },
        { reviewId: "17" },
        { reviewHeadSha: "secret" },
        { reviewHeadSha: null },
        { submittedAt: null },
        { submittedAt: "not-a-date-secret" },
        { submittedAt: "2026-02-30T00:00:00Z" },
        { submittedAt: "2026-09-01" },
        { submittedAt: "2026-09-01T24:00:00Z" },
      ].map((override) => JSON.stringify({ ...valid, ...override })),
    ];
    for (const detail of malformed) {
      database.sqlite.query("UPDATE review_runs SET detail_json = ? WHERE id = ?").run(detail, job.claimToken);
      const [execution] = repositories.dashboardReviewExecutions();
      expect(execution).toMatchObject({ state: "COMPLETED", cancellable: false });
      expect(execution?.result).toBeUndefined();
      expect(execution?.finishedAt).toBeUndefined();
      expect(execution?.summary).not.toMatch(/approved/i);
      expect(JSON.stringify(execution)).not.toContain("secret");
    }
    database.sqlite
      .query(
        "UPDATE review_runs SET detail_json = ?, outcome_kind = 'completed_publication', verdict = 'APPROVED' WHERE id = ?",
      )
      .run(JSON.stringify(valid), job.claimToken);
    expect(repositories.dashboardReviewExecutions()[0]?.result).toBeUndefined();
    for (const outcomeCode of [null, "publication_confirmed", "secret-outcome-code"]) {
      database.sqlite
        .query("UPDATE review_runs SET outcome_kind = 'review_submitted', outcome_code = ? WHERE id = ?")
        .run(outcomeCode, job.claimToken);
      const [execution] = repositories.dashboardReviewExecutions();
      expect(execution).toMatchObject({ state: "COMPLETED", cancellable: false });
      expect(execution?.result).toBeUndefined();
      expect(execution?.outcomeCode).toBeUndefined();
      expect(JSON.stringify(execution)).not.toContain("secret");
    }
    database.sqlite
      .query("UPDATE review_runs SET outcome_code = 'gjc_formal_review_submitted' WHERE id = ?")
      .run(job.claimToken);
    database.sqlite
      .query("UPDATE review_runs SET outcome_kind = 'review_submitted', state = 'FAILED' WHERE id = ?")
      .run(job.claimToken);
    expect(repositories.dashboardReviewExecutions()[0]?.result).toBeUndefined();
  } finally {
    database.close();
  }
});

test("dashboard review executions preserve safe failure and cancellation diagnoses without leaking payloads", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const secret = "ghp_PRIVATE_TOKEN<script>credential</script>";
    const cases = [
      {
        error: `GJC review session exited with code 23: ${secret}`,
        code: "runtime_failure",
        expected: "gjc_exit_23",
        summary: "GJC review process exited with code 23.",
      },
      {
        error: `GJC review session exited with code 137: ${secret}`,
        code: "retryable_lane_runtime_failure",
        expected: "gjc_exit_137",
        summary: "GJC review process exited with code 137.",
      },
      {
        error: `GJC main turn ended before submitting a formal review: ${secret}`,
        code: "runtime_failure",
        expected: "gjc_no_review_submitted",
        summary: "GJC ended without submitting a review.",
      },
      {
        error: `Command timed out: ${secret}`,
        code: "runtime_failure",
        expected: "timeout",
        summary: "Review execution timed out.",
      },
      ...["45", "60", "1440"].map((minutes) => ({
        error: `Review session exceeded its ${minutes} minute deadline.: ${secret}`,
        code: "runtime_failure",
        expected: "timeout",
        summary: "Review execution timed out.",
      })),
      {
        error: `GraphQL: API rate limit exceeded ${secret}`,
        code: "runtime_failure",
        expected: "rate_limited",
        summary: "Rate limiting interrupted review execution.",
      },
      {
        error: `Model provider rate limit exceeded ${secret}`,
        code: "runtime_failure",
        expected: "rate_limited",
        summary: "Rate limiting interrupted review execution.",
      },
      {
        error: secret,
        code: "review_session_stale",
        expected: "review_session_stale",
        summary: "Review execution exceeded its deadline.",
      },
      {
        error: secret,
        code: "cancelled_by_dashboard",
        expected: "cancelled_by_dashboard",
        summary: "Stopped from the dashboard.",
        cancelled: true,
      },
      {
        error: secret,
        code: "cancelled_by_chat",
        expected: "cancelled_by_chat",
        summary: "Stopped from chat.",
        cancelled: true,
      },
      {
        error: secret,
        code: "head_changed",
        expected: "head_changed",
        summary: "Pull request head changed after admission.",
        cancelled: true,
      },
      { error: secret, code: secret, expected: undefined, summary: "Review execution failed." },
      { error: secret, code: secret, expected: undefined, summary: "Review execution was cancelled.", cancelled: true },
      {
        error: `GJC review session exited with code 999999: ${secret}`,
        code: secret,
        expected: undefined,
        summary: "Review execution failed.",
      },
      {
        error: "Worker lease expired during recovery",
        code: null,
        expected: "lease_expired",
        summary: "Worker lease expired before review execution completed.",
      },
    ];
    for (const [index, fixture] of cases.entries()) {
      const job = claimDashboardExecution(repositories, index + 1);
      const detail = {
        error: secret,
        stdout: secret,
        stderr: secret,
        sessionId: secret,
        claimToken: job.claimToken,
        code: secret,
      };
      if (fixture.cancelled) repositories.cancelReviewJob(job.id, job.claimToken, fixture.error, detail);
      else repositories.failReviewJob(job.id, job.claimToken, fixture.error, detail);
      database.sqlite.query("UPDATE review_runs SET outcome_code = ? WHERE id = ?").run(fixture.code, job.claimToken);
      const execution = repositories.dashboardReviewExecutions().find((row) => row.jobId === job.id);
      expect(execution).toMatchObject({
        state: fixture.cancelled ? "CANCELLED" : "FAILED",
        cancellable: false,
        summary: fixture.summary,
      });
      expect(execution?.outcomeCode).toBe(fixture.expected);
      expect(execution?.result).toBeUndefined();
      expect(execution?.summary.length).toBeLessThan(160);
      expect(JSON.stringify(execution)).not.toContain(secret);
      expect(JSON.stringify(execution)).not.toContain(job.claimToken);
      expect(JSON.stringify(execution)).not.toMatch(/stdout|stderr|detail_json|sessionId|claimToken/);
    }
  } finally {
    database.close();
  }
});

test("dashboard review executions isolate retry history from newer results and job timestamps", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const first = claimDashboardExecution(repositories);
    const firstStart = "2026-09-01T00:00:00Z";
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(firstStart, first.claimToken);
    expect(deferClaimedReview(repositories, first)).toBeTrue();
    const second = repositories.claimNextReviewJob();
    if (!second?.claimToken) throw new Error("expected second dashboard execution");
    const running = repositories.dashboardReviewExecutions();
    expect(running.map((row) => ({ attempt: row.attempt, state: row.state, cancellable: row.cancellable }))).toEqual([
      { attempt: 2, state: "RUNNING", cancellable: true },
      { attempt: 1, state: "CANCELLED", cancellable: false },
    ]);
    expect(running[1]).toMatchObject({ startedAt: firstStart, outcomeCode: "runtime_failure" });
    const detail = {
      reviewId: 31,
      reviewState: "COMMENTED",
      reviewHeadSha: "b".repeat(40),
      submittedAt: "2026-09-02T00:00:00Z",
    };
    repositories.completeReviewJobAfterGjc(second.id, second.claimToken, detail, {
      kind: "review_submitted",
      code: "gjc_formal_review_submitted",
      phase: "agent",
      retry: "none",
      detail,
    });
    database.sqlite.query("UPDATE review_jobs SET started_at = NULL, finished_at = NULL WHERE id = ?").run(second.id);
    const completed = repositories.dashboardReviewExecutions();
    expect(completed.find((row) => row.attempt === 1)).toEqual(running[1]);
    expect(completed.find((row) => row.attempt === 2)).toMatchObject({
      state: "COMPLETED",
      cancellable: false,
      result: { reviewState: "COMMENTED" },
    });
    expect(completed.find((row) => row.attempt === 2)?.finishedAt).toBeDefined();
  } finally {
    database.close();
  }
});

test("dashboard review executions only allow cancellation for the exact live claim and epoch", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = claimDashboardExecution(repositories);
    const future = "2999-01-01T00:00:00Z";
    const ownershipCases = [
      {
        token: "stale-token",
        epoch: job.evidenceEpoch!,
        request: null,
        fingerprint: job.ciFingerprint ?? null,
        state: "RUNNING",
        lease: future,
      },
      {
        token: job.claimToken,
        epoch: "stale-epoch",
        request: null,
        fingerprint: job.ciFingerprint ?? null,
        state: "RUNNING",
        lease: future,
      },
      {
        token: job.claimToken,
        epoch: null,
        request: null,
        fingerprint: job.ciFingerprint ?? null,
        state: "RUNNING",
        lease: future,
      },
      {
        token: job.claimToken,
        epoch: job.evidenceEpoch!,
        request: "stale-request",
        fingerprint: job.ciFingerprint ?? null,
        state: "RUNNING",
        lease: future,
      },
      {
        token: job.claimToken,
        epoch: job.evidenceEpoch!,
        request: null,
        fingerprint: "stale-ci",
        state: "RUNNING",
        lease: future,
      },
      {
        token: job.claimToken,
        epoch: job.evidenceEpoch!,
        request: null,
        fingerprint: job.ciFingerprint ?? null,
        state: "QUEUED",
        lease: future,
      },
      {
        token: job.claimToken,
        epoch: job.evidenceEpoch!,
        request: null,
        fingerprint: job.ciFingerprint ?? null,
        state: "RUNNING",
        lease: "2000-01-01T00:00:00Z",
      },
      {
        token: job.claimToken,
        epoch: job.evidenceEpoch!,
        request: null,
        fingerprint: job.ciFingerprint ?? null,
        state: "RUNNING",
        lease: null,
      },
    ];
    for (const fixture of ownershipCases) {
      database.sqlite
        .query(
          "UPDATE review_jobs SET claim_token = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, state = ?, lease_expires_at = ? WHERE id = ?",
        )
        .run(fixture.token, fixture.epoch, fixture.request, fixture.fingerprint, fixture.state, fixture.lease, job.id);
      expect(repositories.dashboardReviewExecutions()[0]).toMatchObject({ state: "RUNNING", cancellable: false });
      const card = repositories.dashboardStatus().cards.find((candidate) => candidate.jobId === job.id);
      expect(card?.cancellation).toBeUndefined();
      expect(card?.cancellable ?? false).toBeFalse();
      const before = dashboardCancellationState(database);
      expect(repositories.cancelDashboardExecution(job.id, "cancelled_by_dashboard", 1)).toEqual({
        outcome: "terminal",
      });
      expect(dashboardCancellationState(database)).toEqual(before);
    }
    database.sqlite
      .query(
        "UPDATE review_jobs SET claim_token = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, state = 'RUNNING', lease_expires_at = ? WHERE id = ?",
      )
      .run(job.claimToken, job.evidenceEpoch!, job.requestEpoch ?? null, job.ciFingerprint ?? null, future, job.id);
    expect(repositories.dashboardReviewExecutions()[0]?.cancellable).toBeTrue();
    database.sqlite
      .query(
        "INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch) VALUES (?, ?, 2, 'RUNNING', ?, ?)",
      )
      .run("orphaned-claim", job.id, "2026-09-01T00:00:00Z", job.evidenceEpoch!);
    expect(repositories.dashboardReviewExecutions().find((row) => row.attempt === 2)?.cancellable).toBeFalse();
    const card = repositories.dashboardStatus().cards.find((candidate) => candidate.jobId === job.id);
    expect(card).toMatchObject({ cancellable: true, cancellation: { kind: "execution", attempt: 1 } });
    expect(JSON.stringify(card)).not.toContain(job.claimToken);
    expect(JSON.stringify(card)).not.toContain("orphaned-claim");
    database.sqlite.query("UPDATE review_runs SET state = 'FAILED' WHERE id = ?").run(job.claimToken);
    expect(repositories.dashboardReviewExecutions().every((row) => !row.cancellable)).toBeTrue();
    expect(
      repositories.dashboardStatus().cards.find((candidate) => candidate.jobId === job.id)?.cancellation,
    ).toBeUndefined();
    expect(repositories.cancelDashboardExecution(job.id, "cancelled_by_dashboard", 1)).toEqual({ outcome: "terminal" });
  } finally {
    database.close();
  }
});

test("dashboard attempt cancellation rejects stale retry controls without changing the current execution", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const first = claimDashboardExecution(repositories);
    const displayed = repositories.dashboardReviewExecutions()[0]!;
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === first.id)?.cancellation).toEqual({
      kind: "execution",
      attempt: 1,
    });
    expect(deferClaimedReview(repositories, first)).toBeTrue();
    expect(repositories.cancelDashboardExecution(first.id, "cancelled_by_dashboard", displayed.attempt)).toEqual({
      outcome: "terminal",
    });
    const second = repositories.claimNextReviewJob();
    if (!second?.claimToken) throw new Error("expected retried dashboard execution");
    const before = repositories.dashboardReviewExecutions();
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === second.id)?.cancellation).toEqual({
      kind: "execution",
      attempt: 2,
    });
    const stateBefore = dashboardCancellationState(database);
    expect(
      repositories.cancelDashboardExecution(first.id, "cancelled_by_dashboard", undefined as unknown as number),
    ).toEqual({
      outcome: "terminal",
    });
    expect(dashboardCancellationState(database)).toEqual(stateBefore);
    for (const attempt of [
      null,
      "2",
      displayed.attempt,
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(repositories.cancelDashboardExecution(first.id, "cancelled_by_dashboard", attempt as number)).toEqual({
        outcome: "terminal",
      });
      expect(repositories.dashboardReviewExecutions()).toEqual(before);
      expect(dashboardCancellationState(database)).toEqual(stateBefore);
    }
    expect(repositories.hasLiveReviewClaim(second.id, second.claimToken)).toBeTrue();
    expect(repositories.cancelDashboardExecution(second.id, "cancelled_by_dashboard", 2)).toEqual({
      outcome: "cancelled",
      jobId: second.id,
    });
    expect(repositories.dashboardReviewExecutions().find((row) => row.attempt === 1)).toEqual(
      before.find((row) => row.attempt === 1),
    );
    expect(repositories.dashboardReviewExecutions().find((row) => row.attempt === 2)).toMatchObject({
      state: "CANCELLED",
      cancellable: false,
    });
    expect(repositories.hasLiveReviewClaim(second.id, second.claimToken)).toBeFalse();
    expect(repositories.cancelDashboardExecution(second.id, "cancelled_by_dashboard", 2)).toEqual({
      outcome: "terminal",
    });
    expect(repositories.cancelDashboardExecution("missing-job", "cancelled_by_dashboard", 1)).toEqual({
      outcome: "not_found",
    });
  } finally {
    database.close();
  }
});

test("dashboard queued cancellation requires a complete current queue target and changes no execution history", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = queueDashboardJob(repositories);
    const card = repositories.dashboardStatus().cards.find((candidate) => candidate.jobId === job.id);
    expect(card).toMatchObject({
      kind: "QUEUED",
      cancellable: true,
      cancellation: { kind: "queued", queuedAt: job.requestedAt, afterAttempt: 0 },
    });
    // A manual queue has no assignment timestamp; cancellation binds the job timestamp instead.
    expect(card?.requestedAt).toBeUndefined();
    const before = dashboardCancellationState(database);
    expect(
      Reflect.apply(repositories.cancelDashboardQueuedJob, repositories, [job.id, "cancelled_by_dashboard"]),
    ).toEqual({
      outcome: "terminal",
    });
    expect(dashboardCancellationState(database)).toEqual(before);
    for (const queuedAt of [undefined, null, "", "   ", 123]) {
      expect(repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", queuedAt as string, 0)).toEqual({
        outcome: "terminal",
      });
      expect(dashboardCancellationState(database)).toEqual(before);
    }
    for (const afterAttempt of [
      undefined,
      null,
      "0",
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      1,
    ]) {
      expect(
        repositories.cancelDashboardQueuedJob(
          job.id,
          "cancelled_by_dashboard",
          job.requestedAt,
          afterAttempt as number,
        ),
      ).toEqual({
        outcome: "terminal",
      });
      expect(dashboardCancellationState(database)).toEqual(before);
    }
    expect(repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", `${job.requestedAt} `, 0)).toEqual({
      outcome: "terminal",
    });
    expect(repositories.cancelDashboardExecution(job.id, "cancelled_by_dashboard", 1)).toEqual({ outcome: "terminal" });
    expect(dashboardCancellationState(database)).toEqual(before);
    expect(repositories.cancelDashboardQueuedJob("missing-job", "cancelled_by_dashboard", job.requestedAt, 0)).toEqual({
      outcome: "not_found",
    });
    expect(repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", job.requestedAt, 0)).toEqual({
      outcome: "cancelled",
      jobId: job.id,
    });
    const cancelled = dashboardCancellationState(database);
    expect(cancelled.jobs).toMatchObject([{ id: job.id, state: "CANCELLED", claim_token: null }]);
    expect(cancelled.runs).toEqual(before.runs);
    expect(cancelled.audit).toHaveLength(before.audit.length + 1);
    expect(repositories.operatorRetryDisposition(job.id)).toMatchObject({
      outcome: "retryable",
      jobId: job.id,
      stopToken: expect.any(String),
    });
    expect(
      repositories.dashboardStatus().cards.find((candidate) => candidate.jobId === job.id)?.cancellation,
    ).toBeUndefined();
    expect(repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", job.requestedAt, 0)).toEqual({
      outcome: "terminal",
    });
    expect(dashboardCancellationState(database)).toEqual(cancelled);
  } finally {
    database.close();
  }
});

test("dashboard queued cancellation rejects claim and retry ABA while Overview advances its queue target", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = queueDashboardJob(repositories);
    const initial = repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)?.cancellation;
    if (initial?.kind !== "queued") throw new Error("expected initial queue target");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected claimed queue job");
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)?.cancellation).toEqual({
      kind: "execution",
      attempt: 1,
    });
    const claimed = dashboardCancellationState(database);
    expect(
      repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", initial.queuedAt, initial.afterAttempt),
    ).toEqual({
      outcome: "terminal",
    });
    expect(dashboardCancellationState(database)).toEqual(claimed);
    expect(repositories.hasLiveReviewClaim(job.id, running.claimToken)).toBeTrue();
    expect(deferClaimedReview(repositories, running)).toBeTrue();
    const retried = repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)?.cancellation;
    expect(retried).toEqual({ kind: "queued", queuedAt: initial.queuedAt, afterAttempt: 1 });
    if (retried?.kind !== "queued") throw new Error("expected retried queue target");
    const requeued = dashboardCancellationState(database);
    expect(
      repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", initial.queuedAt, initial.afterAttempt),
    ).toEqual({
      outcome: "terminal",
    });
    expect(repositories.cancelDashboardExecution(job.id, "cancelled_by_dashboard", 1)).toEqual({ outcome: "terminal" });
    expect(dashboardCancellationState(database)).toEqual(requeued);

    // A new enqueue timestamp also invalidates a target, even without an intervening attempt.
    const nextQueuedAt = new Date(Date.parse(retried.queuedAt) + 1_000).toISOString();
    database.sqlite.query("UPDATE review_jobs SET requested_at = ? WHERE id = ?").run(nextQueuedAt, job.id);
    const refreshed = dashboardCancellationState(database);
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)?.cancellation).toEqual({
      kind: "queued",
      queuedAt: nextQueuedAt,
      afterAttempt: 1,
    });
    expect(
      repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", retried.queuedAt, retried.afterAttempt),
    ).toEqual({
      outcome: "terminal",
    });
    expect(dashboardCancellationState(database)).toEqual(refreshed);
    expect(repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", nextQueuedAt, 1)).toEqual({
      outcome: "cancelled",
      jobId: job.id,
    });
    expect(dashboardCancellationState(database).runs).toEqual(requeued.runs);
  } finally {
    database.close();
  }
});

test("dashboard queued cancellation rejects a residual claim or orphan live run even with a matching generation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = queueDashboardJob(repositories);
    database.sqlite.query("UPDATE review_jobs SET claim_token = 'residual-claim' WHERE id = ?").run(job.id);
    const claimed = dashboardCancellationState(database);
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)).toMatchObject({
      cancellable: false,
    });
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)?.cancellation).toBeUndefined();
    expect(repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", job.requestedAt, 0)).toEqual({
      outcome: "terminal",
    });
    expect(dashboardCancellationState(database)).toEqual(claimed);
    database.sqlite.query("UPDATE review_jobs SET claim_token = NULL WHERE id = ?").run(job.id);
    database.sqlite
      .query(
        "INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES ('orphan-run', ?, 1, 'RUNNING', ?)",
      )
      .run(job.id, job.requestedAt);
    const orphaned = dashboardCancellationState(database);
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)).toMatchObject({
      cancellable: false,
    });
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)?.cancellation).toBeUndefined();
    expect(repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", job.requestedAt, 1)).toEqual({
      outcome: "terminal",
    });
    expect(dashboardCancellationState(database)).toEqual(orphaned);
  } finally {
    database.close();
  }
});

test("dashboard exact execution and queue targets cannot bypass any committed publication boundary", () => {
  for (const queued of [false, true]) {
    for (const state of ["POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED", "ABSENT"] as const) {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        markLocalReady(repositories);
        repositories.upsertRepository(repository);
        const job = queueDashboardJob(repositories);
        const running = repositories.claimNextReviewJob();
        if (!running?.claimToken || !running.evidenceEpoch) throw new Error("expected publication owner");
        if (queued) expect(deferClaimedReview(repositories, running)).toBeTrue();
        const displayed = repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)?.cancellation;
        if (!displayed) throw new Error("expected unfenced cancellation target");
        const identity: PublicationIntentV2Identity = {
          channel: "ci_failure",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: job.headSha,
          baseSha: reviewIdentity.baseSha,
          verdict: "APPROVED",
          evidenceEpoch: running.evidenceEpoch,
          reviewConfigId: reviewIdentity.reviewConfigId,
          policyDigest: "f".repeat(64),
          observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
          projectionDigest: reviewIdentity.projectionDigest,
          descriptionSnapshotKey: makeDescriptionSnapshotKey({
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: job.headSha,
            baseSha: reviewIdentity.baseSha,
            observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
          }),
        };
        database.sqlite.exec("UPDATE repositories SET github_host = 'github.com'");
        const action = repositories.materializePublicationIntentV2({
          ...identity,
          ...publisherIdentity,
          body: `dashboard cancellation fence\n${publicationMarkerV2(identity)}`,
        });
        database.sqlite
          .query(
            "UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ? WHERE id = ?",
          )
          .run(job.id, running.evidenceEpoch, running.claimToken, action.actionId);
        expect(repositories.dashboardStatus().cards.find((card) => card.jobId === job.id)).toMatchObject({
          cancellable: true,
          cancellation: displayed,
        });
        const timestamp = new Date().toISOString();
        database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ?").run(action.actionId);
        database.sqlite
          .query(
            "UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'formal_review', publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ?",
          )
          .run(timestamp, action.actionId);
        database.sqlite
          .query(
            "UPDATE action_reservations SET state = ?, owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ?, publication_target = 'formal_review', post_fenced_at = ?, confirmed_at = CASE WHEN ? = 'CONFIRMED' THEN ? ELSE NULL END, updated_at = ? WHERE id = ?",
          )
          .run(
            state,
            job.id,
            running.evidenceEpoch,
            running.claimToken,
            timestamp,
            state,
            timestamp,
            timestamp,
            action.actionId,
          );
        const cards = repositories.dashboardStatus().cards;
        expect(cards).toHaveLength(1);
        expect(cards[0]?.cancellable).toBeFalse();
        expect(cards[0]?.cancellation).toBeUndefined();
        const before = dashboardCancellationState(database);
        const result =
          displayed.kind === "execution"
            ? repositories.cancelDashboardExecution(job.id, "cancelled_by_dashboard", displayed.attempt)
            : repositories.cancelDashboardQueuedJob(
                job.id,
                "cancelled_by_dashboard",
                displayed.queuedAt,
                displayed.afterAttempt,
              );
        expect(result).toEqual({ outcome: "terminal" });
        expect(dashboardCancellationState(database)).toEqual(before);
        // A forged opposite target cannot bypass the publication fence either.
        expect(
          queued
            ? repositories.cancelDashboardExecution(job.id, "cancelled_by_dashboard", 1)
            : repositories.cancelDashboardQueuedJob(job.id, "cancelled_by_dashboard", job.requestedAt, 1),
        ).toEqual({ outcome: "terminal" });
        expect(dashboardCancellationState(database)).toEqual(before);
      } finally {
        database.close();
      }
    }
  }
  // 1000 queued executions against a 92-migration database exceed the 5s runner
  // default under full-suite load (measured 6.3s). Assertions are unchanged.
}, 30_000);

test("dashboard review executions bound deterministic history to 200 rows with newest active attempts first", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = claimDashboardExecution(repositories);
    const older = "2026-08-01T00:00:00Z";
    const newest = "2026-09-01T00:00:00Z";
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(older, job.claimToken);
    for (let attempt = 2; attempt <= 205; attempt += 1) {
      database.sqlite
        .query("INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES (?, ?, ?, 'COMPLETED', ?)")
        .run(`private-run-${attempt}`, job.id, attempt, attempt === 2 ? newest : older);
    }
    database.sqlite
      .query("INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES (?, ?, 206, 'RUNNING', ?)")
      .run("private-orphan-run", job.id, newest);
    const rows = repositories.dashboardReviewExecutions();
    expect(rows).toHaveLength(200);
    expect(rows.map((row) => row.attempt)).toEqual([
      206,
      1,
      2,
      ...Array.from({ length: 197 }, (_, index) => 205 - index),
    ]);
    expect(repositories.dashboardReviewExecutions()).toEqual(rows);
    expect(rows.filter((row) => row.cancellable).map((row) => row.attempt)).toEqual([1]);
    expect(JSON.stringify(rows)).not.toContain("private-");
  } finally {
    database.close();
  }
});

test("dashboard status exposes bounded failed and user-stopped inactive rows as noncancellable", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const stoppedIds: string[] = [];
    for (let index = 0; index <= 50; index += 1) {
      const job = repositories.recordCiAndEnqueue(
        repository.id,
        index + 1,
        index.toString(16).padStart(40, "0"),
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(reviewIdentity, ciProof.passed),
      );
      if (!job) throw new Error("expected a queued review job");
      const reason = index % 2 === 0 ? "cancelled_by_dashboard" : "cancelled_by_chat";
      expect(repositories.cancelDashboardJob(job.id, reason)).toMatchObject({ outcome: "cancelled", jobId: job.id });
      stoppedIds.push(job.id);
    }
    const disallowed = repositories.recordCiAndEnqueue(
      repository.id,
      1000,
      "d".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!disallowed) throw new Error("expected a disallowed stopped row");
    expect(repositories.cancelDashboardJob(disallowed.id, "worker_failure")).toMatchObject({
      outcome: "cancelled",
      jobId: disallowed.id,
    });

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
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "f".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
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
    markLocalReady(repositories);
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
    const stopped = repositories.recordCiAndEnqueue(
      configured.id,
      10,
      "d".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    if (!stopped) throw new Error("expected a queued stopped job");
    expect(repositories.cancelDashboardJob(stopped.id, "cancelled_by_dashboard")).toMatchObject({
      outcome: "cancelled",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha: "b".repeat(40),
      status: "STALE",
      staleReason: "closed",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 9,
      headSha: "c".repeat(40),
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-20T00:00:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 10,
      headSha: "d".repeat(40),
      status: "STALE",
      staleReason: "closed",
    });
    const historical = repositories.recordCiAndEnqueue(
      configured.id,
      11,
      "1".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    if (!historical) throw new Error("expected a historical completed job");
    const historicalClaim = repositories.claimNextReviewJob();
    if (!historicalClaim?.claimToken) throw new Error("expected a historical completed claim");
    repositories.completeReviewJob(historicalClaim.id, historicalClaim.claimToken, "APPROVED", {
      publicationBody: "historical completion",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 11,
      headSha: "2".repeat(40),
      status: "STALE",
      staleReason: "merged",
    });
    expect(repositories.dashboardStatus().jobs.map((job) => job.pullRequestNumber)).toEqual([7]);
    expect(repositories.dashboardStatus().cards.some((card) => card.pullRequestNumber === 11)).toBeFalse();
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      {
        pullRequestNumber: 9,
        reviewState: "CHANGES_REQUESTED",
        tag: "MERGED WITHOUT FIX",
      },
    ]);
    expect(() =>
      repositories.recordCompletedReviewSnapshot({
        repositoryId: configured.id,
        pullRequestNumber: 10,
        headSha: "d".repeat(40),
        status: "MERGED",
        reviewState: "APPROVED",
        submittedAt: "2026-08-20T00:00:00.000Z",
      }),
    ).toThrow(TypeError);
    repositories.recordDiscoveryHealth(configured.id, "completed_reviews", "success");
    database.sqlite
      .query(
        "UPDATE completed_review_snapshots SET observed_at = '2000-01-01T00:00:00.000Z' WHERE pull_request_number = 9",
      )
      .run();
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      { pullRequestNumber: 9, tag: "MERGED WITHOUT FIX" },
    ]);

    const currentHead = "e".repeat(40);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha: currentHead,
      source: "poll",
      requestedAt: "2026-08-21T00:01:00.000Z",
    });
    expect(repositories.dashboardStatus().cards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pullRequestNumber: 8, headSha: currentHead, kind: "REQUESTED_AWAITING_CI" }),
      ]),
    );
  } finally {
    database.close();
  }
});

test("dashboard status retains the current completed card after substantial irrelevant snapshot history", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    const headSha = "a".repeat(40);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 23,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-20T00:00:00.000Z",
    });
    const insertSnapshot = database.sqlite.query(
      "INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, head_sha, status, stale_reason, observed_at) VALUES (?, ?, ?, ?, 'STALE', 'unrelated', ?)",
    );
    for (let index = 0; index < 10_000; index += 1)
      insertSnapshot.run(
        `historical-dashboard-snapshot-${index}`,
        repository.id,
        23,
        headSha,
        "2026-08-20T00:01:00.000Z",
      );

    const status = repositories.dashboardStatus();

    expect(status.completedReviews).toEqual([
      expect.objectContaining({
        repositoryId: repository.id,
        pullRequestNumber: 23,
        headSha,
        reviewState: "APPROVED",
        submittedAt: "2026-08-20T00:00:00.000Z",
      }),
    ]);
    expect(status.cards).toEqual([
      expect.objectContaining({
        repositoryId: repository.id,
        pullRequestNumber: 23,
        headSha,
        kind: "COMPLETED",
      }),
    ]);
  } finally {
    database.close();
  }
}, 15_000);

const snapshotObservedAt = (minute: number): string => new Date(Date.UTC(2026, 7, 21, 0, minute)).toISOString();

test("repeated identical completed-review observations keep only the first and last row of each run", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    const rows = () =>
      database.sqlite
        .query<{ id: string; status: string; request_epoch: string | null; observed_at: string }, []>(
          "SELECT id, status, request_epoch, observed_at FROM completed_review_snapshots WHERE pull_request_number = 7 ORDER BY rowid",
        )
        .all();
    const resolved = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      status: "RESOLVED" as const,
      reviewState: "APPROVED" as const,
      submittedAt: "2026-08-20T00:00:00.000Z",
    };
    const stale = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "b".repeat(40),
      status: "STALE" as const,
      staleReason: "stale_head",
    };
    const ids = [resolved, resolved, resolved, stale, stale, resolved].map((observation, minute) =>
      repositories.recordCompletedReviewSnapshot({ ...observation, observedAt: snapshotObservedAt(minute) }),
    );
    const row = (index: number, status: string, request_epoch: string | null = null) => ({
      id: ids[index]!,
      status,
      request_epoch,
      observed_at: snapshotObservedAt(index),
    });
    expect(rows()).toEqual([
      row(0, "RESOLVED"),
      row(2, "RESOLVED"),
      row(3, "STALE"),
      row(4, "STALE"),
      row(5, "RESOLVED"),
    ]);

    // Every later identical pass replaces only the run's last row, so its time advances.
    for (let minute = 6; minute < 12; minute += 1)
      ids.push(repositories.recordCompletedReviewSnapshot({ ...resolved, observedAt: snapshotObservedAt(minute) }));
    expect(rows()).toEqual([
      row(0, "RESOLVED"),
      row(2, "RESOLVED"),
      row(3, "STALE"),
      row(4, "STALE"),
      row(5, "RESOLVED"),
      row(11, "RESOLVED"),
    ]);

    // Any changed field, here the answered request epoch, starts a new run.
    const requestEpoch = "2026-08-19T00:00:00.000Z";
    for (let minute = 12; minute < 15; minute += 1)
      ids.push(
        repositories.recordCompletedReviewSnapshot({
          ...resolved,
          requestEpoch,
          observedAt: snapshotObservedAt(minute),
        }),
      );
    expect(rows().slice(5)).toEqual([
      row(11, "RESOLVED"),
      row(12, "RESOLVED", requestEpoch),
      row(14, "RESOLVED", requestEpoch),
    ]);
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, resolved.headSha, requestEpoch)).toBeTrue();
    repositories.recordCompletedReviewSnapshot({ ...resolved, observedAt: snapshotObservedAt(15) });
    expect(rows()).toHaveLength(9);
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, resolved.headSha, requestEpoch)).toBeFalse();
  } finally {
    database.close();
  }
});

test("a completed-review observation that differs in any one field from its neighbours is kept", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    const approved = {
      repositoryId: repository.id,
      headSha: "a".repeat(40),
      status: "RESOLVED" as const,
      reviewState: "APPROVED" as const,
      submittedAt: "2026-08-20T00:00:00.000Z",
    };
    const changesRequested = { ...approved, reviewState: "CHANGES_REQUESTED" as const };
    const closed = {
      repositoryId: repository.id,
      headSha: "a".repeat(40),
      status: "STALE" as const,
      staleReason: "closed",
    };
    const comment = { ...approved, reviewState: "COMMENTED" as const, verifiedCommentReview: true };
    const published = { ...comment, publisherUserId: "123", githubHost: "github.com" };
    type Observation = Omit<Parameters<Repositories["recordCompletedReviewSnapshot"]>[0], "pullRequestNumber">;
    // X, X', X: X' differs from X in exactly the named field.
    const sequences: Record<string, readonly [Observation, Observation]> = {
      head_sha: [approved, { ...approved, headSha: "b".repeat(40) }],
      status: [changesRequested, { ...changesRequested, status: "MERGED" as const }],
      review_state: [approved, changesRequested],
      stale_reason: [closed, { ...closed, staleReason: "merged" }],
      submitted_at: [approved, { ...approved, submittedAt: "2026-08-20T00:01:00.000Z" }],
      verified_comment_review: [comment, { ...comment, verifiedCommentReview: false }],
      request_epoch: [approved, { ...approved, requestEpoch: "2026-08-19T00:00:00.000Z" }],
      publisher_user_id: [published, { ...published, publisherUserId: "456" }],
      github_host: [published, { ...published, githubHost: "ghe.example.com" }],
    };
    const fields = database.sqlite
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('completed_review_snapshots')")
      .all()
      .map(({ name }) => name)
      .filter((name) => !["id", "repository_id", "pull_request_number", "observed_at"].includes(name));
    expect(Object.keys(sequences).sort()).toEqual(fields.sort());
    for (const [index, [field, [first, changed]]] of Object.entries(sequences).entries()) {
      const pullRequestNumber = 100 + index;
      for (const observation of [first, changed, first])
        repositories.recordCompletedReviewSnapshot({ ...observation, pullRequestNumber });
      const rows = database.sqlite
        .query<Record<string, unknown>, [number]>(
          "SELECT * FROM completed_review_snapshots WHERE pull_request_number = ? ORDER BY rowid",
        )
        .all(pullRequestNumber);
      expect({ field, rows: rows.length }).toEqual({ field, rows: 3 });
      expect(rows[1]?.[field]).not.toEqual(rows[0]?.[field]);
    }
  } finally {
    database.close();
  }
});

test("a repeated completed-review observation still settles a job that failed since the previous pass", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const headSha = "a".repeat(40);
    const requestEpoch = "2026-08-21T00:00:00.000Z";
    repositories.upsertRepository({ ...repository, enabled: true, requirePassedCi: true });
    recordCurrentCiSnapshot(repositories, repository.id, 7, headSha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      headSha,
      { ...reviewIdentity, requestEpoch },
      undefined,
      true,
      17,
      "manual",
    );
    if (!queued) throw new Error("expected a queued manual review");
    const running = repositories.claimNextReviewJob();
    if (running?.id !== queued.id || !running.claimToken) throw new Error("expected the manual review to run");
    const completion = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "RESOLVED" as const,
      reviewState: "APPROVED" as const,
      requestEpoch,
      submittedAt: "2026-08-21T00:01:00.000Z",
    };
    // A running job belongs to its monitor: these passes leave it alone.
    repositories.recordCompletedReviewSnapshot(completion);
    repositories.recordCompletedReviewSnapshot(completion);
    repositories.failReviewJob(running.id, running.claimToken, "worker failed before observing remote review");
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      state: "FAILED",
    });
    const id = repositories.recordCompletedReviewSnapshot(completion);
    expect(
      database.sqlite.query("SELECT id FROM completed_review_snapshots WHERE pull_request_number = 7").all(),
    ).toHaveLength(2);
    expect(
      database.sqlite.query("SELECT id FROM completed_review_snapshots ORDER BY rowid DESC LIMIT 1").get(),
    ).toEqual({ id });
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(
      { state: "COMPLETED", completion_code: "remote_review_verified" },
    );
  } finally {
    database.close();
  }
});

test("a merged-without-fix card keeps the time of its first merged observation across repeated passes", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    for (let minute = 1; minute <= 5; minute += 1)
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 9,
        headSha: "c".repeat(40),
        status: "MERGED",
        reviewState: "CHANGES_REQUESTED",
        submittedAt: "2026-08-20T00:00:00.000Z",
        observedAt: snapshotObservedAt(minute),
      });
    expect(database.sqlite.query("SELECT observed_at FROM completed_review_snapshots ORDER BY rowid").all()).toEqual([
      { observed_at: snapshotObservedAt(1) },
      { observed_at: snapshotObservedAt(5) },
    ]);
    expect(repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 9)).toMatchObject({
      kind: "COMPLETED",
      tag: "MERGED WITHOUT FIX",
      updatedAt: snapshotObservedAt(1),
    });
  } finally {
    database.close();
  }
});

test("merged review dismissal is exact-epoch, idempotent, and reopens only on new evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    const mergedHead = "a".repeat(40);
    const mergedAt = "2026-08-20T00:00:00.000Z";
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 21,
      headSha: mergedHead,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: mergedAt,
    });
    expect(repositories.dashboardStatus().completedReviews).toHaveLength(1);
    const mergedDismissalAudits = () =>
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = ?")
        .get("dashboard.merged_review_dismissed");
    // The card's generation is its exact submittedAt; a missing, malformed, or stale one never hides it.
    expect(() =>
      repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, undefined as unknown as string),
    ).toThrow(TypeError);
    expect(() => repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, "")).toThrow(TypeError);
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, "not-a-time")).toBe("conflict");
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, "2026-08-19T00:00:00.000Z")).toBe(
      "conflict",
    );
    expect(repositories.dashboardStatus().completedReviews).toHaveLength(1);
    expect(mergedDismissalAudits()).toEqual({ count: 0 });
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, mergedAt)).toBe("dismissed");
    // #329: only the exact replay is already handled; a malformed or valid stale generation stays a conflict.
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, mergedAt)).toBe(
      "already_dismissed",
    );
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, "not-a-time")).toBe("conflict");
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, "2026-08-19T00:00:00.000Z")).toBe(
      "conflict",
    );
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = ?")
        .get("dashboard.merged_review_dismissed"),
    ).toEqual({ count: 1 });

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 21,
      headSha: mergedHead,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: mergedAt,
    });
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, "b".repeat(40), mergedAt)).toBe("conflict");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 21,
      headSha: "c".repeat(40),
      status: "STALE",
      staleReason: "closed",
    });
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead, mergedAt)).toBe("conflict");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 21,
      headSha: "d".repeat(40),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-21T00:00:00.000Z",
    });
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      { pullRequestNumber: 21, headSha: "d".repeat(40) },
    ]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 21,
      headSha: "e".repeat(40),
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-22T00:00:00.000Z",
    });
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      { pullRequestNumber: 21, headSha: "e".repeat(40), tag: "MERGED WITHOUT FIX" },
    ]);
    // A saved older generation never hides the newer merged card.
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, "e".repeat(40), mergedAt)).toBe("conflict");
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      { pullRequestNumber: 21, headSha: "e".repeat(40), submittedAt: "2026-08-22T00:00:00.000Z" },
    ]);
    expect(mergedDismissalAudits()).toEqual({ count: 1 });
    expect(repositories.dismissMergedCompletedReview(repository.id, 99, mergedHead, mergedAt)).toBe("not_found");
    expect(repositories.dismissMergedCompletedReview("missing", 21, mergedHead, mergedAt)).toBe("not_found");
    expect(() => repositories.dismissMergedCompletedReview(repository.id, 0, mergedHead, mergedAt)).toThrow(TypeError);
    expect(() => repositories.dismissMergedCompletedReview(repository.id, 21, "bad", mergedAt)).toThrow(TypeError);
  } finally {
    database.close();
  }
});

test("dismissed merged evidence never places its terminal job in Inactive", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    const headSha = "f".repeat(40);
    const job = repositories.recordCiAndEnqueue(repository.id, 22, headSha, "FAILED", undefined, reviewIdentity);
    if (!job) throw new Error("expected queued job");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected running job");
    repositories.failReviewJob(running.id, running.claimToken, "failed");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 22,
      headSha,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-20T00:00:00.000Z",
    });
    expect(repositories.dismissMergedCompletedReview(repository.id, 22, headSha, "2026-08-20T00:00:00.000Z")).toBe(
      "dismissed",
    );
    expect(repositories.dashboardStatus().jobs).toEqual([]);
  } finally {
    database.close();
  }
});

test("#329 stopped-card dismissal reports an exact replay as already handled and a stale stop token as a conflict", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      23,
      "9".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!job) throw new Error("expected a queued review job");
    expect(repositories.cancelDashboardJob(job.id, "cancelled_by_dashboard")).toMatchObject({ outcome: "cancelled" });
    const disposition = repositories.operatorRetryDisposition(job.id);
    if (disposition.outcome !== "retryable" || !disposition.stopToken) throw new Error("expected an operator stop");
    const stoppedDismissals = () =>
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = ?")
        .get("dashboard.stopped_card_dismissed");
    expect(repositories.dismissStoppedCard(job.id, disposition.stopToken)).toBe("dismissed");
    expect(repositories.dismissStoppedCard(job.id, disposition.stopToken)).toBe("already_dismissed");
    expect(repositories.dismissStoppedCard(job.id, `${disposition.stopToken}-stale`)).toBe("conflict");
    expect(repositories.dismissStoppedCard("missing", disposition.stopToken)).toBe("not_found");
    expect(stoppedDismissals()).toEqual({ count: 1 });
  } finally {
    database.close();
  }
});

test("current review request projection keeps one exact-head dashboard card across transitions", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({
      ...repository,
      id: "projection-repo",
      requirePassedCi: true,
      reviewConfigId: reviewIdentity.reviewConfigId,
    });
    const oldHead = "1".repeat(40);
    const currentHead = "2".repeat(40);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: "projection-repo",
      pullRequestNumber: 7,
      headSha: oldHead,
      source: "webhook",
      requestedAt: "2026-08-21T00:00:00.000Z",
    });
    expect(repositories.dashboardStatus().requested).toMatchObject([{ pullRequestNumber: 7, headSha: oldHead }]);
    repositories.recordCiAndEnqueue(
      "projection-repo",
      7,
      oldHead,
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: "projection-repo",
      pullRequestNumber: 7,
      headSha: currentHead,
      source: "poll",
      requestedAt: "2026-08-21T00:01:00.000Z",
    });
    const transitioned = repositories.dashboardStatus();
    const transitionedCards = transitioned.cards.filter((card) => card.pullRequestNumber === 7);
    expect(transitionedCards).toHaveLength(1);
    expect(transitioned.requested).toMatchObject([{ pullRequestNumber: 7, headSha: currentHead }]);
    expect(repositories.claimNextReviewJob()).toBeNull();
    const generation = repositories.captureDashboardHeadRead("projection-repo", 7);
    expect(repositories.commitDashboardHeadRead("projection-repo", 7, generation, currentHead)).toBeTrue();
    recordCurrentCiSnapshot(repositories, "projection-repo", 7, currentHead, "PENDING", undefined, true, undefined, {
      ...ciObservationPolicy(reviewIdentity, ciProof.pending),
      ciActivity: "in_progress",
    });
    const waiting = repositories.dashboardStatus();
    expect(waiting.waitingForCi).toMatchObject([{ pullRequestNumber: 7, headSha: currentHead }]);
    expect(waiting.cards).toMatchObject([
      { kind: "REQUESTED_AWAITING_CI", lane: "Queued", headSha: currentHead, ciActivity: "in_progress" },
    ]);
    expect(waiting.requested).toMatchObject([
      { pullRequestNumber: 7, headSha: currentHead, ciDisposition: "awaiting_ci" },
    ]);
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
    markLocalReady(repositories);
    const configured = { ...repository, id: "bootstrap-failed-repo", reviewConfigId: reviewIdentity.reviewConfigId };
    repositories.upsertRepository(configured);
    const failedHead = "9".repeat(40);
    const newerHead = "8".repeat(40);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: failedHead,
      source: "poll",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    const job = repositories.recordCiAndEnqueue(
      configured.id,
      7,
      failedHead,
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!job) throw new Error("expected queued job");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected running job");
    repositories.failReviewJob(running.id, running.claimToken, "transient lane failure");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: failedHead,
      source: "poll",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    expect(repositories.listReviewRequestsNeedingCi(configured.id)).toEqual([]);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha: newerHead,
      source: "poll",
      requestedAt: "2999-01-01T00:00:00.000Z",
    });
    expect(repositories.listReviewRequestsNeedingCi(configured.id)).toMatchObject([
      { pullRequestNumber: 8, headSha: newerHead },
    ]);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: failedHead,
      source: "poll",
      requestedAt: "2999-01-01T00:01:00.000Z",
    });
    expect(repositories.listReviewRequestsNeedingCi(configured.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pullRequestNumber: 7, headSha: failedHead }),
        expect.objectContaining({ pullRequestNumber: 8, headSha: newerHead }),
      ]),
    );
  } finally {
    database.close();
  }
});

test("dashboard request projection reports observed terminal CI as awaiting admission", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      id: "dashboard-observed-ci",
      requirePassedCi: true,
      reviewConfigId: reviewIdentity.reviewConfigId,
    };
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      source: "poll",
    });
    recordCurrentCiSnapshot(repositories, configured.id, 7, "a".repeat(40), "FAILED", undefined, false);
    expect(repositories.dashboardStatus().requested).toMatchObject([
      { pullRequestNumber: 7, ciStatus: "FAILED", ciDisposition: "awaiting_admission" },
    ]);
  } finally {
    database.close();
  }
});

/** Desired local capacity, physical reservations and queued reviews are independent projections. */
function localCapacity(repositories: Repositories) {
  const local = repositories.computeEnvironments.get("local");
  if (local === null) throw new Error("Expected local capacity");
  return {
    limit: local.laneLimit,
    active: local.running + local.reserved + local.unresolved,
    queued: repositories.dashboardStatus().queueDepth,
  };
}
function saveLocalCapacity(repositories: Repositories, laneLimit: number) {
  setLocalLaneLimit(repositories, laneLimit);
  return localCapacity(repositories);
}

test("configured lanes require current reconciled readiness and every independent hold to be released", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = queueDashboardJob(repositories);
    const local = repositories.computeEnvironments.get("local")!;
    expect(local).toMatchObject({ status: "offline", onlineLanes: 0, availableLanes: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual([]);

    markLocalReady(repositories);
    const changed = repositories.computeEnvironments.update("local", local.revision, { laneLimit: 2 });
    expect(changed).toMatchObject({ laneLimit: 2, onlineLanes: 2, availableLanes: 2 });
    expect(repositories.computeEnvironments.listEligible()).toContainEqual(changed);
    const now = Date.now();
    expect(
      repositories.computeEnvironments.recordObservation("local", {
        configurationRevision: local.revision,
        agentIncarnation: "stale-local-worker",
        status: "ready",
        ready: true,
        compatible: true,
        reconciled: true,
        heartbeatAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
      }),
    ).toBeFalse();
    expect(repositories.computeEnvironments.get("local")).toEqual(changed);

    repositories.computeEnvironments.setAdmissionHold("operator_pause", true);
    repositories.computeEnvironments.setAdmissionHold("update", true);
    setLocalLaneLimit(repositories, 5);
    expect(repositories.computeEnvironments.get("local")).toMatchObject({
      laneLimit: 5,
      onlineLanes: 5,
      availableLanes: 0,
    });
    repositories.computeEnvironments.setAdmissionHold("update", false);
    expect(repositories.computeEnvironments.admissionHold()).toMatchObject({ held: true, reasons: ["operator_pause"] });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual([]);
    repositories.computeEnvironments.setAdmissionHold("operator_pause", false);
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({ id: queued.id, environmentId: "local" });
    expect(repositories.computeEnvironments.listReservations("local")).toMatchObject([
      { jobId: queued.id, claimToken: claimed!.claimToken, configurationRevision: changed.revision + 1 },
    ]);
  } finally {
    database.close();
  }
});

test("logical cancellation cannot free a dispatched local lane before verified physical drain", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository(repository);
    const running = claimDashboardExecution(repositories);
    expect(
      repositories.computeEnvironments.transitionReservation(running.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: "f".repeat(64),
      }),
    ).toBeTrue();
    expect(
      repositories.computeEnvironments.transitionReservation(running.claimToken, "DISPATCHING", "RUNNING"),
    ).toBeTrue();
    expect(
      repositories.computeEnvironments.transitionReservation(running.claimToken, "RUNNING", "UNRESOLVED"),
    ).toBeTrue();
    repositories.cancelReviewJob(running.id, running.claimToken, "fixture_cancelled");
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      "c".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    if (!queued) throw new Error("Expected another queued review");
    expect(repositories.computeEnvironments.get("local")).toMatchObject({
      laneLimit: 1,
      availableLanes: 0,
      unresolved: 1,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.computeEnvironments.releaseReservation(running.claimToken, "not_dispatched")).toBeFalse();
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.computeEnvironments.releaseReservation(running.claimToken, "drained")).toBeTrue();
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued.id, environmentId: "local" });
  } finally {
    database.close();
  }
});

function claimRemoteDrainFixture(
  database: ParangDatabase,
  beforeClaim?: (repositories: Repositories) => void,
  manual = false,
) {
  const repositories = new Repositories(database, { notifyReviewFailures: true });
  repositories.upsertRepository(repository);
  const store = repositories.computeEnvironments;
  const remote = store.add({ label: "Remote drain fixture", connection: { host: "review-worker" } });
  const encoded = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 1)]);
  const key = {
    publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
  };
  expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
  const ready = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
  const agentId = "fixture-agent";
  const agentIncarnation = "fixture-boot";
  expect(
    store.recordObservation(ready.id, {
      configurationRevision: ready.revision,
      agentId,
      agentIncarnation,
      status: "ready",
      ready: true,
      compatible: true,
      reconciled: true,
      heartbeatAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  ).toBeTrue();
  beforeClaim?.(repositories);
  const job = manual
    ? (() => {
        const queued = queueDashboardJob(repositories);
        const claimed = repositories.claimNextReviewJob();
        if (!claimed?.claimToken || claimed.id !== queued.id) throw new Error("Expected claimed manual review");
        return { ...claimed, claimToken: claimed.claimToken };
      })()
    : claimDashboardExecution(repositories);
  expect(job.environmentId).toBe(ready.id);
  const descriptorDigest = "d".repeat(64);
  expect(store.transitionReservation(job.claimToken, "RESERVED", "DISPATCHING", { descriptorDigest })).toBeTrue();
  const proof = {
    claimToken: job.claimToken,
    attemptId: job.claimToken,
    jobId: job.id,
    environmentId: ready.id,
    agentId,
    agentIncarnation,
    descriptorDigest,
    evidence: "supervisor_drained" as const,
    noResult: true,
  };
  return { repositories, store, job, proof };
}

test("a stalled direct preparation drains under the live job lease and is queued again", async () => {
  const base = Date.now();
  let clock = 0;
  const at = (ms: number) => {
    clock = ms;
    setSystemTime(new Date(base + ms));
  };
  at(0);
  const root = await realpath(await mkdtemp(join(tmpdir(), "parang-stall-")));
  const database = new ParangDatabase(":memory:");
  let resident: ResidentReviewAgent | undefined;
  let socket: ReturnType<typeof connect> | undefined;
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database, undefined, true);
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const descriptor: ReviewAttemptDescriptor = {
      admissionDigest: "f".repeat(64),
      attemptId: proof.attemptId,
      jobId: job.id,
      environmentId: proof.environmentId,
      agentIncarnation: proof.agentIncarnation,
      repositoryId: repository.id,
      sourceIdentity: {
        host: "github.com",
        owner: repository.owner,
        name: repository.name,
        repositoryNodeId: "R_1",
        pullRequestNumber: 1,
        headSha,
        baseSha,
      },
      pullRequestUrl: "https://github.com/acme/widget/pull/1",
      headSha,
      baseSha,
      contextDigest: sha256Hex("context"),
      admittedContext: "context",
      policyDigest: "d".repeat(64),
      runtimeDigest: "e".repeat(64),
      preset: "review-luna",
      deadlineMs: base + 900_000,
      limits: { timeoutMs: 1_800_000, outputBytes: 131_072, authorizationMs: 300_000 },
    };
    const id = { attemptId: proof.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(descriptor) };
    const entered = Promise.withResolvers<() => void>();
    resident = new ResidentReviewAgent({
      runtimeRoot: join(root, "agent"),
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      runtimeVersion: "0.5.5",
      sdkVersion: "1",
      policyDigest: descriptor.policyDigest,
      runtimeDigest: descriptor.runtimeDigest,
      presets: [descriptor.preset],
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1", "admission-fence-v1"],
      laneLimit: 1,
      now: () => clock,
      execute: async () => {
        throw new Error("unexpected launch");
      },
      fenceNoStart: () => ({
        ...id,
        environmentId: proof.environmentId,
        agentId: proof.agentId,
        agentIncarnation: proof.agentIncarnation,
        evidence: "supervisor_drained",
      }),
      prepareDirectSource: async (_descriptor, signal, onProgress) => {
        entered.resolve(onProgress);
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
    });
    await resident.listen();
    const peer = connect(resident.socketPath);
    socket = peer;
    const send = (message: ReviewAgentMessage) => peer.write(encodeReviewAgentFrame(message));
    const decoder = new ReviewAgentFrameDecoder();
    const renewed = Promise.withResolvers<void>();
    const converged = Promise.withResolvers<boolean>();
    // The controller's part: renew the lease, return a grant, and settle the drain.
    peer.on("data", (bytes) => {
      for (const message of decoder.push(Buffer.from(bytes))) {
        if (message.type === "heartbeat") {
          expect(
            repositories.heartbeatRemoteReviewJob(job.id, job.claimToken, {
              environmentId: proof.environmentId,
              agentIncarnation: proof.agentIncarnation,
              descriptorDigest: proof.descriptorDigest,
              observedAt: new Date().toISOString(),
              supervisorSequence: message.supervisorSequence,
            }),
          ).toBe("renewed");
          send({
            version: 1,
            type: "authorize",
            ...id,
            agentIncarnation: proof.agentIncarnation,
            authorizationMs: 300_000,
            supervisorSequence: message.supervisorSequence,
          });
          send({ version: 1, type: "reconcile", attempts: [id] });
        } else if (message.type === "cancel_ack" && message.state === "drained")
          send({ version: 1, type: "reconcile", attempts: [id], admissionFence: true });
        else if (message.type === "reconcile_ack") {
          const entry = message.attempts[0]!;
          if (entry.state !== "drained") renewed.resolve();
          else
            converged.resolve(
              repositories.convergeRemoteReviewDrain({
                ...proof,
                evidence: entry.drainReceipt!.evidence,
                admissionReceipt: { ...entry.admissionReceipt!, descriptorDigest: proof.descriptorDigest },
              }),
            );
        }
      }
    });
    send({ version: 1, type: "direct_prepare", descriptor, descriptorDigest: id.descriptorDigest });
    const progress = await entered.promise;
    // One command finishes just before a tick, so authority and job lease end almost together. The next one hangs.
    at(990);
    progress();
    at(1_000);
    resident.tick();
    await renewed.promise;
    for (let ms = 280_000; ms <= 301_000 && resident["running"].size > 0; ms += 1_000) {
      at(ms);
      resident.tick();
      await Bun.sleep(5);
    }
    expect(await converged.promise).toBeTrue();
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({ state: "QUEUED" });
  } finally {
    socket?.destroy();
    await resident?.close();
    setSystemTime();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("repository and remote environment removal retain drained attempts and their receipts", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database, undefined, true);
    expect(
      repositories.recordRemoteAttemptFirstFailure(job.id, job.claimToken, "inventory", "source_response_timeout"),
    ).toBeTrue();
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, evidence: "not_started", admissionReceipt })).toBeTrue();
    expect(repositories.removeRepository(repository.id)).toBeTrue();
    const remote = store.get(proof.environmentId);
    if (!remote) throw new Error("Expected remote environment");
    store.remove(remote.id, remote.revision);
    expect(database.sqlite.query("SELECT listed,enabled FROM repositories WHERE id=?").get(repository.id)).toEqual({
      listed: 0,
      enabled: 0,
    });
    expect(database.sqlite.query("SELECT removed_at FROM compute_environments WHERE id=?").get(remote.id)).toEqual({
      removed_at: expect.any(String),
    });
    expect(database.sqlite.query("SELECT id FROM review_runs WHERE id=?").get(job.claimToken)).toEqual({
      id: job.claimToken,
    });
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "RELEASED" });
    expect(
      database.sqlite
        .query("SELECT stage,reason FROM remote_attempt_first_failures WHERE run_id=?")
        .get(job.claimToken),
    ).toEqual({ stage: "inventory", reason: "source_response_timeout" });
    expect(
      database.sqlite
        .query("SELECT receipt_json FROM remote_prestart_admission_receipts WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ receipt_json: canonicalizeJson(admissionReceipt) });
    expect(
      database.sqlite.query("SELECT evidence FROM compute_reservation_drains WHERE claim_token=?").get(job.claimToken),
    ).toEqual({ evidence: "not_started" });
    expect(() => database.sqlite.query("DELETE FROM review_runs WHERE id=?").run(job.claimToken)).toThrow();
    expect(() =>
      database.sqlite.query("DELETE FROM compute_environment_reservations WHERE claim_token=?").run(job.claimToken),
    ).toThrow();
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("remote first failure is immutable, bounded, and projected for its exact run", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database, undefined, true);
    expect(
      repositories.recordRemoteAttemptFirstFailure("wrong-job", job.claimToken, "inventory", "source_response_timeout"),
    ).toBeFalse();
    expect(
      repositories.recordRemoteAttemptFirstFailure(job.id, job.claimToken, "inventory", "source_response_timeout"),
    ).toBeTrue();
    expect(
      repositories.recordRemoteAttemptFirstFailure(job.id, job.claimToken, "running", "remote_no_result"),
    ).toBeFalse();
    const firstFailure = { stage: "inventory", reason: "source_response_timeout" };
    expect(repositories.dashboardReviewExecutions()).toContainEqual(
      expect.objectContaining({ jobId: job.id, firstFailure }),
    );
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, evidence: "not_started", admissionReceipt })).toBeTrue();
    expect(repositories.dashboardStatus().cards).toContainEqual(
      expect.objectContaining({ jobId: job.id, firstFailure }),
    );
    expect(repositories.dashboardReviewExecutions()).toContainEqual(
      expect.objectContaining({ jobId: job.id, firstFailure, outcomeCode: "remote_not_started" }),
    );
    expect(() =>
      database.sqlite.query("UPDATE remote_attempt_first_failures SET reason='remote_no_result'").run(),
    ).toThrow();
    expect(() => database.sqlite.query("DELETE FROM remote_attempt_first_failures").run()).toThrow();
    expect(() =>
      database.sqlite
        .query("INSERT OR REPLACE INTO remote_attempt_first_failures VALUES (?, 'inventory', 'remote_no_result', ?)")
        .run(job.claimToken, new Date().toISOString()),
    ).toThrow();
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    const successor = repositories.claimNextReviewJob();
    if (!successor?.claimToken) throw new Error("Expected a new attempt");
    const executions = repositories.dashboardReviewExecutions().filter((run) => run.jobId === job.id);
    expect(executions.find((run) => run.attempt === 1)?.firstFailure).toEqual(firstFailure);
    expect(executions.find((run) => run.attempt === 2)?.firstFailure).toBeUndefined();
  } finally {
    database.close();
  }
});

test.each([
  "not_started",
  "supervisor_drained",
] as const)("no-task %s convergence persists its observed receipt atomically", (evidence) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database);
    expect(repositories.convergeRemoteReviewDrain({ ...proof, evidence })).toBeTrue();
    expect(
      database.sqlite
        .query("SELECT stage,reason FROM remote_attempt_first_failures WHERE run_id=?")
        .get(job.claimToken),
    ).toEqual({
      stage: "unknown",
      reason: evidence === "not_started" ? "remote_not_started" : "remote_no_result",
    });
    expect(
      repositories.recordRemoteAttemptFirstFailure(job.id, job.claimToken, "bundle", "dispatch_failed"),
    ).toBeFalse();
  } finally {
    database.close();
  }
});

test("first failure rejects local and superseded runs", () => {
  const localDb = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(localDb);
    repositories.upsertRepository(repository);
    setLocalLaneLimit(repositories, 1);
    const job = claimDashboardExecution(repositories);
    expect(
      repositories.recordRemoteAttemptFirstFailure(job.id, job.claimToken, "bundle", "dispatch_failed"),
    ).toBeFalse();
  } finally {
    localDb.close();
  }
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job } = claimRemoteDrainFixture(database);
    database.sqlite.query("UPDATE review_jobs SET evidence_epoch='superseded' WHERE id=?").run(job.id);
    expect(
      repositories.recordRemoteAttemptFirstFailure(job.id, job.claimToken, "bundle", "dispatch_failed"),
    ).toBeFalse();
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_attempt_first_failures").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});

test("migration 120 keeps released first failures and records direct preparation failures", () => {
  const database = new ParangDatabase(":memory:");
  const migration = (version: number) => migrations.find((row) => row.version === version)!.sql;
  const rows = () => database.sqlite.query("SELECT run_id,stage,reason FROM remote_attempt_first_failures").all();
  try {
    const { repositories, job } = claimRemoteDrainFixture(database);
    const record = (stage: string) =>
      repositories.recordRemoteAttemptFirstFailure(job.id, job.claimToken, stage, "source_response_timeout");
    const restoreReleasedTable = () => {
      database.sqlite.exec("DROP TABLE remote_attempt_first_failures");
      database.sqlite.exec(migration(113));
    };
    restoreReleasedTable();
    expect(() => record("direct_prepare")).toThrow("CHECK constraint failed");
    expect(record("inventory")).toBeTrue();
    const released = rows();
    database.sqlite.exec(migration(120));
    expect(rows()).toEqual(released);
    expect(() => database.sqlite.query("DELETE FROM remote_attempt_first_failures").run()).toThrow("immutable");
    expect(() => database.sqlite.query("UPDATE remote_attempt_first_failures SET stage='running'").run()).toThrow(
      "immutable",
    );
    restoreReleasedTable();
    database.sqlite.exec(migration(120));
    expect(record("direct_prepare")).toBeTrue();
    expect(rows()).toEqual([{ run_id: job.claimToken, stage: "direct_prepare", reason: "source_response_timeout" }]);
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("remote first failure does not persist arbitrary diagnostics", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job } = claimRemoteDrainFixture(database);
    expect(
      repositories.recordRemoteAttemptFirstFailure(job.id, job.claimToken, "secret phase", "private diagnostic"),
    ).toBeTrue();
    expect(database.sqlite.query("SELECT stage,reason FROM remote_attempt_first_failures").get()).toEqual({
      stage: "unknown",
      reason: "other_failure",
    });
  } finally {
    database.close();
  }
});

test.each([
  "not_started",
  "supervisor_drained",
] as const)("exact never-admitted %s retries only after physical drain", (evidence) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database);
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, evidence, admissionReceipt })).toBeTrue();
    expect(store.listReservations()).toMatchObject([{ state: "RELEASED" }]);
    expect(
      database.sqlite.query("SELECT state,completion_code,retry_not_before FROM review_jobs WHERE id=?").get(job.id),
    ).toMatchObject({
      state: "QUEUED",
      completion_code: evidence === "not_started" ? "remote_not_started" : "remote_drained_without_result",
      retry_not_before: expect.any(String),
    });
    expect(
      database.sqlite.query("SELECT state,outcome_code FROM review_runs WHERE id=?").get(job.claimToken),
    ).toMatchObject({
      state: "CANCELLED",
      outcome_code: evidence === "not_started" ? "remote_not_started" : "remote_drained_without_result",
    });
    expect(database.sqlite.query("SELECT receipt_json FROM remote_prestart_admission_receipts").get()).toEqual({
      receipt_json: JSON.stringify(
        Object.fromEntries(Object.entries(admissionReceipt).sort(([a], [b]) => a.localeCompare(b))),
      ),
    });
    expect(database.sqlite.query("SELECT count(*) AS count FROM outbox WHERE topic='review.failed'").get()).toEqual({
      count: 0,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test.each([
  "admitted",
  "unclosed",
  "wrong owner",
  "wrong descriptor",
] as const)("ambiguous admission %s never queues a retry", (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database);
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: scenario === "wrong descriptor" ? "f".repeat(64) : proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: scenario === "wrong owner" ? "other" : proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: scenario === "admitted" ? ("admitted" as const) : ("never_admit" as const),
      closedNoResult: scenario !== "unclosed",
    };
    const result = repositories.convergeRemoteReviewDrain({ ...proof, admissionReceipt });
    expect(result).toBe(scenario === "admitted" || scenario === "unclosed");
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: result ? "FAILED" : "RUNNING",
    });
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_prestart_admission_receipts").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});

test("equivalent CI rediscovery preserves prestart backoff and immutable receipt", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database);
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, admissionReceipt })).toBeTrue();
    const before = database.sqlite
      .query<{ retry_not_before: string }, [string]>("SELECT retry_not_before FROM review_jobs WHERE id=?")
      .get(job.id)!;
    for (let i = 0; i < 2; i++) {
      expect(
        repositories.recordCiAndEnqueue(
          repository.id,
          7,
          "a".repeat(40),
          "PASSED",
          undefined,
          reviewIdentity,
          false,
          false,
          0,
          undefined,
          ciObservationPolicy(reviewIdentity, ciProof.passed),
        )?.id,
      ).toBe(job.id);
      expect(database.sqlite.query("SELECT retry_not_before FROM review_jobs WHERE id=?").get(job.id)).toEqual(before);
    }
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(() =>
      database.sqlite
        .query("INSERT OR REPLACE INTO remote_prestart_admission_receipts VALUES (?,?,?)")
        .run(job.claimToken, "{}", new Date().toISOString()),
    ).toThrow("prestart admission receipt is immutable");
    expect(
      database.sqlite
        .query<{ receipt_json: string }, [string]>(
          "SELECT receipt_json FROM remote_prestart_admission_receipts WHERE claim_token=?",
        )
        .get(job.claimToken)?.receipt_json,
    ).toBe(canonicalizeJson(admissionReceipt));
  } finally {
    database.close();
  }
});

test.each([
  "fresh rediscovery",
  "manual recovery",
] as const)("changed CI cannot silently rebind a prestart retry: %s", (recovery) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database);
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, admissionReceipt })).toBeTrue();
    const original = database.sqlite
      .query<{ evidence_epoch: string; ci_fingerprint: string }, [string]>(
        "SELECT evidence_epoch,ci_fingerprint FROM review_jobs WHERE id=?",
      )
      .get(job.id)!;
    const fingerprint = "f".repeat(64);
    const snapshotId = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      7,
      job.headSha,
      "PASSED",
      undefined,
      false,
      fingerprint,
    );
    expect(repositories.claimNextReviewJob()).toBeNull();
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query("SELECT state,completion_code,evidence_epoch,ci_fingerprint FROM review_jobs WHERE id=?")
        .get(job.id),
    ).toEqual({ state: "CANCELLED", completion_code: "superseded_evidence_epoch", ...original });
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_runs WHERE job_id=?").get(job.id)).toEqual({
      count: 1,
    });
    if (recovery === "fresh rediscovery") {
      expect(
        repositories.enqueueReviewForPassedHead(repository.id, 7, job.headSha, reviewIdentity, snapshotId),
      ).not.toBeNull();
    } else {
      expect(
        repositories.retryOperatorReview(job.id, undefined, job.headSha, () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            job.headSha,
            { ...reviewIdentity, requestEpoch: new Date().toISOString() },
            snapshotId,
            true,
            100,
            "manual",
          ),
        ),
      ).toBe("requeued");
    }
    const successor = repositories.claimNextReviewJob();
    expect(successor?.id).toBe(job.id);
    expect(successor?.evidenceEpoch).not.toBe(original.evidence_epoch);
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_prestart_admission_receipts").get()).toEqual({
      count: 1,
    });
  } finally {
    database.close();
  }
});

test.each([
  "fresh",
  "manual",
] as const)("revocation-bound rediscovery cannot erase pending retry provenance: %s", (recovery) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database, (repo) => {
      repo.recordCiAndEnqueue(
        repository.id,
        7,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(reviewIdentity, ciProof.passed),
      );
      repo.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "FAILED", undefined, reviewIdentity);
    });
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, admissionReceipt })).toBeTrue();
    const original = database.sqlite
      .query<{ evidence_epoch: string; ci_fingerprint: string }, [string]>(
        "SELECT evidence_epoch,ci_fingerprint FROM review_runs WHERE id=?",
      )
      .get(job.claimToken)!;
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        job.headSha,
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(reviewIdentity, ciProof.passed),
      )?.id,
    ).toBe(job.id);
    const rediscovered = database.sqlite
      .query<{ evidence_epoch: string; ci_fingerprint: string }, [string]>(
        "SELECT evidence_epoch,ci_fingerprint FROM review_jobs WHERE id=?",
      )
      .get(job.id)!;
    expect(rediscovered.evidence_epoch).toBe(original.evidence_epoch);
    expect(rediscovered.ci_fingerprint).not.toBe(original.ci_fingerprint);
    const snapshot = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      7,
      job.headSha,
      "PASSED",
      undefined,
      false,
      "f".repeat(64),
    );
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: "CANCELLED",
      completion_code: "superseded_evidence_epoch",
    });
    if (recovery === "fresh") {
      expect(
        repositories.enqueueReviewForPassedHead(repository.id, 7, job.headSha, reviewIdentity, snapshot),
      ).not.toBeNull();
    } else {
      expect(
        repositories.retryOperatorReview(job.id, undefined, job.headSha, () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            job.headSha,
            { ...reviewIdentity, requestEpoch: new Date().toISOString() },
            snapshot,
            true,
            100,
            "manual",
          ),
        ),
      ).toBe("requeued");
    }
    expect(repositories.claimNextReviewJob()?.id).toBe(job.id);
  } finally {
    database.close();
  }
});

test("revocation-bound equivalent rediscovery retains the original infra budget", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database, (repo) => {
      repo.recordCiAndEnqueue(
        repository.id,
        7,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(reviewIdentity, ciProof.passed),
      );
      repo.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "FAILED", undefined, reviewIdentity);
    });
    const receipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, admissionReceipt: receipt })).toBeTrue();
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      job.headSha,
      "PASSED",
      undefined,
      reviewIdentity,
      false,
      false,
      0,
      undefined,
      ciObservationPolicy(reviewIdentity, ciProof.passed),
    );
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    const successor = repositories.claimNextReviewJob();
    expect(successor?.evidenceEpoch).toBe(job.evidenceEpoch);
    if (!successor?.claimToken) throw new Error("Expected same-epoch successor");
    expect(
      store.transitionReservation(successor.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: proof.descriptorDigest,
      }),
    ).toBeTrue();
    expect(
      repositories.convergeRemoteReviewDrain({
        ...proof,
        claimToken: successor.claimToken,
        attemptId: successor.claimToken,
        admissionReceipt: { ...receipt, attemptId: successor.claimToken },
      }),
    ).toBeTrue();
    const row = database.sqlite
      .query<{ retry_not_before: string }, [string]>("SELECT retry_not_before FROM review_jobs WHERE id=?")
      .get(job.id)!;
    expect(Date.parse(row.retry_not_before) - Date.now()).toBeGreaterThan(55_000);
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_prestart_admission_receipts").get()).toEqual({
      count: 2,
    });
  } finally {
    database.close();
  }
});

test("new CI rediscovery admits fresh evidence rather than rebinding the delayed prestart retry", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database);
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, admissionReceipt })).toBeTrue();
    const snapshotId = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      7,
      job.headSha,
      "PASSED",
      undefined,
      false,
      "f".repeat(64),
    );
    expect(
      repositories.enqueueReviewForPassedHead(repository.id, 7, job.headSha, reviewIdentity, snapshotId),
    ).not.toBeNull();
    const successor = repositories.claimNextReviewJob();
    expect(successor?.id).toBe(job.id);
    expect(successor?.evidenceEpoch).not.toBe(job.evidenceEpoch);
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_prestart_admission_receipts").get()).toEqual({
      count: 1,
    });
    expect(database.sqlite.query("SELECT state,outcome_code FROM review_runs WHERE id=?").get(job.claimToken)).toEqual({
      state: "CANCELLED",
      outcome_code: "remote_drained_without_result",
    });
  } finally {
    database.close();
  }
});

test("prestart admission never bypasses a fenced publication", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database);
    if (!job.evidenceEpoch) throw new Error("Missing publication epoch");
    const identity: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: job.headSha,
      baseSha: reviewIdentity.baseSha,
      verdict: "APPROVED",
      evidenceEpoch: job.evidenceEpoch,
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: reviewIdentity.policyDigest,
      observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
      projectionDigest: reviewIdentity.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: job.headSha,
        baseSha: reviewIdentity.baseSha,
        observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
      }),
    };
    const action = insertV91PublicationFixture(database, {
      ...identity,
      body: `fenced\n${publicationMarkerV2(identity)}`,
    });
    database.sqlite.query("UPDATE review_publication_intents SET state='ACTIVE' WHERE id=?").run(action.intentId);
    database.sqlite
      .query(
        "UPDATE action_reservations SET owner_job_id=?,owner_job_epoch=?,owner_claim_token=?,state='RESERVED' WHERE id=?",
      )
      .run(job.id, job.evidenceEpoch, job.claimToken, action.actionId);
    withV91PublisherRules(database, () =>
      database.sqlite
        .query(`UPDATE action_reservations SET state='POST_FENCED',
      publication_target='formal_review',publication_protocol='github_review_v1',post_fenced_at=? WHERE id=?`)
        .run(new Date().toISOString(), action.actionId),
    );
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, admissionReceipt })).toBeFalse();
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({ state: "RUNNING" });
    expect(database.sqlite.query("SELECT count(*) AS count FROM compute_reservation_drains").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});

test("prestart retry rolls back its receipt and physical drain when job transition fails", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database);
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    database.sqlite.exec(`CREATE TRIGGER reject_prestart_retry BEFORE UPDATE OF state ON review_jobs
      WHEN NEW.state='QUEUED' BEGIN SELECT RAISE(ABORT, 'retry failed'); END;`);
    expect(() => repositories.convergeRemoteReviewDrain({ ...proof, admissionReceipt })).toThrow("retry failed");
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_prestart_admission_receipts").get()).toEqual({
      count: 0,
    });
    expect(database.sqlite.query("SELECT count(*) AS count FROM compute_reservation_drains").get()).toEqual({
      count: 0,
    });
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_attempt_first_failures").get()).toEqual({
      count: 0,
    });
    expect(store.listReservations()).toMatchObject([{ state: "DISPATCHING" }]);
    expect(repositories.hasLiveReviewClaim(job.id, job.claimToken)).toBeTrue();
  } finally {
    database.close();
  }
});

test.each([
  "started",
  "policy",
  "epoch",
  "no result",
  "ci fingerprint",
  "ci failure",
  "request authority",
  "expired lease",
  "base",
  "description",
] as const)("prestart retry refuses contradictory %s evidence", (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database);
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    if (scenario === "started")
      database.sqlite
        .query("UPDATE compute_environment_reservations SET started_at=? WHERE claim_token=?")
        .run(new Date().toISOString(), job.claimToken);
    if (scenario === "policy")
      database.sqlite.query("UPDATE repositories SET policy_digest=? WHERE id=?").run("f".repeat(64), repository.id);
    if (scenario === "epoch")
      database.sqlite.query("UPDATE review_jobs SET request_epoch='new-epoch' WHERE id=?").run(job.id);
    if (scenario === "ci fingerprint")
      database.sqlite
        .query("UPDATE ci_snapshots SET authorization_fingerprint=? WHERE id=(SELECT max(id) FROM ci_snapshots)")
        .run("f".repeat(64));
    if (scenario === "ci failure")
      database.sqlite
        .query("UPDATE ci_snapshots SET status='FAILED' WHERE rowid=(SELECT max(rowid) FROM ci_snapshots)")
        .run();
    if (scenario === "expired lease")
      database.sqlite
        .query("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?")
        .run(job.id);
    if (scenario === "request authority")
      database.sqlite
        .query(`INSERT INTO review_requests
      (repository_id,pull_request_number,head_sha,requested_at,source,observed_at,request_epoch,request_authority)
      SELECT repository_id,pull_request_number,head_sha,requested_at,'poll',requested_at,request_epoch,'auto_self' FROM review_jobs WHERE id=?`)
        .run(job.id);
    if (scenario === "base" || scenario === "description")
      database.sqlite
        .query(`INSERT INTO review_description_snapshots
      (repository_id,pull_request_number,head_sha,base_sha,observed_description_digest,projection_digest,projection_json,observed_at)
      SELECT repository_id,pull_request_number,head_sha,?, ?,projection_digest,'{}',? FROM review_jobs WHERE id=?`)
        .run(
          scenario === "base" ? "c".repeat(40) : reviewIdentity.baseSha,
          scenario === "description" ? "f".repeat(64) : reviewIdentity.observedDescriptionDigest,
          new Date().toISOString(),
          job.id,
        );
    const converged = repositories.convergeRemoteReviewDrain({
      ...proof,
      admissionReceipt,
      noResult: scenario !== "no result",
    });
    expect(converged).toBe(scenario !== "epoch" && scenario !== "no result");
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: converged ? "FAILED" : "RUNNING",
    });
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_prestart_admission_receipts").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});

test("prestart infra retries use a separate bounded exponential budget", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database);
    let claim = job.claimToken;
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = { ...proof, claimToken: claim, attemptId: claim };
      const admissionReceipt = {
        attemptId: claim,
        descriptorDigest: proof.descriptorDigest,
        environmentId: proof.environmentId,
        agentId: proof.agentId,
        agentIncarnation: proof.agentIncarnation,
        decision: "never_admit" as const,
        closedNoResult: true,
      };
      expect(repositories.convergeRemoteReviewDrain({ ...current, admissionReceipt })).toBeTrue();
      const state = database.sqlite
        .query<{ state: string; completion_code: string; retry_not_before: string | null }, [string]>(
          "SELECT state,completion_code,retry_not_before FROM review_jobs WHERE id=?",
        )
        .get(job.id)!;
      if (attempt === 3) {
        expect(state).toEqual({
          state: "FAILED",
          completion_code: "remote_prestart_retry_exhausted",
          retry_not_before: null,
        });
        break;
      }
      expect(state.state).toBe("QUEUED");
      const expectedDelay = [30_000, 60_000, 120_000][attempt]!;
      expect(Date.parse(state.retry_not_before!) - Date.now()).toBeGreaterThan(expectedDelay - 5_000);
      database.sqlite.query("UPDATE review_jobs SET retry_not_before=NULL WHERE id=?").run(job.id);
      const successor = repositories.claimNextReviewJob();
      expect(successor?.id).toBe(job.id);
      if (!successor?.claimToken) throw new Error("Missing successor claim after pre-start retry");
      claim = successor.claimToken;
      expect(
        store.transitionReservation(claim, "RESERVED", "DISPATCHING", { descriptorDigest: proof.descriptorDigest }),
      ).toBeTrue();
    }
    expect(database.sqlite.query("SELECT count(*) AS count FROM remote_prestart_admission_receipts").get()).toEqual({
      count: 4,
    });
    expect(database.sqlite.query("SELECT count(*) AS count FROM outbox WHERE topic='review.failed'").get()).toEqual({
      count: 1,
    });
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 7, "a".repeat(40), "PASSED");
    expect(
      repositories.retryOperatorReview(job.id, undefined, "a".repeat(40), () =>
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          "a".repeat(40),
          { ...reviewIdentity, requestEpoch: new Date().toISOString() },
          snapshotId,
          true,
          100,
          "manual",
        ),
      ),
    ).toBe("requeued");
    expect(database.sqlite.query("SELECT state,request_authority FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: "QUEUED",
      request_authority: "manual",
    });
  } finally {
    database.close();
  }
});

test.each([
  ["unreadable", "FAILED", "remote_source_unreadable", 1],
  ["changed", "QUEUED", "remote_drained_without_result", 0],
  ["failed", "QUEUED", "remote_drained_without_result", 0],
] as const)("a source that is %s leaves the job %s", (sourceFailure, state, code, notices) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, job, proof } = claimRemoteDrainFixture(database);
    const { attemptId, descriptorDigest, environmentId, agentId, agentIncarnation } = proof;
    const admissionReceipt = {
      ...{ attemptId, descriptorDigest, environmentId, agentId, agentIncarnation },
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    const drain = { ...proof, evidence: "supervisor_drained" as const, admissionReceipt, sourceFailure };
    expect(repositories.convergeRemoteReviewDrain(drain)).toBeTrue();
    const row = () => database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(job.id);
    expect(row()).toEqual({ state, completion_code: code });
    expect(database.sqlite.query("SELECT outcome_code FROM review_runs WHERE id=?").get(job.claimToken)).toEqual({
      outcome_code: code,
    });
    expect(database.sqlite.query("SELECT reason FROM remote_attempt_first_failures").all()).toEqual([
      { reason: `source_${sourceFailure}` },
    ]);
    expect(database.sqlite.query("SELECT count(*) AS count FROM outbox WHERE topic='review.failed'").get()).toEqual({
      count: notices,
    });
    if (state !== "FAILED") return;
    const head = "a".repeat(40);
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 7, head, "PASSED");
    const requested = { ...reviewIdentity, requestEpoch: new Date().toISOString() };
    expect(
      repositories.retryOperatorReview(job.id, undefined, head, () =>
        repositories.enqueueReviewForPassedHead(repository.id, 7, head, requested, snapshotId, true, 100, "manual"),
      ),
    ).toBe("requeued");
    expect(repositories.claimNextReviewJob()?.id).toBe(job.id);
  } finally {
    database.close();
  }
});

test("an unresolved prestart heartbeat renews only its exact live lease and does not confer start authority", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database);
    const { claimToken } = job;
    expect(store.transitionReservation(claimToken, "DISPATCHING", "UNRESOLVED")).toBeTrue();
    const before = new Date(Date.now() + 30_000).toISOString();
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?").run(before, job.id);
    const heartbeat = { ...proof, observedAt: new Date().toISOString(), supervisorSequence: 14 };
    const readLease = () =>
      database.sqlite
        .query<{ lease_expires_at: string }, [string]>("SELECT lease_expires_at FROM review_jobs WHERE id=?")
        .get(job.id)?.lease_expires_at;
    expect(repositories.heartbeatRemoteReviewJob(job.id, claimToken, { ...heartbeat, agentIncarnation: "other" })).toBe(
      "revoked",
    );
    expect(readLease()).toBe(before);
    expect(repositories.heartbeatRemoteReviewJob(job.id, claimToken, heartbeat)).toBe("renewed");
    const renewed = readLease();
    expect(renewed! > before).toBeTrue();
    expect(repositories.heartbeatRemoteReviewJob(job.id, claimToken, heartbeat)).toBe("stale");
    expect(readLease()).toBe(renewed);
    expect(store.listReservations()).toMatchObject([{ state: "UNRESOLVED", startedAt: null, acceptedAt: null }]);
    const sequence = () =>
      database.sqlite.query("SELECT attempt_supervisor_sequence FROM compute_environment_reservations").get();
    expect(sequence()).toEqual({ attempt_supervisor_sequence: 14 });
    const noStart = { ...proof, evidence: "not_started" as const };
    expect(repositories.convergeRemoteReviewDrain(noStart)).toBeFalse();
    expect(store.recordReservationDrain(claimToken, noStart)).toBeFalse();
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z'").run();
    expect(repositories.heartbeatRemoteReviewJob(job.id, claimToken, { ...heartbeat, supervisorSequence: 15 })).toBe(
      "expired",
    );
    expect(sequence()).toEqual({ attempt_supervisor_sequence: 14 });
  } finally {
    database.close();
  }
});

test.each([
  ["supervisor_drained", "remote_drained_without_result"],
  ["not_started", "remote_not_started"],
] as const)("a matching %s receipt terminalizes the exact attempt without retry or custody authority", (evidence, code) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database);
    const drained = { ...proof, evidence };
    expect(repositories.convergeRemoteReviewDrain({ ...drained, noResult: false })).toBeFalse();
    const custody = new RemoteWorktreeCustody(database);
    if (evidence === "supervisor_drained") {
      expect(
        repositories.heartbeatRemoteReviewJob(job.id, job.claimToken, {
          ...proof,
          observedAt: new Date().toISOString(),
          supervisorSequence: 14,
        }),
      ).toBe("renewed");
      expect(
        custody.recordHeld(
          {
            version: 1,
            type: "worktree_custody",
            environmentId: proof.environmentId,
            attemptId: job.claimToken,
            agentIncarnation: proof.agentIncarnation,
            descriptorDigest: proof.descriptorDigest,
            markerDigest: "e".repeat(64),
            workspaceRoot: "/fixture/reviews",
            checkoutName: "held-checkout",
            drained: true,
          },
          job.claimToken,
          proof.agentIncarnation,
        ),
      ).toBeTrue();
      // A typed live drain ACK can arrive before positive result absence in the next inventory.
      expect(store.recordReservationDrain(job.claimToken, drained)).toBeTrue();
    } else {
      // Still the current claim, despite expiry. Do not renew or requeue it.
      database.sqlite.query("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z'").run();
    }
    const held = custody.listHeld();
    for (const wrong of [
      { attemptId: "different-attempt" },
      { claimToken: "different-claim" },
      { jobId: "different-job" },
      { environmentId: "other-environment" },
      { agentId: "replacement-agent" },
      { agentIncarnation: "replacement-incarnation" },
      { descriptorDigest: "f".repeat(64) },
    ])
      expect(repositories.convergeRemoteReviewDrain({ ...drained, ...wrong })).toBeFalse();
    expect(database.sqlite.query("SELECT state FROM review_jobs").get()).toEqual({ state: "RUNNING" });
    const guardedDrain =
      evidence === "supervisor_drained"
        ? {
            ...drained,
            admissionReceipt: {
              attemptId: proof.attemptId,
              descriptorDigest: proof.descriptorDigest,
              environmentId: proof.environmentId,
              agentId: proof.agentId,
              agentIncarnation: proof.agentIncarnation,
              decision: "never_admit" as const,
              closedNoResult: true,
            },
          }
        : drained;
    expect(repositories.convergeRemoteReviewDrain(guardedDrain)).toBeTrue();
    expect(repositories.convergeRemoteReviewDrain(guardedDrain)).toBeTrue();
    expect(store.listReservations()).toMatchObject([
      { state: "RELEASED", startedAt: null, acceptedAt: null, resultDigest: null, sealIdentityDigest: null },
    ]);
    expect(database.sqlite.query("SELECT evidence FROM compute_reservation_drains").all()).toEqual([{ evidence }]);
    expect(database.sqlite.query("SELECT * FROM review_jobs").get()).toMatchObject({
      state: "FAILED",
      completion_code: code,
      claim_token: null,
      lease_expires_at: null,
      heartbeat_at: null,
      retry_not_before: null,
    });
    expect(repositories.dashboardReviewExecutions()).toMatchObject([{ state: "FAILED", outcomeCode: code }]);
    expect(database.sqlite.query("SELECT state,outcome_kind,outcome_code,phase FROM review_runs").all()).toEqual([
      { state: "FAILED", outcome_kind: "runtime_failure", outcome_code: code, phase: "reconciliation" },
    ]);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM outbox WHERE topic='review.failed'").get()).toEqual({
      count: 1,
    });
    expect(repositories.readAcceptedComputeResult(job.claimToken)).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(custody.listHeld()).toEqual(held);
    expect(custody.queueAcceptedRelease(job.claimToken)).toBeNull();
  } finally {
    database.close();
  }
});

test.each([
  "operator stop",
  "accepted result",
  "negative result",
  "successor",
] as const)("drain convergence preserves %s and allows independent physical release of the old reservation", (guard) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database);
    if (guard === "operator stop") {
      expect(repositories.cancelDashboardJob(job.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    } else if (guard === "accepted result") {
      expect(store.transitionReservation(job.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
      database.sqlite
        .query(`UPDATE compute_environment_reservations SET state='RESULT_ACCEPTED',
          accepted_at=?,result_digest=?,seal_identity_digest=? WHERE claim_token=?`)
        .run(new Date().toISOString(), "a".repeat(64), "b".repeat(64), job.claimToken);
      expect(repositories.readAcceptedComputeResult(job.claimToken)?.resultDigest).toBe("a".repeat(64));
    } else if (guard === "negative result") {
      expect(store.transitionReservation(job.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
      expect(
        repositories.recordNegativeComputeResult({
          ...proof,
          resultDigest: "a".repeat(64),
          outcome: { kind: "environment_fault", reason: "Remote executor reported an environment fault" },
        }),
      ).toBeTrue();
    } else {
      expect(repositories.retryReviewEnvironmentFailure(job.id, job.claimToken)).toBeTrue();
      markLocalReady(repositories);
      const successor = repositories.claimNextReviewJob();
      expect(successor).toMatchObject({ id: job.id, state: "RUNNING", environmentId: "local" });
      expect(successor!.claimToken).not.toBe(job.claimToken);
    }
    const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
    const runs = database.sqlite.query("SELECT * FROM review_runs").all();
    // A native no-child receipt can accompany an admitted attempt's retained failure.
    const drain = guard === "negative result" ? { ...proof, evidence: "not_started" as const } : proof;
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...drain, admissionReceipt })).toBeFalse();
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    expect(store.recordReservationDrain(job.claimToken, drain)).toBeTrue();
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
    expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
  } finally {
    database.close();
  }
});

test("a failed terminal update rolls back physical drain evidence and reservation release", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { repositories, store, job, proof } = claimRemoteDrainFixture(database);
    database.sqlite.exec(`CREATE TRIGGER reject_drain_terminal_test BEFORE UPDATE OF state ON review_runs
      WHEN NEW.state='FAILED' BEGIN SELECT RAISE(ABORT, 'test terminal update failed'); END;`);
    expect(() => repositories.convergeRemoteReviewDrain(proof)).toThrow("test terminal update failed");
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    expect(store.listReservations()).toMatchObject([{ state: "DISPATCHING" }]);
    expect(repositories.hasLiveReviewClaim(job.id, job.claimToken)).toBeTrue();
  } finally {
    database.close();
  }
});

test("local lane configuration accepts zero and rejects invalid limits without changing the revision", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    expect(repositories.computeEnvironments.list()).toHaveLength(1);
    expect(saveLocalCapacity(repositories, 0)).toEqual({ limit: 0, active: 0, queued: 0 });
    const paused = repositories.computeEnvironments.get("local")!;
    expect(paused).toMatchObject({ laneLimit: 0, onlineLanes: 0, availableLanes: 0 });
    for (const invalid of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => setLocalLaneLimit(repositories, invalid)).toThrow("lane limit must be an integer from 0 to 32");
    }
    expect(() => setLocalLaneLimit(repositories, 33)).toThrow("lane limit must be an integer from 0 to 32");
    expect(repositories.computeEnvironments.get("local")).toEqual(paused);
    expect(saveLocalCapacity(repositories, 32).limit).toBe(32);
    expect(saveLocalCapacity(repositories, 1).limit).toBe(1);
  } finally {
    database.close();
  }
});

test.each([
  { version: 0, beforeCommit: true },
  { version: 0, beforeCommit: false },
  { version: 1, beforeCommit: true },
  { version: 1, beforeCommit: false },
  { version: 105, beforeCommit: true },
  { version: 105, beforeCommit: false },
  { version: 106, beforeCommit: true },
  { version: 106, beforeCommit: false },
])("fresh-install provenance survives a crash at schema $version beforeCommit=$beforeCommit", async ({
  version,
  beforeCommit,
}) => {
  const root = await mkdtemp(join(tmpdir(), "parang-fresh-migration-crash-"));
  const path = join(root, "parang.sqlite");
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { ParangDatabase } from ${JSON.stringify(new URL("../src/storage/database.ts", import.meta.url).href)};
         const transaction = ParangDatabase.prototype.transaction;
         const currentVersion = (database) => database.sqlite.query("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get().version;
         ParangDatabase.prototype.transaction = function (operation) {
           const result = transaction.call(this, () => {
             const result = operation();
             if (${beforeCommit} && currentVersion(this) === ${version}) process.exit(73);
             return result;
           });
           if (!${beforeCommit} && currentVersion(this) === ${version}) process.exit(73);
           return result;
         };
         new ParangDatabase(process.env.PARANG_TEST_DATABASE_PATH);`,
      ],
      { env: { ...process.env, PARANG_TEST_DATABASE_PATH: path }, stdout: "pipe", stderr: "pipe" },
    );
    expect({ exitCode: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exitCode: 73, stderr: "" });
    const interrupted = new Database(path, { strict: true });
    try {
      if (version === 0 && beforeCommit) {
        // The emptiness proof and migration history must either both commit or neither do.
        expect(interrupted.query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all()).toEqual([]);
      } else {
        expect(interrupted.query("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get()).toEqual({
          version: beforeCommit ? version - 1 : version,
        });
      }
      const provenance = interrupted
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fresh_install_provenance'")
        .get();
      if (version === 0 && beforeCommit) {
        expect(provenance).toBeNull();
      } else if (version < 106 || beforeCommit) {
        expect(provenance).not.toBeNull();
        expect(interrupted.query("SELECT version FROM fresh_install_provenance").all()).toEqual([{ version: 106 }]);
        expect(
          interrupted.query("SELECT name FROM sqlite_master WHERE name = 'compute_environments'").get(),
        ).toBeNull();
      } else {
        expect(provenance).toBeNull();
        expect(interrupted.query("SELECT lane_limit FROM compute_environments WHERE id = 'local'").get()).toEqual({
          lane_limit: 3,
        });
        expect(
          interrupted.query("SELECT held FROM compute_admission_holds WHERE reason = 'local_confirmation'").get(),
        ).toEqual({ held: 0 });
        // A crash after 106 cannot replay the fresh default over an operator's decision.
        interrupted.exec(
          "UPDATE compute_environments SET lane_limit = 0 WHERE id = 'local'; " +
            "UPDATE compute_admission_holds SET held = 1 WHERE reason = 'local_confirmation';",
        );
      }
    } finally {
      interrupted.close();
    }
    const restarted = new ParangDatabase(path);
    try {
      const consumed = version === 106 && !beforeCommit;
      expect(restarted.sqlite.query("SELECT lane_limit FROM compute_environments WHERE id = 'local'").get()).toEqual({
        lane_limit: consumed ? 0 : 3,
      });
      expect(
        restarted.sqlite.query("SELECT held FROM compute_admission_holds WHERE reason = 'local_confirmation'").get(),
      ).toEqual({ held: consumed ? 1 : 0 });
      expect(
        restarted.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'fresh_install_provenance'").get(),
      ).toBeNull();
      expect(restarted.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
    } finally {
      restarted.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  undefined,
  0,
])("schema105 without fresh-install provenance preserves zero local capacity and holds (saved=%s)", async (saved) => {
  const root = await mkdtemp(join(tmpdir(), "parang-existing-migration-"));
  const path = join(root, "parang.sqlite");
  try {
    const legacy = new Database(path, { strict: true });
    try {
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
      for (const migration of migrations.filter((candidate) => candidate.version <= 105)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, "2000-01-01T00:00:00.000Z");
      }
      if (saved !== undefined)
        legacy.query("INSERT INTO dashboard_settings VALUES (1, ?, ?)").run(saved, "2000-01-01T00:00:00.000Z");
    } finally {
      legacy.close();
    }
    for (let restart = 0; restart < 2; restart++) {
      const database = new ParangDatabase(path);
      try {
        expect(database.sqlite.query("SELECT lane_limit FROM compute_environments WHERE id = 'local'").get()).toEqual({
          lane_limit: 0,
        });
        expect(
          database.sqlite.query("SELECT reason FROM compute_admission_holds WHERE held = 1 ORDER BY reason").all(),
        ).toEqual(
          saved === 0
            ? [{ reason: "local_confirmation" }, { reason: "operator_pause" }]
            : [{ reason: "local_confirmation" }],
        );
        expect(
          database.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'fresh_install_provenance'").get(),
        ).toBeNull();
      } finally {
        database.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a fresh database retains a durable zero local lane limit, revision and timestamp after reopen", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-zero-local-lanes-"));
  const path = join(root, "parang.sqlite");
  try {
    const database = new ParangDatabase(path);
    let setting: unknown;
    let holds: unknown[] = [];
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      expect(saveLocalCapacity(repositories, 0)).toEqual({ limit: 0, active: 0, queued: 0 });
      repositories.computeEnvironments.setAdmissionHold("operator_pause", true);
      repositories.computeEnvironments.setAdmissionHold("update", true);
      setting = database.sqlite.query("SELECT * FROM compute_environments WHERE id = 'local'").get();
      holds = database.sqlite.query("SELECT * FROM compute_admission_holds ORDER BY reason").all();
    } finally {
      database.close();
    }
    const reopened = new ParangDatabase(path);
    try {
      const repositories = new Repositories(reopened);
      expect(repositories.computeEnvironments.get("local")?.laneLimit).toBe(0);
      expect(localCapacity(repositories)).toEqual({ limit: 0, active: 0, queued: 0 });
      expect(reopened.sqlite.query("SELECT * FROM compute_environments WHERE id = 'local'").get()).toEqual(setting);
      expect(reopened.sqlite.query("SELECT * FROM compute_admission_holds ORDER BY reason").all()).toEqual(holds);
      expect(repositories.computeEnvironments.admissionHold()).toMatchObject({
        held: true,
        reasons: ["operator_pause", "update"],
      });
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const authority of ["assignment", "manual"] as const) {
  test(`zero local lanes block eligible high-priority ${authority} work until positive resume`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId, enabled: true });
      setLocalLaneLimit(repositories, 0);
      const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 7, "a".repeat(40), "PASSED");
      const job = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        "a".repeat(40),
        authority === "manual" ? { ...reviewIdentity, requestEpoch: new Date().toISOString() } : reviewIdentity,
        snapshotId,
        authority === "manual",
        authority === "manual" ? 100 : 0,
        authority,
      );
      if (!job) throw new Error("paused review was not queued");
      expect(repositories.setReviewPriority(job.id, 100)).toBe("updated");
      const queued = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id);
      expect(queued).toMatchObject({ state: "QUEUED", claim_token: null, started_at: null, priority: 100 });
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id)).toEqual(queued);
      expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual([]);
      expect(localCapacity(repositories)).toEqual({ limit: 0, active: 0, queued: 1 });

      setLocalLaneLimit(repositories, 1);
      const claimed = repositories.claimNextReviewJob();
      expect(claimed).toMatchObject({ id: job.id, state: "RUNNING", requestAuthority: authority, priority: 100 });
      expect(claimed?.claimToken).toBeDefined();
      expect(database.sqlite.query("SELECT id, job_id, attempt, state FROM review_runs").all()).toEqual([
        { id: claimed!.claimToken, job_id: job.id, attempt: 1, state: "RUNNING" },
      ]);
    } finally {
      database.close();
    }
  });
}

for (const retry of ["execution", "operator"] as const) {
  test(`zero local lanes let ${retry} retry queue without starting another attempt`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId, enabled: true });
      setLocalLaneLimit(repositories, 1);
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewIdentity,
        false,
        false,
        0,
        undefined,
        ciObservationPolicy(reviewIdentity, ciProof.passed),
      );
      const running = repositories.claimNextReviewJob();
      if (!running?.claimToken) throw new Error("initial review was not claimed");
      setLocalLaneLimit(repositories, 0);
      if (retry === "execution") {
        expect(deferClaimedReview(repositories, running)).toBeTrue();
      } else {
        repositories.failReviewJob(running.id, running.claimToken, "transient lane failure");
        const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 7, "a".repeat(40), "PASSED");
        expect(
          repositories.retryOperatorReview(running.id, undefined, "a".repeat(40), () =>
            repositories.enqueueReviewForPassedHead(
              repository.id,
              7,
              "a".repeat(40),
              { ...reviewIdentity, requestEpoch: new Date().toISOString() },
              snapshotId,
              true,
              100,
              "manual",
            ),
          ),
        ).toBe("requeued");
      }
      const queued = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id);
      expect(queued).toMatchObject({ state: "QUEUED", claim_token: null, started_at: null });
      // A deferred execution closes its run as cancelled; an operator retry follows a failed run.
      const firstRunState = retry === "execution" ? "CANCELLED" : "FAILED";
      const runs = database.sqlite.query("SELECT * FROM review_runs ORDER BY attempt").all();
      expect(runs).toMatchObject([{ id: running.claimToken, state: firstRunState, attempt: 1 }]);
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id)).toEqual(queued);
      expect(database.sqlite.query("SELECT * FROM review_runs ORDER BY attempt").all()).toEqual(runs);

      setLocalLaneLimit(repositories, 1);
      const resumed = repositories.claimNextReviewJob();
      expect(resumed).toMatchObject({ id: running.id, state: "RUNNING" });
      expect(resumed?.claimToken).not.toBe(running.claimToken);
      expect(database.sqlite.query("SELECT id, attempt, state FROM review_runs ORDER BY attempt").all()).toEqual([
        { id: running.claimToken, attempt: 1, state: firstRunState },
        { id: resumed!.claimToken, attempt: 2, state: "RUNNING" },
      ]);
    } finally {
      database.close();
    }
  });
}

test.each([
  "lane_limit",
  "operator_pause",
] as const)("two connections order %s before new claims and drain claims committed before pause", async (pause) => {
  const root = await mkdtemp(join(tmpdir(), "parang-zero-local-lanes-ordering-"));
  const path = join(root, "parang.sqlite");
  try {
    const operatorDatabase = new ParangDatabase(path);
    try {
      const workerDatabase = new ParangDatabase(path);
      try {
        const operator = new Repositories(operatorDatabase);
        const worker = new Repositories(workerDatabase);
        const pausedLimit = pause === "lane_limit" ? 0 : 1;
        const pauseAdmission = () => {
          if (pause === "lane_limit") setLocalLaneLimit(operator, 0);
          else operator.computeEnvironments.setAdmissionHold("operator_pause", true);
          return localCapacity(operator);
        };
        const resumeAdmission = () => {
          if (pause === "lane_limit") setLocalLaneLimit(operator, 1);
          else operator.computeEnvironments.setAdmissionHold("operator_pause", false);
        };
        operator.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId, enabled: true });
        const first = operator.recordCiAndEnqueue(
          repository.id,
          7,
          "a".repeat(40),
          "PASSED",
          undefined,
          reviewIdentity,
          false,
          false,
          0,
          undefined,
          ciObservationPolicy(reviewIdentity, ciProof.passed),
        );
        const second = operator.recordCiAndEnqueue(
          repository.id,
          8,
          "a".repeat(40),
          "PASSED",
          undefined,
          reviewIdentity,
          false,
          false,
          0,
          undefined,
          ciObservationPolicy(reviewIdentity, ciProof.passed),
        );
        if (!first || !second) throw new Error("ordering reviews were not queued");

        setLocalLaneLimit(operator, 1);
        const exec = workerDatabase.sqlite.exec.bind(workerDatabase.sqlite);
        let pauseWrites = 0;
        const execSpy = spyOn(workerDatabase.sqlite, "exec").mockImplementation((sql) => {
          if (sql === "BEGIN IMMEDIATE") {
            // Commit the operator's pause after the candidate read but before claim authority is acquired.
            expect(pauseAdmission()).toEqual({ limit: pausedLimit, active: 0, queued: 2 });
            pauseWrites += 1;
          }
          return exec(sql);
        });
        try {
          expect(worker.claimNextReviewJob()).toBeNull();
          expect(pauseWrites).toBe(1);
        } finally {
          execSpy.mockRestore();
        }
        expect(worker.computeEnvironments.get("local")?.laneLimit).toBe(pausedLimit);
        expect(worker.computeEnvironments.admissionHold().held).toBe(pause === "operator_pause");
        expect(worker.claimNextReviewJob()).toBeNull();
        expect(workerDatabase.sqlite.query("SELECT * FROM review_runs").all()).toEqual([]);
        resumeAdmission();
        const running = worker.claimNextReviewJob();
        if (!running?.claimToken) throw new Error("positive local capacity did not resume a queued review");
        expect(running.id).toBe(first.id);
        expect(operator.claimNextReviewJob()).toBeNull();
        const committed = workerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id);
        const queued = workerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(second.id);
        const runs = workerDatabase.sqlite.query("SELECT * FROM review_runs").all();

        expect(pauseAdmission()).toEqual({ limit: pausedLimit, active: 1, queued: 1 });
        expect(localCapacity(worker)).toEqual({ limit: pausedLimit, active: 1, queued: 1 });
        expect(workerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id)).toEqual(
          committed,
        );
        expect(worker.claimNextReviewJob()).toBeNull();
        expect(workerDatabase.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
        expect(worker.hasLiveReviewClaim(running.id, running.claimToken)).toBeTrue();
        expect(worker.heartbeatReviewJob(running.id, running.claimToken)).toBe("renewed");
        worker.completeReviewJob(running.id, running.claimToken, "APPROVED", { reason: "existing review drained" });
        expect(localCapacity(operator)).toEqual({ limit: pausedLimit, active: 0, queued: 1 });
        expect(worker.claimNextReviewJob()).toBeNull();
        expect(workerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(second.id)).toEqual(queued);
        expect(workerDatabase.sqlite.query("SELECT id, state FROM review_runs").all()).toEqual([
          { id: running.claimToken, state: "COMPLETED" },
        ]);

        resumeAdmission();
        expect(worker.claimNextReviewJob()).toMatchObject({ id: second.id, state: "RUNNING" });
      } finally {
        workerDatabase.close();
      }
    } finally {
      operatorDatabase.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local restart closes only captured pre-entry dispatches after late confirmation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 2);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const previous = repositories.claimNextReviewJob();
    if (!previous?.claimToken) throw new Error("expected previous claim");
    expect(repositories.reserveLocalExecution(previous.id, previous.claimToken, "a".repeat(64))).toBeTrue();
    const captured = repositories.capturePreviousLocalClaims();
    expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
    repositories.recordCiAndEnqueue(repository.id, 8, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const current = repositories.claimNextReviewJob();
    if (!current?.claimToken) throw new Error("expected current claim");
    expect(repositories.reserveLocalExecution(current.id, current.claimToken, "b".repeat(64))).toBeTrue();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const targets = [
      { jobId: previous.id, attempt: 1, pullRequestNumber: 7 },
      { jobId: current.id, attempt: 1, pullRequestNumber: 8 },
    ];
    repositories.beginEnvironmentRequeue(
      "late-pre-entry",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      targets,
    );
    expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
    expect(repositories.recoverLocalPublicationRequeues(new Set(["wrong-owner"]))).toBe(0);
    expect(repositories.recoverLocalPublicationRequeues(captured)).toBe(1);
    expect(repositories.recoverLocalPublicationRequeues(captured)).toBe(0);
    const operation = repositories.getEnvironmentRequeue("late-pre-entry")!;
    expect(operation.items.find((item) => item.jobId === previous.id)?.state).toBe("requeued");
    expect(operation.items.find((item) => item.jobId === current.id)?.state).toBe("checking");
    expect(
      database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(previous.claimToken),
    ).toEqual({ state: "CLOSED" });
    expect(
      database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(previous.claimToken),
    ).toEqual({ state: "CLOSED_NO_RESULT" });
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(previous.claimToken),
    ).toEqual({ state: "RELEASED" });
    expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id=?").get(previous.id)).toEqual({
      state: "QUEUED",
      claim_token: null,
    });
    expect(repositories.openLocalResultHandoff(previous.id, previous.claimToken)).toBeFalse();
    expect(repositories.recordLocalResult(previous.id, previous.claimToken)).toBeFalse();
    expect(() => repositories.beginLocalCommandCustody(previous.id, previous.claimToken!)).toThrow();
    expect(
      database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(current.claimToken),
    ).toEqual({ state: "OPEN" });
    expect(
      database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(current.claimToken),
    ).toBeNull();
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(current.claimToken),
    ).toEqual({ state: "RUNNING" });
  } finally {
    database.close();
  }
});

test("local restart excludes an exactly revoked pre-entry without touching its successor", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("expected claim");
    expect(repositories.reserveLocalExecution(job.id, job.claimToken, "a".repeat(64))).toBeTrue();
    const captured = repositories.capturePreviousLocalClaims();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    repositories.beginEnvironmentRequeue(
      "revoked-pre-entry",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [{ jobId: job.id, attempt: 1, pullRequestNumber: 7 }],
    );
    const successor = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      "b".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    if (!successor) throw new Error("expected successor");
    const successorBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id);
    expect(repositories.recoverLocalPublicationRequeues(captured)).toBe(1);
    expect(repositories.recoverLocalPublicationRequeues(captured)).toBe(0);
    expect(repositories.getEnvironmentRequeue("revoked-pre-entry")?.items[0]).toMatchObject({
      state: "excluded",
      reason: "superseded",
    });
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(job.claimToken),
    ).toEqual({ state: "RELEASED" });
    expect(
      database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(job.claimToken),
    ).toEqual({ state: "CLOSED_NO_RESULT" });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id)).toEqual(successorBefore);
  } finally {
    database.close();
  }
});

for (const mode of [
  "registered-handoff",
  "executing",
  "worktree",
  "superseded",
  "remote-result",
  "later-run",
] as const) {
  test(`local pre-entry restart refuses ambiguous or superseded dispatch: ${mode}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 1);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken || !job.evidenceEpoch) throw new Error("expected claim and epoch");
      expect(repositories.reserveLocalExecution(job.id, job.claimToken, "a".repeat(64))).toBeTrue();
      if (mode === "registered-handoff") expect(repositories.openLocalResultHandoff(job.id, job.claimToken)).toBeTrue();
      if (mode === "executing") repositories.beginLocalCommandCustody(job.id, job.claimToken);
      if (mode === "remote-result")
        database.sqlite
          .query("INSERT INTO environment_requeue_remote_results VALUES (?,?,?)")
          .run(job.claimToken, "a".repeat(64), new Date().toISOString());
      if (mode === "later-run")
        database.sqlite
          .query("INSERT INTO review_runs (id,job_id,attempt,state,started_at) VALUES (?,?,2,'CANCELLED',?)")
          .run("later-run", job.id, new Date().toISOString());
      if (mode === "worktree")
        repositories.controllerWorktrees.reserve({
          workspaceRoot: "/tmp/pre-entry-restart",
          checkoutName: "checkout",
          jobId: job.id,
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: job.headSha,
          baseSha: job.baseSha,
          markerDigest: "a".repeat(64),
          claimToken: job.claimToken,
          evidenceEpoch: job.evidenceEpoch,
        });
      const captured = repositories.capturePreviousLocalClaims();
      expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
      database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      repositories.beginEnvironmentRequeue(
        "unsafe-pre-entry",
        "local",
        repositories.computeEnvironments.get("local")!.revision,
        [{ jobId: job.id, attempt: 1, pullRequestNumber: 7 }],
      );
      if (mode === "superseded")
        database.sqlite.query("UPDATE review_jobs SET state='CANCELLED',claim_token=NULL WHERE id=?").run(job.id);
      expect(repositories.recoverLocalPublicationRequeues(captured)).toBe(0);
      expect(repositories.recoverLocalPublicationRequeues(captured)).toBe(0);
      expect(repositories.getEnvironmentRequeue("unsafe-pre-entry")?.items[0]?.state).toBe("checking");
      expect(
        database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(job.claimToken),
      ).toEqual({ state: "OPEN" });
      expect(
        database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(job.claimToken),
      ).toEqual(mode === "registered-handoff" ? { state: "OPEN" } : null);
      expect(
        database.sqlite
          .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
          .get(job.claimToken),
      ).toEqual({ state: "RUNNING" });
    } finally {
      database.close();
    }
  });
}

function localExtensionAttempt(repositories: Repositories, pullRequestNumber: number) {
  repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
  setLocalLaneLimit(repositories, 8);
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    pullRequestNumber,
    "a".repeat(40),
    "PASSED",
    undefined,
    reviewIdentity,
  );
  if (!queued) throw new Error("expected queued extension review");
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.environmentIncarnation || job.id !== queued.id)
    throw new Error("expected claimed extension review");
  if (!repositories.recordLocalExecutionAdmission(job.id, job.claimToken))
    throw new Error("expected local execution admission");
  const descriptorDigest = sha256Hex(
    canonicalizeJson({
      jobId: job.id,
      claimToken: job.claimToken,
      environmentId: "local",
      agentIncarnation: job.environmentIncarnation,
      evidenceEpoch: job.evidenceEpoch ?? "",
    }),
  );
  const startedAtMs = 1_700_000_000_000;
  const durationMs = 3_600_000;
  const clock = repositories.startReviewExecutionClock({
    jobId: job.id,
    claimToken: job.claimToken,
    descriptorDigest,
    agentIncarnation: job.environmentIncarnation,
    startedAtMs,
    durationMs,
  });
  if (!clock) throw new Error("expected execution clock");
  return {
    job,
    claimToken: job.claimToken,
    descriptorDigest,
    agentIncarnation: job.environmentIncarnation,
    startedAtMs,
    durationMs,
    softDeadlineMs: startedAtMs + durationMs,
    clock,
  };
}

function extensionGrantInput(
  attempt: ReturnType<typeof localExtensionAttempt>,
  overrides: Partial<ReviewExtensionGrantInput> = {},
): ReviewExtensionGrantInput {
  return {
    jobId: attempt.job.id,
    claimToken: attempt.claimToken,
    attemptId: attempt.claimToken,
    descriptorDigest: attempt.descriptorDigest,
    agentIncarnation: attempt.agentIncarnation,
    nonce: "nonce-1",
    producerSeq: 3,
    milestoneSeq: 2,
    grantId: "grant-1",
    extensionMs: REVIEW_EXECUTION_EXTENSION_MS,
    softDeadlineMs: attempt.softDeadlineMs,
    now: attempt.softDeadlineMs + 1000,
    ...overrides,
  };
}

test("one-time review extension grant is durable, exact-replay idempotent and bound to the original soft deadline", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const attempt = localExtensionAttempt(repositories, 7);
    const input = extensionGrantInput(attempt);
    const expected = {
      jobId: attempt.job.id,
      claimToken: attempt.claimToken,
      attemptId: attempt.claimToken,
      descriptorDigest: attempt.descriptorDigest,
      agentIncarnation: attempt.agentIncarnation,
      nonce: input.nonce,
      producerSeq: input.producerSeq,
      milestoneSeq: input.milestoneSeq,
      grantId: input.grantId,
      extensionMs: REVIEW_EXECUTION_EXTENSION_MS,
      softDeadlineMs: attempt.softDeadlineMs,
      extensionDeadlineMs: attempt.softDeadlineMs + REVIEW_EXECUTION_EXTENSION_MS,
      grantedAtMs: attempt.softDeadlineMs + 1000,
    };
    const monotonic = spyOn(performance, "now").mockReturnValue(0);
    try {
      expect(repositories.recordReviewExtensionGrant(input)).toEqual(expected);
    } finally {
      monotonic.mockRestore();
    }
    expect(repositories.recordReviewExtensionGrant({ ...input, now: attempt.softDeadlineMs + 2000 })).toEqual(expected);
    expect(repositories.recordReviewExtensionGrant({ ...input, grantId: "grant-2" })).toBeNull();
    expect(repositories.getReviewExtensionGrant(attempt.job.id, attempt.claimToken)).toEqual(expected);
    expect(repositories.getReviewExtensionDecision(attempt.job.id, attempt.claimToken)).toEqual({
      status: "granted",
      grant: expected,
    });
    expect(repositories.getReviewExtensionDecision(attempt.job.id, "missing-claim")).toBeNull();
    expect(repositories.readReviewExecutionClock(attempt.job.id, attempt.claimToken)).toEqual({
      claimToken: attempt.claimToken,
      jobId: attempt.job.id,
      attempt: 1,
      environmentId: "local",
      descriptorDigest: attempt.descriptorDigest,
      agentIncarnation: attempt.agentIncarnation,
      startedAtMs: attempt.startedAtMs,
      durationMs: attempt.durationMs,
      deadlineMs: attempt.softDeadlineMs,
    });
    expect(
      repositories.startReviewExecutionClock({
        jobId: attempt.job.id,
        claimToken: attempt.claimToken,
        descriptorDigest: attempt.descriptorDigest,
        agentIncarnation: attempt.agentIncarnation,
        startedAtMs: attempt.startedAtMs + 60_000,
        durationMs: attempt.durationMs + 60_000,
      }),
    ).toEqual(attempt.clock);
    expect(() =>
      database.sqlite
        .query("UPDATE review_execution_clocks_v1 SET deadline_ms = deadline_ms + 1 WHERE claim_token = ?")
        .run(attempt.claimToken),
    ).toThrow();
    expect(() =>
      database.sqlite
        .query("UPDATE review_execution_extension_decisions_v1 SET reason = 'stale' WHERE claim_token = ?")
        .run(attempt.claimToken),
    ).toThrow();
  } finally {
    database.close();
  }
});

test("review extension rejects non-live identities and records one bounded rejection decision", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const stale = localExtensionAttempt(repositories, 8);
    expect(
      repositories.recordReviewExtensionRejection({
        jobId: stale.job.id,
        claimToken: stale.claimToken,
        attemptId: stale.claimToken,
        descriptorDigest: stale.descriptorDigest,
        agentIncarnation: stale.agentIncarnation,
        nonce: "nonce-stale",
        reason: "stale",
        now: stale.softDeadlineMs + 1000,
      }),
    ).toBeTrue();
    expect(
      repositories.recordReviewExtensionRejection({
        jobId: stale.job.id,
        claimToken: stale.claimToken,
        reason: "unknown",
        now: stale.softDeadlineMs + 1000,
      }),
    ).toBeFalse();
    expect(repositories.getReviewExtensionDecision(stale.job.id, stale.claimToken)).toEqual({
      status: "rejected",
      reason: "stale",
    });
    expect(repositories.getReviewExtensionGrant(stale.job.id, stale.claimToken)).toBeNull();
    expect(repositories.recordReviewExtensionGrant(extensionGrantInput(stale))).toBeNull();

    const expiredLease = localExtensionAttempt(repositories, 9);
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), expiredLease.job.id);
    expect(repositories.recordReviewExtensionGrant(extensionGrantInput(expiredLease))).toBeNull();
    expect(repositories.getReviewExtensionDecision(expiredLease.job.id, expiredLease.claimToken)).toEqual({
      status: "rejected",
      reason: "lease_expired",
    });

    const changedIdentity = localExtensionAttempt(repositories, 10);
    expect(
      repositories.recordReviewExtensionGrant(
        extensionGrantInput(changedIdentity, { descriptorDigest: "0".repeat(64) }),
      ),
    ).toBeNull();
    expect(repositories.getReviewExtensionDecision(changedIdentity.job.id, changedIdentity.claimToken)).toEqual({
      status: "rejected",
      reason: "identity_conflict",
    });

    const superseded = localExtensionAttempt(repositories, 11);
    database.sqlite
      .query("UPDATE review_jobs SET claim_token = ? WHERE id = ?")
      .run("successor-claim", superseded.job.id);
    expect(repositories.recordReviewExtensionGrant(extensionGrantInput(superseded))).toBeNull();
    expect(repositories.getReviewExtensionDecision(superseded.job.id, superseded.claimToken)).toEqual({
      status: "rejected",
      reason: "superseded",
    });
  } finally {
    database.close();
  }
});

test("local restart recovery only touches claims captured before new admission", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 2);
    repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const previous = repositories.claimNextReviewJob();
    if (!previous?.claimToken) throw new Error("expected previous claim");
    const captured = repositories.capturePreviousLocalClaims();
    repositories.recordCiAndEnqueue(repository.id, 8, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const current = repositories.claimNextReviewJob();
    if (!current?.claimToken) throw new Error("expected current claim");
    expect(captured.has(previous.claimToken)).toBeTrue();
    expect(captured.has(current.claimToken)).toBeFalse();
    expect(repositories.reserveLocalExecution(current.id, current.claimToken, "a".repeat(64))).toBeTrue();
    expect(repositories.openLocalResultHandoff(current.id, current.claimToken)).toBeTrue();
    const execution = repositories.beginLocalCommandCustody(current.id, current.claimToken);
    expect(repositories.drainLocalCommandCustody(execution)).toBeTrue();
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    repositories.beginEnvironmentRequeue(
      "captured-restart",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [
        { jobId: previous.id, attempt: 1, pullRequestNumber: 7 },
        { jobId: current.id, attempt: 1, pullRequestNumber: 8 },
      ],
    );
    expect(repositories.recoverLocalPublicationRequeues(new Set())).toBe(0);
    expect(repositories.recoverLocalPublicationRequeues(captured)).toBe(1);
    expect(repositories.recoverLocalPublicationRequeues(captured)).toBe(0);
    const operation = repositories.getEnvironmentRequeue("captured-restart")!;
    expect(operation.items.find((item) => item.jobId === previous.id)?.state).toBe("requeued");
    expect(operation.items.find((item) => item.jobId === current.id)?.state).toBe("checking");
    expect(
      database.sqlite
        .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
        .get(current.claimToken),
    ).toEqual({ state: "RUNNING" });
    expect(
      database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(current.claimToken),
    ).toEqual({ state: "OPEN" });
    expect(
      database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(current.claimToken),
    ).toEqual({ state: "OPEN" });
  } finally {
    database.close();
  }
});

const repositoryPolicyGateway: GhGateway = {
  verifyUser: async () => {
    throw new Error("unexpected GitHub user verification");
  },
  getPullRequest: async () => {
    throw new Error("unexpected GitHub pull request read");
  },
  getPullRequestChecks: async () => {
    throw new Error("unexpected GitHub checks read");
  },
  run: async () => {
    throw new Error("unexpected GitHub command");
  },
};

const policyRepositorySettings = {
  ...repositorySettings,
  externalId: `${repositorySettings.owner}/${repositorySettings.name}`,
};
const policyRepository = {
  ...repository,
  ...policyRepositorySettings,
  reviewConfigId: policyReviewConfigId(policyRepositorySettings, "github.com"),
};
const policyReviewIdentity = { ...reviewIdentity, reviewConfigId: policyRepository.reviewConfigId };

function repositoryPolicyApi(repositories: Repositories) {
  return createProductionRepositoryCliApi({
    config: { providers: {} },
    repositories,
    gateway: repositoryPolicyGateway,
    webhookUrl: "",
    webhookSecret: "",
  });
}

test("relaxing require passed CI preserves the review identity and a running claim without requeue", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({
      ...policyRepository,
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: true,
    });
    const before = repositories.getRepository(policyRepository.id)!;
    const head = "a".repeat(40);
    const requestEpoch = "2026-08-21T00:00:00.000Z";
    const snapshot = recordCurrentCiSnapshot(repositories, policyRepository.id, 7, head, "PASSED");
    const job = repositories.enqueueReviewForPassedHead(
      policyRepository.id,
      7,
      head,
      { ...policyReviewIdentity, requestEpoch },
      snapshot,
      false,
      0,
      "manual",
    );
    if (!job) throw new Error("expected a queued review");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected a running review");
    const jobBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id);
    const runBefore = database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claimToken);
    const relaxed = await repositoryPolicyApi(repositories).update!(policyRepository.id, { requirePassedCi: false });
    expect(relaxed).toMatchObject({ reviewsRequeued: false, repository: { requirePassedCi: false } });
    const after = repositories.getRepository(policyRepository.id)!;
    expect(after.requirePassedCi).toBe(false);
    expect(after.reviewConfigId).toBe(before.reviewConfigId);
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id)).toEqual(jobBefore);
    expect(database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claimToken)).toEqual(runBefore);
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ?")
        .get(policyRepository.id),
    ).toEqual({ count: 1 });
    expect(repositories.heartbeatReviewJob(running.id, running.claimToken)).toBe("renewed");
  } finally {
    database.close();
  }
});

test("reversing a require passed CI relaxation requires fresh exact-head proof before claim", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({
      ...policyRepository,
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: true,
    });
    const initial = repositories.getRepository(policyRepository.id)!;
    const initialConfigId = initial.reviewConfigId;
    const initialPolicyDigest = initial.policyDigest;
    if (initialConfigId === undefined || initialPolicyDigest === undefined)
      throw new Error("expected initial repository policy identity");
    const head = "a".repeat(40);
    const requestEpoch = "2026-08-21T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const oldSnapshot = recordCurrentCiSnapshot(repositories, policyRepository.id, 7, head, "PASSED");
    const initialJob = repositories.enqueueReviewForPassedHead(
      policyRepository.id,
      7,
      head,
      { ...policyReviewIdentity, requestEpoch },
      oldSnapshot,
      false,
      0,
      "assignment",
    );
    if (!initialJob) throw new Error("expected initial review");
    const initialClaim = repositories.claimNextReviewJob();
    if (!initialClaim?.claimToken) throw new Error("expected initial claim");
    const api = repositoryPolicyApi(repositories);
    const relaxed = await api.update!(policyRepository.id, { requirePassedCi: false });
    expect(relaxed.reviewsRequeued).toBe(false);
    expect(repositories.getRepository(policyRepository.id)?.reviewConfigId).toBe(initialConfigId);
    const strengthened = await api.update!(policyRepository.id, { requirePassedCi: true });
    expect(strengthened.repository.requirePassedCi).toBe(true);
    const current = repositories.getRepository(policyRepository.id)!;
    const currentConfigId = current.reviewConfigId;
    if (currentConfigId === undefined) throw new Error("expected strengthened repository policy identity");
    expect(currentConfigId).not.toBe(initialConfigId);
    expect(
      database.sqlite
        .query<{ review_config_id: string; policy_digest: string }, [string]>(
          "SELECT review_config_id, policy_digest FROM ci_snapshots WHERE id = ?",
        )
        .get(oldSnapshot),
    ).toEqual({ review_config_id: initialConfigId, policy_digest: initialPolicyDigest });
    const replacement = database.sqlite
      .query<{ id: string; state: string; review_config_id: string }, [string, string]>(
        "SELECT id, state, review_config_id FROM review_jobs WHERE repository_id = ? AND review_config_id = ? AND state = 'QUEUED' ORDER BY rowid DESC LIMIT 1",
      )
      .get(policyRepository.id, currentConfigId);
    expect(replacement).toMatchObject({ state: "QUEUED", review_config_id: currentConfigId });
    if (replacement === null || replacement === undefined) throw new Error("expected queued replacement review");
    expect(repositories.claimNextReviewJob()).toBeNull();
    recordCurrentCiSnapshot(repositories, policyRepository.id, 7, head, "PASSED");
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: replacement.id,
      state: "RUNNING",
      reviewConfigId: currentConfigId,
    });
  } finally {
    database.close();
  }
});

test("exact regression: CI-off A to B claim ignores a stale A snapshot", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({
      ...policyRepository,
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: true,
    });
    const headA = "a".repeat(40);
    const headB = "c".repeat(40);
    const baseSha = reviewIdentity.baseSha;
    const requestEpochA = "2026-08-21T00:00:00.000Z";
    const requestEpochB = "2026-08-21T00:05:00.000Z";
    const fingerprintA = "1".repeat(64);
    const descriptionA = createDescriptionObservationV1({ title: "Head A", body: "Strict observation" });
    repositories.upsertReviewRequest({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: headA,
      requestAuthority: "assignment",
      requestEpoch: requestEpochA,
      requestedAt: requestEpochA,
      source: "poll",
    });
    const strict = repositories.getRepository(policyRepository.id)!;
    expect(strict).toMatchObject({
      requirePassedCi: true,
      reviewConfigId: policyRepository.reviewConfigId,
      policyDigest: policyReviewIdentity.policyDigest,
    });
    const observedA = processCiObservation(repositories, {
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: headA,
      status: "PASSED",
      ...ciProof.passed,
      baseSha,
      reviewConfigId: strict.reviewConfigId!,
      policyDigest: policyReviewIdentity.policyDigest,
      requestAuthority: "assignment",
      requestEpoch: requestEpochA,
      ciFingerprint: fingerprintA,
      observedDescriptionDigest: descriptionA.observedDescriptionDigest,
      projectionDigest: descriptionA.projection.projectionDigest,
      intentProjection: descriptionA.projection,
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: policyRepository.id,
        pullRequestNumber: 7,
        headSha: headA,
        baseSha,
        observedDescriptionDigest: descriptionA.observedDescriptionDigest,
      }),
    });
    if (!observedA.job) throw new Error("expected strict head A admission");
    expect(observedA.job).toMatchObject({ state: "QUEUED", headSha: headA });
    const snapshotA = database.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM ci_snapshots WHERE repository_id = ?")
      .get(policyRepository.id)!.id;

    const relaxed = await repositoryPolicyApi(repositories).update!(policyRepository.id, { requirePassedCi: false });
    expect(relaxed.reviewsRequeued).toBe(false);
    const optional = repositories.getRepository(policyRepository.id)!;
    expect(optional).toMatchObject({
      requirePassedCi: false,
      reviewConfigId: strict.reviewConfigId,
      policyDigest: strict.policyDigest,
    });

    const descriptionB = createDescriptionObservationV1({ title: "Head B", body: "PR-only revalidation" });
    repositories.upsertReviewRequest({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: headB,
      requestAuthority: "assignment",
      requestEpoch: requestEpochB,
      requestedAt: requestEpochB,
      source: "poll",
    });
    const observedB = processCiObservation(repositories, {
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: headB,
      status: "PENDING",
      running: false,
      ciObservationKind: "pr-only",
      baseSha,
      reviewConfigId: optional.reviewConfigId!,
      policyDigest: policyReviewIdentity.policyDigest,
      requestAuthority: "assignment",
      requestEpoch: requestEpochB,
      observedDescriptionDigest: descriptionB.observedDescriptionDigest,
      projectionDigest: descriptionB.projection.projectionDigest,
      intentProjection: descriptionB.projection,
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: policyRepository.id,
        pullRequestNumber: 7,
        headSha: headB,
        baseSha,
        observedDescriptionDigest: descriptionB.observedDescriptionDigest,
      }),
    });
    if (!observedB.job) throw new Error("expected PR-only head B admission");
    expect(observedB.job).toMatchObject({ state: "QUEUED", headSha: headB });
    expect(
      database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(observedA.job.id),
    ).toEqual({ state: "CANCELLED", completion_code: "head_changed" });
    expect(database.sqlite.query("SELECT id, head_sha FROM ci_snapshots ORDER BY rowid").all()).toEqual([
      { id: snapshotA, head_sha: headA },
    ]);
    expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(observedB.job.id)).toEqual({
      ci_snapshot_id: null,
    });
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: observedB.job.id,
      state: "RUNNING",
      headSha: headB,
    });
    expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(observedB.job.id)).toEqual({
      ci_snapshot_id: null,
    });
    expect(
      database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ?").get(observedA.job.id),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("exact regression: CI-off rotated no-snapshot job requires PR-only revalidation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const optionalSettings = { ...policyRepositorySettings, requirePassedCi: false };
    const optionalConfigId = policyReviewConfigId(optionalSettings, "github.com");
    repositories.upsertRepository({
      ...policyRepository,
      ...optionalSettings,
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: false,
      reviewConfigId: optionalConfigId,
    });
    const head = "c".repeat(40);
    const baseSha = reviewIdentity.baseSha;
    const requestEpoch = "2026-08-21T00:10:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      requestAuthority: "assignment",
      requestEpoch,
      requestedAt: requestEpoch,
      source: "poll",
    });
    const description = createDescriptionObservationV1({ title: "Rotated head", body: "No CI row" });
    const snapshotKey = makeDescriptionSnapshotKey({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    });
    const prOnlyObservation = (reviewConfigId: string) => ({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      status: "PENDING" as const,
      running: false,
      ciObservationKind: "pr-only" as const,
      baseSha,
      reviewConfigId,
      policyDigest: policyReviewIdentity.policyDigest,
      requestAuthority: "assignment" as const,
      requestEpoch,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
      snapshotKey,
    });
    const admitted = processCiObservation(repositories, prOnlyObservation(optionalConfigId));
    if (!admitted.job) throw new Error("expected no-snapshot admission");
    expect(admitted.job).toMatchObject({ state: "QUEUED", reviewConfigId: optionalConfigId });
    expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(admitted.job.id)).toEqual({
      ci_snapshot_id: null,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ?")
        .get(policyRepository.id),
    ).toEqual({ count: 0 });

    const rotatedPolicy = await repositoryPolicyApi(repositories).update!(policyRepository.id, {
      requiredCiChecks: ["lint"],
    });
    expect(rotatedPolicy.repository.requirePassedCi).toBe(false);
    expect(rotatedPolicy.reviewsRequeued).toBe(true);
    const rotatedConfig = rotatedPolicy.repository.reviewConfigId;
    if (rotatedConfig === undefined) throw new Error("expected rotated repository config identity");
    expect(rotatedConfig).not.toBe(optionalConfigId);
    const rotated = database.sqlite
      .query<
        {
          id: string;
          state: string;
          ci_snapshot_id: string | null;
          review_config_id: string;
          evidence_epoch: string | null;
        },
        [string, string]
      >(
        "SELECT id, state, ci_snapshot_id, review_config_id, evidence_epoch FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
      )
      .get(policyRepository.id, rotatedConfig);
    if (!rotated) throw new Error("expected rotated replacement job");
    expect(rotated).toMatchObject({ state: "QUEUED", ci_snapshot_id: null, review_config_id: rotatedConfig });
    expect(typeof rotated.evidence_epoch).toBe("string");
    expect(
      database.sqlite
        .query("SELECT state, completion_code, review_config_id FROM review_jobs WHERE id = ?")
        .get(admitted.job.id),
    ).toEqual({ state: "CANCELLED", completion_code: "superseded_evidence_epoch", review_config_id: optionalConfigId });
    expect(repositories.claimNextReviewJob()).toBeNull();

    const revalidated = processCiObservation(repositories, prOnlyObservation(rotatedConfig));
    expect(revalidated.job?.id).toBe(rotated.id);
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ?")
        .get(policyRepository.id),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: rotated.id,
      state: "RUNNING",
      headSha: head,
      reviewConfigId: rotatedConfig,
    });
  } finally {
    database.close();
  }
});

test("final boundary: CI-off rotated auto-self placeholder requires fresh PR-only recheck with principal, priority and fingerprint evidence", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const optionalSettings = {
      ...autoSelfRepository,
      externalId: `${autoSelfRepository.owner}/${autoSelfRepository.name}`,
      requirePassedCi: false,
    };
    const optionalConfigId = policyReviewConfigId(optionalSettings, "github.com");
    repositories.upsertRepository({
      ...optionalSettings,
      reviewConfigId: optionalConfigId,
    });
    const request = autoSelfRequest();
    const identity = autoSelfIdentity();
    repositories.upsertReviewRequest(request);
    const head = request.headSha;
    const baseSha = identity.baseSha;
    const expectedFingerprint = optionalCiFingerprint(head, baseSha);
    const description = createDescriptionObservationV1({ title: "Rotated auto-self head", body: "No CI row" });
    const snapshotKey = makeDescriptionSnapshotKey({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    });
    const prOnlyObservation = (reviewConfigId: string) => ({
      ...request,
      ...identity,
      status: "PENDING" as const,
      running: false,
      ciObservationKind: "pr-only" as const,
      reviewConfigId,
      policyDigest: identity.policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
      snapshotKey,
    });
    const admitted = processCiObservation(repositories, prOnlyObservation(optionalConfigId));
    if (!admitted.job) throw new Error("expected auto-self no-snapshot admission");
    expect(admitted.job).toMatchObject({
      state: "QUEUED",
      reviewConfigId: optionalConfigId,
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
      ciFingerprint: expectedFingerprint,
    });
    expect(repositories.setReviewPriority(admitted.job.id, 17)).toBe("updated");
    expect(
      database.sqlite.query("SELECT ci_snapshot_id, ci_fingerprint FROM review_jobs WHERE id = ?").get(admitted.job.id),
    ).toEqual({ ci_snapshot_id: null, ci_fingerprint: expectedFingerprint });
    const principalProjection = database.sqlite
      .query(
        "SELECT head_sha, request_authority, request_epoch, auto_self_review_user_id, auto_self_review_host, cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repository.id, 7);
    expect(principalProjection).toEqual({
      head_sha: head,
      request_authority: "auto_self",
      request_epoch: request.requestEpoch,
      auto_self_review_user_id: autoSelfPrincipal.userId,
      auto_self_review_host: autoSelfPrincipal.host,
      cleared_at: null,
    });
    expect(
      database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ?").get(repository.id),
    ).toEqual({ count: 0 });

    const rotatedPolicy = await repositoryPolicyApi(repositories).update!(repository.id, {
      requiredCiChecks: ["lint"],
    });
    expect(rotatedPolicy.repository.requirePassedCi).toBe(false);
    expect(rotatedPolicy.reviewsRequeued).toBe(true);
    const rotatedConfig = rotatedPolicy.repository.reviewConfigId;
    if (rotatedConfig === undefined) throw new Error("expected rotated repository config identity");
    expect(rotatedConfig).not.toBe(optionalConfigId);
    const rotated = database.sqlite
      .query<
        {
          id: string;
          state: string;
          priority: number;
          ci_snapshot_id: string | null;
          ci_fingerprint: string | null;
          review_config_id: string;
          evidence_epoch: string | null;
          request_authority: string;
          request_epoch: string | null;
          observed_description_digest: string | null;
          projection_digest: string | null;
        },
        [string, string]
      >(
        "SELECT id, state, priority, ci_snapshot_id, ci_fingerprint, review_config_id, evidence_epoch, request_authority, request_epoch, observed_description_digest, projection_digest FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
      )
      .get(repository.id, rotatedConfig);
    if (!rotated) throw new Error("expected rotated auto-self replacement job");
    expect(rotated).toMatchObject({
      state: "QUEUED",
      priority: 17,
      ci_snapshot_id: null,
      ci_fingerprint: null,
      review_config_id: rotatedConfig,
      request_authority: "auto_self",
      request_epoch: request.requestEpoch,
      observed_description_digest: description.observedDescriptionDigest,
      projection_digest: description.projection.projectionDigest,
    });
    expect(typeof rotated.evidence_epoch).toBe("string");
    expect(
      database.sqlite
        .query("SELECT state, completion_code, review_config_id FROM review_jobs WHERE id = ?")
        .get(admitted.job.id),
    ).toEqual({ state: "CANCELLED", completion_code: "superseded_evidence_epoch", review_config_id: optionalConfigId });
    expect(repositories.claimNextReviewJob()).toBeNull();

    const revalidated = processCiObservation(repositories, prOnlyObservation(rotatedConfig));
    if (!revalidated.job) throw new Error("expected PR-only auto-self revalidation");
    expect(revalidated.job).toMatchObject({
      id: rotated.id,
      state: "QUEUED",
      reviewConfigId: rotatedConfig,
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
      priority: 17,
      ciFingerprint: expectedFingerprint,
    });
    const refreshed = database.sqlite
      .query<
        {
          id: string;
          state: string;
          priority: number;
          ci_snapshot_id: string | null;
          ci_fingerprint: string | null;
          evidence_epoch: string | null;
          request_authority: string;
          request_epoch: string | null;
        },
        [string]
      >(
        "SELECT id, state, priority, ci_snapshot_id, ci_fingerprint, evidence_epoch, request_authority, request_epoch FROM review_jobs WHERE id = ?",
      )
      .get(rotated.id);
    expect(refreshed).toMatchObject({
      id: rotated.id,
      state: "QUEUED",
      priority: 17,
      ci_snapshot_id: null,
      ci_fingerprint: expectedFingerprint,
      request_authority: "auto_self",
      request_epoch: request.requestEpoch,
    });
    expect(refreshed?.evidence_epoch).toEqual(expect.any(String));
    expect(refreshed?.evidence_epoch).not.toBe(rotated.evidence_epoch);
    expect(
      database.sqlite
        .query(
          "SELECT head_sha, request_authority, request_epoch, auto_self_review_user_id, auto_self_review_host, cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repository.id, 7),
    ).toEqual(principalProjection);
    expect(
      database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ?").get(repository.id),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: rotated.id,
      state: "RUNNING",
      headSha: head,
      reviewConfigId: rotatedConfig,
      requestAuthority: "auto_self",
      requestEpoch: request.requestEpoch,
      priority: 17,
      ciFingerprint: expectedFingerprint,
    });
    expect(
      database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ?").get(repository.id),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("exact regression: CI-off sealed publication recovery keeps its F1 owner and epoch after F2", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    setLocalLaneLimit(repositories, 1);
    repositories.upsertRepository({
      ...policyRepository,
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: true,
    });
    const head = "a".repeat(40);
    const baseSha = reviewIdentity.baseSha;
    const requestEpoch = "2026-08-21T00:20:00.000Z";
    const fingerprintF1 = "1".repeat(64);
    const fingerprintF2 = "2".repeat(64);
    const description = createDescriptionObservationV1({ title: "Sealed F1", body: "Recovery evidence" });
    const snapshot = {
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    };
    repositories.upsertReviewRequest({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      requestAuthority: "assignment",
      requestEpoch,
      requestedAt: requestEpoch,
      source: "poll",
    });
    const observationFor = (fingerprint: string, status: "PASSED" | "FAILED") => ({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      status,
      ...(status === "PASSED" ? ciProof.passed : ciProof.failed),
      baseSha,
      reviewConfigId: policyReviewIdentity.reviewConfigId,
      policyDigest: policyReviewIdentity.policyDigest,
      requestAuthority: "assignment" as const,
      requestEpoch,
      ciFingerprint: fingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
      snapshotKey: makeDescriptionSnapshotKey(snapshot),
    });
    const admitted = processCiObservation(repositories, observationFor(fingerprintF1, "PASSED"));
    if (!admitted.job) throw new Error("expected strict F1 admission");
    expect(admitted.job).toMatchObject({ state: "QUEUED", ciFingerprint: fingerprintF1 });
    const snapshotF1 = database.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM ci_snapshots WHERE repository_id = ? ORDER BY rowid LIMIT 1")
      .get(policyRepository.id)!.id;
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.evidenceEpoch) throw new Error("expected strict F1 claim");
    expect(claimed).toMatchObject({
      id: admitted.job.id,
      state: "RUNNING",
      environmentId: "local",
      ciFingerprint: fingerprintF1,
    });
    const originalEpoch = claimed.evidenceEpoch;
    expect(
      repositories.computeEnvironments.transitionReservation(claimed.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    expect(repositories.registerLocalCommandCustody(claimed.id, claimed.claimToken)).toBeTrue();
    expect(repositories.openLocalResultHandoff(claimed.id, claimed.claimToken)).toBeTrue();
    const command = repositories.beginLocalCommandCustody(claimed.id, claimed.claimToken);
    database.sqlite.query("UPDATE local_command_executions_v1 SET state = 'DRAINED' WHERE id = ?").run(command);
    const custody = {
      workspaceRoot: "/tmp/exact-policy-seal",
      checkoutName: "checkout",
      jobId: claimed.id,
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: claimed.headSha,
      baseSha: claimed.baseSha,
      markerDigest: "a".repeat(64),
      claimToken: claimed.claimToken,
      evidenceEpoch: originalEpoch,
    };
    repositories.controllerWorktrees.reserve(custody);
    const execution = repositories.controllerWorktrees.beginExecution(custody);
    database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state = 'DRAINED' WHERE id = ?").run(execution);
    database.sqlite
      .query("UPDATE compute_environments SET enabled = 0, revision = revision + 1 WHERE id = 'local'")
      .run();
    repositories.beginEnvironmentRequeue(
      "exact-policy-sealed",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [{ jobId: claimed.id, attempt: 1, pullRequestNumber: 7 }],
    );
    const publication: PublicationIntentV2Identity = {
      baseSha,
      reviewConfigId: policyReviewIdentity.reviewConfigId,
      policyDigest: policyReviewIdentity.policyDigest,
      requestEpoch,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      channel: "review",
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      verdict: "APPROVED",
      evidenceEpoch: originalEpoch,
      ciFingerprint: fingerprintF1,
      descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
    };
    const body = `Sealed F1 result\n${publicationMarkerV2(publication)}`;
    const action = repositories.materializePublicationIntentV2({
      ...publication,
      ...publisherIdentity,
      body,
      nativeAuthority: {
        jobId: claimed.id,
        jobClaimToken: claimed.claimToken,
        sourceSnapshotDigest: "2".repeat(64),
        acceptedSynthesisDigest: "3".repeat(64),
        bodyDigest: publicationBodyDigestV2(body),
      },
    });
    expect(
      repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
        jobId: claimed.id,
        jobEpoch: originalEpoch,
        jobClaimToken: claimed.claimToken,
      }),
    ).not.toBeNull();
    expect(repositories.recordLocalResult(claimed.id, claimed.claimToken)).toBeTrue();
    expect(repositories.recoverLocalPublicationRequeues()).toBe(1);
    expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
    expect(
      database.sqlite
        .query(
          "SELECT state, completion_code, evidence_epoch, ci_fingerprint, ci_snapshot_id FROM review_jobs WHERE id = ?",
        )
        .get(claimed.id),
    ).toEqual({
      state: "QUEUED",
      completion_code: "sealed_result_recovery",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
      ci_snapshot_id: snapshotF1,
    });
    const beforeIntent = database.sqlite
      .query("SELECT * FROM review_publication_intents WHERE id = ?")
      .get(action.intentId);
    const beforeAction = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId);
    expect(beforeIntent).toMatchObject({ evidence_epoch: originalEpoch, ci_fingerprint: fingerprintF1 });
    expect(beforeAction).toMatchObject({ owner_job_id: claimed.id, owner_job_epoch: originalEpoch });

    const observedF2 = processCiObservation(repositories, observationFor(fingerprintF2, "FAILED"));
    expect(observedF2.job).toBeNull();
    const snapshotsAfterF2 = database.sqlite
      .query<{ authorization_fingerprint: string; status: string }, []>(
        "SELECT authorization_fingerprint, status FROM ci_snapshots ORDER BY rowid",
      )
      .all();
    expect(snapshotsAfterF2).toHaveLength(2);
    expect(snapshotsAfterF2[1]).toEqual({ authorization_fingerprint: fingerprintF2, status: "FAILED" });
    expect(
      database.sqlite
        .query(
          "SELECT state, completion_code, evidence_epoch, ci_fingerprint, ci_snapshot_id FROM review_jobs WHERE id = ?",
        )
        .get(claimed.id),
    ).toEqual({
      state: "QUEUED",
      completion_code: "sealed_result_recovery",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
      ci_snapshot_id: snapshotF1,
    });

    const relaxed = await repositoryPolicyApi(repositories).update!(policyRepository.id, { requirePassedCi: false });
    expect(relaxed.reviewsRequeued).toBe(false);
    expect(repositories.getRepository(policyRepository.id)).toMatchObject({
      requirePassedCi: false,
      reviewConfigId: policyReviewIdentity.reviewConfigId,
    });
    const recovery = repositories.claimNextReviewJob();
    if (!recovery?.claimToken) throw new Error("expected sealed publication recovery claim");
    expect(recovery).toMatchObject({
      id: claimed.id,
      state: "RUNNING",
      publicationOnly: true,
      evidenceEpoch: originalEpoch,
      ciFingerprint: fingerprintF1,
    });
    expect(
      database.sqlite
        .query(
          "SELECT state, evidence_epoch, ci_fingerprint, ci_snapshot_id, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(claimed.id),
    ).toEqual({
      state: "RUNNING",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
      ci_snapshot_id: snapshotF1,
      completion_code: null,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ?")
        .get(policyRepository.id),
    ).toEqual({ count: 1 });
    const runs = database.sqlite
      .query<
        {
          attempt: number;
          state: string;
          phase: string;
          outcome_code: string | null;
          evidence_epoch: string | null;
          ci_fingerprint: string | null;
        },
        [string]
      >(
        "SELECT attempt, state, phase, outcome_code, evidence_epoch, ci_fingerprint FROM review_runs WHERE job_id = ? ORDER BY attempt",
      )
      .all(claimed.id);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      attempt: 1,
      state: "CANCELLED",
      outcome_code: "sealed_result_recovery",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
    });
    expect(runs[1]).toMatchObject({
      attempt: 2,
      state: "RUNNING",
      phase: "publication_recovery",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
    });
    expect(database.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(action.intentId)).toEqual(
      beforeIntent,
    );
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(action.actionId)).toEqual(
      beforeAction,
    );
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ? AND ci_fingerprint = ?")
        .get(claimed.id, fingerprintF2),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("exact regression: CI-off remote no-start retry keeps its F1 epoch and cooldown after F2", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database, { notifyReviewFailures: true });
    repositories.upsertRepository({
      ...policyRepository,
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: true,
    });
    const store = repositories.computeEnvironments;
    const remote = store.add({ label: "Exact policy remote", connection: { host: "review-worker" } });
    const encoded = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 1)]);
    const key = {
      publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
      fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
    };
    expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
    const ready = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
    const agentId = "fixture-agent";
    const agentIncarnation = "fixture-boot";
    expect(
      store.recordObservation(ready.id, {
        configurationRevision: ready.revision,
        agentId,
        agentIncarnation,
        status: "ready",
        ready: true,
        compatible: true,
        reconciled: true,
        heartbeatAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBeTrue();
    const head = "a".repeat(40);
    const baseSha = reviewIdentity.baseSha;
    const requestEpoch = "2026-08-21T00:30:00.000Z";
    const fingerprintF1 = "3".repeat(64);
    const fingerprintF2 = "4".repeat(64);
    const description = createDescriptionObservationV1({ title: "Remote F1", body: "No-start retry evidence" });
    const snapshot = {
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    };
    repositories.upsertReviewRequest({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      requestAuthority: "assignment",
      requestEpoch,
      requestedAt: requestEpoch,
      source: "poll",
    });
    const observationFor = (fingerprint: string, status: "PASSED" | "FAILED") => ({
      repositoryId: policyRepository.id,
      pullRequestNumber: 7,
      headSha: head,
      status,
      ...(status === "PASSED" ? ciProof.passed : ciProof.failed),
      baseSha,
      reviewConfigId: policyReviewIdentity.reviewConfigId,
      policyDigest: policyReviewIdentity.policyDigest,
      requestAuthority: "assignment" as const,
      requestEpoch,
      ciFingerprint: fingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
      snapshotKey: makeDescriptionSnapshotKey(snapshot),
    });
    const admitted = processCiObservation(repositories, observationFor(fingerprintF1, "PASSED"));
    if (!admitted.job) throw new Error("expected strict F1 admission");
    expect(admitted.job).toMatchObject({ state: "QUEUED", ciFingerprint: fingerprintF1 });
    const snapshotF1 = database.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM ci_snapshots WHERE repository_id = ? ORDER BY rowid LIMIT 1")
      .get(policyRepository.id)!.id;
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.evidenceEpoch) throw new Error("expected strict F1 remote claim");
    expect(claimed).toMatchObject({
      id: admitted.job.id,
      state: "RUNNING",
      environmentId: ready.id,
      ciFingerprint: fingerprintF1,
    });
    const originalEpoch = claimed.evidenceEpoch;
    const descriptorDigest = "d".repeat(64);
    expect(store.transitionReservation(claimed.claimToken, "RESERVED", "DISPATCHING", { descriptorDigest })).toBeTrue();
    const proof = {
      claimToken: claimed.claimToken,
      attemptId: claimed.claimToken,
      jobId: claimed.id,
      environmentId: ready.id,
      agentId,
      agentIncarnation,
      descriptorDigest,
      evidence: "supervisor_drained" as const,
      noResult: true,
    };
    const admissionReceipt = {
      attemptId: proof.attemptId,
      descriptorDigest: proof.descriptorDigest,
      environmentId: proof.environmentId,
      agentId: proof.agentId,
      agentIncarnation: proof.agentIncarnation,
      decision: "never_admit" as const,
      closedNoResult: true,
    };
    expect(repositories.convergeRemoteReviewDrain({ ...proof, evidence: "not_started", admissionReceipt })).toBeTrue();
    const retryRow = database.sqlite
      .query<
        {
          state: string;
          completion_code: string | null;
          evidence_epoch: string | null;
          ci_fingerprint: string | null;
          ci_snapshot_id: string | null;
          retry_not_before: string | null;
          request_epoch: string | null;
        },
        [string]
      >(
        "SELECT state, completion_code, evidence_epoch, ci_fingerprint, ci_snapshot_id, retry_not_before, request_epoch FROM review_jobs WHERE id = ?",
      )
      .get(claimed.id)!;
    expect(retryRow).toMatchObject({
      state: "QUEUED",
      completion_code: "remote_not_started",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
      ci_snapshot_id: snapshotF1,
      request_epoch: requestEpoch,
    });
    expect(typeof retryRow.retry_not_before).toBe("string");
    const receiptBefore = database.sqlite.query("SELECT * FROM remote_prestart_admission_receipts").all();
    expect(receiptBefore).toHaveLength(1);

    const observedF2 = processCiObservation(repositories, observationFor(fingerprintF2, "FAILED"));
    expect(observedF2.job).toBeNull();
    const snapshotsAfterF2 = database.sqlite
      .query<{ authorization_fingerprint: string; status: string }, []>(
        "SELECT authorization_fingerprint, status FROM ci_snapshots ORDER BY rowid",
      )
      .all();
    expect(snapshotsAfterF2).toHaveLength(2);
    expect(snapshotsAfterF2[1]).toEqual({ authorization_fingerprint: fingerprintF2, status: "FAILED" });
    expect(
      database.sqlite
        .query(
          "SELECT state, completion_code, evidence_epoch, ci_fingerprint, ci_snapshot_id, retry_not_before FROM review_jobs WHERE id = ?",
        )
        .get(claimed.id),
    ).toEqual({
      state: "QUEUED",
      completion_code: "remote_not_started",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
      ci_snapshot_id: snapshotF1,
      retry_not_before: retryRow.retry_not_before,
    });

    const relaxed = await repositoryPolicyApi(repositories).update!(policyRepository.id, { requirePassedCi: false });
    expect(relaxed.reviewsRequeued).toBe(false);
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", claimed.id);
    const retry = repositories.claimNextReviewJob();
    if (!retry?.claimToken) throw new Error("expected no-start cooldown retry claim");
    expect(retry).toMatchObject({
      id: claimed.id,
      state: "RUNNING",
      environmentId: ready.id,
      evidenceEpoch: originalEpoch,
      ciFingerprint: fingerprintF1,
    });
    expect(retry.claimToken).not.toBe(claimed.claimToken);
    expect(
      database.sqlite
        .query(
          "SELECT state, completion_code, retry_not_before, evidence_epoch, ci_fingerprint, ci_snapshot_id FROM review_jobs WHERE id = ?",
        )
        .get(claimed.id),
    ).toEqual({
      state: "RUNNING",
      completion_code: null,
      retry_not_before: null,
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
      ci_snapshot_id: snapshotF1,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ?")
        .get(policyRepository.id),
    ).toEqual({ count: 1 });
    expect(database.sqlite.query("SELECT * FROM remote_prestart_admission_receipts").all()).toEqual(receiptBefore);
    const runs = database.sqlite
      .query<
        {
          attempt: number;
          state: string;
          phase: string;
          outcome_code: string | null;
          evidence_epoch: string | null;
          ci_fingerprint: string | null;
        },
        [string]
      >(
        "SELECT attempt, state, phase, outcome_code, evidence_epoch, ci_fingerprint FROM review_runs WHERE job_id = ? ORDER BY attempt",
      )
      .all(claimed.id);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      attempt: 1,
      state: "CANCELLED",
      outcome_code: "remote_not_started",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
    });
    expect(runs[1]).toMatchObject({
      attempt: 2,
      state: "RUNNING",
      phase: "controller",
      evidence_epoch: originalEpoch,
      ci_fingerprint: fingerprintF1,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ? AND ci_fingerprint = ?")
        .get(claimed.id, fingerprintF2),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

function seedQueue438RotationFixture() {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const headSha = "a".repeat(40);
  const baseSha = reviewIdentity.baseSha;
  const requestEpoch = "2026-12-19T17:50:00.000Z";
  const oldConfigId = preMarkerReviewConfigId;
  const oldPolicyDigest = "9".repeat(64);
  const description = createDescriptionObservationV1({ title: "Queue #438", body: "Rotation proof admission" });
  const descriptionIdentity = {
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  };
  const settings = {
    ...repositorySettings,
    id: "queue-438-repo",
    externalId: "acme/queue-438",
    enabled: true,
    requirePassedCi: true,
    githubHost: "github.com",
  };
  repositories.upsertRepository({
    ...repository,
    ...settings,
    reviewConfigId: oldConfigId,
    policyDigest: oldPolicyDigest,
  });
  const stored = repositories.getRepository(settings.id);
  if (!stored) throw new Error("expected queue #438 repository");
  const targetConfigId = policyReviewConfigId(stored, "github.com");
  const targetPolicyDigest = gjcReviewPolicyDigest();
  expect(targetConfigId).not.toBe(oldConfigId);
  repositories.upsertReviewRequest({
    repositoryId: settings.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestAuthority: "assignment",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  const oldJob = repositories.recordCiAndEnqueue(
    settings.id,
    7,
    headSha,
    "PASSED",
    undefined,
    { baseSha, reviewConfigId: oldConfigId, policyDigest: oldPolicyDigest, requestEpoch, ...descriptionIdentity },
    false,
    false,
    0,
    "1".repeat(64),
    { reviewConfigId: oldConfigId, policyDigest: oldPolicyDigest, ...ciProof.passed },
    "assignment",
  );
  if (!oldJob) throw new Error("expected old proof-bound queued job");
  const oldSnapshot = database.sqlite
    .query<{ id: string }, [string, number, string]>(
      "SELECT id FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? AND review_config_id = ? ORDER BY rowid DESC LIMIT 1",
    )
    .get(settings.id, 7, oldConfigId);
  if (!oldSnapshot) throw new Error("expected old CI snapshot");
  // Model the pre-migration 122 snapshot: the old queued job predates proof columns.
  database.sqlite
    .query(
      "UPDATE ci_snapshots SET ci_evaluator_version = NULL, rollup_state = NULL, ci_policy_result = NULL, ci_activity = NULL WHERE id = ?",
    )
    .run(oldSnapshot.id);
  return {
    database,
    repositories,
    repositoryId: settings.id,
    headSha,
    baseSha,
    requestEpoch,
    oldJob,
    oldSnapshotId: oldSnapshot.id,
    targetConfigId,
    targetPolicyDigest,
    description,
    descriptionIdentity,
  };
}

function recordQueue438Proof(
  fixture: ReturnType<typeof seedQueue438RotationFixture>,
  authorizationFingerprint = "2".repeat(64),
) {
  return fixture.repositories.recordCiObservationWithAuthority({
    repositoryId: fixture.repositoryId,
    pullRequestNumber: 7,
    headSha: fixture.headSha,
    status: "PASSED",
    requestAuthority: "assignment",
    identity: {
      baseSha: fixture.baseSha,
      reviewConfigId: fixture.targetConfigId,
      policyDigest: fixture.targetPolicyDigest,
      requestEpoch: fixture.requestEpoch,
      ciFingerprint: authorizationFingerprint,
      ...fixture.descriptionIdentity,
    },
    observationPolicy: {
      reviewConfigId: fixture.targetConfigId,
      policyDigest: fixture.targetPolicyDigest,
      ...ciProof.passed,
    },
    force: true,
    authorizationFingerprint,
    descriptionSnapshot: {
      repositoryId: fixture.repositoryId,
      pullRequestNumber: 7,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      ...fixture.descriptionIdentity,
      projection: fixture.description.projection,
    },
    ...ciProof.passed,
  });
}

test("#438: startup policy rotation auto-admits exactly one assignment review from new proof-bound PASSED CI", () => {
  const fixture = seedQueue438RotationFixture();
  const {
    database,
    repositories,
    repositoryId,
    headSha,
    baseSha,
    requestEpoch,
    oldJob,
    oldSnapshotId,
    targetConfigId,
    targetPolicyDigest,
  } = fixture;
  try {
    expect(
      database.sqlite
        .query("SELECT ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots WHERE id = ?")
        .get(oldSnapshotId),
    ).toEqual({ ci_evaluator_version: null, rollup_state: null, ci_policy_result: null });
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(oldJob.id)).toEqual({
      state: "QUEUED",
    });

    expect(repositories.reconcileRepositoryPolicyAtStartup(repositoryId, "github.com")).toBeTrue();
    expect(repositories.getRepository(repositoryId)).toMatchObject({
      reviewConfigId: targetConfigId,
      policyDigest: targetPolicyDigest,
    });
    const targetJobCount = () =>
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
        )
        .get(repositoryId, targetConfigId)!.count;
    const activeJobCount = () =>
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(repositoryId)!.count;
    expect(targetJobCount()).toBe(0);

    const first = recordQueue438Proof(fixture);
    if (!first.job) throw new Error("expected automatic replacement review job");
    expect(first.job).toMatchObject({
      state: "QUEUED",
      headSha,
      baseSha,
      reviewConfigId: targetConfigId,
      policyDigest: targetPolicyDigest,
      requestAuthority: "assignment",
      requestEpoch,
    });
    expect(targetJobCount()).toBe(1);
    expect(activeJobCount()).toBe(1);

    const repeated = recordQueue438Proof(fixture);
    expect(repeated.job?.id).toBe(first.job.id);
    expect(targetJobCount()).toBe(1);
    expect(activeJobCount()).toBe(1);
    const refreshed = recordQueue438Proof(fixture, "3".repeat(64));
    expect(refreshed.job?.id).toBe(first.job.id);
    expect(targetJobCount()).toBe(1);
    expect(activeJobCount()).toBe(1);
    expect(
      database.sqlite
        .query(
          "SELECT status, review_config_id, policy_digest, ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(repositoryId, 7),
    ).toEqual({
      status: "PASSED",
      review_config_id: targetConfigId,
      policy_digest: targetPolicyDigest,
      ci_evaluator_version: 1,
      rollup_state: "SUCCESS",
      ci_policy_result: "SATISFIED",
    });

    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({
      id: first.job.id,
      state: "RUNNING",
      requestAuthority: "assignment",
      requestEpoch,
      reviewConfigId: targetConfigId,
      policyDigest: targetPolicyDigest,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    if (!claimed) throw new Error("expected automatic review claim");
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: claimed.id,
    });
    const afterStop = recordQueue438Proof(fixture, "4".repeat(64));
    expect(afterStop.job).toBeNull();
    expect(activeJobCount()).toBe(0);
    expect(targetJobCount()).toBe(1);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("#438: an operator stop on the pre-rotation queued job blocks automatic proof admission", () => {
  const fixture = seedQueue438RotationFixture();
  const { database, repositories, repositoryId, oldJob, targetConfigId } = fixture;
  try {
    expect(repositories.cancelDashboardJob(oldJob.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: oldJob.id,
    });
    expect(repositories.reconcileRepositoryPolicyAtStartup(repositoryId, "github.com")).toBeTrue();
    const observed = recordQueue438Proof(fixture);
    expect(observed.job).toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
        )
        .get(repositoryId, targetConfigId),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(repositoryId),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("#438: a withdrawn assignment request blocks automatic proof admission after rotation", () => {
  const fixture = seedQueue438RotationFixture();
  const { database, repositories, repositoryId, headSha, targetConfigId } = fixture;
  try {
    expect(repositories.reconcileRepositoryPolicyAtStartup(repositoryId, "github.com")).toBeTrue();
    repositories.clearReviewRequest(repositoryId, 7, "review_request_removed", headSha, "assignment");
    expect(repositories.listOpenReviewRequests(repositoryId)).toEqual([]);
    const observed = recordQueue438Proof(fixture);
    expect(observed.job).toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
        )
        .get(repositoryId, targetConfigId),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(repositoryId),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("#438: manual operator retry of a rotated assignment job reuses the job id and replaces authority and requestedAt", () => {
  const fixture = seedQueue438RotationFixture();
  const {
    database,
    repositories,
    repositoryId,
    headSha,
    baseSha,
    requestEpoch,
    targetConfigId,
    targetPolicyDigest,
    descriptionIdentity,
  } = fixture;
  try {
    expect(repositories.reconcileRepositoryPolicyAtStartup(repositoryId, "github.com")).toBeTrue();
    const admitted = recordQueue438Proof(fixture);
    const assignment = admitted.job;
    if (!assignment) throw new Error("expected automatic replacement review job");
    expect(assignment).toMatchObject({
      state: "QUEUED",
      requestAuthority: "assignment",
      requestEpoch,
    });
    const jobRow = () =>
      database.sqlite
        .query<
          {
            id: string;
            state: string;
            requested_at: string;
            request_epoch: string | null;
            request_authority: string;
            evidence_epoch: string | null;
          },
          [string]
        >(
          "SELECT id, state, requested_at, request_epoch, request_authority, evidence_epoch FROM review_jobs WHERE id = ?",
        )
        .get(assignment.id);
    const before = jobRow();
    if (!before) throw new Error("expected queued assignment job row");
    expect(repositories.cancelDashboardJob(assignment.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: assignment.id,
    });
    const disposition = repositories.operatorRetryDisposition(assignment.id);
    if (disposition.outcome !== "retryable")
      throw new Error(`expected retryable assignment job: ${disposition.outcome}`);
    const manualEpoch = "2026-12-19T18:37:00.000Z";
    expect(
      repositories.retryOperatorReview(
        assignment.id,
        disposition.stopToken,
        headSha,
        () =>
          repositories.enqueueReviewForPassedHead(
            repositoryId,
            7,
            headSha,
            {
              baseSha,
              reviewConfigId: targetConfigId,
              policyDigest: targetPolicyDigest,
              requestEpoch: manualEpoch,
              ...descriptionIdentity,
            },
            undefined,
            true,
            0,
            "manual",
          ),
        undefined,
        undefined,
        { baseSha, reviewConfigId: targetConfigId, policyDigest: targetPolicyDigest },
      ),
    ).toBe("requeued");
    const after = jobRow();
    if (!after) throw new Error("expected requeued manual job row");
    expect(after).toMatchObject({
      id: assignment.id,
      state: "QUEUED",
      request_epoch: manualEpoch,
      request_authority: "manual",
    });
    expect(Date.parse(after.requested_at)).toBeGreaterThan(Date.parse(before.requested_at));
    expect(after.evidence_epoch).not.toBe(before.evidence_epoch);
    expect(
      database.sqlite
        .query<{ count: number }, [string, number, string, string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND review_config_id = ?",
        )
        .get(repositoryId, 7, headSha, baseSha, targetConfigId),
    ).toEqual({ count: 1 });
  } finally {
    database.close();
  }
});

for (const mode of ["delayed-drain", "one-open-command"] as const)
  test(`#458 a published COMPLETED local attempt does not leave a RUNNING reservation after ${mode} and restart`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "parang-published-local-"));
    const databasePath = join(directory, "state.sqlite");
    const database = new ParangDatabase(databasePath);
    let restartedDb: ParangDatabase | undefined;
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 2);
      repositories.upsertRepository({ ...repository, enabled: true, githubHost: "github.com", requirePassedCi: false });
      const headSha = "a".repeat(40);
      const baseSha = "b".repeat(40);
      const description = createDescriptionObservationV1({
        title: "Published local review",
        body: "Completed publication",
      });
      const jobIdentity = {
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      };
      const snapshot = {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: jobIdentity.observedDescriptionDigest,
        projectionDigest: jobIdentity.projectionDigest,
        projection: description.projection,
      };
      repositories.insertOrGetReviewDescriptionSnapshot(snapshot);
      if (!repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, jobIdentity))
        throw new Error("expected published local job");
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken || !claimed.evidenceEpoch) throw new Error("expected local publication claim");
      const token = claimed.claimToken;
      expect(repositories.reserveLocalExecution(claimed.id, token, "e".repeat(64))).toBeTrue();
      expect(repositories.openLocalResultHandoff(claimed.id, token)).toBeTrue();
      const commands = Array.from({ length: 33 }, () => repositories.beginLocalCommandCustody(claimed.id, token));
      for (const command of mode === "one-open-command" ? commands.slice(0, 32) : commands)
        database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
      expect(repositories.recordLocalResult(claimed.id, token)).toBeTrue();
      expect(repositories.closeLocalCommandCustody(claimed.id, token)).toBeTrue();
      const publication: PublicationIntentV2Identity = {
        baseSha,
        reviewConfigId: jobIdentity.reviewConfigId,
        policyDigest: jobIdentity.policyDigest,
        observedDescriptionDigest: jobIdentity.observedDescriptionDigest,
        projectionDigest: jobIdentity.projectionDigest,
        channel: "review",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        verdict: "APPROVED",
        evidenceEpoch: claimed.evidenceEpoch,
        ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
        ...(claimed.ciFingerprint === undefined ? {} : { ciFingerprint: claimed.ciFingerprint }),
        descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
      };
      const body = `Published local review\n${publicationMarkerV2(publication)}`;
      const action = repositories.materializePublicationIntentV2({
        ...publication,
        ...publisherIdentity,
        body,
        nativeAuthority: {
          jobId: claimed.id,
          jobClaimToken: token,
          sourceSnapshotDigest: "2".repeat(64),
          acceptedSynthesisDigest: "3".repeat(64),
          bodyDigest: publicationBodyDigestV2(body),
        },
      });
      const publicationClaim = repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
        jobId: claimed.id,
        jobEpoch: claimed.evidenceEpoch,
        jobClaimToken: token,
      });
      expect(publicationClaim).not.toBeNull();
      expect(
        repositories.fencePublicationV2({
          ...action,
          ...publisherIdentity,
          actionKey: publicationActionKeyV2(publication),
          bodyDigest: publicationBodyDigestV2(body),
          claimToken: publicationClaim!.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(
        repositories.confirmPublicationPostV2({
          ...action,
          publicationTarget: "formal_review",
          review: {
            reviewId: 9001,
            reviewHeadSha: headSha,
            reviewState: "APPROVED",
            submittedAt: new Date().toISOString(),
          },
        }),
      ).toBeTrue();
      expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(claimed.id)).toEqual(
        {
          state: "COMPLETED",
          completion_code: "completed_publication",
        },
      );
      expect(
        database.sqlite.query("SELECT state,outcome_kind,outcome_code FROM review_runs WHERE id=?").get(token),
      ).toEqual({
        state: "COMPLETED",
        outcome_kind: "completed_publication",
        outcome_code: "publication_confirmed",
      });
      repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, jobIdentity);
      const live = repositories.claimNextReviewJob();
      if (!live?.claimToken) throw new Error("expected live local claim");
      expect(repositories.reserveLocalExecution(live.id, live.claimToken, "f".repeat(64))).toBeTrue();
      expect(repositories.openLocalResultHandoff(live.id, live.claimToken)).toBeTrue();
      repositories.beginLocalCommandCustody(live.id, live.claimToken);
      restartedDb = new ParangDatabase(databasePath);
      const restarted = new Repositories(restartedDb);
      const previousClaims = restarted.capturePreviousLocalClaims();
      expect(previousClaims.has(token)).toBeTrue();
      expect(previousClaims.has(live.claimToken)).toBeTrue();
      restarted.recoverLocalPublicationRequeues(previousClaims);
      const states = new Map(
        restartedDb.sqlite
          .query<{ claim_token: string; state: string }, []>(
            "SELECT claim_token,state FROM compute_environment_reservations",
          )
          .all()
          .map((row) => [row.claim_token, row.state] as const),
      );
      expect(states.get(token)).toBe(mode === "delayed-drain" ? "RELEASED" : "UNRESOLVED");
      expect(states.get(live.claimToken)).toBe("RUNNING");
      expect(restarted.computeEnvironments.get("local")).toMatchObject(
        mode === "delayed-drain"
          ? { running: 1, reserved: 0, unresolved: 0, availableLanes: 1 }
          : { running: 1, reserved: 0, unresolved: 1, availableLanes: 0 },
      );
      expect(restartedDb.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(claimed.id)).toEqual({
        state: "COMPLETED",
      });
      expect(restartedDb.sqlite.query("SELECT state FROM action_reservations WHERE id=?").get(action.actionId)).toEqual(
        { state: "CONFIRMED" },
      );
      expect(
        restartedDb.sqlite.query("SELECT state FROM review_publication_intents WHERE id=?").get(action.intentId),
      ).toEqual({ state: "CONFIRMED" });
    } finally {
      restartedDb?.close();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

function seedQueue438A5ToA6Fixture() {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const headSha = "a".repeat(40);
  const baseSha = reviewIdentity.baseSha;
  const requestEpoch = "2026-12-19T17:50:00.000Z";
  const description = createDescriptionObservationV1({
    title: "Queue #438 A5 to A6",
    body: "Rotation proof admission",
  });
  const descriptionIdentity = {
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  };
  const settings = {
    ...repositorySettings,
    id: "queue-438-a5-a6-repo",
    externalId: "acme/queue-438-a5-a6",
    enabled: true,
    requirePassedCi: true,
    githubHost: "github.com",
  };
  const a5ConfigId = policyReviewConfigId({ ...repository, ...settings }, "github.com");
  const a5PolicyDigest = gjcReviewPolicyDigest();
  const a6PolicyDigest = sha256Hex(
    canonicalizeJson({
      axes: ["A1", "A2", "A3", "A4", "A5", "A6"],
      from: a5PolicyDigest,
      reviewPolicy: "A5->A6",
    }),
  );
  const a6ConfigId = sha256Hex(
    canonicalizeJson({
      from: a5ConfigId,
      githubHost: "github.com",
      policyDigest: a6PolicyDigest,
      reviewConfig: "A5->A6",
    }),
  );
  expect(a6ConfigId).not.toBe(a5ConfigId);
  expect(a6PolicyDigest).not.toBe(a5PolicyDigest);
  repositories.upsertRepository({
    ...repository,
    ...settings,
    reviewConfigId: a5ConfigId,
    policyDigest: a5PolicyDigest,
  });
  const stored = repositories.getRepository(settings.id);
  if (!stored) throw new Error("expected queue #438 A5 to A6 repository");
  expect(stored.reviewConfigId).toBe(a5ConfigId);
  repositories.upsertReviewRequest({
    repositoryId: settings.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestAuthority: "assignment",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  const oldJob = repositories.recordCiAndEnqueue(
    settings.id,
    7,
    headSha,
    "PASSED",
    undefined,
    {
      baseSha,
      reviewConfigId: a5ConfigId,
      policyDigest: a5PolicyDigest,
      requestEpoch,
      ...descriptionIdentity,
    },
    false,
    false,
    0,
    "1".repeat(64),
    { reviewConfigId: a5ConfigId, policyDigest: a5PolicyDigest, ...ciProof.passed },
    "assignment",
  );
  if (!oldJob) throw new Error("expected A5 proof-bound queued job");
  return {
    database,
    repositories,
    repositoryId: settings.id,
    headSha,
    baseSha,
    requestEpoch,
    oldJob,
    a5ConfigId,
    a5PolicyDigest,
    a6ConfigId,
    a6PolicyDigest,
    description,
    descriptionIdentity,
  };
}

function recordQueue438A6Proof(
  fixture: ReturnType<typeof seedQueue438A5ToA6Fixture>,
  authorizationFingerprint = "2".repeat(64),
) {
  return fixture.repositories.recordCiObservationWithAuthority({
    repositoryId: fixture.repositoryId,
    pullRequestNumber: 7,
    headSha: fixture.headSha,
    status: "PASSED",
    requestAuthority: "assignment",
    identity: {
      baseSha: fixture.baseSha,
      reviewConfigId: fixture.a6ConfigId,
      policyDigest: fixture.a6PolicyDigest,
      requestEpoch: fixture.requestEpoch,
      ciFingerprint: authorizationFingerprint,
      ...fixture.descriptionIdentity,
    },
    observationPolicy: {
      reviewConfigId: fixture.a6ConfigId,
      policyDigest: fixture.a6PolicyDigest,
      ...ciProof.passed,
    },
    force: true,
    authorizationFingerprint,
    descriptionSnapshot: {
      repositoryId: fixture.repositoryId,
      pullRequestNumber: 7,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      ...fixture.descriptionIdentity,
      projection: fixture.description.projection,
    },
    ...ciProof.passed,
  });
}

test("#438: A5->A6 policy rotation rejects A5-only claim and admits one A6 proof review", () => {
  const fixture = seedQueue438A5ToA6Fixture();
  const { database, repositories, repositoryId, headSha, baseSha, requestEpoch, a6ConfigId, a6PolicyDigest } = fixture;
  try {
    expect(
      database.sqlite
        .query(
          "SELECT ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(repositoryId),
    ).toEqual({ ci_evaluator_version: 1, rollup_state: "SUCCESS", ci_policy_result: "SATISFIED" });
    expect(repositories.reconcileRepositoryPolicy(repositoryId, a6ConfigId, a6PolicyDigest)).toBeTrue();
    expect(repositories.getRepository(repositoryId)).toMatchObject({
      reviewConfigId: a6ConfigId,
      policyDigest: a6PolicyDigest,
    });
    const targetJobs = () =>
      database.sqlite
        .query<{ id: string; state: string }, [string, string]>(
          "SELECT id, state FROM review_jobs WHERE repository_id = ? AND review_config_id = ? ORDER BY rowid",
        )
        .all(repositoryId, a6ConfigId);
    const activeJobCount = () =>
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(repositoryId)!.count;
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING') AND review_config_id <> ?",
        )
        .get(repositoryId, a6ConfigId),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();

    const first = recordQueue438A6Proof(fixture);
    if (!first.job) throw new Error("expected A6 proof admission");
    expect(first.job).toMatchObject({
      state: "QUEUED",
      headSha,
      baseSha,
      reviewConfigId: a6ConfigId,
      policyDigest: a6PolicyDigest,
      requestAuthority: "assignment",
      requestEpoch,
    });
    expect(targetJobs()).toHaveLength(1);
    expect(activeJobCount()).toBe(1);

    const repeated = recordQueue438A6Proof(fixture);
    expect(repeated.job?.id).toBe(first.job.id);
    const refreshed = recordQueue438A6Proof(fixture, "3".repeat(64));
    expect(refreshed.job?.id).toBe(first.job.id);
    expect(targetJobs()).toHaveLength(1);
    expect(activeJobCount()).toBe(1);
    expect(
      database.sqlite
        .query(
          "SELECT status, review_config_id, policy_digest, ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = 7 ORDER BY rowid DESC LIMIT 1",
        )
        .get(repositoryId),
    ).toEqual({
      status: "PASSED",
      review_config_id: a6ConfigId,
      policy_digest: a6PolicyDigest,
      ci_evaluator_version: 1,
      rollup_state: "SUCCESS",
      ci_policy_result: "SATISFIED",
    });

    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({
      id: first.job.id,
      state: "RUNNING",
      requestAuthority: "assignment",
      requestEpoch,
      reviewConfigId: a6ConfigId,
      policyDigest: a6PolicyDigest,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ?")
        .get(first.job.id),
    ).toEqual({ count: 1 });
  } finally {
    database.close();
  }
});

test("#438: operator stop survives A5->A6 rotation and blocks repeated A6 proof observations", () => {
  const fixture = seedQueue438A5ToA6Fixture();
  const { database, repositories, repositoryId, oldJob, a6ConfigId, a6PolicyDigest } = fixture;
  try {
    expect(repositories.cancelDashboardJob(oldJob.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: oldJob.id,
    });
    expect(repositories.reconcileRepositoryPolicy(repositoryId, a6ConfigId, a6PolicyDigest)).toBeTrue();
    expect(repositories.claimNextReviewJob()).toBeNull();
    const first = recordQueue438A6Proof(fixture);
    expect(first.job).toBeNull();
    const second = recordQueue438A6Proof(fixture, "3".repeat(64));
    expect(second.job).toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
        )
        .get(repositoryId, a6ConfigId),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(repositoryId),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE repository_id = ? AND event_type = 'review.operator_stopped'",
        )
        .get(repositoryId),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE repository_id = ? AND event_type = 'review.operator_stop_released'",
        )
        .get(repositoryId),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("#438: A5->A6 operator stop blocks duplicate A6 admissions from new CI observations", () => {
  const fixture = seedQueue438A5ToA6Fixture();
  const { database, repositories, repositoryId, a6ConfigId, a6PolicyDigest } = fixture;
  try {
    expect(repositories.reconcileRepositoryPolicy(repositoryId, a6ConfigId, a6PolicyDigest)).toBeTrue();
    const admitted = recordQueue438A6Proof(fixture);
    if (!admitted.job) throw new Error("expected A6 proof admission");
    expect(repositories.cancelDashboardJob(admitted.job.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: admitted.job.id,
    });
    const next = recordQueue438A6Proof(fixture, "4".repeat(64));
    expect(next.job).toBeNull();
    const again = recordQueue438A6Proof(fixture, "5".repeat(64));
    expect(again.job).toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
        )
        .get(repositoryId, a6ConfigId),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(repositoryId),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
