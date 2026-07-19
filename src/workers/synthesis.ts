import { attemptRoute } from "../providers/attempts.js";
import { routeFor } from "../providers/routes.js";
import { ProviderOutputValidationError, type OutputValidator, type ProviderAdapterMap, type ProviderCredentials, type ProviderTool, type RouteAttemptOutcome } from "../providers/types.js";
import { parseRouteOutputEnvelopeJson, type ChallengerOneOutput, type ChallengerTwoOutput, type PrimaryPerspectiveOutput, type RouteOutputEnvelope, type RouteOutputMetadata, type SynthesizerOutput } from "../contracts/schemas.js";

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
}

function parseEnvelope(output: string, expected: RouteOutputMetadata): RouteOutputEnvelope {
  try {
    return parseRouteOutputEnvelopeJson(output, expected);
  } catch (error) {
    throw new ProviderOutputValidationError("provider output does not match the route envelope", { cause: error });
  }
}

interface RouteDependencies {
  readonly adapters: ProviderAdapterMap;
  readonly credentials: ProviderCredentials;
  readonly isCurrent: () => Promise<boolean>;
  readonly toolForRoute: (routeId: "Challenger1" | "Challenger2" | "Synthesizer", sessionId?: string) => ProviderTool;
}

async function invoke<T>(
  routeId: "Challenger1" | "Challenger2" | "Synthesizer",
  prompt: string,
  outputValidator: OutputValidator<T>,
  dependencies: RouteDependencies,
  sessionId?: string,
): Promise<RouteAttemptOutcome<T>> {
  if (!await dependencies.isCurrent()) return { kind: "cancelled", attempts: [] };
  const result = await attemptRoute(routeFor(routeId), dependencies.adapters, dependencies.credentials, prompt, {
    isCurrent: dependencies.isCurrent,
    toolFactory: () => dependencies.toolForRoute(routeId, sessionId),
    outputValidator,
  });
  const fresh = await dependencies.isCurrent();
  return fresh ? result : { kind: "cancelled", attempts: result.attempts };
}

/** Executes challengers and advisory synthesis; every route must succeed before a value may be published. */
export async function runSynthesis(dependencies: SynthesisDependencies): Promise<SynthesisOutcome> {
  const attempts: RouteAttemptOutcome<unknown>[] = [];
  const first = await invoke("Challenger1", await dependencies.challengerOnePrompt(dependencies.primary), (output): ChallengerOneEnvelope => {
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
  for (const { candidateId, prompt } of await dependencies.challengerTwoPrompts(challengerOne)) {
    const result = await invoke("Challenger2", prompt, (output): ChallengerTwoEnvelope => {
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
  const synthesis = await invoke("Synthesizer", await dependencies.synthesizerPrompt(challengerOne, challengerTwo), (output): SynthesizerEnvelope => {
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
