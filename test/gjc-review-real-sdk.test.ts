import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { attributionWitnessDigest } from "../src/review/attribution.js";
import { parseReviewExecutionDiagnostics } from "../src/runtime/gjc-review-diagnostics.js";
import {
  buildEquivalenceGroups,
  collectEquivalenceOrigins,
  type EquivalenceAcceptedSubmission,
  type EquivalenceFinding,
  type EquivalenceFreshProof,
  type EquivalenceSnapshot,
  freezeEquivalenceSnapshot,
  matchEquivalenceOrigins,
  selectEquivalencePlan,
} from "../src/runtime/gjc-review-equivalence.js";
import { EQUIVALENCE_CUTOFF_RESERVE_MS } from "../src/runtime/gjc-review-equivalence-finalize.js";
import {
  REVIEW_CRITIC_FAILURE_CAUSES,
  REVIEW_PROVIDER_FAILURE_CLASSES,
  type ReviewCriticFailureCause,
  type ReviewCriticFailures,
  type ReviewCriticRejection,
  type ReviewTaskRefusal,
} from "../src/runtime/gjc-review-evidence.js";
import { type GjcReviewPolicyMode, REVIEW_CONFIG_EXIT_CODE } from "../src/runtime/gjc-review-policy.js";
import { GJC_REVIEW_CRITIC } from "../src/runtime/gjc-review-session.js";
import {
  emptySteeringSummary,
  REVIEW_STEERING_TURN_LIMIT,
  type ReviewSteeringReason,
  type ReviewSteeringSummary,
} from "../src/runtime/gjc-review-steering.js";
import type { ReviewCriticWatchdogCounts, ReviewCriticWatchdogLimits } from "../src/runtime/gjc-review-watchdog.js";
import { startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

// These tests run the production review process on the real SDK, task executor
// included, against a scripted OpenAI-compatible model on localhost: chat
// completions, or the openai-codex Responses protocol production uses.

const AXES = ["A1", "A2", "A3", "A4", "A5", "A6"] as const;
// Placeholders the harness replaces with the fixture checkout's real commits,
// in the host prompt and in every scripted coordinator text.
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REPOSITORY_ID = "R_real_sdk_fixture";
type Finding = {
  severity: "P0" | "P1" | "P2" | "P3";
  title: string;
  explanation: string;
  action: string;
  blocking: boolean;
  axes: string[];
  evidence: { revision: "head" | "base"; path: string; startLine: number; endLine: number; quote: string };
  attribution: {
    trigger: string;
    before: string;
    after: string;
    causalPath: string;
    anchors: Array<{
      revision: "head" | "mergeBase";
      path: string;
      startLine: number;
      endLine: number;
      quote: string;
    }>;
  };
};
function analysis(
  findings: Finding[] = [],
  verdict = findings.some((f) => f.blocking) ? "CHANGES_REQUESTED" : "APPROVED",
) {
  return JSON.stringify({
    schemaVersion: 2,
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
  attribution: {
    trigger: "A caller invokes add expecting both arguments to be combined.",
    before: "The function returned the sum before this change.",
    after: "The function returns a subtraction after this change.",
    causalPath: "The return expression changed from addition to subtraction.",
    anchors: [{ revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote }],
  },
  ...overrides,
});

type ChatMessage = { role: string; content?: unknown };
type ToolCall = { name: string; arguments: Record<string, unknown>; id?: string };
type Turn = { text: string } | { tools: ToolCall[] };

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((part) => (typeof part?.text === "string" ? (part.text as string) : "")).join("");
  return "";
}

const SPAWN_PLAN = {
  whyParallel: "Six independent review axes.",
  whyNotLocal: "Critic analysis is required.",
  independence: "No shared conclusions before submission.",
  expectedReceiptShape: "Structured findings.",
  maxInlineTokens: 2000,
};
const tasks = AXES.map((id) => ({ id, description: id, assignment: `Review axis ${id}.`, inheritContext: "none" }));
const initialTask: Turn = { tools: [{ name: "task", arguments: { agent: "critic", tasks, spawnPlan: SPAWN_PLAN } }] };
// Six tasks exceed the SDK spawn threshold; without a spawnPlan the task tool refuses the batch.
const unplannedTask: Turn = { tools: [{ name: "task", arguments: { agent: "critic", tasks } }] };
const awaitCritics: Turn = { tools: [{ name: "subagent", arguments: { action: "await" } }] };
const final: Turn = { text: FINAL };

type Axis = (typeof AXES)[number];
/** A critic turn, or a raw provider response for that request. */
type CriticReply = Turn | Response | Promise<Turn | Response>;
/** Answers one critic request; `call` counts that critic's requests from 0. */
type Critic = (axis: Axis, toolResults: string[], call: number, user?: string) => CriticReply;
/** Answers a fresh optional equivalence critic identified by its `equivalence-v1` marker. */
type EquivalenceCritic = (toolResults: string[], call: number, user: string) => CriticReply;
type CoordinatorContext = {
  readonly users: readonly string[];
  readonly toolResults: readonly string[];
  readonly steering: readonly string[];
  readonly commits: { readonly head: string; readonly base: string };
};
/** A static coordinator turn, or one derived from the request it answers. */
type CoordinatorTurn = Turn | Response | ((context: CoordinatorContext) => Turn | Response | Promise<Turn | Response>);
const submit = (data: unknown): Turn => ({ tools: [{ name: "yield", arguments: { result: { data } } }] });
const submitted: Turn = { text: "Submitted." };
/** Every critic submits through `yield` on its first request. */
const yieldingCritic: Critic = (axis, toolResults) =>
  toolResults.length === 0 ? submit({ findings: [], coverage: { [axis]: "Scripted." } }) : submitted;
const readContext: Turn = { tools: [{ name: "read", arguments: { path: "local://subagents/context.md" } }] };
/** Each critic reads the shared context file the SDK writes on every task call, hands it to `seen`, then submits. */
const readingCritic =
  (seen: (axis: Axis, context: string) => void): Critic =>
  (axis, toolResults) => {
    if (toolResults.length === 0) return readContext;
    if (toolResults.length === 1) {
      seen(axis, toolResults[0]!);
      return submit({ findings: [], coverage: { [axis]: "Scripted." } });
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

type WireSchema = {
  properties?: Record<string, WireSchema>;
  required?: string[];
  items?: WireSchema;
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: WireSchema[];
};

/** Keep only fixed observations, never the provider's tool definitions. */
function taskWire(tools: unknown) {
  const list = Array.isArray(tools) ? tools : [];
  const matches = list.filter((tool) => tool.type === "function" && tool.name === "task");
  const task = matches.length === 1 ? matches[0] : undefined;
  const root = task?.parameters as WireSchema | undefined;
  const fields = root?.properties;
  const item = fields?.tasks?.items;
  const inherit = item?.properties?.inheritContext;
  const required = item?.required?.includes("inheritContext") ?? false;
  const noneOnly = (schema: WireSchema): boolean => {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.some((type) => type !== undefined && type !== "string")) return false;
    if (schema.anyOf) return schema.anyOf.length > 0 && schema.anyOf.every(noneOnly);
    const choices = schema.enum ?? [schema.const];
    return choices.length > 0 && choices.every((choice) => choice === "none");
  };
  return {
    launch: Boolean(
      fields?.agent && fields.spawnPlan && fields.tasks?.type === "array" && item?.properties?.assignment,
    ),
    context: Object.hasOwn(fields ?? {}, "context"),
    requiresContext: root?.required?.includes("context") ?? false,
    sharedInstructions: /`context`|<context-fmt>/i.test(task?.description ?? ""),
    independent: inherit === undefined ? !required : required && noneOnly(inherit),
  };
}

function wireToolName(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const tool = value as Record<string, unknown>;
  const fn = tool.function;
  if (typeof tool.name === "string") return tool.name;
  if (fn && typeof fn === "object" && typeof (fn as Record<string, unknown>).name === "string")
    return (fn as Record<string, unknown>).name as string;
  return undefined;
}

/** Tool names advertised in either protocol's request body. */
function advertisedTools(tools: unknown): string[] {
  const list = Array.isArray(tools) ? tools : [];
  const names: string[] = [];
  for (const value of list) {
    const name = wireToolName(value);
    if (name !== undefined) names.push(name);
  }
  return names;
}

function acceptsNull(schema: WireSchema | undefined): boolean {
  if (!schema) return false;
  if (schema.type === "null") return true;
  if (Array.isArray(schema.type) && schema.type.includes("null")) return true;
  return (schema.anyOf ?? []).some(acceptsNull);
}

/** Fixed wire observations of the coordinator-only preview tool, never its full definition. */
function previewWire(tools: unknown) {
  const list = Array.isArray(tools) ? tools : [];
  const matches = list.filter((value) => wireToolName(value) === "review_preview");
  if (matches.length === 0) return undefined;
  const matched = matches.length === 1 ? matches[0] : undefined;
  const tool = matched && typeof matched === "object" ? (matched as Record<string, unknown>) : undefined;
  const fn =
    tool?.function && typeof tool.function === "object" ? (tool.function as Record<string, unknown>) : undefined;
  const root = (fn?.parameters ?? tool?.parameters) as WireSchema | undefined;
  const properties = root?.properties ?? {};
  const required = root?.required ?? [];
  return {
    count: matches.length,
    intent: properties._i !== undefined,
    intentNullable: acceptsNull(properties._i),
    intentRequired: required.includes("_i"),
    findingsJson: properties.findingsJson !== undefined,
    findingsJsonRequired: required.includes("findingsJson"),
  };
}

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
  coordinator: CoordinatorTurn[],
  critic: Critic = yieldingCritic,
  commits: { head: string; base: string } = { head: HEAD, base: BASE },
  protocol: Protocol = "completions",
  equivalenceCritic?: EquivalenceCritic,
) {
  const requests: Array<{
    critic: boolean;
    equivalence?: true;
    task?: ReturnType<typeof taskWire>;
    preview?: ReturnType<typeof previewWire>;
    axis?: Axis;
    tools: string[];
    system: string;
    users: string[];
    toolResults: string[];
    steering: string[];
  }> = [];
  const criticCalls = new Map<Axis, number>();
  let equivalenceCalls = 0;
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (!path.endsWith(protocol === "codex" ? "/responses" : "/chat/completions"))
        return new Response("{}", { status: 404 });
      const body = (await request.json()) as Record<string, unknown>;
      const { system, users, toolResults } = scriptedRequest(protocol, body);
      const isCritic = system.includes("You are Critic");
      const user = users.join("\n");
      const equivalence = isCritic && user.includes("equivalence-v1");
      const axis = isCritic && !equivalence ? AXES.find((id) => user.includes(`Review axis ${id}.`)) : undefined;
      // Follow-up user messages the review process sent this coordinator.
      const steering = isCritic ? [] : users.filter((value) => value.startsWith("[Parang review host]"));
      const task = !isCritic && protocol === "codex" ? taskWire(body.tools) : undefined;
      const preview = previewWire(body.tools);
      requests.push({
        critic: isCritic,
        ...(equivalence ? { equivalence: true as const } : {}),
        ...(axis && { axis }),
        ...(task && { task }),
        ...(preview && { preview }),
        tools: advertisedTools(body.tools),
        system,
        users,
        toolResults,
        steering,
      });
      if (isCritic && !axis && !equivalence) throw new Error("Critic request without its axis");
      let turn: CriticReply;
      if (equivalence) {
        if (!equivalenceCritic) throw new Error("Unexpected equivalence critic request");
        turn = equivalenceCritic(toolResults, equivalenceCalls++, user);
      } else if (axis) {
        const call = criticCalls.get(axis) ?? 0;
        criticCalls.set(axis, call + 1);
        turn = critic(axis, toolResults, call, user);
        // A steering message advances the script like a tool result does.
      } else {
        const planned = coordinator[toolResults.length + steering.length] ?? final;
        turn = typeof planned === "function" ? await planned({ users, toolResults, steering, commits }) : planned;
      }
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
                id: tool.id ?? `call_${++calls}`,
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

// Each run starts six real critics. Keep at most two cohorts active so a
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
  /** Advertise OpenAI strict tool schemas on the scripted completions provider. */
  readonly strictToolSchemas?: boolean;
  /** Critic watchdog limits for this run; `Infinity` disables one. Unset: the production entrypoint and limits. */
  readonly watchdog?: Partial<ReviewCriticWatchdogLimits>;
  /** Called once for each newly persisted checkpoint while the review runs. */
  readonly sampleProgress?: (snapshot: ReturnType<typeof parseReviewExecutionDiagnostics>) => void;
  /** Extra source files written before the base commit and before the head commit. */
  readonly fixtureFiles?: {
    readonly base?: Readonly<Record<string, string>>;
    readonly head?: Readonly<Record<string, string>>;
  };
  /** Policy mode delivered to the review process through PARANG_REVIEW_POLICY_MODE. */
  readonly policyMode?: GjcReviewPolicyMode;
  /** Host global deadline epoch ms; omit or pass null to leave PARANG_REVIEW_DEADLINE_AT_MS unset. */
  readonly deadlineAt?: number | null;
  /** Host global deadline measured from process spawn after this run holds a slot; overrides deadlineAt. */
  readonly deadlineInMs?: number;
  /** SIGTERM guard after the host deadline so a failed cutoff cannot hang the test. */
  readonly deadlineGuardMs?: number;
  /** Receives the absolute deadline applied to this run, or null when none was passed. */
  readonly onDeadline?: (deadlineAt: number | null) => void;
  /** Answers fresh post-verification equivalence critics identified by their `equivalence-v1` marker. */
  readonly equivalenceCritic?: EquivalenceCritic;
}

/** `terminate` sends SIGTERM to the review process once it holds for the requests so far. */
async function runRealReview(
  coordinator: CoordinatorTurn[],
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
  coordinator: CoordinatorTurn[],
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
  const baseFiles = options.fixtureFiles?.base ?? {};
  for (const [path, content] of Object.entries(baseFiles)) {
    await mkdir(dirname(join(checkout, path)), { recursive: true });
    await writeFile(join(checkout, path), content);
  }
  await git(checkout, "add", "README.md", ...Object.keys(baseFiles));
  await git(checkout, "commit", "-qm", "base");
  const base = await git(checkout, "rev-parse", "HEAD");
  await mkdir(join(checkout, "src"), { recursive: true });
  await writeFile(join(checkout, "src", "app.ts"), APP);
  const headFiles = options.fixtureFiles?.head ?? {};
  for (const [path, content] of Object.entries(headFiles)) {
    await mkdir(dirname(join(checkout, path)), { recursive: true });
    await writeFile(join(checkout, path), content);
  }
  await git(checkout, "add", "src/app.ts", ...Object.keys(headFiles));
  await git(checkout, "commit", "-qm", "head");
  const head = await git(checkout, "rev-parse", "HEAD");
  const mergeBase = await git(checkout, "merge-base", base, head);
  const attributionMetadata = JSON.stringify({
    repositoryId: REPOSITORY_ID,
    headSha: head,
    baseSha: base,
    mergeBaseSha: mergeBase,
  });
  const resolve = (value: string) => value.replaceAll(HEAD, head).replaceAll(BASE, base);
  const protocol = options.protocol ?? "completions";
  const { server, requests } = startScriptedModel(
    coordinator,
    critic,
    { head, base },
    protocol,
    options.equivalenceCritic,
  );
  const terminalResults: string[] = [];
  let handedOffAt: number | undefined;
  let handedOffAtWall: number | undefined;
  const handoff = await startReviewTerminalHandoff(
    (value) => {
      handedOffAt ??= performance.now();
      handedOffAtWall ??= Date.now();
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
              ...(options.strictToolSchemas ? ["    compat:", "      supportsStrictMode: true"] : []),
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
    const childEnv = { ...process.env };
    delete childEnv.PARANG_REVIEW_DEADLINE_AT_MS;
    if (options.strictToolSchemas) {
      delete childEnv.PI_NO_INTENT;
      delete childEnv.GJC_NO_INTENT;
      delete childEnv.GJC_NO_STRICT;
      delete childEnv.PI_NO_STRICT;
    }
    const deadlineAt =
      options.deadlineInMs !== undefined ? Date.now() + options.deadlineInMs : (options.deadlineAt ?? null);
    options.onDeadline?.(deadlineAt);
    const child = Bun.spawn([process.execPath, processModule, preset, checkout, attributionMetadata], {
      cwd: checkout,
      env: {
        ...childEnv,
        HOME: root,
        GJC_CODING_AGENT_DIR: agentDir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        ...(options.policyMode === undefined ? {} : { PARANG_REVIEW_POLICY_MODE: options.policyMode }),
        ...(deadlineAt === null ? {} : { PARANG_REVIEW_DEADLINE_AT_MS: String(deadlineAt) }),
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
    const deadlineGuardMs = options.deadlineGuardMs;
    let guardTripped = false;
    let watching = terminate !== undefined || deadlineGuardMs !== undefined;
    if (watching)
      void (async () => {
        while (watching) {
          if (terminate?.(requests)) break;
          if (deadlineGuardMs !== undefined && deadlineAt !== null && Date.now() > deadlineAt + deadlineGuardMs) {
            guardTripped = true;
            break;
          }
          await Bun.sleep(50);
        }
        if (watching) child.kill(guardTripped ? "SIGKILL" : "SIGTERM");
      })();
    let exitedAt = 0;
    let exitedAtWall = 0;
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited.then((code) => {
        exitedAt = performance.now();
        exitedAtWall = Date.now();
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
    return {
      stdout,
      stderr,
      exitCode,
      snapshot,
      terminalResults,
      requests,
      resolve,
      exitAfterHandoffMs,
      survivors,
      deadlineAt,
      guardTripped,
      handedOffAtWall,
      exitedAtWall,
    };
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

/** The critic request was assigned without a forked parent conversation or coordinator text. */
function expectNoInheritedContext(request: { readonly system: string; readonly users: readonly string[] }): void {
  expect(request.system).not.toContain("Forked Conversation Snapshot");
  expect(request.system).not.toContain("forked snapshot of the parent conversation");
  expect(request.users.join("\n")).not.toContain("Review this pull request.");
}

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
  expectedCriticRequests = 6 + criticFailures.replacements,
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
    6 + criticFailures.byCause.no_submission - criticFailures.byCause.submitted_then_failed,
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

const UNAPPLIED_RESTORATION_FIXED_LINE = "error: Review analysis repair did not apply the confirmed restoration";

function expectRestorationReceipt(
  result: RealReview,
  restoration: "blocked" | "unapplied" | "check" | "baseline",
): void {
  expect(result.snapshot.adjudication).toEqual({
    overflow: false,
    exact: false,
    logical: false,
    multiKey: false,
    sameTitle: false,
    missing: 0,
    restoration,
  });
  if (restoration !== "unapplied") expect(Object.hasOwn(result.snapshot, "adjudicationDetail")).toBeFalse();
  if (restoration === "unapplied") expect(result.stderr).toContain(UNAPPLIED_RESTORATION_FIXED_LINE);
  else expect(result.stderr).not.toContain(UNAPPLIED_RESTORATION_FIXED_LINE);
}

function expectUnappliedDetail(
  result: RealReview,
  reasons: readonly ("site" | "axes" | "disposition" | "ambiguous" | "unmatched")[],
): void {
  expect(result.snapshot.adjudicationDetail).toStrictEqual({
    site: reasons.includes("site"),
    axes: reasons.includes("axes"),
    disposition: reasons.includes("disposition"),
    blocked: false,
    ambiguous: reasons.includes("ambiguous"),
    unmatched: reasons.includes("unmatched"),
  });
}

function expectNoAdjudicationReceipt(result: RealReview): void {
  expect(Object.hasOwn(result.snapshot, "adjudicationDetail")).toBeFalse();
  expect(Object.hasOwn(result.snapshot, "adjudication")).toBeFalse();
  expect(result.snapshot.adjudication).toBeUndefined();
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
  "#453 wire: coordinator task advertises independent launches until the initial cohort completes",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, final], yieldingCritic, undefined, undefined, {
      protocol: "codex",
    });
    expectAdmitted(result, 0);
    const coordinator = result.requests.filter((request) => !request.critic);
    expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2]);
    expect(coordinator[2]?.task?.context).toBe(true);
    // Before the last critic even requests its turn, qualification is impossible.
    const lastCritic = result.requests.map((request) => request.critic).lastIndexOf(true);
    const pending = result.requests.slice(0, lastCritic);
    expect(pending.includes(coordinator[0]!)).toBe(true);
    for (const request of pending) {
      if (request.critic) continue;
      expect(request.task).toEqual({
        launch: true,
        context: false,
        requiresContext: false,
        sharedInstructions: false,
        independent: true,
      });
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#453 wire: shared context in an otherwise valid initial Codex batch is rejected before any critic runs",
  async () => {
    const args = { agent: "critic", tasks, spawnPlan: SPAWN_PLAN, context: "Shared background." };
    const launch: Turn = { tools: [{ name: "task", arguments: args }] };
    const result = await runRealReview([launch, awaitCritics, final], yieldingCritic, undefined, undefined, {
      protocol: "codex",
    });
    expectRejected(result, "task_context", 0);
    expect(result.requests.filter((request) => request.critic).length).toBe(0);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a correct six-critic run through the real SDK task executor is admitted",
  async () => {
    const result = await runRealReview([initialTask, awaitCritics, final]);
    expectAdmitted(result, 0);
    // yield is not a named diagnostic tool: six yield calls count as six under other.
    expect(result.snapshot.aggregates[1]?.tools.find((tool) => tool.name === "other")).toEqual({
      name: "other",
      started: 6,
      ended: 6,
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
    expect(steeringSent(result)[0]).toContain("task ids exactly A1, A2, A3, A4, A5 and A6");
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
  call === 0
    ? yieldError
    : toolResults.length === 0
      ? submit({ findings: [], coverage: { A1: "Scripted." } })
      : submitted,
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
          return relaunched ? submit({ findings: [], coverage: { A1: "Scripted." } }) : yieldError;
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

// Not concurrent: the rejected second cohort is still scheduled, so twelve critics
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
  "a quote at a miscounted line is steered through attribution verification and corrected",
  async () => {
    const shifted = analysis([
      finding("  return a - b;", {
        evidence: { revision: "head", path: "src/app.ts", startLine: 1, endLine: 1, quote: "  return a - b;" },
      }),
    ]);
    const result = await runRealReview([initialTask, awaitCritics, { text: shifted }, { text: quoted }]);
    expectAdmitted(result, 0, null, failures(), steered({ attribution: 1 }), quoted);
    expect(steeringSent(result)[0]).toContain("findings[0] as attribution_unproven (evidence_quote_mismatch)");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "a finding attributed outside the admitted change is steered by the real attribution gate and corrected",
  async () => {
    const outside = analysis([
      finding("fixture", {
        evidence: { revision: "head", path: "README.md", startLine: 1, endLine: 1, quote: "fixture" },
        attribution: {
          ...finding("fixture").attribution,
          anchors: [{ revision: "head", path: "README.md", startLine: 1, endLine: 1, quote: "fixture" }],
        },
      }),
    ]);
    const result = await runRealReview([initialTask, awaitCritics, { text: outside }, { text: quoted }]);
    expectAdmitted(result, 0, null, failures(), steered({ attribution: 1 }), quoted);
    expect(steeringSent(result)[0]).toContain("findings[0] as attribution_unproven");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#1066-sdk: a witness path correction retains the admitted candidate and is admitted",
  async () => {
    const outside = finding("fixture", {
      evidence: { revision: "head", path: "README.md", startLine: 1, endLine: 1, quote: "fixture" },
      attribution: {
        ...finding("fixture").attribution,
        anchors: [{ revision: "head", path: "README.md", startLine: 1, endLine: 1, quote: "fixture" }],
      },
    });
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: analysis([outside]) }, { text: quoted }],
      (axis, toolResults, call, user) =>
        axis === "A2"
          ? toolResults.length === 0
            ? submit({ findings: [outside], coverage: { A2: "Scripted." }, limitations: [] })
            : submitted
          : yieldingCritic(axis, toolResults, call, user),
    );
    expectAdmitted(result, 0, null, failures(), steered({ attribution: 1 }), quoted);
    expect(steeringSent(result)[0]).toContain("findings[0] as attribution_unproven");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#75-review: an unproven consequential blocker is not handed off as an approval",
  async () => {
    const shiftedFinding = finding("  return a - b;", {
      evidence: { revision: "head", path: "src/app.ts", startLine: 1, endLine: 1, quote: "  return a - b;" },
    });
    const shifted = analysis([shiftedFinding]);
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: shifted }, { text: shifted }],
      (axis, toolResults, call, user) =>
        axis === "A2"
          ? toolResults.length === 0
            ? submit({ findings: [shiftedFinding], coverage: { A2: "Scripted." }, limitations: [] })
            : submitted
          : yieldingCritic(axis, toolResults, call, user),
    );
    expectFailed(
      result,
      "Unproven consequential finding cannot be filtered into an approval",
      steered({ attribution: 1 }, "attribution"),
    );
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#75-review: a confirmed countercheck restores only the requested candidate into terminal handoff",
  async () => {
    const candidate = finding("  return a - b;");
    const restored = analysis([candidate]);
    const countercheckTask: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "C1",
                description: "C1",
                assignment: "countercheck A2:1\nReview axis A2. Countercheck.",
                inheritContext: "none",
              },
            ],
          },
        },
      ],
    };
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: FINAL }, countercheckTask, awaitCritics, { text: restored }],
      (axis, toolResults, call, user) => {
        if (axis !== "A2") return yieldingCritic(axis, toolResults, call, user);
        if (user?.includes("countercheck A2:1"))
          return toolResults.length === 0
            ? submit({
                findings: [],
                coverage: { A2: "Scripted countercheck." },
                limitations: [],
                countercheck: {
                  candidate: "A2:1",
                  outcome: "confirmed",
                  evidence: "Inspected the changed subtraction path.",
                  residualImpact: "The subtraction remains reachable.",
                },
              })
            : submitted;
        return toolResults.length === 0
          ? submit({ findings: [candidate], coverage: { A2: "Scripted." }, limitations: [] })
          : submitted;
      },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1 }));
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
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
    expectRestorationReceipt(result, "baseline");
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
      (requests) => requests.filter((request) => request.critic).length >= 6,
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
    call === 0
      ? first()
      : toolResults.length === 0
        ? submit({ findings: [], coverage: { A1: "Scripted." } })
        : submitted,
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
      action: "Inspect the cited line and correct the behavior.",
      blocking: false,
      axes: ["A1"],
      evidence: { path: `src/file${index}.ts`, startLine: index + 1, endLine: index + 4, quote: "const x = y + z;" },
    }));
    const result = await runRealReview(
      [initialTask, awaitCritics, relaunch("A1"), awaitCritics, final],
      (axis, toolResults, call, user) => {
        if (axis !== "A1") {
          if (call === 0 && ++othersAnswered === 5) releaseA1();
          return yieldingCritic(axis, toolResults, call, user);
        }
        if (call > 0)
          return toolResults.length === 0 ? submit({ findings: [], coverage: { [axis]: "Scripted." } }) : submitted;
        return others.then(async () => {
          await Bun.sleep(1_000);
          return codexResponse(
            codexEvents(submit({ findings, coverage: { [axis]: "Scripted." } }), {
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
    expect(criticStats(result).lifecycle).toMatchObject({ started: 7, completed: 6, aborted: 1 });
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

test.concurrent(
  "the production review process rejects omitted or unbound attribution metadata before starting the SDK",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-real-sdk-metadata-"));
    try {
      const entry = fileURLToPath(new URL("../src/runtime/gjc-review-process.ts", import.meta.url));
      const run = async (args: readonly string[], stdin: string) => {
        const child = Bun.spawn([process.execPath, entry, ...args], {
          cwd: root,
          env: {},
          stdin: new Blob([stdin]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { stdout, stderr, exitCode };
      };
      const head = "a".repeat(40);
      const base = "b".repeat(40);
      const prompt = `Admitted head: ${head}\nAdmitted base: ${base}\nReview this pull request.`;
      const omitted = await run(["scripted-review", root], prompt);
      expect(omitted.exitCode).toBe(REVIEW_CONFIG_EXIT_CODE);
      expect(omitted.stdout).toBe("");
      expect(omitted.stderr).toContain("attribution metadata");
      const unbound = await run(
        [
          "scripted-review",
          root,
          JSON.stringify({
            repositoryId: REPOSITORY_ID,
            headSha: "c".repeat(40),
            baseSha: base,
            mergeBaseSha: base,
          }),
        ],
        prompt,
      );
      expect(unbound.exitCode).toBe(REVIEW_CONFIG_EXIT_CODE);
      expect(unbound.stdout).toBe("");
      expect(unbound.stderr).toContain("does not match the admitted commits");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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
    expectFollowupAdmitted(result, 7);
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
    expectFollowupAdmitted(result, 6);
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
  "#453: an initial task call that omits inheritContext is admitted and assigns critics without inherited context",
  async () => {
    const omittedInitial: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: AXES.map((id) => ({ id, description: id, assignment: `Review axis ${id}.` })),
            spawnPlan: SPAWN_PLAN,
          },
        },
      ],
    };
    const result = await runRealReview([omittedInitial, awaitCritics, final]);
    expectAdmitted(result, 0);
    const critics = result.requests.filter((request) => request.critic);
    expect(critics.map((request) => request.axis).sort()).toEqual([...AXES]);
    for (const request of critics) expectNoInheritedContext(request);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#453: an axis relaunch that omits inheritContext is admitted and assigns a fresh critic without inherited context",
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
    expectAdmitted(result, 0, null, failures({ yield_aborted: 1 }, 1));
    const a1 = result.requests.filter((request) => request.critic && request.axis === "A1");
    expect(a1).toHaveLength(2);
    for (const request of a1) expectNoInheritedContext(request);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#453: an axis relaunch that asks to inherit context is still rejected",
  async () => {
    const bounded: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "A1",
                description: "A1",
                assignment: "Review axis A1. Relaunched.",
                inheritContext: "bounded",
              },
            ],
          },
        },
      ],
    };
    const result = await runRealReview([initialTask, awaitCritics, bounded, awaitCritics, final], a1FailsOnce);
    expectRejected(result, "task_context", 0, null, failures({ yield_aborted: 1 }));
    expect(result.requests.filter((request) => request.critic && request.axis === "A1")).toHaveLength(1);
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
          ? submit({ findings: [], coverage: { A1: SUBMISSION_SENTINEL } })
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
    const schema = JSON.stringify({
      properties: { verdict: { type: "string" }, findings: { type: "array" }, coverage: { type: "object" } },
    });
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
            ? submit({ findings: [], coverage: { A1: SUBMISSION_SENTINEL } })
            : submitted
          : toolResults.length === 0
            ? submit({ verdict: "APPROVED", findings: [], coverage: { [axis]: "Scripted." } })
            : submitted,
    );
    expectAdmitted(result, 0, null, failures({ submitted_then_failed: 1 }), steered(), FINAL, false);
    expect(criticStats(result).lifecycle).toMatchObject({ started: 6, completed: 5, failed: 1 });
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
    expect(criticStats(result).lifecycle).toMatchObject({ started: 7, completed: 6, failed: 1 });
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
      expect(progressCounts(result)).toMatchObject({ axes: 6 });
      expect(result.snapshot.progress!.milestoneSeq).toBeGreaterThanOrEqual(6);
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
    expect(toolResult).toContain("blocked before dispatch until all six initial review axes have completed");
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
    expect(result.requests.filter((request) => request.critic)).toHaveLength(6);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "five completions and one aborted axis survive blocked controls, then only the aborted axis is relaunched",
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
      started: 7,
      completed: 6,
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

test.concurrent(
  "forbidden control calls after the initial cohort are blocked before dispatch with a distinct message",
  async () => {
    const controls = subagentControls([
      { action: "steer", id: "0-A1", message: "Late steer." },
      { action: "resume", id: "0-A1", message: "Late resume." },
      { action: "pause", ids: ["0-A1"] },
      { action: "cancel", ids: ["0-A1"] },
    ]);
    const result = await runRealReview(
      [initialTask, awaitCritics, controls, final, final, final, final],
      yieldingCritic,
    );
    expectAdmitted(result, 0);
    const toolResults = result.requests.filter((request) => !request.critic).flatMap((request) => request.toolResults);
    const blocked = toolResults.filter((entry) => entry.includes("blocked before dispatch for the entire review"));
    expect(blocked).toHaveLength(4);
    for (const entry of blocked) {
      expect(entry).not.toContain("not_found");
      expect(entry).not.toContain("until all six initial review axes have completed");
      expect(entry).toContain("Use list, inspect or await, or launch a fresh independent critic task.");
    }
  },
  RUN_TIMEOUT,
);

test(
  "required-axis completion advances the milestone once while tool work and an unfinished critic do not",
  async () => {
    const hold = safetyHold();
    let atFive:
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
          return submit({ findings: [], coverage: { [axis]: "Scripted." } });
        }
        return submitted;
      }
      if (axis === "A1" && toolResults.length === 0) return readContext;
      if (axis === "A1" && toolResults.length === 1) return submit({ findings: [], coverage: { [axis]: "Scripted." } });
      return yieldingCritic(axis, toolResults, call, user);
    };
    try {
      const result = await runRealReview([initialTask, awaitCritics, final], critic, undefined, undefined, {
        sampleProgress: (snapshot) => {
          const progress = snapshot.progress;
          if (!progress || hold.released) return;
          if (progress.requiredAxesCompleted === 5) {
            const a5 = progress.children.find((child) => child.axis === "A5");
            atFive = {
              requiredAxesCompleted: progress.requiredAxesCompleted,
              milestoneSeq: progress.milestoneSeq,
              a5Status: a5?.status,
              a5TerminalAtMs: a5?.terminalAtMs,
            };
            hold.release();
          }
        },
      });
      expect(atFive).toBeDefined();
      expect(atFive).toEqual({
        requiredAxesCompleted: 5,
        milestoneSeq: 5,
        a5Status: "running",
        a5TerminalAtMs: null,
      });
      expectAdmitted(result, 0, null, failures(), steered(), FINAL, true, 7);
      expect(result.snapshot.progress!.children).toHaveLength(6);
      expect(result.snapshot.aggregates[1]!.lifecycle.started).toBe(6);
      expect(progressCounts(result)).toMatchObject({ axes: 6 });
      expect(result.snapshot.progress!.milestoneSeq).toBeGreaterThanOrEqual(6);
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
    expect(backoff!.requiredAxesCompleted).toBeLessThan(6);
    expect(backoff!.milestoneSeq - backoff!.requiredAxesCompleted).toBeLessThanOrEqual(1);
    expect(backoff!.serialized).not.toContain(RETRY_PROVIDER_SECRET);
    expectAdmitted(result, 0, null, failures(), steered(), FINAL, true, 7);
    expect(result.snapshot.progress!.children).toHaveLength(6);
    expect(result.snapshot.aggregates[1]!.lifecycle.started).toBe(6);
    expect(progressCounts(result)).toMatchObject({ axes: 6 });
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
        return submit({ findings: [], coverage: { [axis]: "Scripted." } });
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
      expect(slow!.requiredAxesCompleted).toBeLessThan(6);
      expect(slow!.milestoneSeq - slow!.requiredAxesCompleted).toBeLessThanOrEqual(1);
      expectAdmitted(result, 0);
      expect(progressCounts(result)).toMatchObject({ axes: 6 });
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
    expect(progress.requiredAxesCompleted).toBe(6);
    expect(progress.milestoneSeq).toBeGreaterThanOrEqual(6);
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
        return submit({ findings: [], coverage: { [axis]: "Scripted." } });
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
      expect(progress.requiredAxesCompleted).toBe(6);
      expect(progress.children.filter((child) => child.axis !== null)).toHaveLength(6);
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

test.concurrent(
  "#97-red: a refuted countercheck with the prompt example candidate coverage completes terminal handoff",
  async () => {
    const candidate = finding("  return a - b;", { axes: ["A6"] });
    const countercheckTask: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "C1",
                description: "C1",
                assignment: "countercheck A6:1\nReview axis A6. Countercheck.",
                inheritContext: "none",
              },
            ],
          },
        },
      ],
    };
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: FINAL }, countercheckTask, awaitCritics, { text: FINAL }],
      (axis, toolResults, call, user) => {
        if (axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
        if (user?.includes("countercheck A6:1"))
          return toolResults.length === 0
            ? submit({
                findings: [],
                coverage: { "A6:1": "Counterchecked A6:1" },
                limitations: [],
                countercheck: {
                  candidate: "A6:1",
                  outcome: "refuted",
                  evidence: "Concrete counterexample and guard-path evidence",
                  residualImpact: "None; candidate defeated.",
                },
              })
            : submitted;
        return toolResults.length === 0
          ? submit({ findings: [candidate], coverage: { A6: "Scripted." }, limitations: [] })
          : submitted;
      },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(FINAL));
    expect(result.terminalResults).toEqual([result.resolve(FINAL)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1 }));
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#97-red: a confirmed countercheck with the prompt example candidate coverage restores the candidate into terminal handoff",
  async () => {
    const candidate = finding("  return a - b;", { axes: ["A6"] });
    const restored = analysis([candidate]);
    const countercheckTask: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "C1",
                description: "C1",
                assignment: "countercheck A6:1\nReview axis A6. Countercheck.",
                inheritContext: "none",
              },
            ],
          },
        },
      ],
    };
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: FINAL }, countercheckTask, awaitCritics, { text: restored }],
      (axis, toolResults, call, user) => {
        if (axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
        if (user?.includes("countercheck A6:1"))
          return toolResults.length === 0
            ? submit({
                findings: [],
                coverage: { "A6:1": "Counterchecked A6:1" },
                limitations: [],
                countercheck: {
                  candidate: "A6:1",
                  outcome: "confirmed",
                  evidence: "Inspected the changed subtraction path.",
                  residualImpact: "The subtraction remains reachable.",
                },
              })
            : submitted;
        return toolResults.length === 0
          ? submit({ findings: [candidate], coverage: { A6: "Scripted." }, limitations: [] })
          : submitted;
      },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1 }));
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#97-red: own-axis A2 and A6 submissions for the same root finding merge into terminal handoff",
  async () => {
    const a2 = finding("  return a - b;", { axes: ["A2"] });
    const a6 = finding("  return a - b;", { axes: ["A6"] });
    const merged = analysis([finding("  return a - b;", { axes: ["A2", "A6"] })]);
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: merged }],
      (axis, toolResults, call, user) => {
        if (axis === "A2")
          return toolResults.length === 0
            ? submit({ findings: [a2], coverage: { A2: "Scripted." }, limitations: [] })
            : submitted;
        if (axis === "A6")
          return toolResults.length === 0
            ? submit({ findings: [a6], coverage: { A6: "Scripted." }, limitations: [] })
            : submitted;
        return yieldingCritic(axis, toolResults, call, user);
      },
    );
    expectAdmitted(result, 0, null, failures(), steered(), merged);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#97-red: withdrawing an unproven serious candidate upgraded from P2 after attribution steering cannot approve",
  async () => {
    const reported = finding("  return a - b;", { severity: "P2", blocking: false, axes: ["A2"] });
    const upgraded = analysis([
      finding("  return a - b;", {
        severity: "P2",
        blocking: true,
        axes: ["A2"],
        evidence: { revision: "head", path: "src/app.ts", startLine: 1, endLine: 1, quote: "  return a - b;" },
      }),
    ]);
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: upgraded }, { text: FINAL }],
      (axis, toolResults, call, user) =>
        axis === "A2"
          ? toolResults.length === 0
            ? submit({ findings: [reported], coverage: { A2: "Scripted." }, limitations: [] })
            : submitted
          : yieldingCritic(axis, toolResults, call, user),
    );
    expectFailed(
      result,
      "Unproven consequential finding cannot be filtered into an approval",
      steered({ attribution: 1 }, "attribution"),
    );
  },
  RUN_TIMEOUT,
);

