import type { ReviewWideBudget } from "./review.js";
import { attemptRoute } from "../providers/attempts.js";
import { routeFor } from "../providers/routes.js";
import { ProviderOutputValidationError, type OutputValidator, type ProviderAdapterMap, type ProviderCredentials, type ProviderTool, type RouteAttemptOutcome } from "../providers/types.js";
import { parseRouteOutputEnvelopeJson, RouteOutputValidationError, type ChallengerOneOutput, type ChallengerTwoOutput, type PrimaryPerspectiveOutput, type RouteOutputEnvelope, type RouteOutputMetadata, type SynthesizerOutput } from "../contracts/schemas.js";

type ChallengerOneEnvelope = RouteOutputEnvelope & Readonly<{ payload: ChallengerOneOutput }>;
type ChallengerTwoEnvelope = RouteOutputEnvelope & Readonly<{ payload: ChallengerTwoOutput }>;
type SynthesizerEnvelope = RouteOutputEnvelope & Readonly<{ payload: SynthesizerOutput }>;

export type SynthesisOutcome =
  | { readonly kind: "completed"; readonly value: SynthesizerOutput; readonly challengerOne: ChallengerOneOutput; readonly challengerTwo: readonly ChallengerTwoOutput[]; readonly attempts: readonly RouteAttemptOutcome<unknown>[] }
  | { readonly kind: "stale"; readonly attempts: readonly RouteAttemptOutcome<unknown>[] }
  | { readonly kind: "exhausted"; readonly routeId: "Challenger1" | "Challenger2" | "Synthesizer"; readonly attempts: readonly RouteAttemptOutcome<unknown>[] };

export interface SynthesisDependencies {
  readonly adapters: ProviderAdapterMap;
  readonly credentials: ProviderCredentials;
  readonly isCurrent: () => Promise<boolean>;
  /** Metadata every provider envelope must exactly bind before its payload is used. */
  readonly expectedOutput: RouteOutputMetadata;
  readonly primary: ReadonlyMap<"P1" | "P2" | "P3" | "P4" | "P5", PrimaryPerspectiveOutput>;
  readonly challengerOnePrompt: (primary: ReadonlyMap<"P1" | "P2" | "P3" | "P4" | "P5", PrimaryPerspectiveOutput>) => Promise<string>;
  readonly challengerTwoPrompts: (challenge: ChallengerOneOutput) => Promise<readonly Readonly<{ candidateId: string; prompt: string }>[]>;
  readonly synthesizerPrompt: (challengeOne: ChallengerOneOutput, challengeTwo: readonly ChallengerTwoOutput[]) => Promise<string>;
  readonly toolForRoute: (routeId: "Challenger1" | "Challenger2" | "Synthesizer", sessionId?: string) => ProviderTool;
  /** The budget created for the primary phase; it is consumed across every route. */
  readonly budget?: ReviewWideBudget;
}

function parseEnvelope(output: string, expected: RouteOutputMetadata): RouteOutputEnvelope {
  try {
    return parseRouteOutputEnvelopeJson(output, expected);
  } catch (error) {
    throw new ProviderOutputValidationError("provider output does not match the route envelope", error instanceof RouteOutputValidationError && error.repairable, { cause: error });
  }
}

interface RouteDependencies {
  readonly adapters: ProviderAdapterMap;
  readonly credentials: ProviderCredentials;
  readonly isCurrent: () => Promise<boolean>;
  readonly toolForRoute: (routeId: "Challenger1" | "Challenger2" | "Synthesizer", sessionId?: string) => ProviderTool;
  readonly expectedOutput: RouteOutputMetadata;
  readonly budget?: ReviewWideBudget;
}

