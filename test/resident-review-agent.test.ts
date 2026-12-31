import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { readdirSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../src/contracts/canonical.js";
import type { AgentReviewExecutor, createAgentReviewExecutor } from "../src/runtime/agent-review-execution.js";
import { AgentWorktreeCustody, agentWorktreeMarkerName } from "../src/runtime/agent-worktree-custody.js";
import {
  COMPUTE_REQUIRED_CAPABILITIES,
  COMPUTE_SDK_VERSION,
  computeRuntimeDigest,
} from "../src/runtime/compute-agent-channel.js";
import { ComputeSessionManager, type ComputeSessionManagerOptions } from "../src/runtime/compute-session-manager.js";
import type { ComputeSshSession } from "../src/runtime/compute-ssh.js";
import type { ComputeLanding } from "../src/runtime/compute-wsl.js";
import type { RemoteReviewComputeInput } from "../src/runtime/remote-review-compute.js";
import {
  ensurePrivateAgentRoot,
  ResidentReviewAgent,
  type ResidentReviewAgentOptions,
} from "../src/runtime/resident-review-agent.js";
import { type ReviewAgentAttempt, ReviewAgentJournal } from "../src/runtime/review-agent-journal.js";
import {
  agentWorktreeMarker,
  DIRECT_PREPARATION_DRAIN_MARGIN_MS,
  encodeReviewAgentFrame,
  expiredWithoutAnalysisResult,
  REVIEW_PROGRESS_EXTENSION_MS,
  type ReviewAgentDrainReceipt,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
  type ReviewAttemptDescriptor,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
} from "../src/runtime/review-agent-protocol.js";
import { ReviewSourceFetchError } from "../src/runtime/review-source-identity.js";
import type { ComputeEnvironment } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { CHECKOUT_POLICY_DIGEST } from "../src/storage/repository-types.js";
import { startPreparedAttempt } from "./fixtures/review-agent-attempt.js";
import { writeReviewSourceCommands } from "./fixtures/review-source.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function descriptor(): ReviewAttemptDescriptor {
  return {
    attemptId: "claim-1",
    jobId: "job-1",
    environmentId: "ssh-1",
    agentIncarnation: "boot-1",
    repositoryId: "acme/widgets",
    pullRequestUrl: "https://github.example/acme/widgets/pull/23",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    admissionDigest: "c".repeat(64),
    contextDigest: sha256Hex("context"),
    admittedContext: "context",
    policyDigest: "d".repeat(64),
    runtimeDigest: "e".repeat(64),
    preset: "review-luna",
    deadlineMs: Date.now() + 60_000,
    // Preparation gives up the last 15 s of its authority to drain.
    limits: { timeoutMs: 60_000, outputBytes: 131_072, authorizationMs: 25_000 },
    sourceIdentity: {
      host: "github.example",
      owner: "acme",
      name: "widgets",
      repositoryNodeId: "R_123",
      pullRequestNumber: 23,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    },
  };
}
/** The same attempt over real commits: the source identity always names the admitted tips. */
function atCommits(d: ReviewAttemptDescriptor, headSha: string, baseSha: string): ReviewAttemptDescriptor {
  return { ...d, headSha, baseSha, sourceIdentity: { ...d.sourceIdentity!, headSha, baseSha } };
}
function drainReceipt(
  attempt: ReviewAgentAttempt,
  evidence: ReviewAgentDrainReceipt["evidence"] = "supervisor_drained",
): ReviewAgentDrainReceipt {
  return {
    attemptId: attempt.descriptor.attemptId,
    descriptorDigest: attempt.descriptorDigest,
    environmentId: attempt.descriptor.environmentId,
    agentId: "agent-1",
    agentIncarnation: attempt.descriptor.agentIncarnation,
    evidence,
  };
}
const failedResult = {
  category: "environment_fault" as const,
  analysis: null,
  diagnostic: "controlled execution",
  sourceDigest: null,
  synthesisDigest: null,
};
class Peer {
  socket: Socket;
  messages: ReviewAgentMessage[] = [];
  received: ReviewAgentMessage[] = [];
  private waiters: (() => void)[] = [];
  constructor(path: string) {
    this.socket = connect(path);
    const decoder = new ReviewAgentFrameDecoder();
    this.socket.on("error", () => {});
    this.socket.on("data", (bytes) => {
      const messages = decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes);
      this.messages.push(...messages);
      this.received.push(...messages);
      for (const fn of this.waiters.splice(0)) fn();
    });
    cleanups.push(async () => {
      this.socket.destroy();
    });
  }
  send(message: ReviewAgentMessage) {
    this.socket.write(encodeReviewAgentFrame(message));
  }
  async next<T extends ReviewAgentMessage["type"]>(
    type: T,
    timeoutMs = 3000,
  ): Promise<Extract<ReviewAgentMessage, { type: T }>> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const index = this.messages.findIndex((message) => message.type === type);
      if (index >= 0) return this.messages.splice(index, 1)[0] as Extract<ReviewAgentMessage, { type: T }>;
      if (performance.now() >= deadline) throw new Error(`No ${type} frame`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 20);
      });
    }
  }
}
async function fixture(
  execute: AgentReviewExecutor,
  extra: Partial<
    Pick<
      ResidentReviewAgentOptions,
      | "laneLimit"
      | "runtimeRevision"
      | "capabilities"
      | "now"
      | "supervisorAlive"
      | "prepareDirectSource"
      | "recoverDrainProof"
      | "cancelUnknown"
      | "operatorCancelUnknown"
      | "recoverOperatorUnknown"
    >
  > = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "parang-resident-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const runtimeRoot = join(root, "agent");
  const resident = new ResidentReviewAgent({
    runtimeRoot,
    environmentId: "ssh-1",
    agentId: "agent-1",
    agentIncarnation: "boot-1",
    runtimeVersion: "0.4.0",
    sdkVersion: "0.22.2",
    policyDigest: "d".repeat(64),
    runtimeDigest: "e".repeat(64),
    presets: ["review-luna"],
    capabilities: ["ready"],
    laneLimit: 1,
    prepareDirectSource: async () => {},
    execute,
    ...extra,
  });
  await resident.listen();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await resident.close();
  };
  cleanups.push(close);
  const peer = new Peer(resident.socketPath);
  const hello = await peer.next("hello");
  return { root, runtimeRoot, resident, peer, close, hello };
}
test("#368 revision-aware resident retains the strict v1 controller hello keys", async () => {
  const runtimeRevision = "1".repeat(40);
  const { hello } = await fixture(
    async () => {
      throw new Error("unexpected execution");
    },
    { runtimeRevision },
  );
  expect(Object.keys(hello).sort()).toEqual(
    [
      "version",
      "type",
      "agentId",
      "environmentId",
      "agentIncarnation",
      "sdkVersion",
      "runtimeVersion",
      "policyDigest",
      "presets",
      "capabilities",
    ].sort(),
  );
  expect(hello.capabilities).toEqual(["ready", `runtime-revision-v1:${runtimeRevision}`]);
});
function sendPrepare(peer: Peer, descriptor: ReviewAttemptDescriptor) {
  const identity = { attemptId: descriptor.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(descriptor) };
  peer.send({ version: 1, type: "direct_prepare", descriptor, descriptorDigest: identity.descriptorDigest });
  return identity;
}
async function prepared(peer: Peer, d: ReviewAttemptDescriptor, timeoutMs = 3000) {
  const identity = sendPrepare(peer, d);
  expect(await peer.next("direct_ready", timeoutMs)).toMatchObject(identity);
  return identity;
}

function directDescriptor(attemptId: string): ReviewAttemptDescriptor {
  return { ...descriptor(), attemptId, jobId: `job-${attemptId}` };
}
function inRepository(d: ReviewAttemptDescriptor, repositoryNodeId: string): ReviewAttemptDescriptor {
  return { ...d, sourceIdentity: { ...d.sourceIdentity!, repositoryNodeId } };
}
/** A journal row written before 0.5.5, when descriptors carried no source identity. */
function legacyDescriptor(): ReviewAttemptDescriptor {
  const { sourceIdentity: _absent, ...legacy } = descriptor();
  return legacy;
}
/** Real commits behind supervised `gh` and `git` stand-ins, so preparation never leaves this host. */
async function localSource(root: string, gitHook = "") {
  const source = join(root, "source");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const log = join(root, "commands.log");
  for (const directory of [source, home]) await mkdir(directory);
  const git = async (...args: string[]) => {
    const child = Bun.spawn(["/usr/bin/git", ...args], {
      cwd: source,
      env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(`fixture git failed: ${stderr}`);
    return stdout.trim();
  };
  await git("init", "--quiet");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(source, "file"), "base\n");
  await git("add", "file");
  await git("commit", "--quiet", "-m", "base");
  const baseSha = await git("rev-parse", "HEAD");
  await writeFile(join(source, "file"), "head\n");
  await git("commit", "--quiet", "-am", "head");
  const headSha = await git("rev-parse", "HEAD");
  const pullRequestResponse = join(root, "pull-request.json");
  await writeFile(
    pullRequestResponse,
    JSON.stringify({
      number: 23,
      state: "open",
      head: { sha: headSha },
      base: { sha: baseSha, ref: "main", repo: { full_name: "acme/widgets", node_id: "R_123" } },
    }),
  );
  await writeReviewSourceCommands({
    bin,
    log,
    repository: source,
    pullRequestResponse,
    host: "github.example",
    fullName: "acme/widgets",
    pullRequestNumber: 23,
    gitHook,
  });
  // The native helper resolves executables on its inherited service PATH.
  const PATH = `${bin}:/usr/bin:/bin`;
  const originalPath = process.env.PATH;
  process.env.PATH = PATH;
  cleanups.push(async () => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  return {
    headSha,
    baseSha,
    log,
    environment: { PATH, HOME: home },
    executor: { approvedSourceHost: "github.example", environment: { PATH, HOME: home } },
  };
}
/** Record the exact native owner without starting a command: no source host is configured for this backend. */
function claimNativeOwner(backend: ReturnType<typeof createAgentReviewExecutor>) {
  return async (d: ReviewAttemptDescriptor, signal: AbortSignal): Promise<void> => {
    await expect(backend.prepareDirectSource(d, signal)).rejects.toThrow("not configured");
  };
}

async function directRecoveryFixture() {
  const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
  const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
  const f = await fixture(async () => {
    throw new Error("unused");
  });
  await f.close();
  const { headSha, baseSha, log, executor } = await localSource(f.root);
  const d = atCommits(directDescriptor("direct-recovery"), headSha, baseSha);
  const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
  cleanups.push(async () => {
    lock();
  });
  const backendOptions = {
    runtimeRoot: f.runtimeRoot,
    agentId: "agent-1",
    agentDir: join(f.root, "provider"),
    lockFd: lock.fd,
    ...executor,
  };
  let backend = createAgentReviewExecutor(backendOptions);
  cleanups.push(async () => {
    backend.close();
  });
  const reopenBackend = () => {
    backend.close();
    backend = createAgentReviewExecutor(backendOptions);
    return backend;
  };
  const resident = await restart(f, {
    ...backend,
    agentIncarnation: "boot-1",
    laneLimit: 1,
    capabilities: ["ready", "execution-clock-v1", "direct-source-v1", "admission-fence-v1"],
  });
  return { f, resident, reopenBackend, d, log };
}

test.skipIf(process.platform !== "linux")(
  "direct recovery wire drains a wrong host and admits a healthy preparation on the same socket",
  async () => {
    const { resident, d, log } = await directRecoveryFixture();
    const wrong: ReviewAttemptDescriptor = {
      ...d,
      attemptId: "wrong-host",
      jobId: "wrong-host-job",
      pullRequestUrl: "https://other.example/acme/widgets/pull/23",
      sourceIdentity: { ...d.sourceIdentity!, host: "other.example" },
    };
    const wrongId = { attemptId: wrong.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(wrong) };
    const id = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
    resident.peer.send({
      version: 1,
      type: "direct_prepare",
      descriptor: wrong,
      descriptorDigest: wrongId.descriptorDigest,
    });
    const deadline = performance.now() + 3000;
    let ack = await resident.peer.next("cancel_ack");
    while (ack.state !== "drained") {
      if (performance.now() >= deadline) throw new Error("Wrong-host preparation did not drain");
      ack = await resident.peer.next("cancel_ack", Math.max(1, deadline - performance.now()));
    }
    expect(ack).toMatchObject(wrongId);
    expect(await readFile(log, "utf8")).toBe("");
    resident.peer.send({ version: 1, type: "direct_prepare", descriptor: d, descriptorDigest: id.descriptorDigest });
    expect(await resident.peer.next("direct_ready", 10000)).toEqual({ version: 1, type: "direct_ready", ...id });
    expect(resident.peer.socket.destroyed).toBe(false);
    expect(await readFile(log, "utf8")).not.toBe("");
  },
);

test.skipIf(process.platform !== "linux")(
  "direct recovery wire restart closes never-admit and discards a ready snapshot without operator intent",
  async () => {
    const { f, resident, reopenBackend, d } = await directRecoveryFixture();
    const id = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
    resident.peer.send({ version: 1, type: "direct_prepare", descriptor: d, descriptorDigest: id.descriptorDigest });
    await resident.peer.next("direct_ready", 10000);
    const evidence = join(f.runtimeRoot, "evidence", d.attemptId);
    expect((await lstat(evidence)).isDirectory()).toBe(true);
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      const attempt = journal.get(d.attemptId)!;
      expect(attempt.state).toBe("preparing");
    } finally {
      journal.close();
    }
    // Simulate process loss without graceful shutdown recording a cancellation.
    resident.resident["running"].delete(d.attemptId);
    await resident.close();
    const backend = reopenBackend();
    const attemptJournal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      expect(backend.recoverDrainProof(attemptJournal.get(d.attemptId)!)).toMatchObject({
        ...id,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
        evidence: "supervisor_drained",
      });
    } finally {
      attemptJournal.close();
    }
    const recovered = await restart(f, {
      ...backend,
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1", "admission-fence-v1"],
    });
    recovered.peer.send({ version: 1, type: "reconcile", attempts: [id], admissionFence: true });
    expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toMatchObject({
      ...id,
      state: "drained",
      admissionReceipt: {
        ...id,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
        decision: "never_admit",
        closedNoResult: true,
      },
    });
    await expect(lstat(evidence)).rejects.toThrow();
  },
);

test.each([
  "stalled",
  "progress",
  "wrong-sequence",
  "lookup-expiry",
  "drain-margin",
])("direct preparation renewal observes only fresh command progress: %s", async (mode) => {
  let clock = 0;
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let progress: (() => void) | undefined;
  let preparation: AbortSignal | undefined;
  const { resident, peer } = await fixture(
    async () => {
      throw new Error("unexpected launch");
    },
    {
      now: () => clock,
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1"],
      supervisorAlive: () => true,
      prepareDirectSource: async (_descriptor, signal, onProgress) => {
        progress = onProgress;
        preparation = signal;
        entered.resolve();
        await finish.promise;
      },
    },
  );
  const base = directDescriptor("renew-" + mode);
  const d = {
    ...base,
    deadlineMs: resident["projectedWall"]() + 900_000,
    limits: { ...base.limits, authorizationMs: 300_000 },
  };
  const id = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const sync = async () => {
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    await peer.next("reconcile_ack");
  };
  try {
    peer.send({ version: 1, type: "direct_prepare", descriptor: d, descriptorDigest: id.descriptorDigest });
    await entered.promise;
    clock = 204000;
    resident.tick();
    await sync();
    expect(peer.received.some((m) => m.type === "heartbeat")).toBeFalse();
    if (mode === "stalled") {
      clock = 284_999;
      resident.tick();
      expect(preparation?.aborted).toBeFalse();
      clock = 285_000;
      resident.tick();
      expect(preparation?.aborted).toBeTrue();
      return;
    }
    progress!();
    resident.tick();
    const hb = await peer.next("heartbeat");
    const grant = {
      version: 1 as const,
      type: "authorize" as const,
      ...id,
      agentIncarnation: d.agentIncarnation,
      authorizationMs: 300000,
      supervisorSequence: hb.supervisorSequence,
    };
    clock = 215000;
    if (mode === "lookup-expiry") {
      const run = resident["running"].get(id.attemptId)!;
      const origins = run.directGrantOrigins;
      const get = origins.get.bind(origins);
      clock = 284_999;
      const hook = spyOn(origins, "get").mockImplementationOnce((sequence) => {
        clock = 285_000;
        return get(sequence);
      });
      try {
        peer.send(grant);
        await sync();
        expect(hook).toHaveBeenCalledTimes(1);
        expect(run.authorizedUntil).toBe(300_000);
        expect(preparation?.aborted).toBeTrue();
      } finally {
        hook.mockRestore();
      }
      return;
    }
    if (mode === "wrong-sequence") {
      peer.send({ ...grant, supervisorSequence: hb.supervisorSequence + 1 });
      await sync();
      clock = 285_000;
      resident.tick();
      expect(preparation?.aborted).toBeTrue();
      return;
    }
    peer.send(grant);
    await sync();
    clock = 324000;
    resident.tick();
    await sync();
    expect(preparation?.aborted).toBeFalse();
    expect(peer.received.filter((m) => m.type === "heartbeat")).toHaveLength(1);
    peer.send(grant);
    await sync();
    if (mode === "drain-margin") {
      for (const at of [400_000, 600_000, 800_000]) {
        clock = at;
        progress!();
        resident.tick();
        const next = await peer.next("heartbeat");
        peer.send({ ...grant, supervisorSequence: next.supervisorSequence });
        await sync();
      }
      clock = 884_999;
      resident.tick();
      expect(preparation?.aborted).toBeFalse();
      clock = 885_000;
      resident.tick();
      expect(preparation?.aborted).toBeTrue();
      return;
    }
    clock = 488_999;
    resident.tick();
    expect(preparation?.aborted).toBeFalse();
    clock = 489_000;
    resident.tick();
    expect(preparation?.aborted).toBeTrue();
  } finally {
    finish.resolve();
    await resident.close();
  }
});

test("direct running renewals accept grants delayed past the next heartbeat without renewing from receipt", async () => {
  let clock = 0;
  let executionSignal: AbortSignal | undefined;
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { resident, peer } = await fixture(
    async ({ signal }) => {
      executionSignal = signal;
      entered.resolve();
      await finish.promise;
      return { result: failedResult, drainProof: { notStarted: true } };
    },
    {
      now: () => clock,
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1"],
      supervisorAlive: () => true,
      prepareDirectSource: async () => {},
    },
  );
  const d = directDescriptor("delayed-running-grants");
  const id = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const sync = async () => {
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    await peer.next("reconcile_ack");
  };
  try {
    peer.send({ version: 1, type: "direct_prepare", descriptor: d, descriptorDigest: id.descriptorDigest });
    await peer.next("direct_ready");
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await entered.promise;
    let previous: number | undefined;
    let redeemed: number | undefined;
    for (clock = 1000; clock <= 27000; clock += 1000) {
      resident.tick();
      expect(executionSignal?.aborted).toBeFalse();
      const heartbeat = await peer.next("heartbeat");
      if (previous !== undefined) {
        peer.send({
          version: 1,
          type: "authorize",
          ...id,
          agentIncarnation: d.agentIncarnation,
          authorizationMs: 10000,
          supervisorSequence: previous,
        });
        await sync();
        redeemed = previous;
      }
      expect(executionSignal?.aborted).toBeFalse();
      previous = heartbeat.supervisorSequence;
    }
    // An unknown, already redeemed, or expired sample cannot be used to extend the lease.
    clock = 28000;
    for (const sequence of [999999, redeemed!, previous!]) {
      peer.send({
        version: 1,
        type: "authorize",
        ...id,
        agentIncarnation: d.agentIncarnation,
        authorizationMs: sequence === previous ? 1 : 300000,
        supervisorSequence: sequence,
      });
    }
    await sync();
    peer.send({
      version: 1,
      type: "authorize",
      ...id,
      agentIncarnation: d.agentIncarnation,
      authorizationMs: 300000,
      supervisorSequence: previous!,
    });
    await sync();
    clock = 35999;
    resident.tick();
    expect(executionSignal?.aborted).toBeFalse();
    clock = 36000;
    resident.tick();
    expect(executionSignal?.aborted).toBeTrue();
  } finally {
    finish.resolve();
    await resident.close();
  }
});

test("direct admission clears preparation samples and bounds outstanding running samples", async () => {
  let clock = 0;
  let progress: (() => void) | undefined;
  const preparationEntered = Promise.withResolvers<void>();
  const finishPreparation = Promise.withResolvers<void>();
  const executionEntered = Promise.withResolvers<void>();
  const finishExecution = Promise.withResolvers<void>();
  const { resident, peer } = await fixture(
    async () => {
      executionEntered.resolve();
      await finishExecution.promise;
      return { result: failedResult, drainProof: { notStarted: true } };
    },
    {
      now: () => clock,
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1"],
      supervisorAlive: () => true,
      prepareDirectSource: async (_descriptor, _signal, onProgress) => {
        progress = onProgress;
        preparationEntered.resolve();
        await finishPreparation.promise;
      },
    },
  );
  const d = directDescriptor("bounded-running-grants");
  const id = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const sync = async () => {
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    await peer.next("reconcile_ack");
  };
  const grant = (supervisorSequence: number) => {
    peer.send({
      version: 1,
      type: "authorize",
      ...id,
      agentIncarnation: d.agentIncarnation,
      authorizationMs: 300000,
      supervisorSequence,
    });
  };
  try {
    peer.send({ version: 1, type: "direct_prepare", descriptor: d, descriptorDigest: id.descriptorDigest });
    await preparationEntered.promise;
    progress!();
    resident.tick();
    const preparationHeartbeat = await peer.next("heartbeat");
    finishPreparation.resolve();
    await peer.next("direct_ready");
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await executionEntered.promise;
    const run = resident["running"].get(d.attemptId)!;
    grant(preparationHeartbeat.supervisorSequence);
    await sync();
    expect(run.authorizedUntil).toBe(25000);
    for (clock = 1; clock <= 301; clock++) resident.tick();
    expect(run.directGrantOrigins.size).toBe(300);
    grant(preparationHeartbeat.supervisorSequence + 1);
    await sync();
    expect(run.authorizedUntil).toBe(25000);
    grant(preparationHeartbeat.supervisorSequence + 3);
    await sync();
    expect(run.authorizedUntil).toBe(300003);
    grant(preparationHeartbeat.supervisorSequence + 2);
    await sync();
    expect(run.authorizedUntil).toBe(300003);
    expect(run.directGrantOrigins.has(preparationHeartbeat.supervisorSequence + 2)).toBeFalse();
  } finally {
    finishPreparation.resolve();
    finishExecution.resolve();
    await resident.close();
  }
});

test("direct wire joins preparation replays and launches only once after start", async () => {
  let releasePreparation!: () => void;
  let preparationEntered!: () => void;
  let releaseExecution!: () => void;
  const entered = new Promise<void>((resolve) => {
    preparationEntered = resolve;
  });
  const preparation = new Promise<void>((resolve) => {
    releasePreparation = resolve;
  });
  const execution = new Promise<void>((resolve) => {
    releaseExecution = resolve;
  });
  let preparations = 0;
  let executions = 0;
  const d = directDescriptor("direct-join");
  const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const f = await fixture(
    async ({ descriptor: actual }) => {
      executions++;
      expect(actual).toEqual(d);
      await execution;
      return { result: failedResult, drainProof: { notStarted: true } };
    },
    {
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1"],
      prepareDirectSource: async (actual, signal) => {
        preparations++;
        expect(actual).toEqual(d);
        expect(signal.aborted).toBe(false);
        preparationEntered();
        await preparation;
      },
    },
  );
  const prepare = {
    version: 1 as const,
    type: "direct_prepare" as const,
    descriptor: d,
    descriptorDigest: identity.descriptorDigest,
  };
  const start = { ...prepare, type: "direct_start" as const };
  try {
    f.peer.send(prepare);
    await entered;
    f.peer.send(prepare);
    const second = new Peer(f.resident.socketPath);
    expect((await second.next("hello")).capabilities).toEqual(["ready", "execution-clock-v1", "direct-source-v1"]);
    second.send(prepare);
    second.send({ version: 1, type: "reconcile", attempts: [identity] });
    expect((await second.next("reconcile_ack")).attempts[0]?.state).toBe("preparing");
    expect(preparations).toBe(1);
    expect(executions).toBe(0);
    expect(f.peer.received.some((message) => message.type === "direct_ready")).toBe(false);
    expect(second.received.some((message) => message.type === "direct_ready")).toBe(false);
    releasePreparation();
    expect(await f.peer.next("direct_ready")).toEqual({ version: 1, type: "direct_ready", ...identity });
    expect(await f.peer.next("direct_ready")).toEqual({ version: 1, type: "direct_ready", ...identity });
    expect(await second.next("direct_ready")).toEqual({ version: 1, type: "direct_ready", ...identity });
    expect(executions).toBe(0);
    second.send(start);
    const startAck = await second.next("start_ack");
    expect(startAck.state).toBe("running");
    expect(startAck.executionClock).toBeDefined();
    f.peer.send(start);
    expect((await f.peer.next("start_ack")).state).toBe("running");
    expect(preparations).toBe(1);
    expect(executions).toBe(1);
  } finally {
    releasePreparation();
    releaseExecution();
  }
});

test("direct capacity bounds prepared snapshots independently of the execution lane", async () => {
  let releaseExecution!: () => void;
  const execution = new Promise<void>((resolve) => {
    releaseExecution = resolve;
  });
  const preparations: string[] = [];
  const executions: string[] = [];
  const attempts = ["capacity-first", "capacity-second", "capacity-third", "capacity-fourth", "capacity-fifth"].map(
    directDescriptor,
  );
  const identities = attempts.map((d) => ({
    attemptId: d.attemptId,
    descriptorDigest: reviewAttemptDescriptorDigest(d),
  }));
  const f = await fixture(
    async ({ descriptor: actual }) => {
      executions.push(actual.attemptId);
      await execution;
      return { result: failedResult, drainProof: { notStarted: true } };
    },
    {
      laneLimit: 1,
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1"],
      prepareDirectSource: async (actual) => {
        preparations.push(actual.attemptId);
      },
    },
  );
  const prepare = (index: number) =>
    f.peer.send({
      version: 1,
      type: "direct_prepare",
      descriptor: attempts[index]!,
      descriptorDigest: identities[index]!.descriptorDigest,
    });
  try {
    for (const index of [0, 1, 2, 3]) {
      prepare(index);
      expect(await f.peer.next("direct_ready")).toEqual({ version: 1, type: "direct_ready", ...identities[index]! });
    }
    expect(executions).toEqual([]);
    prepare(4);
    expect(await f.peer.next("direct_busy")).toEqual({ version: 1, type: "direct_busy", ...identities[4]! });
    expect(f.peer.socket.destroyed).toBe(false);
    expect(preparations).toEqual(attempts.slice(0, 4).map((d) => d.attemptId));

    f.peer.send({
      version: 1,
      type: "direct_start",
      descriptor: attempts[0]!,
      descriptorDigest: identities[0]!.descriptorDigest,
    });
    expect(await f.peer.next("start_ack")).toMatchObject({ ...identities[0], state: "running" });
    prepare(4);
    expect(await f.peer.next("direct_ready")).toEqual({ version: 1, type: "direct_ready", ...identities[4]! });
    expect(preparations).toEqual(attempts.map((d) => d.attemptId));
    expect(executions).toEqual([attempts[0]!.attemptId]);
  } finally {
    releaseExecution();
  }
});

test("direct capacity busy start retains the prepared attempt for exactly-once replay after drain", async () => {
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstExecution = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondExecution = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const attempts = ["capacity-running", "capacity-waiting"].map(directDescriptor);
  const identities = attempts.map((d) => ({
    attemptId: d.attemptId,
    descriptorDigest: reviewAttemptDescriptorDigest(d),
  }));
  const signals = new Map<string, AbortSignal>();
  const executions: string[] = [];
  const f = await fixture(
    async ({ descriptor: actual }) => {
      executions.push(actual.attemptId);
      await (actual.attemptId === attempts[0]!.attemptId ? firstExecution : secondExecution);
      return { result: failedResult, drainProof: { notStarted: true } };
    },
    {
      laneLimit: 1,
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1"],
      prepareDirectSource: async (actual, signal) => {
        signals.set(actual.attemptId, signal);
      },
    },
  );
  const start = (index: number) => ({
    version: 1 as const,
    type: "direct_start" as const,
    descriptor: attempts[index]!,
    descriptorDigest: identities[index]!.descriptorDigest,
  });
  try {
    for (const index of [0, 1]) {
      f.peer.send({ ...start(index), type: "direct_prepare" });
      expect(await f.peer.next("direct_ready")).toEqual({ version: 1, type: "direct_ready", ...identities[index]! });
    }
    f.peer.send(start(0));
    expect(await f.peer.next("start_ack")).toMatchObject({ ...identities[0], state: "running" });
    f.peer.send(start(1));
    expect(await f.peer.next("direct_busy")).toEqual({ version: 1, type: "direct_busy", ...identities[1]! });
    expect(f.peer.socket.destroyed).toBe(false);
    expect(signals.get(attempts[1]!.attemptId)?.aborted).toBe(false);
    expect(executions).toEqual([attempts[0]!.attemptId]);
    f.peer.send({ version: 1, type: "reconcile", attempts: identities });
    const reconciled = await f.peer.next("reconcile_ack");
    expect(reconciled.attempts.find((attempt) => attempt.attemptId === attempts[1]!.attemptId)?.state).toBe(
      "preparing",
    );

    releaseFirst();
    expect(await f.peer.next("cancel_ack")).toMatchObject({ ...identities[0], state: "drained" });
    f.peer.send(start(1));
    expect(await f.peer.next("start_ack")).toMatchObject({ ...identities[1], state: "running" });
    f.peer.send(start(1));
    expect(await f.peer.next("start_ack")).toMatchObject({ ...identities[1], state: "running" });
    expect(executions).toEqual(attempts.map((d) => d.attemptId));
    expect(signals.get(attempts[1]!.attemptId)?.aborted).toBe(false);
  } finally {
    releaseFirst();
    releaseSecond();
  }
});

test("direct wire preparation failure preserves a healthy sibling attachment", async () => {
  const healthy = directDescriptor("direct-healthy");
  const broken = directDescriptor("direct-broken");
  const healthyId = { attemptId: healthy.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(healthy) };
  const brokenId = { attemptId: broken.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(broken) };
  const launches: string[] = [];
  const f = await fixture(
    async ({ descriptor: actual }) => {
      launches.push(actual.attemptId);
      return { result: failedResult, drainProof: { notStarted: true } };
    },
    {
      laneLimit: 2,
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1"],
      prepareDirectSource: async (actual) => {
        if (actual.attemptId === broken.attemptId) throw new Error("controlled preparation failure");
      },
    },
  );
  f.peer.send({
    version: 1,
    type: "direct_prepare",
    descriptor: healthy,
    descriptorDigest: healthyId.descriptorDigest,
  });
  expect(await f.peer.next("direct_ready")).toEqual({ version: 1, type: "direct_ready", ...healthyId });
  f.peer.send({ version: 1, type: "direct_prepare", descriptor: broken, descriptorDigest: brokenId.descriptorDigest });
  expect(await f.peer.next("cancel_ack")).toMatchObject(brokenId);
  f.peer.send({ version: 1, type: "reconcile", attempts: [healthyId, brokenId] });
  await f.peer.next("reconcile_ack");
  expect(f.peer.socket.destroyed).toBe(false);
  expect(
    f.peer.received.some((message) => message.type === "direct_ready" && message.attemptId === broken.attemptId),
  ).toBe(false);
  expect(launches).toEqual([]);
  f.peer.send({ version: 1, type: "direct_start", descriptor: healthy, descriptorDigest: healthyId.descriptorDigest });
  await f.peer.next("start_ack");
  expect(launches).toEqual([healthy.attemptId]);
});

test("resident replays explicit operator unknown closure after restart", async () => {
  const f = await fixture(
    async () => {
      throw new Error("unused");
    },
    {
      capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1", "operator-unknown-fence-v1"],
      operatorCancelUnknown: (owner) => ({ ...owner, evidence: "not_started" }),
    },
  );
  const d = descriptor();
  const identity = {
    attemptId: d.attemptId,
    descriptorDigest: reviewAttemptDescriptorDigest(d),
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
  };
  f.peer.send({ version: 1, type: "operator_cancel_unknown", ...identity });
  expect((await f.peer.next("cancel_unknown_ack")).drainReceipt).toMatchObject({
    ...identity,
    evidence: "not_started",
  });
  await f.close();
  const recovered = await restart(f);
  try {
    recovered.peer.send({
      version: 1,
      type: "reconcile",
      attempts: [{ attemptId: identity.attemptId, descriptorDigest: identity.descriptorDigest }],
      admissionFence: true,
      operatorRequeue: true,
    });
    expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toMatchObject({
      state: "drained",
      resultDigest: null,
      admissionReceipt: { ...identity, decision: "never_admit", closedNoResult: true },
    });
  } finally {
    await recovered.close();
  }
});

