import { CONFIRMED_CONFIDENCE, deriveVerdictV1 } from "../../contracts/review-policy-v1/policy.js";
import {
  parseBoundedText,
  parseReviewModelOutput,
  type ChallengeDisposition,
  type ChallengerOneOutput,
  type PrimaryPerspectiveOutput,
  type Priority,
  type ReviewFinding,
  type Verdict,
  type Uuid,
} from "../contracts/schemas.js";

export type { ChallengeDisposition as ChallengeDispositionV1, ChallengerOneOutput as ChallengeResultV1, PrimaryPerspectiveOutput as PerspectiveResultV1, Priority, ReviewFinding as FindingV1 };
export type SynthesisMapV1 = Readonly<{ findingId: string; status: "accepted" | "rejected" | "duplicate"; canonicalId: string | null; priority: Priority | null; confidence: number | null; evidenceIds: readonly string[]; rawProvenance: readonly string[] }>;
export interface AggregationResult { readonly verdict: Verdict; readonly findings: readonly ReviewFinding[]; readonly maps: readonly SynthesisMapV1[]; readonly limitations: readonly string[]; readonly unresolved: readonly string[]; }
export interface SafeAggregationResult { readonly valid: boolean; readonly result: AggregationResult; }

const priorityRank: Readonly<Record<Priority, number>> = { P0: 0, P1: 1, P2: 2, P3: 3 };
function confidence(value: number, name: string): void { if (!Number.isFinite(value) || value < 0 || value > 1) throw new TypeError(`${name} confidence must be finite and between 0 and 1`); }
function unique<T>(values: readonly T[], label: string, key: (value: T) => string): void { if (new Set(values.map(key)).size !== values.length) throw new TypeError(`${label} contains duplicate IDs`); }
function provenance(finding: ReviewFinding, challenge?: ChallengeDisposition): string[] { return [...new Set([...(finding.rawProvenance ?? [finding.id]), ...(challenge?.rawProvenance ?? [])])]; }
function validDisposition(item: ChallengeDisposition, finding?: ReviewFinding): boolean {
  if (item.disposition === "CONFIRM" || item.disposition === "REJECT") return item.duplicateOf === null && item.oldPriority === null && item.newPriority === null;
  if (item.disposition === "DUPLICATE") return item.duplicateOf !== null && item.oldPriority === null && item.newPriority === null;
  return item.disposition === "CHANGE_PRIORITY" && item.duplicateOf === null && item.oldPriority === finding?.priority && item.newPriority !== null && item.newPriority !== item.oldPriority;
}
function evidenceIds(finding: ReviewFinding, decision: ChallengeDisposition): string[] { return [...new Set([...finding.evidenceIds, ...decision.evidenceIds])]; }

