import { ConfigError, githubApiHost } from "../config/load.js";
import { requiresPassedCi, type ParangConfig, type RepositoryConfig } from "../config/types.js";
import type { Repositories, RepositoryInput } from "../storage/repositories.js";
import { createGhGateway, type GhGateway } from "../github-user/gh-gateway.js";
import { bunCommandRunner } from "../runtime/production.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { policyReviewConfigId } from "./policy-identity.js";
import { manualGitHubReviewIntent } from "../ingress/github.js";
import { ReviewIngressDispatcher } from "../ingress/dispatch.js";
import { ciProofPassed, ciStatus } from "../runtime/production-command.js";

export interface RepositoryCliApi {
  add(repository: RepositoryConfig): Promise<void> | void;
  remove(id: string): Promise<boolean> | boolean;
  list(): Promise<readonly RepositoryConfig[]> | readonly RepositoryConfig[];
  status(id?: string): Promise<unknown> | unknown;
  requestReview?(pullRequestUrl: string): Promise<unknown> | unknown;
  cancelReview?(sessionId: string): Promise<boolean> | boolean;
  ensureWebhookEvents?(repository: RepositoryConfig): Promise<void>;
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
    requirePassedCi: requiresPassedCi(repository),
    requiredCiChecks: repository.requiredCiChecks ?? [],
    commentOnSelfReview: repository.commentOnSelfReview !== false,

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
    reviewConfigId: policyReviewConfigId(repository, options.config.providers, options.config.gjc?.preset),
  });
  const mutationWebhook = (): { readonly url: string; readonly secret: string } => {
    if (options.webhookUrl.length === 0 || options.webhookSecret.length === 0) {
      throw new ConfigError("PARANG_GITHUB_WEBHOOK_URL and PARANG_GITHUB_WEBHOOK_SECRET must be set for repo add");
    }
    return { url: options.webhookUrl, secret: options.webhookSecret };
  };
  const requestReview = async (pullRequestUrl: string): Promise<unknown> => {
    const targets = options.repositories.listRepositories().map((repository) => ({
      id: repository.id, externalId: repository.externalId, reviewConfigId: repository.reviewConfigId ?? "",
      ...(repository.githubHost === undefined ? {} : { githubHost: repository.githubHost }),
      enabled: repository.enabled !== false,
    }));
    const intent = manualGitHubReviewIntent(pullRequestUrl, "cli", targets);
    const dispatcher = new ReviewIngressDispatcher({
      repositories: options.repositories,
      resolver: {
        async resolve(request) {
          const repository = options.repositories.getEnabledRepository(request.repositoryId);
          if (!repository || repository.reviewConfigId !== request.presetId) return undefined;
          const pullRequest = await options.gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: request.pullRequestNumber });
          if (pullRequest.state !== "OPEN" || pullRequest.isDraft) return undefined;
          const checks = await options.gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: request.pullRequestNumber });
          if (requiresPassedCi(repository) && !ciProofPassed(repository, checks)) return undefined;
          const status = ciStatus(repository, checks);
          const observation = {
            repositoryId: repository.id, pullRequestNumber: request.pullRequestNumber, headSha: pullRequest.headRefOid,
            baseSha: pullRequest.baseRefOid, reviewConfigId: repository.reviewConfigId, status,
          };
          options.repositories.recordCiSnapshot(observation.repositoryId, observation.pullRequestNumber, observation.headSha, observation.status);
          return { repositoryId: repository.id, pullRequestNumber: request.pullRequestNumber, actor: request.actor, headSha: pullRequest.headRefOid, baseSha: pullRequest.baseRefOid, presetId: repository.reviewConfigId, pullRequestUrl: request.pullRequestUrl };
        },
      },
      queue: (request) => { options.repositories.enqueueReviewForPassedHead(request.repositoryId, request.pullRequestNumber, request.headSha, { baseSha: request.baseSha, reviewConfigId: request.presetId }, undefined, true); },
    });
    return { review: await dispatcher.dispatch(intent) };
  };
  return {
    async ensureWebhookEvents(repository): Promise<void> {
      const normalized = policy(repository);
      if (!normalized.enabled) return;
      const webhook = mutationWebhook();
      const reconciled = await createPullRequestWebhook(normalized, webhook.url, webhook.secret);
      options.repositories.upsertRepository({ ...normalized, ...(githubHost === undefined ? {} : { githubHost }), webhookUrl: webhook.url, webhookId: reconciled.id });
    },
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
    status(id?: string): unknown {
      return { repositories: options.repositories.repositoryStatus(id), controller: options.repositories.reviewControllerStatus(id) };
    },
    requestReview,
    cancelReview(sessionId: string): boolean { return options.repositories.cancelReviewSession(sessionId, "cancelled_by_cli"); },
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
