import type { RepositoryCliApi } from "../cli/repository-api.js";
import type { RepositoryConfig } from "../config/types.js";
import { type DashboardControl, type DashboardStatus, retryRefusalMessage } from "../http/dashboard.js";
import {
  GitHubPullRequestNotAccessibleError,
  GitHubReviewTargetError,
  parseGitHubPullRequestUrl,
  parseGitHubRepositorySlug,
} from "../ingress/github.js";
import { isSafeControlCompletionCode } from "../storage/control-reviews.js";
import {
  type DismissCardOutcome,
  type JobState,
  type PublicReviewState,
  UnresolvedPostSettleError,
} from "../storage/repository-types.js";
import { executeEnvironmentOperation, isEnvironmentOperation } from "./environments.js";
import {
  type CiInspection,
  type CiInspectionRequest,
  type CiInspector,
  ControlError,
  type ControlObservedHead,
  type ControlOperation,
  type ControlReviewFilter,
  type ControlReviewReader,
  type ControlReviewRequestVisibility,
  type ControlService,
  parseReviewDismissal,
  type RepositoryPolicyPatch,
  reviewAttemptsDefaultLimit,
  reviewAttemptsMaximumLimit,
} from "./protocol.js";

const publicReviewStates = [
  "QUEUED",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "BLOCKED",
] as const satisfies readonly PublicReviewState[];

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  required: readonly string[] = allowed,
): boolean {
  const ownKeys = Reflect.ownKeys(value);
  return (
    ownKeys.every((key) => typeof key === "string" && allowed.includes(key)) &&
    required.every((key) => Object.hasOwn(value, key))
  );
}

function usage(message: string): never {
  throw new ControlError("USAGE", message);
}

function notFound(message: string): never {
  throw new ControlError("NOT_FOUND", message);
}

function unavailable(message: string): never {
  throw new ControlError("UNAVAILABLE", message);
}

function validText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim() === value;
}

function validRepositoryId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value;
}

function isPublicReviewState(value: unknown): value is PublicReviewState {
  return typeof value === "string" && publicReviewStates.some((state) => state === value);
}

function isPolicyPatch(value: unknown): value is RepositoryPolicyPatch {
  if (!isRecord(value)) return false;
  const allowed = [
    "enabled",
    "autoSelfReview",
    "prNotices",
    "useWebhook",
    "requirePassedCi",
    "requiredCiChecks",
    "ciSource",
  ] as const;
  if (!exactKeys(value, allowed, []) || Object.keys(value).length === 0) return false;
  for (const key of ["enabled", "autoSelfReview", "prNotices", "useWebhook", "requirePassedCi"] as const) {
    if (Object.hasOwn(value, key) && typeof value[key] !== "boolean") return false;
  }
  if (Object.hasOwn(value, "requiredCiChecks")) {
    const checks = value.requiredCiChecks;
    if (
      !Array.isArray(checks) ||
      !checks.every((check) => validText(check, 256)) ||
      new Set(checks).size !== checks.length
    )
      return false;
  }
  if (
    Object.hasOwn(value, "ciSource") &&
    value.ciSource !== "rest_check_runs" &&
    value.ciSource !== "graphql_status_check_rollup"
  )
    return false;
  return true;
}

async function repositories(lifecycle: RepositoryCliApi): Promise<readonly RepositoryConfig[]> {
  return await lifecycle.list();
}

function safeControlStatus(status: DashboardStatus): DashboardStatus {
  return {
    ...status,
    cards: status.cards.map((card) => {
      if (card.kind === "QUEUED") {
        const { error: _error, ...safeCard } = card;
        return safeCard;
      }
      if (card.kind === "INACTIVE") {
        const { error: _error, ...safeCard } = card;
        return { ...safeCard, reason: card.tag };
      }
      return card;
    }),
    jobs: status.jobs.map((job) => {
      const { error: _error, completionCode, ...safeJob } = job;
      return {
        ...safeJob,
        ...(completionCode === undefined || !isSafeControlCompletionCode(completionCode) ? {} : { completionCode }),
      };
    }),
  };
}

