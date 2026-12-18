import { ConfigError, configuredGitHubHost, loadConfigFile, parseRepository } from "../../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../../config/types.js";
import { createEnvironmentControls } from "../../control/environments.js";
import { createControlService } from "../../control/service.js";
import { isGhPullRequestNotFound } from "../../github-user/gh-gateway-repository.js";
import { classifyGhError, type RateLimitGate, rateLimitDeadline } from "../../github-user/rate-limit.js";
import type { VerifiedGitHubWebhook } from "../../github-user/webhooks.js";
import { createControlHandler, validateControlToken } from "../../http/control.js";
import { createDashboardHandler, type DashboardControl, type DashboardStatus } from "../../http/dashboard.js";
import { startWebhookServer } from "../../http/server.js";
import { verifyDiscordEvent, verifyDiscordSignature } from "../../ingress/discord.js";
import {
  type ChatIngressDispatcherOptions,
  dispatchVerifiedChatEvent,
  manualReviewOutcomeMessage,
  ReviewIngressDispatcher,
  ReviewIngressQueueRefused,
  type ReviewIngressResult,
} from "../../ingress/dispatch.js";
import {
  durableGitHubTargets,
  GitHubPullRequestNotAccessibleError,
  type GitHubRepositoryTargets,
  GitHubReviewTargetError,
  manualGitHubReviewIntent,
  parseGitHubPullRequestUrl,
} from "../../ingress/github.js";
import { verifySlackEvent, verifySlackUrlChallenge } from "../../ingress/slack.js";
import type { ExactHeadReviewRequest, ReviewIntentResolver, ReviewRequestIntent } from "../../ingress/types.js";
import {
  DiscordInteractionReplyTransport,
  DiscordTransport,
  type NotificationTransport,
  notificationTargetsConfigured,
  OutboxDispatcher,
  SlackReplyTransport,
  SlackTransport,
  TelegramTransport,
} from "../../notifications/outbox.js";
import { StructuredLogger } from "../../observability/logger.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../../observability/metrics.js";
import { gjcReviewPolicyDigest } from "../../runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../../runtime/production.js";
import { createControlReviewReader } from "../../storage/control-reviews.js";
import { ParangDatabase } from "../../storage/database.js";
import { Repositories } from "../../storage/repositories.js";
import {
  optionalCiFingerprint,
  RepositoryPausedError,
  waitingMergeabilityLifetimeMs,
} from "../../storage/repository-types.js";
import { parangRevision, parangVersion } from "../../version.js";
import {
  type CiObservation,
  ciProofMetadata,
  isPrOnlyCiObservation,
  persistCiObservationSnapshot,
  persistWaitingMergeability,
  processCiObservation,
} from "../../workers/ci-gate.js";
import {
  createProductionRepositoryCliApiFromEnvironment,
  policyRepository,
  type RepositoryCliApi,
} from "../repository-api.js";
import { readUpdateHold, updateDirectories } from "../update/state.js";
import {
  type ControlPlaneRuntime,
  dispatchDaemonWebhook,
  startDaemonLifecycle,
  withReviewAdmissionAuthority,
} from "./lifecycle.js";
import {
  boundedIntervalFromEnvironment,
  portFromEnvironment,
  registerProcessShutdown,
  requiredEnvironment,
} from "./process.js";
export async function runDaemon(configPath: string, runtime?: ControlPlaneRuntime): Promise<void> {
  const controlToken = process.env.PARANG_CONTROL_TOKEN;
  if (controlToken !== undefined) validateControlToken(controlToken);
  const certPath = process.env.PARANG_TLS_CERT_FILE;
  const keyPath = process.env.PARANG_TLS_KEY_FILE;
  if ((certPath !== undefined || keyPath !== undefined) && (!certPath || !keyPath))
    throw new ConfigError("PARANG_TLS_CERT_FILE and PARANG_TLS_KEY_FILE must be configured together");
  let tls: { cert: string; key: string } | undefined;
  if (certPath !== undefined && keyPath !== undefined) {
    try {
      tls = { cert: await Bun.file(certPath).text(), key: await Bun.file(keyPath).text() };
    } catch {
      throw new ConfigError("Unable to read daemon TLS certificate/key files");
    }
  }
  const config = await loadConfigFile(configPath);
  for (const warning of config.warnings ?? []) new StructuredLogger().warn(warning);
  const databasePath = requiredEnvironment("PARANG_DATABASE_PATH");
  const webhookSecret = process.env.PARANG_GITHUB_WEBHOOK_SECRET;
  const port = portFromEnvironment("PARANG_HTTP_PORT", 8787);
  const pollIntervalMs = boundedIntervalFromEnvironment("PARANG_POLL_INTERVAL_MS", 120_000, 30_000);
  const reconciliationIntervalMs = pollIntervalMs;
  const prometheus = new PrometheusMetrics();
  const metrics = new ControlPlaneMetrics(prometheus);
  const database = new ParangDatabase(databasePath);
  const shutdown = registerProcessShutdown();
  let databaseClosed = false;
  try {
    // Publication reconciliation here can fail a review too; the worker enqueues the rest.
    const repositories = new Repositories(database, {
      notifyReviewFailures: notificationTargetsConfigured(process.env),
    });
    reconcileRepositoryPolicies(config, repositories);
    const createdRuntime =
      runtime ??
      (await createProductionControlRuntime({
        config,
        configPath,
        repositories,
        metrics,
      }));
    if (shutdown.signal.aborted) return;
    const daemonRuntime = { ...createdRuntime, metrics, reconciliationIntervalMs };
    const repositoryLifecycle = createProductionRepositoryCliApiFromEnvironment(config, repositories);
    const convergeWebhooks = () =>
      provisionRepositoryWebhooks(repositories, repositoryLifecycle, daemonRuntime.rateLimitGate, shutdown.signal);
    await convergeWebhooks();
    if (shutdown.signal.aborted) return;
    // Everything started below is stopped in the finally, also when a later start step throws.
    let stopWebhookConvergence = async (): Promise<void> => {};
    let stopWorkers = async (): Promise<void> => {};
    let stopLifecycle = async (): Promise<void> => {};
    let server: ReturnType<typeof startWebhookServer> | undefined;
    try {
      stopWebhookConvergence = startRepositoryWebhookConvergence(convergeWebhooks, pollIntervalMs, (error) =>
        daemonRuntime.diagnose?.({ component: "reconciliation", error }),
      );
      const diagnose = (component: "outbox", error: unknown): void => daemonRuntime.diagnose?.({ component, error });
      const dispatcher = createOutboxDispatcher(repositories, config, (error) => diagnose("outbox", error));
      if (dispatcher !== undefined) stopWorkers = startOutboxWorker(dispatcher, diagnose);
      const reviewPolicyDigest = gjcReviewPolicyDigest();
      const ingress = createReviewIngress(repositories, daemonRuntime, reviewPolicyDigest);
      const reviewPaths = startDaemonReviewPaths(repositories, daemonRuntime, ingress, reviewPolicyDigest);
      stopLifecycle = reviewPaths.stop;
      const adapters = createChatAdapters(config, repositories, repositoryLifecycle, ingress);
      const dashboardUser = process.env.PARANG_DASHBOARD_USER;
      const dashboardPassword = process.env.PARANG_DASHBOARD_PASSWORD;
      const trustedTailnetDashboard = process.env.PARANG_DASHBOARD_TRUST_TAILNET === "true";
      const updateStateDir = updateDirectories().stateDir;
      const controls = createDashboardControls(
        repositories,
        repositoryLifecycle,
        ingress,
        updateStateDir,
        reviewPaths.stop.refresh,
      );
      const control =
        controlToken === undefined
          ? undefined
          : createControlHandler({
              token: controlToken,
              service: createControlService(controls, repositoryLifecycle, createControlReviewReader(database)),
              diagnose: (component, error) => daemonRuntime.diagnose?.({ component, error }),
            });
      const dashboard =
        trustedTailnetDashboard ||
        (dashboardUser !== undefined &&
          dashboardPassword !== undefined &&
          dashboardUser.length > 0 &&
          dashboardPassword.length > 0)
          ? createDashboardHandler({
              ...(trustedTailnetDashboard ? {} : { auth: { username: dashboardUser!, password: dashboardPassword! } }),
              repositoryHost: configuredGitHubHost(config) ?? "github.com",
              controls,
              // Read once, here: parangRevision may spawn git.
              version: { version: parangVersion(), revision: parangRevision() },
            })
          : undefined;
      server = startWebhookServer({
        port,
        ...(tls === undefined ? {} : { tls }),
        ...(process.env.PARANG_HTTP_HOST === undefined ? {} : { hostname: process.env.PARANG_HTTP_HOST }),
        ...(webhookSecret === undefined || webhookSecret.length === 0
          ? {}
          : {
              secret: webhookSecret,
              dispatch: reviewPaths.dispatchWebhook,
            }),
        ...(Object.keys(adapters).length === 0 ? {} : { adapters }),
        ...(dashboard === undefined ? {} : { dashboard }),
        ...(control === undefined ? {} : { control }),
        metrics: prometheus,
      });
      await shutdown.wait;
    } finally {
      const settlingWebhooks = stopWebhookConvergence();
      try {
        server?.stop(true);
        await stopLifecycle();
        await stopWorkers();
      } finally {
        // Keep the database open for a provider response even if another subsystem fails to stop.
        await settlingWebhooks;
      }
      databaseClosed = true;
      database.close();
    }
  } finally {
    shutdown.dispose();
    if (!databaseClosed) database.close();
  }
}

