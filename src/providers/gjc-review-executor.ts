import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { Agent, ThinkingLevel, type AgentMessage, type StreamFn } from "@gajae-code/agent-core";
import { getBundledModel, streamSimple } from "@gajae-code/ai";
import { discoverAuthStorage } from "@gajae-code/coding-agent/sdk";
import { resolveStartupAuthConfig } from "@gajae-code/coding-agent/session/startup-auth-config";
import { getAgentDir } from "@gajae-code/utils";
import type { GjcPromptV1 } from "../../contracts/review-policy-v1/prompts.js";
import {
  GJC_ROUTE_SPECS_V1,
  type GjcRouteSpecV1,
} from "../../contracts/review-policy-v1/policy.js";
import type { BundleToolRequestV1 } from "../review/bundle-tool.js";
import type {
  ReviewInvocationLease,
  ReviewRequest,
  ReviewResponse,
  SealedEvidenceTool,
} from "../review/types.js";

const encoder = new TextEncoder();

const sealedToolParameters = {
  type: "object",
  additionalProperties: false,
  required: ["op", "args"],
  properties: {
    op: { type: "string", enum: ["list", "read", "search"] },
    args: { type: "object" },
  },
};

class RouteBudgetExhaustedError extends Error {
  constructor() {
    super("Route budget exhausted");
    this.name = "RouteBudgetExhaustedError";
  }
}

class DirectAuthAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectAuthAuthorityError";
  }
}

const forbiddenDirectAuthEnvironment = [
  "GJC_AUTH_BROKER_URL",
  "GJC_AUTH_BROKER_TOKEN",
  "OPENAI_CODEX_OAUTH_TOKEN",
] as const;

function assertDirectAuthEnvironment(): void {
  const forbidden = forbiddenDirectAuthEnvironment.find((name) => process.env[name] !== undefined);
  if (forbidden !== undefined) {
    throw new DirectAuthAuthorityError(`direct GJC review executor rejects ${forbidden}`);
  }
}

async function directAgentDir(): Promise<string> {
  const configured = process.env.GJC_CODING_AGENT_DIR?.trim() || undefined;
  const canonicalDefault = getAgentDir();
  if (configured !== undefined && path.resolve(configured) !== path.resolve(canonicalDefault)) {
    throw new DirectAuthAuthorityError("direct GJC review executor rejects an untrusted agent directory override");
  }
  const requested = configured || canonicalDefault;
  if (requested.includes("\0") || !path.isAbsolute(requested)) {
    throw new DirectAuthAuthorityError("direct GJC review executor requires an absolute local agent directory");
  }
  let canonical: string;
  try {
    canonical = await realpath(requested);
  } catch {
    throw new DirectAuthAuthorityError("direct GJC review executor requires a canonical local agent directory");
  }
  let details: Awaited<ReturnType<typeof stat>>;
  try {
    details = await stat(canonical);
  } catch {
    throw new DirectAuthAuthorityError("direct GJC review executor requires a readable local agent directory");
  }
  if (!details.isDirectory()) {
    throw new DirectAuthAuthorityError("direct GJC review executor requires a local agent directory");
  }
  if ((details.mode & 0o077) !== 0) {
    throw new DirectAuthAuthorityError("direct GJC review executor requires a private local agent directory");
  }
  if (typeof process.getuid === "function" && details.uid !== process.getuid()) {
    throw new DirectAuthAuthorityError("direct GJC review executor requires an agent directory owned by the service user");
  }
  return canonical;
}

function assertLocalAuthSource(
  authStorage: Awaited<ReturnType<typeof discoverAuthStorage>>,
  provider: string,
): void {
  if (authStorage.hasConfigApiKey(provider)) {
    throw new DirectAuthAuthorityError("direct GJC review executor rejects config credential overrides");
  }
  const source = authStorage.describeCredentialSource(provider);
  if (source?.startsWith("broker ") || source === "config override (models.yml)" || source?.startsWith("env ")) {
    throw new DirectAuthAuthorityError("direct GJC review executor requires a local stored credential");
  }
}

export interface GjcReviewExecutorOptions {
  /** Optional test seam; production uses the authenticated direct streamSimple transport. */
  readonly streamFn?: StreamFn;
}

/** Direct SDK request with the trusted/user prompt boundary kept explicit. */
export type GjcReviewExecutorRequest = Omit<ReviewRequest, "prompt" | "invocation"> & {
  readonly prompt: GjcPromptV1;
  /** Host-issued bounded authority is mandatory for direct SDK execution. */
  readonly invocation: ReviewInvocationLease;
};

export interface GjcReviewExecutorAdapter {
  invoke(request: GjcReviewExecutorRequest): Promise<ReviewResponse>;
}

function exactJsonBytes(value: unknown): number | undefined {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : encoder.encode(serialized).byteLength;
  } catch {
    return undefined;
  }
}

