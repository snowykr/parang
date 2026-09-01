import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, read, readFileSync, readSync, writeSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Api, Model } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { isZodSchema, zodToWireSchema } from "@gajae-code/ai/utils/schema";
import { kNoAuth, ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import type { ToolDefinition } from "@gajae-code/coding-agent/extensibility/extensions/types";
import { type AgentRef, AgentRegistry, type RegisterInput } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession, Settings } from "@gajae-code/coding-agent/sdk";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import {
  type SubagentProgressPayload,
  TASK_SUBAGENT_LIFECYCLE_CHANNEL,
  TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@gajae-code/coding-agent/task";
import { discoverAgents } from "@gajae-code/coding-agent/task/discovery";
import { setProjectDir } from "@gajae-code/utils/dirs";
import { z } from "zod";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import { installGjcReviewSeccompFilter } from "../providers/gjc-review-seccomp.js";
import {
  GjcReviewTreeProtocolV2,
  parseReviewTreeFrameV2,
  type ReviewTreeFrameV2,
  type ReviewTreeLaneV2,
  type ReviewTreeEvidenceResultFrameV2,
  type ReviewTreeModelEndFrameV2,
  type ReviewTreeModelEventFrameV2,
  ReviewTreeProtocolSequencerV2,
  type TreeProtocolLimitsV2,
} from "../providers/gjc-review-tree-protocol.js";
import {
  type AttemptDescriptorV2,
  type FindingAdjudicationV1,
  type LaneArtifactV2,
  type RawFindingWireV1,
  REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
  REVIEW_TREE_LANES_V2,
  type ReviewTreeSynthesisCandidateV2,
  type SourceEvidenceV1,
  type TreeRecoverySnapshotV2,
  type TypedLimitationWireV1,
} from "../storage/repository-types.js";
import { composeGjcNativeLanePromptV2, GJC_NATIVE_LANE_PROMPT_BINDING_V2 } from "./gjc-lane-prompt.js";
import {
  GJC_REVIEW_MASTER_SYNTHESIS_PROMPT_V2,
  GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2,
  GJC_REVIEW_MASTER_TASK_PROMPT_V2,
} from "./gjc-review-master-prompt.js";

export interface GjcReviewTreeWorkerOptions {
  readonly treeId: string;
  readonly snapshotDigest: string;
  readonly authorityDigest: string;
  readonly brokerFd?: number;
  readonly connectionId?: string;
  readonly connectionEpoch?: number;
  readonly worktreePath?: string;
  readonly factsPath?: string;
  readonly sdkStatePath?: string;
  readonly masterSessionFile?: string;
  readonly agentId?: string;
  readonly agentRegistry?: AgentRegistry;
  readonly preset?: string;
  readonly task?: string;
  readonly limits?: Partial<TreeProtocolLimitsV2>;
  readonly installSeccomp?: boolean;
}

export interface GjcReviewTreeWorkerResult {
  readonly treeId: string;
  readonly masterSessionId: string;
  readonly masterSessionFile: string;
  readonly masterTaskId?: string;
  readonly statePath: string;
}

const DEFAULT_TASK =
  "Coordinate the exact-head review tree. Launch one native child for each of A1, A2, A3, A4, and A5, await each independently, retry only host-permitted failed or inconclusive attempts, checkpoint every terminal artifact, and submit synthesis only after all five accepted COMPLETE artifacts are present.";
const fdRetryWait = new Int32Array(new SharedArrayBuffer(4));
export const GJC_REVIEW_TREE_LANE_AGENT_NAME_V2 = "review-lane";
export const GJC_REVIEW_TREE_SDK_PIN_V2 = "@gajae-code/coding-agent@0.14.0";
/** Dedicated writable SDK-state scope used for service-owned agent discovery. */
export const GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2 = "service-agent";

const SHA256_JSON_SCHEMA_V1 = { type: "string", pattern: "^[0-9a-f]{64}$" } as const;
const RECEIPT_JSON_PROPERTIES_V1 = {
  receiptSequence: { type: "integer", minimum: 1 },
  receiptDigest: SHA256_JSON_SCHEMA_V1,
} as const;
const EXACT_TEXT_EVIDENCE_JSON_SCHEMA_V1 = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "exact_text" },
    snapshotDigest: SHA256_JSON_SCHEMA_V1,
    path: { type: "string", minLength: 1, maxLength: 4_096 },
    startByte: { type: "integer", minimum: 0 },
    endByte: { type: "integer", minimum: 1 },
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
    ...RECEIPT_JSON_PROPERTIES_V1,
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
const DIFF_HUNK_EVIDENCE_JSON_SCHEMA_V1 = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "diff_hunk" },
    snapshotDigest: SHA256_JSON_SCHEMA_V1,
    oldPath: { type: ["string", "null"], maxLength: 4_096 },
    newPath: { type: ["string", "null"], maxLength: 4_096 },
    side: { enum: ["preimage", "postimage"] },
    diffStartByte: { type: "integer", minimum: 0 },
    diffEndByte: { type: "integer", minimum: 1 },
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
    ...RECEIPT_JSON_PROPERTIES_V1,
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
const DELETED_PREIMAGE_EVIDENCE_JSON_SCHEMA_V1 = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "deleted_preimage" },
    snapshotDigest: SHA256_JSON_SCHEMA_V1,
    oldPath: { type: "string", minLength: 1, maxLength: 4_096 },
    deletionManifestEntryDigest: SHA256_JSON_SCHEMA_V1,
    diffStartByte: { type: "integer", minimum: 0 },
    diffEndByte: { type: "integer", minimum: 1 },
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
    ...RECEIPT_JSON_PROPERTIES_V1,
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
const BINARY_UNSUPPORTED_EVIDENCE_JSON_SCHEMA_V1 = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "binary_unsupported" },
    snapshotDigest: SHA256_JSON_SCHEMA_V1,
    path: { type: "string", minLength: 1, maxLength: 4_096 },
    manifestEntryDigest: SHA256_JSON_SCHEMA_V1,
    preventedClaim: { type: "string", minLength: 1, maxLength: 2_000 },
  },
  required: ["type", "snapshotDigest", "path", "manifestEntryDigest", "preventedClaim"],
} as const;
const HOST_POLICY_EVIDENCE_JSON_SCHEMA_V1 = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "host_policy" },
    policyBundleDigest: SHA256_JSON_SCHEMA_V1,
    ruleId: { type: "string", minLength: 1, maxLength: 256 },
    ruleVersion: { type: "integer", minimum: 1 },
    ruleDigest: SHA256_JSON_SCHEMA_V1,
  },
  required: ["type", "policyBundleDigest", "ruleId", "ruleVersion", "ruleDigest"],
} as const;
const REPOSITORY_EVIDENCE_JSON_SCHEMAS_V1 = [
  EXACT_TEXT_EVIDENCE_JSON_SCHEMA_V1,
  DIFF_HUNK_EVIDENCE_JSON_SCHEMA_V1,
  DELETED_PREIMAGE_EVIDENCE_JSON_SCHEMA_V1,
] as const;
const INTENT_EVIDENCE_JSON_SCHEMA_V1 = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: { const: "intent" },
    snapshotDigest: SHA256_JSON_SCHEMA_V1,
    field: { enum: ["title", "body"] },
    projectionDigest: SHA256_JSON_SCHEMA_V1,
    startByte: { type: "integer", minimum: 0 },
    endByte: { type: "integer", minimum: 1 },
    ...RECEIPT_JSON_PROPERTIES_V1,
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
const SOURCE_EVIDENCE_JSON_SCHEMA_V1 = {
  oneOf: [
    ...REPOSITORY_EVIDENCE_JSON_SCHEMAS_V1,
    BINARY_UNSUPPORTED_EVIDENCE_JSON_SCHEMA_V1,
    HOST_POLICY_EVIDENCE_JSON_SCHEMA_V1,
    {
      type: "object",
      additionalProperties: false,
      properties: {
        type: { const: "repository_plus_policy" },
        repository: { oneOf: REPOSITORY_EVIDENCE_JSON_SCHEMAS_V1 },
        policy: HOST_POLICY_EVIDENCE_JSON_SCHEMA_V1,
      },
      required: ["type", "repository", "policy"],
    },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        type: { const: "intent_plus_implementation" },
        intent: INTENT_EVIDENCE_JSON_SCHEMA_V1,
        implementation: { oneOf: [...REPOSITORY_EVIDENCE_JSON_SCHEMAS_V1, HOST_POLICY_EVIDENCE_JSON_SCHEMA_V1] },
      },
      required: ["type", "intent", "implementation"],
    },
  ],
} as const;

/** Closed schemas are passed to the SDK rather than relying on prompt-only output rules. */
export const GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2 = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    status: { type: "string", enum: ["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"] },
    failureClass: { type: "string" },
    summary: { type: "string", minLength: 1, maxLength: 4_000 },
    coverageSummary: { type: "string", minLength: 1, maxLength: 180 },
    conclusion: {
      type: "object",
      additionalProperties: false,
      properties: {
        verdict: { type: "string", enum: ["DEFECTS_FOUND", "NO_DEFECT", "INCONCLUSIVE"] },
        rationale: { type: "string", minLength: 20, maxLength: 4_000 },
        evidence: SOURCE_EVIDENCE_JSON_SCHEMA_V1,
      },
      required: ["verdict", "rationale", "evidence"],
    },
    findings: {
      type: "array",
      maxItems: 25,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          schemaVersion: { const: 1 },
          targetId: { type: "string", minLength: 1, maxLength: 2_000 },
          action: { type: "string", minLength: 1, maxLength: 4_000 },
          severity: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
          title: { type: "string", minLength: 1, maxLength: 1_000 },
          explanation: { type: "string", minLength: 1, maxLength: 8_000 },
          evidence: SOURCE_EVIDENCE_JSON_SCHEMA_V1,
          sourceRole: { type: "string", enum: [...REVIEW_TREE_LANES_V2] },
        },
        required: ["schemaVersion", "targetId", "action", "severity", "title", "explanation", "evidence", "sourceRole"],
      },
    },
    limitations: {
      type: "array",
      maxItems: 25,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          schemaVersion: { const: 1 },
          category: {
            type: "string",
            enum: [
              "environment_unavailable",
              "evidence_unavailable",
              "verification_not_run",
              "ci_unavailable",
              "platform_unknown",
              "binary_unsupported",
            ],
          },
          fact: { type: "string", minLength: 1, maxLength: 4_000 },
          preventedClaim: { type: "string", minLength: 1, maxLength: 4_000 },
          evidence: { oneOf: [BINARY_UNSUPPORTED_EVIDENCE_JSON_SCHEMA_V1, HOST_POLICY_EVIDENCE_JSON_SCHEMA_V1] },
          relatedRawFindingIndex: { type: "integer", minimum: 0 },
          sourceRole: { type: "string", enum: [...REVIEW_TREE_LANES_V2] },
        },
        required: ["schemaVersion", "category", "fact", "preventedClaim", "sourceRole"],
      },
    },
  },
  required: ["schemaVersion", "status", "summary", "coverageSummary", "conclusion", "findings", "limitations"],
});

export const GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2 = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["COMPLETE", "INCONCLUSIVE", "FAILED"] },
    summary: { type: "string", minLength: 1 },
    acceptedArtifacts: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          lane: { type: "string", enum: [...REVIEW_TREE_LANES_V2] },
          artifactDigest: { type: "string", minLength: 64, maxLength: 64 },
        },
        required: ["lane", "artifactDigest"],
      },
    },
    synthesisAttemptId: { type: "string" },
    acceptedSynthesisDigest: { type: "string" },
  },
  required: ["status", "summary"],
});

const GJC_REVIEW_TREE_NO_ARGUMENTS_SCHEMA_V3 = z.object({}).strict();
const GJC_REVIEW_TREE_LANE_FACT_READ_SCHEMA_V3 = z
  .object({
    path: z.string().min(1),
    offset: z.number().int().min(0),
    length: z.number().int().min(1).max(200_000),
  })
  .strict();
const GJC_REVIEW_TREE_ADJUDICATION_SUBMISSION_SCHEMA_V3 = z
  .object({
    adjudicationAttemptId: z.string().min(1),
    engineBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
    rawEvidenceDigest: z.string().regex(/^[0-9a-f]{64}$/),
    receiptLedgerDigest: z.string().regex(/^[0-9a-f]{64}$/),
    validatedFindingsDigest: z.string().regex(/^[0-9a-f]{64}$/),
    adjudications: z
      .array(
        z.discriminatedUnion("disposition", [
          z
            .object({
              schemaVersion: z.literal(1),
              findingId: z.string().regex(/^[0-9a-f]{64}$/),
              disposition: z.literal("preserve"),
              reasonCode: z.enum([
                "source_proven_repository_action",
                "source_proven_policy_violation",
                "source_proven_claim_mismatch",
                "verification_gap_actionable",
              ]),
              rationale: z.string().min(1).max(4000),
            })
            .strict(),
          z
            .object({
              schemaVersion: z.literal(1),
              findingId: z.string().regex(/^[0-9a-f]{64}$/),
              disposition: z.literal("demote"),
              finalSeverity: z.literal("P3"),
              reasonCode: z.literal("impact_informational_by_host_rule"),
              rationale: z.string().min(1).max(4000),
            })
            .strict(),
          z
            .object({
              schemaVersion: z.literal(1),
              findingId: z.string().regex(/^[0-9a-f]{64}$/),
              disposition: z.literal("reject"),
              reasonCode: z.enum([
                "host_forced_non_actionable",
                "host_duplicate_origin",
                "informational_not_material",
                "evidence_does_not_establish_defect",
              ]),
              rationale: z.string().min(1).max(4000),
            })
            .strict(),
          z
            .object({
              schemaVersion: z.literal(1),
              findingId: z.string().regex(/^[0-9a-f]{64}$/),
              disposition: z.literal("owner_confirmation"),
              reasonCode: z.enum([
                "semantic_disagreement",
                "conflicting_attempts",
                "insufficient_semantic_confidence",
              ]),
              rationale: z.string().min(1).max(4000),
            })
            .strict(),
        ]),
      )
      .max(125),
  })
  .strict();

/** Canonical tool/output schema binding included in EngineBindingV1. */
export const GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_V3 = Object.freeze({
  schemaVersion: 3,
  laneOutput: GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2,
  masterOutput: GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2,
  laneTools: {
    evidenceNext: {
      name: "parang_lane_evidence_next",
      inputSchema: z.toJSONSchema(GJC_REVIEW_TREE_NO_ARGUMENTS_SCHEMA_V3),
      traversal: "host_sequenced_v1",
    },
    factRead: {
      name: "parang_lane_fact_read",
      inputSchema: z.toJSONSchema(GJC_REVIEW_TREE_LANE_FACT_READ_SCHEMA_V3),
      identity: "host_captured_lane_attempt_descriptor_v1",
    },
    yield: { result: GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2 },
  },
  masterTools: {
    initialScheduling: "host_deterministic_exact_a1_a5_v1",
    adjudicationAllocation: "host_deterministic_v1",
    adjudicationSubmission: {
      name: "parang_tree_adjudication",
      inputSchema: z.toJSONSchema(GJC_REVIEW_TREE_ADJUDICATION_SUBMISSION_SCHEMA_V3),
      emptyArgumentsAllowed: false,
    },
    synthesis: "host_deterministic_current_adjudication_v1",
  },
  adjudication: {
    dispositions: ["preserve", "demote", "reject", "owner_confirmation"],
    maximumAttempts: REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
    dispositionPolicy: "semantic_evidence_v2",
  },
});
export const GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_DIGEST_V3 = sha256Hex(
  canonicalizeJson(GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_V3 as unknown as JsonValue),
);

