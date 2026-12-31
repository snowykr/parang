import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import {
  type NativeReviewAnalysis,
  parseNativeReviewAnalysis,
  parseResultJson,
  validateNativeReviewEvidence,
} from "../review/analysis.js";
import type { AttributionIndependentEvidence } from "../review/attribution.js";
import { rebuildAttributionNarratives } from "../review/attribution-gate.js";
import type { ReviewEquivalenceCounter } from "./gjc-review-diagnostics.js";
import {
  buildEquivalenceGroups,
  type EquivalenceCitationVerifier,
  type EquivalenceFinding,
  type EquivalenceGroup,
  type EquivalenceOrigin,
  type EquivalenceReplacement,
  type EquivalenceSnapshot,
  equivalenceOptionalCutoff,
  freezeEquivalenceSnapshot,
  matchEquivalenceOrigins,
  selectEquivalencePlan,
  synthesizeEquivalenceGroup,
} from "./gjc-review-equivalence.js";
import type { GjcReviewPolicyMode } from "./gjc-review-policy.js";

/** Time kept before the host deadline for terminal handoff, socket, stdout and disposal. */
export const EQUIVALENCE_CUTOFF_RESERVE_MS = 5_000;
/** Minimum work window before an optional equivalence batch may be started. */
export const EQUIVALENCE_CUTOFF_MIN_START_MS = 5_000;

const MAX_EVIDENCE_BYTES = 1_048_576;
const MAX_RESULT_BYTES = 65_536;
const CONTROL_PATTERN = /[\u0000-\u0008\u000B-\u001F\u007F]/;

