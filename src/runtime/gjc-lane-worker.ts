import { readSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { z, type Model } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import {
  createGjcReviewBrokerSessionInit,
  decodeGjcReviewBrokerFrame,
  encodeGjcReviewBrokerFrame,
  sanitizeBrokerText,
  type GjcLaneFailureCategory,
  type GjcReviewBrokerData,
} from "../providers/gjc-review-broker-protocol.js";
import { sha256Hex } from "../contracts/canonical.js";
import { installGjcReviewSeccompFilter } from "../providers/gjc-review-seccomp.js";
import { composeGjcLaneUserPrompt, GJC_LANE_SYSTEM_PROMPT } from "./gjc-lane-prompt.js";
import { classifyLaneTerminalMessage } from "./gjc-lane-diagnostics.js";

const [allocationId, lane, preset, task, protocolSessionId, protocolTaskId, snapshotDigest, generation] = process.argv.slice(2);
if (!allocationId || !task || !preset || !protocolSessionId || !protocolTaskId || !snapshotDigest || !generation || !["A1", "A2", "A3", "A4", "A5"].includes(lane ?? "")) {
  throw new Error("lane worker requires a complete admitted A1-A5 authority binding");
}

const fd = 3;
const fdRetryWait = new Int32Array(new SharedArrayBuffer(4));
function retryNonblocking<T>(operation: () => T): T {
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EAGAIN") throw error;
      Atomics.wait(fdRetryWait, 0, 0, 1);
    }
  }
}
function readFrame(): Uint8Array {
  const header = Buffer.alloc(4);
  for (let offset = 0; offset < header.length;) {
    const count = retryNonblocking(() => readSync(fd, header, offset, header.length - offset, null));
    if (count <= 0) throw new Error("broker closed before a complete frame");
    offset += count;
  }
  const size = header.readUInt32BE(0);
  if (size > 8 * 1024 * 1024) throw new Error("broker frame exceeds cap");
  const frame = Buffer.alloc(4 + size);
  header.copy(frame);
  let offset = 4;
  while (offset < frame.length) {
    const count = retryNonblocking(() => readSync(fd, frame, offset, frame.length - offset, null));
    if (count <= 0) throw new Error("broker closed during frame");
    offset += count;
  }
  return frame;
}
function writeFrame(frame: Uint8Array): void {
  for (let offset = 0; offset < frame.byteLength;) {
    const count = retryNonblocking(() => writeSync(fd, frame, offset, frame.byteLength - offset, null));
    if (count <= 0) throw new Error("broker closed while writing frame");
    offset += count;
  }
}
function sanitizeBrokerValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizeBrokerText(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("lane context contains a non-finite number");
    return value;
  }
  if (value === null || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(sanitizeBrokerValue);
  if (typeof value !== "object") throw new Error("lane context contains a non-JSON value");
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const safeKey = sanitizeBrokerText(key);
    if (Object.hasOwn(result, safeKey)) throw new Error("lane context contains colliding keys after sanitization");
    result[safeKey] = sanitizeBrokerValue(child);
  }
  return result;
}

