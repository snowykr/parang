import { randomUUID } from "node:crypto";
import {
  ConfigError,
  githubApiHost,
  githubRepositoryId,
  isValidRepositoryId,
  parseRepository,
} from "../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../config/types.js";
import { ControlError, type RepositoryPolicyPatch } from "../control/protocol.js";
import { createGhGateway, type GhGateway } from "../github-user/gh-gateway.js";
import { object, parseJson, string } from "../github-user/gh-gateway-json.js";
import { createDescriptionObservationV1 } from "../github-user/pr-intent.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { ReviewIngressDispatcher } from "../ingress/dispatch.js";
import { manualGitHubReviewIntent } from "../ingress/github.js";
import { gjcReviewPolicyDigest } from "../runtime/gjc-review-session.js";
import { bunCommandRunner } from "../runtime/production.js";
import { ciAuthorizationFingerprint, ciProofPassed, ciStatus } from "../runtime/production-command.js";
import type { Repositories, RepositoryInput } from "../storage/repositories.js";
import type {
  LegacyPublicationPublisherAttestationCandidateV2,
  LegacyPublicationPublisherAttestationRequestV2,
  LegacyPublicationPublisherAttestationV2,
  LegacyRepositoryHostBindingRequestV1,
  LegacyRepositoryHostBindingV1,
  RetryReviewOutcome,
} from "../storage/repository-types.js";
import { policyReviewConfigId } from "./policy-identity.js";

export interface RepositoryHostBindingCliApi {
  listLegacyPublicationPublisherAttestationCandidatesV2?(
    limit?: number,
    afterActionId?: string,
  ):
    | Promise<readonly LegacyPublicationPublisherAttestationCandidateV2[]>
    | readonly LegacyPublicationPublisherAttestationCandidateV2[];
  attestLegacyPublicationPublisherV2?(
    request: LegacyPublicationPublisherAttestationRequestV2,
  ): Promise<LegacyPublicationPublisherAttestationV2> | LegacyPublicationPublisherAttestationV2;
  bindLegacyRepositoryHostV1?(
    request: LegacyRepositoryHostBindingRequestV1,
  ): Promise<LegacyRepositoryHostBindingV1> | LegacyRepositoryHostBindingV1;
}

export interface RepositoryCliApi extends RepositoryHostBindingCliApi {
  /** Void adapters support new repositories only; production returns the durable policy. */
  add(
    repository: RepositoryConfig,
    suppliedPolicy?: RepositoryPolicyPatch,
  ): Promise<RepositoryConfig | undefined> | RepositoryConfig | undefined;
  addFromSlug?(
    slug: string,
    id?: string,
    defaultBranch?: string,
  ): Promise<{ readonly repository: RepositoryConfig; readonly outcome: "added" | "pending" }>;
  update?(
    id: string,
    patch: RepositoryPolicyPatch,
  ): Promise<{ readonly repository: RepositoryConfig; readonly outcome: "updated" | "pending" }>;
  remove(id: string): Promise<boolean> | boolean;
  list(): Promise<readonly RepositoryConfig[]> | readonly RepositoryConfig[];
  status(id?: string): Promise<unknown> | unknown;
  requestReview?(pullRequestUrl: string): Promise<unknown> | unknown;
  retryReview?(jobId: string): Promise<RetryReviewOutcome>;
  cancelReview?(sessionId: string): Promise<boolean> | boolean;
  ensureWebhookEvents?(repository: RepositoryConfig): Promise<void>;
  setUseWebhook?(
    repositoryId: string,
    useWebhook: boolean,
  ): Promise<"updated" | "not_found" | "pending"> | "updated" | "not_found" | "pending";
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
    useWebhook: repository.useWebhook === true,
    ciSource: repository.ciSource ?? "rest_check_runs",

    ...(repository.reviewConfigId === undefined ? {} : { reviewConfigId: repository.reviewConfigId }),
    ...(repository.policyDigest === undefined ? {} : { policyDigest: repository.policyDigest }),
  };
}

export function configuredGitHubHost(config: ParangConfig): string | undefined {
  const apiUrl = config.providers.github?.apiUrl;
  return apiUrl === undefined ? undefined : githubApiHost(apiUrl);
}