/**
 * Starts the control-plane lifecycle and returns its stop with the GitHub webhook dispatch
 * of the daemon's HTTP server. Both admit a PASSED exact head through one dispatcher, so a
 * pull request or check webhook queues its review without waiting for the next poll.
 */
export function startDaemonReviewPaths(
  repositories: Repositories,
  runtime: ControlPlaneRuntime,
  ingress: ReviewIngress,
  reviewPolicyDigest: string,
): {
  readonly stop: ReturnType<typeof startDaemonLifecycle>;
  readonly dispatchWebhook: (webhook: VerifiedGitHubWebhook) => Promise<void>;
} {
  const dispatchPassedReview = createProductionPassedReviewDispatcher(repositories, reviewPolicyDigest);
  const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview);
  return {
    stop,
    dispatchWebhook: async (webhook) => {
      // Both webhook routes run under the same delivery claim and pause fence.
      await dispatchDaemonWebhook(repositories, runtime, webhook, dispatchPassedReview, ingress.reviews);
    },
  };
}

interface ReviewIngress {
  readonly reviews: ReviewIngressDispatcher;
  readonly targets: GitHubRepositoryTargets;
}

export function createDashboardControls(
  repositories: Repositories,
  repositoryLifecycle: RepositoryCliApi,
  ingress: ReviewIngress,
  /** The state directory of `parang update`, whose unfinished update may hold the concurrency target at 0. */
  updateStateDir?: string,
  refreshRepositories?: () => Promise<void>,
): DashboardControl {
  // The saved dashboard target, or three when none has been saved.
  const status = (): DashboardStatus => {
    const hold = updateStateDir === undefined ? undefined : readUpdateHold(updateStateDir);
    return { ...repositories.dashboardStatus(), ...(hold === undefined ? {} : { updateHold: hold }) };
  };
  const setPriority = (jobId: string, priority: number): "updated" | "not_found" | "conflict" => {
    const result = repositories.setReviewPriority(jobId, priority);
    return result === "terminal" ? "conflict" : result;
  };
  // The durable cancellation revokes the claim; the review worker that holds it stops at its next heartbeat.
  const cancel = async (jobId: string, attempt: number): Promise<"cancelled" | "not_found" | "terminal"> =>
    repositories.cancelDashboardExecution(jobId, "cancelled_by_dashboard", attempt).outcome;
  return {
    status,
    setPriority,
    cancel,
    cancelQueued: async (jobId, queuedAt, afterAttempt) =>
      repositories.cancelDashboardQueuedJob(jobId, "cancelled_by_dashboard", queuedAt, afterAttempt).outcome,
    retry: async (jobId, unresolvedPostHead, unknownResult) =>
      repositoryLifecycle.retryReview?.(jobId, unresolvedPostHead, unknownResult) ?? "terminal",
    dismissMerged: (repositoryId, pullRequestNumber, headSha, submittedAt) =>
      repositories.dismissMergedCompletedReview(repositoryId, pullRequestNumber, headSha, submittedAt),
    dismissCompleted: (repositoryId, pullRequestNumber, headSha, submittedAt, dismissalEpoch) =>
      repositories.dismissCompletedCard(repositoryId, pullRequestNumber, headSha, submittedAt, dismissalEpoch),
    dismissStopped: (jobId, stopToken) => repositories.dismissStoppedCard(jobId, stopToken),
    ...createEnvironmentControls(repositories.computeEnvironments),
    listEnvironmentRequeueTargets: (environmentId) => repositories.listEnvironmentRequeueTargets(environmentId),
    getEnvironmentRequeue: (id) => repositories.getEnvironmentRequeue(id),
    listEnvironmentRequeues: (environmentId) => repositories.listEnvironmentRequeues(environmentId),
    beginEnvironmentRequeue: (id, environmentId, revision, targets) =>
      repositories.beginEnvironmentRequeue(id, environmentId, revision, targets),
    submitReview: async (pullRequestUrl: string) => {
      const result = await requestManualReview(repositories, repositoryLifecycle, ingress, pullRequestUrl, "dashboard");
      return {
        status: result.outcome,
        ...(result.jobId === undefined ? {} : { jobId: result.jobId }),
        ...(result.jobState === undefined ? {} : { jobState: result.jobState }),
        message: manualReviewOutcomeMessage(result),
        repositoryId: result.repositoryId,
        repositoryHost: result.repositoryHost,
        pullRequestNumber: result.pullRequestNumber,
      };
    },
    repositories: {
      ...(refreshRepositories === undefined ? {} : { refresh: refreshRepositories }),
      list: () => repositoryLifecycle.list(),
      setManaged: (id, managed, expectedRevision) => repositories.setRepositoryManaged(id, managed, expectedRevision),
      status: (id?: string) => ({ repositories: repositories.repositoryStatus(id) }),
      add: async (input: RepositoryConfig) => await repositoryLifecycle.add(parseRepository(input)),
      ...(repositoryLifecycle.update === undefined
        ? {}
        : { update: repositoryLifecycle.update.bind(repositoryLifecycle) }),
      remove: (id: string) => repositoryLifecycle.remove(id),
      ...(repositoryLifecycle.setUseWebhook === undefined
        ? {}
        : {
            setUseWebhook: async (repositoryId: string, useWebhook: boolean) =>
              repositoryLifecycle.setUseWebhook!(repositoryId, useWebhook),
          }),
    },
    sessions: {
      history: (request) => repositories.dashboardReviewExecutionHistory(request),
    },
  };
}

