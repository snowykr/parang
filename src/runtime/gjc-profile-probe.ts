/**
 * Lists the model profiles a review session over `<agentDir>` can activate,
 * read by the pinned SDK exactly as session activation reads them: the
 * built-in profiles, the accepted preset registry and `models.yml`.
 *
 * It runs as its own process because the SDK loads `<agentDir>/.env` into the
 * importing process's environment; the worker and the CLI never import it.
 * Usage: gjc-profile-probe.ts <agentDir> <preset>. Prints a JSON array of names.
 */
import { join } from "node:path";
import { disableProcessDumpable } from "./process-hardening.js";

// The SDK may load provider .env credentials at import time, so harden before
// those imports against other same-uid host processes. The sandbox's user
// namespace already keeps running reviews out of this process.
if (process.platform === "linux" && !disableProcessDumpable()) {
  process.stderr.write("GJC profile probe /proc hardening failed\n");
  process.exit(1);
}
const [{ loadEffectiveModelProfiles }, { resolveModelProfileName }, { ModelsConfigFile }] = await Promise.all([
  import("@gajae-code/coding-agent/config/model-preset-registry"),
  import("@gajae-code/coding-agent/config/model-profile-contract"),
  import("@gajae-code/coding-agent/config/model-registry"),
]);

const [agentDir, preset] = process.argv.slice(2);
if (!agentDir || !preset) {
  process.stderr.write("Expected the GJC agent directory and the preset\n");
  process.exit(2);
}
const models = ModelsConfigFile.relocate(join(agentDir, "models.yml")).tryLoad();
if (models.status === "error") {
  process.stderr.write(`${models.error.message}\n`);
  process.exit(1);
}
const profiles = loadEffectiveModelProfiles(models.status === "ok" ? models.value.profiles : undefined, agentDir);
const names = [...profiles.keys()];
// A legacy profile name activates as its replacement.
if (!profiles.has(preset) && profiles.has(resolveModelProfileName(preset, profiles))) names.push(preset);
await Bun.write(Bun.stdout, JSON.stringify(names));
process.exit(0);
