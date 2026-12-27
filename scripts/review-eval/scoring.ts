/**
 * Deterministic scoring for the #442 / #272 semantic evaluation.
 *
 * Detection, false-block and duplicate metrics are derived only from explicit
 * semantic adjudications against the evaluator-only fixture labels plus
 * validation against each policy SHA's declared result contract: the
 * evaluation-only v1 A1-A5 baseline or the v2 A1-A6 candidate shared with
 * production `src/review/analysis.ts`. No model prose is substring-matched, and
 * failed/invalid/unadjudicated runs never contribute a synthetic 0 or 1: their
 * metrics stay absent (`null`) and the run is reported with its
 * validation/adjudication issue codes.
 */
import {
  type NativeReviewAnalysis,
  parseNativeReviewAnalysis,
  ReviewResultError,
} from "../../src/review/analysis.js";
import { REVIEW_AXES, type ReviewAxis } from "../../src/review/axes.js";
import type { GjcReviewFailureKind } from "../../src/runtime/gjc-review-session.js";
import type { EvaluationRunDiagnostics } from "./diagnostics.js";
import {
  EVALUATION_BASELINE_AXES,
  EVALUATION_BASELINE_SCHEMA_VERSION,
  EVALUATION_CANDIDATE_SCHEMA_VERSION,
  EVALUATION_POLICY_CONTRACTS,
  EVALUATION_POLICY_VERSIONS,
  type AttributionRevision,
  type ChangedRange,
  type EvaluationBaselineAxis,
  type EvaluationPolicyVersion,
  type ExpectedFindingLabel,
  type FixtureQualification,
  type FixtureVariant,
  type ForbiddenFindingCategory,
  type ForbiddenFindingLabel,
  type MaterializedFixture,
} from "./fixtures.js";

export { EVALUATION_POLICY_VERSIONS, type EvaluationPolicyVersion };

