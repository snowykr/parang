import { expect, test } from "bun:test";
import { canonicalJsonSha256, type JsonValue } from "../src/contracts/canonical.js";
import {
  evaluateQualityComparison,
  QUALITY_COMPARISON_CASE_IDS,
  QUALITY_COMPARISON_DEADLINE_MS,
  qualityComparisonEvaluationReceiptDigest,
  qualityComparisonManifestDigest,
  qualityComparisonProtocolDigest,
  qualityComparisonVerdictSchema,
  type QualityComparisonAssessment,
  type QualityComparisonDiagnostic,
  type QualityComparisonInput,
  type QualityComparisonIssue,
  type QualityComparisonOutput,
  type QualityComparisonUsage,
  type QualityComparisonVariant,
} from "../src/review/quality-comparison.js";

const hash = (value: string) => canonicalJsonSha256(value);
const usage = (): QualityComparisonUsage => ({
  inputTokens: 100,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0.125,
  durationMs: 1_000,
});

function fixture(): QualityComparisonInput {
  const manifest = Array.from({ length: 5 }, (_, index) => ({
    id: `pr-${index + 1}`,
    repo: "example/project",
    pr: index + 1,
    head: `${index + 1}`.repeat(40),
    base: "0".repeat(40),
    snapshotDigest: hash(`snapshot-${index}`),
    corpusDigest: hash(`corpus-${index}`),
    rootManifestDigest: hash(`roots-${index}`),
    objectManifestDigest: hash(`objects-${index}`),
  }));
  const protocol: QualityComparisonInput["protocol"] = {
    manifestDigest: qualityComparisonManifestDigest(manifest),
    selectionSequence: 1,
    modelPolicyDigest: hash("provider-model-reasoning-fallback-policy"),
    modelRequestDigest: hash("model-request-settings"),
    profileDigest: hash("preset-profile"),
    runtimeDigest: hash("shared-runtime"),
    deadlineMs: QUALITY_COMPARISON_DEADLINE_MS,
    promptDigests: { baseline: hash("baseline-no-post"), improved: hash("improved-no-post") },
    runBindings: manifest.flatMap((pr) =>
      (["baseline", "improved"] as const).flatMap((variant) =>
        ([1, 2] as const).map((repeat) => ({
          runId: `${pr.id}-${variant}-${repeat}`,
          prId: pr.id,
          variant,
          repeat,
          reviewerAgentIds: [`reviewer-${pr.id}-${variant}-${repeat}`],
          evaluatorAgentIds: ["independent-evaluator"],
        })),
      ),
    ),
    omissionBindings: manifest.map((pr) => ({
      prId: pr.id,
      evaluatorAgentId: "independent-evaluator",
      scopeDigest: hash(`${pr.id}-admitted-never-proposed-scope`),
    })),
  };
  const protocolDigest = qualityComparisonProtocolDigest(protocol);
  const outputs = protocol.runBindings.map((binding, index): QualityComparisonOutput => {
    const pr = manifest.find((entry) => entry.id === binding.prId)!;
    return {
      runId: binding.runId,
      prId: binding.prId,
      variant: binding.variant,
      repeat: binding.repeat,
      protocolDigest,
      startedSequence: index + 2,
      complete: true,
      fullDisplayVerified: true,
      githubWriteCount: 0,
      manualChanges: false,
      snapshotDigest: pr.snapshotDigest,
      corpusDigest: pr.corpusDigest,
      rootManifestDigest: pr.rootManifestDigest,
      objectManifestDigest: pr.objectManifestDigest,
      modelPolicyDigest: protocol.modelPolicyDigest,
      modelRequestDigest: protocol.modelRequestDigest,
      profileDigest: protocol.profileDigest,
      runtimeDigest: protocol.runtimeDigest,
      promptDigest: protocol.promptDigests[binding.variant],
      deadlineMs: protocol.deadlineMs,
      deliveryFindingIds: [],
      intendedFindingIds: [],
      artifactDigest: hash(`${binding.runId}-full-artifact`),
      usage: usage(),
    };
  });
  const input: QualityComparisonInput = {
    version: 1,
    manifest,
    protocol,
    outputs,
    assessments: [],
    diagnostics: [],
    evaluationCoverage: {
      runs: outputs.map((output) => ({
        coverageId: `coverage-${output.runId}`,
        sealId: `seal-${output.runId}`,
        scope: "final_output",
        protocolDigest,
        prId: output.prId,
        runId: output.runId,
        artifactDigest: output.artifactDigest,
        snapshotDigest: output.snapshotDigest,
        corpusDigest: output.corpusDigest,
        evaluatorAgentId: "independent-evaluator",
        status: "completed",
        evidenceArtifact: {
          recordId: `evaluation-evidence-${output.runId}`,
          artifactDigest: hash(`${output.runId}-evaluation-work`),
        },
      })),
      omissions: manifest.map((pr) => ({
        coverageId: `coverage-omission-${pr.id}`,
        sealId: `seal-omission-${pr.id}`,
        scope: "never_proposed",
        protocolDigest,
        prId: pr.id,
        snapshotDigest: pr.snapshotDigest,
        corpusDigest: pr.corpusDigest,
        scopeDigest: protocol.omissionBindings.find((binding) => binding.prId === pr.id)!.scopeDigest,
        evaluatorAgentId: "independent-evaluator",
        status: "completed",
        runArtifacts: outputs
          .filter((output) => output.prId === pr.id)
          .map((output) => ({ runId: output.runId, artifactDigest: output.artifactDigest })),
        evidenceArtifact: {
          recordId: `omission-evidence-${pr.id}`,
          artifactDigest: hash(`${pr.id}-never-proposed-evaluation-work`),
        },
      })),
      hostSeals: [],
    },
    evaluatorUsage: [
      {
        evaluationId: "evaluation-1",
        evaluatorAgentId: "independent-evaluator",
        githubWriteCount: 0,
        manualChanges: false,
        usage: usage(),
      },
    ],
  };
  sealCoverage(input);
  return input;
}

// Synthetic trusted-host fixture, not an API that authenticates arbitrary evaluator output.
function sealCoverage(input: QualityComparisonInput): void {
  input.evaluationCoverage.hostSeals = [...input.evaluationCoverage.runs, ...input.evaluationCoverage.omissions].map(
    (receipt) => ({ sealId: receipt.sealId, receiptDigest: qualityComparisonEvaluationReceiptDigest(receipt) }),
  );
}

