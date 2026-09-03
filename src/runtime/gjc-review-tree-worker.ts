import { randomUUID } from "node:crypto";
import { closeSync, read, readFileSync, readSync, writeSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Api, Model } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { kNoAuth, ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import type { ToolDefinition } from "@gajae-code/coding-agent/extensibility/extensions/types";
import { createAgentSession, Settings } from "@gajae-code/coding-agent/sdk";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import { z } from "zod";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import {
  encodeReviewSessionFrame,
  parseReviewSessionFrame,
  REVIEW_SESSION_BROKER_FD,
  REVIEW_SESSION_FRAME_HEADER_BYTES,
  REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES,
  REVIEW_SESSION_MAX_FRAME_BYTES,
  type REVIEW_SESSION_PROTOCOL_LIMITS,
  type ReviewSessionEvidenceOperation,
  type ReviewSessionFrame,
  type ReviewSessionFrameHeader,
  type ReviewSessionModelEndFrame,
  ReviewSessionProtocol,
  type ReviewSessionRole,
  type WrapUpPhase,
} from "../providers/gjc-review-tree-protocol.js";
import {
  decodeLaneReviewDocument,
  decodeNormalizedReviewDocument,
  decodePullRequestSummaryDocument,
  type LaneReviewDocument,
  laneReviewDocumentDigest,
  type NormalizedReviewDocument,
  normalizedReviewDocumentDigest,
  type PullRequestSummaryDocument,
  pullRequestSummaryDocumentDigest,
  REVIEW_TREE_LANES_V2,
  type ReviewTreeLaneV2,
} from "../storage/repository-types.js";
import { composeLaneReviewPrompt, LANE_REVIEW_PROMPT_BINDING, LANE_REVIEW_PROMPT_DIGEST } from "./gjc-lane-prompt.js";
import {
  composeWrapUpNormalizationPrompt,
  composeWrapUpSummaryPrompt,
  WRAP_UP_PROMPT_DIGEST,
} from "./gjc-review-master-prompt.js";

export type ReviewSessionDocument = LaneReviewDocument | PullRequestSummaryDocument | NormalizedReviewDocument;

/** One process invocation owns exactly one durable independent SDK session. */
export interface ReviewSessionWorkerInput {
  readonly treeId: string;
  readonly sessionBindingId: string;
  readonly role: ReviewSessionRole;
  readonly lane?: ReviewTreeLaneV2;
  readonly phase?: WrapUpPhase;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly snapshotDigest: string;
  readonly authorityDigest: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly promptDigest: string;
  readonly engineBindingDigest: string;
  readonly inputSetDigest: string;
  readonly receiptLedgerDigest: string;
  readonly normalizationAuthority?: Readonly<{
    readonly summaryArtifactDigest: string;
    readonly laneArtifactDigests: Readonly<Record<ReviewTreeLaneV2, string>>;
    readonly dispositions: readonly unknown[];
    readonly limitations: readonly unknown[];
    readonly normalizedFindings: readonly unknown[];
    readonly rawEvidenceDigest: string;
    readonly laneSetDigest: string;
    readonly summaryDigest: string;
    readonly finalEvidenceDigest: string;
  }>;
  readonly leaseEpoch: number;
  readonly sdkSessionPath: string;
  readonly sdkSessionId?: string;
  readonly brokerFd?: number;
  readonly connectionId?: string;
  readonly connectionEpoch?: number;
  readonly worktreePath?: string;
  readonly task?: string;
  readonly limits?: Partial<typeof REVIEW_SESSION_PROTOCOL_LIMITS>;
  readonly installSeccomp?: boolean;
}

export interface ReviewSessionWorkerResult {
  readonly treeId: string;
  readonly sessionBindingId: string;
  readonly role: ReviewSessionRole;
  readonly lane?: ReviewTreeLaneV2;
  readonly phase?: WrapUpPhase;
  readonly attemptId: string;
  readonly sdkSessionId: string;
  readonly sdkSessionPath: string;
  readonly artifactDigest: string;
  readonly document: ReviewSessionDocument;
}

const digestSchema = { type: "string", pattern: "^[0-9a-f]{64}$" } as const;
const exactEvidenceSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "exact_text" },
    snapshotDigest: digestSchema,
    path: { type: "string" },
    startByte: { type: "integer", minimum: 0 },
    endByte: { type: "integer", minimum: 1 },
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
    receiptSequence: { type: "integer", minimum: 1 },
    receiptDigest: digestSchema,
  },
  required: [
    "type",
    "snapshotDigest",
    "path",
    "startByte",
    "endByte",
    "startLine",
    "endLine",
    "receiptSequence",
    "receiptDigest",
  ],
} as const;
const diffEvidenceSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "diff_hunk" },
    snapshotDigest: digestSchema,
    oldPath: { type: ["string", "null"] },
    newPath: { type: ["string", "null"] },
    side: { enum: ["preimage", "postimage"] },
    diffStartByte: { type: "integer", minimum: 0 },
    diffEndByte: { type: "integer", minimum: 1 },
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
    receiptSequence: { type: "integer", minimum: 1 },
    receiptDigest: digestSchema,
  },
  required: [
    "type",
    "snapshotDigest",
    "oldPath",
    "newPath",
    "side",
    "diffStartByte",
    "diffEndByte",
    "startLine",
    "endLine",
    "receiptSequence",
    "receiptDigest",
  ],
} as const;
const deletedEvidenceSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "deleted_preimage" },
    snapshotDigest: digestSchema,
    oldPath: { type: "string" },
    deletionManifestEntryDigest: digestSchema,
    diffStartByte: { type: "integer", minimum: 0 },
    diffEndByte: { type: "integer", minimum: 1 },
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
    receiptSequence: { type: "integer", minimum: 1 },
    receiptDigest: digestSchema,
  },
  required: [
    "type",
    "snapshotDigest",
    "oldPath",
    "deletionManifestEntryDigest",
    "diffStartByte",
    "diffEndByte",
    "startLine",
    "endLine",
    "receiptSequence",
    "receiptDigest",
  ],
} as const;
const binaryEvidenceSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "binary_unsupported" },
    snapshotDigest: digestSchema,
    path: { type: "string" },
    manifestEntryDigest: digestSchema,
    preventedClaim: { type: "string" },
  },
  required: ["type", "snapshotDigest", "path", "manifestEntryDigest", "preventedClaim"],
} as const;
const policyEvidenceSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "host_policy" },
    policyBundleDigest: digestSchema,
    ruleId: { type: "string" },
    ruleVersion: { type: "integer", minimum: 1 },
    ruleDigest: digestSchema,
  },
  required: ["type", "policyBundleDigest", "ruleId", "ruleVersion", "ruleDigest"],
} as const;
const intentEvidenceSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "intent" },
    snapshotDigest: digestSchema,
    field: { enum: ["title", "body"] },
    projectionDigest: digestSchema,
    startByte: { type: "integer", minimum: 0 },
    endByte: { type: "integer", minimum: 1 },
    receiptSequence: { type: "integer", minimum: 1 },
    receiptDigest: digestSchema,
  },
  required: [
    "type",
    "snapshotDigest",
    "field",
    "projectionDigest",
    "startByte",
    "endByte",
    "receiptSequence",
    "receiptDigest",
  ],
} as const;
const sourceEvidenceSchema = Object.freeze({
  oneOf: [
    exactEvidenceSchema,
    diffEvidenceSchema,
    deletedEvidenceSchema,
    binaryEvidenceSchema,
    policyEvidenceSchema,
    {
      type: "object",
      additionalProperties: false,
      properties: {
        type: { const: "repository_plus_policy" },
        repository: { oneOf: [exactEvidenceSchema, diffEvidenceSchema, deletedEvidenceSchema] },
        policy: policyEvidenceSchema,
      },
      required: ["type", "repository", "policy"],
    },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        type: { const: "intent_plus_implementation" },
        intent: intentEvidenceSchema,
        implementation: {
          oneOf: [exactEvidenceSchema, diffEvidenceSchema, deletedEvidenceSchema, policyEvidenceSchema],
        },
      },
      required: ["type", "intent", "implementation"],
    },
  ],
});
const rawFindingSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schemaVersion: { const: 1 },
    targetId: { type: "string" },
    action: { type: "string" },
    severity: { enum: ["P0", "P1", "P2", "P3"] },
    title: { type: "string" },
    explanation: { type: "string" },
    evidence: sourceEvidenceSchema,
    sourceRole: { type: "string", enum: [...REVIEW_TREE_LANES_V2] },
  },
  required: ["schemaVersion", "targetId", "action", "severity", "title", "explanation", "evidence", "sourceRole"],
});
const limitationSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schemaVersion: { const: 1 },
    category: {
      enum: [
        "environment_unavailable",
        "evidence_unavailable",
        "verification_not_run",
        "ci_unavailable",
        "platform_unknown",
        "binary_unsupported",
      ],
    },
    fact: { type: "string" },
    preventedClaim: { type: "string" },
    evidence: sourceEvidenceSchema,
    relatedRawFindingIndex: { type: "integer", minimum: 0 },
    sourceRole: { type: "string", enum: [...REVIEW_TREE_LANES_V2] },
  },
  required: ["schemaVersion", "category", "fact", "preventedClaim", "sourceRole"],
});
const conclusionSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: { enum: ["DEFECTS_FOUND", "NO_DEFECT", "INCONCLUSIVE"] },
    rationale: { type: "string" },
    evidence: sourceEvidenceSchema,
  },
  required: ["verdict", "rationale", "evidence"],
});

