import type { ControllerFindingProvenanceV1 } from "../../contracts/review-controller-v1/contract.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface FormalReviewHostSnapshot {
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export interface CiFailureRenderInput {
  readonly reviewedHeadSha: string;
  readonly baseSha: string;
  readonly failedChecks: readonly { readonly name: string; readonly state: string; readonly bucket: string; readonly link?: string }[];
  readonly evidenceDigest: string;
  readonly marker: string;
}

export interface FormalReviewRenderInput {
  readonly verdict: "APPROVED" | "CHANGES_REQUESTED";
  readonly summary: string;
  readonly findings: readonly { readonly priority: "P0" | "P1" | "P2" | "P3"; readonly text: string; readonly provenance?: ControllerFindingProvenanceV1 }[];
  readonly verification: readonly string[];
  readonly ciChecks?: readonly { readonly name: string; readonly state: string; readonly bucket: string; readonly link?: string | null }[];
  readonly limitations: readonly string[];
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
  return decoder.decode(encoder.encode(value))
    .replace(/\0/g, "�")
    .replace(/\r\n?/g, "\n")
    .replace(/\\/g, "\\\\")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[|`[\]]/g, "\\$&");
}

function assertFormalInput(input: Pick<FormalReviewRenderInput, "reviewedHeadSha" | "baseSha" | "evidenceDigest" | "marker">): void {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(input.reviewedHeadSha) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(input.baseSha)) throw new TypeError("rendered review requires full head and base SHAs");
  if (!/^[0-9a-f]{64}$/i.test(input.evidenceDigest)) throw new TypeError("rendered review requires a SHA-256 evidence digest");
  if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(input.marker)) throw new TypeError("rendered review requires a safe marker");
}

/** Renders the sole externally visible review format; all model-derived text is neutralized and bounded. */
export function renderFormalReview(input: FormalReviewRenderInput): string {
  assertFormalInput(input);
  const clean = (value: string, limit = 1_024) => {
    const normalized = neutralizeUntrustedText(value).replace(/\n+/g, " ").trim();
    if (!normalized) return "None.";
    return normalized.length <= limit ? normalized : `${normalized.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
  };
  const hostSnapshot = input.hostSnapshot ?? input.snapshot ?? (input.hostFiles === undefined ? undefined : { files: input.hostFiles });
  const findings = input.findings.slice(0, 50).map((finding, index) => renderFinding(finding, index + 1, clean, hostSnapshot));
  const verification = input.verification.slice(0, 25).map((item) => `- ${clean(item, 512)}`);
  const checks = renderCiSummary(input.ciChecks ?? [], clean);
  const limitations = [...new Set(input.limitations.map((item) => clean(item, 512)).filter((item) => item !== "None."))].slice(0, 25).map((item) => `- ${item}`);
  return [
    "## Verdict", "", `**${input.verdict}**`, "",
    "## Summary", "", clean(input.summary), "",
    "## Findings / Required Changes", "", ...(findings.length ? findings : ["None."]), "",
    "## CI / Verification", "",
    `- Reviewed the exact remote head: \`${input.reviewedHeadSha.toLowerCase()}\`.`,
    ...(checks.length ? checks : []),
    ...(verification.length ? verification : ["- No additional verification evidence."]), "",
    "## Axis Coverage", "", "| Axis | Verdict | Coverage |", "|---|---|---|",
    ...(["A1", "A2", "A3", "A4", "A5"] as const).map((axis) => `| ${axisLabel(axis)} | ${input.axisVerdicts[axis]} | ${clean(input.axisCoverage[axis], 320)} |`),
    ...(limitations.length ? ["", "## Limitations", "", ...limitations] : []),
    "", `<!-- parang:${input.marker} -->`,
  ].join("\n");
}

function renderCiSummary(
  checks: FormalReviewRenderInput["ciChecks"] extends readonly (infer T)[] | undefined ? readonly T[] : never,
  clean: (value: string, limit?: number) => string,
): string[] {
  if (checks.length === 0) return [];
  const needsHuman = checks.filter((check) => `${check.name} ${check.state} ${check.bucket}`.toLowerCase().includes("needs-human"));
  const considered = checks.filter((check) => !needsHuman.includes(check));
  const passing = considered.filter((check) => check.bucket.toLowerCase() === "pass");
  const failing = considered.filter((check) => check.bucket.toLowerCase() === "fail");
  const unavailable = considered.filter((check) => !passing.includes(check) && !failing.includes(check));
  const names = (items: readonly { readonly name: string }[], limit = 3) => items.slice(0, limit).map((check) => `\`${clean(check.name, 120)}\``).join(", ");
  const lines = [`- CI summary: ${passing.length} passing, ${failing.length} failing, ${unavailable.length} pending/cancelled/skipped.`];
  if (failing.length) lines.push(`- Failing checks: ${names(failing)}.`);
  if (needsHuman.length) lines.push(`- ${needsHuman.length} needs-human check${needsHuman.length === 1 ? " is" : "s are"} non-gating and excluded from the verdict.`);
  return lines;
}

function renderFinding(
  finding: FormalReviewRenderInput["findings"][number],
  index: number,
  clean: (value: string, limit?: number) => string,
  hostSnapshot?: FormalReviewHostSnapshot,
): string {
  if (finding.provenance !== undefined) {
    const host = hostFindingReference(finding.provenance, hostSnapshot);
    if (host !== undefined) {
      const parts = finding.text.split(" || ");
      const title = clean(parts[0] ?? "Finding", 256).replace(/[.\s]+$/, "") || "Finding";
      const detail = clean(parts.length >= 3 ? parts.slice(2).join(" || ") : finding.text, 2_500).replace(/\s+Host excerpt: [\s\S]*$/i, "").replace(/\\`/g, "`").replace(/```/g, "\\`\\`\\`");
      return `${index}. **[${finding.priority}] ${title}.**  \n   **Reference:** \`${clean(host.reference, 512)}\`  \n   ${detail}${host.excerpt ? `  \n   **Excerpt:** \`${clean(host.excerpt, 512)}\`` : ""}`;
    }
    // A provenance-bearing finding without host bytes cannot safely render a
    // model-supplied path or line reference.
    return `${index}. **[${finding.priority}]** ${clean(finding.text.split(" || ")[0] ?? finding.text)}`;
  }
  const parts = finding.text.split(" || ");
  if (parts.length === 3 && /^[^\s:][^:]*:\d+(?:-\d+)?(?:,\s*\d+(?:-\d+)?)*$/.test(parts[1]!)) {
    const title = clean(parts[0]!, 256).replace(/[.\s]+$/, "") || "Finding";
    const detail = clean(parts[2]!, 2_500).replace(/\\`/g, "`").replace(/```/g, "\\`\\`\\`");
    return `${index}. **[${finding.priority}] ${title}.**  \n   **Reference:** \`${clean(parts[1]!, 512)}\`  \n   ${detail}`;
  }
  return `${index}. **[${finding.priority}]** ${clean(finding.text)}`;
}

function hostFindingReference(
  provenance: ControllerFindingProvenanceV1,
  hostSnapshot: FormalReviewHostSnapshot | undefined,
): { readonly reference: string; readonly excerpt: string } | undefined {
  if (hostSnapshot === undefined || provenance === null || typeof provenance !== "object" || provenance.lane !== "A1" || provenance.kind !== "claim_implementation_mismatch" || provenance.implementation === null || typeof provenance.implementation !== "object" || typeof provenance.implementation.path !== "string" || !Number.isSafeInteger(provenance.implementation.startByte) || !Number.isSafeInteger(provenance.implementation.endByte)) return undefined;
  const bytes = hostSnapshot.files.get(provenance.implementation.path);
  if (bytes === undefined || bytes.includes(0)) return undefined;
  const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    strictDecoder.decode(bytes);
  } catch {
    return undefined;
  }
  if (provenance.implementation.startByte < 0 || provenance.implementation.endByte <= provenance.implementation.startByte || provenance.implementation.endByte > bytes.byteLength) return undefined;
  let prefix: string;
  let through: string;
  let excerpt: string;
  try {
    prefix = strictDecoder.decode(bytes.slice(0, provenance.implementation.startByte));
    through = strictDecoder.decode(bytes.slice(0, provenance.implementation.endByte - 1));
    excerpt = strictDecoder.decode(bytes.slice(provenance.implementation.startByte, provenance.implementation.endByte));
  } catch {
    return undefined;
  }
  const startLine = 1 + (prefix.match(/\n/g)?.length ?? 0);
  const endLine = 1 + (through.match(/\n/g)?.length ?? 0);
  return { reference: `${provenance.implementation.path}:${startLine}${endLine === startLine ? "" : `-${endLine}`}`, excerpt: excerpt.replace(/\r\n?/g, "\n").replace(/\n+/g, " ").trim().slice(0, 512) };
}

function axisLabel(axis: "A1" | "A2" | "A3" | "A4" | "A5"): string {
  return ({
    A1: "A1. Intent / Policy / Contract",
    A2: "A2. Architecture / Correctness / Failure",
    A3: "A3. Security / Privacy / Trust",
    A4: "A4. Verification / Tests / CI",
    A5: "A5. Context / Compatibility / Platform",
  } as const)[axis];
}

/** Renders a bounded, neutralized CI failure verdict without model-generated review content. */
export function renderCiFailureReview(input: CiFailureRenderInput): string {
  return renderFormalReview({
    verdict: "CHANGES_REQUESTED",
    summary: "Required CI has not passed; code review cannot be approved.",
    findings: input.failedChecks.slice(0, 25).map((check) => ({
      priority: "P1" as const,
      text: `Required check ${check.name} reported ${check.state} (${check.bucket})${check.link === undefined ? "" : `: ${check.link}`}`,
    })),
    verification: ["Repository policy requires passing CI; A1-A5 review lanes were not invoked."],
    ciChecks: input.failedChecks,
    limitations: [],
    axisCoverage: { A1: "Not run: CI failed.", A2: "Not run: CI failed.", A3: "Not run: CI failed.", A4: "Required CI failed.", A5: "Not run: CI failed." },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "CHANGES_REQUESTED", A5: "APPROVED" },
    reviewedHeadSha: input.reviewedHeadSha,
    baseSha: input.baseSha,
    evidenceDigest: input.evidenceDigest,
    marker: input.marker,
  });
}
