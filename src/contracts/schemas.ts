export * from "./schema-primitives.js";
export * from "./schema-models.js";

import { parseCommitSha, parseReviewModelOutput, type ReviewModelOutput } from "./schema-models.js";
import { parseClosedObject, parseHex, parseUuid, requiredField, type Hex, type Uuid } from "./schema-primitives.js";

export type RouteOutputKind = ReviewModelOutput["kind"];
export type RouteOutputMetadata = Readonly<{ runId: Uuid; inputDigest: Hex; headSha: Hex; baseSha: Hex }>;
export type RouteOutputEnvelope = Readonly<RouteOutputMetadata & { schemaVersion: 1; kind: RouteOutputKind; payload: ReviewModelOutput }>;
function invalid(path: string, message: string): never { throw new TypeError(`${path}: ${message}`); }
export class RouteOutputValidationError extends TypeError {
  constructor(message: string, readonly repairable: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = "RouteOutputValidationError";
  }
}
export class RouteOutputMetadataMismatchError extends RouteOutputValidationError {
  constructor(options?: ErrorOptions) {
    super("route output metadata does not match the expected production context", false, options);
    this.name = "RouteOutputMetadataMismatchError";
  }
}
function enumValue<T extends string>(value: unknown, path: string, values: readonly T[]): T { if (typeof value !== "string" || !values.includes(value as T)) invalid(path, "is invalid"); return value as T; }
function parseRouteOutputPayload(kind: RouteOutputKind, value: unknown): ReviewModelOutput {
  const source = parseClosedObject(value, "routeOutputEnvelope.payload", ["perspectiveId", "completion", "findings", "limitations", "results", "missedFindings", "result", "summary"]);
  return parseReviewModelOutput({ kind, ...source });
}
/** Parses a closed route envelope and rejects output bound to a different production review context. */
export function parseRouteOutputEnvelope(value: unknown, expected: RouteOutputMetadata): RouteOutputEnvelope {
  try {
    const source = parseClosedObject(value, "routeOutputEnvelope", ["schemaVersion", "runId", "inputDigest", "headSha", "baseSha", "kind", "payload"]);
    const schemaVersion = requiredField(source, "schemaVersion", "routeOutputEnvelope");
    if (schemaVersion !== 1) invalid("routeOutputEnvelope.schemaVersion", "must be 1");
    const runId = parseUuid(requiredField(source, "runId", "routeOutputEnvelope"));
    const inputDigest = parseHex(requiredField(source, "inputDigest", "routeOutputEnvelope"), 64, 64);
    const headSha = parseCommitSha(requiredField(source, "headSha", "routeOutputEnvelope"));
    const baseSha = parseCommitSha(requiredField(source, "baseSha", "routeOutputEnvelope"));
    if (runId !== expected.runId || inputDigest !== expected.inputDigest || headSha !== expected.headSha || baseSha !== expected.baseSha) throw new RouteOutputMetadataMismatchError();
    const kind = enumValue(requiredField(source, "kind", "routeOutputEnvelope"), "routeOutputEnvelope.kind", ["primary", "challenger1", "challenger2", "synthesizer"] as const);
    return { schemaVersion: 1, runId, inputDigest, headSha, baseSha, kind, payload: parseRouteOutputPayload(kind, requiredField(source, "payload", "routeOutputEnvelope")) };
  } catch (error) {
    if (error instanceof RouteOutputValidationError) throw error;
    throw new RouteOutputValidationError(error instanceof Error ? error.message : "route output does not match the route envelope", true, { cause: error });
  }
}
export function parseRouteOutputEnvelopeJson(output: string, expected: RouteOutputMetadata): RouteOutputEnvelope {
  try {
    return parseRouteOutputEnvelope(JSON.parse(output), expected);
  } catch (error) {
    if (error instanceof RouteOutputValidationError) throw error;
    throw new RouteOutputValidationError("route output is not valid JSON", true, { cause: error });
  }
}