export const LANE_REVIEW_DOCUMENT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schemaVersion: { const: 1 },
    treeId: { type: "string" },
    repositoryId: { type: "string" },
    pullRequestNumber: { type: "integer", minimum: 1 },
    headSha: { type: "string" },
    baseSha: { type: "string" },
    snapshotDigest: { type: "string" },
    lane: { type: "string", enum: [...REVIEW_TREE_LANES_V2] },
    attemptId: { type: "string" },
    descriptorDigest: { type: "string" },
    promptDigest: { type: "string" },
    engineBindingDigest: { type: "string" },
    inputSetDigest: { type: "string" },
    status: { type: "string", enum: ["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"] },
    summary: { type: "string" },
    coverageSummary: { type: "string", maxLength: 1_000 },
    conclusion: conclusionSchema,
    findings: { type: "array", maxItems: 25, items: rawFindingSchema },
    limitations: { type: "array", maxItems: 25, items: limitationSchema },
    receiptLedgerDigest: { type: "string" },
    createdAt: { type: "string" },
  },
  required: [
    "schemaVersion",
    "treeId",
    "repositoryId",
    "pullRequestNumber",
    "headSha",
    "baseSha",
    "snapshotDigest",
    "lane",
    "attemptId",
    "descriptorDigest",
    "promptDigest",
    "engineBindingDigest",
    "inputSetDigest",
    "status",
    "summary",
    "coverageSummary",
    "conclusion",
    "findings",
    "limitations",
    "receiptLedgerDigest",
    "createdAt",
  ],
});

export const PULL_REQUEST_SUMMARY_DOCUMENT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schemaVersion: { const: 1 },
    phase: { const: "SUMMARY" },
    treeId: { type: "string" },
    repositoryId: { type: "string" },
    pullRequestNumber: { type: "integer", minimum: 1 },
    headSha: { type: "string" },
    baseSha: { type: "string" },
    snapshotDigest: { type: "string" },
    attemptId: { type: "string" },
    descriptorDigest: { type: "string" },
    promptDigest: { type: "string" },
    engineBindingDigest: { type: "string" },
    inputSetDigest: { type: "string" },
    summary: { type: "string" },
    coverageSummary: { type: "string", maxLength: 180 },
    receiptLedgerDigest: { type: "string" },
    createdAt: { type: "string" },
  },
  required: [
    "schemaVersion",
    "phase",
    "treeId",
    "repositoryId",
    "pullRequestNumber",
    "headSha",
    "baseSha",
    "snapshotDigest",
    "attemptId",
    "descriptorDigest",
    "promptDigest",
    "engineBindingDigest",
    "inputSetDigest",
    "summary",
    "coverageSummary",
    "receiptLedgerDigest",
    "createdAt",
  ],
});

const normalizedDispositionSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    rawFindingId: { type: "string" },
    disposition: { enum: ["preserve", "demote", "reject", "owner_confirmation"] },
    reason: { type: "string" },
  },
  required: ["rawFindingId", "disposition", "reason"],
});
const finalFindingSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schemaVersion: { const: 1 },
    findingId: { type: "string" },
    originRawFindingIds: { type: "array", items: { type: "string" } },
    targetId: { type: "string" },
    action: { type: "string" },
    severity: { enum: ["P0", "P1", "P2", "P3"] },
    title: { type: "string" },
    explanation: { type: "string" },
    evidence: sourceEvidenceSchema,
    evidenceDigest: digestSchema,
    sourceRoles: { type: "array", items: { type: "string", enum: [...REVIEW_TREE_LANES_V2] } },
    adjudicationReasonCode: { type: "string" },
  },
  required: [
    "schemaVersion",
    "findingId",
    "originRawFindingIds",
    "targetId",
    "action",
    "severity",
    "title",
    "explanation",
    "evidence",
    "evidenceDigest",
    "sourceRoles",
    "adjudicationReasonCode",
  ],
});
export const NORMALIZED_REVIEW_DOCUMENT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schemaVersion: { const: 1 },
    phase: { const: "NORMALIZE" },
    treeId: { type: "string" },
    repositoryId: { type: "string" },
    pullRequestNumber: { type: "integer", minimum: 1 },
    headSha: { type: "string" },
    baseSha: { type: "string" },
    snapshotDigest: { type: "string" },
    attemptId: { type: "string" },
    descriptorDigest: { type: "string" },
    promptDigest: { type: "string" },
    engineBindingDigest: { type: "string" },
    inputSetDigest: { type: "string" },
    summaryArtifactDigest: { type: "string" },
    laneArtifactDigests: { type: "object", additionalProperties: false },
    dispositions: { type: "array", maxItems: 125, items: normalizedDispositionSchema },
    limitations: { type: "array", maxItems: 25, items: limitationSchema },
    normalizedFindings: { type: "array", maxItems: 125, items: finalFindingSchema },
    rawEvidenceDigest: { type: "string" },
    laneSetDigest: { type: "string" },
    summaryDigest: { type: "string" },
    finalEvidenceDigest: { type: "string" },
    receiptLedgerDigest: { type: "string" },
    createdAt: { type: "string" },
  },
  required: [
    "schemaVersion",
    "phase",
    "treeId",
    "repositoryId",
    "pullRequestNumber",
    "headSha",
    "baseSha",
    "snapshotDigest",
    "attemptId",
    "descriptorDigest",
    "promptDigest",
    "engineBindingDigest",
    "inputSetDigest",
    "summaryArtifactDigest",
    "laneArtifactDigests",
    "dispositions",
    "limitations",
    "normalizedFindings",
    "rawEvidenceDigest",
    "laneSetDigest",
    "summaryDigest",
    "finalEvidenceDigest",
    "receiptLedgerDigest",
    "createdAt",
  ],
});

export const REVIEW_SESSION_WORKER_TOOL_SCHEMA = Object.freeze({
  schemaVersion: 1,
  lane: {
    evidenceNext: {
      name: "parang_lane_evidence_next",
      input: { type: "object", additionalProperties: false, properties: {} },
    },
    factRead: {
      name: "parang_lane_fact_read",
      input: { type: "object", additionalProperties: false, required: ["path", "offset", "length"] },
    },
    output: LANE_REVIEW_DOCUMENT_SCHEMA,
  },
  summary: {
    evidenceNext: {
      name: "parang_wrapup_evidence_next",
      input: { type: "object", additionalProperties: false, properties: {} },
    },
    output: PULL_REQUEST_SUMMARY_DOCUMENT_SCHEMA,
  },
  normalize: {
    documentsNext: {
      name: "parang_wrapup_documents_next",
      input: { type: "object", additionalProperties: false, properties: {} },
    },
    output: NORMALIZED_REVIEW_DOCUMENT_SCHEMA,
  },
});
export const REVIEW_SESSION_WORKER_TOOL_SCHEMA_DIGEST = sha256Hex(
  canonicalizeJson(REVIEW_SESSION_WORKER_TOOL_SCHEMA as unknown as JsonValue),
);

const noArgs = z.object({}).strict();
const factReadSchema = z
  .object({
    path: z.string().min(1).max(4_096),
    offset: z.number().int().min(0),
    length: z.number().int().min(1).max(200_000),
  })
  .strict();
const documentEnvelope = z.object({ result: z.object({ data: z.unknown() }).strict() }).strict();

