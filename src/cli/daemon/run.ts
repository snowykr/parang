import { ConfigError, configuredGitHubHost, loadConfigFile, parseRepository } from "../../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../../config/types.js";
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
  dispatchGitHubWebhookReview,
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
import { type CiObservation, processCiObservation } from "../../workers/ci-gate.js";
import { policyReviewConfigId } from "../policy-identity.js";
import {
  createProductionRepositoryCliApiFromEnvironment,
  policyRepository,
  type RepositoryCliApi,
} from "../repository-api.js";
import {
  type ControlPlaneRuntime,
  type DaemonLifecycleStop,
  dispatchDaemonWebhook,
  startDaemonLifecycle,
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
    await provisionRepositoryWebhooks(repositories, repositoryLifecycle, daemonRuntime.rateLimitGate);
    if (shutdown.signal.aborted) return;
    // Everything started below is stopped in the finally, also when a later start step throws.
    let webhookConvergenceTimer: ReturnType<typeof setInterval> | undefined;
    let stopWorkers = async (): Promise<void> => {};
    let stopLifecycle = async (): Promise<void> => {};
    let server: ReturnType<typeof startWebhookServer> | undefined;
    try {
      webhookConvergenceTimer = setInterval(() => {
        void provisionRepositoryWebhooks(repositories, repositoryLifecycle, daemonRuntime.rateLimitGate).catch(
          (error) => daemonRuntime.diagnose?.({ component: "reconciliation", error }),
        );
      }, pollIntervalMs);
      const diagnose = (component: "outbox", error: unknown): void => daemonRuntime.diagnose?.({ component, error });
      const dispatcher = createOutboxDispatcher(repositories, config, (error) => diagnose("outbox", error));
      if (dispatcher !== undefined) stopWorkers = startOutboxWorker(dispatcher, diagnose);
      const reviewPolicyDigest = gjcReviewPolicyDigest();
      const ingress = createReviewIngress(repositories, daemonRuntime, reviewPolicyDigest);
      const reviewPaths = startDaemonReviewPaths(repositories, daemonRuntime, ingress, reviewPolicyDigest);
      stopLifecycle = reviewPaths.stop;
      const adapters = createChatAdapters(config, repositories, repositoryLifecycle, ingress, daemonRuntime);
      const dashboardUser = process.env.PARANG_DASHBOARD_USER;
      const dashboardPassword = process.env.PARANG_DASHBOARD_PASSWORD;
      const trustedTailnetDashboard = process.env.PARANG_DASHBOARD_TRUST_TAILNET === "true";
      const controls = createDashboardControls(repositories, daemonRuntime, repositoryLifecycle, ingress);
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
      clearInterval(webhookConvergenceTimer);
      server?.stop(true);
      await stopLifecycle();
      await stopWorkers();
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
  readonly stop: DaemonLifecycleStop;
  readonly dispatchWebhook: (webhook: VerifiedGitHubWebhook) => Promise<void>;
} {
  const dispatchPassedReview = createProductionPassedReviewDispatcher(repositories, reviewPolicyDigest);
  const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview);
  return {
    stop,
    dispatchWebhook: async (webhook) => {
      await dispatchDaemonWebhook(repositories, runtime, webhook, dispatchPassedReview);
      await dispatchGitHubWebhookReview(ingress.reviews, webhook, ingress.targets);
    },
  };
}

interface ReviewIngress {
  readonly reviews: ReviewIngressDispatcher;
  readonly targets: GitHubRepositoryTargets;
}

interface DashboardRepositoryApi {
  readonly setReviewPriority?: (jobId: string, priority: number) => unknown;
  readonly setReviewJobPriority?: (jobId: string, priority: number) => unknown;
  readonly setUseWebhook?: (
    repositoryId: string,
    useWebhook: boolean,
  ) => "updated" | "not_found" | "pending" | Promise<"updated" | "not_found" | "pending">;
  readonly dismissMergedCompletedReview: (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ) => "dismissed" | "not_found" | "conflict";
  readonly dismissCompletedCard: (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ) => "dismissed" | "not_found" | "conflict";
  readonly dismissStoppedCard: (jobId: string, stopToken: string) => "dismissed" | "not_found" | "conflict";
}