test.skipIf(process.platform !== "linux")(
  "operator unknown promotes only an intact original legacy native fence",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("unused");
    });
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
    };
    let backend = createAgentReviewExecutor(options);
    const d = descriptor();
    const identity = {
      attemptId: d.attemptId,
      descriptorDigest: reviewAttemptDescriptorDigest(d),
      environmentId: d.environmentId,
      agentId: "agent-1",
      agentIncarnation: d.agentIncarnation,
    };
    try {
      const legacy = { ...identity, attemptId: "legacy" };
      Object.assign(f.resident.options, {
        capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1", "operator-unknown-fence-v1"],
        cancelUnknown: backend.cancelUnknown,
        operatorCancelUnknown: backend.operatorCancelUnknown,
      });
      f.peer.send({ version: 1, type: "cancel_unknown", ...legacy });
      expect((await f.peer.next("cancel_unknown_ack")).drainReceipt?.evidence).toBe("not_started");
      const key = { attemptId: legacy.attemptId, descriptorDigest: legacy.descriptorDigest };
      f.peer.send({ version: 1, type: "reconcile", attempts: [key], admissionFence: true, operatorRequeue: true });
      expect((await f.peer.next("reconcile_ack")).attempts[0]?.admissionReceipt).toBeUndefined();
      expect(backend.operatorCancelUnknown(legacy)).toBeNull();
      for (const changed of [
        { ...legacy, descriptorDigest: "f".repeat(64) },
        { ...legacy, environmentId: "other" },
        { ...legacy, agentId: "other" },
        { ...legacy, agentIncarnation: "other" },
        { ...legacy, attemptId: "missing" },
      ])
        expect(backend.operatorCancelUnknown(changed, true)).toBeNull();
      f.peer.send({ version: 1, type: "operator_cancel_unknown", ...legacy });
      expect((await f.peer.next("cancel_unknown_ack")).drainReceipt?.evidence).toBe("not_started");
      f.peer.send({ version: 1, type: "reconcile", attempts: [key], admissionFence: true, operatorRequeue: true });
      expect((await f.peer.next("reconcile_ack")).attempts[0]?.admissionReceipt).toMatchObject({
        decision: "never_admit",
        closedNoResult: true,
      });
      expect(backend.operatorCancelUnknown(identity)?.evidence).toBe("not_started");
      backend.close();
      backend = createAgentReviewExecutor(options);
      expect(backend.operatorCancelUnknown(identity)?.evidence).toBe("not_started");
      expect(backend.operatorCancelUnknown(legacy, true)?.evidence).toBe("not_started");
      expect(backend.operatorCancelUnknown({ ...identity, descriptorDigest: "f".repeat(64) })).toBeNull();
      const missingNative = { ...identity, attemptId: "missing-native" };
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      try {
        journal.cancelUnknown(missingNative, () => ({ ...missingNative, evidence: "not_started" }));
        expect(
          journal.operatorCancelUnknown(missingNative, (required) =>
            backend.operatorCancelUnknown(missingNative, required),
          ),
        ).toBeNull();
        expect(
          journal.reconcile([{ attemptId: missingNative.attemptId, descriptorDigest: missingNative.descriptorDigest }])
            .attempts[0]?.admissionReceipt,
        ).toBeUndefined();
      } finally {
        journal.close();
      }
      const partial = { ...identity, attemptId: "partial" };
      expect(backend.cancelUnknown(partial)).not.toBeNull();
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      try {
        ledger.query("DELETE FROM agent_execution_no_start_fences WHERE attempt_id=?").run(partial.attemptId);
        expect(backend.operatorCancelUnknown(partial, true)).toBeNull();
        expect(
          ledger.query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?").get(partial.attemptId),
        ).toBeNull();
        expect(
          ledger.query("SELECT 1 FROM agent_execution_owners WHERE attempt_id=?").get(missingNative.attemptId),
        ).toBeNull();
      } finally {
        ledger.close();
      }
    } finally {
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "restart promotes only explicitly probed original ordinary fence",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("unused");
    });
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
    };
    let backend = createAgentReviewExecutor(options);
    const d = descriptor();
    const owner = {
      attemptId: d.attemptId,
      descriptorDigest: reviewAttemptDescriptorDigest(d),
      environmentId: d.environmentId,
      agentId: "agent-1",
      agentIncarnation: d.agentIncarnation,
    };
    const sibling = { ...owner, attemptId: "sibling" };
    const missing = { ...owner, attemptId: "missing-native" };
    const partial = { ...owner, attemptId: "partial" };
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
    try {
      for (const item of [owner, sibling, partial])
        expect(journal.cancelUnknown(item, () => backend.cancelUnknown(item))).not.toBeNull();
      journal.cancelUnknown(missing, () => ({ ...missing, evidence: "not_started" }));
      ledger.query("DELETE FROM agent_execution_no_start_fences WHERE attempt_id=?").run(partial.attemptId);
      await f.close();
      backend.close();
      backend = createAgentReviewExecutor(options);
      const recovered = await restart(f, {
        ...backend,
        capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1", "operator-unknown-fence-v1"],
      });
      try {
        const keys = [owner, sibling, missing, partial].map(({ attemptId, descriptorDigest }) => ({
          attemptId,
          descriptorDigest,
        }));
        recovered.peer.send({
          version: 1,
          type: "reconcile",
          attempts: keys,
          admissionFence: true,
          operatorRequeue: true,
        });
        const before = (await recovered.peer.next("reconcile_ack")).attempts;
        expect(before.every((entry) => entry.admissionReceipt === undefined)).toBe(true);
        expect(before[0]?.drainReceipt).toEqual({ ...owner, evidence: "not_started" });
        for (const item of [missing, partial, owner]) {
          recovered.peer.send({ version: 1, type: "operator_cancel_unknown", ...item });
          const ack = await recovered.peer.next("cancel_unknown_ack");
          expect(ack.drainReceipt).toEqual(item === owner ? { ...owner, evidence: "not_started" } : null);
        }
        recovered.peer.send({
          version: 1,
          type: "reconcile",
          attempts: keys,
          admissionFence: true,
          operatorRequeue: true,
        });
        const after = (await recovered.peer.next("reconcile_ack")).attempts;
        expect(after[0]?.admissionReceipt).toMatchObject({ ...owner, decision: "never_admit", closedNoResult: true });
        expect(after.slice(1).every((entry) => entry.admissionReceipt === undefined)).toBe(true);
        expect(
          ledger.query("SELECT 1 FROM agent_execution_owners WHERE attempt_id=?").get(missing.attemptId),
        ).toBeNull();
        expect(
          ledger.query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?").get(partial.attemptId),
        ).toBeNull();
      } finally {
        await recovered.close();
      }
    } finally {
      journal.close();
      ledger.close();
      backend.close();
      lock();
    }
  },
);

test("new incarnation rejects recovered unknown fence with a different owner", async () => {
  const capabilities = ["ready", "admission-fence-v1", "operator-requeue-v1", "operator-unknown-fence-v1"];
  const f = await fixture(
    async () => {
      throw new Error("unused");
    },
    { capabilities },
  );
  const d = descriptor();
  const id = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  await f.close();
  const recovered = await restart(f, {
    capabilities,
    recoverOperatorUnknown: (attemptId, digest, environmentId) => ({
      attemptId,
      descriptorDigest: digest,
      environmentId,
      agentId: "replacement",
      agentIncarnation: "boot-1",
      evidence: "not_started",
    }),
  });
  try {
    recovered.peer.send({ version: 1, type: "reconcile", attempts: [id], admissionFence: true, operatorRequeue: true });
    expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toEqual({
      ...id,
      state: "unknown",
      resultDigest: null,
    });
  } finally {
    await recovered.close();
  }
});

test("new incarnation journals only exact recovered operator unknown provenance", async () => {
  const capabilities = ["ready", "admission-fence-v1", "operator-requeue-v1", "operator-unknown-fence-v1"];
  const f = await fixture(
    async () => {
      throw new Error("unused");
    },
    { capabilities },
  );
  const d = descriptor();
  const id = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  await f.close();
  const recovered = await restart(f, {
    capabilities,
    recoverOperatorUnknown: (attemptId, digest, environmentId) => ({
      attemptId,
      descriptorDigest: digest,
      environmentId,
      agentId: "agent-1",
      agentIncarnation: "boot-1",
      evidence: "not_started",
    }),
  });
  try {
    recovered.peer.send({ version: 1, type: "reconcile", attempts: [id], admissionFence: true, operatorRequeue: true });
    expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toMatchObject({
      state: "drained",
      admissionReceipt: {
        agentId: "agent-1",
        agentIncarnation: "boot-1",
        decision: "never_admit",
        closedNoResult: true,
      },
    });
  } finally {
    await recovered.close();
  }
});

test.skipIf(process.platform !== "linux")(
  "new resident incarnation recovers tagged native fence after journal commit interruption",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const capabilities = ["ready", "admission-fence-v1", "operator-requeue-v1", "operator-unknown-fence-v1"];
    const f = await fixture(
      async () => {
        throw new Error("unused");
      },
      { capabilities },
    );
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
    };
    let backend = createAgentReviewExecutor(options);
    const d = descriptor();
    const owner = {
      attemptId: d.attemptId,
      descriptorDigest: reviewAttemptDescriptorDigest(d),
      environmentId: d.environmentId,
      agentId: "agent-1",
      agentIncarnation: d.agentIncarnation,
    };
    const legacy = { ...owner, attemptId: "legacy" };
    try {
      expect(backend.cancelUnknown(legacy)).not.toBeNull();
      const legacyJournal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      try {
        expect(legacyJournal.cancelUnknown(legacy, () => backend.cancelUnknown(legacy))).not.toBeNull();
      } finally {
        legacyJournal.close();
      }
      Object.assign(f.resident.options, {
        operatorCancelUnknown: (identity: typeof owner) => {
          expect(backend.operatorCancelUnknown(identity)).not.toBeNull();
          throw new Error("crash between native and journal commits");
        },
      });
      const closed = new Promise<void>((resolve) => f.peer.socket.once("close", () => resolve()));
      f.peer.send({ version: 1, type: "operator_cancel_unknown", ...owner });
      await closed;
      const before = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      try {
        expect(
          before.reconcile([{ attemptId: owner.attemptId, descriptorDigest: owner.descriptorDigest }]).attempts[0]
            ?.state,
        ).toBe("unknown");
      } finally {
        before.close();
      }
      const legacyPeer = new Peer(f.resident.socketPath);
      await legacyPeer.next("hello");
      Object.assign(f.resident.options, { cancelUnknown: backend.cancelUnknown });
      legacyPeer.send({ version: 1, type: "cancel_unknown", ...owner });
      expect((await legacyPeer.next("cancel_unknown_ack")).drainReceipt).toMatchObject({
        ...owner,
        evidence: "not_started",
      });
      const physicalOnly = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      try {
        const entry = physicalOnly.reconcile([{ attemptId: owner.attemptId, descriptorDigest: owner.descriptorDigest }])
          .attempts[0];
        expect(entry).toMatchObject({ state: "drained", drainReceipt: { ...owner, evidence: "not_started" } });
        expect(entry?.admissionReceipt).toBeUndefined();
      } finally {
        physicalOnly.close();
      }
      await f.close();
      backend.close();
      backend = createAgentReviewExecutor(options);
      expect(backend.recoverOperatorUnknown(owner.attemptId, "f".repeat(64), owner.environmentId)).toBeNull();
      expect(backend.recoverOperatorUnknown(owner.attemptId, owner.descriptorDigest, "other")).toBeNull();
      expect(
        backend.recoverOperatorUnknown(legacy.attemptId, legacy.descriptorDigest, legacy.environmentId),
      ).toBeNull();
      const other = createAgentReviewExecutor({ ...options, agentId: "other" });
      try {
        expect(other.recoverOperatorUnknown(owner.attemptId, owner.descriptorDigest, owner.environmentId)).toBeNull();
      } finally {
        other.close();
      }
      const recovered = await restart(f, { ...backend, capabilities });
      try {
        expect(recovered.resident.options.agentIncarnation).toBe("boot-2");
        const identities = [owner, legacy].map(({ attemptId, descriptorDigest }) => ({ attemptId, descriptorDigest }));
        recovered.peer.send({
          version: 1,
          type: "reconcile",
          attempts: identities,
          admissionFence: true,
          operatorRequeue: true,
        });
        const entries = (await recovered.peer.next("reconcile_ack")).attempts;
        expect(entries[0]).toMatchObject({
          state: "drained",
          resultDigest: null,
          drainReceipt: { ...owner, evidence: "not_started" },
          admissionReceipt: { ...owner, decision: "never_admit", closedNoResult: true },
        });
        expect(entries[1]).toMatchObject({
          state: "drained",
          resultDigest: null,
          drainReceipt: { evidence: "not_started" },
        });
        expect(entries[1]?.admissionReceipt).toBeUndefined();
        const missing = { ...owner, attemptId: "never-created" };
        recovered.peer.send({ version: 1, type: "operator_cancel_unknown", ...missing });
        expect(await recovered.peer.next("cancel_unknown_ack")).toMatchObject({ ...missing, drainReceipt: null });
        expect(
          backend.recoverOperatorUnknown(missing.attemptId, missing.descriptorDigest, missing.environmentId),
        ).toBeNull();
      } finally {
        await recovered.close();
      }
    } finally {
      backend.close();
      lock();
    }
  },
  15000,
);

test("operator requeue receipt is emitted only to explicitly opted-in controllers", async () => {
  const f = await fixture(
    async () => {
      throw new Error("must not execute");
    },
    { capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1"] },
  );
  const d = descriptor();
  const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    startPreparedAttempt(journal, d, 1, "agent-1");
    journal.requestOperatorRequeue(d.attemptId, identity.descriptorDigest, "agent-1");
    journal.markDrained(
      d.attemptId,
      identity.descriptorDigest,
      { waitpidEchild: true, outputEof: true },
      {
        ...identity,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
        evidence: "supervisor_drained",
      },
      true,
    );
    f.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true });
    expect((await f.peer.next("reconcile_ack")).attempts[0]?.admissionReceipt?.closedNoResult).toBe(false);
    f.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true, operatorRequeue: true });
    expect((await f.peer.next("reconcile_ack")).attempts[0]?.admissionReceipt?.closedNoResult).toBe(true);
  } finally {
    journal.close();
  }
});

test("operator stop after admission closes positively not-started execution", async () => {
  const f = await fixture(
    async ({ signal }) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { result: null, drainProof: { notStarted: true } };
    },
    { capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1"] },
  );
  const d = descriptor();
  const identity = await prepared(f.peer, d);
  f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
  await f.peer.next("start_ack");
  f.peer.send({ version: 1, type: "cancel", ...identity, reason: "operator_requeue" });
  await f.peer.next("cancel_ack");
  await f.peer.next("cancel_ack");
  f.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true, operatorRequeue: true });
  expect((await f.peer.next("reconcile_ack")).attempts[0]).toMatchObject({
    state: "drained",
    resultDigest: null,
    drainReceipt: { evidence: "not_started", agentId: "agent-1", agentIncarnation: "boot-1" },
    admissionReceipt: { decision: "admitted", closedNoResult: true },
  });
});

test.skipIf(process.platform !== "linux")(
  "restart closes stopped queued preparation only with intact original native fence",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    for (const mode of [
      "intact",
      "native-committed",
      "journal-fenced",
      "partial",
      "wrong-marker",
      "no-intent",
    ] as const) {
      const f = await fixture(async () => {
        throw new Error("unused");
      });
      const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
      const options = {
        runtimeRoot: f.runtimeRoot,
        agentId: "agent-1",
        agentDir: join(f.root, "provider"),
        lockFd: lock.fd,
      };
      let backend = createAgentReviewExecutor(options);
      const d = descriptor();
      const key = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
      const owner = {
        ...key,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
      };
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      try {
        journal.prepare(d, 1, "agent-1");
        if (mode === "no-intent") journal.cancel(d.attemptId, key.descriptorDigest);
        else journal.requestOperatorRequeue(d.attemptId, key.descriptorDigest, "agent-1");
        if (mode === "wrong-marker")
          db.query("UPDATE agent_queued_preparations SET agent_id='other' WHERE attempt_id=?").run(d.attemptId);
        if (mode === "native-committed" || mode === "journal-fenced" || mode === "partial")
          expect(backend.cancelUnknown(owner)).not.toBeNull();
        if (mode === "journal-fenced")
          expect(journal.fenceStoppedQueuedAdmission({ ...owner, evidence: "not_started" })).toBe(true);
        if (mode === "partial")
          ledger.query("DELETE FROM agent_execution_no_start_fences WHERE attempt_id=?").run(d.attemptId);
        await f.close();
        backend.close();
        backend = createAgentReviewExecutor(options);
        const recovered = await restart(f, {
          ...backend,
          capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1"],
        });
        try {
          recovered.peer.send({
            version: 1,
            type: "reconcile",
            attempts: [key],
            admissionFence: true,
            operatorRequeue: true,
          });
          const entry = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
          if (mode === "intact" || mode === "native-committed" || mode === "journal-fenced") {
            expect(entry).toMatchObject({
              state: "drained",
              drainReceipt: { ...owner, evidence: "not_started" },
              admissionReceipt: { ...owner, decision: "never_admit", closedNoResult: true },
            });
            expect(journal.isPreparationQueued(d.attemptId, key.descriptorDigest, "agent-1")).toBe(false);
          } else {
            expect(entry.admissionReceipt?.closedNoResult).not.toBe(true);
            if (mode === "partial") {
              expect(journal.isPreparationQueued(d.attemptId, key.descriptorDigest, "agent-1")).toBe(true);
              expect(
                ledger.query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?").get(d.attemptId),
              ).toBeNull();
            }
          }
        } finally {
          await recovered.close();
        }
      } finally {
        journal.close();
        db.close();
        ledger.close();
        backend.close();
        lock();
      }
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "delayed operator stop revalidates original queued fence after restart",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    for (const mode of ["intact", "missing-native", "wrong-owner", "missing-marker", "conflicting-receipt"] as const) {
      const f = await fixture(async () => {
        throw new Error("unused");
      });
      const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
      const options = {
        runtimeRoot: f.runtimeRoot,
        agentId: "agent-1",
        agentDir: join(f.root, "provider"),
        lockFd: lock.fd,
      };
      let backend = createAgentReviewExecutor(options);
      const d = descriptor();
      const key = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
      const owner = {
        ...key,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
      };
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      try {
        journal.prepare(d, 1, "agent-1");
        await f.close();
        backend.close();
        backend = createAgentReviewExecutor(options);
        const recovered = await restart(f, {
          ...backend,
          capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1"],
        });
        try {
          recovered.peer.send({
            version: 1,
            type: "reconcile",
            attempts: [key],
            admissionFence: true,
            operatorRequeue: true,
          });
          const before = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
          expect(before).toMatchObject({ state: "drained", drainReceipt: { ...owner, evidence: "not_started" } });
          expect(before.admissionReceipt).toBeUndefined();
          expect(journal.isPreparationQueued(d.attemptId, key.descriptorDigest, "agent-1")).toBe(true);
          if (mode === "missing-native")
            ledger.query("DELETE FROM agent_execution_no_start_fences WHERE attempt_id=?").run(d.attemptId);
          if (mode === "wrong-owner")
            ledger
              .query("UPDATE agent_execution_owners SET agent_incarnation='other' WHERE attempt_id=?")
              .run(d.attemptId);
          if (mode === "missing-marker")
            db.query("DELETE FROM agent_queued_preparations WHERE attempt_id=?").run(d.attemptId);
          if (mode === "conflicting-receipt")
            db.query("UPDATE agent_drain_receipts SET receipt_json=? WHERE attempt_id=?").run(
              JSON.stringify({ ...owner, agentId: "other", evidence: "not_started" }),
              d.attemptId,
            );
          recovered.peer.send({ version: 1, type: "cancel", ...key, reason: "operator_requeue" });
          await recovered.peer.next("cancel_ack");
          recovered.peer.send({
            version: 1,
            type: "reconcile",
            attempts: [key],
            admissionFence: true,
            operatorRequeue: true,
          });
          const after = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
          if (mode === "intact") {
            expect(after.admissionReceipt).toMatchObject({ ...owner, decision: "never_admit", closedNoResult: true });
            expect(journal.isPreparationQueued(d.attemptId, key.descriptorDigest, "agent-1")).toBe(false);
          } else expect(after.admissionReceipt?.closedNoResult).not.toBe(true);
        } finally {
          await recovered.close();
        }
      } finally {
        journal.close();
        db.close();
        ledger.close();
        backend.close();
        lock();
      }
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "restarted executor closes only exact stopped native preparations",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    for (const mode of [
      "intent-before",
      "intent-after",
      "interrupted-fence",
      "open-native",
      "wrong-owner",
      "missing-native",
      "same-incarnation",
      "admitted",
      "retained-result",
    ] as const) {
      const f = await fixture(async () => {
        throw new Error("must not relaunch");
      });
      const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
      // The stand-in names other commits, so a supervised command runs and the preparation is rejected.
      const { executor } = await localSource(f.root);
      const options = {
        runtimeRoot: f.runtimeRoot,
        agentId: "agent-1",
        agentDir: join(f.root, "provider"),
        lockFd: lock.fd,
        ...executor,
      };
      let backend = createAgentReviewExecutor(options);
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      const d = descriptor();
      const key = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
      try {
        journal.prepare(d, 1, "agent-1");
        journal.enterPreparation(d.attemptId, key.descriptorDigest, "agent-1");
        await expect(backend.prepareDirectSource(d, new AbortController().signal)).rejects.toThrow(
          "metadata does not match",
        );
        expect(backend.recoverDrainProof(journal.get(d.attemptId)!)).toMatchObject({ evidence: "supervisor_drained" });
        if (mode === "admitted") journal.start(d, 1, Date.now(), "agent-1");
        if (mode === "retained-result") {
          journal.start(d, 1, Date.now(), "agent-1");
          journal.recordResult({
            version: 1,
            type: "result",
            ...key,
            agentIncarnation: d.agentIncarnation,
            result: failedResult,
            resultDigest: reviewAgentResultDigest(failedResult),
          });
        }
        if (mode !== "intent-after") journal.requestOperatorRequeue(d.attemptId, key.descriptorDigest, "agent-1");
        if (mode === "interrupted-fence")
          expect(journal.fenceAdmission(d.attemptId, key.descriptorDigest, "agent-1")).toBe(true);
        await f.close();
        backend.close();
        if (mode === "open-native")
          ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES ('open',?,'OPEN')").run(d.attemptId);
        if (mode === "wrong-owner")
          ledger
            .query("UPDATE agent_execution_owners SET agent_incarnation='other' WHERE attempt_id=?")
            .run(d.attemptId);
        if (mode === "missing-native")
          ledger.query("DELETE FROM controller_worktree_executions_v1 WHERE attempt_id=?").run(d.attemptId);
        backend = createAgentReviewExecutor(options);
        const recovered = await restart(f, {
          ...backend,
          ...(mode === "same-incarnation" ? { agentIncarnation: "boot-1" } : {}),
          capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1"],
        });
        try {
          if (mode === "intent-after") {
            recovered.peer.send({ version: 1, type: "cancel", ...key, reason: "operator_requeue" });
            await recovered.peer.next("cancel_ack");
          }
          recovered.peer.send({
            version: 1,
            type: "reconcile",
            attempts: [key],
            admissionFence: true,
            operatorRequeue: true,
          });
          const entry = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
          if (["intent-before", "intent-after", "interrupted-fence"].includes(mode)) {
            expect(entry).toMatchObject({
              state: "drained",
              resultDigest: null,
              admissionReceipt: { decision: "never_admit", closedNoResult: true },
              drainReceipt: { evidence: "supervisor_drained", agentIncarnation: "boot-1" },
            });
            expect(() =>
              journal.recordResult({
                version: 1,
                type: "result",
                ...key,
                agentIncarnation: d.agentIncarnation,
                result: failedResult,
                resultDigest: reviewAgentResultDigest(failedResult),
              }),
            ).toThrow();
            expect(journal.start(d, 1, Date.now(), "agent-1").replayed).toBe(true);
            await expect(backend.prepareDirectSource(d, new AbortController().signal)).rejects.toThrow(
              "Execution launch admission is closed",
            );
          } else expect(entry.admissionReceipt?.closedNoResult).not.toBe(true);
        } finally {
          await recovered.close();
        }
      } finally {
        journal.close();
        ledger.close();
        backend.close();
        lock();
      }
    }
  },
  30_000,
);

test("restart preserves unresolved open admission with not-started drain and operator intent", async () => {
  const f = await fixture(
    async () => {
      throw new Error("must not execute");
    },
    { capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1", "terminal-unknown-v1"] },
  );
  const d = descriptor();
  const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    journal.prepare(d, 1, "agent-1");
    journal.requestOperatorRequeue(d.attemptId, identity.descriptorDigest, "agent-1");
    journal.markDrained(
      d.attemptId,
      identity.descriptorDigest,
      { notStarted: true },
      {
        ...identity,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
        evidence: "not_started",
      },
    );
  } finally {
    journal.close();
  }
  await f.close();
  const recovered = await restart(f);
  try {
    recovered.peer.send({
      version: 1,
      type: "reconcile",
      attempts: [identity],
      admissionFence: true,
      operatorRequeue: true,
      terminalUnknown: true,
    });
    const entry = (await recovered.peer.next("reconcile_ack")).attempts[0];
    expect(entry).toMatchObject({ state: "drained", resultDigest: null, drainReceipt: { evidence: "not_started" } });
    expect(entry?.admissionReceipt).toBeUndefined();
  } finally {
    await recovered.close();
  }
});

test("restart closes an already drained not-started operator stop but preserves retained results", async () => {
  const f = await fixture(
    async () => {
      throw new Error("must not execute");
    },
    { capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1", "terminal-unknown-v1"] },
  );
  const d = descriptor();
  const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const resultDescriptor = { ...d, attemptId: "claim-2" };
  const resultIdentity = {
    attemptId: resultDescriptor.attemptId,
    descriptorDigest: reviewAttemptDescriptorDigest(resultDescriptor),
  };
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    for (const [item, id, result] of [
      [d, identity, false],
      [resultDescriptor, resultIdentity, true],
    ] as const) {
      startPreparedAttempt(journal, item, 1, "agent-1");
      if (result)
        journal.recordResult({
          version: 1,
          type: "result",
          ...id,
          agentIncarnation: item.agentIncarnation,
          result: failedResult,
          resultDigest: reviewAgentResultDigest(failedResult),
        });
      journal.markDrained(
        item.attemptId,
        id.descriptorDigest,
        { notStarted: true },
        {
          ...id,
          environmentId: item.environmentId,
          agentId: "agent-1",
          agentIncarnation: item.agentIncarnation,
          evidence: "not_started",
        },
      );
      journal.requestOperatorRequeue(item.attemptId, id.descriptorDigest, "agent-1");
    }
  } finally {
    journal.close();
  }
  await f.close();
  const recovered = await restart(f);
  try {
    recovered.peer.send({
      version: 1,
      type: "reconcile",
      attempts: [identity, resultIdentity],
      admissionFence: true,
      operatorRequeue: true,
      terminalUnknown: true,
    });
    const entries = (await recovered.peer.next("reconcile_ack")).attempts;
    expect(entries[0]).toMatchObject({
      state: "drained",
      resultDigest: null,
      drainReceipt: { evidence: "not_started" },
      admissionReceipt: { decision: "admitted", closedNoResult: true },
    });
    expect(entries[1]).toMatchObject({
      state: "drained",
      resultDigest: reviewAgentResultDigest(failedResult),
      drainReceipt: { evidence: "not_started" },
      admissionReceipt: { decision: "admitted", closedNoResult: false },
    });
    expect(recovered.peer.messages.some((message) => message.type === "result")).toBe(false);
  } finally {
    await recovered.close();
  }
});

for (const committed of [false, true]) {
  test(`restart after physical drain replays only committed operator disposition: ${committed}`, async () => {
    let finished!: () => void;
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const f = await fixture(
      async ({ signal, retainOperatorStopped }) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        if (committed) retainOperatorStopped!({ waitpidEchild: true, outputEof: true });
        finished();
        throw new Error("Simulated producer interruption after native drain");
      },
      { capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1", "terminal-unknown-v1"] },
    );
    const d = descriptor();
    const identity = await prepared(f.peer, d);
    f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
    await f.peer.next("start_ack");
    f.peer.send({ version: 1, type: "cancel", ...identity, reason: "operator_requeue" });
    await f.peer.next("cancel_ack");
    await done;
    await f.close();
    const recovered = await restart(f, { recoverDrainProof: (attempt) => drainReceipt(attempt) });
    try {
      recovered.peer.send({
        version: 1,
        type: "reconcile",
        attempts: [identity],
        admissionFence: true,
        operatorRequeue: true,
      });
      const entry = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
      expect(entry.state).toBe("drained");
      expect(entry.resultDigest).toBeNull();
      expect(entry.admissionReceipt?.closedNoResult).toBe(committed);
      expect(entry.drainReceipt?.agentIncarnation).toBe("boot-1");
      expect(entry.terminalUnknown).toBeUndefined();
      recovered.peer.send({
        version: 1,
        type: "reconcile",
        attempts: [identity],
        admissionFence: true,
        operatorRequeue: true,
        terminalUnknown: true,
      });
      const terminal = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
      expect(terminal.terminalUnknown).toBe(committed ? undefined : true);
      expect(terminal.admissionReceipt?.closedNoResult).toBe(committed);
      if (!committed) {
        const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
        try {
          expect(() =>
            journal.recordResult({
              version: 1,
              type: "result",
              ...identity,
              agentIncarnation: d.agentIncarnation,
              result: failedResult,
              resultDigest: reviewAgentResultDigest(failedResult),
            }),
          ).toThrow("terminal unknown fence");
        } finally {
          journal.close();
        }
      }
    } finally {
      await recovered.close();
    }
    if (!committed) {
      const again = await restart(f, { agentIncarnation: "boot-3", recoverDrainProof: () => null });
      try {
        again.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
        expect((await again.peer.next("reconcile_ack")).attempts[0]?.terminalUnknown).toBeUndefined();
        again.peer.send({ version: 1, type: "reconcile", attempts: [identity], terminalUnknown: true });
        const replay = (await again.peer.next("reconcile_ack")).attempts[0]!;
        expect(replay.terminalUnknown).toBe(true);
        expect(replay.drainReceipt?.agentIncarnation).toBe("boot-1");
      } finally {
        await again.close();
      }
    }
  });
}

test("conflicting operator cancellation cannot poison another descriptor's active lane", async () => {
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = await fixture(
    async () => {
      throw new Error("not used");
    },
    {
      capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1"],
      prepareDirectSource: async () => {
        entered();
        await blocked;
      },
    },
  );
  try {
    const d = descriptor();
    const identity = sendPrepare(f.peer, d);
    await started;
    const closed = new Promise<void>((resolve) => f.peer.socket.once("close", () => resolve()));
    f.peer.send({
      version: 1,
      type: "cancel",
      ...identity,
      descriptorDigest: "f".repeat(64),
      reason: "operator_requeue",
    });
    await closed;
    expect((f.resident as unknown as { stoppedPendingLanes: Set<string> }).stoppedPendingLanes.has(d.attemptId)).toBe(
      false,
    );
  } finally {
    release();
  }
});

test("resident without operator capability rejects unnegotiated requeue opt-in", async () => {
  const f = await fixture(
    async () => {
      throw new Error("must not execute");
    },
    { capabilities: ["ready", "admission-fence-v1"] },
  );
  const closed = new Promise<void>((resolve) => f.peer.socket.once("close", () => resolve()));
  f.peer.send({ version: 1, type: "reconcile", attempts: [], admissionFence: true, operatorRequeue: true });
  await closed;
  expect(f.peer.received.some((message) => message.type === "reconcile_ack")).toBe(false);
});

test("selective terminal unknown probe isolates a live sibling and retained result from another revision", async () => {
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let aborted = false;
  const f = await fixture(
    async ({ signal }) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      await completed;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    {
      capabilities: ["ready", "admission-fence-v1", "terminal-unknown-v1"],
      recoverDrainProof: (attempt) => drainReceipt(attempt),
    },
  );
  const checked = {
    ...atCommits(descriptor(), "1".repeat(40), descriptor().baseSha),
    attemptId: "checked-a",
    jobId: "job-a",
    agentIncarnation: "boot-old",
  };
  const retained = { ...descriptor(), attemptId: "retained-c", jobId: "job-c", agentIncarnation: "boot-old" };
  const live = {
    ...atCommits(descriptor(), "2".repeat(40), descriptor().baseSha),
    attemptId: "live-b",
    jobId: "job-b",
  };
  const identity = (d: ReviewAttemptDescriptor) => ({
    attemptId: d.attemptId,
    descriptorDigest: reviewAttemptDescriptorDigest(d),
  });
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    for (const d of [checked, retained]) {
      const attempt = startPreparedAttempt(journal, d, 1, "agent-1").attempt;
      journal.markDrained(
        d.attemptId,
        identity(d).descriptorDigest,
        { waitpidEchild: true, outputEof: true },
        drainReceipt(attempt),
      );
    }
    journal.recordResult({
      version: 1,
      type: "result",
      ...identity(retained),
      agentIncarnation: retained.agentIncarnation,
      result: failedResult,
      resultDigest: reviewAgentResultDigest(failedResult),
    });
    const liveId = await prepared(f.peer, live);
    f.peer.send({ version: 1, type: "direct_start", descriptor: live, descriptorDigest: liveId.descriptorDigest });
    await f.peer.next("start_ack");
    f.peer.send({ version: 1, type: "reconcile", attempts: [identity(checked), identity(retained), liveId] });
    await f.peer.next("reconcile_ack");
    expect((await f.peer.next("result")).attemptId).toBe(retained.attemptId);
    const before = f.peer.received.length;
    f.peer.send({
      version: 1,
      type: "reconcile",
      attempts: [identity(checked)],
      admissionFence: true,
      terminalUnknown: true,
    });
    const probe = await f.peer.next("reconcile_ack");
    expect(probe.attempts).toHaveLength(1);
    expect(probe.attempts[0]).toMatchObject({
      ...identity(checked),
      terminalUnknown: true,
      drainReceipt: { agentIncarnation: "boot-old", evidence: "supervisor_drained" },
    });
    f.peer.send({ version: 1, type: "reconcile", attempts: [identity(checked)], terminalUnknown: true });
    await f.peer.next("reconcile_ack");
    expect(f.peer.received.slice(before).filter((message) => message.type === "result")).toHaveLength(0);
    expect(aborted).toBe(false);
    expect(journal.get(live.attemptId)?.state).toBe("running");
    expect(journal.get(retained.attemptId)?.resultDigest).toBe(reviewAgentResultDigest(failedResult));
    f.peer.send({ version: 1, type: "reconcile", attempts: [identity(checked)] });
    const full = await f.peer.next("reconcile_ack");
    expect(full.attempts).toContainEqual(expect.objectContaining({ ...liveId, state: "cancelling" }));
    expect((await f.peer.next("result")).attemptId).toBe(retained.attemptId);
    expect(aborted).toBe(true);
  } finally {
    finish();
    journal.close();
  }
});

test("unsupported terminal unknown probe cannot cancel an omitted live attempt", async () => {
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let aborted = false;
  const f = await fixture(async ({ signal }) => {
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    await completed;
    return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
  });
  try {
    const d = descriptor();
    const id = await prepared(f.peer, d);
    f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await f.peer.next("start_ack");
    const closed = new Promise<void>((resolve) => f.peer.socket.once("close", () => resolve()));
    f.peer.send({ version: 1, type: "reconcile", attempts: [], terminalUnknown: true });
    await closed;
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      expect(journal.get(d.attemptId)?.state).toBe("running");
    } finally {
      journal.close();
    }
    expect(aborted).toBe(false);
  } finally {
    finish();
  }
});

test("a drained but still executing producer can retain its late result before terminal proof", async () => {
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = await fixture(
    async () => {
      await completed;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { capabilities: ["ready", "terminal-unknown-v1"] },
  );
  const d = descriptor();
  try {
    const identity = await prepared(f.peer, d);
    f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
    await f.peer.next("start_ack");
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      const attempt = journal.get(d.attemptId)!;
      journal.markDrained(
        d.attemptId,
        identity.descriptorDigest,
        { waitpidEchild: true, outputEof: true },
        drainReceipt(attempt),
      );
    } finally {
      journal.close();
    }
    f.peer.send({ version: 1, type: "reconcile", attempts: [identity], terminalUnknown: true });
    expect((await f.peer.next("reconcile_ack")).attempts[0]?.terminalUnknown).toBeUndefined();
    finish();
    expect((await f.peer.next("result")).result).toEqual(failedResult);
    f.peer.send({ version: 1, type: "reconcile", attempts: [identity], terminalUnknown: true });
    const entry = (await f.peer.next("reconcile_ack")).attempts[0]!;
    expect(entry.resultDigest).toBe(reviewAgentResultDigest(failedResult));
    expect(entry.terminalUnknown).toBeUndefined();
  } finally {
    finish();
  }
});

test("a completed result wins over an operator requeue cancellation", async () => {
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = await fixture(
    async () => {
      await completed;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1"] },
  );
  const d = descriptor();
  const identity = await prepared(f.peer, d);
  f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
  await f.peer.next("start_ack");
  f.peer.send({ version: 1, type: "cancel", ...identity, reason: "operator_requeue" });
  await f.peer.next("cancel_ack");
  finish();
  expect((await f.peer.next("result")).result).toEqual(failedResult);
  f.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true, operatorRequeue: true });
  const snapshot = await f.peer.next("reconcile_ack");
  expect(snapshot.attempts[0]?.resultDigest).toBe(reviewAgentResultDigest(failedResult));
  expect(snapshot.attempts[0]?.admissionReceipt?.closedNoResult).toBe(false);
});

for (const notStarted of [false, true]) {
  test(`live drain receipt survives completion and exact start/cancel ACK replay, not started=${notStarted}`, async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let executions = 0;
    const f = await fixture(async () => {
      executions++;
      await finished;
      return {
        result: failedResult,
        drainProof: notStarted ? { notStarted: true } : { waitpidEchild: true, outputEof: true },
      };
    });
    const d = descriptor();
    const identity = await prepared(f.peer, d);
    const start = {
      version: 1 as const,
      type: "direct_start" as const,
      descriptor: d,
      descriptorDigest: identity.descriptorDigest,
    };
    try {
      f.peer.send(start);
      expect(await f.peer.next("start_ack")).not.toHaveProperty("drainReceipt");
      f.peer.send({ version: 1, type: "cancel", ...identity, reason: "reconcile" });
      expect(await f.peer.next("cancel_ack")).toMatchObject({ state: "cancelling" });
      finish();
      await f.peer.next("result");
      const drained = await f.peer.next("cancel_ack");
      const expected = {
        ...identity,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
        evidence: notStarted ? "not_started" : "supervisor_drained",
      };
      expect(drained).toMatchObject({ state: "drained", drainReceipt: expected });
      f.peer.send(start);
      expect(await f.peer.next("start_ack")).toMatchObject({ state: "drained", drainReceipt: expected });
      f.peer.send({ version: 1, type: "cancel", ...identity, reason: "reconcile" });
      expect(await f.peer.next("cancel_ack")).toEqual(drained);
      expect(executions).toBe(1);
    } finally {
      finish();
    }
  });
}