const MOVED_SITE_QUOTE = "  return value!.trim();";
const MOVED_SITE_BASE = [
  "export function read(value: string | null): string {",
  "  return value!.trim();",
  "}",
  "export function alpha(): string {",
  '  return "alpha";',
  "}",
  "export function beta(): string {",
  '  return "beta";',
  "}",
  "",
].join("\n");
const MOVED_SITE_HEAD = [
  "export function alpha(): string {",
  '  return "alpha";',
  "}",
  "export function beta(): string {",
  '  return "beta";',
  "}",
  "export function read(value: string | null): string {",
  "  return value!.trim();",
  "}",
  "",
].join("\n");
const MOVED_SITE_NEW = [
  "export function read(value: string | null): string {",
  "  return value!.trim();",
  "}",
  "",
].join("\n");
// Only literal const bindings may be crossed by a mechanically proven function move.
const INERT_BINDINGS = [
  'export const alpha = "alpha";',
  'export const beta = "beta";',
  'export const gamma = "gamma";',
  'export const delta = "delta";',
  'export const epsilon = "epsilon";',
  'export const zeta = "zeta";',
  "",
].join("\n");
const PROVEN_MOVE_FIXTURE: NonNullable<RunOptions["fixtureFiles"]> = {
  base: { "src/lib.ts": MOVED_SITE_NEW + INERT_BINDINGS },
  head: { "src/lib.ts": INERT_BINDINGS + MOVED_SITE_NEW },
};
const MOVED_SITE_FIXTURE: NonNullable<RunOptions["fixtureFiles"]> = {
  base: { "src/lib.ts": MOVED_SITE_BASE },
  head: { "src/lib.ts": MOVED_SITE_HEAD },
};
const MOVED_SITE_TRANSFER_FIXTURE: NonNullable<RunOptions["fixtureFiles"]> = {
  base: { "src/lib.ts": MOVED_SITE_BASE },
  head: { "src/lib.ts": MOVED_SITE_HEAD, "src/new.ts": MOVED_SITE_NEW },
};
const movedSiteShared = (axes: "A2" | "A6") => ({
  severity: "P1" as const,
  title: "read trims a nullable value without a guard",
  explanation: "read dereferences value even though its input is nullable.",
  action: "Guard the nullable input before trimming.",
  blocking: true,
  axes: [axes],
});
const movedSiteLibFinding = (axes: "A2" | "A6", overrides: Partial<Finding> = {}): Finding =>
  finding(MOVED_SITE_QUOTE, {
    ...movedSiteShared(axes),
    ...overrides,
    evidence: { revision: "head", path: "src/lib.ts", startLine: 8, endLine: 8, quote: MOVED_SITE_QUOTE },
    attribution: {
      trigger: "A caller invokes read with null.",
      before: "read already trimmed value without checking for null.",
      after: "The unchanged unguarded trim moved below the other helpers.",
      causalPath: "The same unguarded trim now lives at the end of src/lib.ts.",
      anchors: [{ revision: "head", path: "src/lib.ts", startLine: 8, endLine: 8, quote: MOVED_SITE_QUOTE }],
    },
  });
const movedSiteNewCandidate = (): Finding =>
  finding(MOVED_SITE_QUOTE, {
    ...movedSiteShared("A6"),
    evidence: { revision: "head", path: "src/new.ts", startLine: 2, endLine: 2, quote: MOVED_SITE_QUOTE },
    attribution: {
      trigger: "A caller invokes read with null.",
      before: "src/new.ts did not contain read before this change.",
      after: "src/new.ts adds an unguarded trim of a nullable value.",
      causalPath: "The added trim dereferences the nullable input.",
      anchors: [{ revision: "head", path: "src/new.ts", startLine: 2, endLine: 2, quote: MOVED_SITE_QUOTE }],
    },
  });

function runValidSiteTransfer(candidate: Finding, initial: Finding, retry: Finding) {
  const correction = { text: analysis([retry]) };
  return runRealReview(
    [initialTask, awaitCritics, { text: analysis([initial]) }, correction, correction, correction],
    (axis, toolResults, call, user) =>
      axis === "A6"
        ? toolResults.length === 0
          ? submit({ findings: [candidate], coverage: { A6: "Scripted." }, limitations: [] })
          : submitted
        : yieldingCritic(axis, toolResults, call, user),
    undefined,
    undefined,
    {
      fixtureFiles: {
        ...PROVEN_MOVE_FIXTURE,
        head: { ...PROVEN_MOVE_FIXTURE.head, "src/new.ts": MOVED_SITE_NEW },
      },
    },
  );
}

test.concurrent(
  "#442 valid site transfer: an unrefuted new blocker cannot disappear through a proven pre-existing move",
  async () => {
    // Both quotes resolve. The coordinator substitutes the other site without changing the claim or disposition.
    const moved = movedSiteLibFinding("A6");
    const result = await runValidSiteTransfer(movedSiteNewCandidate(), moved, moved);
    expect(result.terminalResults).toEqual([]);
    expect(result.stdout).toBe("");
    expect(result.exitCode).not.toBe(0);
    expect(result.snapshot.outcome).toBe("error");
    expect(result.snapshot.adjudication).toEqual({
      overflow: false,
      exact: false,
      logical: false,
      multiKey: false,
      sameTitle: false,
      missing: 1,
      restoration: null,
    });
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(6);
    expect(steeringSent(result)[0]).toContain("A6:1");
  },
  RUN_TIMEOUT,
);

function runUnrelatedEvidenceCorrection(retryBlocker: Finding) {
  const upgraded = movedSiteNewCandidate();
  const candidate: Finding = { ...upgraded, severity: "P2", blocking: false };
  const corrected = finding("  return a - b;", { severity: "P2", blocking: false });
  const misquoted = { ...corrected, evidence: { ...corrected.evidence, quote: "  return a + b;" } };
  const retry = { text: analysis([retryBlocker, corrected]) };
  return runRealReview(
    [initialTask, awaitCritics, { text: analysis([upgraded, misquoted]) }, retry, retry],
    (axis, toolResults, call, user) =>
      axis === "A6"
        ? toolResults.length === 0
          ? submit({ findings: [candidate], coverage: { A6: "Scripted." }, limitations: [] })
          : submitted
        : yieldingCritic(axis, toolResults, call, user),
    undefined,
    undefined,
    {
      fixtureFiles: {
        ...PROVEN_MOVE_FIXTURE,
        head: { ...PROVEN_MOVE_FIXTURE.head, "src/new.ts": MOVED_SITE_NEW },
      },
    },
  );
}

test.concurrent(
  "#272 evidence correction: fixing a P2 quote cannot replace a valid upgraded P1 with a pre-existing move",
  async () => {
    const result = await runUnrelatedEvidenceCorrection(movedSiteLibFinding("A6"));
    const messages = steeringSent(result);
    expect(messages[0]).toContain("findings[1] quotes text not present in src/app.ts at head");
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered(messages.length === 1 ? { evidence: 1 } : { evidence: 1, substance: 1 }, "substance"),
    );
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#272 evidence correction: correcting only the P2 quote preserves the valid upgraded P1",
  async () => {
    const upgraded = movedSiteNewCandidate();
    const result = await runUnrelatedEvidenceCorrection(upgraded);
    const corrected = finding("  return a - b;", { severity: "P2", blocking: false });
    expectAdmitted(result, 0, null, failures(), steered({ evidence: 1 }), analysis([upgraded, corrected]));
    expect(steeringSent(result)[0]).toContain("findings[1] quotes text not present in src/app.ts at head");
  },
  RUN_TIMEOUT,
);

function runUpgradedSiteTransfer(retry: Finding) {
  const upgraded = movedSiteNewCandidate();
  // Only the anchor is wrong; the coordinator's P1 still cites a valid new failure site.
  const initial = {
    ...upgraded,
    attribution: {
      ...upgraded.attribution,
      anchors: upgraded.attribution.anchors.map((anchor) => ({ ...anchor, quote: "wrong" })),
    },
  };
  return runValidSiteTransfer({ ...upgraded, severity: "P2", blocking: false }, initial, retry);
}