const challenge = decodeGjcReviewBrokerFrame(readFrame());
if (challenge.type !== "challenge") throw new Error("broker did not begin with challenge");
writeFrame(encodeGjcReviewBrokerFrame({ type: "challenge_response", seq: 1, response: challenge.challenge }));
const system = GJC_LANE_SYSTEM_PROMPT;
const user = composeGjcLaneUserPrompt(task);
const init = createGjcReviewBrokerSessionInit({
  role: lane as "A1" | "A2" | "A3" | "A4" | "A5",
  system,
  user,
  authorityBinding: { allocationId, generation, snapshotDigest },
});
writeFrame(encodeGjcReviewBrokerFrame(init));
const ready = decodeGjcReviewBrokerFrame(readFrame());
if (ready.type !== "session_ready" || ready.role !== lane || ready.promptDigest !== init.promptDigest) throw new Error("broker rejected lane authority");
let factReadSequence = 0;
let modelRequestSequence = 0;
let outboundFrameSequence = 4;
let inboundFrameSequence = 4;
const laneFactTool: AgentTool = {
  name: "parang_lane_fact_read",
  label: "Lane fact read",
  description: "Read one immutable exact-head review fact from the host broker.",
  strict: true,
  parameters: z.object({
    operation: z.enum(["manifest", "read_diff", "read_file", "ci_summary", "pr_metadata"]),
    path: z.string().max(4096).optional(),
    offset: z.number().int().min(0).optional(),
    length: z.number().int().min(1).max(1_000_000).optional(),
  }).strict(),
  intent: "omit",
  async execute(_id, params) {
    const request = params as { operation: string; path?: string; offset?: number; length?: number };
    const ranged = request.operation === "read_diff" || request.operation === "read_file";
    writeFrame(encodeGjcReviewBrokerFrame({ type: "broker_data", seq: outboundFrameSequence++, role: lane as "A1" | "A2" | "A3" | "A4" | "A5", promptDigest: init.promptDigest, payload: {
      type: "fact_read", allocationId, generation, snapshotDigest, protocolSessionId, protocolTaskId, sequence: factReadSequence++, operation: request.operation,
      ...(request.operation !== "read_file" || request.path === undefined ? {} : { path: request.path }),
      ...(ranged ? { offset: request.offset ?? 0, length: request.length ?? 200_000 } : {}),
    } }));
    const response = decodeGjcReviewBrokerFrame(readFrame()) as GjcReviewBrokerData;
    if (response.type !== "broker_data" || response.seq !== inboundFrameSequence++ || response.role !== lane || response.promptDigest !== init.promptDigest) throw new Error("broker response binding mismatch");
    return { content: [{ type: "text" as const, text: JSON.stringify(response.payload) }] };
  },
};

const model: Model = {
  // The low-level loop needs model capabilities for prompt construction only.
  // The FD-3 stream function ignores this placeholder and the host validates
  // the selected preset before dispatching to its resolved model.
  id: preset, name: preset, provider: "parang-broker", api: "openai-completions",
  baseUrl: "http://localhost", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 8_192,
};

type LaneTerminalEvidence = {
  readonly eventType?: string;
  readonly reason?: string;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly errorKind?: string;
  readonly errorStatus?: number;
  readonly rootCause?: string;
  readonly textBytes?: number;
  readonly totalTokens?: number;
};
let terminalEvidence: LaneTerminalEvidence = {};

function boundedEvidence(value: unknown): string {
  let text: string;
  try {
    const encoded = typeof value === "string" ? value : JSON.stringify(value);
    text = sanitizeBrokerText(encoded === undefined ? String(value) : encoded);
  } catch { text = "unencodable terminal stream evidence"; }
  return text.slice(0, 768) || "terminal stream provided no diagnostic text";
}

function isTransientRootCause(message: string, status: number | undefined, kind: string | undefined): boolean {
  if (status !== undefined && (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500)) return true;
  if (kind === "transport" || kind === "timeout" || kind === "rate_limit" || kind === "overloaded") return true;
  return /(?:timeout|timed out|temporar(?:y|ily)|try again|rate.?limit|too many requests|overloaded|connection reset|connection refused|network|econnreset|eai_again|503|502|504)/i.test(message);
}

function boundedTransportCause(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const key of ["kind", "status", "providerCode", "anthropicErrorType", "openaiErrorCode", "requestBytes", "firstEventElapsedMs", "firstEventTimeoutMs", "endpointClass", "retryMaxAttempts"]) {
    const field = source[key];
    if (typeof field === "string" || (typeof field === "number" && Number.isFinite(field))) safe[key] = field;
  }
  return Object.keys(safe).length === 0 ? undefined : boundedEvidence(safe);
}

