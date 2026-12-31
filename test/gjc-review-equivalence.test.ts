import { expect, test } from "bun:test";
import { type NativeReviewAnalysis, parseNativeReviewFindings, type ReviewAxis } from "../src/review/analysis.js";
import type { AttributionIndependentEvidence } from "../src/review/attribution.js";
import {
  applyEquivalenceConfirmation,
  buildEquivalenceGroups,
  collectEquivalenceOrigins,
  confirmEquivalenceProofs,
  EQUIVALENCE_MAX_EXTRA_TASKS,
  EQUIVALENCE_MAX_GROUP_MEMBERS,
  EQUIVALENCE_TEXT_LIMITS,
  type EquivalenceAcceptedSubmission,
  type EquivalenceConfirmation,
  type EquivalenceFreshProof,
  type EquivalenceGroup,
  type EquivalenceOrigin,
  type EquivalencePlan,
  type EquivalenceProofExpectation,
  type EquivalenceSnapshot,
  equivalenceModelResponseMatches,
  freezeEquivalenceSnapshot,
  matchEquivalenceOrigins,
  selectEquivalencePlan,
  synthesizeEquivalenceGroup,
  validateEquivalenceFreshProof,
} from "../src/runtime/gjc-review-equivalence.js";

type Finding = NativeReviewAnalysis["findings"][number];

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MODEL_TEXT = '{"schemaVersion":2,"findings":[]}';
const DEFAULT_QUOTE = "  return a - b;";

const citation: AttributionIndependentEvidence = {
  revision: "head",
  path: "src/app.ts",
  startLine: 2,
  endLine: 2,
  quote: "  return a - b;",
};
const otherCitation: AttributionIndependentEvidence = {
  revision: "head",
  path: "src/app.ts",
  startLine: 3,
  endLine: 3,
  quote: "  return a + b;",
};

function witness(quote: string): Pick<Finding, "evidence" | "attribution"> {
  return {
    evidence: { revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote },
    attribution: {
      trigger: "A caller invokes add expecting both arguments combined.",
      before: "The function returned the sum before this change.",
      after: "The function returns a subtraction after this change.",
      causalPath: "The return expression changed from addition to subtraction.",
      anchors: [{ revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote }],
    },
  };
}

function claim(axis: ReviewAxis, label: string, overrides: Partial<Finding> = {}): Finding {
  return {
    severity: "P1",
    title: `${label} title`,
    explanation: `${label} explanation`,
    action: `${label} action`,
    blocking: true,
    axes: [axis],
    ...witness(DEFAULT_QUOTE),
    ...overrides,
  };
}

function submission(axis: ReviewAxis, ...findings: Finding[]): EquivalenceAcceptedSubmission {
  return { axis, findings };
}

function setup(
  submissions: readonly EquivalenceAcceptedSubmission[],
  surviving: readonly Finding[] = submissions.flatMap((entry) => entry.findings),
) {
  const origins = collectEquivalenceOrigins(submissions);
  const match = matchEquivalenceOrigins(origins, surviving);
  const grouping = buildEquivalenceGroups(match.candidates);
  const groups = grouping.groups;
  return {
    origins,
    surviving,
    match,
    grouping,
    groups,
    plan: (remainingSteeringTurns = 1) => selectEquivalencePlan(groups, { remainingSteeringTurns }),
  };
}

type Environment = {
  readonly origins: readonly EquivalenceOrigin[];
  readonly groups: readonly EquivalenceGroup[];
  readonly surviving: readonly Finding[];
};

function frozen(
  environment: Environment,
  plan: EquivalencePlan,
  options: { readonly hostFindings?: readonly Finding[]; readonly modelText?: string } = {},
): EquivalenceSnapshot {
  return freezeEquivalenceSnapshot({
    headSha: HEAD,
    baseSha: BASE,
    hostFindings: options.hostFindings ?? environment.surviving,
    origins: environment.origins,
    groups: environment.groups,
    plan,
    modelText: options.modelText ?? MODEL_TEXT,
  });
}

function expectedFor(snapshot: EquivalenceSnapshot, index = 0): EquivalenceProofExpectation {
  const pair = snapshot.pairs[index];
  if (!pair) throw new Error("missing pair");
  return { snapshotDigest: snapshot.snapshotDigest, pairId: pair.pairId, assignment: pair.assignment };
}

function proofFor(
  snapshot: EquivalenceSnapshot,
  index = 0,
  overrides: Partial<EquivalenceFreshProof> = {},
): EquivalenceFreshProof {
  const pair = snapshot.pairs[index];
  if (!pair) throw new Error("missing pair");
  return {
    snapshotDigest: snapshot.snapshotDigest,
    pairId: pair.pairId,
    assignment: pair.assignment,
    sameRootCause: true,
    sameImpact: true,
    sameFix: true,
    preservesClaims: true,
    evidence: [citation],
    ...overrides,
  };
}

function proofRejection(
  raw: unknown,
  expected: EquivalenceProofExpectation,
  verify: (evidence: readonly AttributionIndependentEvidence[]) => boolean = () => true,
): string | undefined {
  const result = validateEquivalenceFreshProof(raw, expected, verify);
  return result.ok ? undefined : result.reason;
}

