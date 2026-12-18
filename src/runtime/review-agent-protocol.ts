import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import type { ReviewResultError } from "../review/analysis.js";
import { DEFAULT_LEASE_MS } from "../storage/lease.js";
import { REVIEW_PROGRESS_PHASES, type ReviewProgressPhase } from "./review-progress.js";
import {
  parseReviewSourceIdentity,
  REVIEW_SOURCE_FAILURES,
  type ReviewSourceFailure,
  type ReviewSourceIdentity,
} from "./review-source-identity.js";

export const REVIEW_AGENT_PROTOCOL_VERSION = 1;
export const REVIEW_AGENT_MAX_FRAME_BYTES = 1_048_576;
export const REVIEW_AGENT_MAX_CONTEXT_BYTES = 131_072;
export const REVIEW_AGENT_MAX_ANALYSIS_BYTES = 524_288;
export const REVIEW_AGENT_MAX_DIAGNOSTIC_BYTES = 32_768;
export const REVIEW_AGENT_MAX_AUTHORIZATION_MS = DEFAULT_LEASE_MS;
export const REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS = 256;
export const DIRECT_HOST_PREPARATIONS = 4;
export const DIRECT_REPOSITORY_PREPARATIONS = 2;

/** Immutable host marker bytes; shared with controller validation without host filesystem imports. */
export function agentWorktreeMarker(environmentId: string, attemptId: string, descriptorDigest: string): string {
  return canonicalizeJson({ schemaVersion: 1, environmentId, attemptId, descriptorDigest });
}

/** Data only: no command, environment variables, credentials, or executable download URL. */
export interface ReviewAttemptDescriptor {
  readonly attemptId: string;
  readonly jobId: string;
  readonly environmentId: string;
  readonly agentIncarnation: string;
  /** Opaque controller repository identity, never interpreted as an owner/name or path. */
  readonly repositoryId: string;
  /** Absent on pre-direct-fetch journal descriptors, which retain their original digest. */
  readonly sourceIdentity?: ReviewSourceIdentity;
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly admissionDigest: string;
  readonly contextDigest: string;
  readonly admittedContext: string;
  readonly policyDigest: string;
  readonly runtimeDigest: string;
  readonly preset: string;
  /** Absolute last instant for remote preparation; never the analysis cutoff. */
  readonly deadlineMs: number;
  readonly limits: {
    readonly timeoutMs: number;
    readonly outputBytes: number;
    readonly authorizationMs: number;
  };
}
export const REVIEW_AGENT_MAX_PREPARATION_MS = 15 * 60_000;
// Stop work before controller expiry. Time alone is never physical drain proof.
export const DIRECT_PREPARATION_DRAIN_MARGIN_MS = 15_000;
export interface ReviewExecutionClock {
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly deadlineMs: number;
}
export type ReviewAgentAttemptState = "preparing" | "running" | "cancelling" | "unresolved" | "drained";
export type ReviewAgentOutcome =
  | "analysis_completed"
  | "checkout_policy_blocked"
  | "pr_checkout_rejected"
  | "analysis_process_failed"
  | "environment_fault";
export interface ReviewAgentResult {
  readonly category: ReviewAgentOutcome;
  /** Untrusted structured analysis; the controller independently validates and renders it. */
  readonly analysis: string | null;
  readonly diagnostic: string;
  readonly sourceDigest: string | null;
  readonly synthesisDigest: string | null;
}
interface AttemptIdentity {
  readonly attemptId: string;
  readonly descriptorDigest: string;
}
/** Host-local positive drain evidence for one original execution identity. */
export interface ReviewAgentDrainReceipt extends AttemptIdentity {
  readonly environmentId: string;
  readonly agentId: string;
  readonly agentIncarnation: string;
  readonly evidence: "supervisor_drained" | "not_started";
}
export function parseReviewAgentDrainReceipt(value: unknown): ReviewAgentDrainReceipt {
  const receipt = object(value, [
    "attemptId",
    "descriptorDigest",
    "environmentId",
    "agentId",
    "agentIncarnation",
    "evidence",
  ]);
  for (const key of ["attemptId", "environmentId", "agentId", "agentIncarnation"]) identity(receipt[key]);
  digest(receipt.descriptorDigest);
  member(receipt.evidence, ["supervisor_drained", "not_started"]);
  return value as ReviewAgentDrainReceipt;
}
export interface ReviewAgentAdmissionReceipt extends AttemptIdentity {
  readonly environmentId: string;
  readonly agentId: string;
  readonly agentIncarnation: string;
  readonly decision: "admitted" | "never_admit";
  readonly closedNoResult: boolean;
}
export function parseReviewAgentAdmissionReceipt(value: unknown): ReviewAgentAdmissionReceipt {
  const receipt = object(value, [
    "attemptId",
    "descriptorDigest",
    "environmentId",
    "agentId",
    "agentIncarnation",
    "decision",
    "closedNoResult",
  ]);
  for (const key of ["attemptId", "environmentId", "agentId", "agentIncarnation"]) identity(receipt[key]);
  digest(receipt.descriptorDigest);
  member(receipt.decision, ["admitted", "never_admit"]);
  if (typeof receipt.closedNoResult !== "boolean") fail("Invalid admission closure");
  return value as ReviewAgentAdmissionReceipt;
}
export type ReviewAgentCancelUnknownIdentity = Omit<ReviewAgentDrainReceipt, "evidence">;
type Versioned<T> = Readonly<T & { version: 1 }>;
export const REVIEW_PROGRESS_EXTENSION_MS = 1_800_000;
export const REVIEW_PROGRESS_VERDICTS = ["running", "stale", "unknown", "terminal"] as const;
export type ReviewProgressVerdict = (typeof REVIEW_PROGRESS_VERDICTS)[number];
export const REVIEW_PROGRESS_REASONS = [
  "qualifying_progress",
  "no_qualifying_progress",
  "missing",
  "uncorrelatable",
  "producer_stale",
  "unreachable",
  "terminal_result",
] as const;
export type ReviewProgressReason = (typeof REVIEW_PROGRESS_REASONS)[number];
/** Flat status fields shared by status_response and the host progress checker. */
export interface ReviewProgressStatus {
  readonly verdict: ReviewProgressVerdict;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly milestoneAgeMs: number | null;
  readonly reason: ReviewProgressReason;
  readonly phase: ReviewProgressPhase;
}
interface ReviewAttemptProgressBinding extends AttemptIdentity {
  readonly agentIncarnation: string;
  readonly nonce: string;
}
export type ReviewStatusRequestMessage = Versioned<ReviewAttemptProgressBinding & { type: "status_request" }>;
export type ReviewStatusResponseMessage = Versioned<
  ReviewAttemptProgressBinding & ReviewProgressStatus & { type: "status_response" }
