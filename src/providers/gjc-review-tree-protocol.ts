import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import {
  attemptDescriptorV2Digest,
  canonicalAttemptDescriptorV2,
  REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
  type AttemptDescriptorV2,
  type ReviewTreeLaneV2,
  type TreeRecoverySnapshotV2,
} from "../storage/repository-types.js";
import type { LaneSemanticResultV1 } from "../runtime/gjc-review-tree-worker.js";
export type { ReviewTreeLaneV2 } from "../storage/repository-types.js";

/** Protocol v2 is a length-prefixed, authenticated, closed JSON protocol. */
export const GJC_REVIEW_TREE_PROTOCOL_VERSION_V2 = 2 as const;
export const GJC_REVIEW_TREE_BROKER_FD_V2 = 3 as const;
export const GJC_REVIEW_TREE_FRAME_HEADER_BYTES_V2 = 4 as const;
export const GJC_REVIEW_TREE_MAX_FRAME_BYTES_V2 = 1_048_576 as const;
export const GJC_REVIEW_TREE_MAX_TREE_BUFFERED_BYTES_V2 = 16_777_216 as const;
export const GJC_REVIEW_TREE_MAX_STREAM_BUFFERED_BYTES_V2 = 2_097_152 as const;
export const GJC_REVIEW_TREE_MAX_DESCRIPTOR_BYTES_V2 = 4_096 as const;
export const GJC_REVIEW_TREE_MAX_CHECKPOINT_BYTES_V2 = 1_048_576 as const;
export const GJC_REVIEW_TREE_MAX_IRC_BYTES_V2 = 4_096 as const;
export const GJC_REVIEW_TREE_MAX_LIFECYCLE_BYTES_V2 = 16_384 as const;

export const REVIEW_TREE_PROTOCOL_VERSION_V2 = GJC_REVIEW_TREE_PROTOCOL_VERSION_V2;
export const REVIEW_TREE_MAX_FRAME_BYTES_V2 = GJC_REVIEW_TREE_MAX_FRAME_BYTES_V2;
export const ATTEMPT_DESCRIPTOR_MAX_BYTES_V2 = GJC_REVIEW_TREE_MAX_DESCRIPTOR_BYTES_V2;

export const REVIEW_TREE_LANES_V2 = Object.freeze(["A1", "A2", "A3", "A4", "A5"] as const);
export type ReviewTreeStreamV2 = "control" | "master" | ReviewTreeLaneV2;
export type ReviewTreeRoleV2 = "master" | ReviewTreeLaneV2;

export interface TreeProtocolLimitsV2 {
  readonly maxFrameBytes: number;
  readonly maxTreeBufferedBytes: number;
  readonly maxStreamBufferedBytes: number;
  readonly maxConcurrentChildren: number;
  readonly maxConcurrentModelRequests: number;
  readonly maxModelRequestsPerTree: number;
  readonly maxModelEventsPerRequest: number;
  readonly maxModelBytesPerRequest: number;
  readonly maxModelEventsPerTree: number;
  readonly maxModelBytesPerTree: number;
  readonly maxEvidenceReadBytes: number;
  readonly maxEvidenceRequestsPerAttempt: number;
  readonly maxCheckpointBytes: number;
  readonly maxIrcBytesPerEnvelope: number;
  readonly maxIrcEnvelopesPerAttempt: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly modelRequestTimeoutMs: number;
  readonly treeLifetimeMs: number;
}

export const GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2: TreeProtocolLimitsV2 = Object.freeze({
  maxFrameBytes: GJC_REVIEW_TREE_MAX_FRAME_BYTES_V2,
  maxTreeBufferedBytes: GJC_REVIEW_TREE_MAX_TREE_BUFFERED_BYTES_V2,
  maxStreamBufferedBytes: GJC_REVIEW_TREE_MAX_STREAM_BUFFERED_BYTES_V2,
  maxConcurrentChildren: 5,
  maxConcurrentModelRequests: 5,
  maxModelRequestsPerTree: 64,
  maxModelEventsPerRequest: 10_000,
  maxModelBytesPerRequest: 16_777_216,
  maxModelEventsPerTree: 50_000,
  maxModelBytesPerTree: 67_108_864,
  maxEvidenceReadBytes: 1_000_000,
  maxEvidenceRequestsPerAttempt: 256,
  maxCheckpointBytes: GJC_REVIEW_TREE_MAX_CHECKPOINT_BYTES_V2,
  maxIrcBytesPerEnvelope: GJC_REVIEW_TREE_MAX_IRC_BYTES_V2,
  maxIrcEnvelopesPerAttempt: 64,
  heartbeatIntervalMs: 10_000,
  heartbeatTimeoutMs: 30_000,
  modelRequestTimeoutMs: 300_000,
  treeLifetimeMs: 1_800_000,
});
export const DEFAULT_TREE_PROTOCOL_LIMITS_V2 = GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2;

export type GjcReviewTreeProtocolDiagnosticCode =
  | "frame_malformed"
  | "frame_oversized"
  | "utf8_invalid"
  | "json_invalid"
  | "message_invalid"
  | "schema_version_mismatch"
  | "identity_mismatch"
  | "stale_epoch"
  | "sequence_replay"
  | "sequence_out_of_order"
  | "descriptor_invalid"
  | "descriptor_oversized"
  | "descriptor_mismatch"
  | "checkpoint_conflict"
  | "stream_overflow"
  | "tree_overflow"
  | "request_replay"
  | "request_mismatch"
  | "state_invalid"
  | "credential_payload"
  | "host_path_payload"
  | "handshake_invalid"
  | "protocol_closed";

export class GjcReviewTreeProtocolError extends Error {
  readonly diagnosticCode: GjcReviewTreeProtocolDiagnosticCode;
  constructor(code: GjcReviewTreeProtocolDiagnosticCode, message: string) {
    super(`gjc_review_tree_protocol_v2: ${message}`);
    this.name = "GjcReviewTreeProtocolError";
    this.diagnosticCode = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type ReviewTreeFrameHeaderV2 = Readonly<{
  readonly version: 2;
  readonly treeAuthorityId: string;
  readonly connectionId: string;
  readonly connectionEpoch: number;
  readonly streamId: ReviewTreeStreamV2;
  readonly sequence: number;
}>;

type MasterFrameHeader = ReviewTreeFrameHeaderV2 & Readonly<{ readonly sdkMasterSessionId: string }>;
type ChildFrameHeader = MasterFrameHeader & Readonly<{
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly childSessionId: string;
  readonly taskId: string;
  readonly descriptorDigest?: string;
}>;

export type ReviewTreeChallengeFrameV2 = ReviewTreeFrameHeaderV2 & Readonly<{
  readonly type: "challenge";
  readonly authorityDigest: string;
  readonly snapshotDigest: string;
  readonly limitsDigest: string;
  readonly nonce: string;
}>;
export type ReviewTreeChallengeResponseFrameV2 = ReviewTreeFrameHeaderV2 & Readonly<{
  readonly type: "challenge_response";
  readonly nonce: string;
}>;
export type ReviewTreeSessionReadyFrameV2 = ReviewTreeFrameHeaderV2 & Readonly<{
  readonly type: "session_ready";
  readonly sdkMasterSessionId: string;
}>;
export type ReviewTreeSessionReadyAckFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "session_ready_ack";
  readonly authorityDigest: string;
  readonly snapshotDigest: string;
  readonly limitsDigest: string;
}>;

export type ReviewTreeModelRequestFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "model_request";
  readonly requestId: string;
  readonly role: ReviewTreeRoleV2;
  readonly context: JsonValue;
  readonly maxTokens: number;
  readonly lane?: ReviewTreeLaneV2;
  readonly attemptId?: string;
  readonly childSessionId?: string;
  readonly taskId?: string;
  readonly descriptorDigest?: string;
}>;
export type ReviewTreeModelEventFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "model_event";
  readonly requestId: string;
  readonly event: JsonValue;
  readonly eventSequence: number;
}>;
export type ReviewTreeModelEndFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "model_end";
  readonly requestId: string;
  readonly reason: "stop" | "length" | "tool_use" | "error" | "cancelled";
  readonly usage?: JsonValue;
}>;
export type ReviewTreeModelCancelFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "model_cancel";
  readonly requestId: string;
  readonly cause: "timeout" | "steering" | "tree_cancelled" | "shutdown";
}>;
export type ReviewTreeModelCancelledFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "model_cancelled";
  readonly requestId: string;
  readonly cause: "timeout" | "steering" | "tree_cancelled" | "shutdown";
}>;

export const GJC_REVIEW_TREE_EVIDENCE_OPERATIONS_V2 = Object.freeze(["manifest", "read_diff", "read_file", "ci_summary", "pr_metadata", "intent_projection"] as const);
export type ReviewTreeEvidenceOperationV2 = (typeof GJC_REVIEW_TREE_EVIDENCE_OPERATIONS_V2)[number];
export type ReviewTreeEvidenceReadFrameV2 = ChildFrameHeader & Readonly<{
  readonly type: "evidence_read";
  readonly requestId: string;
  readonly operation: ReviewTreeEvidenceOperationV2;
  readonly path?: string;
  readonly offset?: number;
  readonly length?: number;
}>;
export type ReviewTreeEvidenceResultFrameV2 = ChildFrameHeader & Readonly<{
  readonly type: "evidence_result";
  readonly requestId: string;
  readonly operation: ReviewTreeEvidenceOperationV2;
  readonly resultDigest: string;
  readonly value: JsonValue;
  readonly offset: number;
  readonly bytesRead: number;
  readonly eof: boolean;
  readonly path?: string;
}>;

export type ReviewTreeAttemptBatchRequestFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "attempt_batch_request";
  readonly lanes: readonly ReviewTreeLaneV2[];
  readonly snapshotDigest: string;
}>;
export type ReviewTreeAttemptBatchGrantFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "attempt_batch_grant";
  readonly descriptors: readonly AttemptDescriptorV2[];
}>;
export type ReviewTreeChildLifecycleFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "child_lifecycle";
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly event: "allocated" | "bound" | "running" | "terminal";
  readonly launchNonce?: string;
  readonly childSessionId?: string;
  readonly taskId?: string;
  readonly status?: "COMPLETE" | "INCONCLUSIVE" | "FAILED" | "CANCELLED";
  readonly artifactDigest?: string;
  readonly failureClass?: string;
}>;

export type ReviewTreeArtifactCheckpointFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "artifact_checkpoint";
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly checkpointKey: string;
  readonly semanticDigest: string;
  readonly semantic: LaneSemanticResultV1;
}>;
export type ReviewTreeArtifactAckFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "artifact_ack";
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly checkpointKey: string;
  readonly artifactDigest: string;
  readonly rawEvidenceDigest?: string;
  readonly receiptLedgerDigest?: string;
  readonly validatedFindingsDigest?: string;
}>;
export type ReviewTreeArtifactRejectFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "artifact_reject";
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly checkpointKey: string;
  readonly artifactDigest: string;
  readonly rejectCode: "schema_invalid" | "descriptor_mismatch" | "checkpoint_conflict" | "stale_authority";
}>;