test.concurrent(
  "#272 upgraded transfer: replacing a coordinator-upgraded blocker with a pre-existing move cannot approve",
  async () => {
    const result = await runUpgradedSiteTransfer(movedSiteLibFinding("A6"));
    expect(steeringSent(result)[0]).toContain("anchor_quote_mismatch");
    expect(result.terminalResults).toEqual([]);
    expect(result.stdout).toBe("");
    expect(result.exitCode).not.toBe(0);
    expect(result.snapshot.outcome).toBe("error");
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#272 upgraded transfer: correcting the anchor keeps the coordinator-upgraded new blocker",
  async () => {
    const corrected = movedSiteNewCandidate();
    const result = await runUpgradedSiteTransfer(corrected);
    expectAdmitted(result, 0, null, failures(), steered({ attribution: 1 }), analysis([corrected]));
    expect(steeringSent(result)[0]).toContain("anchor_quote_mismatch");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 valid site transfer: correcting a mismatched line keeps the new blocker without a countercheck",
  async () => {
    const candidate = movedSiteNewCandidate();
    const shifted = { ...candidate, evidence: { ...candidate.evidence, startLine: 1, endLine: 1 } };
    const result = await runValidSiteTransfer(shifted, shifted, candidate);
    expectAdmitted(result, 0, null, failures(), steered({ attribution: 1 }), analysis([candidate]));
    expect(steeringSent(result)[0]).toContain("evidence_quote_mismatch");
  },
  RUN_TIMEOUT,
);

function runDuplicateKeyWithdrawal(fixtureFiles: NonNullable<RunOptions["fixtureFiles"]>) {
  // The cited range misses the quote, so attribution mechanically fails as unproven.
  const unproven = finding("  return a - b;", {
    ...movedSiteShared("A2"),
    evidence: { revision: "head", path: "src/app.ts", startLine: 1, endLine: 1, quote: "  return a - b;" },
  });
  const moved = movedSiteLibFinding("A2");
  return runRealReview(
    [initialTask, awaitCritics, { text: analysis([unproven, moved]) }, { text: analysis([moved]) }],
    undefined,
    undefined,
    undefined,
    { fixtureFiles },
  );
}

test.concurrent(
  "#97-red: duplicate-key withdrawal during independent confirmation of an ambiguous move fails closed",
  async () => {
    const result = await runDuplicateKeyWithdrawal(MOVED_SITE_FIXTURE);
    expectFailed(
      result,
      "Review analysis changed while independent attribution confirmation was requested",
      steered({ attribution: 1 }, "attribution"),
    );
    expect(result.requests.filter((request) => request.critic)).toHaveLength(6);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#97-red: duplicate-key withdrawal of an unproven serious candidate cannot approve",
  async () => {
    const result = await runDuplicateKeyWithdrawal(PROVEN_MOVE_FIXTURE);
    expectFailed(
      result,
      "Unproven consequential finding cannot be filtered into an approval",
      steered({ attribution: 1 }, "attribution"),
    );
    expect(result.requests.filter((request) => request.critic)).toHaveLength(6);
  },
  RUN_TIMEOUT,
);

function runMovedSiteRestoration(repair: string, retry: string, outcome: "confirmed" | "unresolved" = "confirmed") {
  const candidate = movedSiteNewCandidate();
  const countercheckTask: Turn = {
    tools: [
      {
        name: "task",
        arguments: {
          agent: "critic",
          tasks: [
            {
              id: "C1",
              description: "C1",
              assignment: "countercheck A6:1\nReview axis A6. Countercheck.",
              inheritContext: "none",
            },
          ],
        },
      },
    ],
  };
  return runRealReview(
    [initialTask, awaitCritics, { text: FINAL }, countercheckTask, awaitCritics, { text: repair }, { text: retry }],
    (axis, toolResults, call, user) => {
      if (axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
      if (user?.includes("countercheck A6:1"))
        return toolResults.length === 0
          ? submit({
              findings: [],
              coverage: { "A6:1": "Counterchecked A6:1" },
              limitations: [],
              countercheck: {
                candidate: "A6:1",
                outcome,
                evidence: "Inspected the newly added trim path.",
                residualImpact:
                  outcome === "confirmed"
                    ? "The newly added unguarded trim remains reachable."
                    : "Reachability could not be established.",
              },
            })
          : submitted;
      return toolResults.length === 0
        ? submit({ findings: [candidate], coverage: { A6: "Scripted." }, limitations: [] })
        : submitted;
    },
    undefined,
    undefined,
    { fixtureFiles: MOVED_SITE_TRANSFER_FIXTURE },
  );
}

test.concurrent(
  "#442 unrelated substitution: refuting A6:1 cannot replace an unrelated approved finding",
  async () => {
    const candidate = finding("  return a - b;", {
      axes: ["A6"],
      title: "add throws on zero",
      explanation: "A zero second argument triggers division by zero.",
      action: "Guard against a zero divisor.",
      attribution: {
        trigger: "A caller invokes add(2, 0).",
        before: "The add helper did not exist.",
        after: "The new helper allegedly throws on zero.",
        causalPath: "The second operand is assumed to be a divisor.",
        anchors: [{ revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote: "  return a - b;" }],
      },
    });
    const original = analysis([{ ...movedSiteNewCandidate(), severity: "P2", blocking: false, axes: ["A4"] }]);
    const quote = "  return prices.sort();";
    const evidence = { revision: "head", path: "src/prices.ts", startLine: 2, endLine: 2, quote } as const;
    const replacement = analysis([
      finding(quote, {
        severity: "P2",
        blocking: false,
        axes: ["A4"],
        title: "Prices sort lexicographically",
        explanation: "The default sort places 10 before 2.",
        action: "Pass a numeric comparator.",
        evidence,
        attribution: {
          trigger: "A caller sorts prices [2, 10].",
          before: "The price helper did not exist.",
          after: "The helper returns [10, 2].",
          causalPath: "The new sort compares string representations instead of numbers.",
          anchors: [evidence],
        },
      }),
    ]);
    const countercheckTask: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "C1",
                description: "C1",
                assignment: "countercheck A6:1\nReview axis A6. Countercheck.",
                inheritContext: "none",
              },
            ],
          },
        },
      ],
    };
    const result = await runRealReview(
      [
        initialTask,
        awaitCritics,
        { text: original },
        countercheckTask,
        awaitCritics,
        { text: replacement },
        { text: original },
      ],
      (axis, toolResults, call, user) => {
        if (axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
        if (toolResults.length > 0) return submitted;
        if (!user?.includes("countercheck A6:1"))
          return submit({ findings: [candidate], coverage: { A6: "Scripted." }, limitations: [] });
        return submit({
          findings: [],
          coverage: { "A6:1": "Counterchecked A6:1" },
          limitations: [],
          countercheck: {
            candidate: "A6:1",
            outcome: "refuted",
            evidence: "The expression subtracts, so add(2, 0) returns 2 without dividing.",
            residualImpact: "No zero-divisor failure.",
          },
        });
      },
      undefined,
      undefined,
      {
        fixtureFiles: {
          head: {
            "src/new.ts": MOVED_SITE_NEW,
            "src/prices.ts": `export function sortPrices(prices: number[]) {\n${quote}\n}\n`,
          },
        },
      },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.terminalResults).not.toContain(result.resolve(replacement));
    expect(result.terminalResults).toEqual([result.resolve(original)]);
    expect(result.stdout).toBe(result.resolve(original));
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
  },
  RUN_TIMEOUT,
);

// Compare only fixed ledger lines. Never include the surrounding request or a malformed block in failures.
function expectCandidateLedger(system: string, rows: readonly string[] = []): void {
  const start = "Review candidate ledger v1";
  const end = "End review candidate ledger";
  const offset = system.indexOf(start);
  if (!rows.length) {
    expect(offset).toBe(-1);
    expect(system.includes(end)).toBe(false);
    expect(/A[1-6]:\d+ axes=A[1-6]/.test(system)).toBe(false);
    return;
  }
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(system.lastIndexOf(start)).toBe(offset);
  expect(system.lastIndexOf(end)).toBe(system.indexOf(end));
  const expected = [
    start,
    "Reconcile each key against its original submission. Shared title or citation groups do not establish identity. This ledger grants no restoration authority.",
    ...rows,
    end,
  ].join("\n");
  expect(offset === 0 || system[offset - 1] === "\n").toBe(true);
  expect(system.startsWith(expected, offset)).toBe(true);
  const after = offset + expected.length;
  expect(after === system.length || system[after] === "\n").toBe(true);
}

const ledgerCandidate = finding("  return a - b;");
const ledgerRestored = analysis([ledgerCandidate]);
const ledgerOvermerged = analysis([{ ...ledgerCandidate, axes: ["A2", "A6"] }]);

