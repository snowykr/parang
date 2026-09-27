import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  qualityProductionAdmissionSchema,
  type QualityProductionAdmission,
} from "../src/review/review-publication-authority.js";
import type { QualityEventPayload, QualityFinal, QualitySnapshot } from "../src/review/review-result.js";
import type { ReviewAnalysisCompletion, ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import type { NativeAttemptReceipt, NativeLineageReceipt } from "../src/runtime/review-native-lineage.js";
import { ParangDatabase } from "../src/storage/database.js";
import { makeDescriptionSnapshotKey } from "../src/storage/repository-types.js";
import { qualityEvidenceBindingDigest, ReviewQualityStore } from "../src/storage/review-quality-store.js";

const start = Date.parse("2026-09-09T00:00:00.000Z");
const hour = 3_600_000;
const head = "a".repeat(40);
const base = "b".repeat(40);
const merge = "c".repeat(40);
const snapshot: Omit<QualitySnapshot, "runId"> = {
  version: 1,
  repositoryId: "production-fixture",
  prNumber: 17,
  headSha: head,
  baseSha: base,
  mergeBaseSha: merge,
  corpusDigest: "1".repeat(64),
  allowedCommitIds: [head, base, merge],
  scope: ["src/service.ts"],
};
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});
function fixture(file = false) {
  const directory = file ? mkdtempSync(join(tmpdir(), "parang-quality-production-private-")) : null;
  if (directory) {
    chmodSync(directory, 0o700);
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  }
  const path = directory ? join(directory, "fixture.sqlite") : ":memory:";
  let db = new ParangDatabase(path);
  if (directory) chmodSync(path, 0o600);
  cleanup.push(() => db.close());
  let now = start + 1_000;
  let store = new ReviewQualityStore(db, () => now);
  const admission: QualityProductionAdmission = {
    jobId: "job-production",
    jobClaimToken: "run-claim-production",
    evidenceEpoch: "2".repeat(64),
    requestEpoch: new Date(start - 1_000).toISOString(),
    requestAuthority: "assignment",
    reviewConfigId: "3".repeat(64),
    policyDigest: "4".repeat(64),
    description: {
      observedDescriptionDigest: "5".repeat(64),
      projectionDigest: "6".repeat(64),
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: snapshot.repositoryId,
        pullRequestNumber: snapshot.prNumber,
        headSha: head,
        baseSha: base,
        observedDescriptionDigest: "5".repeat(64),
      }),
    },
    ciFingerprint: "7".repeat(64),
    admittedViewerLogin: "review-bot",
    publicationTarget: "formal_review",
    requestedPreset: "production-review",
    profileDigest: "8".repeat(64),
    runtimeDigest: "9".repeat(64),
    promptDigest: "a".repeat(64),
    claimStartedAt: start,
    observedCiFingerprint: "b".repeat(64),
  };
  db.transaction(() => {
    db.sqlite
      .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled,
      created_at, updated_at, review_config_id, policy_digest) VALUES (?, 'github', '1701', 'fixture', 'repository',
      'main', 1, ?, ?, ?, ?)`)
      .run(
        snapshot.repositoryId,
        new Date(start).toISOString(),
        new Date(start).toISOString(),
        admission.reviewConfigId,
        admission.policyDigest,
      );
    db.sqlite
      .query(`INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha,
      observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)`)
      .run(
        snapshot.repositoryId,
        snapshot.prNumber,
        head,
        base,
        admission.description.observedDescriptionDigest,
        admission.description.projectionDigest,
        new Date(start).toISOString(),
      );
    db.sqlite
      .query(`INSERT INTO review_requests (repository_id, pull_request_number, head_sha, requested_at,
      source, observed_at, request_epoch) VALUES (?, ?, ?, ?, 'poll', ?, ?)`)
      .run(
        snapshot.repositoryId,
        snapshot.prNumber,
        head,
        admission.requestEpoch!,
        admission.requestEpoch!,
        admission.requestEpoch!,
      );
    db.sqlite
      .query(`INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id,
      state, requested_at, started_at, heartbeat_at, lease_expires_at, claim_token, evidence_epoch, request_epoch,
      ci_fingerprint, policy_digest, observed_description_digest, projection_digest, request_authority)
      VALUES (?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        admission.jobId,
        snapshot.repositoryId,
        snapshot.prNumber,
        head,
        base,
        admission.reviewConfigId,
        admission.requestEpoch!,
        new Date(start).toISOString(),
        new Date(start).toISOString(),
        new Date(start + 2 * hour).toISOString(),
        admission.jobClaimToken,
        admission.evidenceEpoch,
        admission.requestEpoch!,
        admission.ciFingerprint!,
        admission.policyDigest,
        admission.description.observedDescriptionDigest,
        admission.description.projectionDigest,
        admission.requestAuthority,
      );
    db.sqlite
      .query(`INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch, request_epoch,
      ci_fingerprint, phase) VALUES (?, ?, 1, 'RUNNING', ?, ?, ?, ?, 'controller')`)
      .run(
        admission.jobClaimToken,
        admission.jobId,
        new Date(start).toISOString(),
        admission.evidenceEpoch,
        admission.requestEpoch!,
        admission.ciFingerprint!,
      );
  });
  return {
    admission,
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    setNow(value: number) {
      now = value;
    },
    reopen() {
      db.close();
      db = new ParangDatabase(path);
      store = new ReviewQualityStore(db, () => now);
    },
  };
}
function nativeWorker(id: string, sequences: number[], dispatchOrder: number): NativeAttemptReceipt {
  return {
    subagentId: id,
    agentId: id,
    sessionId: `session-${id}`,
    ownerId: "main",
    ownerSessionId: "session-main",
    toolCallId: `dispatch-${id}`,
    jobId: `native-job-${id}`,
    generation: "generation-1",
    contractSha256: "b".repeat(64),
    explicitSchema: true,
    status: "completed",
    failures: [],
    resourceRunIds: [`resource-${id}`],
    evidenceSequences: sequences,
    dispatchOrder,
    cleanupOrder: dispatchOrder + 1,
    jobPromiseResolved: true,
    registryRemoved: true,
    disposeResolved: true,
    settlement: "settled",
  };
}
function seal(f: ReturnType<typeof fixture>, production = true) {
  const run = f.store.createRun({
    mode: "improved",
    snapshot,
    ...(production ? { productionAdmission: f.admission } : {}),
  });
  f.store.bindRoot(run.runId, { agentId: "main", sessionId: "session-main" });
  let sequence = 0;
  const emit = (owner: string, payload: QualityEventPayload) => {
    const raw = JSON.stringify(payload);
    return f.store.appendRecord({
      runId: run.runId,
      sequence: ++sequence,
      agentId: owner,
      sessionId: `session-${owner}`,
      taskDepth: 1,
      toolCallId: `evidence-${sequence}`,
      kind: "evidence",
      payload,
      bytes: Buffer.byteLength(raw),
      sha256: sha256Hex(raw),
    }).id!;
  };
  const initialEvidence = emit("initial", {
    version: 1,
    kind: "evidence",
    localKey: "source-initial",
    source: { kind: "code", sha: head, path: "src/service.ts", lineStart: 1, lineEnd: 2 },
    observation: "Both callers check the empty-input return before dereferencing.",
  });
  const initialStage = emit("initial", {
    version: 1,
    kind: "stage",
    stage: "initial",
    scope: snapshot.scope,
    evidenceIds: [initialEvidence],
  });
  const sweepEvidence = emit("sweep", {
    version: 1,
    kind: "evidence",
    localKey: "source-sweep",
    source: { kind: "code", sha: head, path: "src/service.ts", lineStart: 1, lineEnd: 2 },
    observation: "The omission sweep checks the other consumer and finds the same guard.",
  });
  const sweepStage = emit("sweep", {
    version: 1,
    kind: "stage",
    stage: "omission",
    scope: snapshot.scope,
    evidenceIds: [sweepEvidence],
  });
  const lineage: NativeLineageReceipt = {
    rootAgentId: "main",
    rootSessionId: "session-main",
    attempts: [nativeWorker("initial", [1, 2], 1), nativeWorker("sweep", [3, 4], 4)],
    replacements: [],
  };
  const permit = f.store.issueAttempt(run.runId, "initial");
  const result: QualityFinal = {
    version: 1,
    runId: run.runId,
    repositoryId: snapshot.repositoryId,
    prNumber: snapshot.prNumber,
    headSha: head,
    baseSha: base,
    mergeBaseSha: merge,
    corpusDigest: snapshot.corpusDigest,
    verdict: "APPROVED",
    summary:
      "The service changes retain an empty-input return that both callers guard before dereferencing; no blocking caller regression was found.",
    verificationSummary: "Independent static inspection confirmed both caller guards; no PR code was executed.",
    nonBlockingObservations: [],
    initialStageIds: [initialStage],
    omissionStageIds: [sweepStage],
    findings: [],
    axisCoverage: {
      A1: { summary: "Both passes checked the empty-input contract." },
      A2: { summary: "Both passes checked callers' failure handling." },
      A3: { summary: "Both passes checked callers' trust boundaries." },
      A4: { summary: "Both passes checked callers' resource usage." },
      A5: { summary: "Both passes checked guard maintainability." },
    },
    limitations: [],
  };
  const payload = { permit, result };
  const raw = JSON.stringify(payload);
  const final: ReviewAnalysisRecord = {
    runId: run.runId,
    sequence: ++sequence,
    agentId: "main",
    sessionId: "session-main",
    taskDepth: 0,
    toolCallId: "submit-final",
    kind: "final",
    payload,
    bytes: Buffer.byteLength(raw),
    sha256: sha256Hex(raw),
    nativeLineage: lineage,
  };
  f.store.appendRecord(final);
  f.store.receiveAttempt(run.runId, permit.attemptId, sequence);
  const completion: ReviewAnalysisCompletion = {
    runId: run.runId,
    final,
    recordCount: sequence,
    sessionIds: ["session-main", "session-initial", "session-sweep"],
    nativeLineage: lineage,
  };
  const expected = qualityEvidenceBindingDigest({
    snapshot: f.store.getRun(run.runId).snapshot!,
    records: f.store.getRecords(run.runId).records,
    final: result,
    nativeCompletion: completion,
  });
  const sealed = f.store.seal(run.runId, permit.attemptId, completion, (input) => {
    if (input.bindingDigest !== expected) throw new Error("Fixture binding mismatch");
  });
  if (!sealed.ok) throw new Error(JSON.stringify(sealed.errors));
  return { run, sealed: sealed.value, completion };
}
function counts(f: ReturnType<typeof fixture>) {
  return {
    runs: f.db.sqlite.query<{ count: number }, []>("SELECT count(*) AS count FROM review_quality_runs").get()!.count,
    admissions: f.db.sqlite
      .query<{ count: number }, []>("SELECT count(*) AS count FROM review_quality_production_admissions")
      .get()!.count,
  };
}

