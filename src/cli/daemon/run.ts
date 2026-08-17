import { ConfigError, loadConfigFile } from "../../config/load.js";
import type { ParangConfig } from "../../config/types.js";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../../contracts/canonical.js";
import { startWebhookServer } from "../../http/server.js";
import { DiscordTransport, OutboxDispatcher, TelegramTransport, type NotificationTransport } from "../../notifications/outbox.js";
import { createProductionRuntime } from "../../runtime/production.js";
import { ParangDatabase } from "../../storage/database.js";
import { Repositories } from "../../storage/repositories.js";
import { cleanupStaleArtifacts } from "../../workers/cleanup.js";
import { configuredGitHubHost, createProductionRepositoryCliApiFromEnvironment, policyRepository, type RepositoryCliApi } from "../repository-api.js";
import { dispatchDaemonWebhook, startDaemonLifecycle, type DaemonRuntime } from "./lifecycle.js";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
export interface PiPolicyDigests {
  readonly approvalDigest: string;
  readonly packageDigest: string;
  readonly profileDigest: string;
}

export interface PiBootstrapApproval extends PiPolicyDigests {
  readonly repositoryId: string;
}

export interface PiBootstrapHooks {
  readonly loadArtifact?: (candidates: readonly PiBootstrapApproval[]) => Promise<void>;
  readonly loadCredential?: (candidates: readonly PiBootstrapApproval[]) => Promise<void>;
}
export interface PiRuntimeContext extends PiPolicyDigests {
  readonly profile: "pi-v1";
  readonly credential: string;
  readonly eligibleRepositoryIds: readonly string[];
}

type ApprovalArtifact = { path: string; sha256: string };

const RUNTIME_PI_ARTIFACT_PATHS = [
  "package-lock-v1.json",
  "pi-closure-v1.bun.lock",
  "pi-profile-v1.json",
  "corpus-manifest-v1.json",
] as const;

