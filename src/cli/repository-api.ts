import { randomUUID } from "node:crypto";
import { ConfigError, githubApiHost } from "../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../config/types.js";
import { createGhGateway, type GhGateway } from "../github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../github-user/pr-intent.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { ReviewIngressDispatcher, ReviewIngressQueueRefused } from "../ingress/dispatch.js";
import { manualGitHubReviewIntent } from "../ingress/github.js";
import { gjcReviewPolicyDigest, isCommentReviewCompletion } from "../runtime/gjc-review-session.js";
import { bunCommandRunner } from "../runtime/production.js";
import { ciAuthorizationFingerprint, ciProofPassed, ciStatus } from "../runtime/production-command.js";
import type { Repositories, RepositoryInput } from "../storage/repositories.js";
import type {
  OperatorFailedReviewAdmission,
  OperatorRetryableFailedReview,
  RetryReviewOutcome,
} from "../storage/repository-types.js";
import { policyReviewConfigId } from "./policy-identity.js";

export interface RepositoryCliApi {
  add(repository: RepositoryConfig): Promise<void> | void;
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
  };
}

export function configuredGitHubHost(config: ParangConfig): string | undefined {
  const apiUrl = config.providers.github?.apiUrl;
  return apiUrl === undefined ? undefined : githubApiHost(apiUrl);
}

