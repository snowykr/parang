import type { JsonValue } from "../contracts/canonical.js";
import { canonicalizeJson } from "../contracts/canonical.js";
import type { Verdict } from "../github-user/types.js";
import { type NativeReviewAnalysis, parseNativeReviewAnalysis, ReviewResultError } from "./analysis.js";
import {
  type AttributionBudgetOptions,
  type AttributionContext,
  type AttributionDecision,
  type AttributionDecisionKind,
  type AttributionIndependentAttestation,
  type AttributionIndependentEvidence,
  type AttributionWitness,
  attributionWitnessDigest,
  validateAttributions,
} from "./attribution.js";
import { REVIEW_AXES, type ReviewAxis } from "./axes.js";

/** Host-owned PR attribution metadata; cwd and the cancellation signal are built by the process. */
export interface ReviewAttributionMetadata {
  readonly repositoryId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
}

export type AttributionMetadataErrorCode = "missing" | "invalid";

/** A malformed or incomplete host metadata argument; never carries raw argument text. */
export class AttributionMetadataError extends Error {
  override readonly name = "AttributionMetadataError";
  readonly code: AttributionMetadataErrorCode;

  constructor(code: AttributionMetadataErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type AttributionGateErrorCode =
  | "invalid_decisions"
  | "invalid_correction_indices"
  | "confirmation_analysis_changed"
  | "regenerated_result_invalid"
  | "required_evidence_unverified"
  | "unproven_consequential_approval";

/** A fail-closed attribution gate condition that is not a per-candidate classification. */
export class AttributionGateError extends Error {
  override readonly name = "AttributionGateError";
  readonly code: AttributionGateErrorCode;

  constructor(code: AttributionGateErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const MAX_METADATA_ARGUMENT_BYTES = 4_096;
const MAX_REPOSITORY_ID_LENGTH = 512;
const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const METADATA_KEYS = ["repositoryId", "headSha", "baseSha", "mergeBaseSha"] as const;
const DECISION_KINDS: readonly AttributionDecisionKind[] = [
  "introduced_or_worsened",
  "pre_existing",
  "attribution_unproven",
];

/** Validate the four host metadata fields; rejects extra fields such as cwd or signal. */
export function validateReviewAttributionMetadata(value: unknown): ReviewAttributionMetadata {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new AttributionMetadataError("invalid", "Review attribution metadata must be an object");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== METADATA_KEYS.length ||
    METADATA_KEYS.some((key) => !Object.hasOwn(record, key)) ||
    keys.some((key) => !(METADATA_KEYS as readonly string[]).includes(key))
  )
    throw new AttributionMetadataError("invalid", "Review attribution metadata has missing or unknown fields");
  const { repositoryId, headSha, baseSha, mergeBaseSha } = record;
  if (
    typeof repositoryId !== "string" ||
    repositoryId.trim().length === 0 ||
    repositoryId.length > MAX_REPOSITORY_ID_LENGTH ||
    /[\u0000-\u001F\u007F]/.test(repositoryId)
  )
    throw new AttributionMetadataError("invalid", "Review attribution metadata repository identity is invalid");
  if (
    typeof headSha !== "string" ||
    !SHA_PATTERN.test(headSha) ||
    typeof baseSha !== "string" ||
    !SHA_PATTERN.test(baseSha) ||
    typeof mergeBaseSha !== "string" ||
    !SHA_PATTERN.test(mergeBaseSha)
  )
    throw new AttributionMetadataError("invalid", "Review attribution metadata commit identity is invalid");
  if (headSha.length !== baseSha.length || headSha.length !== mergeBaseSha.length)
    throw new AttributionMetadataError("invalid", "Review attribution metadata mixes Git object formats");
  return { repositoryId, headSha, baseSha, mergeBaseSha };
}

/** Parse the CLI metadata argument, bounded before JSON decoding. */
export function parseReviewAttributionMetadataArgument(raw: string | undefined): ReviewAttributionMetadata {
  if (raw === undefined || raw.trim().length === 0)
    throw new AttributionMetadataError("missing", "Review attribution metadata argument is missing");
  if (Buffer.byteLength(raw, "utf8") > MAX_METADATA_ARGUMENT_BYTES)
    throw new AttributionMetadataError("invalid", "Review attribution metadata argument is too large");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new AttributionMetadataError("invalid", "Review attribution metadata is not valid JSON");
  }
  return validateReviewAttributionMetadata(value);
}

export function attributionWitnesses(analysis: NativeReviewAnalysis): AttributionWitness[] {
  return analysis.findings.map((finding) => ({
    evidence: finding.evidence,
    attribution: finding.attribution,
  }));
}

/** Stable identity of a candidate independent of its mutable attribution witness. */
export function attributionCandidateKey(finding: NativeReviewAnalysis["findings"][number]): string {
  return JSON.stringify([
    finding.severity,
    finding.title,
    finding.explanation,
    finding.action,
    finding.blocking,
    [...finding.axes].sort(),
  ]);
}

export interface AttributionCandidateFailure {
  readonly index: number;
  readonly key: string;
  readonly kind: Exclude<AttributionDecisionKind, "introduced_or_worsened">;
  readonly reason: string;
}

function validateDecisions(
  analysis: NativeReviewAnalysis,
  decisions: readonly AttributionDecision[],
): readonly AttributionDecision[] {
  if (!Array.isArray(decisions) || decisions.length !== analysis.findings.length)
    throw new AttributionGateError(
      "invalid_decisions",
      "Attribution validation did not return one decision per finding",
    );
  for (const raw of decisions as readonly unknown[]) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw))
      throw new AttributionGateError("invalid_decisions", "Attribution validation returned an invalid decision");
    const decision = raw as Record<string, unknown>;
    if (
      typeof decision.kind !== "string" ||
      !DECISION_KINDS.includes(decision.kind as AttributionDecisionKind) ||
      typeof decision.reason !== "string" ||
      decision.reason.trim().length === 0
    )
      throw new AttributionGateError("invalid_decisions", "Attribution validation returned an invalid decision");
  }
  return decisions;
}

