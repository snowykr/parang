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

/**
 * Exit status of a review process that refused its own configuration (EX_CONFIG):
 * a missing provider directory, an unactivated preset, an incomplete credential
 * envelope or handoff, or malformed argv or stdin. Running it again cannot help.
 */
export const REVIEW_CONFIG_EXIT_CODE = 78;
