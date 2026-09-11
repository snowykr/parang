import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import type { AssistantMessage, Context, SimpleStreamOptions } from "@gajae-code/ai/types";
import { encodeStream, formatError, parseRequest } from "@gajae-code/ai/providers/pi-native-server";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";

const streamPath = "/v1/pi/stream";
const unixBaseUrl = "http://localhost";
const defaultMaxRequestBytes = 8 * 1024 * 1024;
const numericOptions = [
  "temperature",
  "topP",
  "topK",
  "minP",
  "presencePenalty",
  "frequencyPenalty",
  "repetitionPenalty",
] as const;
const booleanOptions = ["disableReasoning", "hideThinkingSummary"] as const;
const enumOptions = {
  cacheRetention: ["none", "short", "long"],
  reasoning: ["minimal", "low", "medium", "high", "xhigh", "max"],
  serviceTier: ["auto", "default", "flex", "scale", "priority", "openai-only", "claude-only"],
} as const;

export type ReviewModelInferenceOptions = Pick<
  SimpleStreamOptions,
  | (typeof numericOptions)[number]
  | (typeof booleanOptions)[number]
  | keyof typeof enumOptions
  | "maxTokens"
  | "stopSequences"
  | "thinkingBudgets"
  | "toolChoice"
>;

export type ReviewModelInvoke = (
  modelId: string,
  context: Context,
  options: ReviewModelInferenceOptions,
  signal: AbortSignal,
) => AssistantMessageEventStream;

export interface ReviewModelGatewayOptions {
  readonly socketPath: string;
  /** Wire IDs are model.id only: reject cross-provider ambiguity or assign unique IDs in the host mapping. */
  readonly allowedModelIds: readonly string[] | ReadonlySet<string>;
  readonly invoke: ReviewModelInvoke;
  readonly maxRequestBytes?: number;
  /** Called once, on the first provider event of each accepted invocation. */
  readonly onFirstProviderEvent?: () => void;
}

export interface ReviewModelRelayOptions {
  readonly socketPath: string;
}

export interface ReviewModelGatewayHandle {
  readonly socketPath: string;
  /** Logical HTTP address only: connecting requires fetch's unix option. */
  readonly baseUrl: string;
  readonly endpoint: string;
  stop(): Promise<void>;
}

export interface ReviewModelRelayHandle {
  readonly socketPath: string;
  /** Assign to the sanitized child model's baseUrl, retaining api and transport. */
  readonly baseUrl: string;
  readonly endpoint: string;
  stop(): Promise<void>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new TypeError("Invalid model request");
}

function inferenceOptions(options: SimpleStreamOptions): ReviewModelInferenceOptions {
  const safe: Record<string, unknown> = {};
  for (const key of numericOptions) {
    const value = options[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) invalid();
    safe[key] = value;
  }
  for (const key of booleanOptions) {
    if (options[key] === undefined) continue;
    if (typeof options[key] !== "boolean") invalid();
    safe[key] = options[key];
  }
  for (const [key, values] of Object.entries(enumOptions)) {
    const value = (options as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !(values as readonly string[]).includes(value)) invalid();
    safe[key] = value;
  }
  if (options.maxTokens !== undefined) {
    if (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1) invalid();
    safe.maxTokens = options.maxTokens;
  }
  if (options.stopSequences !== undefined) {
    if (!Array.isArray(options.stopSequences) || !options.stopSequences.every((value) => typeof value === "string"))
      invalid();
    safe.stopSequences = [...options.stopSequences];
  }
  if (options.thinkingBudgets !== undefined) {
    if (!record(options.thinkingBudgets)) invalid();
    const budgets: Record<string, number> = {};
    for (const [level, value] of Object.entries(options.thinkingBudgets)) {
      if (
        !(enumOptions.reasoning as readonly string[]).includes(level) ||
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0
      )
        invalid();
      budgets[level] = value;
    }
    safe.thinkingBudgets = budgets;
  }
  const choice: unknown = options.toolChoice;
  if (choice !== undefined) {
    if (typeof choice === "string" && ["auto", "none", "any", "required"].includes(choice)) {
      safe.toolChoice = choice;
    } else if (record(choice) && (choice.type === "function" || choice.type === "tool")) {
      const name = choice.name ?? (record(choice.function) ? choice.function.name : undefined);
      if (typeof name !== "string" || name.length === 0) invalid();
      safe.toolChoice = { type: choice.type, name };
    } else invalid();
  }
  // Never forward credentials, headers (even non-auth headers), callbacks, session
  // identity/state, metadata, fetch overrides, retry policy, or transport selection.
  return safe as ReviewModelInferenceOptions;
}

