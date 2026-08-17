import { describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Provider, type ToolCall, type Usage } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { createPiCodexAdapter, piToolRequest } from "../src/providers/pi-adapter.js";
import { attemptRoute } from "../src/providers/attempts.js";
import { routeFor } from "../src/providers/routes.js";
import { ProviderOutputValidationError } from "../src/providers/types.js";
import type { ProviderInvocationLease, ProviderRequest, ProviderResponse, ProviderTool } from "../src/providers/types.js";

const model: Model<"openai-codex-responses"> = {
  id: "gpt-5.4", name: "fixture", api: "openai-codex-responses", provider: "openai-codex", baseUrl: "https://example.invalid", reasoning: true,
  input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000,
};

const provider: Provider<"openai-codex-responses"> = { ...openaiCodexProvider(), getModels: () => [model] };
const retryProvider: Provider<"openai-codex-responses"> = { ...provider, getModels: () => [{ ...model, id: routeFor("P1").primary.model }] };
const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function lease(tool?: ProviderTool): ProviderInvocationLease {
  let active = true;
  const base = {
    generation: 1,
    isActive: () => active,
    close: () => { active = false; },
    reserveToolBudget: () => active,
    reserveRawReadBytes: () => active,
    reserveToolResultBytes: () => active,
    reserveFetch: () => active,
  };
  return tool === undefined ? base : { ...base, tool };
}

function request(signal: AbortSignal, invocation: ProviderInvocationLease): ProviderRequest {
  const base = { routeId: "P1" as const, model: model.id, reasoning: "high" as const, prompt: "review", signal, maxOutputBytes: 1024, invocation };
  return invocation.tool === undefined ? base : { ...base, tool: invocation.tool };
}

function assistant(content: AssistantMessage["content"], stopReason: "toolUse" | "stop" = "stop"): AssistantMessage {
  return { role: "assistant", content, api: "openai-codex-responses", provider: "openai-codex", model: model.id, usage, stopReason, timestamp: 0 };
}