/**
 * A manual review request of any accessible pull request on the configured
 * host, as the dashboard's Queue review and chat make it: it needs no listing
 * and no automatic-review toggle, and an unknown repository gets an unlisted
 * row once.
 */
async function requestManualReview(
  repositories: Repositories,
  repositoryLifecycle: RepositoryCliApi,
  ingress: ReviewIngress,
  pullRequestUrl: string,
  actor: string,
  request?: { readonly source: ReviewRequestIntent["source"]; readonly dedupeKey: string },
): Promise<
  ReviewIngressResult & {
    readonly repositoryId: string;
    readonly repositoryHost: string;
    readonly pullRequestNumber: number;
  }
> {
  const target = parseGitHubPullRequestUrl(pullRequestUrl);
  try {
    await repositoryLifecycle.ensureManualRepository?.(target);
    const intent = {
      ...manualGitHubReviewIntent(pullRequestUrl, actor, durableGitHubTargets(repositories, true)),
      ...request,
    };
    const selected = repositories.getRepository(intent.repositoryId);
    if (selected?.githubHost === undefined || selected.githubHost !== target.host)
      throw new GitHubReviewTargetError("Review request does not identify a host-bound repository");
    const result = await ingress.reviews.dispatchDetailed(intent);
    return {
      ...result,
      repositoryId: intent.repositoryId,
      repositoryHost: selected.githubHost,
      pullRequestNumber: intent.pullRequestNumber,
    };
  } catch (error) {
    if (isGhPullRequestNotFound(error)) throw new GitHubPullRequestNotAccessibleError();
    throw error;
  }
}

