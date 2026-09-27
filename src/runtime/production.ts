import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

import { join, resolve } from "node:path";
import type { ControlPlaneRuntime } from "../cli/daemon/lifecycle.js";
import type { ReviewWorkerRuntime } from "../cli/daemon/review-worker.js";
import { policyReviewConfigId } from "../cli/policy-identity.js";
import { resolveGjcPreset } from "../config/gjc-preset.js";
import { loadConfigFile } from "../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../config/types.js";
import { canonicalizeJson, canonicalJsonSha256, type JsonValue, sha256Hex } from "../contracts/canonical.js";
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
import type { ControllerWorktreeCustodyIdentity } from "../storage/controller-worktree-custody.js";
import { makeDescriptionSnapshotKey, type ReviewCompletion } from "../storage/repository-types.js";
import type { CiObservation } from "../workers/ci-gate.js";
import { publishReview, type PublicationOutcome } from "../workers/publication.js";
import { PublicationFailure, reconcilePublishedVerdict } from "../github-user/publisher.js";
import {
  buildQualityPublicationBody,
  type PublishedQualityAuthority,
  type QualityProductionAdmission,
} from "../review/review-publication-authority.js";
import { createFrozenReviewCorpus } from "../review/frozen-corpus.js";
import type { runQualityTestReview } from "./quality-test-runner.js";
import type { openReviewProfileHost } from "./review-profile-host.js";
import {
  ControllerWorktreeExistsError,
  controllerWorktreeMarker,
  createControllerWorktree,
  hasExpectedControllerWorktreeMarker,
  reclaimAuthorizedControllerWorktree,
} from "./gjc-controller-worktree.js";
import {
  bunCommandRunner,
  ciAuthorizationFingerprint,
  ciProofPassed,
  ciStatus,
  githubHost,
  isNeedsHuman,
  isReviewGeneratedCheck,
  required,
  storedReviewConfigId,
} from "./production-command.js";
import {
  GJC_QUALITY_REVIEW_PROMPT_DIGEST,
  gjcReviewPolicyDigest,
  isCommentReviewCompletion,
} from "./gjc-review-session.js";

export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";

async function privateModelsYaml(path: string): Promise<string> {
  if ((await realpath(path)) !== resolve(path)) throw new Error("Model configuration cannot be a symbolic link");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 4 * 1024 * 1024
    )
      throw new Error("Model configuration must be a bounded private owned file");
    const yaml = await file.readFile("utf8");
    if (Buffer.byteLength(yaml) > 4 * 1024 * 1024) throw new Error("Model configuration exceeds its byte limit");
    return yaml;
  } finally {
    await file.close();
  }
}