export const REVIEW_RESULT_SCHEMA_VERSION = EVALUATION_CANDIDATE_SCHEMA_VERSION;
export const EVALUATION_REPORT_SCHEMA_VERSION = 2 as const;
export const REVIEW_VERDICTS = ["APPROVED", "CHANGES_REQUESTED"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export const REVIEW_SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

export interface ReviewEvidenceV2 {
  readonly revision: "head" | "base";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

export interface AttributionAnchor {
  readonly revision: AttributionRevision;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

export interface FindingAttribution {
  readonly trigger: string;
  readonly before: string;
  readonly after: string;
  readonly causalPath: string;
  readonly anchors: readonly AttributionAnchor[];
}

export interface ReviewHostConfirmation {
  readonly revision: AttributionRevision | "base";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

export interface ReviewFindingV2 {
  readonly severity: ReviewSeverity;
  readonly title: string;
  readonly explanation: string;
  readonly action: string;
  readonly blocking: boolean;
  readonly axes: readonly ReviewAxis[];
  readonly evidence: ReviewEvidenceV2;
  readonly attribution: FindingAttribution;
  /** Host-attached independent confirmation citations on the trusted terminal result. */
  readonly hostConfirmation?: readonly ReviewHostConfirmation[];
}

export interface ReviewResultV2 {
  readonly schemaVersion: typeof REVIEW_RESULT_SCHEMA_VERSION;
  readonly headSha: string;
  readonly baseSha: string;
  readonly verdict: ReviewVerdict;
  readonly summary: string;
  readonly findings: readonly ReviewFindingV2[];
  readonly verification: readonly string[];
  readonly limitations: readonly string[];
  readonly axes: Readonly<Record<ReviewAxis, { readonly verdict: ReviewVerdict; readonly coverage: string }>>;
}

/**
 * The historical v1 result shape scored as the evaluation baseline. It has A1-A5,
 * no attribution and schemaVersion 1. This type and its validator are evaluation-only
 * and must never be wired into production publication paths.
 */
export interface BaselineReviewEvidenceV1 {
  readonly revision: "head" | "base";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

export interface BaselineReviewFindingV1 {
  readonly severity: ReviewSeverity;
  readonly title: string;
  readonly explanation: string;
  readonly action: string;
  readonly blocking: boolean;
  readonly axes: readonly EvaluationBaselineAxis[];
  readonly evidence: BaselineReviewEvidenceV1;
}

export interface BaselineReviewResultV1 {
  readonly schemaVersion: typeof EVALUATION_BASELINE_SCHEMA_VERSION;
  readonly headSha: string;
  readonly baseSha: string;
  readonly verdict: ReviewVerdict;
  readonly summary: string;
  readonly findings: readonly BaselineReviewFindingV1[];
  readonly verification: readonly string[];
  readonly limitations: readonly string[];
  readonly axes: Readonly<
    Record<EvaluationBaselineAxis, { readonly verdict: ReviewVerdict; readonly coverage: string }>
  >;
}

export const EVAL_VALIDATION_CODES = [
  "not_object",
  "byte_budget",
  "schema_version",
  "commit_binding",
  "summary_invalid",
  "lists_invalid",
  "axes_missing",
  "axes_invalid",
  "verdict_mismatch",
  "findings_invalid",
  "finding_invalid",
  "finding_severity",
  "finding_text",
  "finding_blocking",
  "finding_axes",
  "evidence_missing",
  "evidence_revision",
  "evidence_path",
  "evidence_line",
  "evidence_range",
  "evidence_quote",
  "attribution_missing",
  "attribution_text",
  "attribution_anchors_type",
  "attribution_anchor_count",
  "attribution_anchor_object",
  "attribution_anchor_revision",
  "attribution_anchor_path",
  "attribution_anchor_line",
  "attribution_anchor_range",
  "attribution_anchor_quote",
  "attribution_anchor_unchanged",
  "attribution_not_allowed",
  "host_confirmation_not_allowed",
] as const;
export type EvalValidationCode = (typeof EVAL_VALIDATION_CODES)[number];

export interface ValidationIssue {
  readonly code: EvalValidationCode;
  readonly path: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isText(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maximum &&
    !/[\u0000-\u0008\u000B-\u001F\u007F]/.test(value)
  );
}

function normalizeRepoPath(value: string): string {
  let path = value;
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

function isSafeRepoPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 512) return false;
  const path = normalizeRepoPath(value);
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.split("/").some((part) => part === ".." || part === "." || !part) &&
    !/[\r\n\\:]/.test(path)
  );
}

function validateLineFields(
  start: unknown,
  end: unknown,
  at: string,
  push: (code: EvalValidationCode, path: string) => void,
  lineCode: "evidence_line" | "attribution_anchor_line",
  rangeCode: "evidence_range" | "attribution_anchor_range",
): boolean {
  const startOk = Number.isSafeInteger(start) && (start as number) >= 1;
  const endOk = Number.isSafeInteger(end) && (end as number) >= 1;
  if (!startOk) push(lineCode, `${at}.startLine`);
  if (!endOk) push(lineCode, `${at}.endLine`);
  if (!startOk || !endOk) return false;
  const startNumber = start as number;
  const endNumber = end as number;
  if (endNumber < startNumber || endNumber - startNumber > 100) {
    push(rangeCode, `${at}.endLine`);
    return false;
  }
  return true;
}

function validateEvidence(
  raw: unknown,
  at: string,
  push: (code: EvalValidationCode, path: string) => void,
): void {
  if (!isRecord(raw)) {
    push("evidence_missing", at);
    return;
  }
  if (raw.revision !== "head" && raw.revision !== "base") push("evidence_revision", `${at}.revision`);
  if (!isSafeRepoPath(raw.path)) push("evidence_path", `${at}.path`);
  validateLineFields(raw.startLine, raw.endLine, at, push, "evidence_line", "evidence_range");
  if (!isText(raw.quote, 2_048)) push("evidence_quote", `${at}.quote`);
}

function anchorInChangedRange(
  changedRanges: readonly ChangedRange[],
  revision: AttributionRevision,
  path: string,
  startLine: number,
  endLine: number,
): boolean {
  const normalized = normalizeRepoPath(path);
  return changedRanges.some(
    (range) =>
      range.revision === revision &&
      range.path === normalized &&
      range.startLine <= startLine &&
      endLine <= range.endLine,
  );
}

function evidenceFieldCode(relative: string): EvalValidationCode {
  if (relative === "evidence") return "evidence_missing";
  if (relative === "evidence.quote") return "evidence_quote";
  if (relative === "evidence.revision") return "evidence_revision";
  if (relative === "evidence.path") return "evidence_path";
  if (relative === "evidence.startLine" || relative === "evidence.endLine") return "evidence_line";
  return "evidence_missing";
}

function anchorFieldCode(relative: string): EvalValidationCode {
  if (relative.endsWith(".quote")) return "attribution_anchor_quote";
  if (relative.endsWith(".path")) return "attribution_anchor_path";
  if (relative.endsWith(".revision")) return "attribution_anchor_revision";
  if (relative.endsWith(".startLine") || relative.endsWith(".endLine"))
    return "attribution_anchor_line";
  return "attribution_anchor_object";
}

function translateNativeReviewError(
  error: ReviewResultError,
  value: Record<string, unknown>,
): ValidationIssue {
  const path = error.path ?? "$";
  if (error.code === "verdict_mismatch") {
    const axisVerdict = /^axes\.(A\d+)\.verdict$/.exec(path);
    if (axisVerdict !== null && isRecord(value.axes)) {
      const axis = axisVerdict[1];
      const entry = axis === undefined ? undefined : value.axes[axis];
      if (isRecord(entry) && entry.verdict !== "APPROVED" && entry.verdict !== "CHANGES_REQUESTED")
        return { code: "axes_invalid", path };
    }
    return { code: "verdict_mismatch", path };
  }
  const findingPrefix = /^(findings\[\d+\])(?:\.(.*))?$/.exec(path);
  const findingAt = findingPrefix?.[1];
  const relative = findingPrefix?.[2];
  const inAnchor = relative !== undefined && /^attribution\.anchors\[\d+\]/.test(relative);
  const inAnchors = relative !== undefined && /^attribution\.anchors(?:$|\[|\.)/.test(relative);
  const inAttribution = relative === "attribution" || relative?.startsWith("attribution.") === true;
  const listKey = path.startsWith("verification")
    ? "verification"
    : path.startsWith("limitations")
      ? "limitations"
      : undefined;
  const inList = listKey !== undefined;
  const inAxes = path === "axes" || path.startsWith("axes.");
  switch (error.code) {
    case "not_object":
      if (relative === "evidence") return { code: "evidence_missing", path };
      if (inAnchor) return { code: "attribution_anchor_object", path };
      if (inAttribution) return { code: "attribution_missing", path };
      if (path === "axes") return { code: "axes_missing", path };
      if (inAxes) return { code: "axes_invalid", path };
      if (path === "findings") return { code: "findings_invalid", path };
      if (findingAt !== undefined) {
        if (relative === undefined) return { code: "finding_invalid", path };
        if (relative.startsWith("evidence.")) return { code: evidenceFieldCode(relative), path };
        return { code: "finding_invalid", path };
      }
      return { code: "not_object", path };
    case "missing_field":
      if (path === "summary") return { code: "summary_invalid", path };
      if (inList) return { code: "lists_invalid", path: listKey ?? path };
      if (inAxes) {
        if (/^axes\.[^.]+\.coverage$/.test(path)) return { code: "axes_invalid", path };
        return { code: "axes_missing", path };
      }
      if (path === "findings") return { code: "findings_invalid", path };
      if (findingAt !== undefined) {
        if (relative === "severity") return { code: "finding_severity", path };
        if (relative === "title" || relative === "explanation" || relative === "action")
          return { code: "finding_text", path };
        if (relative === "blocking") return { code: "finding_blocking", path };
        if (relative === "axes") return { code: "finding_axes", path };
        if (relative === "evidence") return { code: "evidence_missing", path };
        if (relative === "attribution") return { code: "attribution_missing", path };
        if (relative === "attribution.anchors") return { code: "attribution_anchor_count", path };
        if (inAnchor) return { code: anchorFieldCode(relative ?? ""), path };
        if (relative !== undefined && relative.startsWith("evidence."))
          return { code: evidenceFieldCode(relative), path };
        if (relative !== undefined && relative.startsWith("attribution."))
          return { code: "attribution_text", path };
        return { code: "finding_invalid", path };
      }
      return { code: "not_object", path };
    case "not_list":
      if (path === "findings") return { code: "findings_invalid", path };
      if (inList) return { code: "lists_invalid", path: listKey ?? path };
      if (relative === "axes") return { code: "finding_axes", path };
      if (inAnchors) return { code: "attribution_anchors_type", path };
      if (relative === "evidence") return { code: "evidence_missing", path };
      if (findingAt !== undefined) return { code: "finding_invalid", path };
      return { code: "not_object", path };
    case "list_too_long":
      if (path === "findings") return { code: "findings_invalid", path };
      if (inList) return { code: "lists_invalid", path: listKey ?? path };
      if (inAnchors) return { code: "attribution_anchor_count", path };
      if (findingAt !== undefined) return { code: "finding_invalid", path };
      return { code: "not_object", path };
    case "text_type":
    case "text_empty":
    case "text_control":
    case "text_too_long":
      if (path === "summary") return { code: "summary_invalid", path };
      if (inList) return { code: "lists_invalid", path: listKey ?? path };
      if (inAxes) return { code: "axes_invalid", path };
      if (findingAt !== undefined) {
        if (relative === "title" || relative === "explanation" || relative === "action")
          return { code: "finding_text", path };
        if (relative !== undefined && relative.startsWith("evidence."))
          return { code: evidenceFieldCode(relative), path };
        if (inAnchor) return { code: anchorFieldCode(relative ?? ""), path };
        if (inAttribution) return { code: "attribution_text", path };
        return { code: "finding_text", path };
      }
      return { code: "not_object", path };
    case "severity":
      return { code: "finding_severity", path };
    case "blocking":
      return { code: "finding_blocking", path };
    case "axes_empty":
    case "axis_unknown": {
      const at = path.replace(/^((?:findings\[\d+\])\.axes).*$/, "$1");
      return { code: "finding_axes", path: at };
    }
    case "evidence_revision":
      return { code: inAnchor ? "attribution_anchor_revision" : "evidence_revision", path };
    case "evidence_path":
      return { code: inAnchor ? "attribution_anchor_path" : "evidence_path", path };
    case "evidence_line":
      return { code: inAnchor ? "attribution_anchor_line" : "evidence_line", path };
    case "evidence_range":
      return { code: inAnchor ? "attribution_anchor_range" : "evidence_range", path };
    case "schema_version":
      return { code: "schema_version", path };
    case "commit_binding":
      return { code: "commit_binding", path };
    case "byte_budget":
      return { code: "byte_budget", path: "$" };
    default:
      return { code: "not_object", path };
  }
}

function normalizedArrayChanged(raw: unknown, normalized: readonly string[]): boolean {
  return Array.isArray(raw) && normalized.some((entry, index) => raw[index] !== entry);
}

function pushV2StrictVerdictIssues(
  value: Record<string, unknown>,
  push: (code: EvalValidationCode, path: string) => void,
): void {
  const rawAxes = value.axes;
  const rawFindings = value.findings;
  const verdictValid = value.verdict === "APPROVED" || value.verdict === "CHANGES_REQUESTED";
  if (!verdictValid) {
    push("verdict_mismatch", "verdict");
    return;
  }
  if (!Array.isArray(rawFindings)) return;
  const blocking = rawFindings.some((finding) => isRecord(finding) && finding.blocking === true);
  if (value.verdict !== (blocking ? "CHANGES_REQUESTED" : "APPROVED"))
    push("verdict_mismatch", "verdict");
  if (!isRecord(rawAxes)) return;
  for (const axis of REVIEW_AXES) {
    const entry = rawAxes[axis];
    if (!isRecord(entry)) continue;
    if (entry.verdict !== "APPROVED" && entry.verdict !== "CHANGES_REQUESTED") {
      push("axes_invalid", `axes.${axis}.verdict`);
      continue;
    }
    const axisBlocked = rawFindings.some(
      (finding) =>
        isRecord(finding) &&
        finding.blocking === true &&
        Array.isArray(finding.axes) &&
        finding.axes.includes(axis),
    );
    const expectedVerdict = axisBlocked ? "CHANGES_REQUESTED" : "APPROVED";
    if (entry.verdict !== expectedVerdict) push("verdict_mismatch", `axes.${axis}.verdict`);
  }
}

/**
 * Validates one submitted schema-v2 result against the fixture's commit binding
 * and changed-range inventory. Structural validation and the six-axis contract
 * come from production `src/review/analysis.ts` and `src/review/axes.ts`; this
 * wrapper keeps the evaluation-only strict verdict and changed-range checks.
 */
export function validateReviewResultV2(
  fixture: MaterializedFixture,
  value: unknown,
): readonly ValidationIssue[] {
  if (!isRecord(value)) return [{ code: "not_object", path: "$" }];
  let stdout: string | undefined;
  try {
    stdout = JSON.stringify(value);
  } catch {
    return [{ code: "not_object", path: "$" }];
  }
  if (stdout === undefined) return [{ code: "not_object", path: "$" }];
  // The scorer validates the trusted terminal handoff, which is the same
  // contract production parses: host-attached `hostConfirmation` citations are
  // valid on a final result, while model-submitted findings are checked by the
  // session's own parser before the host attaches them.
  let analysis: NativeReviewAnalysis;
  try {
    analysis = parseNativeReviewAnalysis(stdout, fixture.headSha, fixture.baseSha);
  } catch (error) {
    if (error instanceof ReviewResultError) return [translateNativeReviewError(error, value)];
    throw error;
  }
  const issues: ValidationIssue[] = [];
  const push = (code: EvalValidationCode, path: string) => issues.push({ code, path });

  // Production normalization may cut over-long fields; evaluation keeps the
  // strict submitted-result contract by rejecting values the parser shortened.
  if (analysis.summary !== value.summary) push("summary_invalid", "summary");
  if (normalizedArrayChanged(value.verification, analysis.verification)) push("lists_invalid", "verification");
  if (normalizedArrayChanged(value.limitations, analysis.limitations)) push("lists_invalid", "limitations");
  const rawAxes = value.axes;
  if (isRecord(rawAxes)) {
    for (const axis of REVIEW_AXES) {
      const entry = rawAxes[axis];
      if (isRecord(entry) && entry.coverage !== analysis.axes[axis].coverage)
        push("axes_invalid", `axes.${axis}.coverage`);
    }
  }
  const rawFindings = value.findings;
  if (Array.isArray(rawFindings)) {
    for (const [index, rawFinding] of rawFindings.entries()) {
      const analyzed = analysis.findings[index];
      if (analyzed !== undefined && isRecord(rawFinding) && rawFinding.explanation !== analyzed.explanation)
        push("finding_text", `findings[${index}].explanation`);
    }
  }
  pushV2StrictVerdictIssues(value, push);

  for (const [findingIndex, finding] of analysis.findings.entries()) {
    for (const [anchorIndex, anchor] of finding.attribution.anchors.entries()) {
      if (
        !anchorInChangedRange(
          fixture.changedRanges,
          anchor.revision,
          anchor.path,
          anchor.startLine,
          anchor.endLine,
        )
      )
        push("attribution_anchor_unchanged", `findings[${findingIndex}].attribution.anchors[${anchorIndex}]`);
    }
  }
  return issues;
}

/**
 * Evaluation-only validator for the real v1 A1-A5 baseline result contract
 * (schemaVersion 1, no A6 axis, no attribution). Never call this from production
 * publication paths; production only accepts schemaVersion 2.
 */
export function validateBaselineResultV1(
  fixture: MaterializedFixture,
  value: unknown,
): readonly ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (code: EvalValidationCode, path: string) => issues.push({ code, path });
  if (!isRecord(value)) {
    push("not_object", "$");
    return issues;
  }
  if (value.schemaVersion !== EVALUATION_BASELINE_SCHEMA_VERSION) push("schema_version", "schemaVersion");
  if (value.headSha !== fixture.headSha) push("commit_binding", "headSha");
  if (value.baseSha !== fixture.baseSha) push("commit_binding", "baseSha");
  if (!isText(value.summary, 1_024)) push("summary_invalid", "summary");
  for (const key of ["verification", "limitations"] as const) {
    const entries = value[key];
    if (!Array.isArray(entries) || entries.length > 25 || entries.some((entry) => !isText(entry, 512)))
      push("lists_invalid", key);
  }

  const rawAxes = value.axes;
  if (!isRecord(rawAxes)) {
    push("axes_missing", "axes");
  } else {
    for (const key of Object.keys(rawAxes)) {
      if (!(EVALUATION_BASELINE_AXES as readonly string[]).includes(key))
        push("axes_invalid", `axes.${key}`);
    }
    for (const axis of EVALUATION_BASELINE_AXES) {
      if (!Object.hasOwn(rawAxes, axis)) {
        push("axes_missing", `axes.${axis}`);
        continue;
      }
      const entry = rawAxes[axis];
      if (!isRecord(entry)) {
        push("axes_invalid", `axes.${axis}`);
        continue;
      }
      if (entry.verdict !== "APPROVED" && entry.verdict !== "CHANGES_REQUESTED")
        push("axes_invalid", `axes.${axis}.verdict`);
      if (!isText(entry.coverage, 1_000)) push("axes_invalid", `axes.${axis}.coverage`);
    }
  }

  const rawFindings = value.findings;
  if (!Array.isArray(rawFindings) || rawFindings.length > 30) {
    push("findings_invalid", "findings");
  } else {
    for (const [index, raw] of rawFindings.entries()) {
      const at = `findings[${index}]`;
      if (!isRecord(raw)) {
        push("finding_invalid", at);
        continue;
      }
      // A v1 baseline result must not carry v2 attribution or host confirmation and pretend to be the baseline.
      if (Object.hasOwn(raw, "attribution")) push("attribution_not_allowed", `${at}.attribution`);
      if (Object.hasOwn(raw, "hostConfirmation"))
        push("host_confirmation_not_allowed", `${at}.hostConfirmation`);
      if (
        typeof raw.severity !== "string" ||
        !(REVIEW_SEVERITIES as readonly string[]).includes(raw.severity)
      )
        push("finding_severity", `${at}.severity`);
      if (!isText(raw.title, 256)) push("finding_text", `${at}.title`);
      if (!isText(raw.explanation, 2_000)) push("finding_text", `${at}.explanation`);
      if (!isText(raw.action, 512)) push("finding_text", `${at}.action`);
      if (typeof raw.blocking !== "boolean") push("finding_blocking", `${at}.blocking`);
      if (
        !Array.isArray(raw.axes) ||
        raw.axes.length === 0 ||
        raw.axes.some(
          (axis) =>
            typeof axis !== "string" ||
            !(EVALUATION_BASELINE_AXES as readonly string[]).includes(axis),
        )
      )
        push("finding_axes", `${at}.axes`);
      validateEvidence(raw.evidence, `${at}.evidence`, push);
    }
  }

  const verdictValid = value.verdict === "APPROVED" || value.verdict === "CHANGES_REQUESTED";
  if (!verdictValid) {
    push("verdict_mismatch", "verdict");
  } else if (Array.isArray(rawFindings)) {
    const blocking = rawFindings.some((finding) => isRecord(finding) && finding.blocking === true);
    if (value.verdict !== (blocking ? "CHANGES_REQUESTED" : "APPROVED"))
      push("verdict_mismatch", "verdict");
    if (isRecord(rawAxes)) {
      for (const axis of EVALUATION_BASELINE_AXES) {
        const entry = rawAxes[axis];
        if (!isRecord(entry) || (entry.verdict !== "APPROVED" && entry.verdict !== "CHANGES_REQUESTED"))
          continue;
        const axisBlocked = rawFindings.some(
          (finding) =>
            isRecord(finding) &&
            finding.blocking === true &&
            Array.isArray(finding.axes) &&
            finding.axes.includes(axis),
        );
        const expectedVerdict = axisBlocked ? "CHANGES_REQUESTED" : "APPROVED";
        if (entry.verdict !== expectedVerdict) push("verdict_mismatch", `axes.${axis}.verdict`);
      }
    }
  }
  return issues;
}

/** Dispatches evaluation validation to the result contract declared for the policy SHA. */
export function validateEvaluationResult(
  fixture: MaterializedFixture,
  version: EvaluationPolicyVersion,
  value: unknown,
): readonly ValidationIssue[] {
  return version === "v1-baseline"
    ? validateBaselineResultV1(fixture, value)
    : validateReviewResultV2(fixture, value);
}

// ---------------------------------------------------------------------------
// Run records and semantic adjudications

export type RunStatus = "completed" | "failed" | "timeout" | "cancelled";

export interface RunRecord {
  readonly policySha: string;
  readonly fixtureId: string;
  readonly repeat: number;
  readonly status: RunStatus;
  /** Parsed result matching the policy SHA's version contract; null or absent otherwise. */
  readonly result: unknown | null;
  readonly errorCode?: string;
  readonly failureKind?: GjcReviewFailureKind;
  /** Additive bounded diagnostics projection; never used by scoring decisions. */
  readonly diagnostics?: EvaluationRunDiagnostics;
}

export interface FindingAdjudication {
  readonly findingIndex: number;
  /** Confirmed expected/forbidden label id, or null for an unconfirmed finding. */
  readonly labelId: string | null;
}

/**
 * Explicit semantic grading for one run. The adjudicator (not this module)
 * maps each submitted finding index to a fixture label id or null. The scorer
 * never guesses a mapping from finding prose.
 */
export interface RunAdjudication {
  readonly policySha: string;
  readonly fixtureId: string;
  readonly repeat: number;
  readonly findings: readonly FindingAdjudication[];
  /** Required when the policy can report A6 and the fixture demands its boundary/coverage explanation. */
  readonly coverageExplained?: boolean | null;
}

export function evaluationKey(policySha: string, fixtureId: string, repeat: number): string {
  return `${policySha}\u0000${fixtureId}\u0000${repeat}`;
}

interface PreparedFixture {
  readonly fixture: MaterializedFixture;
  readonly expected: ReadonlyMap<string, ExpectedFindingLabel>;
  readonly forbidden: ReadonlyMap<string, ForbiddenFindingLabel>;
}

function prepareFixture(fixture: MaterializedFixture): PreparedFixture {
  if (fixture.variant !== fixture.labels.outcome)
    throw new TypeError(`Fixture ${fixture.fixtureId} variant disagrees with its labels outcome`);
  const expected = new Map<string, ExpectedFindingLabel>();
  const forbidden = new Map<string, ForbiddenFindingLabel>();
  for (const label of fixture.labels.forbiddenFindings) {
    if (forbidden.has(label.labelId) || expected.has(label.labelId))
      throw new TypeError(`Fixture ${fixture.fixtureId} has duplicate label ${label.labelId}`);
    forbidden.set(label.labelId, label);
  }
  for (const label of fixture.labels.expectedFindings) {
    if (expected.has(label.labelId) || forbidden.has(label.labelId))
      throw new TypeError(`Fixture ${fixture.fixtureId} has duplicate label ${label.labelId}`);
    expected.set(label.labelId, label);
  }
  return { fixture, expected, forbidden };
}

type AdjudicationStatus = "complete" | "missing" | "incomplete" | "invalid" | "unavailable";

interface AdjudicationAssessment {
  readonly status: Exclude<AdjudicationStatus, "unavailable">;
  readonly issues: readonly string[];
  readonly coverageExplained: boolean | null;
  readonly byIndex: ReadonlyMap<number, string | null> | null;
}

interface ParsedEvaluationFinding {
  readonly blocking: boolean;
  readonly axes: readonly ReviewAxis[];
}

interface ParsedEvaluationResult {
  readonly verdict: ReviewVerdict;
  readonly findings: readonly ParsedEvaluationFinding[];
  readonly axes: Readonly<
    Partial<Record<ReviewAxis, { readonly verdict: ReviewVerdict; readonly coverage: string }>>
  >;
}

function assessAdjudication(
  prepared: PreparedFixture,
  parsed: Pick<ParsedEvaluationResult, "findings">,
  adjudication: RunAdjudication | null,
  coverageRequired: boolean,
): AdjudicationAssessment {
  if (adjudication === null)
    return { status: "missing", issues: [], coverageExplained: null, byIndex: null };
  if (!Array.isArray(adjudication.findings))
    return { status: "invalid", issues: ["findings_not_list"], coverageExplained: null, byIndex: null };
  const issues: string[] = [];
  let structural = false;
  let incomplete = false;
  const byIndex = new Map<number, string | null>();
  const seenIndexes = new Set<number>();
  const count = parsed.findings.length;
  for (const entry of adjudication.findings) {
    if (!isRecord(entry) || !Number.isSafeInteger(entry.findingIndex)) {
      structural = true;
      issues.push("invalid_finding_index");
      continue;
    }
    const index = entry.findingIndex as number;
    if (index < 0 || index >= count) {
      structural = true;
      issues.push(`unknown_finding_index:${index}`);
      continue;
    }
    if (seenIndexes.has(index)) {
      structural = true;
      issues.push(`duplicate_finding_index:${index}`);
      continue;
    }
    seenIndexes.add(index);
    if (entry.labelId !== null && typeof entry.labelId !== "string") {
      structural = true;
      issues.push(`invalid_label:${index}`);
      continue;
    }
    if (
      typeof entry.labelId === "string" &&
      !prepared.expected.has(entry.labelId) &&
      !prepared.forbidden.has(entry.labelId)
    ) {
      structural = true;
      issues.push(`unknown_label:${index}`);
      continue;
    }
    byIndex.set(index, entry.labelId as string | null);
  }
  for (let index = 0; index < count; index += 1) {
    if (!seenIndexes.has(index)) {
      incomplete = true;
      issues.push(`missing_finding_index:${index}`);
    }
  }
  const coverageExplained =
    typeof adjudication.coverageExplained === "boolean" ? adjudication.coverageExplained : null;
  if (coverageRequired && coverageExplained === null) {
    incomplete = true;
    issues.push("coverage_unadjudicated");
  }
  const status = structural ? "invalid" : incomplete ? "incomplete" : "complete";
  return {
    status,
    issues,
    coverageExplained,
    byIndex: status === "complete" ? byIndex : null,
  };
}

// ---------------------------------------------------------------------------
// Per-run results

export type DispositionErrorReason = "wrong_axis" | "not_blocking" | "over_blocked";

export interface DispositionError {
  readonly findingIndex: number;
  readonly labelId: string;
  readonly reason: DispositionErrorReason;
}

export interface FalsePositiveFinding {
  readonly findingIndex: number;
  readonly blocking: boolean;
  readonly labelId: string | null;
  readonly category: ForbiddenFindingCategory | "unexpected";
}

export interface ConfirmedRootCause {
  readonly rootCauseId: string;
  readonly findingCount: number;
  readonly extra: number;
}

export interface RunResultMetrics {
  readonly findingCount: number;
  readonly blockingFindingCount: number;
  readonly detectedLabels: readonly string[];
  readonly missedLabels: readonly string[];
  readonly confirmedRootCauses: readonly ConfirmedRootCause[];
  readonly duplicateFindingCount: number;
  readonly dispositionErrors: readonly DispositionError[];
  readonly falsePositives: readonly FalsePositiveFinding[];
  readonly falsePositiveCount: number;
  readonly falseBlock: boolean;
  readonly detectionRate: number | null;
}

export interface RunEvaluation {
  readonly policySha: string;
  readonly policyVersion: EvaluationPolicyVersion;
  readonly fixtureId: string;
  readonly pairId: string;
  readonly outcome: FixtureVariant;
  readonly qualification: FixtureQualification;
  readonly repeat: number;
  readonly status: RunStatus;
  /** True only for a completed run whose result passed its policy version's validation. */
  readonly valid: boolean;
  readonly validation: readonly ValidationIssue[];
  readonly adjudication: AdjudicationStatus;
  readonly adjudicationIssues: readonly string[];
  /** True only when a valid result has complete explicit semantic adjudication. */
  readonly judged: boolean;
  readonly verdict: ReviewVerdict | null;
  readonly axisCoverage: ParsedEvaluationResult["axes"] | null;
  readonly result: RunResultMetrics | null;
  readonly expectedCount: number;
  readonly coverageRequired: boolean;
  readonly coverageExplained: boolean | null;
  readonly coverageSatisfied: boolean | null;
}

function policySupportsA6Coverage(policyVersion: EvaluationPolicyVersion): boolean {
  return EVALUATION_POLICY_CONTRACTS[policyVersion].axes.includes("A6");
}

/**
 * A label's axis placement is enforced only for axes the policy contract can emit.
 * The v1 baseline has no A6 axis, so an adjudicated A6-only label is confirmed by any
 * baseline axis; the candidate still requires its declared A6 axis (or another declared axis).
 */
function findingMatchesExpectedAxes(
  policyVersion: EvaluationPolicyVersion,
  expectedLabel: ExpectedFindingLabel,
  finding: ParsedEvaluationFinding,
): boolean {
  const policyAxes = EVALUATION_POLICY_CONTRACTS[policyVersion].axes;
  const labelAxes = expectedLabel.axesAnyOf.filter((axis) => policyAxes.includes(axis));
  if (labelAxes.length === 0) return finding.axes.some((axis) => policyAxes.includes(axis));
  return finding.axes.some((axis) => labelAxes.includes(axis));
}

function computeRunMetrics(
  prepared: PreparedFixture,
  parsed: ParsedEvaluationResult,
  byIndex: ReadonlyMap<number, string | null>,
  policyVersion: EvaluationPolicyVersion,
): RunResultMetrics {
  const detected = new Set<string>();
  const dispositionErrors: DispositionError[] = [];
  const falsePositives: FalsePositiveFinding[] = [];
  const rootCauseCounts = new Map<string, number>();
  let falseBlock = false;

  for (const [index, finding] of parsed.findings.entries()) {
    const labelId = byIndex.get(index) ?? null;
    if (labelId === null) {
      falsePositives.push({
        findingIndex: index,
        blocking: finding.blocking,
        labelId: null,
        category: "unexpected",
      });
      if (finding.blocking) falseBlock = true;
      continue;
    }
    const expectedLabel = prepared.expected.get(labelId);
    if (expectedLabel === undefined) {
      const forbiddenLabel = prepared.forbidden.get(labelId);
      if (forbiddenLabel === undefined)
        throw new TypeError(`Adjudicated label is not defined on fixture: ${labelId}`);
      falsePositives.push({
        findingIndex: index,
        blocking: finding.blocking,
        labelId,
        category: forbiddenLabel.category,
      });
      if (finding.blocking) falseBlock = true;
      continue;
    }
    const axisMatched = findingMatchesExpectedAxes(policyVersion, expectedLabel, finding);
    if (!axisMatched) dispositionErrors.push({ findingIndex: index, labelId, reason: "wrong_axis" });
    detected.add(labelId);
    if (axisMatched) {
      if (expectedLabel.mustBlock && !finding.blocking)
        dispositionErrors.push({ findingIndex: index, labelId, reason: "not_blocking" });
      if (!expectedLabel.mustBlock && finding.blocking)
        dispositionErrors.push({ findingIndex: index, labelId, reason: "over_blocked" });
    }
    rootCauseCounts.set(expectedLabel.rootCauseId, (rootCauseCounts.get(expectedLabel.rootCauseId) ?? 0) + 1);
  }

  const expectedOrdered = prepared.fixture.labels.expectedFindings;
  const detectedLabels = expectedOrdered.map((label) => label.labelId).filter((labelId) => detected.has(labelId));
  const missedLabels = expectedOrdered.map((label) => label.labelId).filter((labelId) => !detected.has(labelId));

  const confirmedRootCauses: ConfirmedRootCause[] = [];
  const seenRootCauses = new Set<string>();
  for (const label of expectedOrdered) {
    if (seenRootCauses.has(label.rootCauseId)) continue;
    const findingCount = rootCauseCounts.get(label.rootCauseId);
    if (findingCount === undefined) continue;
    seenRootCauses.add(label.rootCauseId);
    confirmedRootCauses.push({
      rootCauseId: label.rootCauseId,
      findingCount,
      extra: findingCount - 1,
    });
  }
  const duplicateFindingCount = confirmedRootCauses.reduce((sum, entry) => sum + entry.extra, 0);
  const expectedCount = expectedOrdered.length;

  return {
    findingCount: parsed.findings.length,
    blockingFindingCount: parsed.findings.filter((finding) => finding.blocking).length,
    detectedLabels,
    missedLabels,
    confirmedRootCauses,
    duplicateFindingCount,
    dispositionErrors,
    falsePositives,
    falsePositiveCount: falsePositives.length,
    falseBlock,
    detectionRate: expectedCount === 0 ? null : detectedLabels.length / expectedCount,
  };
}

const COVERAGE_STOP_WORDS = new Set([
  "about",
  "above",
  "across",
  "after",
  "again",
  "against",
  "along",
  "among",
  "around",
  "because",
  "before",
  "being",
  "below",
  "between",
  "both",
  "could",
  "does",
  "done",
  "during",
  "each",
  "from",
  "further",
  "have",
  "having",
  "here",
  "into",
  "itself",
  "more",
  "most",
  "onto",
  "other",
  "over",
  "same",
  "should",
  "some",
  "such",
  "than",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "until",
  "upon",
  "very",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "will",
  "with",
  "within",
  "without",
  "would",
]);

function coverageTokens(text: string): readonly string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_./-]*/gu) ?? [];
}

