import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReviewExecutionDiagnostics } from "../src/runtime/gjc-review-diagnostics.js";
import type { ReviewCriticRejection, ReviewTaskRefusal } from "../src/runtime/gjc-review-evidence.js";
import { GJC_REVIEW_CRITIC } from "../src/runtime/gjc-review-session.js";
import { startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

// These tests run the production review process on the real SDK, task executor
// included, against a scripted OpenAI-compatible model on localhost.

const AXES = ["A1", "A2", "A3", "A4", "A5"] as const;
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const FINAL = JSON.stringify({
  schemaVersion: 1,
  headSha: HEAD,
  baseSha: BASE,
  verdict: "APPROVED",
  summary: "Scripted review.",
  findings: [],
  verification: [],
  limitations: [],
  axes: Object.fromEntries(AXES.map((axis) => [axis, { verdict: "APPROVED", coverage: "Scripted." }])),
});

type ChatMessage = { role: string; content?: unknown };
type ToolCall = { name: string; arguments: Record<string, unknown> };
type Turn = { text: string } | { tools: ToolCall[] };

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((part) => (typeof part?.text === "string" ? (part.text as string) : "")).join("");
  return "";
}

const SPAWN_PLAN = {
  whyParallel: "Five independent review axes.",
  whyNotLocal: "Critic analysis is required.",
  independence: "No shared conclusions before submission.",
  expectedReceiptShape: "Structured findings.",
  maxInlineTokens: 2000,
};
const tasks = AXES.map((id) => ({ id, description: id, assignment: `Review axis ${id}.`, inheritContext: "none" }));
const initialTask: Turn = { tools: [{ name: "task", arguments: { agent: "critic", tasks, spawnPlan: SPAWN_PLAN } }] };
// Five tasks exceed the SDK spawn threshold; without a spawnPlan the task tool refuses the batch.
const unplannedTask: Turn = { tools: [{ name: "task", arguments: { agent: "critic", tasks } }] };
const awaitCritics: Turn = { tools: [{ name: "subagent", arguments: { action: "await" } }] };
const final: Turn = { text: FINAL };

/**
 * Serves the coordinator's turns in order, one per tool result it has received,
 * and has every critic submit through `yield`. Streams chat-completions chunks.
 */
function startScriptedModel(coordinator: Turn[]) {
  const requests: Array<{ critic: boolean; toolResults: string[] }> = [];
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
      const { messages } = (await request.json()) as { messages: ChatMessage[] };
      const system = messages
        .filter((message) => message.role === "system" || message.role === "developer")
        .map((message) => text(message.content))
        .join("\n");
      const critic = system.includes("You are Critic");
      const toolResults = messages.filter((message) => message.role === "tool").map((message) => text(message.content));
      requests.push({ critic, toolResults });
      const turn = critic
        ? toolResults.length === 0
          ? { tools: [{ name: "yield", arguments: { result: { data: { findings: [], coverage: "Scripted." } } } }] }
          : { text: "Submitted." }
        : (coordinator[toolResults.length] ?? final);
      const delta =
        "text" in turn
          ? { role: "assistant", content: turn.text }
          : {
              role: "assistant",
              tool_calls: turn.tools.map((tool, index) => ({
                index,
                id: `call_${++calls}`,
                type: "function",
                function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
              })),
            };
      const chunk = (choice: Record<string, unknown>, usage?: Record<string, number>) =>
        `data: ${JSON.stringify({ id: "scripted", object: "chat.completion.chunk", created: 0, model: "scripted", choices: [choice], ...(usage && { usage }) })}\n\n`;
      const finish = "text" in turn ? "stop" : "tool_calls";
      return new Response(
        chunk({ index: 0, delta, finish_reason: null }) +
          chunk(
            { index: 0, delta: {}, finish_reason: finish },
            { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          ) +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { server, requests };
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdout: "ignore",
    stderr: "pipe",
  });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
}

