import { describe, expect, test } from "bun:test";
import {
  qualityCandidateDigest,
  qualityEventPayloadSchema,
  qualityFinalSchema,
  qualityRecordId,
  validateQualityNativeLineage,
  validateQualityReview,
  type QualityCandidatePayload,
  type QualityDispositionPayload,
  type QualityEventPayload,
  type QualityFinal,
  type QualityFinding,
  type QualityNativeLineageValidationResult,
  type QualityRecord,
  type QualityRecordOf,
  type QualitySnapshot,
  type QualitySource,
  type QualityValidationResult,
} from "../src/review/review-result.js";
import type { NativeAttemptReceipt, NativeLineageReceipt } from "../src/runtime/review-native-lineage.js";

type Mutable<T> = T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MERGE_BASE = "c".repeat(40);
const ANCESTOR = "d".repeat(40);
const FOREIGN = "e".repeat(40);

function fixture(omissionOwner = "sweep") {
  const snapshot: QualitySnapshot = {
    version: 1,
    runId: "run-17",
    repositoryId: "fixture/widget",
    prNumber: 17,
    headSha: HEAD,
    baseSha: BASE,
    mergeBaseSha: MERGE_BASE,
    corpusDigest: "1".repeat(64),
    allowedCommitIds: [HEAD, BASE, MERGE_BASE, ANCESTOR],
    scope: ["changed-producer-and-consumers"],
  };
  const lineage: Mutable<NativeLineageReceipt> = {
    rootAgentId: "main",
    rootSessionId: "session-main",
    attempts: [],
    replacements: [],
  };
  const records: QualityRecord[] = [];
  const finalSource: QualitySource = {
    agentId: "main",
    sessionId: "session-main",
    toolCallId: "submit-final",
    sequence: 1,
    taskDepth: 0,
  };
  function worker(id: string, owner = "main"): Mutable<NativeAttemptReceipt> {
    const dispatchOrder = lineage.attempts.length * 3 + 1;
    const attempt: Mutable<NativeAttemptReceipt> = {
      subagentId: id,
      agentId: id,
      sessionId: `session-${id}`,
      ownerId: owner,
      ownerSessionId: `session-${owner}`,
      toolCallId: `dispatch-${id}`,
      jobId: `job-${id}`,
      generation: "generation-1",
      contractSha256: "2".repeat(64),
      explicitSchema: true,
      status: "completed",
      failures: [],
      resourceRunIds: [`resource-${id}`],
      evidenceSequences: [],
      dispatchOrder,
      cleanupOrder: dispatchOrder + 1,
      jobPromiseResolved: true,
      registryRemoved: true,
      disposeResolved: true,
      settlement: "settled",
    };
    lineage.attempts.push(attempt);
    return attempt;
  }
  worker("initial");
  worker("sweep");
  worker("verifier");
  function emit<P extends QualityEventPayload>(
    owner: string,
    payload: P,
  ): Omit<QualityRecord, "payload"> & { payload: P } {
    let taskDepth = 0;
    let current = owner;
    while (current !== "main") {
      const attempt = lineage.attempts.find((item) => item.agentId === current);
      if (!attempt) throw new Error(`Unknown fixture worker ${owner}`);
      taskDepth++;
      current = attempt.ownerId;
    }
    const sequence = finalSource.sequence++;
    const source = {
      agentId: owner,
      sessionId: `session-${owner}`,
      toolCallId: `record-${sequence}`,
      sequence,
      taskDepth,
    };
    const record = { version: 1 as const, id: qualityRecordId(snapshot.runId, source, payload), source, payload };
    records.push(record);
    lineage.attempts.find((item) => item.agentId === owner)?.evidenceSequences.push(sequence);
    return record;
  }
  function evidence(owner: string, localKey: string, commit = HEAD) {
    return emit(owner, {
      version: 1,
      kind: "evidence",
      localKey,
      source: { kind: "code", sha: commit, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
      observation: "The producer returns null for empty input; the consumer dereferences its result.",
    });
  }
  const initialEvidence = evidence("initial", "initial-source");
  const initialStage = emit("initial", {
    version: 1,
    kind: "stage",
    stage: "initial",
    scope: [...snapshot.scope],
    evidenceIds: [initialEvidence.id],
  });
  const omissionEvidence = evidence(omissionOwner, "omission-source");
  const omissionStage = emit(omissionOwner, {
    version: 1,
    kind: "stage",
    stage: "omission",
    scope: [...snapshot.scope],
    evidenceIds: [omissionEvidence.id],
  });
  const final: QualityFinal = {
    version: 1,
    runId: snapshot.runId,
    repositoryId: snapshot.repositoryId,
    prNumber: snapshot.prNumber,
    headSha: HEAD,
    baseSha: BASE,
    mergeBaseSha: MERGE_BASE,
    corpusDigest: snapshot.corpusDigest,
    verdict: "APPROVED",
    summary: "The PR changes producer and consumer behavior; no blocking finding has been established.",
    verificationSummary:
      "Independent static source inspections covered the producer and consumer; no tests were executed.",
    nonBlockingObservations: [],
    initialStageIds: [initialStage.id],
    omissionStageIds: [omissionStage.id],
    axisCoverage: {
      A1: {
        summary: "The producer and consumer behavior is the recorded contract context.",
      },
      A2: {
        summary: "The producer returns null and its consumer dereferences the result.",
      },
      A3: {
        summary: "The recorded source facts concern the producer and consumer path.",
      },
      A4: {
        summary: "The fixture records static source observations, not executed checks.",
      },
      A5: {
        summary: "The consumer dereferences the producer result for empty input.",
      },
    },
    findings: [],
    limitations: [],
  };
  function candidate(owner = "initial", localKey = "null-result", evidenceIds = [initialEvidence.id]) {
    const payload: QualityCandidatePayload = {
      version: 1,
      kind: "candidate",
      localKey,
      location: { sha: HEAD, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
      title: "Guard the null producer result",
      failureCondition: "Empty input returns null and the consumer accesses result.value.",
      impact: "The request throws instead of returning the empty response.",
      evidenceIds,
      counterevidenceIds: [],
    };
    return emit(owner, payload);
  }
  function verify(
    candidate: QualityRecordOf<"candidate">,
    owner = "verifier",
    outcome: "agrees" | "refutes" | "unresolved" = "agrees",
    counterevidenceIds: string[] = [],
    reconsidersDispositionId?: string,
  ) {
    const candidateDigest = qualityCandidateDigest(candidate);
    const attempt = lineage.attempts.find((item) => item.agentId === owner);
    // Synthetic native dispatch input is captured before the worker output, never derived by validate().
    if (attempt) {
      attempt.verificationAssignments ??= [];
      if (
        !attempt.verificationAssignments.some(
          (assignment) => assignment.candidateId === candidate.id && assignment.candidateDigest === candidateDigest,
        )
      ) {
        attempt.verificationAssignments.push({ candidateId: candidate.id, candidateDigest });
      }
    }
    return emit(owner, {
      version: 1,
      kind: "verification",
      candidateId: candidate.id,
      candidateDigest,
      outcome,
      ...(reconsidersDispositionId === undefined ? {} : { reconsidersDispositionId }),
      evidenceIds: [...candidate.payload.evidenceIds],
      counterevidenceIds,
      rationale: "Static inspection reaches the dereference through the public empty-input request path.",
    });
  }
  function dispose(
    candidate: QualityRecordOf<"candidate">,
    state: QualityDispositionPayload["state"],
    verificationIds: string[] = [],
    counterevidenceIds: string[] = [],
    duplicateOf?: string,
    supersedesDispositionId?: string,
  ) {
    return emit("main", {
      version: 1,
      kind: "disposition",
      candidateId: candidate.id,
      state,
      ...(duplicateOf === undefined ? {} : { duplicateOf }),
      ...(supersedesDispositionId === undefined ? {} : { supersedesDispositionId }),
      evidenceIds: [...candidate.payload.evidenceIds],
      counterevidenceIds,
      verificationIds,
      rationale:
        state === "unresolved"
          ? "The external consumer precondition remains ambiguous after static investigation."
          : "Retain the stated semantic decision and its source evidence.",
    });
  }
  function finding(
    candidate: QualityRecordOf<"candidate">,
    verificationIds: string[],
    blocking = false,
  ): QualityFinding {
    const value: QualityFinding = {
      id: `finding-${final.findings.length + 1}`,
      axis: "A2",
      sourceCandidateIds: [candidate.id],
      location: { ...candidate.payload.location },
      title: candidate.payload.title,
      failureCondition: candidate.payload.failureCondition,
      impact: candidate.payload.impact,
      correction: "Guard the null producer result before accessing result.value.",
      evidenceIds: [...candidate.payload.evidenceIds],
      counterevidenceIds: [...candidate.payload.counterevidenceIds],
      verificationIds,
      severity: "P2",
      severityRationale: "The narrow empty-input path justifies the assigned impact level, not a broader one.",
      blocking,
      blockingRationale: blocking
        ? "The changed path breaks a supported request."
        : "This finding does not require blocking this review.",
    };
    final.findings.push(value);
    final.verdict = final.findings.some((item) => item.blocking) ? "CHANGES_REQUESTED" : "APPROVED";
    return value;
  }
  function accepted(owner = "initial", verifier = "verifier", localKey = "null-result") {
    const proposed = candidate(owner, localKey);
    const verification = verify(proposed, verifier);
    const disposition = dispose(proposed, "accepted", [verification.id]);
    const result = finding(proposed, [verification.id]);
    return { candidate: proposed, verification, disposition, finding: result };
  }
  return {
    snapshot,
    records,
    final,
    lineage,
    finalSource,
    worker,
    emit,
    evidence,
    candidate,
    verify,
    dispose,
    finding,
    accepted,
    initialEvidence,
    initialStage,
    omissionEvidence,
    omissionStage,
    validate: () => validateQualityReview(snapshot, records, final, lineage, finalSource),
  };
}

function codes(result: QualityValidationResult | QualityNativeLineageValidationResult): string[] {
  if (result.ok) throw new Error("Expected a rejected review graph");
  expect(result.errors.length).toBeGreaterThan(0);
  expect(result.errors.every((error) => error.path.length > 0 && error.message.length > 0)).toBe(true);
  return result.errors.map((error) => error.code);
}

function succeeds(result: QualityValidationResult) {
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.value;
}

describe("quality review schemas and native source boundary", () => {
  test("rejects source overrides, proof flags, invalid enums and unknown final fields", () => {
    const f = fixture();
    expect(
      qualityEventPayloadSchema.safeParse({ ...f.initialStage.payload, source: f.initialStage.source }).success,
    ).toBe(false);
    expect(qualityEventPayloadSchema.safeParse({ ...f.initialStage.payload, completed: true }).success).toBe(false);
    expect(qualityEventPayloadSchema.safeParse({ ...f.initialStage.payload, proof: { verified: true } }).success).toBe(
      false,
    );
    expect(qualityEventPayloadSchema.safeParse({ ...f.initialStage.payload, stage: "verification" }).success).toBe(
      false,
    );
    expect(qualityFinalSchema.safeParse({ ...f.final, nativeLineage: f.lineage }).success).toBe(false);
    expect(qualityFinalSchema.safeParse({ ...f.final, verdict: "COMMENT" }).success).toBe(false);
    expect(qualityEventPayloadSchema.safeParse({ ...f.initialEvidence.payload, observation: "   " }).success).toBe(
      false,
    );
  });

  test("requires a nonblank PR-wide summary independent of A1 coverage", () => {
    const f = fixture();
    const { summary, ...withoutSummary } = f.final;
    expect(qualityFinalSchema.safeParse(withoutSummary).success).toBe(false);
    for (const invalidSummary of [undefined, null, "", " \t\n "]) {
      expect(qualityFinalSchema.safeParse({ ...f.final, summary: invalidSummary }).success).toBe(false);
    }
    expect(summary).not.toBe(f.final.axisCoverage.A1.summary);
    const validated = succeeds(f.validate()).final;
    expect(validated.summary).toBe(summary);
    expect(validated.axisCoverage.A1.summary).toBe(f.final.axisCoverage.A1.summary);
  });

  test("requires independent nonblank correction and verification summary text", () => {
    const f = fixture();
    const finding = f.accepted().finding;
    const { correction, ...withoutCorrection } = finding;
    const { verificationSummary, ...withoutVerificationSummary } = f.final;
    expect(qualityFinalSchema.safeParse({ ...f.final, findings: [withoutCorrection] }).success).toBe(false);
    expect(qualityFinalSchema.safeParse(withoutVerificationSummary).success).toBe(false);
    for (const invalid of [undefined, null, "", " \t\n "]) {
      expect(
        qualityFinalSchema.safeParse({ ...f.final, findings: [{ ...finding, correction: invalid }] }).success,
      ).toBe(false);
      expect(qualityFinalSchema.safeParse({ ...f.final, verificationSummary: invalid }).success).toBe(false);
    }
    const validated = succeeds(f.validate()).final;
    expect(validated.findings[0]!.correction).toBe(correction);
    expect(validated.verificationSummary).toBe(verificationSummary);
    expect(verificationSummary).not.toBe(f.final.summary);
    expect(verificationSummary).not.toBe(f.final.axisCoverage.A4.summary);
  });

  test("requires an explicit bounded observation array containing only nonblank text", () => {
    const f = fixture();
    const { nonBlockingObservations, ...withoutObservations } = f.final;
    expect(qualityFinalSchema.safeParse(withoutObservations).success).toBe(false);
    for (const invalid of [undefined, null, "none", [""], [" \t\n "], [null], [7], Array(8_193).fill("Note")]) {
      expect(qualityFinalSchema.safeParse({ ...f.final, nonBlockingObservations: invalid }).success).toBe(false);
    }
    expect(succeeds(f.validate()).final.nonBlockingObservations).toEqual(nonBlockingObservations);
    expect(nonBlockingObservations).toEqual([]);
    expect(
      qualityFinalSchema.safeParse({ ...f.final, nonBlockingObservations: Array(8_192).fill("Note") }).success,
    ).toBe(true);
  });

  test("nonblocking observations do not justify a changes-requested verdict", () => {
    const f = fixture();
    f.final.nonBlockingObservations = ["Consider documenting the supported empty-input behavior."];
    expect(succeeds(f.validate()).final.verdict).toBe("APPROVED");
    f.final.verdict = "CHANGES_REQUESTED";
    expect(codes(f.validate())).toContain("verdict_mismatch");
  });

  test("requires exactly A1–A5 coverage and a primary axis for every finding", () => {
    const f = fixture();
    expect(qualityFinalSchema.safeParse({ ...f.final, axisCoverage: undefined }).success).toBe(false);
    expect(
      qualityFinalSchema.safeParse({ ...f.final, axisCoverage: { ...f.final.axisCoverage, A5: undefined } }).success,
    ).toBe(false);
    expect(
      qualityFinalSchema.safeParse({
        ...f.final,
        axisCoverage: { ...f.final.axisCoverage, A6: f.final.axisCoverage.A5 },
      }).success,
    ).toBe(false);
    expect(
      qualityFinalSchema.safeParse({
        ...f.final,
        axisCoverage: { ...f.final.axisCoverage, A1: { summary: "  " } },
      }).success,
    ).toBe(false);
    expect(
      qualityFinalSchema.safeParse({
        ...f.final,
        axisCoverage: { ...f.final.axisCoverage, A1: { summary: "Reviewed", evidenceIds: [] } },
      }).success,
    ).toBe(false);
    const finding = f.accepted().finding;
    expect(qualityFinalSchema.safeParse({ ...f.final, findings: [{ ...finding, axis: undefined }] }).success).toBe(
      false,
    );
    expect(qualityFinalSchema.safeParse({ ...f.final, findings: [{ ...finding, axis: "A6" }] }).success).toBe(false);
    finding.axis = "A3";
    expect(succeeds(f.validate()).final.findings[0]!.axis).toBe("A3");
  });

  test("shared provenance needs real evidence from each stage's own worker", () => {
    const missing = fixture();
    missing.initialStage.payload.evidenceIds = ["missing"];
    expect(codes(missing.validate())).toEqual(expect.arrayContaining(["reference_missing", "stage_evidence_missing"]));

    const wrongKind = fixture();
    wrongKind.omissionStage.payload.evidenceIds = [wrongKind.initialStage.id];
    expect(codes(wrongKind.validate())).toEqual(
      expect.arrayContaining(["reference_missing", "stage_evidence_missing"]),
    );

    const borrowed = fixture();
    borrowed.omissionStage.payload.evidenceIds = [borrowed.initialEvidence.id];
    const result = borrowed.validate();
    expect(codes(result)).toContain("stage_evidence_missing");
    if (!result.ok)
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: "stage_evidence_missing",
          path: "final.omissionStageIds",
        }),
      );

    const mixed = fixture();
    mixed.omissionStage.payload.evidenceIds.push(mixed.initialEvidence.id);
    expect(succeeds(mixed.validate()).final.axisCoverage).toEqual(mixed.final.axisCoverage);
  });

  test("malformed unknown inputs return errors instead of throwing or approving", () => {
    const f = fixture();
    const malformed: unknown[] = [undefined, null, "bad", [], { version: 2 }];
    for (const input of malformed) {
      expect(codes(validateQualityReview(input, f.records, f.final, f.lineage, f.finalSource))).toContain(
        "schema_invalid",
      );
      expect(codes(validateQualityReview(f.snapshot, input, f.final, f.lineage, f.finalSource))).toContain(
        Array.isArray(input) ? "reference_missing" : "schema_invalid",
      );
      expect(codes(validateQualityReview(f.snapshot, f.records, input, f.lineage, f.finalSource))).toContain(
        "schema_invalid",
      );
      expect(
        codes(validateQualityReview(f.snapshot, f.records, f.final, input as NativeLineageReceipt, f.finalSource)),
      ).toContain("schema_invalid");
    }
    const broken = { ...f.initialEvidence.payload, observation: String.fromCharCode(0xd800) };
    f.records[0] = { ...f.initialEvidence, payload: broken };
    expect(codes(f.validate())).toContain("invalid_input");
  });

  test("record source must match real agent, session, owner chain, depth and sequence", () => {
    for (const field of ["agentId", "sessionId", "taskDepth", "sequence"] as const) {
      const f = fixture();
      const source = {
        ...f.initialStage.source,
        [field]: field === "taskDepth" || field === "sequence" ? 199 : "invented",
      };
      f.records[1] = { ...f.initialStage, source };
      expect(codes(f.validate())).toContain("native_source");
    }
    const f = fixture();
    f.lineage.attempts[0]!.ownerSessionId = "not-main";
    expect(codes(f.validate())).toContain("native_owner");
  });

  test("native root cannot act as reviewer or verifier and child cannot submit final", () => {
    const f = fixture("main");
    expect(codes(f.validate())).toContain("native_source");
    const g = fixture();
    g.accepted("initial", "main");
    expect(codes(g.validate())).toContain("accepted_verification_missing");
    const h = fixture();
    h.finalSource.agentId = "initial";
    h.finalSource.sessionId = "session-initial";
    h.finalSource.taskDepth = 1;
    expect(codes(h.validate())).toContain("final_source");
  });

  test("native nesting is accepted only with exact owner session and depth", () => {
    const f = fixture();
    f.worker("nested-verifier", "verifier");
    f.accepted("initial", "nested-verifier");
    expect(succeeds(f.validate()).final.findings).toHaveLength(1);
    f.lineage.attempts[3]!.ownerSessionId = "session-sweep";
    expect(codes(f.validate())).toContain("native_owner");
  });

  test("rejects duplicate native identities, cyclic owners and missing settlement", () => {
    const f = fixture();
    f.lineage.attempts[1]!.sessionId = f.lineage.attempts[0]!.sessionId;
    expect(codes(f.validate())).toContain("native_identity");
    const g = fixture();
    g.lineage.attempts[0]!.ownerId = "initial";
    g.lineage.attempts[0]!.ownerSessionId = "session-initial";
    expect(codes(g.validate())).toContain("native_owner");
    const h = fixture();
    const lineage = {
      ...h.lineage,
      attempts: [{ ...h.lineage.attempts[0], settlement: "running" }, ...h.lineage.attempts.slice(1)],
    };
    expect(
      codes(validateQualityReview(h.snapshot, h.records, h.final, lineage as NativeLineageReceipt, h.finalSource)),
    ).toContain("schema_invalid");
  });

  test("all native callback sources and final callback are unique", () => {
    const f = fixture();
    f.records.push(structuredClone(f.initialEvidence));
    expect(codes(f.validate())).toEqual(
      expect.arrayContaining(["record_id_reused", "record_sequence_reused", "record_call_reused"]),
    );
    const g = fixture();
    g.finalSource.sequence = g.initialStage.source.sequence;
    expect(codes(g.validate())).toEqual(expect.arrayContaining(["final_order", "final_source"]));
  });
});

