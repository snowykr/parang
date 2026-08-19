import { canonicalJsonSha256, canonicalizeJson, type JsonValue } from "./canonical.js";
import {
  parseBoundedText,
  parseClosedObject,
  parseHex,
  parseInteger,
  parseString,
  parseUuid,
  requiredField,
  type BoundedText,
  type Hex,
  type Uuid,
} from "./schema-primitives.js";
import { parseCommitSha, parseReviewModelOutput, type ReviewModelOutput } from "./schema-models.js";
import {
  GJC_ROUTE_IDS_V1,
  GJC_MAX_OUTPUT_BYTES_V1,
  GJC_PROMPT_POLICY_DIGEST_V1,
  GJC_ROUTE_SPECS_V1,
  GJC_SDK_BUILD_V1,
  GJC_SDK_PACKAGE_V1,
  GJC_SDK_VERSION_V1,
  type GjcRouteSpecV1,
  type Reasoning,
  type RouteId,
} from "../../contracts/review-policy-v1/policy.js";

export {
  GJC_ROUTE_SPECS_V1,
  GJC_MAX_OUTPUT_BYTES_V1,
  GJC_PROMPT_POLICY_DIGEST_V1,
  GJC_SDK_BUILD_V1,
  GJC_SDK_PACKAGE_V1,
  GJC_SDK_VERSION_V1,
};
export type { GjcRouteSpecV1 };

const GJC_ROUTE_IDS = GJC_ROUTE_IDS_V1;
const GJC_ROUTE_ID_SET = new Set<string>(GJC_ROUTE_IDS);
const GJC_RESULT_MAX_BYTES_V1 = 16_777_216;
const MAX_SESSION_ID_LENGTH = 256;
const MAX_AGENT_ID_LENGTH = 256;
const MAX_SDK_BUILD_LENGTH = 256;
const MAX_RETRY = 255;
const MAX_TOOL_CALLS = 192;
const MAX_REQUEST_BYTES = 1_048_576;
const MAX_RAW_READ_BYTES = 16_777_216;
const MAX_RESULT_BYTES = 25_165_824;
const HEX_DIGEST_LENGTH = 64;

const routeSpecFields = ["routeId", "modelId", "reasoning", "sdkPackage", "sdkVersion", "sdkBuild", "promptPolicyDigest", "maxOutputBytes"] as const;
const routeResultFields = ["schemaVersion", "resultId", "routeId", "snapshot", "routeSpecDigest", "promptDigest", "execution", "audit", "payload", "resultDigest"] as const;
const snapshotFields = ["runId", "inputDigest", "rootDigest", "headSha", "baseSha", "reviewPolicyId", "reviewConfigId"] as const;
const executionFields = ["sessionId", "agentId", "modelId", "sdkBuild", "startedAt", "finishedAt", "terminal", "retry"] as const;
const auditFields = ["readerId", "transcriptDigest", "rawCoverageDigest", "counters"] as const;
const counterFields = ["toolCalls", "requestBytes", "rawReadBytes", "resultBytes", "outputBytes"] as const;
const terminals = ["completed", "incomplete", "timeout", "cancelled", "protocol_error", "sandbox_violation"] as const;
const reasonings = ["low", "medium", "high", "xhigh"] as const;

function invalid(path: string, message: string): never {
  throw new TypeError(`${path}: ${message}`);
}

function routeId(value: unknown, path: string): RouteId {
  const parsed = parseString(value, path);
  if (!GJC_ROUTE_ID_SET.has(parsed)) invalid(path, "is invalid");
  return parsed as RouteId;
}

function digest(value: unknown, path: string): Hex {
  const parsed = parseHex(value, HEX_DIGEST_LENGTH, HEX_DIGEST_LENGTH);
  if (!/^[0-9a-f]{64}$/.test(parsed)) invalid(path, "must be lowercase SHA-256 hex");
  return parsed;
}

function enumValue<T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== "string" || !values.includes(value as T)) invalid(path, "is invalid");
  return value as T;
}

function parseBoundedIdentifier(value: unknown, path: string, maximum: number): BoundedText<number> {
  try {
    return parseBoundedText(value, maximum);
  } catch (error) {
    if (error instanceof TypeError) throw new TypeError(`${path}: ${error.message}`);
    throw error;
  }
}