for (const rejectDiagnosticWrite of [false, true]) {
  test(`a local preparation failure remains private and drains independently of diagnostic persistence (${rejectDiagnosticWrite})`, async () => {
    const rawError = "quarantined test message: private path and Git stderr";
    let preparationCalls = 0;
    const f = await fixture(
      async () => {
        throw new Error("Failed preparation must not launch review");
      },
      {
        prepareDirectSource: async () => {
          preparationCalls++;
          throw new ReviewSourceFetchError("unreadable", rawError);
        },
        recoverDrainProof: (attempt) => drainReceipt(attempt, "not_started"),
      },
    );
    const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
    try {
      if (rejectDiagnosticWrite)
        db.exec(`CREATE TRIGGER reject_diagnostic BEFORE INSERT ON agent_source_failures
        BEGIN SELECT RAISE(ABORT, 'diagnostic unavailable'); END`);
      const d = descriptor();
      const identity = sendPrepare(f.peer, d);
      expect(await f.peer.next("cancel_ack")).toMatchObject({ ...identity, state: "cancelling" });
      expect(await f.peer.next("cancel_ack")).toMatchObject({
        ...identity,
        state: "drained",
        drainReceipt: { evidence: "not_started" },
      });
      sendPrepare(f.peer, d);
      expect(await f.peer.next("cancel_ack")).toMatchObject({ ...identity, state: "drained" });
      expect(preparationCalls).toBe(1);
      const rows = db.query("SELECT * FROM agent_source_failures").all();
      expect(rows).toEqual(
        rejectDiagnosticWrite
          ? []
          : [
              {
                attempt_id: identity.attemptId,
                descriptor_digest: identity.descriptorDigest,
                failure: "unreadable",
                observed_at_ms: expect.any(Number),
              },
            ],
      );
      f.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      const entry = (await f.peer.next("reconcile_ack")).attempts[0]!;
      expect(entry.state).toBe("drained");
      expect(entry.sourceFailure).toBe(rejectDiagnosticWrite ? undefined : "unreadable");
      expect(JSON.stringify(f.peer.received)).not.toContain(rawError);
    } finally {
      db.close();
    }
  });
}

test("preparing reserves once and only its first exact start launches", async () => {
  const { runtimeRoot } = await fixture(async () => ({ result: failedResult, drainProof: { notStarted: true } }));
  const journal = new ReviewAgentJournal(join(runtimeRoot, "attempts.sqlite"));
  try {
    const d = descriptor();
    expect(journal.prepare(d, 1, "agent-1").attempt.state).toBe("preparing");
    expect(journal.prepare(d, 1, "agent-1").replayed).toBe(true);
    expect(journal.occupied(d.environmentId)).toBe(1);
    // Preparation is bounded by the host total, independently of the single execution lane.
    const prepared = [d, { ...d, attemptId: "second" }, { ...d, attemptId: "third" }, { ...d, attemptId: "fourth" }];
    for (const item of prepared.slice(1)) expect(journal.prepare(item, 1, "agent-1").replayed).toBe(false);
    expect(() => journal.prepare({ ...d, attemptId: "fifth" }, 1, "agent-1")).toThrow("capacity exhausted");
    expect(() => journal.start(d, 1, Date.now(), "agent-1")).toThrow("has not entered its owner");
    for (const item of prepared)
      journal.enterPreparation(item.attemptId, reviewAttemptDescriptorDigest(item), "agent-1");
    expect(journal.start(d, 1, Date.now(), "agent-1").replayed).toBe(false);
    expect(journal.start(d, 1, Date.now(), "agent-1").replayed).toBe(true);
    expect(journal.get(d.attemptId)?.state).toBe("running");
    expect(() => journal.start(prepared[1]!, 1, Date.now(), "agent-1")).toThrow("free lane");
  } finally {
    journal.close();
  }
});

test("cancellation bypasses a blocked preparation and never authorizes compute", async () => {
  let calls = 0;
  const { runtimeRoot, peer } = await fixture(
    async () => {
      calls++;
      return { result: failedResult, drainProof: { notStarted: true } };
    },
    {
      prepareDirectSource: async (_descriptor, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
        ),
      recoverDrainProof: (attempt) => drainReceipt(attempt, "not_started"),
    },
  );
  const d = descriptor();
  const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  peer.send({ version: 1, type: "direct_prepare", descriptor: d, descriptorDigest: identity.descriptorDigest });
  // Reconciliation is control traffic too, so it proves preparation reached the durable ledger.
  let preparing = false;
  for (let index = 0; index < 10 && !preparing; index++) {
    peer.send({ version: 1, type: "reconcile", attempts: [identity] });
    preparing = (await peer.next("reconcile_ack")).attempts[0]?.state === "preparing";
  }
  expect(preparing).toBe(true);
  peer.send({ version: 1, type: "cancel", ...identity, reason: "stop" });
  expect((await peer.next("cancel_ack")).state).toBe("cancelling");
  expect((await peer.next("cancel_ack")).state).toBe("cancelling");
  expect((await peer.next("cancel_ack")).state).toBe("drained");
  expect(peer.socket.destroyed).toBe(false);
  const journal = new ReviewAgentJournal(join(runtimeRoot, "attempts.sqlite"));
  expect(journal.get(d.attemptId)?.state).toBe("drained");
  journal.close();
  expect(calls).toBe(0);
});

test.skipIf(process.platform !== "linux")(
  "cancel-unknown durably fences pre-send crashes, retries and late frames",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Unexpected execution");
    });
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
    };
    let backend = createAgentReviewExecutor(options);
    Object.assign(f.resident.options, backend);
    const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
    const journalDb = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    const d = descriptor();
    const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
    const cancelIdentity = {
      ...identity,
      environmentId: d.environmentId,
      agentId: "agent-1",
      agentIncarnation: d.agentIncarnation,
    };
    const command = { version: 1 as const, type: "cancel_unknown" as const, ...cancelIdentity };
    const receipt = { ...cancelIdentity, evidence: "not_started" as const };
    const peer = async () => {
      const p = new Peer(f.resident.socketPath);
      await p.next("hello");
      return p;
    };
    const closed = async (p: Peer) => {
      if (!p.socket.destroyed) await new Promise<void>((resolve) => p.socket.once("close", resolve));
    };
    try {
      // An ordinary absent journal or generic cancel is not positive proof.
      f.peer.send({ version: 1, type: "cancel", ...identity, reason: "reconcile" });
      expect(await f.peer.next("cancel_ack")).toMatchObject({ state: "unresolved" });
      expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toEqual([]);
      expect(journal.reconcile([identity]).attempts[0]?.state).toBe("unknown");
      ledger.exec(`CREATE TRIGGER reject_unknown BEFORE INSERT ON agent_execution_no_start_fences
      BEGIN SELECT RAISE(ABORT, 'native fence rejected'); END`);
      f.peer.send(command);
      await closed(f.peer);
      expect(journal.reconcile([identity]).attempts[0]?.state).toBe("unknown");
      expect(ledger.query("SELECT * FROM agent_execution_owners").all()).toEqual([]);
      ledger.exec("DROP TRIGGER reject_unknown");
      // Native commit can survive a journal write failure. Retry must complete, not infer absence.
      journalDb.exec(`CREATE TRIGGER reject_unknown BEFORE INSERT ON agent_unknown_fences
      BEGIN SELECT RAISE(ABORT, 'journal fence rejected'); END`);
      const failed = await peer();
      failed.send(command);
      await closed(failed);
      expect(journal.reconcile([identity]).attempts[0]?.state).toBe("unknown");
      expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toHaveLength(1);
      journalDb.exec("DROP TRIGGER reject_unknown");
      const retry = await peer();
      retry.send(command);
      expect((await retry.next("cancel_unknown_ack")).drainReceipt).toEqual(receipt);
      retry.socket.destroy(); // ACK lost to controller: reconnect exact replay is idempotent.
      const replay = await peer();
      replay.send(command);
      expect((await replay.next("cancel_unknown_ack")).drainReceipt).toEqual(receipt);
      expect(journal.get(d.attemptId)).toBeNull();
      expect(journal.reconcile([identity]).attempts[0]?.drainReceipt).toEqual(receipt);
      for (const change of [
        { agentId: "other" },
        { environmentId: "other" },
        { agentIncarnation: "boot-other" },
        { descriptorDigest: "f".repeat(64) },
      ]) {
        const mismatch = await peer();
        mismatch.send({ ...command, ...change });
        await closed(mismatch);
        expect(journal.reconcile([identity]).attempts[0]?.drainReceipt).toEqual(receipt);
      }
      for (const type of ["direct_prepare", "direct_start"] as const) {
        const late = await peer();
        late.send({ version: 1, type, descriptor: d, descriptorDigest: identity.descriptorDigest });
        await closed(late);
        expect(journal.get(d.attemptId)).toBeNull();
      }
      expect(() => journal.prepare(d, 1, "agent-1")).toThrow("permanently closed");
      expect(() =>
        journal.start({ ...d, admittedContext: "different", contextDigest: sha256Hex("different") }, 1),
      ).toThrow("permanently closed");
      await f.close();
      backend.close();
      backend = createAgentReviewExecutor(options);
      const recovered = await restart(f, { ...backend });
      recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await recovered.peer.next("reconcile_ack")).attempts[0]?.drainReceipt).toEqual(receipt);
      expect(backend.cancelUnknown(cancelIdentity)).toEqual(receipt);
      for (const type of ["direct_prepare", "direct_start"] as const) {
        const late = new Peer(recovered.resident.socketPath);
        await late.next("hello");
        late.send({ version: 1, type, descriptor: d, descriptorDigest: identity.descriptorDigest });
        await closed(late);
      }
      const relabeled = { ...d, agentIncarnation: "boot-2" };
      const late = new Peer(recovered.resident.socketPath);
      await late.next("hello");
      late.send({
        version: 1,
        type: "direct_prepare",
        descriptor: relabeled,
        descriptorDigest: reviewAttemptDescriptorDigest(relabeled),
      });
      await closed(late);
      expect(journal.reconcile([identity]).attempts[0]?.drainReceipt).toEqual(receipt);
      await expect(backend.prepareDirectSource(d, new AbortController().signal)).rejects.toThrow(
        "launch admission is closed",
      );
      await expect(backend.execute({ descriptor: d, signal: new AbortController().signal })).rejects.toThrow(
        "launch admission is closed",
      );
      expect(ledger.query("SELECT * FROM controller_worktree_executions_v1").all()).toEqual([]);
      const known = { ...d, attemptId: "known-native" };
      await claimNativeOwner(backend)(known, new AbortController().signal);
      const knownIdentity = {
        ...cancelIdentity,
        attemptId: known.attemptId,
        descriptorDigest: reviewAttemptDescriptorDigest(known),
      };
      expect(backend.cancelUnknown(knownIdentity)).toBeNull();
      ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES ('orphan-native','orphan','DRAINED')").run();
      expect(backend.cancelUnknown({ ...cancelIdentity, attemptId: "orphan" })).toBeNull();
      expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toHaveLength(1);
      await recovered.close();
    } finally {
      await f.close();
      journal.close();
      journalDb.close();
      ledger.close();
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "cold preparation cancellation durably fences original launch admission",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Must use real executor");
    });
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
    };
    let backend = createAgentReviewExecutor(options);
    Object.assign(f.resident.options, backend, { prepareDirectSource: claimNativeOwner(backend) });
    try {
      const d = descriptor();
      const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
      f.peer.send({ version: 1, type: "direct_prepare", descriptor: d, descriptorDigest: identity.descriptorDigest });
      expect(await f.peer.next("direct_ready")).toMatchObject(identity);
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      try {
        const original = journal.get(d.attemptId)!;
        expect(ledger.query("SELECT * FROM controller_worktree_executions_v1").all()).toEqual([]);
        expect(backend.recoverDrainProof(original)).toBeNull();
        ledger.exec(`CREATE TRIGGER reject_fence BEFORE INSERT ON agent_execution_no_start_fences
        BEGIN SELECT RAISE(ABORT, 'durable fence rejected'); END`);
        f.peer.send({ version: 1, type: "cancel", ...identity, reason: "stop" });
        expect((await f.peer.next("cancel_ack")).state).toBe("cancelling");
        f.resident.tick();
        expect(journal.get(d.attemptId)?.state).toBe("cancelling");
        expect(backend.recoverDrainProof(original)).toBeNull();
        ledger.exec("DROP TRIGGER reject_fence");
        f.resident.tick();
        expect(journal.get(d.attemptId)?.state).toBe("drained");
        expect(backend.recoverDrainProof(original)).toEqual(drainReceipt(original, "not_started"));
        // The drained preparation releases its evidence in the background.
        await Promise.all(f.resident["cleanups"]);
        const launch = () =>
          backend.execute({
            descriptor: d,
            signal: new AbortController().signal,
          });
        await expect(launch()).rejects.toThrow("launch admission is closed");
        await expect(backend.prepareDirectSource(d, new AbortController().signal)).rejects.toThrow(
          "launch admission is closed",
        );
        await f.close();
        backend.close();
        backend = createAgentReviewExecutor(options);
        expect(backend.recoverDrainProof(original)).toEqual(drainReceipt(original, "not_started"));
        await expect(launch()).rejects.toThrow("launch admission is closed");
        const recovered = await restart(f, { ...backend });
        recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
        expect((await recovered.peer.next("reconcile_ack")).attempts[0]?.drainReceipt).toEqual(
          drainReceipt(original, "not_started"),
        );
        recovered.peer.send({
          version: 1,
          type: "direct_start",
          descriptor: d,
          descriptorDigest: identity.descriptorDigest,
        });
        expect((await recovered.peer.next("start_ack")).state).toBe("drained");
        await recovered.close();
        expect(ledger.query("SELECT * FROM controller_worktree_executions_v1").all()).toEqual([]);
      } finally {
        journal.close();
        ledger.close();
      }
    } finally {
      await f.close();
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "cold preparation stays ambiguous for its own incarnation and a restart settles it as never started",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Must use real executor");
    });
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
    };
    let backend = createAgentReviewExecutor(options);
    Object.assign(f.resident.options, backend, { prepareDirectSource: claimNativeOwner(backend) });
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      const d = descriptor();
      const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
      f.peer.send({ version: 1, type: "direct_prepare", descriptor: d, descriptorDigest: identity.descriptorDigest });
      expect(await f.peer.next("direct_ready")).toMatchObject(identity);
      f.peer.socket.destroy();
      f.resident.tick();
      const original = journal.get(d.attemptId)!;
      expect(original.state).toBe("preparing");
      expect(backend.fenceNoStart(original)).toBeNull();
      expect(backend.recoverDrainProof(original)).toBeNull();
      const reconnected = new Peer(f.resident.socketPath);
      await reconnected.next("hello");
      reconnected.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await reconnected.next("reconcile_ack")).attempts[0]?.state).toBe("preparing");
      // Lose the original executor capability as on a crash, before graceful
      // resident cleanup can persist a fence. Bare attachment EOF did not do so.
      backend.close();
      backend = createAgentReviewExecutor(options);
      Object.assign(f.resident.options, backend, { prepareDirectSource: claimNativeOwner(backend) });
      await f.close();
      const cancelled = journal.cancel(d.attemptId, identity.descriptorDigest);
      expect(backend.fenceNoStart(cancelled)).toBeNull();
      // Even reopening the old owner's descriptor cannot recreate its lost capability.
      await claimNativeOwner(backend)(d, new AbortController().signal);
      expect(backend.fenceNoStart(cancelled)).toBeNull();
      expect(backend.recoverDrainProof(cancelled)).toBeNull();
      const recovered = await restart(f, { ...backend });
      recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toEqual({
        ...identity,
        state: "drained",
        resultDigest: null,
        // The durable reservation shows that no command was ever admitted.
        drainReceipt: {
          ...identity,
          environmentId: d.environmentId,
          agentId: "agent-1",
          agentIncarnation: d.agentIncarnation,
          evidence: "not_started",
        },
      });
      await recovered.close();
    } finally {
      await f.close();
      journal.close();
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a long source command renews its preparation while it runs, and not after it was stopped",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Must use real executor");
    });
    await f.close();
    const fetching = join(f.root, "fetching");
    const { headSha, baseSha, executor } = await localSource(
      f.root,
      `case "$*" in *" fetch "*) : > '${fetching}'; exec /bin/sleep 30 ;; esac`,
    );
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      ...executor,
    });
    const intervals = spyOn(globalThis, "setInterval");
    try {
      const abort = new AbortController();
      let renewals = 0;
      const d = atCommits(directDescriptor("long-fetch"), headSha, baseSha);
      const preparation = backend.prepareDirectSource(d, abort.signal, () => {
        renewals += 1;
      });
      preparation.catch(() => {});
      await waitForFile(fetching, true, 8000);
      const before = renewals;
      const renew = intervals.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)![0] as () => void;
      renew();
      renew();
      expect(renewals).toBe(before + 2);
      abort.abort(new Error("Preparation deadline"));
      await expect(preparation).rejects.toThrow("Preparation deadline");
      renew();
      expect(renewals).toBe(before + 2);
    } finally {
      intervals.mockRestore();
      backend.close();
      lock();
    }
  },
  20_000,
);

test.skipIf(process.platform !== "linux")(
  "a nearly full disk refuses a new preparation and stops a running one, but leaves the worker usable",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Must use real executor");
    });
    await f.close();
    const fetching = join(f.root, "fetching");
    const { headSha, baseSha, executor, log } = await localSource(
      f.root,
      `case "$*" in
  *" fetch "*) if [ ! -e '${fetching}' ]; then : > '${fetching}'; exec /bin/sleep 30; fi ;;
esac`,
    );
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const gib = 1024 ** 3;
    let free = 2 * gib - 1;
    let then: number | undefined;
    let cacheBytes = 0;
    const cachedNow = () =>
      readdirSync(join(f.runtimeRoot, "source-cache")).filter((entry) => entry.endsWith(".git")).length;
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      ...executor,
      // Each of these directories may be on its own file system.
      freeBytes: (root) => {
        if (root !== join(f.runtimeRoot, "evidence")) return 10 * gib;
        const bytes = free;
        free = then ?? free;
        return cacheBytes > 0 && cachedNow() > 0 ? bytes - cacheBytes : bytes;
      },
    });
    const running = await restart(f, { ...backend, agentIncarnation: "boot-1" });
    const start = (attemptId: string) =>
      sendPrepare(running.peer, atCommits(directDescriptor(attemptId), headSha, baseSha));
    const settled = async (identity: ReturnType<typeof start>) => {
      let ack = await running.peer.next("cancel_ack", 8000);
      while (ack.state === "cancelling") ack = await running.peer.next("cancel_ack", 8000);
      expect(ack).toMatchObject({ ...identity, state: "drained" });
      running.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await running.peer.next("reconcile_ack")).attempts[0]).toMatchObject({
        ...identity,
        state: "drained",
        sourceFailure: "failed",
      });
      await expect(lstat(join(f.runtimeRoot, "evidence", identity.attemptId))).rejects.toThrow("ENOENT");
    };
    try {
      await settled(start("refused"));
      // Not even the pull request was read.
      expect(await readFile(log, "utf8")).toBe("");

      free = 2 * gib;
      const stopped = start("stopped");
      await waitForFile(fetching, true, 8000);
      // Below the starting limit a running preparation continues; only the lower limit stops it.
      free = gib;
      await Bun.sleep(600);
      expect(running.peer.received.some((m) => m.type === "cancel_ack" && m.attemptId === "stopped")).toBe(false);
      free = gib - 1;
      await settled(stopped);

      // With exactly the lower limit left after the start, the review is prepared but nothing is cached.
      free = 2 * gib;
      then = gib;
      const next = start("next");
      expect(await running.peer.next("direct_ready", 8000)).toMatchObject(next);
      expect(cachedNow()).toBe(0);
      free = then = 2 * gib;
      const last = start("last");
      expect(await running.peer.next("direct_ready", 8000)).toMatchObject(last);
      expect(cachedNow()).toBe(1);

      // Only the cache keeps the disk below the starting limit, so it is deleted instead of refusing the review.
      running.peer.send({ version: 1, type: "cancel", ...next, reason: "stop" });
      while ((await running.peer.next("cancel_ack", 8000)).state === "cancelling");
      cacheBytes = 1;
      const reclaimed = start("reclaimed");
      expect(await running.peer.next("direct_ready", 8000)).toMatchObject(reclaimed);
    } finally {
      await running.close();
      backend.close();
      lock();
    }
  },
  40_000,
);

test.skipIf(process.platform !== "linux")(
  "a checkout that would fill the disk is stopped, its files are removed, and the worker stays usable",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Must use real executor");
    });
    await f.close();
    const writing = join(f.root, "writing");
    const { headSha, baseSha, executor } = await localSource(
      f.root,
      `case "$*" in
  *"checkout --detach"*) if [ ! -e '${writing}' ]; then
    /bin/mkdir large; echo data > large/file; : > '${writing}'; exec /bin/sleep 30
  fi ;;
esac`,
    );
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const gib = 1024 ** 3;
    let free = 10 * gib;
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      ...executor,
      freeBytes: (root) => (root === join(f.runtimeRoot, "workspaces") ? free : 10 * gib),
    });
    const running = await restart(f, { ...backend, agentIncarnation: "boot-1" });
    const checkout = (attemptId: string) => join(f.runtimeRoot, "workspaces", attemptId);
    const evidence = (attemptId: string) => join(f.runtimeRoot, "evidence", attemptId);
    const start = async (attemptId: string, freeAtStart: number) => {
      free = 10 * gib;
      const d = atCommits(directDescriptor(attemptId), headSha, baseSha);
      const identity = sendPrepare(running.peer, d);
      expect(await running.peer.next("direct_ready", 8000)).toMatchObject(identity);
      free = freeAtStart;
      running.peer.send({
        version: 1,
        type: "direct_start",
        descriptor: d,
        descriptorDigest: identity.descriptorDigest,
      });
      return { d, identity };
    };
    const result = async () => (await running.peer.next("result", 8000)).result.category;
    try {
      const { d, identity } = await start("stopped", gib);
      await waitForFile(writing, true, 8000);
      await Bun.sleep(600);
      expect(running.peer.received.some((m) => m.type === "result")).toBe(false);
      free = gib - 1;
      // Not an environment fault, which would block the worker for every other review.
      expect(await result()).toBe("pr_checkout_rejected");
      expect(await readdir(checkout("stopped"))).toEqual([".git"]);
      const custody = await running.peer.next("worktree_custody");
      running.peer.send({
        version: 1,
        type: "worktree_release",
        environmentId: d.environmentId,
        agentIncarnation: d.agentIncarnation,
        ...identity,
        markerDigest: custody.markerDigest,
        requestId: "release-stopped",
      });
      expect(await running.peer.next("worktree_release_ack")).toMatchObject({ outcome: "reclaimed", drained: true });
      await expect(lstat(checkout("stopped"))).rejects.toThrow("ENOENT");
      await expect(lstat(evidence("stopped"))).rejects.toThrow("ENOENT");

      await start("refused", gib - 1);
      expect(await result()).toBe("pr_checkout_rejected");
      await expect(lstat(checkout("refused"))).rejects.toThrow("ENOENT");

      // This fixture has no provider, so the review itself fails, but only after its checkout.
      await start("next", gib);
      expect(await result()).not.toBe("pr_checkout_rejected");
      expect((await readdir(checkout("next"))).length).toBeGreaterThan(1);
    } finally {
      await running.close();
      backend.close();
      lock();
    }
  },
  40_000,
);

test.skipIf(process.platform !== "linux")(
  "an execution that ends before its checkout leaves no source copy, also after a crash before the cleanup",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Must use real executor");
    });
    await f.close();
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const { headSha, baseSha, executor } = await localSource(f.root);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      ...executor,
    };
    let backend = createAgentReviewExecutor(options);
    const workspaces = join(f.runtimeRoot, "workspaces");
    const evidence = (attemptId: string) => join(f.runtimeRoot, "evidence", attemptId);
    const failBeforeCheckout = async (attemptId: string, extra: Partial<ResidentReviewAgentOptions>) => {
      const d = atCommits(directDescriptor(attemptId), headSha, baseSha);
      const running = await restart(f, { ...backend, agentIncarnation: d.agentIncarnation, ...extra });
      const identity = sendPrepare(running.peer, d);
      await running.peer.next("direct_ready");
      expect((await lstat(evidence(attemptId))).isDirectory()).toBe(true);
      // The executor refuses this root before it creates the checkout.
      await chmod(workspaces, 0o755);
      running.peer.send({
        version: 1,
        type: "direct_start",
        descriptor: d,
        descriptorDigest: identity.descriptorDigest,
      });
      expect((await running.peer.next("result")).result.category).toBe("environment_fault");
      await running.close();
      await chmod(workspaces, 0o700);
    };
    try {
      await failBeforeCheckout("settled", {});
      await expect(lstat(evidence("settled"))).rejects.toThrow("ENOENT");

      await failBeforeCheckout("crashed", { discardPreparedSource: async () => {} });
      await failBeforeCheckout("with-checkout", { discardPreparedSource: async () => {} });
      await mkdir(join(workspaces, "with-checkout"), { mode: 0o700 });
      backend.close();
      backend = createAgentReviewExecutor(options);
      const recovered = await restart(f, { ...backend });
      await expect(lstat(evidence("crashed"))).rejects.toThrow("ENOENT");
      // An existing checkout links to these files; only its release removes both.
      expect((await lstat(evidence("with-checkout"))).isDirectory()).toBe(true);
      await recovered.close();
    } finally {
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a checkout whose files cannot be written fails only its review and can still be released",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Must use real executor");
    });
    await f.close();
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const { headSha, baseSha, executor } = await localSource(
      f.root,
      `case "$*" in
  *"checkout --detach"*) echo data > partial; exit 1 ;;
esac`,
    );
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      ...executor,
    });
    const checkout = join(f.runtimeRoot, "workspaces", "interrupted");
    const evidence = join(f.runtimeRoot, "evidence", "interrupted");
    try {
      const d = atCommits(directDescriptor("interrupted"), headSha, baseSha);
      let discards = 0;
      const running = await restart(f, {
        ...backend,
        agentIncarnation: d.agentIncarnation,
        discardPreparedSource: async (source) => {
          discards += 1;
          await backend.discardPreparedSource(source);
        },
      });
      const identity = sendPrepare(running.peer, d);
      await running.peer.next("direct_ready");
      running.peer.send({
        version: 1,
        type: "direct_start",
        descriptor: d,
        descriptorDigest: identity.descriptorDigest,
      });
      // For example too many files or a name that is too long. An environment fault would block every other review.
      expect((await running.peer.next("result")).result.category).toBe("pr_checkout_rejected");
      expect(await readdir(checkout)).toEqual([".git"]);
      const custody = await running.peer.next("worktree_custody");
      running.peer.send({
        version: 1,
        type: "worktree_release",
        environmentId: d.environmentId,
        agentIncarnation: d.agentIncarnation,
        ...identity,
        markerDigest: custody.markerDigest,
        requestId: "release-interrupted",
      });
      expect(await running.peer.next("worktree_release_ack")).toMatchObject({ outcome: "reclaimed", drained: true });
      await expect(lstat(checkout)).rejects.toThrow("ENOENT");
      await expect(lstat(evidence)).rejects.toThrow("ENOENT");
      // The release alone deletes these files. A second deletion beside it would fail it and close the connection.
      expect(discards).toBe(0);
      await running.close();
    } finally {
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "cold preparation cancellation refuses active scopes and unresolved native custody",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Must use real executor");
    });
    await f.close();
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const { headSha, baseSha, executor } = await localSource(f.root);
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      ...executor,
    });
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
    try {
      const active = atCommits(directDescriptor("active"), headSha, baseSha);
      const activeDigest = reviewAttemptDescriptorDigest(active);
      journal.prepare(active, 2, "agent-1");
      const activeCancelled = journal.cancel(active.attemptId, activeDigest);
      const pending = backend.prepareDirectSource(active, new AbortController().signal);
      expect(backend.fenceNoStart(activeCancelled)).toBeNull();
      expect(backend.recoverDrainProof(activeCancelled)).toBeNull();
      await pending;
      // Another host is never contacted, so this owner exists without any native command.
      const local = descriptor();
      const d: ReviewAttemptDescriptor = {
        ...local,
        pullRequestUrl: "https://other.example/acme/widgets/pull/23",
        sourceIdentity: { ...local.sourceIdentity!, host: "other.example" },
      };
      const digest = reviewAttemptDescriptorDigest(d);
      journal.prepare(d, 2, "agent-1");
      const cancelled = journal.cancel(d.attemptId, digest);
      await claimNativeOwner(backend)(d, new AbortController().signal);
      for (const changed of [
        { descriptorDigest: "f".repeat(64) },
        { descriptor: { ...d, agentIncarnation: "boot-2" } },
        { descriptor: { ...d, environmentId: "other" } },
      ])
        expect(backend.fenceNoStart({ ...cancelled, ...changed })).toBeNull();
      ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES ('unresolved',?,'OPEN')").run(d.attemptId);
      expect(backend.fenceNoStart(cancelled)).toBeNull();
      expect(backend.recoverDrainProof(cancelled)).toBeNull();
      expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toEqual([]);
      ledger.query("UPDATE controller_worktree_executions_v1 SET state='NOT_STARTED' WHERE id='unresolved'").run();
      ledger.exec(`CREATE TRIGGER reject_fence BEFORE INSERT ON agent_execution_no_start_fences
      BEGIN SELECT RAISE(ABORT, 'durable fence rejected'); END`);
      expect(() => backend.fenceNoStart(cancelled)).toThrow("durable fence rejected");
      expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toEqual([]);
      expect(journal.get(d.attemptId)?.state).toBe("cancelling");
      ledger.exec("DROP TRIGGER reject_fence");
      expect(backend.fenceNoStart(cancelled)).toEqual(drainReceipt(cancelled, "not_started"));
    } finally {
      journal.close();
      ledger.close();
      backend.close();
      lock();
    }
  },
);

