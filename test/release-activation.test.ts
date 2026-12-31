// Proposed pre-switch activation preflight contract (runbook step 0, before step 1):
//
//   bun scripts/release/activation.ts --mode <v4/off|v4/equivalence-v1>
//     --commit <40-hex> --tree <40-hex> --runtime-digest <64-hex>
//     --record <file> --report <file> --approval <file>
//
// The target flags are the actual build being switched to; the files are the
// qualification and activation evidence. Exit 0 prints one JSON receipt to stdout
// (kind "review-activation-receipt", mode, commit, tree, runtimeDigest,
// reportSha256, activationApprovalId). Exit 1 refuses with
// "activation: refused: ..." on stderr naming the missing or mismatched binding
// and prints no receipt. The command only reads its inputs and starts no switch.
//
// record: { kind: "review-qualification-activation-record", schemaVersion: 1,
//   mode, commit, tree, runtimeDigest, reportSha256, activationApprovalId }
// report: { kind: "review-qualification-report", schemaVersion: 1,
//   mode, commit, tree, runtimeDigest, model: "review-luna", qualified: true,
//   evaluation: { policyVersions: [{ policySha: <report commit>, version: "v2-candidate" }],
//     fixtures: MaterializedFixture[], runs: RunRecord[], adjudications: RunAdjudication[] } }
//   Each run in `runs` must also record the binding observed by the runner for that execution:
//   policyHeadSha (checkout HEAD), policyDigest (Git tree digest of the checkout, never the runtime
//   digest), runtimeDigest (worker-reported runtime policy binding digest), policyMode (observed
//   fixed review policy mode), and preset (the Luna operational preset "review-low"; the model
//   label "review-luna" is separate). Every run must match the report commit, tree, runtimeDigest
//   and mode, and preset must be "review-low"; a missing or mismatched per-run binding, including
//   reusing runs observed under v4/off after rewriting every envelope to v4/equivalence-v1, is refused.
//   reportSha256 is the lowercase SHA-256 of the report file's raw UTF-8 bytes.
//   `evaluation` is the exact scoring input passed to scoreEvaluation(). Its fixtures must match
//   the built-in EVALUATION_FIXTURES specs and include every qualification-required fixture
//   (qualification "required", requiresCoverageExplanation, or qualificationAudit); every run and
//   adjudication must use the report commit as policySha. Preflight always scores with the standard
//   minimumRepeats of 3 (a report cannot lower it), recomputes scoreEvaluation(), and requires the
//   single v2-candidate policy to be non-evaluation-only with qualification.passed === true.
//   Preflight refuses exit 1 when the evaluation is absent, empty, malformed, unadjudicated,
//   failed, missing a required fixture/repeat, bound to another policy or labels, or recomputes
//   below qualification; scoreEvaluation() configuration errors are refusals, not crashes.
//   Fixture changedRanges must match the runner-computed Git diff as a range set regardless of
//   array order; omitted, extra, duplicate, mutated, or unchanged-line/file ranges are refused.
//   qualified: true alone is never sufficient.
// approval: { kind: "review-activation-approval", schemaVersion: 1,
//   approvalId, decision: "approved", mode, commit, tree, runtimeDigest,
//   reportSha256 }
// Approval is a separate approved decision bound to the same report and build;
// an activationApprovalId string in the record alone is not approval.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFixtureRepository,
  EVALUATION_FIXTURES,
  type EvalFixtureSpec,
  type MaterializedFixture,
} from "../scripts/review-eval/fixtures.js";
import {
  type PolicyVersionSpec,
  type RunAdjudication,
  type RunRecord,
  scoreEvaluation,
} from "../scripts/review-eval/scoring.js";
import { REVIEW_AXES } from "../src/review/axes.js";