/** Validates one closed host-owned route specification. Provider identities and fallback fields are rejected. */
export function validateGjcRouteSpecV1(value: unknown): GjcRouteSpecV1 {
  const source = parseClosedObject(value, "gjcRouteSpec", routeSpecFields);
  const parsedRouteId = routeId(requiredField(source, "routeId", "gjcRouteSpec"), "gjcRouteSpec.routeId");
  const canonical = GJC_ROUTE_SPECS_V1[parsedRouteId];
  const modelId = parseBoundedIdentifier(requiredField(source, "modelId", "gjcRouteSpec"), "gjcRouteSpec.modelId", 256);
  const reasoning = enumValue(requiredField(source, "reasoning", "gjcRouteSpec"), "gjcRouteSpec.reasoning", reasonings) as Reasoning;
  const sdkPackage = parseString(requiredField(source, "sdkPackage", "gjcRouteSpec"), "gjcRouteSpec.sdkPackage");
  const sdkVersion = parseString(requiredField(source, "sdkVersion", "gjcRouteSpec"), "gjcRouteSpec.sdkVersion");
  const sdkBuild = parseString(requiredField(source, "sdkBuild", "gjcRouteSpec"), "gjcRouteSpec.sdkBuild");
  const promptPolicyDigest = digest(requiredField(source, "promptPolicyDigest", "gjcRouteSpec"), "gjcRouteSpec.promptPolicyDigest");
  const maxOutputBytes = parseInteger(requiredField(source, "maxOutputBytes", "gjcRouteSpec"), "gjcRouteSpec.maxOutputBytes", 1);
  if (sdkPackage !== GJC_SDK_PACKAGE_V1) invalid("gjcRouteSpec.sdkPackage", `must equal ${GJC_SDK_PACKAGE_V1}`);
  if (sdkVersion !== GJC_SDK_VERSION_V1) invalid("gjcRouteSpec.sdkVersion", `must equal ${GJC_SDK_VERSION_V1}`);
  if (sdkBuild !== GJC_SDK_BUILD_V1) invalid("gjcRouteSpec.sdkBuild", `must equal ${GJC_SDK_BUILD_V1}`);
  if (promptPolicyDigest !== GJC_PROMPT_POLICY_DIGEST_V1) invalid("gjcRouteSpec.promptPolicyDigest", "does not match the pinned review policy");
  if (maxOutputBytes !== GJC_MAX_OUTPUT_BYTES_V1) invalid("gjcRouteSpec.maxOutputBytes", `must equal ${GJC_MAX_OUTPUT_BYTES_V1}`);
  if (modelId !== canonical.modelId) invalid("gjcRouteSpec.modelId", "does not match the canonical route specification");
  if (reasoning !== canonical.reasoning) invalid("gjcRouteSpec.reasoning", "does not match the canonical route specification");
  return Object.freeze({
    routeId: parsedRouteId,
    modelId,
    reasoning,
    sdkPackage: GJC_SDK_PACKAGE_V1,
    sdkVersion: GJC_SDK_VERSION_V1,
    sdkBuild: GJC_SDK_BUILD_V1,
    promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1,
    maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1,
  });
}

/** Validates a complete closed route table with exactly one specification per route. */
export function validateGjcRouteSpecsV1(value: unknown): Readonly<Record<RouteId, GjcRouteSpecV1>> {
  const source = parseClosedObject(value, "gjcRouteSpecs", GJC_ROUTE_IDS);
  const specs = {} as Record<RouteId, GjcRouteSpecV1>;
  for (const route of GJC_ROUTE_IDS) {
    const spec = validateGjcRouteSpecV1(requiredField(source, route, "gjcRouteSpecs"));
    if (spec.routeId !== route) invalid(`gjcRouteSpecs.${route}.routeId`, "does not match its route key");
    specs[route] = spec;
  }
  return Object.freeze(specs);
}

export function routeSpecFor(route: RouteId): GjcRouteSpecV1 {
  if (!GJC_ROUTE_ID_SET.has(route)) throw new TypeError(`gjcRouteSpec: unknown route ${String(route)}`);
  return GJC_ROUTE_SPECS_V1[route];
}

export type GjcReviewSnapshotV1 = Readonly<{
  readonly runId: Uuid;
  readonly inputDigest: Hex;
  readonly rootDigest: Hex;
  readonly headSha: Hex;
  readonly baseSha: Hex;
  readonly reviewPolicyId: Hex;
  readonly reviewConfigId: Hex;
}>;

export type GjcExecutionAuditV1 = Readonly<{
  readonly sessionId: string;
  readonly agentId: string;
  readonly modelId: string;
  readonly sdkBuild: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly terminal: (typeof terminals)[number];
  readonly retry: number;
}>;

