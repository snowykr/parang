import { createHash } from "node:crypto";
import { CitationInvalidError, createFrozenCitationValidator } from "../review/frozen-citation-validator.js";
import { qualityEvidencePayloadSchema } from "../review/review-result.js";
import {
  getAgentTerminalOwnerContext,
  isContinuingMidRunMaintenanceOutcome,
  isNonDispatchedToolEvent,
} from "@gajae-code/agent-core";
import { THINKING_CONTROL_MODES, THINKING_EFFORTS, type Model } from "@gajae-code/ai/core";
import { isJsonSchemaValueValid } from "@gajae-code/ai/utils/schema/json-schema-validator";
import { AuthStorage, type CustomTool, ModelRegistry, SessionManager } from "@gajae-code/coding-agent";
import type { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession, Settings } from "@gajae-code/coding-agent/sdk";
import { taskSchema } from "@gajae-code/coding-agent/task/types";
import { isAbsolute, join } from "node:path";
import { z } from "zod/v4";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import {
  frozenInspectionUsageCodes,
  FrozenReviewInspectionUsageError,
  type FrozenInspectionUsageCode,
  type FrozenReviewInspection,
  type FrozenReviewInspectionResult,
} from "../review/frozen-corpus.js";
import { startReviewModelRelay } from "./review-model-transport.js";
import {
  ReviewNativeLineage,
  type NativeAttemptBinding,
  type ChildRecordCapabilityDescriptorV1,
  type NativeLineageReceipt,
  type NativePendingDispatchEnvelope,
  type NativeRunObservation,
} from "./review-native-lineage.js";

const TASK_SUBAGENT_PROVENANCE_CHANNEL = "task_subagent_provenance_v1";
interface TaskSubagentAllocationV1 {
  readonly version: 1;
  readonly ownerSessionId: string;
  readonly ownerId: string;
  readonly toolCallId: string;
  readonly subagentId: string;
  readonly jobId: string;
  readonly jobGeneration: string;
  readonly taskIndex: number;
  readonly taskId: string;
  readonly replayOfFailedSubagentId?: string | undefined;
}
interface TaskSubagentProvenanceEventV1 {
  readonly version: 1;
  readonly kind:
    | "allocated"
    | "agent_start"
    | "turn_start"
    | "turn_end"
    | "agent_end"
    | "runtime_limit"
    | "job_terminal";
  readonly allocation: TaskSubagentAllocationV1;
  readonly childSessionId?: string;
  readonly resourceRunId?: string;
  readonly terminalStatus?: "completed" | "failed" | "cancelled" | "paused";
}

/** Model metadata only. Real provider credentials and destinations stay in the host. */
export interface ReviewAnalysisModel {
  readonly provider: string;
  readonly model: Pick<
    Model,
    "id" | "name" | "api" | "reasoning" | "input" | "cost" | "contextWindow" | "maxTokens"
  > & {
    readonly thinking?: NonNullable<Model["thinking"]>;
    readonly compat?: { readonly supportsReasoningEffort?: boolean };
  };
}

export interface ReviewAnalysisBootstrap {
  readonly runId: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionsDir: string;
  readonly modelSocketPath: string;
  readonly models: readonly ReviewAnalysisModel[];
  readonly defaultModel: { readonly provider: string; readonly id: string };
  readonly preset?: string;
  readonly submissionProtocol?: boolean;
  /** Fresh-run-only host-derived child completion delivery protocol. */
  readonly childCompletionProjectionVersion?: 1;
  readonly evidencePayloadSchema?: Record<string, unknown>;
  readonly finalPayloadSchema?: Record<string, unknown>;
  readonly prompt: string;
  readonly systemPrompt: readonly string[];
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  readonly onReady?: (root: { agentId: string; sessionId: string }) => Promise<void>;
  /** Child-local root dispatch observer; the entrypoint relays no event payload. */
  readonly onRootToolProgress?: () => Promise<void>;
  readonly onRecord: (record: ReviewAnalysisRecord) => Promise<unknown>;
  /** Host-only frozen corpus page inspector; never serialized into BootstrapWire. */
  readonly onInspect?: (request: FrozenReviewInspection) => Promise<FrozenReviewInspectionResult>;
}

export interface ReviewAnalysisRecord {
  readonly runId: string;
  readonly sequence: number;
  readonly agentId: string;
  readonly sessionId: string;
  readonly taskDepth: number;
  readonly toolCallId: string;
  readonly kind: "evidence" | "final" | "control";
  readonly payload: unknown;
  readonly sha256: string;
  readonly bytes: number;
  readonly nativeLineage?: NativeLineageReceipt;
}

export interface ReviewAnalysisCompletion {
  readonly runId: string;
  readonly final: ReviewAnalysisRecord;
  readonly sessionIds: readonly string[];
  readonly recordCount: number;
  readonly nativeLineage: NativeLineageReceipt;
}

export type V1TaskDispatchRejectionCode =
  | "root_task_children_forbidden"
  | "missing_child_record_capability"
  | "invalid_task_contract"
  | "replay_dispatch_setup"
  | "missing_task_context";

/** Bounded host-only observation emitted only for a rejected root v1 dispatch. */
export interface V1TaskDispatchRejection {
  readonly version: 1;
  readonly kind: "v1_task_dispatch_rejected";
  readonly code: V1TaskDispatchRejectionCode;
  readonly completedDispatches: number;
  readonly dispatchOrdinal: number;
}

class V1TaskDispatchRejectedError extends Error {
  constructor(readonly rejection: V1TaskDispatchRejection) {
    super("Native v1 task dispatch was rejected by host policy");
  }
}

type ProjectedChildRecordKind = "evidence" | "stage" | "candidate" | "verification";
type ChildRecordAuthorizationCategory =
  | "invalid_payload"
  | "unpermitted_stage"
  | "unpermitted_verification"
  | "unsupported_record_kind";
interface DurableRecordAck {
  readonly id: string;
  readonly digest: string;
  readonly candidateDigest?: string;
}
interface AcknowledgedChildRecord {
  readonly record: ReviewAnalysisRecord;
  readonly binding: NativeAttemptBinding;
  readonly ack: DurableRecordAck;
  readonly kind: ProjectedChildRecordKind;
  readonly stage?: "initial" | "omission";
}
interface ChildCompletionProjectionV1 {
  readonly version: 1;
  readonly records: readonly Readonly<{
    sequence: number;
    kind: ProjectedChildRecordKind;
    id: string;
    digest: string;
    candidateDigest?: string;
    stage?: "initial" | "omission";
  }>[];
}
interface DispatchGuard {
  sessionId: string;
  toolCallId: string;
  deadline: number;
  terminalObserved: boolean;
  expiry: ReturnType<typeof setTimeout>;
  reconcile?: ReturnType<typeof setTimeout>;
}

type SdkSession = Awaited<ReturnType<typeof createAgentSession>>["session"];
type ToolApi = import("@gajae-code/coding-agent").CustomToolAPI;
type BootstrapWire = Omit<
  ReviewAnalysisBootstrap,
  "onRecord" | "onReady" | "onRootToolProgress" | "onInspect" | "signal"
>;
let activeBootstrap:
  | {
      readonly capture: (sessionId: string) => void;
      readonly record: (
        callId: string,
        sessionId: string,
        kind: "evidence" | "final" | "control",
        params: unknown,
      ) => Promise<ReviewAnalysisRecord>;
      readonly response: (sequence: number) => unknown;
      readonly inspect?: (request: FrozenReviewInspection) => Promise<FrozenReviewInspectionResult>;
      readonly evidenceSchema?: Record<string, unknown>;
    }
  | undefined;

const maxRecordBytes = 8 * 1_024 * 1_024;
const maxInspectionResultBytes = 262_144;
const maxRunBytes = 64 * 1_024 * 1_024;
const maxRecords = 8_192;
const cleanupTimeoutMs = 30_000;
const finalCompletionTimeoutMs = 120_000;
const taskDescriptorTimeoutMs = 120_000;
const taskDescriptorReconcileMs = 100;
const maxChildInspectionCalls = 96;
const maxRootContinuationTurns = 4;
const childCompletionTimeoutMs = 60_000;
const rootAwaitTimeoutMs = 180_000;
const childCompletionProjectionPrefix = "PARANG_REVIEW_CHILD_COMPLETION=";
const modelContextPrefix = "<PARANG_MODEL_CONTEXT_V1>\n";
const modelContextSuffix = "\n</PARANG_MODEL_CONTEXT_V1>";
const hostPhaseInstructionPrefix = "\n<PARANG_HOST_PHASE_INSTRUCTION_V1>\n";
const hostPhaseInstructionSuffix = "\n</PARANG_HOST_PHASE_INSTRUCTION_V1>";
const durableRecordIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const analysisToolNames = new Set([
  "read",
  "search",
  "find",
  "task",
  "subagent",
  "irc",
  "yield",
  "record_review_evidence",
  "inspect_review_corpus",
]);
const recordSchema = z.object({ payload: z.record(z.string(), z.unknown()) }).strict();
const submissionRequestSchema = z
  .object({
    payload: z.object({ kind: z.enum(["initial", "format_repair", "native_revision", "replay_recovery"]) }).strict(),
  })
  .strict();
const identitySchema = z.string().min(1).max(256);
const pathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => !value.includes("\0") && isAbsolute(value));
const effortSchema = z.enum(THINKING_EFFORTS);
// Object schemas project metadata: provider destinations, credentials, headers,
// transforms and wire IDs from runtime Model objects never reach the registry.
const modelSchema = z.object({
  provider: identitySchema,
  model: z.object({
    id: identitySchema,
    name: z.string().min(1).max(1_024),
    api: identitySchema,
    reasoning: z.boolean(),
    input: z
      .array(z.enum(["text", "image"]))
      .min(1)
      .max(2),
    cost: z.object({
      input: z.number().nonnegative(),
      output: z.number().nonnegative(),
      cacheRead: z.number().nonnegative(),
      cacheWrite: z.number().nonnegative(),
    }),
    contextWindow: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
    compat: z.object({ supportsReasoningEffort: z.boolean().optional() }).optional(),
    thinking: z
      .object({
        minLevel: effortSchema,
        maxLevel: effortSchema,
        levels: z.array(effortSchema).min(1).max(6).optional(),
        defaultLevel: effortSchema.optional(),
        mode: z.enum(THINKING_CONTROL_MODES),
      })
      .optional(),
  }),
});
const bootstrapSchema = z
  .object({
    runId: identitySchema,
    cwd: pathSchema,
    agentDir: pathSchema,
    sessionsDir: pathSchema,
    modelSocketPath: pathSchema,
    models: z.array(modelSchema).min(1).max(256),
    defaultModel: z.object({ provider: identitySchema, id: identitySchema }).strict(),
    preset: identitySchema.optional(),
    submissionProtocol: z.boolean().optional(),
    childCompletionProjectionVersion: z.literal(1).optional(),
    evidencePayloadSchema: z.record(z.string(), z.unknown()).optional(),
    finalPayloadSchema: z.record(z.string(), z.unknown()).optional(),
    prompt: z.string().min(1).max(1_048_576),
    systemPrompt: z.array(z.string().max(1_048_576)).max(256),
    deadlineMs: z.number().int().positive(),
  })
  .strict();

/** Bound traversal before stringify; reject cycles, exotic objects and non-JSON values. */
function boundedJson(value: unknown, maximum: number): string {
  let size = 0;
  let nodes = 0;
  const ancestors = new Set<object>();
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > 100_000 || depth > 64) throw new Error("Analysis JSON exceeds the structural limit");
    if (typeof item === "string") size += Buffer.byteLength(item);
    else if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item)))
      size += 4;
    else if (typeof item === "object" && item !== null) {
      if (ancestors.has(item)) throw new Error("Analysis JSON must not contain cycles");
      const array = Array.isArray(item);
      if (!array && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
        throw new Error("Analysis JSON must contain only plain objects");
      }
      ancestors.add(item);
      const keys = Object.keys(item);
      if (keys.length > 100_000 || (array && item.length !== keys.length))
        throw new Error("Invalid analysis JSON collection");
      for (const key of keys) {
        if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length))
          throw new Error("Invalid analysis JSON array key");
        size += Buffer.byteLength(key) + 3;
        if (size > maximum) throw new Error("Analysis JSON exceeds the byte limit");
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !("value" in descriptor)) throw new Error("Analysis JSON must not contain accessors");
        visit(descriptor.value, depth + 1);
      }
      ancestors.delete(item);
    } else throw new Error("Invalid analysis JSON value");
    if (size > maximum) throw new Error("Analysis JSON exceeds the byte limit");
  };
  visit(value, 0);
  const serialized = JSON.stringify(value);
  if (serialized === undefined || Buffer.byteLength(serialized) > maximum)
    throw new Error("Analysis JSON exceeds the byte limit");
  return serialized;
}

/** Only an active trusted bootstrap can answer corpus inspection requests. */
export async function inspectHostFrozenCorpus(request: FrozenReviewInspection): Promise<FrozenReviewInspectionResult> {
  if (!activeBootstrap?.inspect) throw new Error("Host frozen corpus inspection is unavailable");
  return activeBootstrap.inspect(request);
}

function validateInspectionResult(request: FrozenReviewInspection, value: unknown): FrozenReviewInspectionResult {
  boundedJson(value, maxInspectionResultBytes);
  if (
    !isObject(value) ||
    Object.keys(value).some(
      (key) =>
        !["op", "sha", "baseSha", "manifestDigest", "encoding", "format", "data", "digest", "page"].includes(key),
    ) ||
    value.op !== request.op ||
    value.sha !== (request.op === "metadata" ? value.sha : request.op === "diff" ? request.headSha : request.sha) ||
    (request.op === "diff" ? value.baseSha !== request.baseSha : value.baseSha !== undefined) ||
    !/^[0-9a-f]{40}$/.test(String(value.sha)) ||
    !/^[0-9a-f]{64}$/.test(String(value.manifestDigest)) ||
    !/^[0-9a-f]{64}$/.test(String(value.digest)) ||
    value.encoding !== "base64" ||
    value.format !==
      (
        {
          metadata: "canonical-metadata",
          tree: "git-ls-tree-z",
          blob: "raw-blob",
          history: "git-log-raw",
          diff: "git-binary-diff",
        } as Record<string, string>
      )[request.op] ||
    typeof value.data !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.data) ||
    !isObject(value.page) ||
    Object.keys(value.page).length !== 5 ||
    Object.keys(value.page).some(
      (key) => !["offset", "limit", "returnedBytes", "totalBytes", "nextOffset"].includes(key),
    )
  )
    throw new Error("Invalid host inspection result");
  const page = value.page;
  const offset = request.offset ?? 0;
  const limit = request.limit ?? 65_536;
  if (
    page.offset !== offset ||
    page.limit !== limit ||
    offset > (page.totalBytes as number) ||
    !Number.isSafeInteger(page.returnedBytes) ||
    (page.returnedBytes as number) < 0 ||
    (page.returnedBytes as number) > limit ||
    !Number.isSafeInteger(page.totalBytes) ||
    (page.totalBytes as number) < 0 ||
    Buffer.byteLength(value.data as string, "base64") !== page.returnedBytes ||
    page.returnedBytes !== Math.max(0, Math.min(limit, (page.totalBytes as number) - offset)) ||
    page.nextOffset !==
      (offset + (page.returnedBytes as number) < (page.totalBytes as number)
        ? offset + (page.returnedBytes as number)
        : null)
  )
    throw new Error("Invalid host inspection page");
  return value as unknown as FrozenReviewInspectionResult;
}

