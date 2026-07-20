import { expect, test } from "bun:test";

import { DEFAULT_PROVIDER_ROUTE_IDS_V1, DEFAULT_PROVIDER_ROUTES_V1, PROVIDERS } from "../contracts/review-policy-v1/policy.js";
import { attemptRoute, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "../src/providers/attempts.js";
import { ROUTES, routeFor } from "../src/providers/routes.js";
import {
  createHttpAdapters,
  MAX_TOOL_CALLS_PER_CONVERSATION,
  MAX_TOOL_REQUEST_BYTES_PER_CONVERSATION,
} from "../src/providers/http-adapters.js";
import { codexOutputSchema } from "../src/providers/codex-output-schema.js";
import { codexBody, codexToolRound, toolRequest } from "../src/providers/http-adapter-protocol.js";
import { ProviderOutputValidationError, type ProviderAdapterMap, type ProviderRequest, type ProviderResponse, type RouteConfig } from "../src/providers/types.js";
import { parseHex, parseUuid, type RouteOutputMetadata } from "../src/contracts/schemas.js";
import { runReview } from "../src/workers/review.js";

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
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "entry", offset: 0, length: 8193 } })).toBeUndefined();
  expect(toolRequest({ tool: "parang_bundle_read", callIndex: 0, op: "search", args: { query: "term", maxResults: 21 } })).toBeUndefined();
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
test("Codex Responses provider accepts 64 sealed tool calls and tells a 65th call to finalize", async () => {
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

  expect(MAX_TOOL_CALLS_PER_CONVERSATION).toBe(64);
  expect(MAX_TOOL_REQUEST_BYTES_PER_CONVERSATION).toBe(128 * 1024);
  await expect(invoke(64)).resolves.toEqual({
    response: { kind: "success", output: "complete" },
    requests: 65,
    executed: 64,
  });
  await expect(invoke(65)).resolves.toEqual({
    response: { kind: "success", output: "complete" },
    requests: 66,
    executed: 64,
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