function synthesisRejection(findings: readonly Finding[]): string | undefined {
  const result = synthesizeEquivalenceGroup(findings.map((finding) => ({ finding })));
  return result.ok ? undefined : result.reason;
}

test("the fixed extra-task cap, group size and parser text limits match the policy", () => {
  expect(EQUIVALENCE_MAX_EXTRA_TASKS).toBe(2);
  expect(EQUIVALENCE_MAX_GROUP_MEMBERS).toBe(3);
  expect(EQUIVALENCE_TEXT_LIMITS).toEqual({ title: 256, explanation: 2_000, action: 512 });
});

test("origins retain every final accepted finding, including non-blocking P2/P3, with 0-based ordinals", () => {
  const p1 = claim("A1", "blocking");
  const p2 = claim("A2", "non-blocking", { severity: "P2", blocking: false });
  const p3 = claim("A3", "minor", { severity: "P3", blocking: false });
  const origins = collectEquivalenceOrigins([submission("A1", p1, p2), submission("A3", p3)]);
  expect(origins.map((origin) => ({ key: origin.key, axis: origin.axis, ordinal: origin.ordinal }))).toEqual([
    { key: "A1:0", axis: "A1", ordinal: 0 },
    { key: "A1:1", axis: "A1", ordinal: 1 },
    { key: "A3:0", axis: "A3", ordinal: 0 },
  ]);
  expect(origins[1]!.finding).toEqual(p2);
  expect(origins[2]!.finding).toEqual(p3);
  expect(origins[1]!.digest).not.toBe(origins[2]!.digest);
});

test("a surviving finding matches exactly one origin while host-only citations are excluded from the match", () => {
  const base = claim("A2", "unique");
  const origins = collectEquivalenceOrigins([submission("A2", base)]);
  const survivor = { ...base, hostConfirmation: [citation] };
  const match = matchEquivalenceOrigins(origins, [survivor]);
  expect(match.excluded).toEqual([]);
  expect(match.candidates).toHaveLength(1);
  expect(match.candidates[0]!.findingIndex).toBe(0);
  expect(match.candidates[0]!.originKeys).toEqual(["A2:0"]);
  expect(match.candidates[0]!.memberKey).toBe("A2:0");
  expect(match.candidates[0]!.finding.hostConfirmation).toEqual([citation]);
});

test("an exact provisional union over distinct axes is the only multi-origin correspondence allowed", () => {
  const left = claim("A1", "shared");
  const right = claim("A2", "shared");
  const origins = collectEquivalenceOrigins([submission("A1", left), submission("A2", right)]);
  const union = { ...left, axes: ["A2", "A1"] as ReviewAxis[] };
  const match = matchEquivalenceOrigins(origins, [union]);
  expect(match.excluded).toEqual([]);
  expect(match.candidates).toHaveLength(1);
  expect(match.candidates[0]!.originKeys).toEqual(["A1:0", "A2:0"]);
  expect(match.candidates[0]!.memberKey).toBe("A1:0+A2:0");
  expect(match.candidates[0]!.finding.axes).toEqual(["A2", "A1"]);
});

test("multi-origin matches fail closed unless original text, witness and disposition are exact", () => {
  const cases: readonly { readonly leftTitle: string; readonly rightTitle: string; readonly unionTitle: string }[] = [
    { leftTitle: "Foo", rightTitle: "foo", unionTitle: "foo" },
    { leftTitle: "Foo bar", rightTitle: "Foo  bar", unionTitle: "Foo  bar" },
    { leftTitle: "Foo bar", rightTitle: "Foo bar", unionTitle: "Foo\tbar" },
  ];
  for (const item of cases) {
    const left = claim("A1", "shape", { title: item.leftTitle, explanation: "Same.", action: "Fix." });
    const right = claim("A2", "shape", { title: item.rightTitle, explanation: "Same.", action: "Fix." });
    const origins = collectEquivalenceOrigins([submission("A1", left), submission("A2", right)]);
    const survivor = {
      ...left,
      title: item.unionTitle,
      explanation: "Same.",
      action: "Fix.",
      axes: ["A1", "A2"] as ReviewAxis[],
    };
    const match = matchEquivalenceOrigins(origins, [survivor]);
    expect(match.candidates).toEqual([]);
  }
});

test("same-axis duplicates and non-union multi-origin matches are excluded as ambiguous", () => {
  const duplicate = claim("A1", "dup");
  const sameAxis = collectEquivalenceOrigins([submission("A1", duplicate, duplicate)]);
  const sameAxisMatch = matchEquivalenceOrigins(sameAxis, [duplicate]);
  expect(sameAxisMatch.candidates).toEqual([]);
  expect(sameAxisMatch.excluded).toEqual([{ findingIndex: 0, reason: "ambiguous_match" }]);

  const left = claim("A1", "shape", { title: "Same", explanation: "Same.", action: "Fix." });
  const right = claim("A2", "shape", { title: "Same", explanation: "Same.", action: "Fix." });
  const crossAxis = collectEquivalenceOrigins([submission("A1", left), submission("A2", right)]);
  const partial = { ...left, axes: ["A1"] as ReviewAxis[] };
  const partialMatch = matchEquivalenceOrigins(crossAxis, [partial]);
  expect(partialMatch.candidates).toEqual([]);
  expect(partialMatch.excluded).toEqual([{ findingIndex: 0, reason: "ambiguous_match" }]);
});