export function attributionFailures(
  analysis: NativeReviewAnalysis,
  decisions: readonly AttributionDecision[],
): readonly AttributionCandidateFailure[] {
  validateDecisions(analysis, decisions);
  const failures: AttributionCandidateFailure[] = [];
  for (const [index, decision] of decisions.entries()) {
    if (decision.kind === "introduced_or_worsened") continue;
    failures.push({
      index,
      key: attributionCandidateKey(analysis.findings[index]!),
      kind: decision.kind,
      reason: decision.reason,
    });
  }
  return failures;
}

/** Candidates that still have their one bounded attribution correction available. */
export function eligibleAttributionSteering(
  failures: readonly AttributionCandidateFailure[],
  steeredKeys: ReadonlySet<string>,
): readonly AttributionCandidateFailure[] {
  return failures.filter((failure) => !steeredKeys.has(failure.key));
}

export type IndependentCounterEvidenceVerifier = (analysis: NativeReviewAnalysis) => void;

/** One completed fresh-critic check for an exact witness digest. */
export interface AttributionConfirmationCheck {
  readonly outcome: "confirmed" | "refuted";
  readonly evidence: readonly AttributionIndependentEvidence[];
}

export interface AttributionConfirmationTarget {
  readonly index: number;
  readonly key: string;
  readonly digest: string;
}

/**
 * Only mechanical classifications that still need independent semantic
 * confirmation are requested through fresh critic checks; every other failure
 * keeps the existing bounded witness correction contract.
 */
export function independentConfirmationTargets(
  analysis: NativeReviewAnalysis,
  failures: readonly AttributionCandidateFailure[],
): readonly AttributionConfirmationTarget[] {
  const witnesses = attributionWitnesses(analysis);
  const targets: AttributionConfirmationTarget[] = [];
  for (const failure of failures) {
    if (failure.reason !== "independent_confirmation_required") continue;
    const witness = witnesses[failure.index];
    if (witness === undefined) continue;
    targets.push({
      index: failure.index,
      key: failure.key,
      digest: attributionWitnessDigest(witness),
    });
  }
  return targets;
}