const brokerModel: Model<Api> = {
  id: "review-session-broker",
  name: "review-session-broker",
  provider: "parang",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

class CredentiallessModelRegistry extends ModelRegistry {
  override getAll(): Model<Api>[] {
    return [brokerModel];
  }
  override getAvailable(): Model<Api>[] {
    return [brokerModel];
  }
  override getAvailableForProfileActivation(): Model<Api>[] {
    return [brokerModel];
  }
  override find(provider: string, modelId: string): Model<Api> | undefined {
    return provider === brokerModel.provider && modelId === brokerModel.id ? brokerModel : undefined;
  }
  override async getApiKey(model: Model<Api>): Promise<string | undefined> {
    return model.provider === brokerModel.provider && model.id === brokerModel.id ? kNoAuth : super.getApiKey(model);
  }
  override async getApiKeyForProvider(provider: string): Promise<string | undefined> {
    return provider === brokerModel.provider ? kNoAuth : super.getApiKeyForProvider(provider);
  }
  override hasConfiguredAuth(model: Model<Api>): boolean {
    return model.provider === brokerModel.provider && model.id === brokerModel.id;
  }
  override isCredentiallessProvider(provider: string): boolean {
    return provider === brokerModel.provider || super.isCredentiallessProvider(provider);
  }
}

function output(value: unknown): { readonly content: readonly [{ readonly type: "text"; readonly text: string }] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}
function contextJson(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value))
    return value.map((child) =>
      child === undefined || typeof child === "function" || typeof child === "symbol" ? null : contextJson(child),
    );
  if (typeof value !== "object") throw new Error("SDK model context is not JSON");
  const result: Record<string, JsonValue> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (
      [
        "credential",
        "credentials",
        "token",
        "password",
        "secret",
        "authorization",
        "apiKey",
        "leaseToken",
        "statePath",
        "worktreePath",
        "factsPath",
        "databasePath",
      ].includes(key)
    )
      throw new Error("SDK context contains host authority");
    if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
    result[key] = contextJson(child);
  }
  return result;
}
function frameBytes(fd: number, maxBytes: number): Uint8Array {
  const header = Buffer.alloc(REVIEW_SESSION_FRAME_HEADER_BYTES);
  for (let offset = 0; offset < header.length; ) {
    const count = readSync(fd, header, offset, header.length - offset, null);
    if (count <= 0) throw new Error("host closed fd-3 before frame header");
    offset += count;
  }
  const size = header.readUInt32BE(0);
  if (size > maxBytes - REVIEW_SESSION_FRAME_HEADER_BYTES) throw new Error("host sent an oversized frame");
  const frame = Buffer.alloc(size + REVIEW_SESSION_FRAME_HEADER_BYTES);
  header.copy(frame);
  for (let offset = REVIEW_SESSION_FRAME_HEADER_BYTES; offset < frame.length; ) {
    const count = readSync(fd, frame, offset, frame.length - offset, null);
    if (count <= 0) throw new Error("host closed fd-3 during frame");
    offset += count;
  }
  return frame;
}
function writeBytes(fd: number, bytes: Uint8Array): void {
  for (let offset = 0; offset < bytes.byteLength; ) {
    const count = writeSync(fd, bytes, offset, bytes.byteLength - offset, null);
    if (count <= 0) throw new Error("host closed fd-3 while writing");
    offset += count;
  }
}
const readAsync = promisify(read);
async function frameBytesAsync(fd: number, maxBytes: number): Promise<Uint8Array> {
  const header = Buffer.alloc(REVIEW_SESSION_FRAME_HEADER_BYTES);
  for (let offset = 0; offset < header.length; ) {
    const result = await readAsync(fd, header, offset, header.length - offset, null);
    if (result.bytesRead <= 0) throw new Error("host closed fd-3 before frame header");
    offset += result.bytesRead;
  }
  const size = header.readUInt32BE(0);
  if (size > maxBytes - REVIEW_SESSION_FRAME_HEADER_BYTES) throw new Error("host sent an oversized frame");
  const frame = Buffer.alloc(size + REVIEW_SESSION_FRAME_HEADER_BYTES);
  header.copy(frame);
  for (let offset = REVIEW_SESSION_FRAME_HEADER_BYTES; offset < frame.length; ) {
    const result = await readAsync(fd, frame, offset, frame.length - offset, null);
    if (result.bytesRead <= 0) throw new Error("host closed fd-3 during frame");
    offset += result.bytesRead;
  }
  return frame;
}

class SessionBridge {
  private readonly pending = new Map<
    string,
    {
      readonly types: readonly string[];
      readonly resolve: (frame: ReviewSessionFrame) => void;
      readonly reject: (error: Error) => void;
      readonly stream?: AssistantMessageEventStream;
    }
  >();
  private readonly protocol: ReviewSessionProtocol;
  private readerStarted = false;
  private closed = false;
  private failure: string | undefined;
  private outboundSequence = 0;
  private readonly seenRequests = new Set<string>();
  constructor(
    private readonly fd: number,
    input: ReviewSessionWorkerInput,
    private readonly sdkSessionId: string,
    private readonly connectionId: string,
    private readonly connectionEpoch: number,
  ) {
    this.protocol = new ReviewSessionProtocol({
      treeId: input.treeId,
      sessionBindingId: input.sessionBindingId,
      attemptId: input.attemptId,
      descriptorDigest: input.descriptorDigest,
      role: input.role,
      ...(input.lane === undefined ? {} : { lane: input.lane }),
      ...(input.phase === undefined ? {} : { phase: input.phase }),
      connectionId,
      connectionEpoch,
      sdkSessionId,
      ...(input.limits === undefined ? {} : { limits: input.limits }),
    });
  }
  header(type: string): ReviewSessionFrameHeader {
    return {
      version: 1,
      type,
      treeId: this.protocol.options.treeId,
      sessionBindingId: this.protocol.options.sessionBindingId,
      attemptId: this.protocol.options.attemptId,
      descriptorDigest: this.protocol.options.descriptorDigest,
      connectionId: this.connectionId,
      connectionEpoch: this.connectionEpoch,
      sequence: this.outboundSequence,
      role: this.protocol.options.role,
      ...(this.protocol.options.lane === undefined ? {} : { lane: this.protocol.options.lane }),
      ...(this.protocol.options.phase === undefined ? {} : { phase: this.protocol.options.phase }),
      sdkSessionId: this.sdkSessionId,
    };
  }
  send(frame: ReviewSessionFrame): void {
    const encoded = this.protocol.encode(frame);
    writeBytes(this.fd, encoded);
    this.outboundSequence += 1;
  }
  beginApplicationFrames(): void {
    // Control handshake occupies durable sequence values 0..3.
    this.outboundSequence = 4;
    this.protocol.beginApplicationFrames();
  }
  accept(bytes: Uint8Array): ReviewSessionFrame {
    return this.protocol.accept(bytes);
  }
  start(): void {
    if (this.readerStarted) return;
    this.readerStarted = true;
    void this.readLoop();
  }
  private async readLoop(): Promise<void> {
    try {
      for (;;) {
        const bytes = await frameBytesAsync(this.fd, this.protocol.limits.maxFrameBytes);
        const frame = this.accept(bytes);
        this.protocol.release(bytes.byteLength);
        if (frame.type === "heartbeat") {
          this.send({
            ...this.header("heartbeat_ack"),
            type: "heartbeat_ack",
            leaseEpoch: frame.leaseEpoch,
            counter: frame.counter,
          });
          continue;
        }
        if (frame.type === "heartbeat_ack") continue;
        if (frame.type === "session_cancel") throw new Error(`host cancelled independent session: ${frame.cause}`);
        const requestId = "requestId" in frame ? frame.requestId : undefined;
        if (requestId === undefined) throw new Error(`host sent unsolicited ${frame.type}`);
        const pending = this.pending.get(requestId);
        if (!pending) throw new Error(`host sent a foreign request ${requestId}`);
        if (frame.type === "model_event" && pending.stream) {
          pending.stream.push(frame.event as never);
          continue;
        }
        if (frame.type === "model_end" && pending.stream) {
          const end = frame as ReviewSessionModelEndFrame;
          if (end.reason === "error" || end.reason === "cancelled")
            pending.stream.fail(new Error(`host model request ended: ${end.reason}`));
          else pending.stream.end();
          this.pending.delete(requestId);
          continue;
        }
        if (!pending.types.includes(frame.type))
          throw new Error(`host response ${frame.type} does not match ${requestId}`);
        this.pending.delete(requestId);
        pending.resolve(frame);
      }
    } catch (error) {
      this.closed = true;
      const failure = error instanceof Error ? error : new Error(String(error));
      this.failure = failure.message;
      for (const pending of this.pending.values()) {
        pending.reject(failure);
        pending.stream?.fail(failure);
      }
      this.pending.clear();
    }
  }
  failureMessage(): string | undefined {
    return this.failure;
  }
  request<T extends ReviewSessionFrame>(
    frame: ReviewSessionFrame,
    expected: string | readonly string[],
    requestId: string,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("fd-3 session bridge is closed"));
    if (this.seenRequests.has(requestId)) return Promise.reject(new Error(`request ${requestId} was replayed`));
    this.seenRequests.add(requestId);
    const types = typeof expected === "string" ? [expected] : [...expected];
    const promise = new Promise<ReviewSessionFrame>((resolve, reject) =>
      this.pending.set(requestId, { types, resolve, reject }),
    );
    this.send(frame);
    return promise as Promise<T>;
  }
  openModel(frame: ReviewSessionModelRequestFrameLike): AssistantMessageEventStream {
    const stream = new AssistantMessageEventStream(() => {
      this.send({
        ...this.header("model_cancel"),
        type: "model_cancel",
        requestId: frame.requestId,
        cause: "steering",
      });
    });
    this.pending.set(frame.requestId, {
      types: ["model_event"],
      resolve: () => undefined,
      reject: (error) => stream.fail(error),
      stream,
    });
    this.seenRequests.add(frame.requestId);
    this.send(frame as ReviewSessionFrame);
    return stream;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.protocol.close();
    try {
      closeSync(this.fd);
    } catch {
      /* host may already have closed the descriptor */
    }
    const failure = new Error("independent session bridge closed");
    for (const pending of this.pending.values()) {
      pending.reject(failure);
      pending.stream?.fail(failure);
    }
    this.pending.clear();
  }
}
type ReviewSessionModelRequestFrameLike = ReviewSessionFrame & {
  readonly type: "model_request";
  readonly requestId: string;
};