>;
interface ReviewProgressExtensionFields {
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly grantId: string;
  readonly extensionMs: typeof REVIEW_PROGRESS_EXTENSION_MS;
}
export type ReviewExtensionGrantMessage = Versioned<
  ReviewAttemptProgressBinding & ReviewProgressExtensionFields & { type: "extension_grant" }
>;
export type ReviewExtensionAckMessage = Versioned<
  ReviewAttemptProgressBinding & ReviewProgressExtensionFields & { type: "extension_ack" }
>;
/** Optional applied-grant receipt on a reconciliation inventory entry. */
export interface ReviewInventoryExtensionGrant extends ReviewAttemptProgressBinding {
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly grantId: string;
  readonly extensionMs: typeof REVIEW_PROGRESS_EXTENSION_MS;
}
export interface ReviewWorktreeIdentity extends AttemptIdentity {
  readonly environmentId: string;
  readonly agentIncarnation: string;
  readonly markerDigest: string;
}
export type ReviewWorktreeCustodyDisposition = "normal_success" | "operator_hold";
export type ReviewWorktreeCustodyMessage = Versioned<
  ReviewWorktreeIdentity & {
    type: "worktree_custody";
    workspaceRoot: string;
    checkoutName: string;
    /** Conditional cleanup policy, fixed at first registration; absence means manual custody. */
    custodyDisposition?: ReviewWorktreeCustodyDisposition;
    /** Retained successful result identity, even after result bytes are acknowledged. */
    resultDigest?: string;
    drained: boolean;
  }
>;
/** No caller-supplied path: the host resolves its own durable custody record. */
export type ReviewWorktreeReleaseMessage = Versioned<
  ReviewWorktreeIdentity & {
    type: "worktree_release";
    requestId: string;
  }
>;
export type ReviewWorktreeReleaseAck = Versioned<
  ReviewWorktreeIdentity & {
    type: "worktree_release_ack";
    requestId: string;
    outcome: "reclaimed" | "gone" | "refused";
    drained: boolean;
  }