function run(
  input: QualityComparisonInput,
  variant: QualityComparisonVariant,
  repeat: 1 | 2,
  prId = "pr-1",
): QualityComparisonOutput {
  return input.outputs.find(
    (output) => output.prId === prId && output.variant === variant && output.repeat === repeat,
  )!;
}

function assessment(
  output: QualityComparisonOutput,
  bugId: string,
  findingId: string,
  disposition: QualityComparisonAssessment["disposition"],
): QualityComparisonAssessment {
  return {
    runId: output.runId,
    artifactDigest: output.artifactDigest,
    findingId,
    bugId,
    disposition,
    material: false,
    evidence:
      disposition === "refuted"
        ? []
        : [`frozen:${output.prId}/src/check.ts:40-52 — observed failure condition for ${bugId}`],
    counterevidence:
      disposition === "supported"
        ? []
        : [`frozen:${output.prId}/src/caller.ts:70-90 — checked contrary case for ${bugId}`],
    evaluatorAgentId: "independent-evaluator",
  };
}

function addFinding(
  input: QualityComparisonInput,
  output: QualityComparisonOutput,
  bugId: string,
  disposition: QualityComparisonAssessment["disposition"] = "supported",
  suffix = "",
): QualityComparisonAssessment {
  const findingId = `${output.runId}-${bugId}${suffix}`;
  output.intendedFindingIds.push(findingId);
  output.deliveryFindingIds.push(findingId);
  const record = assessment(output, bugId, findingId, disposition);
  input.assessments.push(record);
  return record;
}

function addDiagnostic(
  input: QualityComparisonInput,
  output: QualityComparisonOutput,
  bugId: string,
  disposition: QualityComparisonDiagnostic["disposition"],
  source: QualityComparisonDiagnostic["source"] = "internal_candidate",
): QualityComparisonDiagnostic {
  const { findingId: _findingId, ...record } = assessment(
    output,
    bugId,
    `diagnostic-${input.diagnostics.length}`,
    disposition,
  );
  const diagnostic: QualityComparisonDiagnostic = {
    ...record,
    diagnosticId: `diagnostic-${input.diagnostics.length}`,
    sourceId: `source-${input.diagnostics.length}`,
    source,
    stage: source === "evaluator_only" ? "never_proposed" : "verification",
  };
  input.diagnostics.push(diagnostic);
  return diagnostic;
}

function passingFixture(): QualityComparisonInput {
  const input = fixture();
  for (const repeat of [1, 2] as const) {
    addFinding(input, run(input, "baseline", repeat), "retained");
    addFinding(input, run(input, "improved", repeat), "retained");
    addFinding(input, run(input, "improved", repeat), "new");
  }
  return input;
}

function removeBug(input: QualityComparisonInput, output: QualityComparisonOutput, bugId: string): void {
  const removed = new Set(
    input.assessments
      .filter((record) => record.runId === output.runId && record.bugId === bugId)
      .map((record) => record.findingId),
  );
  output.intendedFindingIds = output.intendedFindingIds.filter((findingId) => !removed.has(findingId));
  output.deliveryFindingIds = output.deliveryFindingIds.filter((findingId) => !removed.has(findingId));
  input.assessments = input.assessments.filter(
    (record) => record.runId !== output.runId || !removed.has(record.findingId),
  );
}

function reseal(input: QualityComparisonInput): void {
  input.protocol.manifestDigest = qualityComparisonManifestDigest(input.manifest);
  const digest = qualityComparisonProtocolDigest(input.protocol);
  for (const output of input.outputs) output.protocolDigest = digest;
}

function expectIssue(
  input: unknown,
  code: QualityComparisonIssue["code"],
  status: "fail" | "inconclusive" = "inconclusive",
) {
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe(status);
  expect(verdict.reasons.map((reason) => reason.code)).toContain(code);
  return verdict;
}

function freeze(value: unknown): void {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
}

test("actual pass requires final-delivery increment, retention, no FP increase and both complete repeats", () => {
  const input = passingFixture();
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.reasons).toEqual([]);
  expect(verdict.totals).toMatchObject({
    requiredPRs: 5,
    observedPRs: 5,
    requiredRuns: 20,
    observedRuns: 20,
    completeRuns: 20,
    deliveryValidRuns: 20,
    gainedBugs: 1,
    lostBugs: 0,
  });
  expect(verdict.perPR[0]).toMatchObject({
    prId: "pr-1",
    gainedBugIds: ["new"],
    lostBugIds: [],
    baseline: { supportedBugIds: ["retained"], counts: { supported: 1, supportedOccurrences: 2, falsePositive: 0 } },
    improved: {
      supportedBugIds: ["new", "retained"],
      counts: { supported: 2, supportedOccurrences: 4, falsePositive: 0 },
    },
  });
  expect(verdict.perPR[0]!.frequencies).toEqual([
    {
      bugId: "new",
      baseline: 0,
      improved: 2,
      baselineFalsePositive: 0,
      improvedFalsePositive: 0,
      baselineUnresolved: 0,
      improvedUnresolved: 0,
    },
    {
      bugId: "retained",
      baseline: 2,
      improved: 2,
      baselineFalsePositive: 0,
      improvedFalsePositive: 0,
      baselineUnresolved: 0,
      improvedUnresolved: 0,
    },
  ]);
  expect(verdict.caseIds).toEqual([...QUALITY_COMPARISON_CASE_IDS]);
  expect(verdict.caveats.join(" ")).toContain("not objective gold");
  expect(verdict.caveats.join(" ")).toContain("does not promise general accuracy");
  expect(verdict.totals).toMatchObject({ evaluationCompleteRuns: 20, omissionCompletePRs: 5 });
  expect(
    verdict.perPR.every((pr) => pr.omissionEvaluationComplete && pr.runs.every((output) => output.evaluationComplete)),
  ).toBe(true);
});

test("one missing clean-run evaluation receipt blocks pass and retains all twenty outcomes", () => {
  const input = passingFixture();
  const clean = run(input, "baseline", 1, "pr-2");
  expect(clean.deliveryFindingIds).toEqual([]);
  input.evaluationCoverage.runs = input.evaluationCoverage.runs.filter((receipt) => receipt.runId !== clean.runId);
  sealCoverage(input);
  const verdict = expectIssue(input, "MISSING_EVALUATION_COVERAGE");
  expect(verdict.totals).toMatchObject({
    requiredRuns: 20,
    observedRuns: 20,
    completeRuns: 20,
    evaluationCompleteRuns: 19,
  });
  expect(verdict.perPR[1]!.runs.find((output) => output.runId === clean.runId)).toMatchObject({
    evaluationComplete: false,
    assessmentComplete: false,
    deliveredFindingCount: 0,
  });
});

