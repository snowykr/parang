import { fileURLToPath } from "node:url";
import {
  type NativeReviewAnalysis,
  type ReviewResultError,
  resultJsonCandidates,
  validateNativeReviewEvidence,
} from "../review/analysis.js";
import { REVIEW_AXES, type ReviewAxis } from "../review/axes.js";
import { BUN_UNTRUSTED_CWD_ARGS } from "./bun-untrusted-cwd.js";
import type {
  ReviewCandidateDisposition,
  ReviewCandidateFindingMatch,
  ReviewRestorationMismatch,
} from "./gjc-review-adjudication.js";

/**
 * In-session steering: when the coordinator ends its turn with a run the host
 * would reject, the review process sends it one more user message saying what to
 * fix, at most this many times in a run. The host's own checks stay authoritative;
 * steering only avoids discarding a run that one more turn can repair.
 */
export const REVIEW_STEERING_TURN_LIMIT = 3;
/** Why a steering turn was sent, as fixed codes for retained diagnostics. */
export const REVIEW_STEERING_REASONS = [
  /** No critic was ever scheduled: launch the initial required-axis cohort. */
  "critic_launch",
  /** An axis has no completed critic and none running: relaunch it. */
  "critic_replacement",
  /** Critic work was unfinished, or finished after the last final message. */
  "critic_await",
  /** The last assistant message was missing, empty, had tool calls or stopped on an error. */
  "final_message",
  /** The final text failed the host result check. */
  "result_check",
  /** A finding quotes text its file does not hold at the cited revision. */
  "evidence",
  /** A consequential critic candidate lacks a completed fresh independent countercheck. */
  "adjudication",
  /** A finding failed PR attribution and needs one bounded witness correction or withdrawal. */
  "attribution",
  /** A repaired result changed the findings or verdict of an earlier one. */
  "substance",
  /** Optional post-verification equivalence work was requested from the accepted coordinator. */
  "equivalence",
] as const;
export type ReviewSteeringReason = (typeof REVIEW_STEERING_REASONS)[number];
/** Counts only: no message, result text, path or rule detail is retained. */
export interface ReviewSteeringSummary {
  turns: number;
  byReason: Record<ReviewSteeringReason, number>;
  /** The reason still failing when the run ended unaccepted, or null. */
  unresolved: ReviewSteeringReason | null;
}

export function emptySteeringSummary(): ReviewSteeringSummary {
  return {
    turns: 0,
    byReason: Object.fromEntries(REVIEW_STEERING_REASONS.map((reason) => [reason, 0])) as Record<
      ReviewSteeringReason,
      number
    >,
    unresolved: null,
  };
}

/**
 * The commits the host admitted, from the lines it writes ahead of the prompt.
 * The first occurrence is host-owned; untrusted context follows the prompt.
 */
export function admittedCommits(prompt: string): { headSha: string; baseSha: string } | undefined {
  const head = /^Admitted head: ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(prompt)?.[1];
  const base = /^Admitted base: ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(prompt)?.[1];
  return head && base ? { headSha: head, baseSha: base } : undefined;
}

type ReadEvidence = (selection: readonly string[]) => Promise<string>;

/**
 * Runs the host's git evidence helper the way the host does, here inside the
 * review sandbox: Bun ignores the checkout's bunfig and dotenv, git gets no
 * system or global configuration, and the read is bounded and abortable.
 */
export function reviewEvidenceReader(checkout: string, signal: AbortSignal): ReadEvidence {
  const helper = fileURLToPath(new URL("./git-evidence-process.ts", import.meta.url));
  return async (selection) => {
    signal.throwIfAborted();
    const child = Bun.spawn([process.execPath, ...BUN_UNTRUSTED_CWD_ARGS, helper, ...selection], {
      cwd: checkout,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 30_000,
      signal,
    });
    const [bytes, code] = await Promise.all([new Response(child.stdout).bytes(), child.exited]);
    if (code !== 0) throw new Error("Unable to read immutable finding evidence bytes");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  };
}

/**
 * Indices of findings the host's evidence check would reject after re-anchoring:
 * the cited file does not exist at that revision or does not hold the quote.
 */