/** Each terminal observation is descriptor- and native-child-bound before host persistence. */
export type ReviewTreeTerminalObservationFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "terminal_observation";
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly childSessionId: string;
  readonly taskId: string;
  readonly terminalClass: "valid" | "malformed" | "completed_invalid" | "failed" | "aborted";
  readonly semanticDigest?: string;
  readonly semantic?: LaneSemanticResultV1;
  readonly detailDigest: string;
}>;
export type ReviewTreeTerminalAckFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "terminal_ack";
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly childSessionId: string;
  readonly taskId: string;
  readonly terminalClass: ReviewTreeTerminalObservationFrameV2["terminalClass"];
  readonly detailDigest: string;
}>;

/** Bounded host-mediated semantic adjudication; the master never supplies findings or IDs. */
export type ReviewTreeAdjudicationAllocateFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "adjudication_allocate";
  readonly engineBindingDigest: string;
  readonly rawEvidenceDigest: string;
  readonly receiptLedgerDigest: string;
  readonly validatedFindingsDigest: string;
}>;
export type ReviewTreeAdjudicationRequestFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "adjudication_request";
  readonly adjudicationAttemptId: string;
  readonly attempt: number;
  readonly engineBindingDigest: string;
  readonly rawEvidenceDigest: string;
  readonly receiptLedgerDigest: string;
  readonly validatedFindingsDigest: string;
  readonly request: JsonValue;
}>;
export type ReviewTreeAdjudicationSubmitFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "adjudication_submit";
  readonly adjudicationAttemptId: string;
  readonly engineBindingDigest: string;
  readonly rawEvidenceDigest: string;
  readonly receiptLedgerDigest: string;
  readonly validatedFindingsDigest: string;
  readonly candidate: JsonValue;
  readonly candidateDigest: string;
}>;
export type ReviewTreeAdjudicationAckFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "adjudication_ack";
  readonly adjudicationAttemptId: string;
  readonly candidateDigest: string;
  readonly acceptedAdjudicationDigest: string;
  readonly finalEvidenceDigest: string;
}>;
export type ReviewTreeAdjudicationRejectFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "adjudication_reject";
  readonly adjudicationAttemptId: string;
  readonly candidateDigest?: string;
  readonly rejectCode: "schema_invalid" | "evidence_digest_mismatch" | "ineligible_disposition" | "semantic_disagreement" | "timeout" | "exhausted";
}>;
export type ReviewTreeOwnerConfirmationFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "owner_confirmation";
  readonly reasonCode: string;
}>;

export type ReviewTreeRetryRequestFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "retry_request";
  readonly lane: ReviewTreeLaneV2;
  readonly priorAttemptId: string;
  readonly priorArtifactDigest: string;
  readonly failureClass: string;
}>;
export type ReviewTreeRetryPermitFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "retry_permit";
  readonly lane: ReviewTreeLaneV2;
  readonly permitId: string;
  readonly priorAttemptId: string;
  readonly priorArtifactDigest: string;
  readonly descriptor: AttemptDescriptorV2;
  readonly failureClass: string;
}>;
export type ReviewTreeRetryRejectFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "retry_reject";
  readonly lane: ReviewTreeLaneV2;
  readonly priorAttemptId: string;
  readonly rejectCode: "not_retryable" | "exhausted" | "stale_authority" | "descriptor_conflict";
}>;

export type ReviewTreeIrcSendFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "irc_send";
  readonly envelopeId: string;
  readonly steeringSequence: number;
  readonly fromRole: "master";
  readonly toLane: ReviewTreeLaneV2;
  readonly text: string;
  readonly textDigest: string;
}>;
export type ReviewTreeIrcDeliverFrameV2 = ChildFrameHeader & Readonly<{
  readonly type: "irc_deliver";
  readonly envelopeId: string;
  readonly steeringSequence: number;
  readonly fromRole: "master";
  readonly toLane: ReviewTreeLaneV2;
  readonly text: string;
  readonly textDigest: string;
}>;
export type ReviewTreeIrcAckFrameV2 = ChildFrameHeader & Readonly<{
  readonly type: "irc_ack";
  readonly envelopeId: string;
  readonly steeringSequence: number;
  readonly textDigest: string;
}>;

export type ReviewTreeSynthesisRequestFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "synthesis_request";
  readonly synthesisAttemptId: string;
  readonly candidate: JsonValue;
  readonly candidateDigest: string;
}>;
export type ReviewTreeSynthesisAckFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "synthesis_ack";
  readonly synthesisAttemptId: string;
  readonly candidateDigest: string;
  readonly acceptedSynthesisDigest: string;
  readonly publicationIntentId: string;
}>;
export type ReviewTreeSynthesisRejectFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "synthesis_reject";
  readonly synthesisAttemptId: string;
  readonly candidateDigest: string;
  readonly rejectCode: "schema_invalid" | "evidence_digest_mismatch" | "axis_verdict_mismatch" | "summary_binding_mismatch" | "stale_authority" | "sdk_protocol_failure" | "exhausted";
}>;
export type ReviewTreeFinalizationRequestFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "finalization_request";
  readonly acceptedSynthesisDigest: string;
  readonly publicationIdentityDigest: string;
}>;
export type ReviewTreeFinalizationAckFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "finalization_ack";
  readonly acceptedSynthesisDigest: string;
  readonly publicationIdentityDigest: string;
  readonly state: "COMPLETED" | "FINALIZING" | "CANCELLED";
}>;

export type ReviewTreeRecoverySnapshotFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "recovery_snapshot";
  readonly priorConnectionEpoch: number;
  readonly snapshot: TreeRecoverySnapshotV2;
}>;
export type ReviewTreeRecoveryAckFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "recovery_ack";
  readonly priorConnectionEpoch: number;
  readonly lastDurableSequences: readonly { readonly streamId: string; readonly sequence: number }[];
}>;
export type ReviewTreeHeartbeatFrameV2 = MasterFrameHeader & Readonly<{
  readonly type: "heartbeat" | "heartbeat_ack";
  readonly leaseEpoch: number;
  readonly counter: number;
}>;
export type ReviewTreeProtocolErrorFrameV2 = ReviewTreeFrameHeaderV2 & Readonly<{
  readonly type: "protocol_error";
  readonly code: GjcReviewTreeProtocolDiagnosticCode;
  readonly offendingType?: string;
  readonly requestId?: string;
}>;

export type ReviewTreeFrameV2 =
  | ReviewTreeChallengeFrameV2
  | ReviewTreeChallengeResponseFrameV2
  | ReviewTreeSessionReadyFrameV2
  | ReviewTreeSessionReadyAckFrameV2
  | ReviewTreeModelRequestFrameV2
  | ReviewTreeModelEventFrameV2
  | ReviewTreeModelEndFrameV2
  | ReviewTreeModelCancelFrameV2
  | ReviewTreeModelCancelledFrameV2
  | ReviewTreeEvidenceReadFrameV2
  | ReviewTreeEvidenceResultFrameV2
  | ReviewTreeAttemptBatchRequestFrameV2
  | ReviewTreeAttemptBatchGrantFrameV2
  | ReviewTreeChildLifecycleFrameV2
  | ReviewTreeArtifactCheckpointFrameV2
  | ReviewTreeArtifactAckFrameV2
  | ReviewTreeArtifactRejectFrameV2
  | ReviewTreeTerminalObservationFrameV2
  | ReviewTreeTerminalAckFrameV2
  | ReviewTreeAdjudicationAllocateFrameV2
  | ReviewTreeAdjudicationRequestFrameV2
  | ReviewTreeAdjudicationSubmitFrameV2
  | ReviewTreeAdjudicationAckFrameV2
  | ReviewTreeAdjudicationRejectFrameV2
  | ReviewTreeOwnerConfirmationFrameV2
  | ReviewTreeRetryRequestFrameV2
  | ReviewTreeRetryPermitFrameV2
  | ReviewTreeRetryRejectFrameV2
  | ReviewTreeIrcSendFrameV2
  | ReviewTreeIrcDeliverFrameV2
  | ReviewTreeIrcAckFrameV2
  | ReviewTreeSynthesisRequestFrameV2
  | ReviewTreeSynthesisAckFrameV2
  | ReviewTreeSynthesisRejectFrameV2
  | ReviewTreeFinalizationRequestFrameV2
  | ReviewTreeFinalizationAckFrameV2
  | ReviewTreeRecoverySnapshotFrameV2
  | ReviewTreeRecoveryAckFrameV2
  | ReviewTreeHeartbeatFrameV2
  | ReviewTreeProtocolErrorFrameV2;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const digestPattern = /^[0-9a-f]{64}$/;
const noncePattern = /^[0-9a-f]{64}$/;
const pathPattern = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]{1,4096}$/;
const idPattern = /^[A-Za-z0-9._:@+\-/]{1,256}$/;
const streamIds = new Set<ReviewTreeStreamV2>(["control", "master", ...REVIEW_TREE_LANES_V2]);
const credentialKeys = new Set(["credential", "credentials", "token", "accessToken", "refreshToken", "password", "secret", "authorization", "apiKey", "leaseToken"]);
const hostPathKeys = new Set(["statePath", "hostPath", "worktreePath", "factsPath", "databasePath", "configPath", "operatorHome"]);
const protocolErrorCodes = new Set<GjcReviewTreeProtocolDiagnosticCode>(["frame_malformed", "frame_oversized", "utf8_invalid", "json_invalid", "message_invalid", "schema_version_mismatch", "identity_mismatch", "stale_epoch", "sequence_replay", "sequence_out_of_order", "descriptor_invalid", "descriptor_oversized", "descriptor_mismatch", "checkpoint_conflict", "stream_overflow", "tree_overflow", "request_replay", "request_mismatch", "state_invalid", "credential_payload", "host_path_payload", "handshake_invalid", "protocol_closed"]);

