import { randomUUID } from "node:crypto";
import {
  ConfigError,
  configuredGitHubHost,
  githubRepositoryId,
  isValidRepositoryId,
  parseRepository,
} from "../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../config/types.js";
import { ControlError, type RepositoryPolicyPatch } from "../control/protocol.js";
import { createGhGateway, type GhGateway } from "../github-user/gh-gateway.js";
import { object, parseJson, string } from "../github-user/gh-gateway-json.js";
import {
  GhWebhookRequestError,
  hasExactWebhookEvents,
  reconcilePullRequestWebhook,
  type WebhookMutationGuards,
  webhookHttpStatus,
} from "../github-user/gh-gateway-repository.js";
import { createDescriptionObservationV1 } from "../github-user/pr-intent.js";
import { GhRateLimitedError } from "../github-user/rate-limit.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { ReviewIngressDispatcher, ReviewIngressQueueRefused } from "../ingress/dispatch.js";
import { manualGitHubReviewIntent, parseGitHubRepositorySlug } from "../ingress/github.js";
import { gjcReviewPolicyDigest } from "../runtime/gjc-review-session.js";
import { bunCommandRunner } from "../runtime/production.js";
import { evaluateCi } from "../runtime/production-command.js";
import type { Repositories, RepositoryInput } from "../storage/repositories.js";
import type {
  LegacyPublicationPublisherAttestationCandidateV2,
  LegacyPublicationPublisherAttestationRequestV2,
  LegacyPublicationPublisherAttestationV2,
  LegacyRepositoryHostBindingRequestV1,
  LegacyRepositoryHostBindingV1,
  RetryReviewOutcome,
} from "../storage/repository-types.js";
import { RepositoryPausedError } from "../storage/repository-types.js";
import { ciProofMetadata, persistCiObservationSnapshot } from "../workers/ci-gate.js";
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

import type { CiInspector } from "../control/protocol.js";
import { collectPullRequestRollup } from "../github-user/gh-gateway-pr.js";
import { inspectQueuedCheck } from "../github-user/queued-check-inspection.js";

export interface RepositoryCliApi extends RepositoryHostBindingCliApi {
  readonly inspectCi?: CiInspector;
  /** Void adapters support new repositories only; production returns the durable policy. */
  add(repository: RepositoryConfig): Promise<RepositoryConfig | undefined> | RepositoryConfig | undefined;
  addFromSlug?(
    slug: string,
    id?: string,
    defaultBranch?: string,
  ): Promise<{ readonly repository: RepositoryConfig; readonly outcome: "added" | "pending" }>;
  update?(
    id: string,
    patch: RepositoryPolicyPatch,
  ): Promise<{
    readonly repository: RepositoryConfig;
    readonly outcome: "updated" | "pending";
    /** A review queued or running under the previous review identity was queued again under the new one. */
    readonly reviewsRequeued?: boolean;
  }>;
  remove(id: string): Promise<boolean> | boolean;
  list(): Promise<readonly RepositoryConfig[]> | readonly RepositoryConfig[];
  status(id?: string): Promise<unknown> | unknown;
  /**
   * Makes sure a manual review target has a durable row: an unknown repository on the
   * configured host is created once from GitHub metadata, unlisted and with automatic
   * reviews off. A known row (listed or not) is left as it is.
   */
  ensureManualRepository?(target: {
    readonly host: string;
    readonly owner: string;
    readonly name: string;
  }): Promise<void>;
  /** `unresolvedPostHead` confirms an unresolved POST was not posted; `unknownResult` acknowledges the exact local attempt. */
  retryReview?(
    jobId: string,
    unresolvedPostHead?: string,
    unknownResult?: { readonly headSha: string; readonly attempt: number },
  ): Promise<RetryReviewOutcome>;
  ensureWebhookEvents?(repository: RepositoryConfig, mode?: "scheduled"): Promise<void>;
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
    autoSelfReview: repository.autoSelfReview !== false,
    prNotices: repository.prNotices !== false,
    requirePassedCi: requiresPassedCi(repository),
    requiredCiChecks: repository.requiredCiChecks ?? [],
    useWebhook: repository.useWebhook === true,
    ciSource: repository.ciSource ?? "rest_check_runs",

    ...(repository.reviewConfigId === undefined ? {} : { reviewConfigId: repository.reviewConfigId }),
    ...(repository.policyDigest === undefined ? {} : { policyDigest: repository.policyDigest }),
  };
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