function identityMatch(input: ReviewSessionWorkerInput, document: ReviewSessionDocument): void {
  const expected: Record<string, unknown> = {
    treeId: input.treeId,
    repositoryId: input.repositoryId,
    pullRequestNumber: input.pullRequestNumber,
    headSha: input.headSha.toLowerCase(),
    baseSha: input.baseSha.toLowerCase(),
    snapshotDigest: input.snapshotDigest,
    attemptId: input.attemptId,
    descriptorDigest: input.descriptorDigest,
    promptDigest: input.promptDigest,
    engineBindingDigest: input.engineBindingDigest,
    inputSetDigest: input.inputSetDigest,
  };
  for (const [key, value] of Object.entries(expected))
    if ((document as unknown as Record<string, unknown>)[key] !== value)
      throw new Error(`submitted document ${key} does not match host binding`);
  if (input.role === "LANE" && (document as LaneReviewDocument).lane !== input.lane)
    throw new Error("submitted lane document has a foreign lane");
  if (
    input.role === "WRAPUP" &&
    (document as PullRequestSummaryDocument | NormalizedReviewDocument).phase !== input.phase
  )
    throw new Error("submitted wrap-up document has a foreign phase");
}
function documentDigest(document: ReviewSessionDocument): string {
  if ("phase" in document && document.phase === "SUMMARY") return pullRequestSummaryDocumentDigest(document);
  if ("phase" in document && document.phase === "NORMALIZE") return normalizedReviewDocumentDigest(document);
  return laneReviewDocumentDigest(document);
}

async function readHostEvidence(
  bridge: SessionBridge,
  _input: ReviewSessionWorkerInput,
  operation: ReviewSessionEvidenceOperation,
  path?: string,
  offset?: number,
  length?: number,
): Promise<ReviewSessionFrame> {
  const requestId = randomUUID();
  return await bridge.request(
    {
      ...bridge.header("evidence_read"),
      type: "evidence_read",
      requestId,
      operation,
      ...(path === undefined ? {} : { path }),
      ...(offset === undefined ? {} : { offset }),
      ...(length === undefined ? {} : { length }),
    } as ReviewSessionFrame,
    "evidence_result",
    requestId,
  );
}

function laneEvidenceTools(bridge: SessionBridge, input: ReviewSessionWorkerInput): ToolDefinition[] {
  if (input.lane === undefined) throw new Error("lane session requires lane identity");
  const required =
    input.lane === "A1"
      ? ["manifest", "pr_metadata", "ci_summary", "intent_projection"]
      : ["manifest", "pr_metadata", "ci_summary"];
  let operationIndex = 0;
  let offset = 0;
  let done = false;
  const evidenceNext: ToolDefinition = {
    name: "parang_lane_evidence_next",
    label: "Read next exact-head lane evidence",
    description:
      "Read the next host-selected evidence object or contiguous diff chunk. Takes no arguments; repeat until phase complete.",
    parameters: noArgs,
    async execute() {
      if (done) return output({ phase: "complete" });
      const operation = required[operationIndex];
      if (operation !== undefined) {
        operationIndex += 1;
        const frame = await readHostEvidence(bridge, input, operation as ReviewSessionEvidenceOperation);
        return output({ phase: operation, evidence: frame.type === "evidence_result" ? frame : undefined });
      }
      const frame = await readHostEvidence(
        bridge,
        input,
        "read_diff",
        undefined,
        offset,
        REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES,
      );
      if (frame.type !== "evidence_result") throw new Error("host returned an invalid evidence result");
      offset += frame.bytesRead;
      done = frame.eof;
      return output({ phase: done ? "complete" : "diff", evidence: frame });
    },
  } as unknown as ToolDefinition;
  const factRead: ToolDefinition = {
    name: "parang_lane_fact_read",
    label: "Read exact-head finding evidence",
    description: "Read one bounded exact-head file range for an actionable finding.",
    parameters: factReadSchema,
    async execute(_id: string, value: unknown) {
      const request = factReadSchema.parse(value);
      const frame = await readHostEvidence(bridge, input, "read_file", request.path, request.offset, request.length);
      return output(frame.type === "evidence_result" ? frame : undefined);
    },
  } as unknown as ToolDefinition;
  return [evidenceNext, factRead];
}

