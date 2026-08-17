import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const expectedPackages = JSON.parse(process.env.PI_EXPECTED_PACKAGE_SET ?? "null") as string[] | null;
if (!expectedPackages) throw new Error("PI_EXPECTED_PACKAGE_SET is required");

const importPackage = (specifier: string): Promise<Record<string, unknown>> => import(specifier);
const ai = await importPackage("@earendil-works/pi-ai");
const agent = await importPackage("@earendil-works/pi-agent-core");
const codex = await importPackage("@earendil-works/pi-ai/api/openai-codex-responses");
const provider = await importPackage("@earendil-works/pi-ai/providers/openai-codex");

const required = (moduleName: string, value: object, names: string[]) => {
  for (const name of names) {
    if (!(name in value)) throw new Error(`${moduleName} does not export ${name}`);
  }
};
const digest = async (path: string) => {
  const bytes = await readFile(path);
  return { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
};
const installedPackages = new Set<string>();
for await (const path of new Bun.Glob("**/package.json").scan({ cwd: "node_modules", onlyFiles: true })) {
  const pkg = JSON.parse(await readFile(`node_modules/${path}`, "utf8")) as { name?: string; version?: string };
  if (pkg.name && pkg.version) installedPackages.add(`${pkg.name}@${pkg.version}`);
}
const expectedPackageSet = [...new Set(expectedPackages)].sort();
if (JSON.stringify([...installedPackages].sort()) !== JSON.stringify(expectedPackageSet)) {
  throw new Error("installed package set does not exactly match the canonical closure");
}

required("pi-ai", ai, ["AssistantMessageEventStream", "createAssistantMessageEventStream"]);
required("pi-agent-core", agent, ["Agent", "agentLoop", "compact"]);
required("openai-codex-responses", codex, ["stream", "streamSimple"]);
required("openai-codex provider", provider, ["openaiCodexProvider"]);

const message = {
  role: "assistant",
  content: [{ type: "toolCall", id: "call-1", name: "echo", arguments: { value: "ok" } }],
  api: "openai-completions",
  provider: "openai",
  model: "fixture",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "toolUse",
  timestamp: 0,
};
const successStream = (ai.createAssistantMessageEventStream as () => { push(event: unknown): void; result(): Promise<typeof message> })();
successStream.push({ type: "start", partial: message });
successStream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
successStream.push({ type: "toolcall_end", contentIndex: 0, toolCall: message.content[0], partial: message });
successStream.push({ type: "done", reason: "toolUse", message });
const success = await successStream.result();
const toolResult = { role: "toolResult", toolCallId: "call-1", toolName: "echo", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 0 };
if (success.stopReason !== "toolUse" || success.content[0]?.id !== toolResult.toolCallId || success.content[0]?.name !== toolResult.toolName) {
  throw new Error("tool call is not correlated with its result");
}

const cancelled = { ...message, content: [], stopReason: "aborted", errorMessage: "cancelled" };
const cancellationStream = (ai.createAssistantMessageEventStream as () => { push(event: unknown): void; result(): Promise<typeof cancelled> })();
cancellationStream.push({ type: "error", reason: "aborted", error: cancelled });
const cancellation = await cancellationStream.result();
if (cancellation.stopReason !== "aborted" || cancellation.errorMessage !== "cancelled") {
  throw new Error("cancellation error shape changed");
}

const result = {
  schemaVersion: "pi-public-api-probe-result-v1",
  bunVersion: Bun.version,
  packages: {
    piAi: JSON.parse(await readFile("node_modules/@earendil-works/pi-ai/package.json", "utf8")).version,
    piAgentCore: JSON.parse(await readFile("node_modules/@earendil-works/pi-agent-core/package.json", "utf8")).version,
    completeSet: expectedPackageSet,
  },
  publicExports: { agent: ["Agent", "agentLoop", "compact"], ai: ["AssistantMessageEventStream", "createAssistantMessageEventStream"], codex: ["stream", "streamSimple"], provider: ["openaiCodexProvider"] },
  protocol: { successStopReason: success.stopReason, toolCallId: success.content[0]?.id, toolResultCallId: toolResult.toolCallId, cancellationReason: cancellation.stopReason, cancellationErrorMessage: cancellation.errorMessage },
  surfaces: {
    agentIndex: await digest("node_modules/@earendil-works/pi-agent-core/dist/index.d.ts"),
    aiIndex: await digest("node_modules/@earendil-works/pi-ai/dist/index.d.ts"),
    codexApi: await digest("node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.d.ts"),
  },
};

process.stdout.write(`${JSON.stringify(result)}\n`);
