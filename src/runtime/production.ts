import { existsSync } from "node:fs";

import { resolve } from "node:path";
import type { ControlPlaneRuntime } from "../cli/daemon/lifecycle.js";
import type { ReviewWorkerRuntime } from "../cli/daemon/review-worker.js";
import { resolveGjcPreset } from "../config/gjc-preset.js";
import { loadConfigFile } from "../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../config/types.js";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import {
  createGhGateway,
  type GhGateway,
  type OpenPullRequest,
  type PullRequestCheck,
  type PullRequestReview,
  type PullRequestReviewRequest,
} from "../github-user/gh-gateway.js";
import type { CoherentPullRequestObservation } from "../github-user/gh-gateway-pr.js";
import { CoherentPullRequestObservationError, createDescriptionObservationV1 } from "../github-user/pr-intent.js";
import { classifyGhError, isTransientGhError, RateLimitGate } from "../github-user/rate-limit.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { StructuredLogger } from "../observability/logger.js";
import type { ControlPlaneMetrics } from "../observability/metrics.js";
import type { CompletedReviewObservation, CompletedReviewState, Repositories } from "../storage/repositories.js";
import { makeDescriptionSnapshotKey, type ReviewCompletion } from "../storage/repository-types.js";
import type { CiObservation } from "../workers/ci-gate.js";
import {
  controllerWorktreeMarker,
  controllerWorktreeName,
  createControllerWorktree,
  hasExpectedControllerWorktreeMarker,
  reclaimAuthorizedControllerWorktree,
} from "./gjc-controller-worktree.js";
import { gjcReviewPolicyDigest, isCommentReviewCompletion, runGjcReviewSession } from "./gjc-review-session.js";
import { CommandNotStartedError } from "./native-child-process.js";
import {
  bunCommandRunner,
  ciAuthorizationFingerprint,
  ciProofPassed,
  ciStatus,
  githubHost,
  isNeedsHuman,
  isReviewGeneratedCheck,
  isSupervisedCommandRunner,
  required,
  storedReviewConfigId,
} from "./production-command.js";

export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";

/** Each active session makes one PR-state and one formal-review observation per interval. */
export const REMOTE_REVIEW_OBSERVATION_INTERVAL_MS = 60_000;

function executionCompletion(
  job: {
    readonly evidenceEpoch?: string;
    readonly requestEpoch?: string;
    readonly ciFingerprint?: string;
    readonly policyDigest?: string;
  },
  kind: ReviewCompletion["kind"],
  code: string,
  detail: JsonValue,
  retry: ReviewCompletion["retry"],
  phase: ReviewCompletion["phase"],
  retryNotBefore?: string,
): ReviewCompletion {
  const diagnostic =
    detail !== null && typeof detail === "object" && !Array.isArray(detail)
      ? {
          ...(detail as Record<string, JsonValue>),
          phase,
          code,
          ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
          ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
          ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
          ...(job.policyDigest === undefined ? {} : { policyDigest: job.policyDigest }),
        }
      : { phase, code, detail };
  return {
    kind,
    code,
    detail: diagnostic,
    retry,
    phase,
    ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
    ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
    ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
    ...(job.policyDigest === undefined ? {} : { policyDigest: job.policyDigest }),
    ...(retryNotBefore === undefined ? {} : { retryNotBefore }),
  };
}

export interface ProductionRuntimeOptions {
  readonly config: ParangConfig;
  /** Path to the validated daemon config; loaded at the start of each review execution. */
  readonly configPath?: string;
  readonly repositories: Repositories;
  readonly runner?: CommandRunner;
  /** Canonical singleton-locked database; worker commands use the supervised runner. */
  readonly executionDatabasePath?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly metrics?: ControlPlaneMetrics;
  /** Hermetic integration seams; production uses the concrete defaults. */
  readonly seams?: Readonly<{
    readonly gateway?: GhGateway;
    /** Runs one non-isolated GJC turn in the prepared review worktree. */
    readonly runReviewSession?: typeof runGjcReviewSession;
    readonly createWorktree?: typeof createControllerWorktree;
    readonly reviewSessionTimeoutMs?: number;
    readonly remoteObservationIntervalMs?: number;
  }>;
}

export type ReviewRequestAuthorityDecision =
  | Readonly<{
      kind: "requested";
      requestEpoch: string;
      reason:
        | "no_current_head_review"
        | "assigned_without_request_event"
        | "current_head_review_dismissed"
        | "requested_after_current_head_review";
    }>
  | Readonly<{
      kind: "not_requested";
      reason: "viewer_not_assigned" | "current_head_review_effective" | "invalid_timestamp";
    }>;

/** Resolves authenticated review authority for one exact PR head. */
export function resolveReviewRequestAuthority(
  input: Readonly<{
    repositoryIdentity: string;
    viewerLogin: string;
    pullRequestNumber: number;
    headSha: string;
    requestedPullRequests: readonly OpenPullRequest[];
    requests: readonly PullRequestReviewRequest[];
    reviews: readonly PullRequestReview[];
  }>,
): ReviewRequestAuthorityDecision {
  const viewer = input.viewerLogin.toLowerCase();
  const effectiveReviews = input.reviews.filter(
    (review) => review.state !== "COMMENTED" || isCommentReviewCompletion(review),
  );
  const assigned = input.requestedPullRequests.find(
    (pullRequest) =>
      pullRequest.number === input.pullRequestNumber &&
      pullRequest.headSha.toLowerCase() === input.headSha.toLowerCase() &&
      pullRequest.requestedReviewers?.some((login) => login.toLowerCase() === viewer) === true,
  );
  if (assigned === undefined) return { kind: "not_requested", reason: "viewer_not_assigned" };
  const viewerRequests = input.requests.filter((request) => request.login.toLowerCase() === viewer);
  if (viewerRequests.length === 0) {
    const currentHeadReviewExists = effectiveReviews.some(
      (review) =>
        review.login.toLowerCase() === viewer && review.commitId.toLowerCase() === input.headSha.toLowerCase(),
    );
    return currentHeadReviewExists
      ? { kind: "not_requested", reason: "current_head_review_effective" }
      : {
          kind: "requested",
          requestEpoch: `1970-01-01T00:00:00.${BigInt(
            `0x${sha256Hex(canonicalizeJson({ schemaVersion: 1, repositoryIdentity: input.repositoryIdentity.toLowerCase(), pullRequestNumber: input.pullRequestNumber, headSha: input.headSha.toLowerCase(), reviewerLogin: viewer })).slice(0, 16)}`,
          )
            .toString()
            .padStart(20, "0")}Z`,
          reason: "assigned_without_request_event",
        };
  }
  if (viewerRequests.some((request) => !Number.isFinite(Date.parse(request.requestedAt))))
    return { kind: "not_requested", reason: "invalid_timestamp" };
  const latestRequest = viewerRequests.reduce((latest, request) =>
    Date.parse(request.requestedAt) > Date.parse(latest.requestedAt) ? request : latest,
  );
  const currentHeadReviews = effectiveReviews.filter(
    (review) => review.login.toLowerCase() === viewer && review.commitId.toLowerCase() === input.headSha.toLowerCase(),
  );
  if (currentHeadReviews.length === 0)
    return { kind: "requested", requestEpoch: latestRequest.requestedAt, reason: "no_current_head_review" };
  const latestReview = currentHeadReviews.reduce((latest, review) => (review.id > latest.id ? review : latest));
  const reviewTime = Date.parse(latestReview.submittedAt);
  if (!Number.isFinite(reviewTime)) return { kind: "not_requested", reason: "invalid_timestamp" };
  if (latestReview.state.toUpperCase() === "DISMISSED")
    return { kind: "requested", requestEpoch: latestRequest.requestedAt, reason: "current_head_review_dismissed" };
  return Date.parse(latestRequest.requestedAt) > reviewTime
    ? { kind: "requested", requestEpoch: latestRequest.requestedAt, reason: "requested_after_current_head_review" }
    : { kind: "not_requested", reason: "current_head_review_effective" };
}