function wrapUpEvidenceTools(bridge: SessionBridge, input: ReviewSessionWorkerInput): ToolDefinition[] {
  if (input.phase === "NORMALIZE") {
    let complete = false;
    return [
      {
        name: "parang_wrapup_documents_next",
        label: "Read accepted review documents",
        description:
          "Read exactly five accepted COMPLETE lane documents and then the accepted summary. Takes no arguments; repeat until phase complete.",
        parameters: noArgs,
        async execute() {
          if (complete) return output({ phase: "complete" });
          const frame = await readHostEvidence(bridge, input, "lane_documents");
          if (frame.type !== "evidence_result") throw new Error("host returned an invalid accepted-document result");
          complete = frame.eof;
          return output({ phase: complete ? "complete" : "documents", evidence: frame });
        },
      } as unknown as ToolDefinition,
    ];
  }
  let offset = 0;
  let complete = false;
  const operations: ReviewSessionEvidenceOperation[] = ["manifest", "pr_metadata", "ci_summary"];
  let operationIndex = 0;
  return [
    {
      name: "parang_wrapup_evidence_next",
      label: "Read next exact-head summary evidence",
      description:
        "Read the next host-selected evidence object or contiguous full-diff chunk. Takes no arguments; repeat until phase complete.",
      parameters: noArgs,
      async execute() {
        if (complete) return output({ phase: "complete" });
        const selected = operations[operationIndex];
        if (selected !== undefined) {
          operationIndex += 1;
          const frame = await readHostEvidence(bridge, input, selected);
          return output({ phase: selected, evidence: frame.type === "evidence_result" ? frame : undefined });
        }
        const frame = await readHostEvidence(
          bridge,
          input,
          "read_diff",
          undefined,
          offset,
          REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES,
        );
        if (frame.type !== "evidence_result") throw new Error("host returned an invalid evidence result");
        offset += frame.bytesRead;
        complete = frame.eof;
        return output({ phase: complete ? "complete" : "diff", evidence: frame });
      },
    } as unknown as ToolDefinition,
  ];
}

function createSubmitTool(
  bridge: SessionBridge,
  input: ReviewSessionWorkerInput,
  submitted: { document?: ReviewSessionDocument; artifactDigest?: string },
): ToolDefinition {
  let count = 0;
  let submitting = false;
  return {
    name: "yield",
    label: "Submit Result",
    description:
      "Submit exactly one semantic review document inside result.data. The host injects immutable session identity and validates evidence, receipts, and digest authority.",
    parameters: documentEnvelope,
    async execute(_id: string, value: unknown) {
      if (count !== 0 || submitting) throw new Error("independent session may submit exactly one accepted document");
      submitting = true;
      try {
      const envelope = documentEnvelope.parse(value);
      if (envelope.result.data === null || typeof envelope.result.data !== "object" || Array.isArray(envelope.result.data))
        throw new Error("review document proposal must be an object");
      const proposal = envelope.result.data as Record<string, unknown>;
      const raw = {
        ...proposal,
        schemaVersion: 1,
        treeId: input.treeId,
        repositoryId: input.repositoryId,
        pullRequestNumber: input.pullRequestNumber,
        headSha: input.headSha,
        baseSha: input.baseSha,
        snapshotDigest: input.snapshotDigest,
        attemptId: input.attemptId,
        descriptorDigest: input.descriptorDigest,
        promptDigest: input.promptDigest,
        engineBindingDigest: input.engineBindingDigest,
        inputSetDigest: input.inputSetDigest,
        receiptLedgerDigest: input.receiptLedgerDigest,
        createdAt: new Date().toISOString(),
        ...(input.role === "LANE" ? { lane: input.lane } : { phase: input.phase }),
        ...(input.phase === "NORMALIZE"
          ? {
              ...input.normalizationAuthority,
            }
          : {}),
      };
      let document: ReviewSessionDocument;
      if (input.role === "LANE") document = decodeLaneReviewDocument(canonicalizeJson(raw as JsonValue));
      else if (input.phase === "SUMMARY")
        document = decodePullRequestSummaryDocument(canonicalizeJson(raw as JsonValue));
      else document = decodeNormalizedReviewDocument(canonicalizeJson(raw as JsonValue));
      identityMatch(input, document);
      if (input.role === "LANE" && (document as LaneReviewDocument).status !== "COMPLETE")
        throw new Error("lane checkpoint requires COMPLETE document");
      const digest = documentDigest(document);
      const requestId = randomUUID();
      const response = await bridge.request(
        {
          ...bridge.header("document_submit"),
          type: "document_submit",
          requestId,
          document: document as unknown as JsonValue,
          documentDigest: digest,
        } as ReviewSessionFrame,
        ["document_ack", "document_reject"],
        requestId,
      );
      if (response.type !== "document_ack") {
        const code = response.type === "document_reject" ? response.rejectCode : "unexpected_response";
        throw new Error(`host rejected review document: ${code}`);
      }
      if (response.documentDigest !== digest) throw new Error("host acknowledgement changed document digest");
      submitted.document = document;
      submitted.artifactDigest = response.artifactDigest;
      count += 1;
      return {
        content: [{ type: "text", text: "Document submitted." }],
        details: { status: "success", data: document, artifactDigest: response.artifactDigest },
      };
      } finally {
        submitting = false;
      }
    },
  } as unknown as ToolDefinition;
}