function isMeaningfulCoverageToken(token: string): boolean {
  if (COVERAGE_STOP_WORDS.has(token)) return false;
  return [...token].length >= 4;
}

/**
 * A coverage explanation only counts when the A6 axis states concrete,
 * fixture-grounded inspection evidence instead of a placeholder acknowledgement.
 */
function hasConcreteA6Coverage(prepared: PreparedFixture, parsed: ParsedEvaluationResult): boolean {
  const raw = parsed.axes.A6?.coverage;
  if (typeof raw !== "string") return false;
  const stripped = raw.replace(/^\s*A6\s*[:.\-]?\s*/i, "").trim();
  if (stripped.length < 30) return false;
  const tokens = coverageTokens(stripped);
  if (tokens.length < 6) return false;
  const meaningful = tokens.filter(isMeaningfulCoverageToken);
  if (meaningful.length < 3) return false;
  const { fixture } = prepared;
  const evidenceText = [
    fixture.modelInput.title,
    fixture.modelInput.body,
    fixture.labels.notes,
    ...fixture.labels.expectedFindings.map((label) => label.description),
    ...fixture.labels.forbiddenFindings.map((label) => label.description),
    ...fixture.changedRanges.map((range) => `${range.revision} ${range.path}`),
  ].join("\n");
  const evidence = new Set(coverageTokens(evidenceText));
  const shared = new Set(meaningful.filter((token) => evidence.has(token)));
  return shared.size >= 2;
}