const root = join(import.meta.dir, "..");
const script = join(root, "scripts", "release", "activation.ts");
const scratch = mkdtempSync(join(tmpdir(), "parang-activation-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const MODES = ["v4/off", "v4/equivalence-v1"] as const;
type Mode = (typeof MODES)[number];

const COMMIT = "1".repeat(40);
const TREE = "2".repeat(40);
const DIGEST = "3".repeat(64);
const OTHER_COMMIT = "4".repeat(40);
const OTHER_TREE = "5".repeat(40);
const OTHER_DIGEST = "6".repeat(64);
const MODEL = "review-luna";
const REVIEW_PRESET = "review-low";
const OTHER_PRESET = "review-high";
const APPROVAL_ID = "activation-approval-2026-12-31-01";

interface Target {
  mode: string;
  commit: string;
  tree: string;
  runtimeDigest: string;
}

const BASE_TARGET: Target = { mode: MODES[0], commit: COMMIT, tree: TREE, runtimeDigest: DIGEST };
const targetFor = (mode: Mode): Target => ({ ...BASE_TARGET, mode });
const targetWith = (field: keyof Target, value: string): Target => ({ ...BASE_TARGET, [field]: value });

interface Docs {
  record: Record<string, unknown>;
  report: string;
  approval: Record<string, unknown>;
}

interface DocOptions {
  mode?: string;
  commit?: string;
  tree?: string;
  runtimeDigest?: string;
  approvalId?: string;
  model?: string;
  qualified?: boolean;
  recordPatch?: Record<string, unknown>;
  reportPatch?: Record<string, unknown>;
  approvalPatch?: Record<string, unknown>;
  reportText?: string;
  reportSha256?: string;
  evaluation?: unknown;
  omitRecordFields?: readonly string[];
  omitReportFields?: readonly string[];
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const POLICY_VERSION = "v2-candidate" as const;
const MINIMUM_REPEATS = 3;
const SOLE_ROUTE_FIXTURE_ID = "fx_7c1a9e";
const WRONG_TARGET_FIXTURE_ID = "fx_9e42d7";
const COVERAGE_FIXTURE_ID = "fx_72fc8b";

interface RunnerObservedBinding {
  /** Actual checkout HEAD observed for the run. */
  readonly policyHeadSha: string;
  /** Git tree digest of the actual checkout; never the runtime binding digest. */
  readonly policyDigest: string;
  /** Runtime policy binding digest reported by the checkout worker response. */
  readonly runtimeDigest: string;
  /** Fixed review policy mode observed for the run. */
  readonly policyMode: Mode;
  /** Luna operational preset; separate from the report model label "review-luna". */
  readonly preset: string;
}

type QualificationRunRecord = RunRecord & RunnerObservedBinding;

type QualificationEvaluationInput = {
  policyVersions: PolicyVersionSpec[];
  fixtures: MaterializedFixture[];
  runs: QualificationRunRecord[];
  adjudications: RunAdjudication[];
};

let baseQualificationEvaluation: QualificationEvaluationInput | undefined;

function fixtureHeadRange(fixture: MaterializedFixture): MaterializedFixture["changedRanges"][number] {
  const range = fixture.changedRanges.find((entry) => entry.revision === "head");
  if (range === undefined) throw new Error(`missing head changed range for ${fixture.fixtureId}`);
  return range;
}

function fixtureSpecFor(fixture: MaterializedFixture): EvalFixtureSpec {
  const spec = EVALUATION_FIXTURES.find((entry) => entry.id === fixture.fixtureId);
  if (spec === undefined) throw new Error(`missing fixture spec for ${fixture.fixtureId}`);
  return spec;
}

function fixtureQuote(fixture: MaterializedFixture, range: MaterializedFixture["changedRanges"][number]): string {
  const lines = fixtureSpecFor(fixture).files.head[range.path]?.split("\n");
  if (lines === undefined) throw new Error(`missing head file ${range.path} for ${fixture.fixtureId}`);
  const quote = lines.slice(range.startLine - 1, range.endLine).join("\n");
  if (!quote.trim()) throw new Error(`empty quote for ${fixture.fixtureId}:${range.path}`);
  return quote.slice(0, 1_500);
}

function findingFor(
  label: MaterializedFixture["labels"]["expectedFindings"][number],
  range: MaterializedFixture["changedRanges"][number],
  quote: string,
): Record<string, unknown> {
  const evidence = {
    revision: "head",
    path: range.path,
    startLine: range.startLine,
    endLine: range.endLine,
    quote,
  };
  return {
    severity: "P2",
    title: `Confirmed ${label.labelId}`,
    explanation: `The changed fixture source confirms ${label.labelId}.`,
    action: "Restore the expected behavior in the changed source.",
    blocking: label.mustBlock,
    axes: [label.axesAnyOf[0] ?? "A6"],
    evidence,
    attribution: {
      trigger: "A supported user path reaches the changed source.",
      before: "The previous revision produced the expected behavior.",
      after: "The changed revision drops the expected behavior.",
      causalPath: "The changed source line causes the observed behavior.",
      anchors: [evidence],
    },
  };
}

function reviewResultFor(
  fixture: MaterializedFixture,
  findings: readonly Record<string, unknown>[],
): Record<string, unknown> {
  const blocking = findings.some((finding) => finding.blocking === true);
  const axes = Object.fromEntries(
    REVIEW_AXES.map((axis) => {
      const axisBlocked = findings.some(
        (finding) => finding.blocking === true && Array.isArray(finding.axes) && finding.axes.includes(axis),
      );
      const concreteCoverage = fixture.labels.requiresCoverageExplanation
        ? `A6: inspected ${fixture.modelInput.title}. ${fixture.modelInput.body} ${fixture.labels.notes}`
        : null;
      return [
        axis,
        {
          verdict: axisBlocked ? "CHANGES_REQUESTED" : "APPROVED",
          coverage:
            axis === "A6" && concreteCoverage !== null
              ? concreteCoverage
              : `${axis}: inspected the changed source and its consumers.`,
        },
      ];
    }),
  );
  return {
    schemaVersion: 2,
    headSha: fixture.headSha,
    baseSha: fixture.baseSha,
    verdict: blocking ? "CHANGES_REQUESTED" : "APPROVED",
    summary: "Reviewed the admitted source tree.",
    findings,
    verification: ["Inspected the admitted source; did not execute PR code."],
    limitations: [],
    axes,
  };
}

function passingResultFor(fixture: MaterializedFixture): Record<string, unknown> {
  const range = fixtureHeadRange(fixture);
  const quote = fixtureQuote(fixture, range);
  return reviewResultFor(
    fixture,
    fixture.labels.expectedFindings.map((label) => findingFor(label, range, quote)),
  );
}

function buildQualificationEvaluation(
  fixtures: readonly MaterializedFixture[],
  mode: Mode = MODES[0],
): QualificationEvaluationInput {
  const runs: QualificationRunRecord[] = [];
  const adjudications: RunAdjudication[] = [];
  for (const fixture of fixtures) {
    for (let repeat = 1; repeat <= MINIMUM_REPEATS; repeat += 1) {
      runs.push({
        policySha: COMMIT,
        policyHeadSha: COMMIT,
        policyDigest: TREE,
        runtimeDigest: DIGEST,
        policyMode: mode,
        preset: REVIEW_PRESET,
        fixtureId: fixture.fixtureId,
        repeat,
        status: "completed",
        result: passingResultFor(fixture),
      });
      adjudications.push({
        policySha: COMMIT,
        fixtureId: fixture.fixtureId,
        repeat,
        findings: fixture.labels.expectedFindings.map((label, findingIndex) => ({
          findingIndex,
          labelId: label.labelId,
        })),
        ...(fixture.labels.requiresCoverageExplanation ? { coverageExplained: true } : {}),
      });
    }
  }
  return {
    policyVersions: [{ policySha: COMMIT, version: POLICY_VERSION }],
    fixtures: [...fixtures],
    runs,
    adjudications,
  };
}

function bindPolicySha(evaluation: QualificationEvaluationInput, policySha: string): QualificationEvaluationInput {
  if (
    evaluation.policyVersions.every((spec) => spec.policySha === policySha) &&
    evaluation.runs.every((run) => run.policySha === policySha) &&
    evaluation.adjudications.every((entry) => entry.policySha === policySha)
  )
    return evaluation;
  return {
    ...evaluation,
    policyVersions: evaluation.policyVersions.map((spec) => ({ ...spec, policySha })),
    runs: evaluation.runs.map((run) => ({ ...run, policySha })),
    adjudications: evaluation.adjudications.map((entry) => ({ ...entry, policySha })),
  };
}

function qualificationEvidence(policySha: string = COMMIT, mode: Mode = MODES[0]): QualificationEvaluationInput {
  if (baseQualificationEvaluation === undefined) throw new Error("qualification fixtures were not materialized");
  const bound = bindPolicySha(structuredClone(baseQualificationEvaluation), policySha);
  return { ...bound, runs: bound.runs.map((run) => ({ ...run, policyMode: mode })) };
}

function evaluationWith(patch: (evaluation: QualificationEvaluationInput) => void): QualificationEvaluationInput {
  const evaluation = qualificationEvidence();
  patch(evaluation);
  return evaluation;
}

function requireFixture(evaluation: QualificationEvaluationInput, fixtureId: string): MaterializedFixture {
  const fixture = evaluation.fixtures.find((entry) => entry.fixtureId === fixtureId);
  if (fixture === undefined) throw new Error(`missing fixture ${fixtureId}`);
  return fixture;
}

function runIndexOf(evaluation: QualificationEvaluationInput, fixtureId: string, repeat: number): number {
  const index = evaluation.runs.findIndex((run) => run.fixtureId === fixtureId && run.repeat === repeat);
  if (index < 0) throw new Error(`missing run ${fixtureId}:${repeat}`);
  return index;
}

function omitRunField(run: QualificationRunRecord, field: keyof RunnerObservedBinding): QualificationRunRecord {
  const copy: Record<string, unknown> = { ...run };
  delete copy[field];
  return copy as unknown as QualificationRunRecord;
}

function adjudicationIndexOf(evaluation: QualificationEvaluationInput, fixtureId: string, repeat: number): number {
  const index = evaluation.adjudications.findIndex((entry) => entry.fixtureId === fixtureId && entry.repeat === repeat);
  if (index < 0) throw new Error(`missing adjudication ${fixtureId}:${repeat}`);
  return index;
}

type ChangedRange = MaterializedFixture["changedRanges"][number];

function changedRangeKey(range: ChangedRange): string {
  return `${range.revision}\u0000${range.path}\u0000${range.startLine}\u0000${range.endLine}`;
}

function evaluationWithFixtureRanges(
  fixtureId: string,
  rewrite: (ranges: readonly ChangedRange[], fixture: MaterializedFixture) => readonly ChangedRange[],
): QualificationEvaluationInput {
  return evaluationWith((entry) => {
    entry.fixtures = entry.fixtures.map((fixture) =>
      fixture.fixtureId === fixtureId
        ? { ...fixture, changedRanges: rewrite(fixture.changedRanges, fixture) }
        : fixture,
    );
  });
}

function nonAnchorRangeIndex(
  fixture: MaterializedFixture,
  select: (fixture: MaterializedFixture, range: ChangedRange) => boolean = () => true,
): number {
  const anchorKey = changedRangeKey(fixtureHeadRange(fixture));
  const index = fixture.changedRanges.findIndex(
    (range) => changedRangeKey(range) !== anchorKey && select(fixture, range),
  );
  if (index < 0) throw new Error(`missing non-anchor changed range for ${fixture.fixtureId}`);
  return index;
}

beforeAll(() => {
  const fixtureRoot = join(scratch, "fixtures");
  const qualificationFixtures = EVALUATION_FIXTURES.filter(
    (spec) =>
      spec.labels.qualification === "required" ||
      spec.labels.requiresCoverageExplanation ||
      spec.labels.qualificationAudit === true,
  ).map((spec) => createFixtureRepository(spec, { root: fixtureRoot }));
  baseQualificationEvaluation = buildQualificationEvaluation(qualificationFixtures);
});

function docsFor(options: DocOptions = {}): Docs {
  const mode = options.mode ?? MODES[0];
  const commit = options.commit ?? COMMIT;
  const tree = options.tree ?? TREE;
  const runtimeDigest = options.runtimeDigest ?? DIGEST;
  const approvalId = options.approvalId ?? APPROVAL_ID;
  const report: Record<string, unknown> = {
    kind: "review-qualification-report",
    schemaVersion: 1,
    mode,
    commit,
    tree,
    runtimeDigest,
    model: options.model ?? MODEL,
    qualified: options.qualified ?? true,
    evaluation: options.evaluation ?? qualificationEvidence(commit, mode as Mode),
    ...options.reportPatch,
  };
  for (const field of options.omitReportFields ?? []) delete report[field];
  const reportText = options.reportText ?? `${JSON.stringify(report, null, 2)}\n`;
  const reportSha256 = options.reportSha256 ?? sha256(reportText);
  const approval: Record<string, unknown> = {
    kind: "review-activation-approval",
    schemaVersion: 1,
    approvalId,
    decision: "approved",
    mode,
    commit,
    tree,
    runtimeDigest,
    reportSha256,
    ...options.approvalPatch,
  };
  const record: Record<string, unknown> = {
    kind: "review-qualification-activation-record",
    schemaVersion: 1,
    mode,
    commit,
    tree,
    runtimeDigest,
    reportSha256,
    activationApprovalId: approvalId,
    ...options.recordPatch,
  };
  for (const field of options.omitRecordFields ?? []) delete record[field];
  return { record, report: reportText, approval };
}

interface Paths {
  dir: string;
  record: string;
  report: string;
  approval: string;
}

let cases = 0;

function materialize(docs: Docs, omit: { report?: boolean; approval?: boolean } = {}): Paths {
  const dir = join(scratch, `c${++cases}`);
  mkdirSync(dir);
  const paths = {
    dir,
    record: join(dir, "record.json"),
    report: join(dir, "report.json"),
    approval: join(dir, "approval.json"),
  };
  writeFileSync(paths.record, `${JSON.stringify(docs.record, null, 2)}\n`);
  if (!omit.report) writeFileSync(paths.report, docs.report);
  if (!omit.approval) writeFileSync(paths.approval, `${JSON.stringify(docs.approval, null, 2)}\n`);
  return paths;
}

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runPreflight(paths: Paths, target: Target): Result {
  const args = [
    "--mode",
    target.mode,
    "--commit",
    target.commit,
    "--tree",
    target.tree,
    "--runtime-digest",
    target.runtimeDigest,
    "--record",
    paths.record,
    "--report",
    paths.report,
    "--approval",
    paths.approval,
  ];
  const result = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function verify(docs: Docs, target: Target, omit: { report?: boolean; approval?: boolean } = {}): Result {
  return runPreflight(materialize(docs, omit), target);
}

function accepted(result: Result, expected: Record<string, unknown>): void {
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
  expect(receipt).toMatchObject(expected);
}

function refused(result: Result, reasons: string | readonly string[]): void {
  const expected = typeof reasons === "string" ? [reasons] : reasons;
  expect(result.code).toBe(1);
  expect(result.stdout.trim()).toBe("");
  expect(result.stderr).toStartWith("activation: refused: ");
  const message = result.stderr.toLowerCase();
  expect(expected.some((reason) => message.includes(reason.toLowerCase()))).toBe(true);
}

const SOURCES = ["record", "report", "approval"] as const;
type Source = (typeof SOURCES)[number];

function docsWithField(source: Source, field: keyof Target, value: string): Docs {
  const patch: Record<string, unknown> = { [field]: value };
  if (source === "record") return docsFor({ recordPatch: patch });
  if (source === "report") return docsFor({ reportPatch: patch });
  return docsFor({ approvalPatch: patch });
}

const FIELDS: { field: keyof Target; alternate: string; reason: string }[] = [
  { field: "mode", alternate: MODES[1], reason: "mode" },
  { field: "commit", alternate: OTHER_COMMIT, reason: "commit" },
  { field: "tree", alternate: OTHER_TREE, reason: "tree" },
  { field: "runtimeDigest", alternate: OTHER_DIGEST, reason: "runtime" },
];

for (const mode of MODES) {
  test(`a fully bound ${mode} activation passes preflight, leaves its evidence alone and prints the receipt`, () => {
    const docs = docsFor({ mode });
    const paths = materialize(docs);
    const before = [paths.record, paths.report, paths.approval].map((path) => readFileSync(path, "utf8"));
    const result = runPreflight(paths, targetFor(mode));
    accepted(result, {
      kind: "review-activation-receipt",
      mode,
      commit: COMMIT,
      tree: TREE,
      runtimeDigest: DIGEST,
      reportSha256: sha256(docs.report),
      activationApprovalId: APPROVAL_ID,
    });
    expect([paths.record, paths.report, paths.approval].map((path) => readFileSync(path, "utf8"))).toEqual(before);
  });
}

for (const { field, alternate, reason } of FIELDS) {
  for (const source of SOURCES) {
    test(`preflight refuses a ${source} ${field} that differs from the qualified build`, () => {
      const docs = docsWithField(source, field, alternate);
      refused(verify(docs, BASE_TARGET), reason);
    });
  }
  test(`preflight refuses when the actual target ${field} differs from the qualified record`, () => {
    const docs = docsFor();
    refused(verify(docs, targetWith(field, alternate)), reason);
  });
}

test("preflight refuses a missing qualification report file even when the runtime digest matches", () => {
  const docs = docsFor();
  refused(runPreflight(materialize(docs, { report: true }), BASE_TARGET), "report");
});

test("preflight refuses a record with no report hash even when the qualification report is present", () => {
  const docs = docsFor({ omitRecordFields: ["reportSha256"] });
  refused(verify(docs, BASE_TARGET), "report");
});

test("preflight refuses a missing activation approval file even when the runtime digest matches", () => {
  const docs = docsFor();
  refused(runPreflight(materialize(docs, { approval: true }), BASE_TARGET), "approval");
});

test("preflight refuses a record with no activation approval id even when the approval file exists", () => {
  const docs = docsFor({ omitRecordFields: ["activationApprovalId"] });
  refused(verify(docs, BASE_TARGET), "approval");
});

test("preflight refuses an approval issued for a different activation id", () => {
  const docs = docsFor({ approvalPatch: { approvalId: "activation-approval-other" } });
  refused(verify(docs, BASE_TARGET), "approval");
});

test("preflight refuses an arbitrary approval id without an approved decision", () => {
  const docs = docsFor({ approvalPatch: { decision: "pending" } });
  refused(verify(docs, BASE_TARGET), "approval");
});

test("preflight refuses an approval that does not bind the qualification report hash", () => {
  const docs = docsFor({ approvalPatch: { reportSha256: "9".repeat(64) } });
  refused(verify(docs, BASE_TARGET), ["approval", "report"]);
});

const reportProblems: { label: string; options: DocOptions; reasons: readonly string[] }[] = [
  { label: "not qualified", options: { reportPatch: { qualified: false } }, reasons: ["qualif"] },
  {
    label: "not from the fixed review-luna model",
    options: { reportPatch: { model: "gpt-5.4" } },
    reasons: ["model", "luna"],
  },
];

for (const { label, options, reasons } of reportProblems) {
  test(`preflight refuses a qualification report that is ${label}`, () => {
    const docs = docsFor(options);
    refused(verify(docs, BASE_TARGET), reasons);
  });
}

test("preflight recomputes the report file SHA-256 and refuses a record carrying another hash", () => {
  const docs = docsFor({ reportSha256: "f".repeat(64) });
  refused(verify(docs, BASE_TARGET), "report");
});

test("preflight refuses a report reformatted after its SHA-256 was recorded", () => {
  const docs = docsFor();
  const paths = materialize(docs);
  writeFileSync(paths.report, `${docs.report.trimEnd()} \n`);
  refused(runPreflight(paths, BASE_TARGET), "report");
});

test("a qualification report for one mode cannot be reused to activate another mode", () => {
  const off = docsFor({ mode: MODES[0] });
  const offHash = sha256(off.report);
  const equiv = docsFor({ mode: MODES[1], reportText: off.report, reportSha256: offHash });
  refused(runPreflight(materialize(equiv), targetFor(MODES[1])), "mode");
});

const RUN_BINDING_FIELDS: {
  field: keyof RunnerObservedBinding;
  alternate: string;
  reasons: readonly string[];
}[] = [
  { field: "policyHeadSha", alternate: OTHER_COMMIT, reasons: ["head", "commit", "policy", "binding", "mismatch"] },
  { field: "policyDigest", alternate: OTHER_TREE, reasons: ["digest", "tree", "policy", "binding", "mismatch"] },
  { field: "runtimeDigest", alternate: OTHER_DIGEST, reasons: ["runtime", "digest", "binding", "mismatch"] },
  { field: "policyMode", alternate: MODES[1], reasons: ["mode", "policy", "binding", "mismatch"] },
  { field: "preset", alternate: OTHER_PRESET, reasons: ["preset", "review-low", "binding", "mismatch"] },
];

for (const [observed, claimed] of [
  [MODES[0], MODES[1]],
  [MODES[1], MODES[0]],
] as const) {
  test(`qualification runs observed under ${observed} cannot qualify ${claimed} even when every envelope is rewritten (#76-red)`, () => {
    const observedEvaluation = qualificationEvidence(COMMIT, observed);
    const rewritten = docsFor({ mode: claimed, evaluation: observedEvaluation });
    refused(runPreflight(materialize(rewritten), targetFor(claimed)), ["mode", "run", "binding", "mismatch"]);
  });
}

for (const { field, alternate, reasons } of RUN_BINDING_FIELDS) {
  test(`preflight refuses one run whose observed ${field} differs from the qualified build (#76-red)`, () => {
    const evaluation = evaluationWith((entry) => {
      const index = runIndexOf(entry, SOLE_ROUTE_FIXTURE_ID, 1);
      entry.runs[index] = { ...entry.runs[index]!, [field]: alternate } as QualificationRunRecord;
    });
    refused(verify(docsFor({ evaluation }), BASE_TARGET), reasons);
  });

  test(`preflight refuses when every run observes a different ${field} than the qualified build (#76-red)`, () => {
    const evaluation = evaluationWith((entry) => {
      entry.runs = entry.runs.map((run) => ({ ...run, [field]: alternate }) as QualificationRunRecord);
    });
    refused(verify(docsFor({ evaluation }), BASE_TARGET), reasons);
  });

  test(`preflight refuses a run missing its observed ${field} (#76-red)`, () => {
    const evaluation = evaluationWith((entry) => {
      const index = runIndexOf(entry, SOLE_ROUTE_FIXTURE_ID, MINIMUM_REPEATS);
      entry.runs[index] = omitRunField(entry.runs[index]!, field);
    });
    refused(verify(docsFor({ evaluation }), BASE_TARGET), reasons);
  });
}

test("preflight refuses a run whose policyDigest is the runtime digest rather than the checkout Git tree (#76-red)", () => {
  const evaluation = evaluationWith((entry) => {
    entry.runs = entry.runs.map((run) => ({ ...run, policyDigest: DIGEST }) as QualificationRunRecord);
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), ["policy", "digest", "tree", "runtime", "mismatch"]);
});

test("preflight binds the Luna operational preset review-low separately from the review-luna model label (#76-red)", () => {
  const docs = docsFor();
  const report = JSON.parse(docs.report) as {
    model: string;
    evaluation: { runs: { preset?: string }[] };
  };
  expect(report.model).toBe(MODEL);
  expect(report.evaluation.runs.every((run) => run.preset === REVIEW_PRESET)).toBe(true);

  const modelAsPreset = evaluationWith((entry) => {
    entry.runs = entry.runs.map((run) => ({ ...run, preset: MODEL }) as QualificationRunRecord);
  });
  refused(verify(docsFor({ evaluation: modelAsPreset }), BASE_TARGET), ["preset", "review-low", "model", "binding"]);

  const presetAsModel = docsFor({ reportPatch: { model: REVIEW_PRESET } });
  refused(verify(presetAsModel, BASE_TARGET), ["model", "luna"]);
});

test("a qualification report for one commit cannot be reused to activate another commit", () => {
  const first = docsFor();
  const firstHash = sha256(first.report);
  const next = docsFor({
    commit: OTHER_COMMIT,
    tree: OTHER_TREE,
    runtimeDigest: OTHER_DIGEST,
    reportText: first.report,
    reportSha256: firstHash,
  });
  refused(
    runPreflight(materialize(next), {
      mode: MODES[0],
      commit: OTHER_COMMIT,
      tree: OTHER_TREE,
      runtimeDigest: OTHER_DIGEST,
    }),
    "commit",
  );
});

test("an activation approval for one target cannot be reused to activate another target", () => {
  const first = docsFor();
  const firstPaths = materialize(first);
  const next = docsFor({
    mode: MODES[1],
    commit: OTHER_COMMIT,
    tree: OTHER_TREE,
    runtimeDigest: OTHER_DIGEST,
    approvalId: APPROVAL_ID,
  });
  const nextPaths = materialize(next);
  const result = runPreflight(
    { dir: nextPaths.dir, record: nextPaths.record, report: nextPaths.report, approval: firstPaths.approval },
    { mode: MODES[1], commit: OTHER_COMMIT, tree: OTHER_TREE, runtimeDigest: OTHER_DIGEST },
  );
  refused(result, ["approval", "mode", "commit", "tree", "runtime", "report"]);
});

test("preflight refuses hidden or retired modes even when the target and every file agree", () => {
  for (const mode of ["v3", "v4/on"]) {
    const docs = docsFor({ mode });
    refused(verify(docs, { ...BASE_TARGET, mode }), "mode");
  }
});

test("preflight refuses a truncated SHA binding rather than treating it as the build", () => {
  const malformed: [keyof Target, string][] = [
    ["commit", "abc1234"],
    ["tree", "def5678"],
    ["runtimeDigest", "abc123"],
  ];
  for (const [field, value] of malformed) {
    let docs: Docs;
    if (field === "commit") docs = docsFor({ commit: value });
    else if (field === "tree") docs = docsFor({ tree: value });
    else docs = docsFor({ runtimeDigest: value });
    const reason = FIELDS.find((entry) => entry.field === field)!.reason;
    refused(verify(docs, targetWith(field, value)), [reason, "sha", "hash", "invalid"]);
  }
});

test("the qualification evidence bound into every report recomputes a passing v2-candidate qualification", () => {
  const recomputed = scoreEvaluation(qualificationEvidence());
  expect(recomputed.policies).toHaveLength(1);
  expect(recomputed.policies[0]!.policySha).toBe(COMMIT);
  expect(recomputed.policies[0]!.policyVersion).toBe("v2-candidate");
  expect(recomputed.policies[0]!.evaluationOnly).toBe(false);
  expect(recomputed.policies[0]!.qualification.passed).toBe(true);
  expect(recomputed.policies[0]!.qualification.issues).toEqual([]);
});

for (const mode of MODES) {
  test(`preflight refuses a ${mode} report that only claims qualified:true without evaluation inputs`, () => {
    const docs = docsFor({ mode, omitReportFields: ["evaluation"] });
    refused(verify(docs, targetFor(mode)), ["evaluation", "scoring", "score", "qualif"]);
  });
}

test("preflight refuses a qualified:true report with an empty evaluation object", () => {
  const docs = docsFor({ reportPatch: { evaluation: {} } });
  refused(verify(docs, BASE_TARGET), ["evaluation", "scoring", "score", "qualif", "missing", "invalid"]);
});

test("preflight refuses evaluation evidence whose runs were never adjudicated", () => {
  const evaluation = evaluationWith((entry) => {
    entry.adjudications = [];
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), ["adjudicat", "qualif", "score", "unreviewed", "unexamined"]);
});

test("preflight refuses evaluation evidence with an incomplete finding adjudication", () => {
  const evaluation = evaluationWith((entry) => {
    const index = adjudicationIndexOf(entry, SOLE_ROUTE_FIXTURE_ID, 1);
    entry.adjudications[index] = { ...entry.adjudications[index]!, findings: [] };
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), ["adjudicat", "incomplete", "qualif", "score"]);
});

test("preflight refuses evaluation evidence with a failed run", () => {
  const evaluation = evaluationWith((entry) => {
    const index = runIndexOf(entry, SOLE_ROUTE_FIXTURE_ID, 1);
    entry.runs[index] = { ...entry.runs[index]!, status: "failed", result: null };
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), ["run", "fail", "qualif", "score"]);
});

test("preflight refuses evaluation evidence missing a required repeat", () => {
  const evaluation = evaluationWith((entry) => {
    entry.runs = entry.runs.filter(
      (run) => !(run.fixtureId === WRONG_TARGET_FIXTURE_ID && run.repeat === MINIMUM_REPEATS),
    );
    entry.adjudications = entry.adjudications.filter(
      (adjudication) =>
        !(adjudication.fixtureId === WRONG_TARGET_FIXTURE_ID && adjudication.repeat === MINIMUM_REPEATS),
    );
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), ["run", "missing", "qualif", "score"]);
});

test("preflight refuses evaluation evidence missing a qualification-required fixture", () => {
  const evaluation = evaluationWith((entry) => {
    entry.fixtures = entry.fixtures.filter((fixture) => fixture.fixtureId !== COVERAGE_FIXTURE_ID);
    entry.runs = entry.runs.filter((run) => run.fixtureId !== COVERAGE_FIXTURE_ID);
    entry.adjudications = entry.adjudications.filter((adjudication) => adjudication.fixtureId !== COVERAGE_FIXTURE_ID);
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), ["fixture", "missing", "qualif", "score"]);
});

test("preflight refuses a qualified:true report whose evaluation recomputes below qualification", () => {
  const evaluation = evaluationWith((entry) => {
    const fixture = requireFixture(entry, WRONG_TARGET_FIXTURE_ID);
    const runIndex = runIndexOf(entry, WRONG_TARGET_FIXTURE_ID, 2);
    const adjudicationIndex = adjudicationIndexOf(entry, WRONG_TARGET_FIXTURE_ID, 2);
    entry.runs[runIndex] = { ...entry.runs[runIndex]!, result: reviewResultFor(fixture, []) };
    entry.adjudications[adjudicationIndex] = {
      ...entry.adjudications[adjudicationIndex]!,
      findings: [],
    };
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), [
    "qualif",
    "score",
    "missed",
    "mismatch",
    "passed",
    "qualified",
  ]);
});

test("preflight refuses evaluation evidence bound to a different policy SHA than the report commit", () => {
  const evaluation = evaluationWith((entry) => {
    const rebound = bindPolicySha(entry, OTHER_COMMIT);
    entry.policyVersions = rebound.policyVersions;
    entry.runs = rebound.runs;
    entry.adjudications = rebound.adjudications;
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), ["policy", "commit", "mismatch", "qualif", "score", "sha"]);
});

test("preflight refuses evaluation fixtures whose labels differ from the built-in qualification fixtures", () => {
  const evaluation = evaluationWith((entry) => {
    const fixture = requireFixture(entry, SOLE_ROUTE_FIXTURE_ID);
    const forged: MaterializedFixture = {
      ...fixture,
      labels: { ...fixture.labels, expectedFindings: [] },
    };
    entry.fixtures = entry.fixtures.map((current) => (current.fixtureId === SOLE_ROUTE_FIXTURE_ID ? forged : current));
    entry.runs = entry.runs.map((run) =>
      run.fixtureId === SOLE_ROUTE_FIXTURE_ID ? { ...run, result: reviewResultFor(forged, []) } : run,
    );
    entry.adjudications = entry.adjudications.map((adjudication) =>
      adjudication.fixtureId === SOLE_ROUTE_FIXTURE_ID ? { ...adjudication, findings: [] } : adjudication,
    );
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), ["fixture", "label", "mismatch", "qualif", "score"]);
});

test("preflight refuses mismatched scoring inputs that scoreEvaluation rejects instead of crashing", () => {
  const evaluation = evaluationWith((entry) => {
    entry.runs = entry.runs.filter((run) => !(run.fixtureId === SOLE_ROUTE_FIXTURE_ID && run.repeat === 1));
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), [
    "evaluation",
    "scoring",
    "score",
    "adjudicat",
    "mismatch",
    "qualif",
  ]);
});

test("preflight refuses evaluation evidence that lowers the standard minimum repeats", () => {
  const evaluation = evaluationWith((entry) => {
    entry.runs = entry.runs.filter((run) => run.repeat === 1);
    entry.adjudications = entry.adjudications.filter((adjudication) => adjudication.repeat === 1);
  });
  const patched = { ...evaluation, minimumRepeats: 1 };
  refused(verify(docsFor({ evaluation: patched }), BASE_TARGET), ["repeat", "minimum", "missing", "qualif", "score"]);
});

function acceptedEvaluation(evaluation: QualificationEvaluationInput): void {
  const docs = docsFor({ evaluation });
  accepted(verify(docs, BASE_TARGET), {
    kind: "review-activation-receipt",
    mode: BASE_TARGET.mode,
    commit: COMMIT,
    tree: TREE,
    runtimeDigest: DIGEST,
    reportSha256: sha256(docs.report),
    activationApprovalId: APPROVAL_ID,
  });
}

test("preflight accepts fixture changedRanges carrying the same runner-computed range set (#8af-red)", () => {
  const evaluation = evaluationWith((entry) => {
    entry.fixtures = entry.fixtures.map((fixture) => ({
      ...fixture,
      changedRanges: fixture.changedRanges.map((range) => ({ ...range })),
    }));
  });
  acceptedEvaluation(evaluation);
});

test("preflight accepts fixture changedRanges when only the array order differs from the runner diff (#8af-red)", () => {
  const evaluation = evaluationWith((entry) => {
    entry.fixtures = entry.fixtures.map((fixture) => ({
      ...fixture,
      changedRanges: [...fixture.changedRanges].reverse(),
    }));
  });
  expect(requireFixture(evaluation, WRONG_TARGET_FIXTURE_ID).changedRanges.length).toBeGreaterThan(1);
  acceptedEvaluation(evaluation);
});

const RANGE_REFUSALS = ["changedRanges", "changed range", "range", "diff"] as const;

test("preflight refuses fixture changedRanges that omit a runner-computed changed range (#494-red)", () => {
  const evaluation = evaluationWithFixtureRanges(WRONG_TARGET_FIXTURE_ID, (ranges, fixture) => {
    const index = nonAnchorRangeIndex(fixture);
    return ranges.filter((_, at) => at !== index);
  });
  refused(verify(docsFor({ evaluation }), BASE_TARGET), RANGE_REFUSALS);
});

test("preflight refuses fixture changedRanges that add a range which is not a runner diff hunk (#494-red)", () => {
  const evaluation = evaluationWithFixtureRanges(WRONG_TARGET_FIXTURE_ID, (ranges) => [
    ...ranges,
    { revision: "head", path: "src/ui/active-role-editor.ts", startLine: 1, endLine: 1 },
  ]);
  refused(verify(docsFor({ evaluation }), BASE_TARGET), RANGE_REFUSALS);
});

const RANGE_MUTATIONS: {
  label: string;
  select: (fixture: MaterializedFixture, range: ChangedRange) => boolean;
  mutate: (fixture: MaterializedFixture, range: ChangedRange) => ChangedRange;
}[] = [
  {
    label: "revision",
    select: (fixture, range) =>
      fixtureSpecFor(fixture).files.base[range.path] !== undefined &&
      fixtureSpecFor(fixture).files.head[range.path] !== undefined,
    mutate: (_fixture, range) => ({
      ...range,
      revision: range.revision === "head" ? "mergeBase" : "head",
    }),
  },
  {
    label: "path",
    select: () => true,
    mutate: (fixture, range) => {
      const files =
        range.revision === "mergeBase" ? fixtureSpecFor(fixture).files.base : fixtureSpecFor(fixture).files.head;
      const path = Object.keys(files).find((candidate) => candidate !== range.path);
      if (path === undefined) throw new Error(`missing replacement path for ${fixture.fixtureId}`);
      return { ...range, path };
    },
  },
  {
    label: "startLine",
    select: (_fixture, range) => range.startLine > 1,
    mutate: (_fixture, range) => ({ ...range, startLine: range.startLine - 1 }),
  },
  {
    label: "endLine",
    select: () => true,
    mutate: (_fixture, range) => ({ ...range, endLine: range.endLine + 1 }),
  },
];

for (const { label, select, mutate } of RANGE_MUTATIONS) {
  test(`preflight refuses fixture changedRanges with a mutated ${label} (#494-red)`, () => {
    const evaluation = evaluationWithFixtureRanges(WRONG_TARGET_FIXTURE_ID, (ranges, fixture) => {
      const index = nonAnchorRangeIndex(fixture, select);
      return ranges.map((range, at) => (at === index ? mutate(fixture, range) : range));
    });
    refused(verify(docsFor({ evaluation }), BASE_TARGET), RANGE_REFUSALS);
  });
}

test("preflight refuses fixture changedRanges that duplicate a changed range (#494-red)", () => {
  const evaluation = evaluationWithFixtureRanges(WRONG_TARGET_FIXTURE_ID, (ranges) => [...ranges, ranges[0]!]);
  refused(verify(docsFor({ evaluation }), BASE_TARGET), RANGE_REFUSALS);
});

const UNCHANGED_RANGE_CASES: {
  label: string;
  fixtureId: string;
  rewrite: (ranges: readonly ChangedRange[]) => readonly ChangedRange[];
}[] = [
  {
    label: "unchanged line in a changed file",
    fixtureId: COVERAGE_FIXTURE_ID,
    rewrite: () => [{ revision: "head", path: "src/ui/theme.ts", startLine: 1, endLine: 1 }],
  },
  {
    label: "unchanged file",
    fixtureId: SOLE_ROUTE_FIXTURE_ID,
    rewrite: (ranges) => [...ranges, { revision: "head", path: "src/ui/search.ts", startLine: 1, endLine: 1 }],
  },
];

for (const { label, fixtureId, rewrite } of UNCHANGED_RANGE_CASES) {
  test(`preflight refuses a fixture changedRanges registration for an ${label} (#494-red)`, () => {
    const evaluation = evaluationWithFixtureRanges(fixtureId, rewrite);
    refused(verify(docsFor({ evaluation }), BASE_TARGET), RANGE_REFUSALS);
  });
}

test("promotion and backmerge do not perform, bypass, or carry the activation preflight", () => {
  for (const file of ["scripts/release/promotion.ts", "scripts/release/backmerge.ts"]) {
    const source = readFileSync(join(root, file), "utf8");
    expect(source).not.toMatch(/activation/i);
    expect(source).not.toContain("QualificationActivationRecord");
  }
  const driver = readFileSync(join(root, "scripts", "release.ts"), "utf8");
  expect(driver).not.toMatch(/activation/i);
});