function checkInput(input: ReviewSessionWorkerInput): void {
  if (input.role === "LANE" && (input.lane === undefined || input.phase !== undefined))
    throw new Error("LANE input requires exactly one lane and no phase");
  if (input.role === "WRAPUP" && (input.phase === undefined || input.lane !== undefined))
    throw new Error("WRAPUP input requires exactly one phase and no lane");
  if (!isAbsolute(input.sdkSessionPath)) throw new Error("SDK session path must be absolute");
  if (!Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 0)
    throw new Error("independent session lease epoch is invalid");
  if (
    !/^[0-9a-f]{64}$/.test(input.snapshotDigest) ||
    !/^[0-9a-f]{64}$/.test(input.authorityDigest) ||
    !/^[0-9a-f]{64}$/.test(input.descriptorDigest) ||
    !/^[0-9a-f]{64}$/.test(input.promptDigest) ||
    !/^[0-9a-f]{64}$/.test(input.engineBindingDigest) ||
    !/^[0-9a-f]{64}$/.test(input.receiptLedgerDigest) ||
    !/^[0-9a-f]{64}$/.test(input.inputSetDigest)
  )
    throw new Error("independent session identity digests are invalid");
  const expectedPrompt = input.role === "LANE" ? LANE_REVIEW_PROMPT_DIGEST : WRAP_UP_PROMPT_DIGEST;
  if (input.promptDigest !== expectedPrompt)
    throw new Error("prompt digest does not match the selected independent session role");
}