describe("standalone native lineage validation", () => {
  test("does not require quality records or fabricate final stages and returns an immutable copy", () => {
    const f = fixture();
    const result = validateQualityNativeLineage(f.lineage);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.value).toEqual(f.lineage);
    expect(result.value).not.toBe(f.lineage);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.attempts[0]!.evidenceSequences)).toBe(true);
    f.lineage.attempts[0]!.evidenceSequences.push(999);
    expect(result.value.attempts[0]!.evidenceSequences).not.toContain(999);
    expect(Object.isFrozen(f.lineage)).toBe(false);
    expect(
      validateQualityNativeLineage({
        rootAgentId: "main",
        rootSessionId: "session-main",
        attempts: [],
        replacements: [],
      }).ok,
    ).toBe(true);
    f.records.length = 0;
    expect(codes(f.validate())).toContain("reference_missing");
  });

  test("malformed and noncanonical unknown input returns structured errors", () => {
    for (const input of [undefined, null, [], "lineage", { rootAgentId: "main" }]) {
      expect(codes(validateQualityNativeLineage(input))).toContain("schema_invalid");
    }
    const f = fixture();
    f.lineage.rootAgentId = String.fromCharCode(0xd800);
    expect(codes(validateQualityNativeLineage(f.lineage))).toContain("invalid_input");
    const g = fixture();
    expect(
      codes(
        validateQualityNativeLineage({
          ...g.lineage,
          attempts: [{ ...g.lineage.attempts[0], disposeResolved: false }, ...g.lineage.attempts.slice(1)],
        }),
      ),
    ).toContain("schema_invalid");
  });

  test("native verification assignments are optional for ordinary tasks and strict when present", () => {
    const f = fixture();
    expect(validateQualityNativeLineage(f.lineage).ok).toBe(true);
    for (const verificationAssignments of [
      [{ candidateId: "candidate", candidateDigest: "not-a-digest" }],
      [{ candidateId: "candidate", candidateDigest: "4".repeat(64), verified: true }],
      [{ candidateDigest: "4".repeat(64) }],
      { candidateId: "candidate", candidateDigest: "4".repeat(64) },
    ]) {
      const lineage = {
        ...f.lineage,
        attempts: [{ ...f.lineage.attempts[0], verificationAssignments }, ...f.lineage.attempts.slice(1)],
      };
      expect(codes(validateQualityNativeLineage(lineage))).toContain("schema_invalid");
    }
    const undefinedAssignment = {
      ...f.lineage,
      attempts: [{ ...f.lineage.attempts[0], verificationAssignments: undefined }, ...f.lineage.attempts.slice(1)],
    };
    expect(codes(validateQualityNativeLineage(undefinedAssignment))).toContain("invalid_input");
  });

  test("standalone and full validators share ownership, generation, sequence and terminal checks", () => {
    const cases: Array<{ code: string; mutate: (lineage: Mutable<NativeLineageReceipt>) => void }> = [
      {
        code: "native_identity",
        mutate: (lineage) => {
          lineage.attempts[1]!.sessionId = lineage.attempts[0]!.sessionId;
        },
      },
      {
        code: "native_identity",
        mutate: (lineage) => {
          lineage.attempts[1]!.jobId = lineage.attempts[0]!.jobId;
          lineage.attempts[1]!.generation = lineage.attempts[0]!.generation;
        },
      },
      {
        code: "native_owner",
        mutate: (lineage) => {
          lineage.attempts[0]!.ownerSessionId = "wrong-root-session";
        },
      },
      {
        code: "native_owner",
        mutate: (lineage) => {
          lineage.attempts[0]!.ownerId = "missing-owner";
        },
      },
      {
        code: "native_owner",
        mutate: (lineage) => {
          lineage.attempts[0]!.ownerId = "sweep";
          lineage.attempts[0]!.ownerSessionId = "session-sweep";
          lineage.attempts[1]!.ownerId = "initial";
          lineage.attempts[1]!.ownerSessionId = "session-initial";
        },
      },
      {
        code: "native_incomplete",
        mutate: (lineage) => {
          lineage.attempts[0]!.cleanupOrder = lineage.attempts[0]!.dispatchOrder;
        },
      },
      {
        code: "native_incomplete",
        mutate: (lineage) => {
          lineage.attempts[0]!.status = "failed";
        },
      },
      {
        code: "native_sequence",
        mutate: (lineage) => {
          lineage.attempts[1]!.evidenceSequences.push(lineage.attempts[0]!.evidenceSequences[0]!);
        },
      },
      {
        code: "duplicate_reference",
        mutate: (lineage) => {
          lineage.attempts[0]!.resourceRunIds.push(lineage.attempts[0]!.resourceRunIds[0]!);
        },
      },
    ];
    for (const { code, mutate } of cases) {
      const f = fixture();
      mutate(f.lineage);
      expect(codes(validateQualityNativeLineage(f.lineage))).toContain(code);
      expect(codes(f.validate())).toContain(code);
    }
  });

  test("nested owner chains and distinct job generations remain valid", () => {
    const f = fixture();
    f.worker("nested", "verifier");
    f.lineage.attempts[1]!.jobId = f.lineage.attempts[0]!.jobId;
    f.lineage.attempts[1]!.generation = "generation-2";
    const result = validateQualityNativeLineage(f.lineage);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.value.attempts[3]!.ownerId).toBe("verifier");
  });

  test("same-contract settled replacement is required without depending on quality final fields", () => {
    function recovery() {
      const f = fixture();
      const failed = f.lineage.attempts[0]!;
      failed.status = "failed";
      failed.failures.push({
        source: "job",
        resourceRunId: failed.resourceRunIds[0]!,
        code: "job-failed",
        message: "Native failure",
      });
      const replacement = f.worker("replacement");
      replacement.replayOfFailedSubagentId = failed.agentId;
      replacement.evidenceSequences.push(99);
      f.lineage.replacements.push({ failedSubagentId: failed.agentId, replacementSubagentId: replacement.agentId });
      return { ...f, failed, replacement };
    }
    const f = recovery();
    expect(validateQualityNativeLineage(f.lineage).ok).toBe(true);
    expect(codes(f.validate())).toContain("final_order");
    f.lineage.replacements = [];
    expect(codes(validateQualityNativeLineage(f.lineage))).toContain("native_incomplete");
    for (const variant of ["contract", "order", "owner", "schema", "evidence", "duplicate-edge", "dangling"] as const) {
      const g = recovery();
      if (variant === "contract") g.replacement.contractSha256 = "7".repeat(64);
      if (variant === "order") g.replacement.dispatchOrder = g.failed.cleanupOrder;
      if (variant === "owner") g.replacement.ownerSessionId = "another-session";
      if (variant === "schema") g.replacement.explicitSchema = false;
      if (variant === "evidence") g.replacement.evidenceSequences = [];
      if (variant === "duplicate-edge") g.lineage.replacements.push({ ...g.lineage.replacements[0]! });
      if (variant === "dangling") g.lineage.replacements[0]!.replacementSubagentId = "missing";
      expect(codes(validateQualityNativeLineage(g.lineage))).toContain("native_replacement");
    }
  });
});