test("one origin corresponding to two surviving findings excludes both as ambiguous_origin", () => {
  const base = claim("A2", "duplicated survivor");
  const origins = collectEquivalenceOrigins([submission("A2", base)]);
  const match = matchEquivalenceOrigins(origins, [base, { ...base }]);
  expect(match.candidates).toEqual([]);
  expect(match.excluded).toEqual([
    { findingIndex: 0, reason: "ambiguous_origin" },
    { findingIndex: 1, reason: "ambiguous_origin" },
  ]);
});

test("unmatched surviving findings, including stale or manipulated content, are not candidates", () => {
  const origin = claim("A2", "original");
  const origins = collectEquivalenceOrigins([submission("A2", origin)]);
  const match = matchEquivalenceOrigins(origins, [{ ...origin, title: "rewritten title" }, claim("A3", "unaccepted")]);
  expect(match.candidates).toEqual([]);
  expect(match.excluded).toEqual([
    { findingIndex: 0, reason: "unmatched" },
    { findingIndex: 1, reason: "unmatched" },
  ]);
});

test("eligible findings with identical witness and disposition synthesize every unique claim losslessly", () => {
  const left = claim("A1", "alpha");
  const right = claim("A2", "beta");
  const environment = setup([submission("A1", left), submission("A2", right)]);
  expect(environment.groups).toHaveLength(1);
  const group = environment.groups[0]!;
  expect(group.memberKeys).toEqual(["A1:0", "A2:0"]);
  expect(group.axes).toEqual(["A1", "A2"]);
  expect(group.severity).toBe("P1");
  expect(group.blocking).toBe(true);
  expect(group.firstFindingIndex).toBe(0);
  expect(group.synthesis.finding.title).toBe("alpha title / beta title");
  expect(group.synthesis.finding.explanation).toBe("alpha explanation\n\nbeta explanation");
  expect(group.synthesis.finding.action).toBe("alpha action\nbeta action");
  expect(group.synthesis.finding.axes).toEqual(["A1", "A2"]);
  expect(group.synthesis.finding.evidence).toEqual(left.evidence);
  expect(group.synthesis.finding.attribution).toEqual(left.attribution);
  expect(parseNativeReviewFindings([group.synthesis.finding], true)).toEqual([group.synthesis.finding]);
});

test("repeated member texts appear once and synthesis is deterministic across candidate order", () => {
  const left = claim("A1", "alpha", { explanation: "Shared explanation." });
  const right = claim("A2", "beta", { explanation: "Shared explanation." });
  const environment = setup([submission("A1", left), submission("A2", right)]);
  const group = environment.groups[0]!;
  expect(group.synthesis.finding.explanation).toBe("Shared explanation.");

  const forward = buildEquivalenceGroups(environment.match.candidates);
  const reversed = buildEquivalenceGroups([...environment.match.candidates].reverse());
  expect(reversed.groups).toEqual(forward.groups);
});

test("non-blocking P2 and P3 claims are grouped under the same rules", () => {
  for (const severity of ["P2", "P3"] as const) {
    const left = claim("A1", `${severity} alpha`, { severity, blocking: false });
    const right = claim("A2", `${severity} beta`, { severity, blocking: false });
    const environment = setup([submission("A1", left), submission("A2", right)]);
    expect(environment.groups).toHaveLength(1);
    const group = environment.groups[0]!;
    expect(group.severity).toBe(severity);
    expect(group.blocking).toBe(false);
    expect(group.synthesis.finding.blocking).toBe(false);
    expect(group.synthesis.finding.axes).toEqual(["A1", "A2"]);
  }
});

test("matching hostConfirmation is preserved once, while a mismatch or absence keeps findings separate", () => {
  const left = claim("A1", "alpha");
  const right = claim("A2", "beta");
  const origins = collectEquivalenceOrigins([submission("A1", left), submission("A2", right)]);

  const same = matchEquivalenceOrigins(origins, [
    { ...left, hostConfirmation: [citation] },
    { ...right, hostConfirmation: [citation] },
  ]);
  const sameGroup = buildEquivalenceGroups(same.candidates);
  expect(sameGroup.groups).toHaveLength(1);
  expect(sameGroup.groups[0]!.synthesis.finding.hostConfirmation).toEqual([citation]);

  const different = matchEquivalenceOrigins(origins, [
    { ...left, hostConfirmation: [citation] },
    { ...right, hostConfirmation: [otherCitation] },
  ]);
  const differentGrouping = buildEquivalenceGroups(different.candidates);
  expect(differentGrouping.groups).toEqual([]);
  expect(differentGrouping.rejected.map((entry) => entry.reason)).toEqual(["single_member", "single_member"]);

  const absent = matchEquivalenceOrigins(origins, [{ ...left, hostConfirmation: [citation] }, right]);
  expect(buildEquivalenceGroups(absent.candidates).groups).toEqual([]);
});

