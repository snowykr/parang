import type { GjcPromptV1 } from "../../contracts/review-policy-v1/prompts.js";
import { routeSpecFor } from "../contracts/gjc-review-result.js";
import type { RouteOutputMetadata, RouteOutputEnvelope, PrimaryPerspectiveOutput } from "../contracts/schemas.js";
import { parseRouteOutputEnvelopeJson } from "../contracts/schemas.js";
import type { GjcReviewExecutorAdapter, GjcReviewExecutorRequest } from "../providers/gjc-review-executor.js";
import type { ReviewDiagnosticCode, ReviewInvocationLease, SealedEvidenceTool } from "../review/types.js";
import { isReviewWideBudgetExhausted, isReviewWideBudgetExpired, type ReviewWideBudget } from "./review.js";

export type GjcPrimaryRouteId = "P1" | "P2" | "P3" | "P4" | "P5";
type PrimaryEnvelope = RouteOutputEnvelope & Readonly<{ payload: PrimaryPerspectiveOutput }>;

export type GjcPrimaryReviewAttempt = Readonly<{
  readonly routeId: GjcPrimaryRouteId;
  readonly modelId: string;
  readonly kind: "success" | "cancelled" | "transient" | "exhausted";
  readonly diagnosticCode?: ReviewDiagnosticCode | "output_binding_invalid";
}>;

export type GjcPrimaryReviewOutcome =
  | { readonly kind: "completed"; readonly results: ReadonlyMap<GjcPrimaryRouteId, PrimaryPerspectiveOutput>; readonly attempts: readonly GjcPrimaryReviewAttempt[] }
  | { readonly kind: "stale"; readonly attempts: readonly GjcPrimaryReviewAttempt[] }
  /** Direct SDK transport/auth failures remain retryable; production must not turn them into a terminal verdict. */
  | { readonly kind: "transient"; readonly routeId: GjcPrimaryRouteId; readonly attempts: readonly GjcPrimaryReviewAttempt[] }
  | { readonly kind: "exhausted"; readonly routeId: GjcPrimaryRouteId; readonly attempts: readonly GjcPrimaryReviewAttempt[] };

export interface GjcPrimaryReviewDependencies {
  /** Direct SDK executor; this path deliberately has no credential inputs. */
  readonly executor: GjcReviewExecutorAdapter;
  /** Must verify both current GitHub head and PASSED CI for that exact head. */
  readonly isCurrent: () => Promise<boolean>;
  /** Metadata every executor envelope must exactly bind before its payload is used. */
  readonly expectedOutput: RouteOutputMetadata;
  /** Builds the structured trusted-system/opaque-user prompt for a route. */
  readonly buildPrompt: (routeId: GjcPrimaryRouteId) => Promise<GjcPromptV1>;
  /** Creates an isolated sealed evidence reader for each direct SDK session. */
  readonly toolForRoute: (routeId: GjcPrimaryRouteId) => SealedEvidenceTool;
  /** Shared with synthesis; routes are never started after exhaustion. */
  readonly budget?: ReviewWideBudget;
}

const DIRECT_TOOL_CALL_LIMIT = 192;
const DIRECT_TOOL_REQUEST_BYTES_LIMIT = 1_048_576;
const DIRECT_TOOL_RESULT_BYTES_LIMIT = 25_165_824;
const encoder = new TextEncoder();

function boundedCounter(value: number, increment: number, maximum: number): number | undefined {
  if (!Number.isSafeInteger(increment) || increment < 0 || !Number.isSafeInteger(value + increment) || value + increment > maximum) return undefined;
  return value + increment;
}

function createInvocation(signal: AbortSignal): ReviewInvocationLease {
  let active = true;
  let toolCalls = 0;
  let requestBytes = 0;
  let resultBytes = 0;
  const live = () => active && !signal.aborted;
  return {
    generation: 1,
    isActive: live,
    close: () => { active = false; },
    reserveToolBudget: (calls, bytes) => {
      const nextCalls = boundedCounter(toolCalls, calls, DIRECT_TOOL_CALL_LIMIT);
      const nextBytes = boundedCounter(requestBytes, bytes, DIRECT_TOOL_REQUEST_BYTES_LIMIT);
      if (!live() || nextCalls === undefined || nextBytes === undefined) return false;
      toolCalls = nextCalls;
      requestBytes = nextBytes;
      return true;
    },
    reserveRawReadBytes: (bytes) => live() && Number.isSafeInteger(bytes) && bytes >= 0,
    reserveToolResultBytes: (bytes) => {
      const next = boundedCounter(resultBytes, bytes, DIRECT_TOOL_RESULT_BYTES_LIMIT);
      if (!live() || next === undefined) return false;
      resultBytes = next;
      return true;
    },
    reserveFetch: (bytes) => live() && Number.isSafeInteger(bytes) && bytes >= 0,
  };
}