describe("required initial and omission work", () => {
  test("zero candidates still require distinct completed initial and omission work", () => {
    const f = fixture();
    const result = succeeds(f.validate());
    expect(result.candidates).toEqual([]);
    expect(result.final.verdict).toBe("APPROVED");
    f.records.splice(f.records.indexOf(f.omissionStage), 1);
    expect(codes(f.validate())).toContain("reference_missing");
    f.final.omissionStageIds = [];
    expect(codes(f.validate())).toContain("schema_invalid");
  });

  test("empty sweep evidence or scope cannot certify an omission pass", () => {
    const f = fixture();
    f.omissionStage.payload.evidenceIds = [];
    expect(codes(f.validate())).toContain("schema_invalid");
    const g = fixture();
    g.omissionStage.payload.scope = [];
    expect(codes(g.validate())).toContain("schema_invalid");
  });

  test("omission uses a separate native session after initial investigation", () => {
    expect(codes(fixture("initial").validate())).toContain("omission_identity");
    const f = fixture();
    f.omissionStage.source.sequence = 1;
    const previous = f.omissionStage.id;
    f.omissionStage.id = qualityRecordId(f.snapshot.runId, f.omissionStage.source, f.omissionStage.payload);
    f.final.omissionStageIds = [f.omissionStage.id];
    expect(previous).not.toBe(f.omissionStage.id);
    expect(codes(f.validate())).toContain("omission_order");
  });

  test("both scope unions cover every host scope and reject arbitrary scope claims", () => {
    const f = fixture();
    f.snapshot.scope.push("storage-error-path");
    expect(codes(f.validate())).toEqual(expect.arrayContaining(["initial_coverage", "omission_coverage"]));
    f.initialStage.payload.scope.push("storage-error-path");
    expect(codes(f.validate())).toContain("omission_coverage");
    f.omissionStage.payload.scope.push("storage-error-path");
    expect(succeeds(f.validate()).final.findings).toEqual([]);
    f.omissionStage.payload.scope.push("made-up-scope");
    expect(codes(f.validate())).toContain("stage_scope");
  });

  test("scope may be split among several completed task records", () => {
    const f = fixture();
    f.snapshot.scope.push("storage-error-path");
    f.worker("initial-storage");
    f.worker("sweep-storage");
    const initialEvidence = f.evidence("initial-storage", "storage-initial-source");
    const initial = f.emit("initial-storage", {
      version: 1,
      kind: "stage",
      stage: "initial",
      scope: ["storage-error-path"],
      evidenceIds: [initialEvidence.id],
    });
    const omissionEvidence = f.evidence("sweep-storage", "storage-omission-source");
    const sweep = f.emit("sweep-storage", {
      version: 1,
      kind: "stage",
      stage: "omission",
      scope: [...f.snapshot.scope],
      evidenceIds: [omissionEvidence.id],
    });
    f.final.initialStageIds.push(initial.id);
    f.final.omissionStageIds = [sweep.id];
    expect(succeeds(f.validate()).final.initialStageIds).toHaveLength(2);
  });

  test("interleaved initial A, omission A, initial B, omission B completes both scopes", () => {
    const f = fixture();
    f.snapshot.scope.push("storage-error-path");
    f.worker("initial-storage");
    f.worker("sweep-storage");
    const initialB = f.emit("initial-storage", {
      version: 1,
      kind: "stage",
      stage: "initial",
      scope: ["storage-error-path"],
      evidenceIds: [f.initialEvidence.id],
    });
    const omissionB = f.emit("sweep-storage", {
      version: 1,
      kind: "stage",
      stage: "omission",
      scope: ["storage-error-path"],
      evidenceIds: [f.omissionEvidence.id],
    });
    f.final.initialStageIds.push(initialB.id);
    f.final.omissionStageIds.push(omissionB.id);
    const value = succeeds(f.validate());
    expect(value.final.initialStageIds).toEqual([f.initialStage.id, initialB.id]);
    expect(value.final.omissionStageIds).toEqual([f.omissionStage.id, omissionB.id]);
  });

  test("omission B before initial B is rejected even after initial A completed", () => {
    const f = fixture();
    f.snapshot.scope.push("storage-error-path");
    f.worker("initial-storage");
    f.worker("sweep-storage");
    const omissionB = f.emit("sweep-storage", {
      version: 1,
      kind: "stage",
      stage: "omission",
      scope: ["storage-error-path"],
      evidenceIds: [f.omissionEvidence.id],
    });
    const initialB = f.emit("initial-storage", {
      version: 1,
      kind: "stage",
      stage: "initial",
      scope: ["storage-error-path"],
      evidenceIds: [f.initialEvidence.id],
    });
    f.final.initialStageIds.push(initialB.id);
    f.final.omissionStageIds.push(omissionB.id);
    const result = f.validate();
    expect(codes(result)).toContain("omission_order");
    if (result.ok) throw new Error("Expected a rejected omission order");
    expect(result.errors.filter((error) => error.code === "omission_order").map((error) => error.path)).toEqual([
      "final.omissionStageIds.1",
    ]);
  });

  test("an initial update excluded from final references stales its earlier same-scope omission", () => {
    const f = fixture();
    const update = f.emit("initial", {
      version: 1,
      kind: "stage",
      stage: "initial",
      scope: [...f.snapshot.scope],
      evidenceIds: [f.initialEvidence.id],
    });
    expect(f.final.initialStageIds).not.toContain(update.id);
    expect(codes(f.validate())).toContain("omission_order");
    const refreshedSweep = f.emit("sweep", {
      version: 1,
      kind: "stage",
      stage: "omission",
      scope: [...f.snapshot.scope],
      evidenceIds: [f.omissionEvidence.id],
    });
    f.final.omissionStageIds = [refreshedSweep.id];
    const value = succeeds(f.validate());
    expect(value.records.some((record) => record.id === f.omissionStage.id)).toBe(true);
    expect(value.records.some((record) => record.id === update.id)).toBe(true);
  });

  test("a later correctly ordered omission still cannot reuse its scope's initial session", () => {
    const f = fixture();
    const laterSweep = f.emit("initial", {
      version: 1,
      kind: "stage",
      stage: "omission",
      scope: [...f.snapshot.scope],
      evidenceIds: [f.omissionEvidence.id],
    });
    f.final.omissionStageIds = [laterSweep.id];
    const errors = codes(f.validate());
    expect(errors).toContain("omission_identity");
    expect(errors).not.toContain("omission_order");
  });

  test("omitting an initial record from the final cannot disguise reuse of its native session", () => {
    const f = fixture("initial");
    const replacementInitial = f.emit("sweep", {
      version: 1,
      kind: "stage",
      stage: "initial",
      scope: [...f.snapshot.scope],
      evidenceIds: [f.initialEvidence.id],
    });
    const sweep = f.emit("initial", {
      version: 1,
      kind: "stage",
      stage: "omission",
      scope: [...f.snapshot.scope],
      evidenceIds: [f.omissionEvidence.id],
    });
    f.final.initialStageIds = [replacementInitial.id];
    f.final.omissionStageIds = [sweep.id];
    expect(codes(f.validate())).toContain("omission_identity");
  });
});

