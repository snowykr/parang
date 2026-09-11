import { afterEach, expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, AssistantMessageEvent, Context, Model } from "@gajae-code/ai/types";
import { streamSimple, z } from "@gajae-code/ai/core";
import { streamPiNative } from "@gajae-code/ai/providers/pi-native-client";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import {
  startReviewModelGateway,
  startReviewModelRelay,
  type ReviewModelGatewayHandle,
  type ReviewModelInvoke,
  type ReviewModelRelayHandle,
} from "../src/runtime/review-model-transport.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

const modelId = "fixture-local-model";
const context: Context = { messages: [{ role: "user", content: "Review this 日本語", timestamp: 1 }] };

function message(
  content: AssistantMessage["content"] = [],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-responses",
    provider: "fixture",
    model: modelId,
    content,
    stopReason,
    timestamp: 2,
    usage: {
      input: 7,
      output: 11,
      cacheRead: 2,
      cacheWrite: 3,
      totalTokens: 23,
      cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
    },
  };
}

function completed(final = message([{ type: "text", text: "local response" }])): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  stream.push({ type: "start", partial: message() });
  stream.push({ type: "done", reason: "stop", message: final });
  stream.end();
  return stream;
}

async function socketPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "parang-model-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "model.sock");
}

async function gateway(
  invoke: ReviewModelInvoke = () => completed(),
  maxRequestBytes?: number,
): Promise<ReviewModelGatewayHandle> {
  const handle = await startReviewModelGateway({
    socketPath: await socketPath(),
    allowedModelIds: [modelId],
    invoke,
    ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
  });
  cleanup.push(() => handle.stop());
  return handle;
}

async function relay(gateway: ReviewModelGatewayHandle): Promise<ReviewModelRelayHandle> {
  const handle = await startReviewModelRelay({ socketPath: gateway.socketPath });
  cleanup.push(() => handle.stop());
  return handle;
}

function request(handle: ReviewModelGatewayHandle, body: unknown, extra: RequestInit = {}): Promise<Response> {
  return fetch(handle.endpoint, {
    unix: handle.socketPath,
    proxy: "",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...extra,
  });
}

