import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const ai = await import("@earendil-works/pi-ai");
const agent = await import("@earendil-works/pi-agent-core");
const codex = await import("@earendil-works/pi-ai/api/openai-codex-responses");
const provider = await import("@earendil-works/pi-ai/providers/openai-codex");

const required = (moduleName: string, value: object, names: string[]) => {
  for (const name of names) {
    if (!(name in value)) throw new Error(`${moduleName} does not export ${name}`);
  }
};

required("pi-ai", ai, ["AssistantMessageEventStream", "createAssistantMessageEventStream"]);
required("pi-agent-core", agent, ["Agent", "agentLoop", "compact"]);
required("openai-codex-responses", codex, ["stream", "streamSimple"]);
required("openai-codex provider", provider, ["openaiCodexProvider"]);

const digest = async (path: string) => {
  const bytes = await readFile(path);
  return { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
};

const result = {
  bunVersion: Bun.version,
  packages: {
    piAi: JSON.parse(await readFile("node_modules/@earendil-works/pi-ai/package.json", "utf8")).version,
    piAgentCore: JSON.parse(await readFile("node_modules/@earendil-works/pi-agent-core/package.json", "utf8")).version,
  },
  publicExports: {
    agent: ["Agent", "agentLoop", "compact"],
    ai: ["AssistantMessageEventStream", "createAssistantMessageEventStream"],
    codex: ["stream", "streamSimple"],
    provider: ["openaiCodexProvider"],
  },
  surfaces: {
    agentIndex: await digest("node_modules/@earendil-works/pi-agent-core/dist/index.d.ts"),
    aiIndex: await digest("node_modules/@earendil-works/pi-ai/dist/index.d.ts"),
    codexApi: await digest("node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.d.ts"),
  },
};

process.stdout.write(`${JSON.stringify(result)}\n`);