test("witness, severity or blocking mismatches never form one group", () => {
  const cases: readonly { readonly first: Finding; readonly second: Finding }[] = [
    {
      first: claim("A1", "alpha"),
      second: claim("A2", "beta", { ...witness("  return a + b;") }),
    },
    {
      first: claim("A1", "alpha"),
      second: claim("A2", "beta", { severity: "P2", blocking: false }),
    },
    {
      first: claim("A1", "alpha"),
      second: claim("A2", "beta", { blocking: false }),
    },
  ];
  for (const item of cases) {
    const environment = setup([submission("A1", item.first), submission("A2", item.second)]);
    expect(environment.groups).toEqual([]);
    expect(environment.grouping.rejected).toHaveLength(2);
    expect(environment.grouping.rejected.every((entry) => entry.reason === "single_member")).toBe(true);
  }
});

test("identical claims and single-axis categories are rejected without a group", () => {
  const identicalLeft = claim("A1", "same");
  const identicalRight = claim("A2", "same");
  const identical = setup([submission("A1", identicalLeft), submission("A2", identicalRight)]);
  expect(identical.groups).toEqual([]);
  expect(identical.grouping.rejected).toEqual([{ memberKeys: ["A1:0", "A2:0"], reason: "identical_claims" }]);

  const sameAxisLeft = claim("A1", "alpha");
  const sameAxisRight = claim("A1", "beta");
  const singleAxis = setup([submission("A1", sameAxisLeft, sameAxisRight)]);
  expect(singleAxis.groups).toEqual([]);
  expect(singleAxis.grouping.rejected).toEqual([{ memberKeys: ["A1:0", "A1:1"], reason: "single_axis" }]);
});

test("#69-red: two findings from one submitting axis stay single-axis when one finding carries another axis label", () => {
  const first = claim("A1", "alpha");
  const relabeled = claim("A2", "beta");
  const environment = setup([submission("A1", first, relabeled)]);
  expect(environment.origins.map((origin) => [origin.key, origin.axis])).toEqual([
    ["A1:0", "A1"],
    ["A1:1", "A1"],
  ]);
  expect(environment.match.candidates.map((candidate) => candidate.originKeys)).toEqual([["A1:0"], ["A1:1"]]);
  expect(environment.groups).toEqual([]);
  expect(environment.grouping.rejected).toEqual([{ memberKeys: ["A1:0", "A1:1"], reason: "single_axis" }]);
});

test("synthesis rejects text that would exceed parser bounds or contain control characters", () => {
  for (const field of ["title", "explanation", "action"] as const) {
    const limit = EQUIVALENCE_TEXT_LIMITS[field];
    const left = claim("A1", "alpha", { [field]: "a".repeat(limit - 1) } as Partial<Finding>);
    const right = claim("A2", "beta", { [field]: "b".repeat(limit - 1) } as Partial<Finding>);
    expect(synthesisRejection([left, right])).toBe("text_too_long");
    const environment = setup([submission("A1", left), submission("A2", right)]);
    expect(environment.groups).toEqual([]);
    expect(environment.grouping.rejected[0]!.reason).toBe("text_too_long");
  }
  const clean = claim("A1", "clean");
  const controlled = claim("A2", "controlled", { title: "bad\u0000title" });
  expect(synthesisRejection([clean, controlled])).toBe("text_control");
  expect(synthesisRejection([clean])).toBe("fewer_than_two");
});

test("pair selection uses the first member as representative and one pair per remaining member", () => {
  const left = claim("A1", "alpha");
  const middle = claim("A2", "beta");
  const right = claim("A3", "gamma");
  const environment = setup([submission("A1", left), submission("A2", middle), submission("A3", right)]);
  const plan = environment.plan();
  expect(environment.groups).toHaveLength(1);
  const group = environment.groups[0]!;
  expect(plan.batchCount).toBe(1);
  expect(plan.pairs).toHaveLength(2);
  expect(plan.pairs[0]).toMatchObject({
    groupId: group.groupId,
    pairIndex: 1,
    representativeKey: "A1:0",
    memberKey: "A2:0",
  });
  expect(plan.pairs[1]).toMatchObject({
    groupId: group.groupId,
    pairIndex: 2,
    representativeKey: "A1:0",
    memberKey: "A3:0",
  });
  expect(plan.pairs[0]!.pairId).not.toBe(plan.pairs[1]!.pairId);
});

test("a four-member group is skipped as a whole and no partial pairs are planned", () => {
  const findings = [claim("A1", "alpha"), claim("A2", "beta"), claim("A3", "gamma"), claim("A4", "delta")];
  const environment = setup([
    submission("A1", findings[0]!),
    submission("A2", findings[1]!),
    submission("A3", findings[2]!),
    submission("A4", findings[3]!),
  ]);
  expect(environment.groups).toHaveLength(1);
  const plan = environment.plan();
  expect(plan.pairs).toEqual([]);
  expect(plan.batchCount).toBe(0);
  expect(plan.skipped).toEqual([{ groupId: environment.groups[0]!.groupId, reason: "group_size" }]);
});

