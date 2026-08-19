import type { GjcPromptV1 } from "../../contracts/review-policy-v1/prompts.js";
import type {
  ChallengerOneOutput,
  ChallengerTwoOutput,
  PrimaryPerspectiveOutput,
  RouteOutputEnvelope,
  RouteOutputMetadata,
  SynthesizerOutput,
} from "../contracts/schemas.js";
import { parseRouteOutputEnvelopeJson } from "../contracts/schemas.js";
import { routeSpecFor } from "../contracts/gjc-review-result.js";
import type { GjcReviewExecutorAdapter, GjcReviewExecutorRequest } from "../providers/gjc-review-executor.js";
import type { ReviewDiagnosticCode, ReviewInvocationLease, SealedEvidenceTool } from "../review/types.js";
import { isReviewWideBudgetExhausted, isReviewWideBudgetExpired, type ReviewWideBudget } from "./review.js";

export type GjcSynthesisRouteId = "Challenger1" | "Challenger2" | "Synthesizer";
type ChallengerOneEnvelope = RouteOutputEnvelope & Readonly<{ payload: ChallengerOneOutput }>;
type ChallengerTwoEnvelope = RouteOutputEnvelope & Readonly<{ payload: ChallengerTwoOutput }>;
type SynthesizerEnvelope = RouteOutputEnvelope & Readonly<{ payload: SynthesizerOutput }>;

export type GjcSynthesisAttempt = Readonly<{
  readonly routeId: GjcSynthesisRouteId;
  readonly modelId: string;
  readonly kind: "success" | "cancelled" | "transient" | "exhausted";
  readonly diagnosticCode?: ReviewDiagnosticCode | "output_binding_invalid";
}>;

export type GjcSynthesisOutcome =
  | {
      readonly kind: "completed";
      readonly value: SynthesizerOutput;
      readonly challengerOne: ChallengerOneOutput;
      readonly challengerTwo: readonly ChallengerTwoOutput[];
      readonly attempts: readonly GjcSynthesisAttempt[];
    }
  | { readonly kind: "stale"; readonly attempts: readonly GjcSynthesisAttempt[] }
  /** Direct SDK transport/auth failures remain retryable; production must not turn them into a terminal verdict. */
  | { readonly kind: "transient"; readonly routeId: GjcSynthesisRouteId; readonly attempts: readonly GjcSynthesisAttempt[] }
  | { readonly kind: "exhausted"; readonly routeId: GjcSynthesisRouteId; readonly attempts: readonly GjcSynthesisAttempt[] };