export function createProductionPassedReviewDispatcher(
  repositories: Repositories,
  policyDigest: string,
): (observation: CiObservation, guard?: (apply: () => void) => void) => Promise<void> {
  return async (captured, guard) => {
    const apply = () => {
      const observation = withReviewAdmissionAuthority(repositories, captured);
      if (isPrOnlyCiObservation(observation)) {
        processCiObservation(repositories, observation);
        return;
      }
      if (observation.status !== "PASSED" || observation.running === true) {
        const repository = repositories.getEnabledRepository(observation.repositoryId);
        if (!repository) {
          persistCiObservationSnapshot(repositories, observation);
          return;
        }
        processCiObservation(repositories, observation);
        return;
      }
      const repository = repositories.getEnabledRepository(observation.repositoryId);
      if (!repository) {
        // A repository that is off or removed admits nothing; the CI evidence of
        // its already admitted heads is still recorded so those reviews can run.
        persistCiObservationSnapshot(repositories, observation);
        return;
      }
      if (observation.baseSha === undefined || observation.reviewConfigId !== repository.reviewConfigId) {
        if (observation.baseSha === undefined || observation.reviewConfigId === undefined)
          persistCiObservationSnapshot(repositories, observation);
        else processCiObservation(repositories, observation);
        return;
      }
      const presetId = repository.reviewConfigId;
      if (
        presetId === undefined ||
        observation.observedDescriptionDigest === undefined ||
        observation.projectionDigest === undefined
      )
        return;
      // Passed CI authorizes a review; it never requests one. Automatic
      // admission needs request evidence for this exact head: the request epoch
      // the caller captured, a durable open projection, or work that is already
      // admitted (manual included). CI alone only refreshes the snapshot.
      const requested =
        observation.requestEpoch !== undefined ||
        observation.reviewRequestAt !== undefined ||
        repositories
          .listOpenReviewRequests(repository.id)
          .some(
            (request) =>
              request.pullRequestNumber === observation.pullRequestNumber &&
              request.headSha.toLowerCase() === observation.headSha.toLowerCase(),
          ) ||
        repositories.getActiveReviewJobForHead(repository.id, observation.pullRequestNumber, observation.headSha) !==
          undefined;
      if (!requested) {
        persistCiObservationSnapshot(repositories, observation);
        return;
      }
      const recorded = repositories.recordCiObservationWithAuthority({
        repositoryId: observation.repositoryId,
        pullRequestNumber: observation.pullRequestNumber,
        headSha: observation.headSha,
        status: observation.status,
        ...(observation.ciSnapshotCursor === undefined ? {} : { ciSnapshotCursor: observation.ciSnapshotCursor }),
        ...(observation.requestAuthority === undefined ? {} : { requestAuthority: observation.requestAuthority }),
        running: false,
        ...ciProofMetadata(observation),
        ...(observation.sourceUrl === undefined ? {} : { sourceUrl: observation.sourceUrl }),
        identity: {
          baseSha: observation.baseSha,
          reviewConfigId: presetId,
          policyDigest,
          ...(observation.requestEpoch === undefined ? {} : { requestEpoch: observation.requestEpoch }),
          ...(observation.autoSelfReviewUserId === undefined
            ? {}
            : { autoSelfReviewUserId: observation.autoSelfReviewUserId }),
          ...(observation.autoSelfReviewHost === undefined
            ? {}
            : { autoSelfReviewHost: observation.autoSelfReviewHost }),
          ...(observation.ciFingerprint === undefined ? {} : { ciFingerprint: observation.ciFingerprint }),
          observedDescriptionDigest: observation.observedDescriptionDigest,
          projectionDigest: observation.projectionDigest,
        },
        force: true,
        ...(observation.ciFingerprint === undefined ? {} : { authorizationFingerprint: observation.ciFingerprint }),
        observationPolicy: observation,
        ...(observation.intentProjection === undefined
          ? {}
          : {
              descriptionSnapshot: {
                repositoryId: observation.repositoryId,
                pullRequestNumber: observation.pullRequestNumber,
                headSha: observation.headSha,
                baseSha: observation.baseSha,
                observedDescriptionDigest: observation.observedDescriptionDigest,
                projectionDigest: observation.projectionDigest,
                projection: observation.intentProjection,
              },
            }),
      });
      // The other ways a pass stores an observation commit the conflict its read found; so
      // does this one, or a queued review whose CI passed would never show it. As there, a
      // read whose CI state was dropped as stale does not keep its conflict.
      if (!recorded.stale && !recorded.paused) persistWaitingMergeability(repositories, observation);
    };
    if (guard) guard(apply);
    else apply();
  };
}

