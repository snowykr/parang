#!/usr/bin/env bun
// Pre-switch activation preflight. It verifies the qualification report and the
// separate activation approval against each other and against the build being
// switched to. It reads its inputs only: it changes nothing and starts no switch.
//
//   bun scripts/release/activation.ts --mode <v4/off|v4/equivalence-v1>
//     --commit <40-hex> --tree <40-hex> --runtime-digest <64-hex>
//     --record <file> --report <file> --approval <file>
//
// Exit codes: 0 verified (one JSON receipt on stdout), 1 refused, 2 usage.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type ChangedRange,
  EVALUATION_FIXTURES,
  type EvalFixtureSpec,
  type MaterializedFixture,
} from "../review-eval/fixtures.js";
import {
  type PolicyVersionSpec,
  type RunAdjudication,
  type RunRecord,
  scoreEvaluation,
} from "../review-eval/scoring.js";
import { Refusal, UsageError } from "./errors.js";

const MODES = new Set(["v4/off", "v4/equivalence-v1"]);
const SHA40 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const RECORD_KIND = "review-qualification-activation-record";
const REPORT_KIND = "review-qualification-report";
const APPROVAL_KIND = "review-activation-approval";
const RECEIPT_KIND = "review-activation-receipt";
const QUALIFICATION_MODEL = "review-luna";
const LUNA_PRESET = "review-low";
const CANDIDATE_POLICY_VERSION = "v2-candidate";
const STANDARD_MINIMUM_REPEATS = 3;
const FIXTURE_SPEC_BY_ID = new Map(EVALUATION_FIXTURES.map((spec) => [spec.id, spec]));
const REQUIRED_FIXTURE_IDS = EVALUATION_FIXTURES.filter(
  (spec) =>
    spec.labels.qualification === "required" ||
    spec.labels.requiresCoverageExplanation ||
    spec.labels.qualificationAudit === true,
).map((spec) => spec.id);

const usage = `Usage:
  bun scripts/release/activation.ts --mode <v4/off|v4/equivalence-v1>
    --commit <40-hex> --tree <40-hex> --runtime-digest <64-hex>
    --record <file> --report <file> --approval <file>

Verify the activation record, its qualification report and the separate
activation approval against the exact target build (mode, commit, tree and
runtime digest). Exit 0 prints a JSON activation receipt for the switch record.
Any missing or mismatched binding is refused with exit 1: nothing is switched.`;

interface ReportEnvelope {
  readonly mode: string;
  readonly commit: string;
  readonly tree: string;
  readonly runtimeDigest: string;
}

interface Options {
  readonly mode: string;
  readonly commit: string;
  readonly tree: string;
  readonly runtimeDigest: string;
  readonly record: string;
  readonly report: string;
  readonly approval: string;
}

const FLAGS: Record<string, keyof Options> = {
  "--mode": "mode",
  "--commit": "commit",
  "--tree": "tree",
  "--runtime-digest": "runtimeDigest",
  "--record": "record",
  "--report": "report",
  "--approval": "approval",
};

