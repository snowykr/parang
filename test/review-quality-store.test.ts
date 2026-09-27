import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  qualityCandidateDigest,
  type QualityEventPayload,
  type QualityFinal,
  type QualityRecord,
  type QualitySnapshot,
} from "../src/review/review-result.js";
import type { ReviewAnalysisCompletion, ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import type { NativeAttemptReceipt, NativeLineageReceipt } from "../src/runtime/review-native-lineage.js";
import { ParangDatabase } from "../src/storage/database.js";
import {
  qualityEvidenceBindingDigest,
  ReviewQualityStore,
  type QualityEvidenceVerificationInput,
  type ReviewQualityPermit,
} from "../src/storage/review-quality-store.js";

const hour = 3_600_000;
const month = 30 * 24 * hour;
const head = "a".repeat(40);
const base = "b".repeat(40);
const merge = "c".repeat(40);
const snapshot: Omit<QualitySnapshot, "runId"> = {
  version: 1,
  repositoryId: "fixture/repository",
  prNumber: 7,
  headSha: head,
  baseSha: base,
  mergeBaseSha: merge,
  corpusDigest: "1".repeat(64),
  allowedCommitIds: [head, base, merge],
  scope: ["src/producer.ts"],
};
const root = { agentId: "main", sessionId: "session-main" };
const rootLineage: NativeLineageReceipt = {
  rootAgentId: root.agentId,
  rootSessionId: root.sessionId,
  attempts: [],
  replacements: [],
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function fixture(mode: "baseline" | "improved" = "baseline", file = false) {
  let now = 1_000;
  const directory = file ? mkdtempSync(join(tmpdir(), "parang-quality-private-")) : null;
  if (directory) {
    chmodSync(directory, 0o700);
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  }
  const path = directory ? join(directory, "quality.sqlite") : ":memory:";
  let db = new ParangDatabase(path);
  if (directory) chmodSync(path, 0o600);
  let store = new ReviewQualityStore(db, () => now);
  cleanups.push(() => db.close());
  const run = store.createRun({ mode, snapshot });
  store.bindRoot(run.runId, root);
  return {
    run,
    directory,
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    advance(ms: number) {
      now += ms;
    },
    setNow(ms: number) {
      now = ms;
    },
    reopen() {
      db.close();
      db = new ParangDatabase(path);
      store = new ReviewQualityStore(db, () => now);
      store.recover();
    },
  };
}
function record(
  runId: string,
  sequence: number,
  kind: ReviewAnalysisRecord["kind"],
  payload: unknown,
  owner = "main",
  lineage?: NativeLineageReceipt,
): ReviewAnalysisRecord {
  const raw = JSON.stringify(payload);
  return {
    runId,
    sequence,
    agentId: owner,
    sessionId: `session-${owner}`,
    taskDepth: owner === "main" ? 0 : 1,
    toolCallId: `call-${sequence}`,
    kind,
    payload,
    sha256: sha256Hex(raw),
    bytes: Buffer.byteLength(raw),
    ...(lineage === undefined ? {} : { nativeLineage: lineage }),
  };
}
function evidence(
  localKey = "code",
  observation = "The changed producer dereferences the input.",
): QualityEventPayload {
  return {
    version: 1,
    kind: "evidence",
    localKey,
    source: { kind: "code", sha: head, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
    observation,
  };
}
function appendEvidence(f: ReturnType<typeof fixture>, payload = evidence()) {
  const next = f.store.getRun(f.run.runId).recordCount + 1;
  const wire = record(f.run.runId, next, "evidence", payload);
  const ack = f.store.appendRecord(wire);
  return { wire, ack };
}
function submit(
  f: ReturnType<typeof fixture>,
  permit: ReviewQualityPermit,
  result: unknown = { body: "APPROVED\nComplete review." },
  lineage = rootLineage,
) {
  const final = record(
    f.run.runId,
    f.store.getRun(f.run.runId).recordCount + 1,
    "final",
    { permit, result },
    "main",
    lineage,
  );
  f.store.appendRecord(final);
  const receipt = f.store.receiveAttempt(f.run.runId, permit.attemptId, final.sequence);
  const completion: ReviewAnalysisCompletion = {
    runId: f.run.runId,
    final,
    sessionIds: [root.sessionId, ...lineage.attempts.map((item) => item.sessionId)],
    recordCount: final.sequence,
    nativeLineage: lineage,
  };
  return { final, receipt, completion };
}
function baseline(f: ReturnType<typeof fixture>, body = "APPROVED\nComplete review.") {
  appendEvidence(f);
  const permit = f.store.issueAttempt(f.run.runId, "initial");
  return { permit, ...submit(f, permit, { body }) };
}
// These unit fixtures test storage bindings, not physical corpus verification owned by the runner.
function fixtureVerifier(f: ReturnType<typeof fixture>, nativeCompletion: ReviewAnalysisCompletion) {
  const expected = qualityEvidenceBindingDigest({
    snapshot: f.store.getRun(f.run.runId).snapshot!,
    records: f.store.getRecords(f.run.runId).records,
    final: (nativeCompletion.final.payload as { result: unknown }).result,
    nativeCompletion,
  });
  return (input: QualityEvidenceVerificationInput): void => {
    if (input.bindingDigest !== expected || qualityEvidenceBindingDigest(input) !== expected)
      throw new Error("Fixture evidence binding mismatch");
  };
}
function worker(
  id: string,
  sequences: number[],
  order: number,
  verificationAssignments?: NativeAttemptReceipt["verificationAssignments"],
): NativeAttemptReceipt {
  return {
    subagentId: id,
    agentId: id,
    sessionId: `session-${id}`,
    ownerId: "main",
    ownerSessionId: "session-main",
    toolCallId: `dispatch-${id}`,
    jobId: `job-${id}`,
    generation: "generation-1",
    contractSha256: "2".repeat(64),
    ...(verificationAssignments === undefined ? {} : { verificationAssignments }),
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
function graph(
  f: ReturnType<typeof fixture>,
  validVerifier = true,
  impact = "요청 경로에서 오류가 발생합니다. ".repeat(500),
) {
  const sequences: Record<string, number[]> = { initial: [], sweep: [], verifier: [] };
  const emit = (owner: string, payload: QualityEventPayload): QualityRecord => {
    const wire = record(f.run.runId, f.store.getRun(f.run.runId).recordCount + 1, "evidence", payload, owner);
    const ack = f.store.appendRecord(wire);
    if (owner !== "main") sequences[owner]!.push(wire.sequence);
    return f.store.getRecords(f.run.runId).qualityRecords.find((item) => item.id === ack.id)!;
  };
  const initialEvidence = emit("initial", evidence("initial"));
  const initialStage = emit("initial", {
    version: 1,
    kind: "stage",
    stage: "initial",
    scope: snapshot.scope,
    evidenceIds: [initialEvidence.id],
  });
  const sweepEvidence = emit("sweep", evidence("sweep"));
  const sweepStage = emit("sweep", {
    version: 1,
    kind: "stage",
    stage: "omission",
    scope: snapshot.scope,
    evidenceIds: [sweepEvidence.id],
  });
  const candidatePayload = {
    version: 1 as const,
    kind: "candidate" as const,
    localKey: "null-request",
    location: { sha: head, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
    title: "Guard the missing request",
    failureCondition: "An empty input reaches result.value.",
    impact,
    evidenceIds: [initialEvidence.id],
    counterevidenceIds: [],
  };
  const candidate = emit("initial", candidatePayload);
  // Declare the host-captured assignment before output, not by discovering later verification claims.
  const verificationAssignments = [{ candidateId: candidate.id, candidateDigest: qualityCandidateDigest(candidate) }];
  const verifier = emit(validVerifier ? "verifier" : "initial", {
    version: 1,
    kind: "verification",
    candidateId: candidate.id,
    candidateDigest: verificationAssignments[0]!.candidateDigest,
    outcome: "agrees",
    evidenceIds: [initialEvidence.id],
    counterevidenceIds: [],
    rationale: "The supported public empty-input route reaches the dereference.",
  });
  emit("main", {
    version: 1,
    kind: "disposition",
    candidateId: candidate.id,
    state: "accepted",
    evidenceIds: [initialEvidence.id],
    counterevidenceIds: [],
    verificationIds: [verifier.id],
    rationale: "The verified request failure must be retained.",
  });
  const final: QualityFinal = {
    version: 1,
    runId: f.run.runId,
    repositoryId: snapshot.repositoryId,
    prNumber: snapshot.prNumber,
    headSha: head,
    baseSha: base,
    mergeBaseSha: merge,
    corpusDigest: snapshot.corpusDigest,
    verdict: "CHANGES_REQUESTED",
    summary:
      "The changed producer request path dereferences result.value for empty input; this supported request now fails and needs a guard before merging.",
    verificationSummary: "Independent static inspection confirmed the empty-input dereference; no tests were executed.",
    nonBlockingObservations: [],
    initialStageIds: [initialStage.id],
    omissionStageIds: [sweepStage.id],
    axisCoverage: {
      A1: {
        summary: "Both passes inspected the producer input contract; broader policy is outside this fixture.",
      },
      A2: {
        summary: "Both passes inspected the changed producer dereference.",
      },
      A3: {
        summary: "Input handling inspection is limited to this dereference, not a security audit.",
      },
      A4: {
        summary: "The cited source inspections do not establish executed test or CI results.",
      },
      A5: {
        summary: "Compatibility scope is limited to the changed request path.",
      },
    },
    limitations: [],
    findings: [
      {
        id: "finding-1",
        axis: "A2",
        sourceCandidateIds: [candidate.id],
        location: candidatePayload.location,
        title: candidatePayload.title,
        failureCondition: candidatePayload.failureCondition,
        impact: candidatePayload.impact,
        correction: "Guard the null result before accessing result.value.",
        evidenceIds: candidatePayload.evidenceIds,
        counterevidenceIds: [],
        verificationIds: [verifier.id],
        severity: "P2",
        severityRationale: "The supported empty-input route fails.",
        blocking: true,
        blockingRationale: "The changed route breaks a supported request.",
      },
    ],
  };
  const lineage: NativeLineageReceipt = {
    ...rootLineage,
    attempts: [
      worker("initial", sequences.initial!, 1, validVerifier ? undefined : verificationAssignments),
      worker("sweep", sequences.sweep!, 4),
      worker("verifier", sequences.verifier!, 7, validVerifier ? verificationAssignments : undefined),
    ],
  };
  return { final, lineage, candidate };
}

test("full Unicode body above 16 KiB survives file reopen without rewriting, and seal is unique", () => {
  const f = fixture("baseline", true);
  const body = "  APPROVED\r\n원문과 공백 유지 \n".repeat(2_000) + "\n  ";
  const submitted = baseline(f, body);
  expect(f.store.validateAttempt(f.run.runId, submitted.permit.attemptId, rootLineage)).toEqual({ ok: true });
  const sealed = f.store.seal(
    f.run.runId,
    submitted.permit.attemptId,
    submitted.completion,
    fixtureVerifier(f, submitted.completion),
  );
  expect(sealed.ok).toBe(true);
  expect(() =>
    f.store.seal(
      f.run.runId,
      submitted.permit.attemptId,
      submitted.completion,
      fixtureVerifier(f, submitted.completion),
    ),
  ).toThrow("terminal");
  f.reopen();
  expect(f.store.getResult(f.run.runId)?.final).toEqual({ body });
  expect(f.store.getResult(f.run.runId)?.body).toBe(body);
  expect(f.store.getResult(f.run.runId)?.bodyDigest).toBe(sha256Hex(body));
  expect(f.store.getRecords(f.run.runId).records[1]).toEqual(submitted.final);
  expect(f.store.getRun(f.run.runId).status).toBe("SEALED_NO_POST");
  expect(
    f.db.sqlite.query<{ count: number }, []>("SELECT count(*) AS count FROM review_quality_results").get()?.count,
  ).toBe(1);
});

test("wire retries ACK identical bytes but reject sequence, identity, byte, digest and key-order conflicts", () => {
  const f = fixture();
  const first = appendEvidence(f);
  expect(f.store.appendRecord(first.wire)).toEqual(first.ack);
  expect(f.store.getRun(f.run.runId).recordCount).toBe(1);
  expect(() => f.store.appendRecord(record(f.run.runId, 1, "evidence", evidence("code", "different")))).toThrow(
    "conflict",
  );
  expect(() =>
    f.store.appendRecord({ ...record(f.run.runId, 2, "evidence", evidence("other")), toolCallId: "call-1" }),
  ).toThrow("conflict");
  expect(() => f.store.appendRecord({ ...first.wire, bytes: first.wire.bytes + 1 })).toThrow("mismatch");
  expect(() => f.store.appendRecord({ ...first.wire, sha256: "0".repeat(64) })).toThrow("mismatch");
  const payload = { observation: "The changed producer dereferences the input.", ...evidence() };
  expect(() => f.store.appendRecord(record(f.run.runId, 1, "evidence", payload))).toThrow("conflict");
  expect(() =>
    f.db.sqlite.query("UPDATE review_quality_records SET payload_json = '{}' WHERE run_id = ?").run(f.run.runId),
  ).toThrow("immutable");
  expect(() => f.db.sqlite.query("DELETE FROM review_quality_records WHERE run_id = ?").run(f.run.runId)).toThrow(
    "retention",
  );
});

test("root binding is required, idempotent, immutable and never a fresh time budget", () => {
  const f = fixture();
  const run = f.store.createRun({ mode: "baseline", snapshot });
  expect(() => f.store.appendRecord(record(run.runId, 1, "evidence", evidence()))).toThrow("root");
  expect(() => f.store.issueAttempt(run.runId, "initial")).toThrow("root");
  f.advance(90_000);
  f.store.bindRoot(run.runId, root);
  f.store.bindRoot(run.runId, root);
  expect(() => f.store.bindRoot(run.runId, { ...root, sessionId: "another" })).toThrow("conflict");
  expect(() => f.store.appendRecord(record(run.runId, 1, "final", {}, "child"))).toThrow("root");
  expect(f.store.getRun(run.runId).deadlineMs).toBe(run.startedAt + hour);
});

test("8 MiB per record and 64 MiB per run are enforced on UTF-8 wire bytes before ACK", () => {
  const f = fixture();
  const limit = 8 * 1_024 * 1_024;
  const empty = evidence("large", "");
  const overhead = Buffer.byteLength(JSON.stringify(empty));
  const large = evidence("large", "x".repeat(limit - overhead));
  const first = record(f.run.runId, 1, "evidence", large);
  expect(first.bytes).toBe(limit);
  f.store.appendRecord(first);
  expect(() =>
    f.store.appendRecord(record(f.run.runId, 2, "evidence", evidence("large", "x".repeat(limit)))),
  ).toThrow();
  for (let sequence = 2; sequence <= 8; sequence++)
    f.store.appendRecord(record(f.run.runId, sequence, "evidence", large));
  expect(f.store.getRun(f.run.runId).recordBytes).toBe(64 * 1_024 * 1_024);
  expect(() => f.store.appendRecord(record(f.run.runId, 9, "evidence", evidence("overflow")))).toThrow("limits");
  expect(f.store.getRun(f.run.runId).recordCount).toBe(8);
});

test("8192 callback count includes finals and rejects the next native sequence", () => {
  const f = fixture();
  f.db.transaction(() => {
    for (let sequence = 1; sequence <= 8_192; sequence++)
      f.store.appendRecord(record(f.run.runId, sequence, "evidence", {}));
  });
  expect(f.store.getRun(f.run.runId).recordCount).toBe(8_192);
  expect(() => f.store.appendRecord(record(f.run.runId, 8_193, "evidence", {}))).toThrow();
});

test("attempt receipt is idempotent for the same payload and conflicts with different payload", () => {
  const f = fixture();
  const submitted = baseline(f);
  expect(f.store.receiveAttempt(f.run.runId, submitted.permit.attemptId, submitted.final.sequence)).toEqual(
    submitted.receipt,
  );
  const other = record(
    f.run.runId,
    submitted.final.sequence + 1,
    "final",
    { permit: submitted.permit, result: { body: "changed" } },
    "main",
    rootLineage,
  );
  f.store.appendRecord(other);
  expect(() => f.store.receiveAttempt(f.run.runId, submitted.permit.attemptId, other.sequence)).toThrow(
    "different final",
  );
  expect(() =>
    f.store.seal(
      f.run.runId,
      submitted.permit.attemptId,
      submitted.completion,
      fixtureVerifier(f, submitted.completion),
    ),
  ).toThrow("superseded");
});

test("new host evidence invalidates provisional attempts; only real basis progress permits native revision", () => {
  const f = fixture();
  const submitted = baseline(f);
  expect(() => f.store.issueAttempt(f.run.runId, "native_revision")).toThrow("actual new host evidence");
  expect(() => f.store.issueAttempt(f.run.runId, "initial")).toThrow("exactly once");
  const extra = appendEvidence(f, evidence("new-evidence"));
  expect(f.store.getAttempts(f.run.runId)[0]?.state).toBe("invalidated");
  expect(() =>
    f.store.seal(
      f.run.runId,
      submitted.permit.attemptId,
      submitted.completion,
      fixtureVerifier(f, submitted.completion),
    ),
  ).toThrow("stale");
  expect(() => f.store.issueAttempt(f.run.runId, "format_repair")).toThrow("basis changed");
  const permit = f.store.issueAttempt(f.run.runId, "native_revision");
  expect(permit.basisSequence).toBe(extra.wire.sequence);
  expect(permit.basisDigest).not.toBe(submitted.permit.basisDigest);
  expect(permit.revisionId).not.toBe(submitted.permit.revisionId);
  expect(permit.deadlineMs).toBe(submitted.permit.deadlineMs);
  const final = submit(f, permit);
  expect(f.store.seal(f.run.runId, permit.attemptId, final.completion, fixtureVerifier(f, final.completion)).ok).toBe(
    true,
  );
});

test("format repair rejects an unused current permit without mutating state or budget", () => {
  const f = fixture();
  appendEvidence(f);
  const initial = f.store.issueAttempt(f.run.runId, "initial");
  const before = f.store.getRun(f.run.runId);
  expect(() => f.store.issueAttempt(f.run.runId, "format_repair")).toThrow(
    "immediately preceding rejected final receipt",
  );
  expect(f.store.getRun(f.run.runId)).toEqual(before);
  expect(f.store.getAttempts(f.run.runId)).toEqual([
    expect.objectContaining({ permit: initial, state: "issued", receipt: null }),
  ]);
});

test("permit and snapshot forgery stays in raw audit but cannot become a provisional valid attempt", () => {
  const f = fixture();
  appendEvidence(f);
  const permit = f.store.issueAttempt(f.run.runId, "initial");
  const bad = record(f.run.runId, 2, "final", {
    permit: { ...permit, basisDigest: "0".repeat(64) },
    result: { body: "APPROVED" },
  });
  f.store.appendRecord(bad);
  expect(() => f.store.receiveAttempt(f.run.runId, permit.attemptId, 2)).toThrow("binding");
  expect(f.store.getRecords(f.run.runId).records[1]).toEqual(bad);
  expect(f.store.getResult(f.run.runId)).toBeNull();
});

test("current issued permit byte mismatch is retained as a rejected receipt for format repair", () => {
  const f = fixture();
  appendEvidence(f);
  const permit = f.store.issueAttempt(f.run.runId, "initial");
  const final = record(
    f.run.runId,
    2,
    "final",
    { permit: { ...permit, revisionId: "mismatched-revision" }, result: { body: "APPROVED\nComplete review." } },
    "main",
    rootLineage,
  );
  f.store.appendRecord(final);
  expect(() => f.store.receiveAttempt(f.run.runId, permit.attemptId, final.sequence)).toThrow(
    "Final permit binding mismatch",
  );
  const receipt = f.store.rejectPermitBindingAttempt(f.run.runId, permit.attemptId, final.sequence);
  expect(receipt).toMatchObject({ attemptId: permit.attemptId, sequence: final.sequence, state: "rejected" });
  expect(f.store.getAttempts(f.run.runId)[0]).toMatchObject({
    state: "rejected",
    receipt,
    errors: [
      { code: "permit_binding", path: "permit", message: "Final permit does not exactly match the issued permit." },
    ],
  });
  expect(f.store.getRecords(f.run.runId).records[1]).toEqual(final);
  const repair = f.store.issueAttempt(f.run.runId, "format_repair");
  expect(repair.revisionId).toBe(permit.revisionId);
});

test("unknown permit ID is durably rejected against the exact current permit and repaired without changing meaning", () => {
  const f = fixture();
  appendEvidence(f);
  const permit = f.store.issueAttempt(f.run.runId, "initial");
  const bad = submit(f, { ...permit, attemptId: `${permit.attemptId}b` });
  expect(bad.receipt).toMatchObject({ attemptId: permit.attemptId, state: "rejected" });
  expect(f.store.getAttempts(f.run.runId)[0]?.errors).toEqual([
    { code: "permit_binding", path: "permit", message: "Final permit does not exactly match the issued permit." },
  ]);
  expect(f.store.getRecords(f.run.runId).records.at(-1)).toEqual(bad.final);
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(() => f.store.receiveAttempt(f.run.runId, `${permit.attemptId}b`, bad.final.sequence)).toThrow();
  const repair = f.store.issueAttempt(f.run.runId, "format_repair");
  expect(repair.attemptId).not.toBe(permit.attemptId);
  expect(repair.revisionId).toBe(permit.revisionId);
  expect(() => submit(f, { ...repair, attemptId: `${permit.attemptId}b` })).toThrow("Unknown quality attempt");
  const good = submit(f, repair);
  expect(f.store.seal(f.run.runId, repair.attemptId, good.completion, fixtureVerifier(f, good.completion)).ok).toBe(
    true,
  );
});

test("unknown permit ID never hides another field mismatch or missing native lineage", () => {
  const changes: Array<Partial<ReviewQualityPermit>> = [
    { runId: "other-run" },
    { revisionId: "other-revision" },
    { basisDigest: "0".repeat(64) },
    { basisSequence: 0 },
    { snapshotDigest: "0".repeat(64) },
    { rootAgentId: "other-root" },
    { rootSessionId: "other-session" },
    { deadlineMs: 1 },
  ];
  for (const change of [...changes, undefined]) {
    const f = fixture();
    appendEvidence(f);
    const permit = f.store.issueAttempt(f.run.runId, "initial");
    const bad = record(
      f.run.runId,
      2,
      "final",
      {
        permit: { ...permit, ...change, attemptId: `${permit.attemptId}b` },
        result: { body: "APPROVED\nComplete review." },
      },
      "main",
      change === undefined ? undefined : rootLineage,
    );
    f.store.appendRecord(bad);
    expect(() => f.store.receiveAttempt(f.run.runId, `${permit.attemptId}b`, 2)).toThrow("Unknown quality attempt");
    expect(f.store.getAttempts(f.run.runId)[0]).toMatchObject({ state: "issued", receipt: null });
  }
});

test("known cross-run and stale IDs cannot be mapped to a current permit", () => {
  const f = fixture();
  appendEvidence(f);
  const old = f.store.issueAttempt(f.run.runId, "initial");
  const other = f.store.createRun({ mode: "baseline", snapshot });
  f.store.bindRoot(other.runId, root);
  const foreign = f.store.issueAttempt(other.runId, "initial");
  expect(() => submit(f, { ...old, attemptId: foreign.attemptId })).toThrow("Unknown quality attempt");
  appendEvidence(f, evidence("new-basis"));
  const current = f.store.issueAttempt(f.run.runId, "native_revision");
  expect(() => submit(f, { ...current, attemptId: old.attemptId })).toThrow("Stale quality attempt");
  expect(() => submit(f, { ...old, attemptId: `${old.attemptId}b` })).toThrow("Unknown quality attempt");
  expect(f.store.getAttempts(f.run.runId).at(-1)).toMatchObject({ state: "issued", receipt: null });
});

test("unknown permit ID recovery requires host-bound root, depth, and native lineage", () => {
  for (const variant of ["agent", "session", "depth", "lineage"] as const) {
    const f = fixture();
    appendEvidence(f);
    const permit = f.store.issueAttempt(f.run.runId, "initial");
    const bad = record(
      f.run.runId,
      2,
      "final",
      {
        permit: { ...permit, attemptId: `${permit.attemptId}b` },
        result: { body: "APPROVED" },
      },
      "main",
      variant === "lineage" ? { ...rootLineage, rootSessionId: "foreign-session" } : rootLineage,
    );
    const wire = {
      ...bad,
      ...(variant === "agent" ? { agentId: "foreign-root" } : {}),
      ...(variant === "session" ? { sessionId: "foreign-session" } : {}),
      ...(variant === "depth" ? { taskDepth: 1 } : {}),
    };
    expect(() => {
      f.store.appendRecord(wire);
      f.store.receiveAttempt(f.run.runId, `${permit.attemptId}b`, 2);
    }).toThrow();
    expect(f.store.getAttempts(f.run.runId)[0]).toMatchObject({ state: "issued", receipt: null });
  }
});

test("unknown permit ID repairs conserve meaning and cannot reset the repair cap", () => {
  const f = fixture();
  appendEvidence(f);
  let permit = f.store.issueAttempt(f.run.runId, "initial");
  for (let index = 0; index < 3; index++) {
    expect(submit(f, { ...permit, attemptId: `${permit.attemptId}b` }).receipt.state).toBe("rejected");
    if (index < 2) permit = f.store.issueAttempt(f.run.runId, "format_repair");
  }
  expect(() => f.store.issueAttempt(f.run.runId, "format_repair")).toThrow("budget exhausted");
  const changed = fixture();
  appendEvidence(changed);
  const initial = changed.store.issueAttempt(changed.run.runId, "initial");
  submit(changed, { ...initial, attemptId: `${initial.attemptId}b` });
  const repair = changed.store.issueAttempt(changed.run.runId, "format_repair");
  expect(submit(changed, repair, { body: "APPROVED\nChanged meaning." }).receipt.state).toBe("rejected");
  expect(changed.store.getAttempts(changed.run.runId).at(-1)?.errors).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: "meaning_not_conserved" })]),
  );
  expect(changed.store.getResult(changed.run.runId)).toBeNull();
});

test("pre-ACK rejection can use an explicit format repair but never declares completion", () => {
  const f = fixture();
  appendEvidence(f);
  const initial = f.store.issueAttempt(f.run.runId, "initial");
  const original = submit(f, initial, { body: "APPROVED\nComplete review.", extra: "invalid structural field" });
  const rejected = f.store.validateAttempt(f.run.runId, initial.attemptId, rootLineage);
  expect(rejected.ok).toBe(false);
  expect(f.store.getAttempts(f.run.runId)[0]?.state).toBe("rejected");
  expect(f.store.getRun(f.run.runId).status).toBe("RUNNING");
  expect(f.store.getResult(f.run.runId)).toBeNull();
  const repair = f.store.issueAttempt(f.run.runId, "format_repair");
  const valid = submit(f, repair);
  expect(f.store.seal(f.run.runId, repair.attemptId, valid.completion, fixtureVerifier(f, valid.completion)).ok).toBe(
    true,
  );
  expect(f.store.getRecords(f.run.runId).records).toHaveLength(3);
  expect(f.store.getRecords(f.run.runId).records[1]).toEqual(original.final);
});

test("malformed evidence remains audit-only and is not silently repaired by a later valid event", () => {
  const f = fixture();
  const raw = record(f.run.runId, 1, "evidence", {
    version: 1,
    kind: "candidate",
    failureCondition: "lost required fields",
  });
  expect(f.store.appendRecord(raw).id).toBeNull();
  const submitted = baseline(f);
  const result = f.store.seal(
    f.run.runId,
    submitted.permit.attemptId,
    submitted.completion,
    fixtureVerifier(f, submitted.completion),
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.errors.map((error) => error.code)).toContain("malformed_evidence");
  expect(f.store.getRecords(f.run.runId).records[0]).toEqual(raw);
  expect(f.store.getResult(f.run.runId)).toBeNull();
});

test("complete receipt must bind exact final bytes, record count, root and all native evidence sequences", () => {
  for (const damage of ["body", "count", "session", "lineage"] as const) {
    const f = fixture();
    const submitted = baseline(f);
    const original = submitted.completion;
    const altered: ReviewAnalysisCompletion =
      damage === "body"
        ? { ...original, final: record(f.run.runId, 2, "final", { body: "fake" }) }
        : damage === "count"
          ? { ...original, recordCount: 1 }
          : damage === "session"
            ? { ...original, sessionIds: [] }
            : { ...original, nativeLineage: { ...rootLineage, rootAgentId: "other" } };
    expect(f.store.seal(f.run.runId, submitted.permit.attemptId, altered, fixtureVerifier(f, original)).ok).toBe(false);
    expect(f.store.getResult(f.run.runId)).toBeNull();
  }
  const f = fixture();
  f.store.appendRecord(record(f.run.runId, 1, "evidence", evidence(), "worker"));
  const lineage = { ...rootLineage, attempts: [worker("worker", [], 1)] };
  const permit = f.store.issueAttempt(f.run.runId, "initial");
  const final = submit(f, permit, { body: "APPROVED" }, lineage);
  expect(f.store.seal(f.run.runId, permit.attemptId, final.completion, fixtureVerifier(f, final.completion)).ok).toBe(
    false,
  );
});

test("improved graph persists large candidate/finding and host candidate digest, but rejects originator verification", () => {
  const valid = fixture("improved", true);
  const g = graph(valid);
  const candidateWire = valid.store
    .getRecords(valid.run.runId)
    .records.find((item) => item.sequence === g.candidate.source.sequence)!;
  expect(valid.store.appendRecord(candidateWire).candidateDigest).toBe(qualityCandidateDigest(g.candidate));
  const permit = valid.store.issueAttempt(valid.run.runId, "initial");
  const final = submit(valid, permit, g.final, g.lineage);
  const result = valid.store.seal(
    valid.run.runId,
    permit.attemptId,
    final.completion,
    fixtureVerifier(valid, final.completion),
  );
  expect(result.ok).toBe(true);
  valid.reopen();
  expect(valid.store.getResult(valid.run.runId)?.final).toEqual(g.final);
  const invalid = fixture("improved");
  const badGraph = graph(invalid, false);
  const badPermit = invalid.store.issueAttempt(invalid.run.runId, "initial");
  const badFinal = submit(invalid, badPermit, badGraph.final, badGraph.lineage);
  const rejected = invalid.store.seal(
    invalid.run.runId,
    badPermit.attemptId,
    badFinal.completion,
    fixtureVerifier(invalid, badFinal.completion),
  );
  expect(rejected.ok).toBe(false);
  if (!rejected.ok) expect(rejected.errors.map((error) => error.code)).toContain("accepted_verification_missing");
  expect(invalid.store.getResult(invalid.run.runId)).toBeNull();
});

test("native revisions retain old dispositions and seal an explicit corrected chain", () => {
  const f = fixture("improved");
  const g = graph(f);
  const initial = f.store.issueAttempt(f.run.runId, "initial");
  submit(f, initial, g.final, g.lineage);
  const old = f.store.getRecords(f.run.runId).qualityRecords.find((item) => item.payload.kind === "disposition")!;
  const counter = record(
    f.run.runId,
    9,
    "evidence",
    evidence("recheck", "The final consumer rejects empty input before the changed producer."),
    "recheck",
  );
  const counterId = f.store.appendRecord(counter).id!;
  f.store.appendRecord(
    record(f.run.runId, 10, "evidence", {
      ...old.payload,
      state: "refuted",
      supersedesDispositionId: old.id,
      counterevidenceIds: [counterId],
      rationale: "Fresh consumer inspection refutes reachability of the originally reported input.",
    }),
  );
  const permit = f.store.issueAttempt(f.run.runId, "native_revision");
  expect(permit.deadlineMs).toBe(initial.deadlineMs);
  const revised = submit(
    f,
    permit,
    { ...g.final, verdict: "APPROVED", findings: [] },
    {
      ...g.lineage,
      attempts: [...g.lineage.attempts, worker("recheck", [9], 10)],
    },
  );
  expect(
    f.store.seal(f.run.runId, permit.attemptId, revised.completion, fixtureVerifier(f, revised.completion)).ok,
  ).toBe(true);
  expect(f.store.getRecords(f.run.runId).qualityRecords.find((item) => item.id === old.id)).toEqual(old);
  expect(f.store.getAttempts(f.run.runId)[0]?.state).toBe("invalidated");
});

test("fixed 60-minute deadline expires before seal and operator retry receives a new identity and budget", () => {
  const f = fixture();
  const submitted = baseline(f);
  f.setNow(f.run.deadlineMs);
  expect(() =>
    f.store.seal(
      f.run.runId,
      submitted.permit.attemptId,
      submitted.completion,
      fixtureVerifier(f, submitted.completion),
    ),
  ).toThrow("terminal");
  const expired = f.store.getRun(f.run.runId);
  expect(expired.status).toBe("INCOMPLETE");
  expect(expired.terminalAt).toBe(f.run.deadlineMs);
  const retry = f.store.createRun({ mode: "baseline", snapshot, retryOf: f.run.runId });
  expect(retry.runId).not.toBe(f.run.runId);
  expect(retry.startedAt).toBe(f.run.deadlineMs);
  expect(retry.deadlineMs).toBe(f.run.deadlineMs + hour);
  expect(retry.retryOf).toBe(f.run.runId);
  expect(() => f.store.createRun({ mode: "baseline", snapshot, retryOf: retry.runId })).toThrow("known failed");
  expect(() => f.store.createRun({ mode: "baseline", snapshot, retryOf: "unknown" })).toThrow("Unknown");
  expect(f.store.getRecords(f.run.runId).records).toHaveLength(2);
});

test("exclusive restart recovery preserves partial evidence and cost without resuming interrupted runs", () => {
  const f = fixture("baseline", true);
  const evidence = appendEvidence(f);
  f.store.recordUsage(f.run.runId, { inputTokens: 31, outputTokens: null, costUsd: 0.25 });
  f.advance(10_000);
  f.reopen();
  const recovered = f.store.getRun(f.run.runId);
  expect(recovered.status).toBe("INCOMPLETE");
  expect(recovered.reason).toBe("host_interrupted");
  expect(recovered.deadlineMs).toBe(f.run.deadlineMs);
  expect(recovered.usage).toEqual({ inputTokens: 31, outputTokens: null, costUsd: 0.25 });
  expect(f.store.getRecords(f.run.runId).records).toEqual([evidence.wire]);
  expect(() => f.store.issueAttempt(f.run.runId, "initial")).toThrow("terminal");
});

test("failed/cancelled runs retain reason, nullable unknown usage and evidence until terminal retention", () => {
  const f = fixture();
  const observed = appendEvidence(f);
  f.advance(100);
  f.store.finish(f.run.runId, "FAILED", "native_cleanup_failed", {
    inputTokens: 50,
    outputTokens: null,
    costUsd: null,
  });
  const failed = f.store.getRun(f.run.runId);
  expect(failed.reason).toBe("native_cleanup_failed");
  expect(failed.usage).toEqual({ inputTokens: 50, outputTokens: null, costUsd: null });
  expect(f.store.getRecords(f.run.runId).records).toEqual([observed.wire]);
  const retry = f.store.createRun({ mode: "baseline", snapshot, retryOf: f.run.runId });
  f.store.finish(retry.runId, "CANCELLED", "operator_cancelled");
  expect(f.store.getRun(retry.runId).usage).toBeNull();
  expect(f.store.getResult(f.run.runId)).toBeNull();
});

test("TTL deletes results, attempts and raw records transactionally after terminal plus 30 days; checkout remains", () => {
  const f = fixture("baseline", true);
  const checkout = join(f.directory!, "checkout-owned-by-corpus");
  writeFileSync(checkout, "do not delete on result TTL", { mode: 0o600 });
  const submitted = baseline(f);
  f.advance(5_000);
  expect(
    f.store.seal(
      f.run.runId,
      submitted.permit.attemptId,
      submitted.completion,
      fixtureVerifier(f, submitted.completion),
    ).ok,
  ).toBe(true);
  const before = f.store.getRun(f.run.runId);
  f.setNow(before.terminalAt! + month - 1);
  expect(f.store.purgeExpired()).toBe(0);
  f.advance(1);
  f.db.sqlite.exec(`CREATE TRIGGER fail_quality_purge BEFORE DELETE ON review_quality_records
    BEGIN SELECT RAISE(ABORT, 'fixture purge failure'); END;`);
  expect(() => f.store.purgeExpired()).toThrow("fixture purge failure");
  expect(f.store.getResult(f.run.runId)?.digest).toBe(before.resultDigest!);
  expect(f.store.getRun(f.run.runId).purgedAt).toBeNull();
  expect(f.store.getAttempts(f.run.runId)).toHaveLength(1);
  f.db.sqlite.exec("DROP TRIGGER fail_quality_purge");
  expect(f.store.purgeExpired()).toBe(1);
  const tombstone = f.store.getRun(f.run.runId);
  expect(tombstone.status).toBe("SEALED_NO_POST");
  expect(tombstone.resultDigest).toBe(before.resultDigest);
  expect(tombstone.snapshot).toBeNull();
  expect(tombstone.snapshotDigest).toBe(before.snapshotDigest);
  expect(f.store.getRecords(f.run.runId).records).toEqual([]);
  expect(f.store.getAttempts(f.run.runId)).toEqual([]);
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(existsSync(checkout)).toBe(true);
  expect(() => f.store.appendRecord(submitted.final)).toThrow("expired");
  expect(() => f.store.createRun({ mode: "baseline", snapshot, retryOf: f.run.runId })).toThrow("known failed");
});

test("control wire is root-only, includes native lineage and count but does not advance evidence basis", () => {
  const f = fixture();
  const observed = appendEvidence(f);
  const control = record(f.run.runId, 2, "control", { kind: "initial" }, "main", rootLineage);
  f.store.appendRecord(control);
  const permit = f.store.issueAttempt(f.run.runId, "initial", control.sequence);
  expect(permit.basisSequence).toBe(observed.wire.sequence);
  const final = submit(f, permit);
  expect(f.store.seal(f.run.runId, permit.attemptId, final.completion, fixtureVerifier(f, final.completion)).ok).toBe(
    true,
  );
  expect(f.store.getRecords(f.run.runId).records[1]).toEqual(control);
  const invalid = fixture();
  expect(() =>
    invalid.store.appendRecord(record(invalid.run.runId, 1, "control", { kind: "native_revision", progress: true })),
  ).toThrow();
  expect(() =>
    invalid.store.appendRecord(record(invalid.run.runId, 1, "control", { kind: "initial" }, "worker")),
  ).toThrow("root");
});

test("late usage after deadline or seal is monotonic accounting only and purged runs cannot be enriched", () => {
  const f = fixture();
  appendEvidence(f);
  f.store.recordUsage(f.run.runId, { inputTokens: 10, outputTokens: null, costUsd: null });
  f.setNow(f.run.deadlineMs);
  const totals = { inputTokens: 20, outputTokens: 3, costUsd: 0.75 };
  f.store.recordUsage(f.run.runId, totals);
  const expired = f.store.getRun(f.run.runId);
  expect(expired.status).toBe("INCOMPLETE");
  expect(expired.terminalAt).toBe(f.run.deadlineMs);
  expect(expired.usage).toEqual(totals);
  f.store.recordUsage(f.run.runId, totals);
  expect(() => f.store.recordUsage(f.run.runId, { ...totals, inputTokens: 19 })).toThrow("decrease");
  f.store.recordUsage(f.run.runId, { ...totals, costUsd: null });
  expect(f.store.getRun(f.run.runId).usage?.costUsd).toBeNull();
  expect(() => f.store.recordUsage(f.run.runId, { ...totals, costUsd: Number.POSITIVE_INFINITY })).toThrow();
  expect(() => f.store.recordUsage(f.run.runId, { ...totals, outputTokens: -1 })).toThrow();
  const sealed = fixture();
  const submitted = baseline(sealed);
  expect(
    sealed.store.seal(
      sealed.run.runId,
      submitted.permit.attemptId,
      submitted.completion,
      fixtureVerifier(sealed, submitted.completion),
    ).ok,
  ).toBe(true);
  const originalResult = sealed.store.getResult(sealed.run.runId);
  const before = sealed.store.getRun(sealed.run.runId);
  sealed.advance(100);
  sealed.store.recordUsage(sealed.run.runId, totals);
  expect(sealed.store.getResult(sealed.run.runId)).toEqual(originalResult);
  expect(sealed.store.getRun(sealed.run.runId).purgeAfter).toBe(before.purgeAfter);
  expect(sealed.store.getRun(sealed.run.runId).deadlineMs).toBe(before.deadlineMs);
  sealed.setNow(before.purgeAfter!);
  sealed.store.purgeExpired();
  expect(() => sealed.store.recordUsage(sealed.run.runId, totals)).toThrow("Purged");
});

test("lost control ACK recovers the same initial permit without reviving an old attempt", () => {
  const f = fixture();
  appendEvidence(f);
  const initialControl = record(f.run.runId, 2, "control", { kind: "initial" }, "main", rootLineage);
  f.store.appendRecord(initialControl);
  const initial = f.store.issueAttempt(f.run.runId, "initial", initialControl.sequence);
  f.store.appendRecord(initialControl);
  expect(f.store.issueAttempt(f.run.runId, "initial", initialControl.sequence)).toEqual(initial);
  expect(() => f.store.issueAttempt(f.run.runId, "format_repair", initialControl.sequence)).toThrow("binding");
  expect(f.store.issueAttempt(f.run.runId, "initial", initialControl.sequence)).toEqual(initial);
  expect(f.store.getAttempts(f.run.runId)[0]?.state).toBe("issued");
  expect(f.store.getRun(f.run.runId).currentAttemptId).toBe(initial.attemptId);
});

test("terminal ACK replay returns retained receipts without reviving records, permits, budget or deadline", () => {
  const f = fixture();
  appendEvidence(f);
  const control = record(f.run.runId, 2, "control", { kind: "initial" }, "main", rootLineage);
  f.store.appendRecord(control);
  const permit = f.store.issueAttempt(f.run.runId, "initial", control.sequence);
  const submitted = submit(f, permit);
  const ack = f.store.appendRecord(submitted.final);
  expect(
    f.store.seal(f.run.runId, permit.attemptId, submitted.completion, fixtureVerifier(f, submitted.completion)).ok,
  ).toBe(true);
  const before = f.store.getRun(f.run.runId);
  expect(f.store.appendRecord(submitted.final)).toEqual({ ...ack, status: "SEALED_NO_POST" });
  expect(f.store.receiveAttempt(f.run.runId, permit.attemptId, submitted.final.sequence)).toEqual({
    ...submitted.receipt,
    state: "sealed",
  });
  expect(f.store.issueAttempt(f.run.runId, "initial", control.sequence)).toEqual(permit);
  expect(f.store.getRun(f.run.runId)).toEqual(before);
  const different = record(
    f.run.runId,
    submitted.final.sequence,
    "final",
    { permit, result: { body: "different" } },
    "main",
    rootLineage,
  );
  expect(() => f.store.appendRecord(different)).toThrow("conflict");
  expect(() =>
    f.store.appendRecord(record(f.run.runId, submitted.final.sequence + 1, "evidence", evidence("new"))),
  ).toThrow("terminal");
  expect(() => f.store.issueAttempt(f.run.runId, "format_repair")).toThrow("terminal");
  f.setNow(before.purgeAfter!);
  f.store.purgeExpired();
  expect(() => f.store.receiveAttempt(f.run.runId, permit.attemptId, submitted.final.sequence)).toThrow("expired");
  expect(() => f.store.issueAttempt(f.run.runId, "initial", control.sequence)).toThrow("expired");
});

test("seal failure rolls result, terminal status and attempt state back together", () => {
  const f = fixture();
  const submitted = baseline(f);
  f.db.sqlite.exec(`CREATE TRIGGER fail_quality_seal BEFORE UPDATE ON review_quality_runs
    WHEN NEW.status = 'SEALED_NO_POST' BEGIN SELECT RAISE(ABORT, 'fixture seal failure'); END;`);
  expect(() =>
    f.store.seal(
      f.run.runId,
      submitted.permit.attemptId,
      submitted.completion,
      fixtureVerifier(f, submitted.completion),
    ),
  ).toThrow("fixture seal failure");
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(f.store.getRun(f.run.runId).status).toBe("RUNNING");
  expect(f.store.getAttempts(f.run.runId)[0]?.state).toBe("provisional");
  f.db.sqlite.exec("DROP TRIGGER fail_quality_seal");
  expect(
    f.store.seal(
      f.run.runId,
      submitted.permit.attemptId,
      submitted.completion,
      fixtureVerifier(f, submitted.completion),
    ).ok,
  ).toBe(true);
});

test("a procedurally valid graph exceeding full-body rendering capacity is retained but never sealed", () => {
  const f = fixture("improved");
  const g = graph(f, true, "x".repeat(48_001));
  const permit = f.store.issueAttempt(f.run.runId, "initial");
  const submitted = submit(f, permit, g.final, g.lineage);
  const result = f.store.seal(
    f.run.runId,
    permit.attemptId,
    submitted.completion,
    fixtureVerifier(f, submitted.completion),
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.errors.some((error) => error.message.includes("delivery budget"))).toBe(true);
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(f.store.getRecords(f.run.runId).qualityRecords.find((item) => item.id === g.candidate.id)).toEqual(
    g.candidate,
  );
});

test("preparation time consumes the original hour and an expired preparation is durably incomplete", () => {
  const f = fixture();
  f.setNow(5 * hour);
  const run = f.store.createRun({ mode: "baseline", snapshot, preparationStartedAt: 5 * hour - 10_000 });
  expect(run.startedAt).toBe(5 * hour - 10_000);
  expect(run.deadlineMs).toBe(6 * hour - 10_000);
  expect(() => f.store.createRun({ mode: "baseline", snapshot, preparationStartedAt: 5 * hour + 1 })).toThrow(
    "timestamp",
  );
  expect(() => f.store.createRun({ mode: "baseline", snapshot, preparationStartedAt: Number.NaN })).toThrow(
    "timestamp",
  );
  const expired = f.store.createRun({ mode: "baseline", snapshot, preparationStartedAt: 3 * hour });
  expect(expired.status).toBe("INCOMPLETE");
  expect(expired.reason).toBe("deadline_expired");
  expect(expired.deadlineMs).toBe(4 * hour);
  expect(expired.terminalAt).toBe(4 * hour);
  expect(() => f.store.bindRoot(expired.runId, root)).toThrow("terminal");
});

test("seal requires an explicit evidence verifier even after successful provisional validation", () => {
  const f = fixture();
  const submitted = baseline(f);
  expect(f.store.validateAttempt(f.run.runId, submitted.permit.attemptId, rootLineage)).toEqual({ ok: true });
  const missing: unknown = undefined;
  const result = f.store.seal(
    f.run.runId,
    submitted.permit.attemptId,
    submitted.completion,
    missing as (input: QualityEvidenceVerificationInput) => void,
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.errors.some((error) => error.message.includes("verifier is required"))).toBe(true);
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(f.store.getAttempts(f.run.runId)[0]?.state).toBe("rejected");
  expect(f.store.getRun(f.run.runId).status).toBe("RUNNING");
});

test("evidence verifier exceptions, promises, thenables, approval flags and input mutation never seal", () => {
  const invalidVerifiers: Array<(input: QualityEvidenceVerificationInput) => void> = [
    () => {
      throw new Error("Physical evidence mismatch");
    },
    () => Promise.resolve(),
    () => Promise.reject(new Error("Asynchronous verification is forbidden")),
    () =>
      new Proxy(
        {},
        {
          get(_target, key) {
            if (key === "then")
              return () => {
                throw new Error("Thenable must never execute");
              };
            return undefined;
          },
        },
      ),
    () => true,
    (input) => {
      input.snapshot.headSha = "0".repeat(40);
    },
    (input) => {
      (input.final as { body: string }).body = "changed";
    },
    (input) => {
      (input.records as ReviewAnalysisRecord[]).pop();
    },
    (input) => {
      (input as { bindingDigest: string }).bindingDigest = "0".repeat(64);
    },
  ];
  for (const verify of invalidVerifiers) {
    const f = fixture();
    const submitted = baseline(f);
    const before = f.store.getRecords(f.run.runId);
    const result = f.store.seal(f.run.runId, submitted.permit.attemptId, submitted.completion, verify);
    expect(result.ok).toBe(false);
    expect(f.store.getResult(f.run.runId)).toBeNull();
    expect(f.store.getRecords(f.run.runId)).toEqual(before);
    expect(f.store.getAttempts(f.run.runId)[0]?.state).toBe("rejected");
  }
});

test("verification digest covers snapshot, all raw records, result and native completion but excludes itself", () => {
  const f = fixture();
  const submitted = baseline(f);
  const data = {
    snapshot: f.store.getRun(f.run.runId).snapshot!,
    records: f.store.getRecords(f.run.runId).records,
    final: { body: "APPROVED\nComplete review." },
    nativeCompletion: submitted.completion,
  };
  const expected = qualityEvidenceBindingDigest(data);
  const withBinding = { ...data, bindingDigest: "untrusted digest is excluded" };
  expect(qualityEvidenceBindingDigest(withBinding)).toBe(expected);
  const altered = [
    { ...data, snapshot: { ...data.snapshot, corpusDigest: "0".repeat(64) } },
    { ...data, records: data.records.slice(1) },
    { ...data, final: { body: "Changed body" } },
    { ...data, nativeCompletion: { ...data.nativeCompletion, recordCount: 1 } },
    {
      ...data,
      nativeCompletion: { ...data.nativeCompletion, nativeLineage: { ...rootLineage, rootAgentId: "other-root" } },
    },
  ];
  for (const value of altered) expect(qualityEvidenceBindingDigest(value)).not.toBe(expected);
  let received: QualityEvidenceVerificationInput | undefined;
  const result = f.store.seal(f.run.runId, submitted.permit.attemptId, submitted.completion, (input) => {
    received = input;
    expect(input.bindingDigest).toBe(expected);
    expect(input.nativeCompletion).not.toBe(submitted.completion);
    expect(input.nativeCompletion.final.payload).not.toBe(submitted.completion.final.payload);
    expect(Object.isFrozen(input.records[0]?.payload)).toBe(true);
    fixtureVerifier(f, submitted.completion)(input);
  });
  expect(result.ok).toBe(true);
  expect(received?.bindingDigest).toBe(expected);
});

test("verification gate rejects a stale externally validated ledger and rolls back callback writes", () => {
  const stale = fixture();
  const submitted = baseline(stale);
  const expectedBefore = fixtureVerifier(stale, submitted.completion);
  appendEvidence(stale, evidence("new-observation"));
  const revision = stale.store.issueAttempt(stale.run.runId, "native_revision");
  const next = submit(stale, revision);
  expect(stale.store.seal(stale.run.runId, revision.attemptId, next.completion, expectedBefore).ok).toBe(false);
  expect(stale.store.getResult(stale.run.runId)).toBeNull();
  const f = fixture();
  const current = baseline(f);
  const before = f.store.getRun(f.run.runId);
  const result = f.store.seal(f.run.runId, current.permit.attemptId, current.completion, () => {
    f.store.recordUsage(f.run.runId, { inputTokens: 5, outputTokens: 2, costUsd: 0.1 });
  });
  expect(result.ok).toBe(false);
  expect(f.store.getRun(f.run.runId).usage).toEqual(before.usage);
  expect(f.store.getResult(f.run.runId)).toBeNull();
});

test("blank, missing or invalid baseline meaning cannot become an approval through repair or revision", () => {
  for (const original of [{ body: "   " }, {}, { body: 7 }]) {
    const f = fixture();
    appendEvidence(f);
    const initial = f.store.issueAttempt(f.run.runId, "initial");
    const first = submit(f, initial, original);
    expect(f.store.validateAttempt(f.run.runId, initial.attemptId, rootLineage).ok).toBe(false);
    const repair = f.store.issueAttempt(f.run.runId, "format_repair");
    const fabricated = submit(f, repair);
    expect(fabricated.receipt.state).toBe("rejected");
    expect(f.store.getAttempts(f.run.runId)[1]?.errors[0]?.code).toBe("meaning_not_conserved");
    expect(() =>
      f.store.seal(f.run.runId, repair.attemptId, fabricated.completion, fixtureVerifier(f, fabricated.completion)),
    ).toThrow("non-provisional");
    appendEvidence(f, evidence("new-basis"));
    const revision = f.store.issueAttempt(f.run.runId, "native_revision");
    expect(submit(f, revision).receipt.state).toBe("rejected");
    expect(f.store.getRecords(f.run.runId).records[1]).toEqual(first.final);
    expect(f.store.getResult(f.run.runId)).toBeNull();
  }
});

test("baseline repair preserves every original body byte and native revision cannot change its verdict", () => {
  const f = fixture();
  appendEvidence(f);
  const body = "  CHANGES_REQUESTED\r\nKeep all findings.\n  ";
  const initial = f.store.issueAttempt(f.run.runId, "initial");
  const first = submit(f, initial, { body, extra: "remove only this" });
  expect(f.store.validateAttempt(f.run.runId, initial.attemptId, rootLineage).ok).toBe(false);
  const repair = f.store.issueAttempt(f.run.runId, "format_repair");
  expect(submit(f, repair, { body: body.trim() }).receipt.state).toBe("rejected");
  const secondRepair = f.store.issueAttempt(f.run.runId, "format_repair");
  expect(submit(f, secondRepair, { body }).receipt.state).toBe("rejected");
  appendEvidence(f, evidence("later-observation"));
  const revision = f.store.issueAttempt(f.run.runId, "native_revision");
  expect(submit(f, revision, { body: "APPROVED" }).receipt.state).toBe("rejected");
  expect(f.store.getRun(f.run.runId).deadlineMs).toBe(initial.deadlineMs);
  expect(f.store.getRecords(f.run.runId).records[1]).toEqual(first.final);
});

test("a rejected final permits one repair, but an unused repair cannot be replaced", () => {
  const f = fixture();
  appendEvidence(f);
  const initial = f.store.issueAttempt(f.run.runId, "initial");
  submit(f, initial, { body: "APPROVED\nComplete review.", extra: "invalid structural field" });
  expect(f.store.validateAttempt(f.run.runId, initial.attemptId, rootLineage).ok).toBe(false);
  const repair = f.store.issueAttempt(f.run.runId, "format_repair");
  const before = f.store.getRun(f.run.runId);
  expect(() => f.store.issueAttempt(f.run.runId, "format_repair")).toThrow(
    "immediately preceding rejected final receipt",
  );
  expect(f.store.getRun(f.run.runId)).toEqual(before);
  expect(f.store.getAttempts(f.run.runId)[1]).toMatchObject({ permit: repair, state: "issued", receipt: null });
});

test("baseline native revision conserves the first body even without a preceding repair rejection", () => {
  const f = fixture();
  const first = baseline(f, "CHANGES_REQUESTED\nRetain the reported failure.");
  appendEvidence(f, evidence("new-inspection"));
  const revision = f.store.issueAttempt(f.run.runId, "native_revision");
  const changed = submit(f, revision, { body: "APPROVED\nNo findings." });
  expect(changed.receipt.state).toBe("rejected");
  expect(f.store.getAttempts(f.run.runId)[1]?.errors[0]?.code).toBe("meaning_not_conserved");
  expect(f.store.getRecords(f.run.runId).records[first.final.sequence - 1]).toEqual(first.final);
  expect(f.store.getResult(f.run.runId)).toBeNull();
});

test("improved format repair removes nested unknown keys only while preserving immutable meaning and records", () => {
  const f = fixture("improved");
  const g = graph(f);
  const bad = {
    ...g.final,
    extra: "not in final schema",
    findings: g.final.findings.map((finding) => ({
      ...finding,
      extra: "not in finding schema",
      location: { ...finding.location, extra: "not in location schema" },
    })),
  };
  const initial = f.store.issueAttempt(f.run.runId, "initial");
  const first = submit(f, initial, bad, g.lineage);
  expect(f.store.validateAttempt(f.run.runId, initial.attemptId, g.lineage).ok).toBe(false);
  const before = f.store.getRecords(f.run.runId).records;
  const repair = f.store.issueAttempt(f.run.runId, "format_repair");
  const final = submit(f, repair, g.final, g.lineage);
  expect(final.receipt.state).toBe("provisional");
  expect(f.store.validateAttempt(f.run.runId, repair.attemptId, g.lineage).ok).toBe(true);
  expect(f.store.seal(f.run.runId, repair.attemptId, final.completion, fixtureVerifier(f, final.completion)).ok).toBe(
    true,
  );
  expect(f.store.getRecords(f.run.runId).records.slice(0, before.length)).toEqual(before);
  expect(f.store.getRecords(f.run.runId).records[first.final.sequence - 1]).toEqual(first.final);
  expect(f.store.getResult(f.run.runId)?.final).toEqual(g.final);
  expect(f.store.getResult(f.run.runId)?.sourceCandidateIds).toEqual([g.candidate.id]);
});

test("improved format repair rejects changes to summary, verification summary, observations, correction and other meaning", () => {
  const changes: Array<(value: QualityFinal) => void> = [
    (value) => {
      value.verificationSummary = "All tests passed.";
    },
    (value) => {
      value.nonBlockingObservations.push("Consider renaming the producer.");
    },
    (value) => {
      value.nonBlockingObservations = [];
    },
    (value) => {
      value.nonBlockingObservations[0] = "Changed observation";
    },
    (value) => {
      value.nonBlockingObservations.reverse();
    },
    (value) => {
      value.findings[0]!.correction = "Remove the supported empty-input request path.";
    },
    (value) => {
      value.summary = "The PR is entirely safe and requires no changes.";
    },
    (value) => {
      value.verdict = "APPROVED";
    },
    (value) => {
      value.findings[0]!.severity = "P3";
    },
    (value) => {
      value.findings[0]!.sourceCandidateIds = ["another-candidate"];
    },
    (value) => {
      value.findings[0]!.verificationIds = ["another-verification"];
    },
    (value) => {
      value.findings[0]!.evidenceIds = ["another-evidence"];
    },
    (value) => {
      value.findings[0]!.counterevidenceIds = ["new-counterevidence"];
    },
    (value) => {
      value.findings[0]!.id = "another-finding";
    },
    (value) => {
      value.findings[0]!.location.lineStart = 4;
    },
    (value) => {
      value.findings[0]!.title = "Changed title";
    },
    (value) => {
      value.findings[0]!.failureCondition = "Changed failure condition";
    },
    (value) => {
      value.findings[0]!.impact = "Changed impact";
    },
    (value) => {
      value.findings[0]!.severityRationale = "Changed severity rationale";
    },
    (value) => {
      value.findings[0]!.blocking = false;
    },
    (value) => {
      value.findings[0]!.blockingRationale = "Changed blocking rationale";
    },
    (value) => {
      value.initialStageIds = ["other-stage"];
    },
    (value) => {
      value.omissionStageIds = ["other-sweep"];
    },
    (value) => {
      value.limitations = [{ candidateIds: [], reason: "Added semantic uncertainty" }];
    },
    (value) => {
      value.findings = [];
    },
  ];
  for (const change of changes) {
    const f = fixture("improved");
    const g = graph(f);
    g.final.nonBlockingObservations = ["Consider a clearer producer name.", "Consider documenting empty input."];
    const initial = f.store.issueAttempt(f.run.runId, "initial");
    const first = submit(f, initial, { ...g.final, extra: true }, g.lineage);
    expect(f.store.validateAttempt(f.run.runId, initial.attemptId, g.lineage).ok).toBe(false);
    const repair = f.store.issueAttempt(f.run.runId, "format_repair");
    const changed = structuredClone(g.final);
    change(changed);
    const next = submit(f, repair, changed, g.lineage);
    expect(next.receipt.state).toBe("rejected");
    expect(f.store.getAttempts(f.run.runId)[1]?.errors[0]?.code).toBe("meaning_not_conserved");
    const rejected = f.store.getAttempts(f.run.runId)[1];
    expect(f.store.receiveAttempt(f.run.runId, repair.attemptId, next.final.sequence)).toEqual(next.receipt);
    expect(f.store.getAttempts(f.run.runId)[1]).toEqual(rejected);
    expect(f.store.getRecords(f.run.runId).records[first.final.sequence - 1]).toEqual(first.final);
    expect(f.store.getResult(f.run.runId)).toBeNull();
  }
});

test("unknown-key projection preserves array order and refuses missing or invalid required improved fields", () => {
  for (const damage of ["missing", "invalid", "order"] as const) {
    const f = fixture("improved");
    const g = graph(f);
    const original = structuredClone(g.final) as unknown as Record<string, unknown>;
    if (damage === "missing") delete original.verdict;
    else if (damage === "invalid") original.verdict = "approved";
    else {
      original.initialStageIds = ["missing-stage"];
      original.limitations = [
        { candidateIds: [], reason: "First" },
        { candidateIds: [], reason: "Second" },
      ];
    }
    const initial = f.store.issueAttempt(f.run.runId, "initial");
    submit(f, initial, { ...original, extra: true }, g.lineage);
    expect(f.store.validateAttempt(f.run.runId, initial.attemptId, g.lineage).ok).toBe(false);
    const repair = f.store.issueAttempt(f.run.runId, "format_repair");
    const changed =
      damage === "order"
        ? {
            ...g.final,
            limitations: [
              { candidateIds: [], reason: "Second" },
              { candidateIds: [], reason: "First" },
            ],
          }
        : g.final;
    expect(submit(f, repair, changed, g.lineage).receipt.state).toBe("rejected");
    expect(f.store.getResult(f.run.runId)).toBeNull();
  }
});

test("improved native revision cannot use root claims, malformed child callbacks or a missing original final", () => {
  const f = fixture("improved");
  f.store.issueAttempt(f.run.runId, "initial");
  appendEvidence(f, evidence("root-claim"));
  expect(() => f.store.issueAttempt(f.run.runId, "native_revision")).toThrow("new worker evidence");
  f.store.appendRecord(record(f.run.runId, 2, "evidence", { progress: true }, "worker"));
  expect(() => f.store.issueAttempt(f.run.runId, "native_revision")).toThrow("new worker evidence");
  f.store.appendRecord(record(f.run.runId, 3, "evidence", evidence("worker-progress"), "worker"));
  const permit = f.store.issueAttempt(f.run.runId, "native_revision");
  const lineage = { ...rootLineage, attempts: [worker("worker", [2, 3], 1)] };
  expect(submit(f, permit, {}, lineage).receipt.state).toBe("rejected");
  expect(f.store.getResult(f.run.runId)).toBeNull();
});
