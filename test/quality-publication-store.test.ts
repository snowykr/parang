import { afterEach, expect, setSystemTime, test } from "bun:test";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import {
  buildQualityPublicationBody,
  type PublishedQualityAuthority,
  type QualityProductionAdmission,
} from "../src/review/review-publication-authority.js";
import type { QualityEventPayload, QualityFinal, QualitySnapshot } from "../src/review/review-result.js";
import type { ReviewAnalysisCompletion, ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import type { NativeAttemptReceipt, NativeLineageReceipt } from "../src/runtime/review-native-lineage.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  PublicationIdentityConflictError,
  publicationMarkerV2,
  type PublicationTarget,
} from "../src/storage/repository-types.js";
import { qualityEvidenceBindingDigest, ReviewQualityStore } from "../src/storage/review-quality-store.js";
import { publishReview } from "../src/workers/publication.js";

const databases: ParangDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const mergeBaseSha = "c".repeat(40);
const reviewConfigId = "d".repeat(64);
const policyDigest = "e".repeat(64);
const requestEpoch = "2026-08-29T00:00:00.000Z";
const repository = {
  id: "quality-publication",
  provider: "github" as const,
  externalId: "acme/quality-publication",
  owner: "acme",
  name: "quality-publication",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: true,
  reviewConfigId,
  policyDigest,
};
const snapshot: Omit<QualitySnapshot, "runId"> = {
  version: 1,
  repositoryId: repository.id,
  prNumber: 7,
  headSha,
  baseSha,
  mergeBaseSha,
  corpusDigest: "f".repeat(64),
  allowedCommitIds: [headSha, baseSha, mergeBaseSha],
  scope: ["src/producer.ts"],
};
const description = createDescriptionObservationV1({
  title: "Publication",
  body: "Exact quality publication authority",
});

function worker(id: string, sequences: number[], order: number): NativeAttemptReceipt {
  return {
    subagentId: id,
    agentId: id,
    sessionId: `session-${id}`,
    ownerId: "main",
    ownerSessionId: "session-main",
    toolCallId: `dispatch-${id}`,
    jobId: `native-${id}`,
    generation: "generation-1",
    contractSha256: "1".repeat(64),
    explicitSchema: true,
    status: "completed",
    failures: [],
    resourceRunIds: [`resource-${id}`],
    evidenceSequences: sequences,
    dispatchOrder: order,
    cleanupOrder: order + 1,
    jobPromiseResolved: true,
    registryRemoved: true,
    disposeResolved: true,
    settlement: "settled",
  };
}

/** Exercise production admission and actual quality graph sealing; no fabricated publication certificates. */
function fixture(
  target: PublicationTarget = "formal_review",
  production = true,
  shared?: { database: ParangDatabase; pullRequestNumber: number },
) {
  const database = shared?.database ?? new ParangDatabase(":memory:");
  if (!shared) databases.push(database);
  const pullRequestNumber = shared?.pullRequestNumber ?? 7;
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const ciFingerprint = sha256Hex(canonicalizeJson({ headSha, status: "PASSED", running: false }));
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    pullRequestNumber,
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
  if (!queued) throw new Error("Expected real queued production job");
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint)
    throw new Error("Expected real claimed production job/run");
  const started = database.sqlite
    .query<{ started_at: string }, [string]>("SELECT started_at FROM review_runs WHERE id = ?")
    .get(job.claimToken);
  if (!started) throw new Error("Missing owner run");
  const admission: QualityProductionAdmission = {
    jobId: job.id,
    jobClaimToken: job.claimToken,
    evidenceEpoch: job.evidenceEpoch,
    requestEpoch: job.requestEpoch,
    ciFingerprint: job.ciFingerprint,
    requestAuthority: "assignment",
    reviewConfigId,
    policyDigest,
    description: {
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
    },
    admittedViewerLogin: "reviewer",
    publicationTarget: target,
    ...(target === "comment_review" ? { commentReason: "self_authored" as const } : {}),
    requestedPreset: "quality",
    profileDigest: "2".repeat(64),
    runtimeDigest: "3".repeat(64),
    promptDigest: "4".repeat(64),
    claimStartedAt: Date.parse(started.started_at),
    observedCiFingerprint: "5".repeat(64),
  };
  const store = new ReviewQualityStore(database);
  const run = store.createRun({
    mode: "improved",
    snapshot: { ...snapshot, prNumber: pullRequestNumber },
    ...(production ? { productionAdmission: admission } : {}),
  });
  store.bindRoot(run.runId, { agentId: "main", sessionId: "session-main" });
  let sequence = 0;
  const records: ReviewAnalysisRecord[] = [];
  const record = (
    owner: string,
    kind: ReviewAnalysisRecord["kind"],
    payload: unknown,
    nativeLineage?: NativeLineageReceipt,
  ): ReviewAnalysisRecord => {
    const raw = JSON.stringify(payload);
    const value: ReviewAnalysisRecord = {
      runId: run.runId,
      sequence: ++sequence,
      agentId: owner,
      sessionId: `session-${owner}`,
      taskDepth: owner === "main" ? 0 : 1,
      toolCallId: `call-${sequence}`,
      kind,
      payload,
      sha256: sha256Hex(raw),
      bytes: Buffer.byteLength(raw),
      ...(nativeLineage ? { nativeLineage } : {}),
    };
    records.push(value);
    return value;
  };
  const emit = (owner: string, payload: QualityEventPayload): string => {
    const ack = store.appendRecord(record(owner, "evidence", payload));
    if (!ack.id) throw new Error("Expected typed evidence record");
    return ack.id;
  };
  const initialEvidence = emit("initial", {
    version: 1,
    kind: "evidence",
    localKey: "initial-code",
    source: { kind: "code", sha: headSha, path: "src/producer.ts", lineStart: 1, lineEnd: 2 },
    observation: "The changed producer preserves its guarded return path.",
  });
  const initial = emit("initial", {
    version: 1,
    kind: "stage",
    stage: "initial",
    scope: snapshot.scope,
    evidenceIds: [initialEvidence],
  });
  const sweepEvidence = emit("sweep", {
    version: 1,
    kind: "evidence",
    localKey: "sweep-code",
    source: { kind: "code", sha: headSha, path: "src/producer.ts", lineStart: 1, lineEnd: 2 },
    observation: "The independent sweep found no missing branch in the changed producer.",
  });
  const sweep = emit("sweep", {
    version: 1,
    kind: "stage",
    stage: "omission",
    scope: snapshot.scope,
    evidenceIds: [sweepEvidence],
  });
  const final: QualityFinal = {
    version: 1,
    runId: run.runId,
    repositoryId: repository.id,
    prNumber: pullRequestNumber,
    headSha,
    baseSha,
    mergeBaseSha,
    corpusDigest: snapshot.corpusDigest,
    verdict: "APPROVED",
    summary:
      "The producer changes preserve the guarded return path; independent inspection found no missing branch or blocking regression.",
    verificationSummary: "Independent static inspection covered the guarded return path; no tests were executed.",
    nonBlockingObservations: [],
    initialStageIds: [initial],
    omissionStageIds: [sweep],
    findings: [],
    axisCoverage: {
      A1: {
        summary: "Both passes checked the guarded return behavior.",
      },
      A2: {
        summary: "Both passes checked the producer's failure paths.",
      },
      A3: {
        summary: "Both passes checked the producer's trust boundaries.",
      },
      A4: {
        summary: "Both passes checked the producer's resource usage.",
      },
      A5: {
        summary: "Both passes checked the producer's maintainability.",
      },
    },
    limitations: [],
  };
  const lineage: NativeLineageReceipt = {
    rootAgentId: "main",
    rootSessionId: "session-main",
    attempts: [worker("initial", [1, 2], 1), worker("sweep", [3, 4], 4)],
    replacements: [],
  };
  const permit = store.issueAttempt(run.runId, "initial");
  const finalRecord = record("main", "final", { permit, result: final }, lineage);
  store.appendRecord(finalRecord);
  store.receiveAttempt(run.runId, permit.attemptId, finalRecord.sequence);
  const completion: ReviewAnalysisCompletion = {
    runId: run.runId,
    final: finalRecord,
    sessionIds: ["session-main", "session-initial", "session-sweep"],
    recordCount: sequence,
    nativeLineage: lineage,
  };
  const expectedBinding = qualityEvidenceBindingDigest({
    snapshot: store.getRun(run.runId).snapshot!,
    records,
    final,
    nativeCompletion: completion,
  });
  // Physical corpus verification is tested by the runner. This fixture checks the exact complete storage binding.
  const sealed = store.seal(run.runId, permit.attemptId, completion, (input) => {
    if (input.bindingDigest !== expectedBinding || qualityEvidenceBindingDigest(input) !== expectedBinding)
      throw new Error("Evidence verification binding mismatch");
  });
  if (!sealed.ok) throw new Error(JSON.stringify(sealed.errors));
  return { database, repositories, store, run, job, admission, sealed: sealed.value };
}

