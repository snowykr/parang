
export type Provider = "github";
export type CiStatus = "PENDING" | "PASSED" | "FAILED" | "CANCELLED";
export type JobState = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
export type Verdict = "OWNER_CONFIRMATION_REQUIRED" | "REQUEST_CHANGES" | "MERGE_READY";

export interface RepositoryInput {
  readonly id: string;
  readonly provider: Provider;
  readonly externalId: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly enabled?: boolean;
  readonly mergeMode?: "auto" | "review_only";
  readonly reviewConfigId?: string;
  readonly githubHost?: string;
  readonly webhookUrl?: string;
  readonly webhookId?: number;
}

export interface ReviewJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly state: JobState;
  readonly requestedAt: string;
  readonly claimToken?: string;
}
export interface OutboxMessage {
  readonly id: string;
  readonly topic: string;
  readonly payloadJson: string;
  readonly attempts: number;
  readonly claimToken: string;
}
export interface ActionReservation {
  readonly claimToken: string;
}
export interface StartupReconciliation {
  readonly recoveredReviewJobs: number;
  readonly recoveredOutboxMessages: number;
  readonly ambiguousActions: number;
}
export interface AmbiguousActionReservation {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly actionKey: string;
}
export interface PendingCiObservation {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
}
export interface ReviewIdentity {
  readonly baseSha: string;
  readonly reviewConfigId: string;
}


export class DeliverySecurityError extends Error {
  constructor(deliveryId: string) {
    super(`Webhook delivery ${deliveryId} was replayed with a different payload hash`);
    this.name = "DeliverySecurityError";
  }
}