export const GJC_REVIEW_TREE_HOST_SYNTHESIS_REQUEST_V2: ReviewTreeSynthesisCandidateV2 = {
  summary: "Host-compose this synthesis from the five canonical COMPLETE artifacts.",
  findings: [],
  limitations: [],
  coverage: { A1: "host", A2: "host", A3: "host", A4: "host", A5: "host" },
  axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
  evidenceDigest: "0".repeat(64),
  acceptedAdjudicationDigest: "0".repeat(64),
  finalEvidenceDigest: "0".repeat(64),
  engineBindingDigest: "0".repeat(64),
};

export function isEmptyHostAdjudicationRequestV1(request: JsonValue): boolean {
  if (request === null || typeof request !== "object" || Array.isArray(request)) return false;
  const record = request as Readonly<Record<string, JsonValue>>;
  if (!Array.isArray(record.validatedFindings) || record.validatedFindings.length !== 0) return false;
  const laneConclusions = record.laneConclusions;
  if (!Array.isArray(laneConclusions) || laneConclusions.length !== REVIEW_TREE_LANES_V2.length) return false;
  return REVIEW_TREE_LANES_V2.every((lane, index) => {
    const value = laneConclusions[index];
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const conclusion = value as Readonly<Record<string, JsonValue>>;
    if (conclusion.lane !== lane) return false;
    const semantic = conclusion.conclusion;
    return (
      semantic !== null &&
      typeof semantic === "object" &&
      !Array.isArray(semantic) &&
      (semantic as Readonly<Record<string, JsonValue>>).verdict === "NO_DEFECT"
    );
  });
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const boundedPath = z.string().min(1).max(4_096);
const receipt = { receiptSequence: z.number().int().min(1), receiptDigest: sha256 };
const exactTextEvidenceSchema = z
  .object({
    type: z.literal("exact_text"),
    snapshotDigest: sha256,
    path: boundedPath,
    startByte: z.number().int().min(0),
    endByte: z.number().int().positive(),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    ...receipt,
  })
  .strict()
  .refine((value) => value.endByte > value.startByte && value.endLine >= value.startLine, "exact text span is invalid");
const diffHunkEvidenceSchema = z
  .object({
    type: z.literal("diff_hunk"),
    snapshotDigest: sha256,
    oldPath: boundedPath.nullable(),
    newPath: boundedPath.nullable(),
    side: z.enum(["preimage", "postimage"]),
    diffStartByte: z.number().int().min(0),
    diffEndByte: z.number().int().positive(),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    ...receipt,
  })
  .strict()
  .refine(
    (value) =>
      (value.oldPath !== null || value.newPath !== null) &&
      value.diffEndByte > value.diffStartByte &&
      value.endLine >= value.startLine,
    "diff hunk span is invalid",
  );
const deletedPreimageEvidenceSchema = z
  .object({
    type: z.literal("deleted_preimage"),
    snapshotDigest: sha256,
    oldPath: boundedPath,
    deletionManifestEntryDigest: sha256,
    diffStartByte: z.number().int().min(0),
    diffEndByte: z.number().int().positive(),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    ...receipt,
  })
  .strict()
  .refine(
    (value) => value.diffEndByte > value.diffStartByte && value.endLine >= value.startLine,
    "deleted preimage span is invalid",
  );
const binaryUnsupportedEvidenceSchema = z
  .object({
    type: z.literal("binary_unsupported"),
    snapshotDigest: sha256,
    path: boundedPath,
    manifestEntryDigest: sha256,
    preventedClaim: z.string().min(1).max(2_000),
  })
  .strict();
const hostPolicyEvidenceSchema = z
  .object({
    type: z.literal("host_policy"),
    policyBundleDigest: sha256,
    ruleId: z.string().min(1).max(256),
    ruleVersion: z.number().int().positive(),
    ruleDigest: sha256,
  })
  .strict();
const repositoryEvidenceSchema = z.union([
  exactTextEvidenceSchema,
  diffHunkEvidenceSchema,
  deletedPreimageEvidenceSchema,
]);
const intentEvidenceSchema = z
  .object({
    type: z.literal("intent"),
    snapshotDigest: sha256,
    field: z.enum(["title", "body"]),
    projectionDigest: sha256,
    startByte: z.number().int().min(0),
    endByte: z.number().int().positive(),
    ...receipt,
  })
  .strict()
  .refine((value) => value.endByte > value.startByte, "intent span is invalid");
const sourceEvidenceSchema: z.ZodType<SourceEvidenceV1> = z.lazy(() =>
  z.union([
    repositoryEvidenceSchema,
    binaryUnsupportedEvidenceSchema,
    hostPolicyEvidenceSchema,
    z
      .object({
        type: z.literal("repository_plus_policy"),
        repository: repositoryEvidenceSchema,
        policy: hostPolicyEvidenceSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("intent_plus_implementation"),
        intent: intentEvidenceSchema,
        implementation: z.union([repositoryEvidenceSchema, hostPolicyEvidenceSchema]),
      })
      .strict(),
  ]),
);

function parseSourceEvidenceV1(value: unknown, snapshotDigest: string): SourceEvidenceV1 {
  const evidence = sourceEvidenceSchema.parse(value);
  const snapshotBound = (candidate: SourceEvidenceV1): boolean => {
    if (candidate.type === "host_policy") return true;
    if (candidate.type === "repository_plus_policy") return candidate.repository.snapshotDigest === snapshotDigest;
    if (candidate.type === "intent_plus_implementation")
      return (
        candidate.intent.snapshotDigest === snapshotDigest &&
        (candidate.implementation.type === "host_policy" || candidate.implementation.snapshotDigest === snapshotDigest)
      );
    return candidate.snapshotDigest === snapshotDigest;
  };
  if (!snapshotBound(evidence)) throw new Error("source evidence binds a foreign snapshot");
  return evidence;
}

function hasRepositoryConclusionEvidenceV1(evidence: SourceEvidenceV1): boolean {
  if (["exact_text", "diff_hunk", "deleted_preimage"].includes(evidence.type)) return true;
  if (evidence.type === "repository_plus_policy") return true;
  return evidence.type === "intent_plus_implementation" && evidence.implementation.type !== "host_policy";
}

const laneSemanticResultSchemaV1 = z
  .object({
    schemaVersion: z.literal(1),
    status: z.enum(["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"]),
    failureClass: z.string().min(1).max(128).optional(),
    summary: z.string().min(1).max(4_000),
    coverageSummary: z.string().min(1).max(180),
    conclusion: z
      .object({
        verdict: z.enum(["DEFECTS_FOUND", "NO_DEFECT", "INCONCLUSIVE"]),
        rationale: z.string().min(20).max(4_000),
        evidence: z.record(z.string(), z.unknown()),
      })
      .strict(),
    findings: z
      .array(
        z
          .object({
            schemaVersion: z.literal(1),
            targetId: z.string().min(1).max(2_000),
            action: z.string().min(1).max(4_000),
            severity: z.enum(["P0", "P1", "P2", "P3"]),
            title: z.string().min(1).max(1_000),
            explanation: z.string().min(1).max(8_000),
            evidence: z.record(z.string(), z.unknown()),
            sourceRole: z.enum(["A1", "A2", "A3", "A4", "A5"]),
          })
          .strict(),
      )
      .max(25),
    limitations: z
      .array(
        z
          .object({
            schemaVersion: z.literal(1),
            category: z.enum([
              "environment_unavailable",
              "evidence_unavailable",
              "verification_not_run",
              "ci_unavailable",
              "platform_unknown",
              "binary_unsupported",
            ]),
            fact: z.string().min(1).max(4_000),
            preventedClaim: z.string().min(1).max(4_000),
            evidence: z.record(z.string(), z.unknown()).optional(),
            relatedRawFindingIndex: z.number().int().min(0).optional(),
            sourceRole: z.enum(["A1", "A2", "A3", "A4", "A5"]),
          })
          .strict(),
      )
      .max(25),
  })
  .strict();

/** SDK-visible output: deliberately excludes all host authority and digests. */
export type LaneSemanticResultV1 = Readonly<{
  schemaVersion: 1;
  status: "COMPLETE" | "INCONCLUSIVE" | "FAILED" | "CANCELLED";
  failureClass?: string;
  summary: string;
  coverageSummary: string;
  conclusion: Readonly<{
    verdict: "DEFECTS_FOUND" | "NO_DEFECT" | "INCONCLUSIVE";
    rationale: string;
    evidence: SourceEvidenceV1;
  }>;
  findings: readonly RawFindingWireV1[];
  limitations: readonly TypedLimitationWireV1[];
}>;

export function parseLaneSemanticResultV1(value: unknown, descriptor: AttemptDescriptorV2): LaneSemanticResultV1 {
  let normalizedValue = value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.failureClass === null) {
      const { failureClass: _failureClass, ...withoutNullFailureClass } = record;
      normalizedValue = withoutNullFailureClass;
    }
  }
  const parsed = laneSemanticResultSchemaV1.parse(normalizedValue);
  const findings: RawFindingWireV1[] = parsed.findings.map((finding) => ({
    schemaVersion: finding.schemaVersion,
    targetId: finding.targetId,
    action: finding.action,
    severity: finding.severity,
    title: finding.title,
    explanation: finding.explanation,
    evidence: parseSourceEvidenceV1(finding.evidence, descriptor.snapshotDigest),
    sourceRole: finding.sourceRole,
  }));
  const limitations: TypedLimitationWireV1[] = parsed.limitations.map((limitation) => {
    const evidence =
      limitation.evidence === undefined
        ? undefined
        : parseSourceEvidenceV1(limitation.evidence, descriptor.snapshotDigest);
    if (evidence !== undefined && evidence.type !== "binary_unsupported" && evidence.type !== "host_policy")
      throw new Error("typed limitation evidence must be binary_unsupported or host_policy");
    return {
      schemaVersion: limitation.schemaVersion,
      category: limitation.category,
      fact: limitation.fact,
      preventedClaim: limitation.preventedClaim,
      ...(evidence === undefined ? {} : { evidence }),
      ...(limitation.relatedRawFindingIndex === undefined
        ? {}
        : { relatedRawFindingIndex: limitation.relatedRawFindingIndex }),
      sourceRole: limitation.sourceRole,
    };
  });
  if (parsed.status === "COMPLETE" && limitations.length > 0)
    throw new Error("COMPLETE lane cannot carry limitations; return INCONCLUSIVE");
  const conclusionEvidence = parseSourceEvidenceV1(parsed.conclusion.evidence, descriptor.snapshotDigest);
  if (parsed.status === "COMPLETE") {
    const expectedVerdict = findings.length === 0 ? "NO_DEFECT" : "DEFECTS_FOUND";
    if (parsed.conclusion.verdict !== expectedVerdict)
      throw new Error("COMPLETE lane conclusion does not match its finding set");
    if (expectedVerdict === "NO_DEFECT" && !hasRepositoryConclusionEvidenceV1(conclusionEvidence))
      throw new Error("NO_DEFECT lane conclusion requires exact repository evidence");
  } else if (parsed.conclusion.verdict !== "INCONCLUSIVE") {
    throw new Error("non-COMPLETE lane conclusion must be INCONCLUSIVE");
  }
  return {
    schemaVersion: parsed.schemaVersion,
    status: parsed.status,
    ...(parsed.failureClass == null ? {} : { failureClass: parsed.failureClass }),
    summary: parsed.summary,
    coverageSummary: parsed.coverageSummary,
    conclusion: {
      verdict: parsed.conclusion.verdict,
      rationale: parsed.conclusion.rationale,
      evidence: conclusionEvidence,
    },
    findings,
    limitations,
  };
}

function hostComposeLaneArtifactV2(
  semantic: LaneSemanticResultV1,
  descriptor: AttemptDescriptorV2,
  childSessionId: string,
  taskId: string,
  coverageProof: LaneArtifactV2["coverageProof"],
): LaneArtifactV2 {
  assertGjcReviewTreeChildIdentitySeparationV2(childSessionId, taskId);
  const outputDigest = sha256Hex(canonicalizeJson(semantic as unknown as JsonValue));
  const coverageProofDigest = sha256Hex(canonicalizeJson(coverageProof as unknown as JsonValue));
  return {
    ...semantic,
    schemaVersion: 2,
    treeId: descriptor.treeAuthorityId,
    lane: descriptor.lane,
    attempt: descriptor.attempt,
    snapshotDigest: descriptor.snapshotDigest,
    outputDigest,
    coverageProof,
    coverageProofDigest,
    ircDigest: sha256Hex(canonicalizeJson([])),
    terminalSdkSessionId: childSessionId,
    terminalTaskId: taskId,
  };
}

export type GjcReviewTreeNativeYieldRecordV2 = Readonly<{
  lane: ReviewTreeLaneV2;
  attemptId: string;
  descriptorDigest: string;
  childSessionId: string;
  taskId: string;
  artifactDigest: string;
  artifact: LaneArtifactV2;
  checkpointed: boolean;
}>;

function recordObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("native child progress is not an object");
  return value as Record<string, unknown>;
}

function nativeChildLane(childId: string): ReviewTreeLaneV2 {
  const match = /(?:^|-)(A[1-5])$/.exec(childId);
  if (!match) throw new Error(`native review child id ${childId} is not lane-bound`);
  return match[1] as ReviewTreeLaneV2;
}

type NativeChildRouteV2 = Readonly<{
  lane: ReviewTreeLaneV2;
  attemptId: string;
  descriptorDigest: string;
  childSessionId: string;
  taskId: string;
}>;

/** Native SDK session and TaskTool allocation identities must never be conflated. */
export function assertGjcReviewTreeChildIdentitySeparationV2(childSessionId: string, taskId: string): void {
  if (childSessionId.length === 0 || taskId.length === 0)
    throw new Error("native child session and task identities are both required");
  if (childSessionId === taskId)
    throw new Error("native child session identity must differ from its TaskTool allocation identity");
}

/** Determine the only lifecycle records an SDK attachment may add to a route. */
export function planGjcReviewTreeChildAttachmentV2(
  input: Readonly<{
    descriptor: Pick<AttemptDescriptorV2, "lane" | "attemptId" | "descriptorDigest">;
    state: string;
    requestedRoute: NativeChildRouteV2;
    registeredRoute?: NativeChildRouteV2;
    alreadyAttached: boolean;
  }>,
): readonly ("allocated" | "bound" | "running")[] {
  const { descriptor, requestedRoute, registeredRoute } = input;
  if (
    requestedRoute.lane !== descriptor.lane ||
    requestedRoute.attemptId !== descriptor.attemptId ||
    requestedRoute.descriptorDigest !== descriptor.descriptorDigest
  )
    throw new Error(`native child route for ${descriptor.lane} does not match its current AttemptDescriptorV2`);
  assertGjcReviewTreeChildIdentitySeparationV2(requestedRoute.childSessionId, requestedRoute.taskId);
  if (
    registeredRoute !== undefined &&
    (registeredRoute.lane !== requestedRoute.lane ||
      registeredRoute.attemptId !== requestedRoute.attemptId ||
      registeredRoute.descriptorDigest !== requestedRoute.descriptorDigest ||
      registeredRoute.childSessionId !== requestedRoute.childSessionId ||
      registeredRoute.taskId !== requestedRoute.taskId)
  )
    throw new Error(`native lane ${descriptor.lane} already has a foreign child route`);
  if (input.alreadyAttached) return [];
  if (input.state === "ALLOCATED") return ["allocated", "bound", "running"];
  if (input.state === "BOUND") return ["running"];
  if (input.state === "RUNNING") return [];
  throw new Error(`native child route for ${descriptor.lane} cannot attach from ${input.state}`);
}

