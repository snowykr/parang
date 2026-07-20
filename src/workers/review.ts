import { attemptRoute } from "../providers/attempts.js";
import { routeFor } from "../providers/routes.js";
import { ProviderOutputValidationError, type ProviderAdapterMap, type ProviderCredentials, type ProviderTool, type RouteAttemptOutcome } from "../providers/types.js";
import { parseRouteOutputEnvelopeJson, RouteOutputValidationError, type PrimaryPerspectiveOutput, type RouteOutputEnvelope, type RouteOutputMetadata } from "../contracts/schemas.js";

export type PrimaryRouteId = "P1" | "P2" | "P3" | "P4" | "P5";
type PrimaryEnvelope = RouteOutputEnvelope & Readonly<{ payload: PrimaryPerspectiveOutput }>;

/** A single review may invoke at most five primaries, fifty Challenger2 routes, and two other routes. */
export const MAX_REVIEW_ROUTE_ATTEMPTS = 57;
export interface ReviewWideBudget {
  readonly deadlineMs: number;
  remainingRouteAttempts: number;
  readonly signal: AbortSignal;
  readonly now: () => number;
  dispose(): void;
}
export function createReviewWideBudget(
  deadlineMs = Date.now() + 3_600_000,
  remainingRouteAttempts = MAX_REVIEW_ROUTE_ATTEMPTS,
): ReviewWideBudget {
  const controller = new AbortController();
  const delay = Math.max(0, deadlineMs - Date.now());
  const timer = setTimeout(() => controller.abort(), delay);
  return { deadlineMs, remainingRouteAttempts, signal: controller.signal, now: Date.now, dispose: () => clearTimeout(timer) };
}
function budgetExhausted(budget: ReviewWideBudget): boolean {
  return budget.signal.aborted || budget.now() >= budget.deadlineMs || budget.remainingRouteAttempts <= 0;
}
export type ReviewWorkerOutcome =
  | { readonly kind: "completed"; readonly results: ReadonlyMap<PrimaryRouteId, PrimaryPerspectiveOutput>; readonly attempts: readonly RouteAttemptOutcome<unknown>[] }
  | { readonly kind: "stale"; readonly attempts: readonly RouteAttemptOutcome<unknown>[] }
  | { readonly kind: "exhausted"; readonly routeId: PrimaryRouteId; readonly attempts: readonly RouteAttemptOutcome<unknown>[] };

export interface ReviewWorkerDependencies {
  readonly adapters: ProviderAdapterMap;
  readonly credentials: ProviderCredentials;
  /** Must verify both current GitHub head and PASSED CI for that exact head. */
  readonly isCurrent: () => Promise<boolean>;
  /** Metadata every provider envelope must exactly bind before its payload is used. */
  readonly expectedOutput: RouteOutputMetadata;
  /** Called only after the CI/current-head guard has passed. */
  readonly cloneAndBuildPrompt: (routeId: PrimaryRouteId) => Promise<string>;
  readonly toolForRoute: (routeId: PrimaryRouteId) => ProviderTool;
  /** Shared with synthesis; a route is never invoked after its deadline or allocation is exhausted. */
  readonly budget?: ReviewWideBudget;
}

async function current(check: () => Promise<boolean>): Promise<boolean> { return check(); }
function parsePrimaryEnvelope(output: string, expected: RouteOutputMetadata): RouteOutputEnvelope {
  try {
    return parseRouteOutputEnvelopeJson(output, expected);
  } catch (error) {
    throw new ProviderOutputValidationError("provider output does not match the route envelope", error instanceof RouteOutputValidationError && error.repairable, { cause: error });
  }
}


/** Runs every primary perspective serially. A route outage creates no verdict and no downstream effect. */
export async function runReview(dependencies: ReviewWorkerDependencies): Promise<ReviewWorkerOutcome> {
  const attempts: RouteAttemptOutcome<unknown>[] = [];
  const results = new Map<PrimaryRouteId, PrimaryPerspectiveOutput>();
  const budget = dependencies.budget;
  for (const routeId of ["P1", "P2", "P3", "P4", "P5"] as const) {
    if (budget !== undefined && budgetExhausted(budget)) return { kind: "exhausted", routeId, attempts };
    if (!await current(dependencies.isCurrent)) return { kind: "stale", attempts };
    const prompt = await dependencies.cloneAndBuildPrompt(routeId);
    if (!await current(dependencies.isCurrent)) return { kind: "stale", attempts };
    if (budget !== undefined && budgetExhausted(budget)) return { kind: "exhausted", routeId, attempts };
    if (budget !== undefined) budget.remainingRouteAttempts--;
    const outcome = await attemptRoute<PrimaryEnvelope>(routeFor(routeId), dependencies.adapters, dependencies.credentials, prompt, {
      isCurrent: async () => (budget === undefined || !budgetExhausted(budget)) && dependencies.isCurrent(),
      ...(budget === undefined ? {} : { signal: budget.signal }),
      ...(budget === undefined ? {} : { timeoutMs: Math.max(1, budget.deadlineMs - budget.now()) }),
      toolFactory: () => dependencies.toolForRoute(routeId),
      outputBinding: dependencies.expectedOutput,
      outputValidator: (output): PrimaryEnvelope => {
        const decoded = parsePrimaryEnvelope(output, dependencies.expectedOutput);
        if (decoded.kind !== "primary" || decoded.payload.kind !== "primary" || decoded.payload.perspectiveId !== routeId) {
          throw new ProviderOutputValidationError(`provider output must be the ${routeId} primary perspective`);
        }
        return decoded as PrimaryEnvelope;
      },
    });
    const fresh = await current(dependencies.isCurrent);
    attempts.push(outcome);
    if (budget !== undefined && budgetExhausted(budget)) return { kind: "exhausted", routeId, attempts };
    if (!fresh || outcome.kind === "cancelled") return { kind: "stale", attempts };
    if (outcome.kind === "exhausted") return { kind: "exhausted", routeId, attempts };
    results.set(routeId, outcome.output.payload);
  }
  return { kind: "completed", results, attempts };
}