function publication(f: ReturnType<typeof fixture>) {
  const authority = f.store.readPublicationAuthority(f.run.runId, f.sealed.digest);
  if (!authority) throw new Error("Expected actual production publication authority");
  const input = {
    ...authority.identity,
    body: buildQualityPublicationBody(authority),
    sourceQualityRunId: authority.qualityRunId,
    sourceSealDigest: authority.sealDigest,
    sourceAuthority: authority,
  };
  const action = f.repositories.materializePublicationIntentV2(input);
  return { authority, input, action };
}

function reserve(f: ReturnType<typeof fixture>, p = publication(f)) {
  const reservation = f.repositories.reservePublicationIntentV2(
    p.action.intentId,
    p.action.actionId,
    p.authority.owner,
  );
  if (!reservation) throw new Error("Expected production publication reservation");
  const fence = {
    ...p.action,
    actionKey: publicationActionKeyV2(p.authority.identity),
    bodyDigest: publicationBodyDigestV2(p.input.body),
    claimToken: reservation.claimToken,
    target: p.authority.publicationTarget,
  };
  return { ...p, reservation, fence };
}

function state(f: ReturnType<typeof fixture>, actionId: string) {
  return f.database.sqlite
    .query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE id = ?")
    .get(actionId)?.state;
}

function finishPublicationPending(f: ReturnType<typeof fixture>, authority: PublishedQualityAuthority) {
  f.repositories.failReviewJob(
    authority.owner.jobId,
    authority.owner.jobClaimToken,
    "publication_pending",
    { phase: "publication", code: "publication_pending" },
    {
      kind: "publication_reconciliation",
      code: "publication_pending",
      phase: "publication",
      retry: "publication",
      detail: { phase: "publication", code: "publication_pending" },
      evidenceEpoch: authority.identity.evidenceEpoch,
      ...(authority.identity.requestEpoch === undefined ? {} : { requestEpoch: authority.identity.requestEpoch }),
      ...(authority.identity.ciFingerprint === undefined ? {} : { ciFingerprint: authority.identity.ciFingerprint }),
    },
  );
}