>;
export type ReviewAgentMessage =
  | ReviewWorktreeCustodyMessage
  | ReviewWorktreeReleaseMessage
  | ReviewWorktreeReleaseAck
  | Versioned<{
      type: "hello";
      environmentId: string;
      agentId: string;
      agentIncarnation: string;
      runtimeVersion: string;
      sdkVersion: string;
      clockSampleMs?: number;
      policyDigest: string;
      presets: readonly string[];
      capabilities: readonly string[];
    }>
  | Versioned<{ type: "direct_prepare"; descriptor: ReviewAttemptDescriptor; descriptorDigest: string }>
  | Versioned<{ type: "direct_start"; descriptor: ReviewAttemptDescriptor; descriptorDigest: string }>
  | Versioned<AttemptIdentity & { type: "direct_ready" }>
  | Versioned<AttemptIdentity & { type: "direct_busy" }>
  | Versioned<
      AttemptIdentity & {
        type: "start_ack";
        state: ReviewAgentAttemptState;
        executionClock?: ReviewExecutionClock;
        drainReceipt?: ReviewAgentDrainReceipt;
      }
    >
  | Versioned<
      AttemptIdentity & { type: "cancel_ack"; state: ReviewAgentAttemptState; drainReceipt?: ReviewAgentDrainReceipt }
    >
  | Versioned<
      AttemptIdentity & {
        type: "cancel";
        reason: "stop" | "deadline" | "claim_revoked" | "reconcile" | "operator_requeue";
      }
    >
  | Versioned<ReviewAgentCancelUnknownIdentity & { type: "cancel_unknown" | "operator_cancel_unknown" }>
  | Versioned<
      ReviewAgentCancelUnknownIdentity & {
        type: "cancel_unknown_ack";
        drainReceipt: ReviewAgentDrainReceipt | null;
      }
    >
  | Versioned<
      AttemptIdentity & {
        type: "heartbeat";
        agentIncarnation: string;
        supervisorSequence: number;
        authorizationRemainingMs: number;
      }
    >
  | Versioned<
      AttemptIdentity & {
        type: "authorize";
        agentIncarnation: string;
        authorizationMs: number;
        supervisorSequence?: number;
      }
    >
  | Versioned<AttemptIdentity & { type: "progress"; message: string }>
  | ReviewStatusRequestMessage
  | ReviewStatusResponseMessage
  | ReviewExtensionGrantMessage
  | ReviewExtensionAckMessage
  | Versioned<
      AttemptIdentity & {
        type: "result";
        agentIncarnation: string;
        result: ReviewAgentResult;
        resultDigest: string;
      }
    >
  | Versioned<AttemptIdentity & { type: "result_ack"; resultDigest: string }>
  | Versioned<{
      type: "reconcile";
      attempts: readonly AttemptIdentity[];
      admissionFence?: true;
      operatorRequeue?: true;
      terminalUnknown?: true;
    }>
  | Versioned<{
      type: "reconcile_ack";
      attempts: readonly (AttemptIdentity & {
        state: ReviewAgentAttemptState | "unknown";
        resultDigest: string | null;
        drainReceipt?: ReviewAgentDrainReceipt;
        admissionReceipt?: ReviewAgentAdmissionReceipt;
        executionClock?: ReviewExecutionClock;
        sourceFailure?: ReviewSourceFailure;
        terminalUnknown?: true;
        extensionGrant?: ReviewInventoryExtensionGrant;
      })[];
    }>;

export class ReviewAgentProtocolError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "ReviewAgentProtocolError";
  }
}
function fail(message: string): never {
  throw new ReviewAgentProtocolError(message);
}
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("Expected protocol object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail("Expected plain protocol object");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key)))
    fail("Missing or unknown protocol field");
  return record;
}
function text(value: unknown, maximum: number, empty = false): asserts value is string {
  if (typeof value !== "string" || (!empty && !value.length) || Buffer.byteLength(value) > maximum)
    fail("Invalid or oversized protocol text");
  // Canonicalization also rejects lone UTF-16 surrogates.
  canonicalizeJson(value);
  if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(value)) fail("Protocol text contains control characters");
}
function identity(value: unknown): asserts value is string {
  text(value, 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) fail("Invalid protocol identity");
}
function digest(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) fail("Invalid protocol digest");
}
function integer(value: unknown, minimum: number, maximum: number): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum)
    fail("Invalid protocol integer");
}
function progressSequence(value: unknown): void {
  integer(value, 0, Number.MAX_SAFE_INTEGER);
}
function validateProgressExtensionFields(record: Record<string, unknown>): void {
  progressSequence(record.producerSeq);
  progressSequence(record.milestoneSeq);
  identity(record.grantId);
  if (record.extensionMs !== REVIEW_PROGRESS_EXTENSION_MS) fail("Invalid progress extension duration");
}
function parseInventoryExtensionGrant(value: unknown): ReviewInventoryExtensionGrant {
  const record = object(value, [
    "attemptId",
    "descriptorDigest",
    "agentIncarnation",
    "nonce",
    "producerSeq",
    "milestoneSeq",
    "grantId",
    "extensionMs",
  ]);
  identity(record.attemptId);
  digest(record.descriptorDigest);
  identity(record.agentIncarnation);
  identity(record.nonce);
  validateProgressExtensionFields(record);
  return value as ReviewInventoryExtensionGrant;
}
function validateExecutionClock(value: unknown, state: unknown): void {
  if (state === "unknown" || state === "preparing") fail("Execution clock before admission");
  const clock = object(value, ["startedAtMs", "durationMs", "deadlineMs"]);
  integer(clock.startedAtMs, 0, Number.MAX_SAFE_INTEGER);
  integer(clock.durationMs, 1, 86_400_000);
  integer(clock.deadlineMs, 1, Number.MAX_SAFE_INTEGER);
  if (clock.startedAtMs + clock.durationMs !== clock.deadlineMs) fail("Inconsistent execution clock");
}
function member(value: unknown, choices: readonly string[]): void {
  if (typeof value !== "string" || !choices.includes(value)) fail("Invalid protocol enum");
}
const states = ["preparing", "running", "cancelling", "unresolved", "drained"] as const;
const outcomes = [
  "analysis_completed",
  "checkout_policy_blocked",
  "pr_checkout_rejected",
  "analysis_process_failed",
  "environment_fault",
] as const;
function stringList(value: unknown, maximum: number, identifiers = true): void {
  if (!Array.isArray(value) || value.length > maximum) fail("Invalid protocol list");
  for (const item of value) {
    if (identifiers) identity(item);
    else text(item, 256);
  }
  if (new Set(value).size !== value.length) fail("Duplicate protocol list entry");
}

