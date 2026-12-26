import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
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
import type { ReviewCriticWatchdogCounts, ReviewCriticWatchdogLimits } from "../src/runtime/gjc-review-watchdog.js";
import { startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

// These tests run the production review process on the real SDK, task executor
// included, against a scripted OpenAI-compatible model on localhost: chat
// completions, or the openai-codex Responses protocol production uses.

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

type Protocol = "completions" | "codex";
type CodexEvent = Record<string, unknown>;

/** A streamed response that sends `head`, then `next()` every `everyMs` until the client goes away. */
function drip(head: string[], next: () => string, everyMs: number): Response {
  let timer: ReturnType<typeof setInterval> | undefined;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of head) controller.enqueue(encoder.encode(chunk));
      timer = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(next()));
        } catch {
          clearInterval(timer);
        }
      }, everyMs);
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
const sse = (event: CodexEvent) => `data: ${JSON.stringify(event)}\n\n`;
function pieces(value: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < value.length; i += size) out.push(value.slice(i, i + size));
  return out;
}

let codexResponses = 0;
/**
 * One codex Responses stream: an optional reasoning item, then the turn's
 * message or function calls, each streamed in deltas of `delta` characters.
 */
function codexEvents(turn: Turn, options: { reasoning?: string; delta?: number } = {}): CodexEvent[] {
  const id = `resp_${++codexResponses}`;
  const events: CodexEvent[] = [{ type: "response.created", response: { id } }];
  let output = 0;
  if (options.reasoning !== undefined) {
    const item = { type: "reasoning", id: `rs_${id}`, summary: [] as unknown[] };
    events.push({ type: "response.output_item.added", output_index: output, item });
    events.push({
      type: "response.reasoning_summary_part.added",
      item_id: item.id,
      output_index: output,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    });
    for (const delta of pieces(options.reasoning, options.delta ?? 64))
      events.push({
        type: "response.reasoning_summary_text.delta",
        item_id: item.id,
        output_index: output,
        summary_index: 0,
        delta,
      });
    events.push({
      type: "response.reasoning_summary_part.done",
      item_id: item.id,
      output_index: output,
      summary_index: 0,
    });
    events.push({
      type: "response.output_item.done",
      output_index: output,
      item: { ...item, summary: [{ type: "summary_text", text: options.reasoning }], encrypted_content: "e" },
    });
    output += 1;
  }
  if ("text" in turn) {
    const item = { type: "message", id: `msg_${id}`, role: "assistant", content: [] as unknown[] };
    events.push({ type: "response.output_item.added", output_index: output, item });
    events.push({
      type: "response.content_part.added",
      item_id: item.id,
      output_index: output,
      content_index: 0,
      part: { type: "output_text", text: "" },
    });
    events.push({
      type: "response.output_text.delta",
      item_id: item.id,
      output_index: output,
      content_index: 0,
      delta: turn.text,
    });
    events.push({
      type: "response.output_item.done",
      output_index: output,
      item: { ...item, content: [{ type: "output_text", text: turn.text }] },
    });
  } else
    for (const tool of turn.tools) {
      const args = JSON.stringify(tool.arguments);
      const item = {
        type: "function_call",
        id: `fc_${id}_${output}`,
        call_id: `call_${id}_${output}`,
        name: tool.name,
        arguments: "",
      };
      events.push({ type: "response.output_item.added", output_index: output, item });
      for (const delta of pieces(args, options.delta ?? (args.length || 1)))
        events.push({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: output, delta });
      events.push({
        type: "response.function_call_arguments.done",
        item_id: item.id,
        output_index: output,
        arguments: args,
      });
      events.push({
        type: "response.output_item.done",
        output_index: output,
        item: { ...item, arguments: args, status: "completed" },
      });
      output += 1;
    }
  events.push({
    type: "response.completed",
    response: {
      id,
      status: "completed",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
    },
  });
  return events;
}
const codexResponse = (events: CodexEvent[]) =>
  new Response(events.map(sse).join(""), { headers: { "content-type": "text/event-stream" } });

/** The parts of a request the script reads, from either protocol's body. */
function scriptedRequest(protocol: Protocol, body: Record<string, unknown>) {
  if (protocol === "codex") {
    const input = (body.input ?? []) as Array<Record<string, unknown>>;
    return {
      system: [
        text(body.instructions),
        ...input
          .filter((item) => item.role === "developer" || item.role === "system")
          .map((item) => text(item.content)),
      ].join("\n"),
      users: input.filter((item) => item.role === "user").map((item) => text(item.content)),
      toolResults: input.filter((item) => item.type === "function_call_output").map((item) => text(item.output)),
    };
  }
  const messages = body.messages as ChatMessage[];
  return {
    system: messages
      .filter((message) => message.role === "system" || message.role === "developer")
      .map((message) => text(message.content))
      .join("\n"),
    users: messages.filter((message) => message.role === "user").map((message) => text(message.content)),
    toolResults: messages.filter((message) => message.role === "tool").map((message) => text(message.content)),
  };
}

/**
 * Serves the coordinator's turns in order, one per tool result it has received,
 * and answers each critic, identified by its axis, through `critic`. Streams
 * chat-completions chunks or codex Responses events.
 */