function modelRequest(body: unknown): { modelId: string; context: Context; options: ReviewModelInferenceOptions } {
  if (
    !record(body) ||
    typeof body.modelId !== "string" ||
    body.modelId.length === 0 ||
    (body.options !== undefined && !record(body.options)) ||
    (body.stream !== undefined && body.stream !== true)
  )
    invalid();
  const parsed = parseRequest(body);
  const { messages, systemPrompt, tools } = parsed.context;
  if (systemPrompt !== undefined && !systemPrompt.every((value) => typeof value === "string")) invalid();
  for (const message of messages) {
    if (
      !record(message) ||
      !["user", "developer", "assistant", "toolResult"].includes(message.role) ||
      (typeof message.content !== "string" && !Array.isArray(message.content)) ||
      typeof message.timestamp !== "number" ||
      !Number.isFinite(message.timestamp)
    )
      invalid();
  }
  const context: Context = { messages, ...(systemPrompt === undefined ? {} : { systemPrompt }) };
  if (tools !== undefined) {
    context.tools = tools.map((tool) => {
      if (
        !record(tool) ||
        typeof tool.name !== "string" ||
        tool.name.length === 0 ||
        typeof tool.description !== "string" ||
        !record(tool.parameters) ||
        (tool.strict !== undefined && typeof tool.strict !== "boolean") ||
        (tool.customWireName !== undefined && typeof tool.customWireName !== "string")
      )
        invalid();
      if (
        tool.customFormat !== undefined &&
        (!record(tool.customFormat) ||
          !["lark", "regex"].includes(tool.customFormat.syntax) ||
          typeof tool.customFormat.definition !== "string")
      )
        invalid();
      return {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.strict === undefined ? {} : { strict: tool.strict }),
        ...(tool.customWireName === undefined ? {} : { customWireName: tool.customWireName }),
        ...(tool.customFormat === undefined
          ? {}
          : {
              customFormat: {
                syntax: tool.customFormat.syntax,
                definition: tool.customFormat.definition,
              },
            }),
      };
    });
  }
  // Context extensions such as headers/baseUrl are not part of the capability.
  // Canonical history and JSON tool schemas remain provider input, never routing.
  return { modelId: parsed.modelId, context, options: inferenceOptions(parsed.options) };
}

function admission(request: Request, maximum: number): Response | undefined {
  // Compare the delivered target verbatim, without URL pathname normalization
  // admitting dot segments, percent-encoded routes, or an empty query suffix.
  const target = request.url.replace(/^https?:\/\/[^/?#]+/, "");
  if (target !== streamPath) return formatError(404, "not_found", "Not found");
  if (request.method !== "POST") return formatError(405, "method_not_allowed", "Only POST is supported");
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json" ||
    (request.headers.has("content-encoding") && request.headers.get("content-encoding") !== "identity")
  ) {
    return formatError(415, "unsupported_media_type", "Expected uncompressed application/json");
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^(?:0|[1-9][0-9]*)$/.test(declared) || !Number.isSafeInteger(Number(declared)))) {
    return formatError(400, "invalid_request", "Invalid content length");
  }
  if (declared !== null && Number(declared) > maximum)
    return formatError(413, "request_too_large", "Model request too large");
  return undefined;
}