export function createReviewIngress(
  repositories: Repositories,
  runtime: ControlPlaneRuntime,
  policyDigest?: string,
): ReviewIngress {
  const targets = durableGitHubTargets(repositories);
  let lastManualRequestAt = 0;
  // The captured CI observation fingerprint follows its resolved request into admission.
  const resolvedCiFingerprints = new WeakMap<ExactHeadReviewRequest, string>();
  const resolver: ReviewIntentResolver = {
    async resolve(intent: ReviewRequestIntent, context): Promise<ExactHeadReviewRequest | "closed" | undefined> {
      // A new explicit request can reopen a cancelled epoch. Keep this out of
      // the ingress dedupe key so concurrent clicks still admit only one job.
      const manualRequestAt = intent.headSha === undefined ? Math.max(Date.now(), lastManualRequestAt + 1) : undefined;
      if (manualRequestAt !== undefined) lastManualRequestAt = manualRequestAt;
      // Only an operator's request (dashboard, CLI or chat), which names no
      // head, may target a repository that is not listed or has automatic
      // reviews off.
      const repository =
        intent.headSha === undefined
          ? repositories.getRepository(intent.repositoryId)
          : repositories.getEnabledRepository(intent.repositoryId);
      if (!repository || repository.reviewConfigId !== intent.presetId) return undefined;
      if (repository.managed === false) throw new RepositoryPausedError(repository.id);
      const assertManagement = () => {
        const current = repositories.getRepository(repository.id);
        if (!current || current.managed === false || current.managementRevision !== repository.managementRevision)
          throw new RepositoryPausedError(repository.id);
      };
      const requestAuthoritySnapshot =
        intent.headSha === undefined
          ? undefined
          : repositories.captureReviewRequestAuthority(repository.id, intent.pullRequestNumber);
      const assignmentMutationGeneration =
        intent.headSha === undefined
          ? undefined
          : repositories.captureAssignmentMutationGeneration(repository.id, intent.pullRequestNumber);
      const policyRepositoryConfig = policyRepository(repository);
      const resolvedPullRequest =
        intent.headSha === undefined
          ? await runtime.resolvePullRequest?.(policyRepositoryConfig, intent.pullRequestNumber)
          : undefined;
      assertManagement();
      if (resolvedPullRequest !== undefined && "closed" in resolvedPullRequest) return "closed";
      const explicit = resolvedPullRequest;
      const discovered =
        explicit === undefined
          ? (
              (await runtime.discoverOpenPullRequests?.(policyRepositoryConfig, undefined, context?.deferEffect)) ?? []
            ).find((candidate) => candidate.pullRequestNumber === intent.pullRequestNumber)
          : undefined;
      assertManagement();
      const headSha = explicit?.headSha ?? discovered?.headSha;
      if (headSha === undefined) return undefined;
      // Generic exact-head ingress is assignment-only. Self-review has a
      // separate principal and policy-bound admission path in discovery.
      if (intent.headSha !== undefined && (discovered?.requestAuthority !== "assignment" || !discovered.requestEpoch))
        return undefined;
      const observation = await runtime.refreshCi(
        policyRepository(repository),
        intent.pullRequestNumber,
        headSha,
        intent.headSha === undefined,
        {
          waitingMergeabilityLifetimeMs: waitingMergeabilityLifetimeMs(runtime.reconciliationIntervalMs),
          ...(context ? { readOnly: true, deferEffect: context.deferEffect } : {}),
        },
      );
      assertManagement();
      // Cached projection/job authority in CI observations is not evidence of
      // a current assignment. Re-read exact-head assignment after the CI read.
      const freshAuthority =
        intent.headSha === undefined || !observation
          ? undefined
          : observation.baseSha === undefined
            ? undefined
            : await runtime.automaticReviewEligibility?.(
                policyRepositoryConfig,
                intent.pullRequestNumber,
                headSha,
                observation.baseSha,
                context ? { deferCoverage: true, deferEffect: context.deferEffect } : undefined,
              );
      assertManagement();
      const observedDescriptionDigest =
        observation?.observedDescriptionDigest ??
        explicit?.observedDescriptionDigest ??
        discovered?.observedDescriptionDigest;
      const projectionDigest =
        observation?.projectionDigest ?? explicit?.projectionDigest ?? discovered?.projectionDigest;
      const intentProjection =
        observation?.intentProjection ?? explicit?.intentProjection ?? discovered?.intentProjection;
      // The pull request was closed or merged after its head was read.
      if (
        intent.headSha === undefined &&
        observation?.status === "CANCELLED" &&
        observation.headSha.toLowerCase() === headSha.toLowerCase()
      )
        return "closed";
      if (
        !observation ||
        observation.repositoryId !== repository.id ||
        observation.pullRequestNumber !== intent.pullRequestNumber ||
        observation.headSha.toLowerCase() !== headSha.toLowerCase() ||
        (intent.headSha !== undefined &&
          (!freshAuthority?.requested ||
            freshAuthority.requestAuthority !== "assignment" ||
            freshAuthority.requestEpoch !== discovered?.requestEpoch)) ||
        (intent.headSha !== undefined &&
          requiresPassedCi(repository) &&
          !observation.running &&
          observation.status !== "PASSED") ||
        observation.baseSha === undefined ||
        observation.reviewConfigId !== repository.reviewConfigId ||
        (explicit !== undefined && observation.baseSha.toLowerCase() !== explicit.baseSha.toLowerCase()) ||
        typeof observedDescriptionDigest !== "string" ||
        typeof projectionDigest !== "string" ||
        intentProjection === undefined
      )
        return undefined;
      const resolvedIdentity = explicit ?? discovered;
      if (
        resolvedIdentity !== undefined &&
        ((resolvedIdentity.baseSha !== undefined &&
          resolvedIdentity.baseSha.toLowerCase() !== observation.baseSha.toLowerCase()) ||
          (resolvedIdentity.observedDescriptionDigest !== undefined &&
            resolvedIdentity.observedDescriptionDigest !== observedDescriptionDigest) ||
          (resolvedIdentity.projectionDigest !== undefined && resolvedIdentity.projectionDigest !== projectionDigest))
      )
        return undefined;
      const baseSha = observation.baseSha;
      const prOnlyObservation = isPrOnlyCiObservation(observation);
      const retain = () =>
        repositories.withManagedRepository(repository.id, () => {
          assertManagement();
          const currentRepository = repositories.getRepository(repository.id);
          if (!currentRepository) return false;
          if (currentRepository.reviewConfigId !== repository.reviewConfigId) return false;
          if (prOnlyObservation && requiresPassedCi(currentRepository)) return false;
          const ciSnapshotId = prOnlyObservation ? undefined : persistCiObservationSnapshot(repositories, observation);
          // Manual admission is CI-exempt, but automatic admission requires current CI when CI is required.
          if (ciSnapshotId === undefined && intent.headSha !== undefined && requiresPassedCi(currentRepository))
            return false;
          repositories.insertOrGetReviewDescriptionSnapshot({
            repositoryId: observation.repositoryId,
            pullRequestNumber: observation.pullRequestNumber,
            headSha: observation.headSha,
            baseSha,
            observedDescriptionDigest,
            projectionDigest,
            projection: intentProjection,
          });
          return true;
        });
      if (context)
        context.deferEffect(() => {
          if (!retain()) throw new ReviewIngressQueueRefused();
        });
      else if (!retain()) return undefined;
      const requestEpoch =
        manualRequestAt === undefined ? discovered?.requestEpoch : new Date(manualRequestAt).toISOString();
      if (!requestEpoch) return undefined;
      const resolved: ExactHeadReviewRequest = {
        repositoryId: repository.id,
        ...(repository.managementRevision === undefined ? {} : { managementRevision: repository.managementRevision }),
        pullRequestNumber: observation.pullRequestNumber,
        actor: intent.actor,
        headSha: observation.headSha,
        baseSha: observation.baseSha,
        presetId: repository.reviewConfigId,
        pullRequestUrl: intent.pullRequestUrl,
        requestAuthority: intent.headSha === undefined ? "manual" : "assignment",
        ...(requestAuthoritySnapshot === undefined ? {} : { requestAuthoritySnapshot }),
        ...(assignmentMutationGeneration === undefined ? {} : { assignmentMutationGeneration }),
        requestEpoch,
        observedDescriptionDigest,
        projectionDigest,
        intentProjection,
      };
      if (observation.ciFingerprint !== undefined) resolvedCiFingerprints.set(resolved, observation.ciFingerprint);
      return resolved;
    },
  };
  return {
    targets,
    reviews: new ReviewIngressDispatcher({
      repositories,
      resolver,
      queue: (request) => {
        const current = repositories.getRepository(request.repositoryId);
        if (!current || current.managed === false || current.managementRevision !== request.managementRevision)
          throw new RepositoryPausedError(request.repositoryId);
        if (current.reviewConfigId !== undefined && current.reviewConfigId !== request.presetId)
          throw new ReviewIngressQueueRefused();
        if (request.requestAuthority === "assignment" && (!current.enabled || current.listed === false))
          throw new ReviewIngressQueueRefused();
        // An operator's manual request is answered by a review of this head
        // and base that is already queued or running; otherwise it starts a
        // new one (releasing an operator stop, as Retry does) unless a review
        // POST of this head is unresolved. A refused admission below rolls
        // the release back with the rest of the transaction.
        if (request.requestAuthority === "manual") {
          const disposition = repositories.manualReviewRequestDisposition(
            request.repositoryId,
            request.pullRequestNumber,
            request.headSha,
            request.baseSha,
          );
          if (disposition.outcome !== "admit") return disposition;
        }
        if (request.requestAuthority === "assignment") {
          if (
            !request.requestEpoch ||
            request.requestAuthoritySnapshot === undefined ||
            request.assignmentMutationGeneration === undefined ||
            repositories.captureAssignmentMutationGeneration(request.repositoryId, request.pullRequestNumber) !==
              request.assignmentMutationGeneration ||
            repositories.captureReviewRequestAuthority(request.repositoryId, request.pullRequestNumber) !==
              request.requestAuthoritySnapshot
          )
            throw new ReviewIngressQueueRefused();
          repositories.upsertReviewRequest({
            repositoryId: request.repositoryId,
            pullRequestNumber: request.pullRequestNumber,
            headSha: request.headSha,
            requestAuthority: "assignment",
            requestEpoch: request.requestEpoch,
            requestedAt: request.requestEpoch,
            source: "poll",
          });
        }
        const observedCiFingerprint = resolvedCiFingerprints.get(request);
        // Manual admission retains its captured CI evidence identity. Automatic
        // admission under CI Off never depends on CI and uses the PR-only identity.
        const ciFingerprint =
          request.requestAuthority === "manual"
            ? observedCiFingerprint
            : requiresPassedCi(current)
              ? undefined
              : optionalCiFingerprint(request.headSha, request.baseSha);
        const job = repositories.enqueueReviewForPassedHead(
          request.repositoryId,
          request.pullRequestNumber,
          request.headSha,
          {
            baseSha: request.baseSha,
            reviewConfigId: request.presetId,
            ...(policyDigest === undefined ? {} : { policyDigest }),
            ...(request.requestEpoch === undefined ? {} : { requestEpoch: request.requestEpoch }),
            ...(ciFingerprint === undefined ? {} : { ciFingerprint }),
            observedDescriptionDigest: request.observedDescriptionDigest!,
            projectionDigest: request.projectionDigest!,
          },
          undefined,
          true,
          0,
          request.requestAuthority ?? "assignment",
        );
        // A review already running on this exact head, base and policy answers
        // the request as it was claimed; a queued one carries the request.
        if (
          !job ||
          (job.state !== "QUEUED" && job.state !== "RUNNING") ||
          job.repositoryId !== request.repositoryId ||
          job.pullRequestNumber !== request.pullRequestNumber ||
          typeof job.headSha !== "string" ||
          job.headSha.toLowerCase() !== request.headSha.toLowerCase() ||
          typeof job.baseSha !== "string" ||
          job.baseSha.toLowerCase() !== request.baseSha.toLowerCase() ||
          job.reviewConfigId !== request.presetId ||
          (job.state === "QUEUED" &&
            ((request.requestAuthority === "manual" &&
              (job.requestAuthority !== "manual" || job.requestEpoch !== request.requestEpoch)) ||
              job.observedDescriptionDigest !== request.observedDescriptionDigest ||
              job.projectionDigest !== request.projectionDigest)) ||
          (policyDigest !== undefined && job.policyDigest !== policyDigest)
        )
          throw new ReviewIngressQueueRefused();
        return { outcome: "accepted", jobId: job.id };
      },
      ...(runtime.metrics === undefined ? {} : { metrics: runtime.metrics }),
    }),
  };
}