function startScriptedModel(
  coordinator: Turn[],
  critic: Critic = yieldingCritic,
  commits: { head: string; base: string } = { head: HEAD, base: BASE },
  protocol: Protocol = "completions",
) {
  const requests: Array<{ critic: boolean; axis?: Axis; toolResults: string[]; steering: string[] }> = [];
  const criticCalls = new Map<Axis, number>();
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (!path.endsWith(protocol === "codex" ? "/responses" : "/chat/completions"))
        return new Response("{}", { status: 404 });
      const { system, users, toolResults } = scriptedRequest(
        protocol,
        (await request.json()) as Record<string, unknown>,
      );
      const isCritic = system.includes("You are Critic");
      const user = users.join("\n");
      const axis = isCritic ? AXES.find((id) => user.includes(`Review axis ${id}.`)) : undefined;
      // Follow-up user messages the review process sent this coordinator.
      const steering = isCritic ? [] : users.filter((value) => value.startsWith("[Parang review host]"));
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
      if (protocol === "codex")
        return codexResponse(
          codexEvents(
            "text" in turn ? { text: turn.text.replaceAll(HEAD, commits.head).replaceAll(BASE, commits.base) } : turn,
          ),
        );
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

// Each run starts five real critics. Keep at most two cohorts active so a
// two-core runner does not spend the SDK's bounded disposal/await deadlines
// servicing unrelated fixtures. Each test's timeout covers its wait for a slot.
const RUN_SLOTS = 2;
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

interface RunOptions {
  readonly protocol?: Protocol;
  /** Critic watchdog limits for this run; `Infinity` disables one. Unset: the production entrypoint and limits. */
  readonly watchdog?: Partial<ReviewCriticWatchdogLimits>;
  /** Called once for each newly persisted checkpoint while the review runs. */
  readonly sampleProgress?: (snapshot: ReturnType<typeof parseReviewExecutionDiagnostics>) => void;
}

/** `terminate` sends SIGTERM to the review process once it holds for the requests so far. */
async function runRealReview(
  coordinator: Turn[],
  critic?: Critic,
  terminate?: (requests: ReturnType<typeof startScriptedModel>["requests"]) => boolean,
  preset = "scripted-review",
  options: RunOptions = {},
) {
  const release = await runSlot();
  try {
    return await runRealReviewInSlot(coordinator, critic, terminate, preset, options);
  } finally {
    release();
  }
}

async function runRealReviewInSlot(
  coordinator: Turn[],
  critic?: Critic,
  terminate?: (requests: ReturnType<typeof startScriptedModel>["requests"]) => boolean,
  preset = "scripted-review",
  options: RunOptions = {},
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
  const protocol = options.protocol ?? "completions";
  const { server, requests } = startScriptedModel(coordinator, critic, { head, base }, protocol);
  const terminalResults: string[] = [];
  let handedOffAt: number | undefined;
  const handoff = await startReviewTerminalHandoff(
    (value) => {
      handedOffAt ??= performance.now();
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
        ...(protocol === "codex"
          ? [
              "    api: openai-codex-responses",
              `    baseUrl: http://127.0.0.1:${server.port}`,
              "    apiKey: scripted-local-key",
              "    models:",
              "      - id: scripted-model",
              "        reasoning: true",
              "        contextWindow: 400000",
              "        maxTokens: 64000",
            ]
          : [
              "    api: openai-completions",
              `    baseUrl: http://127.0.0.1:${server.port}/v1`,
              "    apiKey: scripted-local-key",
              "    models:",
              "      - id: scripted-model",
              "        contextWindow: 200000",
              "        maxTokens: 8192",
            ]),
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
    const processModule = fileURLToPath(
      new URL(
        options.watchdog === undefined ? "../src/runtime/gjc-review-process.ts" : "./fixtures/review-process-entry.ts",
        import.meta.url,
      ),
    );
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
        ...(options.watchdog === undefined
          ? {}
          : {
              PARANG_TEST_REVIEW_WATCHDOG: JSON.stringify(options.watchdog, (_key, value: unknown) =>
                value === Number.POSITIVE_INFINITY ? "Infinity" : value,
              ),
            }),
      },
      stdin: new Blob([`Admitted head: ${head}\nAdmitted base: ${base}\nReview this pull request.`]),
      stdout: "pipe",
      stderr: "pipe",
    });
    let sampling = options.sampleProgress !== undefined;
    const sampler = options.sampleProgress
      ? (async () => {
          let last = -1;
          while (sampling) {
            const raw = await readFile(evidence, "utf8").catch(() => "");
            if (raw) {
              try {
                const snapshot = parseReviewExecutionDiagnostics(JSON.parse(raw));
                const seq = snapshot.progress?.producerSeq;
                if (seq !== undefined && seq !== last) {
                  last = seq;
                  options.sampleProgress?.(snapshot);
                }
              } catch {}
            }
            await Bun.sleep(25);
          }
        })()
      : undefined;
    let watching = terminate !== undefined;
    if (terminate)
      void (async () => {
        while (watching && !terminate(requests)) await Bun.sleep(50);
        if (watching) child.kill("SIGTERM");
      })();
    let exitedAt = 0;
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited.then((code) => {
        exitedAt = performance.now();
        return code;
      }),
    ]);
    watching = false;
    sampling = false;
    await sampler;
    const snapshot = parseReviewExecutionDiagnostics(JSON.parse(await readFile(evidence, "utf8")));
    /** Processes still running inside the run's directory after the review process exited. */
    const survivors = await processesUnder(root);
    /** Milliseconds from the host retaining the result to the review process exiting. */
    const exitAfterHandoffMs = handedOffAt === undefined ? undefined : exitedAt - handedOffAt;
    return { stdout, stderr, exitCode, snapshot, terminalResults, requests, resolve, exitAfterHandoffMs, survivors };
  } finally {
    await handoff.close();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

type RealReview = Awaited<ReturnType<typeof runRealReviewInSlot>>;

/** Live process ids whose working directory is inside `root`. */
async function processesUnder(root: string): Promise<number[]> {
  const found: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const cwd = await readlink(join("/proc", entry, "cwd")).catch(() => undefined);
    if (cwd === root || cwd?.startsWith(`${root}/`)) found.push(Number(entry));
  }
  return found;
}

/** The fixed failure counters, all zero except the causes given. */
function failures(byCause: Partial<Record<ReviewCriticFailureCause, number>> = {}, replacements = 0) {
  return {
    total: Object.values(byCause).reduce((sum, n) => sum + n, 0),
    replacements,
    byCause: { ...Object.fromEntries(REVIEW_CRITIC_FAILURE_CAUSES.map((cause) => [cause, 0])), ...byCause },
    byFailureClass: Object.fromEntries(REVIEW_PROVIDER_FAILURE_CLASSES.map((name) => [name, 0])),
  } as ReviewCriticFailures;
}

