import type { BundleToolRequestV1 } from "../review/bundle-tool.js";
import {
  chatBody,
  classifyStatus,
  codexBody,
  codexResponseFromSse,
  codexSseFailureCode,
  codexToolRound,
  isAbort,
  readBounded,
  textFromChat,
  textFromCodex,
  toolCallsFromChat,
  toolRequest,
  type ProviderToolCall,
} from "./http-adapter-protocol.js";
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
} from "./types.js";

export interface HttpAdapterOptions {
  readonly fetch?: typeof fetch;
  readonly endpoints?: Partial<Record<ProviderAdapter["providerId"], string>>;
}

const defaultEndpoints = {
  codex_oauth: "https://chatgpt.com/backend-api/codex/responses",
  kimi_code_oauth: "https://api.kimi.com/coding/v1/chat/completions",
  opencode_go_api: "https://api.opencode.ai/v1/chat/completions",
  openrouter_api: "https://openrouter.ai/api/v1/chat/completions",
} as const;
export const MAX_TOOL_CALLS_PER_CONVERSATION = 192;
export const MAX_TOOL_REQUEST_BYTES_PER_CONVERSATION = 1_048_576;
function totalRawArgumentBytes(calls: readonly ProviderToolCall[]): number | undefined {
  let total = 0;
  for (const call of calls) {
    if (!Number.isSafeInteger(call.rawArgumentBytes) || call.rawArgumentBytes < 0
      || !Number.isSafeInteger(total + call.rawArgumentBytes)) return undefined;
    total += call.rawArgumentBytes;
  }
  return total;
}
type ToolRequestInvalidReason = "shape" | "op" | "required_field";

function canonicalProviderToolRequest(
  call: ProviderToolCall,
  tool: string | undefined,
  callIndex: number,
): { request?: BundleToolRequestV1; reason?: ToolRequestInvalidReason } {
  if (typeof call.arguments !== "object" || call.arguments === null || Array.isArray(call.arguments)) return { reason: "shape" };
  const source = call.arguments as Record<string, unknown>;
  const op = typeof source.op === "string" ? source.op.toLowerCase() : undefined;
  if (op !== "list" && op !== "read" && op !== "search") return { reason: "op" };
  const nested = source.args;
  if (nested !== undefined && nested !== null && (typeof nested !== "object" || Array.isArray(nested))) return { reason: "shape" };
  const args = (nested === undefined || nested === null ? source : nested) as Record<string, unknown>;
  if ((op === "read" && (args.entryId === undefined || args.entryId === null))
    || (op === "search" && (args.query === undefined || args.query === null))) return { reason: "required_field" };
  const canonicalArgs = op === "list" ? { cursor: args.cursor ?? null, limit: args.limit ?? 100 }
    : op === "read" ? { entryId: args.entryId, offset: args.offset ?? 0, length: args.length ?? 8192 }
      : { query: args.query, maxResults: args.maxResults ?? 20 };
  const request = toolRequest({ tool, callIndex, op, args: canonicalArgs });
  return request === undefined ? { reason: "shape" } : { request };
}