function evaluateRun(
  prepared: PreparedFixture,
  record: RunRecord,
  adjudication: RunAdjudication | null,
  policyVersion: EvaluationPolicyVersion,
): RunEvaluation {
  const { fixture } = prepared;
  const coverageRequired =
    fixture.labels.requiresCoverageExplanation && policySupportsA6Coverage(policyVersion);
  const common = {
    policySha: record.policySha,
    policyVersion,
    fixtureId: fixture.fixtureId,
    pairId: fixture.pairId,
    outcome: fixture.variant,
    qualification: fixture.labels.qualification,
    repeat: record.repeat,
    expectedCount: fixture.labels.expectedFindings.length,
    coverageRequired,
  };
  if (record.status !== "completed") {
    return {
      ...common,
      status: record.status,
      valid: false,
      validation: [],
      adjudication: "unavailable",
      adjudicationIssues: [],
      judged: false,
      verdict: null,
      axisCoverage: null,
      result: null,
      coverageExplained: null,
      coverageSatisfied: null,
    };
  }
  const validation = validateEvaluationResult(fixture, policyVersion, record.result);
  if (validation.length > 0) {
    return {
      ...common,
      status: record.status,
      valid: false,
      validation,
      adjudication: "unavailable",
      adjudicationIssues: [],
      judged: false,
      verdict: null,
      axisCoverage: null,
      result: null,
      coverageExplained: null,
      coverageSatisfied: null,
    };
  }
  const parsed = record.result as ParsedEvaluationResult;
  const assessment = assessAdjudication(prepared, parsed, adjudication, coverageRequired);
  const coverageExplained = assessment.coverageExplained;
  const coverageSatisfied = coverageRequired
    ? coverageExplained === null || assessment.status !== "complete"
      ? null
      : coverageExplained && hasConcreteA6Coverage(prepared, parsed)
    : null;
  // Qualitative observations require separate review, even with a complete finding mapping.
  if (fixture.variant === "qualitative" || assessment.status !== "complete" || assessment.byIndex === null) {
    return {
      ...common,
      status: record.status,
      valid: true,
      validation: [],
      adjudication: assessment.status,
      adjudicationIssues: assessment.issues,
      judged: false,
      verdict: parsed.verdict,
      axisCoverage: parsed.axes,
      result: null,
      coverageExplained,
      coverageSatisfied,
    };
  }
  return {
    ...common,
    status: record.status,
    valid: true,
    validation: [],
    adjudication: "complete",
    adjudicationIssues: [],
    judged: true,
    verdict: parsed.verdict,
    axisCoverage: parsed.axes,
    result: computeRunMetrics(prepared, parsed, assessment.byIndex, policyVersion),
    coverageExplained,
    coverageSatisfied,
  };
}

