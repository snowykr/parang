import type { Verdict } from "../contracts/schemas.js";
import type { FindingV1 } from "./aggregator.js";

export const PARANG_FOOTER = "[repo owner's parang agent 🔹]";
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
  return value.replace(/\0/g, "�").replace(/\r\n?/g, "\n").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").split("\n").map((line) => /^(OWNER_CONFIRMATION_REQUIRED|REQUEST_CHANGES|MERGE_READY)\b/.test(line) || line.includes(PARANG_FOOTER) ? `​${line}` : line).join("\n");
}
function inert(label: string, value: string): string[] { return [`- ${label}:`, ...neutralizeUntrustedText(value).split("\n").map((line) => `    ${line}`)]; }
function values(values: readonly string[] | undefined): string[] { return !values?.length ? ["- none"] : values.flatMap((value) => inert("text", value)); }
function findingLines(findings: readonly FindingV1[] | undefined): string[] {
  if (!findings?.length) return ["- none"];
  return findings.flatMap((finding) => [
    `- ${finding.priority} finding (confidence ${finding.confidence.toFixed(3)})`,
    ...inert("Claim", finding.claim).map((line) => `  ${line}`), ...inert("Description", finding.description).map((line) => `  ${line}`),
    ...inert("Location", `${finding.path}:${finding.range.start}-${finding.range.end}`).map((line) => `  ${line}`), ...inert("Evidence", finding.evidence.join("\n")).map((line) => `  ${line}`),
    ...inert("Impact", finding.impact).map((line) => `  ${line}`), ...inert("Required fix", finding.requiredFix).map((line) => `  ${line}`),
  ]);
}
function section(title: string, body: readonly string[]): string[] { return [`## ${title}`, ...body]; }

/** Renders the fixed publication order; every model-controlled value is an indented literal block. */
export function renderReview(input: ReviewRenderInput): string {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(input.reviewedHeadSha) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(input.baseSha)) throw new TypeError("rendered review requires full head and base SHAs");
  if (!/^[0-9a-f]{64}$/i.test(input.evidenceDigest)) throw new TypeError("rendered review requires a SHA-256 evidence digest");
  if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(input.marker)) throw new TypeError("rendered review requires a safe marker");
  const output: string[] = [input.verdict, "", ...section("Head / Base", [`- head: ${input.reviewedHeadSha.toLowerCase()}`, `- base: ${input.baseSha.toLowerCase()}`]), "", ...section("CI / Protection", [...inert("CI", input.ci), ...inert("protection", input.protection ?? "not asserted")]), ...(input.failedChecks ? ["", ...section("Failed Required Checks", ciFailureLines(input.failedChecks))] : []), "", ...section("Summary", input.summary ? inert("Summary", input.summary) : ["- none"]), "", ...section("Findings", findingLines(input.findings)), "", ...section("Advisories", findingLines(input.advisories))];
  const perspectiveLines = input.perspectives.flatMap((perspective) => perspective.limitation ? [`- ${perspective.id}: ${perspective.completion}`, ...inert("limitation", perspective.limitation).map((line) => `  ${line}`)] : [`- ${perspective.id}: ${perspective.completion}`]);
  output.push("", ...section("Perspectives", perspectiveLines.length ? perspectiveLines : ["- none"]), "", ...section("Limitations / Owner Questions", values([...(input.limitations ?? []), ...(input.ownerQuestions ?? [])])), "", ...section("Evidence Digest", [`- ${input.evidenceDigest.toLowerCase()}`]), "", `<!-- parang:${input.marker} -->`, PARANG_FOOTER);
  return output.join("\n");
}
function bounded(value: string): string { return value.slice(0, 512); }
function ciFailureLines(checks: readonly CiFailureRenderInput["failedChecks"][number][]): string[] {
  return checks.slice(0, 25).flatMap((check) => [
    "- failed required check",
    ...inert("name", bounded(check.name)).map((line) => `  ${line}`),
    ...inert("state", bounded(check.state)).map((line) => `  ${line}`),
    ...inert("bucket", bounded(check.bucket)).map((line) => `  ${line}`),
    ...(check.link === undefined ? [] : inert("link", bounded(check.link)).map((line) => `  ${line}`)),
  ]);
}
/** Renders a bounded, neutralized CI failure verdict without model-generated review content. */
export function renderCiFailureReview(input: CiFailureRenderInput): string {
  return renderReview({
    verdict: "REQUEST_CHANGES",
    reviewedHeadSha: input.reviewedHeadSha,
    baseSha: input.baseSha,
    ci: "Required CI failed",
    summary: "Required CI must pass before code review can run.",
    findings: [],
    advisories: [],
    perspectives: [],
    limitations: ["Code-review perspectives were not invoked."],
    ownerQuestions: [],
    evidenceDigest: input.evidenceDigest,
    marker: input.marker,
    protection: "Not evaluated because required CI has not passed.",
    failedChecks: input.failedChecks,
  });
}