describe("immutable candidate versions and independent verification", () => {
  test("accepted graph preserves complete candidate and exact-version verifier", () => {
    const f = fixture();
    const a = f.accepted();
    const result = succeeds(f.validate());
    expect(result.candidates).toEqual([
      {
        candidateId: a.candidate.id,
        candidateDigest: qualityCandidateDigest(a.candidate),
        dispositionId: a.disposition.id,
        state: "accepted",
        canonicalCandidateId: a.candidate.id,
        findingId: a.finding.id,
      },
    ]);
    expect(result.records).toEqual(f.records);
  });

  test("accepted candidates reject missing, originator, stale and non-agreeing verification", () => {
    for (const variant of ["missing", "originator", "stale", "unresolved", "refutes"] as const) {
      const f = fixture();
      const a = f.accepted("initial", variant === "originator" ? "initial" : "verifier");
      if (variant === "missing") {
        a.disposition.payload.verificationIds = [];
      } else if (variant === "stale") {
        a.verification.payload.candidateDigest = "f".repeat(64);
      } else if (variant === "unresolved" || variant === "refutes") {
        a.verification.payload.outcome = variant;
      }
      expect(codes(f.validate())).toContain("accepted_verification_missing");
      if (variant === "stale") expect(codes(f.validate())).toContain("candidate_digest");
    }
  });

  test("accepted verification must match the host-observed native assignment candidate and digest", () => {
    for (const variant of ["missing", "empty", "candidate", "digest"] as const) {
      const f = fixture();
      const accepted = f.accepted();
      const attempt = f.lineage.attempts.find((item) => item.agentId === "verifier")!;
      expect(attempt.verificationAssignments).toEqual([
        { candidateId: accepted.candidate.id, candidateDigest: qualityCandidateDigest(accepted.candidate) },
      ]);
      if (variant === "missing") delete attempt.verificationAssignments;
      if (variant === "empty") attempt.verificationAssignments = [];
      if (variant === "candidate") attempt.verificationAssignments![0]!.candidateId = "another-candidate";
      if (variant === "digest") attempt.verificationAssignments![0]!.candidateDigest = "8".repeat(64);
      expect(codes(f.validate())).toEqual(
        expect.arrayContaining(["accepted_verification_missing", "finding_verification_missing"]),
      );
    }
  });

  test("assignment on another native session cannot authorize the verifier", () => {
    const f = fixture();
    f.accepted();
    const verifier = f.lineage.attempts.find((attempt) => attempt.agentId === "verifier")!;
    const sweep = f.lineage.attempts.find((attempt) => attempt.agentId === "sweep")!;
    sweep.verificationAssignments = structuredClone(verifier.verificationAssignments!);
    delete verifier.verificationAssignments;
    expect(codes(f.validate())).toContain("accepted_verification_missing");
    verifier.verificationAssignments = structuredClone(sweep.verificationAssignments);
    verifier.sessionId = "wrong-native-session";
    expect(codes(f.validate())).toEqual(expect.arrayContaining(["native_source", "accepted_verification_missing"]));
  });

  test("a model verification payload cannot grant its own assignment", () => {
    const f = fixture();
    const accepted = f.accepted();
    expect(
      qualityEventPayloadSchema.safeParse({
        ...accepted.verification.payload,
        verificationAssignments: [
          { candidateId: accepted.candidate.id, candidateDigest: qualityCandidateDigest(accepted.candidate) },
        ],
      }).success,
    ).toBe(false);
    const value = succeeds(f.validate());
    const verifier = value.nativeLineage.attempts.find((attempt) => attempt.agentId === "verifier")!;
    expect(Object.isFrozen(verifier.verificationAssignments)).toBe(true);
    expect(Object.isFrozen(verifier.verificationAssignments![0])).toBe(true);
  });

  test("an assigned candidate cannot avoid its report through an unresolved or refuted root disposition", () => {
    for (const state of ["unresolved", "refuted"] as const) {
      const f = fixture();
      const candidate = f.candidate();
      const verifier = f.lineage.attempts.find((attempt) => attempt.agentId === "verifier")!;
      verifier.verificationAssignments = [
        { candidateId: candidate.id, candidateDigest: qualityCandidateDigest(candidate) },
      ];
      f.dispose(candidate, state, [], state === "refuted" ? [f.omissionEvidence.id] : []);
      if (state === "unresolved") {
        f.final.limitations.push({
          candidateIds: [candidate.id],
          reason: "The root claims semantic uncertainty without the assigned report.",
        });
      }
      expect(codes(f.validate())).toContain("required_verification_missing");
      delete verifier.verificationAssignments;
      expect(succeeds(f.validate()).candidates[0]!.state).toBe(state);
    }
  });

  test("assigned independent unresolved reports complete the obligation without becoming a finding", () => {
    const f = fixture();
    const candidate = f.candidate();
    const verification = f.verify(candidate, "verifier", "unresolved");
    f.dispose(candidate, "unresolved", [verification.id]);
    f.final.limitations.push({
      candidateIds: [candidate.id],
      reason: "Independent static review could not determine the external precondition.",
    });
    const value = succeeds(f.validate());
    expect(value.final.verdict).toBe("APPROVED");
    expect(value.final.findings).toEqual([]);
    const second = f.worker("second-verifier");
    second.verificationAssignments = [
      { candidateId: candidate.id, candidateDigest: qualityCandidateDigest(candidate) },
    ];
    expect(codes(f.validate())).toContain("required_verification_missing");
  });

  test("assigned reports must be non-originator reports even for semantic unresolved", () => {
    const f = fixture();
    const candidate = f.candidate();
    const verification = f.verify(candidate, "initial", "unresolved");
    f.dispose(candidate, "unresolved", [verification.id]);
    f.final.limitations.push({
      candidateIds: [candidate.id],
      reason: "The discoverer's own uncertainty cannot complete independent verification.",
    });
    expect(codes(f.validate())).toContain("required_verification_missing");
  });

  test("assigned unknown candidates and stale candidate digests fail even with no final findings", () => {
    for (const variant of ["candidate", "digest"] as const) {
      const f = fixture();
      const candidate = f.candidate();
      const verifier = f.lineage.attempts.find((attempt) => attempt.agentId === "verifier")!;
      verifier.verificationAssignments = [
        {
          candidateId: variant === "candidate" ? "unknown-candidate" : candidate.id,
          candidateDigest: variant === "digest" ? "7".repeat(64) : qualityCandidateDigest(candidate),
        },
      ];
      f.dispose(candidate, "unresolved");
      f.final.limitations.push({ candidateIds: [candidate.id], reason: "No finding is claimed." });
      expect(codes(f.validate())).toContain("assignment_binding_invalid");
    }
  });

  test("all assigned targets need reports and completed reports retain normal disposition linkage", () => {
    const f = fixture();
    const first = f.candidate();
    const second = f.candidate("sweep", "second-obligation");
    const verification = f.verify(first, "verifier", "unresolved");
    const verifier = f.lineage.attempts.find((attempt) => attempt.agentId === "verifier")!;
    verifier.verificationAssignments!.push({ candidateId: second.id, candidateDigest: qualityCandidateDigest(second) });
    f.dispose(first, "unresolved");
    f.dispose(second, "unresolved");
    f.final.limitations.push({ candidateIds: [first.id, second.id], reason: "Both hypotheses remain unresolved." });
    expect(codes(f.validate())).toEqual(expect.arrayContaining(["required_verification_missing", "verification_loss"]));
    expect(verification.payload.candidateId).toBe(first.id);
  });

  test("a verifier-discovered candidate still needs another independent verifier", () => {
    const f = fixture();
    f.accepted();
    f.accepted("verifier", "verifier", "new-verifier-defect");
    expect(codes(f.validate())).toContain("accepted_verification_missing");
    const g = fixture();
    g.accepted();
    g.accepted("verifier", "sweep", "new-verifier-defect");
    expect(succeeds(g.validate()).candidates).toHaveLength(2);
  });

  test("candidate IDs bind run, native event and local key, not mutable semantic bytes", () => {
    const f = fixture();
    const candidate = f.candidate();
    const original = qualityRecordId(f.snapshot.runId, candidate.source, candidate.payload);
    const changed = { ...candidate.payload, impact: "Different impact" };
    expect(qualityRecordId(f.snapshot.runId, candidate.source, changed)).toBe(original);
    expect(qualityCandidateDigest({ ...candidate, payload: changed })).not.toBe(qualityCandidateDigest(candidate));
    expect(qualityRecordId("other-run", candidate.source, candidate.payload)).not.toBe(original);
    expect(qualityRecordId(f.snapshot.runId, { ...candidate.source, sequence: 999 }, candidate.payload)).not.toBe(
      original,
    );
    f.candidate("initial", candidate.payload.localKey).payload.impact = "Different impact";
    expect(codes(f.validate())).toContain("local_key_conflict");
  });

  test("same bytes cannot create a second candidate under the same local key", () => {
    const f = fixture();
    f.candidate();
    f.candidate();
    expect(codes(f.validate())).toContain("local_key_reused");
  });

  test("all retained candidates require a disposition; multiple final dispositions conflict", () => {
    const f = fixture();
    const candidate = f.candidate();
    expect(codes(f.validate())).toContain("disposition_missing");
    f.dispose(candidate, "unresolved");
    f.final.limitations.push({
      candidateIds: [candidate.id],
      reason: "Consumer precondition cannot be decided statically.",
    });
    succeeds(f.validate());
    f.dispose(candidate, "refuted", [], [f.omissionEvidence.id]);
    expect(codes(f.validate())).toContain("disposition_conflict");
  });

  test("every completed verification including disagreement remains linked", () => {
    const f = fixture();
    const a = f.accepted();
    f.verify(a.candidate, "sweep", "unresolved");
    expect(codes(f.validate())).toContain("verification_loss");
    const g = fixture();
    const candidate = g.candidate();
    const disagreement = g.verify(candidate, "sweep", "refutes", [g.omissionEvidence.id]);
    const agreement = g.verify(candidate);
    const disposition = g.dispose(candidate, "accepted", [disagreement.id, agreement.id], [g.omissionEvidence.id]);
    const finding = g.finding(candidate, disposition.payload.verificationIds);
    finding.counterevidenceIds = [g.omissionEvidence.id];
    expect(succeeds(g.validate()).records.filter((record) => record.payload.kind === "verification")).toHaveLength(2);
  });
});

