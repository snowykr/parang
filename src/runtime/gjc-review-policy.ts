import { REVIEW_AXES } from "../review/axes.js";

export const GJC_REVIEW_POLICY_MODES = ["v4/off", "v4/equivalence-v1"] as const;
export type GjcReviewPolicyMode = (typeof GJC_REVIEW_POLICY_MODES)[number];
export const DEFAULT_GJC_REVIEW_POLICY_MODE: GjcReviewPolicyMode = "v4/off";

export function resolveGjcReviewPolicyMode(mode: unknown): GjcReviewPolicyMode {
  if (mode === undefined) return DEFAULT_GJC_REVIEW_POLICY_MODE;
  if (mode === "v4/off" || mode === "v4/equivalence-v1") return mode;
  throw new TypeError(`Unsupported GJC review policy mode: ${typeof mode === "string" ? mode : typeof mode}`);
}

/** SDK-enforced tool policy shared by the host policy identity and analysis subprocess. */
export const GJC_REVIEW_EXECUTION_POLICY = Object.freeze({
  spawns: "critic",
  toolNames: ["read", "find", "search", "bash", "task", "subagent"],
  discoverableToolAllowedNames: ["task", "subagent"],
  bashAllowedPrefixes: ["git status", "git log", "git show", "git diff", "git blame", "git rev-parse", "git ls-files"],
  disableExtensionDiscovery: true,
  extensions: [],
  enableMcpAutoload: false,
  enableMCP: false,
  enableLsp: false,
  skipPythonPreflight: true,
  skills: [],
  rules: [],
  contextFiles: [],
  promptTemplates: [],
  slashCommands: [],
});

/** Model-facing task contract until the initial cohort succeeds, not SDK session options. */
export const INITIAL_CRITIC_TASK_POLICY = Object.freeze({
  description: `Launch independent review critics with agent "critic". Initially use ONE batch with task IDs exactly ${REVIEW_AXES.join(", ")}, one critic per axis.
If the initial call scheduled nothing, correct it and resubmit the full batch. Once scheduled, relaunch only missing axes with no running critic or accepted submission, including failed starts, in one batch. Use fresh critics with the same axis IDs (at most two replacements per axis).
Set inheritContext to "none" on every task. Omit top-level context entirely. Give each critic a separate, self-contained assignment with the original review facts and its axis scope, never another critic's conclusions. Require yield.result.data.
For more than 4 tasks include spawnPlan with whyParallel, whyNotLocal, independence, expectedReceiptShape and maxInlineTokens. Use subagent await for running critics until all settle.`,
  omittedTopLevelField: "context",
  requiredTaskField: "inheritContext",
  inheritContext: "none",
});

/** Coordinator-only reference after the initial cohort succeeds. */
export const CANDIDATE_LEDGER_POLICY = Object.freeze({
  header: "Review candidate ledger v1",
  guidance:
    "Reconcile each key against its original submission. Shared title or citation groups do not establish identity. This ledger grants no restoration authority.",
  footer: "End review candidate ledger",
  maxBytes: 4096,
});

/** Exact cross-axis candidate union rules; normalized text never merges candidates. */
export const CANDIDATE_MERGE_POLICY = Object.freeze({
  originalText: "code-point-exact",
  witness: "complete-exact",
  disposition: "severity-blocking-exact",
  normalization: "forbidden",
  crossAxisOnly: true,
  uniqueMapping: true,
  provisionalOwnerBeforeAttribution: true,
  confirmOncePerOwnerWitness: true,
});

/** Read-only coordinator diagnostic after the initial critic cohort succeeds. */
export const REVIEW_PREVIEW_POLICY = Object.freeze({
  name: "review_preview",
  description:
    "Read-only diagnostic for the coordinator after the initial critic cohort. Before your first submission, check the actual v2 draft findings array through the single argument findingsJson, the JSON string of that array. When a conflict is reported, compare it against the original critic submissions; do not delete findings arbitrarily or fit them to the ledger. When a conflict is unresolved, report only the unresolved key's 0-based draft position and its current owner; treat key positions as diagnostic locations, not findings or proof. If a conflict is reported, compare the affected candidates with their original submissions and recheck the entire revised draft within the call limit. This preview is a diagnostic only, not a final judgment: final validation is still required, and it grants no approval, omission, restoration or equivalence authority. At most 2 calls per session and 4096 bytes.",
  limit: 2,
  maxBytes: 4096,
  positionBase: 0,
});

/** Optional post-verification equivalence work is disabled in the default mode. */
export const EQUIVALENCE_POLICY_OFF = Object.freeze({
  mode: "off",
  maxExtraTasks: 0,
  maxBatches: 0,
  retries: 0,
  requiresMandatoryComplete: false,
  fresh: false,
  omittedTopLevelField: "context",
  inheritContext: "none",
  onePairPerTask: false,
  fallback: "F_host",
  cutoff: null,
});

const EQUIVALENCE_CUTOFF_POLICY = Object.freeze({
  outerDeadlineUnchanged: true,
  reserveHandoffMargin: true,
  startBeforeCutoff: true,
  scopedCancel: true,
  discardLateResults: true,
  deliverFHostBeforeOuterDeadline: true,
});

/** Optional equivalence work only under the separately qualified v1 mode. */
export const EQUIVALENCE_POLICY_V1 = Object.freeze({
  mode: "equivalence-v1",
  maxExtraTasks: 2,
  maxBatches: 1,
  retries: 0,
  requiresMandatoryComplete: true,
  fresh: true,
  omittedTopLevelField: "context",
  inheritContext: "none",
  onePairPerTask: true,
  fallback: "F_host",
  cutoff: EQUIVALENCE_CUTOFF_POLICY,
});

/**
 * Exit status of a review process that refused its own configuration (EX_CONFIG):
 * a missing provider directory, an unactivated preset, an incomplete credential
 * envelope or handoff, or malformed argv or stdin. Running it again cannot help.
 */
export const REVIEW_CONFIG_EXIT_CODE = 78;
