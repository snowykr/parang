import type { DashboardJob } from "../http/dashboard.js";
import type { DashboardCancellationTarget, PublicReviewState, QueuedWaitReason } from "../storage/repository-types.js";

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
  };
  readonly publication?: {
    readonly id: string;
    readonly state: string;
    readonly target: string | null;
    readonly verdict: string;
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
export interface ControlReviewReader {
  repository(
    host: string,
    owner: string,
    name: string,
  ): { readonly id: string; readonly owner: string; readonly name: string } | null;
  list(filter: ControlReviewFilter): readonly ControlReviewJob[];
  get(jobId: string): ControlReviewJob | undefined;
  observedHead(repositoryId: string, pullRequestNumber: number): ControlObservedHead | null;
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
