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
import { REVIEW_CONFIG_EXIT_CODE } from "../src/runtime/gjc-review-policy.js";
import { GJC_REVIEW_CRITIC } from "../src/runtime/gjc-review-session.js";
import {
  emptySteeringSummary,
  type ReviewSteeringReason,
  type ReviewSteeringSummary,
} from "../src/runtime/gjc-review-steering.js";
import { startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

// These tests run the production review process on the real SDK, task executor
// included, against a scripted OpenAI-compatible model on localhost.

const AXES = ["A1", "A2", "A3", "A4", "A5"] as const;
// Placeholders the harness replaces with the fixture checkout's real commits,
// in the host prompt and in every scripted coordinator text.
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
type Finding = {
  severity: "P0" | "P1" | "P2" | "P3";
  title: string;
  explanation: string;
  action: string;
  blocking: boolean;
  axes: string[];
  evidence: { revision: "head" | "base"; path: string; startLine: number; endLine: number; quote: string };
};
function analysis(
  findings: Finding[] = [],
  verdict = findings.some((f) => f.blocking) ? "CHANGES_REQUESTED" : "APPROVED",
) {
  return JSON.stringify({
    schemaVersion: 1,
    headSha: HEAD,
    baseSha: BASE,
    verdict,
    summary: "Scripted review.",
    findings,
    verification: [],
    limitations: [],
    axes: Object.fromEntries(
      AXES.map((axis) => [
        axis,
        {
          verdict: findings.some((f) => f.blocking && f.axes.includes(axis)) ? "CHANGES_REQUESTED" : "APPROVED",
          coverage: "Scripted.",
        },
      ]),
    ),
  });
}
const FINAL = analysis();
/** The fixture head adds this file; its second line is what a correct finding quotes. */
const APP = "export function add(a: number, b: number) {\n  return a - b;\n}\n";
const finding = (quote: string, overrides: Partial<Finding> = {}): Finding => ({
  severity: "P1",
  title: "add subtracts",
  explanation: "The function named add returns the difference.",
  action: "Return the sum.",
  blocking: true,
  axes: ["A2"],
  evidence: { revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote },
  ...overrides,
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
type CriticReply = Turn | Response | Promise<Turn | Response>;
/** Answers one critic request; `call` counts that critic's requests from 0. */
type Critic = (axis: Axis, toolResults: string[], call: number, user?: string) => CriticReply;
const submit = (data: unknown): Turn => ({ tools: [{ name: "yield", arguments: { result: { data } } }] });
const submitted: Turn = { text: "Submitted." };
/** Every critic submits through `yield` on its first request. */
const yieldingCritic: Critic = (_axis, toolResults) =>
  toolResults.length === 0 ? submit({ findings: [], coverage: "Scripted." }) : submitted;
const readContext: Turn = { tools: [{ name: "read", arguments: { path: "local://subagents/context.md" } }] };
/** Each critic reads the shared context file the SDK writes on every task call, hands it to `seen`, then submits. */
const readingCritic =
  (seen: (axis: Axis, context: string) => void): Critic =>
  (axis, toolResults) => {
    if (toolResults.length === 0) return readContext;
    if (toolResults.length === 1) {
      seen(axis, toolResults[0]!);
      return submit({ findings: [] });
    }
    return submitted;
  };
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
function startScriptedModel(
  coordinator: Turn[],
  critic: Critic = yieldingCritic,
  commits: { head: string; base: string } = { head: HEAD, base: BASE },
) {
  const requests: Array<{ critic: boolean; axis?: Axis; toolResults: string[]; steering: string[] }> = [];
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
      // Follow-up user messages the review process sent this coordinator.
      const steering = isCritic
        ? []
        : messages
            .filter((message) => message.role === "user")
            .map((message) => text(message.content))
            .filter((value) => value.startsWith("[Parang review host]"));
      requests.push({ critic: isCritic, ...(axis && { axis }), toolResults, steering });
      if (isCritic && !axis) throw new Error("Critic request without its axis");
      let turn: CriticReply;
      if (axis) {
        const call = criticCalls.get(axis) ?? 0;
        criticCalls.set(axis, call + 1);
        turn = critic(axis, toolResults, call, user);
        // A steering message advances the script like a tool result does.
      } else turn = coordinator[toolResults.length + steering.length] ?? final;
      turn = await turn;
      if (turn instanceof Response) return turn;
      const delta =
        "text" in turn
          ? { role: "assistant", content: turn.text.replaceAll(HEAD, commits.head).replaceAll(BASE, commits.base) }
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

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
  return (await new Response(child.stdout).text()).trim();
}

// Runs share the machine: more than a few at once slow the SDK past its own
// bounded deadlines (session disposal, subagent await), which changes what a
// run observes. Each test's timeout covers its wait for a slot.
const RUN_SLOTS = 6;
const RUN_TIMEOUT = 900_000;
let freeSlots = RUN_SLOTS;
const waitingRuns: Array<() => void> = [];
async function runSlot(): Promise<() => void> {
  if (freeSlots > 0) freeSlots -= 1;
  else await new Promise<void>((resolve) => waitingRuns.push(resolve));
  // A released slot passes straight to the next waiting run.
  return () => {
    const next = waitingRuns.shift();
    if (next) next();
    else freeSlots += 1;
  };
}

/** `terminate` sends SIGTERM to the review process once it holds for the requests so far. */
async function runRealReview(
  coordinator: Turn[],
  critic?: Critic,
  terminate?: (requests: ReturnType<typeof startScriptedModel>["requests"]) => boolean,
  preset = "scripted-review",
) {
  const release = await runSlot();
  try {
    return await runRealReviewInSlot(coordinator, critic, terminate, preset);
  } finally {
    release();
  }
}

async function runRealReviewInSlot(
  coordinator: Turn[],
  critic?: Critic,
  terminate?: (requests: ReturnType<typeof startScriptedModel>["requests"]) => boolean,
  preset = "scripted-review",
) {
  const root = await mkdtemp(join(tmpdir(), "parang-real-sdk-"));
  const checkout = join(root, "checkout");
  await mkdir(join(checkout, ".gjc", "agents"), { recursive: true });
  await writeFile(join(checkout, "README.md"), "fixture\n");
  await git(checkout, "init", "-q");
  await git(checkout, "add", "README.md");
  await git(checkout, "commit", "-qm", "base");
  const base = await git(checkout, "rev-parse", "HEAD");
  await mkdir(join(checkout, "src"));
  await writeFile(join(checkout, "src", "app.ts"), APP);
  await git(checkout, "add", "src/app.ts");
  await git(checkout, "commit", "-qm", "head");
  const head = await git(checkout, "rev-parse", "HEAD");
  const resolve = (value: string) => value.replaceAll(HEAD, head).replaceAll(BASE, base);
  const { server, requests } = startScriptedModel(coordinator, critic, { head, base });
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
    const agentDir = join(root, "agent");
    await mkdir(agentDir);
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
    const child = Bun.spawn([process.execPath, processModule, preset, checkout], {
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
      stdin: new Blob([`Admitted head: ${head}\nAdmitted base: ${base}\nReview this pull request.`]),
      stdout: "pipe",
      stderr: "pipe",
    });
    let watching = terminate !== undefined;
    if (terminate)
      void (async () => {
        while (watching && !terminate(requests)) await Bun.sleep(50);
        if (watching) child.kill("SIGTERM");
      })();
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    watching = false;
    const snapshot = parseReviewExecutionDiagnostics(JSON.parse(await readFile(evidence, "utf8")));
    return { stdout, stderr, exitCode, snapshot, terminalResults, requests, resolve };
  } finally {
    await handoff.close();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

type RealReview = Awaited<ReturnType<typeof runRealReviewInSlot>>;

/** The fixed failure counters, all zero except the causes given. */
function failures(byCause: Partial<Record<ReviewCriticFailureCause, number>> = {}, replacements = 0) {
  return {
    total: Object.values(byCause).reduce((sum, n) => sum + n, 0),
    replacements,
    byCause: { ...Object.fromEntries(REVIEW_CRITIC_FAILURE_CAUSES.map((cause) => [cause, 0])), ...byCause },
    byFailureClass: Object.fromEntries(REVIEW_PROVIDER_FAILURE_CLASSES.map((name) => [name, 0])),
  } as ReviewCriticFailures;
}

/** The fixed steering counters, all zero except the reasons given. */
function steered(
  byReason: Partial<Record<ReviewSteeringReason, number>> = {},
  unresolved: ReviewSteeringReason | null = null,
): ReviewSteeringSummary {
  return {
    turns: Object.values(byReason).reduce((sum, n) => sum + n, 0),
    byReason: { ...emptySteeringSummary().byReason, ...byReason },
    unresolved,
  };
}

/** The steering messages the coordinator received, in order. */
const steeringSent = (result: RealReview) =>
  result.requests.filter((request) => !request.critic).at(-1)?.steering ?? [];

function expectAdmitted(
  result: RealReview,
  unscheduledInitialCalls: number,
  lastRefusal: ReviewTaskRefusal | null = null,
  criticFailures = failures(),
  steering = steered(),
  admitted = FINAL,
  /** False when a critic answered prose and the SDK reminded it to yield: those reminders are requests too. */
  oneRequestPerCritic = true,
): void {
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  const criticRequests = result.requests.filter((request) => request.critic).length;
  if (oneRequestPerCritic) expect(criticRequests).toBe(5 + criticFailures.replacements);
  else expect(criticRequests).toBeGreaterThan(5 + criticFailures.replacements);
  expect(result.stdout).toBe(result.resolve(admitted));
  expect(result.terminalResults).toEqual([result.resolve(admitted)]);
  expect(result.snapshot.outcome).toBe("completed");
  // A critic that completed without a submission still completed.
  expect(result.snapshot.aggregates[1]?.lifecycle.completed).toBe(5 + criticFailures.byCause.no_submission);
  expect(result.snapshot.criticEvidence).toEqual({
    rejection: null,
    unscheduledInitialCalls,
    lastRefusal,
    criticFailures,
  });
  expect(result.snapshot.steering).toEqual(steering);
  expect(steeringSent(result)).toHaveLength(steering.turns);
}

function expectFailed(result: RealReview, error: string, steering: ReviewSteeringSummary): void {
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain(error);
  expect(result.stdout).toBe("");
  expect(result.terminalResults).toEqual([]);
  expect(result.snapshot.outcome).toBe("error");
  expect(result.snapshot.steering).toEqual(steering);
}

function expectRejected(
  result: RealReview,
  rejection: ReviewCriticRejection,
  unscheduledInitialCalls: number,
  lastRefusal: ReviewTaskRefusal | null = null,
  criticFailures = failures(),
  steering = steered(),
): void {
  expectFailed(result, "Review required critic evidence is incomplete or invalid", steering);
  expect(result.snapshot.criticEvidence).toEqual({ rejection, unscheduledInitialCalls, lastRefusal, criticFailures });
}

// An admitted run takes about 30 s to exit after writing its result, so the runs go side by side.
test.concurrent(
  "a correct five-critic run through the real SDK task executor is admitted",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, final]);
    expectAdmitted(result, 0);
    // yield is not a named diagnostic tool: five yield calls count as five under other.
    expect(result.snapshot.aggregates[1]?.tools.find((tool) => tool.name === "other")).toEqual({
      name: "other",
      started: 5,
      ended: 5,
      errors: 0,
    });
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a task call the SDK refuses without scheduling a critic does not consume the initial cohort",
  async () => {
    const result = await runRealReview([unplannedTask, initialTask, awaitCritics, final]);
    // The refusal is the SDK's own answer, not a scripted one.
    const coordinator = result.requests.filter((request) => !request.critic);
    expect(coordinator[1]?.toolResults[0]).toContain("Task spawn gate rejected this batch");
    expectAdmitted(result, 1, "spawn_gate");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a coordinator that never schedules critics is steered to launch them, which read only the host's prompt as context",
  async () => {
    // The coordinator returns its own review without any task call; the steered
    // critics each read the shared context file before submitting.
    const contexts = new Map<Axis, string>();
    const result = await runRealReview(
      [final, initialTask, awaitCritics, final],
      readingCritic((axis, context) => contexts.set(axis, context)),
    );
    expectAdmitted(result, 0, null, failures(), steered({ critic_launch: 1 }), FINAL, false);
    expect(steeringSent(result)[0]).toContain("task ids exactly A1, A2, A3, A4 and A5");
    expect([...contexts.keys()].sort()).toEqual([...AXES]);
    for (const context of contexts.values()) {
      expect(context).toContain("Review this pull request.");
      expect(context).not.toContain("Scripted review.");
      expect(context).not.toContain("[Parang review host]");
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a coordinator that keeps ignoring the launch steering fails once the steering budget is spent",
  async () => {
    const result = await runRealReview([unplannedTask, final]);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(0);
    expectRejected(result, "incomplete", 1, "spawn_gate", failures(), steered({ critic_launch: 3 }, "critic_launch"));
  },
  RUN_TIMEOUT,
);

// How a critic can fail, through the real SDK executor. Only A1 misbehaves, and
// the coordinator finishes without relaunching it, so Parang steers it to relaunch
// the axis; it ignores that until the steering budget is spent.
const cohort = [initialTask, awaitCritics, final];
const criticStats = (result: RealReview) => result.snapshot.aggregates[1]!;
const yieldError: Turn = { tools: [{ name: "yield", arguments: { result: { error: "Cannot review." } } }] };
/**
 * The coordinator ignores three steering turns. Each asks for a relaunch, or to
 * await the critic first when it was still finishing as the coordinator ended.
 */
function expectIgnored(result: RealReview, byCause: Partial<Record<ReviewCriticFailureCause, number>>): void {
  expectFailed(result, "Review required critic evidence is incomplete or invalid", result.snapshot.steering!);
  expect(result.snapshot.criticEvidence).toEqual({
    rejection: "incomplete",
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures(byCause),
  });
  const steering = result.snapshot.steering!;
  expect(steering.turns).toBe(3);
  expect(steering.byReason.critic_replacement + steering.byReason.critic_await).toBe(3);
  expect(["critic_replacement", "critic_await"]).toContain(steering.unresolved!);
}

test.concurrent(
  "a critic that yields an error is counted and, never relaunched, leaves the review incomplete",
  async () => {
    const result = await runRealReview(
      cohort,
      a1Critic((toolResults) => (toolResults.length === 0 ? yieldError : submitted)),
    );
    expectIgnored(result, { yield_aborted: 1 });
    expect(criticStats(result).lifecycle.aborted).toBe(1);
    expect(steeringSent(result)[0]).toContain("Axis A1 still needs a completed critic");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a yield the SDK placeholder check flags is counted as yield_rejected",
  async () => {
    // Only the markdown/plan field names and four phrases are checked; "TODO" or "..." are not.
    const result = await runRealReview(
      cohort,
      a1Critic((toolResults) => (toolResults.length === 0 ? submit({ markdown: "See message body." }) : submitted)),
    );
    expectIgnored(result, { yield_rejected: 1 });
    expect(criticStats(result).lifecycle.failed).toBe(1);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a null yield is refused by the yield tool, so a critic that then stops with prose has no submission",
  async () => {
    const result = await runRealReview(
      cohort,
      a1Critic((_results, call) => (call === 0 ? submit(null) : submitted)),
    );
    expectIgnored(result, { no_submission: 1 });
    expect(criticStats(result).tools.find((tool) => tool.name === "other")?.errors).toBe(1);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a critic that ends with empty text and never yields is counted as no_yield",
  async () => {
    const result = await runRealReview(
      cohort,
      a1Critic(() => ({ text: "" })),
    );
    expectIgnored(result, { no_yield: 1 });
    expect(criticStats(result).assistantStops.stop).toBeGreaterThan(0);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a provider that keeps failing is counted as no_yield with a counted error stop",
  async () => {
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
    expectIgnored(result, { no_yield: 1 });
    expect(criticStats(result).assistantStops.error).toBeGreaterThan(0);
  },
  RUN_TIMEOUT,
);

// Relaunching a failed axis. The SDK requires no spawnPlan for a batch this small.
const relaunch = (...ids: string[]): Turn => ({
  tools: [
    {
      name: "task",
      arguments: {
        agent: "critic",
        tasks: ids.map((id) => ({
          id,
          description: id,
          assignment: `Review axis ${id}. Relaunched.`,
          inheritContext: "none",
        })),
      },
    },
  ],
});
/** The initial A1 critic gives up; its replacement submits. */
const a1FailsOnce = a1Critic((toolResults, call) =>
  call === 0 ? yieldError : toolResults.length === 0 ? submit({ findings: [] }) : submitted,
);

test.concurrent(
  "a failed axis relaunched with a fresh critic completes the review",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, relaunch("A1"), awaitCritics, final], a1FailsOnce);
    expectAdmitted(result, 0, null, failures({ yield_aborted: 1 }, 1));
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a failed axis the coordinator does not relaunch is steered to a relaunch and admitted",
  async () => {
    // The coordinator's first final ignores the failed axis; the steering turn relaunches it.
    const result = await runRealReview(
      [initialTask, awaitCritics, final, relaunch("A1"), awaitCritics, final],
      a1FailsOnce,
    );
    expectAdmitted(result, 0, null, failures({ yield_aborted: 1 }, 1), steered({ critic_replacement: 1 }));
    expect(steeringSent(result)[0]).toContain("Axis A1 still needs a completed critic");
    expect(steeringSent(result)[0]).toContain("explicit inheritContext none");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a relaunched critic reads the context the initial critics read, not the coordinator's conclusions or steering",
  async () => {
    // A1 reads the shared context file the SDK writes on every task call, then
    // gives up; its replacement reads it again after the coordinator returned
    // its result text and was steered to relaunch.
    const contexts: { initial?: string; relaunched?: string } = {};
    const result = await runRealReview(
      [initialTask, awaitCritics, final, relaunch("A1"), awaitCritics, final],
      (axis, toolResults, call, user) => {
        if (axis !== "A1") return yieldingCritic(axis, toolResults, call, user);
        const relaunched = user?.includes("Relaunched.") === true;
        if (toolResults.length === 0) return readContext;
        if (toolResults.length === 1) {
          contexts[relaunched ? "relaunched" : "initial"] = toolResults[0]!;
          return relaunched ? submit({ findings: [] }) : yieldError;
        }
        return submitted;
      },
    );
    expectAdmitted(
      result,
      0,
      null,
      failures({ yield_aborted: 1 }, 1),
      steered({ critic_replacement: 1 }),
      FINAL,
      false,
    );
    expect(contexts.initial).toContain("Review this pull request.");
    expect(contexts.relaunched).toBe(contexts.initial!);
    expect(contexts.relaunched).not.toContain("Scripted review.");
    expect(contexts.relaunched).not.toContain("[Parang review host]");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a critic that finishes with prose only is relaunched after steering and admitted",
  async () => {
    // The first A1 critic answers prose only, however often the SDK reminds it to
    // yield; its replacement submits.
    const result = await runRealReview(
      [initialTask, awaitCritics, final, relaunch("A1"), awaitCritics, final],
      (axis, toolResults, call, user) =>
        axis === "A1" && !user?.includes("Relaunched.") ? submitted : yieldingCritic(axis, toolResults, call, user),
    );
    expectAdmitted(
      result,
      0,
      null,
      failures({ no_submission: 1 }, 1),
      steered({ critic_replacement: 1 }),
      FINAL,
      false,
    );
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a relaunch that names an axis whose critic did not fail is rejected",
  async () => {
    const result = await runRealReview(
      [initialTask, awaitCritics, relaunch("A1", "A2"), awaitCritics, final],
      a1Critic((toolResults) => (toolResults.length === 0 ? yieldError : submitted)),
    );
    expectRejected(result, "replacement_axis", 0, null, failures({ yield_aborted: 1 }));
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a third relaunch of the same axis exceeds the bound and is rejected",
  async () => {
    const result = await runRealReview(
      [initialTask, awaitCritics, relaunch("A1"), awaitCritics, relaunch("A1"), awaitCritics, relaunch("A1"), final],
      a1Critic((toolResults) => (toolResults.length === 0 ? yieldError : submitted)),
    );
    expectRejected(result, "replacement_limit", 0, null, failures({ yield_aborted: 3 }, 2));
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "an axis whose relaunch bound is spent is not steered again",
  async () => {
    // Both relaunches fail too; the coordinator then ends without a fourth critic.
    const result = await runRealReview(
      [initialTask, awaitCritics, relaunch("A1"), awaitCritics, relaunch("A1"), awaitCritics, final],
      a1Critic((toolResults) => (toolResults.length === 0 ? yieldError : submitted)),
    );
    expectRejected(result, "incomplete", 0, null, failures({ yield_aborted: 3 }, 2));
  },
  RUN_TIMEOUT,
);

// Not concurrent: the rejected second cohort is still scheduled, so ten critics
// are torn down at once, and under the load of the concurrent runs above the
// SDK's bounded session disposal deadline can expire before the gate's error is written.
test(
  "a second full cohort after a scheduled one is rejected as a replacement no axis needs",
  async () => {
    expectRejected(await runRealReview([initialTask, initialTask, awaitCritics, final]), "replacement_axis", 0);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a final message emitted while critics still run is steered to await them and admitted",
  async () => {
    // Every critic answers after two seconds; the coordinator first ends without awaiting.
    const slow: Critic = async (axis, toolResults, call) => {
      await Bun.sleep(2_000);
      return yieldingCritic(axis, toolResults, call);
    };
    const result = await runRealReview([initialTask, final, awaitCritics, final], slow);
    expectAdmitted(result, 0, null, failures(), steered({ critic_await: 1 }));
    expect(steeringSent(result)[0]).toContain("Critic work is still running");
  },
  RUN_TIMEOUT,
);

// Steering the final message, the result and its evidence.
const prose: Turn = { text: "The review found no defects." };
const quoted = analysis([finding("  return a - b;")]);
const misquoted = analysis([finding("  return a + b;")]);

test.concurrent(
  "a prose final message is steered to the JSON result and admitted",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, prose, final]);
    expectAdmitted(result, 0, null, failures(), steered({ result_check: 1 }));
    expect(steeringSent(result)[0]).toContain("`not_json`");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a blank final message is steered to the JSON result",
  async () => {
    // A whitespace-only assistant text after the critics finished: nothing to hand off.
    const result = await runRealReview([initialTask, awaitCritics, { text: " " }, final]);
    expectAdmitted(result, 0, null, failures(), steered({ final_message: 1 }));
    expect(steeringSent(result)[0]).toContain("Return exactly one JSON object per the schema");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a quote its file does not hold is steered to the exact quote and admitted",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, { text: misquoted }, { text: quoted }]);
    expectAdmitted(result, 0, null, failures(), steered({ evidence: 1 }), quoted);
    expect(steeringSent(result)[0]).toContain("findings[0] quotes text not present in src/app.ts at head");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a quote at a miscounted line is admitted without steering: the host re-anchors it",
  async () => {
    const shifted = analysis([
      finding("  return a - b;", {
        evidence: { revision: "head", path: "src/app.ts", startLine: 1, endLine: 1, quote: "  return a - b;" },
      }),
    ]);
    const result = await runRealReview([initialTask, awaitCritics, { text: shifted }]);
    expectAdmitted(result, 0, null, failures(), steered(), shifted);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "an evidence repair that deletes the finding and approves is not accepted",
  async () => {
    // Told its quote is wrong, the coordinator drops the finding and approves; told
    // to restore it, it does so again.
    const result = await runRealReview([initialTask, awaitCritics, { text: misquoted }, final, final]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict after 2 steering turns",
      steered({ evidence: 1, substance: 1 }, "substance"),
    );
    expect(steeringSent(result)[1]).toContain("Restore every earlier finding");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a result-check repair that turns the blocking finding into an approval is not accepted",
  async () => {
    // The first result fails the schema (an unknown severity), so only its counts are known.
    const unknownSeverity = analysis([finding("  return a - b;", { severity: "P9" as "P0" })]);
    const approval = analysis([finding("  return a - b;", { blocking: false })]);
    const result = await runRealReview([
      initialTask,
      awaitCritics,
      { text: unknownSeverity },
      { text: approval },
      { text: approval },
    ]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict after 2 steering turns",
      steered({ result_check: 1, substance: 1 }, "substance"),
    );
    expect(steeringSent(result)[0]).toContain("`severity` at `findings[0].severity`");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a repair that flips a finding to non-blocking is steered back and then admitted",
  async () => {
    const nonBlocking = analysis([finding("  return a - b;", { blocking: false })]);
    const result = await runRealReview([
      initialTask,
      awaitCritics,
      { text: misquoted },
      { text: nonBlocking },
      { text: quoted },
    ]);
    expectAdmitted(result, 0, null, failures(), steered({ evidence: 1, substance: 1 }), quoted);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a result that stays invalid fails once the steering budget is spent",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, prose, prose, prose, prose]);
    expectFailed(
      result,
      "Review analysis result failed the host result check after 3 steering turns",
      steered({ result_check: 3 }, "result_check"),
    );
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a result bound to other commits is handed to the host unchanged, not steered",
  async () => {
    const other = FINAL.replaceAll(HEAD, "c".repeat(40));
    const result = await runRealReview([initialTask, awaitCritics, { text: other }]);
    // The host's own check rejects it and records the rule.
    expect(result.exitCode).toBe(0);
    expect(result.terminalResults).toEqual([result.resolve(other)]);
    expect(result.snapshot.steering).toEqual(steered());
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "SIGTERM during a steering turn exits 143 without a terminal handoff",
  async () => {
    // The steering turn relaunches A1, whose replacement waits on its provider forever.
    const result = await runRealReview(
      [initialTask, awaitCritics, final, relaunch("A1"), awaitCritics, final],
      a1Critic((toolResults, call) =>
        call === 0 ? yieldError : call === 1 ? new Promise<Response>(() => {}) : submitted,
      ),
      (requests) => requests.filter((request) => request.axis === "A1").length >= 2,
    );
    // The SDK's postmortem handler exits 128 + SIGTERM.
    expect(result.exitCode).toBe(143);
    expect(result.stdout).toBe("");
    expect(result.terminalResults).toEqual([]);
    expect(result.snapshot.outcome).toBe("aborted");
    expect(result.snapshot.abortRequested).toBeTrue();
    expect(result.snapshot.steering).toEqual(steered({ critic_replacement: 1 }));
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "SIGTERM while a critic waits on its provider exits 143",
  async () => {
    const result = await runRealReview(
      cohort,
      a1Critic(() => new Promise<Response>(() => {})),
      (requests) => requests.filter((request) => request.critic).length >= 5,
    );
    expect(result.exitCode).toBe(143);
    expect(result.terminalResults).toEqual([]);
    expect(result.snapshot.outcome).toBe("aborted");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a preset the SDK cannot activate exits with the configuration status, which the worker does not run again",
  async () => {
    const result = await runRealReview([final], undefined, undefined, "missing-preset");
    expect(result.exitCode).toBe(REVIEW_CONFIG_EXIT_CODE);
    expect(result.stderr).toContain("Review model preset was not activated");
    expect(result.requests).toHaveLength(0);
    expect(result.terminalResults).toEqual([]);
    expect(result.snapshot.outcome).toBe("error");
  },
  RUN_TIMEOUT,
);