export type GjcResultCountersV1 = Readonly<{
  readonly toolCalls: number;
  readonly requestBytes: number;
  readonly rawReadBytes: number;
  readonly resultBytes: number;
  readonly outputBytes: number;
}>;

export type GjcResultAuditV1 = Readonly<{
  readonly readerId: Uuid;
  readonly transcriptDigest: Hex;
  readonly rawCoverageDigest: Hex;
  readonly counters: GjcResultCountersV1;
}>;

export type GjcReviewResultV1 = Readonly<{
  readonly schemaVersion: 1;
  readonly resultId: Uuid;
  readonly routeId: RouteId;
  readonly snapshot: GjcReviewSnapshotV1;
  readonly routeSpecDigest: Hex;
  readonly promptDigest: Hex;
  readonly execution: GjcExecutionAuditV1;
  readonly audit: GjcResultAuditV1;
  readonly payload: ReviewModelOutput;
  readonly resultDigest: Hex;
}>;

export type GjcLogicalReviewResultV1 = Readonly<{
  readonly schemaVersion: 1;
  readonly routeId: RouteId;
  readonly snapshot: Readonly<Pick<GjcReviewSnapshotV1, "inputDigest" | "rootDigest" | "headSha" | "baseSha">>;
  readonly routeSpecDigest: Hex;
  readonly promptDigest: Hex;
  readonly normalizedCoverageDigest: Hex;
  readonly counters: GjcResultCountersV1;
  readonly payload: ReviewModelOutput;
  readonly logicalDigest: Hex;
}>;

export type GjcReviewResultBindingV1 = Readonly<{
  readonly routeId: RouteId;
  readonly snapshot: GjcReviewSnapshotV1;
  readonly routeSpec: GjcRouteSpecV1;
  readonly promptDigest: Hex;
}>;

export type GjcReviewResultBuildInputV1 = Readonly<{
  readonly resultId: Uuid;
  readonly routeId: RouteId;
  readonly snapshot: GjcReviewSnapshotV1;
  readonly routeSpec: GjcRouteSpecV1;
  readonly promptDigest: Hex;
  readonly execution: GjcExecutionAuditV1;
  readonly audit: GjcResultAuditV1;
  readonly payload: ReviewModelOutput;
}>;

/** A canonical host receipt and its stable logical projection. */
export type GjcReviewReceiptV1 = Readonly<{
  readonly result: GjcReviewResultV1;
  readonly logical: GjcLogicalReviewResultV1;
}>;

export type GjcReviewReceiptBuildInputV1 = Readonly<GjcReviewResultBuildInputV1 & {
  readonly normalizedCoverageDigest: Hex;
}>;

function routeKind(route: RouteId): ReviewModelOutput["kind"] {
  if (route.startsWith("P")) return "primary";
  if (route === "Challenger1") return "challenger1";
  if (route === "Challenger2") return "challenger2";
  return "synthesizer";
}

function parseSnapshot(value: unknown): GjcReviewSnapshotV1 {
  const source = parseClosedObject(value, "gjcReviewResult.snapshot", snapshotFields);
  return Object.freeze({
    runId: parseUuid(requiredField(source, "runId", "gjcReviewResult.snapshot")),
    inputDigest: digest(requiredField(source, "inputDigest", "gjcReviewResult.snapshot"), "gjcReviewResult.snapshot.inputDigest"),
    rootDigest: digest(requiredField(source, "rootDigest", "gjcReviewResult.snapshot"), "gjcReviewResult.snapshot.rootDigest"),
    headSha: parseCommitSha(requiredField(source, "headSha", "gjcReviewResult.snapshot")),
    baseSha: parseCommitSha(requiredField(source, "baseSha", "gjcReviewResult.snapshot")),
    reviewPolicyId: digest(requiredField(source, "reviewPolicyId", "gjcReviewResult.snapshot"), "gjcReviewResult.snapshot.reviewPolicyId"),
    reviewConfigId: digest(requiredField(source, "reviewConfigId", "gjcReviewResult.snapshot"), "gjcReviewResult.snapshot.reviewConfigId"),
  });
}

function sameSnapshot(left: GjcReviewSnapshotV1, right: GjcReviewSnapshotV1): boolean {
  return left.runId === right.runId
    && left.inputDigest === right.inputDigest
    && left.rootDigest === right.rootDigest
    && left.headSha === right.headSha
    && left.baseSha === right.baseSha
    && left.reviewPolicyId === right.reviewPolicyId
    && left.reviewConfigId === right.reviewConfigId;
}