export function createDashboardControls<Runtime extends ControlPlaneRuntime>(
  repositories: Repositories,
  runtime: Runtime,
  repositoryLifecycle: RepositoryCliApi,
  ingress: ReviewIngress,
): DashboardControl {
  const store = repositories as unknown as DashboardRepositoryApi;
  // The saved dashboard target, or three when none has been saved.
  const status = (): DashboardStatus => repositories.dashboardStatus();
  const setPriority = (jobId: string, priority: number): "updated" | "not_found" | "conflict" => {
    const result =
      store.setReviewJobPriority !== undefined
        ? store.setReviewJobPriority(jobId, priority)
        : store.setReviewPriority?.(jobId, priority);
    if (
      result === "updated" ||
      (result !== undefined && result !== null && result !== false && typeof result !== "string")
    )
      return "updated";
    if (result === "terminal") return "conflict";
    if (result === "not_found") return "not_found";
    const jobs = status().jobs;
    return jobs.some((job) => job.id === jobId) ? "conflict" : "not_found";
  };
  const cancel = async (jobId: string, attempt: number): Promise<"cancelled" | "not_found" | "terminal"> =>
    stopReview(
      runtime,
      jobId,
      "cancelled_by_dashboard",
      repositories.cancelDashboardExecution(jobId, "cancelled_by_dashboard", attempt),
    );
  return {
    status,
    setPriority,
    cancel,
    cancelQueued: async (jobId, queuedAt, afterAttempt) =>
      repositories.cancelDashboardQueuedJob(jobId, "cancelled_by_dashboard", queuedAt, afterAttempt).outcome,
    retry: async (jobId, unresolvedPostHead) =>
      repositoryLifecycle.retryReview?.(jobId, unresolvedPostHead) ?? "terminal",
    dismissMerged: (repositoryId, pullRequestNumber, headSha) =>
      store.dismissMergedCompletedReview(repositoryId, pullRequestNumber, headSha),
    dismissCompleted: (repositoryId, pullRequestNumber, headSha) =>
      store.dismissCompletedCard(repositoryId, pullRequestNumber, headSha),
    dismissStopped: (jobId, stopToken) => store.dismissStoppedCard(jobId, stopToken),
    concurrency: () => repositories.dashboardStatus().concurrency,
    setConcurrency: (value: number) => {
      repositories.setDashboardConcurrencyTarget(value);
      return repositories.dashboardStatus().concurrency;
    },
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
      list: () => repositoryLifecycle.list(),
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
      list: () => repositories.dashboardReviewExecutions(),
    },
  };
}

/** Stops the runtime work of a review that a dashboard Stop or a chat cancel has just cancelled durably. */
function stopReview(
  runtime: ControlPlaneRuntime,
  jobId: string,
  reason: "cancelled_by_dashboard" | "cancelled_by_chat",
  result: ReturnType<Repositories["cancelDashboardJob"]>,
): "cancelled" | "not_found" | "terminal" {
  if (result.outcome !== "cancelled") return result.outcome;
  try {
    runtime.abortReviewJob?.(jobId, reason);
  } catch (error) {
    runtime.diagnose?.({ component: "review-worker", error });
  }
  if (result.sessionId !== undefined) {
    try {
      runtime.abortReviewSession?.(result.sessionId, reason);
    } catch (error) {
      runtime.diagnose?.({ component: "review-worker", error });
    }
  }
  return "cancelled";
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
): (observation: CiObservation) => Promise<void> {
  return async (observation) => {
    const repository = repositories.getEnabledRepository(observation.repositoryId);
    if (!repository) {
      // A repository that is off or removed admits nothing; the CI evidence of
      // its already admitted heads is still recorded so those reviews can run.
      repositories.recordCiSnapshot(
        observation.repositoryId,
        observation.pullRequestNumber,
        observation.headSha,
        observation.status,
        observation.sourceUrl,
        observation.running === true,
        observation.ciFingerprint,
        observation,
      );
      return;
    }
    if (observation.baseSha === undefined || observation.reviewConfigId !== repository.reviewConfigId) {
      if (observation.baseSha === undefined || observation.reviewConfigId === undefined)
        repositories.recordCiSnapshot(
          observation.repositoryId,
          observation.pullRequestNumber,
          observation.headSha,
          observation.status,
          observation.sourceUrl,
          observation.running === true,
          observation.ciFingerprint,
          observation,
        );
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
      repositories.recordCiSnapshot(
        observation.repositoryId,
        observation.pullRequestNumber,
        observation.headSha,
        "PASSED",
        observation.sourceUrl,
        observation.running === true,
        observation.ciFingerprint,
        observation,
      );
      return;
    }
    repositories.recordCiObservationWithAuthority({
      repositoryId: observation.repositoryId,
      pullRequestNumber: observation.pullRequestNumber,
      headSha: observation.headSha,
      status: "PASSED",
      running: observation.running === true,
      ...(observation.sourceUrl === undefined ? {} : { sourceUrl: observation.sourceUrl }),
      identity: {
        baseSha: observation.baseSha,
        reviewConfigId: presetId,
        policyDigest,
        ...(observation.reviewRequestAt === undefined ? {} : { requestEpoch: observation.reviewRequestAt }),
        ...(observation.ciFingerprint === undefined ? {} : { ciFingerprint: observation.ciFingerprint }),
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projectionDigest,
      },
      force: true,
      ...(observation.ciFingerprint === undefined ? {} : { authorizationFingerprint: observation.ciFingerprint }),
      observationPolicy: observation,
    });
  };
}

