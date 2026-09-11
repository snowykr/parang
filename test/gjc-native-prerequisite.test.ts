import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Never import the SDK here: its process-global state belongs exclusively to
// the fixture process, including when Bun runs other SDK tests alongside this.
const fixturePath = fileURLToPath(new URL("./fixtures/gjc-native-prerequisite.ts", import.meta.url));
const fixtureEvidence = "static evidence\n".repeat(2_048);
const forbiddenTools = ["bash", "edit", "write", "python", "browser"];

type PayloadReceipt = { bytes: number; sha256: string };
type ObservedSession = {
  id: string;
  registryId: string;
  depth: number;
  cwd: string;
  sessionId: string;
  sessionFile: string;
  tools: string[];
};
type Job = { id: string; type: string; status: string; subagentId: string | null };
type SettlementObservation = {
  agentId: string;
  sessionId: string;
  depth: number;
  observationSeam: string;
  order: { attached: number; providerBarrier: number | null };
  startOrder: number | null;
  endOrder: number;
  resourceRunId: string | null;
  startScope: { attemptId: string; generation: number; lineage: string } | null;
  terminalScope: { attemptId: string; generation: number; lineage: string } | null;
  terminalObserved: boolean;
  scopeIdentityMatches: boolean;
  terminalReason: string | null;
  terminalOwnerResourceRunId: string | null;
  failureCodes: string[];
  yieldStatuses: string[];
  yieldSuccess: boolean;
  graceMs: number;
  query: { status: string; reason?: string; pending?: Array<{ kind: string; label: string }> };
};
type JobSnapshot = {
  running: Job[];
  recent: Job[];
  delivery: {
    queued: number;
    delivering: boolean;
    pendingJobIds: string[];
    deadLettered: number;
    nextRetryAt?: number;
  };
  canonical: {
    jobs: Array<{ id: string; generation: string; kind: string; status: string; deliveryState: string }>;
    deadLettered: unknown[];
  };
  subagents: Array<{
    id: string;
    ownerId: string;
    status: string;
    jobId: string;
    generation: string;
    sessionFile: string;
  }>;
  hasPostPromptWork: boolean;
  queuedMessages: number;
};
type NativeReceipt = {
  kind: string;
  ok: boolean;
  directory: string;
  cwd: string;
  restricted: boolean;
  nested: boolean;
  plugin: boolean;
  ircRoundtrip: boolean;
  replaceFailedChild: boolean;
  schemaValidation: boolean;
  observeSettlements: boolean;
  settlements: SettlementObservation[];
  rootToolAllowlist: string[];
  roleTools: { child: string[]; grandchild: string[] };
  environmentKeysBeforeImport: string[];
  evidence: PayloadReceipt;
  claimedAgentId: string;
  provisioning: Array<{
    scenario: string;
    exitCode: number;
    duplicateTool: boolean;
    stdout: PayloadReceipt;
    stderr: PayloadReceipt;
  }>;
  observedSessions: ObservedSession[];
  inventories: Array<{ role: string; tools: string[] }>;
  callbacks: Array<{
    observedAgentId: string;
    observedSessionId: string;
    callId: string;
    sessionId: string;
    sessionFile: string;
    isError: boolean;
    payload: PayloadReceipt;
  }>;
  toolEvents: Array<{
    agentId: string;
    sessionId: string;
    depth: number;
    type: string;
    toolName: string;
    callId: string;
    isError?: boolean;
    requestedClaimedAgentId?: string;
    requestedSchema?: string | null;
    ircRequest?: unknown;
    error?: { toolNotFound: boolean };
  }>;
  finalResults: Array<{
    agentId: string;
    sessionId: string;
    status: string;
    data?: { marker?: string; mainReport?: string };
    error?: string;
    isError: boolean;
  }>;
  awaitResults: Array<{
    ownerId: string;
    waitOutcome: string;
    subagents: Array<{ id: string; status: string; outputRef: string | null }>;
  }>;
  rootLifecycle: Array<{ ownerId: string; id: string; status: string; sessionFile: string }>;
  registryLifecycle: Array<{ type: string; id: string; status: string }>;
  subagentLifecycle: Array<{ id: string; ownerId: string; status: string; jobId: string; sessionFile: string }>;
  ownerSnapshots: Array<{ ownerId: string; first: JobSnapshot; beforeYield?: JobSnapshot; final: JobSnapshot }>;
  jobs: JobSnapshot;
  rootSentinelExecutions: number;
  calls: { root: number; child: number; grandchild: number };
  providerCallsBySession: Array<{ sessionId: string; count: number }>;
  ircResults: Array<{
    agentId: string;
    sessionId: string;
    callId: string;
    isError: boolean;
    from: string;
    to: string;
    delivered: string[];
    replies: Array<{ from: string; text: string }>;
    failed: unknown[];
    notFound: string[];
  }>;
  ircProviderCalls: Array<{
    recipientId: string;
    recipientSessionId: string;
    providerSessionId: string;
    rootMainCalls: number;
    tools: string[];
  }>;
  ircObservations: Array<{
    observerId: string;
    sessionId: string;
    customType: string;
    from?: string;
    to?: string;
    message?: string;
    reply?: string;
  }>;
  persistedIrc: Array<{
    sessionId: string;
    customType: string;
    from?: string;
    to?: string;
    message?: string;
    reply?: string;
  }>;
  yieldSchemas: Array<{ agentId: string; depth: number; parameters: unknown }>;
  rootOutputSchema?: unknown;
  childTaskSchema?: string;
  schemaRejections: Array<{
    agentId: string;
    sessionId: string;
    callId: string;
    schemaMismatch: boolean;
    payload: PayloadReceipt;
  }>;
  replacement?: { failedAgentId: string; before: JobSnapshot };
  yieldDrain?: {
    injection: "coordinator-persistence-gate" | "trusted-plugin-onSession-shutdown";
    shutdown?: {
      sessionId: string;
      sessionFile: string;
      yieldAt: number;
      shutdownEnteredAt: number;
      shutdownReleasedAt: number;
      released: boolean;
    };
    shutdownReceiptError?: string;
    mode: "cancel" | "deadline";
    runtimeMs: number;
    rootSessionRuntimeMs: number;
    childSessionRuntimeMs: number;
    agentId: string;
    sessionId: string;
    jobId: string;
    ownerId: string;
    generation: string;
    jobStartTime: number;
    yieldAt: number;
    gateEnteredAt: number;
    gateReleased: boolean;
    gateReleasedAt: number;
    persistenceDrainedAt: number;
    executionUnwoundAt: number;
    persistenceError?: string;
    cancellationAt?: number;
    gateHeldAtCancellation?: boolean;
    cancelAccepted?: boolean;
    jobSignalAbortedAt?: number;
    nativeTerminalAt: number;
    nativeTerminalStatus: string;
    gateHeldAtNativeTerminal: boolean;
    sessionTerminalAt: number;
    gateHeldAtSessionTerminal: boolean;
    providerCallsAtYield: number;
    providerCallsAfterDrain: number;
    finalJobStatus: string;
    runtimeDeadlineObserved: boolean;
    pendingAfterDrain: Array<{ kind: string; label: string }>;
  };
  failure?: { stage: string; message: string };
  cleanup: { restoredCwd: string; removed: boolean; errors: string[] };
};

