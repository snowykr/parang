import { expect, test } from "bun:test";

import { DEFAULT_PROVIDER_ROUTE_IDS_V1, DEFAULT_PROVIDER_ROUTES_V1, PROVIDERS } from "../contracts/review-policy-v1/policy.js";
import { attemptRoute, DEFAULT_RETRY_DELAY_MS, DEFAULT_TIMEOUT_MS, MAX_PROVIDER_BODY_BYTES, MAX_ROUTE_FETCHES, MAX_ROUTE_RAW_READ_BYTES, MAX_ROUTE_TOOL_CALLS, MAX_ROUTE_TOOL_REQUEST_BYTES, MAX_ROUTE_TOOL_RESULT_BYTES, MAX_ROUTE_TRANSMITTED_BODY_BYTES, MAX_TIMEOUT_MS } from "../src/providers/attempts.js";
import { ROUTES, routeFor } from "../src/providers/routes.js";
import {
  createHttpAdapters,
  MAX_TOOL_CALLS_PER_CONVERSATION,
  MAX_TOOL_REQUEST_BYTES_PER_CONVERSATION,
} from "../src/providers/http-adapters.js";
import { codexOutputSchema } from "../src/providers/codex-output-schema.js";
import { chatBody, codexBody, codexToolRound, toolRequest } from "../src/providers/http-adapter-protocol.js";
import { ProviderOutputValidationError, type ProviderAdapter, type ProviderAdapterMap, type ProviderRequest, type ProviderResponse, type RouteConfig } from "../src/providers/types.js";
import { parseHex, parseUuid, type RouteOutputMetadata } from "../src/contracts/schemas.js";
import { runReview } from "../src/workers/review.js";
import { runSynthesis } from "../src/workers/synthesis.js";

const route: RouteConfig = {
  routeId: "P1",
  primary: { providerId: "codex_oauth", model: "primary", reasoning: "high" },
  fallbacks: [{ providerId: "kimi_code_oauth", model: "fallback", reasoning: "medium" }],
};

function adapters(responses: Record<string, ProviderResponse[]>, calls?: string[]): ProviderAdapterMap {
  const adapter = (providerId: keyof ProviderAdapterMap) => ({
    providerId,
    invoke: async (request: ProviderRequest) => {
      calls?.push(providerId);
      expect(request.routeId).toBe("P1");
      expect(request.signal.aborted).toBeFalse();
      const response = responses[providerId]?.shift();
      if (!response) throw new Error(`Unexpected ${providerId} invocation`);
      return response;
    },
  });
  return {
    codex_oauth: adapter("codex_oauth"),
    kimi_code_oauth: adapter("kimi_code_oauth"),
    opencode_go_api: adapter("opencode_go_api"),
    openrouter_api: adapter("openrouter_api"),
  };
}

const credentials = { codex_oauth: { value: "one" }, kimi_code_oauth: { value: "two" } };
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}
test("Codex declaration exposes API-compatible closed bundle arguments", () => {
  const body = JSON.parse(codexBody({
    routeId: "P1", model: "gpt-5.6-terra", reasoning: "xhigh", prompt: "p", signal: new AbortController().signal, maxOutputBytes: 1_024,
    tool: { name: "parang_bundle_read", call: () => ({}), transcriptDigest: () => "d".repeat(64), transcript: () => ({ calls: [] }) },
  })) as { input: unknown; reasoning: unknown; tools: Array<{ strict?: boolean; parameters: { oneOf?: unknown; anyOf?: unknown; properties: { args: { additionalProperties: boolean; properties: Record<string, unknown> } } } }> };
  const declaration = body.tools[0];
  expect(body.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "p" }] }]);
  expect(body.reasoning).toEqual({ effort: "xhigh" });
  expect(declaration?.strict).toBeUndefined();
  expect(declaration?.parameters.oneOf).toBeUndefined();
  expect(declaration?.parameters.anyOf).toBeUndefined();
  expect(declaration?.parameters.properties.args.additionalProperties).toBeFalse();
  expect(Object.keys(declaration?.parameters.properties.args.properties ?? {}).sort()).toEqual(["cursor", "entryId", "length", "limit", "maxResults", "offset", "query"]);
});
test("Codex route schemas are closed and select the exact route envelope", () => {
  const expected = {
    P1: ["perspectiveId", "completion", "findings", "limitations"],
    P2: ["perspectiveId", "completion", "findings", "limitations"],
    P3: ["perspectiveId", "completion", "findings", "limitations"],
    P4: ["perspectiveId", "completion", "findings", "limitations"],
    P5: ["perspectiveId", "completion", "findings", "limitations"],
    Challenger1: ["results", "missedFindings"],
    Challenger2: ["result"],
    Synthesizer: ["summary", "limitations"],
  } as const;
  const kinds = { P1: "primary", P2: "primary", P3: "primary", P4: "primary", P5: "primary", Challenger1: "challenger1", Challenger2: "challenger2", Synthesizer: "synthesizer" } as const;
  for (const [routeId, fields] of Object.entries(expected)) {
    const schema = codexOutputSchema(routeId as keyof typeof expected) as { additionalProperties: boolean; required: string[]; properties: { kind: { type: string; const: string }; payload: { additionalProperties: boolean; required: string[] } } };
    expect(schema.additionalProperties).toBeFalse();
    expect(schema.required).toEqual(["schemaVersion", "runId", "inputDigest", "headSha", "baseSha", "kind", "payload"]);
    expect(schema.properties.kind).toEqual({ type: "string", const: kinds[routeId as keyof typeof kinds] });
    if (routeId.startsWith("P")) {
      const perspective = (schema as unknown as { properties: { payload: { properties: { perspectiveId: unknown } } } }).properties.payload.properties.perspectiveId;
      expect(perspective).toEqual({ type: "string", const: routeId });
    }
    expect(schema.properties.payload.additionalProperties).toBeFalse();
    expect(schema.properties.payload.required).toEqual([...fields]);
  }
  const primary = codexOutputSchema("P1") as { properties: { payload: { properties: { findings: { items: { additionalProperties: boolean; required: string[]; properties: { evidenceIds: { items: { maxLength: number } } } } } } } } };
  expect(primary.properties.payload.properties.findings.items.additionalProperties).toBeFalse();
  expect(primary.properties.payload.properties.findings.items.required).not.toContain("rawProvenance");
  expect(primary.properties.payload.properties.findings.items.properties.evidenceIds.items.maxLength).toBe(200);
  const binding = { runId: "11111111-1111-4111-8111-111111111111", inputDigest: "a".repeat(64), headSha: "b".repeat(40), baseSha: "c".repeat(40) };
  const bound = codexOutputSchema("P1", binding) as { properties: Record<string, unknown> };
  expect(bound.properties).toMatchObject({
    runId: { type: "string", const: binding.runId },
    inputDigest: { type: "string", const: binding.inputDigest },
    headSha: { type: "string", const: binding.headSha },
    baseSha: { type: "string", const: binding.baseSha },
  });
});

