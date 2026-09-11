import { createHash } from "node:crypto";
import { getAgentTerminalOwnerContext, isNonDispatchedToolEvent } from "@gajae-code/agent-core";
import { THINKING_CONTROL_MODES, THINKING_EFFORTS, type Model } from "@gajae-code/ai/core";
import { isJsonSchemaValueValid } from "@gajae-code/ai/utils/schema/json-schema-validator";
import { AuthStorage, type CustomTool, ModelRegistry, SessionManager } from "@gajae-code/coding-agent";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { AsyncJobManager, type AsyncJobWaitHandle } from "@gajae-code/coding-agent/async/job-manager";
import { createAgentSession, Settings } from "@gajae-code/coding-agent/sdk";
import { taskSchema } from "@gajae-code/coding-agent/task/types";
import { isAbsolute, join } from "node:path";
import { z } from "zod/v4";
import { startReviewModelRelay } from "./review-model-transport.js";
import { ReviewNativeLineage, type NativeLineageReceipt, type NativeRunObservation } from "./review-native-lineage.js";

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
  readonly evidencePayloadSchema?: Record<string, unknown>;
  readonly finalPayloadSchema?: Record<string, unknown>;
  readonly prompt: string;
  readonly systemPrompt: readonly string[];
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  readonly onReady?: (root: { agentId: string; sessionId: string }) => Promise<void>;
  readonly onRecord: (record: ReviewAnalysisRecord) => Promise<unknown>;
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

type SdkSession = Awaited<ReturnType<typeof createAgentSession>>["session"];
type ToolApi = import("@gajae-code/coding-agent").CustomToolAPI;
type BootstrapWire = Omit<ReviewAnalysisBootstrap, "onRecord" | "onReady" | "signal">;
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
      readonly evidenceSchema?: Record<string, unknown>;
    }
  | undefined;

const maxRecordBytes = 8 * 1_024 * 1_024;
const maxRunBytes = 64 * 1_024 * 1_024;
const maxRecords = 8_192;
const cleanupTimeoutMs = 30_000;
const taskDescriptorTimeoutMs = 120_000;
const maxChildInspectionCalls = 96;
const maxRootContinuationTurns = 4;
const childCompletionTimeoutMs = 60_000;
const rootAwaitTimeoutMs = 180_000;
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

