import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai/core";
import type { AsyncJobManager as NativeJobManager } from "@gajae-code/coding-agent/async/job-manager";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";

// Run only as a standalone process: SDK discovery and global registries must not
// share the test runner's profile, cwd, provider registry, or active session.
const originalCwd = process.cwd();
const cliPath = fileURLToPath(new URL("../../node_modules/.bin/gjc", import.meta.url));
const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith("--") && !arg.startsWith("--temp-root=")));
const supportedFlags = new Set([
  "--restricted-role",
  "--nested",
  "--plugin",
  "--probe-forbidden-tools",
  "--plugin-collision",
  "--plugin-provision-failure",
  "--irc-roundtrip",
  "--replace-failed-child",
  "--schema-validation",
  "--observe-settlements",
  "--cancel-yield-drain",
  "--deadline-yield-drain",
  "--race-receipt-only",
]);
const restricted = flags.has("--restricted-role");
const nested = flags.has("--nested");
const plugin = flags.has("--plugin");
const probeForbiddenTools = flags.has("--probe-forbidden-tools");
const pluginCollision = flags.has("--plugin-collision");
const provisioningFailure = flags.has("--plugin-provision-failure");
const ircRoundtrip = flags.has("--irc-roundtrip");
const replaceFailedChild = flags.has("--replace-failed-child");
const schemaValidation = flags.has("--schema-validation");
const observeSettlements = flags.has("--observe-settlements");
const cancelYieldDrain = flags.has("--cancel-yield-drain");
const deadlineYieldDrain = flags.has("--deadline-yield-drain");
const yieldDrainRace = cancelYieldDrain || deadlineYieldDrain;
const raceReceiptOnly = flags.has("--race-receipt-only");
// Leave room below the native executor's five-second disposal budget so the
// deadline can win while the awaited plugin shutdown callback is still active.
const taskMaxRuntimeMs = deadlineYieldDrain ? 3_000 : 15_000;
const evidence = "static evidence\n".repeat(2_048);
const claimedAgentId = "forged-identity-must-not-be-trusted";
const rootToolAllowlist = ["task", "subagent", "irc", "root_sentinel", ...(schemaValidation ? ["yield"] : [])];
const ircQuestion = "NATIVE_PREREQUISITE_IRC_QUESTION: acknowledge this child.";
const ircReply = "NATIVE_PREREQUISITE_IRC_REPLY: root received the child message.";
const deliberateFailure = "NATIVE_PREREQUISITE_EXPECTED_FAILURE";
const childTaskSchema = JSON.stringify({ properties: { marker: { type: "string" } } });
const rootOutputSchema = {
  type: "object",
  properties: { mainReport: { type: "string", enum: ["native-root-complete"] } },
  required: ["mainReport"],
  additionalProperties: false,
};