/**
 * Record the single candidate key registered for each witness digest. A digest
 * registered for more than one candidate key is ambiguous and maps to null so
 * every lookup fails closed instead of borrowing another candidate's result.
 */
export function attributionConfirmationKeys(
  targets: readonly AttributionConfirmationTarget[],
  keys: Map<string, string | null> = new Map(),
): Map<string, string | null> {
  for (const target of targets) {
    const existing = keys.get(target.digest);
    if (existing === undefined) keys.set(target.digest, target.key);
    else if (existing !== target.key) keys.set(target.digest, null);
  }
  return keys;
}

/**
 * Bind the host's completed digest lookups to one admitted context. A check is
 * reused only when its digest was registered for the current candidate key;
 * the context and digest are host-owned, and validateAttributions re-verifies
 * every binding and citation.
 */
export function attributionConfirmations(
  context: AttributionContext,
  analysis: NativeReviewAnalysis,
  registeredKeys: ReadonlyMap<string, string | null>,
  lookup: (digest: string) => AttributionConfirmationCheck | undefined,
): readonly (AttributionIndependentAttestation | undefined)[] {
  const witnesses = attributionWitnesses(analysis);
  return analysis.findings.map((finding, index) => {
    const witnessDigest = attributionWitnessDigest(witnesses[index]!);
    const registeredKey = registeredKeys.get(witnessDigest);
    if (registeredKey === undefined || registeredKey === null) return undefined;
    if (registeredKey !== attributionCandidateKey(finding)) return undefined;
    const check = lookup(witnessDigest);
    if (check === undefined) return undefined;
    return {
      witnessDigest,
      repositoryId: context.repositoryId,
      headSha: context.headSha,
      baseSha: context.baseSha,
      mergeBaseSha: context.mergeBaseSha,
      outcome: check.outcome,
      evidence: check.evidence,
    };
  });
}

/** Whether a decision relied on a verified confirmed independent attestation. */
export function independentConfirmationDecision(decision: AttributionDecision): boolean {
  return (
    decision.kind === "introduced_or_worsened" &&
    (decision.reason === "independent_causal_witness_confirmed" ||
      decision.reason === "independent_rename_independence_confirmed")
  );
}

/** Host-confirmation citations aligned with decisions, for surviving confirmed findings only. */
export function confirmedHostConfirmations(
  decisions: readonly AttributionDecision[],
  confirmations: readonly (AttributionIndependentAttestation | undefined)[] | undefined,
): readonly (readonly AttributionIndependentEvidence[] | undefined)[] {
  if (confirmations === undefined) return decisions.map(() => undefined);
  return decisions.map((decision, index) => {
    if (!independentConfirmationDecision(decision)) return undefined;
    const attestation = confirmations[index];
    if (attestation === undefined || attestation.outcome !== "confirmed")
      throw new AttributionGateError(
        "invalid_decisions",
        "Confirmed independent attribution decision has no confirmed attestation",
      );
    return attestation.evidence;
  });
}

/** Exact semantic equality of two checked model analyses, including every witness. */
export function sameAttributionAnalysis(left: NativeReviewAnalysis, right: NativeReviewAnalysis): boolean {
  return canonicalizeJson(left as unknown as JsonValue) === canonicalizeJson(right as unknown as JsonValue);
}

export interface AttributionGateOptions {
  readonly budget?: AttributionBudgetOptions;
  /** Host-built independent attestations aligned with the checked findings. */
  readonly confirmations?: readonly (AttributionIndependentAttestation | undefined)[];
  /**
   * Independent counter-evidence verification owned by the critic evidence
   * layer; called on each checked candidate result before attribution filtering.
   * The SDK progress/lifecycle channel does not expose the parent toolCallId, so
   * the current adjudication owner binds completed independent child work
   * through its host ledger rather than direct call ids; this hook keeps that
   * integration explicit and testable.
   */
  readonly assertIndependentCounterEvidence?: IndependentCounterEvidenceVerifier;
}