type ControlAxis = (typeof AXES)[number];
type ControlAttempt = {
  order: number;
  phase: "launch" | "initial_cohort" | "replacement";
  action: "steer" | "resume" | "pause" | "cancel" | "missing_or_unknown";
  proof: "blocked_before_dispatch" | "dispatched" | "unknown";
  missingAxes: ControlAxis[];
  watchdog: "stall" | "runtime" | null;
};
type ControlRecovery = {
  limit: number;
  omittedAttempts: number;
  attempts: ControlAttempt[];
  replacement: { scheduled: number; axes: ControlAxis[] };
  outcome: "none" | "pending" | "recovered" | "rejected";
};
const CONTROL_RECOVERY_LIMIT = 16;
const emptyControlRecovery = (): ControlRecovery => ({
  limit: CONTROL_RECOVERY_LIMIT,
  omittedAttempts: 0,
  attempts: [],
  replacement: { scheduled: 0, axes: [] },
  outcome: "none",
});
const controlRecoveryOf = (result: RealReview): ControlRecovery => {
  const evidence = result.snapshot.criticEvidence;
  if (!evidence) throw new Error("Expected critic evidence");
  return evidence.controlRecovery;
};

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
  /** Exact or lower-bound count when tool calls or session retries add provider requests. */
  expectedCriticRequests = 5 + criticFailures.replacements,
  controlRecovery: ControlRecovery = emptyControlRecovery(),
): void {
  // Report the actual rejected axis/termination counts before the generic process error.
  expect(result.snapshot.criticEvidence).toEqual({
    rejection: null,
    unscheduledInitialCalls,
    lastRefusal,
    criticFailures,
    controlRecovery,
  });
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  const criticRequests = result.requests.filter((request) => request.critic).length;
  if (oneRequestPerCritic) expect(criticRequests).toBe(expectedCriticRequests);
  else expect(criticRequests).toBeGreaterThan(expectedCriticRequests);
  expect(result.stdout).toBe(result.resolve(admitted));
  expect(result.terminalResults).toEqual([result.resolve(admitted)]);
  expect(result.snapshot.outcome).toBe("completed");
  // A critic that completed without a submission still completed; one whose submission stood after it failed did not.
  expect(result.snapshot.aggregates[1]?.lifecycle.completed).toBe(
    5 + criticFailures.byCause.no_submission - criticFailures.byCause.submitted_then_failed,
  );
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
  controlRecovery: ControlRecovery = emptyControlRecovery(),
): void {
  expectFailed(result, "Review required critic evidence is incomplete or invalid", steering);
  expect(result.snapshot.criticEvidence).toEqual({
    rejection,
    unscheduledInitialCalls,
    lastRefusal,
    criticFailures,
    controlRecovery,
  });
}