function childModel(baseUrl: string): Model<Api> {
  return {
    id: modelId,
    name: "Local fixture",
    api: "openai-responses",
    provider: "fixture",
    transport: "pi-native",
    baseUrl,
    reasoning: true,
    input: ["text"],
    contextWindow: 200_000,
    maxTokens: 4000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

async function deadline<T>(promise: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Local model operation stalled")), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function rawStatus(target: { path: string } | { host: string; port: number }, wire: string): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const socket = createConnection(target);
    let received = "";
    socket.setTimeout(2000, () => socket.destroy(new Error("Local HTTP response stalled")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(wire));
    socket.on("data", (bytes) => {
      received += bytes.toString();
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(received)?.[1];
      if (status !== undefined) {
        socket.destroy();
        resolve(Number(status));
      }
    });
    socket.on("end", () => reject(new Error("Local HTTP connection ended without a status")));
  });
}

test("unmodified native client preserves Unicode, large tool payloads, usage and model API over Unix plus loopback", async () => {
  const text = "한글 日本語 café 𐍈\n".repeat(2000);
  const toolCall = {
    type: "toolCall" as const,
    id: "tool-local",
    name: "read",
    arguments: { text, path: "src/日本語.ts" },
  };
  const final = message([{ type: "text", text }, toolCall], "toolUse");
  let seenContext: Context | undefined;
  const host = await gateway((_id, received) => {
    seenContext = received;
    const stream = new AssistantMessageEventStream();
    const partial = message([{ type: "text", text }]);
    stream.push({ type: "start", partial: message() });
    stream.push({ type: "text_start", contentIndex: 0, partial: message([{ type: "text", text: "" }]) });
    stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
    stream.push({ type: "text_end", contentIndex: 0, content: text, partial });
    stream.push({ type: "toolcall_start", contentIndex: 1, partial: final });
    stream.push({ type: "toolcall_delta", contentIndex: 1, delta: JSON.stringify(toolCall.arguments), partial: final });
    stream.push({ type: "toolcall_end", contentIndex: 1, toolCall, partial: final });
    stream.push({ type: "done", reason: "toolUse", message: final });
    stream.end();
    return stream;
  });
  const bridge = await relay(host);
  const sent: Context = {
    messages: [{ role: "user", content: text, timestamp: 1 }],
    tools: [
      {
        name: "read",
        description: "Read local text",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ],
  };
  const client = streamPiNative(childModel(bridge.baseUrl), sent);
  const events: AssistantMessageEvent[] = [];
  await deadline(
    (async () => {
      for await (const event of client) events.push(event);
    })(),
  );
  expect(await client.result()).toEqual(final);
  expect(seenContext).toEqual(sent);
  expect(events.find((event) => event.type === "text_delta")).toMatchObject({ delta: text });
  expect(events.find((event) => event.type === "toolcall_end")).toMatchObject({ toolCall });
  expect(Buffer.byteLength(JSON.stringify(toolCall.arguments))).toBeGreaterThan(16 * 1024);
  expect(Buffer.byteLength(JSON.stringify(sent))).toBeGreaterThan(16 * 1024);
  expect(new URL(bridge.baseUrl).hostname).toBe("127.0.0.1");
  expect((await lstat(host.socketPath)).mode & 0o777).toBe(0o600);
});

test("native client converts nested Zod tool parameters to safe JSON Schema before the real gateway", async () => {
  const parameters = z
    .object({
      payload: z
        .object({
          verdict: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
          findings: z.array(
            z
              .object({
                path: z.string().min(1),
                severity: z.enum(["warning", "error"]),
                line: z.number().int().min(1).optional(),
              })
              .strict(),
          ),
          summary: z.string().optional(),
        })
        .strict(),
      dryRun: z.boolean().optional(),
    })
    .strict();
  const tool = {
    name: "submit_review_result",
    description: "Submit structured review findings",
    parameters,
    strict: true,
    execute: () => {
      throw new Error("Harness tool must not execute in model transport");
    },
    harnessState: { notJson: 1n },
  };
  let received: Context | undefined;
  const final = message([{ type: "text", text: "Schema received without executing the tool." }]);
  const host = await gateway((_id, context) => {
    received = context;
    return completed(final);
  });
  const bridge = await relay(host);
  const client = streamPiNative(childModel(bridge.baseUrl), { ...context, tools: [tool] });
  expect(await deadline(client.result())).toEqual(final);
  expect(received?.tools).toHaveLength(1);
  expect(received?.tools?.[0]).toEqual({
    name: tool.name,
    description: tool.description,
    strict: true,
    parameters: {
      type: "object",
      properties: {
        payload: {
          type: "object",
          properties: {
            verdict: { type: "string", enum: ["APPROVED", "CHANGES_REQUESTED"] },
            findings: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  path: { type: "string", minLength: 1 },
                  severity: { type: "string", enum: ["warning", "error"] },
                  line: { type: "integer", minimum: 1 },
                },
                required: ["path", "severity"],
                additionalProperties: false,
              },
            },
            summary: { type: "string" },
          },
          required: ["verdict", "findings"],
          additionalProperties: false,
        },
        dryRun: { type: "boolean" },
      },
      required: ["payload"],
      additionalProperties: false,
    },
  });
  const wireParameters = received!.tools![0]!.parameters;
  expect(JSON.parse(JSON.stringify(wireParameters))).toEqual(wireParameters);
  for (const key of ["def", "_def", "_zod", "parse", "safeParse", "toJSONSchema"]) {
    expect(JSON.stringify(wireParameters)).not.toContain(`"${key}"`);
  }
});