function standaloneInvocation(signal: AbortSignal): ProviderInvocationLease {
  let active = true;
  let toolCalls = 0;
  let toolRequestBytes = 0;
  let rawReadBytes = 0;
  let toolResultBytes = 0;
  let transmittedBodyBytes = 0;
  let fetches = 0;
  const isActive = () => active && !signal.aborted;
  const isNonNegativeSafeInteger = (value: number) => Number.isSafeInteger(value) && value >= 0;
  const canAccumulate = (total: number, increment: number, maximum: number) => isNonNegativeSafeInteger(increment)
    && Number.isSafeInteger(total + increment) && total + increment <= maximum;

  return {
    generation: 1,
    isActive,
    close: () => { active = false; },
    reserveToolBudget: (calls, bytes) => {
      if (!isActive() || !isNonNegativeSafeInteger(calls)
        || !canAccumulate(toolCalls, calls, MAX_ROUTE_TOOL_CALLS)
        || !canAccumulate(toolRequestBytes, bytes, MAX_ROUTE_TOOL_REQUEST_BYTES)) return false;
      toolCalls += calls;
      toolRequestBytes += bytes;
      return true;
    },
    reserveRawReadBytes: (bytes) => {
      if (!isActive() || !isNonNegativeSafeInteger(bytes) || rawReadBytes + bytes > MAX_ROUTE_RAW_READ_BYTES) return false;
      rawReadBytes += bytes;
      return true;
    },
    reserveToolResultBytes: (bytes) => {
      if (!isActive() || !isNonNegativeSafeInteger(bytes) || toolResultBytes + bytes > MAX_ROUTE_TOOL_RESULT_BYTES) return false;
      toolResultBytes += bytes;
      return true;
    },
    reserveFetch: (bodyBytes) => {
      if (!isActive() || !isNonNegativeSafeInteger(bodyBytes) || bodyBytes > MAX_PROVIDER_BODY_BYTES
        || fetches + 1 > MAX_ROUTE_FETCHES
        || transmittedBodyBytes + bodyBytes > MAX_ROUTE_TRANSMITTED_BODY_BYTES) return false;
      fetches++;
      transmittedBodyBytes += bodyBytes;
      return true;
    },
  };
}

