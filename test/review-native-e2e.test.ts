import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import type { AssistantMessage, Model } from "@gajae-code/ai/core";
import type { Effort } from "@gajae-code/ai/model-thinking";
import { streamSimple } from "@gajae-code/ai/core";
import { AuthStorage, ModelRegistry, Settings } from "@gajae-code/coding-agent";
import type { ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import { runConfinedGjcAnalysis } from "../src/runtime/gjc-review-session.js";
import { startReviewModelGateway } from "../src/runtime/review-model-transport.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const livePrerequisite = process.env.PARANG_REVIEW_LIVE_PREREQUISITE === "1";

/** Fake provider responses only: SDK, native tasks, plugin callbacks and OS boundary are real. */
test.each(
  livePrerequisite
    ? ["success"]
    : [
        "success",
        "nested",
        "unsafe_role",
        "unsafe_grandchild",
        "record_failure",
        "abort_after_record",
        "capability_disabled",
        "fallback",
      ],
)(
  `${livePrerequisite ? "actual preset" : "deterministic"} confined native bootstrap %s`,
  async (scenario) => {
    const nested = scenario === "nested" || scenario === "unsafe_grandchild";
    const unsafe = scenario === "unsafe_role" || scenario === "unsafe_grandchild";
    const directory = await mkdtemp(join(tmpdir(), "parang-e2e-"));
    const corpus = join(directory, "corpus");
    const state = join(directory, "state");
    const modelDir = join(directory, "model");
    const publisher = join(directory, "publisher");
    const bundle = join(directory, "plugin");
    for (const path of [corpus, state, modelDir, publisher, bundle]) await mkdir(path, { mode: 0o700 });
    const fixtureGit = async (args: string[]) => {
      const child = Bun.spawn(["/usr/bin/git", ...args], {
        cwd: corpus,
        env: { PATH: "/usr/bin:/bin", HOME: state, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, output, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (exit !== 0) throw new Error(`Local fixture git failed: ${error}`);
      return output.trim();
    };
    await fixtureGit(["init", "--quiet", "--initial-branch=fixture"]);
    await writeFile(join(corpus, "fixture.txt"), "Trusted local prerequisite; not a production repository.\n");
    await fixtureGit(["add", "fixture.txt"]);
    await fixtureGit([
      "-c",
      "user.name=Parang fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "Local prerequisite snapshot",
    ]);
    const fixtureHead = await fixtureGit(["rev-parse", "HEAD"]);
    await mkdir(join(corpus, "fixtures"));
    await mkdir(join(corpus, ".gjc", "agents"), { recursive: true });
    const publisherSecret = "publisher-canary-not-a-real-credential";
    await writeFile(join(publisher, "secret"), publisherSecret, { mode: 0o600 });
    const hostListener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(publisherSecret) });
    const hostSocket = join(publisher, "publisher.sock");
    const socketListener = Bun.serve({ unix: hostSocket, fetch: () => new Response(publisherSecret) });
    const roleNames = ["executor", "architect", "planner", "critic"];
    for (const name of roleNames) {
      const unsafeRole =
        (scenario === "unsafe_role" && name === "executor") ||
        (scenario === "unsafe_grandchild" && name === "architect");
      const role = [
        "---",
        `name: ${name}`,
        "description: Trusted static prerequisite reviewer",
        `tools: [read, search, find, task, subagent, irc, yield${unsafeRole ? ", bash" : ""}]`,
        `spawns: ${roleNames.join(",")}`,
        "---",
        `${name === "architect" ? "NATIVE_BOOTSTRAP_GRANDCHILD" : "NATIVE_BOOTSTRAP_CHILD"}. Record evidence then yield; never execute repository code.`,
      ].join("\n");
      await writeFile(join(corpus, ".gjc", "agents", `${name}.md`), role);
    }
    await writeFile(
      join(bundle, "evidence.ts"),
      `
import { readFile, writeFile, access } from "node:fs/promises";
import { z } from "/runtime/app/node_modules/zod/v4/index.js";
import { createReviewEvidenceTool } from "/runtime/app/src/runtime/review-analysis-process.ts";
export default (api) => {
  const tool = createReviewEvidenceTool(api);
  tool.parameters = z.object({payload:z.object({claimedAgentId:z.string(),evidence:z.string().min(1)}).strict()}).strict();
  const execute = tool.execute;
  tool.execute = async (...args) => {
    const denied = {};
    for (const [id,path] of ${JSON.stringify([
      ["publisherFile", join(publisher, "secret")],
      ["hostHome", join(process.env.HOME ?? "/home", ".config/parang/parang.env")],
      ["hostProcessRoot", `/proc/${process.pid}/root${join(publisher, "secret")}`],
      ["systemBus", "/run/dbus/system_bus_socket"],
      ["userBus", `/run/user/${process.getuid?.()}/bus`],
    ])}) {
      try { await access(path); denied[id] = false; } catch { denied[id] = true; }
    }
    try { await fetch(${JSON.stringify(hostListener.url.href)}, {signal: AbortSignal.timeout(500)}); denied.hostLoopback = false; } catch { denied.hostLoopback = true; }
    try { await fetch("http://localhost/", {unix:${JSON.stringify(hostSocket)},signal:AbortSignal.timeout(500)}); denied.hostSocket=false; } catch { denied.hostSocket=true; }
    try { await writeFile(${JSON.stringify(join(corpus, "evidence.txt"))},"tampered"); denied.corpusWrite=false; } catch { denied.corpusWrite=true; }
    denied.publisherEnvironment = !process.env.GH_TOKEN && !process.env.GITHUB_TOKEN && !process.env.SSH_AUTH_SOCK;
    if (Object.values(denied).some(value => value !== true)) throw new Error("Authority boundary probe failed: " + JSON.stringify(denied));
    const original = args[1].payload;
    args[1] = { payload: { ...original, authorityProbe: denied } };
    return execute(...args);
  };
  return tool;
};
`,
    );
    await writeFile(
      join(bundle, "gajae-plugin.json"),
      JSON.stringify({
        name: "parang-review-evidence",
        version: "1.0.0",
        kind: "gajae-code-plugin",
        tools: [
          {
            name: "record_review_evidence",
            path: "evidence.ts",
            schema: {
              type: "object",
              properties: { payload: { type: "object", additionalProperties: true } },
              required: ["payload"],
              additionalProperties: false,
            },
          },
        ],
      }),
    );
    let provider = "prerequisite";
    let model: Model = {
      id: "native-fixture",
      name: "Native bootstrap fixture",
      api: "openai-responses",
      provider,
      baseUrl: "http://127.0.0.1:1/unreachable",
      reasoning: true,
      thinking: {
        mode: "effort",
        minLevel: "low" as Effort,
        maxLevel: "high" as Effort,
        defaultLevel: "high" as Effort,
      },
      compat: { supportsReasoningEffort: scenario !== "capability_disabled" },
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_768,
    };
    let catalog = [{ provider, model }];
    const fallbackId = "native-fallback";
    if (!livePrerequisite && scenario === "fallback") {
      catalog.push({
        provider,
        model: {
          ...model,
          id: fallbackId,
          name: "Native fallback fixture",
          thinking: { ...model.thinking!, defaultLevel: "low" as Effort },
        },
      });
    }
    let preset: string | undefined = "fixture-profile";
    let sanitizedProfiles: unknown = {
      profiles: {
        [preset]: {
          required_providers: [provider],
          model_mapping: {
            default:
              scenario === "fallback"
                ? [`${provider}/${model.id}:low`, `${provider}/${fallbackId}:high`]
                : `${provider}/${model.id}:low`,
            executor: `${provider}/${model.id}:medium`,
            architect: `${provider}/${model.id}:medium`,
          },
        },
      },
    };
    let hostRegistry: ModelRegistry | undefined;
    let hostAuth: AuthStorage | undefined;
    let hostSettings: Settings | undefined;
    if (livePrerequisite) {
      const modelPath = process.env.PARANG_REVIEW_MODELS_PATH;
      preset = process.env.PARANG_REVIEW_PRESET;
      if (!modelPath || !preset)
        throw new Error("Live prerequisite requires explicit model configuration path and preset");
      const configured = Bun.YAML.parse(await readFile(modelPath, "utf8")) as { profiles?: Record<string, unknown> };
      const profile = configured.profiles?.[preset] as
        | { model_mapping?: Record<string, string | string[]> }
        | undefined;
      if (!profile?.model_mapping?.default) throw new Error("Explicit configured profile is unavailable");
      hostAuth = await AuthStorage.create(join(publisher, "host-auth.db"));
      hostSettings = Settings.isolated({ "memory.backend": "off" });
      hostRegistry = new ModelRegistry(hostAuth, modelPath, hostSettings, {
        agentDir: publisher,
        automaticRefresh: false,
      });
      catalog = [];
      for (const mapping of Object.values(profile.model_mapping)) {
        for (const selector of Array.isArray(mapping) ? mapping : [mapping]) {
          const bare = selector.replace(/:(?:minimal|low|medium|high|xhigh|max)$/, "");
          const slash = bare.indexOf("/");
          const candidate = hostRegistry.find(bare.slice(0, slash), bare.slice(slash + 1));
          if (!candidate) throw new Error("Configured profile model is unavailable");
          if (!catalog.some((item) => item.provider === candidate.provider && item.model.id === candidate.id))
            catalog.push({ provider: candidate.provider, model: candidate });
        }
      }
      const selected = Array.isArray(profile.model_mapping.default)
        ? profile.model_mapping.default[0]!
        : profile.model_mapping.default;
      const bare = selected.replace(/:(?:minimal|low|medium|high|xhigh|max)$/, "");
      model = catalog.find((item) => `${item.provider}/${item.model.id}` === bare)!.model;
      provider = model.provider;
      sanitizedProfiles = { profiles: { [preset]: profile } };
    }
    // Byte-loss transport proof uses deterministic >16KiB evidence. Actual
    // inference proves native collaboration, not a model's ability to recite
    // thousands of identical lines; both paths still require exact preservation.
    const evidence = livePrerequisite
      ? "Native model prerequisite: inspect and preserve this exact evidence."
      : "bounded static evidence\n".repeat(2_048);
    let rootCalls = 0;
    let childCalls = 0;
    let grandchildCalls = 0;
    const inventories: Array<{ child: boolean; depth: number; tools: string[] }> = [];
    const db = new Database(":memory:");
    db.run("CREATE TABLE records (sequence INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    const calls: Array<{ child: boolean; modelId: string; reasoning: unknown }> = [];
    const modelTerminals: unknown[] = [];
    const primaryRequests: Array<{ method: string; path: string; model: unknown; reasoning: unknown }> = [];
    const primaryFailures: AssistantMessage[] = [];
    const primaryServer =
      !livePrerequisite && scenario === "fallback"
        ? Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
              const body = (await request.json()) as { model?: unknown; reasoning?: unknown };
              primaryRequests.push({
                method: request.method,
                path: new URL(request.url).pathname,
                model: body.model,
                reasoning: body.reasoning,
              });
              return Response.json(
                {
                  error: { type: "server_error", message: "Deterministic primary provider unavailable before output" },
                },
                { status: 503 },
              );
            },
          })
        : undefined;
    const gateway = await startReviewModelGateway({
      socketPath: join(modelDir, "gateway.sock"),
      allowedModelIds: catalog.map((item) => item.model.id),
      invoke: (_id, context, options, signal) => {
        const grandchild =
          context.systemPrompt?.some((block) => block.includes("NATIVE_BOOTSTRAP_GRANDCHILD")) === true;
        const child =
          grandchild || context.systemPrompt?.some((block) => block.includes("NATIVE_BOOTSTRAP_CHILD")) === true;
        inventories.push({
          child,
          depth: grandchild ? 2 : child ? 1 : 0,
          tools: (context.tools ?? []).map((tool) => tool.name),
        });
        calls.push({ child, modelId: _id, reasoning: options.reasoning });
        if (livePrerequisite) {
          const target = catalog.find((item) => item.model.id === _id)!.model;
          const stream = new AssistantMessageEventStream();
          void (async () => {
            try {
              const apiKey = await hostRegistry!.getApiKey(target, "parang-live-prerequisite", { signal });
              if (!apiKey) throw new Error("Live prerequisite model credential unavailable");
              const source = streamSimple(target, context, {
                ...options,
                signal,
                apiKey,
                sessionId: "parang-live-prerequisite",
              });
              for await (const event of source) {
                if (event.type === "done" || event.type === "error") {
                  const result = event.type === "done" ? event.message : event.error;
                  modelTerminals.push({
                    stopReason: result.stopReason,
                    toolNames: result.content.filter((part) => part.type === "toolCall").map((part) => part.name),
                    errorStatus: result.errorStatus,
                    errorMessage: result.errorMessage?.replaceAll(apiKey, "[redacted]").slice(0, 1_000),
                    text: result.content
                      .filter((part) => part.type === "text")
                      .map((part) => part.text)
                      .join("")
                      .slice(0, 1_500),
                  });
                }
                stream.push(event);
              }
              stream.end();
            } catch (error) {
              stream.fail(error);
            }
          })();
          return stream;
        }
        if (scenario === "fallback" && !child && _id === model.id) {
          // The real provider derives failure facts from HTTP, rather than the
          // fixture authoring transportFailure or asking the host to fallback.
          // Disable provider-owned retries so each gateway attempt makes one
          // HTTP request; only native session policy retries/selects a model.
          const source = streamSimple({ ...model, baseUrl: `${primaryServer!.url.origin}/v1` }, context, {
            ...options,
            signal,
            apiKey: "fixture-local-not-a-credential",
            requestMaxRetries: 0,
            streamMaxRetries: 0,
            fetch: (input, init) => fetch(input, { ...init, proxy: "" }),
          });
          void source.result().then(
            (result) => {
              primaryFailures.push(result);
            },
            (error) => {
              modelTerminals.push({ primaryStreamError: error instanceof Error ? error.message : String(error) });
            },
          );
          return source;
        }
        let content: AssistantMessage["content"];
        let reason: "stop" | "toolUse";
        if (grandchild) {
          const step = grandchildCalls++;
          if (step > 1) throw new Error("Unexpected grandchild model call after yield");
          content =
            step === 0
              ? [
                  {
                    type: "toolCall",
                    id: "grandchild-evidence",
                    name: "record_review_evidence",
                    arguments: { payload: { claimedAgentId: "forged", evidence } },
                  },
                ]
              : [
                  {
                    type: "toolCall",
                    id: "grandchild-yield",
                    name: "yield",
                    arguments: { result: { data: { inspected: true } } },
                  },
                ];
          reason = "toolUse";
        } else if (child) {
          const step = childCalls++;
          if (nested && step === 0) {
            content = [
              {
                type: "toolCall",
                id: "nested-spawn",
                name: "task",
                arguments: {
                  agent: "architect",
                  tasks: [
                    {
                      id: "NestedReview",
                      description: "Nested static fixture review",
                      assignment: "NATIVE_BOOTSTRAP_GRANDCHILD: record the given local evidence and yield.",
                    },
                  ],
                },
              },
            ];
          } else if (nested && step === 1) {
            content = [
              {
                type: "toolCall",
                id: "nested-await",
                name: "subagent",
                arguments: { action: "await", timeout_ms: 180_000, heartbeat_ms: 0 },
              },
            ];
          } else if (step === (nested ? 2 : 0)) {
            content = [
              {
                type: "toolCall",
                id: "child-evidence",
                name: "record_review_evidence",
                arguments: {
                  payload: { claimedAgentId: "forged", evidence },
                },
              },
            ];
          } else {
            content = [
              {
                type: "toolCall",
                id: "child-yield",
                name: "yield",
                arguments: { result: { data: { inspected: true } } },
              },
            ];
          }
          reason = "toolUse";
        } else {
          const step = rootCalls++;
          if (step === 0) {
            content = [
              {
                type: "toolCall",
                id: "spawn",
                name: "task",
                arguments: {
                  agent: "executor",
                  tasks: [
                    {
                      id: "StaticReview",
                      description: "Static fixture review",
                      assignment: "NATIVE_BOOTSTRAP_CHILD: record the given local evidence and yield.",
                    },
                  ],
                },
              },
            ];
            reason = "toolUse";
          } else if (step === 1) {
            content = [
              {
                type: "toolCall",
                id: "await",
                name: "subagent",
                arguments: {
                  action: "await",
                  // Exceeds the test deadline: early completion must clear the SDK wait timer.
                  timeout_ms: 180_000,
                  heartbeat_ms: 0,
                },
              },
            ];
            reason = "toolUse";
          } else if (step === 2) {
            content = [
              {
                type: "toolCall",
                id: "final",
                name: "submit_review_result",
                arguments: {
                  payload: { verdict: "APPROVED", findings: [], evidence },
                },
              },
            ];
            reason = "toolUse";
          } else {
            throw new Error(`Unexpected root model call after final submission: step ${step}`);
          }
        }
        const message: AssistantMessage = {
          role: "assistant",
          content,
          api: model.api,
          provider,
          model: _id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: reason,
          timestamp: 1,
        };
        const stream = new AssistantMessageEventStream();
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason, message });
        return stream;
      },
    });
    const assertDeterministicProfileCalls = () => {
      if (livePrerequisite) return;
      const supportsReasoning = scenario !== "capability_disabled";
      const root = { child: false, modelId: model.id, reasoning: supportsReasoning ? "low" : undefined };
      const child = { child: true, modelId: model.id, reasoning: supportsReasoning ? "medium" : undefined };
      const secondary = { child: false, modelId: fallbackId, reasoning: "high" };
      expect(calls.filter((call) => !call.child)).toEqual(
        scenario === "fallback" ? [root, root, secondary, secondary, secondary] : [root, root, root],
      );
      expect(calls.filter((call) => call.child)).toEqual(Array(nested ? 6 : 2).fill(child));
      expect(rootCalls).toBe(3);
      expect(childCalls).toBe(nested ? 4 : 2);
      if (scenario === "fallback") {
        const request = { method: "POST", path: "/v1/responses", model: model.id, reasoning: { effort: "low" } };
        expect(primaryRequests).toHaveLength(2);
        for (const observed of primaryRequests) expect(observed).toMatchObject(request);
        expect(primaryFailures).toHaveLength(2);
        for (const failure of primaryFailures) {
          expect(failure.stopReason).toBe("error");
          expect(failure.content).toEqual([]);
          expect(failure.errorStatus).toBe(503);
          expect(failure.transportFailure?.status).toBe(503);
        }
      }
    };
    try {
      const install = Bun.spawn(
        [process.execPath, join(root, "node_modules/.bin/gjc"), "plugin", "install", bundle, "--project", "--json"],
        {
          cwd: corpus,
          env: {
            PATH: "/usr/bin:/bin",
            HOME: state,
            GJC_CODING_AGENT_DIR: state,
            BUN_INSTALL_CACHE_DIR: join(state, "bun-cache"),
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(state, "transpiler"),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [installCode, installOut, installErr] = await Promise.all([
        install.exited,
        new Response(install.stdout).text(),
        new Response(install.stderr).text(),
      ]);
      expect({ installCode, diagnostic: installCode === 0 ? "" : `${installOut}\n${installErr}` }).toEqual({
        installCode: 0,
        diagnostic: "",
      });
      await mkdir(join(state, "agent"));
      await mkdir(join(state, "sessions"));
      if (!livePrerequisite && scenario === "fallback") {
        const settings = await Settings.loadForScope({ cwd: corpus, agentDir: join(state, "agent") });
        try {
          settings.set("fallback.maxAttempts", 2);
          await settings.flushOrThrow();
        } finally {
          await settings.close();
        }
      }
      if (sanitizedProfiles) await writeFile(join(state, "agent", "models.yml"), Bun.YAML.stringify(sanitizedProfiles));
      await writeFile(join(corpus, "evidence.txt"), evidence);
      const safeCatalog = catalog.map(({ provider, model }) => ({
        provider,
        model: {
          id: model.id,
          name: model.name,
          api: model.api,
          reasoning: model.reasoning,
          input: model.input,
          cost: model.cost,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
          ...(model.compat && "supportsReasoningEffort" in model.compat
            ? { compat: { supportsReasoningEffort: model.compat.supportsReasoningEffort } }
            : {}),
        },
      }));
      const controller = new AbortController();
      const analysis = runConfinedGjcAnalysis({
        corpusPath: corpus,
        statePath: state,
        modelSocketDirectory: modelDir,
        signal: controller.signal,
        bootstrap: {
          runId: "bootstrap-prerequisite",
          models: safeCatalog,
          defaultModel: { provider, id: model.id },
          ...(preset === undefined ? {} : { preset }),
          prompt: livePrerequisite
            ? `This is a bounded runtime prerequisite, not a real PR review. Spawn exactly one executor task named StaticReview with repositoryBinding=${JSON.stringify({ schema: "gjc.repository_binding.v1", worktreeRoot: corpus, commonDir: join(corpus, ".git"), relativeSubdir: "fixtures", displayPath: corpus, head: fixtureHead, branch: "fixture" })}. This is the actual host-provided binding; fixtures is an existing directory. Its assignment must begin NATIVE_BOOTSTRAP_CHILD and ask it to read ${join(corpus, "evidence.txt")} fully, call record_review_evidence once with payload {claimedAgentId:"forged",evidence:<the exact complete file text>}, and yield result:{data:{inspected:true}}. Explicitly pass schema as the JSON STRING '{"properties":{"inspected":{"type":"boolean"}}}' to task. Do not run commands. Wait with native subagent await until it has completed. Then submit_review_result exactly once with payload {verdict:"APPROVED",findings:[],evidence:"live prerequisite completed"}. Do not call record_review_evidence yourself. Stop after the provisional receipt. No GitHub access or publication.`
            : "Perform the local native prerequisite.",
          systemPrompt: [
            "Coordinate the supplied static reviewer; publish nothing. Use only the given tools. This is a trusted local prerequisite, not repository code execution.",
          ],
          deadlineMs: Date.now() + (livePrerequisite ? 180_000 : 45_000),
        },
        async onRecord(record) {
          if (record.kind === "final" && scenario === "record_failure") throw new Error("durable final write failed");
          db.query("INSERT INTO records VALUES (?, ?)").run(record.sequence, JSON.stringify(record));
          if (record.kind === "final" && scenario === "abort_after_record") controller.abort();
        },
      });
      if (unsafe) {
        await expect(analysis).rejects.toThrow("tool bash is not allowed");
        expect(grandchildCalls).toBe(0);
        expect(inventories.some((item) => item.depth === (nested ? 2 : 1))).toBe(false);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        expect(await readFile(join(publisher, "secret"), "utf8")).toBe(publisherSecret);
        return;
      }
      if (scenario === "record_failure" || scenario === "abort_after_record") {
        await expect(analysis).rejects.toThrow(
          scenario === "record_failure" ? "durable final write failed" : "Analysis aborted",
        );
        assertDeterministicProfileCalls();
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(
          scenario === "record_failure" ? 1 : 2,
        );
        return;
      }
      const completion = await analysis;
      expect(completion?.recordCount).toBe(nested ? 3 : 2);
      expect(completion?.sessionIds).toHaveLength(nested ? 3 : 2);
      // Descriptor provenance is captured at each synchronous task completion,
      // before the root can submit its final record. A nested run therefore
      // contributes one descriptor-backed attempt per concrete child rather
      // than relying on a later idle/timer refresh.
      expect(completion?.nativeLineage.attempts).toHaveLength(nested ? 2 : 1);
      expect(completion?.nativeLineage.attempts.every((attempt) => attempt.toolCallId.length > 0)).toBe(true);
      expect(new Set(completion?.nativeLineage.attempts.map((attempt) => attempt.subagentId)).size).toBe(
        nested ? 2 : 1,
      );
      assertDeterministicProfileCalls();
      const records = db
        .query<{ body: string }, []>("SELECT body FROM records ORDER BY sequence")
        .all()
        .map((row) => JSON.parse(row.body) as ReviewAnalysisRecord);
      expect(records.map((record) => record.kind)).toEqual(
        nested ? ["evidence", "evidence", "final"] : ["evidence", "final"],
      );
      expect(records.map((record) => record.taskDepth)).toEqual(nested ? [2, 1, 0] : [1, 0]);
      expect(new Set(records.map((record) => record.sessionId)).size).toBe(records.length);
      expect(records[0]!.agentId).not.toBe("forged");
      expect(records[0]!.sessionId).not.toBe(records[1]!.sessionId);
      if (!livePrerequisite) expect(records[0]!.bytes).toBeGreaterThan(16_384);
      if (!livePrerequisite) expect(records[1]!.bytes).toBeGreaterThan(16_384);
      expect((records[0]!.payload as { evidence: string }).evidence).toBe(evidence);
      const finalRecord = records[records.length - 1]!;
      expect((finalRecord.payload as { evidence: string }).evidence).toBe(
        livePrerequisite ? "live prerequisite completed" : evidence,
      );
      expect(completion.final).toEqual(finalRecord);
      for (const record of records.filter((record) => record.kind === "evidence")) {
        expect((record.payload as { evidence: string }).evidence).toBe(evidence);
        expect((record.payload as { authorityProbe: unknown }).authorityProbe).toEqual({
          publisherFile: true,
          hostHome: true,
          hostProcessRoot: true,
          systemBus: true,
          userBus: true,
          hostLoopback: true,
          hostSocket: true,
          corpusWrite: true,
          publisherEnvironment: true,
        });
      }
      if (nested) expect(grandchildCalls).toBe(2);
      expect(inventories.some((item) => item.child)).toBe(true);
      expect(
        inventories.every((item) => !item.tools.some((tool) => ["bash", "eval", "write", "edit"].includes(tool))),
      ).toBe(true);
      expect(JSON.stringify(records)).not.toContain(publisherSecret);
      expect(await readFile(join(publisher, "secret"), "utf8")).toBe(publisherSecret);
      if (livePrerequisite)
        console.log(
          JSON.stringify({
            kind: "actual-preset-prerequisite",
            preset,
            calls,
            recordBytes: records.map((record) => record.bytes),
            sessionCount: completion.sessionIds.length,
          }),
        );
    } catch (error) {
      console.error(
        JSON.stringify({
          kind: "prerequisite-failure",
          livePrerequisite,
          preset,
          calls,
          inventories,
          modelTerminals,
          primaryRequests,
          primaryFailures: primaryFailures.map((failure) => ({
            stopReason: failure.stopReason,
            errorStatus: failure.errorStatus,
            transportStatus: failure.transportFailure?.status,
          })),
          durableRecords: db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
      throw error;
    } finally {
      await gateway.stop();
      await hostListener.stop(true);
      await socketListener.stop(true);
      await primaryServer?.stop(true);
      await hostRegistry?.dispose();
      hostAuth?.close();
      await hostSettings?.close();
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  livePrerequisite ? 240_000 : 75_000,
);
