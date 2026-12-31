import { canonicalizeJson, canonicalJsonSha256, type JsonValue } from "../contracts/canonical.js";
import type { NativeReviewAnalysis, ReviewAxis } from "../review/analysis.js";
import type { AttributionIndependentEvidence } from "../review/attribution.js";

export type EquivalenceFinding = NativeReviewAnalysis["findings"][number];

/** The policy's fixed total optional-task cap and the largest group that fits it. */
export const EQUIVALENCE_MAX_EXTRA_TASKS = 2;
export const EQUIVALENCE_MAX_GROUP_MEMBERS = 3;
export const EQUIVALENCE_TEXT_LIMITS = { title: 256, explanation: 2_000, action: 512 } as const;

export interface EquivalenceAcceptedSubmission {
  readonly axis: ReviewAxis;
  readonly findings: readonly EquivalenceFinding[];
}

export interface EquivalenceOrigin {
  readonly key: string;
  readonly axis: ReviewAxis;
  readonly ordinal: number;
  readonly finding: EquivalenceFinding;
  readonly digest: string;
  /** Verified surviving finding index whose provisional union included this origin. */
  readonly unionFindingIndex?: number;
}

/** Compact accepted-submission record: key, order, axis, normalized axes and exact finding hash only. */
export interface EquivalenceOriginDescriptor {
  readonly key: string;
  readonly axis: ReviewAxis;
  readonly ordinal: number;
  /** Original finding axes, deduplicated and sorted like the parser, used to verify recovered unions. */
  readonly axes: readonly ReviewAxis[];
  readonly digest: string;
}

/** Verified origin-to-survivor mapping for one retained provisional union owner. */
export interface EquivalenceUnionOrigins {
  readonly findingIndex: number;
  readonly originKeys: readonly string[];
}

export type EquivalenceExclusionReason = "unmatched" | "ambiguous_origin" | "ambiguous_match";

export interface EquivalenceExcludedFinding {
  readonly findingIndex: number;
  readonly reason: EquivalenceExclusionReason;
}

export interface EquivalenceCandidate {
  readonly findingIndex: number;
  readonly finding: EquivalenceFinding;
  readonly originKeys: readonly string[];
  readonly memberKey: string;
}

export interface EquivalenceOriginMatch {
  readonly candidates: readonly EquivalenceCandidate[];
  readonly excluded: readonly EquivalenceExcludedFinding[];
}

export type EquivalenceSynthesisRejection =
  | "fewer_than_two"
  | "disposition_mismatch"
  | "text_too_long"
  | "text_control";

export interface EquivalenceSynthesis {
  readonly finding: EquivalenceFinding;
  readonly digest: string;
}

export type EquivalenceSynthesisResult =
  | { readonly ok: true; readonly synthesis: EquivalenceSynthesis }
  | { readonly ok: false; readonly reason: EquivalenceSynthesisRejection };

export type EquivalenceGroupRejection =
  | "single_member"
  | "single_axis"
  | "identical_claims"
  | "text_too_long"
  | "text_control";

export interface EquivalenceGroupRejectionEntry {
  readonly memberKeys: readonly string[];
  readonly reason: EquivalenceGroupRejection;
}

export interface EquivalenceGroup {
  readonly groupId: string;
  readonly memberKeys: readonly string[];
  readonly members: readonly EquivalenceCandidate[];
  readonly synthesis: EquivalenceSynthesis;
  readonly severity: EquivalenceFinding["severity"];
  readonly blocking: boolean;
  readonly axes: readonly ReviewAxis[];
  readonly firstFindingIndex: number;
}

export interface EquivalenceGrouping {
  readonly groups: readonly EquivalenceGroup[];
  readonly rejected: readonly EquivalenceGroupRejectionEntry[];
}

export interface EquivalencePair {
  readonly pairId: string;
  readonly groupId: string;
  readonly pairIndex: number;
  readonly representativeKey: string;
  readonly memberKey: string;
}

export type EquivalencePlanSkipReason = "group_size" | "budget" | "steering";

export interface EquivalencePlan {
  readonly pairs: readonly EquivalencePair[];
  readonly skipped: readonly { readonly groupId: string; readonly reason: EquivalencePlanSkipReason }[];
  readonly batchCount: 0 | 1;
}

export interface EquivalencePairAssignment extends EquivalencePair {
  readonly assignment: string;
}

export interface EquivalenceSnapshot {
  readonly snapshotDigest: string;
  readonly modelText: string;
  readonly hostFindings: readonly EquivalenceFinding[];
  readonly pairs: readonly EquivalencePairAssignment[];
  readonly groupIds: readonly string[];
}

export interface FreezeEquivalenceSnapshotInput {
  readonly headSha: string;
  readonly baseSha: string;
  readonly hostFindings: readonly EquivalenceFinding[];
  readonly origins: readonly EquivalenceOrigin[];
  readonly groups: readonly EquivalenceGroup[];
  readonly plan: EquivalencePlan;
  readonly modelText: string;
}

export interface EquivalenceProofExpectation {
  readonly snapshotDigest: string;
  readonly pairId: string;
  readonly assignment: string;
}

export interface EquivalenceFreshProof {
  readonly snapshotDigest: string;
  readonly pairId: string;
  readonly assignment: string;
  readonly sameRootCause: boolean;
  readonly sameImpact: boolean;
  readonly sameFix: boolean;
  readonly preservesClaims: boolean;
  readonly evidence: readonly AttributionIndependentEvidence[];
}

export type EquivalenceProofRejection =
  | "format"
  | "placeholder"
  | "snapshot_mismatch"
  | "pair_mismatch"
  | "digest_mismatch"
  | "field_false"
  | "evidence_invalid"
  | "citations_unverified";

export type EquivalenceProofResult =
  | { readonly ok: true; readonly proof: EquivalenceFreshProof }
  | { readonly ok: false; readonly reason: EquivalenceProofRejection };

