import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { BundleToolRequestV1 } from "../review/bundle-tool.js";
import {
  MAX_PROVIDER_BODY_BYTES,
  MAX_ROUTE_FETCHES,
  MAX_ROUTE_RAW_READ_BYTES,
  MAX_ROUTE_TOOL_CALLS,
  MAX_ROUTE_TOOL_REQUEST_BYTES,
  MAX_ROUTE_TOOL_RESULT_BYTES,
  MAX_ROUTE_TRANSMITTED_BODY_BYTES,
} from "./attempts.js";
import type {
  ProviderAdapter,
  ProviderCredential,
  ProviderInvocationLease,
  ProviderRequest,
  ProviderResponse,
  ProviderSuccess,
} from "./types.js";

class RouteBudgetExhaustedError extends Error {
  constructor() {
    super("Route budget exhausted");
    this.name = "RouteBudgetExhaustedError";
  }
}

function exactJsonBytes(value: unknown): number | undefined {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : encoder.encode(serialized).byteLength;
  } catch {
    return undefined;
  }
}

function correctedEnvelopePrompt(request: ProviderRequest, previous: ProviderSuccess): string {
  return `${request.prompt}\n\nYour previous final response was rejected by strict envelope validation. Return a corrected envelope only, with no commentary.\n\nPrevious response:\n${previous.output}`;
}

const encoder = new TextEncoder();

const sealedToolParameters = {
  type: "object",
  additionalProperties: false,
  required: ["op", "args"],
  properties: {
    op: { enum: ["list", "read", "search"] },
    args: { type: "object" },
  },
};

export interface PiCodexAdapterOptions {
  /** Injectable only for focused adapter tests; production uses Phase-0 approved defaults. */
  readonly provider?: Provider<"openai-codex-responses">;
  readonly streamFn?: StreamFn;
}

export function piToolRequest(args: unknown, callIndex: number): BundleToolRequestV1 | undefined {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  const input = args as Record<string, unknown>;
  const op = typeof input.op === "string" ? input.op.toLowerCase() : undefined;
  if (op !== "list" && op !== "read" && op !== "search") return undefined;
  if (typeof input.args !== "object" || input.args === null || Array.isArray(input.args)) return undefined;
  const values = input.args as Record<string, unknown>;
  const integer = (value: unknown, minimum: number, maximum: number): value is number => typeof value === "number"
    && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
  if (op === "list") {
    const cursor = values.cursor === undefined ? null : values.cursor;
    const limit = values.limit === undefined ? 100 : values.limit;
    return (cursor === null || typeof cursor === "string") && integer(limit, 1, 100)
      ? { tool: "parang_bundle_read", callIndex, op: "list", args: { cursor, limit } } : undefined;
  }
  if (op === "read") {
    const offset = values.offset === undefined ? 0 : values.offset;
    const length = values.length === undefined ? 8192 : values.length;
    return typeof values.entryId === "string" && integer(offset, 0, Number.MAX_SAFE_INTEGER)
      && integer(length, 1, 262_144) ? { tool: "parang_bundle_read", callIndex, op: "read", args: { entryId: values.entryId, offset, length } } : undefined;
  }
  const maxResults = values.maxResults === undefined ? 20 : values.maxResults;
  return typeof values.query === "string" && encoder.encode(values.query).byteLength <= 512 && integer(maxResults, 1, 20)
    ? { tool: "parang_bundle_read", callIndex, op: "search", args: { query: values.query, maxResults } } : undefined;
}

function isCodexModel(model: Model<Api>): model is Model<"openai-codex-responses"> {
  return model.api === "openai-codex-responses";
}

function outputFrom(messages: readonly AgentMessage[]): string | undefined {
  const assistant = [...messages].reverse().find((message) => message.role === "assistant");
  if (assistant === undefined || assistant.role !== "assistant") return undefined;
  const output = assistant.content.flatMap((content) => content.type === "text" ? [content.text] : []).join("");
  return output.length === 0 ? undefined : output;
}

function aborted(request: ProviderRequest, invocation: ProviderInvocationLease): boolean {
  return request.signal.aborted || !invocation.isActive();
}

function standaloneInvocation(signal: AbortSignal): ProviderInvocationLease {
  let active = true;
  let calls = 0;
  let requestBytes = 0;
  let resultBytes = 0;
  let rawReadBytes = 0;
  let transmittedBodyBytes = 0;
  let fetches = 0;
  const reserve = (total: number, added: number, maximum: number) => Number.isSafeInteger(added) && added >= 0 && total + added <= maximum;
  return {
    generation: 1,
    isActive: () => active && !signal.aborted,
    close: () => { active = false; },
    reserveToolBudget: (count, bytes) => {
      if (!active || !reserve(calls, count, MAX_ROUTE_TOOL_CALLS) || !reserve(requestBytes, bytes, MAX_ROUTE_TOOL_REQUEST_BYTES)) return false;
      calls += count;
      requestBytes += bytes;
      return true;
    },
    reserveRawReadBytes: (bytes) => {
      if (!active || !reserve(rawReadBytes, bytes, MAX_ROUTE_RAW_READ_BYTES)) return false;
      rawReadBytes += bytes;
      return true;
    },
    reserveToolResultBytes: (bytes) => {
      if (!active || !reserve(resultBytes, bytes, MAX_ROUTE_TOOL_RESULT_BYTES)) return false;
      resultBytes += bytes;
      return true;
    },
    reserveFetch: (bytes) => {
      if (!active || !reserve(transmittedBodyBytes, bytes, MAX_ROUTE_TRANSMITTED_BODY_BYTES)
        || bytes > MAX_PROVIDER_BODY_BYTES || fetches >= MAX_ROUTE_FETCHES) return false;
      transmittedBodyBytes += bytes;
      fetches++;
      return true;
    },
  };
}

