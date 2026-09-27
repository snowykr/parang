import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  QUALITY_REVIEW_MAX_BYTES,
  QualityReviewCapacityError,
  renderQualityReview,
} from "../src/review/quality-renderer.js";
import {
  qualityCandidateDigest,
  qualityRecordId,
  validateQualityReview,
  type QualityCandidatePayload,
  type QualityEventPayload,
  type QualityFinal,
  type QualityFinding,
  type QualityRecord,
  type QualityRecordOf,
  type QualitySnapshot,
  type QualitySource,
  type ValidatedQualityReview,
} from "../src/review/review-result.js";
import type { NativeAttemptReceipt, NativeLineageReceipt } from "../src/runtime/review-native-lineage.js";
import {
  assertQualityPublicationFormat,
  renderQualityPublicationReview,
  PublicationReviewCapacityError,
} from "../src/review/publication-renderer.js";

type Mutable<T> = T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

// Local inputs pass through the real graph validator; no product receipt casts or test-module imports.
function fixture() {
  const snapshot: QualitySnapshot = {
    version: 1,
    runId: "renderer-run",
    repositoryId: "repository-node-17",
    prNumber: 17,
    headSha: HEAD,
    baseSha: BASE,
    mergeBaseSha: BASE,
    corpusDigest: "c".repeat(64),
    allowedCommitIds: [HEAD, BASE],
    scope: ["request-path"],
  };
  const lineage: Mutable<NativeLineageReceipt> = {
    rootAgentId: "main",
    rootSessionId: "session-main",
    replacements: [],
    attempts: ["initial", "sweep", "verifier"].map(
      (id, index): Mutable<NativeAttemptReceipt> => ({
        subagentId: id,
        agentId: id,
        sessionId: `session-${id}`,
        ownerId: "main",
        ownerSessionId: "session-main",
        toolCallId: `dispatch-${id}`,
        jobId: `job-${id}`,
        generation: "generation-1",
        contractSha256: "d".repeat(64),
        explicitSchema: true,
        status: "completed",
        failures: [],
        resourceRunIds: [`resource-${id}`],
        evidenceSequences: [],
        dispatchOrder: index * 3 + 1,
        cleanupOrder: index * 3 + 2,
        jobPromiseResolved: true,
        registryRemoved: true,
        disposeResolved: true,
        settlement: "settled",
      }),
    ),
  };
  const records: QualityRecord[] = [];
  const finalSource: QualitySource = {
    agentId: "main",
    sessionId: "session-main",
    toolCallId: "submit-final",
    sequence: 1,
    taskDepth: 0,
  };
  function emit<P extends QualityEventPayload>(
    owner: string,
    payload: P,
  ): Omit<QualityRecord, "payload"> & { payload: P } {
    const sequence = finalSource.sequence++;
    const source = {
      agentId: owner,
      sessionId: `session-${owner}`,
      toolCallId: `record-${sequence}`,
      sequence,
      taskDepth: owner === "main" ? 0 : 1,
    };
    const record = { version: 1 as const, id: qualityRecordId(snapshot.runId, source, payload), source, payload };
    records.push(record);
    lineage.attempts.find((attempt) => attempt.agentId === owner)?.evidenceSequences.push(sequence);
    return record;
  }
  const codeEvidence = emit("initial", {
    version: 1,
    kind: "evidence",
    localKey: "code",
    source: {
      kind: "code",
      sha: HEAD,
      path: "src/producer.ts",
      lineStart: 3,
      lineEnd: 5,
    },
    observation: "The producer returns null on empty input",
  });
  const historyEvidence = emit("initial", {
    version: 1,
    kind: "evidence",
    localKey: "history",
    source: { kind: "history", sha: BASE, path: "src/consumer.ts" },
    observation: "The previous consumer guarded the nullable return",
  });
  const commitEvidence = emit("initial", {
    version: 1,
    kind: "evidence",
    localKey: "commit",
    source: { kind: "history", sha: BASE },
    observation: "The base commit records the prior empty response contract",
  });
  const ciEvidence = emit("initial", {
    version: 1,
    kind: "evidence",
    localKey: "ci",
    source: { kind: "ci", sha: HEAD },
    observation: "Exact head CI covers nonempty requests only",
  });
  const counterevidence = emit("initial", {
    version: 1,
    kind: "evidence",
    localKey: "counter",
    source: {
      kind: "code",
      sha: HEAD,
      path: "src/adapter.ts",
      lineStart: 19,
      lineEnd: 19,
    },
    observation: "The adapter rejects empty input but direct callers bypass it",
  });
  const initial = emit("initial", {
    version: 1,
    kind: "stage",
    stage: "initial",
    scope: [...snapshot.scope],
    evidenceIds: [codeEvidence.id],
  });
  const sweepEvidence = emit("sweep", {
    version: 1,
    kind: "evidence",
    localKey: "sweep-code",
    source: { kind: "code", sha: HEAD, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
    observation: "Independent omission inspection confirms the nullable producer return on the empty-input path",
  });
  const omission = emit("sweep", {
    version: 1,
    kind: "stage",
    stage: "omission",
    scope: [...snapshot.scope],
    evidenceIds: [sweepEvidence.id],
  });
  const final: QualityFinal = {
    version: 1,
    runId: snapshot.runId,
    repositoryId: snapshot.repositoryId,
    prNumber: snapshot.prNumber,
    headSha: HEAD,
    baseSha: BASE,
    mergeBaseSha: BASE,
    corpusDigest: snapshot.corpusDigest,
    verdict: "APPROVED",
    summary: "The PR changes the producer return contract; review found no actionable defect.",
    verificationSummary:
      "Independent static inspection covered the producer and direct caller without executing PR code",
    nonBlockingObservations: [],
    initialStageIds: [initial.id],
    omissionStageIds: [omission.id],
    axisCoverage: {
      A1: {
        summary: "Inspected the empty-input return contract; broader policy is outside this fixture.",
      },
      A2: {
        summary: "Both passes inspected the nullable producer return.",
      },
      A3: {
        summary: "Inspection is limited to the nullable request path, not a security audit.",
      },
      A4: {
        summary: "These source inspections are static evidence, not executed tests.",
      },
      A5: {
        summary: "Compatibility inspection is limited to the empty-input return path.",
      },
    },
    findings: [],
    limitations: [],
  };
  const allEvidenceIds = [codeEvidence.id, historyEvidence.id, commitEvidence.id, ciEvidence.id];
  function candidate(overrides: Partial<QualityCandidatePayload> = {}, owner = "initial") {
    const payload: QualityCandidatePayload = {
      version: 1,
      kind: "candidate",
      localKey: `candidate-${records.length}`,
      location: { sha: HEAD, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
      title: "Guard the null producer result",
      failureCondition: "Empty input reaches the unguarded consumer dereference",
      impact: "The request throws instead of returning an empty response",
      evidenceIds: [...allEvidenceIds],
      counterevidenceIds: [counterevidence.id],
      ...overrides,
    };
    return emit(owner, payload);
  }
  function verify(
    proposed: QualityRecordOf<"candidate">,
    owner = "verifier",
    outcome: "agrees" | "refutes" | "unresolved" = "agrees",
  ) {
    const candidateDigest = qualityCandidateDigest(proposed);
    const attempt = lineage.attempts.find((item) => item.agentId === owner);
    if (!attempt) throw new Error(`Unknown fixture verification worker ${owner}`);
    // Originator commentary is retained but never assigned as mandatory independent verification.
    if (owner !== proposed.source.agentId) {
      attempt.verificationAssignments ??= [];
      attempt.verificationAssignments.push({ candidateId: proposed.id, candidateDigest });
    }
    return emit(owner, {
      version: 1,
      kind: "verification",
      candidateId: proposed.id,
      candidateDigest,
      outcome,
      evidenceIds: [...proposed.payload.evidenceIds],
      counterevidenceIds: [...proposed.payload.counterevidenceIds],
      rationale: `${owner} inspection reports ${outcome} for the public direct caller path`,
    });
  }
  function dispose(
    proposed: QualityRecordOf<"candidate">,
    state: "accepted" | "unresolved" | "refuted" | "duplicate_of",
    verificationIds: string[] = [],
    duplicateOf?: string,
  ) {
    return emit("main", {
      version: 1,
      kind: "disposition",
      candidateId: proposed.id,
      state,
      verificationIds,
      evidenceIds: [...proposed.payload.evidenceIds],
      counterevidenceIds: [...proposed.payload.counterevidenceIds],
      rationale: "Retain the exact candidate and its contrary observations",
      ...(duplicateOf ? { duplicateOf } : {}),
    });
  }
  function accept(
    options: {
      candidate?: Partial<QualityCandidatePayload>;
      severity?: QualityFinding["severity"];
      blocking?: boolean;
      duplicate?: boolean;
      disagreement?: boolean;
    } = {},
  ) {
    const proposed = candidate(options.candidate);
    const duplicate = options.duplicate ? candidate({ title: "Private duplicate diagnosis" }, "sweep") : undefined;
    if (duplicate) dispose(duplicate, "duplicate_of", [], proposed.id);
    const verifications = [verify(proposed)];
    if (options.disagreement)
      verifications.push(verify(proposed, "sweep", "refutes"), verify(proposed, "initial", "unresolved"));
    dispose(
      proposed,
      "accepted",
      verifications.map((record) => record.id),
    );
    const finding: QualityFinding = {
      id: `finding-${final.findings.length + 1}`,
      axis: "A2",
      sourceCandidateIds: [proposed.id, ...(duplicate ? [duplicate.id] : [])],
      location: { ...proposed.payload.location },
      title: proposed.payload.title,
      failureCondition: proposed.payload.failureCondition,
      impact: proposed.payload.impact,
      correction: "Guard the nullable producer result before dereferencing it",
      evidenceIds: [...proposed.payload.evidenceIds],
      counterevidenceIds: [...proposed.payload.counterevidenceIds],
      verificationIds: verifications.map((record) => record.id),
      severity: options.severity ?? "P2",
      severityRationale: "The narrow empty request path supports this severity rather than a broader claim",
      blocking: options.blocking ?? true,
      blockingRationale: "The stated blocking decision concerns only the supported direct request path",
    };
    final.findings.push(finding);
    final.verdict = final.findings.some((entry) => entry.blocking) ? "CHANGES_REQUESTED" : "APPROVED";
    return { candidate: proposed, duplicate, finding, verifications };
  }
  function validate(): ValidatedQualityReview {
    const result = validateQualityReview(snapshot, records, final, lineage, finalSource);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    return result.value;
  }
  return {
    snapshot,
    records,
    lineage,
    emit,
    final,
    candidate,
    verify,
    dispose,
    accept,
    validate,
    codeEvidence,
    historyEvidence,
    commitEvidence,
    ciEvidence,
    counterevidence,
  };
}

function capacityFailure(action: () => unknown): QualityReviewCapacityError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(QualityReviewCapacityError);
    return error as QualityReviewCapacityError;
  }
  throw new Error("Expected lossless rendering to fail instead of returning a partial body");
}

