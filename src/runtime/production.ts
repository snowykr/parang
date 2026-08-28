import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { requiresPassedCi, type ParangConfig, type RepositoryConfig } from "../config/types.js";
import { createGhGateway, type GhGateway, type OpenPullRequest, type PullRequestCheck, type PullRequestReview, type PullRequestReviewRequest } from "../github-user/gh-gateway.js";
import type { CoherentPullRequestObservation } from "../github-user/gh-gateway-pr.js";
import { createDescriptionObservationV1 } from "../github-user/pr-intent.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { resolve } from "node:path";
import { existsSync } from "node:fs";

import type { CompletedReviewObservation, CompletedReviewState, Repositories, RetryableFailedJob } from "../storage/repositories.js";
import { descriptionIdentityIsCurrent, makeDescriptionSnapshotKey, reviewTreeAuthorityDigestV2, REVIEW_TREE_LANES_V2, type LegacyPublicationStaleCandidate, type LegacyPublicationStaleRemoteDecision, type PublicationDescriptionIdentityInput, type ReviewCompletion, type ReviewTreeSynthesisCandidateV2 } from "../storage/repository-types.js";
import type { CiObservation } from "../workers/ci-gate.js";
import type { DaemonRuntime } from "../cli/main.js";
import type { RetryReviewRequestResult } from "../cli/daemon/lifecycle.js";
import { StructuredLogger } from "../observability/logger.js";
import { bunCommandRunner, ciAuthorizationFingerprint, ciProofPassed, ciStatus, githubHost, isNeedsHuman, required, storedReviewConfigId } from "./production-command.js";
import { DEFAULT_GJC_PRESET } from "../config/gjc-preset.js";
import { runGjcProductionTree, type GjcHostModelTransport } from "./gjc-production-tree-launcher.js";
import { materializeExactHeadSnapshot } from "./gjc-exact-head-snapshot.js";
import type { ReviewFactSnapshotV1 } from "./gjc-lane-broker.js";
import { controllerPolicyDigestV1 } from "../../contracts/review-controller-v1/contract.js";
import { GJC_REVIEW_MASTER_PROMPT_DIGEST_V2 } from "./gjc-review-master-prompt.js";
import { publishReview } from "../workers/publication.js";
import { renderCiFailureReview, renderFormalReview } from "../review/renderer.js";
import { findPublishedVerdict, type MutationTarget } from "../github-user/publisher.js";
import { createControllerWorktree, finishControllerWorktreeReclaim } from "./gjc-controller-worktree.js";
import { preflightGjcReviewSeccompInstallation } from "../providers/gjc-review-seccomp.js";
import type { ControlPlaneMetrics } from "../observability/metrics.js";
import { classifyGhError, isTransientGhError, RateLimitGate } from "../github-user/rate-limit.js";
export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";

function executionCompletion(
  job: { readonly evidenceEpoch?: string; readonly requestEpoch?: string; readonly ciFingerprint?: string; readonly policyDigest?: string },
  kind: ReviewCompletion["kind"],
  code: string,
  detail: JsonValue,
  retry: ReviewCompletion["retry"],
  phase: ReviewCompletion["phase"],
  retryNotBefore?: string,
): ReviewCompletion {
  const diagnostic = detail !== null && typeof detail === "object" && !Array.isArray(detail)
    ? { ...(detail as Record<string, JsonValue>), phase, code, ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }), ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }), ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }), ...(job.policyDigest === undefined ? {} : { policyDigest: job.policyDigest }) }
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
  readonly config: ParangConfig; readonly repositories: Repositories; readonly runner?: CommandRunner;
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

export type ReviewRequestAuthorityDecision =
  | Readonly<{ kind: "requested"; requestEpoch: string; reason: "no_current_head_review" | "current_head_review_dismissed" | "requested_after_current_head_review" }>
  | Readonly<{ kind: "not_requested"; reason: "viewer_not_assigned" | "request_event_missing" | "current_head_review_effective" | "invalid_timestamp" }>;

/** Resolves authenticated review authority for one exact PR head. */
export function resolveReviewRequestAuthority(input: Readonly<{
  viewerLogin: string;
  pullRequestNumber: number;
  headSha: string;
  requestedPullRequests: readonly OpenPullRequest[];
  requests: readonly PullRequestReviewRequest[];
  reviews: readonly PullRequestReview[];
}>): ReviewRequestAuthorityDecision {
  const viewer = input.viewerLogin.toLowerCase();
  const assigned = input.requestedPullRequests.find((pullRequest) =>
    pullRequest.number === input.pullRequestNumber
    && pullRequest.headSha.toLowerCase() === input.headSha.toLowerCase()
    && pullRequest.requestedReviewers?.some((login) => login.toLowerCase() === viewer) === true);
  if (assigned === undefined) return { kind: "not_requested", reason: "viewer_not_assigned" };
  const viewerRequests = input.requests.filter((request) => request.login.toLowerCase() === viewer);
  if (viewerRequests.length === 0) return { kind: "not_requested", reason: "request_event_missing" };
  if (viewerRequests.some((request) => !Number.isFinite(Date.parse(request.requestedAt)))) return { kind: "not_requested", reason: "invalid_timestamp" };
  const latestRequest = viewerRequests.reduce((latest, request) => Date.parse(request.requestedAt) > Date.parse(latest.requestedAt) ? request : latest);
  const currentHeadReviews = input.reviews.filter((review) => review.login.toLowerCase() === viewer && review.commitId.toLowerCase() === input.headSha.toLowerCase());
  if (currentHeadReviews.length === 0) return { kind: "requested", requestEpoch: latestRequest.requestedAt, reason: "no_current_head_review" };
  const latestReview = currentHeadReviews.reduce((latest, review) => review.id > latest.id ? review : latest);
  const reviewTime = Date.parse(latestReview.submittedAt);
  if (!Number.isFinite(reviewTime)) return { kind: "not_requested", reason: "invalid_timestamp" };
  if (latestReview.state.toUpperCase() === "DISMISSED") return { kind: "requested", requestEpoch: latestRequest.requestedAt, reason: "current_head_review_dismissed" };
  return Date.parse(latestRequest.requestedAt) > reviewTime
    ? { kind: "requested", requestEpoch: latestRequest.requestedAt, reason: "requested_after_current_head_review" }
    : { kind: "not_requested", reason: "current_head_review_effective" };
}

export function reviewRequestEpochsConverge(liveEpoch: string, durableEpoch: string | undefined, expectedEpoch: string | undefined): boolean {
  return expectedEpoch === undefined || (liveEpoch === expectedEpoch && durableEpoch === expectedEpoch);
}

