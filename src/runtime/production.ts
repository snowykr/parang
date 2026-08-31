import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, rm } from "node:fs/promises";

import { resolve } from "node:path";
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
  ReviewTreeRepairCandidateV2,
  ReviewTreeRepairLaunchV2,
} from "../storage/repositories.js";
import { REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_DIGEST_V1 } from "../storage/repository-work.js";
import {
  type AcceptedReviewTreePublicationAuthorityV1,
  descriptionIdentityIsCurrent,
  type LegacyPublicationStaleCandidate,
  type LegacyPublicationStaleRemoteDecision,
  makeDescriptionSnapshotKey,
  type PublicationDescriptionIdentityInput,
  type PublicationIntentV2Identity,
  type PublicationReconciliationWorkItem,
  publicationMarkerV2,
  type ReviewCompletion,
  type ReviewTreeExecutableLaunchMaterialV2,
  type ReviewTreeSynthesisCandidateV2,
  reviewTreeAuthorityDigestV2,
} from "../storage/repository-types.js";
import type { CiObservation } from "../workers/ci-gate.js";
import { publishReview } from "../workers/publication.js";
import { dispatchNativeTreeRepairs, type NativeTreeRepairPreflight } from "../workers/reconciler.js";
import {
  createControllerWorktree,
  createExactHeadCheckoutDescriptorV1,
  finishControllerWorktreeReclaim,
} from "./gjc-controller-worktree.js";
import { materializeExactHeadSnapshot, verifyExactHeadCheckoutV1 } from "./gjc-exact-head-snapshot.js";
import {
  decodeReviewFactSnapshotV1,
  encodeReviewFactSnapshotV1,
  type ReviewFactSnapshotV1,
} from "./gjc-lane-broker.js";
import {
  buildGjcProductionTreeWorkerBundle,
  digestPrivateGjcSdkState,
  type GjcHostModelTransport,
  prepareGjcProductionTreeSdkState,
  reclaimGjcProductionTreeWorkerBundles,
  reclaimTerminalGjcSdkState,
  runGjcProductionTree,
  verifyGjcProductionTreeWorkerBundle,
} from "./gjc-production-tree-launcher.js";
import {
  GJC_REVIEW_MASTER_PROMPT_BINDING_V2,
  GJC_REVIEW_MASTER_SYNTHESIS_PROMPT_V2,
  GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2,
  GJC_REVIEW_MASTER_TASK_PROMPT_V2,
} from "./gjc-review-master-prompt.js";
import {
  GJC_REVIEW_TREE_CHILD_PROMPT_DIGEST_V2,
  GJC_REVIEW_TREE_WORKER_AUTHORITY_DIGEST_V3,
} from "./gjc-review-tree-worker.js";
import {
  bunCommandRunner,
  ciAuthorizationFingerprint,
  ciProofPassed,
  ciStatus,
  githubHost,
  isNeedsHuman,
  required,
  storedReviewConfigId,
} from "./production-command.js";

export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";