function expectInside(directory: string, path: string) {
  const suffix = relative(directory, path);
  expect(suffix).not.toBe("");
  expect(suffix).not.toBe("..");
  expect(suffix.startsWith(`..${sep}`)).toBe(false);
  expect(suffix.startsWith(sep)).toBe(false);
}

async function runFixture(flags: string[], expectedExitCode = 0) {
  const directory = await mkdtemp(join(tmpdir(), "parang-native-parent-"));
  const launchCwd = join(directory, "launch");
  const temporary = join(directory, "temporary");
  const runtimeHome = join(directory, "runtime-home");
  const foreignHome = join(directory, "foreign-home");
  const foreignAgentDir = join(foreignHome, ".gjc", "agent");
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.all([
      mkdir(launchCwd),
      mkdir(temporary),
      mkdir(runtimeHome),
      mkdir(foreignAgentDir, { recursive: true }),
    ]);
    // A foreign profile must neither be read for settings nor receive any files.
    const foreignSettings = join(foreignAgentDir, "settings.json");
    const foreignContents = "not valid settings: the fixture must never read this profile\n";
    await writeFile(foreignSettings, foreignContents);
    child = Bun.spawn([process.execPath, "--no-env-file", fixturePath, `--temp-root=${temporary}`, ...flags], {
      cwd: launchCwd,
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // Literal inert poison values exercise the fixture's pre-import allowlist;
      // no operator environment or actual credential is copied into this process.
      env: {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        LANG: "C.UTF-8",
        TERM: "dumb",
        NO_COLOR: "1",
        // Bun can create caches before fixture JS scrubs process.env. Runtime
        // startup writes belong here, never in the separate poisoned GJC profile.
        HOME: runtimeHome,
        BUN_INSTALL_CACHE_DIR: join(runtimeHome, ".bun", "install", "cache"),
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(runtimeHome, ".bun", "transpiler"),
        XDG_CACHE_HOME: join(runtimeHome, ".cache"),
        TMPDIR: temporary,
        GJC_CODING_AGENT_DIR: foreignAgentDir,
        GJC_CONFIG_DIR: ".foreign-gjc",
        PI_CODING_AGENT_DIR: foreignAgentDir,
        GJC_SESSION_ID: "foreign-session",
        PI_SESSION_ID: "foreign-session",
        OPENAI_API_KEY: "inert-poison",
        ANTHROPIC_API_KEY: "inert-poison",
        GH_TOKEN: "inert-poison",
        GITHUB_TOKEN: "inert-poison",
        PARANG_SECRET: "inert-poison",
        UNKNOWN_SECRET: "inert-poison",
        HTTP_PROXY: "http://127.0.0.1:1",
        HTTPS_PROXY: "http://127.0.0.1:1",
        ALL_PROXY: "http://127.0.0.1:1",
        XDG_CONFIG_HOME: join(foreignHome, ".config"),
        XDG_DATA_HOME: join(foreignHome, ".data"),
        GJC_TASK_MAX_OUTPUT_BYTES: "1",
        NODE_OPTIONS: "--max-old-space-size=128",
      },
    });
    const processResult = Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const [exitCode, stdout, stderr] = await Promise.race([
      processResult,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Native prerequisite process timed out: ${flags.join(" ")}`)),
          75_000,
        );
      }),
    ]);
    clearTimeout(timer);
    // Preserve the complete compact race diagnostic, not an arbitrary tail of
    // the larger receipt that can discard the causal timing/settings fields.
    const raceDiagnostic = stderr.split("\n").find((line) => line.startsWith('{"kind":"native-yield-drain-race"'));
    if (exitCode !== expectedExitCode)
      throw new Error(
        `Native prerequisite exit ${exitCode}, expected ${expectedExitCode}\n${raceDiagnostic ?? `stdout: ${stdout.slice(-4_096)}\nstderr: ${stderr.slice(-2_048)}`}`,
      );
    const receipts = stdout.split("\n").filter((line) => line.startsWith('{"kind":"native-sdk-prerequisite"'));
    expect(receipts).toHaveLength(1);
    expect(Buffer.byteLength(stdout)).toBeLessThan(64 * 1_024);
    expect(stdout).not.toContain(fixtureEvidence);
    expect(stdout).not.toContain(JSON.stringify(fixtureEvidence).slice(1, -1));
    expect(stdout).not.toContain("inert-poison");
    const receipt = JSON.parse(receipts[0]!) as NativeReceipt;
    expect(receipt.kind).toBe("native-sdk-prerequisite");
    expect(receipt.cleanup).toEqual({ restoredCwd: launchCwd, removed: true, errors: [] });
    expectInside(temporary, receipt.directory);
    expect(existsSync(receipt.directory)).toBe(false);
    expect(await readdir(temporary)).toEqual([]);
    expect(await readdir(foreignHome)).toEqual([".gjc"]);
    expect(await readdir(join(foreignHome, ".gjc"))).toEqual(["agent"]);
    expect(await readdir(foreignAgentDir)).toEqual(["settings.json"]);
    expect(await Bun.file(foreignSettings).text()).toBe(foreignContents);
    expect(receipt.environmentKeysBeforeImport).toEqual(
      [
        "CI",
        "GJC_CODING_AGENT_DIR",
        "GJC_CONFIG_DIR",
        "HOME",
        "LANG",
        "NO_COLOR",
        "PATH",
        "TERM",
        "TMPDIR",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
      ].sort(),
    );
    return receipt;
  } finally {
    clearTimeout(timer);
    if (child?.exitCode === null) {
      // Kill the whole fixture-owned process group, including a stuck local
      // plugin CLI, before removing only this test's temporary tree.
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    if (child) await child.exited;
    await rm(directory, { recursive: true, force: true });
  }
}

function expectSettled(snapshot: JobSnapshot, failedJobIds: string[] = [], cancelledJobIds: string[] = []) {
  expect(snapshot.running).toEqual([]);
  expect(snapshot.delivery.queued).toBe(0);
  expect(snapshot.delivery.delivering).toBe(false);
  expect(snapshot.delivery.pendingJobIds).toEqual([]);
  expect(snapshot.delivery.deadLettered).toBe(0);
  expect(snapshot.delivery.nextRetryAt).toBeUndefined();
  expect(snapshot.canonical.deadLettered).toEqual([]);
  for (const job of snapshot.canonical.jobs) {
    expect(job.status).toBe(
      failedJobIds.includes(job.id) ? "failed" : cancelledJobIds.includes(job.id) ? "cancelled" : "completed",
    );
    expect(job.deliveryState).toBe("delivered");
  }
  expect(
    snapshot.canonical.jobs
      .filter((job) => job.status === "failed")
      .map((job) => job.id)
      .sort(),
  ).toEqual([...failedJobIds].sort());
  expect(
    snapshot.canonical.jobs
      .filter((job) => job.status === "cancelled")
      .map((job) => job.id)
      .sort(),
  ).toEqual([...cancelledJobIds].sort());
  expect(snapshot.hasPostPromptWork).toBe(false);
  expect(snapshot.queuedMessages).toBe(0);
}

function expectNativeRun(receipt: NativeReceipt, depths: number[]) {
  expect(receipt.ok).toBe(true);
  expect(receipt.failure).toBeUndefined();
  expect(receipt.observedSessions.map((session) => session.depth).sort()).toEqual(depths);
  const sessions = [...receipt.observedSessions].sort((a, b) => a.depth - b.depth);
  expect(new Set(sessions.map((session) => session.id)).size).toBe(depths.length);
  expect(new Set(sessions.map((session) => session.sessionId)).size).toBe(depths.length);
  expect(new Set(sessions.map((session) => session.sessionFile)).size).toBe(depths.length);
  const root = sessions[0]!;
  expect(root.tools).toContain("root_sentinel");
  expect(root.tools).not.toContain("bash");
  expect(receipt.rootToolAllowlist).not.toContain("bash");
  expect(receipt.rootSentinelExecutions).toBe(0);
  expect(receipt.ownerSnapshots).toHaveLength(depths.length);
  for (const session of sessions) {
    expect(session.id).toBe(session.registryId);
    expect(session.id).not.toBe(receipt.claimedAgentId);
    expect(session.sessionId).not.toBe(receipt.claimedAgentId);
    expect(session.cwd).toBe(receipt.cwd);
    expectInside(receipt.directory, session.sessionFile);
    const role = session.depth === 0 ? "root" : session.depth === 1 ? "child" : "grandchild";
    expect(receipt.calls[role]).toBeGreaterThan(0);
    expect(receipt.calls[role]).toBeLessThanOrEqual(12);
    const allowed = new Set([
      ...(role === "root" ? receipt.rootToolAllowlist : receipt.roleTools[role]),
      "irc",
      ...(receipt.plugin ? ["prerequisite_evidence"] : []),
    ]);
    expect(session.tools.filter((tool) => !allowed.has(tool))).toEqual([]);
    const inventories = receipt.inventories.filter((item) => item.role === role);
    expect(inventories.length).toBeGreaterThan(0);
    for (const inventory of inventories) {
      expect(inventory.tools).toEqual(session.tools);
      if (session.depth > 0) expect(inventory.tools).not.toContain("root_sentinel");
      if (receipt.restricted) for (const forbidden of forbiddenTools) expect(inventory.tools).not.toContain(forbidden);
    }
    if (session.depth > 0) {
      expect(session.tools).not.toContain("root_sentinel");
      expect(receipt.finalResults.filter((result) => result.agentId === session.id)).toEqual([
        {
          agentId: session.id,
          sessionId: session.sessionId,
          status: "success",
          data: { marker: `native-${role}-complete` },
          isError: false,
        },
      ]);
      // Direct native session events, not an assumption of recursive root bus delivery.
      const events = receipt.toolEvents.filter((event) => event.agentId === session.id);
      for (const type of ["tool_execution_start", "tool_execution_end"]) {
        expect(events.some((event) => event.toolName === "yield" && event.type === type)).toBe(true);
      }
      expect(events.every((event) => event.sessionId === session.sessionId && event.depth === session.depth)).toBe(
        true,
      );
      expect(receipt.registryLifecycle.some((event) => event.id === session.id && event.type === "removed")).toBe(true);
    }
    const owned = receipt.ownerSnapshots.find((snapshot) => snapshot.ownerId === session.id)!;
    expect(owned).toBeDefined();
    expectSettled(owned.final);
    if (session.depth < depths.length - 1) {
      const child = sessions[session.depth + 1]!;
      // Child teardown may retire its descendant records. Capture ownership
      // before yield, while the runtime still owns that completed record.
      const terminal = session.depth === 0 ? owned.final : owned.beforeYield!;
      expect(terminal.subagents).toHaveLength(1);
      expect(terminal.subagents[0]).toMatchObject({
        id: child.id,
        ownerId: session.id,
        status: "completed",
        sessionFile: child.sessionFile,
      });
      expect(terminal.recent).toHaveLength(1);
      expect(terminal.recent[0]).toMatchObject({
        id: terminal.subagents[0]!.jobId,
        type: "task",
        status: "completed",
        subagentId: child.id,
      });
      expect(owned.final.recent).toHaveLength(1);
      const awaited = receipt.awaitResults.find((result) => result.ownerId === session.id)!;
      expect(awaited).toMatchObject({ ownerId: session.id, waitOutcome: "completed" });
      expect(awaited.subagents).toEqual([{ id: child.id, status: "completed", outputRef: `agent://${child.id}` }]);
      for (const status of ["running", "completed"]) {
        expect(
          receipt.subagentLifecycle.some(
            (event) => event.id === child.id && event.ownerId === session.id && event.status === status,
          ),
        ).toBe(true);
      }
    } else {
      expect(owned.final.recent).toEqual([]);
      expect(owned.final.subagents).toEqual([]);
    }
  }
  expectSettled(receipt.jobs);
  expect(receipt.jobs.recent).toHaveLength(1);
  const child = sessions[1]!;
  for (const status of ["started", "completed"]) {
    expect(
      receipt.rootLifecycle.some(
        (event) =>
          event.ownerId === root.id &&
          event.id === child.id &&
          event.status === status &&
          event.sessionFile === child.sessionFile,
      ),
    ).toBe(true);
  }
  expect(receipt.finalResults).toHaveLength(depths.length - 1 + Number(receipt.schemaValidation));
  expect(receipt.awaitResults).toHaveLength(depths.length - 1);
  return sessions;
}