function parsePrimaryEnvelope(output: string, expected: RouteOutputMetadata, routeId: GjcPrimaryRouteId): PrimaryEnvelope | undefined {
  try {
    const envelope = parseRouteOutputEnvelopeJson(output, expected);
    if (envelope.kind !== "primary" || envelope.payload.kind !== "primary" || envelope.payload.perspectiveId !== routeId) return undefined;
    return envelope as PrimaryEnvelope;
  } catch {
    return undefined;
  }
}

function outputBytes(output: string): number {
  return encoder.encode(output).byteLength;
}

/** Runs direct GJC primary perspectives serially in canonical P1-P5 order. */
export async function runGjcPrimaryReview(dependencies: GjcPrimaryReviewDependencies): Promise<GjcPrimaryReviewOutcome> {
  const attempts: GjcPrimaryReviewAttempt[] = [];
  const results = new Map<GjcPrimaryRouteId, PrimaryPerspectiveOutput>();
  const budget = dependencies.budget;

  for (const routeId of ["P1", "P2", "P3", "P4", "P5"] as const) {
    const routeSpec = routeSpecFor(routeId);
    if (budget !== undefined && isReviewWideBudgetExhausted(budget)) return { kind: "exhausted", routeId, attempts };
    if (!await dependencies.isCurrent()) return { kind: "stale", attempts };
    let prompt: GjcPromptV1;
    try {
      prompt = await dependencies.buildPrompt(routeId);
    } catch {
      attempts.push({ routeId, modelId: routeSpec.modelId, kind: "exhausted" });
      return { kind: "exhausted", routeId, attempts };
    }
    if (!await dependencies.isCurrent()) return { kind: "stale", attempts };
    if (budget !== undefined && isReviewWideBudgetExhausted(budget)) return { kind: "exhausted", routeId, attempts };
    if (budget !== undefined) budget.remainingRouteAttempts--;

    const controller = budget === undefined ? new AbortController() : undefined;
    const signal = budget?.signal ?? controller!.signal;
    const invocation = createInvocation(signal);
    let response: Awaited<ReturnType<GjcReviewExecutorAdapter["invoke"]>>;
    let invocationActive = false;
    try {
      const request: GjcReviewExecutorRequest = {
        routeId,
        model: routeSpec.modelId,
        reasoning: routeSpec.reasoning,
        prompt,
        signal,
        maxOutputBytes: routeSpec.maxOutputBytes,
        tool: dependencies.toolForRoute(routeId),
        outputBinding: dependencies.expectedOutput,
        invocation,
      };
      response = await dependencies.executor.invoke(request);
      invocationActive = invocation.isActive();
    } catch {
      response = { kind: "transient", diagnosticCode: "response_failed" };
    } finally {
      invocation.close();
    }

    const acceptedSuccess = response.kind === "success" && invocationActive;
    const attempt: GjcPrimaryReviewAttempt = acceptedSuccess
      ? { routeId, modelId: routeSpec.modelId, kind: "success" }
      : response.kind === "cancelled" || response.kind === "success"
        ? { routeId, modelId: routeSpec.modelId, kind: "cancelled" }
        : response.kind === "transient"
          ? { routeId, modelId: routeSpec.modelId, kind: "transient", ...(response.diagnosticCode === undefined ? {} : { diagnosticCode: response.diagnosticCode }) }
        : { routeId, modelId: routeSpec.modelId, kind: "exhausted", ...(response.diagnosticCode === undefined ? {} : { diagnosticCode: response.diagnosticCode }) };
    attempts.push(attempt);

    const fresh = await dependencies.isCurrent();
    if (budget !== undefined && isReviewWideBudgetExpired(budget)) return { kind: "exhausted", routeId, attempts };
    if (!fresh || response.kind === "cancelled") return { kind: "stale", attempts };
    if (response.kind === "transient") return { kind: "transient", routeId, attempts };
    if (response.kind !== "success") return { kind: "exhausted", routeId, attempts };
    if (!acceptedSuccess) return { kind: "stale", attempts };
    if (outputBytes(response.output) > routeSpec.maxOutputBytes) {
      attempts[attempts.length - 1] = { routeId, modelId: routeSpec.modelId, kind: "exhausted", diagnosticCode: "final_output_invalid" };
      return { kind: "exhausted", routeId, attempts };
    }
    const envelope = parsePrimaryEnvelope(response.output, dependencies.expectedOutput, routeId);
    if (envelope === undefined) {
      attempts[attempts.length - 1] = { routeId, modelId: routeSpec.modelId, kind: "exhausted", diagnosticCode: "output_binding_invalid" };
      return { kind: "exhausted", routeId, attempts };
    }
    results.set(routeId, envelope.payload);
  }
  return { kind: "completed", results, attempts };
}