function pullRequestUrl(value: unknown): void {
  text(value, 2_048);
  if (!value.startsWith("https://") || /[\s\\]/u.test(value)) fail("Invalid admitted pull request URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail("Invalid admitted pull request URL");
  }
  // Match the original spelling as well: URL parsing must not normalize traversal,
  // escaping, credentials or an empty query/fragment into an admitted identity.
  const parts = /^https:\/\/([^/?#]+)(\/[^?#]*)$/.exec(value);
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    !parts ||
    parts[1]!.includes("@") ||
    url.search ||
    url.hash ||
    parts[2] !== url.pathname ||
    !/^\/[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/.test(url.pathname)
  )
    fail("Invalid admitted pull request URL");
  const number = Number(url.pathname.slice(url.pathname.lastIndexOf("/") + 1));
  if (!Number.isSafeInteger(number)) fail("Invalid admitted pull request number");
}

export function parseReviewAttemptDescriptor(value: unknown): ReviewAttemptDescriptor {
  const record = object(value, [
    "attemptId",
    "jobId",
    "environmentId",
    "agentIncarnation",
    "repositoryId",
    ...(value !== null && typeof value === "object" && Object.hasOwn(value, "sourceIdentity")
      ? ["sourceIdentity"]
      : []),
    "pullRequestUrl",
    "headSha",
    "baseSha",
    "admissionDigest",
    "contextDigest",
    "admittedContext",
    "policyDigest",
    "runtimeDigest",
    "preset",
    "deadlineMs",
    "limits",
  ]);
  for (const key of ["attemptId", "jobId", "environmentId", "agentIncarnation"]) identity(record[key]);
  text(record.preset, 256);
  text(record.repositoryId, 256);
  if (/[\s]/u.test(record.repositoryId)) fail("Invalid opaque repository identity");
  pullRequestUrl(record.pullRequestUrl);
  if (Object.hasOwn(record, "sourceIdentity")) {
    // This is a consistency check, not host authorization. The host fetcher
    // separately checks its own approved host before making any request.
    const url = new URL(record.pullRequestUrl as string);
    let source: ReviewSourceIdentity;
    try {
      source = parseReviewSourceIdentity(record.sourceIdentity, url.host);
    } catch {
      fail("Invalid direct review source");
    }
    if (
      url.pathname.toLowerCase() !== `/${source.owner}/${source.name}/pull/${source.pullRequestNumber}` ||
      source.headSha !== record.headSha ||
      source.baseSha !== record.baseSha
    )
      fail("Direct review source does not match attempt");
  }
  for (const key of ["headSha", "baseSha"])
    if (typeof record[key] !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record[key] as string))
      fail("Invalid immutable commit identity");
  if ((record.headSha as string).length !== (record.baseSha as string).length)
    fail("Mixed immutable Git object formats are forbidden");
  for (const key of ["admissionDigest", "contextDigest", "policyDigest", "runtimeDigest"]) digest(record[key]);
  text(record.admittedContext, REVIEW_AGENT_MAX_CONTEXT_BYTES, true);
  if (sha256Hex(record.admittedContext) !== record.contextDigest) fail("Admitted context digest mismatch");
  integer(record.deadlineMs, 1, Number.MAX_SAFE_INTEGER);
  const limits = object(record.limits, ["timeoutMs", "outputBytes", "authorizationMs"]);
  integer(limits.timeoutMs, 1, 86_400_000);
  integer(limits.outputBytes, 1, REVIEW_AGENT_MAX_ANALYSIS_BYTES);
  integer(limits.authorizationMs, 1, REVIEW_AGENT_MAX_AUTHORIZATION_MS);
  return value as ReviewAttemptDescriptor;
}
export function reviewAttemptDescriptorDigest(value: ReviewAttemptDescriptor): string {
  parseReviewAttemptDescriptor(value);
  return sha256Hex(canonicalizeJson(value as unknown as JsonValue));
}
/** Reserved result for owner-proven authorization expiry without analysis. */
export function expiredWithoutAnalysisResult(descriptorDigest: string): ReviewAgentResult {
  digest(descriptorDigest);
  return {
    category: "environment_fault",
    analysis: null,
    diagnostic: `execution_authorization_expired_without_analysis:v1:${descriptorDigest}`,
    sourceDigest: null,
    synthesisDigest: null,
  };
}
/**
 * Closed classification of a final result the worker rejected at its parse boundary.
 * Only the commit binding field is named; every other rule stays worker-local.
 */
export type ReviewResultRejection =
  | { readonly rule: "commit_binding"; readonly field: "baseSha" | "headSha" }
  | { readonly rule: "invalid_result" };
/** Every diagnostic with this prefix is reserved for the closed v1 tokens below. */
const REVIEW_RESULT_REJECTION_PREFIX = "result_rejected:";
const REVIEW_RESULT_REJECTION_TOKENS = {
  "result_rejected:v1:commit_binding:baseSha": { rule: "commit_binding", field: "baseSha" },
  "result_rejected:v1:commit_binding:headSha": { rule: "commit_binding", field: "headSha" },
  "result_rejected:v1:invalid_result": { rule: "invalid_result" },
} as const satisfies Readonly<Record<string, ReviewResultRejection>>;
/** Wire token for a `ReviewResultError`; its rule detail and path never cross the wire. */
export function reviewResultRejectionDiagnostic(error: Pick<ReviewResultError, "code" | "path">): string {
  return error.code === "commit_binding" && (error.path === "baseSha" || error.path === "headSha")
    ? `result_rejected:v1:commit_binding:${error.path}`
    : "result_rejected:v1:invalid_result";
}
/** Exactly one of the closed tokens, otherwise null (absent or generic information). */
export function parseReviewResultRejection(diagnostic: string): ReviewResultRejection | null {
  if (!Object.hasOwn(REVIEW_RESULT_REJECTION_TOKENS, diagnostic)) return null;
  const rejection = REVIEW_RESULT_REJECTION_TOKENS[diagnostic as keyof typeof REVIEW_RESULT_REJECTION_TOKENS];
  return rejection.rule === "commit_binding"
    ? { rule: rejection.rule, field: rejection.field }
    : { rule: rejection.rule };
}
/** Validates a decoded rejection value (e.g. from a durable receipt) against the closed set. */
export function isReviewResultRejection(value: unknown): value is ReviewResultRejection {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  return record.rule === "invalid_result"
    ? keys === "rule"
    : record.rule === "commit_binding" &&
        keys === "field,rule" &&
        (record.field === "baseSha" || record.field === "headSha");
}
/** Controller-authored operator text for a rejection; bounded and free of executor data. */
export function reviewResultRejectionReason(rejection: ReviewResultRejection): string {
  return rejection.rule === "commit_binding"
    ? `Review result rejected: commit binding (${rejection.field})`
    : "Review result rejected: invalid result";
}
export function parseReviewAgentResult(value: unknown): ReviewAgentResult {
  const record = object(value, ["category", "analysis", "diagnostic", "sourceDigest", "synthesisDigest"]);
  member(record.category, outcomes);
  text(record.diagnostic, REVIEW_AGENT_MAX_DIAGNOSTIC_BYTES, true);
  if ((record.diagnostic as string).startsWith(REVIEW_RESULT_REJECTION_PREFIX)) {
    if (parseReviewResultRejection(record.diagnostic as string) === null) fail("Invalid result rejection token");
    if (record.category !== "analysis_process_failed") fail("Result rejection requires analysis_process_failed");
  }
  if (record.category === "analysis_completed") {
    text(record.analysis, REVIEW_AGENT_MAX_ANALYSIS_BYTES);
    digest(record.sourceDigest);
    digest(record.synthesisDigest);
  } else if (record.analysis !== null) fail("Non-analysis outcome cannot carry analysis");
  for (const key of ["sourceDigest", "synthesisDigest"]) if (record[key] !== null) digest(record[key]);
  return value as ReviewAgentResult;
}
export function reviewAgentResultDigest(value: ReviewAgentResult): string {
  parseReviewAgentResult(value);
  return sha256Hex(canonicalizeJson(value as unknown as JsonValue));
}

/** Strict schema validation is shared by the transport and the durable journal. */
export function parseReviewAgentMessage(value: unknown): ReviewAgentMessage {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("Expected protocol message");
  const record = value as Record<string, unknown>;
  if (record.version !== REVIEW_AGENT_PROTOCOL_VERSION) fail("Unsupported review agent protocol version");
  const base = ["version", "type"];
  const attempt = [...base, "attemptId", "descriptorDigest"];
  const scoped = (extra: string[]) => {
    object(record, [...attempt, ...extra]);
    identity(record.attemptId);
    digest(record.descriptorDigest);
  };
  switch (record.type) {
    case "hello":
      object(record, [
        ...base,
        "environmentId",
        "agentId",
        "agentIncarnation",
        "runtimeVersion",
        "sdkVersion",
        "policyDigest",
        "presets",
        "capabilities",
        ...(Object.hasOwn(record, "clockSampleMs") ? ["clockSampleMs"] : []),
      ]);
      if (Object.hasOwn(record, "clockSampleMs")) integer(record.clockSampleMs, 1, Number.MAX_SAFE_INTEGER);
      for (const key of ["environmentId", "agentId", "agentIncarnation"]) identity(record[key]);
      for (const key of ["runtimeVersion", "sdkVersion"]) {
        text(record[key], 128);
        if (!/^[A-Za-z0-9][A-Za-z0-9._:+-]*$/.test(record[key] as string)) fail("Invalid runtime version");
      }
      digest(record.policyDigest);
      stringList(record.presets, 64, false);
      stringList(record.capabilities, 32);
      break;
    case "worktree_custody":
    case "worktree_release":
    case "worktree_release_ack": {
      const common = ["environmentId", "agentIncarnation", "markerDigest"];
      scoped([
        ...common,
        ...(record.type === "worktree_custody"
          ? [
              "workspaceRoot",
              "checkoutName",
              "drained",
              ...(Object.hasOwn(record, "custodyDisposition") ? ["custodyDisposition"] : []),
              ...(Object.hasOwn(record, "resultDigest") ? ["resultDigest"] : []),
            ]
          : record.type === "worktree_release"
            ? ["requestId"]
            : ["requestId", "outcome", "drained"]),
      ]);
      identity(record.environmentId);
      identity(record.agentIncarnation);
      digest(record.markerDigest);
      if (record.type === "worktree_custody") {
        if (Object.hasOwn(record, "custodyDisposition"))
          member(record.custodyDisposition, ["normal_success", "operator_hold"]);
        if (Object.hasOwn(record, "resultDigest")) digest(record.resultDigest);
        text(record.workspaceRoot, 4096);
        text(record.checkoutName, 255);
        if (
          !(record.workspaceRoot as string).startsWith("/") ||
          (record.workspaceRoot as string).split("/").includes("..") ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(record.checkoutName as string) ||
          record.checkoutName === "." ||
          record.checkoutName === ".."
        )
          fail("Invalid host custody path");
      } else identity(record.requestId);
      if (record.type !== "worktree_release" && typeof record.drained !== "boolean")
        fail("Invalid custody drain state");
      if (record.type === "worktree_release_ack") {
        member(record.outcome, ["reclaimed", "gone", "refused"]);
        if (record.outcome !== "refused" && record.drained !== true)
          fail("Released worktree requires host drain proof");
      }
      break;
    }
    case "direct_prepare":
    case "direct_start": {
      object(record, [...base, "descriptor", "descriptorDigest"]);
      digest(record.descriptorDigest);
      const descriptor = parseReviewAttemptDescriptor(record.descriptor);
      if (!descriptor.sourceIdentity || reviewAttemptDescriptorDigest(descriptor) !== record.descriptorDigest)
        fail("Invalid direct source descriptor");
      break;
    }
    case "direct_busy":
    case "direct_ready":
      scoped([]);
      break;
    case "start_ack":
    case "cancel_ack": {
      const clock = record.type === "start_ack" && Object.hasOwn(record, "executionClock");
      scoped([
        "state",
        ...(Object.hasOwn(record, "drainReceipt") ? ["drainReceipt"] : []),
        ...(clock ? ["executionClock"] : []),
      ]);
      if (clock) validateExecutionClock(record.executionClock, record.state);
      member(record.state, states);
      if (Object.hasOwn(record, "drainReceipt")) {
        const receipt = parseReviewAgentDrainReceipt(record.drainReceipt);
        if (
          record.state !== "drained" ||
          receipt.attemptId !== record.attemptId ||
          receipt.descriptorDigest !== record.descriptorDigest
        )
          fail("Drain receipt does not match drained attempt");
      }
      break;
    }
    case "cancel_unknown":
    case "operator_cancel_unknown":
    case "cancel_unknown_ack": {
      scoped([
        "environmentId",
        "agentId",
        "agentIncarnation",
        ...(record.type === "cancel_unknown_ack" ? ["drainReceipt"] : []),
      ]);
      for (const key of ["environmentId", "agentId", "agentIncarnation"]) identity(record[key]);
      if (record.type === "cancel_unknown_ack" && record.drainReceipt !== null) {
        const receipt = parseReviewAgentDrainReceipt(record.drainReceipt);
        if (
          receipt.evidence !== "not_started" ||
          ["attemptId", "descriptorDigest", "environmentId", "agentId", "agentIncarnation"].some(
            (key) => receipt[key as keyof ReviewAgentDrainReceipt] !== record[key],
          )
        )
          fail("Cancel-unknown receipt conflicts with original identity");
      }
      break;
    }
    case "cancel":
      scoped(["reason"]);
      member(record.reason, ["stop", "deadline", "claim_revoked", "reconcile", "operator_requeue"]);
      break;
    case "heartbeat":
      scoped(["agentIncarnation", "supervisorSequence", "authorizationRemainingMs"]);
      identity(record.agentIncarnation);
      integer(record.supervisorSequence, 1, Number.MAX_SAFE_INTEGER);
      integer(record.authorizationRemainingMs, 0, REVIEW_AGENT_MAX_AUTHORIZATION_MS);
      break;
    case "authorize":
      scoped([
        "agentIncarnation",
        "authorizationMs",
        ...("supervisorSequence" in record ? ["supervisorSequence"] : []),
      ]);
      if ("supervisorSequence" in record) integer(record.supervisorSequence, 1, Number.MAX_SAFE_INTEGER);
      identity(record.agentIncarnation);
      integer(record.authorizationMs, 1, REVIEW_AGENT_MAX_AUTHORIZATION_MS);
      break;
    case "progress":
      scoped(["message"]);
      text(record.message, 4_096, true);
      break;
    case "status_request":
      scoped(["agentIncarnation", "nonce"]);
      identity(record.agentIncarnation);
      identity(record.nonce);
      break;
    case "status_response":
      scoped([
        "agentIncarnation",
        "nonce",
        "verdict",
        "producerSeq",
        "milestoneSeq",
        "milestoneAgeMs",
        "reason",
        "phase",
      ]);
      identity(record.agentIncarnation);
      identity(record.nonce);
      member(record.verdict, REVIEW_PROGRESS_VERDICTS);
      progressSequence(record.producerSeq);
      progressSequence(record.milestoneSeq);
      if (record.milestoneAgeMs !== null) progressSequence(record.milestoneAgeMs);
      member(record.reason, REVIEW_PROGRESS_REASONS);
      member(record.phase, REVIEW_PROGRESS_PHASES);
      break;
    case "extension_grant":
    case "extension_ack":
      scoped(["agentIncarnation", "nonce", "producerSeq", "milestoneSeq", "grantId", "extensionMs"]);
      identity(record.agentIncarnation);
      identity(record.nonce);
      validateProgressExtensionFields(record);
      break;
    case "result":
      scoped(["agentIncarnation", "result", "resultDigest"]);
      identity(record.agentIncarnation);
      digest(record.resultDigest);
      if (reviewAgentResultDigest(parseReviewAgentResult(record.result)) !== record.resultDigest)
        fail("Attempt result digest mismatch");
      break;
    case "result_ack":
      scoped(["resultDigest"]);
      digest(record.resultDigest);
      break;
    case "reconcile":
    case "reconcile_ack": {
      object(record, [
        ...base,
        "attempts",
        ...(record.type === "reconcile" && Object.hasOwn(record, "admissionFence") ? ["admissionFence"] : []),
        ...(record.type === "reconcile" && Object.hasOwn(record, "operatorRequeue") ? ["operatorRequeue"] : []),
        ...(record.type === "reconcile" && Object.hasOwn(record, "terminalUnknown") ? ["terminalUnknown"] : []),
      ]);
      if (Object.hasOwn(record, "admissionFence") && record.admissionFence !== true)
        fail("Invalid admission fence opt-in");
      if (
        Object.hasOwn(record, "operatorRequeue") &&
        (record.operatorRequeue !== true || record.admissionFence !== true)
      )
        fail("Invalid operator requeue opt-in");
      if (Object.hasOwn(record, "terminalUnknown") && record.terminalUnknown !== true)
        fail("Invalid terminal unknown opt-in");
      if (!Array.isArray(record.attempts) || record.attempts.length > REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS)
        fail("Oversized reconciliation page");
      const seen = new Set<string>();
      for (const item of record.attempts) {
        const entry = object(
          item,
          record.type === "reconcile"
            ? ["attemptId", "descriptorDigest"]
            : [
                "attemptId",
                "descriptorDigest",
                "state",
                "resultDigest",
                ...(item !== null && typeof item === "object" && Object.hasOwn(item, "executionClock")
                  ? ["executionClock"]
                  : []),
                ...(item !== null && typeof item === "object" && Object.hasOwn(item, "sourceFailure")
                  ? ["sourceFailure"]
                  : []),
                ...(item !== null && typeof item === "object" && Object.hasOwn(item, "drainReceipt")
                  ? ["drainReceipt"]
                  : []),
                ...(item !== null && typeof item === "object" && Object.hasOwn(item, "admissionReceipt")
                  ? ["admissionReceipt"]
                  : []),
                ...(item !== null && typeof item === "object" && Object.hasOwn(item, "terminalUnknown")
                  ? ["terminalUnknown"]
                  : []),
                ...(item !== null && typeof item === "object" && Object.hasOwn(item, "extensionGrant")
                  ? ["extensionGrant"]
                  : []),
              ],
        );
        identity(entry.attemptId);
        digest(entry.descriptorDigest);
        if (seen.has(entry.attemptId)) fail("Duplicate reconciliation attempt");
        seen.add(entry.attemptId);
        if (record.type === "reconcile_ack") {
          member(entry.state, [...states, "unknown"]);
          if (Object.hasOwn(entry, "executionClock")) validateExecutionClock(entry.executionClock, entry.state);
          if (entry.resultDigest !== null) digest(entry.resultDigest);
          if (entry.state === "unknown" && entry.resultDigest !== null) fail("Unknown attempt cannot have a result");
          if (Object.hasOwn(entry, "sourceFailure")) {
            member(entry.sourceFailure, REVIEW_SOURCE_FAILURES);
            if (entry.state !== "drained" || entry.resultDigest !== null)
              fail("Source failure requires a drained attempt without a result");
          }
          if (Object.hasOwn(entry, "terminalUnknown")) {
            if (
              entry.terminalUnknown !== true ||
              entry.state !== "drained" ||
              entry.resultDigest !== null ||
              !Object.hasOwn(entry, "drainReceipt") ||
              parseReviewAgentDrainReceipt(entry.drainReceipt).evidence !== "supervisor_drained"
            )
              fail("Terminal unknown requires supervisor drain and no result");
          }
          if (Object.hasOwn(entry, "admissionReceipt")) {
            const receipt = parseReviewAgentAdmissionReceipt(entry.admissionReceipt);
            if (receipt.decision !== "admitted" && Object.hasOwn(entry, "executionClock"))
              fail("Execution clock contradicts admission decision");
            if (
              receipt.attemptId !== entry.attemptId ||
              receipt.descriptorDigest !== entry.descriptorDigest ||
              entry.state === "unknown"
            )
              fail("Admission receipt conflicts with attempt");
            if (entry.terminalUnknown === true) {
              const drain = parseReviewAgentDrainReceipt(entry.drainReceipt);
              if (
                receipt.decision !== "admitted" ||
                receipt.closedNoResult ||
                ["attemptId", "descriptorDigest", "environmentId", "agentId", "agentIncarnation"].some(
                  (key) =>
                    receipt[key as keyof ReviewAgentAdmissionReceipt] !== drain[key as keyof ReviewAgentDrainReceipt],
                )
              )
                fail("Terminal unknown conflicts with admission ownership");
            }
            if (receipt.closedNoResult) {
              if (entry.state !== "drained" || entry.resultDigest !== null || !Object.hasOwn(entry, "drainReceipt"))
                fail("Closed no-result requires drain and no result");
              const drain = parseReviewAgentDrainReceipt(entry.drainReceipt);
              if (
                ["attemptId", "descriptorDigest", "environmentId", "agentId", "agentIncarnation"].some(
                  (key) =>
                    receipt[key as keyof ReviewAgentAdmissionReceipt] !== drain[key as keyof ReviewAgentDrainReceipt],
                )
              )
                fail("Admission and drain owners conflict");
            }
          }
          if (Object.hasOwn(entry, "drainReceipt")) {
            const receipt = parseReviewAgentDrainReceipt(entry.drainReceipt);
            if (
              entry.state !== "drained" ||
              receipt.attemptId !== entry.attemptId ||
              receipt.descriptorDigest !== entry.descriptorDigest
            )
              fail("Drain receipt does not match drained attempt");
          }
          if (Object.hasOwn(entry, "extensionGrant")) {
            const grant = parseInventoryExtensionGrant(entry.extensionGrant);
            if (grant.attemptId !== entry.attemptId || grant.descriptorDigest !== entry.descriptorDigest)
              fail("Inventory extension grant conflicts with attempt binding");
          }
        }
      }
      break;
    }
    default:
      fail("Unknown review agent message type");
  }
  // This also bounds direct API callers, not just frames received from a stream.
  if (Buffer.byteLength(canonicalizeJson(value as JsonValue)) > REVIEW_AGENT_MAX_FRAME_BYTES)
    fail("Review agent frame exceeds byte budget");
  return value as ReviewAgentMessage;
}

export function encodeReviewAgentFrame(message: ReviewAgentMessage): Buffer {
  parseReviewAgentMessage(message);
  const payload = Buffer.from(canonicalizeJson(message as unknown as JsonValue), "utf8");
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length);
  payload.copy(frame, 4);
  return frame;
}

