import type { FinalFindingV1, TypedLimitationV1 } from "../storage/repository-types.js";
import { sha256Hex } from "../contracts/canonical.js";
import { detectReviewSecrets, UnsafeReviewSecretError } from "./review-secret-safety.js";
import type { ValidatedQualityReview } from "./review-result.js";

/** Budget for unmarked public review content; host routing markers are appended separately. */
export const PUBLICATION_REVIEW_MAX_BYTES = 48_000;

export class PublicationReviewCapacityError extends RangeError {
  constructor(
    readonly requiredBytes: number,
    readonly maxBytes: number,
  ) {
    super(
      `Complete publication requires ${requiredBytes} UTF-8 bytes; the delivery budget is ${maxBytes}. No body was returned.`,
    );
    this.name = "PublicationReviewCapacityError";
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface FormalReviewHostSnapshot {
  readonly files: ReadonlyMap<string, Uint8Array>;
}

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
  /** Only host-adjudicated final findings may cross the formal review boundary. */
  readonly findings: readonly FinalFindingV1[];
  readonly verification: readonly string[];
  readonly ciChecks?: readonly {
    readonly name: string;
    readonly state: string;
    readonly bucket: string;
    readonly link?: string | null;
  }[];
  /** Typed host-normalized limitations are informational and never verdict input. */
  readonly limitations: readonly TypedLimitationV1[];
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

export function neutralizeUntrustedText(value: string): string {
  return decoder
    .decode(encoder.encode(value))
    .replace(/\0/g, "�")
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
    const normalized = neutralizeUntrustedText(value).replace(/\n+/g, " ").trim();
    if (!normalized) return "None.";
    return normalized.length <= limit ? normalized : `${normalized.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
  };
  const severityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
  const orderedFindings = [...input.findings].sort(
    (left, right) =>
      severityOrder[left.severity] - severityOrder[right.severity] ||
      left.targetId.localeCompare(right.targetId) ||
      left.title.localeCompare(right.title) ||
      left.findingId.localeCompare(right.findingId),
  );
  const findings: string[] = [];
  let findingsBytes = 0;
  for (const finding of orderedFindings) {
    const rendered = renderFinding(finding, findings.length + 1, clean);
    const bytes = Buffer.byteLength(rendered, "utf8");
    if (findingsBytes + bytes > PUBLICATION_REVIEW_MAX_BYTES)
      throw new PublicationReviewCapacityError(findingsBytes + bytes, PUBLICATION_REVIEW_MAX_BYTES);
    findings.push(rendered);
    findingsBytes += bytes;
  }
  const verification = input.verification.slice(0, 25).map((item) => `- ${clean(item, 512)}`);
  const checks = renderCiSummary(input.ciChecks ?? [], clean);
  const limitationFacts = new Map<string, string>();
  for (const limitation of input.limitations) limitationFacts.set(limitation.limitationId, clean(limitation.fact, 512));
  const limitations = [...limitationFacts.values()]
    .filter((item) => item !== "None.")
    .slice(0, 25)
    .map((item) => `- ${item}`);
  const body = [
    "# **Verdict**",
    "",
    `**${input.verdict}**`,
    "",
    "## **Summary**",
    "",
    clean(input.summary),
    "",
    "## **Findings / Required Changes**",
    "",
    ...(findings.length ? findings : ["No blocking or actionable findings."]),
    "",
    "## **CI / Verification**",
    "",
    `- Reviewed the exact remote head: \`${input.reviewedHeadSha.toLowerCase()}\`.`,
    ...(checks.length ? checks : []),
    ...(verification.length ? verification : ["- No additional verification evidence."]),
    "",
    "## **Axis Coverage**",
    "",
    "| **Axis** | **Verdict** | **Coverage** |",
    "|---|---|---|",
    ...(["A1", "A2", "A3", "A4", "A5"] as const).map(
      (axis) => `| ${axisLabel(axis)} | ${input.axisVerdicts[axis]} | ${clean(input.axisCoverage[axis], 1_000)} |`,
    ),
    ...(limitations.length ? ["", "## **Limitations**", "", ...limitations] : []),
    "",
    input.marker.startsWith("<!-- parang:pub.v2:") ? input.marker : `<!-- parang:${input.marker} -->`,
  ].join("\n");
  assertQualityPublicationFormat(body, input.verdict);
  const requiredBytes = Buffer.byteLength(body, "utf8");
  if (requiredBytes > PUBLICATION_REVIEW_MAX_BYTES)
    throw new PublicationReviewCapacityError(requiredBytes, PUBLICATION_REVIEW_MAX_BYTES);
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
  finding: FinalFindingV1,
  index: number,
  clean: (value: string, limit?: number) => string,
): string {
  const title = clean(finding.title, 256).replace(/[.\s]+$/, "") || "Finding";
  const detail = clean(`${finding.explanation} Action: ${finding.action}`, 2_500)
    .replace(/\\`/g, "`")
    .replace(/```/g, "\\`\\`\\`");
  return `${index}. **[${finding.severity}] ${title}.**  \n   **Reference:** \`${clean(finding.targetId, 512)}\`  \n   ${detail}`;
}

function axisLabel(axis: "A1" | "A2" | "A3" | "A4" | "A5"): string {
  return (
    {
      A1: "A1 — Intent / Policy / Contract",
      A2: "A2 — Architecture / Correctness / Failure",
      A3: "A3 — Security / Privacy / Trust",
      A4: "A4 — Verification / Tests / CI",
      A5: "A5 — Context / Compatibility / Platform",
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

const qualityAxes = [
  ["A1", "Intent / Policy / Contract"],
  ["A2", "Architecture / Correctness / Failure"],
  ["A3", "Security / Privacy / Trust"],
  ["A4", "Verification / Tests / CI"],
  ["A5", "Context / Compatibility / Platform"],
] as const;

function assertQualityText(value: string): void {
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value))
    throw new TypeError("Publication text contains unsupported control characters");
  if (/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value))
    throw new TypeError("Publication text contains a lone Unicode surrogate");
  if (/<!--\s*parang:[A-Za-z0-9._:-]+\s*-->/i.test(value))
    throw new TypeError("Publication text contains a reserved publication marker");
}

function qualityText(value: string): string {
  assertQualityText(value);
  return neutralizeUntrustedText(value)
    .replace(/[*_{}()#+.!~=-]/g, "\\$&")
    .replace(/@/g, "&#64;")
    .replace(/:/g, "&#58;")
    .replace(/^[ \t]+/gm, (indent) => indent.replace(/ /g, "&#32;").replace(/\t/g, "&#9;"))
    .replace(/\n/g, "  \n");
}

function qualityCode(value: string): string {
  assertQualityText(value);
  return `<code>${value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]~@|]/g, (character) => `&#${character.charCodeAt(0)};`)
    .replace(/\n/g, "<br>")}</code>`;
}

/** Enforced on the public body, independently of the sealed internal evidence report. */
export function assertQualityPublicationFormat(body: string, verdict: "APPROVED" | "CHANGES_REQUESTED"): void {
  const headings = [...body.matchAll(/^#{1,2} \*\*(.+?)\*\*$/gm)].map((match) => match[1]);
  const required = [
    "Verdict",
    "Summary",
    "Findings / Required Changes",
    ...(headings.includes("Non-blocking Observations") ? ["Non-blocking Observations"] : []),
    "CI / Verification",
    "Axis Coverage",
    ...(headings.includes("Limitations") ? ["Limitations"] : []),
  ];
  if (
    !required.every((heading, index) => headings[index] === heading) ||
    headings.length !== required.length ||
    !body.includes(`# **Verdict**\n\n**${verdict}**\n`) ||
    !/^\| \*\*Axis\*\* \| \*\*Verdict\*\* \| \*\*Coverage\*\* \|$/m.test(body) ||
    !qualityAxes.every(([axis]) =>
      new RegExp(`^\\| ${axis} — .* \\| (?:APPROVED|CHANGES_REQUESTED) \\| .+ \\|$`, "m").test(body),
    )
  )
    throw new Error("Publication does not follow the required review format");
}

/** Deterministic external review projection of the validated internal graph. */
export function renderQualityPublicationReview(validated: ValidatedQualityReview): {
  readonly body: string;
  readonly digest: string;
} {
  const { final, records } = validated;
  if (detectReviewSecrets({ final, records }).length) throw new UnsafeReviewSecretError();
  const checkText = (value: unknown): void => {
    if (typeof value === "string") assertQualityText(value);
    else if (Array.isArray(value)) value.forEach(checkText);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(checkText);
  };
  checkText({ final, records });
  const severityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
  const findings = [...final.findings].sort(
    (left, right) => severityOrder[left.severity] - severityOrder[right.severity],
  );
  const evidence = new Map(
    records.filter((record) => record.payload.kind === "evidence").map((record) => [record.id, record]),
  );
  // The validator admits root-authored dispositions only; CI requires native worker provenance.
  const completedWorkers = new Map(
    validated.nativeLineage.attempts
      .filter((attempt) => attempt.status === "completed")
      .map((attempt) => [attempt.agentId, attempt]),
  );
  const completedCiEvidence = (id: string): boolean => {
    const record = evidence.get(id);
    if (record?.payload.kind !== "evidence" || record.payload.source.kind !== "ci") return true;
    const worker = completedWorkers.get(record.source.agentId);
    return worker?.sessionId === record.source.sessionId && worker.evidenceSequences.includes(record.source.sequence);
  };
  const citation = (id: string): string => {
    const record = evidence.get(id);
    if (!record || record.payload.kind !== "evidence") throw new TypeError(`Missing publication evidence: ${id}`);
    const { source, observation } = record.payload;
    const location =
      source.kind === "code"
        ? `${source.path}:${source.lineStart}-${source.lineEnd}`
        : source.kind === "history"
          ? (source.path ?? "commit history")
          : "CI";
    const provenance =
      source.kind === "ci" && !completedCiEvidence(id) ? "; audit-only CI source from an incomplete native worker" : "";
    return `${qualityText(observation)} (${qualityCode(location)}, ${qualityCode(source.sha)}${provenance})`;
  };
  const lines: string[] = [
    "# **Verdict**",
    "",
    `**${final.verdict}**`,
    "",
    "## **Summary**",
    "",
    qualityText(final.summary),
    "",
    "## **Findings / Required Changes**",
    "",
  ];
  if (final.findings.length === 0) lines.push("No blocking or actionable findings.", "");
  for (const [index, finding] of findings.entries()) {
    lines.push(
      `${index + 1}. **[${finding.severity}] ${qualityText(finding.title)}** — ${qualityCode(`${finding.location.path}:${finding.location.lineStart}-${finding.location.lineEnd}`)} (${qualityCode(finding.location.sha)})${finding.blocking ? "" : " — non-blocking"}`,
      `   - Failure: ${qualityText(finding.failureCondition)}`,
      `   - Impact: ${qualityText(finding.impact)}`,
      `   - Correction: ${qualityText(finding.correction)}`,
      `   - Severity: ${qualityText(finding.severityRationale)}`,
      `   - Disposition: ${qualityText(finding.blockingRationale)}`,
      ...finding.evidenceIds.map((id) => `   - Evidence: ${citation(id)}`),
      ...finding.counterevidenceIds.map((id) => `   - Counterevidence: ${citation(id)}`),
      ...finding.verificationIds.map((id) => {
        const record = records.find((record) => record.id === id && record.payload.kind === "verification");
        if (!record || record.payload.kind !== "verification") throw new TypeError("Missing publication verification");
        return `   - Verification (${record.payload.outcome}): ${qualityText(record.payload.rationale)}`;
      }),
      "",
    );
  }
  if (final.nonBlockingObservations.length) {
    lines.push("## **Non-blocking Observations**", "");
    for (const observation of final.nonBlockingObservations) lines.push(`- ${qualityText(observation)}`);
    lines.push("");
  }
  const ci = records.filter(
    (record) =>
      record.payload.kind === "evidence" && record.payload.source.kind === "ci" && completedCiEvidence(record.id),
  );
  lines.push(
    "## **CI / Verification**",
    "",
    `- Reviewed the exact remote head: ${qualityCode(final.headSha)}.`,
    "",
    qualityText(final.verificationSummary),
    "",
    ...(ci.length
      ? ci.map((record) => `- ${citation(record.id)}`)
      : [
          "- No exact-head CI evidence from a completed native worker was recorded in the sealed graph; this review did not run PR code.",
        ]),
    "- Initial review and an independent omission sweep covered the frozen scope. Review verification was static; PR code was not executed.",
    "",
    "## **Axis Coverage**",
    "",
    "| **Axis** | **Verdict** | **Coverage** |",
    "|---|---|---|",
  );
  for (const [axis, label] of qualityAxes) {
    const coverage = final.axisCoverage[axis];
    const blocking = findings.flatMap((finding, index) =>
      finding.blocking && finding.axis === axis ? [index + 1] : [],
    );
    lines.push(
      `| ${axis} — ${label} | ${blocking.length ? "CHANGES_REQUESTED" : "APPROVED"} | ${qualityText(coverage.summary).replace(/ {2}\n/g, "<br>")}${blocking.length ? `; blocking finding${blocking.length === 1 ? "" : "s"} ${blocking.join(", ")}` : ""} |`,
    );
  }
  if (final.limitations.length) {
    lines.push("", "## **Limitations**", "");
    for (const limitation of final.limitations) lines.push(`- ${qualityText(limitation.reason)}`);
  }
  const body = lines.join("\n");
  assertQualityPublicationFormat(body, final.verdict);
  const requiredBytes = Buffer.byteLength(body, "utf8");
  if (requiredBytes > PUBLICATION_REVIEW_MAX_BYTES)
    throw new PublicationReviewCapacityError(requiredBytes, PUBLICATION_REVIEW_MAX_BYTES);
  return { body, digest: sha256Hex(body) };
}