function makeAdapter(
  providerId: ProviderAdapter["providerId"],
  endpoint: string,
  fetchImplementation: typeof fetch,
): ProviderAdapter {
  const continuations = new WeakMap<object, readonly object[]>();
  const repair = async (
    repairRequest: ProviderRequest,
    repairCredential: ProviderCredential,
    previous: ProviderResponse,
  ): Promise<ProviderResponse> => {
    const invocation = repairRequest.invocation;
    if (invocation === undefined) return { kind: "cancelled" };
    const active = () => invocation.isActive();
    if (!active()) return { kind: "cancelled" };
    let input = previous.kind === "success" ? continuations.get(previous) : undefined;
    if (input === undefined) return { kind: "schema", diagnosticCode: "response_protocol_invalid" };
    let callIndex = 0;
    try {
      for (let roundNumber = 0; roundNumber <= MAX_TOOL_CALLS_PER_CONVERSATION + 1; roundNumber++) {
        if (!active()) return { kind: "cancelled" };
        const body = codexBody(repairRequest, roundNumber === 0 ? [...input, {
          role: "user",
          content: [{ type: "input_text", text: "{\"task\":\"correct_final_envelope\",\"validation_error\":\"strict output validation rejected the final envelope\",\"instruction\":\"Re-read all required evidence using the available tool and emit only a corrected envelope.\"}" }],
        }] : input);
        const bodyBytes = new TextEncoder().encode(body).byteLength;
        if (bodyBytes > MAX_PROVIDER_BODY_BYTES || !invocation.reserveFetch(bodyBytes)) {
          return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
        }
        const response = await fetchImplementation(endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${repairCredential.value}`,
            "content-type": "application/json",
            accept: "text/event-stream",
            "openai-beta": "responses=experimental",
            originator: "pi",
            "user-agent": "pi",
            ...(repairCredential.accountId === undefined ? {} : { "chatgpt-account-id": repairCredential.accountId }),
          },
          body,
          signal: repairRequest.signal,
        });
        if (!active()) return { kind: "cancelled" };
        if (!response.ok) return classifyStatus(response);
        let rawBudgetExhausted = false;
        const raw = await readBounded(response, repairRequest.maxOutputBytes, (bytes) => {
          const reserved = invocation.reserveRawReadBytes(bytes);
          if (!reserved) rawBudgetExhausted = true;
          return reserved;
        });
        if (!active()) return { kind: "cancelled" };
        if (raw === undefined) return { kind: "schema", diagnosticCode: rawBudgetExhausted ? "route_budget_exhausted" : "response_body_oversized" };
        const parsed = codexResponseFromSse(raw);
        if (!active()) return { kind: "cancelled" };
        const toolRound = parsed === undefined ? undefined : codexToolRound(parsed);
        if (toolRound === undefined) return { kind: "schema", diagnosticCode: "response_protocol_invalid" };
        if (toolRound.calls.length === 0) {
          const output = textFromCodex(parsed);
          if (!active()) return { kind: "cancelled" };
          return output === undefined || new TextEncoder().encode(output).byteLength > repairRequest.maxOutputBytes
            ? { kind: "schema", diagnosticCode: "final_output_invalid" }
            : { kind: "success", output };
        }
        if (repairRequest.tool === undefined) return { kind: "schema", diagnosticCode: "tool_execution_invalid" };
        const bytes = totalRawArgumentBytes(toolRound.calls);
        if (bytes === undefined || !invocation.reserveToolBudget(toolRound.calls.length, bytes)) return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
        const results: object[] = [];
        for (const call of toolRound.calls) {
          if (!active()) return { kind: "cancelled" };
          const parsedRequest = canonicalProviderToolRequest(call, repairRequest.tool.name, callIndex++).request;
          if (parsedRequest === undefined) return { kind: "schema", diagnosticCode: "tool_execution_invalid" };
          if (!active()) return { kind: "cancelled" };
          const result = repairRequest.tool.call(parsedRequest);
          if (!active()) return { kind: "cancelled" };
          const output = JSON.stringify(result);
          if (!active()) return { kind: "cancelled" };
          if (!invocation.reserveToolResultBytes(new TextEncoder().encode(output).byteLength)) return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
          if (!active()) return { kind: "cancelled" };
          results.push({ type: "function_call_output", call_id: call.id, output });
        }
        if (!active()) return { kind: "cancelled" };
        input = [...input, ...toolRound.input, ...results];
      }
      return { kind: "schema", diagnosticCode: "conversation_round_limit" };
    } catch (error) {
      return isAbort(error)
        ? { kind: "cancelled" }
        : { kind: "transient", diagnosticCode: "repair_transport_failure" };
    }
  };
  return {
    providerId,
    async invoke(request: ProviderRequest, credential: ProviderCredential): Promise<ProviderResponse> {
      const invocation = request.invocation ?? standaloneInvocation(request.signal);
      const standalone = request.invocation === undefined ? invocation : undefined;
      try {
        const active = () => invocation.isActive();
        if (!active()) return { kind: "cancelled" };
        const messages: object[] = [{ role: "user", content: request.prompt }];
        let codexInput: object[] = [{ role: "user", content: request.prompt }];
        let callIndex = 0;
        let routeBudgetExhausted = false;
        const reserveRawReadBytes = (bytes: number) => {
          if (!active()) return false;
          return invocation.reserveRawReadBytes(bytes);
        };
        const reserveToolResultBytes = (bytes: number) => {
          if (!active()) return false;
          return invocation.reserveToolResultBytes(bytes);
        };
        const reserveFetch = (bodyBytes: number) => {
          if (!active() || bodyBytes > MAX_PROVIDER_BODY_BYTES) return false;
          return invocation.reserveFetch(bodyBytes);
        };
        const reserveToolBudget = (calls: number, bytes: number): boolean => {
          if (!active()) return false;
          return invocation.reserveToolBudget(calls, bytes);
        };
        const executeToolCalls = (calls: readonly ProviderToolCall[]): { id: string; request: BundleToolRequestV1; output: string }[] | undefined => {
          if (!active() || request.tool === undefined) return undefined;
          const bytes = totalRawArgumentBytes(calls);
          if (bytes === undefined || !reserveToolBudget(calls.length, bytes)) {
            routeBudgetExhausted = true;
            return undefined;
          }
          const validated = calls.map((call, index) => {
            const parsed = canonicalProviderToolRequest(call, request.tool?.name, callIndex + index).request;
            return parsed === undefined ? undefined : { id: call.id, request: parsed };
          });
          if (!active() || validated.some((call) => call === undefined)) return undefined;
          const accepted = validated as { id: string; request: BundleToolRequestV1 }[];
          callIndex += accepted.length;
          const results: { id: string; request: BundleToolRequestV1; output: string }[] = [];
          for (const call of accepted) {
            if (!active()) return undefined;
            const result = request.tool.call(call.request);
            if (!active()) return undefined;
            const output = JSON.stringify(result);
            if (!active()) return undefined;
            if (!reserveToolResultBytes(new TextEncoder().encode(output).byteLength)) {
              routeBudgetExhausted = true;
              return undefined;
            }
            if (!active()) return undefined;
            results.push({ ...call, output });
          }
          return results;
        };
        const executeCodexToolCalls = (calls: readonly ProviderToolCall[]): { id: string; output: string }[] | undefined => {
          if (!active() || request.tool === undefined) return undefined;
          const bytes = totalRawArgumentBytes(calls);
          if (bytes === undefined || !reserveToolBudget(calls.length, bytes)) {
            routeBudgetExhausted = true;
            return undefined;
          }
          const results: { id: string; output: string }[] = [];
          for (const call of calls) {
            if (!active()) return undefined;
            const parsed = canonicalProviderToolRequest(call, request.tool?.name, callIndex);
            if (parsed.request !== undefined) callIndex++;
            if (!active()) return undefined;
            const result = parsed.request === undefined
              ? { ok: false, error: { code: "invalid_request", reason: parsed.reason } }
              : request.tool.call(parsed.request);
            if (!active()) return undefined;
            const output = JSON.stringify(result);
            if (!active()) return undefined;
            if (!reserveToolResultBytes(new TextEncoder().encode(output).byteLength)) {
              routeBudgetExhausted = true;
              return undefined;
            }
            if (!active()) return undefined;
            results.push({ id: call.id, output });
          }
          return results;
        };
        for (let round = 0; round <= MAX_TOOL_CALLS_PER_CONVERSATION + 1; round++) {
          if (!active()) return { kind: "cancelled" };
          const body = providerId === "codex_oauth" ? codexBody(request, codexInput) : chatBody(request, messages);
          const bodyBytes = new TextEncoder().encode(body).byteLength;
          if (!reserveFetch(bodyBytes)) return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
          if (!active()) return { kind: "cancelled" };
          const response = await fetchImplementation(endpoint, {
            method: "POST",
            headers: providerId === "codex_oauth" ? {
              authorization: `Bearer ${credential.value}`,
              "content-type": "application/json",
              accept: "text/event-stream",
              "openai-beta": "responses=experimental",
              originator: "pi",
              "user-agent": "pi",
              ...(credential.accountId === undefined ? {} : { "chatgpt-account-id": credential.accountId }),
            } : { authorization: `Bearer ${credential.value}`, "content-type": "application/json" },
            body,
            signal: request.signal,
          });
          if (!active()) return { kind: "cancelled" };
          if (!response.ok) return classifyStatus(response);
          let rawBudgetExhausted = false;
          const raw = await readBounded(response, request.maxOutputBytes, (bytes) => {
            const reserved = reserveRawReadBytes(bytes);
            if (!reserved) rawBudgetExhausted = true;
            return reserved;
          });
          if (!active()) return { kind: "cancelled" };
          if (raw === undefined) return { kind: "schema", diagnosticCode: rawBudgetExhausted ? "route_budget_exhausted" : "response_body_oversized" };
          const parsed = providerId === "codex_oauth" ? codexResponseFromSse(raw) : (() => {
            try { return JSON.parse(raw) as unknown; } catch { return undefined; }
          })();
          if (!active()) return { kind: "cancelled" };
          if (parsed === undefined) return { kind: "schema", diagnosticCode: providerId === "codex_oauth" ? codexSseFailureCode(raw) : "response_protocol_invalid" };
          if (providerId === "codex_oauth") {
            const roundResult = codexToolRound(parsed);
            if (!active()) return { kind: "cancelled" };
            if (roundResult === undefined) return { kind: "schema", diagnosticCode: "tool_round_invalid" };
            const incomplete = (parsed as { incomplete?: unknown }).incomplete === true;
            if (incomplete && roundResult.calls.length === 0) {
              if (!active()) return { kind: "cancelled" };
              codexInput = [...codexInput, ...roundResult.input, { role: "user", content: [{ type: "input_text", text: "Continue the existing review and emit only the complete final envelope." }] }];
              continue;
            }
            if (roundResult.calls.length === 0) {
              const output = textFromCodex(parsed);
              if (!active()) return { kind: "cancelled" };
              if (output === undefined || new TextEncoder().encode(output).byteLength > request.maxOutputBytes) return { kind: "schema", diagnosticCode: "final_output_invalid" };
              const result: ProviderResponse = { kind: "success", output };
              if (!active()) return { kind: "cancelled" };
              continuations.set(result, [...codexInput, ...roundResult.input]);
              return result;
            }
            const calls = executeCodexToolCalls(roundResult.calls);
            if (!active()) return { kind: "cancelled" };
            if (calls === undefined) return { kind: "schema", diagnosticCode: routeBudgetExhausted ? "route_budget_exhausted" : "tool_execution_invalid" };
            codexInput = [...codexInput, ...roundResult.input, ...calls.map((call) => ({ type: "function_call_output", call_id: call.id, output: call.output }))];
            continue;
          }
          const calls = toolCallsFromChat(parsed);
          if (!active()) return { kind: "cancelled" };
          if (calls === undefined) return { kind: "schema", diagnosticCode: "tool_round_invalid" };
          if (calls.length === 0) {
            const output = textFromChat(parsed);
            if (!active()) return { kind: "cancelled" };
            return output === undefined || new TextEncoder().encode(output).byteLength > request.maxOutputBytes
              ? { kind: "schema", diagnosticCode: "final_output_invalid" }
              : { kind: "success", output };
          }
          const toolResults = executeToolCalls(calls);
          if (!active()) return { kind: "cancelled" };
          if (toolResults === undefined) return { kind: "schema", diagnosticCode: routeBudgetExhausted ? "route_budget_exhausted" : "tool_execution_invalid" };
          if (!active()) return { kind: "cancelled" };
          messages.push({ role: "assistant", tool_calls: toolResults.map((call) => ({ id: call.id, type: "function", function: { name: request.tool!.name, arguments: JSON.stringify(call.request) } })) });
          for (const call of toolResults) {
            if (!active()) return { kind: "cancelled" };
            messages.push({ role: "tool", tool_call_id: call.id, content: call.output });
          }
        }
        return { kind: "schema", diagnosticCode: "conversation_round_limit" };
      } catch (error) {
        return isAbort(error) ? { kind: "cancelled" } : { kind: "transient" };
      } finally {
        standalone?.close();
      }
    },
    ...(providerId === "codex_oauth" ? { repair } : {}),
  };
}

export function createHttpAdapters(options: HttpAdapterOptions = {}) {
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  const endpoint = (providerId: ProviderAdapter["providerId"]) => options.endpoints?.[providerId] ?? defaultEndpoints[providerId];
  return {
    codex_oauth: makeAdapter("codex_oauth", endpoint("codex_oauth"), fetchImplementation),
    kimi_code_oauth: makeAdapter("kimi_code_oauth", endpoint("kimi_code_oauth"), fetchImplementation),
    opencode_go_api: makeAdapter("opencode_go_api", endpoint("opencode_go_api"), fetchImplementation),
    openrouter_api: makeAdapter("openrouter_api", endpoint("openrouter_api"), fetchImplementation),
  } as const;
}