export type EquivalenceCitationVerifier = (evidence: readonly AttributionIndependentEvidence[]) => boolean;

export type EquivalenceConfirmationRejectionReason = EquivalenceProofRejection | "missing" | "duplicate" | "unexpected";

export interface EquivalenceConfirmationRejection {
  readonly pairId: string;
  readonly groupId: string;
  readonly reason: EquivalenceConfirmationRejectionReason;
}

export interface EquivalenceConfirmation {
  readonly confirmed: boolean;
  readonly confirmedGroupIds: readonly string[];
  readonly rejections: readonly EquivalenceConfirmationRejection[];
}

export type EquivalenceReplacementFallback = "not_confirmed" | "confirmation_mismatch" | "snapshot_mismatch";

export interface EquivalenceOutputMapping {
  readonly kind: "synthesized" | "unchanged";
  readonly outputIndex: number;
  readonly originalIndices: readonly number[];
  readonly memberKeys: readonly string[];
}

export interface EquivalenceReplacement {
  readonly replaced: boolean;
  readonly findings: readonly EquivalenceFinding[];
  readonly fallback: EquivalenceReplacementFallback | null;
  readonly mapping: readonly EquivalenceOutputMapping[];
}

const CONTROL_PATTERN = /[\u0000-\u0008\u000B-\u001F\u007F]/;
const PLACEHOLDER_PATTERNS = [
  /^see (?:the )?message body(?:\b|[\s—:.,-])/i,
  /^(?:complete\s+\w+\s+)?returned inline(?:\b|[\s—:.,-])/i,
  /^leader persists(?:\b|[\s—:.,-])/i,
  /^caller persists(?:\b|[\s—:.,-])/i,
] as const;

function canonicalText(value: unknown): string {
  return canonicalizeJson(value as JsonValue);
}