const policyPatchKeys = [
  "enabled",
  "autoSelfReview",
  "prNotices",
  "useWebhook",
  "requirePassedCi",
  "requiredCiChecks",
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
  for (const key of ["enabled", "autoSelfReview", "prNotices", "useWebhook", "requirePassedCi"] as const)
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

const WEBHOOK_VERIFY_INTERVAL_MS = 15 * 60_000;
const WEBHOOK_REAPPLY_INTERVAL_MS = 6 * 60 * 60_000;

/** Production repository administration backed by durable state and a GitHub USER gateway. */
export function createProductionRepositoryCliApi(options: ProductionRepositoryCliOptions): RepositoryCliApi {
  const preflightRepository = options.gateway.preflightRepository;
  const createPullRequestWebhook = options.gateway.createPullRequestWebhook;
  const removePullRequestWebhooks = options.gateway.removePullRequestWebhooks;
  const githubHost = configuredGitHubHost(options.config) ?? "github.com";
  const policyGeneration = (
    repository: RepositoryInput | RepositoryConfig,
  ): Pick<RepositoryConfig, "ciEnforcementGeneration" | "ciPolicyRevision"> => ({
    ...(repository.ciEnforcementGeneration === undefined
      ? {}
      : { ciEnforcementGeneration: repository.ciEnforcementGeneration }),
    ...(repository.ciPolicyRevision === undefined ? {} : { ciPolicyRevision: repository.ciPolicyRevision }),
  });
  const policy = (repository: RepositoryInput | RepositoryConfig): RepositoryConfig => ({
    ...policyRepository(repository),
    ...policyGeneration(repository),
    reviewConfigId: policyReviewConfigId(repository, githubHost),
    policyDigest: gjcReviewPolicyDigest(),
  });
  const storedPolicy = (repository: RepositoryInput) => ({
    ...policy(repository),
    managed: repository.managed,
    managementRevision: repository.managementRevision,
  });
  // Configuration is fixed for this API instance. A restart or rotation cannot reuse its proof.
  const { webhookUrl, webhookSecret } = options;
  const mutationWebhook = (): { readonly url: string; readonly secret: string } => {
    if (webhookUrl.length === 0 || webhookSecret.length === 0) {
      throw new ConfigError("PARANG_GITHUB_WEBHOOK_URL and PARANG_GITHUB_WEBHOOK_SECRET must be set to use a webhook");
    }
    return { url: webhookUrl, secret: webhookSecret };
  };
  class UnresolvedWebhookMutationError extends Error {}
  class WebhookHostBindingError extends Error {
    constructor(boundHost: string | undefined) {
      super(
        boundHost === undefined
          ? "Repository has no durable GitHub host binding; verify its host and use repo bind-host before retrying"
          : "Repository GitHub host binding does not match configuration; use the bound GitHub host before retrying",
      );
    }
  }
  const webhookFailureMessage = (error: unknown, phase: "preflight" | "enable" | "remove"): string => {
    if (error instanceof UnresolvedWebhookMutationError)
      return "Previous GitHub webhook mutation outcome is unknown; reconciliation remains pending";
    if (error instanceof WebhookHostBindingError || error instanceof GhWebhookRequestError) return error.message;
    if (error instanceof GhRateLimitedError) return `GitHub rate limited webhook ${phase}`;
    if (phase === "enable" && (webhookUrl.length === 0 || webhookSecret.length === 0))
      return "Webhook URL and signing secret must be configured";
    const status = webhookHttpStatus(error);
    return status === undefined
      ? `GitHub webhook ${phase} failed`
      : `GitHub rejected webhook ${phase} (HTTP ${status}; check repository admin access)`;
  };
  /** Observes the pull request afresh and queues its current head as the operator retry of `retry.jobId`. */
  const admitRetry = async (
    pullRequestUrl: string,
    retry: {
      readonly jobId: string;
      readonly stopToken?: string;
      readonly unresolvedPostHead?: string;
      readonly unknownResult?: { readonly headSha: string; readonly attempt: number };
    },
  ): Promise<{ retryOutcome?: RetryReviewOutcome; closed?: true }> => {
    let resolvedCiFingerprint: string | undefined;
    let retryOutcome: RetryReviewOutcome | undefined;
    let closed = false;
    const manualRequestEpoch = new Date().toISOString();
    const policyDigest = gjcReviewPolicyDigest();
    const targets = options.repositories
      .listRepositories()
      .filter((repository) => repository.githubHost === githubHost)
      .map((repository) => ({
        id: repository.id,
        externalId: repository.externalId,
        reviewConfigId: repository.reviewConfigId ?? "",
        githubHost,
      }));
    const intent = manualGitHubReviewIntent(pullRequestUrl, "cli", targets, undefined, randomUUID());
    const dispatcher = new ReviewIngressDispatcher({
      repositories: options.repositories,
      resolver: {
        async resolve(request) {
          const repository = options.repositories.getRepository(request.repositoryId);
          if (!repository || repository.reviewConfigId !== request.presetId) return undefined;
          if (repository.managed === false) throw new RepositoryPausedError(repository.id);
          const assertManagement = () => {
            const current = options.repositories.getRepository(repository.id);
            if (!current || current.managed === false || current.managementRevision !== repository.managementRevision)
              throw new RepositoryPausedError(repository.id);
          };
          const pr = { owner: repository.owner, repo: repository.name, number: request.pullRequestNumber };
          const ciSnapshotCursor = options.repositories.captureCiObservationCursor(
            repository.id,
            request.pullRequestNumber,
          );
          const displayCiObservedAt = new Date().toISOString();
          const initial = await options.gateway.getPullRequest(pr);
          assertManagement();
          if (initial.state !== "OPEN") {
            closed = true;
            return undefined;
          }
          const policyState = (candidate: RepositoryInput | RepositoryConfig) => ({
            requirePassedCi: requiresPassedCi(candidate),
            requiredCiChecks: candidate.requiredCiChecks ?? [],
            ciSource: candidate.ciSource ?? "rest_check_runs",
            reviewConfigId: candidate.reviewConfigId,
            policyDigest: candidate.policyDigest,
          });
          const samePolicy = (left: ReturnType<typeof policyState>, right: ReturnType<typeof policyState>): boolean =>
            left.requirePassedCi === right.requirePassedCi &&
            left.ciSource === right.ciSource &&
            left.reviewConfigId === right.reviewConfigId &&
            left.policyDigest === right.policyDigest &&
            left.requiredCiChecks.length === right.requiredCiChecks.length &&
            left.requiredCiChecks.every((value, index) => value === right.requiredCiChecks[index]);
          let coherent: Awaited<ReturnType<NonNullable<GhGateway["getCoherentPullRequestObservation"]>>> | undefined;
          const baseRepository = policyRepository(repository);
          let readRepository: RepositoryConfig = baseRepository;
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const currentPolicy = options.repositories.getRepository(repository.id) ?? repository;
            const candidateRepository: RepositoryConfig = {
              ...baseRepository,
              requirePassedCi: requiresPassedCi(currentPolicy),
              requiredCiChecks: currentPolicy.requiredCiChecks ?? [],
              ciSource: currentPolicy.ciSource ?? "rest_check_runs",
              ...(currentPolicy.reviewConfigId === undefined ? {} : { reviewConfigId: currentPolicy.reviewConfigId }),
              ...(currentPolicy.policyDigest === undefined ? {} : { policyDigest: currentPolicy.policyDigest }),
            };
            const state = policyState(candidateRepository);
            // Operator retries are manual authority: always observe CI so the
            // running/failed evidence and its policy identity are persisted.
            if (
              candidateRepository.ciSource === "graphql_status_check_rollup" &&
              options.gateway.getPullRequestGraphQlChecks === undefined
            )
              throw new Error("Explicit GraphQL CI source is unavailable");
            const observeChecks = async (target: typeof pr, expectedHeadSha: string) => {
              assertManagement();
              const checks =
                candidateRepository.ciSource === "graphql_status_check_rollup"
                  ? await options.gateway.getPullRequestGraphQlChecks!(target, expectedHeadSha)
                  : await (options.gateway.getPullRequestRestChecks?.(target, expectedHeadSha) ??
                      options.gateway.getPullRequestChecks(target, expectedHeadSha));
              assertManagement();
              return checks;
            };
            const readCoherent = async () => {
              if (options.gateway.getCoherentPullRequestObservation === undefined) {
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
                return {
                  pullRequest: confirmed,
                  checks,
                  description,
                  ...(checks.ciApprovalWaiting === true ? { ciApprovalWaiting: true as const } : {}),
                };
              }
              return await options.gateway.getCoherentPullRequestObservation!(
                pr,
                initial.headRefOid,
                observeChecks,
                assertManagement,
              );
            };
            let candidate: typeof coherent;
            try {
              candidate = await readCoherent();
            } catch (error) {
              assertManagement();
              const after = options.repositories.getRepository(repository.id) ?? candidateRepository;
              if (!samePolicy(state, policyState(after))) continue;
              throw error;
            }
            assertManagement();
            const after = options.repositories.getRepository(repository.id) ?? candidateRepository;
            if (!samePolicy(state, policyState(after))) continue;
            coherent = candidate;
            readRepository = candidateRepository;
            break;
          }
          if (coherent === undefined) return undefined;
          const pullRequest = coherent.pullRequest;
          const checks = coherent.checks;
          if (pullRequest.state !== "OPEN") {
            closed = true;
            return undefined;
          }
          // CI cannot deny manual authority, but still records the observed policy result.
          const ci = evaluateCi(readRepository, pullRequest.headRefOid, pullRequest.baseRefOid, checks);
          resolvedCiFingerprint = ci.ciFingerprint;
          const observation = {
            repositoryId: repository.id,
            pullRequestNumber: request.pullRequestNumber,
            headSha: pullRequest.headRefOid,
            baseSha: pullRequest.baseRefOid,
            reviewConfigId: readRepository.reviewConfigId ?? repository.reviewConfigId,
            policyDigest,
            status: ci.status,
            ciSnapshotCursor,
            displayCiObservedAt,
            running: ci.running,
            ...(coherent.ciApprovalWaiting === true ? { ciApprovalWaiting: true as const } : {}),
            ciFingerprint: resolvedCiFingerprint,
            ...ciProofMetadata(ci),
            observedDescriptionDigest: coherent.description.observedDescriptionDigest,
            projectionDigest: coherent.description.projection.projectionDigest,
            intentProjection: coherent.description.projection,
          };
          const retained = options.repositories.withManagedRepository(repository.id, () => {
            assertManagement();
            if (persistCiObservationSnapshot(options.repositories, observation) === undefined) {
              // A newer CI snapshot must remain untouched, but CI does not authorize
              // this explicit manual retry. Still refuse competing work before
              // recording description evidence; admission rechecks atomically below.
              const disposition = options.repositories.operatorRetryDisposition(
                retry.jobId,
                undefined,
                pullRequest.headRefOid,
                retry.unresolvedPostHead !== undefined,
                retry.unknownResult,
              );
              if (disposition.outcome !== "retryable") return false;
            }
            options.repositories.insertOrGetReviewDescriptionSnapshot({
              repositoryId: observation.repositoryId,
              pullRequestNumber: observation.pullRequestNumber,
              headSha: observation.headSha,
              baseSha: observation.baseSha,
              observedDescriptionDigest: observation.observedDescriptionDigest,
              projectionDigest: observation.projectionDigest,
              projection: observation.intentProjection,
            });
            return true;
          });
          if (!retained) return undefined;
          return {
            repositoryId: repository.id,
            ...(repository.managementRevision === undefined
              ? {}
              : { managementRevision: repository.managementRevision }),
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
        const current = options.repositories.getRepository(request.repositoryId);
        if (!current || current.managed === false || current.managementRevision !== request.managementRevision)
          throw new RepositoryPausedError(request.repositoryId);
        if (current.reviewConfigId !== undefined && current.reviewConfigId !== request.presetId)
          throw new ReviewIngressQueueRefused();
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
        retryOutcome = options.repositories.retryOperatorReview(
          retry.jobId,
          retry.stopToken,
          request.headSha,
          enqueue,
          retry.unresolvedPostHead,
          retry.unknownResult,
          { baseSha: request.baseSha, reviewConfigId: request.presetId, policyDigest },
        );
        // Only an admitted request is recorded and counted; a refusal rolls back its receipt.
        if (retryOutcome !== "requeued") throw new ReviewIngressQueueRefused();
        return { outcome: "accepted" };
      },
    });
    const outcome = await dispatcher.dispatch(intent);
    return {
      ...(outcome === "paused"
        ? { retryOutcome: "paused" as const }
        : retryOutcome === undefined
          ? {}
          : { retryOutcome }),
      ...(closed ? { closed } : {}),
    };
  };
  /**
   * Retries a review that is neither live nor published by the same fresh
   * admission a manual request gets: the current head is observed on GitHub
   * and queued as a new manual-authority attempt. Whether a review POST is
   * unresolved is decided for that head, inside the admission; with
   * `unresolvedPostHead` the operator confirms the POST of that head was not
   * posted, and the retry is refused if GitHub's head is another one.
   * `unknownResult` acknowledges an exact local attempt with an unknown result;
   * storage validates the acknowledgement before admitting the retry.
   */
  const retryReview = async (
    jobId: string,
    unresolvedPostHead?: string,
    unknownResult?: { readonly headSha: string; readonly attempt: number },
  ): Promise<RetryReviewOutcome> => {
    if (options.repositories.reviewJobRepositoryPaused(jobId)) return "paused";
    const review = options.repositories.operatorRetryDisposition(jobId, undefined, null, false, unknownResult);
    if (review.outcome !== "retryable") return review.outcome;
    if (options.repositories.getRepository(review.repositoryId)?.managed === false) return "paused";
    const result = await admitRetry(review.pullRequestUrl, {
      ...review,
      ...(unresolvedPostHead === undefined ? {} : { unresolvedPostHead }),
      ...(unknownResult === undefined ? {} : { unknownResult }),
    });
    return result.retryOutcome ?? (result.closed ? "blocked_closed" : "blocked_stale");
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
  const verifiedWebhooks = new Map<
    string,
    { readonly intentVersion: string; readonly hookId: number; readonly appliedAt: number; readonly verifiedAt: number }
  >();
  // Honor retry deadlines for failures of this configuration, not a previous instance's configuration.
  const failedWebhookIntents = new Map<string, { readonly intentVersion: string; readonly failedAt: number }>();
  const recordWebhookFailure = (
    id: string,
    error: unknown,
    phase: "preflight" | "enable" | "remove",
    intentVersion: string,
  ): void => {
    const failedAt = Date.now();
    if (
      options.repositories.failWebhookLifecycle(
        id,
        webhookFailureMessage(error, phase),
        phase !== "remove",
        intentVersion,
      )
    )
      failedWebhookIntents.set(id, { intentVersion, failedAt });
  };
  const reconcileCurrentWebhookIntent = async (
    repositoryId: string,
    mode?: "scheduled",
  ): Promise<"updated" | "not_found"> => {
    const intentVersion = options.repositories.webhookIntentVersion(repositoryId);
    const current = repositoryById(repositoryId);
    if (current === undefined || intentVersion === undefined) return "not_found";
    const attemptedIntent = current.useWebhook === true;
    const trackedHook = current.webhookId === undefined ? undefined : { id: current.webhookId };
    const nowMs = Date.now();
    const failed = failedWebhookIntents.get(repositoryId);
    if (
      mode === "scheduled" &&
      failed?.intentVersion === intentVersion &&
      current.webhookNextAttemptAt !== undefined &&
      nowMs >= failed.failedAt &&
      nowMs < Date.parse(current.webhookNextAttemptAt)
    )
      return "updated";
    try {
      const unresolved = options.repositories.hasUnresolvedWebhookMutation(repositoryId);
      const needsBoundHost = attemptedIntent ? current.enabled : trackedHook !== undefined || unresolved;
      if (needsBoundHost && current.githubHost !== githubHost) throw new WebhookHostBindingError(current.githubHost);
      if (unresolved) {
        if (!attemptedIntent && removePullRequestWebhooks !== undefined) {
          const predecessor = options.repositories.readPendingWebhookPredecessor(
            repositoryId,
            intentVersion,
            githubHost,
          );
          if (predecessor !== undefined) {
            await removePullRequestWebhooks(
              { owner: predecessor.owner, name: predecessor.name },
              predecessor.hookId,
              githubHost,
            );
            options.repositories.retirePendingWebhookPredecessor(repositoryId, predecessor);
          }
        }
        throw new UnresolvedWebhookMutationError();
      }
      if (attemptedIntent) {
        if (!current.enabled) return "updated";
        const { url, secret } = mutationWebhook();
        if (createPullRequestWebhook === undefined)
          throw new ConfigError("GitHub gateway does not support webhook provisioning");
        const proof = verifiedWebhooks.get(repositoryId);
        const reusable =
          proof !== undefined &&
          proof.intentVersion === intentVersion &&
          proof.hookId === trackedHook?.id &&
          current.webhookState === "enabled" &&
          current.webhookUrl === url &&
          nowMs >= proof.verifiedAt &&
          nowMs < proof.appliedAt + WEBHOOK_REAPPLY_INTERVAL_MS
            ? proof
            : undefined;
        if (reusable !== undefined && nowMs < reusable.verifiedAt + WEBHOOK_VERIFY_INTERVAL_MS) return "updated";
        let retainedHookId: number | undefined;
        const guards: WebhookMutationGuards = {
          reserveMutation(targetHookId) {
            const token = options.repositories.reserveWebhookMutation(
              repositoryId,
              intentVersion,
              githubHost,
              url,
              targetHookId,
              trackedHook?.id,
              current.webhookUrl,
            );
            if (token === undefined) throw new Error("Webhook mutation intent is no longer current");
            return {
              retain(id) {
                if (!options.repositories.retainWebhookMutation(repositoryId, token, targetHookId, id, url))
                  throw new UnresolvedWebhookMutationError();
                retainedHookId = id;
              },
              reject: () => options.repositories.rejectWebhookMutation(repositoryId, token),
            };
          },
          assertCanPatchTracked() {
            if (
              !options.repositories.canPatchWebhook(
                repositoryId,
                intentVersion,
                githubHost,
                trackedHook?.id,
                current.webhookUrl,
              )
            )
              throw new Error("Webhook patch intent is no longer current");
          },
        };
        // Pass the durable hook ID through so the gateway can repair its URL without creating a second hook.
        const reconciled =
          reusable === undefined
            ? { hook: await createPullRequestWebhook(current, url, secret, guards, githubHost), applied: true }
            : await reconcilePullRequestWebhook(
                options.gateway.run,
                current,
                url,
                secret,
                {
                  id: reusable.hookId,
                  secretApplied: true,
                },
                guards,
                githubHost,
              );
        const { hook } = reconciled;
        const refreshed = reconciled.applied
          ? options.repositories.completeWebhookLifecycle(
              repositoryId,
              true,
              { id: hook.id, url },
              {
                intentVersion,
                hookId: retainedHookId ?? trackedHook?.id,
                hookUrl: retainedHookId === undefined ? current.webhookUrl : url,
              },
            )
          : options.repositories.webhookIntentVersion(repositoryId) === intentVersion;
        const completedAt = Date.now();
        const appliedAt = reconciled.applied ? completedAt : reusable?.appliedAt;
        if (
          refreshed &&
          appliedAt !== undefined &&
          hook.active &&
          hook.url === url &&
          hasExactWebhookEvents(hook.events)
        ) {
          verifiedWebhooks.set(repositoryId, { intentVersion, hookId: hook.id, appliedAt, verifiedAt: completedAt });
        } else {
          verifiedWebhooks.delete(repositoryId);
        }
      } else {
        verifiedWebhooks.delete(repositoryId);
        if (trackedHook !== undefined) {
          if (removePullRequestWebhooks === undefined)
            throw new ConfigError("GitHub gateway does not support webhook removal");
          await removePullRequestWebhooks(policy(current), trackedHook.id, githubHost);
        }
        options.repositories.completeWebhookLifecycle(repositoryId, false, trackedHook);
      }
    } catch (error) {
      verifiedWebhooks.delete(repositoryId);
      recordWebhookFailure(
        repositoryId,
        error instanceof WebhookHostBindingError || !options.repositories.hasUnresolvedWebhookMutation(repositoryId)
          ? error
          : new UnresolvedWebhookMutationError(),
        attemptedIntent ? "enable" : "remove",
        intentVersion,
      );
      throw error;
    }
    failedWebhookIntents.delete(repositoryId);
    return "updated";
  };
  const ensureWebhookEvents = async (repository: RepositoryConfig, mode?: "scheduled"): Promise<void> => {
    await enqueueWebhookOperation(repository.id, () => reconcileCurrentWebhookIntent(repository.id, mode));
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
    if (useWebhook && repositoryById(repositoryId)?.enabled === false) throw automaticReviewsOffWebhook();
    const intent = options.repositories.setUseWebhookIntent(repositoryId, useWebhook);
    if (intent === "not_found") return intent;
    return enqueueWebhookOperation(repositoryId, () => performSetUseWebhook(repositoryId));
  };
  const repositoryById = (id: string): RepositoryInput | undefined =>
    options.repositories.listRepositories().find((repository) => repository.id === id);
  const webhookIsPending = (repository: RepositoryInput): boolean =>
    repository.webhookState !== undefined &&
    repository.webhookState !== (repository.useWebhook === true ? "enabled" : "disabled");
  const repositoryByIdentity = (repository: Pick<RepositoryConfig, "id" | "externalId">): RepositoryInput | undefined =>
    options.repositories
      .listRepositories()
      .find(
        (candidate) =>
          candidate.id === repository.id ||
          (candidate.provider === "github" &&
            candidate.externalId.toLowerCase() === repository.externalId.toLowerCase()),
      );
  /** Reads canonical repository metadata from GitHub with the `repo add` defaults. */
  const repositoryFromGitHub = async (
    slug: string,
    requestedId?: string,
    requestedBranch?: string,
  ): Promise<RepositoryConfig> => {
    const match = parseGitHubRepositorySlug(slug);
    if (!match) throw new ControlError("USAGE", "slug must be an owner/repository pair");
    if (requestedId !== undefined && !isValidRepositoryId(requestedId))
      throw new ControlError("USAGE", "id is invalid");
    if (
      requestedBranch !== undefined &&
      (requestedBranch.length === 0 || requestedBranch.length > 256 || /[\u0000-\u001f\u007f]/.test(requestedBranch))
    )
      throw new ControlError("USAGE", "defaultBranch is invalid");
    const metadata = object(parseJson((await options.gateway.run(["api", `repos/${slug}`, "--method", "GET"])).stdout));
    const fullName = string(metadata.full_name, "full_name");
    const canonical = parseGitHubRepositorySlug(fullName);
    if (
      !canonical ||
      canonical.owner.toLowerCase() !== match.owner.toLowerCase() ||
      canonical.name.toLowerCase() !== match.name.toLowerCase()
    )
      throw new ControlError("FAILED", "GitHub repository metadata does not match the requested slug");
    const remoteDefaultBranch = string(metadata.default_branch, "default_branch");
    if (
      remoteDefaultBranch.length === 0 ||
      remoteDefaultBranch.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(remoteDefaultBranch)
    )
      throw new ControlError("FAILED", "GitHub repository returned an invalid default branch");
    if (requestedBranch !== undefined && requestedBranch !== remoteDefaultBranch)
      throw new ControlError("USAGE", "defaultBranch must match the GitHub repository default branch");
    try {
      return parseRepository({
        id: requestedId ?? githubRepositoryId(fullName),
        provider: "github",
        externalId: fullName,
        owner: canonical.owner,
        name: canonical.name,
        defaultBranch: requestedBranch ?? remoteDefaultBranch,
        enabled: true,
      });
    } catch (error) {
      throw new ControlError("USAGE", error instanceof Error ? error.message : "Repository metadata is invalid");
    }
  };
  const ensureManualRepository = async (target: {
    readonly host: string;
    readonly owner: string;
    readonly name: string;
  }): Promise<void> => {
    if (target.host !== githubHost) return;
    const known = (): boolean =>
      options.repositories
        .listRepositories()
        .some(
          (repository) =>
            repository.provider === "github" &&
            repository.githubHost === githubHost &&
            repository.externalId.toLowerCase() === `${target.owner}/${target.name}`.toLowerCase(),
        );
    if (known()) return;
    const parsed = await repositoryFromGitHub(`${target.owner}/${target.name}`);
    // Concurrent requests for the same repository may both reach here; the
    // loser's createRepository is a no-op and the request reuses the winner's row.
    options.repositories.createRepository({
      ...parsed,
      enabled: false,
      listed: false,
      reviewConfigId: policyReviewConfigId(parsed, githubHost),
      policyDigest: gjcReviewPolicyDigest(),
      githubHost,
    });
  };
  return {
    ...createRepositoryHostBindingCliApi(options.config, options.repositories),
    ensureWebhookEvents,
    setUseWebhook,
    ensureManualRepository,
    async addFromSlug(slug, requestedId, requestedBranch) {
      const parsed = await repositoryFromGitHub(slug, requestedId, requestedBranch);
      const id = parsed.id;
      const existingRepository = repositoryByIdentity(parsed);
      if (existingRepository !== undefined) {
        // An unlisted row (removed, or created by a manual review) goes back in
        // the list as it is: same id, settings (including autoSelfReview OFF),
        // identity and history. Parsed defaults apply only to new registrations.
        if (
          existingRepository.listed !== false ||
          existingRepository.externalId.toLowerCase() !== parsed.externalId.toLowerCase() ||
          (requestedId !== undefined && existingRepository.id !== requestedId)
        )
          throw new ControlError("CONFLICT", `Repository ${parsed.externalId} or id ${id} is already configured`);
        options.repositories.relistRepository(existingRepository.id, true);
        return { repository: storedPolicy(repositoryById(existingRepository.id)!), outcome: "added" };
      }
      const normalized = {
        ...parsed,
        reviewConfigId: policyReviewConfigId(parsed, githubHost),
        policyDigest: gjcReviewPolicyDigest(),
        githubHost,
      };
      if (!options.repositories.createRepository(normalized))
        throw new ControlError("CONFLICT", `Repository ${parsed.externalId} or id ${id} is already configured`);
      const stored = repositoryById(id);
      if (stored === undefined || stored.externalId.toLowerCase() !== parsed.externalId.toLowerCase())
        throw new ControlError("CONFLICT", `Repository ${parsed.externalId} could not be added with id ${id}`);
      return {
        repository: storedPolicy(stored),
        outcome: webhookIsPending(stored) ? "pending" : "added",
      };
    },
    async update(id, rawPatch) {
      if (typeof id !== "string" || id.length === 0) throw new ControlError("USAGE", "id is invalid");
      if (invalidPolicyPatch(rawPatch)) throw new ControlError("USAGE", "patch is not a valid repository policy patch");
      const patch = rawPatch as RepositoryPolicyPatch;
      const webhookIntent = patch.enabled === false ? false : patch.useWebhook;
      const applied = options.repositories.applyRepositoryPolicy(id, (current) => {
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
        if (patch.useWebhook === true && !parsed.enabled) throw automaticReviewsOffWebhook();
        const previousGeneration = policyGeneration(current);
        const currentRequiresCi = requiresPassedCi(current);
        const nextRequiresCi = requiresPassedCi(parsed);
        const ciEnforcementGeneration =
          !currentRequiresCi && nextRequiresCi
            ? (previousGeneration.ciEnforcementGeneration ?? 0) + 1
            : (previousGeneration.ciEnforcementGeneration ?? 0);
        const ciPolicyRevision =
          currentRequiresCi === nextRequiresCi
            ? (previousGeneration.ciPolicyRevision ?? 0)
            : (previousGeneration.ciPolicyRevision ?? 0) + 1;
        const nextGeneration = { ciEnforcementGeneration, ciPolicyRevision };
        const nextIdentity = { ...parsed, ...nextGeneration };
        return {
          input: { ...current, ...parsed, ...nextGeneration },
          nextReviewConfigId: policyReviewConfigId(nextIdentity, githubHost),
          webhookIntent,
        };
      });
      if (!applied) throw new ControlError("NOT_FOUND", `Repository ${id} was not found`);

      if (webhookIntent !== undefined) {
        const webhookResult = await enqueueWebhookOperation(id, () => performSetUseWebhook(id));
        if (webhookResult === "not_found") throw new ControlError("NOT_FOUND", `Repository ${id} was not found`);
      }
      const updated = repositoryById(id);
      if (updated === undefined) throw new ControlError("NOT_FOUND", `Repository ${id} was not found`);
      return {
        repository: storedPolicy(updated),
        outcome: webhookIsPending(updated) ? "pending" : "updated",
        reviewsRequeued: applied.reviewsRequeued,
      };
    },
    async add(repository): Promise<RepositoryConfig> {
      const existing = repositoryByIdentity(repository);
      if (existing !== undefined) {
        if (
          existing.listed !== false ||
          existing.provider !== repository.provider ||
          existing.externalId.toLowerCase() !== repository.externalId.toLowerCase()
        )
          throw new ControlError(
            "CONFLICT",
            `Repository ${repository.externalId} or id ${repository.id} is already configured`,
          );
        // A repository that is not in the list (removed, or reviewed once
        // manually) is listed again as it is: same id, saved settings, review
        // identity and history, including autoSelfReview OFF. Only enabled is
        // taken from the request; repo update changes the rest.
        options.repositories.relistRepository(existing.id, repository.enabled);
        return storedPolicy(repositoryById(existing.id)!);
      }
      const normalized = policy(repository);
      if (
        !options.repositories.createRepository({
          ...normalized,
          githubHost,
          useWebhook: normalized.useWebhook === true,
        })
      )
        throw new ControlError(
          "CONFLICT",
          `Repository ${repository.externalId} or id ${repository.id} is already configured`,
        );
      if (!normalized.enabled || normalized.useWebhook !== true) return storedPolicy(repositoryById(normalized.id)!);
      const intentVersion = options.repositories.webhookIntentVersion(normalized.id);
      try {
        if (preflightRepository === undefined)
          throw new ConfigError("GitHub gateway does not support repository preflight");
        await preflightRepository(normalized, options.expectedLogin);
      } catch (error) {
        if (intentVersion !== undefined) recordWebhookFailure(normalized.id, error, "preflight", intentVersion);
        return storedPolicy(repositoryById(normalized.id)!);
      }
      await enqueueWebhookOperation(normalized.id, () => performSetUseWebhook(normalized.id));
      return storedPolicy(repositoryById(normalized.id)!);
    },
    async remove(id): Promise<boolean> {
      // Leaves queued and running reviews alone; only automatic reviews and the webhook stop.
      if (!options.repositories.removeRepository(id)) return false;
      await enqueueWebhookOperation(id, () => performSetUseWebhook(id));
      return true;
    },
    list(): readonly RepositoryConfig[] {
      return options.repositories
        .listRepositories()
        .filter((repository) => repository.listed !== false)
        .map(storedPolicy);
    },
    status(id?: string): unknown {
      return { repositories: options.repositories.repositoryStatus(id) };
    },
    async inspectCi(request) {
      const { repository, pullRequestNumber, headSha } = request;
      if (repository.host !== githubHost) throw new Error("GitHub inspection host mismatch");
      const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
      const { gateway } = options;
      return inspectQueuedCheck(
        request,
        async () => {
          const observation = await collectPullRequestRollup(gateway.run, pr, headSha);
          const latest = await gateway.getPullRequest(pr);
          if (
            latest.state !== "OPEN" ||
            latest.headRefOid !== observation.head ||
            latest.baseRefOid !== observation.base
          )
            throw new Error("Pull request changed during CI inspection");
          return observation;
        },
        async (path) => parseJson((await gateway.run(["api", path, "--method", "GET"])).stdout),
      );
    },
    retryReview,
  };
}

const automaticReviewsOffWebhook = (): ControlError =>
  new ControlError("USAGE", "a repository with automatic reviews off cannot have webhooks enabled");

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