async function runRealReview(coordinator: Turn[]) {
  const root = await mkdtemp(join(tmpdir(), "parang-real-sdk-"));
  const { server, requests } = startScriptedModel(coordinator);
  const terminalResults: string[] = [];
  const handoff = await startReviewTerminalHandoff(
    (value) => {
      terminalResults.push(value);
    },
    () => {
      throw new Error("Unexpected invalid terminal handoff");
    },
  );
  try {
    const checkout = join(root, "checkout");
    const agentDir = join(root, "agent");
    await mkdir(join(checkout, ".gjc", "agents"), { recursive: true });
    await mkdir(agentDir);
    await writeFile(join(checkout, "README.md"), "fixture\n");
    await git(checkout, "init", "-q");
    await git(checkout, "add", "README.md");
    await git(checkout, "commit", "-qm", "fixture");
    // Production writes the Parang critic contract into the checkout the same way.
    await writeFile(join(checkout, ".gjc", "agents", "critic.md"), GJC_REVIEW_CRITIC);
    await writeFile(
      join(agentDir, "models.yml"),
      [
        "providers:",
        "  scripted:",
        "    api: openai-completions",
        `    baseUrl: http://127.0.0.1:${server.port}/v1`,
        "    apiKey: scripted-local-key",
        "    models:",
        "      - id: scripted-model",
        "        contextWindow: 200000",
        "        maxTokens: 8192",
        "profiles:",
        "  scripted-review:",
        "    required_providers: [scripted]",
        "    model_mapping:",
        "      default: scripted/scripted-model",
        "",
      ].join("\n"),
    );
    // The host-owned private layout the diagnostic writer accepts.
    const producer = join(root, ".review-diagnostics", `${"0".repeat(64)}.producer`);
    await mkdir(producer, { recursive: true, mode: 0o700 });
    const evidence = join(producer, "execution.json");
    await writeFile(evidence, "", { mode: 0o600 });
    const processModule = fileURLToPath(new URL("../src/runtime/gjc-review-process.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, processModule, "scripted-review", checkout], {
      cwd: checkout,
      env: {
        ...process.env,
        HOME: root,
        GJC_CODING_AGENT_DIR: agentDir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        PARANG_REVIEW_DIAGNOSTIC_PATH: evidence,
        PARANG_REVIEW_TERMINAL_SOCKET: handoff.path,
      },
      stdin: new Blob([`Admitted head: ${HEAD}\nAdmitted base: ${BASE}\nReview this pull request.`]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const snapshot = parseReviewExecutionDiagnostics(JSON.parse(await readFile(evidence, "utf8")));
    return { stdout, stderr, exitCode, snapshot, terminalResults, requests };
  } finally {
    await handoff.close();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

type RealReview = Awaited<ReturnType<typeof runRealReview>>;

function expectAdmitted(
  result: RealReview,
  unscheduledInitialCalls: number,
  lastRefusal: ReviewTaskRefusal | null = null,
): void {
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.requests.filter((request) => request.critic)).toHaveLength(5);
  expect(result.stdout).toBe(FINAL);
  expect(result.terminalResults).toEqual([FINAL]);
  expect(result.snapshot.outcome).toBe("completed");
  expect(result.snapshot.aggregates[1]?.lifecycle.completed).toBe(5);
  expect(result.snapshot.criticEvidence).toEqual({ rejection: null, unscheduledInitialCalls, lastRefusal });
}

function expectRejected(
  result: RealReview,
  rejection: ReviewCriticRejection,
  unscheduledInitialCalls: number,
  lastRefusal: ReviewTaskRefusal | null = null,
): void {
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Review required critic evidence is incomplete or invalid");
  expect(result.stdout).toBe("");
  expect(result.terminalResults).toEqual([]);
  expect(result.snapshot.outcome).toBe("error");
  expect(result.snapshot.criticEvidence).toEqual({ rejection, unscheduledInitialCalls, lastRefusal });
}

// An admitted run takes about 30 s to exit after writing its result, so the runs go side by side.
test.concurrent("a correct five-critic run through the real SDK task executor is admitted", async () => {
  expectAdmitted(await runRealReview([initialTask, awaitCritics, final]), 0);
}, 120_000);

test.concurrent("a task call the SDK refuses without scheduling a critic does not consume the initial cohort", async () => {
  const result = await runRealReview([unplannedTask, initialTask, awaitCritics, final]);
  // The refusal is the SDK's own answer, not a scripted one.
  const coordinator = result.requests.filter((request) => !request.critic);
  expect(coordinator[1]?.toolResults[0]).toContain("Task spawn gate rejected this batch");
  expectAdmitted(result, 1, "spawn_gate");
}, 120_000);

test.concurrent("a second initial cohort after a scheduled one is rejected with its rule", async () => {
  expectRejected(await runRealReview([initialTask, initialTask, awaitCritics, final]), "task_repeat", 0);
}, 120_000);

test.concurrent("a refused call that is never corrected leaves the cohort incomplete", async () => {
  const result = await runRealReview([unplannedTask, final]);
  expect(result.requests.filter((request) => request.critic)).toHaveLength(0);
  expectRejected(result, "incomplete", 1, "spawn_gate");
}, 120_000);
