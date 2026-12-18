import { isValidRepositoryId } from "../config/load.js";
import type { DashboardJob } from "../http/dashboard.js";
import type {
  DashboardCancellationTarget,
  DashboardReviewExecution,
  PublicationPrePostDisposition,
  PublicReviewState,
  QueuedWaitReason,
} from "../storage/repository-types.js";

export const controlPath = "/control/v1";

export const controlOperations = [
  "status",
  "review.request",
  "review.status",
  "review.list",
  "review.show",
  "review.cancel",
  "review.retry",
  "review.priority",
  "review.attempts",
  "review.dismiss",
  "repo.list",
  "repo.show",
  "repo.add",
  "repo.update",
  "repo.remove",
  "env.list",
  "env.show",
  "env.add",
  "env.update",
  "env.remove",
  "env.test",
  "env.retry",
  "env.approve-host-key",
  "env.confirm-local",
] as const;
export type ControlOperation = (typeof controlOperations)[number];

export type ControlErrorCode = "USAGE" | "NOT_FOUND" | "CONFLICT" | "UNAUTHORIZED" | "UNAVAILABLE" | "FAILED";
export class ControlError extends Error {
  /** Preserves the daemon's per-request diagnostic id so callers can correlate a failure with its log line. */
  readonly diagnosticId?: string;
  constructor(
    readonly code: ControlErrorCode,
    message: string,
    diagnosticId?: string,
  ) {
    super(message);
    this.name = "ControlError";
    if (diagnosticId !== undefined) this.diagnosticId = diagnosticId;
  }
}
export type ControlResponse =
  | { readonly ok: true; readonly data: unknown }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: ControlErrorCode;
        readonly message: string;
        /** Correlates this sanitized failure with the daemon's diagnostic log line. */
        readonly diagnosticId?: string;
      };
    };

export interface ControlService {
  execute(operation: ControlOperation, input: Readonly<Record<string, unknown>>): Promise<unknown>;
}
export type ControlReviewJob = Omit<DashboardJob, "pullRequestUrl"> & {
  readonly pullRequestUrl: string | null;
  readonly cancellation: DashboardCancellationTarget | null;
  readonly waitReason?: QueuedWaitReason;
  readonly latestAttempt?: {
    readonly number: number;
    readonly state: Exclude<PublicReviewState, "QUEUED">;
    readonly verdict: string | null;
    /** The environment this attempt ran in, as the dashboard Reviews feed names it; absent when none was recorded. */
    readonly environmentId?: string | null;
    readonly environmentLabel?: string | null;
  };
  readonly publication?: {
    readonly id: string;
    readonly state: string;
    readonly target: string | null;
    readonly verdict: string;
    /** Present only for a validated native review pair before any POST boundary. */
    readonly prePostDisposition?: PublicationPrePostDisposition;
  };
};
export interface ControlReviewFilter {
  readonly repositoryId?: string;
  readonly state?: PublicReviewState;
  readonly pullRequestNumber?: number;
  readonly headSha?: string;
  readonly limit?: number;
  readonly offset?: number;
}
export type ControlObservedHead =
  | {
      readonly sha: string;
      readonly observedAt: string;
      readonly source: "request_observation" | "ci_observation" | "accepted_job";
    }
  | { readonly sha: null; readonly observedAt: string; readonly source: "ambiguous" };
/** Inspection-only proof that the local review request stayed visible and unchanged during a read. */
export interface ControlReviewRequestVisibility {
  readonly active: boolean;
  /** The exact head of the local request, even when a newer CI observation supplies the observed head. */
  readonly headSha: string;
  readonly generation: string;
}
export interface ControlReviewReader {
  repository(
    host: string,
    owner: string,
    name: string,
  ): { readonly id: string; readonly owner: string; readonly name: string } | null;
  list(filter: ControlReviewFilter): readonly ControlReviewJob[];
  get(jobId: string): ControlReviewJob | undefined;
  observedHead(repositoryId: string, pullRequestNumber: number): ControlObservedHead | null;
  /** Optional for non-database readers; the SQLite reader supplies the inspection visibility fence. */
  inspectionRequestVisibility?(repositoryId: string, pullRequestNumber: number): ControlReviewRequestVisibility | null;
  /** Every durable attempt, newest start first, through the sanitized dashboard Reviews projection. */
  attempts(filter: ControlReviewAttemptFilter): readonly DashboardReviewExecution[];
}
export interface ControlReviewAttemptFilter {
  readonly repositoryId?: string;
  readonly jobId?: string;
  readonly limit: number;
  readonly offset: number;
}

/** The bounded local identity passed to an explicit `review.status --inspect-ci` read-only GitHub check. */
export interface CiInspectionRequest {
  readonly repository: {
    readonly id: string;
    readonly host: string;
    readonly owner: string;
    readonly name: string;
  };
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string | null;
  readonly observedAt: string;
}

