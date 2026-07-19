import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { ConfigError, githubApiHost } from "../config/load.js";
import type { ParangConfig, RepositoryConfig } from "../config/types.js";
import { Repositories, type RepositoryInput } from "../storage/repositories.js";
import { createGhGateway, type GhGateway } from "../github-user/gh-gateway.js";
import { bunCommandRunner } from "../runtime/production.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";

export interface RepositoryCliApi {
  add(repository: RepositoryConfig): Promise<void> | void;
  remove(id: string): Promise<boolean> | boolean;
  list(): Promise<readonly RepositoryConfig[]> | readonly RepositoryConfig[];
  status(id?: string): Promise<unknown> | unknown;
}

export interface ProductionRepositoryCliOptions {
  readonly config: ParangConfig;
  readonly repositories: Repositories;
  readonly gateway: GhGateway;
  readonly webhookUrl: string;
  readonly webhookSecret: string;
  readonly expectedLogin?: string;
}

export function policyRepository(repository: RepositoryInput | RepositoryConfig): RepositoryConfig {
  return {
    id: repository.id,
    provider: repository.provider,
    externalId: repository.externalId,
    owner: repository.owner,
    name: repository.name,
    defaultBranch: repository.defaultBranch,
    enabled: repository.enabled ?? true,
    mergeMode: repository.mergeMode ?? "auto",
    ...(repository.reviewConfigId === undefined ? {} : { reviewConfigId: repository.reviewConfigId }),
  };
}

export function configuredGitHubHost(config: ParangConfig): string | undefined {
  const apiUrl = config.providers.github?.apiUrl;
  return apiUrl === undefined ? undefined : githubApiHost(apiUrl);
}

/** Production repository administration backed by durable state and a GitHub USER gateway. */
export function createProductionRepositoryCliApi(options: ProductionRepositoryCliOptions): RepositoryCliApi {
  if (!options.gateway.preflightRepository || !options.gateway.createPullRequestWebhook || !options.gateway.removePullRequestWebhooks) {
    throw new ConfigError("GitHub gateway does not support repository lifecycle operations");
  }
  const preflightRepository = options.gateway.preflightRepository;
  const createPullRequestWebhook = options.gateway.createPullRequestWebhook;
  const removePullRequestWebhooks = options.gateway.removePullRequestWebhooks;
  const githubHost = configuredGitHubHost(options.config);
  const policy = (repository: RepositoryInput | RepositoryConfig): RepositoryConfig => ({
    ...policyRepository(repository),
    reviewConfigId: repository.reviewConfigId ?? sha256Hex(canonicalizeJson({ repository, providers: options.config.providers } as unknown as JsonValue)),
  });
  const mutationWebhook = (): { readonly url: string; readonly secret: string } => {
    if (options.webhookUrl.length === 0 || options.webhookSecret.length === 0) {
      throw new ConfigError("PARANG_GITHUB_WEBHOOK_URL and PARANG_GITHUB_WEBHOOK_SECRET must be set for repo add");
    }
    return { url: options.webhookUrl, secret: options.webhookSecret };
  };
  return {
    async add(repository): Promise<void> {
      const normalized = policy(repository);
      if (!normalized.enabled) {
        options.repositories.upsertRepository({ ...normalized, ...(githubHost === undefined ? {} : { githubHost }) });
        return;
      }
      const webhook = mutationWebhook();
      await preflightRepository(normalized, options.expectedLogin);
      const createdWebhook = await createPullRequestWebhook(normalized, webhook.url, webhook.secret);
      try {
        options.repositories.upsertRepository({ ...normalized, ...(githubHost === undefined ? {} : { githubHost }), webhookUrl: webhook.url, webhookId: createdWebhook.id });
      } catch (error) {
        try {
          await removePullRequestWebhooks(normalized, createdWebhook.id);
        } catch (compensationError) {
          throw new Error("Repository persistence failed after webhook creation and webhook compensation also failed", { cause: new AggregateError([error, compensationError]) });
        }
        throw error;
      }
    },
    async remove(id): Promise<boolean> {
      const repository = options.repositories.listRepositories().find((candidate) => candidate.id === id);
      if (!repository) return false;
      if (!repository.enabled) return true;
      if (repository.webhookId === undefined) throw new ConfigError(`Repository ${id} has no durable GitHub webhook ID and cannot be safely removed`);
      await removePullRequestWebhooks(policy(repository), repository.webhookId);
      return options.repositories.removeRepository(id) || !options.repositories.getEnabledRepository(id);
    },
    list(): readonly RepositoryConfig[] { return options.repositories.listRepositories().map(policy); },
    status(id?: string): unknown { return options.repositories.repositoryStatus(id); },
  };
}

export function createProductionRepositoryCliApiFromEnvironment(config: ParangConfig, repositories: Repositories, environment: Readonly<Record<string, string | undefined>> = process.env, runner: CommandRunner = bunCommandRunner): RepositoryCliApi {
  const host = configuredGitHubHost(config);
  const credential: GitHubUserCredential = {
    kind: "github_user",
    token: environment.PARANG_GITHUB_USER_TOKEN ?? "",
    ...(environment.PARANG_GITHUB_USER_LOGIN === undefined ? {} : { login: environment.PARANG_GITHUB_USER_LOGIN }),
    ...(host === undefined ? {} : { host }),
  };
  return createProductionRepositoryCliApi({
    config, repositories, gateway: createGhGateway(credential, runner, environment),
    webhookUrl: environment.PARANG_GITHUB_WEBHOOK_URL ?? "",
    webhookSecret: environment.PARANG_GITHUB_WEBHOOK_SECRET ?? "",
    ...(credential.login === undefined ? {} : { expectedLogin: credential.login }),
  });
}