for (const target of ["formal_review", "comment_review"] as const) {
  test(`quality source materializes exact ${target} bytes and confirms only its admitted owner`, () => {
    const f = fixture(target);
    const p = reserve(f);
    expect(p.authority.body).not.toBe(f.sealed.body);
    expect(p.authority.bodyDigest).toBe(sha256Hex(p.authority.body));
    expect(f.sealed.body).toStartWith("## Verdict\n");
    expect(f.sealed.body).toContain("## Reviewed snapshot");
    const headings = p.authority.body.split("\n").filter((line) => line.startsWith("#"));
    expect(headings).toEqual([
      "# **Verdict**",
      "## **Summary**",
      "## **Findings / Required Changes**",
      "## **CI / Verification**",
      "## **Axis Coverage**",
    ]);
    expect(p.authority.body).not.toContain("## Reviewed snapshot");
    expect(f.repositories.materializePublicationIntentV2(p.input)).toEqual(p.action);
    const source = f.database.sqlite
      .query<{ source_json: string; body_digest: string; target: string }, [string]>(
        "SELECT source_json, body_digest, target FROM review_quality_publication_sources WHERE publication_intent_id = ?",
      )
      .get(p.action.intentId);
    expect(source).toEqual({
      source_json: canonicalizeJson(p.authority as unknown as JsonValue),
      body_digest: publicationBodyDigestV2(p.input.body),
      target,
    });
    expect(
      f.database.sqlite
        .query(
          "SELECT source_tree_id, source_snapshot_digest, accepted_synthesis_digest FROM review_publication_intents WHERE id = ?",
        )
        .get(p.action.intentId),
    ).toEqual({ source_tree_id: null, source_snapshot_digest: null, accepted_synthesis_digest: null });
    expect(p.input.body).toBe(
      p.authority.body +
        "\n\n" +
        publicationMarkerV2(p.authority.identity) +
        (target === "comment_review" ? `\n<!-- parang:gjc-comment-review:${headSha} -->` : ""),
    );
    expect(
      f.repositories.fencePublicationV2({
        ...p.fence,
        target: target === "formal_review" ? "comment_review" : "formal_review",
      }),
    ).toBe(false);
    expect(f.repositories.fencePublicationV2(p.fence)).toBe(true);
    expect(f.repositories.fencePublicationV2(p.fence)).toBe(false);
    expect(f.repositories.confirmPublicationPostV2({ ...p.action, publicationTarget: target })).toBe(true);
    expect(state(f, p.action.actionId)).toBe("CONFIRMED");
    expect(
      f.database.sqlite.query("SELECT state, claim_token FROM review_jobs WHERE id = ?").get(p.authority.owner.jobId),
    ).toEqual({ state: "COMPLETED", claim_token: null });
    expect(
      f.database.sqlite
        .query("SELECT state, verdict FROM review_runs WHERE id = ?")
        .get(p.authority.owner.jobClaimToken),
    ).toEqual({ state: "COMPLETED", verdict: "APPROVED" });
    expect(f.store.readPublicationAuthority(f.run.runId, f.sealed.digest)).toEqual(p.authority);
    expect(
      f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, p.authority.owner),
    ).toBeNull();
  });
}

test("quality publication rejects source, body, viewer and auxiliary identity drift without creating another action", () => {
  const f = fixture();
  const p = publication(f);
  for (const patch of [
    { requestEpoch: "different" },
    { ciFingerprint: "5".repeat(64) },
    { reviewConfigId: "different" },
    { policyDigest: "6".repeat(64) },
    { projectionDigest: "7".repeat(64) },
    { observedDescriptionDigest: "8".repeat(64) },
    { descriptionSnapshotKey: "different" },
    { body: `changed\n${publicationMarkerV2(p.authority.identity)}` },
    { body: `${f.sealed.body}\n\n${publicationMarkerV2(p.authority.identity)}` },
    { sourceSealDigest: "9".repeat(64) },
    { sourceQualityRunId: "00000000-0000-4000-8000-000000000000" },
    { sourceAuthority: { ...p.authority, viewerLogin: "different" } },
    { sourceAuthority: { ...p.authority, owner: { ...p.authority.owner, jobClaimToken: "different" } } },
    { sourceAuthority: { ...p.authority, snapshotDigest: "0".repeat(64) } },
  ])
    expect(() => f.repositories.materializePublicationIntentV2({ ...p.input, ...patch })).toThrow(
      PublicationIdentityConflictError,
    );
  expect(() =>
    f.repositories.materializePublicationIntentV2({
      ...p.input,
      body: p.input.body + `\n${publicationMarkerV2(p.authority.identity)}`,
    }),
  ).toThrow();
  expect(f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId)).toBeNull();
  expect(
    f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, {
      ...p.authority.owner,
      jobClaimToken: "different",
    }),
  ).toBeNull();
  expect(f.database.sqlite.query("SELECT COUNT(*) AS count FROM action_reservations").get()).toEqual({ count: 1 });
  expect(() =>
    f.database.sqlite
      .query("UPDATE review_quality_publication_sources SET viewer_login = 'different' WHERE publication_intent_id = ?")
      .run(p.action.intentId),
  ).toThrow();
  expect(() =>
    f.database.sqlite.query("UPDATE review_quality_results SET body = 'changed' WHERE run_id = ?").run(f.run.runId),
  ).toThrow();
});

test("permanent no-post quality results cannot be promoted by borrowing a production authority", () => {
  const production = fixture();
  const p = publication(production);
  const noPost = fixture("formal_review", false);
  expect(noPost.sealed.body).toStartWith("## Verdict\n");
  expect(noPost.sealed.body).toContain("## Reviewed snapshot");
  expect(noPost.store.readPublicationAuthority(noPost.run.runId, noPost.sealed.digest)).toBeNull();
  const attempted = {
    ...p.authority,
    qualityRunId: noPost.run.runId,
    sealDigest: noPost.sealed.digest,
    body: noPost.sealed.body,
    bodyDigest: noPost.sealed.bodyDigest,
    snapshotDigest: noPost.run.snapshotDigest,
  };
  expect(() =>
    noPost.repositories.materializePublicationIntentV2({
      ...p.input,
      sourceQualityRunId: attempted.qualityRunId,
      sourceSealDigest: attempted.sealDigest,
      sourceAuthority: attempted,
    }),
  ).toThrow(PublicationIdentityConflictError);
  expect(noPost.database.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get()).toEqual({
    count: 0,
  });
});

test("released identities never rearm and current repository policy is fenced independently of the seal", () => {
  const f = fixture();
  const p = reserve(f);
  f.repositories.upsertRepository({ ...repository, policyDigest: "0".repeat(64) });
  expect(f.repositories.fencePublicationV2(p.fence)).toBe(false);
  expect(
    f.repositories.releasePublicationReservationV2(p.action.intentId, p.action.actionId, p.reservation.claimToken),
  ).toBe(true);
  f.repositories.upsertRepository(repository);
  expect(f.repositories.materializePublicationIntentV2(p.input)).toEqual(p.action);
  expect(state(f, p.action.actionId)).toBe("RELEASED");
  expect(f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, p.authority.owner)).toBeNull();
});