/** Converts an agent-core tool argument object into the sealed bundle-tool request. */
export function gjcToolRequest(args: unknown, callIndex: number): BundleToolRequestV1 | undefined {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  const input = args as Record<string, unknown>;
  const op = typeof input.op === "string" ? input.op.toLowerCase() : undefined;
  if (op !== "list" && op !== "read" && op !== "search") return undefined;
  if (typeof input.args !== "object" || input.args === null || Array.isArray(input.args)) return undefined;
  const values = input.args as Record<string, unknown>;
  const integer = (value: unknown, minimum: number, maximum: number): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;

  if (op === "list") {
    const cursor = values.cursor === undefined ? null : values.cursor;
    const limit = values.limit === undefined ? 100 : values.limit;
    return cursor === null || typeof cursor === "string"
      ? integer(limit, 1, 100)
        ? { tool: "parang_bundle_read", callIndex, op: "list", args: { cursor, limit } }
        : undefined
      : undefined;
  }

  if (op === "read") {
    const offset = values.offset === undefined ? 0 : values.offset;
    const length = values.length === undefined ? 8192 : values.length;
    return typeof values.entryId === "string" && integer(offset, 0, Number.MAX_SAFE_INTEGER) && integer(length, 1, 262_144)
      ? { tool: "parang_bundle_read", callIndex, op: "read", args: { entryId: values.entryId, offset, length } }
      : undefined;
  }

  const maxResults = values.maxResults === undefined ? 20 : values.maxResults;
  return typeof values.query === "string" && encoder.encode(values.query).byteLength <= 512 && integer(maxResults, 1, 20)
    ? { tool: "parang_bundle_read", callIndex, op: "search", args: { query: values.query, maxResults } }
    : undefined;
}

function outputFrom(messages: readonly AgentMessage[]): string | undefined {
  const assistant = [...messages].reverse().find((message) => message.role === "assistant");
  if (assistant === undefined || assistant.role !== "assistant") return undefined;
  const output = assistant.content.flatMap((content) => content.type === "text" ? [content.text] : []).join("");
  return output.length === 0 ? undefined : output;
}

function isAborted(request: Pick<ReviewRequest, "signal">, invocation: ReviewInvocationLease): boolean {
  return request.signal.aborted || !invocation.isActive();
}

function assertGjcPrompt(value: unknown): asserts value is GjcPromptV1 {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof (value as { system?: unknown }).system !== "string" ||
    typeof (value as { user?: unknown }).user !== "string"
  ) {
    throw new TypeError("GJC review executor requires a structured {system,user} prompt");
  }
}

function assertCanonicalRouteRequest(request: GjcReviewExecutorRequest): GjcRouteSpecV1 {
  const routeSpec = GJC_ROUTE_SPECS_V1[request.routeId];
  if (routeSpec === undefined) throw new TypeError(`unknown GJC route ${String(request.routeId)}`);
  if (request.model !== routeSpec.modelId) {
    throw new TypeError(`GJC route ${request.routeId} model does not match its canonical route specification`);
  }
  if (request.reasoning !== routeSpec.reasoning) {
    throw new TypeError(`GJC route ${request.routeId} reasoning does not match its canonical route specification`);
  }
  if (request.maxOutputBytes !== routeSpec.maxOutputBytes) {
    throw new TypeError(`GJC route ${request.routeId} output cap does not match its canonical route specification`);
  }
  return routeSpec;
}

/**
 * Creates an injectable GJC review executor. Production uses the low-level
 * Agent with the canonical bundled model and direct streamSimple transport;
 * tests may inject a stream function without changing the tool boundary.
 */
export function createGjcReviewExecutorAdapter(options: GjcReviewExecutorOptions): GjcReviewExecutorAdapter {
  if (options === undefined) throw new TypeError("GJC review executor options are required");
  const { streamFn } = options;
  return {
    async invoke(request: GjcReviewExecutorRequest): Promise<ReviewResponse> {
      assertDirectAuthEnvironment();
      if (request.invocation === undefined) return { kind: "schema" };
      assertGjcPrompt(request.prompt);
      assertCanonicalRouteRequest(request);
      return invokeGjc(streamFn, request);
    },
  };
}