test("planning respects blocking, severity and original order deterministically", () => {
  const qBlockingP1 = "  return a - b;";
  const qBlockingP0 = "  return a + b;";
  const qNonBlockingP0 = "  return a * b;";
  const p1Left = claim("A1", "alpha", { ...witness(qBlockingP1), severity: "P1", blocking: true });
  const p1Right = claim("A2", "beta", { ...witness(qBlockingP1), severity: "P1", blocking: true });
  const p0Left = claim("A1", "alpha", { ...witness(qBlockingP0), severity: "P0", blocking: true });
  const p0Right = claim("A2", "beta", { ...witness(qBlockingP0), severity: "P0", blocking: true });
  const nonLeft = claim("A1", "alpha", { ...witness(qNonBlockingP0), severity: "P0", blocking: false });
  const nonRight = claim("A2", "beta", { ...witness(qNonBlockingP0), severity: "P0", blocking: false });
  const environment = setup(
    [submission("A1", p1Left, p0Left, nonLeft), submission("A2", p1Right, p0Right, nonRight)],
    [p1Left, p1Right, p0Left, p0Right, nonLeft, nonRight],
  );
  expect(environment.groups).toHaveLength(3);
  const gP1 = environment.groups.find((group) => group.memberKeys[0] === "A1:0")!;
  const gP0 = environment.groups.find((group) => group.memberKeys[0] === "A1:1")!;
  const gNon = environment.groups.find((group) => group.memberKeys[0] === "A1:2")!;
  const plan = environment.plan();
  expect(plan.pairs.map((pair) => pair.groupId)).toEqual([gP0.groupId, gP1.groupId]);
  expect(plan.pairs).toHaveLength(EQUIVALENCE_MAX_EXTRA_TASKS);
  expect(plan.skipped).toEqual([{ groupId: gNon.groupId, reason: "budget" }]);
});

test("a three-member group consumes both tasks and leaves a lower-priority group unmerged", () => {
  const qFirst = "  return a - b;";
  const qSecond = "  return a + b;";
  const first = [
    claim("A1", "alpha", { ...witness(qFirst), severity: "P1" }),
    claim("A2", "beta", { ...witness(qFirst), severity: "P1" }),
    claim("A3", "gamma", { ...witness(qFirst), severity: "P1" }),
  ];
  const second = [
    claim("A1", "alpha", { ...witness(qSecond), severity: "P2", blocking: false }),
    claim("A2", "beta", { ...witness(qSecond), severity: "P2", blocking: false }),
  ];
  const environment = setup(
    [submission("A1", first[0]!, second[0]!), submission("A2", first[1]!, second[1]!), submission("A3", first[2]!)],
    [first[0]!, first[1]!, first[2]!, second[0]!, second[1]!],
  );
  expect(environment.groups).toHaveLength(2);
  const gFirst = environment.groups.find((group) => group.memberKeys.length === 3)!;
  const gSecond = environment.groups.find((group) => group.memberKeys.length === 2)!;
  const plan = environment.plan();
  expect(plan.pairs).toHaveLength(2);
  expect(plan.pairs.every((pair) => pair.groupId === gFirst.groupId)).toBe(true);
  expect(plan.skipped).toEqual([{ groupId: gSecond.groupId, reason: "budget" }]);
});

test("two fitting groups share one batch within the two-task cap", () => {
  const qFirst = "  return a - b;";
  const qSecond = "  return a + b;";
  const firstLeft = claim("A1", "alpha", { ...witness(qFirst) });
  const firstRight = claim("A2", "beta", { ...witness(qFirst) });
  const secondLeft = claim("A1", "alpha", { ...witness(qSecond) });
  const secondRight = claim("A2", "beta", { ...witness(qSecond) });
  const environment = setup(
    [submission("A1", firstLeft, secondLeft), submission("A2", firstRight, secondRight)],
    [firstLeft, firstRight, secondLeft, secondRight],
  );
  expect(environment.groups).toHaveLength(2);
  const gFirst = environment.groups.find((group) => group.memberKeys[0] === "A1:0")!;
  const gSecond = environment.groups.find((group) => group.memberKeys[0] === "A1:1")!;
  const plan = environment.plan();
  expect(plan.batchCount).toBe(1);
  expect(plan.pairs).toHaveLength(2);
  expect(plan.pairs.map((pair) => pair.groupId)).toEqual([gFirst.groupId, gSecond.groupId]);
  expect(plan.skipped).toEqual([]);
});

test("no optional batch is planned without a remaining steering turn", () => {
  const environment = setup([submission("A1", claim("A1", "alpha")), submission("A2", claim("A2", "beta"))]);
  expect(environment.groups).toHaveLength(1);
  const plan = environment.plan(0);
  expect(plan.pairs).toEqual([]);
  expect(plan.batchCount).toBe(0);
  expect(plan.skipped).toEqual([{ groupId: environment.groups[0]!.groupId, reason: "steering" }]);
});