function fail(code: GjcReviewTreeProtocolDiagnosticCode, message: string): never {
  throw new GjcReviewTreeProtocolError(code, message);
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function loneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { i += 1; continue; }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}
function keys(value: Record<string, unknown>, expected: readonly string[], label: string): void {
  const set = new Set(expected);
  const actual = Object.keys(value);
  if (actual.length !== set.size || actual.some((key) => !set.has(key))) fail("message_invalid", `${label} must be a closed object`);
}
function stringValue(value: unknown, label: string, max = 4096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || loneSurrogate(value) || value.includes("\0")) fail("message_invalid", `${label} must be a bounded Unicode string`);
  return value;
}
function idValue(value: unknown, label: string): string {
  const result = stringValue(value, label, 256);
  if (!idPattern.test(result)) fail("message_invalid", `${label} contains invalid identity characters`);
  return result;
}
function opaqueIdentityValue(value: unknown, label: string): string {
  return stringValue(value, label, 256);
}
function digestValue(value: unknown, label: string): string {
  const result = stringValue(value, label, 64);
  if (!digestPattern.test(result)) fail("message_invalid", `${label} must be a SHA-256 digest`);
  return result;
}
function integerValue(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) fail("message_invalid", `${label} must be an unsigned bounded integer`);
  return value;
}
function jsonValue(value: unknown, label: string): JsonValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (loneSurrogate(value) || value.includes("\0")) fail("message_invalid", `${label} contains invalid text`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("message_invalid", `${label} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, index) => jsonValue(item, `${label}[${index}]`));
  if (!record(value)) fail("message_invalid", `${label} must be JSON data`);
  const output: Record<string, JsonValue> = {};
  for (const [key, child] of Object.entries(value)) {
    if (loneSurrogate(key) || key.includes("\0")) fail("message_invalid", `${label} contains an invalid key`);
    if (credentialKeys.has(key)) fail("credential_payload", `${label} contains credential authority`);
    if (hostPathKeys.has(key)) fail("host_path_payload", `${label} contains host path authority`);
    output[key] = jsonValue(child, `${label}.${key}`);
  }
  return output;
}
function childPath(value: unknown, label: string): string {
  const path = stringValue(value, label, 4096);
  if (!pathPattern.test(path)) fail("host_path_payload", `${label} must be a relative exact-head path`);
  return path;
}
function descriptor(value: unknown, label = "descriptor"): AttemptDescriptorV2 {
  if (!record(value)) fail("descriptor_invalid", `${label} must be an object`);
  keys(value, ["schemaVersion", "treeAuthorityId", "lane", "attemptId", "attempt", "maxAttempts", "launchNonce", "checkpointKey", "leaseEpoch", "snapshotDigest", "expiresAt", "descriptorDigest"], label);
  if (value.schemaVersion !== 2) fail("schema_version_mismatch", `${label}.schemaVersion must be 2`);
  const candidate = {
    schemaVersion: 2 as const,
    treeAuthorityId: idValue(value.treeAuthorityId, `${label}.treeAuthorityId`),
    lane: stringValue(value.lane, `${label}.lane`) as ReviewTreeLaneV2,
    attemptId: idValue(value.attemptId, `${label}.attemptId`),
    attempt: integerValue(value.attempt, `${label}.attempt`, 20),
    maxAttempts: integerValue(value.maxAttempts, `${label}.maxAttempts`, 20),
    launchNonce: idValue(value.launchNonce, `${label}.launchNonce`),
    checkpointKey: idValue(value.checkpointKey, `${label}.checkpointKey`),
    leaseEpoch: integerValue(value.leaseEpoch, `${label}.leaseEpoch`),
    snapshotDigest: digestValue(value.snapshotDigest, `${label}.snapshotDigest`),
    expiresAt: stringValue(value.expiresAt, `${label}.expiresAt`, 64),
  };
  if (!REVIEW_TREE_LANES_V2.includes(candidate.lane)) fail("descriptor_invalid", `${label}.lane is not A1-A5`);
  if (candidate.attempt < 1 || candidate.maxAttempts < candidate.attempt) fail("descriptor_invalid", `${label} attempt budget is invalid`);
  const encoded = textEncoder.encode(canonicalAttemptDescriptorV2(candidate));
  if (encoded.byteLength > GJC_REVIEW_TREE_MAX_DESCRIPTOR_BYTES_V2) fail("descriptor_oversized", `${label} exceeds 4 KiB`);
  const digest = attemptDescriptorV2Digest(candidate);
  if (digestValue(value.descriptorDigest, `${label}.descriptorDigest`) !== digest) fail("descriptor_mismatch", `${label}.descriptorDigest does not match storage canonical bytes`);
  return Object.freeze({ ...candidate, descriptorDigest: digest });
}

/** Canonical descriptor bytes are the storage contract, not a protocol-specific re-encoding. */
export function encodeAttemptDescriptorV2(value: AttemptDescriptorV2): Uint8Array {
  const validated = descriptor(value);
  const { descriptorDigest: _descriptorDigest, ...withoutDigest } = validated;
  const bytes = textEncoder.encode(canonicalAttemptDescriptorV2(withoutDigest));
  if (bytes.byteLength > GJC_REVIEW_TREE_MAX_DESCRIPTOR_BYTES_V2) fail("descriptor_oversized", "attempt descriptor exceeds 4 KiB");
  return new Uint8Array(bytes);
}
export function decodeAttemptDescriptorV2(bytes: Uint8Array): AttemptDescriptorV2 {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > GJC_REVIEW_TREE_MAX_DESCRIPTOR_BYTES_V2) fail("descriptor_oversized", "attempt descriptor exceeds 4 KiB");
  let text: string;
  try { text = textDecoder.decode(bytes); } catch { fail("utf8_invalid", "attempt descriptor is not UTF-8"); }
  let value: unknown;
  try { rejectDuplicateJsonKeys(text); value = JSON.parse(text) as unknown; } catch { fail("json_invalid", "attempt descriptor is not JSON"); }
  if (!record(value)) fail("descriptor_invalid", "attempt descriptor must be an object");
  const parsedValue = value as Record<string, unknown>;
  const suppliedDigest = Object.hasOwn(parsedValue, "descriptorDigest") ? parsedValue.descriptorDigest : attemptDescriptorV2Digest(parsedValue as unknown as Omit<AttemptDescriptorV2, "descriptorDigest">);
  const parsed = descriptor({ ...parsedValue, descriptorDigest: suppliedDigest });
  const { descriptorDigest: _descriptorDigest, ...withoutDigest } = parsed;
  const canonical = textEncoder.encode(canonicalAttemptDescriptorV2(withoutDigest));
  if (Buffer.compare(Buffer.from(canonical), Buffer.from(bytes)) !== 0) fail("descriptor_mismatch", "attempt descriptor bytes are not storage canonical bytes");
  return parsed;
}
function limitsDigest(limits: TreeProtocolLimitsV2): string {
  return sha256Hex(canonicalizeJson(limits as unknown as JsonValue));
}
export function normalizeTreeProtocolLimitsV2(input: Partial<TreeProtocolLimitsV2> = {}): TreeProtocolLimitsV2 {
  const output: Record<keyof TreeProtocolLimitsV2, number> = { ...GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2 };
  for (const key of Object.keys(output) as (keyof TreeProtocolLimitsV2)[]) {
    const supplied = input[key];
    if (supplied === undefined) continue;
    if (!Number.isSafeInteger(supplied) || supplied < 1 || supplied > GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2[key]) fail("message_invalid", `protocol limit ${key} exceeds its hard bound`);
    output[key] = supplied;
  }
  if (output.maxFrameBytes < 4 || output.maxStreamBufferedBytes < output.maxFrameBytes || output.maxTreeBufferedBytes < output.maxStreamBufferedBytes) fail("message_invalid", "protocol buffer limits are inconsistent");
  return Object.freeze(output) as TreeProtocolLimitsV2;
}
function route(value: Record<string, unknown>, label: string): ReviewTreeFrameHeaderV2 {
  if (value.version !== 2) fail("schema_version_mismatch", `${label}.version must be 2`);
  const treeAuthorityId = idValue(value.treeAuthorityId, `${label}.treeAuthorityId`);
  const connectionId = idValue(value.connectionId, `${label}.connectionId`);
  const connectionEpoch = integerValue(value.connectionEpoch, `${label}.connectionEpoch`);
  const streamId = stringValue(value.streamId, `${label}.streamId`) as ReviewTreeStreamV2;
  if (!streamIds.has(streamId)) fail("message_invalid", `${label}.streamId is not registered`);
  const sequence = integerValue(value.sequence, `${label}.sequence`, 0xffffffff);
  return Object.freeze({ version: 2, treeAuthorityId, connectionId, connectionEpoch, streamId, sequence });
}
function masterRoute(value: Record<string, unknown>, label: string): MasterFrameHeader {
  const base = route(value, label);
  const sdkMasterSessionId = idValue(value.sdkMasterSessionId, `${label}.sdkMasterSessionId`);
  return Object.freeze({ ...base, sdkMasterSessionId });
}
function childRoute(value: Record<string, unknown>, label: string): ChildFrameHeader {
  const base = masterRoute(value, label);
  const lane = stringValue(value.lane, `${label}.lane`) as ReviewTreeLaneV2;
  if (!REVIEW_TREE_LANES_V2.includes(lane) || base.streamId !== lane) fail("identity_mismatch", `${label} lane and stream do not match`);
  const childValue: Record<string, unknown> = { ...base, lane, attemptId: idValue(value.attemptId, `${label}.attemptId`), childSessionId: opaqueIdentityValue(value.childSessionId, `${label}.childSessionId`), taskId: idValue(value.taskId, `${label}.taskId`) };
  if (childValue.childSessionId === childValue.taskId) fail("identity_mismatch", `${label} child session and task identities must differ`);
  if (Object.hasOwn(value, "descriptorDigest")) childValue.descriptorDigest = digestValue(value.descriptorDigest, `${label}.descriptorDigest`);
  const child = childValue as ChildFrameHeader;
  return Object.freeze(child);
}
function digestText(text: string): string { return sha256Hex(text); }
function nonce(value: unknown, label: string): string { const result = stringValue(value, label, 64); if (!noncePattern.test(result)) fail("message_invalid", `${label} must be a 32-byte nonce`); return result; }
function requestId(value: unknown, label = "requestId"): string { return idValue(value, label); }
function validateRecovery(value: unknown): TreeRecoverySnapshotV2 {
  if (!record(value)) fail("message_invalid", "recovery snapshot must be an object");
  const optionalKeys = ["engineBindingDigest", "rawEvidenceDigest", "receiptLedgerDigest", "validatedFindingsDigest", "orderedOriginRawFindingIds", "adjudication", "acceptedAdjudicationDigest", "finalEvidenceDigest", "ownerConfirmation"].filter((key) => Object.hasOwn(value, key));
  keys(value, ["schemaVersion", "tree", "acceptedArtifacts", "currentAttempts", "remainingAttempts", "synthesis", "publication", "lastDurableSequences", ...optionalKeys], "recovery snapshot");
  for (const key of ["engineBindingDigest", "rawEvidenceDigest", "receiptLedgerDigest", "validatedFindingsDigest", "acceptedAdjudicationDigest", "finalEvidenceDigest"]) {
    if (Object.hasOwn(value, key)) digestValue(value[key], `recovery snapshot.${key}`);
  }
  if (Object.hasOwn(value, "orderedOriginRawFindingIds")) {
    if (!Array.isArray(value.orderedOriginRawFindingIds) || value.orderedOriginRawFindingIds.length > 250) fail("message_invalid", "recovery finding origins are bounded");
    for (const [index, findingId] of value.orderedOriginRawFindingIds.entries()) digestValue(findingId, `recovery snapshot.orderedOriginRawFindingIds[${index}]`);
  }
  if (value.adjudication !== undefined && value.adjudication !== null) {
    if (!record(value.adjudication)) fail("message_invalid", "recovery adjudication must be an object or null");
    const optionalAdjudication = ["candidateDigest", "acceptedAdjudicationDigest"].filter((key) => Object.hasOwn(value.adjudication as Record<string, unknown>, key));
    keys(value.adjudication, ["id", "treeId", "attempt", "state", "engineBindingDigest", "rawEvidenceDigest", "receiptLedgerDigest", "validatedFindingsDigest", ...optionalAdjudication], "recovery adjudication");
  }
  if (value.ownerConfirmation !== undefined && value.ownerConfirmation !== null) {
    if (!record(value.ownerConfirmation)) fail("message_invalid", "recovery owner confirmation must be an object or null");
    keys(value.ownerConfirmation, ["reasonCode", "findingCount", "createdAt"], "recovery owner confirmation");
  }
  if (!Array.isArray(value.currentAttempts) || value.currentAttempts.length > 10) fail("message_invalid", "recovery current attempts are bounded");
  for (const current of value.currentAttempts) {
    if (!record(current)) fail("message_invalid", "recovery current attempt must be an object");
    const hasChild = Object.hasOwn(current, "childSessionId") || Object.hasOwn(current, "taskId");
    keys(current, ["descriptor", "state", ...(hasChild ? ["childSessionId", "taskId"] : []), ...(Object.hasOwn(current, "leaseExpiresAt") ? ["leaseExpiresAt"] : []), ...(Object.hasOwn(current, "artifactDigest") ? ["artifactDigest"] : [])], "recovery current attempt");
    descriptor(current.descriptor, "recovery current attempt descriptor");
  }
  if (!Array.isArray(value.acceptedArtifacts) || value.acceptedArtifacts.length > 5) fail("message_invalid", "recovery accepted artifacts are bounded");
  for (const accepted of value.acceptedArtifacts) {
    if (!record(accepted)) fail("message_invalid", "recovery accepted artifact must be an object");
    keys(accepted, ["lane", "attemptId", "artifactDigest", "checkpointKey", "childSessionId", "taskId"], "recovery accepted artifact");
  }
  if (!Array.isArray(value.lastDurableSequences) || value.lastDurableSequences.length > 7) fail("message_invalid", "recovery durable sequences are bounded");
  const snapshot = jsonValue(value, "recovery snapshot") as unknown as TreeRecoverySnapshotV2;
  if (snapshot.schemaVersion !== 2) fail("schema_version_mismatch", "recovery snapshot schemaVersion must be 2");
  return snapshot;
}
function validateFrame(value: unknown): ReviewTreeFrameV2 {
  if (!record(value)) fail("message_invalid", "frame must be an object");
  const type = stringValue(value.type, "frame.type", 64);
  if (type === "challenge") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "authorityDigest", "snapshotDigest", "limitsDigest", "nonce"], type);
    const base = route(value, type); if (base.streamId !== "control" || base.sequence !== 0) fail("handshake_invalid", "challenge must be control sequence zero");
    return Object.freeze({ ...base, type, authorityDigest: digestValue(value.authorityDigest, "challenge.authorityDigest"), snapshotDigest: digestValue(value.snapshotDigest, "challenge.snapshotDigest"), limitsDigest: digestValue(value.limitsDigest, "challenge.limitsDigest"), nonce: nonce(value.nonce, "challenge.nonce") });
  }
  if (type === "challenge_response") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "nonce"], type);
    const base = route(value, type); if (base.streamId !== "control" || base.sequence !== 1) fail("handshake_invalid", "challenge response must be control sequence one");
    return Object.freeze({ ...base, type, nonce: nonce(value.nonce, "challenge_response.nonce") });
  }
  if (type === "session_ready") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId"], type);
    const base = route(value, type);
    if (base.streamId !== "master" && base.streamId !== "control") fail("identity_mismatch", "session_ready must use master stream");
    if (base.sequence !== 2) fail("handshake_invalid", "session_ready must use control sequence two");
    return Object.freeze({ ...base, type, sdkMasterSessionId: idValue(value.sdkMasterSessionId, "session_ready.sdkMasterSessionId") });
  }
  if (type === "protocol_error") {
    const hasOffendingType = Object.hasOwn(value, "offendingType"); const hasRequestId = Object.hasOwn(value, "requestId");
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "code", ...(hasOffendingType ? ["offendingType"] : []), ...(hasRequestId ? ["requestId"] : [])], type);
    const base = route(value, type);
    if (!protocolErrorCodes.has(value.code as GjcReviewTreeProtocolDiagnosticCode)) fail("message_invalid", "protocol_error code is invalid");
    return Object.freeze({ ...base, type, code: value.code as GjcReviewTreeProtocolDiagnosticCode, ...(hasOffendingType ? { offendingType: stringValue(value.offendingType, "protocol_error.offendingType", 64) } : {}), ...(hasRequestId ? { requestId: requestId(value.requestId) } : {}) });
  }
  if (type === "session_ready_ack") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "authorityDigest", "snapshotDigest", "limitsDigest"], type);
    const base = masterRoute(value, type);
    if ((base.streamId !== "master" && base.streamId !== "control") || base.sequence !== 3) fail("handshake_invalid", "session_ready_ack must use master/control sequence three");
    return Object.freeze({ ...base, type, authorityDigest: digestValue(value.authorityDigest, "session_ready_ack.authorityDigest"), snapshotDigest: digestValue(value.snapshotDigest, "session_ready_ack.snapshotDigest"), limitsDigest: digestValue(value.limitsDigest, "session_ready_ack.limitsDigest") });
  }
  const masterTypes = new Set(["model_request", "model_event", "model_end", "model_cancel", "model_cancelled", "evidence_read", "evidence_result", "attempt_batch_request", "attempt_batch_grant", "child_lifecycle", "terminal_observation", "terminal_ack", "artifact_checkpoint", "artifact_ack", "artifact_reject", "adjudication_allocate", "adjudication_request", "adjudication_submit", "adjudication_ack", "adjudication_reject", "owner_confirmation", "retry_request", "retry_permit", "retry_reject", "irc_send", "irc_deliver", "irc_ack", "synthesis_request", "synthesis_ack", "synthesis_reject", "finalization_request", "finalization_ack", "recovery_snapshot", "recovery_ack", "heartbeat", "heartbeat_ack"]);
  if (!masterTypes.has(type)) fail("message_invalid", `unknown frame type ${type}`);
  const base = masterRoute(value, type);
  if (!["model_request", "model_event", "model_end", "model_cancelled", "evidence_read", "evidence_result", "irc_deliver", "irc_ack"].includes(type) && base.streamId !== "master" && base.streamId !== "control") fail("identity_mismatch", `${type} must use master/control stream`);
  const common = { ...base, type } as Record<string, unknown>;
  const digestField = (key: string) => digestValue(value[key], `${type}.${key}`);
  if (type === "model_request") {
    const child = value.role !== "master";
    keys(value, child ? ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "requestId", "role", "context", "maxTokens", "lane", "attemptId", "childSessionId", "taskId", "descriptorDigest"] : ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "requestId", "role", "context", "maxTokens"] , type);
    if (value.role !== "master" && !REVIEW_TREE_LANES_V2.includes(value.role as ReviewTreeLaneV2)) fail("identity_mismatch", "model request role invalid");
    if (value.role === "master" && base.streamId !== "master" && base.streamId !== "control") fail("identity_mismatch", "master model request must use master/control stream");
    if (value.role !== "master") Object.assign(common, childRoute(value, type));
    common.requestId = requestId(value.requestId); common.role = value.role as ReviewTreeRoleV2; common.context = jsonValue(value.context, `${type}.context`); const maxTokens = integerValue(value.maxTokens, `${type}.maxTokens`, 8_192); common.maxTokens = maxTokens; if (maxTokens < 1) fail("message_invalid", "maxTokens must be positive");
    return Object.freeze(common) as ReviewTreeModelRequestFrameV2;
  }
  if (type === "model_event") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "requestId", "event", "eventSequence"], type);
    return Object.freeze({ ...common, requestId: requestId(value.requestId), event: jsonValue(value.event, `${type}.event`), eventSequence: integerValue(value.eventSequence, `${type}.eventSequence`, 10_000) }) as ReviewTreeModelEventFrameV2;
  }
  if (type === "model_end") {
    const hasUsage = Object.hasOwn(value, "usage"); keys(value, hasUsage ? ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "requestId", "reason", "usage"] : ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "requestId", "reason"], type);
    if (!["stop", "length", "tool_use", "error", "cancelled"].includes(String(value.reason))) fail("message_invalid", "model end reason invalid");
    return Object.freeze({ ...common, requestId: requestId(value.requestId), reason: value.reason as ReviewTreeModelEndFrameV2["reason"], ...(hasUsage ? { usage: jsonValue(value.usage, `${type}.usage`) } : {}) }) as ReviewTreeModelEndFrameV2;
  }
  if (type === "model_cancel" || type === "model_cancelled") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "requestId", "cause"], type);
    if (!["timeout", "steering", "tree_cancelled", "shutdown"].includes(String(value.cause))) fail("message_invalid", `${type}.cause invalid`);
    return Object.freeze({ ...common, requestId: requestId(value.requestId), cause: value.cause as ReviewTreeModelCancelFrameV2["cause"] }) as ReviewTreeModelCancelFrameV2 | ReviewTreeModelCancelledFrameV2;
  }
  if (type === "attempt_batch_request") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lanes", "snapshotDigest"], type);
    if (!Array.isArray(value.lanes) || value.lanes.length !== 5 || [...value.lanes].sort().join(",") !== [...REVIEW_TREE_LANES_V2].join(",")) fail("message_invalid", "initial attempt batch must contain sorted A1-A5 exactly once");
    return Object.freeze({ ...common, lanes: [...value.lanes] as ReviewTreeLaneV2[], snapshotDigest: digestField("snapshotDigest") }) as unknown as ReviewTreeAttemptBatchRequestFrameV2;
  }
  if (type === "attempt_batch_grant") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "descriptors"], type);
    if (!Array.isArray(value.descriptors) || value.descriptors.length > 5) fail("message_invalid", "attempt grant descriptors are bounded");
    const descriptors = value.descriptors.map((entry, index) => {
      const parsed = descriptor(entry, `${type}.descriptors[${index}]`);
      if (parsed.treeAuthorityId !== base.treeAuthorityId) fail("descriptor_mismatch", "attempt grant descriptor is foreign to its tree authority");
      return parsed;
    });
    if (descriptors.some((entry, index) => entry.lane !== [...descriptors].sort((a, b) => a.lane.localeCompare(b.lane))[index]?.lane)) fail("message_invalid", "attempt grant descriptors must be lane sorted");
    return Object.freeze({ ...common, descriptors }) as unknown as ReviewTreeAttemptBatchGrantFrameV2;
  }
  if (type === "child_lifecycle") {
    const event = stringValue(value.event, `${type}.event`, 16) as ReviewTreeChildLifecycleFrameV2["event"]; if (!["allocated", "bound", "running", "terminal"].includes(event)) fail("state_invalid", "child lifecycle event invalid");
    const hasLaunch = event === "allocated"; const hasChild = event !== "allocated"; const hasStatus = event === "terminal"; const hasArtifact = Object.hasOwn(value, "artifactDigest"); const hasFailure = Object.hasOwn(value, "failureClass");
    const expected = event === "allocated"
      ? ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "attemptId", "descriptorDigest", "event", "launchNonce"]
      : event === "terminal"
        ? ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "attemptId", "descriptorDigest", "event", "childSessionId", "taskId", "status", ...(hasArtifact ? ["artifactDigest"] : []), ...(hasFailure ? ["failureClass"] : [])]
        : ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "attemptId", "descriptorDigest", "event", "childSessionId", "taskId"];
    keys(value, expected, type);
    if (event === "terminal") {
      if (!["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"].includes(String(value.status))) fail("state_invalid", "terminal lifecycle status invalid");
      if (!hasArtifact) fail("state_invalid", "terminal lifecycle requires artifactDigest");
    }
    const child = { ...common, lane: stringValue(value.lane, `${type}.lane`) as ReviewTreeLaneV2, attemptId: idValue(value.attemptId, `${type}.attemptId`), descriptorDigest: digestField("descriptorDigest"), event, ...(hasLaunch ? { launchNonce: idValue(value.launchNonce, `${type}.launchNonce`) } : {}), ...(hasChild ? { childSessionId: opaqueIdentityValue(value.childSessionId, `${type}.childSessionId`), taskId: idValue(value.taskId, `${type}.taskId`) } : {}), ...(hasStatus ? { status: value.status as ReviewTreeChildLifecycleFrameV2["status"] } : {}), ...(hasArtifact ? { artifactDigest: digestField("artifactDigest") } : {}), ...(hasFailure ? { failureClass: stringValue(value.failureClass, `${type}.failureClass`, 128) } : {}) };
    if (!REVIEW_TREE_LANES_V2.includes(child.lane)) fail("identity_mismatch", "child lifecycle lane invalid");
    if (hasChild && child.childSessionId === child.taskId) fail("identity_mismatch", "child lifecycle session and task identities must differ");
    return Object.freeze(child) as ReviewTreeChildLifecycleFrameV2;
  }
  if (type === "evidence_read") {
    const ranged = value.operation === "read_diff" || value.operation === "read_file"; const hasPath = Object.hasOwn(value, "path"); const hasRange = Object.hasOwn(value, "offset") || Object.hasOwn(value, "length");
    const expected = ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "attemptId", "childSessionId", "taskId", "descriptorDigest", "requestId", "operation", ...(hasPath ? ["path"] : []), ...(hasRange ? ["offset", "length"] : [])]; keys(value, expected, type); const child = childRoute(value, type); if (!GJC_REVIEW_TREE_EVIDENCE_OPERATIONS_V2.includes(value.operation as ReviewTreeEvidenceOperationV2)) fail("message_invalid", "evidence operation invalid"); if (value.operation === "read_file" && !hasPath) fail("message_invalid", "read_file requires path"); if (value.operation !== "read_file" && hasPath) fail("message_invalid", "only read_file may carry a path"); if (hasPath) childPath(value.path, `${type}.path`); if (ranged !== hasRange) fail("message_invalid", "evidence range fields do not match operation"); if (hasRange && (integerValue(value.offset, `${type}.offset`) < 0 || integerValue(value.length, `${type}.length`, 1_000_000) < 1)) fail("message_invalid", "evidence range invalid"); return Object.freeze({ ...child, type, descriptorDigest: digestValue(value.descriptorDigest, `${type}.descriptorDigest`), requestId: requestId(value.requestId), operation: value.operation as ReviewTreeEvidenceOperationV2, ...(hasPath ? { path: childPath(value.path, `${type}.path`) } : {}), ...(hasRange ? { offset: integerValue(value.offset, `${type}.offset`), length: integerValue(value.length, `${type}.length`, 1_000_000) } : {}) }) as ReviewTreeEvidenceReadFrameV2;
  }
  if (type === "evidence_result") {
    const hasPath = Object.hasOwn(value, "path"); keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "attemptId", "childSessionId", "taskId", "descriptorDigest", "requestId", "operation", "resultDigest", "value", "offset", "bytesRead", "eof", ...(hasPath ? ["path"] : [])], type); const child = childRoute(value, type); if (!GJC_REVIEW_TREE_EVIDENCE_OPERATIONS_V2.includes(value.operation as ReviewTreeEvidenceOperationV2)) fail("message_invalid", "evidence operation invalid"); if (hasPath) childPath(value.path, `${type}.path`); const resultValue = jsonValue(value.value, `${type}.value`); if (String(value.resultDigest).toLowerCase() !== sha256Hex(canonicalizeJson(resultValue))) fail("message_invalid", "evidence result digest mismatch"); if (typeof value.eof !== "boolean") fail("message_invalid", "evidence eof must be boolean"); return Object.freeze({ ...child, type, descriptorDigest: digestValue(value.descriptorDigest, `${type}.descriptorDigest`), requestId: requestId(value.requestId), operation: value.operation as ReviewTreeEvidenceOperationV2, resultDigest: digestField("resultDigest"), value: resultValue, offset: integerValue(value.offset, `${type}.offset`, 1_000_000), bytesRead: integerValue(value.bytesRead, `${type}.bytesRead`, 1_000_000), eof: value.eof, ...(hasPath ? { path: childPath(value.path, `${type}.path`) } : {}) }) as ReviewTreeEvidenceResultFrameV2;
  }
  if (type === "artifact_checkpoint") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "attemptId", "descriptorDigest", "checkpointKey", "semanticDigest", "semantic"], type); const semantic = jsonValue(value.semantic, `${type}.semantic`) as unknown as LaneSemanticResultV1; if (Buffer.byteLength(JSON.stringify(semantic)) > GJC_REVIEW_TREE_MAX_CHECKPOINT_BYTES_V2) fail("frame_oversized", "checkpoint exceeds 1 MiB"); if (sha256Hex(canonicalizeJson(semantic as unknown as JsonValue)) !== String(value.semanticDigest).toLowerCase()) fail("message_invalid", "semantic digest mismatch"); const child = masterRoute(value, type); const lane = stringValue(value.lane, `${type}.lane`) as ReviewTreeLaneV2; if (!REVIEW_TREE_LANES_V2.includes(lane)) fail("identity_mismatch", "checkpoint lane invalid"); return Object.freeze({ ...child, type, lane, attemptId: idValue(value.attemptId, `${type}.attemptId`), descriptorDigest: digestField("descriptorDigest"), checkpointKey: idValue(value.checkpointKey, `${type}.checkpointKey`), semanticDigest: digestField("semanticDigest"), semantic }) as ReviewTreeArtifactCheckpointFrameV2;
  }
  if (type === "terminal_observation" || type === "terminal_ack") {
    const observation = type === "terminal_observation"; const hasSemantic = observation && Object.hasOwn(value, "semantic"); const hasSemanticDigest = observation && Object.hasOwn(value, "semanticDigest");
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "attemptId", "descriptorDigest", "childSessionId", "taskId", "terminalClass", ...(hasSemanticDigest ? ["semanticDigest"] : []), ...(hasSemantic ? ["semantic"] : []), "detailDigest"], type);
    const terminalClass = stringValue(value.terminalClass, `${type}.terminalClass`, 32) as ReviewTreeTerminalObservationFrameV2["terminalClass"];
    if (!["valid", "malformed", "completed_invalid", "failed", "aborted"].includes(terminalClass)) fail("state_invalid", "terminal observation class invalid");
    if (observation && (terminalClass === "valid") !== (hasSemantic && hasSemanticDigest)) fail("message_invalid", "only valid terminal observations carry semantic output");
    const lane = stringValue(value.lane, `${type}.lane`) as ReviewTreeLaneV2; if (!REVIEW_TREE_LANES_V2.includes(lane)) fail("identity_mismatch", "terminal observation lane invalid");
    const shared = { ...base, type, lane, attemptId: idValue(value.attemptId, `${type}.attemptId`), descriptorDigest: digestField("descriptorDigest"), childSessionId: opaqueIdentityValue(value.childSessionId, `${type}.childSessionId`), taskId: idValue(value.taskId, `${type}.taskId`), terminalClass, detailDigest: digestField("detailDigest") };
    if (shared.childSessionId === shared.taskId) fail("identity_mismatch", "terminal session and task identities must differ");
    if (!observation) return Object.freeze(shared) as ReviewTreeTerminalAckFrameV2;
    if (!hasSemantic || !hasSemanticDigest) return Object.freeze(shared) as ReviewTreeTerminalObservationFrameV2;
    const semantic = jsonValue(value.semantic, `${type}.semantic`) as unknown as LaneSemanticResultV1;
    if (hasSemanticDigest && sha256Hex(canonicalizeJson(semantic as unknown as JsonValue)) !== String(value.semanticDigest).toLowerCase()) fail("message_invalid", "terminal semantic digest mismatch");
    return Object.freeze({ ...shared, semanticDigest: digestField("semanticDigest"), semantic }) as ReviewTreeTerminalObservationFrameV2;
  }
  if (type === "artifact_ack" || type === "artifact_reject") {
    const reject = type === "artifact_reject"; const aggregateDigestFields = ["rawEvidenceDigest", "receiptLedgerDigest", "validatedFindingsDigest"] as const; const aggregateDigestCount = aggregateDigestFields.filter((field) => Object.hasOwn(value, field)).length; if (!reject && aggregateDigestCount !== 0 && aggregateDigestCount !== aggregateDigestFields.length) fail("message_invalid", "artifact acknowledgement aggregate digests must be all present or all absent"); keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "attemptId", "checkpointKey", "artifactDigest", ...(reject || aggregateDigestCount === 0 ? [] : aggregateDigestFields), ...(reject ? ["rejectCode"] : [])], type); const lane = stringValue(value.lane, `${type}.lane`) as ReviewTreeLaneV2; if (!REVIEW_TREE_LANES_V2.includes(lane)) fail("identity_mismatch", "artifact response lane invalid"); if (reject && !["schema_invalid", "descriptor_mismatch", "checkpoint_conflict", "stale_authority"].includes(String(value.rejectCode))) fail("message_invalid", "artifact rejection code is invalid"); return Object.freeze({ ...base, type, lane, attemptId: idValue(value.attemptId, `${type}.attemptId`), checkpointKey: idValue(value.checkpointKey, `${type}.checkpointKey`), artifactDigest: digestField("artifactDigest"), ...(reject || aggregateDigestCount === 0 ? {} : { rawEvidenceDigest: digestField("rawEvidenceDigest"), receiptLedgerDigest: digestField("receiptLedgerDigest"), validatedFindingsDigest: digestField("validatedFindingsDigest") }), ...(reject ? { rejectCode: value.rejectCode as ReviewTreeArtifactRejectFrameV2["rejectCode"] } : {}) }) as ReviewTreeArtifactAckFrameV2 | ReviewTreeArtifactRejectFrameV2;
  }
  if (type === "adjudication_allocate") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "engineBindingDigest", "rawEvidenceDigest", "receiptLedgerDigest", "validatedFindingsDigest"], type);
    return Object.freeze({ ...base, type, engineBindingDigest: digestField("engineBindingDigest"), rawEvidenceDigest: digestField("rawEvidenceDigest"), receiptLedgerDigest: digestField("receiptLedgerDigest"), validatedFindingsDigest: digestField("validatedFindingsDigest") }) as ReviewTreeAdjudicationAllocateFrameV2;
  }
  if (type === "adjudication_request") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "adjudicationAttemptId", "attempt", "engineBindingDigest", "rawEvidenceDigest", "receiptLedgerDigest", "validatedFindingsDigest", "request"], type);
    const attempt = integerValue(value.attempt, `${type}.attempt`, REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1); if (attempt < 1) fail("message_invalid", "adjudication attempt is invalid");
    return Object.freeze({ ...base, type, adjudicationAttemptId: idValue(value.adjudicationAttemptId, `${type}.adjudicationAttemptId`), attempt, engineBindingDigest: digestField("engineBindingDigest"), rawEvidenceDigest: digestField("rawEvidenceDigest"), receiptLedgerDigest: digestField("receiptLedgerDigest"), validatedFindingsDigest: digestField("validatedFindingsDigest"), request: jsonValue(value.request, `${type}.request`) }) as ReviewTreeAdjudicationRequestFrameV2;
  }
  if (type === "adjudication_submit") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "adjudicationAttemptId", "engineBindingDigest", "rawEvidenceDigest", "receiptLedgerDigest", "validatedFindingsDigest", "candidate", "candidateDigest"], type);
    return Object.freeze({ ...base, type, adjudicationAttemptId: idValue(value.adjudicationAttemptId, `${type}.adjudicationAttemptId`), engineBindingDigest: digestField("engineBindingDigest"), rawEvidenceDigest: digestField("rawEvidenceDigest"), receiptLedgerDigest: digestField("receiptLedgerDigest"), validatedFindingsDigest: digestField("validatedFindingsDigest"), candidate: jsonValue(value.candidate, `${type}.candidate`), candidateDigest: digestField("candidateDigest") }) as ReviewTreeAdjudicationSubmitFrameV2;
  }
  if (type === "adjudication_ack") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "adjudicationAttemptId", "candidateDigest", "acceptedAdjudicationDigest", "finalEvidenceDigest"], type);
    return Object.freeze({ ...base, type, adjudicationAttemptId: idValue(value.adjudicationAttemptId, `${type}.adjudicationAttemptId`), candidateDigest: digestField("candidateDigest"), acceptedAdjudicationDigest: digestField("acceptedAdjudicationDigest"), finalEvidenceDigest: digestField("finalEvidenceDigest") }) as ReviewTreeAdjudicationAckFrameV2;
  }
  if (type === "adjudication_reject") {
    const hasCandidate = Object.hasOwn(value, "candidateDigest"); keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "adjudicationAttemptId", ...(hasCandidate ? ["candidateDigest"] : []), "rejectCode"], type);
    if (!["schema_invalid", "evidence_digest_mismatch", "ineligible_disposition", "semantic_disagreement", "timeout", "exhausted"].includes(String(value.rejectCode))) fail("message_invalid", "adjudication rejection code is invalid");
    return Object.freeze({ ...base, type, adjudicationAttemptId: idValue(value.adjudicationAttemptId, `${type}.adjudicationAttemptId`), ...(hasCandidate ? { candidateDigest: digestField("candidateDigest") } : {}), rejectCode: value.rejectCode as ReviewTreeAdjudicationRejectFrameV2["rejectCode"] }) as ReviewTreeAdjudicationRejectFrameV2;
  }
  if (type === "owner_confirmation") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "reasonCode"], type);
    return Object.freeze({ ...base, type, reasonCode: stringValue(value.reasonCode, `${type}.reasonCode`, 128) }) as ReviewTreeOwnerConfirmationFrameV2;
  }
  if (type === "retry_request") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "priorAttemptId", "priorArtifactDigest", "failureClass"], type); const lane = stringValue(value.lane, `${type}.lane`) as ReviewTreeLaneV2; if (!REVIEW_TREE_LANES_V2.includes(lane)) fail("identity_mismatch", "retry lane invalid"); return Object.freeze({ ...base, type, lane, priorAttemptId: idValue(value.priorAttemptId, `${type}.priorAttemptId`), priorArtifactDigest: digestField("priorArtifactDigest"), failureClass: stringValue(value.failureClass, `${type}.failureClass`, 128) }) as ReviewTreeRetryRequestFrameV2;
  }
  if (type === "retry_permit") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "permitId", "priorAttemptId", "priorArtifactDigest", "descriptor", "failureClass"], type); const lane = stringValue(value.lane, `${type}.lane`) as ReviewTreeLaneV2; const target = descriptor(value.descriptor, `${type}.descriptor`); if (target.lane !== lane || target.treeAuthorityId !== base.treeAuthorityId) fail("descriptor_mismatch", "retry descriptor authority does not match its tree"); return Object.freeze({ ...base, type, lane, permitId: idValue(value.permitId, `${type}.permitId`), priorAttemptId: idValue(value.priorAttemptId, `${type}.priorAttemptId`), priorArtifactDigest: digestField("priorArtifactDigest"), descriptor: target, failureClass: stringValue(value.failureClass, `${type}.failureClass`, 128) }) as ReviewTreeRetryPermitFrameV2;
  }
  if (type === "retry_reject") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "lane", "priorAttemptId", "rejectCode"], type); const lane = stringValue(value.lane, `${type}.lane`) as ReviewTreeLaneV2; if (!REVIEW_TREE_LANES_V2.includes(lane)) fail("identity_mismatch", "retry lane invalid"); if (!["not_retryable", "exhausted", "stale_authority", "descriptor_conflict"].includes(String(value.rejectCode))) fail("message_invalid", "retry rejection code is invalid"); return Object.freeze({ ...base, type, lane, priorAttemptId: idValue(value.priorAttemptId, `${type}.priorAttemptId`), rejectCode: value.rejectCode as ReviewTreeRetryRejectFrameV2["rejectCode"] });
  }
  if (type === "irc_send" || type === "irc_deliver" || type === "irc_ack") {
    const deliver = type === "irc_deliver"; const ack = type === "irc_ack"; const expected = ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", ...(deliver || ack ? ["lane", "attemptId", "childSessionId", "taskId", "descriptorDigest"] : []), "envelopeId", "steeringSequence", ...(ack ? ["textDigest"] : ["fromRole", "toLane", "text", "textDigest"])]; keys(value, expected, type); if (!ack && value.fromRole !== "master") fail("identity_mismatch", "IRC source must be master"); const toLane = ack ? undefined : stringValue(value.toLane, `${type}.toLane`) as ReviewTreeLaneV2; if (toLane !== undefined && !REVIEW_TREE_LANES_V2.includes(toLane)) fail("identity_mismatch", "IRC sibling routing is forbidden"); const text = ack ? undefined : stringValue(value.text, `${type}.text`, GJC_REVIEW_TREE_MAX_IRC_BYTES_V2); if (text !== undefined && Buffer.byteLength(text) > GJC_REVIEW_TREE_MAX_IRC_BYTES_V2) fail("frame_oversized", "IRC envelope exceeds 4 KiB"); if (text !== undefined && digestText(text) !== String(value.textDigest).toLowerCase()) fail("message_invalid", "IRC text digest mismatch"); const child = deliver || ack ? childRoute(value, type) : base; return Object.freeze({ ...child, type, ...(deliver || ack ? { descriptorDigest: digestValue(value.descriptorDigest, `${type}.descriptorDigest`), lane: stringValue(value.lane, `${type}.lane`) as ReviewTreeLaneV2, attemptId: idValue(value.attemptId, `${type}.attemptId`), childSessionId: opaqueIdentityValue(value.childSessionId, `${type}.childSessionId`), taskId: idValue(value.taskId, `${type}.taskId`) } : {}), envelopeId: idValue(value.envelopeId, `${type}.envelopeId`), steeringSequence: integerValue(value.steeringSequence, `${type}.steeringSequence`, 64), ...(ack ? { textDigest: digestField("textDigest") } : { fromRole: "master" as const, toLane: toLane!, text: text!, textDigest: digestField("textDigest") }) }) as ReviewTreeIrcSendFrameV2 | ReviewTreeIrcDeliverFrameV2 | ReviewTreeIrcAckFrameV2;
  }
  if (type === "synthesis_request") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "synthesisAttemptId", "candidate", "candidateDigest"], type); return Object.freeze({ ...base, type, synthesisAttemptId: idValue(value.synthesisAttemptId, `${type}.synthesisAttemptId`), candidate: jsonValue(value.candidate, `${type}.candidate`), candidateDigest: digestField("candidateDigest") }) as ReviewTreeSynthesisRequestFrameV2;
  }
  if (type === "synthesis_ack") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "synthesisAttemptId", "candidateDigest", "acceptedSynthesisDigest", "publicationIntentId"], type); return Object.freeze({ ...base, type, synthesisAttemptId: idValue(value.synthesisAttemptId, `${type}.synthesisAttemptId`), candidateDigest: digestField("candidateDigest"), acceptedSynthesisDigest: digestField("acceptedSynthesisDigest"), publicationIntentId: idValue(value.publicationIntentId, `${type}.publicationIntentId`) }) as ReviewTreeSynthesisAckFrameV2;
  }
  if (type === "synthesis_reject") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "synthesisAttemptId", "candidateDigest", "rejectCode"], type); if (!["schema_invalid", "evidence_digest_mismatch", "axis_verdict_mismatch", "summary_binding_mismatch", "stale_authority", "sdk_protocol_failure", "exhausted"].includes(String(value.rejectCode))) fail("message_invalid", "synthesis rejection code is invalid"); return Object.freeze({ ...base, type, synthesisAttemptId: idValue(value.synthesisAttemptId, `${type}.synthesisAttemptId`), candidateDigest: digestField("candidateDigest"), rejectCode: value.rejectCode as ReviewTreeSynthesisRejectFrameV2["rejectCode"] });
  }
  if (type === "finalization_request") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "acceptedSynthesisDigest", "publicationIdentityDigest"], type); return Object.freeze({ ...base, type, acceptedSynthesisDigest: digestField("acceptedSynthesisDigest"), publicationIdentityDigest: digestField("publicationIdentityDigest") });
  }
  if (type === "finalization_ack") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "acceptedSynthesisDigest", "publicationIdentityDigest", "state"], type); if (!["COMPLETED", "FINALIZING", "CANCELLED"].includes(String(value.state))) fail("message_invalid", "finalization state is invalid"); return Object.freeze({ ...base, type, acceptedSynthesisDigest: digestField("acceptedSynthesisDigest"), publicationIdentityDigest: digestField("publicationIdentityDigest"), state: value.state as ReviewTreeFinalizationAckFrameV2["state"] });
  }
  if (type === "recovery_snapshot") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "priorConnectionEpoch", "snapshot"], type); return Object.freeze({ ...base, type, priorConnectionEpoch: integerValue(value.priorConnectionEpoch, `${type}.priorConnectionEpoch`), snapshot: validateRecovery(value.snapshot) });
  }
  if (type === "recovery_ack") {
    if (!Array.isArray(value.lastDurableSequences) || value.lastDurableSequences.length > 7) fail("message_invalid", "recovery sequence list is bounded"); return Object.freeze({ ...base, type, priorConnectionEpoch: integerValue(value.priorConnectionEpoch, `${type}.priorConnectionEpoch`), lastDurableSequences: value.lastDurableSequences.map((entry) => { if (!record(entry)) fail("message_invalid", "durable sequence entry must be an object"); keys(entry, ["streamId", "sequence"], "durable sequence"); return { streamId: stringValue(entry.streamId, "durable sequence.streamId", 32), sequence: integerValue(entry.sequence, "durable sequence.sequence", 0xffffffff) }; }) }) as ReviewTreeRecoveryAckFrameV2;
  }
  if (type === "heartbeat" || type === "heartbeat_ack") {
    keys(value, ["version", "type", "treeAuthorityId", "connectionId", "connectionEpoch", "streamId", "sequence", "sdkMasterSessionId", "leaseEpoch", "counter"], type); return Object.freeze({ ...base, type, leaseEpoch: integerValue(value.leaseEpoch, `${type}.leaseEpoch`), counter: integerValue(value.counter, `${type}.counter`) }) as ReviewTreeHeartbeatFrameV2;
  }
  fail("message_invalid", `unhandled frame type ${type}`);
}

function rejectDuplicateJsonKeys(json: string): void {
  let index = 0;
  const whitespace = () => { while (index < json.length && /\s/.test(json[index]!)) index += 1; };
  const string = (): string => { const start = index; if (json[index] !== '"') throw new Error("string"); index += 1; while (index < json.length) { if (json[index] === "\\") { index += 2; continue; } if (json[index] === '"') { index += 1; return JSON.parse(json.slice(start, index)) as string; } index += 1; } throw new Error("unterminated string"); };
  const value = (): void => { whitespace(); const char = json[index]; if (char === '"') { string(); return; } if (char === "{") { index += 1; whitespace(); const seen = new Set<string>(); if (json[index] === "}") { index += 1; return; } for (;;) { whitespace(); const key = string(); if (seen.has(key)) throw new Error("duplicate key"); seen.add(key); whitespace(); if (json[index++] !== ":") throw new Error("colon"); value(); whitespace(); if (json[index] === "}") { index += 1; return; } if (json[index++] !== ",") throw new Error("comma"); } } if (char === "[") { index += 1; whitespace(); if (json[index] === "]") { index += 1; return; } for (;;) { value(); whitespace(); if (json[index] === "]") { index += 1; return; } if (json[index++] !== ",") throw new Error("comma"); } } const start = index; while (index < json.length && !/[\s,[\]{}:]/.test(json[index]!)) index += 1; if (start === index) throw new Error("value"); };
  value(); whitespace(); if (index !== json.length) throw new Error("trailing value");
}

export interface ReviewTreeFrameDecodeOptionsV2 {
  readonly maximumFrameBytes?: number;
  readonly treeAuthorityId?: string;
  readonly connectionId?: string;
  readonly connectionEpoch?: number;
  readonly sdkMasterSessionId?: string;
  readonly streamId?: ReviewTreeStreamV2;
  readonly requireSdkMasterSessionId?: boolean;
}

export function parseReviewTreeFrameV2(frame: Uint8Array, options: ReviewTreeFrameDecodeOptionsV2 = {}): ReviewTreeFrameV2 {
  if (!(frame instanceof Uint8Array) || frame.byteLength < GJC_REVIEW_TREE_FRAME_HEADER_BYTES_V2) fail("frame_malformed", "frame must contain a four-byte length prefix");
  const maximum = Math.min(options.maximumFrameBytes ?? GJC_REVIEW_TREE_MAX_FRAME_BYTES_V2, GJC_REVIEW_TREE_MAX_FRAME_BYTES_V2);
  if (!Number.isSafeInteger(maximum) || maximum < 4 || frame.byteLength > maximum) fail("frame_oversized", "frame exceeds configured maximum");
  const payloadBytes = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, false);
  if (payloadBytes > maximum - 4 || frame.byteLength !== payloadBytes + 4) fail("frame_malformed", "frame length prefix does not match payload");
  let text: string; try { text = textDecoder.decode(frame.subarray(4)); } catch { fail("utf8_invalid", "frame payload is not valid UTF-8"); }
  let value: unknown; try { rejectDuplicateJsonKeys(text); value = JSON.parse(text) as unknown; } catch { fail("json_invalid", "frame payload is not valid closed JSON"); }
  const parsed = validateFrame(value);
  if (parsed.type === "child_lifecycle" && frame.byteLength > GJC_REVIEW_TREE_MAX_LIFECYCLE_BYTES_V2) fail("frame_oversized", "child lifecycle frame exceeds 16 KiB");
  if (options.treeAuthorityId !== undefined && parsed.treeAuthorityId !== options.treeAuthorityId) fail("identity_mismatch", "frame has a foreign tree authority");
  if (options.connectionId !== undefined && parsed.connectionId !== options.connectionId) fail("identity_mismatch", "frame has a foreign connection");
  if (options.connectionEpoch !== undefined && parsed.connectionEpoch !== options.connectionEpoch) fail(parsed.connectionEpoch < options.connectionEpoch ? "stale_epoch" : "identity_mismatch", "frame has a stale or foreign connection epoch");
  if (options.streamId !== undefined && parsed.streamId !== options.streamId) fail("identity_mismatch", "frame arrived on a foreign stream");
  const handshake = parsed.type === "challenge" || parsed.type === "challenge_response" || parsed.type === "session_ready";
  if (options.requireSdkMasterSessionId && handshake) fail("handshake_invalid", "post-bind frame cannot be a handshake");
  if (options.requireSdkMasterSessionId && !handshake && !Object.hasOwn(parsed, "sdkMasterSessionId")) fail("identity_mismatch", "post-bind frame requires SDK master identity");
  if (options.sdkMasterSessionId !== undefined && "sdkMasterSessionId" in parsed && parsed.sdkMasterSessionId !== options.sdkMasterSessionId) fail("identity_mismatch", "frame has a foreign SDK master identity");
  return parsed;
}
export const decodeReviewTreeFrameV2 = parseReviewTreeFrameV2;

export function encodeReviewTreeFrameV2(frame: ReviewTreeFrameV2, options: { readonly maximumFrameBytes?: number } = {}): Uint8Array {
  const parsed = validateFrame(frame);
  const payload = textEncoder.encode(JSON.stringify(parsed));
  if (parsed.type === "child_lifecycle" && payload.byteLength + 4 > GJC_REVIEW_TREE_MAX_LIFECYCLE_BYTES_V2) fail("frame_oversized", "child lifecycle frame exceeds 16 KiB");
  const maximum = Math.min(options.maximumFrameBytes ?? GJC_REVIEW_TREE_MAX_FRAME_BYTES_V2, GJC_REVIEW_TREE_MAX_FRAME_BYTES_V2);
  if (payload.byteLength + 4 > maximum) fail("frame_oversized", "encoded frame exceeds configured maximum");
  const output = new Uint8Array(payload.byteLength + 4);
  new DataView(output.buffer).setUint32(0, payload.byteLength, false);
  output.set(payload, 4);
  return output;
}
export const encodeReviewTreeFrame = encodeReviewTreeFrameV2;

export interface ReviewTreeProtocolSequencerOptionsV2 {
  readonly treeAuthorityId: string;
  readonly connectionId: string;
  readonly connectionEpoch: number;
  readonly sdkMasterSessionId?: string;
  readonly limits?: Partial<TreeProtocolLimitsV2>;
}
export interface ReviewTreeStreamRouteV2 {
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly childSessionId: string;
  readonly taskId: string;
  readonly descriptorDigest: string;
}

/** Sequence, identity and bounded buffering authority for one protocol connection. */
export class ReviewTreeProtocolSequencerV2 {
  readonly limits: TreeProtocolLimitsV2;
  private readonly inbound = new Map<string, number>();
  private readonly outbound = new Map<string, number>();
  private readonly buffered = new Map<string, number>();
  private totalBuffered = 0;
  private closed = false;
  private sdkMasterSessionId: string | undefined;
  private turn = 0;
  private readonly streamRoutes = new Map<ReviewTreeLaneV2, ReviewTreeStreamRouteV2>();
  constructor(readonly options: ReviewTreeProtocolSequencerOptionsV2) {
    this.limits = normalizeTreeProtocolLimitsV2(options.limits);
    this.sdkMasterSessionId = options.sdkMasterSessionId;
    idValue(options.treeAuthorityId, "treeAuthorityId"); idValue(options.connectionId, "connectionId"); integerValue(options.connectionEpoch, "connectionEpoch");
  }
  get isClosed(): boolean { return this.closed; }
  get bufferedBytes(): number { return this.totalBuffered; }
  get masterSessionId(): string | undefined { return this.sdkMasterSessionId; }
  registerStreamRoute(route: ReviewTreeStreamRouteV2): void {
    const lane = stringValue(route.lane, "stream route lane") as ReviewTreeLaneV2;
    if (!REVIEW_TREE_LANES_V2.includes(lane)) fail("identity_mismatch", "stream route lane is invalid");
    const normalized = Object.freeze({ lane, attemptId: idValue(route.attemptId, "stream route attemptId"), childSessionId: opaqueIdentityValue(route.childSessionId, "stream route childSessionId"), taskId: idValue(route.taskId, "stream route taskId"), descriptorDigest: digestValue(route.descriptorDigest, "stream route descriptorDigest") });
    if (normalized.childSessionId === normalized.taskId) fail("identity_mismatch", "stream route session and task identities must differ");
    const prior = this.streamRoutes.get(lane);
    if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(normalized)) fail("identity_mismatch", "stream route is already registered to another attempt");
    this.streamRoutes.set(lane, normalized);
  }
  registerStreamRouteV2(route: ReviewTreeStreamRouteV2): void { this.registerStreamRoute(route); }
  registerStream(route: ReviewTreeStreamRouteV2): void { this.registerStreamRoute(route); }
  replaceStreamRoute(route: ReviewTreeStreamRouteV2): void {
    const lane = stringValue(route.lane, "stream route lane") as ReviewTreeLaneV2;
    if (!REVIEW_TREE_LANES_V2.includes(lane)) fail("identity_mismatch", "stream route lane is invalid");
    const normalized = Object.freeze({ lane, attemptId: idValue(route.attemptId, "stream route attemptId"), childSessionId: opaqueIdentityValue(route.childSessionId, "stream route childSessionId"), taskId: idValue(route.taskId, "stream route taskId"), descriptorDigest: digestValue(route.descriptorDigest, "stream route descriptorDigest") });
    if (normalized.childSessionId === normalized.taskId) fail("identity_mismatch", "stream route session and task identities must differ");
    const prior = this.streamRoutes.get(lane);
    if (prior === undefined) fail("identity_mismatch", "stream route replacement has no prior attempt");
    if (prior.attemptId === normalized.attemptId || prior.descriptorDigest === normalized.descriptorDigest) fail("identity_mismatch", "stream route replacement must bind a new attempt descriptor");
    this.streamRoutes.set(lane, normalized);
    this.inbound.delete(lane);
    this.outbound.delete(lane);
  }
  private assertStreamRoute(frame: ReviewTreeFrameV2): void {
    const candidate = frame as ReviewTreeFrameV2 & Record<string, unknown>;
    const streamLane = REVIEW_TREE_LANES_V2.includes(frame.streamId as ReviewTreeLaneV2)
      ? (frame.streamId as ReviewTreeLaneV2)
      : undefined;
    if (typeof candidate.childSessionId !== "string") {
      if (streamLane !== undefined && !this.streamRoutes.has(streamLane))
        fail("identity_mismatch", `${frame.type} stream ${frame.streamId} has no registered route`);
      return;
    }
    if (
      typeof candidate.lane !== "string" ||
      typeof candidate.attemptId !== "string" ||
      typeof candidate.taskId !== "string" ||
      typeof candidate.descriptorDigest !== "string"
    )
      fail("identity_mismatch", `${frame.type} child route is incomplete`);
    const route = this.streamRoutes.get(candidate.lane as ReviewTreeLaneV2);
    if (route === undefined) fail("identity_mismatch", `${frame.type} stream ${frame.streamId} has no registered route`);
    if (
      route.attemptId !== candidate.attemptId ||
      route.childSessionId !== candidate.childSessionId ||
      route.taskId !== candidate.taskId ||
      route.descriptorDigest !== candidate.descriptorDigest
    )
      fail("identity_mismatch", `${frame.type} stream route does not match registered attempt`);
  }
  close(): void { this.closed = true; }
  private assertOpen(): void { if (this.closed) fail("protocol_closed", "protocol connection is closed"); }
  private checkSequence(map: Map<string, number>, frame: ReviewTreeFrameV2): void {
    if (frame.streamId === "control" && (frame.type === "challenge" || frame.type === "challenge_response" || frame.type === "session_ready" || frame.type === "session_ready_ack")) {
      const expected = frame.type === "challenge" ? 0 : frame.type === "challenge_response" ? 1 : frame.type === "session_ready" ? 2 : 3;
      if (frame.sequence !== expected) fail("sequence_out_of_order", `${frame.type} must use control sequence ${expected}`);
      map.set(frame.streamId, expected + 1);
      return;
    }
    const initial = frame.streamId === "control"
      ? frame.type === "challenge_response" ? 1 : frame.type === "session_ready" ? 2 : frame.type === "session_ready_ack" ? 3 : 0
      : 0;
    const expected = map.get(frame.streamId) ?? (frame.streamId === "control" && frame.type !== "heartbeat" && frame.type !== "protocol_error" ? 4 : initial);
    if (frame.sequence < expected) fail("sequence_replay", `stream ${frame.streamId} replayed sequence ${frame.sequence}`);
    if (frame.sequence > expected) fail("sequence_out_of_order", `stream ${frame.streamId} expected sequence ${expected}`);
    map.set(frame.streamId, expected + 1);
  }
  accept(frame: Uint8Array): ReviewTreeFrameV2 {
    this.assertOpen();
    let parsed: ReviewTreeFrameV2;
    try {
      parsed = parseReviewTreeFrameV2(frame, {
        maximumFrameBytes: this.limits.maxFrameBytes,
        treeAuthorityId: this.options.treeAuthorityId,
        connectionId: this.options.connectionId,
        connectionEpoch: this.options.connectionEpoch,
        ...(this.sdkMasterSessionId === undefined ? {} : { sdkMasterSessionId: this.sdkMasterSessionId }),
        requireSdkMasterSessionId: this.sdkMasterSessionId !== undefined,
      });
    } catch (error) { this.closed = true; throw error; }
    if (parsed.type === "session_ready") {
      if (this.sdkMasterSessionId !== undefined) { this.closed = true; fail("handshake_invalid", "session_ready was replayed"); }
      this.sdkMasterSessionId = parsed.sdkMasterSessionId;
    } else if (this.sdkMasterSessionId === undefined && parsed.type !== "challenge" && parsed.type !== "challenge_response" && parsed.type !== "protocol_error") {
      this.closed = true; fail("handshake_invalid", "post-bind frame arrived before session_ready");
    }
    this.checkSequence(this.inbound, parsed);
    this.assertStreamRoute(parsed);
    this.reserve(parsed.streamId, frame.byteLength);
    return parsed;
  }
  send(frame: ReviewTreeFrameV2): Uint8Array {
    this.assertOpen();
    const parsed = validateFrame(frame);
    this.assertStreamRoute(parsed);
    if (parsed.treeAuthorityId !== this.options.treeAuthorityId || parsed.connectionId !== this.options.connectionId || parsed.connectionEpoch !== this.options.connectionEpoch) { this.closed = true; fail("identity_mismatch", "outbound frame authority does not match connection"); }
    if (this.sdkMasterSessionId !== undefined && !["challenge", "challenge_response", "session_ready"].includes(parsed.type) && (parsed as Record<string, unknown>).sdkMasterSessionId !== this.sdkMasterSessionId) { this.closed = true; fail("identity_mismatch", "outbound frame SDK master identity mismatch"); }
    if (parsed.type === "session_ready") {
      if (this.sdkMasterSessionId !== undefined && parsed.sdkMasterSessionId !== this.sdkMasterSessionId) { this.closed = true; fail("handshake_invalid", "outbound session identity conflict"); }
      this.sdkMasterSessionId = parsed.sdkMasterSessionId;
    }
    this.checkSequence(this.outbound, parsed);
    const encoded = encodeReviewTreeFrameV2(parsed, { maximumFrameBytes: this.limits.maxFrameBytes });
    this.reserve(parsed.streamId, encoded.byteLength);
    return encoded;
  }
  reserve(streamId: string, bytes: number): void {
    this.assertOpen();
    if (!streamIds.has(streamId as ReviewTreeStreamV2) || !Number.isSafeInteger(bytes) || bytes < 0) fail("message_invalid", "invalid stream reservation");
    const stream = (this.buffered.get(streamId) ?? 0) + bytes;
    if (stream > this.limits.maxStreamBufferedBytes) { this.closed = true; fail("stream_overflow", `stream ${streamId} exceeds buffered limit`); }
    if (this.totalBuffered + bytes > this.limits.maxTreeBufferedBytes) { this.closed = true; fail("tree_overflow", "tree exceeds buffered limit"); }
    this.buffered.set(streamId, stream); this.totalBuffered += bytes;
  }
  release(streamId: string, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) fail("message_invalid", "invalid stream release");
    const current = this.buffered.get(streamId) ?? 0; if (bytes > current) fail("message_invalid", "stream release exceeds reservation");
    this.buffered.set(streamId, current - bytes); this.totalBuffered -= bytes;
  }
  /** Deterministic round-robin stream selection for bounded host backpressure. */
  nextStream(available: readonly string[]): string | undefined {
    const known = available.filter((stream) => streamIds.has(stream as ReviewTreeStreamV2));
    if (known.length === 0) return undefined;
    const index = this.turn++ % known.length;
    return known[index];
  }
}

/** Convenience facade combining frame parsing with one connection's routing authority. */
export class GjcReviewTreeProtocolV2 {
  readonly sequencer: ReviewTreeProtocolSequencerV2;
  readonly limits: TreeProtocolLimitsV2;
  constructor(options: ReviewTreeProtocolSequencerOptionsV2) {
    this.sequencer = new ReviewTreeProtocolSequencerV2(options);
    this.limits = this.sequencer.limits;
  }
  get isClosed(): boolean { return this.sequencer.isClosed; }
  encode(frame: ReviewTreeFrameV2): Uint8Array { return this.sequencer.send(frame); }
  decode(frame: Uint8Array): ReviewTreeFrameV2 { return this.sequencer.accept(frame); }
  registerStreamRoute(route: ReviewTreeStreamRouteV2): void { this.sequencer.registerStreamRoute(route); }
  registerStream(route: ReviewTreeStreamRouteV2): void { this.sequencer.registerStreamRoute(route); }
  replaceStreamRoute(route: ReviewTreeStreamRouteV2): void { this.sequencer.replaceStreamRoute(route); }
  close(): void { this.sequencer.close(); }
  static challenge(input: { readonly treeAuthorityId: string; readonly connectionId: string; readonly connectionEpoch: number; readonly authorityDigest: string; readonly snapshotDigest: string; readonly limits?: Partial<TreeProtocolLimitsV2>; readonly sequence?: number; readonly nonce?: string }): ReviewTreeChallengeFrameV2 {
    const limits = normalizeTreeProtocolLimitsV2(input.limits); return { version: 2, type: "challenge", treeAuthorityId: input.treeAuthorityId, connectionId: input.connectionId, connectionEpoch: input.connectionEpoch, streamId: "control", sequence: input.sequence ?? 0, authorityDigest: input.authorityDigest, snapshotDigest: input.snapshotDigest, limitsDigest: limitsDigest(limits), nonce: input.nonce ?? randomBytes(32).toString("hex") };
  }
  static challengeResponse(challenge: ReviewTreeChallengeFrameV2): ReviewTreeChallengeResponseFrameV2 { return { version: 2, type: "challenge_response", treeAuthorityId: challenge.treeAuthorityId, connectionId: challenge.connectionId, connectionEpoch: challenge.connectionEpoch, streamId: "control", sequence: 1, nonce: challenge.nonce }; }
  static verifyChallengeResponse(challenge: ReviewTreeChallengeFrameV2, response: ReviewTreeChallengeResponseFrameV2): void { const left = Buffer.from(challenge.nonce, "hex"); const right = Buffer.from(response.nonce, "hex"); if (left.length !== right.length || !timingSafeEqual(left, right)) fail("handshake_invalid", "challenge response nonce mismatch"); }
}

const GJC_REVIEW_TREE_PROTOCOL_IMPLEMENTATION_DIGEST_V2 = sha256Hex(
  readFileSync(fileURLToPath(import.meta.url), "utf8"),
);
export const GJC_REVIEW_TREE_PROTOCOL_BINDING_V2 = Object.freeze({
  schemaVersion: 2,
  hardLimits: GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2,
  implementationDigest: GJC_REVIEW_TREE_PROTOCOL_IMPLEMENTATION_DIGEST_V2,
});

export { limitsDigest as treeProtocolLimitsDigestV2 };