export async function rejectedEvidence(analysis: NativeReviewAnalysis, read: ReadEvidence): Promise<number[]> {
  const rejected: number[] = [];
  for (const [index, finding] of analysis.findings.entries()) {
    try {
      await validateNativeReviewEvidence(
        { ...analysis, findings: [finding] },
        (revision, path, startLine, endLine) => read([revision, path, String(startLine), String(endLine)]),
        (revision, path) => read([revision, path]),
      );
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      rejected.push(index);
    }
  }
  return rejected;
}

/** What a repair turn may not change: the findings' count and dispositions, and the verdict. */
export interface ReviewSubstance {
  /** True when every finding and the verdict were read from a result that passed the result check. */
  readonly checked: boolean;
  /** The verdict a checked result states; null for an unchecked one. */
  readonly verdict: string | null;
  /** Whether the result states a verdict other than exactly APPROVED (`null` included). */
  readonly nonApproval: boolean;
  readonly count: number;
  /**
   * Blocking findings; a repair may not lower it. For an unchecked result, a P0
   * or P1 finding counts unless it says exactly `blocking: false`.
   */
  readonly blocking: number;
  /** Whether any finding has severity P0 or P1. */
  readonly severe: boolean;
  /** Each finding's severity, blocking flag and axes, sorted: the findings as a multiset. */
  readonly dispositions: readonly string[];
}

type FindingLike = { severity?: unknown; blocking?: unknown; axes?: unknown } | null;
const isSevere = (finding: FindingLike) => finding?.severity === "P0" || finding?.severity === "P1";

export function analysisSubstance(analysis: NativeReviewAnalysis): ReviewSubstance {
  return {
    checked: true,
    verdict: analysis.verdict,
    nonApproval: analysis.verdict !== "APPROVED",
    count: analysis.findings.length,
    blocking: analysis.findings.filter((finding) => finding.blocking).length,
    severe: analysis.findings.some(isSevere),
    dispositions: analysis.findings
      .map((finding) => JSON.stringify([finding.severity, finding.blocking, [...new Set(finding.axes)].sort()]))
      .sort(),
  };
}

/**
 * What a result that fails the result check still states, read from every JSON
 * object the host check could read in it (the whole text, or each top-level
 * `{…}` span, so two objects are not a way around it): the largest finding and
 * blocking counts any of them states, whether any has a P0 or P1 finding, and
 * whether any states a verdict other than APPROVED. Undefined when none has a
 * findings list.
 */
export function rawSubstance(text: string): ReviewSubstance | undefined {
  const results = resultJsonCandidates(text)
    .map((value) => value as { findings?: unknown; verdict?: unknown } | null)
    .filter((result) => Array.isArray(result?.findings));
  if (results.length === 0) return undefined;
  const findings = results.map((result) => result!.findings as FindingLike[]);
  return {
    checked: false,
    verdict: null,
    nonApproval: results.some((result) => Object.hasOwn(result as object, "verdict") && result!.verdict !== "APPROVED"),
    count: Math.max(...findings.map((list) => list.length)),
    blocking: Math.max(
      ...findings.map(
        (list) =>
          list.filter((finding) => finding?.blocking === true || (isSevere(finding) && finding?.blocking !== false))
            .length,
      ),
    ),
    severe: findings.some((list) => list.some(isSevere)),
    dispositions: [],
  };
}

/** Whether `next`, a result that passed the result check, keeps everything `baseline` established. */
export function sameSubstance(baseline: ReviewSubstance, next: ReviewSubstance): boolean {
  if (baseline.count !== next.count || next.blocking < baseline.blocking) return false;
  if (baseline.checked)
    return (
      baseline.verdict === next.verdict &&
      baseline.dispositions.every((disposition, index) => disposition === next.dispositions[index])
    );
  // An unchecked result's own verdict is not authoritative, but one that did not
  // approve with a P0 or P1 finding may not become an approval: a verdict
  // mismatch there is cleared only by marking the finding blocking.
  return !(baseline.severe && baseline.nonApproval && !next.nonApproval);
}