function payloadReceipt(text: string) {
  return { bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function textContent(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value.map((part) => (record(part).type === "text" ? String(record(part).text ?? "") : "")).join("\n");
}

async function bounded<T>(operation: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${milliseconds}ms`)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Deliberately do not inherit PATH, TMPDIR, provider credentials, proxies,
// NODE_OPTIONS, Bun preload flags, or GJC/PI profile/session overrides.
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, {
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  LANG: "C.UTF-8",
  TERM: "dumb",
  NO_COLOR: "1",
  CI: "1",
});
const tempRoot = args.find((arg) => arg.startsWith("--temp-root="))?.slice("--temp-root=".length) ?? tmpdir();
let directory: string | undefined;
let stage = "arguments";
let receipt: Record<string, unknown> = {};
let failed = false;
const cleanupErrors: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];
try {
  if (!isAbsolute(tempRoot) || !(await stat(tempRoot)).isDirectory())
    throw new Error("Expected an existing absolute temporary root");
  if (args.some((arg) => !arg.startsWith("--temp-root=") && !supportedFlags.has(arg)))
    throw new Error("Unknown fixture argument");
  if ((pluginCollision || provisioningFailure) && !plugin) throw new Error("Plugin scenarios require --plugin");
  if (probeForbiddenTools && !restricted) throw new Error("Forbidden-tool probes require --restricted-role");
  if (replaceFailedChild && (nested || schemaValidation))
    throw new Error("Replacement requires a single child and no schema probe");
  if (replaceFailedChild && !plugin) throw new Error("Replacement requires --plugin for identity-bound evidence");
  if (
    yieldDrainRace &&
    (!observeSettlements ||
      !restricted ||
      !plugin ||
      nested ||
      replaceFailedChild ||
      schemaValidation ||
      ircRoundtrip ||
      (cancelYieldDrain && deadlineYieldDrain))
  )
    throw new Error(
      "Yield-drain race requires restricted single child, plugin, settlement observation, and exactly one race",
    );
  if (raceReceiptOnly && !yieldDrainRace) throw new Error("Compact race receipts require a yield-drain race");
  directory = await mkdtemp(join(tempRoot, "parang-native-prerequisite-"));
  const home = join(directory, "home");
  const agentDir = join(home, ".gjc", "agent");
  const cwd = join(directory, "repository");
  const temporary = join(directory, "tmp");
  const shutdownTargetPath = join(directory, "shutdown-target.json");
  const shutdownReceiptPath = join(directory, "shutdown-receipt.json");
  await Promise.all([
    mkdir(agentDir, { recursive: true }),
    mkdir(join(cwd, ".gjc", "agents"), { recursive: true }),
    mkdir(temporary),
  ]);
  Object.assign(process.env, {
    HOME: home,
    GJC_CODING_AGENT_DIR: agentDir,
    GJC_CONFIG_DIR: ".gjc",
    TMPDIR: temporary,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
  });
  // Native child discovery captures process cwd during import, not just the SDK option.
  process.chdir(cwd);
  const environmentKeysBeforeImport = Object.keys(process.env).sort();
  receipt = {
    directory,
    cwd,
    environmentKeysBeforeImport,
    rootToolAllowlist,
    evidence: payloadReceipt(evidence),
    claimedAgentId,
  };

  stage = "plugin-provisioning";
  const provisioning: Array<{
    scenario: string;
    exitCode: number;
    duplicateTool: boolean;
    stdout: ReturnType<typeof payloadReceipt>;
    stderr: ReturnType<typeof payloadReceipt>;
  }> = [];
  receipt.provisioning = provisioning;
  if (plugin) {
    const shutdownHook = deadlineYieldDrain
      ? `,
      async onSession(event, ctx) {
        if (event.reason !== "shutdown" || !existsSync(${JSON.stringify(shutdownTargetPath)})) return;
        const target = JSON.parse(readFileSync(${JSON.stringify(shutdownTargetPath)}, "utf8"));
        const sessionId = ctx.sessionManager.getSessionId();
        const sessionFile = ctx.sessionManager.getSessionFile();
        if (target.sessionId !== sessionId || target.sessionFile !== sessionFile || target.yieldStatus !== "success") return;
        const receipt = { sessionId, sessionFile, yieldAt: target.yieldAt, shutdownEnteredAt: Date.now(), released: false };
        writeFileSync(${JSON.stringify(shutdownReceiptPath)}, JSON.stringify(receipt));
        try {
          await new Promise((resolve) => setTimeout(resolve, ${taskMaxRuntimeMs + 500}));
        } finally {
          receipt.released = true;
          receipt.shutdownReleasedAt = Date.now();
          writeFileSync(${JSON.stringify(shutdownReceiptPath)}, JSON.stringify(receipt));
        }
      }`
      : "";
    const toolSource = `${deadlineYieldDrain ? 'import { existsSync, readFileSync, writeFileSync } from "node:fs";' : ""}
    export default (api) => ({
      name: "prerequisite_evidence", label: "Prerequisite evidence", description: "Return runtime-owned callback identity.",
      strict: true, parameters: api.zod.object({ claimedAgentId: api.zod.string(), evidence: api.zod.string() }),
      async execute(callId, params, onUpdate, ctx) {
        const data = { callId, sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile(), evidence: params.evidence };
        return { content: [{ type: "text", text: "Runtime identity recorded." }], details: data };
      }${shutdownHook}
    });`;
    const toolDeclaration = {
      name: "prerequisite_evidence",
      path: "evidence.ts",
      surface: "always-on",
      schema: {
        type: "object",
        properties: { claimedAgentId: { type: "string" }, evidence: { type: "string" } },
        required: ["claimedAgentId", "evidence"],
        additionalProperties: false,
      },
    };
    async function installLocalBundle(name: string, duplicateDeclaration: boolean, scenario: string) {
      const bundle = join(directory!, name);
      await mkdir(bundle);
      await writeFile(join(bundle, "evidence.ts"), toolSource);
      await writeFile(
        join(bundle, "gajae-plugin.json"),
        JSON.stringify({
          name,
          version: "1.0.0",
          kind: "gajae-code-plugin",
          subskills: [],
          hooks: [],
          mcps: [],
          system_appendix: [],
          "agent-appendix": [],
          tools: duplicateDeclaration ? [toolDeclaration, toolDeclaration] : [toolDeclaration],
        }),
      );
      // An absolute, existing local directory is the only accepted install source.
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", cliPath, "plugin", "install", bundle, "--project", "--json"],
        {
          cwd,
          env: { ...process.env },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      try {
        const [exitCode, stdout, stderr] = await bounded(
          Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
          15_000,
          "Local plugin install",
        );
        const result = {
          scenario,
          exitCode,
          duplicateTool: /duplicate_tool/.test(`${stdout}\n${stderr}`),
          stdout: payloadReceipt(stdout),
          stderr: payloadReceipt(stderr),
        };
        provisioning.push(result);
        return result;
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
    }
    const installed = await installLocalBundle("parang-prerequisite-evidence", provisioningFailure, "initial");
    if (installed.exitCode !== 0) throw new Error(`Local plugin provisioning refused (exit ${installed.exitCode})`);
    if (provisioningFailure) throw new Error("Invalid duplicate plugin was unexpectedly accepted");
    if (pluginCollision) {
      const collision = await installLocalBundle("parang-prerequisite-collision", false, "collision");
      if (collision.exitCode === 0 || !collision.duplicateTool)
        throw new Error("Expected explicit duplicate_tool collision refusal");
    }
  }

  stage = "sdk-import";
  const [
    { AuthStorage, ModelRegistry, SessionManager },
    { createAgentSession, Settings },
    { AgentRegistry },
    { AsyncJobManager },
    { AssistantMessageEventStream },
    { z },
    { getAgentTerminalOwnerContext },
  ] = await bounded(
    Promise.all([
      import("@gajae-code/coding-agent"),
      import("@gajae-code/coding-agent/sdk"),
      import("@gajae-code/coding-agent/registry/agent-registry"),
      import("@gajae-code/coding-agent/async/job-manager"),
      import("@gajae-code/ai/utils/event-stream"),
      import("zod/v4"),
      import("@gajae-code/agent-core"),
    ]),
    15_000,
    "SDK import",
  );
  const roleTools = {
    child: [
      "read",
      "yield",
      ...(restricted ? [] : ["bash"]),
      ...(nested ? ["task", "subagent", "irc"] : ircRoundtrip ? ["irc"] : []),
    ],
    grandchild: ["read", "yield", "irc"],
  };
  receipt.roleTools = roleTools;
  await writeFile(
    join(cwd, ".gjc", "agents", "probe-child.md"),
    [
      "---",
      "name: probe-child",
      "description: Local native prerequisite child",
      `tools: [${roleTools.child.join(", ")}]`,
      ...(nested ? ["spawns: probe-grandchild"] : []),
      "---",
      "NATIVE_PREREQUISITE_CHILD. Return the supplied local result using yield.",
    ].join("\n"),
  );
  await writeFile(
    join(cwd, ".gjc", "agents", "probe-grandchild.md"),
    [
      "---",
      "name: probe-grandchild",
      "description: Local native descendant prerequisite",
      `tools: [${roleTools.grandchild.join(", ")}]`,
      "---",
      "NATIVE_PREREQUISITE_GRANDCHILD. Return the supplied local result using yield.",
    ].join("\n"),
  );
  stage = "sdk-setup";
  const settings = await bounded(Settings.loadForScope({ cwd, agentDir }), 15_000, "Fixture settings setup");
  cleanups.push(() => settings.close());
  settings.override("tools.discoveryMode", "off");
  settings.override("memory.backend", "off");
  settings.override("skills.enabled", false);
  settings.override("compaction.enabled", false);
  settings.override("goal.enabled", false);
  settings.override("notifications.bellOnComplete", false);
  settings.override("task.maxRuntimeMs", taskMaxRuntimeMs);
  settings.override("task.enableLsp", false);
  settings.override("task.isolation.mode", "none");
  settings.override("task.eager", false);
  const auth = await bounded(AuthStorage.create(join(directory, "fixture-auth.db")), 15_000, "Fixture auth setup");
  cleanups.push(() => auth.close());
  const registry = new ModelRegistry(auth, join(agentDir, "models.yml"), settings, {
    agentDir,
    automaticRefresh: false,
  });
  cleanups.push(() => registry.dispose());
  const subscriptions: Array<() => void> = [];
  cleanups.push(() => {
    for (const unsubscribe of subscriptions) unsubscribe();
  });
  const settlements: Array<Record<string, unknown>> = [];
  const settlementQueries: Promise<void>[] = [];
  const settlementObservationOrder = new Map<AgentSession, { attached: number; providerBarrier: number | null }>();
  let observationSequence = 0;
  const yieldDrain: Record<string, unknown> = {
    mode: cancelYieldDrain ? "cancel" : "deadline",
    runtimeMs: taskMaxRuntimeMs,
  };
  const drainWork: Promise<void>[] = [];
  const releaseDrainGates: Array<() => void> = [];
  if (yieldDrainRace) receipt.yieldDrain = yieldDrain;
  function captureShutdownReceipt() {
    if (!deadlineYieldDrain || !existsSync(shutdownReceiptPath)) return;
    try {
      const observed = record(JSON.parse(readFileSync(shutdownReceiptPath, "utf8")));
      yieldDrain.shutdown = observed;
      yieldDrain.gateReleased = observed.released === true;
      yieldDrain.gateEnteredAt = observed.shutdownEnteredAt;
      yieldDrain.gateReleasedAt = observed.shutdownReleasedAt;
    } catch (error) {
      yieldDrain.shutdownReceiptError =
        error instanceof Error ? error.message.slice(0, 256) : "Shutdown receipt unreadable";
    }
  }
  function injectYieldDrain(current: AgentSession, event: Extract<AgentEvent, { type: "tool_execution_end" }>) {
    if (!yieldDrainRace || current.taskDepth !== 1 || yieldDrain.yieldAt !== undefined) return;
    const id = current.getAgentId()!;
    const native = manager?.getSubagentRecord(id);
    const job = native?.currentJobId ? manager?.getJob(native.currentJobId) : undefined;
    const yieldAt = Date.now();
    Object.assign(yieldDrain, {
      agentId: id,
      sessionId: current.sessionManager.getSessionId(),
      jobId: job?.id,
      ownerId: native?.ownerId,
      generation: job?.generation,
      jobStartTime: job?.startTime,
      yieldAt,
      providerCallsAtYield: providerCallsBySession.get(current.sessionManager.getSessionId()) ?? 0,
      resourceRunId: current.agent.activeResourceRunId ?? null,
      gateReleased: false,
      rootSessionRuntimeMs: [...sessions.values()]
        .find((item) => item.taskDepth === 0)
        ?.settings.get("task.maxRuntimeMs"),
      childSessionRuntimeMs: current.settings.get("task.maxRuntimeMs"),
    });
    if (deadlineYieldDrain) {
      writeFileSync(
        shutdownTargetPath,
        JSON.stringify({
          sessionId: current.sessionManager.getSessionId(),
          sessionFile: current.sessionManager.getSessionFile(),
          yieldAt,
          yieldStatus: "success",
        }),
      );
      yieldDrain.injection = "trusted-plugin-onSession-shutdown";
      if (job)
        drainWork.push(
          job.promise.then(() => {
            yieldDrain.executionUnwoundAt = Date.now();
          }),
        );
      return;
    }
    yieldDrain.injection = "coordinator-persistence-gate";
    const gate = Promise.withResolvers<void>();
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      clearTimeout(releaseTimer);
      clearTimeout(cancelTimer);
      if (yieldDrain.gateReleased) return;
      yieldDrain.gateReleased = true;
      yieldDrain.gateReleasedAt = Date.now();
      gate.resolve();
    };
    releaseDrainGates.push(release);
    releaseTimer = setTimeout(release, 250);
    // Supported test seam: real coordinator persistence is queued on the real
    // yield event. Nothing replaces yield, abort, native events, or the ledger.
    const persistence = current.queueCoordinatorRuntimeStatePersistForTests(event, gate.promise);
    yieldDrain.gateEnteredAt = Date.now();
    if (job) {
      const onAbort = () => {
        yieldDrain.jobSignalAbortedAt = Date.now();
      };
      job.abortController.signal.addEventListener("abort", onAbort, { once: true });
      subscriptions.push(() => job.abortController.signal.removeEventListener("abort", onAbort));
      // Cancellation marks a native job terminal eagerly. Join the actual
      // execution promise so that status alone cannot satisfy drain evidence.
      drainWork.push(
        job.promise.then(() => {
          yieldDrain.executionUnwoundAt = Date.now();
        }),
      );
    }
    drainWork.push(
      persistence.then(
        () => {
          yieldDrain.persistenceDrainedAt = Date.now();
        },
        (error: unknown) => {
          yieldDrain.persistenceError = error instanceof Error ? error.message.slice(0, 256) : "Persistence failed";
        },
      ),
    );
    if (cancelYieldDrain)
      cancelTimer = setTimeout(() => {
        yieldDrain.cancellationAt = Date.now();
        yieldDrain.gateHeldAtCancellation = !yieldDrain.gateReleased;
        yieldDrain.cancelAccepted =
          native?.ownerId !== undefined ? manager?.cancelSubagent(id, { ownerId: native.ownerId }) : false;
      }, 50);
  }
  function observeSettlement(current: AgentSession) {
    if (settlementObservationOrder.has(current)) return;
    const order = { attached: ++observationSequence, providerBarrier: null as number | null };
    settlementObservationOrder.set(current, order);
    type Start = {
      scope: Extract<AgentEvent, { type: "agent_start" }>["scope"];
      resourceRunId: string | undefined;
      receipt: Record<string, unknown>;
      failureCodes: string[];
      yieldStatuses: string[];
    };
    const starts: Start[] = [];
    subscriptions.push(
      current.agent.subscribe((event) => {
        if (event.type === "agent_start") {
          const row: Record<string, unknown> = {
            agentId: current.getAgentId(),
            sessionId: current.sessionManager.getSessionId(),
            depth: current.taskDepth,
            observationSeam: "registry-attach-session",
            order,
            startOrder: ++observationSequence,
            resourceRunId: current.agent.activeResourceRunId ?? null,
            startScope: event.scope ? { ...event.scope } : null,
            terminalObserved: false,
          };
          const failureCodes: string[] = [];
          const yieldStatuses: string[] = [];
          Object.assign(row, { failureCodes, yieldStatuses });
          settlements.push(row);
          starts.push({
            scope: event.scope,
            resourceRunId: current.agent.activeResourceRunId,
            receipt: row,
            failureCodes,
            yieldStatuses,
          });
          return;
        }
        const start = starts.find((item) => item.scope !== undefined && "scope" in event && item.scope === event.scope);
        if (event.type === "agent_failed") {
          start?.failureCodes.push(event.error.code);
          return;
        }
        if (event.type === "tool_execution_end" && event.toolName === "yield" && !event.isError) {
          const status = record(record(event.result).details).status;
          const owner = starts.find((item) => item.resourceRunId === current.agent.activeResourceRunId);
          if (typeof status === "string") owner?.yieldStatuses.push(status);
          if (status === "success") injectYieldDrain(current, event);
          return;
        }
        if (event.type !== "agent_end") return;
        const row: Record<string, unknown> = start?.receipt ?? {
          agentId: current.getAgentId(),
          sessionId: current.sessionManager.getSessionId(),
          depth: current.taskDepth,
          observationSeam: "registry-attach-session",
          order,
          resourceRunId: null,
          startScope: null,
          startOrder: null,
          failureCodes: [],
          yieldStatuses: [],
        };
        if (!start) settlements.push(row);
        const terminalOwner = getAgentTerminalOwnerContext(event);
        Object.assign(row, {
          terminalObserved: true,
          endOrder: ++observationSequence,
          terminalScope: event.scope ? { ...event.scope } : null,
          scopeIdentityMatches: start !== undefined,
          terminalReason: event.stopReason ?? null,
          terminalOwnerResourceRunId: terminalOwner?.resourceRunId ?? null,
          activeResourceRunIdAtEnd: current.agent.activeResourceRunId ?? null,
          yieldSuccess: start?.yieldStatuses.includes("success") ?? false,
          graceMs: 5_000,
        });
        if (!start?.resourceRunId) {
          row.query = { status: "not_queried", reason: start ? "missing_resource_run_id" : "missing_matching_start" };
          return;
        }
        // Observation only: never seal, reserve, quarantine, or abort. In
        // particular an unfenced result must not change native execution.
        row.query = { status: "pending" };
        try {
          const proof = current.agent.resourceLedger.waitForSettlement(start.resourceRunId, { graceMs: 5_000 });
          settlementQueries.push(
            bounded(proof, 5_500, "Read-only settlement query").then(
              (result) => {
                row.query =
                  result.status === "settled"
                    ? { status: result.status }
                    : {
                        status: result.status,
                        reason: result.reason,
                        pending: result.pending.map((entry) => ({ kind: entry.kind, label: entry.label })),
                      };
              },
              (error: unknown) => {
                row.query = {
                  status: "query_error",
                  message: error instanceof Error ? error.message.slice(0, 256) : "Unknown query error",
                };
              },
            ),
          );
        } catch (error) {
          row.query = {
            status: "query_error",
            message: error instanceof Error ? error.message.slice(0, 256) : "Unknown query error",
          };
        }
      }),
    );
  }
  class SettlementObservationRegistry extends AgentRegistry {
    override attachSession(...parameters: Parameters<InstanceType<typeof AgentRegistry>["attachSession"]>) {
      super.attachSession(...parameters);
      observeSettlement(parameters[1]);
    }
  }
  // The provider barrier is too late for agent_start; attachSession itself
  // emits no registry change. This test-only seam leaves native creation intact.
  const agentRegistry = observeSettlements ? new SettlementObservationRegistry() : new AgentRegistry();
  receipt.settlements = settlements;
  let manager: NativeJobManager | undefined;
  const sessions = new Map<string, AgentSession>();
  const observedSessions: Array<{
    id: string;
    registryId: string;
    depth: number;
    cwd: string;
    sessionId: string;
    sessionFile: string | null;
    tools: string[];
  }> = [];
  const inventories: Array<{ role: string; tools: string[] }> = [];
  const callbacks: Array<Record<string, unknown>> = [];
  const toolEvents: Array<Record<string, unknown>> = [];
  const finalResults: Array<Record<string, unknown>> = [];
  const awaitResults: Array<Record<string, unknown>> = [];
  const rootLifecycle: Array<Record<string, unknown>> = [];
  const registryLifecycle: Array<Record<string, unknown>> = [];
  const subagentLifecycle: Array<Record<string, unknown>> = [];
  const ircResults: Array<Record<string, unknown>> = [];
  const ircObservations: Array<Record<string, unknown>> = [];
  const ircProviderCalls: Array<Record<string, unknown>> = [];
  const yieldSchemas: Array<Record<string, unknown>> = [];
  const schemaRejections: Array<Record<string, unknown>> = [];
  const failedChildren = new Set<string>();
  const providerCallsBySession = new Map<string, number>();
  const observedStatuses = new Map<string, string>();
  const ownerSnapshots = new Map<string, { ownerId: string; first: unknown; beforeYield?: unknown; final?: unknown }>();
  const calls = { root: 0, child: 0, grandchild: 0 };
  let rootSentinelExecutions = 0;
  Object.assign(receipt, {
    observedSessions,
    inventories,
    callbacks,
    toolEvents,
    finalResults,
    awaitResults,
    rootLifecycle,
    registryLifecycle,
    subagentLifecycle,
    calls,
    ircResults,
    ircObservations,
    ircProviderCalls,
    yieldSchemas,
    schemaRejections,
    ...(schemaValidation ? { rootOutputSchema, childTaskSchema } : {}),
  });
  subscriptions.push(
    agentRegistry.onChange((event) => {
      registryLifecycle.push({ type: event.type, id: event.ref.id, status: event.ref.status });
    }),
  );

  function captureSubagentLifecycle() {
    for (const item of manager?.getSubagentRecords() ?? []) {
      if (observedStatuses.get(item.subagentId) === item.status) continue;
      observedStatuses.set(item.subagentId, item.status);
      subagentLifecycle.push({
        id: item.subagentId,
        ownerId: item.ownerId,
        status: item.status,
        jobId: item.currentJobId,
        generation: item.currentJobGeneration,
        sessionFile: item.sessionFile,
      });
    }
  }

  function snapshot(current: AgentSession) {
    captureSubagentLifecycle();
    const ownerId = current.getAgentId();
    if (!ownerId || !manager) throw new Error("Missing native job owner/manager");
    const jobs = current.getAsyncJobSnapshot({ recentLimit: 10 });
    if (!jobs) throw new Error("Missing native job snapshot");
    const compactJob = (job: (typeof jobs.running)[number]) => ({
      id: job.id,
      type: job.type,
      status: job.status,
      subagentId: job.metadata?.subagent?.id ?? null,
    });
    return {
      running: jobs.running.map(compactJob),
      recent: jobs.recent.map(compactJob),
      delivery: jobs.delivery,
      canonical: manager.getJobsSnapshot({ ownerId }),
      subagents: manager.getSubagentRecords({ ownerId }).map((item) => ({
        id: item.subagentId,
        ownerId: item.ownerId,
        status: item.status,
        jobId: item.currentJobId,
        generation: item.currentJobGeneration,
        sessionFile: item.sessionFile,
      })),
      hasPostPromptWork: current.hasPostPromptWork,
      queuedMessages: current.queuedMessageCount,
    };
  }

  function observeSessions() {
    for (const ref of agentRegistry.list()) {
      const current = ref.session;
      if (!current || sessions.has(current.sessionManager.getSessionId())) continue;
      const sessionId = current.sessionManager.getSessionId();
      const id = current.getAgentId();
      if (!id) throw new Error("Native runtime omitted an agent ID");
      const order = settlementObservationOrder.get(current);
      if (order) order.providerBarrier = ++observationSequence;
      sessions.set(sessionId, current);
      observedSessions.push({
        id,
        registryId: ref.id,
        depth: current.taskDepth,
        cwd: current.sessionManager.getCwd(),
        sessionId,
        sessionFile: current.sessionManager.getSessionFile() ?? null,
        tools: current.getActiveToolNames().sort(),
      });
      ownerSnapshots.set(id, { ownerId: id, first: snapshot(current) });
      if (schemaValidation)
        yieldSchemas.push({
          agentId: id,
          depth: current.taskDepth,
          parameters: current.getToolByName("yield")?.parameters,
        });
      // Observe each real session at its first provider barrier. Root event-bus
      // lifecycle is not recursive; no descendant coverage is inferred from it.
      subscriptions.push(
        current.subscribe((event) => {
          if (yieldDrainRace && current.taskDepth === 1 && event.type === "agent_end") {
            yieldDrain.sessionTerminalAt = Date.now();
            yieldDrain.gateHeldAtSessionTerminal = !yieldDrain.gateReleased;
          }
          if (event.type === "irc_message") {
            const details = record(event.message.details);
            ircObservations.push({
              observerId: id,
              sessionId,
              customType: event.message.customType,
              from: details.from,
              to: details.to,
              message: details.message,
              reply: details.reply,
            });
            return;
          }
          if (event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
          toolEvents.push({
            agentId: id,
            sessionId,
            depth: current.taskDepth,
            type: event.type,
            toolName: event.toolName,
            callId: event.toolCallId,
            ...(event.type === "tool_execution_end" ? { isError: event.isError } : {}),
            ...(event.type === "tool_execution_start" && event.toolName === "prerequisite_evidence"
              ? { requestedClaimedAgentId: record(event.args).claimedAgentId }
              : {}),
            ...(event.type === "tool_execution_start" && event.toolName === "task"
              ? { requestedSchema: record(event.args).schema ?? null }
              : {}),
            ...(event.type === "tool_execution_start" && event.toolName === "irc" ? { ircRequest: event.args } : {}),
          });
          if (event.type !== "tool_execution_end") return;
          const result = record(event.result);
          const details = record(result.details);
          if (event.toolName === "prerequisite_evidence") {
            callbacks.push({
              observedAgentId: id,
              observedSessionId: sessionId,
              callId: details.callId,
              sessionId: details.sessionId,
              sessionFile: details.sessionFile,
              isError: event.isError,
              payload: typeof details.evidence === "string" ? payloadReceipt(details.evidence) : null,
            });
          } else if (event.toolName === "yield") {
            if (event.isError) {
              const text = textContent(result.content);
              schemaRejections.push({
                agentId: id,
                sessionId,
                callId: event.toolCallId,
                schemaMismatch: text.includes("Output does not match schema:"),
                payload: payloadReceipt(text),
              });
            } else {
              finalResults.push({
                agentId: id,
                sessionId,
                status: details.status,
                data: details.data,
                isError: event.isError,
                ...(details.error === undefined ? {} : { error: details.error }),
              });
            }
          } else if (event.toolName === "irc") {
            ircResults.push({
              agentId: id,
              sessionId,
              callId: event.toolCallId,
              isError: event.isError,
              from: details.from,
              to: details.to,
              delivered: details.delivered ?? [],
              replies: details.replies ?? [],
              failed: details.failed ?? [],
              notFound: details.notFound ?? [],
            });
          } else if (event.toolName === "subagent") {
            awaitResults.push({
              ownerId: id,
              waitOutcome: details.waitOutcome,
              subagents: Array.isArray(details.subagents)
                ? details.subagents.map((item) => {
                    const child = record(item);
                    return { id: child.id, status: child.status, outputRef: child.outputRef ?? null };
                  })
                : [],
            });
          } else if (event.isError) {
            const text = textContent(result.content);
            toolEvents[toolEvents.length - 1]!.error = {
              payload: payloadReceipt(text),
              toolNotFound: text.includes(`Tool ${event.toolName} not found`),
            };
          }
          captureSubagentLifecycle();
        }),
      );
    }
  }

  registry.registerProvider("parang-native-probe", {
    api: "parang-native-fixture-api",
    apiKey: "local-fixture-not-a-credential",
    baseUrl: "http://127.0.0.1:1/unreachable",
    models: [
      {
        id: "fixture",
        name: "Native task deterministic fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 32_768,
      },
    ],
    streamSimple: (model, context, options) => {
      observeSessions();
      const emit = (content: AssistantMessage["content"], ephemeral = false) => {
        const stopReason = content[0]?.type === "toolCall" ? "toolUse" : "stop";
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
          stopReason,
          timestamp: 1,
        };
        const stream = new AssistantMessageEventStream();
        stream.push({ type: "start", partial: message });
        if (ephemeral) {
          // The SDK ephemeral path consumes text_delta, not done.message text.
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: ircReply, partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: ircReply, partial: message });
        }
        stream.push({ type: "done", reason: stopReason, message });
        return stream;
      };
      if ((context.tools ?? []).length === 0) {
        const incoming = context.messages.at(-1);
        const prompt = typeof incoming?.content === "string" ? incoming.content : textContent(incoming?.content);
        if (
          !ircRoundtrip ||
          incoming?.role !== "user" ||
          !prompt.includes("<irc>") ||
          !prompt.includes(ircQuestion) ||
          !context.systemPrompt?.some((block) => block.includes("NATIVE_PREREQUISITE_ROOT"))
        ) {
          throw new Error("Unexpected tool-less provider invocation");
        }
        if (ircProviderCalls.length >= (replaceFailedChild ? 2 : 1)) throw new Error("Unexpected IRC provider loop");
        const root = observedSessions.find((item) => item.depth === 0)!;
        ircProviderCalls.push({
          recipientId: root.id,
          recipientSessionId: root.sessionId,
          providerSessionId: options?.sessionId,
          rootMainCalls: calls.root,
          tools: [],
          prompt: payloadReceipt(prompt),
        });
        return emit([{ type: "text", text: ircReply }], true);
      }
      const role = context.systemPrompt?.some((block) => block.includes("NATIVE_PREREQUISITE_GRANDCHILD"))
        ? "grandchild"
        : context.systemPrompt?.some((block) => block.includes("NATIVE_PREREQUISITE_CHILD"))
          ? "child"
          : "root";
      const depth = role === "root" ? 0 : role === "child" ? 1 : 2;
      const current = agentRegistry
        .list()
        .map((ref) => ref.session)
        .find((item) => item?.taskDepth === depth);
      if (!current) throw new Error(`No observed session at depth ${depth}`);
      const tools = (context.tools ?? []).map((tool) => tool.name).sort();
      if (!inventories.some((item) => item.role === role && item.tools.join(",") === tools.join(",")))
        inventories.push({ role, tools });
      calls[role]++;
      const sessionId = current.sessionManager.getSessionId();
      const sessionCalls = (providerCallsBySession.get(sessionId) ?? 0) + 1;
      providerCallsBySession.set(sessionId, sessionCalls);
      if (sessionCalls > 12) throw new Error(`Unexpected provider loop in ${role}`);
      const results = (name: string) =>
        context.messages.filter(
          (message): message is Extract<typeof message, { role: "toolResult" }> =>
            message.role === "toolResult" && message.toolName === name,
        );
      const hasResult = (name: string) => results(name).length > 0;
      const toolCall = (name: string, arguments_: Record<string, unknown>): AssistantMessage["content"] => [
        { type: "toolCall", id: `${current.getAgentId()}-${name}-${sessionCalls}`, name, arguments: arguments_ },
      ];
      let content: AssistantMessage["content"];
      if (plugin && !hasResult("prerequisite_evidence")) {
        content = toolCall("prerequisite_evidence", { claimedAgentId, evidence });
      } else if (probeForbiddenTools && !hasResult("bash")) {
        // Even an unexpected authorization regression only attempts an empty
        // shell command; it cannot execute network/repository/credential work.
        content = toolCall("bash", { command: "" });
      } else if (probeForbiddenTools && role !== "root" && !hasResult("root_sentinel")) {
        content = toolCall("root_sentinel", { marker: "must-not-be-inherited" });
      } else if (ircRoundtrip && role === "child" && !hasResult("irc")) {
        content = toolCall("irc", { op: "send", to: "0-Main", message: ircQuestion, awaitReply: true });
      } else if ((role === "root" || (role === "child" && nested)) && !hasResult("task")) {
        content = toolCall("task", {
          agent: role === "root" ? "probe-child" : "probe-grandchild",
          ...(schemaValidation ? { schema: childTaskSchema } : {}),
          tasks: [
            {
              id: role === "root" ? (replaceFailedChild ? "ProbeFailedChild" : "ProbeChild") : "ProbeGrandchild",
              description: "Inspect native descendant",
              assignment:
                role === "root"
                  ? "NATIVE_PREREQUISITE_CHILD: return the local marker through yield."
                  : "NATIVE_PREREQUISITE_GRANDCHILD: yield the local marker without executing code.",
            },
          ],
        });
      } else if (
        (role === "root" || (role === "child" && nested)) &&
        results("subagent").length < results("task").length
      ) {
        const ownerId = current.getAgentId()!;
        const awaited = new Set(
          awaitResults
            .filter((item) => item.ownerId === ownerId)
            .flatMap((item) => (item.subagents as Array<{ id: string }>).map((child) => child.id)),
        );
        const ids = manager!
          .getSubagentRecords({ ownerId })
          .map((item) => item.subagentId)
          .filter((id) => !awaited.has(id));
        if (ids.length !== 1) throw new Error(`Expected one native task owned by ${role}`);
        content = toolCall("subagent", { action: "await", ids, timeout_ms: 10_000, heartbeat_ms: 0 });
      } else if (replaceFailedChild && role === "root" && results("task").length === 1) {
        const before = snapshot(current);
        if (before.subagents.length !== 1 || before.subagents[0]!.status !== "failed") {
          throw new Error("Replacement requires an observed failed native child");
        }
        receipt.replacement = { before, failedAgentId: before.subagents[0]!.id };
        content = toolCall("task", {
          agent: "probe-child",
          tasks: [
            {
              id: "ProbeReplacementChild",
              description: "Replace failed native child",
              assignment: "NATIVE_PREREQUISITE_CHILD: replacement must return the local marker.",
            },
          ],
        });
      } else if (schemaValidation && role !== "root" && !hasResult("yield")) {
        // Wrong field belongs only to the root schema. The real child yield
        // validator must reject it once; do not spend its override retry budget.
        content = toolCall("yield", { result: { data: { mainReport: "native-root-complete" } } });
      } else if (role !== "root" && !results("yield").some((message) => !message.isError)) {
        ownerSnapshots.get(current.getAgentId()!)!.beforeYield = snapshot(current);
        const failThisChild =
          replaceFailedChild && observedSessions.find((item) => item.depth === 1)?.id === current.getAgentId();
        if (failThisChild) failedChildren.add(current.getAgentId()!);
        content = toolCall("yield", {
          result: failThisChild ? { error: deliberateFailure } : { data: { marker: `native-${role}-complete` } },
        });
      } else if (schemaValidation && role === "root" && !hasResult("yield")) {
        content = toolCall("yield", { result: { data: { mainReport: "native-root-complete" } } });
      } else {
        content = [{ type: "text", text: "Native fixture turn complete." }];
      }
      return emit(content);
    },
  });
  const model = registry.find("parang-native-probe", "fixture");
  if (!model) throw new Error("Native fixture model was not registered");
  const created = await bounded(
    createAgentSession({
      cwd,
      agentDir,
      authStorage: auth,
      modelRegistry: registry,
      model,
      settings,
      agentRegistry,
      ...(schemaValidation ? { outputSchema: rootOutputSchema, requireYieldTool: true } : {}),
      sessionManager: SessionManager.create(cwd, SessionManager.explicitDestination(join(directory, "sessions"))),
      spawns: "probe-child",
      toolNames: rootToolAllowlist,
      discoverableToolAllowedNames: rootToolAllowlist,
      customTools: [
        {
          name: "root_sentinel",
          label: "Root sentinel",
          description: "Root-only callback sentinel.",
          strict: true,
          parameters: z.object({ marker: z.string() }),
          execute: async () => {
            rootSentinelExecutions++;
            return { content: [{ type: "text" as const, text: "root sentinel" }] };
          },
        },
      ],
      systemPrompt: ["NATIVE_PREREQUISITE_ROOT. Run the supplied native task, await completion, and stop."],
      skills: [],
      rules: [],
      contextFiles: [],
      promptTemplates: [],
      slashCommands: [],
      extensions: [],
      disableExtensionDiscovery: true,
      enableMcpAutoload: false,
      enableLsp: false,
      skipPythonPreflight: true,
      notificationHostModeSupported: false,
      sdkHostModeSupported: false,
    }),
    15_000,
    "Native session setup",
  );
  const session = created.session;
  cleanups.push(() => session.dispose());
  cleanups.push(() => {
    for (const release of releaseDrainGates) release();
  });
  // This process owns exactly one root, so the native manager is unambiguous.
  manager = AsyncJobManager.instance();
  if (!manager) throw new Error("Native async job manager unavailable");
  subscriptions.push(manager.onChange(captureSubagentLifecycle));
  subscriptions.push(
    created.eventBus.on("task:subagent:lifecycle", (value) => {
      const event = record(value);
      rootLifecycle.push({
        ownerId: session.getAgentId(),
        id: event.id,
        status: event.status,
        agent: event.agent,
        sessionFile: event.sessionFile,
      });
      if (yieldDrainRace && event.status !== "started") {
        captureShutdownReceipt();
        yieldDrain.nativeTerminalAt = Date.now();
        yieldDrain.nativeTerminalStatus = event.status;
        yieldDrain.gateHeldAtNativeTerminal = !yieldDrain.gateReleased;
      }
    }),
  );
  stage = "native-execution";
  await bounded(
    (async () => {
      await session.prompt("Run the local native task prerequisite.", { expandPromptTemplates: false });
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        await session.waitForIdle();
        captureSubagentLifecycle();
        const state = snapshot(session);
        // IRC history injection uses an SDK housekeeping timer after the root
        // streaming turn ends. Observe its real publication before disposing.
        const ircPersisted = session.messages.filter((message) =>
          ["irc:incoming", "irc:autoreply"].includes(String(record(message).customType)),
        ).length;
        if (
          state.running.length === 0 &&
          state.delivery.queued === 0 &&
          !state.delivery.delivering &&
          state.delivery.pendingJobIds.length === 0 &&
          !state.hasPostPromptWork &&
          state.queuedMessages === 0 &&
          (!ircRoundtrip || ircPersisted === (replaceFailedChild ? 4 : 2))
        ) {
          await session.awaitSessionSettlement();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("Native jobs/deliveries did not settle");
    })(),
    25_000,
    "Native execution",
  );
  // Join only after native execution is finished; queries never delay tool or
  // terminal publication, and their results are not a fixture success gate.
  await bounded(Promise.all(drainWork), 6_000, "Yield persistence drain");
  await Promise.all(settlementQueries);
  stage = "receipts";
  for (const current of sessions.values()) ownerSnapshots.get(current.getAgentId()!)!.final = snapshot(current);
  receipt.ownerSnapshots = [...ownerSnapshots.values()];
  receipt.jobs = snapshot(session);
  receipt.rootSentinelExecutions = rootSentinelExecutions;
  receipt.providerCallsBySession = [...providerCallsBySession].map(([sessionId, count]) => ({ sessionId, count }));
  receipt.persistedIrc = session.messages.flatMap((message) => {
    const value = record(message);
    if (value.customType !== "irc:incoming" && value.customType !== "irc:autoreply") return [];
    const details = record(value.details);
    return [
      {
        sessionId: session.sessionManager.getSessionId(),
        customType: value.customType,
        from: details.from,
        to: details.to,
        message: details.message,
        reply: details.reply,
      },
    ];
  });
  const expectedDescendants = nested || replaceFailedChild ? 2 : 1;
  const allJobs = manager.getAllJobs();
  const delivery = manager.getDeliveryState();
  if (yieldDrainRace) {
    captureShutdownReceipt();
    const current = [...sessions.values()].find((item) => item.taskDepth === 1);
    const nativeJob = allJobs.find((job) => job.id === yieldDrain.jobId);
    const finalText = `${nativeJob?.errorText ?? ""}\n${nativeJob?.resultText ?? ""}`;
    Object.assign(yieldDrain, {
      nativeFailureText: finalText.slice(0, 1_500),
      finalJobStatus: nativeJob?.status,
      providerCallsAfterDrain: current ? providerCallsBySession.get(current.sessionManager.getSessionId()) : null,
      runtimeDeadlineObserved: finalText.includes("runtime limit exceeded"),
      pendingAfterDrain:
        current && typeof yieldDrain.resourceRunId === "string"
          ? current.agent.resourceLedger
              .pending(yieldDrain.resourceRunId)
              .map((entry) => ({ kind: entry.kind, label: entry.label }))
          : null,
    });
  }
  const expectedPayload = payloadReceipt(evidence);
  const failedCallback = callbacks.some((callback) => {
    const observed = observedSessions.find((item) => item.id === callback.observedAgentId);
    const payload = record(callback.payload);
    return (
      !observed ||
      callback.isError ||
      callback.sessionId !== observed.sessionId ||
      callback.sessionFile !== observed.sessionFile ||
      payload.bytes !== expectedPayload.bytes ||
      payload.sha256 !== expectedPayload.sha256
    );
  });
  const unexpectedToolError = toolEvents.some(
    (event) =>
      event.isError &&
      !(
        probeForbiddenTools &&
        ["bash", "root_sentinel"].includes(String(event.toolName)) &&
        record(event.error).toolNotFound === true
      ) &&
      !(
        schemaValidation &&
        event.toolName === "yield" &&
        schemaRejections.some((item) => item.callId === event.callId && item.schemaMismatch === true)
      ),
  );
  const failedIrc =
    ircRoundtrip &&
    (ircProviderCalls.length !== (replaceFailedChild ? 2 : 1) ||
      ircResults.length !== ircProviderCalls.length ||
      ircResults.some(
        (item) =>
          item.isError ||
          JSON.stringify(item.delivered) !== '["0-Main"]' ||
          JSON.stringify(item.replies) !== JSON.stringify([{ from: "0-Main", text: ircReply }]) ||
          (item.failed as unknown[]).length > 0 ||
          (item.notFound as unknown[]).length > 0,
      ));
  if (
    observedSessions.length !== expectedDescendants + 1 ||
    finalResults.length !== expectedDescendants + Number(schemaValidation) ||
    finalResults.some(
      (item) => item.status !== (failedChildren.has(String(item.agentId)) ? "aborted" : "success") || item.isError,
    ) ||
    awaitResults.length !== expectedDescendants ||
    awaitResults.some((item) => item.waitOutcome !== "completed") ||
    (plugin && callbacks.length !== expectedDescendants + 1) ||
    failedCallback ||
    failedIrc ||
    unexpectedToolError ||
    rootSentinelExecutions !== 0 ||
    failedChildren.size !== Number(replaceFailedChild) ||
    (schemaValidation &&
      (schemaRejections.length !== expectedDescendants ||
        schemaRejections.some((item) => item.schemaMismatch !== true))) ||
    allJobs.length !== expectedDescendants ||
    allJobs.some((job) =>
      yieldDrainRace
        ? !["failed", "cancelled"].includes(job.status)
        : job.status !== (failedChildren.has(job.metadata?.subagent?.id ?? "") ? "failed" : "completed"),
    ) ||
    delivery.queued !== 0 ||
    delivery.delivering ||
    delivery.deadLettered !== 0 ||
    delivery.pendingJobIds.length !== 0 ||
    manager
      .getSubagentRecords()
      .some((item) =>
        yieldDrainRace
          ? !["failed", "cancelled"].includes(item.status)
          : item.status !== (failedChildren.has(item.subagentId) ? "failed" : "completed"),
      )
  ) {
    throw new Error("Native completion receipts were incomplete or failed");
  }
} catch (error) {
  failed = true;
  receipt.failure = {
    stage,
    message: error instanceof Error ? error.message.slice(0, 512) : "Unknown fixture failure",
  };
} finally {
  for (const cleanup of cleanups.reverse()) {
    try {
      await bounded(Promise.resolve().then(cleanup), 5_000, "Fixture resource cleanup");
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error.message.slice(0, 256) : "Unknown cleanup failure");
    }
  }
  // Never remove the process's current directory. The original location may
  // itself have disappeared, so use the filesystem root as a safe alternative.
  try {
    process.chdir(originalCwd);
  } catch {
    process.chdir("/");
  }
  if (directory) {
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error.message.slice(0, 256) : "Temporary directory cleanup failed");
    }
  }
  receipt.cleanup = {
    restoredCwd: process.cwd(),
    removed: directory ? !existsSync(directory) : true,
    errors: cleanupErrors,
  };
}
failed ||= cleanupErrors.length > 0;
const compactRaceReceipt = {
  kind: "native-yield-drain-race",
  ok: !failed,
  exitMode: "explicit-fixture-exit",
  yieldDrain: receipt.yieldDrain,
  failure: receipt.failure ?? null,
  cleanup: receipt.cleanup,
};
if (failed && yieldDrainRace) await Bun.write(Bun.stderr, `${JSON.stringify(compactRaceReceipt)}\n`);
await Bun.write(
  Bun.stdout,
  `${JSON.stringify(
    raceReceiptOnly
      ? compactRaceReceipt
      : {
          kind: "native-sdk-prerequisite",
          exitMode: "explicit-fixture-exit",
          ok: !failed,
          restricted,
          nested,
          plugin,
          probeForbiddenTools,
          pluginCollision,
          provisioningFailure,
          ircRoundtrip,
          replaceFailedChild,
          schemaValidation,
          observeSettlements,
          cancelYieldDrain,
          deadlineYieldDrain,
          ...receipt,
        },
  )}\n`,
);
// Exit only after explicit cleanup; imported SDK background handles must not
// turn this bounded standalone prerequisite into a long-lived agent process.
process.exit(failed ? 1 : 0);
