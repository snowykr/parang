import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { requiresPassedCi, type ParangConfig, type RepositoryConfig } from "../config/types.js";
import { createGhGateway, type GhGateway, type PullRequestCheck } from "../github-user/gh-gateway.js";
import type { CoherentPullRequestObservation } from "../github-user/gh-gateway-pr.js";
import { createDescriptionObservationV1 } from "../github-user/pr-intent.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import type { CompletedReviewObservation, CompletedReviewState, Repositories, RetryableFailedJob } from "../storage/repositories.js";
import { descriptionIdentityIsCurrent, makeDescriptionSnapshotKey, type LegacyPublicationStaleCandidate, type LegacyPublicationStaleRemoteDecision, type PublicationDescriptionIdentityInput, type ReviewCompletion, type ReviewEvidenceEpoch } from "../storage/repository-types.js";
import { MERGED_REVIEW_RETENTION_MS } from "../storage/repository-work.js";
import type { CiObservation } from "../workers/ci-gate.js";
import type { DaemonRuntime } from "../cli/main.js";
import type { RetryReviewRequestResult } from "../cli/daemon/lifecycle.js";
import { StructuredLogger } from "../observability/logger.js";
import { bunCommandRunner, ciProofPassed, ciStatus, githubHost, isNeedsHuman, required, storedReviewConfigId } from "./production-command.js";
import { GjcLaneGenerationExhaustedError, runGjcReviewController, type GjcLaneLauncher } from "./gjc-review-controller.js";
import { GjcControllerSummaryRejectedError } from "./review-controller-contract.js";
import { DEFAULT_GJC_PRESET } from "../config/gjc-preset.js";
import { createProductionLaneLauncher } from "./gjc-production-lane-launcher.js";
import type { GjcHostModelTransport } from "./gjc-production-lane-launcher.js";
import { ExactHeadSnapshotError, materializeExactHeadSnapshot } from "./gjc-exact-head-snapshot.js";
import { createReviewFactSnapshotV1, type ReviewFactSnapshotV1 } from "./gjc-lane-broker.js";
import { controllerPolicyDigestV1, type ControllerSynthesisDecisionV2 } from "../../contracts/review-controller-v1/contract.js";
import { publishReview } from "../workers/publication.js";
import { renderCiFailureReview, renderFormalReview } from "../review/renderer.js";
import { findPublishedVerdict, type MutationTarget } from "../github-user/publisher.js";
import { ControllerWorktreeExistsError, createControllerWorktree, isControllerWorktreeQuarantineName, parseControllerWorktreeName, reclaimControllerWorktree } from "./gjc-controller-worktree.js";
import { classifyControllerWorktreeOwnership, reconcileClosedControllerWorkspaces, reconcileControllerWorkspaces, type ControllerWorktreeEvidence } from "./gjc-controller-worktree-recovery.js";
import type { GjcControllerSessionFactory } from "./gjc-controller-session.js";
import { preflightGjcReviewSeccompInstallation } from "../providers/gjc-review-seccomp.js";
import { probeGjcReviewSandboxNamespace } from "../providers/gjc-review-sandbox.js";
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

class ControllerWorktreeOwnershipError extends Error {
  readonly classification: "active" | "ambiguous" | "refused";

  constructor(classification: "active" | "ambiguous" | "refused", message: string) {
    super(message);
    this.name = "ControllerWorktreeOwnershipError";
    this.classification = classification;
  }
}

export interface ProductionRuntimeOptions {
  readonly config: ParangConfig; readonly repositories: Repositories; readonly runner?: CommandRunner;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Host-owned resolved model/auth transport. It is never exposed to a lane. */
  readonly modelTransport?: GjcHostModelTransport;
  readonly metrics?: ControlPlaneMetrics;
  /** Hermetic integration seams; production uses the concrete defaults. */
  readonly seams?: Readonly<{
    readonly gateway?: GhGateway;
    readonly launchLane?: GjcLaneLauncher;
    readonly createWorktree?: typeof createControllerWorktree;
    readonly materializeSnapshot?: typeof materializeExactHeadSnapshot;
    readonly sessionFactory?: GjcControllerSessionFactory;
  }>;
}