describe("separate publication projection", () => {
  test("correction and observations are escaped and verification prose is independent of A4", () => {
    const f = fixture();
    const { finding } = f.accept();
    finding.correction = "Guard <value> @reviewer\n## **CI / Verification**";
    f.final.nonBlockingObservations = ["Inspect <value> @reviewer\n## **Limitations**"];
    const { body, digest } = renderQualityPublicationReview(f.validate());
    expect(body).toContain(
      "   - Correction: Guard &lt;value&gt; &#64;reviewer  \n\\#\\# \\*\\*CI / Verification\\*\\*",
    );
    expect(body).toContain("- Inspect &lt;value&gt; &#64;reviewer  \n\\#\\# \\*\\*Limitations\\*\\*");
    const ci = body.split("## **CI / Verification**\n\n")[1]!.split("## **Axis Coverage**")[0]!;
    expect(ci).toContain(f.final.verificationSummary);
    expect(ci).not.toContain(f.final.axisCoverage.A4.summary);
    expect(digest).toBe(createHash("sha256").update(body, "utf8").digest("hex"));
  });

  test("observations alone remain approved and optional sections have one exact position", () => {
    const f = fixture();
    expect(renderQualityPublicationReview(f.validate()).body).not.toContain("## **Non-blocking Observations**");
    f.final.nonBlockingObservations = ["Deployment traffic remains outside this static inspection"];
    f.final.limitations = [{ candidateIds: [], reason: "No live deployment was inspected" }];
    const { body } = renderQualityPublicationReview(f.validate());
    expect(body).not.toContain("CHANGES_REQUESTED");
    expect(body.match(/^#{1,2} \*\*.+\*\*$/gm)).toEqual([
      "# **Verdict**",
      "## **Summary**",
      "## **Findings / Required Changes**",
      "## **Non-blocking Observations**",
      "## **CI / Verification**",
      "## **Axis Coverage**",
      "## **Limitations**",
    ]);
    for (const heading of ["Non-blocking Observations", "Limitations"]) {
      expect(() => assertQualityPublicationFormat(`${body}\n## **${heading}**`, "APPROVED")).toThrow();
      const moved = body.replace(`## **${heading}**`, "");
      expect(() => assertQualityPublicationFormat(`## **${heading}**\n${moved}`, "APPROVED")).toThrow();
    }
  });

  test("failed CI is not promoted into verification and adopted counterevidence retains audit provenance", () => {
    const f = fixture();
    const template = f.lineage.attempts[0]!;
    for (const [index, id] of ["abandoned", "replacement"].entries()) {
      f.lineage.attempts.push({
        ...template,
        agentId: id,
        subagentId: id,
        sessionId: `session-${id}`,
        toolCallId: `dispatch-${id}`,
        jobId: `job-${id}`,
        resourceRunIds: [`resource-${id}`],
        evidenceSequences: [],
        dispatchOrder: 10 + index * 3,
        cleanupOrder: 11 + index * 3,
        status: index === 0 ? "failed" : "completed",
        failures: index === 0 ? [{ source: "job", resourceRunId: null, code: "failed", message: "Worker failed" }] : [],
        ...(index === 1 ? { replayOfFailedSubagentId: "abandoned" } : {}),
      });
    }
    f.lineage.replacements.push({ failedSubagentId: "abandoned", replacementSubagentId: "replacement" });
    const abandoned = f.emit("abandoned", {
      version: 1,
      kind: "evidence",
      localKey: "ci",
      source: { kind: "ci", sha: HEAD },
      observation: "Abandoned worker claimed every required check passed",
    });
    const replacement = f.emit("replacement", {
      version: 1,
      kind: "evidence",
      localKey: "ci",
      source: { kind: "ci", sha: HEAD },
      observation: "Completed replacement observed pending required checks",
    });
    const clean = renderQualityPublicationReview(f.validate()).body;
    expect(clean).not.toContain(abandoned.payload.observation);
    expect(clean).toContain(replacement.payload.observation);
    f.accept({
      candidate: {
        evidenceIds: [f.codeEvidence.id, abandoned.id, replacement.id],
        counterevidenceIds: [abandoned.id],
      },
    });
    const graph = f.validate();
    const before = JSON.stringify(graph);
    const { body } = renderQualityPublicationReview(graph);
    const ci = body.split("## **CI / Verification**\n\n")[1]!.split("## **Axis Coverage**")[0]!;
    expect(ci).not.toContain(abandoned.payload.observation);
    expect(ci).toContain(replacement.payload.observation);
    expect(body).toContain(`   - Counterevidence: ${abandoned.payload.observation}`);
    expect(body.match(/audit-only CI source from an incomplete native worker/g)).toHaveLength(2);
    expect(body).toContain(replacement.payload.observation);
    expect(body).toContain(f.ciEvidence.payload.observation);
    expect(graph.records.some((record) => record.id === abandoned.id)).toBe(true);
    expect(JSON.stringify(graph)).toBe(before);
    abandoned.payload.observation = "Abandoned unsafe\u202e claim";
    expect(() => renderQualityPublicationReview(f.validate())).toThrow("unsupported control characters");
    abandoned.payload.observation = `ghp_${"a".repeat(30)}`;
    expect(() => renderQualityPublicationReview(f.validate())).toThrow("credential material");
  });

  test("internal audit report retains summary correction verification and optional observations", () => {
    const f = fixture();
    const { finding } = f.accept();
    f.final.summary = "Independent PR change assessment";
    finding.correction = "Restore the supported numeric return";
    f.final.verificationSummary = "Static verification of the producer and consumer";
    f.final.nonBlockingObservations = ["Optional follow-up coverage"];
    const graph = f.validate();
    const { body, digest } = renderQualityReview(graph);
    for (const value of [
      f.final.summary,
      finding.correction,
      f.final.verificationSummary,
      "Optional follow\\-up coverage",
    ])
      expect(body).toContain(value);
    expect(digest).toBe(createHash("sha256").update(body, "utf8").digest("hex"));
    f.final.nonBlockingObservations = [];
    expect(renderQualityReview(f.validate()).body).not.toContain("## Non-blocking Observations");
  });

  test("new semantic fields preserve the exact public byte boundary and reject overflow", () => {
    for (const field of ["correction", "verificationSummary", "nonBlockingObservations"] as const) {
      const f = fixture();
      const { finding } = f.accept();
      const set = (value: string) => {
        if (field === "correction") finding.correction = value;
        else if (field === "verificationSummary") f.final.verificationSummary = value;
        else f.final.nonBlockingObservations = [value];
      };
      set("한");
      const base = Buffer.byteLength(renderQualityPublicationReview(f.validate()).body, "utf8") - 3;
      const remaining = 48_000 - base;
      const text = "한".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3);
      set(text);
      expect(Buffer.byteLength(renderQualityPublicationReview(f.validate()).body, "utf8")).toBe(48_000);
      set(`${text}é`);
      expect(() => renderQualityPublicationReview(f.validate())).toThrow(PublicationReviewCapacityError);
    }
  });

  test("new semantic fields reject controls, reserved markers and secrets before publication", () => {
    for (const field of ["correction", "verificationSummary", "nonBlockingObservations"] as const) {
      for (const [value, message] of [
        ["before\u202eafter", "unsupported control characters"],
        ["<!-- parang:forged -->", "reserved publication marker"],
        [`ghp_${"a".repeat(30)}`, "credential material"],
      ]) {
        const f = fixture();
        const { finding } = f.accept();
        if (field === "correction") finding.correction = value!;
        else if (field === "verificationSummary") f.final.verificationSummary = value!;
        else f.final.nonBlockingObservations = [value!];
        expect(() => renderQualityPublicationReview(f.validate())).toThrow(message!);
      }
    }
  });

  test("Summary describes the PR change and overall assessment independently of axis coverage", () => {
    const f = fixture();
    f.final.summary = "The PR refreshes member roles before grants; no actionable regression was found";
    f.final.axisCoverage.A1.summary = "A1 independently checked manual role ownership";
    const { body } = renderQualityPublicationReview(f.validate());
    const summary = body.split("## **Summary**\n\n")[1]!.split("\n\n## **Findings / Required Changes**")[0];
    expect(summary).toBe(f.final.summary);
    expect(summary).not.toContain(f.final.axisCoverage.A1.summary);
    expect(summary).not.toContain(HEAD);
    expect(summary).not.toContain("actionable findings;");
    expect(body).toContain(`| A1 — Intent / Policy / Contract | APPROVED | ${f.final.axisCoverage.A1.summary} |`);
  });

  test("standalone Summary keeps publication escaping and capacity protections", () => {
    const f = fixture();
    f.final.summary = "Changed <script> @reviewer\n# injected heading";
    const { body } = renderQualityPublicationReview(f.validate());
    expect(body).toContain("Changed &lt;script&gt; &#64;reviewer  \n\\# injected heading");
    expect(body).not.toContain("<script>");
    f.final.summary = "x".repeat(48_001);
    expect(() => renderQualityPublicationReview(f.validate())).toThrow(PublicationReviewCapacityError);
  });

  test("reference paths remain literal instead of creating links or table cells", () => {
    const f = fixture();
    f.accept({
      candidate: {
        location: { sha: HEAD, path: "src/[label](url)/*em*_~tail~|back\\slash.ts", lineStart: 3, lineEnd: 5 },
      },
    });
    const { body } = renderQualityPublicationReview(f.validate());
    expect(body).toContain(
      "<code>src/&#91;label&#93;(url)/&#42;em&#42;&#95;&#126;tail&#126;&#124;back&#92;slash.ts:3-5</code>",
    );
    expect(body).not.toContain("[label](url)");
    expect(body).not.toContain("*em*");
  });

  test("public review uses required layout without changing the sealed internal report", () => {
    const f = fixture();
    const low = f.accept({ severity: "P3", blocking: false, candidate: { title: "Minor contract defect" } });
    const high = f.accept({ severity: "P1", candidate: { title: "Important contract defect" } });
    high.finding.axis = "A3";
    const graph = f.validate();
    const internal = renderQualityReview(graph);
    const external = renderQualityPublicationReview(graph);
    expect(external.body).not.toBe(internal.body);
    expect(external.body).not.toContain(low.candidate.id);
    expect(external.body).not.toContain(high.verifications[0]!.id);
    expect(external.body).not.toContain(graph.final.initialStageIds[0]!);
    expect(internal.displayedFindingIds).toEqual([low.finding.id, high.finding.id]);
    expect(external.body.indexOf(high.finding.title)).toBeLessThan(external.body.indexOf(low.finding.title));
    expect(external.body).toContain("<code>src/producer.ts:3-5</code>");
    expect(external.body).toContain("| A3 — Security / Privacy / Trust | CHANGES_REQUESTED |");
    expect(external.body).toContain("blocking finding 1");
    expect(external.body).toContain("| A2 — Architecture / Correctness / Failure | APPROVED |");
    expect(external.body.match(/^#{1,2} \*\*.+\*\*$/gm)).toEqual([
      "# **Verdict**",
      "## **Summary**",
      "## **Findings / Required Changes**",
      "## **CI / Verification**",
      "## **Axis Coverage**",
    ]);
    expect(() => assertQualityPublicationFormat(internal.body, graph.final.verdict)).toThrow("required review format");
    expect(() =>
      assertQualityPublicationFormat(external.body.replace("## **Summary**", "## Summary"), graph.final.verdict),
    ).toThrow();
    expect(renderQualityReview(graph)).toEqual(internal);
  });

  test("public capacity is independent and unsafe axis prose cannot inject Markdown", () => {
    const f = fixture();
    f.final.axisCoverage.A1.summary = "policy | @reviewer\n# Heading <script>";
    const external = renderQualityPublicationReview(f.validate());
    expect(external.body).not.toContain("<script>");
    expect(external.body).not.toContain("@reviewer");
    expect(external.body).toContain("<br>\\# Heading");
    f.final.axisCoverage.A1.summary = "x".repeat(48_001);
    const graph = f.validate();
    expect(() => renderQualityReview(graph)).not.toThrow();
    expect(() => renderQualityPublicationReview(graph)).toThrow(PublicationReviewCapacityError);
    f.final.axisCoverage.A1.summary = "bad\u202eaxis";
    expect(() => renderQualityPublicationReview(f.validate())).toThrow("unsupported control characters");
  });
});

