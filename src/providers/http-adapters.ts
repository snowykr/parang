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
import type { ProviderAdapter, ProviderCredential, ProviderRequest, ProviderResponse } from "./types.js";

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
export const MAX_TOOL_CALLS_PER_CONVERSATION = 64;
export const MAX_TOOL_REQUEST_BYTES_PER_CONVERSATION = 128 * 1024;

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
    const input = previous.kind === "success" ? continuations.get(previous) : undefined;
    if (input === undefined) return { kind: "schema", diagnosticCode: "response_protocol_invalid" };
    try {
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
        body: codexBody(repairRequest, [...input, {
          role: "user",
          content: [{ type: "input_text", text: "{\"task\":\"correct_final_envelope\",\"validation_error\":\"strict output validation rejected the final envelope\",\"instruction\":\"Preserve prior analysis and emit only a corrected envelope.\"}" }],
        }]),
        signal: repairRequest.signal,
      });
      if (!response.ok) return classifyStatus(response);
      const raw = await readBounded(response, repairRequest.maxOutputBytes);
      const parsed = raw === undefined ? undefined : codexResponseFromSse(raw);
      const round = parsed === undefined ? undefined : codexToolRound(parsed);
      const output = parsed === undefined || round === undefined || round.calls.length !== 0 ? undefined : textFromCodex(parsed);
      return output === undefined || new TextEncoder().encode(output).byteLength > repairRequest.maxOutputBytes
        ? { kind: "schema", diagnosticCode: "final_output_invalid" }
        : { kind: "success", output };
    } catch (error) {
      return isAbort(error)
        ? { kind: "cancelled" }
        : { kind: "transient", diagnosticCode: "repair_transport_failure" };
    }
  };
  return {
    providerId,
    async invoke(request: ProviderRequest, credential: ProviderCredential): Promise<ProviderResponse> {
      try {
        const messages: object[] = [{ role: "user", content: request.prompt }];
        let codexInput: object[] = [{ role: "user", content: request.prompt }];
        let toolCalls = 0;
        let toolAttempts = 0;
        let toolRequestBytes = 0;
        const parseProviderToolRequest = (call: ProviderToolCall, callIndex: number): { request?: BundleToolRequestV1; reason?: "shape" | "op" | "required_field" } => {
          if (typeof call.arguments !== "object" || call.arguments === null || Array.isArray(call.arguments)) return { reason: "shape" };
          const source = call.arguments as Record<string, unknown>;
          const op = typeof source.op === "string" ? source.op.toLowerCase() : undefined;
          if (op !== "list" && op !== "read" && op !== "search") return { reason: "op" };
          const nested = source.args;
          if (nested !== undefined && nested !== null && (typeof nested !== "object" || Array.isArray(nested))) return { reason: "shape" };
          const args = (nested === undefined || nested === null ? source : nested) as Record<string, unknown>;
          if ((op === "read" && (args.entryId === undefined || args.entryId === null))
            || (op === "search" && (args.query === undefined || args.query === null))) return { reason: "required_field" };
          const canonicalArgs = op === "list"
            ? { cursor: args.cursor ?? null, limit: args.limit ?? 100 }
            : op === "read"
              ? { entryId: args.entryId, offset: args.offset ?? 0, length: args.length ?? 8192 }
              : { query: args.query, maxResults: args.maxResults ?? 20 };
          const canonicalRequest = toolRequest({ tool: request.tool?.name, callIndex, op, args: canonicalArgs });
          return canonicalRequest === undefined ? { reason: "shape" } : { request: canonicalRequest };
        };
        const executeToolCalls = (calls: readonly ProviderToolCall[]): { id: string; request: BundleToolRequestV1; output: string }[] | undefined => {
          if (request.tool === undefined || toolAttempts + calls.length > MAX_TOOL_CALLS_PER_CONVERSATION) return undefined;
          const validated = calls.map((call, index) => {
            const parsed = parseProviderToolRequest(call, toolCalls + index).request;
            return parsed === undefined ? undefined : { id: call.id, request: parsed };
          });
          if (validated.some((call) => call === undefined)) return undefined;
          const callsWithRequest = validated as { id: string; request: BundleToolRequestV1 }[];
          const bytes = callsWithRequest.reduce((total, call) => total + new TextEncoder().encode(JSON.stringify(call.request)).byteLength, 0);
          if (toolRequestBytes + bytes > MAX_TOOL_REQUEST_BYTES_PER_CONVERSATION) return undefined;
          toolCalls += callsWithRequest.length;
          toolAttempts += callsWithRequest.length;
          toolRequestBytes += bytes;
          return callsWithRequest.map((call) => ({ ...call, output: JSON.stringify(request.tool!.call(call.request)) }));
        };
        const executeCodexToolCalls = (calls: readonly ProviderToolCall[]): { id: string; output: string }[] | undefined => {
          if (request.tool === undefined) return undefined;
          const bytes = calls.reduce((total, call) => total + new TextEncoder().encode(JSON.stringify(call.arguments)).byteLength, 0);
          if (toolAttempts + calls.length > MAX_TOOL_CALLS_PER_CONVERSATION || toolRequestBytes + bytes > MAX_TOOL_REQUEST_BYTES_PER_CONVERSATION) {
            return calls.map((call) => ({
              id: call.id,
              output: JSON.stringify({ ok: false, error: { code: "evidence_budget_exhausted", message: "Finalize using evidence already read." } }),
            }));
          }
          let nextCallIndex = toolCalls;
          const results = calls.map((call) => {
            const parsed = parseProviderToolRequest(call, nextCallIndex);
            if (parsed.request !== undefined) nextCallIndex++;
            return {
              id: call.id,
              output: parsed.request === undefined
                ? JSON.stringify({ ok: false, error: { code: "invalid_request", reason: parsed.reason } })
                : JSON.stringify(request.tool!.call(parsed.request)),
            };
          });
          toolCalls = nextCallIndex;
          toolAttempts += calls.length;
          toolRequestBytes += bytes;
          return results;
        };
        for (let round = 0; round <= MAX_TOOL_CALLS_PER_CONVERSATION + 1; round++) {
          const body = providerId === "codex_oauth" ? codexBody(request, codexInput) : chatBody(request, messages);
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
          if (!response.ok) return classifyStatus(response);
          const raw = await readBounded(response, request.maxOutputBytes);
          if (raw === undefined) return { kind: "schema", diagnosticCode: "response_body_oversized" };
          const parsed = providerId === "codex_oauth" ? codexResponseFromSse(raw) : (() => {
            try { return JSON.parse(raw) as unknown; } catch { return undefined; }
          })();
          if (parsed === undefined) {
            return {
              kind: "schema",
              diagnosticCode: providerId === "codex_oauth" ? codexSseFailureCode(raw) : "response_protocol_invalid",
            };
          }
          if (providerId === "codex_oauth") {
            const roundResult = codexToolRound(parsed);
            if (roundResult === undefined) return { kind: "schema", diagnosticCode: "tool_round_invalid" };
            const incomplete = (parsed as { incomplete?: unknown }).incomplete === true;
            if (incomplete && roundResult.calls.length === 0) {
              codexInput = [
                ...codexInput,
                ...roundResult.input,
                { role: "user", content: [{ type: "input_text", text: "Continue the existing review and emit only the complete final envelope." }] },
              ];
              continue;
            }
            if (roundResult.calls.length === 0) {
              const output = textFromCodex(parsed);
              if (output === undefined || new TextEncoder().encode(output).byteLength > request.maxOutputBytes) return { kind: "schema", diagnosticCode: "final_output_invalid" };
              const result: ProviderResponse = { kind: "success", output };
              continuations.set(result, [...codexInput, ...roundResult.input]);
              return result;
            }
            const calls = executeCodexToolCalls(roundResult.calls);
            if (calls === undefined) return { kind: "schema", diagnosticCode: "tool_execution_invalid" };
            codexInput = [
              ...codexInput,
              ...roundResult.input,
              ...calls.map((call) => ({ type: "function_call_output", call_id: call.id, output: call.output })),
            ];
            continue;
          }
          const calls = toolCallsFromChat(parsed);
          if (calls === undefined) return { kind: "schema", diagnosticCode: "tool_round_invalid" };
          if (calls.length === 0) {
            const output = textFromChat(parsed);
            return output === undefined || new TextEncoder().encode(output).byteLength > request.maxOutputBytes
              ? { kind: "schema", diagnosticCode: "final_output_invalid" }
              : { kind: "success", output };
          }
          const toolResults = executeToolCalls(calls);
          if (toolResults === undefined) return { kind: "schema", diagnosticCode: "tool_execution_invalid" };
          messages.push({ role: "assistant", tool_calls: toolResults.map((call) => ({ id: call.id, type: "function", function: { name: request.tool!.name, arguments: JSON.stringify(call.request) } })) });
          for (const call of toolResults) messages.push({ role: "tool", tool_call_id: call.id, content: call.output });
        }
        return { kind: "schema", diagnosticCode: "conversation_round_limit" };
      } catch (error) {
        return isAbort(error) ? { kind: "cancelled" } : { kind: "transient" };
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
