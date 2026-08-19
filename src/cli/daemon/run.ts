import { ConfigError, loadConfigFile } from "../../config/load.js";
import type { ParangConfig } from "../../config/types.js";
import { startWebhookServer } from "../../http/server.js";
import { DiscordTransport, OutboxDispatcher, TelegramTransport, type NotificationTransport } from "../../notifications/outbox.js";
import { createProductionRuntime } from "../../runtime/production.js";
import { ParangDatabase } from "../../storage/database.js";
import { Repositories } from "../../storage/repositories.js";
import { cleanupStaleArtifacts } from "../../workers/cleanup.js";
import { configuredGitHubHost, createProductionRepositoryCliApiFromEnvironment, policyRepository, type RepositoryCliApi } from "../repository-api.js";
import { policyReviewConfigId } from "../policy-identity.js";
import { dispatchDaemonWebhook, startDaemonLifecycle, type DaemonRuntime } from "./lifecycle.js";
export async function runDaemon(configPath: string, runtime?: DaemonRuntime): Promise<void> {
  const config = await loadConfigFile(configPath);
  const databasePath = requiredEnvironment("PARANG_DATABASE_PATH");
  const webhookSecret = requiredEnvironment("PARANG_GITHUB_WEBHOOK_SECRET");
  const port = portFromEnvironment("PARANG_HTTP_PORT", 8787);
  const database = new ParangDatabase(databasePath);
  let databaseClosed = false;
  try {
    const repositories = new Repositories(database);
    seedRepositoryPolicies(config, repositories);
    const daemonRuntime = runtime ?? await createProductionRuntime({ config, repositories });
    await provisionSeededRepositories(config, repositories, createProductionRepositoryCliApiFromEnvironment(config, repositories));
    const diagnose = (component: "outbox" | "cleanup", error: unknown): void => daemonRuntime.diagnose?.({ component, error });
    const stopCleanup = startCleanupWorker({
      workspaceRoot: requiredEnvironment("PARANG_WORKSPACE_ROOT"),
      evidenceRoot: requiredEnvironment("PARANG_EVIDENCE_ROOT"),
      maxAgeMs: nonNegativeIntegerFromEnvironment("PARANG_CLEANUP_MAX_AGE_MS", 604_800_000),
    }, diagnose);
    const dispatcher = createOutboxDispatcher(repositories, config);
    const stopWorkers = dispatcher === undefined ? async () => {} : startOutboxWorker(dispatcher, diagnose);
    const stopLifecycle = startDaemonLifecycle(repositories, daemonRuntime);
    const server = startWebhookServer({
      port,
      ...(process.env.PARANG_HTTP_HOST === undefined ? {} : { hostname: process.env.PARANG_HTTP_HOST }),
      secret: webhookSecret,
      dispatch: async (webhook) => dispatchDaemonWebhook(repositories, config, daemonRuntime, webhook),
    });
    try {
      await waitForShutdown();
    } finally {
      server.stop(true);
      await stopLifecycle();
      await stopWorkers();
      await stopCleanup();
      databaseClosed = true;
      database.close();
    }
  } catch (error) {
    if (!databaseClosed) database.close();
    throw error;
  }
}

export function seedRepositoryPolicies(config: ParangConfig, repositories: Repositories): void {
  const githubHost = configuredGitHubHost(config);
  for (const repository of config.repositories) {
    const reviewConfigId = policyReviewConfigId(repository, config.providers);
    repositories.seedRepository({
      ...repository,
      reviewConfigId,
      ...(githubHost === undefined ? {} : { githubHost }),
    });
    repositories.reconcileRepositoryPolicy(repository.id, reviewConfigId);
  }
}

export async function provisionSeededRepositories(config: ParangConfig, repositories: Repositories, lifecycle: RepositoryCliApi): Promise<void> {
  const configured = new Set(config.repositories.map((repository) => repository.id));
  for (const repository of repositories.listRepositories()) {
    if (!configured.has(repository.id) || !repository.enabled || repository.webhookId !== undefined) continue;
    await lifecycle.add(policyRepository(repository));
  }
}

function createOutboxDispatcher(repositories: Repositories, config: ParangConfig): OutboxDispatcher | undefined {
  const notifications = config.notifications;
  if (notifications === undefined) return undefined;
  const transports: NotificationTransport[] = [];
  if (notifications.discordWebhookUrl !== undefined) transports.push(new DiscordTransport(notifications.discordWebhookUrl));
  if (notifications.telegramBotToken !== undefined && notifications.telegramChatId !== undefined) {
    transports.push(new TelegramTransport(notifications.telegramBotToken, notifications.telegramChatId));
  }
  return new OutboxDispatcher(repositories, transports);
}

function startOutboxWorker(dispatcher: OutboxDispatcher, diagnose: (component: "outbox", error: unknown) => void): () => Promise<void> {
  let running = false;
  let inFlight: Promise<void> | undefined;
  const dispatch = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      while ((await dispatcher.dispatchOne()).state !== "empty") {
        // Drain durable work before waiting for the next poll.
      }
    } catch (error) {
      diagnose("outbox", error);
    } finally {
      running = false;
    }
  };
  const schedule = (): void => { inFlight = dispatch(); };
  schedule();
  const timer = setInterval(schedule, 1_000);
  return async () => { clearInterval(timer); await inFlight; };
}

function startCleanupWorker(options: Parameters<typeof cleanupStaleArtifacts>[0], diagnose: (component: "cleanup", error: unknown) => void): () => Promise<void> {
  let running = false;
  let inFlight: Promise<void> | undefined;
  const cleanup = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await cleanupStaleArtifacts(options);
    } catch (error) {
      diagnose("cleanup", error);
    } finally {
      running = false;
    }
  };
  const schedule = (): void => { inFlight = cleanup(); };
  schedule();
  const timer = setInterval(schedule, 60 * 60 * 1_000);
  return async () => { clearInterval(timer); await inFlight; };
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new ConfigError(`${name} must be set`);
  return value;
}

function nonNegativeIntegerFromEnvironment(name: string, defaultValue: number): number {
  const value = process.env[name];
  if (value === undefined) return defaultValue;
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new ConfigError(`${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new ConfigError(`${name} must be a non-negative integer`);
  return parsed;
}

function portFromEnvironment(name: string, defaultValue: number): number {
  const value = process.env[name];
  if (value === undefined) return defaultValue;
  if (!/^[1-9][0-9]*$/.test(value)) throw new ConfigError(`${name} must be an integer between 1 and 65535`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port > 65_535) throw new ConfigError(`${name} must be an integer between 1 and 65535`);
  return port;
}

function waitForShutdown(): Promise<void> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