test("native model stream survives twelve seconds without a first chunk and completes exact nonuniform text", async () => {
  const chunks = [
    "First finding: src/日本語.ts:7\n",
    "Second finding: café case = 42.\n",
    "Final verdict: reviewed 𐍈.",
  ];
  const text = chunks.join("");
  const final = message([{ type: "text", text }]);
  let providerAborted = false;
  const host = await gateway((_id, _context, _options, signal) => {
    const source = new AssistantMessageEventStream();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      source.push({ type: "start", partial: message() });
      source.push({ type: "text_start", contentIndex: 0, partial: message([{ type: "text", text: "" }]) });
      let accumulated = "";
      for (const delta of chunks) {
        accumulated += delta;
        source.push({
          type: "text_delta",
          contentIndex: 0,
          delta,
          partial: message([{ type: "text", text: accumulated }]),
        });
      }
      source.push({ type: "text_end", contentIndex: 0, content: text, partial: final });
      source.push({ type: "done", reason: "stop", message: final });
      source.end();
    }, 12_000);
    const abort = () => {
      providerAborted = true;
      clearTimeout(timer);
      source.fail(new Error("Delayed model request was aborted"));
    };
    signal.addEventListener("abort", abort, { once: true });
    cleanup.push(async () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    });
    return source;
  });
  const bridge = await relay(host);
  const started = performance.now();
  const client = streamPiNative(childModel(bridge.baseUrl), context);
  const events: AssistantMessageEvent[] = [];
  for await (const event of client) events.push(event);
  expect(await client.result()).toEqual(final);
  expect(performance.now() - started).toBeGreaterThanOrEqual(11_000);
  expect(providerAborted).toBeFalse();
  expect(events.map((event) => event.type)).toEqual([
    "start",
    "text_start",
    "text_delta",
    "text_delta",
    "text_delta",
    "text_end",
    "done",
  ]);
  expect(events.filter((event) => event.type === "text_delta").map((event) => event.delta)).toEqual(chunks);
}, 20_000);

test("snapshots allowed IDs and excludes client credentials, headers, callbacks and session/routing controls", async () => {
  const allowed = new Set([modelId]);
  const calls: Array<Parameters<ReviewModelInvoke>> = [];
  const host = await startReviewModelGateway({
    socketPath: await socketPath(),
    allowedModelIds: allowed,
    invoke: (...args) => {
      calls.push(args);
      return completed();
    },
  });
  cleanup.push(() => host.stop());
  allowed.add("not-granted");
  const response = await request(
    host,
    {
      modelId,
      model: { id: "not-granted", baseUrl: "http://unreachable.invalid", headers: { authorization: "fake" } },
      context: { ...context, headers: { authorization: "fake" }, baseUrl: "http://unreachable.invalid" },
      options: {
        temperature: 0,
        topP: 0.9,
        maxTokens: 2048,
        stopSequences: ["끝"],
        reasoning: "high",
        thinkingBudgets: { high: 1000 },
        toolChoice: { type: "function", function: { name: "read" }, headers: { injected: "fake" } },
        cacheRetention: "short",
        serviceTier: "default",
        disableReasoning: false,
        apiKey: "fake-client-key",
        headers: { authorization: "fake", "x-untrusted": "fake" },
        fetch: "http://unreachable.invalid",
        baseUrl: "http://unreachable.invalid",
        signal: { aborted: true },
        onPayload: "fake",
        onResponse: "fake",
        onAuthError: "fake",
        onStreamCreated: "fake",
        onSseEvent: "fake",
        sessionId: "another-review",
        providerSessionState: {},
        metadata: { user_id: "another-review" },
        execHandlers: {},
        cursorExecHandlers: {},
        cursorOnToolResult: "fake",
        attemptScope: {},
        fallbackManaged: true,
        maxRetryDelayMs: 0,
        streamIdleTimeoutMs: 0,
        preferWebsockets: true,
      },
    },
    {
      headers: {
        "content-type": "application/json",
        authorization: "Bearer fake",
        "x-target-url": "http://unreachable.invalid",
      },
    },
  );
  expect(response.status).toBe(200);
  await response.text();
  expect(calls).toHaveLength(1);
  expect(calls[0]?.[0]).toBe(modelId);
  expect(calls[0]?.[1]).toEqual(context);
  expect(calls[0]?.[2] as unknown).toEqual({
    temperature: 0,
    topP: 0.9,
    maxTokens: 2048,
    stopSequences: ["끝"],
    reasoning: "high",
    thinkingBudgets: { high: 1000 },
    toolChoice: { type: "function", name: "read" },
    cacheRetention: "short",
    serviceTier: "default",
    disableReasoning: false,
  });
  expect(calls[0]?.[3]).toBeInstanceOf(AbortSignal);
  const denied = await request(host, { modelId: "not-granted", context });
  expect(denied.status).toBe(403);
  await denied.text();
  expect(calls).toHaveLength(1);
});