for (const warm of [false, true]) {
  test.skipIf(process.platform !== "linux")(
    `explicit shutdown fences prepared admission across restart, warm=${warm}`,
    async () => {
      const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
      const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
      const f = await fixture(
        async () => {
          throw new Error("Preparation must never execute a review");
        },
        { now: () => 0 },
      );
      const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
      const source = warm ? await localSource(f.root) : undefined;
      const options = {
        runtimeRoot: f.runtimeRoot,
        agentId: "agent-1",
        agentDir: join(f.root, "provider"),
        lockFd: lock.fd,
        ...source?.executor,
      };
      let backend = createAgentReviewExecutor(options);
      const prepare = () => (warm ? {} : { prepareDirectSource: claimNativeOwner(backend) });
      Object.assign(f.resident.options, backend, prepare());
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      try {
        const d = source ? atCommits(descriptor(), source.headSha, source.baseSha) : descriptor();
        // A cached generation must not change what shutdown can prove.
        if (warm) await backend.prepareDirectSource({ ...d, attemptId: "seed" }, new AbortController().signal);
        const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
        f.peer.send({
          version: 1,
          type: "direct_prepare",
          descriptor: d,
          descriptorDigest: identity.descriptorDigest,
        });
        expect(await f.peer.next("direct_ready", 8000)).toMatchObject(identity);
        const original = journal.get(d.attemptId)!;
        const rows = ledger
          .query<{ state: string }, [string]>("SELECT state FROM controller_worktree_executions_v1 WHERE attempt_id=?")
          .all(d.attemptId);
        if (warm) {
          expect(rows.length).toBeGreaterThan(0);
          expect(rows.every((row) => row.state === "DRAINED")).toBe(true);
        } else expect(rows).toEqual([]);
        await f.close();
        expect(
          ledger.query("SELECT * FROM agent_execution_no_start_fences WHERE attempt_id=?").get(d.attemptId),
        ).not.toBeNull();
        const receipt = drainReceipt(original, warm ? "supervisor_drained" : "not_started");
        expect(journal.reconcile([identity]).attempts[0]?.drainReceipt).toEqual(receipt);
        expect(journal.occupied(d.environmentId)).toBe(0);
        await expect(
          backend.execute({
            descriptor: d,
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow("launch admission is closed");
        backend.close();
        backend = createAgentReviewExecutor(options);
        expect(backend.recoverDrainProof(original)).toEqual(receipt);
        const recovered = await restart(f, { ...backend, ...prepare() });
        recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
        expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toEqual({
          ...identity,
          state: "drained",
          resultDigest: null,
          drainReceipt: receipt,
        });
        recovered.peer.send({
          version: 1,
          type: "direct_start",
          descriptor: d,
          descriptorDigest: identity.descriptorDigest,
        });
        expect((await recovered.peer.next("start_ack")).state).toBe("drained");
        const next = { ...d, attemptId: "next", agentIncarnation: "boot-2" };
        recovered.peer.send({
          version: 1,
          type: "direct_prepare",
          descriptor: next,
          descriptorDigest: reviewAttemptDescriptorDigest(next),
        });
        await recovered.peer.next("direct_ready", 8000);
        await recovered.close();
      } finally {
        await f.close();
        journal.close();
        ledger.close();
        backend.close();
        lock();
      }
    },
    15_000,
  );
}

for (const ambiguity of ["open execution", "fence write failure"]) {
  test.skipIf(process.platform !== "linux")(
    `explicit shutdown preserves unresolved custody after ${ambiguity}`,
    async () => {
      const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
      const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
      const f = await fixture(async () => {
        throw new Error("Review must not start");
      });
      const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
      const options = {
        runtimeRoot: f.runtimeRoot,
        agentId: "agent-1",
        agentDir: join(f.root, "provider"),
        lockFd: lock.fd,
      };
      let backend = createAgentReviewExecutor(options);
      Object.assign(f.resident.options, backend, { prepareDirectSource: claimNativeOwner(backend) });
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      try {
        const d = descriptor();
        const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
        f.peer.send({
          version: 1,
          type: "direct_prepare",
          descriptor: d,
          descriptorDigest: identity.descriptorDigest,
        });
        await f.peer.next("direct_ready");
        if (ambiguity === "open execution")
          ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES ('unverified',?,'OPEN')").run(d.attemptId);
        else
          ledger.exec(`CREATE TRIGGER reject_fence BEFORE INSERT ON agent_execution_no_start_fences
          BEGIN SELECT RAISE(ABORT, 'durable fence rejected'); END`);
        await f.close();
        expect(journal.get(d.attemptId)?.state).toBe("cancelling");
        expect(journal.reconcile([identity]).attempts[0]).not.toHaveProperty("drainReceipt");
        expect(journal.occupied(d.environmentId)).toBe(1);
        expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toEqual([]);
        backend.close();
        backend = createAgentReviewExecutor(options);
        expect(backend.recoverDrainProof(journal.get(d.attemptId)!)).toBeNull();
        const recovered = await restart(f, { ...backend });
        recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
        expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toEqual({
          ...identity,
          state: "unresolved",
          resultDigest: null,
        });
        await recovered.close();
      } finally {
        await f.close();
        journal.close();
        ledger.close();
        backend.close();
        lock();
      }
    },
  );
}

test("queued fence recovery closes never-admit on the first reconciliation, not legacy or generic drain", async () => {
  for (const mode of ["never-admit", "legacy", "generic"] as const) {
    const f = await fixture(
      async () => {
        throw new Error("must not execute");
      },
      { capabilities: ["ready", "admission-fence-v1"] },
    );
    await f.close();
    const d = descriptor();
    const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
    try {
      journal.prepare(d, 1, "agent-1");
      journal.cancel(d.attemptId, identity.descriptorDigest);
      journal.fenceAdmission(d.attemptId, identity.descriptorDigest, "agent-1");
      if (mode === "legacy") db.query("DELETE FROM agent_admission_decisions WHERE attempt_id=?").run(d.attemptId);
      let fenced = 0;
      const recovered = await restart(f, {
        capabilities: ["ready", "admission-fence-v1"],
        recoverNoStartFence: () => null,
        recoverDrainProof: (attempt) => (mode === "generic" ? drainReceipt(attempt, "not_started") : null),
        cancelUnknown: (owner) => {
          fenced++;
          return { ...owner, evidence: "not_started" };
        },
      });
      try {
        recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true });
        const entry = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
        if (mode === "never-admit") {
          expect(fenced).toBe(1);
          expect(entry).toMatchObject({
            state: "drained",
            resultDigest: null,
            admissionReceipt: { decision: "never_admit", closedNoResult: true },
            drainReceipt: { evidence: "not_started" },
          });
        } else {
          expect(entry.admissionReceipt?.closedNoResult).not.toBe(true);
          if (mode === "legacy") expect(entry.admissionReceipt).toBeUndefined();
          if (mode === "generic") expect(fenced).toBe(0);
        }
      } finally {
        await recovered.close();
      }
    } finally {
      db.close();
      journal.close();
    }
  }
});

test.skipIf(process.platform !== "linux")(
  "restart completes queued native fence after durable never-admit before first reconciliation",
  async () => {
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    for (const mode of ["never-admit", "legacy", "wrong-owner"] as const) {
      const f = await fixture(
        async () => {
          throw new Error("must not execute");
        },
        {
          capabilities: ["ready", "admission-fence-v1"],
        },
      );
      await f.close();
      const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
      const backend = createAgentReviewExecutor({
        runtimeRoot: f.runtimeRoot,
        agentId: "agent-1",
        agentDir: join(f.root, "provider"),
        lockFd: lock.fd,
      });
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
      const d = descriptor();
      const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
      try {
        journal.prepare(d, 1, "agent-1");
        journal.cancel(d.attemptId, identity.descriptorDigest);
        expect(journal.fenceAdmission(d.attemptId, identity.descriptorDigest, "agent-1")).toBe(true);
        if (mode === "legacy") db.query("DELETE FROM agent_admission_decisions WHERE attempt_id=?").run(d.attemptId);
        if (mode === "wrong-owner")
          db.query("UPDATE agent_queued_preparations SET agent_id='other' WHERE attempt_id=?").run(d.attemptId);
        expect(backend.recoverNoStartFence(journal.get(d.attemptId)!)).toBeNull();
        expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toEqual([]);
        const recovered = await restart(f, { ...backend, capabilities: ["ready", "admission-fence-v1"] });
        try {
          recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true });
          const entry = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
          if (mode === "never-admit") {
            expect(entry).toMatchObject({
              state: "drained",
              resultDigest: null,
              admissionReceipt: {
                decision: "never_admit",
                closedNoResult: true,
                agentId: "agent-1",
                agentIncarnation: "boot-1",
              },
              drainReceipt: { evidence: "not_started", agentId: "agent-1", agentIncarnation: "boot-1" },
            });
            expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toHaveLength(1);
            await expect(backend.prepareDirectSource(d, new AbortController().signal)).rejects.toThrow(
              "launch admission is closed",
            );
          } else {
            expect(entry.admissionReceipt?.closedNoResult).not.toBe(true);
            if (mode === "legacy") expect(entry.admissionReceipt).toBeUndefined();
            if (mode === "wrong-owner")
              expect(ledger.query("SELECT * FROM agent_execution_no_start_fences").all()).toEqual([]);
          }
        } finally {
          await recovered.close();
        }
      } finally {
        db.close();
        ledger.close();
        journal.close();
        backend.close();
        lock();
      }
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "restart closes only exact durable native fences after never-admit, including drained journal rows",
  async () => {
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    for (const mode of [
      "native-committed",
      "already-drained",
      "physical-only",
      "physical-direct",
      "legacy",
      "wrong-owner",
      "native-open",
    ] as const) {
      const f = await fixture(
        async () => {
          throw new Error("must not execute");
        },
        { capabilities: ["ready", "admission-fence-v1"] },
      );
      await f.close();
      const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
      const options = {
        runtimeRoot: f.runtimeRoot,
        agentId: "agent-1",
        agentDir: join(f.root, "provider"),
        lockFd: lock.fd,
      };
      let backend = createAgentReviewExecutor(options);
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
      // A row from before direct preparation needs the native fence itself, not only a physical drain.
      const d = mode === "physical-only" ? legacyDescriptor() : descriptor();
      const digest = reviewAttemptDescriptorDigest(d);
      const identity = { attemptId: d.attemptId, descriptorDigest: digest };
      try {
        journal.prepare(d, 1, "agent-1");
        journal.enterPreparation(d.attemptId, digest, "agent-1");
        await claimNativeOwner(backend)(d, new AbortController().signal);
        const attempt = journal.cancel(d.attemptId, digest);
        expect(journal.fenceAdmission(d.attemptId, digest, "agent-1")).toBe(true);
        if (mode === "physical-only" || mode === "physical-direct") {
          ledger
            .query("INSERT INTO controller_worktree_executions_v1 VALUES ('physical',?,'DRAINED')")
            .run(d.attemptId);
        } else {
          expect(backend.fenceNoStart(attempt)).toEqual(drainReceipt(attempt, "not_started"));
        }
        if (mode === "already-drained")
          journal.markDrained(d.attemptId, digest, { notStarted: true }, drainReceipt(attempt, "not_started"));
        if (mode === "legacy") db.query("DELETE FROM agent_admission_decisions WHERE attempt_id=?").run(d.attemptId);
        if (mode === "wrong-owner")
          ledger.query("UPDATE agent_execution_owners SET agent_id='other' WHERE attempt_id=?").run(d.attemptId);
        if (mode === "native-open")
          ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES ('open',?,'OPEN')").run(d.attemptId);
        backend.close();
        backend = createAgentReviewExecutor(options);
        if (mode === "physical-only" || mode === "physical-direct") {
          expect(backend.recoverDrainProof(attempt)).toEqual(drainReceipt(attempt));
          expect(backend.recoverNoStartFence(attempt)).toBeNull();
        }
        const recovered = await restart(f, { ...backend, capabilities: ["ready", "admission-fence-v1"] });
        try {
          recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true });
          const entry = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
          if (mode === "physical-direct") {
            expect(entry).toMatchObject({
              state: "drained",
              resultDigest: null,
              admissionReceipt: { decision: "never_admit", closedNoResult: true, agentIncarnation: "boot-1" },
              drainReceipt: { evidence: "supervisor_drained" },
            });
          } else if (mode === "native-committed" || mode === "already-drained") {
            expect(entry).toMatchObject({
              state: "drained",
              resultDigest: null,
              admissionReceipt: { decision: "never_admit", closedNoResult: true, agentIncarnation: "boot-1" },
              drainReceipt: { agentId: "agent-1", agentIncarnation: "boot-1" },
            });
          } else {
            expect(entry.admissionReceipt?.closedNoResult).not.toBe(true);
            if (mode === "legacy") expect(entry.admissionReceipt).toBeUndefined();
          }
        } finally {
          await recovered.close();
        }
      } finally {
        journal.close();
        db.close();
        ledger.close();
        backend.close();
        lock();
      }
    }
  },
);

test("restart handoff requires a separate native fence even for an already-drained row", async () => {
  for (const mode of ["fence", "already-drained", "physical-only", "legacy", "wrong-owner"] as const) {
    const f = await fixture(
      async () => {
        throw new Error("must not execute");
      },
      { capabilities: ["ready", "admission-fence-v1"] },
    );
    await f.close();
    const d = descriptor();
    const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
    try {
      journal.prepare(d, 1, "agent-1");
      const attempt = journal.cancel(d.attemptId, identity.descriptorDigest);
      journal.fenceAdmission(d.attemptId, identity.descriptorDigest, "agent-1");
      if (mode === "already-drained")
        journal.markDrained(
          d.attemptId,
          identity.descriptorDigest,
          { notStarted: true },
          drainReceipt(attempt, "not_started"),
        );
      if (mode === "legacy") db.query("DELETE FROM agent_admission_decisions WHERE attempt_id=?").run(d.attemptId);
      const recovered = await restart(f, {
        capabilities: ["ready", "admission-fence-v1"],
        recoverDrainProof: (value) => drainReceipt(value, "not_started"),
        recoverNoStartFence: (value) =>
          mode === "physical-only"
            ? null
            : {
                ...drainReceipt(value, "not_started"),
                ...(mode === "wrong-owner" ? { agentId: "other" } : {}),
              },
      });
      try {
        recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true });
        const entry = (await recovered.peer.next("reconcile_ack")).attempts[0]!;
        if (mode === "fence" || mode === "already-drained")
          expect(entry.admissionReceipt).toMatchObject({
            decision: "never_admit",
            closedNoResult: true,
            agentIncarnation: "boot-1",
          });
        else expect(entry.admissionReceipt?.closedNoResult).not.toBe(true);
        if (mode === "legacy") expect(entry.admissionReceipt).toBeUndefined();
      } finally {
        await recovered.close();
      }
      if (mode === "physical-only") {
        const later = await restart(f, {
          capabilities: ["ready", "admission-fence-v1"],
          recoverNoStartFence: (value) => drainReceipt(value, "not_started"),
        });
        try {
          later.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true });
          expect((await later.peer.next("reconcile_ack")).attempts[0]?.admissionReceipt).toMatchObject({
            decision: "never_admit",
            closedNoResult: true,
          });
        } finally {
          await later.close();
        }
      }
    } finally {
      db.close();
      journal.close();
    }
  }
});

test("matched resident replays exact closed prestart admission alongside native drain", async () => {
  const f = await fixture(
    async () => {
      throw new Error("must not execute");
    },
    {
      capabilities: ["ready", "admission-fence-v1"],
      prepareDirectSource: async () => {},
    },
  );
  f.resident.options.fenceNoStart = (attempt) => drainReceipt(attempt, "supervisor_drained");
  const d = descriptor();
  const identity = sendPrepare(f.peer, d);
  await f.peer.next("direct_ready");
  f.peer.send({ version: 1, type: "cancel", ...identity, reason: "stop" });
  await f.peer.next("cancel_ack");
  f.resident.tick();
  const drained = await f.peer.next("cancel_ack");
  expect(drained.state).toBe("drained");
  f.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
  expect((await f.peer.next("reconcile_ack")).attempts[0]?.admissionReceipt).toBeUndefined();
  f.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true });
  const entry = (await f.peer.next("reconcile_ack")).attempts[0]!;
  expect(entry).toMatchObject({
    state: "drained",
    resultDigest: null,
    drainReceipt: { evidence: "supervisor_drained", agentId: "agent-1" },
    admissionReceipt: { decision: "never_admit", closedNoResult: true, agentId: "agent-1", agentIncarnation: "boot-1" },
  });
  f.resident.options.capabilities = ["ready"];
  f.peer.send({ version: 1, type: "reconcile", attempts: [identity], admissionFence: true });
  expect((await f.peer.next("reconcile_ack")).attempts[0]?.admissionReceipt).toBeUndefined();
});

test("explicit shutdown awaits active execution and never substitutes a no-start fence", async () => {
  let entered!: () => void;
  const active = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let aborted = false;
  let fenceCalls = 0;
  const f = await fixture(async ({ signal }) => {
    signal.addEventListener(
      "abort",
      () => {
        aborted = true;
      },
      { once: true },
    );
    entered();
    await finished;
    return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
  });
  f.resident.options.fenceNoStart = () => {
    fenceCalls++;
    return null;
  };
  const d = descriptor();
  const identity = await prepared(f.peer, d);
  f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
  await active;
  let closed = false;
  const close = f.close().then(() => {
    closed = true;
  });
  try {
    await Bun.sleep(20);
    expect(aborted).toBe(true);
    expect(closed).toBe(false);
  } finally {
    finish();
    await close;
  }
  expect(fenceCalls).toBe(0);
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    expect(journal.reconcile([identity]).attempts[0]).toMatchObject({
      state: "drained",
      drainReceipt: { evidence: "supervisor_drained" },
      admissionReceipt: { decision: "admitted", closedNoResult: false },
    });
  } finally {
    journal.close();
  }
});

test("explicit shutdown awaits preparation scope and rejects queued admissions before fencing", async () => {
  let entered!: () => void;
  const active = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let preparationCalls = 0;
  let fenceCalls = 0;
  let exited = false;
  let aborted = false;
  const f = await fixture(
    async () => {
      throw new Error("Review must not start");
    },
    {
      prepareDirectSource: async (_descriptor, signal) => {
        preparationCalls++;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
          },
          { once: true },
        );
        entered();
        await finished;
        exited = true;
      },
    },
  );
  f.resident.options.fenceNoStart = (attempt) => {
    fenceCalls++;
    expect(exited).toBe(true);
    expect(attempt.state).toBe("cancelling");
    return drainReceipt(attempt, "not_started");
  };
  const d = descriptor();
  const message = {
    version: 1 as const,
    type: "direct_prepare" as const,
    descriptor: d,
    descriptorDigest: reviewAttemptDescriptorDigest(d),
  };
  f.peer.send(message);
  await active;
  let closed = false;
  const close = f.close().then(() => {
    closed = true;
  });
  const late = { ...d, attemptId: "queued" };
  f.peer.send({ ...message, descriptor: late, descriptorDigest: reviewAttemptDescriptorDigest(late) });
  try {
    await Bun.sleep(20);
    expect(aborted).toBe(true);
    expect(closed).toBe(false);
    expect(fenceCalls).toBe(0);
  } finally {
    finish();
    await close;
  }
  expect(preparationCalls).toBe(1);
  expect(fenceCalls).toBe(1);
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    expect(journal.get(d.attemptId)?.state).toBe("drained");
    expect(
      journal.reconcile([{ attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) }]).attempts[0],
    ).toMatchObject({
      admissionReceipt: { decision: "never_admit", closedNoResult: true },
      drainReceipt: { evidence: "not_started" },
    });
    expect(journal.get("queued")).toBeNull();
  } finally {
    journal.close();
  }
});

test("direct readiness waits for verification and is replayed to a reconnected attachment", async () => {
  const entered = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<void>();
  let preparations = 0;
  let executions = 0;
  const { resident, peer } = await fixture(
    async () => {
      executions++;
      return { result: failedResult, drainProof: { notStarted: true } };
    },
    {
      prepareDirectSource: async () => {
        preparations++;
        entered.resolve();
        await verified.promise;
      },
    },
  );
  const d = descriptor();
  const identity = sendPrepare(peer, d);
  try {
    await entered.promise;
    peer.socket.destroy();
    const reconnected = new Peer(resident.socketPath);
    await reconnected.next("hello");
    sendPrepare(reconnected, d);
    sendPrepare(reconnected, d);
    reconnected.send({ version: 1, type: "reconcile", attempts: [identity] });
    expect((await reconnected.next("reconcile_ack")).attempts[0]?.state).toBe("preparing");
    expect(reconnected.messages.some((message) => message.type === "direct_ready")).toBe(false);
    verified.resolve();
    expect(await reconnected.next("direct_ready")).toMatchObject(identity);
    expect(await reconnected.next("direct_ready")).toMatchObject(identity);
    expect(preparations).toBe(1);
    reconnected.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
    await reconnected.next("start_ack");
    await reconnected.next("result");
    expect(executions).toBe(1);
  } finally {
    verified.resolve();
  }
});

test("host preparation capacity refuses a fifth repository without delaying control frames", async () => {
  const fourEntered = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const entered: string[] = [];
  const f = await fixture(
    async () => {
      throw new Error("Preparation must not launch review execution");
    },
    {
      laneLimit: 8,
      prepareDirectSource: async (d) => {
        entered.push(d.attemptId);
        if (entered.length === 4) fourEntered.resolve();
        await finished.promise;
      },
    },
  );
  const attempts = ["one", "two", "three", "four", "five"].map((name) => inRepository(directDescriptor(name), name));
  try {
    const identities = attempts.slice(0, 4).map((d) => sendPrepare(f.peer, d));
    await fourEntered.promise;
    const refused = sendPrepare(f.peer, attempts[4]!);
    expect(await f.peer.next("direct_busy")).toMatchObject(refused);
    f.peer.send({ version: 1, type: "reconcile", attempts: [...identities, refused] });
    expect((await f.peer.next("reconcile_ack")).attempts.map((attempt) => attempt.state)).toEqual([
      "preparing",
      "preparing",
      "preparing",
      "preparing",
      "unknown",
    ]);
    expect(entered).toEqual(["one", "two", "three", "four"]);
    finished.resolve();
    for (const _ of identities) await f.peer.next("direct_ready");
  } finally {
    finished.resolve();
  }
});

test("preparation cannot enter the backend if recording permit entry fails", async () => {
  const entered: string[] = [];
  let exactFence = false;
  const f = await fixture(
    async () => {
      throw new Error("Preparation must not launch review execution");
    },
    {
      prepareDirectSource: async (d) => {
        entered.push(d.attemptId);
      },
      cancelUnknown: (identity) => ({
        ...identity,
        agentIncarnation: exactFence ? identity.agentIncarnation : "wrong-boot",
        evidence: "not_started",
      }),
    },
  );
  const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
  try {
    db.exec(`CREATE TRIGGER reject_preparation_entry BEFORE DELETE ON agent_queued_preparations
      WHEN (SELECT state FROM agent_attempts WHERE attempt_id = OLD.attempt_id) = 'preparing'
      BEGIN SELECT RAISE(ABORT, 'durable preparation entry rejected'); END`);
    const identity = sendPrepare(f.peer, descriptor());
    expect(await f.peer.next("cancel_ack")).toEqual({
      version: 1,
      type: "cancel_ack",
      ...identity,
      state: "cancelling",
    });
    f.resident.tick();
    expect(entered).toEqual([]);
    expect(db.query("SELECT state FROM agent_attempts WHERE attempt_id=?").get(identity.attemptId)).toEqual({
      state: "cancelling",
    });
    exactFence = true;
    f.resident.tick();
    expect(await f.peer.next("cancel_ack")).toMatchObject({
      ...identity,
      state: "drained",
      drainReceipt: { agentIncarnation: "boot-1", evidence: "not_started" },
    });
    db.exec("DROP TRIGGER reject_preparation_entry");
    const next = sendPrepare(f.peer, { ...descriptor(), attemptId: "next" });
    expect(await f.peer.next("direct_ready")).toMatchObject(next);
    expect(entered).toEqual(["next"]);
  } finally {
    db.close();
  }
});

test.skipIf(process.platform !== "linux")(
  "restart fences crashed preparations that ran no command and recovers their lanes",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(
      async () => {
        throw new Error("Preparation must not launch review execution");
      },
      { laneLimit: 3 },
    );
    await f.close();
    const script = `
      import { join } from "node:path";
      import { acquireNativeFileLock } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/native-child-process.ts", import.meta.url)))};
      import { createAgentReviewExecutor } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/agent-review-execution.ts", import.meta.url)))};
      import { ResidentReviewAgent } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/resident-review-agent.ts", import.meta.url)))};
      const options = JSON.parse(process.env.RESIDENT_OPTIONS);
      const lock = await acquireNativeFileLock(join(options.runtimeRoot, "native.lock"), 0);
      const backend = createAgentReviewExecutor({
        runtimeRoot: options.runtimeRoot, agentId: options.agentId,
        agentDir: join(options.runtimeRoot, "provider"), lockFd: lock.fd,
      });
      const resident = new ResidentReviewAgent({ ...options, ...backend,
        prepareDirectSource: async (descriptor, signal) => {
          // Hold both preparations after their real native owners exist; no source host is configured.
          await backend.prepareDirectSource(descriptor, signal).catch(() => {});
          await new Promise(() => {});
        },
      });
      await resident.listen();
      // Crash after admission is durable and before the third preparation gets a native owner.
      const journal = resident["journal"];
      const enter = journal.enterPreparation.bind(journal);
      journal.enterPreparation = (attemptId, ...rest) => {
        if (attemptId === "queued") process.kill(process.pid, "SIGKILL");
        return enter(attemptId, ...rest);
      };
      console.log("ready");
    `;
    const child = Bun.spawn([process.execPath, "--eval", script], {
      env: { ...process.env, RESIDENT_OPTIONS: JSON.stringify(f.resident.options) },
      stdout: "pipe",
      stderr: "inherit",
    });
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
    reader.releaseLock();
    const peer = new Peer(f.resident.socketPath);
    await peer.next("hello");
    const descriptors = ["left", "middle", "queued"].map((attemptId) =>
      inRepository({ ...descriptor(), attemptId }, attemptId),
    );
    const identities = descriptors.map((d) => ({
      attemptId: d.attemptId,
      descriptorDigest: reviewAttemptDescriptorDigest(d),
    }));
    for (const d of descriptors.slice(0, 2)) sendPrepare(peer, d);
    for (let states: string[] = []; states.join() !== "preparing,preparing"; ) {
      peer.send({ version: 1, type: "reconcile", attempts: identities.slice(0, 2) });
      states = (await peer.next("reconcile_ack")).attempts.map((attempt) => attempt.state);
    }
    sendPrepare(peer, descriptors[2]!);
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readonly: true });
    try {
      expect(ledger.query("SELECT attempt_id FROM agent_execution_owners ORDER BY attempt_id").all()).toEqual([
        { attempt_id: "left" },
        { attempt_id: "middle" },
      ]);
    } finally {
      ledger.close();
    }
    const lock = await acquireNativeFileLock(join(f.runtimeRoot, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.runtimeRoot, "provider"),
      lockFd: lock.fd,
    });
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      const attempts = identities.map(({ attemptId }) => journal.get(attemptId)!);
      const queued = attempts[2]!;
      expect(backend.recoverDrainProof(queued)).toBeNull();
      expect(journal.occupied(queued.descriptor.environmentId)).toBe(3);
      // A command of the first one may still run, so only that one keeps its lane.
      const custody = new Database(join(f.runtimeRoot, "supervisors.sqlite"));
      custody.query("INSERT INTO controller_worktree_executions_v1 VALUES ('open','left','OPEN')").run();
      custody.close();
      const recovered = await restart(f, { ...backend, prepareDirectSource: claimNativeOwner(backend) });
      try {
        recovered.peer.send({ version: 1, type: "reconcile", attempts: identities });
        expect((await recovered.peer.next("reconcile_ack")).attempts).toEqual([
          { ...identities[0]!, state: "unresolved", resultDigest: null },
          // The second had a native owner but no command; the third never got that far.
          ...attempts.slice(1).map((attempt, index) => ({
            ...identities[index + 1]!,
            state: "drained" as const,
            resultDigest: null,
            drainReceipt: drainReceipt(attempt, "not_started"),
          })),
        ]);
        expect(backend.recoverDrainProof(queued)).toEqual(drainReceipt(queued, "not_started"));
        expect(journal.occupied(queued.descriptor.environmentId)).toBe(1);
        const next = { ...inRepository(descriptor(), "next"), attemptId: "next", agentIncarnation: "boot-2" };
        const identity = sendPrepare(recovered.peer, next);
        expect(await recovered.peer.next("direct_ready")).toMatchObject(identity);
        expect(journal.occupied(next.environmentId)).toBe(2);
      } finally {
        await recovered.close();
      }
    } finally {
      journal.close();
      backend.close();
      lock();
    }
  },
  15_000,
);

test.skipIf(process.platform !== "linux")(
  "a live cache writer cannot block a cold lane or turn a Git heartbeat into start evidence",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    let clock = 0;
    const executed: string[] = [];
    const f = await fixture(
      async ({ descriptor }) => {
        const refs = join(f.runtimeRoot, "evidence", descriptor.attemptId, "repository.git", "refs", "parang");
        expect((await readFile(join(refs, "head"), "utf8")).trim()).toBe(descriptor.headSha);
        executed.push(descriptor.attemptId);
        return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
      },
      { laneLimit: 2, now: () => clock },
    );
    const entered = join(f.root, "git-entered");
    const release = join(f.root, "git-release");
    // A's first Git child inside the shared cache holds the real guard while B
    // fetches and verifies its own copy without observing or mutating cache files.
    const { headSha, baseSha, executor } = await localSource(
      f.root,
      `case "$*" in
  *source-cache/.incoming-*)
    if [ ! -e '${entered}' ]; then
      : > '${entered}'
      while [ ! -e '${release}' ]; do /bin/sleep 0.02; done
    fi ;;
esac`,
    );
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      ...executor,
    });
    Object.assign(f.resident.options, backend, { execute: f.resident.options.execute });
    try {
      const a = {
        ...atCommits(descriptor(), headSha, baseSha),
        limits: { ...descriptor().limits, authorizationMs: 60_000 },
      };
      const b = { ...a, attemptId: "cold-lane" };
      const aid = sendPrepare(f.peer, a);
      await waitForFile(entered, true, 8000);
      const guard = join(f.runtimeRoot, "source-cache", "parang-source-cache-active");
      expect(await Bun.file(guard).exists()).toBe(true);
      clock += 15_001;
      f.resident.tick();
      expect(await f.peer.next("heartbeat")).toMatchObject(aid);
      const bid = sendPrepare(f.peer, b);
      // B waits 10 s for the lock to seed its copy, then goes on without the cache.
      expect(await f.peer.next("direct_ready", 20_000)).toMatchObject(bid);
      f.peer.send({ version: 1, type: "direct_start", descriptor: b, descriptorDigest: bid.descriptorDigest });
      expect(await f.peer.next("start_ack")).toMatchObject({ ...bid, state: "running" });
      expect(await f.peer.next("result")).toMatchObject(bid);
      expect((await f.peer.next("cancel_ack")).attemptId).toBe(bid.attemptId);
      expect(executed).toEqual([bid.attemptId]);
      expect(await Bun.file(guard).exists()).toBe(true);
      expect(f.peer.received.some((msg) => msg.type === "direct_ready" && msg.attemptId === aid.attemptId)).toBe(false);
      f.peer.send({ version: 1, type: "cancel", ...aid, reason: "reconcile" });
      expect((await f.peer.next("cancel_ack")).state).toBe("cancelling");
      expect((await f.peer.next("cancel_ack")).state).toBe("cancelling");
      expect(await f.peer.next("cancel_ack")).toMatchObject({
        ...aid,
        state: "drained",
        drainReceipt: { evidence: "supervisor_drained" },
      });
      f.peer.send({ version: 1, type: "reconcile", attempts: [aid, bid] });
      expect((await f.peer.next("reconcile_ack")).attempts[0]).toMatchObject({
        ...aid,
        state: "drained",
        resultDigest: null,
      });
      expect(f.peer.received.some((msg) => msg.type === "start_ack" && msg.attemptId === aid.attemptId)).toBe(false);
    } finally {
      await writeFile(release, "");
      await f.close();
      backend.close();
      lock();
    }
  },
  30_000,
);

test("SSH detach retains execution, exact start replays once, reconnect replays retained result", async () => {
  let calls = 0;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { runtimeRoot, resident, peer } = await fixture(async ({ signal }) => {
    calls++;
    await Promise.race([
      pending,
      new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
    ]);
    return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
  });
  const d = descriptor();
  const id = await prepared(peer, d);
  const start = {
    version: 1 as const,
    type: "direct_start" as const,
    descriptor: d,
    descriptorDigest: id.descriptorDigest,
  };
  peer.send(start);
  await peer.next("start_ack");
  peer.socket.destroy();
  const reconnected = new Peer(resident.socketPath);
  await reconnected.next("hello");
  reconnected.send(start);
  expect((await reconnected.next("start_ack")).state).toBe("running");
  expect(calls).toBe(1);
  finish();
  const result = await reconnected.next("result");
  const journal = new ReviewAgentJournal(join(runtimeRoot, "attempts.sqlite"));
  expect(journal.get(d.attemptId)?.state).toBe("drained");
  journal.close();
  reconnected.send({ version: 1, type: "reconcile", attempts: [id] });
  expect((await reconnected.next("reconcile_ack")).attempts[0]?.state).toBe("drained");
  expect(await reconnected.next("result")).toEqual(result);
  reconnected.send({ version: 1, type: "result_ack", ...id, resultDigest: result.resultDigest });
  reconnected.send({ version: 1, type: "reconcile", attempts: [id] });
  await reconnected.next("reconcile_ack");
  expect(reconnected.messages.filter((item) => item.type === "result")).toHaveLength(0);
});

test.skipIf(process.platform !== "linux")(
  "validated executor result survives SIGKILL before execution return is journaled by the resident",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Recovered attempt must not execute");
    });
    await f.close();
    const { headSha, baseSha, executor, environment } = await localSource(f.root);
    const script = `
      import { join } from "node:path";
      import { acquireNativeFileLock } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/native-child-process.ts", import.meta.url)))};
      import { createAgentReviewExecutor } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/agent-review-execution.ts", import.meta.url)))};
      import { ResidentReviewAgent } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/resident-review-agent.ts", import.meta.url)))};
      const options = JSON.parse(process.env.RESIDENT_OPTIONS);
      const lock = await acquireNativeFileLock(join(options.runtimeRoot, "native.lock"), 0);
      const backend = createAgentReviewExecutor({
        runtimeRoot: options.runtimeRoot, agentId: options.agentId,
        agentDir: join(options.runtimeRoot, "provider"), lockFd: lock.fd,
        ...JSON.parse(process.env.EXECUTOR_OPTIONS),
      });
      const resident = new ResidentReviewAgent({ ...options, prepareDirectSource: backend.prepareDirectSource,
        supervisorAlive: backend.supervisorAlive, recoverDrainProof: backend.recoverDrainProof,
        execute: async (input) => {
        const output = await backend.execute(input);
        // Actual executor has validated/classified its result and native children
        // are drained, but the resident's post-return continuation has not run.
        process.kill(process.pid, "SIGKILL");
        return output;
      }});
      await resident.listen();
      console.log("ready");
    `;
    const child = Bun.spawn([process.execPath, "--eval", script], {
      env: {
        ...process.env,
        ...environment,
        EXECUTOR_OPTIONS: JSON.stringify(executor),
        RESIDENT_OPTIONS: JSON.stringify(f.resident.options),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
    reader.releaseLock();
    const peer = new Peer(f.resident.socketPath);
    await peer.next("hello");
    const d = atCommits(descriptor(), headSha, baseSha);
    const identity = await prepared(peer, d, 8000);
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
    await peer.next("start_ack");
    // Supervised Git materializes the checkout, then the missing provider produces
    // a fully classified environment_fault, not a fabricated successful analysis.
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    const lock = await acquireNativeFileLock(join(f.runtimeRoot, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.runtimeRoot, "provider"),
      lockFd: lock.fd,
    });
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      const original = journal.get(d.attemptId)!;
      expect(backend.recoverDrainProof(original)).toEqual(drainReceipt(original));
      for (const changed of [
        { descriptorDigest: "f".repeat(64) },
        { descriptor: { ...d, agentIncarnation: "boot-2" } },
        { descriptor: { ...d, environmentId: "other" } },
        { descriptor: { ...d, attemptId: "other" } },
      ])
        expect(backend.recoverDrainProof({ ...original, ...changed })).toBeNull();
      expect(original.result).toMatchObject({ category: "environment_fault", analysis: null });
      const resultDigest = original.resultDigest!;
      const recovered = await restart(f, { ...backend });
      recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toEqual({
        ...identity,
        state: "drained",
        resultDigest,
        executionClock: journal.executionClock(d.attemptId, identity.descriptorDigest)!,
        drainReceipt: drainReceipt(original),
      });
      const result = await recovered.peer.next("result");
      expect(result).toMatchObject({ ...identity, agentIncarnation: "boot-1", resultDigest, result: original.result });
      recovered.peer.send({
        version: 1,
        type: "direct_start",
        descriptor: d,
        descriptorDigest: identity.descriptorDigest,
      });
      expect((await recovered.peer.next("start_ack")).state).toBe("drained");
      expect(await recovered.peer.next("result")).toEqual(result);
      recovered.peer.send({ version: 1, type: "result_ack", ...identity, resultDigest });
      recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      await recovered.peer.next("reconcile_ack");
      expect(recovered.peer.messages.some((message) => message.type === "result")).toBeFalse();
      await recovered.close();
      const again = await restart(f, { ...backend });
      again.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await again.peer.next("reconcile_ack")).attempts[0]?.drainReceipt).toEqual(drainReceipt(original));
      expect(again.peer.messages.some((message) => message.type === "result")).toBeFalse();
      await again.close();
    } finally {
      journal.close();
      backend.close();
      lock();
    }
  },
  15_000,
);

for (const failure of ["journal write", "conflicting return", "after retention"]) {
  test(`early result retention preserves journal authority through ${failure} failure`, async () => {
    let retained!: () => void;
    const ready = new Promise<void>((resolve) => {
      retained = resolve;
    });
    const f = await fixture(async ({ retainResult }) => {
      try {
        retainResult!(failedResult);
      } finally {
        retained();
      }
      if (failure === "after retention") throw new Error("Crash after result commit, before resident drain");
      return {
        result: { ...failedResult, diagnostic: "conflicting result" },
        drainProof: { waitpidEchild: true, outputEof: true },
      };
    });
    const database = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readwrite: true });
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      if (failure === "journal write")
        database.exec(`CREATE TRIGGER reject_result BEFORE UPDATE OF result_json ON agent_attempts
          BEGIN SELECT RAISE(ABORT, 'result persistence rejected'); END`);
      const d = descriptor();
      const identity = await prepared(f.peer, d);
      f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
      await f.peer.next("start_ack");
      await ready;
      await f.close();
      expect(journal.get(d.attemptId)).toMatchObject({
        state: "unresolved",
        result: failure === "journal write" ? null : failedResult,
        resultDigest: failure === "journal write" ? null : reviewAgentResultDigest(failedResult),
      });
      expect(journal.reconcile([identity]).attempts[0]).not.toHaveProperty("drainReceipt");
      const unproven = await restart(f);
      unproven.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await unproven.peer.next("reconcile_ack")).attempts[0]?.state).toBe("unresolved");
      await unproven.close();
      if (failure === "journal write") database.exec("DROP TRIGGER reject_result");
      const proven = await restart(f, { recoverDrainProof: (attempt) => drainReceipt(attempt) });
      proven.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await proven.peer.next("reconcile_ack")).attempts[0]).toMatchObject({
        state: "drained",
        drainReceipt: { agentIncarnation: "boot-1" },
      });
      if (failure !== "journal write") expect((await proven.peer.next("result")).result).toEqual(failedResult);
      else expect(proven.peer.messages.some((message) => message.type === "result")).toBeFalse();
      await proven.close();
    } finally {
      journal.close();
      database.close();
    }
  });
}