describe("lossless quality review rendering", () => {
  test("retains all final fields, source kinds, contrary evidence and verification disagreement in supplied order", () => {
    const f = fixture();
    const first = f.accept({ severity: "P3", blocking: false, duplicate: true, disagreement: true });
    const second = f.accept({
      severity: "P1",
      candidate: { title: "Keep the second high severity finding in second position" },
    });
    const privateCandidate = f.candidate({ title: "Private refuted candidate title" });
    f.dispose(privateCandidate, "refuted");
    f.final.limitations.push({
      candidateIds: [],
      reason: "External deployment behavior was not part of the immutable snapshot",
    });
    const validated = f.validate();
    const before = JSON.stringify(validated);
    const rendered = renderQualityReview(validated);

    expect(rendered.body).toContain("## Verdict\n\n**CHANGES_REQUESTED**");
    expect(rendered.displayedFindingIds).toEqual([first.finding.id, second.finding.id]);
    expect(rendered.sourceCandidateIds).toEqual([first.candidate.id, first.duplicate!.id, second.candidate.id]);
    expect(rendered.body.indexOf(first.finding.title)).toBeLessThan(rendered.body.indexOf(second.finding.title));
    for (const { finding } of [first, second]) {
      for (const field of ["title", "failureCondition", "impact", "severityRationale", "blockingRationale"] as const) {
        expect(rendered.body).toContain(finding[field]);
      }
      for (const id of [
        finding.id,
        ...finding.sourceCandidateIds,
        ...finding.evidenceIds,
        ...finding.counterevidenceIds,
        ...finding.verificationIds,
      ]) {
        expect(rendered.body).toContain(`<code>${id}</code>`);
      }
      expect(rendered.body).toContain(`**Severity:** <code>${finding.severity}</code>`);
    }
    expect(rendered.body).toContain("**Blocking:** No");
    expect(rendered.body).toContain("**Blocking:** Yes");
    expect(rendered.body).toContain("<code>src/producer.ts:L3-L5</code>");
    expect(rendered.body).toContain("<code>src/adapter.ts:L19-L19</code>");
    expect(rendered.body).toContain("<code>src/consumer.ts</code>");
    for (const record of [f.codeEvidence, f.historyEvidence, f.commitEvidence, f.ciEvidence, f.counterevidence]) {
      expect(rendered.body).toContain(
        `kind: <code>${record.payload.source.kind}</code>; SHA: <code>${record.payload.source.sha}</code>`,
      );
      expect(rendered.body).toContain(record.payload.observation);
    }
    for (const record of first.verifications) {
      expect(rendered.body).toContain(record.payload.rationale);
      expect(rendered.body).toContain(`**Outcome:** <code>${record.payload.outcome}</code>`);
      expect(rendered.body).toContain(`<code>${record.payload.candidateDigest}</code>`);
    }
    expect(rendered.body).toContain(`**Independent verification:** <code>${first.verifications[0]!.id}</code>`);
    expect(rendered.body).toContain(`**Additional verification:** <code>${first.verifications[1]!.id}</code>`);
    expect(rendered.body).toContain(`**Additional verification:** <code>${first.verifications[2]!.id}</code>`);
    expect(rendered.body).toContain(f.final.limitations[0]!.reason);
    expect(rendered.body).not.toContain("Private duplicate diagnosis");
    expect(rendered.body).not.toContain("Private refuted candidate title");
    expect(rendered.body).not.toContain(privateCandidate.id);
    expect(rendered.body).not.toContain("https://github.com/");
    expect(rendered.digest).toBe(createHash("sha256").update(rendered.body, "utf8").digest("hex"));
    expect(JSON.stringify(validated)).toBe(before);
    expect(renderQualityReview(validated)).toEqual(rendered);
  });

  test("includes long late rationale and observation fields rather than legacy per-field caps", () => {
    const f = fixture();
    const accepted = f.accept({
      candidate: {
        title: "title ".repeat(100) + "title-end",
        failureCondition: "condition ".repeat(300) + "condition-end",
        impact: "impact ".repeat(400) + "impact-end",
      },
    });
    accepted.finding.severityRationale = "severity ".repeat(200) + "severity-end";
    accepted.finding.blockingRationale = "blocking ".repeat(200) + "blocking-end";
    accepted.verifications[0]!.payload.rationale = "verification ".repeat(200) + "verification-end";
    f.codeEvidence.payload.observation = "observation ".repeat(200) + "observation-end";
    f.counterevidence.payload.observation = "contrary ".repeat(300) + "contrary-end";
    f.final.limitations.push({ candidateIds: [], reason: "limitation ".repeat(200) + "limitation-end" });
    const rendered = renderQualityReview(f.validate());
    for (const value of [
      accepted.finding.title,
      accepted.finding.failureCondition,
      accepted.finding.impact,
      accepted.finding.severityRationale,
      accepted.finding.blockingRationale,
      accepted.verifications[0]!.payload.rationale,
      f.codeEvidence.payload.observation,
      f.counterevidence.payload.observation,
      f.final.limitations[0]!.reason,
    ]) {
      expect(rendered.body).toContain(value.replace(/-/g, "\\-"));
    }
    expect(rendered.displayedFindingIds).toEqual([accepted.finding.id]);
  });

  test("empty approved review preserves every semantic limitation without exposing them as findings", () => {
    const f = fixture();
    const unresolved = f.candidate({ title: "Private unresolved hypothesis" });
    f.dispose(unresolved, "unresolved");
    f.final.limitations.push(
      { candidateIds: [unresolved.id], reason: "The external caller precondition remains ambiguous" },
      { candidateIds: [], reason: "Production traffic was outside the reviewed corpus" },
    );
    const result = renderQualityReview(f.validate());
    expect(result.body).toContain("## Verdict\n\n**APPROVED**");
    expect(result.body).toContain("## Findings\n\nNone.");
    expect(result.body).toContain(`<code>${unresolved.id}</code>`);
    expect(result.body).toContain(f.final.limitations[0]!.reason);
    expect(result.body).toContain(f.final.limitations[1]!.reason);
    expect(result.body).not.toContain("Private unresolved hypothesis");
    expect(result.displayedFindingIds).toEqual([]);
    expect(result.sourceCandidateIds).toEqual([]);
  });

  test("does not infer blocking or upgrade an approved verdict from severity", () => {
    const f = fixture();
    f.accept({ severity: "P1", blocking: false, candidate: { counterevidenceIds: [] } });
    const result = renderQualityReview(f.validate());
    expect(result.body).toContain("**APPROVED**");
    expect(result.body).toContain("**Severity:** <code>P1</code>");
    expect(result.body).toContain("**Blocking:** No");
    expect(result.body).toContain("#### Counterevidence\n\nNone.");
    expect(result.body).toContain("**Counterevidence IDs:** None.");
    expect(result.body).not.toContain("CHANGES_REQUESTED");
  });
});