test("assessing only the four interesting runs cannot pass with sixteen unevaluated clean outputs", () => {
  const input = passingFixture();
  input.evaluationCoverage.runs = input.evaluationCoverage.runs.filter((receipt) => receipt.prId === "pr-1");
  sealCoverage(input);
  const verdict = expectIssue(input, "MISSING_EVALUATION_COVERAGE");
  expect(verdict.totals).toMatchObject({ requiredRuns: 20, observedRuns: 20, evaluationCompleteRuns: 4 });
  expect(verdict.reasons.filter((reason) => reason.code === "MISSING_EVALUATION_COVERAGE")).toHaveLength(16);
});

test("completed independent zero-finding evaluations are valid coverage without invented findings", () => {
  const verdict = evaluateQualityComparison(fixture());
  expect(verdict.status).toBe("fail");
  expect(verdict.reasons.map((reason) => reason.code)).toEqual(["NO_SUPPORTED_GAIN"]);
  expect(verdict.totals).toMatchObject({ evaluationCompleteRuns: 20, omissionCompletePRs: 5 });
  expect(verdict.totals.baseline.deliveredFindings + verdict.totals.improved.deliveredFindings).toBe(0);
});

test("missing or incomplete clean-PR never-proposed scope prevents a quality pass", () => {
  const missing = passingFixture();
  missing.evaluationCoverage.omissions.pop();
  sealCoverage(missing);
  expectIssue(missing, "MISSING_EVALUATION_COVERAGE");
  const incomplete = passingFixture();
  incomplete.evaluationCoverage.omissions[4]!.status = "incomplete";
  incomplete.evaluationCoverage.omissions[4]!.incompleteReason = "Consumer and never-proposed analysis unfinished";
  sealCoverage(incomplete);
  const verdict = expectIssue(incomplete, "INCOMPLETE_EVALUATION_COVERAGE");
  expect(verdict.totals).toMatchObject({
    requiredRuns: 20,
    observedRuns: 20,
    evaluationCompleteRuns: 20,
    omissionCompletePRs: 4,
  });
  expect(verdict.perPR[4]!.omissionEvaluationComplete).toBe(false);
});

test("incomplete run evaluation is not rescued by a completed reviewer output", () => {
  const input = passingFixture();
  input.evaluationCoverage.runs[5]!.status = "incomplete";
  sealCoverage(input);
  expectIssue(input, "INCOMPLETE_EVALUATION_COVERAGE");
  input.evaluationCoverage.runs[5]!.status = "completed";
  input.evaluationCoverage.runs[5]!.incompleteReason = "Required analysis was omitted";
  sealCoverage(input);
  expectIssue(input, "INCOMPLETE_EVALUATION_COVERAGE");
});

test.each([
  "artifactDigest",
  "snapshotDigest",
  "corpusDigest",
  "protocolDigest",
] as const)("sealed evaluation coverage still must match exact %s", (field) => {
  const input = passingFixture();
  input.evaluationCoverage.runs[4]![field] = hash("different-binding");
  sealCoverage(input);
  expectIssue(input, "EVALUATION_COVERAGE_MISMATCH");
});

test("evaluation receipt cannot cover a different admitted PR or evaluator", () => {
  const wrongPR = passingFixture();
  wrongPR.evaluationCoverage.runs[4]!.prId = "pr-3";
  sealCoverage(wrongPR);
  expectIssue(wrongPR, "EVALUATION_COVERAGE_MISMATCH");
  const wrongEvaluator = passingFixture();
  wrongEvaluator.evaluationCoverage.runs[4]!.evaluatorAgentId = "unregistered-evaluator";
  sealCoverage(wrongEvaluator);
  expectIssue(wrongEvaluator, "EVALUATOR_NOT_BOUND");
  const self = passingFixture();
  self.evaluationCoverage.omissions[1]!.evaluatorAgentId = self.protocol.runBindings[4]!.reviewerAgentIds[0]!;
  sealCoverage(self);
  expectIssue(self, "EVALUATOR_NOT_INDEPENDENT");
});

test("reused coverage IDs, duplicated run coverage and reused seals cannot satisfy completion", () => {
  const reused = passingFixture();
  reused.evaluationCoverage.runs[4]!.coverageId = reused.evaluationCoverage.runs[0]!.coverageId;
  sealCoverage(reused);
  expectIssue(reused, "DUPLICATE_EVALUATION_COVERAGE");
  const duplicate = passingFixture();
  duplicate.evaluationCoverage.runs.push(structuredClone(duplicate.evaluationCoverage.runs[0]!));
  sealCoverage(duplicate);
  expectIssue(duplicate, "DUPLICATE_EVALUATION_COVERAGE");
  const reusedSeal = passingFixture();
  reusedSeal.evaluationCoverage.omissions[0]!.sealId = reusedSeal.evaluationCoverage.runs[0]!.sealId;
  sealCoverage(reusedSeal);
  expectIssue(reusedSeal, "EVALUATION_SEAL_MISMATCH");
});

test("receipt completion assertions alone cannot replace host-sealed evidence references", () => {
  const unsealed = passingFixture();
  unsealed.evaluationCoverage.hostSeals = [];
  expectIssue(unsealed, "EVALUATION_SEAL_MISMATCH");
  const altered = passingFixture();
  altered.evaluationCoverage.runs[4]!.evidenceArtifact.artifactDigest = hash("different-evaluation-evidence");
  expectIssue(altered, "EVALUATION_SEAL_MISMATCH");
  const unsafe = passingFixture();
  unsafe.evaluationCoverage.runs[4]!.evidenceArtifact.recordId = "../../arbitrary-file";
  expectIssue(unsafe, "INVALID_INPUT");
});

test("never-proposed receipt covers the precommitted scope and every exact PR output", () => {
  const changedScope = passingFixture();
  changedScope.evaluationCoverage.omissions[1]!.scopeDigest = hash("reduced-scope");
  sealCoverage(changedScope);
  expectIssue(changedScope, "EVALUATION_COVERAGE_MISMATCH");
  const missingRun = passingFixture();
  missingRun.evaluationCoverage.omissions[1]!.runArtifacts.pop();
  sealCoverage(missingRun);
  expectIssue(missingRun, "EVALUATION_COVERAGE_MISMATCH");
  const wrongArtifact = passingFixture();
  wrongArtifact.evaluationCoverage.omissions[1]!.runArtifacts[0]!.artifactDigest = hash("wrong-final-body");
  sealCoverage(wrongArtifact);
  expectIssue(wrongArtifact, "EVALUATION_COVERAGE_MISMATCH");
});

