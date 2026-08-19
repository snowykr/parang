import { canonicalizeJson, sha256Hex, type JsonValue } from "../../src/contracts/canonical.js";
import { GJC_PROMPT_POLICY_BINDING_V1, GJC_PROMPT_POLICY_DIGEST_V1 } from "./prompts.js";

/** Host-owned execution binding for the direct low-level GJC route/result contract. */
export const GJC_REVIEW_EXECUTION_POLICY_VERSION = "gjc-direct-lunamaxxing-v1" as const;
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

export type Reasoning = "low" | "medium" | "high" | "xhigh";
export type RouteId = PerspectiveV1["id"] | "Challenger1" | "Challenger2" | "Synthesizer";
/** Ordered direct GJC execution routes. */
export const GJC_ROUTE_IDS_V1 = Object.freeze([
  "P1",
  "P2",
  "P3",
  "P4",
  "P5",
  "Challenger1",
  "Challenger2",
  "Synthesizer",
] as const satisfies readonly RouteId[]);

/** Maximum UTF-8 output bytes accepted from a GJC route. */
export const GJC_MAX_OUTPUT_BYTES_V1 = 8_388_608 as const;
export const GJC_SDK_PACKAGE_V1 = "@gajae-code/agent-core" as const;
export const GJC_SDK_VERSION_V1 = "0.14.0" as const;
export const GJC_SDK_BUILD_V1 = `${GJC_SDK_PACKAGE_V1}@${GJC_SDK_VERSION_V1}` as const;
/** Source bundled profile name for the pinned direct executor equivalent. */
export const GJC_MODEL_PRESET_V1 = "lunamaxxing" as const;
/** Exact low-level model and reasoning selection used by the direct executor. */
export const GJC_DIRECT_LUNAMAXXING_SELECTOR_V1 = "openai-codex/gpt-5.6-luna:xhigh" as const;
/** The direct executor mirrors only the bundled profile's executor selection. */
export const GJC_LUNAMAXXING_EQUIVALENCE_V1 = Object.freeze({
  profile: GJC_MODEL_PRESET_V1,
  role: "executor",
  selector: GJC_DIRECT_LUNAMAXXING_SELECTOR_V1,
  rationale: "Direct low-level Agent execution uses the bundled LunaMaxxing executor selection without activating the high-level SDK session profile.",
});
/** Derived from the canonical prompt policy; never hand-maintain this digest. */
export { GJC_PROMPT_POLICY_BINDING_V1, GJC_PROMPT_POLICY_DIGEST_V1 };

export type GjcRouteSpecV1 = Readonly<{
  readonly routeId: RouteId;
  readonly modelId: string;
  readonly reasoning: Reasoning;
  readonly sdkPackage: typeof GJC_SDK_PACKAGE_V1;
  readonly sdkVersion: typeof GJC_SDK_VERSION_V1;
  readonly sdkBuild: typeof GJC_SDK_BUILD_V1;
  readonly promptPolicyDigest: typeof GJC_PROMPT_POLICY_DIGEST_V1;
  readonly maxOutputBytes: typeof GJC_MAX_OUTPUT_BYTES_V1;
}>;

