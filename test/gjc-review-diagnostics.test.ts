import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import type { SubagentLifecyclePayload, SubagentProgressPayload } from "@gajae-code/coding-agent/task/types";
import {
  parseReviewExecutionDiagnostics,
  REVIEW_DIAGNOSTIC_EVENT_LIMIT,
  ReviewDiagnosticsObserver,
  type ReviewExecutionDiagnostics,
} from "../src/runtime/gjc-review-diagnostics.js";
import { startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

const secret = "credential-secret-prose-DO-NOT-RETAIN";
const sessionId = "df5311b2-3a0e-4e3b-bc34-a1d2e3f45678";

function fixture() {
  let time = 0;
  let writes = 0;
  let saved: ReviewExecutionDiagnostics | undefined;
  const observer = new ReviewDiagnosticsObserver(
    (snapshot) => {
      writes += 1;
      saved = snapshot;
    },
    () => time,
  );
  return {
    observer,
    advance: (ms: number) => {
      time += ms;
    },
    saved: () => saved!,
    writes: () => writes,
  };
}

test("real SDK event types retain only closed metadata across coordinator and child channels", () => {
  const { observer, advance, saved } = fixture();
  const toolStart = {
    type: "tool_execution_start",
    toolCallId: secret,
    toolName: "read",
    args: { path: secret },
    intent: secret,
  } satisfies AgentSessionEvent;
  const toolEnd = {
    type: "tool_execution_end",
    toolCallId: secret,
    toolName: "read",
    result: { content: secret, credential: secret },
    isError: true,
  } satisfies AgentSessionEvent;
  const lifecycle = {
    id: secret,
    agent: "critic",
    agentSource: "bundled",
    description: secret,
    status: "started",
    index: 0,
    sessionFile: secret,
  } satisfies SubagentLifecyclePayload;
  const progress = {
    index: 0,
    agent: "critic",
    agentSource: "bundled",
    task: secret,
    assignment: secret,
    sessionFile: secret,
    progress: {
      index: 0,
      id: secret,
      agent: "critic",
      agentSource: "bundled",
      status: "running",
      task: secret,
      assignment: secret,
      description: secret,
      lastIntent: secret,
      currentTool: "bash",
      currentToolArgs: secret,
      recentTools: [{ tool: secret, args: secret, endMs: 9 }],
      recentOutput: [secret],
      toolCount: 9,
      tokens: 99,
      cost: 7,
      durationMs: 8,
      modelOverride: secret,
      retryState: {
        attempt: 1,
        maxAttempts: 2,
        kind: "provider_error",
        provider: secret,
        delayMs: 9,
        errorMessage: secret,
        startedAtMs: 0,
      },
    },
  } satisfies SubagentProgressPayload;
  observer.setSessionId(sessionId);
  observer.stage("prompt");
  observer.observeSession(toolStart);
  advance(50);
  observer.observeSession(toolEnd);
  observer.observeLifecycle(lifecycle);
  observer.observeChildEvent({ index: 0, agent: "critic", task: secret, assignment: secret, event: toolStart });
  observer.observeChildEvent({ index: 0, agent: secret, event: { ...toolEnd, toolName: secret } });
  observer.observeSession({
    type: "message_start",
    message: { role: "user", content: secret, timestamp: 0 },
  } satisfies AgentSessionEvent);
  observer.observeChildEvent({
    agent: "critic",
    event: {
      type: "message_update",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: secret },
          { type: "text", text: secret },
        ],
      },
      assistantMessageEvent: { type: "thinking_delta", delta: secret },
      providerState: secret,
    },
  });
  observer.observeChildEvent({
    agent: "critic",
    event: {
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: secret, content: secret },
    },
  });
  observer.observeProgress(progress);
  observer.observeSession({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: secret });
  advance(1_000);
  observer.checkpoint();
  const snapshot = parseReviewExecutionDiagnostics(saved());
  const serialized = JSON.stringify(snapshot);
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toContain("provider");
  expect(serialized).not.toContain("assignment");
  expect(serialized).not.toContain("tokens");
  expect(serialized).not.toContain("toolCallId");
  expect(snapshot.sessionId).toBe(sessionId);
  expect(snapshot.stage).toBe("retry_wait");
  expect(snapshot.elapsedMs - snapshot.aggregates[0]!.stageStartedAtMs).toBe(1_000);
  expect(snapshot.aggregates[0]!.stageDurationsMs[snapshot.stageNames.indexOf("retry_wait")]).toBe(1_000);
  expect(snapshot.aggregates[0]!.tools[0]).toEqual({ name: "read", started: 1, ended: 1, errors: 1 });
  expect(snapshot.aggregates[1]!.stage).toBe("retry_wait");
  expect(snapshot.aggregates[1]!.lifecycle.started).toBe(1);
  expect(snapshot.aggregates[1]!.assistantStops.error).toBe(1);
  expect(snapshot.aggregates[6]!.tools[6]!.ended).toBe(1);
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(32_768);
});