function runLedgerAxesRestoration(
  repairs: string[],
  initial = FINAL,
  options?: RunOptions,
  candidate: Finding = ledgerCandidate,
) {
  const minor = finding("  return a - b;", { axes: ["A6"], severity: "P2", blocking: false });
  const countercheckTask: Turn = {
    tools: [
      {
        name: "task",
        arguments: {
          agent: "critic",
          tasks: [
            {
              id: "C1",
              description: "C1",
              assignment: "countercheck A2:1\nReview axis A2. Countercheck.",
              inheritContext: "none",
            },
          ],
        },
      },
    ],
  };
  return runRealReview(
    [
      initialTask,
      awaitCritics,
      { text: initial },
      countercheckTask,
      awaitCritics,
      ...repairs.map((text) => ({ text })),
    ],
    (axis, toolResults, call, user) => {
      if (axis !== "A2" && axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
      if (toolResults.length > 0) return submitted;
      if (axis === "A2" && user?.includes("countercheck A2:1"))
        return submit({
          findings: [],
          coverage: { A2: "Scripted countercheck." },
          limitations: [],
          countercheck: {
            candidate: "A2:1",
            outcome: "confirmed",
            evidence: "Inspected the changed subtraction path.",
            residualImpact: "The subtraction remains reachable.",
          },
        });
      return submit({
        findings: [axis === "A2" ? candidate : minor],
        coverage: { [axis]: "Scripted." },
        limitations: [],
      });
    },
    undefined,
    undefined,
    options,
  );
}

for (const protocol of ["completions", "codex"] as const) {
  test.concurrent(
    `#442 roster (${protocol}): only the final coordinator sees merged roots and distinct causes at one citation`,
    async () => {
      const minor = finding("  return a - b;", { title: "Minor naming issue", severity: "P2", blocking: false });
      const second = finding("  return a - b;", {
        title: "Negative operands reverse the adjustment",
        explanation: "Subtracting a negative adjustment increases the balance.",
        action: "Apply the signed adjustment directly.",
      });
      const merged = analysis([{ ...ledgerCandidate, axes: ["A2", "A6"] }, second]);
      // Keep the cohort incomplete until the coordinator has requested its await turn.
      const hold = safetyHold();
      try {
        const result = await runRealReview(
          [initialTask, awaitCritics, { text: merged }],
          async (axis, toolResults, call, user) => {
            if (axis === "A5") await hold.wait();
            if (axis !== "A2" && axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
            if (toolResults.length > 0) return submitted;
            const findings = axis === "A2" ? [minor, ledgerCandidate, second] : [{ ...ledgerCandidate, axes: ["A6"] }];
            return submit({ findings, coverage: { [axis]: "Scripted." }, limitations: [] });
          },
          (requests) => {
            if (requests.some((request) => !request.critic && request.toolResults.length === 1)) hold.release();
            return false;
          },
          undefined,
          { protocol },
        );
        expectAdmitted(result, 0, null, failures(), steered(), merged);
        const coordinator = result.requests.filter((request) => !request.critic);
        expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2]);
        for (const request of result.requests) {
          if (request !== coordinator[2]) expectCandidateLedger(request.system);
        }
        expectCandidateLedger(coordinator[2]!.system, [
          "A2:2 axes=A2,A6 severity=P1 blocking=true title=T1 citation=C1",
          "A2:3 axes=A2 severity=P1 blocking=true title=T2 citation=C1",
        ]);
      } finally {
        hold.release();
      }
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 ledger axes: restoring only A2 succeeds without correction despite the matching A6 report (${protocol})`,
    async () => {
      const result = await runLedgerAxesRestoration([ledgerRestored], FINAL, { protocol });
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(result.resolve(ledgerRestored));
      expect(result.terminalResults).toEqual([result.resolve(ledgerRestored)]);
      expect(result.snapshot.steering).toEqual(steered({ adjudication: 1 }));
      expect(result.snapshot.criticEvidence?.rejection).toBeNull();
      expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
      const coordinator = result.requests.filter((request) => !request.critic);
      expectCandidateLedger(coordinator[2]!.system, ["A2:1 axes=A2 severity=P1 blocking=true title=T1 citation=C1"]);
      for (const request of result.requests) {
        if (request.critic) expectCandidateLedger(request.system);
      }
    },
    RUN_TIMEOUT,
  );
}

test.concurrent(
  "#442 ledger axes: repeated restoration with the nonblocking A6 axis fails closed",
  async () => {
    const result = await runLedgerAxesRestoration([ledgerOvermerged, ledgerOvermerged]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expect(result.stderr).toContain(UNAPPLIED_RESTORATION_FIXED_LINE);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 ledger axes: adjudication and correction specify only the admitted A2 disposition",
  async () => {
    const result = await runLedgerAxesRestoration([ledgerOvermerged, ledgerRestored]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(ledgerRestored));
    expect(result.terminalResults).toEqual([result.resolve(ledgerRestored)]);
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain("A2:1 axes=A2 severity=P1 blocking=true");
      expect(message).not.toContain("A6");
      expect(message).not.toContain("src/app.ts");
      expect(message).not.toContain("return a - b;");
      expect(message).not.toContain(ledgerCandidate.title);
      expect(message).not.toContain(ledgerCandidate.explanation);
      expect(message).not.toContain(ledgerCandidate.action);
      expect(message).not.toContain("Inspected the changed subtraction path.");
      expect(message).not.toContain("The subtraction remains reachable.");
    }
  },
  RUN_TIMEOUT,
);

function expectRestorePlan(result: RealReview, operation: "ADD" | "REPLACE findings[0]" | "REPLACE findings[1]") {
  const messages = steeringSent(result);
  expect(messages).toHaveLength(2);
  for (const message of messages) {
    expect(message.match(/A2:1 axes=A2 severity=P1 blocking=true (?:ADD\b|REPLACE findings\[\d+\])/g)).toEqual([
      `A2:1 axes=A2 severity=P1 blocking=true ${operation}`,
    ]);
    expect(message).not.toContain("A6");
    expect(message).not.toContain("src/app.ts");
    expect(message).not.toContain(ledgerCandidate.evidence.quote.trim());
    expect(message).not.toContain(ledgerCandidate.title);
    expect(message).not.toContain(ledgerCandidate.explanation);
    expect(message).not.toContain(ledgerCandidate.action);
    expect(message).not.toContain("Inspected the changed subtraction path.");
    expect(message).not.toContain("The subtraction remains reachable.");
  }
}

test.concurrent(
  "#442 restore plan: an unmatched A2 remains ADD after an overmerged restoration",
  async () => {
    const result = await runLedgerAxesRestoration([ledgerOvermerged, ledgerOvermerged]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expect(result.stderr).toContain(UNAPPLIED_RESTORATION_FIXED_LINE);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expectRestorePlan(result, "ADD");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 initial overmerge: adding the canonical A2 beside the overmerged original fails closed without a duplicate handoff",
  async () => {
    const overmerged = (JSON.parse(ledgerOvermerged) as { findings: Finding[] }).findings;
    const duplicated = analysis([...overmerged, ledgerCandidate]);
    const result = await runLedgerAxesRestoration([duplicated, duplicated], ledgerOvermerged);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expectRestorationReceipt(result, "check");
    // No erroneous duplicate handoff: the overmerged original must be replaced at
    // its original index rather than kept alongside the canonical A2.
    expect(result.terminalResults).toEqual([]);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain("A2:1 axes=A2 severity=P1 blocking=true REPLACE findings[0]");
      expect(message).not.toMatch(/A2:1 axes=A2 severity=P1 blocking=true ADD\b/);
      expect(message).not.toContain("A6");
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 initial overmerge: replacing only the confirmed A2 keeps an unrelated finding and clears the A6 block",
  async () => {
    const unrelated: Finding = { ...movedSiteNewCandidate(), severity: "P2", blocking: false, axes: ["A4"] };
    const overmerged: Finding = { ...ledgerCandidate, axes: ["A2", "A6"] };
    const initial = analysis([unrelated, overmerged]);
    const restored = analysis([unrelated, ledgerCandidate]);
    const result = await runLedgerAxesRestoration([restored], initial, {
      fixtureFiles: { head: { "src/new.ts": MOVED_SITE_NEW } },
    });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expectNoAdjudicationReceipt(result);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(1);
    for (const message of messages) {
      expect(message).toContain("A2:1 axes=A2 severity=P1 blocking=true REPLACE findings[1]");
      expect(message).not.toMatch(/A2:1 axes=A2 severity=P1 blocking=true ADD\b/);
      expect(message).not.toContain("A6");
      expect(message).not.toContain(unrelated.title);
      expect(message).not.toContain(unrelated.evidence.path);
      expect(message).not.toContain(unrelated.evidence.quote.trim());
    }
    const handoff = JSON.parse(result.terminalResults[0]!) as {
      findings: Finding[];
      axes: Record<string, { verdict: string }>;
    };
    expect(handoff.findings).toEqual([unrelated, ledgerCandidate]);
    expect(handoff.findings[0]).toEqual(unrelated);
    expect(handoff.axes.A6?.verdict).toBe("APPROVED");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 initial overmerge: a P2 blocking original stays blocked without ADD or REPLACE and fails handoff",
  async () => {
    const overmerged: Finding = { ...ledgerCandidate, axes: ["A2", "A6"], severity: "P2", blocking: true };
    const initial = analysis([overmerged]);
    const duplicated = analysis([overmerged, ledgerCandidate]);
    const result = await runLedgerAxesRestoration([duplicated, duplicated], initial);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "blocked");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.terminalResults).toEqual([]);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain("Host ledger: A2:1 axes=A2 severity=P1 blocking=true.");
      expect(message).not.toMatch(/A2:1 axes=A2 severity=P1 blocking=true (?:ADD\b|REPLACE findings\[\d+\])/);
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#blocked35-red frozen blocked: leaving a confirmed blocked original unchanged is rejected with a blocked receipt and no unapplied fixed line",
  async () => {
    const overmerged: Finding = { ...ledgerCandidate, axes: ["A2", "A6"], severity: "P2", blocking: true };
    const initial = analysis([overmerged]);
    const result = await runLedgerAxesRestoration([initial, initial], initial);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "blocked");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.terminalResults).toEqual([]);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain("Host ledger: A2:1 axes=A2 severity=P1 blocking=true.");
      expect(message).not.toMatch(/A2:1 axes=A2 severity=P1 blocking=true (?:ADD\b|REPLACE findings\[\d+\])/);
    }
    expectSecondSteeringRestorationMismatch(messages, "A2:1=blocked");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 restore plan: REPLACE targets the original downgrade even after the repair moves it to index zero",
  async () => {
    const unrelated: Finding = { ...movedSiteNewCandidate(), severity: "P2", blocking: false, axes: ["A4"] };
    const downgraded: Finding = { ...ledgerCandidate, severity: "P2", blocking: false };
    const initial = analysis([unrelated, downgraded]);
    const reordered = analysis([{ ...ledgerCandidate, axes: ["A2", "A6"] }, unrelated]);
    const restored = analysis([unrelated, ledgerCandidate]);
    const options = { fixtureFiles: { head: { "src/new.ts": MOVED_SITE_NEW } } };
    const result = await runLedgerAxesRestoration([reordered, restored], initial, options);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expectRestorePlan(result, "REPLACE findings[1]");
    for (const message of steeringSent(result)) {
      expect(message).not.toContain(unrelated.title);
      expect(message).not.toContain(unrelated.evidence.path);
      expect(message).not.toContain(unrelated.evidence.quote.trim());
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 restoration integrity: a reduced overmerge cannot change its same-site attribution anchor without substance correction",
  async () => {
    const other = movedSiteNewCandidate();
    const overmerged: Finding = { ...ledgerCandidate, axes: ["A2", "A6"] };
    const initial = analysis([overmerged, other]);
    const wrongAnchor: Finding = {
      ...ledgerCandidate,
      attribution: {
        ...ledgerCandidate.attribution,
        anchors: [{ revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote: "  return a + b;" }],
      },
    };
    const restoredWithWrongAnchor = analysis([wrongAnchor, other]);
    const result = await runLedgerAxesRestoration([restoredWithWrongAnchor, restoredWithWrongAnchor], initial, {
      fixtureFiles: { head: { "src/new.ts": MOVED_SITE_NEW } },
    });
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expectRestorationReceipt(result, "check");
    expectRestorePlan(result, "REPLACE findings[0]");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 restoration integrity: returning the confirmed overmerge unchanged still requires canonical restoration",
  async () => {
    const result = await runLedgerAxesRestoration([ledgerOvermerged, ledgerRestored], ledgerOvermerged);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(ledgerRestored));
    expect(result.terminalResults).toEqual([result.resolve(ledgerRestored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expectNoAdjudicationReceipt(result);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expectRestorePlan(result, "REPLACE findings[0]");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 restoration integrity: restoring only the downgraded duplicate cannot keep the same-root overmerge",
  async () => {
    const downgraded: Finding = { ...ledgerCandidate, severity: "P2", blocking: false };
    const overmerged: Finding = { ...ledgerCandidate, axes: ["A2", "A6"] };
    const initial = analysis([downgraded, overmerged]);
    const restoredOnlyDowngraded = analysis([ledgerCandidate, overmerged]);
    const result = await runLedgerAxesRestoration([restoredOnlyDowngraded, restoredOnlyDowngraded], initial);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "blocked");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.terminalResults).toEqual([]);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain("Host ledger: A2:1 axes=A2 severity=P1 blocking=true.");
      expect(message).not.toMatch(/A2:1 axes=A2 severity=P1 blocking=true (?:ADD\b|REPLACE findings\[\d+\])/);
      expect(message).not.toContain("A6");
    }
  },
  RUN_TIMEOUT,
);

const EXACT_SITE_RESTORATION =
  "For same-site REPLACE, change only axes, severity and blocking; preserve every other field exactly as submitted in the frozen result.";

test.concurrent(
  "#442 exact site: frozen same-site REPLACE preserves fields and cross-revision ambiguity fails closed",
  async () => {
    const original: Finding = { ...ledgerCandidate, title: "Add subtracts" };
    const frozen = analysis([{ ...original, title: "add subtracts", axes: ["A2", "A6"] }]);
    const copied = analysis([original]);
    const restored = analysis([ledgerCandidate]);
    const result = await runLedgerAxesRestoration([copied, restored], frozen, undefined, original);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("changed the findings or verdict");
    for (const message of messages) {
      expect(message).toContain("A2:1 axes=A2 severity=P1 blocking=true REPLACE findings[0]");
      expect(message).not.toMatch(/A2:1 axes=A2 severity=P1 blocking=true ADD\b/);
      expect(message).toContain(EXACT_SITE_RESTORATION);
    }

    const candidate = finding("  return a");
    const downgraded: Finding = { ...candidate, severity: "P2", blocking: false };
    const baseObservation: Finding = {
      ...downgraded,
      axes: ["A6"],
      evidence: { ...downgraded.evidence, revision: "base" },
    };
    const crossInitial = analysis([downgraded, baseObservation]);
    const crossRestored = analysis([candidate, baseObservation]);
    const crossResult = await runLedgerAxesRestoration(
      [crossRestored, crossRestored],
      crossInitial,
      {
        fixtureFiles: { base: { "src/app.ts": "export function add(a: number, b: number) {\n  return a + b;\n}\n" } },
      },
      candidate,
    );
    expectFailed(
      crossResult,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expect(crossResult.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(crossResult.terminalResults).toEqual([]);
    const crossMessages = steeringSent(crossResult);
    expect(crossMessages).toHaveLength(2);
    for (const message of crossMessages) {
      expect(message).toContain("Host ledger: A2:1 axes=A2 severity=P1 blocking=true.");
      expect(message).not.toMatch(/A2:1 axes=A2 severity=P1 blocking=true (?:ADD\b|REPLACE findings\[\d+\])/);
      expect(message).not.toContain("A6");
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 restoration steering: restore the confirmed site without unrelated changes and derive the verdict",
  async () => {
    const candidate = movedSiteNewCandidate();
    const unrelated = movedSiteLibFinding("A2", { title: "Existing library trim", severity: "P2", blocking: false });
    const restored = analysis([candidate]);
    const result = await runMovedSiteRestoration(analysis([candidate, unrelated]), restored);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    const [request, correction] = steeringSent(result);
    expect(request).toContain("A6:1");
    expect(correction).not.toMatch(
      /(?:restore|keep|retain|return to)[^.]*\b(?:(?:earlier|previous|original) verdict|APPROVED)\b/i,
    );
    expect(correction).toMatch(/\brestore\b[^.]*\bconfirmed\b/i);
    expect(correction).toMatch(/\b(?:requested|A6:1)\b/i);
    expect(correction).toMatch(/\b(?:exact|original|same)\b[^.]*\b(?:site|location|citation)\b/i);
    expect(correction).toMatch(/severity/i);
    expect(correction).toMatch(/blocking/i);
    expect(correction).toMatch(/axes/i);
    expect(correction).toMatch(
      /(?:other|remaining|unrelated) findings?[^.]*(?:unchanged|identical)|do not change any other finding/i,
    );
    expect(correction).toMatch(/(?:derive|recompute|recalculate|update)[^.]*verdict/i);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 restoration steering: an unresolved countercheck cannot authorize a return to approval",
  async () => {
    const result = await runMovedSiteRestoration(analysis([movedSiteLibFinding("A6")]), FINAL, "unresolved");
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.terminalResults).toEqual([]);
    expect(result.snapshot.outcome).toBe("error");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }, "adjudication"));
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "confirmed restoration site transfer",
  async () => {
    // Same claim and quote, but the pre-existing site moved in src/lib.ts rather than the confirmed new site.
    const preExisting = analysis([movedSiteLibFinding("A6")]);
    const result = await runMovedSiteRestoration(preExisting, preExisting);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(steeringSent(result)[0]).toContain("A6:1");
    expect(steeringSent(result)[1]).toContain("changed the findings or verdict");
  },
  RUN_TIMEOUT,
);

function expectSecondSteeringRestorationMismatch(messages: readonly string[], entry: string): string {
  expect(messages).toHaveLength(2);
  expect(messages[0]).not.toContain("Restoration mismatch:");
  const feedback = messages[1]!.match(/Restoration mismatch:[^.]*\./)?.[0];
  expect(feedback).toBe(`Restoration mismatch: ${entry}.`);
  return feedback!;
}

test.concurrent(
  "restoration mismatch feedback: confirmed site transfer reports A6:1=site on the second steering",
  async () => {
    const preExisting = analysis([movedSiteLibFinding("A6")]);
    const result = await runMovedSiteRestoration(preExisting, preExisting);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expectUnappliedDetail(result, ["site"]);
    expectSecondSteeringRestorationMismatch(steeringSent(result), "A6:1=site");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "restoration mismatch feedback: same-root overmerge reports A2:1=axes on the second steering",
  async () => {
    const result = await runLedgerAxesRestoration([ledgerOvermerged, ledgerOvermerged]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expectUnappliedDetail(result, ["axes"]);
    expectSecondSteeringRestorationMismatch(steeringSent(result), "A2:1=axes");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 mismatch ownership: overmerge with a lone-surrogate causalPath reports A2:1=axes and a valid A2 retry succeeds",
  async () => {
    const surrogateOvermerged: Finding = {
      ...ledgerCandidate,
      axes: ["A2", "A6"],
      attribution: {
        ...ledgerCandidate.attribution,
        causalPath: `${ledgerCandidate.attribution.causalPath}${String.fromCharCode(0xd800)}`,
      },
    };
    const result = await runLedgerAxesRestoration([analysis([surrogateOvermerged]), ledgerRestored]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(ledgerRestored));
    expect(result.terminalResults).toEqual([result.resolve(ledgerRestored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expectNoAdjudicationReceipt(result);
    expectSecondSteeringRestorationMismatch(steeringSent(result), "A2:1=axes");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "restoration mismatch feedback: same-identity disposition mismatch reports A2:1=disposition on the second steering",
  async () => {
    const downgraded = analysis([{ ...ledgerCandidate, severity: "P2", blocking: false }]);
    const result = await runLedgerAxesRestoration([downgraded, downgraded]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expectUnappliedDetail(result, ["disposition"]);
    expectSecondSteeringRestorationMismatch(steeringSent(result), "A2:1=disposition");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "restoration mismatch feedback: frozen blocked restoration reports A2:1=blocked on the second steering",
  async () => {
    const overmerged: Finding = { ...ledgerCandidate, axes: ["A2", "A6"], severity: "P2", blocking: true };
    const initial = analysis([overmerged]);
    const duplicated = analysis([overmerged, ledgerCandidate]);
    const result = await runLedgerAxesRestoration([duplicated, duplicated], initial);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "blocked");
    expectSecondSteeringRestorationMismatch(steeringSent(result), "A2:1=blocked");
    expect(steeringSent(result)[1]).not.toMatch(
      /A2:1 axes=A2 severity=P1 blocking=true (?:ADD\b|REPLACE findings\[\d+\])/,
    );
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "restoration mismatch feedback: exact duplicate reports A2:1=ambiguous without guessing a new operation",
  async () => {
    const duplicated = analysis([ledgerCandidate, ledgerCandidate]);
    const result = await runLedgerAxesRestoration([duplicated, duplicated]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    const messages = steeringSent(result);
    expectUnappliedDetail(result, ["ambiguous"]);
    const feedback = expectSecondSteeringRestorationMismatch(messages, "A2:1=ambiguous");
    expect(feedback).not.toMatch(/\b(?:ADD|REPLACE)\b|findings\[/i);
    expect(messages[1]).not.toMatch(/findings\[[01]\]/);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "restoration mismatch feedback: partial restoration reports only the missing confirmed key as A6:1=unmatched",
  async () => {
    const counterchecks: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "C1",
                description: "C1",
                assignment: "countercheck A2:1\nReview axis A2. Countercheck.",
                inheritContext: "none",
              },
              {
                id: "C2",
                description: "C2",
                assignment: "countercheck A6:1\nReview axis A6. Countercheck.",
                inheritContext: "none",
              },
            ],
          },
        },
      ],
    };
    const repaired = analysis([ledgerCandidate]);
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: FINAL }, counterchecks, awaitCritics, { text: repaired }, { text: repaired }],
      (axis, toolResults, call, user) => {
        if (axis !== "A2" && axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
        if (user?.includes(`countercheck ${axis}:1`))
          return toolResults.length === 0
            ? submit({
                findings: [],
                coverage: { [axis]: "Scripted countercheck." },
                limitations: [],
                countercheck: {
                  candidate: `${axis}:1`,
                  outcome: "confirmed",
                  evidence: "Inspected the admitted change and cited line.",
                  residualImpact: "The confirmed defect remains reachable.",
                },
              })
            : submitted;
        return toolResults.length === 0
          ? submit({
              findings: [axis === "A2" ? ledgerCandidate : movedSiteNewCandidate()],
              coverage: { [axis]: "Scripted." },
              limitations: [],
            })
          : submitted;
      },
      undefined,
      undefined,
      { fixtureFiles: MOVED_SITE_TRANSFER_FIXTURE },
    );
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(8);
    const messages = steeringSent(result);
    expectUnappliedDetail(result, ["unmatched"]);
    expectSecondSteeringRestorationMismatch(messages, "A6:1=unmatched");
    expect(messages[1]).not.toMatch(/A2:1=(?:site|axes|disposition|blocked|ambiguous|unmatched)\b/);
  },
  RUN_TIMEOUT,
);

// Two or three same-claim candidates with the same axis at separate sites.
// The coordinator confirms all except `refuted` before restoring the frozen result.
function runMismatchOwnershipRestoration(
  repair: string,
  fixtureFiles: NonNullable<RunOptions["fixtureFiles"]> = MOVED_SITE_TRANSFER_FIXTURE,
  thirdCandidate?: Finding,
  refuted: readonly string[] = [],
) {
  const first = movedSiteNewCandidate();
  const second = movedSiteLibFinding("A6");
  const candidates = thirdCandidate === undefined ? [first, second] : [first, second, thirdCandidate];
  const counterchecks: Turn = {
    tools: [
      {
        name: "task",
        arguments: {
          agent: "critic",
          tasks: candidates.map((_, index) => ({
            id: `C${index + 1}`,
            description: `C${index + 1}`,
            assignment: `countercheck A6:${index + 1}\nReview axis A6. Countercheck.`,
            inheritContext: "none",
          })),
        },
      },
    ],
  };
  return runRealReview(
    [initialTask, awaitCritics, { text: FINAL }, counterchecks, awaitCritics, { text: repair }, { text: repair }],
    (axis, toolResults, call, user) => {
      if (axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
      if (user?.includes("countercheck A6:")) {
        const candidate = /countercheck (A6:[1-9][0-9]*)/.exec(user)![1]!;
        const outcome = refuted.includes(candidate) ? "refuted" : "confirmed";
        return toolResults.length === 0
          ? submit({
              findings: [],
              coverage: { A6: "Scripted countercheck." },
              limitations: [],
              countercheck: {
                candidate,
                outcome,
                evidence: "Inspected the admitted change and cited line.",
                residualImpact:
                  outcome === "confirmed"
                    ? "The confirmed defect remains reachable."
                    : "The reported defect could not be established at the cited site.",
              },
            })
          : submitted;
      }
      return toolResults.length === 0
        ? submit({ findings: candidates, coverage: { A6: "Scripted." }, limitations: [] })
        : submitted;
    },
    undefined,
    undefined,
    { fixtureFiles },
  );
}

test.concurrent(
  "#461 detail: report only the final failed correction, not the first axes mismatch",
  async () => {
    const downgraded = analysis([{ ...ledgerCandidate, severity: "P2", blocking: false }]);
    const result = await runLedgerAxesRestoration([ledgerOvermerged, downgraded]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectSecondSteeringRestorationMismatch(steeringSent(result), "A2:1=axes");
    expectRestorationReceipt(result, "unapplied");
    expectUnappliedDetail(result, ["disposition"]);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#461 detail: combine a downgraded confirmed candidate and a missing one without exposing their keys",
  async () => {
    const downgraded = analysis([{ ...movedSiteNewCandidate(), severity: "P2", blocking: false }]);
    const result = await runMismatchOwnershipRestoration(downgraded);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expectUnappliedDetail(result, ["disposition", "unmatched"]);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 mismatch ownership: restoring only the first same-claim separate-site candidate reports the omitted key as A6:2=unmatched",
  async () => {
    const result = await runMismatchOwnershipRestoration(analysis([movedSiteNewCandidate()]));
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(8);
    const messages = steeringSent(result);
    expectSecondSteeringRestorationMismatch(messages, "A6:2=unmatched");
    expect(messages[1]).not.toMatch(/A6:1=(?:site|axes|disposition|blocked|ambiguous|unmatched)\b/);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 mismatch ownership: exact-site axes overmerge for the confirmed candidate reports only A6:1=axes after A6:2 is refuted",
  async () => {
    const overmerged: Finding = { ...movedSiteNewCandidate(), axes: ["A2", "A6"] };
    const result = await runMismatchOwnershipRestoration(
      analysis([overmerged]),
      MOVED_SITE_TRANSFER_FIXTURE,
      undefined,
      ["A6:2"],
    );
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(8);
    const messages = steeringSent(result);
    expectSecondSteeringRestorationMismatch(messages, "A6:1=axes");
    expect(messages[1]).not.toMatch(/A6:2=(?:site|axes|disposition|blocked|ambiguous|unmatched)\b/);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 mismatch ownership: one third-site finding shared by both confirmed candidates reports both keys as ambiguous",
  async () => {
    const thirdSitePath = "src/third.ts";
    const thirdSite: Finding = {
      ...movedSiteNewCandidate(),
      evidence: { revision: "head", path: thirdSitePath, startLine: 2, endLine: 2, quote: MOVED_SITE_QUOTE },
      attribution: {
        trigger: "A caller invokes read with null.",
        before: `${thirdSitePath} did not contain read before this change.`,
        after: `${thirdSitePath} adds an unguarded trim of a nullable value.`,
        causalPath: "The added trim dereferences the nullable input.",
        anchors: [{ revision: "head", path: thirdSitePath, startLine: 2, endLine: 2, quote: MOVED_SITE_QUOTE }],
      },
    };
    const result = await runMismatchOwnershipRestoration(analysis([thirdSite]), {
      ...MOVED_SITE_TRANSFER_FIXTURE,
      head: { ...MOVED_SITE_TRANSFER_FIXTURE.head, [thirdSitePath]: MOVED_SITE_NEW },
    });
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(8);
    const messages = steeringSent(result);
    expectSecondSteeringRestorationMismatch(messages, "A6:1=ambiguous; A6:2=ambiguous");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 mismatch ownership: restoring two of three same-claim separate-site candidates reports only A6:3=unmatched",
  async () => {
    const thirdSitePath = "src/third.ts";
    const thirdSite: Finding = {
      ...movedSiteNewCandidate(),
      evidence: { revision: "head", path: thirdSitePath, startLine: 2, endLine: 2, quote: MOVED_SITE_QUOTE },
      attribution: {
        trigger: "A caller invokes read with null.",
        before: `${thirdSitePath} did not contain read before this change.`,
        after: `${thirdSitePath} adds an unguarded trim of a nullable value.`,
        causalPath: "The added trim dereferences the nullable input.",
        anchors: [{ revision: "head", path: thirdSitePath, startLine: 2, endLine: 2, quote: MOVED_SITE_QUOTE }],
      },
    };
    const result = await runMismatchOwnershipRestoration(
      analysis([movedSiteNewCandidate(), movedSiteLibFinding("A6")]),
      {
        ...MOVED_SITE_TRANSFER_FIXTURE,
        head: { ...MOVED_SITE_TRANSFER_FIXTURE.head, [thirdSitePath]: MOVED_SITE_NEW },
      },
      thirdSite,
    );
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(9);
    const messages = steeringSent(result);
    expectSecondSteeringRestorationMismatch(messages, "A6:3=unmatched");
    expect(messages[1]).not.toMatch(/A6:[12]=(?:site|axes|disposition|blocked|ambiguous|unmatched)\b/);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 mismatch ownership: omitting a same-site P2 downgraded REPLACE while preserving a same-claim finding at another site reports A6:1=unmatched",
  async () => {
    const candidate = movedSiteNewCandidate();
    const downgraded: Finding = { ...candidate, severity: "P2", blocking: false };
    const preservedAtOtherSite = movedSiteLibFinding("A6");
    const initial = analysis([downgraded, preservedAtOtherSite]);
    const preservedOnly = analysis([preservedAtOtherSite]);
    const countercheckTask: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "C1",
                description: "C1",
                assignment: "countercheck A6:1\nReview axis A6. Countercheck.",
                inheritContext: "none",
              },
            ],
          },
        },
      ],
    };
    const result = await runRealReview(
      [
        initialTask,
        awaitCritics,
        { text: initial },
        countercheckTask,
        awaitCritics,
        { text: preservedOnly },
        { text: preservedOnly },
      ],
      (axis, toolResults, call, user) => {
        if (axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
        if (user?.includes("countercheck A6:1"))
          return toolResults.length === 0
            ? submit({
                findings: [],
                coverage: { "A6:1": "Counterchecked A6:1" },
                limitations: [],
                countercheck: {
                  candidate: "A6:1",
                  outcome: "confirmed",
                  evidence: "Inspected the newly added trim path.",
                  residualImpact: "The newly added unguarded trim remains reachable.",
                },
              })
            : submitted;
        return toolResults.length === 0
          ? submit({ findings: [candidate], coverage: { A6: "Scripted." }, limitations: [] })
          : submitted;
      },
      undefined,
      undefined,
      { fixtureFiles: MOVED_SITE_TRANSFER_FIXTURE },
    );
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    const messages = steeringSent(result);
    expect(messages[0]).toContain("A6:1 axes=A6 severity=P1 blocking=true REPLACE findings[0]");
    expect(messages[0]).not.toMatch(/A6:1 axes=A6 severity=P1 blocking=true ADD\b/);
    expectSecondSteeringRestorationMismatch(messages, "A6:1=unmatched");
    expect(messages[1]).not.toMatch(/A6:1=(?:site|axes|disposition|blocked|ambiguous)\b/);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "original site after downgrade",
  async () => {
    // A is the original P1 blocking candidate at the newly added site.
    const candidate = movedSiteNewCandidate();
    // B corrects the citation to a valid pre-existing site and downgrades the candidate to P2.
    const downgraded = movedSiteLibFinding("A6", { severity: "P2", blocking: false });
    const restored = analysis([candidate]);
    const countercheckTask: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "C1",
                description: "C1",
                assignment: "countercheck A6:1\nReview axis A6. Countercheck.",
                inheritContext: "none",
              },
            ],
          },
        },
      ],
    };
    const result = await runRealReview(
      [
        initialTask,
        awaitCritics,
        { text: analysis([downgraded]) },
        countercheckTask,
        awaitCritics,
        { text: restored },
        final,
      ],
      (axis, toolResults, call, user) => {
        if (axis !== "A6") return yieldingCritic(axis, toolResults, call, user);
        if (user?.includes("countercheck A6:1"))
          return toolResults.length === 0
            ? submit({
                findings: [],
                coverage: { "A6:1": "Counterchecked A6:1" },
                limitations: [],
                countercheck: {
                  candidate: "A6:1",
                  outcome: "confirmed",
                  evidence: "Inspected the newly added trim path.",
                  residualImpact: "The newly added unguarded trim remains reachable.",
                },
              })
            : submitted;
        return toolResults.length === 0
          ? submit({ findings: [candidate], coverage: { A6: "Scripted." }, limitations: [] })
          : submitted;
      },
      undefined,
      undefined,
      { fixtureFiles: MOVED_SITE_TRANSFER_FIXTURE },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1 }));
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 frozen request: confirmed restoration keeps REPLACE findings[1] after a disallowed addition",
  async () => {
    const otherSitePath = "src/other.ts";
    const otherSiteHead = [
      "export function subtract(a: number, b: number) {",
      "  return a - b;",
      "}",
      "export function unrelated(): number {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    const downgradedAtOtherSite: Finding = {
      ...ledgerCandidate,
      severity: "P2",
      blocking: false,
      evidence: { revision: "head", path: otherSitePath, startLine: 2, endLine: 2, quote: "  return a - b;" },
      attribution: {
        ...ledgerCandidate.attribution,
        anchors: [{ revision: "head", path: otherSitePath, startLine: 2, endLine: 2, quote: "  return a - b;" }],
      },
    };
    const sameTitleOnly = finding("  return 1;", {
      severity: "P2",
      blocking: false,
      axes: ["A4"],
      title: ledgerCandidate.title,
      explanation: "An unrelated observation shares only the title.",
      action: "Leave the unrelated observation unchanged.",
      evidence: { revision: "head", path: otherSitePath, startLine: 5, endLine: 5, quote: "  return 1;" },
      attribution: {
        trigger: "A caller invokes unrelated expecting a constant result.",
        before: "The helper did not exist before this change.",
        after: "The added helper returns one.",
        causalPath: "The added helper returns a constant value.",
        anchors: [{ revision: "head", path: otherSitePath, startLine: 5, endLine: 5, quote: "  return 1;" }],
      },
    });
    const initial = analysis([sameTitleOnly, downgradedAtOtherSite]);
    const disallowedAddition = finding("  return a - b;", {
      severity: "P2",
      blocking: false,
      axes: ["A5"],
      title: "Disallowed added finding",
      explanation: "This addition is not authorized by the restoration plan.",
      action: "Do not add this finding.",
    });
    const disallowed = analysis([disallowedAddition, sameTitleOnly, ledgerCandidate]);
    const restored = analysis([sameTitleOnly, ledgerCandidate]);
    const result = await runLedgerAxesRestoration([disallowed, restored], initial, {
      fixtureFiles: { head: { [otherSitePath]: otherSiteHead } },
    });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expectNoAdjudicationReceipt(result);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expectRestorePlan(result, "REPLACE findings[1]");
    const initialFindings = (JSON.parse(result.resolve(initial)) as { findings: Finding[] }).findings;
    expect(initialFindings).toEqual([sameTitleOnly, downgradedAtOtherSite]);
    const handoff = JSON.parse(result.terminalResults[0]!) as { findings: Finding[] };
    expect(handoff.findings).toEqual([sameTitleOnly, ledgerCandidate]);
    expect(handoff.findings[0]).toEqual(sameTitleOnly);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 frozen request: mixed ADD, REPLACE and refuted counterchecks restore only confirmed findings",
  async () => {
    const otherSitePath = "src/other.ts";
    const otherSiteHead = [
      "export function refuted(value: number) {",
      "  return value + 1;",
      "}",
      "export function untouched(value: number) {",
      "  return value - 1;",
      "}",
      "",
    ].join("\n");
    const unrelatedWitness = finding("  return value - 1;", {
      severity: "P2",
      blocking: false,
      axes: ["A1"],
      title: "Unrelated witness stays unchanged",
      explanation: "The unrelated observation is preserved through restoration.",
      action: "Leave the unrelated observation unchanged.",
      evidence: { revision: "head", path: otherSitePath, startLine: 5, endLine: 5, quote: "  return value - 1;" },
      attribution: {
        trigger: "A caller invokes untouched with a number.",
        before: "The helper did not exist before this change.",
        after: "The added helper returns value - 1.",
        causalPath: "The added helper returns a decrement.",
        anchors: [{ revision: "head", path: otherSitePath, startLine: 5, endLine: 5, quote: "  return value - 1;" }],
      },
    });
    const restoredA6 = movedSiteNewCandidate();
    const downgradedA6: Finding = { ...restoredA6, severity: "P2", blocking: false };
    const refutedCandidate = finding("  return value + 1;", {
      severity: "P1",
      blocking: true,
      axes: ["A4"],
      title: "Refuted candidate remains omitted",
      explanation: "The added helper adds one.",
      action: "Return the original value.",
      evidence: { revision: "head", path: otherSitePath, startLine: 2, endLine: 2, quote: "  return value + 1;" },
      attribution: {
        trigger: "A caller invokes refuted with a number.",
        before: "The helper did not exist before this change.",
        after: "The added helper returns value + 1.",
        causalPath: "The added helper adds one.",
        anchors: [{ revision: "head", path: otherSitePath, startLine: 2, endLine: 2, quote: "  return value + 1;" }],
      },
    });
    const initial = analysis([unrelatedWitness, downgradedA6]);
    const corrected = analysis([unrelatedWitness, restoredA6, ledgerCandidate]);
    const countercheck = (candidate: string, axis: Axis, outcome: "confirmed" | "refuted") =>
      submit({
        findings: [],
        coverage: { [axis]: "Scripted countercheck." },
        limitations: [],
        countercheck: {
          candidate,
          outcome,
          evidence: "Inspected the admitted change and cited line.",
          residualImpact:
            outcome === "confirmed"
              ? "The confirmed defect remains reachable."
              : "The cited added helper does not introduce the claimed failure.",
        },
      });
    const counterchecks: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id: "C1",
                description: "C1",
                assignment: "countercheck A2:1\nReview axis A2. Countercheck.",
                inheritContext: "none",
              },
              {
                id: "C2",
                description: "C2",
                assignment: "countercheck A6:1\nReview axis A6. Countercheck.",
                inheritContext: "none",
              },
              {
                id: "C3",
                description: "C3",
                assignment: "countercheck A4:1\nReview axis A4. Countercheck.",
                inheritContext: "none",
              },
            ],
          },
        },
      ],
    };
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: initial }, counterchecks, awaitCritics, { text: corrected }],
      (axis, toolResults, call, user) => {
        if (axis === "A2") {
          if (user?.includes("countercheck A2:1"))
            return toolResults.length === 0 ? countercheck("A2:1", axis, "confirmed") : submitted;
          return toolResults.length === 0
            ? submit({ findings: [ledgerCandidate], coverage: { A2: "Scripted." }, limitations: [] })
            : submitted;
        }
        if (axis === "A6") {
          if (user?.includes("countercheck A6:1"))
            return toolResults.length === 0 ? countercheck("A6:1", axis, "confirmed") : submitted;
          return toolResults.length === 0
            ? submit({ findings: [restoredA6], coverage: { A6: "Scripted." }, limitations: [] })
            : submitted;
        }
        if (axis === "A4") {
          if (user?.includes("countercheck A4:1"))
            return toolResults.length === 0 ? countercheck("A4:1", axis, "refuted") : submitted;
          return toolResults.length === 0
            ? submit({ findings: [refutedCandidate], coverage: { A4: "Scripted." }, limitations: [] })
            : submitted;
        }
        return yieldingCritic(axis, toolResults, call, user);
      },
      undefined,
      undefined,
      {
        fixtureFiles: {
          ...MOVED_SITE_TRANSFER_FIXTURE,
          head: { ...MOVED_SITE_TRANSFER_FIXTURE.head, [otherSitePath]: otherSiteHead },
        },
      },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(corrected));
    expect(result.terminalResults).toEqual([result.resolve(corrected)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expectNoAdjudicationReceipt(result);
    expect(result.requests.filter((request) => request.critic)).toHaveLength(9);
    const [request] = steeringSent(result);
    expect(request).toContain("A2:1 axes=A2 severity=P1 blocking=true ADD");
    expect(request).toContain("A6:1 axes=A6 severity=P1 blocking=true REPLACE findings[1]");
    expect(request).toContain("A4:1 axes=A4 severity=P1 blocking=true ADD");
    const initialFindings = (JSON.parse(result.resolve(initial)) as { findings: Finding[] }).findings;
    expect(initialFindings).toEqual([unrelatedWitness, downgradedA6]);
    const handoff = JSON.parse(result.terminalResults[0]!) as { findings: Finding[]; verdict: string };
    expect(handoff.findings).toEqual([unrelatedWitness, restoredA6, ledgerCandidate]);
    expect(handoff.findings).toContainEqual(unrelatedWitness);
    expect(handoff.findings.some((entry) => entry.title === refutedCandidate.title)).toBe(false);
    expect(result.stdout).not.toContain(refutedCandidate.title);
    expect(handoff.verdict).toBe("CHANGES_REQUESTED");
  },
  RUN_TIMEOUT,
);

// #442 owned collision: A, B and C are distinct consequential claims at one
// citation. Only A and B are exactly retained, so C needs an independent check.
function ownedCollisionFinding(title: string, explanation: string, action: string): Finding {
  return finding("  return a - b;", { title, explanation, action });
}
function ownedCollisionCountercheck(outcome: "confirmed" | "refuted"): Turn {
  return submit({
    findings: [],
    coverage: { A2: "Scripted countercheck." },
    limitations: [],
    countercheck: {
      candidate: "A2:3",
      outcome,
      evidence: "Inspected the shared citation independently.",
      residualImpact:
        outcome === "confirmed"
          ? "The third distinct defect remains reachable."
          : "The third distinct defect could not be established at the shared citation.",
    },
  });
}
async function runOwnedCollisionReview(
  outcome: "confirmed" | "refuted",
  tail: (results: { readonly omitted: string; readonly restored: string }) => readonly Turn[],
) {
  const candidateA = ownedCollisionFinding(
    "add returns a difference for candidate A",
    "Candidate A reports that the function named add subtracts its second operand.",
    "Add both operands for candidate A.",
  );
  const candidateB = ownedCollisionFinding(
    "operand sign flips for candidate B",
    "Candidate B reports a distinct subtraction defect at the same citation.",
    "Restore the original operand for candidate B.",
  );
  const candidateC = ownedCollisionFinding(
    "negative operand raises the result for candidate C",
    "Candidate C reports another distinct subtraction defect at the same citation.",
    "Apply the signed adjustment directly for candidate C.",
  );
  const omitted = analysis([candidateA, candidateB]);
  const restored = analysis([candidateA, candidateB, candidateC]);
  const countercheckTask: Turn = {
    tools: [
      {
        name: "task",
        arguments: {
          agent: "critic",
          tasks: [
            {
              id: "C3",
              description: "C3",
              assignment: "countercheck A2:3\nReview axis A2. Countercheck.",
              inheritContext: "none",
            },
          ],
        },
      },
    ],
  };
  const result = await runRealReview(
    [initialTask, awaitCritics, { text: omitted }, countercheckTask, awaitCritics, ...tail({ omitted, restored })],
    (axis, toolResults, call, user) => {
      if (axis !== "A2") return yieldingCritic(axis, toolResults, call, user);
      if (user?.includes("countercheck A2:3"))
        return toolResults.length === 0 ? ownedCollisionCountercheck(outcome) : submitted;
      return toolResults.length === 0
        ? submit({
            findings: [candidateA, candidateB, candidateC],
            coverage: { A2: "Scripted." },
            limitations: [],
          })
        : submitted;
    },
  );
  return { result, candidateA, candidateB, candidateC, omitted, restored };
}
function expectOwnedCollisionCountercheckRequest(result: RealReview): void {
  const critics = result.requests.filter((request) => request.critic);
  expect(critics).toHaveLength(7);
  expect(critics.filter((request) => request.axis === "A2")).toHaveLength(2);
  const checks = critics.filter((request) => request.users.some((user) => user.includes("countercheck A2:3")));
  expect(checks).toHaveLength(1);
  expect(checks[0]!.axis).toBe("A2");
  expect(checks[0]!.users.join("\n")).toContain("Review axis A2.");
  expectNoInheritedContext(checks[0]!);
}
function expectOwnedCollisionAddLedger(messages: readonly string[], index: number): void {
  expect(messages[index]).toContain("A2:3 axes=A2 severity=P1 blocking=true ADD");
  expect(messages[index]).not.toMatch(/A2:3 axes=A2 severity=P1 blocking=true REPLACE findings/);
}

test.concurrent(
  "#442 owned collision: a refuted omitted citation-collision candidate keeps the two exact owners unchanged",
  async () => {
    const { result, candidateA, candidateB, candidateC, omitted } = await runOwnedCollisionReview(
      "refuted",
      ({ omitted: initial }) => [{ text: initial }],
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(omitted));
    expect(result.terminalResults).toEqual([result.resolve(omitted)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expectNoAdjudicationReceipt(result);
    expect(result.snapshot.preview).toBeUndefined();
    expectOwnedCollisionCountercheckRequest(result);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/Host ledger: A2:3 axes=A2 severity=P1 blocking=true ADD\./);
    expect(messages[0]).not.toContain("A2:1 axes=");
    expect(messages[0]).not.toContain("A2:2 axes=");
    expect(messages[0]).not.toContain("Restoration mismatch:");
    const handoff = JSON.parse(result.terminalResults[0]!) as { findings: Finding[]; verdict: string };
    expect(handoff.findings).toEqual([candidateA, candidateB]);
    expect(handoff.verdict).toBe("CHANGES_REQUESTED");
    expect(result.stdout).not.toContain(candidateC.title);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 owned collision: a confirmed omitted citation-collision candidate fails when it is not restored",
  async () => {
    const { result } = await runOwnedCollisionReview("confirmed", ({ omitted }) => [
      { text: omitted },
      { text: omitted },
    ]);
    expectFailed(
      result,
      "Review analysis repair changed its findings or verdict",
      steered({ adjudication: 1, substance: 1 }, "substance"),
    );
    expectRestorationReceipt(result, "unapplied");
    expectUnappliedDetail(result, ["unmatched"]);
    expectOwnedCollisionCountercheckRequest(result);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(2);
    expect(messages[0]).not.toContain("Restoration mismatch:");
    expect(messages[0]).toMatch(/Host ledger: A2:3 axes=A2 severity=P1 blocking=true ADD\./);
    expect(messages[0]).not.toContain("A2:1 axes=");
    expect(messages[0]).not.toContain("A2:2 axes=");
    expectSecondSteeringRestorationMismatch(messages, "A2:3=unmatched");
    expectOwnedCollisionAddLedger(messages, 1);
    expect(messages[1]).not.toContain("A2:1 axes=");
    expect(messages[1]).not.toContain("A2:2 axes=");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#442 owned collision: a confirmed omitted citation-collision candidate succeeds after exact ADD",
  async () => {
    const { result, candidateA, candidateB, candidateC, restored } = await runOwnedCollisionReview(
      "confirmed",
      ({ omitted, restored: repaired }) => [{ text: omitted }, { text: repaired }],
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(restored));
    expect(result.terminalResults).toEqual([result.resolve(restored)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ adjudication: 1, substance: 1 }));
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expectNoAdjudicationReceipt(result);
    expectOwnedCollisionCountercheckRequest(result);
    const messages = steeringSent(result);
    expect(messages).toHaveLength(2);
    expect(messages[0]).not.toContain("Restoration mismatch:");
    expect(messages[0]).toMatch(/Host ledger: A2:3 axes=A2 severity=P1 blocking=true ADD\./);
    expect(messages[0]).not.toContain("A2:1 axes=");
    expect(messages[0]).not.toContain("A2:2 axes=");
    expectSecondSteeringRestorationMismatch(messages, "A2:3=unmatched");
    expectOwnedCollisionAddLedger(messages, 1);
    const handoff = JSON.parse(result.terminalResults[0]!) as { findings: Finding[]; verdict: string };
    expect(handoff.findings.slice(0, 2)).toEqual([candidateA, candidateB]);
    expect(handoff.findings).toEqual([candidateA, candidateB, candidateC]);
    expect(handoff.verdict).toBe("CHANGES_REQUESTED");
  },
  RUN_TIMEOUT,
);

// #442 preview: a read-only coordinator check of a draft findings array against
// the candidate ledger. Both draft findings share only the sole A2 candidate's
// citation, and neither is an exact draft finding owning that collision.
const previewDraft = [
  finding("  return a - b;", {
    title: "draft reports a first defect at the shared citation",
    explanation: "The draft reports one distinct defect at the shared citation.",
    action: "Fix the first draft defect.",
  }),
  finding("  return a - b;", {
    title: "draft reports a second defect at the shared citation",
    explanation: "The draft reports another distinct defect at the shared citation.",
    action: "Fix the second draft defect.",
  }),
];
const previewCall: Turn = {
  tools: [{ name: "review_preview", arguments: { findingsJson: JSON.stringify(previewDraft) } }],
};
const previewRetainedCall: Turn = {
  tools: [{ name: "review_preview", arguments: { findingsJson: JSON.stringify([ledgerCandidate]) } }],
};
const previewMissingArgumentsCall: Turn = {
  tools: [{ name: "review_preview", arguments: {} }],
};
const previewThirdCall: Turn = {
  tools: [
    {
      name: "review_preview",
      arguments: {
        findingsJson: JSON.stringify([
          finding("  return a - b;", {
            title: "draft reports a third defect at the shared citation",
            explanation: "The third valid draft reports another distinct defect at the shared citation.",
            action: "Fix the third draft defect.",
          }),
        ]),
      },
    },
  ],
};

// The completions protocol preserves non-consecutive duplicate tool call ids
// (A/B/A) as separate blocks. One turn carries a rejected first A, a valid
// non-conflicting B, and a valid conflicting second A so a missing conflict
// tally can be attributed only after all three real results are visible.
const previewDuplicateIdCall: Turn = {
  tools: [
    { id: "call_preview_a", name: "review_preview", arguments: {} },
    {
      id: "call_preview_b",
      name: "review_preview",
      arguments: { findingsJson: JSON.stringify([ledgerCandidate]) },
    },
    {
      id: "call_preview_a",
      name: "review_preview",
      arguments: { findingsJson: JSON.stringify(previewDraft) },
    },
  ],
};

function previewCritic(hold: ReturnType<typeof safetyHold>): Critic {
  return async (axis, toolResults) => {
    if (axis === "A5") await hold.wait();
    if (toolResults.length > 0) return submitted;
    return submit({
      findings: axis === "A2" ? [ledgerCandidate] : [],
      coverage: { [axis]: "Scripted." },
      limitations: [],
    });
  };
}

async function runPreviewReview(
  finalText: string,
  protocol: Protocol,
  preview: Turn = previewCall,
  options: Pick<RunOptions, "fixtureFiles"> = {},
) {
  const hold = safetyHold();
  try {
    return await runRealReview(
      [initialTask, awaitCritics, preview, { text: finalText }],
      previewCritic(hold),
      (requests) => {
        if (requests.some((request) => !request.critic && request.toolResults.length === 1)) hold.release();
        return false;
      },
      undefined,
      { protocol, ...options },
    );
  } finally {
    hold.release();
  }
}

// The checkout's `.cursor/settings.json` is merged into the project settings
// layer, where repeatToolDescriptions makes the SDK render each tool as a
// `<tool>` block in the coordinator system prompt.
const REPEATED_TOOL_DESCRIPTIONS_SETTINGS = '{"repeatToolDescriptions": true}\n';
const REPEATED_TOOL_DESCRIPTIONS_FIXTURE: NonNullable<RunOptions["fixtureFiles"]> = {
  base: { ".cursor/settings.json": REPEATED_TOOL_DESCRIPTIONS_SETTINGS },
};

function expectPreviewDiagnostics(
  result: RealReview,
  expected: { readonly attempted: boolean; readonly rejected: boolean; readonly conflictReturned: boolean },
): void {
  expect(result.snapshot.preview).toEqual(expected);
}

/** Only the post-cohort coordinator advertises the read-only preview tool. */
function expectPreviewAvailability(result: RealReview) {
  const coordinator = result.requests.filter((request) => !request.critic);
  expect(coordinator).toHaveLength(4);
  expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2, 3]);
  for (const request of result.requests) {
    const lateCoordinator = !request.critic && coordinator.indexOf(request) >= 2;
    if (lateCoordinator) expect(request.tools).toContain("review_preview");
    else {
      expect(request.tools).not.toContain("review_preview");
      expect(request.system).not.toContain("review_preview");
    }
  }
  return coordinator;
}

function expectPreviewAdvertising(result: RealReview) {
  const coordinator = expectPreviewAvailability(result);
  const previewResponse = coordinator[3]!.toolResults.at(-1) ?? "";
  expect(previewResponse).toContain("Review preview only; final validation required.");
  expect(previewResponse).toContain("A2:1 conflict=citationOnly");
  expect(previewResponse).not.toContain("return a - b");
  return coordinator;
}

// #442 mixed preview: the first draft matches both candidate keys while the
// second matches only the citation, so each key reports its zero-based draft
// positions without echoing any draft text.
const previewMixedDraft: Finding[] = [
  finding("  return a - b;", {
    title: "Add subtracts",
    explanation: "Mixed preview first draft explanation marker.",
    action: "Apply the first mixed preview action marker.",
  }),
  finding("  return a - b;", {
    title: "Mixed preview second draft title marker",
    explanation: "Mixed preview second draft explanation marker.",
    action: "Apply the second mixed preview action marker.",
  }),
];
const previewMixedCall: Turn = {
  tools: [{ name: "review_preview", arguments: { findingsJson: JSON.stringify(previewMixedDraft) } }],
};

// #35df2a33: change only the explanation of the original A2:1 candidate in the
// first draft while the second draft shares only its citation. A distinct
// candidate is omitted from the final analysis so the missing-countercheck
// path is independent of the mixed collision.
const previewExplanationDraft: Finding[] = [
  {
    ...ledgerCandidate,
    explanation: "Mixed preview changed explanation marker.",
  },
  previewMixedDraft[1]!,
];
const previewRestoredDraft: Finding[] = [ledgerCandidate, previewMixedDraft[1]!];
const previewExplanationCall: Turn = {
  tools: [{ name: "review_preview", arguments: { findingsJson: JSON.stringify(previewExplanationDraft) } }],
};
const previewRestoredCall: Turn = {
  tools: [{ name: "review_preview", arguments: { findingsJson: JSON.stringify(previewRestoredDraft) } }],
};
const previewSeparateOmittedCandidate = finding("export function add(a: number, b: number) {", {
  title: "Exported signature contradicts the subtraction body",
  explanation: "The declaration promises addition while the body subtracts.",
  action: "Align the declaration with the subtraction contract.",
  evidence: {
    revision: "head",
    path: "src/app.ts",
    startLine: 1,
    endLine: 1,
    quote: "export function add(a: number, b: number) {",
  },
  attribution: {
    trigger: "A caller invokes add expecting both arguments to be combined.",
    before: "The function did not exist before this change.",
    after: "The added declaration and subtraction body disagree.",
    causalPath: "The added function introduces a subtraction contract under an addition name.",
    anchors: [
      {
        revision: "head",
        path: "src/app.ts",
        startLine: 1,
        endLine: 1,
        quote: "export function add(a: number, b: number) {",
      },
    ],
  },
});
const previewMixedMissingForbiddenText = [
  ledgerCandidate.title,
  ledgerCandidate.explanation,
  ledgerCandidate.action,
  previewExplanationDraft[0]!.explanation,
  previewMixedDraft[1]!.title,
  previewMixedDraft[1]!.explanation,
  previewMixedDraft[1]!.action,
  previewSeparateOmittedCandidate.title,
  previewSeparateOmittedCandidate.explanation,
  previewSeparateOmittedCandidate.action,
  "src/app.ts",
  "return a - b",
] as const;
function previewMixedMissingCritic(hold: ReturnType<typeof safetyHold>): Critic {
  return async (axis, toolResults) => {
    if (axis === "A5") await hold.wait();
    if (toolResults.length > 0) return submitted;
    return submit({
      findings: axis === "A2" ? [ledgerCandidate, previewSeparateOmittedCandidate] : [],
      coverage: { [axis]: "Scripted." },
      limitations: [],
    });
  };
}
async function runPreviewMixedMissingReview(finalText: string, protocol: Protocol, preview: Turn) {
  const hold = safetyHold();
  try {
    return await runRealReview(
      [initialTask, awaitCritics, preview, { text: finalText }, { text: finalText }],
      previewMixedMissingCritic(hold),
      (requests) => {
        if (requests.some((request) => !request.critic && request.toolResults.length === 1)) hold.release();
        return false;
      },
      undefined,
      { protocol },
    );
  } finally {
    hold.release();
  }
}

// #442 single synthetic union: the draft takes its title from one independent
// candidate and its citation from another, so neither candidate has an owner
// and both stay on the existing omission/countercheck path.
const previewUnionCandidateA = finding("  return a - b;", {
  axes: ["A1"],
  title: "First independent cause for the union draft",
  explanation: "The first cause reports the subtraction defect.",
  action: "Fix the first independent cause.",
});
const previewUnionCandidateB = finding("export function add(a: number, b: number) {", {
  axes: ["A2"],
  title: "Second independent cause for the union draft",
  explanation: "The second cause reports the changed function contract.",
  action: "Fix the second independent cause.",
  evidence: {
    revision: "head",
    path: "src/app.ts",
    startLine: 1,
    endLine: 1,
    quote: "export function add(a: number, b: number) {",
  },
  attribution: {
    trigger: "A caller invokes add expecting both arguments to be combined.",
    before: "The function returned the sum before this change.",
    after: "The function signature states the subtraction contract after this change.",
    causalPath: "The changed function declaration exposes the subtraction contract.",
    anchors: [
      {
        revision: "head",
        path: "src/app.ts",
        startLine: 1,
        endLine: 1,
        quote: "export function add(a: number, b: number) {",
      },
    ],
  },
});
const previewUnionDraft: Finding = {
  ...previewUnionCandidateB,
  title: previewUnionCandidateA.title,
  explanation: "A single synthetic union draft combines the first and second causes.",
  action: "Resolve both reported causes with one change.",
  axes: ["A1", "A2"],
};
const previewUnionCall: Turn = {
  tools: [{ name: "review_preview", arguments: { findingsJson: JSON.stringify([previewUnionDraft]) } }],
};
const previewUnionAnalysis = analysis([previewUnionDraft]);
const previewUnionCritic: Critic = (axis, toolResults) => {
  if (toolResults.length > 0) return submitted;
  const findings = axis === "A1" ? [previewUnionCandidateA] : axis === "A2" ? [previewUnionCandidateB] : [];
  return submit({ findings, coverage: { [axis]: "Scripted." }, limitations: [] });
};

for (const protocol of ["completions", "codex"] as const) {
  test.concurrent(
    `#442 preview (${protocol}): the coordinator previews an unowned citation collision without source text and the canonical candidate still succeeds`,
    async () => {
      const canonical = analysis([ledgerCandidate]);
      const result = await runPreviewReview(canonical, protocol);
      expectAdmitted(result, 0, null, failures(), steered(), canonical);
      expectNoAdjudicationReceipt(result);
      expectPreviewAdvertising(result);
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: true });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): a single non-conflicting preview records an attempt without rejection or conflict`,
    async () => {
      const canonical = analysis([ledgerCandidate]);
      const result = await runPreviewReview(canonical, protocol, previewRetainedCall);
      expectAdmitted(result, 0, null, failures(), steered(), canonical);
      expectNoAdjudicationReceipt(result);
      const coordinator = expectPreviewAvailability(result);
      const previewResponse = coordinator[3]!.toolResults.at(-1) ?? "";
      expect(previewResponse).toBe(
        ["Review preview only; final validation required.", "A2:1 retained findingIndex=0"].join("\n"),
      );
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: false });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): an unresolved citation collision is still rejected after its preview`,
    async () => {
      const conflicting = analysis(previewDraft);
      const result = await runPreviewReview(conflicting, protocol);
      expectFailed(result, "Review candidate adjudication is incomplete or invalid", steered());
      expect(result.snapshot.adjudication).toEqual({
        overflow: false,
        exact: false,
        logical: false,
        multiKey: true,
        sameTitle: false,
        missing: 0,
        restoration: null,
      });
      expect(result.snapshot.adjudicationDetail).toEqual({ titleOnly: false, citationOnly: true, mixed: false });
      expectPreviewAdvertising(result);
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: true });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): a mixed collision reports zero-based draft key positions without draft text and stays rejected`,
    async () => {
      const conflicting = analysis(previewMixedDraft);
      const result = await runPreviewReview(conflicting, protocol, previewMixedCall);
      expectFailed(result, "Review candidate adjudication is incomplete or invalid", steered());
      expect(result.snapshot.adjudication).toEqual({
        overflow: false,
        exact: false,
        logical: false,
        multiKey: true,
        sameTitle: false,
        missing: 0,
        restoration: null,
      });
      expect(result.snapshot.adjudicationDetail).toEqual({ titleOnly: false, citationOnly: false, mixed: true });
      const coordinator = expectPreviewAvailability(result);
      const previewResponse = coordinator[3]!.toolResults.at(-1) ?? "";
      expect(previewResponse).toBe(
        [
          "Review preview only; final validation required.",
          "A2:1 conflict=mixed title=[0] citation=[0,1] diff=0:title,explanation,action;1:title,explanation,action",
        ].join("\n"),
      );
      for (const forbidden of [
        previewMixedDraft[0]!.title,
        previewMixedDraft[0]!.explanation,
        previewMixedDraft[0]!.action,
        previewMixedDraft[1]!.title,
        previewMixedDraft[1]!.explanation,
        previewMixedDraft[1]!.action,
        "src/app.ts",
        "return a - b",
      ])
        expect(previewResponse).not.toContain(forbidden);
      expect(previewResponse).not.toContain("add subtracts");
      expect(/[a-f0-9]{64}/i.test(previewResponse)).toBe(false);
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: true });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): changing only the original explanation with a shared citation and a separate omission rejects in zero steering turns`,
    async () => {
      const conflicting = analysis(previewExplanationDraft);
      const result = await runPreviewMixedMissingReview(conflicting, protocol, previewExplanationCall);
      expectFailed(result, "Review candidate adjudication is incomplete or invalid", steered());
      expect(result.snapshot.adjudication).toEqual({
        overflow: false,
        exact: false,
        logical: false,
        multiKey: true,
        sameTitle: false,
        missing: 1,
        restoration: null,
      });
      expect(result.snapshot.adjudicationDetail).toEqual({ titleOnly: false, citationOnly: false, mixed: true });
      expect(steeringSent(result)).toEqual([]);
      const coordinator = expectPreviewAvailability(result);
      const previewResponse = coordinator[3]!.toolResults.at(-1) ?? "";
      expect(previewResponse).toContain("A2:1 conflict=mixed");
      expect(previewResponse).toContain("title=[0]");
      expect(previewResponse).toContain("citation=[0,1]");
      expect(previewResponse).toContain("A2:2 omitted");
      for (const forbidden of previewMixedMissingForbiddenText) expect(previewResponse).not.toContain(forbidden);
      expect(previewResponse).not.toContain("add subtracts");
      expect(/[a-f0-9]{64}/i.test(previewResponse)).toBe(false);
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: true });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): restoring the original explanation leaves only the omitted candidate countercheck`,
    async () => {
      const restored = analysis(previewRestoredDraft);
      const result = await runPreviewMixedMissingReview(restored, protocol, previewRestoredCall);
      expectFailed(
        result,
        "Review candidate adjudication is incomplete or invalid",
        steered({ adjudication: 1 }, "adjudication"),
      );
      expect(result.snapshot.adjudication).toEqual({
        overflow: false,
        exact: false,
        logical: false,
        multiKey: false,
        sameTitle: false,
        missing: 1,
        restoration: null,
      });
      expect(Object.hasOwn(result.snapshot, "adjudicationDetail")).toBeFalse();
      const coordinator = result.requests.filter((request) => !request.critic);
      expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2, 3, 3]);
      const previewResponse = coordinator[3]!.toolResults.at(-1) ?? "";
      expect(previewResponse).toBe(
        ["Review preview only; final validation required.", "A2:1 retained findingIndex=0", "A2:2 omitted"].join("\n"),
      );
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: false });
      const messages = steeringSent(result);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(
        "Consequential critic candidate(s) A2:2 were dismissed or downgraded without a completed independent countercheck.",
      );
      expect(messages[0]).toContain("Host ledger: A2:2 axes=A2 severity=P1 blocking=true ADD.");
      expect(messages[0]).not.toContain("A2:1");
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): #35df-red identifies the explanation mismatch for draft position 0 without exposing text`,
    async () => {
      const conflicting = analysis(previewExplanationDraft);
      const result = await runPreviewMixedMissingReview(conflicting, protocol, previewExplanationCall);
      expectFailed(result, "Review candidate adjudication is incomplete or invalid", steered());
      expect(result.snapshot.adjudication).toEqual({
        overflow: false,
        exact: false,
        logical: false,
        multiKey: true,
        sameTitle: false,
        missing: 1,
        restoration: null,
      });
      expect(result.snapshot.adjudicationDetail).toEqual({ titleOnly: false, citationOnly: false, mixed: true });
      const coordinator = expectPreviewAvailability(result);
      const previewResponse = coordinator[3]!.toolResults.at(-1) ?? "";
      expect(previewResponse).toContain("A2:2 omitted");
      const conflictLine = previewResponse.split("\n").find((line) => line.startsWith("A2:1 conflict=mixed"));
      expect(conflictLine).toBeDefined();
      // Do not pin the appended syntax: require the field name and position 0
      // in the mismatch information after removing the existing key positions.
      const mismatch = conflictLine!.replace(/title=\[[^\]]*\]/, "").replace(/citation=\[[^\]]*\]/, "");
      expect(mismatch).toContain("explanation");
      expect(mismatch).toMatch(/(?:0[^\n]{0,48}explanation|explanation[^\n]{0,48}0)/);
      for (const forbidden of previewMixedMissingForbiddenText) expect(previewResponse).not.toContain(forbidden);
      expect(previewResponse).not.toContain("add subtracts");
      expect(/[a-f0-9]{64}/i.test(previewResponse)).toBe(false);
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: true });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): a single synthetic union draft is omitted and rejected by required counterchecks, not mixed`,
    async () => {
      const result = await runRealReview(
        [initialTask, awaitCritics, previewUnionCall, { text: previewUnionAnalysis }, { text: previewUnionAnalysis }],
        previewUnionCritic,
        undefined,
        undefined,
        { protocol },
      );
      expectFailed(
        result,
        "Review candidate adjudication is incomplete or invalid",
        steered({ adjudication: 1 }, "adjudication"),
      );
      expect(result.snapshot.adjudication).toEqual({
        overflow: false,
        exact: false,
        logical: false,
        multiKey: false,
        sameTitle: false,
        missing: 2,
        restoration: null,
      });
      expect(Object.hasOwn(result.snapshot, "adjudicationDetail")).toBeFalse();
      const coordinator = result.requests.filter((request) => !request.critic);
      expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2, 3, 3]);
      const previewResponse = coordinator[3]!.toolResults.at(-1) ?? "";
      expect(previewResponse).toBe(
        ["Review preview only; final validation required.", "A1:1 omitted", "A2:1 omitted"].join("\n"),
      );
      for (const forbidden of [
        previewUnionDraft.title,
        previewUnionDraft.explanation,
        previewUnionDraft.action,
        previewUnionCandidateA.title,
        previewUnionCandidateB.title,
        "src/app.ts",
        "return a - b",
        "export function add",
      ])
        expect(previewResponse).not.toContain(forbidden);
      const [message] = steeringSent(result);
      expect(message).toContain(
        "Consequential critic candidate(s) A1:1, A2:1 were dismissed or downgraded without a completed independent countercheck.",
      );
      expect(message).toContain(
        "Host ledger: A1:1 axes=A1 severity=P1 blocking=true ADD; A2:1 axes=A2 severity=P1 blocking=true ADD.",
      );
      expect(message).toContain(
        "Only a refuted countercheck permits dismissal or downgrade; unresolved permits neither dismissal nor restoration.",
      );
      expect(message).not.toContain("mixed");
      expect(message).not.toContain("conflict=");
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: false });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): a late call with an unknown extra argument is refused without leaking argument or source text`,
    async () => {
      const canonical = analysis([ledgerCandidate]);
      const unexpected = `unexpected preview argument ${ledgerCandidate.evidence.quote}`;
      const result = await runPreviewReview(canonical, protocol, {
        tools: [
          {
            name: "review_preview",
            arguments: {
              findingsJson: JSON.stringify([ledgerCandidate]),
              unexpected,
            },
          },
        ],
      });
      expectAdmitted(result, 0, null, failures(), steered(), canonical);
      expectNoAdjudicationReceipt(result);
      const coordinator = expectPreviewAvailability(result);
      const previewResponse = coordinator[3]!.toolResults.at(-1) ?? "";
      expect(previewResponse).toBe("Review preview unavailable.");
      expect(previewResponse).not.toContain(ledgerCandidate.evidence.quote);
      expect(previewResponse).not.toContain(unexpected);
      expectPreviewDiagnostics(result, { attempted: true, rejected: true, conflictReturned: false });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): an empty call is rejected by SDK required-argument validation and counted once without changing the final judgment`,
    async () => {
      const canonical = analysis([ledgerCandidate]);
      const result = await runPreviewReview(canonical, protocol, previewMissingArgumentsCall);
      expectAdmitted(result, 0, null, failures(), steered(), canonical);
      expectNoAdjudicationReceipt(result);
      const coordinator = expectPreviewAvailability(result);
      const toolResults = coordinator.at(-1)?.toolResults ?? [];
      expect(toolResults).toHaveLength(3);
      const validationResponse = toolResults[2] ?? "";
      expect(validationResponse).toContain('Validation failed for tool "review_preview"');
      expect(validationResponse).toContain("findingsJson");
      expect(validationResponse).toContain("is required");
      expect(validationResponse).not.toContain("Review preview only; final validation required.");
      expect(validationResponse).not.toContain(ledgerCandidate.evidence.quote);
      expectPreviewDiagnostics(result, { attempted: true, rejected: true, conflictReturned: false });
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): the SDK advertises _i and accepts its null omission only for a valid findingsJson request`,
    async () => {
      const canonical = analysis([ledgerCandidate]);
      const unexpected = `unexpected null-intent preview argument ${ledgerCandidate.evidence.quote}`;
      const nullIntentPreview: Turn = {
        tools: [
          {
            name: "review_preview",
            arguments: { _i: null, findingsJson: JSON.stringify(previewDraft) },
          },
        ],
      };
      const nullIntentExtra: Turn = {
        tools: [
          {
            name: "review_preview",
            arguments: {
              _i: null,
              findingsJson: JSON.stringify([ledgerCandidate]),
              unexpected,
            },
          },
        ],
      };
      const hold = safetyHold();
      try {
        const result = await runRealReview(
          [initialTask, awaitCritics, nullIntentPreview, nullIntentExtra, { text: canonical }],
          previewCritic(hold),
          (requests) => {
            if (requests.some((request) => !request.critic && request.toolResults.length === 1)) hold.release();
            return false;
          },
          undefined,
          { protocol, strictToolSchemas: true },
        );
        expectAdmitted(result, 0, null, failures(), steered(), canonical);
        expectNoAdjudicationReceipt(result);
        const coordinator = result.requests.filter((request) => !request.critic);
        expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2, 3, 4]);
        for (const request of result.requests) {
          const lateCoordinator = !request.critic && coordinator.indexOf(request) >= 2;
          expect(request.tools.includes("review_preview")).toBe(lateCoordinator);
          if (!lateCoordinator) {
            expect(request.preview).toBeUndefined();
            continue;
          }
          expect(request.preview?.count).toBe(1);
          expect(request.preview?.intent).toBe(true);
          expect(request.preview?.findingsJson).toBe(true);
          expect(request.preview?.findingsJsonRequired).toBe(true);
          if (protocol === "completions") {
            expect(request.preview?.intentNullable).toBe(true);
            expect(request.preview?.intentRequired).toBe(true);
          }
        }
        const toolResults = coordinator.at(-1)?.toolResults ?? [];
        expect(toolResults.length).toBe(4);
        const previewResponse = toolResults[2] ?? "";
        expect(previewResponse).toContain("Review preview only; final validation required.");
        expect(previewResponse).toContain("A2:1 conflict=citationOnly");
        expect(previewResponse).not.toContain("return a - b");
        const refusedResponse = toolResults[3] ?? "";
        expect(refusedResponse).toBe("Review preview unavailable.");
        expect(refusedResponse).not.toContain(ledgerCandidate.evidence.quote);
        expect(refusedResponse).not.toContain(unexpected);
        expectPreviewDiagnostics(result, { attempted: true, rejected: true, conflictReturned: true });
      } finally {
        hold.release();
      }
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): a guessed pre-cohort call and a third post-cohort call return fixed refusals without leaking ledger or draft text`,
    async () => {
      const canonical = analysis([ledgerCandidate]);
      const hold = safetyHold();
      try {
        const result = await runRealReview(
          [
            initialTask,
            previewCall,
            awaitCritics,
            previewCall,
            previewRetainedCall,
            previewThirdCall,
            { text: canonical },
          ],
          previewCritic(hold),
          (requests) => {
            if (requests.some((request) => !request.critic && request.toolResults.length === 2)) hold.release();
            return false;
          },
          undefined,
          { protocol },
        );
        expectAdmitted(result, 0, null, failures(), steered(), canonical);
        expectNoAdjudicationReceipt(result);
        const coordinator = result.requests.filter((request) => !request.critic);
        expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2, 3, 4, 5, 6]);
        for (const request of result.requests) {
          const lateCoordinator = !request.critic && coordinator.indexOf(request) >= 3;
          expect(request.tools.includes("review_preview")).toBe(lateCoordinator);
          if (lateCoordinator)
            expectCandidateLedger(request.system, ["A2:1 axes=A2 severity=P1 blocking=true title=T1 citation=C1"]);
          else {
            expectCandidateLedger(request.system);
            expect(request.system).not.toContain("review_preview");
          }
        }
        const toolResults = coordinator.at(-1)?.toolResults ?? [];
        expect(toolResults.length === 6).toBe(true);
        expect(
          toolResults[1] ===
            "Review preview is available only to the post-cohort coordinator after the initial critic cohort completes successfully.",
        ).toBe(true);
        expect(
          toolResults[3] ===
            ["Review preview only; final validation required.", "A2:1 conflict=citationOnly"].join("\n"),
        ).toBe(true);
        expect(
          toolResults[4] ===
            ["Review preview only; final validation required.", "A2:1 retained findingIndex=0"].join("\n"),
        ).toBe(true);
        expect(toolResults[5] === "Review preview unavailable.").toBe(true);
        expectPreviewDiagnostics(result, { attempted: true, rejected: true, conflictReturned: true });
      } finally {
        hold.release();
      }
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): two valid non-conflicting previews followed by a third beyond the limit record rejection without conflict`,
    async () => {
      const canonical = analysis([ledgerCandidate]);
      const hold = safetyHold();
      try {
        const result = await runRealReview(
          [initialTask, awaitCritics, previewRetainedCall, previewRetainedCall, previewThirdCall, { text: canonical }],
          previewCritic(hold),
          (requests) => {
            if (requests.some((request) => !request.critic && request.toolResults.length === 1)) hold.release();
            return false;
          },
          undefined,
          { protocol },
        );
        expectAdmitted(result, 0, null, failures(), steered(), canonical);
        expectNoAdjudicationReceipt(result);
        const coordinator = result.requests.filter((request) => !request.critic);
        expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2, 3, 4, 5]);
        for (const request of result.requests) {
          const lateCoordinator = !request.critic && coordinator.indexOf(request) >= 2;
          expect(request.tools.includes("review_preview")).toBe(lateCoordinator);
          if (lateCoordinator) expect(request.preview?.count).toBe(1);
          else expect(request.preview).toBeUndefined();
        }
        const toolResults = coordinator.at(-1)?.toolResults ?? [];
        expect(toolResults.length).toBe(5);
        const retainedResponse = [
          "Review preview only; final validation required.",
          "A2:1 retained findingIndex=0",
        ].join("\n");
        expect(toolResults[2]).toBe(retainedResponse);
        expect(toolResults[3]).toBe(retainedResponse);
        expect(toolResults[4]).toBe("Review preview unavailable.");
        expectPreviewDiagnostics(result, { attempted: true, rejected: true, conflictReturned: false });
      } finally {
        hold.release();
      }
    },
    RUN_TIMEOUT,
  );

  test.concurrent(
    `#442 preview (${protocol}): checkout repeatToolDescriptions hides preview instructions from the initial coordinator and renders them after the cohort`,
    async () => {
      const canonical = analysis([ledgerCandidate]);
      const result = await runPreviewReview(canonical, protocol, previewCall, {
        fixtureFiles: REPEATED_TOOL_DESCRIPTIONS_FIXTURE,
      });
      expectAdmitted(result, 0, null, failures(), steered(), canonical);
      expectNoAdjudicationReceipt(result);
      const coordinator = expectPreviewAdvertising(result);
      expectPreviewDiagnostics(result, { attempted: true, rejected: false, conflictReturned: true });
      for (const early of coordinator.slice(0, 2)) {
        // The setting reached the SDK: other tools keep their repeated descriptions.
        expect(early.system).toContain("<tool name=");
        expect(early.system).not.toContain("review_preview");
        expect(early.system).not.toContain("Read-only diagnostic for the coordinator");
      }
      for (const late of coordinator.slice(2)) {
        expect(late.system).toContain(
          '<tool name="review_preview" internal-name="review_preview" label="Review Preview">',
        );
        expect(late.system).toContain("Read-only diagnostic for the coordinator after the initial critic cohort.");
      }
    },
    RUN_TIMEOUT,
  );
}