function parseExecution(value: unknown, routeSpec: GjcRouteSpecV1): GjcExecutionAuditV1 {
  const source = parseClosedObject(value, "gjcReviewResult.execution", executionFields);
  const startedAt = parseInteger(requiredField(source, "startedAt", "gjcReviewResult.execution"), "gjcReviewResult.execution.startedAt", 0);
  const finishedAt = parseInteger(requiredField(source, "finishedAt", "gjcReviewResult.execution"), "gjcReviewResult.execution.finishedAt", 0);
  if (finishedAt < startedAt) invalid("gjcReviewResult.execution.finishedAt", "must be at or after startedAt");
  const retry = parseInteger(requiredField(source, "retry", "gjcReviewResult.execution"), "gjcReviewResult.execution.retry", 0);
  if (retry > MAX_RETRY) invalid("gjcReviewResult.execution.retry", `must be at most ${MAX_RETRY}`);
  const modelId = parseBoundedIdentifier(requiredField(source, "modelId", "gjcReviewResult.execution"), "gjcReviewResult.execution.modelId", 256);
  const sdkBuild = parseBoundedIdentifier(requiredField(source, "sdkBuild", "gjcReviewResult.execution"), "gjcReviewResult.execution.sdkBuild", MAX_SDK_BUILD_LENGTH);
  if (modelId !== routeSpec.modelId) invalid("gjcReviewResult.execution.modelId", "does not match the route specification");
  if (sdkBuild !== routeSpec.sdkBuild) invalid("gjcReviewResult.execution.sdkBuild", "does not match the route specification");
  return Object.freeze({
    sessionId: parseBoundedIdentifier(requiredField(source, "sessionId", "gjcReviewResult.execution"), "gjcReviewResult.execution.sessionId", MAX_SESSION_ID_LENGTH),
    agentId: parseBoundedIdentifier(requiredField(source, "agentId", "gjcReviewResult.execution"), "gjcReviewResult.execution.agentId", MAX_AGENT_ID_LENGTH),
    modelId,
    sdkBuild,
    startedAt,
    finishedAt,
    terminal: enumValue(requiredField(source, "terminal", "gjcReviewResult.execution"), "gjcReviewResult.execution.terminal", terminals),
    retry,
  });
}

function parseCounters(value: unknown, routeSpec: GjcRouteSpecV1): GjcResultCountersV1 {
  const source = parseClosedObject(value, "gjcReviewResult.audit.counters", counterFields);
  const toolCalls = parseInteger(requiredField(source, "toolCalls", "gjcReviewResult.audit.counters"), "gjcReviewResult.audit.counters.toolCalls", 0);
  const requestBytes = parseInteger(requiredField(source, "requestBytes", "gjcReviewResult.audit.counters"), "gjcReviewResult.audit.counters.requestBytes", 0);
  const rawReadBytes = parseInteger(requiredField(source, "rawReadBytes", "gjcReviewResult.audit.counters"), "gjcReviewResult.audit.counters.rawReadBytes", 0);
  const resultBytes = parseInteger(requiredField(source, "resultBytes", "gjcReviewResult.audit.counters"), "gjcReviewResult.audit.counters.resultBytes", 0);
  const outputBytes = parseInteger(requiredField(source, "outputBytes", "gjcReviewResult.audit.counters"), "gjcReviewResult.audit.counters.outputBytes", 0);
  if (toolCalls > MAX_TOOL_CALLS) invalid("gjcReviewResult.audit.counters.toolCalls", `must be at most ${MAX_TOOL_CALLS}`);
  if (requestBytes > MAX_REQUEST_BYTES) invalid("gjcReviewResult.audit.counters.requestBytes", `must be at most ${MAX_REQUEST_BYTES}`);
  if (rawReadBytes > MAX_RAW_READ_BYTES) invalid("gjcReviewResult.audit.counters.rawReadBytes", `must be at most ${MAX_RAW_READ_BYTES}`);
  if (resultBytes > MAX_RESULT_BYTES) invalid("gjcReviewResult.audit.counters.resultBytes", `must be at most ${MAX_RESULT_BYTES}`);
  if (outputBytes > routeSpec.maxOutputBytes) invalid("gjcReviewResult.audit.counters.outputBytes", "exceeds the route output cap");
  return Object.freeze({ toolCalls, requestBytes, rawReadBytes, resultBytes, outputBytes });
}

