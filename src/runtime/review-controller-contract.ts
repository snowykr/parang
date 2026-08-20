import { REVIEW_LANES_V1, type ControllerLaneResultV1, type ControllerSynthesisDecisionV1, type ReviewLaneV1 } from "../../contracts/review-controller-v1/contract.js";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";

export const GJC_CONTROLLER_LANE_TASKS: Readonly<Record<ReviewLaneV1, string>> = Object.freeze({
  A1: "Review API and compatibility boundaries using only brokered facts.",
  A2: "Review correctness and concurrency using only brokered facts.",
  A3: "Review security and privacy using only brokered facts.",
  A4: "Review tests, CI, and observable regressions using only brokered facts.",
  A5: "Review integration, documentation, and platform behavior using only brokered facts.",
});

/** Hashes the immutable snapshot and the complete durable A1-A4 artifact surface. */
export function controllerEvidenceDigest(snapshotDigest: string, results: readonly ControllerLaneResultV1[]): string {
  if (!/^[0-9a-f]{64}$/i.test(snapshotDigest)) throw new TypeError("controller evidence requires a SHA-256 snapshot digest");
  return sha256Hex(canonicalizeJson({
    snapshotDigest: snapshotDigest.toLowerCase(),
    results: [...results]
      .sort((left, right) => left.lane.localeCompare(right.lane))
      .map((result) => ({
        lane: result.lane,
        snapshotDigest: result.snapshotDigest,
        outputDigest: result.outputDigest,
        findings: result.findings,
        limitations: result.limitations,
        coverage: result.coverage,
      })),
  }));
}

export function synthesizeControllerResults(results: readonly ControllerLaneResultV1[]): ControllerSynthesisDecisionV1 {
  if (results.length !== REVIEW_LANES_V1.length || new Set(results.map((result) => result.lane)).size !== REVIEW_LANES_V1.length) {
    throw new Error("synthesis requires exactly one current result for every A1-A5 lane");
  }
  const coverage = Object.fromEntries(results.map((result) => [result.lane, result.coverage])) as Record<ReviewLaneV1, string>;
  const axisVerdicts = Object.fromEntries(results.map((result) => [
    result.lane,
    result.findings.some((finding) => finding.priority !== "P3") ? "CHANGES_REQUESTED" : "APPROVED",
  ])) as Record<ReviewLaneV1, "APPROVED" | "CHANGES_REQUESTED">;
  const limitations = [...new Map(results.flatMap((result) => result.limitations).map((limitation) => [
    limitationKey(limitation), limitation.trim().replace(/\s+/g, " "),
  ])).values()].filter((limitation) => limitation.length > 0).slice(0, 8);
  const findings = [...new Map(results.flatMap((result) => result.findings).map((finding) => [
    `${finding.priority}:${finding.text.trim().toLowerCase()}`, finding,
  ])).values()].sort((left, right) => left.priority.localeCompare(right.priority) || left.text.localeCompare(right.text)).slice(0, 50);
  const snapshotDigest = results[0]?.snapshotDigest;
  if (!snapshotDigest || results.some((result) => result.snapshotDigest !== snapshotDigest)) {
    throw new Error("synthesis requires one shared current snapshot digest");
  }
  const evidenceDigest = controllerEvidenceDigest(snapshotDigest, results);
  if (results.some((result) => result.status !== "COMPLETE")) {
    return { schemaVersion: 1, decision: "OWNER_CONFIRMATION_REQUIRED", reason: "one or more current lanes did not produce a complete artifact", findings, limitations, coverage, axisVerdicts, evidenceDigest };
  }
  const actionable = findings.filter((finding) => finding.priority !== "P3");
  const leadingTitles = actionable.slice(0, 2).map((finding) => finding.text.split(" || ")[0]?.trim().replace(/[.\s]+$/, "")).filter((title): title is string => Boolean(title));
  return {
    schemaVersion: 1,
    decision: actionable.length > 0 ? "CHANGES_REQUESTED" : "APPROVED",
    reason: actionable.length > 0
      ? `The five-axis review completed against the exact head and identified ${actionable.length} actionable ${actionable.length === 1 ? "issue" : "issues"}${leadingTitles.length ? `, led by ${leadingTitles.join(" and ")}` : ""}. These findings require changes before approval.`
      : "The five-axis review completed against the exact head without actionable P0-P2 findings. The reviewed API, correctness, security, verification, and compatibility boundaries are approved.",
    findings, limitations, coverage, axisVerdicts, evidenceDigest,
  };
}

function limitationKey(value: string): string {
  const normalized = value.trim().replace(/\s+/g, " ").toLowerCase();
  if (normalized.includes("ci") && normalized.includes("fail")) return "ci-failure-evidence";
  if (normalized.includes("ci summary") && (normalized.includes("empty") || normalized.includes("no record") || normalized.includes("no entr"))) return "ci-summary-unavailable";
  if (normalized.includes("runtime") && (normalized.includes("not performed") || normalized.includes("not available") || normalized.includes("not include"))) return "runtime-evidence-unavailable";
  return normalized;
}
