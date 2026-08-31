import { expect, test } from "bun:test";
import { controllerPolicyBindingV1, controllerPolicyDigestV1, REVIEW_LANES_V1 } from "../contracts/review-controller-v1/contract.js";
import { parseControllerAllocationV1, parseControllerChangeSummarySubmissionV1, parseControllerLaneResultV1, parseControllerSynthesisDecisionV1, parseControllerSynthesisDecisionV2, parseControllerSynthesisInputV1 } from "../contracts/review-controller-v1/schemas.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { synthesizeControllerResults } from "../src/runtime/review-controller-contract.js";
import type { FinalFindingV1, TypedLimitationV1 } from "../src/storage/repository-types.js";

const allocation = { schemaVersion: 1, allocationId: "a", controllerSessionId: "c", generation: "g", lane: "A1", attempt: 1, retryPermitted: false } as const;

test("controller allocation is a closed A1 through A5 artifact", () => {
  expect(REVIEW_LANES_V1).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  expect(controllerPolicyBindingV1("lunamaxxing")).toMatchObject({ lanes: REVIEW_LANES_V1, synthesis: "controller" });
  expect(controllerPolicyBindingV1("lunamaxxing")).not.toHaveProperty("synthesisLane");
  expect(controllerPolicyBindingV1("lunamaxxing").prompts.synthesis).toContain("controller synthesizes");
  expect(controllerPolicyBindingV1("lunamaxxing").prompts.synthesis).toContain("No review lane is a synthesis lane");
  expect(controllerPolicyBindingV1("lunamaxxing").prompts.changeSummary).toContain("receiptId");
  expect(controllerPolicyBindingV1("lunamaxxing").prompts.schemaVersion).toBe(2);
  expect(controllerPolicyDigestV1("lunamaxxing")).toBe("85e11adc3bb6bda13b5471a256c426804af61ea03fa0574457387beb6a2dede8");
  expect(parseControllerAllocationV1(allocation)).toEqual(allocation);
  expect(() => parseControllerAllocationV1({ ...allocation, route: "Challenger1" })).toThrow("not supported");
  expect(() => parseControllerAllocationV1({ ...allocation, lane: "A6" })).toThrow("A1, A2, A3, A4, A5");
});

test("synthesis requires exactly one closed result per lane", () => {
  const result = (lane: string) => {
    const output = JSON.stringify({ findings: [], limitations: [], coverage: `Covered ${lane}` });
    return {
    schemaVersion: 1,
    allocationId: lane,
    generation: "g",
    lane,
    status: "COMPLETE",
    snapshotDigest: "a".repeat(64),
    output,
    outputDigest: sha256Hex(output),
    findings: [],
    limitations: [],
    coverage: `Covered ${lane}`,
    };
  };
  expect(parseControllerSynthesisInputV1({ schemaVersion: 1, controllerSessionId: "c", generation: "g", results: REVIEW_LANES_V1.map(result) }).results).toHaveLength(5);
  expect(() => parseControllerSynthesisInputV1({ schemaVersion: 1, controllerSessionId: "c", generation: "g", results: REVIEW_LANES_V1.slice(0, 4).map(result) })).toThrow("exactly A1 through A5");
});

test("synthesis decisions require a verdict for every axis", () => {
  const decision = {
    schemaVersion: 1,
    decision: "APPROVED",
    reason: "No blocking findings.",
    findings: [],
    limitations: [],
    coverage: { A1: "Covered", A2: "Covered", A3: "Covered", A4: "Covered", A5: "Covered" },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
    evidenceDigest: "a".repeat(64),
  };
  expect(parseControllerSynthesisDecisionV1(decision).axisVerdicts.A5).toBe("APPROVED");
  const { axisVerdicts, ...withoutAxisVerdicts } = decision;
  expect(() => parseControllerSynthesisDecisionV1(withoutAxisVerdicts)).toThrow("axisVerdicts");
});

