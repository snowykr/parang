import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  checkNativeReviewAnalysis,
  type NativeReviewAnalysis,
  parseNativeReviewAnalysis,
} from "../src/review/analysis.js";
import {
  type AttributionContext,
  type AttributionDecision,
  type AttributionIndependentAttestation,
  type AttributionIndependentEvidence,
  attributionWitnessDigest,
} from "../src/review/attribution.js";
import {
  type AttributionCandidateFailure,
  AttributionGateError,
  AttributionMetadataError,
  attributionCandidateKey,
  attributionConfirmationKeys,
  attributionConfirmations,
  attributionFailures,
  attributionWitnesses,
  checkAdjudicationRestoration,
  classifyAttributionCandidates,
  confirmedHostConfirmations,
  eligibleAttributionSteering,
  finalizeAttributionAnalysis,
  independentConfirmationDecision,
  independentConfirmationTargets,
  matchAttributionCorrection,
  parseReviewAttributionMetadataArgument,
  rebuildAttributionNarratives,
  sameAttributionAnalysis,
  validateReviewAttributionMetadata,
} from "../src/review/attribution-gate.js";
import { parseReviewExecutionDiagnostics, ReviewDiagnosticsObserver } from "../src/runtime/gjc-review-diagnostics.js";
import { REVIEW_CONFIG_EXIT_CODE } from "../src/runtime/gjc-review-policy.js";
import { emptySteeringSummary, REVIEW_STEERING_REASONS, steeringMessages } from "../src/runtime/gjc-review-steering.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MERGE_BASE = "c".repeat(40);
const AXES = ["A1", "A2", "A3", "A4", "A5", "A6"] as const;
type Axis = (typeof AXES)[number];

interface EvidenceFixture {
  readonly revision: "head" | "base";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

interface AttributionFixture {
  readonly trigger: string;
  readonly before: string;
  readonly after: string;
  readonly causalPath: string;
  readonly anchors: readonly {
    readonly revision: "head" | "mergeBase";
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly quote: string;
  }[];
}

function evidenceValue(index: number): EvidenceFixture {
  return {
    revision: "head",
    path: `src/app${index}.ts`,
    startLine: index + 2,
    endLine: index + 2,
    quote: `line-${index}`,
  };
}

function attributionValue(index: number): AttributionFixture {
  return {
    trigger: `Caller passes the failing input to app${index}.`,
    before: `The guard rejected the failing input before app${index}.`,
    after: `The pull request removes the guard before app${index}.`,
    causalPath: `The changed guard reaches the cited failure in app${index}.`,
    anchors: [
      {
        revision: "head",
        path: `src/app${index}.ts`,
        startLine: index + 2,
        endLine: index + 2,
        quote: `line-${index}`,
      },
    ],
  };
}

interface FindingOverrides {
  readonly title?: string;
  readonly explanation?: string;
  readonly action?: string;
  readonly severity?: "P0" | "P1" | "P2" | "P3";
  readonly blocking?: boolean;
  readonly axes?: readonly Axis[];
  readonly evidence?: EvidenceFixture;
  readonly attribution?: AttributionFixture;
}

function findingValue(index: number, overrides: FindingOverrides = {}): Record<string, unknown> {
  return {
    severity: overrides.severity ?? "P2",
    title: overrides.title ?? `Finding ${index}`,
    explanation: overrides.explanation ?? `Explanation ${index}.`,
    action: overrides.action ?? `Action ${index}.`,
    blocking: overrides.blocking ?? false,
    axes: overrides.axes ?? ["A2"],
    evidence: overrides.evidence ?? evidenceValue(index),
    attribution: overrides.attribution ?? attributionValue(index),
  };
}

function rawAnalysis(
  findings: readonly Record<string, unknown>[],
  narrative = "Initial summary mentions every candidate.",
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    headSha: HEAD,
    baseSha: BASE,
    verdict: "APPROVED",
    summary: narrative,
    findings,
    verification: [`Initial verification mentions candidates.`],
    limitations: [`Initial limitation mentions candidates.`],
    axes: Object.fromEntries(
      AXES.map((axis) => [axis, { verdict: "APPROVED", coverage: `Initial coverage for ${axis}.` }]),
    ),
  };
}

function parseAnalysis(findings: readonly Record<string, unknown>[], narrative?: string): NativeReviewAnalysis {
  const checked = checkNativeReviewAnalysis(JSON.stringify(rawAnalysis(findings, narrative)), HEAD, BASE);
  if ("error" in checked) throw checked.error;
  return checked.analysis;
}

function decision(kind: AttributionDecision["kind"]): AttributionDecision {
  return {
    kind,
    reason:
      kind === "introduced_or_worsened"
        ? "changed_witness_matches_failure_site"
        : kind === "pre_existing"
          ? "failure_site_present_on_admitted_base"
          : "missing_causal_anchor",
  };
}

function decisions(...kinds: AttributionDecision["kind"][]): AttributionDecision[] {
  return kinds.map(decision);
}

function contextFor(signal?: AbortSignal): AttributionContext {
  return {
    cwd: ".",
    repositoryId: "repository-fixture",
    headSha: HEAD,
    baseSha: BASE,
    mergeBaseSha: MERGE_BASE,
    signal: signal ?? new AbortController().signal,
  };
}