export function createRepositoryHostBindingCliApi(
  config: ParangConfig,
  repositories: Repositories,
): RepositoryHostBindingCliApi {
  const githubHost = configuredGitHubHost(config) ?? "github.com";
  return {
    listLegacyPublicationPublisherAttestationCandidatesV2(limit, afterActionId) {
      return repositories.listLegacyPublicationPublisherAttestationCandidatesV2(limit, afterActionId);
    },
    attestLegacyPublicationPublisherV2(request) {
      if (request.publisherHost !== githubHost)
        throw new ConfigError(`--publisher-host must exactly match configured GitHub host ${githubHost}`);
      return repositories.attestLegacyPublicationPublisherV2(request);
    },
    bindLegacyRepositoryHostV1(request) {
      if (request.toHost !== githubHost)
        throw new ConfigError(`--host must exactly match configured GitHub host ${githubHost}`);
      return repositories.bindLegacyRepositoryHostV1(request);
    },
  };
}

const repositorySlugPattern = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/((?!\.{1,2}$)[A-Za-z0-9._-]{1,100})$/;
const policyPatchKeys = [
  "enabled",
  "useWebhook",
  "requirePassedCi",
  "requiredCiChecks",
  "commentOnSelfReview",
  "ciSource",
] as const;

function invalidPolicyPatch(patch: unknown): boolean {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return true;
  const value = patch as Readonly<Record<string, unknown>>;
  if (
    Reflect.ownKeys(value).some(
      (key) => typeof key !== "string" || !policyPatchKeys.includes(key as (typeof policyPatchKeys)[number]),
    )
  )
    return true;
  if (Object.keys(value).length === 0) return true;
  for (const key of ["enabled", "useWebhook", "requirePassedCi", "commentOnSelfReview"] as const)
    if (Object.hasOwn(value, key) && typeof value[key] !== "boolean") return true;
  if (Object.hasOwn(value, "requiredCiChecks")) {
    const checks = value.requiredCiChecks;
    if (
      !Array.isArray(checks) ||
      checks.some((check) => typeof check !== "string" || check.length === 0 || check.trim() !== check) ||
      new Set(checks).size !== checks.length
    )
      return true;
  }
  return (
    Object.hasOwn(value, "ciSource") &&
    value.ciSource !== "rest_check_runs" &&
    value.ciSource !== "graphql_status_check_rollup"
  );
}

