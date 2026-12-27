import { constants, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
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

/**
 * Pinned @gajae-code/ai 0.23.0 model-cache schema (`src/model-cache.ts`). A
 * row with another version has an unknown payload shape and is ignored.
 */
const MODEL_CACHE_SCHEMA_VERSION = 6;
const MODEL_CACHE_FILE = "models.db";
const MODEL_CACHE_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;
/** A WAL with only its 32-byte header has no frames left to apply. */
const MODEL_CACHE_WAL_HEADER_BYTES = 32;
const OPENAI_FAMILY_APIS = new Set<string>([
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
]);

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
  "ollama-chat",
  "cursor-agent",
  "devin-acp",
  "antigravity-acp",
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

/** Compare the SDK's discovery inputs before URL normalization or defaulting can hide a rewrite. */
function unchangedDiscoverySource(original: unknown, visible: unknown): boolean {
  if (!isRecord(original) || !isRecord(visible)) return false;
  if (Object.hasOwn(original, "headers") || Object.hasOwn(original, "openaiCompat")) return false;
  for (const key of ["baseUrl", "api", "auth"]) {
    if (ownField(original, key) !== ownField(visible, key)) return false;
  }
  if (
    original.api === undefined &&
    dominantOpenAIFamilyModelApi(original.models) !== dominantOpenAIFamilyModelApi(visible.models)
  ) {
    return false;
  }
  const discovery = ownField(original, "discovery");
  const mounted = ownField(visible, "discovery");
  if (!isRecord(discovery) || !isRecord(mounted)) return discovery === mounted;
  return ["type", "apiByModelPrefix", "modelsDevProvider", "outputModalities", "inputModalities"].every((key) =>
    isDeepStrictEqual(ownField(discovery, key), ownField(mounted, key)),
  );
}

/** Check every original key, including entries overwritten by a collision in the view. */
function excludedDiscoveryProviderKeys(modelsConfig: unknown, scrubbed: unknown): ReadonlySet<string> {
  const excluded = new Set<string>();
  if (!isRecord(modelsConfig) || !isRecord(modelsConfig.providers)) return excluded;
  const seen = new Set<string>();
  for (const [name, provider] of Object.entries(modelsConfig.providers)) {
    const visible = scrubConfigString(name);
    if (!visible) continue;
    // Selectors can match case-insensitively, but the cache belongs to the exact host name.
    const key = visible.toLowerCase();
    const mounted = ownField(ownField(scrubbed, "providers"), visible);
    if (visible !== name || seen.has(key) || !unchangedDiscoverySource(provider, mounted)) {
      excluded.add(key);
    }
    seen.add(key);
  }
  return excluded;
}

/** Copies only allowlisted, non-secret settings from config.yml and settings.json. */
export function scrubProviderSettings(value: unknown): unknown {
  return applyViewField(REVIEW_SETTINGS_VIEW_FIELDS, value);
}

interface CachedModelCacheRow {
  readonly version: number;
  readonly dynamic_model_ids: string | null;
  readonly dynamic_model_provenance: string | null;
  readonly models: string;
}

type CachedModelRecord = Record<string, unknown> & { readonly id: string };

interface SelectedProviderModels {
  readonly providerName: string;
  readonly provider: Record<string, unknown>;
  readonly selectors: readonly { readonly provider: string; readonly id: string }[];
  readonly existingModelIds: ReadonlySet<string>;
  readonly endpoints: ReadonlySet<string>;
  readonly expectedProvenance: string;
}

interface ModelCacheFileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

interface ModelCacheReader {
  readonly database: Database;
  readonly cachePath: string;
  readonly identity: ModelCacheFileIdentity;
}

interface ModelCacheInspection {
  readonly identity: ModelCacheFileIdentity;
  readonly uncheckpointedWal: boolean;
}

function ownField(record: unknown, key: string): unknown {
  return isRecord(record) && Object.hasOwn(record, key) ? record[key] : undefined;
}

// Scrubbing may rewrite a key or selector. Only unchanged entries at the same path can authorize discovery.
function collectSelectorValues(value: unknown, original: unknown, selectors: string[]): void {
  if (typeof value === "string" && typeof original === "string") {
    const entries = value.split(",");
    const originals = original.split(",");
    if (entries.length !== originals.length) return;
    for (const [index, entry] of entries.entries()) {
      if (entry !== originals[index]) continue;
      const selector = entry.trim();
      if (selector.length > 0) selectors.push(selector);
    }
    return;
  }
  if (!Array.isArray(value) || !Array.isArray(original)) return;
  for (const [index, entry] of value.entries()) collectSelectorValues(entry, original[index], selectors);
}

// Even an unchanged selector path is ambiguous when another key scrubs to that path.
function rewrittenKeys(original: unknown): ReadonlySet<string> {
  const keys = new Set<string>();
  if (!isRecord(original)) return keys;
  for (const key of Object.keys(original)) {
    const visible = scrubConfigString(key);
    if (visible && visible !== key) keys.add(visible);
  }
  return keys;
}

function collectModelRoleSelectors(roles: unknown, original: unknown, selectors: string[]): void {
  if (!isRecord(roles)) return;
  const excluded = rewrittenKeys(original);
  for (const [key, value] of Object.entries(roles)) {
    if (!excluded.has(key)) collectSelectorValues(value, ownField(original, key), selectors);
  }
}

function collectModelConfigSelectors(modelsConfig: unknown, original: unknown, selectors: string[]): void {
  const bindings = ownField(modelsConfig, "modelBindings");
  const originalBindings = ownField(original, "modelBindings");
  for (const key of ["modelRoles", "agentModelOverrides"]) {
    collectModelRoleSelectors(ownField(bindings, key), ownField(originalBindings, key), selectors);
  }
  const profiles = ownField(modelsConfig, "profiles");
  if (!isRecord(profiles)) return;
  const originalProfiles = ownField(original, "profiles");
  const excluded = rewrittenKeys(originalProfiles);
  for (const [name, profile] of Object.entries(profiles)) {
    if (excluded.has(name)) continue;
    collectModelRoleSelectors(
      ownField(profile, "model_mapping"),
      ownField(ownField(originalProfiles, name), "model_mapping"),
      selectors,
    );
  }
}

/** Parses one explicit `provider/modelId` selector, preserving the full model id including suffixes. */
function parseExplicitModelSelector(selector: string): { readonly provider: string; readonly id: string } | undefined {
  const trimmed = selector.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  const provider = trimmed.slice(0, slash).trim();
  const id = trimmed.slice(slash + 1).trim();
  if (provider.length === 0 || id.length === 0) return undefined;
  return { provider, id };
}

/** Candidate model ids in SDK resolution order: full selector id first, then its final-colon base. */
function selectorModelIdCandidates(fullId: string): readonly string[] {
  const candidates = [fullId];
  const colon = fullId.lastIndexOf(":");
  if (colon > 0) {
    const base = fullId.slice(0, colon);
    if (base.length > 0 && base.toLowerCase() !== fullId.toLowerCase()) candidates.push(base);
  }
  return candidates;
}

function canonicalEndpoint(value: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${path}`;
}

function openAIListEndpoint(value: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  const trimmed = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
  return canonicalEndpoint(parsed.toString());
}

function originV1Endpoint(value: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  return canonicalEndpoint(`${parsed.protocol}//${parsed.host}/v1`);
}

function providerDiscoveryEndpoints(value: string, discoveryType: string): readonly string[] {
  if (discoveryType === "ollama") {
    const endpoint = originV1Endpoint(value);
    return endpoint === undefined ? [] : [endpoint];
  }
  if (discoveryType === "llama.cpp") {
    const endpoint = canonicalEndpoint(value);
    return endpoint === undefined ? [] : [endpoint];
  }
  const endpoint = openAIListEndpoint(value);
  return endpoint === undefined ? [] : [endpoint];
}

function dominantOpenAIFamilyModelApi(models: unknown): string | undefined {
  if (!Array.isArray(models)) return undefined;
  const counts = new Map<string, number>();
  for (const model of models) {
    if (!isRecord(model) || typeof model.api !== "string" || !OPENAI_FAMILY_APIS.has(model.api)) continue;
    counts.set(model.api, (counts.get(model.api) ?? 0) + 1);
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [api, count] of counts) {
    if (count > bestCount) {
      best = api;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Only providers whose pinned SDK configuration enables `/models` discovery
 * can contribute cached models, and only for the endpoint that configuration
 * currently names. Derived endpoints mirror the SDK's quiet normalization:
 * ollama discovers from `<origin>/v1`, llama.cpp from its trimmed base, and
 * every OpenAI-compatible / models.dev discovery from `<base>/v1`.
 */
function providerDiscoveryTargets(
  providerName: string,
  provider: Record<string, unknown>,
): { readonly eligible: boolean; readonly endpoints: ReadonlySet<string> } {
  const discovery = isRecord(provider.discovery) ? provider.discovery : undefined;
  const discoveryType = discovery !== undefined && typeof discovery.type === "string" ? discovery.type : undefined;
  const openaiCompat = isRecord(provider.openaiCompat) ? provider.openaiCompat : undefined;
  const openaiCompatBaseUrl =
    openaiCompat !== undefined && typeof openaiCompat.baseUrl === "string" ? openaiCompat.baseUrl : undefined;
  const configuredApi = typeof provider.api === "string" ? provider.api : dominantOpenAIFamilyModelApi(provider.models);
  const autoDiscovery =
    discovery === undefined &&
    openaiCompat === undefined &&
    providerName !== "vllm" &&
    providerName !== "sglang" &&
    configuredApi !== undefined &&
    OPENAI_FAMILY_APIS.has(configuredApi) &&
    typeof provider.baseUrl === "string" &&
    provider.baseUrl.length > 0;
  if (discovery !== undefined && discoveryType === undefined) {
    return { eligible: false, endpoints: new Set<string>() };
  }
  if (discovery === undefined && openaiCompatBaseUrl === undefined && !autoDiscovery) {
    return { eligible: false, endpoints: new Set<string>() };
  }
  const endpoints = new Set<string>();
  if (discoveryType !== undefined && typeof provider.baseUrl === "string") {
    for (const endpoint of providerDiscoveryEndpoints(provider.baseUrl, discoveryType)) endpoints.add(endpoint);
  }
  if (autoDiscovery && typeof provider.baseUrl === "string") {
    for (const endpoint of providerDiscoveryEndpoints(provider.baseUrl, "openai-models-list")) endpoints.add(endpoint);
  }
  if (openaiCompatBaseUrl !== undefined) {
    for (const endpoint of providerDiscoveryEndpoints(openaiCompatBaseUrl, "openai-models-list")) {
      endpoints.add(endpoint);
    }
  }
  return { eligible: true, endpoints };
}

function sortedStringEntries(record: unknown): Array<[string, string]> {
  if (!isRecord(record)) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") entries.push([key, value]);
  }
  return entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

function normalizeEffectiveDiscoveryBaseUrl(baseUrl: string, discoveryType: string): string {
  try {
    const parsed = new URL(baseUrl);
    if (discoveryType === "ollama") return `${parsed.protocol}//${parsed.host}`;
    const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
    if (discoveryType === "llama.cpp") return `${parsed.protocol}//${parsed.host}${trimmedPath}`;
    parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath || "/v1" : `${trimmedPath}/v1`;
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return baseUrl;
  }
}

function normalizeDiscoveryEvidenceEndpoint(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
    return `${parsed.protocol}//${parsed.host}${trimmedPath}${parsed.search}`;
  } catch {
    return endpoint.replace(/\/+$/g, "");
  }
}

/**
 * Mirrors the pinned SDK's configured-discovery provenance fingerprint only for
 * contexts whose credential evidence is provable from visible config: an
 * explicit `auth: none` provider with no local openaiCompat discovery context.
 * The hash binds the normalized endpoint, empty visible headers, discovery
 * shape, and credentialless auth evidence. A credentialed provider, hidden or
 * runtime request header, or any other unprovable input leaves the fingerprint
 * undefined, so the cache row is not accepted.
 */
function expectedDiscoveryProvenance(providerName: string, provider: Record<string, unknown>): string | undefined {
  if (provider.auth !== "none" || isRecord(provider.openaiCompat)) return undefined;
  const discovery = isRecord(provider.discovery) ? provider.discovery : undefined;
  const explicitType = discovery !== undefined && typeof discovery.type === "string" ? discovery.type : undefined;
  if (discovery !== undefined && explicitType === undefined) return undefined;
  const configuredApi = typeof provider.api === "string" ? provider.api : dominantOpenAIFamilyModelApi(provider.models);
  if (configuredApi === undefined) return undefined;
  const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl : undefined;
  if (baseUrl === undefined) return undefined;
  const discoveryType =
    discovery === undefined
      ? providerName !== "vllm" && providerName !== "sglang" && OPENAI_FAMILY_APIS.has(configuredApi)
        ? "openai-models-list"
        : undefined
      : explicitType;
  if (discoveryType === undefined) return undefined;
  const effectiveBaseUrl = normalizeEffectiveDiscoveryBaseUrl(baseUrl, discoveryType);
  try {
    const parsed = new URL(effectiveBaseUrl);
    if (parsed.username || parsed.password || parsed.search) return undefined;
  } catch {
    return undefined;
  }
  const endpoint = normalizeDiscoveryEvidenceEndpoint(effectiveBaseUrl);
  const outputModalitiesValue = discovery?.outputModalities;
  const outputModalities = Array.isArray(outputModalitiesValue)
    ? outputModalitiesValue.filter((value: unknown): value is string => typeof value === "string").sort()
    : undefined;
  const inputModalitiesValue = discovery?.inputModalities;
  const inputModalities = Array.isArray(inputModalitiesValue)
    ? inputModalitiesValue.filter((value: unknown): value is string => typeof value === "string").sort()
    : undefined;
  const modelsDevProviderValue = discovery?.modelsDevProvider;
  const context = JSON.stringify({
    authEvidence: `credentialless:${providerName}`,
    endpoint,
    headers: [],
    discoveryType,
    api: configuredApi,
    apiByModelPrefix: sortedStringEntries(discovery?.apiByModelPrefix),
    modelsDevProvider: typeof modelsDevProviderValue === "string" ? modelsDevProviderValue : "",
    ...(outputModalities !== undefined ? { outputModalities } : {}),
    ...(inputModalities !== undefined ? { inputModalities } : {}),
    ...(discoveryType === "rapid-mlx" ? { rapidMlxAdmission: "operator-selected" } : {}),
  });
  return createHash("sha256").update("gajae:model-discovery-provenance\0").update(context).digest("hex");
}

/** Applies the existing model-field allowlist to one cached SDK model record. */
function safeStaticCachedModel(model: Record<string, unknown>): Record<string, unknown> | undefined {
  const scrubbed = applyViewField(objectOf(MODEL_FIELDS), model);
  if (!isRecord(scrubbed)) return undefined;
  if (typeof scrubbed.id !== "string" || scrubbed.id.length === 0) return undefined;
  if ("name" in scrubbed && (typeof scrubbed.name !== "string" || scrubbed.name.length === 0)) delete scrubbed.name;
  if ("cost" in scrubbed) {
    const cost = scrubbed.cost;
    if (
      !isRecord(cost) ||
      !["input", "output", "cacheRead", "cacheWrite"].every((key) => typeof cost[key] === "number")
    ) {
      delete scrubbed.cost;
    }
  }
  if ("thinking" in scrubbed) {
    const thinking = scrubbed.thinking;
    if (!isRecord(thinking) || !["minLevel", "maxLevel", "mode"].every((key) => typeof thinking[key] === "string")) {
      delete scrubbed.thinking;
    }
  }
  if (
    "maxTokens" in scrubbed &&
    !(typeof scrubbed.maxTokens === "number" && Number.isSafeInteger(scrubbed.maxTokens) && scrubbed.maxTokens > 0)
  ) {
    delete scrubbed.maxTokens;
  }
  if (
    "streamIdleTimeoutMs" in scrubbed &&
    !(
      typeof scrubbed.streamIdleTimeoutMs === "number" &&
      Number.isSafeInteger(scrubbed.streamIdleTimeoutMs) &&
      scrubbed.streamIdleTimeoutMs >= 0 &&
      scrubbed.streamIdleTimeoutMs <= 2 ** 31 - 1
    )
  ) {
    delete scrubbed.streamIdleTimeoutMs;
  }
  for (const key of ["contextPromotionTarget", "wireModelId"] as const) {
    const value = scrubbed[key];
    if (value !== undefined && (typeof value !== "string" || value.length === 0)) delete scrubbed[key];
  }
  return scrubbed;
}

function modelCacheFileIdentity(metadata: Stats): ModelCacheFileIdentity {
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
    ctimeMs: metadata.ctimeMs,
  };
}

function sameModelCacheFileIdentity(left: ModelCacheFileIdentity, right: ModelCacheFileIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

/**
 * Inspects the database and its WAL/SHM sidecars without opening SQLite yet.
 * A symbolic link (or a linked sidecar) is rejected rather than followed so a
 * view can never read a path outside the provider directory.
 */
async function inspectModelCache(cachePath: string): Promise<ModelCacheInspection | undefined> {
  let metadata: Stats;
  try {
    metadata = await lstat(cachePath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error("Unsafe review sandbox provider content entry");
  let uncheckpointedWal = false;
  for (const suffix of MODEL_CACHE_SIDECAR_SUFFIXES) {
    try {
      const sidecar = await lstat(`${cachePath}${suffix}`);
      if (sidecar.isSymbolicLink() || !sidecar.isFile())
        throw new Error("Unsafe review sandbox provider content entry");
      if (suffix === "-wal" && sidecar.size > MODEL_CACHE_WAL_HEADER_BYTES) uncheckpointedWal = true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
  }
  return { identity: modelCacheFileIdentity(metadata), uncheckpointedWal };
}

async function isModelCacheReaderCurrent(reader: ModelCacheReader): Promise<boolean> {
  try {
    const current = await inspectModelCache(reader.cachePath);
    if (current === undefined || current.uncheckpointedWal) return false;
    return sameModelCacheFileIdentity(reader.identity, current.identity);
  } catch {
    return false;
  }
}

/** SQLite URI path form with only percent-encoded pathname bytes. */
function modelCacheDatabaseUri(cachePath: string): string {
  const pathname = pathToFileURL(cachePath).pathname;
  return `file:${pathname}?mode=ro&immutable=1`;
}

/**
 * Opens the host model cache read-only without creating, migrating, or writing
 * anything. `immutable=1` prevents SQLite from creating WAL/SHM sidecars or
 * taking locks on read-only opens. Because an immutable connection ignores
 * uncheckpointed WAL frames, a WAL sidecar with frames fails closed instead of
 * materializing stale main-database rows. Callers re-check this snapshot after
 * reading and discard the result if the host cache changed concurrently.
 */
async function openModelCacheReader(agentDir: string): Promise<ModelCacheReader | undefined> {
  const cachePath = join(agentDir, MODEL_CACHE_FILE);
  const inspection = await inspectModelCache(cachePath);
  if (inspection === undefined || inspection.uncheckpointedWal || inspection.identity.size === 0) return undefined;
  let database: Database;
  try {
    database = new Database(
      modelCacheDatabaseUri(cachePath),
      constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
    );
  } catch {
    return undefined;
  }
  return { database, cachePath, identity: inspection.identity };
}

/** Reads only cached models whose discovery context fingerprint matches the visible provider config. */
function readCachedProviderModels(
  database: Database,
  providerName: string,
  expectedProvenance: string,
): readonly CachedModelRecord[] {
  try {
    const row = database
      .query<CachedModelCacheRow, [string]>(
        "SELECT version, dynamic_model_ids, dynamic_model_provenance, models FROM model_cache WHERE provider_id = ?",
      )
      .get(providerName);
    if (row === null || row === undefined) return [];
    if (row.version !== MODEL_CACHE_SCHEMA_VERSION) return [];
    if (
      typeof row.dynamic_model_ids !== "string" ||
      typeof row.dynamic_model_provenance !== "string" ||
      row.dynamic_model_provenance !== expectedProvenance ||
      typeof row.models !== "string"
    ) {
      return [];
    }
    const dynamicIds = JSON.parse(row.dynamic_model_ids) as unknown;
    const models = JSON.parse(row.models) as unknown;
    if (!Array.isArray(dynamicIds) || !dynamicIds.every((id): id is string => typeof id === "string")) return [];
    if (!Array.isArray(models)) return [];
    const dynamicIdSet = new Set(dynamicIds);
    return models.filter(
      (model): model is CachedModelRecord =>
        isRecord(model) && typeof model.id === "string" && dynamicIdSet.has(model.id),
    );
  } catch {
    return [];
  }
}

function selectedCachedModels(
  request: SelectedProviderModels,
  cachedModels: readonly CachedModelRecord[],
): Record<string, unknown>[] {
  // Case folding is only an index. The SDK checks the original provider/id pair first.
  const groups = new Map<string, Set<string>>();
  const indexId = (id: string): void => {
    const key = id.toLowerCase();
    const group = groups.get(key);
    if (group === undefined) groups.set(key, new Set([id]));
    else group.add(id);
  };
  for (const id of request.existingModelIds) indexId(id);
  for (const model of cachedModels) indexId(model.id);

  const selected = new Set<string>();
  const ambiguous = new Set<string>();
  const suffixBases = new Map<string, string>();
  for (const selector of request.selectors) {
    const candidates = selectorModelIdCandidates(selector.id);
    for (const id of candidates) {
      const key = id.toLowerCase();
      const group = groups.get(key);
      if (group === undefined) continue;
      if (selector.provider === request.providerName && group.has(id)) selected.add(id);
      else if (group.size === 1) selected.add(group.values().next().value!);
      else ambiguous.add(key);
      // A full match takes precedence even when it cannot be published.
      if (id === selector.id && candidates[1] !== undefined) suffixBases.set(key, candidates[1].toLowerCase());
      break;
    }
  }

  const approved = new Map<string, Record<string, unknown>>();
  for (const record of cachedModels) {
    if (!selected.has(record.id) || request.existingModelIds.has(record.id) || approved.has(record.id)) continue;
    if (record.provider !== request.providerName) continue;
    const safe = safeStaticCachedModel(record);
    if (safe === undefined || safe.id !== record.id || typeof safe.baseUrl !== "string") continue;
    const endpoint = canonicalEndpoint(safe.baseUrl);
    if (endpoint !== undefined && request.endpoints.has(endpoint)) approved.set(record.id, safe);
  }

  // A non-exact selector cannot authorize a cache entry. Publishing a subset
  // would silently redirect it, so require every variant independently approved.
  const blocked = new Set<string>();
  for (const [key, group] of groups) {
    for (const id of group) {
      if (!ambiguous.has(key) && !selected.has(id)) continue;
      if (!request.existingModelIds.has(id) && !approved.has(id)) blocked.add(key);
    }
  }
  // Don't expose another role's base as a thinking fallback for a refused full ID.
  for (const [full, base] of [...suffixBases].sort(([a], [b]) => b.length - a.length)) {
    if (!blocked.has(full)) continue;
    if (![...groups.get(full)!].some((id) => request.existingModelIds.has(id))) blocked.add(base);
  }
  // Retain cache order, not role enumeration order, for SDK tie-breaking.
  return [...approved].filter(([id]) => !blocked.has(id.toLowerCase())).map(([, model]) => model);
}

/**
 * Materializes only explicitly selected, dynamically discovered host-cache
 * models as allowlisted static metadata in the scrubbed models config. The
 * cache file and unselected models are never copied into the view, and the
 * existing model-field scrubber stays the sole publication gate.
 */
async function appendSelectedDiscoveredModels(
  agentDir: string,
  modelsConfig: Record<string, unknown>,
  selectors: readonly string[],
  excludedProviderKeys: ReadonlySet<string>,
): Promise<Record<string, unknown>> {
  const providers = modelsConfig.providers;
  if (!isRecord(providers)) return modelsConfig;
  if (selectors.length === 0) return modelsConfig;
  const parsedSelectors = selectors
    .map(parseExplicitModelSelector)
    .filter((value): value is { readonly provider: string; readonly id: string } => value !== undefined);
  if (parsedSelectors.length === 0) return modelsConfig;
  const providerNamesByLower = new Map<string, string[]>();
  for (const name of Object.keys(providers)) {
    const lower = name.toLowerCase();
    const names = providerNamesByLower.get(lower);
    if (names === undefined) providerNamesByLower.set(lower, [name]);
    else names.push(name);
  }
  const selectedByProvider = new Map<string, typeof parsedSelectors>();
  for (const selector of parsedSelectors) {
    const matches = providerNamesByLower.get(selector.provider.toLowerCase());
    if (matches === undefined || matches.length !== 1) continue;
    const providerName = matches[0]!;
    let targets = selectedByProvider.get(providerName);
    if (targets === undefined) {
      targets = [];
      selectedByProvider.set(providerName, targets);
    }
    targets.push(selector);
  }
  if (selectedByProvider.size === 0) return modelsConfig;
  const requests: SelectedProviderModels[] = [];
  for (const [providerName, targets] of selectedByProvider) {
    const provider = providers[providerName];
    if (!isRecord(provider)) continue;
    if (excludedProviderKeys.has(providerName.toLowerCase())) continue;
    const discovery = providerDiscoveryTargets(providerName, provider);
    if (!discovery.eligible || discovery.endpoints.size === 0) continue;
    const expectedProvenance = expectedDiscoveryProvenance(providerName, provider);
    if (expectedProvenance === undefined) continue;
    const existing = new Set<string>();
    if (Array.isArray(provider.models)) {
      for (const model of provider.models) {
        if (isRecord(model) && typeof model.id === "string") existing.add(model.id);
      }
    }
    const selectorsToResolve = targets.filter(({ provider, id }) => provider !== providerName || !existing.has(id));
    if (selectorsToResolve.length === 0) continue;
    requests.push({
      providerName,
      provider,
      selectors: selectorsToResolve,
      existingModelIds: existing,
      endpoints: discovery.endpoints,
      expectedProvenance,
    });
  }
  if (requests.length === 0) return modelsConfig;
  const reader = await openModelCacheReader(agentDir);
  if (reader === undefined) return modelsConfig;
  const proposals: Array<{ readonly provider: Record<string, unknown>; readonly models: Record<string, unknown>[] }> =
    [];
  try {
    for (const request of requests) {
      const cachedModels = readCachedProviderModels(reader.database, request.providerName, request.expectedProvenance);
      if (cachedModels.length === 0) continue;
      const appended = selectedCachedModels(request, cachedModels);
      if (appended.length === 0) continue;
      proposals.push({ provider: request.provider, models: appended });
    }
  } finally {
    try {
      reader.database.close();
    } catch {
      // Closing a read-only reader cannot invalidate the built view.
    }
  }
  if (proposals.length === 0 || !(await isModelCacheReaderCurrent(reader))) return modelsConfig;
  for (const proposal of proposals) {
    const currentModels = Array.isArray(proposal.provider.models) ? proposal.provider.models : [];
    proposal.provider.models = [...currentModels, ...proposal.models];
  }
  return modelsConfig;
}

async function readVisibleFile(path: string): Promise<unknown | undefined> {
  let metadata: Stats;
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
    const scrubbedFiles = new Map<string, unknown>();
    const selectorsByFile = new Map<string, string[]>();
    let excludedProviderKeys: ReadonlySet<string> = new Set<string>();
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
      if (entry.name === "models.yml") excludedProviderKeys = excludedDiscoveryProviderKeys(parsed, scrubbed);
      const selectors: string[] = [];
      if (entry.name === "models.yml") collectModelConfigSelectors(scrubbed, parsed, selectors);
      else collectModelRoleSelectors(ownField(scrubbed, "modelRoles"), ownField(parsed, "modelRoles"), selectors);
      selectorsByFile.set(entry.name, selectors);
      scrubbedFiles.set(entry.name, scrubbed ?? {});
    }
    const scrubbedModels = scrubbedFiles.get("models.yml");
    if (isRecord(scrubbedModels)) {
      scrubbedFiles.set(
        "models.yml",
        await appendSelectedDiscoveredModels(
          agentDir,
          scrubbedModels,
          ["config.yml", "settings.json", "models.yml"].flatMap((name) => selectorsByFile.get(name) ?? []),
          excludedProviderKeys,
        ),
      );
    }
    for (const [name, scrubbed] of scrubbedFiles) {
      await writeFile(join(directory, name), JSON.stringify(scrubbed, null, 2), {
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