test("V2 synthesis separates internal reason from a bounded change summary", () => {
  const decision = {
    schemaVersion: 2,
    decision: "APPROVED",
    reason: "No blocking findings.",
    changeSummary: "Adds receipt-bound semantic summaries for exact-head pull request changes.",
    findings: [], limitations: [],
    coverage: { A1: "Covered", A2: "Covered", A3: "Covered", A4: "Covered", A5: "Covered" },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
    evidenceDigest: "a".repeat(64),
  } as const;
  expect(parseControllerSynthesisDecisionV2(decision).changeSummary).toContain("receipt-bound");
  expect(() => parseControllerSynthesisDecisionV2({ ...decision, changeSummary: ` ${decision.changeSummary}` })).toThrow("trimmed");
  expect(() => parseControllerSynthesisDecisionV2({ ...decision, schemaVersion: 1 })).toThrow("must be 2");
  expect(() => parseControllerSynthesisDecisionV2({ ...decision, legacySummary: "unsupported" })).toThrow("not supported");
});

test("change summary submissions bind both sealed snapshot and projection digests", () => {
  const submission = { schemaVersion: 1, receiptId: "attempt-1", snapshotDigest: "A".repeat(64), projectionDigest: "b".repeat(64), changeSummary: "Adds bounded exact-head summaries." } as const;
  expect(parseControllerChangeSummarySubmissionV1(submission)).toMatchObject({ snapshotDigest: "a".repeat(64), projectionDigest: "b".repeat(64) });
  expect(() => parseControllerChangeSummarySubmissionV1({ ...submission, projectionDigest: "bad" })).toThrow("SHA-256");
});

test("claim provenance requires non-empty intent and implementation byte intervals", () => {
  const output = "A1 output";
  const provenance = {
    kind: "claim_implementation_mismatch",
    lane: "A1",
    intent: { field: "title", projectionDigest: "a".repeat(64), startByte: 0, endByte: 1, receiptSequence: 0 },
    implementation: { path: "src/cache.ts", startByte: 0, endByte: 1, receiptSequence: 1 },
  } as const;
  const result = {
    schemaVersion: 1,
    allocationId: "a1",
    generation: "g1",
    lane: "A1",
    status: "COMPLETE",
    snapshotDigest: "b".repeat(64),
    output,
    outputDigest: sha256Hex(output),
    findings: [{ priority: "P1", text: "Claim mismatch || src/cache.ts:1 || Keep behavior aligned.", provenance }],
    limitations: [],
    coverage: "complete",
  } as const;
  expect(parseControllerLaneResultV1(result).findings).toHaveLength(1);
  expect(() => parseControllerLaneResultV1({ ...result, findings: [{ ...result.findings[0], provenance: { ...provenance, intent: { ...provenance.intent, endByte: 0 } } }] })).toThrow("intent byte range must be non-empty");
  expect(() => parseControllerLaneResultV1({ ...result, findings: [{ ...result.findings[0], provenance: { ...provenance, implementation: { ...provenance.implementation, endByte: 0 } } }] })).toThrow("implementation byte range must be non-empty");
});

test("accepted authority alone determines synthesis and limitations cannot change its verdict", () => {
  const limitation: TypedLimitationV1 = { schemaVersion: 1, limitationId: "c".repeat(64), category: "environment_unavailable", fact: "CMD_API_KEY was unavailable.", preventedClaim: "A1 cannot execute the command.", sourceRole: "A1" };
  const finalFindings: FinalFindingV1[] = [];
  const decision = synthesizeControllerResults({ acceptedAdjudicationDigest: "a".repeat(64), finalEvidenceDigest: sha256Hex(canonicalizeJson(JSON.parse(JSON.stringify(finalFindings)))), engineBindingDigest: "b".repeat(64), finalFindings, limitations: [limitation], coverage: { A1: "complete", A2: "complete", A3: "complete", A4: "complete", A5: "complete" } });
  expect(decision).toMatchObject({ decision: "APPROVED", axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" }, limitations: [limitation.fact] });
});