// The single A/B/A turn produces three tool results at once, so the scripted
// model's next coordinator request arrives with toolResults.length 5; indexes
// 3 and 4 are unreachable placeholders.
test.concurrent(
  "#442 preview (completions): a rejected first A call does not consume a later duplicate A call's conflict return",
  async () => {
    const canonical = analysis([ledgerCandidate]);
    const hold = safetyHold();
    try {
      const result = await runRealReview(
        [
          initialTask,
          awaitCritics,
          previewDuplicateIdCall,
          { text: canonical },
          { text: canonical },
          { text: canonical },
        ],
        previewCritic(hold),
        (requests) => {
          if (requests.some((request) => !request.critic && request.toolResults.length === 1)) hold.release();
          return false;
        },
        undefined,
        { protocol: "completions" },
      );
      expectAdmitted(result, 0, null, failures(), steered(), canonical);
      expectNoAdjudicationReceipt(result);
      const coordinator = result.requests.filter((request) => !request.critic);
      expect(coordinator.map((request) => request.toolResults.length)).toEqual([0, 1, 2, 5]);
      for (const request of result.requests) {
        const lateCoordinator = !request.critic && coordinator.indexOf(request) >= 2;
        expect(request.tools.includes("review_preview")).toBe(lateCoordinator);
        if (lateCoordinator) expect(request.preview?.count).toBe(1);
        else expect(request.preview).toBeUndefined();
      }
      const toolResults = coordinator.at(-1)?.toolResults ?? [];
      expect(toolResults).toHaveLength(5);
      const previewResults = toolResults.slice(2);
      const validationResponse =
        previewResults.find((response) => response.includes('Validation failed for tool "review_preview"')) ?? "";
      expect(validationResponse).toContain('Validation failed for tool "review_preview"');
      expect(validationResponse).toContain("findingsJson");
      expect(validationResponse).toContain("is required");
      expect(validationResponse).not.toContain("Review preview only; final validation required.");
      expect(validationResponse).not.toContain(ledgerCandidate.evidence.quote);
      expect(
        previewResults.filter(
          (response) =>
            response === ["Review preview only; final validation required.", "A2:1 retained findingIndex=0"].join("\n"),
        ),
      ).toHaveLength(1);
      expect(
        previewResults.filter(
          (response) =>
            response === ["Review preview only; final validation required.", "A2:1 conflict=citationOnly"].join("\n"),
        ),
      ).toHaveLength(1);
      expectPreviewDiagnostics(result, { attempted: true, rejected: true, conflictReturned: true });
    } finally {
      hold.release();
    }
  },
  RUN_TIMEOUT,
);