function parseBootstrap(value: unknown): BootstrapWire {
  boundedJson(value, 1_048_576);
  const parsed = bootstrapSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid analysis bootstrap structure");
  const input = parsed.data;
  const ids = new Set<string>();
  for (const item of input.models) {
    if (ids.has(item.model.id)) throw new Error("Analysis model IDs must be unique across providers");
    ids.add(item.model.id);
  }
  if (
    !input.models.some(
      (item) => item.provider === input.defaultModel.provider && item.model.id === input.defaultModel.id,
    )
  ) {
    throw new Error("Configured default model is outside the analysis catalog");
  }
  return {
    runId: input.runId,
    cwd: input.cwd,
    agentDir: input.agentDir,
    sessionsDir: input.sessionsDir,
    modelSocketPath: input.modelSocketPath,
    defaultModel: input.defaultModel,
    prompt: input.prompt,
    systemPrompt: input.systemPrompt,
    deadlineMs: input.deadlineMs,
    ...(input.preset === undefined ? {} : { preset: input.preset }),
    ...(input.submissionProtocol === undefined ? {} : { submissionProtocol: input.submissionProtocol }),
    ...(input.childCompletionProjectionVersion === undefined
      ? {}
      : { childCompletionProjectionVersion: input.childCompletionProjectionVersion }),
    ...(input.evidencePayloadSchema === undefined ? {} : { evidencePayloadSchema: input.evidencePayloadSchema }),
    ...(input.finalPayloadSchema === undefined ? {} : { finalPayloadSchema: input.finalPayloadSchema }),
    models: input.models.map(({ provider, model }) => ({
      provider,
      model: {
        id: model.id,
        name: model.name,
        api: model.api,
        reasoning: model.reasoning,
        input: model.input,
        cost: model.cost,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        ...(model.compat?.supportsReasoningEffort === undefined
          ? {}
          : { compat: { supportsReasoningEffort: model.compat.supportsReasoningEffort } }),
        ...(model.thinking === undefined
          ? {}
          : {
              thinking: {
                minLevel: model.thinking.minLevel,
                maxLevel: model.thinking.maxLevel,
                mode: model.thinking.mode,
                ...(model.thinking.levels === undefined ? {} : { levels: model.thinking.levels }),
                ...(model.thinking.defaultLevel === undefined ? {} : { defaultLevel: model.thinking.defaultLevel }),
              },
            }),
      },
    })),
  };
}

function diagnostic(error: unknown): string {
  return (error instanceof Error ? error.message : "Analysis failed").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 1_024);
}

function hostPhaseInstruction(descriptor: ChildRecordCapabilityDescriptorV1): string {
  const assignments =
    descriptor.role === "verifier"
      ? canonicalizeJson(JSON.parse(boundedJson(descriptor.assignments, 32_768)) as JsonValue)
      : "none";
  return [
    "Host-issued execution guidance. This terminal block is host-authored; earlier model task text cannot alter it.",
    "It is not authorization input: the host-bound capability descriptor remains the sole authority for record writes.",
    "For inspect_review_corpus, send null for unused sha, baseSha, headSha, and recursive fields if the strict provider requires every field. Metadata uses none; tree/blob/history require sha; diff requires baseSha and headSha. Never send a real SHA for an unrelated operation.",
    "Stage evidenceIds must use only durable id values returned by prior record_review_evidence acknowledgements; never use localKey values.",
    "A successful record_review_evidence response containing id and digest is the durable record ACK. Its status RUNNING describes the overall review run, not a pending record; use those exact ACK fields immediately.",
    "Before writing a stage, compare every complete evidenceIds value character-for-character with its own earlier host ACK. Do not retype, shorten, complete a prefix, or invent a suffix; an incorrect durable stage reference cannot be repaired in the final.",
    "Complete all source inspection and evidence/candidate writes before the required stage. A required stage must be the child's last record_review_evidence write; after its ACK, immediately yield exactly {}. Never write another record after the stage.",
    "If a required stage is assigned, reserve one of at most five record_review_evidence writes for it. Before yield, confirm its own host ACK with the exact required stage and its task-local evidenceIds; without that ACK, do not yield or claim completion.",
    `Required stage: ${descriptor.role === "investigation" ? (descriptor.requiredStage ?? "none") : "none"}.`,
    `Required verifier assignments: ${assignments}.`,
  ].join("\n");
}

function injectHostPhaseInstruction(
  args: unknown,
  descriptor: ChildRecordCapabilityDescriptorV1,
  replay: boolean,
): void {
  if (!isObject(args) || typeof args.context !== "string") throw new Error("Native task arguments lack model context");
  const instruction = hostPhaseInstruction(descriptor);
  const suffix = `${hostPhaseInstructionPrefix}${instruction}${hostPhaseInstructionSuffix}`;
  // Replays retain the host-rendered execution context. Do not add a second
  // block: the preserved terminal block is byte-identical to fresh dispatch.
  if (replay && args.context.endsWith(suffix)) return;
  args.context = `${modelContextPrefix}${args.context}${modelContextSuffix}${suffix}`;
}

/** Only protocol facts cross the native model-failure boundary. */
function modelFailureDiagnostic(value: unknown): string {
  if (!isObject(value)) return "Native model failed";
  const code =
    typeof value.errorCode === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value.errorCode)
      ? value.errorCode
      : undefined;
  const status =
    typeof value.errorStatus === "number" &&
    Number.isSafeInteger(value.errorStatus) &&
    value.errorStatus >= 100 &&
    value.errorStatus <= 599
      ? value.errorStatus
      : undefined;
  const transport = isObject(value.transportFailure) ? value.transportFailure : undefined;
  const category =
    typeof transport?.providerCode === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(transport.providerCode)
      ? transport.providerCode
      : undefined;
  const relay = relayFailureDiagnostic(value);
  if (relay !== undefined) return `Native model failed (${relay})`;
  if (category !== undefined && status !== undefined)
    return `Native model failed (transport ${category}, HTTP ${status})`;
  if (category !== undefined) return `Native model failed (transport ${category})`;
  if (status !== undefined) return `Native model failed (HTTP ${status})`;
  if (code !== undefined) return `Native model failed (${code})`;
  return "Native model failed";
}

/** Relay failures are already host-shaped; retain only their safe status/category tuple. */
function relayFailureDiagnostic(value: unknown): string | undefined {
  const message = isObject(value) && typeof value.message === "string" ? value.message : undefined;
  const match = message?.match(/^Model relay upstream failure \(([a-z][a-z0-9_-]{0,63}), HTTP ([1-5][0-9]{2})\)$/);
  if (match !== null && match !== undefined) return `relay ${match[1]}, HTTP ${match[2]}`;
  const status =
    isObject(value) &&
    typeof value.status === "number" &&
    Number.isSafeInteger(value.status) &&
    value.status >= 100 &&
    value.status <= 599
      ? value.status
      : undefined;
  const category =
    isObject(value) && typeof value.type === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value.type)
      ? value.type
      : isObject(value) && typeof value.providerCode === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value.providerCode)
        ? value.providerCode
        : undefined;
  if (category !== undefined && status !== undefined) return `relay ${category}, HTTP ${status}`;
  return undefined;
}

function nativeAgentFailureDiagnostic(value: unknown): string {
  const relay = relayFailureDiagnostic(value);
  if (relay !== undefined) return relay;
  const message = isObject(value) && typeof value.message === "string" ? value.message : "";
  const childRecordCategory =
    /^native_child_record_(invalid_payload|unpermitted_stage|unpermitted_verification|unsupported_record_kind)$/.exec(
      message,
    )?.[1] as ChildRecordAuthorizationCategory | undefined;
  if (childRecordCategory !== undefined) return `child_record_${childRecordCategory}`;
  const code =
    isObject(value) && typeof value.code === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value.code)
      ? value.code
      : undefined;
  if (code !== undefined) return `native_${code}`;
  if (/record|evidence|submission|schema/i.test(message)) return "native_tool_validation";
  if (/task|subagent|job/i.test(message)) return "native_task";
  if (/lineage|ownership|settlement|resource/i.test(message)) return "native_lineage";
  return "native_model";
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(signal.reason ?? new Error("Analysis cancelled"));
    };
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
    void work.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