test("F_model and F_host are frozen separately and assignments bind the host snapshot, pair and synthesis", () => {
  const environment = setup([submission("A1", claim("A1", "alpha")), submission("A2", claim("A2", "beta"))]);
  const plan = environment.plan();
  const first = frozen(environment, plan, { modelText: MODEL_TEXT });
  const same = frozen(environment, plan, { modelText: MODEL_TEXT });
  const changedModel = frozen(environment, plan, { modelText: `${MODEL_TEXT}\n` });
  const changedHost = frozen(environment, plan, {
    hostFindings: environment.surviving.map((finding, index) =>
      index === 0 ? { ...finding, title: "changed host title" } : finding,
    ),
  });

  expect(first.snapshotDigest).toBe(same.snapshotDigest);
  expect(first.pairs.map((pair) => pair.assignment)).toEqual(same.pairs.map((pair) => pair.assignment));
  expect(changedModel.snapshotDigest).toBe(first.snapshotDigest);
  expect(changedModel.pairs.map((pair) => pair.assignment)).toEqual(first.pairs.map((pair) => pair.assignment));
  expect(changedModel.modelText).toBe(`${MODEL_TEXT}\n`);
  expect(changedHost.snapshotDigest).not.toBe(first.snapshotDigest);
  expect(changedHost.pairs[0]!.assignment).not.toBe(first.pairs[0]!.assignment);

  expect(equivalenceModelResponseMatches(first, MODEL_TEXT)).toBe(true);
  expect(equivalenceModelResponseMatches(first, `${MODEL_TEXT}\n`)).toBe(false);
  expect(equivalenceModelResponseMatches(first, " ")).toBe(false);
  expect(equivalenceModelResponseMatches(first, undefined)).toBe(false);

  const three = setup([
    submission("A1", claim("A1", "alpha")),
    submission("A2", claim("A2", "beta")),
    submission("A3", claim("A3", "gamma")),
  ]);
  const threeSnapshot = frozen(three, three.plan());
  expect(threeSnapshot.pairs).toHaveLength(2);
  expect(threeSnapshot.pairs[0]!.assignment).not.toBe(threeSnapshot.pairs[1]!.assignment);
  expect(threeSnapshot.pairs[0]!.groupId).toBe(threeSnapshot.pairs[1]!.groupId);
});

test("a fresh pair proof validates only exact snapshot, pair, assignment, field and citation evidence", () => {
  const environment = setup([submission("A1", claim("A1", "alpha")), submission("A2", claim("A2", "beta"))]);
  const snapshot = frozen(environment, environment.plan());
  const expected = expectedFor(snapshot);
  const raw = proofFor(snapshot);

  const seen: AttributionIndependentEvidence[][] = [];
  const accepted = validateEquivalenceFreshProof(raw, expected, (evidence) => {
    seen.push([...evidence]);
    return true;
  });
  expect(accepted.ok).toBe(true);
  if (accepted.ok) expect(accepted.proof.evidence).toEqual([citation]);
  expect(seen).toEqual([[citation]]);

  expect(proofRejection("{not json", expected)).toBe("format");
  expect(proofRejection({ ...raw, extra: true }, expected)).toBe("format");
  const missing = {
    snapshotDigest: raw.snapshotDigest,
    pairId: raw.pairId,
    assignment: raw.assignment,
    sameRootCause: true,
    sameImpact: true,
    sameFix: true,
    preservesClaims: true,
  };
  expect(proofRejection(missing, expected)).toBe("format");
  expect(proofRejection({ ...raw, snapshotDigest: "0".repeat(64) }, expected)).toBe("snapshot_mismatch");
  expect(proofRejection({ ...raw, pairId: "another-pair" }, expected)).toBe("pair_mismatch");
  expect(proofRejection({ ...raw, assignment: "0".repeat(64) }, expected)).toBe("digest_mismatch");
  expect(proofRejection({ ...raw, sameRootCause: false }, expected)).toBe("field_false");
  expect(proofRejection({ ...raw, sameFix: false }, expected)).toBe("field_false");
  expect(proofRejection({ ...raw, evidence: [{ ...citation, quote: "see the message body" }] }, expected)).toBe(
    "placeholder",
  );
  expect(proofRejection({ ...raw, evidence: [{ ...citation, startLine: 0 }] }, expected)).toBe("evidence_invalid");
  expect(proofRejection({ ...raw, evidence: [] }, expected)).toBe("evidence_invalid");
  expect(proofRejection(raw, expected, () => false)).toBe("citations_unverified");
});

