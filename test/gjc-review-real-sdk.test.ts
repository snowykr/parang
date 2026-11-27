import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReviewExecutionDiagnostics } from "../src/runtime/gjc-review-diagnostics.js";
import {
  REVIEW_CRITIC_FAILURE_CAUSES,
  REVIEW_PROVIDER_FAILURE_CLASSES,
  type ReviewCriticFailureCause,
  type ReviewCriticFailures,
  type ReviewCriticRejection,
  type ReviewTaskRefusal,
} from "../src/runtime/gjc-review-evidence.js";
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

type Axis = (typeof AXES)[number];
/** A critic turn, or a raw provider response for that request. */
type CriticReply = Turn | Response | Promise<Response>;
/** Answers one critic request; `call` counts that critic's requests from 0. */
type Critic = (axis: Axis, toolResults: string[], call: number) => CriticReply;
const submit = (data: unknown): Turn => ({ tools: [{ name: "yield", arguments: { result: { data } } }] });
const submitted: Turn = { text: "Submitted." };
/** Every critic submits through `yield` on its first request. */
const yieldingCritic: Critic = (_axis, toolResults) =>
  toolResults.length === 0 ? submit({ findings: [], coverage: "Scripted." }) : submitted;
/** A1 follows `a1`; the other critics submit normally. */
const a1Critic =
  (a1: (toolResults: string[], call: number) => CriticReply): Critic =>
  (axis, toolResults, call) =>
    axis === "A1" ? a1(toolResults, call) : yieldingCritic(axis, toolResults, call);

/**
 * Serves the coordinator's turns in order, one per tool result it has received,
 * and answers each critic, identified by its axis, through `critic`. Streams
 * chat-completions chunks.
 */
