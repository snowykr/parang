import type { BundleToolRequestV1 } from "../review/bundle-tool.js";
import { codexOutputSchema } from "./codex-output-schema.js";
import { MAX_PROVIDER_READ_BYTES, toolDeclaration } from "./http-tool-protocol.js";
import type { ProviderRequest, ProviderResponse } from "./types.js";

export interface ProviderToolCall {
  readonly id: string;
  readonly arguments: unknown;
  readonly rawArgumentBytes: number;
}

export function classifyStatus(response: Response): ProviderResponse {
  const { status } = response;
  if (status === 401 || status === 403) return { kind: "auth", status };
  if (status === 408) return { kind: "timeout", status };
  if (status === 429) {
    const retryAfter = retryAfterMs(response);
    return { kind: "transient", status, ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }) };
  }
  if (status >= 500) return { kind: "transient", status };
  return { kind: "permanent", status };
}

export function isAbort(error: unknown): boolean {
  return error instanceof DOMException ? error.name === "AbortError" : error instanceof Error && error.name === "AbortError";
}

export async function readBounded(
  response: Response,
  maximum: number,
  reserve?: (bytes: number) => boolean,
): Promise<string | undefined> {
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > maximum) return undefined;
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maximum || reserve?.(chunk.value.byteLength) === false) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

export function chatBody(request: ProviderRequest, messages: readonly object[] = [{ role: "user", content: request.prompt }]): string {
  const tool = toolDeclaration(request);
  const functionDefinition = tool === undefined ? undefined : (() => {
    const { type: _type, ...definition } = tool as { type: string; [key: string]: unknown };
    return definition;
  })();
  return JSON.stringify({
    model: request.model,
    reasoning_effort: request.reasoning,
    messages,
    ...(functionDefinition === undefined ? {} : {
      tools: [{
        type: "function",
        function: functionDefinition,
      }],
    }),
  });
}

export function codexBody(request: ProviderRequest, input: string | readonly object[] = request.prompt): string {
  const tool = toolDeclaration(request);
  const normalizedInput = typeof input === "string"
    ? [{ role: "user", content: [{ type: "input_text", text: input }] }]
    : input;
  return JSON.stringify({
    model: request.model,
    reasoning: { effort: request.reasoning },
    input: normalizedInput,
    store: false,
    stream: true,
    text: {
      format: {
        type: "json_schema",
        name: "parang_route_output",
        strict: true,
        schema: codexOutputSchema(request.routeId, request.outputBinding),
      },
    },
    ...(tool === undefined ? {} : { tools: [tool] }),
  });
}

export function textFromChat(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const choices = (value as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length !== 1) return undefined;
  const message = choices[0] as { message?: { content?: unknown } };
  return typeof message.message?.content === "string" ? message.message.content : undefined;
}

export function textFromCodex(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const direct = (value as { output_text?: unknown }).output_text;
  if (typeof direct === "string") return direct;
  const output = (value as { output?: unknown }).output;
  if (!Array.isArray(output)) return undefined;
  const parts: string[] = [];
  for (const item of output) {
    if (typeof item !== "object" || item === null) return undefined;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part !== "object" || part === null) return undefined;
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

export function toolCallsFromChat(value: unknown): readonly ProviderToolCall[] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const choices = (value as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length !== 1 || typeof choices[0] !== "object" || choices[0] === null) return undefined;
  const calls = (choices[0] as { message?: { tool_calls?: unknown } }).message?.tool_calls;
  if (calls === undefined) return [];
  if (!Array.isArray(calls) || calls.length === 0 || calls.length > 32) return undefined;
  const result: ProviderToolCall[] = [];
  for (const call of calls) {
    if (typeof call !== "object" || call === null) return undefined;
    const value = call as { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } };
    if (typeof value.id !== "string" || value.type !== "function" || value.function?.name !== "parang_bundle_read" || typeof value.function.arguments !== "string") return undefined;
    try {
      const rawArgumentBytes = new TextEncoder().encode(value.function.arguments).byteLength;
      result.push({ id: value.id, arguments: JSON.parse(value.function.arguments), rawArgumentBytes });
    } catch { return undefined; }
  }
  return result;
}