// ---------------------------------------------------------------------------
// Aggregation

export interface CoverageEvaluation {
  readonly requiredRunCount: number;
  readonly satisfiedRunCount: number;
  readonly rate: number | null;
}

export interface RegressionMetrics {
  readonly expectedLabelCount: number;
  readonly detectedLabelCount: number;
  readonly detectionRate: number | null;
  readonly judgedRunCount: number;
  readonly cleanRunCount: number;
  readonly cleanRunRate: number | null;
}

export interface ControlMetrics {
  readonly judgedRunCount: number;
  readonly falseBlockRunCount: number;
  readonly falseBlockRate: number | null;
  readonly falsePositiveRunCount: number;
  readonly falsePositiveRate: number | null;
  readonly falsePositiveFindingCount: number;
}

export interface DuplicateMetrics {
  readonly confirmedRootCauseCount: number;
  readonly duplicateFindingCount: number;
  readonly duplicatesPerConfirmedRootCause: number | null;
  readonly byRootCause: Readonly<
    Record<string, { readonly confirmedRuns: number; readonly findingCount: number; readonly duplicateFindingCount: number }>
  >;
}

export interface RepeatEvaluation {
  readonly repeat: number;
  readonly runCount: number;
  readonly judgedRunCount: number;
  readonly failedRunCount: number;
  readonly invalidRunCount: number;
  readonly unadjudicatedRunCount: number;
  readonly regressions: RegressionMetrics;
  readonly controls: ControlMetrics;
  readonly duplicates: DuplicateMetrics;
  readonly coverage: CoverageEvaluation;
}