/** A missing or malformed host deadline disables only the optional equivalence work. */
export function parseEquivalenceDeadlineAt(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface PrepareEquivalenceBatchInput {
  readonly policyMode: GjcReviewPolicyMode;
  readonly deadlineAt: number | undefined;
  readonly now: number;
  readonly remainingSteeringTurns: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly origins: readonly EquivalenceOrigin[];
  readonly hostFindings: readonly EquivalenceFinding[];
  readonly modelText: string;
  /** Optional fixed-counter observer; never receives finding text, keys, paths or proofs. */
  readonly observe?: (counter: ReviewEquivalenceCounter) => void;
}

export interface PreparedEquivalenceBatch {
  readonly snapshot: EquivalenceSnapshot;
  readonly groups: readonly EquivalenceGroup[];
  readonly cutoffAt: number;
  readonly message: string;
}

function equivalenceBatchSteeringMessage(snapshot: EquivalenceSnapshot): string {
  const assignments = snapshot.pairs.map((pair) => `assignment=${pair.assignment}`).join("\n");
  return `[Parang review host] equivalence-v1 optional post-verification work is available for ${
    snapshot.pairs.length
  } frozen pair(s). In ONE task call, launch one fresh independent critic task per pair: agent: "critic", a distinct task id for each task, explicit inheritContext: "none", no top-level context key, and each task's assignment exactly its listed 64-hex assignment. Do not reuse, resume or steer an initial cohort or attribution-check critic, and do not treat this work as a countercheck. Await every optional pair task. After they finish, do not merge or rewrite findings: resubmit your original accepted final response again, exactly character-for-character unchanged, once. The host keeps the frozen accepted result unless every proof and citation validates.
${assignments}`;
}

/**
 * Builds the single optional equivalence batch from the frozen accepted host
 * findings and evidence-owned origins, or returns undefined when the mode,
 * cutoff or available steering window forbids a batch.
 */
export function prepareEquivalenceBatch(input: PrepareEquivalenceBatchInput): PreparedEquivalenceBatch | undefined {
  if (input.policyMode !== "v4/equivalence-v1" || input.deadlineAt === undefined) return undefined;
  if (input.origins.length === 0 || input.hostFindings.length === 0) return undefined;
  const cutoff = equivalenceOptionalCutoff({
    deadlineAt: input.deadlineAt,
    now: input.now,
    reserveMs: EQUIVALENCE_CUTOFF_RESERVE_MS,
    minimumStartMs: EQUIVALENCE_CUTOFF_MIN_START_MS,
  });
  if (!cutoff.startable) return undefined;

  const frozenFindings = cloneJson(input.hostFindings);
  const frozenOrigins = cloneJson(input.origins);
  const match = matchEquivalenceOrigins(frozenOrigins, frozenFindings);
  const observe = input.observe;
  if (observe) {
    for (const candidate of match.candidates) {
      if (candidate.originKeys.length === 1) observe("originUnique");
    }
    for (const excluded of match.excluded) {
      if (excluded.reason === "ambiguous_origin") observe("originAmbiguous");
      else if (excluded.reason === "ambiguous_match") {
        observe("originAmbiguous");
        observe("premergeSyntheticUnion");
      }
    }
  }
  const grouping = buildEquivalenceGroups(match.candidates);
  if (observe) {
    for (const group of grouping.groups) {
      if (group.members.every((member) => member.finding.hostConfirmation === undefined))
        observe("confirmationNotRequired");
    }
  }
  const plan = selectEquivalencePlan(grouping.groups, { remainingSteeringTurns: input.remainingSteeringTurns });
  if (plan.pairs.length === 0) {
    plan.skipped.forEach(() => {
      observe?.("unintegrated");
    });
    return undefined;
  }
  const snapshot = freezeEquivalenceSnapshot({
    headSha: input.headSha,
    baseSha: input.baseSha,
    hostFindings: frozenFindings,
    origins: frozenOrigins,
    groups: grouping.groups,
    plan,
    modelText: input.modelText,
  });
  return {
    snapshot,
    groups: grouping.groups,
    cutoffAt: cutoff.cutoffAt,
    message: equivalenceBatchSteeringMessage(snapshot),
  };
}

function normalizeProofEvidence(value: unknown): AttributionIndependentEvidence[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return undefined;
  const normalized: AttributionIndependentEvidence[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const record = entry as Record<string, unknown>;
    const keys = ["revision", "path", "startLine", "endLine", "quote"] as const;
    if (Object.keys(record).length !== keys.length || !keys.every((key) => Object.hasOwn(record, key)))
      return undefined;
    const revision = record.revision;
    if (revision !== "head" && revision !== "base" && revision !== "mergeBase") return undefined;
    if (typeof record.path !== "string") return undefined;
    let path = record.path;
    while (path.startsWith("./")) path = path.slice(2);
    if (!path || path.length > 512 || !path.trim() || CONTROL_PATTERN.test(path)) return undefined;
    if (path.startsWith("/") || /[\r\n\\:]/.test(path)) return undefined;
    if (path.split("/").some((part) => !part || part === "." || part === "..")) return undefined;
    const startValue = record.startLine;
    const endValue = record.endLine;
    if (!Number.isSafeInteger(startValue) || !Number.isSafeInteger(endValue)) return undefined;
    const startLine = startValue as number;
    const endLine = endValue as number;
    if (startLine < 1 || endLine < startLine || endLine - startLine > 100) return undefined;
    const quote = record.quote;
    if (
      typeof quote !== "string" ||
      quote.length === 0 ||
      quote.length > 2_048 ||
      !quote.trim() ||
      CONTROL_PATTERN.test(quote)
    )
      return undefined;
    normalized.push({ revision, path, startLine, endLine, quote });
  }
  return normalized;
}

export interface EquivalenceProofCitationInput {
  readonly rawProofs: readonly unknown[];
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly readEvidence: (selection: readonly string[]) => Promise<string>;
  readonly signal: AbortSignal;
}

/**
 * Verifies each proof's cited immutable source ranges before the proof is
 * allowed to confirm a group. Unreadable or mismatched citations simply do not
 * verify; an outer abort still propagates.
 */
export async function buildEquivalenceProofCitationVerifier(
  input: EquivalenceProofCitationInput,
): Promise<EquivalenceCitationVerifier> {
  const verified = new Set<string>();
  for (const raw of input.rawProofs) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const evidence = normalizeProofEvidence((raw as Record<string, unknown>).evidence);
    if (evidence === undefined) continue;
    let allMatch = true;
    for (const citation of evidence) {
      const revision =
        citation.revision === "head"
          ? input.headSha
          : citation.revision === "base"
            ? input.baseSha
            : input.mergeBaseSha;
      try {
        const source = await input.readEvidence([
          revision,
          citation.path,
          String(citation.startLine),
          String(citation.endLine),
        ]);
        if (
          Buffer.byteLength(source, "utf8") > MAX_EVIDENCE_BYTES ||
          source.split("\n").length !== citation.endLine - citation.startLine + 1 ||
          !source.includes(citation.quote)
        ) {
          allMatch = false;
          break;
        }
      } catch (error) {
        if (input.signal.aborted) throw error;
        allMatch = false;
        break;
      }
    }
    if (allMatch) verified.add(canonicalizeJson(evidence as unknown as JsonValue));
  }
  return (evidence) => verified.has(canonicalizeJson(evidence as unknown as JsonValue));
}

