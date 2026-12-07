import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { loadConfigFile } from "../config/load.js";
import type { CommandRunner } from "../github-user/types.js";
import { validateProvisionedComputeAgentDirectory } from "./compute-wsl.js";
import { validateConfiguredGjcPreset } from "./gjc-profiles.js";
import { buildGjcReviewSandbox } from "./gjc-review-sandbox.js";
import { acquireReviewAuthBroker } from "./review-auth-broker.js";

export type LocalReviewReadiness =
  | { readonly status: "ready" }
  | { readonly status: "blocked" | "offline" | "reconciling"; readonly diagnostic: string };

/** Host-only provisioning evidence, never the HTTP listener's health. Callers
 * cache this expensive namespace/provider probe separately from heartbeats. */
export function createLocalReviewReadinessProbe(options: {
  readonly agentDir: string | undefined;
  readonly configPath: string;
  readonly workspaceRoot: string;
  readonly runner: CommandRunner;
  readonly hardened: boolean;
}): () => Promise<LocalReviewReadiness> {
  return async () => {
    if (!options.agentDir)
      return {
        status: "blocked",
        diagnostic:
          "Provision PARANG_GJC_AGENT_DIR for local reviews and restart the worker; remote environments remain available.",
      };
    if (process.platform !== "linux")
      return {
        status: "blocked",
        diagnostic:
          "Local reviews require Linux with Bubblewrap; use a provisioned remote environment on this controller.",
      };
    if (!options.hardened)
      return {
        status: "blocked",
        diagnostic:
          "Local reviews require worker /proc hardening; repair PR_SET_DUMPABLE support and restart the worker.",
      };
    let diagnostic = "Provision a private, non-linked PARANG_GJC_AGENT_DIR owned by the worker user.";
    let probe: string | undefined;
    try {
      const agentDir = await validateProvisionedComputeAgentDirectory(options.agentDir);
      diagnostic = "Configure gjc.preset in the local GJC model-profile registry; readiness is retried automatically.";
      // Sessions reload the configured preset at execution; a provisioning
      // repair may change either the registry or the selected preset.
      const config = await loadConfigFile(options.configPath);
      await validateConfiguredGjcPreset(config.gjc?.preset, agentDir);
      diagnostic = "Repair the local workspace permissions and Git installation; readiness is retried automatically.";
      await mkdir(options.workspaceRoot, { recursive: true });
      probe = await mkdtemp(join(options.workspaceRoot, ".readiness-"));
      const initialized = await options.runner({
        command: "git",
        args: ["-c", "init.templateDir=", "init", "--quiet", probe],
        cwd: "/",
        env: { PATH: process.env.PATH, HOME: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        timeoutMs: 10_000,
        maxStdoutBytes: 1024,
        maxStderrBytes: 1024,
      });
      if (initialized.exitCode !== 0) return { status: "blocked", diagnostic };
      diagnostic =
        "Repair local GJC provider provisioning and Bubblewrap namespace support; readiness is retried automatically.";
      const sandbox = await buildGjcReviewSandbox({
        cwd: probe,
        agentDir,
        startOutsideCheckout: true,
        acquireAuthBroker: () => acquireReviewAuthBroker(agentDir),
      });
      try {
        const result = await options.runner({
          command: sandbox.command,
          args: [...sandbox.args, "--", "/usr/bin/true"],
          env: sandbox.environment,
          timeoutMs: 10_000,
          maxStdoutBytes: 1024,
          maxStderrBytes: 1024,
        });
        if (result.exitCode !== 0) return { status: "blocked", diagnostic };
      } finally {
        await sandbox.provider.cleanup();
      }
      return { status: "ready" };
    } catch {
      // SDK, provider and command errors may contain credentials or source.
      // Persist only the fixed remediation for the failed provisioning stage.
      return { status: "blocked", diagnostic };
    } finally {
      if (probe !== undefined) await rm(probe, { recursive: true, force: true });
    }
  };
}