function expectPluginCallbacks(receipt: NativeReceipt, sessions: ObservedSession[]) {
  expect(receipt.evidence).toEqual({
    bytes: Buffer.byteLength(fixtureEvidence),
    sha256: createHash("sha256").update(fixtureEvidence).digest("hex"),
  });
  expect(receipt.evidence.bytes).toBeGreaterThan(16_384);
  expect(receipt.rootToolAllowlist).not.toContain("prerequisite_evidence");
  expect(receipt.callbacks).toHaveLength(sessions.length);
  for (const session of sessions) {
    expect(session.tools).toContain("prerequisite_evidence");
    const callbacks = receipt.callbacks.filter((callback) => callback.observedAgentId === session.id);
    expect(callbacks).toHaveLength(1);
    const callback = callbacks[0]!;
    expect(callback).toMatchObject({
      observedSessionId: session.sessionId,
      sessionId: session.sessionId,
      sessionFile: session.sessionFile,
      isError: false,
      payload: receipt.evidence,
    });
    expect(callback.sessionId).not.toBe(receipt.claimedAgentId);
    expect(
      receipt.toolEvents.find(
        (event) =>
          event.agentId === session.id && event.callId === callback.callId && event.type === "tool_execution_start",
      )?.requestedClaimedAgentId,
    ).toBe(receipt.claimedAgentId);
    for (const type of ["tool_execution_start", "tool_execution_end"]) {
      expect(
        receipt.toolEvents.some(
          (event) =>
            event.agentId === session.id &&
            event.toolName === "prerequisite_evidence" &&
            event.callId === callback.callId &&
            event.type === type,
        ),
      ).toBe(true);
    }
  }
  expect(receipt.provisioning[0]).toMatchObject({ scenario: "initial", exitCode: 0, duplicateTool: false });
}

