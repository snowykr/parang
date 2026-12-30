import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import type { Verdict } from "../github-user/types.js";
import type { AttributionIndependentEvidence } from "./attribution.js";
import { REVIEW_AXES, type ReviewAxis } from "./axes.js";
import { type FormalReviewRenderInput, renderFormalReview } from "./renderer.js";

export { parseCriticAxis, REVIEW_AXES, REVIEW_AXIS_LABELS, type ReviewAxis } from "./axes.js";

export interface ReviewAttributionAnchor {
  readonly revision: "head" | "mergeBase";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}
export interface ReviewAttribution {
  readonly trigger: string;
  readonly before: string;
  readonly after: string;
  readonly causalPath: string;
  readonly anchors: readonly ReviewAttributionAnchor[];
}
export interface NativeReviewAnalysis {
  readonly schemaVersion: 2;
  readonly headSha: string;
  readonly baseSha: string;
  readonly verdict: Verdict;
  readonly summary: string;
  readonly findings: readonly {
    readonly severity: "P0" | "P1" | "P2" | "P3";
    readonly title: string;
    readonly explanation: string;
    readonly action: string;
    readonly blocking: boolean;
    readonly axes: readonly ReviewAxis[];
    readonly evidence: {
      readonly revision: "head" | "base";
      readonly path: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly quote: string;
    };
    readonly attribution: ReviewAttribution;
    /** Host-only citations attached by the trusted wrapper after SDK validation; never model output. */
    readonly hostConfirmation?: readonly AttributionIndependentEvidence[];
  }[];
  readonly verification: readonly string[];
  readonly limitations: readonly string[];
  readonly axes: Readonly<Record<ReviewAxis, { readonly verdict: Verdict; readonly coverage: string }>>;
}

/** The rules a final review result can fail after host-side normalization. */
export const REVIEW_RESULT_ERROR_CODES = [
  "byte_budget",
  "not_json",
  "ambiguous_json",
  "not_object",
  "missing_field",
  "commit_binding",
  "schema_version",
  "not_list",
  "list_too_long",
  "text_type",
  "text_empty",
  "text_control",
  "text_too_long",
  "severity",
  "blocking",
  "axes_empty",
  "axis_unknown",
  "evidence_revision",
  "evidence_path",
  "evidence_line",
  "evidence_range",
  "verdict_mismatch",
] as const;
export type ReviewResultErrorCode = (typeof REVIEW_RESULT_ERROR_CODES)[number];
/**
 * Rules no follow-up in the review session may clear: the result is not about
 * the admitted commits, so asking the model to restate them would only launder it.
 */
export const REVIEW_RESULT_FAIL_CLOSED_CODES = ["commit_binding"] as const satisfies readonly ReviewResultErrorCode[];

const MESSAGES: Readonly<Record<ReviewResultErrorCode, string>> = {
  byte_budget: "Review result exceeds its byte budget",
  not_json: "Review result is not valid JSON",
  ambiguous_json: "Review result is not valid JSON",
  not_object: "Review result requires an object",
  missing_field: "Review result has missing or unknown fields",
  commit_binding: "Review result is not bound to the admitted commits",
  schema_version: "Review result is not bound to the admitted commits",
  not_list: "Review result contains an invalid list",
  list_too_long: "Review result contains an invalid list",
  text_type: "Review result contains invalid or unbounded text",
  text_empty: "Review result contains invalid or unbounded text",
  text_control: "Review result contains invalid or unbounded text",
  text_too_long: "Review result contains invalid or unbounded text",
  severity: "Invalid finding disposition",
  blocking: "Invalid finding disposition",
  axes_empty: "Invalid finding axes",
  axis_unknown: "Invalid finding axes",
  evidence_revision: "Invalid finding evidence range",
  evidence_path: "Finding evidence requires a repository-relative path",
  evidence_line: "Invalid finding evidence range",
  evidence_range: "Invalid finding evidence range",
  verdict_mismatch: "Review verdict contradicts the findings",
};