describe("evidence and exact immutable snapshot", () => {
  test("all final identity fields must match the host snapshot", () => {
    for (const field of [
      "runId",
      "repositoryId",
      "prNumber",
      "headSha",
      "baseSha",
      "mergeBaseSha",
      "corpusDigest",
    ] as const) {
      const f = fixture();
      const bad = {
        ...f.final,
        [field]:
          field === "prNumber"
            ? 19
            : field.endsWith("Sha")
              ? FOREIGN
              : field === "corpusDigest"
                ? "9".repeat(64)
                : "other",
      };
      expect(codes(validateQualityReview(f.snapshot, f.records, bad, f.lineage, f.finalSource))).toContain(
        "snapshot_mismatch",
      );
    }
  });

  test("snapshot roots must be permitted commit IDs and locations cannot escape repository paths", () => {
    const f = fixture();
    f.snapshot.allowedCommitIds = [HEAD];
    expect(codes(f.validate())).toContain("snapshot_commit_missing");
    for (const path of ["/etc/passwd", "../outside", "src/../../outside", "src//file", "src/./file"]) {
      const g = fixture();
      const candidate = g.candidate();
      candidate.payload.location.path = path;
      expect(codes(g.validate())).toContain("schema_invalid");
    }
  });

  test("code ranges reject zero and reversed lines without losing exact unusual Git paths", () => {
    const f = fixture();
    for (const [lineStart, lineEnd] of [
      [0, 2],
      [3, 2],
    ] as const) {
      expect(
        qualityEventPayloadSchema.safeParse({
          ...f.initialEvidence.payload,
          source: { ...f.initialEvidence.payload.source, lineStart, lineEnd },
        }).success,
      ).toBe(false);
    }
    const path = "odd\tname\nfile.ts";
    const parsed = qualityEventPayloadSchema.parse({
      ...f.initialEvidence.payload,
      source: { ...f.initialEvidence.payload.source, path },
    });
    if (parsed.kind !== "evidence" || parsed.source.kind !== "code") throw new Error("Expected code evidence");
    expect(parsed.source.path).toBe(path);
  });

  test("evidence is exact-SHA code/history or exact-head CI, never floating references", () => {
    const f = fixture();
    f.initialEvidence.payload.source.sha = FOREIGN;
    expect(codes(f.validate())).toContain("evidence_sha");
    const g = fixture();
    g.emit("sweep", {
      version: 1,
      kind: "evidence",
      localKey: "history",
      source: { kind: "history", sha: ANCESTOR },
      observation: "The ancestor lacks the current null branch.",
    });
    g.emit("sweep", {
      version: 1,
      kind: "evidence",
      localKey: "head-ci",
      source: { kind: "ci", sha: HEAD },
      observation: "The frozen exact-head check reports failure in the consumer test.",
    });
    succeeds(g.validate());
    g.emit("sweep", {
      version: 1,
      kind: "evidence",
      localKey: "base-ci",
      source: { kind: "ci", sha: BASE },
      observation: "This check is for the wrong revision.",
    });
    expect(codes(g.validate())).toContain("ci_sha");
    expect(
      qualityEventPayloadSchema.safeParse({
        ...f.initialEvidence.payload,
        source: { kind: "code", sha: "HEAD", path: "src/producer.ts", lineStart: 1, lineEnd: 2 },
      }).success,
    ).toBe(false);
  });

  test("candidate and verification require evidence at their exact location SHA", () => {
    const f = fixture();
    const a = f.accepted();
    a.candidate.payload.location.sha = ANCESTOR;
    a.verification.payload.candidateDigest = qualityCandidateDigest(a.candidate);
    a.finding.location.sha = ANCESTOR;
    expect(codes(f.validate())).toContain("candidate_sha_evidence");
  });

  test("dangling, wrong-kind, future and duplicate evidence references fail", () => {
    const f = fixture();
    f.initialStage.payload.evidenceIds = ["missing"];
    expect(codes(f.validate())).toContain("reference_missing");
    const g = fixture();
    g.omissionStage.payload.evidenceIds = [g.initialStage.id];
    expect(codes(g.validate())).toContain("reference_missing");
    const h = fixture();
    h.initialStage.payload.evidenceIds = [h.omissionEvidence.id];
    expect(codes(h.validate())).toContain("reference_order");
    const j = fixture();
    j.initialStage.payload.evidenceIds.push(j.initialEvidence.id);
    expect(codes(j.validate())).toContain("duplicate_reference");
  });

  test("counterevidence and verification evidence cannot disappear during disposition or synthesis", () => {
    const f = fixture();
    const candidate = f.candidate();
    candidate.payload.counterevidenceIds = [f.omissionEvidence.id];
    const verification = f.verify(candidate, "verifier", "agrees", [f.omissionEvidence.id]);
    const disposition = f.dispose(candidate, "accepted", [verification.id], [f.omissionEvidence.id]);
    const finding = f.finding(candidate, [verification.id]);
    succeeds(f.validate());
    finding.counterevidenceIds = [];
    expect(codes(f.validate())).toContain("evidence_loss");
    finding.counterevidenceIds = [f.omissionEvidence.id];
    disposition.payload.counterevidenceIds = [];
    expect(codes(f.validate())).toContain("evidence_loss");
  });
});

