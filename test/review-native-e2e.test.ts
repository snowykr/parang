import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CitationInvalidError,
  createFrozenCitationValidator,
  type FrozenInspector,
} from "../src/review/frozen-citation-validator.js";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import type { AssistantMessage, Model } from "@gajae-code/ai/core";
import type { Effort } from "@gajae-code/ai/model-thinking";
import { streamSimple } from "@gajae-code/ai/core";
import { AuthStorage, ModelRegistry, Settings } from "@gajae-code/coding-agent";
import type { ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import {
  ConfinedGjcAnalysisFailure,
  runConfinedGjcAnalysis,
  type GjcAnalysisChildLifecycle,
} from "../src/runtime/gjc-review-session.js";
import { startReviewModelGateway } from "../src/runtime/review-model-transport.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const livePrerequisite = process.env.PARANG_REVIEW_LIVE_PREREQUISITE === "1";

test("frozen citation validator rejects PR15 16-61 against 59 lines and accepts only explicit correction", async () => {
  const sha = "a".repeat(40);
  const blobSha = "b".repeat(40);
  const manifest = "c".repeat(64);
  let calls = 0;
  const inspect: FrozenInspector = async (request) => {
    calls++;
    const data = Buffer.from(request.op === "tree" ? `100644 blob ${blobSha}\tprocess-wait.ts\0` : "line\n".repeat(59));
    const offset = request.offset ?? 0;
    const chunk = data.subarray(offset, offset + 7);
    return {
      op: request.op,
      sha: request.op === "tree" ? sha : blobSha,
      manifestDigest: manifest,
      encoding: "base64",
      format: request.op === "tree" ? "git-ls-tree-z" : "raw-blob",
      data: chunk.toString("base64"),
      digest: createHash("sha256").update(data).digest("hex"),
      page: {
        offset,
        limit: 7,
        returnedBytes: chunk.length,
        totalBytes: data.length,
        nextOffset: offset + chunk.length === data.length ? null : offset + chunk.length,
      },
    };
  };
  const validator = createFrozenCitationValidator(inspect, new AbortController().signal);
  const location = { sha, path: "process-wait.ts", lineStart: 16, lineEnd: 61 };
  await expect(validator.location(location, "payload.source")).rejects.toBeInstanceOf(CitationInvalidError);
  expect(location.lineEnd).toBe(61);
  const inspected = calls;
  await validator.location({ ...location, lineEnd: 59 }, "payload.source");
  expect(calls).toBe(inspected);
  await expect(validator.location(location, "payload.source")).rejects.toMatchObject({
    errors: [{ code: "citation_invalid" }],
  });
});

test.each([
  { content: "", mode: "100644", line: 1, valid: false },
  { content: "one", mode: "100644", line: 1, valid: true },
  { content: "one\n", mode: "100755", line: 2, valid: false },
  { content: "one\ntwo", mode: "100644", line: 2, valid: true },
  { content: "\0", mode: "100644", line: 1, valid: false },
  { content: "target", mode: "120000", line: 1, valid: false },
  { content: Buffer.from([0xff]), mode: "100644", line: 1, valid: false },
])("frozen citation validator preserves exact text and regular-file bounds: %j", async ({
  content,
  mode,
  line,
  valid,
}) => {
  const sha = "a".repeat(40),
    blobSha = "b".repeat(40),
    manifest = "c".repeat(64);
  const inspect: FrozenInspector = async (request) => {
    const tree = request.op === "tree";
    const data = tree
      ? Buffer.from(`${mode} blob ${blobSha}\tfile.ts\0`)
      : typeof content === "string"
        ? Buffer.from(content)
        : content;
    return {
      op: request.op,
      sha: tree ? sha : blobSha,
      manifestDigest: manifest,
      encoding: "base64",
      format: tree ? "git-ls-tree-z" : "raw-blob",
      data: data.toString("base64"),
      digest: createHash("sha256").update(data).digest("hex"),
      page: { offset: 0, limit: 65_536, returnedBytes: data.length, totalBytes: data.length, nextOffset: null },
    };
  };
  const validator = createFrozenCitationValidator(inspect, new AbortController().signal, manifest);
  const check = validator.location({ sha, path: "file.ts", lineStart: line, lineEnd: line }, "payload.source");
  if (valid) await check;
  else await expect(check).rejects.toBeInstanceOf(CitationInvalidError);
});

test.each([
  "manifest",
  "digest",
  "pagination",
  "binary-integrity",
] as const)("frozen citation validator keeps %s corruption fatal", async (corruption) => {
  const sha = "a".repeat(40),
    blobSha = "b".repeat(40),
    manifest = "c".repeat(64);
  const inspect: FrozenInspector = async (request) => {
    const tree = request.op === "tree";
    const data = Buffer.from(
      tree ? `100644 blob ${blobSha}\tfile.ts\0` : corruption === "binary-integrity" ? "\0" : "line\n",
    );
    return {
      op: request.op,
      sha: tree ? sha : blobSha,
      manifestDigest: !tree && corruption === "manifest" ? "d".repeat(64) : manifest,
      encoding: "base64",
      format: tree ? "git-ls-tree-z" : "raw-blob",
      data: data.toString("base64"),
      digest:
        !tree && ["digest", "binary-integrity"].includes(corruption)
          ? "0".repeat(64)
          : createHash("sha256").update(data).digest("hex"),
      page: {
        offset: !tree && corruption === "pagination" ? 1 : 0,
        limit: 65_536,
        returnedBytes: data.length,
        totalBytes: data.length,
        nextOffset: null,
      },
    };
  };
  const validator = createFrozenCitationValidator(inspect, new AbortController().signal, manifest);
  let caught: unknown;
  try {
    await validator.location({ sha, path: "file.ts", lineStart: 1, lineEnd: 1 }, "payload.source");
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(CitationInvalidError);
});

async function namespaceProcesses(namespace: string): Promise<string[]> {
  const processes: string[] = [];
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if ((await readlink(`/proc/${pid}/ns/pid`)) === namespace) processes.push(pid);
    } catch (error) {
      // A process may exit during enumeration; inaccessible processes cannot
      // supply evidence either way. The live positive control below is required.
      if (!["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return processes;
}

async function requireNamespaceDrained(namespace: string): Promise<void> {
  const deadline = performance.now() + 3_000;
  while (true) {
    const processes = await namespaceProcesses(namespace);
    if (processes.length === 0) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const states = await Promise.all(
        processes.map(async (pid) => {
          try {
            const status = await readFile(`/proc/${pid}/status`, "utf8");
            return { pid, status: status.split("\n").filter((line) => /^(Name|State|PPid|NSpid):/.test(line)) };
          } catch (error) {
            return { pid, readError: (error as NodeJS.ErrnoException).code ?? String(error) };
          }
        }),
      );
      throw new Error(`Confined PID namespace ${namespace} did not drain within 3000ms: ${JSON.stringify(states)}`);
    }
    // bwrap exit/pipe EOF can precede completion of namespace-wide kill/reaping.
    // Require actual disappearance, including zombies, rather than stale counters.
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, remaining)));
  }
}