export function reviewRequestEpochsConverge(
  liveEpoch: string,
  durableEpoch: string | undefined,
  expectedEpoch: string | undefined,
): boolean {
  return expectedEpoch === undefined || (liveEpoch === expectedEpoch && durableEpoch === expectedEpoch);
}

function newestReviewOccurrence(reviews: readonly PullRequestReview[]): PullRequestReview | undefined {
  return [...reviews].sort((left, right) => {
    const byTime = Date.parse(right.submittedAt) - Date.parse(left.submittedAt);
    return byTime !== 0 ? byTime : right.id - left.id;
  })[0];
}

export function createProductionControlRuntime(options: ProductionRuntimeOptions): Promise<ControlPlaneRuntime> {
  return createProductionRoleRuntime(options, "control");
}

export function createProductionReviewWorkerRuntime(options: ProductionRuntimeOptions): Promise<ReviewWorkerRuntime> {
  return createProductionRoleRuntime(options, "review-worker");
}

function createProductionRoleRuntime(options: ProductionRuntimeOptions, role: "control"): Promise<ControlPlaneRuntime>;
function createProductionRoleRuntime(
  options: ProductionRuntimeOptions,
  role: "review-worker",
): Promise<ReviewWorkerRuntime>;
async function createProductionRoleRuntime(
  options: ProductionRuntimeOptions,
  role: "control" | "review-worker",
): Promise<ControlPlaneRuntime | ReviewWorkerRuntime> {
  const environment = options.environment ?? process.env;
  const policyDigest = gjcReviewPolicyDigest();
  const host = githubHost(options.config.providers.github?.apiUrl);
  const credential: GitHubUserCredential = {
    kind: "github_user",
    token: required(environment, "PARANG_GITHUB_USER_TOKEN"),
    ...(environment.PARANG_GITHUB_USER_LOGIN === undefined ? {} : { login: environment.PARANG_GITHUB_USER_LOGIN }),
    ...(host === undefined ? {} : { host }),
  };
  const runner = options.runner ?? bunCommandRunner;
  const gateway = options.seams?.gateway ?? createGhGateway(credential, runner, environment);
  const observeChecks = async (
    repository: Pick<RepositoryConfig, "owner" | "name" | "ciSource">,
    pr: { readonly owner: string; readonly repo: string; readonly number: number },
    expectedHeadSha?: string,
  ): Promise<readonly PullRequestCheck[]> => {
    const explicitGraphQl = repository.ciSource === "graphql_status_check_rollup";
    if (explicitGraphQl && gateway.getPullRequestGraphQlChecks === undefined)
      throw new Error("Explicit GraphQL CI source is unavailable");
    try {
      const checks = explicitGraphQl
        ? await gateway.getPullRequestGraphQlChecks!(pr, expectedHeadSha)
        : await (gateway.getPullRequestRestChecks?.(pr, expectedHeadSha) ??
            gateway.getPullRequestChecks(pr, expectedHeadSha));
      options.metrics?.api(explicitGraphQl ? "graphql_check_rollup" : "rest_check_runs", "success");
      return checks;
    } catch (error) {
      options.metrics?.api(
        explicitGraphQl ? "graphql_check_rollup" : "rest_check_runs",
        classifyGhError(error) ? "rate_limited" : "failure",
      );
      throw error;
    }
  };
  const observeCoherentPullRequest = async (
    repository: Pick<RepositoryConfig, "owner" | "name" | "ciSource">,
    pullRequestNumber: number,
    expectedHeadSha: string,
  ): Promise<CoherentPullRequestObservation> => {
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    if (gateway.getCoherentPullRequestObservation !== undefined) {
      return gateway.getCoherentPullRequestObservation(pr, expectedHeadSha, async (target, expected) =>
        observeChecks(repository, target, expected),
      );
    }
    // Hermetic gateway seams may not expose the concrete helper. Preserve its
    // authenticated read contract locally rather than falling back to a
    // head/base-only observation.
    const before = await gateway.getPullRequest(pr);
    if (before.headRefOid.toLowerCase() !== expectedHeadSha.toLowerCase())
      throw new Error("Pull request head does not match the expected exact SHA");
    if (typeof before.title !== "string" || typeof before.body !== "string")
      throw new Error("Pull request title and body are required for coherent observation");
    const description = createDescriptionObservationV1({ title: before.title, body: before.body });
    const checks = await observeChecks(repository, pr, expectedHeadSha);
    const after = await gateway.getPullRequest(pr);
    if (
      after.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase() ||
      after.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase() ||
      after.state !== before.state ||
      after.isDraft !== before.isDraft ||
      typeof after.title !== "string" ||
      typeof after.body !== "string"
    ) {
      throw new Error("Pull request changed while observing CI");
    }
    const confirmedDescription = createDescriptionObservationV1({ title: after.title, body: after.body });
    if (confirmedDescription.observedDescriptionDigest !== description.observedDescriptionDigest)
      throw new Error("Pull request description changed while observing CI");
    return { pullRequest: after, checks, description };
  };
  const startupGate = gateway.rateLimitGate ?? new RateLimitGate();
  const identityHost = host ?? "github.com";
  let viewer: { readonly login: string };
  try {
    viewer = await gateway.verifyUser(credential.login);
    options.repositories.recordGitHubIdentity(identityHost, viewer.login);
  } catch (error) {
    const classified = classifyGhError(error);
    if (!classified) throw error;
    const cachedLogin = options.repositories.getGitHubIdentity(identityHost);
    if (
      cachedLogin === undefined ||
      (credential.login !== undefined && cachedLogin.toLowerCase() !== credential.login.toLowerCase())
    ) {
      throw new Error(
        "GitHub USER identity verification is rate-limited and no matching durable identity cache exists",
        { cause: error },
      );
    }
    if (!startupGate.isBlocked()) startupGate.recordBlocked(classified.kind, classified.retryAtMs);
    const blockedUntil = startupGate.blockedUntil();
    options.repositories.appendAudit(null, "github.identity.cached_startup", identityHost, {
      login: cachedLogin,
      rateLimitKind: classified.kind,
      ...(blockedUntil === undefined ? {} : { blockedUntil }),
    });
    viewer = { login: cachedLogin };
  }
  const reviewRequestDecision = async (
    repository: Pick<RepositoryConfig, "owner" | "name">,
    pullRequestNumber: number,
    requestedList: readonly OpenPullRequest[],
    headSha?: string,
  ): Promise<ReviewRequestAuthorityDecision> => {
    if (!gateway.getPullRequestReviews || !gateway.getPullRequestReviewRequests)
      throw new Error("Authenticated GitHub review-request evidence is unavailable");
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    const requested = requestedList.find(
      (pullRequest) =>
        pullRequest.number === pullRequestNumber &&
        (headSha === undefined || pullRequest.headSha.toLowerCase() === headSha.toLowerCase()),
    );
    if (requested === undefined) return { kind: "not_requested", reason: "viewer_not_assigned" };
    const [requests, reviews] = await Promise.all([
      gateway.getPullRequestReviewRequests(pr),
      gateway.getPullRequestReviews(pr),
    ]);
    const decision = resolveReviewRequestAuthority({
      repositoryIdentity: `${repository.owner}/${repository.name}`,
      viewerLogin: viewer.login,
      pullRequestNumber,
      headSha: headSha ?? requested.headSha,
      requestedPullRequests: requestedList,
      requests,
      reviews,
    });
    options.metrics?.reviewRequestAuthority(decision.reason);
    return decision;
  };
  const reviewRequestAuthority = async (
    repository: Pick<RepositoryConfig, "owner" | "name">,
    pullRequestNumber: number,
    headSha?: string,
  ): Promise<{ readonly requested: boolean; readonly requestEpoch: string }> => {
    if (!gateway.listReviewRequestedPullRequests)
      throw new Error("Authenticated GitHub review-request evidence is unavailable");
    const requestedList = await gateway.listReviewRequestedPullRequests({
      owner: repository.owner,
      repo: repository.name,
    });
    const decision = await reviewRequestDecision(repository, pullRequestNumber, requestedList, headSha);
    return decision.kind === "requested"
      ? { requested: true, requestEpoch: decision.requestEpoch }
      : { requested: false, requestEpoch: "" };
  };
  /** Exact-head admission bypasses discovery's short-lived list cache. */
  const freshReviewRequestAuthority = async (
    repository: Pick<RepositoryConfig, "owner" | "name">,
    pullRequestNumber: number,
    headSha?: string,
  ): Promise<ReviewRequestAuthorityDecision> => {
    if (!gateway.listReviewRequestedPullRequests)
      throw new Error("Authenticated GitHub review-request discovery is unavailable");
    const requestedList = await gateway.listReviewRequestedPullRequests({
      owner: repository.owner,
      repo: repository.name,
    });
    return reviewRequestDecision(repository, pullRequestNumber, requestedList, headSha);
  };
  const durableRequestEpoch = (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): string | undefined => {
    const request = options.repositories
      .listOpenReviewRequests(repositoryId)
      .find(
        (candidate) =>
          candidate.pullRequestNumber === pullRequestNumber &&
          candidate.headSha.toLowerCase() === headSha.toLowerCase(),
      );
    return request?.requestEpoch ?? request?.requestedAt;
  };
  const reviewRequestAuthorityIsCurrent = async (
    repository: Pick<RepositoryConfig, "id" | "owner" | "name">,
    pullRequestNumber: number,
    headSha: string,
    expectedRequestEpoch?: string,
  ): Promise<boolean> => {
    const live = await freshReviewRequestAuthority(repository, pullRequestNumber, headSha);
    if (live.kind !== "requested") {
      options.repositories.appendAudit(
        repository.id,
        "review.request.live_rejected",
        `${pullRequestNumber}:${headSha}`,
        {
          reason: live.reason,
          expectedRequestEpoch: expectedRequestEpoch ?? null,
        },
      );
      return false;
    }
    const durableEpoch = durableRequestEpoch(repository.id, pullRequestNumber, headSha);
    const current = reviewRequestEpochsConverge(live.requestEpoch, durableEpoch, expectedRequestEpoch);
    // Every gate with a sealed epoch checks the same live + durable invariant
    // locally; the final publication verifier is defense in depth, not a substitute.
    if (!current) {
      options.metrics?.reviewRequestAuthority("epoch_mismatch");
      options.repositories.appendAudit(
        repository.id,
        "review.request.epoch_mismatch",
        `${pullRequestNumber}:${headSha}`,
        {
          liveKind: live.kind,
          liveRequestEpoch: live.requestEpoch,
          durableRequestEpoch: durableEpoch ?? null,
          expectedRequestEpoch: expectedRequestEpoch ?? null,
        },
      );
    }
    return current;
  };
  const discoverCompletedReviews = async (
    repository: RepositoryConfig,
  ): Promise<readonly CompletedReviewObservation[]> => {
    if (
      repository.provider !== "github" ||
      !gateway.getPullRequestReviews ||
      !gateway.getPullRequestReviewRequests ||
      !gateway.getPullRequestCommitShas
    ) {
      throw new Error("Authenticated GitHub completed-review evidence is unavailable");
    }
    const storedSnapshots = options.repositories.listOpenCompletedReviewSnapshots();
    const candidateClasses: Array<Array<readonly [number, string]>> = [];
    if (gateway.listReviewRequestedPullRequests) {
      candidateClasses.push(
        (await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name })).map(
          (pullRequest) => [pullRequest.number, pullRequest.headSha] as const,
        ),
      );
    }
    candidateClasses.push(
      options.repositories
        .listTerminalReviewCandidates(repository.id)
        .map((candidate) => [candidate.pullRequestNumber, candidate.headSha] as const),
    );
    candidateClasses.push(
      storedSnapshots
        .filter((snapshot) => snapshot.repositoryId === repository.id)
        .map((snapshot) => [snapshot.pullRequestNumber, snapshot.headSha] as const),
    );
    if (gateway.listReviewedByMePullRequests) {
      candidateClasses.push(
        (await gateway.listReviewedByMePullRequests({ owner: repository.owner, repo: repository.name })).map(
          (pullRequest) => [pullRequest.number, pullRequest.headSha] as const,
        ),
      );
    }
    const candidates = new Map<number, string>();
    for (
      let index = 0;
      candidates.size < 100 && candidateClasses.some((candidateClass) => index < candidateClass.length);
      index += 1
    ) {
      for (const candidateClass of candidateClasses) {
        const candidate = candidateClass[index];
        if (candidate !== undefined && !candidates.has(candidate[0])) candidates.set(candidate[0], candidate[1]);
        if (candidates.size === 100) break;
      }
    }
    const viewerLogin = viewer.login.toLowerCase();
    const bounded = [...candidates.entries()];
    const observeCandidate = async ([pullRequestNumber, candidateHeadSha]: readonly [number, string]): Promise<
      CompletedReviewObservation | undefined
    > => {
      try {
        const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
        const current = await gateway.getPullRequest(pr);
        options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, current.authorLogin);
        const headSha = current.headRefOid;
        if (current.state.toUpperCase() === "MERGED") {
          const reviews = await gateway.getPullRequestReviews!(pr);
          const latestReview = newestReviewOccurrence(
            reviews.filter((review) => review.login.toLowerCase() === viewerLogin),
          );
          if (latestReview?.state.toUpperCase() !== "CHANGES_REQUESTED") {
            return {
              repositoryId: repository.id,
              pullRequestNumber,
              headSha,
              status: "STALE" as const,
              staleReason: "merged",
            };
          }
          const commitShas = await gateway.getPullRequestCommitShas!(pr);
          const finalSha = commitShas[commitShas.length - 1];
          if (
            finalSha === undefined ||
            !/^[0-9a-f]{40}$/i.test(finalSha) ||
            finalSha.toLowerCase() !== latestReview.commitId.toLowerCase()
          ) {
            return {
              repositoryId: repository.id,
              pullRequestNumber,
              headSha,
              status: "STALE" as const,
              staleReason: "merged_with_fix",
            };
          }
          return {
            repositoryId: repository.id,
            pullRequestNumber,
            headSha: finalSha,
            status: "MERGED" as const,
            reviewState: "CHANGES_REQUESTED" as const,
            submittedAt: latestReview.submittedAt,
          };
        }
        if (current.state.toUpperCase() !== "OPEN") {
          return {
            repositoryId: repository.id,
            pullRequestNumber,
            headSha,
            status: "STALE" as const,
            staleReason: "closed",
          };
        }
        const [reviews, requests] = await Promise.all([
          gateway.getPullRequestReviews!(pr),
          gateway.getPullRequestReviewRequests!(pr),
        ]);
        const selfReview = current.authorLogin.toLowerCase() === viewerLogin;
        const commentReviewAllowed = selfReview
          ? repository.commentOnSelfReview !== false
          : !current.requestedReviewers.some((login) => login.toLowerCase() === viewerLogin);
        const latestRequest = requests
          .filter((request) => request.login.toLowerCase() === viewerLogin)
          .sort((left, right) => Date.parse(right.requestedAt) - Date.parse(left.requestedAt))[0];
        const latestReview = newestReviewOccurrence(
          reviews.filter(
            (review) =>
              review.login.toLowerCase() === viewerLogin &&
              (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state) ||
                (commentReviewAllowed && isCommentReviewCompletion(review))),
          ),
        );
        if (latestReview?.state.toUpperCase() === "DISMISSED") {
          return {
            repositoryId: repository.id,
            pullRequestNumber,
            headSha,
            status: "STALE" as const,
            staleReason: "dismissed",
          };
        }
        if (latestReview === undefined) {
          return {
            repositoryId: repository.id,
            pullRequestNumber,
            headSha,
            status: "STALE" as const,
            staleReason: "not_resolved",
          };
        }
        // GitHub consumes a review request when the review is submitted.  An
        // exact-head submitted review therefore remains RESOLVED even when no
        // pending request is returned by the follow-up read.  Only a request
        // positively newer than that review supersedes the completion.
        if (latestRequest === undefined) {
          if (latestReview.commitId.toLowerCase() !== headSha.toLowerCase()) {
            return {
              repositoryId: repository.id,
              pullRequestNumber,
              headSha,
              status: "STALE" as const,
              staleReason: "stale_head",
            };
          }
          const state = latestReview.state.toUpperCase();
          const reviewState: CompletedReviewState =
            state === "APPROVED" ? "APPROVED" : state === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "COMMENTED";
          return {
            repositoryId: repository.id,
            pullRequestNumber,
            headSha,
            status: "RESOLVED" as const,
            reviewState,
            ...(reviewState === "COMMENTED" ? { verifiedCommentReview: true } : {}),
            submittedAt: latestReview.submittedAt,
          };
        }
        const submittedAt = Date.parse(latestReview.submittedAt);
        const requestedAt = Date.parse(latestRequest.requestedAt);
        if (!Number.isFinite(submittedAt) || !Number.isFinite(requestedAt) || submittedAt <= requestedAt) {
          return {
            repositoryId: repository.id,
            pullRequestNumber,
            headSha,
            status: "STALE" as const,
            staleReason: "new_request",
          };
        }
        if (latestReview.commitId.toLowerCase() !== headSha.toLowerCase()) {
          return {
            repositoryId: repository.id,
            pullRequestNumber,
            headSha,
            status: "STALE" as const,
            staleReason: "stale_head",
          };
        }
        const state = latestReview.state.toUpperCase();
        const reviewState: CompletedReviewState =
          state === "APPROVED" ? "APPROVED" : state === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "COMMENTED";
        return {
          repositoryId: repository.id,
          pullRequestNumber,
          headSha,
          status: "RESOLVED" as const,
          reviewState,
          ...(reviewState === "COMMENTED" ? { verifiedCommentReview: true } : {}),
          submittedAt: latestReview.submittedAt,
        };
      } catch (error) {
        if (classifyGhError(error) || isTransientGhError(error)) throw error;
        // A failed candidate is intentionally omitted so its prior snapshot
        // ages out rather than being refreshed with unverified evidence.
        void candidateHeadSha;
        return undefined;
      }
    };
    const observations: CompletedReviewObservation[] = [];
    let next = 0;
    let abortError: unknown;
    const worker = async (): Promise<void> => {
      while (abortError === undefined) {
        const index = next++;
        const candidate = bounded[index];
        if (candidate === undefined) return;
        try {
          const observation = await observeCandidate(candidate);
          if (observation) observations.push(observation);
        } catch (error) {
          abortError = error;
          return;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, bounded.length) }, () => worker()));
    if (abortError !== undefined) throw abortError;
    return observations.filter((observation): observation is CompletedReviewObservation => observation !== undefined);
  };
  const refreshCiBatch = async (
    repository: RepositoryConfig,
    pending: readonly { readonly pullRequestNumber: number; readonly headSha: string }[],
  ): Promise<ReadonlyMap<string, CiObservation | undefined>> => {
    if (repository.provider !== "github") throw new TypeError(`Unsupported production provider ${repository.provider}`);
    const output = new Map<string, CiObservation | undefined>();
    try {
      for (const entry of pending) {
        const key = `${entry.pullRequestNumber}:${entry.headSha.toLowerCase()}`;
        let coherent: CoherentPullRequestObservation;
        try {
          coherent = await observeCoherentPullRequest(repository, entry.pullRequestNumber, entry.headSha);
        } catch (error) {
          // A force-push or another concurrent PR mutation invalidates only
          // this exact-head candidate. It must not prevent later candidates
          // in the same repository batch from being refreshed and admitted.
          if (error instanceof CoherentPullRequestObservationError) {
            output.set(key, undefined);
            continue;
          }
          throw error;
        }
        const observed = coherent.pullRequest;
        if (observed.state === "CLOSED" || observed.state === "MERGED") {
          output.set(key, {
            repositoryId: repository.id,
            pullRequestNumber: entry.pullRequestNumber,
            headSha: entry.headSha,
            status: "CANCELLED",
          });
          continue;
        }
        if (observed.state !== "OPEN" || observed.isDraft) {
          output.set(key, undefined);
          continue;
        }
        const checks = coherent.checks.filter((check) => !isNeedsHuman(check));
        options.repositories.insertOrGetReviewDescriptionSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: entry.pullRequestNumber,
          headSha: entry.headSha,
          baseSha: observed.baseRefOid,
          observedDescriptionDigest: coherent.description.observedDescriptionDigest,
          projectionDigest: coherent.description.projection.projectionDigest,
          projection: coherent.description.projection,
        });
        output.set(key, {
          repositoryId: repository.id,
          pullRequestNumber: entry.pullRequestNumber,
          headSha: entry.headSha,
          status: ciStatus(repository, checks),
          running: checks.some((check) => check.running === true),
          ciFingerprint: ciAuthorizationFingerprint(repository, entry.headSha, observed.baseRefOid, checks),
          baseSha: observed.baseRefOid,
          reviewConfigId: storedReviewConfigId(repository),
          policyDigest,
          snapshotKey: makeDescriptionSnapshotKey({
            repositoryId: repository.id,
            pullRequestNumber: entry.pullRequestNumber,
            headSha: entry.headSha,
            baseSha: observed.baseRefOid,
            observedDescriptionDigest: coherent.description.observedDescriptionDigest,
          }),
          observedDescriptionDigest: coherent.description.observedDescriptionDigest,
          projectionDigest: coherent.description.projection.projectionDigest,
          intentProjection: coherent.description.projection,
          failedChecks: checks
            .filter((check) => !isReviewGeneratedCheck(check) && (check.bucket === "fail" || check.bucket === "FAIL"))
            .map((check) => ({
              name: check.name,
              state: check.state,
              bucket: check.bucket,
              ...(check.link === null ? {} : { link: check.link }),
            })),
        });
      }
      options.metrics?.api("rest_check_runs", "success");
      return output;
    } catch (error) {
      options.metrics?.api("rest_check_runs", classifyGhError(error) ? "rate_limited" : "failure");
      throw error;
    }
  };
  const refreshCi = async (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha: string,
    allowDraft = false,
  ): Promise<CiObservation | undefined> => {
    try {
      if (repository.provider !== "github")
        throw new TypeError(`Unsupported production provider ${repository.provider}`);
      const pr = await gateway.getPullRequest({
        owner: repository.owner,
        repo: repository.name,
        number: pullRequestNumber,
      });
      options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, pr.authorLogin);
      if (pr.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
      if (pr.state === "CLOSED" || pr.state === "MERGED")
        return { repositoryId: repository.id, pullRequestNumber, headSha, status: "CANCELLED" };
      if (pr.state !== "OPEN" || (pr.isDraft && !allowDraft)) return undefined;
      const coherent = await observeCoherentPullRequest(repository, pullRequestNumber, headSha);
      const checks = coherent.checks.filter((check) => !isNeedsHuman(check));
      const observed = coherent.pullRequest;
      options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, observed.authorLogin);
      if (observed.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
      if (observed.state === "CLOSED" || observed.state === "MERGED")
        return { repositoryId: repository.id, pullRequestNumber, headSha, status: "CANCELLED" };
      if (observed.state !== "OPEN" || (observed.isDraft && !allowDraft)) return undefined;
      options.metrics?.api("refresh_ci", "success");
      const description = coherent.description;
      options.repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha,
        baseSha: observed.baseRefOid,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        projection: description.projection,
      });
      return {
        repositoryId: repository.id,
        pullRequestNumber,
        headSha,
        status: ciStatus(repository, checks),
        running: checks.some((check) => check.running === true),
        ciFingerprint: normalizedCiFingerprint(repository, headSha, observed.baseRefOid, checks),
        baseSha: observed.baseRefOid,
        reviewConfigId: storedReviewConfigId(repository),
        policyDigest,
        snapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber,
          headSha,
          baseSha: observed.baseRefOid,
          observedDescriptionDigest: description.observedDescriptionDigest,
        }),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        intentProjection: description.projection,
        failedChecks: checks
          .filter((check) => !isReviewGeneratedCheck(check) && (check.bucket === "fail" || check.bucket === "FAIL"))
          .map((check) => ({
            name: check.name,
            state: check.state,
            bucket: check.bucket,
            ...(check.link === null ? {} : { link: check.link }),
          })),
      };
    } catch (error) {
      options.metrics?.api("refresh_ci", classifyGhError(error) ? "rate_limited" : "failure");
      throw error;
    }
  };
  const reconcileClosedPullRequest = async (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    status: "MERGED" | "STALE",
  ): Promise<void> => {
    for (const jobId of options.repositories.reviewJobIdsForPullRequest(repository.id, pullRequestNumber))
      options.repositories.cancelReviewJobById(jobId, "pull_request_closed");
    options.repositories.clearReviewRequest(
      repository.id,
      pullRequestNumber,
      status === "MERGED" ? "Pull request was merged" : "Pull request was closed",
    );
  };
  const createWorker = (): ReviewWorkerRuntime => {
    const activeJobAborters = new Map<string, AbortController>();
    const activeWorktreeNames = new Set<string>();
    const workspaceRoot = resolve(required(options.environment ?? process.env, "PARANG_WORKSPACE_ROOT"));
    const executeGjcReview = async (
      job: import("../storage/repositories.js").ReviewJob,
    ): Promise<import("../workers/scheduler.js").ReviewExecution> => {
      const executionConfig =
        options.configPath === undefined ? options.config : await loadConfigFile(options.configPath);
      const preset = resolveGjcPreset(executionConfig.gjc?.preset);
      const repository = options.repositories.getEnabledRepository(job.repositoryId);
      const detailFailure = (code: string, reason: string, kind: ReviewCompletion["kind"]) => {
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED" as const,
          detail: { phase: "controller", code, reason, preset } as const,
          completion: executionCompletion(
            job,
            kind,
            code,
            { phase: "controller", code, reason, preset },
            kind === "ci_running" ? "defer" : "none",
            "controller",
          ),
        };
      };
      if (!repository || repository.reviewConfigId !== job.reviewConfigId)
        return detailFailure("review_config_changed", "Review configuration is no longer current.", "stale_policy");
      if (job.policyDigest !== undefined && job.policyDigest !== policyDigest)
        return detailFailure("controller_policy_changed", "Review policy changed after admission.", "stale_policy");
      const pr = await gateway.getPullRequest({
        owner: repository.owner,
        repo: repository.name,
        number: job.pullRequestNumber,
      });
      if (pr.state !== "OPEN")
        return detailFailure("review_request_removed", "Pull request was closed or merged.", "stale_request");
      const selfReview = pr.authorLogin.toLowerCase() === viewer.login.toLowerCase();
      if (selfReview && repository.commentOnSelfReview === false)
        return detailFailure(
          "self_review_unpublishable",
          "Self-review comments are disabled for this repository.",
          "stale_request",
        );
      if (
        pr.headRefOid.toLowerCase() !== job.headSha.toLowerCase() ||
        pr.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase() ||
        pr.state !== "OPEN" ||
        (pr.isDraft && job.requestAuthority !== "manual")
      )
        return detailFailure("head_changed", "Pull request is no longer the admitted exact head.", "stale_head");
      if (
        job.requestAuthority !== "manual" &&
        !(await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch))
      )
        return detailFailure(
          "request_not_active",
          "Review request is no longer active for this exact head.",
          "review_request_removed",
        );
      const coherent = await observeCoherentPullRequest(repository, job.pullRequestNumber, job.headSha);
      const commentReason = selfReview
        ? "self_authored"
        : coherent.pullRequest.requestedReviewers.some((login) => login.toLowerCase() === viewer.login.toLowerCase())
          ? undefined
          : "not_requested";
      if (
        (job.observedDescriptionDigest !== undefined &&
          job.observedDescriptionDigest !== coherent.description.observedDescriptionDigest) ||
        (job.projectionDigest !== undefined &&
          job.projectionDigest !== coherent.description.projection.projectionDigest)
      )
        return detailFailure(
          "description_changed",
          "Pull request description changed after admission.",
          "stale_request",
        );
      const checks = coherent.checks.filter((check) => !isNeedsHuman(check));
      if (job.requestAuthority !== "manual" && checks.some((check) => check.running === true))
        return detailFailure("ci_running", "CI is still running for this exact head.", "ci_running");
      if (job.requestAuthority !== "manual" && requiresPassedCi(repository) && !ciProofPassed(repository, checks))
        return detailFailure(
          "ci_not_authorized",
          "CI authorization is not satisfied for this exact head.",
          "stale_request",
        );
      const reviewRef = {
        owner: repository.owner,
        repo: repository.name,
        number: job.pullRequestNumber,
      };
      const getReviews = gateway.getPullRequestReviews;
      const baselineReviewIds =
        getReviews === undefined ? undefined : new Set((await getReviews(reviewRef)).map((review) => review.id));
      const baselineCapturedAt = new Date().toISOString();
      const matchesPublicationMode = (review: PullRequestReview): boolean =>
        commentReason === undefined
          ? review.state === "APPROVED" || review.state === "CHANGES_REQUESTED"
          : isCommentReviewCompletion(review);
      const findSubmittedReview = async (): Promise<PullRequestReview | undefined> => {
        if (getReviews === undefined || baselineReviewIds === undefined) return undefined;
        for (const review of await getReviews(reviewRef)) {
          if (
            baselineReviewIds.has(review.id) ||
            review.login.toLowerCase() !== viewer.login.toLowerCase() ||
            !matchesPublicationMode(review)
          )
            continue;
          if (review.commitId.toLowerCase() === job.headSha.toLowerCase()) return review;
          if (review.submittedAt < baselineCapturedAt) continue;
          const current = await gateway.getPullRequest(reviewRef);
          if (current.state === "OPEN" && current.headRefOid.toLowerCase() === review.commitId.toLowerCase())
            return review;
        }
        return undefined;
      };
      if (typeof job.claimToken !== "string")
        throw new Error("review job cannot bind a worktree without its claim token");
      const attemptId = job.claimToken;
      const worktreeName = controllerWorktreeName({
        repository: { owner: repository.owner, name: repository.name },
        pullRequestNumber: job.pullRequestNumber,
        attemptId,
      });
      const marker = controllerWorktreeMarker({
        workspaceRoot,
        checkoutName: worktreeName,
        headSha: job.headSha,
        baseSha: job.baseSha,
      });
      const custody = {
        workspaceRoot,
        checkoutName: worktreeName,
        jobId: job.id,
        repositoryId: repository.id,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        markerDigest: marker.digest,
        claimToken: attemptId,
        ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
      };
      if (options.seams?.createWorktree === undefined && options.executionDatabasePath === undefined)
        throw new Error("controller worktree execution requires the supervised worker database");
      if (options.seams?.createWorktree === undefined && !isSupervisedCommandRunner(runner))
        throw new Error("controller worktree execution requires a supervisor-capable command runner");
      if (options.seams?.createWorktree === undefined) options.repositories.controllerWorktrees.reserve(custody);
      const worktreeRunner: CommandRunner =
        options.seams?.createWorktree !== undefined
          ? runner
          : async (request) => {
              request.signal?.throwIfAborted();
              const executionId = options.repositories.controllerWorktrees.beginExecution(custody);
              try {
                return await runner({
                  ...request,
                  executionCustody: { databasePath: options.executionDatabasePath!, executionId },
                });
              } catch (error) {
                if (error instanceof CommandNotStartedError) {
                  if (!options.repositories.controllerWorktrees.recordExecutionNotStarted(custody, executionId))
                    throw new Error("controller worktree pre-launch proof lost its exact execution fence", {
                      cause: error,
                    });
                  throw error.cause;
                }
                throw error;
              }
            };
      activeWorktreeNames.add(worktreeName);
      let worktree: Awaited<ReturnType<typeof createControllerWorktree>> | undefined;
      try {
        const durableWorktreePath = resolve(workspaceRoot, worktreeName);
        if (existsSync(durableWorktreePath) && options.seams?.createWorktree === undefined) {
          const reclaim = options.repositories.controllerWorktrees.claimOwnerCleanup(custody);
          if (!reclaim) throw new Error("existing review worktree has no durable cleanup authority");
          const reclaimed = await reclaimAuthorizedControllerWorktree({
            workspaceRoot,
            name: worktreeName,
            quarantineName: reclaim.quarantineName,
            marker,
          });
          if (reclaimed === "refused") throw new Error("existing review worktree could not be safely reclaimed");
          options.repositories.controllerWorktrees.markReclaimed(workspaceRoot, worktreeName, reclaim.quarantineName);
          throw new Error("reclaimed review worktree is retained as a custody tombstone");
        }
        if (
          options.seams?.createWorktree === undefined &&
          !options.repositories.controllerWorktrees.beginMaterialization(custody)
        )
          throw new Error("controller worktree custody materialization was lost");
        try {
          worktree = await (options.seams?.createWorktree ?? createControllerWorktree)({
            workspaceRoot,
            repository: { owner: repository.owner, name: repository.name },
            pullRequestNumber: job.pullRequestNumber,
            attemptId,
            headSha: job.headSha,
            baseSha: job.baseSha,
            runner: worktreeRunner,
            credential,
          });
        } catch (error) {
          if (options.seams?.createWorktree === undefined) {
            const preserved = existsSync(durableWorktreePath);
            const exactMarker =
              preserved &&
              (await hasExpectedControllerWorktreeMarker({
                path: durableWorktreePath,
                checkoutName: worktreeName,
                markerText: marker.text,
                markerDigest: marker.digest,
              }));
            if (!exactMarker && !options.repositories.controllerWorktrees.markMaterializationFailed(custody, preserved))
              throw new Error("controller worktree custody failure transition was lost", { cause: error });
          }
          throw error;
        }
        if (options.seams?.createWorktree === undefined) {
          const exactMarker = await hasExpectedControllerWorktreeMarker({
            path: worktree.path,
            checkoutName: worktreeName,
            markerText: marker.text,
            markerDigest: marker.digest,
          });
          const materialized = exactMarker && options.repositories.controllerWorktrees.markMaterialized(custody);
          if (!materialized) {
            if (!exactMarker) options.repositories.controllerWorktrees.markMaterializationFailed(custody, true);
            throw new Error("controller worktree custody materialization was lost");
          }
        }
        const pullRequestUrl = `https://${identityHost}/${repository.owner}/${repository.name}/pull/${job.pullRequestNumber}`;
        const submittedExecution = (review: PullRequestReview): import("../workers/scheduler.js").ReviewExecution => {
          if (!matchesPublicationMode(review)) throw new Error("Expected an authenticated GitHub review completion");
          options.repositories.recordCompletedReviewSnapshot({
            repositoryId: repository.id,
            pullRequestNumber: job.pullRequestNumber,
            headSha: review.commitId,
            answeredHeadSha: job.headSha,
            status: "RESOLVED",
            reviewState: review.state as CompletedReviewState,
            ...(review.state === "COMMENTED" ? { verifiedCommentReview: true } : {}),
            submittedAt: review.submittedAt,
          });
          const detail = {
            phase: "agent",
            code: "gjc_formal_review_submitted",
            preset,
            publicationMode: commentReason === undefined ? "formal_review" : "comment_review",
            ...(commentReason === undefined ? {} : { commentReason }),
            pullRequestUrl,
            reviewId: review.id,
            reviewState: review.state,
            submittedAt: review.submittedAt,
            reviewHeadSha: review.commitId,
            admittedHeadSha: job.headSha,
            headAdvanced: review.commitId.toLowerCase() !== job.headSha.toLowerCase(),
          } as const;
          return {
            detail,
            completion: executionCompletion(job, "review_submitted", detail.code, detail, "none", "agent"),
          };
        };
        const reviewAborter = new AbortController();
        const jobSignal = activeJobAborters.get(job.id)?.signal;
        const abortReview = (): void =>
          reviewAborter.abort(jobSignal?.reason ?? new DOMException("review job cancelled", "AbortError"));
        if (jobSignal?.aborted) abortReview();
        else jobSignal?.addEventListener("abort", abortReview, { once: true });
        const pollingAborter = new AbortController();
        const waitForRemoteTerminalState = async (): Promise<
          { readonly kind: "submitted"; readonly review: PullRequestReview } | { readonly kind: "closed" } | undefined
        > => {
          while (!pollingAborter.signal.aborted) {
            const current = await gateway.getPullRequest(reviewRef).catch(() => undefined);
            if (pollingAborter.signal.aborted) return undefined;
            if (current !== undefined && current.state !== "OPEN") return { kind: "closed" };
            const observation = await findSubmittedReview()
              .then((review) => (review === undefined ? undefined : { kind: "submitted" as const, review }))
              .catch(() => undefined);
            if (observation !== undefined) return observation;
            await new Promise<void>((resolveDelay) => {
              const finish = (): void => {
                clearTimeout(timer);
                pollingAborter.signal.removeEventListener("abort", finish);
                resolveDelay();
              };
              const timer = setTimeout(
                finish,
                options.seams?.remoteObservationIntervalMs ?? REMOTE_REVIEW_OBSERVATION_INTERVAL_MS,
              );
              if (pollingAborter.signal.aborted) finish();
              else pollingAborter.signal.addEventListener("abort", finish, { once: true });
            });
          }
          return undefined;
        };
        const agentDir = required(environment, "PARANG_GJC_AGENT_DIR");
        options.metrics?.preset(preset);
        const session = (options.seams?.runReviewSession ?? runGjcReviewSession)({
          runner: worktreeRunner,
          cwd: worktree.path,
          agentDir,
          preset,
          pullRequestUrl,
          ...(commentReason === undefined ? {} : { commentReview: { headSha: job.headSha, reason: commentReason } }),
          githubToken: credential.token,
          githubHost: identityHost,
          environment,
          ...(environment.PARANG_GJC_CLI === undefined ? {} : { command: environment.PARANG_GJC_CLI }),
          signal: reviewAborter.signal,
        }).then(
          (result) => ({ kind: "ended" as const, result }),
          (error: unknown) => ({ kind: "failed" as const, error }),
        );
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<{ readonly kind: "timeout" }>((resolveTimeout) => {
          timeoutTimer = setTimeout(
            () => resolveTimeout({ kind: "timeout" }),
            options.seams?.reviewSessionTimeoutMs ?? 30 * 60_000,
          );
        });
        try {
          const first = await Promise.race([
            session,
            timeout,
            waitForRemoteTerminalState().then((observation) =>
              observation === undefined ? { kind: "monitor_stopped" as const } : observation,
            ),
          ]);
          if (first.kind === "closed" || first.kind === "timeout") {
            pollingAborter.abort();
            reviewAborter.abort(
              new DOMException(
                first.kind === "closed" ? "pull request closed or merged" : "review session stale",
                "AbortError",
              ),
            );
            await session;
            if (jobSignal?.aborted) throw jobSignal.reason;
            if (first.kind === "closed")
              return detailFailure("review_request_removed", "Pull request was closed or merged.", "stale_request");
            const submitted = await findSubmittedReview();
            if (submitted !== undefined) return submittedExecution(submitted);
            const current = await gateway.getPullRequest(reviewRef);
            if (current.state !== "OPEN")
              return detailFailure("review_request_removed", "Pull request was closed or merged.", "stale_request");
            const detail = {
              phase: "controller",
              code: "review_session_stale",
              reason: "Review session exceeded its 30 minute deadline.",
              preset,
            } as const;
            return {
              detail,
              completion: executionCompletion(
                job,
                "runtime_failure",
                detail.code,
                detail,
                "defer",
                "controller",
                new Date(Date.now() + 60_000).toISOString(),
              ),
            };
          }
          if (first.kind === "submitted") {
            reviewAborter.abort(new DOMException("formal review submitted", "AbortError"));
            await session;
            return submittedExecution(first.review);
          }
          pollingAborter.abort();
          if (first.kind === "ended" || first.kind === "failed") {
            const current = await gateway.getPullRequest(reviewRef);
            if (current.state !== "OPEN")
              return detailFailure("review_request_removed", "Pull request was closed or merged.", "stale_request");
          }
          if (first.kind === "failed") {
            const submitted = await findSubmittedReview();
            if (submitted !== undefined) {
              return submittedExecution(submitted);
            }
            throw first.error;
          }
          if (first.kind !== "ended") throw new Error("formal review monitor ended without a review");
          const submitted = await findSubmittedReview();
          if (submitted === undefined) {
            const diagnostic = `${first.result.stdout}\n${first.result.stderr}`
              .replace(/[\u0000-\u001F\u007F]/g, " ")
              .trim()
              .slice(-4_000);
            throw new Error(
              `GJC main turn ended before submitting a formal review${diagnostic.length === 0 ? "" : `: ${diagnostic}`}`,
            );
          }
          return submittedExecution(submitted);
        } finally {
          clearTimeout(timeoutTimer);
          pollingAborter.abort();
          jobSignal?.removeEventListener("abort", abortReview);
        }
      } finally {
        try {
          if (options.seams?.createWorktree !== undefined && worktree !== undefined) {
            const cleanup = (worktree as { readonly cleanup?: () => Promise<void> }).cleanup;
            if (cleanup) await cleanup();
          } else {
            const reclaim = options.repositories.controllerWorktrees.claimOwnerCleanup(custody);
            if (reclaim) {
              const reclaimed = await reclaimAuthorizedControllerWorktree({
                workspaceRoot,
                name: worktreeName,
                quarantineName: reclaim.quarantineName,
                marker,
              });
              if (reclaimed === "refused")
                options.repositories.controllerWorktrees.markPreserved(
                  workspaceRoot,
                  worktreeName,
                  reclaim.quarantineName,
                );
              if (reclaimed === "refused")
                new StructuredLogger().error("controller worktree custody executor refused cleanup", {
                  component: "review_worktree_cleanup",
                });
              else
                options.repositories.controllerWorktrees.markReclaimed(
                  workspaceRoot,
                  worktreeName,
                  reclaim.quarantineName,
                );
            }
          }
        } catch {
          new StructuredLogger().error("review worktree cleanup failed", {
            component: "review_worktree_cleanup",
          });
        } finally {
          activeWorktreeNames.delete(worktreeName);
        }
      }
    };
    return {
      rateLimitGate: startupGate,
      isWorktreeReclaimable: (name: string) => !activeWorktreeNames.has(name),
      async stopReviewRuntime(): Promise<void> {
        for (const aborter of activeJobAborters.values())
          aborter.abort(new DOMException("review worker shutdown", "AbortError"));
      },
      abortReviewJob(jobId, reason): void {
        activeJobAborters.get(jobId)?.abort(new DOMException(reason, "AbortError"));
      },
      executeReview: async (job) => {
        const reviewAborter = new AbortController();
        activeJobAborters.set(job.id, reviewAborter);
        try {
          return await executeGjcReview(job);
        } finally {
          activeJobAborters.delete(job.id);
        }
      },
      diagnose: ({ component, error }) =>
        new StructuredLogger().error("production review worker failed", { component, error }),
    };
  };
  if (role === "review-worker") return createWorker();
  return {
    githubLogin: viewer.login,
    rateLimitGate: startupGate,
    reconcileClosedPullRequest,
    isReviewRequested: reviewRequestAuthority,
    refreshCi,
    refreshCiBatch,
    discoverCompletedReviews,
    async resolvePullRequest(repository, pullRequestNumber) {
      if (repository.provider !== "github")
        throw new TypeError(`Unsupported production provider ${repository.provider}`);
      const initial = await gateway.getPullRequest({
        owner: repository.owner,
        repo: repository.name,
        number: pullRequestNumber,
      });
      if (initial.state !== "OPEN") return undefined;
      const coherent = await observeCoherentPullRequest(repository, pullRequestNumber, initial.headRefOid);
      const pullRequest = coherent.pullRequest;
      if (pullRequest.state !== "OPEN") return undefined;
      options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, pullRequest.authorLogin);
      options.repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: pullRequest.headRefOid,
        baseSha: pullRequest.baseRefOid,
        observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        projectionDigest: coherent.description.projection.projectionDigest,
        projection: coherent.description.projection,
      });
      return {
        headSha: pullRequest.headRefOid,
        baseSha: pullRequest.baseRefOid,
        snapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber,
          headSha: pullRequest.headRefOid,
          baseSha: pullRequest.baseRefOid,
          observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        }),
        observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        projectionDigest: coherent.description.projection.projectionDigest,
        intentProjection: coherent.description.projection,
      };
    },
    async discoverOpenPullRequests(repository): Promise<readonly CiObservation[]> {
      if (repository.provider !== "github" || !gateway.listReviewRequestedPullRequests)
        throw new Error("Authenticated GitHub review-request discovery is unavailable");
      const pullRequests = await gateway.listReviewRequestedPullRequests({
        owner: repository.owner,
        repo: repository.name,
      });
      const requested: {
        readonly pr: (typeof pullRequests)[number];
        readonly requestedAt: string | undefined;
        readonly description?: ReturnType<typeof createDescriptionObservationV1>;
      }[] = [];
      let next = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          const index = next++;
          const pr = pullRequests[index];
          if (pr === undefined) return;
          const current = await gateway.getPullRequest({
            owner: repository.owner,
            repo: repository.name,
            number: pr.number,
          });
          options.repositories.recordPullRequestAuthor(repository.id, pr.number, current.authorLogin);
          const exactOpen =
            current.state.toUpperCase() === "OPEN" &&
            !current.isDraft &&
            current.headRefOid.toLowerCase() === pr.headSha.toLowerCase() &&
            current.baseRefOid.toLowerCase() === pr.baseSha.toLowerCase();
          const description =
            typeof current.title === "string" && typeof current.body === "string"
              ? createDescriptionObservationV1({ title: current.title, body: current.body })
              : undefined;
          const decision = exactOpen
            ? await reviewRequestDecision(repository, pr.number, pullRequests, pr.headSha)
            : undefined;
          requested.push({
            pr,
            requestedAt: decision?.kind === "requested" ? decision.requestEpoch : undefined,
            ...(description === undefined ? {} : { description }),
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, pullRequests.length) }, () => worker()));
      return requested
        .filter(({ requestedAt }) => requestedAt !== undefined)
        .map(({ pr, requestedAt, description }) => ({
          repositoryId: repository.id,
          pullRequestNumber: pr.number,
          headSha: pr.headSha,
          status: "PENDING" as const,
          ...(requestedAt === undefined ? {} : { reviewRequestAt: requestedAt }),
          baseSha: pr.baseSha,
          reviewConfigId: storedReviewConfigId(repository),
          policyDigest,
          ...(description === undefined
            ? {}
            : {
                snapshotKey: makeDescriptionSnapshotKey({
                  repositoryId: repository.id,
                  pullRequestNumber: pr.number,
                  headSha: pr.headSha,
                  baseSha: pr.baseSha,
                  observedDescriptionDigest: description.observedDescriptionDigest,
                }),
                observedDescriptionDigest: description.observedDescriptionDigest,
                projectionDigest: description.projection.projectionDigest,
                intentProjection: description.projection,
              }),
        }));
    },
    diagnose: ({ component, error }) =>
      new StructuredLogger().error("production daemon worker failed", { component, error }),
  };
}

function normalizedCiFingerprint(
  repository: Pick<RepositoryConfig, "requiredCiChecks">,
  headSha: string,
  baseSha: string,
  checks: readonly {
    readonly name: string;
    readonly state: string;
    readonly bucket: string;
    readonly running?: boolean;
    readonly link: string | null;
    readonly needsHuman?: boolean;
  }[],
): string {
  const required = [...(repository.requiredCiChecks ?? [])].sort();
  const requiredSet = new Set(required);
  const evidence = checks
    .filter((check) => !isNeedsHuman(check) && (required.length === 0 || requiredSet.has(check.name)))
    .map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, running: check.running === true }))
    .sort((left, right) => canonicalizeJson(left).localeCompare(canonicalizeJson(right)));
  return sha256Hex(
    canonicalizeJson({
      headSha: headSha.toLowerCase(),
      baseSha: baseSha.toLowerCase(),
      requiredChecks: required,
      evidence,
    }),
  );
}