export function createReviewIngress(
  repositories: Repositories,
  runtime: ControlPlaneRuntime,
  policyDigest?: string,
): ReviewIngress {
  const targets = durableGitHubTargets(repositories);
  let lastManualRequestAt = 0;
  const resolver: ReviewIntentResolver = {
    async resolve(intent: ReviewRequestIntent): Promise<ExactHeadReviewRequest | "closed" | undefined> {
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
      const policyRepositoryConfig = policyRepository(repository);
      const resolvedPullRequest =
        intent.headSha === undefined
          ? await runtime.resolvePullRequest?.(policyRepositoryConfig, intent.pullRequestNumber)
          : undefined;
      if (resolvedPullRequest !== undefined && "closed" in resolvedPullRequest) return "closed";
      const explicit = resolvedPullRequest;
      const discovered =
        explicit === undefined
          ? ((await runtime.discoverOpenPullRequests?.(policyRepositoryConfig)) ?? []).find(
              (candidate) => candidate.pullRequestNumber === intent.pullRequestNumber,
            )
          : undefined;
      const headSha = explicit?.headSha ?? discovered?.headSha;
      if (headSha === undefined) return undefined;
      const observation = await runtime.refreshCi(
        policyRepository(repository),
        intent.pullRequestNumber,
        headSha,
        intent.headSha === undefined,
      );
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
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: observation.repositoryId,
        pullRequestNumber: observation.pullRequestNumber,
        headSha: observation.headSha,
        baseSha: observation.baseSha,
        observedDescriptionDigest,
        projectionDigest,
        projection: intentProjection,
      });
      repositories.recordCiSnapshot(
        observation.repositoryId,
        observation.pullRequestNumber,
        observation.headSha,
        observation.status,
        observation.sourceUrl,
        observation.running,
        observation.ciFingerprint,
        observation,
      );
      return {
        repositoryId: repository.id,
        pullRequestNumber: observation.pullRequestNumber,
        actor: intent.actor,
        headSha: observation.headSha,
        baseSha: observation.baseSha,
        presetId: repository.reviewConfigId,
        pullRequestUrl: intent.pullRequestUrl,
        requestAuthority: intent.headSha === undefined ? "manual" : "assignment",
        ...(manualRequestAt === undefined ? {} : { requestEpoch: new Date(manualRequestAt).toISOString() }),
        observedDescriptionDigest,
        projectionDigest,
        intentProjection,
      };
    },
  };
  return {
    targets,
    reviews: new ReviewIngressDispatcher({
      repositories,
      resolver,
      queue: (request) => {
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
        const job = repositories.enqueueReviewForPassedHead(
          request.repositoryId,
          request.pullRequestNumber,
          request.headSha,
          {
            baseSha: request.baseSha,
            reviewConfigId: request.presetId,
            ...(policyDigest === undefined ? {} : { policyDigest }),
            ...(request.requestEpoch === undefined ? {} : { requestEpoch: request.requestEpoch }),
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
  runtime: ControlPlaneRuntime,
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
        const outcome = stopReview(
          runtime,
          id,
          "cancelled_by_chat",
          repositories.cancelDashboardJob(id, "cancelled_by_chat"),
        );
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
  runtime: ControlPlaneRuntime,
): Readonly<Record<string, (request: Request) => Promise<Response>>> {
  if (config.ingress === undefined) return {};
  const options = chatDispatchOptions(repositories, runtime, repositoryLifecycle, ingress);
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
  const policyDigest = gjcReviewPolicyDigest();
  for (const repository of repositories.listRepositories()) {
    if (repository.githubHost !== undefined && repository.githubHost !== githubHost)
      throw new Error(
        `Repository ${repository.id} is durably bound to GitHub host ${repository.githubHost}; configured host is ${githubHost}`,
      );
  }
  for (const repository of repositories.listRepositories()) {
    repositories.reconcileRepositoryPolicy(
      repository.id,
      policyReviewConfigId(repository, githubHost),
      repository.commentOnSelfReview,
      policyDigest,
      githubHost,
    );
  }
}

export async function provisionRepositoryWebhooks(
  repositories: Repositories,
  lifecycle: RepositoryCliApi,
  rateLimitGate?: RateLimitGate,
): Promise<void> {
  if (rateLimitGate?.isBlocked()) return;
  for (const repository of repositories.listRepositories()) {
    try {
      const current = repositories.listRepositories().find((candidate) => candidate.id === repository.id);
      if (current === undefined || lifecycle.ensureWebhookEvents === undefined) continue;
      if (
        (current.enabled && current.useWebhook === true) ||
        current.webhookId !== undefined ||
        (current.webhookState !== "disabled" && current.webhookState !== "enabled")
      )
        await lifecycle.ensureWebhookEvents(policyRepository(current));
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
        { error: error instanceof Error ? error.message : String(error) },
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
