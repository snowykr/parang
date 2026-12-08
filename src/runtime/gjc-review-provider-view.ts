import type { Dirent } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StartupAuthConfigSnapshot } from "@gajae-code/coding-agent/session/startup-auth-config";
import { redactCredentialMaterial } from "../review/renderer.js";
import { ensurePrivateComputeDirectory } from "./compute-wsl.js";
import { CREDENTIAL_RANKING_MODES } from "./credential-ranking-mode.js";
import { removeTreeBestEffort } from "./tree-cleanup.js";

/**
 * Non-secret provider configuration copied into a review sandbox. Everything
 * else in the provider directory is credential-bearing or unknown state and is
 * deliberately absent from the sandbox view.
 */
const VISIBLE_FILES = ["config.yml", "models.yml", "settings.json"] as const;
const PRIVATE_DIRECTORIES = ["resident-cache", "blobs", "sidecar-cache", "sessions"] as const;
const PRIVATE_FILE = /^gjc-(?:error|crash)(?:\.log|-events\.jsonl|-index\.json)(?:[.-].*)?$/;
const MAX_VISIBLE_BYTES = 1_048_576;
const MAX_CREDENTIAL_BYTES = 393_216;
const PROVIDER_VIEW_PREFIX = ".review-provider-";
/** Only an abandoned view is swept; a live review keeps its mount for its whole run. */
const STALE_PROVIDER_VIEW_MS = 6 * 60 * 60 * 1_000;

/** Matches one absolute URL token inside a provider configuration string. */
const URL_TOKEN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i;

export interface ReviewCredentialSnapshot {
  readonly version: 2;
  readonly startupAuth: StartupAuthConfigSnapshot;
  readonly broker: { readonly url: string; readonly token: string } | null;
}

export interface ReviewProviderView {
  /** Scrubbed directory; the only provider path mounted into the sandbox. */
  readonly directory: string;
  /** JSON envelope delivered to the review process over stdin. */
  readonly credentials: string;
  cleanup(): Promise<void>;
}

export interface ReviewBrokerEndpoint {
  readonly url: string;
  readonly token: string;
  /**
   * Startup authority the host resolved against the real provider store. It is
   * reported by the broker process so the worker never imports the SDK module
   * graph, which installs process-wide signal handlers that would replace the
   * worker's own graceful shutdown.
   */
  readonly startupAuth: StartupAuthConfigSnapshot;
  release(): Promise<void>;
}

export type ReviewProviderViewOptions = {
  /** Agent-owned validated scratch. Explicit roots never fall back elsewhere. */
  readonly temporaryRoot?: string;
  /**
   * Host-owned authority for OAuth refresh. Refresh runs against this one host
   * store instead of a private copy, so concurrent reviews cannot replay a
   * rotating refresh token. Required: a review never resolves credentials in
   * the sandbox, so there is no in-process fallback to mount.
   */
  readonly acquireBroker: () => Promise<ReviewBrokerEndpoint>;
};

/**
 * models.yml credential values may name an environment variable or a literal.
 * Shell-command values must fail closed on both sides of the review boundary:
 * the pinned SDK default resolver would otherwise hand `!command` to the
 * provider as a literal API key.
 */
export async function reviewConfigValueResolver(config: string): Promise<string | undefined> {
  return resolveReviewConfigValue(config);
}

/**
 * Synchronous form of {@link reviewConfigValueResolver}. The broker resolves a
 * stored credential name against its own trusted provider environment before
 * serving it, so the sandboxed review never needs `<agentDir>/.env`.
 */
export function resolveReviewConfigValue(config: string): string {
  if (config.startsWith("!")) throw new Error("Review sessions do not execute !command credential config values");
  return process.env[config] || config;
}

export const REVIEW_CREDENTIAL_HEADER = "PARANG-REVIEW-CREDENTIALS 1\n";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Scrubs one provider configuration string. A URL query or fragment cannot be
 * classified as non-secret: no generic gateway key is credential-shaped, so a
 * value carrying one is dropped (fail closed) instead of copied into a view a
 * model filesystem tool can read. Recognized credential material is redacted
 * everywhere else in the string.
 */
function scrubConfigString(value: string): string | undefined {
  // Credential redaction also removes zero-width and soft-hyphen code points, so
  // a query split by them is still recognized as a query.
  const redacted = redactCredentialMaterial(value);
  for (const [token] of redacted.matchAll(URL_TOKEN)) {
    if (token.includes("?") || token.includes("#")) return undefined;
  }
  return redacted.replace(URL_TOKEN, (token) => token.replace(URL_USERINFO, "$1[redacted]@"));
}

