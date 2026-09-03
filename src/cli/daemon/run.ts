import { controllerPolicyDigestV1 } from "../../../contracts/review-controller-v1/contract.js";
import { DEFAULT_GJC_PRESET } from "../../config/gjc-preset.js";
import { ConfigError, loadConfigFile, parseRepository } from "../../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../../config/types.js";
import { classifyGhError, isTransientGhError, type RateLimitGate } from "../../github-user/rate-limit.js";
import { createDashboardHandler, type DashboardControl, type DashboardStatus } from "../../http/dashboard.js";
import { startWebhookServer } from "../../http/server.js";
import { verifyDiscordEvent, verifyDiscordSignature } from "../../ingress/discord.js";
import { dispatchVerifiedChatEvent, ReviewIngressDispatcher } from "../../ingress/dispatch.js";
import {
  dispatchGitHubWebhookReview,
  durableGitHubTargets,
  type GitHubRepositoryTargets,
  manualGitHubReviewIntent,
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
import { createGjcHostModelTransport } from "../../runtime/gjc-host-model-transport.js";
import { createProductionRuntime } from "../../runtime/production.js";
import { ParangDatabase } from "../../storage/database.js";
import { Repositories } from "../../storage/repositories.js";
import type { RetryReviewOutcome } from "../../storage/repository-types.js";
import { isRetryableReviewFailure } from "../../storage/repository-types.js";
import type { CiObservation } from "../../workers/ci-gate.js";
import { cleanupStaleArtifacts } from "../../workers/cleanup.js";
import { policyReviewConfigId } from "../policy-identity.js";
import {
  configuredGitHubHost,
  createProductionRepositoryCliApiFromEnvironment,
  policyRepository,
  type RepositoryCliApi,
} from "../repository-api.js";
import {
  type DaemonRuntime,
  dispatchDaemonWebhook,
  type RetryReviewRequestResult,
  startDaemonLifecycle,
} from "./lifecycle.js";
export async function runDaemon(configPath: string, runtime?: DaemonRuntime): Promise<void> {
  const config = await loadConfigFile(configPath);
  const databasePath = requiredEnvironment("PARANG_DATABASE_PATH");
  const webhookSecret = process.env.PARANG_GITHUB_WEBHOOK_SECRET;
  const port = portFromEnvironment("PARANG_HTTP_PORT", 8787);
  const agentDir = requiredEnvironment("PARANG_GJC_AGENT_DIR");
  const pollIntervalMs = boundedIntervalFromEnvironment("PARANG_POLL_INTERVAL_MS", 120_000, 30_000);
  const reconciliationIntervalMs = pollIntervalMs;
  const prometheus = new PrometheusMetrics();
  const metrics = new ControlPlaneMetrics(prometheus);
  metrics.preset(config.gjc!.preset);
  const modelTransport =
    runtime === undefined ? await createGjcHostModelTransport(config.gjc!.preset, agentDir) : undefined;
  const database = new ParangDatabase(databasePath);
  let databaseClosed = false;
  try {
    const repositories = new Repositories(database);
    seedRepositoryPolicies(config, repositories);
    const createdRuntime =
      runtime ??
      (await createProductionRuntime({
        config,
        repositories,
        metrics,
        ...(modelTransport === undefined ? {} : { modelTransport }),
      }));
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
    const webhookConvergenceTimer = setInterval(() => {
      void provisionSeededRepositories(config, repositories, repositoryLifecycle, daemonRuntime.rateLimitGate).catch(
        (error) => daemonRuntime.diagnose?.({ component: "reconciliation", error }),
      );
    }, pollIntervalMs);
    const diagnose = (component: "outbox" | "cleanup", error: unknown): void =>
      daemonRuntime.diagnose?.({ component, error });
    const dispatcher = createOutboxDispatcher(repositories, config);
    const stopWorkers = dispatcher === undefined ? async () => {} : startOutboxWorker(dispatcher, diagnose);
    const reviewPolicyDigest = controllerPolicyDigestV1(config.gjc?.preset ?? DEFAULT_GJC_PRESET);
    const ingress = createReviewIngress(repositories, daemonRuntime, reviewPolicyDigest);
    const stopLifecycle = startDaemonLifecycle(
      repositories,
      daemonRuntime,
      createProductionPassedReviewDispatcher(repositories, reviewPolicyDigest),
    );
    // Lifecycle startup performs lease reconciliation, process reaping, and
    // controller-workspace recovery before the periodic janitor is started.
    const stopCleanup = startCleanupWorker(
      {
        workspaceRoot: requiredEnvironment("PARANG_WORKSPACE_ROOT"),
        maxAgeMs: nonNegativeIntegerFromEnvironment("PARANG_CLEANUP_MAX_AGE_MS", 604_800_000),
        isReclaimable: (name) => daemonRuntime.isWorktreeReclaimable?.(name) ?? false,
        diagnose: (message) => daemonRuntime.diagnose?.({ component: "cleanup", error: new Error(message) }),
      },
      diagnose,
      stopLifecycle.startupReady,
    );
    const adapters = createChatAdapters(config, repositories, ingress, daemonRuntime);
    const dashboardUser = process.env.PARANG_DASHBOARD_USER;
    const dashboardPassword = process.env.PARANG_DASHBOARD_PASSWORD;
    const trustedTailnetDashboard = process.env.PARANG_DASHBOARD_TRUST_TAILNET === "true";
    const dashboard =
      trustedTailnetDashboard ||
      (dashboardUser !== undefined &&
        dashboardPassword !== undefined &&
        dashboardUser.length > 0 &&
        dashboardPassword.length > 0)
        ? createDashboardHandler({
            ...(trustedTailnetDashboard ? {} : { auth: { username: dashboardUser!, password: dashboardPassword! } }),
            controls: createDashboardControls(
              repositories,
              daemonRuntime,
              initialConcurrency,
              repositoryLifecycle,
              ingress,
            ),
          })
        : undefined;
    let server: ReturnType<typeof startWebhookServer> | undefined;
    try {
      server = startWebhookServer({
        port,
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
        metrics: prometheus,
      });
      await waitForShutdown();
    } finally {
      clearInterval(webhookConvergenceTimer);
      server?.stop(true);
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

interface ReviewIngress {
  readonly reviews: ReviewIngressDispatcher;
  readonly targets: GitHubRepositoryTargets;
}

interface DaemonRuntimeWithConcurrency extends DaemonRuntime {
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
  readonly cancelDashboardJob?: (jobId: string, reason: string) => unknown;
  readonly cancelDashboardReview?: (jobId: string, reason: string) => unknown;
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
  readonly getRetryableFailedJob?: (
    jobId: string,
  ) => import("../../storage/repository-types.js").RetryableFailedJob | undefined;
  readonly retryFailedReviewJob?: (
    jobId: string,
    ciSnapshotId: string,
    priority: number,
    baseSha?: string,
  ) => RetryReviewOutcome;
}

function retryValidationOutcome(error: unknown): RetryReviewOutcome | undefined {
  if (isTransientGhError(error) || classifyGhError(error)) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (/(?:ci\b|check\b|running|passed)/i.test(message)) return "ci_blocked";
  if (
    error instanceof TypeError ||
    /(?:review request|exact[- ]head|head (?:changed|moved|does not)|draft|closed|merged|policy|config|repository|evidence unavailable|unsupported production provider|pull request|invalid|missing|unavailable)/i.test(
      message,
    )
  )
    return "blocked_stale";
  return undefined;
}

export function createDashboardControls(
  repositories: Repositories,
  runtime: DaemonRuntime,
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
  const cancel = async (jobId: string): Promise<"cancelled" | "not_found" | "terminal"> => {
    const result =
      store.cancelDashboardJob !== undefined
        ? store.cancelDashboardJob(jobId, "cancelled_by_dashboard")
        : store.cancelDashboardReview?.(jobId, "cancelled_by_dashboard");
    if (result === undefined) return "not_found";
    let outcome: "cancelled" | "not_found" | "terminal";
    let cancelledJobId: string | undefined;
    let cancelledSessionId: string | undefined;
    if (typeof result === "string") outcome = result as typeof outcome;
    else if (typeof result === "boolean") outcome = result ? "cancelled" : "terminal";
    else if (typeof result === "object" && result !== null && "outcome" in result) {
      outcome = (result as { outcome: typeof outcome }).outcome;
      cancelledJobId = (result as { jobId?: unknown }).jobId as string | undefined;
      cancelledSessionId = (result as { sessionId?: unknown }).sessionId as string | undefined;
    } else outcome = "terminal";
    if (outcome === "cancelled") {
      const abortJob = cancelledJobId ?? jobId;
      try {
        runtime.abortReviewJob?.(abortJob, "cancelled_by_dashboard");
      } catch (error) {
        runtime.diagnose?.({ component: "review-worker", error });
      }
      if (cancelledSessionId !== undefined) {
        try {
          runtime.abortReviewSession?.(cancelledSessionId, "cancelled_by_dashboard");
        } catch (error) {
          runtime.diagnose?.({ component: "review-worker", error });
        }
      }
    }
    return outcome;
  };
  const retry = async (jobId: string): Promise<RetryReviewOutcome> => {
    const job = store.getRetryableFailedJob?.(jobId);
    if (!job) return "not_found";
    if (job.publicationFenced) return "blocked_publication_committed";
    if (job.error === "cancelled_by_dashboard" || job.error === "cancelled_by_chat") return "blocked_cancelled";
    if (
      [
        "request_not_active",
        "review_request_removed",
        "head_changed",
        "base_changed",
        "review_config_changed",
        "controller_policy_changed",
        "ci_running",
        "ci_not_authorized",
        "snapshot_capacity_exceeded",
        "publication_ambiguous",
        "publication_duplicate_active",
        "self_review_unpublishable",
        "claim_cancelled",
        "operator_stopped",
      ].includes(job.completionCode ?? "")
    ) {
      return job.completionCode === "ci_running" ? "ci_blocked" : "blocked_stale";
    }
    if (/(?:ci\b|check\b)/i.test(job.error ?? "")) return "ci_blocked";
    if (!isRetryableReviewFailure(job.error, job.completionCode)) return "blocked_stale";
    const repository = repositories.getEnabledRepository(job.repositoryId);
    if (!repository || repository.reviewConfigId !== job.reviewConfigId) return "blocked_stale";
    const validateRetry = runtime.retryReviewJobRequest;
    const enqueueRetry = store.retryFailedReviewJob;
    if (validateRetry === undefined || enqueueRetry === undefined) return "blocked_stale";
    let live: RetryReviewRequestResult;
    try {
      live = await validateRetry(job, policyRepository(repository));
    } catch (error) {
      const blocked = retryValidationOutcome(error);
      if (blocked !== undefined) return blocked;
      throw error;
    }
    if (typeof live === "string") return live;
    return enqueueRetry(jobId, live.snapshotId, job.priority, live.baseSha) ?? "terminal";
  };
  return {
    status,
    setPriority,
    cancel,
    retry,
    dismissMerged: (repositoryId, pullRequestNumber, headSha) =>
      store.dismissMergedCompletedReview(repositoryId, pullRequestNumber, headSha),
    dismissCompleted: (repositoryId, pullRequestNumber, headSha) =>
      store.dismissCompletedCard(repositoryId, pullRequestNumber, headSha),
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
      const intent = manualGitHubReviewIntent(pullRequestUrl, "dashboard", ingress.targets);
      return ingress.reviews.dispatch(intent);
    },
    repositories: {
      list: () => repositoryLifecycle.list(),
      status: (id?: string) => ({ repositories: repositories.repositoryStatus(id) }),
      add: async (input: RepositoryConfig) => {
        const parsed = parseRepository(input);
        await repositoryLifecycle.add(parsed);
      },
      remove: (id: string) => repositoryLifecycle.remove(id),
      setRequirePassedCi: (repositoryId: string, requirePassedCi: boolean) => {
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
      list: () => repositories.reviewControllerStatus(),
      cancel: (sessionId: string) =>
        cancelSessionDurablyAndAbort(repositories, runtime, sessionId, "cancelled_by_dashboard"),
    },
  };
}

export function cancelControllerReview(
  repositories: Repositories,
  runtime: DaemonRuntime,
  sessionId: string,
): "cancelled" | "not_found" | "terminal" {
  return cancelSessionDurablyAndAbort(repositories, runtime, sessionId, "cancelled_by_chat");
}

function cancelSessionDurablyAndAbort(
  repositories: Repositories,
  runtime: DaemonRuntime,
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
    if (!repository || observation.baseSha === undefined || observation.reviewConfigId !== repository.reviewConfigId)
      return;
    const presetId = repository.reviewConfigId;
    if (
      presetId === undefined ||
      observation.observedDescriptionDigest === undefined ||
      observation.projectionDigest === undefined
    )
      return;
    repositories.recordCiAndEnqueue(
      observation.repositoryId,
      observation.pullRequestNumber,
      observation.headSha,
      "PASSED",
      observation.sourceUrl,
      {
        baseSha: observation.baseSha,
        reviewConfigId: presetId,
        policyDigest,
        ...(observation.reviewRequestAt === undefined ? {} : { requestEpoch: observation.reviewRequestAt }),
        ...(observation.ciFingerprint === undefined ? {} : { ciFingerprint: observation.ciFingerprint }),
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projectionDigest,
      },
      false,
      true,
      0,
      observation.ciFingerprint,
    );
  };
}

export function createReviewIngress(
  repositories: Repositories,
  runtime: DaemonRuntime,
  policyDigest?: string,
): ReviewIngress {
  const targets = durableGitHubTargets(repositories);
  const resolver: ReviewIntentResolver = {
    async resolve(intent: ReviewRequestIntent): Promise<ExactHeadReviewRequest | undefined> {
      const repository = repositories.getEnabledRepository(intent.repositoryId);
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
      if (
        explicit !== undefined &&
        (explicit.observedDescriptionDigest !== observedDescriptionDigest ||
          explicit.projectionDigest !== projectionDigest)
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
        repositories.enqueueReviewForPassedHead(
          request.repositoryId,
          request.pullRequestNumber,
          request.headSha,
          {
            baseSha: request.baseSha,
            reviewConfigId: request.presetId,
            ...(policyDigest === undefined ? {} : { policyDigest }),
            observedDescriptionDigest: request.observedDescriptionDigest!,
            projectionDigest: request.projectionDigest!,
          },
          undefined,
          true,
          0,
          request.requestAuthority ?? "assignment",
        );
      },
      ...(runtime.metrics === undefined ? {} : { metrics: runtime.metrics }),
    }),
  };
}

function createChatAdapters(
  config: ParangConfig,
  repositories: Repositories,
  ingress: ReviewIngress,
  runtime: DaemonRuntime,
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
  const githubHost = configuredGitHubHost(config);
  for (const repository of config.repositories) {
    const reviewConfigId = policyReviewConfigId(repository, config.providers, config.gjc?.preset);
    repositories.seedRepository({
      ...repository,
      reviewConfigId,
      ...(githubHost === undefined ? {} : { githubHost }),
    });
    repositories.setCiSource(repository.id, repository.ciSource ?? "rest_check_runs");
    repositories.reconcileRepositoryPolicy(repository.id, reviewConfigId, repository.commentOnSelfReview);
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
      if (repository.useWebhook === true && repository.enabled) {
        if (repository.webhookState === "enabled" && lifecycle.ensureWebhookEvents)
          await lifecycle.ensureWebhookEvents(policyRepository(repository));
        else if (lifecycle.setUseWebhook) await lifecycle.setUseWebhook(repository.id, true);
      } else if (repository.webhookId !== undefined && lifecycle.setUseWebhook) {
        // Legacy records are deliberately OFF after migration. Cleanup is
        // best-effort and never blocks polling/startup.
        await lifecycle.setUseWebhook(repository.id, false);
      }
    } catch (error) {
      const classified = classifyGhError(error);
      if (classified) {
        rateLimitGate?.recordBlocked(classified.kind, classified.retryAtMs);
        repositories.failWebhookLifecycle(repository.id, classified.message, repository.useWebhook === true);
        repositories.appendAudit(
          repository.id,
          repository.useWebhook === true ? "webhook.provision_rate_limited" : "webhook.migration_rate_limited",
          repository.externalId,
          { kind: classified.kind },
        );
        break;
      }
      repositories.failWebhookLifecycle(
        repository.id,
        error instanceof Error ? error.message : String(error),
        repository.useWebhook === true,
      );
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

function startCleanupWorker(
  options: Parameters<typeof cleanupStaleArtifacts>[0],
  diagnose: (component: "cleanup", error: unknown) => void,
  ready?: Promise<void>,
): () => Promise<void> {
  let running = false;
  let inFlight: Promise<void> | undefined;
  const cleanup = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await ready;
      await cleanupStaleArtifacts(options);
    } catch (error) {
      diagnose("cleanup", error);
    } finally {
      running = false;
    }
  };
  const schedule = (): void => {
    inFlight = cleanup();
  };
  schedule();
  const timer = setInterval(schedule, 60 * 60 * 1_000);
  return async () => {
    clearInterval(timer);
    await inFlight;
  };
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

function boundedIntervalFromEnvironment(name: string, defaultValue: number, minimum: number): number {
  const value = nonNegativeIntegerFromEnvironment(name, defaultValue);
  if (value < minimum) throw new ConfigError(`${name} must be at least ${minimum} milliseconds`);
  return value;
}

function portFromEnvironment(name: string, defaultValue: number): number {
  const value = process.env[name];
  if (value === undefined) return defaultValue;
  if (!/^[1-9][0-9]*$/.test(value)) throw new ConfigError(`${name} must be an integer between 1 and 65535`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port > 65_535)
    throw new ConfigError(`${name} must be an integer between 1 and 65535`);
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
