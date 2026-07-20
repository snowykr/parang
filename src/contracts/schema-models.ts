import {
  parseArray, parseBoundedText, parseClosedObject as closedObject, parseHex,
  parseInteger as integer, parseString as string, parseTimestamp, parseUuid,
  requiredField as required, type BoundedText, type Hex, type Parser,
  type Timestamp, type ToolErrorCode, type Uuid,
} from "./schema-primitives.js";

/** Maximum accepted findings or dispositions per review-wide model response. */
export const MAX_REVIEW_WIDE_ITEMS = 50;
function boundedArray<T>(value: unknown, path: string, parser: Parser<T>): readonly T[] {
  const values = parseArray(value, path, parser);
  if (values.length > MAX_REVIEW_WIDE_ITEMS) invalid(path, `must contain at most ${MAX_REVIEW_WIDE_ITEMS} items`);
  return values;
}
function invalid(path: string, message: string): never { throw new TypeError(`${path}: ${message}`); }

const verdicts = ["OWNER_CONFIRMATION_REQUIRED", "REQUEST_CHANGES", "MERGE_READY"] as const;
export type Verdict = (typeof verdicts)[number];
export const parseVerdict: Parser<Verdict> = (value) => {
  if (typeof value !== "string" || !(verdicts as readonly string[]).includes(value)) invalid("verdict", "is invalid");
  return value as Verdict;
};

const ciStatuses = ["PENDING", "QUEUED", "FAILED", "CANCELLED", "TIMED_OUT", "UNKNOWN", "UNCONFIGURED", "PASSED"] as const;
export type CiStatus = (typeof ciStatuses)[number];
export const parseCiStatus: Parser<CiStatus> = (value) => {
  if (typeof value !== "string" || !(ciStatuses as readonly string[]).includes(value)) invalid("ciStatus", "is invalid");
  return value as CiStatus;
};

const severities = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export type FindingSeverity = (typeof severities)[number];
export type FindingRange = Readonly<{ start: number; end: number }>;
export type Finding = Readonly<{ id: Uuid; claim: BoundedText<160>; description: BoundedText<4000>; severity: FindingSeverity; path: BoundedText<1024>; range: FindingRange; evidence: readonly BoundedText<2000>[]; impact: BoundedText<2000>; requiredFix: BoundedText<4000> }>;
export const parseFinding: Parser<Finding> = (value) => {
  const source = closedObject(value, "finding", ["id", "claim", "description", "severity", "path", "range", "evidence", "impact", "requiredFix"]);
  const severity = required(source, "severity", "finding");
  if (typeof severity !== "string" || !(severities as readonly string[]).includes(severity)) invalid("finding.severity", "is invalid");
  const range = closedObject(required(source, "range", "finding"), "finding.range", ["start", "end"]);
  const start = integer(required(range, "start", "finding.range"), "finding.range.start", 1);
  return {
    id: parseUuid(required(source, "id", "finding")), claim: parseBoundedText(required(source, "claim", "finding"), 160),
    description: parseBoundedText(required(source, "description", "finding"), 4000), severity: severity as FindingSeverity,
    path: parseBoundedText(required(source, "path", "finding"), 1024),
    range: { start, end: integer(required(range, "end", "finding.range"), "finding.range.end", start) },
    evidence: parseArray(required(source, "evidence", "finding"), "finding.evidence", (item) => parseBoundedText(item, 2000)),
    impact: parseBoundedText(required(source, "impact", "finding"), 2000), requiredFix: parseBoundedText(required(source, "requiredFix", "finding"), 4000),
  };
};

export type ToolError = Readonly<{ code: ToolErrorCode; message: BoundedText<2000>; retryable: boolean }>;
export const parseToolError: Parser<ToolError> = (value) => {
  const source = closedObject(value, "toolError", ["code", "message", "retryable"]);
  const code = string(required(source, "code", "toolError"), "toolError.code");
  if (!/^[A-Z][A-Z0-9_]*$/.test(code)) invalid("toolError.code", "must be uppercase snake case");
  const retryable = required(source, "retryable", "toolError");
  if (typeof retryable !== "boolean") invalid("toolError.retryable", "must be boolean");
  return { code: code as ToolErrorCode, message: parseBoundedText(required(source, "message", "toolError"), 2000), retryable };
};