// The SDK's await races the critics against a `Bun.sleep(timeout_ms)` it never
// cancels; that timer must not keep the review process, and so the worker
// slot, alive after the host retained the result (#147).
test.concurrent(
  "an admitted run exits promptly after handoff even when the coordinator awaited with a long timeout",
  async () => {
    const longAwait: Turn = { tools: [{ name: "subagent", arguments: { action: "await", timeout_ms: 120_000 } }] };
    const result = await runRealReview([initialTask, longAwait, final]);
    expectAdmitted(result, 0);
    expect(result.exitAfterHandoffMs).toBeLessThan(20_000);
    expect(result.survivors).toEqual([]);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "an awaited task batch resumes on SDK delivery without spending host steering turns",
  async () => {
    const launch: Turn = {
      tools: [
        {
          name: "task",
          arguments: { agent: "critic", tasks: tasks.map((task) => ({ ...task, await: true })), spawnPlan: SPAWN_PLAN },
        },
      ],
    };
    const result = await runRealReview([launch, final], async (...args) => {
      await Bun.sleep(400);
      return yieldingCritic(...args);
    });
    expect(steeringSent(result)).toEqual([]);
    expectAdmitted(result, 0);
  },
  RUN_TIMEOUT,
);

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
    controlRecovery: emptyControlRecovery(),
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

// The critic watchdog, with small limits (production: REVIEW_CRITIC_WATCHDOG_LIMITS).
// Short-deadline scenarios below run sequentially: SDK runtime limits include setup
// and apply to every critic. Competing review sessions can otherwise abort healthy
// siblings before the intentionally slow critic is exercised.
const cancelled = (counts: Partial<ReviewCriticWatchdogCounts> = {}): ReviewCriticWatchdogCounts => ({
  stall: 0,
  runtime: 0,
  ...counts,
});
/** A1's initial critic answers `first`; its replacement submits. */
const a1Once = (first: () => CriticReply): Critic =>
  a1Critic((toolResults, call) =>
    call === 0 ? first() : toolResults.length === 0 ? submit({ findings: [] }) : submitted,
  );
/**
 * A codex response that has only begun reasoning and keeps streaming it. The
 * provider holds back every event of a response that is still replayable, so the
 * critic shows no activity at all, as production's long critic responses did.
 */
function heldBackReasoning(): Response {
  const id = `resp_${++codexResponses}`;
  const item = { type: "reasoning", id: `rs_${id}`, summary: [] };
  return drip(
    [
      sse({ type: "response.created", response: { id } }),
      sse({ type: "response.output_item.added", output_index: 0, item }),
      sse({
        type: "response.reasoning_summary_part.added",
        item_id: item.id,
        output_index: 0,
        summary_index: 0,
        part: { type: "summary_text", text: "" },
      }),
    ],
    () =>
      sse({
        type: "response.reasoning_summary_text.delta",
        item_id: item.id,
        output_index: 0,
        summary_index: 0,
        delta: "Still thinking. ",
      }),
    200,
  );
}
/** Chat-completions text that keeps streaming: visible activity that never ends. */
const endlessText = (): Response =>
  drip(
    [],
    () =>
      `data: ${JSON.stringify({ id: "scripted", object: "chat.completion.chunk", created: 0, model: "scripted", choices: [{ index: 0, delta: { role: "assistant", content: "Still reviewing. " }, finish_reason: null }] })}\n\n`,
    100,
  );
const countercheck: Turn = {
  tools: [
    {
      name: "task",
      arguments: {
        agent: "critic",
        tasks: [{ id: "C1", description: "C1", assignment: "Review axis A2. Countercheck.", inheritContext: "none" }],
      },
    },
  ],
};

test(
  "an initial critic whose held-back codex response shows no activity is cancelled for a stall, relaunched after steering and admitted",
  async () => {
    const result = await runRealReview(
      [initialTask, awaitCritics, final, relaunch("A1"), awaitCritics, final],
      a1Once(heldBackReasoning),
      undefined,
      undefined,
      { protocol: "codex", watchdog: { stallMs: 3_000, runtimeMs: 600_000, intervalMs: 250 } },
    );
    // The gate sees an aborted critic without a yield and leaves its axis for #128's relaunch.
    expectAdmitted(result, 0, null, failures({ interrupted: 1 }, 1), steered({ critic_replacement: 1 }));
    expect(steeringSent(result)[0]).toContain("was cancelled by the host for running too long");
    expect(result.snapshot.criticWatchdog).toEqual(cancelled({ stall: 1 }));
    expect(criticStats(result).lifecycle.aborted).toBe(1);
  },
  RUN_TIMEOUT,
);

test(
  "a critic that keeps streaming is not stalled but is cancelled by the timer at its runtime limit",
  async () => {
    const result = await runRealReview(
      [initialTask, awaitCritics, relaunch("A1"), awaitCritics, final],
      a1Once(endlessText),
      undefined,
      undefined,
      { watchdog: { stallMs: 2_000, runtimeMs: 6_000, intervalMs: 250 } },
    );
    expectAdmitted(result, 0, null, failures({ interrupted: 1 }, 1));
    // Its progress kept it from being taken for stalled.
    expect(result.snapshot.criticWatchdog).toEqual(cancelled({ runtime: 1 }));
  },
  RUN_TIMEOUT,
);

test(
  "a large yield delivered in one burst is cancelled from the event listener while no timer can run",
  async () => {
    // A1 answers once the other critics were answered, so the burst blocks no
    // other critic past the runtime limit. Its response streams reasoning and a
    // ~60 KB yield in 4-character deltas; the provider holds all of them back
    // until the tool call completes, then delivers them at once. The watchdog's
    // timer is off, so only the listener check can cancel it. A1's events exist
    // only inside the burst, and a cancel after it would find A1 completed, so
    // `interrupted` shows a cancel during the burst. On the arm64 CI container the
    // uncancelled burst kept A1 running for about 26 s; cancelled, it ended at about 5 s.
    let othersAnswered = 0;
    let releaseA1!: () => void;
    const others = new Promise<void>((resolve) => {
      releaseA1 = resolve;
    });
    const findings = Array.from({ length: 120 }, (_, index) => ({
      severity: "P2",
      title: `Finding ${index}`,
      explanation: "The reviewed change does something that deserves a closer look because ".repeat(5),
      evidence: { path: `src/file${index}.ts`, startLine: index + 1, endLine: index + 4, quote: "const x = y + z;" },
    }));
    const result = await runRealReview(
      [initialTask, awaitCritics, relaunch("A1"), awaitCritics, final],
      (axis, toolResults, call, user) => {
        if (axis !== "A1") {
          if (call === 0 && ++othersAnswered === 4) releaseA1();
          return yieldingCritic(axis, toolResults, call, user);
        }
        if (call > 0) return toolResults.length === 0 ? submit({ findings: [] }) : submitted;
        return others.then(async () => {
          await Bun.sleep(1_000);
          return codexResponse(
            codexEvents(submit({ findings, coverage: "Scripted." }), {
              reasoning: "Thinking about the diff. ".repeat(400),
              delta: 4,
            }),
          );
        });
      },
      undefined,
      undefined,
      {
        protocol: "codex",
        watchdog: {
          stallMs: Number.POSITIVE_INFINITY,
          runtimeMs: 4_000,
          intervalMs: Number.POSITIVE_INFINITY,
        },
      },
    );
    expectAdmitted(result, 0, null, failures({ interrupted: 1 }, 1));
    expect(result.snapshot.criticWatchdog).toEqual(cancelled({ runtime: 1 }));
  },
  RUN_TIMEOUT,
);

test(
  "a countercheck critic that stalls after every axis completed is cancelled; the coordinator's await returns and the run is admitted",
  async () => {
    const result = await runRealReview(
      [initialTask, awaitCritics, countercheck, awaitCritics, final],
      (axis, toolResults, call, user) =>
        user?.includes("Countercheck.")
          ? new Promise<Response>(() => {})
          : yieldingCritic(axis, toolResults, call, user),
      undefined,
      undefined,
      { watchdog: { stallMs: 3_000, runtimeMs: 600_000, intervalMs: 250 } },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(FINAL));
    expect(result.terminalResults).toEqual([result.resolve(FINAL)]);
    expect(result.snapshot.outcome).toBe("completed");
    // A critic after every axis completed is not one the gate counts or relaunches.
    expect(result.snapshot.criticEvidence).toEqual({
      rejection: null,
      unscheduledInitialCalls: 0,
      lastRefusal: null,
      criticFailures: failures(),
      controlRecovery: emptyControlRecovery(),
    });
    expect(result.snapshot.steering).toEqual(steered());
    expect(result.snapshot.criticWatchdog).toEqual(cancelled({ stall: 1 }));
    expect(criticStats(result).lifecycle).toMatchObject({ started: 6, completed: 5, aborted: 1 });
    // The coordinator's pending await returned with the cancelled countercheck,
    // and its next turn was the final message.
    const coordinator = result.requests.filter((request) => !request.critic);
    const awaited = coordinator.at(-1)!.toolResults;
    expect(awaited).toHaveLength(4);
    expect(awaited[3]).toContain("C1");
    expect(awaited[3]).toMatch(/cancel|abort/i);
  },
  RUN_TIMEOUT,
);

test(
  "the SDK's own per-critic runtime limit, set in the review process, aborts a silent critic when the watchdog does not",
  async () => {
    const result = await runRealReview(
      [initialTask, awaitCritics, relaunch("A1"), awaitCritics, final],
      a1Once(() => new Promise<Response>(() => {})),
      undefined,
      undefined,
      {
        watchdog: {
          stallMs: Number.POSITIVE_INFINITY,
          runtimeMs: Number.POSITIVE_INFINITY,
          intervalMs: Number.POSITIVE_INFINITY,
          sdkRuntimeMs: 3_000,
        },
      },
    );
    expectAdmitted(result, 0, null, failures({ interrupted: 1 }, 1));
    expect(result.snapshot.criticWatchdog).toEqual(cancelled());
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

// Rules the gate relaxed: work after every axis completed, and a submission
// that stands although its critic ended failed.
const followup = (inheritContext?: string): Turn => ({
  tools: [
    {
      name: "task",
      arguments: {
        agent: "critic",
        tasks: [
          {
            id: "F1",
            description: "F1",
            assignment: "Review axis A2. Followup.",
            ...(inheritContext && { inheritContext }),
          },
        ],
      },
    },
  ],
});
/** The run is admitted with clean gate evidence; `critics` is the lifecycle count of started and completed critics. */
function expectFollowupAdmitted(result: RealReview, critics: number): void {
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(result.resolve(FINAL));
  expect(result.terminalResults).toEqual([result.resolve(FINAL)]);
  expect(result.snapshot.criticEvidence).toEqual({
    rejection: null,
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures(),
    controlRecovery: emptyControlRecovery(),
  });
  expect(result.snapshot.steering).toEqual(steered());
  expect(criticStats(result).lifecycle).toMatchObject({ started: critics, completed: critics, failed: 0 });
}

test.concurrent(
  "a followup task after every axis completed that omits inheritContext runs and the review is admitted",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, followup(), awaitCritics, final]);
    expectFollowupAdmitted(result, 6);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a followup task after every axis completed that asks to inherit context is left to the SDK and the review is admitted",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, followup("bounded"), awaitCritics, final]);
    // The review session's SDK refuses forked context itself; the coordinator just carries on.
    const coordinator = result.requests.filter((request) => !request.critic);
    expect(coordinator.at(-1)?.toolResults[2]).toContain("Cannot inherit parent context for task(s) F1");
    expectFollowupAdmitted(result, 5);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "an initial task call that asks to inherit context is still rejected",
  async () => {
    const inherited = AXES.map((id) => ({
      id,
      description: id,
      assignment: `Review axis ${id}.`,
      inheritContext: "bounded",
    }));
    const result = await runRealReview([
      { tools: [{ name: "task", arguments: { agent: "critic", tasks: inherited, spawnPlan: SPAWN_PLAN } }] },
      awaitCritics,
      final,
    ]);
    expectRejected(result, "task_context", 0);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(0);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a relaunch that omits inheritContext is still rejected",
  async () => {
    const implicit: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [{ id: "A1", description: "A1", assignment: "Review axis A1. Relaunched." }],
          },
        },
      ],
    };
    const result = await runRealReview([initialTask, awaitCritics, implicit, awaitCritics, final], a1FailsOnce);
    expectRejected(result, "task_context", 0, null, failures({ yield_aborted: 1 }));
  },
  RUN_TIMEOUT,
);