export interface AttributionClassification {
  readonly decisions: readonly AttributionDecision[];
  readonly failures: readonly AttributionCandidateFailure[];
}

/**
 * Validate every checked candidate against one immutable change inventory.
 * Whole-snapshot failures, cancellation and invalid decisions propagate and
 * can never be converted into an approval.
 */
export async function classifyAttributionCandidates(
  analysis: NativeReviewAnalysis,
  context: AttributionContext,
  options: AttributionGateOptions = {},
): Promise<AttributionClassification> {
  options.assertIndependentCounterEvidence?.(analysis);
  const decisions = await validateAttributions(context, attributionWitnesses(analysis), {
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    ...(options.confirmations === undefined ? {} : { confirmations: options.confirmations }),
  });
  return { decisions, failures: attributionFailures(analysis, decisions) };
}

export type AttributionCorrectionFailure =
  | "new_or_changed_candidate"
  | "unrelated_finding_changed"
  | "unrelated_finding_withdrawn";

export type AttributionCorrectionMatch =
  | { readonly ok: true; readonly withdrawnIndices: readonly number[] }
  | { readonly ok: false; readonly reason: AttributionCorrectionFailure };

function appendIndex(map: Map<string, number[]>, key: string, index: number): void {
  const indexes = map.get(key);
  if (indexes === undefined) map.set(key, [index]);
  else indexes.push(index);
}

function countCandidateWitnesses(findings: NativeReviewAnalysis["findings"]): Map<string, Map<string, number>> {
  const counts = new Map<string, Map<string, number>>();
  for (const finding of findings) {
    const candidate = attributionCandidateKey(finding);
    const witness = attributionWitnessDigest({
      evidence: finding.evidence,
      attribution: finding.attribution,
    });
    const byWitness = counts.get(candidate);
    if (byWitness === undefined) counts.set(candidate, new Map([[witness, 1]]));
    else byWitness.set(witness, (byWitness.get(witness) ?? 0) + 1);
  }
  return counts;
}

/**
 * Match a bounded attribution correction one-to-one against the previous
 * candidates and report which original indices were withdrawn. Exact copies
 * consume non-eligible findings first and eligible findings second; remaining
 * candidate keys may change a witness only through a unique pair, else the
 * correction fails closed. Report site changes separately from withdrawals
 * only after the entire correction has matched.
 */