test("quality fence still requires the original claim lease and current reviewer assignment", () => {
  for (const drift of ["lease", "request"] as const) {
    const f = fixture();
    const p = reserve(f);
    if (drift === "lease")
      f.database.sqlite
        .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 1).toISOString(), p.authority.owner.jobId);
    else
      f.database.sqlite
        .query("UPDATE review_requests SET cleared_at = ? WHERE repository_id = ? AND pull_request_number = 7")
        .run(new Date().toISOString(), repository.id);
    expect(f.store.readPublicationAuthority(f.run.runId, f.sealed.digest)).toEqual(p.authority);
    expect(f.repositories.fencePublicationV2(p.fence)).toBe(false);
    expect(state(f, p.action.actionId)).toBe("RESERVED");
  }
});

test("reconciliation confirms an ambiguous sealed result after analysis exits without rerunning quality work", () => {
  const f = fixture("comment_review");
  const p = reserve(f);
  const records = f.store.getRecords(f.run.runId);
  const attempts = f.store.getAttempts(f.run.runId);
  expect(f.repositories.fencePublicationV2(p.fence)).toBe(true);
  expect(
    f.repositories.markPublicationPostAmbiguousV2(p.action.intentId, p.action.actionId, p.authority.publicationTarget),
  ).toBe(true);
  f.database.sqlite
    .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL, lease_expires_at = NULL WHERE id = ?")
    .run(p.authority.owner.jobId);
  f.database.sqlite.query("UPDATE review_runs SET state = 'FAILED' WHERE id = ?").run(p.authority.owner.jobClaimToken);
  const work = f.repositories.claimPublicationReconciliationWork(1)[0];
  if (!work) throw new Error("Expected read-only reconciliation work");
  expect(work.sourceQualityRunId).toBe(f.run.runId);
  expect(work.sourceSealDigest).toBe(f.sealed.digest);
  expect(work.publicationTarget).toBe("comment_review");
  expect(
    f.repositories.applyPublicationReconciliationObservation({
      ...work,
      reconciliationToken: "wrong",
      observation: "MATCH",
    }),
  ).toBe("conflict");
  expect(f.repositories.applyPublicationReconciliationObservation({ ...work, observation: "MATCH" })).toBe("confirmed");
  expect(f.repositories.applyPublicationReconciliationObservation({ ...work, observation: "MATCH" })).toBe("conflict");
  expect(f.repositories.claimPublicationReconciliationWork(1)).toEqual([]);
  expect(f.store.getRecords(f.run.runId)).toEqual(records);
  expect(f.store.getAttempts(f.run.runId)).toEqual(attempts);
  expect(f.store.readPublicationAuthority(f.run.runId, f.sealed.digest)).toEqual(p.authority);
  expect(
    f.database.sqlite
      .query("SELECT state, outcome_code FROM review_runs WHERE id = ?")
      .get(p.authority.owner.jobClaimToken),
  ).toEqual({ state: "COMPLETED", outcome_code: "publication_reconciled" });
  expect(f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, p.authority.owner)).toBeNull();
});

test("two separated absence observations terminalize the exact quality action without making it retryable", () => {
  const f = fixture();
  const p = reserve(f);
  expect(f.repositories.fencePublicationV2(p.fence)).toBe(true);
  expect(f.repositories.markPublicationPostAmbiguousV2(p.action.intentId, p.action.actionId, "formal_review")).toBe(
    true,
  );
  const first = f.repositories.claimPublicationReconciliationWork(1)[0]!;
  expect(f.repositories.applyPublicationReconciliationObservation({ ...first, observation: "NOT_OBSERVED" })).toBe(
    "inconclusive",
  );
  expect(f.repositories.claimPublicationReconciliationWork(1)).toEqual([]);
  f.database.sqlite
    .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 900_001).toISOString(), p.action.actionId);
  const second = f.repositories.claimPublicationReconciliationWork(1)[0]!;
  expect(f.repositories.applyPublicationReconciliationObservation({ ...second, observation: "NOT_OBSERVED" })).toBe(
    "absent",
  );
  expect(state(f, p.action.actionId)).toBe("ABSENT");
  expect(
    f.database.sqlite
      .query("SELECT state, outcome_code FROM review_runs WHERE id = ?")
      .get(p.authority.owner.jobClaimToken),
  ).toEqual({ state: "FAILED", outcome_code: "publication_absent" });
  expect(f.repositories.materializePublicationIntentV2(p.input)).toEqual(p.action);
  expect(f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, p.authority.owner)).toBeNull();
});

function gateway(login: string, calls: string[][]): GhGateway {
  return {
    verifyUser: async () => ({ login }),
    getPullRequest: async () => ({
      number: 7,
      authorLogin: "author",
      requestedReviewers: ["reviewer"],
      headRefOid: headSha,
      baseRefOid: baseSha,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    }),
    getPullRequestChecks: async () => [],
    run: async (args) => {
      calls.push([...args]);
      return { stdout: "[]", stderr: "", exitCode: 0 };
    },
  };
}
function dependencies(
  f: ReturnType<typeof fixture>,
  authority: PublishedQualityAuthority,
  instance: GhGateway,
  target: PublicationTarget = authority.publicationTarget,
) {
  return {
    repositories: f.repositories,
    gateway: instance,
    isCurrent: async () => true,
    pr: { owner: repository.owner, repo: repository.name, number: 7, headSha },
    body: buildQualityPublicationBody(authority),
    verifyMutationTarget: async () => target,
    jobId: authority.owner.jobId,
    jobClaimToken: authority.owner.jobClaimToken,
    ...authority.identity,
    channel: "review" as const,
    descriptionIdentity: {
      observedDescriptionDigest: authority.identity.observedDescriptionDigest,
      projectionDigest: authority.identity.projectionDigest,
      snapshotKey: authority.identity.descriptionSnapshotKey,
    },
    sourceAuthority: authority,
    sourceQualityRunId: authority.qualityRunId,
    sourceSealDigest: authority.sealDigest,
  };
}

test("publication worker rejects a changed authenticated viewer or target before POST", async () => {
  for (const drift of ["viewer", "target"] as const) {
    const f = fixture();
    const p = publication(f);
    const calls: string[][] = [];
    const outcome = await publishReview(
      "APPROVED",
      dependencies(
        f,
        p.authority,
        gateway(drift === "viewer" ? "other" : "reviewer", calls),
        drift === "target" ? "comment_review" : "formal_review",
      ),
    );
    expect(outcome.kind).toBe("stale");
    expect(outcome.code).toBe("publication_authority_mismatch");
    expect(calls.some((args) => args.includes("POST"))).toBe(false);
    expect(state(f, p.action.actionId)).toBe("RELEASED");
  }
});