// #272-sdk: the fixture changes a caller that reaches an untouched failure site.
const UNTOUCHED_SITE = "export function read(value: string | null): string {\n  return value!.trim();\n}\n";
const UNTOUCHED_QUOTE = "  return value!.trim();";
const CALLER_BASE =
  'import { read } from "./lib.js";\nexport function run(input: string): string {\n  return read(input);\n}\n';
const CALLER_HEAD =
  'import { read } from "./lib.js";\nexport function run(input: string | null): string {\n  return read(input);\n}\n';
const CALLER_QUOTE = "export function run(input: string | null): string {";
const CALLER_CITATION = {
  revision: "head",
  path: "src/caller.ts",
  startLine: 2,
  endLine: 2,
  quote: CALLER_QUOTE,
} as const;
const UNTOUCHED_FIXTURE: NonNullable<RunOptions["fixtureFiles"]> = {
  base: { "src/lib.ts": UNTOUCHED_SITE, "src/caller.ts": CALLER_BASE },
  head: { "src/caller.ts": CALLER_HEAD },
};
const untouchedCallerCandidate = () =>
  finding(UNTOUCHED_QUOTE, {
    evidence: { revision: "head", path: "src/lib.ts", startLine: 2, endLine: 2, quote: UNTOUCHED_QUOTE },
    attribution: {
      trigger: "run is called with null.",
      before: "The unguarded dereference already exists in src/lib.ts.",
      after: "run now forwards nullable input directly to read.",
      causalPath: "The changed caller reaches the pre-existing failure site.",
      anchors: [CALLER_CITATION],
    },
  });
const attributionCheckTask = (digest: string): Turn => ({
  tools: [
    {
      name: "task",
      arguments: {
        agent: "critic",
        tasks: [
          {
            id: "AT1",
            description: "AT1",
            assignment: `attribution-check ${digest}\nReview axis A2. Independently verify the attribution witness.`,
            inheritContext: "none",
          },
        ],
      },
    },
  ],
});
const attributionCheckYield = (
  options: { readonly witnessDigest?: string; readonly outcome?: "confirmed" | "refuted" } = {},
): Turn =>
  submit({
    findings: [],
    coverage: { "attribution-check": "Checked the attribution witness independently." },
    limitations: [],
    attributionCheck: {
      ...(options.witnessDigest === undefined ? {} : { witnessDigest: options.witnessDigest }),
      outcome: options.outcome ?? "confirmed",
      evidence: [CALLER_CITATION],
      rationale: "The changed caller forwards nullable input to the pre-existing dereference.",
    },
  });
const untouchedCallerCritic =
  (candidate: Finding, check: Turn): Critic =>
  (axis, toolResults, call, user) => {
    if (axis !== "A2") return yieldingCritic(axis, toolResults, call, user);
    if (user?.includes("attribution-check ")) return toolResults.length === 0 ? check : submitted;
    return toolResults.length === 0
      ? submit({ findings: [candidate], coverage: { A2: "Scripted." }, limitations: [] })
      : submitted;
  };
const attributionCheckRun = (resultText: string, digest: string): Turn[] => [
  initialTask,
  awaitCritics,
  { text: resultText },
  attributionCheckTask(digest),
  awaitCritics,
  { text: resultText },
];

test.concurrent(
  "#272-sdk: an untouched failure reached by a changed caller is confirmed by a fresh attribution-check and handed off",
  async () => {
    const candidate = untouchedCallerCandidate();
    const digest = attributionWitnessDigest(candidate);
    const finalizedFinding = { ...candidate, hostConfirmation: [CALLER_CITATION] };
    const finalized = analysis([finalizedFinding]);
    const result = await runRealReview(
      attributionCheckRun(analysis([candidate]), digest),
      untouchedCallerCritic(candidate, attributionCheckYield({ witnessDigest: digest })),
      undefined,
      undefined,
      { fixtureFiles: UNTOUCHED_FIXTURE },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(finalized));
    expect(result.terminalResults).toEqual([result.resolve(finalized)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ attribution: 1 }));
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(steeringSent(result)[0]).toContain(`attribution-check ${digest}`);
    expect(steeringSent(result)[0]).toContain("do not submit hostConfirmation");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#272-sdk: a refuted fresh attribution-check removes the untouched failure instead of confirming it",
  async () => {
    const candidate = untouchedCallerCandidate();
    const digest = attributionWitnessDigest(candidate);
    const result = await runRealReview(
      attributionCheckRun(analysis([candidate]), digest),
      untouchedCallerCritic(candidate, attributionCheckYield({ witnessDigest: digest, outcome: "refuted" })),
      undefined,
      undefined,
      { fixtureFiles: UNTOUCHED_FIXTURE },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ attribution: 1 }));
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.terminalResults).toEqual([result.stdout]);
    expect(result.stdout).not.toContain("hostConfirmation");
    const output = JSON.parse(result.stdout) as { verdict: string; findings: unknown[]; summary: string };
    expect(output.verdict).toBe("APPROVED");
    expect(output.findings).toEqual([]);
    expect(output.summary).toContain("removed all 1 candidate finding(s) as pre-existing or unproven");
  },
  RUN_TIMEOUT,
);

const READ2_QUOTE = "  return  value!.trim();";

function runRawQuoteRefutation(criticQuote: string) {
  // Both quotes occur in head lines 2–5. Only the single-space quote at line 2 is checked.
  const lib = `${UNTOUCHED_SITE}export function read2(value: string | null): string {\n${READ2_QUOTE}\n}\n`;
  const site = untouchedCallerCandidate();
  const coordinator = {
    ...site,
    title: "Nullable input reaches an unguarded trim",
    explanation: "Calling trim on null throws.",
    action: "Guard the input before trimming.",
    evidence: { ...site.evidence, endLine: 5 },
  };
  const candidate = { ...coordinator, evidence: { ...coordinator.evidence, quote: criticQuote } };
  const digest = attributionWitnessDigest(coordinator);
  return runRealReview(
    attributionCheckRun(analysis([coordinator]), digest),
    untouchedCallerCritic(candidate, attributionCheckYield({ witnessDigest: digest, outcome: "refuted" })),
    undefined,
    undefined,
    { fixtureFiles: { ...UNTOUCHED_FIXTURE, base: { ...UNTOUCHED_FIXTURE.base, "src/lib.ts": lib } } },
  );
}