async function boundedBody(request: Request, maximum: number): Promise<Uint8Array<ArrayBuffer>> {
  if (request.body === null) invalid();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maximum) {
        try {
          await reader.cancel();
        } catch {
          /* Overflow remains a 413 even after a client disconnect. */
        }
        throw new RangeError("Model request too large");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

interface RequestScope {
  readonly controller: AbortController;
  close(): void;
}

function requestScope(request: Request, active: Set<AbortController>): RequestScope {
  const controller = new AbortController();
  const abort = () => controller.abort(new DOMException("Model request aborted", "AbortError"));
  active.add(controller);
  request.signal.addEventListener("abort", abort, { once: true });
  if (request.signal.aborted) abort();
  return {
    controller,
    close() {
      request.signal.removeEventListener("abort", abort);
      active.delete(controller);
    },
  };
}

function responseBody(body: ReadableStream<Uint8Array>, scope: RequestScope): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let cancelled = false;
  let pending: ReturnType<typeof reader.read> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const reading = reader.read();
        pending = reading;
        const next = await reading;
        if (cancelled) return;
        if (next.done) {
          reader.releaseLock();
          scope.close();
          controller.close();
        } else controller.enqueue(next.value);
      } catch {
        if (cancelled) return;
        const aborted = scope.controller.signal.aborted;
        scope.controller.abort();
        reader.releaseLock();
        scope.close();
        // A cancelled fetch rejects its pending read even when the downstream
        // response is already gone. Closing that response is cleanup, not a
        // successful model completion: no terminal event or [DONE] is emitted.
        // Unexpected upstream failures still error the response visibly.
        if (aborted) controller.close();
        else controller.error(new Error("Model stream failed"));
      }
    },
    async cancel() {
      cancelled = true;
      scope.controller.abort(new DOMException("Model response cancelled", "AbortError"));
      // Native encodeStream has no cancel hook. Failing the provider below lets
      // its encoder finish normally; cancelling its controller directly races
      // its eager writer. Wait out a pending read, then relinquish the reader.
      try {
        await pending;
      } catch {
        /* Aborted relay fetches reject their pending read. */
      }
      reader.releaseLock();
      scope.close();
    },
  });
}

function providerBody(
  source: AssistantMessageEventStream,
  modelId: string,
  signal: AbortSignal,
  onFirstProviderEvent?: () => void,
): ReadableStream<Uint8Array> {
  const events = new AssistantMessageEventStream();
  const abort = () => source.fail(new DOMException("Model request aborted", "AbortError"));
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  void (async () => {
    let terminal = false;
    let firstEvent = false;
    let partial: AssistantMessage | undefined;
    try {
      for await (const event of source) {
        if (!firstEvent) {
          firstEvent = true;
          onFirstProviderEvent?.();
        }
        if ("partial" in event) partial = event.partial;
        events.push(event);
        if (event.type === "done" || event.type === "error") {
          terminal = true;
          break;
        }
      }
    } catch {
      // The public native encoder's throw envelope lacks a canonical message.
      // Emit an explicit failure below, not a successful empty completion, and
      // do not send exception text that may contain host configuration/secrets.
    } finally {
      signal.removeEventListener("abort", abort);
      if (!terminal) {
        const reason = signal.aborted ? "aborted" : "error";
        const status = signal.aborted ? 499 : 502;
        const category = signal.aborted ? "aborted" : "provider_stream";
        events.push({
          type: "error",
          reason,
          error: {
            role: "assistant",
            content: [],
            api: partial?.api ?? "review-model-gateway",
            provider: partial?.provider ?? "review-model-gateway",
            model: modelId,
            usage: partial?.usage ?? {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: reason,
            timestamp: Date.now(),
            errorMessage: signal.aborted ? "Model request aborted" : "Model provider stream failed",
            ...(() => {
              const errorCode = (partial as (AssistantMessage & { errorCode?: unknown }) | undefined)?.errorCode;
              return typeof errorCode === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(errorCode)
                ? { errorCode }
                : {};
            })(),
            errorStatus: status,
            transportFailure: { kind: "transport", status, providerCode: category },
          },
        });
      }
      events.end();
    }
  })();
  return encodeStream(events);
}

/**
 * Read only the bounded protocol envelope from a failed Unix-hop response.
 * The response body itself is deliberately discarded; only a closed-vocabulary
 * category can cross into the confined child diagnostic.
 */
async function relayErrorCategory(response: Response): Promise<string> {
  if (response.body === null) return "relay_http_error";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > 16 * 1024) {
        await reader.cancel();
        return "relay_http_error";
      }
      chunks.push(next.value);
    }
  } catch {
    return "relay_http_error";
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    const error = record(parsed) && record(parsed.error) ? parsed.error : undefined;
    const category = error?.type;
    return typeof category === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(category)
      ? category
      : "relay_http_error";
  } catch {
    return "relay_http_error";
  }
}