/** Chat review requests are manual requests, answered like the dashboard's; status and cancel act on review jobs. */
export function chatDispatchOptions(
  repositories: Repositories,
  repositoryLifecycle: RepositoryCliApi,
  ingress: ReviewIngress,
): ChatIngressDispatcherOptions {
  return {
    review: async (pullRequestUrl, event) =>
      await requestManualReview(repositories, repositoryLifecycle, ingress, pullRequestUrl, event.actor, {
        source: event.provider,
        dedupeKey: `${event.provider}:${event.eventId}`,
      }),
    commands: {
      async status(id) {
        const live = repositories
          .dashboardStatus()
          .jobs.filter(
            (job) => (job.state === "QUEUED" || job.state === "RUNNING") && (id === undefined || job.id === id),
          );
        if (live.length === 0)
          return id === undefined ? "No reviews are queued or running." : `Review job ${id} is not queued or running.`;
        const lines = live.map((job) => {
          const target = parseGitHubPullRequestUrl(job.pullRequestUrl);
          return `${job.id} ${target.owner}/${target.name}#${target.pullRequestNumber} ${job.headSha.slice(0, 7)} ${job.state}`;
        });
        // Whole lines only: the reply is bounded.
        const shown: string[] = [];
        for (const line of lines) {
          if ([...shown, line].join("\n").length > 900) break;
          shown.push(line);
        }
        return shown.length === lines.length
          ? shown.join("\n")
          : `${shown.join("\n")}\n... and ${lines.length - shown.length} more`;
      },
      async cancel(id) {
        const outcome = repositories.cancelDashboardJob(id, "cancelled_by_chat").outcome;
        // A live review refuses cancellation only once its review POST is fenced.
        return outcome === "terminal" &&
          repositories.dashboardStatus().jobs.some((job) => job.id === id && job.state === "RUNNING")
          ? "posting"
          : outcome;
      },
    },
  };
}