test("missing admission scopes and duplicate omission receipts cannot count as complete PR evaluation", () => {
  const unbound = passingFixture();
  unbound.protocol.omissionBindings.pop();
  reseal(unbound);
  expectIssue(unbound, "INVALID_OMISSION_BINDINGS");
  const duplicate = passingFixture();
  duplicate.evaluationCoverage.omissions.push(structuredClone(duplicate.evaluationCoverage.omissions[1]!));
  sealCoverage(duplicate);
  expectIssue(duplicate, "DUPLICATE_EVALUATION_COVERAGE");
});

test("assessments cannot borrow another admitted evaluator's completed receipt", () => {
  const input = passingFixture();
  const record = input.assessments[0]!;
  input.protocol.runBindings
    .find((binding) => binding.runId === record.runId)!
    .evaluatorAgentIds.push("second-evaluator");
  reseal(input);
  for (const receipt of [...input.evaluationCoverage.runs, ...input.evaluationCoverage.omissions]) {
    receipt.protocolDigest = qualityComparisonProtocolDigest(input.protocol);
  }
  sealCoverage(input);
  record.evaluatorAgentId = "second-evaluator";
  expectIssue(input, "EVALUATION_COVERAGE_MISMATCH");
});

test("coverage evidence is required input, not an optional clean-run default", () => {
  const input = passingFixture();
  Reflect.deleteProperty(input, "evaluationCoverage");
  expectIssue(input, "INVALID_INPUT");
});

test("EVAL-FINAL-01: internal supported baseline bug cannot substitute for final retention", () => {
  const input = passingFixture();
  for (const repeat of [1, 2] as const) {
    const improved = run(input, "improved", repeat);
    removeBug(input, improved, "retained");
    addDiagnostic(input, improved, "retained", "supported");
  }
  const verdict = expectIssue(input, "BASELINE_BUG_LOST", "fail");
  expect(verdict.perPR[0]!.baseline.supportedBugIds).toEqual(["retained"]);
  expect(verdict.perPR[0]!.improved.supportedBugIds).toEqual(["new"]);
  expect(verdict.perPR[0]!.diagnostics.internalCandidate.supported).toBe(1);
  expect(verdict.totals.gainedBugs).toBe(1);
});

test("EVAL-FINAL-02: rejected internal false positives never enter either output FP set", () => {
  const input = passingFixture();
  for (const variant of ["baseline", "improved"] as const) {
    for (const repeat of [1, 2] as const) addDiagnostic(input, run(input, variant, repeat), "internal-fp", "refuted");
  }
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.totals.baseline.falsePositive).toBe(0);
  expect(verdict.totals.improved.falsePositive).toBe(0);
  expect(verdict.perPR[0]!.diagnostics.internalCandidate.refuted).toBe(1);
});

test("EVAL-FINAL-03: eliminating baseline final FP reduces FP but is not supported gain", () => {
  const input = fixture();
  for (const repeat of [1, 2] as const) {
    addFinding(input, run(input, "baseline", repeat), "fp", "refuted");
    addDiagnostic(input, run(input, "improved", repeat), "fp", "refuted");
  }
  const verdict = expectIssue(input, "NO_SUPPORTED_GAIN", "fail");
  expect(verdict.totals.baseline.falsePositive).toBe(1);
  expect(verdict.totals.baseline.falsePositiveOccurrences).toBe(2);
  expect(verdict.totals.improved.falsePositive).toBe(0);
  expect(verdict.totals.gainedBugs).toBe(0);
  addFinding(input, run(input, "improved", 1), "real-gain");
  expect(evaluateQualityComparison(input).status).toBe("pass");
});

test("EVAL-FINAL-04: evaluator-only supported bugs remain diagnostics with zero B/I credit", () => {
  const input = fixture();
  addDiagnostic(input, run(input, "improved", 1), "never-proposed", "supported", "evaluator_only");
  const verdict = expectIssue(input, "NO_SUPPORTED_GAIN", "fail");
  expect(verdict.totals.baseline.supported).toBe(0);
  expect(verdict.totals.improved.supported).toBe(0);
  expect(verdict.perPR[0]!.diagnostics.evaluatorOnly.supported).toBe(1);
});

test("EVAL-FINAL-05: distinct final finding IDs for the same canonical bug count once per repeat", () => {
  const input = passingFixture();
  addFinding(input, run(input, "improved", 1), "new", "supported", "-duplicate");
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.perPR[0]!.improved.counts).toMatchObject({
    deliveredFindings: 5,
    supported: 2,
    supportedOccurrences: 4,
    duplicateBugFindings: 1,
  });
  expect(verdict.perPR[0]!.frequencies.find((entry) => entry.bugId === "new")!.improved).toBe(2);
});

test("EVAL-FINAL-06: intended finding omitted from displayed body invalidates the full run", () => {
  const input = passingFixture();
  const output = run(input, "improved", 1);
  output.intendedFindingIds.push("omitted-intended-finding");
  const verdict = expectIssue(input, "DISPLAY_LOSS");
  const stats = verdict.perPR[0]!.runs.find((record) => record.runId === output.runId)!;
  expect(stats.deliveryValid).toBe(false);
  expect(stats.supportedBugIds).toEqual([]);
  expect(verdict.totals.requiredRuns).toBe(20);
  expect(verdict.totals.observedRuns).toBe(20);
  expect(verdict.totals.deliveryValidRuns).toBe(19);
});

test("EVAL-FINAL-07: union retention cannot hide a decreased second-repeat frequency", () => {
  const input = passingFixture();
  removeBug(input, run(input, "improved", 2), "retained");
  const verdict = expectIssue(input, "BASELINE_FREQUENCY_DECREASED", "fail");
  expect(verdict.perPR[0]!.lostBugIds).toEqual([]);
  expect(verdict.perPR[0]!.frequencies.find((entry) => entry.bugId === "retained")).toMatchObject({
    baseline: 2,
    improved: 1,
  });
});