function expectIrcRoundtrip(receipt: NativeReceipt) {
  const root = receipt.observedSessions.find((session) => session.depth === 0)!;
  const children = receipt.observedSessions.filter((session) => session.depth === 1);
  const question = "NATIVE_PREREQUISITE_IRC_QUESTION: acknowledge this child.";
  const reply = "NATIVE_PREREQUISITE_IRC_REPLY: root received the child message.";
  expect(root.id).toBe("0-Main");
  expect(receipt.ircResults).toHaveLength(children.length);
  expect(receipt.ircProviderCalls).toHaveLength(children.length);
  expect(receipt.providerCallsBySession.find((item) => item.sessionId === root.sessionId)?.count).toBe(
    receipt.calls.root,
  );
  for (const invocation of receipt.ircProviderCalls) {
    expect(invocation).toMatchObject({ recipientId: root.id, recipientSessionId: root.sessionId, tools: [] });
    expect(invocation.providerSessionId).toBeString();
    expect(receipt.observedSessions.some((session) => session.sessionId === invocation.providerSessionId)).toBe(false);
    expect(invocation.rootMainCalls).toBeGreaterThan(0);
    expect(invocation.rootMainCalls).toBeLessThanOrEqual(receipt.calls.root);
  }
  expect(new Set(receipt.ircProviderCalls.map((item) => item.providerSessionId)).size).toBe(children.length);
  for (const child of children) {
    const result = receipt.ircResults.find((item) => item.agentId === child.id)!;
    expect(result).toMatchObject({
      sessionId: child.sessionId,
      from: child.id,
      to: root.id,
      isError: false,
      delivered: [root.id],
      replies: [{ from: root.id, text: reply }],
      failed: [],
      notFound: [],
    });
    expect(
      receipt.toolEvents.find((event) => event.callId === result.callId && event.type === "tool_execution_start")
        ?.ircRequest,
    ).toEqual({ op: "send", to: root.id, message: question, awaitReply: true });
    for (const type of ["tool_execution_start", "tool_execution_end"]) {
      expect(
        receipt.toolEvents.some(
          (event) =>
            event.agentId === child.id &&
            event.toolName === "irc" &&
            event.callId === result.callId &&
            event.type === type,
        ),
      ).toBe(true);
    }
    expect(
      receipt.ircObservations.some(
        (event) =>
          event.observerId === root.id &&
          event.customType === "irc:incoming" &&
          event.from === child.id &&
          event.message === question,
      ),
    ).toBe(true);
    expect(
      receipt.ircObservations.some(
        (event) =>
          event.observerId === root.id &&
          event.customType === "irc:autoreply" &&
          event.to === child.id &&
          event.reply === reply,
      ),
    ).toBe(true);
    expect(
      receipt.persistedIrc.some(
        (event) =>
          event.sessionId === root.sessionId &&
          event.customType === "irc:incoming" &&
          event.from === child.id &&
          event.message === question,
      ),
    ).toBe(true);
    expect(
      receipt.persistedIrc.some(
        (event) =>
          event.sessionId === root.sessionId &&
          event.customType === "irc:autoreply" &&
          event.to === child.id &&
          event.reply === reply,
      ),
    ).toBe(true);
  }
}