/** One bounded diagnostic, or unknown when GitHub could not confirm the queued-check explanation. */
export type CiInspection =
  | {
      readonly status: "confirmed";
      readonly reason: "queued_check_in_successful_actions_attempt";
      readonly check: { readonly name: string; readonly link: string | null };
      readonly workflowRunLink: string | null;
      readonly observedAt: string;
      readonly message: string;
    }
  | {
      readonly status: "unknown";
      readonly reason: null;
      readonly check: null;
      readonly workflowRunLink: null;
      readonly observedAt: string;
      readonly message: null;
    };

/** Explicit, read-only CI inspection capability injected into the control service. */
export type CiInspector = (request: CiInspectionRequest) => Promise<CiInspection>;

/** The attempt history page bounds of `review.attempts`. */
export const reviewAttemptsDefaultLimit = 200;
export const reviewAttemptsMaximumLimit = 500;

/** The exact identity of one dashboard card, as `status` exposes it, that `review.dismiss` hides. */
export type ReviewDismissal =
  | {
      readonly kind: "completed";
      readonly target: {
        readonly repositoryId: string;
        readonly pullRequestNumber: number;
        readonly headSha: string;
        readonly submittedAt: string;
        readonly dismissalEpoch: string;
      };
    }
  | { readonly kind: "stopped"; readonly target: { readonly jobId: string; readonly stopToken: string } }
  | {
      readonly kind: "merged";
      readonly target: {
        readonly repositoryId: string;
        readonly pullRequestNumber: number;
        readonly headSha: string;
        readonly submittedAt: string;
      };
    };
export const reviewDismissalKinds = ["completed", "stopped", "merged"] as const;
const reviewDismissalFields: Readonly<Record<ReviewDismissal["kind"], readonly string[]>> = {
  completed: ["repositoryId", "pullRequestNumber", "headSha", "submittedAt", "dismissalEpoch"],
  stopped: ["jobId", "stopToken"],
  merged: ["repositoryId", "pullRequestNumber", "headSha", "submittedAt"],
};

function plainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function hasExactly(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(value);
  return (
    own.length === keys.length &&
    own.every((key) => typeof key === "string" && keys.includes(key)) &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
function boundedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim() === value;
}

/**
 * Validates one `review.dismiss` input: a kind and exactly that kind's card identity, nothing more.
 * The CLI checks it before sending and the daemon again before any storage call.
 */
export function parseReviewDismissal(input: Readonly<Record<string, unknown>>): ReviewDismissal {
  const kind = input.kind;
  if (!hasExactly(input, ["kind", "target"]) || !reviewDismissalKinds.some((candidate) => candidate === kind))
    throw new ControlError("USAGE", "review.dismiss requires exactly kind (completed, stopped or merged) and target");
  const message = (dismissal: ReviewDismissal["kind"]) =>
    `A ${dismissal} dismissal target must be exactly {${reviewDismissalFields[dismissal].join(", ")}} as status reports it`;
  const dismissalKind = kind as ReviewDismissal["kind"];
  const target = input.target;
  if (!plainRecord(target) || !hasExactly(target, reviewDismissalFields[dismissalKind]))
    throw new ControlError("USAGE", message(dismissalKind));
  if (dismissalKind === "stopped") {
    if (!boundedText(target.jobId, 256) || !boundedText(target.stopToken, 256))
      throw new ControlError("USAGE", message(dismissalKind));
    return { kind: dismissalKind, target: { jobId: target.jobId, stopToken: target.stopToken } };
  }
  const { repositoryId, pullRequestNumber, headSha } = target;
  if (
    !isValidRepositoryId(repositoryId) ||
    typeof pullRequestNumber !== "number" ||
    !Number.isSafeInteger(pullRequestNumber) ||
    pullRequestNumber < 1 ||
    typeof headSha !== "string" ||
    !/^[0-9a-f]{40}$/i.test(headSha)
  )
    throw new ControlError("USAGE", message(dismissalKind));
  if (!boundedText(target.submittedAt, 64)) throw new ControlError("USAGE", message(dismissalKind));
  if (dismissalKind === "merged") {
    // The dashboard's dismiss rule: a parseable submission time, compared later as the original string.
    if (!Number.isFinite(Date.parse(target.submittedAt))) throw new ControlError("USAGE", message(dismissalKind));
    return {
      kind: dismissalKind,
      target: { repositoryId, pullRequestNumber, headSha, submittedAt: target.submittedAt },
    };
  }
  if (!boundedText(target.dismissalEpoch, 256)) throw new ControlError("USAGE", message(dismissalKind));
  return {
    kind: dismissalKind,
    target: {
      repositoryId,
      pullRequestNumber,
      headSha,
      submittedAt: target.submittedAt,
      dismissalEpoch: target.dismissalEpoch,
    },
  };
}
export type RepositoryPolicyPatch = {
  readonly enabled?: boolean;
  readonly autoSelfReview?: boolean;
  readonly prNotices?: boolean;
  readonly useWebhook?: boolean;
  readonly requirePassedCi?: boolean;
  readonly requiredCiChecks?: readonly string[];
  readonly ciSource?: "rest_check_runs" | "graphql_status_check_rollup";
};