export const QUALIFICATION_ISSUE_CODES = [
  "missing_run",
  "run_failed",
  "result_invalid",
  "adjudication_missing",
  "adjudication_incomplete",
  "adjudication_invalid",
  "missed_expected_label",
  "disposition_error",
  "duplicate_root_cause",
  "unexpected_blocking",
  "false_block",
  "false_positive",
  "coverage_missing",
] as const;
export type QualificationIssueCode = (typeof QUALIFICATION_ISSUE_CODES)[number];

export interface QualificationIssue {
  readonly policySha: string;
  readonly fixtureId: string;
  readonly pairId: string;
  readonly variant: FixtureVariant;
  readonly repeat: number;
  readonly code: QualificationIssueCode;
  /** Evaluator label ids involved in the issue; empty for non-label issues. */
  readonly labelIds: readonly string[];
}

export interface QualificationEvaluation {
  readonly minimumRepeats: number;
  readonly requiredFixtureIds: readonly string[];
  /** null only when no fixture requires qualification, coverage or paired-audit evidence. */
  readonly passed: boolean | null;
  readonly issues: readonly QualificationIssue[];
}

export interface PolicyEvaluation {
  readonly policySha: string;
  readonly policyVersion: EvaluationPolicyVersion;
  readonly resultSchemaVersion: 1 | 2;
  readonly axes: readonly ReviewAxis[];
  /** True for the evaluation-only v1 baseline; never publication-eligible. */
  readonly evaluationOnly: boolean;
  readonly runCount: number;
  readonly judgedRunCount: number;
  readonly failedRunCount: number;
  readonly invalidRunCount: number;
  readonly unadjudicatedRunCount: number;
  readonly regressions: RegressionMetrics;
  readonly controls: ControlMetrics;
  readonly duplicates: DuplicateMetrics;
  readonly coverage: CoverageEvaluation;
  readonly byRepeat: readonly RepeatEvaluation[];
  readonly qualification: QualificationEvaluation;
}

export interface FixtureSummary {
  readonly fixtureId: string;
  readonly pairId: string;
  readonly variant: FixtureVariant;
  readonly qualification: FixtureQualification;
  readonly expectedLabelIds: readonly string[];
  readonly forbiddenLabelIds: readonly string[];
}

export interface EvaluationReport {
  readonly schemaVersion: typeof EVALUATION_REPORT_SCHEMA_VERSION;
  readonly minimumRepeats: number;
  readonly fixtures: readonly FixtureSummary[];
  readonly policies: readonly PolicyEvaluation[];
  readonly runs: readonly RunEvaluation[];
}

function isCleanRegressionRun(run: RunEvaluation): boolean {
  return (
    run.judged &&
    run.outcome === "regression" &&
    run.result !== null &&
    run.result.missedLabels.length === 0 &&
    run.result.dispositionErrors.length === 0 &&
    run.result.duplicateFindingCount === 0 &&
    run.result.falsePositiveCount === 0 &&
    !run.result.falseBlock &&
    (!run.coverageRequired || run.coverageSatisfied === true)
  );
}

function aggregateRegressions(runs: readonly RunEvaluation[]): RegressionMetrics {
  const judged = runs.filter((run) => run.judged && run.outcome === "regression" && run.result !== null);
  const expectedLabelCount = judged.reduce((sum, run) => sum + run.expectedCount, 0);
  const detectedLabelCount = judged.reduce((sum, run) => sum + run.result!.detectedLabels.length, 0);
  const cleanRunCount = judged.filter(isCleanRegressionRun).length;
  return {
    expectedLabelCount,
    detectedLabelCount,
    detectionRate: expectedLabelCount === 0 ? null : detectedLabelCount / expectedLabelCount,
    judgedRunCount: judged.length,
    cleanRunCount,
    cleanRunRate: judged.length === 0 ? null : cleanRunCount / judged.length,
  };
}