/** Production repository administration backed by durable state and a GitHub USER gateway. */
export function createProductionRepositoryCliApi(options: ProductionRepositoryCliOptions): RepositoryCliApi {
  const preflightRepository = options.gateway.preflightRepository;
  const createPullRequestWebhook = options.gateway.createPullRequestWebhook;
  const removePullRequestWebhooks = options.gateway.removePullRequestWebhooks;
  const githubHost = configuredGitHubHost(options.config) ?? "github.com";
  const policy = (repository: RepositoryInput | RepositoryConfig): RepositoryConfig => ({
    ...policyRepository(repository),
    reviewConfigId: policyReviewConfigId(repository, options.config.providers),
    policyDigest: gjcReviewPolicyDigest(),
  });
  const mutationWebhook = (): { readonly url: string; readonly secret: string } => {
    if (options.webhookUrl.length === 0 || options.webhookSecret.length === 0) {
      throw new ConfigError("PARANG_GITHUB_WEBHOOK_URL and PARANG_GITHUB_WEBHOOK_SECRET must be set for repo add");
    }
    return { url: options.webhookUrl, secret: options.webhookSecret };
  };
  const requestReview = async (
    pullRequestUrl: string,
    stopped?: { readonly jobId: string; readonly stopToken: string },
  ): Promise<{ review: string; retryOutcome?: RetryReviewOutcome }> => {
    let resolvedCiFingerprint: string | undefined;
    let retryOutcome: RetryReviewOutcome | undefined;
    let queued = false;
    const manualRequestEpoch = new Date().toISOString();
    const policyDigest = gjcReviewPolicyDigest();
    const targets = options.repositories.listRepositories().map((repository) => ({
      id: repository.id,
      externalId: repository.externalId,
      reviewConfigId: repository.reviewConfigId ?? "",
      githubHost: repository.githubHost ?? "",
      enabled: repository.enabled !== false && repository.githubHost === githubHost,
    }));
    const intent = manualGitHubReviewIntent(pullRequestUrl, "cli", targets, undefined, randomUUID());
    const dispatcher = new ReviewIngressDispatcher({
      repositories: options.repositories,
      resolver: {
        async resolve(request) {
          const repository = options.repositories.getEnabledRepository(request.repositoryId);
          if (!repository || repository.reviewConfigId !== request.presetId) return undefined;
          const pr = { owner: repository.owner, repo: repository.name, number: request.pullRequestNumber };
          const initial = await options.gateway.getPullRequest(pr);
          if (initial.state !== "OPEN") return undefined;
          if (
            repository.ciSource === "graphql_status_check_rollup" &&
            options.gateway.getPullRequestGraphQlChecks === undefined
          )
            throw new Error("Explicit GraphQL CI source is unavailable");
          const observeChecks = async (target: typeof pr, expectedHeadSha: string) =>
            repository.ciSource === "graphql_status_check_rollup"
              ? await options.gateway.getPullRequestGraphQlChecks!(target, expectedHeadSha)
              : await (options.gateway.getPullRequestRestChecks?.(target, expectedHeadSha) ??
                  options.gateway.getPullRequestChecks(target, expectedHeadSha));
          const coherent =
            options.gateway.getCoherentPullRequestObservation === undefined
              ? await (async () => {
                  if (typeof initial.title !== "string" || typeof initial.body !== "string")
                    throw new Error("Pull request title and body are required for coherent observation");
                  const description = createDescriptionObservationV1({ title: initial.title, body: initial.body });
                  const checks = await observeChecks(pr, initial.headRefOid);
                  const confirmed = await options.gateway.getPullRequest(pr);
                  if (
                    confirmed.headRefOid.toLowerCase() !== initial.headRefOid.toLowerCase() ||
                    confirmed.baseRefOid.toLowerCase() !== initial.baseRefOid.toLowerCase() ||
                    confirmed.state !== initial.state ||
                    confirmed.isDraft !== initial.isDraft ||
                    typeof confirmed.title !== "string" ||
                    typeof confirmed.body !== "string"
                  )
                    throw new Error("Pull request changed while observing CI");
                  const confirmedDescription = createDescriptionObservationV1({
                    title: confirmed.title,
                    body: confirmed.body,
                  });
                  if (confirmedDescription.observedDescriptionDigest !== description.observedDescriptionDigest)
                    throw new Error("Pull request description changed while observing CI");
                  return { pullRequest: confirmed, checks, description };
                })()
              : await options.gateway.getCoherentPullRequestObservation(pr, initial.headRefOid, observeChecks);
          const pullRequest = coherent.pullRequest;
          const checks = coherent.checks;
          if (pullRequest.state !== "OPEN") return undefined;
          if (requiresPassedCi(repository) && !ciProofPassed(repository, checks)) return undefined;
          const status = ciStatus(repository, checks);
          const observation = {
            repositoryId: repository.id,
            pullRequestNumber: request.pullRequestNumber,
            headSha: pullRequest.headRefOid,
            baseSha: pullRequest.baseRefOid,
            reviewConfigId: repository.reviewConfigId,
            policyDigest,
            status,
            observedDescriptionDigest: coherent.description.observedDescriptionDigest,
            projectionDigest: coherent.description.projection.projectionDigest,
            intentProjection: coherent.description.projection,
          };
          resolvedCiFingerprint = ciAuthorizationFingerprint(
            repository,
            pullRequest.headRefOid,
            pullRequest.baseRefOid,
            checks,
          );
          options.repositories.insertOrGetReviewDescriptionSnapshot({
            repositoryId: observation.repositoryId,
            pullRequestNumber: observation.pullRequestNumber,
            headSha: observation.headSha,
            baseSha: observation.baseSha,
            observedDescriptionDigest: observation.observedDescriptionDigest,
            projectionDigest: observation.projectionDigest,
            projection: observation.intentProjection,
          });
          options.repositories.recordCiSnapshot(
            observation.repositoryId,
            observation.pullRequestNumber,
            observation.headSha,
            observation.status,
            undefined,
            checks.some((check) => check.running === true),
            resolvedCiFingerprint,
            observation,
          );
          return {
            repositoryId: repository.id,
            pullRequestNumber: request.pullRequestNumber,
            actor: request.actor,
            headSha: pullRequest.headRefOid,
            baseSha: pullRequest.baseRefOid,
            presetId: repository.reviewConfigId,
            pullRequestUrl: request.pullRequestUrl,
            requestAuthority: "manual" as const,
            requestEpoch: manualRequestEpoch,
            observedDescriptionDigest: observation.observedDescriptionDigest,
            projectionDigest: observation.projectionDigest,
            intentProjection: observation.intentProjection,
          };
        },
      },
      queue: (request) => {
        const enqueue = () =>
          options.repositories.enqueueReviewForPassedHead(
            request.repositoryId,
            request.pullRequestNumber,
            request.headSha,
            {
              baseSha: request.baseSha,
              reviewConfigId: request.presetId,
              policyDigest,
              ...(request.requestEpoch === undefined ? {} : { requestEpoch: request.requestEpoch }),
              observedDescriptionDigest: request.observedDescriptionDigest,
              projectionDigest: request.projectionDigest,
              ...(resolvedCiFingerprint === undefined ? {} : { ciFingerprint: resolvedCiFingerprint }),
            },
            undefined,
            true,
            0,
            "manual",
          );
        if (stopped === undefined) {
          const job = enqueue();
          queued = job?.state === "QUEUED" || job?.state === "RUNNING";
        } else {
          retryOutcome = options.repositories.retryOperatorStoppedReview(stopped.jobId, stopped.stopToken, enqueue);
          queued = retryOutcome === "requeued";
        }
      },
    });
    const review = await dispatcher.dispatch(intent);
    return {
      review: review === "accepted" && !queued ? "stale" : review,
      ...(retryOutcome === undefined ? {} : { retryOutcome }),
    };
  };
  const retryReview = async (jobId: string): Promise<RetryReviewOutcome> => {
    const stopped = options.repositories.getOperatorStoppedReview(jobId);
    if (stopped === undefined) return "terminal";
    const result = await requestReview(stopped.pullRequestUrl, stopped);
    return result.retryOutcome ?? "blocked_stale";
  };
  const webhookOperations = new Map<string, Promise<unknown>>();
  const enqueueWebhookOperation = <T>(repositoryId: string, operation: () => Promise<T>): Promise<T> => {
    const previous = webhookOperations.get(repositoryId);
    const queued = (previous === undefined ? Promise.resolve() : previous.catch(() => undefined)).then(operation);
    webhookOperations.set(repositoryId, queued);
    return queued.finally(() => {
      if (webhookOperations.get(repositoryId) === queued) webhookOperations.delete(repositoryId);
    });
  };
  const reconcileCurrentWebhookIntent = async (repositoryId: string): Promise<"updated" | "not_found"> => {
    const current = repositoryById(repositoryId);
    if (current === undefined) return "not_found";
    const attemptedIntent = current.useWebhook === true;
    const removedHook = current.webhookId === undefined ? undefined : { id: current.webhookId };
    try {
      if (attemptedIntent) {
        if (!current.enabled) return "updated";
        if (createPullRequestWebhook === undefined)
          throw new ConfigError("GitHub gateway does not support webhook provisioning");
        const webhook = mutationWebhook();
        const reconciled = await createPullRequestWebhook(policy(current), webhook.url, webhook.secret);
        options.repositories.completeWebhookLifecycle(repositoryId, true, { id: reconciled.id, url: webhook.url });
        return "updated";
      }
      if (current.webhookId !== undefined) {
        if (removePullRequestWebhooks === undefined)
          throw new ConfigError("GitHub gateway does not support webhook removal");
        await removePullRequestWebhooks(policy(current), current.webhookId);
      }
      options.repositories.completeWebhookLifecycle(repositoryId, false, removedHook);
    } catch (error) {
      if (!attemptedIntent && /\b404\b|not found/i.test(error instanceof Error ? error.message : String(error))) {
        options.repositories.completeWebhookLifecycle(repositoryId, false, removedHook);
        return "updated";
      }
      options.repositories.failWebhookLifecycle(
        repositoryId,
        error instanceof Error ? error.message : String(error),
        attemptedIntent,
      );
      throw error;
    }
    return "updated";
  };
  const enqueueWebhookReconciliation = (repositoryId: string) =>
    enqueueWebhookOperation(repositoryId, () => reconcileCurrentWebhookIntent(repositoryId));
  const ensureWebhookEvents = async (repository: RepositoryConfig): Promise<void> => {
    await enqueueWebhookReconciliation(repository.id);
  };
  const performSetUseWebhook = async (repositoryId: string): Promise<"updated" | "not_found" | "pending"> => {
    try {
      return await reconcileCurrentWebhookIntent(repositoryId);
    } catch {
      const latest = repositoryById(repositoryId);
      if (latest === undefined) return "not_found";
      return webhookIsPending(latest) ? "pending" : "updated";
    }
  };
  const setUseWebhook = async (
    repositoryId: string,
    useWebhook: boolean,
  ): Promise<"updated" | "not_found" | "pending"> => {
    const intent = options.repositories.setUseWebhookIntent(repositoryId, useWebhook);
    if (intent === "not_found") return intent;
    return enqueueWebhookOperation(repositoryId, () => performSetUseWebhook(repositoryId));
  };
  const repositoryById = (id: string): RepositoryInput | undefined =>
    options.repositories.listRepositories().find((repository) => repository.id === id);
  const webhookIsPending = (repository: RepositoryInput): boolean =>
    repository.webhookState !== undefined &&
    repository.webhookState !== (repository.useWebhook === true ? "enabled" : "disabled");
  return {
    ...createRepositoryHostBindingCliApi(options.config, options.repositories),
    ensureWebhookEvents,
    setUseWebhook,
    async addFromSlug(slug, requestedId, requestedBranch) {
      const match = repositorySlugPattern.exec(slug);
      if (!match) throw new ControlError("USAGE", "slug must be an owner/repository pair");
      const requestedOwner = match[1]!;
      const requestedName = match[2]!;
      if (requestedId !== undefined && !isValidRepositoryId(requestedId))
        throw new ControlError("USAGE", "id is invalid");
      if (
        requestedBranch !== undefined &&
        (requestedBranch.length === 0 || requestedBranch.length > 256 || /[\u0000-\u001f\u007f]/.test(requestedBranch))
      )
        throw new ControlError("USAGE", "defaultBranch is invalid");
      const metadata = object(
        parseJson((await options.gateway.run(["api", `repos/${slug}`, "--method", "GET"])).stdout),
      );
      const fullName = string(metadata.full_name, "full_name");
      const canonical = repositorySlugPattern.exec(fullName);
      if (
        !canonical ||
        canonical[1]!.toLowerCase() !== requestedOwner.toLowerCase() ||
        canonical[2]!.toLowerCase() !== requestedName.toLowerCase()
      )
        throw new ControlError("FAILED", "GitHub repository metadata does not match the requested slug");
      const id = requestedId ?? githubRepositoryId(fullName);
      const conflictingRepository = options.repositories
        .listRepositories()
        .find(
          (repository) =>
            repository.id === id ||
            (repository.provider === "github" && repository.externalId.toLowerCase() === fullName.toLowerCase()),
        );
      if (conflictingRepository !== undefined)
        throw new ControlError("CONFLICT", `Repository ${fullName} or id ${id} is already configured`);
      const remoteDefaultBranch = string(metadata.default_branch, "default_branch");
      if (
        remoteDefaultBranch.length === 0 ||
        remoteDefaultBranch.length > 256 ||
        /[\u0000-\u001f\u007f]/.test(remoteDefaultBranch)
      )
        throw new ControlError("FAILED", "GitHub repository returned an invalid default branch");
      if (requestedBranch !== undefined && requestedBranch !== remoteDefaultBranch)
        throw new ControlError("USAGE", "defaultBranch must match the GitHub repository default branch");

      let parsed: RepositoryConfig;
      try {
        parsed = parseRepository({
          id,
          provider: "github",
          externalId: fullName,
          owner: canonical[1],
          name: canonical[2],
          defaultBranch: requestedBranch ?? remoteDefaultBranch,
          enabled: true,
        });
      } catch (error) {
        throw new ControlError("USAGE", error instanceof Error ? error.message : "Repository metadata is invalid");
      }
      const existingRepository = options.repositories
        .listRepositories()
        .find(
          (repository) =>
            repository.id === id ||
            (repository.provider === "github" &&
              repository.externalId.toLowerCase() === parsed.externalId.toLowerCase()),
        );
      if (existingRepository !== undefined)
        throw new ControlError("CONFLICT", `Repository ${parsed.externalId} or id ${id} is already configured`);
      const normalized = {
        ...parsed,
        reviewConfigId: policyReviewConfigId(parsed, options.config.providers),
        policyDigest: gjcReviewPolicyDigest(),
        githubHost,
      };
      try {
        options.repositories.seedRepository(normalized);
      } catch (error) {
        const racedConflict = options.repositories
          .listRepositories()
          .some(
            (repository) =>
              repository.id === id ||
              (repository.provider === "github" &&
                repository.externalId.toLowerCase() === parsed.externalId.toLowerCase()),
          );
        if (racedConflict)
          throw new ControlError("CONFLICT", `Repository ${parsed.externalId} or id ${id} is already configured`);
        throw error;
      }
      const stored = repositoryById(id);
      if (stored === undefined || stored.externalId.toLowerCase() !== parsed.externalId.toLowerCase())
        throw new ControlError("CONFLICT", `Repository ${parsed.externalId} could not be added with id ${id}`);
      return {
        repository: policy(stored),
        outcome: webhookIsPending(stored) ? "pending" : "added",
      };
    },
    async update(id, rawPatch) {
      if (typeof id !== "string" || id.length === 0) throw new ControlError("USAGE", "id is invalid");
      if (invalidPolicyPatch(rawPatch)) throw new ControlError("USAGE", "patch is not a valid repository policy patch");
      const patch = rawPatch as RepositoryPolicyPatch;
      const webhookIntent = patch.enabled === false ? false : patch.useWebhook;
      if (
        !options.repositories.applyRepositoryPolicy(id, (current) => {
          let parsed: RepositoryConfig;
          try {
            const {
              reviewConfigId: _reviewConfigId,
              policyDigest: _policyDigest,
              ...currentPolicy
            } = policyRepository(current);
            parsed = parseRepository({ ...currentPolicy, ...patch });
          } catch (error) {
            throw new ControlError(
              "USAGE",
              error instanceof Error ? error.message : "Repository policy patch is invalid",
            );
          }
          if (patch.useWebhook === true && !parsed.enabled)
            throw new ControlError("USAGE", "a disabled repository cannot have webhooks enabled");
          return {
            input: { ...current, ...parsed },
            nextReviewConfigId: policyReviewConfigId(parsed, options.config.providers),
            webhookIntent,
          };
        })
      )
        throw new ControlError("NOT_FOUND", `Repository ${id} was not found`);

      if (webhookIntent !== undefined) {
        const webhookResult = await enqueueWebhookOperation(id, () => performSetUseWebhook(id));
        if (webhookResult === "not_found") throw new ControlError("NOT_FOUND", `Repository ${id} was not found`);
      }
      const updated = repositoryById(id);
      if (updated === undefined) throw new ControlError("NOT_FOUND", `Repository ${id} was not found`);
      return {
        repository: policy(updated),
        outcome: webhookIsPending(updated) ? "pending" : "updated",
      };
    },
    async add(repository, suppliedPolicy): Promise<RepositoryConfig> {
      const existing = options.repositories
        .listRepositories()
        .find(
          (candidate) =>
            candidate.id === repository.id ||
            (candidate.provider === repository.provider &&
              candidate.externalId.toLowerCase() === repository.externalId.toLowerCase()),
        );
      if (existing !== undefined) {
        if (
          existing.enabled !== false ||
          !repository.enabled ||
          existing.id !== repository.id ||
          existing.provider !== repository.provider ||
          existing.externalId.toLowerCase() !== repository.externalId.toLowerCase()
        )
          throw new ControlError(
            "CONFLICT",
            `Repository ${repository.externalId} or id ${repository.id} is already configured`,
          );
        const storedPolicy = policyRepository(existing);
        const requestedPolicy = policyRepository(repository);
        const supplied = suppliedPolicy ?? repository;
        const conflictingPolicy = policyPatchKeys.some(
          (key) =>
            key !== "enabled" &&
            Object.hasOwn(supplied, key) &&
            JSON.stringify(requestedPolicy[key]) !== JSON.stringify(storedPolicy[key]),
        );
        if (
          conflictingPolicy ||
          repository.owner !== existing.owner ||
          repository.name !== existing.name ||
          repository.defaultBranch !== existing.defaultBranch
        )
          throw new ControlError(
            "CONFLICT",
            `Repository ${repository.id} has different durable settings; use repo update to change its policy`,
          );
        const updated = await this.update!(existing.id, { enabled: true });
        return updated.repository;
      }
      const normalized = policy(repository);
      options.repositories.seedRepository({
        ...normalized,
        githubHost,
        useWebhook: normalized.useWebhook === true,
      });
      if (!normalized.enabled || normalized.useWebhook !== true) return policy(repositoryById(normalized.id)!);
      try {
        if (preflightRepository === undefined)
          throw new ConfigError("GitHub gateway does not support repository preflight");
        await preflightRepository(normalized, options.expectedLogin);
      } catch (error) {
        options.repositories.failWebhookLifecycle(
          normalized.id,
          error instanceof Error ? error.message : String(error),
          true,
        );
        return policy(repositoryById(normalized.id)!);
      }
      await enqueueWebhookOperation(normalized.id, () => performSetUseWebhook(normalized.id));
      return policy(repositoryById(normalized.id)!);
    },
    async remove(id): Promise<boolean> {
      if (
        !options.repositories.applyRepositoryPolicy(id, (current) => {
          const disabled = { ...current, enabled: false };
          return {
            input: disabled,
            nextReviewConfigId: policyReviewConfigId(disabled, options.config.providers),
            webhookIntent: false,
          };
        })
      )
        return false;
      await enqueueWebhookOperation(id, () => performSetUseWebhook(id));
      return true;
    },
    list(): readonly RepositoryConfig[] {
      return options.repositories.listRepositories().map(policy);
    },
    status(id?: string): unknown {
      return {
        repositories: options.repositories.repositoryStatus(id),
        controller: options.repositories.reviewControllerStatus(id),
      };
    },
    requestReview,
    retryReview,
    cancelReview(sessionId: string): boolean {
      return options.repositories.cancelReviewSession(sessionId, "cancelled_by_cli");
    },
  };
}

export function createProductionRepositoryCliApiFromEnvironment(
  config: ParangConfig,
  repositories: Repositories,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  runner: CommandRunner = bunCommandRunner,
): RepositoryCliApi {
  const host = configuredGitHubHost(config);
  const credential: GitHubUserCredential = {
    kind: "github_user",
    token: environment.PARANG_GITHUB_USER_TOKEN ?? "",
    ...(environment.PARANG_GITHUB_USER_LOGIN === undefined ? {} : { login: environment.PARANG_GITHUB_USER_LOGIN }),
    ...(host === undefined ? {} : { host }),
  };
  return createProductionRepositoryCliApi({
    config,
    repositories,
    gateway: createGhGateway(credential, runner, environment),
    webhookUrl: environment.PARANG_GITHUB_WEBHOOK_URL ?? "",
    webhookSecret: environment.PARANG_GITHUB_WEBHOOK_SECRET ?? "",
    ...(credential.login === undefined ? {} : { expectedLogin: credential.login }),
  });
}