for (const checkpoint of [
  "validated result",
  "valid",
  "nonzero exit",
  "invalid schema",
  "missing",
  "corrupt",
  "incomplete",
]) {
  test.skipIf(process.platform !== "linux")(
    `terminal checkpoint and classified result have separate crash recovery authority: ${checkpoint}`,
    async () => {
      const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
      const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
      const { nativeAnalysisDigest, parseNativeReviewAnalysis } = await import("../src/review/analysis.js");
      const f = await fixture(async () => {
        throw new Error("Recovered raw candidate must not execute");
      });
      await f.close();
      const d = descriptor();
      const analysis = JSON.stringify({
        schemaVersion: 2,
        headSha: d.headSha,
        baseSha: d.baseSha,
        verdict: "APPROVED",
        summary: "Controlled terminal candidate, not published",
        findings: [],
        verification: [],
        limitations: [],
        axes: Object.fromEntries(
          ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "fixture" }]),
        ),
      });
      expect(parseNativeReviewAnalysis(analysis, d.headSha, d.baseSha).verdict).toBe("APPROVED");
      const script = `
        import { Database } from "bun:sqlite";
        import { closeSync, constants, fsyncSync, openSync, unlinkSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        import { acquireNativeFileLock } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/native-child-process.ts", import.meta.url)))};
        import { createAgentReviewExecutor } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/agent-review-execution.ts", import.meta.url)))};
        import { ResidentReviewAgent } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/resident-review-agent.ts", import.meta.url)))};
        import { createSupervisedCommandRunner } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/production-command.ts", import.meta.url)))};
        import { startReviewTerminalHandoff } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/review-terminal-handoff.ts", import.meta.url)))};
        import { reviewAttemptDescriptorDigest } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/review-agent-protocol.ts", import.meta.url)))};
        import { nativeAnalysisDigest, parseNativeReviewAnalysis } from ${JSON.stringify(fileURLToPath(new URL("../src/review/analysis.ts", import.meta.url)))};
        const options = JSON.parse(process.env.RESIDENT_OPTIONS);
        const lock = await acquireNativeFileLock(join(options.runtimeRoot, "native.lock"), 0);
        const backend = createAgentReviewExecutor({ runtimeRoot: options.runtimeRoot,
          agentId: options.agentId, agentDir: join(options.runtimeRoot, "provider"), lockFd: lock.fd });
        const runner = createSupervisedCommandRunner(lock.fd);
        const ledgerPath = join(options.runtimeRoot, "supervisors.sqlite");
        const ledger = new Database(ledgerPath, { readwrite: true });
        const resident = new ResidentReviewAgent({ ...options, recoverDrainProof: backend.recoverDrainProof,
          prepareDirectSource: async () => {},
          execute: async ({ descriptor, signal, retainResult }) => {
            // Use the real original-owner admission, terminal socket producer,
            // fsynced checkpoint bytes and native drain ledger, but deliberately
            // crash before the executor's exit/schema classification.
            await backend.prepareDirectSource(descriptor, signal).catch(() => {});
            const directory = join(options.runtimeRoot, "diagnostics");
            const path = join(directory, descriptor.attemptId + ".analysis.json");
            const handoff = await startReviewTerminalHandoff((text) => {
              const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
              try { writeFileSync(fd, JSON.stringify({ descriptorDigest: reviewAttemptDescriptorDigest(descriptor), analysis: text })); fsyncSync(fd); }
              finally { closeSync(fd); }
              const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
              try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
            }, () => { throw new Error("Terminal frame rejected"); }, join(options.runtimeRoot, "tmp"));
            ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES ('terminal',?,'OPEN')").run(descriptor.attemptId);
            const producer = 'import { sendReviewTerminalAnalysis } from ' + JSON.stringify(${JSON.stringify(fileURLToPath(new URL("../src/runtime/review-terminal-handoff.ts", import.meta.url)))}) +
              '; await sendReviewTerminalAnalysis(process.env.TERMINAL_SOCKET, process.env.TERMINAL_ANALYSIS); process.exit(Number(process.env.TERMINAL_EXIT));';
            const nativeResult = await runner({ command: process.execPath, args: ["--eval", producer],
              env: { ...process.env, TERMINAL_SOCKET: handoff.path,
                TERMINAL_ANALYSIS: process.env.CHECKPOINT === "invalid schema" ? "{}" : process.env.ANALYSIS,
                TERMINAL_EXIT: process.env.CHECKPOINT === "nonzero exit" ? "7" : "0" },
              executionCustody: { databasePath: ledgerPath, executionId: "terminal" },
              timeoutMs: 5000, maxStdoutBytes: 1024, maxStderrBytes: 1024 });
            await handoff.close();
            if (process.env.CHECKPOINT === "validated result") {
              // Controlled normal executor: success is classified only after
              // actual exit zero and the production commit/schema validator.
              if (nativeResult.exitCode !== 0) throw new Error("Native execution failed");
              const parsed = parseNativeReviewAnalysis(process.env.ANALYSIS, descriptor.headSha, descriptor.baseSha);
              retainResult({ category: "analysis_completed", analysis: process.env.ANALYSIS,
                diagnostic: "", sourceDigest: "1".repeat(64), synthesisDigest: nativeAnalysisDigest(parsed) });
            }
            if (process.env.CHECKPOINT === "missing") unlinkSync(path);
            if (process.env.CHECKPOINT === "corrupt") writeFileSync(path, "{broken");
            if (process.env.CHECKPOINT === "incomplete") writeFileSync(path, JSON.stringify({ descriptorDigest: reviewAttemptDescriptorDigest(descriptor) }));
            process.kill(process.pid, "SIGKILL");
            throw new Error("unreachable");
          }});
        await resident.listen(); console.log("ready");
      `;
      const child = Bun.spawn([process.execPath, "--eval", script], {
        env: {
          ...process.env,
          RESIDENT_OPTIONS: JSON.stringify(f.resident.options),
          CHECKPOINT: checkpoint,
          ANALYSIS: analysis,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      cleanups.push(async () => {
        child.kill("SIGKILL");
        await child.exited;
      });
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
      reader.releaseLock();
      const peer = new Peer(f.resident.socketPath);
      await peer.next("hello");
      const identity = await prepared(peer, d);
      peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
      await peer.next("start_ack");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      const lock = await acquireNativeFileLock(join(f.runtimeRoot, "native.lock"), 0);
      const backend = createAgentReviewExecutor({
        runtimeRoot: f.runtimeRoot,
        agentId: "agent-1",
        agentDir: join(f.runtimeRoot, "provider"),
        lockFd: lock.fd,
      });
      const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readonly: true });
      try {
        const original = journal.get(d.attemptId)!;
        const proof = drainReceipt(original);
        expect(backend.recoverDrainProof(original)).toEqual(proof);
        // Exit codes were sent only through a volatile pipe: even exit 7 has
        // exactly the same durable DRAINED row as exit 0.
        expect(ledger.query("SELECT * FROM controller_worktree_executions_v1").all()).toEqual([
          { id: "terminal", attempt_id: d.attemptId, state: "DRAINED" },
        ]);
        const result =
          checkpoint === "validated result"
            ? {
                category: "analysis_completed" as const,
                analysis,
                diagnostic: "",
                sourceDigest: "1".repeat(64),
                synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(analysis, d.headSha, d.baseSha)),
              }
            : null;
        const resultDigest = result === null ? null : reviewAgentResultDigest(result);
        const envelope =
          result && resultDigest
            ? ({ version: 1, type: "result", ...identity, agentIncarnation: "boot-1", result, resultDigest } as const)
            : null;
        const recovered = await restart(f, { ...backend });
        recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
        expect((await recovered.peer.next("reconcile_ack")).attempts[0]).toEqual({
          ...identity,
          state: "drained",
          resultDigest,
          executionClock: journal.executionClock(d.attemptId, identity.descriptorDigest)!,
          drainReceipt: proof,
        });
        expect(journal.get(d.attemptId)?.result).toEqual(result);
        if (envelope) {
          expect(await recovered.peer.next("result")).toEqual(envelope);
          expect(
            await Bun.file(join(f.runtimeRoot, "diagnostics", `${d.attemptId}.analysis.json`)).exists(),
          ).toBeFalse();
        } else expect(recovered.peer.messages.some((message) => message.type === "result")).toBeFalse();
        recovered.peer.send({
          version: 1,
          type: "direct_start",
          descriptor: d,
          descriptorDigest: identity.descriptorDigest,
        });
        expect((await recovered.peer.next("start_ack")).state).toBe("drained");
        if (envelope) {
          expect(await recovered.peer.next("result")).toEqual(envelope);
          recovered.peer.send({ version: 1, type: "result_ack", ...identity, resultDigest: resultDigest! });
          recovered.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
          await recovered.peer.next("reconcile_ack");
        }
        expect(recovered.peer.messages.some((message) => message.type === "result")).toBeFalse();
        await recovered.close();
        if (result) {
          const again = await restart(f, { ...backend });
          again.peer.send({ version: 1, type: "reconcile", attempts: [identity] });
          expect((await again.peer.next("reconcile_ack")).attempts[0]?.drainReceipt).toEqual(proof);
          expect(again.peer.messages.some((message) => message.type === "result")).toBeFalse();
          await again.close();
        }
      } finally {
        journal.close();
        ledger.close();
        backend.close();
        lock();
      }
    },
    15_000,
  );
}

async function waitForFile(path: string, present: boolean, timeoutMs = 1000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while ((await Bun.file(path).exists()) !== present) {
    if (performance.now() >= deadline) throw new Error(`Expected ${path} present=${present}`);
    await Bun.sleep(10);
  }
}
async function restart(f: Awaited<ReturnType<typeof fixture>>, extra: Partial<ResidentReviewAgentOptions> = {}) {
  const resident = new ResidentReviewAgent({ ...f.resident.options, agentIncarnation: "boot-2", ...extra });
  await resident.listen();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await resident.close();
  };
  cleanups.push(close);
  const peer = new Peer(resident.socketPath);
  await peer.next("hello");
  return { resident, peer, close };
}

test("fast checkout policy block publishes actual custody before result and reconciliation, including after ACK", async () => {
  let executions = 0;
  const block = {
    schemaVersion: 1,
    checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
    blockedInputsDigest: "f".repeat(64),
    paths: [".gjc/unsafe"],
    omittedPathCount: 0,
  };
  const f = await fixture(async ({ descriptor: d }) => {
    executions++;
    const checkout = join(f.runtimeRoot, "workspaces", d.attemptId);
    await mkdir(join(checkout, ".git"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(checkout, ".git", agentWorktreeMarkerName),
      agentWorktreeMarker(d.environmentId, d.attemptId, reviewAttemptDescriptorDigest(d)),
      { mode: 0o600 },
    );
    return {
      result: { ...failedResult, category: "checkout_policy_blocked", diagnostic: JSON.stringify(block) },
      drainProof: { waitpidEchild: true, outputEof: true },
    };
  });
  const d = descriptor();
  const id = await prepared(f.peer, d);
  const start = {
    version: 1 as const,
    type: "direct_start" as const,
    descriptor: d,
    descriptorDigest: id.descriptorDigest,
  };
  f.peer.send(start);
  await f.peer.next("start_ack");
  const result = await f.peer.next("result");
  const custody = await f.peer.next("worktree_custody");
  expect(result.result).toMatchObject({ category: "checkout_policy_blocked", diagnostic: JSON.stringify(block) });
  expect(f.peer.received.indexOf(custody)).toBeLessThan(f.peer.received.indexOf(result));
  const marker = await readFile(
    join(custody.workspaceRoot, custody.checkoutName, ".git", agentWorktreeMarkerName),
    "utf8",
  );
  expect(custody.markerDigest).toBe(sha256Hex(marker));
  const custodyDb = new Database(join(f.runtimeRoot, "worktree-custody.sqlite"), { readonly: true });
  expect(custodyDb.query("SELECT marker_digest FROM worktrees WHERE attempt_id=?").get(d.attemptId)).toEqual({
    marker_digest: sha256Hex(marker),
  });
  custodyDb.close();
  f.peer.socket.destroy();

  const replay = new Peer(f.resident.socketPath);
  await replay.next("hello");
  replay.send(start);
  await replay.next("start_ack");
  const replayResult = await replay.next("result");
  const replayCustody = await replay.next("worktree_custody");
  expect(replayCustody).toEqual(custody);
  expect(replay.received.indexOf(replayCustody)).toBeLessThan(replay.received.indexOf(replayResult));
  expect(executions).toBe(1);
  replay.socket.destroy();

  const reconnected = new Peer(f.resident.socketPath);
  await reconnected.next("hello");
  reconnected.send({ version: 1, type: "reconcile", attempts: [id] });
  const ack = await reconnected.next("reconcile_ack");
  const retained = await reconnected.next("result");
  const reconciledCustody = await reconnected.next("worktree_custody");
  expect(reconciledCustody).toEqual(custody);
  expect(reconnected.received.indexOf(reconciledCustody)).toBeLessThan(reconnected.received.indexOf(ack));
  expect(reconnected.received.indexOf(reconciledCustody)).toBeLessThan(reconnected.received.indexOf(retained));
  reconnected.send({ version: 1, type: "result_ack", ...id, resultDigest: result.resultDigest });
  reconnected.send({ version: 1, type: "reconcile", attempts: [id] });
  const afterAck = await reconnected.next("reconcile_ack");
  const afterAckCustody = await reconnected.next("worktree_custody");
  expect(afterAckCustody).toEqual(custody);
  expect(reconnected.received.indexOf(afterAckCustody)).toBeLessThan(reconnected.received.indexOf(afterAck));
  expect(reconnected.messages.some((message) => message.type === "result")).toBeFalse();
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  expect(journal.get(d.attemptId)).toMatchObject({ result: null, resultAcknowledged: true });
  journal.close();
  reconnected.socket.destroy();

  await f.close();
  const restarted = new ResidentReviewAgent({ ...f.resident.options, agentIncarnation: "boot-2" });
  await restarted.listen();
  cleanups.push(() => restarted.close());
  const restartedPeer = new Peer(restarted.socketPath);
  await restartedPeer.next("hello");
  restartedPeer.send({ version: 1, type: "reconcile", attempts: [id] });
  const restartedAck = await restartedPeer.next("reconcile_ack");
  const restartedCustody = await restartedPeer.next("worktree_custody");
  expect(restartedCustody).toEqual({ ...custody, agentIncarnation: "boot-2" });
  expect(restartedPeer.received.indexOf(restartedCustody)).toBeLessThan(restartedPeer.received.indexOf(restartedAck));
  expect(restartedPeer.messages.some((message) => message.type === "result")).toBeFalse();
  expect(
    await readFile(join(custody.workspaceRoot, custody.checkoutName, ".git", agentWorktreeMarkerName), "utf8"),
  ).toBe(marker);
});

test("running custody keeps conditional success policy through result ACK, reconnect and resident restart", async () => {
  let checkoutReady!: () => void;
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    checkoutReady = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = await fixture(async ({ descriptor: d, signal }) => {
    const checkout = join(f.runtimeRoot, "workspaces", d.attemptId);
    await mkdir(join(checkout, ".git"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(checkout, ".git", agentWorktreeMarkerName),
      agentWorktreeMarker(d.environmentId, d.attemptId, reviewAttemptDescriptorDigest(d)),
      { mode: 0o600 },
    );
    await mkdir(join(f.runtimeRoot, "evidence", d.attemptId), { mode: 0o700 });
    await writeFile(join(f.runtimeRoot, "evidence", d.attemptId, "object"), "retained evidence");
    const ledgerPath = join(f.runtimeRoot, "supervisors.sqlite");
    const ledger = new Database(ledgerPath, { create: true, strict: true });
    try {
      await chmod(ledgerPath, 0o600);
      ledger.exec("CREATE TABLE controller_worktree_executions_v1(attempt_id TEXT PRIMARY KEY,state TEXT NOT NULL)");
      ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES (?,'OPEN')").run(d.attemptId);
      checkoutReady();
      await Promise.race([
        pending,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      ledger.exec("UPDATE controller_worktree_executions_v1 SET state='DRAINED'");
      return {
        result: {
          category: "analysis_completed",
          analysis: "sealed result",
          diagnostic: "",
          sourceDigest: "1".repeat(64),
          synthesisDigest: "2".repeat(64),
        },
        drainProof: { waitpidEchild: true, outputEof: true },
      };
    } finally {
      ledger.close();
    }
  });
  const d = descriptor();
  const id = await prepared(f.peer, d);
  f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
  await f.peer.next("start_ack");
  await ready;
  f.resident.tick();
  const running = await f.peer.next("worktree_custody");
  expect(running).toMatchObject({ custodyDisposition: "normal_success", drained: false });
  expect(running).not.toHaveProperty("resultDigest");
  const initialCustodyDb = new Database(join(f.runtimeRoot, "worktree-custody.sqlite"), { readonly: true });
  expect(
    initialCustodyDb
      .query("SELECT custody_disposition,result_digest FROM worktrees WHERE attempt_id=?")
      .get(d.attemptId),
  ).toEqual({ custody_disposition: "normal_success", result_digest: null });
  initialCustodyDb.close();
  finish();
  const result = await f.peer.next("result");
  const completed = await f.peer.next("worktree_custody");
  expect(completed).toMatchObject({
    custodyDisposition: "normal_success",
    resultDigest: result.resultDigest,
    drained: true,
  });
  const custodyDb = new Database(join(f.runtimeRoot, "worktree-custody.sqlite"), { readonly: true });
  expect(
    custodyDb.query("SELECT custody_disposition,result_digest FROM worktrees WHERE attempt_id=?").get(d.attemptId),
  ).toEqual({ custody_disposition: "normal_success", result_digest: result.resultDigest });
  custodyDb.close();
  f.peer.send({ version: 1, type: "result_ack", ...id, resultDigest: result.resultDigest });
  f.peer.send({ version: 1, type: "reconcile", attempts: [id] });
  await f.peer.next("reconcile_ack");
  expect(await f.peer.next("worktree_custody")).toEqual(completed);
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  expect(journal.get(d.attemptId)).toMatchObject({
    result: null,
    resultAcknowledged: true,
    resultDigest: result.resultDigest,
  });
  journal.close();
  f.peer.socket.destroy();
  const reconnected = new Peer(f.resident.socketPath);
  await reconnected.next("hello");
  reconnected.send({ version: 1, type: "reconcile", attempts: [id] });
  await reconnected.next("reconcile_ack");
  expect(await reconnected.next("worktree_custody")).toEqual(completed);
  expect(reconnected.messages.some((message) => message.type === "result")).toBeFalse();
  await f.close();
  const restarted = new ResidentReviewAgent({ ...f.resident.options, agentIncarnation: "boot-2" });
  await restarted.listen();
  cleanups.push(() => restarted.close());
  const restartedPeer = new Peer(restarted.socketPath);
  await restartedPeer.next("hello");
  restartedPeer.send({ version: 1, type: "reconcile", attempts: [id] });
  await restartedPeer.next("reconcile_ack");
  expect(await restartedPeer.next("worktree_custody")).toEqual({ ...completed, agentIncarnation: "boot-2" });
  expect(restartedPeer.messages.some((message) => message.type === "result")).toBeFalse();
  expect(await readFile(join(f.runtimeRoot, "evidence", d.attemptId, "object"), "utf8")).toBe("retained evidence");
  expect(
    await readFile(join(completed.workspaceRoot, completed.checkoutName, ".git", agentWorktreeMarkerName), "utf8"),
  ).toBe(agentWorktreeMarker(d.environmentId, d.attemptId, id.descriptorDigest));
});

test("execution cutoff starts at first admission and duplicate start and reconcile cannot extend it", async () => {
  let clock = 0;
  const finish = Promise.withResolvers<void>();
  let launches = 0;
  let execution: AbortSignal | undefined;
  const { resident, peer } = await fixture(
    async ({ signal }) => {
      launches++;
      execution = signal;
      await finish.promise;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { now: () => clock, supervisorAlive: () => true },
  );
  try {
    const source = descriptor();
    const d = { ...source, limits: { ...source.limits, timeoutMs: 60000, authorizationMs: 120000 } };
    const id = await prepared(peer, d);
    clock = 30000;
    const start = { version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest } as const;
    peer.send(start);
    const first = await peer.next("start_ack");
    expect(first.executionClock?.durationMs).toBe(60000);
    expect(first.executionClock!.deadlineMs - first.executionClock!.startedAtMs).toBe(60000);
    clock = 60001;
    resident.tick();
    expect(execution?.aborted).toBeFalse();
    peer.send(start);
    expect((await peer.next("start_ack")).executionClock).toEqual(first.executionClock);
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    expect((await peer.next("reconcile_ack")).attempts[0]?.executionClock).toEqual(first.executionClock);
    // The soft deadline holds for the bounded one-time decision window.
    clock = 104999;
    resident.tick();
    expect(execution?.aborted).toBeFalse();
    clock++;
    resident.tick();
    expect(execution?.aborted).toBeTrue();
    expect(launches).toBe(1);
  } finally {
    finish.resolve();
  }
});

test("a supervised 324-second preparation leaves the entire hour for execution", async () => {
  let clock = 0;
  const finish = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<void>();
  let progress = () => {};
  let execution: AbortSignal | undefined;
  let launches = 0;
  const { resident, peer } = await fixture(
    async ({ signal }) => {
      execution = signal;
      launches++;
      await finish.promise;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    {
      now: () => clock,
      supervisorAlive: () => true,
      prepareDirectSource: async (_descriptor, _signal, onProgress) => {
        progress = onProgress;
        entered.resolve();
        await verified.promise;
      },
    },
  );
  const base = descriptor();
  const d = {
    ...base,
    deadlineMs: Date.now() + 900_000,
    limits: { ...base.limits, timeoutMs: 3_600_000, authorizationMs: 300_000 },
  };
  const id = sendPrepare(peer, d);
  const renew = async (at: number) => {
    clock = at;
    // A completed Git command is the only evidence that renews a preparation.
    progress();
    resident.tick();
    const heartbeat = await peer.next("heartbeat");
    expect(heartbeat.attemptId).toBe(d.attemptId);
    expect(heartbeat.descriptorDigest).toBe(id.descriptorDigest);
    peer.send({
      version: 1,
      type: "authorize",
      ...id,
      agentIncarnation: d.agentIncarnation,
      authorizationMs: 300_000,
      supervisorSequence: heartbeat.supervisorSequence,
    });
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    return (await peer.next("reconcile_ack")).attempts[0];
  };
  try {
    await entered.promise;
    expect((await renew(240_000))?.state).toBe("preparing");
    clock = 324_000;
    verified.resolve();
    await peer.next("direct_ready");
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    const first = await peer.next("start_ack");
    expect(first.executionClock!.deadlineMs - first.executionClock!.startedAtMs).toBe(3_600_000);
    for (let at = 480_000; at < 3_924_000; at += 240_000) {
      const receipt = await renew(at);
      expect(receipt?.state).toBe("running");
      expect(receipt?.executionClock).toEqual(first.executionClock);
    }
    // The soft deadline at 3,924,000 holds for the 15-second decision window.
    clock = 3_938_999;
    resident.tick();
    expect(execution?.aborted).toBeFalse();
    clock++;
    resident.tick();
    expect(execution?.aborted).toBeTrue();
    expect(launches).toBe(1);
  } finally {
    verified.resolve();
    finish.resolve();
  }
});

const PROGRESS_EXTENSION_CAPABILITY = "review_progress_extension_v1";
const PROGRESS_DECISION_WINDOW_MS = 15_000;
function progressDescriptor(authorizationMs = 300_000, timeoutMs = 60_000): ReviewAttemptDescriptor {
  const base = descriptor();
  return { ...base, limits: { ...base.limits, timeoutMs, authorizationMs } };
}
function qualifyingProgress() {
  return {
    verdict: "running" as const,
    producerSeq: 7,
    milestoneSeq: 3,
    milestoneAgeMs: 1_250,
    reason: "qualifying_progress" as const,
    phase: "tool_running" as const,
  };
}

const progressGrantFields = {
  nonce: "nonce-1",
  producerSeq: 7,
  milestoneSeq: 3,
  grantId: "grant-1",
  extensionMs: REVIEW_PROGRESS_EXTENSION_MS,
} as const;
function progressGrantMessage(id: {
  attemptId: string;
  descriptorDigest: string;
}): Extract<ReviewAgentMessage, { type: "extension_grant" }> {
  return {
    version: 1,
    type: "extension_grant",
    ...id,
    agentIncarnation: "boot-1",
    ...progressGrantFields,
  };
}
function progressExtensionAck(id: {
  attemptId: string;
  descriptorDigest: string;
}): Extract<ReviewAgentMessage, { type: "extension_ack" }> {
  return {
    version: 1,
    type: "extension_ack",
    ...id,
    agentIncarnation: "boot-1",
    ...progressGrantFields,
  };
}
function progressStatusRequest(
  id: { attemptId: string; descriptorDigest: string },
  nonce = progressGrantFields.nonce,
): Extract<ReviewAgentMessage, { type: "status_request" }> {
  return { version: 1, type: "status_request", ...id, agentIncarnation: "boot-1", nonce };
}

test("resident preholds the soft deadline once and applies one extension to the exact soft+30m cap", async () => {
  let clock = 0;
  const finish = Promise.withResolvers<void>();
  const registered = Promise.withResolvers<void>();
  let execution: AbortSignal | undefined;
  let launches = 0;
  const { resident, peer } = await fixture(
    async ({ signal, registerProgressCheck }) => {
      launches++;
      execution = signal;
      registerProgressCheck?.(qualifyingProgress);
      registered.resolve();
      await finish.promise;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    {
      now: () => clock,
      capabilities: ["ready", PROGRESS_EXTENSION_CAPABILITY],
      supervisorAlive: () => true,
    },
  );
  try {
    const d = progressDescriptor();
    const id = await prepared(peer, d);
    const start = { version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest } as const;
    peer.send(start);
    const first = await peer.next("start_ack");
    await registered.promise;
    expect(first.executionClock?.durationMs).toBe(60_000);

    clock = 60_000;
    resident.tick();
    expect(execution?.aborted).toBeFalse();
    await peer.next("heartbeat");
    peer.send(progressStatusRequest(id));
    expect(await peer.next("status_response")).toEqual({
      version: 1,
      type: "status_response",
      ...id,
      agentIncarnation: "boot-1",
      nonce: progressGrantFields.nonce,
      ...qualifyingProgress(),
    });

    clock = 61_000;
    peer.send(progressGrantMessage(id));
    expect(await peer.next("extension_ack")).toEqual(progressExtensionAck(id));
    // Replayed direct_start still uses the original clock and never launches again.
    peer.send(start);
    expect(await peer.next("start_ack")).toMatchObject({ ...id, state: "running" });
    expect(launches).toBe(1);

    const authorize = async (at: number) => {
      clock = at;
      resident.tick();
      const heartbeat = await peer.next("heartbeat");
      peer.send({
        version: 1,
        type: "authorize",
        ...id,
        agentIncarnation: "boot-1",
        authorizationMs: 300_000,
        supervisorSequence: heartbeat.supervisorSequence,
      });
      peer.send({ version: 1, type: "reconcile", attempts: [id] });
      await peer.next("reconcile_ack");
    };
    for (const at of [240_000, 480_000, 720_000, 960_000, 1_200_000, 1_440_000, 1_680_000]) await authorize(at);
    clock = 60_000 + REVIEW_PROGRESS_EXTENSION_MS - 1;
    resident.tick();
    expect(execution?.aborted).toBeFalse();
    clock = 60_000 + REVIEW_PROGRESS_EXTENSION_MS;
    resident.tick();
    expect(execution?.aborted).toBeTrue();
    expect(launches).toBe(1);
    expect(resident["journal"].extensionGrant(d.attemptId, id.descriptorDigest)).toMatchObject({
      grantId: progressGrantFields.grantId,
      softDeadlineMs: first.executionClock!.deadlineMs,
      extensionDeadlineMs: first.executionClock!.deadlineMs + REVIEW_PROGRESS_EXTENSION_MS,
    });
  } finally {
    finish.resolve();
  }
});

test("expired decision hold and expired authorization reject late grants without extension or extra launch", async () => {
  for (const variant of ["decision_hold", "authorization"] as const) {
    let clock = 0;
    const finish = Promise.withResolvers<void>();
    const registered = Promise.withResolvers<void>();
    let execution: AbortSignal | undefined;
    let launches = 0;
    const { resident, peer } = await fixture(
      async ({ signal, registerProgressCheck }) => {
        launches++;
        execution = signal;
        registerProgressCheck?.(qualifyingProgress);
        registered.resolve();
        await finish.promise;
        return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
      },
      { now: () => clock, capabilities: ["ready", PROGRESS_EXTENSION_CAPABILITY] },
    );
    try {
      const d = progressDescriptor(variant === "authorization" ? 70_000 : 300_000);
      const id = await prepared(peer, d);
      peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
      await peer.next("start_ack");
      await registered.promise;
      clock = 60_000;
      peer.send(progressStatusRequest(id));
      expect((await peer.next("status_response")).verdict).toBe("running");
      clock = variant === "authorization" ? 70_000 : 60_000 + PROGRESS_DECISION_WINDOW_MS;
      peer.send(progressGrantMessage(id));
      peer.send({ version: 1, type: "reconcile", attempts: [id] });
      const entry = (await peer.next("reconcile_ack")).attempts[0]!;
      expect(entry.state).toBe("cancelling");
      expect(peer.messages.some((message) => message.type === "extension_ack")).toBeFalse();
      expect(resident["journal"].extensionGrant(d.attemptId, id.descriptorDigest)).toBeNull();
      expect(execution?.aborted).toBeTrue();
      expect(launches).toBe(1);
    } finally {
      finish.resolve();
    }
  }
});

test("an applied extension never extends the original short authorization lease", async () => {
  let clock = 0;
  const finish = Promise.withResolvers<void>();
  const registered = Promise.withResolvers<void>();
  let execution: AbortSignal | undefined;
  const { resident, peer } = await fixture(
    async ({ signal, registerProgressCheck }) => {
      execution = signal;
      registerProgressCheck?.(qualifyingProgress);
      registered.resolve();
      await finish.promise;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { now: () => clock, capabilities: ["ready", PROGRESS_EXTENSION_CAPABILITY] },
  );
  try {
    const d = progressDescriptor(90_000);
    const id = await prepared(peer, d);
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await peer.next("start_ack");
    await registered.promise;
    clock = 60_000;
    peer.send(progressStatusRequest(id));
    await peer.next("status_response");
    clock = 61_000;
    peer.send(progressGrantMessage(id));
    expect(await peer.next("extension_ack")).toEqual(progressExtensionAck(id));
    clock = 89_999;
    resident.tick();
    expect(execution?.aborted).toBeFalse();
    clock = 90_000;
    resident.tick();
    expect(execution?.aborted).toBeTrue();
    expect(resident["journal"].extensionGrant(d.attemptId, id.descriptorDigest)?.grantId).toBe(
      progressGrantFields.grantId,
    );
  } finally {
    finish.resolve();
  }
});

test("lost extension ACK replays one exact receipt through reconcile and duplicate grant without relaunch", async () => {
  let clock = 0;
  const finish = Promise.withResolvers<void>();
  const registered = Promise.withResolvers<void>();
  let launches = 0;
  const { resident, peer } = await fixture(
    async ({ registerProgressCheck }) => {
      launches++;
      registerProgressCheck?.(qualifyingProgress);
      registered.resolve();
      await finish.promise;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { now: () => clock, capabilities: ["ready", PROGRESS_EXTENSION_CAPABILITY] },
  );
  const target = resident as unknown as { send: (socket: Socket, message: ReviewAgentMessage) => void };
  const send = target.send.bind(resident);
  let dropped = false;
  const sendSpy = spyOn(target, "send").mockImplementation((socket, message) => {
    if (message.type === "extension_ack" && !dropped) {
      dropped = true;
      return;
    }
    send(socket, message);
  });
  try {
    const d = progressDescriptor();
    const id = await prepared(peer, d);
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await peer.next("start_ack");
    await registered.promise;
    clock = 60_000;
    peer.send(progressStatusRequest(id));
    await peer.next("status_response");
    clock = 61_000;
    peer.send(progressGrantMessage(id));
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    expect((await peer.next("reconcile_ack")).attempts[0]?.extensionGrant).toEqual({
      ...id,
      agentIncarnation: "boot-1",
      ...progressGrantFields,
    });
    expect(dropped).toBeTrue();
    expect(resident["journal"].extensionGrant(d.attemptId, id.descriptorDigest)).not.toBeNull();

    peer.socket.destroy();
    const reconnected = new Peer(resident.socketPath);
    await reconnected.next("hello");
    reconnected.send({ version: 1, type: "reconcile", attempts: [id] });
    expect((await reconnected.next("reconcile_ack")).attempts[0]).toMatchObject({
      ...id,
      state: "running",
      extensionGrant: { ...id, agentIncarnation: "boot-1", ...progressGrantFields },
    });
    clock = 80_000;
    reconnected.send(progressGrantMessage(id));
    expect(await reconnected.next("extension_ack")).toEqual(progressExtensionAck(id));
    expect(resident["running"].get(d.attemptId)?.deadline).toBe(60_000 + REVIEW_PROGRESS_EXTENSION_MS);
    expect(launches).toBe(1);
    expect(resident["journal"].occupied(d.environmentId)).toBe(1);
  } finally {
    sendSpy.mockRestore();
    finish.resolve();
  }
});

test("drained attempt reports terminal status and never accepts a retired-authority grant", async () => {
  let clock = 0;
  const finish = Promise.withResolvers<void>();
  const registered = Promise.withResolvers<void>();
  let launches = 0;
  const { resident, peer } = await fixture(
    async ({ registerProgressCheck }) => {
      launches++;
      registerProgressCheck?.(qualifyingProgress);
      registered.resolve();
      await finish.promise;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { now: () => clock, capabilities: ["ready", PROGRESS_EXTENSION_CAPABILITY] },
  );
  try {
    const d = progressDescriptor();
    const id = await prepared(peer, d);
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await peer.next("start_ack");
    await registered.promise;
    finish.resolve();
    await peer.next("result");
    expect((await peer.next("cancel_ack")).state).toBe("drained");
    clock = 60_000;
    peer.send(progressStatusRequest(id));
    expect(await peer.next("status_response")).toEqual({
      version: 1,
      type: "status_response",
      ...id,
      agentIncarnation: "boot-1",
      nonce: progressGrantFields.nonce,
      verdict: "terminal",
      producerSeq: 0,
      milestoneSeq: 0,
      milestoneAgeMs: null,
      reason: "terminal_result",
      phase: "terminal",
    });
    peer.send(progressGrantMessage(id));
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    expect((await peer.next("reconcile_ack")).attempts[0]?.extensionGrant).toBeUndefined();
    expect(peer.messages.some((message) => message.type === "extension_ack")).toBeFalse();
    expect(resident["journal"].extensionGrant(d.attemptId, id.descriptorDigest)).toBeNull();
    expect(launches).toBe(1);
    expect(peer.socket.destroyed).toBeFalse();
  } finally {
    finish.resolve();
  }
});

test("status before progress registration reports unknown/missing and cannot support a grant", async () => {
  let clock = 0;
  const finish = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let launches = 0;
  const { resident, peer } = await fixture(
    async () => {
      launches++;
      entered.resolve();
      await finish.promise;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { now: () => clock, capabilities: ["ready", PROGRESS_EXTENSION_CAPABILITY] },
  );
  try {
    const d = progressDescriptor();
    const id = await prepared(peer, d);
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await peer.next("start_ack");
    await entered.promise;
    clock = 60_000;
    peer.send(progressStatusRequest(id));
    expect(await peer.next("status_response")).toEqual({
      version: 1,
      type: "status_response",
      ...id,
      agentIncarnation: "boot-1",
      nonce: progressGrantFields.nonce,
      verdict: "unknown",
      producerSeq: 0,
      milestoneSeq: 0,
      milestoneAgeMs: null,
      reason: "missing",
      phase: "unknown",
    });
    clock = 61_000;
    peer.send(progressGrantMessage(id));
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    expect((await peer.next("reconcile_ack")).attempts[0]?.state).toBe("running");
    expect(peer.messages.some((message) => message.type === "extension_ack")).toBeFalse();
    expect(resident["journal"].extensionGrant(d.attemptId, id.descriptorDigest)).toBeNull();
    expect(launches).toBe(1);
  } finally {
    finish.resolve();
  }
});

test("hello and durable admission use one monotonic wall projection across wall steps and replay", async () => {
  let clock = 100;
  let wall = 1_700_000_000_000;
  const wallSpy = spyOn(Date, "now").mockImplementation(() => wall);
  const finish = Promise.withResolvers<void>();
  try {
    const f = await fixture(
      async () => {
        await finish.promise;
        return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
      },
      { now: () => clock, capabilities: ["ready", "execution-clock-v1"] },
    );
    const peer = new Peer(f.resident.socketPath);
    const hello = await peer.next("hello");
    expect(hello.clockSampleMs).toBe(wall);
    const d = descriptor();
    wall += 3_600_000;
    const id = await prepared(peer, d);
    clock += 1_000;
    const start = { version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest } as const;
    peer.send(start);
    const first = await peer.next("start_ack");
    expect(first.executionClock?.startedAtMs).toBe(hello.clockSampleMs! + 1_000);
    clock += 3_000;
    wall -= 7_200_000;
    const replay = new Peer(f.resident.socketPath);
    expect((await replay.next("hello")).clockSampleMs).toBe(hello.clockSampleMs! + 4_000);
    replay.send(start);
    expect((await replay.next("start_ack")).executionClock).toEqual(first.executionClock);
    replay.send({ version: 1, type: "reconcile", attempts: [id] });
    expect((await replay.next("reconcile_ack")).attempts[0]?.executionClock).toEqual(first.executionClock);
  } finally {
    finish.resolve();
    wallSpy.mockRestore();
  }
});

test("write admission rechecks preparation and authorization after the lock wait", async () => {
  for (const expiry of ["preparation", "authorization"] as const) {
    let clock = 0;
    let launches = 0;
    const f = await fixture(
      async () => {
        launches++;
        throw new Error("unexpected launch");
      },
      { now: () => clock },
    );
    const base = descriptor();
    const d = {
      ...base,
      deadlineMs:
        f.resident["projectedWall"]() +
        (expiry === "preparation" ? DIRECT_PREPARATION_DRAIN_MARGIN_MS + 1_000 : 60_000),
      limits: {
        ...base.limits,
        authorizationMs: DIRECT_PREPARATION_DRAIN_MARGIN_MS + (expiry === "authorization" ? 1_000 : 10_000),
      },
    };
    const id = await prepared(f.peer, d);
    const journal = (f.resident as unknown as { journal: ReviewAgentJournal }).journal;
    const start = journal.start.bind(journal);
    const spy = spyOn(journal, "start").mockImplementation((descriptor, limit, sample, owner) =>
      start(
        descriptor,
        limit,
        typeof sample === "function"
          ? () => {
              clock = 1_000;
              return sample();
            }
          : sample,
        owner,
      ),
    );
    try {
      f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
      const ack = await f.peer.next("cancel_ack");
      expect(ack.state).not.toBe("drained");
      expect(ack.drainReceipt).toBeUndefined();
      expect(journal.executionClock(d.attemptId, id.descriptorDigest)).toBeNull();
      expect(launches).toBe(0);
      expect(f.peer.socket.destroyed).toBe(false);
    } finally {
      spy.mockRestore();
      await f.close();
    }
  }
});

test("executor elapsed diagnostics use the admission monotonic sample on return and rejection", async () => {
  for (const reject of [false, true]) {
    let clock = 100;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const f = await fixture(
      async () => {
        await gate;
        if (reject) throw new Error("not recorded");
        return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
      },
      { now: () => clock },
    );
    const d = descriptor();
    const id = await prepared(f.peer, d);
    const target = f.resident as unknown as { send: (socket: Socket, message: ReviewAgentMessage) => void };
    const send = target.send.bind(f.resident);
    const sendSpy = spyOn(target, "send").mockImplementation((socket, message) => {
      send(socket, message);
      if (message.type === "start_ack") clock = 125;
    });
    const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readonly: true });
    try {
      f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
      await f.peer.next("start_ack");
      expect(db.query("SELECT * FROM agent_executor_elapsed").all()).toEqual([]);
      clock = 180;
      finish();
      if (!reject) await f.peer.next("cancel_ack");
      else {
        // Reconcile is serialized after the executor's rejection continuation.
        await f.resident["running"].get(d.attemptId)!.promise;
      }
      expect(db.query("SELECT * FROM agent_executor_elapsed").all()).toEqual([
        {
          attempt_id: d.attemptId,
          descriptor_digest: id.descriptorDigest,
          entry_elapsed_ms: 25,
          exit_elapsed_ms: 80,
        },
      ]);
    } finally {
      finish();
      db.close();
      sendSpy.mockRestore();
      await f.close();
    }
  }
});

test("executor elapsed insert skips a contended journal without changing authority busy timeout", async () => {
  const f = await fixture(async () => ({ result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } }));
  const d = descriptor();
  const id = await prepared(f.peer, d);
  const journal = f.resident["journal"];
  const db = new Database(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await f.peer.next("cancel_ack");
    db.exec("DELETE FROM agent_executor_elapsed;BEGIN IMMEDIATE");
    const before = performance.now();
    try {
      journal.recordExecutorElapsed(d.attemptId, id.descriptorDigest, 1, 2);
    } catch (error) {
      expect((error as { code: string }).code).toBe("SQLITE_BUSY");
    }
    expect(performance.now() - before).toBeLessThan(500);
    expect(journal["sqlite"].query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    db.exec("ROLLBACK");
    journal.recordExecutorElapsed(d.attemptId, id.descriptorDigest, 1, 2);
    expect(db.query("SELECT entry_elapsed_ms FROM agent_executor_elapsed").get()).toEqual({ entry_elapsed_ms: 1 });
  } finally {
    db.close();
    await f.close();
  }
});

test("executor elapsed write failure does not affect result or drain", async () => {
  const f = await fixture(
    async () => ({
      result: failedResult,
      drainProof: { waitpidEchild: true, outputEof: true },
    }),
    { now: () => 100 },
  );
  const d = descriptor();
  const id = await prepared(f.peer, d);
  const db = new Database(join(f.runtimeRoot, "attempts.sqlite"));
  db.exec(`CREATE TRIGGER reject_executor_elapsed BEFORE INSERT ON agent_executor_elapsed
    BEGIN SELECT RAISE(ABORT, 'diagnostic failure'); END`);
  try {
    f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await f.peer.next("start_ack");
    expect(await f.peer.next("result")).toMatchObject({ ...id, result: failedResult });
    expect(await f.peer.next("cancel_ack")).toMatchObject({ ...id, state: "drained" });
    expect(db.query("SELECT * FROM agent_executor_elapsed").all()).toEqual([]);
  } finally {
    db.close();
    await f.close();
  }
});

test("cancelled before executor entry records no elapsed diagnostics", async () => {
  let launches = 0;
  const f = await fixture(
    async () => {
      launches++;
      throw new Error("unexpected launch");
    },
    { now: () => 100 },
  );
  const d = descriptor();
  const id = await prepared(f.peer, d);
  const target = f.resident as unknown as { send: (socket: Socket, message: ReviewAgentMessage) => void };
  const send = target.send.bind(f.resident);
  const sendSpy = spyOn(target, "send").mockImplementation((socket, message) => {
    send(socket, message);
    if (message.type === "start_ack") f.resident["running"].get(d.attemptId)!.abort.abort();
  });
  const db = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readonly: true });
  try {
    f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
    await f.peer.next("start_ack");
    f.peer.send({ version: 1, type: "reconcile", attempts: [id] });
    const entry = (await f.peer.next("reconcile_ack")).attempts[0]!;
    expect(entry.state).not.toBe("drained");
    expect(entry.drainReceipt).toBeUndefined();
    expect(launches).toBe(0);
    expect(db.query("SELECT * FROM agent_executor_elapsed").all()).toEqual([]);
  } finally {
    db.close();
    sendSpy.mockRestore();
    await f.close();
  }
});

test("expiry after commit or just before executor preserves custody without launching", async () => {
  for (const edge of ["commit", "executor"] as const) {
    for (const expiry of ["preparation", "authorization", "execution"] as const) {
      let clock = 0;
      // Admission ends the drain margin, so the whole authority is left to expire.
      // Execution expiry includes the bounded soft-deadline decision hold.
      const expiresAt =
        expiry === "authorization"
          ? DIRECT_PREPARATION_DRAIN_MARGIN_MS + 1_000
          : expiry === "execution"
            ? 1_000 + 15_000
            : 1_000;
      let launches = 0;
      const f = await fixture(
        async () => {
          launches++;
          throw new Error("unexpected launch");
        },
        { now: () => clock, capabilities: ["ready", "admission-fence-v1"] },
      );
      const base = descriptor();
      const d = {
        ...base,
        deadlineMs:
          f.resident["projectedWall"]() +
          (expiry === "preparation" ? DIRECT_PREPARATION_DRAIN_MARGIN_MS + 1_000 : 60_000),
        limits: {
          ...base.limits,
          authorizationMs: expiry === "authorization" ? expiresAt : 25_000,
          timeoutMs: expiry === "execution" ? 1_000 : 60_000,
        },
      };
      const id = await prepared(f.peer, d);
      const journal = (f.resident as unknown as { journal: ReviewAgentJournal }).journal;
      const start = journal.start.bind(journal);
      const startSpy = spyOn(journal, "start").mockImplementation((...args) => {
        const result = start(...args);
        if (edge === "commit") clock = expiresAt;
        return result;
      });
      const target = f.resident as unknown as { send: (socket: Socket, message: ReviewAgentMessage) => void };
      const send = target.send.bind(f.resident);
      const sendSpy = spyOn(target, "send").mockImplementation((socket, message) => {
        send(socket, message);
        if (edge === "executor" && message.type === "start_ack") clock = expiresAt;
      });
      try {
        f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
        if (edge === "commit") await f.peer.next("cancel_ack");
        else await f.peer.next("start_ack");
        f.peer.send({ version: 1, type: "reconcile", attempts: [id], admissionFence: true });
        const entry = (await f.peer.next("reconcile_ack")).attempts[0]!;
        expect(entry.state).not.toBe("drained");
        expect(entry.drainReceipt).toBeUndefined();
        expect(entry.admissionReceipt?.decision).toBe("admitted");
        expect(entry.executionClock).toEqual(journal.executionClock(d.attemptId, id.descriptorDigest)!);
        expect(journal["sqlite"].query("SELECT * FROM agent_executor_elapsed").all()).toEqual([]);
        expect(launches).toBe(0);
        expect(f.peer.socket.destroyed).toBe(false);
      } finally {
        startSpy.mockRestore();
        sendSpy.mockRestore();
        await f.close();
      }
    }
  }
});

test.skipIf(process.platform !== "linux")(
  "post-admission expiry requires the exact native fence to release capacity",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    for (const edge of ["commit", "executor"] as const) {
      for (const available of [true, false]) {
        let clock = 0;
        let launches = 0;
        const f = await fixture(
          async () => {
            launches++;
            throw new Error("unexpected executor");
          },
          { now: () => clock, capabilities: ["ready", "admission-fence-v1"] },
        );
        const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
        const backend = createAgentReviewExecutor({
          runtimeRoot: f.runtimeRoot,
          agentId: "agent-1",
          agentDir: join(f.root, "provider"),
          lockFd: lock.fd,
        });
        Object.assign(f.resident.options, {
          prepareDirectSource: claimNativeOwner(backend),
          fenceNoStart: available ? backend.fenceNoStart : () => null,
        });
        const d = { ...descriptor(), limits: { ...descriptor().limits, timeoutMs: 1_000 } };
        const id = await prepared(f.peer, d);
        const journal = (f.resident as unknown as { journal: ReviewAgentJournal }).journal;
        const start = journal.start.bind(journal);
        const startSpy = spyOn(journal, "start").mockImplementation((...args) => {
          const result = start(...args);
          if (edge === "commit") clock = 1_000 + 15_000;
          return result;
        });
        const target = f.resident as unknown as { send: (socket: Socket, message: ReviewAgentMessage) => void };
        const send = target.send.bind(f.resident);
        const sendSpy = spyOn(target, "send").mockImplementation((socket, message) => {
          send(socket, message);
          if (edge === "executor" && message.type === "start_ack") clock = 1_000 + 15_000;
        });
        try {
          f.peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
          if (edge === "commit") await f.peer.next("cancel_ack");
          else await f.peer.next("start_ack");
          f.peer.send({ version: 1, type: "reconcile", attempts: [id], admissionFence: true });
          const entry = (await f.peer.next("reconcile_ack")).attempts[0]!;
          expect(entry.state).toBe(available ? "drained" : "cancelling");
          expect(entry.drainReceipt).toEqual(
            available ? drainReceipt(journal.get(d.attemptId)!, "not_started") : undefined,
          );
          expect(entry.admissionReceipt?.decision).toBe("admitted");
          expect(entry.executionClock).toEqual(journal.executionClock(d.attemptId, id.descriptorDigest)!);
          expect(journal.occupied(d.environmentId)).toBe(available ? 0 : 1);
          expect(backend.recoverNoStartFence(journal.get(d.attemptId)!)).toEqual(
            available ? entry.drainReceipt! : null,
          );
          expect(launches).toBe(0);
        } finally {
          startSpy.mockRestore();
          sendSpy.mockRestore();
          await f.close();
          backend.close();
          lock();
        }
      }
    }
  },
);

test("monotonic authorization expires despite attachment, and no timer manufactures drain", async () => {
  let clock = 100;
  let aborted = false;
  let finish!: () => void;
  const { runtimeRoot, resident, peer } = await fixture(
    async ({ signal }) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
          },
          { once: true },
        );
      });
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { now: () => clock, supervisorAlive: () => true },
  );
  const d = descriptor();
  const id = await prepared(peer, d);
  peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
  await peer.next("start_ack");
  clock += 25_001;
  resident.tick();
  expect(aborted).toBe(true);
  const journal = new ReviewAgentJournal(join(runtimeRoot, "attempts.sqlite"));
  expect(journal.get(d.attemptId)?.state).toBe("cancelling");
  expect(journal.occupied(d.environmentId)).toBe(1);
  journal.close();
  finish();
  await peer.next("result");
});

test("authorization expiry preserves usable analysis already retained before drain", async () => {
  let clock = 100;
  let retained!: () => void;
  const retainedReady = new Promise<void>((resolve) => {
    retained = resolve;
  });
  const { nativeAnalysisDigest, parseNativeReviewAnalysis } = await import("../src/review/analysis.js");
  const d = descriptor();
  const analysis = JSON.stringify({
    schemaVersion: 2,
    headSha: d.headSha,
    baseSha: d.baseSha,
    verdict: "APPROVED",
    summary: "Usable retained analysis",
    findings: [],
    verification: [],
    limitations: [],
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "fixture" }]),
    ),
  });
  const result = {
    category: "analysis_completed" as const,
    analysis,
    diagnostic: "",
    sourceDigest: "1".repeat(64),
    synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(analysis, d.headSha, d.baseSha)),
  };
  const { runtimeRoot, resident, peer } = await fixture(
    async ({ signal, retainResult }) => {
      retainResult!(result);
      retained();
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { result, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { now: () => clock, supervisorAlive: () => true },
  );
  const identity = await prepared(peer, d);
  peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
  await peer.next("start_ack");
  await retainedReady;
  const journal = new ReviewAgentJournal(join(runtimeRoot, "attempts.sqlite"));
  try {
    expect(journal.get(d.attemptId)?.resultDigest).toBe(reviewAgentResultDigest(result));
    peer.send({ version: 1, type: "reconcile", attempts: [identity] });
    expect((await peer.next("reconcile_ack")).attempts[0]?.state).toBe("running");
    peer.socket.destroy();
    clock += 25_001;
    resident.tick();
    const reconnected = new Peer(resident.socketPath);
    await reconnected.next("hello");
    const deadline = performance.now() + 3_000;
    while (journal.get(d.attemptId)?.state !== "drained") {
      if (performance.now() >= deadline) throw new Error("Retained analysis did not drain");
      await Bun.sleep(10);
    }
    reconnected.send({ version: 1, type: "reconcile", attempts: [identity] });
    const entry = (await reconnected.next("reconcile_ack")).attempts[0]!;
    const digest = reviewAgentResultDigest(result);
    expect(digest).not.toBe(reviewAgentResultDigest(expiredWithoutAnalysisResult(identity.descriptorDigest)));
    expect(entry).toMatchObject({
      ...identity,
      state: "drained",
      resultDigest: digest,
      drainReceipt: {
        ...identity,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: "boot-1",
        evidence: "supervisor_drained",
      },
    });
    expect(await reconnected.next("result")).toEqual({
      version: 1,
      type: "result",
      ...identity,
      agentIncarnation: d.agentIncarnation,
      result,
      resultDigest: digest,
    });
  } finally {
    journal.close();
  }
});