test("EVAL-FINAL-07: an incomplete run remains in the denominator and retains resource usage", () => {
  const input = passingFixture();
  run(input, "improved", 2).complete = false;
  run(input, "improved", 2).incompleteReason = "deadline exceeded";
  const verdict = expectIssue(input, "INCOMPLETE_RUN");
  expect(verdict.totals).toMatchObject({ observedRuns: 20, requiredRuns: 20, completeRuns: 19, deliveryValidRuns: 19 });
  expect(verdict.costs.improved.recordedRuns).toBe(10);
  expect(verdict.costs.improved.usage.costUsd).toBe(1.25);
});

test("EVAL-FINAL-08: material unresolved final assessment prevents pass without inventing FP", () => {
  const input = passingFixture();
  const record = addFinding(input, run(input, "improved", 1), "uncertain", "unresolved");
  record.material = true;
  const verdict = expectIssue(input, "MATERIAL_OUTPUT_UNRESOLVED");
  expect(verdict.totals.improved.outputUnresolved).toBe(1);
  expect(verdict.totals.improved.falsePositive).toBe(0);
  expect(verdict.perPR[0]!.frequencies.find((entry) => entry.bugId === "uncertain")).toMatchObject({
    improved: 0,
    improvedUnresolved: 1,
  });
});

test.each([
  "internal_candidate",
  "evaluator_only",
] as const)("material unresolved %s diagnostic also blocks a clean output pass", (source) => {
  const input = passingFixture();
  addDiagnostic(input, run(input, "improved", 1), "diagnostic-uncertain", "unresolved", source).material = true;
  const verdict = expectIssue(input, "MATERIAL_DIAGNOSTIC_UNRESOLVED");
  expect(verdict.totals.improved.outputUnresolved).toBe(0);
});

test("material=false cannot conceal unresolved output that could increase FP", () => {
  const input = passingFixture();
  addFinding(input, run(input, "improved", 1), "could-be-fp", "unresolved");
  expectIssue(input, "UNRESOLVED_COULD_CHANGE_GATE");
});

test("material=false cannot conceal baseline uncertainty that could erase the only gain", () => {
  const input = passingFixture();
  addFinding(input, run(input, "baseline", 1), "new", "unresolved");
  const verdict = expectIssue(input, "UNRESOLVED_COULD_CHANGE_GATE");
  expect(verdict.totals.gainedBugs).toBe(1);
});

test("diagnostic material=false cannot hide uncertainty about a canonical bug used in the gate", () => {
  const input = passingFixture();
  addDiagnostic(input, run(input, "improved", 1), "new", "unresolved");
  expectIssue(input, "UNRESOLVED_COULD_CHANGE_GATE");
});

test("unrelated nonmaterial diagnostic uncertainty stays diagnostic-only", () => {
  const input = passingFixture();
  addDiagnostic(input, run(input, "improved", 1), "unrelated", "unresolved");
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.perPR[0]!.diagnostics.internalCandidate.unresolved).toBe(1);
  expect(verdict.totals.improved.outputUnresolved).toBe(0);
});

test("nonmaterial output uncertainty is allowed only when worst-case supported/FP bounds still pass", () => {
  const input = passingFixture();
  addFinding(input, run(input, "baseline", 1), "removed-fp", "refuted");
  addFinding(input, run(input, "improved", 1), "nonmaterial-uncertain", "unresolved");
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.totals.improved.outputUnresolved).toBe(1);
  expect(verdict.totals.improved.falsePositive).toBe(0);
  expect(verdict.totals.baseline.falsePositive).toBe(1);
});

test("per-PR cost aggregation remains unknown only for affected resources", () => {
  const input = passingFixture();
  run(input, "improved", 1).usage.durationMs = null;
  const verdict = evaluateQualityComparison(input);
  expect(verdict.perPR[0]!.costs.baseline.durationMs).toBe(2_000);
  expect(verdict.perPR[0]!.costs.improved.durationMs).toBeNull();
  expect(verdict.perPR[0]!.costs.improved.costUsd).toBe(0.25);
  expect(verdict.perPR[1]!.costs.improved.durationMs).toBe(2_000);
});

test("unique output FP cannot increase even when supported gain and retention pass", () => {
  const input = passingFixture();
  addFinding(input, run(input, "improved", 1), "extra-fp", "refuted");
  addFinding(input, run(input, "improved", 2), "extra-fp", "refuted");
  const verdict = expectIssue(input, "FALSE_POSITIVES_INCREASED", "fail");
  expect(verdict.totals.improved.falsePositive).toBe(1);
  expect(verdict.totals.improved.falsePositiveOccurrences).toBe(2);
});

test("equal unique FP counts pass while repeat occurrence counts remain visible", () => {
  const input = passingFixture();
  addFinding(input, run(input, "baseline", 1), "fp", "refuted");
  addFinding(input, run(input, "improved", 1), "fp", "refuted");
  addFinding(input, run(input, "improved", 2), "fp", "refuted");
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.totals.baseline.falsePositive).toBe(1);
  expect(verdict.totals.improved.falsePositive).toBe(1);
  expect(verdict.totals.baseline.falsePositiveOccurrences).toBe(1);
  expect(verdict.totals.improved.falsePositiveOccurrences).toBe(2);
});

test("baseline supported frequency one does not require the same repeat or artificial frequency two", () => {
  const input = passingFixture();
  removeBug(input, run(input, "baseline", 2), "retained");
  removeBug(input, run(input, "improved", 1), "retained");
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.perPR[0]!.frequencies.find((entry) => entry.bugId === "retained")).toMatchObject({
    baseline: 1,
    improved: 1,
  });
});

test("canonical bug IDs are PR-scoped, not titles or raw counts across the cohort", () => {
  const input = passingFixture();
  addFinding(input, run(input, "improved", 1, "pr-2"), "new");
  addFinding(input, run(input, "baseline", 1, "pr-3"), "new", "refuted");
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.totals.gainedBugs).toBe(2);
  expect(verdict.totals.improved.supported).toBe(3);
  expect(verdict.totals.baseline.falsePositive).toBe(1);
});

test("missing assessment is unresolved input, never implicitly a false positive", () => {
  const input = passingFixture();
  const missing = input.assessments.pop()!;
  const verdict = expectIssue(input, "MISSING_ASSESSMENT");
  expect(verdict.totals.improved.unassessedFindings).toBe(1);
  expect(verdict.totals.improved.falsePositive).toBe(0);
  expect(verdict.perPR[0]!.runs.find((record) => record.runId === missing.runId)!.unassessedFindingIds).toEqual([
    missing.findingId,
  ]);
});