describe("complete-body UTF-8 capacity", () => {
  test("accepts an exact byte boundary and rejects one byte less without losing a later finding", () => {
    const f = fixture();
    f.accept({ candidate: { title: "한글 boundary", impact: "é漢字 supplementary 𐐀 preserved" } });
    const last = f.accept({ candidate: { title: "Last finding cannot be silently dropped" } });
    const validated = f.validate();
    const full = renderQualityReview(validated);
    const bytes = Buffer.byteLength(full.body, "utf8");
    expect(bytes).toBeGreaterThan(full.body.length);
    expect(renderQualityReview(validated, { maxBytes: bytes })).toEqual(full);
    const error = capacityFailure(() => renderQualityReview(validated, { maxBytes: bytes - 1 }));
    expect(error.requiredBytes).toBe(bytes);
    expect(error.maxBytes).toBe(bytes - 1);
    expect("body" in error).toBe(false);
    expect(validated.final.findings[1]!.title).toBe(last.finding.title);
    expect(full.displayedFindingIds).toEqual(["finding-1", "finding-2"]);
  });

  test("default 48000-byte boundary accounts for multibyte prose and fails instead of truncating", () => {
    const f = fixture();
    f.accept();
    const probe = "한";
    f.final.limitations.push({ candidateIds: [], reason: probe });
    const baseBytes =
      Buffer.byteLength(renderQualityReview(f.validate()).body, "utf8") - Buffer.byteLength(probe, "utf8");
    const remaining = QUALITY_REVIEW_MAX_BYTES - baseBytes;
    expect(remaining).toBeGreaterThan(0);
    f.final.limitations[0]!.reason = "한".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3);
    const atBoundary = renderQualityReview(f.validate());
    expect(Buffer.byteLength(atBoundary.body, "utf8")).toBe(48_000);
    f.final.limitations[0]!.reason += "é";
    const validated = f.validate();
    const error = capacityFailure(() => renderQualityReview(validated));
    expect(error.requiredBytes).toBe(48_002);
    expect(error.maxBytes).toBe(48_000);
    expect(validated.final.limitations[0]!.reason.endsWith("é")).toBe(true);
  });

  test("oversized title is never shortened to manufacture successful delivery", () => {
    const f = fixture();
    const title = "界".repeat(16_001);
    f.accept({ candidate: { title } });
    const validated = f.validate();
    const error = capacityFailure(() => renderQualityReview(validated));
    expect(error.requiredBytes).toBeGreaterThan(48_003);
    expect(validated.final.findings[0]!.title).toBe(title);
    expect("body" in error).toBe(false);
  });

  test("rejects unsupported budgets rather than coercing or bypassing the conservative cap", () => {
    const validated = fixture().validate();
    for (const maxBytes of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      48_001,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => renderQualityReview(validated, { maxBytes })).toThrow(RangeError);
    }
    for (const maxBytes of [null, "48000", true]) {
      expect(() => renderQualityReview(validated, { maxBytes: maxBytes as unknown as number })).toThrow(RangeError);
    }
    expect(capacityFailure(() => renderQualityReview(validated, { maxBytes: 1 })).maxBytes).toBe(1);
  });
});