/** Creates the production daemon runtime with authenticated GitHub and isolated controller lanes. */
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
  const workerPids = new Set<number>();
  const activeReviewAborters = new Map<string, AbortController>();
  const activeJobAborters = new Map<string, AbortController>();
  if (options.seams?.launchLane === undefined) {
    preflightGjcReviewSeccompInstallation();
    const workerPath = required(environment, "PARANG_GJC_LANE_WORKER");
    probeGjcReviewSandboxNamespace({
      bwrapPath: required(environment, "PARANG_BWRAP_PATH"),
      runtimePaths: [process.execPath, dirname(dirname(resolve(workerPath))), resolve("node_modules"), "/usr", "/bin", "/lib", "/lib64"],
      ipcFd: 3,
      launcher: [process.execPath, resolve(workerPath)],
    });
  }
  const laneLauncher = options.seams?.launchLane ?? createProductionLaneLauncher({
    bwrapPath: required(environment, "PARANG_BWRAP_PATH"),
    workerPath: required(environment, "PARANG_GJC_LANE_WORKER"),
    modelTransport: requiredModelTransport(options.modelTransport),
    laneTimeoutMs: positiveIntegerFromEnvironment(environment, "PARANG_GJC_LANE_TIMEOUT_MS", 300_000),
    ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
    onWorkerStarted: (pid) => workerPids.add(pid),
    onWorkerExited: (pid) => workerPids.delete(pid),
  });
  const workspaceRoot = required(environment, "PARANG_WORKSPACE_ROOT");
  const activeWorktreePaths = new Set<string>();
  const worktreeRecoveryDiagnose = (error: unknown): void => {
    options.repositories.appendAudit(null, "controller.worktree.recovery", workspaceRoot, { error: error instanceof Error ? error.message : String(error) });
  };
  const worktreeRecoveryDependencies = {
    workspaceRoot,
    repositories: options.repositories,
    isActive: (path: string) => activeWorktreePaths.has(path),
    diagnose: worktreeRecoveryDiagnose,
    onDecision: (outcome: "removed" | "active" | "ambiguous" | "refused" | "failed") => options.metrics?.worktreeReclaim(outcome),
  };
  const repositoryForWorktree = (name: string): Pick<RepositoryConfig, "id" | "owner" | "name"> | undefined => {
    const parsed = parseControllerWorktreeName(name);
    if (!parsed) return undefined;
    const repositoryKey = `${parsed.owner}-${parsed.name}`;
    const matches = options.repositories.listEnabledRepositories().filter((candidate) => `${candidate.owner}-${candidate.name}` === repositoryKey);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const worktreeReclaimable = (name: string): boolean => {
    if (isControllerWorktreeQuarantineName(name)) return true;
    const parsed = parseControllerWorktreeName(name);
    const repository = repositoryForWorktree(name);
    if (!parsed || !repository) return false;
    const path = resolve(workspaceRoot, name);
    if (activeWorktreePaths.has(path)) return false;
    try {
      const evidence = options.repositories.controllerWorktreeEvidence(repository.id, parsed.pullRequestNumber, parsed.generation);
      return classifyControllerWorktreeOwnership(path, evidence, (candidate) => activeWorktreePaths.has(candidate)) === "stale";
    } catch (error) {
      worktreeRecoveryDiagnose(error);
      return false;
    }
  };
  const newReviewRequestAt = async (repository: Pick<RepositoryConfig, "owner" | "name">, pullRequestNumber: number, requestedList: readonly { readonly number: number; readonly headSha: string }[], headSha?: string): Promise<string | undefined> => {
    if (!gateway.getPullRequestReviews || !gateway.getPullRequestReviewRequests) throw new Error("Authenticated GitHub review-request evidence is unavailable");
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    const requested = requestedList
      .find((pullRequest) => pullRequest.number === pullRequestNumber && (headSha === undefined || pullRequest.headSha.toLowerCase() === headSha.toLowerCase()));
    if (!requested) return undefined;
    const [requests, reviews] = await Promise.all([gateway.getPullRequestReviewRequests(pr), gateway.getPullRequestReviews(pr)]);
    const latestRequest = requests.filter((request) => request.login.toLowerCase() === viewer.login.toLowerCase())
      .sort((left, right) => Date.parse(right.requestedAt) - Date.parse(left.requestedAt))[0];
    if (!latestRequest) return undefined;
    const latestReview = reviews.filter((review) => review.login.toLowerCase() === viewer.login.toLowerCase() && review.state.toUpperCase() !== "DISMISSED")
      .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt))[0];
    return latestReview === undefined || Date.parse(latestRequest.requestedAt) > Date.parse(latestReview.submittedAt) ? latestRequest.requestedAt : undefined;
  };
  const hasNewReviewRequest = async (repository: Pick<RepositoryConfig, "owner" | "name">, pullRequestNumber: number, headSha?: string): Promise<boolean> => {
    if (!gateway.listReviewRequestedPullRequests) throw new Error("Authenticated GitHub review-request evidence is unavailable");
    const requestedList = await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name });
    return await newReviewRequestAt(repository, pullRequestNumber, requestedList, headSha) !== undefined;
  };
  /** Final publication authority bypasses discovery's short-lived list cache. */
  const hasNewReviewRequestFresh = async (repository: Pick<RepositoryConfig, "owner" | "name">, pullRequestNumber: number, headSha?: string): Promise<boolean> => {
    if (!gateway.listReviewRequestedPullRequests) throw new Error("Authenticated GitHub review-request discovery is unavailable");
    const requestedList = await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name });
    return await newReviewRequestAt(repository, pullRequestNumber, requestedList, headSha) !== undefined;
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
    if (!manualAuthority && !await hasNewReviewRequestFresh(repository, pullRequestNumber, headSha)) throw new Error("Review request is no longer active");
    if (expectedRequestEpoch !== undefined && durableRequestEpoch(repository.id, pullRequestNumber, headSha) !== expectedRequestEpoch) throw new Error("Review request epoch changed before publication");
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
      if (checks.some((check) => check.running === true) || (requiresPassedCi(repository) && !ciProofPassed(repository, checks))) throw new Error("CI authorization changed before publication");
      if (expectedCiFingerprint !== undefined && normalizedCiFingerprint(repository, headSha, current.baseRefOid, checks) !== expectedCiFingerprint) throw new Error("CI authorization changed before publication");
      const selfAuthored = current.authorLogin.toLowerCase() === identity.login.toLowerCase();
      if (manualAuthority && allowDraft && current.isDraft) return "pr_comment";
      if (selfAuthored && commentOnSelfReview) throw new Error("Self-review issue comments cannot be bound to an exact commit");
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
    if (checks.some((check) => check.running === true) || (requiresPassedCi(repository) && !ciProofPassed(repository, checks))) throw new Error("CI authorization changed before publication");
    if (expectedCiFingerprint !== undefined && normalizedCiFingerprint(repository, headSha, current.baseRefOid, checks) !== expectedCiFingerprint) throw new Error("CI authorization changed before publication");
    const selfAuthored = current.authorLogin.toLowerCase() === identity.login.toLowerCase();
    if (manualAuthority && allowDraft && current.isDraft) return "pr_comment";
    if (selfAuthored && commentOnSelfReview) throw new Error("Self-review issue comments cannot be bound to an exact commit");
    return "formal_review";
  };
  const discoverCompletedReviews = async (repository: RepositoryConfig): Promise<readonly CompletedReviewObservation[]> => {
    if (repository.provider !== "github" || !gateway.getPullRequestReviews || !gateway.getPullRequestReviewRequests || !gateway.getPullRequestCommitShas) {
      throw new Error("Authenticated GitHub completed-review evidence is unavailable");
    }
    const storedSnapshots = options.repositories.listOpenCompletedReviewSnapshots();
    const cachedMerged = new Set<number>();
    for (const snapshot of storedSnapshots) {
      if (snapshot.repositoryId !== repository.id || snapshot.status !== "MERGED" || snapshot.observedAt === undefined) continue;
      const observedAt = Date.parse(snapshot.observedAt);
      if (Number.isFinite(observedAt) && observedAt >= Date.now() - MERGED_REVIEW_RETENTION_MS) cachedMerged.add(snapshot.pullRequestNumber);
    }
    // Retained completions are the only durable signal that a previously
    // reviewed PR still needs its terminal GitHub state refreshed.  Insert
    // them before broad open-PR discovery so the fixed per-pass cap cannot
    // starve a manually requested review behind a busy repository's open PRs.
    const candidates = new Map<number, string>();
    for (const snapshot of storedSnapshots) {
      if (snapshot.repositoryId === repository.id && !cachedMerged.has(snapshot.pullRequestNumber)) candidates.set(snapshot.pullRequestNumber, snapshot.headSha);
    }
    for (const candidate of options.repositories.listTerminalReviewCandidates(repository.id)) {
      if (!cachedMerged.has(candidate.pullRequestNumber)) candidates.set(candidate.pullRequestNumber, candidate.headSha);
    }
    if (gateway.listReviewRequestedPullRequests) {
      for (const pullRequest of await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name })) {
        if (!cachedMerged.has(pullRequest.number)) candidates.set(pullRequest.number, pullRequest.headSha);
      }
    }
    if (gateway.listReviewedByMePullRequests) {
      for (const pullRequest of await gateway.listReviewedByMePullRequests({ owner: repository.owner, repo: repository.name })) {
        if (!cachedMerged.has(pullRequest.number) && !candidates.has(pullRequest.number)) candidates.set(pullRequest.number, pullRequest.headSha);
      }
    }
    const viewerLogin = viewer.login.toLowerCase();
    const bounded = [...candidates.entries()].slice(0, 100);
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
        const checks = coherent.checks;
        options.repositories.insertOrGetReviewDescriptionSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: entry.pullRequestNumber,
          headSha: entry.headSha,
          baseSha: observed.baseRefOid,
          observedDescriptionDigest: coherent.description.observedDescriptionDigest,
          projectionDigest: coherent.description.projection.projectionDigest,
          projection: coherent.description.projection,
        });
        output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: ciStatus(repository, checks), running: checks.some((check) => check.running === true), ciFingerprint: normalizedCiFingerprint(repository, entry.headSha, observed.baseRefOid, checks), baseSha: observed.baseRefOid, reviewConfigId: storedReviewConfigId(repository), snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, baseSha: observed.baseRefOid, observedDescriptionDigest: coherent.description.observedDescriptionDigest }), observedDescriptionDigest: coherent.description.observedDescriptionDigest, projectionDigest: coherent.description.projection.projectionDigest, intentProjection: coherent.description.projection, failedChecks: checks.filter((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL")).map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, ...(check.link === null ? {} : { link: check.link }) })) });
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
      const checks = coherent.checks;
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
    if (!manualAuthority && !await hasNewReviewRequestFresh(repository, job.pullRequestNumber, job.headSha)) return "blocked_stale";
    if (observation.running === true || (requiresPassedCi(repository) && observation.status !== "PASSED")) return "ci_blocked";
    const snapshotId = options.repositories.recordCiSnapshot(repository.id, job.pullRequestNumber, job.headSha, observation.status, observation.sourceUrl, false, observation.ciFingerprint);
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
    if (!await hasNewReviewRequestFresh(repository, candidate.pullRequestNumber, candidate.headSha)) return { kind: "terminal", code: "request_not_active", detail: { phase: "admission", code: "request_not_active" } };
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
        if (!await hasNewReviewRequestFresh(repository, observation.pullRequestNumber, observation.headSha) || durableRequestEpoch(repository.id, observation.pullRequestNumber, observation.headSha) !== requestEpoch) return false;
        const checks = await observeChecks(repository, { owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        const after = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        return after.state === "OPEN" && !after.isDraft && after.headRefOid.toLowerCase() === observation.headSha.toLowerCase()
          && after.baseRefOid.toLowerCase() === baseSha.toLowerCase()
          && typeof after.title === "string" && typeof after.body === "string"
          && createDescriptionObservationV1({ title: after.title, body: after.body }).observedDescriptionDigest === observedDescriptionDigest
          && createDescriptionObservationV1({ title: after.title, body: after.body }).projection.projectionDigest === projectionDigest
          && normalizedCiFingerprint(repository, observation.headSha, after.baseRefOid, checks) === observation.ciFingerprint
          && !checks.some((check) => check.running === true)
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
        if (!await hasNewReviewRequestFresh(repository, observation.pullRequestNumber, observation.headSha)) throw new Error("Review request is no longer active");
        if (durableRequestEpoch(repository.id, observation.pullRequestNumber, observation.headSha) !== requestEpoch) throw new Error("Review request epoch changed before publication");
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
        if (checks.some((check) => check.running === true) || normalizedCiFingerprint(repository, observation.headSha, current.baseRefOid, checks) !== observation.ciFingerprint) throw new Error("CI authorization changed before publication");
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
  const reconcileControllerWorkspacesProduction = async (): Promise<void> => {
    await reconcileControllerWorkspaces(worktreeRecoveryDependencies);
  };
  const reconcileClosedPullRequest = async (repository: RepositoryConfig, pullRequestNumber: number, status: "MERGED" | "STALE", headSha: string): Promise<void> => {
    const current = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    if (current.headRefOid.toLowerCase() !== headSha.toLowerCase() || (current.state !== "CLOSED" && current.state !== "MERGED")) return;
    const reason = `Pull request ${repository.owner}/${repository.name}#${pullRequestNumber} is ${status.toLowerCase()}; controller work is no longer current`;
    for (const jobId of options.repositories.reviewJobIdsForPullRequest(repository.id, pullRequestNumber)) {
      options.repositories.cancelReviewJobById(jobId, reason);
      activeJobAborters.get(jobId)?.abort(new DOMException(reason, "AbortError"));
    }
    for (const session of options.repositories.cancelControllerSessionsForPullRequest(repository.id, pullRequestNumber, reason)) {
      if (session.jobId !== null) activeJobAborters.get(session.jobId)?.abort(new DOMException(reason, "AbortError"));
      activeReviewAborters.get(session.id)?.abort(new DOMException(reason, "AbortError"));
    }
    await reconcileClosedControllerWorkspaces(worktreeRecoveryDependencies, repository, pullRequestNumber);
  };
  return {
    githubLogin: viewer.login,
    rateLimitGate: startupGate,
    async reapControllerRuntime(): Promise<void> {
      for (const aborter of activeReviewAborters.values()) aborter.abort(new DOMException("daemon shutdown", "AbortError"));
      for (const aborter of activeJobAborters.values()) aborter.abort(new DOMException("daemon shutdown", "AbortError"));
      for (const pid of workerPids) {
        try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
      }
      workerPids.clear();
    },
    abortReviewSession(sessionId, reason): void {
      activeReviewAborters.get(sessionId)?.abort(new DOMException(reason, "AbortError"));
    },
    reconcileControllerWorkspaces: reconcileControllerWorkspacesProduction,
    isWorktreeReclaimable: worktreeReclaimable,
    reconcileClosedPullRequest,
    isReviewRequested: hasNewReviewRequest,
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
          requested.push({ pr, requestedAt: exactOpen ? await newReviewRequestAt(repository, pr.number, pullRequests, pr.headSha) : undefined, ...(description === undefined ? {} : { description }) });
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
      const completedDetail = options.repositories.getCompletedReviewDetail(repository.id, pullRequestNumber, headSha);
      const identity = options.repositories.getReviewIdentity(repository.id, pullRequestNumber, headSha);
      if (!identity) throw new Error("Ambiguous publication has no durable review identity");
      const recoveredDescription = sealedDescriptionIdentity(repository.id, pullRequestNumber, headSha, identity.baseSha, identity.observedDescriptionDigest, identity.projectionDigest);
      if (recoveredDescription === undefined) throw new Error("Ambiguous publication has no complete description identity");
      const body = intent?.body ?? (actionDetail === undefined ? publicationBody(completedDetail) : actionBody(actionDetail));
      if (ownerJobId !== undefined) {
        const existing = await findPublishedVerdict(gateway, verdict, { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha }, body, repository.commentOnSelfReview ?? true, true, ownerJobId !== undefined && options.repositories.reviewJobRequestAuthority(ownerJobId) === "manual");
        if (existing) {
          if (options.repositories.releaseAmbiguousActionReservation(repository.id, pullRequestNumber, headSha, actionKey)) {
            const recovered = options.repositories.reserveAction(repository.id, pullRequestNumber, headSha, actionKey, { body, snapshotKey: recoveredDescription.snapshotKey, observedDescriptionDigest: recoveredDescription.observedDescriptionDigest, projectionDigest: recoveredDescription.projectionDigest, ...(intent?.requestEpoch === undefined ? {} : { requestEpoch: intent.requestEpoch }), ...(intent?.ciFingerprint === undefined ? {} : { ciFingerprint: intent.ciFingerprint }) }, undefined, ownerJobId, intent?.evidenceEpoch, recoveredDescription);
            if (!recovered) throw new Error("Publication reservation cannot be recovered after confirmation");
            options.repositories.completeActionReservation(repository.id, pullRequestNumber, headSha, actionKey, recovered.claimToken);
          }
          for (const candidate of intents) {
            if (candidate.state !== "COMPLETED" && candidate.state !== "RELEASED") options.repositories.updateReviewPublicationIntent(candidate.id, "COMPLETED", { phase: "reconciliation", code: "publication_reconciled" });
          }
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
      const generationAborter = new AbortController();
      activeJobAborters.set(job.id, generationAborter);
      const preset = options.config.gjc?.preset ?? DEFAULT_GJC_PRESET;
      const repository = options.repositories.getEnabledRepository(job.repositoryId);
      if (!repository || repository.provider !== "github") throw new Error("production review requires an enabled GitHub repository");
      if (!job.reviewConfigId) throw new Error("production review requires an effective review configuration");
      const publicationDescription = sealedDescriptionIdentity(repository.id, job.pullRequestNumber, job.headSha, job.baseSha, job.observedDescriptionDigest, job.projectionDigest);
      if (publicationDescription === undefined) {
        const detail = { phase: "admission", code: "description_changed", reason: "Review job is missing a complete sealed description identity." } as const;
        activeJobAborters.delete(job.id);
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_request", "description_changed", detail, "none", "admission") };
      }
      const manualAuthority = job.requestAuthority === "manual";
      // A newer requested head is still an active request. Validate request
      // presence first, then compare the exact PR head so rollover can create
      // one fresh exact-head job instead of misclassifying it as removal.
      let requestActive: boolean;
      try {
        requestActive = job.requestAuthority === "manual" || await hasNewReviewRequestFresh(repository, job.pullRequestNumber);
      } catch (error) {
        const detail = { phase: "admission", code: "request_evidence_unavailable", reason: boundedRuntimeError(error) } as const;
        activeJobAborters.delete(job.id);
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", "request_evidence_unavailable", detail, "defer", "admission") };
      }
      if (!requestActive) {
        const detail = { phase: "admission", code: "review_request_removed", reason: "Review request is no longer active for this exact head." } as const;
        activeJobAborters.delete(job.id);
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "review_request_removed", "request_not_active", detail, "none", "admission") };
      }
      const reviewConfigId = job.reviewConfigId;
      const reviewPolicyId = controllerPolicyDigestV1(preset);
      // Resume a durable publication intent before touching any controller
      // worktree or lane. This path is used after safe pre-POST deferral and
      // process restart; ambiguous intents remain owned by reconciliation.
      const resumableIntent = (["APPROVED", "CHANGES_REQUESTED"] as const)
        .flatMap((candidate) => [
          options.repositories.getReviewPublicationIntentForJob(repository.id, job.pullRequestNumber, job.headSha, `publish:${candidate}:${job.evidenceEpoch ?? "legacy"}`, job.id, job.evidenceEpoch),
          options.repositories.getReviewPublicationIntentForJob(repository.id, job.pullRequestNumber, job.headSha, `publish:${candidate}`, job.id, job.evidenceEpoch),
        ])
        .find((candidate) => candidate !== undefined && (candidate.state === "PENDING" || candidate.state === "DEFERRED"));
      const blockedPublicationIntent = (["APPROVED", "CHANGES_REQUESTED"] as const)
        .flatMap((candidate) => [
          options.repositories.getReviewPublicationIntentForJob(repository.id, job.pullRequestNumber, job.headSha, `publish:${candidate}:${job.evidenceEpoch ?? "legacy"}`, job.id, job.evidenceEpoch),
          options.repositories.getReviewPublicationIntentForJob(repository.id, job.pullRequestNumber, job.headSha, `publish:${candidate}`, job.id, job.evidenceEpoch),
        ])
        .find((candidate) => candidate !== undefined && (candidate.state === "AMBIGUOUS" || candidate.state === "RECONCILING"));
      if (blockedPublicationIntent !== undefined) {
        const detail = { phase: "reconciliation", code: "publication_ambiguous", publicationBody: blockedPublicationIntent.body } as const;
        activeJobAborters.delete(job.id);
        return { verdict: blockedPublicationIntent.verdict, detail, completion: executionCompletion(job, "publication_reconciliation", "publication_ambiguous", detail, "publication", "reconciliation") };
      }
      if (resumableIntent !== undefined) {
        if (resumableIntent.descriptionSnapshotKey !== publicationDescription.snapshotKey || resumableIntent.observedDescriptionDigest !== publicationDescription.observedDescriptionDigest || resumableIntent.projectionDigest !== publicationDescription.projectionDigest) {
          const detail = { phase: "publication", code: "description_changed", reason: "Durable publication intent identity no longer matches its sealed review job." } as const;
          activeJobAborters.delete(job.id);
          return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_request", "description_changed", detail, "none", "publication") };
        }
        const publicationGateway: GhGateway = {
          ...gateway,
          run: async (args) => {
            if (args.includes("POST") && (!job.claimToken || !options.repositories.commitDashboardPublication(job.id, job.claimToken))) throw new DOMException("Review job was cancelled before publication", "AbortError");
            return gateway.run(args);
          },
          ...(gateway.preflightFormalReview === undefined ? {} : {
            preflightFormalReview: async (candidatePr: Parameters<NonNullable<GhGateway["preflightFormalReview"]>>[0]) => {
              if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) throw new DOMException("Review job was cancelled before publication", "AbortError");
              await gateway.preflightFormalReview!(candidatePr);
              if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) throw new DOMException("Review job was cancelled before publication", "AbortError");
            },
          }),
        };
        const resumed = await publishReview(resumableIntent.verdict, {
          repositories: options.repositories,
          repositoryId: repository.id,
          gateway: publicationGateway,
          isCurrent: () => isCurrentPublication(repository, job.pullRequestNumber, job.headSha, resumableIntent.baseSha, resumableIntent.reviewConfigId, resumableIntent.policyDigest ?? reviewPolicyId, { jobId: job.id, claimToken: job.claimToken! }, undefined, publicationDescription, resumableIntent.requestEpoch, resumableIntent.ciFingerprint),
          currentDisposition: () => publicationDisposition(repository, job.pullRequestNumber, job.headSha, resumableIntent.baseSha, resumableIntent.reviewConfigId, resumableIntent.policyDigest ?? reviewPolicyId, job.id, publicationDescription, resumableIntent.requestEpoch, resumableIntent.ciFingerprint),
          pr: { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber, headSha: job.headSha },
          body: resumableIntent.body,
          jobId: job.id,
          evidenceEpoch: resumableIntent.evidenceEpoch,
          ...(resumableIntent.requestEpoch === undefined ? {} : { requestEpoch: resumableIntent.requestEpoch }),
          ...(resumableIntent.ciFingerprint === undefined ? {} : { ciFingerprint: resumableIntent.ciFingerprint }),
          baseSha: resumableIntent.baseSha,
          reviewConfigId: resumableIntent.reviewConfigId,
          actionKey: resumableIntent.actionKey,
          descriptionIdentity: publicationDescription,
          commentOnSelfReview: repository.commentOnSelfReview ?? true,
          allowDraft: job.requestAuthority === "manual",
          verifyMutationTarget: () => verifyMutationTarget(
            repository,
            job.pullRequestNumber,
            job.headSha,
            resumableIntent.baseSha,
            resumableIntent.reviewConfigId,
            resumableIntent.policyDigest ?? reviewPolicyId,
            { jobId: job.id, claimToken: job.claimToken! },
            undefined,
            publicationDescription,
            resumableIntent.requestEpoch,
            resumableIntent.ciFingerprint,
            repository.commentOnSelfReview ?? true,
            job.requestAuthority === "manual",
          ),
        });
        if (resumed.kind === "published" || resumed.kind === "reconciled") {
          options.repositories.updateReviewPublicationIntent(resumableIntent.id, "COMPLETED", resumed.detail);
          const detail = { phase: "publication", code: resumed.code, publicationBody: resumableIntent.body } as const;
          activeJobAborters.delete(job.id);
          return { verdict: resumableIntent.verdict, detail, completion: executionCompletion(job, "completed_publication", resumed.code, detail, "none", "publication") };
        }
        if (resumed.kind === "deferred") {
          options.repositories.updateReviewPublicationIntent(resumableIntent.id, "DEFERRED", resumed.detail, resumed.error instanceof Error ? resumed.error.message : undefined, resumed.retryNotBefore);
          const detail = { phase: "publication", code: resumed.code, publicationBody: resumableIntent.body } as const;
          activeJobAborters.delete(job.id);
          return { verdict: resumableIntent.verdict, detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", resumed.code, detail, "publication", "publication", resumed.retryNotBefore) };
        }
        if (resumed.kind === "ambiguous" || resumed.kind === "duplicate") {
          options.repositories.updateReviewPublicationIntent(resumableIntent.id, "AMBIGUOUS", resumed.detail, resumed.kind === "ambiguous" ? boundedRuntimeError(resumed.error) : resumed.code);
          const detail = { phase: "reconciliation", code: resumed.code, publicationBody: resumableIntent.body } as const;
          activeJobAborters.delete(job.id);
          return { verdict: resumableIntent.verdict, detail, completion: executionCompletion(job, resumed.kind === "duplicate" ? "publication_duplicate" : "publication_reconciliation", resumed.code, detail, "publication", "reconciliation") };
        }
        const detail = { phase: "publication", code: resumed.code, publicationBody: resumableIntent.body } as const;
        if (resumed.code === "ci_running") {
          options.repositories.updateReviewPublicationIntent(resumableIntent.id, "DEFERRED", detail, resumed.code);
          activeJobAborters.delete(job.id);
          return { verdict: resumableIntent.verdict, detail, completion: executionCompletion(job, "ci_running", "ci_running", detail, "defer", "publication") };
        }
        options.repositories.updateReviewPublicationIntent(resumableIntent.id, "RELEASED", resumed.detail, resumed.code);
        const kind: ReviewCompletion["kind"] = resumed.code === "head_changed" ? "stale_head" : resumed.code === "base_changed" ? "stale_base" : resumed.code === "review_config_changed" || resumed.code === "controller_policy_changed" ? "stale_policy" : "review_request_removed";
        activeJobAborters.delete(job.id);
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, kind, resumed.code, detail, "none", "publication") };
      }
      let pr = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: job.pullRequestNumber });
      const checks = await observeChecks(repository, { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber }, job.headSha);
      if (pr.headRefOid.toLowerCase() === job.headSha.toLowerCase() && pr.baseRefOid.toLowerCase() === job.baseSha.toLowerCase()) {
        pr = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: job.pullRequestNumber });
      }
      options.repositories.recordPullRequestAuthor(repository.id, job.pullRequestNumber, pr.authorLogin);
      const currentDescription = typeof pr.title === "string" && typeof pr.body === "string"
        ? createDescriptionObservationV1({ title: pr.title, body: pr.body })
        : undefined;
      if (descriptionIdentityIsCurrent(job) && (currentDescription === undefined ||
        job.observedDescriptionDigest !== currentDescription.observedDescriptionDigest ||
        job.projectionDigest !== currentDescription.projection.projectionDigest)) {
        const detail = { phase: "admission", code: "description_changed", reason: "PR description changed before controller execution." } as const;
        activeJobAborters.delete(job.id);
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "stale_request", "description_changed", detail, "none", "admission") };
      }
      if (checks.some((check) => check.running === true)) {
        options.repositories.recordCiSnapshot(job.repositoryId, job.pullRequestNumber, job.headSha, ciStatus(repository, checks), undefined, true, normalizedCiFingerprint(repository, job.headSha, job.baseSha, checks));
        activeJobAborters.delete(job.id);
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail: { phase: "admission", code: "ci_running", reason: "CI is still running for this exact head." },
          completion: executionCompletion(job, "ci_running", "ci_running", { phase: "admission", code: "ci_running", reason: "CI is still running for this exact head." }, "defer", "admission"),
        };
      }
      if (repository.reviewConfigId !== reviewConfigId || (job.policyDigest !== undefined && job.policyDigest !== reviewPolicyId) || pr.state !== "OPEN" || (pr.isDraft && !manualAuthority) || pr.headRefOid.toLowerCase() !== job.headSha.toLowerCase() || pr.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase() || (requiresPassedCi(repository) && !ciProofPassed(repository, checks))) {
        const code = pr.headRefOid.toLowerCase() !== job.headSha.toLowerCase() ? "head_changed"
          : pr.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase() ? "base_changed"
            : repository.reviewConfigId !== reviewConfigId ? "review_config_changed"
              : (job.policyDigest !== undefined && job.policyDigest !== reviewPolicyId) ? "controller_policy_changed"
                : "ci_not_authorized";
        const kind: ReviewCompletion["kind"] = code === "head_changed" ? "stale_head" : code === "base_changed" ? "stale_base" : code === "review_config_changed" || code === "controller_policy_changed" ? "stale_policy" : "stale_request";
        const detail = { phase: "admission", code, reason: "Review job became stale before controller execution.", observedHeadSha: pr.headRefOid, observedBaseSha: pr.baseRefOid } as const;
        if (pr.headRefOid.toLowerCase() !== job.headSha.toLowerCase() || pr.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase()) {
          await rolloverLatestHead(job.repositoryId, job.pullRequestNumber, job.headSha);
        }
        activeJobAborters.delete(job.id);
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(job, kind, code, detail, "none", "admission"),
        };
      }
      const requestedControllerSessionId = randomUUID();
      const reservation = options.repositories.reserveControllerGeneration({
        sessionId: requestedControllerSessionId,
        jobId: job.id,
        repositoryId: job.repositoryId,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        presetId: preset,
      });
      let generation = reservation.generation;
      let controllerTaskId = reservation.taskId;
      // A retried execution of the same running job may reuse the durable
      // reservation created by its predecessor. Always admit and track the
      // identity returned by storage, never the newly generated request ID.
      let controllerSessionId = reservation.sessionId;
      const createWorktree = options.seams?.createWorktree ?? createControllerWorktree;
      let worktree: Awaited<ReturnType<typeof createControllerWorktree>>;
      try {
        const name = `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g${generation}`;
        let reclaimAttempted = false;
        const create = async (): Promise<Awaited<ReturnType<typeof createControllerWorktree>>> => {
          try {
            const created = await createWorktree({
              workspaceRoot, repository: { owner: repository.owner, name: repository.name }, pullRequestNumber: job.pullRequestNumber,
              generation, headSha: job.headSha, baseSha: job.baseSha, runner, credential,
            });
            activeWorktreePaths.add(created.path);
            return created;
          } catch (error) {
            if (!(error instanceof ControllerWorktreeExistsError)) throw error;
            const parsed = parseControllerWorktreeName(error.name);
            const expected = { owner: repository.owner, name: repository.name, pullRequestNumber: job.pullRequestNumber, generation };
            if (!parsed || `${parsed.owner}-${parsed.name}` !== `${expected.owner}-${expected.name}` || parsed.pullRequestNumber !== expected.pullRequestNumber || parsed.generation !== expected.generation) {
              options.repositories.appendAudit(job.repositoryId, "controller.worktree.reclaim", name, { classification: "refused", outcome: "failed", reason: "worktree identity does not match the current review" });
              options.metrics?.worktreeReclaim("refused");
              throw new ControllerWorktreeOwnershipError("refused", "Controller worktree identity does not match the current review.");
            }
            let evidence: ControllerWorktreeEvidence;
            try {
              evidence = options.repositories.controllerWorktreeEvidence(job.repositoryId, job.pullRequestNumber, generation);
            } catch (error) {
              options.repositories.appendAudit(job.repositoryId, "controller.worktree.reclaim", name, { classification: "refused", outcome: "failed", error: error instanceof Error ? error.message : String(error) });
              options.metrics?.worktreeReclaim("failed");
              throw error;
            }
            const ownership = classifyControllerWorktreeOwnership(error.path, evidence, (path) => activeWorktreePaths.has(path), controllerSessionId, job.id);
            const sessionStates = evidence.sessions.map((session) => session.state);
            const detail = { name, classification: ownership, outcome: ownership === "stale" ? "reclaiming" : "kept", sessionStates, liveJobIds: [...evidence.liveJobIds] } as const;
            options.repositories.appendAudit(job.repositoryId, "controller.worktree.reclaim", name, detail);
            if (ownership !== "stale") {
              options.metrics?.worktreeReclaim(ownership);
              throw new ControllerWorktreeOwnershipError(ownership, ownership === "active"
                ? "Controller worktree is held by an active review session."
                : "Controller worktree ownership is unresolved; retry after durable recovery.");
            }
            if (reclaimAttempted) throw new ControllerWorktreeOwnershipError("refused", "Controller worktree reclaim was already attempted for this review attempt.");
            reclaimAttempted = true;
            let reclaimOutcome: Awaited<ReturnType<typeof reclaimControllerWorktree>>;
            try {
              reclaimOutcome = await reclaimControllerWorktree({ workspaceRoot, name });
            } catch (error) {
              options.repositories.appendAudit(job.repositoryId, "controller.worktree.reclaim", name, { ...detail, outcome: "failed", error: error instanceof Error ? error.message : String(error) });
              options.metrics?.worktreeReclaim("failed");
              throw error;
            }
            options.repositories.appendAudit(job.repositoryId, "controller.worktree.reclaim", name, { ...detail, outcome: reclaimOutcome });
            options.metrics?.worktreeReclaim(reclaimOutcome === "refused" ? "refused" : "removed");
            if (reclaimOutcome === "removed" || reclaimOutcome === "gone") return create();
            throw new ControllerWorktreeOwnershipError("refused", "Controller worktree could not be safely reclaimed.");
          }
        };
        worktree = await create();
      } catch (error) {
        if (error instanceof ControllerWorktreeOwnershipError) {
          if (error.classification === "active" || error.classification === "ambiguous") {
            // An active or unresolved owner is never canceled by the retrying
            // caller. Leave its durable reservation intact; reconciliation or
            // the owner itself must establish terminal state.
            const code = error.classification === "active" ? "worktree_owner_active" : "worktree_owner_ambiguous";
            const detail = { phase: "controller", code, reason: error.message } as const;
            return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", code, detail, "none", "controller") };
          }
          options.repositories.cancelReviewGeneration({ jobId: job.id, repositoryId: job.repositoryId, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, presetId: preset, generation }, error.message);
          throw error;
        }
        options.repositories.cancelReviewGeneration({ jobId: job.id, repositoryId: job.repositoryId, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, presetId: preset, generation }, error instanceof Error ? error.message : String(error));
        throw error;
      }
      try {
      let snapshot: ReviewFactSnapshotV1;
      try {
      const descriptionSnapshot = typeof pr.title === "string" && typeof pr.body === "string"
        ? (() => {
          const observation = createDescriptionObservationV1({ title: pr.title, body: pr.body });
          return options.repositories.insertOrGetReviewDescriptionSnapshot({
            repositoryId: repository.id,
            pullRequestNumber: job.pullRequestNumber,
            headSha: job.headSha,
            baseSha: job.baseSha,
            observedDescriptionDigest: observation.observedDescriptionDigest,
            projectionDigest: observation.projection.projectionDigest,
            projection: observation.projection,
          });
        })()
        : undefined;
      snapshot = await (options.seams?.materializeSnapshot ?? materializeExactHeadSnapshot)({
        workspacePath: worktree.path,
        runner,
        repository: { owner: repository.owner, name: repository.name },
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        reviewPolicyId,
        reviewConfigId: job.reviewConfigId,
        generation: String(generation),
        checks: checks as unknown as JsonValue,
        protection: { state: pr.state, headSha: pr.headRefOid, baseSha: pr.baseRefOid },
        ...(descriptionSnapshot === undefined ? {} : { intentProjection: descriptionSnapshot.projection }),
      });
      } catch (error) {
        if (isSnapshotCapacityError(error)) {
          const detail = { phase: "controller", code: "snapshot_capacity_exceeded", reason: "Exact-head snapshot exceeds a review authority limit.", limitation: snapshotCapacityDetail(error.message) } as const;
          return {
            verdict: "OWNER_CONFIRMATION_REQUIRED",
            detail,
            completion: executionCompletion(job, "lane_exhausted", "snapshot_capacity_exceeded", detail, "none", "controller"),
          };
        }
        throw error;
      }
      const legacyRecovery = options.repositories.recoverLegacyControllerGeneration({
        jobId: job.id,
        repositoryId: job.repositoryId,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        presetId: preset,
        generation,
        sessionId: controllerSessionId,
        snapshotDigest: snapshot.digest,
        maxRestarts: 3,
      });
      if (legacyRecovery.kind === "rejected") {
        throw new Error(`legacy controller recovery rejected: ${legacyRecovery.reason}`);
      }
      if (legacyRecovery.kind === "restarted") {
        generation = legacyRecovery.generation;
        controllerSessionId = legacyRecovery.sessionId;
        controllerTaskId = legacyRecovery.taskId;
        snapshot = createReviewFactSnapshotV1({
          repository: snapshot.repository,
          pullRequestNumber: snapshot.pullRequestNumber,
          headSha: snapshot.headSha,
          baseSha: snapshot.baseSha,
          ...(snapshot.reviewPolicyId === undefined ? {} : { reviewPolicyId: snapshot.reviewPolicyId }),
          ...(snapshot.reviewConfigId === undefined ? {} : { reviewConfigId: snapshot.reviewConfigId }),
          generation: String(generation),
          manifest: snapshot.manifest,
          diff: snapshot.diff,
          files: snapshot.files,
          ciSummary: snapshot.ciSummary,
          prMetadata: snapshot.prMetadata,
          ...(snapshot.intentProjection === undefined ? {} : { intentProjection: snapshot.intentProjection }),
        });
      }
      let decision: ControllerSynthesisDecisionV2;
      try {
      decision = await runGjcReviewController({
        stores: options.repositories,
        generation: {
          repositoryId: job.repositoryId,
          pullRequestNumber: job.pullRequestNumber,
          headSha: job.headSha,
          baseSha: job.baseSha,
          presetId: preset,
          generation,
          jobId: job.id,
        },
        controllerSessionId,
        controllerTaskId,
        preset,
        cwd: worktree.path,
        agentDir: required(environment, "PARANG_GJC_AGENT_DIR"),
        launchLane: laneLauncher,
        snapshot,
        signal: generationAborter.signal,
        onSessionActive: (sessionId) => activeReviewAborters.set(sessionId, generationAborter),
        onSessionInactive: (sessionId) => activeReviewAborters.delete(sessionId),
        ...(options.seams?.sessionFactory === undefined ? {} : { sessionFactory: options.seams.sessionFactory }),
        ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
      });
      } catch (error) {
        if (error instanceof GjcControllerSummaryRejectedError) {
          const summaryAttempts = error.attempts.map((attempt) => ({ attempt: attempt.attempt, evidenceToolInvoked: attempt.evidenceToolInvoked, summaryToolInvoked: attempt.summaryToolInvoked, rejection: attempt.rejection }));
          options.repositories.failReviewGeneration({ jobId: job.id, repositoryId: job.repositoryId, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: job.baseSha, presetId: preset, generation }, error.message, { code: "controller_summary_rejected", summaryAttempts });
          const detail = { phase: "controller", code: "controller_summary_rejected", reason: boundedRuntimeError(error), summaryAttempts } as const;
          return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", "controller_summary_rejected", detail, "none", "controller") };
        }
        if (error instanceof GjcLaneGenerationExhaustedError) {
          const detail = { phase: "controller", code: "controller_lanes_exhausted", reason: error.message, lanes: error.results.map((result) => ({ lane: result.lane, status: result.status, output: result.output.slice(0, 1_000), outputDigest: result.outputDigest })), laneDiagnostics: error.laneDiagnostics } as const;
          return {
            verdict: "OWNER_CONFIRMATION_REQUIRED",
            detail,
            completion: executionCompletion(job, "lane_exhausted", "controller_lanes_exhausted", detail, "none", "controller"),
          };
        }
        if (error instanceof Error && error.name === "AbortError") {
          options.repositories.cancelReviewGeneration({
            jobId: job.id,
            repositoryId: job.repositoryId, pullRequestNumber: job.pullRequestNumber,
            headSha: job.headSha, baseSha: job.baseSha, presetId: preset, generation,
          }, error.message || "Review generation aborted");
          if (job.claimToken && options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
            const detail = { phase: "operator", code: "claim_cancelled", reason: error.message || "Review generation aborted" } as const;
            options.repositories.cancelReviewJob(job.id, job.claimToken, "claim_cancelled", detail, executionCompletion(job, "claim_cancelled", "claim_cancelled", detail, "none", "operator"));
          }
        }
        if (isTransientGhError(error) || classifyGhError(error) || /(?:timeout|timed out|network|transport|worker|sandbox|broker|ECONN|EAI_|temporar)/i.test(error instanceof Error ? error.message : String(error))) {
          const detail = { phase: "controller", code: "controller_runtime_transient", reason: boundedRuntimeError(error) } as const;
          return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail, completion: executionCompletion(job, "retryable_lane_runtime_failure", "controller_runtime_transient", detail, "controller", "controller") };
        }
        throw error;
      }
      if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
        const detail = { phase: "operator", code: "claim_cancelled", reason: "Review job was cancelled before publication." } as const;
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(job, "claim_cancelled", "claim_cancelled", detail, "none", "operator"),
        };
      }
      const ciEvidence = requiresPassedCi(repository)
        ? "Repository policy required passing CI; every gating current check passed before synthesis."
        : ciProofPassed(repository, checks)
          ? "Repository policy did not require passing CI; every gating current check passed before synthesis."
          : "Repository policy permits review before all gating checks pass; the current non-passing checks are recorded above and do not establish that checks passed.";
      const body = decision.decision === "OWNER_CONFIRMATION_REQUIRED" ? undefined : renderFormalReview({
        verdict: decision.decision === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "APPROVED",
        summary: decision.changeSummary,
        findings: decision.findings,
        verification: [ciEvidence],
        ciChecks: checks,
        limitations: decision.limitations,
        axisCoverage: decision.coverage,
        axisVerdicts: decision.axisVerdicts,
        reviewedHeadSha: job.headSha,
        baseSha: job.baseSha,
        evidenceDigest: snapshot.digest,
        marker: `review:${job.headSha}:${snapshot.digest.slice(0, 16)}`,
      });
      let publication: Awaited<ReturnType<typeof publishReview>> | undefined;
      const publicationVerdict = decision.decision === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "APPROVED";
      const durableEpoch: ReviewEvidenceEpoch = options.repositories.getReviewEvidenceEpoch(job.repositoryId, job.pullRequestNumber, job.headSha, {
        baseSha: job.baseSha,
        reviewConfigId,
        policyDigest: job.policyDigest ?? reviewPolicyId,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        observedDescriptionDigest: publicationDescription.observedDescriptionDigest,
        projectionDigest: publicationDescription.projectionDigest,
      });
      const evidenceEpoch = job.evidenceEpoch ?? durableEpoch.digest;
      const publicationIntent = body === undefined ? undefined : options.repositories.upsertReviewPublicationIntent({
        repositoryId: repository.id,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        reviewConfigId,
        policyDigest: reviewPolicyId,
        evidenceEpoch,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        observedDescriptionDigest: publicationDescription.observedDescriptionDigest,
        projectionDigest: publicationDescription.projectionDigest,
        descriptionSnapshotKey: publicationDescription.snapshotKey,
        actionKey: `publish:${publicationVerdict}:${evidenceEpoch}`,
        verdict: publicationVerdict,
        body,
        jobId: job.id,
        state: "PENDING",
        detail: { phase: "publication", code: "publication_intent_pending", evidenceEpoch },
      });
      try {
      const publicationLiveClaim = job.claimToken === undefined ? undefined : { jobId: job.id, claimToken: job.claimToken };
      const publicationGateway: GhGateway = {
        ...gateway,
        run: async (args) => {
          if (args.includes("POST") && (!job.claimToken || !options.repositories.commitDashboardPublication(job.id, job.claimToken))) {
            throw new DOMException("Review job was cancelled before publication", "AbortError");
          }
          return gateway.run(args);
        },
        ...(gateway.preflightFormalReview === undefined ? {} : {
          preflightFormalReview: async (pr: Parameters<NonNullable<GhGateway["preflightFormalReview"]>>[0]) => {
            if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
              throw new DOMException("Review job was cancelled before publication", "AbortError");
            }
            await gateway.preflightFormalReview!(pr);
            if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
              throw new DOMException("Review job was cancelled before publication", "AbortError");
            }
          },
        }),
      };
      publication = body === undefined ? undefined : await publishReview(publicationVerdict, {
        repositories: options.repositories,
        repositoryId: repository.id,
        gateway: publicationGateway,
        ...(publicationLiveClaim === undefined ? {
          isCurrent: () => isCurrentPublication(repository, job.pullRequestNumber, job.headSha, job.baseSha, reviewConfigId, reviewPolicyId, undefined, undefined, publicationDescription, job.requestEpoch, job.ciFingerprint),
        } : {
          isCurrent: () => isCurrentPublication(repository, job.pullRequestNumber, job.headSha, job.baseSha, reviewConfigId, reviewPolicyId, publicationLiveClaim, undefined, publicationDescription, job.requestEpoch, job.ciFingerprint),
        }),
        currentDisposition: () => publicationDisposition(repository, job.pullRequestNumber, job.headSha, job.baseSha, reviewConfigId, reviewPolicyId, job.id, publicationDescription, job.requestEpoch, job.ciFingerprint),
        pr: { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber, headSha: job.headSha },
        body,
        jobId: job.id,
        evidenceEpoch,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        baseSha: job.baseSha,
        reviewConfigId,
        policyDigest: reviewPolicyId,
        ...(publicationIntent === undefined ? {} : { publicationIntentId: publicationIntent.id }),
        descriptionIdentity: publicationDescription,
        commentOnSelfReview: repository.commentOnSelfReview ?? true,
        allowDraft: job.requestAuthority === "manual",
        verifyMutationTarget: () => verifyMutationTarget(
          repository,
          job.pullRequestNumber,
          job.headSha,
          job.baseSha,
          reviewConfigId,
          reviewPolicyId,
          publicationLiveClaim,
          undefined,
          publicationDescription,
          job.requestEpoch,
          job.ciFingerprint,
          repository.commentOnSelfReview ?? true,
          job.requestAuthority === "manual",
        ),
      });
      if (body !== undefined) options.metrics?.api("publish", "success");
      } catch (error) {
        if (body !== undefined) options.metrics?.api("publish", "failure");
        throw error;
      }
      if (publication?.kind === "ambiguous") {
        if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
          const detail = { phase: "operator", code: "claim_cancelled", reason: "Review job was cancelled before publication." } as const;
          return {
            verdict: "OWNER_CONFIRMATION_REQUIRED",
            detail,
            completion: executionCompletion(job, "claim_cancelled", "claim_cancelled", detail, "none", "operator"),
          };
        }
        if (publicationIntent !== undefined) options.repositories.updateReviewPublicationIntent(publicationIntent.id, "AMBIGUOUS", publication.detail, publication.error instanceof Error ? publication.error.message : String(publication.error));
        const detail = { ...decision, ...(body === undefined ? {} : { publicationBody: body }), phase: "publication", code: publication.code, publicationError: publication.error instanceof Error ? publication.error.message.slice(0, 2_000) : String(publication.error).slice(0, 2_000) } as const;
        return {
          verdict: publicationVerdict,
          detail,
          completion: executionCompletion(job, "publication_reconciliation", publication.code, detail, "publication", "reconciliation"),
        };
      }
      if (body !== undefined && publication?.kind === "duplicate") {
        // A duplicate reservation is never safe to replay. Lease reconciliation
        // demotes expired owners to AMBIGUOUS; the periodic reconciler owns the
        // marker/verdict/commit evidence check and job resolution.
        options.repositories.reconcileExpiredLeases();
        if (publicationIntent !== undefined) options.repositories.updateReviewPublicationIntent(publicationIntent.id, "RECONCILING", publication.detail, publication.code);
        const detail = { ...decision, ...(body === undefined ? {} : { publicationBody: body }), phase: "reconciliation", code: publication.code, reason: "Formal review publication is already owned and requires reconciliation." } as const;
        return {
          verdict: publicationVerdict,
          detail,
          completion: executionCompletion(job, "publication_duplicate", publication.code, detail, "publication", "reconciliation"),
        };
      }
      if (publication?.kind === "deferred") {
        if (publicationIntent !== undefined) options.repositories.updateReviewPublicationIntent(publicationIntent.id, "DEFERRED", publication.detail, publication.error instanceof Error ? publication.error.message : undefined, publication.retryNotBefore);
        const detail = { ...decision, ...(body === undefined ? {} : { publicationBody: body }), phase: "publication", code: publication.code, ...(publication.retryNotBefore === undefined ? {} : { retryNotBefore: publication.retryNotBefore }) } as const;
        return {
          verdict: publicationVerdict,
          detail,
          completion: executionCompletion(job, "retryable_lane_runtime_failure", publication.code, detail, "publication", "publication", publication.retryNotBefore),
        };
      }
      if (publication?.kind === "stale") {
        if (publication.code === "ci_running") {
          if (publicationIntent !== undefined) options.repositories.updateReviewPublicationIntent(publicationIntent.id, "DEFERRED", publication.detail, publication.code);
          const detail = { ...decision, ...(body === undefined ? {} : { publicationBody: body }), phase: "publication", code: "ci_running" } as const;
          return { verdict: publicationVerdict, detail, completion: executionCompletion(job, "ci_running", "ci_running", detail, "defer", "publication") };
        }
        if (publicationIntent !== undefined) options.repositories.updateReviewPublicationIntent(publicationIntent.id, "RELEASED", publication.detail, publication.code);
        if (options.repositories.hasCommittedPublication(job.id)) {
          return {
            verdict: publicationVerdict,
            detail: body === undefined ? decision : { ...decision, publicationBody: body },
          };
        }
        if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
          const detail = { phase: "operator", code: "claim_cancelled", reason: "Review job was cancelled before publication." } as const;
          return {
            verdict: "OWNER_CONFIRMATION_REQUIRED",
            detail,
            completion: executionCompletion(job, "claim_cancelled", "claim_cancelled", detail, "none", "operator"),
          };
        }
        if (publication.code === "head_changed" || publication.code === "base_changed") await rolloverLatestHead(job.repositoryId, job.pullRequestNumber, job.headSha);
        const detail = { ...decision, ...(body === undefined ? {} : { publicationBody: body }), phase: "publication", code: publication.code, reason: "Publication evidence became stale." } as const;
        const kind: ReviewCompletion["kind"] = publication.code === "head_changed" ? "stale_head" : publication.code === "base_changed" ? "stale_base" : publication.code === "review_config_changed" || publication.code === "controller_policy_changed" ? "stale_policy" : publication.code === "request_not_active" ? "review_request_removed" : "stale_request";
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail,
          completion: executionCompletion(job, kind, publication.code, detail, "none", "publication"),
        };
      }
      if (publicationIntent !== undefined) options.repositories.updateReviewPublicationIntent(publicationIntent.id, "COMPLETED", publication?.detail, undefined);
      const completedDetail = body === undefined ? decision : { ...decision, publicationBody: body };
      const completionDetail = { phase: "publication", code: publication?.code ?? "publication_confirmed", evidenceEpoch, result: completedDetail } as const;
      return {
        verdict: decision.decision === "APPROVED" ? "APPROVED" : decision.decision === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "OWNER_CONFIRMATION_REQUIRED",
        detail: completedDetail,
        completion: executionCompletion(job, "completed_publication", publication?.code ?? "publication_confirmed", completionDetail, "none", "publication"),
      };
      } finally {
      activeJobAborters.delete(job.id);
        try {
          await cleanupWorktree(worktree, options.metrics);
        } finally {
          activeWorktreePaths.delete(worktree.path);
        }
      }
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
    if (!manualAuthority && !await hasNewReviewRequestFresh(repository, pullRequestNumber, headSha)) return false;
    if (expectedRequestEpoch !== undefined && durableRequestEpoch(repository.id, pullRequestNumber, headSha) !== expectedRequestEpoch) return false;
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
      !checks.some((check) => check.running === true) &&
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
    if (observed.state !== "OPEN" || (observed.isDraft && !manualAuthority) || (!manualAuthority && !await hasNewReviewRequestFresh(repository, pullRequestNumber, headSha))) return "request_not_active";
    if (expectedRequestEpoch !== undefined && durableRequestEpoch(repository.id, pullRequestNumber, headSha) !== expectedRequestEpoch) return "request_not_active";
    const checks = await observeChecks(repository, { owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    if (checks.some((check) => check.running === true)) return "ci_running";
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
    if (!await hasNewReviewRequestFresh(repository, pullRequestNumber, confirmed.headRefOid)) return;
    options.repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId,
      pullRequestNumber,
      headSha: confirmed.headRefOid,
      baseSha: confirmed.baseRefOid,
      observedDescriptionDigest: coherent.description.observedDescriptionDigest,
      projectionDigest: coherent.description.projection.projectionDigest,
      projection: coherent.description.projection,
    });
    options.repositories.upsertReviewRequest({ repositoryId, pullRequestNumber, headSha: confirmed.headRefOid, source: "poll" });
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
        observedDescriptionDigest: coherent.description.observedDescriptionDigest,
        projectionDigest: coherent.description.projection.projectionDigest,
      },
      coherent.checks.some((check) => check.running === true),
    );
  }
}

