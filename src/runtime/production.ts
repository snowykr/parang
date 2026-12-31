import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CiReadOptions, ControlPlaneRuntime, DaemonDiagnostic } from "../cli/daemon/lifecycle.js";
import type { ReviewWorkerRuntime } from "../cli/daemon/review-worker.js";
import { resolveGjcPreset } from "../config/gjc-preset.js";
import { configuredGitHubHost, loadConfigFile } from "../config/load.js";
import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../config/types.js";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import {
  createGhGateway,
  type GhGateway,
  type OpenPullRequest,
  type PullRequestCheck,
  type PullRequestData,
  type PullRequestReview,
  type PullRequestReviewRequest,
} from "../github-user/gh-gateway.js";
import type { CoherentPullRequestObservation, PullRequestChecksObservation } from "../github-user/gh-gateway-pr.js";
import { isGhPullRequestNotFound } from "../github-user/gh-gateway-repository.js";
import {
  CoherentPullRequestObservationError,
  createCoherentPullRequestDiagnostic,
  createDescriptionObservationV1,
  type DescriptionObservationV1,
} from "../github-user/pr-intent.js";
import { type MutationTarget, PublicationFailure, reconcilePublishedVerdict } from "../github-user/publisher.js";
import { classifyGhError, isTransientGhError, RateLimitGate, rateLimitDeadline } from "../github-user/rate-limit.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { StructuredLogger } from "../observability/logger.js";
import type { ControlPlaneMetrics, DashboardHeadCaller, DashboardHeadPhase } from "../observability/metrics.js";
import {
  nativeAnalysisDigest,
  parseNativeReviewAnalysis,
  renderNativeReview,
  validateNativeReviewEvidence,
} from "../review/analysis.js";
import {
  type AttributionDecision,
  type validateAttributions,
  validateTerminalAttributions,
} from "../review/attribution.js";
import { REVIEW_ATTRIBUTION_BUDGET } from "../review/change-inventory.js";
import { DEFAULT_LEASE_MS, REMOTE_PREPARATION_LEASE_MS } from "../storage/lease.js";
import type { CompletedReviewObservation, CompletedReviewState, Repositories } from "../storage/repositories.js";
import {
  type CheckoutPolicyNoticeClaim,
  type CheckoutPolicyNoticePublisher,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  optionalCiFingerprint,
  type PublicationIntentV2Identity,
  publicationBodyDigestV2,
  publicationMarkerV2,
  RepositoryPausedError,
  type ReviewCompletion,
  WAITING_MERGEABILITY_MAX_AGE_MS,
  type WaitingMergeabilityAuthority,
} from "../storage/repository-types.js";
import {
  CheckoutPolicyNoticeAuthorityRevokedError,
  deliverCheckoutPolicyNotice,
  reconcileCheckoutPolicyNotice,
} from "../workers/checkout-policy-notice.js";
import {
  type CiObservation,
  captureWaitingMergeability,
  ciProofMetadata,
  isPrOnlyCiObservation,
  persistWaitingMergeability,
  processCiObservation,
} from "../workers/ci-gate.js";
import { type PublicationOutcome, publishReview } from "../workers/publication.js";
import {
  conflictNoticesAwaitingRead,
  type PullRequestNoticeUndecided,
  processPullRequestNotices,
} from "../workers/pull-request-notice.js";
import { REVIEW_WORKER_SHUTDOWN } from "../workers/scheduler.js";
import { BUN_UNTRUSTED_CWD_ARGS } from "./bun-untrusted-cwd.js";
import { ControllerEvidenceSlots } from "./controller-evidence.js";
import {
  ControllerWorktreeGitError,
  controllerWorktreeMarker,
  controllerWorktreeName,
  createControllerWorktree,
  hasExpectedControllerWorktreeMarker,
  reclaimAuthorizedControllerWorktree,
} from "./gjc-controller-worktree.js";
import {
  CheckoutPolicyBlockedError,
  DEFAULT_GJC_REVIEW_POLICY_MODE,
  GjcReviewSessionExitError,
  gjcReviewPolicyDigest,
  isCommentReviewCompletion,
  runGjcReviewSession,
} from "./gjc-review-session.js";
import { CommandNotStartedError, UndrainedCommandError } from "./native-child-process.js";
import {
  bunCommandRunner,
  CommandExecutionError,
  evaluateCi,
  isNeedsHuman,
  isReviewGeneratedCheck,
  isSupervisedCommandRunner,
  required,
  storedReviewConfigId,
} from "./production-command.js";
import {
  prepareRemoteReviewEvidence,
  type RemoteReviewCompute,
  type RemoteReviewDelivery,
  RemoteReviewEnvironmentError,
  RemoteReviewOutcomeError,
  RemoteReviewPreparationError,
  RemoteReviewSourceFetchError,
  verifyRemoteCheckoutPolicyBlock,
} from "./remote-review-compute.js";
import {
  isRepositoryCacheHeld,
  type RetainedRepositoryEvidence,
  releaseRepositoryEvidence,
} from "./repository-object-cache.js";
import {
  type ReviewAgentResult,
  type ReviewProgressStatus,
  type ReviewProgressVerdict,
  reviewAgentResultDigest,
} from "./review-agent-protocol.js";
import { createReviewDiagnosticStore, type ReviewDiagnosticOutcome } from "./review-diagnostic-store.js";
import {
  type LocalExtensionDecision,
  type LocalExtensionRejectionReason,
  LocalReviewExecutionBudget,
  REVIEW_EXECUTION_DECISION_WINDOW_MS,
  REVIEW_EXECUTION_EXTENSION_MS,
  type ReviewExecutionProgress,
} from "./review-execution-budget.js";
import { isReviewObjectDrainUnresolved } from "./review-object-transfer.js";
import { readReviewSourceIdentity } from "./review-source-identity.js";

export { makeAutoSelfReviewEpoch } from "../storage/repository-types.js";
export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";

const isNativeDrainUnresolved = (error: unknown): boolean =>
  error instanceof RemoteReviewPreparationError && error.reason === "native_drain_unresolved";

/** Active analysis sessions observe PR closure, never remote publication success. */
export const REMOTE_REVIEW_OBSERVATION_INTERVAL_MS = 120_000;
const LOCAL_REVIEW_OBSERVATION_INTERVAL_MS = 60_000;
const LOCAL_EXTENSION_REJECTION_REASONS = new Set<LocalExtensionRejectionReason>([
  "stale",
  "unknown",
  "no_response",
  "terminal",
  "superseded",
  "stopped",
  "lease_expired",
  "expired_decision_window",
  "identity_conflict",
  "before_soft_deadline",
  "not_live",
  "decided",
  "invalid_request",
  "authorization_expired",
]);
function normalizeLocalExtensionRejection(reason: string): LocalExtensionRejectionReason {
  return LOCAL_EXTENSION_REJECTION_REASONS.has(reason as LocalExtensionRejectionReason)
    ? (reason as LocalExtensionRejectionReason)
    : "unknown";
}

export interface AuthenticatedExtensionPullRequestInput {
  readonly gateway: Pick<GhGateway, "verifyUser" | "getPullRequest">;
  readonly login: string;
  readonly expectedViewerId: string | undefined;
  readonly reviewRef: { readonly owner: string; readonly repo: string; readonly number: number };
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly requestEpoch: string | undefined;
  readonly requestAuthority: "assignment" | "auto_self" | "manual" | undefined;
  readonly observedDescriptionDigest: string;
  readonly matchesAutoPrincipal: (
    pullRequest: PullRequestData,
    authenticated: { readonly id?: string; readonly login: string },
  ) => boolean;
  readonly hasEffectiveFormalReview: (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    requestEpoch?: string,
  ) => boolean;
  readonly hasLiveClaim: () => boolean;
  readonly stoppedOrBounded: () => LocalExtensionDecision | undefined;
}

export type AuthenticatedExtensionPullRequestResult =
  | {
      readonly ok: true;
      readonly authenticated: { readonly id: string; readonly login: string };
      readonly pullRequest: PullRequestData;
    }
  | { readonly ok: false; readonly reason: LocalExtensionDecision };

/**
 * Shared extension-time recheck for Local and SSH: re-authenticate the
 * publishing account, read the exact upstream pull request, and prove the
 * admitted head/base/description/authority still matches while re-fencing the
 * live claim and Stop or decision-window aborts after every await.
 */
export async function verifyAuthenticatedExtensionPullRequest(
  input: AuthenticatedExtensionPullRequestInput,
): Promise<AuthenticatedExtensionPullRequestResult> {
  const initialStopped = input.stoppedOrBounded();
  if (initialStopped !== undefined) return { ok: false, reason: initialStopped };
  if (!input.hasLiveClaim()) return { ok: false, reason: "lease_expired" };
  let authenticated: Awaited<ReturnType<GhGateway["verifyUser"]>>;
  let authenticatedId = "";
  let current: PullRequestData;
  try {
    authenticated = await input.gateway.verifyUser(input.login);
    const aborted = input.stoppedOrBounded();
    if (aborted !== undefined) return { ok: false, reason: aborted };
    const maybeAuthenticatedId = authenticated.id;
    if (
      maybeAuthenticatedId === undefined ||
      !/^[1-9][0-9]*$/.test(maybeAuthenticatedId) ||
      (input.expectedViewerId !== undefined && maybeAuthenticatedId !== input.expectedViewerId)
    )
      return { ok: false, reason: "identity_conflict" };
    authenticatedId = maybeAuthenticatedId;
    if (!input.hasLiveClaim()) return { ok: false, reason: "lease_expired" };
    current = await input.gateway.getPullRequest(input.reviewRef);
    const abortedAfter = input.stoppedOrBounded();
    if (abortedAfter !== undefined) return { ok: false, reason: abortedAfter };
  } catch {
    return { ok: false, reason: input.stoppedOrBounded() ?? "unknown" };
  }
  if (!input.hasLiveClaim()) return { ok: false, reason: "lease_expired" };
  if (
    current.state !== "OPEN" ||
    current.headRefOid.toLowerCase() !== input.headSha.toLowerCase() ||
    current.baseRefOid.toLowerCase() !== input.baseSha.toLowerCase()
  )
    return { ok: false, reason: "superseded" };
  if (current.isDraft && input.requestAuthority !== "manual") return { ok: false, reason: "superseded" };
  if (
    typeof current.title !== "string" ||
    typeof current.body !== "string" ||
    createDescriptionObservationV1({ title: current.title, body: current.body }).observedDescriptionDigest !==
      input.observedDescriptionDigest
  )
    return { ok: false, reason: "superseded" };
  if (
    input.requestAuthority === "auto_self" &&
    !input.matchesAutoPrincipal(current, { id: authenticated.id, login: authenticated.login })
  )
    return { ok: false, reason: "superseded" };
  if (
    input.requestAuthority !== "manual" &&
    input.requestAuthority !== "auto_self" &&
    input.hasEffectiveFormalReview(input.repositoryId, input.pullRequestNumber, input.headSha, input.requestEpoch)
  )
    return { ok: false, reason: "superseded" };
  if (
    input.requestAuthority === "assignment" &&
    !current.requestedReviewers.some((login) => login.toLowerCase() === authenticated.login.toLowerCase())
  )
    return { ok: false, reason: "superseded" };
  const stopped = input.stoppedOrBounded();
  if (stopped !== undefined) return { ok: false, reason: stopped };
  if (!input.hasLiveClaim()) return { ok: false, reason: "lease_expired" };
  return {
    ok: true,
    authenticated: { id: authenticatedId, login: authenticated.login },
    pullRequest: current,
  };
}

/** Wall-clock deadline of one review session (`PARANG_REVIEW_DEADLINE_MINUTES`). */
export const DEFAULT_REVIEW_DEADLINE_MINUTES = 60;
/** The largest whole-minute delay a 32-bit setTimeout accepts; a longer one fires at once. */
export const MAX_REVIEW_DEADLINE_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

/**
 * Hard budget for the one closure observation that runs after a review deadline.
 * The review signal is already aborted there, so this probe carries its own
 * bounded signal; a stalled `gh` child is terminated instead of running to the
 * 600-second command timeout while the worktree and custody are still held.
 */
const TERMINAL_CLOSURE_PROBE_MS = 500;

/**
 * Hard budget for recording an ended pull request's completed-review snapshot
 * after its closure was observed. The MERGED path reads the review list, and
 * when the viewer's latest verdict is CHANGES_REQUESTED also the pull request
 * and its commit list, as up to three sequential GitHub reads. It is a
 * separate signal from the closure probe so that probe cannot consume it;
 * worker shutdown still aborts it, and it remains bounded instead of running
 * to the 600-second command timeout while worktree custody is held.
 */
const TERMINAL_SNAPSHOT_BUDGET_MS = 2_000;

const diagnosticShaPrefix = /^[a-f0-9]{12}$/;
const diagnosticCorrelationKey = /^[A-Za-z0-9:._-]{1,64}$/;
const diagnosticReason = /^[a-z0-9_]{1,64}$/;

function boundedDiagnosticLogFields(diagnostic: DaemonDiagnostic): Readonly<Record<string, unknown>> {
  const fields: Record<string, unknown> = { component: diagnostic.component, error: diagnostic.error };
  if (diagnostic.operation === "discovery" || diagnostic.operation === "refresh")
    fields.operation = diagnostic.operation;
  if (typeof diagnostic.repositoryId === "string" && diagnostic.repositoryId.length > 0)
    fields.repositoryId = diagnostic.repositoryId.slice(0, 128);
  if (
    typeof diagnostic.pullRequestNumber === "number" &&
    Number.isSafeInteger(diagnostic.pullRequestNumber) &&
    diagnostic.pullRequestNumber > 0
  )
    fields.pullRequestNumber = diagnostic.pullRequestNumber;
  if (diagnostic.phase === "initial_head" || diagnostic.phase === "reread") fields.phase = diagnostic.phase;
  if (typeof diagnostic.reason === "string" && diagnosticReason.test(diagnostic.reason))
    fields.reason = diagnostic.reason;
  if (diagnostic.expectedHeadPrefix !== undefined && diagnosticShaPrefix.test(diagnostic.expectedHeadPrefix))
    fields.expectedHeadPrefix = diagnostic.expectedHeadPrefix;
  if (diagnostic.observedHeadPrefix !== undefined && diagnosticShaPrefix.test(diagnostic.observedHeadPrefix))
    fields.observedHeadPrefix = diagnostic.observedHeadPrefix;
  if (diagnostic.correlationKey !== undefined && diagnosticCorrelationKey.test(diagnostic.correlationKey))
    fields.correlationKey = diagnostic.correlationKey;
  return fields;
}

function boundedReviewCheckContext(checks: readonly PullRequestCheck[]) {
  const retained: JsonValue[] = [];
  let retainedBytes = 2;
  let omittedUtf8Bytes = 0;
  for (const check of checks) {
    const value = check as unknown as JsonValue;
    const bytes = Buffer.byteLength(canonicalizeJson(value), "utf8");
    const separatorBytes = retained.length === 0 ? 0 : 1;
    if (retainedBytes + separatorBytes + bytes > 65_536) {
      omittedUtf8Bytes += bytes;
      continue;
    }
    retained.push(value);
    retainedBytes += separatorBytes + bytes;
  }
  return {
    checks: retained,
    checksSummary: {
      totalCount: checks.length,
      omittedCount: checks.length - retained.length,
      omittedUtf8Bytes,
      runningCount: checks.filter((check) => check.running === true).length,
      needsHumanCount: checks.filter((check) => isNeedsHuman(check)).length,
    },
  };
}

/**
 * Said once when a failed checkout leaves a tree without its exact marker
 * QUARANTINED: the hourly scan passes it silently while it waits for the operator.
 */
function reportKeptCheckout(checkoutName: string): void {
  new StructuredLogger().warn("controller worktree kept after a failed checkout", {
    component: "review-worker",
    checkoutName: checkoutName.slice(0, 200),
    release: "parang worktree release <checkout-name> once the review ends",
  });
}

/**
 * Settles `work()` or rejects with the abort reason the moment `signal` aborts.
 * Gateway reads carry no per-call signal, so the publication preflight must
 * bind them to the review signal or they outlive its deadline and shutdown.
 *
 * `work` stays lazy and every rejection is observed: an already-aborted signal
 * must not start a read whose rejection nobody handles.
 */
