import type { FinalFindingV1, TypedLimitationV1 } from "../storage/repository-types.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface FormalReviewHostSnapshot {
  readonly files: ReadonlyMap<string, Uint8Array>;
}

/** Rendering consumes presentation fields, never fabricates adjudication provenance. */
export type ReviewDisplayFinding = Pick<
  FinalFindingV1,
  "findingId" | "severity" | "targetId" | "title" | "explanation" | "action"
> & {
  /** Findings without disposition metadata are conservatively treated as blocking. */
  readonly blocking?: boolean;
};

export interface CiFailureRenderInput {
  readonly reviewedHeadSha: string;
  readonly baseSha: string;
  readonly failedChecks: readonly {
    readonly name: string;
    readonly state: string;
    readonly bucket: string;
    readonly link?: string;
  }[];
  readonly evidenceDigest: string;
  readonly marker: string;
}

export interface FormalReviewRenderInput {
  readonly verdict: "APPROVED" | "CHANGES_REQUESTED";
  readonly summary: string;
  /** Findings must be validated by their host execution boundary before rendering. */
  readonly findings: readonly (ReviewDisplayFinding | FinalFindingV1)[];
  readonly verification: readonly string[];
  readonly ciChecks?: readonly {
    readonly name: string;
    readonly state: string;
    readonly bucket: string;
    readonly link?: string | null;
  }[];
  /** Host-normalized limitations are informational and never verdict input. */
  readonly limitations: readonly Pick<TypedLimitationV1, "limitationId" | "fact">[];
  readonly axisCoverage: Readonly<Record<"A1" | "A2" | "A3" | "A4" | "A5", string>>;
  readonly axisVerdicts: Readonly<Record<"A1" | "A2" | "A3" | "A4" | "A5", "APPROVED" | "CHANGES_REQUESTED">>;
  readonly reviewedHeadSha: string;
  readonly baseSha: string;
  readonly evidenceDigest: string;
  readonly marker: string;
  /** Optional host snapshot used to derive A1 citations and excerpts. */
  readonly hostSnapshot?: FormalReviewHostSnapshot;
  /** Alias retained for callers that already name the sealed input snapshot. */
  readonly snapshot?: FormalReviewHostSnapshot;
  readonly hostFiles?: ReadonlyMap<string, Uint8Array>;
}

const CREDENTIAL_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[redacted private key]"],
  // An opening marker with no closing line: a key cut off before its end is
  // still key material, and no opening marker may survive a single field. The
  // publisher redacts the rendered body as a whole, where a marker left in one
  // field and a closing marker in a later one would match the block pattern
  // above and erase every field between them.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[A-Za-z0-9+/=\s]*/g, "[redacted private key]"],
  [/\bsk-(?:proj-|ant-[a-z0-9]+-)?[A-Za-z0-9_-]{20,}/g, "[redacted provider key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, "[redacted GitHub token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted GitHub token]"],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, "[redacted GitLab token]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{20,}\b/g, "[redacted Slack token]"],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, "[redacted npm token]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted AWS key]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[redacted Google key]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted JWT]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi, "Bearer [redacted]"],
];

/** Zero-width joiners and soft hyphens a secret can be split across. */
const INVISIBLE_SPLITTERS = /(?:\u00AD|\u200B|\u200C|\u200D|\u2060|\uFEFF)/g;
const INVISIBLE_SPLITTER_PRESENT = /(?:\u00AD|\u200B|\u200C|\u200D|\u2060|\uFEFF)/;
/** ZWJ and ZWNJ are orthographically meaningful inside emoji and some scripts. */
const ORTHOGRAPHIC_JOINERS = new Set(["\u200C", "\u200D"]);

function applyCredentialPatterns(value: string): string {
  let result = value;
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) result = result.replace(pattern, replacement);
  return result;
}

/**
 * Defense in depth for the publication boundary: credential-shaped material is
 * replaced before neutral escaping. Patterns are provider-prefixed or framed so
 * ordinary code, hashes and prose are not rewritten.
 *
 * A secret can be split by invisible code points, so matching also runs on a
 * fully collapsed copy. When that copy actually redacts something, the
 * normalized text wins: removing a credential outranks preserving a joined
 * emoji on the same line. Otherwise only purely invisible joiners are removed,
 * so `👨‍💻` and `می‍خواهم` survive review text unchanged.
 */