function startScriptedModel(coordinator: Turn[], critic: Critic = yieldingCritic) {
  const requests: Array<{ critic: boolean; axis?: Axis; toolResults: string[] }> = [];
  const criticCalls = new Map<Axis, number>();
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
      const { messages } = (await request.json()) as { messages: ChatMessage[] };
      const system = messages
        .filter((message) => message.role === "system" || message.role === "developer")
        .map((message) => text(message.content))
        .join("\n");
      const isCritic = system.includes("You are Critic");
      const user = messages
        .filter((message) => message.role === "user")
        .map((message) => text(message.content))
        .join("\n");
      const axis = isCritic ? AXES.find((id) => user.includes(`Review axis ${id}.`)) : undefined;
      const toolResults = messages.filter((message) => message.role === "tool").map((message) => text(message.content));
      requests.push({ critic: isCritic, ...(axis && { axis }), toolResults });
      if (isCritic && !axis) throw new Error("Critic request without its axis");
      let turn: CriticReply;
      if (axis) {
        const call = criticCalls.get(axis) ?? 0;
        criticCalls.set(axis, call + 1);
        turn = critic(axis, toolResults, call);
      } else turn = coordinator[toolResults.length] ?? final;
      if (turn instanceof Response || turn instanceof Promise) return turn;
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

async function runRealReview(coordinator: Turn[], critic?: Critic) {
  const root = await mkdtemp(join(tmpdir(), "parang-real-sdk-"));
  const { server, requests } = startScriptedModel(coordinator, critic);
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

/** The fixed failure counters, all zero except the causes given. */
function failures(byCause: Partial<Record<ReviewCriticFailureCause, number>> = {}, replacements = 0) {
  return {
    total: Object.values(byCause).reduce((sum, n) => sum + n, 0),
    replacements,
    byCause: { ...Object.fromEntries(REVIEW_CRITIC_FAILURE_CAUSES.map((cause) => [cause, 0])), ...byCause },
    byFailureClass: Object.fromEntries(REVIEW_PROVIDER_FAILURE_CLASSES.map((name) => [name, 0])),
  } as ReviewCriticFailures;
}

function expectAdmitted(
  result: RealReview,
  unscheduledInitialCalls: number,
  lastRefusal: ReviewTaskRefusal | null = null,
  criticFailures = failures(),
): void {
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.requests.filter((request) => request.critic)).toHaveLength(5 + criticFailures.replacements);
  expect(result.stdout).toBe(FINAL);
  expect(result.terminalResults).toEqual([FINAL]);
  expect(result.snapshot.outcome).toBe("completed");
  expect(result.snapshot.aggregates[1]?.lifecycle.completed).toBe(5);
  expect(result.snapshot.criticEvidence).toEqual({
    rejection: null,
    unscheduledInitialCalls,
    lastRefusal,
    criticFailures,
  });
}

function expectRejected(
  result: RealReview,
  rejection: ReviewCriticRejection,
  unscheduledInitialCalls: number,
  lastRefusal: ReviewTaskRefusal | null = null,
  criticFailures = failures(),
): void {
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Review required critic evidence is incomplete or invalid");
  expect(result.stdout).toBe("");
  expect(result.terminalResults).toEqual([]);
  expect(result.snapshot.outcome).toBe("error");
  expect(result.snapshot.criticEvidence).toEqual({ rejection, unscheduledInitialCalls, lastRefusal, criticFailures });
}

// An admitted run takes about 30 s to exit after writing its result, so the runs go side by side.
test.concurrent("a correct five-critic run through the real SDK task executor is admitted", async () => {
  const result = await runRealReview([initialTask, awaitCritics, final]);
  expectAdmitted(result, 0);
  // yield is not a named diagnostic tool: five yield calls count as five under other.
  expect(result.snapshot.aggregates[1]?.tools.find((tool) => tool.name === "other")).toEqual({
    name: "other",
    started: 5,
    ended: 5,
    errors: 0,
  });
}, 120_000);

test.concurrent("a task call the SDK refuses without scheduling a critic does not consume the initial cohort", async () => {
  const result = await runRealReview([unplannedTask, initialTask, awaitCritics, final]);
  // The refusal is the SDK's own answer, not a scripted one.
  const coordinator = result.requests.filter((request) => !request.critic);
  expect(coordinator[1]?.toolResults[0]).toContain("Task spawn gate rejected this batch");
  expectAdmitted(result, 1, "spawn_gate");
}, 120_000);

test.concurrent("a refused call that is never corrected leaves the cohort incomplete", async () => {
  const result = await runRealReview([unplannedTask, final]);
  expect(result.requests.filter((request) => request.critic)).toHaveLength(0);
  expectRejected(result, "incomplete", 1, "spawn_gate");
}, 120_000);

// How a critic can fail, through the real SDK executor. Only A1 misbehaves, and
// the coordinator finishes without relaunching it, so the review is incomplete.
const cohort = [initialTask, awaitCritics, final];
const criticStats = (result: RealReview) => result.snapshot.aggregates[1]!;
const yieldError: Turn = { tools: [{ name: "yield", arguments: { result: { error: "Cannot review." } } }] };

test.concurrent("a critic that yields an error is counted and, without a relaunch, leaves the review incomplete", async () => {
  const result = await runRealReview(
    cohort,
    a1Critic((toolResults) => (toolResults.length === 0 ? yieldError : submitted)),
  );
  expectRejected(result, "incomplete", 0, null, failures({ yield_aborted: 1 }));
  expect(criticStats(result).lifecycle.aborted).toBe(1);
}, 120_000);

test.concurrent("a yield the SDK placeholder check flags is counted as yield_rejected", async () => {
  // Only the markdown/plan field names and four phrases are checked; "TODO" or "..." are not.
  const result = await runRealReview(
    cohort,
    a1Critic((toolResults) => (toolResults.length === 0 ? submit({ markdown: "See message body." }) : submitted)),
  );
  expectRejected(result, "incomplete", 0, null, failures({ yield_rejected: 1 }));
  expect(criticStats(result).lifecycle.failed).toBe(1);
}, 120_000);

test.concurrent("a null yield is refused by the yield tool, so a critic that then stops with prose has no submission", async () => {
  const result = await runRealReview(
    cohort,
    a1Critic((_results, call) => (call === 0 ? submit(null) : submitted)),
  );
  expectRejected(result, "child_yield", 0);
  expect(criticStats(result).tools.find((tool) => tool.name === "other")?.errors).toBe(1);
}, 180_000);

test.concurrent("a critic that ends with empty text and never yields is counted as no_yield", async () => {
  const result = await runRealReview(
    cohort,
    a1Critic(() => ({ text: "" })),
  );
  expectRejected(result, "incomplete", 0, null, failures({ no_yield: 1 }));
  expect(criticStats(result).assistantStops.stop).toBeGreaterThan(0);
}, 180_000);

test.concurrent("a provider that keeps failing is counted as no_yield with a counted error stop", async () => {
  const result = await runRealReview(
    cohort,
    a1Critic(
      () =>
        new Response(JSON.stringify({ error: { message: "scripted provider failure", type: "server_error" } }), {
          status: 500,
          headers: { "content-type": "application/json", "retry-after-ms": "0" },
        }),
    ),
  );
  expectRejected(result, "incomplete", 0, null, failures({ no_yield: 1 }));
  expect(criticStats(result).assistantStops.error).toBeGreaterThan(0);
}, 300_000);

// Relaunching a failed axis. The SDK requires no spawnPlan for a batch this small.
const relaunch = (...ids: string[]): Turn => ({
  tools: [
    {
      name: "task",
      arguments: {
        agent: "critic",
        tasks: ids.map((id) => ({ id, description: id, assignment: `Review axis ${id}.`, inheritContext: "none" })),
      },
    },
  ],
});

test.concurrent("a failed axis relaunched with a fresh critic completes the review", async () => {
  const result = await runRealReview(
    [initialTask, awaitCritics, relaunch("A1"), awaitCritics, final],
    // The initial A1 critic gives up; its replacement submits.
    a1Critic((toolResults, call) =>
      call === 0 ? yieldError : toolResults.length === 0 ? submit({ findings: [] }) : submitted,
    ),
  );
  expectAdmitted(result, 0, null, failures({ yield_aborted: 1 }, 1));
}, 180_000);

test.concurrent("a relaunch that names an axis whose critic did not fail is rejected", async () => {
  const result = await runRealReview(
    [initialTask, awaitCritics, relaunch("A1", "A2"), awaitCritics, final],
    a1Critic((toolResults) => (toolResults.length === 0 ? yieldError : submitted)),
  );
  expectRejected(result, "replacement_axis", 0, null, failures({ yield_aborted: 1 }));
}, 180_000);

test.concurrent("a third relaunch of the same axis exceeds the bound and is rejected", async () => {
  const result = await runRealReview(
    [initialTask, awaitCritics, relaunch("A1"), awaitCritics, relaunch("A1"), awaitCritics, relaunch("A1"), final],
    a1Critic((toolResults) => (toolResults.length === 0 ? yieldError : submitted)),
  );
  expectRejected(result, "replacement_limit", 0, null, failures({ yield_aborted: 3 }, 2));
}, 240_000);

// Not concurrent: the rejected second cohort is still scheduled, so ten critics
// are torn down at once, and under the load of the concurrent runs above the
// SDK's bounded session disposal deadline can expire before the gate's error is written.
test("a second full cohort after a scheduled one is rejected as a replacement no axis needs", async () => {
  expectRejected(await runRealReview([initialTask, initialTask, awaitCritics, final]), "replacement_axis", 0);
}, 120_000);