/** Deterministically aggregates only payloads accepted from metadata-bound route envelopes; invalid graph edges cannot derive a merge verdict. */
export function aggregateReview(primary: readonly PrimaryPerspectiveOutput[], firstChallenge: ChallengerOneOutput, secondChallenges: ReadonlyMap<Uuid, ChallengeDisposition> = new Map()): AggregationResult {
  const parsedPrimary = primary.map((item) => {
    const output = parseReviewModelOutput(item);
    if (output.kind !== "primary") throw new TypeError("primary output has invalid kind");
    return output;
  });
  const parsedFirst = parseReviewModelOutput(firstChallenge);
  if (parsedFirst.kind !== "challenger1") throw new TypeError("Challenger1 output has invalid kind");
  const parsedSecond = new Map<Uuid, ChallengeDisposition>();
  for (const [id, item] of secondChallenges) {
    const output = parseReviewModelOutput({ kind: "challenger2", result: item });
    if (output.kind !== "challenger2" || parsedSecond.has(id)) throw new TypeError("invalid Challenger2 output");
    parsedSecond.set(id, output.result);
  }
  if (parsedPrimary.length !== 5 || new Set(parsedPrimary.map((item) => item.perspectiveId)).size !== 5) throw new TypeError("all five primary perspectives are required");
  const candidates = parsedPrimary.flatMap((result) => result.findings);
  unique(candidates, "primary findings", (item) => item.id);
  unique(parsedFirst.results, "challenge results", (item) => item.candidateId);
  unique(parsedFirst.missedFindings, "missed findings", (item) => item.id);
  const byId = new Map(candidates.map((item) => [item.id, item]));
  const dispositions = new Map(parsedFirst.results.map((item) => [item.candidateId, item]));
  const missed = new Map(parsedFirst.missedFindings.map((item) => [item.id, item]));
  const unresolved: string[] = [];
  for (const finding of parsedFirst.missedFindings) if (byId.has(finding.id)) throw new TypeError(`finding ID ${finding.id} appears in primary and missed findings`);
  for (const candidate of candidates) if (!dispositions.has(candidate.id)) throw new TypeError(`missing Challenger1 disposition for ${candidate.id}`);
  for (const decision of parsedFirst.results) {
    const finding = byId.get(decision.candidateId);
    if (!finding || !validDisposition(decision, finding)) throw new TypeError(`invalid Challenger1 disposition for ${decision.candidateId}`);
    if (decision.evidenceIds.length === 0) throw new TypeError(`Challenger1 disposition for ${decision.candidateId} requires evidence`);
    confidence(decision.confidence, decision.candidateId);
    const removesBlocker = decision.disposition === "REJECT" || decision.disposition === "DUPLICATE" || (decision.disposition === "CHANGE_PRIORITY" && priorityRank[decision.newPriority!] > priorityRank[finding.priority]);
    if (removesBlocker && decision.confidence < CONFIRMED_CONFIDENCE) unresolved.push(`unconfirmed blocker-affecting disposition for ${finding.id}`);
  }
  if (parsedSecond.size !== missed.size) throw new TypeError("Challenger2 cardinality does not match missed findings");
  for (const [id, confirmation] of parsedSecond) {
    const finding = missed.get(id);
    if (!finding || confirmation.candidateId !== id || confirmation.disposition !== "CONFIRM" || !validDisposition(confirmation, finding) || confirmation.evidenceIds.length === 0) throw new TypeError(`invalid Challenger2 disposition for ${id}`);
    confidence(confirmation.confidence, id);
  }
  for (const finding of [...candidates, ...parsedFirst.missedFindings]) confidence(finding.confidence, finding.id);

  const canonicalTarget = (id: Uuid, trail = new Set<Uuid>()): Uuid => {
    if (trail.has(id)) throw new TypeError(`duplicate cycle involving ${id}`);
    const decision = dispositions.get(id);
    if (!decision || decision.disposition !== "DUPLICATE") return id;
    if (!decision.duplicateOf || !byId.has(decision.duplicateOf)) throw new TypeError(`invalid duplicate target for ${id}`);
    return canonicalTarget(decision.duplicateOf, new Set([...trail, id]));
  };
  const canonical = new Map<Uuid, Uuid>();
  for (const finding of candidates) canonical.set(finding.id, canonicalTarget(finding.id));

  const accepted = new Map<string, ReviewFinding>();
  for (const finding of candidates) {
    const decision = dispositions.get(finding.id)!;
    if (decision.disposition === "REJECT" || decision.disposition === "DUPLICATE") continue;
    accepted.set(finding.id, Object.freeze({ ...finding, priority: decision.disposition === "CHANGE_PRIORITY" ? decision.newPriority! : finding.priority, confidence: Math.min(finding.confidence, decision.confidence), rawProvenance: provenance(finding, decision).map((item) => parseBoundedText(item, 200)) }));
  }
  for (const finding of parsedFirst.missedFindings) {
    const confirmation = parsedSecond.get(finding.id)!;
    accepted.set(finding.id, Object.freeze({ ...finding, confidence: Math.min(finding.confidence, confirmation.confidence), rawProvenance: provenance(finding, confirmation).map((item) => parseBoundedText(item, 200)) }));
  }
  for (const finding of candidates) {
    const target = canonical.get(finding.id)!;
    if (target === finding.id) continue;
    const base = accepted.get(target);
    if (!base) throw new TypeError(`duplicate ${finding.id} does not terminate at an accepted canonical finding`);
    const decision = dispositions.get(finding.id)!;
    const priority = priorityRank[finding.priority] < priorityRank[base.priority] ? finding.priority : base.priority;
    accepted.set(target, Object.freeze({ ...base, priority, confidence: Math.min(base.confidence, finding.confidence, decision.confidence), evidenceIds: [...new Set([...base.evidenceIds, ...finding.evidenceIds, ...decision.evidenceIds])], rawProvenance: [...new Set([...(base.rawProvenance ?? []), ...provenance(finding, decision)])].map((item) => parseBoundedText(item, 200)) }));
  }
  const maps: SynthesisMapV1[] = candidates.map((finding) => {
    const decision = dispositions.get(finding.id)!;
    if (decision.disposition === "REJECT") return { findingId: finding.id, status: "rejected", canonicalId: null, priority: null, confidence: null, evidenceIds: decision.evidenceIds, rawProvenance: provenance(finding, decision) };
    const target = canonical.get(finding.id)!;
    if (target !== finding.id) return { findingId: finding.id, status: "duplicate", canonicalId: target, priority: null, confidence: null, evidenceIds: decision.evidenceIds, rawProvenance: provenance(finding, decision) };
    const result = accepted.get(finding.id)!;
    return { findingId: finding.id, status: "accepted", canonicalId: finding.id, priority: result.priority, confidence: result.confidence, evidenceIds: evidenceIds(finding, decision), rawProvenance: result.rawProvenance! };
  });
  for (const finding of parsedFirst.missedFindings) {
    const confirmation = parsedSecond.get(finding.id)!;
    const result = accepted.get(finding.id)!;
    maps.push({ findingId: finding.id, status: "accepted", canonicalId: finding.id, priority: result.priority, confidence: result.confidence, evidenceIds: evidenceIds(finding, confirmation), rawProvenance: result.rawProvenance! });
  }
  const limitations = parsedPrimary.flatMap((item) => item.limitations);
  for (const perspective of parsedPrimary) if (perspective.completion === "INCONCLUSIVE" && perspective.limitations.length === 0) unresolved.push(`${perspective.perspectiveId} is inconclusive without a limitation`);
  const verdict = deriveVerdictV1({ invalidOrIncomplete: parsedPrimary.some((item) => item.completion !== "COMPLETE"), unresolved: unresolved.length > 0, humanPolicyChoice: false, canonicalFindings: [...accepted.values()] });
  return Object.freeze({ verdict, findings: Object.freeze([...accepted.values()]), maps: Object.freeze(maps), limitations: Object.freeze(limitations), unresolved: Object.freeze(unresolved) });
}
export function aggregateReviewSafely(primary: readonly PrimaryPerspectiveOutput[], firstChallenge: ChallengerOneOutput, secondChallenges: ReadonlyMap<Uuid, ChallengeDisposition> = new Map()): SafeAggregationResult {
  try {
    return { valid: true, result: aggregateReview(primary, firstChallenge, secondChallenges) };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return {
      valid: false,
      result: {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        findings: [],
        maps: [],
        limitations: ["Model aggregation validation failed; owner confirmation is required."],
        unresolved: ["model aggregation validation failed"],
      },
    };
  }
}
