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

/** Reads exact inclusive immutable ranges through host-owned git argv, never checkout code. */
export async function validateNativeReviewEvidence(
  analysis: NativeReviewAnalysis,
  readRange: (revision: string, path: string, startLine: number, endLine: number) => Promise<string>,
): Promise<void> {
  const ranges = new Map<string, string>();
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
    if (!ranges.has(key)) {
      const source = await readRange(revision, evidence.path, evidence.startLine, evidence.endLine).catch(() => {
        // Reader errors can contain untrusted paths or subprocess output.
        return reject("source_unavailable");
      });
      ranges.set(key, source);
    }
    const source = ranges.get(key)!;
    if (Buffer.byteLength(source, "utf8") > 1_048_576) reject("source_byte_budget", source);
    if (source.split("\n").length !== evidence.endLine - evidence.startLine + 1) reject("source_line_count", source);
    if (!source.includes(evidence.quote)) reject("quote_mismatch", source);
  }
}

export function renderNativeReview(
  analysis: NativeReviewAnalysis,
  evidenceDigest: string,
  marker: string,
  ciChecks: FormalReviewRenderInput["ciChecks"],
  ciSnapshotAtReviewStart = false,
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
    ciSnapshotAtReviewStart,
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