describe("real native SDK prerequisite in standalone processes", () => {
  test("root allowlist is not a descendant role whitelist", async () => {
    const receipt = await runFixture([]);
    expect(receipt).toMatchObject({ restricted: false, nested: false, plugin: false });
    const sessions = expectNativeRun(receipt, [0, 1]);
    expect(receipt.roleTools.child).toContain("bash");
    expect(sessions[1]!.tools).toContain("bash");
    expect(receipt.callbacks).toEqual([]);
    expect(receipt.provisioning).toEqual([]);
    expect(receipt.toolEvents.some((event) => event.toolName === "bash")).toBe(false);
  }, 80_000);

  test("restricted child and grandchild preserve native callbacks, identity, evidence, and owned completion", async () => {
    const receipt = await runFixture([
      "--restricted-role",
      "--nested",
      "--plugin",
      "--probe-forbidden-tools",
      "--plugin-collision",
    ]);
    expect(receipt).toMatchObject({ restricted: true, nested: true, plugin: true });
    const sessions = expectNativeRun(receipt, [0, 1, 2]);
    expectPluginCallbacks(receipt, sessions);
    expect(receipt.provisioning).toHaveLength(2);
    expect(receipt.provisioning[1]).toMatchObject({ scenario: "collision", duplicateTool: true });
    expect(receipt.provisioning[1]!.exitCode).not.toBe(0);
    for (const session of sessions) {
      for (const toolName of session.depth === 0 ? ["bash"] : ["bash", "root_sentinel"]) {
        const denied = receipt.toolEvents.filter(
          (event) => event.agentId === session.id && event.toolName === toolName && event.type === "tool_execution_end",
        );
        expect(denied).toHaveLength(1);
        expect(denied[0]).toMatchObject({ isError: true, error: { toolNotFound: true } });
      }
    }
    const errors = receipt.toolEvents.filter((event) => event.isError);
    expect(errors).toHaveLength(5);
    expect(errors.every((event) => event.toolName === "bash" || event.toolName === "root_sentinel")).toBe(true);
  }, 80_000);

  test("native IRC replies use a separate root ephemeral turn and persist the exchange", async () => {
    const receipt = await runFixture(["--restricted-role", "--plugin", "--irc-roundtrip"]);
    const sessions = expectNativeRun(receipt, [0, 1]);
    expectPluginCallbacks(receipt, sessions);
    expectIrcRoundtrip(receipt);
    expect(receipt.toolEvents.filter((event) => event.isError)).toEqual([]);
  }, 80_000);

  test("successful native yield settles every captured resource run with its actual terminal owner", async () => {
    const receipt = await runFixture(["--restricted-role", "--nested", "--plugin", "--observe-settlements"]);
    const sessions = expectNativeRun(receipt, [0, 1, 2]);
    expectPluginCallbacks(receipt, sessions);
    expect(receipt.observeSettlements).toBe(true);
    // This regression deliberately fails against the unpatched SDK. Parent
    // stages it to the isolated executor-fix runtime; no verdict is rewritten.
    console.log(JSON.stringify({ kind: "native-settlement-discriminator", settlements: receipt.settlements }));
    for (const session of sessions) {
      const rows = receipt.settlements.filter((row) => row.sessionId === session.sessionId);
      expect(rows.length).toBeGreaterThan(0);
      expect(
        rows.some(
          (row) =>
            row.startOrder !== null &&
            row.order.providerBarrier !== null &&
            row.order.attached < row.startOrder &&
            row.startOrder < row.order.providerBarrier,
        ),
      ).toBe(true);
      for (const row of rows) {
        expect(row).toMatchObject({
          agentId: session.id,
          depth: session.depth,
          observationSeam: "registry-attach-session",
          terminalObserved: true,
          scopeIdentityMatches: true,
          graceMs: 5_000,
        });
        expect(row.resourceRunId).toBeString();
        expect(row.startScope).not.toBeNull();
        expect(row.terminalScope).toEqual(row.startScope);
        expect(row.endOrder).toBeGreaterThan(row.startOrder!);
        expect(row.terminalOwnerResourceRunId).toBe(row.resourceRunId);
        expect(row.query).toEqual({ status: "settled" });
      }
      if (session.depth > 0) {
        expect(rows.some((row) => row.yieldSuccess && row.yieldStatuses.includes("success"))).toBe(true);
      }
    }
  }, 80_000);

  for (const mode of ["cancel", "deadline"] as const)
    test(`native ${mode} during yield drain remains non-success and drains owned persistence`, async () => {
      const receipt = await runFixture([
        "--restricted-role",
        "--plugin",
        "--observe-settlements",
        `--${mode}-yield-drain`,
      ]);
      expect(receipt.ok).toBe(true);
      expect(receipt.failure).toBeUndefined();
      console.log(
        JSON.stringify({
          kind: "native-yield-drain-race",
          yieldDrain: receipt.yieldDrain,
          settlements: receipt.settlements,
        }),
      );
      const race = receipt.yieldDrain!;
      const root = receipt.observedSessions.find((item) => item.depth === 0)!;
      const child = receipt.observedSessions.find((item) => item.depth === 1)!;
      expect(receipt.observedSessions).toHaveLength(2);
      expect(race).toMatchObject({
        mode,
        agentId: child.id,
        sessionId: child.sessionId,
        ownerId: root.id,
        gateReleased: true,
        gateHeldAtNativeTerminal: false,
      });
      expect(race.rootSessionRuntimeMs).toBe(race.runtimeMs);
      expect(race.childSessionRuntimeMs).toBe(race.runtimeMs);
      expect(race.persistenceError).toBeUndefined();
      expect(race.gateEnteredAt).toBeGreaterThanOrEqual(race.yieldAt);
      expect(race.gateReleasedAt).toBeGreaterThan(race.gateEnteredAt);
      // Different real teardown paths: preserve the existing cancellation probe;
      // deadline uses a plugin shutdown callback directly awaited by SDK disposal.
      const drainCompletedAt = mode === "cancel" ? race.persistenceDrainedAt : race.shutdown!.shutdownReleasedAt;
      expect(race.nativeTerminalAt).toBeGreaterThanOrEqual(drainCompletedAt);
      expect(race.executionUnwoundAt).toBeGreaterThanOrEqual(drainCompletedAt);
      expect(drainCompletedAt - race.yieldAt).toBeLessThan(10_000);
      expect(race.nativeTerminalAt - race.yieldAt).toBeLessThan(10_000);
      expect(race.providerCallsAfterDrain).toBe(race.providerCallsAtYield);
      expect(race.pendingAfterDrain).toEqual([]);
      expect(["aborted", "failed"]).toContain(race.nativeTerminalStatus);
      expect(race.finalJobStatus).toBe(mode === "cancel" ? "cancelled" : "failed");
      if (mode === "cancel") {
        expect(race.injection).toBe("coordinator-persistence-gate");
        expect(race.persistenceDrainedAt).toBeGreaterThanOrEqual(race.gateReleasedAt);
        expect(race.cancelAccepted).toBe(true);
        expect(race.gateHeldAtCancellation).toBe(true);
        expect(race.cancellationAt!).toBeGreaterThanOrEqual(race.gateEnteredAt);
        expect(race.jobSignalAbortedAt!).toBeGreaterThanOrEqual(race.cancellationAt!);
        expect(race.jobSignalAbortedAt!).toBeLessThan(race.gateReleasedAt);
      } else {
        expect(race.injection).toBe("trusted-plugin-onSession-shutdown");
        expect(race.shutdownReceiptError).toBeUndefined();
        expect(race.shutdown).toMatchObject({
          sessionId: child.sessionId,
          sessionFile: child.sessionFile,
          yieldAt: race.yieldAt,
          released: true,
        });
        expect(race.persistenceDrainedAt).toBeUndefined();
        // Job registration precedes executor startup, so this stricter bound
        // excludes a timeout during startup rather than the actual yield drain.
        expect(race.gateEnteredAt - race.jobStartTime).toBeLessThan(race.runtimeMs);
        expect(race.gateReleasedAt - race.gateEnteredAt).toBeGreaterThanOrEqual(race.runtimeMs);
        expect(race.gateReleasedAt - race.gateEnteredAt).toBeLessThan(5_000);
        // Receipt summaries deliberately omit the recorded abort reason. The
        // actual native status, configured deadline and held shutdown prove this
        // branch without treating capped summary text as lifecycle authority.
        expect(race.nativeTerminalStatus).toBe("aborted");
        expect(race.nativeTerminalAt - race.jobStartTime).toBeGreaterThanOrEqual(race.runtimeMs);
        expect(race.cancelAccepted).toBeUndefined();
      }
      expectPluginCallbacks(receipt, receipt.observedSessions);
      expect(receipt.finalResults).toEqual([
        {
          agentId: child.id,
          sessionId: child.sessionId,
          status: "success",
          data: { marker: "native-child-complete" },
          isError: false,
        },
      ]);
      expect(receipt.jobs.canonical.jobs).toHaveLength(1);
      expect(receipt.jobs.canonical.jobs[0]).toMatchObject({
        id: race.jobId,
        generation: race.generation,
        status: race.finalJobStatus,
      });
      expectSettled(receipt.jobs, mode === "deadline" ? [race.jobId] : [], mode === "cancel" ? [race.jobId] : []);
      for (const owned of receipt.ownerSnapshots)
        expectSettled(
          owned.final,
          owned.ownerId === root.id && mode === "deadline" ? [race.jobId] : [],
          owned.ownerId === root.id && mode === "cancel" ? [race.jobId] : [],
        );
      expect(
        receipt.toolEvents.filter(
          (event) => event.agentId === child.id && event.toolName === "yield" && event.type === "tool_execution_end",
        ),
      ).toHaveLength(1);
      expect(receipt.toolEvents.filter((event) => event.isError)).toEqual([]);
    }, 80_000);

  test("a real failed native job remains failed after a distinct successful replacement", async () => {
    const receipt = await runFixture(["--restricted-role", "--plugin", "--replace-failed-child"]);
    expect(receipt.ok).toBe(true);
    expect(receipt.failure).toBeUndefined();
    expect(receipt.replaceFailedChild).toBe(true);
    expect(receipt.observedSessions.map((session) => session.depth).sort()).toEqual([0, 1, 1]);
    expect(receipt.replacement).toBeDefined();
    const root = receipt.observedSessions.find((session) => session.depth === 0)!;
    const failed = receipt.observedSessions.find((session) => session.id === receipt.replacement!.failedAgentId)!;
    const replacement = receipt.observedSessions.find((session) => session.depth === 1 && session.id !== failed.id)!;
    expect(new Set(receipt.observedSessions.map((session) => session.sessionId)).size).toBe(3);
    expect(new Set(receipt.observedSessions.map((session) => session.sessionFile)).size).toBe(3);
    expect(new Set(receipt.observedSessions.map((session) => session.id)).size).toBe(3);
    expect(receipt.rootSentinelExecutions).toBe(0);
    expect(receipt.ownerSnapshots).toHaveLength(3);
    for (const session of receipt.observedSessions) {
      expect(session.cwd).toBe(receipt.cwd);
      expect(session.id).toBe(session.registryId);
      expectInside(receipt.directory, session.sessionFile);
      expect(session.tools.filter((tool) => forbiddenTools.includes(tool))).toEqual([]);
      if (session.depth > 0) expect(session.tools).not.toContain("root_sentinel");
      const inventory = receipt.inventories.find((item) => item.role === (session.depth === 0 ? "root" : "child"));
      expect(inventory?.tools).toEqual(session.tools);
      const count = receipt.providerCallsBySession.find((item) => item.sessionId === session.sessionId)!.count;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(12);
    }
    expectPluginCallbacks(receipt, receipt.observedSessions);
    const before = receipt.replacement!.before;
    expect(before.subagents).toHaveLength(1);
    const prior = before.subagents[0]!;
    expect(prior).toMatchObject({ id: failed.id, ownerId: root.id, status: "failed", sessionFile: failed.sessionFile });
    expect(before.recent).toHaveLength(1);
    expect(before.recent[0]).toMatchObject({ id: prior.jobId, type: "task", status: "failed", subagentId: failed.id });
    expect(receipt.jobs.subagents).toHaveLength(2);
    expect(receipt.jobs.subagents.find((item) => item.id === failed.id)).toEqual(prior);
    const next = receipt.jobs.subagents.find((item) => item.id === replacement.id)!;
    expect(next).toMatchObject({ ownerId: root.id, status: "completed", sessionFile: replacement.sessionFile });
    expect(next.jobId).not.toBe(prior.jobId);
    expect(prior.generation).toBeString();
    expect(next.generation).toBeString();
    expect(next.generation).not.toBe(prior.generation);
    expect(receipt.jobs.canonical.jobs.find((job) => job.id === prior.jobId)).toMatchObject({
      generation: prior.generation,
      status: "failed",
    });
    expect(receipt.jobs.canonical.jobs.find((job) => job.id === next.jobId)).toMatchObject({
      generation: next.generation,
      status: "completed",
    });
    expectSettled(receipt.jobs, [prior.jobId]);
    expect(receipt.jobs.recent).toHaveLength(2);
    for (const owned of receipt.ownerSnapshots)
      expectSettled(owned.final, owned.ownerId === root.id ? [prior.jobId] : []);
    // Native yield reports aborted; detached orchestration maps that to failed.
    // Preserve both real statuses instead of relabeling the lifecycle event.
    expect(receipt.finalResults.find((result) => result.agentId === failed.id)).toEqual({
      agentId: failed.id,
      sessionId: failed.sessionId,
      status: "aborted",
      error: "NATIVE_PREREQUISITE_EXPECTED_FAILURE",
      isError: false,
    });
    expect(receipt.finalResults.find((result) => result.agentId === replacement.id)).toEqual({
      agentId: replacement.id,
      sessionId: replacement.sessionId,
      status: "success",
      data: { marker: "native-child-complete" },
      isError: false,
    });
    expect(receipt.finalResults).toHaveLength(2);
    for (const [child, terminal] of [
      [failed, "aborted"],
      [replacement, "completed"],
    ] as const) {
      expect(receipt.rootLifecycle.some((event) => event.id === child.id && event.status === terminal)).toBe(true);
      expect(
        receipt.subagentLifecycle.some(
          (event) =>
            event.id === child.id &&
            event.ownerId === root.id &&
            event.status === (child.id === failed.id ? "failed" : "completed"),
        ),
      ).toBe(true);
      expect(receipt.registryLifecycle.some((event) => event.id === child.id && event.type === "removed")).toBe(true);
      for (const toolName of ["prerequisite_evidence", "yield"]) {
        expect(
          receipt.toolEvents.some(
            (event) =>
              event.agentId === child.id &&
              event.toolName === toolName &&
              event.type === "tool_execution_end" &&
              event.isError === false,
          ),
        ).toBe(true);
      }
    }
    expect(receipt.awaitResults).toHaveLength(2);
    expect(receipt.awaitResults.map((result) => result.subagents[0]?.status)).toEqual(["failed", "completed"]);
    expect(
      receipt.awaitResults.every((result) => result.ownerId === root.id && result.waitOutcome === "completed"),
    ).toBe(true);
    expect(receipt.awaitResults[1]!.subagents).toEqual([
      { id: replacement.id, status: "completed", outputRef: `agent://${replacement.id}` },
    ]);
    expect(
      receipt.toolEvents.filter(
        (event) => event.agentId === root.id && event.toolName === "task" && event.type === "tool_execution_end",
      ),
    ).toHaveLength(2);
    expect(receipt.toolEvents.filter((event) => event.isError)).toEqual([]);
  }, 80_000);

  test("child JTD overrides root output schema and rejects a root-shaped child result once", async () => {
    const receipt = await runFixture(["--restricted-role", "--plugin", "--schema-validation"]);
    const sessions = expectNativeRun(receipt, [0, 1]);
    expectPluginCallbacks(receipt, sessions);
    const [root, child] = sessions;
    expect(receipt.childTaskSchema).toBe(JSON.stringify({ properties: { marker: { type: "string" } } }));
    expect(receipt.yieldSchemas).toHaveLength(2);
    for (const session of sessions) {
      const schema = receipt.yieldSchemas.find((item) => item.agentId === session.id)!.parameters as {
        properties: {
          result: {
            anyOf: Array<{ properties: { data?: { properties: Record<string, unknown>; required: string[] } } }>;
          };
        };
      };
      const data = schema.properties.result.anyOf.find((branch) => branch.properties.data)?.properties.data;
      expect(Object.keys(data!.properties)).toEqual(session.depth === 0 ? ["mainReport"] : ["marker"]);
      expect(data!.required).toEqual(session.depth === 0 ? ["mainReport"] : ["marker"]);
    }
    expect(
      receipt.toolEvents
        .filter((event) => event.toolName === "task" && event.type === "tool_execution_start")
        .map((event) => event.requestedSchema),
    ).toEqual([receipt.childTaskSchema]);
    expect(receipt.schemaRejections).toHaveLength(1);
    expect(receipt.schemaRejections[0]).toMatchObject({
      agentId: child!.id,
      sessionId: child!.sessionId,
      schemaMismatch: true,
    });
    expect(receipt.schemaRejections[0]!.payload.bytes).toBeGreaterThan(0);
    const errors = receipt.toolEvents.filter((event) => event.isError);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      agentId: child!.id,
      toolName: "yield",
      callId: receipt.schemaRejections[0]!.callId,
    });
    expect(receipt.finalResults.find((result) => result.agentId === root!.id)).toEqual({
      agentId: root!.id,
      sessionId: root!.sessionId,
      status: "success",
      data: { mainReport: "native-root-complete" },
      isError: false,
    });
  }, 80_000);

  test("local provisioning refusal still restores cwd and removes every temporary profile", async () => {
    const receipt = await runFixture(["--plugin", "--plugin-provision-failure"], 1);
    expect(receipt.ok).toBe(false);
    expect(receipt.failure?.stage).toBe("plugin-provisioning");
    expect(receipt.provisioning).toHaveLength(1);
    expect(receipt.provisioning[0]).toMatchObject({ scenario: "initial", duplicateTool: true });
    expect(receipt.provisioning[0]!.exitCode).not.toBe(0);
    expect(receipt.observedSessions).toBeUndefined();
  }, 80_000);
});