/** Validate one terminal public-SDK progress snapshot without reading text or artifacts. */
export function validateGjcReviewTreeNativeProgressYieldV2(
  progressValue: unknown,
  descriptor: AttemptDescriptorV2,
  expectedChildId?: string,
): LaneSemanticResultV1 {
  const progress = recordObject(progressValue);
  if (progress.status !== "completed") throw new Error("native child terminal progress is not completed");
  if (
    progress.agent !== GJC_REVIEW_TREE_LANE_AGENT_NAME_V2 ||
    !["project", "user"].includes(String(progress.agentSource))
  )
    throw new Error("native child progress is not the service-owned review-lane agent");
  const childId = typeof progress.id === "string" ? progress.id : "";
  if (childId.length === 0 || (expectedChildId !== undefined && childId !== expectedChildId))
    throw new Error("native child progress identity is missing or overridden");
  const lane = nativeChildLane(childId);
  if (lane !== descriptor.lane)
    throw new Error(`native child progress lane ${lane} does not match host lane ${descriptor.lane}`);
  const extracted = recordObject(progress.extractedToolData);
  const yields = extracted.yield;
  if (!Array.isArray(yields) || yields.length !== 1)
    throw new Error("native child must have exactly one extracted yield");
  const yieldValue = recordObject(yields[0]);
  if (
    Object.keys(yieldValue).sort().join(",") !== "data,error,status" ||
    yieldValue.status !== "success" ||
    yieldValue.error !== undefined ||
    !Object.hasOwn(yieldValue, "data")
  )
    throw new Error("native child yield is not exactly one successful structured {data,status,error} result");
  const semanticInput = { ...recordObject(yieldValue.data) };
  if (semanticInput.failureClass === "") delete semanticInput.failureClass;
  const semantic = parseLaneSemanticResultV1(semanticInput, descriptor);
  if (
    semantic.findings.some((finding) => finding.sourceRole !== descriptor.lane) ||
    semantic.limitations.some((limitation) => limitation.sourceRole !== descriptor.lane)
  )
    throw new Error("native child semantic result claims a foreign lane");
  return semantic;
}

export function assertGjcReviewTreeCompleteCustodyV2(
  records: readonly GjcReviewTreeNativeYieldRecordV2[],
  recoveredAcceptedLanes: readonly ReviewTreeLaneV2[] = [],
): void {
  const recovered = new Set(recoveredAcceptedLanes);
  for (const lane of REVIEW_TREE_LANES_V2) {
    const laneRecords = records.filter(
      (candidate) =>
        candidate.lane === lane && candidate.artifact.lane === lane && candidate.artifact.status === "COMPLETE",
    );
    if (laneRecords.length > 1) throw new Error(`native lane ${lane} has duplicate COMPLETE outputs`);
    const record = laneRecords[0];
    if (record !== undefined) {
      assertGjcReviewTreeChildIdentitySeparationV2(record.childSessionId, record.taskId);
      if (!record.checkpointed) throw new Error(`native lane ${lane} reached COMPLETE before artifact acknowledgement`);
      continue;
    }
    if (!recovered.has(lane)) throw new Error(`native lane ${lane} has no checkpointed COMPLETE artifact`);
  }
}

/**
 * Service-owned agent definition. The production launcher installs these exact
 * bytes below the writable SDK state root before the SDK is started; the worker
 * verifies the file and rejects mutable or conflicting definitions.
 */
export const GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2 = `---
name: review-lane
description: Service-owned exact-head read-only review lane
tools: yield,parang_lane_evidence_next,parang_lane_fact_read
model: parang/tree-broker-v2
output: ${JSON.stringify(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2)}
---
You are a service-owned exact-head review lane. Review only immutable exact-head evidence returned by parang_lane_evidence_next and parang_lane_fact_read, then call yield exactly once. Never use irc, bash, edit, write, read, search, find, task, subagent, web, or any other tool. Return exactly one typed result matching the supplied closed output schema.
`;

const GJC_REVIEW_TREE_LANE_ASSIGNMENT_SUFFIX_V2 =
  "Repeatedly call the identity-bound parang_lane_evidence_next tool with an empty argument object until it returns phase complete. The host selects every mandatory evidence operation, identity, and contiguous diff offset. Call the identity-bound parang_lane_fact_read only for an actionable finding, with the relevant exact-head path, offset, and bounded length; never invoke it with an empty argument object. Use at least one resulting read_file receipt when available. If the relevant file is unavailable, report the resulting typed limitation rather than inventing source proof. Do not infer that a tool lacks an argument contract from a rejected malformed call. Do not use any other filesystem or evidence tool. The host rejects completion unless the full diff traversal actually occurred. Set summary to a concise factual summary of what this PR changes, based on the actual exact-head diff—not a review-process statement or verdict boilerplate. Set coverageSummary to one conclusion-first sentence, no more than 180 characters: state only this lane's result and, if needed, its single most important unresolved risk. Do not list files, evidence, tests, or review steps. Every finding must use one exact SourceEvidenceV1 object from the supplied host receipt ledger, including its exact snapshotDigest, span, receiptSequence, and receiptDigest; never emit an empty or invented evidence object. A COMPLETE result must have no typed limitations; return INCONCLUSIVE when a specific limitation prevents a claim. When exact source proof establishes a defect, report it even when the PR is otherwise beneficial. When no exact eligible source proof or blocked claim exists, return a limitation-free COMPLETE result with an empty findings array.";

export const GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2 = Object.freeze({
  schemaVersion: 2,
  agentDefinition: GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2,
  nativeLanePrompt: GJC_NATIVE_LANE_PROMPT_BINDING_V2,
  assignmentDescriptorPrefix: " Exact descriptor authority: ",
  assignmentEvidencePrefix: ". Immutable receipt and intent authority: ",
  assignmentSuffixPrefix: ". ",
  assignmentSuffix: GJC_REVIEW_TREE_LANE_ASSIGNMENT_SUFFIX_V2,
});

export const GJC_REVIEW_TREE_CHILD_PROMPT_DIGEST_V2 = sha256Hex(
  canonicalizeJson(GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2 as unknown as JsonValue),
);
export const GJC_REVIEW_TREE_NATIVE_COMPLETION_TIMEOUT_MS_V2 = 1_800_000;
export async function awaitNativeLaneCustodyV2<T>(
  waitForCompleteCheckpoints: () => Promise<void>,
  awaitTerminalTasks: () => Promise<T>,
): Promise<T> {
  await waitForCompleteCheckpoints();
  return await awaitTerminalTasks();
}

function composeGjcReviewTreeLaneAssignmentV2(
  lane: ReviewTreeLaneV2,
  descriptor: AttemptDescriptorV2,
  evidenceAuthority: string,
): string {
  return [
    composeGjcNativeLanePromptV2(lane),
    GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2.assignmentDescriptorPrefix,
    canonicalizeJson(descriptor as unknown as JsonValue),
    GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2.assignmentEvidencePrefix,
    evidenceAuthority,
    GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2.assignmentSuffixPrefix,
    GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2.assignmentSuffix,
  ].join("");
}

class CredentiallessTreeModelRegistry extends ModelRegistry {
  constructor(
    authStorage: AuthStorage,
    modelsPath: string,
    private readonly brokerModel: Model<Api>,
  ) {
    super(authStorage, modelsPath);
  }
  override getAll(): Model<Api>[] {
    return [this.brokerModel];
  }
  override getAvailable(): Model<Api>[] {
    return [this.brokerModel];
  }
  override getAvailableForProfileActivation(): Model<Api>[] {
    return [this.brokerModel];
  }
  override find(provider: string, modelId: string): Model<Api> | undefined {
    return provider === this.brokerModel.provider && modelId === this.brokerModel.id ? this.brokerModel : undefined;
  }
  override async getApiKey(model: Model<Api>): Promise<string | undefined> {
    return model.provider === this.brokerModel.provider && model.id === this.brokerModel.id
      ? kNoAuth
      : super.getApiKey(model);
  }
  override async getApiKeyForProvider(provider: string): Promise<string | undefined> {
    return provider === this.brokerModel.provider ? kNoAuth : super.getApiKeyForProvider(provider);
  }
  override hasConfiguredAuth(model: Model<Api>): boolean {
    return model.provider === this.brokerModel.provider && model.id === this.brokerModel.id;
  }
  override isCredentiallessProvider(provider: string): boolean {
    return provider === this.brokerModel.provider || super.isCredentiallessProvider(provider);
  }
}

function retryIo<T>(operation: () => T): T {
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EAGAIN") throw error;
      Atomics.wait(fdRetryWait, 0, 0, 1);
    }
  }
}
function readFrame(fd: number, maxBytes: number): Uint8Array {
  const header = Buffer.alloc(4);
  for (let offset = 0; offset < 4; ) {
    const count = retryIo(() => readSync(fd, header, offset, 4 - offset, null));
    if (count <= 0) throw new Error("review tree host closed the broker before a frame header");
    offset += count;
  }
  const size = header.readUInt32BE(0);
  if (size > maxBytes - 4) throw new Error("review tree host sent an oversized frame");
  const frame = Buffer.alloc(size + 4);
  header.copy(frame);
  for (let offset = 4; offset < frame.length; ) {
    const count = retryIo(() => readSync(fd, frame, offset, frame.length - offset, null));
    if (count <= 0) throw new Error("review tree host closed the broker during a frame");
    offset += count;
  }
  return frame;
}
function writeFrame(fd: number, frame: Uint8Array): void {
  for (let offset = 0; offset < frame.byteLength; ) {
    const count = retryIo(() => writeSync(fd, frame, offset, frame.byteLength - offset, null));
    if (count <= 0) throw new Error("review tree host closed the broker while writing");
    offset += count;
  }
}
const readAsync = promisify(read);
async function readFrameAsync(fd: number, maxBytes: number): Promise<Uint8Array> {
  const header = Buffer.alloc(4);
  for (let offset = 0; offset < header.length; ) {
    try {
      const result = await readAsync(fd, header, offset, header.length - offset, null);
      if (result.bytesRead <= 0) throw new Error("review tree host closed the broker");
      offset += result.bytesRead;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
        await Bun.sleep(1);
        continue;
      }
      throw error;
    }
  }
  const size = header.readUInt32BE(0);
  if (size > maxBytes - 4) throw new Error("review tree host sent an oversized frame");
  const frame = Buffer.alloc(size + 4);
  header.copy(frame);
  for (let offset = 4; offset < frame.length; ) {
    try {
      const result = await readAsync(fd, frame, offset, frame.length - offset, null);
      if (result.bytesRead <= 0) throw new Error("review tree host closed during frame");
      offset += result.bytesRead;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
        await Bun.sleep(1);
        continue;
      }
      throw error;
    }
  }
  return frame;
}
function asJson(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("tree worker input must be an object");
  return value as Record<string, unknown>;
}
function workerOptionsFromArgv(argv: readonly string[]): GjcReviewTreeWorkerOptions {
  const [treeId, snapshotDigest, authorityDigest, fdText] = argv;
  if (!treeId || !snapshotDigest || !authorityDigest)
    throw new Error("tree worker requires tree, snapshot and authority identities");
  const brokerFd = fdText === undefined ? 3 : Number(fdText);
  if (!Number.isSafeInteger(brokerFd) || brokerFd !== 3) throw new Error("tree worker requires fd 3");
  return {
    treeId,
    snapshotDigest,
    authorityDigest,
    brokerFd,
    worktreePath: "/workspace",
    factsPath: "/facts",
    sdkStatePath: "/state",
    preset: "tree-broker-v2",
  };
}

async function verifyReviewLaneAgentDefinition(sdkStatePath: string): Promise<void> {
  for (const directory of [
    resolve(sdkStatePath, GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2),
    resolve(sdkStatePath, GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2, "agent"),
    resolve(sdkStatePath, GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2, "agent", "agents"),
  ]) {
    let directoryStats: ReturnType<typeof lstatSync>;
    try {
      directoryStats = lstatSync(directory);
    } catch {
      throw new Error("service-owned review-lane agent root is missing");
    }
    if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) {
      throw new Error("service-owned review-lane agent root is not an immutable directory");
    }
  }
  const path = resolve(sdkStatePath, GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2, "agent", "agents", "review-lane.md");
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch {
    throw new Error("service-owned review-lane definition is missing");
  }
  if (stats.isSymbolicLink() || !stats.isFile() || (stats.mode & 0o222) !== 0) {
    throw new Error("service-owned review-lane definition is not immutable");
  }
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch {
    throw new Error("service-owned review-lane definition cannot be read");
  }
  if (content !== GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2) {
    throw new Error("service-owned review-lane definition conflicts with the fixed catalog");
  }
}

/**
 * The SDK's public task discovery resolves user agents from HOME/config-dir and
 * project agents from cwd.  Keep cwd pinned to the immutable worktree while
 * routing the user discovery scope to the dedicated writable state catalog.
 */
function configureServiceAgentDiscovery(sdkStatePath: string): () => void {
  const priorHome = process.env.HOME;
  const priorConfigDir = process.env.GJC_CONFIG_DIR;
  process.env.HOME = sdkStatePath;
  process.env.GJC_CONFIG_DIR = GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2;
  return () => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    if (priorConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
    else process.env.GJC_CONFIG_DIR = priorConfigDir;
  };
}

function boundedContext(value: unknown): import("../contracts/canonical.js").JsonValue {
  const clone = JSON.parse(JSON.stringify(value, (_key, child) => (child === undefined ? null : child))) as unknown;
  const walk = (node: unknown): import("../contracts/canonical.js").JsonValue => {
    if (node === null || typeof node === "string" || typeof node === "boolean") return node;
    if (typeof node === "number" && Number.isFinite(node)) return node;
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const result: Record<string, import("../contracts/canonical.js").JsonValue> = {};
      for (const [key, child] of Object.entries(node)) {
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
          throw new Error("tree worker context contains host authority");
        result[key] = walk(child);
      }
      return result;
    }
    throw new Error("tree worker context is not JSON");
  };
  return walk(clone);
}

export function projectModelContextForBrokerV1(value: unknown): JsonValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return boundedContext(value);
  const context = value as Record<string, unknown>;
  if (!Array.isArray(context.tools)) return boundedContext(context);
  return boundedContext({
    ...context,
    tools: context.tools.map((tool) => {
      if (tool === null || typeof tool !== "object" || Array.isArray(tool)) return tool;
      const record = tool as Record<string, unknown>;
      return {
        ...record,
        parameters: isZodSchema(record.parameters) ? zodToWireSchema(record.parameters) : record.parameters,
      };
    }),
  });
}

function recoveryPromptContext(snapshot: TreeRecoverySnapshotV2 | undefined): string {
  if (snapshot === undefined) return "{}";
  const redacted = JSON.parse(
    JSON.stringify(snapshot, (key, value) =>
      ["leaseToken", "statePath", "worktreePath", "factsPath", "databasePath"].includes(key) ? undefined : value,
    ),
  ) as unknown;
  return canonicalizeJson(boundedContext(redacted));
}