function createChatAdapters(
  config: ParangConfig,
  repositories: Repositories,
  repositoryLifecycle: RepositoryCliApi,
  ingress: ReviewIngress,
): Readonly<Record<string, (request: Request) => Promise<Response>>> {
  if (config.ingress === undefined) return {};
  const options = chatDispatchOptions(repositories, repositoryLifecycle, ingress);
  const dispatch = (event: Parameters<typeof dispatchVerifiedChatEvent>[0]): void => {
    void dispatchVerifiedChatEvent(event, options)
      .then((result) => {
        repositories.enqueueOutbox("chat.command.result", {
          provider: event.provider,
          eventId: event.eventId,
          channelId: event.channelId,
          replyTarget: event.replyTarget,
          outcome: "success",
          result: result.slice(0, 1_000),
        });
      })
      .catch((error: unknown) => {
        repositories.enqueueOutbox("chat.command.result", {
          provider: event.provider,
          eventId: event.eventId,
          channelId: event.channelId,
          replyTarget: event.replyTarget,
          outcome: "error",
          result: (error instanceof Error ? error.message : String(error)).slice(0, 1_000),
        });
      });
  };
  const adapters: Record<string, (request: Request) => Promise<Response>> = {};
  if (config.ingress.discord) {
    const publicKey = requiredEnvironment("PARANG_DISCORD_PUBLIC_KEY");
    adapters["/ingress/discord"] = async (request) => {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      const body = await request.text();
      if (verifyDiscordSignature(body, request.headers, publicKey) && jsonInteractionType(body) === 1) {
        return Response.json({ type: 1 });
      }
      const event = verifyDiscordEvent(body, request.headers, {
        publicKey,
        guildId: config.ingress!.discord!.guildId,
        channelId: config.ingress!.discord!.channelId,
        actorIds: [config.ingress!.discord!.actorId],
      });
      if (event === undefined) return new Response("Unauthorized", { status: 401 });
      dispatch(event);
      return Response.json({ type: 5 });
    };
  }
  if (config.ingress.slack) {
    const signingSecret = requiredEnvironment("PARANG_SLACK_SIGNING_SECRET");
    adapters["/ingress/slack"] = async (request) => {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      const body = await request.text();
      const slack = {
        signingSecret,
        workspaceId: config.ingress!.slack!.workspaceId,
        channelId: config.ingress!.slack!.channelId,
        actorIds: [config.ingress!.slack!.actorId],
      };
      const challenge = verifySlackUrlChallenge(body, request.headers, slack);
      if (challenge !== undefined)
        return new Response(challenge, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
      const event = verifySlackEvent(body, request.headers, slack);
      if (event === undefined) return new Response("Unauthorized", { status: 401 });
      dispatch(event);
      return new Response(null, { status: 200 });
    };
  }
  return adapters;
}

function jsonInteractionType(body: string): number | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value as { type?: unknown }).type === 1
      ? 1
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Recomputes each repository row's review identity at start. Rows keep their own
 * settings; nothing is read from or created by the config file.
 */