export interface GjcSynthesisDependencies {
  /** Direct SDK executor; this path deliberately has no credential inputs. */
  readonly executor: GjcReviewExecutorAdapter;
  /** Must verify both current GitHub head and PASSED CI for that exact head. */
  readonly isCurrent: () => Promise<boolean>;
  /** Metadata every executor envelope must exactly bind before its payload is used. */
  readonly expectedOutput: RouteOutputMetadata;
  readonly primary: ReadonlyMap<"P1" | "P2" | "P3" | "P4" | "P5", PrimaryPerspectiveOutput>;
  /** Builds the structured trusted-system/opaque-user prompt for Challenger1. */
  readonly buildChallengerOnePrompt: (
    primary: ReadonlyMap<"P1" | "P2" | "P3" | "P4" | "P5", PrimaryPerspectiveOutput>,
  ) => Promise<GjcPromptV1>;
  /** Builds one structured prompt per accepted missed finding. */
  readonly buildChallengerTwoPrompts: (
    challengeOne: ChallengerOneOutput,
  ) => Promise<readonly Readonly<{ readonly candidateId: string; readonly prompt: GjcPromptV1 }>[] >;
  /** Builds the structured trusted-system/opaque-user prompt for synthesis. */
  readonly buildSynthesizerPrompt: (
    challengeOne: ChallengerOneOutput,
    challengeTwo: readonly ChallengerTwoOutput[],
  ) => Promise<GjcPromptV1>;
  /** Creates an isolated sealed evidence reader for each direct SDK session. */
  readonly toolForRoute: (routeId: GjcSynthesisRouteId, sessionId?: string) => SealedEvidenceTool;
  /** The budget created for the primary phase; it is consumed across every route. */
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
    close: () => {
      active = false;
    },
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

function outputBytes(output: string): number | undefined {
  if (typeof output !== "string") return undefined;
  return encoder.encode(output).byteLength;
}

function parseEnvelope(output: string, expected: RouteOutputMetadata): RouteOutputEnvelope | undefined {
  try {
    return parseRouteOutputEnvelopeJson(output, expected);
  } catch {
    return undefined;
  }
}

/** Runs direct GJC challenger and synthesis stages serially. */
export async function runGjcSynthesis(dependencies: GjcSynthesisDependencies): Promise<GjcSynthesisOutcome> {
  const attempts: GjcSynthesisAttempt[] = [];
  const budget = dependencies.budget;

  const invoke = async <T>(
    routeId: GjcSynthesisRouteId,
    buildPrompt: () => Promise<GjcPromptV1>,
    validate: (output: string) => T | undefined,
    sessionId?: string,
  ): Promise<{ readonly outcome: "success" | "cancelled" | "transient" | "exhausted"; readonly output?: T; readonly attempt: GjcSynthesisAttempt }> => {
    const routeSpec = routeSpecFor(routeId);
    if (budget !== undefined && isReviewWideBudgetExhausted(budget)) {
      return { outcome: "exhausted", attempt: { routeId, modelId: routeSpec.modelId, kind: "exhausted" } };
    }
    if (!await dependencies.isCurrent()) {
      return { outcome: "cancelled", attempt: { routeId, modelId: routeSpec.modelId, kind: "cancelled" } };
    }
    let prompt: GjcPromptV1;
    try {
      prompt = await buildPrompt();
    } catch {
      return { outcome: "exhausted", attempt: { routeId, modelId: routeSpec.modelId, kind: "exhausted" } };
    }
    if (!await dependencies.isCurrent()) {
      return { outcome: "cancelled", attempt: { routeId, modelId: routeSpec.modelId, kind: "cancelled" } };
    }
    if (budget !== undefined && isReviewWideBudgetExhausted(budget)) {
      return { outcome: "exhausted", attempt: { routeId, modelId: routeSpec.modelId, kind: "exhausted" } };
    }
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
        tool: dependencies.toolForRoute(routeId, sessionId),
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
    const attempt: GjcSynthesisAttempt = acceptedSuccess
      ? { routeId, modelId: routeSpec.modelId, kind: "success" }
      : response.kind === "cancelled" || response.kind === "success"
        ? { routeId, modelId: routeSpec.modelId, kind: "cancelled" }
        : response.kind === "transient"
          ? { routeId, modelId: routeSpec.modelId, kind: "transient", ...(response.diagnosticCode === undefined ? {} : { diagnosticCode: response.diagnosticCode }) }
        : { routeId, modelId: routeSpec.modelId, kind: "exhausted", ...(response.diagnosticCode === undefined ? {} : { diagnosticCode: response.diagnosticCode }) };

    const fresh = await dependencies.isCurrent();
    if (budget !== undefined && isReviewWideBudgetExpired(budget)) return { outcome: "exhausted", attempt };
    if (!fresh || response.kind === "cancelled") return { outcome: "cancelled", attempt };
    if (response.kind === "transient") return { outcome: "transient", attempt };
    if (response.kind !== "success") return { outcome: "exhausted", attempt };
    if (!acceptedSuccess) return { outcome: "cancelled", attempt };
    const bytes = outputBytes(response.output);
    if (bytes === undefined || bytes > routeSpec.maxOutputBytes) {
      return { outcome: "exhausted", attempt: { routeId, modelId: routeSpec.modelId, kind: "exhausted", diagnosticCode: "final_output_invalid" } };
    }
    const output = validate(response.output);
    if (output === undefined) {
      return { outcome: "exhausted", attempt: { routeId, modelId: routeSpec.modelId, kind: "exhausted", diagnosticCode: "output_binding_invalid" } };
    }
    return { outcome: "success", output, attempt };
  };

  const first = await invoke<ChallengerOneEnvelope>(
    "Challenger1",
    () => dependencies.buildChallengerOnePrompt(dependencies.primary),
    (output) => {
      const envelope = parseEnvelope(output, dependencies.expectedOutput);
      return envelope?.kind === "challenger1" && envelope.payload.kind === "challenger1" ? envelope as ChallengerOneEnvelope : undefined;
    },
  );
  attempts.push(first.attempt);
  if (first.outcome === "cancelled") return { kind: "stale", attempts };
  if (first.outcome === "transient") return { kind: "transient", routeId: "Challenger1", attempts };
  if (first.outcome === "exhausted") return { kind: "exhausted", routeId: "Challenger1", attempts };
  const challengerOne = first.output!.payload;

  let prompts: readonly Readonly<{ readonly candidateId: string; readonly prompt: GjcPromptV1 }>[];
  try {
    prompts = await dependencies.buildChallengerTwoPrompts(challengerOne);
  } catch {
    const routeSpec = routeSpecFor("Challenger2");
    const attempt = { routeId: "Challenger2" as const, modelId: routeSpec.modelId, kind: "exhausted" as const };
    attempts.push(attempt);
    return { kind: "exhausted", routeId: "Challenger2", attempts };
  }
  const promptByCandidate = new Map(prompts.map((item) => [item.candidateId, item.prompt]));
  if (prompts.length !== challengerOne.missedFindings.length || promptByCandidate.size !== prompts.length) {
    const routeSpec = routeSpecFor("Challenger2");
    const attempt = { routeId: "Challenger2" as const, modelId: routeSpec.modelId, kind: "exhausted" as const };
    attempts.push(attempt);
    return { kind: "exhausted", routeId: "Challenger2", attempts };
  }
  const challengerTwo: ChallengerTwoOutput[] = [];
  for (const finding of challengerOne.missedFindings) {
    const candidateId = finding.id;
    const prompt = promptByCandidate.get(candidateId);
    if (prompt === undefined) {
      const routeSpec = routeSpecFor("Challenger2");
      const attempt = { routeId: "Challenger2" as const, modelId: routeSpec.modelId, kind: "exhausted" as const };
      attempts.push(attempt);
      return { kind: "exhausted", routeId: "Challenger2", attempts };
    }
    const result = await invoke<ChallengerTwoEnvelope>(
      "Challenger2",
      () => Promise.resolve(prompt),
      (output) => {
        const envelope = parseEnvelope(output, dependencies.expectedOutput);
        return envelope?.kind === "challenger2"
          && envelope.payload.kind === "challenger2"
          && envelope.payload.result.candidateId === candidateId
          ? envelope as ChallengerTwoEnvelope
          : undefined;
      },
      candidateId,
    );
    attempts.push(result.attempt);
    if (result.outcome === "cancelled") return { kind: "stale", attempts };
    if (result.outcome === "transient") return { kind: "transient", routeId: "Challenger2", attempts };
    if (result.outcome === "exhausted") return { kind: "exhausted", routeId: "Challenger2", attempts };
    challengerTwo.push(result.output!.payload);
  }

  const synthesis = await invoke<SynthesizerEnvelope>(
    "Synthesizer",
    () => dependencies.buildSynthesizerPrompt(challengerOne, challengerTwo),
    (output) => {
      const envelope = parseEnvelope(output, dependencies.expectedOutput);
      return envelope?.kind === "synthesizer" && envelope.payload.kind === "synthesizer" ? envelope as SynthesizerEnvelope : undefined;
    },
  );
  attempts.push(synthesis.attempt);
  if (synthesis.outcome === "cancelled") return { kind: "stale", attempts };
  if (synthesis.outcome === "transient") return { kind: "transient", routeId: "Synthesizer", attempts };
  if (synthesis.outcome === "exhausted") return { kind: "exhausted", routeId: "Synthesizer", attempts };
  return { kind: "completed", value: synthesis.output!.payload, challengerOne, challengerTwo: Object.freeze(challengerTwo), attempts };
}