test("rejects nonexact endpoints, methods, CONNECT and unknown models without invoking a provider", async () => {
  let calls = 0;
  const host = await gateway(() => {
    calls++;
    return completed();
  });
  const bridge = await relay(host);
  for (const baseUrl of [host.baseUrl, bridge.baseUrl]) {
    const unix = baseUrl === host.baseUrl ? host.socketPath : undefined;
    for (const path of [
      "/",
      "/admin",
      "/auth-broker",
      "/github",
      "/v1/pi/stream/",
      "/v1/pi/stream?target=http://unreachable.invalid",
      "/v1/pi/%73tream",
    ]) {
      const response = await fetch(`${baseUrl}${path}`, {
        ...(unix === undefined ? {} : { unix }),
        proxy: "",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId, context }),
      });
      expect(response.status).toBe(404);
      await response.text();
    }
    for (const method of ["GET", "PUT", "OPTIONS", "DELETE"]) {
      const response = await fetch(`${baseUrl}/v1/pi/stream`, {
        ...(unix === undefined ? {} : { unix }),
        proxy: "",
        method,
      });
      expect(response.status).toBe(405);
      await response.text();
    }
    const target = unix === undefined ? { host: "127.0.0.1", port: Number(new URL(baseUrl).port) } : { path: unix };
    const status = await rawStatus(
      target,
      "CONNECT /v1/pi/stream HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    expect([400, 405]).toContain(status);
    const emptyQuery = await rawStatus(
      target,
      "POST /v1/pi/stream? HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    expect(emptyQuery).toBe(404);
  }
  const denied = await fetch(bridge.endpoint, {
    proxy: "",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ modelId: "denied", context }),
  });
  expect(denied.status).toBe(403);
  await denied.text();
  expect(calls).toBe(0);
});

test.each(
  [
    null,
    [],
    {},
    { model: { id: modelId }, context },
    { modelId, context: { messages: null } },
    { modelId, context: { messages: [null] } },
    { modelId, context: { ...context, systemPrompt: [1] } },
    { modelId, context: { ...context, tools: [null] } },
    { modelId, context, options: [] },
    { modelId, context, stream: false },
    { modelId, context, stream: "true" },
    ...[
      { temperature: "hot" },
      { maxTokens: 0 },
      { stopSequences: [7] },
      { reasoning: "unsupported" },
      { thinkingBudgets: { headers: "injected" } },
      { toolChoice: { type: "url", url: "http://unreachable.invalid" } },
      { disableReasoning: "yes" },
    ].map((options) => ({ modelId, context, options })),
  ].map((body) => ({ body })),
)("denies malformed native model request %j", async ({ body }) => {
  let calls = 0;
  const host = await gateway(() => {
    calls++;
    return completed();
  });
  const response = await request(host, body);
  expect(response.status).toBe(400);
  await response.text();
  expect(calls).toBe(0);
});

