import { expect, test } from "bun:test";
import { GJC_CONTROLLER_LANE_TASKS, synthesizeControllerResults } from "../src/runtime/review-controller-contract.js";

test("controller defines fixed A1-A5 lane tasks and closed synthesis", () => {
  expect(Object.keys(GJC_CONTROLLER_LANE_TASKS)).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  const results = Object.keys(GJC_CONTROLLER_LANE_TASKS).map((lane, index) => ({
    schemaVersion: 1 as const,
    allocationId: `allocation-${index}`,
    generation: "generation-1",
    lane: lane as "A1" | "A2" | "A3" | "A4" | "A5",
    status: "COMPLETE" as const,
    snapshotDigest: "b".repeat(64),
    outputDigest: "a".repeat(64),
    output: JSON.stringify({ findings: [], limitations: [], coverage: `Covered ${lane}` }),
    findings: [] as { priority: "P0" | "P1" | "P2" | "P3"; text: string }[],
    limitations: [],
    coverage: `Covered ${lane}`,
  }));
  expect(synthesizeControllerResults(results)).toMatchObject({ decision: "APPROVED", findings: [] });
  results[1]!.findings = [{ priority: "P1", text: "Missing guard || src/worker.ts:12 || Reject invalid input before use." }];
  results[2]!.findings = [{ priority: "P3", text: "Style || src/style.ts:1 || Prefer the local style." }];
  expect(synthesizeControllerResults(results)).toMatchObject({
    decision: "CHANGES_REQUESTED",
    axisVerdicts: { A1: "APPROVED", A2: "CHANGES_REQUESTED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
  });
  expect(() => synthesizeControllerResults(results.slice(0, 4))).toThrow("exactly one current result");
});