test("Codex-generated bundle calls validate only their matching closed argument contract", () => {
  const calls = codexToolRound({ output: [
    { type: "function_call", name: "parang_bundle_read", call_id: "list", arguments: "{\"tool\":\"parang_bundle_read\",\"callIndex\":0,\"op\":\"list\",\"args\":{\"cursor\":null,\"limit\":1}}" },
    { type: "function_call", name: "parang_bundle_read", call_id: "read", arguments: "{\"tool\":\"parang_bundle_read\",\"callIndex\":1,\"op\":\"read\",\"args\":{\"entryId\":\"entry\",\"offset\":0,\"length\":1}}" },
    { type: "function_call", name: "parang_bundle_read", call_id: "search", arguments: "{\"tool\":\"parang_bundle_read\",\"callIndex\":2,\"op\":\"search\",\"args\":{\"query\":\"term\",\"maxResults\":1}}" },
  ] });
  expect(calls?.calls.map((call) => toolRequest(call.arguments))).toEqual([
    { tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 1 } },
    { tool: "parang_bundle_read", callIndex: 1, op: "read", args: { entryId: "entry", offset: 0, length: 1 } },
    { tool: "parang_bundle_read", callIndex: 2, op: "search", args: { query: "term", maxResults: 1 } },
  ]);
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: {} })).toBeUndefined();
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 1, extra: true } })).toBeUndefined();
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 101 } })).toBeUndefined();
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "entry", offset: 0, length: 262_145 } })).toBeUndefined();
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "search", args: { query: "term", maxResults: 21 } })).toBeUndefined();
});
test("Chat and Codex provider read declarations bound length from 1 through 262144 bytes", () => {
  const request = {
    routeId: "P1" as const, model: "fake", reasoning: "high" as const, prompt: "p", signal: new AbortController().signal, maxOutputBytes: 1_024,
    tool: { name: "parang_bundle_read" as const, call: () => ({}), transcriptDigest: () => "d".repeat(64), transcript: () => ({ calls: [] }) },
  };
  type ReadDeclaration = { parameters: { properties: { args: { properties: { length: { minimum: number; maximum: number } } } } } };
  const declarations = [
    (JSON.parse(chatBody(request)) as { tools: Array<{ function: ReadDeclaration }> }).tools[0]?.function,
    (JSON.parse(codexBody(request)) as { tools: ReadDeclaration[] }).tools[0],
  ];
  for (const declaration of declarations) {
    expect(declaration?.parameters.properties.args.properties.length).toMatchObject({ type: "integer", minimum: 1, maximum: 262_144 });
  }
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "entry", offset: 0, length: 262_144 } })).toEqual(
    { tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "entry", offset: 0, length: 262_144 } },
  );
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "entry", offset: 0, length: 262_145 } })).toBeUndefined();
});
test("provider sends an exact 262144-byte read request to its sealed tool", async () => {
  const executed: unknown[] = [];
  let round = 0;
  const adapter = createHttpAdapters({
    fetch: (async () => {
      const item = round++ === 0
        ? { type: "function_call", name: "parang_bundle_read", call_id: "read", arguments: "{\"op\":\"read\",\"entryId\":\"entry\",\"offset\":0,\"length\":262144}" }
        : { type: "message", content: [{ type: "output_text", text: "done" }] };
      return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
    }) as unknown as typeof fetch,
  }).codex_oauth;
  await expect(adapter.invoke({ routeId: "P1", model: "fake", reasoning: "high", prompt: "p", signal: new AbortController().signal, maxOutputBytes: 1_024, tool: { name: "parang_bundle_read", call: (request) => { executed.push(request); return {}; }, transcriptDigest: () => "d".repeat(64), transcript: () => ({ calls: [] }) } }, { value: "credential" })).resolves.toEqual({ kind: "success", output: "done" });
  expect(executed).toEqual([{ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "entry", offset: 0, length: 262_144 } }]);
});
test("production-issued route ledger admits exactly 256 small fetches and denies the 257th through attemptRoute", async () => {
  const outcome = await attemptRoute({ ...route, fallbacks: [] }, {
    codex_oauth: {
      providerId: "codex_oauth",
      invoke: async (request) => {
        const ledger = request.invocation;
        if (ledger === undefined) throw new Error("Missing route ledger");
        expect(ledger.reserveToolBudget(MAX_ROUTE_TOOL_CALLS, MAX_ROUTE_TOOL_REQUEST_BYTES)).toBeTrue();
        expect(ledger.reserveToolBudget(1, 0)).toBeFalse();
        expect(ledger.reserveRawReadBytes(MAX_ROUTE_RAW_READ_BYTES)).toBeTrue();
        expect(ledger.reserveRawReadBytes(1)).toBeFalse();
        expect(ledger.reserveToolResultBytes(MAX_ROUTE_TOOL_RESULT_BYTES)).toBeTrue();
        expect(ledger.reserveToolResultBytes(1)).toBeFalse();
        for (let fetch = 0; fetch < MAX_ROUTE_FETCHES; fetch++) expect(ledger.reserveFetch(1)).toBeTrue();
        expect(ledger.reserveFetch(1)).toBeFalse();
        return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
      },
    },
    kimi_code_oauth: { providerId: "kimi_code_oauth", invoke: async () => ({ kind: "permanent" }) },
    opencode_go_api: { providerId: "opencode_go_api", invoke: async () => ({ kind: "permanent" }) },
    openrouter_api: { providerId: "openrouter_api", invoke: async () => ({ kind: "permanent" }) },
  }, { codex_oauth: { value: "credential" } }, "p", { isCurrent: () => true });
  expect(outcome).toEqual({ kind: "exhausted", attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema", diagnosticCode: "route_budget_exhausted" }] });
});
test("production-issued route ledger enforces provider-body and cumulative transmitted-body exact boundaries", async () => {
  const reservations: boolean[] = [];
  const outcome = await attemptRoute({ ...route, fallbacks: [] }, {
    codex_oauth: {
      providerId: "codex_oauth",
      invoke: async (request) => {
        const ledger = request.invocation;
        if (ledger === undefined) throw new Error("Missing route ledger");
        reservations.push(ledger.reserveFetch(MAX_PROVIDER_BODY_BYTES + 1));
        for (let body = 0; body < 16; body++) reservations.push(ledger.reserveFetch(MAX_PROVIDER_BODY_BYTES));
        reservations.push(ledger.reserveFetch(1));
        return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
      },
    },
    kimi_code_oauth: { providerId: "kimi_code_oauth", invoke: async () => ({ kind: "permanent" }) },
    opencode_go_api: { providerId: "opencode_go_api", invoke: async () => ({ kind: "permanent" }) },
    openrouter_api: { providerId: "openrouter_api", invoke: async () => ({ kind: "permanent" }) },
  }, { codex_oauth: { value: "credential" } }, "p", { isCurrent: () => true });
  expect(MAX_PROVIDER_BODY_BYTES).toBe(33_554_432);
  expect(MAX_ROUTE_TRANSMITTED_BODY_BYTES).toBe(536_870_912);
  expect(reservations).toEqual([false, ...Array.from({ length: 16 }, () => true), false]);
  expect(outcome).toEqual({ kind: "exhausted", attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema", diagnosticCode: "route_budget_exhausted" }] });
});
test("retry and fallback share route budget while receiving fresh sealed tools", async () => {
  const tools: object[] = [];
  const seen: Array<{ providerId: string; generation: number; tool: object | undefined }> = [];
  let primaryCalls = 0;
  const adapter = (providerId: keyof ProviderAdapterMap): ProviderAdapter => ({
    providerId,
    invoke: async (request) => {
      seen.push({ providerId, generation: request.invocation?.generation ?? -1, tool: request.tool });
      if (providerId === "codex_oauth" && primaryCalls === 0) {
        request.tool?.call({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 1 } });
      }
      if (providerId === "codex_oauth") {
        expect(request.invocation?.reserveToolBudget(primaryCalls++ === 0 ? 191 : 2, 0)).toBe(primaryCalls === 1);
        return primaryCalls === 1 ? { kind: "transient" } : { kind: "permanent" };
      }
      expect(request.invocation?.reserveToolBudget(1, 0)).toBeTrue();
      return { kind: "success", output: "done" };
    },
  });
  const outcome = await attemptRoute(route, {
    codex_oauth: adapter("codex_oauth"), kimi_code_oauth: adapter("kimi_code_oauth"),
    opencode_go_api: adapter("opencode_go_api"), openrouter_api: adapter("openrouter_api"),
  }, credentials, "p", {
    isCurrent: () => true,
    toolFactory: () => {
      const calls: unknown[] = [];
      const transcriptCalls: Array<{ status: "ok"; resultEntryIds: string[]; rawBytes: number }> = [];
      const tool = {
        name: "parang_bundle_read" as const,
        call: (request: unknown) => {
          calls.push(request);
          transcriptCalls.push({ status: "ok", resultEntryIds: [], rawBytes: 0 });
          return {};
        },
        transcriptDigest: () => "d".repeat(64),
        transcript: () => ({ calls: transcriptCalls }),
      };
      tools.push(tool);
      return tool;
    },
    clock: { now: () => 0, setTimeout: (callback, delay) => { if (delay === 1_000) callback(); return 0; }, clearTimeout: () => {} },
  });
  expect(outcome).toMatchObject({ kind: "success", providerId: "kimi_code_oauth" });
  expect(seen.map(({ generation }) => generation)).toEqual([1, 2, 3]);
  expect(new Set(seen.map(({ tool }) => tool)).size).toBe(3);
  expect(tools).toHaveLength(3);
  expect(outcome).toMatchObject({ acceptedTool: tools[2] });
  expect((tools[0] as { transcript(): { calls: readonly unknown[] } }).transcript().calls).toHaveLength(1);
  if (outcome.kind !== "success" || outcome.acceptedTool === undefined) throw new Error("Expected accepted fallback tool");
  expect(outcome.acceptedTool.transcript().calls).toEqual([]);
});
test("HTTP provider completes a sealed bundle tool-call round trip through injected fetch", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const toolCalls: unknown[] = [];
  const adapters = createHttpAdapters({
    endpoints: { kimi_code_oauth: "https://tool-server.invalid/v1/chat" },
    fetch: (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      if (requests.length === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { tool_calls: [{ id: "call-1", type: "function", function: { name: "parang_bundle_read", arguments: "{\"tool\":\"parang_bundle_read\",\"callIndex\":0,\"op\":\"list\",\"args\":{\"cursor\":null,\"limit\":1}}" } }] } }],
        }));
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "sealed result" } }] }));
    }) as unknown as typeof fetch,
  });

  const response = await adapters.kimi_code_oauth.invoke({
    routeId: "P1",
    model: "fake",
    reasoning: "high",
    prompt: "sealed prompt",
    signal: new AbortController().signal,
    maxOutputBytes: 1_024,
    tool: {
      name: "parang_bundle_read",
      call(request) { toolCalls.push(request); return { status: "ok", entries: [] }; },
      transcriptDigest: () => "d".repeat(64),
      transcript: () => ({ calls: [] }),
    },
  }, { value: "credential" });

  expect(response).toEqual({ kind: "success", output: "sealed result" });
  expect(toolCalls).toEqual([{ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 1 } }]);
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[0])).toContain("parang_bundle_read");
  expect(JSON.stringify(requests[1])).toContain("call-1");
});
test("Codex Responses provider canonicalizes minimal and flat list calls while ignoring model metadata", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const headers: Headers[] = [];
  const toolCalls: unknown[] = [];
  const adapters = createHttpAdapters({
    endpoints: { codex_oauth: "https://tool-server.invalid/v1/responses" },
    fetch: (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      headers.push(new Headers(init?.headers));
      const item = requests.length === 1
        ? { type: "function_call", name: "parang_bundle_read", call_id: "minimal-list", arguments: "{\"op\":\"list\"}" }
        : requests.length === 2
          ? { type: "function_call", name: "parang_bundle_read", call_id: "flat-list", arguments: "{\"tool\":\"model-supplied\",\"callIndex\":99,\"op\":\"LIST\",\"cursor\":null,\"limit\":null,\"entryId\":null,\"unrelated\":null}" }
          : { type: "message", content: [{ type: "output_text", text: "sealed Codex result" }] };
      return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
    }) as unknown as typeof fetch,
  });

  const response = await adapters.codex_oauth.invoke({
    routeId: "P1", model: "fake", reasoning: "high", prompt: "sealed prompt",
    signal: new AbortController().signal, maxOutputBytes: 1_024,
    tool: {
      name: "parang_bundle_read",
      call(request) { toolCalls.push(request); return { status: "ok", entries: [] }; },
      transcriptDigest: () => "d".repeat(64),
      transcript: () => ({ calls: [] }),
    },
  }, { value: "credential", accountId: "account-id" });

  expect(response).toEqual({ kind: "success", output: "sealed Codex result" });
  expect(toolCalls).toEqual([
    { tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 100 } },
    { tool: "parang_bundle_read", callIndex: 1, op: "list", args: { cursor: null, limit: 100 } },
  ]);
  expect(requests).toHaveLength(3);
  expect(requests[0]).toMatchObject({ model: "fake", store: false, stream: true });
  expect(requests[0]?.text).toMatchObject({
    format: { type: "json_schema", name: "parang_route_output", strict: true },
  });
  expect(requests[1]?.input).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "function_call", call_id: "minimal-list" }),
    expect.objectContaining({ type: "function_call_output", call_id: "minimal-list", output: JSON.stringify({ status: "ok", entries: [] }) }),
  ]));
  expect(requests[2]?.input).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "function_call", call_id: "flat-list" }),
    expect.objectContaining({ type: "function_call_output", call_id: "flat-list", output: JSON.stringify({ status: "ok", entries: [] }) }),
  ]));
  expect(headers[0]?.get("authorization")).toBe("Bearer credential");
  expect(headers[0]?.get("accept")).toBe("text/event-stream");
  expect(headers[0]?.get("openai-beta")).toBe("responses=experimental");
  expect(headers[0]?.get("originator")).toBe("pi");
  expect(headers[0]?.get("user-agent")).toBe("pi");
  expect(headers[0]?.get("chatgpt-account-id")).toBe("account-id");
});
test("Codex Responses provider returns a bounded malformed-read reason and accepts a same-conversation correction", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const executed: unknown[] = [];
  const adapter = createHttpAdapters({
    fetch: (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requests.push(JSON.parse(String(init?.body)));
      const item = requests.length === 1
        ? { type: "function_call", name: "parang_bundle_read", call_id: "bad-call", arguments: "{\"op\":\"read\",\"args\":{}}" }
        : requests.length === 2
          ? { type: "function_call", name: "parang_bundle_read", call_id: "corrected-call", arguments: "{\"op\":\"read\",\"entryId\":\"entry\",\"offset\":0,\"length\":1}" }
          : { type: "message", content: [{ type: "output_text", text: "corrected" }] };
      return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
    }) as unknown as typeof fetch,
  }).codex_oauth;

  const response = await adapter.invoke({
    routeId: "P1", model: "fake", reasoning: "high", prompt: "p",
    signal: new AbortController().signal, maxOutputBytes: 2_048,
    tool: {
      name: "parang_bundle_read",
      call: (toolRequest) => { executed.push(toolRequest); return {}; },
      transcriptDigest: () => "d".repeat(64),
      transcript: () => ({ calls: [] }),
    },
  }, { value: "credential" });

  expect(response).toEqual({ kind: "success", output: "corrected" });
  expect(executed).toEqual([{ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "entry", offset: 0, length: 1 } }]);
  expect(requests).toHaveLength(3);
  const correction = (requests[1]?.input as Array<{ type?: string; output?: string }>).find((item) => item.type === "function_call_output");
  expect(JSON.parse(correction?.output ?? "{}")).toEqual({
    ok: false,
    error: { code: "invalid_request", reason: "required_field" },
  });
});
test("Codex Responses provider continues a bounded incomplete response in the same conversation", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const adapter = createHttpAdapters({
    fetch: (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requests.push(JSON.parse(String(init?.body)));
      const item = { type: "message", content: [{ type: "output_text", text: requests.length === 1 ? "partial" : "complete" }] };
      const terminal = requests.length === 1 ? "response.incomplete" : "response.completed";
      return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: ${terminal}\ndata: ${JSON.stringify({ type: terminal })}\n\n`);
    }) as unknown as typeof fetch,
  }).codex_oauth;

  const response = await adapter.invoke({
    routeId: "P1", model: "fake", reasoning: "high", prompt: "p",
    signal: new AbortController().signal, maxOutputBytes: 2_048,
  }, { value: "credential" });

  expect(response).toEqual({ kind: "success", output: "complete" });
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1]?.input)).toContain("Continue the existing review");
});
test("Codex Responses provider accepts 192 sealed tool calls and tells a 193rd call to finalize", async () => {
  const invoke = async (toolCallRounds: number) => {
    let requests = 0;
    let executed = 0;
    const adapters = createHttpAdapters({
      fetch: (async () => {
        const item = requests++ < toolCallRounds
          ? {
            type: "function_call",
            name: "parang_bundle_read",
            call_id: `call-${requests}`,
            arguments: JSON.stringify({
              tool: "parang_bundle_read",
              callIndex: requests - 1,
              op: "list",
              args: { cursor: null, limit: 1 },
            }),
          }
          : { type: "message", content: [{ type: "output_text", text: "complete" }] };
        return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
      }) as unknown as typeof fetch,
    });
    const response = await adapters.codex_oauth.invoke({
      routeId: "P1", model: "fake", reasoning: "high", prompt: "p",
      signal: new AbortController().signal, maxOutputBytes: 1_024,
      tool: {
        name: "parang_bundle_read",
        call: () => { executed++; return { status: "ok" }; },
        transcriptDigest: () => "d".repeat(64),
        transcript: () => ({ calls: [] }),
      },
    }, { value: "credential" });
    return { response, requests, executed };
  };

  expect(MAX_TOOL_CALLS_PER_CONVERSATION).toBe(192);
  expect(MAX_TOOL_REQUEST_BYTES_PER_CONVERSATION).toBe(1_048_576);
  await expect(invoke(192)).resolves.toEqual({
    response: { kind: "success", output: "complete" },
    requests: 193,
    executed: 192,
  });
  await expect(invoke(193)).resolves.toEqual({
    response: { kind: "schema", diagnosticCode: "route_budget_exhausted" },
    requests: 193,
    executed: 192,
  });
});
test("raw provider tool arguments use their original bytes across chat and Codex invoke budgets", async () => {
  const rawArguments = (bytes: number) => {
    const prefix = "{\"op\":\"list\",\"ignored\":\"";
    return `${prefix}${"x".repeat(bytes - prefix.length - 2)}"}`;
  };
  const callsFor = (bytes: number) => [rawArguments(Math.floor(bytes / 2)), rawArguments(Math.ceil(bytes / 2))];
  const invokeChat = async (bytes: number) => {
    let executed = 0;
    let requests = 0;
    const adapter = createHttpAdapters({
      fetch: (async () => new Response(JSON.stringify(++requests === 1
        ? { choices: [{ message: { tool_calls: callsFor(bytes).map((rawArgument, index) => ({ id: `chat-${index}`, type: "function", function: { name: "parang_bundle_read", arguments: rawArgument } })) } }] }
        : { choices: [{ message: { content: "complete" } }] }))) as unknown as typeof fetch,
    }).kimi_code_oauth;
    const response = await adapter.invoke({
      routeId: "P1", model: "fake", reasoning: "high", prompt: "p", signal: new AbortController().signal, maxOutputBytes: 2_000_000,
      tool: { name: "parang_bundle_read", call: () => { executed++; return {}; }, transcriptDigest: () => "d".repeat(64), transcript: () => ({ calls: [] }) },
    }, { value: "credential" });
    return { response, executed };
  };
  const invokeCodex = async (bytes: number) => {
    let executed = 0;
    let requests = 0;
    const adapter = createHttpAdapters({
      fetch: (async () => {
        const output = ++requests === 1
          ? callsFor(bytes).map((rawArgument, index) => ({ type: "function_call", name: "parang_bundle_read", call_id: `codex-${index}`, arguments: rawArgument }))
          : [{ type: "message", content: [{ type: "output_text", text: "complete" }] }];
        return new Response(`${output.map((item) => `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`).join("")}event: response.completed\ndata: {"type":"response.completed"}\n\n`);
      }) as unknown as typeof fetch,
    }).codex_oauth;
    const response = await adapter.invoke({
      routeId: "P1", model: "fake", reasoning: "high", prompt: "p", signal: new AbortController().signal, maxOutputBytes: 2_000_000,
      tool: { name: "parang_bundle_read", call: () => { executed++; return {}; }, transcriptDigest: () => "d".repeat(64), transcript: () => ({ calls: [] }) },
    }, { value: "credential" });
    return { response, executed };
  };

  for (const invoke of [invokeChat, invokeCodex]) {
    await expect(invoke(MAX_ROUTE_TOOL_REQUEST_BYTES)).resolves.toEqual({ response: { kind: "success", output: "complete" }, executed: 2 });
    await expect(invoke(MAX_ROUTE_TOOL_REQUEST_BYTES + 1)).resolves.toEqual({
      response: { kind: "schema", diagnosticCode: "route_budget_exhausted" }, executed: 0,
    });
  }
});
test("production-issued Codex repair charges raw ignored tool metadata before canonicalization", async () => {
  const rawArguments = (bytes: number) => {
    const prefix = "{\"op\":\"list\",\"ignored\":\"";
    return `${prefix}${"x".repeat(bytes - prefix.length - 2)}"}`;
  };
  const repair = async (bytes: number) => {
    let requests = 0;
    let executed = 0;
    const adapter = createHttpAdapters({
      fetch: (async () => {
        const output = ++requests === 1
          ? [{ type: "message", content: [{ type: "output_text", text: "invalid" }] }]
          : requests === 2
            ? [rawArguments(Math.floor(bytes / 2)), rawArguments(Math.ceil(bytes / 2))].map((rawArgument, index) => ({ type: "function_call", name: "parang_bundle_read", call_id: `repair-${index}`, arguments: rawArgument }))
            : [{ type: "message", content: [{ type: "output_text", text: "valid" }] }];
        return new Response(`${output.map((item) => `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`).join("")}event: response.completed\ndata: {"type":"response.completed"}\n\n`);
      }) as unknown as typeof fetch,
    });
    const outcome = await attemptRoute({ ...route, fallbacks: [] }, adapter, { codex_oauth: { value: "credential" } }, "p", {
      isCurrent: () => true,
      maxOutputBytes: 2_000_000,
      outputValidator: (output) => {
        if (output === "invalid") throw new ProviderOutputValidationError("invalid", true);
        return output;
      },
      toolFactory: () => ({ name: "parang_bundle_read", call: () => { executed++; return {}; }, transcriptDigest: () => "d".repeat(64), transcript: () => ({ calls: [] }) }),
    });
    return { outcome, executed };
  };

  await expect(repair(MAX_ROUTE_TOOL_REQUEST_BYTES)).resolves.toMatchObject({ outcome: { kind: "success", output: "valid" }, executed: 2 });
  await expect(repair(MAX_ROUTE_TOOL_REQUEST_BYTES + 1)).resolves.toMatchObject({
    outcome: { kind: "exhausted", attempts: [
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema" },
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema", repaired: true, diagnosticCode: "route_budget_exhausted" },
    ] },
    executed: 0,
  });
});
test("route timeout defaults and caps at ten minutes without waiting", async () => {
  const scheduled: number[] = [];
  const outcome = await attemptRoute(route, adapters({
    codex_oauth: [{ kind: "success", output: "review" }],
  }), { codex_oauth: { value: "credential" } }, "prompt", {
    isCurrent: () => true,
    timeoutMs: MAX_TIMEOUT_MS + 1,
    clock: {
      now: () => 0,
      setTimeout: (_callback, delayMs) => { scheduled.push(delayMs); return 0; },
      clearTimeout: () => {},
    },
  });

  expect(DEFAULT_TIMEOUT_MS).toBe(600_000);
  expect(MAX_TIMEOUT_MS).toBe(600_000);
  expect(scheduled).toEqual([MAX_TIMEOUT_MS]);
  expect(outcome.kind).toBe("success");
});
test("timer expiry retries without relying on staleness", async () => {
  let expire!: () => void;
  let calls = 0;
  const outcome = await attemptRoute({ ...route, fallbacks: [] }, {
    codex_oauth: {
      providerId: "codex_oauth",
      invoke: async () => {
        calls++;
        if (calls === 1) {
          expire();
          return await new Promise<never>(() => {});
        }
        return { kind: "success", output: "review" };
      },
    },
    kimi_code_oauth: { providerId: "kimi_code_oauth", invoke: async () => ({ kind: "permanent" }) },
    opencode_go_api: { providerId: "opencode_go_api", invoke: async () => ({ kind: "permanent" }) },
    openrouter_api: { providerId: "openrouter_api", invoke: async () => ({ kind: "permanent" }) },
  }, { codex_oauth: { value: "credential" } }, "prompt", {
    isCurrent: () => true,
    timeoutMs: 2,
    clock: {
      now: () => 0,
      setTimeout: (callback, delay) => {
        if (delay === 2) expire = callback;
        else callback();
        return delay;
      },
      clearTimeout: () => {},
    },
  });
  expect(outcome).toMatchObject({
    kind: "success",
    providerId: "codex_oauth",
    attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "timeout" }],
  });
  expect(calls).toBe(2);
});
test("local expiry wins over an abort-aware adapter settlement and issues fresh retry and fallback leases", async () => {
  let expire!: () => void;
  const generations: number[] = [];
  const started = deferred();
  const outcomePromise = attemptRoute(route, {
    codex_oauth: {
      providerId: "codex_oauth",
      invoke: async (request) => {
        generations.push(request.invocation?.generation ?? -1);
        if (generations.length === 1) {
          started.resolve();
          return new Promise<ProviderResponse>((resolve) => request.signal.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true }));
        }
        return { kind: "permanent" };
      },
    },
    kimi_code_oauth: {
      providerId: "kimi_code_oauth",
      invoke: async (request) => {
        generations.push(request.invocation?.generation ?? -1);
        return { kind: "success", output: "fallback" };
      },
    },
    opencode_go_api: { providerId: "opencode_go_api", invoke: async () => ({ kind: "permanent" }) },
    openrouter_api: { providerId: "openrouter_api", invoke: async () => ({ kind: "permanent" }) },
  }, credentials, "prompt", {
    isCurrent: () => true,
    timeoutMs: 2,
    clock: {
      now: () => 0,
      setTimeout: (callback, delay) => {
        if (delay === 2) expire = callback;
        else callback();
        return delay;
      },
      clearTimeout: () => {},
    },
  });
  await started.promise;
  expire();
  await expect(outcomePromise).resolves.toMatchObject({
    kind: "success",
    providerId: "kimi_code_oauth",
    attempts: [
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "timeout" },
      { providerId: "codex_oauth", model: "primary", retry: 1, outcome: "permanent" },
    ],
  });
  expect(generations).toEqual([1, 2, 3]);
});
test("timeout revokes an abort-ignoring delayed FINAL response while current remains true", async () => {
  const started = deferred();
  const release = deferred();
  const finished = deferred();
  let expire!: () => void;
  let invocations = 0;
  let lateOutput: ProviderResponse | undefined;
  const toolCalls: unknown[] = [];
  const transcripts: Array<{ status: "ok"; resultEntryIds: string[]; rawBytes: number }> = [];
  const outcome = attemptRoute({ ...route, fallbacks: [] }, {
    codex_oauth: {
      providerId: "codex_oauth",
      invoke: async (request) => {
        if (invocations++ !== 0) return { kind: "permanent" };
        started.resolve();
        await release.promise;
        try {
          request.tool?.call({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 1 } });
        } catch (error) {
          expect(error).toMatchObject({ name: "AbortError" });
        }
        lateOutput = { kind: "success", output: "late FINAL" };
        finished.resolve();
        return lateOutput;
      },
    },
    kimi_code_oauth: { providerId: "kimi_code_oauth", invoke: async () => ({ kind: "permanent" }) },
    opencode_go_api: { providerId: "opencode_go_api", invoke: async () => ({ kind: "permanent" }) },
    openrouter_api: { providerId: "openrouter_api", invoke: async () => ({ kind: "permanent" }) },
  }, { codex_oauth: { value: "credential" } }, "prompt", {
    isCurrent: () => true,
    timeoutMs: 1,
    clock: {
      now: () => 0,
      setTimeout: (callback, delay) => {
        if (delay === 1) expire = callback;
        else callback();
        return delay;
      },
      clearTimeout: () => {},
    },
    toolFactory: () => ({
      name: "parang_bundle_read",
      call: (request) => { toolCalls.push(request); transcripts.push({ status: "ok", resultEntryIds: [], rawBytes: 0 }); return {}; },
      transcript: () => ({ calls: transcripts }),
      transcriptDigest: () => "d".repeat(64),
    }),
  });
  await started.promise;
  expire();
  await expect(outcome).resolves.toEqual({
    kind: "exhausted",
    attempts: [
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "timeout" },
      { providerId: "codex_oauth", model: "primary", retry: 1, outcome: "permanent" },
    ],
  });
  release.resolve();
  await finished.promise;
  expect(lateOutput).toEqual({ kind: "success", output: "late FINAL" });
  expect(toolCalls).toEqual([]);
  expect(transcripts).toEqual([]);
});
test("Codex Responses provider accepts ordered text SSE output and omits account header for opaque tokens", async () => {
  let headers: Headers | undefined;
  const adapters = createHttpAdapters({
    fetch: (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      headers = new Headers(init?.headers);
      const one = { type: "message", content: [{ type: "output_text", text: "first " }] };
      const two = { type: "message", content: [{ type: "output_text", text: "second" }] };
      return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: one })}\n\nevent: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: two })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
    }) as unknown as typeof fetch,
  });
  const response = await adapters.codex_oauth.invoke({ routeId: "P1", model: "fake", reasoning: "high", prompt: "p", signal: new AbortController().signal, maxOutputBytes: 1_024 }, { value: "opaque" });
  expect(response).toEqual({ kind: "success", output: "first second" });
  expect(headers?.has("chatgpt-account-id")).toBeFalse();
});
test("Codex Responses provider rejects malformed or incomplete SSE streams", async () => {
  const streams = ["event: response.completed\ndata: nope\n\n", "event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"item\":{}}\n\n"];
  const adapters = createHttpAdapters({
    fetch: (async () => new Response(streams.shift())) as unknown as typeof fetch,
  });
  const request = { routeId: "P1" as const, model: "fake", reasoning: "high" as const, prompt: "p", signal: new AbortController().signal, maxOutputBytes: 1_024 };
  await expect(adapters.codex_oauth.invoke(request, { value: "opaque" })).resolves.toEqual({ kind: "schema", diagnosticCode: "response_protocol_invalid" });
  await expect(adapters.codex_oauth.invoke(request, { value: "opaque" })).resolves.toEqual({ kind: "schema", diagnosticCode: "response_protocol_invalid" });
});