async function cleanupWorktree(
  worktree: { cleanup(): Promise<void> },
  metrics: ControlPlaneMetrics | undefined,
): Promise<void> {
  try {
    await worktree.cleanup();
    metrics?.cleanup("success");
  } catch (error) {
    metrics?.cleanup("failure");
    throw error;
  }
}

function requiredModelTransport(transport: GjcHostModelTransport | undefined): GjcHostModelTransport {
  if (transport === undefined) throw new Error("production host model transport must be constructed before runtime startup");
  return transport;
}
function positiveIntegerFromEnvironment(environment: Readonly<Record<string, string | undefined>>, name: string, defaultValue: number): number {
  const value = environment[name];
  if (value === undefined) return defaultValue;
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`${name} must be a positive integer`);
  return Number(value);
}

function isSnapshotCapacityError(error: unknown): error is ExactHeadSnapshotError {
  return error instanceof ExactHeadSnapshotError && /changed-path limit exceeded|blob exceeds size limit|cumulative file limit exceeded|diff exceeds size limit/.test(error.message);
}
function snapshotCapacityDetail(message: string): string {
  return message.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 240);
}
function boundedRuntimeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 2_000);
}
function normalizedCiFingerprint(
  repository: Pick<RepositoryConfig, "requiredCiChecks">,
  headSha: string,
  baseSha: string,
  checks: readonly { readonly name: string; readonly state: string; readonly bucket: string; readonly running?: boolean; readonly link: string | null }[],
): string {
  const required = [...(repository.requiredCiChecks ?? [])].sort();
  const requiredSet = new Set(required);
  const evidence = checks
    .filter((check) => required.length === 0 || requiredSet.has(check.name))
    .map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, running: check.running === true, ...(check.link === null ? {} : { link: check.link }) }))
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