/**
 * The scrubbed view is an allowlist by construction. A value is copied only
 * when its key and its type are declared here; the pinned SDK schema is the
 * source of truth for the key inventory and a new schema key is dropped until
 * it is deliberately classified as non-secret. Values that are opaque by nature
 * (headers, request transforms, extra bodies, literal API keys) have no
 * representation at all rather than a name-based denylist.
 */
type ReviewViewField =
  | { readonly kind: "string" }
  | { readonly kind: "envName" }
  | { readonly kind: "url" }
  | { readonly kind: "boolean" }
  | { readonly kind: "number" }
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "array"; readonly item: ReviewViewField }
  | { readonly kind: "stringOrArray" }
  | { readonly kind: "record"; readonly value: ReviewViewField }
  | { readonly kind: "object"; readonly fields: Readonly<Record<string, ReviewViewField>> };

const STRING: ReviewViewField = { kind: "string" };
const ENV_NAME: ReviewViewField = { kind: "envName" };
const URL_VALUE: ReviewViewField = { kind: "url" };
const BOOLEAN: ReviewViewField = { kind: "boolean" };
const NUMBER: ReviewViewField = { kind: "number" };
const STRING_OR_ARRAY: ReviewViewField = { kind: "stringOrArray" };
const PI_NATIVE_TRANSPORT: ReviewViewField = { kind: "literal", value: "pi-native" };
const STORE_CREDENTIAL: ReviewViewField = { kind: "literal", value: "store" };
const stringEnum = (...values: string[]): ReviewViewField => ({ kind: "enum", values });
const arrayOf = (item: ReviewViewField): ReviewViewField => ({ kind: "array", item });
const recordOf = (value: ReviewViewField): ReviewViewField => ({ kind: "record", value });
const objectOf = (fields: Record<string, ReviewViewField>): ReviewViewField => ({ kind: "object", fields });

/** Values the pinned SDK accepts for every provider/model `api` field. */
const PROVIDER_APIS = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
  "google-gemini-cli",
  "ollama-chat",
  "cursor-agent",
  "devin-acp",
  "kiro-codewhisperer-stream",
] as const;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const CACHE_RETENTION = stringEnum("none", "short", "long");
const MODALITIES = stringEnum("text", "image");

const COMPAT_FIELDS = {
  supportsStore: BOOLEAN,
  supportsDeveloperRole: BOOLEAN,
  sendSessionHeaders: BOOLEAN,
  supportsResponsesSessionAffinity: BOOLEAN,
  supportsServiceTier: BOOLEAN,
  supportsUltrafastTier: BOOLEAN,
  supportsMultipleSystemMessages: BOOLEAN,
  supportsReasoningEffort: BOOLEAN,
  reasoningEffortMap: objectOf({
    minimal: STRING,
    low: STRING,
    medium: STRING,
    high: STRING,
    xhigh: STRING,
    max: STRING,
  }),
  maxTokensField: stringEnum("max_completion_tokens", "max_tokens"),
  supportsUsageInStreaming: BOOLEAN,
  requiresToolResultName: BOOLEAN,
  requiresMistralToolIds: BOOLEAN,
  requiresAssistantAfterToolResult: BOOLEAN,
  requiresThinkingAsText: BOOLEAN,
  reasoningContentField: stringEnum("reasoning_content", "reasoning", "reasoning_text"),
  requiresReasoningContentForToolCalls: BOOLEAN,
  allowsSyntheticReasoningContentForToolCalls: BOOLEAN,
  requiresAssistantContentForToolCalls: BOOLEAN,
  supportsToolChoice: BOOLEAN,
  supportsForcedToolChoice: BOOLEAN,
  toolChoiceSupport: stringEnum("none", "auto", "required", "named"),
  disableReasoningOnForcedToolChoice: BOOLEAN,
  disableReasoningOnToolChoice: BOOLEAN,
  thinkingFormat: stringEnum("openai", "openrouter", "zai", "qwen", "qwen-chat-template"),
  openRouterRouting: objectOf({ only: arrayOf(STRING), order: arrayOf(STRING) }),
  vercelGatewayRouting: objectOf({ only: arrayOf(STRING), order: arrayOf(STRING) }),
  // compat.extraBody is arbitrary caller data and is intentionally absent.
  supportsStrictMode: BOOLEAN,
  toolStrictMode: stringEnum("all_strict", "none"),
  supportsLongCacheRetention: BOOLEAN,
  promptCacheMode: stringEnum("none", "explicit", "automatic"),
  // compat.extraBody is arbitrary caller data and is intentionally absent.
};