test("runtime routes preserve policy target order and per-target reasoning", () => {
  expect(ROUTES.map((routeConfig) => routeConfig.routeId)).toEqual([...DEFAULT_PROVIDER_ROUTE_IDS_V1]);
  for (const routeId of DEFAULT_PROVIDER_ROUTE_IDS_V1) {
    const runtime = routeFor(routeId);
    const policy = DEFAULT_PROVIDER_ROUTES_V1[routeId];
    expect(runtime.primary).toEqual({ providerId: policy.primary.provider, model: policy.primary.model, reasoning: policy.primary.reasoning });
    expect(runtime.fallbacks).toEqual(policy.fallbacks.map((target) => ({ providerId: target.provider, model: target.model, reasoning: target.reasoning })));
  }
});
test("every policy route selects each available provider with its own model and reasoning", async () => {
  const calls: Array<{ providerId: string; routeId: string; model: string; reasoning: string }> = [];
  const adapter = (providerId: keyof ProviderAdapterMap) => ({
    providerId,
    invoke: async (request: ProviderRequest): Promise<ProviderResponse> => {
      calls.push({ providerId, routeId: request.routeId, model: request.model, reasoning: request.reasoning });
      return { kind: "success", output: "review" };
    },
  });
  const availableAdapters = {
    codex_oauth: adapter("codex_oauth"),
    kimi_code_oauth: adapter("kimi_code_oauth"),
    opencode_go_api: adapter("opencode_go_api"),
    openrouter_api: adapter("openrouter_api"),
  };
  const expectedCalls: Array<{ providerId: string; routeId: string; model: string; reasoning: string }> = [];
  for (const providerId of PROVIDERS) {
    for (const routeId of DEFAULT_PROVIDER_ROUTE_IDS_V1) {
      const route = routeFor(routeId);
      const target = [route.primary, ...route.fallbacks].find((candidate) => candidate.providerId === providerId);
      if (target === undefined) throw new Error(`Missing ${providerId} route target for ${routeId}`);
      const outcome = await attemptRoute(route, availableAdapters, { [providerId]: { value: providerId } }, "prompt", { isCurrent: () => true });
      expect(outcome).toMatchObject({ kind: "success", providerId, model: target.model });
      expectedCalls.push({ providerId, routeId, model: target.model, reasoning: target.reasoning });
    }
  }
  expect(calls).toEqual(expectedCalls);
});

