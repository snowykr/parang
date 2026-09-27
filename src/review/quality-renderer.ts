import { sha256Hex } from "../contracts/canonical.js";
import { detectReviewSecrets, UnsafeReviewSecretError } from "./review-secret-safety.js";
import type {
  QualityEventPayload,
  QualityReadonly,
  QualityRecord,
  QualityRecordOf,
  ValidatedQualityReview,
} from "./review-result.js";

/** Conservative local delivery budget, not a claim about the GitHub API's maximum. */
export const QUALITY_REVIEW_MAX_BYTES = 48_000;

export interface QualityReviewRenderOptions {
  readonly maxBytes?: number;
}

export interface RenderedQualityReview {
  readonly body: string;
  /** SHA-256 of the exact UTF-8 Markdown body, without a publication marker. */
  readonly digest: string;
  readonly displayedFindingIds: readonly string[];
  /** Final findings' source candidates only, in first-appearance order. */
  readonly sourceCandidateIds: readonly string[];
}

export class QualityReviewCapacityError extends RangeError {
  constructor(
    readonly requiredBytes: number,
    readonly maxBytes: number,
  ) {
    super(
      `Complete quality review requires ${requiredBytes} UTF-8 bytes; the delivery budget is ${maxBytes}. No body was returned.`,
    );
    this.name = "QualityReviewCapacityError";
  }
}

function assertDisplayText(value: string): void {
  if (typeof value !== "string") throw new TypeError("Quality review display fields must be strings");
  // LF and tab are preserved. Reject rather than normalize other controls, including CR and bidi overrides.
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value)) {
    throw new TypeError("Quality review text contains unsupported control characters");
  }
  if (/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)) {
    throw new TypeError("Quality review text contains a lone Unicode surrogate");
  }
  if (/<!--\s*parang:[A-Za-z0-9._:-]+\s*-->/i.test(value)) {
    throw new TypeError("Quality review text contains a reserved publication marker");
  }
}

