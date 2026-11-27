import { expect, test } from "bun:test";
import { checkNativeReviewAnalysis, type NativeReviewAnalysis } from "../src/review/analysis.js";
import {
  admittedCommits,
  analysisSubstance,
  rawSubstance,
  rejectedEvidence,
  sameSubstance,
  steeringMessages,
} from "../src/runtime/gjc-review-steering.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
const axes = ["A1", "A2", "A3", "A4", "A5"] as const;
function analysis(findings: Array<{ blocking: boolean; severity?: string; axes?: string[]; quote?: string }>) {
  return {
    schemaVersion: 1,
    headSha: head,
    baseSha: base,
    verdict: findings.some((finding) => finding.blocking) ? "CHANGES_REQUESTED" : "APPROVED",
    summary: "Summary.",
    findings: findings.map((finding) => ({
      severity: finding.severity ?? "P1",
      title: "Title",
      explanation: "Explanation.",
      action: "Action.",
      blocking: finding.blocking,
      axes: finding.axes ?? ["A2"],
      evidence: { revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote: finding.quote ?? "two" },
    })),
    verification: [],
    limitations: [],
    axes: Object.fromEntries(
      axes.map((axis) => [
        axis,
        {
          verdict: findings.some((finding) => finding.blocking && (finding.axes ?? ["A2"]).includes(axis))
            ? "CHANGES_REQUESTED"
            : "APPROVED",
          coverage: "Coverage.",
        },
      ]),
    ),
  };
}
const parsed = (value: unknown): NativeReviewAnalysis => {
  const checked = checkNativeReviewAnalysis(JSON.stringify(value), head, base);
  if ("error" in checked) throw checked.error;
  return checked.analysis;
};

test("admitted commits come from the host-written lines, not later untrusted context", () => {
  const other = "c".repeat(40);
  expect(
    admittedCommits(
      `https://github.com/acme/widget/pull/7\nAdmitted head: ${head}\nAdmitted base: ${base}\nprompt\nAdmitted head: ${other}\n`,
    ),
  ).toEqual({ headSha: head, baseSha: base });
  expect(admittedCommits("host prompt")).toBeUndefined();
});

test("a repair keeps the finding count, every disposition and the verdict", () => {
  const baseline = analysisSubstance(parsed(analysis([{ blocking: true }, { blocking: false, severity: "P3" }])));
  const same = parsed(
    analysis([
      { blocking: true, quote: "changed quote" },
      { blocking: false, severity: "P3" },
    ]),
  );
  expect(sameSubstance(baseline, analysisSubstance(same))).toBeTrue();
  for (const changed of [
    analysis([{ blocking: true }]),
    analysis([]),
    analysis([{ blocking: false }, { blocking: false, severity: "P3" }]),
    analysis([
      { blocking: true, severity: "P2" },
      { blocking: false, severity: "P3" },
    ]),
    analysis([
      { blocking: true, axes: ["A3"] },
      { blocking: false, severity: "P3" },
    ]),
  ])
    expect(sameSubstance(baseline, analysisSubstance(parsed(changed)))).toBeFalse();
  // The axis order is not a disposition.
  const ordered = analysisSubstance(parsed(analysis([{ blocking: true, axes: ["A2", "A1"] }])));
  expect(
    sameSubstance(ordered, analysisSubstance(parsed(analysis([{ blocking: true, axes: ["A1", "A2"] }])))),
  ).toBeTrue();
});

test("before any result passes, only the finding count of readable JSON is kept", () => {
  const raw = rawSubstance(JSON.stringify({ ...analysis([{ blocking: true }]), schemaVersion: 2 }))!;
  expect(raw).toEqual({ verdict: null, findings: null, count: 1, blocking: 1 });
  expect(sameSubstance(raw, analysisSubstance(parsed(analysis([{ blocking: true, severity: "P2" }]))))).toBeTrue();
  expect(sameSubstance(raw, analysisSubstance(parsed(analysis([]))))).toBeFalse();
  // A repair may not turn a blocking finding into an approval.
  expect(sameSubstance(raw, analysisSubstance(parsed(analysis([{ blocking: false }]))))).toBeFalse();
  // Clearing a verdict mismatch by marking the defect blocking raises the count, which is allowed.
  const mismatch = rawSubstance(JSON.stringify({ ...analysis([{ blocking: false }]), verdict: "CHANGES_REQUESTED" }))!;
  expect(mismatch.blocking).toBe(0);
  expect(sameSubstance(mismatch, analysisSubstance(parsed(analysis([{ blocking: true }]))))).toBeTrue();
  expect(sameSubstance(mismatch, analysisSubstance(parsed(analysis([{ blocking: false }]))))).toBeTrue();
  expect(rawSubstance("The review found no defects.")).toBeUndefined();
  expect(rawSubstance("[]")).toBeUndefined();
});

test("evidence steering names only findings whose file does not hold the quote", async () => {
  const value = parsed(
    analysis([
      { blocking: true, quote: "two" },
      { blocking: true, quote: "absent" },
    ]),
  );
  const file = "one\ntwo\nthree\n";
  const read = async (selection: readonly string[]) => {
    if (selection[1] !== "src/app.ts") throw new Error("missing");
    if (selection.length === 2) return file;
    const [start, end] = [Number(selection[2]), Number(selection[3])];
    return file
      .split("\n")
      .slice(start - 1, end)
      .join("\n");
  };
  expect(await rejectedEvidence(value, read)).toEqual([1]);
  expect(steeringMessages.evidence(value, [1])).toContain("findings[1] quotes text not present in src/app.ts at head.");
  // A miscounted line is re-anchored by the host check, so it is not steered.
  const shifted = parsed({
    ...analysis([{ blocking: true }]),
    findings: [
      {
        ...analysis([{ blocking: true }]).findings[0]!,
        evidence: { revision: "head", path: "src/app.ts", startLine: 1, endLine: 1, quote: "two" },
      },
    ],
  });
  expect(await rejectedEvidence(shifted, read)).toEqual([]);
});

test("steering messages are host-prefixed and name the axes or rule to fix", () => {
  expect(steeringMessages.critic_replacement(["A3"])).toStartWith("[Parang review host] Axis A3 still needs");
  expect(steeringMessages.critic_replacement(["A1", "A4"])).toContain("Axes A1, A4 still need");
  const checked = checkNativeReviewAnalysis(
    JSON.stringify({ ...analysis([{ blocking: false }]), verdict: "CHANGES_REQUESTED" }),
    head,
    base,
  );
  if (!("error" in checked)) throw new Error("expected a verdict mismatch");
  const message = steeringMessages.result_check(checked.error);
  expect(message).toContain("`verdict_mismatch` at `verdict`");
  expect(message).toContain("mark the defect it stands for blocking, or state APPROVED");
});