export function matchAttributionCorrection(
  previous: NativeReviewAnalysis,
  next: NativeReviewAnalysis,
  failedIndices: readonly number[],
  onMatch?: (previousIndex: number, nextIndex: number, siteChanged: boolean) => void,
): AttributionCorrectionMatch {
  if (previous.headSha !== next.headSha || previous.baseSha !== next.baseSha)
    return { ok: false, reason: "unrelated_finding_changed" };
  const eligible = new Set<number>();
  for (const index of failedIndices) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= previous.findings.length)
      throw new AttributionGateError(
        "invalid_correction_indices",
        "Attribution correction referenced an invalid finding index",
      );
    eligible.add(index);
  }
  const previousKeys = previous.findings.map(attributionCandidateKey);
  const previousExact = previous.findings.map((finding) => canonicalizeJson(finding as unknown as JsonValue));
  const exactNonEligible = new Map<string, number[]>();
  const exactEligible = new Map<string, number[]>();
  const nonEligibleIdentities = new Set<string>();
  for (const [index, exact] of previousExact.entries()) {
    if (eligible.has(index)) appendIndex(exactEligible, exact, index);
    else {
      appendIndex(exactNonEligible, exact, index);
      nonEligibleIdentities.add(previousKeys[index]!);
    }
  }
  const nextExact = next.findings.map((finding) => canonicalizeJson(finding as unknown as JsonValue));
  const matchedNext = new Array<boolean>(next.findings.length).fill(false);
  const matchedPrevious = new Map<number, number>();
  const consumeExact = (pool: Map<string, number[]>): void => {
    for (const [index, exact] of nextExact.entries()) {
      if (matchedNext[index]) continue;
      const indexes = pool.get(exact);
      const previousIndex = indexes?.shift();
      if (previousIndex === undefined) continue;
      matchedNext[index] = true;
      matchedPrevious.set(previousIndex, index);
    }
  };
  consumeExact(exactNonEligible);
  consumeExact(exactEligible);
  const previousBindings = countCandidateWitnesses(previous.findings);
  const nextBindings = countCandidateWitnesses(next.findings);
  const nextGroups = new Map<string, number[]>();
  for (const [index, finding] of next.findings.entries()) {
    if (matchedNext[index]) continue;
    const key = attributionCandidateKey(finding);
    const witness = attributionWitnessDigest({
      evidence: finding.evidence,
      attribution: finding.attribution,
    });
    const previousCount = previousBindings.get(key)?.get(witness) ?? 0;
    const nextCount = nextBindings.get(key)?.get(witness) ?? 0;
    // An unmatched copy of a previous candidate/witness binding, even with
    // axes reordered, must not raise that binding's multiplicity; fail closed.
    if (previousCount > 0 && nextCount > previousCount) return { ok: false, reason: "new_or_changed_candidate" };
    appendIndex(nextGroups, key, index);
  }
  const previousGroups = new Map<string, number[]>();
  for (const [index, key] of previousKeys.entries()) {
    if (!matchedPrevious.has(index)) appendIndex(previousGroups, key, index);
  }
  const changedSites = new Set<number>();
  for (const [key, remainingNext] of nextGroups) {
    const remainingPrevious = previousGroups.get(key) ?? [];
    if (remainingPrevious.length === 0)
      return {
        ok: false,
        reason: nonEligibleIdentities.has(key) ? "unrelated_finding_changed" : "new_or_changed_candidate",
      };
    if (remainingPrevious.length > 1 || remainingNext.length > 1)
      return {
        ok: false,
        reason: remainingPrevious.some((index) => !eligible.has(index))
          ? "unrelated_finding_changed"
          : "new_or_changed_candidate",
      };
    const previousIndex = remainingPrevious[0]!;
    if (!eligible.has(previousIndex)) return { ok: false, reason: "unrelated_finding_changed" };
    // Only the evidence identifies the original site. Anchors and causal
    // explanations may be repaired without abandoning that citation.
    if (!sameEvidenceSite(previous.findings[previousIndex]!.evidence, next.findings[remainingNext[0]!]!.evidence))
      changedSites.add(previousIndex);
    matchedPrevious.set(previousIndex, remainingNext[0]!);
  }
  const withdrawnIndices: number[] = [];
  for (let index = 0; index < previous.findings.length; index += 1) {
    if (matchedPrevious.has(index)) continue;
    if (!eligible.has(index)) return { ok: false, reason: "unrelated_finding_withdrawn" };
    withdrawnIndices.push(index);
  }
  for (const [before, after] of matchedPrevious) onMatch?.(before, after, changedSites.has(before));
  return { ok: true, withdrawnIndices };
}

const CONSEQUENTIAL_SEVERITIES: ReadonlySet<string> = new Set(["P0", "P1"]);

function consequentialFinding(finding: NativeReviewAnalysis["findings"][number]): boolean {
  return finding.blocking || CONSEQUENTIAL_SEVERITIES.has(finding.severity);
}

function sameEvidenceSite(
  left: NativeReviewAnalysis["findings"][number]["evidence"],
  right: NativeReviewAnalysis["findings"][number]["evidence"],
): boolean {
  return (
    left.revision === right.revision &&
    left.path.replace(/^(?:\.\/)+/, "") === right.path.replace(/^(?:\.\/)+/, "") &&
    left.startLine === right.startLine &&
    left.endLine === right.endLine &&
    left.quote === right.quote
  );
}

function restorationContent(finding: NativeReviewAnalysis["findings"][number]): string {
  const { severity: _severity, blocking: _blocking, axes: _axes, ...content } = finding;
  return canonicalizeJson(content as unknown as JsonValue);
}

export interface AdjudicationCandidateMatch {
  readonly candidate: string;
  readonly findingIndex: number;
}