test("publication worker sends the derived public COMMENT body on the review endpoint once", async () => {
  const f = fixture("comment_review");
  const p = publication(f);
  const calls: string[][] = [];
  const input = dependencies(f, p.authority, gateway("reviewer", calls));
  const result = await publishReview("APPROVED", input);
  expect(result.kind).toBe("published");
  expect(calls).toEqual([
    [
      "api",
      `repos/${repository.owner}/${repository.name}/pulls/7/reviews`,
      "--method",
      "POST",
      "--raw-field",
      "event=COMMENT",
      "--raw-field",
      `body=${p.input.body}`,
      "--raw-field",
      `commit_id=${headSha}`,
    ],
  ]);
  expect((await publishReview("APPROVED", input)).kind).toBe("duplicate");
  expect(calls.length).toBe(1);
  expect(state(f, p.action.actionId)).toBe("CONFIRMED");
});

test("failed POST remains ambiguous and reconciles without another SDK run or POST", async () => {
  const f = fixture();
  const p = publication(f);
  let posts = 0;
  const instance = gateway("reviewer", []);
  const input = dependencies(f, p.authority, {
    ...instance,
    run: async () => {
      posts++;
      throw new Error("connection lost after POST");
    },
  });
  expect((await publishReview("APPROVED", input)).kind).toBe("ambiguous");
  expect(state(f, p.action.actionId)).toBe("AMBIGUOUS");
  const work = f.repositories.claimPublicationReconciliationWork(1)[0]!;
  expect(f.repositories.applyPublicationReconciliationObservation({ ...work, observation: "MATCH" })).toBe("confirmed");
  expect((await publishReview("APPROVED", input)).kind).toBe("duplicate");
  expect(posts).toBe(1);
  expect(f.store.getAttempts(f.run.runId).length).toBe(1);
});

test("CI publication retains its own payload and rejects quality source attachment", () => {
  const f = fixture();
  const p = publication(f);
  const identity = { ...p.authority.identity, channel: "ci_failure" as const };
  const body = `CI payload retained\n${publicationMarkerV2(identity)}`;
  expect(() => f.repositories.materializePublicationIntentV2({ ...p.input, ...identity, body })).toThrow(
    PublicationIdentityConflictError,
  );
  const ci = f.repositories.materializePublicationIntentV2({ ...identity, body });
  expect(ci.body).toBe(body);
  expect(
    f.database.sqlite
      .query("SELECT COUNT(*) AS count FROM review_quality_publication_sources WHERE publication_intent_id = ?")
      .get(ci.intentId),
  ).toEqual({ count: 0 });
});

test("terminal publication-pending work resumes after the analysis deadline without another review claim or SDK run", async () => {
  const f = fixture("comment_review");
  const p = reserve(f);
  const records = f.store.getRecords(f.run.runId);
  const attempts = f.store.getAttempts(f.run.runId);
  const retryAt = new Date(Date.now() + 30_000).toISOString();
  expect(
    f.repositories.deferPublicationReservationV2(
      p.action.intentId,
      p.action.actionId,
      p.reservation.claimToken,
      retryAt,
      "temporary publication preflight failure",
    ),
  ).toBe(true);
  finishPublicationPending(f, p.authority);
  expect(f.repositories.claimReadyPublicationWork(1)).toEqual([]);
  expect(f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, p.authority.owner)).toBeNull();
  try {
    setSystemTime(new Date(f.run.deadlineMs + 1));
    const first = f.repositories.claimReadyPublicationWork(1);
    const second = f.repositories.claimReadyPublicationWork(1);
    expect(first).toEqual([{ intentId: p.action.intentId, actionId: p.action.actionId, sourceAuthority: p.authority }]);
    expect(second).toEqual(first);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    const calls: string[][] = [];
    const outcome = await publishReview(
      "APPROVED",
      dependencies(f, first[0]!.sourceAuthority, gateway("reviewer", calls)),
    );
    expect(outcome.kind).toBe("published");
    expect(calls.filter((args) => args.includes("POST")).length).toBe(1);
    expect(f.repositories.claimReadyPublicationWork(1)).toEqual([]);
    expect(
      f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, second[0]!.sourceAuthority.owner),
    ).toBeNull();
    expect(f.repositories.confirmPublicationPostV2({ ...p.action, publicationTarget: "comment_review" })).toBe(false);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    expect(f.store.getRecords(f.run.runId)).toEqual(records);
    expect(f.store.getAttempts(f.run.runId)).toEqual(attempts);
    expect(f.database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs").get()).toEqual({ count: 1 });
    expect(
      f.database.sqlite
        .query("SELECT state, outcome_code FROM review_runs WHERE id = ?")
        .get(p.authority.owner.jobClaimToken),
    ).toEqual({ state: "COMPLETED", outcome_code: "publication_confirmed" });
  } finally {
    setSystemTime();
  }
});

test("production facades expose only the exact current claim and retained publication state", () => {
  const f = fixture();
  expect(f.repositories.getQualityReviewStore().readPublicationAuthority(f.run.runId, f.sealed.digest)).toEqual(
    f.store.readPublicationAuthority(f.run.runId, f.sealed.digest),
  );
  expect(f.repositories.getQualityReviewClaim(f.job)).toEqual({ startedAt: f.admission.claimStartedAt });
  expect(() => f.repositories.getQualityReviewClaim({ ...f.job, claimToken: "wrong" })).toThrow();
  expect(() => f.repositories.getQualityReviewClaim({ ...f.job, evidenceEpoch: "0".repeat(64) })).toThrow();
  expect(f.repositories.getQualityPublicationState(f.run.runId, f.sealed.digest)).toBeNull();
  const p = publication(f);
  expect(f.repositories.getQualityPublicationState(f.run.runId, f.sealed.digest)).toEqual({
    state: "PENDING",
    intentId: p.action.intentId,
    actionId: p.action.actionId,
  });
  expect(f.repositories.getQualityPublicationState(f.run.runId, "0".repeat(64))).toBeNull();
  finishPublicationPending(f, p.authority);
  expect(() => f.repositories.getQualityReviewClaim(f.job)).toThrow();
  expect(f.repositories.getQualityPublicationState(f.run.runId, f.sealed.digest)?.state).toBe("PENDING");
});