async function boundedWait<T>(work: Promise<T>, timeoutMs: number, reason: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(reason)), timeoutMs);
  try {
    return await abortable(work, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

interface NativeSessionObservation {
  readonly session: SdkSession;
  readonly tools: Map<string, string>;
  readonly runs: Map<string, NativeRunObservation>;
  readonly validateTools: (ready?: boolean) => void;
}

/** Loaded by a host-provisioned always-on plugin in each native descendant. */
export function createReviewEvidenceTool(_api: ToolApi): CustomTool {
  const active = activeBootstrap;
  return {
    name: "record_review_evidence",
    label: "Record review evidence",
    description:
      "Persist concrete review evidence with runtime-owned agent identity. A successful response with id and digest is a durable record ACK; status RUNNING describes the review run, not an unacknowledged record. This does not publish a review.",
    strict: true,
    parameters: active?.evidenceSchema
      ? {
          type: "object",
          properties: { payload: active.evidenceSchema },
          required: ["payload"],
          additionalProperties: false,
        }
      : recordSchema,
    onSession(_event, context) {
      active?.capture(context.sessionManager.getSessionId());
    },
    async execute(callId, params, _onUpdate, context) {
      if (!active) throw new Error("Review evidence receiver is unavailable");
      let record: ReviewAnalysisRecord;
      try {
        record = await active.record(callId, context.sessionManager.getSessionId(), "evidence", params);
      } catch (error) {
        if (!(error instanceof CitationInvalidError)) throw error;
        const response = {
          status: "citation_invalid",
          errors: error.errors,
          instruction:
            "No record was persisted. Reinspect the frozen source and explicitly write corrected evidence before referencing it in a stage.",
        };
        return { content: [{ type: "text", text: JSON.stringify(response) }], details: response };
      }
      const response = active.response(record.sequence);
      return {
        content: [
          {
            type: "text",
            text: response === undefined ? `Recorded evidence ${record.sequence}.` : JSON.stringify(response),
          },
        ],
        details: {
          sequence: record.sequence,
          sha256: record.sha256,
          agentId: record.agentId,
          sessionId: record.sessionId,
          response,
        },
      };
    },
  };
}

/**
 * Runs inside an already-confined dedicated process, never in the credentialed
 * review worker. The caller must provision trusted role/plugin definitions and
 * enforce mounts/network/FD boundaries before invoking this bootstrap.
 */
export async function runReviewAnalysisChild(input: ReviewAnalysisBootstrap): Promise<ReviewAnalysisCompletion> {
  if (activeBootstrap) throw new Error("Only one review main may run in an analysis process");
  const agents = new AgentRegistry();
  const sessions = new Map<string, NativeSessionObservation>();
  const unsubscribers: Array<() => void> = [];
  const records = new Map<string, { record: ReviewAnalysisRecord; write: Promise<ReviewAnalysisRecord> }>();
  const responses = new Map<number, unknown>();
  const acknowledgedChildRecords = new Map<string, AcknowledgedChildRecord[]>();
  const childInspectionCalls = new Map<string, number>();
  const successfullyInspectedChildren = new Set<string>();
  // Completion projections remain bound to each exact child job/generation.
  const pendingChildCompletionProjections = new Map<string, string>();
  const rejectedFinals = new Set<string>();
  const schemaRejectedArguments = new Map<string, unknown>();
  const schemaRejectedTasks = new Map<string, V1TaskDispatchRejectionCode>();
  const pendingTaskCapabilities = new Map<string, readonly ChildRecordCapabilityDescriptorV1[]>();
  // Agent-core emits task start events from the pre-hook argument snapshot,
  // while TaskTool executes the mutable validated args. Retain the validated
  // v1 envelope until the immutable allocation event binds it to a job.
  const pendingV1TaskDispatches = new Map<string, NativePendingDispatchEnvelope>();
  const allocatedV1TaskDispatches = new Set<string>();
  type HostPhaseRecord = {
    readonly descriptor: ChildRecordCapabilityDescriptorV1;
    readonly binding: Readonly<Pick<NativeAttemptBinding, "jobId" | "generation">>;
    state: "issued" | "completed" | "failed";
  };
  const hostPhaseRecords = new Map<string, HostPhaseRecord>();
  type VerifierAssignment = { readonly candidateId: string; readonly candidateDigest: string };
  let pendingVerifierAssignments: VerifierAssignment[] = [];
  let nextFreshCapability: ChildRecordCapabilityDescriptorV1 | undefined = Object.freeze({
    version: 1,
    role: "investigation",
    requiredStage: "initial",
  });
  const recoveryRejectedCalls = new Set<string>();
  const replayRecoveryResponses = new Map<string, string>();
  const issuedControlKinds = new Set<"initial" | "format_repair" | "native_revision">();
  const admittedArguments = new Map<string, string>();
  let schemaRejectionDrain: Promise<unknown> = Promise.resolve();
  const cancellations = new Map<SdkSession, Promise<void>>();
  const cleanupErrors: Error[] = [];
  let relay: Awaited<ReturnType<typeof startReviewModelRelay>> | undefined;
  let auth: AuthStorage | undefined;
  let settings: Settings | undefined;
  let registry: ModelRegistry | undefined;
  let sessionManager: SessionManager | undefined;
  let main: SdkSession | undefined;
  let taskManager: AsyncJobManager | undefined;
  let lineage: ReviewNativeLineage | undefined;
  let final: ReviewAnalysisRecord | undefined;
  let finalReserved = false;
  let finalStop: Promise<void> | undefined;
  let finalToolEnded = false;
  let finalAbortSettled = false;
  let finalCompletionTimer: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;

  let rootContinuationTurns = 0;
  let rootContinuationDrain: Promise<void> = Promise.resolve();
  let totalBytes = 0;
  let pendingRecords = 0;
  let writeTail = Promise.resolve();
  let protocolFailure: Error | undefined;
  let failure: Error | undefined;
  let completion: ReviewAnalysisCompletion | undefined;
  let closing = false;
  const abort = new AbortController();
  const rejectedCitations = new Map<string, number>();
  const citationValidator = createFrozenCitationValidator(async (request) => {
    if (!input.onInspect) throw new Error("Frozen citation inspector is unavailable");
    return inspectHostFrozenCorpus(request);
  }, abort.signal);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const dispatchGuards = new Map<string, DispatchGuard>();
  const provenanceTerminalRuns = new Map<string, string[]>();
  const provenanceStartedRuns = new Map<string, string[]>();
  const childCompletionFences = new Map<
    string,
    {
      session: SdkSession;
      binding: NativeAttemptBinding;
      deadline: number;
      phase: "eligible-awaiting-target" | "waiting-terminal" | "terminal-observed" | "closed";
      timer?: ReturnType<typeof setTimeout>;
      reconcile?: ReturnType<typeof setTimeout>;
      delivery?: Promise<void>;
    }
  >();
  let externalSignal: AbortSignal | undefined;
  const cancel = () => abort.abort(externalSignal?.reason ?? new Error("Review cancelled"));
  const fail = (error: unknown): Error => {
    protocolFailure ??=
      failure ??
      (abort.signal.aborted && abort.signal.reason instanceof Error
        ? abort.signal.reason
        : error instanceof Error
          ? error
          : new Error("Analysis protocol failed"));
    abort.abort(protocolFailure);
    return protocolFailure;
  };
  const check = () => {
    if (protocolFailure) throw protocolFailure;
    abort.signal.throwIfAborted();
    if (deadline !== undefined && input.deadlineMs <= Date.now()) {
      abort.abort(new Error("Review deadline expired"));
      abort.signal.throwIfAborted();
    }
    if (closing) throw new Error("Analysis receiver is closing");
  };
  const dispatchGuardKey = (sessionId: string, toolCallId: string) => JSON.stringify([sessionId, toolCallId]);
  const clearDispatchGuard = (key: string) => {
    const guard = dispatchGuards.get(key);
    if (!guard) return;
    clearTimeout(guard.expiry);
    clearTimeout(guard.reconcile);
    dispatchGuards.delete(key);
  };
  const allocationDiagnostic = (allocation: { expected: number; matched: number }) =>
    `Native task dispatch allocation timed out (expected=${allocation.expected}, matched=${allocation.matched})`;
  const terminalEventMissingDiagnostic = (allocation: { expected: number; matched: number }) =>
    `native_task_terminal_event_missing_before_allocation_fence (expected=${allocation.expected}, matched=${allocation.matched})`;
  const reconcileDispatchGuard = (key: string) => {
    const guard = dispatchGuards.get(key);
    if (!guard || protocolFailure || closing) return;
    delete guard.reconcile;
    try {
      const allocation = lineage?.dispatchAllocation(guard.sessionId, guard.toolCallId);
      if (!allocation) throw new Error("Native lineage observer is unavailable");
      if (Date.now() >= guard.deadline && !guard.terminalObserved) {
        clearDispatchGuard(key);
        fail(new Error(terminalEventMissingDiagnostic(allocation)));
        return;
      }
      if (allocation.complete) {
        clearDispatchGuard(key);
        return;
      }
      if (Date.now() >= guard.deadline) {
        clearDispatchGuard(key);
        fail(new Error(allocationDiagnostic(allocation)));
        return;
      }
      guard.reconcile = setTimeout(() => reconcileDispatchGuard(key), taskDescriptorReconcileMs);
    } catch (error) {
      clearDispatchGuard(key);
      fail(error);
    }
  };
  const beginDispatchGuard = (sessionId: string, toolCallId: string) => {
    const key = dispatchGuardKey(sessionId, toolCallId);
    if (dispatchGuards.has(key)) throw new Error("Native task dispatch guard identity reused");
    const deadline = Date.now() + taskDescriptorTimeoutMs;
    const guard: DispatchGuard = {
      sessionId,
      toolCallId,
      deadline,
      terminalObserved: false,
      expiry: setTimeout(() => reconcileDispatchGuard(key), taskDescriptorTimeoutMs),
    };
    dispatchGuards.set(key, guard);
  };
  const cancelSession = (session: SdkSession) => {
    if (cancellations.has(session)) return;
    const work = Promise.resolve()
      .then(() => session.abort({ timeoutMs: cleanupTimeoutMs }))
      .catch((error) => {
        cleanupErrors.push(new Error(`Native cancellation failed: ${diagnostic(error)}`));
      });
    cancellations.set(session, work);
  };
  const childBindingKey = (binding: NativeAttemptBinding) => JSON.stringify([binding.jobId, binding.generation]);
  const hostDispatchCapability = (taskCount: number): ChildRecordCapabilityDescriptorV1 => {
    if (taskCount !== 1) throw new Error("Host review phase requires a singleton task dispatch");
    if (!nextFreshCapability) throw new Error("Host review phase has no eligible fresh child authority");
    return nextFreshCapability;
  };
  const nextVerifierCapability = (): ChildRecordCapabilityDescriptorV1 | undefined =>
    pendingVerifierAssignments.length === 0
      ? undefined
      : Object.freeze({
          version: 1,
          role: "verifier",
          // Each child must write its own source evidence; at most four
          // verification records fit within the five-write ACK budget.
          assignments: Object.freeze(pendingVerifierAssignments.slice(0, 4)),
        });
  const installHostPhase = (
    binding: Readonly<Pick<NativeAttemptBinding, "jobId" | "generation">>,
    descriptor: ChildRecordCapabilityDescriptorV1,
  ) => {
    const key = JSON.stringify([binding.jobId, binding.generation]);
    const existing = hostPhaseRecords.get(key);
    if (existing) {
      if (
        boundedJson(existing.binding, 1024) !== boundedJson(binding, 1024) ||
        boundedJson(existing.descriptor, 4096) !== boundedJson(descriptor, 4096)
      )
        throw new Error("Native host phase allocation binding conflicts");
      return existing;
    }
    const record: HostPhaseRecord = {
      binding: Object.freeze({ ...binding }),
      descriptor: Object.freeze(JSON.parse(boundedJson(descriptor, 4096)) as ChildRecordCapabilityDescriptorV1),
      state: "issued",
    };
    hostPhaseRecords.set(key, record);
    return record;
  };
  const childRecordAuthorizationFailures = new Map<SdkSession, ChildRecordAuthorizationCategory>();
  const unauthorizedChildRecord = (session: SdkSession, category: ChildRecordAuthorizationCategory): never => {
    childRecordAuthorizationFailures.set(session, category);
    throw new Error(`child_record_${category}`);
  };
  const authorizeChildRecord = (session: SdkSession, payload: unknown) => {
    if (session === main || input.childCompletionProjectionVersion !== 1) return;
    if (!isObject(payload)) unauthorizedChildRecord(session, "invalid_payload");
    const childPayload = payload as Record<string, unknown>;
    const capturedLineage = lineage ?? unauthorizedChildRecord(session, "invalid_payload");
    const capability = capturedLineage.childRecordCapability(session);
    const binding = capturedLineage.capturedAttempt(session);
    if (boundedJson(capability.binding, 4096) !== boundedJson(binding, 4096))
      unauthorizedChildRecord(session, "invalid_payload");
    const kind = childPayload.kind;
    const journal = acknowledgedChildRecords.get(childBindingKey(binding)) ?? [];
    if (kind === "evidence") return;
    if (capability.descriptor.role === "investigation") {
      if (kind === "candidate") return;
      if (
        kind === "stage" &&
        capability.descriptor.requiredStage !== undefined &&
        childPayload.stage === capability.descriptor.requiredStage &&
        !journal.some((entry) => entry.kind === "stage")
      )
        return;
      if (kind === "stage") unauthorizedChildRecord(session, "unpermitted_stage");
      if (kind === "verification") unauthorizedChildRecord(session, "unpermitted_verification");
      unauthorizedChildRecord(session, typeof kind === "string" ? "unsupported_record_kind" : "invalid_payload");
    }
    if (capability.descriptor.role !== "verifier") unauthorizedChildRecord(session, "unsupported_record_kind");
    const verifierDescriptor = capability.descriptor as Extract<
      ChildRecordCapabilityDescriptorV1,
      { role: "verifier" }
    >;
    if (kind === "stage") unauthorizedChildRecord(session, "unpermitted_stage");
    if (kind !== "verification")
      unauthorizedChildRecord(session, typeof kind === "string" ? "unsupported_record_kind" : "invalid_payload");
    if (typeof childPayload.candidateId !== "string" || typeof childPayload.candidateDigest !== "string")
      unauthorizedChildRecord(session, "unpermitted_verification");
    if (
      !verifierDescriptor.assignments.some(
        (assignment) =>
          assignment.candidateId === childPayload.candidateId &&
          assignment.candidateDigest === childPayload.candidateDigest,
      ) ||
      journal.some(
        (entry) =>
          entry.kind === "verification" &&
          isObject(entry.record.payload) &&
          entry.record.payload.candidateId === childPayload.candidateId,
      )
    )
      unauthorizedChildRecord(session, "unpermitted_verification");
  };
  const acknowledgeChildRecord = (record: ReviewAnalysisRecord, response: unknown, session: SdkSession) => {
    if (input.childCompletionProjectionVersion !== 1 || session === main) return;
    if (
      !isObject(response) ||
      typeof response.id !== "string" ||
      typeof response.digest !== "string" ||
      !durableRecordIdPattern.test(response.id) ||
      !digestPattern.test(response.digest)
    )
      throw new Error("Child durable acknowledgement is invalid");
    if (response.digest !== record.sha256) throw new Error("Child durable acknowledgement digest mismatches callback");
    if (!isObject(record.payload) || record.payload.version !== 1)
      throw new Error("Child completion record has an invalid payload version");
    const kind = record.payload.kind;
    if (kind !== "evidence" && kind !== "stage" && kind !== "candidate" && kind !== "verification")
      throw new Error("Child completion record has an invalid typed kind");
    const candidateDigest = response.candidateDigest;
    if (kind === "candidate") {
      if (typeof candidateDigest !== "string" || !digestPattern.test(candidateDigest))
        throw new Error("Child candidate acknowledgement lacks its digest");
    } else if (candidateDigest !== undefined) {
      throw new Error("Child non-candidate acknowledgement contains a candidate digest");
    }
    const rawStage = record.payload.stage;
    if (kind === "stage" && rawStage !== "initial" && rawStage !== "omission")
      throw new Error("Child stage completion record is invalid");
    if (kind !== "stage" && rawStage !== undefined)
      throw new Error("Child non-stage completion record contains a stage");
    const stage = kind === "stage" ? rawStage : undefined;
    const binding = lineage!.capturedAttempt(session);
    if (
      record.sessionId !== binding.sessionId ||
      record.agentId !== binding.subagentId ||
      record.taskDepth !== session.taskDepth ||
      record.taskDepth <= 0
    )
      throw new Error("Child durable acknowledgement source binding mismatches callback");
    const key = childBindingKey(binding);
    const journal = acknowledgedChildRecords.get(key) ?? [];
    if (
      journal.length >= 5 ||
      journal.some((entry) => entry.record.sequence === record.sequence || entry.ack.id === response.id)
    )
      throw new Error("Child durable acknowledgement is duplicate or exceeds its limit");
    const ack: DurableRecordAck = Object.freeze({
      id: response.id,
      digest: response.digest,
      ...(kind === "candidate" ? { candidateDigest: candidateDigest as string } : {}),
    });
    journal.push(
      Object.freeze({
        record,
        binding: Object.freeze({ ...binding }),
        ack,
        kind,
        ...(kind === "stage" ? { stage: stage as "initial" | "omission" } : {}),
      }),
    );
    acknowledgedChildRecords.set(key, journal);
  };
  const projectCompletedChild = (fence: CompletionFence): string => {
    if (input.childCompletionProjectionVersion !== 1)
      throw new Error("Child completion projection protocol is unavailable");
    const binding = lineage!.capturedAttempt(fence.session);
    if (boundedJson(binding, 4096) !== boundedJson(fence.binding, 4096))
      throw new Error("Child completion projection lost captured ownership");
    const key = childBindingKey(binding);
    if (input.childCompletionProjectionVersion === 1 && input.evidencePayloadSchema) {
      if (
        !fence.session.getActiveToolNames().includes("inspect_review_corpus") ||
        !successfullyInspectedChildren.has(key)
      )
        throw new Error("Native child completion lacks successful source inspection");
    }
    const journal = acknowledgedChildRecords.get(key);
    const sequences = lineage!.evidenceSequences(fence.session, binding);
    if (!journal?.length || !sequences.length || journal.length !== sequences.length)
      throw new Error("Child completion projection has incomplete durable work");
    if (new Set(sequences).size !== sequences.length)
      throw new Error("Child completion projection has duplicate sequences");
    const records = journal
      .map((entry) => {
        if (
          boundedJson(entry.binding, 4096) !== boundedJson(binding, 4096) ||
          entry.record.sessionId !== binding.sessionId ||
          entry.record.agentId !== binding.subagentId ||
          !sequences.includes(entry.record.sequence) ||
          entry.ack.digest !== entry.record.sha256
        )
          throw new Error("Child completion projection contains a cross-child acknowledgement");
        return Object.freeze({
          sequence: entry.record.sequence,
          kind: entry.kind,
          id: entry.ack.id,
          digest: entry.ack.digest,
          ...(entry.kind === "candidate" ? { candidateDigest: entry.ack.candidateDigest! } : {}),
          ...(entry.kind === "stage" ? { stage: entry.stage! } : {}),
        });
      })
      .sort((left, right) => left.sequence - right.sequence);
    if (new Set(records.map((entry) => entry.id)).size !== records.length)
      throw new Error("Child completion projection contains duplicate acknowledgements");
    const ownEvidenceIds = new Set(records.filter((entry) => entry.kind === "evidence").map((entry) => entry.id));
    if (ownEvidenceIds.size === 0) throw new Error("Native child completion lacks task-local evidence");
    if (input.evidencePayloadSchema)
      for (const entry of journal) {
        if (entry.kind !== "stage" && entry.kind !== "verification") continue;
        const ids = isObject(entry.record.payload) ? entry.record.payload.evidenceIds : undefined;
        if (!Array.isArray(ids) || !ids.some((id) => typeof id === "string" && ownEvidenceIds.has(id)))
          throw new Error("Native child stage or verification lacks task-local evidence reference");
      }
    const capability = lineage!.childRecordCapability(fence.session).descriptor;
    if (capability.role === "investigation") {
      const stages = records.filter((record) => record.kind === "stage");
      if (
        capability.requiredStage === undefined
          ? stages.length !== 0
          : stages.length !== 1 || stages[0]!.stage !== capability.requiredStage
      )
        throw new Error("Native child completion does not satisfy its record capability");
    } else {
      const verified = new Map<string, string>();
      for (const entry of journal)
        if (entry.kind === "verification" && isObject(entry.record.payload))
          verified.set(String(entry.record.payload.candidateId), String(entry.record.payload.candidateDigest));
      if (
        verified.size !== capability.assignments.length ||
        capability.assignments.some((assignment) => verified.get(assignment.candidateId) !== assignment.candidateDigest)
      )
        throw new Error("Native verifier completion does not satisfy its record capability");
    }
    const projection: ChildCompletionProjectionV1 = Object.freeze({ version: 1, records: Object.freeze(records) });
    const serialized = canonicalizeJson(JSON.parse(boundedJson(projection, 32_768)) as JsonValue);
    if (Buffer.byteLength(serialized) > 32_768) throw new Error("Child completion projection exceeds its byte limit");
    return serialized;
  };
  const deliverChildCompletion = (fence: CompletionFence) => {
    if (fence.delivery || input.childCompletionProjectionVersion !== 1) return;
    const binding = lineage!.capturedAttempt(fence.session);
    if (boundedJson(binding, 4096) !== boundedJson(fence.binding, 4096))
      throw fail(new Error("Child completion delivery lost captured ownership"));
    const key = childBindingKey(binding);
    if (pendingChildCompletionProjections.has(key)) throw fail(new Error("Child completion delivery is ambiguous"));
    let projection: string;
    try {
      projection = projectCompletedChild(fence);
      pendingChildCompletionProjections.set(key, projection);
    } catch (error) {
      throw fail(error);
    }
    fence.delivery = main!
      // A follow-up is consumed only after the root has no further tool calls.
      // Completion must reach the root at its next tool boundary, before it can
      // act on child references, so use the host-controlled steering queue.
      .sendUserMessage(`${childCompletionProjectionPrefix}${projection}`, { deliverAs: "steer" })
      .then(() => {
        if (pendingChildCompletionProjections.get(key) !== projection)
          throw new Error("Child completion delivery changed projection");
        pendingChildCompletionProjections.delete(key);
        const phase = hostPhaseRecords.get(key);
        if (!phase || phase.state !== "issued") throw new Error("Native child completion lacks an issued host phase");
        phase.state = "completed";
        if (phase.descriptor.role === "investigation" && phase.descriptor.requiredStage === "initial") {
          nextFreshCapability = Object.freeze({ version: 1, role: "investigation", requiredStage: "omission" });
        } else if (phase.descriptor.role === "investigation" && phase.descriptor.requiredStage === "omission") {
          const assignments = [...acknowledgedChildRecords.values()]
            .flat()
            .filter((entry) => entry.kind === "candidate")
            .map((entry) => ({ candidateId: entry.ack.id, candidateDigest: entry.ack.candidateDigest! }));
          pendingVerifierAssignments = assignments;
          nextFreshCapability = nextVerifierCapability();
        } else if (phase.descriptor.role === "investigation") {
          const assignments = (acknowledgedChildRecords.get(key) ?? [])
            .filter((entry) => entry.kind === "candidate")
            .map((entry) => ({ candidateId: entry.ack.id, candidateDigest: entry.ack.candidateDigest! }));
          pendingVerifierAssignments = assignments;
          nextFreshCapability = nextVerifierCapability();
        } else {
          if (phase.descriptor.role !== "verifier") throw new Error("Native host phase role is invalid");
          const completed = phase.descriptor.assignments;
          if (
            boundedJson(pendingVerifierAssignments.slice(0, completed.length), 16_384) !==
            boundedJson(completed, 16_384)
          )
            throw new Error("Native verifier phase completed out of order");
          pendingVerifierAssignments = pendingVerifierAssignments.slice(completed.length);
          nextFreshCapability = nextVerifierCapability();
        }
        closeChildFence(fence, "closed");
      })
      .catch((error) => {
        closeChildFence(fence, "closed");
        fail(error);
        throw error;
      });
  };
  type CompletionFence = typeof childCompletionFences extends Map<string, infer F> ? F : never;
  const closeChildFence = (fence: CompletionFence, phase: "terminal-observed" | "closed") => {
    if (fence.phase === "closed") return;
    fence.phase = phase;
    if (phase === "closed") {
      clearTimeout(fence.timer);
      clearTimeout(fence.reconcile);
    }
  };
  const scheduleChildFenceReconciliation = (fence: CompletionFence) => {
    if (fence.reconcile) return;
    fence.reconcile = setTimeout(() => {
      delete fence.reconcile;
      try {
        reconcileChildFence(fence);
      } catch (error) {
        fail(error);
      }
    }, 50);
  };
  const reconcileChildFence = (fence: CompletionFence) => {
    if (closing || abort.signal.aborted || fence.phase === "closed" || fence.delivery) return;
    const binding = lineage!.capturedAttempt(fence.session);
    if (boundedJson(binding, 4096) !== boundedJson(fence.binding, 4096))
      throw new Error("Native completion fence lost captured ownership");
    const terminal = lineage!.terminalStatus(binding);
    if (!terminal) return;
    if (terminal === "failed") {
      closeChildFence(fence, "terminal-observed");
      if (
        lineage!.isAllocationOnlyFailedChild(fence.session) ||
        lineage!.isFailedChildWithSettledResourceRuns(fence.session)
      )
        closeChildFence(fence, "closed");
      else scheduleChildFenceReconciliation(fence);
      return;
    }
    if (terminal !== "completed") throw new Error("Native completion fence observed unsupported child job terminal");
    closeChildFence(fence, "terminal-observed");
    if (!lineage!.completedAndSettled(fence.session, binding)) {
      scheduleChildFenceReconciliation(fence);
      return;
    }
    deliverChildCompletion(fence);
  };
  const attachChildCompletionFence = (session: SdkSession) => {
    if (session === main || closing || abort.signal.aborted) return;
    const binding = lineage!.capturedAttempt(session);
    const key = childBindingKey(binding);
    if (childCompletionFences.has(key)) return;
    const fence: CompletionFence = {
      session,
      binding,
      deadline: Date.now() + childCompletionTimeoutMs,
      phase: "eligible-awaiting-target",
    };
    childCompletionFences.set(key, fence);
    fence.timer = setTimeout(
      () => {
        try {
          check();
          reconcileChildFence(fence);
          if (fence.phase === "closed") return;
          closeChildFence(fence, "closed");
          const current = taskManager?.getJob(fence.binding.jobId);
          if (current && current.generation !== fence.binding.generation)
            throw new Error("Native completion fence job generation changed");
          if (current?.status === "running") {
            if (
              current.ownerId !== fence.binding.ownerId ||
              !taskManager?.cancel(current.id, { ownerId: fence.binding.ownerId })
            )
              throw new Error("Native completion fence cannot cancel its exact owner job");
          }
          fail(new Error("Native yielded child task delivery did not settle within bounded interval"));
        } catch (error) {
          closeChildFence(fence, "closed");
          fail(error);
        }
      },
      Math.max(0, fence.deadline - Date.now()),
    );
    reconcileChildFence(fence);
  };
  const onAbort = () => {
    for (const fence of childCompletionFences.values()) closeChildFence(fence, "closed");
    for (const { session } of sessions.values()) cancelSession(session);
  };
  const observe = (session: SdkSession): NativeSessionObservation => {
    const sessionId = session.sessionManager.getSessionId();
    const existing = sessions.get(sessionId);
    if (existing) {
      if (existing.session !== session) throw fail(new Error("Native session identity conflict"));
      existing.validateTools();
      if (!session.isDisposed) lineage?.bind(session);
      return existing;
    }
    if (sessions.size >= 257) throw fail(new Error("Native session observation limit exceeded"));
    const rejectAuthority = (reason: string): never => {
      const error = fail(
        new Error(`Analysis tool authority rejected (${session.getAgentId()}/${sessionId}): ${reason}`),
      );
      session.agent.abort();
      throw error;
    };
    const validateName = (name: string) => {
      if (
        !analysisToolNames.has(name) &&
        !(
          (name === "submit_review_result" || (input.submissionProtocol && name === "request_review_submission")) &&
          session.taskDepth === 0 &&
          (!main || main === session)
        )
      )
        rejectAuthority(`tool ${diagnostic(new Error(name))} is not allowed`);
    };
    const admittedTools = new Map<string, object>();
    const previousBeforeToolCall = session.agent.beforeToolCall;
    const beforeToolCall: NonNullable<SdkSession["agent"]["beforeToolCall"]> = async (context, signal) => {
      try {
        await schemaRejectionDrain;
        check();
        validateTools(true);
        validateName(context.toolCall.name);
        for (const tool of context.context.tools ?? []) validateName(tool.name);
        if (session === main && context.toolCall.name === "subagent" && context.args.action === "await") {
          const requested = context.args.timeout_ms;
          if (
            typeof requested !== "number" ||
            !Number.isSafeInteger(requested) ||
            requested < 1 ||
            requested > rootAwaitTimeoutMs
          ) {
            context.args.timeout_ms = rootAwaitTimeoutMs;
            context.toolCall.arguments = context.args;
          }
        }

        if (
          session === main &&
          context.toolCall.name === "request_review_submission" &&
          context.args.payload === undefined &&
          typeof context.args.kind === "string"
        ) {
          context.args.payload = { kind: context.args.kind };
          delete context.args.kind;
          context.toolCall.arguments = context.args;
        }
        if (
          session === main &&
          context.toolCall.name === "submit_review_result" &&
          context.args.payload === undefined &&
          context.args.permit !== undefined &&
          context.args.result !== undefined
        ) {
          context.args.payload = { permit: context.args.permit, result: context.args.result };
          delete context.args.permit;
          delete context.args.result;
          context.toolCall.arguments = context.args;
        }
        if (
          session === main &&
          (context.toolCall.name === "request_review_submission" || context.toolCall.name === "submit_review_result")
        ) {
          const queued = hasQueuedWork(state, true);
          if (queued || pendingChildCompletionProjections.size > 0) {
            const pending = session.pendingMessageCounts;
            const jobs = session.getAsyncJobSnapshot({ recentLimit: maxRecords });
            return {
              block: true,
              reason:
                "A required native task or host-derived child completion delivery is still pending. " +
                `Do not request a permit or submit a final result yet (queued=${queued}, projections=${pendingChildCompletionProjections.size}, ` +
                `postPrompt=${session.hasPostPromptWork}, steering=${pending.steering}, followUp=${pending.followUp}, nextTurn=${pending.nextTurn}, ` +
                `runningJobs=${jobs?.running.length ?? 0}, delivering=${!!jobs?.delivery.delivering}, deliveryQueued=${jobs?.delivery.queued ?? 0}).`,
            };
          }
        }
        if (session === main && context.toolCall.name === "request_review_submission") {
          const requested = submissionRequestSchema.safeParse(context.args);
          if (!requested.success)
            return { block: true, reason: "Submission request requires one explicit control kind." };
          if (requested.data.payload.kind === "replay_recovery") {
            const feedback = lineage?.recoveryFeedback(session, context.toolCall.id);
            if (!feedback)
              return {
                block: true,
                reason: "Replay recovery requires exactly one fully cleaned failed native leaf.",
              };
            replayRecoveryResponses.set(JSON.stringify([sessionId, context.toolCall.id]), feedback);
          } else if (requested.data.payload.kind === "initial" && issuedControlKinds.has("initial")) {
            return { block: true, reason: "Initial attempt is issued exactly once" };
          }
        }
        if (
          session === main &&
          (context.toolCall.name === "submit_review_result" || context.toolCall.name === "task")
        ) {
          const proposedRecoveryTask =
            context.toolCall.name === "task" && isObject(context.toolCall.arguments)
              ? context.toolCall.arguments
              : context.toolCall.name === "task"
                ? context.args
                : undefined;
          const feedback = lineage?.recoveryFeedback(session, context.toolCall.id, proposedRecoveryTask);
          if (feedback) {
            recoveryRejectedCalls.add(JSON.stringify([sessionId, context.toolCall.id]));
            return { block: true, reason: feedback };
          }
        }
        if (context.toolCall.name === "inspect_review_corpus" && session !== main) {
          const resourceRunId = session.agent.activeResourceRunId;
          const run = resourceRunId === undefined ? undefined : state.runs.get(resourceRunId);
          if (!run) throw new Error("Native inspection has no captured resource ownership");
          const key = childBindingKey(lineage!.capturedAttempt(session));
          if ((childInspectionCalls.get(key) ?? 0) >= maxChildInspectionCalls)
            throw new Error("Native child inspection call limit exceeded before successful yield");
        }
        if (context.toolCall.name === "record_review_evidence" && input.evidencePayloadSchema) {
          if (session !== main) {
            const resourceRunId = session.agent.activeResourceRunId;
            const run = resourceRunId === undefined ? undefined : state.runs.get(resourceRunId);
            if (!run) throw new Error("Native evidence has no captured resource ownership");
            if (run.evidenceCount >= 5)
              return {
                block: true,
                reason:
                  "This child reached its maximum five task-local evidence/stage writes. Call yield once now with the actual host ACK IDs.",
              };
          }
          const raw = context.toolCall.arguments;
          boundedJson(raw, maxRecordBytes + 32);
          const rawWithToolMetadata =
            isObject(raw) &&
            Object.keys(raw).every((key) => key === "payload" || key === "_i") &&
            (raw._i === undefined || (typeof raw._i === "string" && raw._i.length <= 256));
          if ((!recordSchema.safeParse(raw).success && !rawWithToolMetadata) || !isObject(raw)) {
            const rawKeys = isObject(raw) ? Object.keys(raw).sort().join(",") : typeof raw;
            const argsKeys = isObject(context.args) ? Object.keys(context.args).sort().join(",") : typeof context.args;
            throw new Error(
              `Evidence arguments lack the required payload wrapper before coercion (raw=${rawKeys}, args=${argsKeys})`,
            );
          }
          if (!isJsonSchemaValueValid(input.evidencePayloadSchema, raw.payload))
            throw new Error("Evidence payload failed the host-bound schema before coercion");
          const normalizedRaw = rawWithToolMetadata ? { payload: raw.payload } : raw;
          if (boundedJson(normalizedRaw, maxRecordBytes + 32) !== boundedJson(context.args, maxRecordBytes + 32))
            throw new Error("Evidence arguments changed before coercion");
        }
        if (session === main && context.toolCall.name === "submit_review_result" && input.finalPayloadSchema) {
          const raw = context.toolCall.arguments;
          boundedJson(raw, maxRecordBytes + 32);
          const rawWithToolMetadata =
            isObject(raw) &&
            Object.keys(raw).every((key) => key === "payload" || key === "_i") &&
            (raw._i === undefined || (typeof raw._i === "string" && raw._i.length <= 256));
          const normalizedRaw = rawWithToolMetadata ? { payload: raw.payload } : raw;
          if (
            (!recordSchema.safeParse(raw).success && !rawWithToolMetadata) ||
            !isObject(raw) ||
            !isJsonSchemaValueValid(input.finalPayloadSchema, raw.payload) ||
            boundedJson(normalizedRaw, maxRecordBytes + 32) !== boundedJson(context.args, maxRecordBytes + 32)
          ) {
            schemaRejectedArguments.set(JSON.stringify([sessionId, context.toolCall.id]), raw);
            return {
              block: true,
              reason:
                "Final arguments failed the host-bound schema before coercion; request a host formatting-repair permit.",
            };
          }
        }
        if (context.toolCall.name === "task" && input.childCompletionProjectionVersion === 1) {
          const rawTaskArgs = isObject(context.toolCall.arguments) ? context.toolCall.arguments : undefined;
          const taskItems = rawTaskArgs && Array.isArray(rawTaskArgs.tasks) ? rawTaskArgs.tasks : undefined;
          const taskKey = JSON.stringify([sessionId, context.toolCall.id]);
          if (session !== main || !taskItems) {
            schemaRejectedTasks.set(taskKey, "root_task_children_forbidden");
            return { block: true, reason: "Only the root may dispatch host-authorized review children." };
          }
          try {
            // The model may transport this field, but cannot select authority
            // with it. The host supplies the fresh descriptor; an exact replay
            // retains the descriptor of its failed attempt.
            // Validate the exact raw replay before removing the TaskTool-only
            // marker, then retain the returned parent in the dispatch envelope.
            const replay = lineage?.authorizedReplay(session, context.toolCall.id, context.toolCall.arguments);
            const replayCapability = replay?.capability;
            const replayOfFailedSubagentId = replay?.replayFailedAttemptId;
            if (
              replayCapability === undefined &&
              (pendingV1TaskDispatches.size > 0 ||
                [...hostPhaseRecords.values()].some((phase) => phase.state === "issued"))
            )
              throw new Error("Host review phase already has an unsettled child");
            const capabilities =
              replayCapability === undefined ? [hostDispatchCapability(taskItems.length)] : [replayCapability];
            // The replay template may contain frozen task items. Keep the
            // TaskTool argument object itself, but replace its task array
            // with private mutable item copies so the allocation-only marker
            // remains visible to TaskTool.
            const normalizedTaskItems =
              isObject(context.args) && Array.isArray(context.args.tasks)
                ? context.args.tasks.map((target) => (isObject(target) ? { ...target } : target))
                : undefined;
            if (!normalizedTaskItems) throw new Error("Native task arguments lack normalized task items");
            context.args.tasks = normalizedTaskItems;
            for (const target of normalizedTaskItems) if (isObject(target)) delete target.childRecordCapability;
            // Canonicalize the child execution context before TaskTool sees
            // the call. The same host-rendered context is consequently used
            // by TaskTool, the lineage dispatch contract, and any replay.
            injectHostPhaseInstruction(context.args, capabilities[0]!, replayCapability !== undefined);
            if (replayOfFailedSubagentId !== undefined) {
              const taskToolItems = context.args.tasks;
              if (!Array.isArray(taskToolItems) || taskToolItems.length !== 1 || !isObject(taskToolItems[0]))
                throw new Error("Native replay task arguments lack a singleton target");
              taskToolItems[0].childRecordCapability = { replayOfFailedSubagentId };
            }
            // TaskTool must receive the allocation-only marker so its immutable
            // provenance event retains the replay edge. The lineage contract
            // deliberately excludes that host transport field.
            const executionArgs = JSON.parse(boundedJson(context.args, 1_048_576));
            for (const target of executionArgs.tasks) if (isObject(target)) delete target.childRecordCapability;
            if (pendingV1TaskDispatches.has(taskKey) || allocatedV1TaskDispatches.has(taskKey))
              throw new Error("Native v1 task dispatch envelope identity reused");
            pendingV1TaskDispatches.set(
              taskKey,
              Object.freeze({
                executionArgs,
                childRecordCapability: capabilities[0]!,
                ...(replayOfFailedSubagentId === undefined ? {} : { replayFailedAttemptId: replayOfFailedSubagentId }),
              }),
            );
            context.toolCall.arguments = context.args;
            pendingTaskCapabilities.set(taskKey, capabilities);
          } catch (error) {
            pendingV1TaskDispatches.delete(taskKey);
            lineage?.clearReplayAuthorization(session, context.toolCall.id);
            schemaRejectedTasks.set(
              taskKey,
              error instanceof Error && error.message.startsWith("Native task replay")
                ? "replay_dispatch_setup"
                : error instanceof Error && error.message === "Native task arguments lack model context"
                  ? "missing_task_context"
                  : "missing_child_record_capability",
            );
            return { block: true, reason: "Task dispatch requires a valid host-only child record capability." };
          }
        }
        const result = await previousBeforeToolCall?.call(session.agent, context, signal);
        if (result?.block) {
          if (context.toolCall.name === "task") {
            const key = JSON.stringify([sessionId, context.toolCall.id]);
            pendingTaskCapabilities.delete(key);
            pendingV1TaskDispatches.delete(key);
            lineage?.clearReplayAuthorization(session, context.toolCall.id);
          }
          return result;
        }
        check();
        validateTools(true);
        validateName(context.toolCall.name);
        for (const tool of context.context.tools ?? []) validateName(tool.name);
        if (context.toolCall.name === "task") {
          const capabilities = pendingTaskCapabilities.get(JSON.stringify([sessionId, context.toolCall.id]));
          if (input.childCompletionProjectionVersion === 1 && (!capabilities || capabilities.length !== 1))
            throw new Error("Native task dispatch lacks a singleton host phase instruction");
          const task = taskSchema.safeParse(context.args);
          if (!task.success || !["executor", "architect", "planner", "critic"].includes(task.data.agent)) {
            pendingTaskCapabilities.delete(JSON.stringify([sessionId, context.toolCall.id]));
            pendingV1TaskDispatches.delete(JSON.stringify([sessionId, context.toolCall.id]));
            lineage?.clearReplayAuthorization(session, context.toolCall.id);
            schemaRejectedTasks.set(JSON.stringify([sessionId, context.toolCall.id]), "invalid_task_contract");
            return {
              block: true,
              reason:
                "Task arguments require an allowed agent (executor, architect, planner, or critic), top-level context, and a nonempty tasks array. Reissue the native task call with agent executor.",
            };
          }
          for (const item of task.data.tasks) {
            if (item.repositoryBinding === undefined) continue;
            const original = context.args.tasks;
            if (!Array.isArray(original)) throw new Error("Native task arguments lack task items");
            const target = original.find(
              (candidate): candidate is Record<string, unknown> => isObject(candidate) && candidate.id === item.id,
            );
            if (!target) throw new Error("Native task item identity changed before binding");
            delete target.repositoryBinding;
          }
          if (capabilities) lineage?.prepareDispatch(session, context.toolCall.id, capabilities);
          pendingTaskCapabilities.delete(JSON.stringify([sessionId, context.toolCall.id]));
          context.toolCall.arguments = context.args;
        }
        if (
          (context.toolCall.name === "record_review_evidence" && input.evidencePayloadSchema) ||
          (context.toolCall.name === "submit_review_result" && input.finalPayloadSchema)
        ) {
          // The SDK may normalize a valid tool-call object before execute
          // (for example by cloning parsed JSON). The raw tool call was
          // schema-validated above; bind the exact normalized arguments that
          // execute receives rather than rejecting that benign normalization.
          admittedArguments.set(
            JSON.stringify([sessionId, context.toolCall.id]),
            boundedJson(context.args, maxRecordBytes + 32),
          );
        }
        return result;
      } catch (error) {
        throw fail(error);
      }
    };
    const validateTools = (ready = false) => {
      if (session.agent.beforeToolCall !== beforeToolCall) rejectAuthority("native pre-dispatch guard was replaced");
      const names = session.getActiveToolNames();
      if (ready && names.length === 0) rejectAuthority("native tool inventory is unavailable");
      for (const name of names) {
        validateName(name);
        const tool = session.getToolByName(name);
        if (!tool) return rejectAuthority("active tool has no native registry entry");
        const previous = admittedTools.get(name);
        if (previous && previous !== tool) rejectAuthority(`tool ${name} implementation was replaced`);
        admittedTools.set(name, tool);
      }
      for (const tool of session.agent.state.tools)
        if (tool.customWireName !== undefined) validateName(tool.customWireName);
    };
    const state: NativeSessionObservation = { session, tools: new Map(), runs: new Map(), validateTools };
    sessions.set(sessionId, state);
    lineage?.bind(session);
    session.agent.beforeToolCall = beforeToolCall;
    unsubscribers.push(() => {
      if (session.agent.beforeToolCall !== beforeToolCall) return;
      if (previousBeforeToolCall === undefined) delete session.agent.beforeToolCall;
      else session.agent.beforeToolCall = previousBeforeToolCall;
    });
    if (finalReserved || closing) fail(new Error("Native session appeared after final submission"));
    // Subscribe to this concrete agent, not the root's forwarded task/event bus.
    unsubscribers.push(
      session.agent.subscribe((event) => {
        try {
          if (event.type === "agent_start") {
            validateTools(true);
            lineage?.bind(session);
            const id = session.agent.activeResourceRunId;
            if (!id) throw new Error("Native run has no unique resource identity");
            if (session === main) {
              if (state.runs.has(id)) throw new Error("Native root run identity reused");
              state.runs.set(id, { yielded: false, evidenceCount: 0, inspectionCount: 0, scope: event.scope });
            } else if (!state.runs.has(id)) {
              const started = provenanceStartedRuns.get(sessionId) ?? [];
              if (!started.includes(id)) throw new Error("Native run lacks immutable provenance lifecycle");
              state.runs.set(id, { yielded: false, evidenceCount: 0, inspectionCount: 0, scope: event.scope });
              const remaining = started.filter((runId) => runId !== id);
              if (remaining.length) provenanceStartedRuns.set(sessionId, remaining);
              else provenanceStartedRuns.delete(sessionId);
            }
            if (finalReserved || closing) throw new Error("Native run started after final submission");
          } else if (event.type === "turn_start") {
            validateTools(true);
          } else if (event.type === "message_end" && event.message.role === "assistant") {
            validateTools(true);
            for (const content of event.message.content) {
              if (content.type !== "toolCall") continue;
              validateName(content.name);
              // Managed fallback may publish the committed assistant message
              // after execution starts, including while its host ACK is pending.
              // Match the reserved bytes; this does not authorize completion.
              if (finalReserved || closing) {
                const reserved = records.get(JSON.stringify([sessionId, content.id]))?.record;
                if (
                  !closing &&
                  session === main &&
                  reserved?.kind === "final" &&
                  content.name === "submit_review_result" &&
                  isObject(content.arguments) &&
                  createHash("sha256").update(boundedJson(content.arguments.payload, maxRecordBytes)).digest("hex") ===
                    reserved.sha256
                )
                  continue;
                throw new Error("Native work announced after final submission");
              }
              state.tools.set(content.id, content.name);
            }
          } else if (event.type === "tool_execution_start") {
            // The awaited beforeToolCall hook is the gate; this event only
            // records dispatch because synchronous listeners are not awaited.
            validateTools(true);
            validateName(event.toolName);
            if (
              recoveryRejectedCalls.has(JSON.stringify([sessionId, event.toolCallId])) &&
              isNonDispatchedToolEvent(event)
            )
              return;
            if (
              input.submissionProtocol &&
              session === main &&
              event.toolName === "submit_review_result" &&
              isNonDispatchedToolEvent(event)
            ) {
              boundedJson(event.args, maxRecordBytes + 32);
              const key = JSON.stringify([sessionId, event.toolCallId]);
              if (!schemaRejectedArguments.has(key)) schemaRejectedArguments.set(key, event.args);
            }
            state.tools.set(event.toolCallId, event.toolName);
            const reserved = records.get(JSON.stringify([sessionId, event.toolCallId]));
            if (
              closing ||
              (finalReserved && !(reserved?.record.kind === "final" && event.toolName === "submit_review_result"))
            ) {
              throw new Error("Native tool started after final submission");
            }
            if (session === main && !isNonDispatchedToolEvent(event))
              void input.onRootToolProgress?.().catch((error: unknown) => fail(error));
            if (event.toolName === "task") {
              if (!lineage) throw new Error("Native task manager is unavailable");
              if (session === main) beginDispatchGuard(sessionId, event.toolCallId);
              // V1 allocation follows TaskTool execution, but this start event
              // can precede beforeToolCall and carries marker-free raw args.
              // Only legacy dispatches from event-start arguments.
              if (input.childCompletionProjectionVersion !== 1)
                lineage.dispatch(session, event.toolCallId, Object.freeze({ executionArgs: event.args }));
            }
            if (event.toolName === "inspect_review_corpus" && session !== main) {
              const resourceRunId = session.agent.activeResourceRunId;
              const run = resourceRunId === undefined ? undefined : state.runs.get(resourceRunId);
              if (!run) throw new Error("Native inspection has no captured resource ownership");
              run.inspectionCount++;
              const key = childBindingKey(lineage!.capturedAttempt(session));
              childInspectionCalls.set(key, (childInspectionCalls.get(key) ?? 0) + 1);
            }
          } else if (event.type === "tool_execution_end") {
            if (
              event.toolName === "inspect_review_corpus" &&
              session !== main &&
              !event.isError &&
              !isNonDispatchedToolEvent(event)
            ) {
              const details = event.result?.details;
              const resourceRunId = session.agent.activeResourceRunId;
              if (!resourceRunId || !state.runs.has(resourceRunId))
                throw new Error("Native source inspection lacks captured resource ownership");
              if (isObject(details) && ["tree", "blob", "history", "diff"].includes(String(details.op)))
                successfullyInspectedChildren.add(childBindingKey(lineage!.capturedAttempt(session)));
            }
            if (event.toolName === "task" && session === main) {
              const guard = dispatchGuards.get(dispatchGuardKey(sessionId, event.toolCallId));
              if (guard) guard.terminalObserved = true;
            }
            state.tools.delete(event.toolCallId);
            const schemaKey = JSON.stringify([sessionId, event.toolCallId]);
            if (recoveryRejectedCalls.delete(schemaKey) && isNonDispatchedToolEvent(event)) return;
            if (
              input.submissionProtocol &&
              session === main &&
              event.toolName === "submit_review_result" &&
              event.isError &&
              isNonDispatchedToolEvent(event) &&
              schemaRejectedArguments.has(schemaKey)
            ) {
              const args = schemaRejectedArguments.get(schemaKey);
              schemaRejectedArguments.delete(schemaKey);
              // Preserve the native pre-execute rejection, not a synthetic
              // success, before allowing another host-issued submission permit.
              const work = record(event.toolCallId, sessionId, "final", args, true);
              schemaRejectionDrain = work;
              void work.catch((error) => {
                fail(error);
              });
              return;
            }
            if (
              (event.toolName === "record_review_evidence" || event.toolName === "submit_review_result") &&
              event.isError
            ) {
              const category = childRecordAuthorizationFailures.get(session);
              if (category !== undefined) {
                childRecordAuthorizationFailures.delete(session);
                throw new Error(`native_child_record_${category}`);
              }
              throw new Error("Native review record tool failed validation or execution");
            }
            const schemaRejection = event.toolName === "task" ? schemaRejectedTasks.get(schemaKey) : undefined;
            if (schemaRejection) {
              schemaRejectedTasks.delete(schemaKey);
              pendingV1TaskDispatches.delete(schemaKey);
              lineage?.clearReplayAuthorization(session, event.toolCallId);
              if (session === main) clearDispatchGuard(dispatchGuardKey(sessionId, event.toolCallId));
              if (input.childCompletionProjectionVersion === 1 && session === main) {
                const completedDispatches = [...hostPhaseRecords.values()].filter(
                  (phase) => phase.state === "completed",
                ).length;
                const dispatchOrdinal = completedDispatches + 1;
                if (completedDispatches <= 256 && dispatchOrdinal <= 256) {
                  throw new V1TaskDispatchRejectedError(
                    Object.freeze({
                      version: 1,
                      kind: "v1_task_dispatch_rejected",
                      code: schemaRejection,
                      completedDispatches,
                      dispatchOrdinal,
                    }),
                  );
                }
              }
              throw new Error(`native_task_dispatch_schema_rejected (code=${schemaRejection})`);
            }
            if (event.toolName === "task" && event.isError) {
              pendingV1TaskDispatches.delete(schemaKey);
              lineage?.clearReplayAuthorization(session, event.toolCallId);
              if (session === main) clearDispatchGuard(dispatchGuardKey(sessionId, event.toolCallId));
              const text =
                event.result?.content
                  ?.filter((item: { type?: unknown }) => item.type === "text")
                  .map((item: { text?: unknown }) => (typeof item.text === "string" ? item.text : ""))
                  .join("\n") ?? "";
              if (text.includes("repository binding rejected"))
                throw new Error("Native task repository binding was rejected");
              throw new Error("Native task dispatch failed");
            }
            if (event.toolName === "task") {
              const details = event.result?.details;
              const results = isObject(details) && Array.isArray(details.results) ? details.results : undefined;
              const async = isObject(details) && isObject(details.async) ? details.async : undefined;
              if (
                !results ||
                (input.childCompletionProjectionVersion === 1 &&
                  session === main &&
                  (!async ||
                    async.type !== "task" ||
                    typeof async.jobId !== "string" ||
                    async.jobId.length === 0 ||
                    !["running", "paused", "queued", "completed", "failed"].includes(async.state as string))) ||
                results.some((result) => !isObject(result) || result.status === "failed" || result.status === "aborted")
              )
                throw new Error("Native task dispatch was rejected before descriptor allocation");
              let allocation: ReturnType<ReviewNativeLineage["dispatchAllocation"]> | undefined;
              if (session === main && input.childCompletionProjectionVersion === 1) {
                if (!lineage) throw new Error("Native lineage observer is unavailable");
                allocation = lineage.dispatchAllocation(sessionId, event.toolCallId);
              }
              if (
                session === main &&
                results.length === 0 &&
                allocation !== undefined &&
                !allocation.admissionMatched
              ) {
                const text =
                  event.result?.content
                    ?.filter((item: { type?: unknown }) => item.type === "text")
                    .map((item: { text?: unknown }) => (typeof item.text === "string" ? item.text : ""))
                    .join("\n") ?? "";
                const code = text.startsWith("Unknown agent")
                  ? "unknown_agent"
                  : text.startsWith("Agent ") && text.includes("disabled in settings")
                    ? "agent_disabled"
                    : text.startsWith("Task spawn gate rejected")
                      ? "spawn_gate_rejected"
                      : text.startsWith("Subagent background execution is unavailable")
                        ? "manager_unavailable"
                        : text.includes("repository binding rejected")
                          ? "repository_binding_rejected"
                          : "task_admission_rejected";
                throw new Error(`Native task dispatch returned without an allocation (code=${code})`);
              }
              lineage?.endDispatch(session, event.toolCallId);
              if (session === main) reconcileDispatchGuard(dispatchGuardKey(sessionId, event.toolCallId));
            }
            if (event.toolName === "yield" && !event.isError && !isNonDispatchedToolEvent(event)) {
              const details: unknown = event.result?.details;
              const id = session.agent.activeResourceRunId;
              const run = id ? state.runs.get(id) : undefined;
              if (!run || !isObject(details)) throw new Error("Native yield lacks captured run ownership");
              if (details.status === "success") {
                run.yielded = true;
                attachChildCompletionFence(session);
              } else if (
                details.status === "aborted" &&
                typeof details.error === "string" &&
                session !== main &&
                lineage
              ) {
                check();
                if (finalReserved || closing) throw new Error("Native failure appeared after final submission");
                lineage.failure(session, "yield", id!, "error_result", details.error);
                run.yieldFailed = true;
              } else throw new Error("Native yield has an invalid outcome");
            }
            if (event.toolName === "submit_review_result" && !event.isError) {
              if (rejectedFinals.has(JSON.stringify([sessionId, event.toolCallId]))) return;
              const id = session.agent.activeResourceRunId;
              const run = id ? state.runs.get(id) : undefined;
              if (
                session !== main ||
                !run ||
                !final ||
                final.toolCallId !== event.toolCallId ||
                final.sessionId !== sessionId
              )
                throw new Error("Final stop lacks acknowledged native submission");
              run.submitted = true;
              // Stop the model only after the native tool and host durable ACK.
              // Join outside the callback; the callback itself owns run resources.
              // SDK force recovery bounds an abort that cannot reach idle; the
              // terminal-context and resource-settlement gates still decide success.
              finalToolEnded = true;
              finalStop = session.abort({ timeoutMs: cleanupTimeoutMs });
              void finalStop.then(
                () => {
                  finalAbortSettled = true;
                },
                (error) => {
                  finalAbortSettled = true;
                  if (!final) fail(error);
                },
              );
            }
          } else if (event.type === "agent_failed") {
            const id = session.agent.activeResourceRunId;
            const run = id === undefined ? undefined : state.runs.get(id);
            const stoppedAfterResult = session === main ? run?.submitted : run?.yielded || run?.yieldFailed;
            if (!(stoppedAfterResult && event.error.code === "aborted")) {
              check();
              if (
                session === main ||
                !lineage ||
                !run ||
                finalReserved ||
                closing ||
                (event.error.code === "aborted" && !lineage.runtimeLimitFailure(session, id!))
              )
                throw new Error(
                  `Native analysis agent failed (${session.getAgentId()}/${event.error.code}): ${nativeAgentFailureDiagnostic(event.error)}`,
                );
              lineage.failure(session, "agent_failed", id!, event.error.code, event.error.message);
            }
          } else if (event.type === "agent_end") {
            if (event.stopReason === "maintenance" && isContinuingMidRunMaintenanceOutcome(event.maintenanceOutcome))
              return;
            const terminalRuns = provenanceTerminalRuns.get(sessionId) ?? [];
            const terminalContext = getAgentTerminalOwnerContext(event);
            const resourceRunId =
              session === main
                ? terminalContext?.resourceRunId
                : (terminalRuns.shift() ?? terminalContext?.resourceRunId);
            if (session !== main) {
              if (terminalRuns.length) provenanceTerminalRuns.set(sessionId, terminalRuns);
              else provenanceTerminalRuns.delete(sessionId);
            }
            const run = resourceRunId === undefined ? undefined : state.runs.get(resourceRunId);
            if (!resourceRunId || !run || run.terminal !== undefined) {
              const code = !resourceRunId ? "missing_context" : !run ? "unknown_run" : "duplicate_terminal";
              throw new Error(
                `Native terminal event has no captured resource ownership (code=${code}, role=${session === main ? "root" : "child"}, stopReason=${event.stopReason ?? "none"}, maintenanceOutcome=${event.maintenanceOutcome ?? "none"}, observedRuns=${state.runs.size}, activeResourceRunId=${session.agent.activeResourceRunId !== undefined}, terminalContext=${terminalContext !== undefined}, ledgerDomain=${resourceRunId !== undefined && session.agent.resourceLedger.lookupDomain(resourceRunId) !== undefined}, closing=${closing}, aborted=${abort.signal.aborted}, disposed=${session.isDisposed})`,
              );
            }
            const maintenanceFailure =
              event.stopReason === "maintenance" &&
              (event.maintenanceOutcome === "failed" || event.maintenanceOutcome === "aborted");
            const exactRuntimeLimitFailure =
              session !== main &&
              lineage?.runtimeLimitFailure(session, resourceRunId) === true &&
              terminalContext !== undefined &&
              terminalContext.resourceRunId === resourceRunId &&
              session.agent.resourceLedger.lookupDomain(resourceRunId) === terminalContext.domain;
            if (exactRuntimeLimitFailure) check();
            const exactMaintenanceFailure =
              maintenanceFailure &&
              session !== main &&
              lineage?.hasCapturedAttempt(session) === true &&
              terminalContext !== undefined &&
              terminalContext.resourceRunId === resourceRunId &&
              session.agent.resourceLedger.lookupDomain(resourceRunId) === terminalContext.domain;
            if (protocolFailure) throw protocolFailure;
            const lastAssistant = [...event.messages].reverse().find((message) => message.role === "assistant");
            if (
              lastAssistant?.role === "assistant" &&
              (lastAssistant.stopReason === "error" ||
                (lastAssistant.stopReason === "aborted" &&
                  !exactMaintenanceFailure &&
                  !(session === main ? run.submitted : run.yielded || run.yieldFailed)))
            ) {
              check();
              if (
                session === main ||
                !lineage ||
                finalReserved ||
                closing ||
                (lastAssistant.stopReason === "aborted" && !exactRuntimeLimitFailure)
              )
                throw new Error(
                  `Native ${session === main ? "root" : "child"} model failed: ${modelFailureDiagnostic(lastAssistant)}`,
                );
              lineage.failure(
                session,
                "model_terminal",
                resourceRunId,
                lastAssistant.stopReason,
                lastAssistant.errorMessage ?? "Native model failed",
              );
            }
            const completed =
              !maintenanceFailure &&
              !exactRuntimeLimitFailure &&
              (session === main ? run.submitted === true : run.yielded === true);
            const role = session === main ? "root submission" : "child yield";
            const lifecycle = `stop=${event.stopReason ?? "none"}, yielded=${run.yielded}, inspections=${run.inspectionCount}, evidence=${run.evidenceCount}`;
            // A provider/setup or terminal maintenance failure can end a child before yield.
            // The patched SDK lifecycle binds this concrete session to its
            // immutable allocation; hold the resource settlement and let the
            // corresponding failed job terminal authorize any replay. Never
            // treat this as a successful child completion.
            const exactNoYieldFailure =
              (session !== main && event.stopReason === undefined && lineage?.hasCapturedAttempt(session) === true) ||
              exactMaintenanceFailure ||
              exactRuntimeLimitFailure;
            if (
              session === main
                ? event.stopReason !== "completed" && event.stopReason !== "cancelled"
                : event.stopReason !== undefined &&
                  event.stopReason !== "completed" &&
                  event.stopReason !== "cancelled" &&
                  !exactNoYieldFailure
            )
              throw new Error(`Native ${role} run ended with an unsupported terminal state`);
            // A child can complete one model turn without yield. TaskExecutor
            // then issues its mandatory yield reminder in a new resource run.
            // Settle this turn but never treat it as successful; final child
            // admission still requires a separately observed successful yield.
            const needsRootContinuation =
              session === main &&
              !completed &&
              event.stopReason === "completed" &&
              rootContinuationTurns < maxRootContinuationTurns;
            if (
              !completed &&
              !needsRootContinuation &&
              !exactNoYieldFailure &&
              (session === main || event.stopReason !== "completed")
            )
              throw new Error(`Native ${role} run ended without its required successful result (${lifecycle})`);
            run.terminal = event.stopReason === "completed" ? "completed" : "cancelled";
            // SDK seals after terminal publication. Only its ledger can prove the
            // registered resources settled; cancellation/disposal is not proof.
            run.settlement = session.agent.resourceLedger
              .waitForSettlement(resourceRunId, {
                graceMs: Math.max(1, Math.min(cleanupTimeoutMs, input.deadlineMs - Date.now())),
              })
              .then(
                (proof) => {
                  run.proof = proof;
                  if (proof.status !== "settled") {
                    const pendingKinds = proof.pending
                      .map((entry) => entry.kind)
                      .sort()
                      .join(",");
                    fail(
                      new Error(`Native run settlement is unfenced: ${proof.reason}, pendingKinds=[${pendingKinds}]`),
                    );
                  } else lineage?.settled(session);
                },
                (error) => {
                  fail(error);
                },
              );
            settlementCallbacks.add(run);
            if (needsRootContinuation) {
              rootContinuationTurns++;
              rootContinuationDrain = session
                .sendUserMessage(
                  "The review is incomplete. Continue from the durable tool results now: finish required native work, record all required typed evidence/stages/dispositions, then request a permit and submit exactly one final result. Do not stop with prose.",
                  { deliverAs: "followUp" },
                )
                .then(() => {});
              void rootContinuationDrain.catch((error) => fail(error));
            }
          }
        } catch (error) {
          fail(error);
        }
      }),
    );
    validateTools();
    if (abort.signal.aborted) cancelSession(session);
    return state;
  };
  const capture = (sessionId: string) => {
    const matches = agents.list().filter((ref) => ref.session?.sessionManager.getSessionId() === sessionId);
    const ref = matches[0];
    if (matches.length !== 1 || !ref?.session)
      throw fail(new Error("Evidence caller has no unique live native session"));
    return observe(ref.session);
  };
  const captureSessions = () => {
    for (const ref of agents.list()) if (ref.session) observe(ref.session);
  };
  const hasQueuedWork = (state: NativeSessionObservation, submitting = false): boolean => {
    const { session } = state;
    const jobs = session.getAsyncJobSnapshot({ recentLimit: maxRecords });
    if (jobs?.recent.some((job) => job.status === "cancelled" || job.status === "paused")) {
      throw fail(new Error("Native analysis job did not complete successfully"));
    }
    for (const job of jobs?.recent ?? []) {
      if (job.status !== "failed") continue;
      if (!lineage) throw fail(new Error("Native failed job has no lineage observer"));
      lineage.requireFailedJob(session, job.id);
    }
    return (
      (!submitting && session.isStreaming) ||
      session.hasPostPromptWork ||
      session.queuedMessageCount > 0 ||
      (jobs?.running.length ?? 0) > 0 ||
      !!jobs?.delivery.delivering ||
      (jobs?.delivery.queued ?? 0) > 0
    );
  };
  const settlementCallbacks = new WeakSet<NativeRunObservation>();
  const terminalLifecycleFacts = (state: NativeSessionObservation) => {
    const runs = [...state.runs.values()];
    return boundedJson(
      {
        rootSession: state.session === main,
        runCount: runs.length,
        omittedRunCount: Math.max(0, runs.length - 32),
        runs: runs.slice(0, 32).map((run) => ({
          terminalObserved: run.terminal !== undefined,
          settlementCallbackInstalled: settlementCallbacks.has(run),
          proofStatus: run.proof?.status ?? "missing",
          proofReasonPresent: run.proof !== undefined && run.proof.status !== "settled",
          ...(state.session === main ? {} : { yielded: run.yielded, yieldFailed: run.yieldFailed === true }),
        })),
      },
      4_096,
    );
  };
  const requireTerminal = (state: NativeSessionObservation) => {
    // A failed child may have no resource run after setup failure, or may have
    // concrete settled runs after provider failure. These exact failed-job
    // proofs permit replay without weakening successful-child yield checks.
    if (
      state.session !== main &&
      (lineage?.isAllocationOnlyFailedChild(state.session) ||
        lineage?.isFailedChildWithSettledResourceRuns(state.session))
    )
      return;
    if (
      state.runs.size === 0 ||
      [...state.runs.values()].some((run) => !run.terminal || run.proof?.status !== "settled") ||
      (state.session !== main && ![...state.runs.values()].some((run) => run.yielded || run.yieldFailed))
    ) {
      throw new Error(`Native session lacks observed terminal resource settlement (${terminalLifecycleFacts(state)})`);
    }
  };
  const record = async (
    callId: string,
    sessionId: string,
    kind: "evidence" | "final" | "control",
    params: unknown,
    schemaRejected = false,
  ): Promise<ReviewAnalysisRecord> => {
    try {
      check();
      identitySchema.parse(callId);
      const normalizedParams =
        isObject(params) &&
        Object.keys(params).every((key) => key === "payload" || key === "_i") &&
        Object.hasOwn(params, "payload")
          ? { payload: params.payload }
          : params;
      const state = sessions.get(sessionId);
      if (!state) throw new Error("Review record caller session is not observed");
      if (state.session.isDisposed) throw new Error("Review caller is already closing");
      if (kind !== "evidence" && state.session !== main)
        throw new Error("Only the main session may submit the final result");
      boundedJson(normalizedParams, maxRecordBytes + 32);
      if (
        !schemaRejected &&
        ((kind === "evidence" && input.evidencePayloadSchema) || (kind === "final" && input.finalPayloadSchema))
      ) {
        if (
          admittedArguments.get(JSON.stringify([sessionId, callId])) !==
          boundedJson(normalizedParams, maxRecordBytes + 32)
        )
          throw new Error("Native review arguments changed before record admission");
        admittedArguments.delete(JSON.stringify([sessionId, callId]));
      }
      const parsed = recordSchema.safeParse(normalizedParams);
      if (!parsed.success) {
        const keys = isObject(normalizedParams)
          ? Object.keys(normalizedParams).sort().join(",")
          : typeof normalizedParams;
        throw new Error(`Invalid review record arguments (keys=${keys})`);
      }
      if (kind === "evidence" && state.session !== main) authorizeChildRecord(state.session, parsed.data.payload);
      if (
        kind === "evidence" &&
        state.session === main &&
        input.childCompletionProjectionVersion === 1 &&
        (!isObject(parsed.data.payload) || parsed.data.payload.kind !== "disposition")
      )
        throw new Error("Root may author dispositions only");
      const serialized = boundedJson(parsed.data.payload, maxRecordBytes);
      const bytes = Buffer.byteLength(serialized);
      const sha256 = createHash("sha256").update(serialized).digest("hex");
      const key = JSON.stringify([sessionId, callId]);
      const existing = records.get(key);
      if (existing) {
        if (existing.record.sha256 !== sha256 || existing.record.kind !== kind)
          throw new Error("Review record identity conflict");
        return await existing.write;
      }
      if (finalReserved)
        throw new Error("Final submission already received; additional work requires host revalidation");
      if (records.size >= maxRecords || totalBytes + bytes > maxRunBytes)
        throw new Error("Review records exceed the run limits");
      if (
        kind === "evidence" &&
        parsed.data.payload.kind === "evidence" &&
        isObject(parsed.data.payload.source) &&
        parsed.data.payload.source.kind === "code"
      ) {
        const payload = qualityEvidencePayloadSchema.parse(parsed.data.payload);
        if (payload.source.kind !== "code") throw new Error("Invalid code evidence source");
        try {
          await citationValidator.location(payload.source, "payload.source");
        } catch (error) {
          if (!(error instanceof CitationInvalidError)) throw error;
          const rejected = (rejectedCitations.get(sessionId) ?? 0) + 1;
          rejectedCitations.set(sessionId, rejected);
          if (rejected > 8) throw new Error("Native citation rejection limit exceeded");
          throw error;
        }
        // Inspection awaits must not cross the original deadline or final barrier.
        check();
        const reserved = records.get(key);
        if (reserved) {
          if (reserved.record.sha256 !== sha256 || reserved.record.kind !== kind)
            throw new Error("Review record identity conflict");
          return await reserved.write;
        }
        if (finalReserved)
          throw new Error("Final submission already received; additional work requires host revalidation");
        if (records.size >= maxRecords || totalBytes + bytes > maxRunBytes)
          throw new Error("Review records exceed the run limits");
      }
      let nativeLineage: NativeLineageReceipt | undefined;
      if (kind === "final" || kind === "control") {
        if (!lineage) throw new Error("Native lineage observer is unavailable");
        nativeLineage = lineage.receipt();
        captureSessions();
        if (
          pendingRecords > 0 ||
          pendingChildCompletionProjections.size > 0 ||
          agents.list().some((ref) => ref.session !== main)
        )
          throw new Error("Final submission raced native work or evidence");
        for (const observation of sessions.values()) {
          if (
            hasQueuedWork(observation, observation.session === main) ||
            [...observation.tools].some(
              ([id, name]) =>
                observation.session !== main ||
                id !== callId ||
                name !== (kind === "final" ? "submit_review_result" : "request_review_submission"),
            )
          ) {
            throw new Error("Final submission has outstanding native work");
          }
          if (observation.session !== main) requireTerminal(observation);
        }
      }
      const agentId = state.session.getAgentId();
      if (!agentId || !Number.isSafeInteger(state.session.taskDepth) || state.session.taskDepth < 0)
        throw new Error("Invalid native review identity");
      const result: ReviewAnalysisRecord = {
        runId: input.runId,
        sequence: ++sequence,
        agentId,
        sessionId,
        taskDepth: state.session.taskDepth,
        toolCallId: callId,
        kind,
        payload: JSON.parse(serialized),
        sha256,
        bytes,
        ...(nativeLineage === undefined ? {} : { nativeLineage }),
      };
      // Reserve identity, count, bytes and the final barrier before any callback
      // can await. Repeated callbacks join the same durable write promise.
      totalBytes += bytes;
      pendingRecords++;
      if (kind === "final" && !schemaRejected) finalReserved = true;
      const write = writeTail.then(async () => {
        check();
        const response = await input.onRecord(result);
        check();
        if (response !== undefined) {
          boundedJson(response, 1_048_576);
          responses.set(result.sequence, response);
        }
        if (kind === "evidence" && state.session !== main) acknowledgeChildRecord(result, response, state.session);
        if (kind === "evidence") lineage?.evidence(state.session, result.sequence);
        if (kind === "evidence" && state.session !== main) {
          const resourceRunId = state.session.agent.activeResourceRunId;
          const run = resourceRunId === undefined ? undefined : state.runs.get(resourceRunId);
          if (!run) throw new Error("Native evidence has no captured resource ownership");
          run.evidenceCount++;
        }
        if (kind === "final") {
          if (input.submissionProtocol) {
            if (!isObject(response) || !["accepted", "revision_required"].includes(String(response.status)))
              throw new Error("Host final validation response is unavailable");
            if (schemaRejected && response.status !== "revision_required")
              throw new Error("Host accepted a native schema-rejected submission");
            if (response.status === "revision_required") {
              rejectedFinals.add(key);
              finalReserved = false;
              if (
                Array.isArray(response.errors) &&
                response.errors.some((entry) => isObject(entry) && entry.code === "citation_invalid")
              )
                nextFreshCapability = Object.freeze({ version: 1, role: "investigation" });
            } else final = result;
          } else final = result;
          if (final && !finalCompletionTimer) {
            finalCompletionTimer = setTimeout(
              () => {
                const root = main && sessions.get(main.sessionManager.getSessionId());
                const rootTerminals = [...(root?.runs.values() ?? [])].filter(
                  (run) => run.terminal !== undefined,
                ).length;
                fail(
                  new Error(
                    `Final native completion timeout (toolEnded=${finalToolEnded}, abortSettled=${finalAbortSettled}, rootTerminals=${rootTerminals}, sessions=${sessions.size}, childFences=${childCompletionFences.size})`,
                  ),
                );
              },
              Math.min(finalCompletionTimeoutMs, Math.max(1, input.deadlineMs - Date.now())),
            );
          }
        }
        return result;
      });
      records.set(key, { record: result, write });
      writeTail = write.then(
        () => {
          pendingRecords--;
        },
        (error) => {
          pendingRecords--;
          // A rejected control request is a recoverable host response, not a
          // durable protocol failure. Remove its provisional reservation so a
          // duplicate permit cannot poison the later valid control/final path.
          if (kind === "control") {
            if (records.get(key)?.write === write) {
              records.delete(key);
              totalBytes -= bytes;
            }
            return;
          }
          fail(error);
        },
      );
      return await write;
    } catch (error) {
      if (kind === "control" || error instanceof CitationInvalidError) throw error;
      throw fail(error);
    }
  };
  const active = {
    capture,
    record,
    response: (id: number) => responses.get(id),
    ...(input.onInspect === undefined
      ? {}
      : {
          inspect: async (request: FrozenReviewInspection) => {
            const result = validateInspectionResult(request, await abortable(input.onInspect!(request), abort.signal));
            citationValidator.bindManifest(result.manifestDigest);
            return result;
          },
        }),
    ...(input.evidencePayloadSchema === undefined ? {} : { evidenceSchema: input.evidencePayloadSchema }),
  };
  activeBootstrap = active;
  try {
    // Reserve the process before any awaited SDK/resource startup.
    if (
      !isObject(input) ||
      typeof input.onRecord !== "function" ||
      (input.onReady !== undefined && typeof input.onReady !== "function") ||
      (input.onRootToolProgress !== undefined && typeof input.onRootToolProgress !== "function") ||
      (input.onInspect !== undefined && typeof input.onInspect !== "function") ||
      (input.signal !== undefined && !(input.signal instanceof AbortSignal))
    ) {
      throw new Error("Invalid analysis bootstrap callbacks");
    }
    const { onRecord, onReady, onRootToolProgress, onInspect, signal, ...wire } = input;
    input = {
      ...parseBootstrap(wire),
      onRecord,
      ...(onReady === undefined ? {} : { onReady }),
      ...(onRootToolProgress === undefined ? {} : { onRootToolProgress }),
      ...(onInspect === undefined ? {} : { onInspect }),
      ...(signal === undefined ? {} : { signal }),
    };
    if (process.cwd() !== input.cwd) throw new Error("Analysis process cwd must match its SDK corpus cwd");
    if (input.deadlineMs <= Date.now()) throw new Error("Review deadline expired");
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "PARANG_GITHUB_USER_TOKEN"]) {
      if (process.env[name]) throw new Error("Publisher credentials must not enter the analysis process");
    }
    externalSignal = signal;
    externalSignal?.addEventListener("abort", cancel, { once: true });
    abort.signal.addEventListener("abort", onAbort, { once: true });
    if (externalSignal?.aborted) cancel();
    const armDeadline = () => {
      const remaining = input.deadlineMs - Date.now();
      if (remaining <= 0) abort.abort(new Error("Review deadline expired"));
      else deadline = setTimeout(armDeadline, Math.min(remaining, 2_147_483_647));
    };
    armDeadline();
    check();
    unsubscribers.push(
      agents.onChange((event) => {
        try {
          if (event.ref.session) observe(event.ref.session);
          if (event.type === "registered" && (finalReserved || closing))
            throw new Error("Native work registered after final submission");
          if (event.type === "removed" && !event.ref.session)
            throw new Error("Native work disappeared without a captured session");
          if (event.type === "removed" && event.ref.session) lineage?.removed(event.ref.id, event.ref.session);
        } catch (error) {
          fail(error);
        }
      }),
    );
    // These SDK constructors cannot be cancelled. Retain ownership until they
    // return, including after abort, so newly acquired resources are closed.
    relay = await startReviewModelRelay({ socketPath: input.modelSocketPath });
    check();
    auth = await AuthStorage.create(join(input.agentDir, "analysis-auth.db"));
    check();
    settings = await Settings.loadForScope({ cwd: input.cwd, agentDir: input.agentDir });
    check();
    registry = new ModelRegistry(auth, join(input.agentDir, "models.yml"), settings, {
      agentDir: input.agentDir,
      automaticRefresh: false,
    });
    check();
    settings.override("tools.discoveryMode", "off");
    settings.override("memory.backend", "off");
    settings.override("goal.enabled", false);
    settings.override("skills.enabled", false);
    settings.override("task.enableLsp", false);
    settings.override("task.isolation.mode", "none");
    settings.override("task.maxRuntimeMs", 600_000);
    settings.override("notifications.bellOnComplete", false);
    const byProvider = new Map<string, ReviewAnalysisModel[]>();
    for (const item of input.models) {
      const list = byProvider.get(item.provider) ?? [];
      list.push(item);
      byProvider.set(item.provider, list);
    }
    for (const [provider, catalog] of byProvider) {
      registry.registerProvider(provider, {
        baseUrl: relay.baseUrl,
        apiKey: "review-model-socket-capability",
        transport: "pi-native",
        models: catalog.map(({ model }) => ({
          id: model.id,
          name: model.name,
          api: model.api,
          reasoning: model.reasoning,
          input: [...model.input],
          cost: {
            input: model.cost.input,
            output: model.cost.output,
            cacheRead: model.cost.cacheRead,
            cacheWrite: model.cost.cacheWrite,
          },
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          ...(model.compat?.supportsReasoningEffort === undefined
            ? {}
            : { compat: { supportsReasoningEffort: model.compat.supportsReasoningEffort } }),
          ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
        })),
      });
    }
    const model = registry.find(input.defaultModel.provider, input.defaultModel.id);
    if (!model) throw new Error("Configured default model is outside the analysis catalog");
    const finalTool: CustomTool = {
      name: "submit_review_result",
      label: "Submit review result",
      description:
        "Submit only after all native work and evidence writes settle. No further tools may run afterward. The host alone decides publication.",
      strict: true,
      concurrency: "exclusive",
      parameters: input.finalPayloadSchema
        ? {
            type: "object",
            properties: { payload: input.finalPayloadSchema },
            required: ["payload"],
            additionalProperties: false,
          }
        : recordSchema,
      async execute(callId, params, _onUpdate, context) {
        const result = await record(callId, context.sessionManager.getSessionId(), "final", params);
        return {
          content: [
            {
              type: "text",
              text: input.submissionProtocol
                ? JSON.stringify(responses.get(result.sequence))
                : "Result received provisionally. No GitHub review has been posted.",
            },
          ],
          details: { sequence: result.sequence, sha256: result.sha256, response: responses.get(result.sequence) },
        };
      },
    };
    const permitTool: CustomTool<typeof submissionRequestSchema> = {
      name: "request_review_submission",
      label: "Request submission permit",
      description:
        "Ask the host for a bound submission permit after native work settles. This grants no publication authority.",
      parameters: submissionRequestSchema,
      strict: true,
      concurrency: "exclusive",
      async execute(callId, params, _onUpdate, context) {
        if (params.payload.kind === "replay_recovery") {
          const key = JSON.stringify([context.sessionManager.getSessionId(), callId]);
          const response = replayRecoveryResponses.get(key);
          replayRecoveryResponses.delete(key);
          if (response === undefined) throw new Error("Replay recovery is unavailable");
          return { content: [{ type: "text", text: response }], details: { replayRecovery: true } };
        }
        const result = await record(callId, context.sessionManager.getSessionId(), "control", params);
        const response = responses.get(result.sequence);
        if (response === undefined) throw new Error("Host submission permit is unavailable");
        issuedControlKinds.add(params.payload.kind);
        return { content: [{ type: "text", text: JSON.stringify(response) }], details: response };
      },
    };
    sessionManager = SessionManager.create(input.cwd, SessionManager.explicitDestination(input.sessionsDir));
    const created = await createAgentSession({
      cwd: input.cwd,
      agentDir: input.agentDir,
      authStorage: auth,
      modelRegistry: registry,
      model,
      settings,
      agentRegistry: agents,
      sessionManager,
      spawns: "executor,architect,planner,critic",
      toolNames: [
        "read",
        "search",
        "find",
        "task",
        "subagent",
        "irc",
        "submit_review_result",
        ...(input.submissionProtocol ? ["request_review_submission"] : []),
      ],
      discoverableToolAllowedNames: ["read", "search", "find", "task", "subagent", "irc"],

      customTools: [finalTool, ...(input.submissionProtocol ? [permitTool] : [])],
      systemPrompt: [...input.systemPrompt],
      contextFiles: [],
      skills: [],
      rules: [],
      promptTemplates: [],
      slashCommands: [],
      extensions: [],
      disableExtensionDiscovery: true,
      enableMcpAutoload: false,
      enableLsp: false,

      skipPythonPreflight: true,
      notificationHostModeSupported: false,
      sdkHostModeSupported: false,
    });
    main = created.session;
    taskManager = (created as typeof created & { asyncJobManager?: AsyncJobManager }).asyncJobManager;
    if (!taskManager) throw new Error("Native task manager was not bound to the created session");
    lineage = new ReviewNativeLineage(
      main,
      (session) => sessions.get(session.sessionManager.getSessionId())?.runs ?? new Map(),
      boundedJson,
      (work) => boundedWait(work, cleanupTimeoutMs, "Native disposal proof timed out"),
      fail,
    );
    captureSessions();
    observe(main);
    check();
    if (!main.getActiveToolNames().includes("record_review_evidence"))
      throw new Error("Trusted evidence plugin was not activated");
    if (
      input.childCompletionProjectionVersion === 1 &&
      input.evidencePayloadSchema &&
      !main.getActiveToolNames().includes("inspect_review_corpus")
    )
      throw new Error("Trusted source inspector was not activated");
    if (input.preset && !(await main.activateModelProfileForControl(input.preset)))
      throw new Error("Review model profile could not be activated");
    observe(main).validateTools(true);
    check();
    const rootAgentId = main.getAgentId();
    if (!rootAgentId) throw new Error("Native root identity is unavailable");
    await input.onReady?.({ agentId: rootAgentId, sessionId: main.sessionManager.getSessionId() });
    check();
    unsubscribers.push(
      created.eventBus.on(TASK_SUBAGENT_PROVENANCE_CHANNEL, (value) => {
        try {
          if (!isTaskSubagentProvenanceEvent(value)) throw new Error("Invalid native task provenance event");
          const provenance = value;
          if (input.childCompletionProjectionVersion === 1 && provenance.kind === "allocated") {
            const taskKey = JSON.stringify([provenance.allocation.ownerSessionId, provenance.allocation.toolCallId]);
            const envelope = pendingV1TaskDispatches.get(taskKey);
            const owner = sessions.get(provenance.allocation.ownerSessionId);
            const taskToolStarted = owner?.tools.get(provenance.allocation.toolCallId) === "task";
            const allocationFacts = JSON.stringify({
              envelopePresent: envelope !== undefined,
              envelopeReplayParentPresent: envelope?.replayFailedAttemptId !== undefined,
              allocationMarkerPresent: provenance.allocation.replayOfFailedSubagentId !== undefined,
              taskToolStarted,
            });
            if (allocatedV1TaskDispatches.has(taskKey))
              throw new Error(`Duplicate native v1 task allocation provenance envelope: ${allocationFacts}`);
            if (!envelope)
              throw new Error(
                `Native v1 task allocation provenance lacks a validated dispatch envelope: ${allocationFacts}`,
              );
            if (!owner || !taskToolStarted)
              throw new Error(
                `Native v1 task allocation provenance arrived before TaskTool execution started: ${allocationFacts}`,
              );
            lineage!.dispatchAllocated(owner.session, provenance, envelope, taskToolStarted);
            installHostPhase(
              { jobId: provenance.allocation.jobId, generation: provenance.allocation.jobGeneration },
              envelope.childRecordCapability,
            );
            pendingV1TaskDispatches.delete(taskKey);
            allocatedV1TaskDispatches.add(taskKey);
          } else {
            lineage!.provenance(provenance);
          }
          if (input.childCompletionProjectionVersion === 1 && provenance.kind === "job_terminal") {
            const phase = hostPhaseRecords.get(
              JSON.stringify([provenance.allocation.jobId, provenance.allocation.jobGeneration]),
            );
            if (!phase) throw new Error("Native task terminal lacks an allocated host phase");
            if (provenance.terminalStatus === "failed") phase.state = "failed";
          }
          if (provenance.kind === "agent_start") {
            if (!provenance.childSessionId || !provenance.resourceRunId)
              throw new Error("Native provenance lifecycle session is unavailable");
            const started = provenanceStartedRuns.get(provenance.childSessionId) ?? [];
            if (started.includes(provenance.resourceRunId))
              throw new Error("Native provenance resource run was duplicated");
            started.push(provenance.resourceRunId);
            provenanceStartedRuns.set(provenance.childSessionId, started);
          } else if (provenance.kind === "agent_end") {
            if (!provenance.childSessionId || !provenance.resourceRunId)
              throw new Error("Native provenance terminal lacks lifecycle tuple");
            // The host session subscriber may receive agent_end before the SDK
            // TaskTool forwards its matching immutable lifecycle event. Do not
            // leave that already-consumed run queued for the next reminder turn.
            if (sessions.get(provenance.childSessionId)?.runs.get(provenance.resourceRunId)?.terminal === undefined) {
              const terminal = provenanceTerminalRuns.get(provenance.childSessionId) ?? [];
              terminal.push(provenance.resourceRunId);
              provenanceTerminalRuns.set(provenance.childSessionId, terminal);
            }
          }
          for (const key of dispatchGuards.keys()) reconcileDispatchGuard(key);
          for (const fence of childCompletionFences.values()) reconcileChildFence(fence);
        } catch (error) {
          fail(error);
        }
      }),
    );
    try {
      await abortable(
        main.prompt(input.prompt, { expandPromptTemplates: false, preflightSignal: abort.signal }),
        abort.signal,
      );
    } catch (error) {
      // The final tool deliberately aborts the root only after durable host
      // acknowledgement. Some pi-native sessions reject the originating
      // prompt while unwinding that intentional abort; it is not analysis
      // cancellation once the exact final record has been acknowledged.
      if (!final || !finalStop) throw error;
    }
    if (finalStop) {
      try {
        await abortable(finalStop, abort.signal);
      } catch (error) {
        if (!final) throw error;
      }
    }
    while (true) {
      check();
      captureSessions();
      await abortable(rootContinuationDrain, abort.signal);
      const snapshot = [...sessions.values()];
      await abortable(Promise.all(snapshot.map(({ session }) => session.waitForIdle())), abort.signal);
      await abortable(writeTail, abort.signal);
      await abortable(
        Promise.all(snapshot.flatMap((state) => [...state.runs.values()].map((run) => run.settlement))),
        abort.signal,
      );
      check();
      if (
        snapshot.length === sessions.size &&
        !snapshot.some((state) => hasQueuedWork(state)) &&
        agents.list().every((ref) => ref.session === main)
      ) {
        // A successful TaskTool return is not an allocation receipt. Keep the
        // root lifecycle open while the exact dispatch fences reconcile, even
        // when the manager has no further change notification to deliver.
        if (dispatchGuards.size > 0) {
          await abortable(new Promise<void>((resolve) => setTimeout(resolve, taskDescriptorReconcileMs)), abort.signal);
          continue;
        }
        await abortable(lineage.waitForCleanup(), abort.signal);
        lineage.receipt();
        for (const state of snapshot) {
          requireTerminal(state);
          if (state.tools.size > 0) throw new Error("Native tool execution lacks a terminal callback");
        }
        break;
      }
      await abortable(new Promise<void>((resolve) => setTimeout(resolve, 10)), abort.signal);
    }
    if (!final) throw new Error("Analysis ended without a final structured result");
    const nativeLineage = lineage.receipt();
    completion = {
      runId: input.runId,
      final,
      sessionIds: [...sessions.keys()],
      recordCount: records.size,
      nativeLineage,
    };
  } catch (error) {
    failure = protocolFailure ?? (error instanceof Error ? error : new Error("Analysis failed"));
  } finally {
    closing = true;
    for (const key of dispatchGuards.keys()) clearDispatchGuard(key);
    for (const fence of childCompletionFences.values()) closeChildFence(fence, "closed");
    const cleanup = async (name: string, close: () => void | Promise<void>) => {
      try {
        await boundedWait(Promise.resolve().then(close), cleanupTimeoutMs, `${name} cleanup timed out`);
      } catch (error) {
        cleanupErrors.push(new Error(`${name} cleanup failed: ${diagnostic(error)}`));
      }
    };
    try {
      await cleanup("Native capture", async () => {
        captureSessions();
      });
      if (failure || abort.signal.aborted) onAbort();
      await cleanup("Native cancellation", async () => {
        await Promise.all(cancellations.values());
      });
      // Await every captured session's real dispose promise, even when SDK
      // isDisposed was set early or the native task owner swallowed its error.
      const disposed = new Set<SdkSession>();
      while (true) {
        await cleanup("Native capture", async () => {
          captureSessions();
        });
        const remaining = [...sessions.values()].filter((state) => !disposed.has(state.session));
        if (remaining.length === 0) break;
        await Promise.all(
          remaining.map(async ({ session }) => {
            disposed.add(session);
            await cleanup("Native session", () => session.dispose());
          }),
        );
      }
      if (completion && !protocolFailure && !abort.signal.aborted) {
        await cleanup("Native terminal settlement", async () => {
          for (const state of sessions.values()) {
            for (const [id, run] of state.runs) {
              const proof = await state.session.agent.resourceLedger.waitForSettlement(id, { graceMs: 0 });
              run.proof = proof;
              if (proof.status !== "settled") throw new Error(`Native disposal left an unfenced run: ${proof.reason}`);
            }
          }
          for (const state of sessions.values()) requireTerminal(state);
        });
      }
    } catch (error) {
      cleanupErrors.push(new Error(`Native cleanup failed: ${diagnostic(error)}`));
    } finally {
      await cleanup("Review records", () => writeTail);
      await cleanup("Session manager", async () => {
        await sessionManager?.close();
      });
      await cleanup("Model registry", async () => {
        await registry?.dispose();
      });
      await cleanup("Authentication", () => {
        auth?.close();
      });
      await cleanup("Settings", async () => {
        await settings?.close();
      });
      await cleanup("Model relay", async () => {
        await relay?.stop();
      });
      for (const unsubscribe of unsubscribers) {
        try {
          unsubscribe();
        } catch (error) {
          cleanupErrors.push(new Error(`Native unsubscribe failed: ${diagnostic(error)}`));
        }
      }
      clearTimeout(deadline);
      clearTimeout(finalCompletionTimer);
      for (const fence of childCompletionFences.values()) {
        closeChildFence(fence, "closed");
      }
      childCompletionFences.clear();
      externalSignal?.removeEventListener("abort", cancel);
      abort.signal.removeEventListener("abort", onAbort);
      if (activeBootstrap === active) activeBootstrap = undefined;
    }
  }
  failure = protocolFailure ?? failure;
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      failure ? [failure, ...cleanupErrors] : cleanupErrors,
      `${failure ? `${diagnostic(failure)}; ` : ""}Analysis cleanup failed: ${diagnostic(cleanupErrors[0])}`,
    );
  }
  if (failure) throw failure;
  abort.signal.throwIfAborted();
  if (input.deadlineMs <= Date.now()) throw new Error("Review deadline expired");
  if (!completion) throw new Error("Analysis has no completion receipt");
  return completion;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTaskSubagentProvenanceEvent(value: unknown): value is TaskSubagentProvenanceEventV1 {
  if (!isObject(value) || value.version !== 1 || !isObject(value.allocation)) return false;
  const allocation = value.allocation;
  return (
    (value.kind === "allocated" ||
      value.kind === "agent_start" ||
      value.kind === "turn_start" ||
      value.kind === "turn_end" ||
      value.kind === "agent_end" ||
      value.kind === "runtime_limit" ||
      value.kind === "job_terminal") &&
    allocation.version === 1 &&
    typeof allocation.ownerSessionId === "string" &&
    typeof allocation.ownerId === "string" &&
    typeof allocation.toolCallId === "string" &&
    typeof allocation.subagentId === "string" &&
    typeof allocation.jobId === "string" &&
    typeof allocation.jobGeneration === "string" &&
    (allocation.replayOfFailedSubagentId === undefined || typeof allocation.replayOfFailedSubagentId === "string") &&
    (value.childSessionId === undefined || typeof value.childSessionId === "string") &&
    (value.resourceRunId === undefined || typeof value.resourceRunId === "string") &&
    (value.terminalStatus === undefined ||
      value.terminalStatus === "completed" ||
      value.terminalStatus === "failed" ||
      value.terminalStatus === "cancelled" ||
      value.terminalStatus === "paused")
  );
}