export function reconcileRepositoryPolicies(config: ParangConfig, repositories: Repositories): void {
  const githubHost = configuredGitHubHost(config) ?? "github.com";
  for (const repository of repositories.listRepositories()) {
    if (repository.githubHost !== undefined && repository.githubHost !== githubHost)
      throw new Error(
        `Repository ${repository.id} is durably bound to GitHub host ${repository.githubHost}; configured host is ${githubHost}`,
      );
  }
  for (const repository of repositories.listRepositories()) {
    repositories.reconcileRepositoryPolicyAtStartup(repository.id, githubHost);
  }
}

export function startRepositoryWebhookConvergence(
  sweep: () => Promise<void>,
  intervalMs: number,
  diagnose: (error: unknown) => void,
): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (pending !== undefined) return;
    pending = sweep()
      .catch(diagnose)
      .finally(() => {
        pending = undefined;
      });
  }, intervalMs);
  return async () => {
    clearInterval(timer);
    await pending;
  };
}

export async function provisionRepositoryWebhooks(
  repositories: Repositories,
  lifecycle: RepositoryCliApi,
  rateLimitGate?: RateLimitGate,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || rateLimitGate?.isBlocked()) return;
  for (const repository of repositories.listRepositories()) {
    if (signal?.aborted || rateLimitGate?.isBlocked()) break;
    try {
      const current = repositories.listRepositories().find((candidate) => candidate.id === repository.id);
      if (current === undefined || lifecycle.ensureWebhookEvents === undefined) continue;
      if (
        (current.enabled && current.useWebhook === true) ||
        current.webhookId !== undefined ||
        (current.webhookState !== "disabled" && current.webhookState !== "enabled")
      )
        await lifecycle.ensureWebhookEvents(policyRepository(current), "scheduled");
    } catch (error) {
      const classified = classifyGhError(error);
      if (classified) {
        rateLimitGate?.recordBlocked(classified.kind, rateLimitDeadline(classified));
        repositories.appendAudit(
          repository.id,
          repository.useWebhook === true ? "webhook.provision_rate_limited" : "webhook.migration_rate_limited",
          repository.externalId,
          { kind: classified.kind },
        );
        break;
      }
      repositories.appendAudit(
        repository.id,
        repository.useWebhook === true ? "webhook.provision_failed" : "webhook.migration_failed",
        repository.externalId,
        {}, // Provider diagnostics are recorded by the lifecycle, with secrets removed.
      );
    }
  }
}

/** Notification targets come from parang.env; an empty value counts as unset. */
function createOutboxDispatcher(
  repositories: Repositories,
  config: ParangConfig,
  diagnose: (error: Error) => void,
): OutboxDispatcher | undefined {
  const setting = (name: string): string | undefined => process.env[name] || undefined;
  const discordWebhookUrl = setting("PARANG_DISCORD_WEBHOOK_URL");
  const slackWebhookUrl = setting("PARANG_SLACK_WEBHOOK_URL");
  const telegramBotToken = setting("PARANG_TELEGRAM_BOT_TOKEN");
  const telegramChatId = setting("PARANG_TELEGRAM_CHAT_ID");
  const telegram = telegramBotToken !== undefined && telegramChatId !== undefined;
  const notifies = discordWebhookUrl !== undefined || slackWebhookUrl !== undefined || telegram;
  if (!notifies && config.ingress === undefined) return undefined;
  const slackReplyToken = config.ingress?.slack === undefined ? "" : requiredEnvironment("PARANG_SLACK_BOT_TOKEN");
  // Command replies are always provider-native callback deliveries, never notification webhooks.
  const transports: NotificationTransport[] = [
    new DiscordInteractionReplyTransport(),
    new SlackReplyTransport(slackReplyToken),
  ];
  if (discordWebhookUrl !== undefined) transports.push(new DiscordTransport(discordWebhookUrl));
  if (slackWebhookUrl !== undefined) transports.push(new SlackTransport(slackWebhookUrl));
  if (telegram) transports.push(new TelegramTransport(telegramBotToken, telegramChatId));
  return new OutboxDispatcher(repositories, transports, { diagnose });
}

function startOutboxWorker(
  dispatcher: OutboxDispatcher,
  diagnose: (component: "outbox", error: unknown) => void,
): () => Promise<void> {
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
  const schedule = (): void => {
    inFlight = dispatch();
  };
  schedule();
  const timer = setInterval(schedule, 1_000);
  return async () => {
    clearInterval(timer);
    await inFlight;
  };
}