function digestJson(value: unknown): string {
  return canonicalJsonSha256(value as JsonValue);
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function sortedAxes(axes: readonly ReviewAxis[]): readonly ReviewAxis[] {
  return [...new Set(axes)].sort();
}

function sameAxes(left: readonly ReviewAxis[], right: readonly ReviewAxis[]): boolean {
  const leftAxes = sortedAxes(left);
  const rightAxes = sortedAxes(right);
  return leftAxes.length === rightAxes.length && leftAxes.every((axis, index) => axis === rightAxes[index]);
}

function originKeyAxis(key: string): ReviewAxis {
  const separator = key.indexOf(":");
  return (separator > 0 ? key.slice(0, separator) : key) as ReviewAxis;
}

function copyFindingBase(finding: EquivalenceFinding): EquivalenceFinding {
  return {
    severity: finding.severity,
    title: finding.title,
    explanation: finding.explanation,
    action: finding.action,
    blocking: finding.blocking,
    axes: [...finding.axes],
    evidence: { ...finding.evidence },
    attribution: {
      trigger: finding.attribution.trigger,
      before: finding.attribution.before,
      after: finding.attribution.after,
      causalPath: finding.attribution.causalPath,
      anchors: finding.attribution.anchors.map((anchor) => ({ ...anchor })),
    },
  };
}

function copyFinding(finding: EquivalenceFinding): EquivalenceFinding {
  const base = copyFindingBase(finding);
  return finding.hostConfirmation === undefined
    ? base
    : { ...base, hostConfirmation: finding.hostConfirmation.map((entry) => ({ ...entry })) };
}

function normalizedPath(path: string): string {
  let normalized = path;
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized;
}

function normalizedEvidenceForDigest(evidence: EquivalenceFinding["evidence"]) {
  const path = normalizedPath(evidence.path);
  return path === evidence.path ? evidence : { ...evidence, path };
}

function normalizedAttributionForDigest(attribution: EquivalenceFinding["attribution"]) {
  let changed = false;
  const anchors = attribution.anchors.map((anchor) => {
    const path = normalizedPath(anchor.path);
    if (path === anchor.path) return anchor;
    changed = true;
    return { ...anchor, path };
  });
  return changed ? { ...attribution, anchors } : attribution;
}

function normalizedFindingWithoutHost(finding: EquivalenceFinding) {
  return {
    severity: finding.severity,
    title: finding.title,
    explanation: finding.explanation,
    action: finding.action,
    blocking: finding.blocking,
    axes: sortedAxes(finding.axes),
    evidence: normalizedEvidenceForDigest(finding.evidence),
    attribution: normalizedAttributionForDigest(finding.attribution),
  };
}

function findingForDigest(finding: EquivalenceFinding) {
  return {
    ...normalizedFindingWithoutHost(finding),
    hostConfirmation: finding.hostConfirmation ?? null,
  };
}

function contentWithoutAxes(finding: EquivalenceFinding) {
  return {
    severity: finding.severity,
    title: finding.title,
    explanation: finding.explanation,
    action: finding.action,
    blocking: finding.blocking,
    evidence: finding.evidence,
    attribution: finding.attribution,
  };
}

function witnessDispositionKey(finding: EquivalenceFinding): string {
  return canonicalText({
    evidence: finding.evidence,
    attribution: finding.attribution,
    hostConfirmation: finding.hostConfirmation ?? null,
    severity: finding.severity,
    blocking: finding.blocking,
  });
}

function uniqueTexts(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}

export function equivalenceOriginDescriptor(
  axis: ReviewAxis,
  ordinal: number,
  rawFinding: EquivalenceFinding,
): EquivalenceOriginDescriptor {
  const finding = copyFindingBase(rawFinding);
  return {
    key: `${axis}:${ordinal}`,
    axis,
    ordinal,
    axes: sortedAxes(finding.axes),
    digest: digestJson(normalizedFindingWithoutHost(finding)),
  };
}

export function collectEquivalenceOriginDescriptors(
  submissions: readonly EquivalenceAcceptedSubmission[],
): readonly EquivalenceOriginDescriptor[] {
  const descriptors: EquivalenceOriginDescriptor[] = [];
  for (const submission of submissions) {
    for (const [ordinal, rawFinding] of submission.findings.entries()) {
      descriptors.push(equivalenceOriginDescriptor(submission.axis, ordinal, rawFinding));
    }
  }
  return descriptors;
}

export function collectEquivalenceOrigins(
  submissions: readonly EquivalenceAcceptedSubmission[],
): readonly EquivalenceOrigin[] {
  const origins: EquivalenceOrigin[] = [];
  for (const submission of submissions) {
    for (const [ordinal, rawFinding] of submission.findings.entries()) {
      const finding = copyFindingBase(rawFinding);
      origins.push({
        key: `${submission.axis}:${ordinal}`,
        axis: submission.axis,
        ordinal,
        finding,
        digest: digestJson(normalizedFindingWithoutHost(finding)),
      });
    }
  }
  return origins;
}

/**
 * Reconstructs accepted origins only from the frozen host findings whose exact
 * normalized finding hash matches the stored descriptor. A verified provisional
 * union mapping may reconstruct each merged origin with its original axes, and
 * only when that origin's normalized digest still matches exactly. Unmatched or
 * unverified origins are dropped instead of resurrecting text the host did not retain.
 */
export function reconstructEquivalenceOrigins(
  descriptors: readonly EquivalenceOriginDescriptor[],
  survivingFindings: readonly EquivalenceFinding[],
  unionOrigins: readonly EquivalenceUnionOrigins[] = [],
): readonly EquivalenceOrigin[] {
  const survivorsByDigest = new Map<string, EquivalenceFinding[]>();
  for (const finding of survivingFindings) {
    const base = copyFindingBase(finding);
    const digest = digestJson(normalizedFindingWithoutHost(base));
    const existing = survivorsByDigest.get(digest);
    if (existing) existing.push(base);
    else survivorsByDigest.set(digest, [base]);
  }
  const descriptorsByKey = new Map(descriptors.map((descriptor) => [descriptor.key, descriptor] as const));
  const reconstructed = new Map<string, EquivalenceFinding>();
  for (const descriptor of descriptors) {
    const match = survivorsByDigest.get(descriptor.digest)?.[0];
    if (match !== undefined) reconstructed.set(descriptor.key, copyFindingBase(match));
  }
  const unionFindingIndexes = new Map<string, number>();
  const conflictingUnionKeys = new Set<string>();
  for (const union of unionOrigins) {
    const survivor = survivingFindings[union.findingIndex];
    if (survivor === undefined || union.originKeys.length < 2) continue;
    if (new Set(union.originKeys).size !== union.originKeys.length) continue;
    const survivorAxes = new Set(survivor.axes);
    const recovered: Array<{ readonly key: string; readonly finding: EquivalenceFinding }> = [];
    const originAxes = new Set<string>();
    let verified = true;
    for (const key of union.originKeys) {
      const descriptor = descriptorsByKey.get(key);
      if (descriptor === undefined || originAxes.has(descriptor.axis)) {
        verified = false;
        break;
      }
      originAxes.add(descriptor.axis);
      if (descriptor.axes.length === 0 || !descriptor.axes.every((axis) => survivorAxes.has(axis))) {
        verified = false;
        break;
      }
      const originFinding: EquivalenceFinding = {
        ...copyFindingBase(survivor),
        axes: [...descriptor.axes],
      };
      if (digestJson(normalizedFindingWithoutHost(originFinding)) !== descriptor.digest) {
        verified = false;
        break;
      }
      recovered.push({ key, finding: originFinding });
    }
    if (!verified) continue;
    for (const origin of recovered) {
      const existing = unionFindingIndexes.get(origin.key);
      if (existing !== undefined && existing !== union.findingIndex) {
        conflictingUnionKeys.add(origin.key);
        continue;
      }
      unionFindingIndexes.set(origin.key, union.findingIndex);
    }
    for (const origin of recovered) {
      if (!reconstructed.has(origin.key)) reconstructed.set(origin.key, origin.finding);
    }
  }
  const origins: EquivalenceOrigin[] = [];
  for (const descriptor of descriptors) {
    const finding = reconstructed.get(descriptor.key);
    if (finding === undefined || conflictingUnionKeys.has(descriptor.key)) continue;
    const unionFindingIndex = unionFindingIndexes.get(descriptor.key);
    origins.push({
      key: descriptor.key,
      axis: descriptor.axis,
      ordinal: descriptor.ordinal,
      finding: copyFindingBase(finding),
      digest: descriptor.digest,
      ...(unionFindingIndex === undefined ? {} : { unionFindingIndex }),
    });
  }
  return origins;
}

export function matchEquivalenceOrigins(
  origins: readonly EquivalenceOrigin[],
  survivingFindings: readonly EquivalenceFinding[],
): EquivalenceOriginMatch {
  type Pending =
    | { readonly kind: "candidate"; readonly candidate: EquivalenceCandidate }
    | { readonly kind: "excluded"; readonly excluded: EquivalenceExcludedFinding };

  type BucketSurvivor = { readonly findingIndex: number; readonly finding: EquivalenceFinding };
  const candidateFor = (
    findingIndex: number,
    finding: EquivalenceFinding,
    originKeys: readonly string[],
  ): EquivalenceCandidate => ({
    findingIndex,
    finding,
    originKeys,
    memberKey: originKeys.join("+"),
  });
  // Each surviving finding binds to a disjoint subset of one content bucket's
  // origins: a single original with matching axes, or a verified union whose
  // submitting axes are distinct and whose original axes span the survivor.
  // Every origin in the bucket must be accounted for by exactly one survivor;
  // missing origins, duplicate submissions and multiple assignments fail closed.
  const uniqueExactCover = (
    origins: readonly EquivalenceOrigin[],
    survivors: readonly BucketSurvivor[],
  ): Map<number, readonly string[]> | undefined => {
    if (survivors.length === 0 || survivors.length > origins.length || origins.length > 6) return undefined;
    const maskCount = 1 << origins.length;
    const unionAxesByMask: Array<readonly ReviewAxis[] | undefined> = [undefined];
    for (let mask = 1; mask < maskCount; mask += 1) {
      const axes: ReviewAxis[] = [];
      for (let index = 0; index < origins.length; index += 1) {
        if ((mask & (1 << index)) !== 0) axes.push(...origins[index]!.finding.axes);
      }
      unionAxesByMask.push(sortedAxes(axes));
    }
    const compatible = survivors.map((survivor) => {
      const masks: number[] = [];
      for (let mask = 1; mask < maskCount; mask += 1) {
        if (!sameAxes(unionAxesByMask[mask]!, survivor.finding.axes)) continue;
        let bindingValid = true;
        for (let index = 0; index < origins.length; index += 1) {
          const binding = origins[index]!.unionFindingIndex;
          if (binding === undefined) continue;
          const included = (mask & (1 << index)) !== 0;
          if (binding === survivor.findingIndex ? !included : included) {
            bindingValid = false;
            break;
          }
        }
        if (bindingValid) masks.push(mask);
      }
      return masks;
    });
    if (compatible.some((masks) => masks.length === 0)) return undefined;
    const fullMask = maskCount - 1;
    const solutions: number[][] = [];
    const chosen: number[] = [];
    const search = (index: number, used: number): void => {
      if (solutions.length > 1) return;
      if (index === survivors.length) {
        if (used === fullMask) solutions.push([...chosen]);
        return;
      }
      for (const mask of compatible[index]!) {
        if ((used & mask) !== 0) continue;
        chosen.push(mask);
        search(index + 1, used | mask);
        chosen.pop();
        if (solutions.length > 1) return;
      }
    };
    search(0, 0);
    if (solutions.length !== 1) return undefined;
    const solution = solutions[0]!;
    const cover = new Map<number, readonly string[]>();
    for (const [index, survivor] of survivors.entries()) {
      const mask = solution[index]!;
      const keys: string[] = [];
      for (let originIndex = 0; originIndex < origins.length; originIndex += 1) {
        if ((mask & (1 << originIndex)) !== 0) keys.push(origins[originIndex]!.key);
      }
      keys.sort(compareText);
      cover.set(survivor.findingIndex, keys);
    }
    return cover;
  };

  const originsByContent = new Map<string, EquivalenceOrigin[]>();
  for (const origin of origins) {
    const key = canonicalText(contentWithoutAxes(origin.finding));
    const existing = originsByContent.get(key);
    if (existing) existing.push(origin);
    else originsByContent.set(key, [origin]);
  }
  const survivorsByContent = new Map<string, BucketSurvivor[]>();
  for (const [findingIndex, finding] of survivingFindings.entries()) {
    const key = canonicalText(contentWithoutAxes(finding));
    const existing = survivorsByContent.get(key);
    if (existing) existing.push({ findingIndex, finding });
    else survivorsByContent.set(key, [{ findingIndex, finding }]);
  }

  const decisions = new Map<number, Pending>();
  const setExcluded = (findingIndex: number, reason: EquivalenceExclusionReason): void => {
    decisions.set(findingIndex, { kind: "excluded", excluded: { findingIndex, reason } });
  };
  for (const [contentKey, survivors] of survivorsByContent) {
    const matches = originsByContent.get(contentKey) ?? [];
    if (matches.length === 0) {
      for (const survivor of survivors) setExcluded(survivor.findingIndex, "unmatched");
      continue;
    }
    if (matches.length === 1) {
      const origin = matches[0]!;
      for (const survivor of survivors) {
        if (!sameAxes(origin.finding.axes, survivor.finding.axes)) {
          setExcluded(survivor.findingIndex, "unmatched");
          continue;
        }
        decisions.set(survivor.findingIndex, {
          kind: "candidate",
          candidate: candidateFor(survivor.findingIndex, survivor.finding, [origin.key]),
        });
      }
      continue;
    }
    const distinctOriginAxes = new Set(matches.map((origin) => origin.axis)).size === matches.length;
    if (distinctOriginAxes) {
      const cover = uniqueExactCover(matches, survivors);
      if (cover !== undefined) {
        for (const survivor of survivors) {
          const keys = cover.get(survivor.findingIndex);
          if (keys === undefined) continue;
          decisions.set(survivor.findingIndex, {
            kind: "candidate",
            candidate: candidateFor(survivor.findingIndex, survivor.finding, keys),
          });
        }
        continue;
      }
    }
    const unionAxes = sortedAxes(matches.flatMap((origin) => [...origin.finding.axes]));
    const originAxesKeys = matches.map((origin) => sortedAxes(origin.finding.axes).join(","));
    const survivorAxesKeys = survivors.map((survivor) => sortedAxes(survivor.finding.axes).join(","));
    const exactBijection =
      distinctOriginAxes &&
      new Set(originAxesKeys).size === originAxesKeys.length &&
      new Set(survivorAxesKeys).size === survivorAxesKeys.length &&
      originAxesKeys.length === survivorAxesKeys.length &&
      originAxesKeys.every((key) => survivorAxesKeys.includes(key));
    const boundToSurvivor = (origin: EquivalenceOrigin, survivor: BucketSurvivor): boolean =>
      origin.unionFindingIndex === undefined || origin.unionFindingIndex === survivor.findingIndex;
    const exactBijectionBound =
      exactBijection &&
      matches.every((origin) => {
        const survivor = survivors.find((item) => sameAxes(origin.finding.axes, item.finding.axes));
        return survivor !== undefined && boundToSurvivor(origin, survivor);
      });
    for (const survivor of survivors) {
      const finding = survivor.finding;
      // A multi-origin fallback that merges every bucket origin is only
      // unambiguous when there is exactly one survivor to own it; otherwise
      // overlapping original axes could reassign one origin to another index.
      if (
        matches.length === 1 &&
        distinctOriginAxes &&
        sameAxes(unionAxes, finding.axes) &&
        boundToSurvivor(matches[0]!, survivor)
      ) {
        const keys = matches.map((origin) => origin.key).sort(compareText);
        decisions.set(survivor.findingIndex, {
          kind: "candidate",
          candidate: candidateFor(survivor.findingIndex, finding, keys),
        });
        continue;
      }
      const fullMatches = matches.filter(
        (origin) => sameAxes(origin.finding.axes, finding.axes) && boundToSurvivor(origin, survivor),
      );
      if (exactBijectionBound && fullMatches.length === 1) {
        const origin = fullMatches[0]!;
        decisions.set(survivor.findingIndex, {
          kind: "candidate",
          candidate: candidateFor(survivor.findingIndex, finding, [origin.key]),
        });
        continue;
      }
      setExcluded(survivor.findingIndex, "ambiguous_match");
    }
  }

  const pending: Pending[] = survivingFindings.map((_, findingIndex) => decisions.get(findingIndex)!);

  const usage = new Map<string, number>();
  for (const entry of pending) {
    if (entry.kind !== "candidate") continue;
    for (const key of entry.candidate.originKeys) usage.set(key, (usage.get(key) ?? 0) + 1);
  }

  const candidates: EquivalenceCandidate[] = [];
  const excluded: EquivalenceExcludedFinding[] = [];
  for (const entry of pending) {
    if (entry.kind === "excluded") {
      excluded.push(entry.excluded);
      continue;
    }
    if (entry.candidate.originKeys.some((key) => (usage.get(key) ?? 0) > 1)) {
      excluded.push({ findingIndex: entry.candidate.findingIndex, reason: "ambiguous_origin" });
      continue;
    }
    candidates.push(entry.candidate);
  }
  return { candidates, excluded };
}

export function synthesizeEquivalenceGroup(
  members: readonly { readonly finding: EquivalenceFinding; readonly originKeys?: readonly string[] }[],
): EquivalenceSynthesisResult {
  if (members.length < 2) return { ok: false, reason: "fewer_than_two" };
  const findings = members.map((member) => member.finding);
  const first = findings[0]!;
  const key = witnessDispositionKey(first);
  if (findings.some((finding) => witnessDispositionKey(finding) !== key)) {
    return { ok: false, reason: "disposition_mismatch" };
  }

  const title = uniqueTexts(findings.map((finding) => finding.title)).join(" / ");
  const explanation = uniqueTexts(findings.map((finding) => finding.explanation)).join("\n\n");
  const action = uniqueTexts(findings.map((finding) => finding.action)).join("\n");
  if (CONTROL_PATTERN.test(title) || CONTROL_PATTERN.test(explanation) || CONTROL_PATTERN.test(action)) {
    return { ok: false, reason: "text_control" };
  }
  if (
    title.length > EQUIVALENCE_TEXT_LIMITS.title ||
    explanation.length > EQUIVALENCE_TEXT_LIMITS.explanation ||
    action.length > EQUIVALENCE_TEXT_LIMITS.action
  ) {
    return { ok: false, reason: "text_too_long" };
  }

  const axes = sortedAxes(
    members.flatMap((member) => {
      const originKeys = member.originKeys;
      return originKeys === undefined || originKeys.length === 0
        ? [...member.finding.axes]
        : originKeys.map((key) => originKeyAxis(key));
    }),
  );
  const base: EquivalenceFinding = {
    severity: first.severity,
    title,
    explanation,
    action,
    blocking: first.blocking,
    axes,
    evidence: first.evidence,
    attribution: first.attribution,
  };
  const finding: EquivalenceFinding =
    first.hostConfirmation === undefined ? base : { ...base, hostConfirmation: first.hostConfirmation };
  return { ok: true, synthesis: { finding, digest: digestJson(findingForDigest(finding)) } };
}

export function buildEquivalenceGroups(candidates: readonly EquivalenceCandidate[]): EquivalenceGrouping {
  const ordered = [...candidates].sort((left, right) => left.findingIndex - right.findingIndex);
  const categories = new Map<string, EquivalenceCandidate[]>();
  for (const candidate of ordered) {
    const key = witnessDispositionKey(candidate.finding);
    const category = categories.get(key);
    if (category) category.push(candidate);
    else categories.set(key, [candidate]);
  }

  const groups: EquivalenceGroup[] = [];
  const rejected: EquivalenceGroupRejectionEntry[] = [];
  for (const members of categories.values()) {
    const memberKeys = members.map((member) => member.memberKey);
    if (members.length < 2) {
      rejected.push({ memberKeys, reason: "single_member" });
      continue;
    }
    // Cross-axis eligibility is decided by the actual submitting origins, not
    // by an axis label a finding carries in its payload.
    const axes = sortedAxes(members.flatMap((member) => member.originKeys.map((key) => originKeyAxis(key))));
    if (axes.length < 2) {
      rejected.push({ memberKeys, reason: "single_axis" });
      continue;
    }
    const uniqueClaims = new Set(
      members.map((member) =>
        canonicalText({
          title: member.finding.title,
          explanation: member.finding.explanation,
          action: member.finding.action,
        }),
      ),
    );
    if (uniqueClaims.size <= 1) {
      rejected.push({ memberKeys, reason: "identical_claims" });
      continue;
    }
    const synthesisResult = synthesizeEquivalenceGroup(members);
    if (!synthesisResult.ok) {
      let reason: EquivalenceGroupRejection = "single_member";
      if (synthesisResult.reason === "text_too_long") reason = "text_too_long";
      else if (synthesisResult.reason === "text_control") reason = "text_control";
      rejected.push({ memberKeys, reason });
      continue;
    }
    const synthesis = synthesisResult.synthesis;
    const groupId = `equivalence-group:${digestJson({ memberKeys, synthesisDigest: synthesis.digest })}`;
    const first = members[0]!;
    groups.push({
      groupId,
      memberKeys,
      members,
      synthesis,
      severity: first.finding.severity,
      blocking: first.finding.blocking,
      axes,
      firstFindingIndex: first.findingIndex,
    });
  }
  return { groups, rejected };
}

const SEVERITY_ORDER: Readonly<Record<EquivalenceFinding["severity"], number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export function selectEquivalencePlan(
  groups: readonly EquivalenceGroup[],
  options: { readonly remainingSteeringTurns: number },
): EquivalencePlan {
  const ordered = [...groups].sort((left, right) => {
    if (left.blocking !== right.blocking) return left.blocking ? -1 : 1;
    const severityDiff = SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
    if (severityDiff !== 0) return severityDiff;
    if (left.firstFindingIndex !== right.firstFindingIndex) {
      return left.firstFindingIndex - right.firstFindingIndex;
    }
    return compareText(left.groupId, right.groupId);
  });

  if (options.remainingSteeringTurns <= 0) {
    return {
      pairs: [],
      skipped: ordered.map((group) => ({ groupId: group.groupId, reason: "steering" })),
      batchCount: 0,
    };
  }

  const pairs: EquivalencePair[] = [];
  const skipped: { readonly groupId: string; readonly reason: EquivalencePlanSkipReason }[] = [];
  let plannedTasks = 0;
  for (const group of ordered) {
    if (group.members.length > EQUIVALENCE_MAX_GROUP_MEMBERS) {
      skipped.push({ groupId: group.groupId, reason: "group_size" });
      continue;
    }
    const needed = group.members.length - 1;
    if (plannedTasks + needed > EQUIVALENCE_MAX_EXTRA_TASKS) {
      skipped.push({ groupId: group.groupId, reason: "budget" });
      continue;
    }
    const representativeKey = group.memberKeys[0] ?? group.members[0]!.memberKey;
    for (let index = 1; index < group.members.length; index += 1) {
      const member = group.members[index]!;
      const pairIndex = index;
      pairs.push({
        pairId: `equivalence-pair:${group.groupId}:${pairIndex}`,
        groupId: group.groupId,
        pairIndex,
        representativeKey,
        memberKey: member.memberKey,
      });
    }
    plannedTasks += needed;
  }
  return { pairs, skipped, batchCount: pairs.length > 0 ? 1 : 0 };
}

function groupForDigest(group: EquivalenceGroup) {
  return {
    groupId: group.groupId,
    memberKeys: [...group.memberKeys],
    members: group.members.map((member) => ({
      findingIndex: member.findingIndex,
      originKeys: [...member.originKeys],
      memberKey: member.memberKey,
      finding: findingForDigest(member.finding),
    })),
    synthesis: {
      digest: group.synthesis.digest,
      finding: findingForDigest(group.synthesis.finding),
    },
    severity: group.severity,
    blocking: group.blocking,
    axes: [...group.axes],
    firstFindingIndex: group.firstFindingIndex,
  };
}

function planForDigest(plan: EquivalencePlan) {
  return {
    pairs: plan.pairs.map((pair) => ({
      pairId: pair.pairId,
      groupId: pair.groupId,
      pairIndex: pair.pairIndex,
      representativeKey: pair.representativeKey,
      memberKey: pair.memberKey,
    })),
    skipped: plan.skipped.map((entry) => ({ groupId: entry.groupId, reason: entry.reason })),
    batchCount: plan.batchCount,
  };
}

export function freezeEquivalenceSnapshot(input: FreezeEquivalenceSnapshotInput): EquivalenceSnapshot {
  const groupIds: string[] = [];
  for (const pair of input.plan.pairs) {
    if (!groupIds.includes(pair.groupId)) groupIds.push(pair.groupId);
  }
  const hostFindings = input.hostFindings.map(copyFinding);
  const snapshotDigest = digestJson({
    headSha: input.headSha,
    baseSha: input.baseSha,
    hostFindings: hostFindings.map(findingForDigest),
    origins: input.origins.map((origin) => ({
      key: origin.key,
      axis: origin.axis,
      ordinal: origin.ordinal,
      finding: normalizedFindingWithoutHost(origin.finding),
      digest: origin.digest,
    })),
    groups: input.groups.map(groupForDigest),
    plan: planForDigest(input.plan),
  });
  const groupsById = new Map(input.groups.map((group) => [group.groupId, group] as const));
  const pairs: EquivalencePairAssignment[] = input.plan.pairs.map((pair) => {
    const group = groupsById.get(pair.groupId);
    const synthesisDigest = group === undefined ? null : group.synthesis.digest;
    return {
      ...pair,
      assignment: digestJson({
        snapshotDigest,
        pairId: pair.pairId,
        groupId: pair.groupId,
        pairIndex: pair.pairIndex,
        representativeKey: pair.representativeKey,
        memberKey: pair.memberKey,
        synthesisDigest,
      }),
    };
  });
  return {
    snapshotDigest,
    modelText: input.modelText,
    hostFindings,
    pairs,
    groupIds,
  };
}

export function equivalenceModelResponseMatches(
  snapshot: EquivalenceSnapshot,
  resubmitted: string | undefined,
): boolean {
  return typeof resubmitted === "string" && snapshot.modelText === resubmitted;
}

function placeholderText(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  return trimmed.length <= 500 && PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function evidenceHasPlaceholder(values: readonly unknown[]): boolean {
  for (const value of values) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    for (const key of ["revision", "path", "quote"] as const) {
      const field = record[key];
      if (typeof field === "string" && placeholderText(field)) return true;
    }
  }
  return false;
}

function validRepositoryPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let path = value;
  while (path.startsWith("./")) path = path.slice(2);
  if (!path || path.length > 512 || !path.trim() || CONTROL_PATTERN.test(path)) return undefined;
  if (path.startsWith("/") || /[\r\n\\:]/.test(path)) return undefined;
  if (path.split("/").some((part) => !part || part === "." || part === "..")) return undefined;
  return path;
}

