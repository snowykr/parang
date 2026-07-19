import {
  DEFAULT_PROVIDER_ROUTE_IDS_V1,
  DEFAULT_PROVIDER_ROUTES_V1,
  type ProviderTargetV1,
  type RouteId,
} from "../../contracts/review-policy-v1/policy.js";
import type { ProviderTarget, RouteConfig } from "./types.js";

function providerTarget(target: ProviderTargetV1): ProviderTarget {
  return Object.freeze({ providerId: target.provider, model: target.model, reasoning: target.reasoning });
}

function routeConfig(routeId: RouteId): RouteConfig {
  const route = DEFAULT_PROVIDER_ROUTES_V1[routeId];
  return Object.freeze({
    routeId,
    primary: providerTarget(route.primary),
    fallbacks: Object.freeze(route.fallbacks.map(providerTarget)),
  });
}

export const ROUTES: readonly RouteConfig[] = Object.freeze(DEFAULT_PROVIDER_ROUTE_IDS_V1.map(routeConfig));

export function routeFor(routeId: RouteConfig["routeId"]): RouteConfig {
  const route = ROUTES.find((candidate) => candidate.routeId === routeId);
  if (route === undefined) {
    throw new Error(`Unknown provider route: ${routeId}`);
  }
  return route;
}