function laneFailureDiagnostics(error: unknown): { readonly category: GjcLaneFailureCategory; readonly stopReason?: string; readonly lastEventType?: string; readonly rootError?: string; readonly rootCause?: string; readonly retryable?: boolean; readonly evidence: string } {
  const errorText = error instanceof Error ? error.message : String(error);
  const stopReason = terminalEvidence.stopReason ?? terminalEvidence.reason;
  let category: GjcLaneFailureCategory = "transport_error";
  if (stopReason === "error" || stopReason === "aborted" || stopReason === "abort" || terminalEvidence.eventType === "error") category = "assistant_error";
  else if (stopReason === "length" || terminalEvidence.reason === "length") category = "assistant_truncated";
  else if (errorText.includes("no completion artifact") || errorText.includes("no completion text") || errorText.includes("no_completion_text")) category = "no_completion_text";
  else if (errorText.includes("closed schema") || errorText.includes("completion contains") || (terminalEvidence.eventType === "done" && (errorText.includes("JSON") || errorText.includes("Unexpected")))) category = "completion_schema";
  const rootError = terminalEvidence.errorMessage ?? errorText;
  const rootCause = terminalEvidence.rootCause;
  const retryable = isTransientRootCause(rootError, terminalEvidence.errorStatus, terminalEvidence.errorKind);
  const evidence = boundedEvidence({ error: errorText, rootError, rootCause, stream: terminalEvidence });
  return {
    category,
    ...(stopReason === undefined ? {} : { stopReason: boundedEvidence(stopReason) }),
    ...(terminalEvidence.eventType === undefined ? {} : { lastEventType: boundedEvidence(terminalEvidence.eventType) }),
    ...(rootError.length === 0 ? {} : { rootError: boundedEvidence(rootError) }),
    ...(rootCause === undefined ? {} : { rootCause: boundedEvidence(rootCause) }),
    retryable,
    evidence,
  };
}