const ciQueuedCheckReason = "queued_check_in_successful_actions_attempt" as const;
const ciQueuedCheckMessage =
  "GitHub still reports a queued check for a completed workflow. Required CI is still pending.";

function unknownCiInspection(observedAt = new Date().toISOString()): CiInspection {
  return {
    status: "unknown",
    reason: null,
    check: null,
    workflowRunLink: null,
    observedAt,
    message: null,
  };
}

function boundedInspectionLink(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 2_048 &&
    value.trim() === value &&
    /^https:\/\/[^\s]+$/.test(value)
  );
}

function boundedCiInspection(value: unknown, fallbackObservedAt: string): CiInspection {
  if (!isRecord(value)) return unknownCiInspection(fallbackObservedAt);
  const observedAtValue = value.observedAt;
  const observedAt = validText(observedAtValue, 64) ? observedAtValue : fallbackObservedAt;
  if (value.status !== "confirmed" || value.reason !== ciQueuedCheckReason) return unknownCiInspection(observedAt);
  const check = value.check;
  if (!isRecord(check)) return unknownCiInspection(observedAt);
  const name = check.name;
  if (!validText(name, 255) || /[\u0000-\u001f\u007f]/.test(name)) return unknownCiInspection(observedAt);
  let link: string | null;
  if (check.link === null) link = null;
  else if (boundedInspectionLink(check.link)) link = check.link;
  else return unknownCiInspection(observedAt);
  let workflowRunLink: string | null;
  if (value.workflowRunLink === null) workflowRunLink = null;
  else if (boundedInspectionLink(value.workflowRunLink)) workflowRunLink = value.workflowRunLink;
  else return unknownCiInspection(observedAt);
  return {
    status: "confirmed",
    reason: ciQueuedCheckReason,
    check: { name, link },
    workflowRunLink,
    observedAt,
    message: ciQueuedCheckMessage,
  };
}

function sameObservedHeadGeneration(left: ControlObservedHead, right: ControlObservedHead | null): boolean {
  if (left.sha === null || right === null || right.sha === null) return false;
  return (
    left.observedAt === right.observedAt &&
    left.source === right.source &&
    left.sha.toLowerCase() === right.sha.toLowerCase()
  );
}

function sameRequestVisibility(
  left: ControlReviewRequestVisibility | null,
  right: ControlReviewRequestVisibility | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.active === right.active &&
    left.headSha.toLowerCase() === right.headSha.toLowerCase() &&
    left.generation === right.generation
  );
}

function requestVisibilityMatchesObservation(
  visibility: ControlReviewRequestVisibility | null,
  observedHead: ControlObservedHead,
): boolean {
  // Absent review_requests row is genuinely requestless manual work, not a cleared request.
  if (visibility === null) return true;
  if (!visibility.active || observedHead.sha === null) return false;
  return visibility.headSha.toLowerCase() === observedHead.sha.toLowerCase();
}

function inputRecord(input: unknown): Readonly<Record<string, unknown>> {
  if (!isRecord(input)) usage("Input must be an object");
  return input;
}

