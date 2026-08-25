import { REVIEW_LANES_V1, type ControllerAllocationV1, type ControllerChangeSummarySubmissionV1, type ControllerClaimImplementationMismatchFindingV1, type ControllerFindingProvenanceV1, type ControllerLaneResultV1, type ControllerPolicyFindingV1, type ControllerSynthesisDecisionV1, type ControllerSynthesisDecisionV2, type ControllerSynthesisInputV1, type ReviewLaneV1 } from "./contract.js";
import { sha256Hex } from "../../src/contracts/canonical.js";

const lanes = new Set<string>(REVIEW_LANES_V1);
const statuses = new Set(["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"]);
const decisions = new Set(["OWNER_CONFIRMATION_REQUIRED", "CHANGES_REQUESTED", "APPROVED"]);
const priorities = new Set(["P0", "P1", "P2", "P3"]);
const axisVerdicts = new Set(["APPROVED", "CHANGES_REQUESTED"]);
type RecordValue = Record<string, unknown>;

function object(value: unknown, path: string, fields: readonly string[]): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  const result = value as RecordValue;
  for (const key of Object.keys(result)) if (!fields.includes(key)) throw new TypeError(`${path}.${key} is not supported`);
  return result;
}
function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${path} must be a non-empty string`);
  return value;
}
function lane(value: unknown, path: string): ReviewLaneV1 {
  if (typeof value !== "string" || !lanes.has(value)) throw new TypeError(`${path} must be one of A1, A2, A3, A4, A5`);
  return value as ReviewLaneV1;
}
function version(value: unknown, path: string): 1 {
  if (value !== 1) throw new TypeError(`${path} must be 1`);
  return 1;
}
function digest(value: unknown, path: string): string {
  const result = text(value, path);
  if (!/^[0-9a-f]{64}$/i.test(result)) throw new TypeError(`${path} must be a SHA-256 digest`);
  return result.toLowerCase();
}
function boundedSummary(value: unknown, path: string): string {
  const result = text(value, path);
  if (result !== result.trim() || result.length > 2_048) throw new TypeError(`${path} must be trimmed and at most 2048 characters`);
  return result;
}

function byteCoordinate(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 8_388_608) {
    throw new TypeError(`${path} must be a bounded non-negative byte coordinate`);
  }
  return value;
}

function receiptSequence(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new TypeError(`${path} must be an unsigned receipt sequence`);
  }
  return value;
}

function filePath(value: unknown, path: string): string {
  const result = text(value, path);
  if (!/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]{1,4096}$/.test(result)) throw new TypeError(`${path} must be a safe relative file path`);
  return result;
}

function parseFindingProvenance(value: unknown, path: string): ControllerFindingProvenanceV1 {
  const source = object(value, path, ["kind", "lane", "intent", "implementation"]);
  if (source.kind !== "claim_implementation_mismatch") throw new TypeError(`${path}.kind is invalid`);
  if (source.lane !== "A1") throw new TypeError(`${path}.lane must be A1`);
  const intentSource = object(source.intent, `${path}.intent`, ["field", "projectionDigest", "startByte", "endByte", "receiptSequence"]);
  if (intentSource.field !== "title" && intentSource.field !== "body") throw new TypeError(`${path}.intent.field is invalid`);
  const intentStartByte = byteCoordinate(intentSource.startByte, `${path}.intent.startByte`);
  const intentEndByte = byteCoordinate(intentSource.endByte, `${path}.intent.endByte`);
  if (intentEndByte < intentStartByte) throw new TypeError(`${path}.intent byte range is reversed`);
  if (intentEndByte === intentStartByte) throw new TypeError(`${path}.intent byte range must be non-empty`);
  const implementationSource = object(source.implementation, `${path}.implementation`, ["path", "startByte", "endByte", "receiptSequence"]);
  const implementationStartByte = byteCoordinate(implementationSource.startByte, `${path}.implementation.startByte`);
  const implementationEndByte = byteCoordinate(implementationSource.endByte, `${path}.implementation.endByte`);
  if (implementationEndByte < implementationStartByte) throw new TypeError(`${path}.implementation byte range is reversed`);
  if (implementationEndByte === implementationStartByte) throw new TypeError(`${path}.implementation byte range must be non-empty`);
  return Object.freeze({
    kind: "claim_implementation_mismatch",
    lane: "A1",
    intent: Object.freeze({
      field: intentSource.field,
      projectionDigest: digest(intentSource.projectionDigest, `${path}.intent.projectionDigest`),
      startByte: intentStartByte,
      endByte: intentEndByte,
      receiptSequence: receiptSequence(intentSource.receiptSequence, `${path}.intent.receiptSequence`),
    }),
    implementation: Object.freeze({
      path: filePath(implementationSource.path, `${path}.implementation.path`),
      startByte: implementationStartByte,
      endByte: implementationEndByte,
      receiptSequence: receiptSequence(implementationSource.receiptSequence, `${path}.implementation.receiptSequence`),
    }),
  });
}

export function parseControllerAllocationV1(value: unknown): ControllerAllocationV1 {
  const source = object(value, "allocation", ["schemaVersion", "allocationId", "controllerSessionId", "generation", "lane", "attempt", "retryPermitted"]);
  const attempt = source.attempt;
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError("allocation.attempt must be a positive safe integer");
  if (typeof source.retryPermitted !== "boolean") throw new TypeError("allocation.retryPermitted must be a boolean");
  return Object.freeze({ schemaVersion: version(source.schemaVersion, "allocation.schemaVersion"), allocationId: text(source.allocationId, "allocation.allocationId"), controllerSessionId: text(source.controllerSessionId, "allocation.controllerSessionId"), generation: text(source.generation, "allocation.generation"), lane: lane(source.lane, "allocation.lane"), attempt, retryPermitted: source.retryPermitted });
}

export function parseControllerLaneResultV1(value: unknown): ControllerLaneResultV1 {
  const source = object(value, "result", ["schemaVersion", "allocationId", "generation", "lane", "status", "snapshotDigest", "output", "outputDigest", "findings", "limitations", "coverage"]);
  if (typeof source.status !== "string" || !statuses.has(source.status)) throw new TypeError("result.status is invalid");
  if (!Array.isArray(source.findings) || !Array.isArray(source.limitations)) throw new TypeError("result findings and limitations must be arrays");
  const resultLane = lane(source.lane, "result.lane");
  const findings = source.findings.map((value, index): ControllerPolicyFindingV1 | ControllerClaimImplementationMismatchFindingV1 => {
    const finding = object(value, `result.findings[${index}]`, resultLane === "A1" ? ["priority", "text", "provenance"] : ["priority", "text"]);
    if (typeof finding.priority !== "string" || !priorities.has(finding.priority)) throw new TypeError(`result.findings[${index}].priority is invalid`);
    // The presence of this closed object is the only schema-level claim
    // discriminator. Free text never upgrades a policy finding into a claim.
    const provenance = Object.hasOwn(finding, "provenance") ? parseFindingProvenance(finding.provenance, `result.findings[${index}].provenance`) : undefined;
    const priority = finding.priority as "P0" | "P1" | "P2" | "P3";
    const findingText = text(finding.text, `result.findings[${index}].text`);
    return provenance === undefined
      ? Object.freeze({ priority, text: findingText })
      : Object.freeze({ priority, text: findingText, provenance });
  });
  const limitations = source.limitations.map((entry, index) => text(entry, `result.limitations[${index}]`));
  const output = text(source.output, "result.output");
  const outputDigest = text(source.outputDigest, "result.outputDigest");
  if (!/^[0-9a-f]{64}$/i.test(outputDigest) || sha256Hex(output) !== outputDigest) throw new TypeError("result.outputDigest does not match result.output");
  return Object.freeze({
    schemaVersion: version(source.schemaVersion, "result.schemaVersion"),
    allocationId: text(source.allocationId, "result.allocationId"),
    generation: text(source.generation, "result.generation"),
    lane: lane(source.lane, "result.lane"),
    status: source.status as ControllerLaneResultV1["status"],
    snapshotDigest: text(source.snapshotDigest, "result.snapshotDigest"),
    output,
    outputDigest,
    findings: Object.freeze(findings),
    limitations: Object.freeze(limitations),
    coverage: text(source.coverage, "result.coverage"),
  });
}

export function parseControllerSynthesisInputV1(value: unknown): ControllerSynthesisInputV1 {
  const source = object(value, "synthesisInput", ["schemaVersion", "controllerSessionId", "generation", "results"]);
  if (!Array.isArray(source.results) || source.results.length !== REVIEW_LANES_V1.length) throw new TypeError("synthesisInput.results must contain exactly A1 through A5 results");
  const results = source.results.map(parseControllerLaneResultV1);
  if (new Set(results.map((result) => result.lane)).size !== REVIEW_LANES_V1.length) throw new TypeError("synthesisInput.results must contain one result per lane");
  return Object.freeze({ schemaVersion: version(source.schemaVersion, "synthesisInput.schemaVersion"), controllerSessionId: text(source.controllerSessionId, "synthesisInput.controllerSessionId"), generation: text(source.generation, "synthesisInput.generation"), results: Object.freeze(results) });
}

export function parseControllerSynthesisDecisionV1(value: unknown): ControllerSynthesisDecisionV1 {
  const source = object(value, "synthesisDecision", ["schemaVersion", "decision", "reason", "findings", "limitations", "coverage", "axisVerdicts", "evidenceDigest"]);
  if (typeof source.decision !== "string" || !decisions.has(source.decision)) throw new TypeError("synthesisDecision.decision is invalid");
  if (!Array.isArray(source.findings) || !Array.isArray(source.limitations)) throw new TypeError("synthesisDecision findings and limitations must be arrays");
  const findings = source.findings.map((value, index) => {
    const finding = object(value, `synthesisDecision.findings[${index}]`, ["priority", "text"]);
    if (typeof finding.priority !== "string" || !priorities.has(finding.priority)) throw new TypeError(`synthesisDecision.findings[${index}].priority is invalid`);
    return Object.freeze({ priority: finding.priority as "P0" | "P1" | "P2" | "P3", text: text(finding.text, `synthesisDecision.findings[${index}].text`) });
  });
  const limitations = source.limitations.map((entry, index) => text(entry, `synthesisDecision.limitations[${index}]`));
  const coverageSource = object(source.coverage, "synthesisDecision.coverage", REVIEW_LANES_V1);
  const coverage = Object.fromEntries(REVIEW_LANES_V1.map((laneId) => [laneId, text(coverageSource[laneId], `synthesisDecision.coverage.${laneId}`)])) as Record<ReviewLaneV1, string>;
  const verdictSource = object(source.axisVerdicts, "synthesisDecision.axisVerdicts", REVIEW_LANES_V1);
  const parsedAxisVerdicts = Object.fromEntries(REVIEW_LANES_V1.map((laneId) => {
    const verdict = verdictSource[laneId];
    if (typeof verdict !== "string" || !axisVerdicts.has(verdict)) throw new TypeError(`synthesisDecision.axisVerdicts.${laneId} is invalid`);
    return [laneId, verdict as "APPROVED" | "CHANGES_REQUESTED"];
  })) as Record<ReviewLaneV1, "APPROVED" | "CHANGES_REQUESTED">;
  return Object.freeze({
    schemaVersion: version(source.schemaVersion, "synthesisDecision.schemaVersion"),
    decision: source.decision as ControllerSynthesisDecisionV1["decision"],
    reason: text(source.reason, "synthesisDecision.reason"),
    findings: Object.freeze(findings),
    limitations: Object.freeze(limitations),
    coverage: Object.freeze(coverage),
    axisVerdicts: Object.freeze(parsedAxisVerdicts),
    evidenceDigest: (() => {
      const digest = text(source.evidenceDigest, "synthesisDecision.evidenceDigest");
      if (!/^[0-9a-f]{64}$/i.test(digest)) throw new TypeError("synthesisDecision.evidenceDigest must be a SHA-256 digest");
      return digest.toLowerCase();
    })(),
  });
}

export function parseControllerSynthesisDecisionV2(value: unknown): ControllerSynthesisDecisionV2 {
  const source = object(value, "synthesisDecision", ["schemaVersion", "decision", "reason", "changeSummary", "findings", "limitations", "coverage", "axisVerdicts", "evidenceDigest"]);
  if (source.schemaVersion !== 2) throw new TypeError("synthesisDecision.schemaVersion must be 2");
  const legacy = parseControllerSynthesisDecisionV1({
    schemaVersion: 1,
    decision: source.decision,
    reason: source.reason,
    findings: source.findings,
    limitations: source.limitations,
    coverage: source.coverage,
    axisVerdicts: source.axisVerdicts,
    evidenceDigest: source.evidenceDigest,
  });
  return Object.freeze({ ...legacy, schemaVersion: 2, changeSummary: boundedSummary(source.changeSummary, "synthesisDecision.changeSummary") });
}

export function parseControllerChangeSummarySubmissionV1(value: unknown): ControllerChangeSummarySubmissionV1 {
  const source = object(value, "changeSummarySubmission", ["schemaVersion", "receiptId", "snapshotDigest", "projectionDigest", "changeSummary"]);
  if (source.schemaVersion !== 1) throw new TypeError("changeSummarySubmission.schemaVersion must be 1");
  return Object.freeze({
    schemaVersion: 1,
    receiptId: text(source.receiptId, "changeSummarySubmission.receiptId"),
    snapshotDigest: digest(source.snapshotDigest, "changeSummarySubmission.snapshotDigest"),
    projectionDigest: digest(source.projectionDigest, "changeSummarySubmission.projectionDigest"),
    changeSummary: boundedSummary(source.changeSummary, "changeSummarySubmission.changeSummary"),
  });
}