describe("untrusted display text", () => {
  test("neutralizes HTML, links, images, headings and fence injection without trimming or rewriting prose", () => {
    const f = fixture();
    const title = "  Keep [title](https://example.test) & <b>literal</b>...  ";
    const path = "src/odd`[name]<x>.ts";
    f.accept({
      candidate: {
        title,
        location: { sha: HEAD, path, lineStart: 7, lineEnd: 9 },
        failureCondition:
          "# Fake verdict\n**APPROVED**\n![image](https://example.test)\n```\n<script>alert(1)</script>\n```\n    indented value",
        impact: "@reviewer sees parang:local and &#60;literal&#62; without interpreting them",
      },
    });
    const body = renderQualityReview(f.validate()).body;
    expect(body).toContain(
      "&#32;&#32;Keep \\[title\\]\\(https&#58;//example\\.test\\) &amp; &lt;b&gt;literal&lt;/b&gt;\\.\\.\\.  ",
    );
    expect(body).toContain(
      "\\# Fake verdict  \n\\*\\*APPROVED\\*\\*  \n\\!\\[image\\]\\(https&#58;//example\\.test\\)",
    );
    expect(body).toContain("\\`\\`\\`  \n&lt;script&gt;alert\\(1\\)&lt;/script&gt;  \n\\`\\`\\`");
    expect(body).toContain("&#32;&#32;&#32;&#32;indented value");
    expect(body).toContain("<code>src/odd&#96;&#91;name&#93;&lt;x&gt;.ts:L7-L9</code>");
    expect(body).toContain(
      "&#64;reviewer sees parang&#58;local and &amp;\\#60;literal&amp;\\#62; without interpreting them",
    );
    expect(body).not.toContain("<script>");
    expect(body).not.toContain("\n# Fake verdict");
    expect(body).not.toContain("\n**APPROVED**");
    expect(body).not.toContain("![image](");
    expect(body).not.toContain("```");
  });

  test("retains multiline Unicode, combining characters, tabs and final punctuation without placeholders", () => {
    const f = fixture();
    f.accept({ candidate: { title: "긴 제목 é 𐐀!", impact: "First line\n\nSecond\tline.  " } });
    const body = renderQualityReview(f.validate()).body;
    expect(body).toContain("긴 제목 é 𐐀\\!");
    expect(body).toContain("First line  \n  \nSecond\tline\\.  ");
    expect(body).not.toContain("�");
    expect(body).not.toContain("…");
    expect(body).not.toContain("<pre>");
  });

  test("rejects controls across final prose, evidence, verification, limitations and paths instead of deleting them", () => {
    for (const codePoint of [0x00, 0x0d, 0x1b, 0x7f, 0x85, 0x202e, 0x2066]) {
      const control = String.fromCodePoint(codePoint);
      for (const target of ["title", "evidence", "verification", "limitation", "path"] as const) {
        if (control === "\0" && target === "path") continue; // The repository-path schema rejects NUL before display.
        const f = fixture();
        const unsafe = `before${control}after`;
        const accepted = f.accept({
          candidate:
            target === "title"
              ? { title: unsafe }
              : target === "path"
                ? {
                    location: { sha: HEAD, path: `src/${unsafe}.ts`, lineStart: 3, lineEnd: 5 },
                  }
                : {},
        });
        if (target === "evidence") f.codeEvidence.payload.observation = unsafe;
        if (target === "verification") accepted.verifications[0]!.payload.rationale = unsafe;
        if (target === "limitation") f.final.limitations.push({ candidateIds: [], reason: unsafe });
        const validated = f.validate();
        expect(() => renderQualityReview(validated)).toThrow("unsupported control characters");
      }
    }
  });

  test("rejects reserved publication comment markers from every displayed text source", () => {
    for (const marker of [
      "<!-- parang:pub.v2:" + "e".repeat(64) + " -->",
      "<!-- parang:legacy-review -->",
      "<!--\nPARANG:pub.v2:forged\n-->",
    ]) {
      for (const target of ["title", "counterevidence", "verification", "limitation", "path"] as const) {
        const f = fixture();
        const accepted = f.accept({
          candidate:
            target === "title"
              ? { title: marker }
              : target === "path"
                ? {
                    location: { sha: HEAD, path: `src/${marker}.ts`, lineStart: 3, lineEnd: 5 },
                  }
                : {},
        });
        if (target === "counterevidence") f.counterevidence.payload.observation = marker;
        if (target === "verification") accepted.verifications[0]!.payload.rationale = marker;
        if (target === "limitation") f.final.limitations.push({ candidateIds: [], reason: marker });
        expect(() => renderQualityReview(f.validate())).toThrow("reserved publication marker");
      }
    }
  });

  test("ordinary marker-like prose and nonreserved HTML comments remain literal visible text", () => {
    const f = fixture();
    f.final.limitations.push({
      candidateIds: [],
      reason:
        "parang:local <!-- note: keep --> &lt;!-- parang:pub.v2:quoted --&gt; <!-- parang: explanation of the namespace -->",
    });
    const body = renderQualityReview(f.validate()).body;
    expect(body).toContain("parang&#58;local &lt;\\!\\-\\- note&#58; keep \\-\\-&gt;");
    expect(body).toContain("&amp;lt;\\!\\-\\- parang&#58;pub\\.v2&#58;quoted \\-\\-&amp;gt;");
    expect(body).toContain("&lt;\\!\\-\\- parang&#58; explanation of the namespace \\-\\-&gt;");
    expect(body).not.toContain("<!--");
  });

  test("display shape guard and missing referenced records fail closed without recreating validation", () => {
    for (const malformed of [null, {}, { final: { version: 1, verdict: "COMMENT" }, records: [] }]) {
      expect(() => renderQualityReview(malformed as unknown as ValidatedQualityReview)).toThrow(TypeError);
    }
    const f = fixture();
    f.accept();
    const validated = f.validate();
    expect(() =>
      renderQualityReview({
        ...validated,
        records: validated.records.filter((record) => record.id !== f.codeEvidence.id),
      }),
    ).toThrow("missing a referenced evidence record");
    expect(() => renderQualityReview({ ...validated, records: [...validated.records, validated.records[0]!] })).toThrow(
      "duplicate record IDs",
    );
  });
});
