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
