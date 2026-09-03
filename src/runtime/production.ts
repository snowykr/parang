import { existsSync, readFileSync } from "node:fs";

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { controllerPolicyDigestV1 } from "../../contracts/review-controller-v1/contract.js";
import type { RetryReviewRequestResult } from "../cli/daemon/lifecycle.js";
import type { DaemonRuntime } from "../cli/main.js";
import { DEFAULT_GJC_PRESET } from "../config/gjc-preset.js";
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
import { createDescriptionObservationV1 } from "../github-user/pr-intent.js";
import { type MutationTarget, reconcilePublishedVerdict } from "../github-user/publisher.js";
import { classifyGhError, isTransientGhError, RateLimitGate } from "../github-user/rate-limit.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { StructuredLogger } from "../observability/logger.js";
import type { ControlPlaneMetrics } from "../observability/metrics.js";
import { preflightGjcReviewSeccompInstallation } from "../providers/gjc-review-seccomp.js";
import { GJC_REVIEW_TREE_PROTOCOL_BINDING_V2 } from "../providers/gjc-review-tree-protocol.js";
import { renderCiFailureReview, renderFormalReview } from "../review/renderer.js";

import type {
  CompletedReviewObservation,
  CompletedReviewState,
  Repositories,
  RetryableFailedJob,
} from "../storage/repositories.js";
import {
  descriptionIdentityIsCurrent,
  type LegacyPublicationStaleCandidate,
  type LegacyPublicationStaleRemoteDecision,
  makeDescriptionSnapshotKey,
  type PublicationDescriptionIdentityInput,
  type PublicationIntentV2Identity,
  type PublicationReconciliationWorkItem,
  publicationMarkerV2,
  REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
  REVIEW_TREE_LANE_MAX_ATTEMPTS_V2,
  REVIEW_TREE_LANES_V2,
  type ReviewCompletion,
  reviewTreeAuthorityDigestV2,
} from "../storage/repository-types.js";
import {
  deriveFinalVerdictV1,
  REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_DIGEST_V1,
  reviewFinalEvidenceDigestV2,
} from "../storage/repository-work.js";
import type { CiObservation } from "../workers/ci-gate.js";
import { type PublicationSourceAuthorityV1, publishReview } from "../workers/publication.js";
import { createControllerWorktree, reclaimControllerWorktree } from "./gjc-controller-worktree.js";
import { materializeExactHeadSnapshot } from "./gjc-exact-head-snapshot.js";
import { MAX_REVIEW_FACT_DIFF_BYTES_V1 } from "./gjc-lane-broker.js";
import { LANE_REVIEW_PROMPT_DIGEST } from "./gjc-lane-prompt.js";
import {
  buildGjcProductionTreeWorkerBundle,
  GJC_PRODUCTION_TREE_LAUNCHER_IMPLEMENTATION_DIGEST_V1,
  type GjcHostModelTransport,
  reclaimTerminalGjcSdkState,
  runGjcProductionTree,
} from "./gjc-production-tree-launcher.js";
import { WRAP_UP_PROMPT_DIGEST } from "./gjc-review-master-prompt.js";
import {
  REVIEW_SESSION_WORKER_AUTHORITY_DIGEST,
  REVIEW_SESSION_WORKER_TOOL_SCHEMA_DIGEST,
} from "./gjc-review-tree-worker.js";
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

export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";

export const GJC_REVIEW_TREE_CONTROLLER_IMPLEMENTATION_DIGEST_V1 = sha256Hex(
  readFileSync(fileURLToPath(import.meta.url), "utf8"),
);
// A resumed tree performs the same bounded evidence traversal and adjudication
// as an initial tree. Giving repair only five minutes caused healthy large-PR
// reviews to be killed and restarted while the normal tree budget is 30 minutes.
export const GJC_NATIVE_REPAIR_TIMEOUT_MS_V1 = 1_800_000;
export const GJC_REVIEW_TREE_EXECUTION_AUTHORITY_DIGEST_V13 = sha256Hex(
  canonicalizeJson({
    workerAuthorityDigest: REVIEW_SESSION_WORKER_AUTHORITY_DIGEST,
    durableSemanticAuthorityDigest: REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_DIGEST_V1,
    controllerImplementationDigest: GJC_REVIEW_TREE_CONTROLLER_IMPLEMENTATION_DIGEST_V1,
    launcherImplementationDigest: GJC_PRODUCTION_TREE_LAUNCHER_IMPLEMENTATION_DIGEST_V1,
    laneMaxAttempts: REVIEW_TREE_LANE_MAX_ATTEMPTS_V2,
    adjudicationMaxAttempts: REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
    repairTimeoutMs: GJC_NATIVE_REPAIR_TIMEOUT_MS_V1,
    custodySchedulerVersion: "native-custody-scheduler-v6",
  }),
);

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
  readonly repositories: Repositories;
  readonly runner?: CommandRunner;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Host-owned resolved model/auth transport. It is never exposed to the tree sandbox. */
  readonly modelTransport?: GjcHostModelTransport;
  readonly metrics?: ControlPlaneMetrics;
  /** Hermetic integration seams; production uses the concrete defaults. */
  readonly seams?: Readonly<{
    readonly gateway?: GhGateway;
    /** Hermetic native tree launcher seam; production uses runGjcProductionTree. */
    readonly launchTree?: typeof runGjcProductionTree;
    readonly createWorktree?: typeof createControllerWorktree;
    readonly materializeSnapshot?: typeof materializeExactHeadSnapshot;
  }>;
}

