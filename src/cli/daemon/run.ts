import { ConfigError, loadConfigFile, parseRepository } from "../../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../../config/types.js";
import { createControlService } from "../../control/service.js";
import { GhApiError, isGhNotFound } from "../../github-user/gh-gateway-repository.js";
import { classifyGhError, type RateLimitGate, rateLimitDeadline } from "../../github-user/rate-limit.js";
import { createControlHandler, validateControlToken } from "../../http/control.js";
import { createDashboardHandler, type DashboardControl, type DashboardStatus } from "../../http/dashboard.js";
import { startWebhookServer } from "../../http/server.js";
import { verifyDiscordEvent, verifyDiscordSignature } from "../../ingress/discord.js";
import {
  dispatchVerifiedChatEvent,
  ReviewIngressDispatcher,
  ReviewIngressQueueRefused,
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
  OutboxDispatcher,
  SlackReplyTransport,
  SlackTransport,
  TelegramTransport,
} from "../../notifications/outbox.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../../observability/metrics.js";
import { gjcReviewPolicyDigest } from "../../runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../../runtime/production.js";
import { createControlReviewReader } from "../../storage/control-reviews.js";
import { ParangDatabase } from "../../storage/database.js";
import { Repositories } from "../../storage/repositories.js";
import { type CiObservation, processCiObservation } from "../../workers/ci-gate.js";
import { policyReviewConfigId } from "../policy-identity.js";
import {
  configuredGitHubHost,
  createProductionRepositoryCliApiFromEnvironment,
  policyRepository,
  type RepositoryCliApi,
} from "../repository-api.js";
import { type ControlPlaneRuntime, dispatchDaemonWebhook, startDaemonLifecycle } from "./lifecycle.js";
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
    const repositories = new Repositories(database);
    seedRepositoryPolicies(config, repositories);
    const createdRuntime =
      runtime ??
      (await createProductionControlRuntime({
        config,
        configPath,
        repositories,
        metrics,
      }));
    if (shutdown.signal.aborted) return;
    const repositoryDashboard = repositories as unknown as DashboardRepositoryApi;
    const durableConcurrency = repositoryDashboard.getDashboardConcurrency?.();
    const initialConcurrency = durableConcurrency ?? config.maxConcurrentReviews ?? 3;
    const runtimeWithConcurrency = createdRuntime as DaemonRuntimeWithConcurrency;
    const daemonRuntime = {
      ...createdRuntime,
      metrics,
      reconciliationIntervalMs,
      maxConcurrentReviews: initialConcurrency,
      ...(runtimeWithConcurrency.setConcurrencyTarget === undefined
        ? {}
        : { setConcurrencyTarget: runtimeWithConcurrency.setConcurrencyTarget }),
    };
    const repositoryLifecycle = createProductionRepositoryCliApiFromEnvironment(config, repositories);
    await provisionSeededRepositories(config, repositories, repositoryLifecycle, daemonRuntime.rateLimitGate);
    if (shutdown.signal.aborted) return;
    const webhookConvergenceTimer = setInterval(() => {
      void provisionSeededRepositories(config, repositories, repositoryLifecycle, daemonRuntime.rateLimitGate).catch(
        (error) => daemonRuntime.diagnose?.({ component: "reconciliation", error }),
      );
    }, pollIntervalMs);
    const diagnose = (component: "outbox", error: unknown): void => daemonRuntime.diagnose?.({ component, error });
    const dispatcher = createOutboxDispatcher(repositories, config);
    const stopWorkers = dispatcher === undefined ? async () => {} : startOutboxWorker(dispatcher, diagnose);
    const reviewPolicyDigest = gjcReviewPolicyDigest();
    const ingress = createReviewIngress(repositories, daemonRuntime, reviewPolicyDigest);
    const stopLifecycle = startDaemonLifecycle(
      repositories,
      daemonRuntime,
      createProductionPassedReviewDispatcher(repositories, reviewPolicyDigest),
    );
    const adapters = createChatAdapters(config, repositories, ingress, daemonRuntime);
    const dashboardUser = process.env.PARANG_DASHBOARD_USER;
    const dashboardPassword = process.env.PARANG_DASHBOARD_PASSWORD;
    const trustedTailnetDashboard = process.env.PARANG_DASHBOARD_TRUST_TAILNET === "true";
    const controls = createDashboardControls(
      repositories,
      daemonRuntime,
      initialConcurrency,
      repositoryLifecycle,
      ingress,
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
          })
        : undefined;
    let server: ReturnType<typeof startWebhookServer> | undefined;
    try {
      server = startWebhookServer({
        port,
        ...(tls === undefined ? {} : { tls }),
        ...(process.env.PARANG_HTTP_HOST === undefined ? {} : { hostname: process.env.PARANG_HTTP_HOST }),
        ...(webhookSecret === undefined || webhookSecret.length === 0
          ? {}
          : {
              secret: webhookSecret,
              dispatch: async (webhook: Parameters<typeof dispatchDaemonWebhook>[3]) => {
                await dispatchDaemonWebhook(repositories, config, daemonRuntime, webhook);
                await dispatchGitHubWebhookReview(ingress.reviews, webhook, ingress.targets);
              },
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

interface ReviewIngress {
  readonly reviews: ReviewIngressDispatcher;
  readonly targets: GitHubRepositoryTargets;
}

interface DaemonRuntimeWithConcurrency extends ControlPlaneRuntime {
  readonly getConcurrencyTarget?: () => number;
  readonly setConcurrencyTarget?: (target: number) => number;
}

interface DashboardRepositoryApi {
  readonly dashboardStatus?: () => DashboardStatus;
  readonly dashboardConcurrency?: (defaultConcurrency?: number) => {
    readonly limit: number;
    readonly active: number;
    readonly queued?: number;
  };
  readonly getDashboardConcurrency?: () => number | undefined;
  readonly setDashboardConcurrency?: (target: number) => {
    readonly limit: number;
    readonly active: number;
    readonly queued?: number;
  };
  readonly setReviewPriority?: (jobId: string, priority: number) => unknown;
  readonly setReviewJobPriority?: (jobId: string, priority: number) => unknown;
  readonly setRequirePassedCi?: (repositoryId: string, requirePassedCi: boolean) => "updated" | "not_found";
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
  defaultConcurrency: number,
  repositoryLifecycle: RepositoryCliApi,
  ingress: ReviewIngress,
): DashboardControl {
  const store = repositories as unknown as DashboardRepositoryApi;
  const worker = runtime as DaemonRuntimeWithConcurrency;
  const readConcurrency = (): { target: number; active: number; queued: number } => {
    const persisted = store.dashboardConcurrency?.();
    const target =
      store.getDashboardConcurrency?.() ??
      worker.getConcurrencyTarget?.() ??
      worker.maxConcurrentReviews ??
      persisted?.limit ??
      3;
    return { target, active: persisted?.active ?? 0, queued: persisted?.queued ?? 0 };
  };
  const status = (): DashboardStatus => {
    const projection = store.dashboardStatus?.() ?? {
      cards: [],
      jobs: [],
      waitingForCi: [],
      completedReviews: [],
      requested: [],
      queueDepth: 0,
      concurrency: { target: defaultConcurrency, active: 0 },
    };
    const target =
      store.getDashboardConcurrency?.() ??
      worker.getConcurrencyTarget?.() ??
      worker.maxConcurrentReviews ??
      projection.concurrency.target;
    return {
      ...projection,
      concurrency: { target, active: projection.concurrency.active },
    };
  };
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
  const cancel = async (jobId: string, attempt: number): Promise<"cancelled" | "not_found" | "terminal"> => {
    const result = repositories.cancelDashboardExecution(jobId, "cancelled_by_dashboard", attempt);
    if (result.outcome === "cancelled") {
      try {
        runtime.abortReviewJob?.(jobId, "cancelled_by_dashboard");
      } catch (error) {
        runtime.diagnose?.({ component: "review-worker", error });
      }
      if (result.sessionId !== undefined) {
        try {
          runtime.abortReviewSession?.(result.sessionId, "cancelled_by_dashboard");
        } catch (error) {
          runtime.diagnose?.({ component: "review-worker", error });
        }
      }
    }
    return result.outcome;
  };
  return {
    status,
    setPriority,
    cancel,
    cancelQueued: async (jobId, queuedAt, afterAttempt) =>
      repositories.cancelDashboardQueuedJob(jobId, "cancelled_by_dashboard", queuedAt, afterAttempt).outcome,
    retry: async (jobId) => repositoryLifecycle.retryReview?.(jobId) ?? "terminal",
    dismissMerged: (repositoryId, pullRequestNumber, headSha) =>
      store.dismissMergedCompletedReview(repositoryId, pullRequestNumber, headSha),
    dismissCompleted: (repositoryId, pullRequestNumber, headSha) =>
      store.dismissCompletedCard(repositoryId, pullRequestNumber, headSha),
    dismissStopped: (jobId, stopToken) => store.dismissStoppedCard(jobId, stopToken),
    concurrency: () => {
      const current = readConcurrency();
      return { target: current.target, active: current.active };
    },
    setConcurrency: (value: number) => {
      const persisted = store.setDashboardConcurrency?.(value);
      const target = persisted?.limit ?? value;
      worker.setConcurrencyTarget?.(target);
      return { target, active: persisted?.active ?? readConcurrency().active };
    },
    submitReview: async (pullRequestUrl: string) => {
      // A manual review needs no listing and no automatic-review toggle: any
      // accessible pull request on the configured host is reviewed, and an
      // unknown repository gets an unlisted row once.
      const target = parseGitHubPullRequestUrl(pullRequestUrl);
      try {
        await repositoryLifecycle.ensureManualRepository?.(target);
        const intent = manualGitHubReviewIntent(pullRequestUrl, "dashboard", durableGitHubTargets(repositories, true));
        const selected = repositories.getRepository(intent.repositoryId);
        if (selected?.githubHost === undefined || selected.githubHost !== target.host)
          throw new GitHubReviewTargetError("Review request does not identify a host-bound repository");
        const status = await ingress.reviews.dispatch(intent);
        return {
          status,
          repositoryId: intent.repositoryId,
          repositoryHost: selected.githubHost,
          pullRequestNumber: intent.pullRequestNumber,
        };
      } catch (error) {
        // `gh pr view` reports a missing pull request or repository as a GraphQL
        // resolution error rather than a 404.
        if (
          isGhNotFound(error) ||
          (error instanceof GhApiError && /Could not resolve to a (PullRequest|Repository)\b/.test(error.stderr))
        )
          throw new GitHubPullRequestNotAccessibleError();
        throw error;
      }
    },
    repositories: {
      list: () => repositoryLifecycle.list(),
      status: (id?: string) => ({ repositories: repositories.repositoryStatus(id) }),
      add: async (input: RepositoryConfig) => await repositoryLifecycle.add(parseRepository(input)),
      ...(repositoryLifecycle.update === undefined
        ? {}
        : { update: repositoryLifecycle.update.bind(repositoryLifecycle) }),
      remove: (id: string) => repositoryLifecycle.remove(id),
      setRequirePassedCi: async (repositoryId: string, requirePassedCi: boolean) => {
        if (repositoryLifecycle.update !== undefined) {
          if (!(await repositoryLifecycle.list()).some((repository) => repository.id === repositoryId))
            return "not_found";
          await repositoryLifecycle.update(repositoryId, { requirePassedCi });
          return "updated";
        }
        const result = store.setRequirePassedCi?.(repositoryId, requirePassedCi);
        return result ?? "not_found";
      },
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

export function cancelControllerReview(
  repositories: Repositories,
  runtime: ControlPlaneRuntime,
  sessionId: string,
): "cancelled" | "not_found" | "terminal" {
  return cancelSessionDurablyAndAbort(repositories, runtime, sessionId, "cancelled_by_chat");
}

function cancelSessionDurablyAndAbort(
  repositories: Repositories,
  runtime: ControlPlaneRuntime,
  sessionId: string,
  reason: string,
): "cancelled" | "not_found" | "terminal" {
  const review = repositories.reviewControllerStatus().find((candidate) => candidate.sessionId === sessionId);
  if (!review) return "not_found";
  const cancelled = repositories.cancelReviewSession(sessionId, reason);
  if (!cancelled) return "terminal";
  try {
    runtime.abortReviewSession?.(sessionId, reason);
  } catch (error) {
    runtime.diagnose?.({ component: "review-worker", error });
  }
  return "cancelled";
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
    async resolve(intent: ReviewRequestIntent): Promise<ExactHeadReviewRequest | undefined> {
      // A new explicit request can reopen a cancelled epoch. Keep this out of
      // the ingress dedupe key so concurrent clicks still admit only one job.
      const manualRequestAt = intent.headSha === undefined ? Math.max(Date.now(), lastManualRequestAt + 1) : undefined;
      if (manualRequestAt !== undefined) lastManualRequestAt = manualRequestAt;
      // Only an operator's manual request may target a repository that is not
      // listed or has automatic reviews off.
      const repository =
        intent.source === "manual"
          ? repositories.getRepository(intent.repositoryId)
          : repositories.getEnabledRepository(intent.repositoryId);
      if (!repository || repository.reviewConfigId !== intent.presetId) return undefined;
      const policyRepositoryConfig = policyRepository(repository);
      const explicit =
        intent.headSha === undefined
          ? await runtime.resolvePullRequest?.(policyRepositoryConfig, intent.pullRequestNumber)
          : undefined;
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
      if (
        !observation ||
        observation.repositoryId !== repository.id ||
        observation.pullRequestNumber !== intent.pullRequestNumber ||
        observation.headSha.toLowerCase() !== headSha.toLowerCase() ||
        (intent.source !== "manual" &&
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
      },
      ...(runtime.metrics === undefined ? {} : { metrics: runtime.metrics }),
    }),
  };
}

function createChatAdapters(
  config: ParangConfig,
  repositories: Repositories,
  ingress: ReviewIngress,
  runtime: ControlPlaneRuntime,
): Readonly<Record<string, (request: Request) => Promise<Response>>> {
  if (config.ingress === undefined) return {};
  const commands = {
    async status(id: string | undefined, _actor: string): Promise<string> {
      const state =
        id === undefined
          ? repositories.reviewControllerStatus()
          : repositories.reviewControllerStatus().filter((session) => session.sessionId === id);
      return JSON.stringify(state).slice(0, 1_000);
    },
    async cancel(id: string, _actor: string): Promise<"cancelled" | "not_found" | "terminal"> {
      return cancelControllerReview(repositories, runtime, id);
    },
  };
  const dispatch = (event: Parameters<typeof dispatchVerifiedChatEvent>[0]): void => {
    void dispatchVerifiedChatEvent(event, { reviews: ingress.reviews, repositories: ingress.targets, commands })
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

export function seedRepositoryPolicies(config: ParangConfig, repositories: Repositories): void {
  const githubHost = configuredGitHubHost(config) ?? "github.com";
  const policyDigest = gjcReviewPolicyDigest();
  for (const repository of repositories.listRepositories()) {
    if (repository.githubHost !== undefined && repository.githubHost !== githubHost)
      throw new Error(
        `Repository ${repository.id} is durably bound to GitHub host ${repository.githubHost}; configured host is ${githubHost}`,
      );
  }
  for (const repository of config.repositories) {
    const reviewConfigId = policyReviewConfigId(repository, config.providers);
    repositories.seedRepository({
      ...repository,
      reviewConfigId,
      policyDigest,
      githubHost,
    });
  }
  for (const repository of repositories.listRepositories()) {
    repositories.reconcileRepositoryPolicy(
      repository.id,
      policyReviewConfigId(repository, config.providers),
      repository.commentOnSelfReview,
      policyDigest,
      githubHost,
    );
  }
}

export async function provisionSeededRepositories(
  _config: ParangConfig,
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

function createOutboxDispatcher(repositories: Repositories, config: ParangConfig): OutboxDispatcher | undefined {
  const notifications = config.notifications;
  if (notifications === undefined && config.ingress === undefined) return undefined;
  const slackReplyToken = config.ingress?.slack === undefined ? "" : requiredEnvironment("PARANG_SLACK_BOT_TOKEN");
  const transports: NotificationTransport[] = [
    new DiscordInteractionReplyTransport(),
    new SlackReplyTransport(slackReplyToken),
  ];
  if (notifications === undefined) return new OutboxDispatcher(repositories, transports);
  // Command replies are always provider-native callback deliveries, never
  // notifications webhooks.
  transports.push(new DiscordInteractionReplyTransport(), new SlackReplyTransport(slackReplyToken));
  if (notifications.discordWebhookUrl !== undefined)
    transports.push(new DiscordTransport(notifications.discordWebhookUrl));
  if (notifications.slackWebhookUrl !== undefined) transports.push(new SlackTransport(notifications.slackWebhookUrl));
  if (notifications.telegramBotToken !== undefined && notifications.telegramChatId !== undefined) {
    transports.push(new TelegramTransport(notifications.telegramBotToken, notifications.telegramChatId));
  }
  return new OutboxDispatcher(repositories, transports);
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