async function loadCoverageAuthorities(): Promise<Readonly<Record<ReviewTreeLaneV2, LaneArtifactV2["coverageProof"]>>> {
  const value = recordObject(JSON.parse(await readFile("/facts/coverage-authority.json", "utf8")) as unknown);
  const output = {} as Record<ReviewTreeLaneV2, LaneArtifactV2["coverageProof"]>;
  for (const lane of REVIEW_TREE_LANES_V2) {
    const proof = recordObject(value[lane]);
    if (
      proof.complete !== true ||
      !Array.isArray(proof.missingCoverage) ||
      proof.missingCoverage.length !== 0 ||
      typeof proof.receiptsDigest !== "string" ||
      !/^[0-9a-f]{64}$/.test(proof.receiptsDigest)
    )
      throw new Error(`staged coverage authority for ${lane} is invalid`);
    output[lane] = Object.freeze({
      complete: true,
      missingCoverage: Object.freeze([]),
      receiptsDigest: proof.receiptsDigest,
    });
  }
  return Object.freeze(output);
}

/** Registry scope for one tree: the master can address children, but children
 * cannot discover or message siblings or agents from another tree. */
class TreeAgentRegistry extends AgentRegistry {
  readonly #masterId: string;
  readonly #wrappedChildren = new WeakSet<object>();
  #childSessionHook: ((id: string, session: Parameters<AgentRegistry["attachSession"]>[1]) => void) | undefined;

  constructor(masterId: string) {
    super();
    this.#masterId = masterId;
  }

  setChildSessionHook(hook: (id: string, session: Parameters<AgentRegistry["attachSession"]>[1]) => void): void {
    this.#childSessionHook = hook;
  }

