import { MAX_REVIEW_WIDE_ITEMS } from "../contracts/schema-models.js";
import type { ProviderOutputBinding, RouteId } from "./types.js";

type Schema = Readonly<Record<string, unknown>>;

const uuid = { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$" };
const text = (maxLength: number): Schema => ({ type: "string", minLength: 1, maxLength });
const array = (items: Schema, maxItems?: number): Schema => ({ type: "array", items, ...(maxItems === undefined ? {} : { maxItems }) });
const closed = (properties: Record<string, Schema>): Schema => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const range = closed({ start: { type: "integer", minimum: 1 }, end: { type: "integer", minimum: 1 } });
const priority = { type: "string", enum: ["P0", "P1", "P2", "P3"] };
const nullableUuid = { type: ["string", "null"], pattern: uuid.pattern };
const nullablePriority = { type: ["string", "null"], enum: ["P0", "P1", "P2", "P3", null] };

const finding = closed({
  id: uuid, claim: text(160), description: text(4000), path: text(1024), range,
  evidence: array(text(2000)), impact: text(2000), requiredFix: text(4000), priority,
  confidence: { type: "number", minimum: 0, maximum: 1 }, evidenceIds: array(text(200)),
});
const disposition = closed({
  candidateId: uuid,
  disposition: { type: "string", enum: ["CONFIRM", "REJECT", "DUPLICATE", "CHANGE_PRIORITY"] },
  confidence: { type: "number", minimum: 0, maximum: 1 }, duplicateOf: nullableUuid,
  oldPriority: nullablePriority, newPriority: nullablePriority, rationale: text(4000), evidenceIds: array(text(200)),
});
const primaryPayload = (perspectiveId: "P1" | "P2" | "P3" | "P4" | "P5") => closed({
  perspectiveId: { type: "string", const: perspectiveId },
  completion: { type: "string", enum: ["COMPLETE", "INCONCLUSIVE"] }, findings: array(finding, MAX_REVIEW_WIDE_ITEMS), limitations: array(text(2000)),
});
const challengerOnePayload = closed({ results: array(disposition, MAX_REVIEW_WIDE_ITEMS), missedFindings: array(finding, MAX_REVIEW_WIDE_ITEMS) });
const challengerTwoPayload = closed({ result: disposition });
const synthesizerPayload = closed({ summary: text(4000), limitations: array(text(2000)) });

/** Closed Responses API envelope; semantic metadata and cross-field checks remain parser authority. */
export function codexOutputSchema(routeId: RouteId, binding?: ProviderOutputBinding): Schema {
  const kind = routeId.startsWith("P") ? "primary" : routeId === "Challenger1" ? "challenger1" : routeId === "Challenger2" ? "challenger2" : "synthesizer";
  const payload = kind === "primary" ? primaryPayload(routeId as "P1" | "P2" | "P3" | "P4" | "P5") : kind === "challenger1" ? challengerOnePayload : kind === "challenger2" ? challengerTwoPayload : synthesizerPayload;
  return closed({
    schemaVersion: { type: "integer", const: 1 },
    runId: binding === undefined ? uuid : { type: "string", const: binding.runId },
    inputDigest: binding === undefined ? { type: "string", pattern: "^[0-9a-fA-F]{64}$" } : { type: "string", const: binding.inputDigest },
    headSha: binding === undefined ? { type: "string", pattern: "^[0-9a-fA-F]{40}$" } : { type: "string", const: binding.headSha },
    baseSha: binding === undefined ? { type: "string", pattern: "^[0-9a-fA-F]{40}$" } : { type: "string", const: binding.baseSha },
    kind: { type: "string", const: kind },
    payload,
  });
}
