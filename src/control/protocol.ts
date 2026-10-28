import type { DashboardJob } from "../http/dashboard.js";
import type { DashboardCancellationTarget, JobState } from "../storage/repository-types.js";

export const controlPath = "/control/v1";

export const controlOperations = [
  "status",
  "review.request",
  "review.list",
  "review.show",
  "review.cancel",
  "review.retry",
  "repo.list",
  "repo.show",
  "repo.add",
  "repo.update",
  "repo.remove",
  "runtime.concurrency.get",
  "runtime.concurrency.set",
] as const;
export type ControlOperation = (typeof controlOperations)[number];

export type ControlErrorCode = "USAGE" | "NOT_FOUND" | "CONFLICT" | "UNAUTHORIZED" | "UNAVAILABLE" | "FAILED";
export class ControlError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ControlError";
  }
}
export type ControlResponse =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: { readonly code: ControlErrorCode; readonly message: string } };

export interface ControlService {
  execute(operation: ControlOperation, input: Readonly<Record<string, unknown>>): Promise<unknown>;
}
export type ControlReviewJob = DashboardJob & { readonly cancellation: DashboardCancellationTarget | null };
export interface ControlReviewFilter {
  readonly repositoryId?: string;
  readonly state?: JobState;
  readonly pullRequestNumber?: number;
  readonly limit?: number;
  readonly offset?: number;
}
export interface ControlReviewReader {
  list(filter: ControlReviewFilter): readonly ControlReviewJob[];
  get(jobId: string): ControlReviewJob | undefined;
}
export type RepositoryPolicyPatch = {
  readonly enabled?: boolean;
  readonly useWebhook?: boolean;
  readonly requirePassedCi?: boolean;
  readonly requiredCiChecks?: readonly string[];
  readonly commentOnSelfReview?: boolean;
  readonly ciSource?: "rest_check_runs" | "graphql_status_check_rollup";
};
