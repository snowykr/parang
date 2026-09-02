import { discoverAuthStorage } from "@gajae-code/coding-agent/sdk";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resolveModelChainWithAuth } from "@gajae-code/coding-agent/config/model-resolver";
import { streamSimple, type Model } from "@gajae-code/ai";
import type { JsonValue } from "../contracts/canonical.js";
import { readNativeFd, readNativeFdText, spawnNativeCommand } from "./native-child-process.js";
import type { GjcHostModelTransport } from "./gjc-production-tree-launcher.js";

const PYTHON_SSE_CLIENT = `
import json, os, sys, urllib.request
headers = json.loads(os.environ["PARANG_MODEL_HEADERS"])
request = urllib.request.Request(os.environ["PARANG_MODEL_URL"], data=sys.stdin.buffer.read(), headers=headers, method="POST")
with urllib.request.urlopen(request) as response:
    while True:
        line = response.readline()
        if not line:
            break
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
`;

async function* readNativeSse(fd: number): AsyncGenerator<JsonValue> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of readNativeFd(fd)) {
    buffered += decoder.decode(chunk, { stream: true });
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(buffered);
      if (boundary?.index === undefined) break;
      const block = buffered.slice(0, boundary.index);
      buffered = buffered.slice(boundary.index + boundary[0].length);
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data && data !== "[DONE]") yield JSON.parse(data) as JsonValue;
    }
  }
}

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
      let nativeProcess: ReturnType<typeof spawnNativeCommand> | undefined;
      const stopNativeProcess = (): void => nativeProcess?.kill();
      signal.addEventListener("abort", stopNativeProcess, { once: true });
      try {
        if (request.signal.aborted)
          throw request.signal.reason instanceof Error ? request.signal.reason : new Error("host model request aborted");
        let events: AsyncIterable<JsonValue>;
        if (model.transport === "pi-native" && model.baseUrl) {
          nativeProcess = spawnNativeCommand({
                  argv: ["/usr/bin/python3", "-c", PYTHON_SSE_CLIENT],
                  env: {
                    PARANG_MODEL_URL: `${model.baseUrl.replace(/\/+$/, "")}/v1/pi/stream`,
                    PARANG_MODEL_HEADERS: JSON.stringify({
                      "Content-Type": "application/json",
                      Accept: "text/event-stream",
                      ...model.headers,
                      Authorization: model.headers?.Authorization ?? `Bearer ${apiKey}`,
                    }),
                  },
                  stdin: Buffer.from(
                    JSON.stringify({
                      modelId: model.id,
                      context: request.context,
                      options: { maxTokens: request.maxTokens },
                      stream: true,
                    }),
                  ),
                });
          void readNativeFdText(nativeProcess.stderr);
          events = readNativeSse(nativeProcess.stdout);
        } else {
          events = streamSimple(model, request.context as never, {
            apiKey,
            maxTokens: request.maxTokens,
            signal,
          }) as unknown as AsyncIterable<JsonValue>;
        }
        for await (const event of events) {
          yield event;
          if ((event as { type?: unknown }).type === "done" || (event as { type?: unknown }).type === "error") break;
        }
      } finally {
        transportAbort.abort(new Error("host model stream terminal event observed"));
        signal.removeEventListener("abort", stopNativeProcess);
        stopNativeProcess();
        await nativeProcess?.exited;
        release();
      }
    },
  };
}