test("provider retries a transient primary result before using a successful fallback", async () => {
  const outcome = await attemptRoute(route, adapters({
    codex_oauth: [{ kind: "transient" }, { kind: "permanent" }],
    kimi_code_oauth: [{ kind: "success", output: "review" }],
  }), credentials, "prompt", { isCurrent: () => true });

  expect(outcome).toEqual({
    kind: "success", output: "review", providerId: "kimi_code_oauth", model: "fallback",
    attempts: [
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "transient" },
      { providerId: "codex_oauth", model: "primary", retry: 1, outcome: "permanent" },
    ],
  });
});
test("schema-invalid output advances directly to a fallback without retrying the same target", async () => {
  const calls: string[] = [];
  const outcome = await attemptRoute(route, adapters({
    codex_oauth: [{ kind: "success", output: "invalid" }],
    kimi_code_oauth: [{ kind: "success", output: "valid" }],
  }, calls), credentials, "prompt", {
    isCurrent: () => true,
    outputValidator: (output) => {
      if (output !== "valid") throw new ProviderOutputValidationError("invalid output");
      return { parsed: output };
    },
  });

  expect(outcome).toEqual({
    kind: "success", output: { parsed: "valid" }, providerId: "kimi_code_oauth", model: "fallback",
    attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema" }],
  });
  expect(calls).toEqual(["codex_oauth", "kimi_code_oauth"]);
});
test("validator programming exceptions propagate without fallback", async () => {
  const defect = new Error("validator defect");
  await expect(attemptRoute(route, adapters({
    codex_oauth: [{ kind: "success", output: "invalid" }],
    kimi_code_oauth: [{ kind: "success", output: "valid" }],
  }), credentials, "prompt", {
    isCurrent: () => true,
    outputValidator: () => { throw defect; },
  })).rejects.toBe(defect);
});