export async function runReviewSessionWorker(input: ReviewSessionWorkerInput): Promise<ReviewSessionWorkerResult> {
  checkInput(input);
  const fd = input.brokerFd ?? REVIEW_SESSION_BROKER_FD;
  if (fd !== REVIEW_SESSION_BROKER_FD) throw new Error("independent review session requires fd 3");
  const worktreePath = input.worktreePath ?? "/workspace";
  const challenge = parseReviewSessionFrame(frameBytes(fd, REVIEW_SESSION_MAX_FRAME_BYTES));
  if (
    challenge.type !== "challenge" ||
    challenge.treeId !== input.treeId ||
    challenge.sessionBindingId !== input.sessionBindingId ||
    challenge.attemptId !== input.attemptId ||
    challenge.descriptorDigest !== input.descriptorDigest ||
    challenge.role !== input.role ||
    challenge.lane !== input.lane ||
    challenge.phase !== input.phase ||
    challenge.snapshotDigest !== input.snapshotDigest ||
    challenge.authorityDigest !== input.authorityDigest
  )
    throw new Error("session challenge does not match host binding");
  const connectionId = input.connectionId ?? challenge.connectionId;
  const connectionEpoch = input.connectionEpoch ?? challenge.connectionEpoch;
  if (challenge.connectionId !== connectionId || challenge.connectionEpoch !== connectionEpoch)
    throw new Error("session challenge connection authority mismatch");
  const challengeResponse = encodeReviewSessionFrame({
    version: 1,
    type: "challenge_response",
    treeId: challenge.treeId,
    sessionBindingId: challenge.sessionBindingId,
    attemptId: challenge.attemptId,
    descriptorDigest: challenge.descriptorDigest,
    connectionId: challenge.connectionId,
    connectionEpoch: challenge.connectionEpoch,
    sequence: 1,
    role: challenge.role,
    ...(challenge.lane === undefined ? {} : { lane: challenge.lane }),
    ...(challenge.phase === undefined ? {} : { phase: challenge.phase }),
    nonce: challenge.nonce,
  });
  writeBytes(fd, challengeResponse);
  const sessionRoot = dirname(input.sdkSessionPath);
  await mkdir(sessionRoot, { recursive: true, mode: 0o700 });
  process.env.HOME = sessionRoot;
  process.env.GJC_CONFIG_DIR = "agent";
  await mkdir(join(sessionRoot, "agent"), { recursive: true, mode: 0o700 });
  await mkdir(worktreePath, { recursive: true, mode: 0o700 });
  const sessionManager = await SessionManager.open(
    input.sdkSessionPath,
    SessionManager.explicitDestination(sessionRoot),
    new FileSessionStorage(),
  );
  const sdkSessionId = sessionManager.getSessionId();
  if (input.sdkSessionId !== undefined && input.sdkSessionId !== sdkSessionId)
    throw new Error("SDK session identity does not match binding");
  const authStorage = await AuthStorage.create(join(sessionRoot, "auth.db"));
  const modelRegistry = new CredentiallessModelRegistry(authStorage, join(sessionRoot, "models.json"));
  const submitted: { document?: ReviewSessionDocument; artifactDigest?: string } = {};
  const protocol = new ReviewSessionProtocol({
    treeId: input.treeId,
    sessionBindingId: input.sessionBindingId,
    attemptId: input.attemptId,
    descriptorDigest: input.descriptorDigest,
    role: input.role,
    ...(input.lane === undefined ? {} : { lane: input.lane }),
    ...(input.phase === undefined ? {} : { phase: input.phase }),
    connectionId,
    connectionEpoch,
    sdkSessionId,
    ...(input.limits === undefined ? {} : { limits: input.limits }),
  });
  const bridge = new SessionBridge(fd, input, sdkSessionId, connectionId, connectionEpoch);
  const tools = [
    createSubmitTool(bridge, input, submitted),
    ...(input.role === "LANE" ? laneEvidenceTools(bridge, input) : wrapUpEvidenceTools(bridge, input)),
  ];
  const systemPrompt =
    input.role === "LANE"
      ? composeLaneReviewPrompt(input.lane!)
      : input.phase === "SUMMARY"
        ? composeWrapUpSummaryPrompt()
        : composeWrapUpNormalizationPrompt();
  const task =
    input.task ??
    (input.role === "LANE"
      ? `Review assigned axis ${input.lane} and submit one full LaneReviewDocument.`
      : input.phase === "SUMMARY"
        ? "Traverse all exact-head evidence and submit one PullRequestSummaryDocument."
        : "Read exactly five lane documents plus the summary and submit one NormalizedReviewDocument.");
  let sdk: Awaited<ReturnType<typeof createAgentSession>> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  try {
    sdk = await createAgentSession({
      cwd: worktreePath,
      agentDir: sessionRoot,
      sessionManager,
      model: brokerModel,
      authStorage,
      modelRegistry,
      settings: Settings.isolated({
        "async.enabled": false,
        "tools.discoveryMode": "off",
        "goal.enabled": false,
        "skills.enabled": false,
        "startup.networkPrewarm": false,
        "memory.backend": "off",
      }),
      activeModelProfile: "review-session",
      modelPattern: "review-session",
      systemPrompt: [systemPrompt],
      toolNames: tools.map((tool) => tool.name),
      customTools: tools,
      disableExtensionDiscovery: true,
      extensions: [],
      skills: [],
      rules: [],
      promptTemplates: [],
      slashCommands: [],
      contextFiles: [],
      workspaceTree: { rootPath: worktreePath, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
      enableMCP: false,
      enableMcpAutoload: false,
      enableLsp: false,
      skipPythonPreflight: true,
      requireYieldTool: true,
    });
    if (sdk.session.sessionId !== sdkSessionId) throw new Error("SDK changed the durable independent session identity");
    let modelRequestCount = 0;
    let modelBridgeFailure: string | undefined;
    sdk.session.agent.streamFn = (_model, context, streamOptions) => {
      modelRequestCount += 1;
      try {
        return bridge.openModel({
          ...bridge.header("model_request"),
          type: "model_request",
          requestId: randomUUID(),
          context: contextJson(context),
          maxTokens: Math.min(streamOptions?.maxTokens ?? 8_192, 8_192),
        } as ReviewSessionModelRequestFrameLike);
      } catch (error) {
        modelBridgeFailure = error instanceof Error ? error.message : String(error);
        throw error;
      }
    };
    bridge.send({ ...bridge.header("session_ready"), type: "session_ready", sequence: 2, sdkSessionId });
    const readyAck = bridge.accept(frameBytes(fd, protocol.limits.maxFrameBytes));
    if (
      readyAck.type !== "session_ready_ack" ||
      readyAck.sdkSessionId !== sdkSessionId ||
      readyAck.snapshotDigest !== input.snapshotDigest ||
      readyAck.authorityDigest !== input.authorityDigest
    )
      throw new Error("host did not acknowledge independent session binding");
    bridge.beginApplicationFrames();
    bridge.start();
    let heartbeatCounter = 0;
    heartbeatTimer = setInterval(() => {
      try {
        bridge.send({
          ...bridge.header("heartbeat"),
          type: "heartbeat",
          leaseEpoch: input.leaseEpoch,
          counter: heartbeatCounter++,
        });
      } catch {
        bridge.close();
      }
    }, protocol.limits.heartbeatIntervalMs);
    await sdk.session.agent.waitForIdle();
    await sdk.session.prompt(task);
    await sdk.session.agent.waitForIdle();
    if (!submitted.document || !submitted.artifactDigest)
      throw new Error(
        `independent session ended without one accepted review document; model requests ${modelRequestCount}${modelBridgeFailure === undefined ? "" : `; bridge ${modelBridgeFailure}`}${bridge.failureMessage() === undefined ? "" : `; read ${bridge.failureMessage()}`}`,
      );
    return {
      treeId: input.treeId,
      sessionBindingId: input.sessionBindingId,
      role: input.role,
      ...(input.lane === undefined ? {} : { lane: input.lane }),
      ...(input.phase === undefined ? {} : { phase: input.phase }),
      attemptId: input.attemptId,
      sdkSessionId,
      sdkSessionPath: input.sdkSessionPath,
      artifactDigest: submitted.artifactDigest,
      document: submitted.document,
    };
  } finally {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    bridge.close();
    try {
      await sdk?.session.dispose();
    } finally {
      authStorage.close();
    }
  }
}

export const REVIEW_SESSION_WORKER_IMPLEMENTATION_DIGEST = sha256Hex(
  readFileSync(fileURLToPath(import.meta.url), "utf8"),
);
export const REVIEW_SESSION_WORKER_AUTHORITY_DIGEST = sha256Hex(
  canonicalizeJson({
    toolSchemaDigest: REVIEW_SESSION_WORKER_TOOL_SCHEMA_DIGEST,
    implementationDigest: REVIEW_SESSION_WORKER_IMPLEMENTATION_DIGEST,
  } as unknown as JsonValue),
);

/**
 * Transitional symbols for importers that have not yet moved off the old
 * launcher module. They are data/schema aliases only; no removed coordinator,
 * child, or transport path is implemented behind them.
 */
export type LaneSemanticResultV1 = LaneReviewDocument;
export const GJC_REVIEW_TREE_LANE_AGENT_NAME_V2 = "review-lane" as const;
export const GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2 =
  "---\nname: review-lane\ndescription: Independent exact-head review lane\ntools: yield,parang_lane_evidence_next,parang_lane_fact_read\n---\n";
export const GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2 = LANE_REVIEW_DOCUMENT_SCHEMA;
export const GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2 = NORMALIZED_REVIEW_DOCUMENT_SCHEMA;
export const GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2 = LANE_REVIEW_PROMPT_BINDING;
export const GJC_REVIEW_TREE_CHILD_PROMPT_DIGEST_V2 = LANE_REVIEW_PROMPT_DIGEST;
export const GJC_REVIEW_TREE_NATIVE_COMPLETION_TIMEOUT_MS_V2 = 1_800_000 as const;
export const GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_V3 = REVIEW_SESSION_WORKER_TOOL_SCHEMA;
export const GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_DIGEST_V3 = REVIEW_SESSION_WORKER_TOOL_SCHEMA_DIGEST;
export const GJC_REVIEW_TREE_WORKER_AUTHORITY_DIGEST_V3 = REVIEW_SESSION_WORKER_AUTHORITY_DIGEST;
export const GJC_REVIEW_TREE_HOST_SYNTHESIS_REQUEST_V2 = Object.freeze({
  summary: "Independent normalization submits the host-validated proposal.",
  findings: [],
  limitations: [],
});

function inputFromArgv(argv: readonly string[]): ReviewSessionWorkerInput {
  const value = JSON.parse(argv[0] ?? "null") as ReviewSessionWorkerInput;
  if (value === null || typeof value !== "object") throw new Error("worker requires one JSON input argument");
  return value;
}

if (import.meta.main) {
  try {
    await runReviewSessionWorker(inputFromArgv(process.argv.slice(2)));
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