function parseAudit(value: unknown, routeSpec: GjcRouteSpecV1): GjcResultAuditV1 {
  const source = parseClosedObject(value, "gjcReviewResult.audit", auditFields);
  return Object.freeze({
    readerId: parseUuid(requiredField(source, "readerId", "gjcReviewResult.audit")),
    transcriptDigest: digest(requiredField(source, "transcriptDigest", "gjcReviewResult.audit"), "gjcReviewResult.audit.transcriptDigest"),
    rawCoverageDigest: digest(requiredField(source, "rawCoverageDigest", "gjcReviewResult.audit"), "gjcReviewResult.audit.rawCoverageDigest"),
    counters: parseCounters(requiredField(source, "counters", "gjcReviewResult.audit"), routeSpec),
  });
}

function parsePayload(value: unknown, route: RouteId): ReviewModelOutput {
  const parsed = parseReviewModelOutput(value);
  if (parsed.kind !== routeKind(route)) invalid("gjcReviewResult.payload.kind", "does not match the route");
  if (parsed.kind === "primary" && parsed.perspectiveId !== route) invalid("gjcReviewResult.payload.perspectiveId", "does not match the route");
  return parsed;
}

function routeSpecDigest(routeSpec: GjcRouteSpecV1): Hex {
  return canonicalJsonSha256(routeSpec as unknown as JsonValue) as Hex;
}

function resultJson(result: Omit<GjcReviewResultV1, "resultDigest">): JsonValue {
  return {
    schemaVersion: result.schemaVersion,
    resultId: result.resultId,
    routeId: result.routeId,
    snapshot: result.snapshot,
    routeSpecDigest: result.routeSpecDigest,
    promptDigest: result.promptDigest,
    execution: result.execution,
    audit: result.audit,
    payload: result.payload,
  } as unknown as JsonValue;
}

function parseResultBody(source: Record<string, unknown>, expected: GjcReviewResultBindingV1): Omit<GjcReviewResultV1, "resultDigest"> {
  if (requiredField(source, "schemaVersion", "gjcReviewResult") !== 1) invalid("gjcReviewResult.schemaVersion", "must be 1");
  if (expected.routeSpec.routeId !== expected.routeId) invalid("gjcReviewResult.routeSpec", "does not match the expected route");
  const parsedRouteId = routeId(requiredField(source, "routeId", "gjcReviewResult"), "gjcReviewResult.routeId");
  if (parsedRouteId !== expected.routeId) invalid("gjcReviewResult.routeId", "does not match the expected route");
  const parsedSnapshot = parseSnapshot(requiredField(source, "snapshot", "gjcReviewResult"));
  if (!sameSnapshot(parsedSnapshot, expected.snapshot)) invalid("gjcReviewResult.snapshot", "does not match the expected review snapshot");
  const parsedSpecDigest = digest(requiredField(source, "routeSpecDigest", "gjcReviewResult"), "gjcReviewResult.routeSpecDigest");
  const expectedSpecDigest = routeSpecDigest(expected.routeSpec);
  if (parsedSpecDigest !== expectedSpecDigest) invalid("gjcReviewResult.routeSpecDigest", "does not match the expected route specification");
  const parsedPromptDigest = digest(requiredField(source, "promptDigest", "gjcReviewResult"), "gjcReviewResult.promptDigest");
  if (parsedPromptDigest !== expected.promptDigest) invalid("gjcReviewResult.promptDigest", "does not match the expected prompt binding");
  const body = {
    schemaVersion: 1 as const,
    resultId: parseUuid(requiredField(source, "resultId", "gjcReviewResult")),
    routeId: parsedRouteId,
    snapshot: parsedSnapshot,
    routeSpecDigest: parsedSpecDigest,
    promptDigest: parsedPromptDigest,
    execution: parseExecution(requiredField(source, "execution", "gjcReviewResult"), expected.routeSpec),
    audit: parseAudit(requiredField(source, "audit", "gjcReviewResult"), expected.routeSpec),
    payload: parsePayload(requiredField(source, "payload", "gjcReviewResult"), parsedRouteId),
  };
  const size = new TextEncoder().encode(canonicalizeJson(resultJson(body))).byteLength;
  if (size > GJC_RESULT_MAX_BYTES_V1) invalid("gjcReviewResult", "exceeds the maximum canonical size");
  return Object.freeze(body);
}