test("provider exhausts all configured retries and fallbacks without inventing success", async () => {
  const outcome = await attemptRoute(route, adapters({
    codex_oauth: [{ kind: "timeout" }, { kind: "timeout" }],
    kimi_code_oauth: [{ kind: "auth" }],
  }), credentials, "prompt", { isCurrent: () => true });

  expect(outcome).toEqual({
    kind: "exhausted",
    attempts: [
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "timeout" },
      { providerId: "codex_oauth", model: "primary", retry: 1, outcome: "timeout" },
      { providerId: "kimi_code_oauth", model: "fallback", retry: 0, outcome: "auth" },
    ],
  });
});
test("missing provider credentials are recorded without invoking a provider", async () => {
  const calls: string[] = [];
  const injected = adapters({
    codex_oauth: [{ kind: "success", output: "unexpected" }],
    kimi_code_oauth: [{ kind: "success", output: "review" }],
  }, calls);

  await expect(attemptRoute(route, injected, { kimi_code_oauth: { value: "injected" } }, "prompt", { isCurrent: () => true })).resolves.toEqual({
    kind: "success", output: "review", providerId: "kimi_code_oauth", model: "fallback",
    attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "auth" }],
  });
  expect(calls).toEqual(["kimi_code_oauth"]);
});
test("Codex repairs one validator-rejected envelope on the same target", async () => {
  const bodies: Record<string, unknown>[] = [];
  const adapters = createHttpAdapters({
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const text = bodies.length === 1 ? "invalid" : "valid";
      const item = { type: "message", content: [{ type: "output_text", text }] };
      return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
    }) as unknown as typeof fetch,
  });
  const outcome = await attemptRoute(route, adapters, credentials, "prompt", {
    isCurrent: () => true,
    outputValidator: (output) => {
      if (output !== "valid") throw new ProviderOutputValidationError("invalid envelope", true);
      return output;
    },
  });
  expect(outcome).toMatchObject({ kind: "success", output: "valid", providerId: "codex_oauth", model: "primary" });
  expect(bodies).toHaveLength(2);
  const continuation = bodies[1]?.input as Array<{ content?: Array<{ text?: string }>; type?: string }>;
  expect(continuation).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "message", content: [{ type: "output_text", text: "invalid" }] }),
  ]));
  const correction = continuation.at(-1)?.content?.[0]?.text;
  expect(correction).toContain("correct_final_envelope");
  expect(correction).not.toContain("invalid envelope");
});

