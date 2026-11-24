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
import { loadEffectiveModelProfiles } from "@gajae-code/coding-agent/config/model-preset-registry";
import { resolveModelProfileName } from "@gajae-code/coding-agent/config/model-profile-contract";
import { ModelsConfigFile } from "@gajae-code/coding-agent/config/model-registry";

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