  override register(input: RegisterInput): AgentRef {
    if (input.kind === "sub") {
      if (input.id === this.#masterId) {
        const { parentId: _parentId, ...master } = input;
        return super.register(master);
      }
      if (!/(?:^|-)(A[1-5])$/.test(input.id))
        throw new Error(`tree registry rejects non-lane child identity ${input.id}:${input.displayName}`);
      return super.register({ ...input, parentId: this.#masterId });
    }
    const { parentId: _parentId, ...root } = input;
    return super.register(root);
  }

  override attachSession(
    id: string,
    session: Parameters<AgentRegistry["attachSession"]>[1],
    sessionFile?: string | null,
  ): void {
    if (id !== this.#masterId && !this.#wrappedChildren.has(session)) {
      const original = session.respondAsBackground.bind(session);
      session.respondAsBackground = async (args) => {
        if (args.from !== this.#masterId) throw new Error("lane-to-lane IRC is outside the tree registry scope");
        return original(args);
      };
      this.#wrappedChildren.add(session);
    }
    super.attachSession(id, session, sessionFile);
    if (id !== this.#masterId) this.#childSessionHook?.(id, session);
  }

  override listVisibleTo(id: string): AgentRef[] {
    const visible = super.listVisibleTo(id);
    return id === this.#masterId ? visible : visible.filter((ref) => ref.id === this.#masterId);
  }
}

class TreeWorkerBridge {
  private readonly sequencer: ReviewTreeProtocolSequencerV2;
  private readonly pending = new Map<
    string,
    {
      readonly types: readonly string[];
      readonly resolve: (frame: ReviewTreeFrameV2) => void;
      readonly reject: (error: Error) => void;
      readonly matcher?: (frame: ReviewTreeFrameV2) => boolean;
      readonly stream?: AssistantMessageEventStream;
    }
  >();
  private readerStarted = false;
  private closed = false;
  private readonly outbound = new Map<string, number>();
  readonly snapshotDigest: string;
  private readonly descriptors = new Map<ReviewTreeLaneV2, AttemptDescriptorV2>();
  private readonly laneStates = new Map<
    ReviewTreeLaneV2,
    { readonly attemptId: string; state: string; artifactDigest?: string }
  >();
  private readonly retryPermits = new Map<
    string,
    {
      readonly permitId: string;
      readonly lane: ReviewTreeLaneV2;
      readonly priorAttemptId: string;
      readonly priorArtifactDigest: string;
    }
  >();
  private readonly nativeYieldRecords = new Map<string, GjcReviewTreeNativeYieldRecordV2>();
  private readonly nativeYieldFailures = new Map<string, string>();
  private readonly nativeChildRoutes = new Map<string, NativeChildRouteV2>();
  private readonly attachedChildRoutes = new Set<string>();
  private readonly recoveredAcceptedLanes = new Set<ReviewTreeLaneV2>();
  private readonly pendingHeartbeatCounters = new Map<number, number>();
  private launchMissingHandler?: () => Promise<unknown>;
  private recoverySnapshot?: TreeRecoverySnapshotV2;
  private pendingAdjudication: Extract<ReviewTreeFrameV2, { readonly type: "adjudication_request" }> | undefined;
  private synthesisAttemptCount = 0;
  private readonly authorityDigest: string;
  private readonly coverageAuthorities: Readonly<Record<ReviewTreeLaneV2, LaneArtifactV2["coverageProof"]>>;
  constructor(
    private readonly fd: number,
    options: {
      readonly treeId: string;
      readonly authorityDigest: string;
      readonly snapshotDigest: string;
      readonly connectionId: string;
      readonly connectionEpoch: number;
      readonly limits: Partial<TreeProtocolLimitsV2>;
      readonly masterSessionId: string;
      readonly coverageAuthorities: Readonly<Record<ReviewTreeLaneV2, LaneArtifactV2["coverageProof"]>>;
    },
  ) {
    this.authorityDigest = options.authorityDigest;
    this.snapshotDigest = options.snapshotDigest;
    this.coverageAuthorities = options.coverageAuthorities;
    this.sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: options.treeId,
      connectionId: options.connectionId,
      connectionEpoch: options.connectionEpoch,
      limits: options.limits,
      sdkMasterSessionId: options.masterSessionId,
    });
    this.outbound.set("control", 2);
  }
  frameHeader(streamId: "master" | "control" | ReviewTreeLaneV2): {
    readonly version: 2;
    readonly treeAuthorityId: string;
    readonly connectionId: string;
    readonly connectionEpoch: number;
    readonly streamId: typeof streamId;
    readonly sequence: number;
    readonly sdkMasterSessionId: string;
  } {
    const sequence = this.outbound.get(streamId) ?? 0;
    return {
      version: 2,
      treeAuthorityId: this.sequencer.options.treeAuthorityId,
      connectionId: this.sequencer.options.connectionId,
      connectionEpoch: this.sequencer.options.connectionEpoch,
      streamId,
      sequence,
      sdkMasterSessionId: this.sequencer.masterSessionId!,
    };
  }
  sendFrame(frame: Record<string, unknown>): void {
    const streamId = String(frame.streamId);
    const next = this.outbound.get(streamId) ?? 0;
    const complete = { ...frame, sequence: next } as ReviewTreeFrameV2;
    const encoded = this.sequencer.send(complete);
    try {
      writeFrame(this.fd, encoded);
    } finally {
      this.sequencer.release(streamId, encoded.byteLength);
    }
    this.outbound.set(streamId, (complete.sequence ?? next) + 1);
  }
  startReader(): void {
    if (this.readerStarted) return;
    this.readerStarted = true;
    void this.readLoop();
  }
  acceptFrame(frame: Uint8Array): ReviewTreeFrameV2 {
    const accepted = this.sequencer.accept(frame);
    this.sequencer.release(accepted.streamId, frame.byteLength);
    return accepted;
  }
  registerDescriptor(descriptor: AttemptDescriptorV2): void {
    if (
      descriptor.treeAuthorityId !== this.sequencer.options.treeAuthorityId ||
      descriptor.snapshotDigest !== this.snapshotDigest ||
      !REVIEW_TREE_LANES_V2.includes(descriptor.lane)
    )
      throw new Error(`tree descriptor for ${descriptor.lane} is foreign to this exact tree`);
    const prior = this.descriptors.get(descriptor.lane);
    if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(descriptor)) {
      const permit = this.retryPermits.get(descriptor.attemptId);
      const laneState = this.laneStates.get(descriptor.lane);
      if (
        !permit ||
        permit.lane !== descriptor.lane ||
        permit.priorAttemptId !== prior.attemptId ||
        laneState?.state !== "RETRYABLE"
      )
        throw new Error(`tree descriptor for ${descriptor.lane} changed without a valid retry permit`);
      if (descriptor.attempt !== prior.attempt + 1 || permit.priorArtifactDigest !== laneState.artifactDigest)
        throw new Error(`tree retry descriptor for ${descriptor.lane} does not bind its retryable prior state`);
      this.laneStates.set(descriptor.lane, { attemptId: descriptor.attemptId, state: "ALLOCATED" });
    }
    this.descriptors.set(descriptor.lane, descriptor);
    if (!this.laneStates.has(descriptor.lane))
      this.laneStates.set(descriptor.lane, { attemptId: descriptor.attemptId, state: "ALLOCATED" });
  }
  private childRouteKey(route: NativeChildRouteV2): string {
    return JSON.stringify([route.lane, route.attemptId, route.descriptorDigest, route.childSessionId, route.taskId]);
  }
  private routeForLane(lane: ReviewTreeLaneV2): NativeChildRouteV2 | undefined {
    return [...this.nativeChildRoutes.values()].find((candidate) => candidate.lane === lane);
  }
  private routeForTaskId(taskId: string): NativeChildRouteV2 | undefined {
    return [...this.nativeChildRoutes.values()].find((candidate) => candidate.taskId === taskId);
  }
  registerChildRoute(lane: ReviewTreeLaneV2, childSessionId: string, taskId: string): NativeChildRouteV2 {
    const descriptor = this.descriptors.get(lane);
    if (!descriptor) throw new Error(`tree child ${lane} started before its host descriptor was granted`);
    assertGjcReviewTreeChildIdentitySeparationV2(childSessionId, taskId);
    const route: NativeChildRouteV2 = {
      lane,
      attemptId: descriptor.attemptId,
      childSessionId,
      taskId,
      descriptorDigest: descriptor.descriptorDigest,
    };
    const priorForChild = this.nativeChildRoutes.get(childSessionId);
    if (priorForChild !== undefined && this.childRouteKey(priorForChild) !== this.childRouteKey(route))
      throw new Error(`native child ${childSessionId} is already bound to a foreign route`);
    const priorRoute = this.routeForLane(lane);
    if (priorRoute !== undefined) {
      if (this.childRouteKey(priorRoute) === this.childRouteKey(route)) return priorRoute;
      if (priorRoute.attemptId === descriptor.attemptId)
        throw new Error(`native lane ${lane} already has a foreign child route`);
      this.sequencer.replaceStreamRoute(route);
      for (const [priorChildId, candidate] of this.nativeChildRoutes)
        if (candidate.lane === lane) this.nativeChildRoutes.delete(priorChildId);
    } else this.sequencer.registerStreamRoute(route);
    this.nativeChildRoutes.set(childSessionId, route);
    return route;
  }
  attachChildRoute(
    lane: ReviewTreeLaneV2,
    childSessionId: string,
    taskId: string,
  ): readonly ("allocated" | "bound" | "running")[] {
    const descriptor = this.descriptors.get(lane);
    if (!descriptor) throw new Error(`tree child ${lane} started before its host descriptor was granted`);
    const route = this.registerChildRoute(lane, childSessionId, taskId);
    const registeredRoute = this.routeForLane(lane);
    const events = planGjcReviewTreeChildAttachmentV2({
      descriptor,
      state: this.laneStates.get(lane)?.state ?? "UNKNOWN",
      requestedRoute: route,
      ...(registeredRoute === undefined ? {} : { registeredRoute }),
      alreadyAttached: this.attachedChildRoutes.has(this.childRouteKey(route)),
    });
    return events;
  }
  markChildRouteAttached(lane: ReviewTreeLaneV2, childSessionId: string, taskId: string): void {
    const route = this.routeForLane(lane);
    if (!route || route.childSessionId !== childSessionId || route.taskId !== taskId)
      throw new Error(`native lane ${lane} cannot mark a foreign child route attached`);
    this.attachedChildRoutes.add(this.childRouteKey(route));
  }
  descriptorFor(lane: ReviewTreeLaneV2): AttemptDescriptorV2 | undefined {
    return this.descriptors.get(lane);
  }
  missingLanes(): ReviewTreeLaneV2[] {
    return REVIEW_TREE_LANES_V2.filter(
      (lane) =>
        !this.recoveredAcceptedLanes.has(lane) &&
        this.descriptors.has(lane) &&
        this.laneStates.get(lane)?.state === "ALLOCATED",
    );
  }
  setLaunchMissingHandler(handler: () => Promise<unknown>): void {
    this.launchMissingHandler = handler;
  }
  async launchMissing(): Promise<unknown> {
    if (this.launchMissingHandler === undefined) throw new Error("native child launcher is not initialized");
    return await this.launchMissingHandler();
  }
  async allocateInitialAttemptBatch(): Promise<ReviewTreeFrameV2> {
    const requestId = randomUUID();
    const response = await this.request(
      {
        ...this.frameHeader("master"),
        type: "attempt_batch_request",
        lanes: [...REVIEW_TREE_LANES_V2],
        snapshotDigest: this.snapshotDigest,
      },
      requestId,
      "attempt_batch_grant",
    );
    if (response.type !== "attempt_batch_grant")
      throw new Error("host did not grant the exact initial A1-A5 attempt batch");
    if (
      response.descriptors.length !== REVIEW_TREE_LANES_V2.length ||
      REVIEW_TREE_LANES_V2.some(
        (lane) =>
          response.descriptors.filter((descriptor) => descriptor.lane === lane && descriptor.attempt === 1).length !==
          1,
      )
    )
      throw new Error("host initial attempt batch is not the exact fresh A1-A5 allocation");
    for (const descriptor of response.descriptors) this.registerDescriptor(descriptor);
    return response;
  }
  async waitForCompleteCheckpoints(lanes: readonly ReviewTreeLaneV2[]): Promise<void> {
    const deadline = Date.now() + GJC_REVIEW_TREE_NATIVE_COMPLETION_TIMEOUT_MS_V2;
    while (Date.now() < deadline) {
      const failure = this.nativeYieldFailure();
      if (failure !== undefined) throw new Error(`native tree typed output custody failed: ${failure}`);
      const records = [...this.nativeYieldRecords.values()];
      if (
        lanes.every((lane) =>
          records.some(
            (record) => record.lane === lane && record.artifact.status === "COMPLETE" && record.checkpointed,
          ),
        )
      )
        return;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("native child artifacts did not reach checkpointed COMPLETE state");
  }
  async requestHostComposedSynthesis(): Promise<{
    readonly acceptedSynthesisDigest: string;
    readonly publicationIntentId: string;
  }> {
    const recovery = this.recovery;
    if (!recovery?.acceptedAdjudicationDigest || !recovery.finalEvidenceDigest || !recovery.engineBindingDigest)
      throw new Error("host-composed synthesis requires accepted current-engine adjudication authority");
    if (!this.reserveSynthesisAttempt()) throw new Error("host-composed synthesis attempt budget is exhausted");
    const synthesisAttemptId = recovery.synthesis?.id ?? randomUUID();
    const candidate: ReviewTreeSynthesisCandidateV2 = {
      ...GJC_REVIEW_TREE_HOST_SYNTHESIS_REQUEST_V2,
      evidenceDigest: recovery.finalEvidenceDigest,
      acceptedAdjudicationDigest: recovery.acceptedAdjudicationDigest,
      finalEvidenceDigest: recovery.finalEvidenceDigest,
      engineBindingDigest: recovery.engineBindingDigest,
    };
    const candidateDigest = sha256Hex(canonicalizeJson(candidate as unknown as JsonValue));
    const response = await this.request(
      { ...this.frameHeader("master"), type: "synthesis_request", synthesisAttemptId, candidate, candidateDigest },
      synthesisAttemptId,
      ["synthesis_ack", "synthesis_reject"],
      (frame) =>
        (frame.type === "synthesis_ack" || frame.type === "synthesis_reject") &&
        frame.synthesisAttemptId === synthesisAttemptId,
    );
    if (response.type !== "synthesis_ack")
      throw new Error(
        `host-composed synthesis was rejected: ${response.type === "synthesis_reject" ? response.rejectCode : "unexpected_response"}`,
      );
    const publicationIdentityDigest = sha256Hex(
      canonicalizeJson({
        treeId: response.treeAuthorityId,
        publicationIntentId: response.publicationIntentId,
        acceptedSynthesisDigest: response.acceptedSynthesisDigest,
      }),
    );
    const finalization = await this.request(
      {
        ...this.frameHeader("master"),
        type: "finalization_request",
        acceptedSynthesisDigest: response.acceptedSynthesisDigest,
        publicationIdentityDigest,
      },
      randomUUID(),
      "finalization_ack",
      (frame) =>
        frame.type === "finalization_ack" &&
        frame.acceptedSynthesisDigest === response.acceptedSynthesisDigest &&
        frame.publicationIdentityDigest === publicationIdentityDigest,
    );
    if (
      finalization.type !== "finalization_ack" ||
      (finalization.state !== "FINALIZING" && finalization.state !== "COMPLETED")
    )
      throw new Error("host finalization did not bind the accepted synthesis");
    if (this.recoverySnapshot !== undefined)
      this.recoverySnapshot = {
        ...this.recoverySnapshot,
        tree: { ...this.recoverySnapshot.tree, state: finalization.state },
      };
    return {
      acceptedSynthesisDigest: response.acceptedSynthesisDigest,
      publicationIntentId: response.publicationIntentId,
    };
  }

  async allocateHostAdjudication(): Promise<ReviewTreeFrameV2> {
    const recovery = this.recovery;
    if (!recovery?.engineBindingDigest) throw new Error("host recovery has no review-engine authority");
    const response = await this.request(
      {
        ...this.frameHeader("master"),
        type: "adjudication_allocate",
        engineBindingDigest: recovery.engineBindingDigest,
        rawEvidenceDigest: recovery.rawEvidenceDigest ?? "0".repeat(64),
        receiptLedgerDigest: recovery.receiptLedgerDigest ?? "0".repeat(64),
        validatedFindingsDigest: recovery.validatedFindingsDigest ?? "0".repeat(64),
      },
      randomUUID(),
      ["adjudication_request", "adjudication_reject", "owner_confirmation"],
      (frame) =>
        frame.type === "adjudication_request" ||
        frame.type === "adjudication_reject" ||
        frame.type === "owner_confirmation",
    );
    if (response.type !== "adjudication_request") return response;
    this.pendingAdjudication = response;
    // There is no semantic choice to delegate when host validation produced no
    // findings. Persist the current-engine empty adjudication directly so a
    // model cannot strand the tree by omitting an argument to a no-op submit.
    if (isEmptyHostAdjudicationRequestV1(response.request)) {
      return await this.submitHostAdjudication({
        adjudicationAttemptId: response.adjudicationAttemptId,
        engineBindingDigest: response.engineBindingDigest,
        rawEvidenceDigest: response.rawEvidenceDigest,
        receiptLedgerDigest: response.receiptLedgerDigest,
        validatedFindingsDigest: response.validatedFindingsDigest,
        adjudications: [],
      });
    }
    return response;
  }
  async submitHostAdjudication(input: {
    readonly adjudicationAttemptId: string;
    readonly engineBindingDigest: string;
    readonly rawEvidenceDigest: string;
    readonly receiptLedgerDigest: string;
    readonly validatedFindingsDigest: string;
    readonly adjudications: readonly FindingAdjudicationV1[];
  }): Promise<ReviewTreeFrameV2> {
    const candidate = input.adjudications as unknown as JsonValue;
    const candidateDigest = sha256Hex(canonicalizeJson(candidate));
    const response = await this.request(
      {
        ...this.frameHeader("master"),
        type: "adjudication_submit",
        adjudicationAttemptId: input.adjudicationAttemptId,
        engineBindingDigest: input.engineBindingDigest,
        rawEvidenceDigest: input.rawEvidenceDigest,
        receiptLedgerDigest: input.receiptLedgerDigest,
        validatedFindingsDigest: input.validatedFindingsDigest,
        candidate,
        candidateDigest,
      },
      randomUUID(),
      ["adjudication_ack", "adjudication_reject", "owner_confirmation"],
      (frame) =>
        (frame.type === "adjudication_ack" ||
          frame.type === "adjudication_reject" ||
          frame.type === "owner_confirmation") &&
        (frame.type === "owner_confirmation" || frame.adjudicationAttemptId === input.adjudicationAttemptId),
    );
    const recovery = this.recoverySnapshot;
    this.pendingAdjudication = undefined;
    if (response.type === "adjudication_ack" && recovery !== undefined) {
      const adjudication = recovery.adjudication;
      this.recoverySnapshot = {
        ...recovery,
        tree: { ...recovery.tree, state: "SYNTHESIS_READY" },
        acceptedAdjudicationDigest: response.acceptedAdjudicationDigest,
        finalEvidenceDigest: response.finalEvidenceDigest,
        ...(adjudication === undefined
          ? {}
          : {
              adjudication:
                adjudication === null
                  ? null
                  : {
                      ...adjudication,
                      state: "ACCEPTED" as const,
                      candidateDigest: response.candidateDigest,
                      acceptedAdjudicationDigest: response.acceptedAdjudicationDigest,
                    },
            }),
      };
    }
    return response;
  }
  get pendingAdjudicationRequest(): Extract<ReviewTreeFrameV2, { readonly type: "adjudication_request" }> | undefined {
    return this.pendingAdjudication;
  }
  async rejectUnresolvedAdjudication(): Promise<ReviewTreeFrameV2 | undefined> {
    const pending = this.pendingAdjudication;
    if (pending === undefined) return undefined;
    const candidate: JsonValue = [];
    return await this.request(
      {
        ...this.frameHeader("master"),
        type: "adjudication_submit",
        adjudicationAttemptId: pending.adjudicationAttemptId,
        engineBindingDigest: pending.engineBindingDigest,
        rawEvidenceDigest: pending.rawEvidenceDigest,
        receiptLedgerDigest: pending.receiptLedgerDigest,
        validatedFindingsDigest: pending.validatedFindingsDigest,
        candidate,
        candidateDigest: sha256Hex(canonicalizeJson(candidate)),
      },
      randomUUID(),
      ["adjudication_reject", "owner_confirmation"],
      (frame) =>
        (frame.type === "adjudication_reject" && frame.adjudicationAttemptId === pending.adjudicationAttemptId) ||
        frame.type === "owner_confirmation",
    );
  }
  async readLaneEvidence(
    input: Readonly<{
      lane: ReviewTreeLaneV2;
      attemptId: string;
      descriptorDigest: string;
      operation: "manifest" | "read_diff" | "read_file" | "ci_summary" | "pr_metadata" | "intent_projection";
      path?: string;
      offset?: number;
      length?: number;
    }>,
  ): Promise<ReviewTreeFrameV2> {
    const lane = input.lane;
    const descriptor = this.descriptors.get(lane);
    const route = [...this.nativeChildRoutes.entries()].find(
      ([, candidate]) => candidate.lane === lane && candidate.attemptId === descriptor?.attemptId,
    );
    if (
      descriptor === undefined ||
      route === undefined ||
      descriptor.attemptId !== input.attemptId ||
      descriptor.descriptorDigest !== input.descriptorDigest
    )
      throw new Error(`native lane ${lane} has no bound evidence route`);
    const [childSessionId, childRoute] = route;
    assertGjcReviewTreeChildIdentitySeparationV2(childSessionId, childRoute.taskId);
    const requestId = randomUUID();
    return await this.request(
      {
        ...this.frameHeader(lane),
        type: "evidence_read",
        lane,
        attemptId: descriptor.attemptId,
        childSessionId,
        taskId: childRoute.taskId,
        descriptorDigest: descriptor.descriptorDigest,
        requestId,
        operation: input.operation,
        ...(input.path === undefined ? {} : { path: input.path }),
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        ...(input.length === undefined ? {} : { length: input.length }),
      },
      requestId,
      "evidence_result",
      (frame) => frame.type === "evidence_result" && frame.requestId === requestId,
    );
  }
  captureNativeProgress(payloadValue: unknown): void {
    try {
      const payload = recordObject(payloadValue) as unknown as Partial<SubagentProgressPayload>;
      const progress = recordObject(payload.progress);
      if (progress.agent !== GJC_REVIEW_TREE_LANE_AGENT_NAME_V2) return;
      const childId = typeof progress.id === "string" ? progress.id : "";
      if (!childId || !["completed", "failed", "aborted"].includes(String(progress.status))) return;
      const key = childId || "missing-child-id";
      if (this.nativeYieldRecords.has(key) || this.nativeYieldFailures.has(key)) {
        this.nativeYieldFailures.set(key, "native child emitted duplicate terminal progress");
        return;
      }
      const lane = nativeChildLane(childId);
      const descriptor = this.descriptors.get(lane);
      if (!descriptor) throw new Error(`native child ${childId} has no host AttemptDescriptorV2`);
      const route = this.routeForTaskId(childId);
      if (route === undefined) {
        throw new Error(`native child ${childId} has no attached concrete SDK session route`);
      }
      if (
        !route ||
        route.lane !== lane ||
        route.attemptId !== descriptor.attemptId ||
        route.descriptorDigest !== descriptor.descriptorDigest ||
        route.taskId !== childId
      )
        throw new Error(`native child ${childId} is not bound to the current host AttemptDescriptorV2`);
      assertGjcReviewTreeChildIdentitySeparationV2(route.childSessionId, route.taskId);
      if (progress.status !== "completed") {
        const terminalClass = progress.status === "failed" ? "failed" : "aborted";
        const detailDigest = sha256Hex(canonicalizeJson({ status: String(progress.status), childId }));
        void this.request<ReviewTreeFrameV2>(
          {
            ...this.frameHeader("master"),
            type: "terminal_observation",
            lane,
            attemptId: descriptor.attemptId,
            descriptorDigest: descriptor.descriptorDigest,
            childSessionId: route.childSessionId,
            taskId: route.taskId,
            terminalClass,
            detailDigest,
          },
          randomUUID(),
          "terminal_ack",
          (frame) =>
            frame.type === "terminal_ack" &&
            frame.lane === lane &&
            frame.attemptId === descriptor.attemptId &&
            frame.descriptorDigest === descriptor.descriptorDigest &&
            frame.childSessionId === route.childSessionId &&
            frame.taskId === route.taskId &&
            frame.terminalClass === terminalClass &&
            frame.detailDigest === detailDigest,
        ).catch((error) => this.nativeYieldFailures.set(key, error instanceof Error ? error.message : String(error)));
        return;
      }
      const semantic = validateGjcReviewTreeNativeProgressYieldV2(progress, descriptor, childId);
      const coverageProof = this.coverageAuthorities[lane];
      const artifact = hostComposeLaneArtifactV2(
        semantic,
        descriptor,
        route.childSessionId,
        route.taskId,
        coverageProof,
      );
      const artifactDigest = sha256Hex(canonicalizeJson(artifact as unknown as JsonValue));
      if (
        [...this.nativeYieldRecords.values()].some(
          (record) => record.lane === lane && record.attemptId === descriptor.attemptId,
        )
      )
        throw new Error(`native lane ${lane} emitted duplicate output for attempt ${descriptor.attempt}`);
      this.nativeYieldRecords.set(key, {
        lane,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        childSessionId: route.childSessionId,
        taskId: route.taskId,
        artifactDigest,
        artifact,
        checkpointed: false,
      });
      this.noteLifecycle({
        lane,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        event: "terminal",
        status: artifact.status,
        artifactDigest,
      });
      this.sendFrame({
        ...this.frameHeader("master"),
        type: "child_lifecycle",
        lane,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        event: "terminal",
        childSessionId: route.childSessionId,
        taskId: route.taskId,
        status: artifact.status,
        artifactDigest,
      });
      const semanticDigest = sha256Hex(canonicalizeJson(semantic as unknown as JsonValue));
      void this.request<ReviewTreeFrameV2>(
        {
          ...this.frameHeader("master"),
          type: "terminal_observation",
          lane,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          childSessionId: route.childSessionId,
          taskId: route.taskId,
          terminalClass: "valid",
          semanticDigest,
          semantic: boundedContext(semantic),
          detailDigest: semanticDigest,
        },
        randomUUID(),
        "terminal_ack",
        (frame) =>
          frame.type === "terminal_ack" &&
          frame.lane === lane &&
          frame.attemptId === descriptor.attemptId &&
          frame.descriptorDigest === descriptor.descriptorDigest &&
          frame.childSessionId === route.childSessionId &&
          frame.taskId === route.taskId &&
          frame.terminalClass === "valid" &&
          frame.detailDigest === semanticDigest,
      )
        .then(async (response) => {
          if (response.type !== "terminal_ack")
            throw new Error(
              `native child ${childId} terminal observation was not durably acknowledged by host authority`,
            );
          const checkpoint = await this.request<ReviewTreeFrameV2>(
            {
              ...this.frameHeader("master"),
              type: "artifact_checkpoint",
              lane,
              attemptId: descriptor.attemptId,
              descriptorDigest: descriptor.descriptorDigest,
              checkpointKey: descriptor.checkpointKey,
              semanticDigest,
              semantic: boundedContext(semantic),
            },
            randomUUID(),
            ["artifact_ack", "artifact_reject"],
            (frame) =>
              (frame.type === "artifact_ack" || frame.type === "artifact_reject") &&
              frame.lane === lane &&
              frame.attemptId === descriptor.attemptId &&
              frame.checkpointKey === descriptor.checkpointKey,
          );
          if (checkpoint.type === "artifact_reject") {
            this.noteArtifactReject(
              lane,
              descriptor.attemptId,
              descriptor.descriptorDigest,
              artifactDigest,
              artifact.status,
            );
            throw new Error(`native child ${childId} artifact checkpoint was rejected: ${checkpoint.rejectCode}`);
          }
          if (checkpoint.type !== "artifact_ack")
            throw new Error(`native child ${childId} received an unexpected checkpoint response`);
          const recovery = this.recoverySnapshot;
          if (recovery !== undefined) {
            const acceptedArtifact = {
              lane,
              attemptId: descriptor.attemptId,
              artifactDigest,
              checkpointKey: descriptor.checkpointKey,
              childSessionId: route.childSessionId,
              taskId: route.taskId,
            };
            this.recoverySnapshot = {
              ...recovery,
              acceptedArtifacts: [
                ...recovery.acceptedArtifacts.filter((candidate) => candidate.lane !== lane),
                acceptedArtifact,
              ].sort(
                (left, right) => REVIEW_TREE_LANES_V2.indexOf(left.lane) - REVIEW_TREE_LANES_V2.indexOf(right.lane),
              ),
              currentAttempts: recovery.currentAttempts.filter((candidate) => candidate.descriptor.lane !== lane),
              ...(checkpoint.rawEvidenceDigest === undefined ||
              checkpoint.receiptLedgerDigest === undefined ||
              checkpoint.validatedFindingsDigest === undefined
                ? {}
                : {
                    rawEvidenceDigest: checkpoint.rawEvidenceDigest,
                    receiptLedgerDigest: checkpoint.receiptLedgerDigest,
                    validatedFindingsDigest: checkpoint.validatedFindingsDigest,
                  }),
            };
          }
          this.noteArtifact(lane, descriptor.attemptId, descriptor.descriptorDigest, artifactDigest, artifact.status);
          this.nativeYieldRecords.set(key, {
            lane,
            attemptId: descriptor.attemptId,
            descriptorDigest: descriptor.descriptorDigest,
            childSessionId: route.childSessionId,
            taskId: route.taskId,
            artifactDigest,
            artifact,
            checkpointed: true,
          });
        })
        .catch((error) => this.nativeYieldFailures.set(key, error instanceof Error ? error.message : String(error)));
    } catch (error) {
      this.nativeYieldFailures.set("malformed-progress", error instanceof Error ? error.message : String(error));
    }
  }
  nativeYieldFailure(): string | undefined {
    return [...this.nativeYieldFailures.values()][0];
  }
  assertNativeArtifactCheckpoint(
    lane: ReviewTreeLaneV2,
    attemptId: string,
    descriptorDigest: string,
    checkpointKey: string,
    artifact: LaneArtifactV2,
    artifactDigest: string,
  ): void {
    const failure = this.nativeYieldFailure();
    if (failure) throw new Error(`tree artifact checkpoint blocked by native typed output custody failure: ${failure}`);
    const descriptor = this.descriptors.get(lane);
    if (
      !descriptor ||
      descriptor.attemptId !== attemptId ||
      descriptor.descriptorDigest !== descriptorDigest ||
      descriptor.checkpointKey !== checkpointKey
    )
      throw new Error(`tree artifact for ${lane} does not match its host AttemptDescriptorV2 checkpoint`);
    const record = [...this.nativeYieldRecords.values()].find(
      (candidate) => candidate.lane === lane && candidate.attemptId === attemptId,
    );
    if (!record) throw new Error(`tree artifact for ${lane} has no validated public SDK progress yield`);
    if (
      record.artifactDigest !== artifactDigest ||
      canonicalizeJson(record.artifact as unknown as JsonValue) !== canonicalizeJson(artifact as unknown as JsonValue)
    )
      throw new Error(`tree artifact for ${lane} overrides its validated public SDK progress yield`);
  }
  private markNativeArtifactCheckpointed(lane: ReviewTreeLaneV2, attemptId: string, artifactDigest: string): void {
    for (const [childId, record] of this.nativeYieldRecords) {
      if (record.lane === lane && record.attemptId === attemptId && record.artifactDigest === artifactDigest)
        this.nativeYieldRecords.set(childId, { ...record, checkpointed: true });
    }
  }
  assertNativeCompletion(): void {
    const failure = this.nativeYieldFailure();
    if (failure) throw new Error(`native tree typed output custody failed: ${failure}`);
    assertGjcReviewTreeCompleteCustodyV2([...this.nativeYieldRecords.values()], [...this.recoveredAcceptedLanes]);
  }
  acceptRecovery(snapshot: TreeRecoverySnapshotV2): void {
    if (
      snapshot.schemaVersion !== 2 ||
      snapshot.tree.id !== this.sequencer.options.treeAuthorityId ||
      snapshot.tree.authorityDigest !== this.authorityDigest ||
      snapshot.tree.snapshotDigest !== this.snapshotDigest
    )
      throw new Error("tree recovery snapshot is foreign");
    const remainingKeys = Object.keys(snapshot.remainingAttempts).sort().join(",");
    if (
      remainingKeys !== [...REVIEW_TREE_LANES_V2].sort().join(",") ||
      REVIEW_TREE_LANES_V2.some(
        (lane) => !Number.isSafeInteger(snapshot.remainingAttempts[lane]) || snapshot.remainingAttempts[lane] < 0,
      )
    )
      throw new Error("tree recovery attempt budgets are not the closed A1-A5 map");
    if (
      snapshot.synthesis !== null &&
      (!Number.isSafeInteger(snapshot.synthesis.attempt) ||
        snapshot.synthesis.attempt < 1 ||
        snapshot.synthesis.attempt > 2)
    )
      throw new Error("tree recovery synthesis budget is invalid");
    if (
      snapshot.publication !== null &&
      (snapshot.publication.intentId.length === 0 ||
        snapshot.publication.actionKey.length === 0 ||
        snapshot.publication.evidenceEpoch.length === 0 ||
        snapshot.publication.state.length === 0)
    )
      throw new Error("tree recovery publication state is invalid");
    this.descriptors.clear();
    this.laneStates.clear();
    this.retryPermits.clear();
    this.nativeYieldRecords.clear();
    this.nativeYieldFailures.clear();
    this.nativeChildRoutes.clear();
    this.attachedChildRoutes.clear();
    this.recoveredAcceptedLanes.clear();
    this.recoverySnapshot = snapshot;
    this.synthesisAttemptCount = snapshot.synthesis?.attempt ?? 0;
    const acceptedLanes = new Set<ReviewTreeLaneV2>();
    for (const artifact of snapshot.acceptedArtifacts) {
      if (!REVIEW_TREE_LANES_V2.includes(artifact.lane))
        throw new Error("tree recovery contains a foreign accepted artifact lane");
      if (
        acceptedLanes.has(artifact.lane) ||
        !/^[a-f0-9]{64}$/.test(artifact.artifactDigest) ||
        artifact.checkpointKey.length === 0 ||
        artifact.childSessionId.length === 0 ||
        artifact.taskId.length === 0
      )
        throw new Error("tree recovery contains an invalid or duplicate accepted artifact");
      assertGjcReviewTreeChildIdentitySeparationV2(artifact.childSessionId, artifact.taskId);
      acceptedLanes.add(artifact.lane);
      this.recoveredAcceptedLanes.add(artifact.lane);
      this.laneStates.set(artifact.lane, {
        attemptId: artifact.attemptId,
        state: "CHECKPOINTED",
        artifactDigest: artifact.artifactDigest,
      });
    }
    const currentLanes = new Set<ReviewTreeLaneV2>();
    for (const attempt of snapshot.currentAttempts) {
      const lane = attempt.descriptor.lane;
      if (!REVIEW_TREE_LANES_V2.includes(lane))
        throw new Error("tree recovery contains a foreign current attempt lane");
      if (acceptedLanes.has(lane) || currentLanes.has(lane))
        throw new Error("tree recovery contains conflicting lane state");
      currentLanes.add(lane);
      this.descriptors.set(lane, attempt.descriptor);
      this.laneStates.set(lane, {
        attemptId: attempt.descriptor.attemptId,
        state: attempt.state,
        ...(attempt.artifactDigest === undefined ? {} : { artifactDigest: attempt.artifactDigest }),
      });
      if (attempt.state === "BOUND" || attempt.state === "RUNNING") {
        if (attempt.childSessionId === undefined || attempt.taskId === undefined)
          throw new Error(`tree recovery ${attempt.state} attempt for ${lane} has no exact child route`);
        this.registerChildRoute(lane, attempt.childSessionId, attempt.taskId);
      }
    }
  }
  get recovery(): TreeRecoverySnapshotV2 | undefined {
    return this.recoverySnapshot;
  }
  noteLifecycle(input: {
    readonly lane: ReviewTreeLaneV2;
    readonly attemptId: string;
    readonly descriptorDigest: string;
    readonly event: string;
    readonly status?: string;
    readonly artifactDigest?: string;
  }): void {
    const descriptor = this.descriptors.get(input.lane);
    if (
      !descriptor ||
      descriptor.attemptId !== input.attemptId ||
      descriptor.descriptorDigest !== input.descriptorDigest
    )
      throw new Error(`tree lifecycle for ${input.lane} does not match its host descriptor`);
    const prior = this.laneStates.get(input.lane);
    if (input.event === "allocated") {
      if (prior?.attemptId !== input.attemptId || (prior.state !== "ALLOCATED" && prior.state !== "RETRYABLE"))
        throw new Error(`tree lane ${input.lane} was allocated from an invalid state`);
      return;
    }
    if (prior?.attemptId !== input.attemptId)
      throw new Error(`tree lifecycle for ${input.lane} has no current attempt`);
    if (input.event === "bound") {
      if (prior.state !== "ALLOCATED") throw new Error(`tree lane ${input.lane} was bound from an invalid state`);
      this.laneStates.set(input.lane, { attemptId: input.attemptId, state: "BOUND" });
    } else if (input.event === "running") {
      if (prior.state !== "BOUND" && prior.state !== "RUNNING")
        throw new Error(`tree lane ${input.lane} was started from an invalid state`);
      this.laneStates.set(input.lane, { attemptId: input.attemptId, state: "RUNNING" });
    } else if (input.event === "terminal") {
      if (prior.state !== "RUNNING" && !(prior.state === "TERMINAL" && prior.artifactDigest === input.artifactDigest))
        throw new Error(`tree lane ${input.lane} was terminalized from an invalid state`);
      this.laneStates.set(input.lane, {
        attemptId: input.attemptId,
        state: "TERMINAL",
        ...(input.artifactDigest === undefined ? {} : { artifactDigest: input.artifactDigest }),
      });
    }
  }
  noteArtifact(
    lane: ReviewTreeLaneV2,
    attemptId: string,
    descriptorDigest: string,
    artifactDigest: string,
    status: LaneArtifactV2["status"],
  ): void {
    const descriptor = this.descriptors.get(lane);
    if (!descriptor || descriptor.attemptId !== attemptId || descriptor.descriptorDigest !== descriptorDigest)
      throw new Error(`tree artifact for ${lane} does not match its host descriptor`);
    const prior = this.laneStates.get(lane);
    if (
      prior &&
      prior.attemptId === attemptId &&
      prior.artifactDigest === artifactDigest &&
      (prior.state === "CHECKPOINTED" || prior.state === "RETRYABLE")
    )
      return;
    if (
      !prior ||
      prior.attemptId !== attemptId ||
      prior.state !== "TERMINAL" ||
      (prior.artifactDigest !== undefined && prior.artifactDigest !== artifactDigest)
    )
      throw new Error(`tree artifact for ${lane} does not match terminal state`);
    this.laneStates.set(lane, {
      attemptId,
      state: status === "COMPLETE" ? "CHECKPOINTED" : status === "CANCELLED" ? "CANCELLED" : "RETRYABLE",
      artifactDigest,
    });
    this.markNativeArtifactCheckpointed(lane, attemptId, artifactDigest);
  }
  noteArtifactReject(
    lane: ReviewTreeLaneV2,
    attemptId: string,
    descriptorDigest: string,
    artifactDigest: string,
    status: LaneArtifactV2["status"],
  ): void {
    const descriptor = this.descriptors.get(lane);
    if (!descriptor || descriptor.attemptId !== attemptId || descriptor.descriptorDigest !== descriptorDigest)
      throw new Error(`tree artifact rejection for ${lane} does not match its host descriptor`);
    const prior = this.laneStates.get(lane);
    if (
      prior &&
      prior.attemptId === attemptId &&
      prior.artifactDigest === artifactDigest &&
      (((status === "INCONCLUSIVE" || status === "FAILED") && prior.state === "RETRYABLE") ||
        (status === "COMPLETE" && prior.state === "TERMINAL"))
    )
      return;
    if (
      !prior ||
      prior.attemptId !== attemptId ||
      prior.state !== "TERMINAL" ||
      (prior.artifactDigest !== undefined && prior.artifactDigest !== artifactDigest)
    )
      throw new Error(`tree artifact rejection for ${lane} does not match terminal state`);
    this.laneStates.set(lane, {
      attemptId,
      state: status === "INCONCLUSIVE" || status === "FAILED" ? "RETRYABLE" : "TERMINAL",
      artifactDigest,
    });
  }
  registerRetryPermit(input: {
    readonly permitId: string;
    readonly lane: ReviewTreeLaneV2;
    readonly priorAttemptId: string;
    readonly priorArtifactDigest: string;
    readonly descriptor: AttemptDescriptorV2;
  }): void {
    const prior = this.descriptors.get(input.lane);
    const laneState = this.laneStates.get(input.lane);
    if (
      !prior ||
      prior.attemptId !== input.priorAttemptId ||
      !laneState ||
      laneState.attemptId !== input.priorAttemptId ||
      laneState.state !== "RETRYABLE" ||
      laneState.artifactDigest !== input.priorArtifactDigest
    )
      throw new Error(`tree retry permit for ${input.lane} does not bind its retryable prior state`);
    if (
      input.descriptor.lane !== input.lane ||
      input.descriptor.attempt !== prior.attempt + 1 ||
      input.descriptor.snapshotDigest !== this.snapshotDigest
    )
      throw new Error(`tree retry descriptor for ${input.lane} is not the next exact-head attempt`);
    this.retryPermits.set(input.descriptor.attemptId, {
      permitId: input.permitId,
      lane: input.lane,
      priorAttemptId: input.priorAttemptId,
      priorArtifactDigest: input.priorArtifactDigest,
    });
    this.registerDescriptor(input.descriptor);
  }
  assertRetryPermit(attemptId: string): string | undefined {
    return this.retryPermits.get(attemptId)?.permitId;
  }
  reserveSynthesisAttempt(): boolean {
    if (this.synthesisAttemptCount >= 2) return false;
    this.synthesisAttemptCount += 1;
    return true;
  }
  private async readLoop(): Promise<void> {
    try {
      for (;;) {
        const encoded = await readFrameAsync(this.fd, this.sequencer.limits.maxFrameBytes);
        const frame = this.sequencer.accept(encoded);
        this.sequencer.release(frame.streamId, encoded.byteLength);
        const requestId = "requestId" in frame && typeof frame.requestId === "string" ? frame.requestId : undefined;
        if (frame.type === "heartbeat") {
          this.sendFrame({
            ...this.frameHeader("master"),
            type: "heartbeat_ack",
            leaseEpoch: frame.leaseEpoch,
            counter: frame.counter,
          });
          continue;
        }
        if (frame.type === "heartbeat_ack") {
          if (
            frame.leaseEpoch !== this.recoverySnapshot?.tree.leaseEpoch ||
            !this.pendingHeartbeatCounters.delete(frame.counter)
          )
            throw new Error("tree host sent a foreign heartbeat acknowledgement");
          continue;
        }
        if (frame.type === "recovery_snapshot") {
          this.acceptRecovery(frame.snapshot);
          this.sendFrame({
            ...this.frameHeader("master"),
            type: "recovery_ack",
            priorConnectionEpoch: frame.priorConnectionEpoch,
            lastDurableSequences: frame.snapshot.lastDurableSequences,
          });
          continue;
        }
        if (requestId !== undefined) {
          const pending = this.pending.get(requestId);
          if (pending === undefined) throw new Error(`tree host sent a foreign request ${requestId}`);
          if (frame.type === "model_event" && pending.stream !== undefined) {
            pending.stream.push((frame as ReviewTreeModelEventFrameV2).event as never);
            continue;
          }
          if (frame.type === "model_end" && pending.stream !== undefined) {
            const end = frame as ReviewTreeModelEndFrameV2;
            if (end.reason === "error") pending.stream.fail(new Error("host model request failed"));
            else pending.stream.end();
            this.pending.delete(requestId);
            continue;
          }
          if (!pending.types.includes(frame.type))
            throw new Error(`tree host response ${frame.type} does not match request ${requestId}`);
          this.pending.delete(requestId);
          pending.resolve(frame);
        } else {
          const pendingEntry = [...this.pending.entries()].find(
            ([, pending]) =>
              pending.stream === undefined &&
              pending.types.includes(frame.type) &&
              (pending.matcher === undefined || pending.matcher(frame)),
          );
          if (pendingEntry === undefined) throw new Error(`tree host sent an unsolicited ${frame.type} frame`);
          const [pendingId, pending] = pendingEntry;
          this.pending.delete(pendingId);
          pending.resolve(frame);
        }
      }
    } catch (error) {
      this.closed = true;
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const pending of this.pending.values()) {
        pending.reject(failure);
        pending.stream?.fail(failure);
      }
      this.pending.clear();
    }
  }
  request<T extends ReviewTreeFrameV2>(
    frame: Record<string, unknown>,
    requestId: string,
    expectedType: string | readonly string[],
    matcher?: (frame: ReviewTreeFrameV2) => boolean,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("tree broker is closed"));
    const types = typeof expectedType === "string" ? [expectedType] : [...expectedType];
    const result = new Promise<ReviewTreeFrameV2>((resolve, reject) =>
      this.pending.set(requestId, { types, resolve, reject, ...(matcher === undefined ? {} : { matcher }) }),
    );
    this.sendFrame(frame);
    return result.then((response) => {
      if (!types.includes(response.type))
        throw new Error(`tree broker expected ${types.join(" or ")}, received ${response.type}`);
      return response as T;
    });
  }
  openModel(
    request: Record<string, unknown> & { readonly type: "model_request"; readonly requestId: string },
  ): AssistantMessageEventStream {
    const stream = new AssistantMessageEventStream(() => {
      this.sendFrame({
        ...this.frameHeader("master"),
        type: "model_cancel",
        requestId: request.requestId,
        cause: "steering",
      });
    });
    this.pending.set(request.requestId, {
      types: ["model_event"],
      resolve: () => undefined,
      reject: (error) => stream.fail(error),
      stream,
    });
    this.sendFrame(request);
    return stream;
  }
  sendHeartbeat(leaseEpoch: number, counter: number): void {
    const oldest = [...this.pendingHeartbeatCounters.values()].sort((left, right) => left - right)[0];
    if (oldest !== undefined && Date.now() - oldest >= this.sequencer.limits.heartbeatTimeoutMs)
      throw new Error("tree host heartbeat acknowledgement timed out");
    this.pendingHeartbeatCounters.set(counter, Date.now());
    this.sendFrame({ ...this.frameHeader("master"), type: "heartbeat", leaseEpoch, counter });
  }
  notify(frame: Record<string, unknown>): void {
    this.sendFrame(frame);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      /* fd may already be closed by host cancellation */
    }
    const failure = new Error("tree broker closed after master completion");
    for (const pending of this.pending.values()) {
      pending.reject(failure);
      pending.stream?.fail(failure);
    }
    this.pending.clear();
  }
}