const agentRun = new Agent({
  initialState: { systemPrompt: [system], model, tools: [laneFactTool] },
  streamFn: async (_model, context, options) => {
    const requestId = modelRequestSequence++;
    let brokerContext: Record<string, unknown>;
    try {
      const scrubbedContext = sanitizeBrokerValue(context);
      brokerContext = JSON.parse(JSON.stringify(scrubbedContext)) as Record<string, unknown>;
    } catch (error) {
      throw new Error(sanitizeBrokerText(error instanceof Error ? error.message : String(error)) || "lane context is not JSON data");
    }
    brokerContext.tools = [{
      name: "parang_lane_fact_read",
      description: "Read one immutable exact-head review fact from the host broker.",
      parameters: {
        type: "object",
        properties: {
          operation: { type: "string", enum: ["manifest", "read_diff", "read_file", "ci_summary", "pr_metadata"] },
          path: { type: "string", maxLength: 4096 },
          offset: { type: "integer", minimum: 0 },
          length: { type: "integer", minimum: 1, maximum: 1_000_000 },
        },
        required: ["operation"],
        additionalProperties: false,
      },
    }];
    const stream = new AssistantMessageEventStream(() => {
      writeFrame(encodeGjcReviewBrokerFrame({ type: "broker_data", seq: outboundFrameSequence++, role: lane as "A1" | "A2" | "A3" | "A4" | "A5", promptDigest: init.promptDigest, payload: {
        type: "model_cancel", allocationId, generation, snapshotDigest, protocolSessionId, protocolTaskId, requestId,
      } }));
    });
    writeFrame(encodeGjcReviewBrokerFrame({ type: "broker_data", seq: outboundFrameSequence++, role: lane as "A1" | "A2" | "A3" | "A4" | "A5", promptDigest: init.promptDigest, payload: {
      type: "model_request", allocationId, generation, snapshotDigest, protocolSessionId, protocolTaskId, requestId,
      // The host accepts only the controller-resolved preset; neither a model
      // selector nor credentials are part of the lane authority.
      context: brokerContext as import("../contracts/canonical.js").JsonValue,
      maxTokens: Math.min(options?.maxTokens ?? 8_192, 8_192),
    } }));
    void (async () => {
      try {
        for (;;) {
          const response = decodeGjcReviewBrokerFrame(readFrame()) as GjcReviewBrokerData;
          if (response.type !== "broker_data" || response.seq !== inboundFrameSequence++ || response.role !== lane || response.promptDigest !== init.promptDigest) throw new Error("broker model response binding mismatch");
          const payload = response.payload as Record<string, unknown>;
          if (payload.type !== "model_event" || payload.allocationId !== allocationId || payload.generation !== generation || payload.snapshotDigest !== snapshotDigest ||
            payload.protocolSessionId !== protocolSessionId || payload.protocolTaskId !== protocolTaskId || payload.requestId !== requestId ||
            payload.event === null || typeof payload.event !== "object") throw new Error("broker model event is foreign or malformed");
          const event = payload.event as Parameters<typeof stream.push>[0];
          const eventRecord = event as unknown as Record<string, unknown>;
          const eventMessage = (eventRecord.message ?? eventRecord.error ?? eventRecord.partial) as Record<string, unknown> | undefined;
          const eventUsage = eventMessage?.usage as Record<string, unknown> | undefined;
          const eventContent = eventMessage?.content;
          const textBytes = Array.isArray(eventContent)
            ? eventContent.reduce((total, part) => total + (part !== null && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string" ? Buffer.byteLength((part as Record<string, unknown>).text as string) : 0), 0)
            : undefined;
          const errorMessage = typeof eventRecord.errorMessage === "string" ? eventRecord.errorMessage : typeof eventMessage?.errorMessage === "string" ? eventMessage.errorMessage : typeof eventRecord.error === "string" ? eventRecord.error : undefined;
          const eventTransportFailure = eventMessage?.transportFailure ?? eventRecord.transportFailure;
          const eventRootCause = boundedTransportCause(eventTransportFailure) ?? (eventMessage?.cause === undefined && eventRecord.cause === undefined ? undefined : boundedEvidence(eventMessage?.cause ?? eventRecord.cause));
          const transportRecord = eventTransportFailure !== null && typeof eventTransportFailure === "object" ? eventTransportFailure as Record<string, unknown> : undefined;
          const eventErrorKind = typeof eventMessage?.errorKind === "string" ? eventMessage.errorKind : typeof eventRecord.errorKind === "string" ? eventRecord.errorKind : typeof transportRecord?.kind === "string" ? transportRecord.kind : undefined;
          const eventErrorStatus = typeof eventMessage?.errorStatus === "number" && Number.isSafeInteger(eventMessage.errorStatus) ? eventMessage.errorStatus : typeof eventRecord.errorStatus === "number" && Number.isSafeInteger(eventRecord.errorStatus) ? eventRecord.errorStatus : typeof transportRecord?.status === "number" && Number.isSafeInteger(transportRecord.status) ? transportRecord.status : undefined;
          terminalEvidence = {
            ...(typeof eventRecord.type === "string" ? { eventType: eventRecord.type } : {}),
            ...(typeof eventRecord.reason === "string" ? { reason: eventRecord.reason } : {}),
            ...(typeof eventMessage?.stopReason === "string" ? { stopReason: eventMessage.stopReason } : {}),
            ...(errorMessage === undefined ? {} : { errorMessage }),
            ...(eventErrorKind === undefined ? {} : { errorKind: eventErrorKind }),
            ...(eventErrorStatus === undefined ? {} : { errorStatus: eventErrorStatus }),
            ...(eventRootCause === undefined ? {} : { rootCause: eventRootCause }),
            ...(textBytes === undefined ? {} : { textBytes }),
            ...(typeof eventUsage?.totalTokens === "number" && Number.isFinite(eventUsage.totalTokens) ? { totalTokens: eventUsage.totalTokens } : {}),
          };
          stream.push(event);
          if ((event as { type?: unknown }).type === "done" || (event as { type?: unknown }).type === "error") break;
        }
      } catch (error) {
        terminalEvidence = { ...terminalEvidence, eventType: "error", errorMessage: error instanceof Error ? error.message : String(error) };
        stream.fail(error instanceof Error ? error : new Error(String(error)));
      }
    })();
    return stream;
  },
});
const agentSessionId = randomUUID();
agentRun.sessionId = agentSessionId;
let identityStarted = false;
try {
  // bwrap must exec this worker before execve is denied. Install the strict
  // policy at the last possible point, before the agent can execute tools.
  installGjcReviewSeccompFilter();
  await agentRun.prompt(user, {
    onRunAccepted(handle) {
      if (identityStarted) throw new Error("lane Agent accepted a duplicate run");
      identityStarted = true;
      writeFrame(encodeGjcReviewBrokerFrame({ type: "broker_data", seq: outboundFrameSequence++, role: lane as "A1" | "A2" | "A3" | "A4" | "A5", promptDigest: init.promptDigest, payload: {
        type: "identity_start", sdkSessionId: agentSessionId, sdkTaskId: String(handle.logicalRunId),
      } }));
    },
  });
  if (!identityStarted) throw new Error("lane Agent did not accept a run");
  const assistant = [...agentRun.state.messages].reverse().find((message) => message.role === "assistant") as { stopReason?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
  if (assistant?.stopReason !== undefined) terminalEvidence = { ...terminalEvidence, stopReason: assistant.stopReason };
  const text = assistant?.content?.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
  const terminalCategory = classifyLaneTerminalMessage({
    ...(assistant?.stopReason === undefined ? {} : { stopReason: assistant.stopReason }),
    ...(text === undefined ? {} : { text }),
  });
  if (terminalEvidence.eventType === "error" || terminalEvidence.reason === "error" || terminalEvidence.reason === "aborted" || terminalEvidence.reason === "abort") {
    throw new Error("lane assistant terminal assistant_error");
  }
  if (terminalEvidence.reason === "length") throw new Error("lane assistant terminal assistant_truncated");
  if (terminalCategory !== undefined) throw new Error(`lane assistant terminal ${terminalCategory}`);
  if (text === undefined) throw new Error("lane assistant terminal no_completion_text");
  const completion = JSON.parse(text) as { status?: unknown; output?: unknown; findings?: unknown; limitations?: unknown; coverage?: unknown };
  const closedText = (value: unknown, cap: number): string => {
    if (typeof value !== "string" || value.length === 0 || value.length > cap || value.trim() !== value) throw new Error("lane SDK completion contains an invalid bounded string");
    return value;
  };
  if (!completion || typeof completion !== "object" || Object.keys(completion).length !== 5 ||
    !["status", "output", "findings", "limitations", "coverage"].every((key) => Object.hasOwn(completion, key)) ||
    !["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"].includes(completion.status as string) ||
    !Array.isArray(completion.findings) || !Array.isArray(completion.limitations) || completion.findings.length > 25 || completion.limitations.length > 25) {
    throw new Error("lane SDK completion violates closed schema");
  }
  const output = closedText(completion.output, 16_000);
  const coverage = closedText(completion.coverage, 600);
  const findings = completion.findings.map((finding) => {
    if (finding === null || typeof finding !== "object" || Array.isArray(finding)) throw new Error("lane SDK completion contains a malformed finding");
    const record = finding as Record<string, unknown>;
    if (Object.keys(record).length !== 2 || !["P0", "P1", "P2", "P3"].includes(record.priority as string)) throw new Error("lane SDK completion contains a malformed finding");
    return { priority: record.priority as "P0" | "P1" | "P2" | "P3", text: closedText(record.text, 2_000) };
  });
  const limitations = completion.limitations.map((limitation) => closedText(limitation, 1_000));
  const result = { schemaVersion: 1 as const, allocationId, generation, lane, snapshotDigest, status: completion.status as "COMPLETE" | "INCONCLUSIVE" | "FAILED" | "CANCELLED", output, outputDigest: sha256Hex(output), findings, limitations, coverage };
  writeFrame(encodeGjcReviewBrokerFrame({ type: "broker_data", seq: outboundFrameSequence++, role: lane as "A1" | "A2" | "A3" | "A4" | "A5", promptDigest: init.promptDigest, payload: { type: "lane_complete", protocolSessionId, protocolTaskId, result } }));
} catch (error) {
  let message = "lane failed";
  try { message = sanitizeBrokerText(error instanceof Error ? error.message : String(error)); } catch { /* retain static diagnostic */ }
  let diagnostics: ReturnType<typeof laneFailureDiagnostics> = { category: "transport_error", evidence: "lane failed before terminal diagnostics were available" };
  try { diagnostics = laneFailureDiagnostics(error); } catch { /* retain static diagnostic */ }
  try {
    writeFrame(encodeGjcReviewBrokerFrame({ type: "broker_data", seq: outboundFrameSequence++, role: lane as "A1" | "A2" | "A3" | "A4" | "A5", promptDigest: init.promptDigest, payload: {
      type: "lane_failed", protocolSessionId, protocolTaskId, error: message.slice(0, 1_000) || "lane failed", diagnostics,
    } }));
  } catch {
    try {
      writeFrame(encodeGjcReviewBrokerFrame({ type: "broker_data", seq: outboundFrameSequence++, role: lane as "A1" | "A2" | "A3" | "A4" | "A5", promptDigest: init.promptDigest, payload: {
        type: "lane_failed", protocolSessionId, protocolTaskId, error: "lane failed with unencodable diagnostic",
      } }));
    } catch {
      // The worker still exits non-zero when the broker itself is unavailable.
    }
  }
  throw error;
} finally {
  agentRun.abort();
}