const HOST = "[Parang review host]";
const RETURN = "then return the final JSON object as your final message.";
function restorationInstructions(
  dispositions: readonly ReviewCandidateDisposition[],
  matches: readonly ReviewCandidateFindingMatch[],
  blocked: readonly string[] = [],
): string {
  const entries = dispositions.map(({ candidate, axes, severity, blocking }) => {
    const priority = severity === undefined ? "" : ` severity=${severity}`;
    const entry = `${candidate} axes=${axes.join(",")}${priority} blocking=${blocking}`;
    if (blocked.includes(candidate)) return entry;
    const prior = matches.filter((match) => match.candidate === candidate);
    const [match] = prior;
    if (!match) return `${entry} ADD`;
    const index = match.findingIndex;
    if (prior.length !== 1 || matches.some((other) => other.findingIndex === index && other !== match)) return entry;
    return `${entry} REPLACE findings[${index}]`;
  });
  const ledger = entries.length ? ` Host ledger: ${entries.join("; ")}.` : "";
  return `Restore each requested candidate confirmed by countercheck using the indicated host ledger operation. Follow only the exact operation explicitly named for each requested candidate in the frozen host ledger; never infer ADD or REPLACE. If a confirmed candidate has no explicit host ledger operation, do not restore it and treat the submission as incomplete. Never restore refuted or unresolved candidates. Start from the original pre-countercheck result, not a later correction. ADD appends one finding without changing any existing finding or witness. REPLACE changes only the indicated zero-based finding in that original result. For same-site REPLACE, change only axes, severity and blocking; preserve every other field exactly as submitted in the frozen result. Never guess an index. For ADD and different-site REPLACE only, use the confirmed candidate's exact original title, explanation, action and evidence site (revision, path, line range and quote). Use only the host ledger's exact axes, severity and blocking for each candidate; do not add axes from other reports or infer missing severity.${ledger} Keep distinct candidates separate even for the same defect at different sites. Keep all other findings from the pre-countercheck result unchanged, including their witnesses. Recompute the verdict from the resulting blocking findings.`;
}

function restorationMismatchFeedback(mismatches: readonly ReviewRestorationMismatch[]): string {
  if (mismatches.length === 0) return "";
  const reasons = new Set(mismatches.map(({ reason }) => reason));
  const entries = mismatches.map(({ candidate, reason }) => `${candidate}=${reason}`).join("; ");
  const guidance: string[] = [];
  if (reasons.has("site"))
    guidance.push(
      "site: the finding should match the original independent review target's revision, path, line range and quote.",
    );
  if (reasons.has("axes")) guidance.push("axes: compare the axes against the frozen host ledger.");
  if (reasons.has("disposition"))
    guidance.push("disposition: compare the severity and blocking against the frozen host ledger.");
  if (reasons.has("blocked"))
    guidance.push("blocked: the frozen host ledger offers no restoration operation, so the restoration is incomplete.");
  if (reasons.has("ambiguous"))
    guidance.push("ambiguous: the candidate has no unique finding match; do not guess a restoration destination.");
  if (reasons.has("unmatched"))
    guidance.push(
      "unmatched: the finding should preserve the original claim and its original citation (revision, path, line range and quote).",
    );
  return ` Restoration mismatch: ${entries}. These reasons are clues only: within the originally permitted host ledger operation, match every frozen ledger value and keep every unrelated existing finding intact. ${guidance.join(" ")}`;
}

/** One finding that failed PR attribution classification in the current result. */
export interface AttributionSteeringTarget {
  readonly index: number;
  readonly kind: "pre_existing" | "attribution_unproven";
  readonly reason: string;
}

