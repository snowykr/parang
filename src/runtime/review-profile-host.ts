import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, AuthStorage, Model } from "@gajae-code/ai/core";
import { transportFailureFacts } from "@gajae-code/ai/utils/fallback-transport";
import type { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { ModelsConfigSchema, ProfilesSchema } from "@gajae-code/coding-agent/config/models-config-schema";
import type { ReviewAnalysisModel } from "./review-analysis-process.js";
import type { ReviewModelInvoke } from "./review-model-transport.js";

const requiredRoles = ["default", "executor", "architect", "planner", "critic"] as const;
const publisherEnvironment = /^(?:GH_|GITHUB_|PARANG_|COPILOT_GITHUB_TOKEN$)/;
const maxReviewResponseTokens = 16_384;

/** Map provider text to a closed diagnostic vocabulary before it can cross the host boundary. */
function safeProviderFailureCode(value: unknown, status: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.toLowerCase();
  if (/context|token.{0,24}(?:limit|length|large)|request.{0,24}(?:large|size)/.test(text)) return "context_limit";
  if (/rate.?limit|too many requests|\b429\b/.test(text)) return "rate_limited";
  if (/timeout|timed out|deadline/.test(text)) return "provider_timeout";
  if (/schema|validation|invalid.{0,24}(?:request|tool|parameter)/.test(text)) return "invalid_request";
  if (/overload|unavailable|internal server|\b5\d\d\b/.test(text)) return "provider_unavailable";
  if (status === 400 || status === 404 || status === 409 || status === 422) return "invalid_request";
  if (status === 401 || status === 403) return "provider_auth_failed";
  if (status === 408 || status === 504) return "provider_timeout";
  if (status === 429) return "rate_limited";
  if (typeof status === "number" && status >= 500 && status <= 599) return "provider_unavailable";
  return "provider_failure";
}

/** Preserve provider-origin retry facts without forwarding arbitrary error text or headers. */
export function safeReviewModelFailure(message: AssistantMessage): AssistantMessage {
  const facts = transportFailureFacts(message.transportFailure);
  const errorCode = (message as AssistantMessage & { errorCode?: unknown }).errorCode;
  const status = message.errorStatus;
  const safeCode =
    typeof errorCode === "string" && errorCode !== "provider_failure" && /^[a-z][a-z0-9_-]{0,63}$/.test(errorCode)
      ? errorCode
      : safeProviderFailureCode(message.errorMessage, status);
  return {
    role: "assistant",
    api: message.api,
    provider: message.provider,
    model: message.model,
    content: message.content,
    usage: message.usage,
    stopReason: message.stopReason,
    timestamp: message.timestamp,
    errorMessage: "Host model request failed",
    ...(safeCode === undefined ? {} : { errorCode: safeCode }),
    ...(message.errorStatus === undefined ? {} : { errorStatus: message.errorStatus }),
    ...(facts === undefined ? {} : { transportFailure: facts }),
  };
}

/** No global settings, user auth storage, discovery refresh, executable credentials, or publisher tokens. */
export function parseReviewModels(yaml: string, preset: string) {
  const config = ModelsConfigSchema.parse(Bun.YAML.parse(yaml));
  if (!config.profiles || !Object.hasOwn(config.profiles, preset))
    throw new Error("Explicit model profile is required");
  const profile = ProfilesSchema.parse({ [preset]: config.profiles[preset] })[preset]!;
  for (const role of requiredRoles)
    if (!profile.model_mapping[role]) throw new Error("Every review role needs an explicit model");
  // A private copy must mean exactly the same thing as the original; never rebase paths or run commands.
  const check = (value: unknown, key = ""): void => {
    if (typeof value === "string") {
      if (value.trimStart().startsWith("!") || /^(?:~\/|\.{1,2}\/|file:)/.test(value.trimStart()))
        throw new Error("Executable or relative configuration is forbidden");
      if (key === "baseUrl") {
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
          throw new Error("Model endpoints must be explicit HTTP origins without embedded credentials");
      }
      if ((key === "apiKeyEnv" || key === "apiKey") && publisherEnvironment.test(value))
        throw new Error("Publisher credential sources are forbidden");
    } else if (Array.isArray(value)) for (const entry of value) check(entry, key);
    else if (value && typeof value === "object") for (const [name, entry] of Object.entries(value)) check(entry, name);
  };
  check(config);
  return { config, profile };
}

/** Project only the selected profile's exact models. No aliases, wildcard resolution or ambient catalog choices. */
export function selectReviewProfile(yaml: string, preset: string, catalog: readonly Model[]) {
  const { config, profile } = parseReviewModels(yaml, preset);
  const selected = new Map<string, Model>();
  const resolveSelector = (selector: string): Model => {
    const exact = selector.replace(/:(minimal|low|medium|high|xhigh|max)$/, "");
    if (/[\s*?]/.test(exact)) throw new Error("Model selectors must be exact");
    const matches = catalog.filter(
      (model) =>
        Object.hasOwn(config.providers ?? {}, model.provider) &&
        (exact === model.id || exact === `${model.provider}/${model.id}`),
    );
    if (matches.length !== 1) throw new Error("Model selector is missing or ambiguous");
    const model = matches[0]!;
    const provider = config.providers![model.provider]!;
    if (
      provider.auth !== "none" &&
      !provider.apiKey &&
      !provider.apiKeyEnv &&
      !provider.openaiCompat?.apiKey &&
      !provider.openaiCompat?.apiKeyEnv
    )
      throw new Error("Selected providers need explicit model-only credentials");
    if (
      model.transport !== "pi-native" &&
      ["bedrock-converse-stream", "google-vertex", "cursor-agent"].includes(model.api)
    )
      throw new Error("Ambient credential chains and external agent processes are forbidden");
    if (selected.has(model.id) && selected.get(model.id) !== model)
      throw new Error("Selected model IDs must be globally unique");
    selected.set(model.id, model);
    return model;
  };
  for (const selectors of Object.values(profile.model_mapping))
    for (const selector of Array.isArray(selectors) ? selectors : [selectors]) resolveSelector(selector!);
  if (
    profile.required_providers.some((provider) => ![...selected.values()].some((model) => model.provider === provider))
  )
    throw new Error("Required provider is outside the selected catalog");
  const defaultSelector = profile.model_mapping.default!;
  const defaultModel = resolveSelector(Array.isArray(defaultSelector) ? defaultSelector[0]! : defaultSelector);
  const models: ReviewAnalysisModel[] = [...selected.values()].map((model) => ({
    provider: model.provider,
    model: {
      id: model.id,
      name: model.name,
      api: model.api,
      reasoning: model.reasoning,
      input: [...model.input],
      cost: {
        input: model.cost.input,
        output: model.cost.output,
        cacheRead: model.cost.cacheRead,
        cacheWrite: model.cost.cacheWrite,
      },
      contextWindow: model.contextWindow,
      maxTokens: Math.min(model.maxTokens, maxReviewResponseTokens),
      ...(model.compat &&
      "supportsReasoningEffort" in model.compat &&
      model.compat.supportsReasoningEffort !== undefined
        ? { compat: { supportsReasoningEffort: model.compat.supportsReasoningEffort } }
        : {}),
      ...(model.thinking === undefined
        ? {}
        : {
            thinking: {
              minLevel: model.thinking.minLevel,
              maxLevel: model.thinking.maxLevel,
              mode: model.thinking.mode,
              ...(model.thinking.levels === undefined ? {} : { levels: [...model.thinking.levels] }),
              ...(model.thinking.defaultLevel === undefined ? {} : { defaultLevel: model.thinking.defaultLevel }),
            },
          }),
    },
  }));
  return {
    models,
    defaultModel: { provider: defaultModel.provider, id: defaultModel.id },
    profiles: { profiles: { [preset]: profile } },
    selected,
  };
}

/** Only call after the CLI's stage, inference-consent and private-state guards. */
export async function openReviewProfileHost(state: string, yaml: string, preset: string) {
  parseReviewModels(yaml, preset);
  const { AuthStorage: Storage, closeModelCache, streamSimple } = await import("@gajae-code/ai/core");
  const { AssistantMessageEventStream } = await import("@gajae-code/ai/utils/event-stream");
  const { ModelRegistry: Registry } = await import("@gajae-code/coding-agent/config/model-registry");
  const { Settings } = await import("@gajae-code/coding-agent/config/settings");
  const stateInfo = await lstat(state);
  if (
    (await realpath(state)) !== state ||
    !stateInfo.isDirectory() ||
    stateInfo.uid !== process.getuid?.() ||
    (stateInfo.mode & 0o7777) !== 0o700
  )
    throw new Error("Model state must be private and owned");
  const directory = await mkdtemp(join(state, "model-host-"));
  let auth: AuthStorage | undefined;
  let registry: ModelRegistry | undefined;
  let settings: ReturnType<typeof Settings.isolated> | undefined;
  const active = new Set<AbortController>();
  const pending = new Set<Promise<void>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    closed = true;
    closing = (async () => {
      for (const controller of active) controller.abort();
      await Promise.allSettled([...pending]);
      let failed = false;
      try {
        await registry?.dispose();
      } catch {
        failed = true;
      }
      try {
        await settings?.close();
      } catch {
        failed = true;
      }
      try {
        auth?.close();
      } catch {
        failed = true;
      }
      try {
        closeModelCache(join(directory, "models.db"));
      } catch {
        failed = true;
      }
      try {
        await rm(directory, { recursive: true });
      } catch {
        failed = true;
      }
      if (failed) throw new Error("Private model host cleanup failed");
    })();
    return closing;
  };
  try {
    settings = Settings.isolated();
    // ModelRegistry opens models.db beside models.yml, even for its initial cache read.
    // Neither that cache nor this credential-bearing snapshot may touch the caller's config directory.
    const modelsPath = join(directory, "models.yml");
    await writeFile(modelsPath, yaml, { flag: "wx", mode: 0o600 });
    try {
      const file = await open(
        join(state, "model-auth.db"),
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      await file.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const authPath = join(state, "model-auth.db");
    const authInfo = await lstat(authPath);
    if (
      (await realpath(authPath)) !== authPath ||
      !authInfo.isFile() ||
      authInfo.nlink !== 1 ||
      authInfo.uid !== process.getuid?.() ||
      (authInfo.mode & 0o7777) !== 0o600
    )
      throw new Error("Model auth state is not private");
    auth = await Storage.create(join(state, "model-auth.db"));
    await chmod(join(state, "model-auth.db"), 0o600);
    registry = new Registry(auth, modelsPath, settings, { agentDir: directory, automaticRefresh: false });
    if (registry.getError()) throw new Error("Explicit model configuration could not be loaded");
    const selected = selectReviewProfile(yaml, preset, registry.getAll());
    const invoke: ReviewModelInvoke = (id, context, options, signal) => {
      if (closed) throw new Error("Model host is closed");
      const model = selected.selected.get(id);
      if (!model) throw new Error("Model is outside the selected profile");
      const controller = new AbortController();
      active.add(controller);
      const requestSignal = AbortSignal.any([signal, controller.signal]);
      const output = new AssistantMessageEventStream(() => controller.abort());
      const work = (async () => {
        let source: import("@gajae-code/ai/utils/event-stream").AssistantMessageEventStream | undefined;
        const abort = () => source?.fail(new Error("Model request cancelled"));
        requestSignal.addEventListener("abort", abort, { once: true });
        try {
          requestSignal.throwIfAborted();
          const apiKey = await registry!.getApiKey(model, undefined, { signal: requestSignal });
          if (!apiKey) throw new Error("Explicit model credential is unavailable");
          requestSignal.throwIfAborted();
          source = streamSimple(model, context, {
            ...options,
            apiKey,
            signal: requestSignal,
            requestMaxRetries: 0,
            streamMaxRetries: 0,
            // Public SDK retry hook; re-resolve rotating credentials, never mutate or invalidate a shared auth store.
            onAuthError: async (provider, oldKey) => {
              if (provider !== model.provider || requestSignal.aborted) return undefined;
              const key = await registry!.getApiKey(model, undefined, { signal: requestSignal });
              return key && key !== oldKey ? key : undefined;
            },
          });
          if (requestSignal.aborted) abort();
          for await (const event of source) {
            if (event.type === "error") output.push({ ...event, error: safeReviewModelFailure(event.error) });
            else if (event.type === "done" && event.message.stopReason === "error")
              output.push({ ...event, message: safeReviewModelFailure(event.message) });
            else output.push(event);
          }
        } catch (error) {
          // A thrown stream failure bypasses the Pi-native event encoder and is
          // later collapsed by Agent into an unclassified model failure. Send
          // one safe terminal envelope instead: no provider text, headers,
          // request data, or credentials cross this boundary.
          const aborted = requestSignal.aborted;
          const facts = transportFailureFacts(error);
          output.push({
            type: "error",
            reason: aborted ? "aborted" : "error",
            error: safeReviewModelFailure({
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              content: [],
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: aborted ? "aborted" : "error",
              errorMessage: aborted ? "Host model request cancelled" : "Host model request failed",
              errorStatus: aborted ? 499 : (facts?.status ?? 502),
              transportFailure:
                facts ?? {
                  kind: "transport",
                  status: aborted ? 499 : 502,
                  providerCode: aborted ? "aborted" : "provider_unavailable",
                },
              timestamp: Date.now(),
            }),
          });
        } finally {
          requestSignal.removeEventListener("abort", abort);
          active.delete(controller);
          output.end();
        }
      })();
      pending.add(work);
      void work.finally(() => pending.delete(work));
      return output;
    };
    return {
      models: selected.models,
      defaultModel: selected.defaultModel,
      profiles: selected.profiles,
      invoke,
      close,
      modelConfigurationDigest: createHash("sha256").update(yaml).digest("hex"),
    };
  } catch {
    await close();
    throw new Error("Private model host could not be prepared");
  }
}