/** Only protocol facts cross the native model-failure boundary. */
function modelFailureDiagnostic(value: unknown): string {
  if (!isObject(value)) return "Native model failed";
  const code =
    typeof value.errorCode === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value.errorCode)
      ? value.errorCode
      : undefined;
  const status =
    typeof value.errorStatus === "number" && Number.isSafeInteger(value.errorStatus) && value.errorStatus >= 100 && value.errorStatus <= 599
      ? value.errorStatus
      : undefined;
  const transport = isObject(value.transportFailure) ? value.transportFailure : undefined;
  const category =
    typeof transport?.providerCode === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(transport.providerCode)
      ? transport.providerCode
      : undefined;
  const relay = relayFailureDiagnostic(value);
  if (relay !== undefined) return `Native model failed (${relay})`;
  if (category !== undefined && status !== undefined) return `Native model failed (transport ${category}, HTTP ${status})`;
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
    isObject(value) && typeof value.status === "number" && Number.isSafeInteger(value.status) && value.status >= 100 && value.status <= 599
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
  const code =
    isObject(value) && typeof value.code === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value.code)
      ? value.code
      : undefined;
  if (code !== undefined) return `native_${code}`;
  const message = isObject(value) && typeof value.message === "string" ? value.message : "";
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
    description: "Persist concrete review evidence with runtime-owned agent identity. This does not publish a review.",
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
      const record = await active.record(callId, context.sessionManager.getSessionId(), "evidence", params);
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
  const rejectedFinals = new Set<string>();
  const schemaRejectedArguments = new Map<string, unknown>();
  const schemaRejectedTasks = new Set<string>();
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
  let lineage: ReviewNativeLineage | undefined;
  let final: ReviewAnalysisRecord | undefined;
  let finalReserved = false;
  let finalStop: Promise<void> | undefined;
  let sequence = 0;
  let nativeRunCount = 0;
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
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let taskDescriptorTimer: ReturnType<typeof setTimeout> | undefined;
  const childCompletionFences = new Map<
    SdkSession,
    { timer: ReturnType<typeof setTimeout>; wait: AsyncJobWaitHandle }
  >();
  let nativeManager: AsyncJobManager | undefined;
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
  const cancelSession = (session: SdkSession) => {
    if (cancellations.has(session)) return;
    const work = Promise.resolve()
      .then(() => session.abort({ timeoutMs: cleanupTimeoutMs }))
      .catch((error) => {
        cleanupErrors.push(new Error(`Native cancellation failed: ${diagnostic(error)}`));
      });
    cancellations.set(session, work);
  };
  const attachChildCompletionFence = (session: SdkSession) => {
    if (session === main || childCompletionFences.has(session)) return;
    const childAgentId = session.getAgentId();
    if (!childAgentId) throw new Error("Native child task has no agent identity");
    const rootAgentId = main?.getAgentId();
    const target = nativeManager?.resolveSubagentWaitTarget(childAgentId, {
      ...(rootAgentId === undefined ? {} : { ownerId: rootAgentId }),
    });
    if (!target) return;
    const wait = nativeManager!.subscribeTerminalWait([target], "all_terminal");
    const timer = setTimeout(() => {
      fail(new Error("Native yielded child task delivery did not settle within bounded interval"));
      if (target.jobId) nativeManager?.cancel(target.jobId);
      cancelSession(session);
    }, childCompletionTimeoutMs);
    childCompletionFences.set(session, { timer, wait });
    void wait.result.then(
      () => {
        const fence = childCompletionFences.get(session);
        if (!fence || fence.wait !== wait) return;
        clearTimeout(fence.timer);
        fence.wait.close();
        childCompletionFences.delete(session);
      },
      (error) => fail(error),
    );
  };
  const onAbort = () => {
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
        if (
          session === main &&
          context.toolCall.name === "subagent" &&
          context.args.action === "await"
        ) {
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
          (context.toolCall.name === "request_review_submission" || context.toolCall.name === "submit_review_result") &&
          hasQueuedWork(state, true)
        ) {
          return {
            block: true,
            reason:
              "A required native task is still running or delivering. Do not request a permit or submit a final result yet; continue only after its actual result is delivered.",
          };
        }
        if (context.toolCall.name === "inspect_review_corpus" && session !== main) {
          const resourceRunId = session.agent.activeResourceRunId;
          const run = resourceRunId === undefined ? undefined : state.runs.get(resourceRunId);
          if (!run) throw new Error("Native inspection has no captured resource ownership");
          if (run.inspectionCount >= maxChildInspectionCalls)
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
            throw new Error(`Evidence arguments lack the required payload wrapper before coercion (raw=${rawKeys}, args=${argsKeys})`);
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
          if (
            !recordSchema.safeParse(raw).success ||
            !isObject(raw) ||
            !isJsonSchemaValueValid(input.finalPayloadSchema, raw.payload) ||
            boundedJson(raw, maxRecordBytes + 32) !== boundedJson(context.args, maxRecordBytes + 32)
          ) {
            schemaRejectedArguments.set(JSON.stringify([sessionId, context.toolCall.id]), raw);
            return {
              block: true,
              reason:
                "Final arguments failed the host-bound schema before coercion; request a host formatting-repair permit.",
            };
          }
        }
        const result = await previousBeforeToolCall?.call(session.agent, context, signal);
        if (result?.block) return result;
        check();
        validateTools(true);
        validateName(context.toolCall.name);
        for (const tool of context.context.tools ?? []) validateName(tool.name);
        if (context.toolCall.name === "task") {
          const task = taskSchema.safeParse(context.args);
          if (
            !task.success ||
            !["executor", "architect", "planner", "critic"].includes(task.data.agent)
          ) {
            schemaRejectedTasks.add(JSON.stringify([sessionId, context.toolCall.id]));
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
            if (!id || state.runs.has(id)) throw new Error("Native run has no unique resource identity");
            if (++nativeRunCount > maxRecords) throw new Error("Native run observation limit exceeded");
            state.runs.set(id, { yielded: false, evidenceCount: 0, inspectionCount: 0, scope: event.scope });
            attachChildCompletionFence(session);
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
            if (event.toolName === "task") {
              if (!lineage) throw new Error("Native task manager is unavailable");
              if (session === main) {
                clearTimeout(taskDescriptorTimer);
                taskDescriptorTimer = setTimeout(
                  () => fail(new Error("Native task descriptor allocation exceeded its bounded interval")),
                  taskDescriptorTimeoutMs,
                );
              }
              lineage.dispatch(session, event.toolCallId, event.args);
            }
            if (event.toolName === "inspect_review_corpus" && session !== main) {
              const resourceRunId = session.agent.activeResourceRunId;
              const run = resourceRunId === undefined ? undefined : state.runs.get(resourceRunId);
              if (!run) throw new Error("Native inspection has no captured resource ownership");
              run.inspectionCount++;
            }
          } else if (event.type === "tool_execution_end") {
            state.tools.delete(event.toolCallId);
            const schemaKey = JSON.stringify([sessionId, event.toolCallId]);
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
              throw new Error("Native review record tool failed validation or execution");
            }
            if (event.toolName === "task" && schemaRejectedTasks.delete(schemaKey)) return;
            if (event.toolName === "task" && event.isError) {
              const text = event.result?.content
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
              if (!results || results.some((result) => !isObject(result) || result.status === "failed" || result.status === "aborted"))
                throw new Error("Native task dispatch was rejected before descriptor allocation");
              try {
                lineage?.endDispatch(session, event.toolCallId);
              } catch (error) {
                const async = isObject(details) && isObject(details.async) ? details.async : undefined;
                const progress = isObject(details) && Array.isArray(details.progress) ? details.progress : [];
                const state = typeof async?.state === "string" ? async.state : "unknown";
                const job = typeof async?.jobId === "string" ? "present" : "absent";
                throw new Error(`${error instanceof Error ? error.message : "Native task provenance failed"} (schedule=${state}, job=${job}, progress=${progress.length})`);
              }
              if (session === main) {
                clearTimeout(taskDescriptorTimer);
                taskDescriptorTimer = undefined;
                for (const observation of sessions.values()) attachChildCompletionFence(observation.session);
              }
            }
            if (event.toolName === "yield" && !event.isError) {
              const details: unknown = event.result?.details;
              const id = session.agent.activeResourceRunId;
              const run = id ? state.runs.get(id) : undefined;
              if (!run || !isObject(details)) throw new Error("Native yield lacks captured run ownership");
              if (details.status === "success") run.yielded = true;
              else if (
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
              finalStop = session.abort();
              void finalStop.catch((error) => {
                if (!final) fail(error);
              });
            }
          } else if (event.type === "agent_failed") {
            const id = session.agent.activeResourceRunId;
            const run = id === undefined ? undefined : state.runs.get(id);
            const stoppedAfterResult = session === main ? run?.submitted : run?.yielded || run?.yieldFailed;
            if (!(stoppedAfterResult && event.error.code === "aborted")) {
              check();
              if (session === main || !lineage || !run || finalReserved || closing || event.error.code === "aborted")
                throw new Error(
                  `Native analysis agent failed (${session.getAgentId()}/${event.error.code}): ${nativeAgentFailureDiagnostic(event.error)}`,
                );
              lineage.failure(session, "agent_failed", id!, event.error.code, event.error.message);
            }
          } else if (event.type === "agent_end") {
            if (event.stopReason === "maintenance" && event.maintenanceOutcome !== "aborted") return;
            const owner = getAgentTerminalOwnerContext(event);
            const matching = [...state.runs].filter(
              ([, run]) => event.scope !== undefined && run.scope === event.scope,
            );
            // AgentSession forwarding may copy terminal events, losing the
            // agent-core WeakMap owner context and scope object identity. A
            // unique still-open run in this exact observed session remains an
            // unambiguous lifecycle correlation; multiple candidates fail
            // closed rather than guessing.
            const open = [...state.runs].filter(([, candidate]) => candidate.terminal === undefined);
            const resourceRunId =
              owner?.resourceRunId ?? (matching.length === 1 ? matching[0]![0] : open.length === 1 ? open[0]![0] : undefined);
            const run = resourceRunId === undefined ? undefined : state.runs.get(resourceRunId);
            if (!resourceRunId || !run || run.terminal !== undefined)
              throw new Error("Native terminal event has no captured resource ownership");
            if (protocolFailure) throw protocolFailure;
            const lastAssistant = [...event.messages].reverse().find((message) => message.role === "assistant");
            if (
              lastAssistant?.role === "assistant" &&
              (lastAssistant.stopReason === "error" ||
                (lastAssistant.stopReason === "aborted" &&
                  !(session === main ? run.submitted : run.yielded || run.yieldFailed)))
            ) {
              check();
              if (session === main || !lineage || finalReserved || closing || lastAssistant.stopReason === "aborted")
                throw new Error(`Native ${session === main ? "root" : "child"} model failed: ${modelFailureDiagnostic(lastAssistant)}`);
              lineage.failure(
                session,
                "model_terminal",
                resourceRunId,
                lastAssistant.stopReason,
                lastAssistant.errorMessage ?? "Native model failed",
              );
            }
            const completed = session === main ? run.submitted === true : run.yielded === true;
            const role = session === main ? "root submission" : "child yield";
            const lifecycle = `stop=${event.stopReason ?? "none"}, yielded=${run.yielded}, inspections=${run.inspectionCount}, evidence=${run.evidenceCount}`;
            if (
              session === main
                ? event.stopReason !== "completed" && event.stopReason !== "cancelled"
                : event.stopReason !== undefined &&
                  event.stopReason !== "completed" &&
                  event.stopReason !== "cancelled" &&
                  event.stopReason !== "maintenance"
            )
              throw new Error(`Native ${role} run ended with an unsupported terminal state`);
            // A child can complete one model turn without yield. TaskExecutor
            // then issues its mandatory yield reminder in a new resource run.
            // Settle this turn but never treat it as successful; final child
            // admission still requires a separately observed successful yield.
            const needsRootContinuation =
              session === main && !completed && event.stopReason === "completed" && rootContinuationTurns < maxRootContinuationTurns;
            if (!completed && !needsRootContinuation && (session === main || event.stopReason !== "completed"))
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
                  if (proof.status !== "settled") fail(new Error(`Native run settlement is unfenced: ${proof.reason}`));
                  else lineage?.settled(session);
                },
                (error) => {
                  fail(error);
                },
              );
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
  const requireTerminal = (state: NativeSessionObservation) => {
    if (
      state.runs.size === 0 ||
      [...state.runs.values()].some((run) => !run.terminal || run.proof?.status !== "settled") ||
      (state.session !== main && ![...state.runs.values()].some((run) => run.yielded || run.yieldFailed))
    ) {
      throw new Error("Native session lacks observed terminal resource settlement");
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
        if (admittedArguments.get(JSON.stringify([sessionId, callId])) !== boundedJson(normalizedParams, maxRecordBytes + 32))
          throw new Error("Native review arguments changed before record admission");
        admittedArguments.delete(JSON.stringify([sessionId, callId]));
      }
      const parsed = recordSchema.safeParse(normalizedParams);
      if (!parsed.success) {
        const keys = isObject(normalizedParams) ? Object.keys(normalizedParams).sort().join(",") : typeof normalizedParams;
        throw new Error(`Invalid review record arguments (keys=${keys})`);
      }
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
      let nativeLineage: NativeLineageReceipt | undefined;
      if (kind === "final" || kind === "control") {
        if (!lineage) throw new Error("Native lineage observer is unavailable");
        nativeLineage = lineage.receipt();
        captureSessions();
        if (pendingRecords > 0 || agents.list().some((ref) => ref.session !== main))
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
            } else final = result;
          } else final = result;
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
          fail(error);
        },
      );
      return await write;
    } catch (error) {
      throw fail(error);
    }
  };
  const active = {
    capture,
    record,
    response: (id: number) => responses.get(id),
    ...(input.evidencePayloadSchema === undefined ? {} : { evidenceSchema: input.evidencePayloadSchema }),
  };
  activeBootstrap = active;
  try {
    // Reserve the process before any awaited SDK/resource startup.
    if (
      !isObject(input) ||
      typeof input.onRecord !== "function" ||
      (input.onReady !== undefined && typeof input.onReady !== "function") ||
      (input.signal !== undefined && !(input.signal instanceof AbortSignal))
    ) {
      throw new Error("Invalid analysis bootstrap callbacks");
    }
    const { onRecord, onReady, signal, ...wire } = input;
    input = {
      ...parseBootstrap(wire),
      onRecord,
      ...(onReady === undefined ? {} : { onReady }),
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
    settings.override("task.maxRuntimeMs", 180_000);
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
    const permitTool: CustomTool<typeof recordSchema> = {
      name: "request_review_submission",
      label: "Request submission permit",
      description:
        "Ask the host for a bound submission permit after native work settles. This grants no publication authority.",
      parameters: recordSchema,
      strict: true,
      concurrency: "exclusive",
      async execute(callId, params, _onUpdate, context) {
        const result = await record(callId, context.sessionManager.getSessionId(), "control", params);
        const response = responses.get(result.sequence);
        if (response === undefined) throw new Error("Host submission permit is unavailable");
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
    // TaskTool captures this exact session-owned manager through ToolSession.
    // Do not reconstruct it through endpoint or process-global registries.
    nativeManager = (created as typeof created & { asyncJobManager?: AsyncJobManager }).asyncJobManager;
    if (!nativeManager) throw new Error("Native task manager is unavailable");
    lineage = new ReviewNativeLineage(
      main,
      nativeManager,
      agents,
      (session) => sessions.get(session.sessionManager.getSessionId())?.runs ?? new Map(),
      boundedJson,
      (work) => boundedWait(work, cleanupTimeoutMs, "Native disposal proof timed out"),
      fail,
    );
    unsubscribers.push(
      nativeManager.onChange(() => {
        try {
          lineage!.refresh();
          for (const observation of sessions.values()) attachChildCompletionFence(observation.session);
        } catch (error) {
          fail(error);
        }
      }),
    );
    captureSessions();
    observe(main);
    check();
    if (!main.getActiveToolNames().includes("record_review_evidence"))
      throw new Error("Trusted evidence plugin was not activated");
    if (input.preset && !(await main.activateModelProfileForControl(input.preset)))
      throw new Error("Review model profile could not be activated");
    observe(main).validateTools(true);
    check();
    const rootAgentId = main.getAgentId();
    if (!rootAgentId) throw new Error("Native root identity is unavailable");
    await input.onReady?.({ agentId: rootAgentId, sessionId: main.sessionManager.getSessionId() });
    check();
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
    clearTimeout(taskDescriptorTimer);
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
            requireTerminal(state);
            for (const [id, run] of state.runs) {
              const proof = await state.session.agent.resourceLedger.waitForSettlement(id, { graceMs: 0 });
              run.proof = proof;
              if (proof.status !== "settled") throw new Error(`Native disposal left an unfenced run: ${proof.reason}`);
            }
          }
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
      for (const fence of childCompletionFences.values()) {
        clearTimeout(fence.timer);
        fence.wait.close();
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

/** Dedicated-process IPC entry; no publisher imports, tokens, or filesystem commands. */
async function runEntrypoint(): Promise<void> {
  if (process.argv[2] !== "--child" || typeof process.send !== "function" || typeof process.disconnect !== "function") {
    throw new Error("Analysis bootstrap requires a host-owned IPC child process");
  }
  const abort = new AbortController();
  const acknowledgements = new Map<number, { resolve(response: unknown): void; reject(error: Error): void }>();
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
      onRecord: async (record) => {
        abort.signal.throwIfAborted();
        if (acknowledgements.has(record.sequence)) throw new Error("Duplicate pending record acknowledgement");
        const receipt = new Promise<unknown>((resolve, reject) => {
          acknowledgements.set(record.sequence, { resolve, reject });
        });
        const timeout = setTimeout(
          () => stop(new Error("Analysis record acknowledgement timed out")),
          Math.max(1, Math.min(10_000, input.deadlineMs - Date.now())),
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
    await send({ type: "complete", result });
  } catch (error) {
    stop(error instanceof Error ? error : new Error("Analysis failed"));
    if (process.connected) {
      try {
        await send({ type: "failed", reason: diagnostic(error) });
      } catch {
        process.exitCode = 1;
      }
    }
  } finally {
    clearTimeout(bootTimer);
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