function currentEngineBindingDigest(repositories: Repositories, hostPolicyBundleDigest: string): string {
  const digest = (value: JsonValue): string => sha256Hex(canonicalizeJson(value));
  return (
    repositories as Repositories & {
      insertOrGetReviewEngineBindingComponentsV1(components: Record<string, string>): string;
    }
  ).insertOrGetReviewEngineBindingComponentsV1({
    lanePromptDigest: LANE_REVIEW_PROMPT_DIGEST,
    masterSystemPromptDigest: WRAP_UP_PROMPT_DIGEST,
    masterTaskPromptDigest: WRAP_UP_PROMPT_DIGEST,
    masterAdjudicationPromptDigest: WRAP_UP_PROMPT_DIGEST,
    workerToolSchemaDigest: REVIEW_SESSION_WORKER_TOOL_SCHEMA_DIGEST,
    brokerFrameSchemaDigest: digest(GJC_REVIEW_TREE_PROTOCOL_BINDING_V2 as unknown as JsonValue),
    hostPolicyBundleDigest,
  });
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
  const assigned = input.requestedPullRequests.find(
    (pullRequest) =>
      pullRequest.number === input.pullRequestNumber &&
      pullRequest.headSha.toLowerCase() === input.headSha.toLowerCase() &&
      pullRequest.requestedReviewers?.some((login) => login.toLowerCase() === viewer) === true,
  );
  if (assigned === undefined) return { kind: "not_requested", reason: "viewer_not_assigned" };
  const viewerRequests = input.requests.filter((request) => request.login.toLowerCase() === viewer);
  if (viewerRequests.length === 0) {
    const currentHeadReviewExists = input.reviews.some(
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
  const currentHeadReviews = input.reviews.filter(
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

/** Creates the production daemon runtime with authenticated GitHub and an isolated native review tree. */
export async function createProductionRuntime(options: ProductionRuntimeOptions): Promise<DaemonRuntime> {
  const environment = options.environment ?? process.env;
  let publicationMutationsEnabled = true;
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
  const activeJobAborters = new Map<string, AbortController>();
  const workerPids = new Set<number>();
  if (options.seams?.launchTree === undefined) {
    preflightGjcReviewSeccompInstallation();
    if (process.platform !== "linux") throw new Error("native review tree production requires Linux");
    const bwrapPath = required(environment, "PARANG_BWRAP_PATH");
    if (Bun.which(bwrapPath) === null) throw new Error(`native review tree sandbox is unavailable: ${bwrapPath}`);
    required(environment, "PARANG_GJC_TREE_WORKER");
  }
  const workspaceRoot = required(environment, "PARANG_WORKSPACE_ROOT");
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
  /** Final publication authority bypasses discovery's short-lived list cache. */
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
  const sealedDescriptionIdentity = (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    baseSha: string | undefined,
    observedDescriptionDigest: string | undefined,
    projectionDigest: string | undefined,
  ): PublicationDescriptionIdentityInput | undefined => {
    if (
      baseSha === undefined ||
      observedDescriptionDigest === undefined ||
      projectionDigest === undefined ||
      !descriptionIdentityIsCurrent({ observedDescriptionDigest, projectionDigest })
    )
      return undefined;
    return {
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId,
        pullRequestNumber,
        headSha,
        baseSha,
        observedDescriptionDigest,
      }),
      observedDescriptionDigest,
      projectionDigest,
    };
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
  /**
   * Establishes the complete host-owned publication tuple and returns the
   * target selected from that same observation. The publisher posts this
   * returned target directly; it must not perform a second target read.
   */
  const verifyMutationTarget = async (
    repository: Pick<RepositoryConfig, "id" | "owner" | "name" | "requirePassedCi" | "requiredCiChecks" | "ciSource">,
    pullRequestNumber: number,
    headSha: string,
    baseSha: string | undefined,
    reviewConfigId: string | undefined,
    reviewPolicyId: string,
    liveClaim: Readonly<{ readonly jobId: string; readonly claimToken: string }> | undefined,
    ownerJobId: string | undefined,
    expectedDescription:
      | Readonly<{ readonly observedDescriptionDigest: string; readonly projectionDigest: string }>
      | undefined,
    expectedRequestEpoch: string | undefined,
    expectedCiFingerprint: string | undefined,
    commentOnSelfReview: boolean,
    allowDraft: boolean,
  ): Promise<MutationTarget> => {
    if (liveClaim !== undefined && !options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken)) {
      throw new Error("Review claim is no longer live");
    }
    const authorityJobId = liveClaim?.jobId ?? ownerJobId;
    const manualAuthority =
      authorityJobId !== undefined && options.repositories.reviewJobRequestAuthority(authorityJobId) === "manual";
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    // Complete every authorization and liveness read before taking the final
    // coherent PR/CI/description observation.  Nothing below that observation
    // may await a remote validation: the returned target is consumed directly
    // by the publisher POST.
    const identity = await gateway.verifyUser();
    if (identity.login.length === 0) throw new Error("GitHub USER identity is empty");
    if (
      !manualAuthority &&
      !(await reviewRequestAuthorityIsCurrent(repository, pullRequestNumber, headSha, expectedRequestEpoch))
    )
      throw new Error("Review request is no longer active or its epoch changed");
    await gateway.preflightFormalReview?.(pr);
    if (
      reviewConfigId !== undefined &&
      options.repositories.getEnabledRepository(repository.id)?.reviewConfigId !== reviewConfigId
    )
      throw new Error("Review configuration changed before publication");
    if (controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) !== reviewPolicyId)
      throw new Error("Controller policy changed before publication");
    if (liveClaim !== undefined && !options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken))
      throw new Error("Review claim is no longer live");
    let current: Awaited<ReturnType<GhGateway["getPullRequest"]>>;
    let checks: readonly PullRequestCheck[];
    let observedDescription: ReturnType<typeof createDescriptionObservationV1> | undefined;
    if (gateway.getCoherentPullRequestObservation !== undefined) {
      const coherent = await gateway.getCoherentPullRequestObservation(pr, headSha, async (target, expectedHeadSha) =>
        observeChecks(repository, target, expectedHeadSha),
      );
      current = coherent.pullRequest;
      checks = coherent.checks;
      observedDescription = coherent.description;
      if (
        current.state !== "OPEN" ||
        (current.isDraft && !manualAuthority) ||
        current.headRefOid.toLowerCase() !== headSha.toLowerCase()
      )
        throw new Error("Pull request changed before publication");
      if (baseSha !== undefined && current.baseRefOid.toLowerCase() !== baseSha.toLowerCase())
        throw new Error("Pull request base changed before publication");
      if (
        expectedDescription !== undefined &&
        (observedDescription.observedDescriptionDigest !== expectedDescription.observedDescriptionDigest ||
          observedDescription.projection.projectionDigest !== expectedDescription.projectionDigest)
      )
        throw new Error("Pull request description changed before publication");
      if (
        (!manualAuthority && checks.some((check) => !isNeedsHuman(check) && check.running === true)) ||
        (!manualAuthority && requiresPassedCi(repository) && !ciProofPassed(repository, checks))
      )
        throw new Error("CI authorization changed before publication");
      if (
        expectedCiFingerprint !== undefined &&
        normalizedCiFingerprint(repository, headSha, current.baseRefOid, checks) !== expectedCiFingerprint
      )
        throw new Error("CI authorization changed before publication");
      const selfAuthored = current.authorLogin.toLowerCase() === identity.login.toLowerCase();
      if (manualAuthority && allowDraft && current.isDraft) return "pr_comment";
      if (selfAuthored && commentOnSelfReview) return "pr_comment";
      return "formal_review";
    }
    // Hermetic gateways without the shared helper still use the same ordering:
    // the reads below are the final coherent tuple observation.
    const before = await gateway.getPullRequest(pr);
    if (typeof before.title !== "string" || typeof before.body !== "string")
      throw new Error("Pull request title and body are required for coherent observation");
    observedDescription = createDescriptionObservationV1({ title: before.title, body: before.body });
    if (before.headRefOid.toLowerCase() !== headSha.toLowerCase())
      throw new Error("Pull request changed before publication");
    checks = await observeChecks(repository, pr, headSha);
    const after = await gateway.getPullRequest(pr);
    if (typeof after.title !== "string" || typeof after.body !== "string")
      throw new Error("Pull request title and body are required for coherent observation");
    if (
      after.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase() ||
      after.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase() ||
      after.state !== before.state ||
      after.isDraft !== before.isDraft
    )
      throw new Error("Pull request changed before publication");
    current = after;
    const confirmedDescription = createDescriptionObservationV1({ title: after.title, body: after.body });
    if (observedDescription.observedDescriptionDigest !== confirmedDescription.observedDescriptionDigest)
      throw new Error("Pull request description changed before publication");
    if (
      current.state !== "OPEN" ||
      (current.isDraft && !manualAuthority) ||
      current.headRefOid.toLowerCase() !== headSha.toLowerCase()
    )
      throw new Error("Pull request changed before publication");
    if (baseSha !== undefined && current.baseRefOid.toLowerCase() !== baseSha.toLowerCase())
      throw new Error("Pull request base changed before publication");
    if (
      expectedDescription !== undefined &&
      (confirmedDescription === undefined ||
        confirmedDescription.observedDescriptionDigest !== expectedDescription.observedDescriptionDigest ||
        confirmedDescription.projection.projectionDigest !== expectedDescription.projectionDigest)
    )
      throw new Error("Pull request description changed before publication");
    if (
      (!manualAuthority && checks.some((check) => !isNeedsHuman(check) && check.running === true)) ||
      (!manualAuthority && requiresPassedCi(repository) && !ciProofPassed(repository, checks))
    )
      throw new Error("CI authorization changed before publication");
    if (
      expectedCiFingerprint !== undefined &&
      normalizedCiFingerprint(repository, headSha, current.baseRefOid, checks) !== expectedCiFingerprint
    )
      throw new Error("CI authorization changed before publication");
    const selfAuthored = current.authorLogin.toLowerCase() === identity.login.toLowerCase();
    if (manualAuthority && allowDraft && current.isDraft) return "pr_comment";
    if (selfAuthored && commentOnSelfReview) return "pr_comment";
    return "formal_review";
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
        const latestRequest = requests
          .filter((request) => request.login.toLowerCase() === viewerLogin)
          .sort((left, right) => Date.parse(right.requestedAt) - Date.parse(left.requestedAt))[0];
        const latestReview = newestReviewOccurrence(
          reviews.filter((review) => review.login.toLowerCase() === viewerLogin),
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
        const coherent = await observeCoherentPullRequest(repository, entry.pullRequestNumber, entry.headSha);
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
        policyDigest: controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET),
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
  const retryReviewJobRequest = async (
    job: RetryableFailedJob,
    repository: RepositoryConfig,
  ): Promise<RetryReviewRequestResult> => {
    if (job.publicationFenced) return "blocked_publication_committed";
    const manualAuthority = options.repositories.reviewJobRequestAuthority(job.id) === "manual";
    const observation = await refreshCi(repository, job.pullRequestNumber, job.headSha, manualAuthority);
    if (
      !observation ||
      observation.headSha.toLowerCase() !== job.headSha.toLowerCase() ||
      observation.baseSha === undefined ||
      (observation.reviewConfigId !== undefined && observation.reviewConfigId !== job.reviewConfigId)
    ) {
      return "blocked_stale";
    }
    if (observation.status === "CANCELLED") return "blocked_stale";
    if (
      !manualAuthority &&
      !(await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch))
    )
      return "blocked_stale";
    const snapshotId = options.repositories.recordCiSnapshot(
      repository.id,
      job.pullRequestNumber,
      job.headSha,
      observation.status,
      observation.sourceUrl,
      observation.running === true,
      observation.ciFingerprint,
    );
    return { status: "requeued", snapshotId, baseSha: observation.baseSha };
  };
  const migrateLegacyPublicationStale = async (
    candidate: LegacyPublicationStaleCandidate,
    repository: RepositoryConfig,
    local: Extract<
      ReturnType<Repositories["classifyLegacyPublicationStaleCandidate"]>,
      { readonly kind: "reconciling" }
    >,
  ): Promise<LegacyPublicationStaleRemoteDecision> => {
    const observation = await reconcilePublishedVerdict(
      gateway,
      local.publicationTarget,
      local.verdict,
      {
        owner: repository.owner,
        repo: repository.name,
        number: candidate.pullRequestNumber,
        headSha: candidate.headSha,
      },
      local.body,
    );
    const detail = local.detail;
    if (observation.kind === "MATCH") return { kind: "publication_observed", detail };
    if (observation.kind === "NOT_OBSERVED") return { kind: "publication_absent", detail };
    return { kind: "defer", detail };
  };
  const publishCiFailure = async (observation: CiObservation): Promise<void> => {
    if (!publicationMutationsEnabled) return;
    const repository = options.repositories.getEnabledRepository(observation.repositoryId);
    const descriptionIdentity =
      repository === undefined
        ? undefined
        : sealedDescriptionIdentity(
            repository.id,
            observation.pullRequestNumber,
            observation.headSha,
            observation.baseSha,
            observation.observedDescriptionDigest,
            observation.projectionDigest,
          );
    const requestEpoch =
      repository === undefined
        ? undefined
        : (observation.reviewRequestAt ??
          durableRequestEpoch(repository.id, observation.pullRequestNumber, observation.headSha));
    if (
      !repository ||
      !requiresPassedCi(repository) ||
      observation.baseSha === undefined ||
      observation.reviewConfigId === undefined ||
      observation.ciFingerprint === undefined ||
      !/^[0-9a-f]{64}$/i.test(observation.ciFingerprint) ||
      observation.snapshotKey === undefined ||
      descriptionIdentity === undefined ||
      descriptionIdentity.snapshotKey !== observation.snapshotKey ||
      typeof requestEpoch !== "string" ||
      requestEpoch.length === 0 ||
      observation.intentProjection === undefined
    )
      return;
    const baseSha = observation.baseSha;
    const observedDescriptionDigest = descriptionIdentity.observedDescriptionDigest;
    const projectionDigest = descriptionIdentity.projectionDigest;
    const failedChecks = observation.failedChecks ?? [];
    const epoch = options.repositories.getReviewEvidenceEpoch(
      repository.id,
      observation.pullRequestNumber,
      observation.headSha,
      {
        baseSha,
        reviewConfigId: observation.reviewConfigId,
        requestEpoch,
        ciFingerprint: observation.ciFingerprint,
        observedDescriptionDigest,
        projectionDigest,
      },
    );
    const identity: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: repository.id,
      pullRequestNumber: observation.pullRequestNumber,
      headSha: observation.headSha,
      baseSha,
      verdict: "CHANGES_REQUESTED",
      evidenceEpoch: epoch.digest,
      requestEpoch,
      ciFingerprint: observation.ciFingerprint,
      reviewConfigId: observation.reviewConfigId,
      policyDigest: controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET),
      observedDescriptionDigest,
      projectionDigest,
      descriptionSnapshotKey: descriptionIdentity.snapshotKey,
    };
    const body = renderCiFailureReview({
      reviewedHeadSha: observation.headSha,
      baseSha,
      failedChecks,
      evidenceDigest: sha256Hex(canonicalizeJson(failedChecks as unknown as JsonValue)),
      marker: publicationMarkerV2(identity),
    });
    try {
      const outcome = await publishReview("CHANGES_REQUESTED", {
        repositories: options.repositories,
        repositoryId: repository.id,
        gateway,
        mutationAllowed: () => publicationMutationsEnabled,
        isCurrent: async () => {
          if (!publicationMutationsEnabled) return false;
          const before = await gateway.getPullRequest({
            owner: repository.owner,
            repo: repository.name,
            number: observation.pullRequestNumber,
          });
          if (
            before.state !== "OPEN" ||
            before.isDraft ||
            before.headRefOid.toLowerCase() !== observation.headSha.toLowerCase() ||
            before.baseRefOid.toLowerCase() !== baseSha.toLowerCase()
          )
            return false;
          if (typeof before.title !== "string" || typeof before.body !== "string") return false;
          const beforeDescription = createDescriptionObservationV1({ title: before.title, body: before.body });
          if (
            beforeDescription.observedDescriptionDigest !== observedDescriptionDigest ||
            beforeDescription.projection.projectionDigest !== projectionDigest
          )
            return false;
          if (
            !(await reviewRequestAuthorityIsCurrent(
              repository,
              observation.pullRequestNumber,
              observation.headSha,
              requestEpoch,
            ))
          )
            return false;
          const checks = await observeChecks(repository, {
            owner: repository.owner,
            repo: repository.name,
            number: observation.pullRequestNumber,
          });
          const after = await gateway.getPullRequest({
            owner: repository.owner,
            repo: repository.name,
            number: observation.pullRequestNumber,
          });
          return (
            after.state === "OPEN" &&
            !after.isDraft &&
            after.headRefOid.toLowerCase() === observation.headSha.toLowerCase() &&
            after.baseRefOid.toLowerCase() === baseSha.toLowerCase() &&
            typeof after.title === "string" &&
            typeof after.body === "string" &&
            createDescriptionObservationV1({ title: after.title, body: after.body }).observedDescriptionDigest ===
              observedDescriptionDigest &&
            createDescriptionObservationV1({ title: after.title, body: after.body }).projection.projectionDigest ===
              projectionDigest &&
            normalizedCiFingerprint(repository, observation.headSha, after.baseRefOid, checks) ===
              observation.ciFingerprint &&
            !checks.some((check) => !isNeedsHuman(check) && check.running === true) &&
            checks.some((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL"))
          );
        },
        currentDisposition: () =>
          publicationDisposition(
            repository,
            observation.pullRequestNumber,
            observation.headSha,
            baseSha,
            observation.reviewConfigId,
            controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET),
            undefined,
            descriptionIdentity,
            requestEpoch,
            observation.ciFingerprint,
          ),
        verifyMutationTarget: async () => {
          const pr = { owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber };
          // Complete every remote authorization read before taking the final
          // coherent PR/CI/description observation. The returned target is
          // consumed directly by the publisher; no remote await may occur
          // after the tuple is complete and before the POST.
          const identity = await gateway.verifyUser();
          if (identity.login.length === 0) throw new Error("GitHub USER identity is empty");
          if (
            !(await reviewRequestAuthorityIsCurrent(
              repository,
              observation.pullRequestNumber,
              observation.headSha,
              requestEpoch,
            ))
          )
            throw new Error("Review request is no longer active or its epoch changed");
          await gateway.preflightFormalReview?.(pr);
          if (options.repositories.getEnabledRepository(repository.id)?.reviewConfigId !== observation.reviewConfigId)
            throw new Error("Review configuration changed before publication");

          let current: Awaited<ReturnType<GhGateway["getPullRequest"]>>;
          let checks: readonly PullRequestCheck[];
          let currentDescription: ReturnType<typeof createDescriptionObservationV1>;
          if (gateway.getCoherentPullRequestObservation !== undefined) {
            const coherent = await gateway.getCoherentPullRequestObservation(
              pr,
              observation.headSha,
              async (target, expectedHeadSha) => observeChecks(repository, target, expectedHeadSha),
            );
            current = coherent.pullRequest;
            checks = coherent.checks;
            currentDescription = coherent.description;
          } else {
            const before = await gateway.getPullRequest(pr);
            if (typeof before.title !== "string" || typeof before.body !== "string")
              throw new Error("Pull request description changed before publication");
            if (before.headRefOid.toLowerCase() !== observation.headSha.toLowerCase())
              throw new Error("Pull request changed before publication");
            const beforeDescription = createDescriptionObservationV1({ title: before.title, body: before.body });
            checks = await observeChecks(repository, pr, observation.headSha);
            const after = await gateway.getPullRequest(pr);
            if (typeof after.title !== "string" || typeof after.body !== "string")
              throw new Error("Pull request description changed before publication");
            if (
              after.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase() ||
              after.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase() ||
              after.state !== before.state ||
              after.isDraft !== before.isDraft
            )
              throw new Error("Pull request changed before publication");
            current = after;
            currentDescription = createDescriptionObservationV1({ title: after.title, body: after.body });
            if (
              currentDescription.observedDescriptionDigest !== beforeDescription.observedDescriptionDigest ||
              currentDescription.projection.projectionDigest !== beforeDescription.projection.projectionDigest
            )
              throw new Error("Pull request description changed before publication");
          }
          if (
            current.state !== "OPEN" ||
            current.isDraft ||
            current.headRefOid.toLowerCase() !== observation.headSha.toLowerCase()
          )
            throw new Error("Pull request changed before publication");
          if (current.baseRefOid.toLowerCase() !== baseSha.toLowerCase())
            throw new Error("Pull request base changed before publication");
          if (
            currentDescription.observedDescriptionDigest !== observedDescriptionDigest ||
            currentDescription.projection.projectionDigest !== projectionDigest
          )
            throw new Error("Pull request description changed before publication");
          if (
            checks.some((check) => !isNeedsHuman(check) && check.running === true) ||
            normalizedCiFingerprint(repository, observation.headSha, current.baseRefOid, checks) !==
              observation.ciFingerprint
          )
            throw new Error("CI authorization changed before publication");
          if (!checks.some((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL")))
            throw new Error("CI failure is no longer current");
          return "formal_review";
        },
        pr: {
          owner: repository.owner,
          repo: repository.name,
          number: observation.pullRequestNumber,
          headSha: observation.headSha,
        },
        body,
        evidenceEpoch: epoch.digest,
        requestEpoch,
        ciFingerprint: observation.ciFingerprint,
        baseSha,
        reviewConfigId: observation.reviewConfigId,
        policyDigest: identity.policyDigest,
        channel: "ci_failure",
        descriptionIdentity,
      });
      options.metrics?.api("publish", outcome.kind === "published" ? "success" : "failure");
    } catch (error) {
      options.metrics?.api("publish", "failure");
      throw error;
    }
  };
  const reconcileClosedPullRequest = async (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    status: "MERGED" | "STALE",
    headSha: string,
  ): Promise<void> => {
    const current = await gateway.getPullRequest({
      owner: repository.owner,
      repo: repository.name,
      number: pullRequestNumber,
    });
    if (
      current.headRefOid.toLowerCase() !== headSha.toLowerCase() ||
      (current.state !== "CLOSED" && current.state !== "MERGED")
    )
      return;
    const reason = `Pull request ${repository.owner}/${repository.name}#${pullRequestNumber} is ${status.toLowerCase()}; review work is no longer current`;
    for (const jobId of options.repositories.reviewJobIdsForPullRequest(repository.id, pullRequestNumber)) {
      options.repositories.cancelReviewJobById(jobId, reason);
      activeJobAborters.get(jobId)?.abort(new DOMException(reason, "AbortError"));
    }
  };
  const executeIndependentReviewTree = async (
    job: import("../storage/repositories.js").ReviewJob,
  ): Promise<import("../workers/scheduler.js").ReviewExecution> => {
    const repository = options.repositories.getEnabledRepository(job.repositoryId);
    const policyDigest = controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET);
    const detailFailure = (
      code: string,
      reason: string,
      kind: ReviewCompletion["kind"] = "retryable_lane_runtime_failure",
    ) => {
      const retry: ReviewCompletion["retry"] = new Set<ReviewCompletion["kind"]>([
        "stale_head",
        "stale_base",
        "stale_request",
        "stale_policy",
        "review_request_removed",
      ]).has(kind)
        ? "none"
        : "controller";
      return {
      verdict: "OWNER_CONFIRMATION_REQUIRED" as const,
      detail: { phase: "independent", code, reason } as const,
      completion: executionCompletion(
        job,
        kind,
        code,
        { phase: "independent", code, reason },
        retry,
        "controller",
      ),
      };
    };
    const manualAuthority = job.requestAuthority === "manual";
    const publicationRequestEpoch = manualAuthority ? undefined : job.requestEpoch;
    if (!repository || repository.reviewConfigId !== job.reviewConfigId)
      return detailFailure("review_config_changed", "Review configuration is no longer current.", "stale_policy");
    if (job.policyDigest !== undefined && job.policyDigest !== policyDigest)
      return detailFailure("controller_policy_changed", "Review policy changed after admission.", "stale_policy");
    const pr = await gateway.getPullRequest({
      owner: repository.owner,
      repo: repository.name,
      number: job.pullRequestNumber,
    });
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
    if (
      (job.observedDescriptionDigest !== undefined &&
        job.observedDescriptionDigest !== coherent.description.observedDescriptionDigest) ||
      (job.projectionDigest !== undefined && job.projectionDigest !== coherent.description.projection.projectionDigest)
    )
      return detailFailure("description_changed", "Pull request description changed after admission.", "stale_request");
    const checks = coherent.checks;
    if (job.requestAuthority !== "manual" && checks.some((check) => check.running === true))
      return detailFailure("ci_running", "CI is still running for this exact head.", "ci_running");
    if (job.requestAuthority !== "manual" && requiresPassedCi(repository) && !ciProofPassed(repository, checks))
      return detailFailure(
        "ci_not_authorized",
        "CI authorization is not satisfied for this exact head.",
        "stale_request",
      );
    const worktreeGeneration = new Date(job.requestedAt).getTime();
    if (!Number.isSafeInteger(worktreeGeneration) || worktreeGeneration <= 0)
      throw new Error("review job requestedAt cannot bind a worktree generation");
    const worktreeName = `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g${worktreeGeneration}`;
    const durableWorktreePath = resolve(workspaceRoot, worktreeName);
    if (existsSync(durableWorktreePath) && options.seams?.createWorktree === undefined) {
      const reclaimed = await reclaimControllerWorktree({
        workspaceRoot,
        name: worktreeName,
      });
      if (reclaimed === "refused") throw new Error("existing exact-head worktree could not be safely reclaimed");
    }
    const worktree = await (options.seams?.createWorktree ?? createControllerWorktree)({
          workspaceRoot,
          repository: { owner: repository.owner, name: repository.name },
          pullRequestNumber: job.pullRequestNumber,
          generation: worktreeGeneration,
          headSha: job.headSha,
          baseSha: job.baseSha,
          runner,
          credential,
        });
    const snapshot = await (options.seams?.materializeSnapshot ?? materializeExactHeadSnapshot)({
      workspacePath: worktree.path,
      runner,
      repository: { owner: repository.owner, name: repository.name },
      pullRequestNumber: job.pullRequestNumber,
      headSha: job.headSha,
      baseSha: job.baseSha,
      reviewPolicyId: policyDigest,
      reviewConfigId: job.reviewConfigId,
      generation: job.id,
      checks: checks as unknown as JsonValue,
      protection: { state: pr.state, isDraft: pr.isDraft, mergeable: pr.mergeable } as unknown as JsonValue,
      intentProjection: coherent.description.projection,
    });
    if (snapshot.diff.byteLength > MAX_REVIEW_FACT_DIFF_BYTES_V1)
      return detailFailure("native_evidence_oversized", "Exact-head diff exceeds the native semantic coverage bound.");
    const engineDigest = currentEngineBindingDigest(options.repositories, policyDigest);
    const authority = {
      repositoryId: repository.id,
      pullRequestNumber: job.pullRequestNumber,
      headSha: job.headSha,
      baseSha: job.baseSha,
      presetId: options.config.gjc?.preset ?? DEFAULT_GJC_PRESET,
      reviewConfigId: job.reviewConfigId,
      policyDigest,
      engineDigest,
      snapshotDigest: snapshot.digest,
    };
    let authorityDigest = reviewTreeAuthorityDigestV2(authority);
    let treeId = `review-tree-${authorityDigest}`;
    let existing = options.repositories.readReviewAgentTreeV2(treeId);
    let generationEpoch: string | undefined;
    if (existing !== undefined && options.repositories.getIndependentReviewTreeState(treeId) === undefined) {
      if (job.evidenceEpoch === undefined)
        return detailFailure("legacy_tree_terminal", "Historical tree requires a new evidence epoch.");
      generationEpoch = job.evidenceEpoch;
      const retryAuthority = { ...authority, generationEpoch };
      authorityDigest = reviewTreeAuthorityDigestV2(retryAuthority);
      treeId = `review-tree-${authorityDigest}`;
      existing = options.repositories.readReviewAgentTreeV2(treeId);
      if (existing !== undefined && options.repositories.getIndependentReviewTreeState(treeId) === undefined)
        return detailFailure("legacy_tree_terminal", "Historical tree identity collides with the independent runtime.");
    }
    if (
      existing !== undefined &&
      options.repositories.getIndependentReviewTreeState(treeId) !== undefined &&
      new Date(job.requestedAt).getTime() > new Date(existing.createdAt).getTime()
    ) {
      generationEpoch = sha256Hex(`${job.evidenceEpoch ?? authorityDigest}:${job.requestedAt}`);
      authorityDigest = reviewTreeAuthorityDigestV2({ ...authority, generationEpoch });
      treeId = `review-tree-${authorityDigest}`;
      existing = options.repositories.readReviewAgentTreeV2(treeId);
    }
    if (existing?.state === "COMPLETED")
      return detailFailure(
        "legacy_tree_terminal",
        "A terminal historical tree remains reconcilable but is not a new independent session.",
      );
    if (existing?.state === "FAILED" || existing?.state === "CANCELLED") {
      if (job.evidenceEpoch === undefined)
        return detailFailure("legacy_tree_terminal", "Terminal historical tree requires a new evidence epoch.");
      generationEpoch = sha256Hex(`${job.evidenceEpoch}:${job.requestedAt}`);
      const retryAuthority = { ...authority, generationEpoch };
      authorityDigest = reviewTreeAuthorityDigestV2(retryAuthority);
      treeId = `review-tree-${authorityDigest}`;
      existing = options.repositories.readReviewAgentTreeV2(treeId);
    }
    const tree =
      existing ??
      options.repositories.admitReviewTree({
        id: treeId,
        authorityDigest,
        ...authority,
        ...(generationEpoch === undefined ? {} : { generationEpoch }),
      });
    if (!tree.leaseToken)
      return detailFailure("tree_lease_missing", "Independent tree admission did not return a lease.");
    const statePath = resolve(environment.PARANG_GJC_AGENT_DIR ?? resolve(".gjc-agent"), "review-trees", tree.id);
    const factsPath = resolve(workspaceRoot, `.review-tree-facts-${tree.id}`);
    const workerPath =
      options.seams?.launchTree === undefined
        ? required(environment, "PARANG_GJC_TREE_WORKER")
        : (environment.PARANG_GJC_TREE_WORKER ?? "/native-tree-worker");
    let workerBundle: Awaited<ReturnType<typeof buildGjcProductionTreeWorkerBundle>> | undefined;
    try {
      workerBundle =
        options.seams?.launchTree === undefined
          ? await buildGjcProductionTreeWorkerBundle(workerPath, statePath)
          : undefined;
    } catch (error) {
      await worktree.cleanup();
      await reclaimTerminalGjcSdkState(statePath);
      throw error;
    }
    const evidenceEpoch =
      job.evidenceEpoch ??
      options.repositories.getReviewEvidenceEpoch(repository.id, job.pullRequestNumber, job.headSha, {
        baseSha: job.baseSha,
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        projectionDigest: coherent.description.projection.projectionDigest,
      }).digest;
    try {
      const launched = await (options.seams?.launchTree ?? runGjcProductionTree)({
        repositories: options.repositories,
        tree,
        snapshot,
        worktreePath: worktree.path,
        factsPath,
        statePath,
        workerPath,
        ...(workerBundle === undefined ? {} : { workerBundle }),
        bwrapPath:
          options.seams?.launchTree === undefined
            ? required(environment, "PARANG_BWRAP_PATH")
            : (environment.PARANG_BWRAP_PATH ?? "/bwrap"),
        modelTransport: requiredModelTransport(options.modelTransport),
        evidenceEpoch,
        ...(publicationRequestEpoch === undefined ? {} : { requestEpoch: publicationRequestEpoch }),
        ...(manualAuthority || job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        descriptionIdentity: {
          snapshotKey: makeDescriptionSnapshotKey({
            repositoryId: repository.id,
            pullRequestNumber: job.pullRequestNumber,
            headSha: job.headSha,
            baseSha: job.baseSha,
            observedDescriptionDigest: coherent.description.observedDescriptionDigest,
          }),
          observedDescriptionDigest: coherent.description.observedDescriptionDigest,
          projectionDigest: coherent.description.projection.projectionDigest,
        },
        ...(activeJobAborters.get(job.id)?.signal === undefined
          ? {}
          : { signal: activeJobAborters.get(job.id)!.signal }),
        timeoutMs: GJC_NATIVE_REPAIR_TIMEOUT_MS_V1,
        onWorkerStarted: (pid) => {
          workerPids.add(pid);
        },
        onWorkerExited: (pid) => {
          workerPids.delete(pid);
        },
      });
      const independent = launched as typeof launched & {
        readonly normalizedDocument?: import("../storage/repository-types.js").NormalizedReviewDocument;
        readonly finalFindings?: readonly import("../storage/repository-types.js").FinalFindingV1[];
        readonly verdict?: "APPROVED" | "CHANGES_REQUESTED";
        readonly acceptedSynthesisDigest?: string;
      };
      if (
        independent.normalizedDocument === undefined ||
        independent.finalFindings === undefined ||
        independent.verdict === undefined
      )
        return detailFailure(
          "independent_normalization_missing",
          "Independent normalization did not produce host-validated findings.",
        );
      if (
        reviewFinalEvidenceDigestV2(tree.id, engineDigest, independent.finalFindings) !==
        independent.normalizedDocument.finalEvidenceDigest
      )
        return detailFailure(
          "final_evidence_mismatch",
          "Host final evidence digest does not match the normalized document.",
        );
      const summaryDocument = options.repositories.getAcceptedWrapUpDocument(tree.id, "SUMMARY");
      if (summaryDocument === undefined || summaryDocument.phase !== "SUMMARY")
        return detailFailure("summary_missing", "Accepted summary document is unavailable.");
      const descriptionIdentity = {
        snapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber: job.pullRequestNumber,
          headSha: job.headSha,
          baseSha: job.baseSha,
          observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        }),
        observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        projectionDigest: coherent.description.projection.projectionDigest,
      };
      const identity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId: repository.id,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        verdict: independent.verdict,
        evidenceEpoch,
        ...(publicationRequestEpoch === undefined ? {} : { requestEpoch: publicationRequestEpoch }),
        ...(manualAuthority || job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest,
        projectionDigest: descriptionIdentity.projectionDigest,
        descriptionSnapshotKey: descriptionIdentity.snapshotKey,
      };
      const laneCoverage = Object.fromEntries(
        REVIEW_TREE_LANES_V2.map((lane) => {
          const laneDocument = options.repositories.getAcceptedLaneReviewDocument(tree.id, lane);
          if (laneDocument === undefined) throw new Error(`accepted lane coverage ${lane} is unavailable`);
          return [lane, laneDocument.coverageSummary];
        }),
      ) as Record<(typeof REVIEW_TREE_LANES_V2)[number], string>;
      const limitations = independent.normalizedDocument.limitations.map((limitation, index) => ({
        ...limitation,
        limitationId: sha256Hex(`${tree.id}:limitation:${index}`),
      }));
      const checkGaps = checks.filter((check) => check.running === true || check.bucket.toLowerCase() !== "pass");
      if (checkGaps.length > 0) {
        const checkNames = checkGaps.map((check) => `${check.name} (${check.state})`).join(", ");
        limitations.push({
          schemaVersion: 1,
          category: "ci_unavailable",
          fact: `Exact-head CI was not fully passing during this manual review: ${checkNames}.`,
          preventedClaim: "The review cannot claim that all exact-head CI and contract verification completed successfully.",
          sourceRole: "A4",
          limitationId: sha256Hex(`${tree.id}:limitation:ci:${checkNames}`),
        });
      }
      const sourceAuthority: PublicationSourceAuthorityV1 = {
        schemaVersion: 1 as const,
        treeId: tree.id,
        sourceTreeId: tree.id,
        sourceSnapshotDigest: snapshot.digest,
        engineBindingDigest: engineDigest,
        rawEvidenceDigest: independent.normalizedDocument.rawEvidenceDigest,
        receiptLedgerDigest: independent.normalizedDocument.receiptLedgerDigest,
        validatedFindingsDigest: independent.normalizedDocument.laneSetDigest,
        acceptedAdjudicationDigest: independent.normalizedDocument.summaryDigest,
        finalEvidenceDigest: independent.normalizedDocument.finalEvidenceDigest,
        acceptedSynthesisDigest:
          independent.acceptedSynthesisDigest ?? independent.normalizedDocument.finalEvidenceDigest,
        verdict: independent.verdict,
        finalFindings: independent.finalFindings,
        limitations,
        coverage: laneCoverage,
      };
      const body = renderFormalReview({
        verdict: independent.verdict,
        summary: summaryDocument.summary,
        findings: independent.finalFindings,
        verification: [],
        ciChecks: checks,
        limitations: sourceAuthority.limitations,
        axisCoverage: laneCoverage,
        axisVerdicts: deriveFinalVerdictV1(independent.finalFindings).axes,
        reviewedHeadSha: job.headSha,
        baseSha: job.baseSha,
        evidenceDigest: snapshot.digest,
        marker: publicationMarkerV2(identity),
      });
      const publication = await publishReview(independent.verdict, {
        repositories: options.repositories,
        repositoryId: repository.id,
        gateway,
        pr: { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber, headSha: job.headSha },
        body,
        allowCommentTarget: job.requestAuthority === "manual" || (repository.commentOnSelfReview ?? true),
        mutationAllowed: () => publicationMutationsEnabled,
        jobId: job.id,
        jobClaimToken: job.claimToken!,
        evidenceEpoch,
        ...(publicationRequestEpoch === undefined ? {} : { requestEpoch: publicationRequestEpoch }),
        ...(manualAuthority || job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        baseSha: job.baseSha,
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        channel: "review",
        sourceTreeId: tree.id,
        sourceSnapshotDigest: snapshot.digest,
        acceptedSynthesisDigest: sourceAuthority.acceptedSynthesisDigest,
        sourceAuthority,
        descriptionIdentity,
        isCurrent: async () =>
          isCurrentPublication(
            repository,
            job.pullRequestNumber,
            job.headSha,
            job.baseSha,
            job.reviewConfigId,
            policyDigest,
            { jobId: job.id, claimToken: job.claimToken! },
            undefined,
            descriptionIdentity,
            publicationRequestEpoch,
            manualAuthority ? undefined : job.ciFingerprint,
          ),
        currentDisposition: () =>
          publicationDisposition(
            repository,
            job.pullRequestNumber,
            job.headSha,
            job.baseSha,
            job.reviewConfigId,
            policyDigest,
            job.id,
            descriptionIdentity,
            publicationRequestEpoch,
            manualAuthority ? undefined : job.ciFingerprint,
          ),
        verifyMutationTarget: () =>
          verifyMutationTarget(
            repository,
            job.pullRequestNumber,
            job.headSha,
            job.baseSha,
            job.reviewConfigId,
            policyDigest,
            { jobId: job.id, claimToken: job.claimToken! },
            undefined,
            descriptionIdentity,
            publicationRequestEpoch,
            manualAuthority ? undefined : job.ciFingerprint,
            repository.commentOnSelfReview ?? true,
            job.requestAuthority === "manual",
          ),
      });
      const detail = {
        phase: "publication",
        code: publication.code,
        ...(publication.detail === undefined ? {} : { publicationDetail: publication.detail }),
        treeId: tree.id,
        independentSessions:
          (independent as unknown as { readonly independentSessions?: readonly unknown[] }).independentSessions
            ?.length ?? 0,
      } as const;
      return {
        verdict: independent.verdict,
        detail,
        completion: executionCompletion(
          job,
          publication.kind === "published"
            ? "completed_publication"
            : publication.kind === "ambiguous"
              ? "publication_reconciliation"
              : publication.kind === "duplicate"
                ? "publication_duplicate"
                : "retryable_lane_runtime_failure",
          publication.code,
          detail,
          publication.kind === "published" ? "none" : "publication",
          "publication",
        ),
      };
    } catch (error) {
      const reason = boundedRuntimeError(error);
      new StructuredLogger().error("independent review tree failed", {
        component: "independent_review",
        error,
        errorStack: error instanceof Error ? error.stack : undefined,
        repositoryId: job.repositoryId,
        pullRequestNumber: job.pullRequestNumber,
      });
      return detailFailure("independent_tree_runtime_failure", reason);
    } finally {
      try {
        await worktree.cleanup();
        await reclaimTerminalGjcSdkState(statePath);
      } catch (error) {
        new StructuredLogger().error("independent review cleanup failed", {
          component: "independent_review_cleanup",
          error,
          repositoryId: job.repositoryId,
          pullRequestNumber: job.pullRequestNumber,
        });
      }
    }
  };
  const reconcileNativeTreeCustody = async (): Promise<void> => {
    // Independent binding leases and immutable artifacts are reconciled by the
    // storage scheduler.
  };
  return {
    githubLogin: viewer.login,
    rateLimitGate: startupGate,
    isWorktreeReclaimable: (name: string) => options.repositories.isReviewTreeWorktreeReclaimableV1(name),
    reconcileNativeTreeCustody,
    setNativeClaimsEnabled(enabled: boolean): void {
      publicationMutationsEnabled = enabled;
      // Safe mode closes admission and publication while custody is repaired.
      // It must not kill an already-owned, heartbeating review tree; doing so
      // turned unrelated stranded-tree observations into process_lost loops.
    },
    async reapControllerRuntime(): Promise<void> {
      for (const aborter of activeJobAborters.values())
        aborter.abort(new DOMException("daemon shutdown", "AbortError"));
      for (const pid of workerPids) {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            process.kill(pid, "SIGTERM");
          } catch {}
        }
      }
      workerPids.clear();
    },
    reconcileClosedPullRequest,
    isReviewRequested: reviewRequestAuthority,
    retryReviewJobRequest,
    migrateLegacyPublicationStale,
    refreshCi,
    refreshCiBatch,
    publishCiFailure,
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
    async reconcilePublication(work: PublicationReconciliationWorkItem): Promise<void> {
      const repository = options.repositories.getEnabledRepository(work.repositoryId);
      if (!repository) {
        options.repositories.applyPublicationReconciliationObservation({
          reconciliationToken: work.reconciliationToken,
          actionId: work.actionId,
          intentId: work.intentId,
          identityDigest: work.identityDigest,
          publicationTarget: work.publicationTarget,
          observation: "INCONCLUSIVE",
        });
        return;
      }
      const observation = await reconcilePublishedVerdict(
        gateway,
        work.publicationTarget,
        work.verdict,
        { owner: repository.owner, repo: repository.name, number: work.pullRequestNumber, headSha: work.headSha },
        work.body,
      );
      options.repositories.applyPublicationReconciliationObservation({
        reconciliationToken: work.reconciliationToken,
        actionId: work.actionId,
        intentId: work.intentId,
        identityDigest: work.identityDigest,
        publicationTarget: work.publicationTarget,
        observation: observation.kind,
      });
    },
    abortReviewJob(jobId, reason): void {
      activeJobAborters.get(jobId)?.abort(new DOMException(reason, "AbortError"));
    },
    executeReview: async (job) => {
      const treeAborter = new AbortController();
      activeJobAborters.set(job.id, treeAborter);
      try {
        return await executeIndependentReviewTree(job);
      } catch (error) {
        new StructuredLogger().error("independent review admission failed", {
          component: "independent_review",
          error,
          repositoryId: job.repositoryId,
          pullRequestNumber: job.pullRequestNumber,
        });
        const detail = {
          phase: "controller",
          code: "native_tree_runtime_failure",
          reason: boundedRuntimeError(error),
        } as const;
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(
            job,
            "retryable_lane_runtime_failure",
            "native_tree_runtime_failure",
            detail,
            "none",
            "controller",
          ),
        };
      } finally {
        activeJobAborters.delete(job.id);
      }
    },
    diagnose: ({ component, error }) =>
      new StructuredLogger().error("production daemon worker failed", { component, error }),
  };

  async function isCurrentPublication(
    repository: Pick<RepositoryConfig, "id" | "owner" | "name" | "requirePassedCi" | "requiredCiChecks" | "ciSource">,
    pullRequestNumber: number,
    headSha: string,
    baseSha: string | undefined,
    reviewConfigId: string | undefined,
    reviewPolicyId: string,
    liveClaim?: Readonly<{ jobId: string; claimToken: string }>,
    ownerJobId?: string,
    expectedDescription?: Readonly<{ observedDescriptionDigest: string; projectionDigest: string }>,
    expectedRequestEpoch?: string,
    expectedCiFingerprint?: string,
  ): Promise<boolean> {
    if (
      liveClaim !== undefined &&
      (liveClaim.claimToken === undefined ||
        !options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken))
    ) {
      options.repositories.appendAudit(
        repository.id,
        "review.publication.currentness_mismatch",
        `${pullRequestNumber}:${headSha}`,
        { phase: "initial_claim", jobId: liveClaim.jobId },
      );
      return false;
    }
    const authorityJobId = liveClaim?.jobId ?? ownerJobId;
    const manualAuthority =
      authorityJobId !== undefined && options.repositories.reviewJobRequestAuthority(authorityJobId) === "manual";
    const observed = await gateway.getPullRequest({
      owner: repository.owner,
      repo: repository.name,
      number: pullRequestNumber,
    });
    const observedDescription =
      expectedDescription !== undefined && typeof observed.title === "string" && typeof observed.body === "string"
        ? createDescriptionObservationV1({ title: observed.title, body: observed.body })
        : undefined;
    const initialDimensions = {
      open: observed.state === "OPEN",
      draftAuthorized: !observed.isDraft || manualAuthority,
      head: observed.headRefOid.toLowerCase() === headSha.toLowerCase(),
      base: baseSha === undefined || observed.baseRefOid.toLowerCase() === baseSha.toLowerCase(),
      description:
        expectedDescription === undefined ||
        (observedDescription !== undefined &&
          observedDescription.observedDescriptionDigest === expectedDescription.observedDescriptionDigest &&
          observedDescription.projection.projectionDigest === expectedDescription.projectionDigest),
      reviewConfig:
        reviewConfigId === undefined ||
        options.repositories.getEnabledRepository(repository.id)?.reviewConfigId === reviewConfigId,
      policy: controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) === reviewPolicyId,
    };
    if (Object.values(initialDimensions).some((value) => !value)) {
      options.repositories.appendAudit(
        repository.id,
        "review.publication.currentness_mismatch",
        `${pullRequestNumber}:${headSha}`,
        { phase: "initial", ...initialDimensions },
      );
      return false;
    }
    if (
      !manualAuthority &&
      !(await reviewRequestAuthorityIsCurrent(repository, pullRequestNumber, headSha, expectedRequestEpoch))
    )
      return false;
    const checks = await observeChecks(
      repository,
      { owner: repository.owner, repo: repository.name, number: pullRequestNumber },
      headSha,
    );
    const confirmed = await gateway.getPullRequest({
      owner: repository.owner,
      repo: repository.name,
      number: pullRequestNumber,
    });
    const confirmedDescription =
      expectedDescription !== undefined && typeof confirmed.title === "string" && typeof confirmed.body === "string"
        ? createDescriptionObservationV1({ title: confirmed.title, body: confirmed.body })
        : undefined;
    const dimensions = {
      liveClaim:
        liveClaim === undefined ||
        (liveClaim.claimToken !== undefined &&
          options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken)),
      open: confirmed.state === "OPEN",
      draftAuthorized: !confirmed.isDraft || manualAuthority,
      head: confirmed.headRefOid.toLowerCase() === headSha.toLowerCase(),
      base: baseSha === undefined || confirmed.baseRefOid.toLowerCase() === baseSha.toLowerCase(),
      description:
        expectedDescription === undefined ||
        (confirmedDescription !== undefined &&
          confirmedDescription.observedDescriptionDigest === expectedDescription.observedDescriptionDigest &&
          confirmedDescription.projection.projectionDigest === expectedDescription.projectionDigest),
      reviewConfig:
        reviewConfigId === undefined ||
        options.repositories.getEnabledRepository(repository.id)?.reviewConfigId === reviewConfigId,
      policy: controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) === reviewPolicyId,
      ciFingerprint:
        manualAuthority ||
        expectedCiFingerprint === undefined ||
        normalizedCiFingerprint(repository, headSha, confirmed.baseRefOid, checks) === expectedCiFingerprint,
      ciIdle: manualAuthority || !checks.some((check) => !isNeedsHuman(check) && check.running === true),
      ciPassed: manualAuthority || !requiresPassedCi(repository) || ciProofPassed(repository, checks),
    };
    const current = Object.values(dimensions).every(Boolean);
    if (!current)
      options.repositories.appendAudit(
        repository.id,
        "review.publication.currentness_mismatch",
        `${pullRequestNumber}:${headSha}`,
        dimensions,
      );
    return current;
  }

  async function publicationDisposition(
    repository: Pick<RepositoryConfig, "id" | "owner" | "name" | "requirePassedCi" | "requiredCiChecks" | "ciSource">,
    pullRequestNumber: number,
    headSha: string,
    baseSha: string | undefined,
    reviewConfigId: string | undefined,
    reviewPolicyId: string,
    ownerJobId?: string,
    expectedDescription?: Readonly<{ observedDescriptionDigest: string; projectionDigest: string }>,
    expectedRequestEpoch?: string,
    expectedCiFingerprint?: string,
  ): Promise<
    | "head_changed"
    | "base_changed"
    | "description_changed"
    | "request_not_active"
    | "review_config_changed"
    | "controller_policy_changed"
    | "ci_running"
    | "ci_not_authorized"
    | "publication_authority_mismatch"
  > {
    const observed = await gateway.getPullRequest({
      owner: repository.owner,
      repo: repository.name,
      number: pullRequestNumber,
    });
    if (observed.headRefOid.toLowerCase() !== headSha.toLowerCase()) return "head_changed";
    if (baseSha !== undefined && observed.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) return "base_changed";
    if (expectedDescription !== undefined) {
      if (typeof observed.title !== "string" || typeof observed.body !== "string") return "description_changed";
      const observedDescription = createDescriptionObservationV1({ title: observed.title, body: observed.body });
      if (
        observedDescription.observedDescriptionDigest !== expectedDescription.observedDescriptionDigest ||
        observedDescription.projection.projectionDigest !== expectedDescription.projectionDigest
      )
        return "description_changed";
    }
    if (
      reviewConfigId !== undefined &&
      options.repositories.getEnabledRepository(repository.id)?.reviewConfigId !== reviewConfigId
    )
      return "review_config_changed";
    if (controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) !== reviewPolicyId)
      return "controller_policy_changed";
    const manualAuthority =
      ownerJobId !== undefined && options.repositories.reviewJobRequestAuthority(ownerJobId) === "manual";
    if (
      observed.state !== "OPEN" ||
      (observed.isDraft && !manualAuthority) ||
      (!manualAuthority &&
        !(await reviewRequestAuthorityIsCurrent(repository, pullRequestNumber, headSha, expectedRequestEpoch)))
    )
      return "request_not_active";
    const checks = await observeChecks(repository, {
      owner: repository.owner,
      repo: repository.name,
      number: pullRequestNumber,
    });
    if (!manualAuthority && checks.some((check) => !isNeedsHuman(check) && check.running === true))
      return "ci_running";
    if (
      !manualAuthority &&
      expectedCiFingerprint !== undefined &&
      normalizedCiFingerprint(repository, headSha, observed.baseRefOid, checks) !== expectedCiFingerprint
    )
      return "ci_not_authorized";
    if (!manualAuthority && requiresPassedCi(repository) && !ciProofPassed(repository, checks))
      return "ci_not_authorized";
    return "publication_authority_mismatch";
  }
}

function requiredModelTransport(transport: GjcHostModelTransport | undefined): GjcHostModelTransport {
  if (transport === undefined)
    throw new Error("production host model transport must be constructed before runtime startup");
  return transport;
}
function boundedRuntimeError(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current) && messages.length < 6) {
    seen.add(current);
    messages.push(current.message);
    current = current.cause;
  }
  if (messages.length === 0) messages.push(String(error));
  return messages
    .join("; caused by: ")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, 2_000);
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