test("rejects invalid JSON, UTF-8, compression and byte overflow including chunked requests", async () => {
  let calls = 0;
  const host = await gateway(() => {
    calls++;
    return completed();
  }, 512);
  const json = JSON.stringify({ modelId, context });
  const exactBody = json + " ".repeat(512 - Buffer.byteLength(json));
  const exact = await request(host, null, { body: exactBody });
  expect(exact.status).toBe(200);
  await exact.text();
  const oneOver = await request(host, null, { body: `${exactBody} ` });
  expect(oneOver.status).toBe(413);
  await oneOver.text();
  calls = 0;
  for (const body of ["{broken", new Uint8Array([0xc3, 0x28])]) {
    const response = await fetch(host.endpoint, {
      unix: host.socketPath,
      proxy: "",
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(response.status).toBe(400);
    await response.text();
  }
  const compressed = await request(
    host,
    { modelId, context },
    { headers: { "content-type": "application/json", "content-encoding": "gzip" } },
  );
  expect(compressed.status).toBe(415);
  await compressed.text();
  const wrongType = await request(host, { modelId, context }, { headers: { "content-type": "text/plain" } });
  expect(wrongType.status).toBe(415);
  await wrongType.text();
  const tooLarge = await request(host, {
    modelId,
    context: { messages: [{ role: "user", content: "界".repeat(200), timestamp: 1 }] },
  });
  expect(tooLarge.status).toBe(413);
  await tooLarge.text();
  const chunk = "x".repeat(600);
  const status = await rawStatus(
    { path: host.socketPath },
    [
      "POST /v1/pi/stream HTTP/1.1",
      "Host: localhost",
      "Content-Type: application/json",
      "Transfer-Encoding: chunked",
      "Connection: close",
      "",
      chunk.length.toString(16),
      chunk,
      "0",
      "",
      "",
    ].join("\r\n"),
  );
  expect(status).toBe(413);
  expect(calls).toBe(0);
});

test("relay drops request/response headers and cannot follow Unix backend redirects", async () => {
  const path = await socketPath();
  const requests: Array<{ url: string; headers: Headers }> = [];
  const backend = Bun.serve({
    unix: path,
    fetch: async (request) => {
      requests.push({ url: request.url, headers: new Headers(request.headers) });
      await request.text();
      return new Response("must not follow", {
        status: 302,
        headers: { location: "http://unreachable.invalid", "set-cookie": "fake" },
      });
    },
  });
  cleanup.push(() => backend.stop(true));
  await chmod(path, 0o600);
  const bridge = await startReviewModelRelay({ socketPath: path });
  cleanup.push(() => bridge.stop());
  const response = await fetch(bridge.endpoint, {
    proxy: "",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "fake", "x-target": "http://unreachable.invalid" },
    body: JSON.stringify({ modelId, context }),
  });
  expect(response.status).toBe(502);
  expect(response.headers.has("set-cookie")).toBeFalse();
  expect(response.headers.has("location")).toBeFalse();
  await response.text();
  expect(requests).toHaveLength(1);
  expect(new URL(requests[0]!.url).pathname).toBe("/v1/pi/stream");
  expect(requests[0]!.headers.has("authorization")).toBeFalse();
  expect(requests[0]!.headers.has("x-target")).toBeFalse();
});

test.each([
  "throw",
  "fail",
  "missing-terminal",
] as const)("provider %s is an explicit error, never a fake successful completion", async (mode) => {
  const host = await gateway(() => {
    if (mode === "throw") throw new Error("host-private-value");
    const stream = new AssistantMessageEventStream();
    if (mode === "fail") stream.fail(new Error("host-private-value"));
    else stream.end();
    return stream;
  });
  const bridge = await relay(host);
  const client = streamPiNative(childModel(bridge.baseUrl), context);
  if (mode === "throw") {
    await expect(deadline(client.result())).rejects.toThrow("Model relay upstream failure (upstream_error, HTTP 502)");
  } else {
    const result = await deadline(client.result());
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe("Model provider stream failed");
    expect(JSON.stringify(result)).not.toContain("host-private-value");
  }
});

test("canonical provider error remains a native terminal failure", async () => {
  const final = { ...message([], "error"), errorMessage: "deterministic provider refusal", errorStatus: 429 };
  const host = await gateway(() => {
    const source = new AssistantMessageEventStream();
    source.push({ type: "error", reason: "error", error: final });
    return source;
  });
  const bridge = await relay(host);
  expect(await deadline(streamPiNative(childModel(bridge.baseUrl), context).result())).toEqual(final);
});

function authFixtureSse(text: string, failAfterOutput: boolean): Response {
  const itemId = "msg_auth_fixture";
  const item = {
    type: "message",
    id: itemId,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events: unknown[] = [
    { type: "response.created", response: { id: "resp_auth_fixture", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    {
      type: "response.content_part.added",
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    { type: "response.output_text.delta", item_id: itemId, output_index: 0, content_index: 0, delta: text },
  ];
  if (failAfterOutput) {
    // OpenAI's SSE parser turns this provider error envelope into typed auth
    // failure facts. The fixture never authors AssistantMessage failure facts.
    events.push({
      error: {
        type: "authentication_error",
        code: "invalid_api_key",
        message: "Credential expired after visible output",
      },
    });
  } else {
    events.push(
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_auth_fixture",
          status: "completed",
          output: [item],
          usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 },
        },
      },
    );
  }
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

test.each([
  "refresh-success",
  "repeated-401",
  "forbidden",
  "post-output-auth",
  "abort-refresh",
] as const)("host-only native transport auth refresh: %s", async (mode) => {
  const oldKey = "fixture-host-old-key-not-a-credential";
  const newKey = "fixture-host-new-key-not-a-credential";
  const visibleText = "Provider output before any further action: 日本語 42.";
  const providerRequests: Array<{ method: string; path: string; authorization: string | null; body: string }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      providerRequests.push({
        method: request.method,
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        body: await request.text(),
      });
      if (mode === "post-output-auth") return authFixtureSse(visibleText, true);
      if (mode === "refresh-success" && providerRequests.length === 2) return authFixtureSse(visibleText, false);
      const forbidden = mode === "forbidden";
      return Response.json(
        {
          error: {
            type: forbidden ? "permission_error" : "authentication_error",
            code: forbidden ? "forbidden" : "invalid_api_key",
            message: forbidden ? "This model is forbidden" : "Credential expired before output",
          },
        },
        { status: forbidden ? 403 : 401 },
      );
    },
  });
  cleanup.push(() => server.stop(true));
  const { transport: _transport, ...providerModel } = childModel(`${server.url.origin}/v1`);
  const refreshEntered = Promise.withResolvers<void>();
  const refreshFinished = Promise.withResolvers<void>();
  const refreshCalls: Array<{ provider: string; oldKey: string; status: unknown }> = [];
  const hostArguments: Array<Parameters<ReviewModelInvoke>> = [];
  const providerStreams: AssistantMessageEventStream[] = [];
  const host = await gateway((id, received, options, signal) => {
    hostArguments.push([id, received, options, signal]);
    // Credential refresh belongs to this trusted host adapter. streamSimple's
    // public callback permits ONE replay; provider-owned retries are disabled.
    // Managed fallback disables onAuthError, so this tests a distinct host
    // ownership policy, not native fallback or deployed OAuth token refresh.
    const source = streamSimple(providerModel, received, {
      ...options,
      signal,
      apiKey: oldKey,
      requestMaxRetries: 0,
      streamMaxRetries: 0,
      fetch: (input, init) => fetch(input, { ...init, proxy: "" }),
      onAuthError: async (provider, key, error) => {
        refreshCalls.push({ provider, oldKey: key, status: (error as { status?: unknown }).status });
        refreshEntered.resolve();
        try {
          if (mode === "abort-refresh") {
            await new Promise<never>((_resolve, reject) => {
              const abort = () => reject(signal.reason);
              if (signal.aborted) abort();
              else signal.addEventListener("abort", abort, { once: true });
            });
          }
          return newKey;
        } finally {
          refreshFinished.resolve();
        }
      },
    });
    providerStreams.push(source);
    return source;
  });
  const bridge = await relay(host);
  const wireRequests: string[] = [];
  const wireResponseChunks: string[] = [];
  const responseDecoder = new TextDecoder();
  const caller = new AbortController();
  const client = streamPiNative(childModel(bridge.baseUrl), context, {
    signal: caller.signal,
    fetch: async (input, init) => {
      const outgoing = new Request(input, init);
      wireRequests.push(
        JSON.stringify({
          url: outgoing.url,
          headers: Object.fromEntries(outgoing.headers),
          body: await outgoing.clone().text(),
        }),
      );
      const response = await fetch(outgoing, { proxy: "" });
      if (response.body === null) throw new Error("Native auth fixture response has no stream");
      return new Response(
        response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              wireResponseChunks.push(responseDecoder.decode(chunk, { stream: true }));
              controller.enqueue(chunk);
            },
            flush() {
              wireResponseChunks.push(responseDecoder.decode());
            },
          }),
        ),
        { status: response.status, headers: response.headers },
      );
    },
  });
  const result = client.result().then(
    (value) => ({ type: "message" as const, value }),
    (error) => ({ type: "rejection" as const, error }),
  );
  const events: AssistantMessageEvent[] = [];
  const drained = (async () => {
    try {
      for await (const event of client) events.push(event);
      return { type: "complete" as const };
    } catch (error) {
      return { type: "rejection" as const, error };
    }
  })();
  if (mode === "abort-refresh") {
    await deadline(refreshEntered.promise);
    caller.abort(new DOMException("Auth refresh caller cancelled", "AbortError"));
    await deadline(refreshFinished.promise);
  }
  const outcome = await deadline(result);
  const drain = await deadline(drained);
  expect(events.filter((event) => event.type === "done")).toHaveLength(mode === "refresh-success" ? 1 : 0);
  if (mode === "abort-refresh") {
    if (outcome.type === "message") expect(outcome.value.stopReason).toBe("aborted");
    else expect(outcome.error).toBeInstanceOf(Error);
    expect(hostArguments[0]?.[3].aborted).toBeTrue();
  } else {
    expect(drain.type).toBe("complete");
    if (outcome.type !== "message") throw outcome.error;
    expect(outcome.value.stopReason).toBe(mode === "refresh-success" ? "stop" : "error");
    expect(events.filter((event) => event.type === "error")).toHaveLength(mode === "refresh-success" ? 0 : 1);
    if (mode === "refresh-success" || mode === "post-output-auth") {
      expect(events.filter((event) => event.type === "text_delta").map((event) => event.delta)).toEqual([visibleText]);
      expect(outcome.value.content).toContainEqual(expect.objectContaining({ type: "text", text: visibleText }));
    } else {
      expect(outcome.value.errorStatus).toBe(mode === "forbidden" ? 403 : 401);
    }
    if (mode === "post-output-auth") {
      expect(outcome.value.transportFailure?.providerCode).toBe("invalid_api_key");
      expect(events.findIndex((event) => event.type === "text_delta")).toBeLessThan(
        events.findIndex((event) => event.type === "error"),
      );
    }
  }
  const retries = mode === "refresh-success" || mode === "repeated-401";
  expect(providerRequests.map((request) => request.authorization)).toEqual(
    retries ? [`Bearer ${oldKey}`, `Bearer ${newKey}`] : [`Bearer ${oldKey}`],
  );
  expect(refreshCalls).toEqual(
    mode === "forbidden" || mode === "post-output-auth"
      ? []
      : [{ provider: providerModel.provider, oldKey, status: 401 }],
  );
  expect(hostArguments).toHaveLength(1);
  expect(hostArguments[0]?.[1]).toEqual(context);
  for (const key of ["apiKey", "onAuthError", "fetch", "headers", "providerSessionState"]) {
    expect(Object.hasOwn(hostArguments[0]![2], key)).toBeFalse();
  }
  expect(providerStreams).toHaveLength(1);
  expect(providerStreams[0]?.done).toBeTrue();
  expect(wireRequests).toHaveLength(1);
  for (const request of providerRequests) {
    expect({ method: request.method, path: request.path }).toEqual({ method: "POST", path: "/v1/responses" });
    expect(request.body).not.toContain(oldKey);
    expect(request.body).not.toContain(newKey);
  }
  const childSurfaces = [
    ...wireRequests,
    wireResponseChunks.join(""),
    JSON.stringify(events),
    JSON.stringify({ context: hostArguments[0]?.[1], options: hostArguments[0]?.[2] }),
  ];
  for (const surface of childSurfaces) {
    expect(surface).not.toContain(oldKey);
    expect(surface).not.toContain(newKey);
    expect(surface).not.toContain("onAuthError");
  }
});