function normalizeIndependentEvidence(value: unknown): AttributionIndependentEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = ["revision", "path", "startLine", "endLine", "quote"] as const;
  if (Object.keys(record).length !== keys.length || !keys.every((key) => Object.hasOwn(record, key))) {
    return undefined;
  }
  const revision = record.revision;
  if (revision !== "head" && revision !== "base" && revision !== "mergeBase") return undefined;
  const path = validRepositoryPath(record.path);
  if (path === undefined) return undefined;
  const startLineValue = record.startLine;
  const endLineValue = record.endLine;
  if (!Number.isSafeInteger(startLineValue) || !Number.isSafeInteger(endLineValue)) return undefined;
  const startLine = startLineValue as number;
  const endLine = endLineValue as number;
  if (startLine < 1 || endLine < startLine || endLine - startLine > 100) return undefined;
  const quote = record.quote;
  if (
    typeof quote !== "string" ||
    quote.length === 0 ||
    quote.length > 2_048 ||
    !quote.trim() ||
    CONTROL_PATTERN.test(quote)
  ) {
    return undefined;
  }
  return { revision, path, startLine, endLine, quote };
}

function normalizeEvidenceList(values: readonly unknown[]): readonly AttributionIndependentEvidence[] | undefined {
  if (values.length < 1 || values.length > 4) return undefined;
  const evidence: AttributionIndependentEvidence[] = [];
  for (const value of values) {
    const normalized = normalizeIndependentEvidence(value);
    if (normalized === undefined) return undefined;
    evidence.push(normalized);
  }
  return evidence;
}

