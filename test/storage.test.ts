import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { DeliverySecurityError, Repositories } from "../src/storage/repositories.js";
import { RepositoryIdentityConflictError } from "../src/storage/repository-lifecycle.js";
import {
  descriptionIdentityIsCurrent,
  type LaneArtifactV2,
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationDescriptionIdentityIsCurrent,
  publicationIdentityDigestV2,
  publicationMarkerV2,
  ReviewIngressPayloadConflictError,
  type ReviewTreeExecutableLaunchMaterialV2,
} from "../src/storage/repository-types.js";
import { migrations, SCHEMA_VERSION } from "../src/storage/schema.js";
import { dispatchNativeTreeRepairs } from "../src/workers/reconciler.js";

const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
};
const reviewIdentity = {
  baseSha: "b".repeat(40),
  reviewConfigId: "c".repeat(64),
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
};
const legacyReviewIdentity = { baseSha: reviewIdentity.baseSha, reviewConfigId: reviewIdentity.reviewConfigId };
const LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE = "lane_context_undefined_field_v1";

const publisherIdentity = { publisherUserId: "12345678901234567890", publisherHost: "github.com" };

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

test.each(["github", "slack", "discord"])("%s ingress retains immutable delivery payload identity", (source) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    let admissions = 0;
    let reopenChecks = 0;
    const admit = () => ++admissions;
    const reopen = () => {
      reopenChecks++;
      return true;
    };
    expect(repositories.admitReviewIngress(source, "event-1", "payload-1", admit, reopen)).toBe(1);
    const receipt = database.sqlite.query("SELECT * FROM review_ingress").get();
    expect(repositories.admitReviewIngress(source, "event-1", "payload-1", admit, reopen)).toBeUndefined();
    expect(() => repositories.admitReviewIngress(source, "event-1", "payload-2", admit, reopen)).toThrow(
      ReviewIngressPayloadConflictError,
    );
    expect(admissions).toBe(1);
    expect(reopenChecks).toBe(0);
    expect(database.sqlite.query("SELECT * FROM review_ingress").all()).toEqual([receipt]);
  } finally {
    database.close();
  }
});

test("manual receipt replacement requires eligibility and rolls back when readmission refuses", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    let admissions = 0;
    expect(repositories.admitReviewIngress("manual", "target-head", "payload-1", () => ++admissions)).toBe(1);
    const receipt = database.sqlite.query<{ id: string }, []>("SELECT * FROM review_ingress").get();
    for (const eligible of [undefined, () => false]) {
      expect(() =>
        repositories.admitReviewIngress("manual", "target-head", "payload-2", () => ++admissions, eligible),
      ).toThrow(ReviewIngressPayloadConflictError);
      expect(
        repositories.admitReviewIngress("manual", "target-head", "payload-1", () => ++admissions, eligible),
      ).toBeUndefined();
      expect(admissions).toBe(1);
      expect(database.sqlite.query("SELECT * FROM review_ingress").all()).toEqual([receipt]);
    }
    const refusal = new Error("admission refused");
    expect(() =>
      repositories.admitReviewIngress(
        "manual",
        "target-head",
        "payload-2",
        () => true,
        () => {
          throw refusal;
        },
      ),
    ).toThrow(refusal);
    expect(() =>
      repositories.admitReviewIngress(
        "manual",
        "target-head",
        "payload-2",
        () => {
          throw refusal;
        },
        () => true,
      ),
    ).toThrow(refusal);
    expect(database.sqlite.query("SELECT * FROM review_ingress").all()).toEqual([receipt]);
    expect(
      repositories.admitReviewIngress(
        "manual",
        "target-head",
        "payload-2",
        () => ++admissions,
        () => true,
      ),
    ).toBe(2);
    expect(database.sqlite.query("SELECT payload_hash FROM review_ingress").get()).toEqual({
      payload_hash: "payload-2",
    });
    expect(database.sqlite.query("SELECT id FROM review_ingress").get()).toEqual({ id: receipt?.id });
  } finally {
    database.close();
  }
});

test("manual replacement holds the writer lock and rechecks competing eligibility after commit", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-manual-ingress-contention-"));
  const path = join(root, "shared.sqlite");
  const database = new ParangDatabase(path);
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, enabled: true, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "a".repeat(40);
    repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED", undefined, false, undefined, reviewIdentity);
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
         import { ReviewIngressPayloadConflictError } from ${JSON.stringify(new URL("../src/storage/repository-types.ts", import.meta.url).href)};
         const database = new ParangDatabase(process.env.PARANG_TEST_DATABASE_PATH);
         database.sqlite.exec("PRAGMA busy_timeout = 0");
         const repositories = new Repositories(database);
         const receipt = database.sqlite.query("SELECT payload_hash FROM review_ingress").get().payload_hash;
         const eligible = () => repositories.manualReviewCanRetry("repo-1", 7, "a".repeat(40));
         const preflight = eligible();
         let admissions = 0;
         let checks = 0;
         let outcome;
         try {
           const result = repositories.admitReviewIngress("manual", "target-head", "competitor", () => ++admissions, () => {
             checks++;
             return eligible();
           });
           outcome = result === undefined ? "duplicate" : "accepted";
         } catch (error) {
           if (error instanceof ReviewIngressPayloadConflictError) outcome = "conflict";
           else if (/^SQLITE_(BUSY|LOCKED)/.test(error.code ?? "") || /database is (locked|busy)/i.test(error.message)) outcome = "busy";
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
    const retried = repositories.admitReviewIngress(
      "manual",
      "target-head",
      "winner",
      () => {
        // The competing process sees the old terminal snapshot, but cannot enter
        // the eligibility callback or replace the receipt while this transaction owns it.
        expect(database.sqlite.inTransaction).toBeTrue();
        expect(compete()).toEqual({ receipt: "original", preflight: true, checks: 0, admissions: 0, outcome: "busy" });
        return queue("2026-08-02T00:00:00.000Z");
      },
      () => repositories.manualReviewCanRetry(repository.id, 7, headSha),
    );
    expect(retried).toMatchObject({ id: old.id, state: "QUEUED" });
    const receipts = database.sqlite.query("SELECT * FROM review_ingress").all();
    const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
    expect(compete()).toEqual({ receipt: "winner", preflight: false, checks: 1, admissions: 0, outcome: "conflict" });
    expect(database.sqlite.query("SELECT * FROM review_ingress").all()).toEqual(receipts);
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

function executableMaterial(
  tree: { id: string; authorityDigest: string; snapshotDigest: string },
  launchId: string,
  engineDigest: string,
  masterSessionId: string,
  source: "initial_launch" | "repair_resume" = "initial_launch",
): ReviewTreeExecutableLaunchMaterialV2 {
  const statePath = "/state/master";
  return {
    schemaVersion: 3,
    registrationSource: source,
    treeId: tree.id,
    launchId,
    authorityDigest: tree.authorityDigest,
    snapshotDigest: tree.snapshotDigest,
    engineDigest,
    owner: { jobId: "owner", claimToken: "claim", claimEpoch: "epoch", evidenceEpoch: "evidence" },
    request: {
      requestEpoch: null,
      ciFingerprint: null,
      observedDescriptionDigest: "b".repeat(64),
      projectionDigest: "c".repeat(64),
    },
    checkout: {
      schemaVersion: 1,
      workspaceRoot: "/workspace",
      checkoutName: "checkout",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      mergeBase: "c".repeat(40),
      snapshotDigest: tree.snapshotDigest,
    },
    presetId: "preset",
    protocolVersion: "review-tree-protocol-v2",
    protocolDigest: "d".repeat(64),
    semanticSchemaVersion: "review-semantics-v1",
    semanticSchemaDigest: "e".repeat(64),
    toolSchemaVersion: "worker-tools-v1",
    toolSchemaDigest: "f".repeat(64),
    engineVersion: "engine-v1",
    workerBundle: { rootPath: "/bundle", digest: "9".repeat(64) },
    stateCustody: { mode: "preserved_session", version: 1, statePath, masterSessionId },
  };
}

test("native-tree launch custody is exact-owner bound, immutable, and reconciles one terminal exit", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      id: "native-custody-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(
      configured.id,
      31,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    if (!queued) throw new Error("native custody job was not queued");
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.evidenceEpoch) throw new Error("native custody job was not claimed");
    const engineDigest = repositories.insertOrGetReviewEngineBindingComponentsV1({
      lanePromptDigest: "1".repeat(64),
      masterSystemPromptDigest: "2".repeat(64),
      masterTaskPromptDigest: "3".repeat(64),
      masterAdjudicationPromptDigest: "4".repeat(64),
      workerToolSchemaDigest: "5".repeat(64),
      brokerFrameSchemaDigest: "6".repeat(64),
      hostPolicyBundleDigest: "7".repeat(64),
    });
    const tree = repositories.admitReviewAgentTreeV2({
      repositoryId: configured.id,
      pullRequestNumber: 31,
      headSha: "a".repeat(40),
      baseSha: reviewIdentity.baseSha,
      presetId: "preset",
      reviewConfigId: reviewIdentity.reviewConfigId,
      engineDigest,
      snapshotDigest: "8".repeat(64),
    });
    const bound = repositories.bindReviewAgentTreeMasterV2({
      treeId: tree.id,
      masterSessionId: "master",
      statePath: "/state/master",
      leaseToken: tree.leaseToken!,
      leaseEpoch: tree.leaseEpoch,
    });
    const material = {
      ...executableMaterial(tree, "launch-1", engineDigest, "master"),
      owner: {
        jobId: job.id,
        claimToken: job.claimToken,
        claimEpoch: job.evidenceEpoch,
        evidenceEpoch: job.evidenceEpoch,
      },
    };
    const snapshotBytes = new TextEncoder().encode(
      canonicalizeJson({ schemaVersion: 1, treeId: tree.id, facts: "canonical" }),
    );
    const registration = {
      treeId: tree.id,
      launchId: "launch-1",
      snapshotDigest: tree.snapshotDigest,
      materialDigest: sha256Hex(canonicalizeJson(material)),
      material,
      snapshotBytes,
      masterSessionId: "master",
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
      ownerJobId: job.id,
      ownerClaimToken: job.claimToken,
      ownerClaimEpoch: job.evidenceEpoch,
      evidenceEpoch: job.evidenceEpoch,
    };
    expect(repositories.registerReviewTreeLaunchMaterialV1(registration).material).toEqual(material);
    const stateDigest = "a".repeat(64);
    const receiptDigest = sha256Hex(
      canonicalizeJson({
        schemaVersion: 1,
        treeId: tree.id,
        launchId: "launch-1",
        statePath: material.stateCustody.statePath,
        masterSessionId: "master",
        custodyVersion: material.stateCustody.version,
        stateDigest,
      }),
    );
    expect(
      repositories.recordReviewTreeStateCustodyReceiptV1({
        treeId: tree.id,
        launchId: "launch-1",
        statePath: material.stateCustody.statePath,
        masterSessionId: "master",
        custodyVersion: material.stateCustody.version,
        stateDigest,
        receiptDigest,
      }),
    ).toMatchObject({ treeId: tree.id, launchId: "launch-1" });
    const launch = repositories.readReviewTreeLaunchMaterialV1(tree.id);
    expect(launch).toMatchObject({ launchId: "launch-1", materialDigest: registration.materialDigest, material });
    expect(repositories.readReviewTreeOwnerContinuationAuthorityV1(tree.id)).toMatchObject({
      treeId: tree.id,
      jobId: job.id,
      claimToken: job.claimToken,
    });
    expect(repositories.readReviewTreeSnapshotBytesV1(launch!.snapshotContentDigest!)).toMatchObject({
      digest: launch!.snapshotContentDigest,
      bytes: snapshotBytes,
    });
    expect(() =>
      repositories.registerReviewTreeLaunchMaterialV1({
        ...registration,
        material: { ...material, launchId: "forged" },
        materialDigest: sha256Hex(canonicalizeJson({ ...material, launchId: "forged" })),
      }),
    ).toThrow();
    expect(() =>
      repositories.registerReviewTreeLaunchMaterialV1({
        ...registration,
        launchId: "invalid-material",
        material: {
          ...material,
          launchId: "invalid-material",
          workerBundle: { ...material.workerBundle, digest: "not-a-digest" },
        },
        materialDigest: sha256Hex(
          canonicalizeJson({
            ...material,
            launchId: "invalid-material",
            workerBundle: { ...material.workerBundle, digest: "not-a-digest" },
          }),
        ),
      }),
    ).toThrow(/worker bundle digest/);
    const exit = {
      treeId: tree.id,
      launchId: "launch-1",
      masterSessionId: "master",
      ownerJobId: job.id,
      ownerClaimToken: job.claimToken,
      ownerClaimEpoch: job.evidenceEpoch,
      evidenceEpoch: job.evidenceEpoch,
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
      outcome: "failed" as const,
      exitCode: 0,
      detailDigest: sha256Hex(canonicalizeJson({ reason: "missing durable completion" })),
      idempotencyKey: "exit-1",
    };
    expect(repositories.reconcileReviewTreeWorkerExitV2(exit)).toMatchObject({
      kind: "continuation_assigned",
      treeId: tree.id,
      launchId: "launch-1",
    });
    expect(repositories.reconcileReviewTreeWorkerExitV2(exit)).toMatchObject({
      kind: "continuation_assigned",
      treeId: tree.id,
      launchId: "launch-1",
    });
    expect(repositories.reconcileReviewTreeWorkerExitV2({ ...exit, ownerClaimToken: "forged" })).toMatchObject({
      kind: "stale_exit",
    });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_tree_worker_exit_receipts_v1 WHERE tree_id = ?",
        )
        .get(tree.id),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite
        .query<{ state: string; resume_launch_id: string | null }, [string]>(
          "SELECT state, resume_launch_id FROM review_tree_repair_work_v2 WHERE tree_id = ?",
        )
        .get(tree.id),
    ).toMatchObject({ state: "PENDING" });
  } finally {
    database.close();
  }
});