test("transient first freshness failure retains publication-only work before any reservation or POST", async () => {
  const f = fixture();
  const authority = f.store.readPublicationAuthority(f.run.runId, f.sealed.digest)!;
  const calls: string[][] = [];
  const input = dependencies(f, authority, gateway("reviewer", calls));
  const outcome = await publishReview("APPROVED", {
    ...input,
    isCurrent: async () => {
      throw new Error("temporary observation failure");
    },
  });
  expect(outcome.kind).toBe("deferred");
  const durable = f.repositories.getQualityPublicationState(f.run.runId, f.sealed.digest);
  expect(durable?.state).toBe("PENDING");
  expect(calls).toEqual([]);
  finishPublicationPending(f, authority);
  expect(f.repositories.claimReadyPublicationWork(1)).toEqual([
    {
      intentId: durable!.intentId,
      actionId: durable!.actionId,
      sourceAuthority: authority,
    },
  ]);
  expect((await publishReview("APPROVED", input)).kind).toBe("published");
  expect(calls.filter((args) => args.includes("POST")).length).toBe(1);
  expect(f.store.getAttempts(f.run.runId).length).toBe(1);
});

test("seal-to-intent crash recovery keeps the original analysis and creates publication-only work", () => {
  const f = fixture();
  const records = f.store.getRecords(f.run.runId);
  const attempts = f.store.getAttempts(f.run.runId);
  expect(f.repositories.recoverQualityPublicationWork()).toBe(0);
  f.database.sqlite
    .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .run(f.job.id);
  f.repositories.reconcileExpiredLeases();
  const work = f.repositories.claimReadyPublicationWork(1);
  expect(work).toHaveLength(1);
  expect(work[0]!.sourceAuthority.qualityRunId).toBe(f.run.runId);
  expect(f.repositories.claimNextReviewJob()).toBeNull();
  expect(f.store.getRecords(f.run.runId)).toEqual(records);
  expect(f.store.getAttempts(f.run.runId)).toEqual(attempts);
  expect(f.repositories.recoverQualityPublicationWork()).toBe(0);
  expect(f.database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ?").get(f.job.id)).toEqual({
    count: 1,
  });
  expect(f.database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(f.job.id)).toEqual({
    state: "FAILED",
    completion_code: "publication_pending",
  });
});