export const steeringMessages = {
  critic_launch: (): string =>
    `${HOST} No critic was scheduled. Launch the six initial critics in ONE task call: agent critic, task ids exactly ${REVIEW_AXES.slice(0, -1).join(", ")} and ${REVIEW_AXES.at(-1)}, explicit inheritContext none on every task, and the SDK-required spawnPlan. Await them, ${RETURN}`,
  critic_replacement: (axes: readonly ReviewAxis[]): string =>
    `${HOST} ${axes.length === 1 ? "Axis" : "Axes"} ${axes.join(", ")} still ${axes.length === 1 ? "needs" : "need"} a completed critic: the critic failed, was cancelled by the host for running too long, or finished without submitting through yield. Relaunch ${axes.length === 1 ? "it" : "each"} in one task call: agent critic, task id exactly the axis id, explicit inheritContext none, and that axis's original review context only, never other critics' conclusions; ask for a compact yield. Await ${axes.length === 1 ? "it" : "them"}, ${RETURN}`,
  critic_await: (settled: boolean): string =>
    settled
      ? `${HOST} Critic work finished after your last message. Collect any critic results you have not read and reconcile them, ${RETURN}`
      : `${HOST} Critic work is still running. Use subagent await until every critic has finished, ${RETURN}`,
  final_message: (): string =>
    `${HOST} Your last message is not a final result. Return exactly one JSON object per the schema as your final message, with no tool calls and no other text.`,
  /** `severe`: the failing result has a P0 or P1 finding, so a verdict mismatch must not become an approval. */
  result_check: (error: ReviewResultError, severe: boolean): string =>
    `${HOST} Your result failed the host result check \`${error.code}\`${error.path === undefined ? "" : ` at \`${error.path}\``} (${error.message}).${
      error.code !== "verdict_mismatch"
        ? ""
        : severe
          ? " A verdict other than APPROVED needs a blocking finding, and a P0 or P1 defect is blocking: mark it blocking and keep the verdict."
          : " A verdict other than APPROVED needs a blocking finding: mark the defect it stands for blocking, or state APPROVED."
    } Return the full corrected JSON object as your final message; change only what that rule requires.`,
  evidence: (analysis: NativeReviewAnalysis, indices: readonly number[]): string =>
    `${HOST} ${indices
      .map((index) => {
        const evidence = analysis.findings[index]!.evidence;
        return `findings[${index}] quotes text not present in ${evidence.path} at ${evidence.revision}.`;
      })
      .join(
        " ",
      )} Re-read the file at that admitted revision and quote it exactly, or correct the path or revision. Change only the listed findings' evidence and corresponding attribution witnesses. Keep every claim, disposition and other finding intact; do not withdraw findings. Return the full JSON object as your final message.`,
  adjudication: (
    candidates: readonly string[],
    dispositions: readonly ReviewCandidateDisposition[] = [],
    matches: readonly ReviewCandidateFindingMatch[] = [],
    blocked: readonly string[] = [],
  ): string =>
    `${HOST} Consequential critic candidate(s) ${candidates.join(
      ", ",
    )} were dismissed or downgraded without a completed independent countercheck. In ONE task call, launch a fresh independent critic countercheck for each listed candidate key only: agent critic, a distinct task id for each, explicit inheritContext none, and an assignment whose first line is exactly \`countercheck\` followed by that candidate key. Do not resume or steer an earlier critic. Await them. Only a refuted countercheck permits dismissal or downgrade; unresolved permits neither dismissal nor restoration. ${restorationInstructions(dispositions, matches, blocked)} Return the full JSON object as your final message.`,
  attribution: (targets: readonly AttributionSteeringTarget[]): string =>
    `${HOST} PR attribution validation classified ${targets
      .map((target) => `findings[${target.index}] as ${target.kind} (${target.reason})`)
      .join(
        ", ",
      )}. Only a finding that the admitted merge-base→head change introduces, newly makes reachable, or materially worsens may publish. This is the only attribution correction for each listed finding: either supply a stronger causal witness for that same finding (an exact admitted failure-site citation and changed anchors at head or mergeBase with concise trigger, before, after and causalPath) or withdraw that finding. Change only the evidence/attribution witness of the listed findings or remove them; do not add findings and do not change any other finding or its witness. If withdrawing a finding changes a derived verdict or axis text, update only what that withdrawal requires, then return the full corrected JSON object as your final message.`,
  restoration: (
    confirmed: readonly ReviewCandidateDisposition[],
    matches: readonly ReviewCandidateFindingMatch[],
    blocked: readonly string[] = [],
    mismatches: readonly ReviewRestorationMismatch[] = [],
  ): string =>
    `${HOST} Your corrected result changed the findings or verdict beyond the permitted restoration. ${restorationInstructions(confirmed, matches, blocked)}${restorationMismatchFeedback(mismatches)} Return the full JSON object as your final message.`,
  substance: (baseline: ReviewSubstance): string =>
    `${HOST} Your corrected result changed the findings or verdict of your earlier result (${baseline.count} findings, ${baseline.blocking} blocking${baseline.checked && baseline.verdict ? `, verdict ${baseline.verdict}` : ""}). Restore every earlier finding with its severity, blocking and axes${baseline.checked ? " and the earlier verdict, preserving each original claim and every witness not targeted for repair" : ""}, keep only the requested corrections, and return the full JSON object as your final message.`,
};