test("native-tree repair reclaims lease loss during immutable preflight and terminalizes authenticated material failure", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      id: "native-repair-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(
      configured.id,
      32,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    const job = repositories.claimNextReviewJob();
    if (!queued || !job?.claimToken || !job.evidenceEpoch) throw new Error("native repair job was not claimed");
    const engineDigest = repositories.insertOrGetReviewEngineBindingComponentsV1({
      lanePromptDigest: "1".repeat(64),
      masterSystemPromptDigest: "2".repeat(64),
      masterTaskPromptDigest: "3".repeat(64),
      masterAdjudicationPromptDigest: "4".repeat(64),
      workerToolSchemaDigest: "5".repeat(64),
      brokerFrameSchemaDigest: "6".repeat(64),
      hostPolicyBundleDigest: "7".repeat(64),
    });
    const tree = repositories.admitReviewAgentTreeV2({
      repositoryId: configured.id,
      pullRequestNumber: 32,
      headSha: "a".repeat(40),
      baseSha: reviewIdentity.baseSha,
      presetId: "preset",
      reviewConfigId: reviewIdentity.reviewConfigId,
      engineDigest,
      snapshotDigest: "8".repeat(64),
    });
    const bound = repositories.bindReviewAgentTreeMasterV2({
      treeId: tree.id,
      masterSessionId: "master",
      statePath: "/state/master",
      leaseToken: tree.leaseToken!,
      leaseEpoch: tree.leaseEpoch,
    });
    const material = {
      ...executableMaterial(tree, "launch-1", engineDigest, "master"),
      owner: {
        jobId: job.id,
        claimToken: job.claimToken,
        claimEpoch: job.evidenceEpoch,
        evidenceEpoch: job.evidenceEpoch,
      },
    };
    const registered = repositories.registerReviewTreeLaunchMaterialV1({
      treeId: tree.id,
      launchId: "launch-1",
      snapshotDigest: tree.snapshotDigest,
      materialDigest: sha256Hex(canonicalizeJson(material)),
      material,
      masterSessionId: "master",
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
      ownerJobId: job.id,
      ownerClaimToken: job.claimToken,
      ownerClaimEpoch: job.evidenceEpoch,
      evidenceEpoch: job.evidenceEpoch,
    });
    const stateDigest = "a".repeat(64);
    const receiptDigest = sha256Hex(
      canonicalizeJson({
        schemaVersion: 1,
        treeId: tree.id,
        launchId: "launch-1",
        statePath: material.stateCustody.statePath,
        masterSessionId: "master",
        custodyVersion: material.stateCustody.version,
        stateDigest,
      }),
    );
    repositories.recordReviewTreeStateCustodyReceiptV1({
      treeId: tree.id,
      launchId: "launch-1",
      statePath: material.stateCustody.statePath,
      masterSessionId: "master",
      custodyVersion: material.stateCustody.version,
      stateDigest,
      receiptDigest,
    });
    repositories.allocateReviewTreeAttemptBatchV2({
      treeId: tree.id,
      snapshotDigest: tree.snapshotDigest,
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
    });
    database.sqlite
      .query(
        "UPDATE review_lane_attempts_v2 SET state = 'TERMINAL', terminal_status = 'COMPLETE', child_session_id = 'lost-A1', task_id = 'lost-A1', lease_expires_at = NULL WHERE tree_id = ? AND lane = 'A1'",
      )
      .run(tree.id);
    const exit = {
      treeId: tree.id,
      launchId: "launch-1",
      masterSessionId: "master",
      ownerJobId: job.id,
      ownerClaimToken: job.claimToken,
      ownerClaimEpoch: job.evidenceEpoch,
      evidenceEpoch: job.evidenceEpoch,
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
      outcome: "failed" as const,
      exitCode: 0,
      detailDigest: sha256Hex(canonicalizeJson({ reason: "lost" })),
      idempotencyKey: "exit-1",
    };
    expect(repositories.reconcileReviewTreeWorkerExitV2(exit)).toMatchObject({ kind: "continuation_assigned" });
    let repair = repositories.claimReviewTreeRepairWorkV2({
      treeId: tree.id,
      launchId: "launch-1",
      workerId: "repair-worker",
    });
    expect(repair).toMatchObject({ state: "CLAIMED", treeId: tree.id, launchId: "launch-1" });
    expect(
      repositories.claimReviewTreeRepairWorkV2({ treeId: tree.id, launchId: "launch-1", workerId: "other-worker" }),
    ).toBeUndefined();
    const outcomes: string[] = [];
    await dispatchNativeTreeRepairs({
      repositories,
      workerId: "repair-worker",
      preflight: async () => {
        database.sqlite
          .query("UPDATE review_tree_repair_work_v2 SET lease_expires_at = '1970-01-01T00:00:00.000Z' WHERE id = ?")
          .run(repair!.id);
        return { kind: "ready" };
      },
      bind: async () => {
        throw new Error("expired preflight claim must not bind");
      },
      launch: async () => {},
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    expect(outcomes).toEqual(["claim_lost"]);
    expect(repositories.readReviewAgentTreeV2(tree.id)).toMatchObject({ state: "RUNNING" });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_tree_repair_work_v2 WHERE id = ?")
        .get(repair!.id),
    ).toEqual({ state: "CLAIMED" });
    repair = repositories.claimReviewTreeRepairWorkV2({
      treeId: tree.id,
      launchId: "launch-1",
      workerId: "repair-worker",
    });
    expect(repair).toMatchObject({ state: "CLAIMED", treeId: tree.id, launchId: "launch-1" });
    expect(() =>
      repositories.bindReviewTreeRepairLaunchV2({
        repairWorkId: repair!.id,
        claimToken: repair!.claimToken,
        masterSessionId: "rotated-master",
        leaseToken: "forged-lease",
        leaseEpoch: bound.leaseEpoch + 1,
      }),
    ).toThrow(/cannot replace authenticated SDK session/);
    const rebound = repositories.bindReviewTreeRepairLaunchV2({
      repairWorkId: repair!.id,
      claimToken: repair!.claimToken,
      masterSessionId: "master",
      leaseToken: "repair-lease",
      leaseEpoch: bound.leaseEpoch + 1,
    });
    expect(rebound).toMatchObject({
      state: "BOUND",
      resumeLaunchId: repair!.resumeLaunchId,
      leaseEpoch: bound.leaseEpoch + 1,
    });
    const artifactMissingSuccessor = database.sqlite
      .query<{ id: string; descriptor_digest: string; launch_nonce: string }, [string, number]>(
        "SELECT id, descriptor_digest, launch_nonce FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane = 'A1' AND lease_epoch = ?",
      )
      .get(tree.id, rebound.leaseEpoch);
    if (artifactMissingSuccessor === null) throw new Error("artifact-missing successor was not allocated");
    const artifactMissingBind = {
      treeId: tree.id,
      attemptId: artifactMissingSuccessor.id,
      descriptorDigest: artifactMissingSuccessor.descriptor_digest,
      launchNonce: artifactMissingSuccessor.launch_nonce,
      childSessionId: "sdk:repair-A1",
      taskId: "repair-A1",
      leaseToken: "repair-lease",
      leaseEpoch: rebound.leaseEpoch,
    };
    expect(repositories.bindReviewTreeAttemptV2(artifactMissingBind)).toMatchObject({ lane: "A1", state: "BOUND" });
    expect(repositories.bindReviewTreeAttemptV2(artifactMissingBind)).toMatchObject({ lane: "A1", state: "BOUND" });
    expect(repositories.readReviewAgentTreeV2(tree.id)).toMatchObject({
      masterSessionId: "master",
      leaseToken: "repair-lease",
      leaseEpoch: bound.leaseEpoch + 1,
    });
    const resumeMaterial = {
      ...material,
      registrationSource: "repair_resume" as const,
      launchId: rebound.resumeLaunchId,
    };
    repositories.registerReviewTreeLaunchMaterialV1({
      treeId: tree.id,
      launchId: rebound.resumeLaunchId,
      snapshotDigest: tree.snapshotDigest,
      materialDigest: sha256Hex(canonicalizeJson(resumeMaterial)),
      material: resumeMaterial,
      masterSessionId: "master",
      leaseToken: "repair-lease",
      leaseEpoch: rebound.leaseEpoch,
      ownerJobId: job.id,
      ownerClaimToken: job.claimToken,
      ownerClaimEpoch: job.evidenceEpoch,
      evidenceEpoch: job.evidenceEpoch,
    });
    database.sqlite
      .query(
        "UPDATE review_tree_repair_work_v2 SET state = 'PENDING', claim_token = NULL, worker_id = NULL, lease_expires_at = NULL, master_session_id = NULL, lease_token = NULL, lease_epoch = NULL WHERE id = ?",
      )
      .run(rebound.id);
    expect(
      repositories.reconcileReviewTreeWorkerExitV2({
        ...exit,
        launchId: rebound.resumeLaunchId,
        masterSessionId: "master",
        leaseToken: "repair-lease",
        leaseEpoch: rebound.leaseEpoch,
        outcome: "publication_fenced",
        idempotencyKey: "replayed-repair-terminal-exit",
      }),
    ).toMatchObject({ kind: "publication_fenced" });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_tree_repair_work_v2 WHERE id = ?")
        .get(rebound.id),
    ).toEqual({ state: "TERMINAL" });
    database.sqlite
      .query(
        "UPDATE review_tree_repair_work_v2 SET state = 'BOUND', claim_token = ?, worker_id = 'repair-worker', lease_expires_at = '2999-01-01T00:00:00.000Z', master_session_id = 'master', lease_token = 'repair-lease', lease_epoch = ? WHERE id = ?",
      )
      .run(repair!.claimToken, rebound.leaseEpoch, rebound.id);
    database.sqlite
      .query("UPDATE review_tree_repair_work_v2 SET lease_expires_at = '1970-01-01T00:00:00.000Z' WHERE id = ?")
      .run(rebound.id);
    database.sqlite
      .query("UPDATE review_agent_trees_v2 SET lease_expires_at = '1970-01-01T00:00:00.000Z' WHERE id = ?")
      .run(tree.id);
    const reclaimed = repositories.claimReviewTreeRepairWorkV2({
      treeId: tree.id,
      launchId: "launch-1",
      workerId: "after-crash",
    });
    expect(reclaimed).toMatchObject({ id: rebound.id, state: "CLAIMED" });
    expect(reclaimed!.resumeLaunchId).not.toBe(rebound.resumeLaunchId);
    expect(
      database.sqlite
        .query<{ repair_work_id: string }, [string, string]>(
          "SELECT repair_work_id FROM review_tree_superseded_launches_v1 WHERE tree_id = ? AND launch_id = ?",
        )
        .get(tree.id, rebound.resumeLaunchId),
    ).toEqual({ repair_work_id: rebound.id });
    expect(
      repositories.claimReviewTreeRepairWorkV2({
        treeId: tree.id,
        launchId: rebound.resumeLaunchId,
        workerId: "buffered-stale-candidate",
      }),
    ).toBeUndefined();
    expect(
      repositories.reconcileReviewTreeWorkerExitV2({
        ...exit,
        launchId: rebound.resumeLaunchId,
        masterSessionId: "master",
        leaseToken: "repair-lease",
        leaseEpoch: rebound.leaseEpoch,
        idempotencyKey: "stale-resume-exit",
      }),
    ).toMatchObject({ kind: "stale_exit" });
    expect(repositories.readReviewAgentTreeV2(tree.id)?.leaseToken).toBeUndefined();
    const reboundAgain = repositories.bindReviewTreeRepairLaunchV2({
      repairWorkId: reclaimed!.id,
      claimToken: reclaimed!.claimToken,
      masterSessionId: "master",
      leaseToken: "repair-lease-2",
      leaseEpoch: bound.leaseEpoch + 2,
    });
    expect(reboundAgain).toMatchObject({ state: "BOUND", leaseEpoch: bound.leaseEpoch + 2 });
    expect(
      database.sqlite
        .query<{ count: number }, [string, number]>(
          "SELECT COUNT(*) AS count FROM review_lane_attempts_v2 WHERE tree_id = ? AND lease_epoch = ? AND state = 'ALLOCATED'",
        )
        .get(tree.id, bound.leaseEpoch + 2),
    ).toEqual({ count: 5 });
    database.sqlite
      .query(
        "UPDATE review_tree_repair_work_v2 SET state = 'CLAIMED', claim_token = ?, lease_expires_at = '2999-01-01T00:00:00.000Z' WHERE id = ?",
      )
      .run(reclaimed!.claimToken, reclaimed!.id);
    database.sqlite
      .query("UPDATE review_jobs SET claim_token = 'new-review-run', state = 'RUNNING' WHERE id = ?")
      .run(job.id);
    expect(registered.snapshotContentDigest).toBeUndefined();
    expect(
      repositories.terminalizeReviewTreeRepairMaterialFailureV2({
        repairWorkId: reclaimed!.id,
        claimToken: reclaimed!.claimToken,
        detailDigest: sha256Hex(canonicalizeJson({ reason: "snapshot digest mismatch" })),
      }),
    ).toMatchObject({ kind: "owner_confirmation", treeId: tree.id });
    expect(
      database.sqlite
        .query<{ state: string; failure_code: string | null; lease_token: string | null }, [string]>(
          "SELECT state, failure_code, lease_token FROM review_agent_trees_v2 WHERE id = ?",
        )
        .get(tree.id),
    ).toEqual({ state: "FAILED", failure_code: "review_owner_confirmation_required", lease_token: null });
    expect(
      database.sqlite
        .query<{ state: string; claim_token: string | null }, [string]>(
          "SELECT state, claim_token FROM review_jobs WHERE id = ?",
        )
        .get(job.id),
    ).toEqual({ state: "RUNNING", claim_token: "new-review-run" });
    expect(repositories.scanStrandedReviewTreesV2(10)).toEqual([]);
  } finally {
    database.close();
  }
});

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