function html(value: string): string {
  assertDisplayText(value);
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escape syntax, not meaning: retain words, punctuation and every supplied line break. */
function prose(value: string): string {
  return html(value)
    .replace(/[\\`*_[\]{}()#+.!|~=-]/g, "\\$&")
    .replace(/@/g, "&#64;")
    .replace(/:/g, "&#58;")
    .replace(/^[ \t]+/gm, (indent) => indent.replace(/ /g, "&#32;").replace(/\t/g, "&#9;"))
    .replace(/\n/g, "  \n");
}

function code(value: string): string {
  // Entities keep even backtick-bearing paths literal inside an inline HTML code span.
  const literal = html(value)
    .replace(/[\\`*_[\]~@]/g, (character) => `&#${character.charCodeAt(0)};`)
    .replace(/\n/g, "<br>");
  return `<code>${literal}</code>`;
}

function references(ids: readonly string[]): string {
  return ids.length ? ids.map(code).join(", ") : "None.";
}

/**
 * Render an already-validated graph. This is neither graph validation nor publication authority.
 * The caller must retain the complete source records; capacity or unsafe-text failures return no partial body.
 */
export function renderQualityReview(
  validated: ValidatedQualityReview,
  options: QualityReviewRenderOptions = {},
): RenderedQualityReview {
  const maxBytes = options.maxBytes === undefined ? QUALITY_REVIEW_MAX_BYTES : options.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > QUALITY_REVIEW_MAX_BYTES) {
    throw new RangeError(`maxBytes must be a positive safe integer no greater than ${QUALITY_REVIEW_MAX_BYTES}`);
  }
  if (
    !validated ||
    typeof validated !== "object" ||
    !validated.final ||
    validated.final.version !== 1 ||
    !["APPROVED", "CHANGES_REQUESTED"].includes(validated.final.verdict) ||
    !Array.isArray(validated.records) ||
    !Array.isArray(validated.final.findings) ||
    !Array.isArray(validated.final.limitations)
  ) {
    throw new TypeError("Expected an already-validated quality review graph");
  }
  if (detectReviewSecrets({ final: validated.final, records: validated.records }).length)
    throw new UnsafeReviewSecretError();
  const records = new Map<string, QualityReadonly<QualityRecord>>();
  for (const record of validated.records) {
    if (records.has(record.id)) throw new TypeError("Quality review contains duplicate record IDs");
    records.set(record.id, record);
  }
  function recordOf<K extends QualityEventPayload["kind"]>(id: string, kind: K): QualityReadonly<QualityRecordOf<K>> {
    const record = records.get(id);
    if (!record || record.payload.kind !== kind)
      throw new TypeError(`Quality review is missing a referenced ${kind} record`);
    return record as QualityReadonly<QualityRecordOf<K>>;
  }
  function evidence(id: string): string {
    const { payload } = recordOf(id, "evidence");
    const source = payload.source;
    const location =
      source.kind === "code"
        ? `; path: ${code(`${source.path}:L${source.lineStart}-L${source.lineEnd}`)}`
        : source.kind === "history" && source.path !== undefined
          ? `; path: ${code(source.path)}`
          : "";
    return `- **Evidence ID:** ${code(id)}; kind: ${code(source.kind)}; SHA: ${code(source.sha)}${location}\n\n${prose(payload.observation)}\n`;
  }
  const final = validated.final;
  const lines = [
    "## Verdict",
    "",
    `**${final.verdict}**`,
    "",
    "## Summary",
    "",
    prose(final.summary),
    "",
    "## Reviewed snapshot",
    "",
    `- **Repository:** ${code(final.repositoryId)}`,
    `- **Pull request:** ${final.prNumber}`,
    `- **Head SHA:** ${code(final.headSha)}`,
    `- **Base SHA:** ${code(final.baseSha)}`,
    `- **Merge-base SHA:** ${code(final.mergeBaseSha)}`,
    `- **Corpus digest:** ${code(final.corpusDigest)}`,
    "",
    "## Findings",
    "",
  ];
  const displayedFindingIds: string[] = [];
  const sourceCandidateIds = new Set<string>();
  if (!final.findings.length) lines.push("None.", "");
  for (const [index, finding] of final.findings.entries()) {
    const origins = finding.sourceCandidateIds.map((id) => recordOf(id, "candidate").source);
    lines.push(
      `### Finding ${index + 1}`,
      "",
      "**Title**",
      "",
      prose(finding.title),
      "",
      `- **Finding ID:** ${code(finding.id)}`,
      `- **Source candidate IDs:** ${references(finding.sourceCandidateIds)}`,
      `- **Severity:** ${code(finding.severity)}`,
      `- **Blocking:** ${finding.blocking ? "Yes" : "No"}`,
      `- **Location:** ${code(`${finding.location.path}:L${finding.location.lineStart}-L${finding.location.lineEnd}`)} at SHA ${code(finding.location.sha)}`,
      "",
      "**Severity rationale**",
      "",
      prose(finding.severityRationale),
      "",
      "**Blocking rationale**",
      "",
      prose(finding.blockingRationale),
      "",
      "**Failure condition**",
      "",
      prose(finding.failureCondition),
      "",
      "**Impact**",
      "",
      prose(finding.impact),
      "",
      "**Required correction / expected behavior**",
      "",
      prose(finding.correction),
      "",
      "#### Evidence",
      "",
      ...finding.evidenceIds.map(evidence),
      "",
      "#### Counterevidence",
      "",
      ...(finding.counterevidenceIds.length ? finding.counterevidenceIds.map(evidence) : ["None."]),
      "",
      "#### Verification",
      "",
    );
    for (const id of finding.verificationIds) {
      const record = recordOf(id, "verification");
      const { payload, source } = record;
      const independent =
        source.agentId !== validated.nativeLineage.rootAgentId &&
        origins.every((origin) => origin.agentId !== source.agentId && origin.sessionId !== source.sessionId);
      lines.push(
        `- **${independent ? "Independent verification" : "Additional verification"}:** ${code(id)}`,
        `- **Candidate ID:** ${code(payload.candidateId)}`,
        `- **Candidate digest:** ${code(payload.candidateDigest)}`,
        `- **Outcome:** ${code(payload.outcome)}`,
        `- **Evidence IDs:** ${references(payload.evidenceIds)}`,
        `- **Counterevidence IDs:** ${references(payload.counterevidenceIds)}`,
        "",
        "**Verification rationale**",
        "",
        prose(payload.rationale),
        "",
      );
    }
    displayedFindingIds.push(finding.id);
    for (const id of finding.sourceCandidateIds) sourceCandidateIds.add(id);
  }
  if (final.nonBlockingObservations.length) {
    lines.push("## Non-blocking Observations", "");
    for (const observation of final.nonBlockingObservations) lines.push(prose(observation), "");
  }
  lines.push("## CI / Verification", "", prose(final.verificationSummary), "");
  lines.push("## Limitations", "");
  if (!final.limitations.length) lines.push("None.", "");
  for (const [index, limitation] of final.limitations.entries()) {
    lines.push(
      `### Limitation ${index + 1}`,
      "",
      `**Candidate IDs:** ${references(limitation.candidateIds)}`,
      "",
      prose(limitation.reason),
      "",
    );
  }
  const body = lines.join("\n");
  const requiredBytes = Buffer.byteLength(body, "utf8");
  if (requiredBytes > maxBytes) throw new QualityReviewCapacityError(requiredBytes, maxBytes);
  return Object.freeze({
    body,
    digest: sha256Hex(body),
    displayedFindingIds: Object.freeze(displayedFindingIds),
    sourceCandidateIds: Object.freeze([...sourceCandidateIds]),
  });
}
