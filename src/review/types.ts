import type { BundleToolRequestV1 } from "./bundle-tool.js";
import type { Reasoning, RouteId } from "../../contracts/review-policy-v1/policy.js";

export type ReviewRouteId = RouteId;
export type ReviewReasoning = Reasoning;

export interface SealedEvidenceToolTranscript {
  readonly calls: readonly Readonly<{
    readonly op?: "list" | "read" | "search";
    readonly status: "ok" | "error";
    readonly resultEntryIds: readonly string[];
    readonly rawBytes: number;
    readonly readRange?: Readonly<{ readonly entryId: string; readonly offset: number; readonly length: number }>;
  }>[];
}

/** Route-local authority for reading the host-sealed review evidence bundle. */
export interface SealedEvidenceTool {
  readonly name: "parang_bundle_read";
  call(request: BundleToolRequestV1): object;
  transcript(): SealedEvidenceToolTranscript;
  transcriptDigest(): string;
}

/** Private per-session capability; closing it revokes late SDK/tool activity. */
export interface ReviewInvocationLease {
  readonly generation: number;
  readonly tool?: SealedEvidenceTool;
  isActive(): boolean;
  close(): void;
  reserveToolBudget(calls: number, bytes: number): boolean;
  reserveRawReadBytes(bytes: number): boolean;
  reserveToolResultBytes(bytes: number): boolean;
  reserveFetch(bodyBytes: number): boolean;
}

export type ReviewOutputBinding = Readonly<{
  runId: string;
  inputDigest: string;
  headSha: string;
  baseSha: string;
}>;

export interface ReviewRequest {
  readonly routeId: ReviewRouteId;
  readonly model: string;
  readonly reasoning: ReviewReasoning;
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly maxOutputBytes: number;
  /** A route-local sealed evidence reader; never serialized into prompts. */
  readonly tool?: SealedEvidenceTool;
  /** Exact production context encoded as schema constants when available. */
  readonly outputBinding?: ReviewOutputBinding;
  readonly invocation?: ReviewInvocationLease;
}

export type ReviewSuccess = Readonly<{
  readonly kind: "success";
  readonly output: string;
}>;

export type ReviewFailureKind = "transient" | "schema" | "cancelled";
export type ReviewDiagnosticCode = "final_output_invalid" | "route_budget_exhausted" | "response_failed";

export type ReviewFailure = Readonly<{
  readonly kind: ReviewFailureKind;
  readonly diagnosticCode?: ReviewDiagnosticCode;
}>;

export type ReviewResponse = ReviewSuccess | ReviewFailure;

export class ReviewOutputValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReviewOutputValidationError";
  }
}
