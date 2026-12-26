import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  controllerWorktreeMarker,
  reclaimAuthorizedControllerWorktree,
} from "../src/runtime/gjc-controller-worktree.js";
import { ReviewDiagnosticsObserver } from "../src/runtime/gjc-review-diagnostics.js";
import { bunCommandRunner } from "../src/runtime/production-command.js";
import {
  createReviewDiagnosticStore,
  finalizeReviewDiagnosticsForCleanup,
  pruneReviewDiagnostics,
  REVIEW_DIAGNOSTIC_MAX_AGE_MS,
  REVIEW_DIAGNOSTIC_MAX_BYTES,
  REVIEW_DIAGNOSTIC_MAX_FILES,
  writeReviewExecutionDiagnostics,
} from "../src/runtime/review-diagnostic-store.js";
import { sendReviewTerminalAnalysis, startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

let root: string;
let pendingTestWork: Promise<void> | undefined;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "parang-retained-evidence-"));
});
afterEach(async () => {
  const ownedRoot = root;
  const pending = pendingTestWork;
  await pending;
  await rm(ownedRoot, { recursive: true, force: true });
});
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
function create(attemptId = "claim", environment = {}, workspaceRoot = root) {
  return createReviewDiagnosticStore({
    workspaceRoot,
    checkoutName: `acme-widget-pr7-a${attemptId}`,
    jobId: "job",
    attemptId,
    headSha,
    baseSha,
    environment,
  });
}
function analysis(summary = "Inspected source.") {
  return JSON.stringify({
    schemaVersion: 2,
    headSha,
    baseSha,
    verdict: "APPROVED",
    summary,
    findings: [],
    verification: [],
    limitations: [],
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [
        axis,
        { verdict: "APPROVED", coverage: "Read immutable changes." },
      ]),
    ),
  });
}
function legacyAnalysisV1(summary = "Legacy interrupted analysis.", blocking = false) {
  return {
    schemaVersion: 1 as const,
    headSha,
    baseSha,
    verdict: blocking ? "CHANGES_REQUESTED" : "APPROVED",
    summary,
    findings: blocking
      ? [
          {
            severity: "P1" as const,
            title: "Legacy blocking defect",
            explanation: "The old checkpoint recorded a blocking finding.",
            action: "Preserve the original verdict.",
            blocking: true,
            axes: ["A2"],
            evidence: {
              revision: "head" as const,
              path: "src/legacy.ts",
              startLine: 1,
              endLine: 1,
              quote: "export const legacy = true;",
            },
          },
        ]
      : [],
    verification: [] as string[],
    limitations: [] as string[],
    axes: {
      A1: { verdict: "APPROVED", coverage: "Read immutable changes." },
      A2: { verdict: blocking ? "CHANGES_REQUESTED" : "APPROVED", coverage: "Read immutable changes." },
      A3: { verdict: "APPROVED", coverage: "Read immutable changes." },
      A4: { verdict: "APPROVED", coverage: "Read immutable changes." },
      A5: { verdict: "APPROVED", coverage: "Read immutable changes." },
    },
  };
}