const THINKING_FIELDS = {
  minLevel: stringEnum(...EFFORTS),
  maxLevel: stringEnum(...EFFORTS),
  mode: stringEnum("effort", "budget", "google-level", "anthropic-adaptive", "anthropic-budget-effort"),
  defaultLevel: stringEnum(...EFFORTS),
  levels: arrayOf(stringEnum(...EFFORTS)),
};

const COST_FIELDS = { input: NUMBER, output: NUMBER, cacheRead: NUMBER, cacheWrite: NUMBER };

const MODEL_FIELDS = {
  id: STRING,
  name: STRING,
  api: stringEnum(...PROVIDER_APIS),
  baseUrl: URL_VALUE,
  reasoning: BOOLEAN,
  thinking: objectOf(THINKING_FIELDS),
  input: arrayOf(MODALITIES),
  output: arrayOf(MODALITIES),
  cost: objectOf(COST_FIELDS),
  premiumMultiplier: NUMBER,
  contextWindow: NUMBER,
  maxTokens: NUMBER,
  // model.headers is credential-capable and intentionally absent.
  compat: objectOf(COMPAT_FIELDS),
  contextPromotionTarget: STRING,
  wireModelId: STRING,
  // model.requestTransform rewrites requests and is intentionally absent.
  cacheRetention: CACHE_RETENTION,
  streamIdleTimeoutMs: NUMBER,
};

const MODEL_OVERRIDE_FIELDS = {
  name: STRING,
  reasoning: BOOLEAN,
  thinking: objectOf(THINKING_FIELDS),
  input: arrayOf(MODALITIES),
  output: arrayOf(MODALITIES),
  cost: objectOf({ input: NUMBER, output: NUMBER, cacheRead: NUMBER, cacheWrite: NUMBER }),
  premiumMultiplier: NUMBER,
  contextWindow: NUMBER,
  maxTokens: NUMBER,
  compat: objectOf(COMPAT_FIELDS),
  contextPromotionTarget: STRING,
  wireModelId: STRING,
  cacheRetention: CACHE_RETENTION,
  streamIdleTimeoutMs: NUMBER,
};

const PROVIDER_FIELDS = {
  baseUrl: URL_VALUE,
  // Only the environment variable *name* is safe; apiKey is intentionally absent.
  apiKeyEnv: ENV_NAME,
  // `credential: store` is only a marker that the key lives in the host
  // credential store; the review receives that key from the host broker.
  credential: STORE_CREDENTIAL,
  api: stringEnum(...PROVIDER_APIS),
  // provider.headers is credential-capable and intentionally absent.
  compat: objectOf(COMPAT_FIELDS),
  webSearch: stringEnum("on", "off", "auto"),
  authHeader: BOOLEAN,
  auth: stringEnum("apiKey", "none", "oauth"),
  discovery: objectOf({
    type: stringEnum(
      "ollama",
      "llama.cpp",
      "lm-studio",
      "omlx",
      "rapid-mlx",
      "vllm",
      "sglang",
      "openai-models-list",
      "models-dev",
    ),
    apiByModelPrefix: recordOf(stringEnum("openai-completions", "anthropic-messages")),
    modelsDevProvider: STRING,
    outputModalities: arrayOf(STRING),
    inputModalities: arrayOf(STRING),
  }),
  // provider.requestTransform is intentionally absent.
  models: arrayOf(objectOf(MODEL_FIELDS)),
  modelOverrides: recordOf(objectOf(MODEL_OVERRIDE_FIELDS)),
  disableStrictTools: BOOLEAN,
  transport: PI_NATIVE_TRANSPORT,
  cacheRetention: CACHE_RETENTION,
  streamIdleTimeoutMs: NUMBER,
  openaiCompat: objectOf({ baseUrl: URL_VALUE, apiKeyEnv: ENV_NAME }),
};

const MODEL_ROLE_SELECTORS = recordOf(STRING_OR_ARRAY);