function parseArgs(argv: readonly string[]): Options {
  const values: Partial<Record<keyof Options, string>> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!;
    const key = FLAGS[flag];
    if (key === undefined) throw new UsageError(`unknown argument ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    if (values[key] !== undefined) throw new UsageError(`${flag} was given more than once`);
    values[key] = value;
  }
  for (const flag of Object.keys(FLAGS)) {
    const key = FLAGS[flag];
    if (key !== undefined && values[key] === undefined) throw new UsageError(`${flag} is required`);
  }
  return {
    mode: values.mode!,
    commit: values.commit!,
    tree: values.tree!,
    runtimeDigest: values.runtimeDigest!,
    record: values.record!,
    report: values.report!,
    approval: values.approval!,
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readText(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Refusal(`${what} file ${path} could not be read`);
  }
}

function objectFrom(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Refusal(`${what} is not valid JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Refusal(`${what} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function checkEnvelope(object: Record<string, unknown>, kind: string, what: string): void {
  if (object.kind !== kind) throw new Refusal(`${what} kind must be ${kind}`);
  if (object.schemaVersion !== 1) throw new Refusal(`${what} schemaVersion must be 1`);
}

function textField(object: Record<string, unknown>, field: string, what: string): string {
  const value = object[field];
  if (typeof value !== "string" || value.trim() === "") throw new Refusal(`${what} ${field} is missing`);
  return value;
}

function checkMode(value: string, what: string): void {
  if (!MODES.has(value)) {
    throw new Refusal(`${what} mode must be v4/off or v4/equivalence-v1; got ${JSON.stringify(value)}`);
  }
}

function checkSha(value: string, pattern: RegExp, what: string, field: string): void {
  if (!pattern.test(value)) {
    const shape = pattern === SHA40 ? "40-character Git SHA" : "64-character SHA-256";
    throw new Refusal(`${what} ${field} must be a lowercase ${shape}`);
  }
}

function requireEqual(actual: string, expected: string, field: string, left: string, right: string): void {
  if (actual !== expected) throw new Refusal(`${left} ${field} does not match ${right} ${field}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((entry, index) => sameValue(entry, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

function splitTextLines(content: string): readonly string[] {
  if (content === "") return [];
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

interface ChangedRun {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
}

// Mirrors computeChangedRanges() over the fixture's authored base/head trees
// without materializing Git repositories or touching any input repository.
function changedLineRuns(oldLines: readonly string[], newLines: readonly string[]): readonly ChangedRun[] {
  const oldTotal = oldLines.length;
  const newTotal = newLines.length;
  const widths: number[][] = Array.from({ length: oldTotal + 1 }, () => new Array<number>(newTotal + 1).fill(0));
  for (let oldIndex = oldTotal - 1; oldIndex >= 0; oldIndex -= 1) {
    for (let newIndex = newTotal - 1; newIndex >= 0; newIndex -= 1) {
      const row = widths[oldIndex]!;
      const next = widths[oldIndex + 1]!;
      row[newIndex] =
        oldLines[oldIndex] === newLines[newIndex]
          ? next[newIndex + 1]! + 1
          : Math.max(next[newIndex]!, row[newIndex + 1]!);
    }
  }
  const runs: ChangedRun[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  let run: { oldStart: number; oldCount: number; newStart: number; newCount: number } | undefined;
  const flush = (): void => {
    if (run !== undefined && (run.oldCount > 0 || run.newCount > 0)) runs.push(run);
    run = undefined;
  };
  while (oldIndex < oldTotal || newIndex < newTotal) {
    if (oldIndex < oldTotal && newIndex < newTotal && oldLines[oldIndex] === newLines[newIndex]) {
      flush();
      oldIndex += 1;
      newIndex += 1;
      continue;
    }
    if (run === undefined) run = { oldStart: oldIndex + 1, oldCount: 0, newStart: newIndex + 1, newCount: 0 };
    if (
      newIndex >= newTotal ||
      (oldIndex < oldTotal && widths[oldIndex + 1]![newIndex]! >= widths[oldIndex]![newIndex + 1]!)
    ) {
      oldIndex += 1;
      run.oldCount += 1;
    } else {
      newIndex += 1;
      run.newCount += 1;
    }
  }
  flush();
  return runs;
}

function builtInChangedRanges(spec: EvalFixtureSpec): readonly ChangedRange[] {
  const paths = [...new Set([...Object.keys(spec.files.base), ...Object.keys(spec.files.head)])].sort();
  const ranges: ChangedRange[] = [];
  for (const path of paths) {
    const base = Object.hasOwn(spec.files.base, path) ? spec.files.base[path]! : undefined;
    const head = Object.hasOwn(spec.files.head, path) ? spec.files.head[path]! : undefined;
    if (base === head) continue;
    if (base === undefined) {
      const lines = splitTextLines(head!);
      if (lines.length > 0) ranges.push({ revision: "head", path, startLine: 1, endLine: lines.length });
      continue;
    }
    if (head === undefined) {
      const lines = splitTextLines(base);
      if (lines.length > 0) ranges.push({ revision: "mergeBase", path, startLine: 1, endLine: lines.length });
      continue;
    }
    for (const run of changedLineRuns(splitTextLines(base), splitTextLines(head))) {
      if (run.oldCount > 0) {
        ranges.push({
          revision: "mergeBase",
          path,
          startLine: run.oldStart,
          endLine: run.oldStart + run.oldCount - 1,
        });
      }
      if (run.newCount > 0) {
        ranges.push({
          revision: "head",
          path,
          startLine: run.newStart,
          endLine: run.newStart + run.newCount - 1,
        });
      }
    }
  }
  return ranges;
}

function validateEvaluationFixture(raw: unknown, seen: Set<string>): void {
  if (!isRecord(raw)) throw new Refusal("qualification report evaluation fixture is invalid");
  const fixtureId = raw.fixtureId;
  if (typeof fixtureId !== "string" || fixtureId.trim() === "") {
    throw new Refusal("qualification report evaluation fixture is missing fixtureId");
  }
  const spec = FIXTURE_SPEC_BY_ID.get(fixtureId);
  if (spec === undefined) {
    throw new Refusal(`qualification report evaluation fixture ${fixtureId} is not a built-in fixture`);
  }
  if (seen.has(fixtureId)) {
    throw new Refusal(`qualification report evaluation has duplicate fixture ${fixtureId}`);
  }
  seen.add(fixtureId);
  if (raw.pairId !== spec.pairId || raw.variant !== spec.variant) {
    throw new Refusal(`qualification report evaluation fixture ${fixtureId} does not match the built-in fixture`);
  }
  if (!sameValue(raw.labels, spec.labels)) {
    throw new Refusal(`qualification report evaluation fixture labels do not match the built-in fixture ${fixtureId}`);
  }
  const modelInput = raw.modelInput;
  if (
    !isRecord(modelInput) ||
    modelInput.fixtureId !== spec.id ||
    modelInput.title !== spec.title ||
    modelInput.body !== spec.body ||
    typeof modelInput.repositoryPath !== "string" ||
    modelInput.repositoryPath.trim() === ""
  ) {
    throw new Refusal(`qualification report evaluation fixture input does not match the built-in fixture ${fixtureId}`);
  }
  for (const field of ["baseSha", "headSha", "mergeBaseSha"] as const) {
    const value = raw[field];
    if (typeof value !== "string" || !SHA40.test(value)) {
      throw new Refusal(`qualification report evaluation fixture ${fixtureId} ${field} is invalid`);
    }
  }
  if (
    raw.mergeBaseSha !== raw.baseSha ||
    modelInput.baseSha !== raw.baseSha ||
    modelInput.headSha !== raw.headSha ||
    typeof raw.repoPath !== "string" ||
    raw.repoPath !== modelInput.repositoryPath ||
    typeof raw.inputDigest !== "string" ||
    !SHA256.test(raw.inputDigest)
  ) {
    throw new Refusal(`qualification report evaluation fixture ${fixtureId} binding is invalid`);
  }
  const ranges = raw.changedRanges;
  if (!Array.isArray(ranges) || ranges.length === 0) {
    throw new Refusal(`qualification report evaluation fixture ${fixtureId} changedRanges is invalid`);
  }
  const expectedRanges = builtInChangedRanges(spec);
  if (ranges.length !== expectedRanges.length) {
    throw new Refusal(
      `qualification report evaluation fixture ${fixtureId} changedRanges does not match the built-in fixture diff`,
    );
  }
  for (let index = 0; index < ranges.length; index += 1) {
    if (!sameValue(ranges[index], expectedRanges[index])) {
      throw new Refusal(
        `qualification report evaluation fixture ${fixtureId} changedRanges does not match the built-in fixture diff`,
      );
    }
  }
}

function validateRunObservedBinding(run: Record<string, unknown>, envelope: ReportEnvelope): void {
  const binding = "qualification report evaluation run";

  const policyHeadSha = run.policyHeadSha;
  if (typeof policyHeadSha !== "string" || policyHeadSha.trim() === "") {
    throw new Refusal(
      `${binding} policyHeadSha is missing (run policy binding mismatch against qualification report commit)`,
    );
  }
  if (!SHA40.test(policyHeadSha)) {
    throw new Refusal(`${binding} policyHeadSha must be a 40-character Git commit SHA (run policy binding mismatch)`);
  }
  if (policyHeadSha !== envelope.commit) {
    throw new Refusal(
      `${binding} policyHeadSha does not match qualification report commit (run policy binding mismatch)`,
    );
  }

  const policyDigest = run.policyDigest;
  if (typeof policyDigest !== "string" || policyDigest.trim() === "") {
    throw new Refusal(`${binding} policyDigest is missing (run policy binding mismatch against checkout Git tree)`);
  }
  if (!SHA40.test(policyDigest)) {
    throw new Refusal(
      `${binding} policyDigest must be a 40-character checkout Git tree SHA, never the runtime digest (run policy binding mismatch)`,
    );
  }
  if (policyDigest === envelope.runtimeDigest) {
    throw new Refusal(
      `${binding} policyDigest must be the checkout Git tree, not the runtime digest (run policy binding mismatch)`,
    );
  }
  if (policyDigest !== envelope.tree) {
    throw new Refusal(
      `${binding} policyDigest does not match qualification report tree (run policy binding mismatch: checkout Git tree, never runtime digest)`,
    );
  }

  const runtimeDigest = run.runtimeDigest;
  if (typeof runtimeDigest !== "string" || runtimeDigest.trim() === "") {
    throw new Refusal(`${binding} runtimeDigest is missing (run runtime binding mismatch)`);
  }
  if (!SHA256.test(runtimeDigest)) {
    throw new Refusal(`${binding} runtimeDigest must be a 64-character SHA-256 (run runtime binding mismatch)`);
  }
  if (runtimeDigest !== envelope.runtimeDigest) {
    throw new Refusal(
      `${binding} runtimeDigest does not match qualification report runtime digest (run binding mismatch)`,
    );
  }

  const policyMode = run.policyMode;
  if (typeof policyMode !== "string" || policyMode.trim() === "") {
    throw new Refusal(`${binding} policyMode is missing (run policy mode binding mismatch)`);
  }
  if (!MODES.has(policyMode)) {
    throw new Refusal(`${binding} policyMode must be v4/off or v4/equivalence-v1 (run policy mode binding mismatch)`);
  }
  if (policyMode !== envelope.mode) {
    throw new Refusal(`${binding} policyMode does not match qualification report mode (run policy binding mismatch)`);
  }

  const preset = run.preset;
  if (typeof preset !== "string" || preset.trim() === "") {
    throw new Refusal(
      `${binding} preset is missing; required operational preset is ${LUNA_PRESET} (run binding mismatch)`,
    );
  }
  if (preset !== LUNA_PRESET) {
    throw new Refusal(
      `${binding} preset must be ${LUNA_PRESET}, an operational preset separate from the ${QUALIFICATION_MODEL} model label (run binding mismatch)`,
    );
  }
}

function validateEvaluation(
  envelope: ReportEnvelope,
  evaluation: unknown,
): {
  policyVersions: PolicyVersionSpec[];
  fixtures: MaterializedFixture[];
  runs: RunRecord[];
  adjudications: RunAdjudication[];
} {
  if (!isRecord(evaluation)) {
    throw new Refusal("qualification report evaluation inputs are missing or invalid");
  }
  const { policyVersions, fixtures, runs, adjudications } = evaluation;
  if (
    !Array.isArray(policyVersions) ||
    !Array.isArray(fixtures) ||
    !Array.isArray(runs) ||
    !Array.isArray(adjudications)
  ) {
    throw new Refusal("qualification report evaluation inputs are missing or invalid");
  }
  if (policyVersions.length !== 1) {
    throw new Refusal("qualification report evaluation policyVersions must declare exactly one v2-candidate policy");
  }
  const policy = policyVersions[0];
  if (!isRecord(policy) || policy.version !== CANDIDATE_POLICY_VERSION) {
    throw new Refusal("qualification report evaluation policy version must be v2-candidate");
  }
  if (typeof policy.policySha !== "string" || policy.policySha !== envelope.commit) {
    throw new Refusal("qualification report evaluation policy SHA does not match qualification report commit");
  }

  const seenFixtures = new Set<string>();
  for (const fixture of fixtures) validateEvaluationFixture(fixture, seenFixtures);
  for (const fixtureId of REQUIRED_FIXTURE_IDS) {
    if (!seenFixtures.has(fixtureId)) {
      throw new Refusal(`qualification report evaluation is missing required fixture ${fixtureId}`);
    }
  }

  const seenRuns = new Set<string>();
  for (const run of runs) {
    if (!isRecord(run)) {
      throw new Refusal("qualification report evaluation runs are invalid");
    }
    if (run.policySha !== envelope.commit) {
      throw new Refusal("qualification report evaluation run policy SHA does not match qualification report commit");
    }
    validateRunObservedBinding(run, envelope);
    const key = `${String(run.policySha)}\u0000${String(run.fixtureId)}\u0000${String(run.repeat)}`;
    if (seenRuns.has(key)) {
      throw new Refusal("qualification report evaluation has duplicate run");
    }
    seenRuns.add(key);
  }
  const seenAdjudications = new Set<string>();
  for (const adjudication of adjudications) {
    if (!isRecord(adjudication)) {
      throw new Refusal("qualification report evaluation adjudications are invalid");
    }
    if (adjudication.policySha !== envelope.commit) {
      throw new Refusal(
        "qualification report evaluation adjudication policy SHA does not match qualification report commit",
      );
    }
    const key = `${String(adjudication.policySha)}\u0000${String(adjudication.fixtureId)}\u0000${String(adjudication.repeat)}`;
    if (seenAdjudications.has(key)) {
      throw new Refusal("qualification report evaluation has duplicate adjudication");
    }
    seenAdjudications.add(key);
  }

  return {
    policyVersions: policyVersions as PolicyVersionSpec[],
    fixtures: fixtures as MaterializedFixture[],
    runs: runs as RunRecord[],
    adjudications: adjudications as RunAdjudication[],
  };
}

function verifyQualificationEvaluation(envelope: ReportEnvelope, evaluation: unknown): void {
  const reportCommit = envelope.commit;
  const inputs = validateEvaluation(envelope, evaluation);
  let scored: ReturnType<typeof scoreEvaluation>;
  try {
    scored = scoreEvaluation({ ...inputs, minimumRepeats: STANDARD_MINIMUM_REPEATS });
  } catch {
    throw new Refusal("qualification report evaluation scoring inputs are invalid");
  }
  const policy = scored.policies[0];
  if (
    scored.policies.length !== 1 ||
    policy === undefined ||
    policy.policySha !== reportCommit ||
    policy.policyVersion !== CANDIDATE_POLICY_VERSION ||
    policy.evaluationOnly !== false
  ) {
    throw new Refusal("qualification report evaluation does not recompute as a qualifying v2-candidate policy");
  }
  if (policy.qualification.passed !== true || policy.qualification.issues.length !== 0) {
    const codes = [...new Set(policy.qualification.issues.map((issue) => issue.code))].join(", ");
    throw new Refusal(
      `qualification evaluation did not pass at standard minimum repeats ${STANDARD_MINIMUM_REPEATS}${codes === "" ? "" : `: ${codes}`}`,
    );
  }
}

function verify(options: Options): void {
  checkMode(options.mode, "target");
  checkSha(options.commit, SHA40, "target", "commit");
  checkSha(options.tree, SHA40, "target", "tree");
  checkSha(options.runtimeDigest, SHA256, "target", "runtime digest");

  const record = objectFrom(readText(options.record, "activation record"), "activation record");
  checkEnvelope(record, RECORD_KIND, "activation record");
  const recordMode = textField(record, "mode", "activation record");
  checkMode(recordMode, "activation record");
  const recordCommit = textField(record, "commit", "activation record");
  checkSha(recordCommit, SHA40, "activation record", "commit");
  const recordTree = textField(record, "tree", "activation record");
  checkSha(recordTree, SHA40, "activation record", "tree");
  const recordRuntimeDigest = textField(record, "runtimeDigest", "activation record");
  checkSha(recordRuntimeDigest, SHA256, "activation record", "runtime digest");
  const recordReportSha = textField(record, "reportSha256", "activation record");
  checkSha(recordReportSha, SHA256, "activation record", "report SHA-256");
  const recordApprovalId = textField(record, "activationApprovalId", "activation record");

  const reportText = readText(options.report, "qualification report");
  const report = objectFrom(reportText, "qualification report");
  checkEnvelope(report, REPORT_KIND, "qualification report");
  const reportMode = textField(report, "mode", "qualification report");
  checkMode(reportMode, "qualification report");
  const reportCommit = textField(report, "commit", "qualification report");
  checkSha(reportCommit, SHA40, "qualification report", "commit");
  const reportTree = textField(report, "tree", "qualification report");
  checkSha(reportTree, SHA40, "qualification report", "tree");
  const reportRuntimeDigest = textField(report, "runtimeDigest", "qualification report");
  checkSha(reportRuntimeDigest, SHA256, "qualification report", "runtime digest");
  const reportModel = textField(report, "model", "qualification report");
  if (reportModel !== QUALIFICATION_MODEL) {
    throw new Refusal(`qualification report model must be ${QUALIFICATION_MODEL}`);
  }
  if (report.qualified !== true) throw new Refusal("qualification report is not qualified");
  verifyQualificationEvaluation(
    { mode: reportMode, commit: reportCommit, tree: reportTree, runtimeDigest: reportRuntimeDigest },
    report.evaluation,
  );

  const approval = objectFrom(readText(options.approval, "activation approval"), "activation approval");
  checkEnvelope(approval, APPROVAL_KIND, "activation approval");
  const approvalId = textField(approval, "approvalId", "activation approval");
  const decision = textField(approval, "decision", "activation approval");
  if (decision !== "approved") throw new Refusal("activation approval decision must be approved");
  const approvalMode = textField(approval, "mode", "activation approval");
  checkMode(approvalMode, "activation approval");
  const approvalCommit = textField(approval, "commit", "activation approval");
  checkSha(approvalCommit, SHA40, "activation approval", "commit");
  const approvalTree = textField(approval, "tree", "activation approval");
  checkSha(approvalTree, SHA40, "activation approval", "tree");
  const approvalRuntimeDigest = textField(approval, "runtimeDigest", "activation approval");
  checkSha(approvalRuntimeDigest, SHA256, "activation approval", "runtime digest");
  const approvalReportSha = textField(approval, "reportSha256", "activation approval");
  checkSha(approvalReportSha, SHA256, "activation approval", "report SHA-256");

  const reportSha256 = sha256(reportText);
  if (reportSha256 !== recordReportSha) {
    throw new Refusal("qualification report SHA-256 does not match activation record reportSha256");
  }
  if (approvalId !== recordApprovalId) {
    throw new Refusal("activation approval id does not match activation record activationApprovalId");
  }
  if (approvalReportSha !== reportSha256 || approvalReportSha !== recordReportSha) {
    throw new Refusal("activation approval report SHA-256 does not match the qualification report");
  }

  requireEqual(recordMode, options.mode, "mode", "activation record", "target");
  requireEqual(recordCommit, options.commit, "commit", "activation record", "target");
  requireEqual(recordTree, options.tree, "tree", "activation record", "target");
  requireEqual(recordRuntimeDigest, options.runtimeDigest, "runtime digest", "activation record", "target");

  requireEqual(reportMode, options.mode, "mode", "qualification report", "target");
  requireEqual(reportCommit, options.commit, "commit", "qualification report", "target");
  requireEqual(reportTree, options.tree, "tree", "qualification report", "target");
  requireEqual(reportRuntimeDigest, options.runtimeDigest, "runtime digest", "qualification report", "target");

  requireEqual(approvalMode, options.mode, "mode", "activation approval", "target");
  requireEqual(approvalCommit, options.commit, "commit", "activation approval", "target");
  requireEqual(approvalTree, options.tree, "tree", "activation approval", "target");
  requireEqual(approvalRuntimeDigest, options.runtimeDigest, "runtime digest", "activation approval", "target");

  console.log(
    JSON.stringify({
      kind: RECEIPT_KIND,
      mode: options.mode,
      commit: options.commit,
      tree: options.tree,
      runtimeDigest: options.runtimeDigest,
      reportSha256,
      activationApprovalId: recordApprovalId,
    }),
  );
}

function main(argv: readonly string[]): number {
  try {
    if (argv.includes("--help") || argv.includes("-h")) {
      console.log(usage);
      return 0;
    }
    verify(parseArgs(argv));
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`activation: ${error.message}\n\n${usage}`);
      return 2;
    }
    if (error instanceof Refusal) {
      console.error(`activation: refused: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

process.exitCode = main(Bun.argv.slice(2));