test("initial production admission derives exact immutable publisher authority and survives file reopen", () => {
  const f = fixture(true);
  const s = seal(f);
  const authority = f.store.readPublicationAuthority(s.run.runId, s.sealed.digest);
  expect(authority).toMatchObject({
    qualityRunId: s.run.runId,
    sealDigest: s.sealed.digest,
    snapshotDigest: s.run.snapshotDigest,
    publicationTarget: "formal_review",
    viewerLogin: "review-bot",
    owner: { jobId: f.admission.jobId, jobClaimToken: f.admission.jobClaimToken, jobEpoch: f.admission.evidenceEpoch },
    identity: {
      channel: "review",
      repositoryId: snapshot.repositoryId,
      pullRequestNumber: snapshot.prNumber,
      headSha: head,
      baseSha: base,
      verdict: "APPROVED",
      evidenceEpoch: f.admission.evidenceEpoch,
      requestEpoch: f.admission.requestEpoch,
      ciFingerprint: f.admission.ciFingerprint,
      reviewConfigId: f.admission.reviewConfigId,
      policyDigest: f.admission.policyDigest,
      ...f.admission.description,
    },
  });
  if (!authority) throw new Error("Expected production publication authority");
  expect(authority.body).not.toBe(s.sealed.body);
  expect(authority.bodyDigest).toBe(sha256Hex(authority.body));
  expect(s.sealed.body).toStartWith("## Verdict\n");
  expect(s.sealed.body).toContain("## Reviewed snapshot");
  expect(authority.body.split("\n").filter((line) => line.startsWith("#"))).toEqual([
    "# **Verdict**",
    "## **Summary**",
    "## **Findings / Required Changes**",
    "## **CI / Verification**",
    "## **Axis Coverage**",
  ]);
  expect(authority.body).not.toContain("## Reviewed snapshot");
  expect(authority?.body).not.toContain("<!-- parang:");
  expect(Object.isFrozen(authority?.identity)).toBe(true);
  expect(s.run.startedAt).toBe(start);
  expect(s.run.deadlineMs).toBe(start + hour);
  expect(f.store.getRun(s.run.runId).status).toBe("SEALED_NO_POST");
  f.reopen();
  expect(f.store.readPublicationAuthority(s.run.runId, s.sealed.digest)).toEqual(authority);
});

