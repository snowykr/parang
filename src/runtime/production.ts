import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { requiresPassedCi, type ParangConfig, type RepositoryConfig } from "../config/types.js";
import { createGhGateway, type GhGateway } from "../github-user/gh-gateway.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import type { CompletedReviewObservation, CompletedReviewState, Repositories, RetryableFailedJob } from "../storage/repositories.js";
import { MERGED_REVIEW_RETENTION_MS } from "../storage/repository-work.js";
import { processCiObservation, type CiObservation } from "../workers/ci-gate.js";
import type { DaemonRuntime } from "../cli/main.js";
import type { RetryReviewRequestResult } from "../cli/daemon/lifecycle.js";
import { StructuredLogger } from "../observability/logger.js";
import { bunCommandRunner, ciProofPassed, ciStatus, githubHost, isNeedsHuman, required, storedReviewConfigId } from "./production-command.js";
import { GjcLaneGenerationExhaustedError, runGjcReviewController, type GjcLaneLauncher } from "./gjc-review-controller.js";
import { DEFAULT_GJC_PRESET } from "../config/gjc-preset.js";
import { createProductionLaneLauncher } from "./gjc-production-lane-launcher.js";
import type { GjcHostModelTransport } from "./gjc-production-lane-launcher.js";
import { ExactHeadSnapshotError, materializeExactHeadSnapshot } from "./gjc-exact-head-snapshot.js";
import { createReviewFactSnapshotV1, type ReviewFactSnapshotV1 } from "./gjc-lane-broker.js";
import { controllerPolicyDigestV1, type ControllerSynthesisDecisionV1 } from "../../contracts/review-controller-v1/contract.js";
import { publishReview } from "../workers/publication.js";
import { renderCiFailureReview, renderFormalReview } from "../review/renderer.js";
import { findPublishedVerdict } from "../github-user/publisher.js";
import { ControllerWorktreeExistsError, createControllerWorktree, isControllerWorktreeQuarantineName, parseControllerWorktreeName, reclaimControllerWorktree } from "./gjc-controller-worktree.js";
import { classifyControllerWorktreeOwnership, reconcileClosedControllerWorkspaces, reconcileControllerWorkspaces, type ControllerWorktreeEvidence } from "./gjc-controller-worktree-recovery.js";
import type { GjcControllerSessionFactory } from "./gjc-controller-session.js";
import { preflightGjcReviewSeccompInstallation } from "../providers/gjc-review-seccomp.js";
import { probeGjcReviewSandboxNamespace } from "../providers/gjc-review-sandbox.js";
import type { ControlPlaneMetrics } from "../observability/metrics.js";
import { classifyGhError, isTransientGhError, RateLimitGate } from "../github-user/rate-limit.js";
export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";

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
  const reviewRequestListCache = new Map<string, { readonly list: readonly { readonly number: number; readonly headSha: string }[]; readonly expiresAt: number }>();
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
    const key = `${repository.owner}/${repository.name}`;
    const cached = reviewRequestListCache.get(key);
    const requestedList = cached !== undefined && cached.expiresAt > Date.now()
      ? cached.list
      : await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name });
    reviewRequestListCache.set(key, { list: requestedList, expiresAt: Date.now() + 250 });
    return await newReviewRequestAt(repository, pullRequestNumber, requestedList, headSha) !== undefined;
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
    const candidates = new Map<number, string>();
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
    for (const snapshot of storedSnapshots) {
      if (snapshot.repositoryId === repository.id && !cachedMerged.has(snapshot.pullRequestNumber)) candidates.set(snapshot.pullRequestNumber, snapshot.headSha);
    }
    for (const candidate of options.repositories.listTerminalReviewCandidates(repository.id)) {
      if (!cachedMerged.has(candidate.pullRequestNumber)) candidates.set(candidate.pullRequestNumber, candidate.headSha);
    }
    const viewerLogin = viewer.login.toLowerCase();
    const bounded = [...candidates.entries()].slice(0, 100);
    const observeCandidate = async ([pullRequestNumber, candidateHeadSha]: readonly [number, string]): Promise<CompletedReviewObservation | undefined> => {
      try {
        const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
        const current = await gateway.getPullRequest(pr);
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
        if (latestReview === undefined || latestRequest === undefined) {
          return { repositoryId: repository.id, pullRequestNumber, headSha, status: "STALE" as const, staleReason: "not_resolved" };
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
      const rollups = gateway.getPullRequestCheckRollups
        ? await gateway.getPullRequestCheckRollups({ owner: repository.owner, repo: repository.name }, pending.map((entry) => entry.pullRequestNumber))
        : undefined;
      const after = gateway.getPullRequestHeads
        ? await gateway.getPullRequestHeads({ owner: repository.owner, repo: repository.name }, pending.map((entry) => entry.pullRequestNumber))
        : undefined;
      for (const entry of pending) {
        const key = `${entry.pullRequestNumber}:${entry.headSha.toLowerCase()}`;
        if (!rollups) {
          const before = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: entry.pullRequestNumber });
          if (before.headRefOid.toLowerCase() !== entry.headSha.toLowerCase()) { output.set(key, undefined); continue; }
          if (before.state === "CLOSED" || before.state === "MERGED") { output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: "CANCELLED" }); continue; }
          if (before.state !== "OPEN" || before.isDraft) { output.set(key, undefined); continue; }
          const checks = await gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: entry.pullRequestNumber });
          const confirmed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: entry.pullRequestNumber });
          if (confirmed.headRefOid.toLowerCase() !== entry.headSha.toLowerCase()) { output.set(key, undefined); continue; }
          if (confirmed.state === "CLOSED" || confirmed.state === "MERGED") { output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: "CANCELLED" }); continue; }
          if (confirmed.state !== "OPEN" || confirmed.isDraft) { output.set(key, undefined); continue; }
          output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: ciStatus(repository, checks), running: checks.some((check) => check.running === true), baseSha: confirmed.baseRefOid, reviewConfigId: storedReviewConfigId(repository), failedChecks: checks.filter((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL")).map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, ...(check.link === null ? {} : { link: check.link }) })) });
          continue;
        }
        const before = rollups.get(entry.pullRequestNumber);
        if (!before || before.headRefOid.toLowerCase() !== entry.headSha.toLowerCase()) { output.set(key, undefined); continue; }
        if (before.state === "CLOSED" || before.state === "MERGED") { output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: "CANCELLED" }); continue; }
        if (before.state !== "OPEN" || before.isDraft) { output.set(key, undefined); continue; }
        const confirmed = after?.get(entry.pullRequestNumber) ?? await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: entry.pullRequestNumber });
        if (!confirmed || confirmed.headRefOid.toLowerCase() !== entry.headSha.toLowerCase()) { output.set(key, undefined); continue; }
        if (confirmed.state === "CLOSED" || confirmed.state === "MERGED") { output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: "CANCELLED" }); continue; }
        if (confirmed.state !== "OPEN" || confirmed.isDraft) { output.set(key, undefined); continue; }
        const checks = before.checks;
        output.set(key, { repositoryId: repository.id, pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha, status: ciStatus(repository, checks), running: checks.some((check) => check.running === true), baseSha: confirmed.baseRefOid, reviewConfigId: storedReviewConfigId(repository), failedChecks: checks.filter((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL")).map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, ...(check.link === null ? {} : { link: check.link }) })) });
      }
      options.metrics?.api("rollup_batch", "success");
      return output;
    } catch (error) {
      options.metrics?.api("rollup_batch", classifyGhError(error) ? "rate_limited" : "failure");
      throw error;
    }
  };
  const refreshCi = async (repository: RepositoryConfig, pullRequestNumber: number, headSha: string): Promise<CiObservation | undefined> => {
    try {
      if (repository.provider !== "github") throw new TypeError(`Unsupported production provider ${repository.provider}`);
      const pr = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
      if (pr.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
      if (pr.state === "CLOSED" || pr.state === "MERGED") return { repositoryId: repository.id, pullRequestNumber, headSha, status: "CANCELLED" };
      if (pr.state !== "OPEN" || pr.isDraft) return undefined;
      const checks = await gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
      const observed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
      if (observed.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
      if (observed.state === "CLOSED" || observed.state === "MERGED") return { repositoryId: repository.id, pullRequestNumber, headSha, status: "CANCELLED" };
      if (observed.state !== "OPEN" || observed.isDraft) return undefined;
      options.metrics?.api("refresh_ci", "success");
      return {
        repositoryId: repository.id,
        pullRequestNumber,
        headSha,
        status: ciStatus(repository, checks),
        running: checks.some((check) => check.running === true),
        baseSha: observed.baseRefOid,
        reviewConfigId: storedReviewConfigId(repository),
        failedChecks: checks.filter((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL")).map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, ...(check.link === null ? {} : { link: check.link }) })),
      };
    } catch (error) {
      options.metrics?.api("refresh_ci", classifyGhError(error) ? "rate_limited" : "failure");
      throw error;
    }
  };
  const retryReviewJobRequest = async (job: RetryableFailedJob, repository: RepositoryConfig): Promise<RetryReviewRequestResult> => {
    if (job.publicationCommittedAt) return "blocked_publication_committed";
    const observation = await refreshCi(repository, job.pullRequestNumber, job.headSha);
    if (!observation || observation.headSha.toLowerCase() !== job.headSha.toLowerCase() || observation.baseSha === undefined || (observation.reviewConfigId !== undefined && observation.reviewConfigId !== job.reviewConfigId)) {
      return "blocked_stale";
    }
    if (observation.status === "CANCELLED") return "blocked_stale";
    if (!await hasNewReviewRequest(repository, job.pullRequestNumber, job.headSha)) return "blocked_stale";
    if (observation.running === true || (requiresPassedCi(repository) && observation.status !== "PASSED")) return "ci_blocked";
    const snapshotId = options.repositories.recordCiSnapshot(repository.id, job.pullRequestNumber, job.headSha, observation.status, observation.sourceUrl, false);
    return { status: "requeued", snapshotId, baseSha: observation.baseSha };
  };
  const publishCiFailure = async (observation: CiObservation): Promise<void> => {
    const repository = options.repositories.getEnabledRepository(observation.repositoryId);
    if (!repository || !requiresPassedCi(repository) || observation.baseSha === undefined) return;
    const failedChecks = observation.failedChecks ?? [];
    const body = renderCiFailureReview({
      reviewedHeadSha: observation.headSha,
      baseSha: observation.baseSha,
      failedChecks,
      evidenceDigest: sha256Hex(canonicalizeJson(failedChecks as unknown as JsonValue)),
      marker: `ci-failure:${observation.headSha}`,
    });
    try {
    await publishReview("CHANGES_REQUESTED", {
      repositories: options.repositories,
      repositoryId: repository.id,
      gateway,
      isCurrent: async () => {
        const before = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        if (before.state !== "OPEN" || before.isDraft || before.headRefOid.toLowerCase() !== observation.headSha.toLowerCase()) return false;
        const checks = await gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        const after = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        return after.state === "OPEN" && !after.isDraft && after.headRefOid.toLowerCase() === observation.headSha.toLowerCase()
          && !checks.some((check) => check.running === true)
          && checks.some((check) => !isNeedsHuman(check) && (check.bucket === "fail" || check.bucket === "FAIL"));
      },
      pr: { owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber, headSha: observation.headSha },
      body,
      commentOnSelfReview: repository.commentOnSelfReview ?? true,
      actionKey: "publish-ci:CHANGES_REQUESTED",
    });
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
  const reconcileClosedPullRequest = async (repository: RepositoryConfig, pullRequestNumber: number, status: "MERGED" | "STALE"): Promise<void> => {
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
    refreshCi,
    refreshCiBatch,
    publishCiFailure,
    clearCiFailure,
    discoverCompletedReviews,
    async discoverOpenPullRequests(repository): Promise<readonly CiObservation[]> {
      if (repository.provider !== "github" || !gateway.listReviewRequestedPullRequests) throw new Error("Authenticated GitHub review-request discovery is unavailable");
      const pullRequests = await gateway.listReviewRequestedPullRequests({ owner: repository.owner, repo: repository.name });
      const requested: { readonly pr: typeof pullRequests[number]; readonly requestedAt: string | undefined }[] = [];
      let next = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          const index = next++;
          const pr = pullRequests[index];
          if (pr === undefined) return;
          requested.push({ pr, requestedAt: await newReviewRequestAt(repository, pr.number, pullRequests, pr.headSha) });
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, pullRequests.length) }, () => worker()));
      return requested.filter(({ requestedAt }) => requestedAt !== undefined).map(({ pr, requestedAt }) => ({
        repositoryId: repository.id,
        pullRequestNumber: pr.number,
        headSha: pr.headSha,
        status: "PENDING" as const,
        ...(requestedAt === undefined ? {} : { reviewRequestAt: requestedAt }),
        baseSha: pr.baseSha,
        reviewConfigId: storedReviewConfigId(repository),
      }));
    },
    async reconcileAmbiguousPublication(repository, pullRequestNumber, headSha, verdict, actionKey): Promise<void> {
      if (verdict === "OWNER_CONFIRMATION_REQUIRED") {
        throw new Error("Owner-confirmation outcomes are never publishable");
      }
      if (actionKey === "publish-ci:CHANGES_REQUESTED") {
        const body = actionBody(options.repositories.actionReservationDetail(repository.id, pullRequestNumber, headSha, actionKey));
        const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha };
        const existing = await findPublishedVerdict(gateway, "CHANGES_REQUESTED", pr, body, repository.commentOnSelfReview ?? true);
        if (existing) {
          options.repositories.releaseAmbiguousActionReservation(repository.id, pullRequestNumber, headSha, actionKey);
          const recovered = options.repositories.reserveAction(repository.id, pullRequestNumber, headSha, actionKey, { body });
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
      const body = actionDetail === undefined ? publicationBody(completedDetail) : actionBody(actionDetail);
      const ownerJobId = options.repositories.actionReservationJobId(repository.id, pullRequestNumber, headSha, actionKey);
      if (ownerJobId !== undefined) {
        const existing = await findPublishedVerdict(gateway, verdict, { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha }, body, repository.commentOnSelfReview ?? true);
        if (existing) {
          if (options.repositories.releaseAmbiguousActionReservation(repository.id, pullRequestNumber, headSha, actionKey)) {
            const recovered = options.repositories.reserveAction(repository.id, pullRequestNumber, headSha, actionKey, { body }, undefined, ownerJobId);
            if (!recovered) throw new Error("Publication reservation cannot be recovered after confirmation");
            options.repositories.completeActionReservation(repository.id, pullRequestNumber, headSha, actionKey, recovered.claimToken);
          }
          options.repositories.resolvePublicationReconciledJob(ownerJobId);
        } else options.repositories.confirmAmbiguousActionAbsent(repository.id, pullRequestNumber, headSha, actionKey);
        return;
      }
      const outcome = await publishReview(verdict, {
        repositories: options.repositories,
        repositoryId: repository.id,
        gateway,
        isCurrent: () => isCurrentPublication(repository, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId, controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET)),
        pr: { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha },
        body,
        ...(ownerJobId === undefined ? {} : { jobId: ownerJobId }),
        commentOnSelfReview: repository.commentOnSelfReview ?? true,
        actionKey,
      });
      if (outcome.kind === "stale") {
        options.repositories.confirmAmbiguousActionAbsent(repository.id, pullRequestNumber, headSha, actionKey);
        await rolloverLatestHead(repository.id, pullRequestNumber, headSha);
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
      if (!await hasNewReviewRequest(repository, job.pullRequestNumber)) {
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { reason: "Review request is no longer active for this exact head." }, completion: "cancel" };
      }
      const reviewConfigId = job.reviewConfigId;
      const reviewPolicyId = controllerPolicyDigestV1(preset);
      const pr = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: job.pullRequestNumber });
      const checks = await gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: job.pullRequestNumber });
      if (checks.some((check) => check.running === true)) {
        options.repositories.recordCiAndEnqueue(job.repositoryId, job.pullRequestNumber, job.headSha, ciStatus(repository, checks), undefined, { baseSha: job.baseSha, reviewConfigId }, true);
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail: { reason: "CI is still running for this exact head." },
          completion: "cancel",
        };
      }
      if (repository.reviewConfigId !== reviewConfigId || pr.state !== "OPEN" || pr.isDraft || pr.headRefOid.toLowerCase() !== job.headSha.toLowerCase() || pr.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase() || (requiresPassedCi(repository) && !ciProofPassed(repository, checks))) {
        if (pr.headRefOid.toLowerCase() !== job.headSha.toLowerCase() || pr.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase()) {
          await rolloverLatestHead(job.repositoryId, job.pullRequestNumber, job.headSha);
        }
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail: { reason: "Review job became stale before controller execution." },
          completion: "cancel",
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
            return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { reason: error.message }, completion: "cancel" };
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
      });
      } catch (error) {
        if (isSnapshotCapacityError(error)) {
          return {
            verdict: "OWNER_CONFIRMATION_REQUIRED",
            detail: { reason: "Exact-head snapshot exceeds a review authority limit.", limitation: snapshotCapacityDetail(error.message) },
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
        });
      }
      let decision: ControllerSynthesisDecisionV1;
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
        if (error instanceof GjcLaneGenerationExhaustedError) {
          return {
            verdict: "OWNER_CONFIRMATION_REQUIRED",
            detail: { reason: error.message, lanes: error.results.map((result) => ({ lane: result.lane, status: result.status, output: result.output.slice(0, 1_000), outputDigest: result.outputDigest })) },
            completion: "cancel",
          };
        }
        if (error instanceof Error && error.name === "AbortError") {
          options.repositories.cancelReviewGeneration({
            jobId: job.id,
            repositoryId: job.repositoryId, pullRequestNumber: job.pullRequestNumber,
            headSha: job.headSha, baseSha: job.baseSha, presetId: preset, generation,
          }, error.message || "Review generation aborted");
          if (job.claimToken && options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
            options.repositories.cancelReviewJob(job.id, job.claimToken, error.message || "Review generation aborted");
          }
        }
        throw error;
      }
      if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED",
          detail: { reason: "Review job was cancelled before publication." },
          completion: "cancel",
        };
      }
      const ciEvidence = requiresPassedCi(repository)
        ? "Repository policy required passing CI; every gating current check passed before synthesis."
        : ciProofPassed(repository, checks)
          ? "Repository policy did not require passing CI; every gating current check passed before synthesis."
          : "Repository policy permits review before all gating checks pass; the current non-passing checks are recorded above and do not establish that checks passed.";
      const body = decision.decision === "OWNER_CONFIRMATION_REQUIRED" ? undefined : renderFormalReview({
        verdict: decision.decision === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "APPROVED",
        summary: decision.reason,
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
      publication = body === undefined ? undefined : await publishReview(decision.decision === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "APPROVED", {
        repositories: options.repositories,
        repositoryId: repository.id,
        gateway: publicationGateway,
        ...(publicationLiveClaim === undefined ? {
          isCurrent: () => isCurrentPublication(repository, job.pullRequestNumber, job.headSha, job.baseSha, reviewConfigId, reviewPolicyId),
        } : {
          isCurrent: () => isCurrentPublication(repository, job.pullRequestNumber, job.headSha, job.baseSha, reviewConfigId, reviewPolicyId, publicationLiveClaim),
        }),
        pr: { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber, headSha: job.headSha },
        body,
        jobId: job.id,
        commentOnSelfReview: repository.commentOnSelfReview ?? true,
      });
      if (body !== undefined) options.metrics?.api("publish", "success");
      } catch (error) {
        if (body !== undefined) options.metrics?.api("publish", "failure");
        throw error;
      }
      if (publication?.kind === "ambiguous") {
        if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
          return {
            verdict: "OWNER_CONFIRMATION_REQUIRED",
            detail: { reason: "Review job was cancelled before publication." },
            completion: "cancel",
          };
        }
        throw publication.error instanceof Error ? publication.error : new Error("Formal review publication is ambiguous");
      }
      if (body !== undefined && (publication === undefined || publication.kind === "duplicate")) {
        // A duplicate reservation is never safe to replay. Lease reconciliation
        // demotes expired owners to AMBIGUOUS; the periodic reconciler owns the
        // marker/verdict/commit evidence check and job resolution.
        options.repositories.reconcileExpiredLeases();
        return {
          verdict: decision.decision === "APPROVED" ? "APPROVED" : decision.decision === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "OWNER_CONFIRMATION_REQUIRED",
          detail: { ...decision, publicationBody: body, reason: "Formal review publication is already owned and requires reconciliation." },
          completion: "cancel",
        };
      }
      if (publication?.kind === "stale") {
        if (options.repositories.hasCommittedPublication(job.id)) {
          return {
            verdict: decision.decision === "APPROVED" ? "APPROVED" : decision.decision === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "OWNER_CONFIRMATION_REQUIRED",
            detail: body === undefined ? decision : { ...decision, publicationBody: body },
          };
        }
        if (!job.claimToken || !options.repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
          return {
            verdict: "OWNER_CONFIRMATION_REQUIRED",
            detail: { reason: "Review job was cancelled before publication." },
            completion: "cancel",
          };
        }
        const observation = await refreshCi({ ...repository, enabled: repository.enabled ?? true }, job.pullRequestNumber, job.headSha);
        if (observation && await hasNewReviewRequest(repository, job.pullRequestNumber, job.headSha)) processCiObservation(options.repositories, observation);
        else await rolloverLatestHead(job.repositoryId, job.pullRequestNumber, job.headSha);
      }
      return {
        verdict: decision.decision === "APPROVED" ? "APPROVED" : decision.decision === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "OWNER_CONFIRMATION_REQUIRED",
        detail: body === undefined ? decision : { ...decision, publicationBody: body },
        ...(publication?.kind === "stale" ? { completion: "cancel" as const } : {}),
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
    repository: Pick<RepositoryConfig, "id" | "owner" | "name" | "requirePassedCi" | "requiredCiChecks">,
    pullRequestNumber: number,
    headSha: string,
    baseSha: string | undefined,
    reviewConfigId: string | undefined,
    reviewPolicyId: string,
    liveClaim?: Readonly<{ jobId: string; claimToken: string }>,
  ): Promise<boolean> {
    if (liveClaim !== undefined && (liveClaim.claimToken === undefined || !options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken))) return false;
    const observed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    if (observed.state !== "OPEN" || observed.isDraft || observed.headRefOid.toLowerCase() !== headSha.toLowerCase() ||
      (baseSha !== undefined && observed.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) ||
      (reviewConfigId !== undefined && options.repositories.getEnabledRepository(repository.id)?.reviewConfigId !== reviewConfigId) ||
      controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) !== reviewPolicyId) return false;
    if (!await hasNewReviewRequest(repository, pullRequestNumber, headSha)) return false;
    const checks = await gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    const confirmed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    return (liveClaim === undefined || (liveClaim.claimToken !== undefined && options.repositories.hasLiveReviewClaim(liveClaim.jobId, liveClaim.claimToken))) &&
      confirmed.state === "OPEN" && !confirmed.isDraft && confirmed.headRefOid.toLowerCase() === headSha.toLowerCase() &&
      (baseSha === undefined || confirmed.baseRefOid.toLowerCase() === baseSha.toLowerCase()) &&
      (reviewConfigId === undefined || options.repositories.getEnabledRepository(repository.id)?.reviewConfigId === reviewConfigId) &&
      controllerPolicyDigestV1(options.config.gjc?.preset ?? DEFAULT_GJC_PRESET) === reviewPolicyId &&
      !checks.some((check) => check.running === true) &&
      (!requiresPassedCi(repository) || ciProofPassed(repository, checks));
  }

  /** Re-observes a superseding PR head before recording its CI and scheduling a fresh exact-head review. */
  async function rolloverLatestHead(repositoryId: string, pullRequestNumber: number, staleHeadSha: string): Promise<void> {
    const repository = options.repositories.getEnabledRepository(repositoryId);
    if (!repository || repository.provider !== "github") return;
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    const before = await gateway.getPullRequest(pr);
    if (before.state !== "OPEN" || before.isDraft) return;
    const checks = await gateway.getPullRequestChecks(pr);
    const confirmed = await gateway.getPullRequest(pr);
    if (confirmed.state !== "OPEN" || confirmed.isDraft ||
      confirmed.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase() ||
      confirmed.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase() ||
      confirmed.headRefOid.toLowerCase() === staleHeadSha.toLowerCase()) return;
    const currentRepository = options.repositories.getEnabledRepository(repositoryId);
    if (!currentRepository || currentRepository.provider !== "github" || !currentRepository.reviewConfigId) return;
    const status = ciStatus(currentRepository, checks);
    options.repositories.recordCiAndEnqueue(
      repositoryId,
      pullRequestNumber,
      confirmed.headRefOid,
      status,
      undefined,
      { baseSha: confirmed.baseRefOid, reviewConfigId: currentRepository.reviewConfigId },
      checks.some((check) => check.running === true),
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