test.concurrent(
  "#272 raw quote: refuting line 2 cannot approve an unrefuted line 5 blocker in the same range",
  async () => {
    const result = await runRawQuoteRefutation(READ2_QUOTE);
    expect(result.terminalResults).toEqual([]);
    expect(result.stdout).toBe("");
    expect(result.exitCode).not.toBe(0);
    expect(result.snapshot.outcome).toBe("error");
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(steeringSent(result).join("\n")).toContain("A2:1");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#272 raw quote: refuting the identical line 2 quote in the same range permits approval",
  async () => {
    const result = await runRawQuoteRefutation(UNTOUCHED_QUOTE);
    expect(result.exitCode).toBe(0);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered({ attribution: 1 }));
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.terminalResults).toEqual([result.stdout]);
    expect(JSON.parse(result.stdout)).toMatchObject({ verdict: "APPROVED", findings: [] });
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "duplicate witness transfer is rejected regardless of axes order",
  async () => {
    const baseCandidate = untouchedCallerCandidate();
    const scenarios: readonly {
      readonly axes: readonly string[];
      readonly copy: (candidate: Finding) => Finding;
    }[] = [
      { axes: ["A2"], copy: (candidate) => candidate },
      { axes: ["A2", "A3"], copy: (candidate) => ({ ...candidate, axes: [...candidate.axes].reverse() }) },
    ];
    for (const scenario of scenarios) {
      const candidateA: Finding = { ...baseCandidate, axes: [...scenario.axes] };
      const candidateB: Finding = {
        ...candidateA,
        attribution: {
          ...candidateA.attribution,
          anchors: [{ ...CALLER_CITATION, quote: "export function run(input: string): string {" }],
        },
      };
      const digest = attributionWitnessDigest(candidateA);
      const both = analysis([candidateA, candidateB]);
      const result = await runRealReview(
        [...attributionCheckRun(both, digest), { text: analysis([candidateA, scenario.copy(candidateA)]) }],
        (axis, toolResults, call, user) =>
          axis === "A2" && user?.includes("attribution-check ")
            ? toolResults.length === 0
              ? attributionCheckYield({ witnessDigest: digest, outcome: "refuted" })
              : submitted
            : yieldingCritic(axis, toolResults, call, user),
        undefined,
        undefined,
        { fixtureFiles: UNTOUCHED_FIXTURE },
      );
      expectFailed(
        result,
        "Review attribution correction changed an unrelated finding or added a finding",
        steered({ attribution: 2 }, "attribution"),
      );
      expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
      expect(steeringSent(result)[0]).toContain(`attribution-check ${digest}`);
      expect(steeringSent(result)[1]).toContain("findings[1] as attribution_unproven (anchor_quote_mismatch)");
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#272-sdk: a fresh attribution-check that omits its witness digest cannot confirm the finding",
  async () => {
    const candidate = untouchedCallerCandidate();
    const digest = attributionWitnessDigest(candidate);
    const result = await runRealReview(
      attributionCheckRun(analysis([candidate]), digest),
      untouchedCallerCritic(candidate, attributionCheckYield()),
      undefined,
      undefined,
      { fixtureFiles: UNTOUCHED_FIXTURE },
    );
    expectFailed(
      result,
      "Unproven consequential finding cannot be filtered into an approval",
      steered({ attribution: 1 }, "attribution"),
    );
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#272-sdk: a fresh attribution-check for a different witness digest cannot confirm the finding",
  async () => {
    const candidate = untouchedCallerCandidate();
    const digest = attributionWitnessDigest(candidate);
    const result = await runRealReview(
      attributionCheckRun(analysis([candidate]), digest),
      untouchedCallerCritic(candidate, attributionCheckYield({ witnessDigest: "f".repeat(64) })),
      undefined,
      undefined,
      { fixtureFiles: UNTOUCHED_FIXTURE },
    );
    expectFailed(
      result,
      "Unproven consequential finding cannot be filtered into an approval",
      steered({ attribution: 1 }, "attribution"),
    );
    expect(result.requests.filter((request) => request.critic)).toHaveLength(7);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#272-sdk: a model-supplied hostConfirmation is rejected and never handed off",
  async () => {
    const candidate = untouchedCallerCandidate();
    const forgedFinding = { ...candidate, hostConfirmation: [CALLER_CITATION] };
    const forged = analysis([forgedFinding]);
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: forged }, { text: forged }, { text: forged }, { text: forged }],
      untouchedCallerCritic(candidate, attributionCheckYield({ witnessDigest: attributionWitnessDigest(candidate) })),
      undefined,
      undefined,
      { fixtureFiles: UNTOUCHED_FIXTURE },
    );
    expectFailed(
      result,
      "Review analysis result failed the host result check after 3 steering turns",
      steered({ result_check: 3 }, "result_check"),
    );
    expect(result.requests.filter((request) => request.critic)).toHaveLength(6);
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(steeringSent(result)[0]).toContain("findings[0].hostConfirmation");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#1066-sdk: duplicate_policy is stripped so a later check task never cancels a running check child",
  async () => {
    const first = finding("  return a - b;", {
      title: "first check candidate",
      explanation: "The first candidate reports a subtraction.",
    });
    const second = finding("  return a - b;", {
      title: "second check candidate",
      explanation: "The second candidate reports another subtraction.",
    });
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const initialWithDuplicatePolicy: Turn = {
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            spawnPlan: SPAWN_PLAN,
            tasks: tasks.map((task) => ({ ...task, duplicate_policy: "supersede" })),
          },
        },
      ],
    };
    const checkTask = (id: string, candidate: string, duplicatePolicy: boolean): Turn => ({
      tools: [
        {
          name: "task",
          arguments: {
            agent: "critic",
            tasks: [
              {
                id,
                description: id,
                assignment: `countercheck ${candidate}\nReview axis A2. Countercheck.`,
                inheritContext: "none",
                ...(duplicatePolicy ? { duplicate_policy: "supersede" } : {}),
              },
            ],
          },
        },
      ],
    });
    const countercheckYield = (candidate: string) => ({
      findings: [],
      coverage: { A2: "Scripted." },
      limitations: [],
      countercheck: {
        candidate,
        outcome: "refuted",
        evidence: "Checked the candidate.",
        residualImpact: "None.",
      },
    });
    const result = await runRealReview(
      [
        initialWithDuplicatePolicy,
        awaitCritics,
        checkTask("C1", "A2:1", false),
        checkTask("C2", "A2:2", true),
        awaitCritics,
        { text: FINAL },
      ],
      async (axis, toolResults, call, user) => {
        if (axis === "A2") {
          if (user?.includes("countercheck A2:1")) {
            if (toolResults.length === 0) {
              await firstStarted;
              return submit(countercheckYield("A2:1"));
            }
            return submitted;
          }
          if (user?.includes("countercheck A2:2")) {
            if (toolResults.length === 0) {
              releaseFirst();
              return submit(countercheckYield("A2:2"));
            }
            return submitted;
          }
          return toolResults.length === 0
            ? submit({ findings: [first, second], coverage: { A2: "Scripted." }, limitations: [] })
            : submitted;
        }
        return yieldingCritic(axis, toolResults, call, user);
      },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(FINAL));
    expect(result.terminalResults).toEqual([result.resolve(FINAL)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered());
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(8);
    expect(criticStats(result).lifecycle).toMatchObject({
      started: 8,
      completed: 8,
      aborted: 0,
      failed: 0,
    });
  },
  RUN_TIMEOUT,
);

// #272-sdk: a representative 12-finding critic submission stays inside the
// ~20 KB guidance. The receipt preview is bounded, so the coordinator follows
// the artifact path, re-reads line ranges past the inline cap, and the same
// causal evidence reaches the 64 KiB handoff.
const HIGH_FINDING_RECEIPT_SENTINEL = "causal-evidence-high-finding-receipt";
const HIGH_FINDING_ARTIFACT = "agent://0-A1";
const REPRESENTATIVE_FINDING_COUNT = 12;
const CRITIC_SUBMISSION_GUIDANCE_BYTES = 20 * 1024;
const REVIEW_HANDOFF_BUDGET_BYTES = 65_536;
const representativeFinding = (index: number): Finding => {
  const serial = String(index + 1).padStart(2, "0");
  const high = index === 0;
  const prefix = `Finding ${serial} records the changed return expression in src/app.ts and the reachable subtraction impact for representative submission sizing.`;
  const detail =
    " Representative detail: the changed return expression is reachable from the listed caller under the admitted head and base contract, with the same trigger and strongest guard checked.";
  let explanation = prefix;
  while (explanation.length < 1_000) explanation += detail;
  explanation = explanation.slice(0, 1_000);
  return finding("  return a - b;", {
    severity: high ? "P0" : index % 3 === 0 ? "P2" : "P1",
    title: `Representative high-finding receipt ${serial}`,
    explanation,
    action: `Restore addition for representative finding ${serial}.`,
    blocking: true,
    axes: [AXES[index % AXES.length]!],
    attribution: {
      trigger: `Caller ${serial} expects add to combine both arguments.`,
      before: `Finding ${serial} did not subtract before the change.`,
      after: `Finding ${serial} subtracts after the change.`,
      causalPath: high
        ? `${HIGH_FINDING_RECEIPT_SENTINEL}: caller ${serial} reaches the changed return expression.`
        : `Caller ${serial} reaches the changed return expression and subtracts.`,
      anchors: [{ revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote: "  return a - b;" }],
    },
  });
};

/** Lines from a ranged read, dropping the read tool's continuation footer. */
function artifactRangeLines(value: string): string[] {
  const lines = value.split("\n");
  while (
    lines.length > 0 &&
    (lines.at(-1) === "" || /^\[\d+ more lines in resource\. Use :\d+ to continue\]$/.test(lines.at(-1)!))
  )
    lines.pop();
  return lines;
}

test.concurrent(
  "#272-sdk: a 12-finding submission within 20 KB keeps its high-finding receipt and causal evidence through the 64 KiB handoff",
  async () => {
    const findings = Array.from({ length: REPRESENTATIVE_FINDING_COUNT }, (_, index) => representativeFinding(index));
    const submission = { findings, coverage: { A1: "Scripted." }, limitations: [] };
    const submissionBytes = Buffer.byteLength(JSON.stringify(submission), "utf8");
    expect(findings).toHaveLength(REPRESENTATIVE_FINDING_COUNT);
    expect(submissionBytes).toBeLessThanOrEqual(CRITIC_SUBMISSION_GUIDANCE_BYTES);
    expect(submissionBytes).toBeGreaterThan(16 * 1024);

    const finalText = analysis(findings);
    const result = await runRealReview(
      [
        initialTask,
        awaitCritics,
        { tools: [{ name: "read", arguments: { path: HIGH_FINDING_ARTIFACT } }] },
        { tools: [{ name: "read", arguments: { path: `${HIGH_FINDING_ARTIFACT}:1-100:raw` } }] },
        { tools: [{ name: "read", arguments: { path: `${HIGH_FINDING_ARTIFACT}:101-200:raw` } }] },
        { tools: [{ name: "read", arguments: { path: `${HIGH_FINDING_ARTIFACT}:201-300:raw` } }] },
        { tools: [{ name: "read", arguments: { path: `${HIGH_FINDING_ARTIFACT}:301-400:raw` } }] },
        { text: finalText },
      ],
      (axis, toolResults) =>
        toolResults.length === 0
          ? axis === "A1"
            ? submit(submission)
            : submit({ findings: [], coverage: { [axis]: "Scripted." } })
          : submitted,
    );
    expectAdmitted(result, 0, null, failures(), steered(), finalText);

    const coordinator = result.requests.filter((request) => !request.critic);
    const awaitReceipt = coordinator[2]?.toolResults[1] ?? "";
    expect(awaitReceipt).toContain(`Output: ${HIGH_FINDING_ARTIFACT}`);
    expect(awaitReceipt).toContain("Preview truncated");

    const finalToolResults = coordinator.at(-1)?.toolResults ?? [];
    const artifactRead = finalToolResults[2] ?? "";
    expect(artifactRead).toContain(HIGH_FINDING_RECEIPT_SENTINEL);
    expect(artifactRead).toContain("elided");
    const firstReadTitles = findings.filter((entry) => artifactRead.includes(entry.title)).length;
    expect(firstReadTitles).toBeGreaterThan(0);
    expect(firstReadTitles).toBeLessThan(REPRESENTATIVE_FINDING_COUNT);

    const rangeReads = finalToolResults.slice(3, 7);
    expect(rangeReads).toHaveLength(4);
    const prettyText = JSON.stringify(submission, null, 2);
    const prettyLines = prettyText.split("\n");
    const requestedRanges = [
      [1, 100],
      [101, 200],
      [201, 300],
      [301, 400],
    ] as const;
    const restoredText = requestedRanges
      .flatMap(([start, end], index) => {
        const actualLines = artifactRangeLines(rangeReads[index] ?? "");
        // A ranged read expands by one leading and three trailing context lines.
        const expandedStart = Math.max(1, start - 1);
        const expandedEnd = Math.min(prettyLines.length, end + 3);
        expect(actualLines).toEqual(prettyLines.slice(expandedStart - 1, expandedEnd));
        const requestedCount = Math.min(end, prettyLines.length) - start + 1;
        const offset = start - expandedStart;
        return actualLines.slice(offset, offset + requestedCount);
      })
      .join("\n");
    expect(restoredText).toBe(prettyText);
    expect(restoredText).toContain(HIGH_FINDING_RECEIPT_SENTINEL);
    const restoredArtifact = JSON.parse(restoredText) as {
      findings: Finding[];
      coverage: Record<string, string>;
      limitations: string[];
    };
    expect(restoredArtifact.findings).toHaveLength(REPRESENTATIVE_FINDING_COUNT);
    expect(restoredArtifact.findings.map((entry) => entry.title)).toEqual(findings.map((entry) => entry.title));
    expect(restoredArtifact.findings).toEqual(findings);
    expect(restoredArtifact).toEqual(submission);

    const handoff = result.terminalResults[0]!;
    const handoffBytes = Buffer.byteLength(handoff, "utf8");
    const resolvedFinal = result.resolve(finalText);
    console.log(JSON.stringify({ findings: REPRESENTATIVE_FINDING_COUNT, submissionBytes, handoffBytes }));
    expect(handoffBytes).toBeLessThanOrEqual(REVIEW_HANDOFF_BUDGET_BYTES);
    expect(handoffBytes).toBe(Buffer.byteLength(resolvedFinal, "utf8"));
    expect(handoff).toBe(resolvedFinal);
    const retained = JSON.parse(handoff) as { findings: Finding[] };
    expect(retained.findings).toHaveLength(REPRESENTATIVE_FINDING_COUNT);
    expect(retained.findings).toEqual(findings);
    expect(retained.findings[0]?.attribution.causalPath).toContain(HIGH_FINDING_RECEIPT_SENTINEL);
  },
  RUN_TIMEOUT,
);

// Optional equivalence-v1 work: the host freezes the accepted original result, asks the coordinator
// to run at most one fresh pair batch, and replaces a group only when every pair proof confirms the
// exact frozen snapshot and the coordinator resubmits the model's original response unchanged.
const EQUIVALENCE_QUOTE = "  return a - b;";
const EQUIVALENCE_CITATION = {
  revision: "head",
  path: "src/app.ts",
  startLine: 2,
  endLine: 2,
  quote: EQUIVALENCE_QUOTE,
} as const;
type EquivalenceSubmission = { readonly axis: "A1" | "A2" | "A3"; readonly finding: Finding };

function axisDistinctFinding(axis: "A1" | "A2" | "A3", label: string, overrides: Partial<Finding> = {}): Finding {
  return finding(EQUIVALENCE_QUOTE, {
    title: `add returns the wrong result (${label})`,
    explanation: `The ${label} critic observes that add returns the difference of its arguments.`,
    action: `Restore addition in add (${label}).`,
    axes: [axis],
    ...overrides,
  });
}

function threeAxisEquivalentGroup(severity: "P1" | "P2") {
  const blocking = severity === "P1";
  const f1 = axisDistinctFinding("A1", "first", { severity, blocking });
  const f2 = axisDistinctFinding("A2", "second", { severity, blocking });
  const f3 = axisDistinctFinding("A3", "third", { severity, blocking });
  const findings = [f1, f2, f3];
  const submissions: readonly EquivalenceSubmission[] = [
    { axis: "A1", finding: f1 },
    { axis: "A2", finding: f2 },
    { axis: "A3", finding: f3 },
  ];
  return { f1, f2, f3, findings, submissions, original: analysis(findings) };
}

function submittedFindingsCritic(submissions: readonly EquivalenceSubmission[]): Critic {
  const byAxis = new Map<Axis, Finding>();
  for (const submission of submissions) byAxis.set(submission.axis, submission.finding);
  return (axis, toolResults, call, user) => {
    const candidate = byAxis.get(axis);
    if (!candidate) return yieldingCritic(axis, toolResults, call, user);
    return toolResults.length === 0
      ? submit({ findings: [candidate], coverage: { [axis]: "Scripted." }, limitations: [] })
      : submitted;
  };
}

function equivalenceSnapshotFor(
  commits: { readonly head: string; readonly base: string },
  findings: readonly Finding[],
  submissions: readonly EquivalenceSubmission[],
  original: string,
): EquivalenceSnapshot {
  const origins = collectEquivalenceOrigins(
    submissions.map((submission) => ({
      axis: submission.axis as EquivalenceAcceptedSubmission["axis"],
      findings: [submission.finding as unknown as EquivalenceFinding],
    })),
  );
  const hostFindings = findings as unknown as readonly EquivalenceFinding[];
  const match = matchEquivalenceOrigins(origins, hostFindings);
  const grouping = buildEquivalenceGroups(match.candidates);
  const plan = selectEquivalencePlan(grouping.groups, { remainingSteeringTurns: REVIEW_STEERING_TURN_LIMIT });
  return freezeEquivalenceSnapshot({
    headSha: commits.head,
    baseSha: commits.base,
    hostFindings,
    origins,
    groups: grouping.groups,
    plan,
    modelText: original.replaceAll(HEAD, commits.head).replaceAll(BASE, commits.base),
  });
}

function equivalenceBatchTurn(assignments: readonly string[]): Turn {
  return {
    tools: [
      {
        name: "task",
        arguments: {
          agent: "critic",
          tasks: assignments.map((assignment, index) => ({
            id: `EQ${index + 1}`,
            description: `EQ${index + 1}`,
            assignment,
            inheritContext: "none",
          })),
        },
      },
    ],
  };
}

type EquivalenceChildIdentifiers = {
  readonly snapshotDigest: string;
  readonly pairId: string;
  readonly assignment: string;
};

function steeringAssignments(message: string): string[] {
  return [...message.matchAll(/\bassignment=([0-9a-f]{64})\b/g)].map((match) => match[1]!);
}

function equivalenceChildIdentifiers(user: string): EquivalenceChildIdentifiers | undefined {
  for (const line of user.split(/\r?\n/)) {
    const trimmed = line.trim();
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      const value = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
      if (
        typeof value.snapshotDigest === "string" &&
        typeof value.pairId === "string" &&
        typeof value.assignment === "string"
      ) {
        return { snapshotDigest: value.snapshotDigest, pairId: value.pairId, assignment: value.assignment };
      }
    } catch {}
  }
  return undefined;
}

function equivalenceProof(identifiers: EquivalenceChildIdentifiers): EquivalenceFreshProof {
  return {
    snapshotDigest: identifiers.snapshotDigest,
    pairId: identifiers.pairId,
    assignment: identifiers.assignment,
    sameRootCause: true,
    sameImpact: true,
    sameFix: true,
    preservesClaims: true,
    evidence: [EQUIVALENCE_CITATION],
  };
}

type EquivalenceGroupRun = {
  readonly result: RealReview;
  readonly snapshot: EquivalenceSnapshot;
  readonly sentAssignments: readonly string[];
  readonly childIdentifiers: readonly EquivalenceChildIdentifiers[];
};

type EquivalenceGroupRunInput = {
  readonly findings: readonly Finding[];
  readonly submissions: readonly EquivalenceSubmission[];
  readonly original: string;
  readonly resubmission?: string;
  /** null omits PARANG_REVIEW_DEADLINE_AT_MS; undefined uses a valid real future deadline. */
  readonly deadlineAt?: number | null;
  /** Host deadline in milliseconds from process spawn after slot wait; overrides deadlineAt. */
  readonly deadlineInMs?: number;
  /** SIGTERM guard after the host deadline so a failed cutoff cannot hang the test. */
  readonly deadlineGuardMs?: number;
  /** Holds a selected equivalence child or the coordinator follow-up response silent past the local cutoff. */
  readonly stall?: "child" | "coordinator-followup";
  /** Answers the post-batch coordinator follow-up with an immediate provider error instead of a submission. */
  readonly resubmissionError?: boolean;
  /** Answers any coordinator turns after the post-batch follow-up, for steering that continues past it. */
  readonly afterResubmission?: readonly CoordinatorTurn[];
  readonly proofFor: (identifiers: EquivalenceChildIdentifiers) => EquivalenceFreshProof | null;
};

const EQUIVALENCE_RUN_DEADLINE_MS = 600_000;
const EQUIVALENCE_CUTOFF_DEADLINE_MS = 30_000;
const EQUIVALENCE_CUTOFF_GUARD_MS = 3_000;
const EQUIVALENCE_LATE_RESPONSE_MS = 1_500;

const providerErrorResponse = (): Response =>
  new Response(JSON.stringify({ error: { message: "scripted provider failure", type: "server_error" } }), {
    status: 500,
    headers: { "content-type": "application/json", "retry-after-ms": "0" },
  });
const providerErrorTurn: CoordinatorTurn = () => providerErrorResponse();

/** Holds a scripted answer silent through the local cutoff, then releases it late. */
function holdPastLocalCutoff(deadlineAt: number) {
  const cutoffAt = deadlineAt - EQUIVALENCE_CUTOFF_RESERVE_MS;
  let release!: () => void;
  let released = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const finish = () => {
    if (released) return;
    released = true;
    if (timer !== undefined) clearTimeout(timer);
    release();
  };
  return {
    release: finish,
    async wait(): Promise<void> {
      if (!released && timer === undefined) {
        timer = setTimeout(finish, Math.max(0, cutoffAt + EQUIVALENCE_LATE_RESPONSE_MS - Date.now()));
      }
      await held;
    },
  };
}

async function runEquivalenceGroup(input: EquivalenceGroupRunInput): Promise<EquivalenceGroupRun> {
  let sentAssignments: string[] = [];
  const childIdentifiers: EquivalenceChildIdentifiers[] = [];
  let runDeadlineAt: number | null = null;
  let cutoffHold: ReturnType<typeof holdPastLocalCutoff> | undefined;
  const stallPastCutoff = () => {
    if (runDeadlineAt === null) throw new Error("A stalled equivalence run requires a host deadline");
    cutoffHold ??= holdPastLocalCutoff(runDeadlineAt);
    return cutoffHold;
  };
  const coordinator: CoordinatorTurn[] = [
    initialTask,
    awaitCritics,
    { text: input.original },
    ({ steering }) => {
      sentAssignments = steeringAssignments(steering.at(-1) ?? "");
      if (sentAssignments.length !== 2) return { text: input.original };
      return equivalenceBatchTurn(sentAssignments);
    },
    awaitCritics,
    async () => {
      if (input.stall === "coordinator-followup") await stallPastCutoff().wait();
      if (input.resubmissionError) return providerErrorResponse();
      return { text: input.resubmission ?? input.original };
    },
    ...(input.afterResubmission ?? []),
  ];
  const equivalenceCritic: EquivalenceCritic = (toolResults, _call, user) => {
    if (toolResults.length > 0) return submitted;
    const identifiers = equivalenceChildIdentifiers(user);
    if (!identifiers) {
      return submit({
        findings: [],
        coverage: { equivalence: "Missing equivalence identifiers." },
        limitations: [],
      });
    }
    childIdentifiers.push(identifiers);
    const reply = () => {
      const proof = input.proofFor(identifiers);
      if (proof === null) {
        return submit({
          findings: [],
          coverage: { equivalence: "No equivalence proof was submitted." },
          limitations: [],
        });
      }
      return submit({
        findings: [],
        coverage: { equivalence: "Verified the frozen equivalence pair." },
        limitations: [],
        equivalence: proof,
      });
    };
    if (input.stall === "child" && identifiers.pairId.endsWith(":1")) return stallPastCutoff().wait().then(reply);
    return reply();
  };
  const result = await runRealReview(coordinator, submittedFindingsCritic(input.submissions), undefined, undefined, {
    policyMode: "v4/equivalence-v1",
    ...(input.deadlineInMs === undefined
      ? { deadlineAt: input.deadlineAt === undefined ? Date.now() + EQUIVALENCE_RUN_DEADLINE_MS : input.deadlineAt }
      : { deadlineInMs: input.deadlineInMs }),
    ...(input.deadlineGuardMs === undefined ? {} : { deadlineGuardMs: input.deadlineGuardMs }),
    onDeadline: (value) => {
      runDeadlineAt = value;
    },
    equivalenceCritic,
  }).finally(() => cutoffHold?.release());
  const commits = { head: result.resolve(HEAD), base: result.resolve(BASE) };
  const snapshot = equivalenceSnapshotFor(commits, input.findings, input.submissions, result.resolve(input.original));
  return { result, snapshot, sentAssignments, childIdentifiers };
}

function equivalenceSteered(turns = 1): ReviewSteeringSummary {
  const base = emptySteeringSummary();
  return {
    turns,
    byReason: { ...base.byReason, equivalence: turns } as ReviewSteeringSummary["byReason"],
    unresolved: null,
  };
}

function expectEquivalenceSteering(run: EquivalenceGroupRun): void {
  const { result, snapshot, sentAssignments } = run;
  const messages = steeringSent(result);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("equivalence-v1");
  expect(sentAssignments).toHaveLength(2);
  expect(new Set(sentAssignments).size).toBe(2);
  expect([...sentAssignments].sort()).toEqual(snapshot.pairs.map((pair) => pair.assignment).sort());
  for (const pair of snapshot.pairs) {
    expect(messages[0]).toContain(`assignment=${pair.assignment}`);
  }
}

function expectFreshEquivalenceChildren(run: EquivalenceGroupRun): void {
  const { result, snapshot, sentAssignments, childIdentifiers } = run;
  expect(childIdentifiers).toHaveLength(2);
  const expectedPairs = new Map(snapshot.pairs.map((pair) => [pair.pairId, pair] as const));
  const seenPairs = new Set<string>();
  for (const identifiers of childIdentifiers) {
    expect(identifiers.snapshotDigest).toBe(snapshot.snapshotDigest);
    const pair = expectedPairs.get(identifiers.pairId);
    expect(pair).toBeDefined();
    expect(identifiers.assignment).toBe(pair!.assignment);
    expect(sentAssignments).toContain(identifiers.assignment);
    seenPairs.add(identifiers.pairId);
  }
  expect([...seenPairs].sort()).toEqual(snapshot.pairs.map((pair) => pair.pairId).sort());
  const children = result.requests.filter((request) => request.equivalence);
  expect(children).toHaveLength(2);
  for (const request of children) {
    expectNoInheritedContext(request);
    expect(request.system).toContain("You are Critic");
    const user = request.users.join("\n");
    expect(user).toContain("equivalence-v1");
    const identifiers = equivalenceChildIdentifiers(user);
    expect(identifiers).toBeDefined();
    expect(user).toContain(identifiers!.snapshotDigest);
    expect(user).toContain(identifiers!.pairId);
    expect(user).toContain(identifiers!.assignment);
  }
}