test("duplicate or competing assessment records cannot select the favorable judgment", () => {
  const input = passingFixture();
  input.assessments.push({ ...input.assessments[0]! });
  expectIssue(input, "DUPLICATE_ASSESSMENT");
});

test("assessments for internal/evaluator-only IDs cannot be disguised as final findings", () => {
  const input = passingFixture();
  input.assessments.push(assessment(run(input, "improved", 1), "unearned", "not-delivered", "supported"));
  const verdict = expectIssue(input, "UNEXPECTED_ASSESSMENT");
  expect(verdict.totals.gainedBugs).toBe(1);
});

test("assessment is bound to exact final artifact bytes", () => {
  const input = passingFixture();
  input.assessments[0]!.artifactDigest = hash("different-artifact");
  expectIssue(input, "ASSESSMENT_ARTIFACT_MISMATCH");
});

test.each([
  "supported",
  "refuted",
  "unresolved",
] as const)("%s needs concrete independent evidence/counterevidence", (disposition) => {
  const input = passingFixture();
  const record = addFinding(input, run(input, "improved", 1), "missing-evidence", disposition);
  record.evidence = [];
  record.counterevidence = [];
  expectIssue(input, "INSUFFICIENT_EVIDENCE");
});

test("contradictory dispositions for the same canonical claim are inconclusive", () => {
  const input = passingFixture();
  addFinding(input, run(input, "improved", 1), "retained", "refuted", "-conflict");
  expectIssue(input, "CONFLICTING_BUG_ASSESSMENTS");
});

test("host-bound evaluator registration is required, not merely a different asserted ID", () => {
  const input = passingFixture();
  input.assessments[0]!.evaluatorAgentId = "unknown-evaluator";
  expectIssue(input, "EVALUATOR_NOT_BOUND");
});

test("reviewer cannot self-evaluate even after replacing the evaluator's optional reviewer list", () => {
  const input = passingFixture();
  input.assessments[0]!.evaluatorAgentId = input.protocol.runBindings[0]!.reviewerAgentIds[0]!;
  input.assessments[0]!.reviewerAgentIds = ["invented-reviewer"];
  const verdict = expectIssue(input, "EVALUATOR_NOT_INDEPENDENT");
  expect(verdict.reasons.map((reason) => reason.code)).toContain("REVIEWER_BINDING_MISMATCH");
});

test("an evaluator bound as a reviewer in any cohort run is not independent", () => {
  const input = passingFixture();
  input.protocol.runBindings[19]!.reviewerAgentIds.push("independent-evaluator");
  reseal(input);
  expectIssue(input, "EVALUATOR_NOT_INDEPENDENT");
});

test("optional evaluator reviewer list must match authoritative host IDs", () => {
  const input = passingFixture();
  const record = input.assessments[0]!;
  record.reviewerAgentIds = [
    ...input.protocol.runBindings.find((binding) => binding.runId === record.runId)!.reviewerAgentIds,
  ];
  expect(evaluateQualityComparison(input).status).toBe("pass");
  record.reviewerAgentIds = [];
  expectIssue(input, "REVIEWER_BINDING_MISMATCH");
});

test.each([
  ["snapshotDigest", "SNAPSHOT_MISMATCH"],
  ["corpusDigest", "CORPUS_MISMATCH"],
  ["rootManifestDigest", "CORPUS_MISMATCH"],
  ["objectManifestDigest", "CORPUS_MISMATCH"],
  ["modelPolicyDigest", "MODEL_POLICY_MISMATCH"],
  ["modelRequestDigest", "MODEL_REQUEST_MISMATCH"],
  ["profileDigest", "PROFILE_MISMATCH"],
  ["runtimeDigest", "RUNTIME_MISMATCH"],
  ["promptDigest", "PROMPT_MISMATCH"],
  ["protocolDigest", "PROTOCOL_DIGEST_MISMATCH"],
] as const)("mismatched %s prevents comparison", (field, code) => {
  const input = passingFixture();
  run(input, "improved", 2)[field] = hash("confounded-value");
  expectIssue(input, code);
});

test("variant prompts intentionally differ, but changing either repeat's prompt cannot pass", () => {
  const input = passingFixture();
  expect(input.protocol.promptDigests.baseline).not.toBe(input.protocol.promptDigests.improved);
  expect(evaluateQualityComparison(input).status).toBe("pass");
  run(input, "baseline", 2).promptDigest = input.protocol.promptDigests.improved;
  expectIssue(input, "PROMPT_MISMATCH");
});

test("matched budget rejects both run mismatch and a uniformly shortened pilot", () => {
  const mismatch = passingFixture();
  run(mismatch, "baseline", 1).deadlineMs /= 2;
  expectIssue(mismatch, "BUDGET_MISMATCH");
  const shortened = passingFixture();
  shortened.protocol.deadlineMs /= 2;
  for (const output of shortened.outputs) output.deadlineMs = shortened.protocol.deadlineMs;
  reseal(shortened);
  expectIssue(shortened, "BUDGET_MISMATCH");
});

test("sample selection must precede every run using host event order, not wall clock assertions", () => {
  const input = passingFixture();
  run(input, "baseline", 1).startedSequence = input.protocol.selectionSequence;
  expectIssue(input, "SELECTION_NOT_FROZEN");
});

test("post-selection manifest changes and switched PR identity are rejected", () => {
  const input = passingFixture();
  input.manifest[0]!.head = "f".repeat(40);
  expectIssue(input, "MANIFEST_DIGEST_MISMATCH");
});

test("production requires five distinct real-shaped PR references; tiny fixtures cannot silently pass", () => {
  const input = passingFixture();
  input.manifest.pop();
  expectIssue(input, "INVALID_COHORT");
  const duplicated = passingFixture();
  duplicated.manifest[1]!.repo = duplicated.manifest[0]!.repo.toUpperCase();
  duplicated.manifest[1]!.pr = duplicated.manifest[0]!.pr;
  reseal(duplicated);
  expectIssue(duplicated, "DUPLICATE_PR");
});

test("dropping a failed/weak repeat never shrinks the required run denominator", () => {
  const input = passingFixture();
  input.outputs.pop();
  const verdict = expectIssue(input, "MISSING_RUN");
  expect(verdict.totals).toMatchObject({ requiredRuns: 20, observedRuns: 19 });
  expect(verdict.reasons.map((reason) => reason.code)).toContain("RUN_COUNT_MISMATCH");
  expect(verdict.costs.reviewer.usage.costUsd).toBeNull();
});