/**
 * A final review result the host rejects. `code` names the failed rule and
 * `path` (e.g. `findings[2].evidence.startLine`) where it failed; both are built
 * from schema constants and indices only, and the message from the code, so no
 * model text reaches the durable error channel.
 */
export class ReviewResultError extends TypeError {
  readonly code: ReviewResultErrorCode;
  readonly path: string | undefined;
  /** False for a rule in `REVIEW_RESULT_FAIL_CLOSED_CODES`. */
  readonly repairable: boolean;
  constructor(code: ReviewResultErrorCode, path?: string) {
    super(MESSAGES[code]);
    this.code = code;
    this.path = path;
    this.repairable = !(REVIEW_RESULT_FAIL_CLOSED_CODES as readonly string[]).includes(code);
  }
}

function field(path: string | undefined, key: string): string {
  return path === undefined ? key : `${path}.${key}`;
}
/** Only the listed keys are read; keys the schema does not name are never rendered and are ignored. */
function object(value: unknown, keys: readonly string[], path?: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ReviewResultError("not_object", path);
  const record = value as Record<string, unknown>;
  for (const key of keys)
    if (!Object.hasOwn(record, key)) throw new ReviewResultError("missing_field", field(path, key));
  return record;
}
/** The first `maximum - 1` UTF-16 units, never half a surrogate pair, and an ellipsis. */
function truncate(value: string, maximum: number): string {
  let end = maximum - 1;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end).trimEnd()}…`;
}
/** `cut` fields are shortened to their bound instead of rejected. */
function text(value: unknown, maximum: number, path: string, cut = false): string {
  if (typeof value !== "string") throw new ReviewResultError("text_type", path);
  if (!value.trim()) throw new ReviewResultError("text_empty", path);
  if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(value)) throw new ReviewResultError("text_control", path);
  if (value.length <= maximum) return value;
  if (!cut) throw new ReviewResultError("text_too_long", path);
  return truncate(value, maximum);
}
function list(value: unknown, maximum: number, path: string): unknown[] {
  if (!Array.isArray(value)) throw new ReviewResultError("not_list", path);
  if (value.length > maximum) throw new ReviewResultError("list_too_long", path);
  return value;
}

function repositoryPath(value: unknown, path: string): string {
  let normalized = text(value, 512, path);
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === ".." || part === "." || !part) ||
    /[\r\n\\:]/.test(normalized)
  )
    throw new ReviewResultError("evidence_path", path);
  return normalized;
}

function lineRange(value: Record<string, unknown>, path: string): { startLine: number; endLine: number } {
  for (const key of ["startLine", "endLine"] as const)
    if (!Number.isSafeInteger(value[key]) || (value[key] as number) < 1)
      throw new ReviewResultError("evidence_line", `${path}.${key}`);
  const startLine = value.startLine as number;
  const endLine = value.endLine as number;
  if (endLine < startLine || endLine - startLine > 100)
    throw new ReviewResultError("evidence_range", `${path}.endLine`);
  return { startLine, endLine };
}

/** Where the object starting at `start` closes, skipping braces inside JSON strings. */
function closingBrace(value: string, start: number): number | undefined {
  let depth = 0;
  let inString = false;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (inString) {
      if (character === "\\") index += 1;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

/**
 * The final text as JSON, or else the one top-level `{…}` span in it that
 * parses (a fenced block or an object with prose around it). Spans are never
 * searched inside, so a nested object is not mistaken for the result.
 */
export function parseResultJson(stdout: string): unknown {
  const parsed = resultJsonCandidates(stdout);
  if (parsed.length > 1) throw new ReviewResultError("ambiguous_json");
  if (!parsed.length) throw new ReviewResultError("not_json");
  return parsed[0];
}

/** The final text as JSON, or else every top-level `{…}` span in it that parses. */
export function resultJsonCandidates(stdout: string): unknown[] {
  try {
    return [JSON.parse(stdout)];
  } catch {}
  const parsed: unknown[] = [];
  for (let start = stdout.indexOf("{"); start !== -1; ) {
    const end = closingBrace(stdout, start);
    if (end === undefined) break;
    try {
      parsed.push(JSON.parse(stdout.slice(start, end + 1)));
    } catch {}
    start = stdout.indexOf("{", end + 1);
  }
  return parsed;
}

/**
 * Converges the final assistant text to the result schema where its meaning is
 * unambiguous, else throws a `ReviewResultError`:
 * - the one JSON object in fenced or prose-wrapped text is the result;
 * - keys the schema does not name are ignored;
 * - every verdict is derived from the blocking findings: one they request changes
 *   for becomes CHANGES_REQUESTED whatever the result says, but one they approve
 *   must say APPROVED or be absent, since a missing `blocking: true` must never
 *   publish an approval;
 * - an over-long summary, explanation, axis coverage, verification or limitation
 *   entry is cut to its bound with an ellipsis;
 * - duplicate finding axes collapse and a leading `./` leaves an evidence path.
 * Commit binding stays fail-closed; no list entry is dropped and no finding is
 * cut short of its evidence.
 */
export function parseNativeReviewAnalysis(stdout: string, headSha: string, baseSha: string): NativeReviewAnalysis {
  return parseNativeReviewAnalysisValue(stdout, headSha, baseSha, true);
}

/**
 * Normalizes a model-authored findings list with the final result parser's
 * field rules and 30-finding cap; host-only citations are accepted only when
 * the host may attach them (`allowHostConfirmation`).
 */
export function parseNativeReviewFindings(
  value: unknown,
  allowHostConfirmation: boolean,
): NativeReviewAnalysis["findings"] {
  return list(value, 30, "findings").map((value, index) => {
    const at = `findings[${index}]`;
    const finding = object(
      value,
      ["severity", "title", "explanation", "action", "blocking", "axes", "evidence", "attribution"],
      at,
    );
    if (!allowHostConfirmation && Object.hasOwn(finding, "hostConfirmation"))
      throw new ReviewResultError("missing_field", `${at}.hostConfirmation`);
    if (typeof finding.severity !== "string" || !["P0", "P1", "P2", "P3"].includes(finding.severity))
      throw new ReviewResultError("severity", `${at}.severity`);
    if (typeof finding.blocking !== "boolean") throw new ReviewResultError("blocking", `${at}.blocking`);
    const axes = list(finding.axes, Number.POSITIVE_INFINITY, `${at}.axes`);
    for (const [axisIndex, axis] of axes.entries())
      if (!REVIEW_AXES.includes(axis as ReviewAxis))
        throw new ReviewResultError("axis_unknown", `${at}.axes[${axisIndex}]`);
    if (!axes.length) throw new ReviewResultError("axes_empty", `${at}.axes`);
    const evidenceAt = `${at}.evidence`;
    const evidence = object(finding.evidence, ["revision", "path", "startLine", "endLine", "quote"], evidenceAt);
    if (evidence.revision !== "head" && evidence.revision !== "base")
      throw new ReviewResultError("evidence_revision", `${evidenceAt}.revision`);
    const path = repositoryPath(evidence.path, `${evidenceAt}.path`);
    const { startLine, endLine } = lineRange(evidence, evidenceAt);
    const attributionAt = `${at}.attribution`;
    const attribution = object(
      finding.attribution,
      ["trigger", "before", "after", "causalPath", "anchors"],
      attributionAt,
    );
    const attributionText = {
      trigger: text(attribution.trigger, 512, `${attributionAt}.trigger`),
      before: text(attribution.before, 512, `${attributionAt}.before`),
      after: text(attribution.after, 512, `${attributionAt}.after`),
      causalPath: text(attribution.causalPath, 512, `${attributionAt}.causalPath`),
    };
    const anchorValues = list(attribution.anchors, 4, `${attributionAt}.anchors`);
    if (!anchorValues.length) throw new ReviewResultError("missing_field", `${attributionAt}.anchors`);
    const anchors = anchorValues.map((anchorValue, anchorIndex) => {
      const anchorAt = `${attributionAt}.anchors[${anchorIndex}]`;
      const anchor = object(anchorValue, ["revision", "path", "startLine", "endLine", "quote"], anchorAt);
      if (anchor.revision !== "head" && anchor.revision !== "mergeBase")
        throw new ReviewResultError("evidence_revision", `${anchorAt}.revision`);
      return {
        revision: anchor.revision as "head" | "mergeBase",
        path: repositoryPath(anchor.path, `${anchorAt}.path`),
        ...lineRange(anchor, anchorAt),
        quote: text(anchor.quote, 2_048, `${anchorAt}.quote`),
      };
    });
    const hostConfirmationAt = `${at}.hostConfirmation`;
    let hostConfirmation: readonly AttributionIndependentEvidence[] | undefined;
    if (Object.hasOwn(finding, "hostConfirmation")) {
      const citationValues = list(finding.hostConfirmation, 4, hostConfirmationAt);
      if (!citationValues.length) throw new ReviewResultError("missing_field", hostConfirmationAt);
      hostConfirmation = citationValues.map((citationValue, citationIndex) => {
        const citationAt = `${hostConfirmationAt}[${citationIndex}]`;
        const citation = object(citationValue, ["revision", "path", "startLine", "endLine", "quote"], citationAt);
        if (citation.revision !== "head" && citation.revision !== "base" && citation.revision !== "mergeBase")
          throw new ReviewResultError("evidence_revision", `${citationAt}.revision`);
        return {
          revision: citation.revision as "head" | "base" | "mergeBase",
          path: repositoryPath(citation.path, `${citationAt}.path`),
          ...lineRange(citation, citationAt),
          quote: text(citation.quote, 2_048, `${citationAt}.quote`),
        };
      });
    }
    return {
      severity: finding.severity as "P0" | "P1" | "P2" | "P3",
      title: text(finding.title, 256, `${at}.title`),
      explanation: text(finding.explanation, 2_000, `${at}.explanation`, true),
      action: text(finding.action, 512, `${at}.action`),
      blocking: finding.blocking,
      axes: [...new Set(axes as ReviewAxis[])],
      evidence: {
        revision: evidence.revision as "head" | "base",
        path,
        startLine,
        endLine,
        quote: text(evidence.quote, 2_048, `${evidenceAt}.quote`),
      },
      attribution: { ...attributionText, anchors },
      ...(hostConfirmation === undefined ? {} : { hostConfirmation }),
    };
  });
}

/** Normalizes a model-authored limitations list with the final result parser's text rules. */
export function parseNativeReviewLimitations(value: unknown): readonly string[] {
  return list(value, 25, "limitations").map((entry, index) => text(entry, 512, `limitations[${index}]`, true));
}

function parseNativeReviewAnalysisValue(
  stdout: string,
  headSha: string,
  baseSha: string,
  allowHostConfirmation: boolean,
): NativeReviewAnalysis {
  if (Buffer.byteLength(stdout, "utf8") > 65_536) throw new ReviewResultError("byte_budget");
  const result = object(parseResultJson(stdout), []);
  // A result about other commits is never repaired, so binding is checked first.
  if (result.headSha !== headSha) throw new ReviewResultError("commit_binding", "headSha");
  if (result.baseSha !== baseSha) throw new ReviewResultError("commit_binding", "baseSha");
  if (result.schemaVersion !== 2) throw new ReviewResultError("schema_version", "schemaVersion");
  object(result, ["summary", "findings", "verification", "limitations", "axes"]);
  const findings = parseNativeReviewFindings(result.findings, allowHostConfirmation);
  /** A verdict the findings approve must not say otherwise; one they reject is corrected. */
  const derive = (owner: Record<string, unknown>, blocked: boolean, path: string): Verdict => {
    if (blocked) return "CHANGES_REQUESTED";
    if (Object.hasOwn(owner, "verdict") && owner.verdict !== "APPROVED")
      throw new ReviewResultError("verdict_mismatch", path);
    return "APPROVED";
  };
  const verdict = derive(
    result,
    findings.some((finding) => finding.blocking),
    "verdict",
  );
  const axisObject = object(result.axes, REVIEW_AXES, "axes");
  const axes = Object.fromEntries(
    REVIEW_AXES.map((axis) => {
      const entry = object(axisObject[axis], ["coverage"], `axes.${axis}`);
      return [
        axis,
        {
          verdict: derive(
            entry,
            findings.some((finding) => finding.blocking && finding.axes.includes(axis)),
            `axes.${axis}.verdict`,
          ),
          coverage: text(entry.coverage, 1_000, `axes.${axis}.coverage`, true),
        },
      ];
    }),
  ) as NativeReviewAnalysis["axes"];
  return {
    schemaVersion: 2,
    headSha,
    baseSha,
    verdict,
    summary: text(result.summary, 1_024, "summary", true),
    findings,
    verification: list(result.verification, 25, "verification").map((entry, index) =>
      text(entry, 512, `verification[${index}]`, true),
    ),
    limitations: parseNativeReviewLimitations(result.limitations),
    axes,
  };
}

/**
 * `parseNativeReviewAnalysis` as a value: the normalized analysis, or the rule
 * the result fails and where. Pure, so a review session can check its own
 * final text before it ends.
 */
export function checkNativeReviewAnalysis(
  stdout: string,
  headSha: string,
  baseSha: string,
): { readonly analysis: NativeReviewAnalysis } | { readonly error: ReviewResultError } {
  try {
    return { analysis: parseNativeReviewAnalysisValue(stdout, headSha, baseSha, false) };
  } catch (error) {
    if (error instanceof ReviewResultError) return { error };
    throw error;
  }
}

export function nativeAnalysisDigest(analysis: NativeReviewAnalysis): string {
  return sha256Hex(canonicalizeJson(analysis as unknown as JsonValue));
}

const SOURCE_BYTE_BUDGET = 1_048_576;

/**
 * Where an exact quote sits in a whole file, nearest to the cited start line:
 * the smallest inclusive line range whose source contains it, or undefined.
 */
function locateQuote(
  file: string,
  quote: string,
  citedStartLine: number,
): { startLine: number; endLine: number } | undefined {
  // A terminal newline does not end an additional empty source line.
  const lineCount = (file.endsWith("\n") ? file.slice(0, -1) : file).split("\n").length;
  const quoteNewlines = quote.split("\n").length - 1;
  let best: { startLine: number; endLine: number } | undefined;
  let line = 1;
  let scanned = 0;
  for (let index = file.indexOf(quote); index !== -1; index = file.indexOf(quote, index + 1)) {
    for (; scanned < index; scanned += 1) if (file.charCodeAt(scanned) === 10) line += 1;
    const range = { startLine: line, endLine: line + quoteNewlines };
    if (range.endLine > lineCount || range.endLine - range.startLine > 100) continue;
    if (best === undefined || Math.abs(range.startLine - citedStartLine) < Math.abs(best.startLine - citedStartLine))
      best = range;
  }
  return best;
}

/**
 * Reads exact inclusive immutable ranges through host-owned git argv, never checkout code.
 * A quote the cited range does not contain but its file at that revision does is kept
 * with the line range it actually occupies, so a miscounted line does not discard the
 * review; a quote the file does not contain is rejected. Returns the analysis to publish.
 */
export async function validateNativeReviewEvidence(
  analysis: NativeReviewAnalysis,
  readRange: (revision: string, path: string, startLine: number, endLine: number) => Promise<string>,
  readFile: (revision: string, path: string) => Promise<string>,
): Promise<NativeReviewAnalysis> {
  const ranges = new Map<string, string | null>();
  const files = new Map<string, string | null>();
  const findings: NativeReviewAnalysis["findings"][number][] = [];
  for (const [findingIndex, finding] of analysis.findings.entries()) {
    const evidence = finding.evidence;
    const revision = evidence.revision === "head" ? analysis.headSha : analysis.baseSha;
    const key = `${revision}:${evidence.path}:${evidence.startLine}-${evidence.endLine}`;
    // Only fixed categories, parsed numeric ranges and digests enter the existing
    // durable worker-error channel. Never retain model prose, paths or source bytes.
    const reject = (predicate: string, source?: string): never => {
      throw new TypeError(
        `Finding evidence does not match the admitted immutable source: ${JSON.stringify({
          findingIndex,
          predicate,
          revision: evidence.revision,
          startLine: evidence.startLine,
          endLine: evidence.endLine,
          pathDigest: sha256Hex(evidence.path),
          quoteDigest: sha256Hex(evidence.quote),
          quoteBytes: Buffer.byteLength(evidence.quote, "utf8"),
          ...(source === undefined
            ? {}
            : { sourceDigest: sha256Hex(source), sourceBytes: Buffer.byteLength(source, "utf8") }),
        })}`,
      );
    };
    if (!ranges.has(key))
      ranges.set(
        key,
        // Reader errors can contain untrusted paths or subprocess output.
        await readRange(revision, evidence.path, evidence.startLine, evidence.endLine).catch(() => null),
      );
    const source = ranges.get(key)!;
    const failure =
      source === null
        ? "source_unavailable"
        : Buffer.byteLength(source, "utf8") > SOURCE_BYTE_BUDGET
          ? "source_byte_budget"
          : source.split("\n").length !== evidence.endLine - evidence.startLine + 1
            ? "source_line_count"
            : !source.includes(evidence.quote)
              ? "quote_mismatch"
              : undefined;
    if (failure === undefined) {
      findings.push(finding);
      continue;
    }
    const fileKey = `${revision}:${evidence.path}`;
    if (!files.has(fileKey)) files.set(fileKey, await readFile(revision, evidence.path).catch(() => null));
    const file = files.get(fileKey)!;
    const located =
      file === null || Buffer.byteLength(file, "utf8") > SOURCE_BYTE_BUDGET
        ? undefined
        : locateQuote(file, evidence.quote, evidence.startLine);
    if (located === undefined) return reject(failure, source ?? undefined);
    findings.push({ ...finding, evidence: { ...evidence, ...located } });
  }
  return { ...analysis, findings };
}

export function renderNativeReview(
  analysis: NativeReviewAnalysis,
  evidenceDigest: string,
  marker: string,
  ciChecks?: FormalReviewRenderInput["ciChecks"],
): string {
  return renderFormalReview({
    verdict: analysis.verdict,
    summary: analysis.summary,
    findings: analysis.findings.map((finding) => ({
      findingId: sha256Hex(canonicalizeJson(finding as unknown as JsonValue)),
      severity: finding.severity,
      blocking: finding.blocking,
      title: finding.title,
      targetId: `${finding.evidence.revision}:${finding.evidence.path}:${finding.evidence.startLine}${
        finding.evidence.startLine === finding.evidence.endLine ? "" : `-${finding.evidence.endLine}`
      }`,
      explanation: `${finding.explanation}${finding.blocking ? "" : " (Non-blocking.)"}`,
      action: finding.action,
    })),
    verification: analysis.verification,
    ...(ciChecks === undefined ? {} : { ciChecks }),
    limitations: analysis.limitations.map((fact) => ({ limitationId: sha256Hex(fact), fact })),
    axisCoverage: Object.fromEntries(REVIEW_AXES.map((axis) => [axis, analysis.axes[axis].coverage])) as Record<
      ReviewAxis,
      string
    >,
    axisVerdicts: Object.fromEntries(REVIEW_AXES.map((axis) => [axis, analysis.axes[axis].verdict])) as Record<
      ReviewAxis,
      Verdict
    >,
    reviewedHeadSha: analysis.headSha,
    baseSha: analysis.baseSha,
    evidenceDigest,
    marker,
  });
}