function expectGateError(action: () => void, code: AttributionGateError["code"]): void {
  let error: unknown;
  try {
    action();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(AttributionGateError);
  expect((error as AttributionGateError).code).toBe(code);
}

// The host metadata argument contains only the four pinned fields. cwd and signal
// must be constructed by the review process, never accepted through argv.
test("review attribution metadata requires exactly the four pinned host fields", () => {
  const metadata = { repositoryId: "R_fixture", headSha: HEAD, baseSha: BASE, mergeBaseSha: MERGE_BASE };
  expect(parseReviewAttributionMetadataArgument(JSON.stringify(metadata))).toEqual(metadata);
  expect(validateReviewAttributionMetadata({ ...metadata, headSha: HEAD.toUpperCase() })).toEqual({
    ...metadata,
    headSha: HEAD.toUpperCase(),
  });
  for (const raw of [
    undefined,
    "",
    "not-json",
    "[]",
    JSON.stringify({ repositoryId: "R_fixture", headSha: HEAD, baseSha: BASE }),
    JSON.stringify({ ...metadata, cwd: "/tmp/checkout" }),
    JSON.stringify({ ...metadata, signal: "ignored" }),
    JSON.stringify({ ...metadata, extra: true }),
    JSON.stringify({ ...metadata, repositoryId: " " }),
    JSON.stringify({ ...metadata, repositoryId: "repo\nname" }),
    JSON.stringify({ ...metadata, repositoryId: "r".repeat(513) }),
    JSON.stringify({ ...metadata, headSha: "a".repeat(39) }),
    JSON.stringify({ ...metadata, baseSha: "g".repeat(40) }),
    JSON.stringify({ ...metadata, mergeBaseSha: "c".repeat(64) }),
    JSON.stringify({ ...metadata, headSha: HEAD, baseSha: BASE, mergeBaseSha: "d".repeat(64) }),
    JSON.stringify({ ...metadata, repositoryId: "r".repeat(4_096) }),
  ]) {
    let error: unknown;
    try {
      parseReviewAttributionMetadataArgument(raw);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AttributionMetadataError);
  }
  expect(() => validateReviewAttributionMetadata(null)).toThrow(AttributionMetadataError);
  expect(() => validateReviewAttributionMetadata([metadata])).toThrow(AttributionMetadataError);
});

// A filtered result must not leak removed finding prose through summary, axis,
// verification or limitation text, and must rederive every verdict.
test("filtering removes pre-existing and unproven findings and regenerates every narrative", () => {
  const analysis = parseAnalysis(
    [
      findingValue(0, {
        title: "SURVIVING-TITLE",
        explanation: "SURVIVING-EXPLANATION",
        blocking: true,
        axes: ["A2"],
      }),
      findingValue(1, {
        title: "REMOVED-PREEXISTING-TITLE",
        explanation: "REMOVED-PREEXISTING-EXPLANATION",
        blocking: true,
        axes: ["A3"],
      }),
      findingValue(2, {
        title: "REMOVED-UNPROVEN-TITLE",
        explanation: "REMOVED-UNPROVEN-EXPLANATION",
        blocking: false,
        axes: ["A4"],
      }),
    ],
    "Initial summary mentions REMOVED-PREEXISTING-TITLE and REMOVED-UNPROVEN-TITLE.",
  );
  const finalized = finalizeAttributionAnalysis(
    analysis,
    decisions("introduced_or_worsened", "pre_existing", "attribution_unproven"),
  );
  expect(finalized.removed).toBe(2);
  expect(finalized.text).not.toBeNull();
  expect(finalized.failures.map((failure) => failure.index)).toEqual([1, 2]);
  const rendered = finalized.text!;
  const checked = checkNativeReviewAnalysis(rendered, HEAD, BASE);
  if ("error" in checked) throw checked.error;
  expect(checked.analysis).toEqual(finalized.analysis);
  expect(checked.analysis.verdict).toBe("CHANGES_REQUESTED");
  expect(checked.analysis.findings).toHaveLength(1);
  expect(checked.analysis.findings[0]!.title).toBe("SURVIVING-TITLE");
  expect(checked.analysis.axes.A2.verdict).toBe("CHANGES_REQUESTED");
  for (const axis of ["A1", "A3", "A4", "A5", "A6"] as const)
    expect(checked.analysis.axes[axis].verdict).toBe("APPROVED");
  const serialized = JSON.stringify(checked.analysis);
  for (const removed of [
    "REMOVED-PREEXISTING-TITLE",
    "REMOVED-PREEXISTING-EXPLANATION",
    "REMOVED-UNPROVEN-TITLE",
    "REMOVED-UNPROVEN-EXPLANATION",
    "Initial summary",
    "Initial coverage",
    "Initial verification",
    "Initial limitation",
  ])
    expect(serialized).not.toContain(removed);
  expect(checked.analysis.summary).toContain("SURVIVING-TITLE");
  expect(checked.analysis.axes.A2.coverage).toContain("SURVIVING-TITLE");
  expect(checked.analysis.verification.length).toBeGreaterThan(0);
  expect(checked.analysis.limitations.length).toBeGreaterThan(0);
});

// If every finding is removed, approval needs the existing required evidence
// check. Missing evidence or a throwing check must fail closed.
test("all-filtered approval requires required evidence verification", () => {
  const analysis = parseAnalysis(
    [
      findingValue(0, {
        title: "REMOVED-TITLE",
        explanation: "REMOVED-EXPLANATION",
        blocking: true,
        axes: ["A2"],
      }),
    ],
    "Initial summary mentions REMOVED-TITLE and REMOVED-EXPLANATION.",
  );
  expectGateError(
    () => finalizeAttributionAnalysis(analysis, decisions("pre_existing")),
    "required_evidence_unverified",
  );
  expect(() =>
    finalizeAttributionAnalysis(analysis, decisions("attribution_unproven"), {
      assertRequiredEvidence: () => {
        throw new Error("required review evidence is incomplete");
      },
    }),
  ).toThrow("required review evidence is incomplete");

  let requiredCalls = 0;
  const finalized = finalizeAttributionAnalysis(analysis, decisions("pre_existing"), {
    assertRequiredEvidence: () => {
      requiredCalls += 1;
    },
  });
  expect(requiredCalls).toBe(1);
  expect(finalized.analysis.verdict).toBe("APPROVED");
  expect(finalized.analysis.findings).toEqual([]);
  for (const axis of AXES) expect(finalized.analysis.axes[axis].verdict).toBe("APPROVED");
  const serialized = JSON.stringify(finalized.analysis);
  expect(serialized).not.toContain("REMOVED-TITLE");
  expect(serialized).not.toContain("REMOVED-EXPLANATION");
  expect(serialized).not.toContain("Initial summary");
  const checked = checkNativeReviewAnalysis(finalized.text!, HEAD, BASE);
  if ("error" in checked) throw checked.error;
  expect(checked.analysis).toEqual(finalized.analysis);
});

test("no failures leave the checked analysis untouched and validate decision shape", () => {
  const analysis = parseAnalysis([findingValue(0, { title: "Kept" })]);
  let hook = 0;
  const unchanged = finalizeAttributionAnalysis(analysis, decisions("introduced_or_worsened"), {
    assertRequiredEvidence: () => {
      hook += 1;
    },
  });
  expect(unchanged.analysis).toBe(analysis);
  expect(unchanged.text).toBeNull();
  expect(unchanged.removed).toBe(0);
  expect(hook).toBe(0);

  expectGateError(() => finalizeAttributionAnalysis(analysis, []), "invalid_decisions");
  expectGateError(
    () => finalizeAttributionAnalysis(analysis, [{ kind: "unknown", reason: "x" } as unknown as AttributionDecision]),
    "invalid_decisions",
  );
  expectGateError(
    () => attributionFailures(analysis, [{ kind: "introduced_or_worsened", reason: "" }]),
    "invalid_decisions",
  );
});

// Attribution repair is narrower than the existing result/citation repair. Only
// the failed candidate's evidence/attribution witness may change or disappear.
test("bounded attribution corrections allow witness changes and withdrawal only for failed candidates", () => {
  const base = [
    findingValue(0, { title: "Failed candidate", blocking: true, axes: ["A2"] }),
    findingValue(1, { title: "Passing blocking candidate", blocking: true, axes: ["A3"] }),
    findingValue(2, { title: "Passing minor candidate", blocking: false, axes: ["A4"] }),
  ];
  const previous = parseAnalysis(base);

  const strengthened = parseAnalysis([
    findingValue(0, {
      title: "Failed candidate",
      blocking: true,
      axes: ["A2"],
      evidence: { ...evidenceValue(0), path: "src/caller.ts", startLine: 9, endLine: 9, quote: "caller()" },
      attribution: {
        ...attributionValue(0),
        anchors: [
          {
            revision: "mergeBase",
            path: "src/caller.ts",
            startLine: 4,
            endLine: 4,
            quote: "oldCaller()",
          },
        ],
      },
    }),
    base[1]!,
    base[2]!,
  ]);
  expect(matchAttributionCorrection(previous, strengthened, [0])).toEqual({ ok: true, withdrawnIndices: [] });

  const withdrawn = parseAnalysis([base[2]!, base[1]!]);
  expect(matchAttributionCorrection(previous, withdrawn, [0])).toEqual({ ok: true, withdrawnIndices: [0] });

  const unchanged = parseAnalysis(base);
  expect(matchAttributionCorrection(previous, unchanged, [0])).toEqual({ ok: true, withdrawnIndices: [] });
});

test("unrelated changes, withdrawals and new candidates are rejected during attribution repair", () => {
  const base = [
    findingValue(0, { title: "Failed candidate", blocking: true, axes: ["A2"] }),
    findingValue(1, { title: "Passing blocking candidate", blocking: true, axes: ["A3"] }),
    findingValue(2, { title: "Passing minor candidate", blocking: false, axes: ["A4"] }),
  ];
  const previous = parseAnalysis(base);

  const added = parseAnalysis([...base, findingValue(3, { title: "New candidate" })]);
  expect(matchAttributionCorrection(previous, added, [0])).toEqual({
    ok: false,
    reason: "new_or_changed_candidate",
  });

  const changedOther = parseAnalysis([
    base[0]!,
    findingValue(1, {
      title: "Passing blocking candidate",
      blocking: true,
      axes: ["A3"],
      evidence: { ...evidenceValue(1), quote: "changed-citation" },
    }),
    base[2]!,
  ]);
  expect(matchAttributionCorrection(previous, changedOther, [0])).toEqual({
    ok: false,
    reason: "unrelated_finding_changed",
  });

  const withdrewOther = parseAnalysis([base[0]!, base[2]!]);
  expect(matchAttributionCorrection(previous, withdrewOther, [0])).toEqual({
    ok: false,
    reason: "unrelated_finding_withdrawn",
  });

  const changedIdentity = parseAnalysis([
    findingValue(0, { title: "Different candidate", blocking: true, axes: ["A2"] }),
    base[1]!,
    base[2]!,
  ]);
  expect(matchAttributionCorrection(previous, changedIdentity, [0])).toEqual({
    ok: false,
    reason: "new_or_changed_candidate",
  });

  expectGateError(() => matchAttributionCorrection(previous, previous, [3]), "invalid_correction_indices");
});

test("duplicate candidate keys consume exact and unique matches one-to-one and report withdrawn indices", () => {
  const duplicate = (witnessIndex: number) =>
    findingValue(witnessIndex, {
      title: "Duplicate candidate",
      explanation: "Shared explanation.",
      action: "Shared action.",
      severity: "P1",
      blocking: false,
      axes: ["A2"],
    });
  const single = (witnessIndex: number) =>
    findingValue(witnessIndex, {
      title: "Single candidate",
      explanation: "Single explanation.",
      action: "Single action.",
      blocking: true,
      axes: ["A3"],
    });

  const previousMixed = parseAnalysis([duplicate(0), duplicate(1)]);
  const nextKeepsNonEligible = parseAnalysis([duplicate(1)]);
  expect(matchAttributionCorrection(previousMixed, nextKeepsNonEligible, [0])).toEqual({
    ok: true,
    withdrawnIndices: [0],
  });

  // The same correction with the duplicates in the opposite order tracks the
  // reordered original index rather than the candidate key.
  const reorderedPrevious = parseAnalysis([duplicate(1), duplicate(0)]);
  expect(matchAttributionCorrection(reorderedPrevious, parseAnalysis([duplicate(1)]), [1])).toEqual({
    ok: true,
    withdrawnIndices: [1],
  });

  const previousDuplicates = parseAnalysis([duplicate(0), duplicate(1)]);
  expect(matchAttributionCorrection(previousDuplicates, parseAnalysis([duplicate(1)]), [0, 1])).toEqual({
    ok: true,
    withdrawnIndices: [0],
  });

  // One modified duplicate against two prior matches is ambiguous and fails closed.
  expect(matchAttributionCorrection(previousDuplicates, parseAnalysis([duplicate(2)]), [0, 1])).toEqual({
    ok: false,
    reason: "new_or_changed_candidate",
  });

  // Withdrawing every eligible duplicate is an explicit N:0 withdrawal.
  expect(matchAttributionCorrection(previousDuplicates, parseAnalysis([]), [0, 1])).toEqual({
    ok: true,
    withdrawnIndices: [0, 1],
  });

  // Withdrawing the non-eligible duplicate still fails closed.
  expect(matchAttributionCorrection(previousMixed, parseAnalysis([duplicate(0)]), [0])).toEqual({
    ok: false,
    reason: "unrelated_finding_withdrawn",
  });

  // Withdrawing only duplicate pre-existing candidates leaves a single unproven
  // candidate's unique 1:1 witness correction legitimate.
  const previousLegitimate = parseAnalysis([duplicate(0), duplicate(1), single(2)]);
  expect(matchAttributionCorrection(previousLegitimate, parseAnalysis([single(5)]), [0, 1, 2])).toEqual({
    ok: true,
    withdrawnIndices: [0, 1],
  });
  expect(matchAttributionCorrection(previousLegitimate, parseAnalysis([duplicate(1), single(5)]), [0, 1, 2])).toEqual({
    ok: true,
    withdrawnIndices: [0],
  });
});

// A failed duplicate candidate must not copy a fixed peer's exact witness to
// borrow its independent confirmation; reordering and unique witnesses remain valid.
test("duplicate witness transfer is rejected regardless of axes order", () => {
  const duplicate = (witnessIndex: number, axes: readonly Axis[] = ["A2"]) =>
    findingValue(witnessIndex, {
      title: "Duplicate candidate",
      explanation: "Shared explanation.",
      action: "Shared action.",
      severity: "P1",
      blocking: false,
      axes,
    });

  const previous = parseAnalysis([duplicate(0), duplicate(1)]);
  expect(matchAttributionCorrection(previous, parseAnalysis([duplicate(0), duplicate(0)]), [1]).ok).toBe(false);

  const reordered = parseAnalysis([duplicate(1), duplicate(0)]);
  expect(matchAttributionCorrection(previous, reordered, [1])).toEqual({ ok: true, withdrawnIndices: [] });

  const uniqueReplacement = parseAnalysis([duplicate(0), duplicate(2)]);
  expect(matchAttributionCorrection(previous, uniqueReplacement, [1])).toEqual({ ok: true, withdrawnIndices: [] });

  const multiAxis = parseAnalysis([duplicate(0, ["A2", "A3"]), duplicate(1, ["A2", "A3"])]);
  const axesOrderCopy = parseAnalysis([duplicate(0, ["A2", "A3"]), duplicate(0, ["A3", "A2"])]);
  expect(matchAttributionCorrection(multiAxis, axesOrderCopy, [1]).ok).toBe(false);
});

test("candidate keys track the same candidate across witness changes but not identity changes", () => {
  const base = findingValue(0, { title: "Stable candidate", blocking: true, axes: ["A2"] });
  const original = parseAnalysis([base]);
  const strengthened = parseAnalysis([
    findingValue(0, {
      title: "Stable candidate",
      blocking: true,
      axes: ["A2"],
      evidence: { ...evidenceValue(0), path: "src/other.ts", quote: "different" },
      attribution: { ...attributionValue(0), causalPath: "A different strengthened causal path." },
    }),
  ]);
  const changed = parseAnalysis([findingValue(0, { title: "Renamed candidate", blocking: true, axes: ["A2"] })]);
  expect(attributionCandidateKey(original.findings[0]!)).toBe(attributionCandidateKey(strengthened.findings[0]!));
  expect(attributionCandidateKey(original.findings[0]!)).not.toBe(attributionCandidateKey(changed.findings[0]!));

  const failures = attributionFailures(original, decisions("attribution_unproven"));
  expect(failures).toHaveLength(1);
  expect(failures[0]!.key).toBe(attributionCandidateKey(original.findings[0]!));
  const steered = new Set([failures[0]!.key]);
  expect(eligibleAttributionSteering(failures, steered)).toEqual([]);
  expect(eligibleAttributionSteering(failures, new Set())).toEqual(failures);

  const mapping = attributionWitnesses(original);
  expect(mapping).toHaveLength(1);
  expect(mapping[0]!.evidence).toEqual(original.findings[0]!.evidence);
  expect(mapping[0]!.attribution).toEqual(original.findings[0]!.attribution);
});

// Whole-snapshot failures propagate instead of becoming per-candidate unproven
// decisions, and independent counter-evidence verification sees only the checked result.
test("attribution classification propagates cancellation and invokes independent verification first", async () => {
  const analysis = parseAnalysis([findingValue(0, { title: "Candidate" })]);
  const aborted = new AbortController();
  aborted.abort(new Error("cancelled"));
  let seen: NativeReviewAnalysis | undefined;
  let calls = 0;
  await expect(
    classifyAttributionCandidates(analysis, contextFor(aborted.signal), {
      assertIndependentCounterEvidence: (value) => {
        calls += 1;
        seen = value;
      },
    }),
  ).rejects.toThrow();
  expect(calls).toBe(1);
  expect(seen).toBe(analysis);

  let secondCalls = 0;
  await expect(
    classifyAttributionCandidates(analysis, contextFor(), {
      budget: { maxGitCommands: 0 },
      assertIndependentCounterEvidence: () => {
        secondCalls += 1;
      },
    }),
  ).rejects.toThrow();
  expect(secondCalls).toBe(1);
});

test("rebuilding after a bounded withdrawal removes withdrawn prose and rechecks approval evidence", () => {
  const surviving = parseAnalysis(
    [findingValue(0, { title: "SURVIVING-TITLE", explanation: "SURVIVING-EXPLANATION", blocking: false })],
    "Old summary still names WITHDRAWN-SECRET-TITLE and WITHDRAWN-SECRET-EXPLANATION.",
  );
  let requiredCalls = 0;
  const rebuilt = rebuildAttributionNarratives(surviving, {
    assertRequiredEvidence: () => {
      requiredCalls += 1;
    },
  });
  expect(requiredCalls).toBe(1);
  expect(rebuilt.verdict).toBe("APPROVED");
  const serialized = JSON.stringify(rebuilt);
  expect(serialized).not.toContain("WITHDRAWN-SECRET-TITLE");
  expect(serialized).not.toContain("WITHDRAWN-SECRET-EXPLANATION");
  expect(serialized).not.toContain("Old summary");
  expect(rebuilt.summary).toContain("SURVIVING-TITLE");
  expect(rebuilt.axes.A2.coverage).toContain("SURVIVING-TITLE");
});

test("attribution steering is a distinct fixed diagnostic reason with a bounded message", () => {
  expect(REVIEW_STEERING_REASONS).toContain("attribution");
  expect(emptySteeringSummary().byReason.attribution).toBe(0);

  const message = steeringMessages.attribution([
    { index: 0, kind: "pre_existing", reason: "failure_site_present_on_admitted_base" },
    { index: 2, kind: "attribution_unproven", reason: "missing_causal_anchor" },
  ]);
  expect(message).toStartWith("[Parang review host] ");
  expect(message).toContain("findings[0] as pre_existing (failure_site_present_on_admitted_base)");
  expect(message).toContain("findings[2] as attribution_unproven (missing_causal_anchor)");
  expect(message).toContain("only attribution correction");
  expect(message).toContain("same finding");
  expect(message).toContain("do not add findings");
  expect(message).toContain("do not change any other finding or its witness");
  expect(message).toContain("full corrected JSON object as your final message");

  const observer = new ReviewDiagnosticsObserver(() => {});
  const summary = emptySteeringSummary();
  summary.turns = 1;
  summary.byReason.attribution = 1;
  observer.setSteering(summary);
  expect(parseReviewExecutionDiagnostics(observer.snapshot()).steering).toEqual(summary);
});

// The production CLI rejects missing or malformed metadata before reading the
// prompt or starting the SDK session.
test("review process CLI requires the attribution metadata argument", async () => {
  const entry = fileURLToPath(new URL("../src/runtime/gjc-review-process.ts", import.meta.url));
  const run = async (args: readonly string[]) => {
    const child = Bun.spawn([process.execPath, entry, ...args], {
      cwd: tmpdir(),
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  };
  const missing = await run(["review-low", tmpdir()]);
  expect(missing.exitCode).toBe(REVIEW_CONFIG_EXIT_CODE);
  expect(missing.stdout).toBe("");
  expect(missing.stderr).toContain("attribution metadata");
  const malformed = await run(["review-low", tmpdir(), "not-json"]);
  expect(malformed.exitCode).toBe(REVIEW_CONFIG_EXIT_CODE);
  expect(malformed.stdout).toBe("");
  expect(malformed.stderr).toContain("not valid JSON");
  const extra = await run([
    "review-low",
    tmpdir(),
    JSON.stringify({ repositoryId: "R_fixture", headSha: HEAD, baseSha: BASE, mergeBaseSha: MERGE_BASE }),
    "extra",
  ]);
  expect(extra.exitCode).toBe(REVIEW_CONFIG_EXIT_CODE);
  expect(extra.stdout).toBe("");
  expect(extra.stderr).toContain("attribution metadata");
});

test("#75-review: filtering an unproven-only blocker cannot hand off an approval", () => {
  const unprovenOnly = parseAnalysis([findingValue(0, { title: "Unproven blocker", blocking: true, axes: ["A2"] })]);
  expect(() =>
    finalizeAttributionAnalysis(unprovenOnly, decisions("attribution_unproven"), {
      assertRequiredEvidence: () => {},
    }),
  ).toThrow(AttributionGateError);

  const mixed = parseAnalysis([
    findingValue(0, { title: "Pre-existing blocker", blocking: true, axes: ["A2"] }),
    findingValue(1, { title: "Unproven blocker", blocking: true, axes: ["A3"] }),
  ]);
  expect(() =>
    finalizeAttributionAnalysis(mixed, decisions("pre_existing", "attribution_unproven"), {
      assertRequiredEvidence: () => {},
    }),
  ).toThrow(AttributionGateError);
});

test("#75-review: adjudication restoration allows only the requested candidate change", () => {
  const other = findingValue(1, { title: "Other candidate", blocking: false, axes: ["A3"] });
  const dismissed = parseAnalysis([other]);
  const restoredCandidate = findingValue(0, { title: "Requested candidate", blocking: true, axes: ["A2"] });
  const restored = parseAnalysis([restoredCandidate, other]);
  expect(
    checkAdjudicationRestoration(dismissed, restored, ["A2:1"], [{ candidate: "A2:1", findingIndex: 0 }], []),
  ).toBe(true);

  // A downgraded candidate restored to the reported disposition is also only a restoration.
  const downgraded = parseAnalysis([
    findingValue(0, { title: "Requested candidate", blocking: false, severity: "P2", axes: ["A2"] }),
    other,
  ]);
  expect(
    checkAdjudicationRestoration(
      downgraded,
      restored,
      ["A2:1"],
      [{ candidate: "A2:1", findingIndex: 0 }],
      [{ candidate: "A2:1", findingIndex: 0 }],
    ),
  ).toBe(true);

  const unrelatedChanges: readonly [string, NativeReviewAnalysis][] = [
    ["a changed unrelated finding", parseAnalysis([restoredCandidate, { ...other, title: "Changed other" }])],
    ["a withdrawn unrelated finding", parseAnalysis([restoredCandidate])],
    ["an added unrelated finding", parseAnalysis([restoredCandidate, other, findingValue(2)])],
  ];
  for (const [name, next] of unrelatedChanges) {
    expect(
      checkAdjudicationRestoration(dismissed, next, ["A2:1"], [{ candidate: "A2:1", findingIndex: 0 }], []),
      name,
    ).toBe(false);
  }
  expect(
    checkAdjudicationRestoration(dismissed, restored, ["A2:1"], [{ candidate: "A2:2", findingIndex: 0 }], []),
  ).toBe(false);
  expect(checkAdjudicationRestoration(dismissed, restored, ["A2:1"], [], [])).toBe(false);
  expect(
    checkAdjudicationRestoration(
      downgraded,
      restored,
      ["A2:1"],
      [{ candidate: "A2:1", findingIndex: 0 }],
      [
        { candidate: "A2:1", findingIndex: 0 },
        { candidate: "A2:1", findingIndex: 1 },
      ],
    ),
  ).toBe(false);
});

test("#75-review: only non-consequential unproven exclusions may approve after required evidence", () => {
  const minorUnproven = parseAnalysis([findingValue(0, { title: "Minor unproven", blocking: false, severity: "P2" })]);
  let requiredCalls = 0;
  const finalized = finalizeAttributionAnalysis(minorUnproven, decisions("attribution_unproven"), {
    assertRequiredEvidence: () => {
      requiredCalls += 1;
    },
  });
  expect(requiredCalls).toBe(1);
  expect(finalized.analysis.verdict).toBe("APPROVED");
  expect(finalized.analysis.findings).toEqual([]);

  const severeUnproven = parseAnalysis([
    findingValue(0, { title: "Severe unproven", blocking: false, severity: "P1" }),
  ]);
  expect(() =>
    finalizeAttributionAnalysis(severeUnproven, decisions("attribution_unproven"), {
      assertRequiredEvidence: () => {},
    }),
  ).toThrow(AttributionGateError);
});

test("independent confirmation requests bind only required failures to exact witness digests", () => {
  const analysis = parseAnalysis([
    findingValue(0, { title: "Needs confirmation" }),
    findingValue(1, { title: "Needs quote repair" }),
  ]);
  const witnesses = attributionWitnesses(analysis);
  const digests = witnesses.map((witness) => attributionWitnessDigest(witness));
  expect(digests.every((digest) => /^[a-f0-9]{64}$/.test(digest))).toBe(true);
  const failures: readonly AttributionCandidateFailure[] = [
    {
      index: 0,
      key: attributionCandidateKey(analysis.findings[0]!),
      kind: "attribution_unproven",
      reason: "independent_confirmation_required",
    },
    {
      index: 1,
      key: attributionCandidateKey(analysis.findings[1]!),
      kind: "attribution_unproven",
      reason: "evidence_quote_mismatch",
    },
  ];
  const targets = independentConfirmationTargets(analysis, failures);
  expect(targets).toEqual([{ index: 0, key: failures[0]!.key, digest: digests[0]! }]);

  const evidence: readonly AttributionIndependentEvidence[] = [
    { revision: "head", path: "src/caller.ts", startLine: 2, endLine: 2, quote: "caller()" },
  ];
  const context = contextFor();
  const checks = new Map<
    string,
    { outcome: "confirmed" | "refuted"; evidence: readonly AttributionIndependentEvidence[] }
  >([[digests[0]!, { outcome: "confirmed", evidence }]]);
  const confirmations = attributionConfirmations(context, analysis, attributionConfirmationKeys(targets), (digest) =>
    checks.get(digest),
  );
  expect(confirmations[0]).toEqual({
    witnessDigest: digests[0]!,
    repositoryId: context.repositoryId,
    headSha: context.headSha,
    baseSha: context.baseSha,
    mergeBaseSha: context.mergeBaseSha,
    outcome: "confirmed",
    evidence,
  });
  expect(confirmations[1]).toBeUndefined();
});

// A correction may replace only the failed candidate's witness, but a peer's
// independently confirmed digest must not transfer to another candidate that
// copies that witness verbatim.
test("attribution correction isolation: a corrected candidate cannot inherit a peer's independent confirmation by copying its witness", () => {
  const base = [
    findingValue(0, { title: "Candidate A", blocking: true, axes: ["A2"] }),
    findingValue(1, { title: "Candidate B", blocking: true, axes: ["A3"] }),
  ];
  const previous = parseAnalysis(base);
  const failures: readonly AttributionCandidateFailure[] = [
    {
      index: 0,
      key: attributionCandidateKey(previous.findings[0]!),
      kind: "attribution_unproven",
      reason: "independent_confirmation_required",
    },
    {
      index: 1,
      key: attributionCandidateKey(previous.findings[1]!),
      kind: "attribution_unproven",
      reason: "evidence_quote_mismatch",
    },
  ];
  const targets = independentConfirmationTargets(previous, failures);
  const digestA = attributionWitnessDigest(attributionWitnesses(previous)[0]!);
  expect(targets).toEqual([{ index: 0, key: attributionCandidateKey(previous.findings[0]!), digest: digestA }]);
  const registered = attributionConfirmationKeys(targets);

  const corrected = parseAnalysis([
    base[0]!,
    findingValue(1, {
      title: "Candidate B",
      blocking: true,
      axes: ["A3"],
      evidence: evidenceValue(0),
      attribution: attributionValue(0),
    }),
  ]);
  expect(matchAttributionCorrection(previous, corrected, [1])).toEqual({ ok: true, withdrawnIndices: [] });
  const correctedWitnesses = attributionWitnesses(corrected);
  expect(attributionWitnessDigest(correctedWitnesses[1]!)).toBe(digestA);

  const evidence: readonly AttributionIndependentEvidence[] = [
    { revision: "head", path: "src/app0.ts", startLine: 2, endLine: 2, quote: "line-0" },
  ];
  const confirmations = attributionConfirmations(contextFor(), corrected, registered, (digest) =>
    registered.has(digest) ? { outcome: "confirmed" as const, evidence } : undefined,
  );
  expect(confirmations[0]).toEqual({
    witnessDigest: digestA,
    repositoryId: "repository-fixture",
    headSha: HEAD,
    baseSha: BASE,
    mergeBaseSha: MERGE_BASE,
    outcome: "confirmed",
    evidence,
  });
  expect(confirmations[1]).toBeUndefined();
});

test("attribution confirmation reuse fails closed for ambiguous digests and refuted checks on other keys", () => {
  const sharedEvidence = evidenceValue(0);
  const sharedAttribution = attributionValue(0);
  const collision = parseAnalysis([
    findingValue(0, { title: "Candidate A", blocking: true, axes: ["A2"] }),
    findingValue(1, {
      title: "Candidate B",
      blocking: true,
      axes: ["A3"],
      evidence: sharedEvidence,
      attribution: sharedAttribution,
    }),
  ]);
  const collisionFailures: readonly AttributionCandidateFailure[] = [
    {
      index: 0,
      key: attributionCandidateKey(collision.findings[0]!),
      kind: "attribution_unproven",
      reason: "independent_confirmation_required",
    },
    {
      index: 1,
      key: attributionCandidateKey(collision.findings[1]!),
      kind: "attribution_unproven",
      reason: "independent_confirmation_required",
    },
  ];
  const collisionTargets = independentConfirmationTargets(collision, collisionFailures);
  expect(collisionTargets).toHaveLength(2);
  expect(collisionTargets[0]!.digest).toBe(collisionTargets[1]!.digest);
  expect(collisionTargets[0]!.key).not.toBe(collisionTargets[1]!.key);
  const collisionKeys = attributionConfirmationKeys(collisionTargets);
  const collisionDigest = collisionTargets[0]!.digest;
  expect(collisionKeys.get(collisionDigest)).toBeNull();
  const evidence: readonly AttributionIndependentEvidence[] = [
    { revision: "head", path: "src/app0.ts", startLine: 2, endLine: 2, quote: "line-0" },
  ];
  const ambiguous = attributionConfirmations(contextFor(), collision, collisionKeys, (digest) =>
    digest === collisionDigest ? { outcome: "confirmed" as const, evidence } : undefined,
  );
  expect(ambiguous).toEqual([undefined, undefined]);

  const base = [
    findingValue(0, { title: "Candidate A", blocking: true, axes: ["A2"] }),
    findingValue(1, { title: "Candidate B", blocking: true, axes: ["A3"] }),
  ];
  const previous = parseAnalysis(base);
  const digestA = attributionWitnessDigest(attributionWitnesses(previous)[0]!);
  const registeredA = attributionConfirmationKeys(
    independentConfirmationTargets(previous, [
      {
        index: 0,
        key: attributionCandidateKey(previous.findings[0]!),
        kind: "attribution_unproven",
        reason: "independent_confirmation_required",
      },
    ]),
  );
  const copied = parseAnalysis([
    base[0]!,
    findingValue(1, {
      title: "Candidate B",
      blocking: true,
      axes: ["A3"],
      evidence: evidenceValue(0),
      attribution: attributionValue(0),
    }),
  ]);
  const refuted = attributionConfirmations(contextFor(), copied, registeredA, (digest) =>
    digest === digestA ? { outcome: "refuted" as const, evidence } : undefined,
  );
  expect(refuted[0]?.outcome).toBe("refuted");
  expect(refuted[1]).toBeUndefined();

  const reordered = parseAnalysis([
    findingValue(1, {
      title: "Candidate B",
      blocking: true,
      axes: ["A3"],
      evidence: evidenceValue(0),
      attribution: attributionValue(0),
    }),
    base[0]!,
  ]);
  expect(matchAttributionCorrection(previous, reordered, [1])).toEqual({ ok: true, withdrawnIndices: [] });
  const reorderedConfirmations = attributionConfirmations(contextFor(), reordered, registeredA, (digest) =>
    digest === digestA ? { outcome: "confirmed" as const, evidence } : undefined,
  );
  expect(reorderedConfirmations[0]).toBeUndefined();
  expect(reorderedConfirmations[1]?.outcome).toBe("confirmed");
});

test("host confirmation evidence is carried only by independently confirmed survivors", () => {
  const confirmed: AttributionDecision = {
    kind: "introduced_or_worsened",
    reason: "independent_causal_witness_confirmed",
  };
  const mechanical: AttributionDecision = { kind: "introduced_or_worsened", reason: "failure_site_introduced" };
  const recovered: AttributionDecision = { kind: "pre_existing", reason: "independent_confirmation_refuted" };
  expect(independentConfirmationDecision(confirmed)).toBe(true);
  expect(independentConfirmationDecision(mechanical)).toBe(false);
  expect(independentConfirmationDecision(recovered)).toBe(false);

  const evidence: readonly AttributionIndependentEvidence[] = [
    { revision: "head", path: "src/lib.ts", startLine: 2, endLine: 2, quote: "return value!.trim();" },
  ];
  const context = contextFor();
  const attestation: AttributionIndependentAttestation = {
    witnessDigest: "d".repeat(64),
    repositoryId: context.repositoryId,
    headSha: context.headSha,
    baseSha: context.baseSha,
    mergeBaseSha: context.mergeBaseSha,
    outcome: "confirmed",
    evidence,
  };
  expect(confirmedHostConfirmations([confirmed, mechanical], [attestation, attestation])).toEqual([
    evidence,
    undefined,
  ]);
  expect(() => confirmedHostConfirmations([confirmed], [undefined])).toThrow(AttributionGateError);
});

test("confirmation waiting is bound to an exactly unchanged checked analysis", () => {
  const original = parseAnalysis([findingValue(0, { title: "Stable candidate" })]);
  expect(sameAttributionAnalysis(original, parseAnalysis([findingValue(0, { title: "Stable candidate" })]))).toBe(true);
  const changedWitness = parseAnalysis([
    findingValue(0, {
      title: "Stable candidate",
      evidence: { ...evidenceValue(0), path: "src/caller.ts", quote: "caller()" },
    }),
  ]);
  expect(sameAttributionAnalysis(original, changedWitness)).toBe(false);
  expect(
    sameAttributionAnalysis(original, parseAnalysis([findingValue(0, { title: "Stable candidate" })], "Other")),
  ).toBe(false);

  // A model submission cannot smuggle the host-only confirmation field.
  const raw = rawAnalysis([{ ...findingValue(0, { title: "Stable candidate" }), hostConfirmation: [] }]);
  const checked = checkNativeReviewAnalysis(JSON.stringify(raw), HEAD, BASE);
  expect("error" in checked).toBe(true);
  if ("error" in checked) expect(checked.error.path).toBe("findings[0].hostConfirmation");
});

test("verified host confirmations are attached only and revalidated before handoff", () => {
  const evidence: readonly AttributionIndependentEvidence[] = [
    { revision: "head", path: "src/lib.ts", startLine: 2, endLine: 2, quote: "return value!.trim();" },
  ];
  const context = contextFor();
  const attestationFor = (
    witnessDigest: string,
    citations: readonly AttributionIndependentEvidence[] = evidence,
  ): AttributionIndependentAttestation => ({
    witnessDigest,
    repositoryId: context.repositoryId,
    headSha: context.headSha,
    baseSha: context.baseSha,
    mergeBaseSha: context.mergeBaseSha,
    outcome: "confirmed",
    evidence: citations,
  });

  const confirmedAnalysis = parseAnalysis([
    findingValue(0, { title: "Confirmed blocker", blocking: true, axes: ["A2"] }),
  ]);
  const confirmedDecisions: readonly AttributionDecision[] = [
    { kind: "introduced_or_worsened", reason: "independent_causal_witness_confirmed" },
  ];
  const confirmedAttestation = attestationFor(attributionWitnessDigest(attributionWitnesses(confirmedAnalysis)[0]!));
  let requiredCalls = 0;
  const finalized = finalizeAttributionAnalysis(confirmedAnalysis, confirmedDecisions, {
    hostConfirmations: confirmedHostConfirmations(confirmedDecisions, [confirmedAttestation]),
    assertRequiredEvidence: () => {
      requiredCalls += 1;
    },
  });
  expect(finalized.text).not.toBeNull();
  const parsed = parseNativeReviewAnalysis(finalized.text!, HEAD, BASE);
  // No finding was filtered: only hostConfirmation is added, narratives stay intact.
  expect(parsed.summary).toBe(confirmedAnalysis.summary);
  expect(parsed.verification).toEqual(confirmedAnalysis.verification);
  const { hostConfirmation, ...rest } = parsed.findings[0]!;
  expect(hostConfirmation).toEqual(evidence);
  expect(rest).toEqual(confirmedAnalysis.findings[0]!);
  expectGateError(
    () =>
      finalizeAttributionAnalysis(confirmedAnalysis, confirmedDecisions, {
        assertRequiredEvidence: () => {},
      }),
    "invalid_decisions",
  );

  const rebuilt = rebuildAttributionNarratives(confirmedAnalysis, {
    hostConfirmations: confirmedHostConfirmations(confirmedDecisions, [confirmedAttestation]),
    assertRequiredEvidence: () => {},
  });
  expect(rebuilt.findings[0]!.hostConfirmation).toEqual(evidence);
  expect(rebuilt.summary).not.toBe(confirmedAnalysis.summary);

  const mixed = parseAnalysis([
    findingValue(0, { title: "Confirmed survivor", blocking: true, axes: ["A2"] }),
    findingValue(1, { title: "Pre-existing removed", blocking: true, axes: ["A3"] }),
  ]);
  const mixedDecisions: readonly AttributionDecision[] = [
    { kind: "introduced_or_worsened", reason: "independent_causal_witness_confirmed" },
    { kind: "pre_existing", reason: "failure_site_present_on_admitted_base" },
  ];
  const filtered = finalizeAttributionAnalysis(mixed, mixedDecisions, {
    hostConfirmations: confirmedHostConfirmations(mixedDecisions, [
      attestationFor(attributionWitnessDigest(attributionWitnesses(mixed)[0]!)),
      undefined,
    ]),
    assertRequiredEvidence: () => {},
  });
  const parsedFiltered = parseNativeReviewAnalysis(filtered.text!, HEAD, BASE);
  expect(parsedFiltered.findings.map((finding) => finding.title)).toEqual(["Confirmed survivor"]);
  expect(parsedFiltered.findings[0]!.hostConfirmation).toEqual(evidence);
  expect(parsedFiltered.summary).not.toContain("Pre-existing removed");

  const unverifiedDecisions: readonly AttributionDecision[] = [
    { kind: "introduced_or_worsened", reason: "independent_causal_witness_confirmed" },
  ];
  const overLongEvidence = [0, 1, 2, 3, 4].map((index) => ({
    ...evidence[0]!,
    quote: `line-${index}`,
  }));
  expectGateError(
    () =>
      finalizeAttributionAnalysis(confirmedAnalysis, unverifiedDecisions, {
        hostConfirmations: confirmedHostConfirmations(unverifiedDecisions, [
          attestationFor("d".repeat(64), overLongEvidence),
        ]),
        assertRequiredEvidence: () => {},
      }),
    "regenerated_result_invalid",
  );

  const oversized = { ...confirmedAnalysis, summary: "x".repeat(66_000) } as NativeReviewAnalysis;
  expectGateError(
    () =>
      finalizeAttributionAnalysis(oversized, unverifiedDecisions, {
        hostConfirmations: confirmedHostConfirmations(unverifiedDecisions, [attestationFor("d".repeat(64))]),
        assertRequiredEvidence: () => {},
      }),
    "regenerated_result_invalid",
  );
  expect(requiredCalls).toBe(0);
});