const PROOF_KEYS = [
  "snapshotDigest",
  "pairId",
  "assignment",
  "sameRootCause",
  "sameImpact",
  "sameFix",
  "preservesClaims",
  "evidence",
] as const;

export function validateEquivalenceFreshProof(
  raw: unknown,
  expected: EquivalenceProofExpectation,
  verifyCitations: EquivalenceCitationVerifier,
): EquivalenceProofResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "format" };
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== PROOF_KEYS.length || !PROOF_KEYS.every((key) => Object.hasOwn(record, key))) {
    return { ok: false, reason: "format" };
  }

  const snapshotDigest = record.snapshotDigest;
  const pairId = record.pairId;
  const assignment = record.assignment;
  const sameRootCause = record.sameRootCause;
  const sameImpact = record.sameImpact;
  const sameFix = record.sameFix;
  const preservesClaims = record.preservesClaims;
  const evidenceValue = record.evidence;
  if (
    typeof snapshotDigest !== "string" ||
    typeof pairId !== "string" ||
    typeof assignment !== "string" ||
    typeof sameRootCause !== "boolean" ||
    typeof sameImpact !== "boolean" ||
    typeof sameFix !== "boolean" ||
    typeof preservesClaims !== "boolean" ||
    !Array.isArray(evidenceValue)
  ) {
    return { ok: false, reason: "format" };
  }

  const evidenceValues: readonly unknown[] = evidenceValue;
  if (
    placeholderText(snapshotDigest) ||
    placeholderText(pairId) ||
    placeholderText(assignment) ||
    evidenceHasPlaceholder(evidenceValues)
  ) {
    return { ok: false, reason: "placeholder" };
  }
  if (snapshotDigest !== expected.snapshotDigest) return { ok: false, reason: "snapshot_mismatch" };
  if (pairId !== expected.pairId) return { ok: false, reason: "pair_mismatch" };
  if (assignment !== expected.assignment) return { ok: false, reason: "digest_mismatch" };
  if (!sameRootCause || !sameImpact || !sameFix || !preservesClaims) {
    return { ok: false, reason: "field_false" };
  }
  const evidence = normalizeEvidenceList(evidenceValues);
  if (evidence === undefined) return { ok: false, reason: "evidence_invalid" };
  if (!verifyCitations(evidence)) return { ok: false, reason: "citations_unverified" };
  return {
    ok: true,
    proof: {
      snapshotDigest,
      pairId,
      assignment,
      sameRootCause: true,
      sameImpact: true,
      sameFix: true,
      preservesClaims: true,
      evidence,
    },
  };
}

