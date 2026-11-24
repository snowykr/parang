import { fileURLToPath } from "node:url";
import { GjcPresetError, resolveGjcPreset, resolveValidatedGjcPreset } from "../config/gjc-preset.js";

const PROBE_ENTRYPOINT = fileURLToPath(new URL("./gjc-profile-probe.ts", import.meta.url));

/** The model profiles a review session in `agentDir` can activate, as the pinned SDK reads them. */
export async function gjcProfileRegistry(agentDir: string, preset: string): Promise<ReadonlySet<string>> {
  const child = Bun.spawn([process.execPath, PROBE_ENTRYPOINT, agentDir, preset], {
    // The same provider-directory context a GJC process gets, and nothing of the caller's.
    env: { PATH: "/usr/bin:/bin", GJC_CODING_AGENT_DIR: agentDir },
    cwd: "/",
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new GjcPresetError(
      `Unable to read GJC model profiles from ${agentDir}: ${stderr.trim().slice(-2_000) || `exit code ${code}`}`,
    );
  return new Set(JSON.parse(stdout) as string[]);
}

/** Resolves the configured preset and refuses one a review session in `agentDir` could not activate. */
export async function validateConfiguredGjcPreset(value: unknown, agentDir: string): Promise<string> {
  const profiles = await gjcProfileRegistry(agentDir, resolveGjcPreset(value));
  try {
    return resolveValidatedGjcPreset(value, profiles);
  } catch (error) {
    if (!(error instanceof GjcPresetError)) throw error;
    throw new GjcPresetError(
      `${error.message}; the profiles in ${agentDir} are ${[...profiles].sort().join(", ") || "none"}`,
    );
  }
}
