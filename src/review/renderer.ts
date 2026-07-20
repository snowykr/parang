import type { Verdict } from "../contracts/schemas.js";
import type { FindingV1 } from "./aggregator.js";

export const PARANG_FOOTER = "[repo owner's parang agent 🔹]";
const REVIEW_BODY_BUDGET = 65_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface CiFailureRenderInput {
  readonly reviewedHeadSha: string;
  readonly baseSha: string;
  readonly failedChecks: readonly { readonly name: string; readonly state: string; readonly bucket: string; readonly link?: string }[];
  readonly evidenceDigest: string;
  readonly marker: string;
}
export interface RenderPerspective { readonly id: "P1" | "P2" | "P3" | "P4" | "P5"; readonly completion: "COMPLETE" | "INCONCLUSIVE"; readonly limitation?: string; }
export interface ReviewRenderInput { readonly verdict: Verdict; readonly reviewedHeadSha: string; readonly baseSha: string; readonly ci: string; readonly protection?: string; readonly summary?: string; readonly findings: readonly FindingV1[]; readonly advisories?: readonly FindingV1[]; readonly perspectives: readonly RenderPerspective[]; readonly limitations?: readonly string[]; readonly ownerQuestions?: readonly string[]; readonly failedChecks?: readonly CiFailureRenderInput["failedChecks"][number][]; readonly evidenceDigest: string; readonly marker: string; }

/** Preserves text for callers while neutralizing the two trusted publication markers. */
export function neutralizeUntrustedText(value: string): string {
  return decoder.decode(encoder.encode(value)).replace(/\0/g, "�").replace(/\r\n?/g, "\n").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").split("\n").map((line) => /^(OWNER_CONFIRMATION_REQUIRED|REQUEST_CHANGES|MERGE_READY)\b/.test(line) || line.includes(PARANG_FOOTER) ? `​${line}` : line).join("\n");
}
function inert(label: string, value: string): string[] { return [`- ${label}:`, ...neutralizeUntrustedText(value).split("\n").map((line) => `    ${line}`)]; }
function values(items: readonly string[] | undefined): string[] { return !items?.length ? ["- none"] : items.flatMap((item) => inert("text", item)); }
function priorityRank(priority: FindingV1["priority"]): number { return Number(priority.slice(1)); }
function ordered(findings: readonly FindingV1[] | undefined): readonly FindingV1[] {
  return findings ? findings.map((finding, index) => ({ finding, index })).sort((a, b) => priorityRank(a.finding.priority) - priorityRank(b.finding.priority) || a.index - b.index).map(({ finding }) => finding) : [];
}
function findingLines(findings: readonly FindingV1[] | undefined): string[] {
  const items = ordered(findings);
  if (!items.length) return ["- none"];
  return items.flatMap((finding) => [
    `- ${finding.priority} finding (confidence ${finding.confidence.toFixed(3)})`,
    ...inert("Claim", finding.claim).map((line) => `  ${line}`), ...inert("Description", finding.description).map((line) => `  ${line}`),
    ...inert("Location", `${finding.path}:${finding.range.start}-${finding.range.end}`).map((line) => `  ${line}`), ...inert("Evidence", finding.evidence.join("\n")).map((line) => `  ${line}`),
    ...inert("Impact", finding.impact).map((line) => `  ${line}`), ...inert("Required fix", finding.requiredFix).map((line) => `  ${line}`),
  ]);
}
function section(title: string, body: readonly string[]): string[] { return [`## ${title}`, ...body]; }
function bytes(value: string): number { return encoder.encode(value).byteLength; }
function utf8Prefix(value: string, limit: number): string {
  const normalized = decoder.decode(encoder.encode(value));
  let used = 0;
  let end = 0;
  for (const character of normalized) {
    const point = character.codePointAt(0)!;
    const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (used + size > limit) break;
    used += size;
    end += character.length;
  }
  return normalized.slice(0, end);
}
function bounded(value: string): string { return utf8Prefix(value, 512); }
function ciFailureLines(checks: readonly CiFailureRenderInput["failedChecks"][number][]): string[] {
  return checks.slice(0, 25).flatMap((check) => [
    "- failed required check",
    ...inert("name", bounded(check.name)).map((line) => `  ${line}`),
    ...inert("state", bounded(check.state)).map((line) => `  ${line}`),
    ...inert("bucket", bounded(check.bucket)).map((line) => `  ${line}`),
    ...(check.link === undefined ? [] : inert("link", bounded(check.link)).map((line) => `  ${line}`)),
  ]);
}
function fixedSuffix(input: ReviewRenderInput): string[] {
  return ["", ...section("Evidence Digest", [`- ${input.evidenceDigest.toLowerCase()}`]), "", `<!-- parang:${input.marker} -->`, PARANG_FOOTER];
}
const truncationNotice = ["", "## Rendering Notice", "- Renderer notice: model-controlled content was truncated or omitted to fit the GitHub byte limit."];