export type Applicability = Readonly<{ applicable: boolean; reason?: BoundedText<1000> }>;
export const parseApplicability: Parser<Applicability> = (value) => {
  const source = closedObject(value, "applicability", ["applicable", "reason"]);
  const applicable = required(source, "applicable", "applicability");
  if (typeof applicable !== "boolean") invalid("applicability.applicable", "must be boolean");
  const hasReason = Object.hasOwn(source, "reason");
  if (applicable && hasReason) invalid("applicability.reason", "is only allowed when not applicable");
  if (!applicable && !hasReason) invalid("applicability.reason", "is required when not applicable");
  return hasReason ? { applicable, reason: parseBoundedText(source.reason, 1000) } : { applicable };
};

export type PerspectiveResult = Readonly<{ perspective: BoundedText<100>; applicability: Applicability; findings: readonly Finding[]; toolErrors: readonly ToolError[] }>;
export const parsePerspectiveResult: Parser<PerspectiveResult> = (value) => {
  const source = closedObject(value, "perspectiveResult", ["perspective", "applicability", "findings", "toolErrors"]);
  return {
    perspective: parseBoundedText(required(source, "perspective", "perspectiveResult"), 100),
    applicability: parseApplicability(required(source, "applicability", "perspectiveResult")),
    findings: parseArray(required(source, "findings", "perspectiveResult"), "perspectiveResult.findings", parseFinding),
    toolErrors: parseArray(required(source, "toolErrors", "perspectiveResult"), "perspectiveResult.toolErrors", parseToolError),
  };
};

export type ReviewInput = Readonly<{ repository: Readonly<{ owner: BoundedText<100>; name: BoundedText<100> }>; pullRequestNumber: number; headSha: Hex; baseSha: Hex; requestedAt: Timestamp; perspectives: readonly BoundedText<100>[] }>;
export function parseCommitSha(value: unknown): Hex {
  const sha = parseHex(value, 40, 64);
  if (sha.length !== 40 && sha.length !== 64) invalid("commitSha", "must be a full SHA-1 or SHA-256 digest");
  return sha;
}
export const parseReviewInput: Parser<ReviewInput> = (value) => {
  const source = closedObject(value, "reviewInput", ["repository", "pullRequestNumber", "headSha", "baseSha", "requestedAt", "perspectives"]);
  const repository = closedObject(required(source, "repository", "reviewInput"), "reviewInput.repository", ["owner", "name"]);
  return {
    repository: { owner: parseBoundedText(required(repository, "owner", "reviewInput.repository"), 100), name: parseBoundedText(required(repository, "name", "reviewInput.repository"), 100) },
    pullRequestNumber: integer(required(source, "pullRequestNumber", "reviewInput"), "reviewInput.pullRequestNumber", 1),
    headSha: parseCommitSha(required(source, "headSha", "reviewInput")), baseSha: parseCommitSha(required(source, "baseSha", "reviewInput")),
    requestedAt: parseTimestamp(required(source, "requestedAt", "reviewInput")),
    perspectives: parseArray(required(source, "perspectives", "reviewInput"), "reviewInput.perspectives", (item) => parseBoundedText(item, 100)),
  };
};

const priorities = ["P0", "P1", "P2", "P3"] as const;
export type Priority = (typeof priorities)[number];
export type Completion = "COMPLETE" | "INCONCLUSIVE";
export type Disposition = "CONFIRM" | "REJECT" | "DUPLICATE" | "CHANGE_PRIORITY";
export type PrimaryPerspectiveId = "P1" | "P2" | "P3" | "P4" | "P5";
export type ReviewFinding = Readonly<{ id: Uuid; claim: BoundedText<160>; description: BoundedText<4000>; path: BoundedText<1024>; range: FindingRange; evidence: readonly BoundedText<2000>[]; impact: BoundedText<2000>; requiredFix: BoundedText<4000>; priority: Priority; confidence: number; evidenceIds: readonly BoundedText<200>[]; rawProvenance?: readonly BoundedText<200>[] }>;
export type ChallengeDisposition = Readonly<{ candidateId: Uuid; disposition: Disposition; confidence: number; duplicateOf: Uuid | null; oldPriority: Priority | null; newPriority: Priority | null; rationale: BoundedText<4000>; evidenceIds: readonly BoundedText<200>[]; rawProvenance?: readonly BoundedText<200>[] }>;
export type PrimaryPerspectiveOutput = Readonly<{ kind: "primary"; perspectiveId: PrimaryPerspectiveId; completion: Completion; findings: readonly ReviewFinding[]; limitations: readonly BoundedText<2000>[] }>;
export type ChallengerOneOutput = Readonly<{ kind: "challenger1"; results: readonly ChallengeDisposition[]; missedFindings: readonly ReviewFinding[] }>;
export type ChallengerTwoOutput = Readonly<{ kind: "challenger2"; result: ChallengeDisposition }>;
export type SynthesizerOutput = Readonly<{ kind: "synthesizer"; summary: BoundedText<4000>; limitations: readonly BoundedText<2000>[] }>;
export type ReviewModelOutput = PrimaryPerspectiveOutput | ChallengerOneOutput | ChallengerTwoOutput | SynthesizerOutput;