export function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    let pending: Promise<T>;
    try {
      pending = work();
    } catch (error) {
      signal.removeEventListener("abort", abort);
      reject(error);
      return;
    }
    pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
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
  /** Canonical singleton-locked database; worker commands use the supervised runner. */
  readonly executionDatabasePath?: string;
  /** Persistent controller-owned agent sessions; never a local fallback for a remote assignment. */
  readonly remoteReviewCompute?: RemoteReviewCompute;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly metrics?: ControlPlaneMetrics;
  /** Review worker only: wall-clock deadline of each review session, in minutes. */
  readonly reviewDeadlineMinutes?: number;
  /** Hermetic integration seams; production uses the concrete defaults. */
  readonly seams?: Readonly<{
    readonly gateway?: GhGateway;
    /** Runs one non-isolated GJC turn in the prepared review worktree. */
    readonly runReviewSession?: typeof runGjcReviewSession;
    readonly createWorktree?: typeof createControllerWorktree;
    readonly prepareRemoteEvidence?: typeof prepareRemoteReviewEvidence;
    readonly validateAttributions?: typeof validateAttributions;
    readonly reviewSessionTimeoutMs?: number;
    readonly remoteObservationIntervalMs?: number;
    /** Hermetic Local soft-deadline progress decision standing in for the host checker. */
    readonly reviewProgressCheck?: (input: {
      readonly jobId: string;
      readonly attemptId: string;
      readonly signal: AbortSignal;
    }) => ReviewProgressVerdict | Promise<ReviewProgressVerdict>;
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
        | "current_head_review_unmatched";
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
  if (viewerRequests.some((request) => !Number.isFinite(Date.parse(request.requestedAt))))
    return { kind: "not_requested", reason: "invalid_timestamp" };
  const requestEpoch =
    viewerRequests.length === 0
      ? `1970-01-01T00:00:00.${BigInt(
          `0x${sha256Hex(canonicalizeJson({ schemaVersion: 1, repositoryIdentity: input.repositoryIdentity.toLowerCase(), pullRequestNumber: input.pullRequestNumber, headSha: input.headSha.toLowerCase(), reviewerLogin: viewer })).slice(0, 16)}`,
        )
          .toString()
          .padStart(20, "0")}Z`
      : viewerRequests.reduce((latest, request) =>
          Date.parse(request.requestedAt) > Date.parse(latest.requestedAt) ? request : latest,
        ).requestedAt;
  const currentHeadReviews = effectiveReviews.filter(
    (review) => review.login?.toLowerCase() === viewer && review.commitId.toLowerCase() === input.headSha.toLowerCase(),
  );
  if (currentHeadReviews.length === 0)
    return {
      kind: "requested",
      requestEpoch,
      reason: viewerRequests.length === 0 ? "assigned_without_request_event" : "no_current_head_review",
    };
  const latestReview = currentHeadReviews.reduce((latest, review) => (review.id > latest.id ? review : latest));
  if (latestReview.state.toUpperCase() === "DISMISSED")
    return { kind: "requested", requestEpoch, reason: "current_head_review_dismissed" };
  // Remote submission time cannot prove which sealed request epoch a review
  // answered. Exact local publication evidence is checked by the worker gate.
  return { kind: "requested", requestEpoch, reason: "current_head_review_unmatched" };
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
  const reviewDeadlineMinutes = options.reviewDeadlineMinutes ?? DEFAULT_REVIEW_DEADLINE_MINUTES;
  const policyDigest = gjcReviewPolicyDigest();
  const host = configuredGitHubHost(options.config);
  const credential: GitHubUserCredential = {
    kind: "github_user",
    token: required(environment, "PARANG_GITHUB_USER_TOKEN"),
    ...(environment.PARANG_GITHUB_USER_LOGIN === undefined ? {} : { login: environment.PARANG_GITHUB_USER_LOGIN }),
    ...(host === undefined ? {} : { host }),
  };
  const runner = options.runner ?? bunCommandRunner;
  const gateway = options.seams?.gateway ?? createGhGateway(credential, runner, environment);
  type ObservationRepository = Pick<
    RepositoryConfig,
    "id" | "owner" | "name" | "ciSource" | "reviewConfigId" | "requirePassedCi" | "requiredCiChecks" | "policyDigest"
  >;
  const readRepositoryPolicy = (
    repository: ObservationRepository,
  ): ObservationRepository & {
    readonly requirePassedCi: boolean;
    readonly requiredCiChecks: readonly string[];
    readonly ciSource: "rest_check_runs" | "graphql_status_check_rollup";
  } => {
    const stored = options.repositories.getRepository(repository.id);
    return {
      ...repository,
      requirePassedCi: requiresPassedCi(stored ?? repository),
      requiredCiChecks: stored?.requiredCiChecks ?? repository.requiredCiChecks ?? [],
      ciSource: stored?.ciSource ?? repository.ciSource ?? "rest_check_runs",
      ...(stored?.reviewConfigId === undefined ? {} : { reviewConfigId: stored.reviewConfigId }),
      ...(stored?.policyDigest === undefined ? {} : { policyDigest: stored.policyDigest }),
    };
  };
  const sameObservationPolicy = (left: ObservationRepository, right: ObservationRepository): boolean =>
    requiresPassedCi(left) === requiresPassedCi(right) &&
    left.ciSource === right.ciSource &&
    left.reviewConfigId === right.reviewConfigId &&
    left.policyDigest === right.policyDigest &&
    (left.requiredCiChecks ?? []).length === (right.requiredCiChecks ?? []).length &&
    (left.requiredCiChecks ?? []).every((value, index) => value === right.requiredCiChecks?.[index]);
  // `readGateway` is required rather than defaulted: a caller that needs the
  // review signal bound to its reads must pass the gateway built with that
  // signal, and a later added read cannot fall back to the session gateway.
  const observeChecks = async (
    readGateway: GhGateway,
    repository: Pick<RepositoryConfig, "owner" | "name" | "ciSource">,
    pr: { readonly owner: string; readonly repo: string; readonly number: number },
    expectedHeadSha?: string,
    reuseNegativeCheckDiagnostics = false,
    onHeadRead?: (headSha: string) => void,
  ): Promise<PullRequestChecksObservation> => {
    const explicitGraphQl = repository.ciSource === "graphql_status_check_rollup";
    if (explicitGraphQl && readGateway.getPullRequestGraphQlChecks === undefined)
      throw new Error("Explicit GraphQL CI source is unavailable");
    try {
      const checks = explicitGraphQl
        ? await readGateway.getPullRequestGraphQlChecks!(pr, expectedHeadSha, onHeadRead)
        : await (readGateway.getPullRequestRestChecks?.(
            pr,
            expectedHeadSha,
            reuseNegativeCheckDiagnostics,
            onHeadRead,
          ) ?? readGateway.getPullRequestChecks(pr, expectedHeadSha, onHeadRead));
      options.metrics?.api("pr_check_observation", "success");
      return checks;
    } catch (error) {
      options.metrics?.api("pr_check_observation", classifyGhError(error) ? "rate_limited" : "failure");
      throw error;
    }
  };
  const captureQueuedCiRefreshAuthority = (
    repository: Pick<RepositoryConfig, "id" | "reviewConfigId">,
    pullRequestNumber: number,
    headSha: string,
  ) =>
    repository.reviewConfigId === undefined
      ? undefined
      : options.repositories.captureQueuedCiRefreshAuthority({
          repositoryId: repository.id,
          pullRequestNumber,
          headSha,
          reviewConfigId: repository.reviewConfigId,
          policyDigest,
        });
  const fenceUnresolvedQueuedCiRefresh = (
    authority: ReturnType<typeof captureQueuedCiRefreshAuthority>,
    observationError: unknown,
  ): void => {
    if (authority === undefined) return;
    try {
      options.repositories.fenceUnresolvedQueuedCiRefresh(authority);
    } catch (error) {
      // Preserve the original read error and its rate-limit classification,
      // while making a failure to withdraw queued authority visible.
      new StructuredLogger().error("unable to fence unresolved queued CI refresh", {
        error,
        observationError,
        repositoryId: authority.repositoryId,
        pullRequestNumber: authority.pullRequestNumber,
      });
    }
  };
  // All current-PR reads use the same persisted read-start ordering fence.
  // A locally newer read also supersedes in-flight reads when its optional
  // capture cannot acquire the writer lock.
  const activeDashboardReads = new Map<string, object>();
  // Effects from one claim share a buffer. Only its last observation for a PR
  // may settle a snapshot; another claim must never suppress that observation.
  const deferredDashboardReads = new WeakMap<(effect: () => void) => void, Map<string, number>>();
  let deferredDashboardReadSequence = 0;
  class DashboardHeadReadNotAdmitted extends Error {}
  const dashboardHeadRead = async <T>(
    caller: DashboardHeadCaller,
    repositoryId: string,
    pullRequestNumber: number,
    read: () => Promise<T>,
    head: (value: T) => string | { readonly provisional: string },
    rejectedHead?: () => string | { readonly provisional: string } | undefined,
    managementCurrent?: () => boolean,
    skipHeadPersistence = false,
    requireHeadCapture = false,
    deferHeadEffect?: (effect: () => void) => void,
    deferHeadFailureEffect?: (effect: () => void) => void,
  ): Promise<T> => {
    if (skipHeadPersistence) {
      // Read the existing fence before the authenticated GET, without granting
      // rejected deliveries any durable authority or capturing after the GET.
      const snapshot =
        deferHeadEffect || deferHeadFailureEffect
          ? options.repositories.captureDeferredDashboardHeadRead(repositoryId, pullRequestNumber)
          : undefined;
      const sequence = ++deferredDashboardReadSequence;
      const deferSettlement = (
        sha: string | undefined,
        defer: ((effect: () => void) => void) | undefined,
        evidence: "settle" | "revoke-only",
      ) => {
        if (sha === undefined || defer === undefined) return;
        let latest = deferredDashboardReads.get(defer);
        if (!latest) {
          latest = new Map();
          deferredDashboardReads.set(defer, latest);
        }
        const key = `${repositoryId}:${pullRequestNumber}`;
        if ((latest.get(key) ?? 0) > sequence) return;
        latest.set(key, sequence);
        if (snapshot === undefined) return;
        const batch = latest;
        defer(() => {
          if (batch.get(key) === sequence && (!managementCurrent || managementCurrent()))
            options.repositories.settleDeferredDashboardHeadRead(snapshot, sha, evidence);
        });
      };
      try {
        const result = await read();
        const observed = head(result);
        if (typeof observed === "string") deferSettlement(observed, deferHeadEffect, "settle");
        else deferSettlement(observed.provisional, deferHeadEffect, "revoke-only");
        return result;
      } catch (error) {
        const observed = rejectedHead?.();
        deferSettlement(
          typeof observed === "string" ? observed : observed?.provisional,
          deferHeadFailureEffect ?? deferHeadEffect,
          typeof observed === "string" ? "settle" : "revoke-only",
        );
        throw error;
      }
    }
    // Count each contended write attempt by phase, including retries, but
    // count at most one skipped write per affected authenticated read.
    let contended = false;
    const optionalWrite = <R>(phase: DashboardHeadPhase, operation: () => R): R | undefined => {
      try {
        return operation();
      } catch (error) {
        const code = error instanceof Error ? String((error as Error & { code?: string }).code) : "";
        if (
          !/^SQLITE_(BUSY|LOCKED)(?:_\w+)?$/.test(code) &&
          !(error instanceof Error && /database (?:table )?is locked/i.test(error.message))
        )
          throw error;
        contended = true;
        options.metrics?.dashboardHeadContention(caller, phase);
        return undefined;
      }
    };
    const key = `${repositoryId}:${pullRequestNumber}`;
    const token = {};
    activeDashboardReads.set(key, token);
    try {
      const managementRevision = options.repositories.getRepository(repositoryId)?.managementRevision;
      const nonce =
        managementRevision !== undefined && (!managementCurrent || managementCurrent())
          ? options.repositories.writeDashboardHeadFence(repositoryId, pullRequestNumber)
          : undefined;
      const generation =
        nonce !== undefined && managementRevision !== undefined && (!managementCurrent || managementCurrent())
          ? optionalWrite("capture", () =>
              options.repositories.captureDashboardHeadRead(repositoryId, pullRequestNumber, managementRevision, nonce),
            )
          : undefined;
      if (requireHeadCapture && generation === undefined) {
        // A missing sidecar must not suppress MERGEABLE evidence for conflict
        // notices. Retire the cache below; never certify this untracked GET.
        // A failed SQL capture with an available epoch still indicates contention.
        if (nonce !== undefined || managementRevision === undefined || (managementCurrent && !managementCurrent()))
          throw new DashboardHeadReadNotAdmitted();
        new StructuredLogger().warn("dashboard head fence unavailable; reading notice evidence only", {
          component: "completed-review-discovery",
          repositoryId,
          pullRequestNumber,
        });
      }
      const invalidate = () => {
        if (managementRevision === undefined || (managementCurrent && !managementCurrent())) return true;
        return optionalWrite("invalidate", () =>
          options.repositories.invalidateDashboardHeadRead(repositoryId, pullRequestNumber, managementRevision),
        );
      };
      const invalidated = generation !== undefined || invalidate();
      if (requireHeadCapture && !invalidated) throw new DashboardHeadReadNotAdmitted();
      const commit = (sha: string | undefined, provisional: boolean) => {
        // A required GET must not depend on the display cache. If both stores
        // were busy, retry invalidation without ever certifying that GET.
        if (!invalidated) invalidate();
        if (
          sha !== undefined &&
          generation !== undefined &&
          managementRevision !== undefined &&
          (!managementCurrent || managementCurrent())
        ) {
          const confirm = () =>
            options.repositories.commitDashboardHeadRead(
              repositoryId,
              pullRequestNumber,
              generation,
              sha,
              managementRevision,
              provisional ? "revoke-only" : activeDashboardReads.get(key) === token ? "confirm" : "settle",
            );
          let committed = optionalWrite("commit", confirm);
          // A short WAL transaction may already have ended. Retry once without
          // waiting, recapturing the generation, or issuing another GitHub read.
          if (
            committed === undefined &&
            caller === "completed_discovery" &&
            !provisional &&
            activeDashboardReads.get(key) === token &&
            (!managementCurrent || managementCurrent())
          ) {
            committed = optionalWrite("commit", confirm);
            if (committed) {
              contended = false;
              options.metrics?.dashboardHeadRecovered(caller);
            }
          }
          // A busy writer must not leave a carried conflict visible after a
          // positive read. A false CAS may already have revoked stale evidence.
          if (
            committed === undefined &&
            optionalWrite("revoke", () =>
              options.repositories.revokeCarriedDashboardHead(repositoryId, pullRequestNumber, generation, sha),
            ) !== true
          ) {
            // The marker may fail while a newer confirmation commits. Never
            // remove its shared epoch; retry only a generation-guarded revocation.
            optionalWrite("revoke", () =>
              options.repositories.commitDashboardHeadRead(
                repositoryId,
                pullRequestNumber,
                generation,
                sha,
                managementRevision,
                "revoke-only",
              ),
            );
          }
        }
      };
      try {
        const result = await read();
        const observed = head(result);
        commit(typeof observed === "string" ? observed : observed.provisional, typeof observed !== "string");
        return result;
      } catch (error) {
        // A pre-check GET can disprove a carried head, but cannot refresh it.
        const observed = rejectedHead?.();
        commit(typeof observed === "string" ? observed : observed?.provisional, true);
        throw error;
      } finally {
        // A required capture can fail before any authenticated GET is attempted.
        if (contended) options.metrics?.dashboardHeadSkipped(caller);
      }
    } finally {
      if (activeDashboardReads.get(key) === token) activeDashboardReads.delete(key);
    }
  };
  type PolicyCoherentPullRequestObservation = CoherentPullRequestObservation & {
    readonly mergeabilityObservedAt?: string;
    readonly readRepository: ObservationRepository & {
      readonly requirePassedCi: boolean;
      readonly requiredCiChecks: readonly string[];
      readonly ciSource: "rest_check_runs" | "graphql_status_check_rollup";
    };
    readonly checksObserved: boolean;
  };
  const attachCoherentDiagnostic = (
    error: CoherentPullRequestObservationError,
    context: Readonly<{
      pullRequestNumber: number;
      expectedHeadSha: string;
      observedHeadSha?: string;
    }>,
  ): void => {
    const current = error.diagnostic;
    error.diagnostic = createCoherentPullRequestDiagnostic({
      reason: current.reason ?? error.kind,
      phase: current.phase ?? (error.kind === "expected_head_mismatch" ? "initial_head" : "reread"),
      pullRequestNumber: current.pullRequestNumber ?? context.pullRequestNumber,
      ...(current.expectedHeadPrefix !== undefined
        ? { expectedHeadPrefix: current.expectedHeadPrefix }
        : { expectedHeadSha: context.expectedHeadSha }),
      ...(current.observedHeadPrefix !== undefined
        ? { observedHeadPrefix: current.observedHeadPrefix }
        : context.observedHeadSha === undefined
          ? {}
          : { observedHeadSha: context.observedHeadSha }),
      ...(current.correlationKey === undefined ? {} : { correlationKey: current.correlationKey }),
    });
  };
  const observeCoherentPullRequest = async (
    caller: DashboardHeadCaller,
    readGateway: GhGateway,
    repository: ObservationRepository,
    pullRequestNumber: number,
    expectedHeadSha: string,
    /** `reuse_negative` may reuse remembered non-`needs-human` diagnostics; `skip` reads no CI. */
    checks: "fresh" | "reuse_negative" | "skip" = "fresh",
    /** Told the base of each read of the pull request as it returns, also when the observation then fails. */
    onBaseRead?: (baseSha: string) => void,
    managementCurrent?: () => boolean,
    deferEffect?: (effect: () => void) => void,
    skipHeadPersistence = false,
    deferSuccessEffect?: (effect: () => void) => void,
    deferHeadEffect?: (effect: () => void) => void,
    manual = false,
  ): Promise<PolicyCoherentPullRequestObservation> => {
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const readRepository = readRepositoryPolicy(repository);
      const policyState = readRepository;
      const checksObserved = checks !== "skip" && (manual || requiresPassedCi(readRepository));
      const effectiveChecks = checksObserved ? checks : "skip";
      const assertManagement = () => {
        if (managementCurrent && !managementCurrent()) throw new RepositoryPausedError(readRepository.id);
      };
      const authority = captureQueuedCiRefreshAuthority(readRepository, pullRequestNumber, expectedHeadSha);
      let observedHead: string | undefined;
      const rejectedHead = () =>
        observedHead === undefined
          ? undefined
          : observedHead.toLowerCase() !== expectedHeadSha.toLowerCase()
            ? observedHead
            : { provisional: observedHead };
      const observe = async (
        target: typeof pr,
        expected: string | undefined,
      ): Promise<PullRequestChecksObservation> => {
        assertManagement();
        const result = !checksObserved
          ? Object.freeze([])
          : await observeChecks(
              readGateway,
              readRepository,
              target,
              expected,
              effectiveChecks === "reuse_negative",
              (sha) => {
                observedHead = sha;
              },
            );
        assertManagement();
        return result;
      };
      const baseRead = (baseSha: string) => {
        assertManagement();
        onBaseRead?.(baseSha);
      };
      try {
        assertManagement();
        let result: CoherentPullRequestObservation & { readonly mergeabilityObservedAt?: string };
        if (readGateway.getCoherentPullRequestObservation !== undefined) {
          result = await dashboardHeadRead(
            caller,
            readRepository.id,
            pullRequestNumber,
            () =>
              readGateway.getCoherentPullRequestObservation!(pr, expectedHeadSha, observe, baseRead, (sha) => {
                observedHead = sha;
              }),
            (value) => value.pullRequest.headRefOid,
            rejectedHead,
            managementCurrent,
            skipHeadPersistence,
            false,
            deferHeadEffect ?? deferSuccessEffect,
            deferHeadEffect ?? deferEffect,
          );
        } else {
          // Hermetic gateway seams may not expose the concrete helper. Preserve its
          // authenticated read contract locally rather than falling back to a
          // head/base-only observation.
          result = await dashboardHeadRead(
            caller,
            readRepository.id,
            pullRequestNumber,
            async () => {
              const before = await readGateway.getPullRequest(pr);
              observedHead = before.headRefOid;
              baseRead(before.baseRefOid);
              if (before.headRefOid.toLowerCase() !== expectedHeadSha.toLowerCase())
                throw new CoherentPullRequestObservationError("expected_head_mismatch");
              if (typeof before.title !== "string" || typeof before.body !== "string")
                throw new Error("Pull request title and body are required for coherent observation");
              const description = createDescriptionObservationV1({ title: before.title, body: before.body });
              const observedChecks = await observe(pr, expectedHeadSha);
              const after = await readGateway.getPullRequest(pr);
              observedHead = after.headRefOid;
              baseRead(after.baseRefOid);
              const mergeabilityObservedAt = new Date().toISOString();
              if (after.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase())
                throw new CoherentPullRequestObservationError("head_drift");
              if (after.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase())
                throw new CoherentPullRequestObservationError("base_drift");
              if (after.state !== before.state || after.authorLogin.toLowerCase() !== before.authorLogin.toLowerCase())
                throw new CoherentPullRequestObservationError("state_drift");
              if (after.isDraft !== before.isDraft) throw new CoherentPullRequestObservationError("draft_drift");
              let confirmedDescription: DescriptionObservationV1 | undefined;
              try {
                if (typeof after.title === "string" && typeof after.body === "string")
                  confirmedDescription = createDescriptionObservationV1({ title: after.title, body: after.body });
              } catch {
                // A description that no longer projects changed too.
              }
              if (confirmedDescription?.observedDescriptionDigest !== description.observedDescriptionDigest)
                throw new CoherentPullRequestObservationError("description_drift", after.baseRefOid);
              return {
                pullRequest: after,
                checks: checksObserved ? observedChecks : Object.freeze([]),
                description,
                mergeabilityObservedAt,
                ...(checksObserved && observedChecks.ciApprovalWaiting === true
                  ? { ciApprovalWaiting: true as const }
                  : {}),
              };
            },
            (value) => value.pullRequest.headRefOid,
            rejectedHead,
            managementCurrent,
            skipHeadPersistence,
            false,
            deferHeadEffect ?? deferSuccessEffect,
            deferHeadEffect ?? deferEffect,
          );
        }
        const currentPolicy = readRepositoryPolicy(repository);
        if (!sameObservationPolicy(policyState, currentPolicy)) continue;
        const { ciApprovalWaiting: _approvalWaiting, ...baseResult } = result;
        return {
          ...baseResult,
          ...(checksObserved && result.ciApprovalWaiting === true ? { ciApprovalWaiting: true as const } : {}),
          checks: checksObserved ? result.checks : Object.freeze([]),
          readRepository: currentPolicy,
          checksObserved,
        };
      } catch (error) {
        if (error instanceof CoherentPullRequestObservationError)
          attachCoherentDiagnostic(error, {
            pullRequestNumber,
            expectedHeadSha,
            ...(observedHead === undefined ? {} : { observedHeadSha: observedHead }),
          });
        if (!(error instanceof RepositoryPausedError) && managementCurrent && !managementCurrent())
          throw new RepositoryPausedError(readRepository.id);
        const currentPolicy = readRepositoryPolicy(repository);
        if (!sameObservationPolicy(policyState, currentPolicy)) continue;
        const fence = () => {
          if (managementCurrent)
            writeWhileManagementCurrent(readRepository.id, managementCurrent, () =>
              fenceUnresolvedQueuedCiRefresh(authority, error),
            );
          else fenceUnresolvedQueuedCiRefresh(authority, error);
        };
        if (deferEffect) deferEffect(fence);
        else fence();
        throw error;
      }
    }
    throw new Error(`Repository policy changed while observing pull request ${pullRequestNumber}`);
  };
  /**
   * The same before/after-coherent PR read without CI: for callers that decide
   * from the pull request alone, so empty checks cannot reach a CI consumer.
   */
  const observeCoherentPullRequestWithoutCi = async (
    readGateway: GhGateway,
    repository: ObservationRepository,
    pullRequestNumber: number,
    expectedHeadSha: string,
    managementCurrent: () => boolean,
    deferEffect?: (effect: () => void) => void,
  ): Promise<Pick<CoherentPullRequestObservation, "pullRequest">> => {
    const { pullRequest } = await observeCoherentPullRequest(
      "open_discovery",
      readGateway,
      repository,
      pullRequestNumber,
      expectedHeadSha,
      "skip",
      undefined,
      managementCurrent,
      deferEffect,
      deferEffect !== undefined,
      deferEffect,
    );
    return { pullRequest };
  };
  const startupGate = gateway.rateLimitGate ?? new RateLimitGate();
  const identityHost = host ?? "github.com";
  let viewer: { readonly id?: string; readonly login: string };
  try {
    viewer = { ...(await gateway.verifyUser(credential.login)) };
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
    if (!startupGate.isBlocked()) startupGate.recordBlocked(classified.kind, rateLimitDeadline(classified));
    const blockedUntil = startupGate.blockedUntil();
    options.repositories.appendAudit(null, "github.identity.cached_startup", identityHost, {
      login: cachedLogin,
      rateLimitKind: classified.kind,
      ...(blockedUntil === undefined ? {} : { blockedUntil }),
    });
    viewer = { login: cachedLogin };
  }
  const reviewRequestDecision = async (
    readGateway: GhGateway,
    repository: Pick<RepositoryConfig, "owner" | "name">,
    pullRequestNumber: number,
    requestedList: readonly OpenPullRequest[],
    headSha?: string,
    authenticatedLogin = viewer.login,
  ): Promise<ReviewRequestAuthorityDecision> => {
    if (!readGateway.getPullRequestReviews || !readGateway.getPullRequestReviewRequests)
      throw new Error("Authenticated GitHub review-request evidence is unavailable");
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    const requested = requestedList.find(
      (pullRequest) =>
        pullRequest.number === pullRequestNumber &&
        (headSha === undefined || pullRequest.headSha.toLowerCase() === headSha.toLowerCase()),
    );
    if (requested === undefined) return { kind: "not_requested", reason: "viewer_not_assigned" };
    const [requests, reviews] = await Promise.all([
      readGateway.getPullRequestReviewRequests(pr),
      readGateway.getPullRequestReviews(pr),
    ]);
    const decision = resolveReviewRequestAuthority({
      repositoryIdentity: `${repository.owner}/${repository.name}`,
      viewerLogin: authenticatedLogin,
      pullRequestNumber,
      headSha: headSha ?? requested.headSha,
      requestedPullRequests: requestedList,
      requests,
      reviews,
    });
    options.metrics?.reviewRequestAuthority(decision.reason);
    return decision;
  };
  type AutomaticEligibility = {
    readonly requested: boolean;
    readonly requestEpoch: string;
    readonly requestAuthority?: "assignment" | "auto_self";
    readonly autoSelfReviewUserId?: string;
    readonly autoSelfReviewHost?: string;
    readonly deferredCoverage?: Parameters<Repositories["recordCompletedReviewSnapshot"]>[0];
  };
  const notRequested: AutomaticEligibility = { requested: false, requestEpoch: "" };
  // A cached login is useful for assignment discovery, but never authorizes self
  // scheduling. Recover the stable identity once the shared rate gate opens.
  const ensureSelfIdentity = async (
    readGateway: GhGateway,
    deferEffect?: (effect: () => void) => void,
  ): Promise<void> => {
    if (viewer.id !== undefined || startupGate.isBlocked()) return;
    const authenticated = await readGateway.verifyUser(credential.login);
    if (authenticated.login.toLowerCase() !== viewer.login.toLowerCase())
      throw new Error("Authenticated GitHub identity changed after cached startup");
    viewer = authenticated;
    const record = () => options.repositories.recordGitHubIdentity(identityHost, authenticated.login);
    if (deferEffect) deferEffect(record);
    else record();
  };
  const relevantCandidate = (repository: RepositoryConfig, pr: OpenPullRequest): boolean => {
    const login = viewer.login.toLowerCase();
    if (pr.requestedReviewers?.some((reviewer) => reviewer.toLowerCase() === login)) return true;
    const durable = options.repositories.getRepository(repository.id);
    if (
      durable?.listed !== true ||
      durable.enabled !== true ||
      durable.githubHost !== identityHost ||
      pr.draft === true ||
      pr.authorLogin?.toLowerCase() !== login
    )
      return false;
    if (durable.autoSelfReview === true) return true;
    // OFF prevents admission, not discovery of already admitted exact-head work.
    // Request visibility is not its authority; retain the authenticated principal/epoch.
    const admitted = options.repositories.getActiveReviewJobForHead(repository.id, pr.number, pr.headSha);
    const userId = viewer.id;
    return (
      admitted?.requestAuthority === "auto_self" &&
      userId !== undefined &&
      /^[1-9][0-9]*$/.test(userId) &&
      admitted.requestEpoch ===
        makeAutoSelfReviewEpoch({
          host: identityHost,
          userId,
          repositoryId: repository.id,
          pullRequestNumber: pr.number,
          headSha: pr.headSha,
        })
    );
  };
  // Retain exact-head positive history independently of the newest review or
  // dashboard snapshot. Only authenticated principal/host evidence feeds the
  // existing admission and atomic publication coverage predicate.
  const headCommentCompletion = (
    repository: Pick<RepositoryConfig, "id">,
    pullRequestNumber: number,
    headSha: string,
    reviews: readonly PullRequestReview[],
    observedAt?: string,
  ): Parameters<Repositories["recordCompletedReviewSnapshot"]>[0] | undefined => {
    if (
      viewer.id === undefined ||
      !/^[1-9][0-9]*$/.test(viewer.id) ||
      options.repositories.getRepository(repository.id)?.githubHost !== identityHost
    )
      return undefined;
    const completion = newestReviewOccurrence(
      reviews.filter(
        (review) =>
          review.login?.toLowerCase() === viewer.login.toLowerCase() &&
          review.commitId.toLowerCase() === headSha.toLowerCase() &&
          isCommentReviewCompletion(review),
      ),
    );
    if (completion === undefined) return undefined;
    return {
      repositoryId: repository.id,
      pullRequestNumber,
      headSha,
      status: "RESOLVED",
      reviewState: "COMMENTED",
      verifiedCommentReview: true,
      publisherUserId: viewer.id,
      githubHost: identityHost,
      submittedAt: completion.submittedAt,
      ...(observedAt === undefined ? {} : { observedAt }),
    };
  };
  const retainHeadCommentCompletion = (
    repository: Pick<RepositoryConfig, "id">,
    pullRequestNumber: number,
    headSha: string,
    reviews: readonly PullRequestReview[],
  ): boolean => {
    const completion = headCommentCompletion(repository, pullRequestNumber, headSha, reviews);
    if (!completion) return false;
    options.repositories.recordCompletedReviewSnapshot(completion);
    return true;
  };
  const verifyHeadCommentCompletion = async (
    readGateway: GhGateway,
    repository: Pick<RepositoryConfig, "id" | "owner" | "name">,
    pullRequestNumber: number,
    headSha: string,
    managementCurrent?: () => boolean,
    deferCoverage?: (snapshot: Parameters<Repositories["recordCompletedReviewSnapshot"]>[0]) => void,
  ): Promise<boolean> => {
    if (managementCurrent && !managementCurrent()) return false;
    if (!readGateway.getPullRequestReviews)
      throw new Error("Authenticated GitHub exact-head completed-review evidence is unavailable");
    const reviews = await readGateway.getPullRequestReviews({
      owner: repository.owner,
      repo: repository.name,
      number: pullRequestNumber,
    });
    if (deferCoverage) {
      const completion = headCommentCompletion(repository, pullRequestNumber, headSha, reviews);
      if (completion && (!managementCurrent || managementCurrent())) deferCoverage(completion);
      return completion !== undefined;
    }
    return managementCurrent
      ? writeWhileManagementCurrent(repository.id, managementCurrent, () =>
          retainHeadCommentCompletion(repository, pullRequestNumber, headSha, reviews),
        ) === true
      : retainHeadCommentCompletion(repository, pullRequestNumber, headSha, reviews);
  };
  const automaticDecision = async (
    readGateway: GhGateway,
    repository: RepositoryConfig,
    pullRequestNumber: number,
    listed: readonly OpenPullRequest[],
    current: CoherentPullRequestObservation["pullRequest"],
    managementCurrent: () => boolean,
    deferCoverage = false,
    deferEffect?: (effect: () => void) => void,
  ): Promise<AutomaticEligibility> => {
    if (!managementCurrent()) return notRequested;
    const candidate = listed.find(
      (pr) =>
        pr.number === pullRequestNumber &&
        pr.headSha.toLowerCase() === current.headRefOid.toLowerCase() &&
        pr.baseSha.toLowerCase() === current.baseRefOid.toLowerCase(),
    );
    if (!candidate || current.state !== "OPEN" || current.isDraft) return notRequested;
    const login = viewer.login.toLowerCase();
    const self = current.authorLogin.toLowerCase() === login;
    const admitted = options.repositories.getActiveReviewJobForHead(
      repository.id,
      pullRequestNumber,
      current.headRefOid,
    );
    if (admitted?.requestAuthority === "auto_self") {
      await ensureSelfIdentity(readGateway, deferEffect);
      if (
        !self ||
        viewer.id === undefined ||
        !/^[1-9][0-9]*$/.test(viewer.id) ||
        admitted.requestEpoch !==
          makeAutoSelfReviewEpoch({
            host: identityHost,
            userId: viewer.id,
            repositoryId: repository.id,
            pullRequestNumber,
            headSha: current.headRefOid,
          })
      )
        return notRequested;
      return {
        requested: true,
        requestAuthority: "auto_self",
        requestEpoch: admitted.requestEpoch,
        autoSelfReviewUserId: viewer.id,
        autoSelfReviewHost: identityHost,
      };
    }
    if (
      current.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === login) &&
      candidate.requestedReviewers?.some((reviewer) => reviewer.toLowerCase() === login)
    ) {
      const assigned = await reviewRequestDecision(
        readGateway,
        repository,
        pullRequestNumber,
        listed,
        current.headRefOid,
      );
      return assigned.kind === "requested"
        ? { requested: true, requestEpoch: assigned.requestEpoch, requestAuthority: "assignment" }
        : notRequested;
    }
    if (!self || !relevantCandidate(repository, candidate) || candidate.authorLogin?.toLowerCase() !== login)
      return notRequested;
    await ensureSelfIdentity(readGateway, deferEffect);
    if (!managementCurrent()) return notRequested;
    if (viewer.id === undefined || !/^[1-9][0-9]*$/.test(viewer.id)) {
      options.metrics?.reviewRequestAuthority("auto_self_identity_unverified");
      return notRequested;
    }
    const principal = { host: identityHost, userId: viewer.id };
    let deferredCoverage: Parameters<Repositories["recordCompletedReviewSnapshot"]>[0] | undefined;
    if (
      options.repositories.hasAutoSelfReviewCoverage(repository.id, pullRequestNumber, current.headRefOid, principal) ||
      (await verifyHeadCommentCompletion(
        readGateway,
        repository,
        pullRequestNumber,
        current.headRefOid,
        managementCurrent,
        deferCoverage
          ? (snapshot) => {
              deferredCoverage = snapshot;
            }
          : undefined,
      ))
    ) {
      options.metrics?.reviewRequestAuthority("auto_self_completed");
      return deferredCoverage === undefined ? notRequested : { ...notRequested, deferredCoverage };
    }
    options.metrics?.reviewRequestAuthority("auto_self_eligible");
    return {
      requested: true,
      requestAuthority: "auto_self",
      requestEpoch: makeAutoSelfReviewEpoch({
        ...principal,
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: current.headRefOid,
      }),
      autoSelfReviewUserId: viewer.id,
      autoSelfReviewHost: identityHost,
    };
  };
  /** Exact-head admission bypasses discovery's short-lived list cache. */
  const freshReviewRequestAuthority = async (
    readGateway: GhGateway,
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha?: string,
    managementCurrent: () => boolean = captureManagement(repository.id),
    baseSha?: string,
    deferCoverage = false,
    deferEffect?: (effect: () => void) => void,
    deferFailureEffect?: (effect: () => void) => void,
    deferHeadEffect?: (effect: () => void) => void,
  ): Promise<AutomaticEligibility> => {
    if (!managementCurrent()) return notRequested;
    if (!readGateway.listOpenPullRequests)
      throw new Error("Authenticated GitHub automatic review discovery is unavailable");
    const listed = await readGateway.listOpenPullRequests({ owner: repository.owner, repo: repository.name });
    if (!managementCurrent()) return notRequested;
    const candidate = listed.find(
      (pr) =>
        pr.number === pullRequestNumber &&
        (headSha === undefined || pr.headSha.toLowerCase() === headSha.toLowerCase()) &&
        (baseSha === undefined || pr.baseSha.toLowerCase() === baseSha.toLowerCase()),
    );
    if (!candidate) return notRequested;
    const admitted = options.repositories.getActiveReviewJobForHead(
      repository.id,
      pullRequestNumber,
      candidate.headSha,
    );
    // Admission switches do not revoke an already admitted exact-head identity.
    if (admitted?.requestAuthority === "auto_self") {
      if (options.repositories.getRepository(repository.id)?.githubHost !== identityHost) return notRequested;
    } else if (!relevantCandidate(repository, candidate)) return notRequested;
    // Genuine assignment authority does not require an extra CI observation.
    // The admission refresh supplies coherent CI/description evidence separately.
    if (
      candidate.requestedReviewers?.some((login) => login.toLowerCase() === viewer.login.toLowerCase()) &&
      admitted?.requestAuthority !== "auto_self"
    ) {
      const decision = await reviewRequestDecision(
        readGateway,
        repository,
        pullRequestNumber,
        listed,
        candidate.headSha,
      );
      if (!managementCurrent() || decision.kind !== "requested") return notRequested;
      const current = await dashboardHeadRead(
        "review_request",
        repository.id,
        pullRequestNumber,
        () => readGateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber }),
        (result) =>
          result.headRefOid.toLowerCase() !== candidate.headSha.toLowerCase()
            ? result.headRefOid
            : { provisional: result.headRefOid },
        undefined,
        managementCurrent,
        true,
        false,
        deferHeadEffect ?? deferEffect,
        deferHeadEffect ?? deferFailureEffect,
      );
      if (
        !managementCurrent() ||
        current.state !== "OPEN" ||
        current.isDraft ||
        current.headRefOid.toLowerCase() !== candidate.headSha.toLowerCase() ||
        current.baseRefOid.toLowerCase() !== candidate.baseSha.toLowerCase() ||
        (baseSha !== undefined && current.baseRefOid.toLowerCase() !== baseSha.toLowerCase()) ||
        !current.requestedReviewers.some((login) => login.toLowerCase() === viewer.login.toLowerCase())
      )
        return notRequested;
      return { requested: true, requestEpoch: decision.requestEpoch, requestAuthority: "assignment" };
    }
    const coherent = await observeCoherentPullRequest(
      "review_request",
      readGateway,
      repository,
      pullRequestNumber,
      candidate.headSha,
      "fresh",
      undefined,
      managementCurrent,
      deferFailureEffect ?? deferEffect,
      deferEffect !== undefined,
      deferEffect,
      deferHeadEffect,
    );
    if (baseSha !== undefined && coherent.pullRequest.baseRefOid.toLowerCase() !== baseSha.toLowerCase())
      return notRequested;
    return automaticDecision(
      readGateway,
      repository,
      pullRequestNumber,
      listed,
      coherent.pullRequest,
      managementCurrent,
      deferCoverage,
      deferEffect,
    );
  };
  const reviewRequestAuthority = (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha?: string,
    baseSha?: string,
    options?: {
      readonly deferCoverage?: boolean;
      readonly deferEffect?: (effect: () => void) => void;
      readonly deferFailureEffect?: (effect: () => void) => void;
      readonly deferHeadEffect?: (effect: () => void) => void;
    },
  ) =>
    freshReviewRequestAuthority(
      gateway,
      repository,
      pullRequestNumber,
      headSha,
      undefined,
      baseSha,
      options?.deferCoverage,
      options?.deferEffect,
      options?.deferFailureEffect,
      options?.deferHeadEffect,
    );
  const observationAuthority = async (
    readGateway: GhGateway,
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha: string,
    current: CoherentPullRequestObservation["pullRequest"],
    skipListWhenIneligible = false,
    managementCurrent: () => boolean = captureManagement(repository.id),
  ): Promise<Partial<CiObservation>> => {
    const admitted = options.repositories.getActiveReviewJobForHead(repository.id, pullRequestNumber, headSha);
    if (admitted?.requestAuthority === "manual")
      return {
        requestAuthority: "manual",
        ...(admitted.requestEpoch === undefined
          ? {}
          : { requestEpoch: admitted.requestEpoch, reviewRequestAt: admitted.requestEpoch }),
      };
    if (admitted?.requestAuthority === "auto_self") {
      await ensureSelfIdentity(readGateway);
      if (
        viewer.id === undefined ||
        !/^[1-9][0-9]*$/.test(viewer.id) ||
        current.authorLogin.toLowerCase() !== viewer.login.toLowerCase() ||
        admitted.requestEpoch !==
          makeAutoSelfReviewEpoch({
            host: identityHost,
            userId: viewer.id,
            repositoryId: repository.id,
            pullRequestNumber,
            headSha,
          })
      )
        return {};
      return {
        requestAuthority: "auto_self",
        requestEpoch: admitted.requestEpoch,
        autoSelfReviewUserId: viewer.id,
        autoSelfReviewHost: identityHost,
      };
    }
    if (admitted?.requestAuthority === "assignment")
      return {
        requestAuthority: "assignment",
        ...(admitted.requestEpoch === undefined ? {} : { requestEpoch: admitted.requestEpoch }),
      };
    const projection = options.repositories
      .listOpenReviewRequests(repository.id)
      .find(
        (request) =>
          request.pullRequestNumber === pullRequestNumber && request.headSha.toLowerCase() === headSha.toLowerCase(),
      );
    if (projection?.requestAuthority === "assignment")
      return {
        requestAuthority: "assignment",
        ...(projection.requestEpoch === undefined ? {} : { requestEpoch: projection.requestEpoch }),
      };
    if (!readGateway.listOpenPullRequests) return {};
    if (skipListWhenIneligible) {
      const login = viewer.login.toLowerCase();
      // The closing view rules out both fallbacks regardless of what the list says.
      if (
        current.authorLogin.toLowerCase() !== login &&
        !current.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === login)
      ) {
        readGateway.rateLimitGate?.assertOpen();
        return {};
      }
    }
    const listed = await readGateway.listOpenPullRequests({ owner: repository.owner, repo: repository.name });
    const decision = await automaticDecision(
      readGateway,
      repository,
      pullRequestNumber,
      listed,
      current,
      managementCurrent,
    );
    if (!decision.requested) return {};
    const { requested: _, ...authority } = decision;
    return authority;
  };
  /**
   * What completed-review discovery records for a pull request GitHub reports
   * closed or merged: merged after this account's requested changes without a
   * further commit (MERGED, the "merged without fix" card), merged otherwise,
   * or closed. The worker records the same when it ends a review for that
   * reason, so a repository discovery does not search gets it too.
   */
  const endedPullRequestObservation = async (
    readGateway: GhGateway,
    repository: Pick<RepositoryConfig, "id" | "owner" | "name">,
    pullRequestNumber: number,
    current: { readonly state: string; readonly headRefOid: string },
  ): Promise<CompletedReviewObservation> => {
    const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
    const headSha = current.headRefOid;
    const viewerLogin = viewer.login.toLowerCase();
    if (current.state.toUpperCase() === "MERGED") {
      // As the publication preflight reads GitHub's block: a COMMENT never
      // clears the account's requested changes, so only verdict reviews count.
      const reviews = await readGateway.getPullRequestReviews!(pr);
      const latestReview = newestReviewOccurrence(
        reviews.filter(
          (review) =>
            review.login?.toLowerCase() === viewerLogin &&
            ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state.toUpperCase()),
        ),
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
      const commitShas = await readGateway.getPullRequestCommitShas!(pr);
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
    return {
      repositoryId: repository.id,
      pullRequestNumber,
      headSha,
      status: "STALE" as const,
      staleReason: "closed",
    };
  };
  /**
   * Records, as discovery would, that a review ended because GitHub reports
   * its pull request closed or merged. Best effort: discovery, where it
   * searches, observes the same later.
   */
  const recordEndedPullRequest = async (
    readGateway: GhGateway,
    repository: Pick<RepositoryConfig, "id" | "owner" | "name">,
    pullRequestNumber: number,
    current: { readonly state: string; readonly headRefOid: string },
    observedAt?: string,
  ): Promise<void> => {
    if (current.state.toUpperCase() !== "CLOSED" && current.state.toUpperCase() !== "MERGED") return;
    try {
      const observation = await endedPullRequestObservation(readGateway, repository, pullRequestNumber, current);
      options.repositories.recordCompletedReviewSnapshot(
        observedAt === undefined ? observation : { ...observation, observedAt },
      );
    } catch (error) {
      new StructuredLogger().error("unable to record an ended pull request", { error, pullRequestNumber });
    }
  };
  /**
   * `terminal_candidates` observes only the pull requests of the repository's
   * ended jobs (`listTerminalReviewCandidates`): a repository with automatic
   * reviews off or removed from the list is searched for nothing else.
   */
  const discoverCompletedReviews = async (
    repository: RepositoryConfig,
    scope: "all" | "terminal_candidates" = "all",
    beginRead?: (pullRequestNumber: number) => void,
    retainEvidence?: (
      number: number,
      submittedAt: string | undefined,
      coverage: CompletedReviewObservation | undefined,
    ) => void,
  ): Promise<readonly CompletedReviewObservation[]> => {
    const management = options.repositories.getRepository(repository.id);
    const managementCurrent = () => {
      const current = options.repositories.getRepository(repository.id);
      return (
        current !== undefined &&
        current.managed !== false &&
        current.managementRevision === management?.managementRevision
      );
    };
    if (!managementCurrent()) return [];
    if (
      repository.provider !== "github" ||
      !gateway.getPullRequestReviews ||
      !gateway.getPullRequestReviewRequests ||
      !gateway.getPullRequestCommitShas
    ) {
      throw new Error("Authenticated GitHub completed-review evidence is unavailable");
    }
    await ensureSelfIdentity(gateway);
    if (!managementCurrent()) return [];
    const storedSnapshots = options.repositories.listOpenCompletedReviewSnapshots();
    const terminalCandidates = options.repositories.listTerminalReviewCandidates(repository.id);
    const candidates = new Map<number, string>();
    // A pull request with an Inactive card is read first: its closure or merge hides the card.
    for (const candidate of terminalCandidates.filter((terminal) => terminal.inactiveCard).slice(0, 100))
      candidates.set(candidate.pullRequestNumber, candidate.headSha);
    const repositorySnapshots = storedSnapshots.filter((snapshot) => snapshot.repositoryId === repository.id);
    const repo = { owner: repository.owner, repo: repository.name };
    // Reuse candidate metadata only in this sweep. The exact PR read below still establishes closure and head.
    const openPullRequests = scope === "all" ? await gateway.listOpenPullRequests?.(repo) : undefined;
    // Then every candidate that is no longer open, newest first: one listing of the
    // open pull requests shows which merged or closed, so a fresh merge leaves the
    // dashboard on the next pass however long the backlog behind it is.
    if (!managementCurrent()) return [];
    if (gateway.listOpenPullRequestNumbers) {
      const open = new Set(
        openPullRequests?.map((pullRequest) => pullRequest.number) ?? (await gateway.listOpenPullRequestNumbers(repo)),
      );
      const ended = [
        ...terminalCandidates.map((candidate) => ({
          pullRequestNumber: candidate.pullRequestNumber,
          headSha: candidate.headSha,
          at: candidate.finishedAt,
        })),
        ...(scope === "all"
          ? repositorySnapshots.map((snapshot) => ({
              pullRequestNumber: snapshot.pullRequestNumber,
              headSha: snapshot.headSha,
              at: snapshot.observedAt ?? "",
            }))
          : []),
      ]
        .filter((candidate) => !open.has(candidate.pullRequestNumber))
        .sort((left, right) => right.at.localeCompare(left.at));
      for (const candidate of ended) {
        if (candidates.size >= 100) break;
        if (!candidates.has(candidate.pullRequestNumber))
          candidates.set(candidate.pullRequestNumber, candidate.headSha);
      }
    }
    const candidateClasses: Array<Array<readonly [number, string]>> = [];
    if (openPullRequests !== undefined) {
      candidateClasses.push(
        openPullRequests
          .filter((pr) => relevantCandidate(repository, pr))
          .map((pullRequest) => [pullRequest.number, pullRequest.headSha] as const),
      );
    }
    candidateClasses.push(
      terminalCandidates
        .filter((candidate) => !candidate.inactiveCard)
        .map((candidate) => [candidate.pullRequestNumber, candidate.headSha] as const),
    );
    // Least recently recorded first (they are listed newest first): each
    // observation records a newer snapshot, so every pass moves on to the
    // ones it did not reach.
    if (scope === "all")
      candidateClasses.push(
        [...repositorySnapshots].reverse().map((snapshot) => [snapshot.pullRequestNumber, snapshot.headSha] as const),
      );
    if (!managementCurrent()) return [];
    if (scope === "all" && gateway.listReviewedByMePullRequests) {
      candidateClasses.push(
        (await gateway.listReviewedByMePullRequests(repo)).map(
          (pullRequest) => [pullRequest.number, pullRequest.headSha] as const,
        ),
      );
    }
    // Listing order is stable, not a discovery cursor. Revisit least recently
    // observed heads first in every class so followed PRs cannot starve behind
    // repeatedly listed requests or remote completions.
    const observedAt = new Map(
      repositorySnapshots.map((snapshot) => [snapshot.pullRequestNumber, snapshot.observedAt ?? ""]),
    );
    for (const candidateClass of candidateClasses)
      candidateClass.sort((left, right) =>
        (observedAt.get(left[0]) ?? "").localeCompare(observedAt.get(right[0]) ?? ""),
      );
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
    const stateReadStarts = new Map<number, string>();
    const observeCandidate = async ([pullRequestNumber, candidateHeadSha]: readonly [number, string]): Promise<
      CompletedReviewObservation | undefined
    > => {
      try {
        if (!managementCurrent()) return undefined;
        const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
        beginRead?.(pullRequestNumber);
        const current = await dashboardHeadRead(
          "completed_discovery",
          repository.id,
          pullRequestNumber,
          () => {
            stateReadStarts.set(pullRequestNumber, new Date().toISOString());
            return gateway.getPullRequest(pr);
          },
          (result) => result.headRefOid,
          undefined,
          managementCurrent,
        );
        if (!managementCurrent()) return undefined;
        writeWhileManagementCurrent(repository.id, managementCurrent, () =>
          options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, current.authorLogin),
        );
        const headSha = current.headRefOid;
        if (current.state.toUpperCase() !== "OPEN")
          return await endedPullRequestObservation(gateway, repository, pullRequestNumber, current);
        const [reviews, requests] = await Promise.all([
          gateway.getPullRequestReviews!(pr),
          gateway.getPullRequestReviewRequests!(pr),
        ]);
        if (!managementCurrent()) return undefined;
        const selfReview = current.authorLogin.toLowerCase() === viewerLogin;
        const commentReviewAllowed =
          selfReview || !current.requestedReviewers.some((login) => login.toLowerCase() === viewerLogin);
        // A later review on H2 must not erase verified COMMENT coverage when
        // the current head returns to H1, even without any prior local history.
        const coverage = commentReviewAllowed
          ? headCommentCompletion(
              repository,
              pullRequestNumber,
              headSha,
              reviews,
              stateReadStarts.get(pullRequestNumber),
            )
          : undefined;
        const latestRequest = requests
          .filter((request) => request.login.toLowerCase() === viewerLogin)
          .sort((left, right) => Date.parse(right.requestedAt) - Date.parse(left.requestedAt))[0];
        const viewerReviews = reviews.filter((review) => review.login?.toLowerCase() === viewerLogin);
        const latestReview = newestReviewOccurrence(
          viewerReviews.filter(
            (review) =>
              ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state) ||
              (commentReviewAllowed && isCommentReviewCompletion(review)),
          ),
        );
        // A dismissal or ordinary comment can date a read without qualifying
        // as an effective verdict. Its delayed webhook is not newer evidence.
        const lastSeenSubmission = newestReviewOccurrence(viewerReviews)?.submittedAt;
        if (coverage) {
          writeWhileManagementCurrent(repository.id, managementCurrent, () => {
            if (retainEvidence) retainEvidence(pullRequestNumber, lastSeenSubmission, coverage);
            else options.repositories.recordCompletedReviewSnapshot(coverage);
          });
        } else retainEvidence?.(pullRequestNumber, lastSeenSubmission, undefined);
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
            ...(reviewState === "COMMENTED" && viewer.id !== undefined
              ? { verifiedCommentReview: true, publisherUserId: viewer.id, githubHost: identityHost }
              : {}),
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
          ...(reviewState === "COMMENTED" && viewer.id !== undefined
            ? { verifiedCommentReview: true, publisherUserId: viewer.id, githubHost: identityHost }
            : {}),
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
    // An observation belongs to the moment its pull request state GET began,
    // not to the later batch write. A termination that happened while review
    // reads were in flight cannot be settled by an observation that predates it.
    return observations.map((observation) => {
      const startedAt = stateReadStarts.get(observation.pullRequestNumber);
      return startedAt === undefined ? observation : { ...observation, observedAt: startedAt };
    });
  };
  // `lifetimeMs` is the display lifetime the read was given (`CiReadOptions.waitingMergeabilityLifetimeMs`).
  // Every clear of that read is stamped with it too, so the polling order treats all reads alike.
  // `mergeableObservedAt` is set only where the read itself reported the head MERGEABLE.
  // A clear is for a read that says the conflict no longer holds for the captured request:
  // MERGEABLE, another head, a pull request no longer open or now a draft, another base while
  // a review is queued for the old one. A read that says nothing about it uses `releaseWaitingDisplay`.
  const clearWaitingDisplay = (
    authority: WaitingMergeabilityAuthority | undefined,
    lifetimeMs: number | undefined,
    mergeableObservedAt?: string,
  ): void => {
    if (!authority) return;
    try {
      options.repositories.clearWaitingMergeabilityIfCurrent(authority, lifetimeMs, mergeableObservedAt);
    } catch (error) {
      new StructuredLogger().error("unable to clear waiting mergeability display", { error });
    }
  };
  /** What a read saw of the base, for `releaseWaitingDisplay`: nothing when it saw none. */
  const seenBase = (baseSha: string | undefined): { readonly baseSha?: string } =>
    baseSha === undefined ? {} : { baseSha };
  // For a read that did not report the head free of conflicts (it failed, GitHub answered
  // UNKNOWN, it is not fresh, or the description changed while it was made): a conflict an
  // earlier read found against the base this read saw stays on the card until its own stamp
  // ends. `read.baseSha` is the base the read saw, when it saw one.
  const releaseWaitingDisplay = (
    authority: WaitingMergeabilityAuthority | undefined,
    lifetimeMs: number | undefined,
    read: { readonly baseSha?: string } = {},
  ) => {
    if (!authority) return;
    try {
      options.repositories.clearWaitingMergeabilityUnlessConflictCurrent(authority, lifetimeMs, read);
    } catch (error) {
      new StructuredLogger().error("unable to clear waiting mergeability display", { error });
    }
  };
  // A change of the description during the read says nothing about the conflict, only about
  // the base both reads reported. Every other change does as a read that saw it would: another
  // head or base, a closed or draft pull request.
  const settleChangedDuringRead = (
    authority: WaitingMergeabilityAuthority | undefined,
    lifetimeMs: number | undefined,
    error: CoherentPullRequestObservationError,
  ): void =>
    error.kind === "description_drift"
      ? releaseWaitingDisplay(authority, lifetimeMs, seenBase(error.baseSha))
      : clearWaitingDisplay(authority, lifetimeMs);
  const waitingDisplayObservation = (
    authority: WaitingMergeabilityAuthority | undefined,
    coherent: Pick<CoherentPullRequestObservation, "pullRequest"> & { readonly mergeabilityObservedAt?: string },
    lifetimeMs: number | undefined,
    /** The same read asked GitHub for the head's checks, and it reported none at all. */
    noChecks = false,
  ): Pick<CiObservation, "waitingMergeability" | "waitingMergeabilityObserved"> => {
    if (!authority) return {};
    const pr = coherent.pullRequest;
    const observedAt = coherent.mergeabilityObservedAt;
    const age = observedAt === undefined ? Number.NaN : Date.now() - Date.parse(observedAt);
    if (
      pr.state !== "OPEN" ||
      pr.headRefOid.toLowerCase() !== authority.headSha.toLowerCase() ||
      (authority.baseSha !== null && pr.baseRefOid.toLowerCase() !== authority.baseSha.toLowerCase()) ||
      (pr.isDraft && authority.requestAuthority !== "manual")
    ) {
      clearWaitingDisplay(authority, lifetimeMs);
      return {};
    }
    const validBase = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(pr.baseRefOid);
    const seen = seenBase(pr.baseRefOid);
    if (
      observedAt === undefined ||
      !Number.isFinite(age) ||
      age < 0 ||
      age >= WAITING_MERGEABILITY_MAX_AGE_MS ||
      !validBase
    ) {
      releaseWaitingDisplay(authority, lifetimeMs, seen);
      return {};
    }
    if (pr.mergeable === "MERGEABLE") {
      clearWaitingDisplay(authority, lifetimeMs, observedAt);
      return { waitingMergeabilityObserved: true };
    }
    if (pr.mergeable !== "CONFLICTING") {
      // UNKNOWN: GitHub is still computing, which says nothing about the conflict.
      releaseWaitingDisplay(authority, lifetimeMs, seen);
      return { waitingMergeabilityObserved: true };
    }
    return {
      waitingMergeability: {
        authority,
        observation: {
          headSha: pr.headRefOid,
          baseSha: pr.baseRefOid,
          mergeability: pr.mergeable,
          observedAt,
          ...(noChecks ? { noChecks: true } : {}),
        },
        ...(lifetimeMs === undefined ? {} : { lifetimeMs }),
      },
    };
  };
  const captureManagement = (repositoryId: string): (() => boolean) => {
    const captured = options.repositories.getRepository(repositoryId);
    return () => {
      const current = options.repositories.getRepository(repositoryId);
      return (
        captured !== undefined &&
        captured.managed !== false &&
        current !== undefined &&
        current.managed !== false &&
        current.managementRevision === captured.managementRevision
      );
    };
  };
  const writeWhileManagementCurrent = <T>(
    repositoryId: string,
    current: () => boolean,
    write: () => T,
  ): T | undefined => {
    const revision = options.repositories.getRepository(repositoryId)?.managementRevision;
    if (revision === undefined) return undefined;
    return options.repositories.withManagedRepositoryRevision(repositoryId, revision, () =>
      current() ? write() : undefined,
    );
  };
  const refreshWaitingMergeability = async (
    repository: RepositoryConfig,
    authority: WaitingMergeabilityAuthority,
    lifetimeMs?: number,
  ): Promise<void> => {
    const managementCurrent = captureManagement(repository.id);
    if (!managementCurrent()) return;
    try {
      const currentRepository = options.repositories.getRepository(repository.id);
      if (
        repository.provider !== "github" ||
        !currentRepository ||
        (currentRepository.githubHost ?? null) !== authority.githubHost ||
        currentRepository.githubHost !== identityHost
      ) {
        clearWaitingDisplay(authority, lifetimeMs);
        return;
      }
      // Display-only authenticated PR reads neither observe CI nor admit work.
      const pr = await dashboardHeadRead(
        "waiting_mergeability",
        repository.id,
        authority.pullRequestNumber,
        () =>
          gateway.getPullRequest({
            owner: repository.owner,
            repo: repository.name,
            number: authority.pullRequestNumber,
          }),
        (current) => current.headRefOid,
        undefined,
        managementCurrent,
        false,
        true,
      );
      if (!managementCurrent()) return;
      const mergeabilityObservedAt = new Date().toISOString();
      writeWhileManagementCurrent(repository.id, managementCurrent, () => {
        const display = waitingDisplayObservation(authority, { pullRequest: pr, mergeabilityObservedAt }, lifetimeMs);
        persistWaitingMergeability(options.repositories, display);
      });
    } catch (error) {
      if (error instanceof DashboardHeadReadNotAdmitted) return;
      writeWhileManagementCurrent(repository.id, managementCurrent, () => releaseWaitingDisplay(authority, lifetimeMs));
      throw error;
    }
  };
  const refreshCiBatch = async (
    repository: RepositoryConfig,
    pending: readonly { readonly pullRequestNumber: number; readonly headSha: string }[],
    read: CiReadOptions = {},
  ): Promise<ReadonlyMap<string, CiObservation | undefined>> => {
    if (repository.provider !== "github") throw new TypeError(`Unsupported production provider ${repository.provider}`);
    const managementCurrent = captureManagement(repository.id);
    if (!managementCurrent()) return new Map();
    const lifetimeMs = read.waitingMergeabilityLifetimeMs;
    // Capture every PR before reading the batch; buffered results retain this
    // cursor even while later entries await their final coherent view.
    const initialPolicy = readRepositoryPolicy(repository);
    const captured = pending.map((entry) => ({
      ...entry,
      policyState: initialPolicy,
      ciSnapshotCursor: options.repositories.captureCiObservationCursor(repository.id, entry.pullRequestNumber),
      displayAuthority: captureWaitingMergeability(
        options.repositories,
        repository.id,
        entry.pullRequestNumber,
        entry.headSha,
      ),
    }));
    const authorities = pending.map((entry) =>
      captureQueuedCiRefreshAuthority(repository, entry.pullRequestNumber, entry.headSha),
    );
    const output = new Map<string, CiObservation | undefined>();
    // The base each entry's read saw, for the entries a failed batch discards.
    const seenBases = new Map<(typeof captured)[number], string>();
    try {
      for (const entry of captured) {
        if (!managementCurrent()) return new Map();
        const key = `${entry.pullRequestNumber}:${entry.headSha.toLowerCase()}`;
        let coherent: PolicyCoherentPullRequestObservation;
        const displayCiObservedAt = new Date().toISOString();
        try {
          coherent = await observeCoherentPullRequest(
            "ci_refresh_batch",
            gateway,
            repository,
            entry.pullRequestNumber,
            entry.headSha,
            read.reuseNegativeCheckDiagnostics === true ? "reuse_negative" : "fresh",
            (baseSha) => seenBases.set(entry, baseSha),
            managementCurrent,
          );
        } catch (error) {
          if (!managementCurrent()) return new Map();
          // A force-push or another concurrent PR mutation invalidates only
          // this exact-head candidate. It must not prevent later candidates
          // in the same repository batch from being refreshed and admitted.
          if (error instanceof CoherentPullRequestObservationError) {
            const displayAuthority = sameObservationPolicy(entry.policyState, readRepositoryPolicy(repository))
              ? entry.displayAuthority
              : captureWaitingMergeability(options.repositories, repository.id, entry.pullRequestNumber, entry.headSha);
            writeWhileManagementCurrent(repository.id, managementCurrent, () =>
              settleChangedDuringRead(displayAuthority, lifetimeMs, error),
            );
            // A pending head already superseded by a newer listing is an isolated stale
            // candidate, not a failed read; only a drift observed across a coherent read
            // carries a diagnosis.
            const superseded =
              error.kind === "expected_head_mismatch" &&
              options.repositories
                .listOpenReviewRequests(repository.id)
                .some(
                  (request) =>
                    request.pullRequestNumber === entry.pullRequestNumber &&
                    request.headSha.toLowerCase() !== entry.headSha.toLowerCase(),
                );
            if (!superseded) read.reportCoherentDiagnostic?.(repository.id, error);
            output.set(key, undefined);
            continue;
          }
          throw error;
        }
        if (!managementCurrent()) return new Map();
        const observed = coherent.pullRequest;
        const readRepository: RepositoryConfig = { ...repository, ...coherent.readRepository };
        const checksObserved = coherent.checksObserved;
        const policyChanged = !sameObservationPolicy(entry.policyState, coherent.readRepository);
        const displayAuthority = policyChanged
          ? captureWaitingMergeability(options.repositories, repository.id, entry.pullRequestNumber, entry.headSha)
          : entry.displayAuthority;
        const ciSnapshotCursor = policyChanged
          ? options.repositories.captureCiObservationCursor(repository.id, entry.pullRequestNumber)
          : entry.ciSnapshotCursor;
        seenBases.set(entry, observed.baseRefOid);
        // Counted before any check is left out of the CI state.
        const display =
          writeWhileManagementCurrent(repository.id, managementCurrent, () =>
            waitingDisplayObservation(
              displayAuthority,
              coherent,
              lifetimeMs,
              checksObserved && coherent.checks.length === 0,
            ),
          ) ?? {};
        if (observed.state === "CLOSED" || observed.state === "MERGED") {
          output.set(key, {
            repositoryId: repository.id,
            pullRequestNumber: entry.pullRequestNumber,
            headSha: entry.headSha,
            status: "CANCELLED",
            ciSnapshotCursor,
            endedPullRequest: {
              ...(await endedPullRequestObservation(gateway, repository, entry.pullRequestNumber, observed)),
              observedAt: displayCiObservedAt,
            },
          });
          continue;
        }
        if (observed.state !== "OPEN" || observed.isDraft) {
          output.set(key, undefined);
          continue;
        }
        const checks = coherent.checks;
        const ci = checksObserved ? evaluateCi(readRepository, entry.headSha, observed.baseRefOid, checks) : undefined;
        const authority = await observationAuthority(
          gateway,
          readRepository,
          entry.pullRequestNumber,
          entry.headSha,
          observed,
          true,
          managementCurrent,
        );
        output.set(key, {
          ...authority,
          ...display,
          repositoryId: repository.id,
          pullRequestNumber: entry.pullRequestNumber,
          headSha: entry.headSha,
          status: ci?.status ?? "PENDING",
          displayCiObservedAt,
          // Two four-poll cycles cover five backoff cadences plus the next read and jitter.
          ...(lifetimeMs === undefined ? {} : { displayCiLifetimeMs: lifetimeMs * 2 }),
          ciSnapshotCursor,
          ...(!checksObserved ? { ciObservationKind: "pr-only" as const } : {}),
          ...(checksObserved && coherent.ciApprovalWaiting === true ? { ciApprovalWaiting: true as const } : {}),
          running: ci?.running ?? false,
          ciFingerprint: ci?.ciFingerprint ?? optionalCiFingerprint(entry.headSha, observed.baseRefOid),
          ...(ci === undefined ? {} : ciProofMetadata(ci)),
          baseSha: observed.baseRefOid,
          reviewConfigId: storedReviewConfigId(readRepository),
          policyDigest: readRepository.policyDigest ?? policyDigest,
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
          ...(checksObserved
            ? {
                failedChecks: checks
                  .filter(
                    (check) =>
                      !isNeedsHuman(check) &&
                      !isReviewGeneratedCheck(check) &&
                      (check.bucket === "fail" || check.bucket === "FAIL"),
                  )
                  .map((check) => ({
                    name: check.name,
                    state: check.state,
                    bucket: check.bucket,
                    ...(check.link === null ? {} : { link: check.link }),
                  })),
              }
            : {}),
        });
      }
      options.metrics?.api("refresh_ci_batch", "success");
      return output;
    } catch (error) {
      options.metrics?.api("refresh_ci_batch", classifyGhError(error) ? "rate_limited" : "failure");
      if (!managementCurrent()) throw error;
      // None of the buffered observations reach storage when the batch throws,
      // including a FAILED result observed before a later rate-limited entry.
      const currentPolicy = readRepositoryPolicy(repository);
      writeWhileManagementCurrent(repository.id, managementCurrent, () => {
        for (const authority of authorities) fenceUnresolvedQueuedCiRefresh(authority, error);
        for (const entry of captured) {
          const displayAuthority = sameObservationPolicy(entry.policyState, currentPolicy)
            ? entry.displayAuthority
            : captureWaitingMergeability(options.repositories, repository.id, entry.pullRequestNumber, entry.headSha);
          releaseWaitingDisplay(displayAuthority, lifetimeMs, seenBase(seenBases.get(entry)));
        }
      });
      throw error;
    }
  };
  const refreshCi = async (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha: string,
    allowDraft = false,
    {
      readGateway = gateway,
      reportCoherentDiagnostic,
      reuseNegativeCheckDiagnostics = false,
      waitingMergeabilityLifetimeMs: lifetimeMs,
      readOnly = false,
      deferEffect,
      deferFailureEffect,
      deferHeadEffect,
      managementCurrent = captureManagement(repository.id),
    }: CiReadOptions & { readGateway?: GhGateway; managementCurrent?: () => boolean } = {},
  ): Promise<CiObservation | undefined> => {
    if (!managementCurrent()) return undefined;
    const initialPolicy = readRepositoryPolicy(repository);
    let ciSnapshotCursor = options.repositories.captureCiObservationCursor(repository.id, pullRequestNumber);
    let displayAuthority = captureWaitingMergeability(options.repositories, repository.id, pullRequestNumber, headSha);
    let authority = captureQueuedCiRefreshAuthority(repository, pullRequestNumber, headSha);
    // The base the latest read of the pull request saw, for a read that fails after it.
    let readBase: string | undefined;
    let bracketAuthority: ReturnType<typeof captureQueuedCiRefreshAuthority>;
    let useBracket = false;
    let observedHead: string | undefined;
    try {
      if (repository.provider !== "github")
        throw new TypeError(`Unsupported production provider ${repository.provider}`);
      const ref = { owner: repository.owner, repo: repository.name, number: pullRequestNumber };
      const recordAuthor = (initial: PullRequestData) => {
        if (!readOnly)
          writeWhileManagementCurrent(repository.id, managementCurrent, () =>
            options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, initial.authorLogin),
          );
      };
      useBracket =
        role === "control" &&
        options.seams?.gateway === undefined &&
        readGateway.getPullRequestCiRefreshObservation !== undefined;
      // Revoke a conflicting carried head before starting CI. The closing observation
      // gets a separate generation, even when it reuses this authenticated opening view.
      let prObservedAt: string | undefined;
      const pr = await dashboardHeadRead(
        "ci_refresh",
        repository.id,
        pullRequestNumber,
        () => {
          prObservedAt = new Date().toISOString();
          return readGateway.getPullRequest(ref);
        },
        (initial) =>
          deferHeadEffect && initial.headRefOid.toLowerCase() !== headSha.toLowerCase()
            ? initial.headRefOid
            : { provisional: initial.headRefOid },
        undefined,
        managementCurrent,
        readOnly || deferEffect !== undefined,
        false,
        deferHeadEffect ?? deferEffect,
        deferHeadEffect ?? deferFailureEffect,
      );
      if (!managementCurrent()) return undefined;
      readBase = pr.baseRefOid;
      recordAuthor(pr);
      if (pr.headRefOid.toLowerCase() !== headSha.toLowerCase()) {
        if (!readOnly)
          writeWhileManagementCurrent(repository.id, managementCurrent, () =>
            clearWaitingDisplay(displayAuthority, lifetimeMs),
          );
        const superseded = options.repositories
          .listOpenReviewRequests(repository.id)
          .some(
            (request) =>
              request.pullRequestNumber === pullRequestNumber &&
              request.headSha.toLowerCase() !== headSha.toLowerCase(),
          );
        if (!superseded && managementCurrent()) {
          const mismatch = new CoherentPullRequestObservationError("expected_head_mismatch");
          attachCoherentDiagnostic(mismatch, {
            pullRequestNumber,
            expectedHeadSha: headSha,
            observedHeadSha: pr.headRefOid,
          });
          reportCoherentDiagnostic?.(repository.id, mismatch);
        }
        return undefined;
      }
      if (pr.state === "CLOSED" || pr.state === "MERGED") {
        if (!readOnly)
          writeWhileManagementCurrent(repository.id, managementCurrent, () =>
            clearWaitingDisplay(displayAuthority, lifetimeMs),
          );
        return {
          repositoryId: repository.id,
          pullRequestNumber,
          headSha,
          status: "CANCELLED",
          ciSnapshotCursor,
          endedPullRequest: {
            ...(await endedPullRequestObservation(readGateway, repository, pullRequestNumber, pr)),
            ...(prObservedAt === undefined ? {} : { observedAt: prObservedAt }),
          },
        };
      }
      if (pr.state !== "OPEN" || (pr.isDraft && !allowDraft)) {
        if (!readOnly)
          writeWhileManagementCurrent(repository.id, managementCurrent, () =>
            clearWaitingDisplay(displayAuthority, lifetimeMs),
          );
        return undefined;
      }
      const displayCiObservedAt = new Date().toISOString();
      let coherent: PolicyCoherentPullRequestObservation | undefined;
      const observeWithPolicy = () =>
        observeCoherentPullRequest(
          "ci_refresh",
          readGateway,
          repository,
          pullRequestNumber,
          headSha,
          reuseNegativeCheckDiagnostics ? "reuse_negative" : "fresh",
          (baseSha) => {
            readBase = baseSha;
          },
          managementCurrent,
          deferFailureEffect ?? deferEffect,
          readOnly || deferEffect !== undefined,
          deferEffect,
          deferHeadEffect,
          allowDraft,
        );
      for (let attempt = 0; attempt < 4 && coherent === undefined; attempt += 1) {
        observedHead = undefined;
        const policyState = readRepositoryPolicy(repository);
        const checksObserved = allowDraft || requiresPassedCi(policyState);
        if (!useBracket || !checksObserved) {
          coherent = await observeWithPolicy();
          break;
        }
        try {
          bracketAuthority = captureQueuedCiRefreshAuthority(policyState, pullRequestNumber, headSha);
          const bracketObservation = await dashboardHeadRead(
            "ci_refresh",
            repository.id,
            pullRequestNumber,
            () =>
              readGateway.getPullRequestCiRefreshObservation!(ref, headSha, {
                initial: Object.freeze(pr),
                enrichWithRestDiagnostics: policyState.ciSource !== "graphql_status_check_rollup",
                reuseNegativeDiagnostics: reuseNegativeCheckDiagnostics,
                onHeadRead: (sha) => {
                  if (!managementCurrent()) throw new RepositoryPausedError(repository.id);
                  observedHead = sha;
                },
                onBaseRead: (sha) => {
                  if (!managementCurrent()) throw new RepositoryPausedError(repository.id);
                  readBase = sha;
                },
                onCheckOutcome: (outcome) => options.metrics?.api("pr_check_observation", outcome),
              }),
            (value) => value.pullRequest.headRefOid,
            () =>
              observedHead === undefined || observedHead.toLowerCase() !== headSha.toLowerCase()
                ? observedHead
                : { provisional: observedHead },
            managementCurrent,
            readOnly || deferEffect !== undefined,
            false,
            deferHeadEffect ?? deferEffect,
            deferHeadEffect ?? deferFailureEffect ?? deferEffect,
          );
          if (!managementCurrent()) return undefined;
          const currentPolicy = readRepositoryPolicy(repository);
          if (!sameObservationPolicy(policyState, currentPolicy)) continue;
          const { ciApprovalWaiting: _approvalWaiting, ...baseResult } = bracketObservation;
          coherent = {
            ...baseResult,
            ...(bracketObservation.ciApprovalWaiting === true ? { ciApprovalWaiting: true as const } : {}),
            readRepository: currentPolicy,
            checksObserved: true,
          };
        } catch (error) {
          if (error instanceof CoherentPullRequestObservationError)
            attachCoherentDiagnostic(error, {
              pullRequestNumber,
              expectedHeadSha: headSha,
              ...(observedHead === undefined ? {} : { observedHeadSha: observedHead }),
            });
          if (!(error instanceof RepositoryPausedError) && managementCurrent && !managementCurrent())
            throw new RepositoryPausedError(repository.id);
          const currentPolicy = readRepositoryPolicy(repository);
          if (!sameObservationPolicy(policyState, currentPolicy)) continue;
          throw error;
        }
      }
      if (coherent === undefined)
        throw new Error(`Repository policy changed while observing pull request ${pullRequestNumber}`);
      const observed = coherent.pullRequest;
      const readRepository: RepositoryConfig = { ...repository, ...coherent.readRepository };
      const checksObserved = coherent.checksObserved;
      if (!sameObservationPolicy(initialPolicy, coherent.readRepository)) {
        ciSnapshotCursor = options.repositories.captureCiObservationCursor(repository.id, pullRequestNumber);
        displayAuthority = captureWaitingMergeability(options.repositories, repository.id, pullRequestNumber, headSha);
        authority = captureQueuedCiRefreshAuthority(readRepository, pullRequestNumber, headSha);
      }
      const checks = coherent.checks;
      readBase = observed.baseRefOid;
      // Counted before any check is left out of the CI state.
      if (readOnly && deferEffect)
        deferEffect(() => {
          const display = waitingDisplayObservation(
            displayAuthority,
            coherent,
            lifetimeMs,
            checksObserved && coherent.checks.length === 0,
          );
          options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, observed.authorLogin);
          persistWaitingMergeability(options.repositories, display);
        });
      const display = readOnly
        ? {}
        : (writeWhileManagementCurrent(repository.id, managementCurrent, () => {
            const result = waitingDisplayObservation(
              displayAuthority,
              coherent,
              lifetimeMs,
              checksObserved && coherent.checks.length === 0,
            );
            options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, observed.authorLogin);
            return result;
          }) ?? {});
      if (observed.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
      if (observed.state === "CLOSED" || observed.state === "MERGED")
        return {
          repositoryId: repository.id,
          pullRequestNumber,
          headSha,
          status: "CANCELLED",
          ciSnapshotCursor,
          endedPullRequest: {
            ...(await endedPullRequestObservation(readGateway, repository, pullRequestNumber, observed)),
            observedAt: displayCiObservedAt,
          },
        };
      if (observed.state !== "OPEN" || (observed.isDraft && !allowDraft)) return undefined;
      const ci = checksObserved ? evaluateCi(readRepository, headSha, observed.baseRefOid, checks) : undefined;
      options.metrics?.api("refresh_ci", "success");
      const description = coherent.description;
      const admittedManual = allowDraft
        ? options.repositories.getActiveReviewJobForHead(repository.id, pullRequestNumber, headSha)
        : undefined;
      const admissionAuthority = readOnly
        ? {}
        : allowDraft
          ? {
              requestAuthority: "manual" as const,
              ...(admittedManual?.requestEpoch === undefined
                ? {}
                : {
                    requestEpoch: admittedManual.requestEpoch,
                    reviewRequestAt: admittedManual.requestEpoch,
                  }),
            }
          : await observationAuthority(
              readGateway,
              readRepository,
              pullRequestNumber,
              headSha,
              observed,
              false,
              managementCurrent,
            );
      return {
        ...admissionAuthority,
        ...display,
        repositoryId: repository.id,
        pullRequestNumber,
        headSha,
        status: ci?.status ?? "PENDING",
        displayCiObservedAt,
        ...(lifetimeMs === undefined ? {} : { displayCiLifetimeMs: lifetimeMs * 2 }),
        ciSnapshotCursor,
        ...(!checksObserved ? { ciObservationKind: "pr-only" as const } : {}),
        ...(checksObserved && coherent.ciApprovalWaiting === true ? { ciApprovalWaiting: true as const } : {}),
        running: ci?.running ?? false,
        ciFingerprint: ci?.ciFingerprint ?? optionalCiFingerprint(headSha, observed.baseRefOid),
        ...(ci === undefined ? {} : ciProofMetadata(ci)),
        baseSha: observed.baseRefOid,
        reviewConfigId: storedReviewConfigId(readRepository),
        policyDigest: readRepository.policyDigest ?? policyDigest,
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
        ...(checksObserved
          ? {
              failedChecks: checks
                .filter(
                  (check) =>
                    !isNeedsHuman(check) &&
                    !isReviewGeneratedCheck(check) &&
                    (check.bucket === "fail" || check.bucket === "FAIL"),
                )
                .map((check) => ({
                  name: check.name,
                  state: check.state,
                  bucket: check.bucket,
                  ...(check.link === null ? {} : { link: check.link }),
                })),
            }
          : {}),
      };
    } catch (error) {
      options.metrics?.api("refresh_ci", classifyGhError(error) ? "rate_limited" : "failure");
      if (useBracket && error instanceof CoherentPullRequestObservationError)
        attachCoherentDiagnostic(error, {
          pullRequestNumber,
          expectedHeadSha: headSha,
          ...(observedHead === undefined ? {} : { observedHeadSha: observedHead }),
        });
      if (!managementCurrent()) throw error;
      if (!sameObservationPolicy(initialPolicy, readRepositoryPolicy(repository))) {
        ciSnapshotCursor = options.repositories.captureCiObservationCursor(repository.id, pullRequestNumber);
        displayAuthority = captureWaitingMergeability(options.repositories, repository.id, pullRequestNumber, headSha);
        authority = captureQueuedCiRefreshAuthority(readRepositoryPolicy(repository), pullRequestNumber, headSha);
      }
      const settle = () =>
        writeWhileManagementCurrent(repository.id, managementCurrent, () => {
          if (bracketAuthority) fenceUnresolvedQueuedCiRefresh(bracketAuthority, error);
          fenceUnresolvedQueuedCiRefresh(authority, error);
          if (error instanceof CoherentPullRequestObservationError)
            settleChangedDuringRead(displayAuthority, lifetimeMs, error);
          else releaseWaitingDisplay(displayAuthority, lifetimeMs, seenBase(readBase));
        });
      if (readOnly) (deferFailureEffect ?? deferEffect)?.(settle);
      else settle();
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
  // PR notice writes trip their own gate: a secondary limit on comment creation
  // waits for the next notice pass and never pauses discovery.
  const pullRequestNoticeGate = new RateLimitGate();
  // Both analysis and notice reads share the authenticated gateway, rate gate
  // and caller's shutdown signal; notices never start a review subprocess.
  const boundGateway = (
    signal: AbortSignal,
    onUndrained?: (error: UndrainedCommandError) => void,
    commandRunner: CommandRunner = runner,
  ): GhGateway =>
    options.seams?.gateway ??
    createGhGateway(
      credential,
      async (request) => {
        try {
          return await commandRunner({ ...request, signal });
        } catch (error) {
          if (error instanceof UndrainedCommandError) onUndrained?.(error);
          if (error instanceof CommandNotStartedError) throw error.cause;
          throw error;
        }
      },
      environment,
      startupGate,
    );
  const createWorker = (): ReviewWorkerRuntime => {
    const activeJobAborters = new Map<string, AbortController>();
    const evidenceSlots = new ControllerEvidenceSlots();
    const pendingLocalSettlements = new Map<string, () => void>();
    const failedLocalSettlements = new Set<string>();
    const activeWorktreeNames = new Set<string>();
    const workspaceRoot = resolve(required(options.environment ?? process.env, "PARANG_WORKSPACE_ROOT"));
    const executeGjcReview = async (
      job: import("../storage/repositories.js").ReviewJob,
      viewer: { readonly id?: string; readonly login: string },
      onPreparationStage: (stage: string) => void,
      onPreparationDispatched: () => void,
      onLocalExecutionStarted: () => void,
      onLocalProducerStarted: () => void,
      onLocalResult: () => boolean,
      onLocalNoResult: () => void,
      onLocalUnknownResult: () => void,
      onUndrained: (error: UndrainedCommandError) => void,
      gatewayRunner: CommandRunner,
    ): Promise<import("../workers/scheduler.js").ReviewExecution> => {
      const executionConfig =
        options.configPath === undefined ? options.config : await loadConfigFile(options.configPath);
      const preset = resolveGjcPreset(executionConfig.gjc?.preset);
      const repository = options.repositories.getRepository(job.repositoryId);
      const detailFailure = (code: string, reason: string, kind: ReviewCompletion["kind"]) => {
        return {
          verdict: "OWNER_CONFIRMATION_REQUIRED" as const,
          detail: { phase: "controller", code, reason, preset } as const,
          completion: executionCompletion(
            job,
            kind,
            code,
            { phase: "controller", code, reason, preset },
            "none",
            "controller",
          ),
        };
      };
      if (!repository || repository.reviewConfigId !== job.reviewConfigId)
        return detailFailure("review_config_changed", "Review configuration is no longer current.", "stale_policy");
      const executionHost = configuredGitHubHost(executionConfig) ?? "github.com";
      const gatewayHost = host ?? "github.com";
      if (repository.githubHost !== executionHost || repository.githubHost !== gatewayHost)
        return detailFailure(
          "review_config_changed",
          "Durable repository host does not match the configured GitHub host.",
          "stale_policy",
        );
      if (job.policyDigest !== undefined && job.policyDigest !== policyDigest)
        return detailFailure("controller_policy_changed", "Review policy changed after admission.", "stale_policy");
      // Bind review-path reads to the claim before admission. The remote closure
      // monitor also stops when compute settles; it uses the same host rate gate.
      const jobSignal = job.claimToken === undefined ? undefined : activeJobAborters.get(job.claimToken)?.signal;
      const reviewAborter = new AbortController();
      const abortReview = (): void =>
        reviewAborter.abort(jobSignal?.reason ?? new DOMException("review job cancelled", "AbortError"));
      if (jobSignal?.aborted) abortReview();
      else jobSignal?.addEventListener("abort", abortReview, { once: true });
      // The post-deadline closure probe keeps its own bounded signal. The
      // admission reads below run before the worktree catch that translates a
      // review abort, so a pre-spawn refusal from the supervisor is unwrapped
      // here: the scheduler recognises a shutdown cancellation only as the
      // abort itself, and a CommandNotStartedError would end the job as a
      // runtime failure instead of a requeueable claim cancellation.
      const gateway: GhGateway = boundGateway(reviewAborter.signal, onUndrained, gatewayRunner);
      // These failures precede the session manager's descriptor and attachment events.
      // Raw Git/GitHub exceptions can contain URLs, credentials or repository data.
      const remote = job.environmentId !== undefined && job.environmentId !== "local";
      const logRemotePreparationFailure = (stage: string, reason: string) => {
        if (remote)
          new StructuredLogger().warn("remote review preparation failed", {
            component: "remote-review",
            jobId: job.id,
            attemptId: job.claimToken,
            environmentId: job.environmentId,
            stage,
            reason,
          });
      };
      const reviewRef = {
        owner: repository.owner,
        repo: repository.name,
        number: job.pullRequestNumber,
      };
      // A GitHub read the review cannot go on without, outside the publication,
      // is classified as the publisher classifies its own: a rate limit waits
      // out the gate, uncounted; another transient GitHub failure is deferred
      // under the bounded pre-intent budget (three runs, 60 seconds apart).
      // Anything else, and a read of an aborted review, propagates.
      const deferredGitHubRead = (error: unknown): import("../workers/scheduler.js").ReviewExecution | undefined => {
        if (reviewAborter.signal.aborted) return undefined;
        // A pull request or repository the account cannot read fails the review; it is no rate limit or outage.
        if (isGhPullRequestNotFound(error)) return undefined;
        const classified = classifyGhError(error);
        if (classified === undefined && !isTransientGhError(error)) return undefined;
        const code = classified === undefined ? "github_unavailable" : "github_rate_limited";
        if (classified !== undefined && !startupGate.isBlocked())
          startupGate.recordBlocked(classified.kind, rateLimitDeadline(classified));
        const retryAt = classified === undefined ? undefined : (startupGate.blockedUntil() ?? Date.now() + 60_000);
        const detail = {
          phase: "controller",
          code,
          error: remote ? "GitHub admission read failed" : error instanceof Error ? error.message : String(error),
          preset,
        } as const;
        return {
          detail,
          completion: executionCompletion(
            job,
            "runtime_failure",
            code,
            detail,
            "defer",
            "controller",
            ...(retryAt === undefined ? [] : [new Date(retryAt).toISOString()]),
          ),
        };
      };
      // An attempt whose analysis a fresh one can plausibly fix (the review
      // process exited non-zero, or its result was malformed, cited source it
      // does not hold or could not be rendered) is deferred under the bounded
      // pre-intent budget it shares with a deadline overrun; the next run is a
      // new claim with its own checkout and critics. Only the bounded message
      // (fixed text and digests) is kept, as for a failed review.
      const deferredAnalysis = (error: unknown): import("../workers/scheduler.js").ReviewExecution => {
        const message = error instanceof Error ? error.message : String(error);
        const resultRejection =
          error instanceof RemoteReviewOutcomeError && error.outcome.kind === "analysis_process_failed"
            ? error.outcome.resultRejection
            : undefined;
        const failure = { error: message, ...(resultRejection && { resultRejection }) };
        new StructuredLogger().warn("review analysis failed; the review runs again", {
          jobId: job.id,
          attemptId: job.claimToken,
          ...failure,
        });
        const detail = { phase: "controller", code: "review_analysis_failed", ...failure, preset } as const;
        return {
          detail,
          completion: executionCompletion(job, "runtime_failure", detail.code, detail, "defer", "controller"),
        };
      };
      const admitLatestHead = async (): Promise<void> => {
        try {
          const management = options.repositories.getEnabledRepository(repository.id);
          if (!management || management.managed === false || management.managementRevision === undefined) return;
          const managementCurrent = () => {
            const current = options.repositories.getEnabledRepository(repository.id);
            return current?.managed !== false && current?.managementRevision === management.managementRevision;
          };
          const assignmentGeneration = options.repositories.captureAssignmentMutationGeneration(
            repository.id,
            job.pullRequestNumber,
          );
          const capturedRequestAuthority = options.repositories.captureReviewRequestAuthority(
            repository.id,
            job.pullRequestNumber,
          );
          const applyNegativeEffect = (effect: () => void) => {
            options.repositories.withManagedRepositoryRevision(repository.id, management.managementRevision!, () => {
              const enabled = options.repositories.getEnabledRepository(repository.id);
              if (enabled?.reviewConfigId !== job.reviewConfigId || enabled?.policyDigest !== job.policyDigest) return;
              if (
                options.repositories.captureAssignmentMutationGeneration(repository.id, job.pullRequestNumber) !==
                  assignmentGeneration ||
                options.repositories.captureReviewRequestAuthority(repository.id, job.pullRequestNumber) !==
                  capturedRequestAuthority
              )
                return;
              effect();
            });
          };
          const signal = reviewAborter.signal;
          const authenticated = await gateway.verifyUser(credential.login);
          if (!managementCurrent() || viewer.id === undefined || authenticated.id !== viewer.id) return;
          const current = await gateway.getPullRequest(reviewRef);
          if (!managementCurrent()) return;
          const headSha = current.headRefOid.toLowerCase();
          const login = authenticated.login.toLowerCase();
          if (headSha === job.headSha.toLowerCase() || current.state !== "OPEN" || current.isDraft) return;
          const admissionRepository: RepositoryConfig = { ...repository, enabled: repository.enabled === true };
          const effects: Array<() => void> = [];
          const observation = await refreshCi(admissionRepository, job.pullRequestNumber, headSha, false, {
            readGateway: gateway,
            managementCurrent,
            readOnly: true,
            deferEffect: (effect) => {
              effects.push(effect);
            },
          });
          if (!managementCurrent() || !observation || observation.status === "CANCELLED") return;
          const request = await freshReviewRequestAuthority(
            gateway,
            admissionRepository,
            job.pullRequestNumber,
            headSha,
            managementCurrent,
            undefined,
            true,
            (effect) => effects.push(effect),
            applyNegativeEffect,
          );
          if (!request.requested && request.deferredCoverage)
            applyNegativeEffect(() => options.repositories.recordCompletedReviewSnapshot(request.deferredCoverage!));
          if (!managementCurrent() || !request.requested || request.requestAuthority === undefined) return;
          const latest = await gateway.getPullRequest(reviewRef);
          signal.throwIfAborted();
          if (!managementCurrent()) return;
          if (
            latest.headRefOid.toLowerCase() !== headSha ||
            latest.baseRefOid.toLowerCase() !== observation.baseSha?.toLowerCase() ||
            latest.state !== "OPEN" ||
            latest.isDraft ||
            (request.requestAuthority === "assignment"
              ? !latest.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === login)
              : latest.authorLogin.toLowerCase() !== login) ||
            latest.authorLogin.toLowerCase() !== current.authorLogin.toLowerCase() ||
            typeof latest.title !== "string" ||
            typeof latest.body !== "string" ||
            createDescriptionObservationV1({ title: latest.title, body: latest.body }).observedDescriptionDigest !==
              observation.observedDescriptionDigest
          )
            return;
          const requestAuthority = request.requestAuthority;
          options.repositories.withManagedRepositoryRevision(repository.id, management.managementRevision, () => {
            const enabled = options.repositories.getEnabledRepository(repository.id);
            if (enabled?.reviewConfigId !== job.reviewConfigId || enabled?.policyDigest !== job.policyDigest) return;
            if (
              requestAuthority === "assignment" &&
              options.repositories.captureAssignmentMutationGeneration(repository.id, job.pullRequestNumber) !==
                assignmentGeneration
            )
              return;
            options.repositories.upsertReviewRequest({
              repositoryId: repository.id,
              pullRequestNumber: job.pullRequestNumber,
              headSha,
              requestEpoch: request.requestEpoch,
              requestAuthority,
              ...(requestAuthority === "assignment" ? { requestedAt: request.requestEpoch } : {}),
              ...(request.autoSelfReviewUserId === undefined
                ? {}
                : { autoSelfReviewUserId: request.autoSelfReviewUserId }),
              ...(request.autoSelfReviewHost === undefined ? {} : { autoSelfReviewHost: request.autoSelfReviewHost }),
              source: "poll",
            });
            const { requested: _, ...authority } = request;
            const before = options.repositories.captureCiObservationCursor(repository.id, job.pullRequestNumber);
            const prOnly = isPrOnlyCiObservation(observation);
            processCiObservation(options.repositories, { ...observation, ...authority });
            if (
              prOnly ||
              options.repositories.captureCiObservationCursor(repository.id, job.pullRequestNumber) !== before
            )
              for (const effect of effects) effect();
          });
        } catch (error) {
          if (!reviewAborter.signal.aborted)
            new StructuredLogger().error("unable to admit replacement review head", {
              ...(remote ? {} : { error }),
              jobId: job.id,
            });
        }
      };
      const matchesAutoPrincipal = (
        target: CoherentPullRequestObservation["pullRequest"],
        authenticated: { readonly id?: string; readonly login: string },
      ): boolean =>
        authenticated.id !== undefined &&
        /^[1-9][0-9]*$/.test(authenticated.id) &&
        target.authorLogin.toLowerCase() === authenticated.login.toLowerCase() &&
        job.requestEpoch ===
          makeAutoSelfReviewEpoch({
            host: identityHost,
            userId: authenticated.id,
            repositoryId: repository.id,
            pullRequestNumber: job.pullRequestNumber,
            headSha: job.headSha,
          });
      let pr: Awaited<ReturnType<GhGateway["getPullRequest"]>>;
      let prObservedAt: string | undefined;
      let checkoutPolicyNoticePublisher: CheckoutPolicyNoticePublisher;
      onPreparationStage("github_identity_or_pr");
      try {
        const authenticated = await gateway.verifyUser(credential.login);
        reviewAborter.signal.throwIfAborted();
        if (authenticated.id === undefined || !/^[1-9][0-9]*$/.test(authenticated.id)) {
          const detail = {
            phase: "controller",
            code: "github_identity_unavailable",
            reason: "A fresh authenticated GitHub account ID is required before review execution.",
          } as const;
          return {
            detail,
            completion: executionCompletion(job, "runtime_failure", detail.code, detail, "defer", "controller"),
          };
        }
        if (viewer.id !== undefined && authenticated.id !== viewer.id)
          return detailFailure("request_not_active", "Authenticated publishing account changed.", "stale_request");
        // Copy before checkout materialization: shared identity state or an SDK result
        // cannot replace this attempt's authenticated principal or display login.
        viewer = { id: authenticated.id, login: authenticated.login };
        checkoutPolicyNoticePublisher = {
          publisherUserId: authenticated.id,
          publisherHost: identityHost,
          publisherLogin: authenticated.login,
        };
        prObservedAt = new Date().toISOString();
        pr = await gateway.getPullRequest(reviewRef);
        reviewAborter.signal.throwIfAborted();
      } catch (error) {
        logRemotePreparationFailure("github_identity_or_pr", reviewAborter.signal.aborted ? "aborted" : "read_failed");
        reviewAborter.signal.throwIfAborted();
        const deferred = deferredGitHubRead(error);
        if (deferred !== undefined) return deferred;
        throw error;
      }
      if (pr.state !== "OPEN") {
        await recordEndedPullRequest(gateway, repository, job.pullRequestNumber, pr, prObservedAt);
        return detailFailure("pull_request_closed", "Pull request was closed or merged.", "stale_request");
      }
      if (pr.headRefOid.toLowerCase() !== job.headSha.toLowerCase()) {
        await admitLatestHead();
        return detailFailure("head_changed", "Pull request is no longer the admitted exact head.", "stale_head");
      }
      if (job.requestAuthority === "auto_self" && !matchesAutoPrincipal(pr, viewer))
        return detailFailure(
          "request_not_active",
          "Automatic self-review principal no longer matches.",
          "stale_request",
        );
      if (pr.isDraft && job.requestAuthority !== "manual")
        return detailFailure("pull_request_draft", "Pull request is a draft.", "stale_request");
      if (pr.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase())
        return detailFailure("head_changed", "Pull request is no longer the admitted exact head.", "stale_head");
      if (
        job.requestAuthority !== "manual" &&
        job.requestAuthority !== "auto_self" &&
        options.repositories.hasEffectiveFormalReview(
          repository.id,
          job.pullRequestNumber,
          job.headSha,
          job.requestEpoch,
        )
      )
        return detailFailure(
          "request_not_active",
          "This exact head already has an effective review for the admitted work.",
          "review_request_removed",
        );
      let coherent: CoherentPullRequestObservation;
      onPreparationStage("github_snapshot");
      const observe = () =>
        observeCoherentPullRequest(
          "review_snapshot",
          gateway,
          repository,
          job.pullRequestNumber,
          job.headSha,
          "fresh",
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          undefined,
          job.requestAuthority === "manual",
        );
      let coherentObservedAt = new Date().toISOString();
      try {
        // A description edit landing inside this read is read once more: the
        // review analyses the description it then sees.
        coherent = await observe().catch((error: unknown) => {
          if (error instanceof CoherentPullRequestObservationError && error.kind === "description_drift") {
            coherentObservedAt = new Date().toISOString();
            return observe();
          }
          throw error;
        });
        reviewAborter.signal.throwIfAborted();
      } catch (error) {
        logRemotePreparationFailure("github_snapshot", reviewAborter.signal.aborted ? "aborted" : "read_failed");
        reviewAborter.signal.throwIfAborted();
        if (!(error instanceof CoherentPullRequestObservationError)) {
          const deferred = deferredGitHubRead(error);
          if (deferred !== undefined) return deferred;
          throw error;
        }
        if (error.kind !== "expected_head_mismatch" && error.kind !== "head_drift") throw error;
        await admitLatestHead();
        return detailFailure("head_changed", "Pull request head changed during admission.", "stale_head");
      }
      if (coherent.pullRequest.headRefOid.toLowerCase() !== job.headSha.toLowerCase()) {
        await admitLatestHead();
        return detailFailure("head_changed", "Pull request head changed during admission.", "stale_head");
      }
      if (coherent.pullRequest.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase())
        return detailFailure("base_changed", "Pull request base changed during admission.", "stale_base");
      if (coherent.pullRequest.state !== "OPEN") {
        await recordEndedPullRequest(
          gateway,
          repository,
          job.pullRequestNumber,
          coherent.pullRequest,
          coherentObservedAt,
        );
        return detailFailure("pull_request_closed", "Pull request was closed or merged.", "stale_request");
      }
      if (job.requestAuthority === "auto_self" && !matchesAutoPrincipal(coherent.pullRequest, viewer))
        return detailFailure(
          "request_not_active",
          "Automatic self-review principal changed during observation.",
          "stale_request",
        );
      if (coherent.pullRequest.isDraft && job.requestAuthority !== "manual")
        return detailFailure("pull_request_draft", "Pull request is a draft.", "stale_request");
      if (
        !job.claimToken ||
        !job.evidenceEpoch ||
        !job.policyDigest ||
        !job.observedDescriptionDigest ||
        !job.projectionDigest ||
        !job.reviewConfigId
      )
        return detailFailure(
          "publication_authority_mismatch",
          "Native review requires complete admitted publication authority.",
          "stale_request",
        );
      const descriptionIdentity = {
        observedDescriptionDigest: job.observedDescriptionDigest,
        projectionDigest: job.projectionDigest,
        snapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber: job.pullRequestNumber,
          headSha: job.headSha,
          baseSha: job.baseSha,
          observedDescriptionDigest: job.observedDescriptionDigest,
        }),
      };
      const identityBase: Omit<PublicationIntentV2Identity, "verdict"> = {
        channel: "review",
        repositoryId: repository.id,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        evidenceEpoch: job.evidenceEpoch,
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        reviewConfigId: job.reviewConfigId,
        policyDigest: job.policyDigest,
        observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest,
        projectionDigest: descriptionIdentity.projectionDigest,
        descriptionSnapshotKey: descriptionIdentity.snapshotKey,
      };
      options.repositories.retireSupersededNativePublicationsV2({
        jobId: job.id,
        jobEpoch: job.evidenceEpoch,
        jobClaimToken: job.claimToken,
      });
      const sealed = options.repositories.readSealedNativePublicationV2({
        ...identityBase,
        jobId: job.id,
        jobClaimToken: job.claimToken,
      });
      if (job.publicationOnly === true && sealed === null)
        throw new Error("Publication-only recovery is missing its durable sealed payload");
      const attemptId = job.claimToken;
      const localAttemptDescriptorDigest = () =>
        sha256Hex(
          canonicalizeJson({
            jobId: job.id,
            claimToken: attemptId,
            environmentId: "local",
            agentIncarnation: job.environmentIncarnation ?? "",
            evidenceEpoch: job.evidenceEpoch ?? "",
          }),
        );
      let localProgressCheck: (() => ReviewProgressStatus) | undefined;
      let localExecutionClockStartedAtMs: number | undefined;
      let localExecutionClockDurationMs: number | undefined;
      let localExecutionDeadlineAt: number | undefined;
      let localExecutionClockRecorded = false;
      let localExecutionClockWarned = false;
      let localExecutionBudget: LocalReviewExecutionBudget | undefined;
      let localSoftDeadlinePerfNow: number | undefined;
      let publicationDeadlinePerfNow: number | undefined;
      let timeoutProgressReason: string | undefined;
      let repositoryNodeId: string | undefined;
      let remoteEvidence: RetainedRepositoryEvidence | undefined;
      let remoteEvidenceFailure: unknown;
      let preparationDispatched = false;
      let remotePolicyEvidenceDrained = true;
      let remoteDelivery: RemoteReviewDelivery | undefined;
      let remoteResult: ReviewAgentResult | undefined;
      // Retry only the display checkpoint, never the runner. Each nonblocking
      // write must still match the original live Local claim and reservation.
      let admissionRetry: ReturnType<typeof setInterval> | undefined;
      const stopAdmissionRetry = () => clearInterval(admissionRetry);
      const recordLocalExecutionAdmission = () => {
        if (admissionRetry !== undefined) return;
        if (
          !localExecutionClockRecorded &&
          localExecutionClockStartedAtMs !== undefined &&
          localExecutionClockDurationMs !== undefined &&
          job.environmentIncarnation !== undefined
        ) {
          try {
            const clock = options.repositories.startReviewExecutionClock({
              jobId: job.id,
              claimToken: attemptId,
              descriptorDigest: localAttemptDescriptorDigest(),
              agentIncarnation: job.environmentIncarnation,
              startedAtMs: localExecutionClockStartedAtMs,
              durationMs: localExecutionClockDurationMs,
            });
            if (clock !== null) localExecutionClockRecorded = true;
          } catch (error) {
            if (!localExecutionClockWarned) {
              localExecutionClockWarned = true;
              new StructuredLogger().warn("unable to record local review execution clock", {
                jobId: job.id,
                error,
              });
            }
          }
        }
        const admittedAt = new Date().toISOString();
        let warned = false;
        const persist = () => {
          try {
            return options.repositories.recordLocalExecutionAdmission(job.id, attemptId, admittedAt);
          } catch (error) {
            if (!warned) {
              warned = true;
              new StructuredLogger().warn("unable to record local review execution admission", {
                jobId: job.id,
                error,
              });
            }
            return false;
          }
        };
        if (!persist()) {
          admissionRetry = setInterval(() => {
            if (persist()) stopAdmissionRetry();
          }, 250);
          admissionRetry.unref();
        }
      };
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
      if (
        !remote &&
        sealed === null &&
        options.seams?.createWorktree === undefined &&
        options.executionDatabasePath === undefined
      )
        throw new Error("controller worktree execution requires the supervised worker database");
      if (
        !remote &&
        sealed === null &&
        options.seams?.createWorktree === undefined &&
        !isSupervisedCommandRunner(runner)
      )
        throw new Error("controller worktree execution requires a supervisor-capable command runner");
      if (!remote && sealed === null && options.seams?.createWorktree !== undefined) onLocalExecutionStarted();
      if (!remote && sealed === null && options.seams?.createWorktree === undefined)
        options.repositories.controllerWorktrees.reserve(custody);
      const worktreeRunner: CommandRunner =
        remote || options.seams?.createWorktree !== undefined
          ? runner
          : async (request) => {
              request.signal?.throwIfAborted();
              const executionId = options.repositories.controllerWorktrees.beginExecution(custody);
              try {
                const result = await runner({
                  ...request,
                  executionCustody: { databasePath: options.executionDatabasePath!, executionId },
                });
                onLocalExecutionStarted();
                return result;
              } catch (error) {
                if (error instanceof UndrainedCommandError) onUndrained(error);
                if (error instanceof CommandNotStartedError) {
                  if (!options.repositories.controllerWorktrees.recordExecutionNotStarted(custody, executionId))
                    throw new Error("controller worktree pre-launch proof lost its exact execution fence", {
                      cause: error,
                    });
                  throw error.cause;
                }
                onLocalExecutionStarted();
                throw error;
              }
            };
      if (!remote) activeWorktreeNames.add(worktreeName);
      let worktree: Awaited<ReturnType<typeof createControllerWorktree>> | undefined;
      let diagnostics: ReturnType<typeof createReviewDiagnosticStore> | undefined;
      let diagnosticOutcome: ReviewDiagnosticOutcome = "failed";
      let diagnosticError: unknown;
      try {
        if (sealed === null && remote) {
          if (options.remoteReviewCompute === undefined)
            throw new RemoteReviewPreparationError("assignment_unavailable");
          if (!job.environmentIncarnation) throw new RemoteReviewPreparationError("assignment_incompatible");

          onPreparationStage("github_source_identity");
          try {
            ({ repositoryNodeId } = await readReviewSourceIdentity(gateway, {
              host: identityHost,
              owner: repository.owner.toLowerCase(),
              name: repository.name.toLowerCase(),
              pullRequestNumber: job.pullRequestNumber,
              headSha: job.headSha,
              baseSha: job.baseSha,
            }));
            reviewAborter.signal.throwIfAborted();
          } catch (error) {
            logRemotePreparationFailure(
              "github_source_identity",
              reviewAborter.signal.aborted ? "aborted" : "read_failed",
            );
            reviewAborter.signal.throwIfAborted();
            const deferred = deferredGitHubRead(error);
            if (deferred !== undefined) return deferred;
            throw error;
          }
        }
        if (sealed === null && !remote) {
          diagnostics = createReviewDiagnosticStore({
            workspaceRoot,
            checkoutName: worktreeName,
            jobId: job.id,
            attemptId,
            headSha: job.headSha,
            baseSha: job.baseSha,
            environment,
          });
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
              signal: reviewAborter.signal,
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
              if (!exactMarker) {
                if (!options.repositories.controllerWorktrees.markMaterializationFailed(custody, preserved))
                  throw new Error("controller worktree custody failure transition was lost", { cause: error });
                if (preserved) reportKeptCheckout(worktreeName);
              }
            }
            // A fetch from GitHub that failed is the outage a GitHub read
            // defers for; a head that is gone is the next run's admission.
            if (
              !reviewAborter.signal.aborted &&
              error instanceof ControllerWorktreeGitError &&
              error.subcommand === "fetch"
            ) {
              diagnosticError = error;
              new StructuredLogger().warn("review checkout fetch failed; the review runs again", {
                jobId: job.id,
                error: error.message,
              });
              const detail = { phase: "controller", code: "github_unavailable", error: error.message, preset } as const;
              return {
                detail,
                completion: executionCompletion(job, "runtime_failure", detail.code, detail, "defer", "controller"),
              };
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
              if (!exactMarker && options.repositories.controllerWorktrees.markMaterializationFailed(custody, true))
                reportKeptCheckout(worktreeName);
              throw new Error("controller worktree custody materialization was lost");
            }
          }
        }
        const pullRequestUrl = `https://${identityHost}/${repository.owner}/${repository.name}/pull/${job.pullRequestNumber}`;
        const pollingAborter = new AbortController();
        const pollingSignal = remote
          ? AbortSignal.any([pollingAborter.signal, reviewAborter.signal])
          : pollingAborter.signal;
        const observedClosure = Promise.withResolvers<{
          readonly kind: "closed";
          readonly pullRequest: { readonly state: string; readonly headRefOid: string };
          readonly observedAt: string;
        }>();
        const startClosureMonitor = (): void => {
          const intervalMs =
            options.seams?.remoteObservationIntervalMs ??
            (remote ? REMOTE_REVIEW_OBSERVATION_INTERVAL_MS : LOCAL_REVIEW_OBSERVATION_INTERVAL_MS);
          const observe = async (): Promise<void> => {
            let monitorGateway = remote ? undefined : gateway;
            // Admission already checked the remote PR. Preserve the Local monitor's eager first read.
            for (let waitForInterval = remote; !pollingSignal.aborted; waitForInterval = true) {
              if (waitForInterval) {
                await new Promise<void>((resolveDelay) => {
                  const finish = (): void => {
                    clearTimeout(timer);
                    pollingSignal.removeEventListener("abort", finish);
                    resolveDelay();
                  };
                  const timer = setTimeout(finish, intervalMs);
                  pollingSignal.addEventListener("abort", finish, { once: true });
                });
              }
              if (pollingSignal.aborted) return;
              monitorGateway ??= boundGateway(pollingSignal, onUndrained, gatewayRunner);
              const observedAt = new Date().toISOString();
              const current = await monitorGateway.getPullRequest(reviewRef).catch(() => undefined);
              if (pollingSignal.aborted) return;
              if (current !== undefined && current.state !== "OPEN") {
                observedClosure.resolve({ kind: "closed", pullRequest: current, observedAt });
                return;
              }
            }
          };
          void observe().catch(observedClosure.reject);
        };
        const executionTimeoutMs = options.seams?.reviewSessionTimeoutMs ?? reviewDeadlineMinutes * 60_000;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let postResultTimer: ReturnType<typeof setTimeout> | undefined;
        let remotePreparationTimer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const timeout = Promise.withResolvers<{ readonly kind: "timeout" }>();
        let executionClockStarted = false;
        let executionEndsAt: number | undefined;
        let remoteAdmissionDeadlineAt: number | undefined;
        let remoteExecutionClockRestored = false;
        const expireDeadline = (progressReason?: string): void => {
          if (timedOut) return;
          timedOut = true;
          if (progressReason !== undefined && timeoutProgressReason === undefined)
            timeoutProgressReason = progressReason;
          diagnosticOutcome = "timeout";
          timeout.resolve({ kind: "timeout" });
          reviewAborter.abort(new DOMException("review execution deadline exceeded", "AbortError"));
        };
        const expireExecution = (progressReason?: string): void => {
          clearTimeout(timeoutTimer);
          expireDeadline(progressReason);
        };
        const expirePostResult = (): void => {
          clearTimeout(postResultTimer);
          expireDeadline();
        };
        const startExecutionClock = (remainingMs: number): void => {
          if (executionClockStarted) return;
          executionClockStarted = true;
          clearTimeout(remotePreparationTimer);
          if (!remote && localExecutionBudget !== undefined) {
            localSoftDeadlinePerfNow = performance.now() + Math.max(0, remainingMs);
            publicationDeadlinePerfNow = localSoftDeadlinePerfNow;
            localExecutionBudget.start(remainingMs);
            return;
          }
          runExecutionClock(remainingMs);
        };
        const runExecutionClock = (remainingMs: number): void => {
          executionEndsAt = performance.now() + remainingMs;
          publicationDeadlinePerfNow = executionEndsAt;
          if (remainingMs <= 0) expireExecution();
          else timeoutTimer = setTimeout(expireExecution, remainingMs);
        };
        const remoteAdmissionDeadline = (): number | undefined => {
          if (remoteAdmissionDeadlineAt !== undefined) return remoteAdmissionDeadlineAt;
          try {
            const clock = options.repositories.readReviewExecutionClock(job.id, attemptId);
            return clock === null ? undefined : performance.now() + (clock.deadlineMs - Date.now());
          } catch {
            return undefined;
          }
        };
        const restoreRemoteExecutionClock = (managerDeadlinePerfNow: number | undefined): void => {
          if (!remote || sealed !== null || remoteExecutionClockRestored) return;
          if (reviewAborter.signal.aborted || timedOut) return;
          const softDeadlineAt = remoteAdmissionDeadline();
          if (softDeadlineAt === undefined) return;
          remoteExecutionClockRestored = true;
          const restoredAt = performance.now();
          let deadlineAt = softDeadlineAt;
          if (
            managerDeadlinePerfNow !== undefined &&
            Number.isFinite(managerDeadlinePerfNow) &&
            managerDeadlinePerfNow >= 0
          ) {
            // The manager owns the execution clock and has already folded the
            // applied ACK extension, decision window, or soft cap into this bound.
            deadlineAt = managerDeadlinePerfNow;
          } else if (restoredAt > softDeadlineAt) {
            // A terminal result accepted inside the manager's bounded
            // soft-deadline decision window keeps only that original grace.
            // A stored grant alone is history, not an applied ACK extension.
            deadlineAt = softDeadlineAt + REVIEW_EXECUTION_DECISION_WINDOW_MS;
          }
          publicationDeadlinePerfNow = deadlineAt;
          // The remote execution has settled. Replace its execution timer with
          // an explicit bounded post-result deadline; expiry still defers as
          // review_session_stale through the normal deadline path.
          clearTimeout(timeoutTimer);
          const remainingMs = deadlineAt - performance.now();
          if (remainingMs <= 0) expirePostResult();
          else postResultTimer = setTimeout(expirePostResult, remainingMs);
        };
        const authorizeLocalExtension = async (input: {
          readonly signal: AbortSignal;
          readonly decisionNowMs: number;
          readonly softDeadlineMs: number;
          readonly progress: ReviewExecutionProgress;
        }): Promise<LocalExtensionDecision> => {
          const stoppedOrBounded = (): LocalExtensionDecision | undefined => {
            if (reviewAborter.signal.aborted) return "stopped";
            if (input.signal.aborted) return "expired_decision_window";
            return undefined;
          };
          if (!localExecutionClockRecorded || job.environmentIncarnation === undefined) return "identity_conflict";
          const checked = await verifyAuthenticatedExtensionPullRequest({
            gateway: boundGateway(AbortSignal.any([reviewAborter.signal, input.signal]), onUndrained, gatewayRunner),
            login: viewer.login,
            expectedViewerId: viewer.id,
            reviewRef,
            repositoryId: repository.id,
            pullRequestNumber: job.pullRequestNumber,
            headSha: job.headSha,
            baseSha: job.baseSha,
            requestEpoch: job.requestEpoch,
            requestAuthority: job.requestAuthority,
            observedDescriptionDigest: coherent.description.observedDescriptionDigest,
            matchesAutoPrincipal,
            hasEffectiveFormalReview: (repositoryId, pullRequestNumber, headSha, requestEpoch) =>
              options.repositories.hasEffectiveFormalReview(repositoryId, pullRequestNumber, headSha, requestEpoch),
            hasLiveClaim: () => options.repositories.hasLiveReviewClaim(job.id, attemptId),
            stoppedOrBounded,
          });
          if (!checked.ok) return checked.reason;
          const decisionNowMs = Math.floor(
            Math.max(input.softDeadlineMs, localExecutionBudget?.currentDecisionNowMs() ?? input.decisionNowMs),
          );
          if (decisionNowMs > input.softDeadlineMs + REVIEW_EXECUTION_DECISION_WINDOW_MS)
            return "expired_decision_window";
          try {
            const grant = options.repositories.recordReviewExtensionGrant({
              jobId: job.id,
              claimToken: attemptId,
              attemptId,
              descriptorDigest: localAttemptDescriptorDigest(),
              agentIncarnation: job.environmentIncarnation,
              nonce: randomUUID(),
              producerSeq: input.progress.producerSeq,
              milestoneSeq: input.progress.milestoneSeq,
              grantId: randomUUID(),
              softDeadlineMs: input.softDeadlineMs,
              extensionMs: REVIEW_EXECUTION_EXTENSION_MS,
              now: decisionNowMs,
            });
            if (grant !== null) return "granted";
            const decision = options.repositories.getReviewExtensionDecision(job.id, attemptId);
            if (decision !== null && decision.status === "rejected")
              return normalizeLocalExtensionRejection(decision.reason);
            return "identity_conflict";
          } catch (error) {
            new StructuredLogger().warn("unable to record local review extension decision", {
              jobId: job.id,
              attemptId,
              error,
            });
            return "unknown";
          }
        };
        if (!remote) {
          localExecutionClockStartedAtMs = Date.now();
          localExecutionClockDurationMs = executionTimeoutMs;
          localExecutionDeadlineAt = localExecutionClockStartedAtMs + localExecutionClockDurationMs;
          localExecutionBudget = new LocalReviewExecutionBudget({
            startedAtMs: localExecutionClockStartedAtMs,
            reviewAborted: reviewAborter.signal,
            checkProgress: (signal) => {
              if (localSoftDeadlinePerfNow !== undefined)
                publicationDeadlinePerfNow = localSoftDeadlinePerfNow + REVIEW_EXECUTION_DECISION_WINDOW_MS;
              const seam = options.seams?.reviewProgressCheck;
              if (seam !== undefined) {
                const verdict = seam({ jobId: job.id, attemptId, signal });
                if (typeof verdict === "string")
                  return { verdict, producerSeq: 0, milestoneSeq: 0, milestoneAgeMs: null };
                return verdict.then((resolved) => ({
                  verdict: resolved,
                  producerSeq: 0,
                  milestoneSeq: 0,
                  milestoneAgeMs: null,
                }));
              }
              if (localProgressCheck === undefined) return null;
              try {
                const status = localProgressCheck();
                return {
                  verdict: status.verdict,
                  reason: status.reason,
                  producerSeq: status.producerSeq,
                  milestoneSeq: status.milestoneSeq,
                  milestoneAgeMs: status.milestoneAgeMs,
                };
              } catch {
                return {
                  verdict: "unknown" as const,
                  reason: "missing",
                  producerSeq: 0,
                  milestoneSeq: 0,
                  milestoneAgeMs: null,
                };
              }
            },
            authorize: authorizeLocalExtension,
            onExpire: (reason) => expireExecution(reason),
            onReject: (info) => {
              const reason = normalizeLocalExtensionRejection(info.reason);
              if (localExecutionClockRecorded && job.environmentIncarnation !== undefined) {
                try {
                  options.repositories.recordReviewExtensionRejection({
                    jobId: job.id,
                    claimToken: attemptId,
                    attemptId,
                    descriptorDigest: localAttemptDescriptorDigest(),
                    agentIncarnation: job.environmentIncarnation,
                    reason,
                    now: info.decisionNowMs,
                  });
                } catch (error) {
                  new StructuredLogger().warn("unable to record local review extension rejection", {
                    jobId: job.id,
                    attemptId,
                    reason,
                    error,
                  });
                }
              }
              new StructuredLogger().info("review execution extension decision", {
                jobId: job.id,
                attemptId,
                decision: "rejected",
                reason,
                observedReason: info.progress?.reason,
                producerSeq: info.progress?.producerSeq,
                milestoneSeq: info.progress?.milestoneSeq,
                milestoneAgeMs: info.progress?.milestoneAgeMs ?? null,
                decisionNowMs: info.decisionNowMs,
              });
            },
            onGrant: (info) => {
              if (localSoftDeadlinePerfNow !== undefined)
                publicationDeadlinePerfNow = localSoftDeadlinePerfNow + REVIEW_EXECUTION_EXTENSION_MS;
              new StructuredLogger().info("review execution extension decision", {
                jobId: job.id,
                attemptId,
                decision: "granted",
                reason: info.progress.reason ?? "qualifying_progress",
                producerSeq: info.progress.producerSeq,
                milestoneSeq: info.progress.milestoneSeq,
                milestoneAgeMs: info.progress.milestoneAgeMs ?? null,
                softDeadlineMs: info.softDeadlineMs,
                extensionDeadlineMs: info.extensionDeadlineMs,
                decisionNowMs: info.decisionNowMs,
              });
            },
          });
        }
        if (!remote || sealed !== null) startExecutionClock(executionTimeoutMs);
        try {
          const preparePayload = async (): Promise<
            | import("../workers/scheduler.js").ReviewExecution
            | ({ readonly kind: "payload" } & NonNullable<typeof sealed>)
          > => {
            if (sealed !== null) return { kind: "payload" as const, ...sealed };
            if (!remote && worktree === undefined) throw new Error("native analysis requires its controller worktree");
            options.metrics?.preset(preset);
            diagnostics?.stage("session");
            const readonlyContext = canonicalizeJson({
              pullRequest: {
                number: coherent.pullRequest.number,
                headRefOid: coherent.pullRequest.headRefOid,
                baseRefOid: coherent.pullRequest.baseRefOid,
                ...(coherent.pullRequest.baseRefName === undefined
                  ? {}
                  : { baseRefName: coherent.pullRequest.baseRefName }),
                authorLogin: coherent.pullRequest.authorLogin,
                requestedReviewers: coherent.pullRequest.requestedReviewers,
                state: coherent.pullRequest.state,
                isDraft: coherent.pullRequest.isDraft,
                mergeable: coherent.pullRequest.mergeable,
              },
              description: {
                schemaVersion: coherent.description.schemaVersion,
                observedDescriptionDigest: coherent.description.observedDescriptionDigest,
                projection: coherent.description.projection as unknown as JsonValue,
              },
              ...boundedReviewCheckContext(coherent.checks),
            });
            // Fetch and verify the controller's own evidence beside the remote
            // execution. A failure here ends that execution at once.
            const prepareEvidence = async (signal: AbortSignal): Promise<RetainedRepositoryEvidence> => {
              try {
                const release = await evidenceSlots.acquire(repository.id, signal);
                try {
                  remoteEvidence = await (options.seams?.prepareRemoteEvidence ?? prepareRemoteReviewEvidence)({
                    workspaceRoot,
                    repository,
                    pullRequestNumber: job.pullRequestNumber,
                    attemptId,
                    headSha: job.headSha,
                    baseSha: job.baseSha,
                    credential,
                    runner,
                    signal,
                    preparationDeadlineMs: Date.now() + REMOTE_PREPARATION_LEASE_MS,
                    onPreparationStage,
                  });
                } finally {
                  // Also after an unproven drain: keeping the slot would stop all remote reviews after two of them.
                  release();
                }
                signal.throwIfAborted();
                return remoteEvidence;
              } catch (error) {
                const unresolved = isReviewObjectDrainUnresolved(error);
                logRemotePreparationFailure(
                  "controller_source",
                  unresolved
                    ? "drain_unresolved"
                    : jobSignal?.aborted
                      ? "claim_aborted"
                      : signal.aborted
                        ? "execution_ended"
                        : error instanceof RemoteReviewSourceFetchError
                          ? "fetch_failed"
                          : "preparation_failed",
                );
                const failure = unresolved ? new RemoteReviewPreparationError("native_drain_unresolved") : error;
                if (!signal.aborted) {
                  remoteEvidenceFailure = failure;
                  reviewAborter.abort(failure);
                }
                throw failure;
              }
            };
            // The supervisor drains with its result, so keep the job lease
            // alive while the controller finishes its own evidence. A remote
            // attempt's admission-anchored execution deadline stays armed.
            const joinEvidence = async (
              evidence: Promise<RetainedRepositoryEvidence>,
              aborter: AbortController,
            ): Promise<RetainedRepositoryEvidence> => {
              if (remoteEvidence !== undefined) return remoteEvidence;
              const resumesControllerClock = !remote || sealed !== null;
              if (resumesControllerClock) clearTimeout(timeoutTimer);
              const remainingMs =
                resumesControllerClock && executionEndsAt !== undefined
                  ? executionEndsAt - performance.now()
                  : undefined;
              const renew = (): void => {
                try {
                  options.repositories.renewRemoteResultClaim(job.id, attemptId);
                } catch {
                  // The worker's claim check aborts this review if the lease really lapses.
                }
              };
              renew();
              const renewal = setInterval(renew, DEFAULT_LEASE_MS / 5);
              const limit = setTimeout(() => {
                remoteEvidenceFailure = new Error("Controller evidence did not finish after the remote result");
                aborter.abort(remoteEvidenceFailure);
              }, REMOTE_PREPARATION_LEASE_MS);
              try {
                return await evidence;
              } catch (error) {
                if (isNativeDrainUnresolved(error)) throw error;
                throw remoteEvidenceFailure ?? error;
              } finally {
                clearInterval(renewal);
                clearTimeout(limit);
                if (remainingMs !== undefined && !reviewAborter.signal.aborted && resumesControllerClock)
                  runExecutionClock(remainingMs);
              }
            };
            const runRemote = async (): Promise<{ readonly stdout: string }> => {
              const evidenceAborter = new AbortController();
              const evidence = prepareEvidence(AbortSignal.any([reviewAborter.signal, evidenceAborter.signal]));
              try {
                return await executeRemote(() => joinEvidence(evidence, evidenceAborter));
              } catch (error) {
                evidenceAborter.abort(error);
                // Nothing later may release or reuse the cache before its writer is known to have drained.
                await evidence.catch((evidenceError: unknown) => {
                  if (isNativeDrainUnresolved(evidenceError)) throw evidenceError;
                });
                throw error;
              }
            };
            const executeRemote = async (
              verifiedEvidence: () => Promise<RetainedRepositoryEvidence>,
            ): Promise<{ readonly stdout: string }> => {
              let remoteSettled = false;
              const result = await untilAborted(reviewAborter.signal, () => {
                const execution = options.remoteReviewCompute!.execute({
                  jobId: job.id,
                  attemptId,
                  environmentId: job.environmentId!,
                  agentIncarnation: job.environmentIncarnation!,
                  repository: { id: repository.id, host: identityHost, owner: repository.owner, name: repository.name },
                  repositoryNodeId: repositoryNodeId!,
                  pullRequestNumber: job.pullRequestNumber,
                  pullRequestUrl,
                  headSha: job.headSha,
                  baseSha: job.baseSha,
                  policyDigest: job.policyDigest!,
                  admissionDigest: sha256Hex(canonicalizeJson(identityBase as unknown as JsonValue)),
                  preset,
                  readonlyContext,
                  deadline: new Date(Date.now() + executionTimeoutMs).toISOString(),
                  executionTimeoutMs,
                  preparationSignal: reviewAborter.signal,
                  onPreparationStage,
                  onPreparationDispatched: (remainingMs) => {
                    if (remoteSettled || pollingSignal.aborted || reviewAborter.signal.aborted || preparationDispatched)
                      return;
                    preparationDispatched = true;
                    onPreparationDispatched();
                    const expirePreparation = (): void => {
                      if (remoteSettled || executionClockStarted || reviewAborter.signal.aborted) return;
                      reviewAborter.abort(
                        new RemoteReviewEnvironmentError("Remote preparation deadline exceeded after dispatch"),
                      );
                    };
                    if (remainingMs <= 0) expirePreparation();
                    else remotePreparationTimer = setTimeout(expirePreparation, remainingMs);
                    if (!reviewAborter.signal.aborted) startClosureMonitor();
                  },
                  onExecutionExpired: () => {
                    if (remoteSettled || pollingSignal.aborted || reviewAborter.signal.aborted) return;
                    clearTimeout(remotePreparationTimer);
                    expireExecution();
                  },
                  onExecutionAdmitted: (remainingMs) => {
                    if (remoteSettled || pollingSignal.aborted || reviewAborter.signal.aborted) return;
                    if (executionClockStarted) return;
                    if (remote) {
                      // The SSH session manager owns the execution clock, one-time
                      // extension decision, and absolute cap while it runs. End
                      // preparation ownership and remember the admission-anchored
                      // deadline for the controller timer restored on result.
                      executionClockStarted = true;
                      clearTimeout(remotePreparationTimer);
                      if (remainingMs <= 0) {
                        expireExecution();
                        return;
                      }
                      remoteAdmissionDeadlineAt = performance.now() + remainingMs;
                      return;
                    }
                    startExecutionClock(remainingMs);
                  },
                  authorizeExtension: async (extension) => {
                    if (extension.attemptId !== attemptId) return "identity_conflict";
                    if (
                      job.environmentIncarnation === undefined ||
                      extension.agentIncarnation !== job.environmentIncarnation
                    )
                      return "identity_conflict";
                    const stoppedOrBounded = (): LocalExtensionDecision | undefined => {
                      if (reviewAborter.signal.aborted) return "stopped";
                      if (extension.signal.aborted) return "expired_decision_window";
                      return undefined;
                    };
                    const checked = await verifyAuthenticatedExtensionPullRequest({
                      gateway: boundGateway(
                        AbortSignal.any([reviewAborter.signal, extension.signal]),
                        onUndrained,
                        gatewayRunner,
                      ),
                      login: viewer.login,
                      expectedViewerId: viewer.id,
                      reviewRef,
                      repositoryId: repository.id,
                      pullRequestNumber: job.pullRequestNumber,
                      headSha: job.headSha,
                      baseSha: job.baseSha,
                      requestEpoch: job.requestEpoch,
                      requestAuthority: job.requestAuthority,
                      observedDescriptionDigest: coherent.description.observedDescriptionDigest,
                      matchesAutoPrincipal,
                      hasEffectiveFormalReview: (repositoryId, pullRequestNumber, headSha, requestEpoch) =>
                        options.repositories.hasEffectiveFormalReview(
                          repositoryId,
                          pullRequestNumber,
                          headSha,
                          requestEpoch,
                        ),
                      hasLiveClaim: () => options.repositories.hasLiveReviewClaim(job.id, attemptId),
                      stoppedOrBounded,
                    });
                    if (!checked.ok) return checked.reason;
                    const stopped = stoppedOrBounded();
                    if (stopped !== undefined) return stopped;
                    return "granted";
                  },
                  signal: reviewAborter.signal,
                });
                return execution.finally(() => {
                  remoteSettled = true;
                  clearTimeout(remotePreparationTimer);
                  pollingAborter.abort();
                });
              }).catch((error: unknown) => {
                reviewAborter.signal.throwIfAborted();
                if (error instanceof RemoteReviewPreparationError) {
                  logRemotePreparationFailure(error.stage ?? "descriptor", error.reason);
                  throw error;
                }
                if (error instanceof RemoteReviewEnvironmentError) throw error;
                throw new RemoteReviewEnvironmentError("Remote compute transport failed", { cause: error });
              });
              restoreRemoteExecutionClock(result.postResultDeadlinePerfNow);
              if (result.kind === "checkout_policy_blocked") {
                const source = await verifiedEvidence();
                let checkoutPolicyBlock: Awaited<ReturnType<typeof verifyRemoteCheckoutPolicyBlock>>;
                try {
                  checkoutPolicyBlock = await verifyRemoteCheckoutPolicyBlock({
                    attemptId,
                    headSha: job.headSha,
                    baseSha: job.baseSha,
                    source,
                    block: result.checkoutPolicyBlock,
                    runner,
                    signal: reviewAborter.signal,
                  });
                } catch (error) {
                  if (isReviewObjectDrainUnresolved(error)) remotePolicyEvidenceDrained = false;
                  throw error;
                }
                throw new RemoteReviewOutcomeError({ kind: "checkout_policy_blocked", checkoutPolicyBlock });
              }
              if (result.kind !== "analysis_completed") throw new RemoteReviewOutcomeError(result);
              const delivery = result.delivery;
              if (
                delivery.attemptId !== attemptId ||
                delivery.environmentId !== job.environmentId ||
                delivery.agentIncarnation !== job.environmentIncarnation ||
                !/^[a-f0-9]{64}$/.test(delivery.descriptorDigest) ||
                !/^[a-f0-9]{64}$/.test(delivery.resultDigest)
              )
                throw new RemoteReviewEnvironmentError("Remote result identity does not match its assignment");
              if (
                result.result.category !== "analysis_completed" ||
                result.stdout !== result.result.analysis ||
                reviewAgentResultDigest(result.result) !== delivery.resultDigest
              )
                throw new RemoteReviewEnvironmentError("Remote result payload digest does not match its delivery");
              await verifiedEvidence();
              remoteDelivery = delivery;
              remoteResult = result.result;
              return { stdout: result.stdout };
            };
            if (!remote && (diagnostics === undefined || options.seams?.runReviewSession !== undefined))
              onLocalProducerStarted();
            if (!remote && options.seams?.runReviewSession !== undefined) {
              onLocalExecutionStarted();
              // The session seam stands in for the sandboxed runner handoff.
              recordLocalExecutionAdmission();
            }
            const session = (
              remote
                ? runRemote()
                : (options.seams?.runReviewSession ?? runGjcReviewSession)({
                    runner: worktreeRunner,
                    cwd: worktree!.path,
                    agentDir: required(environment, "PARANG_GJC_AGENT_DIR"),
                    preset,
                    policyMode: DEFAULT_GJC_REVIEW_POLICY_MODE,
                    pullRequestUrl,
                    repositoryId: repository.id,
                    headSha: job.headSha,
                    baseSha: job.baseSha,
                    mergeBaseSha: worktree!.mergeBaseSha,
                    ...(localExecutionDeadlineAt === undefined ? {} : { deadlineAt: localExecutionDeadlineAt }),
                    onRunnerHandoff: recordLocalExecutionAdmission,
                    onProgressCheckReady: (check) => {
                      localProgressCheck = check;
                    },
                    ...(diagnostics === undefined
                      ? {}
                      : {
                          diagnostics: {
                            executionPath: diagnostics.executionPath,
                            retainTerminalAnalysis: (text) => {
                              if (onLocalResult()) localExecutionBudget?.markTerminalHandoff();
                              diagnostics!.captureResult(text);
                            },
                            openingLocalHandoff: onLocalProducerStarted,
                            closeBeforeLocalLaunch: onLocalNoResult,
                            closeWithoutResult: onLocalNoResult,
                            closeUnknownResult: onLocalUnknownResult,
                            rejectTerminalResult: diagnostics.rejectTerminalResult,
                          },
                        }),
                    readonlyContext,
                    environment: Object.fromEntries(
                      Object.entries(environment).filter(
                        ([key]) =>
                          !/^(?:PARANG_GITHUB_USER_TOKEN|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/.test(
                            key,
                          ),
                      ),
                    ),
                    signal: reviewAborter.signal,
                  })
            ).then(
              (result) => {
                localExecutionBudget?.markSessionSettled();
                stopAdmissionRetry();
                if (!remote) onLocalResult();
                diagnostics?.captureResult(result.stdout);
                return { kind: "ended" as const, result };
              },
              (error: unknown) => {
                localExecutionBudget?.markSessionSettled();
                stopAdmissionRetry();
                return { kind: "failed" as const, error };
              },
            );
            if (!remote) startClosureMonitor();
            const first = await Promise.race([session, timeout.promise, observedClosure.promise]);
            if (first.kind === "closed" || first.kind === "timeout") {
              diagnosticOutcome = first.kind;
              pollingAborter.abort();
              reviewAborter.abort(
                new DOMException(
                  first.kind === "closed" ? "pull request closed or merged" : "review session stale",
                  "AbortError",
                ),
              );
              const ended = await session;
              if (ended.kind === "failed" && isNativeDrainUnresolved(ended.error)) throw ended.error;
              if (jobSignal?.aborted) throw jobSignal.reason;
              // The review is aborted, so the reads allowed past it are bound to
              // the worker shutdown signal and a hard budget: they never start
              // after a shutdown and cannot hold the worktree past that budget.
              // The closure probe and the ended-pull-request snapshot read get
              // separate budgets so the probe cannot consume the snapshot's.
              const terminalSnapshotGateway = (): GhGateway =>
                boundGateway(
                  AbortSignal.any([
                    ...(jobSignal === undefined ? [] : [jobSignal]),
                    AbortSignal.timeout(TERMINAL_SNAPSHOT_BUDGET_MS),
                  ]),
                  onUndrained,
                  gatewayRunner,
                );
              if (first.kind === "closed") {
                if (!jobSignal?.aborted)
                  await recordEndedPullRequest(
                    terminalSnapshotGateway(),
                    repository,
                    job.pullRequestNumber,
                    first.pullRequest,
                    first.observedAt,
                  );
                return detailFailure("pull_request_closed", "Pull request was closed or merged.", "stale_request");
              }
              const terminalProbe = boundGateway(
                AbortSignal.any([
                  ...(jobSignal === undefined ? [] : [jobSignal]),
                  AbortSignal.timeout(TERMINAL_CLOSURE_PROBE_MS),
                ]),
                onUndrained,
                gatewayRunner,
              );
              // Closure the poll observed OPEN is caught here rather than by an
              // unbounded post-abort `gh pr view`.
              const afterTimeoutObservedAt = new Date().toISOString();
              const afterTimeout = await terminalProbe.getPullRequest(reviewRef).catch(() => undefined);
              if (afterTimeout !== undefined && afterTimeout.state !== "OPEN") {
                if (!jobSignal?.aborted)
                  await recordEndedPullRequest(
                    terminalSnapshotGateway(),
                    repository,
                    job.pullRequestNumber,
                    afterTimeout,
                    afterTimeoutObservedAt,
                  );
                return detailFailure("pull_request_closed", "Pull request was closed or merged.", "stale_request");
              }
              const detail = {
                phase: "controller",
                code: "review_session_stale",
                reason: `Review session exceeded its ${reviewDeadlineMinutes} minute deadline.`,
                ...(timeoutProgressReason === undefined ? {} : { progressReason: timeoutProgressReason }),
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
            pollingAborter.abort();
            // Only a review process that ran and exited non-zero, or overran its
            // output budget, is retried; a refusal before it started (checkout
            // customization, sandbox or provider configuration) is not one a new
            // run can fix.
            const failedSession = (error: unknown): import("../workers/scheduler.js").ReviewExecution => {
              if (error instanceof RemoteReviewOutcomeError && !reviewAborter.signal.aborted) {
                const outcome = error.outcome;
                if (outcome.kind === "environment_fault") throw new RemoteReviewEnvironmentError(outcome.reason);
                if (
                  outcome.kind === "analysis_process_failed" ||
                  outcome.kind === "controller_rejected_analysis" ||
                  outcome.kind === "authorization_expired"
                )
                  return deferredAnalysis(error);
                if (outcome.kind === "pr_checkout_rejected")
                  return detailFailure("pr_checkout_rejected", outcome.reason, "runtime_failure");
                const detail = { phase: "controller", code: "checkout_policy_blocked" } as const;
                return {
                  detail,
                  checkoutPolicyNoticePublisher,
                  completion: {
                    ...executionCompletion(job, "blocked", detail.code, detail, "none", "controller"),
                    detail,
                    checkoutPolicyBlock: outcome.checkoutPolicyBlock,
                  },
                };
              }
              if (error instanceof CheckoutPolicyBlockedError && !reviewAborter.signal.aborted) {
                const detail = { phase: "controller", code: "checkout_policy_blocked" } as const;
                diagnosticOutcome = "blocked";
                return {
                  detail,
                  checkoutPolicyNoticePublisher,
                  completion: {
                    ...executionCompletion(job, "blocked", detail.code, detail, "none", "controller"),
                    detail,
                    checkoutPolicyBlock: error.checkoutPolicyBlock,
                  },
                };
              }
              const ran =
                error instanceof GjcReviewSessionExitError ||
                (error instanceof CommandExecutionError && error.kind !== "timeout");
              if (!ran || reviewAborter.signal.aborted) throw error;
              diagnosticError = error;
              return deferredAnalysis(error);
            };
            if (first.kind === "failed" && isNativeDrainUnresolved(first.error)) throw first.error;
            if (first.kind === "ended" || first.kind === "failed") {
              if (jobSignal?.aborted) throw jobSignal.reason;
              // A failed session reports its own error, never a read after it.
              // After a finished analysis a GitHub read failure defers the
              // review: the analysis is not sealed yet, so the next run
              // analyses again, but the review is not failed.
              let current: Awaited<ReturnType<GhGateway["getPullRequest"]>> | undefined;
              let currentObservedAt: string | undefined;
              try {
                currentObservedAt = new Date().toISOString();
                current = await gateway.getPullRequest(reviewRef);
              } catch (error) {
                if (first.kind === "failed") return failedSession(first.error);
                const deferred = deferredGitHubRead(error);
                if (deferred !== undefined) return deferred;
                throw error;
              }
              if (current.state !== "OPEN") {
                diagnosticOutcome = "closed";
                await recordEndedPullRequest(gateway, repository, job.pullRequestNumber, current, currentObservedAt);
                return detailFailure("pull_request_closed", "Pull request was closed or merged.", "stale_request");
              }
            }
            if (first.kind === "failed") {
              if (jobSignal?.aborted) throw jobSignal.reason;
              return failedSession(first.error);
            }
            if (first.kind !== "ended") throw new Error("review analysis monitor ended unexpectedly");
            reviewAborter.signal.throwIfAborted();
            let publisher: Awaited<ReturnType<GhGateway["verifyUser"]>>;
            try {
              publisher = await gateway.verifyUser(credential.login);
            } catch (error) {
              reviewAborter.signal.throwIfAborted();
              const deferred = deferredGitHubRead(error);
              if (deferred !== undefined) return deferred;
              const detail = {
                phase: "publication",
                code: "publication_prepost_transient",
                error: (error instanceof Error ? error.message : String(error))
                  .replace(/[\u0000-\u001F\u007F]/g, " ")
                  .trim()
                  .slice(0, 2_000),
              } as const;
              diagnosticOutcome = "deferred";
              return {
                detail,
                completion: executionCompletion(job, "runtime_failure", detail.code, detail, "defer", "publication"),
              };
            }
            if (publisher.id !== viewer.id)
              return detailFailure("request_not_active", "Authenticated publishing account changed.", "stale_request");
            try {
              return await analyzedPayload(first.result.stdout, remoteEvidence?.gitDir ?? worktree!.path);
            } catch (error) {
              if (reviewAborter.signal.aborted || error instanceof RemoteReviewEnvironmentError) throw error;
              diagnosticError = error;
              return deferredAnalysis(error);
            }
          };
          // Parsing, citation validation and rendering of a finished session's
          // result: any failure here is the analysis's, never publication's.
          const analyzedPayload = async (stdout: string, reviewWorktreePath: string) => {
            diagnostics?.stage("parse");
            const parsedAnalysis = parseNativeReviewAnalysis(stdout, job.headSha, job.baseSha);
            if (remoteResult !== undefined && remoteEvidence !== undefined) {
              const { headSha, baseSha, mergeBaseSha } = remoteEvidence.graph;
              if (
                remoteResult.sourceDigest !== sha256Hex(canonicalizeJson({ headSha, baseSha, mergeBaseSha })) ||
                remoteResult.synthesisDigest !== nativeAnalysisDigest(parsedAnalysis)
              )
                throw new RemoteReviewEnvironmentError(
                  "Remote analysis provenance does not match immutable source or synthesis",
                );
            }
            diagnostics?.stage("citations");
            const readEvidence = async (selection: readonly string[]) => {
              reviewAborter.signal.throwIfAborted();
              const result = await worktreeRunner({
                command: process.execPath,
                args: [
                  // The cwd is the reviewed checkout and this helper is not sandboxed.
                  ...BUN_UNTRUSTED_CWD_ARGS,
                  fileURLToPath(new URL("./git-evidence-process.ts", import.meta.url)),
                  ...(remote ? ["--git-dir", remoteEvidence!.gitDir] : []),
                  ...selection,
                ],
                cwd: reviewWorktreePath,
                env: {
                  PATH: environment.PATH ?? process.env.PATH,
                  GIT_CONFIG_NOSYSTEM: "1",
                  GIT_CONFIG_SYSTEM: "/dev/null",
                  GIT_CONFIG_GLOBAL: "/dev/null",
                  GIT_TERMINAL_PROMPT: "0",
                },
                signal: reviewAborter.signal,
                maxStdoutBytes: 1_048_576,
                maxStderrBytes: 8_192,
                truncateOutput: false,
                timeoutMs: 30_000,
              });
              if (result.exitCode !== 0 || result.stdoutBytes === undefined)
                throw new Error("Unable to read immutable finding evidence bytes");
              return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdoutBytes);
            };
            let evidenceReadFailed = false;
            const checkedEvidence = (selection: readonly string[]) =>
              readEvidence(selection).catch((error: unknown) => {
                evidenceReadFailed = true;
                throw error;
              });
            const rejectCompletedDelivery = async (): Promise<void> => {
              if (remoteDelivery === undefined || reviewAborter.signal.aborted) return;
              const rejected = remoteDelivery;
              try {
                // Keep the durable negative receipt but let the deadline abort
                // the ACK wait, matching the positive acknowledgement path.
                await untilAborted(reviewAborter.signal, () => options.remoteReviewCompute!.reject(rejected));
              } catch {
                // A lost ACK is replayable from the durable negative receipt.
                reviewAborter.signal.throwIfAborted();
              }
            };
            const analysis = await validateNativeReviewEvidence(
              parsedAnalysis,
              (revision, path, startLine, endLine) =>
                checkedEvidence([revision, path, String(startLine), String(endLine)]),
              (revision, path) => checkedEvidence([revision, path]),
            ).catch(async (error: unknown) => {
              // Only a definitive comparison against successfully read immutable
              // evidence rejects a completed delivery. Read failures and aborts
              // cannot grant nonpublishing retirement authority.
              if (!evidenceReadFailed && !reviewAborter.signal.aborted) await rejectCompletedDelivery();
              throw error;
            });
            const verifiedMergeBaseSha = remote ? remoteEvidence?.graph.mergeBaseSha : worktree?.mergeBaseSha;
            if (
              typeof repository.id !== "string" ||
              !repository.id.trim() ||
              typeof verifiedMergeBaseSha !== "string" ||
              !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(verifiedMergeBaseSha)
            )
              throw new TypeError("Verified attribution metadata is unavailable");
            const findingWitnesses = analysis.findings.map(({ evidence, attribution, hostConfirmation }) => ({
              evidence,
              attribution,
              ...(hostConfirmation === undefined ? {} : { hostConfirmation }),
            }));
            if (findingWitnesses.length > 0) {
              const context = {
                cwd: reviewWorktreePath,
                repositoryId: repository.id,
                headSha: job.headSha,
                baseSha: job.baseSha,
                mergeBaseSha: verifiedMergeBaseSha,
                signal: reviewAborter.signal,
              };
              let decisions: readonly AttributionDecision[];
              try {
                const validate = options.seams?.validateAttributions;
                decisions =
                  validate === undefined
                    ? await validateTerminalAttributions(context, findingWitnesses, {
                        budget: REVIEW_ATTRIBUTION_BUDGET,
                      })
                    : await validate(context, findingWitnesses);
              } catch (error) {
                // Cancellation, budget and snapshot failures prove no finding
                // mismatch and cannot grant remote reject authority.
                throw error;
              }
              if (decisions.length !== findingWitnesses.length)
                throw new TypeError("Attribution validation did not classify every surviving finding");
              // A cancelled check proves no mismatch; never reject a completed
              // delivery on it. Mechanical evidence revalidation failures stay
              // ordinary unproven decisions and do reject a remote delivery.
              if (reviewAborter.signal.aborted) reviewAborter.signal.throwIfAborted();
              if (decisions.some((decision) => decision.reason === "cancelled")) {
                reviewAborter.signal.throwIfAborted();
                throw new Error("Attribution validation was cancelled");
              }
              const mismatches = decisions.flatMap((decision, findingIndex) =>
                decision.kind === "introduced_or_worsened" ? [] : [{ findingIndex, attribution: decision.kind }],
              );
              if (mismatches.length > 0) {
                await rejectCompletedDelivery();
                throw new TypeError(
                  `Finding attribution does not match the admitted immutable source: ${JSON.stringify({ mismatches })}`,
                );
              }
            }
            const sourceSnapshotDigest = sha256Hex(
              canonicalizeJson({
                headSha: job.headSha,
                baseSha: job.baseSha,
                description: coherent.description as unknown as JsonValue,
                checks: coherent.checks as unknown as JsonValue,
              }),
            );
            const acceptedSynthesisDigest = nativeAnalysisDigest(analysis);
            const identity = { ...identityBase, verdict: analysis.verdict };
            const publicationMarker = publicationMarkerV2(identity);
            diagnostics?.stage("render");
            const body = renderNativeReview(
              analysis,
              sourceSnapshotDigest,
              publicationMarker,
              coherent.checks.map(({ name, state, bucket, link }) => ({ name, state, bucket, link })),
            );
            return {
              kind: "payload" as const,
              verdict: analysis.verdict,
              body,
              sourceSnapshotDigest,
              acceptedSynthesisDigest,
            };
          };
          const prepared = await preparePayload();
          if (!("kind" in prepared)) return prepared;
          reviewAborter.signal.throwIfAborted();
          const { verdict, body, sourceSnapshotDigest, acceptedSynthesisDigest } = prepared;
          diagnostics?.stage("publication");
          const identity: PublicationIntentV2Identity = { ...identityBase, verdict };
          const publicationMarker = publicationMarkerV2(identity);
          if (remoteDelivery !== undefined) {
            const seal = options.repositories.materializePublicationIntentV2({
              ...identity,
              body,
              publisherUserId: viewer.id!,
              publisherLogin: viewer.login,
              publisherHost: identityHost,
              sourceSnapshotDigest,
              acceptedSynthesisDigest,
              nativeAuthority: {
                jobId: job.id,
                jobClaimToken: job.claimToken,
                sourceSnapshotDigest,
                acceptedSynthesisDigest,
                bodyDigest: publicationBodyDigestV2(body),
              },
            });
            reviewAborter.signal.throwIfAborted();
            if (
              options.repositories.readSealedNativePublicationV2({
                ...identityBase,
                jobId: job.id,
                jobClaimToken: job.claimToken,
              }) === null ||
              !options.repositories.acceptComputeResult({
                claimToken: job.claimToken,
                environmentId: remoteDelivery.environmentId,
                agentIncarnation: remoteDelivery.agentIncarnation,
                descriptorDigest: remoteDelivery.descriptorDigest,
                resultDigest: remoteDelivery.resultDigest,
                sealIdentityDigest: seal.identityDigest,
              })
            )
              throw new Error("Remote result acceptance lost its live claim or durable publication seal");
            // Transport failure after this point must recover the existing seal,
            // never run compute again or overwrite the accepted result receipt.
            try {
              await untilAborted(reviewAborter.signal, () => options.remoteReviewCompute!.acknowledge(remoteDelivery!));
            } catch {
              reviewAborter.signal.throwIfAborted();
              const detail = {
                phase: "publication",
                code: "publication_prepost_transient",
                reason: "Accepted remote result acknowledgement awaits reconnection.",
              } as const;
              return {
                detail,
                completion: executionCompletion(job, "runtime_failure", detail.code, detail, "defer", "publication"),
              };
            }
          }
          let disposition: Extract<PublicationOutcome, { kind: "stale" }>["code"] | undefined;
          let commentReason: "self_authored" | "not_requested" | undefined;
          // The preflight reads through the review's bound gateway: an in-flight
          // read is terminated and drained on deadline/shutdown/closed, and one
          // attempted afterwards never spawns a `gh` child.
          const readPreflight = async (): Promise<{ commentReason: typeof commentReason } | undefined> => {
            reviewAborter.signal.throwIfAborted();
            const authenticated = await gateway.verifyUser(credential.login);
            const liveConfig =
              options.configPath === undefined ? options.config : await loadConfigFile(options.configPath);
            const liveRepository = options.repositories.getRepository(repository.id);
            const liveHost = configuredGitHubHost(liveConfig) ?? "github.com";
            const reject = (code: NonNullable<typeof disposition>): undefined => {
              disposition = code;
              return undefined;
            };
            if (viewer.id === undefined || authenticated.id !== viewer.id) return reject("request_not_active");
            if (
              !liveRepository ||
              liveHost !== identityHost ||
              liveRepository.githubHost !== liveHost ||
              liveRepository.reviewConfigId !== job.reviewConfigId
            )
              return reject("review_config_changed");
            if (gjcReviewPolicyDigest() !== job.policyDigest || liveRepository.policyDigest !== job.policyDigest)
              return reject("controller_policy_changed");
            // Assignment and head come from the same, latest authenticated PR
            // view; only the account's own review history is read after it,
            // and only to choose the event of a review not requested. The review
            // stays the analysis of the head it claimed: a description edit or a
            // CI change on that head since the claim does not refuse it.
            const targetObservedAt = new Date().toISOString();
            const target = await gateway.getPullRequest(reviewRef);
            if (target.headRefOid.toLowerCase() !== job.headSha.toLowerCase()) return reject("head_changed");
            if (target.baseRefOid.toLowerCase() !== job.baseSha.toLowerCase()) return reject("base_changed");
            if (target.state !== "OPEN") {
              await recordEndedPullRequest(gateway, repository, job.pullRequestNumber, target, targetObservedAt);
              return reject("pull_request_closed");
            }
            if (target.isDraft && job.requestAuthority !== "manual") return reject("pull_request_draft");
            if (job.requestAuthority === "auto_self" && !matchesAutoPrincipal(target, authenticated))
              return reject("request_not_active");
            if (
              job.requestAuthority !== "manual" &&
              job.requestAuthority !== "auto_self" &&
              options.repositories.hasEffectiveFormalReview(
                repository.id,
                job.pullRequestNumber,
                job.headSha,
                job.requestEpoch,
              )
            )
              return reject("request_not_active");
            if (target.authorLogin.toLowerCase() !== coherent.pullRequest.authorLogin.toLowerCase())
              return reject("request_not_active");
            const finalRepository = options.repositories.getRepository(repository.id);
            if (!finalRepository || finalRepository.reviewConfigId !== job.reviewConfigId)
              return reject("review_config_changed");
            if (finalRepository.policyDigest !== job.policyDigest || gjcReviewPolicyDigest() !== job.policyDigest)
              return reject("controller_policy_changed");
            const login = authenticated.login.toLowerCase();
            const currentSelf = target.authorLogin.toLowerCase() === login;
            // Remote completion may arrive after admission while analysis is
            // running. Retain it through the same provenance API used by
            // discovery; the native fence still rechecks local coverage.
            if (
              job.requestAuthority === "auto_self" &&
              (await verifyHeadCommentCompletion(gateway, finalRepository, job.pullRequestNumber, job.headSha))
            )
              return reject("request_not_active");
            reviewAborter.signal.throwIfAborted();
            if (currentSelf) return { commentReason: "self_authored" };
            if (target.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === login))
              return { commentReason: undefined };
            // GitHub blocks on the account's latest non-COMMENTED review when
            // it is CHANGES_REQUESTED; a COMMENT never clears it, and once that
            // review is dismissed an older block does not come back. While the
            // block stands, a review that was not requested is formal too, so
            // its verdict replaces the block.
            const ownBlock =
              newestReviewOccurrence(
                (await gateway.getPullRequestReviews!(reviewRef)).filter(
                  (review) =>
                    review.login?.toLowerCase() === login &&
                    ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state),
                ),
              )?.state === "CHANGES_REQUESTED";
            reviewAborter.signal.throwIfAborted();
            return { commentReason: ownBlock ? undefined : "not_requested" };
          };
          const preflight = () => untilAborted(reviewAborter.signal, readPreflight);
          const outcome = await publishReview(verdict, {
            repositories: options.repositories,
            gateway,
            ...(viewer.id === undefined ? {} : { publisherUserId: viewer.id }),
            publisherLogin: viewer.login,
            ...(credential.login === undefined ? {} : { publisherLoginPin: credential.login }),
            publisherHost: host ?? "github.com",
            pr: { ...reviewRef, headSha: job.headSha },
            body,
            ...identity,
            channel: "review",
            descriptionIdentity,
            sourceSnapshotDigest,
            acceptedSynthesisDigest,
            nativeAuthority: {
              jobId: job.id,
              jobClaimToken: job.claimToken,
              sourceSnapshotDigest,
              acceptedSynthesisDigest,
              bodyDigest: publicationBodyDigestV2(body),
            },
            jobId: job.id,
            jobClaimToken: job.claimToken,
            allowCommentTarget: true,
            isCurrent: async () => (await preflight()) !== undefined,
            currentDisposition: async () => disposition,
            verifyMutationTarget: async (): Promise<MutationTarget> => {
              const current = await preflight().catch((error: unknown) => {
                if (error instanceof DOMException && error.name === "AbortError") throw error;
                throw new PublicationFailure("preflight", "Unable to verify live publication state", { cause: error });
              });
              if (current === undefined) {
                const reasons = {
                  head_changed: "head changed",
                  base_changed: "base changed",
                  request_not_active: "request no longer active",
                  pull_request_closed: "pull request closed",
                  pull_request_draft: "pull request is a draft",
                  review_config_changed: "configuration changed",
                  controller_policy_changed: "policy changed",
                  publication_marker_absent: "request no longer active",
                  publication_authority_mismatch: "request no longer active",
                };
                throw new PublicationFailure("preflight", reasons[disposition ?? "request_not_active"]);
              }
              commentReason = current.commentReason;
              return commentReason === undefined ? "formal_review" : "pr_comment";
            },
            mutationAllowed: () => {
              if (reviewAborter.signal.aborted) return false;
              if (publicationDeadlinePerfNow !== undefined && performance.now() >= publicationDeadlinePerfNow) {
                // A synchronous lock wait can cross the deadline before its timer runs.
                expirePostResult();
                return false;
              }
              return true;
            },
          });
          const outcomeCode = outcome.kind === "stale" ? (disposition ?? outcome.code) : outcome.code;
          if (outcome.kind === "stale" && disposition === "head_changed") await admitLatestHead();
          const detail = {
            phase: "publication",
            code: outcomeCode,
            preset,
            publicationMode: commentReason === undefined ? "formal_review" : "comment_review",
            ...(commentReason === undefined ? {} : { commentReason }),
            pullRequestUrl,
            admittedHeadSha: job.headSha,
            reviewHeadSha: job.headSha,
            baseSha: job.baseSha,
            marker: publicationMarker,
            sourceSnapshotDigest,
            acceptedSynthesisDigest,
            outcome: outcome.detail ?? null,
          } as const;
          if (outcome.kind === "published") {
            diagnosticOutcome = "completed";
            return {
              detail,
              completion: executionCompletion(
                job,
                "completed_publication",
                outcome.code,
                detail,
                "none",
                "publication",
              ),
            };
          }
          if (outcome.kind === "ambiguous" || outcome.kind === "duplicate")
            return {
              detail,
              completion: executionCompletion(
                job,
                outcome.kind === "ambiguous" ? "publication_reconciliation" : "publication_duplicate",
                outcome.code,
                detail,
                "publication",
                "publication",
              ),
            };
          if (jobSignal?.aborted) throw jobSignal.reason;
          if (timedOut)
            return {
              detail,
              completion: executionCompletion(
                job,
                "runtime_failure",
                "review_session_stale",
                detail,
                "defer",
                "controller",
                // The post-result deadline keeps the same bounded defer as
                // other deadline overruns, even after publication preflight.
                new Date(Date.now() + 60_000).toISOString(),
              ),
            };
          if (outcome.kind === "deferred") {
            diagnosticOutcome = "deferred";
            return {
              detail,
              completion: executionCompletion(
                job,
                "runtime_failure",
                outcome.code,
                detail,
                "defer",
                "publication",
                outcome.retryNotBefore,
              ),
            };
          }
          const kind =
            outcomeCode === "head_changed"
              ? "stale_head"
              : outcomeCode === "base_changed"
                ? "stale_base"
                : outcomeCode === "review_config_changed" || outcomeCode === "controller_policy_changed"
                  ? "stale_policy"
                  : "stale_request";
          return {
            detail,
            completion: executionCompletion(job, kind, outcomeCode, detail, "none", "publication"),
          };
        } catch (error) {
          diagnosticError = error;
          if (isNativeDrainUnresolved(error)) throw error;
          if (jobSignal?.aborted) diagnosticOutcome = "cancelled";
          else if (timedOut) diagnosticOutcome = "timeout";
          if (jobSignal?.aborted) throw jobSignal.reason;
          if (timedOut) {
            const detail = {
              code: "review_session_stale",
              reason: "Review execution exceeded its deadline.",
              ...(timeoutProgressReason === undefined ? {} : { progressReason: timeoutProgressReason }),
              preset,
            };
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
          throw error;
        } finally {
          stopAdmissionRetry();
          localExecutionBudget?.cancel();
          localProgressCheck = undefined;
          clearTimeout(timeoutTimer);
          clearTimeout(postResultTimer);
          clearTimeout(remotePreparationTimer);
          pollingAborter.abort();
          jobSignal?.removeEventListener("abort", abortReview);
        }
      } catch (error) {
        diagnosticError ??= error;
        // Cancellation ends authority; it does not prove the native cache writer drained.
        if (isNativeDrainUnresolved(error)) throw error;
        if (jobSignal?.aborted) {
          diagnosticOutcome = "cancelled";
          throw jobSignal.reason;
        }
        if (sealed === null && isRepositoryCacheHeld(error)) {
          // The cache is held by another attempt's unresolved writer. This run
          // owns no drain, so it waits without spending its attempt budget or
          // announcing a failure; only the holder is terminal.
          diagnosticOutcome = "deferred";
          diagnosticError = undefined;
          const detail = {
            phase: "controller",
            code: error.code,
            reason: error.message,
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
        // Before dispatch the scheduler retries the preparation itself. A
        // dispatched review whose evidence failed is deferred, never published.
        if (preparationDispatched && remoteEvidenceFailure !== undefined && error === remoteEvidenceFailure) {
          diagnosticOutcome = "deferred";
          const fetchFailed = error instanceof RemoteReviewSourceFetchError;
          const detail = {
            phase: "controller",
            code: fetchFailed ? "github_unavailable" : "controller_preparation_failed",
            error: error instanceof Error ? error.message : String(error),
            preset,
          } as const;
          return {
            detail,
            completion: executionCompletion(job, "runtime_failure", detail.code, detail, "defer", "controller"),
          };
        }
        throw error;
      } finally {
        try {
          // All model processes have drained before final metadata is retained.
          // A persistence failure refuses checkout deletion instead of losing evidence.
          diagnostics?.finish(diagnosticOutcome, diagnosticError);
          if (options.seams?.createWorktree !== undefined && worktree !== undefined) {
            const cleanup = (worktree as { readonly cleanup?: () => Promise<void> }).cleanup;
            if (cleanup) await cleanup();
          } else if (!remote && sealed === null) {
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
          try {
            if (remoteEvidence !== undefined && remotePolicyEvidenceDrained) {
              await releaseRepositoryEvidence({
                workspaceRoot,
                host: identityHost,
                repository,
                attemptId,
                generationId: remoteEvidence.generationId,
              });
            }
          } catch {
            new StructuredLogger().error("remote review evidence cleanup failed", {
              component: "review_evidence_cleanup",
            });
          }
          jobSignal?.removeEventListener("abort", abortReview);
          activeWorktreeNames.delete(worktreeName);
        }
      }
    };
    const settlePendingLocal = (claimToken: string): void => {
      const settle = pendingLocalSettlements.get(claimToken);
      if (!settle) return;
      try {
        settle();
        pendingLocalSettlements.delete(claimToken);
        failedLocalSettlements.delete(claimToken);
      } catch (error) {
        failedLocalSettlements.add(claimToken);
        throw error;
      }
    };
    const settleNeverStartedReview = (
      job: import("../storage/repositories.js").ReviewJob,
      localExecutionRegistered: boolean,
    ): void => {
      if (job.environmentId !== "local" || !job.claimToken || !localExecutionRegistered) return;
      // Only the dispatcher that has not invoked a producer can attest this.
      const claimToken = job.claimToken;
      const settle = () => {
        options.repositories.closeNeverStartedLocalReview(job.id, claimToken);
      };
      pendingLocalSettlements.set(claimToken, settle);
      settlePendingLocal(claimToken);
    };
    return {
      rateLimitGate: startupGate,
      isWorktreeReclaimable: (name: string) => !activeWorktreeNames.has(name),
      async stopReviewRuntime(): Promise<void> {
        for (const aborter of activeJobAborters.values())
          aborter.abort(new DOMException(REVIEW_WORKER_SHUTDOWN, "AbortError"));
      },
      abortReviewJob(claimToken, reason): void {
        activeJobAborters.get(claimToken)?.abort(new DOMException(reason, "AbortError"));
      },
      settleNeverStartedReview,
      isLocalExecutionDrained(job): boolean {
        return (
          job.claimToken !== undefined && options.repositories.isLocalCommandCustodyDrained(job.id, job.claimToken)
        );
      },
      beforeReviewDefer(job): void {
        if (job.claimToken) pendingLocalSettlements.get(job.claimToken)?.();
      },
      afterReviewSettlement(job): void {
        if (!job.claimToken) return;
        settlePendingLocal(job.claimToken);
      },
      retryLocalSettlements(): void {
        // Only callbacks that failed after disposition (or an exact pre-entry
        // no-launch closure) are eligible; prepared/running attempts are not.
        let failure: unknown;
        for (const claimToken of failedLocalSettlements) {
          try {
            settlePendingLocal(claimToken);
          } catch (error) {
            failure ??= error;
          }
        }
        if (failure !== undefined) throw failure;
      },
      executeReview: async (job, localExecutionRegistered = false) => {
        // Keyed by the claim, not the job: the same job claimed again while
        // its previous run drains is a different run with its own abort.
        if (!job.claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
        const claimToken = job.claimToken;
        const reviewAborter = new AbortController();
        let localExecutionStarted = false;
        let localProducerStarted = false;
        let localNoResult = false;
        let localUnknownResult = false;
        let localResultRecorded = false;
        let retryEmptyClosure = false;
        const closeEmptyHandoff = () => {
          // Keep the observed disposition across a failed write. A normal CAS
          // miss is not permission to replace a different terminal outcome.
          retryEmptyClosure = true;
          const closed = options.repositories.closeLocalResultNoResult(job.id, claimToken);
          retryEmptyClosure = false;
          return closed;
        };
        let undrained: UndrainedCommandError | undefined;
        const recordUndrained = (error: UndrainedCommandError) => {
          undrained ??= error;
        };
        const trackGateway =
          job.environmentId === "local" &&
          options.seams?.gateway === undefined &&
          options.executionDatabasePath !== undefined &&
          isSupervisedCommandRunner(runner);
        const registerGateway = trackGateway || (job.environmentId === "local" && options.seams?.gateway !== undefined);
        if (
          registerGateway &&
          !localExecutionRegistered &&
          !options.repositories.registerLocalCommandCustody(job.id, claimToken)
        )
          throw new Error("Could not register exact local command custody");
        const trackResult =
          registerGateway &&
          !job.publicationOnly &&
          options.seams?.createWorktree === undefined &&
          options.seams?.runReviewSession === undefined;
        if (trackResult && !options.repositories.openLocalResultHandoff(job.id, claimToken)) {
          settleNeverStartedReview(job, localExecutionRegistered);
          throw new Error("Could not register exact local result handoff");
        }
        let gatewayClosed = false;
        const closeGateway = () => {
          if (registerGateway && !gatewayClosed) {
            if (!options.repositories.closeLocalCommandCustody(job.id, claimToken))
              throw new Error("Could not close exact local command custody");
            gatewayClosed = true;
          }
        };
        const gatewayOperations = new Set<Promise<unknown>>();
        const gatewayRunner: CommandRunner = !trackGateway
          ? runner
          : (request) => {
              const operation = (async () => {
                const executionId = options.repositories.beginLocalCommandCustody(job.id, claimToken);
                try {
                  return await runner({
                    ...request,
                    executionCustody: {
                      databasePath: options.executionDatabasePath!,
                      executionId,
                      gatewayClaimToken: claimToken,
                    },
                  });
                } catch (error) {
                  if (error instanceof UndrainedCommandError) recordUndrained(error);
                  if (
                    error instanceof CommandNotStartedError &&
                    !options.repositories.drainLocalCommandCustody(executionId)
                  )
                    throw new Error("Local command pre-launch proof lost its exact execution fence", { cause: error });
                  throw error;
                }
              })();
              gatewayOperations.add(operation);
              void operation.finally(() => gatewayOperations.delete(operation)).catch(() => {});
              return operation;
            };
        const finishGateway = async () => {
          closeGateway();
          await Promise.allSettled([...gatewayOperations]);
        };
        const settleLocal = (resultObserved: boolean, retireDrainedResult = false) => {
          if (job.environmentId !== "local") return;
          const item = options.repositories.getCheckingEnvironmentRequeue(claimToken);
          if (!item) return;
          const repository = options.repositories.getRepository(job.repositoryId);
          if (!repository) return;
          const identity = {
            jobId: job.id,
            claimToken,
            resultObserved,
            workspaceRoot,
            checkoutName: controllerWorktreeName({
              repository: { owner: repository.owner, name: repository.name },
              pullRequestNumber: job.pullRequestNumber,
              attemptId: claimToken,
            }),
          };
          if (!localExecutionStarted) {
            options.repositories.settleEnvironmentRequeue(
              item.operationId,
              item,
              { kind: "local_not_started", ...identity },
              { recoverWithoutValidator: false, retireDrainedResult },
            );
            return;
          }
          if (options.seams?.createWorktree !== undefined || options.seams?.runReviewSession !== undefined) return;
          options.repositories.settleEnvironmentRequeue(
            item.operationId,
            item,
            { kind: "local_supervisor_drained", ...identity },
            { recoverWithoutValidator: false, retireDrainedResult },
          );
        };
        activeJobAborters.set(claimToken, reviewAborter);
        const deadline = job.preparationDeadline === undefined ? undefined : Date.parse(job.preparationDeadline);
        const stage = (stage: string): void => {
          if (deadline === undefined) return;
          new StructuredLogger().info("controller review preparation", {
            component: "remote-review",
            jobId: job.id,
            attemptId: claimToken,
            stage,
            remainingMs: Math.max(0, deadline - Date.now()),
          });
        };
        const preparationTimer =
          deadline === undefined
            ? undefined
            : setTimeout(
                () => {
                  reviewAborter.abort(new DOMException("controller_preparation_timeout", "TimeoutError"));
                },
                Math.max(0, deadline - Date.now()),
              );
        const cancelled = () =>
          stage(reviewAborter.signal.reason?.name === "TimeoutError" ? "deadline" : "claim_cancelled");
        reviewAborter.signal.addEventListener("abort", cancelled, { once: true });
        const endPreparation = () => {
          clearTimeout(preparationTimer);
          reviewAborter.signal.removeEventListener("abort", cancelled);
        };
        stage("claim");
        stage("admission");
        try {
          const result = await (async () => {
            if (viewer.id === undefined) {
              const detail = {
                phase: "controller",
                code: "github_identity_unavailable",
                reason: "A fresh authenticated GitHub account ID is required after rate-limited startup.",
              } as const;
              const deferred = () => {
                const retryAt = startupGate.blockedUntil() ?? Date.now() + 60_000;
                return {
                  detail,
                  completion: executionCompletion(
                    job,
                    "runtime_failure",
                    detail.code,
                    detail,
                    "defer",
                    "controller",
                    new Date(retryAt).toISOString(),
                  ),
                };
              };
              if (startupGate.isBlocked()) return deferred();
              try {
                // Recovery is part of the review path: share the job signal so a
                // shutdown terminates this read instead of awaiting the child.
                const authenticated = await boundGateway(
                  reviewAborter.signal,
                  recordUndrained,
                  gatewayRunner,
                ).verifyUser(credential.login);
                reviewAborter.signal.throwIfAborted();
                if (authenticated.id === undefined || !/^[1-9][0-9]*$/.test(authenticated.id)) return deferred();
                // Another claim may have completed recovery while this read was pending.
                if (viewer.id !== undefined && authenticated.id !== viewer.id) {
                  const detail = {
                    phase: "controller",
                    code: "request_not_active",
                    reason: "Authenticated publishing account changed.",
                  } as const;
                  return {
                    detail,
                    completion: executionCompletion(job, "stale_request", detail.code, detail, "none", "controller"),
                  };
                }
                viewer = { id: authenticated.id, login: authenticated.login };
                options.repositories.recordGitHubIdentity(identityHost, viewer.login);
              } catch (error) {
                reviewAborter.signal.throwIfAborted();
                const classified = classifyGhError(error);
                if (!classified) throw error;
                if (!startupGate.isBlocked()) startupGate.recordBlocked(classified.kind, rateLimitDeadline(classified));
                return deferred();
              }
            }
            return await executeGjcReview(
              job,
              { ...viewer },
              stage,
              endPreparation,
              () => {
                localExecutionStarted = true;
              },
              () => {
                localProducerStarted = true;
              },
              () => {
                if (trackResult) {
                  if (!options.repositories.recordLocalResult(job.id, claimToken))
                    throw new Error("Local result handoff lost its exact attempt fence");
                  localResultRecorded = true;
                  return true;
                }
                return options.repositories.recordLocalResult(job.id, claimToken);
              },
              () => {
                localNoResult = true;
              },
              () => {
                localUnknownResult = true;
              },
              recordUndrained,
              gatewayRunner,
            );
          })();
          await finishGateway();
          if (undrained) throw undrained;
          // A normal disposition before model admission is also positive
          // no-result evidence once the exact gateway operations have drained.
          if (trackResult && (!localProducerStarted || localNoResult)) closeEmptyHandoff();
          return result;
        } catch (error) {
          if (error instanceof UndrainedCommandError) recordUndrained(error);
          await finishGateway();
          if (undrained) throw undrained;
          // Exception identity is not a result disposition. Only an explicit
          // producer/listener no-result closure may compete with result handoff;
          // storage independently verifies this attempt's physical drain.
          if (trackResult && localResultRecorded) settleLocal(true);
          else if (trackResult && (!localProducerStarted || localNoResult) && closeEmptyHandoff()) settleLocal(false);
          throw error;
        } finally {
          closeGateway();
          if (job.environmentId === "local" && !undrained)
            pendingLocalSettlements.set(claimToken, () => {
              // The storage CAS is inside the scheduler arbitration transaction
              // on deferral, so late confirmation cannot be lost to a prior read.
              if (retryEmptyClosure) closeEmptyHandoff();
              if (trackResult && localUnknownResult) options.repositories.closeLocalResultUnknown(job.id, claimToken);
              settleLocal(localResultRecorded, true);
            });
          endPreparation();
          activeJobAborters.delete(claimToken);
        }
      },
      diagnose: (diagnostic) =>
        new StructuredLogger().error("production review worker failed", boundedDiagnosticLogFields(diagnostic)),
    };
  };
  if (role === "review-worker") return createWorker();
  return {
    githubLogin: viewer.login,
    rateLimitGate: startupGate,
    conflictNoticesAwaitingRead(passStartedAt: string) {
      // No comment is written while the notice gate holds, so no head is read for one.
      return pullRequestNoticeGate.isBlocked() ? [] : conflictNoticesAwaitingRead(options.repositories, passStartedAt);
    },
    async processPullRequestNotices(
      signal: AbortSignal,
      passStartedAt: string,
      undecided: PullRequestNoticeUndecided,
    ): Promise<void> {
      if (signal.aborted || startupGate.isBlocked()) return;
      const gateway =
        options.seams?.gateway ??
        createGhGateway(
          credential,
          async (request) => {
            try {
              return await runner({ ...request, signal });
            } catch (error) {
              if (error instanceof CommandNotStartedError) throw error.cause;
              throw error;
            }
          },
          environment,
          pullRequestNoticeGate,
        );
      const { createIssueComment, updateIssueComment, listIssueComments } = gateway;
      if (!createIssueComment || !updateIssueComment || !listIssueComments) return;
      await processPullRequestNotices({
        repositories: options.repositories,
        gateway: {
          createIssueComment,
          updateIssueComment,
          listIssueComments,
          ...(gateway.rateLimitGate === undefined ? {} : { rateLimitGate: gateway.rateLimitGate }),
        },
        publisherUserId: async () => {
          await ensureSelfIdentity(boundGateway(signal));
          if (viewer.id === undefined) throw new Error("The GitHub USER id is not verified yet");
          return viewer.id;
        },
        signal,
        conflictReadSince: passStartedAt,
        undecided,
      });
    },
    async processCheckoutPolicyNotices(signal: AbortSignal): Promise<void> {
      if (signal.aborted || startupGate.isBlocked()) return;
      // Snapshot recovery first: a newly fenced/ambiguous delivery gets no
      // absence observation until a separate control pass obtains a new claim.
      const recovery = options.repositories.listCheckoutPolicyNoticeReconciliationCandidates(20);
      const pending = options.repositories.listPendingCheckoutPolicyNotices(20);
      const readGateway = boundGateway(signal);
      const read = async <T>(operation: () => Promise<T>): Promise<T> => {
        signal.throwIfAborted();
        try {
          const result = await operation();
          signal.throwIfAborted();
          return result;
        } catch (error) {
          const classified = classifyGhError(error);
          if (classified && !signal.aborted) startupGate.recordBlocked(classified.kind, rateLimitDeadline(classified));
          throw error;
        }
      };
      // Worker transports deliberately turn read failures into conservative
      // uncertainty. Observe rate limits at the gateway boundary before that.
      const noticeGateway: GhGateway = {
        ...readGateway,
        verifyUser: (login) => read(() => readGateway.verifyUser(login)),
        getPullRequest: (pr) => read(() => readGateway.getPullRequest(pr)),
        ...(readGateway.getPullRequestReviews === undefined
          ? {}
          : {
              getPullRequestReviews: (pr: Parameters<NonNullable<GhGateway["getPullRequestReviews"]>>[0]) =>
                read(() => readGateway.getPullRequestReviews!(pr)),
            }),
        ...(readGateway.getPullRequestReviewRequests === undefined
          ? {}
          : {
              getPullRequestReviewRequests: (
                pr: Parameters<NonNullable<GhGateway["getPullRequestReviewRequests"]>>[0],
              ) => read(() => readGateway.getPullRequestReviewRequests!(pr)),
            }),
        run: (args, stdin) => read(() => readGateway.run(args, stdin)),
      };
      const verifyAuthority = async (claim: CheckoutPolicyNoticeClaim): Promise<void> => {
        const revoke = (): never => {
          throw new CheckoutPolicyNoticeAuthorityRevokedError();
        };
        const local = async () => {
          signal.throwIfAborted();
          const currentConfig =
            options.configPath === undefined ? options.config : await loadConfigFile(options.configPath);
          signal.throwIfAborted();
          const current = options.repositories.getRepository(claim.identity.repositoryId);
          if (
            !current ||
            current.provider !== "github" ||
            (configuredGitHubHost(currentConfig) ?? "github.com") !== identityHost ||
            current.githubHost !== identityHost ||
            claim.identity.githubHost !== identityHost ||
            claim.publisherHost !== identityHost ||
            current.reviewConfigId !== claim.authority.reviewConfigId ||
            current.policyDigest !== claim.authority.policyDigest ||
            gjcReviewPolicyDigest() !== claim.authority.policyDigest
          )
            revoke();
          return current!;
        };
        const repository = await local();
        const authenticated = await noticeGateway.verifyUser();
        if (authenticated.id !== claim.publisherUserId) revoke();
        const pr = { owner: repository.owner, repo: repository.name, number: claim.identity.pullRequestNumber };
        const remote = (current: Awaited<ReturnType<GhGateway["getPullRequest"]>>) => {
          if (typeof current.title !== "string" || typeof current.body !== "string")
            throw new Error("Checkout policy notice description evidence is unavailable");
          const description = createDescriptionObservationV1({ title: current.title, body: current.body });
          if (
            current.state !== "OPEN" ||
            current.headRefOid.toLowerCase() !== claim.identity.headSha ||
            current.baseRefOid.toLowerCase() !== claim.identity.baseSha ||
            (current.isDraft && claim.authority.requestAuthority !== "manual") ||
            description.observedDescriptionDigest !== claim.authority.observedDescriptionDigest ||
            description.projection.projectionDigest !== claim.authority.projectionDigest
          )
            revoke();
          if (
            claim.authority.requestAuthority === "assignment" &&
            !current.requestedReviewers.some((login) => login.toLowerCase() === authenticated.login.toLowerCase())
          )
            revoke();
          if (
            claim.authority.requestAuthority === "auto_self" &&
            (current.authorLogin.toLowerCase() !== authenticated.login.toLowerCase() ||
              claim.authority.requestEpoch !==
                makeAutoSelfReviewEpoch({
                  host: identityHost,
                  userId: authenticated.id!,
                  repositoryId: repository.id,
                  pullRequestNumber: pr.number,
                  headSha: claim.identity.headSha,
                }))
          )
            revoke();
        };
        remote(await noticeGateway.getPullRequest(pr));
        if (claim.authority.requestAuthority === "assignment") {
          if (!noticeGateway.getPullRequestReviewRequests)
            throw new Error("Authenticated request timeline is unavailable");
          const requests = (await noticeGateway.getPullRequestReviewRequests(pr)).filter(
            (request) => request.login.toLowerCase() === authenticated.login.toLowerCase(),
          );
          if (requests.some((request) => !Number.isFinite(Date.parse(request.requestedAt))))
            throw new Error("Authenticated request timeline is ambiguous");
          const decision = resolveReviewRequestAuthority({
            repositoryIdentity: `${repository.owner}/${repository.name}`,
            viewerLogin: authenticated.login,
            pullRequestNumber: pr.number,
            headSha: claim.identity.headSha,
            requestedPullRequests: [
              {
                number: pr.number,
                headSha: claim.identity.headSha,
                baseSha: claim.identity.baseSha,
                requestedReviewers: [authenticated.login],
              },
            ],
            requests,
            reviews: [],
          });
          if (decision.kind !== "requested" || decision.requestEpoch !== claim.authority.requestEpoch) revoke();
        }
        if (!noticeGateway.getPullRequestReviews) throw new Error("Authenticated review history is unavailable");
        const reviews = await noticeGateway.getPullRequestReviews(pr);
        if (
          reviews.some(
            (review) =>
              review.commitId.toLowerCase() === claim.identity.headSha &&
              review.login?.toLowerCase() === authenticated.login.toLowerCase() &&
              (review.state === "APPROVED" ||
                review.state === "CHANGES_REQUESTED" ||
                isCommentReviewCompletion(review)),
          )
        )
          revoke();
        // Do not mutate normal review coverage while reading restored history.
        // Remote reads are not atomic: re-read the PR last, then check local
        // authority/signal immediately before the worker's synchronous fence.
        remote(await noticeGateway.getPullRequest(pr));
        await local();
        signal.throwIfAborted();
      };
      const retryAt = () => new Date(Math.max(Date.now() + 60_000, startupGate.blockedUntil() ?? 0)).toISOString();
      for (const notice of pending) {
        if (signal.aborted || startupGate.isBlocked()) break;
        await deliverCheckoutPolicyNotice({
          repositories: options.repositories,
          gateway: noticeGateway,
          notice,
          githubHost: identityHost,
          signal,
          verifyAuthority,
          retryAt,
        });
      }
      for (const notice of recovery) {
        if (signal.aborted || startupGate.isBlocked()) break;
        await reconcileCheckoutPolicyNotice({
          repositories: options.repositories,
          gateway: noticeGateway,
          notice,
          githubHost: identityHost,
          signal,
        });
      }
    },
    async reconcilePublications(): Promise<void> {
      if (startupGate.isBlocked()) return;
      let failure: unknown;
      for (const work of options.repositories.claimPublicationReconciliationWork(20)) {
        const expectedHost = host ?? "github.com";
        const repository = options.repositories.getRepository(work.repositoryId);
        if (repository === undefined) {
          options.repositories.applyPublicationReconciliationObservation({ ...work, observation: "INCONCLUSIVE" });
          continue;
        }
        if (
          work.publisherUserId === undefined ||
          work.publisherHost === undefined ||
          work.publisherHost !== expectedHost ||
          repository.githubHost !== expectedHost
        ) {
          options.repositories.applyPublicationReconciliationObservation({ ...work, observation: "INCONCLUSIVE" });
          failure ??= new Error(
            "Publication recovery publisher host or identity does not match its durable provenance",
          );
          continue;
        }
        if (work.publicationProtocol !== "github_review_v1") {
          options.repositories.applyPublicationReconciliationObservation({ ...work, observation: "INCONCLUSIVE" });
          failure ??= new Error("Retained publication endpoint protocol cannot be proven; operator recovery required");
          continue;
        }
        // Disabled or removed authority cannot authorize even a recovery read.
        if (startupGate.isBlocked() || repository.provider !== "github") {
          options.repositories.applyPublicationReconciliationObservation({ ...work, observation: "INCONCLUSIVE" });
          continue;
        }
        const observation = await reconcilePublishedVerdict(
          gateway,
          work.publicationTarget,
          work.verdict,
          { owner: repository.owner, repo: repository.name, number: work.pullRequestNumber, headSha: work.headSha },
          work.body,
          work.publisherUserId,
        );
        options.repositories.applyPublicationReconciliationObservation({
          ...work,
          observation: observation.kind,
          ...(observation.kind === "MATCH" ? { review: observation.publication } : {}),
        });
        if (observation.kind === "INCONCLUSIVE") {
          failure ??= observation.error;
          const classified = classifyGhError(observation.error);
          if (classified && !startupGate.isBlocked())
            startupGate.recordBlocked(classified.kind, rateLimitDeadline(classified));
        }
      }
      if (failure !== undefined) throw failure;
    },
    reconcileClosedPullRequest,
    automaticReviewEligibility: reviewRequestAuthority,
    refreshCi,
    refreshCiBatch,
    refreshWaitingMergeability,
    discoverCompletedReviews,
    async confirmPullRequestClosure(repository, pullRequestNumber, headSha) {
      const managementCurrent = captureManagement(repository.id);
      if (!managementCurrent()) return false;
      const current = await dashboardHeadRead(
        "completed_discovery",
        repository.id,
        pullRequestNumber,
        () => gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber }),
        (result) => result.headRefOid,
        undefined,
        managementCurrent,
      );
      return (
        managementCurrent() &&
        current.state.toUpperCase() === "CLOSED" &&
        current.headRefOid.toLowerCase() === headSha.toLowerCase()
      );
    },
    async resolvePullRequest(repository, pullRequestNumber) {
      const managementCurrent = captureManagement(repository.id);
      if (!managementCurrent()) throw new RepositoryPausedError(repository.id);
      if (repository.provider !== "github")
        throw new TypeError(`Unsupported production provider ${repository.provider}`);
      const durableRepository = options.repositories
        .listRepositories()
        .find((candidate) => candidate.id === repository.id);
      if (durableRepository?.githubHost !== (host ?? "github.com"))
        throw new Error(`Repository ${repository.id} has no matching durable GitHub host identity`);
      const initial = await gateway.getPullRequest({
        owner: repository.owner,
        repo: repository.name,
        number: pullRequestNumber,
      });
      if (!managementCurrent()) throw new RepositoryPausedError(repository.id);
      if (initial.state !== "OPEN") return { closed: true } as const;
      const coherent = await observeCoherentPullRequest(
        "resolve_pull_request",
        gateway,
        repository,
        pullRequestNumber,
        initial.headRefOid,
        "fresh",
        undefined,
        managementCurrent,
        undefined,
        false,
        undefined,
        undefined,
        true,
      );
      if (!managementCurrent()) throw new RepositoryPausedError(repository.id);
      const pullRequest = coherent.pullRequest;
      if (pullRequest.state !== "OPEN") return { closed: true } as const;
      writeWhileManagementCurrent(repository.id, managementCurrent, () =>
        options.repositories.recordPullRequestAuthor(repository.id, pullRequestNumber, pullRequest.authorLogin),
      );
      if (!managementCurrent()) throw new RepositoryPausedError(repository.id);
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
    async discoverOpenPullRequests(repository, pass, deferEffect): Promise<readonly CiObservation[]> {
      const management = options.repositories.getRepository(repository.id);
      const managementCurrent = () => {
        const current = options.repositories.getRepository(repository.id);
        return (
          current !== undefined &&
          current.managed !== false &&
          current.managementRevision === management?.managementRevision
        );
      };
      if (!managementCurrent()) return [];
      if (repository.provider !== "github" || !gateway.listOpenPullRequests)
        throw new Error("Authenticated GitHub review-request discovery is unavailable");
      const pullRequests = await gateway.listOpenPullRequests({
        owner: repository.owner,
        repo: repository.name,
      });
      if (!managementCurrent()) return [];
      await ensureSelfIdentity(gateway, deferEffect);
      if (!managementCurrent()) return [];
      const apply = (effect: () => void) => {
        if (deferEffect) deferEffect(effect);
        else effect();
      };
      const viewerLogin = viewer.login.toLowerCase();
      const durable = options.repositories.getRepository(repository.id);
      // A light pass re-reads only listed entries whose head, base, draft state or viewer
      // assignment differs from the listing the lifecycle last applied. Callers without
      // a pass read everything.
      const listingKey = (pr: (typeof pullRequests)[number]): string =>
        `${pr.headSha.toLowerCase()}:${pr.baseSha.toLowerCase()}:${pr.draft === true}:${
          pr.requestedReviewers?.some((login) => login.toLowerCase() === viewerLogin) === true
        }:${pr.authorLogin?.toLowerCase() ?? ""}:${durable?.listed}:${durable?.enabled}:${durable?.autoSelfReview}:${durable?.githubHost}:${viewer.id ?? ""}`;
      const toRead = pullRequests
        .filter((pr) => relevantCandidate(repository, pr))
        .filter((pr) => {
          if (pass === undefined || pass.full || pass.previous?.get(pr.number) !== listingKey(pr)) return true;
          pass.unchanged.add(`${pr.number}:${pr.headSha.toLowerCase()}`);
          return false;
        });
      const authorities = toRead.map((pr) => captureQueuedCiRefreshAuthority(repository, pr.number, pr.headSha));
      const requested: {
        readonly pr: (typeof pullRequests)[number];
        readonly authority: AutomaticEligibility;
        readonly description?: ReturnType<typeof createDescriptionObservationV1>;
      }[] = [];
      let next = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          if (!managementCurrent()) return;
          const index = next++;
          const pr = toRead[index];
          if (pr === undefined) return;
          const autoCandidate = !pr.requestedReviewers?.some((login) => login.toLowerCase() === viewerLogin);
          // A self PR whose listed head this account already reviewed is not
          // read: `automaticDecision` would reach the same coverage verdict.
          // Only a PR with no live review and no open request at any head is
          // skipped: a live auto-self job takes precedence over coverage, and
          // the read's head check must still protect a newer head's request.
          if (
            autoCandidate &&
            pr.authorLogin?.toLowerCase() === viewerLogin &&
            viewer.id !== undefined &&
            /^[1-9][0-9]*$/.test(viewer.id) &&
            // Read at decision time: a webhook may open a request for a newer head mid-pass.
            !options.repositories
              .listOpenReviewRequests(repository.id)
              .some((request) => request.pullRequestNumber === pr.number) &&
            options.repositories.reviewJobIdsForPullRequest(repository.id, pr.number).length === 0 &&
            options.repositories.hasAutoSelfReviewCoverage(repository.id, pr.number, pr.headSha, {
              host: identityHost,
              userId: viewer.id,
            })
          ) {
            apply(() =>
              writeWhileManagementCurrent(repository.id, managementCurrent, () =>
                options.repositories.recordPullRequestAuthor(repository.id, pr.number, pr.authorLogin!),
              ),
            );
            options.metrics?.reviewRequestAuthority("auto_self_completed");
            requested.push({ pr, authority: notRequested });
            continue;
          }
          // An incoherent candidate makes the repository pass uncertain, not
          // successfully absent. Let the lifecycle preserve its projection,
          // record failure health and discard the listing cache for retry.
          // Discovery decides from the pull request alone; the CI of every
          // request it returns is read by the refresh that follows.
          const coherent = autoCandidate
            ? await observeCoherentPullRequestWithoutCi(
                gateway,
                repository,
                pr.number,
                pr.headSha,
                managementCurrent,
                deferEffect,
              )
            : undefined;
          if (!managementCurrent()) return;
          const current =
            coherent?.pullRequest ??
            (await dashboardHeadRead(
              "open_discovery",
              repository.id,
              pr.number,
              () =>
                gateway.getPullRequest({
                  owner: repository.owner,
                  repo: repository.name,
                  number: pr.number,
                }),
              (result) => result.headRefOid,
              undefined,
              managementCurrent,
              deferEffect !== undefined,
            ));
          if (!managementCurrent()) return;
          apply(() =>
            writeWhileManagementCurrent(repository.id, managementCurrent, () =>
              options.repositories.recordPullRequestAuthor(repository.id, pr.number, current.authorLogin),
            ),
          );
          const open = current.state.toUpperCase() === "OPEN" && !current.isDraft;
          const exactOpen =
            open &&
            current.headRefOid.toLowerCase() === pr.headSha.toLowerCase() &&
            current.baseRefOid.toLowerCase() === pr.baseSha.toLowerCase();
          // A push to the pull request, or a change of its base, landed between the listing
          // and this read. Unless the read itself shows the request gone (closed, a draft,
          // the reviewer no longer asked), it is not decided from two states: the pass
          // leaves it as stored and the next one reads again.
          const asked =
            autoCandidate || current.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === viewerLogin);
          if (open && asked && !exactOpen) pass?.moved.add(pr.number);
          const description =
            typeof current.title === "string" && typeof current.body === "string"
              ? createDescriptionObservationV1({ title: current.title, body: current.body })
              : undefined;
          const authority = exactOpen
            ? await automaticDecision(
                gateway,
                repository,
                pr.number,
                pullRequests,
                current,
                managementCurrent,
                !!deferEffect,
                deferEffect,
              )
            : notRequested;
          if (authority.deferredCoverage)
            apply(() => options.repositories.recordCompletedReviewSnapshot(authority.deferredCoverage!));
          if (!managementCurrent()) return;
          requested.push({
            pr,
            authority,
            ...(description === undefined ? {} : { description }),
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(4, toRead.length) }, () => worker()));
      } catch (error) {
        if (!managementCurrent()) return [];
        // A rejected listing discards every buffered candidate, including one
        // already read before another worker's read failed.
        apply(() =>
          writeWhileManagementCurrent(repository.id, managementCurrent, () => {
            for (const authority of authorities) fenceUnresolvedQueuedCiRefresh(authority, error);
          }),
        );
        throw error;
      }
      for (const pr of pullRequests)
        if (pass?.moved.has(pr.number) !== true) pass?.listing.set(pr.number, listingKey(pr));
      return requested.flatMap(({ pr, authority, description }) => {
        if (!authority.requested || authority.requestAuthority === undefined) return [];
        return [
          {
            repositoryId: repository.id,
            pullRequestNumber: pr.number,
            headSha: pr.headSha,
            status: "PENDING" as const,
            requestEpoch: authority.requestEpoch,
            requestAuthority: authority.requestAuthority,
            ...(authority.requestAuthority === "assignment" ? { reviewRequestAt: authority.requestEpoch } : {}),
            ...(authority.autoSelfReviewUserId === undefined
              ? {}
              : { autoSelfReviewUserId: authority.autoSelfReviewUserId }),
            ...(authority.autoSelfReviewHost === undefined ? {} : { autoSelfReviewHost: authority.autoSelfReviewHost }),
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
          },
        ];
      });
    },
    diagnose: (diagnostic) =>
      new StructuredLogger().error("production daemon worker failed", boundedDiagnosticLogFields(diagnostic)),
  };
}