/** Closed route bindings used by the host-owned GJC execution path. */
export const GJC_ROUTE_SPECS_V1: Readonly<Record<RouteId, GjcRouteSpecV1>> = Object.freeze({
  P1: Object.freeze({ routeId: "P1", modelId: "openai-codex/gpt-5.6-luna", reasoning: "xhigh", sdkPackage: GJC_SDK_PACKAGE_V1, sdkVersion: GJC_SDK_VERSION_V1, sdkBuild: GJC_SDK_BUILD_V1, promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1, maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1 }),
  P2: Object.freeze({ routeId: "P2", modelId: "openai-codex/gpt-5.6-luna", reasoning: "xhigh", sdkPackage: GJC_SDK_PACKAGE_V1, sdkVersion: GJC_SDK_VERSION_V1, sdkBuild: GJC_SDK_BUILD_V1, promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1, maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1 }),
  P3: Object.freeze({ routeId: "P3", modelId: "openai-codex/gpt-5.6-luna", reasoning: "xhigh", sdkPackage: GJC_SDK_PACKAGE_V1, sdkVersion: GJC_SDK_VERSION_V1, sdkBuild: GJC_SDK_BUILD_V1, promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1, maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1 }),
  P4: Object.freeze({ routeId: "P4", modelId: "openai-codex/gpt-5.6-luna", reasoning: "xhigh", sdkPackage: GJC_SDK_PACKAGE_V1, sdkVersion: GJC_SDK_VERSION_V1, sdkBuild: GJC_SDK_BUILD_V1, promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1, maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1 }),
  P5: Object.freeze({ routeId: "P5", modelId: "openai-codex/gpt-5.6-luna", reasoning: "xhigh", sdkPackage: GJC_SDK_PACKAGE_V1, sdkVersion: GJC_SDK_VERSION_V1, sdkBuild: GJC_SDK_BUILD_V1, promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1, maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1 }),
  Challenger1: Object.freeze({ routeId: "Challenger1", modelId: "openai-codex/gpt-5.6-luna", reasoning: "xhigh", sdkPackage: GJC_SDK_PACKAGE_V1, sdkVersion: GJC_SDK_VERSION_V1, sdkBuild: GJC_SDK_BUILD_V1, promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1, maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1 }),
  Challenger2: Object.freeze({ routeId: "Challenger2", modelId: "openai-codex/gpt-5.6-luna", reasoning: "xhigh", sdkPackage: GJC_SDK_PACKAGE_V1, sdkVersion: GJC_SDK_VERSION_V1, sdkBuild: GJC_SDK_BUILD_V1, promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1, maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1 }),
  Synthesizer: Object.freeze({ routeId: "Synthesizer", modelId: "openai-codex/gpt-5.6-luna", reasoning: "xhigh", sdkPackage: GJC_SDK_PACKAGE_V1, sdkVersion: GJC_SDK_VERSION_V1, sdkBuild: GJC_SDK_BUILD_V1, promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1, maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1 }),
});

export type Completion = "COMPLETE" | "INCONCLUSIVE";
export type ChallengeDisposition = "CONFIRM" | "REJECT" | "DUPLICATE" | "CHANGE_PRIORITY";
export const CHALLENGER1_CONTRACT = "Exactly one CONFIRM, REJECT, DUPLICATE, or CHANGE_PRIORITY disposition per candidate; search for missed findings even with zero candidates." as const;
export const CHALLENGER2_CONTRACT = "Exactly one disposition per supplied missed finding; return no missed findings and perform no third discovery pass." as const;
export const SYNTHESIZER_CONTRACT = "Map supplied primary and challenge records only, preserve provenance, flatten duplicates, record conflicts, and emit an advisory outcome only." as const;

/**
 * Canonical full binding for the host-owned GJC review contract. This is the
 * shared source of truth for policy identity, sealed policy evidence, and the
 * prompt digest carried by every route specification. Keep derived IDs tied
 * to this representation instead of maintaining parallel version literals.
 */
export const GJC_POLICY_BINDING_V1 = Object.freeze({
  schemaVersion: 1,
  review: Object.freeze({
    confirmedConfidence: CONFIRMED_CONFIDENCE,
    footer: PARANG_FOOTER,
    priorities: PRIORITIES,
    perspectives: PERSPECTIVES_V1,
    verdicts: VERDICTS,
    challenger1Contract: CHALLENGER1_CONTRACT,
    challenger2Contract: CHALLENGER2_CONTRACT,
    synthesizerContract: SYNTHESIZER_CONTRACT,
  }),
  prompts: GJC_PROMPT_POLICY_BINDING_V1,
  execution: Object.freeze({
    version: GJC_REVIEW_EXECUTION_POLICY_VERSION,
    routeIds: GJC_ROUTE_IDS_V1,
    routes: GJC_ROUTE_SPECS_V1,
    maxOutputBytes: GJC_MAX_OUTPUT_BYTES_V1,
    sdkPackage: GJC_SDK_PACKAGE_V1,
    sdkVersion: GJC_SDK_VERSION_V1,
    sdkBuild: GJC_SDK_BUILD_V1,
    modelPreset: GJC_MODEL_PRESET_V1,
    directExecutorSelector: GJC_DIRECT_LUNAMAXXING_SELECTOR_V1,
    lunamaxxingEquivalence: GJC_LUNAMAXXING_EQUIVALENCE_V1,
    promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1,
  }),
});

/** SHA-256 of the complete effective GJC review policy representation. */
export const GJC_POLICY_BINDING_DIGEST_V1 = sha256Hex(canonicalizeJson(GJC_POLICY_BINDING_V1 as unknown as JsonValue));

/** Rotated policy version whose value changes with every effective policy change. */
export const REVIEW_POLICY_VERSION = `review-policy-v7-${GJC_POLICY_BINDING_DIGEST_V1}`;
/** Review-input/sealed-evidence policy ID derived exactly as the runtime binds it. */
export const REVIEW_POLICY_ID_V1 = sha256Hex(REVIEW_POLICY_VERSION);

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