function canonical(value: unknown): string {
  return canonicalizeJson(value as JsonValue);
}

function resubmissionComparable(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  if (!Array.isArray(root.findings)) return undefined;
  const findings: string[] = [];
  for (const entry of root.findings) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const { explanation: _explanation, ...rest } = entry as Record<string, unknown>;
    findings.push(canonical(rest));
  }
  findings.sort();
  const { findings: _findings, ...rest } = root;
  return canonical({ ...rest, findings });
}

/**
 * True only when the optional follow-up resubmission preserves the frozen model
 * response except for finding explanations and finding order. Any disposition,
 * verdict, evidence, attribution or finding-set change must reach the existing
 * validation gates instead of falling back here.
 */
export function equivalenceResubmissionDiffersOnlyByExplanationOrOrder(
  snapshot: EquivalenceSnapshot,
  resubmitted: string,
): boolean {
  let expected: unknown;
  let actual: unknown;
  try {
    expected = parseResultJson(snapshot.modelText);
    actual = parseResultJson(resubmitted);
  } catch {
    return false;
  }
  const left = resubmissionComparable(expected);
  const right = resubmissionComparable(actual);
  return left !== undefined && right !== undefined && left === right;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameNumbers(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function witnessKey(finding: EquivalenceFinding): string {
  return canonical({
    evidence: finding.evidence,
    attribution: finding.attribution,
    hostConfirmation: finding.hostConfirmation ?? null,
  });
}

/**
 * Every frozen host finding must appear exactly once in the replacement
 * mapping: either unchanged or as a synthesis whose witness equals each member.
 */
function mappingMatches(
  snapshot: EquivalenceSnapshot,
  groups: readonly EquivalenceGroup[],
  replacement: EquivalenceReplacement,
): boolean {
  if (replacement.findings.length !== replacement.mapping.length) return false;
  const seen = new Set<number>();
  for (const [outputIndex, entry] of replacement.mapping.entries()) {
    if (entry.outputIndex !== outputIndex || entry.originalIndices.length === 0) return false;
    const local = new Set<number>();
    for (const originalIndex of entry.originalIndices) {
      if (
        !Number.isSafeInteger(originalIndex) ||
        originalIndex < 0 ||
        originalIndex >= snapshot.hostFindings.length ||
        seen.has(originalIndex) ||
        local.has(originalIndex)
      )
        return false;
      local.add(originalIndex);
      seen.add(originalIndex);
    }
    const output = replacement.findings[outputIndex]!;
    if (entry.kind === "unchanged") {
      if (entry.originalIndices.length !== 1 || entry.memberKeys.length !== 0) return false;
      if (canonical(output) !== canonical(snapshot.hostFindings[entry.originalIndices[0]!])) return false;
      continue;
    }
    if (entry.kind !== "synthesized" || entry.memberKeys.length !== entry.originalIndices.length) return false;
    const ordered = [...entry.originalIndices].sort((left, right) => left - right);
    const group = groups.find(
      (candidate) => sameStrings(candidate.memberKeys, entry.memberKeys) && candidate.firstFindingIndex === ordered[0],
    );
    if (group === undefined) return false;
    const groupIndices = group.members.map((member) => member.findingIndex).sort((left, right) => left - right);
    if (!sameNumbers(groupIndices, ordered)) return false;
    const synthesized = synthesizeEquivalenceGroup(group.members);
    if (!synthesized.ok) return false;
    if (canonical(synthesized.synthesis.finding) !== canonical(output)) return false;
    const witness = witnessKey(output);
    for (const originalIndex of ordered) {
      if (witnessKey(snapshot.hostFindings[originalIndex]!) !== witness) return false;
    }
  }
  return seen.size === snapshot.hostFindings.length;
}

export interface ValidateEquivalenceReplacementInput {
  readonly snapshot: EquivalenceSnapshot;
  readonly groups: readonly EquivalenceGroup[];
  readonly replacement: EquivalenceReplacement;
  readonly hostAnalysis: NativeReviewAnalysis;
  readonly headSha: string;
  readonly baseSha: string;
  readonly readEvidence: (selection: readonly string[]) => Promise<string>;
  readonly signal: AbortSignal;
  readonly assertRequiredEvidence: () => void;
}

/**
 * Host post-validation of an equivalence replacement: exact mapping and witness
 * preservation, narrative regeneration, 64 KiB roundtrip without normalization,
 * and immutable evidence revalidation. Returns the terminal JSON string, or
 * undefined so the caller keeps the frozen F_host.
 */
export async function validateEquivalenceReplacement(
  input: ValidateEquivalenceReplacementInput,
): Promise<string | undefined> {
  if (
    !input.replacement.replaced ||
    input.replacement.findings.length !== input.replacement.mapping.length ||
    !mappingMatches(input.snapshot, input.groups, input.replacement)
  )
    return undefined;

  let rebuilt: NativeReviewAnalysis;
  try {
    rebuilt = rebuildAttributionNarratives(
      { ...input.hostAnalysis, findings: input.replacement.findings as NativeReviewAnalysis["findings"] },
      { assertRequiredEvidence: input.assertRequiredEvidence },
    );
  } catch (error) {
    if (input.signal.aborted) throw error;
    return undefined;
  }

  const candidate: NativeReviewAnalysis = {
    ...rebuilt,
    verification: [...input.hostAnalysis.verification],
    limitations: [...input.hostAnalysis.limitations],
  };
  let serialized: string;
  try {
    serialized = JSON.stringify(candidate);
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_RESULT_BYTES) return undefined;

  let parsed: NativeReviewAnalysis;
  try {
    parsed = parseNativeReviewAnalysis(serialized, input.headSha, input.baseSha);
  } catch (error) {
    if (input.signal.aborted) throw error;
    return undefined;
  }
  if (canonical(parsed) !== canonical(candidate)) return undefined;

  let validated: NativeReviewAnalysis;
  try {
    validated = await validateNativeReviewEvidence(
      parsed,
      (revision, path, startLine, endLine) => input.readEvidence([revision, path, String(startLine), String(endLine)]),
      (revision, path) => input.readEvidence([revision, path]),
    );
  } catch (error) {
    if (input.signal.aborted) throw error;
    return undefined;
  }
  if (canonical(validated) !== canonical(parsed)) return undefined;

  const finalText = JSON.stringify(validated);
  if (Buffer.byteLength(finalText, "utf8") > MAX_RESULT_BYTES) return undefined;
  try {
    const reparsed = parseNativeReviewAnalysis(finalText, input.headSha, input.baseSha);
    if (canonical(reparsed) !== canonical(validated)) return undefined;
  } catch (error) {
    if (input.signal.aborted) throw error;
    return undefined;
  }
  return finalText;
}
