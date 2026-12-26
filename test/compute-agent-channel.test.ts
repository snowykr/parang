import { expect, spyOn, test } from "bun:test";
import { sha256Hex } from "../src/contracts/canonical.js";
import { COMPUTE_REQUIRED_CAPABILITIES, ComputeAgentChannel } from "../src/runtime/compute-agent-channel.js";
import type { ComputeSshSession } from "../src/runtime/compute-ssh.js";
import {
  encodeReviewAgentFrame,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
  reviewAttemptDescriptorDigest,
} from "../src/runtime/review-agent-protocol.js";

test("aborted writes release callers without releasing in-flight capacity or detaching siblings", async () => {
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  let closeCount = 0;
  const writes: ReviewAgentMessage[] = [];
  const transport: ComputeSshSession = {
    stdout: new ReadableStream<Uint8Array>(),
    exited: new Promise(() => {}),
    close: async () => {
      closeCount++;
    },
    write: async (bytes) => {
      writes.push(new ReviewAgentFrameDecoder().push(bytes)[0]!);
      if (writes.length === 1) await stalled;
    },
  };
  const channel = new ComputeAgentChannel(transport);
  const context = "x".repeat(65_536);
  const descriptor = {
    attemptId: "attempt",
    jobId: "job",
    environmentId: "remote",
    agentIncarnation: "incarnation",
    repositoryId: "repository",
    pullRequestUrl: "https://github.example/acme/widgets/pull/23",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    admissionDigest: "c".repeat(64),
    contextDigest: sha256Hex(context),
    admittedContext: context,
    policyDigest: "d".repeat(64),
    runtimeDigest: "e".repeat(64),
    preset: "review-luna",
    deadlineMs: 1_800_000_000_000,
    limits: { timeoutMs: 60_000, outputBytes: 131_072, authorizationMs: 60_000 },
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
  const bulk: ReviewAgentMessage = {
    version: 1,
    type: "direct_prepare",
    descriptor,
    descriptorDigest: reviewAttemptDescriptorDigest(descriptor),
  };
  const frameBytes = encodeReviewAgentFrame(bulk).length;
  const inFlightAbort = new AbortController();
  const inFlightRemove = spyOn(inFlightAbort.signal, "removeEventListener");
  const inFlightReason = new Error("in-flight cancelled");
  const inFlight = channel.send(bulk, inFlightAbort.signal);
  const inFlightRejection = inFlight.catch((e: unknown) => e);
  inFlightAbort.abort(inFlightReason);
  expect(await inFlightRejection).toBe(inFlightReason);
  expect(inFlightRemove).toHaveBeenCalledTimes(1);

  const queuedAbort = new AbortController();
  const queuedRemove = spyOn(queuedAbort.signal, "removeEventListener");
  const queuedReason = new Error("queued cancelled");
  const queued = channel.send(bulk, queuedAbort.signal);
  const queuedRejection = queued.catch((e: unknown) => e);
  queuedAbort.abort(queuedReason);
  expect(await queuedRejection).toBe(queuedReason);
  expect(queuedRemove).toHaveBeenCalledTimes(1);

  const remaining = Math.floor(2_359_296 / frameBytes) - 1;
  const controllers = Array.from({ length: remaining }, () => new AbortController());
  const pending = controllers.map((controller) => channel.send(bulk, controller.signal));
  await expect(channel.send(bulk)).rejects.toThrow("pending input limit exceeded");
  const cancellations = pending.map((promise) => promise.catch((error: unknown) => error));
  for (const controller of controllers) controller.abort(queuedReason);
  expect(await Promise.all(cancellations)).toEqual(controllers.map(() => queuedReason));

  const sibling: ReviewAgentMessage = {
    version: 1,
    type: "cancel",
    attemptId: "sibling",
    descriptorDigest: "b".repeat(64),
    reason: "stop",
  };
  const siblingWrite = channel.send(sibling);
  expect(closeCount).toBe(0);
  expect(writes).toHaveLength(1);
  release();
  await siblingWrite;
  const completedAbort = new AbortController();
  const completedRemove = spyOn(completedAbort.signal, "removeEventListener");
  await channel.send(bulk, completedAbort.signal);
  expect(completedRemove).toHaveBeenCalledTimes(1);
  expect(writes.map((message) => message.type)).toEqual(["direct_prepare", "cancel", "direct_prepare"]);
  expect(closeCount).toBe(0);
  await channel.close();
});

test("required capabilities include the review progress extension and host preparation pool protocols", () => {
  expect(COMPUTE_REQUIRED_CAPABILITIES).toContain("review_progress_extension_v1");
  expect(COMPUTE_REQUIRED_CAPABILITIES).toContain("host-preparation-pool-v1");
  expect(new Set(COMPUTE_REQUIRED_CAPABILITIES).size).toBe(COMPUTE_REQUIRED_CAPABILITIES.length);
});

test("pre-aborted sends never enter the transport", async () => {
  const writes: Uint8Array[] = [];
  const transport: ComputeSshSession = {
    stdout: new ReadableStream<Uint8Array>(),
    exited: new Promise(() => {}),
    close: async () => {},
    write: async (bytes) => {
      writes.push(bytes);
    },
  };
  const channel = new ComputeAgentChannel(transport);
  const abort = new AbortController();
  const reason = new Error("already cancelled");
  abort.abort(reason);
  await expect(
    channel.send(
      {
        version: 1,
        type: "cancel",
        attemptId: "attempt",
        descriptorDigest: "b".repeat(64),
        reason: "stop",
      },
      abort.signal,
    ),
  ).rejects.toBe(reason);
  expect(writes).toHaveLength(0);
  await channel.close();
});

test("channel failure removes listeners from queued writes", async () => {
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  const transport: ComputeSshSession = {
    stdout: new ReadableStream<Uint8Array>(),
    exited: new Promise(() => {}),
    close: async () => {},
    write: async () => {
      await stalled;
    },
  };
  const channel = new ComputeAgentChannel(transport);
  const message: ReviewAgentMessage = {
    version: 1,
    type: "cancel",
    attemptId: "attempt",
    descriptorDigest: "b".repeat(64),
    reason: "stop",
  };
  const first = channel.send(message);
  const abort = new AbortController();
  const remove = spyOn(abort.signal, "removeEventListener");
  const queued = channel.send(message, abort.signal);
  const rejected = queued.catch((e: unknown) => e);
  await channel.close();
  expect(await rejected).toEqual(new Error("Compute attachment closed"));
  expect(remove).toHaveBeenCalledTimes(1);
  release();
  await first;
});
