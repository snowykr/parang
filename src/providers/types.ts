import type { BundleToolRequestV1 } from "../review/bundle-tool.js";
import {
  DEFAULT_PROVIDER_ROUTE_IDS_V1,
  PROVIDERS,
  type Provider,
  type Reasoning,
  type RouteId as PolicyRouteId,
} from "../../contracts/review-policy-v1/policy.js";

export { DEFAULT_PROVIDER_ROUTE_IDS_V1 as ROUTE_IDS, PROVIDERS as PROVIDER_IDS };

export type ProviderId = Provider;
export type RouteId = PolicyRouteId;
export type ReasoningEffort = Reasoning;

export interface ProviderTarget {
  readonly providerId: ProviderId;
  readonly model: string;
  readonly reasoning: ReasoningEffort;
}

export interface RouteConfig {
  readonly routeId: RouteId;
  readonly primary: ProviderTarget;
  readonly fallbacks: readonly ProviderTarget[];
}

/** Opaque to logs and result payloads; only adapter implementations may read it. */
export interface ProviderCredential {
  readonly value: string;
  /** ChatGPT account identifier required by Codex OAuth tokens when available. */
  readonly accountId?: string;
}

export type ProviderCredentials = Partial<Record<ProviderId, ProviderCredential>>;

export interface ProviderToolTranscript {
  readonly calls: readonly Readonly<{ readonly op?: "list" | "read" | "search"; readonly status: "ok" | "error"; readonly resultEntryIds: readonly string[]; readonly rawBytes: number; readonly readRange?: Readonly<{ readonly entryId: string; readonly offset: number; readonly length: number }> }>[];
}

export interface ProviderTool {
  readonly name: "parang_bundle_read";
  call(request: BundleToolRequestV1): object;
  transcript(): ProviderToolTranscript;
  transcriptDigest(): string;
}
/**
 * Private per-invocation capability. It is not serialized and is only used by
 * provider transport to make cancelled generations unable to act.
 */
export interface ProviderInvocationLease {
  readonly generation: number;
  readonly tool?: ProviderTool;
  isActive(): boolean;
  close(): void;
  reserveToolBudget(calls: number, bytes: number): boolean;
  reserveRawReadBytes(bytes: number): boolean;
  reserveToolResultBytes(bytes: number): boolean;
  reserveFetch(bodyBytes: number): boolean;
}

export type ProviderOutputBinding = Readonly<{
  runId: string;
  inputDigest: string;
  headSha: string;
  baseSha: string;
}>;
export interface ProviderRequest {
  readonly routeId: RouteId;
  readonly model: string;
  readonly reasoning: ReasoningEffort;
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly maxOutputBytes: number;
  /** A route-local sealed evidence reader. It is never serialized into prompts. */
  readonly tool?: ProviderTool;
  /** Exact production context encoded as schema constants when available. */
  readonly outputBinding?: ProviderOutputBinding;
  /** Optional for API-compatible direct invokes; route attempts always supply it. */
  readonly invocation?: ProviderInvocationLease;
}

export type ProviderSuccess = {
  readonly kind: "success";
  readonly output: string;
};

export type ProviderFailureKind = "transient" | "timeout" | "schema" | "auth" | "permanent" | "cancelled";
export type ProviderDiagnosticCode =
  | "corrected_envelope_validation_rejected"
  | "repair_transport_failure"
  | "response_body_oversized"
  | "response_protocol_invalid"
  | "tool_round_invalid"
  | "final_output_invalid"
  | "tool_execution_invalid"
  | "conversation_round_limit"
  | "response_incomplete"
  | "response_failed"
  | "response_context_limit"
  | "response_server_failure"
  | "response_invalid_request"
  | "route_budget_exhausted";

export type ProviderFailure = {
  readonly kind: ProviderFailureKind;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly diagnosticCode?: ProviderDiagnosticCode;
};

export type ProviderResponse = ProviderSuccess | ProviderFailure;
export class ProviderOutputValidationError extends Error {
  readonly repairable: boolean;

  constructor(message: string, repairable = false, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderOutputValidationError";
    this.repairable = repairable;
  }
}

export type OutputValidator<T> = (output: string) => T;

export interface ProviderAdapter {
  readonly providerId: ProviderId;
  invoke(request: ProviderRequest, credential: ProviderCredential): Promise<ProviderResponse>;
  /**
   * Continues a parseable Codex final response once after strict output
   * validation rejects it. Other adapters do not implement this.
   */
  repair?(request: ProviderRequest, credential: ProviderCredential, previous: ProviderSuccess): Promise<ProviderResponse>;
}

export type ProviderAdapterMap = {
  readonly [providerId in ProviderId]: ProviderAdapter;
};

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AttemptOptions<T = string> {
  /** Creates an isolated sealed evidence reader for each provider conversation. */
  readonly toolFactory?: () => ProviderTool;
  /** Exact production context encoded as schema constants when available. */
  readonly outputBinding?: ProviderOutputBinding;
  /**
   * Validates a provider's successful raw output before it can be accepted.
   * A thrown error rejects the output as schema-invalid.
   */
  readonly outputValidator?: OutputValidator<T>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  /** Returns false once the reviewed head/config is no longer current. */
  readonly isCurrent: () => boolean | Promise<boolean>;
  readonly clock?: Clock;
}

export type AttemptRecord = {
  readonly providerId: ProviderId;
  readonly model: string;
  readonly retry: 0 | 1;
  readonly outcome: Exclude<ProviderFailureKind, "cancelled">;
  /** Present only for the single corrected-envelope repair attempt. */
  readonly repaired?: true;
  readonly diagnosticCode?: ProviderDiagnosticCode;
};

export type RouteAttemptOutcome<T = string> =
  | { readonly kind: "success"; readonly output: T; readonly providerId: ProviderId; readonly model: string; readonly attempts: readonly AttemptRecord[]; readonly acceptedTool?: ProviderTool }
  | { readonly kind: "cancelled"; readonly attempts: readonly AttemptRecord[] }
  | { readonly kind: "exhausted"; readonly attempts: readonly AttemptRecord[] };