/** One-frame bounded storage; SSH shell noise, invalid UTF-8 and truncated frames fail closed. */
export class ReviewAgentFrameDecoder {
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private payload: Buffer | null = null;
  private payloadBytes = 0;
  private failed = false;
  private finished = false;

  push(chunk: Uint8Array): ReviewAgentMessage[] {
    if (this.failed || this.finished) fail("Review agent decoder is closed");
    const messages: ReviewAgentMessage[] = [];
    // A caller must drain each bounded read; never retain an unbounded parsed-message batch.
    if (chunk.byteLength > REVIEW_AGENT_MAX_FRAME_BYTES + 4) {
      this.failed = true;
      fail("Review agent input chunk exceeds byte budget");
    }
    let offset = 0;
    try {
      while (offset < chunk.byteLength) {
        if (this.payload === null) {
          const count = Math.min(4 - this.headerBytes, chunk.byteLength - offset);
          this.header.set(chunk.subarray(offset, offset + count), this.headerBytes);
          this.headerBytes += count;
          offset += count;
          if (this.headerBytes !== 4) continue;
          const length = this.header.readUInt32BE();
          if (length === 0 || length > REVIEW_AGENT_MAX_FRAME_BYTES) fail("Invalid review agent frame length");
          this.payload = Buffer.allocUnsafe(length);
          this.payloadBytes = 0;
        }
        const count = Math.min(this.payload.length - this.payloadBytes, chunk.byteLength - offset);
        this.payload.set(chunk.subarray(offset, offset + count), this.payloadBytes);
        offset += count;
        this.payloadBytes += count;
        if (this.payloadBytes !== this.payload.length) continue;
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(this.payload);
        const message = parseReviewAgentMessage(JSON.parse(text));
        // A unique spelling rejects duplicate JSON keys and parser-differential identities.
        if (canonicalizeJson(message as unknown as JsonValue) !== text) fail("Noncanonical review agent frame");
        messages.push(message);
        this.payload = null;
        this.headerBytes = 0;
        this.payloadBytes = 0;
      }
      return messages;
    } catch (error) {
      this.failed = true;
      this.payload = null;
      if (error instanceof ReviewAgentProtocolError) throw error;
      fail("Invalid review agent JSON or UTF-8");
    }
  }
  finish(): void {
    if (this.failed || this.finished) fail("Review agent decoder is closed");
    this.finished = true;
    if (this.headerBytes !== 0 || this.payload !== null) {
      this.payload = null;
      this.failed = true;
      fail("Truncated review agent frame");
    }
  }
}
