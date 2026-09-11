import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { AuthStorage, type CustomTool, ModelRegistry, SessionManager } from "@gajae-code/coding-agent";
import { createAgentSession, Settings } from "@gajae-code/coding-agent/sdk";
import { z } from "zod/v4";

const sealedReader: AgentTool = {
  name: "parang_bundle_read",
  label: "Parang bundle reader",
  description: "Reads only the host-sealed review bundle.",
  parameters: { type: "object", properties: {} },
  execute: async () => ({ content: [{ type: "text", text: "{}" }] }),
};

describe("GJC agent-core spike", () => {
  test("starts with only the caller-provided sealed reader", () => {
    const agent = new Agent({ initialState: { tools: [sealedReader] } });

    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["parang_bundle_read"]);
  });
});

describe("GJC public SDK prerequisites", () => {
  test("delivers a structured result larger than CLI output through a real tool callback", async () => {
    const directory = await mkdtemp(join(tmpdir(), "parang-sdk-prerequisite-"));
    const auth = await AuthStorage.create(join(directory, "auth.db"));
    const settings = Settings.isolated({
      "tools.discoveryMode": "off",
      "memory.backend": "off",
      "skills.enabled": false,
      "compaction.enabled": false,
      "goal.enabled": false,
      "notifications.bellOnComplete": false,
    });
    const registry = new ModelRegistry(auth, join(directory, "models.yml"), settings, { agentDir: directory });
    const database = new Database(":memory:");
    database.run("CREATE TABLE results (call_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, evidence TEXT NOT NULL)");
    const evidence = "exact-head evidence\n".repeat(4_096);
    const provider = "parang-prerequisite";
    let requests = 0;
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    try {
      auth.setRuntimeApiKey(provider, "local-fixture-not-a-credential");
      registry.registerProvider(provider, {
        api: "parang-fixture-api",
        apiKey: "local-fixture-not-a-credential",
        baseUrl: "http://127.0.0.1:1/unreachable",
        models: [
          {
            id: "fixture",
            name: "Deterministic prerequisite fixture",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 32_768,
          },
        ],
        streamSimple: (model) => {
          const first = requests++ === 0;
          const message: AssistantMessage = {
            role: "assistant",
            content: first
              ? [{ type: "toolCall", id: "result-1", name: "submit_review_result", arguments: { evidence } }]
              : [{ type: "text", text: "Result recorded." }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: first ? "toolUse" : "stop",
            timestamp: 1,
          };
          const stream = new AssistantMessageEventStream();
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
          return stream;
        },
      });
      const model = registry.find(provider, "fixture");
      if (!model) throw new Error("Local prerequisite model was not registered");
      const resultSchema = z.object({ evidence: z.string() });
      const resultTool: CustomTool<typeof resultSchema> = {
        name: "submit_review_result",
        label: "Submit review result",
        description: "Record a structured local prerequisite result without publishing.",
        strict: true,
        parameters: resultSchema,
        execute: async (callId, params, _onUpdate, context) => {
          database
            .query("INSERT INTO results VALUES (?, ?, ?)")
            .run(callId, context.sessionManager.getSessionId(), params.evidence);
          return { content: [{ type: "text", text: "Recorded locally; no publication." }] };
        },
      };
      ({ session } = await createAgentSession({
        cwd: directory,
        agentDir: directory,
        authStorage: auth,
        modelRegistry: registry,
        model,
        settings,
        sessionManager: SessionManager.inMemory(directory),
        toolNames: ["submit_review_result"],
        customTools: [resultTool],
        systemPrompt: ["Use the supplied local result tool. No filesystem or network actions."],
        skills: [],
        rules: [],
        contextFiles: [],
        promptTemplates: [],
        slashCommands: [],
        extensions: [],
        disableExtensionDiscovery: true,
        enableMcpAutoload: false,
        enableLsp: false,
        skipPythonPreflight: true,
        notificationHostModeSupported: false,
        sdkHostModeSupported: false,
      }));
      await session.prompt("Record the fixture evidence.", { expandPromptTemplates: false });
      const recorded = database
        .query<{ call_id: string; session_id: string; evidence: string }, []>("SELECT * FROM results")
        .all();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.call_id).toBe("result-1");
      expect(recorded[0]!.session_id).toBe(session.sessionManager.getSessionId());
      expect(Buffer.byteLength(recorded[0]!.evidence)).toBeGreaterThan(16_384);
      expect(recorded[0]!.evidence).toBe(evidence);
      expect(requests).toBe(2);
    } finally {
      await session?.dispose();
      await registry.dispose();
      auth.close();
      await settings.close();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