/**
 * A confirmed countercheck may restore only the candidates the host requested,
 * and only that restoration may change the earlier result. Every other finding
 * must stay intact, with no unrelated replacement, addition or withdrawal.
 */
export function checkAdjudicationRestoration(
  previous: NativeReviewAnalysis,
  next: NativeReviewAnalysis,
  requested: readonly string[],
  confirmedRestorations: readonly AdjudicationCandidateMatch[],
  previousMatches: readonly AdjudicationCandidateMatch[],
  onMatch?: (previousIndex: number, nextIndex: number) => void,
): boolean {
  if (previous.headSha !== next.headSha || previous.baseSha !== next.baseSha) return false;
  const requestedKeys = new Set(requested);
  if (requestedKeys.size === 0) return false;
  const restoredCandidates = new Set<string>();
  const nextRemoved = new Set<number>();
  for (const restoration of confirmedRestorations) {
    // Unrequested confirmed candidates stay in the remainder, so restoring one
    // changes it and fails the exact comparison below.
    if (!requestedKeys.has(restoration.candidate)) continue;
    if (restoredCandidates.has(restoration.candidate)) return false;
    if (
      !Number.isSafeInteger(restoration.findingIndex) ||
      restoration.findingIndex < 0 ||
      restoration.findingIndex >= next.findings.length ||
      nextRemoved.has(restoration.findingIndex)
    )
      return false;
    restoredCandidates.add(restoration.candidate);
    nextRemoved.add(restoration.findingIndex);
  }
  // Without a restoration, compare the entire finding multiset below and keep the verdict.
  if (restoredCandidates.size === 0 && previous.verdict !== next.verdict) return false;
  const previousByCandidate = new Map<string, number[]>();
  for (const match of previousMatches) {
    if (!restoredCandidates.has(match.candidate)) continue;
    if (
      !Number.isSafeInteger(match.findingIndex) ||
      match.findingIndex < 0 ||
      match.findingIndex >= previous.findings.length
    )
      return false;
    const indexes = previousByCandidate.get(match.candidate);
    if (indexes) indexes.push(match.findingIndex);
    else previousByCandidate.set(match.candidate, [match.findingIndex]);
  }
  const previousRemoved = new Map<number, number>();
  for (const candidate of restoredCandidates) {
    const indexes = previousByCandidate.get(candidate) ?? [];
    // Absent is a dismissed candidate; one is a downgraded candidate. Ambiguous
    // duplicates fail closed instead of selecting one arbitrarily.
    if (indexes.length > 1) return false;
    if (indexes.length === 1) {
      if (previousRemoved.has(indexes[0]!)) return false;
      const restored = confirmedRestorations.find((match) => match.candidate === candidate)!;
      const before = previous.findings[indexes[0]!]!;
      const after = next.findings[restored.findingIndex]!;
      // A same-site replacement restores only disposition and axes; a site
      // transfer may replace the citation and witness with the canonical finding.
      if (sameEvidenceSite(before.evidence, after.evidence) && restorationContent(before) !== restorationContent(after))
        return false;
      previousRemoved.set(indexes[0]!, restored.findingIndex);
    }
  }
  const canonical = (finding: NativeReviewAnalysis["findings"][number]) =>
    canonicalizeJson(finding as unknown as JsonValue);
  const remaining = new Map<string, number[]>();
  for (const [index, finding] of next.findings.entries()) {
    if (!nextRemoved.has(index)) appendIndex(remaining, canonical(finding), index);
  }
  if (previous.findings.length - previousRemoved.size !== next.findings.length - nextRemoved.size) return false;
  const matches = new Map(previousRemoved);
  for (const [index, finding] of previous.findings.entries()) {
    if (previousRemoved.has(index)) continue;
    const matched = remaining.get(canonical(finding))?.shift();
    if (matched === undefined) return false;
    matches.set(index, matched);
  }
  for (const [before, after] of matches) onMatch?.(before, after);
  return true;
}

