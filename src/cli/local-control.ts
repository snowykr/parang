import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfigFile } from "../config/load.js";
import {
  createEnvironmentControls,
  executeEnvironmentOperation,
  isEnvironmentOperation,
} from "../control/environments.js";
import { ControlError, type ControlOperation, type ControlService } from "../control/protocol.js";
import { createControlService } from "../control/service.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
import { notificationTargetsConfigured } from "../notifications/outbox.js";
import { redactLogFields } from "../observability/logger.js";
import { gjcReviewPolicyDigest } from "../runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../runtime/production.js";
import { ComputeEnvironmentStore } from "../storage/compute-environments.js";
import { createControlReviewReader } from "../storage/control-reviews.js";
import { DatabaseSchemaError, ParangDatabase } from "../storage/database.js";
import { Repositories } from "../storage/repositories.js";
import { createControlClient } from "./control-client.js";
import type { ControlPlaneRuntime } from "./daemon/lifecycle.js";
import { createDashboardControls, createReviewIngress } from "./daemon/run.js";
import {
  createProductionRepositoryCliApi,
  createProductionRepositoryCliApiFromEnvironment,
  type RepositoryCliApi,
} from "./repository-api.js";
import { parseEnvFile } from "./update/env-file.js";
import { updateDirectories } from "./update/state.js";

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The environment the units of this host run with: the environment file
 * (`PARANG_ENV_FILE`, else `~/.config/parang/parang.env` when it exists) with
 * this shell's variables on top. A host shell sets none of the units'
 * variables, so the file supplies the database, configuration and GitHub
 * account the daemon uses.
 */
export function deploymentEnvironment(shell: Environment = process.env): Environment {
  const explicit = shell.PARANG_ENV_FILE;
  const path = explicit || join(shell.HOME || homedir(), ".config", "parang", "parang.env");
  if (!explicit && !existsSync(path)) return shell;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(
      `Cannot read the environment file ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const values: Record<string, string | undefined> = Object.fromEntries(parseEnvFile(text));
  // An empty variable counts as unset, as in the environment file itself.
  for (const [key, value] of Object.entries(shell)) if (value) values[key] = value;
  return values;
}

export interface LocalControlOptions {
  /** This shell's environment, completed by {@link deploymentEnvironment}; default `process.env`. */
  readonly shell?: Environment;
  /** Hermetic seam: the GitHub gateway the daemon would build from PARANG_GITHUB_USER_TOKEN. */
  readonly gateway?: GhGateway;
}

/**
 * The control operations of `/control/v1`, run in this process against the
 * deployment's own database: the operation table the daemon serves
 * (createControlService over the dashboard's controls), without HTTP, token
 * or TLS. Every change is a durable row, so it reaches the daemon and the
 * review worker as their own changes do: the worker reads claims, priority,
 * cancellation and concurrency from SQLite on its next poll or heartbeat.
 */
export function createLocalControlService(options: LocalControlOptions = {}): ControlService {
  return {
    async execute(operation, input) {
      try {
        return await executeLocally(options, operation, input);
      } catch (error) {
        if (error instanceof ControlError || error instanceof ConfigError) throw error;
        if (error instanceof DatabaseSchemaError) throw new ControlError("UNAVAILABLE", error.message);
        // The daemon logs such a failure and answers only "Control operation failed"; here the
        // operator reads it directly, so its cause is printed with known secret formats redacted.
        const { message } = redactLogFields({
          message: `${operation} failed: ${error instanceof Error ? error.message : String(error)}`,
        }) as { readonly message: string };
        throw new ControlError("FAILED", message);
      }
    },
  };
}

async function executeLocally(
  options: LocalControlOptions,
  operation: ControlOperation,
  input: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const environment = deploymentEnvironment(options.shell ?? process.env);
  const databasePath = environment.PARANG_DATABASE_PATH;
  if (!databasePath)
    throw new ConfigError(
      "PARANG_DATABASE_PATH must be set: run on the deployment host (its environment file is read from PARANG_ENV_FILE or ~/.config/parang/parang.env), or pass --endpoint for a remote daemon",
    );
  if (isEnvironmentOperation(operation)) {
    const database = ParangDatabase.openExisting(databasePath);
    try {
      return await executeEnvironmentOperation(
        createEnvironmentControls(new ComputeEnvironmentStore(database)),
        operation,
        input,
      );
    } finally {
      database.close();
    }
  }
  // The daemon's GitHub account, which the operations that read GitHub use as the daemon does.
  if (!environment.PARANG_GITHUB_USER_TOKEN && options.gateway === undefined)
    throw new ConfigError("PARANG_GITHUB_USER_TOKEN must be set, as in the environment file of the units");
  const configPath = environment.PARANG_CONFIG_PATH || "/etc/parang/config.toml";
  const config = await loadConfigFile(configPath);
  const database = ParangDatabase.openExisting(databasePath);
  try {
    const repositories = new Repositories(database, {
      notifyReviewFailures: notificationTargetsConfigured(environment),
    });
    const lifecycle: RepositoryCliApi =
      options.gateway === undefined
        ? createProductionRepositoryCliApiFromEnvironment(config, repositories, environment)
        : createProductionRepositoryCliApi({
            config,
            repositories,
            gateway: options.gateway,
            webhookUrl: environment.PARANG_GITHUB_WEBHOOK_URL ?? "",
            webhookSecret: environment.PARANG_GITHUB_WEBHOOK_SECRET ?? "",
            ...(environment.PARANG_GITHUB_USER_LOGIN === undefined
              ? {}
              : { expectedLogin: environment.PARANG_GITHUB_USER_LOGIN }),
          });
    // Only a review request reads GitHub through the control runtime, whose
    // construction verifies the account; no other operation builds it.
    let created: Promise<ControlPlaneRuntime> | undefined;
    const runtime = (): Promise<ControlPlaneRuntime> =>
      (created ??= createProductionControlRuntime({
        config,
        configPath,
        repositories,
        environment,
        ...(options.gateway === undefined ? {} : { seams: { gateway: options.gateway } }),
      }));
    const ingress = createReviewIngress(
      repositories,
      {
        refreshCi: async (...args) => (await runtime()).refreshCi(...args),
        discoverOpenPullRequests: async (...args) =>
          (await (await runtime()).discoverOpenPullRequests?.(...args)) ?? [],
        resolvePullRequest: async (...args) => (await runtime()).resolvePullRequest?.(...args),
      },
      gjcReviewPolicyDigest(),
    );
    const controls = createDashboardControls(repositories, lifecycle, ingress, updateDirectories(environment).stateDir);
    return await createControlService(controls, lifecycle, createControlReviewReader(database)).execute(
      operation,
      input,
    );
  } finally {
    database.close();
  }
}

/**
 * The CLI's control service: the daemon's `/control/v1` over HTTPS only when
 * a remote endpoint is asked for (`--endpoint` or PARANG_CONTROL_URL in this
 * shell), else the operations run here against the host's own deployment.
 */
export function createCliControl(endpoint: string | undefined, shell: Environment = process.env): ControlService {
  if (endpoint !== undefined || shell.PARANG_CONTROL_URL !== undefined)
    return createControlClient(endpoint === undefined ? {} : { endpoint });
  return createLocalControlService({ shell });
}