/** Creates the production daemon runtime with authenticated GitHub and an isolated native review tree. */
export async function createProductionRuntime(options: ProductionRuntimeOptions): Promise<DaemonRuntime> {
  const environment = options.environment ?? process.env;
  const host = githubHost(options.config.providers.github?.apiUrl);
  const credential: GitHubUserCredential = { kind: "github_user", token: required(environment, "PARANG_GITHUB_USER_TOKEN"), ...(environment.PARANG_GITHUB_USER_LOGIN === undefined ? {} : { login: environment.PARANG_GITHUB_USER_LOGIN }), ...(host === undefined ? {} : { host }) };
  const runner = options.runner ?? bunCommandRunner;
  const gateway = options.seams?.gateway ?? createGhGateway(credential, runner, environment);
  const observeChecks = async (repository: Pick<RepositoryConfig, "owner" | "name" | "ciSource">, pr: { readonly owner: string; readonly repo: string; readonly number: number }, expectedHeadSha?: string): Promise<readonly PullRequestCheck[]> => {
    const explicitGraphQl = repository.ciSource === "graphql_status_check_rollup";
    if (explicitGraphQl && gateway.getPullRequestGraphQlChecks === undefined) throw new Error("Explicit GraphQL CI source is unavailable");
    try {
      const checks = explicitGraphQl ? await gateway.getPullRequestGraphQlChecks!(pr, expectedHeadSha) : await (gateway.getPullRequestRestChecks?.(pr, expectedHeadSha) ?? gateway.getPullRequestChecks(pr, expectedHeadSha));
      options.metrics?.api(explicitGraphQl ? "graphql_check_rollup" : "rest_check_runs", "success");
      return checks;
    } catch (error) {
      options.metrics?.api(explicitGraphQl ? "graphql_check_rollup" : "rest_check_runs", classifyGhError(error) ? "rate_limited" : "failure");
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
      return gateway.getCoherentPullRequestObservation(pr, expectedHeadSha, async (target, expected) => observeChecks(repository, target, expected));
    }
    // Hermetic gateway seams may not expose the concrete helper. Preserve its
    // authenticated read contract locally rather than falling back to a
    // head/base-only observation.
    const before = await gateway.getPullRequest(pr);
    if (before.headRefOid.toLowerCase() !== expectedHeadSha.toLowerCase()) throw new Error("Pull request head does not match the expected exact SHA");
    if (typeof before.title !== "string" || typeof before.body !== "string") throw new Error("Pull request title and body are required for coherent observation");
    const description = createDescriptionObservationV1({ title: before.title, body: before.body });
    const checks = await observeChecks(repository, pr, expectedHeadSha);
    const after = await gateway.getPullRequest(pr);
    if (after.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase() || after.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase() || after.state !== before.state || after.isDraft !== before.isDraft || typeof after.title !== "string" || typeof after.body !== "string") {
      throw new Error("Pull request changed while observing CI");
    }
    const confirmedDescription = createDescriptionObservationV1({ title: after.title, body: after.body });
    if (confirmedDescription.observedDescriptionDigest !== description.observedDescriptionDigest) throw new Error("Pull request description changed while observing CI");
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
    if (cachedLogin === undefined || (credential.login !== undefined && cachedLogin.toLowerCase() !== credential.login.toLowerCase())) {
      throw new Error("GitHub USER identity verification is rate-limited and no matching durable identity cache exists", { cause: error });
    }
    if (!startupGate.isBlocked()) startupGate.recordBlocked(classified.kind, classified.retryAtMs);
    const blockedUntil = startupGate.blockedUntil();
    options.repositories.appendAudit(null, "github.identity.cached_startup", identityHost, { login: cachedLogin, rateLimitKind: classified.kind, ...(blockedUntil === undefined ? {} : { blockedUntil }) });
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
  const reviewRequestDecision = async (repository: Pick<RepositoryConfig, "owner" | "name">, pullRequestNumber: number, requestedList: readonly OpenPullRequest[], headSha?: string): Promise<ReviewRequestAuthorityDecision> => {
    if (!gateway.getPullRequestReviews || !gateway.getPullRequestReviewRequests) throw new Error("Authenticated GitHub review-request evidence is unavailable");
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    const requested = requestedList.find((pullRequest) => pullRequest.number === pullRequestNumber && (headSha === undefined || pullRequest.headSha.toLowerCase() === headSha.toLowerCase()));
    if (requested === undefined) return { kind: "not_requested", reason: "viewer_not_assigned" };
    const [requests, reviews] = await Promise.all([gateway.getPullRequestReviewRequests(pr), gateway.getPullRequestReviews(pr)]);
    const decision = resolveReviewRequestAuthority({ viewerLogin: viewer.login, pullRequestNumber, headSha: headSha ?? requested.headSha, requestedPullRequests: requestedList, requests, reviews });
    options.metrics?.reviewRequestAuthority(decision.reason);
    return decision;
  };
  const reviewRequestAuthority = async (repository: Pick<RepositoryConfig, "owner" | "name">, pullRequestNumber: number, headSha?: string): Promise<{ readonly requested: boolean; readonly requestEpoch: string }> => {
    if (!gateway.listReviewRequestedPullRequests) throw new Error("Authenticated GitHub review-request evidence is unavailable");
    const requestedList = await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name });
    const decision = await reviewRequestDecision(repository, pullRequestNumber, requestedList, headSha);
    return decision.kind === "requested" ? { requested: true, requestEpoch: decision.requestEpoch } : { requested: false, requestEpoch: "" };
  };
  /** Final publication authority bypasses discovery's short-lived list cache. */
  const freshReviewRequestAuthority = async (repository: Pick<RepositoryConfig, "owner" | "name">, pullRequestNumber: number, headSha?: string): Promise<ReviewRequestAuthorityDecision> => {
    if (!gateway.listReviewRequestedPullRequests) throw new Error("Authenticated GitHub review-request discovery is unavailable");
    const requestedList = await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name });
    return reviewRequestDecision(repository, pullRequestNumber, requestedList, headSha);
  };
  const sealedDescriptionIdentity = (repositoryId: string, pullRequestNumber: number, headSha: string, baseSha: string | undefined, observedDescriptionDigest: string | undefined, projectionDigest: string | undefined): PublicationDescriptionIdentityInput | undefined => {
    if (baseSha === undefined || observedDescriptionDigest === undefined || projectionDigest === undefined || !descriptionIdentityIsCurrent({ observedDescriptionDigest, projectionDigest })) return undefined;
    return {
      snapshotKey: makeDescriptionSnapshotKey({ repositoryId, pullRequestNumber, headSha, baseSha, observedDescriptionDigest }),
      observedDescriptionDigest,
      projectionDigest,
    };
  };
  const durableRequestEpoch = (repositoryId: string, pullRequestNumber: number, headSha: string): string | undefined => {
    const request = options.repositories.listOpenReviewRequests(repositoryId).find((candidate) => candidate.pullRequestNumber === pullRequestNumber && candidate.headSha.toLowerCase() === headSha.toLowerCase());
    return request?.requestEpoch ?? request?.requestedAt;
  };
  const reviewRequestAuthorityIsCurrent = async (
    repository: Pick<RepositoryConfig, "id" | "owner" | "name">,
    pullRequestNumber: number,
    headSha: string,
    expectedRequestEpoch?: string,
  ): Promise<boolean> => {
    const live = await freshReviewRequestAuthority(repository, pullRequestNumber, headSha);
    if (live.kind !== "requested") return false;
    const durableEpoch = durableRequestEpoch(repository.id, pullRequestNumber, headSha);
    const current = reviewRequestEpochsConverge(live.requestEpoch, durableEpoch, expectedRequestEpoch);
    // Every gate with a sealed epoch checks the same live + durable invariant
    // locally; the final publication verifier is defense in depth, not a substitute.
    if (!current) options.metrics?.reviewRequestAuthority("epoch_mismatch");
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
    expectedDescription: Readonly<{ readonly observedDescriptionDigest: string; readonly projectionDigest: string }> | undefined,
    expectedRequestEpoch: string | undefined,
    expectedCiFingerprint: string | undefined,
    commentOnSelfReview: boolean,
    allowDraft: boolean,
  ): Promise<MutationTarget> => {
    if (liveClaim !== undefined && !options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken)) {
      throw new Error("Review claim is no longer live");
    }
    const authorityJobId = liveClaim?.jobId ?? ownerJobId;
    const manualAuthority = authorityJobId !== undefined && options.repositories.reviewJobRequestAuthority(authorityJobId) === "manual";
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    // Complete every authorization and liveness read before taking the final
    // coherent PR/CI/description observation.  Nothing below that observation
    // may await a remote validation: the returned target is consumed directly
    // by the publisher POST.
    const identity = await gateway.verifyUser();
    if (identity.login.length === 0) throw new Error("GitHub USER identity is empty");
    if (!manualAuthority && !await reviewRequestAuthorityIsCurrent(repository, pullRequestNumber, headSha, expectedRequestEpoch)) throw new Error("Review request is no longer active or its epoch changed");
    await gateway.preflightFormalReview?.(pr);
    if (reviewConfigId !== undefined && options.repositories.getEnabledRepository(repository.id)?.reviewConfigId !== reviewConfigId) throw new Error("Review configuration changed before publication");
    if (controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) !== reviewPolicyId) throw new Error("Controller policy changed before publication");
    if (liveClaim !== undefined && !options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken)) throw new Error("Review claim is no longer live");
    let current: Awaited<ReturnType<GhGateway["getPullRequest"]>>;
    let checks: readonly PullRequestCheck[];
    let observedDescription: ReturnType<typeof createDescriptionObservationV1> | undefined;
    if (gateway.getCoherentPullRequestObservation !== undefined) {
      const coherent = await gateway.getCoherentPullRequestObservation(pr, headSha, async (target, expectedHeadSha) => observeChecks(repository, target, expectedHeadSha));
      current = coherent.pullRequest;
      checks = coherent.checks;
      observedDescription = coherent.description;
      if (current.state !== "OPEN" || (current.isDraft && !manualAuthority) || current.headRefOid.toLowerCase() !== headSha.toLowerCase()) throw new Error("Pull request changed before publication");
      if (baseSha !== undefined && current.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) throw new Error("Pull request base changed before publication");
      if (expectedDescription !== undefined && (observedDescription.observedDescriptionDigest !== expectedDescription.observedDescriptionDigest || observedDescription.projection.projectionDigest !== expectedDescription.projectionDigest)) throw new Error("Pull request description changed before publication");
      if (checks.some((check) => !isNeedsHuman(check) && check.running === true) || (requiresPassedCi(repository) && !ciProofPassed(repository, checks))) throw new Error("CI authorization changed before publication");
      if (expectedCiFingerprint !== undefined && normalizedCiFingerprint(repository, headSha, current.baseRefOid, checks) !== expectedCiFingerprint) throw new Error("CI authorization changed before publication");
      const selfAuthored = current.authorLogin.toLowerCase() === identity.login.toLowerCase();
      if (manualAuthority && allowDraft && current.isDraft) return "pr_comment";
      if (selfAuthored && commentOnSelfReview) return "pr_comment";
      return "formal_review";
    }
    // Hermetic gateways without the shared helper still use the same ordering:
    // the reads below are the final coherent tuple observation.
    const before = await gateway.getPullRequest(pr);
    if (typeof before.title !== "string" || typeof before.body !== "string") throw new Error("Pull request title and body are required for coherent observation");
    observedDescription = createDescriptionObservationV1({ title: before.title, body: before.body });
    if (before.headRefOid.toLowerCase() !== headSha.toLowerCase()) throw new Error("Pull request changed before publication");
    checks = await observeChecks(repository, pr, headSha);
    const after = await gateway.getPullRequest(pr);
    if (typeof after.title !== "string" || typeof after.body !== "string") throw new Error("Pull request title and body are required for coherent observation");
    if (after.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase() || after.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase() || after.state !== before.state || after.isDraft !== before.isDraft) throw new Error("Pull request changed before publication");
    current = after;
    const confirmedDescription = createDescriptionObservationV1({ title: after.title, body: after.body });
    if (observedDescription.observedDescriptionDigest !== confirmedDescription.observedDescriptionDigest) throw new Error("Pull request description changed before publication");
    if (current.state !== "OPEN" || (current.isDraft && !manualAuthority) || current.headRefOid.toLowerCase() !== headSha.toLowerCase()) throw new Error("Pull request changed before publication");
    if (baseSha !== undefined && current.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) throw new Error("Pull request base changed before publication");
    if (expectedDescription !== undefined && (confirmedDescription === undefined || confirmedDescription.observedDescriptionDigest !== expectedDescription.observedDescriptionDigest || confirmedDescription.projection.projectionDigest !== expectedDescription.projectionDigest)) throw new Error("Pull request description changed before publication");
    if (checks.some((check) => !isNeedsHuman(check) && check.running === true) || (requiresPassedCi(repository) && !ciProofPassed(repository, checks))) throw new Error("CI authorization changed before publication");
    if (expectedCiFingerprint !== undefined && normalizedCiFingerprint(repository, headSha, current.baseRefOid, checks) !== expectedCiFingerprint) throw new Error("CI authorization changed before publication");
    const selfAuthored = current.authorLogin.toLowerCase() === identity.login.toLowerCase();
    if (manualAuthority && allowDraft && current.isDraft) return "pr_comment";
    if (selfAuthored && commentOnSelfReview) return "pr_comment";
    return "formal_review";
  };
  const discoverCompletedReviews = async (repository: RepositoryConfig): Promise<readonly CompletedReviewObservation[]> => {
    if (repository.provider !== "github" || !gateway.getPullRequestReviews || !gateway.getPullRequestReviewRequests || !gateway.getPullRequestCommitShas) {
      throw new Error("Authenticated GitHub completed-review evidence is unavailable");
    }
    const storedSnapshots = options.repositories.listOpenCompletedReviewSnapshots();
    const candidateClasses: Array<Array<readonly [number, string]>> = [];
    if (gateway.listReviewRequestedPullRequests) {
      candidateClasses.push((await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name }))
        .map((pullRequest) => [pullRequest.number, pullRequest.headSha] as const));
    }
    candidateClasses.push(options.repositories.listTerminalReviewCandidates(repository.id)
      .map((candidate) => [candidate.pullRequestNumber, candidate.headSha] as const));
    candidateClasses.push(storedSnapshots
      .filter((snapshot) => snapshot.repositoryId === repository.id)
      .map((snapshot) => [snapshot.pullRequestNumber, snapshot.headSha] as const));
    if (gateway.listReviewedByMePullRequests) {
      candidateClasses.push((await gateway.listReviewedByMePullRequests({ owner: repository.owner, repo: repository.name }))
        .map((pullRequest) => [pullRequest.number, pullRequest.headSha] as const));
    }
    const candidates = new Map<number, string>();
    for (let index = 0; candidates.size < 100 && candidateClasses.some((candidateClass) => index < candidateClass.length); index += 1) {
      for (const candidateClass of candidateClasses) {
        const candidate = candidateClass[index];
        if (candidate !== undefined && !candidates.has(candidate[0])) candidates.set(candidate[0], candidate[1]);
        if (candidates.size === 100) break;
      }
    }
    const viewerLogin = viewer.login.toLowerCase();
    const bounded = [...candidates.entries()];
    const observeCandidate = async ([pullRequestNumber, candidateHeadSha]: readonly [number, string]): Promise<CompletedReviewObservation | undefined> => {
      try {
        const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
        const current = await gateway.getPullRequest(pr);
        options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, current.authorLogin);
        const headSha = current.headRefOid;
        if (current.state.toUpperCase() === "MERGED") {
          const reviews = await gateway.getPullRequestReviews!(pr);
          const latestReview = reviews.filter((review) => review.login.toLowerCase() === viewerLogin)
            .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt))[0];
          if (latestReview?.state.toUpperCase() !== "CHANGES_REQUESTED") {
            return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "merged" };
          }
          const commitShas = await gateway.getPullRequestCommitShas!(pr);
          const finalSha = commitShas[commitShas.length - 1];
          if (finalSha === undefined || !/^[0-9a-f]{40}$/i.test(finalSha) || finalSha.toLowerCase() !== latestReview.commitId.toLowerCase()) {
            return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "merged_with_fix" };
          }
          return { repositoryId: repository.id, pullRequestNumber, headSha: finalSha, status: "MERGED" as const, reviewState: "CHANGES_REQUESTED" as const, submittedAt: latestReview.submittedAt };
        }
        if (current.state.toUpperCase() !== "OPEN") {
          return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "closed" };
        }
        const [reviews, requests] = await Promise.all([gateway.getPullRequestReviews!(pr), gateway.getPullRequestReviewRequests!(pr)]);
        const latestRequest = requests.filter((request) => request.login.toLowerCase() === viewerLogin)
          .sort((left, right) => Date.parse(right.requestedAt) - Date.parse(left.requestedAt))[0];
        const latestReview = reviews.filter((review) => review.login.toLowerCase() === viewerLogin)
          .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt))[0];
        if (latestReview?.state.toUpperCase() === "DISMISSED") {
          return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "dismissed" };
        }
        if (latestReview === undefined) {
          return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "not_resolved" };
        }
        // GitHub consumes a review request when the review is submitted.  An
        // exact-head submitted review therefore remains RESOLVED even when no
        // pending request is returned by the follow-up read.  Only a request
        // positively newer than that review supersedes the completion.
        if (latestRequest === undefined) {
          if (latestReview.commitId.toLowerCase() !== headSha.toLowerCase()) {
            return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "stale_head" };
          }
          const state = latestReview.state.toUpperCase();
          const reviewState: CompletedReviewState = state === "APPROVED" ? "APPROVED" : state === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "COMMENTED";
          return { repositoryId: repository.id, pullRequestNumber, headSha, status: "RESOLVED" as const, reviewState, submittedAt: latestReview.submittedAt };
        }
        const submittedAt = Date.parse(latestReview.submittedAt);
        const requestedAt = Date.parse(latestRequest.requestedAt);
        if (!Number.isFinite(submittedAt) || !Number.isFinite(requestedAt) || submittedAt <= requestedAt) {
          return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "new_request" };
        }
        if (latestReview.commitId.toLowerCase() !== headSha.toLowerCase()) {
          return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "stale_head" };
        }
        const state = latestReview.state.toUpperCase();
        const reviewState: CompletedReviewState = state === "APPROVED" ? "APPROVED" : state === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "COMMENTED";
        return { repositoryId: repository.id, pullRequestNumber, headSha, status: "RESOLVED" as const, reviewState, submittedAt: latestReview.submittedAt };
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
  const refreshCiBatch = async (repository: RepositoryConfig, pending: readonly { readonly pullRequestNumber: number; readonly headSha: string }[]): Promise<ReadonlyMap<string, CiObservation | undefined>> => {
    if (repository.provider !== "github") throw new TypeError(`Unsupported production provider ${repository.provider}`);
    const output = new Map<string, CiObservation | undefined>();
    try {
      for (const entry of pending) {
        const key = `${entry.pullRequestNumber}:${entry.headSha.toLowerCase()}`;
        const before = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: entry.pullRequestNumber });
        if (before.headRefOid.toLowerCase() !== entry.headSha.toLowerCase()) { output.set(key, undefined); continue; }
        if (before.state === "CLOSED" || before.state === "MERGED") { output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: "CANCELLED" }); continue; }
        if (before.state !== "OPEN" || before.isDraft) { output.set(key, undefined); continue; }
        const coherent = await observeCoherentPullRequest(repository, entry.pullRequestNumber, entry.headSha);
        const observed = coherent.pullRequest;
        if (observed.state === "CLOSED" || observed.state === "MERGED") { output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: "CANCELLED" }); continue; }
        if (observed.state !== "OPEN" || observed.isDraft) { output.set(key, undefined); continue; }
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
        output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: ciStatus(repository, checks), running: checks.some((check) => check.running === true), ciFingerprint: ciAuthorizationFingerprint(repository, entry.headSha, observed.baseRefOid, checks), baseSha: observed.baseRefOid, reviewConfigId: storedReviewConfigId(repository), snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, baseSha: observed.baseRefOid, observedDescriptionDigest: coherent.description.observedDescriptionDigest }), observedDescriptionDigest: coherent.description.observedDescriptionDigest, projectionDigest: coherent.description.projection.projectionDigest, intentProjection: coherent.description.projection, failedChecks: checks.filter((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL")).map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, ...(check.link === null ? {} : { link: check.link }) })) });
      }
      options.metrics?.api("rest_check_runs", "success");
      return output;
    } catch (error) {
      options.metrics?.api("rest_check_runs", classifyGhError(error) ? "rate_limited" : "failure");
      throw error;
    }
  };
  const refreshCi = async (repository: RepositoryConfig, pullRequestNumber: number, headSha: string, allowDraft = false): Promise<CiObservation | undefined> => {
    try {
      if (repository.provider !== "github") throw new TypeError(`Unsupported production provider ${repository.provider}`);
      const pr = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
      options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, pr.authorLogin);
      if (pr.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
      if (pr.state === "CLOSED" || pr.state === "MERGED") return { repositoryId: repository.id, pullRequestNumber, headSha, status: "CANCELLED" };
      if (pr.state !== "OPEN" || (pr.isDraft && !allowDraft)) return undefined;
      const coherent = await observeCoherentPullRequest(repository, pullRequestNumber, headSha);
      const checks = coherent.checks.filter((check) => !isNeedsHuman(check));
      const observed = coherent.pullRequest;
      options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, observed.authorLogin);
      if (observed.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
      if (observed.state === "CLOSED" || observed.state === "MERGED") return { repositoryId: repository.id, pullRequestNumber, headSha, status: "CANCELLED" };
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
        snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber, headSha, baseSha: observed.baseRefOid, observedDescriptionDigest: description.observedDescriptionDigest }),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        intentProjection: description.projection,
        failedChecks: checks.filter((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL")).map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, ...(check.link === null ? {} : { link: check.link }) })),
      };
    } catch (error) {
      options.metrics?.api("refresh_ci", classifyGhError(error) ? "rate_limited" : "failure");
      throw error;
    }
  };
  const retryReviewJobRequest = async (job: RetryableFailedJob, repository: RepositoryConfig): Promise<RetryReviewRequestResult> => {
    if (job.publicationCommittedAt) return "blocked_publication_committed";
    const manualAuthority = options.repositories.reviewJobRequestAuthority(job.id) === "manual";
    const observation = await refreshCi(repository, job.pullRequestNumber, job.headSha, manualAuthority);
    if (!observation || observation.headSha.toLowerCase() !== job.headSha.toLowerCase() || observation.baseSha === undefined || (observation.reviewConfigId !== undefined && observation.reviewConfigId !== job.reviewConfigId)) {
      return "blocked_stale";
    }
    if (observation.status === "CANCELLED") return "blocked_stale";
    if (!manualAuthority && !await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch)) return "blocked_stale";
    const snapshotId = options.repositories.recordCiSnapshot(repository.id, job.pullRequestNumber, job.headSha, observation.status, observation.sourceUrl, observation.running === true, observation.ciFingerprint);
    return { status: "requeued", snapshotId, baseSha: observation.baseSha };
  };
  const migrateLegacyPublicationStale = async (candidate: LegacyPublicationStaleCandidate, repository: RepositoryConfig): Promise<LegacyPublicationStaleRemoteDecision> => {
    const policyDigest = controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET);
    const observed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: candidate.pullRequestNumber });
    if (observed.headRefOid.toLowerCase() !== candidate.headSha.toLowerCase()) return { kind: "terminal", code: "head_changed", detail: { phase: "admission", code: "head_changed" } };
    if (observed.baseRefOid.toLowerCase() !== candidate.baseSha.toLowerCase()) return { kind: "terminal", code: "base_changed", detail: { phase: "admission", code: "base_changed" } };
    if (storedReviewConfigId(repository) !== candidate.reviewConfigId) return { kind: "terminal", code: "review_config_changed", detail: { phase: "admission", code: "review_config_changed" } };
    if (candidate.policyDigest !== undefined && candidate.policyDigest !== policyDigest) return { kind: "terminal", code: "controller_policy_changed", detail: { phase: "admission", code: "controller_policy_changed" } };
    if (observed.state !== "OPEN" || observed.isDraft) return { kind: "terminal", code: "request_not_active", detail: { phase: "admission", code: "request_not_active" } };
    if (!await reviewRequestAuthorityIsCurrent(repository, candidate.pullRequestNumber, candidate.headSha, candidate.requestEpoch)) return { kind: "terminal", code: "request_not_active", detail: { phase: "admission", code: "request_not_active" } };
    const observation = await refreshCi(repository, candidate.pullRequestNumber, candidate.headSha);
    if (!observation || observation.headSha.toLowerCase() !== candidate.headSha.toLowerCase() || observation.baseSha === undefined) return { kind: "terminal", code: "head_changed", detail: { phase: "admission", code: "head_changed" } };
    if (observation.baseSha.toLowerCase() !== observed.baseRefOid.toLowerCase()) return { kind: "terminal", code: "base_changed", detail: { phase: "admission", code: "base_changed" } };
    if (observation.reviewConfigId !== undefined && observation.reviewConfigId !== candidate.reviewConfigId) return { kind: "terminal", code: "review_config_changed", detail: { phase: "admission", code: "review_config_changed" } };
    if (observation.status === "CANCELLED") return { kind: "terminal", code: "ci_not_authorized", detail: { phase: "admission", code: "ci_not_authorized" } };
    if (observation.running === true) return { kind: "terminal", code: "ci_running", detail: { phase: "admission", code: "ci_running" } };
    if (requiresPassedCi(repository) && observation.status !== "PASSED") return { kind: "terminal", code: "ci_not_authorized", detail: { phase: "admission", code: "ci_not_authorized", status: observation.status } };
    const snapshotId = options.repositories.recordCiSnapshot(repository.id, candidate.pullRequestNumber, candidate.headSha, observation.status, observation.sourceUrl, false, observation.ciFingerprint);
    const request = options.repositories.listOpenReviewRequests(repository.id).find((entry) => entry.pullRequestNumber === candidate.pullRequestNumber && entry.headSha.toLowerCase() === candidate.headSha.toLowerCase());
    const requestEpoch = request?.requestEpoch ?? request?.requestedAt ?? candidate.requestEpoch;
    const epoch = options.repositories.getReviewEvidenceEpoch(repository.id, candidate.pullRequestNumber, candidate.headSha, {
      baseSha: observation.baseSha,
      reviewConfigId: candidate.reviewConfigId,
      policyDigest,
      ...(requestEpoch === undefined ? {} : { requestEpoch }),
      ...(observation.ciFingerprint === undefined ? {} : { ciFingerprint: observation.ciFingerprint }),
    }, snapshotId);
    return { kind: "controller_requeued", snapshotId, baseSha: observation.baseSha, evidenceEpoch: epoch.digest, ...(epoch.requestEpoch === undefined ? {} : { requestEpoch: epoch.requestEpoch }), ...(epoch.ciFingerprint === undefined ? {} : { ciFingerprint: epoch.ciFingerprint }), policyDigest, detail: { phase: "admission", code: "controller_requeued", status: observation.status, requirePassedCi: requiresPassedCi(repository) } };
  };
  const publishCiFailure = async (observation: CiObservation): Promise<void> => {
    const repository = options.repositories.getEnabledRepository(observation.repositoryId);
    const descriptionIdentity = repository === undefined ? undefined : sealedDescriptionIdentity(repository.id, observation.pullRequestNumber, observation.headSha, observation.baseSha, observation.observedDescriptionDigest, observation.projectionDigest);
    const requestEpoch = repository === undefined ? undefined : observation.reviewRequestAt ?? durableRequestEpoch(repository.id, observation.pullRequestNumber, observation.headSha);
    if (!repository || !requiresPassedCi(repository) || observation.baseSha === undefined || observation.reviewConfigId === undefined || observation.ciFingerprint === undefined || !/^[0-9a-f]{64}$/i.test(observation.ciFingerprint) || observation.snapshotKey === undefined || descriptionIdentity === undefined || descriptionIdentity.snapshotKey !== observation.snapshotKey || typeof requestEpoch !== "string" || requestEpoch.length === 0 || observation.intentProjection === undefined) return;
    const baseSha = observation.baseSha;
    const observedDescriptionDigest = descriptionIdentity.observedDescriptionDigest;
    const projectionDigest = descriptionIdentity.projectionDigest;
    const failedChecks = observation.failedChecks ?? [];
    const body = renderCiFailureReview({
      reviewedHeadSha: observation.headSha,
      baseSha,
      failedChecks,
      evidenceDigest: sha256Hex(canonicalizeJson(failedChecks as unknown as JsonValue)),
      marker: `ci-failure:${observation.headSha}`,
    });
    const epoch = options.repositories.getReviewEvidenceEpoch(repository.id, observation.pullRequestNumber, observation.headSha, {
      baseSha,
      reviewConfigId: observation.reviewConfigId,
      requestEpoch,
      ciFingerprint: observation.ciFingerprint,
      observedDescriptionDigest,
      projectionDigest,
    });
    const actionKey = "publish-ci:CHANGES_REQUESTED";
    const publicationIntent = options.repositories.upsertReviewPublicationIntent({
      repositoryId: repository.id,
      pullRequestNumber: observation.pullRequestNumber,
      headSha: observation.headSha,
      baseSha,
      reviewConfigId: observation.reviewConfigId,
      evidenceEpoch: epoch.digest,
      requestEpoch,
      ciFingerprint: observation.ciFingerprint,
      observedDescriptionDigest,
      projectionDigest,
      descriptionSnapshotKey: descriptionIdentity.snapshotKey,
      actionKey,
      verdict: "CHANGES_REQUESTED",
      body,
      state: "PENDING",
      detail: { phase: "publication", code: "publication_intent_pending", evidenceEpoch: epoch.digest },
    });
    try {
    const outcome = await publishReview("CHANGES_REQUESTED", {
      repositories: options.repositories,
      repositoryId: repository.id,
      gateway,
      isCurrent: async () => {
        const before = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        if (before.state !== "OPEN" || before.isDraft || before.headRefOid.toLowerCase() !== observation.headSha.toLowerCase() || before.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) return false;
        if (typeof before.title !== "string" || typeof before.body !== "string") return false;
        const beforeDescription = createDescriptionObservationV1({ title: before.title, body: before.body });
        if (beforeDescription.observedDescriptionDigest !== observedDescriptionDigest || beforeDescription.projection.projectionDigest !== projectionDigest) return false;
        if (!await reviewRequestAuthorityIsCurrent(repository, observation.pullRequestNumber, observation.headSha, requestEpoch)) return false;
        const checks = await observeChecks(repository, { owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        const after = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        return after.state === "OPEN" && !after.isDraft && after.headRefOid.toLowerCase() === observation.headSha.toLowerCase()
          && after.baseRefOid.toLowerCase() === baseSha.toLowerCase()
          && typeof after.title === "string" && typeof after.body === "string"
          && createDescriptionObservationV1({ title: after.title, body: after.body }).observedDescriptionDigest === observedDescriptionDigest
          && createDescriptionObservationV1({ title: after.title, body: after.body }).projection.projectionDigest === projectionDigest
          && normalizedCiFingerprint(repository, observation.headSha, after.baseRefOid, checks) === observation.ciFingerprint
          && !checks.some((check) => !isNeedsHuman(check) && check.running === true)
          && checks.some((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL"));
      },
      currentDisposition: () => publicationDisposition(repository, observation.pullRequestNumber, observation.headSha, baseSha, observation.reviewConfigId, controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET), undefined, descriptionIdentity, requestEpoch, observation.ciFingerprint),
      verifyMutationTarget: async () => {
        const pr = { owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber };
        // Complete every remote authorization read before taking the final
        // coherent PR/CI/description observation. The returned target is
        // consumed directly by the publisher; no remote await may occur
        // after the tuple is complete and before the POST.
        const identity = await gateway.verifyUser();
        if (identity.login.length === 0) throw new Error("GitHub USER identity is empty");
        if (!await reviewRequestAuthorityIsCurrent(repository, observation.pullRequestNumber, observation.headSha, requestEpoch)) throw new Error("Review request is no longer active or its epoch changed");
        await gateway.preflightFormalReview?.(pr);
        if (options.repositories.getEnabledRepository(repository.id)?.reviewConfigId !== observation.reviewConfigId) throw new Error("Review configuration changed before publication");

        let current: Awaited<ReturnType<GhGateway["getPullRequest"]>>;
        let checks: readonly PullRequestCheck[];
        let currentDescription: ReturnType<typeof createDescriptionObservationV1>;
        if (gateway.getCoherentPullRequestObservation !== undefined) {
          const coherent = await gateway.getCoherentPullRequestObservation(pr, observation.headSha, async (target, expectedHeadSha) => observeChecks(repository, target, expectedHeadSha));
          current = coherent.pullRequest;
          checks = coherent.checks;
          currentDescription = coherent.description;
        } else {
          const before = await gateway.getPullRequest(pr);
          if (typeof before.title !== "string" || typeof before.body !== "string") throw new Error("Pull request description changed before publication");
          if (before.headRefOid.toLowerCase() !== observation.headSha.toLowerCase()) throw new Error("Pull request changed before publication");
          const beforeDescription = createDescriptionObservationV1({ title: before.title, body: before.body });
          checks = await observeChecks(repository, pr, observation.headSha);
          const after = await gateway.getPullRequest(pr);
          if (typeof after.title !== "string" || typeof after.body !== "string") throw new Error("Pull request description changed before publication");
          if (after.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase() || after.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase() || after.state !== before.state || after.isDraft !== before.isDraft) throw new Error("Pull request changed before publication");
          current = after;
          currentDescription = createDescriptionObservationV1({ title: after.title, body: after.body });
          if (currentDescription.observedDescriptionDigest !== beforeDescription.observedDescriptionDigest || currentDescription.projection.projectionDigest !== beforeDescription.projection.projectionDigest) throw new Error("Pull request description changed before publication");
        }
        if (current.state !== "OPEN" || current.isDraft || current.headRefOid.toLowerCase() !== observation.headSha.toLowerCase()) throw new Error("Pull request changed before publication");
        if (current.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) throw new Error("Pull request base changed before publication");
        if (currentDescription.observedDescriptionDigest !== observedDescriptionDigest || currentDescription.projection.projectionDigest !== projectionDigest) throw new Error("Pull request description changed before publication");
        if (checks.some((check) => !isNeedsHuman(check) && check.running === true) || normalizedCiFingerprint(repository, observation.headSha, current.baseRefOid, checks) !== observation.ciFingerprint) throw new Error("CI authorization changed before publication");
        if (!checks.some((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL"))) throw new Error("CI failure is no longer current");
        return "formal_review";
      },
      pr: { owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber, headSha: observation.headSha },
      body,
      commentOnSelfReview: repository.commentOnSelfReview ?? true,
      actionKey,
      evidenceEpoch: epoch.digest,
      requestEpoch,
      ciFingerprint: observation.ciFingerprint,
      baseSha,
      reviewConfigId: observation.reviewConfigId,
      publicationIntentId: publicationIntent.id,
      descriptionIdentity,
    });
      if (outcome.kind === "published" || outcome.kind === "reconciled") options.repositories.updateReviewPublicationIntent(publicationIntent.id, "COMPLETED", outcome.detail);
      else if (outcome.kind === "deferred") options.repositories.updateReviewPublicationIntent(publicationIntent.id, "DEFERRED", outcome.detail, outcome.error instanceof Error ? outcome.error.message : undefined, outcome.retryNotBefore);
      else if (outcome.kind === "stale") options.repositories.updateReviewPublicationIntent(publicationIntent.id, "RELEASED", outcome.detail, outcome.code);
      else options.repositories.updateReviewPublicationIntent(publicationIntent.id, "AMBIGUOUS", outcome.detail, outcome.kind === "ambiguous" ? boundedRuntimeError(outcome.error) : outcome.code);
      options.metrics?.api("publish", "success");
    } catch (error) {
      options.metrics?.api("publish", "failure");
      throw error;
    }
  };
  /** A recovered CI state re-arms only its durable exact-head CI publication key; it never mutates an old review. */
  const clearCiFailure = async (observation: CiObservation): Promise<void> => {
    const repository = options.repositories.getEnabledRepository(observation.repositoryId);
    if (!repository) return;
    options.repositories.rearmActionReservation(repository.id, observation.pullRequestNumber, observation.headSha, "publish-ci:CHANGES_REQUESTED");
  };
  const reconcileClosedPullRequest = async (repository: RepositoryConfig, pullRequestNumber: number, status: "MERGED" | "STALE", headSha: string): Promise<void> => {
    const current = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    if (current.headRefOid.toLowerCase() !== headSha.toLowerCase() || (current.state !== "CLOSED" && current.state !== "MERGED")) return;
    const reason = `Pull request ${repository.owner}/${repository.name}#${pullRequestNumber} is ${status.toLowerCase()}; review work is no longer current`;
    for (const jobId of options.repositories.reviewJobIdsForPullRequest(repository.id, pullRequestNumber)) {
      options.repositories.cancelReviewJobById(jobId, reason);
      activeJobAborters.get(jobId)?.abort(new DOMException(reason, "AbortError"));
    }
  };
  const executeNativeReviewTree = async (job: import("../storage/repositories.js").ReviewJob): Promise<import("../workers/scheduler.js").ReviewExecution> => {
    const repository = options.repositories.getEnabledRepository(job.repositoryId);
    if (!repository || repository.reviewConfigId !== job.reviewConfigId) {
      const detail = { phase: "admission", code: "review_config_changed", reason: "Review configuration is no longer current." } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_policy", "review_config_changed", detail, "none", "admission") };
    }
    const policyDigest = controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET);
    if (job.policyDigest !== undefined && job.policyDigest !== policyDigest) {
      const detail = { phase: "admission", code: "controller_policy_changed", reason: "Review policy changed after exact-head admission." } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_policy", "controller_policy_changed", detail, "none", "admission") };
    }
    const pr = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: job.pullRequestNumber });
    if (pr.headRefOid.toLowerCase() !== job.headSha.toLowerCase() || pr.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase() || pr.state !== "OPEN" || (pr.isDraft && job.requestAuthority !== "manual")) {
      const detail = { phase: "admission", code: "head_changed", reason: "Pull request is no longer the admitted exact head." } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_head", "head_changed", detail, "none", "admission") };
    }
    if (job.requestAuthority !== "manual" && !await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch)) {
      const detail = { phase: "admission", code: "request_not_active", reason: "Review request is no longer active for this exact head." } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "review_request_removed", "request_not_active", detail, "none", "admission") };
    }
    const coherent = await observeCoherentPullRequest(repository, job.pullRequestNumber, job.headSha);
    const description = coherent.description;
    if (job.observedDescriptionDigest !== undefined && job.observedDescriptionDigest !== description.observedDescriptionDigest || job.projectionDigest !== undefined && job.projectionDigest !== description.projection.projectionDigest) {
      const detail = { phase: "admission", code: "description_changed", reason: "Pull request description changed after admission." } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_request", "description_changed", detail, "none", "admission") };
    }
    const checks = coherent.checks.filter((check) => !isNeedsHuman(check));
    if (requiresPassedCi(repository) && checks.some((check) => check.running === true)) {
      const detail = { phase: "admission", code: "ci_running", reason: "CI is still running for this exact head." } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "ci_running", "ci_running", detail, "defer", "admission") };
    }
    if (requiresPassedCi(repository) && !ciProofPassed(repository, checks)) {
      const detail = { phase: "admission", code: "ci_not_authorized", reason: "CI authorization is not satisfied for this exact head." } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_request", "ci_not_authorized", detail, "none", "admission") };
    }
    const observedCiFingerprint = normalizedCiFingerprint(repository, job.headSha, job.baseSha, checks);
    if (job.ciFingerprint !== undefined && observedCiFingerprint !== job.ciFingerprint) {
      const detail = { phase: "admission", code: "ci_not_authorized", reason: "CI authorization changed after exact-head admission.", expectedCiFingerprint: job.ciFingerprint, observedCiFingerprint } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_request", "ci_not_authorized", detail, "none", "admission") };
    }
    const worktreeFactory = options.seams?.createWorktree ?? createControllerWorktree;
    const durableWorktreePath = resolve(workspaceRoot, `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g1`);
    if (options.seams?.createWorktree === undefined && existsSync(durableWorktreePath)) {
      const exactWorktree = await Promise.all([
        runner({ command: "git", args: ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], cwd: durableWorktreePath, env: process.env }),
        runner({ command: "git", args: ["rev-parse", "--verify", "--end-of-options", `${job.baseSha}^{commit}`], cwd: durableWorktreePath, env: process.env }),
        runner({ command: "git", args: ["merge-base", "--", job.baseSha, job.headSha], cwd: durableWorktreePath, env: process.env }),
      ]).then(([head, base, mergeBase]) =>
        head.exitCode === 0 && head.stdout.trim().toLowerCase() === job.headSha.toLowerCase()
        && base.exitCode === 0 && base.stdout.trim().toLowerCase() === job.baseSha.toLowerCase()
        && mergeBase.exitCode === 0 && /^[0-9a-f]{40,64}$/i.test(mergeBase.stdout.trim()),
      ).catch(() => false);
      if (!exactWorktree) {
        const reclaimed = await finishControllerWorktreeReclaim(workspaceRoot, `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g1`);
        if (!reclaimed) throw new Error("stale durable review worktree could not be reclaimed");
      }
    }
    const preparedWorktree = existsSync(durableWorktreePath)
      ? { path: durableWorktreePath, cleanup: async () => {} }
      : await worktreeFactory({ workspaceRoot, repository, pullRequestNumber: job.pullRequestNumber, generation: 1, headSha: job.headSha, baseSha: job.baseSha, runner, credential });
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
    const authorityDigest = reviewTreeAuthorityDigestV2({ repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, presetId: options.config.gjc?.preset ?? DEFAULT_GJC_PRESET, reviewConfigId: job.reviewConfigId, policyDigest, engineDigest: GJC_REVIEW_MASTER_PROMPT_DIGEST_V2, snapshotDigest: snapshot.digest });
    const treeId = `review-tree-${authorityDigest}`;
    const existing = options.repositories.readReviewAgentTreeV2(treeId);
    if (existing?.state === "COMPLETED") {
      await preparedWorktree.cleanup();
      let completedCandidate: ReviewTreeSynthesisCandidateV2;
      try {
        completedCandidate = options.repositories.reviewTreeSynthesisCandidateV2(treeId);
      } catch (error) {
        const detail = { phase: "controller", code: "completed_tree_synthesis_unavailable", treeId, reason: boundedRuntimeError(error) } as const;
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", "completed_tree_synthesis_unavailable", detail, "none", "controller") };
      }
      const completedVerdict = REVIEW_TREE_LANES_V2.some((lane) => completedCandidate.axisVerdicts[lane] === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "APPROVED";
      return { verdict: completedVerdict, detail: { phase: "publication", code: "completed_reuse", treeId, reused: true } };
    }
    if (existing?.state === "FAILED" || existing?.state === "CANCELLED") {
      await preparedWorktree.cleanup();
      const detail = { phase: "controller", code: existing.failureCode ?? "native_tree_terminal", treeId, preservedTerminalHistory: true } as const;
      return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "lane_exhausted", "controller_lanes_exhausted", detail, "none", "controller") };
    }
    const evidenceEpoch = job.evidenceEpoch ?? options.repositories.getReviewEvidenceEpoch(repository.id, job.pullRequestNumber, job.headSha, { baseSha: job.baseSha, reviewConfigId: job.reviewConfigId, policyDigest, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest }).digest;
    if (existing?.state === "FINALIZING") {
      const acceptedIntentId = existing.publicationIntentId;
      if (!acceptedIntentId || !existing.acceptedSynthesisDigest) {
        await preparedWorktree.cleanup();
        const detail = { phase: "reconciliation", code: "publication_ambiguous", treeId } as const;
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "publication_reconciliation", "publication_ambiguous", detail, "publication", "reconciliation") };
      }
      let recoveredCandidate: ReviewTreeSynthesisCandidateV2;
      let recoveredActionKey: string;
      let recoveredEvidenceEpoch = evidenceEpoch;
      try {
        recoveredCandidate = options.repositories.reviewTreeSynthesisCandidateV2(treeId);
        const recoveredPublication = options.repositories.readReviewTreeRecoverySnapshotV2(treeId).publication;
        recoveredEvidenceEpoch = recoveredPublication?.evidenceEpoch ?? evidenceEpoch;
        recoveredActionKey = recoveredPublication?.actionKey
          ?? `publish:${REVIEW_TREE_LANES_V2.some((lane) => recoveredCandidate.axisVerdicts[lane] === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "APPROVED"}:${evidenceEpoch}`;
      } catch (error) {
        await preparedWorktree.cleanup();
        const detail = { phase: "reconciliation", code: "publication_ambiguous", treeId, reason: boundedRuntimeError(error) } as const;
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "publication_reconciliation", "publication_ambiguous", detail, "publication", "reconciliation") };
      }
      const recoveredVerdict = REVIEW_TREE_LANES_V2.some((lane) => recoveredCandidate.axisVerdicts[lane] === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "APPROVED";
      const recoveredBody = renderFormalReview({ verdict: recoveredVerdict, summary: recoveredCandidate.summary, findings: recoveredCandidate.findings as never, verification: [], ciChecks: checks, limitations: recoveredCandidate.limitations, axisCoverage: recoveredCandidate.coverage, axisVerdicts: recoveredCandidate.axisVerdicts, reviewedHeadSha: job.headSha, baseSha: job.baseSha, evidenceDigest: snapshot.digest, marker: `review:${job.headSha}:${snapshot.digest.slice(0, 16)}` });
      const recoveredPublicationIntent = options.repositories.upsertReviewPublicationIntent({ repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, reviewConfigId: job.reviewConfigId, policyDigest, evidenceEpoch: recoveredEvidenceEpoch, ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }), ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }), actionKey: recoveredActionKey, verdict: recoveredVerdict, body: recoveredBody, jobId: job.id, descriptionIdentity: { snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, observedDescriptionDigest: description.observedDescriptionDigest }), observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest } });
      const publicationGateway: GhGateway = {
        ...gateway,
        run: async (args) => {
          if (args.includes("POST") && (!job.claimToken || !options.repositories.commitDashboardPublication(job.id, job.claimToken))) throw new DOMException("Review job was cancelled before publication", "AbortError");
          return gateway.run(args);
        },
      };
      if (options.repositories.actionReservationState(repository.id, job.pullRequestNumber, job.headSha, recoveredActionKey) === "COMPLETED") {
        try {
          const marker = await findPublishedVerdict(publicationGateway, recoveredVerdict, { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber, headSha: job.headSha }, recoveredBody, repository.commentOnSelfReview ?? true, false, job.requestAuthority === "manual");
          if (!marker) {
            await preparedWorktree.cleanup();
            const detail = { phase: "reconciliation", code: "publication_ambiguous", treeId, acceptedSynthesisDigest: existing.acceptedSynthesisDigest } as const;
            return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "publication_reconciliation", "publication_ambiguous", detail, "publication", "reconciliation") };
          }
          options.repositories.updateReviewPublicationIntent(recoveredPublicationIntent.id, "COMPLETED", { phase: "reconciliation", code: "publication_reconciled" });
          options.repositories.completeReviewAgentTreeV2(treeId, acceptedIntentId);
          await preparedWorktree.cleanup();
          return { verdict: recoveredVerdict, detail: { phase: "publication", code: "publication_reconciled", treeId } };
        } catch (error) {
          await preparedWorktree.cleanup();
          const detail = { phase: "reconciliation", code: "publication_ambiguous", treeId, reason: boundedRuntimeError(error) } as const;
          return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "publication_reconciliation", "publication_ambiguous", detail, "publication", "reconciliation") };
        }
      }
      const publication = await publishReview(recoveredVerdict, { repositories: options.repositories, repositoryId: repository.id, gateway: publicationGateway, pr: { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber, headSha: job.headSha }, body: recoveredBody, commentOnSelfReview: repository.commentOnSelfReview ?? true, allowDraft: job.requestAuthority === "manual", actionKey: recoveredPublicationIntent.actionKey, evidenceEpoch: recoveredEvidenceEpoch, ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }), ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }), baseSha: job.baseSha, reviewConfigId: job.reviewConfigId, policyDigest, publicationIntentId: recoveredPublicationIntent.id, descriptionIdentity: { snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, observedDescriptionDigest: description.observedDescriptionDigest }), observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest }, isCurrent: async () => {
        const current = await observeCoherentPullRequest(repository, job.pullRequestNumber, job.headSha);
        const requestCurrent = !job.requestAuthority || job.requestAuthority === "manual" || await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch);
        const checks = { open: current.pullRequest.state === "OPEN", draftAuthorized: !current.pullRequest.isDraft || job.requestAuthority === "manual", baseCurrent: current.pullRequest.baseRefOid.toLowerCase() === job.baseSha.toLowerCase(), descriptionCurrent: current.description.observedDescriptionDigest === description.observedDescriptionDigest, projectionCurrent: current.description.projection.projectionDigest === description.projection.projectionDigest, requestCurrent };
        if (Object.values(checks).some(value => !value)) throw new Error(`Native publication currentness mismatch: ${canonicalizeJson(checks)}`);
        return true;
      }, currentDisposition: async () => undefined, verifyMutationTarget: () => verifyMutationTarget(repository, job.pullRequestNumber, job.headSha, job.baseSha, job.reviewConfigId, policyDigest, { jobId: job.id, claimToken: job.claimToken! }, undefined, { observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest }, job.requestEpoch, job.ciFingerprint, repository.commentOnSelfReview ?? true, job.requestAuthority === "manual") });
      if (publication.kind === "published" || publication.kind === "reconciled") {
        options.repositories.updateReviewPublicationIntent(recoveredPublicationIntent.id, "COMPLETED", publication.detail);
        options.repositories.completeReviewAgentTreeV2(treeId, acceptedIntentId);
        await preparedWorktree.cleanup();
        return { verdict: recoveredVerdict, detail: { phase: "publication", code: publication.code, treeId } };
      }
      if (publication.kind === "deferred") {
        options.repositories.updateReviewPublicationIntent(recoveredPublicationIntent.id, "DEFERRED", publication.detail, publication.error instanceof Error ? publication.error.message : undefined, publication.retryNotBefore);
        await preparedWorktree.cleanup();
        const detail = { phase: "publication", code: publication.code, treeId } as const;
        return { verdict: recoveredVerdict, detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", publication.code, detail, "publication", "publication", publication.retryNotBefore) };
      }
      const detail = { phase: "publication", code: publication.code, treeId } as const;
      options.repositories.updateReviewPublicationIntent(recoveredPublicationIntent.id, publication.kind === "stale" ? "RELEASED" : "AMBIGUOUS", publication.detail, publication.kind === "ambiguous" ? boundedRuntimeError(publication.error) : publication.code);
      if (publication.kind === "stale") options.repositories.releaseReviewTreePublicationIntentV2(treeId, acceptedIntentId, publication.code);
      await preparedWorktree.cleanup();
      return { verdict: recoveredVerdict, detail, completion: executionCompletion(job, publication.kind === "ambiguous" ? "publication_reconciliation" : "stale_request", publication.code, detail, "none", publication.kind === "ambiguous" ? "reconciliation" : "publication") };
    }
    const tree = options.repositories.admitReviewAgentTreeV2({ id: treeId, authorityDigest, repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, presetId: options.config.gjc?.preset ?? DEFAULT_GJC_PRESET, reviewConfigId: job.reviewConfigId, policyDigest, engineDigest: GJC_REVIEW_MASTER_PROMPT_DIGEST_V2, snapshotDigest: snapshot.digest });
    if (!tree.leaseToken) throw new Error("native review tree admission did not return a lease");
    const worktree = preparedWorktree;
    const statePath = resolve(environment.PARANG_GJC_AGENT_DIR ?? resolve(".gjc-agent"), "review-trees", tree.id);
    const factsPath = resolve(workspaceRoot, `.review-tree-facts-${tree.id}`);
    try {
      let launched: Awaited<ReturnType<typeof runGjcProductionTree>>;
      try {
        launched = await (options.seams?.launchTree ?? runGjcProductionTree)({
        repositories: options.repositories,
        tree,
        snapshot,
        worktreePath: worktree.path,
        factsPath,
        statePath,
        workerPath: options.seams?.launchTree === undefined ? required(environment, "PARANG_GJC_TREE_WORKER") : (environment.PARANG_GJC_TREE_WORKER ?? "/native-tree-worker"),
        bwrapPath: options.seams?.launchTree === undefined ? required(environment, "PARANG_BWRAP_PATH") : (environment.PARANG_BWRAP_PATH ?? "/bwrap"),
        modelTransport: requiredModelTransport(options.modelTransport),
        evidenceEpoch,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        descriptionIdentity: { snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, observedDescriptionDigest: description.observedDescriptionDigest }), observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest },
        publication: { jobId: job.id, bodyForCandidate: (candidate) => renderFormalReview({ verdict: REVIEW_TREE_LANES_V2.some((lane) => candidate.axisVerdicts[lane] === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "APPROVED", summary: candidate.summary, findings: candidate.findings as never, verification: [], ciChecks: checks, limitations: candidate.limitations, axisCoverage: candidate.coverage, axisVerdicts: candidate.axisVerdicts, reviewedHeadSha: job.headSha, baseSha: job.baseSha, evidenceDigest: snapshot.digest, marker: `review:${job.headSha}:${snapshot.digest.slice(0, 16)}` }) },
        ...(activeJobAborters.get(job.id)?.signal === undefined ? {} : { signal: activeJobAborters.get(job.id)!.signal }),
        actionKeyForCandidate: (candidate) => `publish:${REVIEW_TREE_LANES_V2.some((lane) => candidate.axisVerdicts[lane] === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "APPROVED"}:${evidenceEpoch}`,
        onWorkerStarted: (pid) => workerPids.add(pid),
          onWorkerExited: (pid) => workerPids.delete(pid),
        });
      } catch (error) {
        const detail = { phase: "controller", code: "native_tree_runtime_failure", treeId, reason: boundedRuntimeError(error) } as const;
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", "native_tree_runtime_failure", detail, "none", "controller") };
      }
      const candidate = launched.candidate;
      if (!candidate || !launched.acceptedSynthesisDigest || !launched.publicationIntentId) {
        const detail = { phase: "controller", code: "native_tree_incomplete", treeId } as const;
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", "native_tree_incomplete", detail, "none", "controller") };
      }
      const changes = REVIEW_TREE_LANES_V2.some((lane) => candidate.axisVerdicts[lane] === "CHANGES_REQUESTED");
      const verdict = changes ? "CHANGES_REQUESTED" : "APPROVED";
      const body = renderFormalReview({ verdict, summary: candidate.summary, findings: candidate.findings as never, verification: [], ciChecks: checks, limitations: candidate.limitations, axisCoverage: candidate.coverage, axisVerdicts: candidate.axisVerdicts, reviewedHeadSha: job.headSha, baseSha: job.baseSha, evidenceDigest: snapshot.digest, marker: `review:${job.headSha}:${snapshot.digest.slice(0, 16)}` });
      const publicationIntent = options.repositories.upsertReviewPublicationIntent({ repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, reviewConfigId: job.reviewConfigId, policyDigest: tree.policyDigest ?? tree.presetId, evidenceEpoch, ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }), ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }), actionKey: `publish:${verdict}:${evidenceEpoch}`, verdict, body, jobId: job.id, descriptionIdentity: { snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, observedDescriptionDigest: description.observedDescriptionDigest }), observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest } });
      const publicationGateway: GhGateway = {
        ...gateway,
        run: async (args) => {
          if (args.includes("POST") && (!job.claimToken || !options.repositories.commitDashboardPublication(job.id, job.claimToken))) throw new DOMException("Review job was cancelled before publication", "AbortError");
          return gateway.run(args);
        },
      };
      const publication = await publishReview(verdict, { repositories: options.repositories, repositoryId: repository.id, gateway: publicationGateway, pr: { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber, headSha: job.headSha }, body, commentOnSelfReview: repository.commentOnSelfReview ?? true, allowDraft: job.requestAuthority === "manual", actionKey: publicationIntent.actionKey, evidenceEpoch, ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }), ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }), baseSha: job.baseSha, reviewConfigId: job.reviewConfigId, ...(tree.policyDigest === undefined ? {} : { policyDigest: tree.policyDigest }), publicationIntentId: publicationIntent.id, descriptionIdentity: { snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, observedDescriptionDigest: description.observedDescriptionDigest }), observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest }, isCurrent: async () => {
        const current = await observeCoherentPullRequest(repository, job.pullRequestNumber, job.headSha);
        const requestCurrent = !job.requestAuthority || job.requestAuthority === "manual" || await reviewRequestAuthorityIsCurrent(repository, job.pullRequestNumber, job.headSha, job.requestEpoch);
        const checks = { open: current.pullRequest.state === "OPEN", draftAuthorized: !current.pullRequest.isDraft || job.requestAuthority === "manual", baseCurrent: current.pullRequest.baseRefOid.toLowerCase() === job.baseSha.toLowerCase(), descriptionCurrent: current.description.observedDescriptionDigest === description.observedDescriptionDigest, projectionCurrent: current.description.projection.projectionDigest === description.projection.projectionDigest, requestCurrent };
        if (Object.values(checks).some(value => !value)) throw new Error(`Native publication currentness mismatch: ${canonicalizeJson(checks)}`);
        return true;
      }, currentDisposition: async () => undefined, verifyMutationTarget: () => verifyMutationTarget(repository, job.pullRequestNumber, job.headSha, job.baseSha, job.reviewConfigId, policyDigest, { jobId: job.id, claimToken: job.claimToken! }, undefined, { observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest }, job.requestEpoch, job.ciFingerprint, repository.commentOnSelfReview ?? true, job.requestAuthority === "manual") });
      if (publication.kind === "published" || publication.kind === "reconciled") {
        options.repositories.updateReviewPublicationIntent(publicationIntent.id, "COMPLETED", publication.detail);
        options.repositories.completeReviewAgentTreeV2(tree.id, launched.publicationIntentId);
        return { verdict, detail: { phase: "publication", code: publication.code, publicationBody: body, treeId } };
      }
      if (publication.kind === "deferred") {
        options.repositories.updateReviewPublicationIntent(publicationIntent.id, "DEFERRED", publication.detail, publication.error instanceof Error ? publication.error.message : undefined, publication.retryNotBefore);
        const detail = { phase: "publication", code: publication.code, treeId } as const;
        return { verdict, detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", publication.code, detail, "publication", "publication", publication.retryNotBefore) };
      }
      const detail = { phase: "publication", code: publication.code, treeId } as const;
      options.repositories.updateReviewPublicationIntent(publicationIntent.id, publication.kind === "stale" ? "RELEASED" : "AMBIGUOUS", publication.detail, publication.kind === "ambiguous" ? boundedRuntimeError(publication.error) : publication.code);
      if (publication.kind === "stale") options.repositories.releaseReviewTreePublicationIntentV2(tree.id, launched.publicationIntentId!, publication.code);
      return { verdict, detail, completion: executionCompletion(job, publication.kind === "ambiguous" ? "publication_reconciliation" : "stale_request", publication.code, detail, "none", publication.kind === "ambiguous" ? "reconciliation" : "publication") };
    } finally {
      const finalState = options.repositories.readReviewAgentTreeV2(tree.id)?.state;
      if (finalState === "COMPLETED" || finalState === "FAILED" || finalState === "CANCELLED") await worktree.cleanup();
    }
  };
  return {
    githubLogin: viewer.login,
    rateLimitGate: startupGate,
    async reapControllerRuntime(): Promise<void> {
      for (const aborter of activeJobAborters.values()) aborter.abort(new DOMException("daemon shutdown", "AbortError"));
      for (const pid of workerPids) {
        try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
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
    clearCiFailure,
    discoverCompletedReviews,
    async resolvePullRequest(repository, pullRequestNumber) {
      if (repository.provider !== "github") throw new TypeError(`Unsupported production provider ${repository.provider}`);
      const initial = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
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
        snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber, headSha: pullRequest.headRefOid, baseSha: pullRequest.baseRefOid, observedDescriptionDigest: coherent.description.observedDescriptionDigest }),
        observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        projectionDigest: coherent.description.projection.projectionDigest,
        intentProjection: coherent.description.projection,
      };
    },
    async discoverOpenPullRequests(repository): Promise<readonly CiObservation[]> {
      if (repository.provider !== "github" || !gateway.listReviewRequestedPullRequests) throw new Error("Authenticated GitHub review-request discovery is unavailable");
      const pullRequests = await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name });
      const requested: { readonly pr: typeof pullRequests[number]; readonly requestedAt: string | undefined; readonly description?: ReturnType<typeof createDescriptionObservationV1> }[] = [];
      let next = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          const index = next++;
          const pr = pullRequests[index];
          if (pr === undefined) return;
          const current = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pr.number });
          options.repositories.recordPullRequestAuthor(repository.id, pr.number, current.authorLogin);
          const exactOpen = current.state.toUpperCase() === "OPEN" && !current.isDraft && current.headRefOid.toLowerCase() === pr.headSha.toLowerCase() && current.baseRefOid.toLowerCase() === pr.baseSha.toLowerCase();
          const description = typeof current.title === "string" && typeof current.body === "string"
            ? createDescriptionObservationV1({ title: current.title, body: current.body })
            : undefined;
          const decision = exactOpen ? await reviewRequestDecision(repository, pr.number, pullRequests, pr.headSha) : undefined;
          requested.push({ pr, requestedAt: decision?.kind === "requested" ? decision.requestEpoch : undefined, ...(description === undefined ? {} : { description }) });
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, pullRequests.length) }, () => worker()));
      return requested.filter(({ requestedAt }) => requestedAt !== undefined).map(({ pr, requestedAt, description }) => ({
        repositoryId: repository.id,
        pullRequestNumber: pr.number,
        headSha: pr.headSha,
        status: "PENDING" as const,
        ...(requestedAt === undefined ? {} : { reviewRequestAt: requestedAt }),
        baseSha: pr.baseSha,
        reviewConfigId: storedReviewConfigId(repository),
        ...(description === undefined ? {} : { snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: pr.number, headSha: pr.headSha, baseSha: pr.baseSha, observedDescriptionDigest: description.observedDescriptionDigest }), observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, intentProjection: description.projection }),
      }));
    },
    async reconcileAmbiguousPublication(repository, pullRequestNumber, headSha, verdict, actionKey): Promise<void> {
      if (verdict === "OWNER_CONFIRMATION_REQUIRED") {
        throw new Error("Owner-confirmation outcomes are never publishable");
      }
      const intents = options.repositories.listReviewPublicationIntentsForAction(repository.id, pullRequestNumber, headSha, actionKey);
      const ownerJobId = options.repositories.actionReservationJobId(repository.id, pullRequestNumber, headSha, actionKey);
      const intent = intents.find((candidate) => candidate.jobId === ownerJobId && (candidate.state === "AMBIGUOUS" || candidate.state === "RECONCILING"))
        ?? intents.find((candidate) => candidate.state === "AMBIGUOUS" || candidate.state === "RECONCILING")
        ?? intents[0];
      const reservationState = options.repositories.actionReservationState(repository.id, pullRequestNumber, headSha, actionKey);
      if (reservationState === "RESERVED") return;
      if (actionKey === "publish-ci:CHANGES_REQUESTED") {
        const body = actionBody(options.repositories.actionReservationDetail(repository.id, pullRequestNumber, headSha, actionKey));
        const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha };
        const existing = await findPublishedVerdict(gateway, "CHANGES_REQUESTED", pr, body, repository.commentOnSelfReview ?? true, true);
        if (existing) {
          const recoveredDescription = intent === undefined ? undefined : sealedDescriptionIdentity(repository.id, pullRequestNumber, headSha, intent.baseSha, intent.observedDescriptionDigest, intent.projectionDigest);
          if (recoveredDescription === undefined || intent === undefined) throw new Error("CI publication reconciliation has no complete description identity");
          options.repositories.releaseAmbiguousActionReservation(repository.id, pullRequestNumber, headSha, actionKey);
          const recovered = options.repositories.reserveAction(repository.id, pullRequestNumber, headSha, actionKey, { body, snapshotKey: recoveredDescription.snapshotKey, observedDescriptionDigest: recoveredDescription.observedDescriptionDigest, projectionDigest: recoveredDescription.projectionDigest, ...(intent.requestEpoch === undefined ? {} : { requestEpoch: intent.requestEpoch }), ...(intent.ciFingerprint === undefined ? {} : { ciFingerprint: intent.ciFingerprint }) }, undefined, undefined, intent.evidenceEpoch, recoveredDescription);
          if (!recovered) throw new Error("CI publication reservation cannot be recovered");
          options.repositories.completeActionReservation(repository.id, pullRequestNumber, headSha, actionKey, recovered.claimToken);
          return;
        }
        const observation = await refreshCi(repository, pullRequestNumber, headSha);
        if (observation?.status === "FAILED") await publishCiFailure(observation);
        else options.repositories.confirmAmbiguousActionAbsent(repository.id, pullRequestNumber, headSha, actionKey);
        return;
      }
      const actionDetail = options.repositories.actionReservationDetail(repository.id, pullRequestNumber, headSha, actionKey);
      const nativeBinding = actionDetail !== undefined && actionDetail !== null && !Array.isArray(actionDetail) && typeof actionDetail === "object"
        ? actionDetail as Readonly<Record<string, JsonValue>>
        : undefined;
      const nativeBindingRow = options.repositories.reviewTreePublicationBindingV2(repository.id, pullRequestNumber, headSha, actionKey);
      const nativeTreeId = typeof nativeBinding?.treeId === "string" ? nativeBinding.treeId : nativeBindingRow?.treeId;
      const nativePublicationIntentId = typeof nativeBinding?.publicationIntentId === "string" ? nativeBinding.publicationIntentId : nativeBindingRow?.publicationIntentId;
      const completedDetail = options.repositories.getCompletedReviewDetail(repository.id, pullRequestNumber, headSha);
      const identity = options.repositories.getReviewIdentity(repository.id, pullRequestNumber, headSha);
      if (!identity) throw new Error("Ambiguous publication has no durable review identity");
      const recoveredDescription = sealedDescriptionIdentity(repository.id, pullRequestNumber, headSha, identity.baseSha, identity.observedDescriptionDigest, identity.projectionDigest);
      if (recoveredDescription === undefined) throw new Error("Ambiguous publication has no complete description identity");
      const actionEvidenceEpoch = typeof nativeBinding?.evidenceEpoch === "string" ? nativeBinding.evidenceEpoch : undefined;
      const recoveredEvidenceEpoch = intent?.evidenceEpoch ?? actionEvidenceEpoch;
      const body = intent?.body ?? (actionDetail === undefined ? publicationBody(completedDetail) : actionBody(actionDetail));
      if (ownerJobId !== undefined) {
        const existing = await findPublishedVerdict(gateway, verdict, { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha }, body, repository.commentOnSelfReview ?? true, true, ownerJobId !== undefined && options.repositories.reviewJobRequestAuthority(ownerJobId) === "manual");
        if (existing) {
          if (options.repositories.releaseAmbiguousActionReservation(repository.id, pullRequestNumber, headSha, actionKey)) {
            const recovered = options.repositories.reserveAction(repository.id, pullRequestNumber, headSha, actionKey, { body, snapshotKey: recoveredDescription.snapshotKey, observedDescriptionDigest: recoveredDescription.observedDescriptionDigest, projectionDigest: recoveredDescription.projectionDigest, ...(intent?.requestEpoch === undefined ? {} : { requestEpoch: intent.requestEpoch }), ...(intent?.ciFingerprint === undefined ? {} : { ciFingerprint: intent.ciFingerprint }) }, undefined, ownerJobId, recoveredEvidenceEpoch, recoveredDescription);
            if (!recovered) throw new Error("Publication reservation cannot be recovered after confirmation");
            options.repositories.completeActionReservation(repository.id, pullRequestNumber, headSha, actionKey, recovered.claimToken);
          }
          for (const candidate of intents) {
            if (candidate.state !== "COMPLETED" && candidate.state !== "RELEASED") options.repositories.updateReviewPublicationIntent(candidate.id, "COMPLETED", { phase: "reconciliation", code: "publication_reconciled" });
          }
          if (nativeTreeId !== undefined && nativePublicationIntentId !== undefined) options.repositories.completeReviewAgentTreeV2(nativeTreeId, nativePublicationIntentId);
          options.repositories.resolvePublicationReconciledJob(ownerJobId);
          for (const candidate of intents) {
            if (candidate.jobId !== undefined && candidate.jobId !== ownerJobId) options.repositories.resolvePublicationReconciledJob(candidate.jobId);
          }
        } else if (reservationState === "COMPLETED") {
          return;
        } else {
          const current = await isCurrentPublication(repository, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId, controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET), undefined, ownerJobId, recoveredDescription, intent?.requestEpoch, intent?.ciFingerprint);
          const releasedAfterConfirmedAbsence = reservationState === "RELEASED" && actionDetail !== null && typeof actionDetail === "object" && !Array.isArray(actionDetail) && (actionDetail as Record<string, unknown>).outcome === "CONFIRMED_ABSENT";
          const absent = releasedAfterConfirmedAbsence || options.repositories.confirmAmbiguousActionAbsent(repository.id, pullRequestNumber, headSha, actionKey);
          if (absent && current) {
            for (const candidate of intents) {
              if (candidate.jobId !== undefined) options.repositories.requeuePublicationIntentJob(candidate.jobId, candidate.id, { phase: "reconciliation", code: "publication_marker_absent" });
            }
          } else if (absent) {
            for (const candidate of intents) options.repositories.updateReviewPublicationIntent(candidate.id, "RELEASED", { phase: "reconciliation", code: "publication_marker_absent", staleHead: true }, "marker absent on stale owner head");
            await rolloverLatestHead(repository.id, pullRequestNumber, headSha);
          } else {
            // If durable action state changed concurrently, leave the owner
            // for the next reconciliation turn rather than guessing.
            return;
          }
        }
        return;
      }
      const outcome = await publishReview(verdict, {
        repositories: options.repositories,
        repositoryId: repository.id,
        gateway,
        isCurrent: () => isCurrentPublication(repository, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId, controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET), undefined, ownerJobId, recoveredDescription, intent?.requestEpoch, intent?.ciFingerprint),
        currentDisposition: () => publicationDisposition(repository, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId, controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET), ownerJobId, recoveredDescription, intent?.requestEpoch, intent?.ciFingerprint),
        pr: { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha },
        body,
        ...(ownerJobId === undefined ? {} : { jobId: ownerJobId }),
        baseSha: identity.baseSha,
        reviewConfigId: identity.reviewConfigId,
        ...(intent?.requestEpoch === undefined ? {} : { requestEpoch: intent.requestEpoch }),
        ...(intent?.ciFingerprint === undefined ? {} : { ciFingerprint: intent.ciFingerprint }),
        ...(recoveredEvidenceEpoch === undefined ? {} : { evidenceEpoch: recoveredEvidenceEpoch }),
        commentOnSelfReview: repository.commentOnSelfReview ?? true,
        allowDraft: ownerJobId !== undefined && options.repositories.reviewJobRequestAuthority(ownerJobId) === "manual",
        verifyMutationTarget: () => verifyMutationTarget(
          repository,
          pullRequestNumber,
          headSha,
          identity.baseSha,
          identity.reviewConfigId,
          controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET),
          undefined,
          ownerJobId,
          recoveredDescription,
          intent?.requestEpoch,
          intent?.ciFingerprint,
          repository.commentOnSelfReview ?? true,
          ownerJobId !== undefined && options.repositories.reviewJobRequestAuthority(ownerJobId) === "manual",
        ),
        actionKey,
        descriptionIdentity: recoveredDescription,
      });
      if (outcome.kind === "stale") {
        options.repositories.confirmAmbiguousActionAbsent(repository.id, pullRequestNumber, headSha, actionKey);
        await rolloverLatestHead(repository.id, pullRequestNumber, headSha);
        if (intent !== undefined) options.repositories.updateReviewPublicationIntent(intent.id, "RELEASED", outcome.detail, outcome.code);
      } else if (outcome.kind === "published" || outcome.kind === "reconciled") {
        if (intent !== undefined) options.repositories.updateReviewPublicationIntent(intent.id, "COMPLETED", outcome.detail);
        if (nativeTreeId !== undefined && nativePublicationIntentId !== undefined) options.repositories.completeReviewAgentTreeV2(nativeTreeId, nativePublicationIntentId);
      } else if (outcome.kind === "deferred") {
        if (intent !== undefined) options.repositories.updateReviewPublicationIntent(intent.id, "DEFERRED", outcome.detail, outcome.error instanceof Error ? outcome.error.message : undefined, outcome.retryNotBefore);
      } else if (intent !== undefined) {
        options.repositories.updateReviewPublicationIntent(intent.id, "AMBIGUOUS", outcome.detail, outcome.kind === "ambiguous" ? boundedRuntimeError(outcome.error) : outcome.code);
      }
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
        const detail = { phase: "controller", code: "native_tree_runtime_failure", reason: boundedRuntimeError(error) } as const;
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", "native_tree_runtime_failure", detail, "none", "controller") };
      } finally { activeJobAborters.delete(job.id); }


    },
    diagnose: ({ component, error }) => new StructuredLogger().error("production daemon worker failed", { component, error }),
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
    if (liveClaim !== undefined && (liveClaim.claimToken === undefined || !options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken))) return false;
    const authorityJobId = liveClaim?.jobId ?? ownerJobId;
    const manualAuthority = authorityJobId !== undefined && options.repositories.reviewJobRequestAuthority(authorityJobId) === "manual";
    const observed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    const observedDescription = expectedDescription !== undefined && typeof observed.title === "string" && typeof observed.body === "string"
      ? createDescriptionObservationV1({ title: observed.title, body: observed.body })
      : undefined;
    if (observed.state !== "OPEN" || (observed.isDraft && !manualAuthority) || observed.headRefOid.toLowerCase() !== headSha.toLowerCase() ||
      (baseSha !== undefined && observed.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) ||
      (expectedDescription !== undefined && (observedDescription === undefined || observedDescription.observedDescriptionDigest !== expectedDescription.observedDescriptionDigest || observedDescription.projection.projectionDigest !== expectedDescription.projectionDigest)) ||
      (reviewConfigId !== undefined && options.repositories.getEnabledRepository(repository.id)?.reviewConfigId !== reviewConfigId) ||
      controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) !== reviewPolicyId) return false;
    if (!manualAuthority && !await reviewRequestAuthorityIsCurrent(repository, pullRequestNumber, headSha, expectedRequestEpoch)) return false;
    const checks = await observeChecks(repository, { owner: repository.owner, repo: repository.name, number: pullRequestNumber }, headSha);
    const confirmed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    const confirmedDescription = expectedDescription !== undefined && typeof confirmed.title === "string" && typeof confirmed.body === "string"
      ? createDescriptionObservationV1({ title: confirmed.title, body: confirmed.body })
      : undefined;
    return (liveClaim === undefined || (liveClaim.claimToken !== undefined && options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken))) &&
      confirmed.state === "OPEN" && (!confirmed.isDraft || manualAuthority) && confirmed.headRefOid.toLowerCase() === headSha.toLowerCase() &&
      (baseSha === undefined || confirmed.baseRefOid.toLowerCase() === baseSha.toLowerCase()) &&
      (expectedDescription === undefined || (confirmedDescription !== undefined && confirmedDescription.observedDescriptionDigest === expectedDescription.observedDescriptionDigest && confirmedDescription.projection.projectionDigest === expectedDescription.projectionDigest)) &&
      (reviewConfigId === undefined || options.repositories.getEnabledRepository(repository.id)?.reviewConfigId === reviewConfigId) &&
      controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) === reviewPolicyId &&
      (expectedCiFingerprint === undefined || normalizedCiFingerprint(repository, headSha, confirmed.baseRefOid, checks) === expectedCiFingerprint) &&
      !checks.some((check) => !isNeedsHuman(check) && check.running === true) &&
      (!requiresPassedCi(repository) || ciProofPassed(repository, checks));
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
  ): Promise<"head_changed" | "base_changed" | "description_changed" | "request_not_active" | "review_config_changed" | "controller_policy_changed" | "ci_running" | "ci_not_authorized" | "publication_marker_absent"> {
    const observed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    if (observed.headRefOid.toLowerCase() !== headSha.toLowerCase()) return "head_changed";
    if (baseSha !== undefined && observed.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) return "base_changed";
    if (expectedDescription !== undefined) {
      if (typeof observed.title !== "string" || typeof observed.body !== "string") return "description_changed";
      const observedDescription = createDescriptionObservationV1({ title: observed.title, body: observed.body });
      if (observedDescription.observedDescriptionDigest !== expectedDescription.observedDescriptionDigest || observedDescription.projection.projectionDigest !== expectedDescription.projectionDigest) return "description_changed";
    }
    if (reviewConfigId !== undefined && options.repositories.getEnabledRepository(repository.id)?.reviewConfigId !== reviewConfigId) return "review_config_changed";
    if (controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) !== reviewPolicyId) return "controller_policy_changed";
    const manualAuthority = ownerJobId !== undefined && options.repositories.reviewJobRequestAuthority(ownerJobId) === "manual";
    if (observed.state !== "OPEN" || (observed.isDraft && !manualAuthority) || (!manualAuthority && !await reviewRequestAuthorityIsCurrent(repository, pullRequestNumber, headSha, expectedRequestEpoch))) return "request_not_active";
    const checks = await observeChecks(repository, { owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    if (checks.some((check) => !isNeedsHuman(check) && check.running === true)) return "ci_running";
    if (expectedCiFingerprint !== undefined && normalizedCiFingerprint(repository, headSha, observed.baseRefOid, checks) !== expectedCiFingerprint) return "ci_not_authorized";
    return "publication_marker_absent";
  }

  /** Re-observes a superseding PR head before recording its CI and scheduling a fresh exact-head review. */
  async function rolloverLatestHead(repositoryId: string, pullRequestNumber: number, staleHeadSha: string): Promise<void> {
    const repository = options.repositories.getEnabledRepository(repositoryId);
    if (!repository || repository.provider !== "github") return;
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    const before = await gateway.getPullRequest(pr);
    if (before.state !== "OPEN" || before.isDraft) return;
    let coherent: CoherentPullRequestObservation;
    try {
      coherent = await observeCoherentPullRequest(repository, pullRequestNumber, before.headRefOid);
    } catch {
      // A superseding head/description that cannot be observed coherently is
      // not admissible; leave the stale predecessor terminal and retry from
      // the next authenticated lifecycle turn.
      return;
    }
    const confirmed = coherent.pullRequest;
    if (confirmed.state !== "OPEN" || confirmed.isDraft || confirmed.headRefOid.toLowerCase() === staleHeadSha.toLowerCase()) return;
    const authority = await freshReviewRequestAuthority(repository, pullRequestNumber, confirmed.headRefOid);
    if (authority.kind !== "requested") return;
    options.repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId,
      pullRequestNumber,
      headSha: confirmed.headRefOid,
      baseSha: confirmed.baseRefOid,
      observedDescriptionDigest: coherent.description.observedDescriptionDigest,
      projectionDigest: coherent.description.projection.projectionDigest,
      projection: coherent.description.projection,
    });
    options.repositories.upsertReviewRequest({ repositoryId, pullRequestNumber, headSha: confirmed.headRefOid, source: "poll", requestedAt: authority.requestEpoch, requestEpoch: authority.requestEpoch });
    const currentRepository = options.repositories.getEnabledRepository(repositoryId);
    if (!currentRepository || currentRepository.provider !== "github" || !currentRepository.reviewConfigId) return;
    const status = ciStatus(currentRepository, coherent.checks);
    options.repositories.recordCiAndEnqueue(
      repositoryId,
      pullRequestNumber,
      confirmed.headRefOid,
      status,
      undefined,
      {
        baseSha: confirmed.baseRefOid,
        reviewConfigId: currentRepository.reviewConfigId,
        requestEpoch: authority.requestEpoch,
        observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        projectionDigest: coherent.description.projection.projectionDigest,
      },
      coherent.checks.some((check) => !isNeedsHuman(check) && check.running === true),
    );
  }
}