/** Fake provider responses only: SDK, native tasks, plugin callbacks and OS boundary are real. */
test.each(
  livePrerequisite
    ? ["success"]
    : [
        "success",
        "slow_final_ack",
        "legacy_two_task_batch",
        "nested",
        "unsafe_role",
        "unsafe_grandchild",
        "record_failure",
        "abort_after_record",
        "capability_disabled",
        "improved_v1_missing_child_record_capability",
        "improved_v1_capability_transport",
        "improved_v1_non_root_task_children_forbidden",
        "improved_v1_child_no_records",
        "improved_v1_stage_without_evidence",
        "improved_v1_blocked_delivery",
        "aborted_yield_fails_closed",
        "v1_failed_child_replay_provenance",
        "v1_failed_child_provider_replay",
        "v1_failed_child_timeout_replay",
        "v1_unsolicited_child_abort",
        "v1_failed_child_postyield_replay",
        "v1_forged_fresh_replay_marker",
        "v1_changed_host_replay_marker",
        "fallback",
        "task_tool_seam",
        "slow_preyield",
        "postyield_gate",
        "postyield_abort",
        "postyield_abort_escalation",
        "postyield_deadline",
        "late_target",
        "terminal_before_subscribe",
        "root_terminal_domain_quarantined",
        "terminal_event_missing_before_allocation_fence",
        "allocation_event_failure_no_execution",
        "register_failure_no_execution",
      ],
)(
  `${livePrerequisite ? "actual preset" : "deterministic"} confined native bootstrap %s`,
  async (scenario) => {
    const legacyTwoTaskBatch = scenario === "legacy_two_task_batch";
    const v1NonRootTaskChildrenForbidden = scenario === "improved_v1_non_root_task_children_forbidden";
    const v1ChildNoRecords = scenario === "improved_v1_child_no_records";
    const v1StageWithoutEvidence = scenario === "improved_v1_stage_without_evidence";
    const v1BlockedDelivery = scenario === "improved_v1_blocked_delivery";
    const abortedYieldFailure = scenario === "aborted_yield_fails_closed";
    const nested = scenario === "nested" || scenario === "unsafe_grandchild" || v1NonRootTaskChildrenForbidden;
    const unsafe = scenario === "unsafe_role" || scenario === "unsafe_grandchild";
    const improvedV1MissingChildRecordCapability = scenario === "improved_v1_missing_child_record_capability";
    const v1ForgedFreshReplayMarker = scenario === "v1_forged_fresh_replay_marker";
    const improvedV1CapabilityTransport =
      scenario === "improved_v1_capability_transport" ||
      v1NonRootTaskChildrenForbidden ||
      v1ChildNoRecords ||
      v1StageWithoutEvidence ||
      v1BlockedDelivery ||
      abortedYieldFailure ||
      v1ForgedFreshReplayMarker;
    const v1FailedChildSetupReplay = scenario === "v1_failed_child_replay_provenance";
    const v1FailedChildProviderReplay = scenario === "v1_failed_child_provider_replay";
    const v1FailedChildTimeoutReplay = scenario === "v1_failed_child_timeout_replay";
    const v1UnsolicitedChildAbort = scenario === "v1_unsolicited_child_abort";
    const v1FailedChildPostyieldReplay = scenario === "v1_failed_child_postyield_replay";
    const v1ChangedHostReplayMarker = scenario === "v1_changed_host_replay_marker";
    const v1FailedChildReplayProvenance =
      v1FailedChildSetupReplay ||
      v1FailedChildProviderReplay ||
      v1FailedChildTimeoutReplay ||
      v1UnsolicitedChildAbort ||
      v1FailedChildPostyieldReplay ||
      v1ChangedHostReplayMarker;
    const allocationEventFailureNoExecution = scenario === "allocation_event_failure_no_execution";
    const registerFailureNoExecution = scenario === "register_failure_no_execution";
    const taskToolSeam =
      scenario === "task_tool_seam" ||
      legacyTwoTaskBatch ||
      improvedV1MissingChildRecordCapability ||
      improvedV1CapabilityTransport ||
      v1FailedChildReplayProvenance ||
      allocationEventFailureNoExecution ||
      registerFailureNoExecution;
    const terminalEventMissingBeforeAllocationFence = scenario === "terminal_event_missing_before_allocation_fence";
    const rootTerminalDomainQuarantined = scenario === "root_terminal_domain_quarantined";
    const gated = scenario.startsWith("postyield_");
    const abortEscalation = scenario === "postyield_abort_escalation";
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
    const taskWireSchemas: unknown[] = [];
    let childCompletionProjectionConsumed = false;
    let replayTaskArguments: Record<string, unknown> | undefined;
    let changedMarkerFeedback: string | undefined;
    let replayRecoveryAccepted = false;
    let replayRecoveryRequests = 0;
    let exactReplayAwaited = false;
    let replayPermitRequested = false;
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
import { readFile, writeFile, access, readlink } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { z } from "/runtime/app/node_modules/zod/v4/index.js";
import { createReviewEvidenceTool } from "/runtime/app/src/runtime/review-analysis-process.ts";
import { AgentSession } from "/runtime/app/node_modules/@gajae-code/coding-agent/src/session/agent-session.ts";
import { AsyncJobManager } from "/runtime/app/node_modules/@gajae-code/coding-agent/src/async/job-manager.ts";
import { TaskTool } from "/runtime/app/node_modules/@gajae-code/coding-agent/src/task/index.ts";
import { ReviewNativeLineage } from "/runtime/app/src/runtime/review-native-lineage.ts";
// The child sees the host state directory only through its confined mount.
const tracePath = "/state/fence-trace.json";
const trace = { namespace: await readlink("/proc/self/ns/pid"), yields: [], abortedYields: [], cancellations: [], targets: [], ipcAborts: [], provenance: [], released: false, lateTargets: 0, activeWaits: 0, blockedCompletionDelivery: false };
let releasePersistence;
let yielding = false;
let traceWrites = Promise.resolve();
const saveTrace = () => { const body = JSON.stringify(trace); traceWrites = traceWrites.then(() => writeFile(tracePath, body)); return traceWrites; };
process.on("message", message => {
  if (message?.type !== "abort") return;
  trace.ipcAborts.push(Date.now());
  void saveTrace();
});
if (${JSON.stringify(rootTerminalDomainQuarantined)}) {
  // Subscribe to real SDK lifecycle events on the actual root before prompt.
  // Arm at turn_end; detach the domain only when finalization next looks it up.
  const prompt = AgentSession.prototype.prompt;
  let subscribed = false;
  let startedId;
  let armed = false;
  AgentSession.prototype.prompt = function(...args) {
    if (this.taskDepth === 0 && !subscribed) {
      subscribed = true;
      const root = this;
      root.agent.subscribe(event => {
        if (event.type === "agent_start") {
          startedId = root.agent.activeResourceRunId;
          return;
        }
        if (event.type !== "turn_end" || armed) return;
        const id = root.agent.activeResourceRunId;
        const ledger = root.agent.resourceLedger;
        const lookupDomain = ledger.lookupDomain.bind(ledger);
        const domainBefore = id !== undefined && lookupDomain(id) !== undefined;
        const rootStarted = startedId !== undefined && startedId === id;
        writeFileSync("/state/root-terminal-quarantine.json", JSON.stringify({
          namespace: trace.namespace, rootStarted, domainBefore, armed: rootStarted && domainBefore, quarantined: false,
        }));
        if (!rootStarted || !domainBefore) return;
        armed = true;
        ledger.lookupDomain = resourceRunId => {
          if (resourceRunId !== startedId) return lookupDomain(resourceRunId);
          ledger.lookupDomain = lookupDomain;
          ledger.quarantine(startedId);
          writeFileSync("/state/root-terminal-quarantine.json", JSON.stringify({
            namespace: trace.namespace, rootStarted, domainBefore, armed, quarantined: true,
            domainAfter: lookupDomain(startedId) !== undefined,
          }));
          return undefined;
        };
      });
    }
    return prompt.apply(this, args);
  };
}
if (${JSON.stringify(v1BlockedDelivery)}) {
  const sendUserMessage = AgentSession.prototype.sendUserMessage;
  AgentSession.prototype.sendUserMessage = function(message, options) {
    if (this.taskDepth !== 0 || typeof message !== "string" || !message.startsWith("PARANG_REVIEW_CHILD_COMPLETION="))
      return sendUserMessage.call(this, message, options);
    trace.blockedCompletionDelivery = true;
    void saveTrace();
    return new Promise((_, reject) => {
      const aborted = (event) => {
        if (event?.type !== "abort") return;
        process.off("message", aborted);
        reject(new Error("Confined completion delivery released only on host abort"));
      };
      process.on("message", aborted);
    });
  };
}
if (${JSON.stringify(v1FailedChildSetupReplay || v1ChangedHostReplayMarker)}) {
  // Fail after TaskTool has allocated the child but before the first provider
  // call. The replay is therefore authorized by allocation plus terminal and
  // disposal facts, never by provider text or receipt-time inference.
  const prompt = AgentSession.prototype.prompt;
  let failedInitialChild = false;
  AgentSession.prototype.prompt = async function(...args) {
    if (this.taskDepth > 0 && !failedInitialChild) {
      failedInitialChild = true;
      throw new Error("deterministic v1 child setup failure before provider execution");
    }
    return await prompt.apply(this, args);
  };
}
if (${JSON.stringify(v1UnsolicitedChildAbort)}) {
  const prompt = AgentSession.prototype.prompt;
  AgentSession.prototype.prompt = async function(...args) {
    if (this.taskDepth === 0) return await prompt.apply(this, args);
    const timer = setTimeout(() => { void this.abort(); }, 5000);
    try { return await prompt.apply(this, args); }
    finally { clearTimeout(timer); }
  };
}
if (${JSON.stringify(v1FailedChildTimeoutReplay)}) {
  // Accelerate only the first executor timer, without changing its configured
  // limit or manufacturing timeout provenance outside requestAbort("timeout").
  const schedule = globalThis.setTimeout;
  let accelerated = false;
  globalThis.setTimeout = function(callback, delay, ...args) {
    if (delay === 600000 && !accelerated) {
      accelerated = true;
      return schedule(callback, 5000, ...args);
    }
    return schedule(callback, delay, ...args);
  };
}
if (${JSON.stringify(v1FailedChildPostyieldReplay)}) {
  // Fail one real SDK child job after its successful yield and settled model
  // turn. The host must retain its failed attempt for exact replay, not turn
  // the completion fence into an unrecoverable analysis failure.
  const prompt = AgentSession.prototype.prompt;
  let failedInitialChild = false;
  AgentSession.prototype.prompt = async function(...args) {
    const result = await prompt.apply(this, args);
    if (this.taskDepth > 0 && !failedInitialChild) {
      failedInitialChild = true;
      throw new Error("deterministic post-yield native child job failure");
    }
    return result;
  };
}
if (${JSON.stringify(abortEscalation)}) {
  // The real child receives IPC abort, but its SDK abort join never resolves.
  // This confines the host escalation path without manufacturing a terminal.
  const abort = AgentSession.prototype.abort;
  AgentSession.prototype.abort = function(...args) {
    void abort.apply(this, args);
    return new Promise(() => {});
  };
}
if (${JSON.stringify(taskToolSeam)}) {
  // Capture immutable task provenance emitted by the native TaskTool path.
  const taskTracePath = "/state/task-tool-trace.json";
  const taskTrace = { executions: [], eventDetails: {}, provenance: [], lineageDispatches: [] };
  const saveTaskTrace = () => writeFileSync(taskTracePath, JSON.stringify(taskTrace));
  saveTaskTrace();
  const tracedTaskBuses = new WeakSet();
  const execute = TaskTool.prototype.execute;
  const dispatch = ReviewNativeLineage.prototype.dispatch;
  ReviewNativeLineage.prototype.dispatch = function(owner, callId, input, ...rest) {
    taskTrace.lineageDispatches.push({ callId, input: JSON.parse(JSON.stringify(input)) }); saveTaskTrace();
    return dispatch.call(this, owner, callId, input, ...rest);
  };
  TaskTool.prototype.execute = async function(callId, params, signal, onUpdate) {
    // TaskTool returns at scheduling, before background lifecycle events.
    // Observe each bus once for the confined process lifetime, including timeout
    // and terminal events, without duplicating observations on replay dispatch.
    const eventBus = this.session.eventBus;
    if (eventBus && !tracedTaskBuses.has(eventBus)) {
      tracedTaskBuses.add(eventBus);
      eventBus.on("task_subagent_provenance_v1", event => {
        taskTrace.provenance.push(event); saveTaskTrace();
      });
    }
    const result = await execute.call(this, callId, params, signal, onUpdate);
    const details = result.details;
    taskTrace.executions.push({
      callId,
      taskCount: Array.isArray(params?.tasks) ? params.tasks.length : -1,
      taskItems: params?.tasks,
      taskItemCapabilityKeys: params?.tasks?.[0]?.childRecordCapability && typeof params.tasks[0].childRecordCapability === "object"
        ? Reflect.ownKeys(params.tasks[0].childRecordCapability)
        : [],
      returnDetails: details,
    });
    if (callId === "spawn") {
      const nonscheduling = await execute.call(this, "task-tool-no-schedule", { agent: "executor", tasks: [] }, signal);
      taskTrace.executions.push({
        callId: "task-tool-no-schedule",
        taskCount: 0,
        returnDetails: nonscheduling.details,
      });
    }
    saveTaskTrace();
    return result;
  };
  const prompt = AgentSession.prototype.prompt;
  AgentSession.prototype.prompt = async function(...args) {
    const unsubscribe = this.agent.subscribe(event => {
      if (event.type !== "tool_execution_end" || event.toolName !== "task") return;
      taskTrace.eventDetails[event.toolCallId] = event.result?.details;
      saveTaskTrace();
    });
    try { return await prompt.apply(this, args); } finally { unsubscribe(); }
  };
}
if (${JSON.stringify(allocationEventFailureNoExecution)}) {
  // Fail after manager registration but before the immutable allocation event
  // returns. The registered callback must reject its closed gate and never
  // enter child execution.
  const execute = TaskTool.prototype.execute;
  TaskTool.prototype.execute = async function(callId, params, signal, onUpdate) {
    const eventBus = this.session.eventBus;
    const emit = eventBus?.emit;
    if (callId !== "spawn" || !eventBus || !emit)
      return execute.call(this, callId, params, signal, onUpdate);
    eventBus.emit = function(channel, event) {
      if (channel === "task_subagent_provenance_v1" && event?.kind === "allocated")
        throw new Error("deterministic allocation event failure");
      return emit.call(this, channel, event);
    };
    try { return await execute.call(this, callId, params, signal, onUpdate); }
    finally { eventBus.emit = emit; }
  };
}
if (${JSON.stringify(registerFailureNoExecution)}) {
  // Deny the initial native task before registration can attach a callback to
  // the SDK execution gate. Capture both unexpected rejections and process exit.
  const registerTracePath = "/state/register-failure-trace.json";
  const registerTrace = { namespace: await readlink("/proc/self/ns/pid"), attempts: 0, unhandledRejections: [], exitCode: null };
  const saveRegisterTrace = () => writeFileSync(registerTracePath, JSON.stringify(registerTrace));
  saveRegisterTrace();
  process.on("unhandledRejection", reason => {
    registerTrace.unhandledRejections.push(String(reason));
    saveRegisterTrace();
    process.exitCode = 1;
  });
  process.on("exit", code => { registerTrace.exitCode = code; saveRegisterTrace(); });
  const register = AsyncJobManager.prototype.register;
  AsyncJobManager.prototype.register = function(...args) {
    if (args[0] === "task" && registerTrace.attempts++ === 0) {
      saveRegisterTrace();
      throw new Error("deterministic initial task capacity denial");
    }
    return register.apply(this, args);
  };
}
if (${JSON.stringify(terminalEventMissingBeforeAllocationFence)}) {
  // Hold inside the real TaskTool before it registers the manager-owned job.
  // The root event start has already fired, but no TaskTool terminal event or
  // manager allocation can exist before the dispatch fence expires.
  const execute = TaskTool.prototype.execute;
  TaskTool.prototype.execute = async function(callId, params, signal, onUpdate) {
    if (callId === "spawn")
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return execute.call(this, callId, params, signal, onUpdate);
  };
}
if (${JSON.stringify(gated || scenario === "late_target" || scenario === "terminal_before_subscribe" || abortedYieldFailure)}) {
  // Duplicate real notifications, without changing any native job state. Terminal
  // callbacks must remain tombstones rather than subscribing another fence.
  const onChange = AsyncJobManager.prototype.onChange;
  AsyncJobManager.prototype.onChange = function(listener) {
    return onChange.call(this, () => { listener(); listener(); });
  };
  const cancel = AsyncJobManager.prototype.cancel;
  AsyncJobManager.prototype.cancel = function(id, filter) {
    const job = this.getJob(id);
    trace.cancellations.push({ id, ownerId: filter?.ownerId, generation: job?.generation, actualOwnerId: job?.ownerId });
    releasePersistence?.();
    void saveTrace();
    return cancel.call(this, id, filter);
  };
  const resolveTarget = AsyncJobManager.prototype.resolveSubagentWaitTarget;
  AsyncJobManager.prototype.resolveSubagentWaitTarget = function(...args) {
    const target = resolveTarget.apply(this, args);
    if (target) trace.targets.push(target);
    if (yielding && ((${JSON.stringify(scenario === "late_target")} && trace.lateTargets === 0) ||
      (${JSON.stringify(scenario === "terminal_before_subscribe")} && target?.initialStatus === "running"))) {
      trace.lateTargets++; void saveTrace(); return undefined;
    }
    void saveTrace();
    return target;
  };
  const subscribeWait = AsyncJobManager.prototype.subscribeTerminalWait;
  AsyncJobManager.prototype.subscribeTerminalWait = function(...args) {
    const wait = subscribeWait.apply(this, args);
    trace.activeWaits++;
    void saveTrace();
    void wait.result.finally(() => { trace.activeWaits--; void saveTrace(); });
    return wait;
  };
  const prompt = AgentSession.prototype.prompt;
  AgentSession.prototype.prompt = async function(...args) {
    if (this.taskDepth === 0) return prompt.apply(this, args);
    let persistence;
    let unsubscribe = () => {};
    unsubscribe = this.agent.subscribe(event => {
      if (event.type === "tool_execution_start" && event.toolName === "yield") yielding = true;
      if (event.type !== "tool_execution_end" || event.toolName !== "yield" || event.isError) return;
      if (event.result?.details?.status === "aborted") {
        trace.abortedYields.push({ sessionId: this.sessionId, agentId: this.getAgentId(), error: event.result.details.error });
        void saveTrace();
        return;
      }
      if (event.result?.details?.status !== "success") return;
      unsubscribe();
      trace.yields.push({ sessionId: this.sessionId, agentId: this.getAgentId(), at: Date.now() });
      void saveTrace();
      if (${JSON.stringify(gated)}) {
        // Native persistence queue seam, not a synthetic job/final/settlement result.
        const gate = new Promise(resolve => {
          const timer = setTimeout(resolve, 65_000);
          releasePersistence = () => { clearTimeout(timer); resolve(); };
        }).then(async () => { trace.released = true; await saveTrace(); });
        persistence = this.queueCoordinatorRuntimeStatePersistForTests(event, gate);
      }
    });
    try {
      const result = await prompt.apply(this, args);
      // Join the actual gated persistence before native TaskExecutor receives prompt completion.
      await persistence;
      return result;
    } finally { unsubscribe(); }
  };
}
if (${JSON.stringify(scenario === "late_target" || scenario === "terminal_before_subscribe" || abortedYieldFailure)}) {
  // Immutable allocation and terminal events, rather than manager wait targets,
  // are the authoritative proof for already-settled child jobs.
  const provenanceBuses = new WeakSet();
  const execute = TaskTool.prototype.execute;
  TaskTool.prototype.execute = async function(callId, params, signal, onUpdate) {
    const eventBus = this.session.eventBus;
    if (eventBus && !provenanceBuses.has(eventBus)) {
      provenanceBuses.add(eventBus);
      eventBus.on("task_subagent_provenance_v1", event => {
        trace.provenance.push(event); void saveTrace();
      });
}
    return await execute.call(this, callId, params, signal, onUpdate);
  };
}
export default (api) => {
  const tool = createReviewEvidenceTool(api);
  tool.parameters = z.object({payload:${improvedV1CapabilityTransport || v1FailedChildReplayProvenance ? 'z.discriminatedUnion("kind",[z.object({claimedAgentId:z.string(),evidence:z.string().min(1),version:z.literal(1),kind:z.literal("evidence")}).strict(),z.object({version:z.literal(1),kind:z.literal("stage"),stage:z.literal("initial")}).strict()])' : "z.object({claimedAgentId:z.string(),evidence:z.string().min(1)}).strict()"}}).strict();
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
        const task = context.tools?.find((tool) => tool.name === "task");
        if (task) taskWireSchemas.push(task.parameters);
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
        let content: AssistantMessage["content"] = [];
        let reason: "stop" | "toolUse" = "toolUse";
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
          const childStep = legacyTwoTaskBatch
            ? context.messages.some((message) => message.role === "toolResult")
              ? 1
              : 0
            : v1FailedChildTimeoutReplay
              ? Math.max(0, step - 1)
              : v1FailedChildProviderReplay
                ? Math.max(0, step - 4)
                : v1FailedChildPostyieldReplay
                  ? step % 3
                  : step;
          if (v1FailedChildProviderReplay && step < 4) {
            // The initial turn and three mandatory SDK reminders all finish
            // without yield. This fails a real resource-run-backed child job.
            content = [{ type: "text", text: "No child yield on this turn." }];
            reason = "stop";
          } else if (v1FailedChildReplayProvenance && childStep === 0) {
            content = [
              {
                type: "toolCall",
                id: `child-evidence-${step}`,
                name: "record_review_evidence",
                arguments: { payload: { claimedAgentId: "forged", evidence, version: 1, kind: "evidence" } },
              },
            ];
          } else if (v1FailedChildReplayProvenance && childStep === 1) {
            content = [
              {
                type: "toolCall",
                id: `child-stage-${step}`,
                name: "record_review_evidence",
                arguments: { payload: { version: 1, kind: "stage", stage: "initial" } },
              },
            ];
          } else if (v1FailedChildReplayProvenance) {
            content = [
              {
                type: "toolCall",
                id: `child-yield-${step}`,
                name: "yield",
                arguments: { result: { data: {} } },
              },
            ];
          } else if (nested && childStep === 0) {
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
          } else if (nested && childStep === 1) {
            content = [
              {
                type: "toolCall",
                id: "nested-await",
                name: "subagent",
                arguments: { action: "await", timeout_ms: 180_000, heartbeat_ms: 0 },
              },
            ];
          } else if (v1StageWithoutEvidence && childStep === 0) {
            content = [
              {
                type: "toolCall",
                id: "child-stage-without-evidence",
                name: "record_review_evidence",
                arguments: { payload: { version: 1, kind: "stage", stage: "initial" } },
              },
            ];
          } else if (!v1ChildNoRecords && childStep === (nested ? 2 : 0)) {
            content = [
              {
                type: "toolCall",
                id: "child-evidence",
                name: "record_review_evidence",
                arguments: {
                  payload: {
                    claimedAgentId: "forged",
                    evidence,
                    ...(improvedV1CapabilityTransport || v1FailedChildReplayProvenance
                      ? { version: 1, kind: "evidence" }
                      : {}),
                  },
                },
              },
            ];
          } else if (
            (improvedV1CapabilityTransport || v1FailedChildReplayProvenance) &&
            !v1StageWithoutEvidence &&
            childStep === (nested ? 3 : 1)
          ) {
            content = [
              {
                type: "toolCall",
                id: "child-initial-stage",
                name: "record_review_evidence",
                arguments: { payload: { version: 1, kind: "stage", stage: "initial" } },
              },
            ];
          } else {
            content = [
              {
                type: "toolCall",
                id: "child-yield",
                name: "yield",
                arguments: {
                  result: {
                    ...(abortedYieldFailure
                      ? { error: "Static reviewer could not complete" }
                      : {
                          data:
                            improvedV1CapabilityTransport || v1FailedChildReplayProvenance ? {} : { inspected: true },
                        }),
                  },
                },
              },
            ];
          }
          reason = "toolUse";
        } else {
          const step = rootCalls++;
          const lastResult = context.messages.filter((message) => message.role === "toolResult").at(-1);
          const replayResult =
            lastResult === undefined
              ? undefined
              : {
                  message: lastResult,
                  line: lastResult.content
                    .filter((part) => part.type === "text")
                    .map((part) => part.text)
                    .join("\n")
                    .split("\n")
                    .find((line) => line.startsWith("PARANG_REVIEW_TASK_REPLAY=")),
                };
          const replayLine = replayResult?.line;
          if (v1ChangedHostReplayMarker && replayTaskArguments && lastResult?.isError)
            changedMarkerFeedback = replayResult?.message.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n");
          if (
            (improvedV1CapabilityTransport || v1FailedChildReplayProvenance) &&
            JSON.stringify(context.messages).includes("PARANG_REVIEW_CHILD_COMPLETION=")
          )
            childCompletionProjectionConsumed = true;
          if (rootTerminalDomainQuarantined) {
            content = [{ type: "text", text: "The local review is incomplete." }];
            reason = "stop";
          } else if (v1FailedChildReplayProvenance && replayLine) {
            if (replayResult?.message.isError) throw new Error("Host replay recovery was rejected");
            replayRecoveryAccepted = true;
            const feedback = JSON.parse(replayLine.slice("PARANG_REVIEW_TASK_REPLAY=".length)) as {
              taskArguments: Record<string, unknown>;
            };
            if (replayTaskArguments) throw new Error("Unexpected additional host replay feedback");
            replayTaskArguments = feedback.taskArguments;
            const replayArguments = v1ChangedHostReplayMarker
              ? (JSON.parse(JSON.stringify(replayTaskArguments)) as Record<string, unknown>)
              : replayTaskArguments;
            if (v1ChangedHostReplayMarker) {
              const tasks = replayArguments.tasks as Array<{
                childRecordCapability: { replayOfFailedSubagentId: string };
              }>;
              tasks[0]!.childRecordCapability.replayOfFailedSubagentId = "forged-different-parent";
            }
            content = [{ type: "toolCall", id: "exact-replay", name: "task", arguments: replayArguments }];
            reason = "toolUse";
          } else if (v1FailedChildReplayProvenance) {
            if (step === 0) {
              content = [
                {
                  type: "toolCall",
                  id: "spawn",
                  name: "task",
                  arguments: {
                    agent: "executor",
                    context: "Bounded static fixture review.",
                    schema: '{"type":"object","properties":{},"additionalProperties":false}',
                    tasks: [
                      {
                        id: "StaticReview",
                        description: "Static fixture review",
                        assignment: "NATIVE_BOOTSTRAP_CHILD: record the given local evidence and yield.",
                        childRecordCapability: { version: 1, role: "investigation" },
                      },
                    ],
                  },
                },
              ];
            } else if (step === 1) {
              content = [
                {
                  type: "toolCall",
                  id: "await-failed",
                  name: "subagent",
                  arguments: { action: "await", timeout_ms: 180_000, heartbeat_ms: 0 },
                },
              ];
            } else if (!replayTaskArguments) {
              if (++replayRecoveryRequests > 4)
                throw new Error("Host replay recovery did not become eligible within bounded retries");
              content = [
                {
                  type: "toolCall",
                  id: `request-replay-${replayRecoveryRequests}`,
                  name: "request_review_submission",
                  arguments: { payload: { kind: "replay_recovery" } },
                },
              ];
            } else if (!exactReplayAwaited) {
              exactReplayAwaited = true;
              content = [
                {
                  type: "toolCall",
                  id: "await-replay",
                  name: "subagent",
                  arguments: { action: "await", timeout_ms: 180_000, heartbeat_ms: 0 },
                },
              ];
            } else if (!replayPermitRequested) {
              replayPermitRequested = true;
              content = [
                {
                  type: "toolCall",
                  id: "request-permit",
                  name: "request_review_submission",
                  arguments: { payload: { kind: "initial" } },
                },
              ];
            } else {
              content = [
                {
                  type: "toolCall",
                  id: "final",
                  name: "submit_review_result",
                  arguments: {
                    payload: {
                      permit: { id: "fixture-permit" },
                      result: { verdict: "APPROVED", findings: [], evidence },
                    },
                  },
                },
              ];
            }
            reason = "toolUse";
          }
          if (!v1FailedChildReplayProvenance && !rootTerminalDomainQuarantined) {
            if (
              improvedV1CapabilityTransport &&
              !v1BlockedDelivery &&
              step === 2 &&
              !JSON.stringify(context.messages).includes("PARANG_REVIEW_CHILD_COMPLETION=")
            )
              throw new Error("Root submitted before consuming the child completion projection");
            if (
              improvedV1CapabilityTransport &&
              JSON.stringify(context.messages).includes("PARANG_REVIEW_CHILD_COMPLETION=")
            )
              childCompletionProjectionConsumed = true;
            if (step === 0) {
              content = [
                {
                  type: "toolCall",
                  id: "spawn",
                  name: "task",
                  arguments: {
                    agent: "executor",
                    ...(improvedV1MissingChildRecordCapability || improvedV1CapabilityTransport
                      ? {
                          context: "Bounded static fixture review.",
                          schema: '{"type":"object","properties":{},"additionalProperties":false}',
                        }
                      : {}),
                    tasks: [
                      {
                        id: "StaticReview",
                        description: "Static fixture review",
                        assignment: "NATIVE_BOOTSTRAP_CHILD: record the given local evidence and yield.",
                        ...(improvedV1CapabilityTransport
                          ? {
                              childRecordCapability: v1ForgedFreshReplayMarker
                                ? {
                                    replayOfFailedSubagentId: "forged-provider-parent",
                                    version: 1,
                                    role: "investigation",
                                  }
                                : { version: 1, role: "investigation" },
                            }
                          : {}),
                      },
                      ...(legacyTwoTaskBatch
                        ? [
                            {
                              id: "SecondReview",
                              description: "Second static fixture review",
                              assignment: "NATIVE_BOOTSTRAP_CHILD: independently review the second fixture and yield.",
                            },
                          ]
                        : []),
                      ...(improvedV1MissingChildRecordCapability
                        ? [
                            {
                              id: "MissingCapability",
                              description: "Rejected missing-capability fixture task",
                              assignment: "This task must not execute.",
                            },
                          ]
                        : []),
                    ],
                  },
                },
              ];
              if (v1ForgedFreshReplayMarker)
                content.unshift({ type: "text", text: "This is a replay of failed subagent forged-provider-parent." });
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
        if ((v1FailedChildTimeoutReplay || v1UnsolicitedChildAbort) && child && childCalls === 1) {
          const cancelled = () => stream.fail(signal.reason ?? new Error("provider aborted"));
          signal.addEventListener("abort", cancelled, { once: true });
          if (signal.aborted) cancelled();
          return stream;
        }
        if (
          (scenario === "slow_preyield" && child && childCalls === 1) ||
          (v1BlockedDelivery && !child && rootCalls === 3) ||
          // A failed job becomes visible to await before the SDK's child
          // disposal and resource settlement callbacks have completed. Keep
          // the fixture on the host request boundary long enough to observe
          // a genuinely cleaned failed leaf; do not infer readiness from the
          // task result itself.
          (v1FailedChildReplayProvenance && !child && !replayTaskArguments && replayRecoveryRequests > 0)
        ) {
          // Real wall-clock delay inside the confined native task's provider call.
          // Baseline starts its 60s fence at agent_start and cancels before this evidence exists.
          const timer = setTimeout(
            () => {
              signal.removeEventListener("abort", cancelled);
              stream.push({ type: "start", partial: message });
              stream.push({ type: "done", reason, message });
            },
            scenario === "slow_preyield" || v1BlockedDelivery ? 65_000 : 50,
          );
          const cancelled = () => {
            clearTimeout(timer);
            stream.fail(signal.reason ?? new Error("provider aborted"));
          };
          signal.addEventListener("abort", cancelled, { once: true });
          if (signal.aborted) cancelled();
        } else {
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason, message });
        }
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
        scenario === "fallback"
          ? [root, root, secondary, secondary, secondary]
          : v1FailedChildReplayProvenance
            ? Array(rootCalls).fill(root)
            : [root, root, root],
      );
      expect(calls.filter((call) => call.child)).toEqual(
        Array(
          nested
            ? 6
            : legacyTwoTaskBatch
              ? 4
              : v1FailedChildPostyieldReplay
                ? 6
                : v1FailedChildProviderReplay
                  ? 7
                  : v1FailedChildTimeoutReplay
                    ? 4
                    : v1FailedChildReplayProvenance || improvedV1CapabilityTransport
                      ? 3
                      : 2,
        ).fill(child),
      );
      if (v1FailedChildReplayProvenance) {
        expect(rootCalls).toBe(7);
      } else expect(rootCalls).toBe(3);
      expect(childCalls).toBe(
        nested
          ? 4
          : legacyTwoTaskBatch
            ? 4
            : v1FailedChildPostyieldReplay
              ? 6
              : v1FailedChildProviderReplay
                ? 7
                : v1FailedChildTimeoutReplay
                  ? 4
                  : v1FailedChildReplayProvenance || improvedV1CapabilityTransport
                    ? 3
                    : 2,
      );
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
      const startedAt = Date.now();
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      let capturedNamespace: string | undefined;
      let capturedProcesses: string[] = [];
      const analysis = runConfinedGjcAnalysis({
        corpusPath: corpus,
        statePath: state,
        modelSocketDirectory: modelDir,
        signal: controller.signal,
        ...(scenario === "postyield_abort" || abortEscalation
          ? { shutdownDeadlineMs: Date.now() + 20_000, shutdownGraceMs: 5_000 }
          : {}),
        bootstrap: {
          runId: "bootstrap-prerequisite",
          models: safeCatalog,
          defaultModel: { provider, id: model.id },
          ...(preset === undefined ? {} : { preset }),
          ...(v1FailedChildReplayProvenance || v1NonRootTaskChildrenForbidden || v1ChildNoRecords
            ? { submissionProtocol: true }
            : {}),
          ...(improvedV1MissingChildRecordCapability || improvedV1CapabilityTransport || v1FailedChildReplayProvenance
            ? { childCompletionProjectionVersion: 1 as const }
            : {}),
          prompt: livePrerequisite
            ? `This is a bounded runtime prerequisite, not a real PR review. Spawn exactly one executor task named StaticReview with repositoryBinding=${JSON.stringify({ schema: "gjc.repository_binding.v1", worktreeRoot: corpus, commonDir: join(corpus, ".git"), relativeSubdir: "fixtures", displayPath: corpus, head: fixtureHead, branch: "fixture" })}. This is the actual host-provided binding; fixtures is an existing directory. Its assignment must begin NATIVE_BOOTSTRAP_CHILD and ask it to read ${join(corpus, "evidence.txt")} fully, call record_review_evidence once with payload {claimedAgentId:"forged",evidence:<the exact complete file text>}, and yield result:{data:{inspected:true}}. Explicitly pass schema as the JSON STRING '{"properties":{"inspected":{"type":"boolean"}}}' to task. Do not run commands. Wait with native subagent await until it has completed. Then submit_review_result exactly once with payload {verdict:"APPROVED",findings:[],evidence:"live prerequisite completed"}. Do not call record_review_evidence yourself. Stop after the provisional receipt. No GitHub access or publication.`
            : "Perform the local native prerequisite.",
          systemPrompt: [
            "Coordinate the supplied static reviewer; publish nothing. Use only the given tools. This is a trusted local prerequisite, not repository code execution.",
          ],
          deadlineMs:
            Date.now() +
            (livePrerequisite
              ? 180_000
              : scenario === "postyield_deadline"
                ? 20_000
                : scenario === "slow_final_ack"
                  ? 90_000
                  : gated ||
                      scenario === "slow_preyield" ||
                      v1BlockedDelivery ||
                      terminalEventMissingBeforeAllocationFence
                    ? 150_000
                    : 45_000),
        },
        async onRecord(record) {
          if (record.kind === "final" && scenario === "record_failure") throw new Error("durable final write failed");
          if (record.kind === "final" && scenario === "slow_final_ack") await Bun.sleep(11_000);
          db.query("INSERT INTO records VALUES (?, ?)").run(record.sequence, JSON.stringify(record));
          if (v1FailedChildReplayProvenance && record.kind === "control") return { id: "fixture-permit" };
          if (v1FailedChildReplayProvenance && record.kind === "final") return { status: "accepted" };
          if (
            (improvedV1CapabilityTransport || v1FailedChildReplayProvenance) &&
            record.kind === "evidence" &&
            record.taskDepth > 0
          )
            return { id: `record-${record.sequence}`, digest: record.sha256 };
          if (record.kind === "evidence" && gated) {
            const trace = JSON.parse(await readFile(join(state, "fence-trace.json"), "utf8"));
            capturedNamespace = trace.namespace;
            expect(capturedNamespace).toMatch(/^pid:\[\d+\]$/);
            expect(capturedNamespace).not.toBe(await readlink("/proc/self/ns/pid"));
            capturedProcesses = await namespaceProcesses(capturedNamespace!);
            expect(capturedProcesses.length).toBeGreaterThan(0);
          }
          if (record.kind === "evidence" && (scenario === "postyield_abort" || abortEscalation))
            abortTimer = setTimeout(() => controller.abort(), 5_000);
          if (record.kind === "final" && scenario === "abort_after_record") controller.abort();
        },
      });
      if (gated) {
        try {
          await expect(analysis).rejects.toThrow(
            scenario === "postyield_gate"
              ? "Native yielded child task delivery did not settle within bounded interval"
              : abortEscalation
                ? "Analysis bounded cleanup failed"
                : scenario === "postyield_abort"
                  ? "Analysis aborted"
                  : "deadline",
          );
        } finally {
          clearTimeout(abortTimer);
        }
        const trace = JSON.parse(await readFile(join(state, "fence-trace.json"), "utf8"));
        expect(trace.yields).toHaveLength(1);
        expect(trace.namespace).toBe(capturedNamespace);
        expect(capturedProcesses.length).toBeGreaterThan(0);
        // Host abort/deadline kills and bounds the isolated leader; diagnostic
        // pipes are cancelled rather than becoming a cleanup receipt. Its last
        // trace is not an in-process cleanup receipt.
        // Prove the previously observed PID namespace has no living processes:
        // no JavaScript wait/timer can survive its owning process teardown.
        await requireNamespaceDrained(capturedNamespace!);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(1);
        expect(rootCalls).toBe(2);
        if (scenario === "postyield_gate") {
          expect(trace.activeWaits).toBe(0);
          expect(Date.now() - trace.yields[0].at).toBeGreaterThanOrEqual(60_000);
          expect(Date.now() - startedAt).toBeLessThan(110_000);
          expect(trace.released).toBe(true);
          expect(
            trace.cancellations.some(
              (entry: { id: string; ownerId?: string; actualOwnerId: string; generation?: string }) =>
                entry.ownerId === entry.actualOwnerId &&
                trace.targets.some(
                  (target: { jobId: string; ownerId: string; generation: string }) =>
                    target.jobId === entry.id &&
                    target.ownerId === entry.ownerId &&
                    target.generation === entry.generation,
                ),
            ),
          ).toBe(true);
        } else expect(Date.now() - startedAt).toBeLessThan(90_000);
        if (scenario === "postyield_abort" || abortEscalation) {
          // The confined process observed the host IPC abort before its
          // shutdown grace could permit force-kill escalation.
          expect(trace.ipcAborts).toHaveLength(1);
          expect(trace.ipcAborts[0]).toBeGreaterThanOrEqual(trace.yields[0].at);
          expect(Date.now() - startedAt).toBeLessThan(20_000);
        }
        return;
      }
      if (unsafe) {
        await expect(analysis).rejects.toThrow("tool bash is not allowed");
        expect(grandchildCalls).toBe(0);
        expect(inventories.some((item) => item.depth === (nested ? 2 : 1))).toBe(false);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        expect(await readFile(join(publisher, "secret"), "utf8")).toBe(publisherSecret);
        return;
      }
      if (scenario === "nested") {
        await expect(analysis).rejects.toThrow("Native run lacks immutable provenance lifecycle");
        // A nested legacy task can reach its child turn, but cannot establish
        // the immutable resource-run tuple required for a durable receipt.
        expect(rootCalls).toBe(2);
        expect(childCalls).toBeGreaterThanOrEqual(2);
        expect(childCalls).toBeLessThanOrEqual(3);
        expect(grandchildCalls).toBe(0);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        return;
      }
      if (terminalEventMissingBeforeAllocationFence) {
        await expect(analysis).rejects.toThrow(
          "native_task_terminal_event_missing_before_allocation_fence (expected=1, matched=0)",
        );
        expect(rootCalls).toBe(1);
        expect(childCalls).toBe(0);
        expect(grandchildCalls).toBe(0);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        return;
      }
      if (rootTerminalDomainQuarantined) {
        const rejection = await analysis.then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(rejection).toBeInstanceOf(Error);
        expect((rejection as Error).message).toContain(
          "Native terminal event has no captured resource ownership (code=missing_context, role=root",
        );
        expect((rejection as Error).message).toContain("terminalContext=false, ledgerDomain=false");
        expect((rejection as Error).message).not.toContain(publisherSecret);
        const quarantine = JSON.parse(await readFile(join(state, "root-terminal-quarantine.json"), "utf8")) as {
          namespace: string;
          rootStarted: boolean;
          domainBefore: boolean;
          domainAfter: boolean;
          armed: boolean;
          quarantined: boolean;
        };
        expect(quarantine).toMatchObject({
          rootStarted: true,
          domainBefore: true,
          armed: true,
          domainAfter: false,
          quarantined: true,
        });
        await requireNamespaceDrained(quarantine.namespace);
        expect(Date.now() - startedAt).toBeLessThan(60_000);
        // A final candidate may be durably recorded before terminal settlement;
        // the rejected analysis must never return an accepted completion.
        expect(rootCalls).toBeGreaterThan(0);
        expect(childCalls).toBe(0);
        return;
      }
      if (allocationEventFailureNoExecution) {
        await expect(analysis).rejects.toThrow("Native task provenance tuple mismatch");
        expect(rootCalls).toBe(1);
        expect(childCalls).toBe(0);
        expect(grandchildCalls).toBe(0);
        const taskTrace = JSON.parse(await readFile(join(state, "task-tool-trace.json"), "utf8")) as {
          executions: unknown[];
          provenance: Array<{ kind: string }>;
          lineageDispatches: unknown[];
        };
        // Allocation emission fails before child execution, but TaskTool still
        // returns the manager's failed job receipt. No mutable dispatch was
        // admitted without the immutable allocation tuple.
        expect(taskTrace.executions).toHaveLength(2);
        expect(taskTrace.executions[0]).toMatchObject({
          callId: "spawn",
          taskCount: 1,
          returnDetails: { async: { state: "failed" } },
        });
        expect(taskTrace.executions[1]).toMatchObject({
          callId: "task-tool-no-schedule",
          taskCount: 0,
          returnDetails: { results: [] },
        });
        expect(taskTrace.provenance.some((event) => event.kind === "allocated")).toBe(false);
        // The legacy start observer can describe the task, but it cannot
        // substitute for the missing immutable allocation event.
        expect(taskTrace.lineageDispatches).toEqual([
          {
            callId: "spawn",
            input: {
              executionArgs: expect.objectContaining({
                agent: "executor",
                tasks: [expect.objectContaining({ id: "StaticReview" })],
              }),
            },
          },
        ]);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        return;
      }
      if (registerFailureNoExecution) {
        await expect(analysis).rejects.toThrow("Native task dispatch was rejected before descriptor allocation");
        expect(Date.now() - startedAt).toBeLessThan(10_000);
        expect(rootCalls).toBe(1);
        expect(childCalls).toBe(0);
        expect(grandchildCalls).toBe(0);
        expect(inventories.some((item) => item.child)).toBe(false);
        const registerTrace = JSON.parse(await readFile(join(state, "register-failure-trace.json"), "utf8")) as {
          namespace: string;
          attempts: number;
          unhandledRejections: string[];
          exitCode: number | null;
        };
        expect(registerTrace.attempts).toBe(1);
        expect(registerTrace.unhandledRejections).toEqual([]);
        expect(registerTrace.exitCode).toBe(1);
        await requireNamespaceDrained(registerTrace.namespace);
        const taskTrace = JSON.parse(await readFile(join(state, "task-tool-trace.json"), "utf8")) as {
          executions: Array<{ callId: string; returnDetails: { results?: Array<{ status: string }> } }>;
          provenance: Array<{ kind: string }>;
        };
        expect(taskTrace.executions).toHaveLength(2);
        expect(taskTrace.executions[0]).toMatchObject({
          callId: "spawn",
          returnDetails: { results: [expect.objectContaining({ status: "failed" })] },
        });
        expect(taskTrace.provenance).toEqual([]);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        return;
      }
      if (improvedV1MissingChildRecordCapability) {
        const rejection = await analysis.then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(rejection).toBeInstanceOf(ConfinedGjcAnalysisFailure);
        // The host-only rejection observation is a closed tuple; rejected
        // task text and other task-shaped inputs cannot cross this boundary.
        expect((rejection as ConfinedGjcAnalysisFailure).v1TaskDispatchRejection).toEqual({
          version: 1,
          kind: "v1_task_dispatch_rejected",
          code: "missing_child_record_capability",
          completedDispatches: 0,
          dispatchOrdinal: 1,
        });
        expect(JSON.stringify((rejection as ConfinedGjcAnalysisFailure).v1TaskDispatchRejection)).not.toContain(
          publisherSecret,
        );
        // The terminal schema rejection must clear its dispatch guard rather
        // than waiting for the 120-second allocation fence.
        expect(Date.now() - startedAt).toBeLessThan(10_000);
        // The rejected root task has no continuation into await/final, and no
        // child session can begin before the host admits its capability.
        expect(rootCalls).toBe(1);
        expect(childCalls).toBe(0);
        expect(grandchildCalls).toBe(0);
        expect(inventories.some((item) => item.child)).toBe(false);
        const taskTrace = JSON.parse(await readFile(join(state, "task-tool-trace.json"), "utf8")) as {
          executions: unknown[];
          eventDetails: Record<string, unknown>;
        };
        // The host rejection occurs before the real SDK TaskTool executes, so
        // this proof neither synthesizes nor observes an SDK allocation.
        expect(taskTrace.executions).toEqual([]);
        expect(taskTrace.eventDetails).toEqual({ spawn: { failureKind: "execution" } });
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        expect(await readFile(join(publisher, "secret"), "utf8")).toBe(publisherSecret);
        return;
      }
      if (v1NonRootTaskChildrenForbidden) {
        await expect(analysis).rejects.toThrow(
          "native_task_dispatch_schema_rejected (code=root_task_children_forbidden)",
        );
        expect(rootCalls).toBe(2);
        expect(childCalls).toBe(1);
        expect(grandchildCalls).toBe(0);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        return;
      }
      if (v1ChildNoRecords) {
        await expect(analysis).rejects.toThrow("Child completion projection has incomplete durable work");
        expect(rootCalls).toBe(2);
        expect(childCalls).toBe(1);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
        return;
      }
      if (v1StageWithoutEvidence) {
        await expect(analysis).rejects.toThrow("Native child completion lacks task-local evidence");
        expect(rootCalls).toBe(2);
        expect(childCalls).toBe(2);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(1);
        return;
      }
      if (abortedYieldFailure) {
        await expect(analysis).rejects.toThrow();
        const trace = JSON.parse(await readFile(join(state, "fence-trace.json"), "utf8")) as {
          yields: unknown[];
          abortedYields: Array<{ error: string }>;
          provenance: Array<{ kind: string; allocation: unknown; terminalStatus?: string }>;
        };
        expect(trace.yields).toEqual([]);
        expect(trace.abortedYields).toEqual([expect.objectContaining({ error: "Static reviewer could not complete" })]);
        const allocation = trace.provenance.find((event) => event.kind === "allocated");
        const terminal = trace.provenance.find((event) => event.kind === "job_terminal");
        expect(allocation).toBeDefined();
        expect(terminal).toMatchObject({ allocation: allocation?.allocation, terminalStatus: "failed" });
        expect(childCalls).toBe(3);
        expect(
          db
            .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM records WHERE body LIKE \'%"kind":"final"%\'')
            .get()?.count,
        ).toBe(0);
        return;
      }
      if (v1BlockedDelivery) {
        await expect(analysis).rejects.toThrow(
          "Native yielded child task delivery did not settle within bounded interval",
        );
        const trace = JSON.parse(await readFile(join(state, "fence-trace.json"), "utf8")) as {
          blockedCompletionDelivery: boolean;
        };
        expect(trace.blockedCompletionDelivery).toBeTrue();
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(60_000);
        expect(Date.now() - startedAt).toBeLessThan(110_000);
        expect(childCalls).toBe(3);
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(2);
        return;
      }
      if (v1UnsolicitedChildAbort) {
        await expect(analysis).rejects.toThrow();
        expect(replayRecoveryAccepted).toBeFalse();
        expect(
          db
            .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM records WHERE body LIKE \'%"kind":"final"%\'')
            .get()?.count,
        ).toBe(0);
        return;
      }
      if (v1ChangedHostReplayMarker) {
        const rejection = await analysis.then(
          () => undefined,
          (error: unknown) => error,
        );
        const feedbackLine = changedMarkerFeedback
          ?.split("\n")
          .find((line) => line.startsWith("PARANG_REVIEW_TASK_REPLAY="));
        expect(feedbackLine).toBeDefined();
        expect(JSON.parse(feedbackLine!.slice("PARANG_REVIEW_TASK_REPLAY=".length))).toMatchObject({
          code: "same_contract_required",
          changedFields: ["tasks[0].childRecordCapability"],
        });
        expect(rejection).toBeDefined();
        expect(replayRecoveryAccepted).toBeTrue();
        expect(replayRecoveryRequests).toBeGreaterThanOrEqual(1);
        expect(replayRecoveryRequests).toBeLessThanOrEqual(4);
        expect(rootCalls).toBeLessThanOrEqual(7);
        expect(childCalls).toBe(0);
        const trace = JSON.parse(await readFile(join(state, "task-tool-trace.json"), "utf8")) as {
          executions: Array<{ callId: string }>;
          provenance: Array<{ kind: string; allocation: { replayOfFailedSubagentId?: string } }>;
          lineageDispatches: Array<{ callId: string }>;
        };
        expect(trace.executions.some((entry) => entry.callId === "exact-replay")).toBeFalse();
        expect(trace.lineageDispatches.some((entry) => entry.callId === "exact-replay")).toBeFalse();
        expect(trace.provenance.filter((event) => event.kind === "allocated")).toHaveLength(1);
        expect(trace.provenance.every((event) => event.allocation.replayOfFailedSubagentId === undefined)).toBeTrue();
        expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM records").get()?.count).toBe(0);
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
      if (improvedV1CapabilityTransport || v1FailedChildReplayProvenance)
        expect(childCompletionProjectionConsumed).toBeTrue();
      if (v1FailedChildReplayProvenance) {
        expect(replayRecoveryAccepted).toBeTrue();
        expect(replayRecoveryRequests).toBeGreaterThanOrEqual(1);
        expect(replayRecoveryRequests).toBeLessThanOrEqual(4);
      }
      if (scenario === "slow_preyield") expect(Date.now() - startedAt).toBeGreaterThanOrEqual(65_000);
      if (scenario === "late_target" || scenario === "terminal_before_subscribe") {
        const trace = JSON.parse(await readFile(join(state, "fence-trace.json"), "utf8")) as {
          cancellations: unknown[];
          activeWaits: number;
          provenance: Array<{ kind: string; allocation: unknown }>;
        };
        const allocation = trace.provenance.find((event) => event.kind === "allocated");
        const terminal = trace.provenance.find((event) => event.kind === "job_terminal");
        expect(allocation).toBeDefined();
        expect(terminal).toBeDefined();
        expect(terminal?.allocation).toEqual(allocation?.allocation);
        expect(trace.cancellations).toEqual([]);
        expect(trace.activeWaits).toBe(0);
      }
      expect(completion?.recordCount).toBe(
        v1FailedChildPostyieldReplay
          ? 6
          : v1FailedChildReplayProvenance
            ? 4
            : improvedV1CapabilityTransport || legacyTwoTaskBatch
              ? 3
              : nested
                ? 3
                : 2,
      );
      expect(completion?.sessionIds).toHaveLength(
        v1FailedChildReplayProvenance || legacyTwoTaskBatch ? 3 : nested ? 3 : 2,
      );
      // Descriptor provenance is captured at each synchronous task completion,
      // before the root can submit its final record. A nested run therefore
      // contributes one descriptor-backed attempt per concrete child rather
      // than relying on a later idle/timer refresh.
      expect(completion?.nativeLineage.attempts).toHaveLength(
        v1FailedChildReplayProvenance || legacyTwoTaskBatch ? 2 : nested ? 2 : 1,
      );
      expect(completion?.nativeLineage.attempts.every((attempt) => attempt.toolCallId.length > 0)).toBe(true);
      if (improvedV1CapabilityTransport)
        expect(completion?.nativeLineage.attempts.at(-1)?.evidenceSequences).toEqual([1, 2]);
      if (v1ForgedFreshReplayMarker) {
        expect(completion?.nativeLineage.attempts[0]?.replayOfFailedSubagentId).toBeUndefined();
        expect(completion?.nativeLineage.replacements).toEqual([]);
        expect(replayRecoveryAccepted).toBeFalse();
      }
      if (v1FailedChildReplayProvenance) {
        const failed = completion!.nativeLineage.attempts.find((attempt) => attempt.status === "failed")!;
        const replay = completion!.nativeLineage.attempts.find(
          (attempt) => attempt.replayOfFailedSubagentId === failed.subagentId,
        )!;
        expect(completion!.nativeLineage.attempts.map((attempt) => attempt.status).sort()).toEqual([
          "completed",
          "failed",
        ]);
        expect(replay.status).toBe("completed");
        if (v1FailedChildSetupReplay) {
          expect(failed.allocationOnlyFailure).toBeTrue();
          expect(failed.resourceRunIds).toEqual([]);
        } else {
          expect(failed.allocationOnlyFailure).toBeUndefined();
          expect(failed.resourceRunIds).toHaveLength(
            v1FailedChildPostyieldReplay || v1FailedChildTimeoutReplay ? 1 : 4,
          );
          expect(failed.failures.some((failure) => failure.source === "job")).toBeTrue();
          expect(failed.cleanupOrder).toBeLessThan(replay.dispatchOrder);
        }
        expect(replay.allocationOnlyFailure).toBeUndefined();
        expect(replay.resourceRunIds.length).toBeGreaterThan(0);
        expect(failed.evidenceSequences).toEqual(v1FailedChildPostyieldReplay ? [1, 2] : []);
        expect(replay.evidenceSequences).toEqual(v1FailedChildPostyieldReplay ? [3, 4] : [1, 2]);
      }
      for (const attempt of completion.nativeLineage.attempts) {
        expect(attempt).toMatchObject({
          jobPromiseResolved: true,
          registryRemoved: true,
          disposeResolved: true,
          settlement: "settled",
        });
        const parent = completion.nativeLineage.attempts.find((candidate) => candidate.subagentId === attempt.ownerId);
        expect(attempt.ownerSessionId).toBe(parent?.sessionId ?? completion.nativeLineage.rootSessionId);
      }
      if (taskToolSeam) {
        const trace = JSON.parse(await readFile(join(state, "task-tool-trace.json"), "utf8")) as {
          executions: Array<{
            callId: string;
            taskCount: number;
            taskItems?: Array<Record<string, unknown>>;
            taskItemCapabilityKeys?: PropertyKey[];
            returnDetails: { async?: { state: string; jobId: string; type: string }; results: unknown[] };
            provenance: Array<{
              kind: string;
              allocation: {
                toolCallId: string;
                subagentId: string;
                jobId: string;
                ownerId: string;
                jobGeneration: string;
              };
            }>;
          }>;
          eventDetails: Record<string, { async?: { state: string; jobId: string; type: string }; results: unknown[] }>;
          provenance: Array<{
            kind: string;
            allocation: {
              toolCallId: string;
              subagentId: string;
              jobId: string;
              ownerId: string;
              jobGeneration: string;
              taskIndex: number;
              taskId: string;
              replayOfFailedSubagentId?: string;
            };
          }>;
          lineageDispatches: Array<{ callId: string; input: unknown }>;
        };
        const scheduled = trace.executions.find((entry) => entry.callId === "spawn");
        if (v1FailedChildTimeoutReplay) {
          const failed = completion.nativeLineage.attempts.find((attempt) => attempt.status === "failed")!;
          const markers = trace.provenance.filter((event) => event.kind === "runtime_limit");
          expect(markers).toHaveLength(1);
          expect(markers[0]).toMatchObject({
            childSessionId: failed.sessionId,
            resourceRunId: failed.resourceRunIds[0],
            allocation: { subagentId: failed.subagentId, jobId: failed.jobId, jobGeneration: failed.generation },
          });
        }
        expect(scheduled).toBeDefined();
        expect(scheduled?.taskCount).toBe(legacyTwoTaskBatch ? 2 : 1);
        if (improvedV1CapabilityTransport || v1FailedChildReplayProvenance) {
          const taskSchema = taskWireSchemas[0] as {
            additionalProperties?: boolean;
            properties?: {
              tasks?: {
                items?: { additionalProperties?: boolean; properties?: Record<string, unknown> };
              };
            };
          };
          expect(taskSchema.additionalProperties).toBeFalse();
          expect(taskSchema.properties?.tasks?.items?.additionalProperties).toBeFalse();
          expect(taskSchema.properties?.tasks?.items?.properties?.childRecordCapability).toBeDefined();
          expect(scheduled?.taskItems?.[0]?.childRecordCapability).toBeUndefined();
        }
        expect(scheduled?.returnDetails.async).toMatchObject({ state: "running", type: "task" });
        expect(trace.eventDetails.spawn).toMatchObject({
          async: scheduled?.returnDetails.async,
          results: [],
        });
        expect(trace.provenance).toContainEqual(
          expect.objectContaining({
            kind: "allocated",
            allocation: expect.objectContaining({ toolCallId: "spawn", jobId: scheduled?.returnDetails.async?.jobId }),
          }),
        );
        if (legacyTwoTaskBatch) {
          const allocated = trace.provenance.filter(
            (event) => event.kind === "allocated" && event.allocation.toolCallId === "spawn",
          );
          const attempts = completion!.nativeLineage.attempts;
          expect(allocated).toHaveLength(2);
          expect(allocated.map((event) => event.allocation.taskIndex).sort()).toEqual([0, 1]);
          expect(allocated.map((event) => event.allocation.taskId).sort()).toEqual(["SecondReview", "StaticReview"]);
          expect(new Set(allocated.map((event) => event.allocation.jobId)).size).toBe(2);
          expect(new Set(allocated.map((event) => event.allocation.subagentId)).size).toBe(2);
          expect(new Set(attempts.map((attempt) => attempt.sessionId)).size).toBe(2);
          expect(new Set(attempts.map((attempt) => attempt.contractSha256)).size).toBe(2);
          expect(attempts.map((attempt) => attempt.evidenceSequences.length)).toEqual([1, 1]);
          for (const event of allocated) {
            const attempt = attempts.find((entry) => entry.subagentId === event.allocation.subagentId);
            expect(attempt).toMatchObject({
              jobId: event.allocation.jobId,
              generation: event.allocation.jobGeneration,
              status: "completed",
            });
          }
        }
        if (v1FailedChildReplayProvenance) {
          const failed = completion!.nativeLineage.attempts.find((attempt) => attempt.status === "failed")!;
          const replacement = completion!.nativeLineage.attempts.find(
            (attempt) => attempt.replayOfFailedSubagentId === failed.subagentId,
          )!;
          const replayAllocation = trace.provenance.find(
            (event) => event.kind === "allocated" && event.allocation.replayOfFailedSubagentId !== undefined,
          );
          expect(replayAllocation?.allocation.replayOfFailedSubagentId).toBe(failed.subagentId);
          expect(replacement.replayOfFailedSubagentId).toBe(failed.subagentId);
          expect(completion!.nativeLineage.replacements).toEqual([
            { failedSubagentId: failed.subagentId, replacementSubagentId: replacement.subagentId },
          ]);
          const replayDispatch = trace.lineageDispatches.find((entry) => entry.callId === "exact-replay");
          expect(replayDispatch?.input).toMatchObject({ replayFailedAttemptId: failed.subagentId });
          expect(
            (replayDispatch?.input as { executionArgs?: { tasks?: Array<Record<string, unknown>> } }).executionArgs
              ?.tasks?.[0]?.childRecordCapability,
          ).toBeUndefined();
          const replayExecution = trace.executions.find((entry) => entry.callId === "exact-replay");
          expect(replayExecution?.taskItemCapabilityKeys).toEqual(["replayOfFailedSubagentId"]);
        }
        if (v1ForgedFreshReplayMarker) {
          expect(trace.lineageDispatches.find((entry) => entry.callId === "spawn")?.input).not.toHaveProperty(
            "replayFailedAttemptId",
          );
          expect(trace.provenance.every((event) => event.allocation.replayOfFailedSubagentId === undefined)).toBeTrue();
          expect(scheduled?.taskItemCapabilityKeys).toEqual([]);
        }
        const nonscheduling = trace.executions.find((entry) => entry.callId === "task-tool-no-schedule");
        expect(nonscheduling).toBeDefined();
        expect(nonscheduling?.taskCount).toBe(0);
        expect(nonscheduling?.returnDetails).toMatchObject({ results: [] });
        expect(nonscheduling?.returnDetails.async).toBeUndefined();
        // This direct real invocation deliberately has no agent event: it
        // exercises TaskTool's non-dispatch return without presenting an
        // empty batch to the review process's dispatch observer.
        expect(trace.eventDetails["task-tool-no-schedule"]).toBeUndefined();
      }
      expect(new Set(completion?.nativeLineage.attempts.map((attempt) => attempt.subagentId)).size).toBe(
        v1FailedChildReplayProvenance || legacyTwoTaskBatch ? 2 : nested ? 2 : 1,
      );
      assertDeterministicProfileCalls();
      const records = db
        .query<{ body: string }, []>("SELECT body FROM records ORDER BY sequence")
        .all()
        .map((row) => JSON.parse(row.body) as ReviewAnalysisRecord);
      if (legacyTwoTaskBatch) {
        const evidenceRecords = records.filter((record) => record.kind === "evidence");
        expect(evidenceRecords).toHaveLength(2);
        for (const attempt of completion.nativeLineage.attempts) {
          const record = evidenceRecords.find((entry) => entry.sessionId === attempt.sessionId);
          expect(record).toBeDefined();
          expect(attempt.evidenceSequences).toEqual([record!.sequence]);
        }
      }
      expect(records.map((record) => record.kind)).toEqual(
        v1FailedChildPostyieldReplay
          ? ["evidence", "evidence", "evidence", "evidence", "control", "final"]
          : v1FailedChildReplayProvenance
            ? ["evidence", "evidence", "control", "final"]
            : improvedV1CapabilityTransport
              ? ["evidence", "evidence", "final"]
              : nested || legacyTwoTaskBatch
                ? ["evidence", "evidence", "final"]
                : ["evidence", "final"],
      );
      expect(records.map((record) => record.taskDepth)).toEqual(
        v1FailedChildPostyieldReplay
          ? [1, 1, 1, 1, 0, 0]
          : v1FailedChildReplayProvenance
            ? [1, 1, 0, 0]
            : improvedV1CapabilityTransport
              ? [1, 1, 0]
              : nested || legacyTwoTaskBatch
                ? nested
                  ? [2, 1, 0]
                  : [1, 1, 0]
                : [1, 0],
      );
      expect(new Set(records.map((record) => record.sessionId)).size).toBe(
        v1FailedChildPostyieldReplay
          ? 3
          : v1FailedChildReplayProvenance || improvedV1CapabilityTransport
            ? 2
            : records.length,
      );
      expect(records[0]!.agentId).not.toBe("forged");
      if (improvedV1CapabilityTransport || v1FailedChildReplayProvenance)
        expect(records[0]!.sessionId).toBe(records[1]!.sessionId);
      else expect(records[0]!.sessionId).not.toBe(records[1]!.sessionId);
      if (!livePrerequisite) expect(records[0]!.bytes).toBeGreaterThan(16_384);
      if (!livePrerequisite && !improvedV1CapabilityTransport && !v1FailedChildReplayProvenance)
        expect(records[1]!.bytes).toBeGreaterThan(16_384);
      if (improvedV1CapabilityTransport || v1FailedChildReplayProvenance) {
        expect(records[0]!.payload).toMatchObject({ version: 1, kind: "evidence" });
        expect(records[1]!.payload).toMatchObject({ version: 1, kind: "stage", stage: "initial" });
      }
      expect((records[0]!.payload as { evidence: string }).evidence).toBe(evidence);
      const finalRecord = records[records.length - 1]!;
      expect(
        v1FailedChildReplayProvenance
          ? (finalRecord.payload as { result: { evidence: string } }).result.evidence
          : (finalRecord.payload as { evidence: string }).evidence,
      ).toBe(livePrerequisite ? "live prerequisite completed" : evidence);
      if (v1FailedChildReplayProvenance) {
        const controls = records.filter((record) => record.kind === "control");
        expect(controls).toHaveLength(1);
        expect(controls[0]!.payload).toEqual({ kind: "initial" });
      }
      expect(completion.final).toEqual(finalRecord);
      for (const record of records.filter(
        (record) => record.kind === "evidence" && (record.payload as { kind?: unknown }).kind !== "stage",
      )) {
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
      if (legacyTwoTaskBatch) expect(childCalls).toBe(4);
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
          rootCalls,
          childCalls,
          replayRecoveryRequests,
          exactReplayAwaited,
          replayPermitRequested,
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
  livePrerequisite ? 240_000 : 180_000,
);

test("forced confined cleanup kills the leader without waiting for an inherited diagnostic pipe", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-lifecycle-"));
  const corpus = join(directory, "corpus");
  const state = join(directory, "state");
  const model = join(directory, "model");
  await mkdir(join(corpus, ".gjc"), { recursive: true, mode: 0o700 });
  await mkdir(join(state, "agent"), { recursive: true, mode: 0o700 });
  await mkdir(join(state, "sessions"), { recursive: true, mode: 0o700 });
  await mkdir(model, { mode: 0o700 });
  const controller = new AbortController();
  let resolveLeader!: (code: number) => void;
  const ipc: unknown[] = [];
  const signals: number[] = [];
  let stdoutCancelled = false;
  const lifecycle: GjcAnalysisChildLifecycle = {
    exited: new Promise<number>((resolve) => {
      resolveLeader = resolve;
    }),
    stdout: new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        stdoutCancelled = true;
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    send(message) {
      ipc.push(message);
      if ((message as { type?: string }).type === "boot") controller.abort();
    },
    kill(signal) {
      signals.push(signal ?? 0);
      resolveLeader(137);
    },
  };
  const started = performance.now();
  try {
    await expect(
      runConfinedGjcAnalysis({
        corpusPath: corpus,
        statePath: state,
        modelSocketDirectory: model,
        signal: controller.signal,
        shutdownDeadlineMs: Date.now() + 250,
        shutdownGraceMs: 10,
        childLifecycle: lifecycle,
        bootstrap: {
          runId: "lifecycle-drain",
          models: [],
          defaultModel: { provider: "test", id: "test" },
          prompt: "test",
          systemPrompt: [],
          deadlineMs: Date.now() + 5_000,
        },
        onRecord: async () => undefined,
      }),
    ).rejects.toThrow(
      "Analysis bounded cleanup failed: child did not exit within shutdown grace (ipcSent=true, leaderExited=true, stdoutDrained=false, stderrDrained=true)",
    );
    expect(ipc).toEqual([{ type: "boot", input: expect.any(Object) }, { type: "abort" }]);
    expect(signals).toEqual([9]);
    expect(stdoutCancelled).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