test("late exact authorization after drain preserves the shared socket and a running sibling", async () => {
  const d = descriptor();
  const sibling = { ...d, attemptId: "claim-2", jobId: "job-2" };
  const executions: string[] = [];
  const { resident, peer } = await fixture(
    async ({ descriptor, signal }) => {
      executions.push(descriptor.attemptId);
      if (descriptor.attemptId === sibling.attemptId && !signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { now: () => 100 },
  );
  const identity = await prepared(peer, d);
  peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
  await peer.next("start_ack");
  expect(await peer.next("cancel_ack")).toMatchObject({ ...identity, state: "drained" });
  await peer.next("result");

  const siblingIdentity = await prepared(peer, sibling);
  peer.send({
    version: 1,
    type: "direct_start",
    descriptor: sibling,
    descriptorDigest: siblingIdentity.descriptorDigest,
  });
  expect(await peer.next("start_ack")).toMatchObject({ ...siblingIdentity, state: "running" });

  const authorize = {
    version: 1,
    type: "authorize",
    ...identity,
    agentIncarnation: d.agentIncarnation,
    authorizationMs: 5_000,
  } as const;
  peer.send(authorize);
  peer.send({ version: 1, type: "reconcile", attempts: [identity, siblingIdentity] });
  expect((await peer.next("reconcile_ack")).attempts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...identity, state: "drained" }),
      expect.objectContaining({ ...siblingIdentity, state: "running" }),
    ]),
  );
  await peer.next("result"); // Reconciliation replays the unacknowledged result for the drained attempt.

  for (const change of [{ descriptorDigest: "f".repeat(64) }, { agentIncarnation: "boot-2" }]) {
    const incompatible = new Peer(resident.socketPath);
    await incompatible.next("hello");
    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Incompatible authorization did not close the socket")), 1000);
      incompatible.socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    incompatible.send({ ...authorize, ...change });
    await closed;
  }

  peer.send({ version: 1, type: "cancel", ...siblingIdentity, reason: "stop" });
  expect(await peer.next("cancel_ack")).toMatchObject({ ...siblingIdentity, state: "cancelling" });
  expect(await peer.next("result")).toMatchObject(siblingIdentity);
  expect(await peer.next("cancel_ack")).toMatchObject({ ...siblingIdentity, state: "drained" });
  expect(executions).toEqual([d.attemptId, sibling.attemptId]);
});

test("only exact current supervisor evidence emits heartbeats; stale identity cancels no unrelated attempt", async () => {
  let alive = true;
  const { resident, peer } = await fixture(
    async ({ signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    { supervisorAlive: () => alive },
  );
  const d = descriptor();
  const id = await prepared(peer, d);
  peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: id.descriptorDigest });
  await peer.next("start_ack");
  resident.tick();
  expect((await peer.next("heartbeat")).supervisorSequence).toBe(1);
  alive = false;
  resident.tick();
  expect(peer.messages.some((message) => message.type === "heartbeat")).toBe(false);
  const invalid = new Peer(resident.socketPath);
  await invalid.next("hello");
  invalid.send({ version: 1, type: "cancel", ...id, descriptorDigest: "f".repeat(64), reason: "stop" });
  await new Promise<void>((resolve) => invalid.socket.once("close", () => resolve()));
  peer.send({ version: 1, type: "cancel", ...id, reason: "stop" });
  await peer.next("result");
});

test("fixed CLI rejects arbitrary commands and never echoes secret-bearing input", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      fileURLToPath(new URL("../src/cli/bin.ts", import.meta.url)),
      "review-agent",
      "read-file",
      "secret-token-DO-NOT-ECHO",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH } },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("fixed review-agent");
  expect(stderr).not.toContain("secret-token-DO-NOT-ECHO");
});

test("private roots reject symlink and world-readable directories", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "parang-root-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "unsafe"), { mode: 0o755 });
  await chmod(join(root, "unsafe"), 0o755);
  await symlink(join(root, "unsafe"), join(root, "link"));
  await expect(ensurePrivateAgentRoot(join(root, "unsafe"))).rejects.toThrow("0700");
  await expect(ensurePrivateAgentRoot(join(root, "link"))).rejects.toThrow("0700");
  await ensurePrivateAgentRoot(join(root, "private"));
  expect((await lstat(join(root, "private", "evidence"))).mode & 0o777).toBe(0o700);
});

test.skipIf(process.platform !== "linux")(
  "restart recovers original drain from durable independent native supervisor proof, never identity or absence",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const f = await fixture(async () => {
      throw new Error("Recovered work must not relaunch");
    });
    const d = descriptor();
    const digest = reviewAttemptDescriptorDigest(d);
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    journal.prepare(d, 1, "agent-1");
    journal.enterPreparation(d.attemptId, digest, "agent-1");
    const original = journal.start(d, 1, Date.now(), "agent-1").attempt;
    const executionClock = journal.executionClock(d.attemptId, original.descriptorDigest)!;
    journal.close();
    await f.close();
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    // The stand-in names other commits, so supervised commands run and the preparation is rejected.
    const { executor } = await localSource(f.root);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      ...executor,
    };
    let backend = createAgentReviewExecutor(options);
    try {
      expect(backend.recoverDrainProof(original)).toBeNull();
      await expect(backend.prepareDirectSource(d, new AbortController().signal)).rejects.toThrow(
        "metadata does not match",
      );
      const output = await backend.execute({ descriptor: d, signal: new AbortController().signal });
      expect(output.drainProof).toEqual({ waitpidEchild: true, outputEof: true });
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readwrite: true });
      try {
        expect(
          ledger
            .query("SELECT agent_incarnation,descriptor_digest FROM agent_execution_owners WHERE attempt_id=?")
            .get(d.attemptId),
        ).toEqual({ agent_incarnation: "boot-1", descriptor_digest: digest });
        expect(
          ledger.query("SELECT state FROM controller_worktree_executions_v1 WHERE attempt_id=?").all(d.attemptId)
            .length,
        ).toBeGreaterThan(0);
        expect(
          ledger
            .query("SELECT state FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state<>'DRAINED'")
            .all(d.attemptId),
        ).toEqual([]);
        backend.close();
        backend = createAgentReviewExecutor(options);
        expect(backend.recoverDrainProof(original)).toEqual(drainReceipt(original));
        const legacy = { ...d, attemptId: "legacy-without-owner" };
        ledger
          .query("INSERT INTO controller_worktree_executions_v1 VALUES ('legacy-drained',?,'DRAINED')")
          .run(legacy.attemptId);
        expect(
          backend.recoverDrainProof({
            ...original,
            descriptor: legacy,
            descriptorDigest: reviewAttemptDescriptorDigest(legacy),
          }),
        ).toBeNull();
        await expect(backend.execute({ descriptor: legacy, signal: new AbortController().signal })).rejects.toThrow(
          "Cannot reconstruct missing original execution owner",
        );
        expect(
          ledger.query("SELECT * FROM agent_execution_owners WHERE attempt_id=?").get(legacy.attemptId),
        ).toBeNull();
        for (const changed of [{ environmentId: "other" }, { agentIncarnation: "boot-2" }, { attemptId: "absent" }])
          expect(backend.recoverDrainProof({ ...original, descriptor: { ...d, ...changed } })).toBeNull();
        expect(backend.recoverDrainProof({ ...original, descriptorDigest: "f".repeat(64) })).toBeNull();
        const changedAgent = createAgentReviewExecutor({ ...options, agentId: "different-stable-agent" });
        expect(changedAgent.recoverDrainProof(original)).toBeNull();
        changedAgent.close();
        ledger
          .query("INSERT INTO controller_worktree_executions_v1 VALUES ('unresolved-lock',?,'OPEN')")
          .run(d.attemptId);
        expect(backend.recoverDrainProof(original)).toBeNull();
        ledger.query("DELETE FROM controller_worktree_executions_v1 WHERE id='unresolved-lock'").run();
        // A new PID/incarnation cannot claim the original supervisor's execution.
        expect(backend.supervisorAlive(d.attemptId, digest, "boot-2")).toBe(false);
        const noStart = { ...d, attemptId: "no-native-record" };
        const aborter = new AbortController();
        aborter.abort();
        await backend.execute({ descriptor: noStart, signal: aborter.signal });
        expect(
          backend.recoverDrainProof({
            ...original,
            descriptor: noStart,
            descriptorDigest: reviewAttemptDescriptorDigest(noStart),
          }),
        ).toBeNull();
      } finally {
        ledger.close();
      }
      const restarted = await restart(f, { agentIncarnation: "boot-2", recoverDrainProof: backend.recoverDrainProof });
      restarted.peer.send({
        version: 1,
        type: "reconcile",
        attempts: [{ attemptId: d.attemptId, descriptorDigest: digest }],
      });
      expect((await restarted.peer.next("reconcile_ack")).attempts[0]).toEqual({
        attemptId: d.attemptId,
        descriptorDigest: digest,
        state: "drained",
        resultDigest: null,
        executionClock,
        drainReceipt: drainReceipt(original),
      });
      await restarted.close();
      const durable = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      expect(
        durable.reconcile([{ attemptId: d.attemptId, descriptorDigest: digest }]).attempts[0]?.drainReceipt,
      ).toEqual(drainReceipt(original));
      expect(() =>
        durable.markDrained(
          d.attemptId,
          digest,
          { waitpidEchild: true, outputEof: true },
          { ...drainReceipt(original), agentId: "replacement" },
        ),
      ).toThrow("conflicts with durable proof");
      expect(() =>
        durable.markDrained(
          d.attemptId,
          digest,
          { waitpidEchild: true, outputEof: true },
          { ...drainReceipt(original), agentIncarnation: "boot-2" },
        ),
      ).toThrow("conflicts with original execution identity");
      durable.close();
    } finally {
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "native supervisor evidence rejects exited children and reused PIDs",
  async () => {
    const { nativeSupervisorLivenessProbe } = await import("../src/runtime/native-child-process.js");
    let childAlive = true;
    let identity: string | undefined = "starttime-1";
    const alive = nativeSupervisorLivenessProbe(
      123,
      () => childAlive,
      () => identity,
    );
    expect(alive()).toBe(true);
    identity = "starttime-2";
    expect(alive()).toBe(false);
    identity = "starttime-1";
    childAlive = false;
    expect(alive()).toBe(false);
    childAlive = true;
    identity = undefined;
    expect(alive()).toBe(false);
  },
);

for (const scenario of [
  "diagnostic-success",
  "diagnostic-session-failure",
  "diagnostic-parse-failure",
  "diagnostic-base-rejected",
  "diagnostic-base-missing",
  "diagnostic-head-rejected",
  "diagnostic-invalid-result",
  "checkpoint-session-write",
  "checkpoint-session-fsync",
  "checkpoint-parse-write",
  "checkpoint-parse-fsync",
  "checkpoint-stop-session-write",
  "checkpoint-stop-session-fsync",
  "operator-stop",
  "sandbox-stop",
  "sandbox-partial-socket",
  "sandbox-independent-error",
  "ordinary-stop",
  "authorization-expiry",
  "partial-stdout",
  "partial-socket",
  "failure-races-stop",
] as const) {
  test.skipIf(process.platform !== "linux")(
    `real analysis supervisor preserves ${scenario} disposition`,
    async () => {
      const f = await fixture(async () => {
        throw new Error("not used");
      });
      await f.close();
      const { headSha, baseSha, executor, environment } = await localSource(f.root);
      const marker = join(f.root, "analysis-barrier");
      const checkpointScenario = scenario.startsWith("checkpoint-");
      const operatorStop = scenario === "operator-stop" || scenario.startsWith("checkpoint-stop-");
      const diagnosticScenario = scenario.startsWith("diagnostic-") || (checkpointScenario && !operatorStop);
      const validAnalysis = {
        schemaVersion: 2,
        headSha,
        baseSha,
        verdict: "APPROVED",
        summary: "Reviewed",
        findings: [],
        verification: [],
        limitations: [],
        axes: Object.fromEntries(
          ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "fixture" }]),
        ),
      };
      // #380: a valid terminal handoff whose analysis the worker rejects at the parse boundary.
      const wrongSha = "d".repeat(headSha.length);
      const withoutBase = Object.fromEntries(Object.entries(validAnalysis).filter(([key]) => key !== "baseSha"));
      const terminalAnalysis =
        scenario === "diagnostic-parse-failure"
          ? "{}"
          : scenario === "diagnostic-base-rejected"
            ? JSON.stringify({ ...validAnalysis, baseSha: wrongSha })
            : scenario === "diagnostic-base-missing"
              ? JSON.stringify(withoutBase)
              : scenario === "diagnostic-head-rejected"
                ? JSON.stringify({ ...validAnalysis, headSha: wrongSha })
                : scenario === "diagnostic-invalid-result"
                  ? JSON.stringify({ ...validAnalysis, schemaVersion: 1 })
                  : JSON.stringify(validAnalysis);
      const expectedDiagnostic: Partial<Record<typeof scenario, string>> = {
        "diagnostic-success": "",
        "diagnostic-session-failure": "Review execution analysis_process_failed",
        // Binding is checked head first, so an empty object names headSha.
        "diagnostic-parse-failure": "result_rejected:v1:commit_binding:headSha",
        "diagnostic-base-rejected": "result_rejected:v1:commit_binding:baseSha",
        "diagnostic-base-missing": "result_rejected:v1:commit_binding:baseSha",
        "diagnostic-head-rejected": "result_rejected:v1:commit_binding:headSha",
        // schema_version shares the binding message locally but is not a commit binding field.
        "diagnostic-invalid-result": "result_rejected:v1:invalid_result",
      };
      const diagnosticChild = `
        import { writeFileSync } from 'node:fs';
        import { ReviewDiagnosticsObserver } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/gjc-review-diagnostics.ts", import.meta.url)))};
        import { sendReviewTerminalAnalysis } from ${JSON.stringify(fileURLToPath(new URL("../src/runtime/review-terminal-handoff.ts", import.meta.url)))};
        const observer = new ReviewDiagnosticsObserver((snapshot) => writeFileSync(process.env.PARANG_REVIEW_DIAGNOSTIC_PATH, JSON.stringify(snapshot)));
        observer.finish(${JSON.stringify(scenario === "diagnostic-session-failure" ? "error" : "completed")}, ${scenario !== "diagnostic-session-failure"});
        if (${scenario !== "diagnostic-session-failure"}) await sendReviewTerminalAnalysis(process.env.PARANG_REVIEW_TERMINAL_SOCKET, ${JSON.stringify(terminalAnalysis)});
        process.exit(${scenario === "diagnostic-session-failure" ? 1 : 0});
      `;
      const analysis = diagnosticScenario
        ? diagnosticChild
        : scenario === "failure-races-stop"
          ? `process.stdout.write('x'.repeat(200000)); setInterval(() => {}, 1000);`
          : scenario === "partial-socket"
            ? `import { writeFileSync } from 'node:fs'; import { createConnection } from 'node:net'; const s = createConnection(process.env.PARANG_REVIEW_TERMINAL_SOCKET); s.on('error', () => {}); s.on('connect', () => s.end(Buffer.from([0, 0]))); s.on('close', () => { writeFileSync(${JSON.stringify(marker)}, 'partial socket received'); }); setInterval(() => {}, 1000);`
            : `import { writeFileSync, writeSync } from 'node:fs'; ${operatorStop ? `const { ReviewDiagnosticsObserver } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/gjc-review-diagnostics.ts", import.meta.url)))}); const observer = new ReviewDiagnosticsObserver((snapshot) => writeFileSync(process.env.PARANG_REVIEW_DIAGNOSTIC_PATH, JSON.stringify(snapshot))); observer.finish('aborted');` : ""} ${scenario === "partial-stdout" ? "writeSync(1, 'partial output');" : ""} writeFileSync(${JSON.stringify(marker)}, 'running'); setInterval(() => {}, 1000);`;
      const script = `
      import { mock, spyOn } from 'bun:test';
      import * as fs from 'node:fs';
      import { join } from 'node:path';
      import { createHash } from 'node:crypto';
      import { writeFile, access } from 'node:fs/promises';
      import { createConnection } from 'node:net';
      const options = JSON.parse(process.env.RESIDENT_OPTIONS);
      let freeBytes = 10 * 1024 ** 3;
      mock.module(${JSON.stringify(fileURLToPath(new URL("../src/runtime/gjc-review-sandbox.ts", import.meta.url)))}, () => ({
        buildGjcReviewSandbox: async ({ cwd, terminalSocket }) => {
          // The disk limit ends with the checkout: a full disk must not stop a review that runs.
          freeBytes = 0;
          ${scenario === "diagnostic-success" ? "await Bun.sleep(600);" : ""}
          if (process.env.SANDBOX_BARRIER === '1') {
            if (process.env.SANDBOX_PARTIAL === '1') await new Promise((resolve, reject) => {
              const s = createConnection(terminalSocket); s.on('error', reject);
              s.on('connect', () => s.end(Buffer.from([0, 0]))); s.on('close', resolve);
            });
            await writeFile(process.env.BARRIER_PATH, 'sandbox setup waiting');
            for (;;) { try { await access(process.env.RELEASE_PATH); break; } catch { await Bun.sleep(10); } }
            if (process.env.SANDBOX_ERROR === '1') throw new Error('independent setup failure');
          }
          return { command: process.execPath,
          args: ['--eval', process.env.ANALYSIS_CHILD], environment: {}, checkout: cwd,
          provider: { credentials: '', directory: join(options.runtimeRoot, 'provider'), cleanup: async () => {
            if (process.env.RACE_FAILURE === '1') {
              await writeFile(process.env.BARRIER_PATH, 'failure already observed');
              for (;;) { try { await access(process.env.RELEASE_PATH); break; } catch { await Bun.sleep(10); } }
            }
          } } };
        }
      }));
      const { acquireNativeFileLock } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/native-child-process.ts", import.meta.url)))});
      const { createAgentReviewExecutor } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/agent-review-execution.ts", import.meta.url)))});
      const { ResidentReviewAgent } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/resident-review-agent.ts", import.meta.url)))});
      const lock = await acquireNativeFileLock(join(options.runtimeRoot, 'native.lock'), 0);
      const backend = createAgentReviewExecutor({ runtimeRoot: options.runtimeRoot, agentId: options.agentId,
        agentDir: join(options.runtimeRoot, 'provider'), lockFd: lock.fd, ...JSON.parse(process.env.EXECUTOR_OPTIONS),
        freeBytes: () => freeBytes });
      const execute = async (input) => {
        if (!process.env.CHECKPOINT_STAGE) return backend.execute(input);
        const temporary = join(options.runtimeRoot, 'workspaces', '.review-diagnostics',
          createHash('sha256').update(input.descriptor.attemptId).digest('hex') + '.json.tmp');
        const originalOpen = fs.openSync, originalWrite = fs.writeFileSync, originalSync = fs.fsyncSync, originalClose = fs.closeSync;
        let temporaryFd, targetFd, injected = false;
        const open = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
          const fd = originalOpen(path, flags, mode);
          if (path === temporary) temporaryFd = fd;
          return fd;
        });
        const write = spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
          if (!injected && args[0] === temporaryFd && typeof args[1] === 'string') {
            const record = JSON.parse(args[1]);
            if (record.stage === process.env.CHECKPOINT_STAGE && record.outcome === 'running') {
              if (process.env.CHECKPOINT_FAILURE === 'write') {
                originalWrite(args[0], args[1].slice(0, 12));
                injected = true;
                originalWrite(process.env.INJECTION_MARKER, 'write');
                throw new Error('injected checkpoint write failure');
              }
              targetFd = args[0];
            }
          }
          return originalWrite(...args);
        });
        const sync = spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
          if (!injected && fd === targetFd) {
            injected = true;
            originalWrite(process.env.INJECTION_MARKER, 'fsync');
            throw new Error('injected checkpoint fsync failure');
          }
          return originalSync(fd);
        });
        const close = spyOn(fs, 'closeSync').mockImplementation((fd) => {
          if (fd === temporaryFd) temporaryFd = undefined;
          if (fd === targetFd) targetFd = undefined;
          return originalClose(fd);
        });
        try { return await backend.execute(input); }
        finally { close.mockRestore(); sync.mockRestore(); write.mockRestore(); open.mockRestore(); }
      };
      const resident = new ResidentReviewAgent({ ...options, ...backend, execute });
      await resident.listen(); console.log('ready');
    `;
      const child = Bun.spawn([process.execPath, "--eval", script], {
        stdout: "pipe",
        stderr: "inherit",
        env: {
          ...process.env,
          ...environment,
          EXECUTOR_OPTIONS: JSON.stringify(executor),
          RESIDENT_OPTIONS: JSON.stringify({
            ...f.resident.options,
            capabilities: ["ready", "admission-fence-v1", "operator-requeue-v1"],
          }),
          ANALYSIS_CHILD: analysis,
          RACE_FAILURE: scenario === "failure-races-stop" ? "1" : "0",
          SANDBOX_BARRIER: scenario.startsWith("sandbox-") ? "1" : "0",
          SANDBOX_PARTIAL: scenario === "sandbox-partial-socket" ? "1" : "0",
          SANDBOX_ERROR: scenario === "sandbox-independent-error" ? "1" : "0",
          BARRIER_PATH: marker,
          RELEASE_PATH: join(f.root, "release"),
          CHECKPOINT_STAGE: checkpointScenario ? (scenario.includes("-parse-") ? "parse" : "session") : "",
          CHECKPOINT_FAILURE: scenario.endsWith("-fsync") ? "fsync" : "write",
          INJECTION_MARKER: join(f.root, "checkpoint-injected"),
        },
      });
      cleanups.push(async () => {
        child.kill("SIGKILL");
        await child.exited;
      });
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
      reader.releaseLock();
      const peer = new Peer(f.resident.socketPath);
      await peer.next("hello");
      const d = {
        ...atCommits(descriptor(), headSha, baseSha),
        limits: {
          ...descriptor().limits,
          // Long enough to reach the analysis, then left to expire without renewal.
          authorizationMs: scenario === "authorization-expiry" ? 25_000 : 60_000,
        },
      };
      const identity = await prepared(peer, d, 15_000);
      peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
      expect((await peer.next("start_ack")).state).toBe("running");
      if (diagnosticScenario) {
        const result = await peer.next("result", 15_000);
        expect(result.result.category).toBe(
          scenario === "diagnostic-success" || checkpointScenario ? "analysis_completed" : "analysis_process_failed",
        );
        if (!checkpointScenario) {
          // Exact closed token or generic text: no rule detail, path, returned SHA or raw output on the wire.
          expect(result.result.diagnostic).toBe(expectedDiagnostic[scenario]!);
          expect(result.result.analysis).toBe(scenario === "diagnostic-success" ? terminalAnalysis : null);
          expect(JSON.stringify(result)).not.toContain(wrongSha);
          expect(result.resultDigest).toBe(reviewAgentResultDigest(result.result));
        }
        const diagnosticPath = join(
          f.runtimeRoot,
          "workspaces",
          ".review-diagnostics",
          `${sha256Hex(d.attemptId)}.json`,
        );
        const diagnostic = JSON.parse(await readFile(diagnosticPath, "utf8"));
        expect(diagnostic).toMatchObject({
          stage: scenario === "diagnostic-session-failure" ? "session" : "parse",
          outcome: scenario === "diagnostic-success" || checkpointScenario ? "completed" : "failed",
          execution: {
            stage: "terminal",
            outcome: scenario === "diagnostic-session-failure" ? "error" : "completed",
            terminalAssistantAccepted: scenario !== "diagnostic-session-failure",
          },
        });
        // The precise rule and location stay in the worker-local diagnostic only.
        if (scenario === "diagnostic-base-rejected" || scenario === "diagnostic-base-missing")
          expect(diagnostic).toMatchObject({
            resultRejected: true,
            resultRejectionRule: "commit_binding",
            resultRejectionPath: "baseSha",
          });
        if (scenario === "diagnostic-invalid-result")
          expect(diagnostic).toMatchObject({
            resultRejected: true,
            resultRejectionRule: "schema_version",
            resultRejectionPath: "schemaVersion",
          });
        if (checkpointScenario) {
          expect(await readFile(join(f.root, "checkpoint-injected"), "utf8")).toBe(
            scenario.endsWith("-fsync") ? "fsync" : "write",
          );
          expect(await Bun.file(`${diagnosticPath}.tmp`).exists()).toBeFalse();
          expect(result.result.analysis).toBe(
            JSON.stringify({
              schemaVersion: 2,
              headSha,
              baseSha,
              verdict: "APPROVED",
              summary: "Reviewed",
              findings: [],
              verification: [],
              limitations: [],
              axes: Object.fromEntries(
                ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [
                  axis,
                  { verdict: "APPROVED", coverage: "fixture" },
                ]),
              ),
            }),
          );
          expect(result.resultDigest).toBe(reviewAgentResultDigest(result.result));
        }
        const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
        try {
          expect(journal.get(d.attemptId)?.result).toEqual(result.result);
        } finally {
          journal.close();
        }
        return;
      }
      const barrierDeadline = performance.now() + 15_000;
      while (!(await Bun.file(marker).exists())) {
        if (performance.now() >= barrierDeadline) throw new Error(`Analysis barrier not reached: ${scenario}`);
        await Bun.sleep(10);
      }
      let connected = peer;
      let observedResult: Extract<ReviewAgentMessage, { type: "result" }> | undefined;
      if (scenario === "authorization-expiry") {
        peer.send({ version: 1, type: "reconcile", attempts: [identity] });
        expect((await peer.next("reconcile_ack")).attempts[0]?.state).toBe("running");
        peer.socket.destroy();
        const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
        try {
          const deadline = performance.now() + 40_000;
          while (journal.get(d.attemptId)?.state !== "drained") {
            if (performance.now() >= deadline) throw new Error("Expired native execution did not drain");
            await Bun.sleep(20);
          }
        } finally {
          journal.close();
        }
        connected = new Peer(f.resident.socketPath);
        await connected.next("hello");
      } else {
        peer.send({
          version: 1,
          type: "cancel",
          ...identity,
          reason: scenario === "ordinary-stop" ? "stop" : "operator_requeue",
        });
        await peer.next("cancel_ack");
        if (scenario === "failure-races-stop" || scenario.startsWith("sandbox-"))
          await writeFile(join(f.root, "release"), "continue");
        if (!operatorStop && scenario !== "sandbox-stop") {
          observedResult = await peer.next("result");
          expect(observedResult.result.category).not.toBe("analysis_completed");
        }
        await peer.next("cancel_ack");
      }
      connected.send({
        version: 1,
        type: "reconcile",
        attempts: [identity],
        admissionFence: true,
        operatorRequeue: true,
      });
      const entry = (await connected.next("reconcile_ack")).attempts[0]!;
      const expiredResult = expiredWithoutAnalysisResult(identity.descriptorDigest);
      const expiredDigest = reviewAgentResultDigest(expiredResult);
      if (scenario === "authorization-expiry") {
        expect(entry.state).toBe("drained");
        expect(entry.resultDigest).toBe(expiredDigest);
        expect(await connected.next("result")).toEqual({
          version: 1,
          type: "result",
          ...identity,
          agentIncarnation: d.agentIncarnation,
          result: expiredResult,
          resultDigest: expiredDigest,
        });
      } else if (scenario === "ordinary-stop") {
        if (!observedResult) throw new Error("Ordinary stop did not produce a result");
        expect(observedResult.resultDigest).not.toBe(expiredDigest);
        expect(entry.resultDigest).toBe(observedResult.resultDigest);
      }
      expect(entry.drainReceipt).toMatchObject({
        ...identity,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: "boot-1",
        evidence: "supervisor_drained",
      });
      if (operatorStop || scenario === "sandbox-stop") {
        expect(entry.resultDigest).toBeNull();
        expect(entry.admissionReceipt).toMatchObject({ decision: "admitted", closedNoResult: true });
      } else {
        expect(entry.resultDigest).not.toBeNull();
        expect(entry.admissionReceipt?.closedNoResult).toBe(false);
      }
      if (operatorStop) {
        const diagnosticPath = join(
          f.runtimeRoot,
          "workspaces",
          ".review-diagnostics",
          `${sha256Hex(d.attemptId)}.json`,
        );
        const diagnostic = JSON.parse(await readFile(diagnosticPath, "utf8"));
        expect(diagnostic).toMatchObject({
          stage: "session",
          outcome: "cancelled",
          execution: { stage: "terminal", outcome: "aborted", terminalAssistantAccepted: false },
        });
        if (checkpointScenario) {
          expect(await readFile(join(f.root, "checkpoint-injected"), "utf8")).toBe(
            scenario.endsWith("-fsync") ? "fsync" : "write",
          );
          expect(await Bun.file(`${diagnosticPath}.tmp`).exists()).toBeFalse();
          const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
          try {
            expect(journal.get(d.attemptId)?.state).toBe("drained");
            expect(journal.get(d.attemptId)?.result).toBeNull();
          } finally {
            journal.close();
          }
          expect(connected.messages.some((message) => message.type === "result")).toBeFalse();
        }
      }
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readonly: true });
      try {
        expect(
          ledger
            .query(
              "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state='OPEN'",
            )
            .get(d.attemptId),
        ).toEqual({ count: 0 });
        if (scenario === "sandbox-stop" || scenario === "sandbox-partial-socket")
          expect(
            ledger
              .query(
                "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state='NOT_STARTED'",
              )
              .get(d.attemptId),
          ).toEqual({ count: 1 });
      } finally {
        ledger.close();
      }
    },
    60_000,
  );
}