test("an invalid Codex correction falls through once and parse failures do not repair", async () => {
  let calls = 0;
  const httpAdapters = createHttpAdapters({
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      const body = JSON.parse(String(init?.body)) as { input?: unknown };
      if (body.input !== undefined) {
        const item = { type: "message", content: [{ type: "output_text", text: "invalid" }] };
        return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "valid" } }] }));
    }) as unknown as typeof fetch,
  });
  const outcome = await attemptRoute(route, httpAdapters, credentials, "prompt", {
    isCurrent: () => true,
    outputValidator: (output) => {
      if (output !== "valid") throw new ProviderOutputValidationError("invalid envelope", true);
      return output;
    },
  });
  expect(outcome).toMatchObject({ kind: "success", output: "valid", providerId: "kimi_code_oauth" });
  expect(outcome.attempts).toEqual([
    { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema" },
    {
      providerId: "codex_oauth",
      model: "primary",
      retry: 0,
      outcome: "schema",
      repaired: true,
      diagnosticCode: "corrected_envelope_validation_rejected",
    },
  ]);
  expect(calls).toBe(3);

  const repairFailure = adapters({ codex_oauth: [{ kind: "success", output: "invalid" }] });
  (repairFailure.codex_oauth as { repair: NonNullable<typeof repairFailure.codex_oauth.repair> }).repair = async () => (
    { kind: "transient", diagnosticCode: "response_server_failure" }
  );
  const repairFailureOutcome = await attemptRoute({ ...route, fallbacks: [] }, repairFailure, credentials, "prompt", {
    isCurrent: () => true,
    outputValidator: () => { throw new ProviderOutputValidationError("invalid envelope", true); },
  });
  expect(repairFailureOutcome).toEqual({
    kind: "exhausted",
    attempts: [
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema" },
      {
        providerId: "codex_oauth",
        model: "primary",
        retry: 0,
        outcome: "transient",
        repaired: true,
        diagnosticCode: "response_server_failure",
      },
    ],
  });

  calls = 0;
  const malformed = createHttpAdapters({
    fetch: (async () => {
      calls++;
      return new Response("event: response.completed\ndata: {}");
    }) as unknown as typeof fetch,
  });
  await attemptRoute({ ...route, fallbacks: [] }, malformed, credentials, "prompt", {
    isCurrent: () => true,
    outputValidator: () => { throw new Error("must not run"); },
  });
  expect(calls).toBe(1);
});
test("repair records the target retry that produced the rejected envelope", async () => {
  const immediateRetryClock = {
    now: () => 0,
    setTimeout: (callback: () => void, delayMs: number) => {
      if (delayMs === DEFAULT_RETRY_DELAY_MS) queueMicrotask(callback);
      return delayMs;
    },
    clearTimeout: () => {},
  };
  const repairSuccess = adapters({ codex_oauth: [{ kind: "transient" }, { kind: "success", output: "invalid" }] });
  (repairSuccess.codex_oauth as { repair: NonNullable<typeof repairSuccess.codex_oauth.repair> }).repair = async () => ({ kind: "success", output: "valid" });
  await expect(attemptRoute({ ...route, fallbacks: [] }, repairSuccess, credentials, "prompt", {
    isCurrent: () => true,
    clock: immediateRetryClock,
    outputValidator: (output) => {
      if (output !== "valid") throw new ProviderOutputValidationError("invalid envelope", true);
      return output;
    },
  })).resolves.toEqual({
    kind: "success",
    output: "valid",
    providerId: "codex_oauth",
    model: "primary",
    attempts: [
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "transient" },
      { providerId: "codex_oauth", model: "primary", retry: 1, outcome: "schema" },
    ],
  });

  const repairFailure = adapters({ codex_oauth: [{ kind: "transient" }, { kind: "success", output: "invalid" }] });
  (repairFailure.codex_oauth as { repair: NonNullable<typeof repairFailure.codex_oauth.repair> }).repair = async () => (
    { kind: "transient", diagnosticCode: "response_server_failure" }
  );
  await expect(attemptRoute({ ...route, fallbacks: [] }, repairFailure, credentials, "prompt", {
    isCurrent: () => true,
    clock: immediateRetryClock,
    outputValidator: () => { throw new ProviderOutputValidationError("invalid envelope", true); },
  })).resolves.toEqual({
    kind: "exhausted",
    attempts: [
      { providerId: "codex_oauth", model: "primary", retry: 0, outcome: "transient" },
      { providerId: "codex_oauth", model: "primary", retry: 1, outcome: "schema" },
      {
        providerId: "codex_oauth",
        model: "primary",
        retry: 1,
        outcome: "transient",
        repaired: true,
        diagnosticCode: "response_server_failure",
      },
    ],
  });
});
test("synthesis records one empty terminal outcome before Challenger1 admission", async () => {
  let prompts = 0;
  const metadata: RouteOutputMetadata = {
    runId: parseUuid("11111111-1111-4111-8111-111111111111"),
    inputDigest: parseHex("b".repeat(64), 64, 64),
    headSha: parseHex("a".repeat(40), 40, 40),
    baseSha: parseHex("c".repeat(40), 40, 40),
  };
  const outcome = await runSynthesis({
    adapters: adapters({}),
    credentials: { codex_oauth: { value: "credential" } },
    isCurrent: async () => false,
    expectedOutput: metadata,
    primary: new Map(),
    challengerOnePrompt: async () => { prompts++; return "unexpected"; },
    challengerTwoPrompts: async () => { throw new Error("unexpected"); },
    synthesizerPrompt: async () => { throw new Error("unexpected"); },
    toolForRoute: () => ({ name: "parang_bundle_read", call: () => ({}), transcript: () => ({ calls: [] }), transcriptDigest: () => "d".repeat(64) }),
  });
  expect(outcome).toEqual({ kind: "stale", attempts: [{ kind: "cancelled", attempts: [] }] });
  expect(prompts).toBe(0);
});
test("stale and cancelled validation paths do not invoke Codex repair", async () => {
  let repairs = 0;
  let validatorCalls = 0;
  const map = adapters({ codex_oauth: [{ kind: "success", output: "invalid" }] });
  (map.codex_oauth as { repair: NonNullable<typeof map.codex_oauth.repair> }).repair = async () => {
    repairs++;
    return { kind: "success", output: "valid" };
  };
  let currentChecks = 0;
  const stale = await attemptRoute({ ...route, fallbacks: [] }, map, credentials, "prompt", {
    isCurrent: () => ++currentChecks <= 3,
    outputValidator: () => {
      validatorCalls++;
      throw new ProviderOutputValidationError("invalid envelope", true);
    },
  });
  expect(stale).toEqual({
    kind: "cancelled",
    attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema" }],
  });
  expect(validatorCalls).toBe(1);
  expect(repairs).toBe(0);

  const controller = new AbortController();
  const cancellationMap = adapters({ codex_oauth: [{ kind: "success", output: "invalid" }] });
  (cancellationMap.codex_oauth as { repair: NonNullable<typeof cancellationMap.codex_oauth.repair> }).repair = async () => {
    repairs++;
    return { kind: "success", output: "valid" };
  };
  const cancelled = await attemptRoute({ ...route, fallbacks: [] }, cancellationMap, credentials, "prompt", {
    signal: controller.signal,
    isCurrent: () => true,
    outputValidator: () => {
      controller.abort();
      throw new ProviderOutputValidationError("invalid envelope", true);
    },
  });
  expect(cancelled).toEqual({
    kind: "cancelled",
    attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema" }],
  });
  expect(repairs).toBe(0);
});
test("stale or cancelled in-flight repairs cannot accept corrected output or tools", async () => {
  const run = async (cancel: (controller: AbortController, stale: () => void) => void) => {
    let current = true;
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const repairStarted = new Promise<void>((resolve) => { started = resolve; });
    const controller = new AbortController();
    const map = adapters({ codex_oauth: [{ kind: "success", output: "invalid" }] });
    (map.codex_oauth as { repair: NonNullable<typeof map.codex_oauth.repair> }).repair = async () => {
      started();
      await pending;
      return { kind: "success", output: "valid" };
    };
    const outcomePromise = attemptRoute({ ...route, fallbacks: [] }, map, credentials, "prompt", {
      signal: controller.signal,
      isCurrent: () => current,
      toolFactory: () => ({ name: "parang_bundle_read", call: () => ({}), transcript: () => ({ calls: [] }), transcriptDigest: () => "d".repeat(64) }),
      outputValidator: (output) => {
        if (output !== "valid") throw new ProviderOutputValidationError("invalid envelope", true);
        return output;
      },
    });
    await repairStarted;
    cancel(controller, () => { current = false; });
    release();
    return outcomePromise;
  };

  await expect(run((_controller, stale) => stale())).resolves.toEqual({ kind: "cancelled", attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema" }] });
  await expect(run((controller) => controller.abort())).resolves.toEqual({ kind: "cancelled", attempts: [{ providerId: "codex_oauth", model: "primary", retry: 0, outcome: "schema" }] });
});
test("review repair eligibility excludes bound-context and route identity failures", async () => {
  const metadata: RouteOutputMetadata = {
    runId: parseUuid("11111111-1111-4111-8111-111111111111"),
    inputDigest: parseHex("b".repeat(64), 64, 64),
    headSha: parseHex("a".repeat(40), 40, 40),
    baseSha: parseHex("c".repeat(40), 40, 40),
  };
  const outputFor = (routeId: string) => JSON.stringify({
    schemaVersion: 1, ...metadata, kind: "primary",
    payload: { perspectiveId: routeId, completion: "COMPLETE", findings: [], limitations: [] },
  });
  const run = async (firstOutput: string) => {
    let repairs = 0;
    let first = true;
    const adapter = {
      providerId: "codex_oauth" as const,
      invoke: async (request: ProviderRequest) => {
        const output = first ? firstOutput : outputFor(request.routeId);
        first = false;
        return { kind: "success" as const, output };
      },
      repair: async (request: ProviderRequest) => {
        repairs++;
        return { kind: "success" as const, output: outputFor(request.routeId) };
      },
    };
    const map: ProviderAdapterMap = {
      codex_oauth: adapter,
      kimi_code_oauth: { providerId: "kimi_code_oauth", invoke: async () => ({ kind: "permanent" }) },
      opencode_go_api: { providerId: "opencode_go_api", invoke: async () => ({ kind: "permanent" }) },
      openrouter_api: { providerId: "openrouter_api", invoke: async () => ({ kind: "permanent" }) },
    };
    return { outcome: await runReview({
      adapters: map, credentials: { codex_oauth: { value: "credential" } }, isCurrent: async () => true,
      expectedOutput: metadata, cloneAndBuildPrompt: async () => "prompt",
      toolForRoute: () => ({ name: "parang_bundle_read", call: () => ({}), transcript: () => ({ calls: [] }), transcriptDigest: () => "d".repeat(64) }),
    }), repairs };
  };

  expect((await run("{")).repairs).toBe(1);
  const metadataMismatch = JSON.stringify({ schemaVersion: 1, ...metadata, runId: "22222222-2222-4222-8222-222222222222", kind: "primary", payload: { perspectiveId: "P1", completion: "COMPLETE", findings: [], limitations: [] } });
  const mismatched = await run(metadataMismatch);
  expect(mismatched.repairs).toBe(0);
  expect(mismatched.outcome).toMatchObject({ kind: "exhausted", routeId: "P1" });
  const wrongPerspective = await run(outputFor("P2"));
  expect(wrongPerspective.repairs).toBe(0);
  expect(wrongPerspective.outcome).toMatchObject({ kind: "exhausted", routeId: "P1" });
  const wrongKind = await run(JSON.stringify({ schemaVersion: 1, ...metadata, kind: "challenger1", payload: { results: [], missedFindings: [] } }));
  expect(wrongKind.repairs).toBe(0);
  expect(wrongKind.outcome).toMatchObject({ kind: "exhausted", routeId: "P1" });
});
test("abort-ignoring Codex fetches cannot use a revoked lease", async () => {
  const run = async (revoke: (controller: AbortController, timeout: () => void, stale: () => void) => void) => {
    const started = deferred();
    const release = deferred();
    const finished = deferred();
    const controller = new AbortController();
    const calls: unknown[] = [];
    const transcripts: Array<{ status: "ok"; resultEntryIds: string[]; rawBytes: number }> = [];
    const posts: Record<string, unknown>[] = [];
    let current = true;
    let timeout!: () => void;
    const adapter = createHttpAdapters({
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        posts.push(JSON.parse(String(init?.body)));
        started.resolve();
        await release.promise;
        finished.resolve();
        const item = { type: "function_call", name: "parang_bundle_read", call_id: "late", arguments: "{\"op\":\"list\",\"cursor\":null,\"limit\":1}" };
        return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
      }) as unknown as typeof fetch,
    });
    const outcome = attemptRoute({ ...route, fallbacks: [] }, adapter, credentials, "p", {
      signal: controller.signal,
      isCurrent: () => current,
      timeoutMs: 1,
      clock: {
        now: () => 0,
        setTimeout: (callback, delay) => {
          if (delay === 1) timeout = callback;
          else callback();
          return 0;
        },
        clearTimeout: () => {},
      },
      toolFactory: () => ({
        name: "parang_bundle_read",
        call: (request) => { calls.push(request); transcripts.push({ status: "ok", resultEntryIds: [], rawBytes: 0 }); return { evidence: "late" }; },
        transcript: () => ({ calls: transcripts }),
        transcriptDigest: () => "d".repeat(64),
      }),
    });
    await started.promise;
    revoke(controller, timeout, () => { current = false; });
    release.resolve();
    await finished.promise;
    return { outcome: await outcome, calls, transcripts, posts };
  };

  const timedOut = await run((_controller, timeout, stale) => { stale(); timeout(); });
  expect(timedOut.outcome).toEqual({ kind: "cancelled", attempts: [] });
  expect(timedOut.calls).toEqual([]);
  expect(timedOut.transcripts).toEqual([]);
  expect(timedOut.posts).toHaveLength(1);
  expect(timedOut.posts.flatMap((body) => body.input as unknown[])).not.toContainEqual(expect.objectContaining({ type: "function_call_output" }));

  const cancelled = await run((controller) => controller.abort());
  expect(cancelled.outcome).toEqual({ kind: "cancelled", attempts: [] });
  expect(cancelled.calls).toEqual([]);
  expect(cancelled.transcripts).toEqual([]);
  expect(cancelled.posts).toHaveLength(1);
  expect(cancelled.posts.flatMap((body) => body.input as unknown[])).not.toContainEqual(expect.objectContaining({ type: "function_call_output" }));
});
test("Codex repair re-reads evidence using only its fresh accepted tool", async () => {
  const bodies: Record<string, unknown>[] = [];
  const tools: object[] = [];
  const toolCalls: unknown[][] = [];
  const toolTranscripts: Array<Array<{ status: "ok"; resultEntryIds: string[]; rawBytes: number }>> = [];
  let round = 0;
  const adapters = createHttpAdapters({
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const currentRound = round++;
      const item = currentRound === 0
        ? { type: "message", content: [{ type: "output_text", text: "invalid" }] }
        : currentRound === 1
          ? { type: "function_call", name: "parang_bundle_read", call_id: "fresh-read", arguments: "{\"tool\":\"parang_bundle_read\",\"callIndex\":0,\"op\":\"read\",\"args\":{\"entryId\":\"evidence\",\"offset\":0,\"length\":1}}" }
          : { type: "message", content: [{ type: "output_text", text: "valid" }] };
      return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n`);
    }) as unknown as typeof fetch,
  });
  const outcome = await attemptRoute({ ...route, fallbacks: [] }, adapters, credentials, "p", {
    isCurrent: () => true,
    toolFactory: () => {
      const calls: unknown[] = [];
      const transcript: Array<{ status: "ok"; resultEntryIds: string[]; rawBytes: number }> = [];
      const tool = {
        name: "parang_bundle_read" as const,
        call: (request: unknown) => {
          calls.push(request);
          transcript.push({ status: "ok", resultEntryIds: ["evidence"], rawBytes: 1 });
          return { entryId: "evidence", text: "fresh" };
        },
        transcript: () => ({ calls: transcript }),
        transcriptDigest: () => "d".repeat(64),
      };
      tools.push(tool);
      toolCalls.push(calls);
      toolTranscripts.push(transcript);
      return tool;
    },
    outputValidator: (output) => {
      if (output !== "valid") throw new ProviderOutputValidationError("invalid envelope", true);
      return output;
    },
  });
  expect(outcome).toMatchObject({ kind: "success", output: "valid", acceptedTool: tools[1] });
  expect(tools).toHaveLength(2);
  expect(toolCalls[0]).toEqual([]);
  expect(toolTranscripts[0]).toEqual([]);
  expect(toolCalls[1]).toEqual([{ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "evidence", offset: 0, length: 1 } }]);
  expect(toolTranscripts[1]).toEqual([{ status: "ok", resultEntryIds: ["evidence"], rawBytes: 1 }]);
  expect(bodies).toHaveLength(3);
  expect(JSON.stringify(bodies[2]?.input)).toContain("fresh");
});