function digest(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

async function regularBytes(path: string): Promise<Uint8Array> {
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new ConfigError(`${path}: must be a regular non-symlink file`);
  }
  try {
    if (!(await file.stat()).isFile()) throw new ConfigError(`${path}: must be a regular non-symlink file`);
    return file.readFile();
  } finally {
    await file.close();
  }
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${path}: must be an object`);
  return value as Record<string, unknown>;
}

function artifact(value: unknown, path: string): ApprovalArtifact {
  const entry = record(value, path);
  if (Object.keys(entry).length !== 2 || typeof entry.path !== "string" || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new ConfigError(`${path}: must contain exact path and sha256`);
  return { path: entry.path, sha256: entry.sha256 };
}

function packageClosureReference(value: unknown, path: string): ApprovalArtifact {
  const entry = record(value, path);
  const expectedKeys = ["path", "sha256", "packageNodes", "rootDependencies", "installCommand"];
  if (Object.keys(entry).length !== expectedKeys.length || expectedKeys.some((key) => !(key in entry))
    || typeof entry.path !== "string" || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)
    || entry.packageNodes !== 96 || entry.installCommand !== "bun install --frozen-lockfile --ignore-scripts") throw new ConfigError(`${path}: must contain the exact closure metadata`);
  const dependencies = record(entry.rootDependencies, `${path}.rootDependencies`);
  if (Object.keys(dependencies).length !== 2 || dependencies["@earendil-works/pi-agent-core"] !== "0.81.1" || dependencies["@earendil-works/pi-ai"] !== "0.81.1") throw new ConfigError(`${path}: has unexpected root dependencies`);
  return { path: entry.path, sha256: entry.sha256 };
}

export async function loadPiHarnessApproval(manifestPath: string): Promise<PiPolicyDigests> {
  const manifestBytes = await regularBytes(manifestPath);
  let manifest: Record<string, unknown>;
  try { manifest = record(JSON.parse(new TextDecoder().decode(manifestBytes)), manifestPath); } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`${manifestPath}: must contain JSON`);
  }
  if (manifest.schemaVersion !== "pi-harness-approval-manifest-v1" || manifest.profile !== "pi-v1" || manifest.authority !== "runtime-deployable-v1" || !Array.isArray(manifest.approvedArtifacts)) throw new ConfigError(`${manifestPath}: is not a runtime-deployable pi-v1 approval manifest`);
  const artifacts = manifest.approvedArtifacts.map((entry, index) => artifact(entry, `${manifestPath}.approvedArtifacts[${index}]`));
  const byPath = new Map(artifacts.map((entry) => [entry.path, entry.sha256]));
  if (byPath.size !== artifacts.length || artifacts.length !== RUNTIME_PI_ARTIFACT_PATHS.length || RUNTIME_PI_ARTIFACT_PATHS.some((path) => !byPath.has(path))) throw new ConfigError(`${manifestPath}: must approve the exact runtime Pi artifact set`);
  const base = dirname(manifestPath);
  for (const entry of artifacts) {
    if (digest(await regularBytes(resolve(base, entry.path))) !== entry.sha256) throw new ConfigError(`${manifestPath}: digest mismatch for ${entry.path}`);
  }
  const profileDigest = byPath.get("pi-profile-v1.json");
  const packageDigest = byPath.get("package-lock-v1.json");
  const closureDigest = byPath.get("pi-closure-v1.bun.lock");
  const corpusDigest = byPath.get("corpus-manifest-v1.json");
  if (profileDigest === undefined || packageDigest === undefined || closureDigest === undefined || corpusDigest === undefined) throw new ConfigError(`${manifestPath}: omits required pi profile/package/closure/corpus artifacts`);
  const profile = record(JSON.parse(new TextDecoder().decode(await regularBytes(resolve(base, "pi-profile-v1.json")))), "pi profile");
  const profilePackageLock = artifact(profile.packageLock, "pi profile.packageLock");
  const profilePackageClosure = artifact(profile.packageClosure, "pi profile.packageClosure");
  const packageLock = record(JSON.parse(new TextDecoder().decode(await regularBytes(resolve(base, "package-lock-v1.json")))), "pi package lock");
  const packageClosure = packageClosureReference(packageLock.closure, "pi package lock.closure");
  const corpus = record(JSON.parse(new TextDecoder().decode(await regularBytes(resolve(base, "corpus-manifest-v1.json")))), "pi corpus manifest");
  if (profile.schemaVersion !== "pi-harness-profile-v1" || profile.profile !== "pi-v1" || profile.authority !== "runtime-deployable-v1"
    || profilePackageLock.path !== "package-lock-v1.json" || profilePackageLock.sha256 !== packageDigest
    || profilePackageClosure.path !== "pi-closure-v1.bun.lock" || profilePackageClosure.sha256 !== closureDigest
    || packageLock.schemaVersion !== "pi-harness-package-lock-v1"
    || packageClosure.path !== "pi-closure-v1.bun.lock" || packageClosure.sha256 !== closureDigest
    || corpus.profile !== "pi-v1" || corpus.authority !== "runtime-deployable-v1") throw new ConfigError(`${manifestPath}: profile/package/closure/corpus chain mismatch`);
  return Object.freeze({ approvalDigest: digest(manifestBytes), packageDigest, profileDigest });
}
export async function loadPiHarnessCredential(credentialsDirectory = process.env.CREDENTIALS_DIRECTORY): Promise<string> {
  if (credentialsDirectory === undefined || credentialsDirectory.length === 0) throw new ConfigError("CREDENTIALS_DIRECTORY must be set for Pi");
  const bytes = await regularBytes(resolve(credentialsDirectory, "parang-pi-harness-token"));
  if (bytes.length === 0 || bytes.length > 16_384 || bytes[bytes.length - 1] !== 10 || bytes.slice(0, -1).includes(10)) throw new ConfigError("parang-pi-harness-token must be non-empty, at most 16 KiB, and end in one LF");
  const credential = new TextDecoder().decode(bytes.slice(0, -1));
  if (credential.length === 0) throw new ConfigError("parang-pi-harness-token must be non-empty");
  return credential;
}

export function piRuntimeContext(digests: PiPolicyDigests, credential: string, eligibleRepositoryIds: readonly string[]): PiRuntimeContext {
  return Object.freeze({ ...digests, profile: "pi-v1", credential, eligibleRepositoryIds: Object.freeze([...eligibleRepositoryIds]) });
}

/**
 * Applies Pi policy identity after durable candidate detection. Empty candidates
 * skip approval and credential I/O while still reconciling null-digest policy.
 */
function sameRepositoryIdentity(
  durable: ReturnType<Repositories["listRepositories"]>[number],
  configured: ParangConfig["repositories"][number],
): boolean {
  return durable.id === configured.id
    && durable.provider === configured.provider
    && durable.externalId === configured.externalId
    && durable.owner === configured.owner
    && durable.name === configured.name
    && durable.defaultBranch === configured.defaultBranch
    && durable.mergeMode === configured.mergeMode
    && durable.enabled === configured.enabled;
}

export async function reconcileSeededRepositoryPolicies(
  config: ParangConfig,
  repositories: Repositories,
  approvals: readonly PiBootstrapApproval[] = [],
  hooks: PiBootstrapHooks = {},
): Promise<readonly PiBootstrapApproval[]> {
  const configured = new Map(config.repositories.map((repository) => [repository.id, repository]));
  const initial = repositories.listRepositories().flatMap((durable) => {
    const repository = configured.get(durable.id);
    return repository !== undefined
      && sameRepositoryIdentity(durable, repository)
      && repository.piHarnessEnabled === true
      && repository.piHarnessProfile === "pi-v1"
      && config.piHarnessProfile === "pi-v1"
      ? [repository.id]
      : [];
  });
  let digests: PiPolicyDigests | undefined;
  if (initial.length > 0) {
    if (config.piHarnessProfile !== "pi-v1" || config.piHarnessApprovalManifest === undefined) throw new ConfigError("config: Pi candidates require pi_harness_profile=\"pi-v1\" and pi_harness_approval_manifest");
    digests = approvals[0] === undefined ? await loadPiHarnessApproval(config.piHarnessApprovalManifest) : approvals[0];
  }
  const candidates = initial.map((repositoryId) => ({ repositoryId, ...digests! }));
  if (candidates.length > 0) await hooks.loadArtifact?.(candidates);
  const candidateByRepository = new Map(candidates.map((candidate) => [candidate.repositoryId, candidate]));
  const reconciledPiCandidates = new Map<string, boolean>();
  const expectedPolicyByRepository = new Map<string, string>();
  for (const durable of repositories.listRepositories()) {
    const configuredRepository = configured.get(durable.id);
    if (configuredRepository === undefined) continue;
    const expectedPolicy = policyReviewConfigId(configuredRepository, config, candidateByRepository.get(durable.id));
    expectedPolicyByRepository.set(durable.id, expectedPolicy);
    const alreadyEqual = durable.reviewConfigId === expectedPolicy;
    const reconciled = repositories.reconcileRepositoryPolicy(durable.id, expectedPolicy);
    if (candidateByRepository.has(durable.id)) reconciledPiCandidates.set(durable.id, alreadyEqual || reconciled);
  }
  const eligible = repositories.listRepositories().flatMap((durable) => {
    const repository = configured.get(durable.id);
    const candidate = candidateByRepository.get(durable.id);
    const expectedPolicy = expectedPolicyByRepository.get(durable.id);
    return repository !== undefined
      && sameRepositoryIdentity(durable, repository)
      && repository.piHarnessEnabled === true
      && repository.piHarnessProfile === "pi-v1"
      && config.piHarnessProfile === "pi-v1"
      && candidate !== undefined
      && reconciledPiCandidates.get(durable.id) === true
      && durable.reviewConfigId === expectedPolicy
      ? [candidate]
      : [];
  });
  if (eligible.length > 0) await hooks.loadCredential?.(eligible);
  return eligible;
}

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
    const eligiblePiRepositories = await reconcileSeededRepositoryPolicies(config, repositories);
    const pi = eligiblePiRepositories.length === 0
      ? undefined
      : piRuntimeContext(eligiblePiRepositories[0]!, await loadPiHarnessCredential(), eligiblePiRepositories.map((candidate) => candidate.repositoryId));
    const daemonRuntime = runtime ?? await createProductionRuntime({ config, repositories, ...(pi === undefined ? {} : { pi }) });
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
    repositories.seedRepository({
      ...repository,
      reviewConfigId: policyReviewConfigId(repository, config),
      ...(githubHost === undefined ? {} : { githubHost }),
    });
  }
}

function policyReviewConfigId(
  repository: ParangConfig["repositories"][number],
  config: ParangConfig,
  digests?: PiPolicyDigests,
): string {
  return sha256Hex(canonicalizeJson({
    repository,
    providers: config.providers,
    pi: digests === undefined ? {
      approvalDigest: null,
      packageDigest: null,
      profileDigest: null,
    } : digests,
  } as unknown as JsonValue));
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