/** Construction-built allowlist for the mounted models.yml. */
export const REVIEW_MODELS_VIEW_FIELDS: ReviewViewField = objectOf({
  providers: recordOf(objectOf(PROVIDER_FIELDS)),
  modelBindings: objectOf({ modelRoles: MODEL_ROLE_SELECTORS, agentModelOverrides: MODEL_ROLE_SELECTORS }),
  equivalence: objectOf({ overrides: recordOf(STRING), exclude: arrayOf(STRING) }),
  profiles: recordOf(
    objectOf({
      required_providers: arrayOf(STRING),
      display_name: STRING,
      model_mapping: MODEL_ROLE_SELECTORS,
    }),
  ),
});

/**
 * Construction-built allowlist for config.yml and settings.json. Only settings
 * the review needs are mounted; every other host setting (notification tokens,
 * broker endpoints, credential pins, opaque extension state) stays host-side.
 */
export const REVIEW_SETTINGS_VIEW_FIELDS: ReviewViewField = objectOf({
  // The accepted set is the pinned SDK's, never a second copy of it.
  auth: objectOf({ credentialRankingMode: stringEnum(...CREDENTIAL_RANKING_MODES) }),
  modelProfile: objectOf({ default: STRING }),
  modelRoles: MODEL_ROLE_SELECTORS,
  theme: STRING,
});

function applyViewField(field: ReviewViewField, value: unknown): unknown {
  switch (field.kind) {
    case "string":
      return typeof value === "string" ? scrubConfigString(value) : undefined;
    case "envName":
      return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : undefined;
    case "url": {
      if (typeof value !== "string") return undefined;
      const scrubbed = scrubConfigString(value);
      if (scrubbed === undefined) return undefined;
      try {
        const parsed = new URL(scrubbed);
        return parsed.search === "" && parsed.hash === "" ? scrubbed : undefined;
      } catch {
        return undefined;
      }
    }
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    case "enum":
      return typeof value === "string" && field.values.includes(value) ? value : undefined;
    case "literal":
      return value === field.value ? value : undefined;
    case "array": {
      if (!Array.isArray(value)) return undefined;
      const items: unknown[] = [];
      for (const entry of value) {
        const scrubbed = applyViewField(field.item, entry);
        // A partially scrubbed array would silently change review behaviour.
        if (scrubbed === undefined) return undefined;
        items.push(scrubbed);
      }
      return items.length === 0 ? undefined : items;
    }
    case "stringOrArray": {
      if (typeof value === "string") return scrubConfigString(value);
      if (!Array.isArray(value)) return undefined;
      const items: unknown[] = [];
      for (const entry of value) {
        const scrubbed = typeof entry === "string" ? scrubConfigString(entry) : undefined;
        if (scrubbed === undefined) return undefined;
        items.push(scrubbed);
      }
      return items.length === 0 ? undefined : items;
    }
    case "record": {
      if (!isRecord(value)) return undefined;
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const name = scrubConfigString(key);
        if (name === undefined || name.length === 0) continue;
        const scrubbed = applyViewField(field.value, entry);
        if (scrubbed !== undefined) result[name] = scrubbed;
      }
      return Object.keys(result).length === 0 ? undefined : result;
    }
    case "object": {
      if (!isRecord(value)) return undefined;
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(field.fields)) {
        if (!Object.hasOwn(value, key)) continue;
        const scrubbed = applyViewField(entry, value[key]);
        if (scrubbed !== undefined) result[key] = scrubbed;
      }
      return Object.keys(result).length === 0 ? undefined : result;
    }
  }
}

/** Copies only allowlisted, non-secret members of models.yml. */
export function scrubProviderConfig(value: unknown): unknown {
  return applyViewField(REVIEW_MODELS_VIEW_FIELDS, value);
}

/** Copies only allowlisted, non-secret settings from config.yml and settings.json. */
export function scrubProviderSettings(value: unknown): unknown {
  return applyViewField(REVIEW_SETTINGS_VIEW_FIELDS, value);
}

async function readVisibleFile(path: string): Promise<unknown | undefined> {
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size > MAX_VISIBLE_BYTES)
    throw new Error("Unsafe review sandbox provider content entry");
  const text = await readFile(path, "utf8");
  return path.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
}

function encodeSnapshot(snapshot: ReviewCredentialSnapshot): string {
  const encoded = JSON.stringify(snapshot);
  if (Buffer.byteLength(encoded) > MAX_CREDENTIAL_BYTES)
    throw new Error("Review provider credential snapshot exceeds its byte budget");
  return encoded;
}

/**
 * Creates the private host directory that becomes the review's provider mount.
 * The provider parent is preferred, but a read-only parent (EACCES/EROFS) falls
 * back to the private system temporary directory. The fallback reveals no
 * provider state layout and is still mode 0700 and bind-mounted alone, so it
 * never exposes a model-readable credential path.
 */
