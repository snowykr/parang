import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import { perspectiveIds, type PerspectiveId } from "../review/terminal-slots.js";
import type { BundleToolRequestV1 } from "../review/bundle-tool.js";
import type { AttemptRecord, ProviderTool, ProviderToolTranscript } from "./types.js";

export const PI_OPERATION_TIMEOUT_MS = 120_000;
export const PI_CAP_MS = 43_200_000;
export const PI_MAX_LANES = 8;
export const PI_MAX_C1_VECTOR = Object.freeze(Array.from({ length: 20 }, () => 18));
export const PI_MAX_C2_VECTOR = Object.freeze(Array.from({ length: 20 }, () => 18));

/** Deterministic eight-slot LPT makespan; only callers within one active phase may use it. */
export function lpt8(vector: readonly number[]): number {
  const slots = Array<number>(PI_MAX_LANES).fill(0);
  for (const operation of [...vector].sort((a, b) => b - a)) {
    if (!Number.isSafeInteger(operation) || operation < 0) throw new TypeError("Pi operation vectors must be non-negative integers");
    let slot = 0;
    for (let index = 1; index < slots.length; index += 1) if (slots[index]! < slots[slot]!) slot = index;
    slots[slot]! += operation;
  }
  return Math.max(...slots);
}

export function phaseMs(vector: readonly number[]): number { return PI_OPERATION_TIMEOUT_MS * lpt8(vector); }
export function primaryMakespanMs(phases: readonly (readonly number[])[]): number { return phases.reduce((total, phase) => total + phaseMs(phase), 0); }
export function serialMs(vector: readonly number[]): number { return PI_OPERATION_TIMEOUT_MS * vector.reduce((total, operation) => total + operation, 0); }
export function piDeadlineMarginMs(horizonMs: number): number { return Math.max(horizonMs * 0.25, 108_000); }
/** Equality is admissible; a deadline one millisecond earlier is not. */
export function admitsPiDeadline(nowMs: number, deadlineMs: number, horizonMs: number, reserveMs: number): boolean {
  return deadlineMs - nowMs >= horizonMs + piDeadlineMarginMs(horizonMs) + reserveMs;
}
/** Uses the same P1..P5 authority as terminal slots for pre-admission route IDs. */
export function primaryBoundaryRoute(completedPhases: number): PerspectiveId {
  const route = perspectiveIds[completedPhases];
  if (route === undefined) throw new RangeError("all primary perspectives are already complete");
  return route;
}

export type PiFailureEvent =
  | "auth" | "timeout" | "tool_round_invalid" | "final_output_invalid" | "context_limit"
  | "server_failure" | "invalid_request" | "repair_transport_failure" | "repair_schema_invalid" | "cancelled";

/** Maps every Pi terminal event into the pre-existing attempt union; cancellation has no record. */
export function piFailureRecord(event: PiFailureEvent, repaired = false): AttemptRecord | undefined {
  if (event === "cancelled") return undefined;
  const retry: 0 | 1 = repaired ? 1 : 0;
  const common: Pick<AttemptRecord, "providerId" | "model" | "retry"> & Partial<Pick<AttemptRecord, "repaired">> =
    repaired ? { providerId: "codex_oauth", model: "pi", retry, repaired: true } : { providerId: "codex_oauth", model: "pi", retry };
  switch (event) {
    case "auth": return { ...common, outcome: "auth" };
    case "timeout": return { ...common, outcome: "timeout" };
    case "tool_round_invalid": return { ...common, outcome: "schema", diagnosticCode: "tool_round_invalid" };
    case "final_output_invalid": return { ...common, outcome: "schema", diagnosticCode: repaired ? "corrected_envelope_validation_rejected" : "final_output_invalid" };
    case "context_limit": return { ...common, outcome: "schema", diagnosticCode: "response_context_limit" };
    case "server_failure": return { ...common, outcome: "transient", diagnosticCode: "response_server_failure" };
    case "invalid_request": return { ...common, outcome: "permanent", diagnosticCode: "response_invalid_request" };
    case "repair_transport_failure": return { ...common, outcome: "transient", diagnosticCode: "repair_transport_failure" };
    case "repair_schema_invalid": return { ...common, outcome: "schema", diagnosticCode: "corrected_envelope_validation_rejected" };
  }
}

/** Synthesizer acceptance requires complete sealed-manifest coverage, not merely a cited fragment. */
export function hasFullManifestRead(tool: ProviderTool, manifestEntryId: string, manifestBytes: number): boolean {
  const ranges = tool.transcript().calls
    .map((call) => call.readRange)
    .filter((range): range is NonNullable<typeof range> => range?.entryId === manifestEntryId)
    .sort((left, right) => left.offset - right.offset);
  let covered = 0;
  for (const range of ranges) {
    if (range.offset > covered) return false;
    covered = Math.max(covered, range.offset + range.length);
  }
  return covered >= manifestBytes;
}

export interface PiChildFailure extends AttemptRecord {
  readonly phase: number;
  readonly facade: number;
  readonly laneId: string;
  readonly operation: number;
}

function utf8Compare(left: string, right: string): number { return Buffer.compare(Buffer.from(left), Buffer.from(right)); }
/** Stable placement order, independent of concurrent lane completion order. */
export function sortPiChildFailures(failures: readonly PiChildFailure[]): readonly PiChildFailure[] {
  return Object.freeze([...failures].sort((left, right) =>
    left.phase - right.phase || left.facade - right.facade || utf8Compare(left.laneId, right.laneId) || left.operation - right.operation,
  ));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** Creates the accepted facade tool without retaining child tools or transcript objects. */
export function acceptedCompositeTool(children: readonly ProviderTool[]): ProviderTool {
  const calls = children.flatMap((tool) => tool.transcript().calls.map((call) => ({
    ...call,
    resultEntryIds: [...call.resultEntryIds],
    ...(call.readRange === undefined ? {} : { readRange: { ...call.readRange } }),
  })));
  const transcript: ProviderToolTranscript = deepFreeze({ calls });
  const digest = sha256Hex(canonicalizeJson(transcript as unknown as import("../contracts/canonical.js").JsonValue));
  const immutableResult = deepFreeze({ error: "accepted transcript is immutable" });
  return Object.freeze({
    name: "parang_bundle_read" as const,
    call(_request: BundleToolRequestV1): object { return immutableResult; },
    transcript(): ProviderToolTranscript { return transcript; },
    transcriptDigest(): string { return digest; },
  });
}

/** Pi-only compute seam. It deliberately preserves the existing staged worker unions. */
export async function runPiCompute<Primary, Synthesis>(input: {
  readonly runPrimary: () => Promise<Primary>;
  readonly runSynthesis: (primary: Primary) => Promise<Synthesis>;
  readonly primaryCompleted: (primary: Primary) => boolean;
}): Promise<{ readonly primary: Primary; readonly synthesis?: Synthesis }> {
  const primary = await input.runPrimary();
  if (!input.primaryCompleted(primary)) return { primary };
  return { primary, synthesis: await input.runSynthesis(primary) };
}