test("terminal native state reclamation is durably receipted and cannot starve later trees", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      id: "reclaim-receipts",
      externalId: "reclaim-receipts",
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: "9".repeat(64),
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const engineDigest = repositories.insertOrGetReviewEngineBindingComponentsV1({
      lanePromptDigest: "1".repeat(64),
      masterSystemPromptDigest: "2".repeat(64),
      masterTaskPromptDigest: "3".repeat(64),
      masterAdjudicationPromptDigest: "4".repeat(64),
      workerToolSchemaDigest: "5".repeat(64),
      brokerFrameSchemaDigest: "6".repeat(64),
      hostPolicyBundleDigest: "7".repeat(64),
    });
    const first = repositories.admitReviewAgentTreeV2({
      repositoryId: configured.id,
      pullRequestNumber: 81,
      headSha: "a".repeat(40),
      baseSha: reviewIdentity.baseSha,
      presetId: "preset",
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: configured.policyDigest,
      engineDigest,
      snapshotDigest: "8".repeat(64),
    });
    const second = repositories.admitReviewAgentTreeV2({
      repositoryId: configured.id,
      pullRequestNumber: 82,
      headSha: "b".repeat(40),
      baseSha: reviewIdentity.baseSha,
      presetId: "preset",
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: configured.policyDigest,
      engineDigest,
      snapshotDigest: "9".repeat(64),
    });
    repositories.bindReviewAgentTreeMasterV2({
      treeId: first.id,
      masterSessionId: "first-master",
      statePath: "/state/first",
      leaseToken: first.leaseToken!,
      leaseEpoch: first.leaseEpoch,
    });
    repositories.bindReviewAgentTreeMasterV2({
      treeId: second.id,
      masterSessionId: "second-master",
      statePath: "/state/second",
      leaseToken: second.leaseToken!,
      leaseEpoch: second.leaseEpoch,
    });
    database.sqlite
      .query(
        "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'native_tree_runtime_failure', lease_token = NULL, lease_expires_at = NULL, updated_at = '2026-08-31T00:00:00.000Z' WHERE id = ?",
      )
      .run(first.id);
    database.sqlite
      .query(
        "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'native_tree_runtime_failure', lease_token = NULL, lease_expires_at = NULL, updated_at = '2026-08-31T00:01:00.000Z' WHERE id = ?",
      )
      .run(second.id);
    expect(repositories.listReclaimableReviewTreeStateV1(1)).toEqual([first.id]);
    expect(repositories.recordReclaimedReviewTreeStateV1(first.id)).toBeTrue();
    const snapshotBytes = Buffer.from("terminal snapshot custody");
    const snapshotContentDigest = createHash("sha256").update(snapshotBytes).digest("hex");
    database.sqlite
      .query(
        "INSERT INTO review_tree_snapshot_blobs_v1 (digest, bytes, created_at) VALUES (?, ?, '2026-08-31T00:00:00.000Z')",
      )
      .run(snapshotContentDigest, snapshotBytes);
    database.sqlite
      .query(
        "INSERT INTO review_tree_launch_materials_v1 (tree_id, launch_id, snapshot_digest, material_digest, material_json, created_at, snapshot_content_digest) VALUES (?, 'terminal-launch', ?, ?, '{}', '2026-08-31T00:00:00.000Z', ?)",
      )
      .run(first.id, first.snapshotDigest, "d".repeat(64), snapshotContentDigest);
    expect(repositories.reclaimTerminalReviewTreeSnapshotBlobsV1()).toEqual({
      referencesCleared: 1,
      blobsReclaimed: 1,
      bytesReclaimed: snapshotBytes.byteLength,
    });
    expect(
      database.sqlite
        .query("SELECT digest FROM review_tree_snapshot_blobs_v1 WHERE digest = ?")
        .get(snapshotContentDigest),
    ).toBeNull();
    expect(repositories.listReclaimableReviewTreeStateV1(1)).toEqual([second.id]);
    expect(repositories.recordReclaimedReviewTreeStateV1(second.id)).toBeTrue();
    expect(repositories.listReclaimableReviewTreeStateV1(10)).toEqual([]);
  } finally {
    database.close();
  }
});