describe("append-only disposition revisions", () => {
  test("accepted to refuted retains the candidate, old agreement and reason with new counterevidence", () => {
    const f = fixture();
    const accepted = f.accepted();
    const old = structuredClone(accepted.disposition);
    const candidateDigest = qualityCandidateDigest(accepted.candidate);
    const counterevidence = f.evidence("sweep", "consumer-guard");
    const refutation = f.verify(accepted.candidate, "sweep", "refutes", [counterevidence.id], old.id);
    const revised = f.dispose(accepted.candidate, "refuted", [refutation.id], [counterevidence.id], undefined, old.id);
    f.final.findings = [];
    const value = succeeds(f.validate());
    expect(value.candidates).toHaveLength(1);
    expect(value.candidates[0]).toMatchObject({
      candidateId: accepted.candidate.id,
      candidateDigest,
      dispositionId: revised.id,
      state: "refuted",
      findingId: null,
    });
    expect(value.records.find((record) => record.id === old.id)).toEqual(old);
    expect(value.records.some((record) => record.id === accepted.verification.id)).toBe(true);
    expect(revised.payload.verificationIds).not.toContain(accepted.verification.id);
  });

  test("a provisional unverified acceptance can be superseded but cannot reuse its old evidence as a new refutation", () => {
    const f = fixture();
    const candidate = f.candidate();
    const provisional = f.dispose(candidate, "accepted");
    expect(codes(f.validate())).toContain("accepted_verification_missing");
    const revision = f.dispose(candidate, "refuted", [], [f.initialEvidence.id], undefined, provisional.id);
    expect(codes(f.validate())).toContain("revision_counterevidence");
    revision.payload.counterevidenceIds = [f.omissionEvidence.id];
    const value = succeeds(f.validate());
    expect(value.candidates[0]!.state).toBe("refuted");
    expect(value.records.find((record) => record.id === provisional.id)?.payload).toEqual(provisional.payload);
  });

  test("refuted to accepted needs fresh independent reconsideration and retains historical counterevidence", () => {
    const f = fixture();
    const candidate = f.candidate();
    const refutation = f.verify(candidate, "sweep", "refutes", [f.omissionEvidence.id]);
    const previous = f.dispose(candidate, "refuted", [refutation.id], [f.omissionEvidence.id]);
    const agreement = f.verify(candidate, "verifier", "agrees", [f.omissionEvidence.id], previous.id);
    agreement.payload.rationale =
      "The prior consumer guard covers a different call path; the public empty-input path still reaches the dereference.";
    const revised = f.dispose(candidate, "accepted", [agreement.id], [f.omissionEvidence.id], undefined, previous.id);
    const finding = f.finding(candidate, [agreement.id]);
    finding.counterevidenceIds = [f.omissionEvidence.id];
    const value = succeeds(f.validate());
    expect(value.candidates[0]!.dispositionId).toBe(revised.id);
    expect(value.final.findings[0]!.verificationIds).toEqual([agreement.id]);
    expect(value.records.find((record) => record.id === previous.id)?.payload).toEqual(previous.payload);
    const nativeVerifier = f.lineage.attempts.find((attempt) => attempt.agentId === "verifier")!;
    const assignment = nativeVerifier.verificationAssignments![0]!;
    expect(assignment).toEqual({ candidateId: candidate.id, candidateDigest: qualityCandidateDigest(candidate) });
    const originalDigest = assignment.candidateDigest;
    assignment.candidateDigest = "9".repeat(64);
    expect(codes(f.validate())).toContain("accepted_verification_missing");
    assignment.candidateDigest = originalDigest;
    succeeds(f.validate());
    const originatorAgreement = f.verify(candidate, "initial", "agrees", [f.omissionEvidence.id], revised.id);
    const next = f.dispose(
      candidate,
      "accepted",
      [originatorAgreement.id],
      [f.omissionEvidence.id],
      undefined,
      revised.id,
    );
    finding.verificationIds = [originatorAgreement.id];
    expect(codes(f.validate())).toContain("accepted_verification_missing");
    expect(next.payload.supersedesDispositionId).toBe(revised.id);
    finding.counterevidenceIds = [];
    expect(codes(f.validate())).toContain("evidence_loss");
  });

  test("revisions cannot reuse an old agreement or omit predecessor reconsideration", () => {
    const f = fixture();
    const accepted = f.accepted();
    const refuted = f.dispose(
      accepted.candidate,
      "refuted",
      [],
      [f.omissionEvidence.id],
      undefined,
      accepted.disposition.id,
    );
    f.dispose(accepted.candidate, "accepted", [accepted.verification.id], [], undefined, refuted.id);
    accepted.finding.counterevidenceIds = [f.omissionEvidence.id];
    expect(codes(f.validate())).toEqual(
      expect.arrayContaining(["accepted_verification_missing", "finding_verification_missing"]),
    );
    const g = fixture();
    const candidate = g.candidate();
    const previous = g.dispose(candidate, "refuted", [], [g.omissionEvidence.id]);
    const agreement = g.verify(candidate, "verifier", "agrees", [g.omissionEvidence.id]);
    g.dispose(candidate, "accepted", [agreement.id], [g.omissionEvidence.id], undefined, previous.id);
    g.finding(candidate, [agreement.id]).counterevidenceIds = [g.omissionEvidence.id];
    expect(codes(g.validate())).toContain("accepted_verification_missing");
  });

  test("reconsideration rejects missing, stale and wrong-candidate disposition references", () => {
    for (const variant of ["missing", "stale", "wrong-candidate"] as const) {
      const f = fixture();
      const candidate = f.candidate();
      const first = f.dispose(candidate, "refuted", [], [f.omissionEvidence.id]);
      const latest = f.dispose(candidate, "unresolved", [], [], undefined, first.id);
      const other = f.candidate("sweep", "other-candidate");
      const otherDisposition = f.dispose(other, "refuted", [], [f.omissionEvidence.id]);
      const reference = variant === "missing" ? "missing" : variant === "stale" ? first.id : otherDisposition.id;
      const agreement = f.verify(candidate, "verifier", "agrees", [f.omissionEvidence.id], reference);
      f.dispose(candidate, "accepted", [agreement.id], [f.omissionEvidence.id], undefined, latest.id);
      f.finding(candidate, [agreement.id]).counterevidenceIds = [f.omissionEvidence.id];
      expect(codes(f.validate())).toContain(variant === "missing" ? "reference_missing" : "verification_disposition");
    }
  });

  test("fresh reconsideration cannot silently drop the chain's earlier counterevidence", () => {
    const f = fixture();
    const candidate = f.candidate();
    const previous = f.dispose(candidate, "refuted", [], [f.omissionEvidence.id]);
    const agreement = f.verify(candidate, "verifier", "agrees", [], previous.id);
    f.dispose(candidate, "accepted", [agreement.id], [], undefined, previous.id);
    f.finding(candidate, [agreement.id]).counterevidenceIds = [f.omissionEvidence.id];
    expect(codes(f.validate())).toContain("evidence_loss");
  });

  test("unknown predecessor, wrong candidate, fork and stale revision cannot select a new current disposition", () => {
    for (const variant of ["missing", "wrong-candidate", "fork", "stale"] as const) {
      const f = fixture();
      const candidate = f.candidate();
      const first = f.dispose(candidate, "refuted", [], [f.omissionEvidence.id]);
      let predecessor = first.id;
      if (variant === "missing") predecessor = "missing";
      if (variant === "wrong-candidate") {
        const other = f.candidate("sweep", "other");
        predecessor = f.dispose(other, "refuted", [], [f.omissionEvidence.id]).id;
      }
      if (variant === "fork" || variant === "stale") {
        const second = f.dispose(candidate, "refuted", [], [f.omissionEvidence.id], undefined, first.id);
        if (variant === "stale") f.dispose(candidate, "refuted", [], [f.omissionEvidence.id], undefined, second.id);
      }
      f.dispose(candidate, "refuted", [], [f.omissionEvidence.id], undefined, predecessor);
      expect(codes(f.validate())).toContain(
        variant === "missing"
          ? "reference_missing"
          : variant === "wrong-candidate"
            ? "disposition_candidate"
            : "disposition_conflict",
      );
    }
  });

  test("self and cyclic disposition revisions fail chronological reference validation", () => {
    const f = fixture();
    const candidate = f.candidate();
    const first = f.dispose(candidate, "refuted", [], [f.omissionEvidence.id]);
    first.payload.supersedesDispositionId = first.id;
    expect(codes(f.validate())).toContain("reference_order");
    const g = fixture();
    const other = g.candidate();
    const a = g.dispose(other, "refuted", [], [g.omissionEvidence.id]);
    const b = g.dispose(other, "refuted", [], [g.omissionEvidence.id], undefined, a.id);
    a.payload.supersedesDispositionId = b.id;
    expect(codes(g.validate())).toContain("reference_order");
  });

  test("completed workers can author revisions and input array order cannot change the latest version", () => {
    const f = fixture();
    const candidate = f.candidate();
    const first = f.dispose(candidate, "refuted", [], [f.omissionEvidence.id]);
    const revision = f.emit("sweep", {
      ...first.payload,
      supersedesDispositionId: first.id,
      rationale: "The completed worker retains the refutation after additional static review.",
    });
    f.records.reverse();
    const value = succeeds(f.validate());
    expect(value.candidates[0]!.dispositionId).toBe(revision.id);
    expect(value.records.map((record) => record.id)).toEqual(f.records.map((record) => record.id));
    expect(
      qualityEventPayloadSchema.safeParse({ ...revision.payload, expiresAt: 999_999, repairBudget: 2 }).success,
    ).toBe(false);
  });

  test("revising a duplicate disposition keeps both candidate IDs and immutable candidate bytes", () => {
    const f = fixture();
    const canonical = f.candidate();
    const alias = f.candidate("sweep", "alias");
    const old = f.dispose(alias, "unresolved");
    const merged = f.dispose(alias, "duplicate_of", [], [], canonical.id, old.id);
    const verification = f.verify(canonical);
    f.dispose(canonical, "accepted", [verification.id]);
    f.finding(canonical, [verification.id]).sourceCandidateIds.push(alias.id);
    const value = succeeds(f.validate());
    expect(value.candidates.map((candidate) => candidate.candidateId)).toEqual([canonical.id, alias.id]);
    expect(value.candidates.find((candidate) => candidate.candidateId === alias.id)?.dispositionId).toBe(merged.id);
    expect(value.records.find((record) => record.id === alias.id)?.payload).toEqual(alias.payload);
    expect(value.records.some((record) => record.id === old.id)).toBe(true);
  });
});