test.each([
  "client-abort",
  "gateway-stop",
  "relay-stop",
] as const)("native client does not report success when cancellation propagates via %s", async (mode) => {
  const host = await gateway(() => {
    const source = new AssistantMessageEventStream();
    source.push({ type: "start", partial: message() });
    return source;
  });
  const bridge = await relay(host);
  const controller = new AbortController();
  const client = streamPiNative(childModel(bridge.baseUrl), context, { signal: controller.signal });
  const outcome = client.result().then(
    (result) => ({ type: "message" as const, result }),
    (error) => ({ type: "rejection" as const, error }),
  );
  const events = client[Symbol.asyncIterator]();
  expect((await deadline(events.next())).value?.type).toBe("start");
  if (mode === "client-abort") controller.abort();
  if (mode === "gateway-stop") await deadline(host.stop());
  if (mode === "relay-stop") await deadline(bridge.stop());
  const settled = await deadline(outcome);
  if (settled.type === "message") {
    expect(["aborted", "error"]).toContain(settled.result.stopReason);
  } else {
    expect(settled.error).toBeInstanceOf(Error);
  }
  await events.return?.();
});

test.each([
  "client-abort",
  "body-cancel",
  "gateway-stop",
  "relay-stop",
] as const)("propagates %s to host signal and disposes a waiting provider", async (mode) => {
  let resolveAborted!: () => void;
  const aborted = new Promise<void>((resolve) => {
    resolveAborted = resolve;
  });
  let source: AssistantMessageEventStream | undefined;
  let hostSignal: AbortSignal | undefined;
  const host = await gateway((_id, _context, _options, signal) => {
    hostSignal = signal;
    signal.addEventListener("abort", resolveAborted, { once: true });
    source = new AssistantMessageEventStream();
    source.push({ type: "start", partial: message() });
    return source;
  });
  const bridge = await relay(host);
  const controller = new AbortController();
  const response = await deadline(
    fetch(bridge.endpoint, {
      proxy: "",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ modelId, context }),
      signal: controller.signal,
    }),
  );
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await deadline(reader.read())).value)).toContain('"type":"start"');
  if (mode === "client-abort") controller.abort();
  if (mode === "body-cancel") await deadline(reader.cancel());
  if (mode === "gateway-stop") await deadline(host.stop());
  if (mode === "relay-stop") await deadline(bridge.stop());
  await deadline(aborted);
  expect(hostSignal?.aborted).toBeTrue();
  expect(source?.done).toBeTrue();
  controller.abort();
  try {
    await reader.cancel();
  } catch {
    /* A stopped local socket can already have errored the reader. */
  }
  reader.releaseLock();
  await deadline(Promise.all([host.stop(), host.stop(), bridge.stop(), bridge.stop()]));
  await expect(lstat(host.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
});