/** Production repository administration backed by durable state and a GitHub USER gateway. */
export function createProductionRepositoryCliApi(options: ProductionRepositoryCliOptions): RepositoryCliApi {
  const preflightRepository = options.gateway.preflightRepository;
  const createPullRequestWebhook = options.gateway.createPullRequestWebhook;
  const removePullRequestWebhooks = options.gateway.removePullRequestWebhooks;
  const githubHost = configuredGitHubHost(options.config);
  const policy = (repository: RepositoryInput | RepositoryConfig): RepositoryConfig => ({
    ...policyRepository(repository),
    reviewConfigId: policyReviewConfigId(repository, options.config.providers),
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
    failed?: OperatorRetryableFailedReview,
  ): Promise<{ review: string; retryOutcome?: RetryReviewOutcome }> => {
    let resolvedCiFingerprint: string | undefined;
    let failedAdmission: OperatorFailedReviewAdmission | undefined;
    let persistFailedObservation: (() => void) | undefined;
    let retryOutcome: RetryReviewOutcome | undefined;
    let queued = false;
    const manualRequestEpoch = new Date(
      failed === undefined ? Date.now() : Math.max(Date.now(), Date.parse(failed.requestEpoch) + 1),
    ).toISOString();
    const policyDigest = gjcReviewPolicyDigest();
    const targets = options.repositories.listRepositories().map((repository) => ({
      id: repository.id,
      externalId: repository.externalId,
      reviewConfigId: repository.reviewConfigId ?? "",
      ...(repository.githubHost === undefined ? {} : { githubHost: repository.githubHost }),
      enabled: repository.enabled !== false,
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
            failed !== undefined &&
            (request.repositoryId !== failed.repositoryId ||
              request.pullRequestNumber !== failed.pullRequestNumber ||
              initial.headRefOid.toLowerCase() !== failed.headSha.toLowerCase())
          )
            return undefined;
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
          if (
            failed !== undefined &&
            (pullRequest.headRefOid.toLowerCase() !== failed.headSha.toLowerCase() ||
              pullRequest.authorLogin.toLowerCase() !== initial.authorLogin.toLowerCase() ||
              pullRequest.requestedReviewers
                .map((login) => login.toLowerCase())
                .sort()
                .join("\n") !==
                initial.requestedReviewers
                  .map((login) => login.toLowerCase())
                  .sort()
                  .join("\n"))
          )
            return undefined;
          if (requiresPassedCi(repository) && !ciProofPassed(repository, checks)) return undefined;
          if (failed !== undefined) {
            if (options.gateway.getPullRequestReviews === undefined)
              throw new Error("GitHub review history is required for failed review retry");
            const viewer = await options.gateway.verifyUser(options.expectedLogin);
            if (typeof viewer.login !== "string" || viewer.login.trim().length === 0)
              throw new Error("Authenticated GitHub viewer is required for failed review retry");
            const login = viewer.login.toLowerCase();
            const selfReview = pullRequest.authorLogin.toLowerCase() === login;
            const viewerRequested = pullRequest.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === login);
            // Retrying an assignment cannot turn its removal into COMMENT-mode
            // authority. The final PR read below must retain this reviewer set.
            if (failed.requestAuthority === "assignment" && (selfReview || !viewerRequested)) return undefined;
            if (selfReview && repository.commentOnSelfReview === false) return undefined;
            const commentReviewAllowed = selfReview ? repository.commentOnSelfReview !== false : !viewerRequested;
            // Match production completion semantics: native formal verdicts or
            // authorized, marker-verified COMMENT reviews only. PENDING is not
            // submitted; DISMISSED supersedes an older verdict. Unreadable
            // history and invalid submitted timestamps never imply absence.
            const exactReviews = (await options.gateway.getPullRequestReviews(pr)).filter(
              (review) =>
                review.login.toLowerCase() === login && review.commitId.toLowerCase() === failed.headSha.toLowerCase(),
            );
            if (
              exactReviews.some(
                (review) =>
                  !["APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED", "PENDING"].includes(review.state) ||
                  (review.state !== "PENDING" && !Number.isFinite(Date.parse(review.submittedAt))),
              )
            )
              throw new Error("GitHub review state or timestamp is invalid");
            const reviews = exactReviews.filter(
              (review) =>
                ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state) ||
                (commentReviewAllowed && isCommentReviewCompletion(review)),
            );
            const latest = [...reviews].sort(
              (left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt) || right.id - left.id,
            )[0];
            // Compare with the captured request, NOT the newly generated manual
            // epoch, which would otherwise hide an uncertain prior publication.
            // GitHub timestamps have second precision; same-second evidence is
            // ambiguous and must not authorize a duplicate review.
            if (
              latest !== undefined &&
              latest.state !== "DISMISSED" &&
              Date.parse(latest.submittedAt) >= Math.floor(Date.parse(failed.requestEpoch) / 1_000) * 1_000
            )
              return undefined;
            const confirmed = await options.gateway.getPullRequest(pr);
            if (
              confirmed.state !== "OPEN" ||
              confirmed.isDraft !== pullRequest.isDraft ||
              confirmed.headRefOid.toLowerCase() !== pullRequest.headRefOid.toLowerCase() ||
              confirmed.baseRefOid.toLowerCase() !== pullRequest.baseRefOid.toLowerCase() ||
              confirmed.authorLogin.toLowerCase() !== pullRequest.authorLogin.toLowerCase() ||
              confirmed.requestedReviewers
                .map((reviewer) => reviewer.toLowerCase())
                .sort()
                .join("\n") !==
                pullRequest.requestedReviewers
                  .map((reviewer) => reviewer.toLowerCase())
                  .sort()
                  .join("\n") ||
              typeof confirmed.title !== "string" ||
              typeof confirmed.body !== "string"
            )
              return undefined;
            if (
              createDescriptionObservationV1({ title: confirmed.title, body: confirmed.body })
                .observedDescriptionDigest !== coherent.description.observedDescriptionDigest
            )
              return undefined;
          }
          const status = ciStatus(repository, checks);
          const observation = {
            repositoryId: repository.id,
            pullRequestNumber: request.pullRequestNumber,
            headSha: pullRequest.headRefOid,
            baseSha: pullRequest.baseRefOid,
            reviewConfigId: repository.reviewConfigId,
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
          const persistObservation = () => {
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
              false,
              resolvedCiFingerprint,
            );
          };
          if (failed === undefined) persistObservation();
          else {
            failedAdmission = {
              ...observation,
              policyDigest,
              requestEpoch: manualRequestEpoch,
              ciFingerprint: resolvedCiFingerprint,
            };
            persistFailedObservation = persistObservation;
          }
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
        if (failed !== undefined) {
          if (failedAdmission === undefined || persistFailedObservation === undefined)
            throw new ReviewIngressQueueRefused();
          const persistObservation = persistFailedObservation;
          retryOutcome = options.repositories.retryOperatorFailedReview(failed, failedAdmission, () => {
            persistObservation();
            return enqueue();
          });
          queued = retryOutcome === "requeued";
          if (!queued) throw new ReviewIngressQueueRefused();
        } else if (stopped === undefined) {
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
    if (stopped !== undefined) {
      const result = await requestReview(stopped.pullRequestUrl, stopped);
      return result.retryOutcome ?? "blocked_stale";
    }
    const failed = options.repositories.getOperatorRetryableFailedReview(jobId);
    if (failed === undefined) return "terminal";
    const result = await requestReview(failed.pullRequestUrl, undefined, failed);
    return result.retryOutcome ?? "blocked_stale";
  };
  const ensureWebhookEvents = async (repository: RepositoryConfig): Promise<void> => {
    const normalized = policy(repository);
    if (!normalized.enabled || normalized.useWebhook !== true) return;
    if (createPullRequestWebhook === undefined)
      throw new ConfigError("GitHub gateway does not support webhook provisioning");
    const webhook = mutationWebhook();
    const reconciled = await createPullRequestWebhook(normalized, webhook.url, webhook.secret);
    options.repositories.completeWebhookLifecycle(normalized.id, true, { id: reconciled.id, url: webhook.url });
    options.repositories.upsertRepository({
      ...normalized,
      policyDigest: gjcReviewPolicyDigest(),
      ...(githubHost === undefined ? {} : { githubHost }),
      useWebhook: true,
      webhookUrl: webhook.url,
      webhookId: reconciled.id,
      webhookState: "enabled",
    });
  };
  const webhookOperations = new Map<string, Promise<"updated" | "not_found" | "pending">>();
  const performSetUseWebhook = async (
    repositoryId: string,
    useWebhook: boolean,
  ): Promise<"updated" | "not_found" | "pending"> => {
    const current = options.repositories.listRepositories().find((candidate) => candidate.id === repositoryId);
    if (!current) return "not_found";
    const intent = options.repositories.setUseWebhookIntent(repositoryId, useWebhook);
    if (intent === "not_found") return intent;
    if (useWebhook) {
      try {
        await ensureWebhookEvents(policy({ ...current, useWebhook: true }));
        return "updated";
      } catch (error) {
        options.repositories.failWebhookLifecycle(
          repositoryId,
          error instanceof Error ? error.message : String(error),
          true,
        );
        return "pending";
      }
    }
    try {
      if (current.webhookId !== undefined) {
        if (removePullRequestWebhooks === undefined)
          throw new ConfigError("GitHub gateway does not support webhook removal");
        await removePullRequestWebhooks(policy(current), current.webhookId);
      }
      options.repositories.completeWebhookLifecycle(repositoryId, false);
      return "updated";
    } catch (error) {
      if (/\b404\b|not found/i.test(error instanceof Error ? error.message : String(error))) {
        options.repositories.completeWebhookLifecycle(repositoryId, false);
        return "updated";
      }
      // The desired OFF state is durable and polling remains usable even if
      // GitHub cleanup is temporarily unavailable.
      options.repositories.failWebhookLifecycle(
        repositoryId,
        error instanceof Error ? error.message : String(error),
        false,
      );
      return "pending";
    }
  };
  const setUseWebhook = async (
    repositoryId: string,
    useWebhook: boolean,
  ): Promise<"updated" | "not_found" | "pending"> => {
    const previous = webhookOperations.get(repositoryId);
    const operation = (previous ?? Promise.resolve()).then(() => performSetUseWebhook(repositoryId, useWebhook));
    webhookOperations.set(repositoryId, operation);
    try {
      return await operation;
    } finally {
      if (webhookOperations.get(repositoryId) === operation) webhookOperations.delete(repositoryId);
    }
  };
  return {
    ensureWebhookEvents,
    setUseWebhook,
    async add(repository): Promise<void> {
      const normalized = policy(repository);
      options.repositories.upsertRepository({
        ...normalized,
        policyDigest: gjcReviewPolicyDigest(),
        ...(githubHost === undefined ? {} : { githubHost }),
        useWebhook: normalized.useWebhook === true,
      });
      if (!normalized.enabled || normalized.useWebhook !== true) return;
      try {
        if (preflightRepository === undefined)
          throw new ConfigError("GitHub gateway does not support repository preflight");
        await preflightRepository(normalized, options.expectedLogin);
        await setUseWebhook(normalized.id, true);
      } catch (error) {
        options.repositories.failWebhookLifecycle(
          normalized.id,
          error instanceof Error ? error.message : String(error),
          true,
        );
      }
    },
    async remove(id): Promise<boolean> {
      const repository = options.repositories.listRepositories().find((candidate) => candidate.id === id);
      if (!repository) return false;
      await setUseWebhook(id, false);
      if (!repository.enabled) return true;
      return options.repositories.removeRepository(id) || !options.repositories.getEnabledRepository(id);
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