const SUBMISSION_SENTINEL = "Scripted submission that stands.";

test.concurrent(
  "a scripted provider failure after a critic's yield is never requested: the yield ends the critic",
  async () => {
    // In SDK 0.22.2 a successful yield terminates the critic, so the 500 scripted
    // for its next request is never served and the critic completes.
    const result = await runRealReview(
      cohort,
      a1Critic((_toolResults, call) =>
        call === 0
          ? submit({ findings: [], coverage: SUBMISSION_SENTINEL })
          : new Response(JSON.stringify({ error: { message: "scripted provider failure", type: "server_error" } }), {
              status: 500,
              headers: { "content-type": "application/json", "retry-after-ms": "0" },
            }),
      ),
    );
    expectAdmitted(result, 0);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a critic that ends failed after a successful submission completes its axis without a replacement",
  async () => {
    // The coordinator sets a task output schema that A1's data misses. The yield
    // tool refuses the first attempt and accepts the second, overriding the schema;
    // the SDK then ends A1 failed with that successful yield still recorded, the
    // same final state as a terminal failure after the yield. A1's output keeps the
    // submission, and the coordinator reads it.
    const schema = JSON.stringify({ properties: { verdict: { type: "string" } } });
    const result = await runRealReview(
      [
        { tools: [{ name: "task", arguments: { agent: "critic", tasks, spawnPlan: SPAWN_PLAN, schema } }] },
        awaitCritics,
        { tools: [{ name: "read", arguments: { path: "agent://0-A1" } }] },
        final,
      ],
      (axis, toolResults, call) =>
        axis === "A1"
          ? call < 2
            ? submit({ findings: [], coverage: SUBMISSION_SENTINEL })
            : submitted
          : toolResults.length === 0
            ? submit({ verdict: "APPROVED" })
            : submitted,
    );
    expectAdmitted(result, 0, null, failures({ submitted_then_failed: 1 }), steered(), FINAL, false);
    expect(criticStats(result).lifecycle).toMatchObject({ started: 5, completed: 4, failed: 1 });
    // A1 tried to yield twice; no replacement was asked for or launched.
    expect(result.requests.filter((request) => request.axis === "A1")).toHaveLength(2);
    const coordinator = result.requests.filter((request) => !request.critic);
    expect(coordinator.at(-1)?.toolResults[2]).toContain(SUBMISSION_SENTINEL);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a placeholder yield still needs a replacement, and the relaunched critic completes the review",
  async () => {
    const result = await runRealReview(
      [initialTask, awaitCritics, relaunch("A1"), awaitCritics, final],
      a1Once(() => submit({ markdown: "See message body." })),
    );
    expectAdmitted(result, 0, null, failures({ yield_rejected: 1 }, 1));
    expect(criticStats(result).lifecycle).toMatchObject({ started: 6, completed: 5, failed: 1 });
  },
  RUN_TIMEOUT,
);

// #268 first qualification layer: read-only progress diagnostics observed through
// the real SDK callbacks. No test drives progress state directly.
const progressCounts = (result: RealReview) => {
  const progress = result.snapshot.progress!;
  return {
    axes: progress.requiredAxesCompleted,
    milestones: progress.milestoneSeq,
    synthesis: progress.milestoneSeq - progress.requiredAxesCompleted,
  };
};

/**
 * Holds a scripted critic until the observed progress state is reached. The 5 s
 * safety timer starts only on the first wait, so waiting for a run slot and
 * process startup cannot consume it; releasing clears the timer and `finally`
 * always releases.
 */
function safetyHold() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let released = false;
  const releaseHold = () => {
    if (released) return;
    released = true;
    if (timer !== undefined) clearTimeout(timer);
    release();
  };
  return {
    get released() {
      return released;
    },
    release: releaseHold,
    wait(): Promise<void> {
      if (!released && timer === undefined) timer = setTimeout(releaseHold, 5_000);
      return held;
    },
  };
}

const RETRY_PROVIDER_SECRET = "retry-provider-secret-DO-NOT-RETAIN";

test(
  "unchanged await heartbeats stay in awaiting_children and do not advance the progress milestone",
  async () => {
    const heartbeatAwait: Turn = {
      tools: [{ name: "subagent", arguments: { action: "await", timeout_ms: 30_000, heartbeat_ms: 100 } }],
    };
    const hold = safetyHold();
    let awaiting:
      | {
          milestoneSeq: number;
          requiredAxesCompleted: number;
          phase: string;
        }
      | undefined;
    try {
      const result = await runRealReview(
        [initialTask, heartbeatAwait, final],
        async (axis, toolResults, call, user) => {
          await hold.wait();
          return yieldingCritic(axis, toolResults, call, user);
        },
        undefined,
        undefined,
        {
          sampleProgress: (snapshot) => {
            const progress = snapshot.progress;
            if (!progress || hold.released) return;
            const updates = snapshot.aggregates[0]!.events[snapshot.eventNames.indexOf("tool_execution_update")] ?? 0;
            if (progress.phase === "awaiting_children" && updates > 0 && progress.milestoneSeq === 0) {
              awaiting = {
                milestoneSeq: progress.milestoneSeq,
                requiredAxesCompleted: progress.requiredAxesCompleted,
                phase: progress.phase,
              };
              hold.release();
            }
          },
        },
      );
      expect(awaiting).toBeDefined();
      expect(awaiting).toEqual({ milestoneSeq: 0, requiredAxesCompleted: 0, phase: "awaiting_children" });
      expect(
        result.snapshot.aggregates[0]!.events[result.snapshot.eventNames.indexOf("tool_execution_update")],
      ).toBeGreaterThan(0);
      expectAdmitted(result, 0);
      expect(progressCounts(result)).toMatchObject({ axes: 5 });
      expect(result.snapshot.progress!.milestoneSeq).toBeGreaterThanOrEqual(5);
      expect(progressCounts(result).synthesis).toBeLessThanOrEqual(1);
      expect(result.snapshot.progress!.phase).toBe("terminal");
    } finally {
      hold.release();
    }
  },
  RUN_TIMEOUT,
);

const subagentControls = (calls: Array<Record<string, unknown>>): Turn => ({
  tools: calls.map((arguments_) => ({ name: "subagent", arguments: arguments_ })),
});

/** A blocked control action must not enter the subagent tool, which would format a snapshot result. */
function expectBlockedControlResults(toolResults: string[]): void {
  expect(toolResults.length).toBeGreaterThan(0);
  for (const toolResult of toolResults) {
    expect(toolResult).not.toContain("not_found");
    expect(toolResult).not.toMatch(/^## Subagent (?:steer|resume|pause|cancellation) \(/m);
    // Positive veto guidance proves the pre-dispatch coordinator veto answered the call.
    expect(toolResult).toContain("blocked before dispatch until all five initial review axes have completed");
    expect(toolResult).toContain("Use list, inspect or await, or relaunch a failed axis with a fresh critic task.");
  }
}

test.concurrent(
  "forbidden control calls before the initial cohort are blocked before dispatch and leave launch possible",
  async () => {
    const controls = subagentControls([
      { action: "steer", id: "0-A1", message: "Early steer." },
      { action: "resume", id: "0-A1", message: "Early resume." },
      { action: "pause", ids: ["0-A1"] },
      { action: "cancel", ids: ["0-A1"] },
    ]);
    const result = await runRealReview(
      [
        controls,
        // Four blocked control results advance the scripted coordinator by four tool results.
        final,
        final,
        final,
        initialTask,
        awaitCritics,
        final,
      ],
      yieldingCritic,
    );
    const recovery: ControlRecovery = {
      limit: CONTROL_RECOVERY_LIMIT,
      omittedAttempts: 0,
      attempts: [
        {
          order: 1,
          phase: "launch",
          action: "steer",
          proof: "blocked_before_dispatch",
          missingAxes: [...AXES],
          watchdog: null,
        },
        {
          order: 2,
          phase: "launch",
          action: "resume",
          proof: "blocked_before_dispatch",
          missingAxes: [...AXES],
          watchdog: null,
        },
        {
          order: 3,
          phase: "launch",
          action: "pause",
          proof: "blocked_before_dispatch",
          missingAxes: [...AXES],
          watchdog: null,
        },
        {
          order: 4,
          phase: "launch",
          action: "cancel",
          proof: "blocked_before_dispatch",
          missingAxes: [...AXES],
          watchdog: null,
        },
      ],
      replacement: { scheduled: 0, axes: [] },
      outcome: "recovered",
    };
    expect(controlRecoveryOf(result)).toEqual(recovery);
    expect(
      controlRecoveryOf(result).attempts.every((attempt) => attempt.proof === "blocked_before_dispatch"),
    ).toBeTrue();
    expectAdmitted(result, 0, null, failures(), steered(), FINAL, true, undefined, recovery);
    const afterControls = result.requests.filter((request) => !request.critic)[1];
    expect(afterControls?.toolResults).toHaveLength(4);
    expectBlockedControlResults(afterControls?.toolResults ?? []);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(5);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "four completions and one aborted axis survive blocked controls, then only the aborted axis is relaunched",
  async () => {
    const critic: Critic = async (axis, toolResults, call, user) => {
      const replacement = user?.includes("Relaunched.") === true;
      if (axis === "A5" && !replacement) return toolResults.length === 0 ? yieldError : submitted;
      if (!replacement && (axis === "A1" || axis === "A2") && toolResults.length === 0) await Bun.sleep(2_000);
      return yieldingCritic(axis, toolResults, call, user);
    };
    const result = await runRealReview(
      [
        initialTask,
        subagentControls([
          { action: "pause", ids: ["0-A1"] },
          { action: "cancel", ids: ["0-A2"] },
        ]),
        final,
        awaitCritics,
        {
          tools: [
            { name: "subagent", arguments: { action: "resume", id: "0-A5", message: "Resume axis A5." } },
            { name: "subagent", arguments: { action: "steer", id: "0-A5", message: "Steer axis A5." } },
            {
              name: "task",
              arguments: {
                agent: "critic",
                tasks: [
                  {
                    id: "A5",
                    description: "A5",
                    assignment: "Review axis A5. Relaunched.",
                    inheritContext: "none",
                  },
                ],
              },
            },
          ],
        },
        final,
        final,
        awaitCritics,
        final,
      ],
      critic,
    );
    const recovery = controlRecoveryOf(result);
    expect(recovery).toMatchObject({
      limit: CONTROL_RECOVERY_LIMIT,
      omittedAttempts: 0,
      replacement: { scheduled: 1, axes: ["A5"] },
      outcome: "recovered",
    });
    expect(recovery.attempts.map(({ order, action, proof, watchdog }) => ({ order, action, proof, watchdog }))).toEqual(
      [
        { order: 1, action: "pause", proof: "blocked_before_dispatch", watchdog: null },
        { order: 2, action: "cancel", proof: "blocked_before_dispatch", watchdog: null },
        { order: 3, action: "resume", proof: "blocked_before_dispatch", watchdog: null },
        { order: 4, action: "steer", proof: "blocked_before_dispatch", watchdog: null },
      ],
    );
    for (const attempt of recovery.attempts) {
      expect(["launch", "initial_cohort", "replacement"]).toContain(attempt.phase);
      expect(attempt.missingAxes).toEqual([...new Set(attempt.missingAxes)].sort());
      expect(attempt.missingAxes.every((axis) => AXES.includes(axis))).toBeTrue();
    }
    expectAdmitted(result, 0, null, failures({ yield_aborted: 1 }, 1), steered(), FINAL, true, undefined, recovery);
    expect(criticStats(result).lifecycle).toMatchObject({
      started: 6,
      completed: 5,
      aborted: 1,
      failed: 0,
      paused: 0,
    });
    // A resume or steer that had executed on the terminal A5 would request another critic run.
    expect(result.requests.filter((request) => request.critic && request.axis === "A5")).toHaveLength(2);
    const coordinator = result.requests.filter((request) => !request.critic);
    expectBlockedControlResults(coordinator[2]?.toolResults.slice(1, 3) ?? []);
    expectBlockedControlResults(coordinator[4]?.toolResults.slice(4, 6) ?? []);
  },
  RUN_TIMEOUT,
);

test(
  "required-axis completion advances the milestone once while tool work and an unfinished critic do not",
  async () => {
    const hold = safetyHold();
    let atFour:
      | {
          requiredAxesCompleted: number;
          milestoneSeq: number;
          a5Status: string | undefined;
          a5TerminalAtMs: number | null | undefined;
        }
      | undefined;
    const critic: Critic = async (axis, toolResults, call, user) => {
      if (axis === "A5") {
        if (toolResults.length === 0) {
          await hold.wait();
          return submit({ findings: [], coverage: "Scripted." });
        }
        return submitted;
      }
      if (axis === "A1" && toolResults.length === 0) return readContext;
      if (axis === "A1" && toolResults.length === 1) return submit({ findings: [], coverage: "Scripted." });
      return yieldingCritic(axis, toolResults, call, user);
    };
    try {
      const result = await runRealReview([initialTask, awaitCritics, final], critic, undefined, undefined, {
        sampleProgress: (snapshot) => {
          const progress = snapshot.progress;
          if (!progress || hold.released) return;
          if (progress.requiredAxesCompleted === 4) {
            const a5 = progress.children.find((child) => child.axis === "A5");
            atFour = {
              requiredAxesCompleted: progress.requiredAxesCompleted,
              milestoneSeq: progress.milestoneSeq,
              a5Status: a5?.status,
              a5TerminalAtMs: a5?.terminalAtMs,
            };
            hold.release();
          }
        },
      });
      expect(atFour).toBeDefined();
      expect(atFour).toEqual({
        requiredAxesCompleted: 4,
        milestoneSeq: 4,
        a5Status: "running",
        a5TerminalAtMs: null,
      });
      expectAdmitted(result, 0, null, failures(), steered(), FINAL, true, 6);
      expect(result.snapshot.progress!.children).toHaveLength(5);
      expect(result.snapshot.aggregates[1]!.lifecycle.started).toBe(5);
      expect(progressCounts(result)).toMatchObject({ axes: 5 });
      expect(result.snapshot.progress!.milestoneSeq).toBeGreaterThanOrEqual(5);
      expect(progressCounts(result).synthesis).toBeLessThanOrEqual(1);
    } finally {
      hold.release();
    }
  },
  RUN_TIMEOUT,
);

test(
  "a live critic in provider retry backoff is recorded without a qualifying milestone or raw error text",
  async () => {
    const retryCritic: Critic = (axis, toolResults, call, user) => {
      if (axis === "A1" && call === 0)
        return new Response(JSON.stringify({ error: { message: RETRY_PROVIDER_SECRET, type: "rate_limit_error" } }), {
          status: 429,
          // Surface the 429 to the session auto-retry layer instead of the
          // OpenAI SDK's own request retry loop; only the session emits
          // progress.retryState for this pinned SDK.
          headers: {
            "content-type": "application/json",
            "retry-after-ms": "2000",
            "x-should-retry": "false",
          },
        });
      return yieldingCritic(axis, toolResults, call, user);
    };
    let backoff:
      | {
          child: Record<string, unknown> | undefined;
          requiredAxesCompleted: number;
          milestoneSeq: number;
          serialized: string;
        }
      | undefined;
    const result = await runRealReview([initialTask, awaitCritics, final], retryCritic, undefined, undefined, {
      sampleProgress: (snapshot) => {
        const progress = snapshot.progress;
        if (!progress || backoff) return;
        const child = progress.children.find((item) => item.axis === "A1" && item.phase === "retry_backoff");
        if (child)
          backoff = {
            child: child as unknown as Record<string, unknown>,
            requiredAxesCompleted: progress.requiredAxesCompleted,
            milestoneSeq: progress.milestoneSeq,
            serialized: JSON.stringify(progress),
          };
      },
    });
    expect(backoff).toBeDefined();
    expect(backoff!.child).toMatchObject({
      role: "critic",
      axis: "A1",
      generation: null,
      phase: "retry_backoff",
      retryKind: "upstream_error",
      status: "running",
      terminalAtMs: null,
    });
    expect(backoff!.requiredAxesCompleted).toBeLessThan(5);
    expect(backoff!.milestoneSeq - backoff!.requiredAxesCompleted).toBeLessThanOrEqual(1);
    expect(backoff!.serialized).not.toContain(RETRY_PROVIDER_SECRET);
    expectAdmitted(result, 0, null, failures(), steered(), FINAL, true, 6);
    expect(result.snapshot.progress!.children).toHaveLength(5);
    expect(result.snapshot.aggregates[1]!.lifecycle.started).toBe(5);
    expect(progressCounts(result)).toMatchObject({ axes: 5 });
  },
  RUN_TIMEOUT,
);

test(
  "a critic waiting on a slow provider records model_wait_or_stream without a qualifying milestone",
  async () => {
    const hold = safetyHold();
    let slow:
      | {
          phase: string;
          child: Record<string, unknown> | undefined;
          requiredAxesCompleted: number;
          milestoneSeq: number;
        }
      | undefined;
    const critic: Critic = async (axis, toolResults, call, user) => {
      if (axis === "A1" && call === 0) {
        await hold.wait();
        return submit({ findings: [], coverage: "Scripted." });
      }
      return yieldingCritic(axis, toolResults, call, user);
    };
    try {
      const result = await runRealReview([initialTask, awaitCritics, final], critic, undefined, undefined, {
        sampleProgress: (snapshot) => {
          const progress = snapshot.progress;
          if (!progress || slow) return;
          const child = progress.children.find(
            (item) => item.axis === "A1" && item.phase === "model_wait_or_stream" && item.status === "running",
          );
          if (child && progress.phase === "awaiting_children") {
            slow = {
              phase: progress.phase,
              child: child as unknown as Record<string, unknown>,
              requiredAxesCompleted: progress.requiredAxesCompleted,
              milestoneSeq: progress.milestoneSeq,
            };
            hold.release();
          }
        },
      });
      expect(slow).toBeDefined();
      expect(slow!.phase).toBe("awaiting_children");
      expect(slow!.child).toMatchObject({
        axis: "A1",
        generation: null,
        phase: "model_wait_or_stream",
        retryKind: null,
        status: "running",
        terminalAtMs: null,
      });
      expect(slow!.requiredAxesCompleted).toBeLessThan(5);
      expect(slow!.milestoneSeq - slow!.requiredAxesCompleted).toBeLessThanOrEqual(1);
      expectAdmitted(result, 0);
      expect(progressCounts(result)).toMatchObject({ axes: 5 });
    } finally {
      hold.release();
    }
  },
  RUN_TIMEOUT,
);

test(
  "a replacement critic with a reused SDK index remains a distinct child and completes its axis once",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, relaunch("A1"), awaitCritics, final], a1FailsOnce);
    expectAdmitted(result, 0, null, failures({ yield_aborted: 1 }, 1));
    const progress = result.snapshot.progress!;
    const a1 = progress.children.filter((child) => child.axis === "A1");
    expect(a1).toHaveLength(2);
    expect(a1[0]!.idDigest).not.toBe(a1[1]!.idDigest);
    expect(a1[0]).toMatchObject({
      role: "critic",
      axis: "A1",
      generation: null,
      phase: "terminal",
    });
    expect(["failed", "aborted"]).toContain(a1[0]!.status);
    expect(a1[0]!.terminalAtMs).not.toBeNull();
    expect(a1[1]).toMatchObject({
      role: "critic",
      axis: "A1",
      generation: null,
      phase: "terminal",
      status: "completed",
    });
    expect(a1[1]!.terminalAtMs).not.toBeNull();
    expect(a1[1]!.terminalAtMs!).toBeGreaterThanOrEqual(a1[0]!.terminalAtMs!);
    for (const axis of AXES.filter((id) => id !== "A1"))
      expect(progress.children.filter((child) => child.axis === axis)).toHaveLength(1);
    expect(progress.requiredAxesCompleted).toBe(5);
    expect(progress.milestoneSeq).toBeGreaterThanOrEqual(5);
    expect(progress.milestoneSeq - progress.requiredAxesCompleted).toBeLessThanOrEqual(1);
  },
  RUN_TIMEOUT,
);