export function redactCredentialMaterial(value: string): string {
  const redacted = applyCredentialPatterns(value);
  if (!INVISIBLE_SPLITTER_PRESENT.test(redacted)) return redacted;
  const collapsed = redacted.replace(INVISIBLE_SPLITTERS, "");
  const collapsedRedacted = applyCredentialPatterns(collapsed);
  if (collapsedRedacted !== collapsed) return collapsedRedacted;
  return redacted.replace(INVISIBLE_SPLITTERS, (character) => (ORTHOGRAPHIC_JOINERS.has(character) ? character : ""));
}

export function neutralizeUntrustedText(value: string): string {
  return decoder
    .decode(encoder.encode(value))
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, "�")
    .replace(/\r\n?/g, "\n")
    .replace(/\\/g, "\\\\")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[|`[\]]/g, "\\$&");
}

function assertFormalInput(
  input: Pick<FormalReviewRenderInput, "reviewedHeadSha" | "baseSha" | "evidenceDigest" | "marker">,
): void {
  if (
    !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(input.reviewedHeadSha) ||
    !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(input.baseSha)
  )
    throw new TypeError("rendered review requires full head and base SHAs");
  if (!/^[0-9a-f]{64}$/i.test(input.evidenceDigest))
    throw new TypeError("rendered review requires a SHA-256 evidence digest");
  if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(input.marker) && !/^<!-- parang:pub\.v2:[0-9a-f]{64} -->$/.test(input.marker))
    throw new TypeError("rendered review requires a safe marker");
}

/** Renders the sole externally visible review format; all model-derived text is neutralized and bounded. */
export function renderFormalReview(input: FormalReviewRenderInput): string {
  assertFormalInput(input);
  const clean = (value: string, limit = 1_024) => {
    const normalized = neutralizeUntrustedText(redactCredentialMaterial(value)).replace(/\n+/g, " ").trim();
    if (!normalized) return "None.";
    return normalized.length <= limit ? normalized : `${normalized.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
  };
  const severityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
  const isBlocking = (finding: ReviewDisplayFinding) => finding.blocking !== false;
  const orderedFindings = [...input.findings].sort(
    (left, right) =>
      Number(isBlocking(right)) - Number(isBlocking(left)) ||
      severityOrder[left.severity] - severityOrder[right.severity] ||
      left.targetId.localeCompare(right.targetId) ||
      left.title.localeCompare(right.title) ||
      left.findingId.localeCompare(right.findingId),
  );
  const findings: string[] = [];
  let findingsBytes = 0;
  for (const finding of orderedFindings) {
    const rendered = renderFinding(finding, findings.length + 1, clean);
    const bytes = Buffer.byteLength(rendered, "utf8") + (findings.length ? 1 : 0);
    if (findingsBytes + bytes > 48_000) {
      if (isBlocking(finding)) throw new TypeError("Blocking findings exceed the review findings byte budget");
      break;
    }
    findings.push(rendered);
    findingsBytes += bytes;
  }
  if (findings.length < orderedFindings.length)
    findings.push(
      `_${orderedFindings.length - findings.length} additional lower-priority findings were omitted from this publication body because it reached its byte budget._`,
    );
  const verification = input.verification.slice(0, 25).map((item) => `- ${clean(item, 512)}`);
  const checks = renderCiSummary(input.ciChecks ?? [], clean);
  const limitationFacts = new Map<string, string>();
  for (const limitation of input.limitations) limitationFacts.set(limitation.limitationId, clean(limitation.fact, 512));
  const limitations = [...limitationFacts.values()]
    .filter((item) => item !== "None.")
    .slice(0, 25)
    .map((item) => `- ${item}`);
  const body = [
    "## Verdict",
    "",
    `**${input.verdict}**`,
    "",
    "## Summary",
    "",
    clean(input.summary),
    "",
    "## Findings / Required Changes",
    "",
    ...(findings.length ? findings : ["None."]),
    "",
    "## CI / Verification",
    "",
    `- Reviewed the exact remote head: \`${input.reviewedHeadSha.toLowerCase()}\`.`,
    ...(checks.length ? checks : []),
    ...(verification.length ? verification : ["- No additional verification evidence."]),
    "",
    "## Axis Coverage",
    "",
    "| Axis | Verdict | Coverage |",
    "|---|---|---|",
    ...(["A1", "A2", "A3", "A4", "A5"] as const).map(
      (axis) => `| ${axisLabel(axis)} | ${input.axisVerdicts[axis]} | ${clean(input.axisCoverage[axis], 1_000)} |`,
    ),
    "",
    "## Limitations",
    "",
    ...(limitations.length ? limitations : ["None."]),
    "",
    input.marker.startsWith("<!-- parang:pub.v2:") ? input.marker : `<!-- parang:${input.marker} -->`,
  ].join("\n");
  if (Buffer.byteLength(body, "utf8") > 65_536)
    throw new TypeError("Rendered review exceeds the native publication byte budget");
  return body;
}