/** Renders the fixed publication order; every model-controlled value is an indented literal block. */
export function renderReview(input: ReviewRenderInput): string {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(input.reviewedHeadSha) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(input.baseSha)) throw new TypeError("rendered review requires full head and base SHAs");
  if (!/^[0-9a-f]{64}$/i.test(input.evidenceDigest)) throw new TypeError("rendered review requires a SHA-256 evidence digest");
  if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(input.marker)) throw new TypeError("rendered review requires a safe marker");
  const output = [input.verdict, "", ...section("Head / Base", [`- head: ${input.reviewedHeadSha.toLowerCase()}`, `- base: ${input.baseSha.toLowerCase()}`])];
  const suffix = fixedSuffix(input);
  const reserve = bytes(`\n${[...truncationNotice, ...suffix].join("\n")}`);
  let truncated = false;
  const append = (line: string): boolean => {
    const separator = output.length ? "\n" : "";
    if (bytes(output.join("\n")) + bytes(separator) + bytes(line) + reserve <= REVIEW_BODY_BUDGET) {
      output.push(line);
      return true;
    }
    return false;
  };
  const appendSection = (title: string, body: readonly string[]): void => {
    if (truncated || !append("")) { truncated = true; return; }
    if (!append(`## ${title}`)) { output.pop(); truncated = true; return; }
    for (const line of body) {
      if (append(line)) continue;
      const used = bytes(output.join("\n")) + bytes("\n") + reserve;
      const clipped = utf8Prefix(line, REVIEW_BODY_BUDGET - used);
      if (clipped) output.push(clipped);
      truncated = true;
      return;
    }
  };
  appendSection("CI / Protection", [...inert("CI", input.ci), ...inert("protection", input.protection ?? "not asserted")]);
  if (input.failedChecks) appendSection("Failed Required Checks", ciFailureLines(input.failedChecks));
  appendSection("Summary", input.summary ? inert("Summary", input.summary) : ["- none"]);
  appendSection("Findings", findingLines(input.findings));
  appendSection("Advisories", findingLines(input.advisories));
  const perspectives = input.perspectives.flatMap((item) => item.limitation ? [`- ${item.id}: ${item.completion}`, ...inert("limitation", item.limitation).map((line) => `  ${line}`)] : [`- ${item.id}: ${item.completion}`]);
  appendSection("Perspectives", perspectives.length ? perspectives : ["- none"]);
  appendSection("Limitations / Owner Questions", values([...(input.limitations ?? []), ...(input.ownerQuestions ?? [])]));
  return [...output, ...(truncated ? truncationNotice : []), ...suffix].join("\n");
}

/** Renders a bounded, neutralized CI failure verdict without model-generated review content. */
export function renderCiFailureReview(input: CiFailureRenderInput): string {
  return renderReview({
    verdict: "REQUEST_CHANGES", reviewedHeadSha: input.reviewedHeadSha, baseSha: input.baseSha,
    ci: "Required CI failed", summary: "Required CI must pass before code review can run.",
    findings: [], advisories: [], perspectives: [], limitations: ["Code-review perspectives were not invoked."],
    ownerQuestions: [], evidenceDigest: input.evidenceDigest, marker: input.marker,
    protection: "Not evaluated because required CI has not passed.", failedChecks: input.failedChecks,
  });
}