/** Parses a closed result and binds it to the host's exact route, snapshot, spec, and prompt. */
export function parseGjcReviewResultV1(value: unknown, expected: GjcReviewResultBindingV1): GjcReviewResultV1 {
  const source = parseClosedObject(value, "gjcReviewResult", routeResultFields);
  const routeSpec = validateGjcRouteSpecV1(expected.routeSpec);
  const binding = { ...expected, routeSpec };
  const bodySource = { ...source };
  const resultDigest = digest(requiredField(bodySource, "resultDigest", "gjcReviewResult"), "gjcReviewResult.resultDigest");
  delete bodySource.resultDigest;
  const body = parseResultBody(bodySource, binding);
  const computed = gjcReviewResultDigest(body);
  if (resultDigest !== computed) invalid("gjcReviewResult.resultDigest", "does not match canonical content");
  return Object.freeze({ ...body, resultDigest });
}

/** Builds a host-owned result, deriving both the route-spec binding and self-excluding digest. */
export function buildGjcReviewResultV1(input: GjcReviewResultBuildInputV1): GjcReviewResultV1 {
  const routeSpec = validateGjcRouteSpecV1(input.routeSpec);
  const expected: GjcReviewResultBindingV1 = { routeId: input.routeId, snapshot: input.snapshot, routeSpec, promptDigest: input.promptDigest };
  const body = parseResultBody({
    schemaVersion: 1,
    resultId: input.resultId,
    routeId: input.routeId,
    snapshot: input.snapshot,
    routeSpecDigest: routeSpecDigest(routeSpec),
    promptDigest: input.promptDigest,
    execution: input.execution,
    audit: input.audit,
    payload: input.payload,
  }, expected);
  const resultDigest = gjcReviewResultDigest(body);
  return Object.freeze({ ...body, resultDigest });
}

/** Builds a host receipt and binds its stable logical projection to coverage. */
export function buildGjcReviewReceiptV1(input: GjcReviewReceiptBuildInputV1): GjcReviewReceiptV1 {
  const result = buildGjcReviewResultV1(input);
  const logical = logicalGjcReviewResultV1(result, input.normalizedCoverageDigest);
  return Object.freeze({ result, logical });
}

/** Computes the SHA-256 digest of canonical result bytes with `resultDigest` excluded. */
export function gjcReviewResultDigest(result: Omit<GjcReviewResultV1, "resultDigest"> | GjcReviewResultV1): Hex {
  const { resultDigest: _ignored, ...body } = result as GjcReviewResultV1;
  return canonicalJsonSha256(resultJson(body as Omit<GjcReviewResultV1, "resultDigest">)) as Hex;
}

function logicalJson(logical: Omit<GjcLogicalReviewResultV1, "logicalDigest">): JsonValue {
  return {
    schemaVersion: logical.schemaVersion,
    routeId: logical.routeId,
    snapshot: logical.snapshot,
    routeSpecDigest: logical.routeSpecDigest,
    promptDigest: logical.promptDigest,
    normalizedCoverageDigest: logical.normalizedCoverageDigest,
    counters: logical.counters,
    payload: logical.payload,
  } as unknown as JsonValue;
}

/** Projects a result into deterministic logical content; reader identity and volatile audit fields are omitted. */
export function logicalGjcReviewResultV1(
  result: GjcReviewResultV1,
  normalizedCoverageDigest: Hex | Readonly<{ readonly normalizedCoverageDigest: Hex }>,
): GjcLogicalReviewResultV1 {
  const normalized = typeof normalizedCoverageDigest === "string" ? normalizedCoverageDigest : normalizedCoverageDigest.normalizedCoverageDigest;
  const parsedCoverage = digest(normalized, "normalizedCoverageDigest");
  const logicalBody = {
    schemaVersion: 1 as const,
    routeId: result.routeId,
    snapshot: Object.freeze({ inputDigest: result.snapshot.inputDigest, rootDigest: result.snapshot.rootDigest, headSha: result.snapshot.headSha, baseSha: result.snapshot.baseSha }),
    routeSpecDigest: result.routeSpecDigest,
    promptDigest: result.promptDigest,
    normalizedCoverageDigest: parsedCoverage,
    counters: Object.freeze({ ...result.audit.counters }),
    payload: result.payload,
  };
  const logicalDigest = canonicalJsonSha256(logicalJson(logicalBody)) as Hex;
  return Object.freeze({ ...logicalBody, logicalDigest });
}