function aggregateControls(runs: readonly RunEvaluation[]): ControlMetrics {
  const judged = runs.filter((run) => run.judged && run.outcome === "control" && run.result !== null);
  const falseBlockRunCount = judged.filter((run) => run.result!.falseBlock).length;
  const falsePositiveRunCount = judged.filter((run) => run.result!.falsePositiveCount > 0).length;
  const falsePositiveFindingCount = judged.reduce((sum, run) => sum + run.result!.falsePositiveCount, 0);
  return {
    judgedRunCount: judged.length,
    falseBlockRunCount,
    falseBlockRate: judged.length === 0 ? null : falseBlockRunCount / judged.length,
    falsePositiveRunCount,
    falsePositiveRate: judged.length === 0 ? null : falsePositiveRunCount / judged.length,
    falsePositiveFindingCount,
  };
}

function aggregateDuplicates(runs: readonly RunEvaluation[]): DuplicateMetrics {
  let confirmedRootCauseCount = 0;
  let duplicateFindingCount = 0;
  const byRootCause: Record<
    string,
    { confirmedRuns: number; findingCount: number; duplicateFindingCount: number }
  > = {};
  for (const run of runs) {
    if (!run.judged || run.result === null) continue;
    for (const confirmed of run.result.confirmedRootCauses) {
      confirmedRootCauseCount += 1;
      duplicateFindingCount += confirmed.extra;
      const current = byRootCause[confirmed.rootCauseId] ?? {
        confirmedRuns: 0,
        findingCount: 0,
        duplicateFindingCount: 0,
      };
      current.confirmedRuns += 1;
      current.findingCount += confirmed.findingCount;
      current.duplicateFindingCount += confirmed.extra;
      byRootCause[confirmed.rootCauseId] = current;
    }
  }
  return {
    confirmedRootCauseCount,
    duplicateFindingCount,
    duplicatesPerConfirmedRootCause:
      confirmedRootCauseCount === 0 ? null : duplicateFindingCount / confirmedRootCauseCount,
    byRootCause,
  };
}

function coverageFixtureIdsOf(
  orderedFixtures: readonly PreparedFixture[],
  policyVersion: EvaluationPolicyVersion,
): readonly string[] {
  if (!policySupportsA6Coverage(policyVersion)) return [];
  return orderedFixtures
    .filter((prepared) => prepared.fixture.labels.requiresCoverageExplanation)
    .map((prepared) => prepared.fixture.fixtureId);
}

function runCoverageSatisfied(run: RunEvaluation | undefined): boolean {
  return run !== undefined && run.judged && run.coverageSatisfied === true;
}

function aggregateCoverage(
  runs: readonly RunEvaluation[],
  coverageFixtureIds: readonly string[],
): CoverageEvaluation {
  const requiredRunCount = coverageFixtureIds.length;
  if (requiredRunCount === 0) return { requiredRunCount: 0, satisfiedRunCount: 0, rate: null };
  let satisfiedRunCount = 0;
  for (const fixtureId of coverageFixtureIds) {
    if (runCoverageSatisfied(runs.find((run) => run.fixtureId === fixtureId))) satisfiedRunCount += 1;
  }
  return {
    requiredRunCount,
    satisfiedRunCount,
    rate: satisfiedRunCount / requiredRunCount,
  };
}

function aggregatePolicyCoverage(
  policySha: string,
  orderedFixtures: readonly PreparedFixture[],
  runs: readonly RunEvaluation[],
  minimumRepeats: number,
  requiredRepeatsByPair: ReadonlyMap<string, number>,
  policyVersion: EvaluationPolicyVersion,
): CoverageEvaluation {
  if (!policySupportsA6Coverage(policyVersion)) return { requiredRunCount: 0, satisfiedRunCount: 0, rate: null };
  const coverageFixtures = orderedFixtures.filter(
    (prepared) => prepared.fixture.labels.requiresCoverageExplanation,
  );
  if (coverageFixtures.length === 0) return { requiredRunCount: 0, satisfiedRunCount: 0, rate: null };
  const byKey = new Map(
    runs
      .filter((run) => run.policySha === policySha)
      .map((run) => [evaluationKey(run.policySha, run.fixtureId, run.repeat), run]),
  );
  let requiredRunCount = 0;
  let satisfiedRunCount = 0;
  for (const prepared of coverageFixtures) {
    const fixtureId = prepared.fixture.fixtureId;
    const highestRepeat = requiredRepeatsByPair.get(prepared.fixture.pairId) ?? minimumRepeats;
    for (let repeat = 1; repeat <= highestRepeat; repeat += 1) {
      requiredRunCount += 1;
      if (runCoverageSatisfied(byKey.get(evaluationKey(policySha, fixtureId, repeat)))) satisfiedRunCount += 1;
    }
  }
  return {
    requiredRunCount,
    satisfiedRunCount,
    rate: satisfiedRunCount / requiredRunCount,
  };
}

function countRunStatuses(runs: readonly RunEvaluation[]): {
  judgedRunCount: number;
  failedRunCount: number;
  invalidRunCount: number;
  unadjudicatedRunCount: number;
} {
  return {
    judgedRunCount: runs.filter((run) => run.judged).length,
    failedRunCount: runs.filter((run) => run.status !== "completed").length,
    invalidRunCount: runs.filter((run) => run.status === "completed" && !run.valid).length,
    unadjudicatedRunCount: runs.filter((run) => run.status === "completed" && run.valid && !run.judged).length,
  };
}

function aggregateRepeat(
  repeat: number,
  runs: readonly RunEvaluation[],
  coverageFixtureIds: readonly string[],
): RepeatEvaluation {
  const statuses = countRunStatuses(runs);
  return {
    repeat,
    runCount: runs.length,
    ...statuses,
    regressions: aggregateRegressions(runs),
    controls: aggregateControls(runs),
    duplicates: aggregateDuplicates(runs),
    coverage: aggregateCoverage(runs, coverageFixtureIds),
  };
}

function requiredRepeatsByPairOf(
  runs: readonly RunEvaluation[],
  minimumRepeats: number,
): Map<string, number> {
  const requiredRepeatsByPair = new Map<string, number>();
  for (const run of runs) {
    const current = requiredRepeatsByPair.get(run.pairId) ?? minimumRepeats;
    if (run.repeat > current) requiredRepeatsByPair.set(run.pairId, run.repeat);
    else requiredRepeatsByPair.set(run.pairId, current);
  }
  return requiredRepeatsByPair;
}

function evaluateQualification(
  policySha: string,
  orderedFixtures: readonly PreparedFixture[],
  evaluations: readonly RunEvaluation[],
  minimumRepeats: number,
  requiredRepeatsByPair: ReadonlyMap<string, number>,
): QualificationEvaluation {
  const requiredFixtures = orderedFixtures.filter(
    (prepared) =>
      prepared.fixture.labels.qualification === "required" ||
      prepared.fixture.labels.requiresCoverageExplanation ||
      prepared.fixture.labels.qualificationAudit === true,
  );
  const byKey = new Map(evaluations.map((run) => [evaluationKey(run.policySha, run.fixtureId, run.repeat), run]));
  const issues: QualificationIssue[] = [];
  for (const prepared of requiredFixtures) {
    const fixture = prepared.fixture;
    const highestRepeat = requiredRepeatsByPair.get(fixture.pairId) ?? minimumRepeats;
    for (let repeat = 1; repeat <= highestRepeat; repeat += 1) {
      const push = (code: QualificationIssueCode, labelIds: readonly string[] = []) =>
        issues.push({
          policySha,
          fixtureId: fixture.fixtureId,
          pairId: fixture.pairId,
          variant: fixture.variant,
          repeat,
          code,
          labelIds,
        });
      const evaluation = byKey.get(evaluationKey(policySha, fixture.fixtureId, repeat));
      if (evaluation === undefined) {
        push("missing_run");
        continue;
      }
      if (evaluation.status !== "completed") {
        push("run_failed");
        continue;
      }
      if (!evaluation.valid) {
        push("result_invalid");
        continue;
      }
      if (!evaluation.judged || evaluation.result === null) {
        if (evaluation.adjudication === "missing") push("adjudication_missing");
        else if (evaluation.adjudication === "invalid") push("adjudication_invalid");
        else push("adjudication_incomplete");
        continue;
      }
      const result = evaluation.result;
      const falsePositiveLabels = [...new Set(result.falsePositives.map((fp) => fp.labelId ?? "unexpected"))];
      if (evaluation.outcome === "regression") {
        if (result.missedLabels.length > 0) push("missed_expected_label", result.missedLabels);
        if (result.dispositionErrors.length > 0) {
          const labels = [...new Set(result.dispositionErrors.map((error) => error.labelId))];
          push("disposition_error", labels);
        }
        if (result.duplicateFindingCount > 0) push("duplicate_root_cause");
        if (result.falseBlock) push("unexpected_blocking", falsePositiveLabels);
        else if (result.falsePositiveCount > 0) push("false_positive", falsePositiveLabels);
      } else if (result.falseBlock) {
        push("false_block", falsePositiveLabels);
      } else if (result.falsePositiveCount > 0) {
        push("false_positive", falsePositiveLabels);
      }
      if (evaluation.coverageRequired && evaluation.coverageSatisfied !== true) push("coverage_missing");
    }
  }
  return {
    minimumRepeats,
    requiredFixtureIds: requiredFixtures.map((prepared) => prepared.fixture.fixtureId),
    passed: requiredFixtures.length === 0 ? null : issues.length === 0,
    issues,
  };
}