test("bounded aggregate memory, event cap and omission count survive hostile high-cardinality child traffic", () => {
  const { observer, saved, writes } = fixture();
  for (let index = 0; index < REVIEW_DIAGNOSTIC_EVENT_LIMIT + 17; index += 1) {
    observer.observeChildEvent({
      agent: `${secret}-${index}`,
      index,
      event: { type: `${secret}-${index}`, payload: secret },
    });
  }
  observer.finish("error");
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.observedEvents).toBe(REVIEW_DIAGNOSTIC_EVENT_LIMIT);
  expect(snapshot.omittedEvents).toBe(17);
  expect(snapshot.aggregates).toHaveLength(7);
  expect(writes()).toBe(2);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(32_768);
  expect(JSON.stringify(snapshot)).not.toContain(secret);
});

test("stream updates debounce but terminal and abort checkpoints persist immediately", () => {
  const { observer, advance, saved, writes } = fixture();
  observer.stage("prompt");
  for (let i = 0; i < 200; i += 1) {
    observer.observeSession({
      type: "tool_execution_update",
      toolCallId: secret,
      toolName: "bash",
      args: secret,
      partialResult: secret,
    });
  }
  expect(writes()).toBe(1);
  advance(1_000);
  observer.checkpoint();
  expect(writes()).toBe(2);
  observer.observeSession({ type: "agent_end", messages: [], stopReason: "cancelled" });
  expect(writes()).toBe(3);
  observer.abort();
  observer.finish("aborted");
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.outcome).toBe("aborted");
  expect(snapshot.abortRequested).toBeTrue();
  expect(snapshot.terminalAssistantAccepted).toBeFalse();
  expect(snapshot.aggregates[0]!.terminal.cancelled).toBe(1);
  expect(snapshot.aggregates[0]!.status).toBe("aborted");
});

test("successful terminal snapshot and SDK child lifecycle failures remain separate evidence", () => {
  const { observer, saved } = fixture();
  observer.setSessionId(secret);
  observer.observeLifecycle({ agent: "critic", status: "failed", id: secret, description: secret });
  observer.observeSession({ type: "agent_end", messages: [], stopReason: "completed" });
  observer.finish("completed", true);
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.sessionId).toBeNull();
  expect(snapshot.outcome).toBe("completed");
  expect(snapshot.terminalAssistantAccepted).toBeTrue();
  expect(snapshot.aggregates[0]!.terminal.completed).toBe(1);
  expect(snapshot.aggregates[1]!.lifecycle.failed).toBe(1);
  expect(snapshot.aggregates[1]!.status).toBe("failed");
  snapshot.aggregates[0]!.observations = 999;
  expect(observer.snapshot().aggregates[0]!.observations).toBe(1);
});

test("strict host parser rejects extra keys, arbitrary strings, malformed shapes, invalid numeric bounds and impossible counts", () => {
  const { observer } = fixture();
  observer.finish("completed", true);
  const mutations: Array<(value: Record<string, any>) => void> = [
    (value) => {
      value.secret = secret;
    },
    (value) => {
      value.schema = secret;
    },
    (value) => {
      value.sessionId = secret;
    },
    (value) => {
      value.stage = secret;
    },
    (value) => {
      value.outcome = secret;
    },
    (value) => {
      value.elapsedMs = Infinity;
    },
    (value) => {
      value.elapsedMs = -1;
    },
    (value) => {
      value.omittedEvents = Number.MAX_SAFE_INTEGER + 1;
    },
    (value) => {
      value.observedEvents = REVIEW_DIAGNOSTIC_EVENT_LIMIT + 1;
    },
    (value) => {
      value.eventLimit = 1;
    },
    (value) => {
      value.eventNames[0] = secret;
    },
    (value) => {
      value.stageNames[0] = secret;
    },
    (value) => {
      value.aggregates.push(value.aggregates[0]);
    },
    (value) => {
      value.aggregates[0].role = secret;
    },
    (value) => {
      value.aggregates[0].status = secret;
    },
    (value) => {
      value.aggregates[0].stageDurationsMs[0] = -1;
    },
    (value) => {
      value.aggregates[0].payload = secret;
    },
    (value) => {
      value.aggregates[0].tools[0].name = secret;
    },
    (value) => {
      value.aggregates[0].tools[0].errors = 1;
    },
    (value) => {
      value.aggregates[0].events[0] = 1;
    },
    (value) => {
      value.aggregates[0].lifecycle.started = NaN;
    },
    (value) => {
      value.aggregates[0].terminal.failed = 0.5;
    },
    (value) => {
      value.outcome = "error";
    },
  ];
  for (const mutate of mutations) {
    const value = observer.snapshot();
    mutate(value);
    expect(() => parseReviewExecutionDiagnostics(value)).toThrow("Invalid review execution diagnostics");
  }
  for (const value of [null, [], {}, secret]) expect(() => parseReviewExecutionDiagnostics(value)).toThrow();
});