describe("Pi Codex adapter", () => {
  test("invokes the Pi stream and correlates sealed tool calls", async () => {
    const calls: object[] = [];
    const tool: ProviderTool = {
      name: "parang_bundle_read",
      call: (value) => { calls.push(value); return { entries: [] }; },
      transcript: () => ({ calls: [] }), transcriptDigest: () => "digest",
    };
    const invocation = lease(tool);
    let streamInvocations = 0;
    const adapter = createPiCodexAdapter({ provider, streamFn: (_model, context) => {
      streamInvocations++;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (context.messages.some((message) => message.role === "toolResult")) {
          const message = assistant([{ type: "text", text: "{\"version\":1}" }]);
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: "stop", message });
          return;
        }
        const toolCall: ToolCall = { type: "toolCall", id: "sealed-1", name: tool.name, arguments: { op: "list", args: { cursor: null, limit: 1 } } };
        const message = assistant([toolCall], "toolUse");
        stream.push({ type: "start", partial: message });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
        stream.push({ type: "done", reason: "toolUse", message });
      });
      return stream;
    } });
    await expect(adapter.invoke(request(new AbortController().signal, invocation), { value: "token" })).resolves.toEqual({ kind: "success", output: "{\"version\":1}" });
    expect(streamInvocations).toBe(2);
    expect(calls).toEqual([{ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 1 } }]);
  });

  test("rejects a Pi final response beyond the existing ProviderResponse byte bound", async () => {
    const invocation = lease();
    const adapter = createPiCodexAdapter({ provider, streamFn: () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const message = assistant([{ type: "text", text: "too-large" }]);
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    } });
    const bounded = { ...request(new AbortController().signal, invocation), maxOutputBytes: 3 };
    await expect(adapter.invoke(bounded, { value: "token" })).resolves.toEqual({ kind: "schema", diagnosticCode: "final_output_invalid" });
  });

  test("rejects Pi search queries larger than 512 UTF-8 bytes", () => {
    expect(piToolRequest({ op: "LIST", args: { cursor: null, limit: 1 } }, 0)).toEqual(
      { tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 1 } },
    );
    expect(piToolRequest({ op: "search", args: { query: "a".repeat(512), maxResults: 1 } }, 0)).toEqual(
      { tool: "parang_bundle_read", callIndex: 0, op: "search", args: { query: "a".repeat(512), maxResults: 1 } },
    );
    expect(piToolRequest({ op: "search", args: { query: "é".repeat(257), maxResults: 1 } }, 0)).toBeUndefined();
  });
  test("cancellation closes the invocation before delayed Pi work can settle", async () => {
    const controller = new AbortController();
    const invocation = lease();
    let streamStarted = false;
    const adapter = createPiCodexAdapter({ provider, streamFn: (_model, _context, options) => {
      streamStarted = true;
      const stream = createAssistantMessageEventStream();
      options?.signal?.addEventListener("abort", () => {
        const message = { ...assistant([]), stopReason: "aborted" as const, errorMessage: "cancelled" };
        stream.push({ type: "error", reason: "aborted", error: message });
      }, { once: true });
      return stream;
    } });
    const pending = adapter.invoke(request(controller.signal, invocation), { value: "token" });
    await Bun.sleep(0);
    controller.abort();
    await expect(pending).resolves.toEqual({ kind: "cancelled" });
    expect(streamStarted).toBe(true);
    expect(invocation.isActive()).toBe(false);
  });
});
  test("repairs retry 1 with a fresh Pi lease and tool authority", async () => {
    const toolCalls: string[] = [];
    const tools: ProviderTool[] = [];
    const outputs = ["invalid", "valid"];
    let activeOutput = "";
    const adapter = createPiCodexAdapter({ provider: retryProvider, streamFn: (_model, context) => {
      const hasToolResult = context.messages.some((message) => message.role === "toolResult");
      if (!hasToolResult) activeOutput = outputs.shift()!;
      const output = activeOutput;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (!context.messages.some((message) => message.role === "toolResult")) {
          const toolCall: ToolCall = { type: "toolCall", id: `call-${output}`, name: context.tools?.[0]?.name ?? "parang_bundle_read", arguments: { op: "list", args: {} } };
          const message = assistant([toolCall], "toolUse");
          stream.push({ type: "start", partial: message });
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
          stream.push({ type: "done", reason: "toolUse", message });
          return;
        }
        const message = assistant([{ type: "text", text: output }]);
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    } });
    let invocations = 0;
    const retryAdapter = {
      ...adapter,
      invoke: async (request: ProviderRequest, credential: { readonly value: string }): Promise<ProviderResponse> => invocations++ === 0
        ? Promise.resolve({ kind: "transient" as const, diagnosticCode: "response_failed" })
        : adapter.invoke(request, credential),
    };
    const outcome = await attemptRoute({ ...routeFor("P1"), fallbacks: [] }, {
      codex_oauth: retryAdapter,
      kimi_code_oauth: adapter,
      opencode_go_api: adapter,
      openrouter_api: adapter,
    }, { codex_oauth: { value: "token" } }, "review", {
      isCurrent: () => true,
      toolFactory: () => {
        const label = `lease-${tools.length}`;
        const tool: ProviderTool = {
          name: "parang_bundle_read",
          call: () => { toolCalls.push(label); return { entries: [] }; },
          transcript: () => ({ calls: [] }),
          transcriptDigest: () => label,
        };
        tools.push(tool);
        return tool;
      },
      outputValidator: (output) => {
        if (output !== "valid") throw new ProviderOutputValidationError("invalid", true);
        return output;
      },
    });
    expect(outcome).toEqual({
      kind: "success", output: "valid", providerId: "codex_oauth", model: routeFor("P1").primary.model,
      attempts: [
        { providerId: "codex_oauth", model: routeFor("P1").primary.model, retry: 0, outcome: "transient", diagnosticCode: "response_failed" },
        { providerId: "codex_oauth", model: routeFor("P1").primary.model, retry: 1, outcome: "schema" },
      ],
      acceptedTool: tools[2]!,
    });
    expect(toolCalls).toEqual(["lease-1", "lease-2"]);
  });

  test("Pi retry 1 accepts only one failed repair", async () => {
    const toolCalls: string[] = [];
    const outputs = ["invalid", "invalid"];
    let activeOutput = "";
    const adapter = createPiCodexAdapter({ provider: retryProvider, streamFn: (_model, context) => {
      const hasToolResult = context.messages.some((message) => message.role === "toolResult");
      if (!hasToolResult) activeOutput = outputs.shift()!;
      const output = activeOutput;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (!context.messages.some((message) => message.role === "toolResult")) {
          const toolCall: ToolCall = { type: "toolCall", id: `call-${output}-${toolCalls.length}`, name: context.tools?.[0]?.name ?? "parang_bundle_read", arguments: { op: "list", args: {} } };
          const message = assistant([toolCall], "toolUse");
          stream.push({ type: "start", partial: message });
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
          stream.push({ type: "done", reason: "toolUse", message });
          return;
        }
        const message = assistant([{ type: "text", text: output }]);
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    } });
    let toolIndex = 0;
    let invocations = 0;
    const retryAdapter = {
      ...adapter,
      invoke: async (request: ProviderRequest, credential: { readonly value: string }): Promise<ProviderResponse> => invocations++ === 0
        ? Promise.resolve({ kind: "transient" as const, diagnosticCode: "response_failed" })
        : adapter.invoke(request, credential),
    };
    const outcome = await attemptRoute({ ...routeFor("P1"), fallbacks: [] }, {
      codex_oauth: retryAdapter,
      kimi_code_oauth: adapter,
      opencode_go_api: adapter,
      openrouter_api: adapter,
    }, { codex_oauth: { value: "token" } }, "review", {
      isCurrent: () => true,
      toolFactory: () => {
        const label = `lease-${toolIndex++}`;
        return { name: "parang_bundle_read", call: () => { toolCalls.push(label); return { entries: [] }; }, transcript: () => ({ calls: [] }), transcriptDigest: () => label };
      },
      outputValidator: () => { throw new ProviderOutputValidationError("invalid", true); },
    });
    expect(outcome).toEqual({
      kind: "exhausted",
      attempts: [
        { providerId: "codex_oauth", model: routeFor("P1").primary.model, retry: 0, outcome: "transient", diagnosticCode: "response_failed" },
        { providerId: "codex_oauth", model: routeFor("P1").primary.model, retry: 1, outcome: "schema" },
        { providerId: "codex_oauth", model: routeFor("P1").primary.model, retry: 1, outcome: "schema", repaired: true, diagnosticCode: "corrected_envelope_validation_rejected" },
      ],
    });
    expect(toolCalls).toEqual(["lease-1", "lease-2"]);
  });