function renderCiSummary(
  checks: FormalReviewRenderInput["ciChecks"] extends readonly (infer T)[] | undefined ? readonly T[] : never,
  clean: (value: string, limit?: number) => string,
): string[] {
  if (checks.length === 0) return [];
  const needsHuman = checks.filter((check) =>
    `${check.name} ${check.state} ${check.bucket}`.toLowerCase().includes("needs-human"),
  );
  const considered = checks.filter((check) => !needsHuman.includes(check));
  const passing = considered.filter((check) => check.bucket.toLowerCase() === "pass");
  const failing = considered.filter((check) => check.bucket.toLowerCase() === "fail");
  const unavailable = considered.filter((check) => !passing.includes(check) && !failing.includes(check));
  const names = (items: readonly { readonly name: string }[], limit = 3) =>
    items
      .slice(0, limit)
      .map((check) => `\`${clean(check.name, 120)}\``)
      .join(", ");
  const lines = [
    `- CI summary: ${passing.length} passing, ${failing.length} failing, ${unavailable.length} pending/cancelled/skipped.`,
  ];
  if (failing.length) lines.push(`- Failing checks: ${names(failing)}.`);
  if (needsHuman.length)
    lines.push(
      `- ${needsHuman.length} needs-human check${needsHuman.length === 1 ? " is" : "s are"} non-gating and excluded from the verdict.`,
    );
  return lines;
}

function renderFinding(
  finding: ReviewDisplayFinding,
  index: number,
  clean: (value: string, limit?: number) => string,
): string {
  const blocking = finding.blocking !== false;
  const title = clean(finding.title, blocking ? Number.POSITIVE_INFINITY : 256).replace(/[.\s]+$/, "") || "Finding";
  const detail = clean(`${finding.explanation} Action: ${finding.action}`, blocking ? Number.POSITIVE_INFINITY : 2_500)
    .replace(/\\`/g, "`")
    .replace(/```/g, "\\`\\`\\`");
  return `${index}. **[${finding.severity}] ${title}.**  \n   **Reference:** \`${clean(finding.targetId, blocking ? Number.POSITIVE_INFINITY : 512)}\`  \n   ${detail}`;
}

function axisLabel(axis: "A1" | "A2" | "A3" | "A4" | "A5"): string {
  return (
    {
      A1: "A1. Intent / Policy / Contract",
      A2: "A2. Architecture / Correctness / Failure",
      A3: "A3. Security / Privacy / Trust",
      A4: "A4. Verification / Tests / CI",
      A5: "A5. Context / Compatibility / Platform",
    } as const
  )[axis];
}

/** Renders a bounded, neutralized CI failure verdict without model-generated review content. */
export function renderCiFailureReview(input: CiFailureRenderInput): string {
  return renderFormalReview({
    verdict: "CHANGES_REQUESTED",
    summary: "Required CI has not passed; code review cannot be approved.",
    findings: input.failedChecks.slice(0, 25).map((check, index) => ({
      schemaVersion: 1,
      findingId: `ci-${index}`,
      originRawFindingIds: [],
      targetId: check.name,
      action: "Restore required CI to passing.",
      blocking: true,
      severity: "P1" as const,
      title: `Required check ${check.name} reported ${check.state} (${check.bucket})`,
      explanation: check.link === undefined ? "Required CI did not pass." : check.link,
      evidence: {
        type: "host_policy",
        policyId: "ci_failure",
        policyDigest: input.evidenceDigest,
        ruleId: "required_ci",
      } as never,
      evidenceDigest: input.evidenceDigest,
      sourceRoles: ["A4"] as const,
      adjudicationReasonCode: "ci_failure",
    })),
    verification: ["Repository policy requires passing CI; A1-A5 review lanes were not invoked."],
    ciChecks: input.failedChecks,
    limitations: [],
    axisCoverage: {
      A1: "Not run: CI failed.",
      A2: "Not run: CI failed.",
      A3: "Not run: CI failed.",
      A4: "Required CI failed.",
      A5: "Not run: CI failed.",
    },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "CHANGES_REQUESTED", A5: "APPROVED" },
    reviewedHeadSha: input.reviewedHeadSha,
    baseSha: input.baseSha,
    evidenceDigest: input.evidenceDigest,
    marker: input.marker,
  });
}