async function invokeGjc(streamFn: StreamFn | undefined, request: GjcReviewExecutorRequest): Promise<ReviewResponse> {
  assertCanonicalRouteRequest(request);
  const invocation = request.invocation;
  if (invocation === undefined) return { kind: "schema" };
  if (isAborted(request, invocation)) {
    if (request.signal.aborted) invocation.close();
    return { kind: "cancelled" };
  }

  const evidenceTool: SealedEvidenceTool | undefined = request.tool;
  let toolCallIndex = 0;
  let routeBudgetExhausted = false;
  const rejectBudget = (): never => {
    routeBudgetExhausted = true;
    throw new RouteBudgetExhaustedError();
  };

  const tool = {
    name: "parang_bundle_read",
    label: "Read sealed review evidence",
    description: "Read sealed review evidence with list, read, or search.",
    parameters: sealedToolParameters,
    concurrency: "exclusive" as const,
    async execute(_toolCallId: string, args: unknown, signal?: AbortSignal) {
      if (isAborted(request, invocation) || signal?.aborted) {
        throw new DOMException("Review invocation is closed", "AbortError");
      }
      const parsed = gjcToolRequest(args, toolCallIndex);
      const requestBytes = exactJsonBytes(args);
      if (parsed === undefined || requestBytes === undefined) {
        routeBudgetExhausted = true;
        throw new RouteBudgetExhaustedError();
      }
      if (!invocation.reserveToolBudget(1, requestBytes)) rejectBudget();
      toolCallIndex++;
      if (evidenceTool === undefined) {
        routeBudgetExhausted = true;
        throw new RouteBudgetExhaustedError();
      }
      const result = evidenceTool.call(parsed);
      if (isAborted(request, invocation) || signal?.aborted) {
        throw new DOMException("Review invocation is closed", "AbortError");
      }
      const resultBytes = exactJsonBytes(result);
      if (resultBytes === undefined || !invocation.reserveToolResultBytes(resultBytes)) rejectBudget();
      return { content: [{ type: "text" as const, text: JSON.stringify(result) ?? "" }], details: result };
    },
  };

  let authStorage: Awaited<ReturnType<typeof discoverAuthStorage>> | undefined;
  let apiKey: string | undefined;
  let agent: Agent | undefined;
  const cancel = () => {
    // Lease closure is deliberately first: no cancellation path may leave tool authority live.
    invocation.close();
    agent?.abort();
  };
  request.signal.addEventListener("abort", cancel, { once: true });
  if (request.signal.aborted) cancel();
  try {
    const model = getBundledModel("openai-codex", "gpt-5.6-luna");
    if (streamFn === undefined) {
      const agentDir = await directAgentDir();
      const startupAuth = await resolveStartupAuthConfig(agentDir);
      if (startupAuth.broker !== null) {
        throw new DirectAuthAuthorityError("direct GJC review executor rejects remote auth broker configuration");
      }
      authStorage = await discoverAuthStorage(agentDir, startupAuth);
      assertLocalAuthSource(authStorage, model.provider);
      const oauth = await authStorage.getOAuthAccess(model.provider, undefined, {
        modelId: model.id,
        signal: request.signal,
      });
      if (oauth === undefined || oauth.accessToken.length === 0) return { kind: "transient", diagnosticCode: "response_failed" };
      apiKey = oauth.accessToken;
    }
    const directApiKey = apiKey;
    const transport: StreamFn = (candidate, context, streamOptions = {}) => {
      if (isAborted(request, invocation)) throw new DOMException("Review invocation is closed", "AbortError");
      const signal = streamOptions.signal === undefined
        ? request.signal
        : AbortSignal.any([request.signal, streamOptions.signal]);
      if (streamFn !== undefined) {
        return streamFn(candidate, context, { ...streamOptions, signal });
      }
      return streamSimple(candidate, context, {
        ...streamOptions,
        ...(directApiKey === undefined ? {} : { apiKey: directApiKey }),
        requestMaxRetries: 0,
        streamMaxRetries: 0,
        signal,
      });
    };
    agent = new Agent({
      streamFn: transport,
      requestMaxRetries: 0,
      streamMaxRetries: 0,
    });
    agent.setModel(model);
    agent.setThinkingLevel(ThinkingLevel.XHigh);
    agent.setSystemPrompt([request.prompt.system]);
    agent.setTools([tool]);
    if (isAborted(request, invocation)) {
      cancel();
      return { kind: "cancelled" };
    }
    await agent.prompt(request.prompt.user);
    if (isAborted(request, invocation)) return { kind: "cancelled" };
    if (routeBudgetExhausted) return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
    if (agent.state.error !== undefined) return { kind: "transient", diagnosticCode: "response_failed" };
    const output = outputFrom(agent.state.messages);
    if (output === undefined || encoder.encode(output).byteLength > request.maxOutputBytes) {
      return { kind: "schema", diagnosticCode: "final_output_invalid" };
    }
    return { kind: "success", output };
  } catch (error) {
    if (error instanceof DirectAuthAuthorityError) {
      invocation.close();
      throw error;
    }
    if (isAborted(request, invocation) || error instanceof DOMException && error.name === "AbortError") {
      return { kind: "cancelled" };
    }
    if (routeBudgetExhausted || error instanceof RouteBudgetExhaustedError) {
      return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
    }
    return { kind: "transient", diagnosticCode: "response_failed" };
  } finally {
    request.signal.removeEventListener("abort", cancel);
    authStorage?.close();
  }
}