function toolResult(value: unknown): { readonly content: readonly [{ readonly type: "text"; readonly text: string }] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function projectLaneEvidenceResultV1(frame: ReviewTreeEvidenceResultFrameV2): JsonValue {
  return {
    operation: frame.operation,
    resultDigest: frame.resultDigest,
    value: frame.value,
    offset: frame.offset,
    bytesRead: frame.bytesRead,
    eof: frame.eof,
    ...(frame.path === undefined ? {} : { path: frame.path }),
  };
}

export function serializeLaneToolExecutorV1<Input, Output>(
  execute: (input: Input) => Promise<Output>,
): (input: Input) => Promise<Output> {
  let tail: Promise<void> = Promise.resolve();
  return (input) => {
    const result = tail.then(() => execute(input));
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

function boundLaneEvidenceTool(
  bridge: TreeWorkerBridge,
  lane: ReviewTreeLaneV2,
  descriptor: AttemptDescriptorV2,
  intentAvailable: boolean,
): ToolDefinition {
  const operations: Array<"manifest" | "pr_metadata" | "ci_summary" | "intent_projection"> = [
    "manifest",
    "pr_metadata",
    "ci_summary",
    ...(lane === "A1" && intentAvailable ? (["intent_projection"] as const) : []),
  ];
  let operationIndex = 0;
  let diffOffset = 0;
  let complete = false;
  return {
    name: "parang_lane_evidence_next",
    label: "Read next exact-head lane evidence chunk",
    description:
      "Read the next host-selected immutable evidence object or diff chunk for this lane. Takes no arguments. Repeat until phase is complete.",
    parameters: GJC_REVIEW_TREE_NO_ARGUMENTS_SCHEMA_V3,
    async execute() {
      if (complete) return toolResult({ phase: "complete" });
      const operation = operations[operationIndex];
      if (operation !== undefined) {
        operationIndex += 1;
        const frame = await bridge.readLaneEvidence({
          lane,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          operation,
        });
        if (frame.type !== "evidence_result") throw new Error("bound lane evidence response is invalid");
        return toolResult({ phase: operation, evidence: projectLaneEvidenceResultV1(frame) });
      }
      const frame = await bridge.readLaneEvidence({
        lane,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        operation: "read_diff",
        offset: diffOffset,
        length: 40_000,
      });
      if (frame.type !== "evidence_result") throw new Error("bound lane evidence response is invalid");
      diffOffset += frame.bytesRead;
      complete = frame.eof;
      return toolResult({ phase: complete ? "complete" : "diff", evidence: projectLaneEvidenceResultV1(frame) });
    },
  } as unknown as ToolDefinition;
}

function boundLaneFactReadTool(
  bridge: TreeWorkerBridge,
  lane: ReviewTreeLaneV2,
  descriptor: AttemptDescriptorV2,
): ToolDefinition {
  const parameters = GJC_REVIEW_TREE_LANE_FACT_READ_SCHEMA_V3;
  const read = serializeLaneToolExecutorV1(async (input: z.infer<typeof parameters>) => {
    const frame = await bridge.readLaneEvidence({
      lane,
      attemptId: descriptor.attemptId,
      descriptorDigest: descriptor.descriptorDigest,
      operation: "read_file",
      path: input.path,
      offset: input.offset,
      length: input.length,
    });
    if (frame.type !== "evidence_result") throw new Error("bound lane fact-read response is invalid");
    return toolResult(projectLaneEvidenceResultV1(frame));
  });
  return {
    name: "parang_lane_fact_read",
    label: "Read exact-head lane file evidence",
    description:
      "Read one bounded exact-head file range for this identity-bound review lane. The lane, attempt, and descriptor are host-captured.",
    parameters,
    async execute(_id: string, params: unknown) {
      const input = parameters.parse(params);
      return read(input);
    },
  } as unknown as ToolDefinition;
}

async function stagedLaneEvidenceAuthority(lane: ReviewTreeLaneV2): Promise<string> {
  const ledgers = JSON.parse(await readFile("/facts/receipt-ledgers.json", "utf8")) as Record<string, JsonValue>;
  let intentAvailable = false;
  if (lane === "A1") {
    try {
      await readFile("/facts/intent-projection.json");
      intentAvailable = true;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
  }
  return canonicalizeJson({ lane, receiptLedger: ledgers[lane] ?? null, intentAvailable } as unknown as JsonValue);
}

function createTreeTools(bridge: TreeWorkerBridge): ToolDefinition[] {
  const lane = z.enum(["A1", "A2", "A3", "A4", "A5"]);
  const digest = z.string().regex(/^[0-9a-f]{64}$/);
  const noArgs = GJC_REVIEW_TREE_NO_ARGUMENTS_SCHEMA_V3;
  const masterOutput = z
    .object({
      status: z.enum(["COMPLETE", "INCONCLUSIVE", "FAILED"]),
      summary: z.string().min(1),
      acceptedArtifacts: z.array(z.object({ lane, artifactDigest: digest }).strict()).optional(),
      synthesisAttemptId: z.string().min(1).optional(),
      acceptedSynthesisDigest: digest.optional(),
    })
    .strict();
  const strictYieldParameters = z
    .object({
      result: z.union([z.object({ data: masterOutput }).strict(), z.object({ error: z.string().min(1) }).strict()]),
    })
    .strict();
  const strictYield: ToolDefinition = {
    name: "yield",
    label: "Submit Result",
    description:
      "Finish with exactly one closed-schema typed master result; malformed output is rejected without an override.",
    parameters: strictYieldParameters,
    async execute(_id: string, params: unknown) {
      const input = strictYieldParameters.parse(params);
      if ("error" in input.result)
        return {
          content: [{ type: "text", text: "Task aborted." }],
          details: { data: undefined, status: "aborted", error: input.result.error },
        };
      const data = masterOutput.parse(input.result.data);
      if (data.status === "COMPLETE") bridge.assertNativeCompletion();
      return { content: [{ type: "text", text: "Result submitted." }], details: { data, status: "success" } };
    },
  } as unknown as ToolDefinition;
  return [
    strictYield,
    {
      name: "parang_tree_attempt_batch",
      label: "Allocate review tree attempts",
      description: "Request the host-minted initial A1-A5 AttemptDescriptorV2 batch.",
      parameters: noArgs,
      async execute(_id: string, _params: unknown) {
        return toolResult(await bridge.allocateInitialAttemptBatch());
      },
    },
    {
      name: "parang_tree_launch_missing",
      label: "Launch missing native review lanes",
      description:
        "Launch all descriptor-backed missing lanes through the fixed review-lane TaskTool contract. Takes no arguments.",
      parameters: noArgs,
      async execute() {
        return toolResult(await bridge.launchMissing());
      },
    },

    {
      name: "parang_tree_retry",
      label: "Request lane retry",
      description:
        "Ask the host for a bounded lane-local retry permit. A typed retry_reject is a normal response and does not close the broker.",
      parameters: z
        .object({
          lane,
          priorAttemptId: z.string().min(1),
          priorArtifactDigest: z.string().length(64),
          failureClass: z.string().min(1).max(128),
        })
        .strict(),
      async execute(_id: string, params: unknown) {
        const input = asJson(params);
        const requestId = randomUUID();
        const response = await bridge.request(
          {
            ...bridge.frameHeader("master"),
            type: "retry_request",
            lane: input.lane as ReviewTreeLaneV2,
            priorAttemptId: String(input.priorAttemptId),
            priorArtifactDigest: String(input.priorArtifactDigest),
            failureClass: String(input.failureClass),
          },
          requestId,
          ["retry_permit", "retry_reject"],
          (frame) =>
            frame.type === "retry_permit" || frame.type === "retry_reject"
              ? frame.lane === input.lane && frame.priorAttemptId === String(input.priorAttemptId)
              : false,
        );
        if (response.type === "retry_permit")
          bridge.registerRetryPermit({
            permitId: response.permitId,
            lane: response.lane,
            priorAttemptId: response.priorAttemptId,
            priorArtifactDigest: response.priorArtifactDigest,
            descriptor: response.descriptor,
          });
        return toolResult(response);
      },
    },
    {
      name: "parang_tree_synthesis",
      label: "Request host synthesis",
      description:
        "Pass {} to request deterministic host composition and seal finalization. The model cannot author synthesis authority.",
      parameters: noArgs,
      async execute() {
        return toolResult(await bridge.requestHostComposedSynthesis());
      },
    },
    {
      name: "parang_tree_adjudication_allocate",
      label: "Allocate bounded finding adjudication",
      description:
        "Return the host-authored validated findings, typed limitations, and disposition eligibility for one bounded adjudication attempt.",
      parameters: noArgs,
      async execute() {
        return toolResult(await bridge.allocateHostAdjudication());
      },
    },
    {
      name: "parang_tree_adjudication",
      label: "Submit bounded finding adjudication",
      description:
        "Submit exactly one eligible disposition per finding from the already allocated host adjudication request.",
      parameters: GJC_REVIEW_TREE_ADJUDICATION_SUBMISSION_SCHEMA_V3,
      async execute(_id: string, params: unknown) {
        const submission = GJC_REVIEW_TREE_ADJUDICATION_SUBMISSION_SCHEMA_V3.parse(params);
        return toolResult(
          await bridge.submitHostAdjudication({
            ...submission,
            adjudications: submission.adjudications as readonly FindingAdjudicationV1[],
          }),
        );
      },
    },
  ] as unknown as ToolDefinition[];
}

const credentiallessBrokerModel: Model<Api> = {
  id: "tree-broker-v2",
  name: "tree-broker-v2",
  provider: "parang",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

/** Hosts the durable master SDK session inside one already-created sandbox. */
export async function runGjcReviewTreeWorker(options: GjcReviewTreeWorkerOptions): Promise<GjcReviewTreeWorkerResult> {
  const fd = options.brokerFd ?? 3;
  if (fd !== 3) throw new Error("tree worker requires fd 3");
  const worktreePath = options.worktreePath ?? "/workspace";
  const statePath = options.sdkStatePath ?? "/state";
  const preset = options.preset ?? "tree-broker-v2";
  if (preset !== "tree-broker-v2") throw new Error("tree worker requires the exact tree-broker-v2 model preset");
  const masterSessionFile = options.masterSessionFile ?? resolve(statePath, "master-session.jsonl");
  if (!isAbsolute(masterSessionFile) || relative(resolve(statePath), resolve(masterSessionFile)).startsWith(".."))
    throw new Error("tree master session file must remain under the isolated SDK state root");
  setProjectDir(worktreePath);
  await mkdir(statePath, { recursive: true, mode: 0o700 });
  const challenge = parseReviewTreeFrameV2(readFrame(fd, 1_048_576));
  if (
    challenge.type !== "challenge" ||
    challenge.treeAuthorityId !== options.treeId ||
    challenge.snapshotDigest !== options.snapshotDigest ||
    challenge.authorityDigest !== options.authorityDigest
  )
    throw new Error("tree worker challenge authority mismatch");
  const connectionId = options.connectionId ?? challenge.connectionId;
  const connectionEpoch = options.connectionEpoch ?? challenge.connectionEpoch;
  if (challenge.connectionId !== connectionId || challenge.connectionEpoch !== connectionEpoch)
    throw new Error("tree worker challenge connection authority mismatch");
  const protocol = new GjcReviewTreeProtocolV2({
    treeAuthorityId: options.treeId,
    connectionId,
    connectionEpoch,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  const challengeResponse = protocol.encode(GjcReviewTreeProtocolV2.challengeResponse(challenge));
  try {
    writeFrame(fd, challengeResponse);
  } finally {
    protocol.sequencer.release("control", challengeResponse.byteLength);
  }
  await verifyReviewLaneAgentDefinition(statePath);
  const sessionManager = await SessionManager.open(
    masterSessionFile,
    SessionManager.explicitDestination(statePath),
    new FileSessionStorage(),
  );
  const masterSessionId = sessionManager.getSessionId();
  const coverageAuthorities = await loadCoverageAuthorities();
  const bridge = new TreeWorkerBridge(fd, {
    treeId: options.treeId,
    authorityDigest: options.authorityDigest,
    snapshotDigest: options.snapshotDigest,
    connectionId,
    connectionEpoch,
    limits: options.limits ?? {},
    masterSessionId,
    coverageAuthorities,
  });
  const agentId = options.agentId ?? "0-Main";
  const registry = options.agentRegistry ?? new TreeAgentRegistry(agentId);
  const authStorage = await AuthStorage.create(join(statePath, "auth.db"));
  const modelRegistry = new CredentiallessTreeModelRegistry(
    authStorage,
    join(statePath, "models.json"),
    credentiallessBrokerModel,
  );
  const restoreServiceAgentDiscovery = configureServiceAgentDiscovery(statePath);
  const discoveredAgents = await discoverAgents(worktreePath);
  const reviewLaneAgent = discoveredAgents.agents.find((agent) => agent.name === GJC_REVIEW_TREE_LANE_AGENT_NAME_V2);
  if (reviewLaneAgent?.source !== "user") {
    authStorage.close();
    restoreServiceAgentDiscovery();
    throw new Error("service-owned review-lane agent is not discoverable from the isolated SDK state catalog");
  }
  const settings = Settings.isolated({
    "async.enabled": true,
    "async.maxJobs": 8,
    "task.maxConcurrency": 5,
    "task.maxRecursionDepth": 1,
    "task.isolation.mode": "none",
    "irc.enabled": true,
    "tools.discoveryMode": "off",
    "goal.enabled": false,
    "skills.enabled": false,
    "startup.networkPrewarm": false,
    "bash.autoBackground.enabled": false,
    "memory.backend": "off",
  });
  let sdk: Awaited<ReturnType<typeof createAgentSession>>;
  try {
    sdk = await createAgentSession({
      cwd: worktreePath,
      agentDir: statePath,
      sessionManager,
      model: credentiallessBrokerModel,
      authStorage,
      modelRegistry,
      settings,
      activeModelProfile: preset,
      modelPattern: preset,
      systemPrompt: [GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2, GJC_REVIEW_MASTER_SYNTHESIS_PROMPT_V2],
      toolNames: [
        "task",
        "subagent",
        "irc",
        ...REVIEW_TREE_LANES_V2.map((lane) => `parang_lane_${lane}_evidence`),
        "parang_tree_attempt_batch",
        "parang_tree_launch_missing",
        "parang_tree_evidence_read",
        "parang_tree_retry",
        "parang_tree_adjudication_allocate",
        "parang_tree_adjudication",
        "parang_tree_synthesis",
      ],
      customTools: createTreeTools(bridge),
      agentRegistry: registry,
      taskDepth: 0,
      currentAgentType: "review-master",
      agentId,
      spawns: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2,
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
      requireYieldTool: false,
    });
  } catch (error) {
    authStorage.close();
    restoreServiceAgentDiscovery();
    throw error;
  }
  const sdkMasterSessionId = sdk.session.sessionId;
  if (sdkMasterSessionId !== masterSessionId) {
    await sdk.session.dispose();
    authStorage.close();
    restoreServiceAgentDiscovery();
    throw new Error("SDK changed the durable master identity during startup");
  }
  const taskTool = sdk.session.getToolByName("task");
  const subagentTool = sdk.session.getToolByName("subagent");
  if (taskTool === undefined || subagentTool === undefined) {
    await sdk.session.dispose();
    authStorage.close();
    restoreServiceAgentDiscovery();
    throw new Error("fixed native child orchestration tools are unavailable");
  }
  await sdk.session.setActiveToolsByName([
    "parang_tree_adjudication_allocate",
    "parang_tree_adjudication",
    "parang_tree_synthesis",
  ]);
  await sdk.session.refreshBaseSystemPrompt();
  try {
    bridge.sendFrame({ ...bridge.frameHeader("control"), type: "session_ready", sdkMasterSessionId });
    const readyAck = bridge.acceptFrame(readFrame(fd, protocol.limits.maxFrameBytes));
    const expectedLimitsDigest = sha256Hex(canonicalizeJson(protocol.limits as unknown as JsonValue));
    if (
      readyAck.type !== "session_ready_ack" ||
      readyAck.sdkMasterSessionId !== masterSessionId ||
      readyAck.authorityDigest !== options.authorityDigest ||
      readyAck.snapshotDigest !== options.snapshotDigest ||
      readyAck.limitsDigest !== expectedLimitsDigest
    )
      throw new Error("tree worker session bind was not acknowledged by the exact host authority");
    const recoveryFrame = bridge.acceptFrame(readFrame(fd, protocol.limits.maxFrameBytes));
    if (recoveryFrame.type !== "recovery_snapshot")
      throw new Error("tree worker did not receive its recovery snapshot");
    bridge.acceptRecovery(recoveryFrame.snapshot);
    bridge.sendFrame({
      ...bridge.frameHeader("master"),
      type: "recovery_ack",
      priorConnectionEpoch: recoveryFrame.priorConnectionEpoch,
      lastDurableSequences: recoveryFrame.snapshot.lastDurableSequences,
    });
  } catch (error) {
    try {
      await sdk.session.dispose();
    } finally {
      authStorage.close();
      restoreServiceAgentDiscovery();
    }
    throw error;
  }
  bridge.startReader();
  let heartbeatCounter = 0;
  const heartbeatTimer = setInterval(() => {
    const leaseEpoch = bridge.recovery?.tree.leaseEpoch;
    if (leaseEpoch === undefined) return;
    try {
      bridge.sendHeartbeat(leaseEpoch, heartbeatCounter++);
    } catch {
      bridge.close();
    }
  }, protocol.limits.heartbeatIntervalMs);
  sdk.session.agent.streamFn = (_model, context, streamOptions) =>
    bridge.openModel({
      ...bridge.frameHeader("master"),
      type: "model_request",
      requestId: randomUUID(),
      role: "master",
      context: projectModelContextForBrokerV1(context),
      maxTokens: Math.min(streamOptions?.maxTokens ?? 8_192, 8_192),
    });
  const childStreamUnsubscribers: Array<() => void> = [];
  const intentProjectionAvailable = existsSync("/facts/intent-projection.json");
  const attachChildStream = (taskId: string, attachedSession?: Parameters<AgentRegistry["attachSession"]>[1]): void => {
    const ref = registry.get(taskId);
    const session = attachedSession ?? ref?.session;
    if (!session) return;
    const childSessionId = session.sessionId;
    assertGjcReviewTreeChildIdentitySeparationV2(childSessionId, taskId);
    const laneMatch = /(?:^|-)(A[1-5])$/.exec(taskId);
    if (!laneMatch) return;
    const lane = laneMatch[1] as ReviewTreeLaneV2;
    const descriptor = bridge.descriptorFor(lane);
    if (!descriptor) return;
    const evidenceTool = boundLaneEvidenceTool(bridge, lane, descriptor, intentProjectionAvailable) as never;
    const factReadTool = boundLaneFactReadTool(bridge, lane, descriptor) as never;
    session.agent.setTools([
      ...session.agent.state.tools.filter(
        (tool) => tool.name !== "parang_lane_evidence_next" && tool.name !== "parang_lane_fact_read",
      ),
      evidenceTool,
      factReadTool,
    ]);
    for (const event of bridge.attachChildRoute(lane, childSessionId, taskId)) {
      bridge.noteLifecycle({
        lane,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        event,
      });
      bridge.sendFrame(
        event === "allocated"
          ? {
              ...bridge.frameHeader("master"),
              type: "child_lifecycle",
              lane,
              attemptId: descriptor.attemptId,
              descriptorDigest: descriptor.descriptorDigest,
              event,
              launchNonce: descriptor.launchNonce,
            }
          : {
              ...bridge.frameHeader("master"),
              type: "child_lifecycle",
              lane,
              attemptId: descriptor.attemptId,
              descriptorDigest: descriptor.descriptorDigest,
              event,
              childSessionId,
              taskId,
            },
      );
    }
    bridge.markChildRouteAttached(lane, childSessionId, taskId);
    session.agent.streamFn = (_model, context, streamOptions) =>
      bridge.openModel({
        ...bridge.frameHeader(lane),
        type: "model_request",
        requestId: randomUUID(),
        role: lane,
        lane,
        attemptId: descriptor.attemptId,
        childSessionId,
        taskId,
        descriptorDigest: descriptor.descriptorDigest,
        context: projectModelContextForBrokerV1(context),
        maxTokens: Math.min(streamOptions?.maxTokens ?? 8_192, 8_192),
      });
  };
  if (registry instanceof TreeAgentRegistry) registry.setChildSessionHook(attachChildStream);
  bridge.setLaunchMissingHandler(async () => {
    const lanes = bridge.missingLanes();
    if (lanes.length === 0) return { launched: [], state: "ADJUDICATION_READY" };
    const evidenceAuthorityByLane = new Map(
      await Promise.all(lanes.map(async (lane) => [lane, await stagedLaneEvidenceAuthority(lane)] as const)),
    );
    const launched = await taskTool.execute("review-tree-launch", {
      agent: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2,
      schema: JSON.stringify(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2),
      tasks: lanes.map((lane) => {
        const descriptor = bridge.descriptorFor(lane)!;
        return {
          id: lane,
          description: `Review lane ${lane}`,
          assignment: composeGjcReviewTreeLaneAssignmentV2(lane, descriptor, evidenceAuthorityByLane.get(lane)!),
        };
      }),
      ...(lanes.length > 4
        ? {
            spawnPlan: {
              whyParallel: "The five exact-head lanes are independent.",
              whyNotLocal: "Each lane requires a native child identity.",
              independence: "Lanes share no mutable state.",
              expectedReceiptShape: "One LaneArtifactV2 per lane.",
              maxInlineTokens: 1_000,
            },
          }
        : {}),
    });
    let terminal: unknown;
    try {
      terminal = await awaitNativeLaneCustodyV2(
        () => bridge.waitForCompleteCheckpoints(lanes),
        () =>
          subagentTool.execute("review-tree-await", {
            action: "await",
            condition: "all_terminal",
            timeout_ms: GJC_REVIEW_TREE_NATIVE_COMPLETION_TIMEOUT_MS_V2,
            heartbeat_ms: 1_000,
            verbosity: "receipt",
          }),
      );
    } catch (error) {
      throw new Error(
        `native tree typed output custody failed after task launch receipt ${canonicalizeJson(launched as unknown as JsonValue)}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    return { launched, terminal, state: "ADJUDICATION_READY" };
  });
  childStreamUnsubscribers.push(
    sdk.eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, (event) => {
      if (!event || typeof event !== "object" || typeof (event as { id?: unknown }).id !== "string") return;
      const id = (event as { id: string }).id;
      if ((event as { status?: unknown }).status === "started") {
        attachChildStream(id);
        setTimeout(() => attachChildStream(id), 0);
      }
    }),
  );
  childStreamUnsubscribers.push(
    sdk.eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, (event) => bridge.captureNativeProgress(event)),
  );
  try {
    if (options.installSeccomp !== false) installGjcReviewSeccompFilter();
    const recovery = bridge.recovery;
    if (
      recovery !== undefined &&
      recovery.acceptedArtifacts.length === REVIEW_TREE_LANES_V2.length &&
      REVIEW_TREE_LANES_V2.every((lane, index) => recovery.acceptedArtifacts[index]?.lane === lane) &&
      (recovery.tree.state === "SYNTHESIS_READY" || recovery.tree.state === "SYNTHESIZING") &&
      recovery.acceptedAdjudicationDigest !== undefined &&
      recovery.finalEvidenceDigest !== undefined
    ) {
      await bridge.requestHostComposedSynthesis();
      return { treeId: options.treeId, masterSessionId, masterSessionFile, statePath };
    }
    if (recovery !== undefined && recovery.currentAttempts.length === 0 && recovery.acceptedArtifacts.length === 0) {
      await bridge.allocateInitialAttemptBatch();
      await bridge.launchMissing();
    } else if (
      recovery !== undefined &&
      (recovery.currentAttempts.length > 0 ||
        (recovery.acceptedArtifacts.length > 0 && recovery.acceptedArtifacts.length < REVIEW_TREE_LANES_V2.length))
    ) {
      await bridge.launchMissing();
    }
    let promptFailure: unknown;
    const postLaunch = bridge.recovery;
    const allArtifactsAccepted =
      postLaunch !== undefined &&
      postLaunch.acceptedArtifacts.length === REVIEW_TREE_LANES_V2.length &&
      REVIEW_TREE_LANES_V2.every((lane, index) => postLaunch.acceptedArtifacts[index]?.lane === lane);
    if (allArtifactsAccepted && postLaunch.acceptedAdjudicationDigest === undefined) {
      await bridge.allocateHostAdjudication();
    } else if (!allArtifactsAccepted) {
      const recoveryContext = recoveryPromptContext(postLaunch);
      const task =
        options.task ??
        `${GJC_REVIEW_MASTER_TASK_PROMPT_V2} ${DEFAULT_TASK} Host recovery snapshot (authoritative TreeRecoverySnapshotV2; reconstruct current attempts, immutable COMPLETE artifacts, remaining budgets, synthesis, and publication state before taking action): ${recoveryContext}`;
      try {
        await sdk.session.prompt(task);
      } catch (error) {
        promptFailure = error;
      }
    }
    if (bridge.pendingAdjudicationRequest !== undefined && bridge.recovery?.acceptedAdjudicationDigest === undefined) {
      await sdk.session.setActiveToolsByName(["parang_tree_adjudication"]);
      await sdk.session.refreshBaseSystemPrompt();
      try {
        await sdk.session.prompt(
          `Complete the bounded semantic adjudication now. Call parang_tree_adjudication exactly once with every immutable digest and exactly one allowed disposition for each validated finding in this host request. Do not call any other tool and do not end before submitting: ${canonicalizeJson(bridge.pendingAdjudicationRequest as unknown as JsonValue)}`,
        );
      } catch (error) {
        promptFailure ??= error;
      }
      if (bridge.recovery?.acceptedAdjudicationDigest === undefined) await bridge.rejectUnresolvedAdjudication();
    }
    if (promptFailure !== undefined && bridge.recovery?.acceptedAdjudicationDigest === undefined) throw promptFailure;
    // A model yield is not terminal authority. Do not exit while a live/unchecked lane can strand the tree.
    bridge.assertNativeCompletion();
    const completed = bridge.recovery;
    if (
      completed !== undefined &&
      completed.acceptedArtifacts.length === REVIEW_TREE_LANES_V2.length &&
      completed.tree.state === "SYNTHESIS_READY" &&
      completed.acceptedAdjudicationDigest !== undefined &&
      completed.finalEvidenceDigest !== undefined
    )
      await bridge.requestHostComposedSynthesis();
    return { treeId: options.treeId, masterSessionId, masterSessionFile, statePath };
  } finally {
    clearInterval(heartbeatTimer);
    for (const unsubscribe of childStreamUnsubscribers) unsubscribe();
    bridge.close();
    try {
      await sdk.session.dispose();
    } finally {
      authStorage.close();
    }
  }
}

export const GJC_REVIEW_TREE_WORKER_IMPLEMENTATION_DIGEST_V3 = sha256Hex(
  readFileSync(fileURLToPath(import.meta.url), "utf8"),
);
export const GJC_REVIEW_TREE_WORKER_AUTHORITY_DIGEST_V3 = sha256Hex(
  canonicalizeJson({
    toolSchemaDigest: GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_DIGEST_V3,
    implementationDigest: GJC_REVIEW_TREE_WORKER_IMPLEMENTATION_DIGEST_V3,
  }),
);

if (import.meta.main) {
  try {
    await runGjcReviewTreeWorker(workerOptionsFromArgv(process.argv.slice(2)));
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
