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
const axes = ["A1", "A2", "A3", "A4", "A5", "A6"] as const;
function analysis(findings: Array<{ blocking: boolean; severity?: string; axes?: string[]; quote?: string }>) {
  return {
    schemaVersion: 2,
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
      attribution: {
        trigger: "The admitted change introduces the reviewed behavior.",
        before: "The behavior was absent at the merge base.",
        after: "The behavior exists at the admitted head.",
        causalPath: "The admitted change modifies src/app.ts.",
        anchors: [
          {
            revision: "head",
            path: "src/app.ts",
            startLine: 2,
            endLine: 2,
            quote: "two",
          },
        ],
      },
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
  // The axis order is not a disposition, and neither is the findings' order.
  const ordered = analysisSubstance(parsed(analysis([{ blocking: true, axes: ["A2", "A1"] }])));
  expect(
    sameSubstance(ordered, analysisSubstance(parsed(analysis([{ blocking: true, axes: ["A1", "A2"] }])))),
  ).toBeTrue();
  const reordered = parsed(
    analysis([
      { blocking: false, severity: "P3" },
      { blocking: true, quote: "changed quote" },
    ]),
  );
  expect(sameSubstance(baseline, analysisSubstance(reordered))).toBeTrue();
});

test("before any result passes, the readable JSON's counts and a severe non-approval are kept", () => {
  const raw = rawSubstance(JSON.stringify({ ...analysis([{ blocking: true }]), schemaVersion: 1 }))!;
  expect(raw).toMatchObject({ checked: false, nonApproval: true, count: 1, blocking: 1, severe: true });
  expect(sameSubstance(raw, analysisSubstance(parsed(analysis([{ blocking: true, severity: "P2" }]))))).toBeTrue();
  expect(sameSubstance(raw, analysisSubstance(parsed(analysis([]))))).toBeFalse();
  // A repair may not turn a blocking finding into an approval.
  expect(sameSubstance(raw, analysisSubstance(parsed(analysis([{ blocking: false }]))))).toBeFalse();
  // A verdict mismatch with a P0 or P1 finding is cleared only by marking it blocking.
  const severe = rawSubstance(JSON.stringify({ ...analysis([{ blocking: false }]), verdict: "CHANGES_REQUESTED" }))!;
  expect(severe).toMatchObject({ blocking: 0, severe: true });
  expect(sameSubstance(severe, analysisSubstance(parsed(analysis([{ blocking: true }]))))).toBeTrue();
  expect(sameSubstance(severe, analysisSubstance(parsed(analysis([{ blocking: false }]))))).toBeFalse();
  // With only P2/P3 findings it may also become an approval.
  const minor = rawSubstance(
    JSON.stringify({ ...analysis([{ blocking: false, severity: "P3" }]), verdict: "CHANGES_REQUESTED" }),
  )!;
  expect(sameSubstance(minor, analysisSubstance(parsed(analysis([{ blocking: false, severity: "P3" }]))))).toBeTrue();
  expect(sameSubstance(minor, analysisSubstance(parsed(analysis([{ blocking: true, severity: "P3" }]))))).toBeTrue();
  expect(rawSubstance("The review found no defects.")).toBeUndefined();
  expect(rawSubstance("[]")).toBeUndefined();
});

test("a fenced or prose-wrapped result is read the way the host check reads it", () => {
  const body = JSON.stringify({ ...analysis([{ blocking: true }]), schemaVersion: 1 });
  for (const text of [body, `\`\`\`json\n${body}\n\`\`\``, `Here is the result:\n${body}`])
    expect(rawSubstance(text)).toMatchObject({ count: 1, blocking: 1, nonApproval: true });
});

test("an unchecked result cannot shed a severe finding through ambiguity, a null verdict or a non-boolean flag", () => {
  const approval = analysisSubstance(parsed(analysis([])));
  const keptApproval = analysisSubstance(parsed(analysis([{ blocking: false, severity: "P0" }])));
  // Two top-level objects (ambiguous_json): the baseline is the largest of them.
  const blocking = JSON.stringify(analysis([{ blocking: true, severity: "P0" }]));
  const ambiguous = rawSubstance(`${blocking}\n\nEarlier draft: ${blocking}`)!;
  expect(checkNativeReviewAnalysis(`${blocking}\n\nEarlier draft: ${blocking}`, head, base)).toMatchObject({
    error: { code: "ambiguous_json" },
  });
  expect(ambiguous).toMatchObject({ count: 1, blocking: 1, severe: true });
  expect(sameSubstance(ambiguous, approval)).toBeFalse();
  expect(sameSubstance(ambiguous, keptApproval)).toBeFalse();
  expect(
    rawSubstance(
      `${JSON.stringify(analysis([]))} ${JSON.stringify(analysis([{ blocking: true }, { blocking: true }]))}`,
    ),
  ).toMatchObject({ count: 2, blocking: 2 });
  // A present verdict other than exactly APPROVED, null included, is a non-approval.
  const nullVerdict = rawSubstance(
    JSON.stringify({ ...analysis([{ blocking: false, severity: "P0" }]), verdict: null }),
  )!;
  expect(nullVerdict.nonApproval).toBeTrue();
  expect(sameSubstance(nullVerdict, keptApproval)).toBeFalse();
  // A P0 or P1 that does not say exactly `blocking: false` counts as blocking.
  const { verdict: _omitted, ...noVerdict } = analysis([{ blocking: true, severity: "P0" }]);
  const stringFlag = rawSubstance(
    JSON.stringify({ ...noVerdict, findings: noVerdict.findings.map((finding) => ({ ...finding, blocking: "true" })) }),
  )!;
  expect(stringFlag).toMatchObject({ nonApproval: false, blocking: 1 });
  expect(sameSubstance(stringFlag, keptApproval)).toBeFalse();
  expect(
    sameSubstance(stringFlag, analysisSubstance(parsed(analysis([{ blocking: true, severity: "P0" }])))),
  ).toBeTrue();
  // A P2 or P3 with a non-boolean flag does not count.
  const minorFlag = rawSubstance(
    JSON.stringify({
      ...noVerdict,
      findings: analysis([{ blocking: true, severity: "P3" }]).findings.map((finding) => ({
        ...finding,
        blocking: "yes",
      })),
    }),
  )!;
  expect(minorFlag.blocking).toBe(0);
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
  const minor = steeringMessages.result_check(checked.error, false);
  expect(minor).toContain("`verdict_mismatch` at `verdict`");
  expect(minor).toContain("mark the defect it stands for blocking, or state APPROVED");
  const severe = steeringMessages.result_check(checked.error, true);
  expect(severe).toContain("a P0 or P1 defect is blocking: mark it blocking and keep the verdict");
  expect(severe).not.toContain("state APPROVED");
});