test("100 older pending publication intents cannot starve a newly expired production seal", () => {
  const first = fixture();
  const pending = [first];
  for (let index = 1; index < 100; index++)
    pending.push(fixture("formal_review", true, { database: first.database, pullRequestNumber: index + 7 }));
  for (const item of pending) {
    const published = publication(item);
    finishPublicationPending(item, published.authority);
  }
  const originalSources = first.database.sqlite
    .query(
      "SELECT publication_intent_id, quality_run_id, seal_digest, source_json FROM review_quality_publication_sources ORDER BY quality_run_id",
    )
    .all();
  const newest = fixture("formal_review", true, { database: first.database, pullRequestNumber: 107 });
  const records = newest.store.getRecords(newest.run.runId);
  const attempts = newest.store.getAttempts(newest.run.runId);
  newest.database.sqlite
    .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .run(newest.job.id);

  first.repositories.reconcileExpiredLeases();

  expect(newest.repositories.getQualityPublicationState(newest.run.runId, newest.sealed.digest)?.state).toBe("PENDING");
  expect(
    newest.database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(newest.job.id),
  ).toEqual({ state: "FAILED", completion_code: "publication_pending" });
  expect(
    newest.database.sqlite
      .query("SELECT state, outcome_code FROM review_runs WHERE id = ?")
      .get(newest.job.claimToken!),
  ).toEqual({ state: "FAILED", outcome_code: "publication_pending" });
  expect(
    first.database.sqlite
      .query(
        "SELECT publication_intent_id, quality_run_id, seal_digest, source_json FROM review_quality_publication_sources WHERE quality_run_id <> ? ORDER BY quality_run_id",
      )
      .all(newest.run.runId),
  ).toEqual(originalSources);
  expect(newest.store.getRecords(newest.run.runId)).toEqual(records);
  expect(newest.store.getAttempts(newest.run.runId)).toEqual(attempts);
  expect(first.database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs").get()).toEqual({ count: 101 });
  expect(first.repositories.claimNextReviewJob()).toBeNull();
  expect(first.repositories.recoverQualityPublicationWork()).toBe(0);
}, 60_000);

test("expired running quality owner retains its existing validated publication binding during recovery", () => {
  const f = fixture();
  const p = publication(f);
  const source = f.database.sqlite
    .query("SELECT * FROM review_quality_publication_sources WHERE publication_intent_id = ?")
    .get(p.action.intentId);
  f.database.sqlite
    .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .run(f.job.id);

  expect(f.repositories.recoverQualityPublicationWork()).toBe(1);

  expect(f.repositories.getQualityPublicationState(f.run.runId, f.sealed.digest)).toEqual({
    state: "PENDING",
    intentId: p.action.intentId,
    actionId: p.action.actionId,
  });
  expect(
    f.database.sqlite
      .query("SELECT * FROM review_quality_publication_sources WHERE publication_intent_id = ?")
      .get(p.action.intentId),
  ).toEqual(source);
  expect(f.repositories.claimReadyPublicationWork(1)).toEqual([
    {
      intentId: p.action.intentId,
      actionId: p.action.actionId,
      sourceAuthority: p.authority,
    },
  ]);
  expect(f.repositories.recoverQualityPublicationWork()).toBe(0);
  expect(f.repositories.claimNextReviewJob()).toBeNull();
});

for (const recovery of ["expired", "startup"] as const) {
  test(`${recovery} recovery preserves more than 100 expired production seals across bounded ticks`, () => {
    const first = fixture();
    const production = [first];
    for (let index = 1; index < 102; index++)
      production.push(fixture("formal_review", true, { database: first.database, pullRequestNumber: index + 7 }));
    // Evaluation has the same sealed graph, but no production admission and no publication authority.
    const evaluation = fixture("formal_review", false, { database: first.database, pullRequestNumber: 109 });
    const analyses = [...production, evaluation].map((item) => ({
      item,
      records: item.store.getRecords(item.run.runId),
      attempts: item.store.getAttempts(item.run.runId),
    }));
    first.database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE state = 'RUNNING'")
      .run();
    const tick = () =>
      recovery === "startup" ? first.repositories.reconcileStartup() : first.repositories.reconcileExpiredLeases();

    tick();

    expect(
      first.database.sqlite.query("SELECT COUNT(*) AS count FROM review_quality_publication_sources").get(),
    ).toEqual({ count: 100 });
    expect(
      first.database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_jobs WHERE completion_code = 'publication_pending'")
        .get(),
    ).toEqual({ count: 100 });
    const waiting = first.database.sqlite
      .query<{ id: string; claim_token: string }, []>(
        "SELECT id, claim_token FROM review_jobs WHERE state = 'RUNNING' ORDER BY id",
      )
      .all();
    expect(waiting).toHaveLength(2);
    for (const job of waiting) {
      expect(
        first.database.sqlite
          .query("SELECT state, finished_at, outcome_code FROM review_runs WHERE id = ?")
          .get(job.claim_token),
      ).toEqual({ state: "RUNNING", finished_at: null, outcome_code: null });
      expect(
        first.database.sqlite
          .query(
            "SELECT COUNT(*) AS count FROM review_quality_publication_sources source JOIN review_quality_production_admissions admission ON admission.quality_run_id = source.quality_run_id WHERE admission.job_id = ?",
          )
          .get(job.id),
      ).toEqual({ count: 0 });
    }
    expect(
      first.database.sqlite
        .query(
          "SELECT COUNT(*) AS count FROM review_jobs jobs JOIN review_quality_production_admissions admission ON admission.job_id = jobs.id WHERE jobs.completion_code = 'runtime_recovery'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(evaluation.store.readPublicationAuthority(evaluation.run.runId, evaluation.sealed.digest)).toBeNull();
    expect(first.repositories.claimNextReviewJob()).toBeNull();

    tick();

    expect(
      first.database.sqlite.query("SELECT COUNT(*) AS count FROM review_quality_publication_sources").get(),
    ).toEqual({ count: 102 });
    expect(
      first.database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_jobs WHERE completion_code = 'publication_pending'")
        .get(),
    ).toEqual({ count: 102 });
    expect(
      first.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs WHERE state = 'RUNNING'").get(),
    ).toEqual({ count: 0 });
    expect(first.database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs").get()).toEqual({ count: 103 });
    expect(
      first.database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_quality_publication_sources WHERE quality_run_id = ?")
        .get(evaluation.run.runId),
    ).toEqual({ count: 0 });
    for (const { item, records, attempts } of analyses) {
      expect(item.store.getRecords(item.run.runId)).toEqual(records);
      expect(item.store.getAttempts(item.run.runId)).toEqual(attempts);
      expect(item.store.getResult(item.run.runId)).toEqual(item.sealed);
    }
    for (const item of production) {
      expect(
        first.database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(item.job.id),
      ).toEqual({ state: "FAILED", completion_code: "publication_pending" });
      expect(
        first.database.sqlite
          .query("SELECT state, outcome_code FROM review_runs WHERE id = ?")
          .get(item.job.claimToken!),
      ).toEqual({ state: "FAILED", outcome_code: "publication_pending" });
    }
    expect(first.repositories.claimNextReviewJob()).toBeNull();
    expect(first.repositories.recoverQualityPublicationWork()).toBe(0);
  }, 60_000);
}

test("publication-only eligibility rejects other failures and changed original run evidence", () => {
  for (const drift of ["job-code", "run-code", "run-evidence"] as const) {
    const f = fixture();
    const p = publication(f);
    finishPublicationPending(f, p.authority);
    if (drift === "job-code")
      f.database.sqlite
        .query("UPDATE review_jobs SET completion_code = 'runtime_failure' WHERE id = ?")
        .run(p.authority.owner.jobId);
    else if (drift === "run-code")
      f.database.sqlite
        .query("UPDATE review_runs SET outcome_code = 'runtime_failure' WHERE id = ?")
        .run(p.authority.owner.jobClaimToken);
    else
      f.database.sqlite
        .query("UPDATE review_runs SET evidence_epoch = ? WHERE id = ?")
        .run("0".repeat(64), p.authority.owner.jobClaimToken);
    expect(f.repositories.claimReadyPublicationWork(1)).toEqual([]);
    expect(
      f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, p.authority.owner),
    ).toBeNull();
    expect(state(f, p.action.actionId)).toBe("PENDING");
  }
});

test("stale pending quality publication retires without permitting a fenced action to reopen", () => {
  const f = fixture();
  const p = publication(f);
  finishPublicationPending(f, p.authority);
  expect(f.repositories.retireQualityPublicationWork(f.run.runId, f.sealed.digest, "head_changed")).toBeTrue();
  expect(f.repositories.claimReadyPublicationWork(1)).toEqual([]);
  expect(f.repositories.recoverQualityPublicationWork()).toBe(0);
  expect(f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, p.authority.owner)).toBeNull();
  expect(state(f, p.action.actionId)).toBe("RELEASED");
  const fenced = fixture();
  const original = reserve(fenced);
  expect(fenced.repositories.fencePublicationV2(original.fence)).toBeTrue();
  expect(
    fenced.repositories.retireQualityPublicationWork(fenced.run.runId, fenced.sealed.digest, "head_changed"),
  ).toBeFalse();
  expect(state(fenced, original.action.actionId)).toBe("POST_FENCED");
});

test("publication-only selection races are owned by one reservation and rechecked at the POST fence", () => {
  const f = fixture();
  const p = publication(f);
  finishPublicationPending(f, p.authority);
  const first = f.repositories.claimReadyPublicationWork(1)[0]!;
  const second = f.repositories.claimReadyPublicationWork(1)[0]!;
  const lease = f.repositories.reservePublicationIntentV2(first.intentId, first.actionId, first.sourceAuthority.owner);
  expect(lease).not.toBeNull();
  expect(
    f.repositories.reservePublicationIntentV2(second.intentId, second.actionId, second.sourceAuthority.owner),
  ).toBeNull();
  expect(f.repositories.claimReadyPublicationWork(1)).toEqual([]);
  f.database.sqlite
    .query("UPDATE review_jobs SET completion_code = 'runtime_failure' WHERE id = ?")
    .run(p.authority.owner.jobId);
  expect(
    f.repositories.fencePublicationV2({
      ...p.action,
      claimToken: lease!.claimToken,
      target: "formal_review",
      actionKey: publicationActionKeyV2(p.authority.identity),
      bodyDigest: publicationBodyDigestV2(p.input.body),
    }),
  ).toBe(false);
  expect(state(f, p.action.actionId)).toBe("RESERVED");
});

test("publication-only lease does not bypass current repository or reviewer-request checks", () => {
  for (const drift of ["policy", "request"] as const) {
    const f = fixture();
    const p = publication(f);
    finishPublicationPending(f, p.authority);
    const ready = f.repositories.claimReadyPublicationWork(1)[0]!;
    const lease = f.repositories.reservePublicationIntentV2(
      ready.intentId,
      ready.actionId,
      ready.sourceAuthority.owner,
    )!;
    if (drift === "policy") f.repositories.upsertRepository({ ...repository, policyDigest: "0".repeat(64) });
    else
      f.database.sqlite
        .query("UPDATE review_requests SET cleared_at = ? WHERE repository_id = ?")
        .run(new Date().toISOString(), repository.id);
    expect(
      f.repositories.fencePublicationV2({
        ...p.action,
        claimToken: lease.claimToken,
        target: "formal_review",
        actionKey: publicationActionKeyV2(p.authority.identity),
        bodyDigest: publicationBodyDigestV2(p.input.body),
      }),
    ).toBe(false);
  }
});

test("publication TTL expires pending and fenced work before cleanup and purges only private bodies", () => {
  for (const fenced of [false, true]) {
    const f = fixture();
    const p = reserve(f);
    if (fenced) {
      expect(f.repositories.fencePublicationV2(p.fence)).toBe(true);
      expect(f.repositories.markPublicationPostAmbiguousV2(p.action.intentId, p.action.actionId, "formal_review")).toBe(
        true,
      );
    } else {
      expect(
        f.repositories.deferPublicationReservationV2(
          p.action.intentId,
          p.action.actionId,
          p.reservation.claimToken,
          new Date().toISOString(),
          "transient",
        ),
      ).toBe(true);
      finishPublicationPending(f, p.authority);
    }
    const reconciliation = fenced ? f.repositories.claimPublicationReconciliationWork(1)[0] : undefined;
    const tombstone = f.database.sqlite
      .query(
        "SELECT state, publication_target, post_fenced_at, identity_digest, action_key FROM action_reservations WHERE id = ?",
      )
      .get(p.action.actionId);
    const ciIdentity = { ...p.authority.identity, channel: "ci_failure" as const };
    const ciBody = `CI data is not private quality output\n${publicationMarkerV2(ciIdentity)}`;
    const ci = f.repositories.materializePublicationIntentV2({ ...ciIdentity, body: ciBody });
    const expiry = f.store.getRun(f.run.runId).purgeAfter!;
    expect(f.repositories.purgeQualityPublicationArtifacts()).toBe(0);
    try {
      setSystemTime(new Date(expiry));
      expect(f.repositories.claimReadyPublicationWork(1)).toEqual([]);
      expect(f.repositories.claimPublicationReconciliationWork(1)).toEqual([]);
      if (reconciliation)
        expect(
          f.repositories.applyPublicationReconciliationObservation({ ...reconciliation, observation: "MATCH" }),
        ).toBe("conflict");
      expect(
        f.repositories.reservePublicationIntentV2(p.action.intentId, p.action.actionId, p.authority.owner),
      ).toBeNull();
      expect(f.repositories.fencePublicationV2(p.fence)).toBe(false);
      expect(() => f.repositories.materializePublicationIntentV2(p.input)).toThrow(PublicationIdentityConflictError);
      expect(f.repositories.purgeQualityPublicationArtifacts()).toBe(1);
      expect(f.repositories.purgeQualityPublicationArtifacts()).toBe(0);
      const purged = f.database.sqlite
        .query<{ quality_purged_at: number }, [string]>(
          "SELECT quality_purged_at FROM review_publication_intents WHERE id = ?",
        )
        .get(p.action.intentId)!.quality_purged_at;
      expect(purged).toBeGreaterThanOrEqual(expiry);
      expect(
        f.database.sqlite
          .query("SELECT body, quality_purged_at, body_digest FROM review_publication_intents WHERE id = ?")
          .get(p.action.intentId),
      ).toEqual({ body: "", quality_purged_at: purged, body_digest: publicationBodyDigestV2(p.input.body) });
      expect(
        f.database.sqlite
          .query(
            "SELECT source_json, purged_at, seal_digest FROM review_quality_publication_sources WHERE publication_intent_id = ?",
          )
          .get(p.action.intentId),
      ).toEqual({ source_json: null, purged_at: purged, seal_digest: p.authority.sealDigest });
      expect(f.repositories.getQualityPublicationState(f.run.runId, p.authority.sealDigest)).toBeNull();
      expect(
        f.database.sqlite
          .query(
            "SELECT state, publication_target, post_fenced_at, identity_digest, action_key FROM action_reservations WHERE id = ?",
          )
          .get(p.action.actionId),
      ).toEqual(tombstone);
      expect(
        f.database.sqlite
          .query("SELECT body, quality_purged_at FROM review_publication_intents WHERE id = ?")
          .get(ci.intentId),
      ).toEqual({ body: ciBody, quality_purged_at: null });
      expect(f.store.purgeExpired()).toBe(1);
      expect(f.store.readPublicationAuthority(f.run.runId, p.authority.sealDigest)).toBeNull();
      expect(() => f.repositories.materializePublicationIntentV2(p.input)).toThrow(PublicationIdentityConflictError);
      expect(() =>
        f.database.sqlite
          .query("UPDATE review_publication_intents SET body = ? WHERE id = ?")
          .run(p.input.body, p.action.intentId),
      ).toThrow();
    } finally {
      setSystemTime();
    }
  }
});