const EQUIVALENCE_PROMPT_PROOF_KEYS = [
  "snapshotDigest",
  "pairId",
  "assignment",
  "sameRootCause",
  "sameImpact",
  "sameFix",
  "preservesClaims",
  "evidence",
] as const;
const EQUIVALENCE_PROMPT_CITATION_KEYS = ["revision", "path", "startLine", "endLine", "quote"] as const;
const EQUIVALENCE_PROMPT_TRUE_FIELDS = ["sameRootCause", "sameImpact", "sameFix", "preservesClaims"] as const;

// #494-red: the host assignment is the fresh child's only task wording, so it must carry
// the exact yield/proof schema and the validator's value and citation conditions. These
// assertions mirror captureProof/validateEquivalenceFreshProof and the host citation
// verifier; they do not require a particular prose layout.
function expectEquivalenceAssignmentContract(user: string): void {
  // yield.result.data has exactly findings: [], limitations: [], coverage.equivalence
  // (non-empty string) and equivalence: proof.
  expect(user).toMatch(/yield(?:\.result)?\.data/);
  expect(user).toMatch(/\b(?:exactly|only)\b/i);
  for (const key of ["findings", "coverage", "limitations", "equivalence"]) {
    expect(user).toContain(key);
  }
  expect(user).toMatch(/\bfindings\b[^\n]{0,120}(?:\[\s*\]|\bempty\b)|\bempty\b[^\n]{0,60}\bfindings\b/i);
  expect(user).toMatch(/\blimitations\b[^\n]{0,120}(?:\[\s*\]|\bempty\b)|\bempty\b[^\n]{0,60}\blimitations\b/i);
  expect(user).toMatch(/\bcoverage\b[^\n]{0,180}\bequivalence\b|\bequivalence\b[^\n]{0,180}\bcoverage\b/i);
  expect(user).toMatch(/non-?empty\s+string/i);

  // The proof object has exactly these eight fields, with exact task identifiers and
  // all four verdict booleans true.
  for (const field of EQUIVALENCE_PROMPT_PROOF_KEYS) {
    expect(user).toContain(field);
  }
  const allTruePhrase = /\b(?:all four|all|every|each)\b[^\n]{0,100}\btrue\b|\bmust (?:all )?be\s+true\b/i;
  for (const field of EQUIVALENCE_PROMPT_TRUE_FIELDS) {
    expect(
      new RegExp(`\\b${field}\\b[^\\n]{0,100}\\btrue\\b|\\btrue\\b[^\\n]{0,80}\\b${field}\\b`, "i").test(user) ||
        allTruePhrase.test(user),
    ).toBe(true);
  }
  expect(user).toMatch(
    /(?:snapshotDigest|pairId|assignment)[\s\S]{0,200}?(?:\bexact(?:ly)?\b|\bmust match\b|\bmust equal\b|\bcopy\b|\bsame as\b)|(?:\bexact(?:ly)?\b|\bmust match\b|\bmust equal\b|\bcopy\b|\buse\b)[\s\S]{0,120}?(?:snapshotDigest|pairId|assignment)/i,
  );

  // evidence is 1-4 citation objects, each with exactly revision, path, startLine,
  // endLine and quote; the host verifies every quote against the cited revision range.
  expect(user).toMatch(
    /\b1\s*(?:-|–|to|and|\.\.|~)\s*4\b|\bone\s+to\s+four\b|\bat least\s+(?:1|one)\b[^\n]{0,60}\b(?:at most\s+)?(?:4|four)\b|\bbetween\s+(?:1|one)\s+and\s+(?:4|four)\b/i,
  );
  for (const field of EQUIVALENCE_PROMPT_CITATION_KEYS) {
    expect(user).toContain(field);
  }
  for (const revision of ["head", "base", "mergeBase"]) {
    expect(user).toMatch(new RegExp(`\\b${revision}\\b`));
  }
  expect(user).toMatch(/(?:repository|repo)[- ]relative|path[^\n]{0,80}relative/i);
  expect(user).toMatch(/\b(?:traversal|backslash(?:es)?|colon)\b|control char/i);
  expect(user).toMatch(/\b512\b/);
  expect(user).toMatch(/\b(?:2048|2,048)\b/);
  expect(user).toMatch(/\b100\b|\b101\s+lines?\b/i);
  expect(user).toMatch(/\bstartLine\b[\s\S]{0,120}?\bendLine\b|\bendLine\b[\s\S]{0,120}?\bstartLine\b/i);
  expect(user).toMatch(/(?:\bpositive\b|\bat least\b|>=|≥|\binclusive\b)/i);
  expect(user).toMatch(
    /(?:verif(?:y|ies|ied)|match(?:es|ed)?|present)[\s\S]{0,180}(?:revision|source|path|quote|range)|(?:revision|source|path|quote|range)[\s\S]{0,180}(?:verif(?:y|ies|ied)|match(?:es|ed)?|present)/i,
  );
  expect(user).toMatch(/\bplaceholder/i);
}

// #8af-red: the assignment must not demand an affirmative proof unconditionally.
// "true" is reserved for claims positively proven for the pair this child actually
// received; negative or uncertain findings must not be synthesized into approval,
// and the assignment must state the explicit no-proof return path.
function expectEquivalenceAssignmentNoProofContract(user: string): void {
  const boundary = user.indexOf("\nPair data");
  expect(boundary).toBeGreaterThan(0);
  const instructions = user.slice(0, boundary);

  // The affirmative verdict is conditional on positive proof for the received pair.
  const conditionalTrue =
    /\b(?:true|sameRootCause|sameImpact|sameFix|preservesClaims)\b[^\n]{0,180}\b(?:only|iff)\b[^\n]{0,180}\b(?:when|if|where|after|for)\b/i.test(
      instructions,
    ) ||
    /\b(?:only|iff)\b[^\n]{0,180}\b(?:when|if|where|after)\b[^\n]{0,180}\b(?:true|positively|affirmatively|conclusively|prov(?:e|en|ed)|verif(?:y|ied)|establish(?:ed)?|confirm(?:ed)?|support(?:ed)?)\b/i.test(
      instructions,
    ) ||
    /\b(?:set|mark|record|report|return|submit|assign)\b[^\n]{0,140}\btrue\b[^\n]{0,140}\b(?:only|iff)\b/i.test(
      instructions,
    );
  expect(conditionalTrue).toBe(true);
  expect(instructions).toMatch(
    /(?:positiv(?:e|ely)|affirmativ(?:e|ely)|conclusiv(?:e|ely))\s+(?:prov(?:e|en|ed|ing|f)|verif(?:y|ied|ying|ication)|establish(?:ed|ing|ment)?|confirm(?:ed|ing|ation)?|demonstrat(?:ed|ing)?|support(?:ed|ing)?|evidence|proof)/i,
  );
  expect(instructions).toMatch(
    /\b(?:actual|received|assigned)\s+(?:received\s+)?(?:pair|assignment|task|findings?|group|payload)\b|\bthis\s+(?:pair|assignment|task|findings?|group|payload)\b|\b(?:pair|assignment|task|findings?|payload)\b[^\n]{0,60}\b(?:you\s+)?(?:actually\s+)?received\b/i,
  );

  // Negative or uncertain findings must not be turned into approval.
  expect(instructions).toMatch(
    /\b(?:false|negative|uncertain|unproven|unknown|indeterminate|insufficient)\b|\bnot\s+(?:positively\s+)?(?:prov(?:e|en|ed)|verif(?:y|ied)|establish(?:ed)?|confirm(?:ed)?|supported)\b|\bcannot\s+(?:be\s+)?(?:positively\s+)?(?:prov(?:e|en)|verif(?:y|ied)|establish|confirm|determine)\b|\bunable\s+to\s+(?:positively\s+)?(?:prov(?:e|en)|verif(?:y)|establish|confirm)\b/i,
  );
  const refusesSynthesizedApproval =
    /(?:do\s+not|don't|never|must\s+not|must\s+never|may\s+not|should\s+not|cannot|can't)\b[^\n]{0,180}\b(?:synthesi[sz]e|fabricate|invent|assert|affirm|approve|declare|claim|report|set|mark|record|treat|infer|assume)\b[^\n]{0,180}\b(?:agreement|approval|equivalen(?:t|ce)|true|same|positive|proof)\b/i.test(
      instructions,
    ) ||
    /\b(?:agreement|approval|equivalen(?:t|ce)|true)\b[^\n]{0,120}\b(?:must\s+not|may\s+not|cannot|is\s+forbidden|is\s+prohibited|is\s+not\s+allowed)\b/i.test(
      instructions,
    );
  expect(refusesSynthesizedApproval).toBe(true);

  // The assignment names the explicit no-proof return path for that case.
  const explicitNoProofPath =
    /\bno[- ]proof\b[^\n]{0,180}\b(?:return|submit|yield|emit|provide|report|respond|response|result|path|outcome|answer)\b/i.test(
      instructions,
    ) ||
    /\b(?:return|submit|yield|emit|provide|report|respond\s+with)\b[^\n]{0,180}\b(?:no[- ]proof|without\s+(?:a\s+)?proof|non-?proof|no\s+equivalence)\b/i.test(
      instructions,
    ) ||
    /\b(?:return|submit|yield|emit|provide|report|set|mark|record)\b[^\n]{0,180}\bfalse\b/i.test(instructions);
  expect(explicitNoProofPath).toBe(true);
}

function synthesizedEquivalenceFinding(findings: readonly Finding[]): Finding {
  const first = findings[0]!;
  const unique = (values: readonly string[]) => [...new Set(values)];
  return {
    severity: first.severity,
    title: unique(findings.map((finding) => finding.title)).join(" / "),
    explanation: unique(findings.map((finding) => finding.explanation)).join("\n\n"),
    action: unique(findings.map((finding) => finding.action)).join("\n"),
    blocking: first.blocking,
    axes: [...new Set(findings.flatMap((finding) => finding.axes))].sort(),
    evidence: first.evidence,
    attribution: first.attribution,
  };
}

function expectEquivalenceReplacement(
  run: EquivalenceGroupRun,
  synthesized: Finding,
  verdict: "APPROVED" | "CHANGES_REQUESTED",
  changedAxes: readonly string[],
): void {
  const { result } = run;
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.terminalResults).toHaveLength(1);
  expect(result.terminalResults[0]).toBe(result.stdout);
  const output = JSON.parse(result.stdout) as {
    schemaVersion: number;
    headSha: string;
    baseSha: string;
    verdict: string;
    findings: Finding[];
    axes: Record<string, { readonly verdict: string; readonly coverage: string }>;
  };
  expect(output.schemaVersion).toBe(2);
  expect(output.headSha).toBe(result.resolve(HEAD));
  expect(output.baseSha).toBe(result.resolve(BASE));
  expect(output.verdict).toBe(verdict);
  expect(output.findings).toEqual([synthesized]);
  expect(Object.hasOwn(output.findings[0]!, "hostConfirmation")).toBeFalse();
  for (const axis of AXES) {
    const entry = output.axes[axis];
    expect(entry?.verdict).toBe(changedAxes.includes(axis) ? "CHANGES_REQUESTED" : "APPROVED");
    expect(entry?.coverage.trim().length ?? 0).toBeGreaterThan(0);
  }
  expect(result.snapshot.outcome).toBe("completed");
  expect(result.snapshot.steering).toEqual(equivalenceSteered());
  expect(result.snapshot.criticEvidence?.rejection).toBeNull();
  expect(result.requests.filter((request) => request.critic)).toHaveLength(8);
  expect(result.requests.filter((request) => request.equivalence)).toHaveLength(2);
  expectEquivalenceSteering(run);
  expectFreshEquivalenceChildren(run);
}

function expectEquivalenceSkipped(run: EquivalenceGroupRun, original: string): void {
  const { result } = run;
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(result.resolve(original));
  expect(result.terminalResults).toEqual([result.resolve(original)]);
  expect(result.snapshot.outcome).toBe("completed");
  expect(result.snapshot.steering).toEqual(steered());
  expect(result.snapshot.criticEvidence?.rejection).toBeNull();
  expect(result.requests.filter((request) => request.critic)).toHaveLength(6);
  expect(result.requests.filter((request) => request.equivalence)).toHaveLength(0);
  expect(steeringSent(result)).toEqual([]);
  expect(run.sentAssignments).toEqual([]);
  expect(run.childIdentifiers).toEqual([]);
}

function expectEquivalenceOriginalFallback(run: EquivalenceGroupRun, original: string, changed?: string): void {
  const { result } = run;
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(result.resolve(original));
  if (changed !== undefined) expect(result.stdout).not.toBe(result.resolve(changed));
  expect(result.terminalResults).toEqual([result.resolve(original)]);
  expect(result.snapshot.outcome).toBe("completed");
  expect(result.snapshot.steering).toEqual(equivalenceSteered());
  expect(result.snapshot.criticEvidence?.rejection).toBeNull();
  expect(result.requests.filter((request) => request.critic)).toHaveLength(8);
  expect(result.requests.filter((request) => request.equivalence)).toHaveLength(2);
  expectEquivalenceSteering(run);
  expectFreshEquivalenceChildren(run);
}

function expectEquivalenceCutoff(run: EquivalenceGroupRun, original: string): void {
  expectEquivalenceOriginalFallback(run, original);
  expect(run.result.guardTripped).toBeFalse();
  expect(run.result.deadlineAt).not.toBeNull();
  expect(run.result.handedOffAtWall).toBeDefined();
  expect(run.result.handedOffAtWall!).toBeLessThan(run.result.deadlineAt!);
  expect(run.result.exitedAtWall).toBeLessThan(run.result.deadlineAt!);
  expect(run.result.snapshot.equivalence).toMatchObject({
    requested: 2,
    cutoff: 1,
    fallback: 1,
    unintegrated: 1,
    confirmed: 0,
    integrated: 0,
    rejected: 0,
  });
}

test.concurrent(
  "#equiv-sdk: v4/equivalence-v1 confirms two fresh pairs and replaces a 3-axis group with the axis union",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    const synthesized = synthesizedEquivalenceFinding(findings);
    expectEquivalenceReplacement(run, synthesized, "CHANGES_REQUESTED", ["A1", "A2", "A3"]);
    const children = run.result.requests.filter((request) => request.equivalence);
    for (const request of children) {
      const user = request.users.join("\n");
      const identifiers = equivalenceChildIdentifiers(user);
      expect(identifiers).toBeDefined();
      const pair = run.snapshot.pairs.find((entry) => entry.pairId === identifiers!.pairId);
      expect(pair).toBeDefined();
      const member = findings[pair!.pairIndex]!;
      expect(user).toContain(findings[0]!.title);
      expect(user).toContain(member.title);
      expect(user).toContain(synthesized.title);
      expect(user).toContain(findings[0]!.explanation);
      expect(user).toContain(member.explanation);
      expect(user).toContain(findings[0]!.action);
      expect(user).toContain(member.action);
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: v4/equivalence-v1 merges a non-blocking P2 3-axis group without expanding the mandatory ledger",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P2");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectEquivalenceReplacement(run, synthesizedEquivalenceFinding(findings), "APPROVED", []);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: one rejected fresh pair proof keeps the frozen 3-axis originals",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => ({
        ...equivalenceProof(identifiers),
        ...(identifiers.pairId.endsWith(":1") ? { sameRootCause: false } : {}),
      }),
    });
    expectEquivalenceOriginalFallback(run, original);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: a resubmitted explanation change invalidates the proofs and returns the frozen originals",
  async () => {
    const { f1, f2, f3, findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const resubmission = analysis([{ ...f1, explanation: `${f1.explanation} Reworded.` }, f2, f3]);
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      resubmission,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectEquivalenceOriginalFallback(run, original, resubmission);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: a resubmitted finding-order change invalidates the proofs and returns the frozen originals",
  async () => {
    const { f1, f2, f3, findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const resubmission = analysis([f2, f1, f3]);
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      resubmission,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectEquivalenceOriginalFallback(run, original, resubmission);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk #a9-red: a resubmission that changes only verification keeps the frozen F_host",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const resubmission = JSON.stringify({
      ...(JSON.parse(original) as Record<string, unknown>),
      verification: ["Rechecked the three findings against the fixture."],
    });
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      resubmission,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectEquivalenceOriginalFallback(run, original, resubmission);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: a fresh pair child that yields no proof keeps the frozen 3-axis originals",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => (identifiers.pairId.endsWith(":1") ? null : equivalenceProof(identifiers)),
    });
    expectEquivalenceOriginalFallback(run, original);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk #494-red: a fresh equivalence assignment states the exact submission format, proof fields and citation verification conditions",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    const children = run.result.requests.filter((request) => request.equivalence);
    expect(children).toHaveLength(2);
    for (const request of children) {
      const user = request.users.join("\n");
      expect(user).toContain("equivalence-v1");
      expectEquivalenceAssignmentContract(user);
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk #8af-red: a fresh equivalence assignment reserves true for positively proven received pairs and explains the explicit no-proof return path",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    const children = run.result.requests.filter((request) => request.equivalence);
    expect(children).toHaveLength(2);
    for (const request of children) {
      const user = request.users.join("\n");
      expect(user).toContain("equivalence-v1");
      expectEquivalenceAssignmentNoProofContract(user);
    }
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: a missing host deadline keeps the original 3-axis findings",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      deadlineAt: null,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectEquivalenceSkipped(run, original);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: an imminent host deadline keeps the original 3-axis findings",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      deadlineAt: Date.now() + 1_000,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectEquivalenceSkipped(run, original);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: a non-integer host deadline keeps the original 3-axis findings",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      deadlineAt: Date.now() + 600_000.5,
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectEquivalenceSkipped(run, original);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk: v4/off performs no optional equivalence work and returns the original 3-axis findings",
  async () => {
    const { f1, f2, f3, submissions, original } = threeAxisEquivalentGroup("P1");
    const result = await runRealReview(
      [initialTask, awaitCritics, { text: original }],
      submittedFindingsCritic(submissions),
      undefined,
      undefined,
      { policyMode: "v4/off" },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(result.resolve(original));
    expect(result.terminalResults).toEqual([result.resolve(original)]);
    expect(result.snapshot.outcome).toBe("completed");
    expect(result.snapshot.steering).toEqual(steered());
    expect(result.snapshot.criticEvidence?.rejection).toBeNull();
    expect(result.requests.filter((request) => request.critic)).toHaveLength(6);
    expect(result.requests.filter((request) => request.equivalence)).toHaveLength(0);
    for (const request of result.requests) {
      expect(request.system).not.toContain("Optional equivalence work (v4/equivalence-v1)");
    }
    const parsed = JSON.parse(result.stdout) as { findings: Finding[] };
    expect(parsed.findings).toEqual([f1, f2, f3]);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-cutoff: a stalled optional equivalence child preserves the original stdout before the outer deadline",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => equivalenceProof(identifiers),
      stall: "child",
      deadlineInMs: EQUIVALENCE_CUTOFF_DEADLINE_MS,
      deadlineGuardMs: EQUIVALENCE_CUTOFF_GUARD_MS,
    });
    expectEquivalenceCutoff(run, original);
    const coordinator = run.result.requests.filter((request) => !request.critic);
    expect(coordinator).toHaveLength(5);
    expect(coordinator.at(-1)?.toolResults).toHaveLength(3);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-cutoff: a stalled coordinator follow-up response preserves the original stdout before the outer deadline",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => equivalenceProof(identifiers),
      stall: "coordinator-followup",
      deadlineInMs: EQUIVALENCE_CUTOFF_DEADLINE_MS,
      deadlineGuardMs: EQUIVALENCE_CUTOFF_GUARD_MS,
    });
    expectEquivalenceCutoff(run, original);
    const coordinator = run.result.requests.filter((request) => !request.critic);
    expect(coordinator).toHaveLength(6);
    expect(coordinator.at(-1)?.toolResults).toHaveLength(4);
  },
  RUN_TIMEOUT,
);

// #76-red regressions: an immediate provider error on the optional follow-up keeps
// the frozen F_host without extra steering, while a resubmission that still fails an
// existing gate keeps that gate's rejection path instead of succeeding as F_host.
test.concurrent(
  "#equiv-sdk #76-red: an immediate provider error on the optional follow-up keeps F_host with no extra steering",
  async () => {
    const { findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      proofFor: (identifiers) => equivalenceProof(identifiers),
      resubmissionError: true,
      afterResubmission: [providerErrorTurn, providerErrorTurn],
    });
    expectEquivalenceOriginalFallback(run, original);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk #76-red: a resubmission that omits a blocking P1 keeps the existing substance rejection",
  async () => {
    const { f2, f3, findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const omitted = analysis([f2, f3]);
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      resubmission: omitted,
      afterResubmission: [{ text: omitted }],
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectFailed(
      run.result,
      "Review analysis repair changed its findings or verdict after 2 steering turns",
      steered({ equivalence: 1, substance: 1 }, "substance"),
    );
    const messages = steeringSent(run.result);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("Restore every earlier finding");
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk #76-red: a resubmission with a tampered citation keeps the existing evidence rejection",
  async () => {
    const { f1, f2, f3, findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const tampered = analysis([{ ...f1, evidence: { ...f1.evidence, quote: "  return a + b;" } }, f2, f3]);
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      resubmission: tampered,
      afterResubmission: [{ text: tampered }, { text: tampered }],
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectFailed(
      run.result,
      "Review analysis finding evidence does not match the admitted source after 3 steering turns",
      steered({ equivalence: 1, evidence: 2 }, "evidence"),
    );
    const messages = steeringSent(run.result);
    expect(messages).toHaveLength(3);
    expect(messages.at(-1)).toContain("quotes text not present in src/app.ts at head");
  },
  RUN_TIMEOUT,
);

// #69-red regressions: the optional equivalence path must close at the first
// required gate, so a recovery provider error cannot hand back F_host and an
// exact F_model resubmission cannot bypass constrained citation repair.
test.concurrent(
  "#equiv-sdk #69-red: a provider error after an omitted blocking P1 recovery does not return F_host",
  async () => {
    const { f2, f3, findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const omitted = analysis([f2, f3]);
    let recoveryProviderErrors = 0;
    let finalProviderErrors = 0;
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      resubmission: omitted,
      afterResubmission: [
        () => {
          recoveryProviderErrors += 1;
          return providerErrorResponse();
        },
        () => {
          finalProviderErrors += 1;
          return providerErrorResponse();
        },
      ],
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectFailed(
      run.result,
      "Review analysis did not produce a terminal assistant result after 3 steering turns",
      steered({ equivalence: 1, substance: 1, final_message: 1 }, "final_message"),
    );
    const messages = steeringSent(run.result);
    expect(messages).toHaveLength(3);
    expect(messages[1]).toContain("Restore every earlier finding");
    expect(messages[2]).toContain("Return exactly one JSON object");
    expect(recoveryProviderErrors).toBeGreaterThan(0);
    expect(finalProviderErrors).toBeGreaterThan(0);
  },
  RUN_TIMEOUT,
);

test.concurrent(
  "#equiv-sdk #69-red: an F_model resubmission cannot succeed through constrained citation recovery",
  async () => {
    const { f1, f2, f3, findings, submissions, original } = threeAxisEquivalentGroup("P1");
    const changed = analysis([
      { ...f1, evidence: { ...f1.evidence, quote: "  return a + b;" } },
      { ...f2, explanation: `${f2.explanation} Reworded.` },
      f3,
    ]);
    let fModelResubmissions = 0;
    const fModelTurn: CoordinatorTurn = () => {
      fModelResubmissions += 1;
      return { text: original };
    };
    const run = await runEquivalenceGroup({
      findings,
      submissions,
      original,
      resubmission: changed,
      afterResubmission: [fModelTurn, fModelTurn],
      proofFor: (identifiers) => equivalenceProof(identifiers),
    });
    expectFailed(
      run.result,
      "Review analysis repair changed its findings or verdict after 3 steering turns",
      steered({ equivalence: 1, evidence: 1, substance: 1 }, "substance"),
    );
    const messages = steeringSent(run.result);
    expect(messages).toHaveLength(3);
    expect(messages[1]).toContain("quotes text not present in src/app.ts at head");
    expect(messages[1]).toContain("Change only the listed findings' evidence");
    expect(messages[2]).toContain("Restore every earlier finding");
    expect(fModelResubmissions).toBe(2);
  },
  RUN_TIMEOUT,
);
