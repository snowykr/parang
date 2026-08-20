import { expect, test } from "bun:test";
import { controllerPolicyBindingV1, REVIEW_LANES_V1 } from "../contracts/review-controller-v1/contract.js";
import { parseControllerAllocationV1, parseControllerSynthesisDecisionV1, parseControllerSynthesisInputV1 } from "../contracts/review-controller-v1/schemas.js";
import { sha256Hex } from "../src/contracts/canonical.js";

const allocation = { schemaVersion: 1, allocationId: "a", controllerSessionId: "c", generation: "g", lane: "A1", attempt: 1, retryPermitted: false } as const;

test("controller allocation is a closed A1 through A5 artifact", () => {
  expect(REVIEW_LANES_V1).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  expect(controllerPolicyBindingV1("lunamaxxing")).toMatchObject({ lanes: REVIEW_LANES_V1, synthesis: "controller" });
  expect(controllerPolicyBindingV1("lunamaxxing")).not.toHaveProperty("synthesisLane");
  expect(controllerPolicyBindingV1("lunamaxxing").prompts.synthesis).toContain("controller synthesizes");
  expect(controllerPolicyBindingV1("lunamaxxing").prompts.synthesis).toContain("No review lane is a synthesis lane");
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