test("an extra improved repeat cannot cherry-pick or inflate repeat frequency above two", () => {
  const input = passingFixture();
  const copy = structuredClone(run(input, "improved", 1));
  copy.runId = "extra-best-run";
  input.outputs.push(copy);
  const verdict = expectIssue(input, "DUPLICATE_RUN_SLOT");
  expect(verdict.reasons.map((reason) => reason.code)).toContain("UNEXPECTED_RUN");
  expect(verdict.reasons.map((reason) => reason.code)).toContain("RUN_COUNT_MISMATCH");
  expect(verdict.perPR[0]!.frequencies.every((entry) => entry.improved <= 2)).toBe(true);
});

test("duplicate run IDs and changes to the immutable PR/variant/repeat slot are rejected", () => {
  const duplicate = passingFixture();
  duplicate.outputs[1]!.runId = duplicate.outputs[0]!.runId;
  expectIssue(duplicate, "DUPLICATE_RUN_ID");
  const swapped = passingFixture();
  const first = swapped.outputs[0]!;
  const second = swapped.outputs[1]!;
  [first.runId, second.runId] = [second.runId, first.runId];
  expectIssue(swapped, "RUN_BINDING_MISMATCH");
});

test("host admission cannot omit, duplicate, or change a required slot", () => {
  const input = passingFixture();
  input.protocol.runBindings.pop();
  reseal(input);
  expectIssue(input, "INVALID_RUN_BINDINGS");
  const duplicate = passingFixture();
  duplicate.protocol.runBindings[1] = structuredClone(duplicate.protocol.runBindings[0]!);
  reseal(duplicate);
  expectIssue(duplicate, "INVALID_RUN_BINDINGS");
});

test.each([
  ["manualChanges", true, "MANUAL_INTERVENTION"],
  ["githubWriteCount", 1, "GITHUB_WRITE"],
  ["fullDisplayVerified", false, "DISPLAY_LOSS"],
] as const)("%s cannot bypass a valid-looking numerical result", (field, value, code) => {
  const input = passingFixture();
  Object.assign(run(input, "improved", 1), { [field]: value });
  expectIssue(input, code);
});

test("complete=true plus an incomplete reason is still incomplete", () => {
  const input = passingFixture();
  run(input, "improved", 1).incompleteReason = "partial callback only";
  expectIssue(input, "INCOMPLETE_RUN");
});

test("extra rendered findings and repeated finding IDs violate display identity", () => {
  const extra = passingFixture();
  run(extra, "improved", 1).deliveryFindingIds.push("unexpected-rendered-finding");
  expectIssue(extra, "DISPLAY_LOSS");
  const duplicate = passingFixture();
  const output = run(duplicate, "improved", 1);
  output.deliveryFindingIds.push(output.deliveryFindingIds[0]!);
  expectIssue(duplicate, "DUPLICATE_FINDING_ID");
});

test("reviewer and evaluator resources are separate with complete aggregate token/cache/cost/latency data", () => {
  const verdict = evaluateQualityComparison(passingFixture());
  expect(verdict.costs.baseline).toEqual({
    recordedRuns: 10,
    usage: {
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 1.25,
      durationMs: 10_000,
    },
  });
  expect(verdict.costs.reviewer).toEqual({
    recordedRuns: 20,
    usage: {
      inputTokens: 2_000,
      outputTokens: 400,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 2.5,
      durationMs: 20_000,
    },
  });
  expect(verdict.costs.evaluator).toEqual({ recordedRuns: 1, usage: usage() });
  expect(verdict.costs.combined.usage).toEqual({
    inputTokens: 2_100,
    outputTokens: 420,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 2.625,
    durationMs: 21_000,
  });
});

test("unknown usage propagates field by field without erasing observed zero cache or other costs", () => {
  const input = passingFixture();
  run(input, "improved", 2).usage.costUsd = null;
  run(input, "baseline", 1).usage.inputTokens = null;
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.costs.baseline.usage.costUsd).toBe(1.25);
  expect(verdict.costs.improved.usage.costUsd).toBeNull();
  expect(verdict.costs.reviewer.usage.costUsd).toBeNull();
  expect(verdict.costs.reviewer.usage.inputTokens).toBeNull();
  expect(verdict.costs.reviewer.usage.outputTokens).toBe(400);
  expect(verdict.costs.reviewer.usage.cacheReadTokens).toBe(0);
  expect(verdict.costs.combined.usage.costUsd).toBeNull();
});

test("missing evaluator usage remains unknown rather than zero or borrowed from reviewer usage", () => {
  const input = passingFixture();
  input.evaluatorUsage = [];
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.costs.evaluator.recordedRuns).toBe(0);
  expect(Object.values(verdict.costs.evaluator.usage).every((value) => value === null)).toBe(true);
  expect(verdict.costs.combined.usage.costUsd).toBeNull();
  expect(verdict.costs.reviewer.usage.costUsd).toBe(2.5);
});

test("evaluator mutations and manual changes also prohibit a comparison pass", () => {
  const mutated = passingFixture();
  mutated.evaluatorUsage[0]!.githubWriteCount = 1;
  expectIssue(mutated, "GITHUB_WRITE");
  const manual = passingFixture();
  manual.evaluatorUsage[0]!.manualChanges = true;
  expectIssue(manual, "MANUAL_INTERVENTION");
});

test("duplicate/unknown evaluator cost records cannot double count or claim independent work", () => {
  const duplicate = passingFixture();
  duplicate.evaluatorUsage.push(structuredClone(duplicate.evaluatorUsage[0]!));
  const verdict = expectIssue(duplicate, "INVALID_EVALUATOR_USAGE");
  expect(verdict.costs.evaluator.usage.costUsd).toBeNull();
  const unknown = passingFixture();
  unknown.evaluatorUsage[0]!.evaluatorAgentId = "unregistered";
  expectIssue(unknown, "INVALID_EVALUATOR_USAGE");
});

test("aggregate usage overflow is unknown, never infinity or an unsafe integer", () => {
  const input = passingFixture();
  for (const output of input.outputs) {
    output.usage.inputTokens = Number.MAX_SAFE_INTEGER;
    output.usage.costUsd = Number.MAX_VALUE;
  }
  const verdict = evaluateQualityComparison(input);
  expect(verdict.status).toBe("pass");
  expect(verdict.costs.reviewer.usage.inputTokens).toBeNull();
  expect(verdict.costs.reviewer.usage.costUsd).toBeNull();
});

