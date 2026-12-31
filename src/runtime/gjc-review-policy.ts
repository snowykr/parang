import { REVIEW_AXES } from "../review/axes.js";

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

/** Read-only coordinator diagnostic after the initial critic cohort succeeds. */
export const REVIEW_PREVIEW_POLICY = Object.freeze({
  name: "review_preview",
  description:
    "Read-only diagnostic for the coordinator after the initial critic cohort. Before your first submission, check the actual v2 draft findings array through the single argument findingsJson, the JSON string of that array. When a conflict is reported, compare it against the original critic submissions; do not delete findings arbitrarily or fit them to the ledger. If a conflict is reported, compare the affected candidates with their original submissions and recheck the entire revised draft within the call limit. This preview is a diagnostic only, not a final judgment: final validation is still required, and it grants no approval, omission or restoration authority. At most 2 calls per session.",
  limit: 2,
});

/**
 * Exit status of a review process that refused its own configuration (EX_CONFIG):
 * a missing provider directory, an unactivated preset, an incomplete credential
 * envelope or handoff, or malformed argv or stdin. Running it again cannot help.
 */
export const REVIEW_CONFIG_EXIT_CODE = 78;