test.skipIf(process.platform !== "linux")(
  "real executor drains operator cancellation without manufacturing a result",
  async () => {
    const inheritedRoot = process.env.PARANG_REQUEUE_EXECUTOR_TEST_ROOT;
    if (!inheritedRoot) {
      const root = await realpath(await mkdtemp(join(tmpdir(), "parang-requeue-executor-")));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      // Preparation runs normally; the first checkout command then blocks until it is cancelled.
      const source = await localSource(
        root,
        `case "$PWD" in *workspaces*) printf started > '${join(root, "started")}'; exec /bin/sleep 30 ;; esac`,
      );
      const child = Bun.spawn(
        [process.execPath, "test", fileURLToPath(import.meta.url), "-t", "real executor drains operator cancellation"],
        {
          env: {
            ...process.env,
            ...source.environment,
            PARANG_REQUEUE_EXECUTOR_TEST_ROOT: root,
            EXECUTOR_OPTIONS: JSON.stringify(source.executor),
            TEST_COMMITS: JSON.stringify([source.headSha, source.baseSha]),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
      return;
    }
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const { OperatorRequeueAbort } = await import("../src/runtime/review-agent-journal.js");
    const root = inheritedRoot;
    await ensurePrivateAgentRoot(join(root, "agent"));
    const marker = join(root, "started");
    const lock = await acquireNativeFileLock(join(root, "lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: join(root, "agent"),
      agentId: "agent-1",
      agentDir: join(root, "provider"),
      lockFd: lock.fd,
      ...JSON.parse(process.env.EXECUTOR_OPTIONS!),
    });
    const aborter = new AbortController();
    const retained: unknown[] = [];
    const [headSha, baseSha] = JSON.parse(process.env.TEST_COMMITS!) as [string, string];
    const d = atCommits(descriptor(), headSha, baseSha);
    await backend.prepareDirectSource(d, aborter.signal);
    try {
      const execution = backend.execute({
        descriptor: d,
        signal: aborter.signal,
        retainResult: (result) => retained.push(result),
      });
      const deadline = Date.now() + 5000;
      while (true) {
        try {
          await lstat(marker);
          break;
        } catch {
          if (Date.now() > deadline) throw new Error("supervised process did not start");
          await Bun.sleep(20);
        }
      }
      aborter.abort(new OperatorRequeueAbort("operator requeue"));
      const output = await execution;
      expect(output.result).toBeNull();
      expect(output.drainProof).toEqual({ waitpidEchild: true, outputEof: true });
      expect(retained).toEqual([]);
    } finally {
      aborter.abort();
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "direct backend prepares exact local evidence, replays, rejects another host, and discards custody",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const { verifyReviewObjectGraph } = await import("../src/runtime/review-object-transfer.js");
    const f = await fixture(async () => {
      throw new Error("unused");
    });
    await f.close();
    const source = join(f.root, "source");
    const bin = join(f.root, "bin");
    const home = join(f.root, "home");
    await mkdir(source);
    await mkdir(bin);
    await mkdir(home);
    const git = async (...args: string[]) => {
      const child = Bun.spawn(["/usr/bin/git", ...args], {
        cwd: source,
        env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) throw new Error(`fixture git failed: ${stderr}`);
      return stdout.trim();
    };
    await git("init", "--quiet");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(source, "file"), "common\n");
    await git("add", "file");
    await git("commit", "--quiet", "-m", "common");
    const mergeBaseSha = await git("rev-parse", "HEAD");
    await writeFile(join(source, "file"), "head\n");
    await git("commit", "--quiet", "-am", "head");
    const headSha = await git("rev-parse", "HEAD");
    await git("checkout", "--quiet", "--detach", mergeBaseSha);
    await writeFile(join(source, "base"), "base\n");
    await git("add", "base");
    await git("commit", "--quiet", "-m", "base");
    const baseSha = await git("rev-parse", "HEAD");
    const d: ReviewAttemptDescriptor = {
      ...descriptor(),
      headSha,
      baseSha,
      sourceIdentity: {
        host: "github.example",
        owner: "acme",
        name: "widgets",
        repositoryNodeId: "R_fixture123",
        pullRequestNumber: 23,
        headSha,
        baseSha,
      },
    };
    const metadata = JSON.stringify({
      number: 23,
      state: "open",
      head: { sha: headSha },
      base: { sha: baseSha, ref: "main", repo: { full_name: "acme/widgets", node_id: "R_fixture123" } },
    });
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const ghLog = join(f.root, "gh.log");
    const fetchLog = join(f.root, "fetch.log");
    await writeFile(ghLog, "");
    await writeFile(fetchLog, "");
    await writeFile(
      join(bin, "gh"),
      `#!/bin/sh\n[ "$*" = 'api repos/acme/widgets/pulls/23 --method GET --hostname github.example' ] || exit 1\nprintf 'metadata\\n' >> ${quote(ghLog)}\nprintf '%s\\n' ${quote(metadata)}\n`,
      { mode: 0o700 },
    );
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\ngitdir=\nfetch=\nurl=\nfor arg do\n  case "$arg" in\n    --git-dir=*) gitdir="\${arg#--git-dir=}" ;;\n    fetch) fetch=1 ;;\n    https://*) url="$arg" ;;\n  esac\ndone\nif [ -n "$fetch" ]; then\n  [ "$url" = 'https://github.example/acme/widgets.git' ] && [ -n "$gitdir" ] || exit 1\n  printf 'fetch\\n' >> ${quote(fetchLog)}\n  exec /bin/cp -R ${quote(join(source, ".git", "objects"))}/. "$gitdir/objects/"\nfi\n[ -z "$url" ] || exit 1\nexec /usr/bin/git "$@"\n`,
      { mode: 0o700 },
    );
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      approvedSourceHost: "github.example",
      environment: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
    };
    let backend = createAgentReviewExecutor(options);
    const signal = new AbortController().signal;
    const evidenceDir = join(f.runtimeRoot, "evidence", d.attemptId);
    // The native helper resolves executables on its inherited service PATH.
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${bin}:/usr/bin:/bin`;
      await backend.prepareDirectSource(d, signal);
      expect(await verifyReviewObjectGraph({ gitDir: join(evidenceDir, "repository.git"), headSha, baseSha })).toEqual({
        headSha,
        baseSha,
        mergeBaseSha,
      });
      const firstFetches = await readFile(fetchLog, "utf8");
      const firstMetadata = await readFile(ghLog, "utf8");
      expect(firstFetches).toBe("fetch\n");
      expect(firstMetadata).toBe("metadata\nmetadata\n");
      await backend.prepareDirectSource(d, signal);
      expect(await readFile(fetchLog, "utf8")).toBe(firstFetches);
      expect(await readFile(ghLog, "utf8")).toBe(firstMetadata);
      const otherHost: ReviewAttemptDescriptor = {
        ...d,
        attemptId: "other-host",
        pullRequestUrl: "https://other.example/acme/widgets/pull/23",
        sourceIdentity: { ...d.sourceIdentity!, host: "other.example" },
      };
      await expect(backend.prepareDirectSource(otherHost, signal)).rejects.toThrow();
      expect(await readFile(fetchLog, "utf8")).toBe(firstFetches);
      expect(await readFile(ghLog, "utf8")).toBe(firstMetadata);
      await expect(lstat(join(f.runtimeRoot, "evidence", otherHost.attemptId))).rejects.toThrow();
      const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"), { readonly: true });
      try {
        expect(
          ledger
            .query(
              "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state='DRAINED'",
            )
            .get(d.attemptId),
        ).not.toEqual({ count: 0 });
        expect(
          ledger
            .query(
              "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state NOT IN ('DRAINED','NOT_STARTED')",
            )
            .get(d.attemptId),
        ).toEqual({ count: 0 });
      } finally {
        ledger.close();
      }
      expect(backend.supervisorAlive(d.attemptId, reviewAttemptDescriptorDigest(d), d.agentIncarnation)).toBe(false);
      backend.close();
      backend = createAgentReviewExecutor(options);
      const custody = new Database(join(f.runtimeRoot, "supervisors.sqlite"));
      try {
        const before = { ...d, attemptId: "reserved-before-command" };
        const beforeDir = join(f.runtimeRoot, "evidence", before.attemptId);
        const digest = reviewAttemptDescriptorDigest(before);
        const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
        try {
          const attempt = journal.prepare(before, 1, options.agentId).attempt;
          custody
            .query("INSERT INTO agent_execution_owners VALUES (?,?,?,?,?)")
            .run(before.attemptId, before.environmentId, options.agentId, before.agentIncarnation, digest);
          expect(backend.fenceRecoveredPreparation(attempt, "new-incarnation")).toBeNull();
          const nonce = crypto.randomUUID();
          await mkdir(beforeDir, { mode: 0o700 });
          await writeFile(join(beforeDir, ".direct-owner"), nonce, { mode: 0o600 });
          custody
            .query("INSERT INTO agent_direct_evidence(attempt_id,nonce) VALUES (?,?)")
            .run(before.attemptId, nonce);
          await expect(backend.discardPreparedSource(before)).rejects.toThrow("supervisor custody");
          expect(backend.fenceRecoveredPreparation(attempt, "new-incarnation")?.evidence).toBe("not_started");
          const stat = await lstat(beforeDir, { bigint: true });
          custody
            .query("UPDATE agent_direct_evidence SET release_identity=? WHERE attempt_id=?")
            .run(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`, before.attemptId);
          const quarantine = join(f.runtimeRoot, "evidence", `.discard-${nonce}`);
          await rename(beforeDir, quarantine);
          await rm(join(quarantine, ".direct-owner"));
          await writeFile(beforeDir, "new");
          backend.close();
          backend = createAgentReviewExecutor(options);
          await backend.discardPreparedSource(before);
          await expect(lstat(quarantine)).rejects.toThrow();
          expect(await readFile(beforeDir, "utf8")).toBe("new");
          await rm(beforeDir);
          // Restore the persisted state immediately after unlink and before finalization.
          custody
            .query("INSERT INTO agent_direct_evidence(attempt_id,nonce,release_identity) VALUES (?,?,?)")
            .run(before.attemptId, nonce, `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`);
          backend.close();
          backend = createAgentReviewExecutor(options);
          await backend.discardPreparedSource(before);
          expect(
            custody.query("SELECT nonce FROM agent_direct_evidence WHERE attempt_id=?").get(before.attemptId),
          ).toBeNull();
        } finally {
          journal.close();
        }
        custody.query("INSERT INTO controller_worktree_executions_v1 VALUES ('pending',?,'OPEN')").run(d.attemptId);
        await expect(backend.discardPreparedSource(d)).rejects.toThrow("supervisor custody");
        expect((await lstat(evidenceDir)).isDirectory()).toBeTrue();
        custody.exec("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id='pending'");
      } finally {
        custody.close();
      }
      await expect(backend.discardPreparedSource({ ...d, jobId: "other" })).rejects.toThrow();
      const discard = backend.discardPreparedSource(d);
      await expect(backend.execute({ descriptor: d, signal })).rejects.toThrow();
      await discard;
      await expect(lstat(evidenceDir)).rejects.toThrow();
      await mkdir(evidenceDir, { mode: 0o700 });
      await writeFile(join(evidenceDir, "foreign"), "untouched");
      await expect(backend.discardPreparedSource(d)).rejects.toThrow();
      expect(await readFile(join(evidenceDir, "foreign"), "utf8")).toBe("untouched");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      backend.close();
      lock();
    }
  },
  30_000,
);

for (const crash of [
  "queued",
  "before owner",
  "recovery before owner",
  "command without owner",
  "after reservation",
  "recovery after reservation",
  "empty directory",
  "partial marker",
  "open command",
] as const)
  test.skipIf(process.platform !== "linux")(`restart settles direct preparation interrupted at ${crash}`, async () => {
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const f = await fixture(async () => {
      throw new Error("An interrupted preparation must never execute");
    });
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const options = {
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      approvedSourceHost: "approved.example",
      environment: { PATH: "/usr/bin:/bin", HOME: f.root },
    };
    const base = descriptor();
    const d: ReviewAttemptDescriptor = {
      ...base,
      // Preflight rejects this host right after the owner is installed and before any command.
      sourceIdentity: {
        host: "github.example",
        owner: "acme",
        name: "widgets",
        repositoryNodeId: "R_fixture123",
        pullRequestNumber: 23,
        headSha: base.headSha,
        baseSha: base.baseSha,
      },
    };
    const digest = reviewAttemptDescriptorDigest(d);
    const directory = join(f.runtimeRoot, "evidence", d.attemptId);
    const ledgerPath = join(f.runtimeRoot, "supervisors.sqlite");
    await f.close();
    const before = createAgentReviewExecutor(options);
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    journal.prepare(d, 1, options.agentId);
    if (crash !== "queued") journal.enterPreparation(d.attemptId, digest, options.agentId);
    journal.close();
    if (crash !== "queued" && !crash.endsWith("owner"))
      await expect(before.prepareDirectSource(d, new AbortController().signal)).rejects.toThrow("not configured");
    before.close();
    if (crash === "empty directory" || crash === "partial marker") await mkdir(directory, { mode: 0o700 });
    const ledger = new Database(ledgerPath);
    if (crash === "partial marker") {
      const { nonce } = ledger
        .query<{ nonce: string }, [string]>("SELECT nonce FROM agent_direct_evidence WHERE attempt_id=?")
        .get(d.attemptId)!;
      await writeFile(join(directory, ".direct-owner"), nonce.slice(0, 7), { mode: 0o600 });
    }
    const commandMayRun = crash === "open command" || crash === "command without owner";
    if (commandMayRun)
      ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES ('open',?,'OPEN')").run(d.attemptId);
    ledger.close();

    if (crash.startsWith("recovery")) {
      // The first restart commits the native fence and dies before the journal commits.
      const recovering = createAgentReviewExecutor(options);
      const interrupted = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
      const attempt = interrupted.get(d.attemptId)!;
      expect(recovering.fenceRecoveredPreparation(attempt, "boot-1b", true)?.evidence).toBe("not_started");
      interrupted.close();
      recovering.close();
    }
    const backend = createAgentReviewExecutor(options);
    const restarted = new ResidentReviewAgent({
      ...f.resident.options,
      ...backend,
      execute: f.resident.options.execute,
      agentIncarnation: "boot-2",
    });
    try {
      await restarted.listen();
      const state = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readonly: true });
      const row = state.query("SELECT state FROM agent_attempts WHERE attempt_id=?").get(d.attemptId);
      const decision = state
        .query("SELECT decision,closed_no_result FROM agent_admission_decisions WHERE attempt_id=?")
        .get(d.attemptId);
      state.close();
      expect(row).toEqual({ state: commandMayRun ? "unresolved" : "drained" });
      // A queued attempt must go through its own recovery, which leaves this separate native record.
      const custody = new Database(ledgerPath, { readonly: true });
      expect(custody.query("SELECT attempt_id FROM agent_execution_unknown_fences").all()).toEqual(
        crash === "queued" ? [{ attempt_id: d.attemptId }] : [],
      );
      custody.close();
      if (crash !== "queued")
        expect(decision).toEqual(
          commandMayRun ? { decision: "open", closed_no_result: 0 } : { decision: "never_admit", closed_no_result: 1 },
        );
      await expect(lstat(directory)).rejects.toThrow("ENOENT");
      const launch = backend.prepareDirectSource(d, new AbortController().signal);
      if (crash === "command without owner") await expect(launch).rejects.toThrow("missing original execution owner");
      else await expect(launch).rejects.toThrow(commandMayRun ? "not configured" : "admission is closed");
      // A directory that this attempt did not write is never removed.
      if (crash === "after reservation") {
        await mkdir(directory, { mode: 0o700 });
        await writeFile(join(directory, "foreign"), "untouched");
        await expect(backend.discardPreparedSource(d)).rejects.toThrow("identity mismatch");
        expect(await readFile(join(directory, "foreign"), "utf8")).toBe("untouched");
      }
    } finally {
      await restarted.close();
      backend.close();
      lock();
    }
  });

test.skipIf(process.platform !== "linux")(
  "an interrupted direct reservation keeps its nonce and never claims other directories",
  async () => {
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const f = await fixture(async () => {
      throw new Error("Must not execute");
    });
    await f.close();
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
      approvedSourceHost: "approved.example",
      environment: { PATH: "/usr/bin:/bin", HOME: f.root },
    });
    const ledger = new Database(join(f.runtimeRoot, "supervisors.sqlite"));
    const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
    try {
      const base = descriptor();
      const { headSha, baseSha } = base;
      const d: ReviewAttemptDescriptor = {
        ...base,
        sourceIdentity: {
          host: "github.example",
          owner: "acme",
          name: "widgets",
          repositoryNodeId: "R_fixture123",
          pullRequestNumber: 23,
          headSha,
          baseSha,
        },
      };
      const attempt = journal.prepare(d, 1, "agent-1").attempt;
      // Still queued: the queue marker's own recovery decides, so no owner is invented here.
      expect(backend.fenceRecoveredPreparation(attempt, "boot-2", false)).toBeNull();
      expect(ledger.query("SELECT 1 FROM agent_execution_owners").all()).toEqual([]);
      // Queued recovery keeps its fence to itself even if the queue marker is lost afterwards.
      const queued = { ...d, attemptId: "queued-fence" };
      const queuedAttempt = { ...attempt, descriptor: queued, descriptorDigest: reviewAttemptDescriptorDigest(queued) };
      expect(
        backend.cancelUnknown({
          attemptId: queued.attemptId,
          descriptorDigest: queuedAttempt.descriptorDigest,
          environmentId: queued.environmentId,
          agentId: "agent-1",
          agentIncarnation: queued.agentIncarnation,
        })?.evidence,
      ).toBe("not_started");
      expect(backend.fenceRecoveredPreparation(queuedAttempt, "boot-2", true)).toBeNull();

      const nonce = () =>
        ledger
          .query<{ nonce: string }, [string]>("SELECT nonce FROM agent_direct_evidence WHERE attempt_id=?")
          .get(d.attemptId)!.nonce;
      const prepare = () => backend.prepareDirectSource(d, new AbortController().signal);
      await expect(prepare()).rejects.toThrow("not configured");
      const reserved = nonce();
      await expect(prepare()).rejects.toThrow("not configured");
      expect(nonce()).toBe(reserved);

      const directory = join(f.runtimeRoot, "evidence", d.attemptId);
      const marker = join(directory, ".direct-owner");
      await mkdir(directory, { mode: 0o700 });
      ledger.query("INSERT INTO agent_execution_no_start_fences VALUES (?)").run(d.attemptId);
      await writeFile(marker, "not-the-nonce", { mode: 0o600 });
      await expect(backend.discardPreparedSource(d)).rejects.toThrow("identity mismatch");
      await rm(marker);
      // Once a command was admitted, only the complete marker proves ownership.
      ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES ('done',?,'DRAINED')").run(d.attemptId);
      await expect(backend.discardPreparedSource(d)).rejects.toThrow("identity mismatch");
      await writeFile(marker, reserved, { mode: 0o600 });
      await backend.discardPreparedSource(d);
      await expect(lstat(directory)).rejects.toThrow("ENOENT");
    } finally {
      journal.close();
      ledger.close();
      backend.close();
      lock();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "real backend verifies evidence under native supervision and distinguishes never-started cancellation",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const root = await realpath(await mkdtemp(join(tmpdir(), "parang-backend-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await ensurePrivateAgentRoot(join(root, "agent"));
    const { headSha, baseSha, executor } = await localSource(root);
    const d = atCommits(descriptor(), headSha, baseSha);
    const lock = await acquireNativeFileLock(join(root, "lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: join(root, "agent"),
      agentId: "agent-1",
      agentDir: join(root, "provider"),
      lockFd: lock.fd,
      ...executor,
    });
    try {
      await backend.prepareDirectSource(d, new AbortController().signal);
      // The checkout is real, but no provider is installed to analyze it.
      const output = await backend.execute({
        descriptor: d,
        signal: new AbortController().signal,
      });
      expect(output.result?.category).toBe("environment_fault");
      expect(output.drainProof).toEqual({ waitpidEchild: true, outputEof: true });
      const aborter = new AbortController();
      aborter.abort();
      const cancelled = await backend.execute({
        descriptor: { ...d, attemptId: "not-started" },
        signal: aborter.signal,
      });
      expect(cancelled.drainProof).toEqual({ notStarted: true });
      expect(cancelled.result?.category).toBe("environment_fault");
      expect(backend.supervisorAlive("claim-1", reviewAttemptDescriptorDigest(d), "boot-1")).toBe(false);
    } finally {
      backend.close();
      lock();
    }
  },
);

interface ResidentBridge extends ComputeSshSession {
  readonly socket: Socket;
}

type ResidentHello = Extract<ReviewAgentMessage, { type: "hello" }>;
type ResidentReadinessVerification = (
  environment: ComputeEnvironment,
  residentHello: ResidentHello,
  signal: AbortSignal,
) => Promise<void>;

function connectResidentTransport(socketPath: string): ResidentBridge {
  const socket = connect(socketPath);
  let closed = false;
  let finished = false;
  let finishExit!: (result: { exitCode: number; stderr: string }) => void;
  const exited = new Promise<{ exitCode: number; stderr: string }>((resolve) => {
    finishExit = resolve;
  });
  const finish = (result: { exitCode: number; stderr: string }) => {
    if (finished) return;
    finished = true;
    finishExit(result);
  };
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      socket.on("data", (bytes) => {
        try {
          controller.enqueue(typeof bytes === "string" ? Buffer.from(bytes) : bytes);
        } catch {}
      });
      socket.on("error", (error) => {
        try {
          controller.error(error);
        } catch {}
        finish({ exitCode: 255, stderr: String(error) });
      });
      socket.once("close", () => {
        try {
          controller.close();
        } catch {}
        finish({ exitCode: 255, stderr: "resident bridge closed" });
      });
    },
    cancel() {
      socket.destroy();
    },
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    if (socket.destroyed) return;
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.destroy();
    });
  };
  return {
    socket,
    stdout,
    exited,
    write: async (bytes) => {
      if (closed || socket.destroyed) throw new Error("Resident bridge closed");
      await new Promise<void>((resolve, reject) => {
        socket.write(bytes, (error) => (error ? reject(error) : resolve()));
      });
    },
    close,
  };
}

function seedRemoteResidentAttempt(database: ParangDatabase) {
  const repositories = new Repositories(database);
  const at = new Date().toISOString();
  const connection = { host: "fixture", entrypoint: "/opt/parang/bin/parang" };
  const pinnedHostKey = { publicKey: "ssh-ed25519 fixture", fingerprint: "SHA256:fixture" };
  repositories.upsertRepository({
    id: "repo",
    provider: "github",
    externalId: "owner/repo",
    owner: "owner",
    name: "repo",
    defaultBranch: "main",
  });
  database.sqlite
    .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,pinned_host_key_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',1,3,0,2,?,?,?,?)`)
    .run(JSON.stringify(connection), JSON.stringify(pinnedHostKey), at, at);
  database.sqlite
    .query(`INSERT INTO review_jobs
      (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at,started_at,claim_token,heartbeat_at,lease_expires_at)
      VALUES ('job','repo',1,?,?,?,'RUNNING',?,?,'attempt',?,?)`)
    .run("1".repeat(40), "2".repeat(40), "c".repeat(64), at, at, at, new Date(Date.now() + 60_000).toISOString());
  database.sqlite
    .query(`INSERT INTO review_runs (id,job_id,attempt,state,started_at,environment_id)
      VALUES ('attempt','job',1,'RUNNING',?,'remote')`)
    .run(at);
  const configuration = {
    connection,
    pinnedHostKey,
    effectiveExecutionMode: "native" as const,
    effectiveWslDistribution: null,
  };
  database.sqlite
    .query(`INSERT INTO compute_environment_reservations
      (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,agent_incarnation,descriptor_digest,started_at,reserved_at,updated_at)
      VALUES ('attempt','job','remote',2,?,'RESERVED',NULL,NULL,NULL,NULL,?,?)`)
    .run(JSON.stringify(configuration), at, at);
  return { repositories, connection, pinnedHostKey };
}