function boundedText(value: string, maximum: number): string {
  if (value.length <= maximum) return value;
  let end = maximum - 1;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end).trimEnd()}…`;
}

function regeneratedText(
  analysis: NativeReviewAnalysis,
  retained: NativeReviewAnalysis["findings"],
  removed: number,
): NativeReviewAnalysis {
  const blockingCount = retained.filter((finding) => finding.blocking).length;
  const verdict: Verdict = blockingCount > 0 ? "CHANGES_REQUESTED" : "APPROVED";
  const titles = retained.map((finding) => finding.title).join("; ");
  const summary = boundedText(
    retained.length === 0
      ? removed > 0
        ? `PR attribution verification removed all ${removed} candidate finding(s) as pre-existing or unproven; no finding introduced or worsened by the pull request remains.`
        : "PR attribution verification retained no candidate findings; no finding introduced or worsened by the pull request remains."
      : removed > 0
        ? `PR attribution verification retained ${retained.length} of ${analysis.findings.length} candidate finding(s), ${blockingCount} blocking, and removed ${removed} as pre-existing or unproven. Surviving findings: ${titles}`
        : `PR attribution verification retained ${retained.length} candidate finding(s), ${blockingCount} blocking. Surviving findings: ${titles}`,
    1_024,
  );
  const axes = Object.fromEntries(
    REVIEW_AXES.map((axis) => {
      const axisFindings = retained.filter((finding) => finding.axes.includes(axis));
      const axisBlocking = axisFindings.filter((finding) => finding.blocking).length;
      const axisTitles = axisFindings.map((finding) => finding.title).join("; ");
      return [
        axis,
        {
          verdict: axisBlocking > 0 ? "CHANGES_REQUESTED" : "APPROVED",
          coverage: boundedText(
            `PR attribution verification retained ${axisFindings.length} finding(s) on this axis (${axisBlocking} blocking)${
              axisTitles.length > 0 ? `: ${axisTitles}` : "."
            }`,
            1_000,
          ),
        },
      ] as const;
    }),
  ) as Record<ReviewAxis, { readonly verdict: Verdict; readonly coverage: string }>;
  return {
    schemaVersion: 2,
    headSha: analysis.headSha,
    baseSha: analysis.baseSha,
    verdict,
    summary,
    findings: retained,
    verification: [
      removed > 0
        ? `PR attribution verification classified ${analysis.findings.length} candidate finding(s) against the pinned change inventory; ${retained.length} survived and ${removed} were removed.`
        : `PR attribution verification retained ${retained.length} finding(s) against the pinned change inventory after bounded correction.`,
      `Overall and axis verdicts were rederived from the ${retained.length} surviving finding(s).`,
    ].map((entry) => boundedText(entry, 512)),
    limitations:
      removed > 0
        ? [
            boundedText(
              `PR attribution verification excluded ${removed} candidate finding(s) classified as pre-existing or attribution_unproven; excluded finding details are not republished.`,
              512,
            ),
          ]
        : [],
    axes,
  };
}

export interface AttributionFinalizationOptions {
  /** Required when filtering changes the result to APPROVED; failing or missing blocks approval. */
  readonly assertRequiredEvidence?: () => void;
  /** Verified confirmed pinned citations for surviving findings, aligned with source findings. */
  readonly hostConfirmations?: readonly (readonly AttributionIndependentEvidence[] | undefined)[];
}

export interface AttributionFinalization {
  readonly analysis: NativeReviewAnalysis;
  /** Serialized filtered result, or null when every finding survived unchanged. */
  readonly text: string | null;
  readonly removed: number;
  readonly decisions: readonly AttributionDecision[];
  readonly failures: readonly AttributionCandidateFailure[];
}

function validateRegeneratedAnalysis(
  source: NativeReviewAnalysis,
  regenerated: NativeReviewAnalysis,
  options: AttributionFinalizationOptions,
): NativeReviewAnalysis {
  let normalized: NativeReviewAnalysis;
  try {
    // The regenerated result is host-built and may carry verified hostConfirmation
    // citations; parseNativeReviewAnalysis is the handoff contract and rechecks
    // both the schema and the 64 KiB byte budget.
    normalized = parseNativeReviewAnalysis(JSON.stringify(regenerated), source.headSha, source.baseSha);
  } catch (error) {
    if (error instanceof ReviewResultError)
      throw new AttributionGateError(
        "regenerated_result_invalid",
        "Filtered review analysis failed the host result check",
      );
    throw error;
  }
  if (normalized.verdict === "APPROVED") {
    if (options.assertRequiredEvidence === undefined)
      throw new AttributionGateError(
        "required_evidence_unverified",
        "Filtered review cannot be approved without required review evidence verification",
      );
    options.assertRequiredEvidence();
  }
  return normalized;
}

/**
 * Filter pre-existing and unproven candidates and rederive the verdict, every
 * axis verdict, and all summary/narrative fields from surviving findings only.
 */
export function finalizeAttributionAnalysis(
  analysis: NativeReviewAnalysis,
  decisions: readonly AttributionDecision[],
  options: AttributionFinalizationOptions = {},
): AttributionFinalization {
  const failures = attributionFailures(analysis, decisions);
  const hostConfirmations = options.hostConfirmations;
  const hasHostConfirmation = hostConfirmations?.some((entry) => entry !== undefined) ?? false;
  const withHostConfirmation = (index: number, finding: NativeReviewAnalysis["findings"][number]) => {
    const evidence = hostConfirmations?.[index];
    if (evidence !== undefined) return { ...finding, hostConfirmation: evidence };
    if (independentConfirmationDecision(decisions[index]!))
      throw new AttributionGateError(
        "invalid_decisions",
        "Confirmed independent attribution survivor is missing host confirmation",
      );
    return finding;
  };
  if (failures.length === 0) {
    if (!hasHostConfirmation) {
      if (decisions.some(independentConfirmationDecision))
        throw new AttributionGateError(
          "invalid_decisions",
          "Confirmed independent attribution survivor is missing host confirmation",
        );
      return { analysis, text: null, removed: 0, decisions, failures };
    }
    // No finding was filtered: add only the verified host confirmation field
    // to the corresponding survivors and revalidate the terminal contract.
    const confirmed = {
      ...analysis,
      findings: analysis.findings.map((finding, index) => withHostConfirmation(index, finding)),
    };
    const normalized = validateRegeneratedAnalysis(analysis, confirmed, options);
    return { analysis: normalized, text: JSON.stringify(normalized), removed: 0, decisions, failures };
  }
  const retainedIndices = analysis.findings.flatMap((_, index) =>
    decisions[index]!.kind === "introduced_or_worsened" ? [index] : [],
  );
  const retained = retainedIndices.map((index) => withHostConfirmation(index, analysis.findings[index]!));
  const normalized = validateRegeneratedAnalysis(
    analysis,
    regeneratedText(analysis, retained, failures.length),
    options,
  );
  // An unproven consequential candidate is not a proven pre-existing defect:
  // filtering it must never turn the review into an approval.
  if (
    normalized.verdict === "APPROVED" &&
    failures.some(
      (failure) => failure.kind === "attribution_unproven" && consequentialFinding(analysis.findings[failure.index]!),
    )
  )
    throw new AttributionGateError(
      "unproven_consequential_approval",
      "Unproven consequential finding cannot be filtered into an approval",
    );
  return {
    analysis: normalized,
    text: JSON.stringify(normalized),
    removed: failures.length,
    decisions,
    failures,
  };
}

/**
 * Rebuild the verdict and every narrative field after a bounded correction
 * withdrew a candidate, so withdrawn prose cannot leak through handoff.
 */
export function rebuildAttributionNarratives(
  analysis: NativeReviewAnalysis,
  options: AttributionFinalizationOptions = {},
): NativeReviewAnalysis {
  const findings = analysis.findings.map((finding, index) => {
    const evidence = options.hostConfirmations?.[index];
    return evidence === undefined ? finding : { ...finding, hostConfirmation: evidence };
  });
  return validateRegeneratedAnalysis(analysis, regeneratedText(analysis, findings, 0), options);
}