function enumValue<T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== "string" || !values.includes(value as T)) invalid(path, "is invalid");
  return value as T;
}
function probability(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) invalid(path, "must be finite and between 0 and 1");
  return value;
}
function optionalTextArray(source: Record<string, unknown>, key: string, path: string): readonly BoundedText<200>[] | undefined {
  return Object.hasOwn(source, key) ? parseArray(source[key], `${path}.${key}`, (item) => parseBoundedText(item, 200)) : undefined;
}
export const parseReviewFinding: Parser<ReviewFinding> = (value) => {
  const source = closedObject(value, "reviewFinding", ["id", "claim", "description", "path", "range", "evidence", "impact", "requiredFix", "priority", "confidence", "evidenceIds", "rawProvenance"]);
  const range = closedObject(required(source, "range", "reviewFinding"), "reviewFinding.range", ["start", "end"]);
  const start = integer(required(range, "start", "reviewFinding.range"), "reviewFinding.range.start", 1);
  const evidenceIds = parseArray(required(source, "evidenceIds", "reviewFinding"), "reviewFinding.evidenceIds", (item) => parseBoundedText(item, 200));
  if (new Set(evidenceIds).size !== evidenceIds.length) invalid("reviewFinding.evidenceIds", "contains duplicate IDs");
  const rawProvenance = optionalTextArray(source, "rawProvenance", "reviewFinding");
  if (rawProvenance && new Set(rawProvenance).size !== rawProvenance.length) invalid("reviewFinding.rawProvenance", "contains duplicate IDs");
  return {
    id: parseUuid(required(source, "id", "reviewFinding")), claim: parseBoundedText(required(source, "claim", "reviewFinding"), 160),
    description: parseBoundedText(required(source, "description", "reviewFinding"), 4000), path: parseBoundedText(required(source, "path", "reviewFinding"), 1024),
    range: { start, end: integer(required(range, "end", "reviewFinding.range"), "reviewFinding.range.end", start) },
    evidence: parseArray(required(source, "evidence", "reviewFinding"), "reviewFinding.evidence", (item) => parseBoundedText(item, 2000)),
    impact: parseBoundedText(required(source, "impact", "reviewFinding"), 2000), requiredFix: parseBoundedText(required(source, "requiredFix", "reviewFinding"), 4000),
    priority: enumValue(required(source, "priority", "reviewFinding"), "reviewFinding.priority", priorities), confidence: probability(required(source, "confidence", "reviewFinding"), "reviewFinding.confidence"), evidenceIds,
    ...(rawProvenance ? { rawProvenance } : {}),
  };
};
export const parseChallengeDisposition: Parser<ChallengeDisposition> = (value) => {
  const source = closedObject(value, "challengeDisposition", ["candidateId", "disposition", "confidence", "duplicateOf", "oldPriority", "newPriority", "rationale", "evidenceIds", "rawProvenance"]);
  const disposition = enumValue(required(source, "disposition", "challengeDisposition"), "challengeDisposition.disposition", ["CONFIRM", "REJECT", "DUPLICATE", "CHANGE_PRIORITY"] as const);
  const duplicateOf = required(source, "duplicateOf", "challengeDisposition") === null ? null : parseUuid(source.duplicateOf);
  const oldPriority = required(source, "oldPriority", "challengeDisposition") === null ? null : enumValue(source.oldPriority, "challengeDisposition.oldPriority", priorities);
  const newPriority = required(source, "newPriority", "challengeDisposition") === null ? null : enumValue(source.newPriority, "challengeDisposition.newPriority", priorities);
  if ((disposition === "CONFIRM" || disposition === "REJECT") && (duplicateOf !== null || oldPriority !== null || newPriority !== null) || (disposition === "DUPLICATE" && (duplicateOf === null || oldPriority !== null || newPriority !== null)) || (disposition === "CHANGE_PRIORITY" && (duplicateOf !== null || oldPriority === null || newPriority === null || oldPriority === newPriority))) invalid("challengeDisposition", "has inconsistent disposition metadata");
  const evidenceIds = parseArray(required(source, "evidenceIds", "challengeDisposition"), "challengeDisposition.evidenceIds", (item) => parseBoundedText(item, 200));
  if (new Set(evidenceIds).size !== evidenceIds.length) invalid("challengeDisposition.evidenceIds", "contains duplicate IDs");
  const rawProvenance = optionalTextArray(source, "rawProvenance", "challengeDisposition");
  if (rawProvenance && new Set(rawProvenance).size !== rawProvenance.length) invalid("challengeDisposition.rawProvenance", "contains duplicate IDs");
  return { candidateId: parseUuid(required(source, "candidateId", "challengeDisposition")), disposition, confidence: probability(required(source, "confidence", "challengeDisposition"), "challengeDisposition.confidence"), duplicateOf, oldPriority, newPriority, rationale: parseBoundedText(required(source, "rationale", "challengeDisposition"), 4000), evidenceIds, ...(rawProvenance ? { rawProvenance } : {}) };
};
function uniqueIds<T extends { readonly id: Uuid }>(values: readonly T[], path: string): void {
  if (new Set(values.map((value) => value.id)).size !== values.length) invalid(path, "contains duplicate IDs");
}
export const parseReviewModelOutput: Parser<ReviewModelOutput> = (value) => {
  const source = closedObject(value, "reviewModelOutput", ["kind", "perspectiveId", "completion", "findings", "limitations", "results", "missedFindings", "result", "summary"]);
  const kind = enumValue(required(source, "kind", "reviewModelOutput"), "reviewModelOutput.kind", ["primary", "challenger1", "challenger2", "synthesizer"] as const);
  if (kind === "primary") {
    const primary = closedObject(value, "primaryOutput", ["kind", "perspectiveId", "completion", "findings", "limitations"]);
    const findings = boundedArray(required(primary, "findings", "primaryOutput"), "primaryOutput.findings", parseReviewFinding);
    uniqueIds(findings, "primaryOutput.findings");
    return { kind, perspectiveId: enumValue(required(primary, "perspectiveId", "primaryOutput"), "primaryOutput.perspectiveId", ["P1", "P2", "P3", "P4", "P5"] as const), completion: enumValue(required(primary, "completion", "primaryOutput"), "primaryOutput.completion", ["COMPLETE", "INCONCLUSIVE"] as const), findings, limitations: parseArray(required(primary, "limitations", "primaryOutput"), "primaryOutput.limitations", (item) => parseBoundedText(item, 2000)) };
  }
  if (kind === "challenger1") {
    const challenge = closedObject(value, "challengerOneOutput", ["kind", "results", "missedFindings"]);
    const results = boundedArray(required(challenge, "results", "challengerOneOutput"), "challengerOneOutput.results", parseChallengeDisposition);
    if (new Set(results.map((item) => item.candidateId)).size !== results.length) invalid("challengerOneOutput.results", "contains duplicate IDs");
    const missedFindings = boundedArray(required(challenge, "missedFindings", "challengerOneOutput"), "challengerOneOutput.missedFindings", parseReviewFinding);
    uniqueIds(missedFindings, "challengerOneOutput.missedFindings");
    return { kind, results, missedFindings };
  }
  if (kind === "challenger2") {
    const challenge = closedObject(value, "challengerTwoOutput", ["kind", "result"]);
    return { kind, result: parseChallengeDisposition(required(challenge, "result", "challengerTwoOutput")) };
  }
  const synthesis = closedObject(value, "synthesizerOutput", ["kind", "summary", "limitations"]);
  return { kind, summary: parseBoundedText(required(synthesis, "summary", "synthesizerOutput"), 4000), limitations: parseArray(required(synthesis, "limitations", "synthesizerOutput"), "synthesizerOutput.limitations", (item) => parseBoundedText(item, 2000)) };
};
export function parseReviewModelOutputJson(output: string): ReviewModelOutput {
  try { return parseReviewModelOutput(JSON.parse(output)); }
  catch (error) {
    if (error instanceof SyntaxError) throw new TypeError(`review model output is not valid JSON: ${error.message}`);
    throw error;
  }
}