test("evaluation seals cannot be promoted, including post-create SQL admission attachment", () => {
  const f = fixture();
  const s = seal(f, false);
  expect(s.sealed.body).toStartWith("## Verdict\n");
  expect(s.sealed.body).toContain("## Reviewed snapshot");
  expect(f.store.readPublicationAuthority(s.run.runId, s.sealed.digest)).toBeNull();
  expect(() =>
    f.db.sqlite
      .query("UPDATE review_quality_runs SET production_admission_digest = ? WHERE run_id = ?")
      .run("d".repeat(64), s.run.runId),
  ).toThrow("immutable");
  expect(() =>
    f.db.sqlite
      .query(`INSERT INTO review_quality_production_admissions
    (quality_run_id, job_id, job_claim_token, evidence_epoch, snapshot_digest, admission_digest, admission_json, admitted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        s.run.runId,
        f.admission.jobId,
        f.admission.jobClaimToken,
        f.admission.evidenceEpoch,
        s.run.snapshotDigest,
        "d".repeat(64),
        JSON.stringify(f.admission),
        start,
      ),
  ).toThrow("initially bound");
  expect(f.store.readPublicationAuthority(s.run.runId, s.sealed.digest)).toBeNull();
});

test("baseline production and mismatched start/retry admission are rejected without partial rows", () => {
  const f = fixture();
  expect(() => f.store.createRun({ mode: "baseline", snapshot, productionAdmission: f.admission })).toThrow("improved");
  expect(() =>
    f.store.createRun({
      mode: "improved",
      snapshot,
      productionAdmission: f.admission,
      preparationStartedAt: start + 1,
    }),
  ).toThrow("original job claim start");
  expect(() =>
    f.store.createRun({ mode: "improved", snapshot, productionAdmission: f.admission, retryOf: "other" }),
  ).toThrow();
  expect(counts(f)).toEqual({ runs: 0, admissions: 0 });
});

test("forged claim fields, disabled/current configuration and absent description cannot admit production", () => {
  const changes: Array<(admission: QualityProductionAdmission) => void> = [
    (value) => {
      value.jobId = "different-job";
    },
    (value) => {
      value.jobClaimToken = "different-claim";
    },
    (value) => {
      value.evidenceEpoch = "e".repeat(64);
    },
    (value) => {
      value.requestEpoch = "different-request";
    },
    (value) => {
      value.ciFingerprint = "e".repeat(64);
    },
    (value) => {
      value.reviewConfigId = "different-config";
    },
    (value) => {
      value.policyDigest = "e".repeat(64);
    },
    (value) => {
      value.requestAuthority = "manual";
    },
    (value) => {
      value.claimStartedAt += 1;
    },
    (value) => {
      value.description.observedDescriptionDigest = "e".repeat(64);
    },
    (value) => {
      value.description.projectionDigest = "e".repeat(64);
    },
    (value) => {
      value.description.descriptionSnapshotKey = "forged";
    },
  ];
  for (const change of changes) {
    const f = fixture();
    const admission = structuredClone(f.admission);
    change(admission);
    expect(() => f.store.createRun({ mode: "improved", snapshot, productionAdmission: admission })).toThrow();
    expect(counts(f)).toEqual({ runs: 0, admissions: 0 });
  }
  for (const sql of [
    "UPDATE repositories SET enabled = 0",
    "UPDATE repositories SET review_config_id = 'stale'",
    "UPDATE repositories SET policy_digest = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'",
    "DELETE FROM review_description_snapshots",
    "UPDATE review_requests SET cleared_at = '2026-09-09T00:00:00Z'",
    "UPDATE review_runs SET state = 'FAILED'",
    "UPDATE review_runs SET started_at = '2026-09-09T00:00:01Z'",
    "UPDATE review_jobs SET lease_expires_at = '2026-09-09T00:00:00Z'",
  ]) {
    const f = fixture();
    f.db.sqlite.exec(sql);
    expect(() => f.store.createRun({ mode: "improved", snapshot, productionAdmission: f.admission })).toThrow();
    expect(counts(f)).toEqual({ runs: 0, admissions: 0 });
  }
});

test("one claim cannot obtain a fresh root, even after failure, and insertion is atomic", () => {
  const f = fixture();
  const first = f.store.createRun({ mode: "improved", snapshot, productionAdmission: f.admission });
  f.store.finish(first.runId, "FAILED", "native_failed");
  expect(() => f.store.createRun({ mode: "improved", snapshot, productionAdmission: f.admission })).toThrow();
  expect(counts(f)).toEqual({ runs: 1, admissions: 1 });
  expect(f.store.readPublicationAuthority(first.runId, "f".repeat(64))).toBeNull();
  const atomic = fixture();
  atomic.db.sqlite.exec(`CREATE TRIGGER fixture_admission_failure BEFORE INSERT ON review_quality_production_admissions
    BEGIN SELECT RAISE(ABORT, 'fixture admission failure'); END;`);
  expect(() => atomic.store.createRun({ mode: "improved", snapshot, productionAdmission: atomic.admission })).toThrow(
    "fixture admission failure",
  );
  expect(counts(atomic)).toEqual({ runs: 0, admissions: 0 });
});

test("authority lookup permits publication-only recovery after the analysis claim stops running", () => {
  const f = fixture();
  const s = seal(f);
  const before = f.store.readPublicationAuthority(s.run.runId, s.sealed.digest);
  f.db.sqlite.exec(
    "UPDATE review_jobs SET state = 'COMPLETED', claim_token = NULL; UPDATE review_runs SET state = 'COMPLETED'",
  );
  expect(before).not.toBeNull();
  expect(f.store.readPublicationAuthority(s.run.runId, s.sealed.digest)).toEqual(before);
  expect(f.store.readPublicationAuthority(s.run.runId, "f".repeat(64))).toBeNull();
  expect(f.store.readPublicationAuthority("unknown", s.sealed.digest)).toBeNull();
});

test("comment target/reason is initially bound; malformed target and digest inputs are rejected", () => {
  const f = fixture();
  f.admission.publicationTarget = "comment_review";
  f.admission.commentReason = "self_authored";
  const s = seal(f);
  expect(f.store.readPublicationAuthority(s.run.runId, s.sealed.digest)).toMatchObject({
    publicationTarget: "comment_review",
    commentReason: "self_authored",
  });
  expect(
    qualityProductionAdmissionSchema.safeParse({ ...f.admission, publicationTarget: "formal_review" }).success,
  ).toBe(false);
  expect(qualityProductionAdmissionSchema.safeParse({ ...f.admission, profileDigest: "not-a-digest" }).success).toBe(
    false,
  );
  expect(qualityProductionAdmissionSchema.safeParse({ ...f.admission, publisherToken: "forbidden" }).success).toBe(
    false,
  );
  expect(() =>
    f.db.sqlite
      .query("UPDATE review_quality_production_admissions SET admission_json = ? WHERE quality_run_id = ?")
      .run(JSON.stringify({ ...f.admission, publicationTarget: "formal_review" }), s.run.runId),
  ).toThrow("immutable");
});

test("authority derivation detects corruption of snapshot, raw evidence, body, target and admission digest", () => {
  for (const damage of ["snapshot", "record", "body", "target", "digest"] as const) {
    const f = fixture();
    const s = seal(f);
    expect(f.store.readPublicationAuthority(s.run.runId, s.sealed.digest)).not.toBeNull();
    if (damage === "snapshot")
      f.db.sqlite
        .query("UPDATE review_quality_runs SET snapshot_json = ? WHERE run_id = ?")
        .run(JSON.stringify({ ...s.run.snapshot, corpusDigest: "f".repeat(64) }), s.run.runId);
    else if (damage === "record") {
      f.db.sqlite.exec("DROP TRIGGER review_quality_records_immutable");
      f.db.sqlite
        .query("UPDATE review_quality_records SET payload_json = '{}' WHERE run_id = ? AND sequence = 1")
        .run(s.run.runId);
    } else if (damage === "body") {
      f.db.sqlite.exec("DROP TRIGGER review_quality_results_immutable");
      f.db.sqlite
        .query("UPDATE review_quality_results SET body = 'forged', body_digest = ? WHERE run_id = ?")
        .run(sha256Hex("forged"), s.run.runId);
    } else {
      f.db.sqlite.exec("DROP TRIGGER review_quality_admission_immutable");
      if (damage === "target")
        f.db.sqlite
          .query("UPDATE review_quality_production_admissions SET admission_json = ? WHERE quality_run_id = ?")
          .run(
            JSON.stringify({ ...f.admission, publicationTarget: "comment_review", commentReason: "self_authored" }),
            s.run.runId,
          );
      else
        f.db.sqlite
          .query("UPDATE review_quality_production_admissions SET admission_digest = ? WHERE quality_run_id = ?")
          .run("f".repeat(64), s.run.runId);
    }
    expect(f.store.readPublicationAuthority(s.run.runId, s.sealed.digest)).toBeNull();
  }
});

test("terminal retention purges admission secrets but preserves claim tombstones and cannot republish", () => {
  const f = fixture();
  const s = seal(f);
  f.setNow(f.store.getRun(s.run.runId).purgeAfter!);
  expect(f.store.purgeExpired()).toBe(1);
  expect(f.store.readPublicationAuthority(s.run.runId, s.sealed.digest)).toBeNull();
  const tombstone = f.db.sqlite
    .query<
      { admission_json: string | null; job_claim_token: string; admission_digest: string; purged_at: number },
      [string]
    >(
      "SELECT admission_json, job_claim_token, admission_digest, purged_at FROM review_quality_production_admissions WHERE quality_run_id = ?",
    )
    .get(s.run.runId)!;
  expect(tombstone.admission_json).toBeNull();
  expect(tombstone.job_claim_token).toBe(f.admission.jobClaimToken);
  expect(tombstone.admission_digest).toMatch(/^[a-f0-9]{64}$/);
  expect(tombstone.purged_at).toBe(f.store.getRun(s.run.runId).purgedAt!);
  expect(() =>
    f.db.sqlite.query("DELETE FROM review_quality_production_admissions WHERE quality_run_id = ?").run(s.run.runId),
  ).toThrow("tombstones");
  f.db.sqlite.query("UPDATE review_jobs SET lease_expires_at = ?").run(new Date(start + 40 * 24 * hour).toISOString());
  expect(() => f.store.createRun({ mode: "improved", snapshot, productionAdmission: f.admission })).toThrow();
  expect(counts(f)).toEqual({ runs: 1, admissions: 1 });
});