test("all required fresh pairs must confirm the same snapshot; no proof confirms a different pair", () => {
  const environment = setup([
    submission("A1", claim("A1", "alpha")),
    submission("A2", claim("A2", "beta")),
    submission("A3", claim("A3", "gamma")),
  ]);
  const snapshot = frozen(environment, environment.plan());
  const group = environment.groups[0]!;
  expect(snapshot.pairs).toHaveLength(2);

  const confirmed = confirmEquivalenceProofs(snapshot, [proofFor(snapshot, 0), proofFor(snapshot, 1)], () => true);
  expect(confirmed).toEqual({ confirmed: true, confirmedGroupIds: [group.groupId], rejections: [] });

  const oneRejected = confirmEquivalenceProofs(
    snapshot,
    [proofFor(snapshot, 0), proofFor(snapshot, 1, { sameRootCause: false })],
    () => true,
  );
  expect(oneRejected.confirmed).toBe(false);
  expect(oneRejected.confirmedGroupIds).toEqual([]);
  expect(oneRejected.rejections).toContainEqual({
    pairId: snapshot.pairs[1]!.pairId,
    groupId: group.groupId,
    reason: "field_false",
  });

  const missing = confirmEquivalenceProofs(snapshot, [proofFor(snapshot, 0)], () => true);
  expect(missing.confirmed).toBe(false);
  expect(missing.confirmedGroupIds).toEqual([]);
  expect(missing.rejections).toContainEqual({
    pairId: snapshot.pairs[1]!.pairId,
    groupId: group.groupId,
    reason: "missing",
  });

  const duplicate = confirmEquivalenceProofs(
    snapshot,
    [proofFor(snapshot, 0), proofFor(snapshot, 0), proofFor(snapshot, 1)],
    () => true,
  );
  expect(duplicate.confirmed).toBe(false);
  expect(duplicate.rejections.some((entry) => entry.reason === "duplicate")).toBe(true);

  const unexpected = confirmEquivalenceProofs(
    snapshot,
    [proofFor(snapshot, 0), proofFor(snapshot, 1), { ...proofFor(snapshot, 0), pairId: "unexpected" }],
    () => true,
  );
  expect(unexpected.confirmed).toBe(false);
  expect(unexpected.rejections.some((entry) => entry.reason === "unexpected")).toBe(true);

  const wrongSnapshot = confirmEquivalenceProofs(
    snapshot,
    [proofFor(snapshot, 0, { snapshotDigest: "0".repeat(64) }), proofFor(snapshot, 1)],
    () => true,
  );
  expect(wrongSnapshot.confirmed).toBe(false);
  expect(wrongSnapshot.rejections).toContainEqual({
    pairId: snapshot.pairs[0]!.pairId,
    groupId: group.groupId,
    reason: "snapshot_mismatch",
  });

  const unverified = confirmEquivalenceProofs(snapshot, [proofFor(snapshot, 0), proofFor(snapshot, 1)], () => false);
  expect(unverified.confirmed).toBe(false);
});

test("proofs cannot confirm a different pair by reusing another pair's assignment or snapshot", () => {
  const environment = setup([
    submission("A1", claim("A1", "alpha")),
    submission("A2", claim("A2", "beta")),
    submission("A3", claim("A3", "gamma")),
  ]);
  const snapshot = frozen(environment, environment.plan());
  const group = environment.groups[0]!;
  const crossed = { ...proofFor(snapshot, 0), pairId: snapshot.pairs[1]!.pairId };
  const confirmed = confirmEquivalenceProofs(snapshot, [crossed], () => true);
  expect(confirmed.confirmed).toBe(false);
  expect(confirmed.confirmedGroupIds).toEqual([]);
  expect(confirmed.rejections).toContainEqual({
    pairId: snapshot.pairs[0]!.pairId,
    groupId: group.groupId,
    reason: "missing",
  });
  expect(confirmed.rejections).toContainEqual({
    pairId: snapshot.pairs[1]!.pairId,
    groupId: group.groupId,
    reason: "digest_mismatch",
  });
});

test("multiple selected groups are all-or-nothing within one frozen snapshot", () => {
  const qFirst = "  return a - b;";
  const qSecond = "  return a + b;";
  const firstLeft = claim("A1", "alpha", { ...witness(qFirst) });
  const firstRight = claim("A2", "beta", { ...witness(qFirst) });
  const secondLeft = claim("A1", "alpha", { ...witness(qSecond) });
  const secondRight = claim("A2", "beta", { ...witness(qSecond) });
  const environment = setup(
    [submission("A1", firstLeft, secondLeft), submission("A2", firstRight, secondRight)],
    [firstLeft, firstRight, secondLeft, secondRight],
  );
  const snapshot = frozen(environment, environment.plan());
  expect(snapshot.pairs).toHaveLength(2);
  const groupIds = snapshot.groupIds;

  const partial = confirmEquivalenceProofs(snapshot, [proofFor(snapshot, 0)], () => true);
  expect(partial.confirmed).toBe(false);
  expect(partial.confirmedGroupIds).toEqual([]);

  const complete = confirmEquivalenceProofs(snapshot, [proofFor(snapshot, 0), proofFor(snapshot, 1)], () => true);
  expect(complete.confirmed).toBe(true);
  expect(complete.confirmedGroupIds).toEqual(groupIds);
});

test("a confirmed replacement replaces the group at its earliest position and preserves every other finding", () => {
  const groupLeft = claim("A1", "alpha");
  const other = claim("A4", "other", { ...witness("  return a * b;"), severity: "P2", blocking: false });
  const groupRight = claim("A2", "beta");
  const environment = setup(
    [submission("A1", groupLeft), submission("A2", groupRight), submission("A4", other)],
    [groupLeft, other, groupRight],
  );
  expect(environment.groups).toHaveLength(1);
  const group = environment.groups[0]!;
  const snapshot = frozen(environment, environment.plan());
  const confirmation = confirmEquivalenceProofs(snapshot, [proofFor(snapshot, 0)], () => true);
  expect(confirmation.confirmed).toBe(true);

  const replacement = applyEquivalenceConfirmation(snapshot, environment.groups, confirmation);
  expect(replacement.replaced).toBe(true);
  expect(replacement.fallback).toBeNull();
  expect(replacement.findings).toHaveLength(2);
  expect(replacement.findings[0]).toEqual(group.synthesis.finding);
  expect(replacement.findings[1]).toEqual(other);
  expect(parseNativeReviewFindings(replacement.findings, true)).toEqual(replacement.findings);
  expect(Object.keys(replacement.findings[0]!).sort()).toEqual([
    "action",
    "attribution",
    "axes",
    "blocking",
    "evidence",
    "explanation",
    "severity",
    "title",
  ]);

  const mapping = replacement.mapping;
  expect(mapping.find((entry) => entry.kind === "synthesized")).toMatchObject({
    outputIndex: 0,
    originalIndices: [0, 2],
    memberKeys: ["A1:0", "A2:0"],
  });
  expect(mapping.find((entry) => entry.kind === "unchanged")).toMatchObject({
    outputIndex: 1,
    originalIndices: [1],
  });
  expect(mapping.flatMap((entry) => entry.originalIndices).sort((left, right) => left - right)).toEqual([0, 1, 2]);
  expect(snapshot.hostFindings).toEqual([groupLeft, other, groupRight]);

  const synthesizedTitle = (replacement.findings[0] as { readonly title: string }).title;
  expect(synthesizedTitle).toContain("alpha title");
  expect(synthesizedTitle).toContain("beta title");
});