export function toolRequest(value: unknown): BundleToolRequestV1 | undefined {
  if (!isObject(value) || !hasOnlyKeys(value, ["tool", "callIndex", "op", "args"])
    || value.tool !== "parang_bundle_read" || !isSafeInteger(value.callIndex) || value.callIndex < 0 || !isObject(value.args)) return undefined;
  const { callIndex, op, args } = value;
  if (op === "list" && hasOnlyKeys(args, ["cursor", "limit"], ["entryId", "offset", "length", "query", "maxResults"])
    && (typeof args.cursor === "string" || args.cursor === null) && isSafeInteger(args.limit) && args.limit >= 1 && args.limit <= 100) {
    return { tool: "parang_bundle_read", callIndex, op, args: { cursor: args.cursor, limit: args.limit } };
  }
  if (op === "read" && hasOnlyKeys(args, ["entryId", "offset", "length"], ["cursor", "limit", "query", "maxResults"])
    && typeof args.entryId === "string" && isSafeInteger(args.offset) && args.offset >= 0
    && isSafeInteger(args.length) && args.length >= 1 && args.length <= MAX_PROVIDER_READ_BYTES) {
    return { tool: "parang_bundle_read", callIndex, op, args: { entryId: args.entryId, offset: args.offset, length: args.length } };
  }
  if (op === "search" && hasOnlyKeys(args, ["query", "maxResults"], ["cursor", "limit", "entryId", "offset", "length"])
    && typeof args.query === "string" && new TextEncoder().encode(args.query).byteLength <= 512
    && isSafeInteger(args.maxResults) && args.maxResults >= 1 && args.maxResults <= 20) {
    return { tool: "parang_bundle_read", callIndex, op, args: { query: args.query, maxResults: args.maxResults } };
  }
  return undefined;
}

export function codexToolRound(value: unknown): { input: object[]; calls: readonly ProviderToolCall[] } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const output = (value as { output?: unknown }).output;
  if (!Array.isArray(output)) return undefined;
  const input: object[] = [];
  const calls: ProviderToolCall[] = [];
  for (const item of output) {
    if (typeof item !== "object" || item === null) return undefined;
    input.push(item);
    const call = item as { type?: unknown; name?: unknown; call_id?: unknown; arguments?: unknown };
    if (call.type !== "function_call") continue;
    if (call.name !== "parang_bundle_read" || typeof call.call_id !== "string" || typeof call.arguments !== "string") return undefined;
    try {
      const rawArgumentBytes = new TextEncoder().encode(call.arguments).byteLength;
      calls.push({ id: call.call_id, arguments: JSON.parse(call.arguments), rawArgumentBytes });
    } catch { return undefined; }
  }
  return calls.length > 0 && calls.length <= 32 ? { input, calls } : calls.length === 0 ? { input, calls } : undefined;
}
export function codexResponseFromSse(raw: string): unknown | undefined {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (normalized.length === 0 || !normalized.endsWith("\n\n")) return undefined;
  const output: object[] = [];
  let completed = false, incomplete = false;
  for (const frame of normalized.split("\n\n")) {
    if (frame === "") continue;
    const lines = frame.split("\n");
    let event: string | undefined;
    const data: string[] = [];
    for (const line of lines) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        if (event !== undefined) return undefined;
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
      } else return undefined;
    }
    if (event === undefined || data.length !== 1) return undefined;
    let value: unknown;
    try { value = JSON.parse(data[0]!); } catch { return undefined; }
    if (!isObject(value) || value.type !== event) return undefined;
    if (completed || event === "error" || event === "response.error" || event === "response.failed") return undefined;
    if (event === "response.output_item.done") {
      if (!isObject(value.item)) return undefined;
      output.push(value.item);
    } else if (event === "response.completed") {
      completed = true;
    } else if (event === "response.incomplete") {
      incomplete = true;
      completed = true;
    } else if (!event.startsWith("response.")) return undefined;
  }
  return completed ? { output, ...(incomplete ? { incomplete: true } : {}) } : undefined;
}
export function codexSseFailureCode(raw: string): "response_incomplete" | "response_failed" | "response_context_limit" | "response_server_failure" | "response_invalid_request" | "response_protocol_invalid" {
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const value = JSON.parse(line.slice(5).trimStart()) as { type?: unknown; error?: { code?: unknown; type?: unknown }; response?: { error?: { code?: unknown; type?: unknown } } };
      if (value.type === "response.incomplete") return "response_incomplete";
      if (value.type === "error" || value.type === "response.error" || value.type === "response.failed") {
        const error = value.error ?? value.response?.error;
        const code = `${String(error?.code ?? "")}:${String(error?.type ?? "")}`.toLowerCase();
        if (code.includes("context") || code.includes("token")) return "response_context_limit";
        if (code.includes("server") || code.includes("internal")) return "response_server_failure";
        if (code.includes("invalid") || code.includes("request")) return "response_invalid_request";
        return "response_failed";
      }
    } catch { return "response_protocol_invalid"; }
  }
  return "response_protocol_invalid";
}
function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[], nullableExtras: readonly string[] = []): boolean {
  return Object.entries(value).every(([key, item]) => keys.includes(key) || (nullableExtras.includes(key) && item === null));
}