describe("dispositions, duplicate graph and semantic limitations", () => {
  test("refuted requires concrete counterevidence, unresolved does not imply refuted", () => {
    const f = fixture();
    const candidate = f.candidate();
    const disposition = f.dispose(candidate, "refuted");
    expect(codes(f.validate())).toContain("refutation_counterevidence");
    disposition.payload.counterevidenceIds = [f.omissionEvidence.id];
    expect(succeeds(f.validate()).candidates[0]!.state).toBe("refuted");
    disposition.payload.counterevidenceIds = ["missing"];
    expect(codes(f.validate())).toContain("reference_missing");
  });

  test("semantic unresolved is retained in limitations and can coexist with approval", () => {
    const f = fixture();
    const candidate = f.candidate();
    f.dispose(candidate, "unresolved");
    expect(codes(f.validate())).toContain("unresolved_limitation_missing");
    f.final.limitations.push({
      candidateIds: [candidate.id],
      reason: "The public configuration does not establish the external consumer precondition.",
    });
    const value = succeeds(f.validate());
    expect(value.final.verdict).toBe("APPROVED");
    expect(value.candidates[0]!.state).toBe("unresolved");
    f.final.omissionStageIds = [];
    expect(codes(f.validate())).toContain("schema_invalid");
  });

  test("a limitation cannot relabel an accepted finding or a missing candidate", () => {
    const f = fixture();
    const a = f.accepted();
    f.final.limitations.push({ candidateIds: [a.candidate.id], reason: "Claimed uncertainty" });
    expect(codes(f.validate())).toContain("limitation_disposition");
    f.final.limitations[0]!.candidateIds = ["not-retained"];
    expect(codes(f.validate())).toContain("reference_missing");
  });

  test("duplicate chains retain every source ID in the final finding", () => {
    const f = fixture();
    const first = f.candidate();
    const duplicate = f.candidate("sweep", "same-path-second");
    const third = f.candidate("initial", "same-path-third");
    f.dispose(duplicate, "duplicate_of", [], [], first.id);
    f.dispose(third, "duplicate_of", [], [], duplicate.id);
    const verification = f.verify(first);
    f.dispose(first, "accepted", [verification.id]);
    const finding = f.finding(first, [verification.id]);
    finding.sourceCandidateIds.push(duplicate.id, third.id);
    const result = succeeds(f.validate());
    expect(result.candidates.map((candidate) => candidate.canonicalCandidateId)).toEqual([
      first.id,
      first.id,
      first.id,
    ]);
    expect(result.candidates.map((candidate) => candidate.findingId)).toEqual([finding.id, finding.id, finding.id]);
    finding.sourceCandidateIds.pop();
    expect(codes(f.validate())).toContain("finding_sources");
  });

  test("the final verifier cannot be any original discoverer in the merged group", () => {
    const f = fixture();
    const first = f.candidate();
    const duplicate = f.candidate("verifier", "duplicate-found-by-verifier");
    f.dispose(duplicate, "duplicate_of", [], [], first.id);
    const verification = f.verify(first, "verifier");
    f.dispose(first, "accepted", [verification.id]);
    const finding = f.finding(first, [verification.id]);
    finding.sourceCandidateIds.push(duplicate.id);
    expect(codes(f.validate())).toEqual(
      expect.arrayContaining(["accepted_verification_missing", "finding_verification_missing"]),
    );
  });

  test("duplicate graph rejects dangling targets, self links and cycles", () => {
    const f = fixture();
    const first = f.candidate();
    f.dispose(first, "duplicate_of", [], [], "missing");
    expect(codes(f.validate())).toContain("reference_missing");
    const g = fixture();
    const candidate = g.candidate();
    g.dispose(candidate, "duplicate_of", [], [], candidate.id);
    expect(codes(g.validate())).toContain("duplicate_self");
    const h = fixture();
    const a = h.candidate();
    const b = h.candidate("sweep", "other");
    h.dispose(a, "duplicate_of", [], [], b.id);
    h.dispose(b, "duplicate_of", [], [], a.id);
    expect(codes(h.validate())).toContain("duplicate_cycle");
  });

  test("duplicate unresolved aliases must remain in semantic limitations", () => {
    const f = fixture();
    const a = f.candidate();
    const b = f.candidate("sweep", "uncertain-alias");
    f.dispose(a, "unresolved");
    f.dispose(b, "duplicate_of", [], [], a.id);
    f.final.limitations.push({
      candidateIds: [a.id],
      reason: "Static evidence leaves consumer reachability unresolved.",
    });
    expect(codes(f.validate())).toContain("unresolved_limitation_missing");
    f.final.limitations[0]!.candidateIds.push(b.id);
    expect(succeeds(f.validate()).candidates).toHaveLength(2);
  });
});