test("diagnostic IDs and stages cannot invent supported output counts", () => {
  const input = passingFixture();
  const diagnostic = addDiagnostic(input, run(input, "improved", 1), "candidate", "supported");
  input.diagnostics.push(structuredClone(diagnostic));
  expectIssue(input, "INVALID_DIAGNOSTIC");
  const source = passingFixture();
  addDiagnostic(source, run(source, "improved", 1), "never", "supported", "evaluator_only").stage = "verification";
  expectIssue(source, "INVALID_DIAGNOSTIC");
});

test("strict unknown input produces schema-validated inconclusive verdicts, not coercion or exceptions", () => {
  const candidates: unknown[] = [null, undefined, [], {}, "json", 5];
  for (const candidate of candidates) expectIssue(candidate, "INVALID_INPUT");
  const extra = passingFixture();
  Object.assign(extra.outputs[0]!, { trustedByModel: true });
  expectIssue(extra, "INVALID_INPUT");
  const wrongRepeat = passingFixture();
  Object.assign(wrongRepeat.outputs[0]!, { repeat: 3 });
  expectIssue(wrongRepeat, "INVALID_INPUT");
  const unknownDisposition = passingFixture();
  Object.assign(unknownDisposition.assessments[0]!, { disposition: "gold" });
  expectIssue(unknownDisposition, "INVALID_INPUT");
});

test.each([
  ["pr", 0],
  ["pr", 1.5],
  ["repo", "not-a-repository"],
  ["head", "abc"],
  ["corpusDigest", "ABC"],
  ["id", "spaces are not IDs"],
] as const)("invalid PR reference %s is rejected before comparison", (field, value) => {
  const input = passingFixture();
  Object.assign(input.manifest[0]!, { [field]: value });
  expectIssue(input, "INVALID_INPUT");
});

test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "0"])("invalid cost %j cannot look like measured zero", (cost) => {
  const input = passingFixture();
  Object.assign(input.outputs[0]!.usage, { costUsd: cost });
  expectIssue(input, "INVALID_INPUT");
});

test("strict JSON admission rejects getters without calling them, hidden fields, symbols and prototypes", () => {
  let called = false;
  const accessor = passingFixture();
  Object.defineProperty(accessor.outputs[0]!, "complete", {
    enumerable: true,
    get: () => {
      called = true;
      return true;
    },
  });
  expectIssue(accessor, "INVALID_INPUT");
  expect(called).toBe(false);
  const hidden = passingFixture();
  Object.defineProperty(hidden, "hidden", { value: true });
  expectIssue(hidden, "INVALID_INPUT");
  const symbol = passingFixture();
  Object.defineProperty(symbol, Symbol("hidden"), { value: true });
  expectIssue(symbol, "INVALID_INPUT");
  const inherited = Object.create(passingFixture()) as unknown;
  expectIssue(inherited, "INVALID_INPUT");
});

test("strict JSON admission rejects cycles, sparse arrays and undefined evidence entries", () => {
  const cycle: { cycle?: unknown } = {};
  cycle.cycle = cycle;
  expectIssue(cycle, "INVALID_INPUT");
  const sparse = passingFixture();
  delete sparse.outputs[0];
  expectIssue(sparse, "INVALID_INPUT");
  const undefinedEvidence = passingFixture();
  Object.assign(undefinedEvidence.assessments[0]!.evidence, { 0: undefined });
  expectIssue(undefinedEvidence, "INVALID_INPUT");
});

test("stable sorted statistics/digests are invariant to input array order and never mutate frozen input", () => {
  const input = passingFixture();
  addDiagnostic(input, run(input, "improved", 1), "diagnostic", "supported");
  input.outputs[0]!.usage.costUsd = 0.1;
  input.outputs[1]!.usage.costUsd = 0.2;
  const before = canonicalJsonSha256(input as unknown as JsonValue);
  const reordered = structuredClone(input);
  reordered.manifest.reverse();
  reordered.protocol.runBindings.reverse();
  reordered.protocol.omissionBindings.reverse();
  reordered.outputs.reverse();
  reordered.assessments.reverse();
  reordered.diagnostics.reverse();
  reordered.evaluatorUsage.reverse();
  reordered.evaluationCoverage.runs.reverse();
  reordered.evaluationCoverage.omissions.reverse();
  reordered.evaluationCoverage.hostSeals.reverse();
  for (const receipt of reordered.evaluationCoverage.omissions) receipt.runArtifacts.reverse();
  for (const output of reordered.outputs) {
    output.deliveryFindingIds.reverse();
    output.intendedFindingIds.reverse();
  }
  freeze(input);
  const first = evaluateQualityComparison(input);
  expect(first).toEqual(evaluateQualityComparison(reordered));
  expect(canonicalJsonSha256(input as unknown as JsonValue)).toBe(before);
  expect(qualityComparisonManifestDigest(input.manifest)).toBe(qualityComparisonManifestDigest(reordered.manifest));
  expect(qualityComparisonProtocolDigest(input.protocol)).toBe(qualityComparisonProtocolDigest(reordered.protocol));
  first.perPR[0]!.baseline.supportedBugIds.push("caller-mutation");
  expect(evaluateQualityComparison(input).perPR[0]!.baseline.supportedBugIds).toEqual(["retained"]);
});

test("failure reasons are also sorted independently of input traversal order", () => {
  const input = passingFixture();
  input.assessments[0]!.material = true;
  input.assessments[0]!.disposition = "unresolved";
  run(input, "improved", 2).complete = false;
  run(input, "baseline", 2).runtimeDigest = hash("wrong-runtime");
  const reordered = structuredClone(input);
  reordered.assessments.reverse();
  reordered.outputs.reverse();
  reordered.manifest.reverse();
  reordered.protocol.runBindings.reverse();
  expect(evaluateQualityComparison(input)).toEqual(evaluateQualityComparison(reordered));
});

test("verdict statuses and issue codes are closed schema contracts", () => {
  const verdict = evaluateQualityComparison(passingFixture());
  expect(qualityComparisonVerdictSchema.safeParse({ ...verdict, status: "approved" }).success).toBe(false);
  expect(
    qualityComparisonVerdictSchema.safeParse({
      ...verdict,
      reasons: [
        {
          code: "unknown",
          status: "fail",
          prId: null,
          runId: null,
          findingId: null,
          bugId: null,
          detail: "not a machine code",
        },
      ],
    }).success,
  ).toBe(false);
});