test("checkpoint writer failures propagate instead of claiming a completed checkpoint", () => {
  const observer = new ReviewDiagnosticsObserver(() => {
    throw new Error("writer failed");
  });
  expect(() => observer.finish("completed", true)).toThrow("writer failed");
});

async function runAdapter(
  failWriter: boolean,
  rejectAbort = false,
  mode: "ok" | "tool" | "error" | "aborted" = "ok",
  critics: "complete" | "none" | "missing" | "failed" | "no_yield" | "late" = "complete",
  diagnosticsEnabled = true,
) {
  const cwd = await mkdtemp(join(tmpdir(), "parang-sdk-diagnostics-"));
  let handoff: Awaited<ReturnType<typeof startReviewTerminalHandoff>> | undefined;
  const terminalResults: string[] = [];
  try {
    handoff = await startReviewTerminalHandoff(
      (text) => {
        terminalResults.push(text);
      },
      () => {
        throw new Error("Unexpected invalid terminal fixture");
      },
    );
    const preload = join(cwd, "fixture.ts");
    const evidence = join(cwd, "host-checkpoint.json");
    const disposed = join(cwd, "disposed");
    const processModule = fileURLToPath(new URL("../src/runtime/gjc-review-process.ts", import.meta.url));
    const writerModule = fileURLToPath(new URL("../src/runtime/review-diagnostic-store.ts", import.meta.url));
    await writeFile(
      preload,
      `import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
mock.module(${JSON.stringify(writerModule)}, () => ({ writeReviewExecutionDiagnostics: (path, value) => {
  if (${failWriter} && value.observedEvents > 0) throw new Error("checkpoint failure");
  writeFileSync(path, JSON.stringify(value));
} }));
mock.module(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent"))}, () => ({ SessionManager: { inMemory: () => ({}) } }));
mock.module(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent/sdk"))}, () => ({ createAgentSession: async () => {
  if (process.env.PARANG_REVIEW_DIAGNOSTIC_PATH || process.env.PARANG_REVIEW_TERMINAL_SOCKET) throw new Error("Host custody path leaked to SDK");
  let listener;
  let statuses = [];
  const handlers = new Map();
  const session = {
    sessionId: ${JSON.stringify(sessionId)}, state: { messages: [] },
    subscribe: (fn) => { listener = fn; return () => { listener = undefined; }; },
    getSubagentLifecycleStatuses: () => statuses,
    activateModelProfileForControl: async () => true,
    prompt: async () => {
      listener({ type: "agent_start" });
      const final = { role: "assistant", stopReason: ${JSON.stringify(mode === "error" ? "error" : mode === "aborted" ? "aborted" : "stop")}, content: [{ type: "text", text: ${JSON.stringify(mode === "ok" && critics === "complete" ? "terminal-only-result" : JSON.stringify({ schemaVersion: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), verdict: "APPROVED", summary: secret, findings: [], verification: [], limitations: [], axes: Object.fromEntries(["A1", "A2", "A3", "A4", "A5"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Reviewed." }])) }))} }, ...(${JSON.stringify(mode)} === "tool" ? [{ type: "toolCall", id: "call", name: "read", arguments: {} }] : [])] };
      if (${JSON.stringify(critics)} === "late") {
        session.state.messages.push(final);
        listener({ type: "message_end", message: final });
      }
      if (${JSON.stringify(critics)} !== "none") {
        const axes = ["A1", "A2", "A3", "A4", "A5"];
        listener({ type: "tool_execution_start", toolName: "task", toolCallId: "initial", args: {
          agent: "critic", tasks: axes.map(id => ({ id, description: id, inheritContext: "none", assignment: ${JSON.stringify(secret)} })),
          spawnPlan: { whyParallel: "Independent axes", whyNotLocal: "Critic analysis required", independence: "No shared conclusions", expectedReceiptShape: "Structured findings", maxInlineTokens: 2000 },
        } });
        for (const [index, axis] of axes.entries()) {
          if (${JSON.stringify(critics)} === "missing" && index === 4) break;
          const id = "0-Session123." + index + "-" + axis;
          const failed = ${JSON.stringify(critics)} === "failed" && index === 4;
          handlers.get("task:subagent:lifecycle")?.({ agent: "critic", status: "started", id, index: 0, description: ${JSON.stringify(secret)} });
          handlers.get("task:subagent:progress")?.({ agent: "critic", progress: { id, agent: "critic", status: failed ? "failed" : "completed", extractedToolData: { yield: ${JSON.stringify(critics)} === "no_yield" ? [] : [{ status: "success", data: { evidence: ${JSON.stringify(secret)} } }] } } });
          handlers.get("task:subagent:lifecycle")?.({ agent: "critic", status: failed ? "failed" : "completed", id, index: 0 });
        }
        statuses = [${JSON.stringify(critics)} === "missing" ? "queued" : "completed"];
      }
      listener({ type: "tool_execution_start", toolName: "read", toolCallId: ${JSON.stringify(secret)}, args: ${JSON.stringify(secret)} });
      if (${JSON.stringify(critics)} !== "late") {
        session.state.messages.push(final);
        listener({ type: "message_end", message: final });
      }
    },
    abort: async () => {
      if (${rejectAbort}) { await new Promise((resolve) => setTimeout(resolve, 1)); throw new Error("abort cleanup failure"); }
    },
    dispose: async () => { await new Promise((resolve) => setTimeout(resolve, 25)); writeFileSync(${JSON.stringify(disposed)}, "disposed"); },
  };
  return { session, eventBus: { on: (channel, fn) => { handlers.set(channel, fn); return () => handlers.delete(channel); } } };
} }));
`,
    );
    const child = Bun.spawn([process.execPath, "--preload", preload, processModule, "review-low"], {
      cwd,
      env: {
        ...process.env,
        GJC_CODING_AGENT_DIR: cwd,
        PARANG_REVIEW_DIAGNOSTIC_PATH: diagnosticsEnabled ? evidence : undefined,
        PARANG_REVIEW_TERMINAL_SOCKET: diagnosticsEnabled ? handoff.path : undefined,
      },
      stdin: new Blob(["host prompt"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const snapshot = diagnosticsEnabled
      ? parseReviewExecutionDiagnostics(JSON.parse(await readFile(evidence, "utf8")))
      : undefined;
    expect(await readFile(disposed, "utf8")).toBe("disposed");
    expect(JSON.stringify(snapshot ?? {})).not.toContain(secret);
    return { stdout, stderr, exitCode, snapshot, terminalResults };
  } finally {
    await handoff?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

test("SDK adapter removes host path before creation, writes sanitized checkpoints and leaves terminal stdout unchanged", async () => {
  const result = await runAdapter(false);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("terminal-only-result");
  expect(result.stderr).toBe("");
  expect(result.snapshot?.outcome).toBe("completed");
  expect(result.snapshot?.sessionId).toBe(sessionId);
  expect(result.snapshot?.aggregates[1]?.lifecycle.completed).toBe(5);
  expect(result.terminalResults).toEqual(["terminal-only-result"]);
});

test("SDK hook checkpoint failure aborts and fails adapter without terminal stdout while disposing session", async () => {
  const result = await runAdapter(true);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Review execution diagnostic checkpoint failed");
  expect(result.snapshot?.terminalAssistantAccepted).toBeFalse();
});

test("rejecting SDK diagnostic abort is observed and delayed disposal still completes without stdout", async () => {
  const result = await runAdapter(true, true);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Review execution diagnostic checkpoint failed");
  expect(result.stderr).not.toContain("Unhandled");
  expect(result.snapshot?.terminalAssistantAccepted).toBeFalse();
});

test.each([
  "tool",
  "error",
  "aborted",
] as const)("schema-valid JSON in a rejected %s message never reaches the terminal handoff", async (mode) => {
  const result = await runAdapter(false, false, mode);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.terminalResults).toEqual([]);
  expect(result.snapshot?.terminalAssistantAccepted).toBeFalse();
});

test.each([
  "none",
  "missing",
  "failed",
  "no_yield",
  "late",
] as const)("schema-valid APPROVED synthesis with %s critic evidence never reaches handoff or stdout", async (critics) => {
  const result = await runAdapter(false, false, "ok", critics);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Review required critic evidence is incomplete or invalid");
  expect(result.terminalResults).toEqual([]);
  expect(result.snapshot?.outcome).toBe("error");
  expect(result.snapshot?.terminalAssistantAccepted).toBeFalse();
});

test("mandatory critic gate remains active with diagnostics disabled", async () => {
  const result = await runAdapter(false, false, "ok", "none", false);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Review required critic evidence is incomplete or invalid");
  expect(result.snapshot).toBeUndefined();
  expect(result.terminalResults).toEqual([]);
});