test("#444-resident journal-only reconnect revalidation cannot clear a persistent readiness fault", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "parang-resident-")));
  const runtimeRoot = join(root, "agent");
  const policyDigest = "a".repeat(64);
  const runtimeVersion = "test-runtime";
  const expectedHello = {
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    runtimeVersion,
    sdkVersion: COMPUTE_SDK_VERSION,
    policyDigest,
    presets: ["review-luna"],
  };
  let ready = true;
  let preparations = 0;
  const resident = new ResidentReviewAgent({
    runtimeRoot,
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    runtimeVersion,
    sdkVersion: COMPUTE_SDK_VERSION,
    policyDigest,
    runtimeDigest: computeRuntimeDigest(runtimeVersion, COMPUTE_SDK_VERSION),
    presets: ["review-luna"],
    capabilities: [...COMPUTE_REQUIRED_CAPABILITIES],
    laneLimit: 3,
    prepareDirectSource: async () => {
      preparations++;
      if (!ready) throw new Error("provider readiness failed");
    },
    execute: async () => ({
      result: failedResult,
      drainProof: { waitpidEchild: true, outputEof: true },
    }),
  });
  const database = new ParangDatabase(":memory:");
  const bridges: ResidentBridge[] = [];
  const verifications: {
    environment: ComputeEnvironment;
    hello: ResidentHello;
    signal: AbortSignal;
  }[] = [];
  let manager: ComputeSessionManager | undefined;
  const monotonicClock = Math.floor(performance.now());
  let executionDurationMs: number | undefined;
  try {
    await resident.listen();
    const { repositories } = seedRemoteResidentAttempt(database);
    const store = repositories.computeEnvironments;
    const landing: ComputeLanding = {
      kind: "linux",
      facts: { os: "linux", architecture: "x86_64", libc: "glibc", kernelRelease: "6.1" },
    };
    const verifyResidentReadiness: ResidentReadinessVerification = async (environment, residentHello, signal) => {
      verifications.push({ environment, hello: residentHello, signal });
      expect(environment.id).toBe("remote");
      expect(residentHello).toMatchObject(expectedHello);
      expect(residentHello.capabilities).toEqual(expect.arrayContaining([...COMPUTE_REQUIRED_CAPABILITIES]));
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBeFalse();
      if (!ready) throw new Error("provider readiness failed");
    };
    const options: ComputeSessionManagerOptions & {
      verifyResidentReadiness: ResidentReadinessVerification;
    } = {
      store,
      monotonicNow: () => monotonicClock,
      policyDigest,
      readPreset: async () => "review-luna",
      runtimeVersion,
      hasLiveClaim: (jobId, claimToken) => repositories.hasLiveReviewClaim(jobId, claimToken),
      hasCurrentClaim: (jobId, claimToken) => repositories.hasCurrentReviewClaim(jobId, claimToken),
      heartbeat: (jobId, claimToken, evidence) => repositories.heartbeatRemoteReviewJob(jobId, claimToken, evidence),
      readAcceptedResult: (claimToken) => repositories.readAcceptedComputeResult(claimToken),
      readNegativeResult: (claimToken) => repositories.readNegativeComputeResult(claimToken),
      recordNegativeResult: (receipt) => repositories.recordNegativeComputeResult(receipt),
      cancelUnrestoredAttempt: (jobId, claimToken) => repositories.cancelUnrestoredComputeAttempt(jobId, claimToken),
      convergeRemoteReviewDrain: (proof) => repositories.convergeRemoteReviewDrain(proof),
      readOrphanResult: (claimToken) => repositories.readOrphanComputeResult(claimToken),
      recordOrphanResult: (receipt) => repositories.recordOrphanComputeResult(receipt),
      startExecutionClock: (input) => {
        executionDurationMs = input.durationMs;
        return repositories.startReviewExecutionClock(input);
      },
      recordExecutionExtension: (input) => repositories.recordReviewExtensionGrant(input),
      readExecutionExtension: (jobId, claimToken) => repositories.getReviewExtensionGrant(jobId, claimToken),
      readExecutionDecision: (jobId, claimToken) => repositories.getReviewExtensionDecision(jobId, claimToken),
      recordExecutionExtensionRejection: (input) => repositories.recordReviewExtensionRejection(input),
      resolveEndpoint: async (endpoint) => endpoint,
      probeLanding: async () => ({ landing, unavailableDistributions: [] }),
      discoverEntrypoint: async (config) => {
        if (config.entrypoint === undefined) throw new Error("Resident fixture requires a configured entrypoint");
        return config.entrypoint;
      },
      connect: async () => {
        const bridge = connectResidentTransport(resident.socketPath);
        bridges.push(bridge);
        return bridge;
      },
      verifyResidentReadiness,
      responseTimeoutMs: 500,
      livenessTimeoutMs: 30_000,
      reconnectGraceMs: 30_000,
      reconnectBaseMs: 1,
      reconnectMaxMs: 2,
      random: () => 0.5,
      pollIntervalMs: 60_000,
    };
    const sessionManager = new ComputeSessionManager(options);
    manager = sessionManager;
    const sessions = (
      sessionManager as unknown as {
        sessions: Map<
          string,
          {
            channel?: unknown;
            attachment?: number;
            hello?: ResidentHello;
            journalReconciled?: boolean;
            admissionQuarantined?: true;
            failures: number;
          }
        >;
      }
    ).sessions;
    const session = () => [...sessions.values()][0];
    const state = () => {
      const environment = store.get("remote");
      const current = session();
      return {
        environment:
          environment === null
            ? null
            : {
                status: environment.status,
                diagnostic: environment.diagnostic,
                onlineLanes: environment.onlineLanes,
                availableLanes: environment.availableLanes,
                configuredLanes: environment.configuredLanes,
                reserved: environment.reserved,
                unresolved: environment.unresolved,
              },
        session:
          current === undefined
            ? null
            : {
                hasChannel: current.channel !== undefined,
                attachment: current.attachment ?? null,
                journalReconciled: current.journalReconciled === true,
                admissionQuarantined: current.admissionQuarantined === true,
                failures: current.failures,
                hello: current.hello ?? null,
              },
        bridges: bridges.length,
        preparations,
        verifications: verifications.length,
        ready,
      };
    };
    const waitFor = async (label: string, condition: () => boolean, timeoutMs = 2_000): Promise<void> => {
      const deadline = performance.now() + timeoutMs;
      while (!condition()) {
        if (performance.now() >= deadline)
          throw new Error(`${label} timed out after ${timeoutMs}ms: ${JSON.stringify(state())}`);
        await Bun.sleep(2);
      }
    };
    const pollUntil = async (label: string, condition: () => boolean, timeoutMs = 2_000): Promise<void> => {
      const deadline = performance.now() + timeoutMs;
      while (!condition()) {
        if (performance.now() >= deadline)
          throw new Error(`${label} timed out after ${timeoutMs}ms: ${JSON.stringify(state())}`);
        await sessionManager.poll();
        if (condition()) return;
        await Bun.sleep(2);
      }
    };

    await sessionManager.poll();
    await waitFor("initial resident reconciliation", () => store.get("remote")?.status === "ready");
    expect(session()?.hello).toMatchObject(expectedHello);
    expect(session()?.hello?.capabilities).toEqual(expect.arrayContaining([...COMPUTE_REQUIRED_CAPABILITIES]));
    expect(store.get("remote")?.availableLanes).toBeGreaterThan(0);
    const initialVerifications = verifications.length;

    const input: RemoteReviewComputeInput = {
      jobId: "job",
      attemptId: "attempt",
      environmentId: "remote",
      agentIncarnation: "incarnation",
      repository: { id: "repo", host: "github.com", owner: "owner", name: "repo" },
      repositoryNodeId: "R_123",
      pullRequestNumber: 1,
      pullRequestUrl: "https://github.com/owner/repo/pull/1",
      headSha: "1".repeat(40),
      baseSha: "2".repeat(40),
      policyDigest,
      admissionDigest: "e".repeat(64),
      preset: "review-luna",
      readonlyContext: "Admitted context",
      deadline: new Date(Date.now() + 30_000).toISOString(),
      signal: new AbortController().signal,
    };
    const outcome = await sessionManager.execute(input);
    expect(executionDurationMs).toBeDefined();
    expect(outcome).toEqual({
      kind: "environment_fault",
      reason: "Remote executor reported an environment fault",
      postResultDeadlinePerfNow: monotonicClock + executionDurationMs!,
    });
    // The resident preparation passed before the fault was observed.
    expect(preparations).toBe(1);
    await waitFor(
      "environment fault quarantine",
      () =>
        store.get("remote")?.status === "blocked" &&
        store.get("remote")?.diagnostic === "Executor reported an environment fault" &&
        store.listReservations("remote")[0]?.state === "RELEASED",
    );
    expect(store.get("remote")).toMatchObject({ status: "blocked", onlineLanes: 0, availableLanes: 0 });

    // Inject a persistent provider readiness fault into the same surviving resident process.
    ready = false;
    const firstAttachment = session()?.attachment;
    await bridges[0]!.close();
    await waitFor("resident attachment detach", () => session()?.channel === undefined);
    await pollUntil("resident reconnect and journal reconciliation", () => {
      const current = session();
      return (
        bridges.length >= 2 &&
        current?.channel !== undefined &&
        current.hello !== undefined &&
        current.journalReconciled === true
      );
    });
    const reconnected = session();
    expect(bridges.length).toBeGreaterThanOrEqual(2);
    expect(reconnected?.channel).toBeDefined();
    expect(reconnected?.journalReconciled).toBeTrue();
    expect(reconnected?.attachment).toBeGreaterThan(firstAttachment ?? 0);
    expect(reconnected?.hello).toMatchObject(expectedHello);
    expect(reconnected?.hello?.capabilities).toEqual(expect.arrayContaining([...COMPUTE_REQUIRED_CAPABILITIES]));
    expect(store.get("remote")).toMatchObject({ status: "blocked", onlineLanes: 0, availableLanes: 0 });
    expect(store.get("remote")?.diagnostic).toBeTruthy();
    expect(preparations).toBe(1);

    // Journal-only revalidation must not clear quarantine while resident readiness is still faulted.
    await pollUntil(
      "quarantine revalidation attempt",
      () => verifications.length > initialVerifications || store.get("remote")?.status === "ready",
    );
    const environment = store.get("remote");
    expect({
      status: environment?.status,
      onlineLanes: environment?.onlineLanes,
      availableLanes: environment?.availableLanes,
      diagnostic: environment?.diagnostic,
    }).toMatchObject({ status: "blocked", onlineLanes: 0, availableLanes: 0 });
    expect(environment?.diagnostic).toBeTruthy();
    expect(verifications.length).toBeGreaterThan(initialVerifications);
    const verification = verifications.at(-1);
    expect(verification?.environment.id).toBe("remote");
    expect(verification?.hello).toMatchObject(expectedHello);
    expect(verification?.signal).toBeInstanceOf(AbortSignal);
    expect(verification?.signal.aborted).toBeFalse();
    expect(preparations).toBe(1);
  } finally {
    await manager?.stop().catch(() => {});
    await Promise.allSettled(bridges.map((bridge) => bridge.close()));
    database.close();
    await resident.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("an upgraded resident drops the old bundle spool and still replays a retained 0.5.4 result", async () => {
  const f = await fixture(async () => {
    throw new Error("A retained result must not execute again");
  });
  await f.close();
  const d = legacyDescriptor();
  const id = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const resultDigest = reviewAgentResultDigest(failedResult);
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    const { attempt } = journal.start(d, 1, Date.now(), "agent-1");
    const result = {
      version: 1,
      type: "result",
      ...id,
      agentIncarnation: "boot-1",
      result: failedResult,
      resultDigest,
    };
    journal.recordResult({ ...result, version: 1, type: "result" });
    journal.markDrained(
      d.attemptId,
      id.descriptorDigest,
      { waitpidEchild: true, outputEof: true },
      drainReceipt(attempt),
    );
    const spool = join(f.runtimeRoot, "transfers");
    await mkdir(spool, { mode: 0o700 });
    await writeFile(join(spool, `${d.attemptId}.bundle`), "old controller bundle", { mode: 0o600 });
    const { peer } = await restart(f);
    await expect(lstat(spool)).rejects.toThrow();
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    expect((await peer.next("reconcile_ack")).attempts[0]).toMatchObject({ ...id, state: "drained", resultDigest });
    expect(await peer.next("result")).toMatchObject(result);
    peer.send({ version: 1, type: "result_ack", ...id, resultDigest });
    peer.send({ version: 1, type: "reconcile", attempts: [id] });
    await peer.next("reconcile_ack");
    expect(journal.get(d.attemptId)).toMatchObject({ state: "drained", resultAcknowledged: true, result: null });
  } finally {
    journal.close();
  }
});

test("#456 pipe-held past attachment is reaped without disturbing a live successor or its running attempt", async () => {
  let clock = 0;
  const finish = Promise.withResolvers<void>();
  let executionSignal: AbortSignal | undefined;
  const { resident, peer: orphan } = await fixture(
    async ({ signal }) => {
      executionSignal = signal;
      await finish.promise;
      return { result: failedResult, drainProof: { waitpidEchild: true, outputEof: true } };
    },
    {
      now: () => clock,
      capabilities: ["ready", "execution-clock-v1", "direct-source-v1"],
      supervisorAlive: () => true,
      prepareDirectSource: async () => {},
    },
  );
  try {
    // The controller that owned this attachment is gone, but a stale SSH pipe
    // still holds the attach process's stdio open. No EOF or close ever reaches
    // the resident, so its socket stays open and silent after the last frame.
    orphan.send({ version: 1, type: "reconcile", attempts: [] });
    await orphan.next("reconcile_ack");

    // A later controller attaches normally, authenticates, and starts work.
    const active = new Peer(resident.socketPath);
    await active.next("hello");
    const base = directDescriptor("orphan-successor");
    const d: ReviewAttemptDescriptor = {
      ...base,
      deadlineMs: Date.now() + 1_200_000,
      limits: { ...base.limits, timeoutMs: 900_000, authorizationMs: 300_000 },
    };
    const identity = {
      attemptId: d.attemptId,
      descriptorDigest: reviewAttemptDescriptorDigest(d),
    };
    const sync = async () => {
      active.send({ version: 1, type: "reconcile", attempts: [identity] });
      expect((await active.next("reconcile_ack")).attempts[0]).toMatchObject({
        ...identity,
        state: "running",
      });
    };
    active.send({
      version: 1,
      type: "direct_prepare",
      descriptor: d,
      descriptorDigest: identity.descriptorDigest,
    });
    expect(await active.next("direct_ready")).toEqual({ version: 1, type: "direct_ready", ...identity });
    active.send({
      version: 1,
      type: "direct_start",
      descriptor: d,
      descriptorDigest: identity.descriptorDigest,
    });
    expect(await active.next("start_ack")).toMatchObject({ ...identity, state: "running" });
    await sync();

    // A healthy controller reconciles at least every 10 s and extends its
    // authority lease while the attempt runs. Ten minutes without any frame
    // is far beyond the controller's liveness contract yet bounded.
    const orphanReapBoundMs = 600_000;
    for (let elapsed = 10_000; elapsed <= orphanReapBoundMs && !orphan.socket.destroyed; elapsed += 10_000) {
      clock = elapsed;
      await sync();
      resident.tick();
      if (orphan.socket.destroyed) break;
      const heartbeat = await active.next("heartbeat");
      active.send({
        version: 1,
        type: "authorize",
        ...identity,
        agentIncarnation: d.agentIncarnation,
        authorizationMs: 300_000,
        supervisorSequence: heartbeat.supervisorSequence,
      });
      await sync();
    }
    const orphanClosed = orphan.socket.destroyed
      ? true
      : await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(orphan.socket.destroyed), 500);
          orphan.socket.once("close", () => {
            clearTimeout(timer);
            resolve(true);
          });
        });

    expect(executionSignal?.aborted).toBe(false);
    expect(active.socket.destroyed).toBe(false);
    expect(orphanClosed).toBe(true);
    expect(
      active.received.some((message) => message.type === "cancel_ack" && message.attemptId === identity.attemptId),
    ).toBe(false);

    finish.resolve();
    const result = await active.next("result");
    expect(result).toMatchObject(identity);
    expect(active.socket.destroyed).toBe(false);
  } finally {
    finish.resolve();
  }
}, 20_000);

async function heldDiagnosticDrainProofReader(
  f: Awaited<ReturnType<typeof fixture>>,
  ledgerPath: string,
): Promise<(attempt: ReviewAgentAttempt) => ReviewAgentDrainReceipt | null> {
  if (process.platform === "linux") {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const lock = await acquireNativeFileLock(join(f.root, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: f.runtimeRoot,
      agentId: "agent-1",
      agentDir: join(f.root, "provider"),
      lockFd: lock.fd,
    });
    cleanups.push(async () => {
      backend.close();
      lock();
    });
    return (attempt) => backend.recoverDrainProof(attempt);
  }
  // The production native owner imports Linux libc; keep the ledger-only check on other hosts.
  return (attempt) => {
    const { descriptor: d, descriptorDigest } = attempt;
    if (descriptorDigest !== reviewAttemptDescriptorDigest(d)) return null;
    const native = new Database(ledgerPath, { readonly: true, strict: true });
    try {
      const owner = native
        .query<
          { environment_id: string; agent_id: string; agent_incarnation: string; descriptor_digest: string },
          [string]
        >(
          "SELECT environment_id, agent_id, agent_incarnation, descriptor_digest FROM agent_execution_owners WHERE attempt_id=?",
        )
        .get(d.attemptId);
      if (
        !owner ||
        owner.environment_id !== d.environmentId ||
        owner.agent_id !== "agent-1" ||
        owner.agent_incarnation !== d.agentIncarnation ||
        owner.descriptor_digest !== descriptorDigest
      )
        return null;
      const rows = native
        .query<{ state: string }, [string]>("SELECT state FROM controller_worktree_executions_v1 WHERE attempt_id=?")
        .all(d.attemptId);
      if (
        rows.some((row) => row.state !== "DRAINED" && row.state !== "NOT_STARTED") ||
        !rows.some((row) => row.state === "DRAINED")
      )
        return null;
      return {
        attemptId: d.attemptId,
        descriptorDigest,
        environmentId: owner.environment_id,
        agentId: owner.agent_id,
        agentIncarnation: owner.agent_incarnation,
        evidence: "supervisor_drained",
      };
    } finally {
      native.close();
    }
  };
}

async function startBoundedFifoSafetyWriter(fifoPath: string, statusPath: string, fallbackMs = 2000) {
  const script = `
    import { closeSync, constants, openSync, writeFileSync } from "node:fs";
    const fifo = process.env.FIFO_PATH;
    const status = process.env.FIFO_STATUS;
    const writeStatus = (value) => writeFileSync(status, value, { mode: 0o600 });
    const deadline = Date.now() + Number(process.env.FIFO_FALLBACK_MS);
    writeStatus("ready");
    await Bun.sleep(Number(process.env.FIFO_FALLBACK_MS));
    for (;;) {
      try {
        const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
        closeSync(fd);
        writeStatus("connected");
        process.exit(0);
      } catch {}
      if (Date.now() >= deadline + 2000) {
        try {
          const fd = openSync(fifo, constants.O_WRONLY);
          closeSync(fd);
          writeStatus("connected");
        } catch {
          writeStatus("expired");
        }
        process.exit(0);
      }
      await Bun.sleep(10);
    }
  `;
  const child = Bun.spawn([process.execPath, "--eval", script], {
    env: {
      ...process.env,
      FIFO_PATH: fifoPath,
      FIFO_STATUS: statusPath,
      FIFO_FALLBACK_MS: String(fallbackMs),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  await waitForFile(statusPath, true, 3000);
  expect(await readFile(statusPath, "utf8")).toBe("ready");
  return child;
}

async function heldDiagnosticRecoverySetup(drainedIndexes: readonly number[] = [0]) {
  const { createReviewDiagnosticStore } = await import("../src/runtime/review-diagnostic-store.js");
  const f = await fixture(async () => {
    throw new Error("Recovered work must never execute");
  });
  await f.close();
  const workspaceRoot = join(f.runtimeRoot, "workspaces");
  const result = {
    category: "analysis_completed" as const,
    analysis: "reviewed",
    diagnostic: "fixture",
    sourceDigest: "c".repeat(64),
    synthesisDigest: "e".repeat(64),
  };
  const resultDigest = reviewAgentResultDigest(result);
  const attempts: {
    readonly attemptId: string;
    readonly descriptor: ReviewAttemptDescriptor;
    readonly digest: string;
    readonly receipt: ReviewAgentDrainReceipt;
  }[] = [];
  const journal = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    for (let index = 0; index < 32; index++) {
      const attemptId = `held-diagnostic-${index}`;
      const d: ReviewAttemptDescriptor = { ...descriptor(), attemptId, jobId: `job-${attemptId}` };
      const digest = reviewAttemptDescriptorDigest(d);
      startPreparedAttempt(journal, d, 1, "agent-1");
      journal.recordResult({
        version: 1,
        type: "result",
        attemptId,
        descriptorDigest: digest,
        agentIncarnation: d.agentIncarnation,
        result,
        resultDigest,
      });
      const receipt: ReviewAgentDrainReceipt = {
        attemptId,
        descriptorDigest: digest,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
        evidence: "supervisor_drained",
      };
      journal.markDrained(attemptId, digest, { waitpidEchild: true, outputEof: true }, receipt);
      attempts.push({ attemptId, descriptor: d, digest, receipt });
      const checkout = join(workspaceRoot, attemptId);
      await mkdir(checkout, { mode: 0o700 });
      await mkdir(join(checkout, ".git"), { mode: 0o700 });
      await writeFile(
        join(checkout, ".git", agentWorktreeMarkerName),
        agentWorktreeMarker(d.environmentId, attemptId, digest),
        { mode: 0o600 },
      );
      await writeFile(join(checkout, "held.txt"), attemptId, { mode: 0o600 });
      await mkdir(join(f.runtimeRoot, "evidence", attemptId), { mode: 0o700 });
    }
  } finally {
    journal.close();
  }
  const candidate = attempts[0]!;
  const ledgerPath = join(f.runtimeRoot, "supervisors.sqlite");
  await writeFile(ledgerPath, "", { mode: 0o600 });
  const ledger = new Database(ledgerPath, { create: false, readwrite: true, strict: true });
  try {
    ledger.exec(`CREATE TABLE controller_worktree_executions_v1 (
      id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('OPEN','DRAINED','NOT_STARTED'))
    );
    CREATE TABLE agent_execution_owners (
      attempt_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      agent_incarnation TEXT NOT NULL, descriptor_digest TEXT NOT NULL
    ) STRICT;`);
    for (const [index, a] of attempts.entries()) {
      ledger
        .query("INSERT INTO agent_execution_owners VALUES (?,?,?,?,?)")
        .run(a.attemptId, a.descriptor.environmentId, "agent-1", a.descriptor.agentIncarnation, a.digest);
      ledger
        .query("INSERT INTO controller_worktree_executions_v1 VALUES (?,?,?)")
        .run(`native-${a.attemptId}`, a.attemptId, drainedIndexes.includes(index) ? "DRAINED" : "OPEN");
    }
  } finally {
    ledger.close();
  }
  const recoverDrainProof = await heldDiagnosticDrainProofReader(f, ledgerPath);
  const reserve = (checkoutName: string) =>
    createReviewDiagnosticStore({
      workspaceRoot,
      checkoutName,
      jobId: `job-${checkoutName}`,
      attemptId: checkoutName,
      headSha: candidate.descriptor.headSha,
      baseSha: candidate.descriptor.baseSha,
      environment: {},
    });
  const diagnosticPath = (attemptId: string) =>
    join(workspaceRoot, ".review-diagnostics", `${sha256Hex(attemptId)}.json`);
  const producerPath = (attemptId: string) =>
    join(workspaceRoot, ".review-diagnostics", `${sha256Hex(attemptId)}.producer`);
  return {
    f,
    workspaceRoot,
    result,
    resultDigest,
    attempts,
    candidate,
    recoverDrainProof,
    reserve,
    diagnosticPath,
    producerPath,
  };
}

test("restart interrupts only exact native-drained HELD diagnostics and restores capacity", async () => {
  const {
    f,
    workspaceRoot,
    result,
    resultDigest,
    attempts,
    candidate,
    recoverDrainProof,
    reserve,
    diagnosticPath,
    producerPath,
  } = await heldDiagnosticRecoverySetup();
  const custody = new AgentWorktreeCustody({
    runtimeRoot: f.runtimeRoot,
    environmentId: "ssh-1",
    agentIncarnation: "boot-1",
  });
  const reader = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    for (const a of attempts) {
      const attempt = reader.get(a.attemptId)!;
      expect(recoverDrainProof(attempt)).toEqual(a.attemptId === candidate.attemptId ? a.receipt : null);
      expect(custody.getCustody(attempt)).toMatchObject({
        attemptId: a.attemptId,
        descriptorDigest: a.digest,
        checkoutName: a.attemptId,
        workspaceRoot,
        custodyDisposition: "normal_success",
        resultDigest,
        drained: a.attemptId === candidate.attemptId,
      });
    }
  } finally {
    reader.close();
    custody.close();
  }
  for (const a of attempts) reserve(a.attemptId);
  expect(() => reserve("fresh-before-restart")).toThrow("Review diagnostic capacity exhausted");
  const restarted = await restart(f, { recoverDrainProof });
  expect(JSON.parse(await readFile(diagnosticPath(candidate.attemptId), "utf8"))).toMatchObject({
    schemaVersion: 1,
    outcome: "interrupted",
    recoveredDuringCleanup: true,
  });
  await expect(lstat(producerPath(candidate.attemptId))).rejects.toThrow();
  for (const a of attempts.slice(1)) {
    expect(JSON.parse(await readFile(diagnosticPath(a.attemptId), "utf8"))).toMatchObject({ outcome: "running" });
    expect((await lstat(producerPath(a.attemptId))).isDirectory()).toBe(true);
    expect(await Bun.file(join(producerPath(a.attemptId), "execution.json")).exists()).toBe(true);
  }
  const fresh = reserve("regular-after-restart");
  fresh.finish("completed");
  expect(JSON.parse(await readFile(fresh.path, "utf8"))).toMatchObject({ outcome: "completed" });
  expect(await Bun.file(fresh.executionPath).exists()).toBeFalse();
  for (const a of attempts) {
    expect(await readFile(join(workspaceRoot, a.attemptId, "held.txt"), "utf8")).toBe(a.attemptId);
    expect(await readFile(join(workspaceRoot, a.attemptId, ".git", agentWorktreeMarkerName), "utf8")).toBe(
      agentWorktreeMarker(a.descriptor.environmentId, a.attemptId, a.digest),
    );
    expect((await lstat(join(f.runtimeRoot, "evidence", a.attemptId))).isDirectory()).toBe(true);
  }
  for (const a of attempts.slice(1)) {
    expect(JSON.parse(await readFile(diagnosticPath(a.attemptId), "utf8"))).toMatchObject({ outcome: "running" });
  }
  await restarted.close();
  const journalDb = new Database(join(f.runtimeRoot, "attempts.sqlite"), { readonly: true });
  try {
    for (const a of attempts) {
      const row = journalDb
        .query<{ state: string; result_json: string; result_digest: string }, [string]>(
          "SELECT state, result_json, result_digest FROM agent_attempts WHERE attempt_id=?",
        )
        .get(a.attemptId)!;
      expect(row.state).toBe("drained");
      expect(row.result_digest).toBe(resultDigest);
      expect(JSON.parse(row.result_json)).toEqual(result);
    }
  } finally {
    journalDb.close();
  }
  const custodyDb = new Database(join(f.runtimeRoot, "worktree-custody.sqlite"), { readonly: true });
  try {
    for (const a of attempts) {
      expect(
        custodyDb
          .query("SELECT state, custody_disposition, result_digest FROM worktrees WHERE attempt_id=?")
          .get(a.attemptId),
      ).toEqual({ state: "HELD", custody_disposition: "normal_success", result_digest: resultDigest });
    }
  } finally {
    custodyDb.close();
  }
});

test("restart preserves an already completed host diagnostic and removes only its producer", async () => {
  const { f, workspaceRoot, attempts, candidate, recoverDrainProof, reserve, diagnosticPath, producerPath } =
    await heldDiagnosticRecoverySetup();
  const custody = new AgentWorktreeCustody({
    runtimeRoot: f.runtimeRoot,
    environmentId: "ssh-1",
    agentIncarnation: "boot-1",
  });
  const reader = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    for (const a of attempts) {
      const attempt = reader.get(a.attemptId)!;
      expect(recoverDrainProof(attempt)).toEqual(a.attemptId === candidate.attemptId ? a.receipt : null);
      expect(custody.getCustody(attempt)).toMatchObject({
        attemptId: a.attemptId,
        descriptorDigest: a.digest,
        checkoutName: a.attemptId,
        workspaceRoot,
        custodyDisposition: "normal_success",
        drained: a.attemptId === candidate.attemptId,
      });
    }
  } finally {
    reader.close();
    custody.close();
  }
  for (const a of attempts) reserve(a.attemptId);
  expect(() => reserve("fresh-before-restart")).toThrow("Review diagnostic capacity exhausted");
  const completedPath = diagnosticPath(candidate.attemptId);
  const running = JSON.parse(await readFile(completedPath, "utf8")) as Record<string, unknown>;
  expect(running.outcome).toBe("running");
  const completedBytes = JSON.stringify({
    ...running,
    outcome: "completed",
    updatedAt: Date.now(),
    durationMs: 1,
  });
  await writeFile(completedPath, completedBytes, { mode: 0o600 });
  expect((await lstat(producerPath(candidate.attemptId))).isDirectory()).toBe(true);
  expect(await Bun.file(join(producerPath(candidate.attemptId), "execution.json")).exists()).toBe(true);
  const restarted = await restart(f, { recoverDrainProof });
  expect(await readFile(completedPath, "utf8")).toBe(completedBytes);
  await expect(lstat(producerPath(candidate.attemptId))).rejects.toThrow();
  for (const a of attempts.slice(1)) {
    expect(JSON.parse(await readFile(diagnosticPath(a.attemptId), "utf8"))).toMatchObject({ outcome: "running" });
    expect((await lstat(producerPath(a.attemptId))).isDirectory()).toBe(true);
    expect(await Bun.file(join(producerPath(a.attemptId), "execution.json")).exists()).toBe(true);
  }
  for (const a of attempts) {
    expect(await readFile(join(workspaceRoot, a.attemptId, "held.txt"), "utf8")).toBe(a.attemptId);
    expect(await readFile(join(workspaceRoot, a.attemptId, ".git", agentWorktreeMarkerName), "utf8")).toBe(
      agentWorktreeMarker(a.descriptor.environmentId, a.attemptId, a.digest),
    );
    expect((await lstat(join(f.runtimeRoot, "evidence", a.attemptId))).isDirectory()).toBe(true);
  }
  await restarted.close();
}, 20_000);

test("restart never blocks on or removes another candidate's FIFO marker", async () => {
  const { f, workspaceRoot, attempts, candidate, recoverDrainProof, reserve, diagnosticPath, producerPath } =
    await heldDiagnosticRecoverySetup([0, 1]);
  const fifoCandidate = attempts[1]!;
  const custody = new AgentWorktreeCustody({
    runtimeRoot: f.runtimeRoot,
    environmentId: "ssh-1",
    agentIncarnation: "boot-1",
  });
  const reader = new ReviewAgentJournal(join(f.runtimeRoot, "attempts.sqlite"));
  try {
    for (const [index, a] of attempts.entries()) {
      const attempt = reader.get(a.attemptId)!;
      expect(recoverDrainProof(attempt)).toEqual(index < 2 ? a.receipt : null);
      expect(custody.getCustody(attempt)).toMatchObject({
        attemptId: a.attemptId,
        descriptorDigest: a.digest,
        checkoutName: a.attemptId,
        workspaceRoot,
        custodyDisposition: "normal_success",
        drained: index < 2,
      });
    }
  } finally {
    reader.close();
    custody.close();
  }
  for (const a of attempts) reserve(a.attemptId);
  expect(() => reserve("fresh-before-restart")).toThrow("Review diagnostic capacity exhausted");
  const markerPath = join(workspaceRoot, fifoCandidate.attemptId, ".git", agentWorktreeMarkerName);
  await rm(markerPath);
  const created = Bun.spawnSync(["mkfifo", markerPath]);
  expect(created.exitCode).toBe(0);
  expect((await lstat(markerPath)).isFIFO()).toBe(true);
  const statusPath = join(f.root, "fifo-writer.status");
  let fifoWriter: ReturnType<typeof Bun.spawn> | undefined;
  let restarted: Awaited<ReturnType<typeof restart>> | undefined;
  try {
    fifoWriter = await startBoundedFifoSafetyWriter(markerPath, statusPath);
    restarted = await restart(f, { recoverDrainProof });
    await Bun.sleep(50);
    expect(await readFile(statusPath, "utf8")).not.toBe("connected");
    expect((await lstat(markerPath)).isFIFO()).toBe(true);
    expect(JSON.parse(await readFile(diagnosticPath(candidate.attemptId), "utf8"))).toMatchObject({
      schemaVersion: 1,
      outcome: "interrupted",
      recoveredDuringCleanup: true,
    });
    await expect(lstat(producerPath(candidate.attemptId))).rejects.toThrow();
    expect(JSON.parse(await readFile(diagnosticPath(fifoCandidate.attemptId), "utf8"))).toMatchObject({
      outcome: "running",
    });
    expect((await lstat(producerPath(fifoCandidate.attemptId))).isDirectory()).toBe(true);
    expect(await Bun.file(join(producerPath(fifoCandidate.attemptId), "execution.json")).exists()).toBe(true);
    for (const a of attempts.slice(2)) {
      expect(JSON.parse(await readFile(diagnosticPath(a.attemptId), "utf8"))).toMatchObject({ outcome: "running" });
      expect((await lstat(producerPath(a.attemptId))).isDirectory()).toBe(true);
      expect(await Bun.file(join(producerPath(a.attemptId), "execution.json")).exists()).toBe(true);
    }
    expect(await readFile(join(workspaceRoot, fifoCandidate.attemptId, "held.txt"), "utf8")).toBe(
      fifoCandidate.attemptId,
    );
    expect((await lstat(join(f.runtimeRoot, "evidence", fifoCandidate.attemptId))).isDirectory()).toBe(true);
  } finally {
    if (fifoWriter?.exitCode === null) fifoWriter.kill("SIGKILL");
    await fifoWriter?.exited;
    await restarted?.close();
  }
}, 20_000);

test.skipIf(process.platform !== "linux")(
  "remote resident forwards its actual execution deadline to the review session with equivalence off",
  async () => {
    const f = await fixture(async () => {
      throw new Error("not used");
    });
    await f.close();
    const { headSha, baseSha, executor, environment } = await localSource(f.root);
    const validAnalysis = {
      schemaVersion: 2,
      headSha,
      baseSha,
      verdict: "APPROVED",
      summary: "Reviewed",
      findings: [],
      verification: [],
      limitations: [],
      axes: Object.fromEntries(
        ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "fixture" }]),
      ),
    };
    const capturedPath = join(f.root, "session-input.json");
    const sessionModule = fileURLToPath(new URL("../src/runtime/gjc-review-session.ts", import.meta.url));
    const script = `
      import { mock } from 'bun:test';
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const options = JSON.parse(process.env.RESIDENT_OPTIONS);
      const sessionModule = ${JSON.stringify(sessionModule)};
      const session = await import(sessionModule);
      mock.module(sessionModule, () => ({
        ...session,
        runGjcReviewSession: async (input) => {
          writeFileSync(process.env.SESSION_CAPTURE, JSON.stringify({
            deadlineAt: input.deadlineAt ?? null,
            policyMode: input.policyMode ?? null,
          }));
          input.diagnostics?.retainTerminalAnalysis?.(process.env.ANALYSIS_TEXT);
          return { stdout: process.env.ANALYSIS_TEXT, stderr: '' };
        },
      }));
      const { acquireNativeFileLock } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/native-child-process.ts", import.meta.url)))});
      const { createAgentReviewExecutor } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/agent-review-execution.ts", import.meta.url)))});
      const { ResidentReviewAgent } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/resident-review-agent.ts", import.meta.url)))});
      const lock = await acquireNativeFileLock(join(options.runtimeRoot, 'native.lock'), 0);
      const backend = createAgentReviewExecutor({
        runtimeRoot: options.runtimeRoot,
        agentId: options.agentId,
        agentDir: join(options.runtimeRoot, 'provider'),
        lockFd: lock.fd,
        ...JSON.parse(process.env.EXECUTOR_OPTIONS),
      });
      const resident = new ResidentReviewAgent({ ...options, ...backend, execute: backend.execute });
      await resident.listen();
      console.log('ready');
    `;
    const child = Bun.spawn([process.execPath, "--eval", script], {
      stdout: "pipe",
      stderr: "inherit",
      env: {
        ...process.env,
        ...environment,
        EXECUTOR_OPTIONS: JSON.stringify(executor),
        RESIDENT_OPTIONS: JSON.stringify(f.resident.options),
        ANALYSIS_TEXT: JSON.stringify(validAnalysis),
        SESSION_CAPTURE: capturedPath,
      },
    });
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
    reader.releaseLock();
    const peer = new Peer(f.resident.socketPath);
    await peer.next("hello");
    const baseDescriptor = descriptor();
    const d = {
      ...atCommits(baseDescriptor, headSha, baseSha),
      limits: { ...baseDescriptor.limits, authorizationMs: 60_000 },
    };
    const identity = await prepared(peer, d, 15_000);
    peer.send({ version: 1, type: "direct_start", descriptor: d, descriptorDigest: identity.descriptorDigest });
    const started = await peer.next("start_ack", 15_000);
    expect(started.state).toBe("running");
    expect(started.executionClock).toBeDefined();
    const result = await peer.next("result", 15_000);
    expect(result.result.category).toBe("analysis_completed");
    const captured = JSON.parse(await readFile(capturedPath, "utf8")) as {
      readonly deadlineAt: number | null;
      readonly policyMode: string | null;
    };
    expect(captured.policyMode === null || captured.policyMode === "v4/off").toBeTrue();
    expect(typeof captured.deadlineAt).toBe("number");
    expect(Number.isSafeInteger(captured.deadlineAt)).toBeTrue();
    expect(captured.deadlineAt!).toBeGreaterThan(0);
    expect(captured.deadlineAt!).toBeLessThanOrEqual(started.executionClock!.deadlineMs);
  },
  60_000,
);