async function invoke<T>(
  routeId: "Challenger1" | "Challenger2" | "Synthesizer",
  buildPrompt: () => Promise<string>,
  outputValidator: OutputValidator<T>,
  dependencies: RouteDependencies,
  sessionId?: string,
): Promise<RouteAttemptOutcome<T>> {
  const budget = dependencies.budget;
  const exhausted = () => budget !== undefined && (budget.signal.aborted || budget.now() >= budget.deadlineMs || budget.remainingRouteAttempts <= 0);
  if (exhausted()) return { kind: "exhausted", attempts: [] };
  if (!await dependencies.isCurrent()) return { kind: "cancelled", attempts: [] };
  if (exhausted()) return { kind: "exhausted", attempts: [] };
  const prompt = await buildPrompt();
  if (exhausted()) return { kind: "exhausted", attempts: [] };
  if (!await dependencies.isCurrent()) return { kind: "cancelled", attempts: [] };
  if (exhausted()) return { kind: "exhausted", attempts: [] };
  if (budget !== undefined) budget.remainingRouteAttempts--;
  const result = await attemptRoute(routeFor(routeId), dependencies.adapters, dependencies.credentials, prompt, {
    isCurrent: async () => !exhausted() && dependencies.isCurrent(),
    ...(budget === undefined ? {} : { signal: budget.signal }),
    ...(budget === undefined ? {} : { timeoutMs: Math.max(1, budget.deadlineMs - budget.now()) }),
    toolFactory: () => dependencies.toolForRoute(routeId, sessionId),
    outputBinding: dependencies.expectedOutput,
    outputValidator,
  });
  if (exhausted()) return { kind: "exhausted", attempts: result.attempts };
  const fresh = await dependencies.isCurrent();
  return fresh ? result : { kind: "cancelled", attempts: result.attempts };
}

/** Executes challengers and advisory synthesis; every route must succeed before a value may be published. */
export async function runSynthesis(dependencies: SynthesisDependencies): Promise<SynthesisOutcome> {
  const attempts: RouteAttemptOutcome<unknown>[] = [];
  const first = await invoke("Challenger1", () => dependencies.challengerOnePrompt(dependencies.primary), (output): ChallengerOneEnvelope => {
    const envelope = parseEnvelope(output, dependencies.expectedOutput);
    if (envelope.kind !== "challenger1" || envelope.payload.kind !== "challenger1") {
      throw new ProviderOutputValidationError("provider output must be a Challenger1 result");
    }
    return envelope as ChallengerOneEnvelope;
  }, dependencies);
  attempts.push(first);
  if (first.kind === "cancelled") return { kind: "stale", attempts };
  if (first.kind === "exhausted") return { kind: "exhausted", routeId: "Challenger1", attempts };
  const challengerOne = first.output.payload;
  const challengerTwo: ChallengerTwoOutput[] = [];
  const prompts = await dependencies.challengerTwoPrompts(challengerOne);
  const promptByCandidate = new Map(prompts.map((item) => [item.candidateId, item.prompt]));
  if (prompts.length !== challengerOne.missedFindings.length || promptByCandidate.size !== prompts.length) {
    throw new ProviderOutputValidationError("Challenger2 prompts must exactly match accepted missed findings");
  }
  for (const finding of challengerOne.missedFindings) {
    const candidateId = finding.id;
    const prompt = promptByCandidate.get(candidateId);
    if (prompt === undefined) throw new ProviderOutputValidationError("Challenger2 prompts must exactly match accepted missed findings");
    const result = await invoke("Challenger2", () => Promise.resolve(prompt), (output): ChallengerTwoEnvelope => {
      const envelope = parseEnvelope(output, dependencies.expectedOutput);
      if (envelope.kind !== "challenger2" || envelope.payload.kind !== "challenger2" || envelope.payload.result.candidateId !== candidateId) {
        throw new ProviderOutputValidationError(`provider output must confirm missed finding ${candidateId}`);
      }
      return envelope as ChallengerTwoEnvelope;
    }, dependencies, candidateId);
    attempts.push(result);
    if (result.kind === "cancelled") return { kind: "stale", attempts };
    if (result.kind === "exhausted") return { kind: "exhausted", routeId: "Challenger2", attempts };
    challengerTwo.push(result.output.payload);
  }
  const synthesis = await invoke("Synthesizer", () => dependencies.synthesizerPrompt(challengerOne, challengerTwo), (output): SynthesizerEnvelope => {
    const envelope = parseEnvelope(output, dependencies.expectedOutput);
    if (envelope.kind !== "synthesizer" || envelope.payload.kind !== "synthesizer") {
      throw new ProviderOutputValidationError("provider output must be a Synthesizer result");
    }
    return envelope as SynthesizerEnvelope;
  }, dependencies);
  attempts.push(synthesis);
  if (synthesis.kind === "cancelled") return { kind: "stale", attempts };
  if (synthesis.kind === "exhausted") return { kind: "exhausted", routeId: "Synthesizer", attempts };
  return { kind: "completed", value: synthesis.output.payload, challengerOne, challengerTwo: Object.freeze(challengerTwo), attempts };
}
