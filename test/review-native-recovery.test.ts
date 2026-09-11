import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Model } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import type { ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import { runConfinedGjcAnalysis } from "../src/runtime/gjc-review-session.js";
import { startReviewModelGateway } from "../src/runtime/review-model-transport.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const schema = '{"properties":{"inspected":{"type":"boolean"}}}';
const assignment = "RECOVERY_REVIEWER: inspect the trusted fixture, record evidence, then yield.";
const failureMarker = "NATIVE_EXPECTED_FAILURE_A";
const model: Model = {
  id: "recovery-fixture",
  name: "Native recovery fixture",
  provider: "recovery",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:1/unreachable",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8_192,
};
const tool = (id: string, name: string, args: unknown): AssistantMessage["content"] => [
  { type: "toolCall", id, name, arguments: args as Record<string, unknown> },
];
const wait = (id: string) => tool(id, "subagent", { action: "await", timeout_ms: 180_000, heartbeat_ms: 0 });
const spawn = (id: string, role = "executor", changed = "", outputSchema = schema) =>
  tool(`spawn-${id}`, "task", {
    agent: role,
    schema: outputSchema,
    context: "Trusted same-bootstrap recovery fixture.",
    tasks: [
      {
        id,
        description: `Fixture ${id}`,
        assignment: role === "architect" ? "RECOVERY_BRIDGE: delegate the supplied inspection." : assignment + changed,
        inheritContext: "none",
        executionMode: "default",
      },
    ],
  });
async function command(args: string[], cwd: string, home: string): Promise<void> {
  const child = Bun.spawn(args, {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      GJC_CODING_AGENT_DIR: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, "transpiler"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`Local recovery fixture command failed (${code}): ${out}\n${err}`);
}

// The provider alone is scripted. Roles, plugin loading, task/yield/await,
// native disposal/ledger and the host's bwrap+IPC launcher are the real runtime.
for (const scenario of [
  "replacement",
  "no_replacement",
  "changed_assignment",
  "changed_schema",
  "wrong_owner",
  "no_evidence",
  "ambiguous",
] as const) {
  test(`confined native recovery ${scenario}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "parang-recovery-"));
    const corpus = join(directory, "corpus"),
      state = join(directory, "state"),
      modelDir = join(directory, "model"),
      bundle = join(directory, "plugin");
    let gateway: Awaited<ReturnType<typeof startReviewModelGateway>> | undefined;
    const records: ReviewAnalysisRecord[] = [];
    let rootCalls = 0,
      reviewerCalls = 0,
      bridgeCalls = 0;
    let observedFailure = false;
    const inventories: string[][] = [];
    try {
      for (const path of [corpus, state, modelDir, bundle]) await mkdir(path, { mode: 0o700 });
      await command(["/usr/bin/git", "init", "--quiet", "--initial-branch=fixture"], corpus, state);
      await writeFile(join(corpus, "fixture.txt"), "Trusted static inspection fixture.\n");
      await command(["/usr/bin/git", "add", "fixture.txt"], corpus, state);
      await command(
        [
          "/usr/bin/git",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--quiet",
          "-m",
          "Fixture",
        ],
        corpus,
        state,
      );
      await mkdir(join(corpus, ".gjc", "agents"), { recursive: true });
      for (const role of ["executor", "architect"])
        await writeFile(
          join(corpus, ".gjc", "agents", `${role}.md`),
          [
            "---",
            `name: ${role}`,
            "description: Trusted static recovery fixture",
            "tools: [read, search, find, task, subagent, irc, yield]",
            "spawns: executor,architect",
            "---",
            role === "architect" ? "RECOVERY_BRIDGE" : "RECOVERY_REVIEWER",
          ].join("\n"),
        );
      await writeFile(
        join(bundle, "evidence.ts"),
        `import {createReviewEvidenceTool} from "/runtime/app/src/runtime/review-analysis-process.ts";\nexport default createReviewEvidenceTool;\n`,
      );
      await writeFile(
        join(bundle, "gajae-plugin.json"),
        JSON.stringify({
          name: "parang-recovery-evidence",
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
      await command(
        [process.execPath, join(root, "node_modules/.bin/gjc"), "plugin", "install", bundle, "--project", "--json"],
        corpus,
        state,
      );
      await mkdir(join(state, "agent"));
      await mkdir(join(state, "sessions"));
      gateway = await startReviewModelGateway({
        socketPath: join(modelDir, "gateway.sock"),
        allowedModelIds: [model.id],
        invoke: (_modelId, context) => {
          inventories.push((context.tools ?? []).map((entry) => entry.name));
          const bridge = context.systemPrompt?.some((block) => block.includes("RECOVERY_BRIDGE"));
          const reviewer = !bridge && context.systemPrompt?.some((block) => block.includes("RECOVERY_REVIEWER"));
          let content: AssistantMessage["content"];
          if (bridge) {
            const step = bridgeCalls++;
            if (step === 0) content = spawn("ReplacementB");
            else if (step === 1) content = wait("bridge-await");
            else if (step === 2) content = tool("bridge-yield", "yield", { result: { data: { inspected: true } } });
            else throw new Error("Unexpected bridge model continuation");
          } else if (reviewer) {
            const step = reviewerCalls++;
            if (step === 0) content = tool("failed-yield", "yield", { result: { error: failureMarker } });
            else {
              const hasEvidence = context.messages.some(
                (message) => message.role === "toolResult" && message.toolName === "record_review_evidence",
              );
              if (scenario !== "no_evidence" && !hasEvidence)
                content = tool("replacement-evidence", "record_review_evidence", {
                  payload: { inspected: "fixture.txt", evidence: "Static fixture inspected." },
                });
              else
                content = tool("replacement-yield", "yield", {
                  result: { data: { inspected: scenario === "changed_schema" ? "yes" : true } },
                });
            }
          } else {
            const step = rootCalls++;
            if (step === 0) content = spawn("FailedA");
            else if (step === 1) content = wait("await-failed");
            else if (step === 2) {
              const delivered = JSON.stringify(
                context.messages.filter((message) => message.role === "toolResult" || message.role === "user"),
              );
              // Native receipts retain the failed identity but summarize the
              // failure body; original diagnostics are asserted in host lineage.
              observedFailure = delivered.includes("0-FailedA") && delivered.includes('"status":"failed"');
              if (!observedFailure)
                throw new Error("Root did not receive the real native failed result before recovery");
              if (scenario === "no_replacement")
                content = tool("final", "submit_review_result", { payload: { verdict: "APPROVED" } });
              else if (scenario === "wrong_owner") content = spawn("OwnerBridge", "architect");
              else
                content = spawn(
                  "ReplacementB",
                  "executor",
                  scenario === "changed_assignment" ? " Different assignment." : "",
                  scenario === "changed_schema" ? '{"properties":{"inspected":{"type":"string"}}}' : schema,
                );
            } else if (step === 3) content = wait("await-replacement");
            else if (step === 4 && scenario === "ambiguous") content = spawn("ReplacementC");
            else if (step === 5 && scenario === "ambiguous") content = wait("await-second-replacement");
            else if (step === (scenario === "ambiguous" ? 6 : 4))
              content = tool("final", "submit_review_result", { payload: { verdict: "APPROVED", inspected: true } });
            else throw new Error(`Unexpected root continuation after final: ${step}`);
          }
          const message: AssistantMessage = {
            role: "assistant",
            content,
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
            stopReason: "toolUse",
            timestamp: 1,
          };
          const stream = new AssistantMessageEventStream();
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: "toolUse", message });
          return stream;
        },
      });
      const analysis = runConfinedGjcAnalysis({
        corpusPath: corpus,
        statePath: state,
        modelSocketDirectory: modelDir,
        bootstrap: {
          runId: `native-recovery-${scenario}`,
          models: [
            {
              provider: model.provider,
              model: {
                id: model.id,
                name: model.name,
                api: model.api,
                reasoning: model.reasoning,
                input: model.input,
                cost: model.cost,
                contextWindow: model.contextWindow,
                maxTokens: model.maxTokens,
              },
            },
          ],
          defaultModel: { provider: model.provider, id: model.id },
          prompt: "Run the trusted local recovery fixture.",
          systemPrompt: ["Coordinate native static review tasks; never publish or execute repository code."],
          deadlineMs: Date.now() + 45_000,
        },
        async onRecord(record) {
          records.push(structuredClone(record));
        },
      });
      if (scenario !== "replacement") {
        await expect(analysis).rejects.toThrow("same-contract replacement");
        expect(records.every((record) => record.kind !== "final")).toBe(true);
      } else {
        const completion = await analysis;
        const lineage = completion.nativeLineage;
        expect(completion.sessionIds).toHaveLength(3);
        expect(lineage.attempts).toHaveLength(2);
        const [failed, replacement] = lineage.attempts;
        expect(failed!.status).toBe("failed");
        expect(failed!.failures).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ source: "yield", code: "error_result", message: failureMarker }),
            expect.objectContaining({ source: "job", code: "failed" }),
          ]),
        );
        expect(replacement!.status).toBe("completed");
        expect(replacement!.failures).toEqual([]);
        expect(failed!.subagentId).not.toBe(replacement!.subagentId);
        expect(failed!.sessionId).not.toBe(replacement!.sessionId);
        expect(failed!.jobId).not.toBe(replacement!.jobId);
        expect(failed!.generation).not.toBe(replacement!.generation);
        expect(failed!.ownerId).toBe(lineage.rootAgentId);
        expect(replacement!.ownerId).toBe(lineage.rootAgentId);
        expect(failed!.ownerSessionId).toBe(lineage.rootSessionId);
        expect(replacement!.ownerSessionId).toBe(lineage.rootSessionId);
        expect(failed!.contractSha256).toBe(replacement!.contractSha256);
        expect(failed!.cleanupOrder).toBeLessThan(replacement!.dispatchOrder);
        expect(lineage.replacements).toEqual([
          { failedSubagentId: failed!.subagentId, replacementSubagentId: replacement!.subagentId },
        ]);
        expect(records.map((record) => record.kind)).toEqual(["evidence", "final"]);
        expect(replacement!.evidenceSequences).toEqual([records[0]!.sequence]);
        expect(records[0]!.sessionId).toBe(replacement!.sessionId);
        expect(completion.final.sessionId).toBe(lineage.rootSessionId);
        for (const attempt of lineage.attempts) {
          expect(attempt).toMatchObject({
            explicitSchema: true,
            jobPromiseResolved: true,
            registryRemoved: true,
            disposeResolved: true,
            settlement: "settled",
          });
          expect(attempt.resourceRunIds.length).toBeGreaterThan(0);
        }
      }
      expect(observedFailure).toBe(true);
      expect(rootCalls).toBe(scenario === "no_replacement" ? 3 : scenario === "ambiguous" ? 7 : 5);
      expect(bridgeCalls).toBe(scenario === "wrong_owner" ? 3 : 0);
      expect(inventories.length).toBeGreaterThan(0);
      expect(
        inventories.every((names) =>
          names.every((name) =>
            [
              "read",
              "search",
              "find",
              "task",
              "subagent",
              "irc",
              "yield",
              "record_review_evidence",
              "submit_review_result",
            ].includes(name),
          ),
        ),
      ).toBe(true);
    } finally {
      await gateway?.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 75_000);
}
