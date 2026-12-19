import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "../src/contracts/canonical.js";
import { ComputeAgentChannel, computeRuntimeDigest } from "../src/runtime/compute-agent-channel.js";
import { type ComputeSshConfig, openComputeSshSession } from "../src/runtime/compute-ssh.js";
import { ReviewAgentJournal } from "../src/runtime/review-agent-journal.js";
import {
  type ReviewAgentMessage,
  type ReviewAttemptDescriptor,
  reviewAttemptDescriptorDigest,
} from "../src/runtime/review-agent-protocol.js";
import type { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import type { Repositories } from "../src/storage/repositories.js";
import {
  assertRemoteComputeSshPrerequisites,
  createRemoteComputeSshFixture,
  eventually,
  remoteComputeIntegrationFlag,
} from "./fixtures/remote-compute-sshd.js";

type Message<T extends ReviewAgentMessage["type"]> = Extract<ReviewAgentMessage, { type: T }>;
const responseTimeoutMs = 10_000;

async function exchange<T extends ReviewAgentMessage["type"]>(
  channel: ComputeAgentChannel,
  message: ReviewAgentMessage,
  type: T,
): Promise<Message<T>> {
  const response = channel.waitFor((candidate) => candidate.type === type, responseTimeoutMs);
  try {
    await channel.send(message);
  } catch (error) {
    await channel.close();
    await response.catch(() => {});
    throw error;
  }
  return (await response) as Message<T>;
}
async function attach(config: ComputeSshConfig): Promise<{ channel: ComputeAgentChannel; hello: Message<"hello"> }> {
  const transport = await openComputeSshSession(config, { timeoutMs: 90_000 });
  const channel = new ComputeAgentChannel(transport);
  try {
    const hello = (await channel.waitFor((message) => message.type === "hello", responseTimeoutMs)) as Message<"hello">;
    return { channel, hello };
  } catch (error) {
    await channel.close().catch(() => {});
    const exit = await transport.exited.catch((failure: unknown) => ({ exitCode: -1, stderr: String(failure) }));
    throw new Error(
      `SSH hello failed: ${String(error)}; bridge exit=${exit.exitCode}; stderr=${exit.stderr.slice(-8192)}`,
    );
  }
}
async function rejectedPin(config: ComputeSshConfig): Promise<void> {
  const transport = await openComputeSshSession(config, { timeoutMs: 10_000 });
  try {
    const [output, exit] = await Promise.all([new Response(transport.stdout).arrayBuffer(), transport.exited]);
    expect(output.byteLength).toBe(0);
    expect(exit.exitCode).not.toBe(0);
    expect(exit.stderr).toMatch(
      /HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No .* host key is known/i,
    );
  } finally {
    await transport.close();
  }
}
function observe(store: ComputeEnvironmentStore, id: string, incarnation: string, ready: boolean): void {
  const environment = store.get(id);
  if (!environment) throw new Error("Missing fixture environment");
  expect(
    store.recordObservation(id, {
      configurationRevision: environment.revision,
      agentIncarnation: incarnation,
      status: ready ? "ready" : "offline",
      ready,
      compatible: true,
      reconciled: ready,
      heartbeatAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      diagnostic: "Controlled integration executor observation, not production provider readiness",
    }),
  ).toBeTrue();
}
async function enqueue(repositories: Repositories, number: number): Promise<void> {
  const { policyReviewConfigId } = await import("../src/cli/policy-identity.js");
  const { createDescriptionObservationV1 } = await import("../src/github-user/pr-intent.js");
  const { gjcReviewPolicyDigest } = await import("../src/runtime/gjc-review-session.js");
  const settings = {
    id: "ssh-integration-repo",
    provider: "github" as const,
    externalId: "fixture/widget",
    owner: "fixture",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
  };
  const repository = {
    ...settings,
    githubHost: "github.com",
    reviewConfigId: policyReviewConfigId(settings, "github.com"),
    policyDigest: gjcReviewPolicyDigest(),
  };
  repositories.upsertRepository(repository);
  const description = createDescriptionObservationV1({
    title: `Offline integration ${number}`,
    body: "No GitHub or model call",
  });
  const queued = repositories.recordCiAndEnqueue(repository.id, number, "a".repeat(40), "PASSED", undefined, {
    ciEvaluatorVersion: 1,
    rollupState: "SUCCESS",
    ciPolicyResult: "SATISFIED",
    baseSha: "b".repeat(40),
    reviewConfigId: repository.reviewConfigId,
    policyDigest: repository.policyDigest,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  });
  expect(queued?.state).toBe("QUEUED");
}

// Deliberately not a skipped test in ordinary `bun test`: this suite is registered
// only by the explicit runner, whose prerequisite errors are fatal on every OS.
if (process.env[remoteComputeIntegrationFlag] === "1") {
  test("explicit SSH integration prerequisites are present", assertRemoteComputeSshPrerequisites);

  test("isolated OpenSSH pinning, warm attachment, lost-stream reconciliation, durable native drain, and real DB lane accounting", async () => {
    const { Repositories } = await import("../src/storage/repositories.js");
    const controllerRoot = await mkdtemp("/run/parang-controller-integration-");
    const database = new ParangDatabase(join(controllerRoot, "controller.sqlite"));
    const repositories = new Repositories(database);
    const store = repositories.computeEnvironments;
    let remote = store.add({
      label: "Isolated loopback controlled provider",
      laneLimit: 1,
      priority: 100,
      connection: { host: "127.0.0.1" },
    });
    const fixture = await createRemoteComputeSshFixture(remote.id);
    const channels = new Set<ComputeAgentChannel>();
    let attachmentNumber = 0;
    const open = async (config = fixture.config) => {
      attachmentNumber++;
      try {
        const attached = await attach(config);
        channels.add(attached.channel);
        return attached;
      } catch (error) {
        throw new Error(`Attachment ${attachmentNumber} handshake: ${String(error)}\n${fixture.diagnostics()}`);
      }
    };
    const journal = new ReviewAgentJournal(join(fixture.runtimeRoot, "attempts.sqlite"));
    const ledger = new Database(join(fixture.runtimeRoot, "fixture-supervisors.sqlite"), { readonly: true });
    try {
      remote = store.update(remote.id, remote.revision, {
        connection: {
          host: fixture.config.host,
          user: "root",
          port: fixture.config.port!,
          entrypoint: fixture.config.entrypoint,
          executionMode: "native",
          workspaceRoot: join(fixture.runtimeRoot, "workspaces"),
          cacheRoot: join(fixture.runtimeRoot, "evidence"),
        },
      });
      expect(store.recordHostKeyCandidate(remote.id, remote.revision, fixture.config.hostKey)).toBeTrue();
      remote = store.approveHostKey(remote.id, remote.revision, fixture.config.hostKey.fingerprint);
      expect(remote.pinnedHostKey).toEqual(fixture.config.hostKey);

      const first = await open();
      expect(first.hello.environmentId).toBe(remote.id);
      expect(first.hello.agentId).toBe("isolated-ssh-agent");
      expect(
        await exchange(first.channel, { version: 1, type: "reconcile", attempts: [] }, "reconcile_ack"),
      ).toMatchObject({ attempts: [] });
      // Two operations use the same actual SSH process/channel; no per-operation SSH launch.
      expect(
        await exchange(first.channel, { version: 1, type: "reconcile", attempts: [] }, "reconcile_ack"),
      ).toMatchObject({ attempts: [] });
      expect(await fixture.launchCount()).toBe(0);

      const local = store.update("local", store.get("local")!.revision, { laneLimit: 1 });
      observe(store, local.id, "local-accounting-fixture", true);
      observe(store, remote.id, first.hello.agentIncarnation, true);
      await enqueue(repositories, 1);
      await enqueue(repositories, 2);
      await enqueue(repositories, 3);
      const remoteJob = repositories.claimNextReviewJob();
      expect(remoteJob?.environmentId).toBe(remote.id);
      const localJob = repositories.claimNextReviewJob();
      expect(localJob?.environmentId).toBe("local");
      if (!remoteJob?.claimToken || !localJob?.claimToken)
        throw new Error("Expected real queue claims with atomic reservations");
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(store.get(remote.id)).toMatchObject({ laneLimit: 1, onlineLanes: 1, availableLanes: 0, reserved: 1 });
      expect(store.get("local")).toMatchObject({ laneLimit: 1, onlineLanes: 1, availableLanes: 0, reserved: 1 });

      const descriptor: ReviewAttemptDescriptor = {
        attemptId: remoteJob.claimToken,
        jobId: remoteJob.id,
        environmentId: remote.id,
        agentIncarnation: first.hello.agentIncarnation,
        repositoryId: "fixture/widget",
        pullRequestUrl: `https://github.com/fixture/widget/pull/${remoteJob.pullRequestNumber}`,
        headSha: remoteJob.headSha,
        baseSha: remoteJob.baseSha!,
        sourceIdentity: {
          host: "github.com",
          owner: "fixture",
          name: "widget",
          repositoryNodeId: "R_fixture",
          pullRequestNumber: remoteJob.pullRequestNumber,
          headSha: remoteJob.headSha,
          baseSha: remoteJob.baseSha!,
        },
        admissionDigest: sha256Hex("controlled-admission"),
        admittedContext: "Controlled offline integration; not a model review",
        contextDigest: sha256Hex("Controlled offline integration; not a model review"),
        policyDigest: first.hello.policyDigest,
        runtimeDigest: computeRuntimeDigest(first.hello.runtimeVersion, first.hello.sdkVersion),
        preset: "controlled-provider",
        deadlineMs: Date.now() + 60_000,
        limits: { timeoutMs: 60_000, outputBytes: 8192, authorizationMs: 60_000 },
      };
      const descriptorDigest = reviewAttemptDescriptorDigest(descriptor);
      const identity = { attemptId: descriptor.attemptId, descriptorDigest };
      expect(
        store.transitionReservation(descriptor.attemptId, "RESERVED", "DISPATCHING", {
          descriptorDigest,
          agentIncarnation: descriptor.agentIncarnation,
        }),
      ).toBeTrue();
      // The controlled backend intentionally does not claim it fetched a real commit.
      expect(
        await exchange(
          first.channel,
          { version: 1, type: "direct_prepare", descriptor, descriptorDigest },
          "direct_ready",
        ),
      ).toMatchObject(identity);
      expect(await fixture.launchCount()).toBe(0);
      expect(
        await exchange(first.channel, { version: 1, type: "direct_start", descriptor, descriptorDigest }, "start_ack"),
      ).toMatchObject({ ...identity, state: "running" });
      expect(store.transitionReservation(descriptor.attemptId, "DISPATCHING", "RUNNING")).toBeTrue();
      await eventually(async () => (await fixture.launchCount()) === 1, "controlled native provider starts once");
      expect(
        await exchange(first.channel, { version: 1, type: "direct_start", descriptor, descriptorDigest }, "start_ack"),
      ).toMatchObject({ state: "running" });
      expect(await fixture.launchCount()).toBe(1);
      expect(
        ledger.query("SELECT state FROM controller_worktree_executions_v1 WHERE id=?").get(descriptor.attemptId),
      ).toEqual({ state: "OPEN" });

      // Lose the real encrypted stream while its detached resident owns a live child.
      await first.channel.close();
      expect(store.transitionReservation(descriptor.attemptId, "RUNNING", "UNRESOLVED")).toBeTrue();
      observe(store, remote.id, first.hello.agentIncarnation, false);
      expect(store.releaseReservation(descriptor.attemptId, "not_dispatched")).toBeFalse();
      expect(store.get(remote.id)).toMatchObject({ laneLimit: 1, onlineLanes: 0, availableLanes: 0, unresolved: 1 });
      expect(store.get("local")).toMatchObject({ laneLimit: 1, onlineLanes: 1, reserved: 1 });
      expect(journal.get(descriptor.attemptId)?.state).toBe("running");
      expect(journal.occupied(remote.id)).toBe(1);
      expect(await fixture.launchCount()).toBe(1);

      const second = await open();
      expect(second.hello.agentId).toBe(first.hello.agentId);
      expect(second.hello.agentIncarnation).toBe(first.hello.agentIncarnation);
      expect(
        await exchange(second.channel, { version: 1, type: "reconcile", attempts: [identity] }, "reconcile_ack"),
      ).toMatchObject({ attempts: [{ ...identity, state: "running", resultDigest: null }] });
      expect(store.transitionReservation(descriptor.attemptId, "UNRESOLVED", "RUNNING")).toBeTrue();
      observe(store, remote.id, second.hello.agentIncarnation, true);
      expect(store.get(remote.id)).toMatchObject({ laneLimit: 1, onlineLanes: 1, availableLanes: 0, running: 1 });
      expect(
        await exchange(second.channel, { version: 1, type: "direct_start", descriptor, descriptorDigest }, "start_ack"),
      ).toMatchObject({ state: "running" });
      expect(await fixture.launchCount()).toBe(1);

      // Lose the result stream before completion too: recovery must use the durable spool.
      await second.channel.close();
      expect(store.transitionReservation(descriptor.attemptId, "RUNNING", "UNRESOLVED")).toBeTrue();
      observe(store, remote.id, second.hello.agentIncarnation, false);
      await fixture.releaseProvider();
      await eventually(
        () => journal.get(descriptor.attemptId)?.state === "drained",
        "native receipt and result spool survive disconnected SSH",
      );
      expect(
        ledger.query("SELECT state FROM controller_worktree_executions_v1 WHERE id=?").get(descriptor.attemptId),
      ).toEqual({ state: "DRAINED" });
      expect(journal.pendingResults()).toHaveLength(1);
      expect(store.get(remote.id)).toMatchObject({ laneLimit: 1, onlineLanes: 0, unresolved: 1 });
      const third = await open();
      expect(third.hello.agentIncarnation).toBe(first.hello.agentIncarnation);
      const replayedResult = third.channel.waitFor((message) => message.type === "result", responseTimeoutMs);
      const reconciled = await exchange(
        third.channel,
        { version: 1, type: "reconcile", attempts: [identity] },
        "reconcile_ack",
      );
      expect(reconciled.attempts).toEqual([
        {
          ...identity,
          state: "drained",
          resultDigest: journal.get(descriptor.attemptId)!.resultDigest,
          executionClock: journal.executionClock(descriptor.attemptId, descriptorDigest)!,
          drainReceipt: {
            ...identity,
            environmentId: remote.id,
            agentId: first.hello.agentId,
            agentIncarnation: first.hello.agentIncarnation,
            evidence: "supervisor_drained",
          },
        },
      ]);
      const result = (await replayedResult) as Message<"result">;
      const pending = journal.pendingResults();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toEqual(result);
      expect(result.result.diagnostic).toContain("no model invoked");
      expect(
        await exchange(third.channel, { version: 1, type: "direct_start", descriptor, descriptorDigest }, "start_ack"),
      ).toMatchObject({ state: "drained" });
      expect(await fixture.launchCount()).toBe(1);
      // No fake publication seal/result ACK: retain the candidate for independent controller validation.
      expect(journal.get(descriptor.attemptId)?.resultAcknowledged).toBeFalse();
      expect(repositories.readAcceptedComputeResult(descriptor.attemptId)).toBeNull();
      expect(store.releaseReservation(descriptor.attemptId, "drained")).toBeTrue();
      observe(store, remote.id, third.hello.agentIncarnation, true);
      expect(store.get(remote.id)).toMatchObject({
        laneLimit: 1,
        onlineLanes: 1,
        availableLanes: 1,
        running: 0,
        unresolved: 0,
      });
      expect(store.get("local")).toMatchObject({ laneLimit: 1, availableLanes: 0, reserved: 1 });
      expect(store.releaseReservation(localJob.claimToken, "not_dispatched")).toBeTrue();
      expect(store.get("local")?.availableLanes).toBe(1);
      await third.channel.close();

      // Replace the server's actual host key at the same loopback address/port.
      // Old approval must fail without emitting protocol bytes or starting a provider.
      const changedHostKey = await fixture.rotateHostKey();
      expect(changedHostKey.fingerprint).not.toBe(fixture.config.hostKey.fingerprint);
      await rejectedPin(fixture.config);
      observe(store, remote.id, first.hello.agentIncarnation, false);
      expect(await fixture.launchCount()).toBe(1);
      expect(store.recordHostKeyCandidate(remote.id, remote.revision, changedHostKey)).toBeTrue();
      expect(store.get(remote.id)?.pinnedHostKey).toEqual(fixture.config.hostKey);
      remote = store.approveHostKey(remote.id, remote.revision, changedHostKey.fingerprint);
      expect(remote).toMatchObject({ laneLimit: 1, onlineLanes: 0, availableLanes: 0 });
      const explicitlyRepinned = await open({ ...fixture.config, hostKey: remote.pinnedHostKey! });
      expect(explicitlyRepinned.hello.agentIncarnation).toBe(first.hello.agentIncarnation);
      expect(
        await exchange(
          explicitlyRepinned.channel,
          { version: 1, type: "reconcile", attempts: [identity] },
          "reconcile_ack",
        ),
      ).toMatchObject({ attempts: [{ ...identity, state: "drained" }] });
      expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      await Promise.all([...channels].map((channel) => channel.close().catch(() => {})));
      ledger.close();
      journal.close();
      await fixture.close();
      database.close();
      await rm(controllerRoot, { recursive: true, force: true });
    }
  }, 120_000);
}