export const GJC_REVIEW_TREE_EXECUTION_AUTHORITY_DIGEST_V4 = sha256Hex(
  canonicalizeJson({
    workerAuthorityDigest: GJC_REVIEW_TREE_WORKER_AUTHORITY_DIGEST_V3,
    durableSemanticAuthorityDigest: REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_DIGEST_V1,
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

export function reviewTreeTerminalCompletionV2(
  treeFailureCode: string | undefined,
  ownerConfirmationReason: string | undefined,
): { readonly code: string; readonly kind: ReviewCompletion["kind"] } {
  if (ownerConfirmationReason !== undefined)
    return { code: ownerConfirmationReason, kind: "retryable_lane_runtime_failure" };
  if (treeFailureCode === "lane_exhausted") return { code: "controller_lanes_exhausted", kind: "lane_exhausted" };
  return { code: treeFailureCode ?? "native_tree_terminal", kind: "retryable_lane_runtime_failure" };
}

const GJC_NATIVE_TREE_MAX_REVIEWABLE_DIFF_BYTES = 200_000;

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

/** Reads the sole current-engine verdict authority; synthesis display data is never verdict input. */
function acceptedPublicationAuthority(
  repositories: Repositories,
  treeId: string,
): AcceptedReviewTreePublicationAuthorityV1 {
  return repositories.readAcceptedReviewTreePublicationAuthorityV1(treeId);
}

export function reviewTreeContinuationPublicationBodyV2(
  repositories: Repositories,
  treeId: string,
  renderFallback: () => string,
): string {
  return repositories.readReviewTreePendingPublicationBodyV2(treeId) ?? renderFallback();
}

function currentEngineBindingDigest(repositories: Repositories, hostPolicyBundleDigest: string): string {
  const digest = (value: JsonValue): string => sha256Hex(canonicalizeJson(value));
  return (
    repositories as Repositories & {
      insertOrGetReviewEngineBindingComponentsV1(components: Record<string, string>): string;
    }
  ).insertOrGetReviewEngineBindingComponentsV1({
    lanePromptDigest: GJC_REVIEW_TREE_CHILD_PROMPT_DIGEST_V2,
    masterSystemPromptDigest: digest(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2),
    masterTaskPromptDigest: digest(GJC_REVIEW_MASTER_TASK_PROMPT_V2),
    masterAdjudicationPromptDigest: digest(GJC_REVIEW_MASTER_SYNTHESIS_PROMPT_V2),
    workerToolSchemaDigest: GJC_REVIEW_TREE_EXECUTION_AUTHORITY_DIGEST_V4,
    brokerFrameSchemaDigest: digest(GJC_REVIEW_TREE_PROTOCOL_BINDING_V2 as unknown as JsonValue),
    hostPolicyBundleDigest,
  });
}

type PreparedNativeTreeRepair = Readonly<{
  candidate: ReviewTreeRepairCandidateV2;
  snapshot: ReviewFactSnapshotV1;
  snapshotBytes: Uint8Array;
  material: ReviewTreeExecutableLaunchMaterialV2;
  workerBundle: Awaited<ReturnType<typeof buildGjcProductionTreeWorkerBundle>>;
  owner: Readonly<{ jobId: string; claimToken: string; claimEpoch: string; evidenceEpoch: string }>;
  masterSessionId: string;
  stateDigest: string;
  statePath: string;
  worktreePath: string;
  factsPath: string;
  requestEpoch?: string;
  ciFingerprint?: string;
  descriptionIdentity?: Readonly<{ observedDescriptionDigest: string; projectionDigest: string }>;
}>;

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
  let currentWorkerBundleDigest: string | undefined;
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
        checks.some((check) => !isNeedsHuman(check) && check.running === true) ||
        (requiresPassedCi(repository) && !ciProofPassed(repository, checks))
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
      checks.some((check) => !isNeedsHuman(check) && check.running === true) ||
      (requiresPassedCi(repository) && !ciProofPassed(repository, checks))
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
            .filter((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL"))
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
          .filter((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL"))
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
  const executeNativeReviewTree = async (
    job: import("../storage/repositories.js").ReviewJob,
  ): Promise<import("../workers/scheduler.js").ReviewExecution> => {
    const repository = options.repositories.getEnabledRepository(job.repositoryId);
    if (!repository || repository.reviewConfigId !== job.reviewConfigId) {
      const detail = {
        phase: "admission",
        code: "review_config_changed",
        reason: "Review configuration is no longer current.",
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(job, "stale_policy", "review_config_changed", detail, "none", "admission"),
      };
    }
    const policyDigest = controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET);
    if (job.policyDigest !== undefined && job.policyDigest !== policyDigest) {
      const detail = {
        phase: "admission",
        code: "controller_policy_changed",
        reason: "Review policy changed after exact-head admission.",
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(job, "stale_policy", "controller_policy_changed", detail, "none", "admission"),
      };
    }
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
    ) {
      const detail = {
        phase: "admission",
        code: "head_changed",
        reason: "Pull request is no longer the admitted exact head.",
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(job, "stale_head", "head_changed", detail, "none", "admission"),
      };
    }
    if (
      job.requestAuthority !== "manual" &&
      !(await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch))
    ) {
      const detail = {
        phase: "admission",
        code: "request_not_active",
        reason: "Review request is no longer active for this exact head.",
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(
          job,
          "review_request_removed",
          "request_not_active",
          detail,
          "none",
          "admission",
        ),
      };
    }
    const coherent = await observeCoherentPullRequest(repository, job.pullRequestNumber, job.headSha);
    const description = coherent.description;
    if (
      (job.observedDescriptionDigest !== undefined &&
        job.observedDescriptionDigest !== description.observedDescriptionDigest) ||
      (job.projectionDigest !== undefined && job.projectionDigest !== description.projection.projectionDigest)
    ) {
      const detail = {
        phase: "admission",
        code: "description_changed",
        reason: "Pull request description changed after admission.",
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(job, "stale_request", "description_changed", detail, "none", "admission"),
      };
    }
    const checks = coherent.checks.filter((check) => !isNeedsHuman(check));
    if (requiresPassedCi(repository) && checks.some((check) => check.running === true)) {
      const detail = {
        phase: "admission",
        code: "ci_running",
        reason: "CI is still running for this exact head.",
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(job, "ci_running", "ci_running", detail, "defer", "admission"),
      };
    }
    if (requiresPassedCi(repository) && !ciProofPassed(repository, checks)) {
      const detail = {
        phase: "admission",
        code: "ci_not_authorized",
        reason: "CI authorization is not satisfied for this exact head.",
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(job, "stale_request", "ci_not_authorized", detail, "none", "admission"),
      };
    }
    const observedCiFingerprint = normalizedCiFingerprint(repository, job.headSha, job.baseSha, checks);
    if (job.ciFingerprint !== undefined && observedCiFingerprint !== job.ciFingerprint) {
      const detail = {
        phase: "admission",
        code: "ci_not_authorized",
        reason: "CI authorization changed after exact-head admission.",
        expectedCiFingerprint: job.ciFingerprint,
        observedCiFingerprint,
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(job, "stale_request", "ci_not_authorized", detail, "none", "admission"),
      };
    }
    const worktreeFactory = options.seams?.createWorktree ?? createControllerWorktree;
    const durableWorktreePath = resolve(
      workspaceRoot,
      `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g1`,
    );
    if (options.seams?.createWorktree === undefined && existsSync(durableWorktreePath)) {
      const exactWorktree = await Promise.all([
        runner({
          command: "git",
          args: ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"],
          cwd: durableWorktreePath,
          env: process.env,
        }),
        runner({
          command: "git",
          args: ["rev-parse", "--verify", "--end-of-options", `${job.baseSha}^{commit}`],
          cwd: durableWorktreePath,
          env: process.env,
        }),
        runner({
          command: "git",
          args: ["merge-base", "--", job.baseSha, job.headSha],
          cwd: durableWorktreePath,
          env: process.env,
        }),
      ])
        .then(
          ([head, base, mergeBase]) =>
            head.exitCode === 0 &&
            head.stdout.trim().toLowerCase() === job.headSha.toLowerCase() &&
            base.exitCode === 0 &&
            base.stdout.trim().toLowerCase() === job.baseSha.toLowerCase() &&
            mergeBase.exitCode === 0 &&
            /^[0-9a-f]{40,64}$/i.test(mergeBase.stdout.trim()),
        )
        .catch(() => false);
      if (!exactWorktree) {
        const reclaimed = await finishControllerWorktreeReclaim(
          workspaceRoot,
          `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g1`,
        );
        if (!reclaimed) throw new Error("stale durable review worktree could not be reclaimed");
      }
    }
    const preparedWorktree = existsSync(durableWorktreePath)
      ? { path: durableWorktreePath, cleanup: async () => {} }
      : await worktreeFactory({
          workspaceRoot,
          repository,
          pullRequestNumber: job.pullRequestNumber,
          generation: 1,
          headSha: job.headSha,
          baseSha: job.baseSha,
          runner,
          credential,
        });
    let snapshot: ReviewFactSnapshotV1;
    try {
      snapshot = await (options.seams?.materializeSnapshot ?? materializeExactHeadSnapshot)({
        workspacePath: preparedWorktree.path,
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
        intentProjection: description.projection,
      });
    } catch (error) {
      await preparedWorktree.cleanup();
      throw error;
    }
    if (snapshot.diff.byteLength > GJC_NATIVE_TREE_MAX_REVIEWABLE_DIFF_BYTES) {
      await preparedWorktree.cleanup();
      const detail = {
        phase: "admission",
        code: "native_evidence_oversized",
        reason: `Exact-head diff exceeds the native semantic coverage bound (${snapshot.diff.byteLength} > ${GJC_NATIVE_TREE_MAX_REVIEWABLE_DIFF_BYTES} bytes).`,
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(
          job,
          "retryable_lane_runtime_failure",
          "native_evidence_oversized",
          detail,
          "none",
          "admission",
        ),
      };
    }
    const engineDigest = currentEngineBindingDigest(options.repositories, policyDigest);
    const treeAuthority = {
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
    let generationEpoch: string | undefined;
    let authorityDigest = reviewTreeAuthorityDigestV2(treeAuthority);
    let treeId = `review-tree-${authorityDigest}`;
    let existing = options.repositories.readReviewAgentTreeV2(treeId);
    if (existing?.state === "FAILED" || existing?.state === "CANCELLED") {
      if (job.evidenceEpoch === undefined) throw new Error("terminal review tree recovery requires an evidence epoch");
      generationEpoch = job.evidenceEpoch;
      authorityDigest = reviewTreeAuthorityDigestV2({ ...treeAuthority, generationEpoch });
      treeId = `review-tree-${authorityDigest}`;
      existing = options.repositories.readReviewAgentTreeV2(treeId);
    }
    if (existing?.state === "COMPLETED") {
      let completedCandidate: ReviewTreeSynthesisCandidateV2;
      try {
        completedCandidate = options.repositories.reviewTreeSynthesisCandidateV2(treeId);
      } catch (error) {
        const detail = {
          phase: "controller",
          code: "completed_tree_synthesis_unavailable",
          treeId,
          reason: boundedRuntimeError(error),
        } as const;
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(
            job,
            "retryable_lane_runtime_failure",
            "completed_tree_synthesis_unavailable",
            detail,
            "none",
            "controller",
          ),
        };
      }
      const completedVerdict = acceptedPublicationAuthority(options.repositories, treeId).verdict;
      options.metrics?.adjudication("validated");
      const evidenceEpoch =
        job.evidenceEpoch ??
        options.repositories.getReviewEvidenceEpoch(repository.id, job.pullRequestNumber, job.headSha, {
          baseSha: job.baseSha,
          reviewConfigId: job.reviewConfigId,
          policyDigest,
          ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
          ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        }).digest;
      const descriptionIdentity = {
        snapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber: job.pullRequestNumber,
          headSha: job.headSha,
          baseSha: job.baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
        }),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      };
      const identity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId: repository.id,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        verdict: completedVerdict,
        evidenceEpoch,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest,
        projectionDigest: descriptionIdentity.projectionDigest,
        descriptionSnapshotKey: descriptionIdentity.snapshotKey,
      };
      const body = renderFormalReview({
        verdict: completedVerdict,
        summary: completedCandidate.summary,
        findings: completedCandidate.findings,
        verification: [],
        ciChecks: checks,
        limitations: completedCandidate.limitations,
        axisCoverage: completedCandidate.coverage,
        axisVerdicts: completedCandidate.axisVerdicts,
        reviewedHeadSha: job.headSha,
        baseSha: job.baseSha,
        evidenceDigest: snapshot.digest,
        marker: publicationMarkerV2(identity),
      });
      const publication = await publishReview(completedVerdict, {
        repositories: options.repositories,
        mutationAllowed: () => publicationMutationsEnabled,
        repositoryId: repository.id,
        gateway,
        pr: { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber, headSha: job.headSha },
        body,
        allowCommentTarget: job.requestAuthority === "manual" || (repository.commentOnSelfReview ?? true),
        jobId: job.id,
        jobClaimToken: job.claimToken!,
        evidenceEpoch,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        baseSha: job.baseSha,
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        channel: "review",
        sourceTreeId: existing.id,
        sourceSnapshotDigest: existing.snapshotDigest,
        acceptedSynthesisDigest: existing.acceptedSynthesisDigest!,
        sourceAuthority: {
          ...acceptedPublicationAuthority(options.repositories, treeId),
          sourceTreeId: existing.id,
          sourceSnapshotDigest: existing.snapshotDigest,
        },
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
            job.requestEpoch,
            job.ciFingerprint,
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
            job.requestEpoch,
            job.ciFingerprint,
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
            job.requestEpoch,
            job.ciFingerprint,
            repository.commentOnSelfReview ?? true,
            job.requestAuthority === "manual",
          ),
      });
      await preparedWorktree.cleanup();
      const detail = { phase: "publication", code: publication.code, treeId, reused: true } as const;
      if (publication.kind === "published") {
        await reclaimTerminalGjcSdkState(
          resolve(environment.PARANG_GJC_AGENT_DIR ?? resolve(".gjc-agent"), "review-trees", treeId),
        );
        return {
          verdict: completedVerdict,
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
      }
      return {
        verdict: completedVerdict,
        detail,
        completion: executionCompletion(
          job,
          publication.kind === "ambiguous"
            ? "publication_reconciliation"
            : publication.kind === "duplicate"
              ? "publication_duplicate"
              : publication.kind === "deferred"
                ? "retryable_lane_runtime_failure"
                : publication.code === "ci_running"
                  ? "ci_running"
                  : "stale_request",
          publication.code,
          detail,
          publication.kind === "ambiguous" || publication.kind === "duplicate" || publication.kind === "deferred"
            ? "publication"
            : publication.code === "ci_running"
              ? "defer"
              : "none",
          publication.kind === "ambiguous" ? "reconciliation" : "publication",
          publication.kind === "deferred" ? publication.retryNotBefore : undefined,
        ),
      };
    }
    if (existing?.state === "FAILED" || existing?.state === "CANCELLED") {
      await preparedWorktree.cleanup();
      const treeFailureCode = existing.failureCode ?? "native_tree_terminal";
      const recovery = options.repositories.readReviewTreeRecoverySnapshotV2(treeId);
      const terminal = reviewTreeTerminalCompletionV2(treeFailureCode, recovery.ownerConfirmation?.reasonCode);
      const detail = {
        phase: "controller",
        code: terminal.code,
        treeFailureCode,
        treeId,
        ...(recovery.ownerConfirmation === null || recovery.ownerConfirmation === undefined
          ? {}
          : { ownerConfirmationReason: recovery.ownerConfirmation.reasonCode }),
        preservedTerminalHistory: true,
      } as const;
      return {
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail,
        completion: executionCompletion(job, terminal.kind, terminal.code, detail, "none", "controller"),
      };
    }
    const evidenceEpoch =
      job.evidenceEpoch ??
      options.repositories.getReviewEvidenceEpoch(repository.id, job.pullRequestNumber, job.headSha, {
        baseSha: job.baseSha,
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      }).digest;
    if (existing?.state === "FINALIZING") {
      if (!existing.acceptedSynthesisDigest) {
        await preparedWorktree.cleanup();
        const detail = { phase: "reconciliation", code: "publication_ambiguous", treeId } as const;
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(
            job,
            "publication_reconciliation",
            "publication_ambiguous",
            detail,
            "publication",
            "reconciliation",
          ),
        };
      }
      let recoveredCandidate: ReviewTreeSynthesisCandidateV2;
      try {
        recoveredCandidate = options.repositories.reviewTreeSynthesisCandidateV2(treeId);
      } catch (error) {
        await preparedWorktree.cleanup();
        const detail = {
          phase: "reconciliation",
          code: "publication_ambiguous",
          treeId,
          reason: boundedRuntimeError(error),
        } as const;
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(
            job,
            "publication_reconciliation",
            "publication_ambiguous",
            detail,
            "publication",
            "reconciliation",
          ),
        };
      }
      const recoveredVerdict = acceptedPublicationAuthority(options.repositories, treeId).verdict;
      options.metrics?.adjudication("validated");
      const descriptionIdentity = {
        snapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber: job.pullRequestNumber,
          headSha: job.headSha,
          baseSha: job.baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
        }),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      };
      const identity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId: repository.id,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        verdict: recoveredVerdict,
        evidenceEpoch,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest,
        projectionDigest: descriptionIdentity.projectionDigest,
        descriptionSnapshotKey: descriptionIdentity.snapshotKey,
      };
      const body = reviewTreeContinuationPublicationBodyV2(options.repositories, existing.id, () =>
        renderFormalReview({
          verdict: recoveredVerdict,
          summary: recoveredCandidate.summary,
          findings: recoveredCandidate.findings,
          verification: [],
          ciChecks: checks,
          limitations: recoveredCandidate.limitations,
          axisCoverage: recoveredCandidate.coverage,
          axisVerdicts: recoveredCandidate.axisVerdicts,
          reviewedHeadSha: job.headSha,
          baseSha: job.baseSha,
          evidenceDigest: snapshot.digest,
          marker: publicationMarkerV2(identity),
        }),
      );
      const publication = await publishReview(recoveredVerdict, {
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
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        baseSha: job.baseSha,
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        channel: "review",
        sourceTreeId: existing.id,
        sourceSnapshotDigest: existing.snapshotDigest,
        acceptedSynthesisDigest: existing.acceptedSynthesisDigest!,
        sourceAuthority: {
          ...acceptedPublicationAuthority(options.repositories, treeId),
          sourceTreeId: existing.id,
          sourceSnapshotDigest: existing.snapshotDigest,
        },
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
            job.requestEpoch,
            job.ciFingerprint,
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
            job.requestEpoch,
            job.ciFingerprint,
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
            job.requestEpoch,
            job.ciFingerprint,
            repository.commentOnSelfReview ?? true,
            job.requestAuthority === "manual",
          ),
      });
      await preparedWorktree.cleanup();
      const detail = {
        ...(publication.detail === undefined ||
        publication.detail === null ||
        typeof publication.detail !== "object" ||
        Array.isArray(publication.detail)
          ? {}
          : publication.detail),
        phase: "publication",
        code: publication.code,
        treeId,
      } as const;
      if (publication.kind === "published") {
        const currentBinding = options.repositories.readReviewAgentTreeV2(existing.id)?.publicationIntentId;
        if (!currentBinding || !options.repositories.completeReviewAgentTreeV2(existing.id, currentBinding))
          throw new Error("confirmed recovered publication did not complete its native tree");
        await reclaimTerminalGjcSdkState(
          resolve(environment.PARANG_GJC_AGENT_DIR ?? resolve(".gjc-agent"), "review-trees", existing.id),
        );
        return {
          verdict: recoveredVerdict,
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
      }
      return {
        verdict: recoveredVerdict,
        detail,
        completion: executionCompletion(
          job,
          publication.kind === "ambiguous"
            ? "publication_reconciliation"
            : publication.kind === "duplicate"
              ? "publication_duplicate"
              : publication.kind === "deferred"
                ? "retryable_lane_runtime_failure"
                : publication.code === "ci_running"
                  ? "ci_running"
                  : "stale_request",
          publication.code,
          detail,
          publication.kind === "ambiguous" || publication.kind === "duplicate" || publication.kind === "deferred"
            ? "publication"
            : publication.code === "ci_running"
              ? "defer"
              : "none",
          publication.kind === "ambiguous" ? "reconciliation" : "publication",
          publication.kind === "deferred" ? publication.retryNotBefore : undefined,
        ),
      };
    }
    const workerPath =
      options.seams?.launchTree === undefined
        ? required(environment, "PARANG_GJC_TREE_WORKER")
        : (environment.PARANG_GJC_TREE_WORKER ?? "/native-tree-worker");
    const preAdmissionStatePath = resolve(
      environment.PARANG_GJC_AGENT_DIR ?? resolve(".gjc-agent"),
      "review-trees",
      treeId,
    );
    // Capacity and immutable bundle construction are not tree lifecycle
    // events. Complete them before admitting a nonterminal tree so a quota or
    // build failure cannot leave materialless RUNNING custody behind.
    const workerBundle =
      options.seams?.launchTree === undefined
        ? await buildGjcProductionTreeWorkerBundle(workerPath, preAdmissionStatePath)
        : undefined;
    if (workerBundle !== undefined) currentWorkerBundleDigest = workerBundle.digest;
    const mergeBaseResult = await runner({
      command: "git",
      args: ["merge-base", "--", job.baseSha, job.headSha],
      cwd: preparedWorktree.path,
      env: process.env,
      maxStdoutBytes: 256,
    });
    const mergeBase = mergeBaseResult.exitCode === 0 ? mergeBaseResult.stdout.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{40,64}$/.test(mergeBase)) throw new Error("native review launch material has no exact merge base");
    let tree = options.repositories.admitReviewAgentTreeV2({
      id: treeId,
      authorityDigest,
      ...treeAuthority,
      ...(generationEpoch === undefined ? {} : { generationEpoch }),
    });
    if (!tree.leaseToken) throw new Error("native review tree admission did not return a lease");
    const worktree = preparedWorktree;
    const statePath = preAdmissionStatePath;
    const factsPath = resolve(workspaceRoot, `.review-tree-facts-${tree.id}`);
    // Bind the host-selected master identity before spawning anything. The
    // launcher will only accept the same identity from the sandbox.
    if (tree.masterSessionId === undefined) {
      tree = options.repositories.bindReviewAgentTreeMasterV2({
        treeId: tree.id,
        masterSessionId: randomUUID(),
        statePath,
        leaseToken: tree.leaseToken,
        leaseEpoch: tree.leaseEpoch,
      });
      if (!tree.leaseToken || tree.masterSessionId === undefined)
        throw new Error("native review tree pre-spawn master bind did not retain a lease");
    }
    const launchId = randomUUID();
    const ownerClaimEpoch = sha256Hex(job.claimToken!);
    const checkoutDescriptor = createExactHeadCheckoutDescriptorV1({
      workspaceRoot,
      checkoutName: `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g1`,
      headSha: job.headSha.toLowerCase(),
      baseSha: job.baseSha.toLowerCase(),
      mergeBase,
      snapshotDigest: snapshot.digest,
    });
    const snapshotBytes = encodeReviewFactSnapshotV1(snapshot);
    if (tree.masterSessionId === undefined || tree.engineDigest === undefined)
      throw new Error("native launch is missing bound master or engine authority");
    if (workerBundle === undefined) throw new Error("initial native launch requires an authenticated worker bundle");
    const launchMaterial = {
      schemaVersion: 3,
      registrationSource: "initial_launch",
      treeId: tree.id,
      launchId,
      authorityDigest: tree.authorityDigest,
      snapshotDigest: snapshot.digest,
      owner: { jobId: job.id, claimToken: job.claimToken!, claimEpoch: ownerClaimEpoch, evidenceEpoch },
      request: {
        requestEpoch: job.requestEpoch ?? null,
        ciFingerprint: job.ciFingerprint ?? null,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      },
      checkout: checkoutDescriptor,
      presetId: tree.presetId,
      engineDigest: tree.engineDigest,
      protocolVersion: "review-tree-protocol-v2.1",
      protocolDigest: sha256Hex(canonicalizeJson(GJC_REVIEW_TREE_PROTOCOL_BINDING_V2 as unknown as JsonValue)),
      semanticSchemaVersion: "review-master-binding-v2",
      semanticSchemaDigest: sha256Hex(canonicalizeJson(GJC_REVIEW_MASTER_PROMPT_BINDING_V2 as unknown as JsonValue)),
      toolSchemaVersion: "review-tree-execution-authority-v4",
      toolSchemaDigest: GJC_REVIEW_TREE_EXECUTION_AUTHORITY_DIGEST_V4,
      engineVersion: "review-engine-v1",
      workerBundle: { rootPath: workerBundle.rootPath, digest: workerBundle.digest },
      stateCustody: { mode: "preserved_session", version: 1, statePath, masterSessionId: tree.masterSessionId },
    } satisfies ReviewTreeExecutableLaunchMaterialV2 & JsonValue;
    options.repositories.registerReviewTreeLaunchMaterialV1({
      treeId: tree.id,
      launchId,
      snapshotDigest: snapshot.digest,
      materialDigest: sha256Hex(canonicalizeJson(launchMaterial)),
      material: launchMaterial,
      snapshotBytes,
      masterSessionId: tree.masterSessionId,
      leaseToken: tree.leaseToken,
      leaseEpoch: tree.leaseEpoch,
      ownerJobId: job.id,
      ownerClaimToken: job.claimToken!,
      ownerClaimEpoch,
      evidenceEpoch,
    });
    try {
      let launched: Awaited<ReturnType<typeof runGjcProductionTree>>;
      try {
        // Launch material and exact owner custody already exist when SDK quota
        // preparation begins, so any failure is recoverable/terminalizable by
        // the authenticated continuation path rather than quarantine.
        await prepareGjcProductionTreeSdkState(statePath, tree.masterSessionId);
        launched = await (options.seams?.launchTree ?? runGjcProductionTree)({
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
          ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
          ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
          descriptionIdentity: {
            snapshotKey: makeDescriptionSnapshotKey({
              repositoryId: repository.id,
              pullRequestNumber: job.pullRequestNumber,
              headSha: job.headSha,
              baseSha: job.baseSha,
              observedDescriptionDigest: description.observedDescriptionDigest,
            }),
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
          },
          ...(activeJobAborters.get(job.id)?.signal === undefined
            ? {}
            : { signal: activeJobAborters.get(job.id)!.signal }),
          onWorkerStarted: (pid) => workerPids.add(pid),
          onWorkerExited: (pid) => workerPids.delete(pid),
          custody: {
            launchId,
            masterSessionId: tree.masterSessionId,
            ownerJobId: job.id,
            ownerClaimToken: job.claimToken!,
            ownerClaimEpoch,
            evidenceEpoch,
          },
        });
      } catch (error) {
        const continuation = (
          options.repositories as Repositories & {
            readReviewTreeOwnerContinuationAuthorityV1?: (treeId: string) => unknown;
          }
        ).readReviewTreeOwnerContinuationAuthorityV1?.(treeId);
        const detail = {
          phase: "controller",
          code: "native_tree_runtime_failure",
          treeId,
          reason: boundedRuntimeError(error),
        } as const;
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(
            job,
            "retryable_lane_runtime_failure",
            continuation === undefined ? "native_tree_runtime_failure" : "continuation_assigned",
            detail,
            "none",
            "controller",
          ),
        };
      }
      const candidate = launched.candidate;
      if (!candidate || !launched.acceptedSynthesisDigest || launched.reconciliation?.kind !== "publication_fenced") {
        const terminal = reviewTreeTerminalCompletionV2(
          launched.tree.failureCode,
          launched.recovery.ownerConfirmation?.reasonCode,
        );
        const detail = {
          phase: "controller",
          code:
            launched.recovery.ownerConfirmation?.reasonCode ??
            (launched.tree.failureCode === undefined ? launched.reconciliation?.kind : terminal.code) ??
            terminal.code,
          treeId,
        } as const;
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(job, terminal.kind, detail.code, detail, "none", "controller"),
        };
      }
      const authority = acceptedPublicationAuthority(options.repositories, treeId);
      options.metrics?.adjudication("validated");
      const verdict = authority.verdict;
      const descriptionIdentity = {
        snapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber: job.pullRequestNumber,
          headSha: job.headSha,
          baseSha: job.baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
        }),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      };
      const identity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId: repository.id,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        verdict,
        evidenceEpoch,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest,
        projectionDigest: descriptionIdentity.projectionDigest,
        descriptionSnapshotKey: descriptionIdentity.snapshotKey,
      };
      const body = renderFormalReview({
        verdict,
        summary: candidate.summary,
        findings: candidate.findings,
        verification: [],
        ciChecks: checks,
        limitations: candidate.limitations,
        axisCoverage: candidate.coverage,
        axisVerdicts: candidate.axisVerdicts,
        reviewedHeadSha: job.headSha,
        baseSha: job.baseSha,
        evidenceDigest: snapshot.digest,
        marker: publicationMarkerV2(identity),
      });
      const publication = await publishReview(verdict, {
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
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        baseSha: job.baseSha,
        reviewConfigId: job.reviewConfigId,
        policyDigest,
        channel: "review",
        sourceTreeId: tree.id,
        sourceSnapshotDigest: snapshot.digest,
        acceptedSynthesisDigest: launched.acceptedSynthesisDigest,
        sourceAuthority: { ...authority, sourceTreeId: tree.id, sourceSnapshotDigest: snapshot.digest },
        descriptionIdentity,
        isCurrent: async () => {
          const current = await observeCoherentPullRequest(repository, job.pullRequestNumber, job.headSha);
          const requestCurrent =
            !job.requestAuthority ||
            job.requestAuthority === "manual" ||
            (await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch));
          const checks = {
            open: current.pullRequest.state === "OPEN",
            draftAuthorized: !current.pullRequest.isDraft || job.requestAuthority === "manual",
            baseCurrent: current.pullRequest.baseRefOid.toLowerCase() === job.baseSha.toLowerCase(),
            descriptionCurrent: current.description.observedDescriptionDigest === description.observedDescriptionDigest,
            projectionCurrent:
              current.description.projection.projectionDigest === description.projection.projectionDigest,
            requestCurrent,
          };
          if (Object.values(checks).some((value) => !value))
            throw new Error(`Native publication currentness mismatch: ${canonicalizeJson(checks)}`);
          return true;
        },
        currentDisposition: async () => undefined,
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
            {
              observedDescriptionDigest: description.observedDescriptionDigest,
              projectionDigest: description.projection.projectionDigest,
            },
            job.requestEpoch,
            job.ciFingerprint,
            repository.commentOnSelfReview ?? true,
            job.requestAuthority === "manual",
          ),
      });
      if (publication.kind === "published") {
        const currentBinding = options.repositories.readReviewAgentTreeV2(tree.id)?.publicationIntentId;
        if (!currentBinding || !options.repositories.completeReviewAgentTreeV2(tree.id, currentBinding))
          throw new Error("confirmed publication did not complete its native tree");
        await reclaimTerminalGjcSdkState(statePath);
        const detail = { phase: "publication", code: publication.code, publicationBody: body, treeId } as const;
        return {
          verdict,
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
      }
      if (publication.kind === "deferred") {
        const detail = {
          ...(publication.detail === undefined ||
          publication.detail === null ||
          typeof publication.detail !== "object" ||
          Array.isArray(publication.detail)
            ? {}
            : publication.detail),
          phase: "publication",
          code: publication.code,
          treeId,
        } as const;
        return {
          verdict,
          detail,
          completion: executionCompletion(
            job,
            "retryable_lane_runtime_failure",
            publication.code,
            detail,
            "publication",
            "publication",
            publication.retryNotBefore,
          ),
        };
      }
      if (publication.kind !== "ambiguous" && publication.kind !== "duplicate" && publication.code !== "ci_running") {
        const currentBinding = options.repositories.readReviewAgentTreeV2(tree.id)?.publicationIntentId;
        if (
          !currentBinding ||
          !options.repositories.releaseReviewTreePublicationIntentV2(tree.id, currentBinding, publication.code)
        )
          throw new Error("terminal prepublication outcome did not close its exact native binding");
        await reclaimTerminalGjcSdkState(statePath);
      }
      const detail = {
        ...(publication.detail === undefined ||
        publication.detail === null ||
        typeof publication.detail !== "object" ||
        Array.isArray(publication.detail)
          ? {}
          : publication.detail),
        phase: "publication",
        code: publication.code,
        treeId,
      } as const;
      return {
        verdict,
        detail,
        completion: executionCompletion(
          job,
          publication.kind === "ambiguous"
            ? "publication_reconciliation"
            : publication.kind === "duplicate"
              ? "publication_duplicate"
              : publication.code === "ci_running"
                ? "ci_running"
                : "stale_request",
          publication.code,
          detail,
          publication.kind === "ambiguous" || publication.kind === "duplicate"
            ? "publication"
            : publication.code === "ci_running"
              ? "defer"
              : "none",
          publication.kind === "ambiguous" ? "reconciliation" : "publication",
        ),
      };
    } finally {
      const finalState = options.repositories.readReviewAgentTreeV2(tree.id)?.state;
      if (finalState === "COMPLETED" || finalState === "FAILED" || finalState === "CANCELLED") await worktree.cleanup();
    }
  };
  const preparedRepairs = new Map<string, PreparedNativeTreeRepair>();
  const repairKey = (candidate: ReviewTreeRepairCandidateV2): string => `${candidate.treeId}:${candidate.launchId}`;
  const preflightNativeTreeRepair = async (
    candidate: ReviewTreeRepairCandidateV2,
  ): Promise<NativeTreeRepairPreflight> => {
    try {
      const durable = options.repositories.readExactReviewTreeLaunchMaterialV1(candidate.treeId, candidate.launchId);
      const tree = options.repositories.readReviewAgentTreeV2(candidate.treeId);
      const repository = tree === undefined ? undefined : options.repositories.getEnabledRepository(tree.repositoryId);
      if (
        durable === undefined ||
        tree === undefined ||
        repository === undefined ||
        durable.schemaVersion !== 1 ||
        tree.schemaVersion !== 2 ||
        durable.treeId !== candidate.treeId ||
        durable.launchId !== candidate.launchId ||
        durable.snapshotContentDigest === undefined
      ) {
        return { kind: "owner_confirmation", reason: "repair material or tree is unavailable" };
      }
      const material = durable.material;
      const { owner, stateCustody, checkout: checkoutDescriptor } = material;
      const ownerJob = options.repositories.readReviewTreeOwnerJobV1(tree.id);
      if (
        ownerJob?.claimToken === undefined ||
        ownerJob.id !== owner.jobId ||
        ownerJob.claimToken !== owner.claimToken ||
        ownerJob.evidenceEpoch !== owner.evidenceEpoch
      )
        return { kind: "owner_confirmation", reason: "repair exact owner claim is no longer live" };
      if (
        tree.engineDigest === undefined ||
        tree.policyDigest === undefined ||
        tree.engineDigest !== currentEngineBindingDigest(options.repositories, tree.policyDigest)
      )
        return { kind: "owner_confirmation", reason: "repair engine protocol is incompatible" };
      const { statePath, masterSessionId: priorMasterSessionId } = stateCustody;
      const snapshotBlob = options.repositories.readReviewTreeSnapshotBytesV1(durable.snapshotContentDigest);
      if (snapshotBlob === undefined || snapshotBlob.digest !== durable.snapshotContentDigest)
        return { kind: "owner_confirmation", reason: "repair snapshot bytes are unavailable" };
      const snapshot = decodeReviewFactSnapshotV1(snapshotBlob.bytes);
      const canonicalSnapshotBytes = encodeReviewFactSnapshotV1(snapshot);
      if (
        canonicalSnapshotBytes.byteLength !== snapshotBlob.bytes.byteLength ||
        !Buffer.from(canonicalSnapshotBytes).equals(Buffer.from(snapshotBlob.bytes))
      )
        return { kind: "owner_confirmation", reason: "repair snapshot bytes are not canonical" };
      const expectedStatePath = resolve(
        environment.PARANG_GJC_AGENT_DIR ?? resolve(".gjc-agent"),
        "review-trees",
        tree.id,
      );
      const expectedWorktreePath = resolve(
        workspaceRoot,
        `${snapshot.repository.owner}-${snapshot.repository.name}-pr${snapshot.pullRequestNumber}-g1`,
      );
      if (
        material.schemaVersion !== 3 ||
        durable.snapshotDigest !== snapshot.digest ||
        material.treeId !== tree.id ||
        material.authorityDigest !== tree.authorityDigest ||
        material.snapshotDigest !== snapshot.digest ||
        material.engineDigest !== tree.engineDigest ||
        material.presetId !== tree.presetId ||
        statePath !== expectedStatePath ||
        material.protocolVersion !== "review-tree-protocol-v2.1" ||
        material.protocolDigest !==
          sha256Hex(canonicalizeJson(GJC_REVIEW_TREE_PROTOCOL_BINDING_V2 as unknown as JsonValue)) ||
        material.toolSchemaVersion !== "review-tree-execution-authority-v4" ||
        material.toolSchemaDigest !== GJC_REVIEW_TREE_EXECUTION_AUTHORITY_DIGEST_V4 ||
        material.semanticSchemaVersion !== "review-master-binding-v2" ||
        material.semanticSchemaDigest !==
          sha256Hex(canonicalizeJson(GJC_REVIEW_MASTER_PROMPT_BINDING_V2 as unknown as JsonValue))
      ) {
        return { kind: "owner_confirmation", reason: "repair material no longer has exact authority" };
      }
      if (
        snapshot.schemaVersion !== 1 ||
        snapshot.repository.owner !== repository.owner ||
        snapshot.repository.name !== repository.name ||
        snapshot.pullRequestNumber !== tree.pullRequestNumber ||
        snapshot.headSha.toLowerCase() !== tree.headSha.toLowerCase() ||
        snapshot.baseSha.toLowerCase() !== tree.baseSha.toLowerCase() ||
        snapshot.reviewPolicyId !== tree.policyDigest ||
        snapshot.reviewConfigId !== tree.reviewConfigId ||
        tree.policyDigest === undefined
      ) {
        return { kind: "owner_confirmation", reason: "repair snapshot or engine protocol is incompatible" };
      }
      let checkout = await verifyExactHeadCheckoutV1({ descriptor: checkoutDescriptor, snapshot, runner });
      if (!checkout.ok && checkout.code === "checkout_unavailable") {
        const recreated = await (options.seams?.createWorktree ?? createControllerWorktree)({
          workspaceRoot: checkoutDescriptor.workspaceRoot,
          repository: { owner: repository.owner, name: repository.name },
          pullRequestNumber: tree.pullRequestNumber,
          generation: 1,
          headSha: checkoutDescriptor.headSha,
          baseSha: checkoutDescriptor.baseSha,
          runner,
          credential,
        });
        checkout = await verifyExactHeadCheckoutV1({ descriptor: checkoutDescriptor, snapshot, runner });
        if (!checkout.ok) await recreated.cleanup();
      }
      const receipt = options.repositories.readReviewTreeStateCustodyReceiptV1(candidate.treeId, candidate.launchId);
      const stateDigest = await digestPrivateGjcSdkState(statePath, priorMasterSessionId);
      if (
        !checkout.ok ||
        checkout.workspacePath !== expectedWorktreePath ||
        receipt === undefined ||
        receipt.masterSessionId !== priorMasterSessionId ||
        stateDigest !== receipt.stateDigest
      )
        return { kind: "owner_confirmation", reason: "repair checkout or SDK state is incompatible" };
      const persistedBundle = {
        digest: material.workerBundle.digest,
        rootPath: material.workerBundle.rootPath,
        entryPath: resolve(material.workerBundle.rootPath, "tree-worker.js"),
        manifestPath: resolve(material.workerBundle.rootPath, "manifest.json"),
        outputs: [],
        bytes: 0,
      } as const;
      await verifyGjcProductionTreeWorkerBundle(persistedBundle);
      preparedRepairs.set(repairKey(candidate), {
        candidate,
        snapshot,
        snapshotBytes: snapshotBlob.bytes,
        material,
        workerBundle: persistedBundle,
        owner,
        masterSessionId: priorMasterSessionId,
        stateDigest: receipt.stateDigest,
        statePath,
        worktreePath: checkout.workspacePath,
        factsPath: resolve(workspaceRoot, `.review-tree-facts-${tree.id}`),
        ...(material.request.requestEpoch === null ? {} : { requestEpoch: material.request.requestEpoch }),
        ...(material.request.ciFingerprint === null ? {} : { ciFingerprint: material.request.ciFingerprint }),
        descriptionIdentity: {
          observedDescriptionDigest: material.request.observedDescriptionDigest,
          projectionDigest: material.request.projectionDigest,
        },
      });
      return { kind: "ready" };
    } catch (error) {
      return { kind: "owner_confirmation", reason: `repair material validation failed: ${boundedRuntimeError(error)}` };
    }
  };
  const launchNativeTreeRepair = async (launch: ReviewTreeRepairLaunchV2): Promise<void> => {
    const prepared = preparedRepairs.get(`${launch.treeId}:${launch.launchId}`);
    if (prepared === undefined) throw new Error("bound repair has no exact preflight material");
    try {
      const tree = options.repositories.readReviewAgentTreeV2(launch.treeId);
      if (
        tree === undefined ||
        tree.masterSessionId !== launch.masterSessionId ||
        tree.leaseToken !== launch.leaseToken ||
        tree.leaseEpoch !== launch.leaseEpoch ||
        tree.snapshotDigest !== prepared.snapshot.digest
      )
        throw new Error("bound repair tree authority changed");
      if (launch.masterSessionId !== prepared.masterSessionId)
        throw new Error("repair attempted to replace authenticated SDK session");
      const aborter = new AbortController();
      let heartbeatFailure: Error | undefined;
      const heartbeat = setInterval(() => {
        try {
          const outcome = options.repositories.heartbeatReviewJob(prepared.owner.jobId, prepared.owner.claimToken);
          if (outcome !== "renewed") {
            heartbeatFailure = new Error(`repair owner claim ${outcome}`);
            aborter.abort(heartbeatFailure);
          }
        } catch (error) {
          heartbeatFailure = error instanceof Error ? error : new Error(String(error));
          aborter.abort(heartbeatFailure);
        }
      }, 10_000);
      try {
        const resumeMaterial = {
          ...prepared.material,
          registrationSource: "repair_resume",
          launchId: launch.resumeLaunchId,
          stateCustody: {
            mode: "preserved_session",
            version: 1,
            statePath: prepared.statePath,
            masterSessionId: launch.masterSessionId,
          },
        } satisfies ReviewTreeExecutableLaunchMaterialV2 & JsonValue;
        options.repositories.registerReviewTreeLaunchMaterialV1({
          treeId: tree.id,
          launchId: launch.resumeLaunchId,
          snapshotDigest: prepared.snapshot.digest,
          materialDigest: sha256Hex(canonicalizeJson(resumeMaterial)),
          material: resumeMaterial,
          snapshotBytes: prepared.snapshotBytes,
          masterSessionId: launch.masterSessionId,
          leaseToken: launch.leaseToken,
          leaseEpoch: launch.leaseEpoch,
          ownerJobId: prepared.owner.jobId,
          ownerClaimToken: prepared.owner.claimToken,
          ownerClaimEpoch: prepared.owner.claimEpoch,
          evidenceEpoch: prepared.owner.evidenceEpoch,
        });
        const workerPath = resolve(prepared.workerBundle.entryPath);
        const workerBundle = prepared.workerBundle;
        await verifyGjcProductionTreeWorkerBundle(workerBundle);
        const repaired = await (options.seams?.launchTree ?? runGjcProductionTree)({
          repositories: options.repositories,
          tree,
          snapshot: prepared.snapshot,
          worktreePath: prepared.worktreePath,
          factsPath: prepared.factsPath,
          statePath: prepared.statePath,
          workerPath,
          ...(workerBundle === undefined ? {} : { workerBundle }),
          bwrapPath:
            options.seams?.launchTree === undefined
              ? required(environment, "PARANG_BWRAP_PATH")
              : (environment.PARANG_BWRAP_PATH ?? "/bwrap"),
          modelTransport: requiredModelTransport(options.modelTransport),
          evidenceEpoch: prepared.owner.evidenceEpoch,
          ...(prepared.requestEpoch === undefined ? {} : { requestEpoch: prepared.requestEpoch }),
          ...(prepared.ciFingerprint === undefined ? {} : { ciFingerprint: prepared.ciFingerprint }),
          ...(prepared.descriptionIdentity === undefined
            ? {}
            : {
                descriptionIdentity: {
                  snapshotKey: makeDescriptionSnapshotKey({
                    repositoryId: tree.repositoryId,
                    pullRequestNumber: tree.pullRequestNumber,
                    headSha: tree.headSha,
                    baseSha: tree.baseSha,
                    observedDescriptionDigest: prepared.descriptionIdentity.observedDescriptionDigest,
                  }),
                  ...prepared.descriptionIdentity,
                },
              }),
          signal: aborter.signal,
          onWorkerStarted: (pid) => workerPids.add(pid),
          onWorkerExited: (pid) => workerPids.delete(pid),
          custody: {
            launchId: launch.resumeLaunchId,
            masterSessionId: launch.masterSessionId,
            ownerJobId: prepared.owner.jobId,
            ownerClaimToken: prepared.owner.claimToken,
            ownerClaimEpoch: prepared.owner.claimEpoch,
            evidenceEpoch: prepared.owner.evidenceEpoch,
            expectedStateDigest: prepared.stateDigest,
          },
        });
        if (heartbeatFailure !== undefined) throw heartbeatFailure;
        if (repaired.reconciliation?.kind === "publication_fenced") {
          const ownerJob = options.repositories.readReviewTreeOwnerJobV1(tree.id);
          if (!ownerJob?.claimToken) throw new Error("repaired tree lost its exact owner job claim");
          const outcome = await executeNativeReviewTree(ownerJob);
          if (outcome.completion === undefined)
            throw new Error("repaired tree publication did not produce a terminal controller outcome");
          if (options.repositories.hasLiveReviewClaim(ownerJob.id, ownerJob.claimToken)) {
            const completion = outcome.completion;
            if (completion.kind === "completed_publication")
              options.repositories.completeReviewJob(
                ownerJob.id,
                ownerJob.claimToken,
                outcome.verdict,
                completion.detail,
                completion,
              );
            else if (
              completion.kind === "ci_running" ||
              completion.retry === "defer" ||
              (completion.kind === "retryable_lane_runtime_failure" && completion.retry === "publication")
            )
              options.repositories.deferReviewJob(
                ownerJob.id,
                ownerJob.claimToken,
                completion,
                completion.retryNotBefore,
              );
            else if (
              completion.kind === "publication_reconciliation" ||
              completion.kind === "publication_duplicate" ||
              completion.kind === "lane_exhausted" ||
              completion.kind === "retryable_lane_runtime_failure"
            )
              options.repositories.failReviewJob(
                ownerJob.id,
                ownerJob.claimToken,
                completion.code,
                completion.detail,
                completion,
              );
            else
              options.repositories.cancelReviewJob(
                ownerJob.id,
                ownerJob.claimToken,
                completion.code,
                completion.detail,
                completion,
              );
          }
        }
      } finally {
        clearInterval(heartbeat);
      }
    } finally {
      preparedRepairs.delete(`${launch.treeId}:${launch.launchId}`);
    }
  };
  const reconcileNativeTreeCustody = async (): Promise<void> => {
    let materiallessBatch = 0;
    for (let pass = 0; pass < 32; pass += 1) {
      materiallessBatch = options.repositories.quarantineExpiredMateriallessReviewTreesV1(100);
      if (materiallessBatch < 100) break;
    }
    if (materiallessBatch === 100) throw new Error("materialless native custody quarantine did not converge");
    await dispatchNativeTreeRepairs({
      repositories: options.repositories,
      workerId: `production-native-tree-repair:${process.pid}`,
      preflight: preflightNativeTreeRepair,
      bind: async (work) => {
        const tree = options.repositories.readReviewAgentTreeV2(work.treeId);
        if (tree === undefined) throw new Error("repair tree disappeared before authority rotation");
        const prepared = preparedRepairs.get(`${work.treeId}:${work.launchId}`);
        if (prepared === undefined) throw new Error("repair bind has no authenticated preflight custody");
        return options.repositories.bindReviewTreeRepairLaunchV2({
          repairWorkId: work.id,
          claimToken: work.claimToken,
          masterSessionId: prepared.masterSessionId,
          leaseToken: randomUUID(),
          leaseEpoch: tree.leaseEpoch + 1,
        });
      },
      launch: launchNativeTreeRepair,
      onOutcome: (outcome) => options.metrics?.nativeRepair(outcome),
    });
    let reclaimBatchSize = 0;
    for (let pass = 0; pass < 32; pass += 1) {
      const reclaimable = options.repositories.listReclaimableReviewTreeStateV1(100);
      reclaimBatchSize = reclaimable.length;
      for (const treeId of reclaimable) {
        await reclaimTerminalGjcSdkState(
          resolve(environment.PARANG_GJC_AGENT_DIR ?? resolve(".gjc-agent"), "review-trees", treeId),
        );
        if (!/^review-tree-[0-9a-f]{64}$/.test(treeId))
          throw new Error("terminal fact cleanup tree identity is invalid");
        const factsPath = resolve(workspaceRoot, `.review-tree-facts-${treeId}`);
        try {
          const facts = await lstat(factsPath);
          if (facts.isSymbolicLink() || !facts.isDirectory()) throw new Error("terminal fact custody path is unsafe");
          await rm(factsPath, { recursive: true });
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
        }
        if (!options.repositories.recordReclaimedReviewTreeStateV1(treeId))
          throw new Error("terminal tree cleanup authority changed before receipt");
      }
      if (reclaimBatchSize < 100) break;
    }
    if (reclaimBatchSize === 100) throw new Error("terminal native custody cleanup did not converge");
    let snapshotReferenceBatch = 0;
    for (let pass = 0; pass < 32; pass += 1) {
      snapshotReferenceBatch = options.repositories.reclaimTerminalReviewTreeSnapshotBlobsV1(500).referencesCleared;
      if (snapshotReferenceBatch < 500) break;
    }
    if (snapshotReferenceBatch === 500) throw new Error("terminal snapshot custody cleanup did not converge");
    if (options.seams?.launchTree === undefined) {
      const stateProbe = resolve(
        environment.PARANG_GJC_AGENT_DIR ?? resolve(".gjc-agent"),
        "review-trees",
        `review-tree-${"0".repeat(64)}`,
      );
      const referenced = new Set(options.repositories.listLiveReviewTreeWorkerBundleDigestsV1());
      if (currentWorkerBundleDigest === undefined) {
        for (const candidate of [...referenced, ...options.repositories.listKnownReviewTreeWorkerBundleDigestsV1()]) {
          try {
            await reclaimGjcProductionTreeWorkerBundles(stateProbe, candidate, referenced);
            break;
          } catch (error) {
            if (!(error instanceof Error) || error.message !== "current native worker bundle is unavailable")
              throw error;
          }
        }
        const workerPath = required(environment, "PARANG_GJC_TREE_WORKER");
        currentWorkerBundleDigest = (await buildGjcProductionTreeWorkerBundle(workerPath, stateProbe)).digest;
      }
      await reclaimGjcProductionTreeWorkerBundles(stateProbe, currentWorkerBundleDigest, referenced);
    }
    options.repositories.requeueExactUnfencedPublicationRecoveriesV1(100);
  };
  return {
    githubLogin: viewer.login,
    rateLimitGate: startupGate,
    isWorktreeReclaimable: (name: string) => options.repositories.isReviewTreeWorktreeReclaimableV1(name),
    reconcileNativeTreeCustody,
    setNativeClaimsEnabled(enabled: boolean): void {
      publicationMutationsEnabled = enabled;
      if (!enabled)
        for (const aborter of activeJobAborters.values())
          aborter.abort(new DOMException("native custody safe mode", "AbortError"));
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
        return await executeNativeReviewTree(job);
      } catch (error) {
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
        expectedCiFingerprint === undefined ||
        normalizedCiFingerprint(repository, headSha, confirmed.baseRefOid, checks) === expectedCiFingerprint,
      ciIdle: !checks.some((check) => !isNeedsHuman(check) && check.running === true),
      ciPassed: !requiresPassedCi(repository) || ciProofPassed(repository, checks),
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
    if (checks.some((check) => !isNeedsHuman(check) && check.running === true)) return "ci_running";
    if (
      expectedCiFingerprint !== undefined &&
      normalizedCiFingerprint(repository, headSha, observed.baseRefOid, checks) !== expectedCiFingerprint
    )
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
