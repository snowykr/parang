import { discoverAuthStorage } from "@gajae-code/coding-agent/sdk";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resolveModelChainWithAuth } from "@gajae-code/coding-agent/config/model-resolver";
import { streamSimple, type Model } from "@gajae-code/ai";
import type { JsonValue } from "../contracts/canonical.js";
import type { GjcHostModelTransport } from "./gjc-production-tree-launcher.js";

/** Resolves the configured SDK profile and host-only credential before the daemon opens storage. */
export async function createGjcHostModelTransport(preset: string, agentDir: string): Promise<GjcHostModelTransport> {
  const authStorage = await discoverAuthStorage(agentDir);
  const registry = new ModelRegistry(authStorage);
  await registry.refresh();
  const profile = registry.getModelProfile(preset);
  const selector = profile?.modelMapping.executor ?? profile?.modelMapping.default;
  if (selector === undefined) throw new Error(`GJC preset ${preset} has no host model selector`);
  const selectors = Array.isArray(selector) ? selector : [selector];
  const resolved = await resolveModelChainWithAuth(selectors, registry, undefined, `parang:${preset}`, { aliasIntent: "preset-equivalent" });
  if (resolved.model === undefined) throw new Error(`GJC preset ${preset} has no authenticated model`);
  const model = resolved.model as Model;
  const apiKey = await registry.getApiKey(model, `parang:${preset}`);
  if (apiKey === undefined) throw new Error(`GJC host credential is unavailable for ${model.provider}`);
  let transportTail: Promise<void> = Promise.resolve();
  return {
    preset,
    async *stream(request): AsyncIterable<JsonValue> {
      const prior = transportTail;
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      transportTail = prior.then(() => current);
      await prior;
      const transportAbort = new AbortController();
      const signal = AbortSignal.any([request.signal, transportAbort.signal]);
      try {
        if (request.signal.aborted)
          throw request.signal.reason instanceof Error ? request.signal.reason : new Error("host model request aborted");
        // Do not pass the signal through streamSimple: its SSE helper wraps the
        // response in a signal-bound TransformStream, which can hot-spin Bun's
        // event loop while the gateway stream is idle. Bind cancellation at
        // fetch instead so the native response body remains directly readable.
        const events = streamSimple(model, request.context as never, {
          apiKey,
          maxTokens: request.maxTokens,
          fetch: (input, init) => fetch(input, { ...init, signal }),
        });
        for await (const event of events) {
          yield event as unknown as JsonValue;
          if (event.type === "done" || event.type === "error") break;
        }
      } finally {
        transportAbort.abort(new Error("host model stream terminal event observed"));
        release();
      }
    },
  };
}