test("attempt-batch replay omits checkpointed and terminal COMPLETE lanes without expiring live siblings", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      id: "attempt-batch-replay-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const engineDigest = repositories.insertOrGetReviewEngineBindingComponentsV1({
      lanePromptDigest: "1".repeat(64),
      masterSystemPromptDigest: "2".repeat(64),
      masterTaskPromptDigest: "3".repeat(64),
      masterAdjudicationPromptDigest: "4".repeat(64),
      workerToolSchemaDigest: "5".repeat(64),
      brokerFrameSchemaDigest: "6".repeat(64),
      hostPolicyBundleDigest: "7".repeat(64),
    });
    const tree = repositories.admitReviewAgentTreeV2({
      repositoryId: configured.id,
      pullRequestNumber: 73,
      headSha: "a".repeat(40),
      baseSha: reviewIdentity.baseSha,
      presetId: "preset",
      reviewConfigId: reviewIdentity.reviewConfigId,
      engineDigest,
      snapshotDigest: "8".repeat(64),
    });
    const bound = repositories.bindReviewAgentTreeMasterV2({
      treeId: tree.id,
      masterSessionId: "master",
      statePath: "/state/master",
      leaseToken: tree.leaseToken!,
      leaseEpoch: tree.leaseEpoch,
    });
    const request = {
      treeId: tree.id,
      snapshotDigest: tree.snapshotDigest,
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
      idempotencyKey: "batch-1",
    };
    const descriptors = repositories.allocateReviewTreeAttemptBatchV2(request);
    let checkpointCompleteWithLimitation: (() => unknown) | undefined;
    for (const descriptor of descriptors.filter(({ lane }) => lane === "A2" || lane === "A5")) {
      const childSessionId = `${descriptor.lane}-session`;
      const taskId = `${descriptor.lane}-task`;
      repositories.bindReviewTreeAttemptV2({
        treeId: tree.id,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        launchNonce: descriptor.launchNonce,
        childSessionId,
        taskId,
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      repositories.transitionReviewTreeAttemptV2({
        treeId: tree.id,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        childSessionId,
        taskId,
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      repositories.transitionReviewTreeAttemptV2({
        treeId: tree.id,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        childSessionId,
        taskId,
        status: "COMPLETE",
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      if (descriptor.lane === "A5") continue;
      const ledger = {
        receipts: [
          {
            sequence: 1,
            receiptDigest: sha256Hex("receipt"),
            operation: "read_file",
            snapshotDigest: tree.snapshotDigest,
            path: "src/widget.ts",
            offset: 0,
            bytesRead: 80,
          },
        ],
      };
      const receiptsDigest = sha256Hex(canonicalizeJson(ledger));
      repositories.recordReviewTreeReceiptLedgerV1({
        treeId: tree.id,
        lane: descriptor.lane,
        attempt: descriptor.attempt,
        ledger,
        ledgerDigest: receiptsDigest,
      });
      const artifact: LaneArtifactV2 = {
        schemaVersion: 2,
        treeId: tree.id,
        lane: descriptor.lane,
        attempt: descriptor.attempt,
        status: "COMPLETE",
        snapshotDigest: tree.snapshotDigest,
        outputDigest: sha256Hex(`${descriptor.lane}:output`),
        conclusion: {
          verdict: "NO_DEFECT",
          rationale: `${descriptor.lane} completed its exact source review without finding a concrete defect.`,
          evidence: {
            type: "exact_text",
            snapshotDigest: tree.snapshotDigest,
            path: "src/widget.ts",
            startByte: 0,
            endByte: 80,
            startLine: 1,
            endLine: 1,
            receiptSequence: 1,
            receiptDigest: sha256Hex("receipt"),
          },
        },
        findings: [],
        limitations: [],
        coverageProof: { complete: true, missingCoverage: [], receiptsDigest },
        coverageProofDigest: sha256Hex(`${descriptor.lane}:coverage`),
        ircDigest: sha256Hex(`${descriptor.lane}:irc`),
        terminalSdkSessionId: childSessionId,
        terminalTaskId: taskId,
      };
      if (descriptor.lane === "A2") {
        const invalidArtifact: LaneArtifactV2 = {
          ...artifact,
          limitations: [
            {
              schemaVersion: 1,
              category: "platform_unknown",
              fact: "The authenticated host policy does not cover the target platform.",
              preventedClaim: "The change is compatible with that target platform.",
              evidence: {
                type: "host_policy",
                policyBundleDigest: "7".repeat(64),
                ruleId: "supported-platforms",
                ruleVersion: 1,
                ruleDigest: "9".repeat(64),
              },
              sourceRole: "A2",
            },
          ],
        };
        checkpointCompleteWithLimitation = () =>
          repositories.checkpointReviewTreeArtifactV2({
            treeId: tree.id,
            attemptId: descriptor.attemptId,
            descriptorDigest: descriptor.descriptorDigest,
            checkpointKey: descriptor.checkpointKey,
            artifactDigest: sha256Hex(canonicalizeJson(invalidArtifact as never)),
            artifact: invalidArtifact,
            leaseToken: bound.leaseToken!,
            leaseEpoch: bound.leaseEpoch,
          });
      }
      repositories.checkpointReviewTreeArtifactV2({
        treeId: tree.id,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        checkpointKey: descriptor.checkpointKey,
        artifactDigest: sha256Hex(canonicalizeJson(artifact as never)),
        artifact,
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
    }
    expect(repositories.allocateReviewTreeAttemptBatchV2(request).map(({ lane }) => lane)).toEqual(["A1", "A3", "A4"]);
    expect(repositories.readReviewAgentTreeV2(tree.id)).toMatchObject({ state: "RUNNING" });
    expect(
      database.sqlite
        .query<{ lane: string; state: string }, [string]>(
          "SELECT lane, state FROM review_lane_attempts_v2 WHERE tree_id = ? ORDER BY lane",
        )
        .all(tree.id),
    ).toEqual([
      { lane: "A1", state: "ALLOCATED" },
      { lane: "A2", state: "CHECKPOINTED" },
      { lane: "A3", state: "ALLOCATED" },
      { lane: "A4", state: "ALLOCATED" },
      { lane: "A5", state: "TERMINAL" },
    ]);
    expect(checkpointCompleteWithLimitation).toBeDefined();
    expect(repositories.readReviewAgentTreeV2(tree.id)).toMatchObject({ state: "RUNNING" });
  } finally {
    database.close();
  }
});

test("attempt-batch replay fails closed for an actually expired live lane", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      id: "attempt-batch-expiry-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const engineDigest = repositories.insertOrGetReviewEngineBindingComponentsV1({
      lanePromptDigest: "1".repeat(64),
      masterSystemPromptDigest: "2".repeat(64),
      masterTaskPromptDigest: "3".repeat(64),
      masterAdjudicationPromptDigest: "4".repeat(64),
      workerToolSchemaDigest: "5".repeat(64),
      brokerFrameSchemaDigest: "6".repeat(64),
      hostPolicyBundleDigest: "7".repeat(64),
    });
    const tree = repositories.admitReviewAgentTreeV2({
      repositoryId: configured.id,
      pullRequestNumber: 74,
      headSha: "a".repeat(40),
      baseSha: reviewIdentity.baseSha,
      presetId: "preset",
      reviewConfigId: reviewIdentity.reviewConfigId,
      engineDigest,
      snapshotDigest: "8".repeat(64),
    });
    const bound = repositories.bindReviewAgentTreeMasterV2({
      treeId: tree.id,
      masterSessionId: "master",
      statePath: "/state/master",
      leaseToken: tree.leaseToken!,
      leaseEpoch: tree.leaseEpoch,
    });
    const request = {
      treeId: tree.id,
      snapshotDigest: tree.snapshotDigest,
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
      idempotencyKey: "batch-1",
    };
    repositories.allocateReviewTreeAttemptBatchV2(request);
    database.sqlite
      .query(
        "UPDATE review_lane_attempts_v2 SET lease_expires_at = '1970-01-01T00:00:00.000Z' WHERE tree_id = ? AND lane = 'A1'",
      )
      .run(tree.id);
    expect(() => repositories.allocateReviewTreeAttemptBatchV2(request)).toThrow(
      "review tree attempt batch receipt is stale or expired",
    );
    expect(repositories.readReviewAgentTreeV2(tree.id)).toMatchObject({
      state: "FAILED",
      failureCode: "lease_expired",
    });
    expect(
      database.sqlite
        .query<{ state: string; failure_class: string | null }, [string]>(
          "SELECT state, failure_class FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane = 'A2'",
        )
        .get(tree.id),
    ).toEqual({ state: "CANCELLED", failure_class: "lease_expired" });
  } finally {
    database.close();
  }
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
    repositories.appendAudit(repository.id, "controller.worktree.reclaim", "acme-widget-pr7-g1", {
      classification: "active",
      outcome: "kept",
    });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = ?")
        .get("controller.worktree.reclaim"),
    ).toEqual({ count: 1 });
  } finally {
    database.close();
  }
});

test("failed dashboard projection offers the operator retry and is scoped by resolved and newer evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      id: "retry-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
      enabled: true,
    };
    repositories.upsertRepository(configured);
    const headSha = "a".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, reviewIdentity);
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
    repositories.recordCiAndEnqueue(configured.id, 7, secondHead, "PASSED", undefined, reviewIdentity);
    expect(repositories.dashboardStatus().jobs.some((job) => job.id === claimed.id)).toBeFalse();
  } finally {
    database.close();
  }
});