function attributedAnalysis(secret: string) {
  return JSON.stringify({
    schemaVersion: 2,
    headSha,
    baseSha,
    verdict: "CHANGES_REQUESTED",
    summary: "Attributed synthetic finding.",
    findings: [
      {
        severity: "P1",
        title: "Attributed synthetic defect",
        explanation: "The fixture places the synthetic secret only in v2 attribution strings.",
        action: "Mask every attribution string.",
        blocking: true,
        axes: ["A2"],
        evidence: {
          revision: "head",
          path: "src/fixture.ts",
          startLine: 1,
          endLine: 1,
          quote: "export const fixture = true;",
        },
        attribution: {
          trigger: `Trigger ${secret}`,
          before: `Before ${secret}`,
          after: `After ${secret}`,
          causalPath: `Path ${secret}`,
          anchors: [
            {
              revision: "head",
              path: `src/${secret}.ts`,
              startLine: 1,
              endLine: 1,
              quote: `Quote ${secret}`,
            },
          ],
        },
      },
    ],
    verification: [],
    limitations: [],
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [
        axis,
        {
          verdict: axis === "A2" ? "CHANGES_REQUESTED" : "APPROVED",
          coverage: "Read immutable changes.",
        },
      ]),
    ),
  });
}
async function seedPastDiagnostic() {
  const directory = join(root, ".review-diagnostics");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${sha256Hex("previous-review-checkout")}.json`);
  const content = JSON.stringify({
    schemaVersion: 1,
    outcome: "completed",
    stage: "publication",
    retainedMarker: "past-diagnostic-75",
  });
  await writeFile(path, content, { mode: 0o600 });
  return { path, content };
}

test("structured result and execution metadata survive checkout deletion without private transcripts", async () => {
  const checkout = join(root, "checkout");
  await mkdir(checkout);
  await writeFile(join(checkout, "private-transcript"), "must never be copied");
  const evidence = create("claim", { GH_TOKEN: "host-secret-1234" });
  let time = 0;
  const observer = new ReviewDiagnosticsObserver(
    (snapshot) => writeReviewExecutionDiagnostics(evidence.executionPath, snapshot),
    () => time,
  );
  observer.stage("prompt");
  observer.observeLifecycle({ id: "private-child-id", agent: "critic", status: "started" });
  for (let i = 0; i < 100_001; i += 1)
    observer.observeChildEvent({ agent: "critic", event: { type: "message_update", message: "private-stream" } });
  time = 5_000;
  observer.observeLifecycle({ id: "private-child-id", agent: "critic", status: "completed" });
  observer.observeChildEvent({
    agent: "critic",
    event: { type: "tool_execution_start", toolName: "read", args: { secret: "tool-secret" } },
  });
  observer.finish("completed", true);
  evidence.stage("parse");
  evidence.captureResult(
    analysis(
      'host-secret-1234 Bearer unrecognized-credential ghp_0123456789012345 password="source-secret" https://name:password@host.invalid',
    ),
  );
  evidence.finish("completed");
  await rm(checkout, { recursive: true });
  const text = await readFile(evidence.path, "utf8");
  for (const secret of [
    "host-secret-1234",
    "unrecognized-credential",
    "ghp_0123456789012345",
    "source-secret",
    "name:password",
    "tool-secret",
    "private-child-id",
    "private-stream",
    "must never be copied",
  ])
    expect(text).not.toContain(secret);
  const record = JSON.parse(text);
  expect(record).toMatchObject({
    outcome: "completed",
    stage: "parse",
    analysis: { verdict: "APPROVED" },
    execution: { terminalAssistantAccepted: true, outcome: "completed" },
  });
  expect(record.execution.childLifecycle).toEqual({
    runLimit: 64,
    omittedEvents: 0,
    unmatchedEvents: 0,
    runs: [
      {
        idDigest: sha256Hex("private-child-id"),
        role: "critic",
        startedAtMs: 0,
        endedAtMs: 5_000,
        status: "completed",
      },
    ],
  });
  expect(record.execution.observedEvents).toBe(100_004);
  expect(record.jobId).toBeUndefined();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(REVIEW_DIAGNOSTIC_MAX_BYTES);
  expect((await readdir(join(root, ".review-diagnostics"))).length).toBe(1);
});

test("checkout policy blocked diagnostics retain host execution identity without analysis or failure metadata", async () => {
  const evidence = create();
  evidence.stage("session");
  evidence.finish("blocked");
  const text = await readFile(evidence.path, "utf8");
  const retained = JSON.parse(text);
  expect(retained).toMatchObject({
    schemaVersion: 1,
    outcome: "blocked",
    stage: "session",
    headSha,
    baseSha,
    jobDigest: sha256Hex("job"),
    attemptDigest: sha256Hex("claim"),
  });
  for (const field of ["analysis", "execution", "rejection", "resultRejected", "verdict", "jobId", "attemptId"])
    expect(retained[field]).toBeUndefined();
  expect(await Bun.file(evidence.executionPath).exists()).toBeFalse();
  expect((await readdir(join(root, ".review-diagnostics"))).sort()).toEqual([
    `${sha256Hex("acme-widget-pr7-aclaim")}.json`,
  ]);
});

test("checkout policy blocked diagnostic checkpoint remains recoverable after interrupted producer removal", async () => {
  const evidence = create();
  evidence.stage("session");
  const originalUnlink = fs.unlinkSync;
  const interruption = new Error("fixture producer removal interrupted");
  const unlink = spyOn(fs, "unlinkSync").mockImplementation((path) => {
    if (path === evidence.executionPath) throw interruption;
    originalUnlink(path);
  });
  try {
    expect(() => evidence.finish("blocked")).toThrow(interruption.message);
  } finally {
    unlink.mockRestore();
  }
  expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({ outcome: "blocked", stage: "session" });
  expect(await Bun.file(evidence.executionPath).exists()).toBeTrue();
  expect(() => finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim")).not.toThrow();
  const retained = JSON.parse(await readFile(evidence.path, "utf8"));
  expect(retained).toMatchObject({ outcome: "blocked", stage: "session" });
  expect(retained.analysis).toBeUndefined();
  expect(retained.execution).toBeUndefined();
  expect(retained.rejection).toBeUndefined();
  expect(await Bun.file(evidence.executionPath).exists()).toBeFalse();
  expect(() => finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim")).not.toThrow();
});

for (const outcome of ["failed", "timeout", "cancelled"] as const) {
  test(`${outcome} retains stage and rejection metadata, not malformed output or exception prose`, async () => {
    const evidence = create();
    evidence.stage("session");
    evidence.captureResult("APPROVED secret unsupported prose");
    evidence.finish(outcome, new Error("credential=top-secret tool output"));
    const text = await readFile(evidence.path, "utf8");
    expect(text).not.toContain("top-secret");
    expect(text).not.toContain("unsupported prose");
    expect(JSON.parse(text)).toMatchObject({
      outcome,
      stage: "session",
      resultRejected: true,
      rejection: { kind: "execution" },
    });
    expect(JSON.parse(text).analysis).toBeUndefined();
  });
}

test("incomplete and oversized structured results are not retained as approvals", async () => {
  for (const [index, output] of [JSON.stringify({ verdict: "APPROVED" }), analysis("x".repeat(70_000))].entries()) {
    const evidence = create(`claim-${index}`);
    evidence.captureResult(output);
    evidence.finish("failed");
    const record = JSON.parse(await readFile(evidence.path, "utf8"));
    expect(record.resultRejected).toBeTrue();
    expect(record.analysis).toBeUndefined();
  }
});

test("a rejected structured result retains its rule and location, not the model text", async () => {
  const evidence = create();
  const value = JSON.parse(analysis());
  value.findings = [{ severity: "P9", title: "private-title-text" }];
  evidence.captureResult(JSON.stringify(value));
  evidence.finish("failed");
  const text = await readFile(evidence.path, "utf8");
  expect(JSON.parse(text)).toMatchObject({
    resultRejected: true,
    resultRejection: "fields",
    resultRejectionRule: "missing_field",
    resultRejectionPath: "findings[0].explanation",
  });
  expect(text).not.toContain("private-title-text");
});

test("valid final analysis remains diagnostic evidence when execution later fails", async () => {
  const evidence = create();
  evidence.stage("session");
  evidence.captureResult(analysis());
  evidence.finish("failed", new Error("teardown failed"));
  expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({
    outcome: "failed",
    stage: "session",
    analysis: { verdict: "APPROVED" },
    rejection: { kind: "execution" },
  });
});

test("acknowledged handoff applies host-only secrets before its first durable write and preserves malformed diagnostics", async () => {
  const hostSecret = "host-only-secret-not-in-producer-environment";
  const evidence = create("claim", { GH_TOKEN: hostSecret });
  const handoff = await startReviewTerminalHandoff(evidence.captureResult, evidence.rejectTerminalResult);
  try {
    await sendReviewTerminalAnalysis(handoff.path, analysis(hostSecret));
    handoff.assertRetained();
    expect(await readFile(evidence.path, "utf8")).not.toContain(hostSecret);
  } finally {
    await handoff.close();
  }
  evidence.finish("timeout");
  expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({
    outcome: "timeout",
    analysis: { verdict: "APPROVED" },
  });
  const malformed = create("malformed");
  const invalidHandoff = await startReviewTerminalHandoff(malformed.captureResult, malformed.rejectTerminalResult);
  try {
    await sendReviewTerminalAnalysis(invalidHandoff.path, "private tool prose, not final JSON");
  } finally {
    await invalidHandoff.close();
  }
  malformed.finish("cancelled");
  const rejected = await readFile(malformed.path, "utf8");
  expect(JSON.parse(rejected).analysis).toBeUndefined();
  expect(JSON.parse(rejected)).toMatchObject({
    resultRejected: true,
    resultRejection: "json",
    resultRejectionRule: "not_json",
    resultBytes: 34,
  });
  expect(JSON.parse(rejected).resultRejectionPath).toBeUndefined();
  expect(JSON.parse(rejected).resultDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(rejected).not.toContain("private tool prose");
});

test("real command cancellation during SDK disposal retains the already-produced structured result", async () => {
  const hostSecret = "host-only-secret-not-in-producer-environment";
  const evidence = create("claim", { GH_TOKEN: hostSecret });
  const handoff = await startReviewTerminalHandoff(evidence.captureResult, evidence.rejectTerminalResult);
  evidence.stage("session");
  const marker = join(root, "disposing");
  const preload = join(root, "sdk-fixture.ts");
  const processModule = fileURLToPath(new URL("../src/runtime/gjc-review-process.ts", import.meta.url));
  const attributionModule = fileURLToPath(new URL("../src/review/attribution.ts", import.meta.url));
  const attributionMetadata = JSON.stringify({
    repositoryId: "R_fixture",
    headSha,
    baseSha,
    mergeBaseSha: "c".repeat(40),
  });
  await writeFile(
    preload,
    `import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
mock.module(${JSON.stringify(attributionModule)}, () => ({
  validateAttributions: async () => [],
  // Imported by attribution-gate; the finding-less fixture analyses never call it.
  attributionWitnessDigest: () => "0".repeat(64),
}));
mock.module(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent"))}, () => ({ SessionManager: { inMemory: () => ({}) } }));
mock.module(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent/sdk"))}, () => ({ createAgentSession: async () => {
  let listener;
  const handlers = new Map();
  let statuses = [];
  const session = {
    agent: {},
    sessionId: "11111111-1111-4111-8111-111111111111",
    state: { messages: [] },
    subscribe: fn => { listener = fn; return () => { listener = undefined; }; },
    getSubagentLifecycleStatuses: () => statuses,
    activateModelProfileForControl: async () => true,
    waitForIdle: async () => {},
    getAsyncJobSnapshot: () => null,
    formatCompactContext: () => "",
    settings: { override: () => {} },
    prompt: async () => {
      const axes = ["A1", "A2", "A3", "A4", "A5", "A6"];
      listener({ type: "tool_execution_start", toolName: "task", toolCallId: "initial", args: {
        agent: "critic", tasks: axes.map(id => ({ id, description: id, assignment: "Inspect admitted source", inheritContext: "none" })),
        spawnPlan: { whyParallel: "Independent axes", whyNotLocal: "Critic analysis required", independence: "No shared conclusions", expectedReceiptShape: "Structured findings", maxInlineTokens: 2000 },
      } });
      for (const [index, axis] of axes.entries()) {
        const id = index + "-" + axis;
        handlers.get("task:subagent:lifecycle")({ id, agent: "critic", status: "started", index: 0 });
        handlers.get("task:subagent:progress")({ agent: "critic", progress: { id, agent: "critic", status: "completed", extractedToolData: { yield: [{ status: "success", data: { findings: [], coverage: { [axis]: "Inspected." } } }] } } });
        handlers.get("task:subagent:lifecycle")({ id, agent: "critic", status: "completed", index: 0 });
      }
      statuses = axes.map(() => "completed");
      // The final message of this turn, not one from before the prompt.
      const final = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: ${JSON.stringify(analysis(hostSecret))} }] };
      session.state.messages.push(final);
      listener({ type: "message_end", message: final });
    }, abort: async () => {},
    dispose: async () => { writeFileSync(${JSON.stringify(marker)}, "disposing"); await new Promise(() => { setInterval(() => {}, 1_000); }); },
  };
  return { session, eventBus: { on: (channel, fn) => { handlers.set(channel, fn); return () => handlers.delete(channel); } } };
} }));`,
  );
  const controller = new AbortController();
  let running: Promise<unknown> | undefined;
  try {
    running = bunCommandRunner({
      command: process.execPath,
      args: ["--preload", preload, processModule, "review-low", root, attributionMetadata],
      cwd: root,
      env: {
        PATH: process.env.PATH,
        GJC_CODING_AGENT_DIR: root,
        PARANG_REVIEW_DIAGNOSTIC_PATH: evidence.executionPath,
        PARANG_REVIEW_TERMINAL_SOCKET: handoff.path,
      },
      stdin: `Admitted head: ${headSha}\nAdmitted base: ${baseSha}\nhost prompt`,
      signal: controller.signal,
      timeoutMs: null,
    }).then(
      (result) => result,
      (error: unknown) => error,
    );
    const until = Date.now() + 10_000;
    while (!(await Bun.file(marker).exists())) {
      if (Date.now() > until) throw new Error("SDK fixture did not reach disposal");
      await Bun.sleep(5);
    }
    expect(JSON.parse(await readFile(evidence.path, "utf8")).analysis.verdict).toBe("APPROVED");
    expect(await readFile(evidence.path, "utf8")).not.toContain(hostSecret);
    controller.abort(new DOMException("cancel during disposal", "AbortError"));
    const failure = await running;
    expect(failure).toBeInstanceOf(Error);
    evidence.finish("cancelled", failure);
    expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({
      outcome: "cancelled",
      analysis: { verdict: "APPROVED" },
      // The real review child records its own /proc posture in diagnostics.
      execution: { terminalAssistantAccepted: true, hardening: "applied" },
    });
  } finally {
    controller.abort();
    await running;
    await handoff.close();
  }
});

test("private terminal handoff rejects overflow without retaining a truncated result and removes its socket", async () => {
  const evidence = create();
  const handoff = await startReviewTerminalHandoff(evidence.captureResult, evidence.rejectTerminalResult);
  expect((await lstat(dirname(handoff.path))).mode & 0o077).toBe(0);
  expect((await lstat(handoff.path)).mode & 0o077).toBe(0);
  try {
    await expect(sendReviewTerminalAnalysis(handoff.path, "x".repeat(65_537))).rejects.toThrow("not acknowledged");
    expect(() => handoff.assertRetained()).toThrow("byte budget");
  } finally {
    await handoff.close();
  }
  evidence.finish("failed");
  const retained = JSON.parse(await readFile(evidence.path, "utf8"));
  expect(retained).toMatchObject({ resultRejected: true, resultRejection: "byte_budget" });
  expect(retained.declaredResultBytes).toBe(65_537);
  expect(retained.observedResultBytesLowerBound).toBe(0);
  expect(retained.analysis).toBeUndefined();
  await expect(lstat(handoff.path)).rejects.toThrow();
});

test("terminal handoff rejects invalid UTF-8 and persistence failure without acknowledging success", async () => {
  const evidence = create();
  const handoff = await startReviewTerminalHandoff(evidence.captureResult, evidence.rejectTerminalResult);
  try {
    await new Promise<void>((resolve) => {
      const socket = createConnection(handoff.path);
      socket.once("error", () => {});
      socket.once("close", () => resolve());
      socket.once("connect", () => socket.write(Buffer.from([0, 0, 0, 1, 255])));
      socket.resume();
    });
    expect(() => handoff.assertRetained()).toThrow("not UTF-8");
  } finally {
    await handoff.close();
  }
  evidence.finish("failed");
  expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({
    resultRejected: true,
    resultRejection: "utf8",
  });
  const failed = await startReviewTerminalHandoff(() => {
    throw new Error("credential-in-exception");
  }, evidence.rejectTerminalResult);
  try {
    await expect(sendReviewTerminalAnalysis(failed.path, analysis())).rejects.toThrow("not acknowledged");
    expect(() => failed.assertRetained()).toThrow("persistence failed");
  } finally {
    await failed.close();
  }
});

test("framed handoff accepts the exact byte ceiling without relying on a half-close", async () => {
  const evidence = create();
  const handoff = await startReviewTerminalHandoff(evidence.captureResult, evidence.rejectTerminalResult);
  try {
    await sendReviewTerminalAnalysis(handoff.path, analysis().padEnd(65_536, " "));
    handoff.assertRetained();
  } finally {
    await handoff.close();
  }
  evidence.finish("completed");
  expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({
    resultBytes: 65_536,
    analysis: { verdict: "APPROVED" },
  });
});

test.each([
  "header",
  "incomplete",
  "extra",
] as const)("framed handoff rejects %s message and preserves its declared/observed sizes", async (scenario) => {
  const evidence = create();
  let observed!: () => void;
  const rejected = new Promise<void>((resolve) => {
    observed = resolve;
  });
  const handoff = await startReviewTerminalHandoff(evidence.captureResult, (...args) => {
    evidence.rejectTerminalResult(...args);
    observed();
  });
  try {
    await new Promise<void>((resolve) => {
      const socket = createConnection(handoff.path);
      socket.once("error", () => {});
      socket.once("close", () => resolve());
      socket.once("connect", () =>
        socket.write(
          Buffer.from(
            scenario === "header"
              ? [0, 0]
              : scenario === "incomplete"
                ? [0, 0, 0, 10, 97, 98, 99]
                : [0, 0, 0, 3, 97, 98, 99, 100],
          ),
          () => {
            if (scenario !== "extra") setTimeout(() => socket.end(), 10);
          },
        ),
      );
      socket.resume();
    });
    await Promise.race([
      rejected,
      Bun.sleep(1_000).then(() => {
        throw new Error("Host did not diagnose the incomplete frame");
      }),
    ]);
    expect(() => handoff.assertRetained()).toThrow("frame is incomplete or invalid");
  } finally {
    await handoff.close();
  }
  evidence.finish("cancelled");
  const retained = JSON.parse(await readFile(evidence.path, "utf8"));
  expect(retained).toMatchObject({
    resultRejection: "framing",
    declaredResultBytes: scenario === "header" ? null : scenario === "incomplete" ? 10 : 3,
    observedResultBytesLowerBound: scenario === "header" ? 0 : scenario === "incomplete" ? 3 : 4,
  });
  expect(retained.analysis).toBeUndefined();
});

test("untrusted child metadata and overflowing checkpoints cannot enter retained evidence", async () => {
  const evidence = create();
  expect(() => writeReviewExecutionDiagnostics(evidence.executionPath, { prose: "x".repeat(32_768) })).toThrow(
    "byte budget",
  );
  writeReviewExecutionDiagnostics(evidence.executionPath, { secret: "unknown child prose" });
  evidence.finish("failed");
  const text = await readFile(evidence.path, "utf8");
  expect(JSON.parse(text).executionRejected).toBeTrue();
  expect(text).not.toContain("unknown child prose");
});

test("retention evicts oldest finalized artifacts by count and removes expired checkpoints", async () => {
  const evidence = create();
  evidence.finish("completed");
  const directory = join(root, ".review-diagnostics");
  for (let index = 0; index < REVIEW_DIAGNOSTIC_MAX_FILES; index += 1)
    await writeFile(join(directory, `${index.toString(16).padStart(64, "0")}.json`), "{}", { mode: 0o600 });
  const unknown = join(directory, "keep-private-name");
  await writeFile(unknown, "untouched");
  pruneReviewDiagnostics(root);
  const afterCount = await readdir(directory);
  expect(afterCount.filter((name) => name.endsWith(".json")).length).toBeLessThanOrEqual(REVIEW_DIAGNOSTIC_MAX_FILES);
  const expired = create("expired");
  expired.captureResult(analysis("Private analysis retires with the retention policy."));
  const old = expired.executionPath;
  const date = new Date(Date.now() - REVIEW_DIAGNOSTIC_MAX_AGE_MS - 1_000);
  await utimes(old, date, date);
  await utimes(expired.path, date, date);
  pruneReviewDiagnostics(root);
  expect(await readdir(directory)).not.toContain(dirname(old).split("/").at(-1)!);
  const expirationReceipt = JSON.parse(await readFile(expired.path, "utf8"));
  expect(expirationReceipt).toMatchObject({ outcome: "expired" });
  expect(expirationReceipt.analysis).toBeUndefined();
  expect(await readFile(unknown, "utf8")).toBe("untouched");
});

test("the common authorized reaper recovers interrupted metadata before deleting a failed checkout", async () => {
  const name = "acme-widget-pr7-aclaim";
  const checkout = join(root, name);
  await mkdir(join(checkout, ".git"), { recursive: true });
  const marker = controllerWorktreeMarker({ workspaceRoot: root, checkoutName: name, headSha, baseSha });
  await writeFile(join(checkout, ".git", ".parang-custody-v1"), marker.text);
  const evidence = create();
  evidence.stage("citations");
  evidence.captureResult(analysis());
  const observer = new ReviewDiagnosticsObserver((snapshot) =>
    writeReviewExecutionDiagnostics(evidence.executionPath, snapshot),
  );
  observer.stage("prompt");
  // Model a worker crash/finalization write failure. The pending checkpoint is
  // durable; a later owner/live/startup reaper already has independent drain authority.
  const staleTemporary = `${evidence.path}.tmp`;
  const unrelated = join(root, "unrelated-evidence");
  await writeFile(unrelated, "untouched", { mode: 0o600 });
  await symlink(unrelated, staleTemporary);
  const reclaim = () =>
    reclaimAuthorizedControllerWorktree({
      workspaceRoot: root,
      name,
      quarantineName: `.reaping-${name}-11111111-1111-4111-8111-111111111111`,
      marker,
    });
  await expect(reclaim()).rejects.toThrow();
  expect(await readdir(root)).toContain(name);
  expect(await readFile(unrelated, "utf8")).toBe("untouched");
  await rm(staleTemporary);
  await writeFile(staleTemporary, "incomplete owned atomic write", { mode: 0o600 });
  expect(await reclaim()).toBe("removed");
  const retained = JSON.parse(await readFile(evidence.path, "utf8"));
  expect(retained).toMatchObject({
    outcome: "interrupted",
    recoveredDuringCleanup: true,
    stage: "citations",
    analysis: { verdict: "APPROVED" },
    execution: { stage: "prompt" },
  });
  expect(await readdir(root)).not.toContain(name);
});

test.each([
  "host_write",
  "host_fsync",
  "host_close",
  "host_directory_fsync",
  "marker_open",
  "marker_fsync",
  "marker_directory_fsync",
] as const)("initialization failure at %s leaves authorized restart cleanup recoverable", async (boundary) => {
  const name = "acme-widget-pr7-aclaim";
  const checkout = join(root, name);
  await mkdir(join(checkout, ".git"), { recursive: true });
  const marker = controllerWorktreeMarker({ workspaceRoot: root, checkoutName: name, headSha, baseSha });
  await writeFile(join(checkout, ".git", ".parang-custody-v1"), marker.text);
  const path = join(root, ".review-diagnostics", `${sha256Hex(name)}.json`);
  const executionPath = join(dirname(path), `${sha256Hex(name)}.producer`, "execution.json");
  const originalOpen = fs.openSync;
  const originalWrite = fs.writeFileSync;
  const originalFsync = fs.fsyncSync;
  const originalClose = fs.closeSync;
  let hostFd: number | undefined;
  let markerFd: number | undefined;
  let hostWritten = false;
  let hostSynced = false;
  let hostDirectorySynced = false;
  const failure = new Error("fixture initial diagnostic persistence failure");
  const open = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (target === executionPath && boundary === "marker_open") throw failure;
    if (target === executionPath) {
      // Observe the producer boundary, not just the final state: the host must
      // already be valid before even creating the recovery barrier.
      expect(JSON.parse(fs.readFileSync(path, "utf8"))).toMatchObject({ outcome: "running", schemaVersion: 1 });
      expect(hostSynced).toBeTrue();
      expect(hostDirectorySynced).toBeTrue();
    }
    const fd = originalOpen(target, flags, mode);
    if (target === path) hostFd = fd;
    if (target === executionPath) markerFd = fd;
    return fd;
  });
  const write = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    if (args[0] === hostFd && boundary === "host_write") throw failure;
    originalWrite(...args);
    if (args[0] === hostFd) hostWritten = true;
  });
  const close = spyOn(fs, "closeSync").mockImplementation((fd) => {
    const host = fd === hostFd && !fs.fstatSync(fd).isDirectory() && markerFd === undefined;
    originalClose(fd);
    if (host && boundary === "host_close") throw failure;
  });
  const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    const directory = fs.fstatSync(fd).isDirectory();
    if (
      (boundary === "host_fsync" && !directory && fd === hostFd && markerFd === undefined) ||
      (boundary === "host_directory_fsync" && directory && markerFd === undefined && hostWritten) ||
      (boundary === "marker_fsync" && !directory && fd === markerFd) ||
      (boundary === "marker_directory_fsync" && directory && markerFd !== undefined)
    )
      throw failure;
    originalFsync(fd);
    if (!directory && fd === hostFd && markerFd === undefined) hostSynced = true;
    if (directory && hostSynced && markerFd === undefined) hostDirectorySynced = true;
  });
  try {
    expect(() => create()).toThrow();
  } finally {
    sync.mockRestore();
    close.mockRestore();
    write.mockRestore();
    open.mockRestore();
  }
  const hasMarker = boundary === "marker_fsync" || boundary === "marker_directory_fsync";
  expect(await Bun.file(executionPath).exists()).toBe(hasMarker);
  expect((await readdir(dirname(path))).some((name) => name.endsWith(".tmp"))).toBeFalse();
  const hasHost = hostWritten;
  if (hasHost)
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      schemaVersion: 1,
      headSha,
      baseSha,
      outcome: "running",
      stage: "materialization",
    });
  else expect(await readFile(path, "utf8")).toBe("");
  // No store was returned, so only the independently authorized restart reaper
  // can finish custody. Pre-marker failures require no fabricated host receipt.
  expect(
    await reclaimAuthorizedControllerWorktree({
      workspaceRoot: root,
      name,
      quarantineName: `.reaping-${name}-11111111-1111-4111-8111-111111111111`,
      marker,
    }),
  ).toBe("removed");
  expect(await readdir(root)).not.toContain(name);
  expect(await Bun.file(executionPath).exists()).toBeFalse();
  if (hasMarker)
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      outcome: "interrupted",
      recoveredDuringCleanup: true,
      stage: "materialization",
    });
  else if (hasHost) expect(JSON.parse(await readFile(path, "utf8")).outcome).toBe("running");
  else expect(await readFile(path, "utf8")).toBe("");
});

test.each([
  "write",
  "fsync",
  "close",
  "crash",
] as const)("repeated pre-materialization %s failures do not strand temporary capacity or block later admission", async (boundary) => {
  const directory = join(root, ".review-diagnostics");
  await mkdir(directory, { mode: 0o700 });
  for (let index = 0; index < REVIEW_DIAGNOSTIC_MAX_FILES + 4; index += 1) {
    const attempt = `failed-${boundary}-${index}`;
    const name = `acme-widget-pr7-a${attempt}`;
    const path = join(directory, `${sha256Hex(name)}.json`);
    if (boundary === "crash") {
      pruneReviewDiagnostics(root, Date.now(), 4);
      // Disk state after process death mid-initial-write: no checkout has
      // materialized and no recovery marker or temporary was ever created.
      await writeFile(path, '{"schemaVersion":', { mode: 0o600, flag: "wx" });
    } else {
      const originalOpen = fs.openSync;
      const originalWrite = fs.writeFileSync;
      const originalSync = fs.fsyncSync;
      const originalClose = fs.closeSync;
      let hostFd: number | undefined;
      const failure = new Error("fixture repeated initial persistence failure");
      const open = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
        const fd = originalOpen(target, flags, mode);
        if (target === path) hostFd = fd;
        return fd;
      });
      const write = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
        if (args[0] === hostFd && boundary === "write") {
          originalWrite(args[0], '{"schemaVersion":');
          throw failure;
        }
        originalWrite(...args);
      });
      const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        if (fd === hostFd && boundary === "fsync") throw failure;
        originalSync(fd);
      });
      const close = spyOn(fs, "closeSync").mockImplementation((fd) => {
        originalClose(fd);
        if (fd === hostFd && boundary === "close") throw failure;
      });
      try {
        expect(() => create(attempt)).toThrow(failure.message);
      } finally {
        close.mockRestore();
        sync.mockRestore();
        write.mockRestore();
        open.mockRestore();
      }
    }
    expect(await Bun.file(join(root, name)).exists()).toBeFalse();
    expect(await Bun.file(join(directory, `${sha256Hex(name)}.producer`, "execution.json")).exists()).toBeFalse();
    expect((await readdir(directory)).some((entry) => entry.endsWith(".tmp"))).toBeFalse();
  }
  // Restart retention, without a materialized checkout or cleanup-finalizer
  // call, must suffice; ordinary host count eviction admits the next review.
  pruneReviewDiagnostics(root);
  const evidence = create(`after-${boundary}`);
  evidence.stage("session");
  evidence.finish("failed");
  expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({ outcome: "failed", stage: "session" });
  expect((await readdir(directory)).length).toBeLessThanOrEqual(REVIEW_DIAGNOSTIC_MAX_FILES);
  expect((await readdir(directory)).some((entry) => entry.endsWith(".tmp"))).toBeFalse();
});

test("a persisted initial checkpoint and marker recover without inventing model success", async () => {
  const evidence = create();
  expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({
    schemaVersion: 1,
    outcome: "running",
    stage: "materialization",
    headSha,
    baseSha,
  });
  expect(await readFile(evidence.executionPath, "utf8")).toBe("");
  finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim");
  const retained = JSON.parse(await readFile(evidence.path, "utf8"));
  expect(retained).toMatchObject({ outcome: "interrupted", recoveredDuringCleanup: true });
  expect(retained.analysis).toBeUndefined();
  expect(retained.execution).toBeUndefined();
  expect(await Bun.file(evidence.executionPath).exists()).toBeFalse();
  expect(() => finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim")).not.toThrow();
});

test("a marker with corrupted host evidence still blocks authorized checkout deletion", async () => {
  const name = "acme-widget-pr7-aclaim";
  const checkout = join(root, name);
  await mkdir(join(checkout, ".git"), { recursive: true });
  const marker = controllerWorktreeMarker({ workspaceRoot: root, checkoutName: name, headSha, baseSha });
  await writeFile(join(checkout, ".git", ".parang-custody-v1"), marker.text);
  const evidence = create();
  await writeFile(evidence.path, "");
  await expect(
    reclaimAuthorizedControllerWorktree({
      workspaceRoot: root,
      name,
      quarantineName: `.reaping-${name}-11111111-1111-4111-8111-111111111111`,
      marker,
    }),
  ).rejects.toThrow("host checkpoint is invalid");
  expect(await readdir(root)).toContain(name);
  expect(await Bun.file(evidence.executionPath).exists()).toBeTrue();
  expect(await readFile(evidence.path, "utf8")).toBe("");
});

test("interrupted recovery revalidates analysis and applies the recovery host's known secrets", async () => {
  const evidence = create();
  evidence.captureResult(analysis("newly-known-recovery-secret"));
  const previous = process.env.PARANG_RECOVERY_SECRET;
  try {
    process.env.PARANG_RECOVERY_SECRET = "newly-known-recovery-secret";
    finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim");
    const retained = await readFile(evidence.path, "utf8");
    expect(retained).not.toContain("newly-known-recovery-secret");
    expect(JSON.parse(retained)).toMatchObject({
      outcome: "interrupted",
      analysis: { schemaVersion: 2, verdict: "APPROVED" },
    });
  } finally {
    if (previous === undefined) delete process.env.PARANG_RECOVERY_SECRET;
    else process.env.PARANG_RECOVERY_SECRET = previous;
  }
});

test("old interrupted v1 checkpoint is validated, re-masked and finalized without v2 coercion or a new approval", async () => {
  const secret = "legacy-recovery-secret";
  const evidence = create();
  const host = JSON.parse(await readFile(evidence.path, "utf8"));
  const legacy = legacyAnalysisV1(`Legacy summary ${secret}`, true);
  const finding = legacy.findings[0];
  if (!finding) throw new Error("legacy fixture has no finding");
  finding.explanation = `Old finding mentions ${secret}.`;
  finding.evidence.quote = `export const legacy = "${secret}";`;
  legacy.verification = [`Checked ${secret}.`];
  legacy.limitations = [`Known ${secret} limitation.`];
  legacy.axes.A3.coverage = `Old coverage ${secret}.`;
  await writeFile(evidence.path, JSON.stringify({ ...host, stage: "citations", analysis: legacy }), { mode: 0o600 });
  const previous = process.env.PARANG_RECOVERY_SECRET;
  try {
    process.env.PARANG_RECOVERY_SECRET = secret;
    finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim");
  } finally {
    if (previous === undefined) delete process.env.PARANG_RECOVERY_SECRET;
    else process.env.PARANG_RECOVERY_SECRET = previous;
  }
  const text = await readFile(evidence.path, "utf8");
  expect(text).not.toContain(secret);
  const retained = JSON.parse(text);
  expect(retained).toMatchObject({
    outcome: "interrupted",
    recoveredDuringCleanup: true,
    stage: "citations",
    analysis: {
      schemaVersion: 1,
      verdict: "CHANGES_REQUESTED",
      axes: {
        A1: { verdict: "APPROVED" },
        A2: { verdict: "CHANGES_REQUESTED" },
        A5: { verdict: "APPROVED" },
      },
    },
  });
  expect(Object.keys(retained.analysis.axes).sort()).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  expect("attribution" in retained.analysis.findings[0]).toBeFalse();
  expect(retained.analysis.summary).toContain("***");
  expect(await Bun.file(evidence.executionPath).exists()).toBeFalse();
  expect(() => finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim")).not.toThrow();
});

test("#75-review v2 attribution strings are redacted on normal capture while past diagnostics remain", async () => {
  const prior = await seedPastDiagnostic();
  const secret = "synthetic-attribution-marker-75";
  const evidence = create("claim", { GH_TOKEN: secret });
  evidence.captureResult(attributedAnalysis(secret));
  evidence.finish("completed");
  const text = await readFile(evidence.path, "utf8");
  expect(text).not.toContain(secret);
  const retained = JSON.parse(text);
  expect(retained.analysis.schemaVersion).toBe(2);
  const finding = retained.analysis.findings[0];
  for (const value of [
    finding.attribution.trigger,
    finding.attribution.before,
    finding.attribution.after,
    finding.attribution.causalPath,
    finding.attribution.anchors[0].path,
    finding.attribution.anchors[0].quote,
  ]) {
    expect(typeof value).toBe("string");
    expect(value).toContain("***");
  }
  expect(await readFile(prior.path, "utf8")).toBe(prior.content);
});

test("#75-review v2 attribution strings are redacted during interrupted recovery while past diagnostics remain", async () => {
  const prior = await seedPastDiagnostic();
  const secret = "synthetic-recovery-attribution-marker-75";
  const evidence = create();
  evidence.captureResult(attributedAnalysis(secret));
  expect(await readFile(evidence.path, "utf8")).toContain(secret);
  const previous = process.env.GH_TOKEN;
  try {
    process.env.GH_TOKEN = secret;
    finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim");
  } finally {
    if (previous === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previous;
  }
  const text = await readFile(evidence.path, "utf8");
  expect(text).not.toContain(secret);
  const retained = JSON.parse(text);
  expect(retained).toMatchObject({
    outcome: "interrupted",
    recoveredDuringCleanup: true,
    analysis: { schemaVersion: 2 },
  });
  const finding = retained.analysis.findings[0];
  for (const value of [
    finding.attribution.trigger,
    finding.attribution.before,
    finding.attribution.after,
    finding.attribution.causalPath,
    finding.attribution.anchors[0].path,
    finding.attribution.anchors[0].quote,
  ]) {
    expect(typeof value).toBe("string");
    expect(value).toContain("***");
  }
  expect(await Bun.file(evidence.executionPath).exists()).toBeFalse();
  expect(await readFile(prior.path, "utf8")).toBe(prior.content);
});

test("old v1 checkpoint with missing or contradictory verdict fails closed instead of inventing approval", async () => {
  const cases: Array<(value: Record<string, unknown>) => void> = [
    (value) => {
      value.verdict = undefined;
    },
    (value) => {
      value.verdict = "APPROVED";
      (value.axes as Record<string, { verdict: string; coverage: string }>).A2 = {
        verdict: "APPROVED",
        coverage: "Read immutable changes.",
      };
    },
  ];
  for (const [index, mutate] of cases.entries()) {
    const attemptId = `claim-${index}`;
    const evidence = create(attemptId);
    const host = JSON.parse(await readFile(evidence.path, "utf8"));
    const legacy: Record<string, unknown> = { ...legacyAnalysisV1("Old checkpoint.", true) };
    mutate(legacy);
    await writeFile(evidence.path, JSON.stringify({ ...host, analysis: legacy }), { mode: 0o600 });
    expect(() => finalizeReviewDiagnosticsForCleanup(root, `acme-widget-pr7-a${attemptId}`)).toThrow(
      "Recovered review analysis checkpoint is invalid",
    );
    expect(await Bun.file(evidence.executionPath).exists()).toBeTrue();
    const retained = JSON.parse(await readFile(evidence.path, "utf8"));
    expect(retained.outcome).toBe("running");
    expect(retained.recoveredDuringCleanup).toBeUndefined();
    if (index === 0) expect(Object.hasOwn(retained.analysis, "verdict")).toBeFalse();
    else expect(retained.analysis.verdict).toBe("APPROVED");
  }
});

test("retention cannot evict active checkpoints to admit unlimited reviews", async () => {
  const evidence = create();
  const directory = join(root, ".review-diagnostics");
  for (let index = 0; index < REVIEW_DIAGNOSTIC_MAX_FILES; index += 1) {
    const producer = join(directory, `${index.toString(16).padStart(64, "0")}.producer`);
    await mkdir(producer, { mode: 0o700 });
    await writeFile(join(producer, "execution.json"), "{}", { mode: 0o600 });
  }
  expect(() => create("another")).toThrow("capacity");
  expect(await readFile(evidence.executionPath, "utf8")).toBe("");
});

test("count pruning preserves the oldest running host artifact as well as its SDK checkpoint", async () => {
  const evidence = create();
  const directory = join(root, ".review-diagnostics");
  const earlier = new Date(Date.now() - 60 * 60_000);
  await utimes(evidence.path, earlier, earlier);
  await utimes(evidence.executionPath, earlier, earlier);
  for (let index = 0; index < REVIEW_DIAGNOSTIC_MAX_FILES; index += 1) {
    await writeFile(join(directory, `${index.toString(16).padStart(64, "0")}.json`), "{}", { mode: 0o600 });
  }
  pruneReviewDiagnostics(root);
  expect(JSON.parse(await readFile(evidence.path, "utf8")).outcome).toBe("running");
  evidence.stage("session");
  evidence.finish("completed");
  expect(JSON.parse(await readFile(evidence.path, "utf8")).outcome).toBe("completed");
});

test("admission reserves concurrent host and SDK writes without double-counting existing temporaries", async () => {
  const first = create("active-0");
  await writeFile(`${first.path}.tmp`, "in-flight-host", { mode: 0o600 });
  await writeFile(`${first.executionPath}.tmp`, "in-flight-sdk", { mode: 0o600 });
  const active = [
    first,
    ...Array.from({ length: Math.floor(REVIEW_DIAGNOSTIC_MAX_FILES / 4) - 1 }, (_, index) =>
      create(`active-${index + 1}`),
    ),
  ];
  expect(() => create("over-capacity")).toThrow("capacity");
  expect(() => pruneReviewDiagnostics(root)).not.toThrow();
  for (const evidence of active) expect(JSON.parse(await readFile(evidence.path, "utf8")).outcome).toBe("running");
  expect((await readdir(join(root, ".review-diagnostics"))).length + active.length * 2 - 2).toBeLessThanOrEqual(
    REVIEW_DIAGNOSTIC_MAX_FILES,
  );
});

test("symlink roots, directories, files and hardlinks cannot redirect retained writes or deletion", async () => {
  const outside = await mkdtemp(join(tmpdir(), "parang-evidence-outside-"));
  try {
    await rm(root, { recursive: true });
    await symlink(outside, root);
    expect(() => create()).toThrow();
    await rm(root);
    await mkdir(root, { mode: 0o700 });
    await symlink(outside, join(root, ".review-diagnostics"));
    expect(() => create()).toThrow();
    await rm(join(root, ".review-diagnostics"));
    const evidence = create();
    const target = join(outside, "target");
    await writeFile(target, "unchanged", { mode: 0o600 });
    await rm(evidence.executionPath);
    await symlink(target, evidence.executionPath);
    expect(() => writeReviewExecutionDiagnostics(evidence.executionPath, {})).toThrow();
    expect(() => pruneReviewDiagnostics(root)).toThrow();
    await rm(evidence.executionPath);
    await link(target, evidence.executionPath);
    expect(() => writeReviewExecutionDiagnostics(evidence.executionPath, {})).toThrow();
    expect(await readFile(target, "utf8")).toBe("unchanged");
    expect(() => writeReviewExecutionDiagnostics(join(root, "..", "escape.execution.json"), {})).toThrow();
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("publicly readable diagnostic directories fail closed", async () => {
  await mkdir(join(root, ".review-diagnostics"), { mode: 0o700 });
  await chmod(join(root, ".review-diagnostics"), 0o755);
  expect(() => create()).toThrow("private and owned");
});

test("execution and its atomic temporary are confined to the producer directory, never beside host analysis", async () => {
  const evidence = create();
  expect(evidence.executionPath).toBe(
    join(dirname(evidence.path), `${sha256Hex("acme-widget-pr7-aclaim")}.producer`, "execution.json"),
  );
  expect((await lstat(dirname(evidence.executionPath))).mode & 0o777).toBe(0o700);
  expect(() => writeReviewExecutionDiagnostics(evidence.path.replace(/\.json$/, ".execution.json"), {})).toThrow();
  const observer = new ReviewDiagnosticsObserver((snapshot) =>
    writeReviewExecutionDiagnostics(evidence.executionPath, snapshot),
  );
  observer.stage("prompt");
  const originalRename = fs.renameSync;
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === evidence.executionPath) {
      expect(from).toBe(join(dirname(evidence.executionPath), "execution.json.tmp"));
      expect(fs.existsSync(`${evidence.path}.tmp`)).toBeFalse();
    }
    originalRename(from, to);
  });
  try {
    observer.checkpoint();
  } finally {
    rename.mockRestore();
  }
  await writeFile(`${evidence.executionPath}.tmp`, "interrupted atomic update", { mode: 0o600 });
  finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim");
  expect(JSON.parse(await readFile(evidence.path, "utf8"))).toMatchObject({
    outcome: "interrupted",
    execution: { stage: "prompt" },
  });
  expect(fs.existsSync(dirname(evidence.executionPath))).toBeFalse();
});

test("repeated producer pre-marker crashes leave only count-prunable host records and empty directories", async () => {
  const originalOpen = fs.openSync;
  const open = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (String(path).endsWith("/execution.json")) throw new Error("fixture crash before marker");
    return originalOpen(path, flags, mode);
  });
  try {
    for (let index = 0; index < REVIEW_DIAGNOSTIC_MAX_FILES + 4; index += 1)
      expect(() => create(`producer-crash-${index}`)).toThrow("fixture crash before marker");
  } finally {
    open.mockRestore();
  }
  pruneReviewDiagnostics(root);
  const directory = join(root, ".review-diagnostics");
  expect((await readdir(directory)).length).toBeLessThanOrEqual(REVIEW_DIAGNOSTIC_MAX_FILES);
  const evidence = create("after-producer-crash");
  evidence.finish("failed");
  expect(fs.existsSync(dirname(evidence.executionPath))).toBeFalse();
  expect(JSON.parse(await readFile(evidence.path, "utf8")).outcome).toBe("failed");
});

test("producer directory links and corrupt protected host evidence reject finish and recovery", async () => {
  const evidence = create();
  const producer = dirname(evidence.executionPath);
  const outside = join(root, "synthetic-private");
  await mkdir(outside, { mode: 0o700 });
  await writeFile(join(outside, "execution.json"), "canary", { mode: 0o600 });
  await rm(producer, { recursive: true });
  await symlink(outside, producer);
  expect(() => evidence.finish("failed")).toThrow("private and owned");
  expect(() => finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim")).toThrow("private and owned");
  expect(await readFile(join(outside, "execution.json"), "utf8")).toBe("canary");
  await rm(producer);
  await mkdir(producer, { mode: 0o700 });
  await writeFile(evidence.executionPath, "", { mode: 0o600 });
  await writeFile(evidence.path, "corrupt");
  expect(() => evidence.finish("failed")).toThrow("host checkpoint is invalid");
  expect(fs.existsSync(evidence.executionPath)).toBeTrue();
});

test.each([
  "finish",
  "recovery",
] as const)("%s preserves the marker on temporary unlink or removal-fsync failure", async (operation) => {
  for (const boundary of ["temporary_unlink", "temporary_fsync"] as const) {
    const attempt = `${operation}-${boundary}`;
    const evidence = create(attempt);
    const producer = dirname(evidence.executionPath);
    const temporary = `${evidence.executionPath}.tmp`;
    await writeFile(temporary, "interrupted SDK update", { mode: 0o600 });
    const metadata = fs.lstatSync(producer);
    const originalUnlink = fs.unlinkSync;
    const originalSync = fs.fsyncSync;
    const failure = new Error(`fixture ${boundary}`);
    let reached = false;
    const unlink = spyOn(fs, "unlinkSync").mockImplementation((path) => {
      if (path === temporary && boundary === "temporary_unlink") {
        reached = true;
        throw failure;
      }
      originalUnlink(path);
    });
    const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const target = fs.fstatSync(fd);
      if (boundary === "temporary_fsync" && target.dev === metadata.dev && target.ino === metadata.ino) {
        expect(fs.existsSync(temporary)).toBeFalse();
        expect(fs.existsSync(evidence.executionPath)).toBeTrue();
        reached = true;
        throw failure;
      }
      originalSync(fd);
    });
    try {
      expect(() =>
        operation === "finish"
          ? evidence.finish("failed")
          : finalizeReviewDiagnosticsForCleanup(root, `acme-widget-pr7-a${attempt}`),
      ).toThrow(failure.message);
    } finally {
      sync.mockRestore();
      unlink.mockRestore();
    }
    expect(reached).toBeTrue();
    expect(fs.existsSync(evidence.executionPath)).toBeTrue();
    expect(fs.existsSync(temporary)).toBe(boundary === "temporary_unlink");
    expect(JSON.parse(await readFile(evidence.path, "utf8")).outcome).toBe(
      operation === "finish" ? "failed" : "interrupted",
    );
    finalizeReviewDiagnosticsForCleanup(root, `acme-widget-pr7-a${attempt}`);
    expect(fs.existsSync(producer)).toBeFalse();
  }
});

for (const boundary of ["before_marker_unlink", "after_marker_unlink"] as const) {
  describe(`persisted ${boundary} producer cleanup boundaries`, () => {
    let testRoot: string | undefined;
    let recovered = 0;

    afterAll(async () => {
      if (testRoot) await rm(testRoot, { recursive: true, force: true });
    });

    // Separate tests retain the same on-disk history without a single long-running test.
    for (let index = 0; index < REVIEW_DIAGNOSTIC_MAX_FILES + 4; index += 1) {
      test(`fault and recover iteration ${index}`, async () => {
        const work = (async () => {
          expect(recovered).toBe(index);
          testRoot ??= await mkdtemp(join(tmpdir(), "parang-retained-cleanup-"));
          const attempt = `${boundary}-${index}`;
          const evidence = create(attempt, {}, testRoot);
          const producer = dirname(evidence.executionPath);
          const temporary = `${evidence.executionPath}.tmp`;
          await writeFile(temporary, "interrupted SDK update", { mode: 0o600 });
          const metadata = fs.lstatSync(producer);
          const originalUnlink = fs.unlinkSync;
          const originalSync = fs.fsyncSync;
          const failure = new Error(`fixture crash ${boundary}`);
          let temporaryRemovalSynced = false;
          let reached = false;
          const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
            const target = fs.fstatSync(fd);
            if (target.dev === metadata.dev && target.ino === metadata.ino) {
              expect(fs.existsSync(temporary)).toBeFalse();
              if (!fs.existsSync(evidence.executionPath) && boundary === "after_marker_unlink") {
                expect(temporaryRemovalSynced).toBeTrue();
                reached = true;
                throw failure;
              }
              originalSync(fd);
              temporaryRemovalSynced = true;
              return;
            }
            originalSync(fd);
          });
          const unlink = spyOn(fs, "unlinkSync").mockImplementation((path) => {
            if (path === evidence.executionPath) {
              expect(temporaryRemovalSynced).toBeTrue();
              expect(fs.existsSync(temporary)).toBeFalse();
              if (boundary === "before_marker_unlink") {
                reached = true;
                throw failure;
              }
            }
            originalUnlink(path);
          });
          try {
            expect(() => evidence.finish("failed")).toThrow(failure.message);
          } finally {
            unlink.mockRestore();
            sync.mockRestore();
          }
          expect(reached).toBeTrue();
          expect(fs.existsSync(temporary)).toBeFalse();
          expect(fs.existsSync(evidence.executionPath)).toBe(boundary === "before_marker_unlink");
          // A fresh cleanup owner sees only disk state, never the old store object.
          finalizeReviewDiagnosticsForCleanup(testRoot, `acme-widget-pr7-a${attempt}`);
          if (boundary === "before_marker_unlink") expect(fs.existsSync(producer)).toBeFalse();
          else expect(await readdir(producer)).toEqual([]);
          pruneReviewDiagnostics(testRoot);
          recovered += 1;
        })();
        pendingTestWork = work;
        try {
          await work;
        } finally {
          if (pendingTestWork === work) pendingTestWork = undefined;
        }
      });
    }

    test("admits fresh evidence after repeated recovery without exceeding the retention limit", async () => {
      expect(recovered).toBe(REVIEW_DIAGNOSTIC_MAX_FILES + 4);
      expect(testRoot).toBeDefined();
      if (!testRoot) throw new Error("cleanup fixture root was not created");
      const fresh = create(`fresh-after-${boundary}`, {}, testRoot);
      fresh.finish("completed");
      expect(JSON.parse(await readFile(fresh.path, "utf8")).outcome).toBe("completed");
      expect((await readdir(join(testRoot, ".review-diagnostics"))).length).toBeLessThanOrEqual(
        REVIEW_DIAGNOSTIC_MAX_FILES,
      );
    });
  });
}

test.each([
  "unknown",
  "symlink",
  "hardlink",
] as const)("producer cleanup refuses %s entries before removing its marker or temporary", async (kind) => {
  const evidence = create();
  const temporary = `${evidence.executionPath}.tmp`;
  const producer = dirname(evidence.executionPath);
  const outside = join(root, "synthetic-unsafe-target");
  await writeFile(outside, "synthetic-canary", { mode: 0o600 });
  if (kind === "unknown") {
    await writeFile(temporary, "bounded temporary", { mode: 0o600 });
    await writeFile(join(producer, "unknown"), "unknown", { mode: 0o600 });
  } else if (kind === "symlink") await symlink(outside, temporary);
  else await link(outside, temporary);
  expect(() => evidence.finish("failed")).toThrow();
  expect(fs.existsSync(evidence.executionPath)).toBeTrue();
  expect(fs.existsSync(temporary)).toBeTrue();
  expect(() => finalizeReviewDiagnosticsForCleanup(root, "acme-widget-pr7-aclaim")).toThrow();
  expect(fs.existsSync(evidence.executionPath)).toBeTrue();
  expect(fs.existsSync(temporary)).toBeTrue();
  expect(await readFile(outside, "utf8")).toBe("synthetic-canary");
});