function requiredModelTransport(transport: GjcHostModelTransport | undefined): GjcHostModelTransport {
  if (transport === undefined) throw new Error("production host model transport must be constructed before runtime startup");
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
  return messages.join("; caused by: ").replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 2_000);
}
function normalizedCiFingerprint(
  repository: Pick<RepositoryConfig, "requiredCiChecks">,
  headSha: string,
  baseSha: string,
  checks: readonly { readonly name: string; readonly state: string; readonly bucket: string; readonly running?: boolean; readonly link: string | null; readonly needsHuman?: boolean }[],
): string {
  const required = [...(repository.requiredCiChecks ?? [])].sort();
  const requiredSet = new Set(required);
  const evidence = checks
    .filter((check) => !isNeedsHuman(check) && (required.length === 0 || requiredSet.has(check.name)))
    .map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, running: check.running === true }))
    .sort((left, right) => canonicalizeJson(left).localeCompare(canonicalizeJson(right)));
  return sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), baseSha: baseSha.toLowerCase(), requiredChecks: required, evidence }));
}

function actionBody(detail: JsonValue | undefined): string {
  if (detail === undefined || detail === null || Array.isArray(detail) || typeof detail !== "object") throw new Error("Publication reservation has no durable body");
  const body = (detail as Readonly<Record<string, JsonValue>>).body;
  if (typeof body !== "string" || body.length === 0) throw new Error("Publication reservation has no durable body");
  return body;
}
function publicationBody(detail: JsonValue | undefined): string {
  if (detail === undefined || detail === null || Array.isArray(detail) || typeof detail !== "object") throw new Error("Completed review has no durable publication detail");
  const body = (detail as Readonly<Record<string, JsonValue>>).publicationBody;
  if (typeof body !== "string" || body.length === 0) throw new Error("Completed review has no durable publication body");
  return body;
}