function missing(error: unknown): boolean {
  return record(error) && error.code === "ENOENT";
}

async function privateSocketPath(socketPath: string): Promise<void> {
  if (!isAbsolute(socketPath) || socketPath.includes("\0") || Buffer.byteLength(socketPath) > 103) {
    throw new TypeError("Model socket must be an absolute filesystem path of at most 103 bytes");
  }
  const parent = dirname(socketPath);
  const directory = await lstat(parent);
  if (
    !directory.isDirectory() ||
    (directory.mode & 0o077) !== 0 ||
    directory.uid !== process.getuid?.() ||
    (await realpath(parent)) !== parent
  ) {
    throw new TypeError("Model socket requires a private, owned, non-symlink directory");
  }
}

/**
 * Host-only provider closure: model IDs must resolve through a fixed host-owned
 * registry. Never pass publisher credentials, a child model object, or child
 * session/exec callbacks into this closure. The caller owns a fresh per-review
 * private directory and must confine who can reach it; Unix permissions do not
 * isolate other processes of the same uid. No broker/admin/publisher routes exist.
 */
export async function startReviewModelGateway(options: ReviewModelGatewayOptions): Promise<ReviewModelGatewayHandle> {
  const maximum = options.maxRequestBytes ?? defaultMaxRequestBytes;
  if (!Number.isSafeInteger(maximum) || maximum < 1)
    throw new TypeError("Model request limit must be a positive safe integer");
  const allowed = new Set(options.allowedModelIds);
  if (allowed.size === 0 || [...allowed].some((id) => typeof id !== "string" || id.length === 0)) {
    throw new TypeError("At least one nonempty allowed model ID is required");
  }
  const socketPath = options.socketPath;
  const invoke = options.invoke;
  await privateSocketPath(socketPath);
  try {
    await lstat(socketPath);
    throw new Error("Model socket path already exists");
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const active = new Set<AbortController>();
  // Bun supports idleTimeout on Unix listeners; bun-types 1.3.14 places
  // that property only on TCP options. The slow-stream regression exercises it.
  const gatewayOptions = {
    unix: socketPath,
    idleTimeout: 0,
    maxRequestBodySize: maximum,
    fetch: async (request: Request, server: Bun.Server<undefined>) => {
      server.timeout(request, 10);
      const denied = admission(request, maximum);
      if (denied !== undefined) return denied;
      const scope = requestScope(request, active);
      let streaming = false;
      try {
        let parsed: ReturnType<typeof modelRequest>;
        try {
          const bytes = await boundedBody(request, maximum);
          parsed = modelRequest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
        } catch (error) {
          return formatError(
            error instanceof RangeError ? 413 : 400,
            "invalid_request",
            "Invalid or oversized model request",
          );
        }
        if (!allowed.has(parsed.modelId)) return formatError(403, "model_not_allowed", "Model is not allowed");
        if (scope.controller.signal.aborted) return formatError(499, "aborted", "Model request aborted");
        server.timeout(request, 0);
        let source: AssistantMessageEventStream;
        try {
          source = invoke(parsed.modelId, parsed.context, parsed.options, scope.controller.signal);
        } catch {
          return formatError(502, "upstream_error", "Model provider failed");
        }
        const body = providerBody(source, parsed.modelId, scope.controller.signal, options.onFirstProviderEvent);
        streaming = true;
        return new Response(responseBody(body, scope), {
          headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
        });
      } finally {
        if (!streaming) scope.close();
      }
    },
    error: () => formatError(500, "internal_error", "Model gateway failed"),
  };
  const server = Bun.serve(gatewayOptions as unknown as Bun.Serve.Options<undefined>);
  let socket: Awaited<ReturnType<typeof lstat>>;
  try {
    socket = await lstat(socketPath);
    await chmod(socketPath, 0o600);
  } catch (error) {
    await server.stop(true);
    throw error;
  }
  let stopping: Promise<void> | undefined;
  return {
    socketPath,
    baseUrl: unixBaseUrl,
    endpoint: `${unixBaseUrl}${streamPath}`,
    stop() {
      stopping ??= (async () => {
        for (const controller of active) controller.abort(new DOMException("Model gateway stopped", "AbortError"));
        await server.stop(true);
        try {
          const current = await lstat(socketPath);
          if (current.dev === socket.dev && current.ino === socket.ino) await unlink(socketPath);
        } catch (error) {
          if (!missing(error)) throw error;
        }
      })();
      return stopping;
    },
  };
}

/**
 * Start INSIDE the confined child's network namespace, not on host loopback.
 * Mount only this review's socket directory there. Child model metadata retains
 * its real api/provider/capabilities with transport='pi-native' and this baseUrl;
 * remove credentials, provider headers and host URLs before handing it over.
 * Loopback alone is not process isolation. This relay has one immutable backend,
 * no target URL/CONNECT/redirect support and no caller headers cross the hop.
 */
export async function startReviewModelRelay(options: ReviewModelRelayOptions): Promise<ReviewModelRelayHandle> {
  const socketPath = options.socketPath;
  await privateSocketPath(socketPath);
  const socket = await lstat(socketPath);
  if (!socket.isSocket() || (socket.mode & 0o077) !== 0 || socket.uid !== process.getuid?.()) {
    throw new TypeError("Model relay requires a private, owned Unix socket");
  }
  const active = new Set<AbortController>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: defaultMaxRequestBytes,
    fetch: async (request, server) => {
      server.timeout(request, 10);
      const denied = admission(request, defaultMaxRequestBytes);
      if (denied !== undefined) return denied;
      const scope = requestScope(request, active);
      let streaming = false;
      try {
        const bytes = await boundedBody(request, defaultMaxRequestBytes);
        server.timeout(request, 0);
        const response = await fetch(`${unixBaseUrl}${streamPath}`, {
          unix: socketPath,
          proxy: "",
          keepalive: false,
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          body: bytes,
          signal: scope.controller.signal,
        });
        if (!response.ok) {
          // Redirects are never protocol failures from the host gateway: the
          // immutable Unix target must not expose a redirect status upstream.
          if (response.status >= 300 && response.status < 400) {
            await relayErrorCategory(response);
            return formatError(502, "relay_error", "Model relay request failed");
          }
          const category = await relayErrorCategory(response);
          const status = response.status >= 100 && response.status <= 599 ? response.status : 502;
          return formatError(
            status,
            category,
            `Model relay upstream failure (${category}, HTTP ${status})`,
          );
        }
        const headers = new Headers({ "cache-control": "no-store" });
        const contentType = response.headers.get("content-type");
        if (contentType !== null) headers.set("content-type", contentType);
        if (response.body === null) return formatError(502, "upstream_error", "Model gateway returned no body");
        streaming = true;
        return new Response(responseBody(response.body, scope), { status: response.status, headers });
      } catch (error) {
        return formatError(
          error instanceof RangeError ? 413 : scope.controller.signal.aborted ? 499 : 502,
          "relay_error",
          "Model relay request failed",
        );
      } finally {
        if (!streaming) scope.close();
      }
    },
    error: () => formatError(500, "internal_error", "Model relay failed"),
  });
  let stopping: Promise<void> | undefined;
  const baseUrl = server.url.origin;
  return {
    socketPath,
    baseUrl,
    endpoint: `${baseUrl}${streamPath}`,
    stop() {
      stopping ??= (async () => {
        for (const controller of active) controller.abort(new DOMException("Model relay stopped", "AbortError"));
        await server.stop(true);
      })();
      return stopping;
    },
  };
}