test("interleaved confirmed groups replace at their first positions while preserving the remaining order", () => {
  const qFirst = "  return a - b;";
  const qSecond = "  return a + b;";
  const firstLeft = claim("A1", "alpha", { ...witness(qFirst) });
  const secondLeft = claim("A1", "alpha", { ...witness(qSecond) });
  const firstRight = claim("A2", "beta", { ...witness(qFirst) });
  const secondRight = claim("A2", "beta", { ...witness(qSecond) });
  const environment = setup(
    [submission("A1", firstLeft, secondLeft), submission("A2", firstRight, secondRight)],
    [firstLeft, secondLeft, firstRight, secondRight],
  );
  expect(environment.groups).toHaveLength(2);
  const snapshot = frozen(environment, environment.plan());
  const confirmation = confirmEquivalenceProofs(snapshot, [proofFor(snapshot, 0), proofFor(snapshot, 1)], () => true);
  expect(confirmation.confirmed).toBe(true);
  const replacement = applyEquivalenceConfirmation(snapshot, environment.groups, confirmation);
  expect(replacement.replaced).toBe(true);
  expect(replacement.findings).toHaveLength(2);
  const firstGroup = environment.groups.find((group) => group.firstFindingIndex === 0)!;
  const secondGroup = environment.groups.find((group) => group.firstFindingIndex === 1)!;
  expect(replacement.findings[0]).toEqual(firstGroup.synthesis.finding);
  expect(replacement.findings[1]).toEqual(secondGroup.synthesis.finding);
  expect(replacement.mapping).toHaveLength(2);
  expect(replacement.mapping[0]!.originalIndices).toEqual([0, 2]);
  expect(replacement.mapping[1]!.originalIndices).toEqual([1, 3]);
});

test("a single rejected pair keeps the frozen v2 host output unchanged without partial consolidation", () => {
  const environment = setup([
    submission("A1", claim("A1", "alpha")),
    submission("A2", claim("A2", "beta")),
    submission("A3", claim("A3", "gamma")),
  ]);
  const snapshot = frozen(environment, environment.plan());
  const original = snapshot.hostFindings.slice();
  const confirmation = confirmEquivalenceProofs(
    snapshot,
    [proofFor(snapshot, 0), proofFor(snapshot, 1, { assignment: "0".repeat(64) })],
    () => true,
  );
  expect(confirmation.confirmed).toBe(false);

  const replacement = applyEquivalenceConfirmation(snapshot, environment.groups, confirmation);
  expect(replacement.replaced).toBe(false);
  expect(replacement.fallback).toBe("not_confirmed");
  expect(replacement.findings).toEqual(original);
  expect(replacement.mapping.every((entry) => entry.kind === "unchanged")).toBe(true);
  expect(snapshot.hostFindings).toEqual(original);
});

test("replacement falls back to the original when confirmation or the frozen host snapshot does not match", () => {
  const environment = setup([submission("A1", claim("A1", "alpha")), submission("A2", claim("A2", "beta"))]);
  const snapshot = frozen(environment, environment.plan());
  const group = environment.groups[0]!;
  const confirmed: EquivalenceConfirmation = {
    confirmed: true,
    confirmedGroupIds: [group.groupId],
    rejections: [],
  };

  const mismatchedConfirmation = applyEquivalenceConfirmation(snapshot, environment.groups, {
    ...confirmed,
    confirmedGroupIds: ["another-group"],
  });
  expect(mismatchedConfirmation.replaced).toBe(false);
  expect(mismatchedConfirmation.fallback).toBe("confirmation_mismatch");
  expect(mismatchedConfirmation.findings).toEqual(snapshot.hostFindings);

  const tamperedGroup: EquivalenceGroup = {
    ...group,
    members: group.members.map((member, index) =>
      index === 1 ? { ...member, finding: claim("A2", "tampered") } : member,
    ),
  };
  const mismatchedHost = applyEquivalenceConfirmation(snapshot, [tamperedGroup], confirmed);
  expect(mismatchedHost.replaced).toBe(false);
  expect(mismatchedHost.fallback).toBe("snapshot_mismatch");
  expect(mismatchedHost.findings).toEqual(snapshot.hostFindings);
});