async function executeOperation(
  controls: DashboardControl,
  lifecycle: RepositoryCliApi,
  reviews: ControlReviewReader,
  inspectCi: CiInspector | undefined,
  operation: ControlOperation,
  rawInput: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const input = inputRecord(rawInput);
  if (isEnvironmentOperation(operation)) return await executeEnvironmentOperation(controls, operation, input);
  switch (operation) {
    case "status": {
      if (!exactKeys(input, [])) usage("status does not accept arguments");
      return safeControlStatus(controls.status());
    }
    case "review.status": {
      if (!exactKeys(input, ["url", "limit", "offset", "inspectCi"], ["url"]) || !validText(input.url, 2_048))
        usage("url and optional history limit/offset/inspectCi are required");
      if (Object.hasOwn(input, "inspectCi") && typeof input.inspectCi !== "boolean")
        usage("inspectCi must be a boolean");
      const shouldInspectCi = input.inspectCi === true;
      const inspector = shouldInspectCi ? inspectCi : undefined;
      const limit = input.limit ?? 20;
      const offset = input.offset ?? 0;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
        usage("limit must be an integer between 1 and 500");
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
        usage("offset must be a nonnegative safe integer");
      let target: ReturnType<typeof parseGitHubPullRequestUrl>;
      try {
        target = parseGitHubPullRequestUrl(input.url);
      } catch {
        usage("url must be an HTTPS GitHub pull request URL");
      }
      if (shouldInspectCi && inspector === undefined) unavailable("CI inspection is unavailable");
      const repository = reviews.repository(target.host, target.owner, target.name);
      if (target.host !== "github.com" && repository === null) usage("url host is not registered for this repository");
      const canonical = {
        repositoryId: repository?.id ?? null,
        repository: `${repository?.owner ?? target.owner}/${repository?.name ?? target.name}`,
        pullRequestNumber: target.pullRequestNumber,
        pullRequestUrl: `https://${target.host}/${repository?.owner ?? target.owner}/${repository?.name ?? target.name}/pull/${target.pullRequestNumber}`,
        registration: repository === null ? "not_registered" : "registered",
        freshness: "local_observation_not_live",
        remoteAccess: "not_checked",
      };
      if (repository === null) {
        const result = {
          ...canonical,
          disposition: "never_seen",
          observedHead: null,
          currentJob: null,
          latestJob: null,
          history: { limit, offset, jobs: [], hasMore: false },
        };
        return shouldInspectCi ? { ...result, ciInspection: unknownCiInspection() } : result;
      }
      const filter = { repositoryId: repository.id, pullRequestNumber: target.pullRequestNumber };
      const observedHead = reviews.observedHead(repository.id, target.pullRequestNumber);
      const latestJob = reviews.list({ ...filter, limit: 1 })[0] ?? null;
      const currentJob =
        observedHead?.sha == null
          ? null
          : (reviews.list({ ...filter, headSha: observedHead.sha, limit: 1 })[0] ?? null);
      const jobs = reviews.list({ ...filter, limit, offset });
      const hasMore =
        offset <= Number.MAX_SAFE_INTEGER - jobs.length &&
        jobs.length === limit &&
        reviews.list({ ...filter, limit: 1, offset: offset + jobs.length }).length > 0;
      const disposition =
        observedHead?.source === "ambiguous"
          ? "ambiguous_head"
          : currentJob === null
            ? latestJob === null
              ? observedHead === null
                ? "never_seen"
                : "registered_no_review"
              : "stale_head"
            : (
                {
                  RUNNING: "active",
                  QUEUED: "queued",
                  COMPLETED: "completed",
                  FAILED: "failed",
                  CANCELLED: "stopped",
                  BLOCKED: "blocked",
                } as const satisfies Readonly<Record<PublicReviewState, string>>
              )[currentJob.state];
      const result = {
        ...canonical,
        disposition,
        observedHead,
        currentJob,
        latestJob,
        history: { limit, offset, jobs, hasMore },
      };
      if (!shouldInspectCi || inspector === undefined) return result;
      if (observedHead?.sha == null) return { ...result, ciInspection: unknownCiInspection() };
      const hasRequestVisibility = reviews.inspectionRequestVisibility !== undefined;
      const requestVisibility = reviews.inspectionRequestVisibility?.(repository.id, target.pullRequestNumber) ?? null;
      if (hasRequestVisibility && !requestVisibilityMatchesObservation(requestVisibility, observedHead))
        return { ...result, ciInspection: unknownCiInspection() };
      const request: CiInspectionRequest = {
        repository: { id: repository.id, host: target.host, owner: repository.owner, name: repository.name },
        pullRequestNumber: target.pullRequestNumber,
        headSha: observedHead.sha,
        baseSha: currentJob?.baseSha ?? null,
        observedAt: observedHead.observedAt,
      };
      let inspection: CiInspection;
      try {
        inspection = boundedCiInspection(await inspector(request), new Date().toISOString());
      } catch {
        inspection = unknownCiInspection();
      }
      const afterHead = reviews.observedHead(repository.id, target.pullRequestNumber);
      const afterRequestVisibility =
        reviews.inspectionRequestVisibility?.(repository.id, target.pullRequestNumber) ?? null;
      if (afterHead === null || !sameObservedHeadGeneration(observedHead, afterHead)) {
        inspection = unknownCiInspection();
      } else if (
        hasRequestVisibility &&
        (!sameRequestVisibility(requestVisibility, afterRequestVisibility) ||
          !requestVisibilityMatchesObservation(afterRequestVisibility, afterHead))
      ) {
        inspection = unknownCiInspection();
      } else if (afterHead.sha !== null) {
        const afterJob = reviews.list({ ...filter, headSha: afterHead.sha, limit: 1 })[0] ?? null;
        if (afterJob?.id !== currentJob?.id || (afterJob?.baseSha ?? null) !== (currentJob?.baseSha ?? null))
          inspection = unknownCiInspection();
      }
      return { ...result, ciInspection: inspection };
    }
    case "review.request": {
      if (!exactKeys(input, ["url"]) || !validText(input.url, 2_048)) usage("url must be a pull request URL");
      let target: ReturnType<typeof parseGitHubPullRequestUrl>;
      try {
        target = parseGitHubPullRequestUrl(input.url);
      } catch {
        usage("url must be an HTTPS GitHub pull request URL");
      }
      if (controls.submitReview === undefined) unavailable("Review submission is unavailable");
      let result: Awaited<ReturnType<NonNullable<DashboardControl["submitReview"]>>>;
      try {
        result = await controls.submitReview(input.url);
      } catch (error) {
        if (error instanceof GitHubPullRequestNotAccessibleError)
          usage("pull request not found or not accessible with the configured GitHub account");
        if (error instanceof GitHubReviewTargetError)
          usage("url must identify a pull request on the configured GitHub host");
        // Submission errors can contain private upstream content that generic diagnostics cannot safely redact,
        // so keep the original error as the cause and let the HTTP layer log only its identity and location.
        if (error instanceof TypeError) throw new Error("Review submission failed", { cause: error });
        throw error;
      }
      if (result.pullRequestNumber !== target.pullRequestNumber)
        unavailable("Review admission returned a mismatched pull-request identity");
      if (result.repositoryHost !== target.host)
        unavailable("Review admission returned a mismatched GitHub host identity");
      const outcome = result.status;
      // A request that queued nothing for a known reason (closed or merged, an
      // unresolved review POST of the head, or a pull request that could not
      // be read consistently) is a CONFLICT that says which.
      if (outcome !== "accepted" && outcome !== "live" && outcome !== "duplicate")
        throw new ControlError("CONFLICT", `${result.message} (${outcome})`);
      // The repository may be unlisted (a one-off manual review); each returned
      // job is still checked against the requested pull request URL.
      const jobs = reviews
        .list({ repositoryId: result.repositoryId, pullRequestNumber: target.pullRequestNumber })
        .filter((job) => {
          if (job.pullRequestUrl === null) return false;
          try {
            const returnedTarget = parseGitHubPullRequestUrl(job.pullRequestUrl);
            return (
              returnedTarget.host.toLowerCase() === target.host.toLowerCase() &&
              returnedTarget.owner.toLowerCase() === target.owner.toLowerCase() &&
              returnedTarget.name.toLowerCase() === target.name.toLowerCase() &&
              returnedTarget.pullRequestNumber === target.pullRequestNumber
            );
          } catch {
            return false;
          }
        });
      return {
        outcome,
        ...(result.jobId === undefined ? {} : { jobId: result.jobId }),
        message: result.message,
        jobs,
      };
    }
    case "review.list": {
      const allowed = ["repositoryId", "state", "limit", "offset"] as const;
      if (!exactKeys(input, allowed, [])) usage("review.list accepts only supported filters");
      const repositoryId = input.repositoryId;
      const state = input.state;
      const limit = input.limit;
      const offset = input.offset;
      if (Object.hasOwn(input, "repositoryId") && !validRepositoryId(repositoryId)) usage("repositoryId is invalid");
      if (Object.hasOwn(input, "state") && !isPublicReviewState(state)) usage("state is invalid");
      if (
        Object.hasOwn(input, "limit") &&
        (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      )
        usage("limit must be an integer between 1 and 500");
      if (Object.hasOwn(input, "offset") && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0))
        usage("offset must be a nonnegative safe integer");
      const filter: ControlReviewFilter = {
        ...(Object.hasOwn(input, "repositoryId") ? { repositoryId: repositoryId as string } : {}),
        ...(Object.hasOwn(input, "state") ? { state: state as PublicReviewState } : {}),
        ...(Object.hasOwn(input, "limit") ? { limit: limit as number } : {}),
        ...(Object.hasOwn(input, "offset") ? { offset: offset as number } : {}),
      };
      return reviews.list(filter);
    }
    case "review.attempts": {
      if (!exactKeys(input, ["repositoryId", "jobId", "limit", "offset"], []))
        usage("review.attempts accepts only repositoryId, jobId, limit and offset");
      // Only an omitted field takes its default; an explicit null is a malformed value.
      const limit = Object.hasOwn(input, "limit") ? input.limit : reviewAttemptsDefaultLimit;
      const offset = Object.hasOwn(input, "offset") ? input.offset : 0;
      if (Object.hasOwn(input, "repositoryId") && !validRepositoryId(input.repositoryId))
        usage("repositoryId is invalid");
      if (Object.hasOwn(input, "jobId") && !validText(input.jobId, 256)) usage("jobId is invalid");
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > reviewAttemptsMaximumLimit)
        usage(`limit must be an integer between 1 and ${reviewAttemptsMaximumLimit}`);
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
        usage("offset must be a nonnegative safe integer");
      return reviews.attempts({
        ...(Object.hasOwn(input, "repositoryId") ? { repositoryId: input.repositoryId as string } : {}),
        ...(Object.hasOwn(input, "jobId") ? { jobId: input.jobId as string } : {}),
        limit,
        offset,
      });
    }
    case "review.dismiss": {
      const dismissal = parseReviewDismissal(input);
      let outcome: DismissCardOutcome;
      if (dismissal.kind === "stopped") {
        if (controls.dismissStopped === undefined) unavailable("Stopped card dismissal is unavailable");
        outcome = controls.dismissStopped(dismissal.target.jobId, dismissal.target.stopToken);
      } else if (dismissal.kind === "completed") {
        if (controls.dismissCompleted === undefined) unavailable("Completed card dismissal is unavailable");
        const { repositoryId, pullRequestNumber, headSha, submittedAt, dismissalEpoch } = dismissal.target;
        outcome = controls.dismissCompleted(repositoryId, pullRequestNumber, headSha, submittedAt, dismissalEpoch);
      } else {
        const { repositoryId, pullRequestNumber, headSha, submittedAt } = dismissal.target;
        outcome = controls.dismissMerged(repositoryId, pullRequestNumber, headSha, submittedAt);
      }
      if (outcome === "not_found") notFound(`No ${dismissal.kind} card matches the target`);
      if (outcome === "conflict")
        throw new ControlError(
          "CONFLICT",
          `The ${dismissal.kind} card no longer matches the target; read status again and use its current identity`,
        );
      return { status: outcome, kind: dismissal.kind, target: dismissal.target };
    }
    case "review.show": {
      if (!exactKeys(input, ["jobId"]) || !validText(input.jobId, 256)) usage("jobId is required");
      const job = reviews.get(input.jobId);
      if (job === undefined) notFound(`Review job ${input.jobId} was not found`);
      return job;
    }
    case "review.cancel": {
      const jobId = input.jobId;
      if (!validText(jobId, 256)) usage("jobId is required");
      if (Object.hasOwn(input, "attempt")) {
        if (
          !exactKeys(input, ["jobId", "attempt"]) ||
          typeof input.attempt !== "number" ||
          !Number.isSafeInteger(input.attempt) ||
          input.attempt < 1
        )
          usage("jobId and a positive integer attempt are required");
        const outcome = await controls.cancel(jobId, input.attempt);
        if (outcome === "not_found") notFound(`Review job ${jobId} was not found`);
        if (outcome === "terminal")
          throw new ControlError(
            "CONFLICT",
            "Cancellation identity is stale or the job is terminal; refresh review show",
          );
        return { status: outcome, jobId };
      }
      if (
        !exactKeys(input, ["jobId", "queuedAt", "afterAttempt"]) ||
        !validText(input.queuedAt, 64) ||
        typeof input.afterAttempt !== "number" ||
        !Number.isSafeInteger(input.afterAttempt) ||
        input.afterAttempt < 0
      )
        usage("jobId, queuedAt and a nonnegative integer afterAttempt are required");
      if (controls.cancelQueued === undefined) unavailable("Queued review cancellation is unavailable");
      const outcome = await controls.cancelQueued(jobId, input.queuedAt, input.afterAttempt);
      if (outcome === "not_found") notFound(`Review job ${jobId} was not found`);
      if (outcome === "terminal")
        throw new ControlError(
          "CONFLICT",
          "Cancellation identity is stale or the job is terminal; refresh review show",
        );
      return { status: outcome, jobId };
    }
    case "review.retry": {
      if (
        !exactKeys(input, ["jobId", "unresolvedPost", "unknownResultAttempt"], ["jobId"]) ||
        !validText(input.jobId, 256) ||
        (input.unresolvedPost !== undefined && input.unresolvedPost !== true) ||
        (input.unknownResultAttempt !== undefined &&
          (typeof input.unknownResultAttempt !== "number" ||
            !Number.isSafeInteger(input.unknownResultAttempt) ||
            input.unknownResultAttempt < 1)) ||
        (input.unresolvedPost === true && input.unknownResultAttempt !== undefined)
      )
        usage(
          "jobId and an optional positive integer unknownResultAttempt are required; acknowledgements cannot be combined",
        );
      const job = reviews.get(input.jobId);
      if (job === undefined) notFound(`Review job ${input.jobId} was not found`);
      if (controls.retry === undefined) unavailable("Review retry is unavailable");
      // An unresolved POST confirmation concerns the newest head. An unknown
      // result acknowledgement instead names its exact historical owner; storage
      // checks any successor and the held claim again under the write transaction.
      const newest =
        reviews.list({ repositoryId: job.repositoryId, pullRequestNumber: job.pullRequestNumber, limit: 1 })[0] ?? job;
      if (
        input.unknownResultAttempt !== undefined &&
        (!job.headSha || (job.latestAttempt !== undefined && job.latestAttempt.number !== input.unknownResultAttempt))
      )
        throw new ControlError(
          "CONFLICT",
          "Retry acknowledgement is stale; refresh review show for the exact job and attempt",
        );
      let outcome: Awaited<ReturnType<typeof controls.retry>>;
      try {
        outcome =
          input.unknownResultAttempt === undefined
            ? await controls.retry(input.jobId, input.unresolvedPost === true ? newest.headSha : undefined)
            : await controls.retry(input.jobId, undefined, {
                headSha: job.headSha!,
                attempt: input.unknownResultAttempt as number,
              });
      } catch (error) {
        if (error instanceof UnresolvedPostSettleError) throw new ControlError("FAILED", error.message);
        throw error;
      }
      if (outcome === "not_found") notFound(`Review job ${input.jobId} was not found`);
      if (outcome !== "requeued") throw new ControlError("CONFLICT", retryRefusalMessage(input.jobId, outcome));
      return { outcome };
    }
    case "review.priority": {
      const byUrl = Object.hasOwn(input, "url");
      if (
        !exactKeys(input, [byUrl ? "url" : "jobId", "priority"]) ||
        !(byUrl ? validText(input.url, 2_048) : validText(input.jobId, 256))
      )
        usage("jobId or url, and priority, are required");
      const priority = input.priority;
      // The bounds setReviewPriority enforces, refused here as a usage error rather than a server failure.
      if (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < -100 || priority > 100)
        usage("priority must be an integer between -100 and 100");
      let jobId = input.jobId as string;
      if (byUrl) {
        let target: ReturnType<typeof parseGitHubPullRequestUrl>;
        try {
          target = parseGitHubPullRequestUrl(input.url as string);
        } catch {
          usage("url must be an HTTPS GitHub pull request URL");
        }
        // The repository row of the pull request, listed or recorded by a manual review of any repository.
        const repository = reviews.repository(target.host, target.owner, target.name);
        const pullRequest = `${target.owner}/${target.name}#${target.pullRequestNumber}`;
        // At most one review of a pull request is queued or running (review_jobs_one_live_per_pull_request).
        const live = (state: JobState) =>
          repository === null
            ? undefined
            : reviews.list({
                repositoryId: repository.id,
                pullRequestNumber: target.pullRequestNumber,
                state,
                limit: 1,
              })[0];
        const queued = live("QUEUED");
        if (queued === undefined) {
          const running = live("RUNNING");
          if (running !== undefined)
            throw new ControlError(
              "CONFLICT",
              `The review of ${pullRequest} is already running (job ${running.id}); only a queued review's priority can be changed`,
            );
          notFound(`No review of ${pullRequest} is queued`);
        }
        jobId = queued.id;
      }
      const outcome = controls.setPriority(jobId, priority);
      if (outcome === "not_found") notFound(`Review job ${jobId} was not found`);
      if (outcome === "conflict")
        throw new ControlError(
          "CONFLICT",
          `Review job ${jobId} is ${reviews.get(jobId)?.state ?? "not queued"}; only a queued review's priority can be changed`,
        );
      return { status: outcome, jobId, priority };
    }
    case "repo.list": {
      if (!exactKeys(input, [])) usage("repo.list does not accept arguments");
      return repositories(lifecycle);
    }
    case "repo.show": {
      if (!exactKeys(input, ["id"]) || !validRepositoryId(input.id)) usage("id is invalid");
      const repository = (await repositories(lifecycle)).find((candidate) => candidate.id === input.id);
      if (repository === undefined) notFound(`Repository ${input.id} was not found`);
      return {
        ...repository,
        ...(controls.repositories === undefined ? {} : { runtime: await controls.repositories.status(input.id) }),
      };
    }
    case "repo.add": {
      if (
        !exactKeys(input, ["slug", "id", "defaultBranch"], ["slug"]) ||
        !validText(input.slug, 142) ||
        !parseGitHubRepositorySlug(input.slug)
      )
        usage("slug must be an owner/repository pair");
      const id: unknown = Object.hasOwn(input, "id") ? input.id : undefined;
      const defaultBranch: unknown = Object.hasOwn(input, "defaultBranch") ? input.defaultBranch : undefined;
      if (Object.hasOwn(input, "id") && !validRepositoryId(id)) usage("id is invalid");
      if (
        Object.hasOwn(input, "defaultBranch") &&
        (!validText(defaultBranch, 256) || /[\u0000-\u001f\u007f]/.test(defaultBranch))
      )
        usage("defaultBranch is invalid");
      if (lifecycle.addFromSlug === undefined) unavailable("Repository onboarding is unavailable");
      return await lifecycle.addFromSlug(
        input.slug,
        typeof id === "string" ? id : undefined,
        typeof defaultBranch === "string" ? defaultBranch : undefined,
      );
    }
    case "repo.update": {
      if (!exactKeys(input, ["id", "patch"]) || !validRepositoryId(input.id) || !isPolicyPatch(input.patch))
        usage("id and a valid repository policy patch are required");
      if (!(await repositories(lifecycle)).some((repository) => repository.id === input.id))
        notFound(`Repository ${input.id} was not found`);
      if (lifecycle.update === undefined) unavailable("Repository policy updates are unavailable");
      return await lifecycle.update(input.id, input.patch);
    }
    case "repo.remove": {
      if (!exactKeys(input, ["id"]) || !validRepositoryId(input.id)) usage("id is invalid");
      if (!(await lifecycle.remove(input.id))) notFound(`Repository ${input.id} was not found`);
      return { status: "removed", id: input.id };
    }
    default:
      usage("Unknown control operation");
  }
}

export function createControlService(
  controls: DashboardControl,
  lifecycle: RepositoryCliApi,
  reviews: ControlReviewReader,
  inspectCi: CiInspector | undefined = lifecycle.inspectCi,
): ControlService {
  return {
    async execute(operation, input) {
      return await executeOperation(controls, lifecycle, reviews, inspectCi, operation, input);
    },
  };
}