export function confirmEquivalenceProofs(
  snapshot: EquivalenceSnapshot,
  rawProofs: readonly unknown[],
  verifyCitations: EquivalenceCitationVerifier,
): EquivalenceConfirmation {
  const knownPairIds = new Set(snapshot.pairs.map((pair) => pair.pairId));
  const byPairId = new Map<string, unknown[]>();
  const rejections: EquivalenceConfirmationRejection[] = [];

  for (const raw of rawProofs) {
    const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
    const pairId = record && typeof record.pairId === "string" ? record.pairId : undefined;
    if (pairId === undefined || !knownPairIds.has(pairId)) {
      rejections.push({ pairId: pairId ?? "", groupId: "", reason: "unexpected" });
      continue;
    }
    const existing = byPairId.get(pairId);
    if (existing) existing.push(raw);
    else byPairId.set(pairId, [raw]);
  }

  for (const pair of snapshot.pairs) {
    const raws = byPairId.get(pair.pairId) ?? [];
    if (raws.length === 0) {
      rejections.push({ pairId: pair.pairId, groupId: pair.groupId, reason: "missing" });
      continue;
    }
    if (raws.length > 1) {
      rejections.push({ pairId: pair.pairId, groupId: pair.groupId, reason: "duplicate" });
      continue;
    }
    const result = validateEquivalenceFreshProof(
      raws[0],
      {
        snapshotDigest: snapshot.snapshotDigest,
        pairId: pair.pairId,
        assignment: pair.assignment,
      },
      verifyCitations,
    );
    if (!result.ok) {
      rejections.push({ pairId: pair.pairId, groupId: pair.groupId, reason: result.reason });
    }
  }

  const confirmed = snapshot.pairs.length > 0 && rejections.length === 0;
  return {
    confirmed,
    confirmedGroupIds: confirmed ? [...snapshot.groupIds] : [],
    rejections,
  };
}

