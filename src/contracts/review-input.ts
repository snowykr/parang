import { canonicalJsonSha256, type JsonValue } from "./canonical.js";
import { parseBoundedText, parseClosedObject, parseHex, parseInteger, parseReviewInput, parseTimestamp, parseUuid, requiredField, type BoundedText, type Hex, type ReviewInput as BaseReviewInput, type Timestamp, type Uuid } from "./schemas.js";

export type ReviewInputV1 = BaseReviewInput & Readonly<{ schemaVersion: 1; inputDigest: Hex; reviewPolicyId?: Hex; reviewConfigId?: Hex; untrustedPullRequestText?: UntrustedPullRequestTextV1 }>;
export type ReviewInputBaseV1 = BaseReviewInput & Readonly<{ schemaVersion: 1; reviewPolicyId?: Hex; reviewConfigId?: Hex; untrustedPullRequestText?: UntrustedPullRequestTextV1 }>;

function reviewInputJson(input: Omit<ReviewInputV1, "inputDigest">): JsonValue {
  return {
    schemaVersion: input.schemaVersion,
    repository: { owner: input.repository.owner, name: input.repository.name },
    pullRequestNumber: input.pullRequestNumber,
    headSha: input.headSha,
    baseSha: input.baseSha,
    requestedAt: input.requestedAt,
    perspectives: input.perspectives,
    ...(input.reviewPolicyId === undefined ? {} : { reviewPolicyId: input.reviewPolicyId }),
    ...(input.reviewConfigId === undefined ? {} : { reviewConfigId: input.reviewConfigId }),
    ...(input.untrustedPullRequestText === undefined ? {} : { untrustedPullRequestText: input.untrustedPullRequestText }),
  };
}

/** Parses unsigned canonical review-input content before its digest is computed. */
export function parseReviewInputBaseV1(value: unknown): ReviewInputBaseV1 {
  const source = parseClosedObject(value, "reviewInput", ["schemaVersion", "repository", "pullRequestNumber", "headSha", "baseSha", "requestedAt", "perspectives", "reviewPolicyId", "reviewConfigId", "untrustedPullRequestText"]);
  if (requiredField(source, "schemaVersion", "reviewInput") !== 1) throw new TypeError("reviewInput.schemaVersion: must be 1");
  return {
    schemaVersion: 1,
    ...parseReviewInput({ repository: requiredField(source, "repository", "reviewInput"), pullRequestNumber: requiredField(source, "pullRequestNumber", "reviewInput"), headSha: requiredField(source, "headSha", "reviewInput"), baseSha: requiredField(source, "baseSha", "reviewInput"), requestedAt: requiredField(source, "requestedAt", "reviewInput"), perspectives: requiredField(source, "perspectives", "reviewInput") }),
    ...(Object.hasOwn(source, "reviewPolicyId") ? { reviewPolicyId: parseHex(source.reviewPolicyId, 64, 64) } : {}),
    ...(Object.hasOwn(source, "reviewConfigId") ? { reviewConfigId: parseHex(source.reviewConfigId, 64, 64) } : {}),
    ...(Object.hasOwn(source, "untrustedPullRequestText") ? { untrustedPullRequestText: parseUntrustedPullRequestTextV1(source.untrustedPullRequestText) } : {}),
  };
}

export function parseReviewInputV1(value: unknown): ReviewInputV1 {
  const source = parseClosedObject(value, "reviewInput", ["schemaVersion", "repository", "pullRequestNumber", "headSha", "baseSha", "requestedAt", "perspectives", "reviewPolicyId", "reviewConfigId", "untrustedPullRequestText", "inputDigest"]);
  const inputDigest = parseHex(requiredField(source, "inputDigest", "reviewInput"), 64, 64);
  const { inputDigest: _ignored, ...baseSource } = source;
  const parsed = parseReviewInputBaseV1(baseSource);
  if (inputDigest !== reviewInputDigest(parsed)) throw new TypeError("reviewInput.inputDigest: does not match canonical content");
  return { ...parsed, inputDigest };
}

export function reviewInputDigest(input: Omit<ReviewInputV1, "inputDigest">): Hex {
  return canonicalJsonSha256(reviewInputJson(input)) as Hex;
}

export type EvidenceKind = "file" | "diff" | "ci" | "context" | "policy" | "protection";
export type EvidenceV1 = Readonly<{ evidenceId: Uuid; kind: EvidenceKind; entryId: Uuid; digest: Hex; byteStart?: number; byteEnd?: number; lineStart?: number; lineEnd?: number; verifiedAt: Timestamp }>;
const evidenceKinds = ["file", "diff", "ci", "context", "policy", "protection"] as const;

function parseEvidenceKind(value: unknown): EvidenceKind {
  if (typeof value !== "string" || !(evidenceKinds as readonly string[]).includes(value)) throw new TypeError("evidence.kind: is invalid");
  return value as EvidenceKind;
}

function optionalUint(source: Record<string, unknown>, name: string): number | undefined {
  return Object.hasOwn(source, name) ? parseInteger(source[name], `evidence.${name}`, 0) : undefined;
}

/** Parses evidence references; bundle membership and kind matching are checked by validateEvidence. */
export function parseEvidenceV1(value: unknown): EvidenceV1 {
  const source = parseClosedObject(value, "evidence", ["evidenceId", "kind", "entryId", "digest", "byteStart", "byteEnd", "lineStart", "lineEnd", "verifiedAt"]);
  const byteStart = optionalUint(source, "byteStart");
  const byteEnd = optionalUint(source, "byteEnd");
  const lineStart = optionalUint(source, "lineStart");
  const lineEnd = optionalUint(source, "lineEnd");
  if ((byteStart === undefined) !== (byteEnd === undefined) || (byteStart !== undefined && byteEnd! <= byteStart)) throw new TypeError("evidence: byte range is invalid");
  if ((lineStart === undefined) !== (lineEnd === undefined) || (lineStart !== undefined && (lineStart < 1 || lineEnd! < lineStart))) throw new TypeError("evidence: line range is invalid");
  return { evidenceId: parseUuid(requiredField(source, "evidenceId", "evidence")), kind: parseEvidenceKind(requiredField(source, "kind", "evidence")), entryId: parseUuid(requiredField(source, "entryId", "evidence")), digest: parseHex(requiredField(source, "digest", "evidence"), 64, 64), ...(byteStart === undefined ? {} : { byteStart, byteEnd: byteEnd! }), ...(lineStart === undefined ? {} : { lineStart, lineEnd: lineEnd! }), verifiedAt: parseTimestamp(requiredField(source, "verifiedAt", "evidence")) };
}

export type UntrustedPullRequestTextV1 = Readonly<{ title: BoundedText<1024>; body: BoundedText<100000>; commitMessages: readonly BoundedText<10000>[] }>;
export function parseUntrustedPullRequestTextV1(value: unknown): UntrustedPullRequestTextV1 {
  const source = parseClosedObject(value, "untrusted", ["title", "body", "commitMessages"]);
  const commitMessages = requiredField(source, "commitMessages", "untrusted");
  if (!Array.isArray(commitMessages)) throw new TypeError("untrusted.commitMessages: must be an array");
  return { title: parseBoundedText(requiredField(source, "title", "untrusted"), 1024), body: parseBoundedText(requiredField(source, "body", "untrusted"), 100000, 0), commitMessages: commitMessages.map((message) => parseBoundedText(message, 10000)) };
}
