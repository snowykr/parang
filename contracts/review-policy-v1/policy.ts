export const REVIEW_POLICY_VERSION = "review-policy-v6" as const;
export const CONFIRMED_CONFIDENCE = 0.8 as const;
export const PARANG_FOOTER = "[repo owner's parang agent 🔹]" as const;

export const VERDICTS = ["OWNER_CONFIRMATION_REQUIRED", "REQUEST_CHANGES", "MERGE_READY"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const PRIORITIES = ["P0", "P1", "P2", "P3"] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface PerspectiveV1 {
  readonly id: "P1" | "P2" | "P3" | "P4" | "P5";
  readonly name: string;
  readonly scope: string;
}

export const PERSPECTIVES_V1: readonly PerspectiveV1[] = Object.freeze([
  { id: "P1", name: "Intent/Policy/Contract", scope: "user and PR goals, repository policy, API and compatibility, and scope creep; specification before style" },
  { id: "P2", name: "Architecture/Correctness/Failure", scope: "boundaries, ownership, dataflow, lifecycle, concurrency, errors, root cause, fallback, bypass, and material performance" },
  { id: "P3", name: "Security/Privacy/Trust", scope: "input, authentication, authorization, secrets, injection, paths, network, supply chain, and privacy" },
  { id: "P4", name: "Verification/Tests/CI", scope: "supplied current-head CI artifacts and changed tests; never execute PR code" },
  { id: "P5", name: "Context/Compatibility/Platform", scope: "callsites, history, linked records, migrations, docs, generated and bundled outputs, package, install, and platform" },
]);

export const PROVIDERS = ["codex_oauth", "kimi_code_oauth", "opencode_go_api", "openrouter_api"] as const;
export type Provider = (typeof PROVIDERS)[number];
export type Reasoning = "low" | "medium" | "high" | "xhigh";
export type RouteId = PerspectiveV1["id"] | "Challenger1" | "Challenger2" | "Synthesizer";
/** Ordered runtime execution routes; the provider runtime derives its table from this source. */
export const DEFAULT_PROVIDER_ROUTE_IDS_V1 = Object.freeze([
  "P1",
  "P2",
  "P3",
  "P4",
  "P5",
  "Challenger1",
  "Challenger2",
  "Synthesizer",
] as const satisfies readonly RouteId[]);

export interface ProviderTargetV1 {
  readonly provider: Provider;
  readonly model: string;
  readonly reasoning: Reasoning;
}
export interface RouteContractV1 {
  readonly primary: ProviderTargetV1;
  readonly fallbacks: readonly ProviderTargetV1[];
}

const frozenRoute = (primary: ProviderTargetV1, ...fallbacks: readonly ProviderTargetV1[]): RouteContractV1 =>
  Object.freeze({ primary: Object.freeze(primary), fallbacks: Object.freeze(fallbacks.map((fallback) => Object.freeze(fallback))) });

export const DEFAULT_PROVIDER_ROUTES_V1: Readonly<Record<RouteId, RouteContractV1>> = Object.freeze({
  P1: frozenRoute({ provider: "codex_oauth", model: "gpt-5.6-luna", reasoning: "high" }, { provider: "openrouter_api", model: "anthropic/claude-sonnet-4", reasoning: "high" }, { provider: "kimi_code_oauth", model: "kimi-k2", reasoning: "high" }, { provider: "opencode_go_api", model: "gpt-5-codex", reasoning: "medium" }),
  P2: frozenRoute({ provider: "codex_oauth", model: "gpt-5.6-terra", reasoning: "high" }, { provider: "kimi_code_oauth", model: "kimi-k2", reasoning: "high" }, { provider: "opencode_go_api", model: "gpt-5-codex", reasoning: "medium" }, { provider: "openrouter_api", model: "openai/gpt-5", reasoning: "high" }),
  P3: frozenRoute({ provider: "codex_oauth", model: "gpt-5.6-terra", reasoning: "xhigh" }, { provider: "openrouter_api", model: "openai/gpt-5", reasoning: "high" }, { provider: "kimi_code_oauth", model: "kimi-k2", reasoning: "high" }, { provider: "opencode_go_api", model: "gpt-5-codex", reasoning: "high" }),
  P4: frozenRoute({ provider: "codex_oauth", model: "gpt-5.6-luna", reasoning: "low" }, { provider: "opencode_go_api", model: "gpt-5-codex", reasoning: "medium" }, { provider: "kimi_code_oauth", model: "kimi-k2", reasoning: "medium" }, { provider: "openrouter_api", model: "openai/gpt-5", reasoning: "medium" }),
  P5: frozenRoute({ provider: "codex_oauth", model: "gpt-5.6-terra", reasoning: "low" }, { provider: "kimi_code_oauth", model: "kimi-k2", reasoning: "medium" }, { provider: "openrouter_api", model: "anthropic/claude-sonnet-4", reasoning: "medium" }, { provider: "opencode_go_api", model: "gpt-5-codex", reasoning: "medium" }),
  Challenger1: frozenRoute({ provider: "codex_oauth", model: "gpt-5.6-terra", reasoning: "xhigh" }, { provider: "kimi_code_oauth", model: "kimi-k2", reasoning: "high" }, { provider: "opencode_go_api", model: "gpt-5-codex", reasoning: "high" }, { provider: "openrouter_api", model: "openai/gpt-5", reasoning: "high" }),
  Challenger2: frozenRoute({ provider: "codex_oauth", model: "gpt-5.6-terra", reasoning: "xhigh" }, { provider: "opencode_go_api", model: "gpt-5-codex", reasoning: "high" }, { provider: "openrouter_api", model: "openai/gpt-5", reasoning: "high" }, { provider: "kimi_code_oauth", model: "kimi-k2", reasoning: "high" }),
  Synthesizer: frozenRoute({ provider: "codex_oauth", model: "gpt-5.6-sol", reasoning: "low" }, { provider: "openrouter_api", model: "openai/gpt-5", reasoning: "medium" }, { provider: "kimi_code_oauth", model: "kimi-k2", reasoning: "medium" }, { provider: "opencode_go_api", model: "gpt-5-codex", reasoning: "medium" }),
});

export type Completion = "COMPLETE" | "INCONCLUSIVE";
export type ChallengeDisposition = "CONFIRM" | "REJECT" | "DUPLICATE" | "CHANGE_PRIORITY";
export const CHALLENGER1_CONTRACT = "Exactly one CONFIRM, REJECT, DUPLICATE, or CHANGE_PRIORITY disposition per candidate; search for missed findings even with zero candidates." as const;
export const CHALLENGER2_CONTRACT = "Exactly one disposition per supplied missed finding; return no missed findings and perform no third discovery pass." as const;
export const SYNTHESIZER_CONTRACT = "Map supplied primary and challenge records only, preserve provenance, flatten duplicates, record conflicts, and emit an advisory outcome only." as const;

export interface VerdictInputsV1 {
  readonly invalidOrIncomplete: boolean;
  readonly unresolved: boolean;
  readonly humanPolicyChoice: boolean;
  readonly canonicalFindings: readonly { readonly priority: Priority; readonly confidence: number }[];
}

/** Deterministic server-side verdict mapping; model output never sets a blocker. */
export function deriveVerdictV1(inputs: VerdictInputsV1): Verdict {
  const blocking = inputs.canonicalFindings.filter((finding) => finding.priority === "P0" || finding.priority === "P1");
  if (inputs.invalidOrIncomplete || inputs.unresolved || inputs.humanPolicyChoice || blocking.some((finding) => finding.confidence < CONFIRMED_CONFIDENCE)) return "OWNER_CONFIRMATION_REQUIRED";
  if (blocking.some((finding) => finding.confidence >= CONFIRMED_CONFIDENCE)) return "REQUEST_CHANGES";
  return "MERGE_READY";
}