function unchangedReplacement(
  hostFindings: readonly EquivalenceFinding[],
  fallback: EquivalenceReplacementFallback,
): EquivalenceReplacement {
  return {
    replaced: false,
    fallback,
    findings: hostFindings,
    mapping: hostFindings.map((_, index) => ({
      kind: "unchanged",
      outputIndex: index,
      originalIndices: [index],
      memberKeys: [],
    })),
  };
}

function sameFinding(left: EquivalenceFinding, right: EquivalenceFinding): boolean {
  return canonicalText(findingForDigest(left)) === canonicalText(findingForDigest(right));
}

function sameSynthesis(left: EquivalenceSynthesis, right: EquivalenceSynthesis): boolean {
  return (
    left.digest === right.digest &&
    canonicalText(findingForDigest(left.finding)) === canonicalText(findingForDigest(right.finding))
  );
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function applyEquivalenceConfirmation(
  snapshot: EquivalenceSnapshot,
  groups: readonly EquivalenceGroup[],
  confirmation: EquivalenceConfirmation,
): EquivalenceReplacement {
  if (!confirmation.confirmed) return unchangedReplacement(snapshot.hostFindings, "not_confirmed");
  if (!sameStringList(confirmation.confirmedGroupIds, snapshot.groupIds)) {
    return unchangedReplacement(snapshot.hostFindings, "confirmation_mismatch");
  }

  const groupsById = new Map(groups.map((group) => [group.groupId, group] as const));
  const selectedGroups: EquivalenceGroup[] = [];
  const usedOrigins = new Set<number>();
  for (const groupId of snapshot.groupIds) {
    const group = groupsById.get(groupId);
    if (group === undefined) return unchangedReplacement(snapshot.hostFindings, "snapshot_mismatch");
    if (group.members.length < 2 || group.memberKeys.length !== group.members.length) {
      return unchangedReplacement(snapshot.hostFindings, "snapshot_mismatch");
    }
    for (const [index, member] of group.members.entries()) {
      if (group.memberKeys[index] !== member.memberKey) {
        return unchangedReplacement(snapshot.hostFindings, "snapshot_mismatch");
      }
    }
    const recomputed = synthesizeEquivalenceGroup(group.members);
    if (!recomputed.ok || !sameSynthesis(recomputed.synthesis, group.synthesis)) {
      return unchangedReplacement(snapshot.hostFindings, "snapshot_mismatch");
    }
    for (const member of group.members) {
      const index = member.findingIndex;
      if (!Number.isSafeInteger(index) || index < 0 || index >= snapshot.hostFindings.length) {
        return unchangedReplacement(snapshot.hostFindings, "snapshot_mismatch");
      }
      if (usedOrigins.has(index)) return unchangedReplacement(snapshot.hostFindings, "snapshot_mismatch");
      usedOrigins.add(index);
      if (!sameFinding(member.finding, snapshot.hostFindings[index]!)) {
        return unchangedReplacement(snapshot.hostFindings, "snapshot_mismatch");
      }
    }
    selectedGroups.push(group);
  }
  if (selectedGroups.length === 0) return unchangedReplacement(snapshot.hostFindings, "not_confirmed");

  const groupByIndex = new Map<number, EquivalenceGroup>();
  for (const group of selectedGroups) {
    for (const member of group.members) groupByIndex.set(member.findingIndex, group);
  }
  const findings: EquivalenceFinding[] = [];
  const mapping: EquivalenceOutputMapping[] = [];
  for (let index = 0; index < snapshot.hostFindings.length; index += 1) {
    const group = groupByIndex.get(index);
    if (group === undefined) {
      const outputIndex = findings.length;
      findings.push(snapshot.hostFindings[index]!);
      mapping.push({
        kind: "unchanged",
        outputIndex,
        originalIndices: [index],
        memberKeys: [],
      });
      continue;
    }
    const originalIndices = group.members.map((member) => member.findingIndex).sort((left, right) => left - right);
    const firstIndex = originalIndices[0]!;
    if (index !== firstIndex) continue;
    const outputIndex = findings.length;
    findings.push(group.synthesis.finding);
    mapping.push({
      kind: "synthesized",
      outputIndex,
      originalIndices,
      memberKeys: [...group.memberKeys],
    });
  }
  return { replaced: true, fallback: null, findings, mapping };
}

export interface EquivalenceOptionalCutoffInput {
  readonly deadlineAt: number;
  readonly now: number;
  readonly reserveMs: number;
  readonly minimumStartMs: number;
}

export interface EquivalenceOptionalCutoff {
  readonly cutoffAt: number;
  readonly startable: boolean;
}

/**
 * The local window for optional equivalence work: the host's outer deadline is
 * never extended, and the batch is not started unless at least `minimumStartMs`
 * of work fits before the reserve for terminal handoff and disposal.
 */
export function equivalenceOptionalCutoff(input: EquivalenceOptionalCutoffInput): EquivalenceOptionalCutoff {
  const cutoffAt = input.deadlineAt - input.reserveMs;
  return {
    cutoffAt,
    startable: input.now < cutoffAt && input.now + input.minimumStartMs <= cutoffAt,
  };
}