/** Only fresh host-created temporary state; never a caller's source or model configuration. */
async function removeQualityPreparation(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path)) await removeQualityPreparation(join(path, entry));
  }
  await rm(path, { recursive: true, force: true });
}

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
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly metrics?: ControlPlaneMetrics;
  /** Supplied only by the host's complete deployed-tree inventory verifier. No ambient fallback. */
  readonly verifiedRuntimeDigest?: string;
  /** Hermetic integration seams; production uses the concrete defaults. */
  readonly seams?: Readonly<{
    readonly gateway?: GhGateway;
    readonly runQualityReview?: typeof runQualityTestReview;
    readonly createFrozenCorpus?: typeof createFrozenReviewCorpus;
    readonly openProfileHost?: typeof openReviewProfileHost;
    readonly publishReview?: typeof publishReview;
    readonly createWorktree?: typeof createControllerWorktree;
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
  /** A manual request bypasses assignment, not an already effective exact-head review. */
  const manualReviewRequestIsCurrent = async (
    repository: Pick<RepositoryConfig, "owner" | "name">,
    pullRequestNumber: number,
    headSha: string,
    requestEpoch: string | undefined,
    expectedViewer: string,
    commentReviewAllowed: boolean,
  ): Promise<boolean> => {
    const requestedAt = requestEpoch === undefined ? Number.NaN : Date.parse(requestEpoch);
    if (!Number.isFinite(requestedAt)) throw new Error("Manual review requires its original valid request timestamp");
    if (!gateway.getPullRequestReviews) throw new Error("Manual review requires authenticated review history");
    const identity = await gateway.verifyUser(expectedViewer);
    if (identity.login.toLowerCase() !== expectedViewer.toLowerCase())
      throw new Error("Manual review viewer changed during review-history observation");
    const exact = (
      await gateway.getPullRequestReviews({ owner: repository.owner, repo: repository.name, number: pullRequestNumber })
    ).filter(
      (review) =>
        review.login.toLowerCase() === identity.login.toLowerCase() &&
        review.commitId.toLowerCase() === headSha.toLowerCase(),
    );
    if (
      exact.some(
        (review) =>
          !["APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED", "PENDING"].includes(review.state) ||
          (review.state !== "PENDING" && !Number.isFinite(Date.parse(review.submittedAt))),
      )
    )
      throw new Error("Manual review history has an invalid state or submitted timestamp");
    const latest = exact
      .filter(
        (review) =>
          ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state) ||
          (commentReviewAllowed && isCommentReviewCompletion(review)),
      )
      .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt) || right.id - left.id)[0];
    // Match operator retry: GitHub second precision cannot distinguish a same-second later request.
    return (
      latest === undefined ||
      latest.state === "DISMISSED" ||
      Date.parse(latest.submittedAt) < Math.floor(requestedAt / 1_000) * 1_000
    );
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
    const workspaceRoot = required(environment, "PARANG_WORKSPACE_ROOT");
    let stopped = false;
    const materializeQualityPublication = (authority: PublishedQualityAuthority) =>
      options.repositories.materializePublicationIntentV2({
        ...authority.identity,
        body: buildQualityPublicationBody(authority),
        sourceQualityRunId: authority.qualityRunId,
        sourceSealDigest: authority.sealDigest,
        sourceAuthority: authority,
      });
    const publishSealedQuality = async (
      selected: PublishedQualityAuthority,
      admission: QualityProductionAdmission,
      guard: { check(): void; allowed(): boolean; expectedDraft?: boolean },
    ): Promise<PublicationOutcome> => {
      const store = options.repositories.getQualityReviewStore();
      const repository = options.repositories.getEnabledRepository(selected.identity.repositoryId);
      if (!repository) return { kind: "stale", code: "review_config_changed" };
      const reviewRef = { owner: repository.owner, repo: repository.name, number: selected.identity.pullRequestNumber };
      let stale: Extract<PublicationOutcome, { kind: "stale" }>["code"] | undefined;
      const preflight = async (): Promise<boolean> => {
        guard.check();
        const reject = (code: NonNullable<typeof stale>) => {
          stale = code;
          return false;
        };
        const liveRepository = options.repositories.getEnabledRepository(selected.identity.repositoryId);
        const liveConfig = options.configPath === undefined ? options.config : await loadConfigFile(options.configPath);
        const configured = liveConfig.repositories.find((item) => item.id === selected.identity.repositoryId);
        if (
          !liveRepository ||
          !configured ||
          configured.enabled === false ||
          liveRepository.reviewConfigId !== selected.identity.reviewConfigId ||
          policyReviewConfigId(configured, liveConfig.providers) !== selected.identity.reviewConfigId ||
          resolveGjcPreset(liveConfig.gjc?.preset) !== admission.requestedPreset ||
          githubHost(liveConfig.providers.github?.apiUrl) !== host
        )
          return reject("review_config_changed");
        if (gjcReviewPolicyDigest() !== selected.identity.policyDigest) return reject("controller_policy_changed");
        const durableAdmission = store.readProductionAdmission(selected.qualityRunId, selected.sealDigest);
        if (
          !durableAdmission ||
          canonicalizeJson(durableAdmission as unknown as JsonValue) !==
            canonicalizeJson(admission as unknown as JsonValue)
        )
          return reject("publication_authority_mismatch");
        const user = await gateway.verifyUser(selected.viewerLogin);
        if (user.login.toLowerCase() !== selected.viewerLogin.toLowerCase())
          return reject("publication_authority_mismatch");
        const observed = await observeCoherentPullRequest(
          liveRepository,
          selected.identity.pullRequestNumber,
          selected.identity.headSha,
        );
        const pr = observed.pullRequest;
        if (pr.headRefOid !== selected.identity.headSha) return reject("head_changed");
        if (pr.baseRefOid !== selected.identity.baseSha) return reject("base_changed");
        if (
          pr.state !== "OPEN" ||
          (pr.isDraft && admission.requestAuthority !== "manual") ||
          (guard.expectedDraft !== undefined && pr.isDraft !== guard.expectedDraft)
        )
          return reject("request_not_active");
        if (
          observed.description.observedDescriptionDigest !== selected.identity.observedDescriptionDigest ||
          observed.description.projection.projectionDigest !== selected.identity.projectionDigest
        )
          return reject("description_changed");
        if (
          admission.requestAuthority !== "manual" &&
          !(await reviewRequestAuthorityIsCurrent(
            liveRepository,
            selected.identity.pullRequestNumber,
            selected.identity.headSha,
            selected.identity.requestEpoch,
          ))
        )
          return reject("request_not_active");
        const checks = observed.checks.filter((check) => !isNeedsHuman(check));
        if (admission.requestAuthority !== "manual" && checks.some((check) => check.running === true))
          return reject("ci_running");
        if (
          admission.requestAuthority !== "manual" &&
          requiresPassedCi(liveRepository) &&
          !ciProofPassed(liveRepository, checks)
        )
          return reject("ci_not_authorized");
        if (
          ciAuthorizationFingerprint(liveRepository, selected.identity.headSha, selected.identity.baseSha, checks) !==
          admission.observedCiFingerprint
        )
          return reject("ci_not_authorized");
        const self = pr.authorLogin.toLowerCase() === user.login.toLowerCase();
        const reason = self
          ? "self_authored"
          : pr.requestedReviewers.some((login) => login.toLowerCase() === user.login.toLowerCase())
            ? undefined
            : "not_requested";
        if (
          (self && liveRepository.commentOnSelfReview === false) ||
          reason !== selected.commentReason ||
          (reason === undefined ? "formal_review" : "comment_review") !== selected.publicationTarget
        )
          return reject("publication_authority_mismatch");
        if (
          admission.requestAuthority === "manual" &&
          !(await manualReviewRequestIsCurrent(
            liveRepository,
            selected.identity.pullRequestNumber,
            selected.identity.headSha,
            admission.manualRequestEpoch,
            selected.viewerLogin,
            selected.publicationTarget === "comment_review",
          ))
        )
          return reject("request_not_active");
        const durable = store.readPublicationAuthority(selected.qualityRunId, selected.sealDigest);
        if (
          !durable ||
          canonicalizeJson(durable as unknown as JsonValue) !== canonicalizeJson(selected as unknown as JsonValue)
        )
          return reject("publication_authority_mismatch");
        guard.check();
        stale = undefined;
        return true;
      };
      return (options.seams?.publishReview ?? publishReview)(selected.identity.verdict, {
        repositories: options.repositories,
        repositoryId: selected.identity.repositoryId,
        gateway,
        channel: "review",
        pr: { ...reviewRef, headSha: selected.identity.headSha },
        body: buildQualityPublicationBody(selected),
        sourceQualityRunId: selected.qualityRunId,
        sourceSealDigest: selected.sealDigest,
        sourceAuthority: selected,
        jobId: selected.owner.jobId,
        jobClaimToken: selected.owner.jobClaimToken,
        evidenceEpoch: selected.identity.evidenceEpoch,
        ...(selected.identity.requestEpoch === undefined ? {} : { requestEpoch: selected.identity.requestEpoch }),
        ...(selected.identity.ciFingerprint === undefined ? {} : { ciFingerprint: selected.identity.ciFingerprint }),
        baseSha: selected.identity.baseSha,
        reviewConfigId: selected.identity.reviewConfigId,
        policyDigest: selected.identity.policyDigest,
        descriptionIdentity: {
          snapshotKey: selected.identity.descriptionSnapshotKey,
          observedDescriptionDigest: selected.identity.observedDescriptionDigest,
          projectionDigest: selected.identity.projectionDigest,
        },
        allowCommentTarget: selected.publicationTarget === "comment_review",
        isCurrent: preflight,
        currentDisposition: async () => stale,
        mutationAllowed: () => !stopped && guard.allowed(),
        verifyMutationTarget: async () => {
          if (!(await preflight()))
            throw new PublicationFailure("preflight", `Publication ${stale ?? "authority"} changed`);
          return selected.publicationTarget;
        },
      });
    };
    const runPublicationCycle = async (): Promise<void> => {
      if (stopped) return;
      const store = options.repositories.getQualityReviewStore();
      options.repositories.purgeQualityPublicationArtifacts();
      store.purgeExpired();
      for (const item of options.repositories.claimPublicationReconciliationWork(25)) {
        let observation: "MATCH" | "NOT_OBSERVED" | "INCONCLUSIVE" = "INCONCLUSIVE";
        try {
          if (stopped) throw new Error("Publication worker stopped");
          const repository = options.repositories
            .listRepositories()
            .find((candidate) => candidate.id === item.repositoryId);
          if (!repository || (repository.githubHost !== undefined && repository.githubHost !== identityHost))
            throw new Error("Reconciliation repository identity is unavailable");
          if (item.publicationTarget !== "formal_review" && item.publicationTarget !== "comment_review")
            throw new Error("Historical publication target is not executable");
          const expectedViewer = item.admittedViewerLogin;
          if (item.channel === "review") {
            if (!expectedViewer || !item.sourceQualityRunId || !item.sourceSealDigest)
              throw new Error("Reconciliation lacks sealed viewer/source binding");
            const source = store.readPublicationAuthority(item.sourceQualityRunId, item.sourceSealDigest);
            if (
              !source ||
              source.publicationTarget !== item.publicationTarget ||
              source.viewerLogin.toLowerCase() !== expectedViewer.toLowerCase() ||
              source.identity.headSha !== item.headSha ||
              source.identity.repositoryId !== item.repositoryId ||
              source.identity.pullRequestNumber !== item.pullRequestNumber ||
              source.identity.verdict !== item.verdict ||
              buildQualityPublicationBody(source) !== item.body
            )
              throw new Error("Reconciliation differs from sealed source");
          }
          const admitted = await gateway.verifyUser(expectedViewer);
          if (expectedViewer && admitted.login.toLowerCase() !== expectedViewer.toLowerCase())
            throw new Error("Reconciliation viewer changed");
          const boundViewer = expectedViewer ?? admitted.login;
          const readOnlyGateway = {
            async verifyUser() {
              const current = await gateway.verifyUser(boundViewer);
              if (current.login.toLowerCase() !== boundViewer.toLowerCase())
                throw new Error("Reconciliation viewer changed");
              return current;
            },
            run: (args: readonly string[]) => {
              if (stopped || args[0] !== "api" || args[args.indexOf("--method") + 1] !== "GET")
                throw new Error("Reconciliation only permits GET");
              return gateway.run(args);
            },
          } as GhGateway;
          const reconciled = await reconcilePublishedVerdict(
            readOnlyGateway,
            item.publicationTarget,
            item.verdict,
            { owner: repository.owner, repo: repository.name, number: item.pullRequestNumber, headSha: item.headSha },
            item.body,
          );
          observation = reconciled.kind;
        } catch (error) {
          new StructuredLogger().error("publication reconciliation observation failed", {
            component: "publication_reconciliation",
            error,
            actionId: item.actionId,
          });
        }
        const reconciled = options.repositories.applyPublicationReconciliationObservation({
          reconciliationToken: item.reconciliationToken,
          actionId: item.actionId,
          intentId: item.intentId,
          identityDigest: item.identityDigest,
          publicationTarget: item.publicationTarget,
          observation,
        });
        options.metrics?.publicationReconciliation(
          reconciled === "confirmed" ? "confirmed" : reconciled === "absent" ? "absent" : "ambiguous",
        );
      }
      if (stopped) return;
      options.repositories.recoverQualityPublicationWork();
      for (const item of options.repositories.claimReadyPublicationWork(25)) {
        if (stopped) return;
        try {
          const admission = store.readProductionAdmission(
            item.sourceAuthority.qualityRunId,
            item.sourceAuthority.sealDigest,
          );
          if (!admission) throw new Error("Ready publication has no retained production admission");
          const state = options.repositories.getQualityPublicationState(
            item.sourceAuthority.qualityRunId,
            item.sourceAuthority.sealDigest,
          );
          if (
            !state ||
            state.intentId !== item.intentId ||
            state.actionId !== item.actionId ||
            !["PENDING", "DEFERRED"].includes(state.state)
          )
            continue;
          const outcome = await publishSealedQuality(item.sourceAuthority, admission, {
            check() {
              if (stopped) throw new Error("Publication worker stopped");
            },
            allowed: () => !stopped,
          });
          if (outcome.kind === "stale")
            options.repositories.retireQualityPublicationWork(
              item.sourceAuthority.qualityRunId,
              item.sourceAuthority.sealDigest,
              outcome.code,
            );
        } catch (error) {
          new StructuredLogger().error("publication-only retry failed", {
            component: "publication_pending",
            error,
            actionId: item.actionId,
          });
        }
      }
    };
    const executeGjcReview = async (
      job: import("../storage/repositories.js").ReviewJob,
    ): Promise<import("../workers/scheduler.js").ReviewExecution> => {
      let preset = resolveGjcPreset(options.config.gjc?.preset);
      const detailFailure = (
        code: string,
        reason: string,
        kind: ReviewCompletion["kind"],
        extra: Record<string, JsonValue> = {},
      ) => {
        const detail = { phase: "controller", code, reason, preset, ...extra } as const;
        return { detail, completion: executionCompletion(job, kind, code, detail, "none", "controller") };
      };
      let worktreeName: string | undefined;
      let worktree: Awaited<ReturnType<typeof createControllerWorktree>> | undefined;
      let custodyIdentity: ControllerWorktreeCustodyIdentity | undefined;
      const worktreeCustody = options.repositories.controllerWorktrees;
      let preparation: string | undefined;
      let modelHost: Awaited<ReturnType<typeof openReviewProfileHost>> | undefined;
      let authority: PublishedQualityAuthority | undefined;
      let analysisRunId: string | undefined;
      let analysisSealDigest: string | undefined;
      let claimStartedAt: number | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadlineAborter = new AbortController();
      const jobSignal = activeJobAborters.get(job.id)?.signal;
      const signal = jobSignal ? AbortSignal.any([jobSignal, deadlineAborter.signal]) : deadlineAborter.signal;
      const checkoutExists = async (path: string): Promise<boolean> => {
        try {
          await lstat(path);
          return true;
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
          throw error;
        }
      };
      const cleanupWorktree = async () => {
        if (!custodyIdentity || !worktree) return;
        const authorized = worktreeCustody.claimOwnerCleanup(custodyIdentity);
        if (!authorized) throw new Error("Review worktree owner cleanup was not authorized");
        try {
          if (options.repositories.getQualityReviewClaim(job).startedAt !== claimStartedAt)
            throw new Error("Review worktree cleanup lost its running claim");
          // The test seam is deliberately not a production filesystem authority.
          const seamCleanup =
            options.seams?.createWorktree && "cleanup" in worktree
              ? (worktree.cleanup as () => Promise<void>)
              : undefined;
          let result: "removed" | "gone" | "refused";
          if (seamCleanup) {
            await seamCleanup();
            result = "removed";
          } else {
            result = await reclaimAuthorizedControllerWorktree(authorized);
          }
          if (options.repositories.getQualityReviewClaim(job).startedAt !== claimStartedAt)
            throw new Error("Review worktree cleanup lost its running claim");
          if (result === "refused") throw new Error("Review worktree cleanup refused unsafe checkout");
          if (
            !worktreeCustody.markReclaimed(authorized.workspaceRoot, authorized.checkoutName, authorized.quarantineName)
          )
            throw new Error("Review worktree cleanup custody changed");
          worktree = undefined;
        } catch (error) {
          worktreeCustody.markPreserved(authorized.workspaceRoot, authorized.checkoutName, authorized.quarantineName);
          throw error;
        }
      };
      const cleanup = async () => {
        const errors: unknown[] = [];
        if (modelHost)
          try {
            await modelHost.close();
            modelHost = undefined;
          } catch (error) {
            errors.push(error);
          }
        if (worktree)
          try {
            await cleanupWorktree();
          } catch (error) {
            errors.push(error);
          }
        if (preparation)
          try {
            await removeQualityPreparation(preparation);
            preparation = undefined;
          } catch (error) {
            errors.push(error);
          }
        if (errors.length) throw new Error("Production quality preparation cleanup failed", { cause: errors[0] });
      };
      const execute = async (): Promise<import("../workers/scheduler.js").ReviewExecution> => {
        try {
          const claim = options.repositories.getQualityReviewClaim(job);
          claimStartedAt = claim.startedAt;
          const deadlineMs = claim.startedAt + 60 * 60_000;
          const remaining = deadlineMs - Date.now();
          if (!Number.isSafeInteger(claim.startedAt) || claim.startedAt > Date.now() || remaining <= 0)
            return detailFailure(
              "review_deadline_expired",
              "The original review claim budget is exhausted.",
              "runtime_failure",
            );
          timer = setTimeout(
            () => deadlineAborter.abort(new Error("Original review claim deadline expired")),
            remaining,
          );
          const check = () => {
            signal.throwIfAborted();
            if (Date.now() >= deadlineMs) throw new Error("Original review claim deadline expired");
          };
          const executionConfig =
            options.configPath === undefined ? options.config : await loadConfigFile(options.configPath);
          preset = resolveGjcPreset(executionConfig.gjc?.preset);
          const repository = options.repositories.getEnabledRepository(job.repositoryId);
          const configured = executionConfig.repositories.find((item) => item.id === job.repositoryId);
          if (
            !repository ||
            !configured ||
            configured.enabled === false ||
            repository.reviewConfigId !== job.reviewConfigId ||
            policyReviewConfigId(configured, executionConfig.providers) !== job.reviewConfigId
          )
            return detailFailure("review_config_changed", "Review configuration is no longer current.", "stale_policy");
          if (!job.policyDigest || job.policyDigest !== policyDigest || policyDigest !== gjcReviewPolicyDigest())
            return detailFailure("controller_policy_changed", "Review policy changed after admission.", "stale_policy");
          if (!options.verifiedRuntimeDigest || !/^[a-f0-9]{64}$/.test(options.verifiedRuntimeDigest))
            return detailFailure(
              "runtime_identity_unavailable",
              "A verified deployed execution-tree digest is required.",
              "runtime_failure",
            );
          if (
            !job.claimToken ||
            !job.evidenceEpoch ||
            !job.observedDescriptionDigest ||
            !job.projectionDigest ||
            !["manual", "assignment"].includes(job.requestAuthority ?? "")
          )
            return detailFailure(
              "admission_identity_incomplete",
              "Review claim lacks immutable admission identity.",
              "runtime_failure",
            );
          const reviewRef = { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber };
          const initial = await gateway.getPullRequest(reviewRef);
          const initialCode =
            initial.state !== "OPEN"
              ? "request_not_active"
              : initial.headRefOid !== job.headSha
                ? "head_changed"
                : initial.baseRefOid !== job.baseSha
                  ? "base_changed"
                  : initial.isDraft && job.requestAuthority !== "manual"
                    ? "request_not_active"
                    : undefined;
          if (initialCode)
            return detailFailure(
              initialCode,
              "Pull request is no longer the admitted exact snapshot.",
              initialCode === "head_changed"
                ? "stale_head"
                : initialCode === "base_changed"
                  ? "stale_base"
                  : "stale_request",
            );
          const admittedViewer = await gateway.verifyUser(viewer.login);
          if (admittedViewer.login.toLowerCase() !== viewer.login.toLowerCase())
            return detailFailure(
              "publication_authority_mismatch",
              "Authenticated viewer changed before admission.",
              "stale_request",
            );
          const coherent = await observeCoherentPullRequest(repository, job.pullRequestNumber, job.headSha);
          const current = coherent.pullRequest;
          if (
            current.headRefOid !== job.headSha ||
            current.baseRefOid !== job.baseSha ||
            current.state !== "OPEN" ||
            current.isDraft !== initial.isDraft ||
            current.authorLogin.toLowerCase() !== initial.authorLogin.toLowerCase() ||
            (current.isDraft && job.requestAuthority !== "manual")
          )
            return detailFailure(
              "head_changed",
              "Coherent PR observation differs from the admitted snapshot.",
              "stale_head",
            );
          const selfReview = current.authorLogin.toLowerCase() === admittedViewer.login.toLowerCase();
          if (selfReview && repository.commentOnSelfReview === false)
            return detailFailure("self_review_unpublishable", "Self-review comments are disabled.", "stale_request");
          const commentReason = selfReview
            ? ("self_authored" as const)
            : current.requestedReviewers.some((login) => login.toLowerCase() === admittedViewer.login.toLowerCase())
              ? undefined
              : ("not_requested" as const);
          const manualRequestEpoch =
            job.requestAuthority === "manual" ? (job.requestEpoch ?? job.requestedAt) : undefined;
          if (
            job.requestAuthority === "manual" &&
            !(await manualReviewRequestIsCurrent(
              repository,
              job.pullRequestNumber,
              job.headSha,
              manualRequestEpoch,
              admittedViewer.login,
              commentReason !== undefined,
            ))
          )
            return detailFailure(
              "request_not_active",
              "This manual request is already answered by an effective exact-head review.",
              "stale_request",
            );
          if (
            job.requestAuthority !== "manual" &&
            !(await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch))
          )
            return detailFailure(
              "request_not_active",
              "The exact-head reviewer assignment is no longer active.",
              "review_request_removed",
            );
          if (
            job.observedDescriptionDigest !== coherent.description.observedDescriptionDigest ||
            job.projectionDigest !== coherent.description.projection.projectionDigest
          )
            return detailFailure(
              "description_changed",
              "Pull request description changed after admission.",
              "stale_request",
            );
          const checks = coherent.checks.filter((check) => !isNeedsHuman(check));
          const ciFingerprint = ciAuthorizationFingerprint(repository, job.headSha, job.baseSha, checks);
          if (job.requestAuthority !== "manual" && checks.some((check) => check.running === true))
            return {
              detail: {
                phase: "controller",
                code: "ci_running",
                reason: "CI is still running for this exact head.",
                preset,
              },
              completion: executionCompletion(
                job,
                "ci_running",
                "ci_running",
                { phase: "controller", code: "ci_running", reason: "CI is still running for this exact head.", preset },
                "defer",
                "controller",
              ),
            };
          if (job.requestAuthority !== "manual" && requiresPassedCi(repository) && !ciProofPassed(repository, checks))
            return detailFailure(
              "ci_not_authorized",
              "Exact-head CI does not satisfy current policy.",
              "stale_request",
            );
          if (
            job.requestAuthority !== "manual" &&
            job.ciFingerprint !== undefined &&
            job.ciFingerprint !== ciFingerprint
          )
            return detailFailure(
              "ci_not_authorized",
              "CI evidence changed after the job was admitted.",
              "stale_request",
            );
          const description = {
            observedDescriptionDigest: coherent.description.observedDescriptionDigest,
            projectionDigest: coherent.description.projection.projectionDigest,
            descriptionSnapshotKey: makeDescriptionSnapshotKey({
              repositoryId: repository.id,
              pullRequestNumber: job.pullRequestNumber,
              headSha: job.headSha,
              baseSha: job.baseSha,
              observedDescriptionDigest: coherent.description.observedDescriptionDigest,
            }),
          };
          check();
          preparation = await mkdtemp(join(tmpdir(), "parang-production-quality-"));
          await chmod(preparation, 0o700);
          const worktreeGeneration = Date.parse(job.requestedAt);
          if (!Number.isSafeInteger(worktreeGeneration) || worktreeGeneration <= 0)
            throw new Error("Invalid review worktree generation");
          worktreeName = `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g${worktreeGeneration}`;
          const durableWorktreePath = resolve(workspaceRoot, worktreeName);
          const marker = controllerWorktreeMarker({
            workspaceRoot,
            checkoutName: worktreeName,
            headSha: job.headSha,
            baseSha: job.baseSha,
          });
          custodyIdentity = {
            workspaceRoot,
            checkoutName: worktreeName,
            jobId: job.id,
            repositoryId: repository.id,
            pullRequestNumber: job.pullRequestNumber,
            headSha: job.headSha,
            baseSha: job.baseSha,
            markerDigest: marker.digest,
            claimToken: job.claimToken,
            evidenceEpoch: job.evidenceEpoch,
          };
          const priorCustody = worktreeCustody.reserve(custodyIdentity);
          if (await checkoutExists(durableWorktreePath)) {
            if (priorCustody !== "materialized") {
              if (!worktreeCustody.preserveOccupied(custodyIdentity))
                throw new Error("Occupied review worktree custody changed");
              throw new Error("Existing review worktree has no prior host materialization");
            }
            const authorized = worktreeCustody.claimOwnerCleanup(custodyIdentity);
            if (!authorized) throw new Error("Existing review worktree has no owner cleanup authority");
            try {
              if (options.repositories.getQualityReviewClaim(job).startedAt !== claim.startedAt)
                throw new Error("Existing review worktree lost its running claim");
              if ((await reclaimAuthorizedControllerWorktree(authorized)) === "refused")
                throw new Error("Existing review worktree could not be safely reclaimed");
              if (
                !worktreeCustody.markReclaimed(
                  authorized.workspaceRoot,
                  authorized.checkoutName,
                  authorized.quarantineName,
                )
              )
                throw new Error("Existing review worktree custody changed");
            } catch (error) {
              worktreeCustody.markPreserved(
                authorized.workspaceRoot,
                authorized.checkoutName,
                authorized.quarantineName,
              );
              throw error;
            }
            // This generation is tombstoned even after successful reaping; retry with a new identity.
            throw new Error("Existing review worktree generation was reclaimed; retry with a new generation");
          }
          if (!worktreeCustody.beginMaterialization(custodyIdentity))
            throw new Error("Review worktree materialization lost its claim");
          const preparationRunner: CommandRunner = (request) => {
            check();
            return runner({ ...request, signal, deadlineMs });
          };
          try {
            worktree = await (options.seams?.createWorktree ?? createControllerWorktree)({
              workspaceRoot,
              repository: { owner: repository.owner, name: repository.name },
              pullRequestNumber: job.pullRequestNumber,
              generation: worktreeGeneration,
              headSha: job.headSha,
              baseSha: job.baseSha,
              runner: preparationRunner,
              credential,
            });
            if (
              (!options.seams?.createWorktree && worktree.path !== durableWorktreePath) ||
              (!options.seams?.createWorktree &&
                !(await hasExpectedControllerWorktreeMarker({
                  path: durableWorktreePath,
                  markerText: marker.text,
                  markerDigest: marker.digest,
                })))
            )
              throw new Error("Prepared review worktree lacks its exact custody marker");
            if (!worktreeCustody.markMaterialized(custodyIdentity))
              throw new Error("Prepared review worktree lost its custody claim");
          } catch (error) {
            if (
              error instanceof ControllerWorktreeExistsError ||
              (error instanceof Error && "code" in error && error.code === "EEXIST")
            ) {
              if (!worktreeCustody.preserveOccupied(custodyIdentity))
                throw new Error("Occupied review worktree custody changed", { cause: error });
              worktree = undefined;
              throw error;
            }
            // A checkout or unknown filesystem state is never classified as absent.
            const exists = await checkoutExists(durableWorktreePath).catch(() => true);
            if (!worktreeCustody.markMaterializationFailed(custodyIdentity, exists))
              worktreeCustody.preserveIncomplete(workspaceRoot, worktreeName);
            worktree = undefined;
            throw error;
          }
          check();
          const git = async (args: readonly string[]) => {
            const result = await preparationRunner({
              command: "/usr/bin/git",
              args: [
                "--no-pager",
                "--no-replace-objects",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                ...args,
              ],
              cwd: worktree!.path,
              env: {
                PATH: "/usr/bin:/bin",
                HOME: "/dev/null",
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_SYSTEM: "/dev/null",
                GIT_ATTR_NOSYSTEM: "1",
                GIT_OPTIONAL_LOCKS: "0",
                GIT_NO_REPLACE_OBJECTS: "1",
                GIT_NO_LAZY_FETCH: "1",
                GIT_TERMINAL_PROMPT: "0",
              },
              maxStdoutBytes: 4096,
            });
            if (result.exitCode !== 0) throw new Error("Exact snapshot Git inspection failed");
            return result.stdout.trim();
          };
          for (const sha of [job.headSha, job.baseSha])
            if ((await git(["rev-parse", "--verify", "--end-of-options", `${sha}^{commit}`])) !== sha)
              throw new Error("Prepared checkout differs from admitted commit");
          const mergeBaseSha = await git(["merge-base", "--", job.baseSha, job.headSha]);
          if (!/^[a-f0-9]{40}$/.test(mergeBaseSha)) throw new Error("Exact snapshot merge base is unavailable");
          if (typeof current.title !== "string" || typeof current.body !== "string")
            throw new Error("Complete host-observed PR title and body are required");
          const corpus = await (options.seams?.createFrozenCorpus ?? createFrozenReviewCorpus)({
            sourceRepository: worktree.path,
            destinationDirectory: preparation,
            repositoryId: repository.id,
            headSha: job.headSha,
            baseSha: job.baseSha,
            mergeBaseSha,
            pullRequest: {
              number: job.pullRequestNumber,
              title: current.title,
              body: current.body,
              observedDescriptionDigest: coherent.description.observedDescriptionDigest,
              projectionDigest: coherent.description.projection.projectionDigest,
              intentProjection: coherent.description.projection as unknown as JsonValue,
            },
            ci: { head: job.headSha, checks: JSON.parse(JSON.stringify(coherent.checks)) as JsonValue[] },
            signal,
            deadlineMs,
          });
          await cleanupWorktree();
          check();
          const yaml = await privateModelsYaml(join(required(environment, "PARANG_GJC_AGENT_DIR"), "models.yml"));
          const openHost =
            options.seams?.openProfileHost ?? (await import("./review-profile-host.js")).openReviewProfileHost;
          modelHost = await openHost(preparation, yaml, preset);
          check();
          const admission: QualityProductionAdmission = {
            jobId: job.id,
            jobClaimToken: job.claimToken,
            evidenceEpoch: job.evidenceEpoch,
            requestAuthority: job.requestAuthority!,
            ...(manualRequestEpoch === undefined ? {} : { manualRequestEpoch }),
            reviewConfigId: job.reviewConfigId,
            policyDigest,
            description,
            admittedViewerLogin: admittedViewer.login,
            publicationTarget: commentReason === undefined ? "formal_review" : "comment_review",
            ...(commentReason === undefined ? {} : { commentReason }),
            ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
            ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
            observedCiFingerprint: ciFingerprint,
            requestedPreset: preset,
            profileDigest: canonicalJsonSha256(JSON.parse(JSON.stringify(modelHost.profiles))),
            runtimeDigest: options.verifiedRuntimeDigest,
            promptDigest: GJC_QUALITY_REVIEW_PROMPT_DIGEST,
            claimStartedAt: claim.startedAt,
          };
          options.metrics?.preset(preset);
          const store = options.repositories.getQualityReviewStore();
          const review =
            options.seams?.runQualityReview ?? (await import("./quality-test-runner.js")).runQualityTestReview;
          const host = modelHost;
          const reviewed = await review({
            store,
            mode: "improved",
            corpus,
            prNumber: job.pullRequestNumber,
            scope: ["entire admitted PR and all affected consumers"],
            models: host.models,
            defaultModel: host.defaultModel,
            preset,
            profiles: host.profiles,
            invoke: host.invoke,
            closeModelHost: cleanup,
            productionAdmission: admission,
            preparationStartedAt: claim.startedAt,
            signal,
          });
          analysisRunId = reviewed.run.runId;
          if (reviewed.run.status !== "RUNNING" && reviewed.run.terminalAt !== null && reviewed.run.usage)
            options.metrics?.qualityRun(
              reviewed.run.status,
              reviewed.run.terminalAt - reviewed.run.startedAt,
              reviewed.run.repairCount,
              reviewed.run.usage,
            );
          if (!reviewed.result)
            return detailFailure(
              "quality_review_incomplete",
              reviewed.run.reason ?? "Quality review did not seal.",
              "runtime_failure",
              { qualityRunId: analysisRunId },
            );
          analysisSealDigest = reviewed.result.digest;
          authority = store.readPublicationAuthority(reviewed.run.runId, reviewed.result.digest) ?? undefined;
          if (!authority) throw new Error("Sealed review has no production publication authority");
          try {
            if (options.repositories.getQualityReviewClaim(job).startedAt !== claim.startedAt)
              throw new Error("Claim changed");
          } catch {
            return detailFailure(
              "request_not_active",
              "The original review claim was revoked before publication.",
              "stale_request",
              { qualityRunId: analysisRunId },
            );
          }
          materializeQualityPublication(authority);
          await cleanup();
          const selected = authority;
          const outcome = await publishSealedQuality(selected, admission, {
            check() {
              check();
              if (options.repositories.getQualityReviewClaim(job).startedAt !== claim.startedAt)
                throw new Error("Review claim changed");
            },
            allowed: () => !signal.aborted && Date.now() < deadlineMs,
            expectedDraft: current.isDraft,
          });
          const detail = {
            phase: "publication",
            code: outcome.code,
            preset,
            qualityRunId: selected.qualityRunId,
            sealDigest: selected.sealDigest,
            publicationTarget: selected.publicationTarget,
            ...(outcome.detail === undefined ? {} : { publicationDetail: outcome.detail }),
          } as const;
          const durable = options.repositories.getQualityPublicationState(selected.qualityRunId, selected.sealDigest);
          if (durable?.state === "CONFIRMED")
            return {
              verdict: selected.identity.verdict,
              detail,
              completion: executionCompletion(
                job,
                "completed_publication",
                "publication_confirmed",
                detail,
                "none",
                "publication",
              ),
            };
          if (durable && ["POST_FENCED", "AMBIGUOUS", "RECONCILING"].includes(durable.state))
            return {
              detail,
              completion: executionCompletion(
                job,
                "publication_reconciliation",
                "publication_ambiguous",
                detail,
                "publication",
                "publication",
              ),
            };
          if (durable && ["ABSENT", "RELEASED"].includes(durable.state))
            return {
              detail,
              completion: executionCompletion(
                job,
                "stale_request",
                "publication_authority_mismatch",
                detail,
                "none",
                "publication",
              ),
            };
          if (outcome.kind === "stale") {
            options.repositories.retireQualityPublicationWork(selected.qualityRunId, selected.sealDigest, outcome.code);
            return {
              detail,
              completion: executionCompletion(job, "stale_request", outcome.code, detail, "none", "publication"),
            };
          }
          if (outcome.kind === "deferred" || (durable && ["PENDING", "DEFERRED", "RESERVED"].includes(durable.state)))
            return {
              detail,
              completion: executionCompletion(
                job,
                "publication_reconciliation",
                "publication_pending",
                detail,
                "publication",
                "publication",
              ),
            };
          throw new Error("Publication outcome lacks matching durable confirmation or reconciliation authority");
        } catch (error) {
          if (analysisRunId && analysisSealDigest) {
            const detail = { qualityRunId: analysisRunId, sealDigest: analysisSealDigest };
            let durable: ReturnType<Repositories["getQualityPublicationState"]> = null;
            try {
              durable = options.repositories.getQualityPublicationState(analysisRunId, analysisSealDigest);
            } catch {
              /* No durable proof means no completion claim. */
            }
            if (durable?.state === "CONFIRMED" && authority)
              return {
                verdict: authority.identity.verdict,
                detail,
                completion: executionCompletion(
                  job,
                  "completed_publication",
                  "publication_confirmed",
                  detail,
                  "none",
                  "publication",
                ),
              };
            if (
              (durable &&
                ["POST_FENCED", "AMBIGUOUS", "RECONCILING", "PENDING", "DEFERRED", "RESERVED"].includes(
                  durable.state,
                )) ||
              (!durable && (isTransientGhError(error) || classifyGhError(error) !== undefined))
            ) {
              const code =
                durable && ["POST_FENCED", "AMBIGUOUS", "RECONCILING"].includes(durable.state)
                  ? "publication_ambiguous"
                  : "publication_pending";
              const pending = {
                ...detail,
                ...(durable ? { intentId: durable.intentId, actionId: durable.actionId } : {}),
              };
              return {
                detail: pending,
                completion: executionCompletion(
                  job,
                  "publication_reconciliation",
                  code,
                  pending,
                  "publication",
                  "publication",
                ),
              };
            }
            return detailFailure(
              "sealed_publication_failed",
              "Sealed review was retained without recoverable active publication authority.",
              "runtime_failure",
              detail,
            );
          }
          if (jobSignal?.aborted)
            return detailFailure("claim_cancelled", "Review job was cancelled.", "claim_cancelled");
          const reason = (error instanceof Error ? error.message : "Quality review failed")
            .replace(/[\x00-\x1f\x7f]/g, " ")
            .slice(0, 1024);
          return detailFailure(
            deadlineAborter.signal.aborted ? "review_deadline_expired" : "quality_runtime_failed",
            reason,
            "runtime_failure",
            analysisRunId ? { qualityRunId: analysisRunId } : {},
          );
        }
      };
      const outcome = await execute();
      let cleanupFailure: unknown;
      try {
        await cleanup();
      } catch (error) {
        cleanupFailure = error;
      }
      clearTimeout(timer);
      if (cleanupFailure) {
        new StructuredLogger().error("quality review cleanup failed", {
          component: "review_worktree_cleanup",
          error: cleanupFailure,
          jobId: job.id,
        });
        return detailFailure(
          "quality_cleanup_failed",
          "Host preparation cleanup did not settle.",
          "runtime_failure",
          analysisRunId ? { qualityRunId: analysisRunId } : {},
        );
      }
      return outcome;
    };
    return {
      rateLimitGate: startupGate,
      runPublicationCycle,
      async stopReviewRuntime(): Promise<void> {
        stopped = true;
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