test("#5050 fenced owner epoch A is terminal while owner epoch B remains independently admissible", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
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
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      source: "poll",
      requestedAt: requestA,
    });
    const queued = repositories.recordCiAndEnqueue(configured.id, 8, headSha, "PASSED", undefined, {
      ...reviewIdentity,
      policyDigest: configured.policyDigest,
      observedDescriptionDigest: observationA.observedDescriptionDigest,
      projectionDigest: observationA.projection.projectionDigest,
    });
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
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      source: "poll",
      requestedAt: requestB,
    });
    repositories.recordCiAndEnqueue(configured.id, 8, headSha, "PASSED", undefined, {
      ...reviewIdentity,
      policyDigest: configured.policyDigest,
      observedDescriptionDigest: observationB.observedDescriptionDigest,
      projectionDigest: observationB.projection.projectionDigest,
    });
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
        repositoryId: configured.id,
        pullRequestNumber,
        headSha,
        source: "poll",
        requestedAt: requestEpoch,
      });
      const snapshotId = repositories.recordCiSnapshot(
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
    repositories.admitControllerSession(
      {
        jobId: job.id,
        repositoryId: repository.id,
        pullRequestNumber: 4687,
        headSha,
        baseSha: reviewIdentity.baseSha,
        presetId: reviewIdentity.reviewConfigId,
        generation: first.generation,
      },
      first.sessionId,
      first.taskId,
    );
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
    expect(() =>
      repositories.admitControllerSession(
        {
          jobId: job.id,
          repositoryId: repository.id,
          pullRequestNumber: 4687,
          headSha,
          baseSha: reviewIdentity.baseSha,
          presetId: reviewIdentity.reviewConfigId,
          generation: retried.generation,
        },
        retried.sessionId,
        retried.taskId,
      ),
    ).not.toThrow();
    repositories.reconcileExpiredLeases();
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_sessions WHERE id = ?")
        .get(first.sessionId),
    ).toEqual({ state: "ADMITTED" });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_sessions WHERE job_id = ?")
        .get(job.id),
    ).toEqual({ count: 1 });
  } finally {
    database.close();
  }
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
      repositories.admitControllerSession(
        {
          jobId: job.id,
          repositoryId: repository.id,
          pullRequestNumber: 4602,
          headSha,
          baseSha: reviewIdentity.baseSha,
          presetId: reviewIdentity.reviewConfigId,
          generation: reserved.generation,
        },
        reserved.sessionId,
        reserved.taskId,
      );
      database.sqlite
        .query("UPDATE review_sessions SET state = 'FAILED', finished_at = ?, job_id = ? WHERE id = ?")
        .run(new Date().toISOString(), job.id, reserved.sessionId);
      if (attempt < 2) {
        expect(
          repositories.retryReviewJob(job.id, job.claimToken!, `controller attempt ${attempt + 1} failed`),
        ).toBeTrue();
        job = repositories.claimNextReviewJob();
        if (!job?.claimToken) throw new Error("review retry was not reclaimed");
      }
    }
    database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, 'review.generation.restarted', ?, '{}', ?)",
      )
      .run("legacy-budget-a", repository.id, job.id, new Date().toISOString());
    database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, 'review.generation.restarted', ?, '{}', ?)",
      )
      .run("legacy-budget-b", repository.id, job.id, new Date().toISOString());
    database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, 'review.generation.restarted', ?, '{}', ?)",
      )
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
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_sessions WHERE job_id = ?")
        .get(job.id),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.generation.restarted' AND subject = ?",
        )
        .get(job.id),
    ).toEqual({ count: 3 });
  } finally {
    database.close();
  }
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
    database.sqlite
      .query(
        "UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
      )
      .run("2000-01-01T00:00:00.000Z", repository.id, 7, "old-head");
    const job = repositories.recordCiAndEnqueue(repository.id, 7, "current-head", "PASSED", undefined, reviewIdentity);
    expect(job?.state).toBe("QUEUED");
    expect(
      repositories.recordCiAndEnqueue(repository.id, 7, "current-head", "PASSED", undefined, reviewIdentity)?.id,
    ).toBe(job?.id);
    repositories.recordCiSnapshot(repository.id, 7, "new-head", "PENDING");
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
    const head = "a".repeat(40);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    expect(repositories.listRepositories()).toEqual([
      {
        ...repository,
        enabled: true,
        listed: true,
        useWebhook: false,
        ciSource: "rest_check_runs",
        webhookState: "disabled",
        webhookAttempts: 0,
        requirePassedCi: false,
        requiredCiChecks: [],
        commentOnSelfReview: true,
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
test("repository review policy persists durable comment fallback configuration", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requiredCiChecks: ["unit", "lint"], commentOnSelfReview: false });
    expect(repositories.listRepositories()).toMatchObject([
      { ...repository, requiredCiChecks: ["unit", "lint"], commentOnSelfReview: false },
    ]);
    expect(
      database.sqlite
        .query<{ required_ci_checks: string; comment_on_self_review: number }, [string]>(
          "SELECT required_ci_checks, comment_on_self_review FROM repositories WHERE id = ?",
        )
        .get(repository.id),
    ).toEqual({ required_ci_checks: '["unit","lint"]', comment_on_self_review: 0 });
  } finally {
    database.close();
  }
});
test("webhook intent is durable and known-hook cleanup is idempotent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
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
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.slice(0, -1)) {
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
      legacy.exec(migration.sql);
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
      legacy
        .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, "2000-01-01T00:00:00.000Z");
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
        "2000-01-01T00:00:00.000Z",
        "2000-01-01T00:00:00.000Z",
      );
    legacy
      .query(
        "INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, head_sha, status, review_state, submitted_at, observed_at) VALUES (?, ?, ?, ?, 'RESOLVED', 'APPROVED', ?, ?)",
      )
      .run("snapshot-v26", repository.id, 7, "a".repeat(40), "2000-01-01T00:01:00.000Z", "2000-01-01T00:02:00.000Z");
    legacy.close();
    const migrated = new ParangDatabase(path);
    expect(new Repositories(migrated).listRepositories()[0]).toMatchObject({
      requiredCiChecks: [],
      commentOnSelfReview: true,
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
    expect(repositories.readReviewDescriptionSnapshot(input)).toEqual(first);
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
    expect(
      repositories.getReviewEvidenceEpoch(repository.id, 81, headSha, {
        ...reviewIdentity,
        observedDescriptionDigest: secondObservation.observedDescriptionDigest,
        projectionDigest: secondObservation.projection.projectionDigest,
      }).digest,
    ).toBe(second!.evidenceEpoch!);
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
    const legacy = repositories.recordCiAndEnqueue(
      repository.id,
      82,
      headSha,
      "PASSED",
      undefined,
      legacyReviewIdentity,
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
    const legacyCandidate = repositories.listLegacyPublicationStaleCandidates(10)[0];
    if (!legacyCandidate) throw new Error("expected exact legacy reconciliation candidate");
    const legacyClassification = repositories.classifyLegacyPublicationStaleCandidate(legacyCandidate);
    expect(legacyClassification.kind).toBe("reconciling");
    if (legacyClassification.kind !== "reconciling") throw new Error("expected reconciling classification");
    expect(
      repositories.applyLegacyPublicationStaleDecision(legacyCandidate.jobId, {
        kind: "publication_observed",
        detail: legacyClassification.detail,
      }),
    ).toBe("resolved");
    expect(
      repositories.applyLegacyPublicationStaleDecision(legacyCandidate.jobId, {
        kind: "publication_observed",
        detail: legacyClassification.detail,
      }),
    ).toBe("already_applied");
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
    const configured = { ...repository, id: "edit-cleanup-repo", reviewConfigId: reviewIdentity.reviewConfigId };
    repositories.upsertRepository(configured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 301,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const firstObservation = createDescriptionObservationV1({ title: "First", body: "before edit" });
    const secondObservation = createDescriptionObservationV1({ title: "Second", body: "after edit" });
    const initial = repositories.recordCiAndEnqueue(configured.id, 301, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
    });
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
      policyDigest: "4".repeat(64),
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
      requestAuthority: "assignment",
      requestEpoch,
      status: "PASSED",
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
    repositories.upsertRepository(repository);
    repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PENDING");

    expect(() => repositories.upsertRepository({ ...repository, id: "repo-2", owner: "other" })).toThrow(
      RepositoryIdentityConflictError,
    );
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
    const removed = database.sqlite.query("SELECT * FROM repositories").get();
    // A reseed leaves the removed row exactly as it is: not listed, automatic reviews off.
    expect(repositories.seedRepository(repository)).toBe(false);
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
    repositories.upsertRepository({ ...repository, enabled: false, useWebhook: true, webhookId: 17 });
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
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    if (!job) throw new Error("expected queued legacy work");
    const running = repositories.claimNextReviewJob();
    if (!running) throw new Error("expected running legacy work");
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
    repositories.upsertRepository(repository);
    const job = queueDashboardJob(repositories);
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken || !running.evidenceEpoch) throw new Error("expected publication owner");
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
      expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1()).toEqual([]);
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
      const candidates = repositories.listLegacyPublicationPublisherAttestationCandidatesV1();
      expect(candidates).toEqual([
        expect.objectContaining({
          intentId: action.intentId,
          actionId: action.actionId,
          actionState: state,
          publisherLogin: null,
          publisherHost: null,
        }),
      ]);
      const attestation = {
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(`legacy host binding fence\n${publicationMarkerV2(identity)}`),
        publicationTarget: "formal_review" as const,
        publicationProtocol: "github_review_v1" as const,
        publisherLogin: "operator-bot[bot]",
        publisherHost: legacyHostBinding.toHost,
        operator: legacyHostBinding.operator,
        reason: "Verified retained exact publisher evidence",
        evidenceReference: "audit://legacy-host-fence",
        requestReceiptId: "legacy-host-publisher-1",
      };
      const publisherReceipt = repositories.attestLegacyPublicationPublisherV1(attestation);
      expect(publisherReceipt).toMatchObject(attestation);
      expect(repositories.attestLegacyPublicationPublisherV1(attestation)).toEqual(publisherReceipt);
      expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1()[0]).toMatchObject({
        publisherAttestationReceiptId: attestation.requestReceiptId,
      });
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
  if (shape === "attested") repositories.attestLegacyPublicationPublisherV1(input);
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
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1()).toEqual([]);
    expect(() => repositories.attestLegacyPublicationPublisherV1(input)).toThrow();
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
    repositories.attestLegacyPublicationPublisherV1(input);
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

