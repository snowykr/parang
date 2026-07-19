import { attemptRoute } from "../providers/attempts.js";
import { routeFor } from "../providers/routes.js";
import { ProviderOutputValidationError, type ProviderAdapterMap, type ProviderCredentials, type ProviderTool, type RouteAttemptOutcome } from "../providers/types.js";
import { parseRouteOutputEnvelopeJson, type PrimaryPerspectiveOutput, type RouteOutputEnvelope, type RouteOutputMetadata } from "../contracts/schemas.js";

export type PrimaryRouteId = "P1" | "P2" | "P3" | "P4" | "P5";
type PrimaryEnvelope = RouteOutputEnvelope & Readonly<{ payload: PrimaryPerspectiveOutput }>;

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
}

async function current(check: () => Promise<boolean>): Promise<boolean> { return check(); }
function parsePrimaryEnvelope(output: string, expected: RouteOutputMetadata): RouteOutputEnvelope {
  try {
    return parseRouteOutputEnvelopeJson(output, expected);
  } catch (error) {
    throw new ProviderOutputValidationError("provider output does not match the route envelope", { cause: error });
  }
}


/** Runs every primary perspective serially. A route outage creates no verdict and no downstream effect. */
export async function runReview(dependencies: ReviewWorkerDependencies): Promise<ReviewWorkerOutcome> {
  const attempts: RouteAttemptOutcome<unknown>[] = [];
  const results = new Map<PrimaryRouteId, PrimaryPerspectiveOutput>();
  for (const routeId of ["P1", "P2", "P3", "P4", "P5"] as const) {
    if (!await current(dependencies.isCurrent)) return { kind: "stale", attempts };
    const prompt = await dependencies.cloneAndBuildPrompt(routeId);
    if (!await current(dependencies.isCurrent)) return { kind: "stale", attempts };
    const outcome = await attemptRoute(routeFor(routeId), dependencies.adapters, dependencies.credentials, prompt, {
      isCurrent: dependencies.isCurrent,
      toolFactory: () => dependencies.toolForRoute(routeId),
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
    if (!fresh || outcome.kind === "cancelled") return { kind: "stale", attempts };
    if (outcome.kind === "exhausted") return { kind: "exhausted", routeId, attempts };
    results.set(routeId, outcome.output.payload);
  }
  return { kind: "completed", results, attempts };
}