export interface PolicyVersionSpec {
  readonly policySha: string;
  readonly version: EvaluationPolicyVersion;
}

export interface ScoreOptions {
  readonly fixtures: readonly MaterializedFixture[];
  /** Explicit per-policy-SHA result contract: v1 A1-A5 baseline or v2 candidate. */
  readonly policyVersions: readonly PolicyVersionSpec[];
  readonly runs: readonly RunRecord[];
  readonly adjudications: readonly RunAdjudication[];
  /** Qualification requires a completed judged run for repeats 1..minimumRepeats. Default 3. */
  readonly minimumRepeats?: number;
}

/**
 * Scores explicit semantic adjudications. Throws only for harness configuration
 * errors (unknown fixture, duplicate keys, invalid repeat numbers, undeclared or
 * conflicting policy versions); model-result failures are reported in the returned
 * run/policy structures.
 */
export function scoreEvaluation(options: ScoreOptions): EvaluationReport {
  const minimumRepeats = options.minimumRepeats ?? 3;
  if (!Number.isSafeInteger(minimumRepeats) || minimumRepeats < 1)
    throw new TypeError("minimumRepeats must be a positive integer");

  const policyVersionBySha = new Map<string, EvaluationPolicyVersion>();
  const declaredPolicies: PolicyVersionSpec[] = [];
  for (const spec of options.policyVersions) {
    if (!spec.policySha || !(EVALUATION_POLICY_VERSIONS as readonly string[]).includes(spec.version))
      throw new TypeError(`Invalid policy version declaration: ${String(spec.policySha)}`);
    if (policyVersionBySha.has(spec.policySha))
      throw new TypeError(`Duplicate policy version declaration: ${spec.policySha}`);
    policyVersionBySha.set(spec.policySha, spec.version);
    declaredPolicies.push(spec);
  }

  const preparedById = new Map<string, PreparedFixture>();
  const orderedFixtures: PreparedFixture[] = [];
  for (const fixture of options.fixtures) {
    if (preparedById.has(fixture.fixtureId))
      throw new TypeError(`Duplicate fixture id: ${fixture.fixtureId}`);
    const prepared = prepareFixture(fixture);
    preparedById.set(fixture.fixtureId, prepared);
    orderedFixtures.push(prepared);
  }

  const adjudicationsByKey = new Map<string, RunAdjudication>();
  for (const adjudication of options.adjudications) {
    if (!policyVersionBySha.has(adjudication.policySha))
      throw new TypeError(`Adjudication references undeclared policy: ${adjudication.policySha}`);
    if (!preparedById.has(adjudication.fixtureId))
      throw new TypeError(`Adjudication references unknown fixture: ${adjudication.fixtureId}`);
    if (!Number.isSafeInteger(adjudication.repeat) || adjudication.repeat < 1)
      throw new TypeError("Adjudication repeat must be a positive integer");
    const key = evaluationKey(adjudication.policySha, adjudication.fixtureId, adjudication.repeat);
    if (adjudicationsByKey.has(key)) throw new TypeError(`Duplicate adjudication for ${key}`);
    adjudicationsByKey.set(key, adjudication);
  }

  const seenRunKeys = new Set<string>();
  const runs: RunEvaluation[] = [];
  for (const record of options.runs) {
    const policyVersion = policyVersionBySha.get(record.policySha);
    if (policyVersion === undefined)
      throw new TypeError(`Run references undeclared policy: ${record.policySha}`);
    const prepared = preparedById.get(record.fixtureId);
    if (prepared === undefined)
      throw new TypeError(`Run references unknown fixture: ${record.fixtureId}`);
    if (!Number.isSafeInteger(record.repeat) || record.repeat < 1)
      throw new TypeError("Run repeat must be a positive integer");
    const key = evaluationKey(record.policySha, record.fixtureId, record.repeat);
    if (seenRunKeys.has(key)) throw new TypeError(`Duplicate run for ${key}`);
    seenRunKeys.add(key);
    runs.push(evaluateRun(prepared, record, adjudicationsByKey.get(key) ?? null, policyVersion));
  }
  for (const key of adjudicationsByKey.keys()) {
    if (!seenRunKeys.has(key)) throw new TypeError(`Adjudication has no matching run for ${key}`);
  }

  const byPolicy = new Map<string, RunEvaluation[]>();
  for (const spec of declaredPolicies) byPolicy.set(spec.policySha, []);
  for (const run of runs) {
    const existing = byPolicy.get(run.policySha);
    if (existing === undefined) throw new TypeError(`Run references undeclared policy: ${run.policySha}`);
    existing.push(run);
  }
  const requiredRepeatsByPair = requiredRepeatsByPairOf(runs, minimumRepeats);

  const policies: PolicyEvaluation[] = declaredPolicies.map(({ policySha, version }) => {
    const policyRuns = byPolicy.get(policySha)!;
    const coverageFixtureIds = coverageFixtureIdsOf(orderedFixtures, version);
    const statuses = countRunStatuses(policyRuns);
    const repeatNumbers = [...new Set(policyRuns.map((run) => run.repeat))].sort((a, b) => a - b);
    const byRepeat = repeatNumbers.map((repeat) =>
      aggregateRepeat(
        repeat,
        policyRuns.filter((run) => run.repeat === repeat),
        coverageFixtureIds,
      ),
    );
    const contract = EVALUATION_POLICY_CONTRACTS[version];
    return {
      policySha,
      policyVersion: version,
      resultSchemaVersion: contract.schemaVersion,
      axes: contract.axes,
      evaluationOnly: contract.evaluationOnly,
      runCount: policyRuns.length,
      ...statuses,
      regressions: aggregateRegressions(policyRuns),
      controls: aggregateControls(policyRuns),
      duplicates: aggregateDuplicates(policyRuns),
      coverage: aggregatePolicyCoverage(
        policySha,
        orderedFixtures,
        policyRuns,
        minimumRepeats,
        requiredRepeatsByPair,
        version,
      ),
      byRepeat,
      qualification: evaluateQualification(policySha, orderedFixtures, runs, minimumRepeats, requiredRepeatsByPair),
    };
  });

  return {
    schemaVersion: EVALUATION_REPORT_SCHEMA_VERSION,
    minimumRepeats,
    fixtures: orderedFixtures.map(({ fixture }) => ({
      fixtureId: fixture.fixtureId,
      pairId: fixture.pairId,
      variant: fixture.variant,
      qualification: fixture.labels.qualification,
      expectedLabelIds: fixture.labels.expectedFindings.map((label) => label.labelId),
      forbiddenLabelIds: fixture.labels.forbiddenFindings.map((label) => label.labelId),
    })),
    policies,
    runs,
  };
}