test("legacy publisher inspection is redacted and read-only, including existing attestation receipts", () => {
  const { database, repositories, input, identity } = legacyPublisherAttestationFixture();
  try {
    repositories.attestLegacyPublicationPublisherV1(input);
    database.sqlite
      .query(`UPDATE action_reservations SET state = 'RECONCILING',
      reconciliation_token = 'existing-token', reconciliation_lease_expires_at = '2099-01-01' WHERE id = ?`)
      .run(input.actionId);
    const tables = database.sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    const snapshot = () => tables.map((table) => database.sqlite.query(`SELECT * FROM "${table}"`).all());
    const before = snapshot();
    const changes = database.sqlite.query("SELECT total_changes() AS changes").get();
    database.sqlite.exec("PRAGMA query_only = ON");
    const rows = repositories.listLegacyPublicationPublisherAttestationCandidatesV1();
    expect(rows).toEqual([
      {
        intentId: input.intentId,
        actionId: input.actionId,
        repositoryId: repository.id,
        pullRequestNumber: identity.pullRequestNumber,
        headSha: identity.headSha,
        verdict: identity.verdict,
        identityDigest: input.identityDigest,
        actionKey: input.actionKey,
        bodyDigest: input.bodyDigest,
        publicationTarget: "formal_review",
        publicationProtocol: "github_review_v1",
        repositoryHost: "github.com",
        publisherLogin: null,
        publisherHost: null,
        actionState: "RECONCILING",
        publisherAttestationReceiptId: input.requestReceiptId,
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("Legacy exact review");
    expect(snapshot()).toEqual(before);
    expect(database.sqlite.query("SELECT total_changes() AS changes").get()).toEqual(changes);
  } finally {
    database.close();
  }
});

test("legacy publisher inspection bounds and orders by durable creation and action identity", () => {
  const { database, repositories, input, identity } = legacyPublisherAttestationFixture();
  try {
    database.sqlite
      .query("UPDATE review_publication_intents SET created_at = '2020-01-01' WHERE id = ?")
      .run(input.intentId);
    for (let index = 1; index <= 204; index++) {
      const next = { ...identity, evidenceEpoch: index.toString(16).padStart(64, "0") };
      const intent = insertV91PublicationFixture(database, {
        ...next,
        body: `private body ${index}\n${publicationMarkerV2(next)}`,
      });
      database.sqlite
        .query("UPDATE review_publication_intents SET state = 'ACTIVE', created_at = ? WHERE id = ?")
        .run(index <= 102 ? "2021-01-01" : "2022-01-01", intent.intentId);
      database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ?").run(intent.actionId);
      withV91PublisherRules(database, () =>
        database.sqlite
          .query(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'pr_comment',
        publication_protocol = 'github_review_v1', post_fenced_at = '2023-01-01' WHERE id = ?`)
          .run(intent.actionId),
      );
    }
    const expected = database.sqlite
      .query<{ actionId: string }, []>(`SELECT a.id AS actionId
      FROM action_reservations a JOIN review_publication_intents i ON i.id = a.publication_intent_id
      ORDER BY i.created_at, a.id`)
      .all()
      .map((row) => row.actionId);
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1().map((row) => row.actionId)).toEqual(
      expected.slice(0, 100),
    );
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1(200).map((row) => row.actionId)).toEqual(
      expected.slice(0, 200),
    );
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1(1)[0]?.actionId).toBe(input.actionId);
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1(200)[1]).toMatchObject({
      publicationTarget: "pr_comment",
      actionState: "POST_FENCED",
      publisherAttestationReceiptId: null,
    });
    for (const limit of [0, -1, 201, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() => repositories.listLegacyPublicationPublisherAttestationCandidatesV1(limit)).toThrow("1 to 200");
  } finally {
    database.close();
  }
});

test.each([
  "PENDING",
  "DEFERRED",
  "RESERVED",
  "RELEASED",
])("legacy publisher inspection excludes an unfenced %s action", (state) => {
  const { database, repositories, input, identity } = legacyPublisherAttestationFixture();
  try {
    const next = { ...identity, evidenceEpoch: "5".repeat(64) };
    const intent = insertV91PublicationFixture(database, {
      ...next,
      body: `unfenced private body\n${publicationMarkerV2(next)}`,
    });
    database.sqlite.query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ?").run(intent.intentId);
    database.sqlite.query("UPDATE action_reservations SET state = ? WHERE id = ?").run(state, intent.actionId);
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1().map((row) => row.intentId)).toEqual([
      input.intentId,
    ]);
  } finally {
    database.close();
  }
});

test.each([
  "UPDATE review_publication_intents SET state = 'CONFIRMED'",
  "UPDATE review_publication_intents SET state = 'ABSENT'",
  "UPDATE review_publication_intents SET state = 'RELEASED'",
  "UPDATE review_publication_intents SET state = 'PENDING'",
  "UPDATE review_publication_intents SET state = 'DEFERRED'",
  "UPDATE action_reservations SET state = 'CONFIRMED'",
  "UPDATE action_reservations SET state = 'ABSENT'",
  "UPDATE action_reservations SET post_fenced_at = NULL",
  "UPDATE review_publication_intents SET confirmed_at = '2020-01-01'",
  "UPDATE review_publication_intents SET absent_at = '2020-01-01'",
  "UPDATE review_publication_intents SET released_at = '2020-01-01'",
  "UPDATE action_reservations SET confirmed_at = '2020-01-01'",
  "UPDATE action_reservations SET absent_at = '2020-01-01'",
  "UPDATE action_reservations SET released_at = '2020-01-01'",
  "UPDATE repositories SET github_host = NULL",
  "UPDATE repositories SET github_host = ''",
  `DROP TRIGGER action_reservations_v86_protocol_update;
    UPDATE action_reservations SET publication_protocol = NULL`,
])("legacy publisher inspection excludes ineligible fences: %s", (mutation) => {
  const { database, repositories } = legacyPublisherAttestationFixture();
  try {
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1()).toHaveLength(1);
    database.sqlite.exec(mutation);
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  { publisherLogin: "original" },
  { publisherHost: "github.com" },
  { publisherLogin: "original", publisherHost: "github.com" },
])("legacy publisher inspection excludes non-null original provenance: %j", (original) => {
  const { database, repositories } = legacyPublisherAttestationFixture(original);
  try {
    expect(repositories.listLegacyPublicationPublisherAttestationCandidatesV1()).toEqual([]);
  } finally {
    database.close();
  }
});

test("legacy publisher attestation is an immutable exact receipt, not an execution or state mutation", () => {
  const { database, repositories, input } = legacyPublisherAttestationFixture();
  try {
    const tables = ["repositories", "review_publication_intents", "action_reservations", "review_jobs"];
    const before = tables.map((table) => database.sqlite.query(`SELECT * FROM ${table}`).all());
    const receipt = repositories.attestLegacyPublicationPublisherV1(input);
    expect(receipt).toMatchObject({
      ...input,
      repositoryId: repository.id,
      marker: `<!-- parang:pub.v2:${input.identityDigest} -->`,
    });
    expect(Number.isFinite(Date.parse(receipt.createdAt))).toBeTrue();
    const audit = database.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all();
    expect(audit).toEqual([
      {
        request_receipt_id: input.requestReceiptId,
        intent_id: input.intentId,
        action_id: input.actionId,
        repository_id: repository.id,
        identity_digest: input.identityDigest,
        action_key: input.actionKey,
        body_digest: input.bodyDigest,
        marker: receipt.marker,
        publication_target: input.publicationTarget,
        publication_protocol: input.publicationProtocol,
        publisher_login: input.publisherLogin,
        publisher_host: input.publisherHost,
        operator: input.operator,
        reason: input.reason,
        evidence_reference: input.evidenceReference,
        created_at: receipt.createdAt,
      },
    ]);
    expect(repositories.attestLegacyPublicationPublisherV1(input)).toEqual(receipt);
    expect(tables.map((table) => database.sqlite.query(`SELECT * FROM ${table}`).all())).toEqual(before);
    expect(() => database.sqlite.exec("UPDATE legacy_publication_publishers_v1 SET publisher_login = 'other'")).toThrow(
      "append-only",
    );
    expect(() => database.sqlite.exec("DELETE FROM legacy_publication_publishers_v1")).toThrow("append-only");
    expect(() =>
      database.sqlite.exec(`INSERT OR REPLACE INTO legacy_publication_publishers_v1
      SELECT * FROM legacy_publication_publishers_v1`),
    ).toThrow("append-only");
    expect(() => database.sqlite.exec("UPDATE review_publication_intents SET publisher_login = 'other'")).toThrow(
      "immutable",
    );
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all()).toEqual(audit);
    for (const change of [
      { requestReceiptId: "new-receipt" },
      { publisherLogin: "different" },
      { operator: "another-operator" },
      { reason: "different reason" },
      { evidenceReference: "audit://different" },
    ])
      expect(() => repositories.attestLegacyPublicationPublisherV1({ ...input, ...change })).toThrow("conflicts");
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all()).toEqual(audit);
  } finally {
    database.close();
  }
});

test("legacy publisher attestation rejects non-exact action, digests, protocol, host and unsafe audit input", () => {
  const { database, repositories, input } = legacyPublisherAttestationFixture();
  try {
    for (const change of [
      { intentId: "wrong-intent" },
      { actionId: "wrong-action" },
      { identityDigest: "a".repeat(64) },
      { actionKey: "pub.v2:wrong" },
      { bodyDigest: "b".repeat(64) },
      { publicationTarget: "pr_comment" as const },
      { publisherHost: "github.example.test" },
      { publisherHost: "https://github.com" },
      { publisherHost: "GitHub.com" },
      { publisherHost: "api.github.com" },
      { publisherLogin: "MixedCase" },
      { operator: "" },
      { reason: "x".repeat(2001) },
      { evidenceReference: "bad\nreference" },
      { requestReceiptId: "unsafe receipt" },
    ])
      expect(() => repositories.attestLegacyPublicationPublisherV1({ ...input, ...change })).toThrow();
    expect(() =>
      repositories.attestLegacyPublicationPublisherV1({
        ...input,
        publicationProtocol: "unknown" as "github_review_v1",
      }),
    ).toThrow();
    database.sqlite.query("UPDATE repositories SET github_host = NULL WHERE id = ?").run(repository.id);
    expect(() => repositories.attestLegacyPublicationPublisherV1(input)).toThrow("exact publication fence");
    expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  { publisherLogin: "original" },
  { publisherHost: "github.com" },
  { publisherLogin: "original", publisherHost: "github.com" },
])("legacy publisher attestation never fills partial or non-null original provenance: %j", (original) => {
  const { database, repositories, input } = legacyPublisherAttestationFixture(original);
  try {
    expect(() => repositories.attestLegacyPublicationPublisherV1(input)).toThrow("NULL provenance");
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
    const receipt = repositories.attestLegacyPublicationPublisherV1(input);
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
    expect(repositories.attestLegacyPublicationPublisherV1(input)).toEqual(receipt);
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
    expect(() => repositories.attestLegacyPublicationPublisherV1(input)).toThrow("conflicts");
  } finally {
    database.close();
  }
});

test("legacy publisher attestation rejects unsealed protocols and terminal fences", () => {
  for (const invalid of ["protocol", "terminal", "unfenced"] as const) {
    const { database, repositories, input } = legacyPublisherAttestationFixture();
    try {
      if (invalid === "protocol") {
        // Model a historical fence whose protocol could not be established by v86.
        database.sqlite.exec("DROP TRIGGER action_reservations_v86_protocol_update");
        database.sqlite.exec("UPDATE action_reservations SET publication_protocol = NULL");
      } else if (invalid === "terminal") {
        database.sqlite.exec("UPDATE action_reservations SET state = 'CONFIRMED'");
        database.sqlite.exec("UPDATE review_publication_intents SET state = 'CONFIRMED'");
      } else {
        database.sqlite.exec("UPDATE action_reservations SET post_fenced_at = NULL");
      }
      expect(() => repositories.attestLegacyPublicationPublisherV1(input)).toThrow();
      expect(database.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all()).toEqual([]);
    } finally {
      database.close();
    }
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
    const oldPolicy = "a".repeat(64);
    const currentPolicy = "b".repeat(64);
    repositories.upsertRepository({ ...repository, reviewConfigId: oldPolicy });
    repositories.recordCiAndEnqueue(repository.id, 7, "d".repeat(40), "PASSED", undefined, {
      baseSha: "e".repeat(40),
      reviewConfigId: oldPolicy,
      observedDescriptionDigest: "d".repeat(64),
      projectionDigest: "e".repeat(64),
    });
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

test("manual authority survives claiming without a reviewer-assignment row", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PASSED");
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
    controlRepositories.setDashboardConcurrencyTarget(1);
    control.transaction(() => {
      for (let index = 0; index < 4_000; index += 1)
        controlRepositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PASSED");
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
    );
    const failedCi = controlRepositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "FAILED");
    control.sqlite.query("UPDATE ci_snapshots SET observed_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(failedCi);
    // Newest insertion, not greatest observed_at or id, authorizes this head.
    const blockedStartedAt = performance.now();
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(performance.now() - blockedStartedAt).toBeLessThan(1_000);
    assertOtherCanWrite();
    controlRepositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PASSED");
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
    repositories.setDashboardConcurrencyTarget(7);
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

test("a seven-slot worker pump stops after its first empty claim", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const claim = spyOn(repositories, "claimNextReviewJob");
  const stop = startReviewWorkerLifecycle(repositories, {
    maxConcurrentReviews: 7,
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
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "a".repeat(40);
    const requestedAt = "2026-08-21T00:00:00.000Z";
    const submittedAt = "2026-08-21T00:01:00.000Z";
    const request = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook" as const,
      requestedAt,
    };
    repositories.upsertReviewRequest(request);
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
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
    expect(repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity)).toBeNull();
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
  );
  if (!queued) throw new Error("expected queued dashboard execution");
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || job.id !== queued.id) throw new Error("expected claimed dashboard execution");
  return { ...job, claimToken: job.claimToken };
}

function queueDashboardJob(repositories: Repositories) {
  const headSha = "a".repeat(40);
  const snapshotId = repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED");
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
        pullRequestNumber: 7,
        pullRequestUrl: "https://github.com/acme/widget/pull/7",
        headSha: "a".repeat(40),
        attempt: 1,
        state: "RUNNING",
        startedAt,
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
      {
        error: secret,
        code: "ci_running",
        expected: "ci_running",
        summary: "Review deferred while CI is running.",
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
    repositories.upsertRepository(repository);
    const first = claimDashboardExecution(repositories);
    const firstStart = "2026-09-01T00:00:00Z";
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(firstStart, first.claimToken);
    expect(
      repositories.retryReviewJob(first.id, first.claimToken, "GJC review session exited with code 7: secret", 3),
    ).toBeTrue();
    const second = repositories.claimNextReviewJob();
    if (!second?.claimToken) throw new Error("expected second dashboard execution");
    const running = repositories.dashboardReviewExecutions();
    expect(running.map((row) => ({ attempt: row.attempt, state: row.state, cancellable: row.cancellable }))).toEqual([
      { attempt: 2, state: "RUNNING", cancellable: true },
      { attempt: 1, state: "FAILED", cancellable: false },
    ]);
    expect(running[1]).toMatchObject({ startedAt: firstStart, outcomeCode: "gjc_exit_7" });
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
    repositories.upsertRepository(repository);
    const first = claimDashboardExecution(repositories);
    const displayed = repositories.dashboardReviewExecutions()[0]!;
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === first.id)?.cancellation).toEqual({
      kind: "execution",
      attempt: 1,
    });
    expect(repositories.retryReviewJob(first.id, first.claimToken, "runtime_failure", 3)).toBeTrue();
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
    expect(repositories.getOperatorStoppedReview(job.id)).toMatchObject({ jobId: job.id });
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
    expect(repositories.retryReviewJob(job.id, running.claimToken, "runtime_failure", 3)).toBeTrue();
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
        repositories.upsertRepository(repository);
        const job = queueDashboardJob(repositories);
        const running = repositories.claimNextReviewJob();
        if (!running?.claimToken || !running.evidenceEpoch) throw new Error("expected publication owner");
        if (queued) expect(repositories.retryReviewJob(job.id, running.claimToken, "runtime_failure", 3)).toBeTrue();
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

test("legacy controller status bounds sessions to 200 newest rows in deterministic order", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const sessionIds: string[] = [];
    for (let index = 0; index <= 200; index += 1) {
      const sessionId = `session-${index}`;
      sessionIds.push(sessionId);
      repositories.admitControllerSession(
        {
          repositoryId: repository.id,
          pullRequestNumber: index + 1,
          headSha: index.toString(16).padStart(40, "0"),
          baseSha: "b".repeat(40),
          presetId: "c".repeat(64),
          generation: 1,
        },
        sessionId,
        `task-${index}`,
      );
      database.sqlite
        .query("UPDATE review_sessions SET updated_at = ? WHERE id = ?")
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
      const job = repositories.recordCiAndEnqueue(
        repository.id,
        index + 1,
        index.toString(16).padStart(40, "0"),
        "PASSED",
        undefined,
        reviewIdentity,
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
});

test("merged review dismissal is exact-epoch, idempotent, and reopens only on new evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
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
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead)).toBe("dismissed");
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead)).toBe("dismissed");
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
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, "b".repeat(40))).toBe("conflict");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 21,
      headSha: "c".repeat(40),
      status: "STALE",
      staleReason: "closed",
    });
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead)).toBe("conflict");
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
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 22,
      headSha,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-20T00:00:00.000Z",
    });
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
    repositories.upsertRepository({
      ...repository,
      id: "projection-repo",
      reviewConfigId: reviewIdentity.reviewConfigId,
    });
    const oldHead = "1".repeat(40);
    const currentHead = "2".repeat(40);
    repositories.upsertReviewRequest({
      repositoryId: "projection-repo",
      pullRequestNumber: 7,
      headSha: oldHead,
      source: "webhook",
      requestedAt: "2026-08-21T00:00:00.000Z",
    });
    expect(repositories.dashboardStatus().requested).toMatchObject([{ pullRequestNumber: 7, headSha: oldHead }]);
    repositories.recordCiAndEnqueue("projection-repo", 7, oldHead, "PASSED", undefined, reviewIdentity);
    repositories.upsertReviewRequest({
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
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: failedHead,
      source: "poll",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    const job = repositories.recordCiAndEnqueue(configured.id, 7, failedHead, "PASSED", undefined, reviewIdentity);
    if (!job) throw new Error("expected queued job");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected running job");
    repositories.failReviewJob(running.id, running.claimToken, "transient lane failure");
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: failedHead,
      source: "poll",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    expect(repositories.listReviewRequestsNeedingCi(configured.id)).toEqual([]);
    repositories.upsertReviewRequest({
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
    const configured = {
      ...repository,
      id: "dashboard-observed-ci",
      requirePassedCi: true,
      reviewConfigId: reviewIdentity.reviewConfigId,
    };
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      source: "poll",
    });
    repositories.recordCiSnapshot(configured.id, 7, "a".repeat(40), "FAILED", undefined, false);
    expect(repositories.dashboardStatus().requested).toMatchObject([
      { pullRequestNumber: 7, ciStatus: "FAILED", ciDisposition: "awaiting_admission" },
    ]);
  } finally {
    database.close();
  }
});

test("dashboard concurrency accepts zero without seeding defaults or changing its upper bounds", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    expect(repositories.dashboardStatus(0).concurrency).toEqual({ target: 0, active: 0 });
    expect(repositories.dashboardConcurrency(0)).toEqual({ limit: 0, active: 0, queued: 0 });
    expect(repositories.dashboardStatus(Number.MAX_SAFE_INTEGER).concurrency.target).toBe(Number.MAX_SAFE_INTEGER);
    expect(repositories.getDashboardConcurrencyTarget()).toBeUndefined();
    expect(database.sqlite.query("SELECT * FROM dashboard_settings").all()).toEqual([]);

    expect(repositories.setDashboardConcurrencyTarget(0)).toBe(0);
    expect(repositories.getDashboardConcurrencyTarget()).toBe(0);
    expect(repositories.dashboardConcurrencyTarget()).toBe(0);
    expect(repositories.getDashboardConcurrency()).toBe(0);
    expect(repositories.dashboardStatus(32).concurrency.target).toBe(0);
    expect(repositories.setDashboardConcurrency(0)).toEqual({ limit: 0, active: 0, queued: 0 });
    for (const invalid of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => repositories.setDashboardConcurrencyTarget(invalid)).toThrow(
        "dashboard concurrency target must be an integer between 0 and 32",
      );
      expect(() => repositories.setDashboardConcurrency(invalid)).toThrow(TypeError);
      expect(() => repositories.dashboardStatus(invalid)).toThrow(
        "default dashboard concurrency must be a nonnegative safe integer",
      );
      expect(() => repositories.dashboardConcurrency(invalid)).toThrow(TypeError);
    }
    expect(() => repositories.setDashboardConcurrencyTarget(33)).toThrow(TypeError);
    expect(() => repositories.setDashboardConcurrency(33)).toThrow(TypeError);
    expect(repositories.getDashboardConcurrencyTarget()).toBe(0);
    expect(repositories.setDashboardConcurrency(32).limit).toBe(32);
    expect(repositories.setDashboardConcurrency(1).limit).toBe(1);
  } finally {
    database.close();
  }
});

test("a fresh database retains a durable zero target and its timestamp after reopen", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-zero-concurrency-"));
  const path = join(root, "parang.sqlite");
  try {
    const database = new ParangDatabase(path);
    let setting: unknown;
    try {
      const repositories = new Repositories(database);
      expect(repositories.setDashboardConcurrency(0)).toEqual({ limit: 0, active: 0, queued: 0 });
      setting = database.sqlite.query("SELECT * FROM dashboard_settings").get();
    } finally {
      database.close();
    }
    const reopened = new ParangDatabase(path);
    try {
      const repositories = new Repositories(reopened);
      expect(repositories.getDashboardConcurrencyTarget()).toBe(0);
      expect(repositories.dashboardConcurrency(3)).toEqual({ limit: 0, active: 0, queued: 0 });
      expect(repositories.dashboardStatus(32).concurrency).toEqual({ target: 0, active: 0 });
      expect(reopened.sqlite.query("SELECT * FROM dashboard_settings").get()).toEqual(setting);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const authority of ["assignment", "manual"] as const) {
  test(`zero target blocks eligible high-priority ${authority} work until positive resume`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId, enabled: true });
      repositories.setDashboardConcurrencyTarget(0);
      const snapshotId = repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PASSED");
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
      expect(repositories.dashboardConcurrency()).toEqual({ limit: 0, active: 0, queued: 1 });

      repositories.setDashboardConcurrencyTarget(1);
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
  test(`zero target lets ${retry} retry queue without starting another attempt`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId, enabled: true });
      repositories.setDashboardConcurrencyTarget(1);
      repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
      const running = repositories.claimNextReviewJob();
      if (!running?.claimToken) throw new Error("initial review was not claimed");
      repositories.setDashboardConcurrencyTarget(0);
      if (retry === "execution") {
        expect(repositories.retryReviewJob(running.id, running.claimToken, "transient lane failure")).toBeTrue();
      } else {
        repositories.failReviewJob(running.id, running.claimToken, "transient lane failure");
        const snapshotId = repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PASSED");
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
      const runs = database.sqlite.query("SELECT * FROM review_runs ORDER BY attempt").all();
      expect(runs).toMatchObject([{ id: running.claimToken, state: "FAILED", attempt: 1 }]);
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id)).toEqual(queued);
      expect(database.sqlite.query("SELECT * FROM review_runs ORDER BY attempt").all()).toEqual(runs);

      repositories.setDashboardConcurrencyTarget(1);
      const resumed = repositories.claimNextReviewJob();
      expect(resumed).toMatchObject({ id: running.id, state: "RUNNING" });
      expect(resumed?.claimToken).not.toBe(running.claimToken);
      expect(database.sqlite.query("SELECT id, attempt, state FROM review_runs ORDER BY attempt").all()).toEqual([
        { id: running.claimToken, attempt: 1, state: "FAILED" },
        { id: resumed!.claimToken, attempt: 2, state: "RUNNING" },
      ]);
    } finally {
      database.close();
    }
  });
}

test("two connections order pause before new claims and drain claims committed before pause", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-zero-concurrency-ordering-"));
  const path = join(root, "parang.sqlite");
  try {
    const operatorDatabase = new ParangDatabase(path);
    try {
      const workerDatabase = new ParangDatabase(path);
      try {
        const operator = new Repositories(operatorDatabase);
        const worker = new Repositories(workerDatabase);
        operator.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId, enabled: true });
        const first = operator.recordCiAndEnqueue(
          repository.id,
          7,
          "a".repeat(40),
          "PASSED",
          undefined,
          reviewIdentity,
        );
        const second = operator.recordCiAndEnqueue(
          repository.id,
          8,
          "a".repeat(40),
          "PASSED",
          undefined,
          reviewIdentity,
        );
        if (!first || !second) throw new Error("ordering reviews were not queued");

        operator.setDashboardConcurrencyTarget(1);
        const exec = workerDatabase.sqlite.exec.bind(workerDatabase.sqlite);
        let pauseWrites = 0;
        const execSpy = spyOn(workerDatabase.sqlite, "exec").mockImplementation((sql) => {
          if (sql === "BEGIN IMMEDIATE") {
            // Commit the operator's pause after the candidate read but before claim authority is acquired.
            expect(operator.setDashboardConcurrency(0)).toEqual({ limit: 0, active: 0, queued: 2 });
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
        expect(worker.getDashboardConcurrencyTarget()).toBe(0);
        expect(worker.claimNextReviewJob()).toBeNull();
        expect(workerDatabase.sqlite.query("SELECT * FROM review_runs").all()).toEqual([]);
        operator.setDashboardConcurrencyTarget(1);
        const running = worker.claimNextReviewJob();
        if (!running?.claimToken) throw new Error("positive target did not resume a queued review");
        expect(running.id).toBe(first.id);
        expect(operator.claimNextReviewJob()).toBeNull();
        const committed = workerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id);
        const queued = workerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(second.id);
        const runs = workerDatabase.sqlite.query("SELECT * FROM review_runs").all();

        expect(operator.setDashboardConcurrency(0)).toEqual({ limit: 0, active: 1, queued: 1 });
        expect(worker.dashboardConcurrency(3)).toEqual({ limit: 0, active: 1, queued: 1 });
        expect(workerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(running.id)).toEqual(
          committed,
        );
        expect(worker.claimNextReviewJob()).toBeNull();
        expect(workerDatabase.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
        expect(worker.hasLiveReviewClaim(running.id, running.claimToken)).toBeTrue();
        expect(worker.heartbeatReviewJob(running.id, running.claimToken)).toBe("renewed");
        worker.completeReviewJob(running.id, running.claimToken, "APPROVED", { reason: "existing review drained" });
        expect(operator.dashboardConcurrency()).toEqual({ limit: 0, active: 0, queued: 1 });
        expect(worker.claimNextReviewJob()).toBeNull();
        expect(workerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(second.id)).toEqual(queued);
        expect(workerDatabase.sqlite.query("SELECT id, state FROM review_runs").all()).toEqual([
          { id: running.claimToken, state: "COMPLETED" },
        ]);

        operator.setDashboardConcurrencyTarget(1);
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

test("zero target preserves same-token FINALIZING continuation without claiming queued work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId, enabled: true });
    repositories.setDashboardConcurrencyTarget(1);
    repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken || !running.evidenceEpoch) throw new Error("finalizing owner was not claimed");
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    if (!queued) throw new Error("separate review was not queued");
    const engineDigest = repositories.insertOrGetReviewEngineBindingComponentsV1({
      lanePromptDigest: "1".repeat(64),
      masterSystemPromptDigest: "2".repeat(64),
      masterTaskPromptDigest: "3".repeat(64),
      masterAdjudicationPromptDigest: "4".repeat(64),
      workerToolSchemaDigest: "5".repeat(64),
      brokerFrameSchemaDigest: "6".repeat(64),
      hostPolicyBundleDigest: "7".repeat(64),
    });
    const tree = repositories.admitReviewAgentTreeV2({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      baseSha: reviewIdentity.baseSha,
      presetId: "preset",
      reviewConfigId: reviewIdentity.reviewConfigId,
      engineDigest,
      snapshotDigest: "8".repeat(64),
    });
    repositories.bindReviewAgentTreeMasterV2({
      treeId: tree.id,
      masterSessionId: "finalizing-master",
      statePath: "/state/finalizing-master",
      leaseToken: tree.leaseToken!,
      leaseEpoch: tree.leaseEpoch,
    });
    // Persist the exact owner and matching publication binding required by the continuation claim boundary.
    const timestamp = new Date().toISOString();
    const synthesisDigest = "9".repeat(64);
    database.sqlite
      .query(
        "INSERT INTO review_tree_job_owners_v1 (tree_id, job_id, claim_token, claim_epoch, evidence_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(tree.id, running.id, running.claimToken, running.evidenceEpoch, running.evidenceEpoch, timestamp);
    database.sqlite
      .query(
        "INSERT INTO review_tree_publication_intents_v2 (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, action_key, state, created_at, updated_at) VALUES ('paused-finalizing-intent', ?, ?, ?, ?, ?, ?, ?, 'paused-finalizing-action', 'PENDING', ?, ?)",
      )
      .run(
        tree.id,
        tree.authorityDigest,
        tree.snapshotDigest,
        synthesisDigest,
        running.evidenceEpoch,
        running.requestEpoch ?? null,
        running.ciFingerprint ?? null,
        timestamp,
        timestamp,
      );
    database.sqlite
      .query(
        "UPDATE review_agent_trees_v2 SET state = 'FINALIZING', lease_token = NULL, lease_expires_at = NULL, accepted_synthesis_digest = ?, publication_intent_id = 'paused-finalizing-intent' WHERE id = ?",
      )
      .run(synthesisDigest, tree.id);
    repositories.setDashboardConcurrencyTarget(0);
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(running.id);
    const runs = database.sqlite.query("SELECT * FROM review_runs").all();
    const queuedBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id);

    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: running.id,
      state: "RUNNING",
      claimToken: running.claimToken,
      evidenceEpoch: running.evidenceEpoch,
    });
    expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeTrue();
    expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(queuedBefore);
    expect(repositories.getDashboardConcurrencyTarget()).toBe(0);
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    database.close();
  }
});