test("rejects insecure and preexisting socket paths without modifying their contents", async () => {
  const path = await socketPath();
  const options = { socketPath: path, allowedModelIds: [modelId], invoke: () => completed() };
  await writeFile(path, "existing-owner-data");
  await expect(startReviewModelGateway(options)).rejects.toThrow("already exists");
  expect(await readFile(path, "utf8")).toBe("existing-owner-data");
  await expect(startReviewModelRelay({ socketPath: path })).rejects.toThrow("Unix socket");
  const link = `${path}.link`;
  await symlink(path, link);
  await expect(startReviewModelGateway({ ...options, socketPath: link })).rejects.toThrow("already exists");
  const insecure = await socketPath();
  await chmod(join(insecure, ".."), 0o755);
  await expect(startReviewModelGateway({ ...options, socketPath: insecure })).rejects.toThrow("private");
  await expect(startReviewModelGateway({ ...options, socketPath: "relative.sock" })).rejects.toThrow("absolute");
  await expect(startReviewModelGateway({ ...options, maxRequestBytes: 0 })).rejects.toThrow("positive safe integer");
  await expect(startReviewModelGateway({ ...options, allowedModelIds: [] })).rejects.toThrow("allowed model ID");
  const host = await gateway();
  await expect(startReviewModelGateway({ ...options, socketPath: host.socketPath })).rejects.toThrow("already exists");
  const response = await request(host, { modelId, context });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("local response");
});