async function createProviderViewDirectory(agentDir: string, temporaryRoot?: string): Promise<string> {
  if (temporaryRoot !== undefined)
    return mkdtemp(join(await ensurePrivateComputeDirectory(temporaryRoot), PROVIDER_VIEW_PREFIX));
  try {
    return await mkdtemp(join(dirname(agentDir), PROVIDER_VIEW_PREFIX));
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "EACCES" && code !== "EROFS" && code !== "EPERM") throw error;
    return await mkdtemp(join(tmpdir(), PROVIDER_VIEW_PREFIX));
  }
}

/**
 * Removes provider views abandoned by a crashed review. Best effort by design:
 * an unreadable or live entry is left alone, and startup never fails here.
 */
export async function sweepStaleReviewProviderViews(
  agentDir: string | undefined,
  now: number = Date.now(),
): Promise<number> {
  const roots = new Set<string>([tmpdir()]);
  if (agentDir !== undefined) roots.add(dirname(agentDir));
  let removed = 0;
  for (const root of roots) {
    let entries: Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(PROVIDER_VIEW_PREFIX) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const path = join(root, entry.name);
      try {
        const metadata = await lstat(path);
        if (now - metadata.mtimeMs < STALE_PROVIDER_VIEW_MS) continue;
        await removeTreeBestEffort(path);
        removed += 1;
      } catch {
        // A view that cannot be inspected or removed is not worth failing startup.
      }
    }
  }
  return removed;
}

/**
 * Builds a throwaway provider view that contains only non-secret configuration.
 * Broker configuration and the startup snapshot travel to the review process
 * over stdin, so no credential-bearing path is reachable by a model filesystem
 * tool and this module never loads the SDK in the worker process.
 */
export async function buildGjcReviewProviderView(
  agentDir: string,
  options: ReviewProviderViewOptions,
): Promise<ReviewProviderView> {
  // The view path only names this attempt's private directory; the real provider
  // path is never bound into the sandbox, so a model reading its own environment
  // learns the provider layout but reaches none of it.
  const directory = await createProviderViewDirectory(agentDir, options.temporaryRoot);
  let releaseBroker: (() => Promise<void>) | undefined;
  try {
    await chmod(directory, 0o700);
    const entries = await readdir(agentDir, { withFileTypes: true });
    for (const entry of entries) {
      const visible = (VISIBLE_FILES as readonly string[]).includes(entry.name);
      const privateDirectory = (PRIVATE_DIRECTORIES as readonly string[]).includes(entry.name);
      const privateFile = PRIVATE_FILE.test(entry.name);
      // Existing overlay checks stay: a linked or wrong-typed private entry is
      // rejected instead of being followed or silently replaced.
      if (privateDirectory || privateFile) {
        if (entry.isSymbolicLink() || (privateDirectory ? !entry.isDirectory() : !entry.isFile()))
          throw new Error("Unsafe review sandbox provider content entry");
      }
      if (!visible) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) throw new Error("Unsafe review sandbox provider content entry");
      const parsed = await readVisibleFile(join(agentDir, entry.name));
      if (parsed === undefined) continue;
      const scrubbed = entry.name === "models.yml" ? scrubProviderConfig(parsed) : scrubProviderSettings(parsed);
      await writeFile(join(directory, entry.name), JSON.stringify(scrubbed ?? {}, null, 2), {
        mode: 0o600,
      });
    }
    // A host authority always serves a sandboxed review. The child then never
    // holds a raw credential, never performs a provider rotation, and never
    // writes credential material to a model-readable path. Concurrent reviews
    // also share the store refresh lease, so a rotating token cannot be
    // replayed.
    const endpoint = await options.acquireBroker();
    releaseBroker = endpoint.release;
    const startupAuth = endpoint.startupAuth;
    const broker = { url: endpoint.url, token: endpoint.token };
    const credentials = encodeSnapshot({ version: 2, startupAuth, broker });
    return {
      directory,
      credentials,
      async cleanup(): Promise<void> {
        try {
          await removeTreeBestEffort(directory);
        } finally {
          const release = releaseBroker;
          releaseBroker = undefined;
          // Teardown must not replace a finished review with a release error.
          await release?.().catch(() => {});
        }
      },
    };
  } catch (error) {
    await removeTreeBestEffort(directory);
    const release = releaseBroker;
    releaseBroker = undefined;
    await release?.().catch(() => {});
    throw error;
  }
}