/** Dedicated-process IPC entry; no publisher imports, tokens, or filesystem commands. */
async function runEntrypoint(): Promise<void> {
  if (process.argv[2] !== "--child" || typeof process.send !== "function" || typeof process.disconnect !== "function") {
    throw new Error("Analysis bootstrap requires a host-owned IPC child process");
  }
  const abort = new AbortController();
  const acknowledgements = new Map<number, { resolve(response: unknown): void; reject(error: Error): void }>();
  const inspections = new Map<
    number,
    {
      request: FrozenReviewInspection;
      resolve(result: FrozenReviewInspectionResult): void;
      reject(error: Error): void;
    }
  >();
  let inspectionSequence = 0;
  let rootProgress = Promise.resolve();
  const readyAck = Promise.withResolvers<void>();
  void readyAck.promise.catch(() => {});
  let started = false;
  let bootResolve!: (input: BootstrapWire) => void;
  let bootReject!: (error: Error) => void;
  const boot = new Promise<BootstrapWire>((resolve, reject) => {
    bootResolve = resolve;
    bootReject = reject;
  });
  const rejectOutstanding = (error: Error) => {
    for (const entry of acknowledgements.values()) entry.reject(error);
    acknowledgements.clear();
    for (const entry of inspections.values()) entry.reject(error);
    inspections.clear();
  };
  const stop = (error: Error) => {
    process.exitCode = 1;
    abort.abort(error);
    bootReject(error);
    readyAck.reject(error);
    rejectOutstanding(error);
  };
  const disconnected = () => stop(new Error("Analysis host disconnected"));
  const processError = (error: Error) => stop(error);
  const bootTimer = setTimeout(() => stop(new Error("Analysis bootstrap timed out")), 10_000);
  const messageReceived = (message: unknown) => {
    try {
      if (!isObject(message)) throw new Error("Invalid analysis IPC frame");
      if (message.type === "ready_ack" && started && Object.keys(message).length === 1) {
        readyAck.resolve();
        return;
      }
      if (message.type === "abort") {
        stop(new Error("Analysis aborted by host"));
        return;
      }
      if (message.type === "ack") {
        if (
          Object.keys(message).some((key) => key !== "type" && key !== "sequence" && key !== "response") ||
          typeof message.sequence !== "number" ||
          !Number.isSafeInteger(message.sequence) ||
          message.sequence <= 0
        ) {
          throw new Error("Invalid analysis record acknowledgement");
        }
        const ack = acknowledgements.get(message.sequence);
        if (!ack) throw new Error("Unknown analysis record acknowledgement");
        acknowledgements.delete(message.sequence);
        if (message.response !== undefined) boundedJson(message.response, 1_048_576);
        ack.resolve(message.response);
        return;
      }
      if (message.type === "inspection_ack") {
        if (
          Object.keys(message).length !== 3 ||
          !Object.hasOwn(message, "id") ||
          !Object.hasOwn(message, "result") ||
          !Number.isSafeInteger(message.id) ||
          (message.id as number) <= 0 ||
          (message.id as number) > inspectionSequence
        )
          throw new Error("Invalid inspection acknowledgement");
        const inspection = inspections.get(message.id as number);
        if (!inspection) throw new Error("Unknown or duplicate inspection acknowledgement");
        const result = validateInspectionResult(inspection.request, message.result);
        inspections.delete(message.id as number);
        inspection.resolve(result);
        return;
      }
      if (message.type === "inspection_rejected") {
        if (
          Object.keys(message).length !== 3 ||
          !Object.hasOwn(message, "id") ||
          !Object.hasOwn(message, "code") ||
          !Number.isSafeInteger(message.id) ||
          (message.id as number) <= 0 ||
          (message.id as number) > inspectionSequence ||
          typeof message.code !== "string" ||
          !frozenInspectionUsageCodes.includes(message.code as FrozenInspectionUsageCode)
        )
          throw new Error("Invalid inspection rejection");
        const inspection = inspections.get(message.id as number);
        if (!inspection) throw new Error("Unknown or duplicate inspection rejection");
        inspections.delete(message.id as number);
        inspection.reject(new FrozenReviewInspectionUsageError(message.code as FrozenInspectionUsageCode));
        return;
      }
      if (message.type !== "boot" || started || Object.keys(message).some((key) => key !== "type" && key !== "input")) {
        throw new Error("Unexpected analysis IPC frame");
      }
      const input = parseBootstrap(message.input);
      started = true;
      clearTimeout(bootTimer);
      bootResolve(input);
    } catch (error) {
      stop(error instanceof Error ? error : new Error("Invalid analysis IPC frame"));
    }
  };
  const send = (frame: object) =>
    boundedWait(
      new Promise<void>((resolve, reject) => {
        if (!process.connected) {
          reject(new Error("Analysis host disconnected"));
          return;
        }
        try {
          process.send!(frame, (error) => (error ? reject(error) : resolve()));
        } catch (error) {
          reject(error);
        }
      }),
      cleanupTimeoutMs,
      "Analysis IPC send timed out",
    );
  const sendRootToolProgress = (): Promise<void> => {
    const delivery = rootProgress.then(() => send({ type: "root_tool_progress" }));
    rootProgress = delivery.catch((error: unknown) => {
      stop(error instanceof Error ? error : new Error("Analysis root progress delivery failed"));
    });
    return delivery;
  };
  const rejectedV1TaskDispatch = (error: unknown): V1TaskDispatchRejection | undefined => {
    if (error instanceof V1TaskDispatchRejectedError) return error.rejection;
    if (error instanceof AggregateError) {
      for (const nested of error.errors) {
        const rejection = rejectedV1TaskDispatch(nested);
        if (rejection) return rejection;
      }
    }
    return undefined;
  };
  process.on("disconnect", disconnected);
  process.on("error", processError);
  process.on("message", messageReceived);
  try {
    const input = await boot;
    abort.signal.throwIfAborted();
    const result = await runReviewAnalysisChild({
      ...input,
      signal: abort.signal,
      onReady: async (root) => {
        await send({ type: "ready", runId: input.runId, root });
        await boundedWait(
          readyAck.promise,
          Math.min(10_000, input.deadlineMs - Date.now()),
          "Host root acknowledgement timed out",
        );
      },
      onRootToolProgress: sendRootToolProgress,
      onInspect: async (request) => {
        abort.signal.throwIfAborted();
        if (inspectionSequence >= 1_024) throw new Error("Analysis inspection request limit exceeded");
        boundedJson(request, 1_024);
        const id = ++inspectionSequence;
        const receipt = new Promise<FrozenReviewInspectionResult>((resolve, reject) => {
          inspections.set(id, { request, resolve, reject });
        });
        const timeout = setTimeout(
          () => stop(new Error("Analysis inspection acknowledgement timed out")),
          Math.max(1, Math.min(120_000, input.deadlineMs - Date.now())),
        );
        try {
          const [result] = await Promise.all([receipt, send({ type: "inspect_request", id, request })]);
          abort.signal.throwIfAborted();
          return result;
        } catch (error) {
          if (error instanceof FrozenReviewInspectionUsageError) throw error;
          stop(error instanceof Error ? error : new Error("Analysis inspection delivery failed"));
          throw error;
        } finally {
          clearTimeout(timeout);
          inspections.delete(id);
        }
      },
      onRecord: async (record) => {
        abort.signal.throwIfAborted();
        if (acknowledgements.has(record.sequence)) throw new Error("Duplicate pending record acknowledgement");
        const receipt = new Promise<unknown>((resolve, reject) => {
          acknowledgements.set(record.sequence, { resolve, reject });
        });
        // Final ACK verifies frozen citations, including the complete object
        // closure on every bounded page. Evidence/control writes remain short.
        const timeout = setTimeout(
          () => stop(new Error("Analysis record acknowledgement timed out")),
          Math.max(1, Math.min(record.kind === "final" ? 900_000 : 10_000, input.deadlineMs - Date.now())),
        );
        try {
          // Attach both rejection handlers before IPC can disconnect or throw.
          const [response] = await Promise.all([receipt, send({ type: "record", record })]);
          return response;
        } catch (error) {
          stop(error instanceof Error ? error : new Error("Analysis record delivery failed"));
          throw error;
        } finally {
          clearTimeout(timeout);
          acknowledgements.delete(record.sequence);
        }
      },
    });
    abort.signal.throwIfAborted();
    await rootProgress;
    abort.signal.throwIfAborted();
    if (inspections.size !== 0) throw new Error("Analysis inspection requests remain outstanding");
    await send({ type: "complete", result });
  } catch (error) {
    stop(error instanceof Error ? error : new Error("Analysis failed"));
    if (process.connected) {
      try {
        const rejection = rejectedV1TaskDispatch(error);
        await send(
          rejection === undefined
            ? { type: "failed", reason: diagnostic(error) }
            : { type: "failed", failure: rejection },
        );
      } catch {
        process.exitCode = 1;
      }
    }
  } finally {
    clearTimeout(bootTimer);
    await rootProgress;
    rejectOutstanding(new Error("Analysis receiver closed"));
    process.removeListener("message", messageReceived);
    process.removeListener("disconnect", disconnected);
    process.removeListener("error", processError);
    if (process.connected) {
      try {
        process.disconnect!();
      } catch {
        process.exitCode = 1;
      }
    }
  }
  // Failure includes cleanup timeout: leaked SDK handles must not keep this
  // dedicated child alive or turn its provisional record into an approval.
  if (process.exitCode) process.exit(1);
}

// Native plugin loading imports this module during createAgentSession. Do not
// keep its ESM evaluation pending on the very session that must import it.
if (import.meta.main) {
  void runEntrypoint().catch((error) => {
    console.error(diagnostic(error));
    process.exit(1);
  });
}
