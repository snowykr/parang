import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import type { Verdict } from "../github-user/types.js";
import { type FormalReviewRenderInput, renderFormalReview } from "./renderer.js";

export const REVIEW_AXES = ["A1", "A2", "A3", "A4", "A5"] as const;
export type ReviewAxis = (typeof REVIEW_AXES)[number];
export interface NativeReviewAnalysis {
  readonly schemaVersion: 1;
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
  }[];
  readonly verification: readonly string[];
  readonly limitations: readonly string[];
  readonly axes: Readonly<Record<ReviewAxis, { readonly verdict: Verdict; readonly coverage: string }>>;
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Review result requires an object");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key)))
    throw new TypeError("Review result has missing or unknown fields");
  return record;
}
function text(value: unknown, maximum: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maximum ||
    /[\u0000-\u0008\u000B-\u001F\u007F]/.test(value)
  )
    throw new TypeError("Review result contains invalid or unbounded text");
  return value;
}
function list(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw new TypeError("Review result contains an invalid list");
  return value;
}
function verdict(value: unknown): Verdict {
  if (value !== "APPROVED" && value !== "CHANGES_REQUESTED") throw new TypeError("Invalid review verdict");
  return value;
}

/** The supported GJC print transport returns only the final assistant text. No prose/fence recovery is allowed. */
export function parseNativeReviewAnalysis(stdout: string, headSha: string, baseSha: string): NativeReviewAnalysis {
  if (Buffer.byteLength(stdout, "utf8") > 65_536) throw new TypeError("Review result exceeds its byte budget");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new TypeError("Review result is not valid JSON");
  }
  const result = object(parsed, [
    "schemaVersion",
    "headSha",
    "baseSha",
    "verdict",
    "summary",
    "findings",
    "verification",
    "limitations",
    "axes",
  ]);
  if (result.schemaVersion !== 1 || result.headSha !== headSha || result.baseSha !== baseSha)
    throw new TypeError("Review result is not bound to the admitted commits");
  const findings = list(result.findings, 30).map((value) => {
    const finding = object(value, ["severity", "title", "explanation", "action", "blocking", "axes", "evidence"]);
    if (
      typeof finding.severity !== "string" ||
      !["P0", "P1", "P2", "P3"].includes(finding.severity) ||
      typeof finding.blocking !== "boolean"
    )
      throw new TypeError("Invalid finding disposition");
    const axes = list(finding.axes, 5);
    if (
      !axes.length ||
      new Set(axes).size !== axes.length ||
      axes.some((axis) => !REVIEW_AXES.includes(axis as ReviewAxis))
    )
      throw new TypeError("Invalid finding axes");
    const evidence = object(finding.evidence, ["revision", "path", "startLine", "endLine", "quote"]);
    const path = text(evidence.path, 512);
    if (
      path.startsWith("/") ||
      path.split("/").some((part) => part === ".." || part === "." || !part) ||
      /[\r\n\\:]/.test(path)
    )
      throw new TypeError("Finding evidence requires a repository-relative path");
    if (
      (evidence.revision !== "head" && evidence.revision !== "base") ||
      !Number.isSafeInteger(evidence.startLine) ||
      !Number.isSafeInteger(evidence.endLine) ||
      (evidence.startLine as number) < 1 ||
      (evidence.endLine as number) < (evidence.startLine as number) ||
      (evidence.endLine as number) - (evidence.startLine as number) > 100
    )
      throw new TypeError("Invalid finding evidence range");
    return {
      severity: finding.severity as "P0" | "P1" | "P2" | "P3",
      title: text(finding.title, 256),
      explanation: text(finding.explanation, 2_000),
      action: text(finding.action, 512),
      blocking: finding.blocking,
      axes: axes as ReviewAxis[],
      evidence: {
        revision: evidence.revision as "head" | "base",
        path,
        startLine: evidence.startLine as number,
        endLine: evidence.endLine as number,
        quote: text(evidence.quote, 2_048),
      },
    };
  });
  const axisObject = object(result.axes, REVIEW_AXES);
  const axes = Object.fromEntries(
    REVIEW_AXES.map((axis) => {
      const entry = object(axisObject[axis], ["verdict", "coverage"]);
      const expected = findings.some((finding) => finding.blocking && finding.axes.includes(axis))
        ? "CHANGES_REQUESTED"
        : "APPROVED";
      if (verdict(entry.verdict) !== expected) throw new TypeError("Axis verdict contradicts the findings");
      return [axis, { verdict: expected, coverage: text(entry.coverage, 1_000) }];
    }),
  ) as NativeReviewAnalysis["axes"];
  const expected = findings.some((finding) => finding.blocking) ? "CHANGES_REQUESTED" : "APPROVED";
  if (verdict(result.verdict) !== expected) throw new TypeError("Review verdict contradicts the findings");
  return {
    schemaVersion: 1,
    headSha,
    baseSha,
    verdict: expected,
    summary: text(result.summary, 1_024),
    findings,
    verification: list(result.verification, 25).map((entry) => text(entry, 512)),
    limitations: list(result.limitations, 25).map((entry) => text(entry, 512)),
    axes,
  };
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
  ciChecks: FormalReviewRenderInput["ciChecks"],
): string {
  return renderFormalReview({
    verdict: analysis.verdict,
    summary: analysis.summary,
    findings: analysis.findings.map((finding) => ({
      findingId: sha256Hex(canonicalizeJson(finding as unknown as JsonValue)),
      severity: finding.severity,
      blocking: finding.blocking,
      title: finding.title,
      targetId: `${finding.evidence.revision}:${finding.evidence.path}:${finding.evidence.startLine}-${finding.evidence.endLine}`,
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