describe("failed-attempt retention and replacement authority", () => {
  function recoveredFixture() {
    const f = fixture();
    const failed = f.lineage.attempts[0]!;
    failed.status = "failed";
    failed.failures.push({
      source: "yield",
      resourceRunId: failed.resourceRunIds[0]!,
      code: "invalid-output",
      message: "Native task failed after retaining candidates.",
    });
    f.worker("replacement").replayOfFailedSubagentId = failed.agentId;
    f.lineage.replacements.push({ failedSubagentId: "initial", replacementSubagentId: "replacement" });
    const candidate = f.candidate("initial", "failed-attempt-candidate");
    const replacementEvidence = f.evidence("replacement", "replacement-source");
    const replacementStage = f.emit("replacement", {
      version: 1,
      kind: "stage",
      stage: "initial",
      scope: [...f.snapshot.scope],
      evidenceIds: [replacementEvidence.id],
    });
    const sweep = f.emit("sweep", {
      version: 1,
      kind: "stage",
      stage: "omission",
      scope: [...f.snapshot.scope],
      evidenceIds: [f.omissionEvidence.id],
    });
    f.final.initialStageIds = [replacementStage.id];
    f.final.omissionStageIds = [sweep.id];
    return { ...f, failed, candidate, replacementStage };
  }

  test("failed candidates/evidence/stage audit records survive a same-contract replacement", () => {
    const f = recoveredFixture();
    const verification = f.verify(f.candidate);
    f.dispose(f.candidate, "accepted", [verification.id]);
    f.finding(f.candidate, [verification.id]);
    const value = succeeds(f.validate());
    expect(value.records.some((record) => record.id === f.initialStage.id)).toBe(true);
    expect(value.candidates[0]!.candidateId).toBe(f.candidate.id);
    f.final.initialStageIds = [f.initialStage.id];
    expect(codes(f.validate())).toContain("stage_incomplete");
  });

  test("failed verifications and dispositions are retained but never authorize a finding", () => {
    const f = recoveredFixture();
    const failedVerification = f.verify(f.candidate, "initial");
    f.emit("initial", {
      version: 1,
      kind: "disposition",
      candidateId: f.candidate.id,
      state: "unresolved",
      evidenceIds: [...f.candidate.payload.evidenceIds],
      counterevidenceIds: [],
      verificationIds: [failedVerification.id],
      rationale: "Audit-only failed-attempt decision.",
    });
    const verification = f.verify(f.candidate);
    f.dispose(f.candidate, "accepted", [verification.id]);
    const finding = f.finding(f.candidate, [verification.id]);
    const value = succeeds(f.validate());
    expect(value.records.filter((record) => record.payload.kind === "disposition")).toHaveLength(2);
    finding.verificationIds.push(failedVerification.id);
    expect(codes(f.validate())).toContain("verification_incomplete");
  });

  test("failed candidate cannot disappear without an authoritative disposition", () => {
    const f = recoveredFixture();
    expect(codes(f.validate())).toContain("disposition_missing");
  });

  test("failed assignment needs no failed report but its completed replacement must report", () => {
    const f = recoveredFixture();
    const assignment = { candidateId: f.candidate.id, candidateDigest: qualityCandidateDigest(f.candidate) };
    f.failed.verificationAssignments = [assignment];
    const replacement = f.lineage.attempts.find((attempt) => attempt.agentId === "replacement")!;
    replacement.verificationAssignments = [{ ...assignment }];
    const verification = f.verify(f.candidate, "replacement", "unresolved");
    f.dispose(f.candidate, "unresolved", [verification.id]);
    f.final.limitations.push({
      candidateIds: [f.candidate.id],
      reason: "The settled replacement completed the assigned investigation without resolving the hypothesis.",
    });
    expect(succeeds(f.validate()).candidates[0]!.state).toBe("unresolved");
    f.records.splice(f.records.indexOf(verification), 1);
    expect(codes(f.validate())).toContain("required_verification_missing");
  });

  test("a failed worker revision is audit-only and cannot become the predecessor of a root revision", () => {
    const f = recoveredFixture();
    const current = f.dispose(f.candidate, "refuted", [], [f.omissionEvidence.id]);
    const failedRevision = f.emit("initial", {
      ...current.payload,
      state: "unresolved",
      counterevidenceIds: [],
      supersedesDispositionId: current.id,
    });
    const value = succeeds(f.validate());
    expect(value.candidates[0]!.dispositionId).toBe(current.id);
    expect(value.records.some((record) => record.id === failedRevision.id)).toBe(true);
    f.dispose(f.candidate, "refuted", [], [f.omissionEvidence.id], undefined, failedRevision.id);
    expect(codes(f.validate())).toContain("disposition_conflict");
  });

  test("unreplaced failures and mismatched or premature replacements remain incomplete", () => {
    const f = recoveredFixture();
    f.dispose(f.candidate, "unresolved");
    f.final.limitations.push({
      candidateIds: [f.candidate.id],
      reason: "Semantic uncertainty after a completed replacement.",
    });
    succeeds(f.validate());
    f.lineage.replacements = [];
    expect(codes(f.validate())).toContain("native_incomplete");
    for (const variant of ["contract", "owner", "order"] as const) {
      const g = recoveredFixture();
      const replacement = g.lineage.attempts.at(-1)!;
      if (variant === "contract") replacement.contractSha256 = "7".repeat(64);
      if (variant === "owner") replacement.ownerId = "sweep";
      if (variant === "order") replacement.dispatchOrder = g.failed.cleanupOrder;
      expect(codes(g.validate())).toContain("native_replacement");
    }
  });

  test("malformed raw repair sequences need not appear in the typed graph", () => {
    const f = fixture();
    f.lineage.attempts[0]!.evidenceSequences.push(99);
    f.finalSource.sequence = 100;
    expect(succeeds(f.validate()).records).toHaveLength(4);
    // Raw completeness and repair limits are store responsibilities, not inferred from this graph receipt.
  });
});

describe("lossless final graph and semantic-neutral verdict", () => {
  test("every accepted candidate appears exactly once, and no invented finding is accepted", () => {
    const f = fixture();
    f.accepted();
    f.final.findings = [];
    expect(codes(f.validate())).toContain("accepted_finding_missing");
    const g = fixture();
    const a = g.accepted();
    g.final.findings.push(structuredClone(a.finding));
    expect(codes(g.validate())).toEqual(expect.arrayContaining(["finding_id_reused", "finding_candidate_reused"]));
    const h = fixture();
    h.accepted().finding.sourceCandidateIds = ["invented"];
    expect(codes(h.validate())).toContain("finding_disposition");
    const j = fixture();
    j.accepted().finding.verificationIds = [];
    expect(codes(j.validate())).toContain("schema_invalid");
  });

  test("verified canonical fields are not rewritten or moved to a different SHA", () => {
    for (const field of ["title", "failureCondition", "impact"] as const) {
      const f = fixture();
      f.accepted().finding[field] = "Unverified semantic change";
      expect(codes(f.validate())).toContain("finding_rewrite");
    }
    const f = fixture();
    const a = f.accepted();
    a.finding.location.sha = FOREIGN;
    expect(codes(f.validate())).toEqual(expect.arrayContaining(["finding_sha", "finding_rewrite"]));
    a.finding.location.sha = BASE;
    expect(codes(f.validate())).toContain("finding_rewrite");
  });

  test("severity is retained as a semantic claim; blocking alone governs declared verdict", () => {
    for (const severity of ["P0", "P1", "P2", "P3"] as const) {
      for (const blocking of [true, false]) {
        const f = fixture();
        const a = f.accepted();
        a.finding.severity = severity;
        a.finding.blocking = blocking;
        f.final.verdict = blocking ? "CHANGES_REQUESTED" : "APPROVED";
        const value = succeeds(f.validate());
        expect(value.final.findings[0]!.severity).toBe(severity);
        expect(value.final.findings[0]!.blocking).toBe(blocking);
        f.final.verdict = blocking ? "APPROVED" : "CHANGES_REQUESTED";
        expect(codes(f.validate())).toContain("verdict_mismatch");
      }
    }
  });

  test("large semantic fields survive validation and receipt is a deeply immutable copy", () => {
    const f = fixture();
    const candidate = f.candidate();
    candidate.payload.impact = "Complete static impact observation. ".repeat(2_000);
    const verification = f.verify(candidate);
    f.dispose(candidate, "accepted", [verification.id]);
    const finding = f.finding(candidate, [verification.id]);
    const value = succeeds(f.validate());
    expect(value.final.findings[0]!.impact.length).toBeGreaterThan(16 * 1_024);
    expect(value.final.findings[0]!.impact).toBe(finding.impact);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.records[0]!.payload)).toBe(true);
    expect(Object.isFrozen(value.nativeLineage.attempts[0]!.evidenceSequences)).toBe(true);
    expect(Object.isFrozen(f.records)).toBe(false);
    candidate.payload.title = "Caller mutation after validation";
    finding.impact = "Caller mutation";
    f.lineage.attempts[0]!.evidenceSequences.push(999);
    expect(value.records.find((record) => record.id === candidate.id)!.payload).not.toEqual(candidate.payload);
    expect(value.final.findings[0]!.impact).not.toBe(finding.impact);
    expect(value.nativeLineage.attempts[0]!.evidenceSequences).not.toContain(999);
  });

  test("explicit record capacity rejects rather than truncating to an approval", () => {
    const f = fixture();
    const records = Array.from({ length: 8_193 }, () => f.initialEvidence);
    expect(codes(validateQualityReview(f.snapshot, records, f.final, f.lineage, f.finalSource))).toContain(
      "schema_invalid",
    );
  });
});