test(
  "a child observed running during inspection retains its updated terminal observation after await",
  async () => {
    const inspect: Turn = { tools: [{ name: "subagent", arguments: { action: "inspect" } }] };
    const hold = safetyHold();
    let running:
      | {
          idDigest: string;
          status: string;
          terminalAtMs: number | null;
          observedAtMs: number;
        }
      | undefined;
    const critic: Critic = async (axis, toolResults, call, user) => {
      if (axis === "A1" && call === 0) {
        await hold.wait();
        return submit({ findings: [], coverage: "Scripted." });
      }
      return yieldingCritic(axis, toolResults, call, user);
    };
    try {
      const result = await runRealReview([initialTask, inspect, awaitCritics, final], critic, undefined, undefined, {
        sampleProgress: (snapshot) => {
          const progress = snapshot.progress;
          if (!progress || hold.released) return;
          const a1 = progress.children.find((child) => child.axis === "A1");
          if (a1?.status === "running" && a1.terminalAtMs === null) {
            running = {
              idDigest: a1.idDigest,
              status: a1.status,
              terminalAtMs: a1.terminalAtMs,
              observedAtMs: a1.lastObservedAtMs,
            };
            hold.release();
          }
        },
      });
      expect(running).toBeDefined();
      expect(running!.terminalAtMs).toBeNull();
      expectAdmitted(result, 0);
      const progress = result.snapshot.progress!;
      expect(progress.phase).toBe("terminal");
      expect(progress.requiredAxesCompleted).toBe(5);
      expect(progress.children.filter((child) => child.axis !== null)).toHaveLength(5);
      const finalA1 = progress.children.find((child) => child.idDigest === running!.idDigest);
      expect(finalA1).toMatchObject({ role: "critic", axis: "A1", phase: "terminal", status: "completed" });
      expect(finalA1!.terminalAtMs).not.toBeNull();
      expect(finalA1!.terminalAtMs!).toBeLessThanOrEqual(result.snapshot.elapsedMs);
      expect(finalA1!.terminalAtMs!).toBeGreaterThanOrEqual(running!.observedAtMs);
      for (const child of progress.children) {
        expect(["completed", "failed", "aborted", "paused"]).toContain(child.status);
        expect(child.phase).toBe("terminal");
        expect(child.terminalAtMs).not.toBeNull();
      }
    } finally {
      hold.release();
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a malformed pre-cohort control action is accepted by the SDK as an argument error but still rejects terminally",
  async () => {
    const malformed: Turn = { tools: [{ name: "subagent", arguments: { action: "stop", ids: ["0-A1"] } }] };
    const result = await runRealReview([malformed, initialTask, awaitCritics, final]);
    expectRejected(result, "subagent_action", 0, null, failures(), steered(), {
      limit: CONTROL_RECOVERY_LIMIT,
      omittedAttempts: 0,
      attempts: [
        {
          order: 1,
          phase: "launch",
          action: "missing_or_unknown",
          proof: "blocked_before_dispatch",
          missingAxes: [...AXES],
          watchdog: null,
        },
      ],
      replacement: { scheduled: 0, axes: [] },
      outcome: "rejected",
    });
    expect(result.snapshot.criticEvidence?.rejection).toBe("subagent_action");
    expect(controlRecoveryOf(result).outcome).toBe("rejected");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(0);
  },
  RUN_TIMEOUT,
);