/** Creates the dormant Pi-owned Codex computation adapter; production routing remains unchanged. */
export function createPiCodexAdapter(options: PiCodexAdapterOptions = {}): ProviderAdapter {
  const provider: Provider<"openai-codex-responses"> = options.provider ?? openaiCodexProvider();
  const streamFn = (options.streamFn ?? streamSimple) as StreamFn;
  return {
    providerId: "codex_oauth",
    async invoke(request: ProviderRequest, credential: ProviderCredential): Promise<ProviderResponse> {
      return invokePi(provider, streamFn, request, credential, request.prompt);
    },
    async repair(request: ProviderRequest, credential: ProviderCredential, previous: ProviderSuccess): Promise<ProviderResponse> {
      return invokePi(provider, streamFn, request, credential, correctedEnvelopePrompt(request, previous));
    },
  };
}

async function invokePi(
  provider: Provider<"openai-codex-responses">,
  streamFn: StreamFn,
  request: ProviderRequest,
  credential: ProviderCredential,
  prompt: string,
): Promise<ProviderResponse> {
  const invocation = request.invocation ?? standaloneInvocation(request.signal);
  if (aborted(request, invocation)) return { kind: "cancelled" };
  const model = provider.getModels().find((candidate) => candidate.id === request.model);
  if (model === undefined) return { kind: "permanent", diagnosticCode: "response_invalid_request" };
  const providerTool = request.tool;
  let toolCallIndex = 0;
  let routeBudgetExhausted = false;
  const rejectBudget = (): never => {
    routeBudgetExhausted = true;
    throw new RouteBudgetExhaustedError();
  };
  const tool = providerTool === undefined ? undefined : {
    name: providerTool.name,
    label: "Read sealed review evidence",
    description: "Read sealed review evidence with list, read, or search.",
    parameters: sealedToolParameters as AgentTool["parameters"],
    executionMode: "sequential" as const,
    async execute(_toolCallId: string, args: unknown) {
      if (aborted(request, invocation)) throw new DOMException("Provider invocation is closed", "AbortError");
      const parsed = piToolRequest(args, toolCallIndex);
      const requestBytes = exactJsonBytes(args);
      if (parsed === undefined || requestBytes === undefined || !invocation.reserveToolBudget(1, requestBytes)) rejectBudget();
      if (parsed === undefined) rejectBudget();
      toolCallIndex++;
      const result = providerTool.call(parsed as BundleToolRequestV1);
      if (aborted(request, invocation)) throw new DOMException("Provider invocation is closed", "AbortError");
      const resultBytes = exactJsonBytes(result);
      if (resultBytes === undefined || !invocation.reserveToolResultBytes(resultBytes)) rejectBudget();
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
    },
  } satisfies AgentTool;
  const agent = new Agent({
    initialState: { systemPrompt: "", model, thinkingLevel: request.reasoning, tools: tool === undefined ? [] : [tool] },
    onPayload: (payload) => {
      const bodyBytes = exactJsonBytes(payload);
      if (bodyBytes === undefined || !invocation.reserveFetch(bodyBytes)) rejectBudget();
    },
    onResponse: () => {
      // Pi does not expose streamed wire-byte counts. Reserve the whole bounded
      // final-output allowance before consuming a response, rather than
      // accepting an unaccounted response.
      if (!invocation.reserveRawReadBytes(request.maxOutputBytes)) rejectBudget();
    },
    streamFn: (candidate, context, streamOptions) => {
      if (!isCodexModel(candidate)) throw new TypeError("Pi Codex adapter received an incompatible model");
      return streamFn(candidate, context, { ...streamOptions, apiKey: credential.value, signal: request.signal, maxRetries: 0 });
    },
    toolExecution: "sequential",
  });
  const cancel = () => {
    invocation.close();
    agent.abort();
  };
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    await agent.prompt(prompt);
    if (aborted(request, invocation)) return { kind: "cancelled" };
    if (routeBudgetExhausted) return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
    const output = outputFrom(agent.state.messages);
    if (output === undefined || encoder.encode(output).byteLength > request.maxOutputBytes) return { kind: "schema", diagnosticCode: "final_output_invalid" };
    return { kind: "success", output };
  } catch (error) {
    if (aborted(request, invocation) || error instanceof DOMException && error.name === "AbortError") return { kind: "cancelled" };
    if (routeBudgetExhausted || error instanceof RouteBudgetExhaustedError) return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
    return { kind: "transient", diagnosticCode: "response_failed" };
  } finally {
    request.signal.removeEventListener("abort", cancel);
  }
}
