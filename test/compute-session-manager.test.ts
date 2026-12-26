import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import {
  nativeAnalysisDigest,
  parseNativeReviewAnalysis,
  ReviewResultError,
  validateNativeReviewEvidence,
} from "../src/review/analysis.js";
import {
  COMPUTE_AGENT_WRITE_TIMEOUT_MS,
  COMPUTE_REQUIRED_CAPABILITIES,
  COMPUTE_SDK_VERSION,
  ComputeAgentChannel,
  computeRuntimeDigest,
} from "../src/runtime/compute-agent-channel.js";
import { ComputeSessionManager, type ComputeSessionManagerOptions } from "../src/runtime/compute-session-manager.js";
import {
  ComputeSshHostKeyError,
  ComputeSshPrerequisiteError,
  type ComputeSshSession,
  computeSshHostKey,
  discoverComputeSshEntrypoint,
} from "../src/runtime/compute-ssh.js";
import type { ComputeLanding } from "../src/runtime/compute-wsl.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import {
  type RemoteReviewComputeInput,
  type RemoteReviewDelivery,
  RemoteReviewEnvironmentError,
  type RemoteReviewNegativeOutcome,
  RemoteReviewPreparationError,
} from "../src/runtime/remote-review-compute.js";
import type { RetainedRepositoryEvidence } from "../src/runtime/repository-object-cache.js";
import { ResidentReviewAgent } from "../src/runtime/resident-review-agent.js";
import { REVIEW_AGENT_RESULT_RETENTION_MS, ReviewAgentJournal } from "../src/runtime/review-agent-journal.js";
import {
  encodeReviewAgentFrame,
  expiredWithoutAnalysisResult,
  REVIEW_AGENT_MAX_AUTHORIZATION_MS,
  REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS,
  type ReviewAgentDrainReceipt,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
  type ReviewAgentResult,
  type ReviewAttemptDescriptor,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
  reviewResultRejectionDiagnostic,
} from "../src/runtime/review-agent-protocol.js";
import type {
  ComputeEnvironment,
  ComputeEnvironmentObservation,
  ComputeEnvironmentStore,
  ComputeProbeRequest,
  ComputeReservation,
} from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import { DEFAULT_LEASE_MS } from "../src/storage/lease.js";
import { RemoteWorktreeCustody } from "../src/storage/remote-worktree-custody.js";
import { makeDescriptionSnapshotKey, Repositories } from "../src/storage/repositories.js";
import {
  CHECKOUT_POLICY_DIGEST,
  publicationBodyDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { ciProof, ciRollupChecks } from "./fixtures/ci-rollup.js";
import { setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { startPreparedAttempt } from "./fixtures/review-agent-attempt.js";
import { isPullRequestSourceRead, pullRequestSourceResponse } from "./fixtures/review-source.js";

const policyDigest = "a".repeat(64);
const descriptorDigest = "b".repeat(64);
type ExecutionClockRecord = NonNullable<ReturnType<NonNullable<ComputeSessionManagerOptions["startExecutionClock"]>>>;
type ExtensionGrantRecord = NonNullable<
  ReturnType<NonNullable<ComputeSessionManagerOptions["recordExecutionExtension"]>>
>;
type ExtensionRejectionInput = Parameters<
  NonNullable<ComputeSessionManagerOptions["recordExecutionExtensionRejection"]>
>[0];
const result = {
  category: "analysis_completed" as const,
  analysis: '{"untrusted":true}',
  diagnostic: "",
  sourceDigest: "c".repeat(64),
  synthesisDigest: "d".repeat(64),
};
const hello: Extract<ReviewAgentMessage, { type: "hello" }> = {
  version: 1,
  type: "hello",
  environmentId: "remote",
  agentId: "agent",
  agentIncarnation: "incarnation",
  runtimeVersion: "test-runtime",
  sdkVersion: COMPUTE_SDK_VERSION,
  policyDigest,
  presets: ["review-luna"],
  capabilities: [...COMPUTE_REQUIRED_CAPABILITIES],
};
const native: ComputeLanding = {
  kind: "linux",
  facts: { os: "linux", architecture: "x86_64", libc: "glibc", kernelRelease: "6.1" },
};
const environments: ComputeEnvironment = {
  id: "remote",
  label: "Remote",
  kind: "ssh",
  enabled: true,
  laneLimit: 3,
  priority: 0,
  revision: 2,
  connection: { host: "fixture", entrypoint: "/opt/parang/bin/parang" },
  pinnedHostKey: { publicKey: "ssh-ed25519 fixture", fingerprint: "SHA256:fixture" },
  hostKeyCandidate: null,
  configuredLanes: 3,
  onlineLanes: 0,
  availableLanes: 0,
  running: 0,
  reserved: 0,
  unresolved: 0,
  hasHeldWorktrees: false,
  status: "offline",
  lastContact: null,
  diagnostic: null,
  effectiveExecutionMode: null,
  effectiveWslDistribution: null,
};
class RegistryFixture {
  environment = { ...environments };
  observations: ComputeEnvironmentObservation[] = [];
  renewals: string[] = [];
  readAdmissionBlock(): { diagnostic: string; heartbeatAt: string } | null {
    return null;
  }
  readQuarantineState() {
    const observation = this.observations.at(-1);
    return observation === undefined
      ? null
      : {
          configurationRevision: observation.configurationRevision,
          agentId: observation.agentId ?? null,
          agentIncarnation: observation.agentIncarnation,
          status: observation.status,
          diagnostic: observation.diagnostic ?? null,
        };
  }
  renewAdmissionBlock(_id: string, _revision: number, _configuration: unknown, diagnostic: string, _expiresAt: string) {
    this.renewals.push(diagnostic);
    return true;
  }
  reservations: ComputeReservation[] = [];
  probes: ComputeProbeRequest[] = [];
  accepted = new Map<string, RemoteReviewDelivery & { claimToken: string; agentId: string | null }>();
  negatives = new Map<string, Parameters<ComputeSessionManagerOptions["recordNegativeResult"]>[0]>();
  executionClocks = new Map<string, ExecutionClockRecord>();
  extensionGrants = new Map<string, ExtensionGrantRecord>();
  extensionRejections: ExtensionRejectionInput[] = [];
  recordExecutionClock(input: Parameters<NonNullable<ComputeSessionManagerOptions["startExecutionClock"]>>[0]) {
    const existing = this.executionClocks.get(input.claimToken);
    if (existing) return existing;
    const record: ExecutionClockRecord = {
      claimToken: input.claimToken,
      jobId: input.jobId,
      attempt: 1,
      environmentId: "remote",
      descriptorDigest: input.descriptorDigest,
      agentIncarnation: input.agentIncarnation,
      startedAtMs: input.startedAtMs,
      durationMs: input.durationMs,
      deadlineMs: input.startedAtMs + input.durationMs,
    };
    this.executionClocks.set(input.claimToken, record);
    return record;
  }
  recordExtensionGrant(input: Parameters<NonNullable<ComputeSessionManagerOptions["recordExecutionExtension"]>>[0]) {
    const existing = this.extensionGrants.get(input.claimToken);
    if (existing) {
      return existing.descriptorDigest === input.descriptorDigest &&
        existing.agentIncarnation === input.agentIncarnation &&
        existing.nonce === input.nonce &&
        existing.producerSeq === input.producerSeq &&
        existing.milestoneSeq === input.milestoneSeq &&
        existing.grantId === input.grantId &&
        existing.softDeadlineMs === input.softDeadlineMs &&
        existing.extensionMs === input.extensionMs
        ? existing
        : null;
    }
    const record: ExtensionGrantRecord = {
      jobId: input.jobId,
      claimToken: input.claimToken,
      attemptId: input.attemptId,
      descriptorDigest: input.descriptorDigest,
      agentIncarnation: input.agentIncarnation,
      nonce: input.nonce,
      producerSeq: input.producerSeq,
      milestoneSeq: input.milestoneSeq,
      grantId: input.grantId,
      extensionMs: input.extensionMs,
      softDeadlineMs: input.softDeadlineMs,
      extensionDeadlineMs: input.softDeadlineMs + input.extensionMs,
      grantedAtMs: input.softDeadlineMs + 1,
    };
    this.extensionGrants.set(input.claimToken, record);
    return record;
  }
  readExtensionGrant(jobId: string, claimToken: string) {
    const record = this.extensionGrants.get(claimToken);
    return record && record.jobId === jobId ? record : null;
  }
  recordExtensionRejection(input: ExtensionRejectionInput) {
    this.extensionRejections.push(input);
    return true;
  }
  recordNegative(receipt: Parameters<ComputeSessionManagerOptions["recordNegativeResult"]>[0]) {
    const existing = this.negatives.get(receipt.claimToken);
    if (existing) return JSON.stringify(existing) === JSON.stringify(receipt);
    const reservation = this.reservations.find((row) => row.claimToken === receipt.claimToken);
    if (
      !reservation ||
      !["RUNNING", "UNRESOLVED", "RELEASED"].includes(reservation.state) ||
      reservation.agentId !== receipt.agentId ||
      reservation.agentIncarnation !== receipt.agentIncarnation ||
      reservation.descriptorDigest !== receipt.descriptorDigest ||
      this.accepted.has(receipt.claimToken)
    )
      return false;
    this.negatives.set(receipt.claimToken, receipt);
    return true;
  }
  list() {
    return [this.environment];
  }
  get() {
    return this.environment;
  }
  pendingProbes() {
    return this.probes;
  }
  listReservations(environmentId?: string, claimToken?: string) {
    return this.reservations.filter(
      (row) =>
        (!environmentId || row.environmentId === environmentId) && (!claimToken || row.claimToken === claimToken),
    );
  }
  recordHostKeyCandidate(_id: string, _revision: number, candidate: ComputeEnvironment["pinnedHostKey"]) {
    this.environment = { ...this.environment, hostKeyCandidate: candidate };
    return true;
  }
  peerTarget: string | null = null;
  bindPeerTarget(_id: string, revision: number, target: string) {
    if (revision !== this.environment.revision) return false;
    if (this.peerTarget !== target) this.environment = { ...this.environment, lastContact: null };
    this.peerTarget = target;
    return true;
  }
  recordPeerContact(_id: string, revision: number, target: string, at: string) {
    if (revision !== this.environment.revision || target !== this.peerTarget) return false;
    this.environment = { ...this.environment, lastContact: at };
    return true;
  }
  recordObservation(_id: string, observation: ComputeEnvironmentObservation) {
    this.observations.push(observation);
    if (observation.configurationRevision === this.environment.revision) {
      if (observation.peerTarget !== undefined && observation.peerTarget !== this.peerTarget) {
        this.peerTarget = observation.peerTarget;
        this.environment = { ...this.environment, lastContact: null };
      }
      this.environment = {
        ...this.environment,
        status: observation.status,
        onlineLanes: observation.ready ? 3 : 0,
        effectiveExecutionMode: observation.effectiveExecutionMode ?? null,
        effectiveWslDistribution: observation.effectiveWslDistribution ?? null,
      };
    }
    return true;
  }
  withdrawObservation(id: string, _configuration: unknown, observation: ComputeEnvironmentObservation) {
    if (observation.ready || observation.configurationRevision !== this.environment.revision) return false;
    return this.recordObservation(id, observation);
  }
  recordAdmissionBlock(id: string, _configuration: unknown, observation: ComputeEnvironmentObservation) {
    return this.recordObservation(id, observation);
  }
  completeAdmissionBlockProbe(
    id: string,
    revision: number,
    generation: number,
    _configuration: unknown,
    diagnostic: string,
    expiresAt: string,
    _observedAt: string,
    candidate?: ComputeEnvironment["pinnedHostKey"],
    peerTarget?: string,
  ) {
    const probe = this.probes.find(
      (row) => row.environmentId === id && row.configurationRevision === revision && row.generation === generation,
    );
    if (!probe) return false;
    if (candidate) this.recordHostKeyCandidate(id, revision, candidate);
    const previous = this.observations.at(-1);
    if (!previous) return false;
    this.recordObservation(id, {
      ...previous,
      configurationRevision: revision,
      status: "blocked",
      ready: false,
      reconciled: false,
      diagnostic,
      expiresAt,
      ...(peerTarget === undefined ? {} : { peerTarget }),
    });
    this.probes = this.probes.filter((row) => row !== probe);
    return true;
  }
  completeProbe(id: string, generation: number, observation: ComputeEnvironmentObservation) {
    const probe = this.probes.find(
      (row) =>
        row.environmentId === id &&
        row.generation === generation &&
        row.configurationRevision === observation.configurationRevision,
    );
    if (!probe || !this.recordObservation(id, observation)) return false;
    this.probes = this.probes.filter((row) => row !== probe);
    return true;
  }
  invalidateAdmissionBlock(_id: string, _configuration: unknown) {
    return false;
  }
  fenceReservationDispatch<T extends { descriptorDigest: string }>(token: string, describe: (fencedAtMs: number) => T) {
    const details = describe(Date.now());
    return this.transitionReservation(token, "RESERVED", "DISPATCHING", details) ? details : null;
  }
  transitionReservation(
    token: string,
    from: ComputeReservation["state"],
    to: ComputeReservation["state"],
    details: { agentIncarnation?: string; agentId?: string; descriptorDigest?: string } = {},
  ) {
    const index = this.reservations.findIndex((row) => row.claimToken === token && row.state === from);
    if (index < 0) return false;
    this.reservations[index] = {
      ...this.reservations[index]!,
      ...details,
      state: to,
      ...(to === "RUNNING" ? { startedAt: this.reservations[index]!.startedAt ?? new Date().toISOString() } : {}),
    };
    return true;
  }
  drains = new Map<string, Parameters<ComputeEnvironmentStore["recordReservationDrain"]>[1]>();
  recordReservationDrain(token: string, proof: Parameters<ComputeEnvironmentStore["recordReservationDrain"]>[1]) {
    const row = this.reservations.find((item) => item.claimToken === token);
    if (
      !row ||
      row.environmentId !== proof.environmentId ||
      row.agentId !== proof.agentId ||
      row.agentIncarnation !== proof.agentIncarnation ||
      row.descriptorDigest !== proof.descriptorDigest
    )
      return false;
    this.drains.set(token, proof);
    return this.releaseReservation(token, "drained");
  }
  releaseReservation(token: string, proof: "not_dispatched" | "drained") {
    const row = this.reservations.find((item) => item.claimToken === token)!;
    if (proof === "not_dispatched" && row.state !== "RESERVED") throw new Error("Not drain proof");
    this.reservations = this.reservations.map((item) =>
      item === row ? { ...item, state: "RELEASED" as const } : item,
    );
    return true;
  }
  reserve(
    token = "attempt",
    state: ComputeReservation["state"] = "RESERVED",
    digest: string | null = null,
    revision = 2,
  ) {
    this.reservations.push({
      claimToken: token,
      jobId: "job",
      environmentId: "remote",
      configurationRevision: revision,
      configuration: { connection: this.environment.connection, pinnedHostKey: this.environment.pinnedHostKey },
      state,
      agentIncarnation: "incarnation",
      agentId: "agent",
      descriptorDigest: digest,
      resultDigest: null,
      sealIdentityDigest: null,
      acceptedAt: null,
      startedAt: state === "RUNNING" || state === "RESULT_ACCEPTED" ? new Date().toISOString() : null,
      attemptHeartbeatAt: null,
      reservedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }
}
class TransportFixture implements ComputeSshSession {
  readonly stdout: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly exited: Promise<{ exitCode: number; stderr: string }>;
  private exit!: (result: { exitCode: number; stderr: string }) => void;
  readonly messages: ReviewAgentMessage[] = [];
  readonly decoder = new ReviewAgentFrameDecoder();
  ended = false;
  failWrites = false;
  constructor(private readonly handle: (message: ReviewAgentMessage, transport: TransportFixture) => void = () => {}) {
    this.stdout = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
    this.exited = new Promise((resolve) => {
      this.exit = resolve;
    });
  }
  emit(message: ReviewAgentMessage) {
    if (!this.ended) this.controller.enqueue(encodeReviewAgentFrame(message));
  }
  emitBatch(messages: readonly ReviewAgentMessage[]) {
    if (!this.ended) this.controller.enqueue(Buffer.concat(messages.map(encodeReviewAgentFrame)));
  }
  async write(bytes: Uint8Array) {
    if (this.ended || this.failWrites) throw new Error("Disconnected fixture");
    for (const message of this.decoder.push(bytes)) {
      this.messages.push(message);
      this.handle(message, this);
    }
  }
  async close(stderr = "fixture disconnected") {
    if (this.ended) return;
    this.ended = true;
    this.controller.close();
    this.exit({ exitCode: 255, stderr });
  }
}
function seedControllerAttempt(
  database: ParangDatabase,
  digest = descriptorDigest,
  startAcknowledged = true,
  agentId: string | null = "agent",
  reserveAfterReady = false,
  queued = false,
) {
  const repositories = new Repositories(database);
  const at = new Date().toISOString();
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
    .run(JSON.stringify(environments.connection), JSON.stringify(environments.pinnedHostKey), at, at);
  if (queued) {
    database.sqlite
      .query(`INSERT INTO review_jobs
      (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at)
      VALUES ('job','repo',1,?,?,?,'QUEUED',?)`)
      .run("1".repeat(40), "2".repeat(40), "c".repeat(64), at);
    return repositories;
  }
  database.sqlite
    .query(`INSERT INTO review_jobs
    (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at,started_at,claim_token,heartbeat_at,lease_expires_at)
    VALUES ('job','repo',1,?,?,?,'RUNNING',?,?,'attempt',?,?)`)
    .run("1".repeat(40), "2".repeat(40), "c".repeat(64), at, at, at, new Date(Date.now() + 60_000).toISOString());
  database.sqlite
    .query(`INSERT INTO review_runs (id,job_id,attempt,state,started_at,environment_id)
    VALUES ('attempt','job',1,'RUNNING',?,'remote')`)
    .run(at);
  if (reserveAfterReady) return repositories;
  database.sqlite
    .query(`INSERT INTO compute_environment_reservations
    (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,agent_incarnation,descriptor_digest,started_at,reserved_at,updated_at)
    VALUES ('attempt','job','remote',2,?,?,?,?,?,?,?,?)`)
    .run(
      JSON.stringify({ connection: environments.connection, pinnedHostKey: environments.pinnedHostKey }),
      startAcknowledged ? "RUNNING" : "DISPATCHING",
      agentId,
      "incarnation",
      digest,
      startAcknowledged ? at : null,
      at,
      at,
    );
  return repositories;
}

function controllerCallbacks(repositories: Repositories): Partial<ComputeSessionManagerOptions> {
  return {
    store: repositories.computeEnvironments,
    hasLiveClaim: (job, token) => repositories.hasLiveReviewClaim(job, token),
    hasCurrentClaim: (job, token) => repositories.hasCurrentReviewClaim(job, token),
    cancelUnrestoredAttempt: (job, token) => repositories.cancelUnrestoredComputeAttempt(job, token),
    convergeRemoteReviewDrain: (proof, phase) => repositories.convergeRemoteReviewDrain(proof, phase),
    heartbeat: (job, token, evidence) => repositories.heartbeatRemoteReviewJob(job, token, evidence),
    readAcceptedResult: (token) => repositories.readAcceptedComputeResult(token),
    readNegativeResult: (token) => repositories.readNegativeComputeResult(token),
    recordNegativeResult: (receipt) => repositories.recordNegativeComputeResult(receipt),
    readOrphanResult: (token) => repositories.readOrphanComputeResult(token),
    recordOrphanResult: (receipt) => repositories.recordOrphanComputeResult(receipt),
    startExecutionClock: (input) => repositories.startReviewExecutionClock(input),
    recordExecutionExtension: (input) => repositories.recordReviewExtensionGrant(input),
    readExecutionExtension: (jobId, claimToken) => repositories.getReviewExtensionGrant(jobId, claimToken),
    readExecutionDecision: (jobId, claimToken) => repositories.getReviewExtensionDecision(jobId, claimToken),
    recordExecutionExtensionRejection: (input) => repositories.recordReviewExtensionRejection(input),
  };
}

test.each([
  "generic",
  "generic-not-started",
  "analysis",
  "wrong-descriptor",
  "expired",
])("reconnect requeues only proven drained expiry: %s", async (mode) => {
  const retainedResult =
    mode === "analysis"
      ? result
      : mode === "generic" || mode === "generic-not-started"
        ? {
            category: "environment_fault" as const,
            analysis: null,
            diagnostic: "Review execution environment_fault",
            sourceDigest: null,
            synthesisDigest: null,
          }
        : expiredWithoutAnalysisResult(mode === "expired" ? descriptorDigest : "e".repeat(64));
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database);
  const target = { jobId: "job", attempt: 1, pullRequestNumber: 1 };
  repositories.computeEnvironments.update("remote", 2, { enabled: false });
  const revision = repositories.computeEnvironments.get("remote")!.revision;
  expect(repositories.beginEnvironmentRequeue("op", "remote", revision, [target]).items[0]?.state).toBe("checking");
  const digest = reviewAgentResultDigest(retainedResult);
  const controller = fixture({
    options: {
      ...controllerCallbacks(repositories),
      listCheckingEnvironmentRequeues: (limit, after) => repositories.listCheckingEnvironmentRequeues(limit, after),
      isCheckingEnvironmentRequeue: (token) => repositories.isCheckingEnvironmentRequeue(token),
      getCheckingEnvironmentRequeue: (token) => repositories.getCheckingEnvironmentRequeue(token),
      recordEnvironmentRequeueResult: (receipt) => repositories.recordEnvironmentRequeueResult(receipt),
      settleEnvironmentRequeue: (id, item, proof, opts) => repositories.settleEnvironmentRequeue(id, item, proof, opts),
    },
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: [
            {
              attemptId: "attempt",
              descriptorDigest,
              state: "drained",
              resultDigest: digest,
              drainReceipt: {
                environmentId: "remote",
                agentId: "agent",
                agentIncarnation: "incarnation",
                attemptId: "attempt",
                descriptorDigest,
                evidence: mode === "generic-not-started" ? "not_started" : "supervisor_drained",
              },
            },
          ],
        });
    },
  });
  try {
    await controller.manager.poll();
    await until(() => repositories.getEnvironmentRequeue("op")?.items[0]?.state !== "checking");
    if (mode === "expired") {
      expect(repositories.getEnvironmentRequeue("op")?.items[0]?.state).toBe("requeued");
      await controller.manager.poll();
      expect(repositories.beginEnvironmentRequeue("op", "remote", revision, [target]).items[0]?.state).toBe("requeued");
      expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id='job'").get()).toEqual({
        state: "QUEUED",
        claim_token: null,
      });
      expect(database.sqlite.query("SELECT state FROM review_runs WHERE job_id='job'").all()).toEqual([
        { state: "CANCELLED" },
      ]);
      expect(
        database.sqlite.query("SELECT state FROM compute_environment_reservations WHERE claim_token='attempt'").get(),
      ).toEqual({ state: "RELEASED" });
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
      return;
    }
    expect(repositories.getEnvironmentRequeue("op")?.items[0]?.reason).toBe("completed_or_publication_owned");
    expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id='job'").get()).toEqual({
      state: "FAILED",
      completion_code: "retained_result_recovery",
    });
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
  } finally {
    await controller.manager.stop();
    database.close();
  }
});

test("a controller that still sends bundles refuses this worker, even with the same version", () => {
  // Version 0.5.4 requires this capability. Both sides could report the same version before a release is prepared.
  expect(COMPUTE_REQUIRED_CAPABILITIES as readonly string[]).not.toContain("immutable-source");
  expect(COMPUTE_REQUIRED_CAPABILITIES as readonly string[]).toContain("direct-source-v1");
});

test("reconnected resident settles admitted not-started operator stop", async () => {
  const original = await runningAttempt();
  const start = original.transports[0]!.messages.find((message) => message.type === "direct_start");
  if (start?.type !== "direct_start") throw new Error("Missing descriptor");
  await original.manager.stop();
  const root = await mkdtemp(join(tmpdir(), "parang-admitted-not-started-"));
  roots.push(root);
  const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1"];
  const options = {
    runtimeRoot: join(root, "agent"),
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    runtimeVersion: hello.runtimeVersion,
    sdkVersion: hello.sdkVersion,
    policyDigest,
    runtimeDigest: start.descriptor.runtimeDigest,
    presets: ["review-luna"],
    capabilities,
    laneLimit: 3,
    execute: async () => {
      throw new Error("Unexpected execution");
    },
  };
  const initial = new ResidentReviewAgent(options);
  await initial.listen();
  await initial.close();
  const journal = new ReviewAgentJournal(join(options.runtimeRoot, "attempts.sqlite"));
  startPreparedAttempt(journal, start.descriptor, 3, "agent");
  journal.requestOperatorRequeue("attempt", start.descriptorDigest, "agent");
  journal.markDrained(
    "attempt",
    start.descriptorDigest,
    { notStarted: true },
    {
      attemptId: "attempt",
      descriptorDigest: start.descriptorDigest,
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      evidence: "not_started",
    },
    true,
  );
  journal.close();
  const resident = new ResidentReviewAgent(options);
  await resident.listen();
  const socket = connect(resident.socketPath);
  socket.on("error", () => {});
  const decoder = new ReviewAgentFrameDecoder();
  const emitted: ReviewAgentMessage[] = [];
  let transport: TransportFixture | undefined;
  socket.on("data", (bytes) => {
    for (const frame of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
      emitted.push(frame);
      if (frame.type !== "hello" && transport && !transport.ended) transport.emit(frame);
    }
  });
  const database = new ParangDatabase(join(root, "controller.sqlite"));
  const repositories = seedControllerAttempt(database, start.descriptorDigest);
  database.sqlite.exec("UPDATE compute_environments SET enabled=0 WHERE id='remote'");
  const target = { jobId: "job", attempt: 1, pullRequestNumber: 1 };
  expect(repositories.beginEnvironmentRequeue("op", "remote", 2, [target]).items[0]?.state).toBe("checking");
  const controller = fixture({
    hello: { ...hello, capabilities },
    options: {
      ...controllerCallbacks(repositories),
      listCheckingEnvironmentRequeues: (limit, after) => repositories.listCheckingEnvironmentRequeues(limit, after),
      isCheckingEnvironmentRequeue: (token) => repositories.isCheckingEnvironmentRequeue(token),
      getCheckingEnvironmentRequeue: (token) => repositories.getCheckingEnvironmentRequeue(token),
      settleEnvironmentRequeue: (id, item, proof, opts) => repositories.settleEnvironmentRequeue(id, item, proof, opts),
    },
    onMessage: (message, connection) => {
      transport = connection;
      socket.write(encodeReviewAgentFrame(message));
    },
  });
  try {
    await until(() => emitted.some((frame) => frame.type === "hello"));
    await controller.manager.poll();
    await until(() => repositories.getEnvironmentRequeue("op")?.items[0]?.state === "requeued");
    expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("RELEASED");
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id='job'").get()).toEqual({ state: "QUEUED" });
    expect(
      emitted.some(
        (frame) =>
          frame.type === "reconcile_ack" &&
          frame.attempts.some(
            (entry) =>
              entry.drainReceipt?.evidence === "not_started" &&
              entry.admissionReceipt?.decision === "admitted" &&
              entry.admissionReceipt.closedNoResult,
          ),
      ),
    ).toBeTrue();
  } finally {
    await controller.manager.stop();
    socket.destroy();
    await resident.close();
    database.close();
  }
});

test.each([
  false,
  true,
])("reconnected resident settles fenced terminal unknown with fresh head prequeued=%s", async (prequeued) => {
  const original = await runningAttempt();
  const start = original.transports[0]!.messages.find((message) => message.type === "direct_start");
  if (start?.type !== "direct_start") throw new Error("Missing descriptor");
  await original.manager.stop();
  const root = await mkdtemp(join(tmpdir(), "parang-terminal-unknown-"));
  roots.push(root);
  const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1", "terminal-unknown-v1"];
  const options = {
    runtimeRoot: join(root, "agent"),
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    runtimeVersion: hello.runtimeVersion,
    sdkVersion: hello.sdkVersion,
    policyDigest,
    runtimeDigest: start.descriptor.runtimeDigest,
    presets: ["review-luna"],
    capabilities,
    laneLimit: 3,
    execute: async () => {
      throw new Error("Unexpected execution");
    },
  };
  const initial = new ResidentReviewAgent(options);
  await initial.listen();
  await initial.close();
  const journalPath = join(options.runtimeRoot, "attempts.sqlite");
  let journal = new ReviewAgentJournal(journalPath);
  startPreparedAttempt(journal, start.descriptor, 3, "agent");
  journal.markDrained(
    "attempt",
    start.descriptorDigest,
    { waitpidEchild: true, outputEof: true },
    {
      attemptId: "attempt",
      descriptorDigest: start.descriptorDigest,
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      evidence: "supervisor_drained",
    },
  );
  journal.close();
  const resident = new ResidentReviewAgent({
    ...options,
    agentIncarnation: "restarted",
    recoverDrainProof: () => ({
      attemptId: "attempt",
      descriptorDigest: start.descriptorDigest,
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      evidence: "supervisor_drained" as const,
    }),
  });
  await resident.listen();
  const socket = connect(resident.socketPath);
  socket.on("error", () => {});
  const decoder = new ReviewAgentFrameDecoder();
  const emitted: ReviewAgentMessage[] = [];
  let transport: TransportFixture | undefined;
  socket.on("data", (bytes) => {
    for (const frame of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
      emitted.push(frame);
      if (frame.type !== "hello" && transport && !transport.ended) transport.emit(frame);
    }
  });
  const database = new ParangDatabase(join(root, "controller.sqlite"));
  const repositories = seedControllerAttempt(database, start.descriptorDigest);
  database.sqlite.exec("UPDATE compute_environments SET enabled=0 WHERE id='remote'");
  const target = { jobId: "job", attempt: 1, pullRequestNumber: 1 };
  expect(repositories.beginEnvironmentRequeue("op", "remote", 2, [target]).items[0]?.state).toBe("checking");
  repositories.upsertRepository({
    id: "repo",
    provider: "github",
    externalId: "owner/repo",
    owner: "owner",
    name: "repo",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: false,
    reviewConfigId: "c".repeat(64),
    policyDigest,
  });
  setLocalLaneLimit(repositories, 1);
  const enqueueFresh = () =>
    repositories.recordCiAndEnqueue("repo", 1, "3".repeat(40), "PASSED", undefined, {
      baseSha: "2".repeat(40),
      reviewConfigId: "c".repeat(64),
      policyDigest,
      observedDescriptionDigest: "d".repeat(64),
      projectionDigest: "e".repeat(64),
    });
  let fresh = prequeued ? enqueueFresh() : null;
  if (prequeued) {
    expect(fresh).toMatchObject({ state: "QUEUED", headSha: "3".repeat(40) });
    expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id='job'").get()).toEqual({
      state: "CANCELLED",
      completion_code: "head_changed",
    });
    expect(repositories.getEnvironmentRequeue("op")?.items[0]?.state).toBe("checking");
    expect(repositories.computeEnvironments.listReservations()[0]).toMatchObject({
      claimToken: "attempt",
      state: "RUNNING",
    });
    expect(database.sqlite.query("SELECT * FROM active_local_unknown_result_holds_v1").all()).toEqual([]);
    expect(repositories.claimNextReviewJob()).toBeNull();
  }
  const controller = fixture({
    hello: { ...hello, agentIncarnation: "restarted", capabilities },
    options: {
      ...controllerCallbacks(repositories),
      listCheckingEnvironmentRequeues: (limit, after) => repositories.listCheckingEnvironmentRequeues(limit, after),
      isCheckingEnvironmentRequeue: (token) => repositories.isCheckingEnvironmentRequeue(token),
      getCheckingEnvironmentRequeue: (token) => repositories.getCheckingEnvironmentRequeue(token),
      settleEnvironmentRequeue: (id, item, proof, opts) => repositories.settleEnvironmentRequeue(id, item, proof, opts),
    },
    onMessage: (message, connection) => {
      transport = connection;
      socket.write(encodeReviewAgentFrame(message));
    },
  });
  try {
    await until(() => emitted.some((frame) => frame.type === "hello"));
    await controller.manager.poll();
    await until(() => repositories.getEnvironmentRequeue("op")?.items[0]?.reason === "result_unknown");
    expect(repositories.computeEnvironments.listReservations()[0]).toMatchObject({
      claimToken: "attempt",
      state: "RELEASED",
    });
    expect(
      database.sqlite
        .query(
          "SELECT claim_token,repository_id,pull_request_number,head_sha FROM active_local_unknown_result_holds_v1",
        )
        .all(),
    ).toEqual([{ claim_token: "attempt", repository_id: "repo", pull_request_number: 1, head_sha: "1".repeat(40) }]);
    expect(database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id='job'").get()).toEqual(
      prequeued
        ? { state: "CANCELLED", completion_code: "head_changed" }
        : { state: "FAILED", completion_code: "result_unknown" },
    );
    expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    expect(
      controller.transports.flatMap((t) => t.messages).some((m) => m.type === "direct_start" || m.type === "authorize"),
    ).toBeFalse();
    journal = new ReviewAgentJournal(journalPath);
    try {
      expect(() =>
        journal.recordResult({
          version: 1,
          type: "result",
          attemptId: "attempt",
          descriptorDigest: start.descriptorDigest,
          agentIncarnation: "incarnation",
          result,
          resultDigest: reviewAgentResultDigest(result),
        }),
      ).toThrow();
    } finally {
      journal.close();
    }
    fresh ??= enqueueFresh();
    expect(fresh).not.toBeNull();
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: fresh!.id, headSha: "3".repeat(40) });
  } finally {
    await controller.manager.stop();
    socket.destroy();
    await resident.close();
    database.close();
  }
});

test("selective unknown probe preserves another revision's live executor and does not replay the result spool", async () => {
  const original = await runningAttempt();
  const start = original.transports[0]!.messages.find((message) => message.type === "direct_start");
  if (start?.type !== "direct_start") throw new Error("Missing descriptor");
  await original.manager.stop();
  const root = await mkdtemp(join(tmpdir(), "parang-mixed-terminal-"));
  roots.push(root);
  const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1", "terminal-unknown-v1"];
  let aborted = false;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let running = false;
  const options = {
    runtimeRoot: join(root, "agent"),
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    runtimeVersion: hello.runtimeVersion,
    sdkVersion: hello.sdkVersion,
    policyDigest,
    runtimeDigest: start.descriptor.runtimeDigest,
    presets: ["review-luna"],
    capabilities,
    laneLimit: 3,
    prepareDirectSource: async () => {},
    execute: async ({ signal }: { signal: AbortSignal }) => {
      running = true;
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      await finished;
      return { result, drainProof: { waitpidEchild: true as const, outputEof: true as const } };
    },
  };
  const initial = new ResidentReviewAgent(options);
  await initial.listen();
  await initial.close();
  const journalPath = join(options.runtimeRoot, "attempts.sqlite");
  const journal = new ReviewAgentJournal(journalPath);
  const receipt = {
    attemptId: "attempt",
    descriptorDigest: start.descriptorDigest,
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    evidence: "supervisor_drained" as const,
  };
  const retainedDescriptor = { ...start.descriptor, attemptId: "retained" };
  const retainedDigest = reviewAttemptDescriptorDigest(retainedDescriptor);
  startPreparedAttempt(journal, start.descriptor, 3, "agent");
  journal.markDrained("attempt", start.descriptorDigest, { waitpidEchild: true, outputEof: true }, receipt);
  startPreparedAttempt(journal, retainedDescriptor, 3, "agent");
  journal.recordResult({
    version: 1,
    type: "result",
    attemptId: "retained",
    descriptorDigest: retainedDigest,
    agentIncarnation: "incarnation",
    result,
    resultDigest: reviewAgentResultDigest(result),
  });
  journal.markDrained(
    "retained",
    retainedDigest,
    { waitpidEchild: true, outputEof: true },
    { ...receipt, attemptId: "retained", descriptorDigest: retainedDigest },
  );
  journal.close();
  const resident = new ResidentReviewAgent({
    ...options,
    agentIncarnation: "restarted",
    recoverDrainProof: () => receipt,
  });
  await resident.listen();
  const socket = connect(resident.socketPath);
  socket.on("error", () => {});
  const decoder = new ReviewAgentFrameDecoder();
  const emitted: ReviewAgentMessage[] = [];
  let transport: TransportFixture | undefined;
  socket.on("data", (bytes) => {
    for (const frame of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
      emitted.push(frame);
      if (frame.type !== "hello" && transport && !transport.ended) transport.emit(frame);
    }
  });
  const send = (message: ReviewAgentMessage) => socket.write(encodeReviewAgentFrame(message));
  const registry = new RegistryFixture();
  registry.environment = {
    ...registry.environment,
    revision: 1,
    connection: { host: "other-revision", entrypoint: "/opt/parang/bin/parang" },
  };
  let settled = false;
  let bridging = false;
  let acceptedReads = 0;
  const controller = fixture({
    registry,
    hello: { ...hello, agentIncarnation: "restarted", capabilities },
    options: {
      reconnectBaseMs: 60_000,
      reconnectMaxMs: 60_000,
      isCheckingEnvironmentRequeue: (token) => token === "attempt" && !settled,
      getCheckingEnvironmentRequeue: (token) =>
        token === "attempt" && !settled ? { operationId: "op", jobId: "job", attempt: 1 } : null,
      listCheckingEnvironmentRequeues: () =>
        settled
          ? []
          : [
              {
                cursor: 1,
                operationId: "op",
                environmentId: "remote",
                jobId: "job",
                attempt: 1,
                claimToken: "attempt",
              },
            ],
      settleEnvironmentRequeue: (_id, _target, proof) => {
        if (proof?.terminalUnknown) {
          settled = true;
          registry.recordReservationDrain("attempt", proof);
        }
        return {
          id: "op",
          environmentId: "remote",
          environmentRevision: 2,
          items: [
            {
              jobId: "job",
              attempt: 1,
              pullRequestNumber: 1,
              state: settled ? "excluded" : "checking",
              reason: settled ? "result_unknown" : null,
            },
          ],
        };
      },
      readAcceptedResult: (token) => {
        if (token === "retained") acceptedReads++;
        return null;
      },
    },
    onMessage: (message, connection) => {
      if (bridging) {
        transport = connection;
        send(message);
        return;
      }
      if (message.type === "reconcile") connection.emit({ version: 1, type: "reconcile_ack", attempts: [] });
      if (message.type === "direct_prepare")
        connection.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      if (message.type === "direct_start")
        connection.emit({
          version: 1,
          type: "start_ack",
          attemptId: "sibling",
          descriptorDigest: message.descriptorDigest,
          state: "running",
        });
    },
  });
  const abort = new AbortController();
  try {
    await until(() => emitted.some((frame) => frame.type === "hello"));
    await controller.manager.poll();
    await until(() => registry.environment.status === "ready");
    registry.reserve("sibling", "RESERVED", null, 1);
    const source = await evidence();
    const completion = controller.manager.execute({
      ...computeInput({ ...source, attemptId: "sibling" }, abort.signal),
      attemptId: "sibling",
      agentIncarnation: "restarted",
    });
    void completion.catch(() => {});
    await until(() => controller.transports[0]!.messages.some((message) => message.type === "direct_start"));
    const siblingStart = controller.transports[0]!.messages.find((message) => message.type === "direct_start");
    if (siblingStart?.type !== "direct_start") throw new Error("Missing sibling start");
    const sibling = siblingStart.descriptor;
    const siblingDigest = siblingStart.descriptorDigest;
    await until(() => registry.reservations[0]?.state === "RUNNING");
    send({ version: 1, type: "direct_prepare", descriptor: sibling, descriptorDigest: siblingDigest });
    await until(() => emitted.some((frame) => frame.type === "direct_ready" && frame.attemptId === "sibling"));
    send({ version: 1, type: "direct_start", descriptor: sibling, descriptorDigest: siblingDigest });
    await until(() => running);
    registry.environment = { ...registry.environment, ...environments, enabled: false };
    registry.reserve("attempt", "RUNNING", start.descriptorDigest);
    registry.reserve("retained", "RELEASED", retainedDigest);
    bridging = true;
    await controller.manager.poll();
    await until(() => settled);
    await until(() => acceptedReads > 0);
    const frames = controller.transports.flatMap((t) => t.messages).filter((m) => m.type === "reconcile");
    const full = frames.find(
      (m) => m.type === "reconcile" && !m.terminalUnknown && m.attempts.some((entry) => entry.attemptId === "attempt"),
    );
    const probe = frames.find((m) => m.type === "reconcile" && m.terminalUnknown);
    expect(full?.attempts.map((entry) => entry.attemptId)).toContain("sibling");
    expect(full?.attempts.map((entry) => entry.attemptId)).toContain("attempt");
    expect(probe?.attempts).toEqual([{ attemptId: "attempt", descriptorDigest: start.descriptorDigest }]);
    expect(emitted.filter((frame) => frame.type === "result" && frame.attemptId === "retained")).toHaveLength(1);
    expect(aborted).toBeFalse();
    const verificationJournal = new ReviewAgentJournal(journalPath);
    try {
      expect(verificationJournal.get("sibling")?.state).toBe("running");
      expect(verificationJournal.pendingResults().map((entry) => entry.attemptId)).toContain("retained");
    } finally {
      verificationJournal.close();
    }
    expect(registry.reservations.find((row) => row.claimToken === "sibling")?.state).toBe("RUNNING");
    expect(registry.reservations.find((row) => row.claimToken === "attempt")?.state).toBe("RELEASED");
    expect(
      controller.transports
        .flatMap((t) => t.messages)
        .some(
          (m) =>
            (m.type === "cancel" && m.attemptId === "sibling") ||
            ((m.type === "direct_start" || m.type === "authorize") &&
              (m.type === "direct_start" ? m.descriptor.attemptId : m.attemptId) === "attempt"),
        ),
    ).toBeFalse();
  } finally {
    finish();
    abort.abort();
    await controller.manager.stop();
    socket.destroy();
    await resident.close();
  }
});

test("unknown remote settlement requires the original terminal fence, not physical drain alone", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = seedControllerAttempt(database);
    database.sqlite.exec("UPDATE compute_environments SET enabled=0 WHERE id='remote'");
    const target = { jobId: "job", attempt: 1, pullRequestNumber: 1 };
    repositories.beginEnvironmentRequeue("op", "remote", 2, [target]);
    const proof = {
      claimToken: "attempt",
      jobId: "job",
      attemptId: "attempt",
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      descriptorDigest,
      evidence: "supervisor_drained" as const,
      noResult: true,
    };
    for (const invalid of [
      proof,
      { ...proof, terminalUnknown: true, agentId: "replacement" },
      { ...proof, terminalUnknown: true, agentIncarnation: "replacement" },
      { ...proof, terminalUnknown: true, descriptorDigest: "f".repeat(64) },
      { ...proof, terminalUnknown: true, noResult: false },
    ]) {
      expect(repositories.settleEnvironmentRequeue("op", target, invalid)?.items[0]?.state).toBe("checking");
      expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("RUNNING");
      expect(database.sqlite.query("SELECT * FROM remote_unknown_result_receipts_v1").all()).toEqual([]);
    }
  } finally {
    database.close();
  }
});

test("physical drain receipt exact replay is immutable and conflicting evidence cannot change occupancy", () => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database);
  const store = repositories.computeEnvironments;
  const proof = {
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    descriptorDigest,
    evidence: "authenticated_drain" as const,
  };
  try {
    expect(store.recordReservationDrain("attempt", proof)).toBeTrue();
    const receipt = database.sqlite.query("SELECT * FROM compute_reservation_drains").all();
    const released = store.listReservations();
    expect(store.recordReservationDrain("attempt", proof)).toBeTrue();
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual(receipt);
    expect(store.listReservations()).toEqual(released);
    database.sqlite
      .query("UPDATE compute_environment_reservations SET state='CANCELLING' WHERE claim_token='attempt'")
      .run();
    const occupied = store.listReservations();
    expect(store.recordReservationDrain("attempt", { ...proof, evidence: "supervisor_drained" })).toBeFalse();
    expect(store.recordReservationDrain("attempt", { ...proof, agentId: "replacement" })).toBeFalse();
    expect(store.listReservations()).toEqual(occupied);
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual(receipt);
    expect(() =>
      database.sqlite
        .query(`INSERT OR REPLACE INTO compute_reservation_drains
      (claim_token,environment_id,agent_id,agent_incarnation,descriptor_digest,evidence,recorded_at)
      VALUES ('attempt','remote','agent','incarnation',?,'supervisor_drained',?)`)
        .run(descriptorDigest, new Date().toISOString()),
    ).toThrow("immutable");
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual(receipt);
    expect(store.listReservations()).toEqual(occupied);
  } finally {
    database.close();
  }
});

for (const state of ["RUNNING", "CANCELLING", "RELEASED"] as const) {
  test(`controller restart revokes taskless claim even offline, initial state=${state}`, async () => {
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database);
    if (state === "CANCELLING")
      expect(repositories.computeEnvironments.transitionReservation("attempt", "RUNNING", "CANCELLING")).toBeTrue();
    if (state === "RELEASED")
      repositories.computeEnvironments.recordReservationDrain("attempt", {
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        descriptorDigest,
        evidence: "authenticated_drain",
      });
    const proof = database.sqlite.query("SELECT * FROM compute_reservation_drains").all();
    const f = fixture({
      options: {
        ...controllerCallbacks(repositories),
        connect: async () => {
          throw new Error("Offline");
        },
      },
    });
    try {
      expect(repositories.hasLiveReviewClaim("job", "attempt")).toBeTrue();
      await f.manager.poll();
      expect(repositories.hasLiveReviewClaim("job", "attempt")).toBeFalse();
      expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe(
        state === "RELEASED" ? "RELEASED" : "CANCELLING",
      );
      expect(database.sqlite.query("SELECT state FROM review_runs WHERE id='attempt'").get()).toEqual({
        state: "CANCELLED",
      });
      expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual(proof);
    } finally {
      await f.manager.stop();
      database.close();
    }
  });
}

test("controller restart durably terminates taskless claim before independent remote drain", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-taskless-"));
  roots.push(root);
  const path = join(root, "controller.sqlite");
  let database = new ParangDatabase(path);
  seedControllerAttempt(database);
  database.close();
  database = new ParangDatabase(path);
  const repositories = new Repositories(database);
  const f = fixture({ options: controllerCallbacks(repositories) });
  try {
    await f.manager.poll();
    await until(() => f.transports[0]?.messages.some((message) => message.type === "cancel") === true);
    expect(repositories.hasLiveReviewClaim("job", "attempt")).toBeFalse();
    expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");
    const heartbeat: Extract<ReviewAgentMessage, { type: "heartbeat" }> = {
      version: 1,
      type: "heartbeat",
      attemptId: "attempt",
      descriptorDigest,
      agentIncarnation: "incarnation",
      supervisorSequence: 1,
      authorizationRemainingMs: 1000,
    };
    f.transports[0]!.emit(heartbeat);
    await Bun.sleep(10);
    expect(
      repositories.heartbeatRemoteReviewJob("job", "attempt", {
        environmentId: "remote",
        agentIncarnation: "incarnation",
        descriptorDigest,
        observedAt: new Date().toISOString(),
        supervisorSequence: 2,
      }),
    ).toBe("revoked");
    expect(f.transports[0]!.messages.some((message) => message.type === "authorize")).toBeFalse();
    expect(database.sqlite.query("SELECT lease_expires_at,claim_token FROM review_jobs WHERE id='job'").get()).toEqual({
      lease_expires_at: null,
      claim_token: null,
    });
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    f.transports[0]!.emit({ version: 1, type: "cancel_ack", attemptId: "attempt", descriptorDigest, state: "drained" });
    await until(() => repositories.computeEnvironments.listReservations()[0]?.state === "RELEASED");
    expect(database.sqlite.query("SELECT evidence FROM compute_reservation_drains").get()).toEqual({
      evidence: "authenticated_drain",
    });
    expect(database.sqlite.query("SELECT state FROM review_runs WHERE id='attempt'").get()).toEqual({
      state: "CANCELLED",
    });
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
  } finally {
    await f.manager.stop();
    database.close();
  }
});

for (const defect of [
  "no-terminal-run",
  "expired-only",
  "released-only",
  "not-started-proof",
  "no-start-proof",
  "agent",
  "incarnation",
  "descriptor",
  "accepted",
  "negative",
] as const) {
  test.each([
    true,
    false,
  ])(`orphan storage refuses insufficient independent authority: ${defect} (start_ack received=%s)`, (startAcknowledged) => {
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database, descriptorDigest, startAcknowledged);
    try {
      if (defect === "expired-only")
        database.sqlite.query("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z'").run();
      else if (defect !== "no-terminal-run") repositories.cancelUnrestoredComputeAttempt("job", "attempt");
      if (defect === "released-only") repositories.computeEnvironments.releaseReservation("attempt", "drained");
      else
        repositories.computeEnvironments.recordReservationDrain("attempt", {
          environmentId: "remote",
          agentId: "agent",
          agentIncarnation: "incarnation",
          descriptorDigest,
          evidence:
            defect === "not-started-proof"
              ? "not_started"
              : defect === "no-start-proof" || startAcknowledged
                ? "authenticated_drain"
                : "supervisor_drained",
        });
      if (defect === "no-start-proof")
        database.sqlite.query("UPDATE compute_environment_reservations SET started_at=NULL").run();
      if (defect === "accepted")
        database.sqlite
          .query("UPDATE compute_environment_reservations SET accepted_at=?")
          .run(new Date().toISOString());
      if (defect === "negative")
        database.sqlite
          .query(`INSERT INTO compute_negative_result_receipts
        VALUES ('attempt','job','remote','agent','incarnation',?,?,'{}',?)`)
          .run(descriptorDigest, "e".repeat(64), new Date().toISOString());
      const receipt = {
        claimToken: "attempt",
        jobId: "job",
        environmentId: "remote",
        agentId: defect === "agent" ? "replacement" : "agent",
        agentIncarnation: defect === "incarnation" ? "new" : "incarnation",
        descriptorDigest: defect === "descriptor" ? "f".repeat(64) : descriptorDigest,
        resultDigest: "e".repeat(64),
      };
      expect(repositories.recordOrphanComputeResult(receipt)).toBeFalse();
      expect(() =>
        database.sqlite
          .query(`INSERT INTO compute_orphan_result_receipts
        (claim_token,job_id,environment_id,agent_id,agent_incarnation,descriptor_digest,result_digest,received_at)
        VALUES (?,?,?,?,?,?,?,?)`)
          .run(
            receipt.claimToken,
            receipt.jobId,
            receipt.environmentId,
            receipt.agentId,
            receipt.agentIncarnation,
            receipt.descriptorDigest,
            receipt.resultDigest,
            new Date().toISOString(),
          ),
      ).toThrow("orphan result requires exact terminated and physically drained attempt");
      expect(repositories.readOrphanComputeResult("attempt")).toBeNull();
    } finally {
      database.close();
    }
  });
}

test.skipIf(process.platform !== "linux")(
  "cancel-unknown recovers original pre-send reservation after lost proof and controller restart",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const root = await mkdtemp(join(tmpdir(), "parang-pre-send-recovery-"));
    roots.push(root);
    const path = join(root, "controller.sqlite");
    let database = new ParangDatabase(path);
    seedControllerAttempt(database, descriptorDigest, false);
    database.close(); // The controller died after persisting DISPATCHING, before any frame.
    database = new ParangDatabase(path);
    let repositories = new Repositories(database);
    const resident = new ResidentReviewAgent({
      runtimeRoot: join(root, "agent"),
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      runtimeVersion: hello.runtimeVersion,
      sdkVersion: hello.sdkVersion,
      policyDigest,
      runtimeDigest: "e".repeat(64),
      presets: ["review-luna"],
      capabilities: [...COMPUTE_REQUIRED_CAPABILITIES],
      laneLimit: 3,
      execute: async () => {
        throw new Error("Must never execute");
      },
    });
    await resident.listen();
    const lock = await acquireNativeFileLock(join(root, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: resident.options.runtimeRoot,
      agentId: "agent",
      agentDir: join(root, "provider"),
      lockFd: lock.fd,
    });
    Object.assign(resident.options, backend);
    const socket = connect(resident.socketPath);
    const decoder = new ReviewAgentFrameDecoder();
    let transport: TransportFixture | undefined;
    let loseProof = true;
    let lost = false;
    let greeting = false;
    socket.on("error", () => {});
    socket.on("data", (bytes) => {
      for (const message of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
        if (message.type === "hello") {
          greeting = true;
          continue;
        }
        if (message.type === "cancel_unknown_ack" && loseProof) {
          lost = true;
          void transport?.close();
          continue;
        }
        if (transport && !transport.ended) transport.emit(message);
      }
    });
    const create = () =>
      fixture({
        options: controllerCallbacks(repositories),
        onMessage: (message, connection) => {
          transport = connection;
          socket.write(encodeReviewAgentFrame(message));
        },
      });
    let controller: ReturnType<typeof create> | undefined;
    try {
      await until(() => greeting);
      controller = create();
      await controller.manager.poll();
      await until(() => lost);
      expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
      expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");
      await controller.manager.stop();
      database.close();
      database = new ParangDatabase(path);
      repositories = new Repositories(database);
      loseProof = false;
      controller = create();
      await controller.manager.poll();
      await until(() => repositories.computeEnvironments.listReservations()[0]?.state === "RELEASED");
      await until(() => repositories.computeEnvironments.get("remote")?.status === "ready");
      const drains = database.sqlite.query("SELECT * FROM compute_reservation_drains").all();
      expect(drains).toMatchObject([
        {
          claim_token: "attempt",
          environment_id: "remote",
          agent_id: "agent",
          agent_incarnation: "incarnation",
          descriptor_digest: descriptorDigest,
          evidence: "not_started",
        },
      ]);
      expect(database.sqlite.query("SELECT started_at FROM compute_environment_reservations").get()).toEqual({
        started_at: null,
      });
      expect(repositories.readAcceptedComputeResult("attempt")).toBeNull();
      expect(repositories.readNegativeComputeResult("attempt")).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
      expect(
        controller.transports[0]!.messages.some((message) =>
          ["direct_start", "authorize", "result_ack"].includes(message.type),
        ),
      ).toBeFalse();
      await controller.manager.stop();
      database.close();
      database = new ParangDatabase(path);
      expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual(drains);
    } finally {
      await controller?.manager.stop();
      socket.destroy();
      await resident.close();
      backend.close();
      lock();
      database.close();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "capable unknown drain ACK remains discoverable across manager restart without journal admission proof",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const root = await mkdtemp(join(tmpdir(), "parang-unknown-restart-"));
    roots.push(root);
    const path = join(root, "controller.sqlite");
    let database = new ParangDatabase(path);
    let repositories = seedControllerAttempt(database, descriptorDigest, false);
    const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1"];
    const resident = new ResidentReviewAgent({
      runtimeRoot: join(root, "agent"),
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      runtimeVersion: hello.runtimeVersion,
      sdkVersion: hello.sdkVersion,
      policyDigest,
      runtimeDigest: "e".repeat(64),
      presets: ["review-luna"],
      capabilities,
      laneLimit: 3,
      execute: async () => {
        throw new Error("Must never execute");
      },
    });
    await resident.listen();
    const lock = await acquireNativeFileLock(join(root, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: resident.options.runtimeRoot,
      agentId: "agent",
      agentDir: join(root, "provider"),
      lockFd: lock.fd,
    });
    Object.assign(resident.options, backend);
    const socket = connect(resident.socketPath);
    socket.on("error", () => {});
    const decoder = new ReviewAgentFrameDecoder();
    const emitted: ReviewAgentMessage[] = [];
    let transport: TransportFixture | undefined;
    socket.on("data", (bytes) => {
      for (const message of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
        emitted.push(message);
        if (message.type !== "hello" && transport && !transport.ended) transport.emit(message);
      }
    });
    const create = () =>
      fixture({
        hello: { ...hello, capabilities },
        options: controllerCallbacks(repositories),
        onMessage: (message, connection) => {
          transport = connection;
          socket.write(encodeReviewAgentFrame(message));
        },
      });
    let controller: ReturnType<typeof create> | undefined;
    try {
      await until(() => emitted.some((message) => message.type === "hello"));
      controller = create();
      await controller.manager.poll();
      await until(() =>
        emitted.some((message) => message.type === "cancel_unknown_ack" && message.drainReceipt !== null),
      );
      // This observation is written after cancelUnknown has processed the ACK.
      await until(
        () =>
          repositories.computeEnvironments.get("remote")?.diagnostic === "Waiting for unresolved executions to drain",
      );
      const reservation = repositories.computeEnvironments.listReservations()[0];
      expect(reservation).toMatchObject({
        claimToken: "attempt",
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        descriptorDigest,
        state: "CANCELLING",
        startedAt: null,
      });
      expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id='job'").get()).toEqual({
        state: "CANCELLED",
      });
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
      await controller.manager.stop();
      database.close();
      database = new ParangDatabase(path);
      repositories = new Repositories(database);
      expect(repositories.computeEnvironments.listReservations()[0]).toMatchObject({
        claimToken: "attempt",
        state: "CANCELLING",
        agentId: "agent",
        agentIncarnation: "incarnation",
        descriptorDigest,
      });
      const prior = emitted.length;
      controller = create();
      await controller.manager.poll();
      await until(() => emitted.slice(prior).some((message) => message.type === "reconcile_ack"));
      await until(() => repositories.computeEnvironments.listReservations()[0]?.state === "RELEASED");
      const inventory = emitted.slice(prior).find((message) => message.type === "reconcile_ack");
      if (inventory?.type !== "reconcile_ack") throw new Error("Missing reconciliation inventory");
      expect(inventory.attempts).toMatchObject([
        { attemptId: "attempt", descriptorDigest, state: "drained", drainReceipt: { evidence: "not_started" } },
      ]);
      expect(inventory.attempts[0]?.admissionReceipt).toBeUndefined();
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id='job'").get()).toEqual({
        state: "CANCELLED",
      });
      expect(database.sqlite.query("SELECT * FROM remote_prestart_admission_receipts").all()).toEqual([]);
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
      expect(
        controller.transports
          .flatMap((item) => item.messages)
          .some((message) => ["direct_start", "authorize", "result_ack"].includes(message.type)),
      ).toBeFalse();
    } finally {
      await controller?.manager.stop();
      socket.destroy();
      await resident.close();
      backend.close();
      lock();
      database.close();
    }
  },
);

test("live ready session reconciles operator stop after drained ACK without reconnect", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-live-operator-stop-"));
  roots.push(root);
  const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1"];
  const finish = Promise.withResolvers<void>();
  let executions = 0;
  let aborted = false;
  const resident = new ResidentReviewAgent({
    runtimeRoot: join(root, "agent"),
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    runtimeVersion: hello.runtimeVersion,
    sdkVersion: hello.sdkVersion,
    policyDigest,
    runtimeDigest: computeRuntimeDigest(hello.runtimeVersion, hello.sdkVersion),
    presets: ["review-luna"],
    capabilities,
    laneLimit: 3,
    prepareDirectSource: async () => {},
    execute: async ({ signal }) => {
      executions++;
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      await finish.promise;
      return { result: null, drainProof: { waitpidEchild: true, outputEof: true } };
    },
  });
  await resident.listen();
  const socket = connect(resident.socketPath);
  socket.on("error", () => {});
  const decoder = new ReviewAgentFrameDecoder();
  const emitted: ReviewAgentMessage[] = [];
  let transport: TransportFixture | undefined;
  socket.on("data", (bytes) => {
    for (const frame of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
      emitted.push(frame);
      if (frame.type !== "hello" && transport && !transport.ended) transport.emit(frame);
    }
  });
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, true, "agent", true);
  const controller = fixture({
    hello: { ...hello, capabilities },
    options: {
      ...controllerCallbacks(repositories),
      livenessTimeoutMs: 60_000,
      listCheckingEnvironmentRequeues: (limit, after) => repositories.listCheckingEnvironmentRequeues(limit, after),
      isCheckingEnvironmentRequeue: (token) => repositories.isCheckingEnvironmentRequeue(token),
      getCheckingEnvironmentRequeue: (token) => repositories.getCheckingEnvironmentRequeue(token),
      settleEnvironmentRequeue: (id, item, proof, opts) => repositories.settleEnvironmentRequeue(id, item, proof, opts),
    },
    onMessage: (message, connection) => {
      transport = connection;
      socket.write(encodeReviewAgentFrame(message));
    },
  });
  try {
    await until(() => emitted.some((frame) => frame.type === "hello"));
    await controller.manager.poll();
    await until(() => repositories.computeEnvironments.get("remote")?.status === "ready");
    expect(
      repositories.computeEnvironments.reserve({
        jobId: "job",
        claimToken: "attempt",
        environmentId: "remote",
        configurationRevision: 2,
      }),
    ).toBeTrue();
    const completion = controller.manager.execute(computeInput(await evidence()));
    void completion.catch(() => {});
    await until(() => executions === 1 && repositories.computeEnvironments.listReservations()[0]?.state === "RUNNING");
    const start = controller.transports[0]!.messages.find((frame) => frame.type === "direct_start");
    if (start?.type !== "direct_start") throw new Error("Missing live start");
    const target = { jobId: "job", attempt: 1, pullRequestNumber: 1 };
    database.sqlite.exec("UPDATE compute_environments SET enabled=0 WHERE id='remote'");
    expect(repositories.beginEnvironmentRequeue("live-stop", "remote", 2, [target]).items[0]?.state).toBe("checking");
    await controller.manager.poll();
    await until(() => aborted);
    expect(repositories.getEnvironmentRequeue("live-stop")?.items[0]?.state).toBe("checking");
    expect(repositories.computeEnvironments.listReservations()[0]?.state).not.toBe("RELEASED");
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    const priorReconciles = controller.transports[0]!.messages.filter((frame) => frame.type === "reconcile").length;
    finish.resolve();
    await until(() => emitted.some((frame) => frame.type === "cancel_ack" && frame.state === "drained"));
    await until(() =>
      (controller.manager as unknown as { awaitingDrainInventory: Set<string> }).awaitingDrainInventory.has("attempt"),
    );
    expect(repositories.getEnvironmentRequeue("live-stop")?.items[0]?.state).toBe("checking");
    expect(repositories.computeEnvironments.listReservations()[0]?.state).not.toBe("RELEASED");
    await controller.manager.poll();
    await until(() => repositories.getEnvironmentRequeue("live-stop")?.items[0]?.state === "requeued");
    const reconciles = controller.transports[0]!.messages.filter((frame) => frame.type === "reconcile");
    expect(reconciles.length).toBeGreaterThan(priorReconciles);
    expect(reconciles.at(-1)).toMatchObject({
      attempts: [{ attemptId: "attempt", descriptorDigest: start.descriptorDigest }],
    });
    expect(
      emitted.some(
        (frame) =>
          frame.type === "reconcile_ack" &&
          frame.attempts.some(
            (entry) =>
              entry.attemptId === "attempt" &&
              entry.descriptorDigest === start.descriptorDigest &&
              entry.state === "drained" &&
              entry.resultDigest === null &&
              entry.admissionReceipt?.decision === "admitted" &&
              entry.admissionReceipt.closedNoResult,
          ),
      ),
    ).toBeTrue();
    expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("RELEASED");
    expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id='job'").get()).toEqual({
      state: "QUEUED",
      claim_token: null,
    });
    expect(executions).toBe(1);
    expect(controller.connections).toHaveLength(1);
    expect(controller.transports[0]!.ended).toBeFalse();
  } finally {
    finish.resolve();
    await controller.manager.stop();
    socket.destroy();
    await resident.close();
    database.close();
  }
});

for (const disposition of [
  "sealed",
  "defer",
  "shutdown",
  "expiry",
  "unaccepted-expiry",
  "unaccepted-shutdown",
] as const) {
  test(`live remote result and drain after Stop: ${disposition}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-live-operator-result-"));
    roots.push(root);
    const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1"];
    const finish = Promise.withResolvers<void>();
    let executions = 0;
    let aborted = false;
    const resident = new ResidentReviewAgent({
      runtimeRoot: join(root, "agent"),
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      runtimeVersion: hello.runtimeVersion,
      sdkVersion: hello.sdkVersion,
      policyDigest,
      runtimeDigest: computeRuntimeDigest(hello.runtimeVersion, hello.sdkVersion),
      presets: ["review-luna"],
      capabilities,
      laneLimit: 3,
      prepareDirectSource: async () => {},
      execute: async ({ signal }) => {
        executions++;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
          },
          { once: true },
        );
        await finish.promise;
        return { result, drainProof: { waitpidEchild: true, outputEof: true } };
      },
    });
    await resident.listen();
    const socket = connect(resident.socketPath);
    socket.on("error", () => {});
    const decoder = new ReviewAgentFrameDecoder();
    const emitted: ReviewAgentMessage[] = [];
    let transport: TransportFixture | undefined;
    let heldDrain: ReviewAgentMessage | undefined;
    socket.on("data", (bytes) => {
      for (const frame of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
        emitted.push(frame);
        if (frame.type === "cancel_ack" && frame.state === "drained") heldDrain = frame;
        else if (frame.type !== "hello" && transport && !transport.ended) transport.emit(frame);
      }
    });
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database, descriptorDigest, true, "agent", true);
    database.sqlite.exec("UPDATE repositories SET github_host='github.com' WHERE id='repo'");
    const description = createDescriptionObservationV1({ title: "Review", body: "Result before stop" });
    const snapshot = {
      repositoryId: "repo",
      pullRequestNumber: 1,
      headSha: "1".repeat(40),
      baseSha: "2".repeat(40),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    };
    repositories.insertOrGetReviewDescriptionSnapshot(snapshot);
    const epoch = "f".repeat(64);
    database.sqlite
      .query(
        `UPDATE review_jobs SET evidence_epoch=?,policy_digest=?,observed_description_digest=?,projection_digest=? WHERE id='job'`,
      )
      .run(epoch, policyDigest, snapshot.observedDescriptionDigest, snapshot.projectionDigest);
    database.sqlite.query("UPDATE review_runs SET evidence_epoch=? WHERE id='attempt'").run(epoch);
    const identity = {
      channel: "review" as const,
      repositoryId: "repo",
      pullRequestNumber: 1,
      headSha: snapshot.headSha,
      baseSha: snapshot.baseSha,
      reviewConfigId: "c".repeat(64),
      policyDigest,
      observedDescriptionDigest: snapshot.observedDescriptionDigest,
      projectionDigest: snapshot.projectionDigest,
      evidenceEpoch: epoch,
      verdict: "APPROVED" as const,
      descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
    };
    const controller = fixture({
      hello: { ...hello, capabilities },
      options: {
        ...controllerCallbacks(repositories),
        livenessTimeoutMs: 60_000,
        listCheckingEnvironmentRequeues: (limit, after) => repositories.listCheckingEnvironmentRequeues(limit, after),
        isCheckingEnvironmentRequeue: (token) => repositories.isCheckingEnvironmentRequeue(token),
        getCheckingEnvironmentRequeue: (token) => repositories.getCheckingEnvironmentRequeue(token),
        recordEnvironmentRequeueResult: (receipt) => repositories.recordEnvironmentRequeueResult(receipt),
        settleEnvironmentRequeue: (id, item, proof, opts) =>
          repositories.settleEnvironmentRequeue(id, item, proof, opts),
      },
      onMessage: (message, connection) => {
        transport = connection;
        socket.write(encodeReviewAgentFrame(message));
      },
    });
    try {
      await until(() => emitted.some((frame) => frame.type === "hello"));
      await controller.manager.poll();
      await until(() => repositories.computeEnvironments.get("remote")?.status === "ready");
      expect(
        repositories.computeEnvironments.reserve({
          jobId: "job",
          claimToken: "attempt",
          environmentId: "remote",
          configurationRevision: 2,
        }),
      ).toBeTrue();
      const completion = controller.manager.execute(computeInput(await evidence()));
      await until(
        () => executions === 1 && repositories.computeEnvironments.listReservations()[0]?.state === "RUNNING",
      );
      const target = { jobId: "job", attempt: 1, pullRequestNumber: 1 };
      database.sqlite.exec("UPDATE compute_environments SET enabled=0 WHERE id='remote'");
      expect(repositories.beginEnvironmentRequeue("live-result", "remote", 2, [target]).items[0]?.state).toBe(
        "checking",
      );
      await controller.manager.poll();
      await until(() => aborted);
      finish.resolve();
      const outcome = await completion;
      if (outcome.kind !== "analysis_completed") throw new Error("Expected live analysis result");
      await until(() => heldDrain !== undefined);
      const materialize = () => {
        const body = `Accepted review\n${publicationMarkerV2(identity)}`;
        return repositories.materializePublicationIntentV2({
          ...identity,
          body,
          publisherHost: "github.com",
          publisherUserId: "101",
          publisherLogin: "reviewer",
          nativeAuthority: {
            jobId: "job",
            jobClaimToken: "attempt",
            sourceSnapshotDigest: "2".repeat(64),
            acceptedSynthesisDigest: "3".repeat(64),
            bodyDigest: publicationBodyDigestV2(body),
          },
        });
      };
      if (disposition !== "sealed") {
        // The validator can be interrupted either before sealing or between
        // materialization and the separate compute-acceptance transaction.
        if (disposition.startsWith("unaccepted-")) materialize();
        transport!.emit(heldDrain!);
        await until(() =>
          (controller.manager as unknown as { awaitingDrainInventory: Set<string> }).awaitingDrainInventory.has(
            "attempt",
          ),
        );
        await controller.manager.poll();
        await until(() => repositories.getEnvironmentRequeue("live-result")?.items[0]?.state === "excluded");
        expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("RELEASED");
        if (disposition === "defer") {
          expect(
            repositories.deferReviewJob("job", "attempt", {
              kind: "runtime_failure",
              code: "github_rate_limited",
              detail: { phase: "controller" },
              retry: "defer",
              phase: "controller",
            }),
          ).toBeTrue();
        } else if (disposition.endsWith("shutdown")) {
          expect(repositories.requeueInterruptedReviewJob("job", "attempt", { reason: "shutdown" })).toBeTrue();
        } else {
          database.sqlite
            .query("UPDATE review_jobs SET lease_expires_at=? WHERE id='job'")
            .run(new Date(0).toISOString());
          repositories.reconcileExpiredLeases();
        }
        expect(
          database.sqlite.query("SELECT state,claim_token,completion_code FROM review_jobs WHERE id='job'").get(),
        ).toEqual({ state: "CANCELLED", claim_token: null, completion_code: "operator_result_not_replayed" });
        expect(database.sqlite.query("SELECT state,outcome_code FROM review_runs WHERE id='attempt'").get()).toEqual({
          state: "CANCELLED",
          outcome_code: "operator_result_not_replayed",
        });
        expect(database.sqlite.query("SELECT count(*) AS count FROM review_runs WHERE job_id='job'").get()).toEqual({
          count: 1,
        });
        expect(executions).toBe(1);
        return;
      }
      const seal = materialize();
      expect(
        repositories.acceptComputeResult({
          claimToken: "attempt",
          environmentId: outcome.delivery.environmentId,
          agentIncarnation: outcome.delivery.agentIncarnation,
          descriptorDigest: outcome.delivery.descriptorDigest,
          resultDigest: outcome.delivery.resultDigest,
          sealIdentityDigest: seal.identityDigest,
        }),
      ).toBeTrue();
      await controller.manager.acknowledge(outcome.delivery);
      expect(repositories.getEnvironmentRequeue("live-result")?.items[0]?.state).toBe("checking");
      expect(repositories.computeEnvironments.listReservations()[0]?.state).not.toBe("RELEASED");
      expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
      const priorReconciles = controller.transports[0]!.messages.filter((frame) => frame.type === "reconcile").length;
      transport!.emit(heldDrain!);
      await until(() =>
        (controller.manager as unknown as { awaitingDrainInventory: Set<string> }).awaitingDrainInventory.has(
          "attempt",
        ),
      );
      expect(repositories.computeEnvironments.listReservations()[0]?.state).not.toBe("RELEASED");
      await controller.manager.poll();
      await until(() => repositories.getEnvironmentRequeue("live-result")?.items[0]?.state === "excluded");
      expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("RELEASED");
      const reconciles = controller.transports[0]!.messages.filter((frame) => frame.type === "reconcile");
      expect(reconciles.length).toBeGreaterThan(priorReconciles);
      expect(reconciles.at(-1)).toMatchObject({
        attempts: [{ attemptId: "attempt", descriptorDigest: outcome.delivery.descriptorDigest }],
      });
      expect(
        emitted.some(
          (frame) =>
            frame.type === "reconcile_ack" &&
            frame.attempts.some(
              (entry) =>
                entry.attemptId === "attempt" &&
                entry.state === "drained" &&
                entry.resultDigest === outcome.delivery.resultDigest &&
                entry.drainReceipt?.evidence === "supervisor_drained",
            ),
        ),
      ).toBeTrue();
      expect(database.sqlite.query("SELECT count(*) AS count FROM review_publication_intents").get()).toEqual({
        count: 1,
      });
      expect(emitted.filter((frame) => frame.type === "result" && frame.attemptId === "attempt")).toHaveLength(1);
      expect(executions).toBe(1);
      expect(controller.connections).toHaveLength(1);
      expect(controller.transports[0]!.ended).toBeFalse();
    } finally {
      finish.resolve();
      await controller.manager.stop();
      socket.destroy();
      await resident.close();
      database.close();
    }
  });
}

for (const provenance of [
  "operator",
  "legacy",
  "legacy after resident restart",
  "queued before Stop delivery",
  "native preparation before Stop delivery",
] as const) {
  test.skipIf(process.platform !== "linux")(
    `operator unknown fence reconnect checks provenance: ${provenance}`,
    async () => {
      const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
      const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
      const prepared = provenance === "native preparation before Stop delivery";
      const queued = provenance === "queued before Stop delivery" || prepared;
      const original = queued ? await runningAttempt({}, false) : undefined;
      const start = original?.transports[0]?.messages.find((frame) => frame.type === "direct_start");
      await original?.manager.stop();
      if (queued && !start) throw new Error("Expected preparation descriptor");
      const descriptorDigest = start?.descriptorDigest ?? "b".repeat(64);
      const root = await mkdtemp(join(tmpdir(), "parang-operator-unknown-"));
      roots.push(root);
      const path = join(root, "controller.sqlite");
      let database = new ParangDatabase(path);
      let repositories = seedControllerAttempt(database, descriptorDigest, false);
      database.sqlite.exec("UPDATE compute_environments SET enabled=0 WHERE id='remote'");
      const target = { jobId: "job", attempt: 1, pullRequestNumber: 1 };
      expect(repositories.beginEnvironmentRequeue("op", "remote", 2, [target]).items[0]?.state).toBe("checking");
      const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1", "operator-unknown-fence-v1"];
      let resident = new ResidentReviewAgent({
        runtimeRoot: join(root, "agent"),
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        runtimeVersion: hello.runtimeVersion,
        sdkVersion: hello.sdkVersion,
        policyDigest,
        runtimeDigest: "e".repeat(64),
        presets: ["review-luna"],
        capabilities,
        laneLimit: 3,
        execute: async () => {
          throw new Error("Must never execute");
        },
      });
      await resident.listen();
      const lock = await acquireNativeFileLock(join(root, "native.lock"), 0);
      const bin = join(root, "bin");
      const inheritedPath = process.env.PATH;
      const executorOptions = {
        runtimeRoot: resident.options.runtimeRoot,
        agentId: "agent",
        agentDir: join(root, "provider"),
        lockFd: lock.fd,
        approvedSourceHost: "github.com",
        environment: { PATH: `${bin}:/usr/bin:/bin`, HOME: root },
      };
      let backend = createAgentReviewExecutor(executorOptions);
      Object.assign(resident.options, backend);
      if (provenance !== "operator") {
        const identity = {
          attemptId: "attempt",
          descriptorDigest,
          environmentId: "remote",
          agentId: "agent",
          agentIncarnation: "incarnation",
        };
        const journal = new ReviewAgentJournal(join(resident.options.runtimeRoot, "attempts.sqlite"));
        try {
          if (start) {
            journal.prepare(start.descriptor, 3, "agent");
            if (prepared) {
              journal.enterPreparation("attempt", descriptorDigest, "agent");
              // A supervised command really runs and drains, but the source host refuses it.
              await mkdir(bin);
              await writeFile(join(bin, "gh"), `#!/bin/sh\n: > '${join(root, "gh-ran")}'\nexit 1\n`, { mode: 0o700 });
              process.env.PATH = executorOptions.environment.PATH;
              await expect(backend.prepareDirectSource(start.descriptor, new AbortController().signal)).rejects.toThrow(
                "Unable to read review source metadata",
              );
              expect(await Bun.file(join(root, "gh-ran")).exists()).toBe(true);
              expect(backend.recoverDrainProof(journal.get("attempt")!)?.evidence).toBe("supervisor_drained");
            }
          } else expect(journal.cancelUnknown(identity, () => backend.cancelUnknown(identity))).not.toBeNull();
        } finally {
          journal.close();
        }
        if (provenance === "legacy after resident restart" || queued) {
          await resident.close();
          backend.close();
          backend = createAgentReviewExecutor(executorOptions);
          resident = new ResidentReviewAgent({ ...resident.options, ...backend, agentIncarnation: "restarted" });
          await resident.listen();
        }
      }
      const socket = connect(resident.socketPath);
      socket.on("error", () => {});
      const decoder = new ReviewAgentFrameDecoder();
      const emitted: ReviewAgentMessage[] = [];
      let transport: TransportFixture | undefined;
      socket.on("data", (bytes) => {
        for (const frame of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
          emitted.push(frame);
          if (frame.type !== "hello" && transport && !transport.ended) transport.emit(frame);
        }
      });
      const create = () =>
        fixture({
          hello: { ...hello, capabilities, agentIncarnation: resident.options.agentIncarnation },
          options: {
            ...controllerCallbacks(repositories),
            listCheckingEnvironmentRequeues: (limit, after) =>
              repositories.listCheckingEnvironmentRequeues(limit, after),
            isCheckingEnvironmentRequeue: (token) => repositories.isCheckingEnvironmentRequeue(token),
            getCheckingEnvironmentRequeue: (token) => repositories.getCheckingEnvironmentRequeue(token),
            settleEnvironmentRequeue: (id, item, proof, options) =>
              repositories.settleEnvironmentRequeue(id, item, proof, options),
          },
          onMessage: (message, connection) => {
            transport = connection;
            socket.write(encodeReviewAgentFrame(message));
          },
        });
      let controller: ReturnType<typeof create> | undefined;
      try {
        await until(() => emitted.some((frame) => frame.type === "hello"));
        controller = create();
        await controller.manager.poll();
        await until(() => emitted.some((frame) => frame.type === (prepared ? "reconcile_ack" : "cancel_unknown_ack")));
        if (prepared) {
          // The restarted resident already closed this preparation from its exact native receipt.
          await until(() => repositories.getEnvironmentRequeue("op")?.items[0]?.state === "requeued");
          expect(controller.transports[0]!.messages.some((frame) => frame.type === "cancel")).toBeFalse();
          expect(database.sqlite.query("SELECT evidence FROM compute_reservation_drains").all()).toEqual([
            { evidence: "supervisor_drained" },
          ]);
        } else if (queued) {
          await controller.manager.poll();
          await until(() => emitted.some((frame) => frame.type === "cancel_ack"));
          expect(controller.transports[0]!.messages).toContainEqual(
            expect.objectContaining({
              type: "cancel",
              attemptId: "attempt",
              descriptorDigest,
              reason: "operator_requeue",
            }),
          );
        }
        const unknownProbe = controller.transports[0]!.messages.find(
          (frame) => frame.type === "operator_cancel_unknown",
        );
        if (prepared) expect(unknownProbe).toBeUndefined();
        else
          expect(unknownProbe).toMatchObject({
            attemptId: "attempt",
            descriptorDigest,
            agentIncarnation: "incarnation",
            agentId: "agent",
            environmentId: "remote",
          });
        expect(repositories.getEnvironmentRequeue("op")?.items[0]?.state).toBe(prepared ? "requeued" : "checking");
        await controller.manager.stop();
        database.close();
        database = new ParangDatabase(path);
        repositories = new Repositories(database);
        controller = create();
        await controller.manager.poll();
        await until(() => repositories.getEnvironmentRequeue("op")?.items[0]?.state === "requeued");
        expect(
          database.sqlite.query("SELECT state FROM compute_environment_reservations WHERE claim_token='attempt'").get(),
        ).toEqual({ state: "RELEASED" });
        expect(database.sqlite.query("SELECT state FROM review_runs WHERE job_id='job'").all()).toEqual([
          { state: "CANCELLED" },
        ]);
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id='job'").get()).toEqual({
          state: "QUEUED",
        });
        expect(
          emitted.some(
            (frame) =>
              frame.type === "reconcile_ack" &&
              frame.attempts.some(
                (entry) => entry.admissionReceipt?.decision === "never_admit" && entry.admissionReceipt.closedNoResult,
              ),
          ),
        ).toBeTrue();
      } finally {
        await controller?.manager.stop();
        socket.destroy();
        if (inheritedPath === undefined) delete process.env.PATH;
        else process.env.PATH = inheritedPath;
        await resident.close();
        backend.close();
        lock();
        database.close();
      }
    },
  );
}

test.each([
  "proof",
  "absent-proof",
  "agent",
  "incarnation",
  "environment",
  "descriptor",
  "attempt",
])("cancel-unknown requires authenticated exact positive evidence: %s", async (defect) => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, false);
  const controller = fixture({
    options: controllerCallbacks(repositories),
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((attempt) => ({ ...attempt, state: "unknown", resultDigest: null })),
        });
      if (message.type === "cancel_unknown") {
        const { version, type, ...identity } = message;
        const changed = {
          ...identity,
          ...(defect === "agent" ? { agentId: "replacement" } : {}),
          ...(defect === "incarnation" ? { agentIncarnation: "replacement" } : {}),
          ...(defect === "environment" ? { environmentId: "replacement" } : {}),
          ...(defect === "descriptor" ? { descriptorDigest: "f".repeat(64) } : {}),
          ...(defect === "attempt" ? { attemptId: "replacement" } : {}),
        };
        transport.emit({
          version,
          type: "cancel_unknown_ack",
          ...changed,
          drainReceipt: defect === "absent-proof" ? null : { ...changed, evidence: "not_started" },
        });
      }
    },
  });
  try {
    await controller.manager.poll();
    await until(() => controller.transports[0]?.messages.some((message) => message.type === "cancel_unknown") === true);
    if (defect === "proof") {
      await until(() => repositories.computeEnvironments.listReservations()[0]?.state === "RELEASED");
      expect(database.sqlite.query("SELECT evidence FROM compute_reservation_drains").get()).toEqual({
        evidence: "not_started",
      });
    } else {
      await Bun.sleep(20);
      expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");
      expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    }
    expect(database.sqlite.query("SELECT started_at FROM compute_environment_reservations").get()).toEqual({
      started_at: null,
    });
  } finally {
    await controller.manager.stop();
    database.close();
  }
});

test("restart cancels taskless persisted attempt without renewal or freeing occupancy", async () => {
  const registry = new RegistryFixture();
  registry.reserve("attempt", "RUNNING", descriptorDigest);
  let live = true;
  const cancellation = {
    cancelUnrestoredAttempt: () => {
      live = false;
      return true;
    },
  };
  const f = fixture({ registry, options: { ...cancellation, hasLiveClaim: () => live } });
  await f.manager.poll();
  await until(() => f.transports[0]?.messages.some((message) => message.type === "reconcile") === true);
  await Bun.sleep(10);
  f.transports[0]!.emit({
    version: 1,
    type: "heartbeat",
    attemptId: "attempt",
    descriptorDigest,
    agentIncarnation: "incarnation",
    supervisorSequence: 1,
    authorizationRemainingMs: 1000,
  });
  await Bun.sleep(10);
  expect(f.heartbeats).toEqual([]);
  expect(live).toBeFalse();
  expect(registry.reservations[0]?.state).toBe("CANCELLING");
  expect(f.transports[0]!.messages.some((message) => message.type === "authorize")).toBeFalse();
  expect(f.transports[0]!.messages.some((message) => message.type === "cancel")).toBeTrue();
});

test.each([
  true,
  false,
])("orphan retirement survives controller restart and lost ACK to unblock expired retained spool only (start_ack received=%s)", async (startAcknowledged) => {
  const root = await mkdtemp(join(tmpdir(), "parang-orphan-spool-"));
  roots.push(root);
  await chmod(root, 0o700);
  const journalPath = join(root, "journal.sqlite");
  let journal = new ReviewAgentJournal(journalPath);
  const now = Date.now();
  const original = await runningAttempt({}, startAcknowledged, (message) => {
    // Native admission is durable even when its start ACK never reaches the controller.
    if (message.type === "direct_start") startPreparedAttempt(journal, message.descriptor, 3, "agent", now);
    return false;
  });
  const start = original.transports[0]!.messages.find((message) => message.type === "direct_start");
  if (start?.type !== "direct_start") throw new Error("Missing actual descriptor");
  await original.manager.stop();
  const path = join(root, "controller.sqlite");
  let database = new ParangDatabase(path);
  seedControllerAttempt(database, start.descriptorDigest, startAcknowledged);
  database.close();
  database = new ParangDatabase(path);
  let repositories = new Repositories(database);
  expect(repositories.cancelUnrestoredComputeAttempt("job", "attempt")).toBeTrue();
  const custody = new RemoteWorktreeCustody(database);
  const digest = reviewAgentResultDigest(result);
  expect(
    custody.recordHeld(
      {
        version: 1,
        type: "worktree_custody",
        environmentId: "remote",
        agentIncarnation: "incarnation",
        attemptId: "attempt",
        descriptorDigest: start.descriptorDigest,
        markerDigest: "c".repeat(64),
        workspaceRoot: "/authenticated/workspaces",
        checkoutName: "attempt",
        custodyDisposition: "normal_success",
        resultDigest: digest,
        drained: true,
      },
      "attempt",
      "incarnation",
    ),
  ).toBeTrue();
  const held = custody.listHeld();
  const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
  const message: Extract<ReviewAgentMessage, { type: "result" }> = {
    version: 1,
    type: "result",
    attemptId: "attempt",
    descriptorDigest: start.descriptorDigest,
    agentIncarnation: "incarnation",
    result,
    resultDigest: digest,
  };
  journal.recordResult(message, now);
  const drainReceipt = {
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    attemptId: "attempt",
    descriptorDigest: start.descriptorDigest,
    evidence: "supervisor_drained" as const,
  };
  journal.markDrained("attempt", start.descriptorDigest, { waitpidEchild: true, outputEof: true }, drainReceipt);
  const verifiedDrain = journal.reconcile([{ attemptId: "attempt", descriptorDigest: start.descriptorDigest }])
    .attempts[0]!.drainReceipt;
  expect(verifiedDrain).toEqual(drainReceipt);
  expect(repositories.computeEnvironments.recordReservationDrain("attempt", verifiedDrain!)).toBeTrue();
  const reservation = repositories.computeEnvironments.listReservations();
  const startProof = database.sqlite.query("SELECT started_at FROM compute_environment_reservations").get();
  if (!startAcknowledged) expect(startProof).toEqual({ started_at: null });
  const later = now + REVIEW_AGENT_RESULT_RETENTION_MS + 1;
  const next = { ...start.descriptor, attemptId: "next", deadlineMs: later + 30_000 };
  expect(() => journal.prepare(next, 3, hello.agentId, later)).toThrow(
    "Retained results require controller reconciliation",
  );
  const controllers: ComputeSessionManager[] = [];
  const create = (loseAck: boolean, defect = "") => {
    const controller = fixture({
      hello: { ...hello, agentIncarnation: "restarted", ...(defect === "agent" ? { agentId: "replacement" } : {}) },
      options: { ...controllerCallbacks(repositories), custody: new RemoteWorktreeCustody(database) },
      onMessage: (item, transport) => {
        if (item.type === "reconcile") {
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: [
              {
                attemptId: "attempt",
                state: "drained",
                descriptorDigest: defect === "descriptor" ? "f".repeat(64) : start.descriptorDigest,
                resultDigest: defect === "result" ? "f".repeat(64) : digest,
              },
            ],
          });
          if (loseAck) {
            const write = transport.write.bind(transport);
            transport.write = async (bytes) => {
              if (new ReviewAgentFrameDecoder().push(bytes).some((frame) => frame.type === "result_ack")) {
                expect(repositories.readOrphanComputeResult("attempt")?.resultDigest).toBe(digest);
                throw new Error("Lost orphan ACK");
              }
              await write(bytes);
            };
          }
        }
        if (item.type === "result_ack")
          journal.acknowledgeResult(item.attemptId, item.descriptorDigest, item.resultDigest);
      },
    });
    controllers.push(controller.manager);
    return controller;
  };
  try {
    const first = create(true);
    await first.manager.poll();
    await until(
      () => repositories.computeEnvironments.get("remote")?.status === "ready" || first.transports[0]?.ended === true,
    );
    expect(repositories.readOrphanComputeResult("attempt")?.resultDigest).toBe(digest);
    await until(() => first.transports[0]?.ended === true);
    expect(journal.pendingResults()).toHaveLength(1);
    await first.manager.stop();
    journal.close();
    database.close();
    database = new ParangDatabase(path);
    repositories = new Repositories(database);
    journal = new ReviewAgentJournal(journalPath);
    for (const defect of ["agent", "descriptor", "result"]) {
      const refused = create(false, defect);
      await refused.manager.poll();
      await until(() => refused.transports[0]?.messages.some((frame) => frame.type === "reconcile") === true);
      await Bun.sleep(10);
      expect(refused.transports[0]!.messages.some((frame) => frame.type === "result_ack")).toBeFalse();
      expect(journal.pendingResults()).toHaveLength(1);
      await refused.manager.stop();
    }
    const replay = create(false);
    await replay.manager.poll();
    await until(() => journal.pendingResults().length === 0);
    expect(() => journal.prepare(next, 3, hello.agentId, later)).not.toThrow();
    replay.transports[0]!.emit({ ...message, agentIncarnation: "restarted" });
    await Bun.sleep(10);
    expect(replay.transports[0]!.messages.filter((frame) => frame.type === "result_ack")).toHaveLength(1);
    replay.transports[0]!.emit(message);
    await until(() => replay.transports[0]!.messages.filter((frame) => frame.type === "result_ack").length === 2);
    expect(repositories.readAcceptedComputeResult("attempt")).toBeNull();
    expect(
      repositories.acceptComputeResult({
        claimToken: "attempt",
        environmentId: "remote",
        agentIncarnation: "incarnation",
        descriptorDigest: start.descriptorDigest,
        resultDigest: digest,
        sealIdentityDigest: "e".repeat(64),
      }),
    ).toBeFalse();
    expect(
      repositories.heartbeatRemoteReviewJob("job", "attempt", {
        environmentId: "remote",
        agentIncarnation: "incarnation",
        descriptorDigest: start.descriptorDigest,
        observedAt: new Date().toISOString(),
        supervisorSequence: 1,
      }),
    ).toBe("revoked");
    expect(database.sqlite.query("SELECT started_at FROM compute_environment_reservations").get()).toEqual(startProof);
    expect(repositories.readNegativeComputeResult("attempt")).toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
    expect(repositories.computeEnvironments.listReservations()).toEqual(reservation);
    expect(new RemoteWorktreeCustody(database).listHeld()).toEqual(held);
    expect(
      replay.transports[0]!.messages.some((frame) => ["authorize", "worktree_release"].includes(frame.type)),
    ).toBeFalse();
    expect(() =>
      database.sqlite.query("UPDATE compute_orphan_result_receipts SET result_digest=?").run("f".repeat(64)),
    ).toThrow("immutable");
    expect(() => database.sqlite.query("DELETE FROM compute_orphan_result_receipts").run()).toThrow("retained");
    expect(
      repositories.recordOrphanComputeResult({
        ...repositories.readOrphanComputeResult("attempt")!,
        resultDigest: "f".repeat(64),
      }),
    ).toBeFalse();
    await replay.manager.stop();
  } finally {
    for (const controller of controllers) await controller.stop();
    journal.close();
    database.close();
  }
});

for (const ackType of ["cancel_ack", "start_ack"] as const) {
  for (const startAcknowledged of [false, true]) {
    test(`live drain receipt legacy ${ackType} requires durable start=${startAcknowledged}`, async () => {
      const database = new ParangDatabase(":memory:");
      const repositories = seedControllerAttempt(database, descriptorDigest, startAcknowledged);
      const f = fixture({ options: controllerCallbacks(repositories) });
      try {
        await f.manager.poll();
        await until(() => f.transports[0]?.messages.some((message) => message.type === "cancel") === true);
        const receipt: ReviewAgentDrainReceipt = {
          attemptId: "attempt",
          descriptorDigest,
          environmentId: "remote",
          agentId: "agent",
          agentIncarnation: "incarnation",
          evidence: "supervisor_drained",
        };
        // Even with durable start authority, an explicitly mismatched receipt
        // must not fall through to legacy authenticated_drain handling.
        f.transports[0]!.emit({
          version: 1,
          type: ackType,
          attemptId: "attempt",
          descriptorDigest,
          state: "drained",
          drainReceipt: { ...receipt, environmentId: "wrong" },
        });
        await Bun.sleep(10);
        expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
        f.transports[0]!.emit({ version: 1, type: ackType, attemptId: "attempt", descriptorDigest, state: "drained" });
        await Bun.sleep(10);
        expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe(
          startAcknowledged ? "RELEASED" : "CANCELLING",
        );
        expect(database.sqlite.query("SELECT evidence FROM compute_reservation_drains").all()).toEqual(
          startAcknowledged ? [{ evidence: "authenticated_drain" }] : [],
        );
        if (!startAcknowledged) {
          f.transports[0]!.emit({
            version: 1,
            type: ackType,
            attemptId: "attempt",
            descriptorDigest,
            state: "drained",
            drainReceipt: receipt,
          });
          await until(() => repositories.computeEnvironments.listReservations()[0]?.state === "RELEASED");
          expect(database.sqlite.query("SELECT started_at FROM compute_environment_reservations").get()).toEqual({
            started_at: null,
          });
          expect(database.sqlite.query("SELECT evidence FROM compute_reservation_drains").get()).toEqual({
            evidence: "supervisor_drained",
          });
        }
        expect(
          f.transports[0]!.messages.some((message) => message.type === "result_ack" || message.type === "authorize"),
        ).toBeFalse();
      } finally {
        await f.manager.stop();
        database.close();
      }
    });
  }
  for (const resultFirst of [false, true]) {
    test(`live drain receipt preserves lost-start proof via ${ackType}, result first=${resultFirst}`, async () => {
      const original = await runningAttempt({}, false);
      const start = original.transports[0]!.messages.find((message) => message.type === "direct_start");
      if (start?.type !== "direct_start") throw new Error("Missing actual descriptor");
      await original.manager.stop();
      const root = await mkdtemp(join(tmpdir(), "parang-live-drain-"));
      roots.push(root);
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let executions = 0;
      const resident = new ResidentReviewAgent({
        runtimeRoot: join(root, "agent"),
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        runtimeVersion: hello.runtimeVersion,
        sdkVersion: hello.sdkVersion,
        policyDigest,
        runtimeDigest: start.descriptor.runtimeDigest,
        presets: ["review-luna"],
        capabilities: [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1"],
        laneLimit: 3,
        prepareDirectSource: async () => {},
        execute: async () => {
          executions++;
          await finished;
          return { result, drainProof: { waitpidEchild: true, outputEof: true } };
        },
      });
      await resident.listen();
      const socket = connect(resident.socketPath);
      const emitted: ReviewAgentMessage[] = [];
      const decoder = new ReviewAgentFrameDecoder();
      let transport: TransportFixture | undefined;
      socket.on("data", (bytes) => {
        for (const message of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
          emitted.push(message);
          // Hold actual terminal frames to exercise both network delivery orders.
          if (
            transport &&
            message.type !== "hello" &&
            message.type !== "result" &&
            !((message.type === "cancel_ack" || message.type === "start_ack") && message.state === "drained")
          )
            transport.emit(message);
        }
      });
      const send = (message: ReviewAgentMessage) => socket.write(encodeReviewAgentFrame(message));
      const database = new ParangDatabase(":memory:");
      const repositories = seedControllerAttempt(database, start.descriptorDigest, false);
      const controller = fixture({
        hello: { ...hello, capabilities: [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1"] },
        options: controllerCallbacks(repositories),
        onMessage: (message, connection) => {
          transport = connection;
          send(message);
        },
      });
      const identity = { attemptId: "attempt", descriptorDigest: start.descriptorDigest };
      try {
        await until(() => emitted.some((message) => message.type === "hello"));
        send({ ...start, type: "direct_prepare" });
        await until(() => emitted.some((message) => message.type === "direct_ready"));
        send(start);
        await until(() => executions === 1);
        // The real start ACK is lost. Reattach while still executing, with no local task.
        await controller.manager.poll();
        await until(() => emitted.some((message) => message.type === "cancel_ack" && message.state === "cancelling"));
        const admittedInventory = emitted.find((message) => message.type === "reconcile_ack");
        if (admittedInventory?.type !== "reconcile_ack") throw new Error("Missing admitted inventory");
        expect(admittedInventory.attempts[0]?.admissionReceipt).toMatchObject({
          decision: "admitted",
          closedNoResult: false,
        });
        await until(() => repositories.computeEnvironments.get("remote")?.status === "reconciling");
        expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");
        expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
        // An old agent's evidence-free ACK must not seal immutable weak evidence first.
        transport!.emit({ version: 1, type: ackType, ...identity, state: "drained" });
        await Bun.sleep(10);
        expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
        finish();
        await until(() => emitted.some((message) => message.type === "cancel_ack" && message.state === "drained"));
        if (ackType === "start_ack") {
          send(start);
          await until(() => emitted.some((message) => message.type === "start_ack" && message.state === "drained"));
        }
        const drain = emitted.find((message) => message.type === ackType && message.state === "drained");
        if (!drain || (drain.type !== "cancel_ack" && drain.type !== "start_ack") || !drain.drainReceipt)
          throw new Error("Missing live receipt");
        const terminal = emitted.find((message) => message.type === "result")!;
        expect(drain).toMatchObject({
          drainReceipt: {
            ...identity,
            environmentId: "remote",
            agentId: "agent",
            agentIncarnation: "incarnation",
            evidence: "supervisor_drained",
          },
        });
        if (!drain.drainReceipt) throw new Error("Expected the resident's typed drain receipt");
        const receipt = drain.drainReceipt;
        for (const mutation of [
          { environmentId: "different" },
          { agentId: "different" },
          { agentIncarnation: "different" },
        ]) {
          transport!.emit({ ...drain, drainReceipt: { ...receipt, ...mutation } });
          await Bun.sleep(5);
          expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
        }
        for (const mutation of [{ attemptId: "different" }, { descriptorDigest: "f".repeat(64) }])
          expect(() => encodeReviewAgentFrame({ ...drain, drainReceipt: { ...receipt, ...mutation } })).toThrow(
            "Drain receipt does not match",
          );
        expect(() => encodeReviewAgentFrame({ ...drain, state: "running" })).toThrow("Drain receipt does not match");
        transport!.emit(resultFirst ? terminal : drain);
        await Bun.sleep(10);
        expect(repositories.readOrphanComputeResult("attempt")).toBeNull();
        transport!.emit(resultFirst ? drain : terminal);
        await until(() => repositories.readOrphanComputeResult("attempt") !== null);
        await until(() => transport!.messages.some((message) => message.type === "result_ack"));
        const producerJournal = new ReviewAgentJournal(join(root, "agent", "attempts.sqlite"));
        try {
          await until(() => producerJournal.pendingResults().length === 0);
          expect(producerJournal.get("attempt")?.resultAcknowledged).toBeTrue();
        } finally {
          producerJournal.close();
        }
        const durableDrain = database.sqlite.query("SELECT * FROM compute_reservation_drains").all();
        expect(durableDrain).toMatchObject([{ evidence: "supervisor_drained" }]);
        expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("RELEASED");
        const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
        const orphan = repositories.readOrphanComputeResult("attempt");
        const ackCount = transport!.messages.filter((message) => message.type === "result_ack").length;
        if (terminal.type !== "result") throw new Error("Missing terminal result");
        transport!.emit({ ...terminal, agentIncarnation: "wrong" });
        const conflicting = { ...terminal.result, analysis: "different" };
        transport!.emit({ ...terminal, result: conflicting, resultDigest: reviewAgentResultDigest(conflicting) });
        await Bun.sleep(10);
        expect(transport!.messages.filter((message) => message.type === "result_ack")).toHaveLength(ackCount);
        transport!.emit(drain);
        transport!.emit(terminal);
        await until(() => transport!.messages.filter((message) => message.type === "result_ack").length > ackCount);
        expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual(durableDrain);
        expect(repositories.readOrphanComputeResult("attempt")).toEqual(orphan);
        expect(database.sqlite.query("SELECT started_at FROM compute_environment_reservations").get()).toEqual({
          started_at: null,
        });
        expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id='job'").get()).not.toEqual({
          state: "QUEUED",
        });
        expect(database.sqlite.query("SELECT * FROM remote_prestart_admission_receipts").all()).toEqual([]);
        expect(repositories.readAcceptedComputeResult("attempt")).toBeNull();
        expect(repositories.readNegativeComputeResult("attempt")).toBeNull();
        expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
        expect(
          transport!.messages.some((message) =>
            ["authorize", "worktree_release", "direct_start"].includes(message.type),
          ),
        ).toBeFalse();
        expect(executions).toBe(1);
      } finally {
        finish();
        await controller.manager.stop();
        socket.destroy();
        await resident.close();
        database.close();
      }
    });
  }
}

test.skipIf(process.platform !== "linux").each([
  [true, "live"],
  [false, "live"],
  [true, "held custody"],
  [true, "expired lease"],
] as const)(
  "real resident prestart drain converges safely with admission capability=%s and %s",
  async (capable, authority) => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const original = await runningAttempt({}, false);
    const start = original.transports[0]!.messages.find((message) => message.type === "direct_start");
    if (start?.type !== "direct_start") throw new Error("Missing actual descriptor");
    await original.manager.stop();
    const root = await mkdtemp(join(tmpdir(), "parang-prestart-inventory-"));
    roots.push(root);
    const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, ...(capable ? ["admission-fence-v1"] : [])];
    let executions = 0;
    const resident = new ResidentReviewAgent({
      runtimeRoot: join(root, "agent"),
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      runtimeVersion: hello.runtimeVersion,
      sdkVersion: hello.sdkVersion,
      policyDigest,
      runtimeDigest: start.descriptor.runtimeDigest,
      presets: ["review-luna"],
      capabilities,
      laneLimit: 3,
      execute: async () => {
        executions++;
        throw new Error("Must not execute");
      },
    });
    await resident.listen();
    const lock = await acquireNativeFileLock(join(root, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: resident.options.runtimeRoot,
      agentId: "agent",
      agentDir: join(root, "provider"),
      lockFd: lock.fd,
    });
    Object.assign(resident.options, backend, {
      // Records the native owner; no source host is configured, so no command starts.
      prepareDirectSource: (descriptor: ReviewAttemptDescriptor, signal: AbortSignal) =>
        backend.prepareDirectSource(descriptor, signal).catch(() => {}),
      execute: async () => {
        executions++;
        throw new Error("Must not execute");
      },
    });
    const socket = connect(resident.socketPath);
    socket.on("error", () => {});
    const decoder = new ReviewAgentFrameDecoder();
    const emitted: ReviewAgentMessage[] = [];
    let transport: TransportFixture | undefined;
    let forward = false;
    socket.on("data", (bytes) => {
      for (const message of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
        emitted.push(message);
        if (forward && transport && message.type !== "hello") transport.emit(message);
      }
    });
    const send = (message: ReviewAgentMessage) => socket.write(encodeReviewAgentFrame(message));
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database, start.descriptorDigest, false);
    // Bind the seeded claim to the repository's current policy and a real CI observation.
    const reviewConfigId = "c".repeat(64);
    database.sqlite
      .query("UPDATE repositories SET review_config_id=?,policy_digest=? WHERE id='repo'")
      .run(reviewConfigId, policyDigest);
    const ciId = repositories.recordCiSnapshot("repo", 1, "1".repeat(40), "PASSED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    const ci = database.sqlite
      .query<{ authorization_fingerprint: string }, [string]>(
        "SELECT authorization_fingerprint FROM ci_snapshots WHERE id=?",
      )
      .get(ciId)!;
    database.sqlite
      .query("UPDATE review_jobs SET policy_digest=?,ci_fingerprint=?,ci_snapshot_id=? WHERE id='job'")
      .run(policyDigest, ci.authorization_fingerprint, ciId);
    database.sqlite
      .query("UPDATE review_runs SET ci_fingerprint=? WHERE id='attempt'")
      .run(ci.authorization_fingerprint);
    const custody = new RemoteWorktreeCustody(database);
    if (authority === "held custody") {
      expect(
        custody.recordHeld(
          {
            version: 1,
            type: "worktree_custody",
            environmentId: "remote",
            agentIncarnation: "incarnation",
            attemptId: "attempt",
            descriptorDigest: start.descriptorDigest,
            markerDigest: "c".repeat(64),
            workspaceRoot: "/authenticated/workspaces",
            checkoutName: "attempt",
            drained: false,
          },
          "attempt",
          "incarnation",
        ),
      ).toBeTrue();
    }
    if (authority === "expired lease")
      database.sqlite.query("UPDATE review_jobs SET lease_expires_at=? WHERE id='job'").run("2000-01-01T00:00:00.000Z");
    const retryEligible = capable && authority === "live";
    const identity = { attemptId: "attempt", descriptorDigest: start.descriptorDigest };
    const controller = fixture({
      // Keep the claim current to model an attached owner; no validator task is restored by this fixture.
      hello: { ...hello, capabilities },
      options: { ...controllerCallbacks(repositories), cancelUnrestoredAttempt: () => false },
      onMessage: (message, connection) => {
        transport = connection;
        if (message.type === "reconcile") {
          const ack = emitted.find((item) => item.type === "cancel_ack" && item.state === "drained");
          if (!ack) throw new Error("Missing native drain ACK");
          // Deliver the older live ACK before the matching inventory response, including a duplicate.
          connection.emit(ack);
          connection.emit(ack);
          forward = true;
        }
        send(message);
      },
    });
    try {
      await until(() => emitted.some((message) => message.type === "hello"));
      send({
        version: 1,
        type: "direct_prepare",
        descriptor: start.descriptor,
        descriptorDigest: start.descriptorDigest,
      });
      await until(() => emitted.some((message) => message.type === "direct_ready"));
      send({ version: 1, type: "cancel", ...identity, reason: "reconcile" });
      await until(() => emitted.some((message) => message.type === "cancel_ack"));
      resident.tick();
      await until(() => emitted.some((message) => message.type === "cancel_ack" && message.state === "drained"));
      await controller.manager.poll();
      await until(
        () =>
          database.sqlite.query<{ state: string }, []>("SELECT state FROM review_jobs WHERE id='job'").get()?.state !==
          "RUNNING",
      );
      const reconcile = controller.transports[0]!.messages.find((message) => message.type === "reconcile");
      expect(reconcile?.type === "reconcile" && reconcile.admissionFence === true).toBe(capable);
      const inventory = emitted.find((message) => message.type === "reconcile_ack");
      if (inventory?.type !== "reconcile_ack") throw new Error("Missing resident inventory");
      expect(inventory.attempts[0]?.admissionReceipt?.decision).toBe(capable ? "never_admit" : undefined);
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id='job'").get()).toEqual({
        state: retryEligible ? "QUEUED" : "FAILED",
      });
      expect(database.sqlite.query("SELECT * FROM remote_prestart_admission_receipts").all()).toHaveLength(
        retryEligible ? 1 : 0,
      );
      if (authority === "held custody") expect(custody.listHeld()).toMatchObject([{ state: "HELD" }]);
      if (!retryEligible) {
        expect(
          database.sqlite.query("SELECT completion_code,retry_not_before FROM review_jobs WHERE id='job'").get(),
        ).toEqual({ completion_code: "remote_not_started", retry_not_before: null });
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(
          controller.transports[0]!.messages.some(
            (message) =>
              message.type === "authorize" || message.type === "worktree_release" || message.type === "direct_start",
          ),
        ).toBeFalse();
      }
      expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toHaveLength(1);
      expect(executions).toBe(0);
      transport!.emit(inventory);
      await Bun.sleep(20);
      expect(database.sqlite.query("SELECT * FROM remote_prestart_admission_receipts").all()).toHaveLength(
        retryEligible ? 1 : 0,
      );
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id='job'").get()).toEqual({
        state: retryEligible ? "QUEUED" : "FAILED",
      });
    } finally {
      await controller.manager.stop();
      socket.destroy();
      await resident.close();
      backend.close();
      lock();
      database.close();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a source fetch that ran and failed requeues the live review as infrastructure, with its first failure kept",
  async () => {
    const { acquireNativeFileLock } = await import("../src/runtime/native-child-process.js");
    const { createAgentReviewExecutor } = await import("../src/runtime/agent-review-execution.js");
    const root = await mkdtemp(join(tmpdir(), "parang-fetch-failure-"));
    roots.push(root);
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "gh"), `#!/bin/sh\necho run >> '${join(root, "gh-runs")}'\nexit 1\n`, { mode: 0o700 });
    const inheritedPath = process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    const capabilities = [...COMPUTE_REQUIRED_CAPABILITIES, "admission-fence-v1"];
    let executions = 0;
    const resident = new ResidentReviewAgent({
      runtimeRoot: join(root, "agent"),
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      runtimeVersion: hello.runtimeVersion,
      sdkVersion: hello.sdkVersion,
      policyDigest,
      runtimeDigest: computeRuntimeDigest(hello.runtimeVersion, hello.sdkVersion),
      presets: ["review-luna"],
      capabilities,
      laneLimit: 3,
      execute: async () => {
        throw new Error("replaced below");
      },
    });
    await resident.listen();
    const lock = await acquireNativeFileLock(join(root, "native.lock"), 0);
    const backend = createAgentReviewExecutor({
      runtimeRoot: resident.options.runtimeRoot,
      agentId: "agent",
      agentDir: join(root, "provider"),
      lockFd: lock.fd,
      approvedSourceHost: "github.com",
      environment: { PATH: process.env.PATH, HOME: root },
    });
    Object.assign(resident.options, backend, {
      execute: async () => {
        executions++;
        throw new Error("Must not execute");
      },
    });
    const socket = connect(resident.socketPath);
    socket.on("error", () => {});
    const decoder = new ReviewAgentFrameDecoder();
    let transport: TransportFixture | undefined;
    socket.on("data", (bytes) => {
      for (const message of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes))
        if (message.type !== "hello" && transport && !transport.ended) transport.emit(message);
    });
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database, descriptorDigest, false);
    database.sqlite.exec(`UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL,
      configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native')`);
    const reviewConfigId = "c".repeat(64);
    database.sqlite
      .query("UPDATE repositories SET review_config_id=?,policy_digest=? WHERE id='repo'")
      .run(reviewConfigId, policyDigest);
    const ciId = repositories.recordCiSnapshot("repo", 1, "1".repeat(40), "PASSED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    const { fingerprint } = database.sqlite
      .query<{ fingerprint: string }, [string]>(
        "SELECT authorization_fingerprint AS fingerprint FROM ci_snapshots WHERE id=?",
      )
      .get(ciId)!;
    database.sqlite
      .query(
        "UPDATE review_jobs SET review_config_id=?,policy_digest=?,ci_fingerprint=?,ci_snapshot_id=? WHERE id='job'",
      )
      .run(reviewConfigId, policyDigest, fingerprint, ciId);
    database.sqlite.query("UPDATE review_runs SET ci_fingerprint=? WHERE id='attempt'").run(fingerprint);
    const controller = fixture({
      hello: { ...hello, capabilities },
      options: controllerCallbacks(repositories),
      onMessage: (message, connection) => {
        transport = connection;
        socket.write(encodeReviewAgentFrame(message));
      },
    });
    try {
      await controller.manager.poll();
      await until(() => repositories.computeEnvironments.get("remote")?.status === "ready");
      const completion = controller.manager.execute(
        computeInput({
          attemptId: "attempt",
          generationId: "generation",
          gitDir: "/not-used",
          graph: { headSha: "1".repeat(40), baseSha: "2".repeat(40), mergeBaseSha: "1".repeat(40) },
        }),
      );
      void completion.catch(() => {});
      const job = () =>
        database.sqlite
          .query<{ state: string; completion_code: string | null; retry_not_before: string | null }, []>(
            "SELECT state,completion_code,retry_not_before FROM review_jobs WHERE id='job'",
          )
          .get()!;
      for (let index = 0; index < 100 && job().state === "RUNNING"; index++) {
        await controller.manager.poll();
        await Bun.sleep(20);
      }
      expect(job()).toMatchObject({ state: "QUEUED", retry_not_before: expect.any(String) });
      await expect(completion).rejects.toThrow("drained without a result");
      expect((await readFile(join(root, "gh-runs"), "utf8")).trim()).toBe("run");
      expect(executions).toBe(0);
      expect(database.sqlite.query("SELECT * FROM remote_prestart_admission_receipts").all()).toHaveLength(1);
      expect(database.sqlite.query("SELECT stage,reason FROM remote_attempt_first_failures").all()).toEqual([
        { stage: "direct_prepare", reason: "source_failed" },
      ]);
      expect(database.sqlite.query("SELECT evidence FROM compute_reservation_drains").all()).toEqual([
        { evidence: "supervisor_drained" },
      ]);
      // The lane is free, but the retry waits out its infrastructure backoff.
      expect(repositories.computeEnvironments.listReservations("remote")[0]?.state).toBe("RELEASED");
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(controller.transports).toHaveLength(1);
    } finally {
      await controller.manager.stop();
      socket.destroy();
      await resident.close();
      backend.close();
      lock();
      database.close();
      if (inheritedPath === undefined) delete process.env.PATH;
      else process.env.PATH = inheritedPath;
    }
  },
);

for (const failure of ["rejected", "throws"] as const) {
  test(`orphan retirement sends no ACK when persistence ${failure}`, async () => {
    const registry = new RegistryFixture();
    registry.reserve("attempt", "RELEASED", descriptorDigest);
    const f = fixture({
      registry,
      options: {
        hasLiveClaim: () => false,
        recordOrphanResult: () => {
          if (failure === "throws") throw new Error("Disk failure");
          return false;
        },
      },
    });
    await f.manager.poll();
    await until(() => registry.environment.status === "ready");
    f.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest,
      agentIncarnation: "incarnation",
      result,
      resultDigest: reviewAgentResultDigest(result),
    });
    await Bun.sleep(10);
    expect(f.transports[0]!.messages.some((frame) => frame.type === "result_ack")).toBeFalse();
    expect(registry.reservations[0]?.state).toBe("RELEASED");
    expect(registry.accepted.size).toBe(0);
    expect(registry.negatives.size).toBe(0);
  });
}

test("exact orphan result obtains transport-only retirement after independent terminal claim and drain", async () => {
  const registry = new RegistryFixture();
  registry.reserve("attempt", "RUNNING", descriptorDigest);
  registry.recordReservationDrain("attempt", {
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    descriptorDigest,
    evidence: "authenticated_drain",
  });
  const receipts = new Map<
    string,
    {
      claimToken: string;
      jobId: string;
      environmentId: string;
      agentId: string;
      agentIncarnation: string;
      descriptorDigest: string;
      resultDigest: string;
    }
  >();
  const retirement = {
    readOrphanResult: (token: string) => receipts.get(token) ?? null,
    recordOrphanResult: (receipt: NonNullable<ReturnType<typeof receipts.get>>) => {
      receipts.set(receipt.claimToken, receipt);
      return true;
    },
  };
  const f = fixture({ registry, options: { ...retirement, hasLiveClaim: () => false } });
  await f.manager.poll();
  await until(() => registry.environment.status === "ready");
  f.transports[0]!.emit({
    version: 1,
    type: "result",
    attemptId: "attempt",
    descriptorDigest,
    agentIncarnation: "incarnation",
    result,
    resultDigest: reviewAgentResultDigest(result),
  });
  await Bun.sleep(15);
  expect(receipts.size).toBe(1);
  expect(f.transports[0]!.messages.filter((message) => message.type === "result_ack")).toHaveLength(1);
  expect(registry.accepted.size).toBe(0);
  expect(registry.negatives.size).toBe(0);
  expect(f.heartbeats).toEqual([]);
  expect(f.transports[0]!.messages.some((message) => message.type === "worktree_release")).toBeFalse();
});

const managers: ComputeSessionManager[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.stop()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function until(condition: () => boolean) {
  const deadline = performance.now() + 10_000;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error("Fixture condition timed out");
    await Bun.sleep(2);
  }
}
function fixture(
  input: {
    registry?: RegistryFixture;
    landing?: ComputeLanding;
    hello?: typeof hello;
    onMessage?: (message: ReviewAgentMessage, transport: TransportFixture) => void;
    beforeConnect?: (connectionNumber: number) => Promise<void> | undefined;
    options?: Partial<ComputeSessionManagerOptions>;
  } = {},
) {
  const registry = input.registry ?? new RegistryFixture();
  const transports: TransportFixture[] = [];
  const connections: unknown[] = [];
  const heartbeats: string[] = [];
  const manager = new ComputeSessionManager({
    store: registry as unknown as ComputeEnvironmentStore,
    policyDigest,
    readPreset: async () => "review-luna",
    monotonicNow: () => Date.now(),
    runtimeVersion: "test-runtime",
    hasLiveClaim: () => true,
    hasCurrentClaim: () => true,
    readAcceptedResult: (token) => registry.accepted.get(token) ?? null,
    readNegativeResult: (token) => registry.negatives.get(token) ?? null,
    recordNegativeResult: (receipt) => registry.recordNegative(receipt),
    cancelUnrestoredAttempt: () => true,
    convergeRemoteReviewDrain: () => false,
    readOrphanResult: () => null,
    recordOrphanResult: () => false,
    heartbeat: (_job, token) => {
      heartbeats.push(token);
      return "renewed";
    },
    startExecutionClock: (input) => registry.recordExecutionClock(input),
    recordExecutionExtension: (input) => registry.recordExtensionGrant(input),
    readExecutionExtension: (jobId, token) => registry.readExtensionGrant(jobId, token),
    recordExecutionExtensionRejection: (input) => registry.recordExtensionRejection(input),
    resolveEndpoint: async (endpoint) => endpoint,
    probeLanding: async () => ({ landing: input.landing ?? native, unavailableDistributions: [] }),
    // Fake SSH transports do not execute the real readiness probe.
    verifyResidentReadiness: async () => {},
    connect: async (config) => {
      connections.push(config);
      const connecting = input.beforeConnect?.(connections.length);
      if (connecting) await connecting;
      const transport = new TransportFixture((message, session) => {
        if (input.onMessage) input.onMessage(message, session);
        else if (message.type === "reconcile")
          session.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((attempt) => ({ ...attempt, state: "running", resultDigest: null })),
          });
      });
      transports.push(transport);
      queueMicrotask(() => transport.emit({ clockSampleMs: Date.now(), ...(input.hello ?? hello) }));
      return transport;
    },
    responseTimeoutMs: 500,
    livenessTimeoutMs: 500,
    reconnectBaseMs: 1,
    reconnectMaxMs: 2,
    random: () => 0.5,
    ...input.options,
  });
  managers.push(manager);
  return { manager, registry, transports, connections, heartbeats };
}

test("peer contact follows received agent frames, not connection attempts or readiness refreshes", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  let fail = true;
  const f = fixture({
    beforeConnect: async () => {
      if (fail) throw new Error("unreachable");
    },
  });
  try {
    await f.manager.poll();
    await until(() => f.registry.observations.some((item) => item.status === "offline"));
    expect(f.registry.environment.lastContact).toBeNull();
    expect(f.registry.environment.onlineLanes).toBe(0);
    fail = false;
    f.registry.probes.push({
      environmentId: "remote",
      configurationRevision: 2,
      generation: 1,
      kind: "retry",
      requestedAt: new Date().toISOString(),
    });
    clock.mockReturnValue(1_800_000_001_000);
    await f.manager.poll();
    await until(() => f.registry.environment.status === "ready");
    expect(f.registry.environment.lastContact).toBe(new Date(1_800_000_001_000).toISOString());
    clock.mockReturnValue(1_800_000_002_000);
    await f.manager.poll();
    expect(f.registry.environment.lastContact).toBe(new Date(1_800_000_001_000).toISOString());
    f.registry.reserve("contact-attempt", "RUNNING", descriptorDigest);
    f.transports[0]!.emit({
      version: 1,
      type: "progress",
      attemptId: "contact-attempt",
      descriptorDigest,
      message: "working",
    });
    await until(() => f.registry.environment.lastContact === new Date(1_800_000_002_000).toISOString());
    fail = true;
    clock.mockReturnValue(1_800_000_003_000);
    await f.transports[0]!.close();
    await until(() => f.registry.environment.status === "offline");
    const failuresBefore = f.registry.observations.filter((item) => item.status === "offline").length;
    f.registry.probes.push({
      environmentId: "remote",
      configurationRevision: 2,
      generation: 2,
      kind: "retry",
      requestedAt: new Date().toISOString(),
    });
    await f.manager.poll();
    await until(
      () =>
        f.connections.length >= 3 &&
        f.registry.observations.filter((item) => item.status === "offline").length > failuresBefore,
    );
    expect(f.registry.environment.lastContact).toBe(new Date(1_800_000_002_000).toISOString());
    expect(f.registry.environment.onlineLanes).toBe(0);
  } finally {
    await f.manager.stop();
    clock.mockRestore();
  }
});

test("stale attachment and wrong incarnation frames cannot advance peer contact", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  const listeners: ((message: ReviewAgentMessage, matchedWaiter: boolean) => void)[] = [];
  const subscribe = ComputeAgentChannel.prototype.subscribe;
  const spy = spyOn(ComputeAgentChannel.prototype, "subscribe").mockImplementation(function (
    this: ComputeAgentChannel,
    listener,
  ) {
    listeners.push(listener);
    return subscribe.call(this, listener);
  });
  const f = fixture({ options: { discoverHostKeys: async () => [] } });
  try {
    await f.manager.poll();
    await until(() => f.registry.environment.status === "ready");
    await until(() => f.registry.environment.lastContact !== null);
    const oldContact = f.registry.environment.lastContact;
    f.registry.reserve("contact-attempt", "RUNNING", descriptorDigest);
    clock.mockReturnValue(1_800_000_001_000);
    f.transports[0]!.emit({
      version: 1,
      type: "heartbeat",
      attemptId: "contact-attempt",
      descriptorDigest,
      agentIncarnation: "old-incarnation",
      supervisorSequence: 1,
      authorizationRemainingMs: 1000,
    });
    await Bun.sleep(5);
    expect(f.registry.environment.lastContact).toBe(oldContact);
    f.registry.reservations = [];
    f.registry.environment = {
      ...f.registry.environment,
      revision: 3,
      connection: { host: "new-target" },
      pinnedHostKey: null,
      lastContact: null,
      status: "offline",
      onlineLanes: 0,
    };
    await f.manager.poll();
    listeners[0]!(
      { version: 1, type: "progress", attemptId: "contact-attempt", descriptorDigest, message: "late" },
      false,
    );
    await Promise.resolve();
    expect(f.registry.environment.lastContact).toBeNull();
    expect(f.registry.environment.onlineLanes).toBe(0);
  } finally {
    await f.manager.stop();
    spy.mockRestore();
    clock.mockRestore();
  }
});

test("a late frame from a replaced attachment is not contact for the same target", async () => {
  const start = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const listeners: ((message: ReviewAgentMessage, matchedWaiter: boolean) => void)[] = [];
  const subscribe = ComputeAgentChannel.prototype.subscribe;
  const spy = spyOn(ComputeAgentChannel.prototype, "subscribe").mockImplementation(function (
    this: ComputeAgentChannel,
    listener,
  ) {
    listeners.push(listener);
    return subscribe.call(this, listener);
  });
  const registry = new RegistryFixture();
  const f = fixture({ registry });
  const progress = {
    version: 1,
    type: "progress",
    attemptId: "contact-attempt",
    descriptorDigest,
    message: "late",
  } as const;
  try {
    await f.manager.poll();
    await until(() => registry.environment.status === "ready" && registry.environment.lastContact !== null);
    await f.transports[0]!.close();
    await until(() => registry.environment.status === "offline");
    await Bun.sleep(5);
    clock.mockReturnValue(start + 1_000);
    await f.manager.poll();
    const reconnected = new Date(start + 1_000).toISOString();
    await until(() => registry.environment.status === "ready" && registry.environment.lastContact === reconnected);
    expect(f.transports).toHaveLength(2);

    registry.reserve("contact-attempt", "RUNNING", descriptorDigest);
    clock.mockReturnValue(start + 2_000);
    listeners[0]!(progress, false);
    await Bun.sleep(5);
    expect(registry.environment.lastContact).toBe(reconnected);
    // The same frame on the current attachment is contact, so only its origin was refused.
    f.transports[1]!.emit(progress);
    await until(() => registry.environment.lastContact === new Date(start + 2_000).toISOString());
  } finally {
    await f.manager.stop();
    spy.mockRestore();
    clock.mockRestore();
  }
});

test("resolving a changed SSH alias clears contact before a failed reconnect", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  let host = "first-host";
  let fail = false;
  const registry = new RegistryFixture();
  const bind = registry.bindPeerTarget.bind(registry);
  const binding = spyOn(registry, "bindPeerTarget").mockImplementation((id, revision, target) =>
    host === "second-host" ? false : bind(id, revision, target),
  );
  const f = fixture({
    registry,
    options: { resolveEndpoint: async () => ({ host, user: "worker", port: 22 }) },
    beforeConnect: async () => {
      if (fail) throw new Error("unreachable");
    },
  });
  try {
    await f.manager.poll();
    await until(() => f.registry.environment.status === "ready" && f.registry.environment.lastContact !== null);
    fail = true;
    host = "second-host";
    clock.mockReturnValue(1_800_000_001_000);
    await f.transports[0]!.close();
    await until(() => f.registry.environment.status === "offline");
    const previousFailures = f.registry.observations.filter((item) => item.status === "offline").length;
    f.registry.probes.push({
      environmentId: "remote",
      configurationRevision: 2,
      generation: 1,
      kind: "retry",
      requestedAt: new Date().toISOString(),
    });
    await f.manager.poll();
    await until(() => f.registry.observations.filter((item) => item.status === "offline").length > previousFailures);
    expect(f.registry.environment.lastContact).toBeNull();
    expect(f.registry.environment.onlineLanes).toBe(0);
  } finally {
    await f.manager.stop();
    binding.mockRestore();
    clock.mockRestore();
  }
});

test("a real writer lock acquired during resolution does not block the landing probe", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-contact-writer-"));
  roots.push(root);
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const repositories = seedControllerAttempt(database);
  const writer = new Database(path);
  const entered = Promise.withResolvers<void>();
  const releaseProbe = Promise.withResolvers<void>();
  let locked = false;
  const f = fixture({
    options: {
      ...controllerCallbacks(repositories),
      resolveEndpoint: async (endpoint) => {
        writer.exec("BEGIN IMMEDIATE");
        locked = true;
        return endpoint;
      },
      probeLanding: async () => {
        entered.resolve();
        await releaseProbe.promise;
        return { landing: native, unavailableDistributions: [] };
      },
    },
  });
  try {
    await f.manager.poll();
    const reached = await Promise.race([entered.promise.then(() => true), Bun.sleep(500).then(() => false)]);
    expect(reached).toBeTrue();
  } finally {
    if (locked) writer.exec("ROLLBACK");
    releaseProbe.resolve();
    await f.manager.stop();
    writer.close();
    database.close();
  }
});

for (const selective of ["matched", "extra", "silent"] as const) {
  test(`regular orphan rows are valid contact, selective response: ${selective}`, async () => {
    const start = 1_800_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const registry = new RegistryFixture();
    registry.reserve("contact-attempt", "RUNNING", descriptorDigest);
    const subscribe = ComputeAgentChannel.prototype.subscribe;
    let replies = 0;
    const subscription = spyOn(ComputeAgentChannel.prototype, "subscribe").mockImplementation(function (
      this: ComputeAgentChannel,
      listener,
    ) {
      return subscribe.call(this, (message, matched) => {
        if (message.type === "reconcile_ack") clock.mockReturnValue(start + ++replies * 1_000);
        listener(message, matched);
      });
    });
    const selectiveSent = Promise.withResolvers<void>();
    const f = fixture({
      registry,
      hello: { ...hello, capabilities: [...hello.capabilities, "terminal-unknown-v1"] },
      options: { isCheckingEnvironmentRequeue: (token) => token === "contact-attempt" },
      onMessage: (message, transport) => {
        if (message.type !== "reconcile") return;
        const requested = message.attempts.map((item) => ({ ...item, state: "unknown" as const, resultDigest: null }));
        const orphan = {
          attemptId: "orphan",
          descriptorDigest: "c".repeat(64),
          state: "unknown" as const,
          resultDigest: null,
        };
        if (message.terminalUnknown && selective === "silent") return selectiveSent.resolve();
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: [...requested, ...(!message.terminalUnknown || selective === "extra" ? [orphan] : [])],
        });
        if (message.terminalUnknown) selectiveSent.resolve();
      },
    });
    try {
      await f.manager.poll();
      await selectiveSent.promise;
      if (selective === "silent") await until(() => f.transports[0]!.ended);
      else await until(() => replies === 2);
      await Bun.sleep(5);
      expect(registry.environment.lastContact).toBe(
        new Date(start + (selective === "matched" ? 2_000 : 1_000)).toISOString(),
      );
    } finally {
      await f.manager.stop();
      subscription.mockRestore();
      clock.mockRestore();
    }
  });
}

test("a restarted worker's reply counts as contact while it still reports an attempt from before the restart", async () => {
  const start = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const registry = new RegistryFixture();
  registry.reserve("contact-attempt", "RUNNING", descriptorDigest);
  registry.reservations = registry.reservations.map((row) => ({
    ...row,
    agentId: hello.agentId,
    agentIncarnation: "before-restart",
  }));
  const subscribe = ComputeAgentChannel.prototype.subscribe;
  const subscription = spyOn(ComputeAgentChannel.prototype, "subscribe").mockImplementation(function (
    this: ComputeAgentChannel,
    listener,
  ) {
    return subscribe.call(this, (message, matched) => {
      if (message.type === "reconcile_ack") clock.mockReturnValue(start + 1_000);
      listener(message, matched);
    });
  });
  const f = fixture({
    registry,
    onMessage: (message, transport) => {
      if (message.type !== "reconcile") return;
      transport.emit({
        version: 1,
        type: "reconcile_ack",
        attempts: message.attempts.map((item) => ({
          ...item,
          state: "unresolved" as const,
          resultDigest: null,
          admissionReceipt: {
            ...item,
            environmentId: hello.environmentId,
            agentId: hello.agentId,
            agentIncarnation: "before-restart",
            decision: "admitted" as const,
            closedNoResult: false,
          },
        })),
      });
    },
  });
  try {
    await f.manager.poll();
    await Bun.sleep(20);
    expect(registry.environment.lastContact).toBe(new Date(start + 1_000).toISOString());
  } finally {
    await f.manager.stop();
    subscription.mockRestore();
    clock.mockRestore();
  }
});

test("busy contact persistence retains the newer frame over deferred reconciliation", async () => {
  const start = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const registry = new RegistryFixture();
  registry.reserve("contact-attempt", "RUNNING", descriptorDigest);
  let busy = true;
  const record = registry.recordPeerContact.bind(registry);
  const writes = spyOn(registry, "recordPeerContact").mockImplementation((id, revision, target, at) =>
    busy ? false : record(id, revision, target, at),
  );
  const subscribe = ComputeAgentChannel.prototype.subscribe;
  const subscription = spyOn(ComputeAgentChannel.prototype, "subscribe").mockImplementation(function (
    this: ComputeAgentChannel,
    listener,
  ) {
    return subscribe.call(this, (message, matched) => {
      if (message.type === "reconcile_ack") clock.mockReturnValue(start + 1_000);
      if (message.type === "progress") clock.mockReturnValue(start + 2_000);
      listener(message, matched);
    });
  });
  const sent = Promise.withResolvers<void>();
  const f = fixture({
    registry,
    onMessage: (message, transport) => {
      if (message.type !== "reconcile") return;
      transport.emitBatch([
        {
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => ({ ...item, state: "running", resultDigest: null })),
        },
        { version: 1, type: "progress", attemptId: "contact-attempt", descriptorDigest, message: "working" },
      ]);
      sent.resolve();
    },
  });
  try {
    await f.manager.poll();
    await sent.promise;
    await until(() => writes.mock.calls.some((call) => call[3] === new Date(start + 2_000).toISOString()));
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.environment.lastContact).toBeNull();
    busy = false;
    await f.manager.poll();
    expect(registry.environment.lastContact).toBe(new Date(start + 2_000).toISOString());
  } finally {
    await f.manager.stop();
    subscription.mockRestore();
    writes.mockRestore();
    clock.mockRestore();
  }
});

test("expired disabled replay flushes pending verified contact after writer contention clears", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-replay-contact-"));
  roots.push(root);
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const store = seedControllerAttempt(database).computeEnvironments;
  store.recordObservation("remote", {
    configurationRevision: 2,
    agentIncarnation: "incarnation",
    status: "offline",
    ready: false,
    compatible: false,
    reconciled: false,
    heartbeatAt: "2020-01-01T00:00:00.000Z",
    expiresAt: "2020-01-01T00:01:00.000Z",
  });
  const writer = new Database(path);
  const registry = new RegistryFixture();
  registry.environment = { ...registry.environment, enabled: false };
  registry.reserve("attempt", "RELEASED", descriptorDigest);
  registry.negatives.set("attempt", {
    claimToken: "attempt",
    jobId: "job",
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    descriptorDigest,
    resultDigest: reviewAgentResultDigest(result),
    outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
  });
  registry.readAdmissionBlock = () => ({
    diagnostic: "SSH prerequisite unavailable",
    heartbeatAt: new Date().toISOString(),
  });
  registry.bindPeerTarget = store.bindPeerTarget.bind(store);
  registry.recordPeerContact = store.recordPeerContact.bind(store);
  const writes = spyOn(registry, "recordPeerContact");
  const start = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(start);
  let locked = false;
  const f = fixture({
    registry,
    options: { hasLiveClaim: () => false },
    onMessage: (message, transport) => {
      if (message.type !== "reconcile") return;
      writer.exec("BEGIN IMMEDIATE");
      locked = true;
      clock.mockReturnValue(start + 1_000);
      transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    },
  });
  try {
    await f.manager.poll();
    const receipt = new Date(start + 1_000).toISOString();
    await until(() => writes.mock.calls.some((call) => call[3] === receipt));
    await Bun.sleep(10);
    expect(store.get("remote")!.lastContact).not.toBe(receipt);
    writer.exec("ROLLBACK");
    locked = false;
    const monotonic = spyOn(performance, "now").mockReturnValue(performance.now() + 2_000);
    try {
      clock.mockReturnValue(start + 10_000);
      await f.manager.poll();
      expect(store.get("remote")!.lastContact).toBe(receipt);
      expect(f.transports[0]!.ended).toBeTrue();
    } finally {
      monotonic.mockRestore();
    }
  } finally {
    if (locked) writer.exec("ROLLBACK");
    await f.manager.stop();
    writes.mockRestore();
    clock.mockRestore();
    writer.close();
    database.close();
  }
});

test("a replay that expires during writer contention still clears the previous target's contact", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-replay-target-"));
  roots.push(root);
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const store = seedControllerAttempt(database).computeEnvironments;
  store.recordObservation("remote", {
    configurationRevision: 2,
    agentIncarnation: "incarnation",
    status: "offline",
    ready: false,
    compatible: false,
    reconciled: false,
    heartbeatAt: "2020-01-01T00:00:00.000Z",
    expiresAt: "2020-01-01T00:01:00.000Z",
  });
  const previousContact = "2020-01-01T00:00:00.000Z";
  const previousTarget = JSON.stringify(["previous.example", null, null]);
  expect(store.bindPeerTarget("remote", 2, previousTarget)).toBeTrue();
  expect(store.recordPeerContact("remote", 2, previousTarget, previousContact)).toBeTrue();
  const writer = new Database(path);
  const registry = new RegistryFixture();
  registry.environment = { ...registry.environment, enabled: false };
  registry.reserve("attempt", "RELEASED", descriptorDigest);
  registry.negatives.set("attempt", {
    claimToken: "attempt",
    jobId: "job",
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    descriptorDigest,
    resultDigest: reviewAgentResultDigest(result),
    outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
  });
  registry.readAdmissionBlock = () => ({
    diagnostic: "SSH prerequisite unavailable",
    heartbeatAt: new Date().toISOString(),
  });
  registry.bindPeerTarget = store.bindPeerTarget.bind(store);
  registry.recordPeerContact = store.recordPeerContact.bind(store);
  const f = fixture({ registry, options: { hasLiveClaim: () => false } });
  writer.exec("BEGIN IMMEDIATE");
  let locked = true;
  let monotonic: ReturnType<typeof spyOn<Performance, "now">> | undefined;
  try {
    await f.manager.poll();
    await until(() => f.transports[0]?.messages.some((message) => message.type === "reconcile") === true);
    await Bun.sleep(10);
    expect(store.get("remote")!.lastContact).toBe(previousContact);
    monotonic = spyOn(performance, "now").mockReturnValue(performance.now() + 2_000);
    await f.manager.poll();
    expect(f.transports[0]!.ended).toBeTrue();
    writer.exec("ROLLBACK");
    locked = false;
    await f.manager.poll();
    expect(f.transports).toHaveLength(1);
    expect(store.get("remote")!.lastContact).toBeNull();
  } finally {
    monotonic?.mockRestore();
    if (locked) writer.exec("ROLLBACK");
    await f.manager.stop();
    writer.close();
    database.close();
  }
});

test("channel reports only actual matching response waiters to listeners", async () => {
  const transport = new TransportFixture();
  const channel = new ComputeAgentChannel(transport);
  const matched: boolean[] = [];
  channel.subscribe((_message, hasWaiter) => matched.push(hasWaiter));
  const response = channel.waitFor((message) => message.type === "reconcile_ack", 500);
  transport.emit(hello);
  transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
  transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
  try {
    await response;
    await until(() => matched.length === 3);
    expect(matched).toEqual([false, true, false]);
  } finally {
    await channel.close();
  }
});

test("a reconcile reply with the wrong requested descriptor is not contact evidence", async () => {
  const initial = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(initial);
  const registry = new RegistryFixture();
  registry.reserve("contact-attempt", "RUNNING", descriptorDigest);
  const replied = Promise.withResolvers<void>();
  const f = fixture({
    registry,
    onMessage: (message, transport) => {
      if (message.type === "reconcile") {
        clock.mockReturnValue(initial + 1_000);
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: [
            { attemptId: "contact-attempt", descriptorDigest: "c".repeat(64), state: "unknown", resultDigest: null },
          ],
        });
        replied.resolve();
      }
    },
  });
  try {
    await f.manager.poll();
    await replied.promise;
    await until(() => registry.environment.lastContact !== null);
    await Bun.sleep(5);
    expect(registry.environment.lastContact).toBe(new Date(initial).toISOString());
  } finally {
    await f.manager.stop();
    clock.mockRestore();
  }
});

test("a revision edit during endpoint resolution binds contact to the current revision", async () => {
  const resolving = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = fixture({
    options: {
      resolveEndpoint: async (endpoint) => {
        entered.resolve();
        await resolving.promise;
        return endpoint;
      },
    },
  });
  try {
    await f.manager.poll();
    await entered.promise;
    f.registry.environment = { ...f.registry.environment, revision: 3, label: "renamed" };
    await f.manager.poll();
    resolving.resolve();
    await until(() => f.registry.environment.status === "ready" && f.registry.environment.lastContact !== null);
    expect(f.registry.observations.at(-1)?.configurationRevision).toBe(3);
  } finally {
    resolving.resolve();
    await f.manager.stop();
  }
});

test("contact waiting on a busy writer survives a revision edit during the next endpoint resolution", async () => {
  const registry = new RegistryFixture();
  const record = registry.recordPeerContact.bind(registry);
  let busy = true;
  const writes = spyOn(registry, "recordPeerContact").mockImplementation((id, revision, target, at) =>
    busy ? false : record(id, revision, target, at),
  );
  const entered = Promise.withResolvers<void>();
  const resolving = Promise.withResolvers<void>();
  const refused = Promise.withResolvers<void>();
  let reconnecting = false;
  const f = fixture({
    registry,
    options: {
      resolveEndpoint: async (endpoint) => {
        if (reconnecting) {
          entered.resolve();
          await resolving.promise;
        }
        return endpoint;
      },
    },
    beforeConnect: async () => {
      if (!reconnecting) return;
      refused.resolve();
      throw new Error("unreachable");
    },
  });
  try {
    await f.manager.poll();
    await until(() => registry.environment.status === "ready" && writes.mock.calls.length > 0);
    reconnecting = true;
    await f.transports[0]!.close();
    await until(() => registry.environment.status === "offline");
    const received = writes.mock.calls.at(-1)![3];
    expect(registry.environment.lastContact).toBeNull();
    await Bun.sleep(5);
    await f.manager.poll();
    await entered.promise;
    registry.environment = { ...registry.environment, revision: 3, label: "renamed" };
    busy = false;
    resolving.resolve();
    await refused.promise;
    await f.manager.poll();
    // No further frame arrived: this is the receipt from before the edit.
    expect(registry.environment.lastContact).toBe(received);
  } finally {
    resolving.resolve();
    await f.manager.stop();
    writes.mockRestore();
  }
});

test("disabling a worker keeps the contact that was still waiting for a busy writer", async () => {
  const registry = new RegistryFixture();
  const record = registry.recordPeerContact.bind(registry);
  let busy = true;
  const writes = spyOn(registry, "recordPeerContact").mockImplementation((id, revision, target, at) =>
    busy ? false : record(id, revision, target, at),
  );
  const f = fixture({ registry });
  try {
    await f.manager.poll();
    await until(() => registry.environment.status === "ready" && writes.mock.calls.length > 0);
    expect(registry.environment.lastContact).toBeNull();
    const received = writes.mock.calls.at(-1)![3];
    registry.environment = { ...registry.environment, revision: 3, enabled: false };
    busy = false;
    await f.manager.poll();
    expect(f.transports[0]!.ended).toBeTrue();
    expect(registry.environment.lastContact).toBe(received);
  } finally {
    await f.manager.stop();
    writes.mockRestore();
  }
});

test("busy target binding never prevents attachment and retries before writing contact", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  const registry = new RegistryFixture();
  let busy = true;
  const bind = registry.bindPeerTarget.bind(registry);
  const attempted: string[] = [];
  const binding = spyOn(registry, "bindPeerTarget").mockImplementation((id, revision, target) => {
    attempted.push(target);
    return !busy && bind(id, revision, target);
  });
  const f = fixture({ registry });
  try {
    await f.manager.poll();
    await until(() => registry.environment.status === "ready");
    expect(f.transports).toHaveLength(1);
    expect(registry.environment.lastContact).toBeNull();
    expect(attempted.length).toBeGreaterThan(0);
    busy = false;
    await f.manager.poll();
    expect(registry.environment.lastContact).toBe(new Date(1_800_000_000_000).toISOString());
    expect(registry.environment.status).toBe("ready");
  } finally {
    await f.manager.stop();
    binding.mockRestore();
    clock.mockRestore();
  }
});

test("an incompatible or wrong-environment hello is not peer contact", async () => {
  for (const invalid of [
    { ...hello, environmentId: "other" },
    { ...hello, policyDigest: "f".repeat(64) },
  ]) {
    const f = fixture({ hello: invalid });
    await f.manager.poll();
    await until(() => f.registry.environment.status === "blocked");
    expect(f.registry.environment.lastContact).toBeNull();
    expect(f.registry.environment.onlineLanes).toBe(0);
    await f.manager.stop();
  }
});

test("a frame batched behind a rejected hello cannot borrow the previous attachment's identity", async () => {
  const start = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const registry = new RegistryFixture();
  const transports: TransportFixture[] = [];
  const f = fixture({
    registry,
    options: {
      connect: async () => {
        const first = transports.length === 0;
        const transport = new TransportFixture((message, session) => {
          if (message.type === "reconcile") session.emit({ version: 1, type: "reconcile_ack", attempts: [] });
        });
        transports.push(transport);
        queueMicrotask(() =>
          transport.emitBatch(
            first
              ? [hello]
              : [
                  { ...hello, policyDigest: "f".repeat(64) },
                  {
                    version: 1,
                    type: "progress",
                    attemptId: "contact-attempt",
                    descriptorDigest,
                    message: "unverified",
                  },
                ],
          ),
        );
        return transport;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => registry.environment.status === "ready" && registry.environment.lastContact !== null);
    await transports[0]!.close();
    await until(() => registry.environment.status === "offline");
    registry.reserve("contact-attempt", "RUNNING", descriptorDigest);
    await Bun.sleep(5);
    clock.mockReturnValue(start + 1_000);
    await f.manager.poll();
    await until(() => registry.environment.status === "blocked");
    expect(transports).toHaveLength(2);
    expect(registry.environment.lastContact).toBe(new Date(start).toISOString());
  } finally {
    await f.manager.stop();
    clock.mockRestore();
  }
});

test("#311 real store completes a probe requested before the first failed attachment and latches its block", async () => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({ label: "Remote", connection: { host: "worker" }, laneLimit: 2 });
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let calls = 0;
  const f = fixture({
    options: {
      store,
      resolveEndpoint: async () => {
        calls++;
        throw failure;
      },
    },
  });
  try {
    store.requestProbe(remote.id, remote.revision, "retry");
    expect(store.pendingProbes()).toHaveLength(1);
    await f.manager.poll();
    await until(() => store.pendingProbes().length === 0 && store.get(remote.id)?.status === "blocked");
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: failure.message,
      onlineLanes: 0,
      availableLanes: 0,
    });
    for (let i = 0; i < 3; i++) await f.manager.poll();
    expect(calls).toBe(1);
    expect(store.pendingProbes()).toHaveLength(0);
    expect(store.get(remote.id)).toMatchObject({ status: "blocked", diagnostic: failure.message });
  } finally {
    await f.manager.stop();
    database.close();
  }
});

test("a coordinator stop leaves an unanswered probe for the next coordinator", async () => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({
    label: "Remote",
    connection: { host: "worker", entrypoint: "/opt/parang/bin/parang" },
    laneLimit: 2,
  });
  database.sqlite
    .query("UPDATE compute_environments SET pinned_host_key_json=? WHERE id=?")
    .run(JSON.stringify(environments.pinnedHostKey), remote.id);
  let answer = true;
  let reconciles = 0;
  const onMessage = (message: ReviewAgentMessage, transport: TransportFixture) => {
    if (message.type !== "reconcile") return;
    reconciles++;
    if (answer) transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
  };
  const options = { store, livenessTimeoutMs: 100_000 };
  const managerHello = { ...hello, environmentId: remote.id };
  const first = fixture({ hello: managerHello, onMessage, options });
  let next: ReturnType<typeof fixture> | undefined;
  try {
    await first.manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    answer = false;
    const before = reconciles;
    const generation = store.requestProbe(remote.id, remote.revision, "test");
    await first.manager.poll();
    await until(() => reconciles > before);
    await first.manager.stop();
    expect(store.get(remote.id)!.probe).toMatchObject({ generation, state: "pending" });
    answer = true;
    next = fixture({ hello: managerHello, onMessage, options });
    await next.manager.poll();
    await until(() => store.pendingProbes().length === 0);
    expect(store.get(remote.id)!.probe).toMatchObject({ generation, state: "succeeded" });
  } finally {
    await first.manager.stop();
    await next?.manager.stop();
    database.close();
  }
});

test("a coordinator stop during connection setup leaves the probe pending", async () => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({
    label: "Remote",
    connection: { host: "worker", entrypoint: "/opt/parang/bin/parang" },
    laneLimit: 2,
  });
  database.sqlite
    .query("UPDATE compute_environments SET pinned_host_key_json=? WHERE id=?")
    .run(JSON.stringify(environments.pinnedHostKey), remote.id);
  let transport: TransportFixture | undefined;
  let hold: Promise<string> | undefined;
  const held = Promise.withResolvers<string>();
  const f = fixture({
    options: {
      store,
      readPreset: () => hold ?? Promise.resolve("review-luna"),
      connect: async () => {
        transport = new TransportFixture(() => {});
        return transport;
      },
    },
  });
  try {
    const generation = store.requestProbe(remote.id, remote.revision, "test");
    await f.manager.poll();
    await until(() => transport !== undefined);
    await Bun.sleep(5);
    hold = held.promise;
    const poll = f.manager.poll();
    const stopping = f.manager.stop();
    transport!.emit({ ...hello, environmentId: remote.id });
    await Bun.sleep(5);
    held.resolve("review-luna");
    await Promise.all([poll, stopping]);
    expect(store.get(remote.id)!.probe).toMatchObject({ generation, state: "pending" });
  } finally {
    held.resolve("review-luna");
    await f.manager.stop();
    database.close();
  }
});

test("#311 real store restores a first-attachment block after a concurrent scheduling edit", async () => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({ label: "Remote", connection: { host: "worker" }, laneLimit: 2 });
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let rejectEndpoint!: (error: Error) => void;
  const endpoint = new Promise<never>((_resolve, reject) => {
    rejectEndpoint = reject;
  });
  void endpoint.catch(() => {});
  let calls = 0;
  const recorded = spyOn(store, "recordAdmissionBlock");
  const f = fixture({
    options: {
      store,
      resolveEndpoint: async () => {
        calls++;
        return endpoint;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => calls === 1);
    store.update(remote.id, remote.revision, { priority: 7 });
    rejectEndpoint(failure);
    await until(() => recorded.mock.calls.length === 1);
    await f.manager.poll();
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: failure.message,
      priority: 7,
      onlineLanes: 0,
      availableLanes: 0,
    });
    await f.manager.poll();
    expect(calls).toBe(1);
  } finally {
    rejectEndpoint(failure);
    await f.manager.stop();
    recorded.mockRestore();
    database.close();
  }
});

test.each([
  "missing preset",
  "config read failure",
  "disconnect",
] as const)("#311 verified reconnect replaces a prerequisite latch with current config: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({
    label: "Remote",
    connection: { host: "worker", entrypoint: "/opt/parang/bin/parang" },
    laneLimit: 2,
  });
  database.sqlite
    .query("UPDATE compute_environments SET pinned_host_key_json=? WHERE id=?")
    .run(JSON.stringify(environments.pinnedHostKey), remote.id);
  const now = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now() + offset);
  let repaired = false;
  let connects = 0;
  let reconciles = 0;
  let channel!: TransportFixture;
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  const f = fixture({
    options: {
      store,
      livenessTimeoutMs: 100_000,
      readPreset: async () => {
        if (repaired) return "review-luna";
        if (scenario === "config read failure") throw new Error("private config");
        return "missing";
      },
      connect: async () => {
        if (++connects === 1) throw failure;
        channel = new TransportFixture((message, transport) => {
          if (message.type === "reconcile") {
            reconciles++;
            transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
          }
        });
        queueMicrotask(() => channel.emit({ ...hello, environmentId: remote.id }));
        return channel;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => store.get(remote.id)?.diagnostic === failure.message);
    store.requestProbe(remote.id, remote.revision, "retry");
    await f.manager.poll();
    await until(() => store.pendingProbes().length === 0);
    expect(store.get(remote.id)).toMatchObject({ status: "blocked", availableLanes: 0 });
    expect(store.get(remote.id)?.diagnostic).toContain(
      scenario === "config read failure" ? "could not be reloaded" : "configured review preset",
    );
    offset = 11_000;
    await f.manager.poll();
    await until(() => reconciles === 2);
    await Bun.sleep(0);
    if (scenario === "disconnect") {
      await channel.close();
      await until(() => store.get(remote.id)?.status === "offline");
      offset += 35_000;
    }
    repaired = true;
    await f.manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    expect(store.get(remote.id)?.availableLanes).toBe(2);
    expect(connects).toBe(scenario === "disconnect" ? 3 : 2);
  } finally {
    await f.manager.stop();
    clock.mockRestore();
    database.close();
  }
});

test("#311 real store restores ready on the next poll after a scheduling edit races periodic reconciliation", async () => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({
    label: "Remote",
    connection: { host: "worker", entrypoint: "/opt/parang/bin/parang" },
    laneLimit: 2,
  });
  database.sqlite
    .query("UPDATE compute_environments SET pinned_host_key_json=? WHERE id=?")
    .run(JSON.stringify(environments.pinnedHostKey), remote.id);
  const now = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now() + offset);
  const recorded = spyOn(store, "recordObservation");
  let channel!: TransportFixture;
  let reconciles = 0;
  const f = fixture({
    options: {
      store,
      livenessTimeoutMs: 100_000,
      connect: async () => {
        channel = new TransportFixture((message, transport) => {
          if (message.type !== "reconcile") return;
          reconciles++;
          if (reconciles === 1) transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
        });
        queueMicrotask(() => channel.emit({ ...hello, environmentId: remote.id }));
        return channel;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    expect(store.get(remote.id)?.availableLanes).toBe(2);
    offset = 11_000;
    await f.manager.poll();
    await until(() => reconciles === 2);
    const observationsBeforeAck = recorded.mock.calls.length;
    store.update(remote.id, remote.revision, { priority: 7 });
    channel.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    await until(() => recorded.mock.calls.length > observationsBeforeAck);
    await f.manager.poll();
    expect(store.get(remote.id)).toMatchObject({ status: "ready", priority: 7, availableLanes: 2 });
    expect(reconciles).toBe(2);
    expect(store.pendingProbes()).toHaveLength(0);
  } finally {
    await f.manager.stop();
    recorded.mockRestore();
    clock.mockRestore();
    database.close();
  }
});

test("#311 restart hydration retains a block carried concurrently by a second writer", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-block-hydration-"));
  roots.push(root);
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const other = new ParangDatabase(path);
  const store = new Repositories(database).computeEnvironments;
  const writer = new Repositories(other).computeEnvironments;
  const remote = store.add({ label: "Remote", connection: { host: "worker" } });
  const reason = "SSH prerequisite unavailable";
  const at = new Date().toISOString();
  expect(
    store.renewAdmissionBlock(
      remote.id,
      remote.revision,
      remote,
      reason,
      new Date(Date.now() + 45000).toISOString(),
      at,
    ),
  ).toBeTrue();
  const read = store.readAdmissionBlock.bind(store);
  const hook = spyOn(store, "readAdmissionBlock").mockImplementationOnce((...args) => {
    writer.update(remote.id, remote.revision, { priority: 9 });
    return read(...args);
  });
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const restarted = fixture({
    options: {
      store,
      resolveEndpoint: async () => {
        calls++;
        await gate.promise;
        throw new Error("temporary");
      },
    },
  });
  try {
    await restarted.manager.poll();
    await restarted.manager.poll();
    gate.resolve();
    if (calls) await until(() => store.get(remote.id)?.status === "offline");
    expect(
      store.readAdmissionBlock(remote.id, { connection: { host: "replacement" }, pinnedHostKey: null }),
    ).toBeNull();
    expect(hook).toHaveBeenCalled();
    expect(store.get(remote.id)).toMatchObject({
      revision: remote.revision + 1,
      status: "blocked",
      diagnostic: reason,
      availableLanes: 0,
    });
    expect(calls).toBe(0);
  } finally {
    gate.resolve();
    hook.mockRestore();
    await restarted.manager.stop();
    other.close();
    database.close();
  }
});

test("#311 abrupt restart preserves the exact admission block through a failed retry", async () => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({
    label: "Remote",
    connection: { host: "worker", entrypoint: "/opt/parang/bin/parang" },
    laneLimit: 2,
  });
  database.sqlite
    .query("UPDATE compute_environments SET pinned_host_key_json=? WHERE id=?")
    .run(JSON.stringify(environments.pinnedHostKey), remote.id);
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  const original = fixture({
    options: {
      store,
      resolveEndpoint: async () => {
        throw failure;
      },
    },
  });
  let calls = 0;
  const restarted = fixture({
    hello: { ...hello, environmentId: remote.id },
    options: {
      store,
      resolveEndpoint: async (endpoint) => {
        calls++;
        if (calls === 1) throw new Error("temporary");
        return endpoint;
      },
    },
  });
  try {
    await original.manager.poll();
    await until(() => store.get(remote.id)?.status === "blocked");
    const initial = store.get(remote.id)!;
    const edited = store.update(remote.id, initial.revision, { priority: 7 });
    // No graceful stop writes an offline observation before the new manager takes over.
    store.requestProbe(remote.id, edited.revision, "retry");
    await restarted.manager.poll();
    await until(() => store.pendingProbes().length === 0);
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: failure.message,
      lastContact: initial.lastContact,
      availableLanes: 0,
    });
    await restarted.manager.poll();
    expect(calls).toBe(1);
    expect(store.listEligible().some((row) => row.id === remote.id)).toBeFalse();
    store.requestProbe(remote.id, edited.revision, "retry");
    await restarted.manager.poll();
    await until(() => store.pendingProbes().length === 0);
    expect(store.get(remote.id)).toMatchObject({ status: "ready", availableLanes: 2 });
    expect(store.readAdmissionBlock(remote.id, edited)).toBeNull();
  } finally {
    await restarted.manager.stop();
    await original.manager.stop();
    database.close();
  }
});

test("real store retains a latched prerequisite block across regular polls beyond two TTLs", async () => {
  const start = Date.now();
  const ttl = 45_000;
  setSystemTime(start);
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private details"));
  let calls = 0;
  let remote = store.add({ label: "Remote", connection: { host: "old-worker" }, laneLimit: 2 });
  const f = fixture({
    options: {
      store,
      livenessTimeoutMs: ttl,
      resolveEndpoint: async () => {
        calls++;
        throw failure;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => store.get(remote.id)?.status === "blocked");
    const initial = store.get(remote.id)!;
    expect(initial).toMatchObject({ diagnostic: failure.message, onlineLanes: 0, availableLanes: 0 });
    expect(initial.diagnostic).not.toContain("private details");
    expect(initial.lastContact).toBeNull();
    for (let elapsed = 10_000; elapsed <= 100_000; elapsed += 10_000) {
      setSystemTime(start + elapsed);
      if (elapsed === 50_000) {
        remote = store.update(remote.id, remote.revision, { priority: 7 });
        expect(remote).toMatchObject({ status: "blocked", diagnostic: failure.message, availableLanes: 0 });
        expect(store.list().find((row) => row.id === remote.id)?.status).toBe("blocked");
      }
      await f.manager.poll();
      expect(store.get(remote.id)).toMatchObject({
        status: "blocked",
        diagnostic: failure.message,
        lastContact: initial.lastContact,
        onlineLanes: 0,
        availableLanes: 0,
      });
      expect(store.listEligible().some((environment) => environment.id === remote.id)).toBeFalse();
    }
    expect(calls).toBe(1);
    // A paused poller is still the owner; reassert after its prior report expires.
    setSystemTime(start + 200_000);
    expect(store.get(remote.id)?.status).toBe("offline");
    await f.manager.poll();
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: failure.message,
      lastContact: initial.lastContact,
      availableLanes: 0,
    });
    await f.manager.stop();
    expect(store.get(remote.id)).toMatchObject({ status: "offline", onlineLanes: 0, availableLanes: 0 });
    setSystemTime(start + 200_000 + ttl + 1);
    expect(store.get(remote.id)).toMatchObject({ status: "offline", onlineLanes: 0, availableLanes: 0 });
  } finally {
    await f.manager.stop();
    database.close();
    setSystemTime();
  }
});

test("stop withdraws a carried block immediately after an edit without a poll", async () => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  let remote = store.add({ label: "Remote", connection: { host: "worker" } });
  const f = fixture({
    options: {
      store,
      resolveEndpoint: async () => {
        throw new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => store.get(remote.id)?.status === "blocked");
    remote = store.update(remote.id, remote.revision, { priority: 8 });
    expect(remote.status).toBe("blocked");
    await f.manager.stop();
    expect(store.get(remote.id)).toMatchObject({ status: "offline", availableLanes: 0 });
  } finally {
    await f.manager.stop();
    database.close();
  }
});

test("endpoint replacement rejects a late failed probe from the old session", async () => {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  let remote = store.add({ label: "Remote", connection: { host: "old-worker" }, laneLimit: 2 });
  const oldFailure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("old private details"));
  const newFailure = new ComputeSshPrerequisiteError("/usr/bin/ssh-keyscan", new Error("new private details"));
  let oldCalls = 0;
  let rejectOld!: (error: Error) => void;
  const delayedOld = new Promise<never>((_resolve, reject) => {
    rejectOld = reject;
  });
  void delayedOld.catch(() => {});
  const f = fixture({
    options: {
      store,
      resolveEndpoint: async (endpoint) => {
        if (endpoint.host === "old-worker") {
          oldCalls++;
          if (oldCalls === 1) throw oldFailure;
          return delayedOld;
        }
        throw newFailure;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => store.get(remote.id)?.diagnostic === oldFailure.message);
    store.requestProbe(remote.id, remote.revision, "test");
    await f.manager.poll();
    await until(() => oldCalls === 2);
    remote = store.update(remote.id, remote.revision, { connection: { host: "new-worker" } });
    expect(remote).toMatchObject({ status: "reconciling", onlineLanes: 0, availableLanes: 0 });
    expect(remote.diagnostic).not.toBe(oldFailure.message);
    await f.manager.poll();
    await until(() => store.get(remote.id)?.diagnostic === newFailure.message);
    const replacement = store.get(remote.id)!;
    rejectOld(oldFailure);
    await Bun.sleep(5);
    expect(store.get(remote.id)).toMatchObject({
      revision: replacement.revision,
      status: "blocked",
      diagnostic: newFailure.message,
      lastContact: replacement.lastContact,
      onlineLanes: 0,
      availableLanes: 0,
    });
    expect(store.listEligible().some((environment) => environment.id === remote.id)).toBeFalse();
  } finally {
    rejectOld(oldFailure);
    await f.manager.stop();
    database.close();
  }
});

test("a latched prerequisite block is renewed without reconnecting or changing peer contact", async () => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private details"));
  let calls = 0;
  const f = fixture({
    options: {
      connect: async () => {
        calls++;
        throw failure;
      },
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "blocked");
  const original = f.registry.observations.at(-1)!;
  await f.manager.poll();
  await f.manager.poll();
  expect(calls).toBe(1);
  expect(f.registry.observations.at(-1)?.heartbeatAt).toBe(original.heartbeatAt);
  expect(f.registry.environment.onlineLanes).toBe(0);
  expect(f.registry.renewals.length).toBeGreaterThan(0);
});

test("a failed probe keeps the original block until a successful revalidation", async () => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private details"));
  let calls = 0;
  const f = fixture({
    options: {
      connect: async () => {
        calls++;
        if (calls === 1) throw failure;
        if (calls === 2) throw new Error("private transport error");
        const transport = new TransportFixture((message, channel) => {
          if (message.type === "reconcile") channel.emit({ version: 1, type: "reconcile_ack", attempts: [] });
        });
        queueMicrotask(() => transport.emit(hello));
        return transport;
      },
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "blocked");
  const contact = f.registry.observations.at(-1)!.heartbeatAt;
  const probe = (generation: number) =>
    f.registry.probes.push({
      environmentId: "remote",
      configurationRevision: 2,
      generation,
      kind: "test",
      requestedAt: new Date().toISOString(),
    });
  probe(1);
  await f.manager.poll();
  await until(() => f.registry.probes.length === 0);
  expect(f.registry.observations.at(-1)).toMatchObject({
    status: "blocked",
    diagnostic: failure.message,
    heartbeatAt: contact,
  });
  await f.manager.poll();
  expect(calls).toBe(2);
  probe(2);
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  expect(calls).toBe(3);
});

test("real store completes one failed retry after a newer authenticated observation", async () => {
  const start = Date.now();
  setSystemTime(start);
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({
    label: "Remote",
    connection: { host: "worker", entrypoint: "/opt/parang/bin/parang" },
    laneLimit: 2,
  });
  database.sqlite
    .query("UPDATE compute_environments SET pinned_host_key_json=? WHERE id=?")
    .run(JSON.stringify(environments.pinnedHostKey), remote.id);
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let calls = 0;
  let channel: TransportFixture | undefined;
  const f = fixture({
    options: {
      store,
      livenessTimeoutMs: 45_000,
      connect: async () => {
        if (++calls === 1) throw failure;
        if (calls === 2) {
          channel = new TransportFixture(() => {});
          queueMicrotask(() => channel!.emit({ ...hello, environmentId: remote.id }));
          return channel;
        }
        throw new Error("private transport failure");
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => store.get(remote.id)?.status === "blocked");
    setSystemTime(start + 1000);
    store.requestProbe(remote.id, remote.revision, "retry");
    await f.manager.poll();
    await until(() => channel?.messages.some((frame) => frame.type === "reconcile") === true);
    await until(() => store.get(remote.id)!.lastContact !== null);
    const authenticatedContact = store.get(remote.id)!.lastContact;
    expect(authenticatedContact).toBe(new Date(start + 1000).toISOString());
    await channel!.close();
    await until(() => store.pendingProbes().length === 0);
    setSystemTime(start + 2000);
    store.requestProbe(remote.id, remote.revision, "retry");
    await f.manager.poll();
    await until(() => calls === 3 && store.pendingProbes().length === 0);
    for (let i = 0; i < 3; i++) await f.manager.poll();
    expect(calls).toBe(3);
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: failure.message,
      lastContact: authenticatedContact,
      availableLanes: 0,
    });
  } finally {
    await f.manager.stop();
    database.close();
    setSystemTime();
  }
});

for (const changedTarget of [true, false]) {
  test(`busy latched retry preserves contact only for the same resolved target: changed=${changedTarget}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-latched-contact-"));
    roots.push(root);
    const path = join(root, "controller.sqlite");
    const database = new ParangDatabase(path);
    const writer = new Database(path);
    const store = new Repositories(database).computeEnvironments;
    const remote = store.add({
      label: "Remote",
      connection: { host: "alias", entrypoint: "/opt/parang/bin/parang" },
      laneLimit: 2,
    });
    database.sqlite
      .query("UPDATE compute_environments SET pinned_host_key_json=? WHERE id=?")
      .run(JSON.stringify(environments.pinnedHostKey), remote.id);
    const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
    let calls = 0;
    let locked = false;
    let bindingWasBusy = false;
    let channel: TransportFixture | undefined;
    const bind = store.bindPeerTarget.bind(store);
    const binding = spyOn(store, "bindPeerTarget").mockImplementation((id, revision, target) => {
      const result = bind(id, revision, target);
      if (locked && !result) bindingWasBusy = true;
      return result;
    });
    const f = fixture({
      options: {
        store,
        resolveEndpoint: async () => {
          if (calls === 2) {
            writer.exec("BEGIN IMMEDIATE");
            locked = true;
          }
          return { host: calls === 2 && changedTarget ? "target-b" : "target-a", user: "worker", port: 22 };
        },
        connect: async () => {
          if (++calls === 1) throw failure;
          if (calls === 2) {
            channel = new TransportFixture(() => {});
            queueMicrotask(() => channel!.emit({ ...hello, environmentId: remote.id }));
            return channel;
          }
          writer.exec("ROLLBACK");
          locked = false;
          throw new Error("private transport failure");
        },
      },
    });
    try {
      await f.manager.poll();
      await until(() => store.get(remote.id)?.status === "blocked");
      store.requestProbe(remote.id, remote.revision, "retry");
      await f.manager.poll();
      await until(() => channel?.messages.some((frame) => frame.type === "reconcile") === true);
      await until(() => store.get(remote.id)!.lastContact !== null);
      const contact = store.get(remote.id)!.lastContact;
      await channel!.close();
      await until(() => store.pendingProbes().length === 0);
      const identity = database.sqlite
        .query(
          "SELECT agent_id, agent_incarnation, heartbeat_at FROM compute_environment_observations WHERE environment_id=?",
        )
        .get(remote.id);
      store.requestProbe(remote.id, remote.revision, "retry");
      await f.manager.poll();
      await until(() => calls === 3 && store.pendingProbes().length === 0);
      expect(bindingWasBusy).toBeTrue();
      expect(store.get(remote.id)).toMatchObject({
        status: "blocked",
        diagnostic: failure.message,
        lastContact: changedTarget ? null : contact,
      });
      expect(
        database.sqlite
          .query(
            "SELECT agent_id, agent_incarnation, heartbeat_at FROM compute_environment_observations WHERE environment_id=?",
          )
          .get(remote.id),
      ).toEqual(identity);
    } finally {
      if (locked) writer.exec("ROLLBACK");
      await f.manager.stop();
      binding.mockRestore();
      writer.close();
      database.close();
    }
  });
}

test.each([
  "transport",
  "host key",
] as const)("a superseded %s probe failure cannot complete the newer request or replace its block", async (kind) => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let calls = 0;
  let rejectProbe!: (error: Error) => void;
  const delayed = new Promise<never>((_resolve, reject) => {
    rejectProbe = reject;
  });
  void delayed.catch(() => {});
  const f = fixture({
    options: {
      connect: async () => {
        calls++;
        if (calls === 1) throw failure;
        if (calls === 3) throw new Error("transient successor failure");
        return delayed;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => f.registry.environment.status === "blocked");
    const request = (generation: number) => ({
      environmentId: "remote",
      configurationRevision: 2,
      generation,
      kind: "test" as const,
      requestedAt: new Date().toISOString(),
    });
    f.registry.probes = [request(1)];
    await f.manager.poll();
    await until(() => calls === 2);
    f.registry.probes = [request(2)];
    const before = f.registry.observations.length;
    rejectProbe(kind === "host key" ? new ComputeSshHostKeyError() : new Error("late transport error"));
    await until(() => f.registry.observations.length > before);
    expect(f.registry.observations.at(-1)?.diagnostic).toBe(failure.message);
    expect(f.registry.probes.map((probe) => probe.generation)).toEqual([2]);
    expect(f.registry.environment.status).toBe("blocked");
    expect(f.registry.environment.onlineLanes).toBe(0);
    await f.manager.poll();
    await until(() => f.registry.probes.length === 0);
    expect(calls).toBe(3);
    expect(f.registry.observations.at(-1)?.diagnostic).toBe(failure.message);
  } finally {
    rejectProbe(new Error("cleanup"));
    await f.manager.stop();
  }
});

test("authorization write failure cannot complete a superseding probe", async () => {
  const f = await runningAttempt({}, true);
  const transport = f.transports[0]!;
  const start = transport.messages.find((message) => message.type === "direct_start")!;
  f.registry.probes = [
    {
      environmentId: "remote",
      configurationRevision: 2,
      generation: 2,
      kind: "retry",
      requestedAt: new Date().toISOString(),
    },
  ];
  transport.failWrites = true;
  transport.emit({
    version: 1,
    type: "heartbeat",
    attemptId: "attempt",
    descriptorDigest: start.descriptorDigest,
    agentIncarnation: "incarnation",
    supervisorSequence: 1,
    authorizationRemainingMs: 1000,
  });
  await until(() => transport.ended);
  expect(f.registry.probes.map((probe) => probe.generation)).toEqual([2]);
});

test("a stalled authorization write detaches within the write bound despite healthy receive and reconnects", async () => {
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const f = await runningAttempt({
    livenessTimeoutMs: 500,
    logAttemptEvent: (event, fields) => {
      if (fields.attemptId === "attempt") events.push({ event, fields });
    },
  });
  const transport = f.transports[0]!;
  const start = transport.messages.find((message) => message.type === "direct_start");
  if (start?.type !== "direct_start") throw new Error("Missing started descriptor");
  const stall = Promise.withResolvers<void>();
  const originalWrite = transport.write.bind(transport);
  let stalled = false;
  transport.write = async (bytes) => {
    await originalWrite(bytes);
    if (transport.messages.at(-1)?.type === "authorize") {
      stalled = true;
      await stall.promise;
    }
  };
  const realNow = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  try {
    transport.emit({
      version: 1,
      type: "heartbeat",
      attemptId: "attempt",
      descriptorDigest: start.descriptorDigest,
      agentIncarnation: "incarnation",
      supervisorSequence: 1,
      authorizationRemainingMs: 1_000,
    });
    await until(() => stalled);
    expect(f.heartbeats).toEqual(["attempt"]);
    // The receive path stays healthy while the write path is stalled. Advance past
    // any bounded write deadline (shorter than the resident authorization lease)
    // and deliver a normal frame at that instant.
    offset = REVIEW_AGENT_MAX_AUTHORIZATION_MS - 1;
    const sessions = (
      f.manager as unknown as {
        sessions: Map<string, { channel?: { lastReceivedAt: number } }>;
      }
    ).sessions;
    const channel = [...sessions.values()].find((session) => session.channel !== undefined)!.channel!;
    const receivedBefore = channel.lastReceivedAt;
    transport.emit({
      version: 1,
      type: "progress",
      attemptId: "attempt",
      descriptorDigest: start.descriptorDigest,
      message: "alive",
    });
    await until(() => channel.lastReceivedAt > receivedBefore);
    await f.manager.poll();
    await Bun.sleep(5);
    const detaches = events.filter(({ event }) => event === "compute_attempt_first_detach");
    expect(detaches).toEqual([
      {
        event: "compute_attempt_first_detach",
        fields: {
          attemptId: "attempt",
          environmentId: "remote",
          attachment: 1,
          phase: "running",
          reason: "attachment_write_timeout",
        },
      },
    ]);
    expect(f.registry.observations.some((observation) => observation.status === "blocked")).toBeFalse();
    expect(f.registry.negatives.size).toBe(0);
    // The same attempt reconnects on the same environment without a fault latch.
    const deadline = performance.now() + 5_000;
    while (f.registry.environment.status !== "ready" && performance.now() < deadline) {
      await Bun.sleep(2);
      await f.manager.poll();
    }
    expect(f.transports.length).toBeGreaterThanOrEqual(2);
    expect(f.registry.environment.status).toBe("ready");
    expect(f.registry.negatives.size).toBe(0);
    expect(f.registry.reservations[0]!.state).toBe("RUNNING");
  } finally {
    stall.resolve();
    f.abort.abort();
    await f.completion.catch(() => {});
    await f.manager.stop();
    clock.mockRestore();
  }
});

test("a superseding request at atomic completion cannot publish ready or clear the latch", async () => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let calls = 0;
  const f = fixture({
    options: {
      connect: async () => {
        if (++calls === 1) throw failure;
        const transport = new TransportFixture((message, channel) => {
          if (message.type === "reconcile") channel.emit({ version: 1, type: "reconcile_ack", attempts: [] });
        });
        queueMicrotask(() => transport.emit(hello));
        return transport;
      },
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "blocked");
  const request = (generation: number) => ({
    environmentId: "remote",
    configurationRevision: 2,
    generation,
    kind: "test" as const,
    requestedAt: new Date().toISOString(),
  });
  f.registry.probes = [request(1)];
  const original = f.registry.completeProbe.bind(f.registry);
  const spy = spyOn(f.registry, "completeProbe").mockImplementation((id, generation, observation) => {
    f.registry.probes = [request(2)];
    return original(id, generation, observation);
  });
  await f.manager.poll();
  await until(() => spy.mock.calls.length > 0);
  expect(f.registry.probes.map((probe) => probe.generation)).toEqual([2]);
  expect(f.registry.environment).toMatchObject({ status: "blocked", onlineLanes: 0 });
  expect(f.registry.observations.at(-1)?.status).not.toBe("ready");
  spy.mockRestore();
});

test("a superseded ordinary probe keeps refreshes on the already Ready attachment", async () => {
  let requests = 0;
  const f = fixture({
    onMessage(message, transport) {
      if (message.type === "reconcile" && ++requests === 1)
        transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  const request = (generation: number) => ({
    environmentId: "remote",
    configurationRevision: 2,
    generation,
    kind: "test" as const,
    requestedAt: new Date().toISOString(),
  });
  f.registry.probes = [request(1)];
  await f.manager.poll();
  await until(() => requests === 2);
  const before = f.registry.observations.length;
  f.registry.probes = [request(2)];
  f.transports[0]!.emit({ version: 1, type: "reconcile_ack", attempts: [] });
  await Bun.sleep(5);
  expect(f.registry.observations).toHaveLength(before);
  await f.manager.poll();
  await until(() => requests === 3);
  expect(f.registry.observations.slice(before).map((row) => row.status)).toEqual(["ready"]);
  expect(f.registry.probes.map((row) => row.generation)).toEqual([2]);
  f.transports[0]!.emit({ version: 1, type: "reconcile_ack", attempts: [] });
  await until(() => f.registry.probes.length === 0);
});

test("a superseded successful reconciliation cannot clear the block or complete a newer probe", async () => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let calls = 0;
  let channel: TransportFixture | undefined;
  let reconcileRequest: Extract<ReviewAgentMessage, { type: "reconcile" }> | undefined;
  const f = fixture({
    options: {
      connect: async () => {
        if (++calls === 1) throw failure;
        channel = new TransportFixture((message) => {
          if (message.type === "reconcile") reconcileRequest = message;
        });
        queueMicrotask(() => channel!.emit(hello));
        return channel;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => f.registry.environment.status === "blocked");
    const request = (generation: number) => ({
      environmentId: "remote",
      configurationRevision: 2,
      generation,
      kind: "test" as const,
      requestedAt: new Date().toISOString(),
    });
    f.registry.probes = [request(1)];
    await f.manager.poll();
    await until(() => reconcileRequest !== undefined);
    // The verified identity is published even though admission remains blocked.
    expect(f.registry.observations.at(-1)).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });
    f.registry.probes = [request(2)];
    channel!.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    await Bun.sleep(5);
    expect(f.registry.probes.map((probe) => probe.generation)).toEqual([2]);
    expect(f.registry.environment.status).toBe("blocked");
    expect(f.registry.environment.onlineLanes).toBe(0);
  } finally {
    await f.manager.stop();
  }
});

test.each(["eof", "late hello"] as const)("superseded probe %s cannot complete its successor", async (ending) => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let calls = 0;
  let transport: TransportFixture | undefined;
  const f = fixture({
    options: {
      connect: async () => {
        if (++calls === 1) throw failure;
        transport = new TransportFixture(() => {});
        if (ending === "eof") queueMicrotask(() => transport!.emit(hello));
        return transport;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => f.registry.environment.status === "blocked");
    const request = (generation: number) => ({
      environmentId: "remote",
      configurationRevision: 2,
      generation,
      kind: "test" as const,
      requestedAt: new Date().toISOString(),
    });
    f.registry.probes = [request(1)];
    await f.manager.poll();
    await until(
      () =>
        transport !== undefined &&
        (ending === "late hello" || transport.messages.some((message) => message.type === "reconcile")),
    );
    f.registry.probes = [request(2)];
    if (ending === "eof") await transport!.close();
    else transport!.emit(hello);
    await until(() => transport!.ended);
    expect(f.registry.probes.map((probe) => probe.generation)).toEqual([2]);
    expect(f.registry.environment.onlineLanes).toBe(0);
  } finally {
    await f.manager.stop();
  }
});

test("executable preflight classifies pin rejection without exposing stderr", async () => {
  const algorithm = Buffer.from("ssh-ed25519");
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(algorithm.length);
  const keyLength = Buffer.alloc(4);
  keyLength.writeUInt32BE(32);
  const hostKey = computeSshHostKey(
    `ssh-ed25519 ${Buffer.concat([prefix, algorithm, keyLength, Buffer.alloc(32)]).toString("base64")}`,
  );
  const config = { host: "worker", environmentId: "remote", hostKey };
  const discover = (stderr: string) =>
    discoverComputeSshEntrypoint(config, { runner: async () => ({ exitCode: 255, stdout: "", stderr }) });
  await expect(discover("REMOTE HOST IDENTIFICATION HAS CHANGED private details")).rejects.toBeInstanceOf(
    ComputeSshHostKeyError,
  );
  await expect(discover("REMOTE HOST IDENTIFICATION HAS CHANGED private details")).rejects.not.toThrow(
    "private details",
  );
  await expect(discover("Connection refused private details")).rejects.toThrow("executable discovery failed");
});

test("pinned landing preflight rejection replaces the prerequisite reason without changing the pin", async () => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let attempts = 0;
  const f = fixture({
    options: {
      probeLanding: async () => {
        if (++attempts === 1) throw failure;
        throw new ComputeSshHostKeyError();
      },
    },
  });
  const pin = f.registry.environment.pinnedHostKey;
  await f.manager.poll();
  await until(() => f.registry.environment.status === "blocked");
  f.registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 1,
    kind: "retry",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => f.registry.probes.length === 0);
  expect(f.registry.observations.at(-1)?.diagnostic).toContain("host key changed");
  expect(f.registry.environment.pinnedHostKey).toEqual(pin);
  expect(f.registry.environment.onlineLanes).toBe(0);
});

test("a pinned host key rejection replaces a prerequisite block without changing the pin", async () => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let calls = 0;
  let transport: TransportFixture | undefined;
  const f = fixture({
    options: {
      connect: async () => {
        if (++calls === 1) throw failure;
        transport = new TransportFixture();
        return transport;
      },
    },
  });
  const pin = f.registry.environment.pinnedHostKey;
  await f.manager.poll();
  await until(() => f.registry.environment.status === "blocked");
  f.registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 1,
    kind: "test",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => transport !== undefined);
  await transport!.close("Host key verification failed");
  await until(() => f.registry.observations.at(-1)?.diagnostic?.includes("host key changed") === true);
  expect(f.registry.environment.pinnedHostKey).toEqual(pin);
  expect(f.registry.environment.onlineLanes).toBe(0);
});

test("a new host-key blocker replaces the prior prerequisite reason", async () => {
  const registry = new RegistryFixture();
  registry.environment.pinnedHostKey = null;
  let attempts = 0;
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  const f = fixture({
    registry,
    options: {
      resolveEndpoint: async (endpoint) => {
        if (++attempts === 1) throw failure;
        return endpoint;
      },
      discoverHostKeys: async () => [{ publicKey: "ssh-ed25519 fixture", fingerprint: "SHA256:fixture" }],
    },
  });
  await f.manager.poll();
  await until(() => registry.environment.status === "blocked");
  registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 1,
    kind: "test",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => registry.probes.length === 0);
  expect(registry.observations.at(-1)?.diagnostic).toContain("approve the observed SSH host key");
  expect(registry.environment.onlineLanes).toBe(0);
});

test("stopping an open probe channel cannot republish its latched block", async () => {
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let calls = 0;
  let channel: TransportFixture | undefined;
  const f = fixture({
    options: {
      connect: async () => {
        if (++calls === 1) throw failure;
        channel = new TransportFixture(() => {});
        queueMicrotask(() => channel!.emit(hello));
        return channel;
      },
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "blocked");
  f.registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 1,
    kind: "test",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => channel !== undefined);
  await f.manager.stop();
  await Bun.sleep(5);
  expect(f.registry.environment.status).toBe("offline");
  expect(f.registry.observations.at(-1)?.diagnostic).toBe("Compute coordinator stopped");
});

test("SSH prerequisites remain actionable in observations without exposing other connection errors", async () => {
  for (const stage of [
    "resolveEndpoint",
    "discoverHostKeys",
    "probeLanding",
    "discoverEntrypoint",
    "connect",
  ] as const) {
    const registry = new RegistryFixture();
    if (stage === "discoverHostKeys") registry.environment.pinnedHostKey = null;
    const command = stage === "discoverHostKeys" ? "/usr/bin/ssh-keyscan" : "/usr/bin/ssh";
    const failure = new ComputeSshPrerequisiteError(command, new Error("private details"));
    const f = fixture({
      registry,
      options: {
        [stage]: async () => {
          throw failure;
        },
      },
    });
    await f.manager.poll();
    await until(() => registry.environment.status === "blocked");
    expect(registry.observations.at(-1)?.diagnostic).toBe(failure.message);
    expect(registry.environment.onlineLanes).toBe(0);
    expect(f.transports).toHaveLength(0);
    await f.manager.stop();
  }
  for (const reason of ["REMOTE HOST IDENTIFICATION HAS CHANGED", "Connection refused", "Permission denied"]) {
    const f = fixture({
      options: {
        connect: async () => {
          throw new Error(`private ${reason}`);
        },
      },
    });
    await f.manager.poll();
    await until(() => f.registry.environment.status === "offline");
    expect(f.registry.observations.at(-1)?.diagnostic).toBe(
      "Compute connection, compatibility, or reconciliation failed",
    );
    expect(f.registry.observations.at(-1)?.diagnostic).not.toContain("openssh-client");
    await f.manager.stop();
  }
});

test("SSH prerequisites never run for the Local environment", async () => {
  const registry = new RegistryFixture();
  registry.environment = { ...registry.environment, id: "local", kind: "local", connection: null, pinnedHostKey: null };
  let calls = 0;
  const fail = async (): Promise<never> => {
    calls++;
    throw new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("must not run"));
  };
  const f = fixture({
    registry,
    options: {
      resolveEndpoint: fail,
      discoverHostKeys: fail,
      probeLanding: fail,
      discoverEntrypoint: fail,
      connect: fail,
    },
  });
  await f.manager.poll();
  expect(calls).toBe(0);
  expect(registry.observations).toHaveLength(0);
  expect(f.transports).toHaveLength(0);
});

for (const [label, landing, mode, distribution] of [
  ["native Linux", native, "native", null],
  [
    "direct WSL2",
    { kind: "linux", facts: { ...native.facts, kernelRelease: "6.1-microsoft-standard-WSL2", wslVersion: 2 } },
    "native",
    null,
  ],
  [
    "Windows into WSL2",
    {
      kind: "windows",
      shell: "powershell",
      distributions: [
        {
          name: "Ubuntu 작업",
          facts: { ...native.facts, kernelRelease: "6.1-microsoft-standard-WSL2", wslVersion: 2 },
        },
      ],
    },
    "wsl",
    "Ubuntu 작업",
  ],
] as const) {
  test(`Auto requires actual ${label} probes and stores observed execution mode`, async () => {
    const f = fixture({ landing });
    await f.manager.poll();
    await until(() => f.registry.environment.status === "ready");
    expect(f.registry.environment.effectiveExecutionMode).toBe(mode);
    expect(f.registry.environment.effectiveWslDistribution).toBe(distribution);
    expect(f.transports[0]!.messages[0]!.type).toBe("reconcile");
    await f.manager.poll();
    expect(f.connections).toHaveLength(1);
  });
}

test("runtime/policy/readiness mismatch never synthesizes capacity", async () => {
  const f = fixture({ hello: { ...hello, capabilities: hello.capabilities.filter((item) => item !== "ready") } });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "blocked");
  expect(f.registry.observations.some((row) => row.ready)).toBe(false);
  expect(f.transports[0]!.messages).toHaveLength(0);
});

test("preset reload withdraws old-only capacity without detaching running attempts and accepts B-only reconnect", async () => {
  let preset = "review-luna";
  const f = await runningAttempt({ readPreset: async () => preset });
  const transport = f.transports[0]!;
  const start = transport.messages.find((message) => message.type === "direct_start")!;
  expect(start.descriptor.preset).toBe("review-luna");
  preset = "review-sol";
  await f.manager.poll();
  expect(f.registry.environment.status).toBe("blocked");
  expect(f.registry.environment.onlineLanes).toBe(0);
  expect(transport.ended).toBe(false);
  expect(f.registry.reservations[0]!.state).toBe("RUNNING");
  expect(start.descriptor.preset).toBe("review-luna");

  // The admitted A attempt still completes over its original transport.
  f.emit(result);
  expect((await f.completion).kind).toBe("analysis_completed");
  await transport.close();
  await until(() => f.registry.environment.status === "offline");
  await Bun.sleep(3);
  // A replacement resident only advertises B; startup's A must not block it.
  f.agentHello.presets = ["review-sol"];
  await f.manager.poll();
  await until(() => f.transports.length === 2);
  await until(() => f.registry.environment.status === "ready");
});

test("same-version resident without operator cancellation cannot reconcile or receive work", async () => {
  const f = fixture({
    hello: {
      ...hello,
      capabilities: [
        ...hello.capabilities.filter((capability) => capability !== "operator-requeue-v1"),
        "admission-fence-v1",
      ],
    },
  });
  await f.manager.poll();
  await until(() => ["ready", "blocked"].includes(f.registry.environment.status));
  expect(f.registry.environment.status).toBe("blocked");
  expect(f.registry.environment.onlineLanes).toBe(0);
  expect(
    f.transports[0]!.messages.some((message) => message.type === "reconcile" || message.type === "direct_start"),
  ).toBeFalse();
});

test.each([
  "preset",
  "policy",
  "poll",
] as const)("#310 scheduling saves cannot preserve Ready when %s becomes incompatible", async (mode) => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, false, "agent", true);
  const store = repositories.computeEnvironments;
  let preset = "review-luna";
  const { manager, transports } = fixture({
    options: { ...controllerCallbacks(repositories), readPreset: async () => preset, livenessTimeoutMs: 30000 },
  });
  try {
    await manager.poll();
    await until(() => store.get("remote")?.status === "ready");
    if (mode === "poll") {
      const race = interleaveBeforeObservationWrite(store, () => {
        store.update("remote", 2, { laneLimit: 2 });
      });
      race.armed = true;
      preset = "review-sol";
      await manager.poll();
      expect(race.fired).toBeTrue();
    } else {
      expect(
        store.reserve({ jobId: "job", claimToken: "attempt", environmentId: "remote", configurationRevision: 2 }),
      ).toBeTrue();
      const saved = store.update("remote", 2, { laneLimit: 2 });
      expect(saved.status).toBe("ready");
      const generation = store.requestProbe("remote", saved.revision, "test");
      await expect(
        manager.execute({
          ...computeInput(await evidence()),
          ...(mode === "preset" ? { preset: "review-sol" } : { policyDigest: "b".repeat(64) }),
        }),
      ).rejects.toMatchObject({ reason: "assignment_incompatible" });
      expect(store.get("remote")?.probe).toMatchObject({ generation, state: "pending" });
      expect(store.listReservations("remote")[0]).toMatchObject({ state: "RESERVED", descriptorDigest: null });
    }
    expect(store.get("remote")).toMatchObject({ revision: 3, status: "blocked", onlineLanes: 0, availableLanes: 0 });
    expect(store.listEligible().some((row) => row.id === "remote")).toBeFalse();
    expect(transports[0]!.ended).toBeFalse();
  } finally {
    await manager.stop();
    database.close();
  }
});

for (const mismatch of ["policy", "preset"] as const) {
  test(`incompatible admitted ${mismatch} blocks new placement without detaching a running attempt`, async () => {
    const f = await runningAttempt({ livenessTimeoutMs: 30_000 });
    const observationCount = f.registry.observations.length;
    f.registry.reserve("new-attempt");
    await expect(
      f.manager.execute({
        ...computeInput(await evidence()),
        attemptId: "new-attempt",
        ...(mismatch === "policy" ? { policyDigest: "b".repeat(64) } : { preset: "review-sol" }),
      }),
    ).rejects.toMatchObject({
      name: "RemoteReviewPreparationError",
      reason: "assignment_incompatible",
      message: "Executor is incompatible with the admitted review configuration",
    });
    expect(f.registry.environment.status).toBe("blocked");
    expect(f.registry.environment.onlineLanes).toBe(0);
    expect(f.registry.observations.at(-1)).toMatchObject({
      configurationRevision: f.registry.environment.revision,
      agentIncarnation: f.agentHello.agentIncarnation,
      status: "blocked",
    });
    await f.manager.poll();
    expect(f.registry.environment.status).toBe(mismatch === "policy" ? "blocked" : "ready");
    expect(f.registry.observations.slice(observationCount).map((row) => row.status)).not.toContain("offline");
    expect(f.transports[0]!.ended).toBe(false);
    expect(f.registry.reservations[0]!.state).toBe("RUNNING");
    expect(f.registry.reservations[1]!).toMatchObject({ state: "RESERVED", descriptorDigest: null });
    expect(f.transports[0]!.messages.filter((message) => message.type === "direct_start")).toHaveLength(1);
    f.emit(result);
    expect((await f.completion).kind).toBe("analysis_completed");
  });
}

for (const rollbackRead of ["before", "after"] as const) {
  test(`unsupported admitted preset does not stick after rollback read ${rollbackRead} rejection`, async () => {
    let preset = "review-luna";
    const f = await runningAttempt({ readPreset: async () => preset, livenessTimeoutMs: 30_000 });
    const transport = f.transports[0]!;
    const input = { ...computeInput(await evidence()), attemptId: "new-attempt", preset: "review-sol" };
    preset = input.preset;
    await f.manager.poll();
    expect(f.registry.environment.status).toBe("blocked");
    f.registry.reserve(input.attemptId);

    if (rollbackRead === "before") {
      preset = "review-luna";
      await f.manager.poll();
      expect(f.registry.environment.status).toBe("ready");
    }
    await expect(f.manager.execute(input)).rejects.toMatchObject({ reason: "assignment_incompatible" });
    // Without a subsequent config read, quarantine placement but not the running sibling.
    expect(f.registry.environment.status).toBe("blocked");
    expect(f.registry.environment.onlineLanes).toBe(0);
    expect(f.registry.reservations[1]!).toMatchObject({ state: "RESERVED", descriptorDigest: null });
    if (rollbackRead === "after") {
      await f.manager.poll();
      expect(f.registry.environment.status).toBe("blocked");
      expect(f.registry.environment.onlineLanes).toBe(0);
      preset = "review-luna";
    }
    await f.manager.poll();
    expect(f.registry.environment.status).toBe("ready");
    expect(f.registry.environment.onlineLanes).toBeGreaterThan(0);
    expect(f.transports).toHaveLength(1);
    expect(transport.ended).toBe(false);
    expect(transport.messages.filter((message) => message.type === "direct_start")).toHaveLength(1);
    expect(f.registry.reservations[0]!.state).toBe("RUNNING");
    expect(f.heartbeats).toEqual([]);
    f.emit(result);
    expect((await f.completion).kind).toBe("analysis_completed");
  });
}

test("a supported preset correction restores placement on the same attachment", async () => {
  let preset = "review-luna";
  const f = fixture({
    hello: { ...hello, presets: [preset, "review-corrected"] },
    options: { readPreset: async () => preset, livenessTimeoutMs: 30_000 },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  await expect(f.manager.execute({ ...computeInput(await evidence()), preset: "review-sol" })).rejects.toMatchObject({
    reason: "assignment_incompatible",
  });
  expect(f.registry.environment.status).toBe("blocked");

  preset = "review-corrected";
  await f.manager.poll();
  expect(f.registry.environment.status).toBe("ready");
  expect(f.connections).toHaveLength(1);
  expect(f.transports[0]!.ended).toBe(false);
});

test("an operator probe can restore placement after admitted policy incompatibility", async () => {
  const f = fixture({ options: { livenessTimeoutMs: 30_000 } });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  const input = { ...computeInput(await evidence()), policyDigest: "b".repeat(64) };
  await expect(f.manager.execute({ ...input, agentIncarnation: "stale" })).rejects.toMatchObject({
    reason: "assignment_unavailable",
  });
  expect(f.registry.environment.status).toBe("ready");
  await expect(f.manager.execute(input)).rejects.toMatchObject({ reason: "assignment_incompatible" });
  expect(f.registry.environment.status).toBe("blocked");

  f.registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 1,
    kind: "test",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => f.registry.probes.length === 0);
  expect(f.registry.environment.status).toBe("ready");
  expect(f.transports).toHaveLength(2);
  expect(f.transports[0]!.ended).toBe(true);
});

for (const mismatch of ["policy", "preset"] as const) {
  test(`early ${mismatch} admission probe waits for sibling delivery without extra reconciliation`, async () => {
    let preset = "review-luna";
    let delivered: RemoteReviewDelivery | undefined;
    const f = await runningAttempt(
      { readPreset: async () => preset, livenessTimeoutMs: 30_000 },
      true,
      (frame, ssh) => {
        if (frame.type !== "reconcile" || delivered === undefined) return false;
        const delivery = delivered;
        ssh.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: frame.attempts.map((attempt) => ({
            ...attempt,
            state: "drained",
            resultDigest: delivery.resultDigest,
            drainReceipt: {
              ...attempt,
              agentId: "agent",
              agentIncarnation: delivery.agentIncarnation,
              environmentId: delivery.environmentId,
              evidence: "supervisor_drained",
            },
          })),
        });
        return true;
      },
    );
    const transport = f.transports[0]!;
    const reconciles = () => transport.messages.filter(({ type }) => type === "reconcile").length;
    const initialReconciles = reconciles();
    const input = { ...computeInput(await evidence()), attemptId: "new-attempt" };
    f.registry.reserve(input.attemptId);
    if (mismatch === "preset") {
      preset = "review-sol";
      input.preset = preset;
      await f.manager.poll();
    } else input.policyDigest = "b".repeat(64);
    await expect(f.manager.execute(input)).rejects.toMatchObject({ reason: "assignment_incompatible" });
    const probe = {
      environmentId: "remote",
      configurationRevision: 2,
      generation: 1,
      kind: "test" as const,
      requestedAt: new Date().toISOString(),
    };
    f.registry.probes.push(probe);
    await f.manager.poll();
    await f.manager.poll();
    expect(f.registry.probes).toEqual([probe]);
    expect(reconciles()).toBe(initialReconciles);
    expect(transport.ended).toBe(false);
    expect(f.registry.reservations[0]!.state).toBe("RUNNING");

    f.emit(result);
    const outcome = await f.completion;
    if (outcome.kind !== "analysis_completed") throw new Error("Expected completed analysis");
    await f.manager.poll();
    expect(f.registry.probes).toEqual([probe]);
    expect(reconciles()).toBe(initialReconciles);
    expect(transport.ended).toBe(false);
    f.registry.accepted.set("attempt", { ...outcome.delivery, claimToken: "attempt", agentId: "agent" });
    await f.manager.acknowledge(outcome.delivery);
    // Acceptance retires the delivery, but only authenticated drain settles the reservation.
    expect(f.registry.reservations[0]!.state).toBe("RUNNING");
    delivered = outcome.delivery;
    if (mismatch === "preset") f.agentHello.presets = [preset];

    await f.manager.poll();
    await until(() => f.registry.probes.length === 0);
    expect(f.transports).toHaveLength(2);
    expect(transport.ended).toBe(true);
    expect(f.registry.reservations[0]!.state).toBe("RELEASED");
    expect(f.registry.environment.status).toBe("ready");
  });
}

for (const retry of ["restored", "transient failure", "unresolved journal"] as const) {
  test(`capability retry reconnects a retained sibling before grace: ${retry}`, async () => {
    let connections = 0;
    const prerequisite = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private details"));
    const f = await runningAttempt(
      {
        livenessTimeoutMs: 30_000,
        reconnectGraceMs: 30_000,
        reconnectBaseMs: 200,
        reconnectMaxMs: 2_000,
        resolveEndpoint: async (endpoint) => {
          connections++;
          if (connections === 2) throw prerequisite;
          if (connections === 3 && retry === "transient failure") throw new Error("Connection refused");
          return endpoint;
        },
      },
      true,
      (message, transport) => {
        if (message.type !== "reconcile" || retry !== "unresolved journal" || connections !== 3) return false;
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((attempt) => ({ ...attempt, state: "unknown", resultDigest: null })),
        });
        return true;
      },
    );
    f.registry.reserve("new-attempt");
    await expect(
      f.manager.execute({ ...computeInput(await evidence()), attemptId: "new-attempt", policyDigest: "b".repeat(64) }),
    ).rejects.toMatchObject({ reason: "assignment_incompatible" });
    expect(f.registry.environment.onlineLanes).toBe(0);
    const requestRetry = (generation: number) => {
      f.registry.probes = [
        {
          environmentId: "remote",
          configurationRevision: 2,
          generation,
          kind: "retry",
          requestedAt: new Date().toISOString(),
        },
      ];
    };
    const transport = f.transports[0]!;
    await transport.close();
    await until(() => f.registry.reservations[0]!.state === "UNRESOLVED");
    await Bun.sleep(210);
    await f.manager.poll();
    await until(() => f.registry.environment.status === "blocked");
    expect(f.registry.observations.at(-1)?.diagnostic).toBe(prerequisite.message);
    expect(connections).toBe(2);

    requestRetry(1);
    await f.manager.poll();
    expect(connections).toBe(3);
    if (retry === "transient failure") {
      await until(() => f.registry.environment.status === "offline");
      expect(f.registry.probes).toHaveLength(0);
    } else if (retry === "unresolved journal") {
      await until(() => f.registry.observations.at(-1)?.diagnostic === "Waiting for unresolved executions to drain");
      expect(f.registry.probes).toHaveLength(1);
      await f.manager.poll();
      expect(f.transports[1]!.ended).toBe(false);
      await f.transports[1]!.close();
      await until(() => f.registry.environment.status === "offline");
    }
    if (retry !== "restored") {
      await f.manager.poll();
      expect(connections).toBe(3);
      if (retry === "transient failure") requestRetry(2);
      else await Bun.sleep(210);
      await f.manager.poll();
      expect(connections).toBe(4);
    }
    await until(() => f.registry.probes.length === 0);
    expect(f.registry.environment.status).toBe("ready");
    expect(f.registry.reservations[0]!.state).toBe("RUNNING");
    const start = transport.messages.find((message) => message.type === "direct_start")!;
    f.transports.at(-1)!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: start.descriptorDigest,
      agentIncarnation: "incarnation",
      result,
      resultDigest: reviewAgentResultDigest(result),
    });
    expect((await f.completion).kind).toBe("analysis_completed");
  });
}

test("B-only resident rejoins after admitted preset mismatch and reload from A to B", async () => {
  let preset = "review-luna";
  const agentHello = { ...hello, presets: [...hello.presets] };
  const f = fixture({ hello: agentHello, options: { readPreset: async () => preset } });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  await expect(f.manager.execute({ ...computeInput(await evidence()), preset: "review-sol" })).rejects.toMatchObject({
    reason: "assignment_incompatible",
  });
  expect(f.registry.environment.status).toBe("blocked");
  await f.transports[0]!.close();
  await until(() => f.registry.environment.status === "offline");
  preset = "review-sol";
  agentHello.presets = [preset];
  await Bun.sleep(3);
  await f.manager.poll();
  await until(() => ["ready", "blocked"].includes(f.registry.environment.status));
  expect(f.registry.environment.status).toBe("ready");
  expect(f.transports).toHaveLength(2);
});

test("preset reload keeps a dual-preset executor ready without reconnect", async () => {
  let preset = "review-luna";
  const f = fixture({
    hello: { ...hello, presets: [preset, "review-sol"] },
    options: { readPreset: async () => preset },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  preset = "review-sol";
  await f.manager.poll();
  expect(f.registry.environment.status).toBe("ready");
  expect(f.registry.environment.onlineLanes).toBe(3);
  expect(f.transports).toHaveLength(1);
  expect(f.transports[0]!.ended).toBe(false);
});

test("preset reload fails new-job readiness closed and restores it without reconnect", async () => {
  let preset: string | undefined = "review-luna";
  const f = fixture({
    options: {
      readPreset: async () => {
        if (preset === undefined) throw new Error("invalid private config");
        return preset;
      },
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  preset = undefined;
  await f.manager.poll();
  expect(f.registry.environment.status).toBe("blocked");
  expect(f.registry.environment.onlineLanes).toBe(0);
  expect(f.registry.observations.at(-1)?.diagnostic).not.toContain("private");
  expect(f.transports[0]!.ended).toBe(false);
  preset = "review-luna";
  await f.manager.poll();
  expect(f.registry.environment.status).toBe("ready");
  expect(f.transports).toHaveLength(1);
});

test("startup reconciliation holds unknown reservations and rejects stale incarnation drain", async () => {
  const registry = new RegistryFixture();
  registry.reserve("stale", "RUNNING", descriptorDigest);
  const f = fixture({
    registry,
    hello: { ...hello, agentIncarnation: "new-incarnation" },
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => ({ ...item, state: "unknown", resultDigest: null })),
        });
    },
  });
  await f.manager.poll();
  await until(() => f.transports[0]?.messages.some((message) => message.type === "reconcile") === true);
  await Bun.sleep(5);
  expect(registry.reservations[0]!.state).toBe("CANCELLING");
  expect(registry.environment.onlineLanes).toBe(0);
});

test("recovered drain releases only its original reservation across resident incarnation without result authority", async () => {
  const registry = new RegistryFixture();
  registry.reserve("original", "UNRESOLVED", descriptorDigest);
  registry.reserve("untouched");
  const f = fixture({
    registry,
    hello: { ...hello, agentIncarnation: "restarted-incarnation" },
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => ({
            ...item,
            state: "drained",
            resultDigest: null,
            drainReceipt: {
              ...item,
              environmentId: "remote",
              agentId: "agent",
              agentIncarnation: "incarnation",
              evidence: "supervisor_drained",
            },
          })),
        });
    },
  });
  await f.manager.poll();
  await until(() => registry.environment.status === "ready");
  expect(registry.reservations[0]).toMatchObject({
    state: "RELEASED",
    agentIncarnation: "incarnation",
    descriptorDigest,
  });
  expect(registry.reservations[1]?.state).toBe("RESERVED");
  expect(registry.drains.get("original")).toMatchObject({
    agentIncarnation: "incarnation",
    agentId: "agent",
    descriptorDigest,
    evidence: "supervisor_drained",
  });
  expect(registry.drains.has("untouched")).toBe(false);
  expect(registry.accepted.size).toBe(0);
  expect(registry.negatives.size).toBe(0);
  expect(
    f.transports[0]?.messages.some((message) => message.type === "result_ack" || message.type === "worktree_release"),
  ).toBe(false);
});

for (const defect of [
  "no-receipt",
  "unknown",
  "environment",
  "stable-agent",
  "reporter",
  "incarnation",
  "descriptor",
  "attempt",
  "missing-original-agent",
] as const) {
  test(`recovered drain holds original reservation on ${defect}`, async () => {
    const registry = new RegistryFixture();
    registry.reserve("original", "UNRESOLVED", descriptorDigest);
    if (defect === "missing-original-agent") registry.reservations[0] = { ...registry.reservations[0]!, agentId: null };
    const f = fixture({
      registry,
      hello: {
        ...hello,
        agentIncarnation: "restarted-incarnation",
        ...(defect === "reporter" ? { agentId: "replacement-agent" } : {}),
      },
      onMessage: (message, transport) => {
        if (message.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((item) => ({
              ...item,
              state: defect === "unknown" ? "unknown" : "drained",
              resultDigest: null,
              ...(["no-receipt", "unknown"].includes(defect)
                ? {}
                : {
                    drainReceipt: {
                      ...item,
                      environmentId: defect === "environment" ? "other" : "remote",
                      agentId: defect === "stable-agent" ? "other" : "agent",
                      agentIncarnation: defect === "incarnation" ? "restarted-incarnation" : "incarnation",
                      evidence: "supervisor_drained" as const,
                      ...(defect === "descriptor" ? { descriptorDigest: "f".repeat(64) } : {}),
                      ...(defect === "attempt" ? { attemptId: "different" } : {}),
                    },
                  }),
            })),
          });
      },
    });
    await f.manager.poll();
    await until(() => f.transports[0]?.messages.some((message) => message.type === "reconcile") === true);
    await Bun.sleep(10);
    expect(registry.reservations[0]?.state).toBe("CANCELLING");
    expect(registry.environment.onlineLanes).toBe(0);
  });
}

test("loss excludes remote immediately, preserves lane, and reattaches only after journal ACK", async () => {
  const f = await runningAttempt();
  const registry = f.registry;
  await f.transports[0]!.close();
  await until(() => registry.environment.status === "offline");
  expect(registry.reservations[0]!.state).toBe("UNRESOLVED");
  expect(registry.environment.laneLimit).toBe(3);
  await Bun.sleep(3);
  await f.manager.poll();
  await until(() => registry.environment.status === "ready");
  expect(registry.reservations[0]!.state).toBe("RUNNING");
  expect(f.transports).toHaveLength(2);
});

test("only fresh current-attempt supervisor heartbeat renews authorization", async () => {
  const f = await runningAttempt();
  const descriptorDigest = f.registry.reservations[0]!.descriptorDigest!;
  const transport = f.transports[0]!;
  transport.emit({
    version: 1,
    type: "heartbeat",
    attemptId: "attempt",
    descriptorDigest,
    agentIncarnation: "obsolete",
    supervisorSequence: 1,
    authorizationRemainingMs: 1000,
  });
  transport.emit({
    version: 1,
    type: "heartbeat",
    attemptId: "attempt",
    descriptorDigest: "c".repeat(64),
    agentIncarnation: "incarnation",
    supervisorSequence: 1,
    authorizationRemainingMs: 1000,
  });
  const heartbeat: ReviewAgentMessage = {
    version: 1,
    type: "heartbeat",
    attemptId: "attempt",
    descriptorDigest,
    agentIncarnation: "incarnation",
    supervisorSequence: 1,
    authorizationRemainingMs: 1000,
  };
  transport.emit(heartbeat);
  transport.emit(heartbeat);
  await until(() => f.heartbeats.length === 1);
  expect(f.heartbeats).toEqual(["attempt"]);
  await until(() => transport.messages.some((message) => message.type === "authorize"));
  expect(transport.messages.filter((message) => message.type === "authorize")).toHaveLength(1);
});

test("lost result ACK replays exact persisted receipt after controller restart without executing", async () => {
  const registry = new RegistryFixture();
  registry.reserve("attempt", "RESULT_ACCEPTED", descriptorDigest);
  const delivery = {
    attemptId: "attempt",
    environmentId: "remote",
    agentIncarnation: "incarnation",
    descriptorDigest,
    resultDigest: reviewAgentResultDigest(result),
  };
  registry.accepted.set("attempt", { ...delivery, claimToken: "attempt", agentId: "agent" });
  const f = fixture({
    registry,
    onMessage: (message, transport) => {
      if (message.type === "reconcile") {
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => ({
            ...item,
            state: "drained",
            resultDigest: delivery.resultDigest,
          })),
        });
        transport.emit({
          version: 1,
          type: "result",
          attemptId: "attempt",
          descriptorDigest,
          agentIncarnation: "incarnation",
          result,
          resultDigest: delivery.resultDigest,
        });
      }
    },
  });
  await f.manager.poll();
  await until(() => f.transports[0]?.messages.some((message) => message.type === "result_ack") === true);
  expect(f.transports[0]!.messages.some((message) => message.type === "direct_start")).toBe(false);
  expect(registry.reservations[0]!.state).toBe("RELEASED");
  await f.transports[0]!.close();
  await Bun.sleep(3);
  await f.manager.poll();
  await until(() => f.transports[1]?.messages.some((message) => message.type === "result_ack") === true);
});

for (const scenario of ["exact", "missing_identity", "changed_digest", "unaccepted", "replacement_agent"] as const) {
  test(`resident restart ACK-only replay: ${scenario}`, async () => {
    const registry = new RegistryFixture();
    registry.reserve("attempt", scenario === "unaccepted" ? "RUNNING" : "RESULT_ACCEPTED", descriptorDigest);
    const delivery = {
      attemptId: "attempt",
      environmentId: "remote",
      agentIncarnation: "incarnation",
      descriptorDigest,
      resultDigest: reviewAgentResultDigest(result),
    };
    if (scenario !== "unaccepted")
      registry.accepted.set("attempt", {
        ...delivery,
        claimToken: "attempt",
        agentId: scenario === "missing_identity" ? null : "agent",
      });
    const retainedResult =
      scenario === "changed_digest" ? { ...result, diagnostic: "Changed retained payload" } : result;
    const retainedDigest = reviewAgentResultDigest(retainedResult);
    const f = fixture({
      registry,
      hello: {
        ...hello,
        agentIncarnation: "new-incarnation",
        agentId: scenario === "replacement_agent" ? "replacement" : "agent",
      },
      onMessage: (message, transport) => {
        if (message.type !== "reconcile") return;
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => ({ ...item, state: "drained", resultDigest: retainedDigest })),
        });
        transport.emit({
          version: 1,
          type: "result",
          attemptId: "attempt",
          descriptorDigest,
          agentIncarnation: "incarnation",
          result: retainedResult,
          resultDigest: retainedDigest,
        });
      },
    });
    await f.manager.poll();
    await until(() => registry.observations.length >= 3);
    const messages = f.transports[0]!.messages.map((message) => message.type);
    if (scenario === "exact") {
      // A journal summary and its retained payload may race. Both may replay
      // the same idempotent ACK; neither may authorize any other operation.
      expect(messages.filter((type) => type !== "result_ack")).toEqual(["reconcile"]);
      const acknowledgements = f.transports[0]!.messages.filter((message) => message.type === "result_ack");
      expect(acknowledgements.length).toBeGreaterThan(0);
      for (const acknowledgement of acknowledgements)
        expect(acknowledgement).toEqual({
          version: 1,
          type: "result_ack",
          attemptId: "attempt",
          descriptorDigest,
          resultDigest: delivery.resultDigest,
        });
    } else expect(messages).toEqual(["reconcile"]);
    expect(f.heartbeats).toHaveLength(0);
    expect(registry.reservations[0]!.state).toBe(scenario === "unaccepted" ? "CANCELLING" : "RESULT_ACCEPTED");
    expect(registry.accepted.size).toBe(scenario === "unaccepted" ? 0 : 1);
  });
}

for (const scenario of [
  "same_incarnation",
  "resident_restart",
  "fault_replay",
  "changed_digest",
  "changed_descriptor",
  "replacement_agent",
  "clean_spool",
] as const) {
  test(`durable negative ACK-only replay: ${scenario}`, async () => {
    const registry = new RegistryFixture();
    registry.reserve("attempt", "RUNNING", descriptorDigest);
    const category = scenario === "fault_replay" ? "environment_fault" : "analysis_process_failed";
    const negative: Extract<ReviewAgentMessage, { type: "result" }>["result"] = {
      category,
      analysis: null,
      diagnostic: "unretained secret",
      sourceDigest: null,
      synthesisDigest: null,
    };
    const digest = reviewAgentResultDigest(negative);
    registry.negatives.set("attempt", {
      claimToken: "attempt",
      jobId: "job",
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      descriptorDigest,
      resultDigest: digest,
      outcome:
        category === "environment_fault"
          ? { kind: category, reason: "Remote executor reported an environment fault" }
          : { kind: category, reason: "Remote analysis process failed" },
    });
    const remoteDigest = scenario === "changed_digest" ? "f".repeat(64) : digest;
    const remoteDescriptor = scenario === "changed_descriptor" ? "f".repeat(64) : descriptorDigest;
    let remoteState: "running" | "drained" = scenario === "same_incarnation" ? "running" : "drained";
    const f = fixture({
      registry,
      hello: {
        ...hello,
        agentIncarnation: scenario === "same_incarnation" ? "incarnation" : "new-incarnation",
        agentId: scenario === "replacement_agent" ? "replacement" : "agent",
      },
      options: { hasLiveClaim: () => false },
      onMessage: (message, transport) => {
        if (message.type !== "reconcile") return;
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: [
            {
              attemptId: "attempt",
              descriptorDigest: remoteDescriptor,
              state: remoteState,
              resultDigest: scenario === "clean_spool" ? null : remoteDigest,
            },
          ],
        });
        if (scenario !== "clean_spool" && scenario !== "changed_digest")
          transport.emit({
            version: 1,
            type: "result",
            attemptId: "attempt",
            descriptorDigest: remoteDescriptor,
            agentIncarnation: "incarnation",
            result: negative,
            resultDigest: digest,
          });
      },
    });
    await f.manager.poll();
    await until(() => registry.observations.length >= 3);
    const messages = f.transports[0]!.messages;
    const shouldAck = scenario === "same_incarnation" || scenario === "resident_restart" || scenario === "fault_replay";
    expect(messages.some((message) => message.type === "result_ack")).toBe(shouldAck);
    expect(messages.filter((message) => message.type !== "result_ack").map((message) => message.type)).toEqual([
      "reconcile",
    ]);
    for (const message of messages.filter((message) => message.type === "result_ack"))
      expect(message).toEqual({
        version: 1,
        type: "result_ack",
        attemptId: "attempt",
        descriptorDigest,
        resultDigest: digest,
      });
    expect(registry.reservations[0]!.state).toBe("RUNNING");
    expect(registry.accepted.size).toBe(0);
    expect(registry.negatives.size).toBe(1);
    expect(f.heartbeats).toEqual([]);
    if (scenario === "fault_replay") expect(registry.environment.status).toBe("ready");
    if (scenario === "same_incarnation") {
      // ACK alone kept occupancy; only a later authenticated drain can release.
      remoteState = "drained";
      registry.probes.push({
        environmentId: "remote",
        configurationRevision: 2,
        generation: 1,
        kind: "test",
        requestedAt: new Date().toISOString(),
      });
      await f.manager.poll();
      await until(() => registry.reservations[0]!.state === "RELEASED");
      expect(registry.accepted.size).toBe(0);
      expect(f.heartbeats).toEqual([]);
    }
  });
}

test.each([
  "immediate",
  "transient",
  "disabled",
  "disabled-queued",
  "disabled-split",
  "disabled-exhausted",
  "disabled-manual-exhausted",
  "exhausted",
])("a restored admission block permits lost negative ACK replay after physical release without placement: %s", async (mode) => {
  const registry = new RegistryFixture();
  registry.reserve("attempt", "RELEASED", descriptorDigest);
  const diagnostic = "SSH prerequisite unavailable";
  registry.readAdmissionBlock = () => ({ diagnostic, heartbeatAt: new Date().toISOString() });
  const manual = mode === "disabled-manual-exhausted";
  const stalled = mode === "disabled-queued" || mode === "disabled-split";
  const release = Promise.withResolvers<void>();
  if (mode.startsWith("disabled")) registry.environment = { ...registry.environment, enabled: false };
  let connects = 0;
  const negative = {
    category: "analysis_process_failed" as const,
    analysis: null,
    diagnostic: "failed",
    sourceDigest: null,
    synthesisDigest: null,
  };
  const resultDigest = reviewAgentResultDigest(negative);
  registry.negatives.set("attempt", {
    claimToken: "attempt",
    jobId: "job",
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    descriptorDigest,
    resultDigest,
    outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
  });
  const f = fixture({
    registry,
    options: {
      hasLiveClaim: () => false,
      resolveEndpoint: async (endpoint) => {
        connects++;
        if ((mode.endsWith("exhausted") && (!manual || connects <= 3)) || (mode === "transient" && connects === 1))
          throw new Error("temporary");
        return endpoint;
      },
    },
    onMessage: (message, transport) => {
      if (message.type !== "reconcile") return;
      transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
      if (stalled) {
        const write = transport.write.bind(transport);
        transport.write = async (bytes) => {
          await write(bytes);
          await release.promise;
        };
      }
      if (manual || mode === "disabled" || mode === "disabled-split") return;
      transport.emit({
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest,
        agentIncarnation: "incarnation",
        result: negative,
        resultDigest,
      });
    },
  });
  await f.manager.poll();
  if (mode === "transient" || mode.endsWith("exhausted")) {
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(5);
      await f.manager.poll();
    }
  }
  if (mode.endsWith("exhausted")) {
    expect(connects).toBe(3);
    if (manual || mode === "disabled-exhausted") {
      registry.probes.push({
        environmentId: "remote",
        configurationRevision: 2,
        generation: 1,
        kind: "test",
        requestedAt: new Date().toISOString(),
      });
      await f.manager.poll();
      await until(() => registry.probes.length === 0);
      for (let i = 0; i < 3; i++) {
        await Bun.sleep(5);
        await f.manager.poll();
      }
      expect(connects).toBe(4);
    }
    if (!manual) {
      expect(f.transports).toHaveLength(0);
      expect(registry.observations.some((o) => o.status === "ready")).toBeFalse();
      return;
    }
  } else expect(connects).toBe(mode === "transient" ? 2 : 1);
  if (manual || mode === "disabled" || mode === "disabled-split") {
    await until(() => f.transports[0]?.messages.some((m) => m.type === "reconcile") === true);
    await Bun.sleep(5);
    await f.manager.poll();
    expect(f.transports[0]!.ended).toBeFalse();
    f.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest,
      agentIncarnation: "incarnation",
      result: negative,
      resultDigest,
    });
  }
  await until(() => f.transports[0]?.messages.some((m) => m.type === "result_ack") === true);
  expect(f.transports).toHaveLength(1);
  expect(f.transports[0]!.messages).toContainEqual({
    version: 1,
    type: "result_ack",
    attemptId: "attempt",
    descriptorDigest,
    resultDigest,
  });
  if (manual) expect(registry.environment.enabled).toBeFalse();
  else expect(registry.observations.some((o) => o.status === "ready")).toBeFalse();
  expect(registry.renewals).toContain(diagnostic);
  expect(registry.reservations[0]?.state).toBe("RELEASED");
  expect(f.heartbeats).toEqual([]);
  if (mode.startsWith("disabled")) {
    const now = performance.now();
    const clock = spyOn(performance, "now");
    try {
      if (stalled) {
        clock.mockReturnValue(now + 750);
        await f.manager.poll();
        expect(f.transports[0]!.ended).toBeFalse();
      }
      clock.mockReturnValue(now + 2000);
      await f.manager.poll();
      await f.manager.poll();
      expect(f.transports[0]!.ended).toBeTrue();
      expect(connects).toBe(manual ? 4 : 1);
    } finally {
      release.resolve();
      clock.mockRestore();
    }
  }
});

test("lost negative ACK survives controller restart and retires only exact remote spool", async () => {
  const registry = new RegistryFixture();
  registry.reserve("attempt", "RUNNING", descriptorDigest);
  const negative = {
    category: "analysis_process_failed" as const,
    analysis: null,
    diagnostic: "private diagnostic",
    sourceDigest: null,
    synthesisDigest: null,
  };
  const digest = reviewAgentResultDigest(negative);
  registry.negatives.set("attempt", {
    claimToken: "attempt",
    jobId: "job",
    environmentId: "remote",
    agentId: "agent",
    agentIncarnation: "incarnation",
    descriptorDigest,
    resultDigest: digest,
    outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
  });
  let pending = true;
  let dropAck = true;
  const create = () =>
    fixture({
      registry,
      hello: { ...hello, agentIncarnation: "new-incarnation" },
      options: { hasLiveClaim: () => false },
      onMessage: (message, transport) => {
        if (message.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: [
              { attemptId: "attempt", descriptorDigest, state: "drained", resultDigest: pending ? digest : null },
            ],
          });
        if (message.type === "result_ack") {
          expect(message.resultDigest).toBe(digest);
          if (dropAck) {
            dropAck = false;
            void transport.close();
          } else pending = false;
        }
      },
    });
  const first = create();
  await first.manager.poll();
  await until(() => first.transports[0]?.ended === true);
  expect(pending).toBe(true);
  await first.manager.stop();
  const disconnectedReservation = { ...registry.reservations[0]! };
  expect(disconnectedReservation.state).toBe("UNRESOLVED");
  const restarted = create();
  await restarted.manager.poll();
  await until(() => !pending);
  await restarted.manager.stop();
  const clean = create();
  await clean.manager.poll();
  await until(() => registry.environment.status === "ready");
  expect(clean.transports[0]!.messages.map((message) => message.type)).toEqual(["reconcile"]);
  expect(registry.reservations[0]).toEqual(disconnectedReservation);
  expect([...first.heartbeats, ...restarted.heartbeats, ...clean.heartbeats]).toEqual([]);
  expect(registry.accepted.size).toBe(0);
  expect(registry.negatives.size).toBe(1);
});

function seedAcceptedRelease(database: ParangDatabase, unknownAgent = false) {
  const repositories = seedControllerAttempt(database, descriptorDigest, true, unknownAgent ? null : "agent");
  const custody = new RemoteWorktreeCustody(database);
  const message: Extract<ReviewAgentMessage, { type: "worktree_custody" }> = {
    version: 1,
    type: "worktree_custody",
    environmentId: "remote",
    agentIncarnation: "incarnation",
    attemptId: "attempt",
    descriptorDigest,
    markerDigest: "e".repeat(64),
    workspaceRoot: "/host-only/workspaces",
    checkoutName: "attempt",
    custodyDisposition: "normal_success",
    resultDigest: reviewAgentResultDigest(result),
    drained: true,
  };
  expect(custody.recordHeld(message, "attempt", "incarnation")).toBeTrue();
  database.sqlite
    .query(`UPDATE compute_environment_reservations SET state='RESULT_ACCEPTED',
      accepted_at=?,result_digest=?,seal_identity_digest=? WHERE claim_token='attempt'`)
    .run(new Date().toISOString(), message.resultDigest!, "f".repeat(64));
  if (unknownAgent) repositories.computeEnvironments.releaseReservation("attempt", "drained");
  else
    expect(
      repositories.computeEnvironments.recordReservationDrain("attempt", {
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        descriptorDigest,
        evidence: "authenticated_drain",
      }),
    ).toBeTrue();
  return { repositories, custody, message };
}

test("latched block does not prevent reconnect for held custody after reservation release", async () => {
  const database = new ParangDatabase(":memory:");
  const { repositories, custody, message } = seedAcceptedRelease(database);
  database.sqlite.exec(`UPDATE compute_environment_reservations SET configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native');
    UPDATE remote_worktree_custody SET configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native')`);
  const failure = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private"));
  let attempts = 0;
  const transports: TransportFixture[] = [];
  const f = fixture({
    options: {
      ...controllerCallbacks(repositories),
      custody,
      connect: async () => {
        if (++attempts === 1) throw failure;
        const transport = new TransportFixture((frame, channel) => {
          if (frame.type === "reconcile")
            channel.emit({
              version: 1,
              type: "reconcile_ack",
              attempts: [
                { attemptId: "attempt", descriptorDigest, state: "drained", resultDigest: message.resultDigest! },
              ],
            });
        });
        transports.push(transport);
        queueMicrotask(() => transport.emit(hello));
        return transport;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => repositories.computeEnvironments.get("remote")?.status === "blocked");
    const remote = repositories.computeEnvironments.get("remote")!;
    repositories.computeEnvironments.requestProbe("remote", remote.revision, "retry");
    await f.manager.poll();
    await until(() => transports[0]?.messages.some((frame) => frame.type === "worktree_release") === true);
    expect(custody.listHeld()).toHaveLength(1);
    await transports[0]!.close();
    await Bun.sleep(10);
    await f.manager.poll();
    await until(() => transports.length === 2);
    expect(custody.listHeld()).toHaveLength(1);
  } finally {
    await f.manager.stop();
    database.close();
  }
});

for (const replayResult of [false, true]) {
  test(`stable-agent release reconstruction survives persisted restart and retries, result replay=${replayResult}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-release-restart-"));
    roots.push(root);
    const path = join(root, "controller.sqlite");
    let database = new ParangDatabase(path);
    const { message } = seedAcceptedRelease(database);
    expect(new RemoteWorktreeCustody(database).listHeld()).toMatchObject([
      { state: "HELD", drained: true, releaseRequestId: null },
    ]);
    database.close();
    database = new ParangDatabase(path);
    let requestId: string | undefined;
    let manager: ComputeSessionManager | undefined;
    try {
      for (const incarnation of ["restarted", "restarted-again"]) {
        const repositories = new Repositories(database);
        const custody = new RemoteWorktreeCustody(database);
        const reservation = repositories.computeEnvironments.listReservations();
        const drain = database.sqlite.query("SELECT * FROM compute_reservation_drains").all();
        const receipt = repositories.readAcceptedComputeResult("attempt");
        const custodyDrain = database.sqlite.query("SELECT drain_receipt_json FROM remote_worktree_custody").get();
        const f = fixture({
          hello: { ...hello, agentIncarnation: incarnation },
          options: { ...controllerCallbacks(repositories), custody },
          onMessage: (frame, transport) => {
            if (frame.type === "reconcile")
              transport.emit({
                version: 1,
                type: "reconcile_ack",
                attempts: replayResult
                  ? [{ attemptId: "attempt", descriptorDigest, state: "drained", resultDigest: message.resultDigest! }]
                  : [],
              });
          },
        });
        manager = f.manager;
        await f.manager.poll();
        await until(
          () =>
            database.sqlite
              .query<{ status: string }, []>(
                "SELECT status FROM compute_environment_observations WHERE environment_id='remote'",
              )
              .get()?.status === "ready",
        );
        const releases = f.transports[0]!.messages.filter((frame) => frame.type === "worktree_release");
        expect(releases).toHaveLength(1);
        requestId ??= releases[0]!.requestId;
        expect(releases[0]).toEqual({
          version: 1,
          type: "worktree_release",
          environmentId: "remote",
          agentIncarnation: incarnation,
          attemptId: "attempt",
          descriptorDigest,
          markerDigest: message.markerDigest,
          requestId,
        });
        expect(custody.listHeld()).toMatchObject([{ state: "RELEASE_REQUESTED", releaseRequestId: requestId }]);
        expect(repositories.computeEnvironments.listReservations()).toEqual(reservation);
        expect(repositories.readAcceptedComputeResult("attempt")).toEqual(receipt);
        expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual(drain);
        expect(
          f.transports[0]!.messages.some((frame) => ["direct_start", "authorize"].includes(frame.type)),
        ).toBeFalse();
        f.transports[0]!.emit({ ...message, agentIncarnation: incarnation });
        await until(() => f.transports[0]!.messages.filter((frame) => frame.type === "worktree_release").length === 2);
        expect(f.transports[0]!.messages.filter((frame) => frame.type === "worktree_release")).toEqual([
          releases[0]!,
          releases[0]!,
        ]);
        expect(database.sqlite.query("SELECT drain_receipt_json FROM remote_worktree_custody").get()).toEqual(
          custodyDrain,
        );
        if (incarnation === "restarted-again") {
          const receiptTime = Date.now() + 60_000;
          const clock = spyOn(Date, "now").mockReturnValue(receiptTime);
          try {
            f.transports[0]!.emit({
              ...releases[0]!,
              type: "worktree_release_ack",
              outcome: "reclaimed",
              drained: true,
            });
            await until(() => custody.listHeld().length === 0);
            await until(
              () => repositories.computeEnvironments.get("remote")?.lastContact === new Date(receiptTime).toISOString(),
            );
            expect(custody.pendingReleases("remote", incarnation, hello.agentId)).toEqual([]);
            expect(custody.queueAcceptedRelease("attempt")).toBeNull();
          } finally {
            clock.mockRestore();
          }
        }
        await f.manager.stop();
        database.close();
        database = new ParangDatabase(path);
      }
    } finally {
      await manager?.stop();
      database.close();
    }
  });
}

test("#459 replayed custody frames do not duplicate pending worktree releases before ACK", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, true, "agent");
  const custody = new RemoteWorktreeCustody(database);
  const at = new Date().toISOString();
  const configJson = JSON.stringify({ connection: environments.connection, pinnedHostKey: environments.pinnedHostKey });
  database.sqlite
    .query("UPDATE compute_environment_reservations SET state='RELEASED' WHERE claim_token='attempt'")
    .run();
  const retained: Extract<ReviewAgentMessage, { type: "worktree_custody" }>[] = [];
  for (let index = 0; index < 20; index++) {
    const attemptId = index === 0 ? "attempt" : `attempt-${index}`;
    if (index > 0)
      database.sqlite
        .query(
          `INSERT INTO compute_environment_reservations
          (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,agent_incarnation,descriptor_digest,started_at,reserved_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          attemptId,
          "job",
          "remote",
          2,
          configJson,
          "RELEASED",
          "agent",
          "incarnation",
          descriptorDigest,
          at,
          at,
          at,
        );
    const message: Extract<ReviewAgentMessage, { type: "worktree_custody" }> = {
      version: 1,
      type: "worktree_custody",
      environmentId: "remote",
      agentIncarnation: "incarnation",
      attemptId,
      descriptorDigest,
      markerDigest: createHash("sha256").update(`marker:${attemptId}`).digest("hex"),
      workspaceRoot: "/host-only/workspaces",
      checkoutName: attemptId,
      drained: false,
    };
    expect(custody.recordHeld(message, attemptId, "incarnation")).toBeTrue();
    retained.push(message);
  }
  const pendingReleaseRows = custody
    .listHeld("remote")
    .filter((row) => ["attempt", "attempt-1", "attempt-2"].includes(row.attemptId));
  expect(pendingReleaseRows).toHaveLength(3);
  const pendingOperatorReleases = pendingReleaseRows.map((row) => ({
    row,
    request: custody.requestRelease("remote", row.custodyId)!,
  }));
  let acceptedReads = 0;
  const f = fixture({
    options: {
      ...controllerCallbacks(repositories),
      custody,
      readAcceptedResult: (token) => {
        acceptedReads++;
        return repositories.readAcceptedComputeResult(token);
      },
    },
    onMessage: (frame, transport) => {
      if (frame.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    },
  });
  const releaseFrames = (transport: TransportFixture) =>
    transport.messages.filter(
      (message): message is Extract<ReviewAgentMessage, { type: "worktree_release" }> =>
        message.type === "worktree_release",
    );
  try {
    await f.manager.poll();
    await until(() => f.transports.length === 1 && releaseFrames(f.transports[0]!).length === 3);
    const transport = f.transports[0]!;
    expect(
      releaseFrames(transport)
        .map((frame) => frame.requestId)
        .sort(),
    ).toEqual(pendingOperatorReleases.map(({ request }) => request.requestId).sort());

    const readsBeforeReplay = acceptedReads;
    const replayFrames = retained.slice(3, 15);
    expect(replayFrames).toHaveLength(12);
    transport.emitBatch(replayFrames);
    await Bun.sleep(50);
    for (const { request } of pendingOperatorReleases)
      expect(releaseFrames(transport).filter((frame) => frame.requestId === request.requestId)).toHaveLength(1);
    expect(acceptedReads - readsBeforeReplay).toBeLessThanOrEqual(retained.length * 2);

    const newRow = custody.listHeld("remote").find((row) => row.state === "HELD")!;
    const newRequest = custody.requestRelease("remote", newRow.custodyId)!;
    transport.emit(replayFrames[0]!);
    await until(() => releaseFrames(transport).some((frame) => frame.requestId === newRequest.requestId));
    await Bun.sleep(20);
    for (const { request } of pendingOperatorReleases)
      expect(releaseFrames(transport).filter((frame) => frame.requestId === request.requestId)).toHaveLength(1);
    expect(releaseFrames(transport).filter((frame) => frame.requestId === newRequest.requestId)).toHaveLength(1);

    await transport.close();
    await Bun.sleep(10);
    await f.manager.poll();
    await until(() => f.transports.length === 2);
    const replacement = f.transports[1]!;
    const expectedReleases = [
      ...pendingOperatorReleases.map(({ row, request }) => ({ row, requestId: request.requestId })),
      { row: newRow, requestId: newRequest.requestId },
    ];
    await until(() => releaseFrames(replacement).length === expectedReleases.length);
    await Bun.sleep(20);
    for (const { row, requestId } of expectedReleases) {
      const frames = releaseFrames(replacement).filter((frame) => frame.requestId === requestId);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        type: "worktree_release",
        environmentId: "remote",
        agentIncarnation: "incarnation",
        attemptId: row.attemptId,
        descriptorDigest,
        markerDigest: row.markerDigest,
        requestId,
      });
    }

    replacement.emitBatch(
      releaseFrames(replacement).map((frame) => ({
        ...frame,
        type: "worktree_release_ack" as const,
        outcome: "reclaimed" as const,
        drained: true,
      })),
    );
    await until(() => custody.pendingReleases("remote", "incarnation", hello.agentId).length === 0);
    expect(custody.listHeld("remote")).toHaveLength(retained.length - expectedReleases.length);
  } finally {
    await f.manager.stop();
    database.close();
  }
});

test("#459 lost release ACK retries once during periodic reconcile on a healthy attachment and clears on ACK", async () => {
  const database = new ParangDatabase(":memory:");
  const { repositories, custody, message } = seedAcceptedRelease(database);
  const realNow = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  let emptyReconcileAcks = 0;
  const f = fixture({
    options: { ...controllerCallbacks(repositories), custody, livenessTimeoutMs: 100_000 },
    onMessage: (frame, transport) => {
      if (frame.type === "reconcile") {
        emptyReconcileAcks++;
        transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
      }
    },
  });
  const waitFor = ComputeAgentChannel.prototype.waitFor;
  let reconcileResponses = 0;
  const releaseFrames = (transport: TransportFixture) =>
    transport.messages.filter(
      (frame): frame is Extract<ReviewAgentMessage, { type: "worktree_release" }> => frame.type === "worktree_release",
    );
  const reconciles = (transport: TransportFixture) =>
    transport.messages.filter((frame) => frame.type === "reconcile").length;
  try {
    ComputeAgentChannel.prototype.waitFor = function (this: ComputeAgentChannel, matches, timeoutMs) {
      const response = waitFor.call(this, matches, timeoutMs);
      response.then(
        (received) => {
          if (received.type === "reconcile_ack") reconcileResponses++;
        },
        () => {},
      );
      return response;
    };
    await f.manager.poll();
    await until(() => f.transports.length === 1 && releaseFrames(f.transports[0]!).length === 1);
    const transport = f.transports[0]!;
    const release = releaseFrames(transport)[0]!;
    expect(release).toMatchObject({
      version: 1,
      type: "worktree_release",
      environmentId: "remote",
      agentIncarnation: "incarnation",
      attemptId: "attempt",
      descriptorDigest,
      markerDigest: message.markerDigest,
    });
    expect(typeof release.requestId).toBe("string");
    expect(custody.listHeld("remote")).toMatchObject([
      { attemptId: "attempt", state: "RELEASE_REQUESTED", releaseRequestId: release.requestId, drained: true },
    ]);
    expect(custody.pendingReleases("remote", "incarnation", hello.agentId)).toEqual([release]);
    await until(() => reconcileResponses === 1);
    for (let tick = 0; tick < 5; tick++) await new Promise<void>((resolve) => setImmediate(resolve));
    const initialReconciles = reconciles(transport);
    expect(initialReconciles).toBe(1);

    // The host already reclaimed the worktree and reports no further custody or
    // heartbeats; only the release ACK was lost. Keep this healthy attachment open.
    for (let cycle = 1; cycle <= 4; cycle++) {
      offset += 10_001;
      await f.manager.poll();
      for (let attempt = 0; attempt < 100 && reconciles(transport) < initialReconciles + cycle; attempt++) {
        await Bun.sleep(5);
        await f.manager.poll();
      }
      expect(reconciles(transport)).toBe(initialReconciles + cycle);
      await until(() => reconcileResponses === initialReconciles + cycle);
      for (let tick = 0; tick < 5; tick++) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(f.transports).toHaveLength(1);
    expect(transport.ended).toBeFalse();
    expect(emptyReconcileAcks).toBe(initialReconciles + 4);
    expect(releaseFrames(transport)).toEqual([release, release]);
    expect(custody.listHeld("remote")).toMatchObject([
      { state: "RELEASE_REQUESTED", releaseRequestId: release.requestId },
    ]);
    expect(custody.pendingReleases("remote", "incarnation", hello.agentId)).toEqual([release]);

    transport.emit({ ...release, type: "worktree_release_ack", outcome: "reclaimed", drained: true });
    await until(
      () =>
        custody.listHeld("remote").length === 0 &&
        custody.pendingReleases("remote", "incarnation", hello.agentId).length === 0,
    );
    offset += 10_001;
    await f.manager.poll();
    for (let attempt = 0; attempt < 100 && reconciles(transport) < initialReconciles + 5; attempt++) {
      await Bun.sleep(5);
      await f.manager.poll();
    }
    expect(reconciles(transport)).toBe(initialReconciles + 5);
    await until(() => reconcileResponses === initialReconciles + 5);
    for (let tick = 0; tick < 5; tick++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(releaseFrames(transport)).toEqual([release, release]);
  } finally {
    ComputeAgentChannel.prototype.waitFor = waitFor;
    await f.manager.stop();
    clock.mockRestore();
    database.close();
  }
});

test("#459 immediate release ACK keeps exactly one dispatch across healthy periodic reconciles", async () => {
  const database = new ParangDatabase(":memory:");
  const { repositories, custody } = seedAcceptedRelease(database);
  const realNow = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  const f = fixture({
    options: { ...controllerCallbacks(repositories), custody, livenessTimeoutMs: 100_000 },
    onMessage: (frame, transport) => {
      if (frame.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
      else if (frame.type === "worktree_release")
        transport.emit({ ...frame, type: "worktree_release_ack", outcome: "reclaimed", drained: true });
    },
  });
  const releaseFrames = (transport: TransportFixture) =>
    transport.messages.filter((frame) => frame.type === "worktree_release");
  const reconciles = (transport: TransportFixture) =>
    transport.messages.filter((frame) => frame.type === "reconcile").length;
  try {
    await f.manager.poll();
    await until(() => f.transports.length === 1 && custody.listHeld("remote").length === 0);
    const transport = f.transports[0]!;
    expect(releaseFrames(transport)).toHaveLength(1);
    for (let cycle = 1; cycle <= 2; cycle++) {
      offset += 10_001;
      await f.manager.poll();
      for (let attempt = 0; attempt < 100 && reconciles(transport) < cycle + 1; attempt++) {
        await Bun.sleep(5);
        await f.manager.poll();
      }
      expect(reconciles(transport)).toBe(cycle + 1);
      await Bun.sleep(20);
    }
    expect(f.transports).toHaveLength(1);
    expect(releaseFrames(transport)).toHaveLength(1);
    expect(custody.pendingReleases("remote", "incarnation", hello.agentId)).toEqual([]);
  } finally {
    await f.manager.stop();
    clock.mockRestore();
    database.close();
  }
});

for (const defect of [
  "negative",
  "unaccepted",
  "unknown-agent",
  "different-agent",
  "configuration",
  "configuration-revision",
  "conflicting-marker",
  "no-drain",
  "drain-incarnation",
  "drain-environment",
  "drain-attempt",
  "drain-descriptor",
  "drain-marker",
  "drain-undrained",
  "drain-workspace",
  "drain-checkout",
  "drain-result",
  "drain-disposition",
] as const) {
  test(`stable-agent release reconstruction fails closed for persisted ${defect}`, async () => {
    const database = new ParangDatabase(":memory:");
    const { repositories, custody, message } = seedAcceptedRelease(database, defect === "unknown-agent");
    let manager: ComputeSessionManager | undefined;
    try {
      if (defect === "unaccepted" || defect === "negative") {
        database.sqlite
          .query(
            "UPDATE compute_environment_reservations SET accepted_at=NULL,result_digest=NULL,seal_identity_digest=NULL",
          )
          .run();
        if (defect === "negative")
          expect(
            repositories.recordNegativeComputeResult({
              claimToken: "attempt",
              jobId: "job",
              environmentId: "remote",
              agentId: "agent",
              agentIncarnation: "incarnation",
              descriptorDigest,
              resultDigest: message.resultDigest!,
              outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
            }),
          ).toBeTrue();
      }
      if (defect === "configuration")
        database.sqlite
          .query("UPDATE remote_worktree_custody SET configuration_json=?")
          .run(JSON.stringify({ connection: { host: "other" }, pinnedHostKey: environments.pinnedHostKey }));
      if (defect === "configuration-revision")
        database.sqlite.query("UPDATE remote_worktree_custody SET configuration_revision=1").run();
      if (defect === "conflicting-marker")
        expect(custody.recordHeld({ ...message, markerDigest: "a".repeat(64) }, "attempt", "incarnation")).toBeFalse();
      if (defect === "no-drain")
        database.sqlite.query("UPDATE remote_worktree_custody SET drain_receipt_json=NULL").run();
      if (defect.startsWith("drain-")) {
        const drain = {
          ...message,
          ...(defect === "drain-incarnation" ? { agentIncarnation: "unrelated" } : {}),
          ...(defect === "drain-environment" ? { environmentId: "other" } : {}),
          ...(defect === "drain-attempt" ? { attemptId: "other" } : {}),
          ...(defect === "drain-descriptor" ? { descriptorDigest: "a".repeat(64) } : {}),
          ...(defect === "drain-marker" ? { markerDigest: "a".repeat(64) } : {}),
          ...(defect === "drain-undrained" ? { drained: false } : {}),
          ...(defect === "drain-workspace" ? { workspaceRoot: "/other" } : {}),
          ...(defect === "drain-checkout" ? { checkoutName: "other" } : {}),
          ...(defect === "drain-result" ? { resultDigest: "a".repeat(64) } : {}),
          ...(defect === "drain-disposition" ? { custodyDisposition: "operator_hold" } : {}),
        };
        database.sqlite.query("UPDATE remote_worktree_custody SET drain_receipt_json=?").run(JSON.stringify(drain));
      }
      const held = custody.listHeld();
      const f = fixture({
        hello: {
          ...hello,
          agentIncarnation: "restarted",
          ...(defect === "different-agent" ? { agentId: "other" } : {}),
        },
        options: { ...controllerCallbacks(repositories), custody },
        onMessage: (frame, transport) => {
          if (frame.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
        },
      });
      manager = f.manager;
      await f.manager.poll();
      await until(
        () =>
          database.sqlite
            .query<{ status: string }, []>(
              "SELECT status FROM compute_environment_observations WHERE environment_id='remote'",
            )
            .get()?.status === "ready",
      );
      expect(custody.listHeld()).toEqual(held);
      expect(f.transports[0]!.messages.some((frame) => frame.type === "worktree_release")).toBeFalse();
    } finally {
      await manager?.stop();
      database.close();
    }
  });
}

test("result ACK requires exact durable acceptance and never authorizes drain", async () => {
  const f = await runningAttempt();
  const registry = f.registry;
  const descriptorDigest = registry.reservations[0]!.descriptorDigest!;
  const delivery = {
    attemptId: "attempt",
    environmentId: "remote",
    agentIncarnation: "incarnation",
    descriptorDigest,
    resultDigest: reviewAgentResultDigest(result),
  };
  await expect(f.manager.acknowledge(delivery)).rejects.toThrow("durable accepted receipt");
  registry.accepted.set("attempt", { ...delivery, claimToken: "attempt", agentId: "agent" });
  await f.manager.acknowledge(delivery);
  expect(registry.reservations[0]!.state).toBe("RUNNING");
});

async function evidence(): Promise<RetainedRepositoryEvidence> {
  const root = await mkdtemp(join(tmpdir(), "parang-session-test-"));
  roots.push(root);
  const gitDir = join(root, "repo.git");
  const git = (...args: string[]) => {
    const child = Bun.spawnSync(["git", ...args], {
      env: {
        PATH: process.env.PATH,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      },
      stdin: new Uint8Array(),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };
  git("init", "--bare", gitDir);
  await chmod(gitDir, 0o700);
  const tree = git("--git-dir", gitDir, "mktree");
  const sha = git("--git-dir", gitDir, "commit-tree", tree, "-m", "Fixture");
  git("--git-dir", gitDir, "update-ref", "refs/heads/main", sha);
  return {
    attemptId: "attempt",
    generationId: "generation",
    gitDir,
    graph: { headSha: sha, baseSha: sha, mergeBaseSha: sha },
  };
}

function computeInput(
  source: RetainedRepositoryEvidence,
  signal = new AbortController().signal,
): RemoteReviewComputeInput {
  return {
    jobId: "job",
    attemptId: "attempt",
    environmentId: "remote",
    agentIncarnation: "incarnation",
    repository: { id: "opaque-id", host: "github.com", owner: "owner", name: "repo" },
    repositoryNodeId: "R_123",
    pullRequestNumber: 1,
    pullRequestUrl: "https://github.com/owner/repo/pull/1",
    headSha: source.graph.headSha,
    baseSha: source.graph.baseSha,
    policyDigest,
    admissionDigest: "e".repeat(64),
    preset: "review-luna",
    readonlyContext: "Admitted context",
    deadline: new Date(Date.now() + 30_000).toISOString(),
    signal,
  };
}

for (const scenario of ["missing_session", "incompatible", "invalid_descriptor"] as const) {
  test(`early execute failure persists bounded first failure for exact claim: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database, descriptorDigest, false);
    database.sqlite
      .query(
        "UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL WHERE claim_token='attempt'",
      )
      .run();
    const events: Readonly<Record<string, unknown>>[] = [];
    const controller = fixture({
      options: {
        ...controllerCallbacks(repositories),
        logAttemptEvent: (event, fields) => {
          if (event !== "compute_attempt_first_failure") return;
          events.push(fields);
          repositories.recordRemoteAttemptFirstFailure(
            fields.jobId as string,
            fields.attemptId as string,
            fields.phase,
            fields.reason,
          );
        },
      },
    });
    const source: RetainedRepositoryEvidence = {
      attemptId: "attempt",
      generationId: "generation",
      gitDir: "/not-used",
      graph: { headSha: "1".repeat(40), baseSha: "2".repeat(40), mergeBaseSha: "1".repeat(40) },
    };
    const input = computeInput(source);
    const reason =
      scenario === "missing_session"
        ? "assignment_unavailable"
        : scenario === "incompatible"
          ? "assignment_incompatible"
          : "descriptor_failed";
    const rows = () => database.sqlite.query("SELECT run_id,stage,reason FROM remote_attempt_first_failures").all();
    try {
      if (scenario !== "missing_session") {
        await controller.manager.poll();
        await until(
          () =>
            repositories.computeEnvironments.get("remote")?.diagnostic ===
            "Draining executions from the previous configuration",
        );
      }
      const failing =
        scenario === "incompatible"
          ? { ...input, preset: "private arbitrary preset" }
          : scenario === "invalid_descriptor"
            ? { ...input, headSha: "private arbitrary descriptor" }
            : input;
      const promise = controller.manager.execute(failing);
      // The durable first failure is written synchronously before execute rejects.
      expect(rows()).toEqual([{ run_id: "attempt", stage: "unknown", reason }]);
      await expect(promise).rejects.toBeInstanceOf(RemoteReviewPreparationError);
      expect(events).toHaveLength(1);
      expect(JSON.stringify(rows())).not.toContain("private arbitrary");
      expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id='job'").get()).toEqual({
        state: "RUNNING",
        claim_token: "attempt",
      });
      expect(
        database.sqlite.query("SELECT state FROM compute_environment_reservations WHERE claim_token='attempt'").get(),
      ).toEqual({ state: "RESERVED" });
      await expect(
        controller.manager.execute({ ...input, signal: AbortSignal.abort("private stale diagnostic") }),
      ).rejects.toBeInstanceOf(RemoteReviewPreparationError);
      expect(rows()).toEqual([{ run_id: "attempt", stage: "unknown", reason }]);
      expect(JSON.stringify(rows())).not.toContain("private stale diagnostic");
      // The storage callback cannot attach a late failure to a replaced claim.
      database.sqlite.query("UPDATE review_jobs SET claim_token='replacement' WHERE id='job'").run();
      expect(repositories.recordRemoteAttemptFirstFailure("job", "attempt", "inventory", "claim_lost")).toBeFalse();
      expect(rows()).toEqual([{ run_id: "attempt", stage: "unknown", reason }]);
    } finally {
      await controller.manager.stop();
      database.close();
    }
  });
}

for (const scenario of ["missing_session", "not_ready", "incarnation_mismatch"] as const) {
  test(`early session check failure logs bounded session state and stage: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database, descriptorDigest, false);
    database.sqlite
      .query(
        "UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL,configuration_json=? WHERE claim_token='attempt'",
      )
      .run(
        JSON.stringify({
          connection: environments.connection,
          pinnedHostKey: environments.pinnedHostKey,
          effectiveExecutionMode: "native",
          effectiveWslDistribution: null,
        }),
      );
    const events: { readonly event: string; readonly fields: Readonly<Record<string, unknown>> }[] = [];
    const controller = fixture({
      hello: scenario === "incarnation_mismatch" ? { ...hello, agentIncarnation: "restarted" } : hello,
      options: {
        ...controllerCallbacks(repositories),
        logAttemptEvent: (event, fields) => events.push({ event, fields }),
      },
      ...(scenario === "not_ready"
        ? {
            onMessage: (message: ReviewAgentMessage, transport: TransportFixture) => {
              if (message.type === "reconcile")
                transport.emit({
                  version: 1,
                  type: "reconcile_ack",
                  attempts: [{ attemptId: "orphan", descriptorDigest, state: "running", resultDigest: null }],
                });
            },
          }
        : {}),
    });
    const source: RetainedRepositoryEvidence = {
      attemptId: "attempt",
      generationId: "generation",
      gitDir: "/not-used",
      graph: { headSha: "1".repeat(40), baseSha: "2".repeat(40), mergeBaseSha: "1".repeat(40) },
    };
    const observation = () =>
      database.sqlite
        .query<{ status: string; diagnostic: string | null }, []>(
          "SELECT status,diagnostic FROM compute_environment_observations WHERE environment_id='remote'",
        )
        .get();
    try {
      if (scenario === "not_ready") {
        await controller.manager.poll();
        await until(
          () =>
            controller.transports[0]?.messages.some((message) => message.type === "cancel") === true &&
            observation()?.diagnostic === "Waiting for unresolved executions to drain",
        );
      } else if (scenario === "incarnation_mismatch") {
        await controller.manager.poll();
        await until(() => observation()?.status === "ready");
      }
      const input = { ...computeInput(source), readonlyContext: "private session context /tmp/secret-context" };
      await expect(controller.manager.execute(input)).rejects.toBeInstanceOf(RemoteReviewPreparationError);
      const failures = events.filter(({ event }) => event === "compute_attempt_first_failure");
      expect(failures).toHaveLength(1);
      const fields = failures[0]!.fields;
      const stage = fields.phase ?? fields.stage;
      expect(stage).not.toBe("descriptor");
      expect(["pre_dispatch", "session_readiness"]).toContain(stage as string);
      expect(fields).toMatchObject({
        jobId: "job",
        attemptId: "attempt",
        environmentId: "remote",
        reason: "assignment_unavailable",
        ready: scenario === "incarnation_mismatch",
        hasChannel: scenario !== "missing_session",
        hasHello: scenario !== "missing_session",
        agentIncarnationMatch: scenario === "not_ready",
      });
      expect(fields.attachment ?? null).toBe(scenario === "missing_session" ? null : 1);
      expect(fields).not.toHaveProperty("channel");
      expect(fields).not.toHaveProperty("hello");
      expect(JSON.stringify(events)).not.toContain("private session context");
      expect(JSON.stringify(events)).not.toContain("/tmp/secret-context");
    } finally {
      await controller.manager.stop();
      database.close();
    }
  });
}

test("early execute failure cannot persist against a replaced claim", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, false);
  database.sqlite
    .query(
      "UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL WHERE claim_token='attempt'",
    )
    .run();
  database.sqlite.query("UPDATE review_jobs SET claim_token='replacement' WHERE id='job'").run();
  const recorded: boolean[] = [];
  const controller = fixture({
    options: {
      ...controllerCallbacks(repositories),
      logAttemptEvent: (event, fields) => {
        if (event === "compute_attempt_first_failure")
          recorded.push(
            repositories.recordRemoteAttemptFirstFailure(
              fields.jobId as string,
              fields.attemptId as string,
              fields.phase,
              fields.reason,
            ),
          );
      },
    },
  });
  const source: RetainedRepositoryEvidence = {
    attemptId: "attempt",
    generationId: "generation",
    gitDir: "/not-used",
    graph: { headSha: "1".repeat(40), baseSha: "2".repeat(40), mergeBaseSha: "1".repeat(40) },
  };
  try {
    await expect(controller.manager.execute(computeInput(source))).rejects.toBeInstanceOf(RemoteReviewPreparationError);
    expect(recorded).toEqual([false]);
    expect(database.sqlite.query("SELECT * FROM remote_attempt_first_failures").all()).toEqual([]);
    expect(database.sqlite.query("SELECT claim_token FROM review_jobs WHERE id='job'").get()).toEqual({
      claim_token: "replacement",
    });
  } finally {
    await controller.manager.stop();
    database.close();
  }
});

const checkoutBlock = {
  schemaVersion: 1 as const,
  checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
  blockedInputsDigest: "f".repeat(64),
  paths: [".gjc/unsafe"],
  omittedPathCount: 0,
};

async function runningAttempt(
  options: Partial<ComputeSessionManagerOptions> = {},
  startAcknowledged = true,
  onMessage?: (message: ReviewAgentMessage, transport: TransportFixture) => boolean,
) {
  let digest = "";
  const agentHello = { ...hello, presets: [...hello.presets] };
  const f = fixture({
    options,
    hello: agentHello,
    onMessage: (message, transport) => {
      if (onMessage?.(message, transport)) return;
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((attempt) => ({ ...attempt, state: "running", resultDigest: null })),
        });
      if (message.type === "direct_prepare")
        transport.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      if (message.type === "direct_start") {
        digest = message.descriptorDigest;
        if (startAcknowledged)
          transport.emit({
            version: 1,
            type: "start_ack",
            attemptId: "attempt",
            descriptorDigest: digest,
            state: "running",
          });
      }
      if (message.type === "result_ack") {
        // Persistence must precede the very first wire write.
        expect(
          f.registry.negatives.get("attempt")?.resultDigest ?? f.registry.accepted.get("attempt")?.resultDigest,
        ).toBe(message.resultDigest);
      }
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  const abort = new AbortController();
  const completion = f.manager.execute(computeInput(await evidence(), abort.signal));
  void completion.catch(() => {});
  await until(() => digest !== "");
  if (startAcknowledged) await until(() => f.registry.reservations[0]!.state === "RUNNING");
  return {
    ...f,
    agentHello,
    completion,
    abort,
    emit: (negative: Extract<ReviewAgentMessage, { type: "result" }>["result"]) => {
      f.transports[0]!.emit({
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: digest,
        agentIncarnation: "incarnation",
        result: negative,
        resultDigest: reviewAgentResultDigest(negative),
      });
    },
  };
}

test("successful completed payload retires on its exact durable acceptance", async () => {
  const f = await runningAttempt();
  f.emit(result);
  const outcome = await f.completion;
  if (outcome.kind !== "analysis_completed") throw new Error("Expected completed analysis");
  expect(retainedAttemptCount(f.manager)).toBe(1);
  expect(f.transports[0]!.messages.some((frame) => frame.type === "result_ack")).toBe(false);
  f.registry.accepted.set("attempt", { ...outcome.delivery, claimToken: "attempt", agentId: "agent" });
  await f.manager.acknowledge(outcome.delivery);
  expect(retainedAttemptCount(f.manager)).toBe(0);
  expect(f.registry.reservations[0]!.state).toBe("RUNNING");
  expect(f.registry.negatives.size).toBe(0);
});

for (const failure of ["detached", "write_failed", "not_attempted"] as const) {
  test(`durable accepted completion retires payload independently of ACK ${failure} and journal replay`, async () => {
    let journal: ReviewAgentJournal | undefined;
    const f = await runningAttempt({}, true, (message, transport) => {
      if (!journal) return false;
      if (message.type === "reconcile") {
        transport.emit(journal.reconcile(message.attempts));
        for (const pending of journal.pendingResults()) transport.emit(pending);
        return true;
      }
      if (message.type === "result_ack")
        journal.acknowledgeResult(message.attemptId, message.descriptorDigest, message.resultDigest);
      return false;
    });
    const root = await mkdtemp(join(tmpdir(), "parang-success-ack-"));
    roots.push(root);
    await chmod(root, 0o700);
    journal = new ReviewAgentJournal(join(root, "journal.sqlite"));
    try {
      const transport = f.transports[0]!;
      const start = transport.messages.find((message) => message.type === "direct_start");
      if (start?.type !== "direct_start") throw new Error("missing started descriptor");
      startPreparedAttempt(journal, start.descriptor, 3, "agent");
      journal.recordResult({
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: start.descriptorDigest,
        agentIncarnation: "incarnation",
        result,
        resultDigest: reviewAgentResultDigest(result),
      });
      transport.emit(journal.pendingResults()[0]!);
      const outcome = await f.completion;
      if (outcome.kind !== "analysis_completed") throw new Error("Expected completed analysis");
      f.registry.accepted.set("attempt", { ...outcome.delivery, claimToken: "attempt", agentId: "agent" });
      expect(retainedAttemptCount(f.manager)).toBe(1);
      if (failure !== "write_failed") {
        await transport.close();
        await until(() => f.registry.environment.status === "offline");
      } else transport.failWrites = true;
      if (failure !== "not_attempted") {
        const acknowledgement = f.manager.acknowledge(outcome.delivery);
        void acknowledgement.catch(() => {});
        // Retirement cannot depend on any network write or reconciliation await.
        expect(retainedAttemptCount(f.manager)).toBe(0);
        await expect(acknowledgement).rejects.toThrow(failure === "detached" ? "reconciled" : "write failed");
      } else expect(retainedAttemptCount(f.manager)).toBe(1);
      await until(() => f.registry.environment.status === "offline");
      expect(journal.pendingResults()).toHaveLength(1);
      expect(journal.occupied("remote")).toBe(1);
      journal.markUnresolved("attempt", start.descriptorDigest);
      const reservation = { ...f.registry.reservations[0]! };
      await Bun.sleep(3);
      await f.manager.poll();
      await until(() => journal!.pendingResults().length === 0);
      expect(retainedAttemptCount(f.manager)).toBe(0);
      expect(journal.get("attempt")?.resultAcknowledged).toBeTrue();
      expect(journal.occupied("remote")).toBe(1);
      expect(f.registry.reservations[0]).toEqual(reservation);
      expect(f.registry.negatives.size).toBe(0);
      expect(f.heartbeats).toEqual([]);
      expect(
        f.transports[1]!.messages.filter((message) => message.type !== "result_ack").map((message) => message.type),
      ).toEqual(["reconcile"]);
    } finally {
      await f.manager.stop();
      journal.close();
    }
  });
}

for (const conflict of ["descriptorDigest", "resultDigest"] as const) {
  test(`accepted completion does not retire for a conflicting ${conflict}`, async () => {
    const f = await runningAttempt();
    f.emit(result);
    const outcome = await f.completion;
    if (outcome.kind !== "analysis_completed") throw new Error("Expected completed analysis");
    const delivery = { ...outcome.delivery, [conflict]: "f".repeat(64) };
    f.registry.accepted.set("attempt", { ...outcome.delivery, claimToken: "attempt", agentId: "agent" });
    await expect(f.manager.acknowledge(delivery)).rejects.toThrow("exact durable accepted receipt");
    expect(retainedAttemptCount(f.manager)).toBe(1);
    // Even an exact receipt for a different payload cannot retire this completed task.
    f.registry.accepted.set("attempt", { ...delivery, claimToken: "attempt", agentId: "agent" });
    await f.manager.acknowledge(delivery);
    expect(retainedAttemptCount(f.manager)).toBe(1);
    expect(f.registry.reservations[0]!.state).toBe("RUNNING");
  });
}

test("durable acceptance racing a running task preserves successful result delivery", async () => {
  const f = await runningAttempt();
  const delivery = {
    attemptId: "attempt",
    environmentId: "remote",
    agentIncarnation: "incarnation",
    descriptorDigest: f.registry.reservations[0]!.descriptorDigest!,
    resultDigest: reviewAgentResultDigest(result),
  };
  f.registry.accepted.set("attempt", { ...delivery, claimToken: "attempt", agentId: "agent" });
  await f.manager.acknowledge(delivery);
  expect(retainedAttemptCount(f.manager)).toBe(1);
  f.emit(result);
  const outcome = await Promise.race([f.completion, Bun.sleep(200).then(() => null)]);
  expect(outcome?.kind).toBe("analysis_completed");
  await f.manager.acknowledge(delivery);
  expect(retainedAttemptCount(f.manager)).toBe(0);
  expect(f.registry.reservations[0]!.state).toBe("RUNNING");
  expect(f.heartbeats).toEqual([]);
});

test("unaccepted completion remains for a live claim and retires only memory after claim expiry", async () => {
  let live = true;
  // Exercise memory retirement, not the independent periodic reconciliation
  // that must cancel a still-running supervisor when its claim is gone.
  const f = await runningAttempt({ hasLiveClaim: () => live, livenessTimeoutMs: 45_000 });
  f.emit(result);
  expect((await f.completion).kind).toBe("analysis_completed");
  const reservation = { ...f.registry.reservations[0]! };
  await f.manager.poll();
  expect(retainedAttemptCount(f.manager)).toBe(1);
  live = false;
  await f.manager.poll();
  expect(retainedAttemptCount(f.manager)).toBe(0);
  f.emit(result);
  await Bun.sleep(10);
  expect(f.registry.accepted.size).toBe(0);
  expect(f.registry.negatives.size).toBe(0);
  expect(f.registry.reservations[0]).toEqual(reservation);
  expect(f.heartbeats).toEqual([]);
  expect(
    f.transports[0]!.messages.some(
      (message) => message.type === "result_ack" || message.type === "worktree_release" || message.type === "cancel",
    ),
  ).toBeFalse();
});

async function realControllerAttempt(
  logAttemptEvent?: (event: string, fields: Readonly<Record<string, unknown>>) => void,
) {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, false);
  database.sqlite.exec(`UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL,
      configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native')`);
  let digest = "";
  const f = fixture({
    options: {
      ...controllerCallbacks(repositories),
      livenessTimeoutMs: 45_000,
      ...(logAttemptEvent === undefined ? {} : { logAttemptEvent }),
    },
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((attempt) => ({ ...attempt, state: "running", resultDigest: null })),
        });
      if (message.type === "direct_prepare")
        transport.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      if (message.type === "direct_start") {
        digest = message.descriptorDigest;
        transport.emit({
          version: 1,
          type: "start_ack",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
        });
      }
    },
  });
  await f.manager.poll();
  await until(() => repositories.computeEnvironments.get("remote")?.status === "ready");
  const abort = new AbortController();
  const completion = f.manager.execute(computeInput(await evidence(), abort.signal));
  void completion.catch(() => {});
  await until(() => digest !== "");
  await until(() => repositories.computeEnvironments.listReservations()[0]?.state === "RUNNING");
  return { ...f, database, repositories, digest: () => digest, completion, abort };
}

async function reconcileControllerNow(f: Awaited<ReturnType<typeof realControllerAttempt>>) {
  const { sessions } = f.manager as unknown as {
    sessions: Map<string, { lastReconcile: number; connecting: boolean }>;
  };
  const before = f.transports[0]!.messages.filter((message) => message.type === "reconcile").length;
  for (const session of sessions.values()) session.lastReconcile = -Infinity;
  await f.manager.poll();
  await until(() => f.transports[0]!.messages.filter((message) => message.type === "reconcile").length > before);
  await until(() => [...sessions.values()].every((session) => !session.connecting));
}

test("#422 completed remote delivery with a live claim survives a controller abort without controller_context_lost", async () => {
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const f = await realControllerAttempt((event, fields) => events.push({ event, fields }));
  try {
    const transport = f.transports[0]!;
    const digest = f.digest();
    const resultMessage: Extract<ReviewAgentMessage, { type: "result" }> = {
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result,
      resultDigest: reviewAgentResultDigest(result),
    };
    transport.emit(resultMessage);
    expect((await f.completion).kind).toBe("analysis_completed");
    expect(retainedAttemptCount(f.manager)).toBe(1);
    const reservation = { ...f.repositories.computeEnvironments.listReservations()[0]! };
    const job = () =>
      f.database.sqlite
        .query<{ state: string; completion_code: string | null; error: string | null; claim_token: string | null }, []>(
          "SELECT state,completion_code,error,claim_token FROM review_jobs WHERE id='job'",
        )
        .get();

    // Duplicate and mismatched deliveries after settlement are ignored.
    transport.emit(resultMessage);
    const altered = { ...result, diagnostic: "mismatched completed payload" };
    transport.emit({ ...resultMessage, result: altered, resultDigest: reviewAgentResultDigest(altered) });
    await Bun.sleep(5);
    expect(f.repositories.readAcceptedComputeResult("attempt")).toBeNull();
    expect(f.repositories.readNegativeComputeResult("attempt")).toBeNull();
    expect(retainedAttemptCount(f.manager)).toBe(1);
    expect(f.repositories.computeEnvironments.listReservations()[0]).toEqual(reservation);

    // The controller's post-result abort cannot turn a live completed delivery into context loss.
    f.abort.abort();
    await f.manager.poll();
    expect(f.repositories.hasLiveReviewClaim("job", "attempt")).toBeTrue();
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "attempt" });
    expect(f.repositories.computeEnvironments.listReservations()[0]).toEqual(reservation);
    expect(retainedAttemptCount(f.manager)).toBe(1);
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
    expect(transport.messages.some((message) => message.type === "cancel")).toBeFalse();

    // A post-result heartbeat cannot renew or cancel the retained delivery.
    transport.emit({
      version: 1,
      type: "heartbeat",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      supervisorSequence: 1,
      authorizationRemainingMs: 1_000,
    });
    await Bun.sleep(10);
    expect(f.heartbeats).toEqual([]);
    expect(transport.messages.some((message) => message.type === "authorize")).toBeFalse();
    expect(transport.messages.some((message) => message.type === "cancel")).toBeFalse();
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "attempt" });
    expect(f.repositories.computeEnvironments.listReservations()[0]).toEqual(reservation);
    expect(retainedAttemptCount(f.manager)).toBe(1);

    // Running reconciliation after the post-result abort preserves the completed delivery.
    await reconcileControllerNow(f);
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "attempt" });
    expect(f.repositories.computeEnvironments.listReservations()[0]).toEqual(reservation);
    expect(retainedAttemptCount(f.manager)).toBe(1);
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
    expect(transport.messages.some((message) => message.type === "cancel")).toBeFalse();

    // Losing the claim retires only local memory, never a successor claim or remote occupancy.
    const successorLease = new Date(Date.now() + 60_000).toISOString();
    f.database.sqlite
      .query("UPDATE review_jobs SET claim_token='successor', heartbeat_at=?, lease_expires_at=? WHERE id='job'")
      .run(new Date().toISOString(), successorLease);
    await f.manager.poll();
    expect(retainedAttemptCount(f.manager)).toBe(0);
    expect(
      events.filter(({ event }) => event === "compute_attempt_retired").map(({ fields }) => fields.reason),
    ).toContain("completed_delivery_claim_lost");
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "successor" });
    expect(f.repositories.computeEnvironments.listReservations()[0]).toEqual(reservation);
    expect(transport.messages.some((message) => message.type === "cancel")).toBeFalse();
    expect(f.repositories.readAcceptedComputeResult("attempt")).toBeNull();
    expect(f.repositories.readNegativeComputeResult("attempt")).toBeNull();
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
  } finally {
    await f.manager.stop();
    f.database.close();
  }
});

test("#422 accepted receipt retires completed delivery and heartbeat cancels only the old attempt", async () => {
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const f = await realControllerAttempt((event, fields) => events.push({ event, fields }));
  try {
    const transport = f.transports[0]!;
    const digest = f.digest();
    const resultDigest = reviewAgentResultDigest(result);
    transport.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result,
      resultDigest,
    });
    const outcome = await f.completion;
    if (outcome.kind !== "analysis_completed") throw new Error("Expected completed analysis");
    expect(retainedAttemptCount(f.manager)).toBe(1);
    f.database.sqlite
      .query(
        "UPDATE compute_environment_reservations SET state='RESULT_ACCEPTED', accepted_at=?, result_digest=?, seal_identity_digest=? WHERE claim_token='attempt'",
      )
      .run(new Date().toISOString(), resultDigest, "f".repeat(64));
    await f.manager.acknowledge(outcome.delivery);
    expect(retainedAttemptCount(f.manager)).toBe(0);
    expect(f.repositories.readAcceptedComputeResult("attempt")?.resultDigest).toBe(resultDigest);
    expect(transport.messages.some((message) => message.type === "result_ack")).toBeTrue();
    expect(transport.messages.some((message) => message.type === "cancel")).toBeFalse();

    // Once the accepted receipt retires the task, a late heartbeat cancels the
    // old attempt without turning the accepted result into context loss.
    transport.emit({
      version: 1,
      type: "heartbeat",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      supervisorSequence: 1,
      authorizationRemainingMs: 1_000,
    });
    await until(() => transport.messages.some((message) => message.type === "cancel"));
    expect(transport.messages.filter((message) => message.type === "cancel")).toEqual([
      { version: 1, type: "cancel", attemptId: "attempt", descriptorDigest: digest, reason: "claim_revoked" },
    ]);
    expect(f.heartbeats).toEqual([]);
    expect(transport.messages.some((message) => message.type === "authorize")).toBeFalse();
    expect(
      f.database.sqlite.query("SELECT state,completion_code,error,claim_token FROM review_jobs WHERE id='job'").get(),
    ).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "attempt" });
    expect(f.repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");
    expect(f.repositories.readAcceptedComputeResult("attempt")?.resultDigest).toBe(resultDigest);
    expect(retainedAttemptCount(f.manager)).toBe(0);
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
  } finally {
    await f.manager.stop();
    f.database.close();
  }
});

test("#422 accepted receipt leaves a successor claim protected from heartbeat and reconcile", async () => {
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const f = await realControllerAttempt((event, fields) => events.push({ event, fields }));
  try {
    const transport = f.transports[0]!;
    const digest = f.digest();
    const resultDigest = reviewAgentResultDigest(result);
    transport.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result,
      resultDigest,
    });
    const outcome = await f.completion;
    if (outcome.kind !== "analysis_completed") throw new Error("Expected completed analysis");
    f.database.sqlite
      .query(
        "UPDATE compute_environment_reservations SET state='RESULT_ACCEPTED', accepted_at=?, result_digest=?, seal_identity_digest=? WHERE claim_token='attempt'",
      )
      .run(new Date().toISOString(), resultDigest, "f".repeat(64));
    await f.manager.acknowledge(outcome.delivery);
    expect(retainedAttemptCount(f.manager)).toBe(0);

    const successorLease = new Date(Date.now() + 60_000).toISOString();
    f.database.sqlite
      .query("UPDATE review_jobs SET claim_token='successor', heartbeat_at=?, lease_expires_at=? WHERE id='job'")
      .run(new Date().toISOString(), successorLease);
    const job = () =>
      f.database.sqlite.query("SELECT state,completion_code,error,claim_token FROM review_jobs WHERE id='job'").get();
    expect(f.repositories.hasLiveReviewClaim("job", "attempt")).toBeFalse();
    expect(f.repositories.hasLiveReviewClaim("job", "successor")).toBeTrue();

    transport.emit({
      version: 1,
      type: "heartbeat",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      supervisorSequence: 1,
      authorizationRemainingMs: 1_000,
    });
    await until(() => transport.messages.some((message) => message.type === "cancel"));
    expect(transport.messages.filter((message) => message.type === "cancel")).toEqual([
      { version: 1, type: "cancel", attemptId: "attempt", descriptorDigest: digest, reason: "claim_revoked" },
    ]);
    expect(f.heartbeats).toEqual([]);
    expect(transport.messages.some((message) => message.type === "authorize")).toBeFalse();
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "successor" });
    expect(f.repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");
    expect(f.repositories.readAcceptedComputeResult("attempt")?.resultDigest).toBe(resultDigest);
    expect(retainedAttemptCount(f.manager)).toBe(0);
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();

    await reconcileControllerNow(f);
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "successor" });
    expect(f.repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");
    expect(f.repositories.readAcceptedComputeResult("attempt")?.resultDigest).toBe(resultDigest);
    expect(retainedAttemptCount(f.manager)).toBe(0);
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
    expect(
      transport.messages.some(
        (message) =>
          message.type === "cancel" && (message.attemptId !== "attempt" || message.reason !== "claim_revoked"),
      ),
    ).toBeFalse();
    expect(
      transport.messages.some((message) => message.type === "cancel" && message.attemptId === "successor"),
    ).toBeFalse();
  } finally {
    await f.manager.stop();
    f.database.close();
  }
});

test("#422 restart still revokes an unrestored reservation with a live claim, descriptor and no receipt", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database);
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const f = fixture({
    options: {
      ...controllerCallbacks(repositories),
      livenessTimeoutMs: 45_000,
      logAttemptEvent: (event, fields) => events.push({ event, fields }),
      connect: async () => {
        throw new Error("Offline");
      },
    },
  });
  try {
    expect(repositories.hasLiveReviewClaim("job", "attempt")).toBeTrue();
    expect(repositories.readAcceptedComputeResult("attempt")).toBeNull();
    expect(repositories.readNegativeComputeResult("attempt")).toBeNull();
    await f.manager.poll();
    expect(repositories.hasLiveReviewClaim("job", "attempt")).toBeFalse();
    expect(
      database.sqlite.query("SELECT state,completion_code,error,claim_token FROM review_jobs WHERE id='job'").get(),
    ).toEqual({
      state: "CANCELLED",
      completion_code: "controller_context_lost",
      error: "controller_context_lost",
      claim_token: null,
    });
    expect(database.sqlite.query("SELECT state,outcome_code,error FROM review_runs WHERE id='attempt'").get()).toEqual({
      state: "CANCELLED",
      outcome_code: "controller_context_lost",
      error: "controller_context_lost",
    });
    expect(repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeTrue();
  } finally {
    await f.manager.stop();
    database.close();
  }
});

test("#422 pre-result abort still follows attempt_signal_aborted and rejects post-abort start and heartbeat", async () => {
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const f = await realControllerAttempt((event, fields) => events.push({ event, fields }));
  try {
    const transport = f.transports[0]!;
    f.abort.abort();
    await expect(f.completion).rejects.toThrow("claim cancelled");
    expect(
      events.filter(({ event }) => event === "compute_attempt_retired").map(({ fields }) => fields.reason),
    ).toEqual(["attempt_signal_aborted"]);
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
    const job = () =>
      f.database.sqlite.query("SELECT state,completion_code,error,claim_token FROM review_jobs WHERE id='job'").get();
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "attempt" });
    expect(f.repositories.computeEnvironments.listReservations()[0]?.state).toBe("CANCELLING");

    const digest = f.digest();
    transport.emit({
      version: 1,
      type: "start_ack",
      attemptId: "attempt",
      descriptorDigest: digest,
      state: "running",
      executionClock: { startedAtMs: Date.now(), durationMs: 60_000, deadlineMs: Date.now() + 60_000 },
    });
    transport.emit({
      version: 1,
      type: "heartbeat",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      supervisorSequence: 1,
      authorizationRemainingMs: 1_000,
    });
    await Bun.sleep(10);
    expect(f.heartbeats).toEqual([]);
    expect(transport.messages.some((message) => message.type === "authorize")).toBeFalse();
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "attempt" });
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
    await f.manager.poll();
    expect(job()).toEqual({ state: "RUNNING", completion_code: null, error: null, claim_token: "attempt" });
  } finally {
    await f.manager.stop();
    f.database.close();
  }
});

test("direct controller binds source identity and starts exactly once after exact readiness", async () => {
  const admitted: number[] = [];
  const f = fixture({
    hello,
    onMessage: (message, transport) => {
      if (message.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
      if (message.type === "direct_start") {
        const startedAtMs = Date.now();
        transport.emit({
          version: 1,
          type: "start_ack",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
          executionClock: { startedAtMs, durationMs: 60_000, deadlineMs: startedAtMs + 60_000 },
        });
        transport.emit({
          version: 1,
          type: "result",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          agentIncarnation: "incarnation",
          result,
          resultDigest: reviewAgentResultDigest(result),
        });
      }
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  const input = computeInput(await evidence());
  const completion = f.manager.execute({
    ...input,
    executionTimeoutMs: 60_000,
    onExecutionAdmitted: (remaining) => admitted.push(remaining),
  });
  void completion.catch(() => {});
  const transport = f.transports[0]!;
  await until(() => transport.messages.some((message) => message.type === "direct_prepare"));
  const prepare = transport.messages.find((message) => message.type === "direct_prepare");
  if (!prepare || prepare.type !== "direct_prepare") throw new Error("Missing direct preparation");
  expect(prepare.descriptor.sourceIdentity).toEqual({
    host: input.repository.host,
    owner: input.repository.owner,
    name: input.repository.name,
    repositoryNodeId: "R_123",
    pullRequestNumber: input.pullRequestNumber,
    headSha: input.headSha,
    baseSha: input.baseSha,
  });
  expect(prepare.descriptorDigest).toBe(reviewAttemptDescriptorDigest(prepare.descriptor));
  const ready = {
    version: 1 as const,
    type: "direct_ready" as const,
    attemptId: input.attemptId,
    descriptorDigest: prepare.descriptorDigest,
  };
  const heartbeat = {
    ...ready,
    type: "heartbeat" as const,
    agentIncarnation: "incarnation",
    supervisorSequence: 7,
    authorizationRemainingMs: 96000,
  };
  transport.emitBatch([heartbeat, heartbeat]);
  await until(() => transport.messages.some((m) => m.type === "authorize"));
  expect(transport.messages.filter((m) => m.type === "authorize").map((m) => m.supervisorSequence)).toEqual([7]);
  transport.emit({ ...ready, descriptorDigest: "f".repeat(64) });
  transport.emit({ ...ready, attemptId: "stale-attempt" });
  await Bun.sleep(20);
  expect(transport.messages.filter((message) => message.type === "direct_start")).toHaveLength(0);
  transport.emitBatch([ready, ready]);
  const outcome = await completion;
  expect(outcome.kind).toBe("analysis_completed");
  await Bun.sleep(20);
  expect(transport.messages.filter((message) => message.type === "direct_start")).toEqual([
    { ...prepare, type: "direct_start" },
  ]);
  expect(admitted).toHaveLength(1);
  expect(admitted[0]).toBeGreaterThan(0);
  if (outcome.kind !== "analysis_completed") throw new Error("Expected completed analysis");
  f.registry.accepted.set("attempt", { ...outcome.delivery, claimToken: "attempt", agentId: "agent" });
  await f.manager.acknowledge(outcome.delivery);
  expect(transport.messages.some((message) => message.type === "result_ack")).toBe(true);
});

test("direct controller reconnects before readiness then recovers a lost start ACK without a second launch", async () => {
  let prepares = 0,
    starts = 0,
    startedAtMs = 0;
  const deadlines: number[] = [];
  const f = fixture({
    hello,
    onMessage: (message, transport) => {
      if (message.type === "reconcile") {
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) =>
            startedAtMs
              ? {
                  ...item,
                  state: "running" as const,
                  resultDigest: reviewAgentResultDigest(result),
                  executionClock: { startedAtMs, durationMs: 60000, deadlineMs: startedAtMs + 60000 },
                }
              : { ...item, state: "preparing" as const, resultDigest: null },
          ),
        });
        if (startedAtMs && message.attempts[0])
          transport.emit({
            version: 1,
            type: "result",
            ...message.attempts[0],
            agentIncarnation: hello.agentIncarnation,
            result,
            resultDigest: reviewAgentResultDigest(result),
          });
      }
      if (message.type === "direct_prepare") {
        if (++prepares === 1) void transport.close();
        else
          transport.emit({
            version: 1,
            type: "direct_ready",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
          });
      }
      if (message.type === "direct_start") {
        starts++;
        startedAtMs = Date.now();
        void transport.close();
      }
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  const completion = f.manager.execute({
    ...computeInput(await evidence()),
    executionTimeoutMs: 60000,
    onExecutionAdmitted: (remaining) => deadlines.push(remaining),
  });
  void completion.catch(() => {});
  for (const number of [1, 2]) {
    await until(() => f.transports.length === number && f.registry.environment.status === "offline");
    expect(deadlines).toEqual([]);
    await Bun.sleep(5);
    await f.manager.poll();
  }
  expect((await completion).kind).toBe("analysis_completed");
  expect(deadlines).toHaveLength(1);
  expect(starts).toBe(1);
  expect(prepares).toBe(2);
  const sent = f.transports.flatMap((t) => t.messages);
  const requests = sent.filter((m) => m.type === "direct_prepare");
  expect(requests[1]).toEqual(requests[0]);
});

for (const refused of ["direct_prepare", "direct_start"] as const) {
  test(`direct capacity refusal after ${refused} retries the fenced attempt only on ordinary reconciliation`, async () => {
    const admitted: number[] = [];
    let prepares = 0;
    let starts = 0;
    let busy = false;
    const f = fixture({
      hello,
      options: { livenessTimeoutMs: 1_000, responseTimeoutMs: 2_000 },
      onMessage: (message, transport) => {
        if (message.type === "reconcile") {
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((attempt) => ({
              ...attempt,
              state: refused === "direct_prepare" ? ("unknown" as const) : ("preparing" as const),
              resultDigest: null,
            })),
          });
        }
        if (message.type === "direct_prepare") {
          prepares++;
          if (refused === "direct_prepare" && prepares === 1) {
            busy = true;
            transport.emit({
              version: 1,
              type: "direct_busy",
              attemptId: message.descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
            });
          } else {
            transport.emit({
              version: 1,
              type: "direct_ready",
              attemptId: message.descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
            });
          }
        }
        if (message.type === "direct_start") {
          starts++;
          if (refused === "direct_start" && starts === 1) {
            busy = true;
            transport.emit({
              version: 1,
              type: "direct_busy",
              attemptId: message.descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
            });
          } else {
            const startedAtMs = Date.now();
            transport.emit({
              version: 1,
              type: "start_ack",
              attemptId: message.descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
              state: "running",
              executionClock: { startedAtMs, durationMs: 60_000, deadlineMs: startedAtMs + 60_000 },
            });
            transport.emit({
              version: 1,
              type: "result",
              attemptId: message.descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
              agentIncarnation: "incarnation",
              result,
              resultDigest: reviewAgentResultDigest(result),
            });
          }
        }
      },
    });
    const input = computeInput(await evidence());
    await f.manager.poll();
    await until(() => f.registry.environment.status === "ready");
    f.registry.reserve();
    const completion = f.manager.execute({
      ...input,
      executionTimeoutMs: 60_000,
      onExecutionAdmitted: (remaining) => admitted.push(remaining),
    });
    let settled = false;
    void completion.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const transport = f.transports[0]!;
    await until(() => busy);
    await Bun.sleep(20);
    const prepare = transport.messages.find((message) => message.type === "direct_prepare");
    if (!prepare || prepare.type !== "direct_prepare") throw new Error("Missing direct preparation");
    const reservation = { ...f.registry.reservations[0]! };
    expect(reservation.state).toBe("DISPATCHING");
    expect(reservation.descriptorDigest).toBe(prepare.descriptorDigest);
    expect(admitted).toEqual([]);
    expect(settled).toBeFalse();
    expect(retainedAttemptCount(f.manager)).toBe(1);
    const reconciles = transport.messages.filter((message) => message.type === "reconcile").length;
    await f.manager.poll();
    await Bun.sleep(20);
    expect(transport.messages.filter((message) => message.type === "reconcile")).toHaveLength(reconciles);
    expect(prepares).toBe(1);
    expect(starts).toBe(refused === "direct_start" ? 1 : 0);
    expect(f.registry.reservations[0]).toEqual(reservation);
    expect(settled).toBeFalse();
    expect(admitted).toEqual([]);
    expect(f.registry.environment.status).toBe("ready");
    expect(f.transports).toHaveLength(1);
    expect(transport.ended).toBeFalse();

    // The fixture's ordinary reconcile cadence is half its liveness timeout.
    await Bun.sleep(520);
    await f.manager.poll();
    const outcome = await completion;
    expect(outcome.kind).toBe("analysis_completed");
    const reconcileMessages = transport.messages.filter((message) => message.type === "reconcile");
    expect(reconcileMessages).toHaveLength(reconciles + 1);
    expect(reconcileMessages.at(-1)?.attempts).toEqual([
      { attemptId: input.attemptId, descriptorDigest: prepare.descriptorDigest },
    ]);
    expect(transport.messages.filter((message) => message.type === "direct_prepare")).toEqual([prepare, prepare]);
    expect(transport.messages.filter((message) => message.type === "direct_start")).toEqual(
      Array(refused === "direct_start" ? 2 : 1).fill({ ...prepare, type: "direct_start" }),
    );
    expect(
      transport.messages
        .filter((message) => message.type === "direct_prepare" || message.type === "direct_start")
        .map((message) => message.type),
    ).toEqual(
      refused === "direct_prepare"
        ? ["direct_prepare", "direct_prepare", "direct_start"]
        : ["direct_prepare", "direct_start", "direct_prepare", "direct_start"],
    );
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toBeGreaterThan(0);
    expect(f.transports).toHaveLength(1);
    expect(transport.ended).toBeFalse();
    expect(f.registry.negatives.size).toBe(0);
  });
}

test("direct controller ignores readiness after cancellation", async () => {
  const f = fixture({
    hello,
    onMessage: (message, transport) => {
      if (message.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    },
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  const abort = new AbortController();
  const completion = f.manager
    .execute({
      ...computeInput(await evidence(), abort.signal),
      executionTimeoutMs: 60_000,
    })
    .catch((error: unknown) => error);
  const transport = f.transports[0]!;
  await until(() => transport.messages.some((message) => message.type === "direct_prepare"));
  const prepare = transport.messages.find((message) => message.type === "direct_prepare");
  if (!prepare || prepare.type !== "direct_prepare") throw new Error("Missing direct preparation");
  abort.abort();
  await completion;
  transport.emit({
    version: 1,
    type: "direct_ready",
    attemptId: prepare.descriptor.attemptId,
    descriptorDigest: prepare.descriptorDigest,
  });
  await Bun.sleep(20);
  expect(transport.messages.some((message) => message.type === "direct_start")).toBe(false);
});

test("cancellation at the descriptor fence leaves the undispatched reservation for controller settlement", async () => {
  const f = fixture();
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  const reservation = { ...f.registry.reservations[0]! };
  const observations = [...f.registry.observations];
  const transport = f.transports[0]!;
  const frames = [...transport.messages];
  const preparation = new AbortController();
  const execution = new AbortController();
  const stages: string[] = [];
  const completion = f.manager.execute({
    ...computeInput(await evidence(), execution.signal),
    preparationSignal: preparation.signal,
    onPreparationStage: (stage) => {
      stages.push(stage);
      preparation.abort();
    },
    onPreparationDispatched: () => stages.push("dispatched"),
  });
  const error = await completion.catch((error: unknown) => error);
  expect(error).toBeInstanceOf(RemoteReviewPreparationError);
  expect(error).toMatchObject({ reason: "claim_lost" });
  expect(stages).toEqual(["descriptor"]);
  expect(retainedAttemptCount(f.manager)).toBe(0);
  // Scheduler/storage settle the claim, run and reservation atomically.
  expect(f.registry.reservations[0]).toEqual(reservation);
  expect(f.registry.drains.size).toBe(0);
  expect(f.heartbeats).toEqual([]);
  expect(f.registry.observations).toEqual(observations);
  expect(transport.messages).toEqual(frames);
  expect(transport.ended).toBe(false);
});

test.each([
  60_000,
  1_441 * 60_000,
])("the descriptor fence sets a separate preparation cap for a %d ms execution budget", async (executionTimeoutMs) => {
  const f = fixture();
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  f.registry.reserve();
  const preparation = new AbortController();
  const execution = new AbortController();
  const input = computeInput(await evidence(), execution.signal);
  const fenceTime = Date.now() + 2 * executionTimeoutMs;
  let deadline: number | undefined;
  let restoreClock: (() => void) | undefined;
  const completion = f.manager.execute({
    ...input,
    deadline: new Date(fenceTime - executionTimeoutMs).toISOString(),
    executionTimeoutMs,
    preparationSignal: preparation.signal,
    onPreparationStage: () => {
      const clock = spyOn(Date, "now").mockReturnValue(fenceTime);
      restoreClock = () => clock.mockRestore();
    },
    onPreparationDispatched: (deadlineMs) => {
      deadline = Date.now() + deadlineMs;
      restoreClock?.();
      preparation.abort();
    },
  });
  const transport = f.transports[0]!;
  try {
    // Reject promptly and restore the clock if a pre-fence failure wins.
    await Promise.race([completion, until(() => transport.messages.some((frame) => frame.type === "direct_prepare"))]);
  } finally {
    restoreClock?.();
  }
  const inventory = transport.messages.find((frame) => frame.type === "direct_prepare");
  expect(deadline).toBe(fenceTime + 16 * 60_000);
  expect(Math.abs(inventory!.descriptor.deadlineMs + 60_000 - deadline!)).toBeLessThan(100);
  expect(inventory?.descriptor.limits.timeoutMs).toBe(Math.min(executionTimeoutMs, 86_400_000));
  expect(preparation.signal.aborted).toBe(true);
  expect(f.registry.reservations[0]).toMatchObject({
    state: "DISPATCHING",
    descriptorDigest: inventory?.descriptorDigest,
  });
  execution.abort();
  const error = await completion.catch((error: unknown) => error);
  expect(error).toBeInstanceOf(RemoteReviewEnvironmentError);
  await until(() => transport.messages.some((frame) => frame.type === "cancel"));
  expect(f.registry.reservations[0]!.state).toBe("CANCELLING");
  expect(f.registry.drains.size).toBe(0);
  expect(retainedAttemptCount(f.manager)).toBe(0);
});

test.each([
  "live",
  "expired",
] as const)("descriptor fence checks %s preparation after SQLite write admission", async (preparation) => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, false);
  database.sqlite.exec(`UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL,
    configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native')`);
  const store = repositories.computeEnvironments;
  const f = fixture({ options: controllerCallbacks(repositories) });
  const execution = new AbortController();
  try {
    await f.manager.poll();
    await until(() => store.get("remote")?.status === "ready");
    const input = computeInput(await evidence(), execution.signal);
    const transport = f.transports[0]!;
    const frameCount = transport.messages.length;
    const initialTime = Date.now();
    const fenceTime = initialTime + 90_000;
    const preparationExpiry = new Date(fenceTime + (preparation === "live" ? 1 : 0)).toISOString();
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at=? WHERE id='job'").run(preparationExpiry);
    const clock = spyOn(Date, "now").mockReturnValue(initialTime);
    const transaction = database.transaction.bind(database);
    let committed = false;
    const admission = spyOn(database, "transaction").mockImplementationOnce(<T>(operation: () => T): T => {
      const result = transaction(() => {
        // Deterministically advance from the preflight time to the time the
        // transaction body actually gains write authority.
        clock.mockReturnValue(fenceTime);
        const value = operation();
        expect(transport.messages).toHaveLength(frameCount);
        return value;
      });
      committed = true;
      return result;
    });
    const executionTimeoutMs = 30_000;
    let publishedDeadline: number | undefined;
    const settled = f.manager
      .execute({
        ...input,
        executionTimeoutMs,
        onPreparationDispatched: (deadlineMs) => {
          expect(committed).toBeTrue();
          publishedDeadline = Date.now() + deadlineMs;
        },
      })
      .catch((error: unknown) => error);
    try {
      if (preparation === "expired") {
        expect(await settled).toMatchObject({ reason: "descriptor_fence_lost" });
        expect(publishedDeadline).toBeUndefined();
        expect(transport.messages).toHaveLength(frameCount);
        expect(store.listReservations("remote")[0]).toMatchObject({ state: "RESERVED", descriptorDigest: null });
        expect(database.sqlite.query("SELECT lease_expires_at FROM review_jobs WHERE id='job'").get()).toEqual({
          lease_expires_at: preparationExpiry,
        });
        return;
      }
      await Promise.race([settled, until(() => transport.messages.some((frame) => frame.type === "direct_prepare"))]);
      const inventory = transport.messages.find((frame) => frame.type === "direct_prepare");
      expect(publishedDeadline).toBe(fenceTime + 16 * 60_000);
      expect(Math.abs(inventory!.descriptor.deadlineMs + 60_000 - publishedDeadline!)).toBeLessThan(100);
      expect(inventory?.descriptorDigest).toBe(reviewAttemptDescriptorDigest(inventory!.descriptor));
      expect(store.listReservations("remote")[0]).toMatchObject({
        state: "DISPATCHING",
        descriptorDigest: inventory?.descriptorDigest,
        updatedAt: new Date(fenceTime).toISOString(),
      });
      expect(database.sqlite.query("SELECT lease_expires_at FROM review_jobs WHERE id='job'").get()).toEqual({
        lease_expires_at: new Date(fenceTime + DEFAULT_LEASE_MS).toISOString(),
      });
    } finally {
      admission.mockRestore();
      clock.mockRestore();
      execution.abort();
      await settled;
    }
  } finally {
    await f.manager.stop();
    database.close();
  }
});

function retainedAttemptCount(manager: ComputeSessionManager): number {
  // Deliberate instrumentation: payload lifetime is otherwise invisible once a promise settles.
  return (manager as unknown as { attempts: ReadonlyMap<string, unknown> }).attempts.size;
}

for (const settlement of ["negative", "cancel", "deadline"] as const) {
  test(`many settled ${settlement} attempts retire payloads without releasing physical occupancy`, async () => {
    const f = fixture({
      options: { livenessTimeoutMs: 10_000 },
      onMessage: (message, transport) => {
        if (message.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
        if (message.type === "direct_prepare")
          transport.emit({
            version: 1,
            type: "direct_ready",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
          });
        if (message.type === "direct_start")
          transport.emit({
            version: 1,
            type: "start_ack",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
            state: "running",
          });
      },
    });
    await f.manager.poll();
    await until(() => f.registry.environment.status === "ready");
    const source = await evidence();
    for (let index = 0; index < 16; index++) {
      const attemptId = `${settlement}-${index}`;
      f.registry.reserve(attemptId);
      const abort = new AbortController();
      const input = {
        ...computeInput(source, abort.signal),
        attemptId,
        readonlyContext: `Large admitted context ${index}: ${"x".repeat(32_768)}`,
      };
      const completion = f.manager.execute(input);
      void completion.catch(() => {});
      await until(() => f.registry.reservations[index]!.state === "RUNNING");
      const reservation = f.registry.reservations[index]!;
      const transport = f.transports[0]!;
      if (settlement === "negative") {
        const negative = {
          category: "analysis_process_failed" as const,
          analysis: null,
          diagnostic: "",
          sourceDigest: null,
          synthesisDigest: null,
        };
        const message: Extract<ReviewAgentMessage, { type: "result" }> = {
          version: 1,
          type: "result",
          attemptId,
          descriptorDigest: reservation.descriptorDigest!,
          agentIncarnation: "incarnation",
          result: negative,
          resultDigest: reviewAgentResultDigest(negative),
        };
        transport.emit(message);
        expect((await completion).kind).toBe("analysis_process_failed");
        await until(() =>
          transport.messages.some((frame) => frame.type === "result_ack" && frame.attemptId === attemptId),
        );
        // The retired task is not needed to ACK an exact result replay.
        transport.emit(message);
        await until(
          () =>
            transport.messages.filter((frame) => frame.type === "result_ack" && frame.attemptId === attemptId)
              .length === 2,
        );
      } else {
        if (settlement === "cancel") abort.abort();
        else {
          // Advance just this admitted deadline without changing the host clock.
          const { attempts } = f.manager as unknown as {
            attempts: Map<string, { descriptor: { deadlineMs: number } }>;
          };
          attempts.get(attemptId)!.descriptor.deadlineMs = Date.now() - 1;
          await f.manager.poll();
        }
        await expect(completion).rejects.toThrow(settlement === "cancel" ? "cancelled" : "deadline expired");
        if (settlement === "cancel")
          await expect(f.manager.execute({ ...input, signal: new AbortController().signal })).rejects.toThrow(
            "already cancelled or drained",
          );
        await until(() => transport.messages.some((frame) => frame.type === "cancel" && frame.attemptId === attemptId));
      }
      expect(f.registry.reservations[index]!.state).toBe(settlement === "negative" ? "RUNNING" : "CANCELLING");
      // Leave half unresolved to prove payload retirement is not drain authority.
      if (index % 2 === 0) {
        transport.emit({
          version: 1,
          type: "cancel_ack",
          attemptId,
          descriptorDigest: reservation.descriptorDigest!,
          state: "drained",
        });
        await until(() => f.registry.reservations[index]!.state === "RELEASED");
      }
    }
    expect(f.registry.reservations.filter((row) => row.state === "RELEASED")).toHaveLength(8);
    expect(f.registry.reservations.filter((row) => row.state !== "RELEASED")).toHaveLength(8);
    expect(f.registry.negatives.size).toBe(settlement === "negative" ? 16 : 0);
    expect(retainedAttemptCount(f.manager)).toBe(0);
    await f.manager.poll();
    expect(retainedAttemptCount(f.manager)).toBe(0);
  });
}

for (const settlement of ["cancel", "deadline"] as const) {
  test(`retired ${settlement} attempts resend cancellation after reconnect despite a still-live claim`, async () => {
    let contextLosses = 0;
    const f = await runningAttempt({
      cancelUnrestoredAttempt: () => {
        contextLosses++;
        return true;
      },
    });
    if (settlement === "cancel") f.abort.abort();
    else {
      // Advance just this admitted deadline without changing the host clock.
      const task = (
        f.manager as unknown as { attempts: Map<string, { descriptor: { deadlineMs: number } }> }
      ).attempts.get("attempt")!;
      task.descriptor.deadlineMs = Date.now() - 1;
      await f.manager.poll();
    }
    await expect(f.completion).rejects.toThrow();
    expect(retainedAttemptCount(f.manager)).toBe(0);
    await f.transports[0]!.close();
    await until(() => f.registry.environment.status === "offline");
    await Bun.sleep(3);
    await f.manager.poll();
    await until(() => f.transports.length === 2 && f.transports[1]!.messages.some((frame) => frame.type === "cancel"));
    expect(f.registry.reservations[0]!.state).toBe("CANCELLING");
    expect(contextLosses).toBe(0);
    expect(
      f.transports[1]!.messages.some((frame) => frame.type === "direct_start" || frame.type === "direct_prepare"),
    ).toBe(false);
    const digest = f.registry.reservations[0]!.descriptorDigest!;
    f.transports[1]!.emit({
      version: 1,
      type: "heartbeat",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      supervisorSequence: 1,
      authorizationRemainingMs: 1_000,
    });
    await Bun.sleep(5);
    expect(f.heartbeats).toEqual([]);
    expect(f.transports[1]!.messages.some((frame) => frame.type === "authorize")).toBe(false);
    f.transports[1]!.emit({
      version: 1,
      type: "cancel_ack",
      attemptId: "attempt",
      descriptorDigest: digest,
      state: "drained",
    });
    await until(() => f.registry.reservations[0]!.state === "RELEASED");
  });
}

test("custody frame is durably indexed before fast checkout block resolution and negative ACK", async () => {
  const database = new ParangDatabase(":memory:");
  const custody = new RemoteWorktreeCustody(database);
  let f: Awaited<ReturnType<typeof runningAttempt>> | undefined;
  try {
    f = await runningAttempt({
      custody,
      recordNegativeResult: (receipt) => {
        expect(custody.listHeld("remote")).toMatchObject([
          { attemptId: "attempt", claimToken: "attempt", descriptorDigest: receipt.descriptorDigest },
        ]);
        return f!.registry.recordNegative(receipt);
      },
    });
    const reservation = f.registry.reservations[0]!;
    const now = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO repositories
        (id,provider,external_id,owner,name,default_branch,created_at,updated_at)
        VALUES ('repo','github','owner/repo','owner','repo','main',?,?)`)
      .run(now, now);
    database.sqlite
      .query(`INSERT INTO compute_environments
        (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
        VALUES ('remote','Remote','ssh',1,3,0,2,?,?,?)`)
      .run(JSON.stringify(reservation.configuration.connection), now, now);
    database.sqlite
      .query(`INSERT INTO review_jobs
        (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at)
        VALUES ('job','repo',1,?,?,?,'CANCELLED',?)`)
      .run("a".repeat(40), "b".repeat(40), policyDigest, now);
    database.sqlite
      .query(`INSERT INTO compute_environment_reservations
        (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,agent_incarnation,
        descriptor_digest,reserved_at,updated_at)
        VALUES ('attempt','job','remote',2,?,'RUNNING','agent','incarnation',?,?,?)`)
      .run(JSON.stringify(reservation.configuration), reservation.descriptorDigest!, now, now);
    const message: Extract<ReviewAgentMessage, { type: "worktree_custody" }> = {
      version: 1,
      type: "worktree_custody",
      environmentId: "remote",
      agentIncarnation: "incarnation",
      attemptId: "attempt",
      descriptorDigest: reservation.descriptorDigest!,
      markerDigest: "c".repeat(64),
      workspaceRoot: "/authenticated-host/workspaces",
      checkoutName: "attempt",
      custodyDisposition: "normal_success",
      drained: false,
    };
    // Wrong-incarnation custody cannot stand in for the actual host frame.
    f.transports[0]!.emit({ ...message, agentIncarnation: "stale-incarnation" });
    await Bun.sleep(5);
    expect(custody.listHeld()).toEqual([]);
    f.transports[0]!.emit(message);
    f.emit({
      category: "checkout_policy_blocked",
      analysis: null,
      diagnostic: JSON.stringify(checkoutBlock),
      sourceDigest: null,
      synthesisDigest: null,
    });
    expect(await f.completion).toEqual({ kind: "checkout_policy_blocked", checkoutPolicyBlock: checkoutBlock });
    expect(custody.listHeld("remote")).toMatchObject([
      { workspaceRoot: message.workspaceRoot, checkoutName: message.checkoutName, markerDigest: message.markerDigest },
    ]);
    await until(() => f!.transports[0]!.messages.some((frame) => frame.type === "result_ack"));
    expect(custody.listHeld("remote")).toMatchObject([{ state: "HELD" }]);
    expect(f.transports[0]!.messages.some((frame) => frame.type === "worktree_release")).toBeFalse();
  } finally {
    await f?.manager.stop();
    database.close();
  }
});

for (const category of [
  "checkout_policy_blocked",
  "pr_checkout_rejected",
  "analysis_process_failed",
  "environment_fault",
] as const) {
  test(`negative ${category} persists before exact ACK without accepting or draining`, async () => {
    const f = await runningAttempt();
    const negative = {
      category,
      analysis: null,
      diagnostic: category === "checkout_policy_blocked" ? JSON.stringify(checkoutBlock) : "secret=do-not-retain",
      sourceDigest: null,
      synthesisDigest: null,
    };
    f.emit(negative);
    const outcome = await f.completion;
    if (outcome.kind === "analysis_completed") throw new Error("Negative result was returned as success");
    expect(outcome.kind).toBe(category);
    expect(f.registry.negatives.get("attempt")?.outcome).toEqual(outcome);
    expect(JSON.stringify(f.registry.negatives.get("attempt"))).not.toContain("secret=do-not-retain");
    if (category === "checkout_policy_blocked")
      expect(outcome).toEqual({ kind: category, checkoutPolicyBlock: checkoutBlock });
    await until(() => f.transports[0]!.messages.some((message) => message.type === "result_ack"));
    expect(f.transports[0]!.messages.filter((message) => message.type === "result_ack")).toEqual([
      {
        version: 1,
        type: "result_ack",
        attemptId: "attempt",
        descriptorDigest: f.registry.reservations[0]!.descriptorDigest!,
        resultDigest: reviewAgentResultDigest(negative),
      },
    ]);
    expect(f.registry.accepted.size).toBe(0);
    if (category === "environment_fault") {
      expect(f.registry.environment.status).toBe("blocked");
      expect(f.registry.environment.onlineLanes).toBe(0);
      expect(f.registry.reservations[0]!.state).toBe("RUNNING");
      await f.manager.poll();
      expect(f.transports).toHaveLength(1);
    } else {
      expect(f.registry.environment.status).toBe("ready");
      expect(f.registry.reservations[0]!.state).toBe("RUNNING");
    }
    expect(f.heartbeats).toEqual([]);
    expect(f.transports[0]!.messages.some((message) => message.type === "worktree_release")).toBe(false);
    await expect(
      f.manager.acknowledge({
        attemptId: "attempt",
        environmentId: "remote",
        agentIncarnation: "incarnation",
        descriptorDigest: f.registry.reservations[0]!.descriptorDigest!,
        resultDigest: reviewAgentResultDigest(negative),
      }),
    ).rejects.toThrow("durable accepted receipt");
  });
}

test("environment fault blocks new placement without interrupting a running sibling", async () => {
  const siblingId = "sibling";
  let sshAvailable = true;
  const prerequisite = new ComputeSshPrerequisiteError("/usr/bin/ssh", new Error("private details"));
  const f = await runningAttempt(
    {
      livenessTimeoutMs: 30_000,
      resolveEndpoint: async (endpoint) => {
        if (!sshAvailable) throw prerequisite;
        return endpoint;
      },
    },
    true,
    (message, transport) => {
      if (message.type !== "direct_start" || message.descriptor.attemptId !== siblingId) return false;
      transport.emit({
        version: 1,
        type: "start_ack",
        attemptId: siblingId,
        descriptorDigest: message.descriptorDigest,
        state: "running",
      });
      return true;
    },
  );
  const transport = f.transports[0]!;
  const input = computeInput(await evidence());
  f.registry.reserve(siblingId);
  const sibling = f.manager.execute({
    ...input,
    attemptId: siblingId,
  });
  void sibling.catch(() => {});
  await until(() => f.registry.reservations[1]!.state === "RUNNING");

  f.emit({ category: "environment_fault", analysis: null, diagnostic: "", sourceDigest: null, synthesisDigest: null });
  expect((await f.completion).kind).toBe("environment_fault");
  await until(() => f.registry.environment.status === "blocked");
  expect(transport.ended).toBe(false);
  expect(f.registry.reservations[1]!.state).toBe("RUNNING");

  await f.manager.poll();
  expect(f.registry.environment.onlineLanes).toBe(0);
  f.registry.reserve("new-attempt");
  const newAttempt = { ...input, attemptId: "new-attempt" };
  await expect(f.manager.execute(newAttempt)).rejects.toThrow(
    "No reconciled compatible session for this remote assignment",
  );
  expect(transport.messages.filter((message) => message.type === "direct_start")).toHaveLength(2);

  f.registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 1,
    kind: "test",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => f.registry.probes.length === 0);
  expect(f.registry.environment.status).toBe("blocked");
  expect(transport.ended).toBe(false);
  const heartbeat = {
    version: 1 as const,
    type: "heartbeat" as const,
    attemptId: siblingId,
    descriptorDigest: f.registry.reservations[1]!.descriptorDigest!,
    agentIncarnation: "incarnation",
    supervisorSequence: 1,
    authorizationRemainingMs: 1000,
  };
  transport.emit({ ...heartbeat, agentIncarnation: "replacement-incarnation" });
  transport.emit(heartbeat);
  await until(() => transport.messages.some((message) => message.type === "authorize"));
  expect(f.heartbeats).toEqual([siblingId]);
  expect(transport.messages.filter((message) => message.type === "authorize")).toEqual([
    expect.objectContaining({ attemptId: siblingId, agentIncarnation: "incarnation" }),
  ]);
  await transport.close();
  await until(() => f.registry.reservations[1]!.state === "UNRESOLVED");
  sshAvailable = false;
  await Bun.sleep(3);
  await f.manager.poll();
  await until(() => f.registry.observations.at(-1)?.diagnostic === prerequisite.message);
  sshAvailable = true;
  f.registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 2,
    kind: "retry",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => f.registry.probes.length === 0);
  expect(f.registry.reservations[1]!.state).toBe("RUNNING");
  await until(() => f.registry.environment.status === "blocked");
  expect(f.registry.environment.onlineLanes).toBe(0);
  await expect(f.manager.execute(newAttempt)).rejects.toThrow(
    "No reconciled compatible session for this remote assignment",
  );
  expect(f.transports).toHaveLength(2);
  f.transports[1]!.emit({
    version: 1,
    type: "result",
    attemptId: siblingId,
    descriptorDigest: heartbeat.descriptorDigest,
    agentIncarnation: heartbeat.agentIncarnation,
    result,
    resultDigest: reviewAgentResultDigest(result),
  });
  expect((await sibling).kind).toBe("analysis_completed");
});

test("only a compatible fresh operator probe recovers fault-quarantined admission", async () => {
  const f = await runningAttempt({ livenessTimeoutMs: 30_000 });
  f.emit({ category: "environment_fault", analysis: null, diagnostic: "", sourceDigest: null, synthesisDigest: null });
  expect((await f.completion).kind).toBe("environment_fault");
  await until(() => f.transports[0]!.messages.some((message) => message.type === "result_ack"));
  expect(f.transports[0]!.ended).toBe(false);

  const probe = (generation: number) =>
    f.registry.probes.push({
      environmentId: "remote",
      configurationRevision: 2,
      generation,
      kind: "test",
      requestedAt: new Date().toISOString(),
    });
  f.agentHello.agentId = "replacement-agent";
  probe(1);
  await f.manager.poll();
  await until(() => f.registry.probes.length === 0);
  expect(f.transports[0]!.ended).toBe(true);
  expect(f.transports).toHaveLength(2);
  expect(f.registry.environment.status).toBe("blocked");
  expect(f.registry.environment.onlineLanes).toBe(0);
  expect(f.transports[1]!.messages.map((message) => message.type)).toEqual(["reconcile"]);

  f.agentHello.agentId = "agent";
  probe(2);
  await f.manager.poll();
  await until(() => f.registry.probes.length === 0);
  expect(f.transports[1]!.ended).toBe(true);
  expect(f.transports).toHaveLength(3);
  expect(f.registry.environment.status).toBe("ready");
  expect(f.registry.environment.onlineLanes).toBe(3);
});

test.each([
  "success",
  "failure",
] as const)("a genuine environment-fault quarantine revalidates automatically after a healthy reconnect: %s", async (outcome) => {
  let initialTransport: TransportFixture | undefined;
  let reconnectReconcileSeen = false;
  let reconnectedReconciles = 0;
  let revalidationRequests = 0;
  let revalidationTransport: TransportFixture | undefined;
  const f = await runningAttempt({ livenessTimeoutMs: 300_000 }, true, (message, transport) => {
    if (message.type !== "reconcile") return false;
    if (initialTransport === undefined) initialTransport = transport;
    if (transport === initialTransport) return false;
    reconnectedReconciles++;
    if (outcome === "success" || !reconnectReconcileSeen) {
      reconnectReconcileSeen = true;
      return false;
    }
    revalidationRequests++;
    revalidationTransport ??= transport;
    return true;
  });
  const realNow = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  try {
    f.emit({
      category: "environment_fault",
      analysis: null,
      diagnostic: "",
      sourceDigest: null,
      synthesisDigest: null,
    });
    expect((await f.completion).kind).toBe("environment_fault");
    await until(() => f.registry.environment.status === "blocked");
    const observationsBeforeReconnect = f.registry.observations.length;
    expect(f.registry.probes).toHaveLength(0);
    await f.transports[0]!.close();
    await until(() => f.registry.observations.length > observationsBeforeReconnect);
    if (outcome === "success") {
      const pollUntil = async (condition: () => boolean) => {
        for (let attempt = 0; attempt < 10 && !condition(); attempt++) {
          offset += 10_000;
          await Bun.sleep(2);
          await f.manager.poll();
        }
        expect(condition()).toBeTrue();
      };
      await pollUntil(() => f.registry.environment.status === "ready");
      expect(f.transports.length).toBeGreaterThanOrEqual(2);
      expect(f.registry.probes).toHaveLength(0);
      expect(f.registry.environment.onlineLanes).toBe(3);
      expect(
        f.registry.observations.slice(observationsBeforeReconnect).some((item) => item.status === "ready"),
      ).toBeTrue();
    } else {
      // Allow the healthy reconnect's journal reconciliation, then wait for the
      // separate automatic capability revalidation request on that connection.
      // Keep the clock below the ordinary periodic reconcile cadence.
      offset = 1_000;
      const pollUntil = async (condition: () => boolean) => {
        for (let attempt = 0; attempt < 10 && !condition(); attempt++) {
          await Bun.sleep(2);
          await f.manager.poll();
        }
        expect(condition()).toBeTrue();
      };
      await pollUntil(() => revalidationRequests >= 1);
      expect(revalidationRequests).toBe(1);
      expect(reconnectedReconciles).toBe(2);
      const transport = revalidationTransport!;
      expect(f.transports.length).toBeGreaterThanOrEqual(2);
      const transportsAtRevalidation = f.transports.length;
      // A pending revalidation response must not spawn duplicate requests on
      // repeated polls of the same connection.
      for (let attempt = 0; attempt < 3; attempt++) {
        await Bun.sleep(2);
        await f.manager.poll();
      }
      expect(revalidationRequests).toBe(1);
      expect(reconnectedReconciles).toBe(2);
      expect(f.transports.length).toBe(transportsAtRevalidation);
      const observationsBeforeFailure = f.registry.observations.length;
      transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
      await until(() => f.registry.observations.length > observationsBeforeFailure);
      await until(() =>
        f.registry.observations
          .slice(observationsBeforeReconnect)
          .some((item) => item.status === "blocked" && Boolean(item.diagnostic)),
      );
      const afterReconnect = f.registry.observations.slice(observationsBeforeReconnect);
      expect(f.transports.length).toBeGreaterThanOrEqual(2);
      expect(f.registry.environment.status).toBe("blocked");
      expect(f.registry.environment.onlineLanes).toBe(0);
      expect(afterReconnect.some((item) => item.status === "ready")).toBeFalse();
      expect(afterReconnect.at(-1)?.diagnostic).toBeTruthy();
      expect(revalidationRequests).toBe(1);
      expect(reconnectedReconciles).toBe(2);
    }
  } finally {
    f.abort.abort();
    await f.manager.stop();
    clock.mockRestore();
  }
});

test("automatic environment-fault revalidation retries with bounded backoff and clears only on a successful response", async () => {
  const reconciles = new Map<TransportFixture, number>();
  let initialTransport: TransportFixture | undefined;
  let validationRequests = 0;
  let pendingValidation:
    | {
        transport: TransportFixture;
        attempts: Extract<ReviewAgentMessage, { type: "reconcile" }>["attempts"];
      }
    | undefined;
  const f = await runningAttempt({ livenessTimeoutMs: 300_000 }, true, (message, transport) => {
    if (message.type !== "reconcile") return false;
    if (initialTransport === undefined) initialTransport = transport;
    if (transport === initialTransport) return false;
    const count = (reconciles.get(transport) ?? 0) + 1;
    reconciles.set(transport, count);
    if (count === 1) return false;
    validationRequests++;
    pendingValidation = { transport, attempts: message.attempts };
    return true;
  });
  const realNow = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  try {
    f.emit({
      category: "environment_fault",
      analysis: null,
      diagnostic: "",
      sourceDigest: null,
      synthesisDigest: null,
    });
    expect((await f.completion).kind).toBe("environment_fault");
    await until(() => f.registry.environment.status === "blocked");
    await f.transports[0]!.close();
    offset = 1_000;
    const pollUntil = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 20 && !condition(); attempt++) {
        await Bun.sleep(2);
        await f.manager.poll();
      }
      expect(condition()).toBeTrue();
    };
    await pollUntil(() => validationRequests === 1);
    const first = pendingValidation!;
    expect(first.attempts).toHaveLength(1);
    // An incomplete validation response keeps the quarantine and starts backoff.
    first.transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    await until(
      () =>
        f.registry.observations.at(-1)?.status === "blocked" &&
        f.registry.observations.at(-1)?.diagnostic === "Executor capability revalidation failed",
    );
    expect(f.registry.environment.status).toBe("blocked");
    expect(f.registry.environment.onlineLanes).toBe(0);
    // A reconnect succeeds ordinarily, but the bounded retry cannot run before backoff.
    await pollUntil(() => f.transports.length >= 3);
    const reconnected = f.transports.at(-1)!;
    await pollUntil(() => (reconciles.get(reconnected) ?? 0) >= 1);
    expect(validationRequests).toBe(1);
    await Bun.sleep(2);
    await f.manager.poll();
    expect(validationRequests).toBe(1);
    expect(f.registry.environment.status).toBe("blocked");
    // Advancing past backoff issues exactly one new validation request.
    offset = 4_000;
    await pollUntil(() => validationRequests === 2);
    const second = pendingValidation!;
    expect(second.transport).toBe(reconnected);
    expect(second.attempts).toHaveLength(1);
    await Bun.sleep(2);
    await f.manager.poll();
    expect(validationRequests).toBe(2);
    // Only a successful validation response clears the quarantine.
    second.transport.emit({
      version: 1,
      type: "reconcile_ack",
      attempts: second.attempts.map((attempt) => ({ ...attempt, state: "running" as const, resultDigest: null })),
    });
    await until(() => f.registry.environment.status === "ready");
    expect(f.registry.environment.onlineLanes).toBe(3);
  } finally {
    f.abort.abort();
    await f.manager.stop();
    clock.mockRestore();
  }
});

test("a manual probe clears environment-fault quarantine immediately during automatic revalidation backoff", async () => {
  const reconciles = new Map<TransportFixture, number>();
  let initialTransport: TransportFixture | undefined;
  let validationRequests = 0;
  let pendingTransport: TransportFixture | undefined;
  const f = await runningAttempt({ livenessTimeoutMs: 300_000 }, true, (message, transport) => {
    if (message.type !== "reconcile") return false;
    if (initialTransport === undefined) initialTransport = transport;
    if (transport === initialTransport) return false;
    const count = (reconciles.get(transport) ?? 0) + 1;
    reconciles.set(transport, count);
    if (count === 1) return false;
    validationRequests++;
    pendingTransport = transport;
    return true;
  });
  const realNow = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  try {
    f.emit({
      category: "environment_fault",
      analysis: null,
      diagnostic: "",
      sourceDigest: null,
      synthesisDigest: null,
    });
    expect((await f.completion).kind).toBe("environment_fault");
    await until(() => f.registry.environment.status === "blocked");
    await f.transports[0]!.close();
    offset = 1_000;
    const pollUntil = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 20 && !condition(); attempt++) {
        await Bun.sleep(2);
        await f.manager.poll();
      }
      expect(condition()).toBeTrue();
    };
    await pollUntil(() => validationRequests === 1);
    pendingTransport!.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    await until(() => f.registry.observations.at(-1)?.diagnostic === "Executor capability revalidation failed");
    await pollUntil(() => f.transports.length >= 3);
    const reconnected = f.transports.at(-1)!;
    await pollUntil(() => (reconciles.get(reconnected) ?? 0) >= 1);
    for (let attempt = 0; attempt < 5; attempt++) {
      await Bun.sleep(2);
      await f.manager.poll();
    }
    expect(validationRequests).toBe(1);
    // The operator probe preempts the pending automatic backoff immediately.
    f.registry.probes.push({
      environmentId: "remote",
      configurationRevision: 2,
      generation: 1,
      kind: "retry",
      requestedAt: new Date().toISOString(),
    });
    await f.manager.poll();
    await until(() => f.registry.probes.length === 0);
    await until(() => f.registry.environment.status === "ready");
    expect(f.registry.environment.onlineLanes).toBe(3);
    expect(f.transports.length).toBeGreaterThanOrEqual(4);
    expect(validationRequests).toBe(1);
  } finally {
    f.abort.abort();
    await f.manager.stop();
    clock.mockRestore();
  }
});

test("#444-quarantine automatic revalidation verifies resident readiness, keeps quarantine on rejection, and bounds retries", async () => {
  let allowVerification = false;
  let verificationCalls = 0;
  const verified: {
    environment: ComputeEnvironment;
    hello: Extract<ReviewAgentMessage, { type: "hello" }>;
    signal: AbortSignal;
  }[] = [];
  const verifyResidentReadiness = async (
    environment: ComputeEnvironment,
    residentHello: Extract<ReviewAgentMessage, { type: "hello" }>,
    signal: AbortSignal,
  ) => {
    verificationCalls++;
    verified.push({ environment, hello: residentHello, signal });
    if (!allowVerification) throw new Error("Resident readiness is still faulted");
  };
  const options = { livenessTimeoutMs: 300_000, verifyResidentReadiness };
  const f = await runningAttempt(options);
  const realNow = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  const pollUntil = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
      await Bun.sleep(2);
      await f.manager.poll();
    }
    expect(condition()).toBeTrue();
  };
  const settlePolls = async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await Bun.sleep(2);
      await f.manager.poll();
    }
  };
  const expectBlocked = async () => {
    await until(
      () => f.registry.environment.status === "blocked" && f.registry.observations.at(-1)?.status === "blocked",
    );
    expect(f.registry.environment.onlineLanes).toBe(0);
    expect(f.registry.readQuarantineState()).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });
  };
  try {
    f.emit({
      category: "environment_fault",
      analysis: null,
      diagnostic: "",
      sourceDigest: null,
      synthesisDigest: null,
    });
    expect((await f.completion).kind).toBe("environment_fault");
    await until(() => f.registry.environment.status === "blocked");
    await f.transports[0]!.close();
    offset = 1_000;
    await pollUntil(() => verificationCalls === 1);
    await expectBlocked();
    expect(verified[0]!.environment.id).toBe("remote");
    expect(verified[0]!.hello.agentId).toBe("agent");
    expect(verified[0]!.hello.agentIncarnation).toBe("incarnation");
    expect(verified[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(verified[0]!.signal.aborted).toBeFalse();

    // A rejected readiness check starts the bounded backoff instead of retrying on every poll.
    await settlePolls();
    expect(verificationCalls).toBe(1);

    offset += 1_000;
    await pollUntil(() => verificationCalls === 2);
    await expectBlocked();

    // The second failure backs off for 2s; 1.5s is not enough.
    offset += 1_500;
    await settlePolls();
    expect(verificationCalls).toBe(2);
    offset += 1_000;
    await pollUntil(() => verificationCalls === 3);
    await expectBlocked();

    // Continue through the exponential schedule up to the 60s cap.
    for (const delayMs of [4_000, 8_000, 16_000, 32_000, 60_000]) {
      offset += delayMs;
      const nextCalls = verificationCalls + 1;
      await pollUntil(() => verificationCalls === nextCalls);
      await expectBlocked();
    }
    expect(verificationCalls).toBe(8);

    // The capped delay is 60s: 59s cannot retry, crossing 60s retries once and only
    // an accepted readiness check clears the quarantine.
    offset += 59_000;
    await settlePolls();
    expect(verificationCalls).toBe(8);
    expect(f.registry.environment.status).toBe("blocked");
    offset += 2_000;
    allowVerification = true;
    await pollUntil(() => verificationCalls === 9);
    await until(() => f.registry.environment.status === "ready");
    expect(f.registry.environment.onlineLanes).toBe(3);
    expect(verificationCalls).toBe(9);
  } finally {
    f.abort.abort();
    await f.manager.stop();
    clock.mockRestore();
  }
});

test("#444-quarantine explicit probe keeps quarantine until resident readiness verification succeeds", async () => {
  let allowVerification = false;
  let verificationCalls = 0;
  const verified: {
    environment: ComputeEnvironment;
    hello: Extract<ReviewAgentMessage, { type: "hello" }>;
    signal: AbortSignal;
  }[] = [];
  const verifyResidentReadiness = async (
    environment: ComputeEnvironment,
    residentHello: Extract<ReviewAgentMessage, { type: "hello" }>,
    signal: AbortSignal,
  ) => {
    verificationCalls++;
    verified.push({ environment, hello: residentHello, signal });
    if (!allowVerification) throw new Error("Resident readiness is still faulted");
  };
  const options = { livenessTimeoutMs: 30_000, verifyResidentReadiness };
  const f = await runningAttempt(options);
  const pollUntil = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
      await Bun.sleep(2);
      await f.manager.poll();
    }
    expect(condition()).toBeTrue();
  };
  const probe = (generation: number) =>
    f.registry.probes.push({
      environmentId: "remote",
      configurationRevision: 2,
      generation,
      kind: "retry",
      requestedAt: new Date().toISOString(),
    });
  try {
    f.emit({
      category: "environment_fault",
      analysis: null,
      diagnostic: "",
      sourceDigest: null,
      synthesisDigest: null,
    });
    expect((await f.completion).kind).toBe("environment_fault");
    await until(() => f.registry.environment.status === "blocked");
    expect(verificationCalls).toBe(0);

    probe(1);
    await pollUntil(() => f.registry.probes.length === 0 && verificationCalls === 1);
    await until(
      () => f.registry.environment.status === "blocked" && f.registry.observations.at(-1)?.status === "blocked",
    );
    expect(verificationCalls).toBe(1);
    expect(verified[0]!.environment.id).toBe("remote");
    expect(verified[0]!.hello.agentId).toBe("agent");
    expect(verified[0]!.hello.agentIncarnation).toBe("incarnation");
    expect(verified[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(verified[0]!.signal.aborted).toBeFalse();
    expect(f.registry.environment.onlineLanes).toBe(0);
    expect(f.registry.readQuarantineState()).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });

    // A rejected probe does not schedule a retry or clear the quarantine.
    await Bun.sleep(2);
    await f.manager.poll();
    expect(verificationCalls).toBe(1);
    expect(f.registry.environment.status).toBe("blocked");

    allowVerification = true;
    probe(2);
    await pollUntil(() => f.registry.probes.length === 0 && verificationCalls === 2);
    await until(() => f.registry.environment.status === "ready");
    expect(f.registry.environment.onlineLanes).toBe(3);
    expect(verificationCalls).toBe(2);
  } finally {
    f.abort.abort();
    await f.manager.stop();
  }
});

test("#439 a coordinator restart on the same environment revision and agent keeps environment-fault quarantine through ordinary reconciliation until separate automatic revalidation", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, false, "agent", true);
  const store = repositories.computeEnvironments;
  const digests = new Map<string, string>();
  const reconciles = new Map<TransportFixture, number>();
  let heldValidation:
    | {
        transport: TransportFixture;
        attempts: Extract<ReviewAgentMessage, { type: "reconcile" }>["attempts"];
      }
    | undefined;
  let holdValidation = false;
  const onMessage = (message: ReviewAgentMessage, transport: TransportFixture) => {
    if (message.type === "reconcile") {
      const count = (reconciles.get(transport) ?? 0) + 1;
      reconciles.set(transport, count);
      if (holdValidation && count >= 2) {
        heldValidation = { transport, attempts: message.attempts };
        return;
      }
      transport.emit({
        version: 1,
        type: "reconcile_ack",
        attempts: message.attempts.map((item) => ({
          ...item,
          state: "running" as const,
          resultDigest: null,
        })),
      });
    }
    if (message.type === "direct_prepare")
      transport.emit({
        version: 1,
        type: "direct_ready",
        attemptId: message.descriptor.attemptId,
        descriptorDigest: message.descriptorDigest,
      });
    if (message.type === "direct_start") {
      digests.set(message.descriptor.attemptId, message.descriptorDigest);
      transport.emit({
        version: 1,
        type: "start_ack",
        attemptId: message.descriptor.attemptId,
        descriptorDigest: message.descriptorDigest,
        state: "running",
      });
    }
  };
  const first = fixture({
    options: { ...controllerCallbacks(repositories), livenessTimeoutMs: 30_000 },
    onMessage,
  });
  const restarted = fixture({
    options: { ...controllerCallbacks(repositories), livenessTimeoutMs: 30_000 },
    onMessage,
  });
  try {
    await first.manager.poll();
    await until(() => store.get("remote")?.status === "ready");
    expect(
      store.reserve({ jobId: "job", claimToken: "attempt", environmentId: "remote", configurationRevision: 2 }),
    ).toBeTrue();
    const firstCompletion = first.manager.execute(computeInput(await evidence()));
    await until(
      () =>
        digests.has("attempt") &&
        store.listReservations("remote").find((row) => row.claimToken === "attempt")?.state === "RUNNING",
    );
    const digest = digests.get("attempt")!;
    const fault = {
      category: "environment_fault" as const,
      analysis: null,
      diagnostic: "",
      sourceDigest: null,
      synthesisDigest: null,
    };
    first.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result: fault,
      resultDigest: reviewAgentResultDigest(fault),
    });
    expect(await firstCompletion).toEqual({
      kind: "environment_fault",
      reason: "Remote executor reported an environment fault",
    });
    await until(() => store.get("remote")?.status === "blocked");
    expect(store.get("remote")).toMatchObject({ status: "blocked", onlineLanes: 0, availableLanes: 0 });
    expect(store.pendingProbes()).toHaveLength(0);
    expect(repositories.readNegativeComputeResult("attempt")).toMatchObject({
      claimToken: "attempt",
      descriptorDigest: digest,
      outcome: { kind: "environment_fault", reason: "Remote executor reported an environment fault" },
    });

    // A new coordinator sees the same environment revision and agent, with no
    // probe requested. Its first ordinary reconciliation cannot clear the fault.
    await restarted.manager.poll();
    await until(
      () =>
        restarted.transports[0]?.messages.some((message) => message.type === "reconcile") === true &&
        store.get("remote")?.status !== "reconciling",
    );
    expect(restarted.transports).toHaveLength(1);
    expect(store.pendingProbes()).toHaveLength(0);
    expect(store.get("remote")).toMatchObject({ status: "blocked", onlineLanes: 0, availableLanes: 0 });
    expect(store.listEligible().some((row) => row.id === "remote")).toBeFalse();

    // A healthy reconnect still keeps the quarantine through its ordinary
    // reconciliation; only the separate automatic revalidation can clear it.
    holdValidation = true;
    await restarted.transports[0]!.close();
    const pollUntil = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
        await Bun.sleep(2);
        await restarted.manager.poll();
      }
      expect(condition()).toBeTrue();
    };
    await pollUntil(() => heldValidation !== undefined);
    const validation = heldValidation;
    if (validation === undefined) throw new Error("Expected automatic quarantine revalidation");
    const reconnected = restarted.transports.at(-1)!;
    expect(reconnected).not.toBe(restarted.transports[0]);
    expect(validation.transport).toBe(reconnected);
    expect(reconciles.get(reconnected)).toBe(2);
    expect(restarted.transports).toHaveLength(2);
    expect(store.pendingProbes()).toHaveLength(0);
    expect(store.get("remote")).toMatchObject({ status: "blocked", onlineLanes: 0, availableLanes: 0 });
    validation.transport.emit({
      version: 1,
      type: "reconcile_ack",
      attempts: validation.attempts.map((item) => ({
        ...item,
        state: "running" as const,
        resultDigest: null,
      })),
    });
    await until(() => store.get("remote")?.status === "ready");
    expect(store.get("remote")).toMatchObject({ status: "ready", onlineLanes: 3 });
    expect(store.listEligible().some((row) => row.id === "remote")).toBeTrue();
  } finally {
    await restarted.manager.stop();
    await first.manager.stop();
    database.close();
  }
});

test("#439-follow delayed hello across two coordinator restarts preserves the persisted quarantine owner and stays blocked before verification", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, false, "agent", true);
  const store = repositories.computeEnvironments;
  const digests = new Map<string, string>();
  const reconciles = new Map<TransportFixture, number>();
  let firstRestartTransport: TransportFixture | undefined;
  let secondRestartTransport: TransportFixture | undefined;
  let verificationRequests = 0;
  let verificationState:
    | {
        environment: ComputeEnvironment | null;
        quarantine: ReturnType<ComputeEnvironmentStore["readQuarantineState"]>;
      }
    | undefined;
  const handle = (message: ReviewAgentMessage, transport: TransportFixture) => {
    if (message.type === "reconcile") {
      const count = (reconciles.get(transport) ?? 0) + 1;
      reconciles.set(transport, count);
      if (transport === secondRestartTransport && count >= 2) {
        verificationRequests++;
        verificationState = {
          environment: store.get("remote"),
          quarantine: store.readQuarantineState("remote"),
        };
      }
      transport.emit({
        version: 1,
        type: "reconcile_ack",
        attempts: message.attempts.map((item) => ({
          ...item,
          state: "running" as const,
          resultDigest: null,
        })),
      });
    }
    if (message.type === "direct_prepare")
      transport.emit({
        version: 1,
        type: "direct_ready",
        attemptId: message.descriptor.attemptId,
        descriptorDigest: message.descriptorDigest,
      });
    if (message.type === "direct_start") {
      digests.set(message.descriptor.attemptId, message.descriptorDigest);
      transport.emit({
        version: 1,
        type: "start_ack",
        attemptId: message.descriptor.attemptId,
        descriptorDigest: message.descriptorDigest,
        state: "running",
      });
    }
  };
  const first = fixture({
    options: { ...controllerCallbacks(repositories), livenessTimeoutMs: 30_000 },
    onMessage: handle,
  });
  const firstRestart = fixture({
    options: {
      ...controllerCallbacks(repositories),
      livenessTimeoutMs: 30_000,
      responseTimeoutMs: 100,
      connect: async () => {
        const transport = new TransportFixture(handle);
        firstRestartTransport = transport;
        return transport;
      },
    },
  });
  const secondRestart = fixture({
    options: {
      ...controllerCallbacks(repositories),
      livenessTimeoutMs: 30_000,
      responseTimeoutMs: 100,
      connect: async () => {
        const transport = new TransportFixture(handle);
        secondRestartTransport = transport;
        return transport;
      },
    },
  });
  try {
    await first.manager.poll();
    await until(() => store.get("remote")?.status === "ready");
    expect(
      store.reserve({ jobId: "job", claimToken: "attempt", environmentId: "remote", configurationRevision: 2 }),
    ).toBeTrue();
    const firstCompletion = first.manager.execute(computeInput(await evidence()));
    await until(
      () =>
        digests.has("attempt") &&
        store.listReservations("remote").find((row) => row.claimToken === "attempt")?.state === "RUNNING",
    );
    const digest = digests.get("attempt")!;
    const fault = {
      category: "environment_fault" as const,
      analysis: null,
      diagnostic: "",
      sourceDigest: null,
      synthesisDigest: null,
    };
    first.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result: fault,
      resultDigest: reviewAgentResultDigest(fault),
    });
    expect(await firstCompletion).toEqual({
      kind: "environment_fault",
      reason: "Remote executor reported an environment fault",
    });
    await until(() => store.get("remote")?.status === "blocked");
    expect(store.readQuarantineState("remote")).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });
    await first.manager.stop();

    // The first restart connects while hello is delayed. Before authentication,
    // the persisted quarantine owner must not be replaced by unverified contact.
    const firstRestartPoll = firstRestart.manager.poll();
    void firstRestartPoll.catch(() => {});
    await until(() => firstRestartTransport !== undefined);
    expect(store.readQuarantineState("remote")).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });
    const stopFirstRestart = firstRestart.manager.stop();
    void firstRestartTransport!.close().catch(() => {});
    await stopFirstRestart;
    expect(store.readQuarantineState("remote")).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });

    // The second restart also delays hello, then the same agent authenticates and
    // completes ordinary reconciliation. Verification is separate, so it stays blocked.
    const secondRestartPoll = secondRestart.manager.poll();
    void secondRestartPoll.catch(() => {});
    await until(() => secondRestartTransport !== undefined);
    expect(store.readQuarantineState("remote")).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });
    secondRestartTransport!.emit({ clockSampleMs: Date.now(), ...hello });
    await secondRestartPoll;
    await until(() => reconciles.get(secondRestartTransport!) === 1);
    expect(store.pendingProbes()).toHaveLength(0);
    expect(secondRestartTransport!.messages.filter((message) => message.type === "reconcile")).toHaveLength(1);
    expect(store.get("remote")).toMatchObject({ status: "blocked", onlineLanes: 0, availableLanes: 0 });
    expect(store.readQuarantineState("remote")).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });
    expect(store.listEligible().some((row) => row.id === "remote")).toBeFalse();

    // Ordinary reconciliation arms a separate capability verification request on
    // the same healthy attachment. It stays blocked with the persisted owner
    // until that request is acknowledged.
    const pollUntil = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
        await Bun.sleep(2);
        await secondRestart.manager.poll();
      }
      expect(condition()).toBeTrue();
    };
    await pollUntil(() => verificationRequests === 1);
    expect(verificationRequests).toBe(1);
    expect(secondRestartTransport!.messages.filter((message) => message.type === "reconcile")).toHaveLength(2);
    expect(verificationState?.environment).toMatchObject({ status: "blocked", onlineLanes: 0, availableLanes: 0 });
    expect(verificationState?.quarantine).toMatchObject({
      status: "blocked",
      agentId: "agent",
      agentIncarnation: "incarnation",
    });
    await until(() => store.get("remote")?.status === "ready");
    expect(store.get("remote")).toMatchObject({ status: "ready", onlineLanes: 3 });
    expect(store.listEligible().some((row) => row.id === "remote")).toBeTrue();
  } finally {
    const stops = [secondRestart.manager.stop(), firstRestart.manager.stop(), first.manager.stop()];
    if (secondRestartTransport && !secondRestartTransport.ended) void secondRestartTransport.close().catch(() => {});
    if (firstRestartTransport && !firstRestartTransport.ended) void firstRestartTransport.close().catch(() => {});
    await Promise.allSettled(stops);
    database.close();
  }
});

test.each([
  "probe",
  "automatic",
] as const)("#439 a coordinator restart after %s verification does not re-quarantine from a past negative receipt", async (verification) => {
  const database = new ParangDatabase(":memory:");
  const repositories = seedControllerAttempt(database, descriptorDigest, false, "agent", true);
  const store = repositories.computeEnvironments;
  const digests = new Map<string, string>();
  const onMessage = (message: ReviewAgentMessage, transport: TransportFixture) => {
    if (message.type === "reconcile")
      transport.emit({
        version: 1,
        type: "reconcile_ack",
        attempts: message.attempts.map((item) => ({
          ...item,
          state: "running" as const,
          resultDigest: null,
        })),
      });
    if (message.type === "direct_prepare")
      transport.emit({
        version: 1,
        type: "direct_ready",
        attemptId: message.descriptor.attemptId,
        descriptorDigest: message.descriptorDigest,
      });
    if (message.type === "direct_start") {
      digests.set(message.descriptor.attemptId, message.descriptorDigest);
      transport.emit({
        version: 1,
        type: "start_ack",
        attemptId: message.descriptor.attemptId,
        descriptorDigest: message.descriptorDigest,
        state: "running",
      });
    }
  };
  const first = fixture({
    options: { ...controllerCallbacks(repositories), livenessTimeoutMs: 30_000 },
    onMessage,
  });
  const restarted = fixture({
    options: { ...controllerCallbacks(repositories), livenessTimeoutMs: 30_000 },
    onMessage,
  });
  try {
    await first.manager.poll();
    await until(() => store.get("remote")?.status === "ready");
    expect(
      store.reserve({ jobId: "job", claimToken: "attempt", environmentId: "remote", configurationRevision: 2 }),
    ).toBeTrue();
    const firstCompletion = first.manager.execute(computeInput(await evidence()));
    await until(
      () =>
        digests.has("attempt") &&
        store.listReservations("remote").find((row) => row.claimToken === "attempt")?.state === "RUNNING",
    );
    const digest = digests.get("attempt")!;
    const fault = {
      category: "environment_fault" as const,
      analysis: null,
      diagnostic: "",
      sourceDigest: null,
      synthesisDigest: null,
    };
    first.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result: fault,
      resultDigest: reviewAgentResultDigest(fault),
    });
    expect(await firstCompletion).toEqual({
      kind: "environment_fault",
      reason: "Remote executor reported an environment fault",
    });
    await until(() => store.get("remote")?.status === "blocked");
    expect(store.pendingProbes()).toHaveLength(0);
    expect(store.releaseReservation("attempt", "drained")).toBeTrue();
    expect(
      store.listReservations("remote").some((row) => row.claimToken === "attempt" && row.state === "RELEASED"),
    ).toBeTrue();
    const pollUntil = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
        await Bun.sleep(2);
        await first.manager.poll();
      }
      expect(condition()).toBeTrue();
    };
    if (verification === "probe") {
      expect(store.requestProbe("remote", 2, "test")).toBeGreaterThan(0);
      await first.manager.poll();
      await until(() => store.pendingProbes().length === 0);
    } else {
      await first.transports[0]!.close();
      await pollUntil(() => first.transports.length >= 2 && store.get("remote")?.status === "ready");
    }
    await until(() => store.get("remote")?.status === "ready");
    expect(store.get("remote")).toMatchObject({ status: "ready", onlineLanes: 3 });
    expect(repositories.readNegativeComputeResult("attempt")).toMatchObject({
      claimToken: "attempt",
      descriptorDigest: digest,
      outcome: { kind: "environment_fault" },
    });

    // Restarting the coordinator while the same resident process keeps its
    // incarnation must not re-quarantine from the already-verified receipt.
    await first.manager.stop();
    await restarted.manager.poll();
    await until(
      () =>
        restarted.transports[0]?.messages.some((message) => message.type === "reconcile") === true &&
        store.get("remote")?.status !== "reconciling",
    );
    expect(store.pendingProbes()).toHaveLength(0);
    expect(store.get("remote")).toMatchObject({ status: "ready", onlineLanes: 3 });
    expect(store.listEligible().some((row) => row.id === "remote")).toBeTrue();
  } finally {
    await restarted.manager.stop();
    await first.manager.stop();
    database.close();
  }
});

for (const diagnostic of [
  "not JSON",
  JSON.stringify({}),
  JSON.stringify({ ...checkoutBlock, unexpected: "secret" }),
  JSON.stringify({ ...checkoutBlock, paths: [".gjc/../../secret"] }),
  JSON.stringify({ ...checkoutBlock, checkoutPolicyDigest: "0".repeat(64) }),
]) {
  test(`invalid checkout evidence is neither persisted nor ACKed: ${diagnostic.slice(0, 30)}`, async () => {
    const f = await runningAttempt();
    f.emit({
      category: "checkout_policy_blocked",
      analysis: null,
      diagnostic,
      sourceDigest: null,
      synthesisDigest: null,
    });
    expect(await f.completion).toEqual({
      kind: "environment_fault",
      reason: "Agent returned malformed checkout policy evidence",
    });
    expect(retainedAttemptCount(f.manager)).toBe(0);
    expect(f.registry.negatives.size).toBe(0);
    expect(f.transports[0]!.messages.some((message) => message.type === "result_ack")).toBe(false);
  });
}

for (const scenario of ["never_started", "stale", "persistence_rejected", "persistence_throws"] as const) {
  test(`negative delivery fails closed: ${scenario}`, async () => {
    let live = true;
    const f = await runningAttempt(
      {
        hasLiveClaim: () => live,
        ...(scenario === "persistence_rejected" ? { recordNegativeResult: () => false } : {}),
        ...(scenario === "persistence_throws"
          ? {
              recordNegativeResult: () => {
                throw new Error("storage unavailable");
              },
            }
          : {}),
      },
      scenario !== "never_started",
    );
    if (scenario === "stale") live = false;
    f.emit({
      category: "analysis_process_failed",
      analysis: null,
      diagnostic: "secret",
      sourceDigest: null,
      synthesisDigest: null,
    });
    await Bun.sleep(10);
    expect(f.registry.negatives.size).toBe(0);
    expect(f.transports[0]!.messages.some((message) => message.type === "result_ack")).toBe(false);
    f.abort.abort();
    await expect(f.completion).rejects.toThrow();
  });
}

test("controller-rejected completion retires expired spool only after durable receipt and restart replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-rejected-spool-"));
  roots.push(root);
  await chmod(root, 0o700);
  const controllerPath = join(root, "controller.sqlite");
  let controllerDatabase = new ParangDatabase(controllerPath);
  let controller = new Repositories(controllerDatabase);
  let custody = new RemoteWorktreeCustody(controllerDatabase);
  const f = await runningAttempt({
    custody,
    readNegativeResult: (token) => controller.readNegativeComputeResult(token),
    recordNegativeResult: (receipt) => controller.recordNegativeComputeResult(receipt),
  });
  const start = f.transports[0]!.messages.find((message) => message.type === "direct_start");
  if (start?.type !== "direct_start") throw new Error("missing started descriptor");
  const at = new Date().toISOString();
  controller.upsertRepository({
    id: "repo",
    provider: "github",
    externalId: "owner/repo",
    owner: "owner",
    name: "repo",
    defaultBranch: "main",
  });
  controllerDatabase.sqlite
    .query(`INSERT INTO compute_environments(id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
    VALUES ('remote','Remote','ssh',1,3,0,2,?,?,?)`)
    .run(JSON.stringify(environments.connection), at, at);
  controllerDatabase.sqlite
    .query(`INSERT INTO review_jobs(id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at,started_at,claim_token,heartbeat_at,lease_expires_at)
    VALUES ('job','repo',1,?,?,?,'RUNNING',?,?,'attempt',?,?)`)
    .run(
      start.descriptor.headSha,
      start.descriptor.baseSha,
      "c".repeat(64),
      at,
      at,
      at,
      new Date(Date.now() + 60_000).toISOString(),
    );
  controllerDatabase.sqlite
    .query(`INSERT INTO compute_environment_reservations(claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,agent_incarnation,descriptor_digest,started_at,reserved_at,updated_at)
    VALUES ('attempt','job','remote',2,?,'RUNNING','agent','incarnation',?,?,?,?)`)
    .run(JSON.stringify(f.registry.reservations[0]!.configuration), start.descriptorDigest, at, at, at);
  const durableReservation = controller.computeEnvironments.listReservations("remote");
  const lease = controllerDatabase.sqlite.query("SELECT lease_expires_at FROM review_jobs WHERE id='job'").get();
  const path = join(root, "journal.sqlite");
  let journal = new ReviewAgentJournal(path);
  try {
    const now = Date.now();
    startPreparedAttempt(journal, start.descriptor, 3, "agent", now);
    const analysis = JSON.stringify({
      schemaVersion: 2,
      headSha: start.descriptor.headSha,
      baseSha: start.descriptor.baseSha,
      verdict: "APPROVED",
      summary: "One nonblocking finding.",
      findings: [
        {
          severity: "P2",
          title: "Invalid quote",
          explanation: "The cited source differs.",
          action: "Correct the source.",
          blocking: false,
          axes: ["A1"],
          evidence: { revision: "head", path: "source.ts", startLine: 1, endLine: 1, quote: "invented code" },
          attribution: {
            trigger: "A review candidate cites a source line.",
            before: "The prior cited quote matched its admitted revision.",
            after: "The change replaces the cited quote.",
            causalPath: "The mismatch reaches evidence validation.",
            anchors: [{ revision: "mergeBase", path: "source.ts", startLine: 1, endLine: 1, quote: "original code" }],
          },
        },
      ],
      verification: ["Inspected source."],
      limitations: [],
      axes: Object.fromEntries(
        ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Inspected." }]),
      ),
    });
    const parsed = parseNativeReviewAnalysis(analysis, start.descriptor.headSha, start.descriptor.baseSha);
    const completedResult = { ...result, analysis, synthesisDigest: nativeAnalysisDigest(parsed) };
    const message: Extract<ReviewAgentMessage, { type: "result" }> = {
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: start.descriptorDigest,
      agentIncarnation: "incarnation",
      result: completedResult,
      resultDigest: reviewAgentResultDigest(completedResult),
    };
    journal.recordResult(message, now);
    expect(
      custody.recordHeld(
        {
          version: 1,
          type: "worktree_custody",
          environmentId: "remote",
          agentIncarnation: "incarnation",
          attemptId: "attempt",
          descriptorDigest: start.descriptorDigest,
          markerDigest: "c".repeat(64),
          workspaceRoot: "/authenticated-host/workspaces",
          checkoutName: "attempt",
          custodyDisposition: "normal_success",
          resultDigest: message.resultDigest,
          drained: false,
        },
        "attempt",
        "incarnation",
      ),
    ).toBeTrue();
    const held = custody.listHeld("remote");
    f.emit(completedResult);
    const outcome = await f.completion;
    if (outcome.kind !== "analysis_completed") throw new Error("missing completed delivery");
    await expect(
      validateNativeReviewEvidence(
        parsed,
        async () => "actual code",
        async () => "actual code",
      ),
    ).rejects.toThrow("Finding evidence does not match the admitted immutable source");
    const later = now + REVIEW_AGENT_RESULT_RETENTION_MS + 1;
    const next = { ...start.descriptor, attemptId: "next", deadlineMs: later + 30_000 };
    // Reproduces the original poison: a settled completed task is not a receipt,
    // and a later attempt cannot be admitted once this result expires.
    expect(() => journal.prepare(next, 3, hello.agentId, later)).toThrow(
      "Retained results require controller reconciliation",
    );
    const originalWrite = f.transports[0]!.write.bind(f.transports[0]);
    f.transports[0]!.write = async (bytes) => {
      const messages = new ReviewAgentFrameDecoder().push(bytes);
      if (messages.some((item) => item.type === "result_ack")) {
        expect(controller.readNegativeComputeResult("attempt")?.resultDigest).toBe(message.resultDigest);
        throw new Error("Lost rejection ACK");
      }
      await originalWrite(bytes);
    };
    await expect(f.manager.reject(outcome.delivery)).rejects.toThrow("Compute attachment write failed");
    expect(controller.readNegativeComputeResult("attempt")?.outcome.kind).toBe("controller_rejected_analysis");
    expect(f.registry.accepted.size).toBe(0);
    expect(f.registry.reservations[0]!.state).toBe("UNRESOLVED"); // Transport failure, not drain.
    expect(f.heartbeats).toEqual([]);
    expect(journal.pendingResults()).toHaveLength(1);
    await f.manager.stop();
    controllerDatabase.close();
    controllerDatabase = new ParangDatabase(controllerPath);
    controller = new Repositories(controllerDatabase);
    custody = new RemoteWorktreeCustody(controllerDatabase);
    expect(controller.readNegativeComputeResult("attempt")?.resultDigest).toBe(message.resultDigest);
    journal.close();
    journal = new ReviewAgentJournal(path);
    const replay = fixture({
      registry: f.registry,
      hello: { ...hello, agentIncarnation: "restarted-incarnation" },
      options: {
        custody,
        hasLiveClaim: () => false,
        readNegativeResult: (token) => controller.readNegativeComputeResult(token),
      },
      onMessage: (item, transport) => {
        if (item.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: [
              {
                attemptId: "attempt",
                descriptorDigest: start.descriptorDigest,
                state: "running",
                resultDigest: message.resultDigest,
              },
            ],
          });
        if (item.type === "result_ack") {
          expect(controller.readNegativeComputeResult("attempt")?.resultDigest).toBe(item.resultDigest);
          journal.acknowledgeResult(item.attemptId, item.descriptorDigest, item.resultDigest);
        }
      },
    });
    await replay.manager.poll();
    await until(() => journal.pendingResults().length === 0);
    expect(journal.get("attempt")?.resultAcknowledged).toBeTrue();
    expect(journal.occupied("remote")).toBe(1); // ACK is not physical drain.
    expect(() => journal.prepare(next, 3, hello.agentId, later)).not.toThrow();
    expect(f.registry.accepted.size).toBe(0);
    expect(f.registry.reservations[0]!.state).not.toBe("RELEASED");
    expect(replay.heartbeats).toEqual([]);
    expect(replay.transports[0]!.messages.some((item) => item.type === "worktree_release")).toBeFalse();
    expect(controller.readAcceptedComputeResult("attempt")).toBeNull();
    expect(custody.listHeld("remote")).toEqual(held);
    expect(controller.computeEnvironments.listReservations("remote")).toEqual(durableReservation);
    expect(controllerDatabase.sqlite.query("SELECT lease_expires_at FROM review_jobs WHERE id='job'").get()).toEqual(
      lease,
    );
    expect(controllerDatabase.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    // Neither a descriptor conflict nor altered result bytes gain ACK authority
    // from a receipt recovered by reopening the controller database.
    const altered = { ...completedResult, diagnostic: "different completed payload" };
    replay.transports[0]!.emit({ ...message, descriptorDigest: "f".repeat(64) });
    replay.transports[0]!.emit({ ...message, result: altered, resultDigest: reviewAgentResultDigest(altered) });
    await Bun.sleep(10);
    expect(replay.transports[0]!.messages.filter((item) => item.type === "result_ack")).toHaveLength(1);
    // The completed frame itself is also replayable from the durable receipt.
    replay.transports[0]!.emit(message);
    await until(() => replay.transports[0]!.messages.filter((item) => item.type === "result_ack").length === 2);
  } finally {
    journal.close();
    controllerDatabase.close();
  }
});

for (const scenario of [
  "not_completed",
  "stale",
  "aborted",
  "environment",
  "incarnation",
  "descriptor",
  "result",
  "persistence_rejected",
  "persistence_throws",
] as const) {
  test(`controller rejection cannot retire unrelated or unauthorized success: ${scenario}`, async () => {
    let live = true;
    const f = await runningAttempt({
      hasLiveClaim: () => live,
      ...(scenario === "persistence_rejected" ? { recordNegativeResult: () => false } : {}),
      ...(scenario === "persistence_throws"
        ? {
            recordNegativeResult: () => {
              throw new Error("Storage unavailable");
            },
          }
        : {}),
    });
    const delivery: RemoteReviewDelivery = {
      attemptId: "attempt",
      environmentId: "remote",
      agentIncarnation: "incarnation",
      descriptorDigest: f.registry.reservations[0]!.descriptorDigest!,
      resultDigest: reviewAgentResultDigest(result),
    };
    if (scenario !== "not_completed") {
      f.emit(result);
      expect((await f.completion).kind).toBe("analysis_completed");
    }
    if (scenario === "stale") live = false;
    if (scenario === "aborted") f.abort.abort();
    const supplied = {
      ...delivery,
      ...(scenario === "environment" ? { environmentId: "other" } : {}),
      ...(scenario === "incarnation" ? { agentIncarnation: "other" } : {}),
      ...(scenario === "descriptor" ? { descriptorDigest: "0".repeat(64) } : {}),
      ...(scenario === "result" ? { resultDigest: "0".repeat(64) } : {}),
    };
    await expect(f.manager.reject(supplied)).rejects.toThrow();
    expect(f.registry.negatives.size).toBe(0);
    expect(f.registry.accepted.size).toBe(0);
    expect(f.registry.reservations[0]!.state).not.toBe("RELEASED");
    expect(
      f.transports[0]!.messages.some((item) => item.type === "result_ack" || item.type === "worktree_release"),
    ).toBeFalse();
    f.abort.abort();
    if (scenario === "not_completed") await expect(f.completion).rejects.toThrow();
  });
}

for (const conflict of ["agent", "descriptor", "result"] as const) {
  test(`controller rejection replay refuses conflicting ${conflict} without a live task`, async () => {
    const f = await runningAttempt();
    f.emit(result);
    const outcome = await f.completion;
    if (outcome.kind !== "analysis_completed") throw new Error("missing completion");
    await f.manager.reject(outcome.delivery);
    await f.manager.stop();
    const replayedResult = conflict === "result" ? { ...result, diagnostic: "different payload" } : result;
    const digest = conflict === "descriptor" ? "f".repeat(64) : outcome.delivery.descriptorDigest;
    const replay = fixture({
      registry: f.registry,
      hello: { ...hello, agentId: conflict === "agent" ? "other-agent" : hello.agentId },
      options: { hasLiveClaim: () => false },
      onMessage: (message, transport) => {
        if (message.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: [
              {
                attemptId: "attempt",
                descriptorDigest: digest,
                state: "running",
                resultDigest: reviewAgentResultDigest(replayedResult),
              },
            ],
          });
      },
    });
    await replay.manager.poll();
    await until(() => replay.transports[0]?.messages.some((message) => message.type === "reconcile") ?? false);
    replay.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result: replayedResult,
      resultDigest: reviewAgentResultDigest(replayedResult),
    });
    await Bun.sleep(10);
    expect(replay.transports[0]!.messages.some((message) => message.type === "result_ack")).toBeFalse();
    expect(f.registry.accepted.size).toBe(0);
    expect(f.registry.reservations[0]!.state).not.toBe("RELEASED");
  });
}

test.each([
  "execution-clock-v1",
  "direct-source-v1",
  "host-preparation-pool-v1",
])("agents without %s cannot admit new remote work", async (missing) => {
  const f = fixture({
    hello: { ...hello, capabilities: hello.capabilities.filter((value) => value !== missing) },
  });
  await f.manager.poll();
  await until(() => f.transports[0]?.ended === true);
  expect(f.transports[0]!.messages).toEqual([]);
  expect(f.registry.environment.status).not.toBe("ready");
});

test.each([
  ["running", "coalesced"],
  ["running", "negative"],
  ["drained", "coalesced"],
  ["drained", "split"],
  ["drained", "timeout-after-release"],
  ["running", "expired"],
  ["drained", "expired"],
] as const)("lost start ACK reconciles existing %s execution (%s) without duplicate start or preparation", async (state, mode) => {
  let expired = 0,
    lost = 0;
  const abort = new AbortController();
  const deadlines: number[] = [];
  let startedAtMs = 0;
  const events: string[] = [];
  const replay =
    mode === "negative"
      ? {
          category: "analysis_process_failed" as const,
          analysis: null,
          diagnostic: "failed",
          sourceDigest: null,
          synthesisDigest: null,
        }
      : result;
  const registry = new RegistryFixture();
  let digest = "";
  let starts = 0;
  const f = fixture({
    registry,
    options: {
      logAttemptEvent: (name, fields) => {
        if (name === "compute_attempt_phase" && fields.phase === "running") events.push(String(fields.executorState));
        if (name === "compute_attempt_retired") events.push("retired");
      },
      cancelUnrestoredAttempt: () => {
        lost++;
        return true;
      },
    },
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => ({
            ...item,
            state,
            ...(state === "drained"
              ? {
                  drainReceipt: {
                    ...item,
                    agentId: hello.agentId,
                    environmentId: hello.environmentId,
                    agentIncarnation: hello.agentIncarnation,
                    evidence: "supervisor_drained" as const,
                  },
                }
              : {}),
            resultDigest: reviewAgentResultDigest(replay),
            executionClock: { startedAtMs, durationMs: 60000, deadlineMs: startedAtMs + 60000 },
          })),
        });
      if (
        message.type === "reconcile" &&
        message.attempts.length &&
        mode !== "split" &&
        mode !== "timeout-after-release"
      )
        transport.emit({
          version: 1,
          type: "result",
          attemptId: "attempt",
          descriptorDigest: digest,
          agentIncarnation: "incarnation",
          result: replay,
          resultDigest: reviewAgentResultDigest(replay),
        });
      if (message.type === "direct_prepare")
        transport.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      if (message.type === "direct_start") {
        startedAtMs = Date.now();
        digest = message.descriptorDigest;
        starts++;
        void transport.close();
      }
    },
  });
  await f.manager.poll();
  await until(() => registry.environment.status === "ready");
  registry.reserve();
  const source = await evidence();
  const completion = f.manager.execute({
    ...computeInput(source, abort.signal),
    executionTimeoutMs: 60_000,
    onExecutionExpired: () => {
      expired++;
      abort.abort();
    },
    onExecutionAdmitted: (deadline) => deadlines.push(deadline),
  });
  void completion.catch(() => {});
  await until(() => starts === 1 || registry.environment.status === "offline");
  expect(deadlines).toEqual([]);
  expect(f.transports[0]!.messages.map((message) => message.type)).toContain("direct_start");
  expect(starts).toBe(1);
  await until(() => registry.environment.status === "offline");
  await Bun.sleep(3);
  if (mode === "expired") {
    const clock = spyOn(Date, "now").mockReturnValue(startedAtMs + 60000);
    try {
      await f.manager.poll();
      await expect(completion).rejects.toBeInstanceOf(RemoteReviewEnvironmentError);
      await Bun.sleep(5);
      await f.manager.poll();
      expect(expired).toBe(1);
      expect(lost).toBe(0);
      expect(deadlines).toEqual([]);
      expect(registry.negatives.size).toBe(0);
      if (state === "drained") expect(registry.reservations[0]!.state).toBe("RELEASED");
    } finally {
      clock.mockRestore();
    }
    return;
  }
  await f.manager.poll();
  await until(() => f.transports.length === 2 && registry.environment.status === "ready");
  expect(registry.reservations[0]!.state).toBe(state === "running" ? "RUNNING" : "RELEASED");
  expect(events[0]).toBe(state);
  if (mode === "negative") {
    expect((await completion).kind).toBe("analysis_process_failed");
    expect(events).toEqual(["running", "retired"]);
    expect(starts).toBe(1);
    return;
  }
  if (mode === "timeout-after-release") {
    abort.abort();
    await expect(completion).rejects.toBeInstanceOf(RemoteReviewEnvironmentError);
    await f.manager.poll();
    expect(lost).toBe(0);
    expect(deadlines).toHaveLength(1);
    return;
  }
  if (mode === "split") {
    const deliver = (candidate: typeof result) =>
      f.transports[1]!.emit({
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: digest,
        agentIncarnation: "incarnation",
        result: candidate,
        resultDigest: reviewAgentResultDigest(candidate),
      });
    deliver({ ...result, analysis: "different" });
    await Bun.sleep(5);
    deliver(result);
    expect(await completion).toMatchObject({ kind: "analysis_completed", stdout: result.analysis });
  }
  expect(starts).toBe(1);
  expect(deadlines).toHaveLength(1);
  expect(deadlines[0]!).toBeLessThanOrEqual(60_000);
  expect(deadlines[0]!).toBeGreaterThan(0);
  expect(
    f.transports[1]!.messages.some((message) => message.type === "direct_prepare" || message.type === "direct_start"),
  ).toBe(false);
  expect((await completion).kind).toBe("analysis_completed");
  expect(f.transports[1]!.messages.some((message) => message.type === "result_ack")).toBe(false);
});

test("post-fence cancellation frees the preparation wait during a stalled preparation write and manager poll", async () => {
  const registry = new RegistryFixture();
  const blocker = Promise.withResolvers<void>();
  const polling = Promise.withResolvers<void>();
  const controller = new AbortController();
  let stall = false;
  const f = fixture({
    registry,
    options: {
      readPreset: async () => {
        if (stall) {
          polling.resolve();
          await blocker.promise;
        }
        return "review-luna";
      },
    },
    onMessage: (frame, transport) => {
      if (frame.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
    },
  });
  await f.manager.poll();
  await until(() => registry.environment.status === "ready");
  const transport = f.transports[0]!;
  const write = transport.write.bind(transport);
  transport.write = async (bytes) => {
    await write(bytes);
    if (transport.messages.at(-1)?.type === "direct_prepare") await blocker.promise;
  };
  registry.reserve();
  const completion = f.manager
    .execute({ ...computeInput(await evidence(), controller.signal), executionTimeoutMs: 60_000 })
    .catch((e: unknown) => e);
  try {
    await until(() => transport.messages.at(-1)?.type === "direct_prepare");
    stall = true;
    const poll = f.manager.poll();
    await polling.promise;
    controller.abort();
    expect(await completion).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(registry.reservations[0]!.state).toBe("CANCELLING");
    expect(transport.ended).toBeFalse();
    expect(transport.messages.some((item) => item.type === "direct_start")).toBeFalse();
    blocker.resolve();
    await poll;
  } finally {
    blocker.resolve();
    await f.manager.stop();
  }
});

test("one lane's silent preparation does not detach another lane and its late answer starts only once", async () => {
  const registry = new RegistryFixture();
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  let slowPreparations = 0;
  let answerSlow = () => {};
  const starts: string[] = [];
  const f = fixture({
    registry,
    options: {
      livenessTimeoutMs: 1_000,
      logAttemptEvent: (event, fields) => {
        if (fields.attemptId === "attempt") events.push({ event, fields });
      },
    },
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((attempt) => ({
            ...attempt,
            state: attempt.attemptId === "attempt" ? "preparing" : "running",
            resultDigest: null,
          })),
        });
      if (message.type === "direct_prepare") {
        const answer = () =>
          transport.emit({
            version: 1,
            type: "direct_ready",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
          });
        if (message.descriptor.attemptId !== "attempt") answer();
        else {
          slowPreparations++;
          answerSlow = answer;
        }
      }
      if (message.type === "direct_start") {
        starts.push(message.descriptor.attemptId);
        transport.emit({
          version: 1,
          type: "start_ack",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
        });
      }
    },
  });
  await f.manager.poll();
  await until(() => registry.environment.status === "ready");
  const abort = new AbortController();
  const slow = computeInput(await evidence(), abort.signal);
  registry.reserve();
  registry.reserve("fast");
  const completion = f.manager.execute(slow);
  void completion.catch(() => {});
  await until(() => slowPreparations === 1);
  void f.manager.execute({ ...slow, attemptId: "fast" }).catch(() => {});
  const fieldsFor = (name: string) => events.filter(({ event }) => event === name).map(({ fields }) => fields);
  await until(() => starts.includes("fast"));
  expect(fieldsFor("compute_attempt_first_failure")).toEqual([]);
  expect(f.transports[0]!.ended).toBeFalse();
  // The ordinary reconcile cadence is half the liveness timeout.
  await Bun.sleep(520);
  await f.manager.poll();
  await until(() => f.transports[0]!.messages.filter((message) => message.type === "reconcile").length > 1);
  // The stream is ordered, so an unanswered request is still with the resident: never ask twice on it.
  expect(slowPreparations).toBe(1);
  expect(starts).toEqual(["fast"]);
  expect(fieldsFor("compute_attempt_first_failure")).toEqual([]);
  answerSlow();
  answerSlow();
  await until(() => starts.includes("attempt"));
  expect(starts).toEqual(["fast", "attempt"]);
  expect(f.transports).toHaveLength(1);
  expect(fieldsFor("compute_attempt_first_detach")).toEqual([]);
  await f.transports[0]!.close();
  await until(() => fieldsFor("compute_attempt_first_detach").length > 0);
  abort.abort(new Error("private abort text"));
  await expect(completion).rejects.toThrow("claim cancelled");
  expect(fieldsFor("compute_attempt_first_failure")).toEqual([
    expect.objectContaining({ phase: "running", reason: "attachment_disconnected" }),
  ]);
  expect(fieldsFor("compute_attempt_first_detach")).toEqual([
    expect.objectContaining({ attachment: 1, reason: expect.stringMatching(/^attachment_/) }),
  ]);
  expect(fieldsFor("compute_attempt_retired")).toEqual([
    expect.objectContaining({ attachment: 1, reason: "attempt_signal_aborted" }),
  ]);
  expect(JSON.stringify(events)).not.toContain("private abort text");
});

for (const scenario of ["unknown", "preparing", "unknown_after_heartbeat"] as const) {
  test(`same-owner reconnect distinguishes safe replay: ${scenario}`, async () => {
    const state = scenario === "preparing" ? "preparing" : "unknown";
    const heartbeatBeforeReconcile = scenario !== "unknown";
    const replayAuthorized = scenario !== "unknown_after_heartbeat";
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database, descriptorDigest, false);
    database.sqlite.exec(`UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL,
      configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native')`);
    const store = repositories.computeEnvironments;
    const replayStates: ComputeReservation["state"][] = [];
    const heartbeatStates: ComputeReservation["state"][] = [];
    const inventoryAttachments: unknown[] = [];
    let first: TransportFixture | undefined;
    let inventories = 0;
    const f = fixture({
      options: {
        ...controllerCallbacks(repositories),
        logAttemptEvent: (event, fields) => {
          if (event === "compute_attempt_phase" && fields.phase === "direct_prepare")
            inventoryAttachments.push(fields.attachment);
        },
        heartbeat: (job, claim, evidence) => {
          heartbeatStates.push(store.listReservations()[0]!.state);
          return repositories.heartbeatRemoteReviewJob(job, claim, evidence);
        },
      },
      onMessage: (message, transport) => {
        if (message.type === "reconcile") {
          first ??= transport;
          const attempt = message.attempts[0];
          if (attempt && heartbeatBeforeReconcile)
            transport.emit({
              ...attempt,
              version: 1,
              type: "heartbeat",
              agentIncarnation: "incarnation",
              supervisorSequence: 1,
              authorizationRemainingMs: 1_000,
            });
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((item) => ({ ...item, state, resultDigest: null })),
          });
        }
        if (message.type === "direct_prepare") {
          inventories++;
          if (transport === first) void transport.close();
          else replayStates.push(store.listReservations()[0]!.state);
        }
      },
    });
    try {
      await f.manager.poll();
      await until(() => store.get("remote")?.status === "ready");
      const completion = f.manager.execute(computeInput(await evidence()));
      void completion.catch(() => {});
      await until(() => inventories === 1 && store.listReservations()[0]?.state === "UNRESOLVED");
      await Bun.sleep(3);
      await f.manager.poll();
      await until(() =>
        replayAuthorized
          ? inventories === 2
          : database.sqlite
              .query<{ diagnostic: string }, []>(
                "SELECT diagnostic FROM compute_environment_observations WHERE environment_id='remote'",
              )
              .get()?.diagnostic === "Waiting for unresolved executions to drain",
      );
      expect(replayStates).toEqual(replayAuthorized ? ["DISPATCHING"] : []);
      expect(inventoryAttachments).toEqual(replayAuthorized ? [1, 2] : [1]);
      expect(heartbeatStates).toEqual(heartbeatBeforeReconcile ? ["UNRESOLVED"] : []);
      expect(store.listReservations()[0]?.attemptHeartbeatAt !== null).toBe(heartbeatBeforeReconcile);
      expect(store.listReservations()[0]?.startedAt).toBeNull();
      const replay = f.transports[1]!.messages.map((message) => message.type);
      expect(replay).not.toContain("cancel");
      expect(replay).not.toContain("direct_start");
      expect(replay.includes("authorize")).toBe(heartbeatBeforeReconcile);
      expect(replay.includes("direct_prepare")).toBe(replayAuthorized);
    } finally {
      await f.manager.stop();
      database.close();
    }
  });
}

for (const scenario of [
  "supervisor",
  "source_unreadable",
  "expired_pre_start",
  "locally_cancelled",
  "operator_stop",
  "retained_result",
  "unknown_inventory",
] as const) {
  test(`reconciliation distinguishes physical drain from terminal no-result: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    const repositories = seedControllerAttempt(database, descriptorDigest, false);
    database.sqlite.exec(`UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL,
      configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native')`);
    const store = repositories.computeEnvironments;
    const log: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
    const drainReceipt = {
      attemptId: "attempt",
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      evidence:
        scenario === "expired_pre_start" || scenario === "locally_cancelled" || scenario === "retained_result"
          ? "not_started"
          : "supervisor_drained",
    } as const;
    let digest = "";
    const inventories: string[][] = [];
    let positiveProofs = 0;
    const expected = {
      supervisor: { state: "FAILED", code: "remote_drained_without_result" },
      source_unreadable: { state: "FAILED", code: "remote_source_unreadable" },
      expired_pre_start: { state: "FAILED", code: "remote_not_started" },
      locally_cancelled: { state: "FAILED", code: "remote_not_started" },
      operator_stop: { state: "CANCELLED", code: "cancelled_by_dashboard" },
      retained_result: { state: "RUNNING", code: null },
      unknown_inventory: { state: "RUNNING", code: null },
    }[scenario];
    const f = fixture({
      options: {
        ...controllerCallbacks(repositories),
        logAttemptEvent: (event, fields) => log.push({ event, fields }),
        convergeRemoteReviewDrain: (proof) => {
          expect(proof.noResult).toBeTrue();
          positiveProofs++;
          return repositories.convergeRemoteReviewDrain(proof);
        },
      },
      onMessage: (message, transport) => {
        if (message.type === "reconcile") {
          inventories.push(message.attempts.map((item) => item.attemptId));
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((item) =>
              scenario === "unknown_inventory"
                ? { ...item, state: "unknown", resultDigest: null }
                : {
                    ...item,
                    state: "drained",
                    resultDigest: scenario === "retained_result" ? reviewAgentResultDigest(result) : null,
                    drainReceipt: { ...drainReceipt, descriptorDigest: item.descriptorDigest },
                    ...(scenario === "source_unreadable" ? { sourceFailure: "unreadable" as const } : {}),
                  },
            ),
          });
          if (message.attempts.length && scenario === "retained_result")
            transport.emit({
              version: 1,
              type: "result",
              attemptId: "attempt",
              descriptorDigest: digest,
              agentIncarnation: "incarnation",
              result,
              resultDigest: reviewAgentResultDigest(result),
            });
        }
        if (message.type === "direct_prepare") {
          digest = message.descriptorDigest;
          if (scenario === "supervisor")
            transport.emit({
              version: 1,
              type: "heartbeat",
              attemptId: "attempt",
              descriptorDigest: digest,
              agentIncarnation: "incarnation",
              supervisorSequence: 1,
              authorizationRemainingMs: 1_000,
            });
        }
      },
    });
    const job = () => database.sqlite.query("SELECT state,completion_code,retry_not_before FROM review_jobs").get();
    try {
      await f.manager.poll();
      await until(() => store.get("remote")?.status === "ready");
      const abort = new AbortController();
      const completion = f.manager.execute(computeInput(await evidence(), abort.signal));
      void completion.catch(() => {});
      await until(() => digest !== "");
      if (scenario === "supervisor") await until(() => store.listReservations()[0]?.attemptHeartbeatAt !== null);
      if (scenario === "expired_pre_start") {
        database.sqlite.exec("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z'");
        expect(repositories.hasLiveReviewClaim("job", "attempt")).toBeFalse();
        expect(repositories.hasCurrentReviewClaim("job", "attempt")).toBeTrue();
        abort.abort(new Error("private abort text"));
        await expect(completion).rejects.toThrow("claim cancelled");
      }
      if (scenario === "locally_cancelled") {
        abort.abort();
        await expect(completion).rejects.toThrow("claim cancelled");
        await f.manager.poll();
        expect(store.listReservations()[0]?.state).toBe("CANCELLING");
        expect(repositories.hasLiveReviewClaim("job", "attempt")).toBeTrue();
      }
      if (scenario === "operator_stop") {
        expect(repositories.cancelReviewJobById("job", "cancelled_by_dashboard")).toBe("cancelled");
        abort.abort();
      }
      f.transports[0]!.emit({
        version: 1,
        type: "cancel_ack",
        attemptId: "attempt",
        descriptorDigest: digest,
        state: "drained",
        drainReceipt: { ...drainReceipt, descriptorDigest: digest },
      });
      await until(() => store.listReservations()[0]?.state === "RELEASED");
      expect(positiveProofs).toBe(0);
      if (scenario === "supervisor") {
        // Delayed preparation ACK does not restore dispatch after physical drain.
        f.transports[0]!.emit({
          version: 1,
          type: "direct_ready",
          attemptId: "attempt",
          descriptorDigest: digest,
        });
        expect(f.transports[0]!.messages.some((message) => message.type === "direct_start")).toBeFalse();
      }
      expect(job()).toEqual({
        state: scenario === "operator_stop" ? "CANCELLED" : "RUNNING",
        completion_code: scenario === "operator_stop" ? "cancelled_by_dashboard" : null,
        retry_not_before: null,
      });
      await f.manager.poll();
      await until(() => inventories.length === 2 && store.get("remote")?.status === "ready");
      const expectProof = expected.code !== null && scenario !== "operator_stop";
      if (expectProof) await until(() => positiveProofs === 1);
      if (scenario === "supervisor") await expect(completion).rejects.toThrow("drained without a result");
      if (scenario === "retained_result") expect((await completion).kind).toBe("analysis_completed");
      expect(positiveProofs).toBe(expectProof ? 1 : 0);
      expect(job()).toEqual({ state: expected.state, completion_code: expected.code, retry_not_before: null });
      expect(store.listReservations()[0]?.startedAt).toBeNull();
      expect(store.listReservations()[0]?.acceptedAt).toBeNull();
      expect(
        f.transports[0]!.messages.some((message) => message.type === "direct_start" || message.type === "result_ack"),
      ).toBeFalse();
      expect(JSON.stringify(log)).not.toContain("private abort text");
      expect(log.filter(({ event }) => event === "compute_attempt_first_failure")).toHaveLength(
        scenario === "retained_result" || scenario === "unknown_inventory" ? 0 : 1,
      );
      if (scenario === "unknown_inventory") {
        expect(inventories).toEqual([[], ["attempt"]]);
        expect(repositories.cancelReviewJobById("job", "cancelled_by_dashboard")).toBe("cancelled");
        await f.transports[0]!.close();
        await until(() => store.get("remote")?.status === "offline");
        await Bun.sleep(3);
        await f.manager.poll();
        await until(() => inventories.length === 3 && store.get("remote")?.status === "ready");
        expect(inventories[2]).toEqual([]);
        expect(positiveProofs).toBe(0);
      }
    } finally {
      await f.manager.stop();
      database.close();
    }
  });
}

test.each([
  "durable result",
  "removed environment",
] as const)("released drain inventory is pruned after %s", async (scenario) => {
  const inventories: string[][] = [];
  const f = await runningAttempt({}, true, (message, transport) => {
    if (message.type !== "reconcile") return false;
    inventories.push(message.attempts.map((item) => item.attemptId));
    transport.emit({
      version: 1,
      type: "reconcile_ack",
      attempts: message.attempts.map((item) => ({ ...item, state: "unknown", resultDigest: null })),
    });
    return true;
  });
  const descriptorDigest = f.registry.reservations[0]!.descriptorDigest!;
  f.transports[0]!.emit({
    version: 1,
    type: "cancel_ack",
    attemptId: "attempt",
    descriptorDigest,
    state: "drained",
    drainReceipt: {
      attemptId: "attempt",
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      descriptorDigest,
      evidence: "supervisor_drained",
    },
  });
  await until(() => f.registry.reservations[0]?.state === "RELEASED");
  if (scenario === "removed environment") {
    // Tombstoned environments disappear from list() but keep their historical rows.
    f.registry.list = () => [];
    await f.manager.poll();
    // No reconciliation round trip is possible on this path.
    expect(inventories).toEqual([[]]);
    const state = f.manager as unknown as { awaitingDrainInventory: ReadonlySet<string> };
    expect(state.awaitingDrainInventory.size).toBe(0);
    return;
  }
  const negativeResult = {
    category: "analysis_process_failed",
    analysis: null,
    diagnostic: "",
    sourceDigest: null,
    synthesisDigest: null,
  } as const;
  const resultDigest = reviewAgentResultDigest(negativeResult);
  expect(
    f.registry.recordNegative({
      claimToken: "attempt",
      jobId: "job",
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      descriptorDigest,
      resultDigest,
      outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
    }),
  ).toBeTrue();
  await f.manager.poll();
  await until(() => inventories.length === 2 && f.registry.environment.status === "ready");
  expect(inventories).toEqual([[], []]);
  f.emit(negativeResult);
  await until(() => f.transports[0]!.messages.some((item) => item.type === "result_ack"));
});

test("released follow-ups leave room for a resident to report every occupied orphan", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-orphan-inventory-"));
  roots.push(root);
  const runtimeRoot = join(root, "agent");
  const orphanCount = 32;
  const descriptor: ReviewAttemptDescriptor = {
    attemptId: "unused",
    jobId: "job",
    environmentId: hello.environmentId,
    agentIncarnation: hello.agentIncarnation,
    repositoryId: "acme/widgets",
    pullRequestUrl: "https://github.example/acme/widgets/pull/23",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    admissionDigest: descriptorDigest,
    contextDigest: sha256Hex("context"),
    admittedContext: "context",
    policyDigest,
    runtimeDigest: descriptorDigest,
    preset: "review-luna",
    deadlineMs: Date.now() + 60_000,
    limits: { timeoutMs: 60_000, outputBytes: 131_072, authorizationMs: 10_000 },
  };
  const resident = new ResidentReviewAgent({
    runtimeRoot,
    environmentId: hello.environmentId,
    agentId: hello.agentId,
    agentIncarnation: hello.agentIncarnation,
    runtimeVersion: hello.runtimeVersion,
    sdkVersion: hello.sdkVersion,
    policyDigest,
    runtimeDigest: descriptor.runtimeDigest,
    presets: hello.presets,
    capabilities: hello.capabilities,
    laneLimit: orphanCount,
    execute: async () => {
      throw new Error("No attempt should launch");
    },
  });
  await resident.listen();
  const journal = new ReviewAgentJournal(join(runtimeRoot, "attempts.sqlite"));
  const registry = new RegistryFixture();
  const sibling = { ...environments, id: "healthy", connection: { ...environments.connection, host: "healthy" } };
  registry.list = () => [registry.environment, sibling];
  const siblingStatuses: ComputeEnvironmentObservation["status"][] = [];
  const observe = registry.recordObservation.bind(registry);
  registry.recordObservation = (id, observation) => {
    if (id !== sibling.id) return observe(id, observation);
    siblingStatuses.push(observation.status);
    return true;
  };
  let remote!: TransportFixture;
  const received: ReviewAgentMessage[] = [];
  const converged = new Set<string>();
  let siblingConnections = 0;
  let socket: ReturnType<typeof connect> | undefined;
  const f = fixture({
    registry,
    options: {
      livenessTimeoutMs: 30_000,
      convergeRemoteReviewDrain: ({ claimToken }) => {
        converged.add(claimToken);
        return true;
      },
      connect: async (config) => {
        if (config.environmentId === sibling.id) {
          siblingConnections++;
          const healthy = new TransportFixture((message, transport) => {
            if (message.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
          });
          queueMicrotask(() => healthy.emit({ ...hello, environmentId: sibling.id }));
          return healthy;
        }
        const attachment = connect(resident.socketPath);
        socket = attachment;
        const decoder = new ReviewAgentFrameDecoder();
        remote = new TransportFixture((message) => attachment.write(encodeReviewAgentFrame(message)));
        const transport = remote;
        attachment.on("data", (bytes) => {
          for (const frame of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
            received.push(frame);
            transport.emit(frame);
          }
        });
        attachment.on("error", () => attachment.destroy());
        attachment.on("close", () => void transport.close());
        return transport;
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => registry.environment.status === "ready" && siblingStatuses.at(-1) === "ready");
    // Seed exact drained attempts; only their real journal snapshots can settle no-result.
    for (let index = 0; index < REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS; index++) {
      const attemptId = `drained-${index}`;
      const { attempt } = journal.prepare({ ...descriptor, attemptId }, orphanCount, hello.agentId);
      const { descriptorDigest } = attempt;
      const drainReceipt = {
        attemptId,
        descriptorDigest,
        environmentId: hello.environmentId,
        agentId: hello.agentId,
        agentIncarnation: hello.agentIncarnation,
        evidence: "not_started" as const,
      };
      journal.markDrained(attemptId, descriptorDigest, { notStarted: true }, drainReceipt);
      registry.reserve(attemptId, "RUNNING", descriptorDigest);
      remote.emit({ version: 1, type: "cancel_ack", attemptId, descriptorDigest, state: "drained", drainReceipt });
    }
    await until(() => registry.drains.size === REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS);
    const orphans = new Set<string>();
    for (let index = 0; index < orphanCount; index++) {
      const attemptId = `orphan-${index}`;
      journal.prepare({ ...descriptor, attemptId }, orphanCount, hello.agentId);
      orphans.add(attemptId);
    }
    for (let index = 0; index < 4; index++) {
      const attemptId = `direct-orphan-${index}`;
      journal.prepare(
        {
          ...descriptor,
          attemptId,
          sourceIdentity: {
            host: "github.example",
            owner: "acme",
            name: "widgets",
            repositoryNodeId: index < 2 ? "R_A" : "R_B",
            pullRequestNumber: 23,
            headSha: descriptor.headSha,
            baseSha: descriptor.baseSha,
          },
        },
        orphanCount,
        hello.agentId,
      );
      orphans.add(attemptId);
    }
    await f.manager.poll();
    await until(
      () =>
        remote.ended ||
        (registry.environment.status === "reconciling" &&
          remote.messages.filter((message) => message.type === "cancel").length === orphans.size),
    );
    expect(siblingStatuses.at(-1)).toBe("ready");
    expect(siblingConnections).toBe(1);
    expect(remote.ended).toBeFalse();
    expect(registry.environment.status).toBe("reconciling");
    const request = remote.messages.filter((message) => message.type === "reconcile").at(-1)!;
    const ack = received.filter((message) => message.type === "reconcile_ack").at(-1)!;
    expect(request.attempts).toHaveLength(REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS - orphans.size);
    expect(ack.attempts).toHaveLength(REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS);
    expect(converged).toEqual(new Set(request.attempts.map(({ attemptId }) => attemptId)));
    const discovered = ack.attempts.filter((attempt) => attempt.state === "cancelling");
    expect(new Set(discovered.map(({ attemptId }) => attemptId))).toEqual(orphans);
    const cancels = remote.messages.filter((message) => message.type === "cancel");
    expect(new Set(cancels.map(({ attemptId }) => attemptId))).toEqual(orphans);
    for (const attemptId of orphans) expect(journal.get(attemptId)?.state).toBe("cancelling");
  } finally {
    socket?.destroy();
    await f.manager.stop();
    journal.close();
    await resident.close();
  }
});

test("reconciliation reserves wire capacity for physical owners and rotates released follow-ups", async () => {
  const inventories: string[][] = [];
  const f = await runningAttempt({}, true, (message, transport) => {
    if (message.type !== "reconcile") return false;
    inventories.push(message.attempts.map((item) => item.attemptId));
    transport.emit({
      version: 1,
      type: "reconcile_ack",
      attempts: message.attempts.map((item) => ({
        ...item,
        state: item.attemptId === "attempt" ? "running" : "unknown",
        resultDigest: null,
      })),
    });
    return true;
  });
  const followups = Array.from({ length: REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS + 1 }, (_, i) => `drained-${i}`);
  const transport = f.transports[0]!;
  for (const attemptId of followups) {
    f.registry.reserve(attemptId, "RUNNING", descriptorDigest);
    transport.emit({
      version: 1,
      type: "cancel_ack",
      attemptId,
      descriptorDigest,
      state: "drained",
      drainReceipt: {
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        attemptId,
        descriptorDigest,
        evidence: "supervisor_drained",
      },
    });
  }
  await until(() => f.registry.drains.size === followups.length);
  for (const generation of [1, 2]) {
    f.registry.probes.push({
      environmentId: "remote",
      configurationRevision: 2,
      generation,
      kind: "test",
      requestedAt: new Date().toISOString(),
    });
    await f.manager.poll();
    await until(() => f.registry.probes.length === 0);
    expect(f.registry.environment.status).toBe("ready");
    expect(inventories[generation]).toHaveLength(REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS - 36);
    expect(inventories[generation]).toContain("attempt");
  }
  expect(new Set(inventories.slice(1).flat())).toEqual(new Set(["attempt", ...followups]));
  expect(
    transport.messages.some((message) => message.type === "cancel" || message.type === "cancel_unknown"),
  ).toBeFalse();
});

test.each([
  -600_000, 0, 600_000,
])("a 301-second preparation preserves the full first admission budget under %i skew", async (offset) => {
  const admitted: number[] = [];
  const registry = new RegistryFixture();
  let clock = Date.now();
  let fencedAt = 0;
  let dispatchedDeadline = 0;
  let startAt = 0;
  let startDeadline = 0;
  const source = await evidence();
  let wallStep = 0;
  const clockSpy = spyOn(Date, "now").mockImplementation(() => clock + wallStep);
  const phases: Readonly<Record<string, unknown>>[] = [];
  const f = fixture({
    registry,
    options: {
      monotonicNow: () => clock,
      logAttemptEvent: (event, fields) => {
        if (event === "compute_attempt_phase") phases.push(fields);
      },
    },
    hello: { ...hello, clockSampleMs: clock + offset },
    onMessage: (message, transport) => {
      if (message.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
      if (message.type === "direct_prepare") {
        fencedAt = clock;
        clock += 301_000;
        transport.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      }
      if (message.type === "direct_start") {
        startAt = clock;
        startDeadline = message.descriptor.deadlineMs;
        const executionClock = {
          startedAtMs: clock + offset,
          durationMs: 3600000,
          deadlineMs: clock + offset + 3600000,
        };
        wallStep = -Math.sign(offset) * 60_000;
        clock += 1250;
        transport.emit({
          executionClock,
          version: 1,
          type: "start_ack",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
        });
        transport.emit({
          version: 1,
          type: "result",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          agentIncarnation: "incarnation",
          result,
          resultDigest: reviewAgentResultDigest(result),
        });
      }
    },
  });
  await f.manager.poll();
  await until(() => registry.environment.status === "ready");
  registry.reserve();
  try {
    const completion = f.manager.execute({
      ...computeInput(source),
      executionTimeoutMs: 3_600_000,
      onExecutionAdmitted: (remaining) => {
        wallStep -= 60000;
        admitted.push(remaining);
      },
      onPreparationDispatched: (deadline) => {
        dispatchedDeadline = deadline;
      },
    });
    expect((await completion).kind).toBe("analysis_completed");
    expect(f.transports).toHaveLength(1);
    expect(f.transports[0]!.messages.filter((message) => message.type === "direct_prepare")).toHaveLength(1);
    expect(f.transports[0]!.messages.filter((message) => message.type === "direct_start")).toHaveLength(1);
    expect(startAt - fencedAt).toBe(301_000);
    expect(phases.find((f) => f.phase === "start_ack")).toMatchObject({ previousPhaseMs: 301_000, elapsedMs: 301_000 });
    expect(phases.find((f) => f.phase === "running")).toMatchObject({ previousPhaseMs: 1250, elapsedMs: 302_250 });
    expect(admitted).toEqual([3_600_000 - 1250]);
    expect(dispatchedDeadline).toBe(16 * 60_000);
    expect(startDeadline).toBe(fencedAt + 15 * 60_000 + offset);
  } finally {
    clockSpy.mockRestore();
  }
});

async function divergedExecution(
  divergenceMs: number,
  entry: "start_ack" | "running" | "drained" | "resent",
  reconnectAfterMs = 60_000,
  prepareMs = 5_000,
) {
  let clock = 1_000_000;
  const offset = 1_700_000_000_000;
  let divergence = 0;
  let startedAtMs = 0;
  let digest = "";
  let starts = 0;
  let deadlineShift = 0;
  let reportClock = true;
  let startAfterPreparation = false;
  let preparationDeadline = 0;
  let expired = 0;
  let admittedDeadline: number | undefined;
  const admitted: number[] = [];
  const registry = new RegistryFixture();
  const executionClock = () => {
    const started = startAfterPreparation ? preparationDeadline - 15_000 : startedAtMs;
    return {
      startedAtMs: started + deadlineShift,
      durationMs: 3_600_000,
      deadlineMs: started + deadlineShift + 3_600_000,
    };
  };
  const f = fixture({
    registry,
    beforeConnect: async () => {
      clock += 1_500;
    },
    hello: { ...hello, clockSampleMs: offset + clock + 1_500 },
    options: { monotonicNow: () => clock },
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) =>
            startedAtMs === 0
              ? { ...item, state: "preparing" as const, resultDigest: null }
              : {
                  ...item,
                  state: entry === "drained" ? ("drained" as const) : ("running" as const),
                  resultDigest: entry === "drained" ? reviewAgentResultDigest(result) : null,
                  ...(entry === "drained"
                    ? {
                        drainReceipt: {
                          ...item,
                          agentId: hello.agentId,
                          environmentId: hello.environmentId,
                          agentIncarnation: hello.agentIncarnation,
                          evidence: "supervisor_drained" as const,
                        },
                      }
                    : {}),
                  ...(reportClock ? { executionClock: executionClock() } : {}),
                },
          ),
        });
      if (message.type === "status_request") {
        transport.emit({
          version: 1,
          type: "status_response",
          attemptId: message.attemptId,
          descriptorDigest: message.descriptorDigest,
          agentIncarnation: message.agentIncarnation,
          nonce: message.nonce,
          verdict: "stale",
          producerSeq: 1,
          milestoneSeq: 1,
          milestoneAgeMs: null,
          reason: "no_qualifying_progress",
          phase: "unknown",
        });
      }
      if (message.type === "direct_prepare") {
        clock += prepareMs;
        transport.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      }
      if (message.type === "direct_start" && entry === "resent" && starts++ === 0) void transport.close();
      else if (message.type === "direct_start") {
        digest = message.descriptorDigest;
        preparationDeadline = message.descriptor.deadlineMs;
        clock += 20;
        startedAtMs = offset + clock + divergence;
        clock += 30;
        if (entry === "start_ack" || entry === "resent")
          transport.emit({
            version: 1,
            type: "start_ack",
            attemptId: "attempt",
            descriptorDigest: digest,
            state: "running",
            executionClock: executionClock(),
          });
      }
    },
  });
  await f.manager.poll();
  await until(() => registry.environment.status === "ready");
  // The attachment stays up while the two hosts' clocks move apart.
  divergence = divergenceMs;
  clock += 3_600_000;
  const source = await evidence();
  registry.reserve();
  const completion = f.manager
    .execute({
      ...computeInput(source),
      executionTimeoutMs: 3_600_000,
      onExecutionAdmitted: (remaining) => {
        admitted.push(remaining);
        admittedDeadline ??= clock + remaining;
      },
      onExecutionExpired: () => expired++,
    })
    .catch((error: unknown) => error);
  if (entry === "resent") {
    await until(() => registry.environment.status === "offline");
    await Bun.sleep(5);
    clock += reconnectAfterMs;
    await f.manager.poll();
    await until(() => registry.environment.status === "ready");
  }
  if (reconnectAfterMs < 900_000 && prepareMs < 885_000) await until(() => startedAtMs > 0);
  await Bun.sleep(5);
  const transport = f.transports.at(-1)!;
  return {
    registry,
    completion,
    admitted,
    deadline: () => {
      if (admittedDeadline === undefined) throw new Error("Execution was not admitted");
      return admittedDeadline;
    },
    expired: () => expired,
    dispatched: () =>
      transport.messages
        .filter((message) => !["hello", "reconcile", "cancel"].includes(message.type))
        .map((message) => message.type),
    cancels: () => transport.messages.filter((message) => message.type === "cancel").length,
    set: (patch: { deadlineShift?: number; reportClock?: boolean; startAfterPreparation?: boolean }) => {
      deadlineShift = patch.deadlineShift ?? deadlineShift;
      reportClock = patch.reportClock ?? reportClock;
      startAfterPreparation = patch.startAfterPreparation ?? startAfterPreparation;
    },
    poll: async (elapsedMs: number, reconcile = true) => {
      clock += elapsedMs;
      const { sessions } = f.manager as unknown as { sessions: Map<string, { lastReconcile: number }> };
      for (const session of sessions.values()) session.lastReconcile = reconcile ? -Infinity : performance.now();
      await f.manager.poll();
      await Bun.sleep(5);
    },
    retained: () => retainedAttemptCount(f.manager),
    advance: (elapsedMs: number) => {
      clock += elapsedMs;
    },
    deliver: async (residentExpired = false) => {
      const delivered = residentExpired ? expiredWithoutAnalysisResult(digest) : result;
      transport.emit({
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: digest,
        agentIncarnation: "incarnation",
        result: delivered,
        resultDigest: reviewAgentResultDigest(delivered),
      });
      await Bun.sleep(5);
    },
    drain: async (withReceipt = true) => {
      transport.emit({
        version: 1,
        type: "cancel_ack",
        attemptId: "attempt",
        descriptorDigest: digest,
        state: "drained",
        ...(withReceipt
          ? {
              drainReceipt: {
                attemptId: "attempt",
                descriptorDigest: digest,
                environmentId: hello.environmentId,
                agentId: hello.agentId,
                agentIncarnation: hello.agentIncarnation,
                evidence: "supervisor_drained" as const,
              },
            }
          : {}),
      });
      await Bun.sleep(5);
    },
  };
}

for (const entry of ["start_ack", "running", "drained"] as const)
  test.each([
    -60_000, -4_000, 0, 4_000, 60_000,
  ])(`execution admitted through ${entry} survives a %i ms clock divergence`, async (divergenceMs) => {
    const run = await divergedExecution(divergenceMs, entry);
    if (entry !== "start_ack") await run.poll(10_000);
    // Remaining time is measured from the start request on the controller's own clock.
    expect(run.admitted).toEqual([3_600_000 - 50 - (entry === "start_ack" ? 0 : 10_000)]);
    await run.poll(10_000);
    expect(run.cancels()).toBe(0);
    expect(run.expired()).toBe(0);
    await run.deliver();
    expect(await run.completion).toMatchObject({ kind: "analysis_completed" });
  });

test("execution expires at the configured duration despite a lagging resident clock: poll", async () => {
  const run = await divergedExecution(-60_000, "start_ack");
  await run.poll(3_600_000 - 51);
  expect(run.expired()).toBe(0);
  run.advance(1);
  await run.poll(0, false);
  expect(run.expired()).toBe(1);
  expect(await run.completion).toBeInstanceOf(RemoteReviewEnvironmentError);
});

test("#432 a terminal result at the decision cutoff still expires despite a lagging resident clock", async () => {
  const run = await divergedExecution(-60_000, "start_ack");
  await run.poll(3_600_000 - 51);
  expect(run.expired()).toBe(0);
  run.advance(1 + 15_000);
  await run.deliver();
  expect(run.expired()).toBe(1);
  expect(await run.completion).toBeInstanceOf(RemoteReviewEnvironmentError);
});

test("#432 a terminal result at the soft deadline completes without extending despite a lagging resident clock", async () => {
  const run = await divergedExecution(-60_000, "start_ack");
  await run.poll(3_600_000 - 51);
  expect(run.expired()).toBe(0);
  run.advance(1);
  await run.deliver();
  expect(await run.completion).toMatchObject({ kind: "analysis_completed" });
  expect(run.expired()).toBe(0);
  expect(run.cancels()).toBe(0);
  expect(run.registry.extensionGrants.size).toBe(0);
});

test("a resident expiration result at the soft deadline still expires despite a lagging resident clock", async () => {
  const run = await divergedExecution(-60_000, "start_ack");
  await run.poll(3_600_000 - 51);
  expect(run.expired()).toBe(0);
  run.advance(1);
  await run.deliver(true);
  expect(run.expired()).toBe(1);
  expect(await run.completion).toBeInstanceOf(RemoteReviewEnvironmentError);
});

test.each([
  ["a changed deadline", "start_ack", { deadlineShift: 1_000 }],
  ["no clock", "start_ack", { reportClock: false }],
  ["a first start within the drain margin", "running", { startAfterPreparation: true }],
] as const)("a running executor that reports %s is cancelled", async (_name, entry, patch) => {
  const run = await divergedExecution(0, entry);
  run.set(patch);
  await run.poll(10_000);
  expect(run.cancels()).toBe(1);
  expect(run.admitted).toHaveLength(entry === "start_ack" ? 1 : 0);
  expect(run.expired()).toBe(0);
});

// A canonical expiredWithoutAnalysisResult is only an execution-deadline expiry when
// remaining < authorizationMs. With more execution budget left, the resident lost
// its authorization lease: retire the attempt without quarantining the environment.
test.each([
  ["near the deadline", 3_600_000 - 2_000, true],
  ["with 600 s remaining", 3_600_000 - 50 - 600_000, false],
  ["long before the deadline", 600_000, false],
] as const)("a resident expiry %s is classified by the execution clock", async (_name, elapsedMs, stale) => {
  const run = await divergedExecution(0, "start_ack");
  await run.poll(elapsedMs);
  expect(run.expired()).toBe(0);
  await run.deliver(true);
  expect(run.expired()).toBe(stale ? 1 : 0);
  expect(run.registry.observations.some((observation) => observation.status === "blocked")).toBeFalse();
  if (stale) {
    expect(await run.completion).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(run.registry.negatives.size).toBe(0);
  } else {
    const completion = await run.completion;
    expect(completion).toEqual({
      kind: "authorization_expired",
      reason: "Remote execution authorization expired",
      postResultDeadlinePerfNow: run.deadline(),
    });
    expect(completion).not.toBeInstanceOf(RemoteReviewEnvironmentError);
    const negative = run.registry.negatives.get("attempt");
    expect(negative).toMatchObject({
      claimToken: "attempt",
      jobId: "job",
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      outcome: { kind: "authorization_expired", reason: "Remote execution authorization expired" },
    });
    const reservationDigest = run.registry.reservations[0]!.descriptorDigest;
    if (reservationDigest === null) throw new Error("Expected a reservation descriptor digest");
    expect(negative?.descriptorDigest).toBe(reservationDigest);
    expect(negative?.resultDigest).toBe(
      reviewAgentResultDigest(expiredWithoutAnalysisResult(negative!.descriptorDigest!)),
    );
    expect(run.registry.accepted.size).toBe(0);
    expect(run.registry.environment.status).toBe("ready");
    expect(run.retained()).toBe(0);
    // The result receipt is not physical drain proof. The slot stays occupied
    // until the resident's typed drained receipt arrives; the earlier expectation
    // of immediate RELEASED here let a retry reuse a still-occupied host lane.
    expect(run.registry.reservations[0]!.state).toBe("RUNNING");
    expect(run.registry.drains.size).toBe(0);
    await run.drain(false);
    expect(run.registry.reservations[0]!.state).toBe("RUNNING");
    expect(run.registry.drains.size).toBe(0);
    await run.drain(true);
    expect(run.registry.reservations[0]!.state).toBe("RELEASED");
    expect(run.registry.drains.get("attempt")).toMatchObject({ evidence: "supervisor_drained" });
  }
});

test("authorization_expired keeps the retry slot occupied until reconciliation proves an exact drain receipt", async () => {
  const database = new ParangDatabase(":memory:");
  // Seed a queued job so the environment is observed ready with its real free lane.
  const repositories = seedControllerAttempt(database, descriptorDigest, false, "agent", false, true);
  database.sqlite.query("UPDATE compute_environments SET lane_limit=1 WHERE id='remote'").run();
  const store = repositories.computeEnvironments;
  const digests = new Map<string, string>();
  let remoteState: "running" | "drained" = "running";
  let includeDrainReceipt = false;
  const f = fixture({
    options: { ...controllerCallbacks(repositories), livenessTimeoutMs: 30_000 },
    onMessage: (message, transport) => {
      if (message.type === "reconcile") {
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => {
            const negative = repositories.readNegativeComputeResult(item.attemptId);
            return {
              ...item,
              state: remoteState,
              resultDigest: remoteState === "drained" ? (negative?.resultDigest ?? null) : null,
              ...(remoteState === "drained" && includeDrainReceipt
                ? {
                    drainReceipt: {
                      attemptId: item.attemptId,
                      descriptorDigest: item.descriptorDigest,
                      environmentId: hello.environmentId,
                      agentId: hello.agentId,
                      agentIncarnation: hello.agentIncarnation,
                      evidence: "supervisor_drained" as const,
                    },
                  }
                : {}),
            };
          }),
        });
      }
      if (message.type === "direct_prepare")
        transport.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      if (message.type === "direct_start") {
        digests.set(message.descriptor.attemptId, message.descriptorDigest);
        transport.emit({
          version: 1,
          type: "start_ack",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
        });
      }
    },
  });
  const source = await evidence();
  const forceReconcile = async () => {
    const { sessions } = f.manager as unknown as {
      sessions: Map<string, { lastReconcile: number; connecting: boolean }>;
    };
    await until(() => [...sessions.values()].every((session) => !session.connecting));
    for (const session of sessions.values()) session.lastReconcile = -Infinity;
    await f.manager.poll();
  };
  const claimAndReserve = (claimToken: string, attempt: number): boolean => {
    try {
      return database.transaction(() => {
        const claimedAt = new Date().toISOString();
        database.sqlite
          .query(
            `UPDATE review_jobs SET state='RUNNING',claim_token=?,started_at=?,heartbeat_at=?,lease_expires_at=?,error=NULL,completion_code=NULL,retry_not_before=NULL WHERE id='job'`,
          )
          .run(claimToken, claimedAt, claimedAt, new Date(Date.now() + 60_000).toISOString());
        database.sqlite
          .query(
            `INSERT INTO review_runs (id,job_id,attempt,state,started_at,environment_id) VALUES (?,'job',?,'RUNNING',?,'remote')`,
          )
          .run(claimToken, attempt, claimedAt);
        // A RUNNING claim without its reservation is a legacy claim and must
        // not expose a free lane even inside the claim transaction.
        expect(store.get("remote")?.availableLanes).toBe(0);
        if (!store.reserve({ jobId: "job", claimToken, environmentId: "remote", configurationRevision: 2 })) {
          throw new Error("reserve rejected");
        }
        return true;
      });
    } catch (error) {
      if (error instanceof Error && error.message === "reserve rejected") return false;
      throw error;
    }
  };
  try {
    await f.manager.poll();
    await until(() => store.get("remote")?.status === "ready");
    // No RUNNING claim exists yet, so the ready environment exposes its real lane.
    expect(store.get("remote")).toMatchObject({ status: "ready", onlineLanes: 1, availableLanes: 1 });
    expect(claimAndReserve("attempt", 1)).toBeTrue();
    const first = f.manager.execute(computeInput(source));
    await until(
      () => store.listReservations("remote").find((row) => row.claimToken === "attempt")?.state === "RUNNING",
    );
    const firstDigest = digests.get("attempt")!;
    const expired = expiredWithoutAnalysisResult(firstDigest);
    f.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: firstDigest,
      agentIncarnation: "incarnation",
      result: expired,
      resultDigest: reviewAgentResultDigest(expired),
    });
    expect(await first).toEqual({ kind: "authorization_expired", reason: "Remote execution authorization expired" });
    const receipt = repositories.readNegativeComputeResult("attempt");
    expect(receipt).toMatchObject({
      claimToken: "attempt",
      jobId: "job",
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      descriptorDigest: firstDigest,
      resultDigest: reviewAgentResultDigest(expired),
      outcome: { kind: "authorization_expired", reason: "Remote execution authorization expired" },
    });
    await until(() =>
      f.transports[0]!.messages.some(
        (frame) => frame.type === "result_ack" && frame.resultDigest === receipt!.resultDigest,
      ),
    );
    expect(repositories.readAcceptedComputeResult("attempt")).toBeNull();
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    expect(store.listReservations("remote")).toMatchObject([{ claimToken: "attempt", state: "RUNNING" }]);
    expect(store.get("remote")).toMatchObject({ status: "ready", onlineLanes: 1, availableLanes: 0 });

    expect(
      repositories.deferReviewJob(
        "job",
        "attempt",
        {
          kind: "runtime_failure",
          code: "review_analysis_failed",
          detail: { code: "review_analysis_failed" },
          retry: "defer",
          phase: "controller",
        },
        new Date(0).toISOString(),
      ),
    ).toBeTrue();
    expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id='job'").get()).toEqual({
      state: "QUEUED",
      claim_token: null,
    });
    expect(store.listReservations("remote")).toMatchObject([{ claimToken: "attempt", state: "RUNNING" }]);
    expect(store.get("remote")?.availableLanes).toBe(0);
    // The deferred retry claims a distinct attempt; the occupied physical slot
    // still protects the host lane before any drain evidence. Claim creation and
    // reservation share one transaction so a rejected reservation rolls back
    // without leaving a legacy RUNNING claim behind.
    expect(claimAndReserve("attempt-2", 2)).toBeFalse();
    expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id='job'").get()).toEqual({
      state: "QUEUED",
      claim_token: null,
    });
    expect(database.sqlite.query("SELECT * FROM review_runs WHERE id='attempt-2'").all()).toEqual([]);
    expect(store.get("remote")?.availableLanes).toBe(0);

    remoteState = "drained";
    includeDrainReceipt = false;
    await forceReconcile();
    await until(() => store.get("remote")?.status === "reconciling");
    expect(store.listReservations("remote")).toMatchObject([{ claimToken: "attempt", state: "RUNNING" }]);
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    expect(claimAndReserve("attempt-2", 2)).toBeFalse();
    expect(database.sqlite.query("SELECT state,claim_token FROM review_jobs WHERE id='job'").get()).toEqual({
      state: "QUEUED",
      claim_token: null,
    });

    includeDrainReceipt = true;
    await forceReconcile();
    await until(
      () => store.get("remote")?.status === "ready" && store.listReservations("remote")[0]?.state === "RELEASED",
    );
    expect(
      database.sqlite.query("SELECT evidence FROM compute_reservation_drains WHERE claim_token='attempt'").get(),
    ).toEqual({ evidence: "supervisor_drained" });
    expect(store.get("remote")).toMatchObject({ onlineLanes: 1, availableLanes: 1 });
    expect(repositories.readNegativeComputeResult("attempt")).toEqual(receipt);
    expect(repositories.readNegativeComputeResult("attempt-2")).toBeNull();
    expect(claimAndReserve("attempt-2", 2)).toBeTrue();

    const retry = f.manager.execute({ ...computeInput(source), attemptId: "attempt-2" });
    await until(
      () =>
        digests.has("attempt-2") &&
        store.listReservations("remote").find((row) => row.claimToken === "attempt-2")?.state === "RUNNING",
    );
    const secondDigest = digests.get("attempt-2")!;
    expect(secondDigest).not.toBe(firstDigest);
    f.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt-2",
      descriptorDigest: secondDigest,
      agentIncarnation: "incarnation",
      result,
      resultDigest: reviewAgentResultDigest(result),
    });
    expect(await retry).toMatchObject({ kind: "analysis_completed" });
    expect(repositories.readNegativeComputeResult("attempt")).toEqual(receipt);
    expect(repositories.readNegativeComputeResult("attempt-2")).toBeNull();
    expect(store.listReservations("remote")).toMatchObject([
      { claimToken: "attempt", state: "RELEASED" },
      { claimToken: "attempt-2", state: "RUNNING" },
    ]);
  } finally {
    await f.manager.stop();
    database.close();
  }
});

test("an execution admitted before the preparation cap survives an answer delayed past it", async () => {
  const run = await divergedExecution(0, "running");
  await run.poll(900_000, false);
  expect(run.cancels()).toBe(0);
  await run.poll(1_000);
  expect(run.admitted).toEqual([3_600_000 - 901_050]);
  await run.deliver();
  expect(await run.completion).toMatchObject({ kind: "analysis_completed" });
});

test("a start without an answer ends one reconnect grace after the preparation cap", async () => {
  const run = await divergedExecution(0, "running");
  // The start left 5 s after the dispatch fence.
  await run.poll(900_000 + 60_000 - 5_050 - 1, false);
  expect(run.cancels()).toBe(0);
  await run.poll(1, false);
  expect(run.cancels()).toBe(1);
  expect(run.admitted).toEqual([]);
  expect(run.expired()).toBe(0);
  expect(await run.completion).toBeInstanceOf(RemoteReviewEnvironmentError);
});

test.each([
  [884_999, ["direct_prepare", "direct_start"]],
  [885_000, ["direct_prepare"]],
] as const)("direct readiness after %i ms starts only before the drain margin", async (prepareMs, dispatched) => {
  const run = await divergedExecution(0, "running", 60_000, prepareMs);
  expect(run.dispatched()).toEqual([...dispatched]);
});

test("a start lost with its connection is not sent again after the preparation cap", async () => {
  const run = await divergedExecution(0, "resent", 900_000);
  expect(run.dispatched()).toEqual([]);
  await run.poll(0);
  expect(run.dispatched()).toEqual([]);
  await run.poll(60_000, false);
  expect(run.admitted).toEqual([]);
  expect(await run.completion).toBeInstanceOf(RemoteReviewEnvironmentError);
});

test("a start lost with its connection does not consume the budget of the next one", async () => {
  const run = await divergedExecution(0, "resent");
  expect(run.admitted).toEqual([3_600_000 - 50]);
  await run.deliver();
  expect(await run.completion).toMatchObject({ kind: "analysis_completed" });
});

for (const variant of ["expired", "missing", "wrong-duration"] as const) {
  test(`a first execution clock that is ${variant} cannot authorize a coalesced result`, async () => {
    const source = await evidence();
    const registry = new RegistryFixture();
    const delivered = Promise.withResolvers<void>();
    const cancel = new AbortController();
    let admitted = 0,
      expired = 0,
      now = Date.now();
    const spy = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const f = fixture({
        registry,
        onMessage: (frame, transport) => {
          if (frame.type === "reconcile") transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
          if (frame.type === "direct_prepare")
            transport.emit({
              version: 1,
              type: "direct_ready",
              attemptId: frame.descriptor.attemptId,
              descriptorDigest: frame.descriptorDigest,
            });
          if (frame.type !== "direct_start") return;
          const id = { attemptId: frame.descriptor.attemptId, descriptorDigest: frame.descriptorDigest };
          const durationMs = variant === "wrong-duration" ? 60001 : 60000;
          const executionClock = { startedAtMs: now, durationMs, deadlineMs: now + durationMs };
          if (variant === "expired") now += durationMs;
          transport.emit({
            version: 1,
            type: "start_ack",
            state: "running",
            ...id,
            ...(variant === "missing" ? {} : { executionClock }),
          });
          transport.emit({
            version: 1,
            type: "result",
            ...id,
            agentIncarnation: "incarnation",
            result,
            resultDigest: reviewAgentResultDigest(result),
          });
          delivered.resolve();
        },
      });
      await f.manager.poll();
      await until(() => registry.environment.status === "ready");
      registry.reserve();
      const outcome = f.manager
        .execute({
          ...computeInput(source, cancel.signal),
          executionTimeoutMs: 60_000,
          onExecutionAdmitted: () => admitted++,
          onExecutionExpired: () => expired++,
        })
        .catch((error: unknown) => error);
      await delivered.promise;
      await Bun.sleep(10);
      expect(admitted).toBe(0);
      expect(expired).toBe(variant === "expired" ? 1 : 0);
      expect(registry.reservations[0]!.state).not.toBe("RUNNING");
      cancel.abort();
      expect(await outcome).toBeInstanceOf(RemoteReviewEnvironmentError);
      expect(registry.negatives.size).toBe(0);
      expect(f.transports[0]!.messages.some((message) => message.type === "result_ack")).toBeFalse();
    } finally {
      spy.mockRestore();
    }
  });
}

type SoftDeadlineVerdict = "running" | "stale" | "unknown" | "terminal";
type SoftDeadlineStatusRequest = {
  readonly version: 1;
  readonly type: "status_request";
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly nonce: string;
};
type SoftDeadlineExtensionGrant = {
  readonly version: 1;
  readonly type: "extension_grant";
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly nonce: string;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly grantId: string;
  readonly extensionMs: 1_800_000;
};
type SoftDeadlineInventoryGrant = Omit<SoftDeadlineExtensionGrant, "version" | "type">;
type SoftDeadlineTimerEntry = {
  readonly handle: { unref: () => unknown };
  readonly due: number;
  readonly callback: (...args: unknown[]) => void;
  readonly args: unknown[];
};

async function softDeadlineWait(condition: () => boolean, timeoutMs = 500): Promise<boolean> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started >= timeoutMs) return false;
    await Bun.sleep(2);
  }
  return true;
}

async function softDeadlineExecution(
  input: {
    readonly executionTimeoutMs?: number;
    readonly acknowledgeExtension?: boolean;
    readonly source?: RetainedRepositoryEvidence;
    readonly logAttemptEvent?: ComputeSessionManagerOptions["logAttemptEvent"];
    readonly onStatusRequest?: (
      request: SoftDeadlineStatusRequest,
      respond: (verdict: SoftDeadlineVerdict) => void,
    ) => void;
  } = {},
) {
  const softMs = input.executionTimeoutMs ?? 3_600_000;
  let clock = 1_000;
  const offset = 1_700_000_000_000;
  let requestDigest = "";
  let softDeadlineAt: number | undefined;
  let executionClock: { startedAtMs: number; durationMs: number; deadlineMs: number } | undefined;
  const statusRequests: SoftDeadlineStatusRequest[] = [];
  const extensionGrants: SoftDeadlineExtensionGrant[] = [];
  const appliedGrants = new Map<string, SoftDeadlineInventoryGrant>();
  let expired = 0;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map<unknown, SoftDeadlineTimerEntry>();
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    await Bun.sleep(2);
  };
  const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (milliseconds !== undefined && milliseconds >= 15_000) {
      const handle: { unref: () => unknown; ref: () => unknown } = { unref: () => handle, ref: () => handle };
      timers.set(handle, { handle, due: clock + milliseconds, callback, args });
      return handle as unknown as ReturnType<typeof setTimeout>;
    }
    return originalSetTimeout(callback, milliseconds, ...args);
  }) as typeof setTimeout);
  const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
    if (timers.delete(handle)) return;
    originalClearTimeout(handle as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout);
  let timersRestored = false;
  const restoreTimers = () => {
    if (timersRestored) return;
    timersRestored = true;
    timers.clear();
    clearTimeoutSpy.mockRestore();
    setTimeoutSpy.mockRestore();
  };
  const respondOn = (transport: TransportFixture, request: SoftDeadlineStatusRequest, verdict: SoftDeadlineVerdict) => {
    transport.emit({
      version: 1,
      type: "status_response",
      attemptId: request.attemptId,
      descriptorDigest: request.descriptorDigest,
      agentIncarnation: request.agentIncarnation,
      nonce: request.nonce,
      verdict,
      producerSeq: 7,
      milestoneSeq: 3,
      milestoneAgeMs: verdict === "running" ? 1_000 : null,
      reason:
        verdict === "running"
          ? "qualifying_progress"
          : verdict === "stale"
            ? "no_qualifying_progress"
            : verdict === "terminal"
              ? "terminal_result"
              : "missing",
      phase: verdict === "running" ? "awaiting_children" : verdict === "terminal" ? "terminal" : "unknown",
    });
  };
  let setupFixture: ReturnType<typeof fixture> | undefined;
  const setup = async () => {
    const f = fixture({
      hello: { ...hello, clockSampleMs: offset + clock },
      options: {
        monotonicNow: () => clock,
        responseTimeoutMs: 500,
        livenessTimeoutMs: 500,
        reconnectBaseMs: 1,
        reconnectMaxMs: 2,
        random: () => 0.5,
        ...(input.logAttemptEvent === undefined ? {} : { logAttemptEvent: input.logAttemptEvent }),
      },
      onMessage: (message, transport) => {
        if (message.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((attempt) => ({
              ...attempt,
              state: executionClock === undefined ? ("preparing" as const) : ("running" as const),
              resultDigest: null,
              ...(executionClock === undefined ? {} : { executionClock }),
              ...(appliedGrants.has(attempt.attemptId)
                ? { extensionGrant: appliedGrants.get(attempt.attemptId)! }
                : {}),
            })),
          });
        if (message.type === "direct_prepare")
          transport.emit({
            version: 1,
            type: "direct_ready",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
          });
        if (message.type === "direct_start") {
          requestDigest = message.descriptorDigest;
          executionClock = {
            startedAtMs: offset + clock,
            durationMs: softMs,
            deadlineMs: offset + clock + softMs,
          };
          transport.emit({
            version: 1,
            type: "start_ack",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: requestDigest,
            state: "running",
            executionClock,
          });
        }
        const type = (message as { type: string }).type;
        if (type === "status_request") {
          const request = message as unknown as SoftDeadlineStatusRequest;
          statusRequests.push(request);
          input.onStatusRequest?.(request, (verdict) => respondOn(transport, request, verdict));
        } else if (type === "extension_grant") {
          const grant = message as unknown as SoftDeadlineExtensionGrant;
          extensionGrants.push(grant);
          const applied: SoftDeadlineInventoryGrant = {
            attemptId: grant.attemptId,
            descriptorDigest: grant.descriptorDigest,
            agentIncarnation: grant.agentIncarnation,
            nonce: grant.nonce,
            producerSeq: grant.producerSeq,
            milestoneSeq: grant.milestoneSeq,
            grantId: grant.grantId,
            extensionMs: grant.extensionMs,
          };
          appliedGrants.set(grant.attemptId, applied);
          if (input.acknowledgeExtension === false) return;
          transport.emit({
            version: 1,
            type: "extension_ack",
            ...applied,
          });
        }
      },
    });
    setupFixture = f;
    await f.manager.poll();
    await until(() => f.registry.environment.status === "ready");
    f.registry.reserve();
    const abort = new AbortController();
    const completion = f.manager
      .execute({
        ...computeInput(input.source ?? (await evidence()), abort.signal),
        executionTimeoutMs: softMs,
        onExecutionAdmitted: (remaining) => {
          softDeadlineAt ??= clock + remaining;
        },
        onExecutionExpired: () => {
          expired += 1;
        },
      })
      .catch((error: unknown) => error);
    await until(
      () =>
        executionClock !== undefined && f.registry.reservations[0]!.state === "RUNNING" && softDeadlineAt !== undefined,
    );
    await flush();
    return { f, abort, completion };
  };
  const { f, abort, completion } = await setup().catch(async (error: unknown) => {
    try {
      await setupFixture?.manager.stop().catch(() => {});
    } finally {
      restoreTimers();
    }
    throw error;
  });
  const fireDue = async (): Promise<void> => {
    for (;;) {
      const next = [...timers.values()]
        .filter((entry) => entry.due <= clock)
        .sort((left, right) => left.due - right.due)[0];
      if (next === undefined) break;
      timers.delete(next.handle);
      next.callback(...next.args);
      await flush();
    }
  };
  const skipReconcile = () => {
    const { sessions } = f.manager as unknown as { sessions: Map<string, { lastReconcile: number }> };
    for (const session of sessions.values()) session.lastReconcile = performance.now();
  };
  const advance = async (milliseconds: number, poll = true): Promise<void> => {
    if (milliseconds < 0) throw new Error("Fake deadline clock cannot move backwards");
    clock += milliseconds;
    await flush();
    await fireDue();
    if (poll) {
      skipReconcile();
      await f.manager.poll();
      await flush();
      await fireDue();
    }
    await flush();
  };
  const advanceTo = async (target: number, poll = true): Promise<void> => {
    if (target < clock) throw new Error("Fake deadline clock cannot move backwards");
    await advance(target - clock, poll);
  };
  const setClockWithoutFiringTimers = async (target: number): Promise<void> => {
    if (target < clock) throw new Error("Fake deadline clock cannot move backwards");
    clock = target;
    await flush();
  };
  return {
    ...f,
    abort,
    completion,
    statusRequests,
    extensionGrants,
    flush,
    advance,
    advanceTo,
    setClockWithoutFiringTimers,
    pendingTimerDueTimes: () => [...timers.values()].map((entry) => entry.due),
    clock: () => clock,
    softDeadlineAt: () => {
      if (softDeadlineAt === undefined) throw new Error("Execution was not admitted");
      return softDeadlineAt;
    },
    deliveryDigest: () => requestDigest,
    expired: () => expired,
    cancels: () =>
      f.transports
        .flatMap((transport) => transport.messages)
        .filter((message) => (message as { type: string }).type === "cancel"),
    messageTypes: () =>
      f.transports.flatMap((transport) => transport.messages.map((message) => (message as { type: string }).type)),
    respond: (verdict: SoftDeadlineVerdict, request = statusRequests.at(-1)) => {
      if (request === undefined) throw new Error("No outstanding status request");
      respondOn(f.transports[0]!, request, verdict);
    },
    deliverResult: () => {
      f.transports[0]!.emit({
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: requestDigest,
        agentIncarnation: "incarnation",
        result,
        resultDigest: reviewAgentResultDigest(result),
      });
    },
    dispose: async () => {
      try {
        await f.manager.stop().catch(() => {});
        await flush();
      } finally {
        restoreTimers();
      }
    },
  };
}

test("#268 an SSH soft-deadline decision holds before abort, grants one extension, and hard-stops at the exact 90-minute limit", async () => {
  const run = await softDeadlineExecution({ onStatusRequest: () => {} });
  try {
    let settled = false;
    void run.completion.then(() => {
      settled = true;
    });
    const soft = run.softDeadlineAt();
    const hard = soft + 30 * 60_000;
    await run.advanceTo(soft - 1);
    expect(run.statusRequests).toHaveLength(0);
    expect(run.cancels()).toHaveLength(0);
    expect(run.expired()).toBe(0);
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    expect(run.statusRequests[0]).toMatchObject({
      attemptId: "attempt",
      descriptorDigest: run.deliveryDigest(),
      agentIncarnation: "incarnation",
    });
    expect(run.statusRequests[0]!.nonce).toBeTruthy();
    expect(run.cancels()).toHaveLength(0);
    expect(run.expired()).toBe(0);
    expect(settled).toBeFalse();
    await run.advance(10_000, false);
    expect(run.cancels()).toHaveLength(0);
    expect(run.expired()).toBe(0);
    expect(settled).toBeFalse();
    expect(run.extensionGrants).toHaveLength(0);
    run.respond("running");
    expect(await softDeadlineWait(() => run.extensionGrants.length === 1)).toBeTrue();
    expect(run.extensionGrants[0]).toMatchObject({
      attemptId: "attempt",
      descriptorDigest: run.deliveryDigest(),
      agentIncarnation: "incarnation",
    });
    run.respond("running");
    await run.flush();
    await Bun.sleep(10);
    expect(run.extensionGrants).toHaveLength(1);
    await run.advanceTo(hard - 1, false);
    expect(run.cancels()).toHaveLength(0);
    expect(run.expired()).toBe(0);
    expect(settled).toBeFalse();
    await run.advanceTo(hard);
    expect(await softDeadlineWait(() => run.cancels().length > 0 || run.expired() > 0)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    expect(run.extensionGrants).toHaveLength(1);
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(settled).toBeTrue();
  } finally {
    await run.dispose();
  }
});

test.each([
  "stale",
  "unknown",
] as const)("#268 an SSH %s soft-deadline verdict cancels without extending", async (verdict) => {
  const run = await softDeadlineExecution({ onStatusRequest: (_request, respond) => respond(verdict) });
  try {
    let settled = false;
    void run.completion.then(() => {
      settled = true;
    });
    const soft = run.softDeadlineAt();
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    await run.flush();
    await Bun.sleep(10);
    expect(run.extensionGrants).toHaveLength(0);
    await run.advanceTo(soft + 15_000);
    expect(run.extensionGrants).toHaveLength(0);
    expect(run.cancels().length + run.expired()).toBeGreaterThan(0);
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(run.statusRequests).toHaveLength(1);
    expect(settled).toBeTrue();
  } finally {
    await run.dispose();
  }
});

test("#268 an unknown SSH soft-deadline check cancels exactly at the 15-second decision boundary", async () => {
  const run = await softDeadlineExecution({ onStatusRequest: () => {} });
  try {
    let settled = false;
    void run.completion.then(() => {
      settled = true;
    });
    const soft = run.softDeadlineAt();
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    expect(run.cancels()).toHaveLength(0);
    await run.advanceTo(soft + 15_000 - 1);
    expect(run.cancels()).toHaveLength(0);
    expect(run.expired()).toBe(0);
    expect(settled).toBeFalse();
    await run.advanceTo(soft + 15_000);
    expect(await softDeadlineWait(() => run.cancels().length > 0 || run.expired() > 0)).toBeTrue();
    expect(run.extensionGrants).toHaveLength(0);
    expect(run.statusRequests).toHaveLength(1);
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(settled).toBeTrue();
  } finally {
    await run.dispose();
  }
});

test("#268 Stop racing an SSH soft-deadline decision wins over a late running verdict", async () => {
  const run = await softDeadlineExecution({ onStatusRequest: () => {} });
  try {
    let settled = false;
    void run.completion.then(() => {
      settled = true;
    });
    const soft = run.softDeadlineAt();
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    expect(settled).toBeFalse();
    run.abort.abort();
    expect(await softDeadlineWait(() => settled)).toBeTrue();
    run.respond("running");
    await run.flush();
    await run.advanceTo(soft + 30 * 60_000);
    expect(run.extensionGrants).toHaveLength(0);
    expect(run.statusRequests).toHaveLength(1);
    expect(run.messageTypes().filter((type) => type === "direct_start")).toHaveLength(1);
    const outcome = await run.completion;
    expect(outcome).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(String((outcome as Error).message)).toContain("cancelled");
  } finally {
    await run.dispose();
  }
});

test("#268 a terminal SSH result during the soft-deadline decision completes normally and is never extended", async () => {
  const run = await softDeadlineExecution({ onStatusRequest: () => {} });
  try {
    const soft = run.softDeadlineAt();
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    expect(run.cancels()).toHaveLength(0);
    run.deliverResult();
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).toMatchObject({ kind: "analysis_completed" });
    expect(run.extensionGrants).toHaveLength(0);
    expect(run.cancels()).toHaveLength(0);
    expect(run.expired()).toBe(0);
    run.respond("running");
    await run.flush();
    await run.advanceTo(soft + 30 * 60_000);
    expect(run.extensionGrants).toHaveLength(0);
    expect(run.statusRequests).toHaveLength(1);
    expect(run.messageTypes().filter((type) => type === "direct_start")).toHaveLength(1);
  } finally {
    await run.dispose();
  }
});

test("#432 a result-first terminal result just past the soft deadline opens the decision window and is accepted without extending", async () => {
  const progressEvents: Readonly<Record<string, unknown>>[] = [];
  const run = await softDeadlineExecution({
    onStatusRequest: () => {},
    logAttemptEvent: (event, fields) => {
      if (event === "compute_attempt_progress_decision") progressEvents.push(fields);
    },
  });
  try {
    const soft = run.softDeadlineAt();
    await run.setClockWithoutFiringTimers(soft + 1);
    expect(run.pendingTimerDueTimes()).toContain(soft);
    expect(run.statusRequests).toHaveLength(0);
    run.deliverResult();
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).toMatchObject({ kind: "analysis_completed" });
    expect(run.expired()).toBe(0);
    expect(run.cancels()).toHaveLength(0);
    expect(run.extensionGrants).toHaveLength(0);
    expect(
      progressEvents.some(
        (event) =>
          event.stage === "request" && event.softDeadlineAtMs === soft && event.decisionDeadlineAtMs === soft + 15_000,
      ),
    ).toBeTrue();
    await run.flush();
    expect(run.pendingTimerDueTimes()).toHaveLength(0);
  } finally {
    await run.dispose();
  }
});

test("#432 timer-first and result-first terminal results at the soft deadline produce the same accepted outcome", async () => {
  // A shared retained graph keeps both runs on the same descriptor digest.
  const source = await evidence();
  const runScenario = async (timerFirst: boolean) => {
    const run = await softDeadlineExecution({ onStatusRequest: () => {}, source });
    try {
      const soft = run.softDeadlineAt();
      if (timerFirst) {
        await run.advanceTo(soft);
        expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
        run.deliverResult();
      } else {
        await run.setClockWithoutFiringTimers(soft + 1);
        run.deliverResult();
        expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
      }
      const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
      return {
        outcome,
        expired: run.expired(),
        cancels: run.cancels().length,
        extensionGrants: run.extensionGrants.length,
        statusRequests: run.statusRequests.length,
        pendingTimers: run.pendingTimerDueTimes().length,
      };
    } finally {
      await run.dispose();
    }
  };
  const resultFirst = await runScenario(false);
  const timerFirst = await runScenario(true);
  expect(resultFirst.outcome).toMatchObject({ kind: "analysis_completed" });
  expect(timerFirst.outcome).toMatchObject({ kind: "analysis_completed" });
  expect(resultFirst.outcome).toEqual(timerFirst.outcome);
  for (const run of [resultFirst, timerFirst]) {
    expect(run.expired).toBe(0);
    expect(run.cancels).toBe(0);
    expect(run.extensionGrants).toBe(0);
    expect(run.statusRequests).toBe(1);
    expect(run.pendingTimers).toBe(0);
  }
});

test.each([
  ["at", 0],
  ["after", 1],
] as const)("#432 a result-first terminal result %s the decision cutoff still expires without opening a decision window", async (when, offset) => {
  const run = await softDeadlineExecution({ onStatusRequest: () => {} });
  try {
    const soft = run.softDeadlineAt();
    await run.setClockWithoutFiringTimers(soft + 15_000 + offset);
    run.deliverResult();
    expect(await softDeadlineWait(() => run.expired() === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(0);
    expect(run.extensionGrants).toHaveLength(0);
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(run.pendingTimerDueTimes()).toHaveLength(0);
  } finally {
    await run.dispose();
  }
});

test.each([
  ["at", 0],
  ["after", 1],
] as const)("#432 an unacknowledged extension cutoff still expires when a terminal result arrives %s the cutoff", async (when, offset) => {
  const run = await softDeadlineExecution({ onStatusRequest: () => {}, acknowledgeExtension: false });
  try {
    const soft = run.softDeadlineAt();
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    run.respond("running");
    expect(await softDeadlineWait(() => run.extensionGrants.length === 1)).toBeTrue();
    await run.flush();
    expect(run.expired()).toBe(0);
    expect(run.pendingTimerDueTimes()).toContain(soft + 15_000);
    await run.setClockWithoutFiringTimers(soft + 15_000 + offset);
    run.deliverResult();
    expect(await softDeadlineWait(() => run.expired() === 1)).toBeTrue();
    expect(run.extensionGrants).toHaveLength(1);
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(run.pendingTimerDueTimes()).toHaveLength(0);
  } finally {
    await run.dispose();
  }
});

test("#419 writer-lock wait across extension decision cutoff must not persist or adopt a late grant without resident ack", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-grant-cutoff-"));
  roots.push(root);
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const repositories = seedControllerAttempt(database, descriptorDigest, false);
  const initialNow = Date.now();
  database.sqlite
    .query("UPDATE repositories SET review_config_id=?,policy_digest=? WHERE id='repo'")
    .run("c".repeat(64), policyDigest);
  database.sqlite
    .query("UPDATE review_jobs SET policy_digest=?,lease_expires_at=? WHERE id='job'")
    .run(policyDigest, new Date(initialNow + 10 * 60_000).toISOString());
  database.sqlite.exec(`UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL,
      configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native')`);
  const softMs = 3_600_000;
  const decisionWindowMs = 15_000;
  const decisionMarginMs = 100;
  const holdLockMs = 750;
  let frozenNow = initialNow + 1_000;
  let live = false;
  let liveOrigin = 0;
  const currentNow = (): number => frozenNow + (live ? Math.floor(performance.now() - liveOrigin) : 0);
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map<unknown, SoftDeadlineTimerEntry>();
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    await Bun.sleep(2);
  };
  const clockSpy = spyOn(Date, "now").mockImplementation(currentNow);
  const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (milliseconds !== undefined && milliseconds >= 15_000) {
      const handle: { unref: () => unknown; ref: () => unknown } = { unref: () => handle, ref: () => handle };
      timers.set(handle, { handle, due: currentNow() + milliseconds, callback, args });
      return handle as unknown as ReturnType<typeof setTimeout>;
    }
    return originalSetTimeout(callback, milliseconds, ...args);
  }) as typeof setTimeout);
  const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
    if (timers.delete(handle)) return;
    originalClearTimeout(handle as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout);
  let executionClock: { startedAtMs: number; durationMs: number; deadlineMs: number } | undefined;
  let admittedSoftDeadlineAt: number | undefined;
  let expired = 0;
  let residentLateRejections = 0;
  let extensionAcks = 0;
  let lockResult:
    | {
        readonly inputNow: number;
        readonly softDeadlineMs: number;
        readonly waitedMs: number;
        readonly afterNow: number;
      }
    | undefined;
  const statusRequests: Extract<ReviewAgentMessage, { type: "status_request" }>[] = [];
  const extensionGrants: Extract<ReviewAgentMessage, { type: "extension_grant" }>[] = [];
  const progressEvents: Readonly<Record<string, unknown>>[] = [];
  const abort = new AbortController();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let sessionFixture: ReturnType<typeof fixture> | undefined;
  try {
    const source = await evidence();
    const f = fixture({
      hello: { ...hello, clockSampleMs: currentNow() },
      options: {
        ...controllerCallbacks(repositories),
        monotonicNow: currentNow,
        responseTimeoutMs: 2_000,
        livenessTimeoutMs: 30_000,
        reconnectBaseMs: 1,
        reconnectMaxMs: 2,
        random: () => 0.5,
        logAttemptEvent: (event, fields) => {
          if (event === "compute_attempt_progress_decision") progressEvents.push(fields);
        },
        recordExecutionExtension: (input) => {
          const inputNow = input.now!;
          const waitStartedAt = performance.now();
          liveOrigin = performance.now();
          live = true;
          const record = repositories.recordReviewExtensionGrant(input);
          const waitedMs = performance.now() - waitStartedAt;
          const afterNow = currentNow();
          frozenNow = afterNow;
          live = false;
          lockResult = {
            inputNow,
            softDeadlineMs: input.softDeadlineMs,
            waitedMs,
            afterNow,
          };
          return record;
        },
      },
      onMessage: (message, transport) => {
        if (message.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((attempt) => ({
              ...attempt,
              state: executionClock === undefined ? ("preparing" as const) : ("running" as const),
              resultDigest: null,
              ...(executionClock === undefined ? {} : { executionClock }),
            })),
          });
        if (message.type === "direct_prepare")
          transport.emit({
            version: 1,
            type: "direct_ready",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
          });
        if (message.type === "direct_start") {
          const startedAtMs = currentNow();
          executionClock = { startedAtMs, durationMs: softMs, deadlineMs: startedAtMs + softMs };
          transport.emit({
            version: 1,
            type: "start_ack",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
            state: "running",
            executionClock,
          });
        }
        if (message.type === "status_request") statusRequests.push(message);
        if (message.type === "extension_grant") {
          extensionGrants.push(message);
          if (admittedSoftDeadlineAt !== undefined && currentNow() > admittedSoftDeadlineAt + decisionWindowMs) {
            residentLateRejections += 1;
            return;
          }
          extensionAcks += 1;
          transport.emit({
            version: 1,
            type: "extension_ack",
            attemptId: message.attemptId,
            descriptorDigest: message.descriptorDigest,
            agentIncarnation: message.agentIncarnation,
            nonce: message.nonce,
            producerSeq: message.producerSeq,
            milestoneSeq: message.milestoneSeq,
            grantId: message.grantId,
            extensionMs: message.extensionMs,
          });
        }
      },
    });
    sessionFixture = f;
    await f.manager.poll();
    await until(() => repositories.computeEnvironments.get("remote")?.status === "ready");
    const completion = f.manager
      .execute({
        ...computeInput(source, abort.signal),
        executionTimeoutMs: softMs,
        onExecutionAdmitted: (remaining) => {
          admittedSoftDeadlineAt ??= currentNow() + remaining;
        },
        onExecutionExpired: () => {
          expired += 1;
        },
      })
      .catch((error: unknown) => error);
    void completion;
    await until(
      () =>
        executionClock !== undefined &&
        repositories.computeEnvironments.listReservations("remote")[0]?.state === "RUNNING" &&
        admittedSoftDeadlineAt !== undefined,
    );
    await flush();
    const soft = admittedSoftDeadlineAt!;
    const fireDue = async (): Promise<void> => {
      for (;;) {
        const next = [...timers.values()]
          .filter((entry) => entry.due <= currentNow())
          .sort((left, right) => left.due - right.due)[0];
        if (next === undefined) break;
        timers.delete(next.handle);
        next.callback(...next.args);
        await flush();
      }
    };
    frozenNow = soft;
    await flush();
    await fireDue();
    await flush();
    await until(() => statusRequests.length === 1);
    const lockedScript = `
const { Database } = await import("bun:sqlite");
const db = new Database(process.env.DB_PATH);
db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
console.log("locked");
await Bun.sleep(Number(process.env.HOLD_MS));
db.exec("ROLLBACK");
db.close();
`;
    child = Bun.spawn([process.execPath, "-e", lockedScript], {
      env: { ...process.env, DB_PATH: path, HOLD_MS: String(holdLockMs) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = child.stdout;
    if (stdout === undefined || typeof stdout === "number") throw new Error("writer-lock stdout unavailable");
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let lockedOutput = "";
    while (!lockedOutput.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value !== undefined) lockedOutput += decoder.decode(chunk.value, { stream: true });
    }
    expect(lockedOutput).toContain("locked");
    frozenNow = soft + decisionWindowMs - decisionMarginMs;
    const request = statusRequests[0]!;
    f.transports[0]!.emit({
      version: 1,
      type: "status_response",
      attemptId: request.attemptId,
      descriptorDigest: request.descriptorDigest,
      agentIncarnation: request.agentIncarnation,
      nonce: request.nonce,
      verdict: "running",
      producerSeq: 7,
      milestoneSeq: 3,
      milestoneAgeMs: 1_000,
      reason: "qualifying_progress",
      phase: "awaiting_children",
    });
    await until(() => lockResult !== undefined);
    await until(() => progressEvents.some((event) => "granted" in event));
    await flush();
    const settledLock = lockResult!;
    expect(settledLock.inputNow).toBeLessThanOrEqual(settledLock.softDeadlineMs + decisionWindowMs);
    expect(settledLock.waitedMs).toBeGreaterThan(decisionMarginMs);
    expect(settledLock.inputNow + Math.ceil(settledLock.waitedMs)).toBeGreaterThan(
      settledLock.softDeadlineMs + decisionWindowMs,
    );
    expect(settledLock.afterNow).toBeGreaterThan(soft + decisionWindowMs);
    expect(repositories.getReviewExtensionDecision("job", "attempt")).toEqual({
      status: "rejected",
      reason: "expired_decision_window",
    });
    expect(repositories.getReviewExtensionGrant("job", "attempt")).toBeNull();
    expect(extensionGrants).toHaveLength(0);
    expect(residentLateRejections).toBe(0);
    expect(extensionAcks).toBe(0);
    expect(progressEvents.some((event) => event.granted === true)).toBeFalse();
    expect([...timers.values()].some((entry) => entry.due === soft + 30 * 60_000)).toBeFalse();
    expect(expired).toBe(1);
  } finally {
    abort.abort();
    if (sessionFixture !== undefined) await sessionFixture.manager.stop().catch(() => {});
    await flush().catch(() => {});
    clearTimeoutSpy.mockRestore();
    setTimeoutSpy.mockRestore();
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    if (child !== undefined) await child.exited.catch(() => {});
    clockSpy.mockRestore();
    database.close();
  }
}, 15_000);

test("#420 forward wall-clock jump during writer-lock wait cannot expire an in-window monotonic extension at the decision cutoff", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-wall-jump-cutoff-"));
  roots.push(root);
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const repositories = seedControllerAttempt(database, descriptorDigest, false);
  const initialNow = Date.now();
  database.sqlite
    .query("UPDATE repositories SET review_config_id=?,policy_digest=? WHERE id='repo'")
    .run("c".repeat(64), policyDigest);
  database.sqlite
    .query("UPDATE review_jobs SET policy_digest=?,lease_expires_at=? WHERE id='job'")
    .run(policyDigest, new Date(initialNow + 10 * 60_000).toISOString());
  database.sqlite.exec(`UPDATE compute_environment_reservations SET state='RESERVED',descriptor_digest=NULL,
      configuration_json=json_set(configuration_json,'$.effectiveExecutionMode','native')`);
  const softMs = 3_600_000;
  const decisionWindowMs = 15_000;
  const inWindowOffsetMs = 5_000;
  const waitMarginMs = 100;
  const holdLockMs = 750;
  const wallForwardJumpDelayMs = waitMarginMs;
  const wallForwardJumpMs = decisionWindowMs;
  const realPerformanceNow = performance.now.bind(performance);
  let frozenMonotonicMs = initialNow + 1_000;
  let monotonicLive = false;
  let monotonicOrigin = 0;
  const currentMonotonic = (): number =>
    frozenMonotonicMs + (monotonicLive ? Math.floor(realPerformanceNow() - monotonicOrigin) : 0);
  let frozenWallMs = initialNow + 1_000;
  let wallLive = false;
  let wallOrigin = 0;
  let wallForwardJumpStartedAt: number | undefined;
  const wallNow = (): number => {
    const at = realPerformanceNow();
    const wall = frozenWallMs + (wallLive ? Math.floor(at - wallOrigin) : 0);
    return wallForwardJumpStartedAt !== undefined && at - wallForwardJumpStartedAt >= wallForwardJumpDelayMs
      ? wall + wallForwardJumpMs
      : wall;
  };
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map<unknown, SoftDeadlineTimerEntry>();
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    await Bun.sleep(2);
  };
  const clockSpy = spyOn(Date, "now").mockImplementation(wallNow);
  const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (milliseconds !== undefined && milliseconds >= 15_000) {
      const handle: { unref: () => unknown; ref: () => unknown } = { unref: () => handle, ref: () => handle };
      timers.set(handle, { handle, due: currentMonotonic() + milliseconds, callback, args });
      return handle as unknown as ReturnType<typeof setTimeout>;
    }
    return originalSetTimeout(callback, milliseconds, ...args);
  }) as typeof setTimeout);
  const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
    if (timers.delete(handle)) return;
    originalClearTimeout(handle as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout);
  let executionClock: { startedAtMs: number; durationMs: number; deadlineMs: number } | undefined;
  let admittedSoftDeadlineAt: number | undefined;
  let expired = 0;
  let residentLateRejections = 0;
  let extensionAcks = 0;
  let lockResult:
    | {
        readonly inputNow: number;
        readonly softDeadlineMs: number;
        readonly waitedMs: number;
        readonly wallBeforeWaitMs: number;
        readonly wallAfterMs: number;
        readonly monotonicAfterMs: number;
      }
    | undefined;
  const statusRequests: Extract<ReviewAgentMessage, { type: "status_request" }>[] = [];
  const extensionGrants: Extract<ReviewAgentMessage, { type: "extension_grant" }>[] = [];
  const progressEvents: Readonly<Record<string, unknown>>[] = [];
  const ackEvents: Readonly<Record<string, unknown>>[] = [];
  const abort = new AbortController();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let sessionFixture: ReturnType<typeof fixture> | undefined;
  try {
    const source = await evidence();
    const f = fixture({
      hello: { ...hello, clockSampleMs: currentMonotonic() },
      options: {
        ...controllerCallbacks(repositories),
        monotonicNow: currentMonotonic,
        responseTimeoutMs: 2_000,
        livenessTimeoutMs: 30_000,
        reconnectBaseMs: 1,
        reconnectMaxMs: 2,
        random: () => 0.5,
        logAttemptEvent: (event, fields) => {
          if (event === "compute_attempt_progress_decision") progressEvents.push(fields);
          if (event === "compute_attempt_extension_ack") ackEvents.push(fields);
        },
        recordExecutionExtension: (input) => {
          const inputNow = input.now!;
          const waitStartedAt = realPerformanceNow();
          const wallBeforeWaitMs = Date.now();
          monotonicOrigin = realPerformanceNow();
          monotonicLive = true;
          wallOrigin = realPerformanceNow();
          wallLive = true;
          wallForwardJumpStartedAt = realPerformanceNow();
          // #429 records the monotonic classify cost added to the supplied decision
          // time. Keep the real clock through the writer-lock wait so
          // freshDecisionNowMs includes that elapsed time, then pin it at the
          // post-lock instant once the immediate transaction is acquired. The
          // in-transaction classify cost is therefore 0 and the exact grantedAtMs
          // assertion cannot drift by a real millisecond.
          let postLockMonotonicMs: number | undefined;
          const deterministicClock = spyOn(performance, "now").mockImplementation(() =>
            postLockMonotonicMs === undefined ? realPerformanceNow() : postLockMonotonicMs,
          );
          const transaction = database.transaction.bind(database);
          const writerLock = spyOn(database, "transaction").mockImplementation(
            <T>(operation: () => T): T =>
              transaction(() => {
                postLockMonotonicMs = realPerformanceNow();
                return operation();
              }),
          );
          let record: ReturnType<typeof repositories.recordReviewExtensionGrant>;
          try {
            record = repositories.recordReviewExtensionGrant(input);
          } finally {
            writerLock.mockRestore();
            deterministicClock.mockRestore();
          }
          const waitedMs = realPerformanceNow() - waitStartedAt;
          const monotonicAfterMs = currentMonotonic();
          const wallAfterMs = wallNow();
          wallForwardJumpStartedAt = undefined;
          monotonicLive = false;
          wallLive = false;
          frozenMonotonicMs = monotonicAfterMs;
          frozenWallMs = wallAfterMs;
          lockResult = {
            inputNow,
            softDeadlineMs: input.softDeadlineMs,
            waitedMs,
            wallBeforeWaitMs,
            wallAfterMs,
            monotonicAfterMs,
          };
          return record;
        },
      },
      onMessage: (message, transport) => {
        if (message.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((attempt) => ({
              ...attempt,
              state: executionClock === undefined ? ("preparing" as const) : ("running" as const),
              resultDigest: null,
              ...(executionClock === undefined ? {} : { executionClock }),
            })),
          });
        if (message.type === "direct_prepare")
          transport.emit({
            version: 1,
            type: "direct_ready",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
          });
        if (message.type === "direct_start") {
          const startedAtMs = currentMonotonic();
          executionClock = { startedAtMs, durationMs: softMs, deadlineMs: startedAtMs + softMs };
          transport.emit({
            version: 1,
            type: "start_ack",
            attemptId: message.descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
            state: "running",
            executionClock,
          });
        }
        if (message.type === "status_request") statusRequests.push(message);
        if (message.type === "extension_grant") {
          extensionGrants.push(message);
          if (admittedSoftDeadlineAt !== undefined && currentMonotonic() > admittedSoftDeadlineAt + decisionWindowMs) {
            residentLateRejections += 1;
            return;
          }
          extensionAcks += 1;
          transport.emit({
            version: 1,
            type: "extension_ack",
            attemptId: message.attemptId,
            descriptorDigest: message.descriptorDigest,
            agentIncarnation: message.agentIncarnation,
            nonce: message.nonce,
            producerSeq: message.producerSeq,
            milestoneSeq: message.milestoneSeq,
            grantId: message.grantId,
            extensionMs: message.extensionMs,
          });
        }
      },
    });
    sessionFixture = f;
    await f.manager.poll();
    await until(() => repositories.computeEnvironments.get("remote")?.status === "ready");
    const completion = f.manager
      .execute({
        ...computeInput(source, abort.signal),
        executionTimeoutMs: softMs,
        onExecutionAdmitted: (remaining) => {
          admittedSoftDeadlineAt ??= currentMonotonic() + remaining;
        },
        onExecutionExpired: () => {
          expired += 1;
        },
      })
      .catch((error: unknown) => error);
    void completion;
    await until(
      () =>
        executionClock !== undefined &&
        repositories.computeEnvironments.listReservations("remote")[0]?.state === "RUNNING" &&
        admittedSoftDeadlineAt !== undefined,
    );
    await flush();
    const soft = admittedSoftDeadlineAt!;
    const fireDue = async (): Promise<void> => {
      for (;;) {
        const next = [...timers.values()]
          .filter((entry) => entry.due <= currentMonotonic())
          .sort((left, right) => left.due - right.due)[0];
        if (next === undefined) break;
        timers.delete(next.handle);
        next.callback(...next.args);
        await flush();
      }
    };
    frozenMonotonicMs = soft;
    frozenWallMs = soft;
    await flush();
    await fireDue();
    await flush();
    await until(() => statusRequests.length === 1);
    const lockedScript = `
const { Database } = await import("bun:sqlite");
const db = new Database(process.env.DB_PATH);
db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
console.log("locked");
await Bun.sleep(Number(process.env.HOLD_MS));
db.exec("ROLLBACK");
db.close();
`;
    child = Bun.spawn([process.execPath, "-e", lockedScript], {
      env: { ...process.env, DB_PATH: path, HOLD_MS: String(holdLockMs) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = child.stdout;
    if (stdout === undefined || typeof stdout === "number") throw new Error("writer-lock stdout unavailable");
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let lockedOutput = "";
    while (!lockedOutput.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value !== undefined) lockedOutput += decoder.decode(chunk.value, { stream: true });
    }
    expect(lockedOutput).toContain("locked");
    frozenMonotonicMs = soft + inWindowOffsetMs;
    frozenWallMs = soft + inWindowOffsetMs;
    const request = statusRequests[0]!;
    f.transports[0]!.emit({
      version: 1,
      type: "status_response",
      attemptId: request.attemptId,
      descriptorDigest: request.descriptorDigest,
      agentIncarnation: request.agentIncarnation,
      nonce: request.nonce,
      verdict: "running",
      producerSeq: 7,
      milestoneSeq: 3,
      milestoneAgeMs: 1_000,
      reason: "qualifying_progress",
      phase: "awaiting_children",
    });
    await until(() => lockResult !== undefined);
    await until(
      () => ackEvents.length > 0 || repositories.getReviewExtensionDecision("job", "attempt")?.status === "rejected",
    );
    await flush();
    const settledLock = lockResult!;
    expect(settledLock.inputNow).toBeGreaterThanOrEqual(soft);
    expect(settledLock.inputNow).toBeLessThan(soft + decisionWindowMs);
    expect(settledLock.waitedMs).toBeGreaterThan(waitMarginMs);
    expect(settledLock.inputNow + Math.ceil(settledLock.waitedMs)).toBeLessThan(soft + decisionWindowMs);
    expect(settledLock.monotonicAfterMs).toBeGreaterThan(settledLock.inputNow);
    expect(settledLock.monotonicAfterMs).toBeLessThan(soft + decisionWindowMs);
    expect(settledLock.wallBeforeWaitMs).toBeLessThan(soft + decisionWindowMs);
    expect(settledLock.wallAfterMs).toBeGreaterThan(soft + decisionWindowMs);
    expect(repositories.getReviewExtensionDecision("job", "attempt")).toMatchObject({ status: "granted" });
    expect(repositories.getReviewExtensionGrant("job", "attempt")).toMatchObject({
      jobId: "job",
      claimToken: "attempt",
      agentIncarnation: "incarnation",
      producerSeq: 7,
      milestoneSeq: 3,
      extensionMs: 30 * 60_000,
      softDeadlineMs: soft,
      extensionDeadlineMs: soft + 30 * 60_000,
      grantedAtMs: settledLock.inputNow,
    });
    expect(extensionGrants).toHaveLength(1);
    expect(extensionAcks).toBe(1);
    expect(ackEvents).toHaveLength(1);
    expect(residentLateRejections).toBe(0);
    expect(expired).toBe(0);
    expect(progressEvents.some((event) => event.granted === true)).toBeTrue();
    expect(progressEvents.some((event) => event.granted === false)).toBeFalse();
    expect([...timers.values()].some((entry) => entry.due === soft + 30 * 60_000)).toBeTrue();
  } finally {
    abort.abort();
    if (sessionFixture !== undefined) await sessionFixture.manager.stop().catch(() => {});
    await flush().catch(() => {});
    clearTimeoutSpy.mockRestore();
    setTimeoutSpy.mockRestore();
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    if (child !== undefined) await child.exited.catch(() => {});
    clockSpy.mockRestore();
    database.close();
  }
}, 15_000);

test.each([
  "at",
  "after",
] as const)("#420 a late extension ACK %s the decision cutoff is rejected before the overdue timer callback", async (when) => {
  const cutoffOffsetMs = when === "at" ? 0 : 1;
  const ackEvents: Readonly<Record<string, unknown>>[] = [];
  const run = await softDeadlineExecution({
    onStatusRequest: () => {},
    acknowledgeExtension: false,
    logAttemptEvent: (event, fields) => {
      if (event === "compute_attempt_extension_ack") ackEvents.push(fields);
    },
  });
  try {
    let settled = false;
    void run.completion.then(() => {
      settled = true;
    });
    const soft = run.softDeadlineAt();
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    expect(run.extensionGrants).toHaveLength(0);
    run.respond("running");
    expect(await softDeadlineWait(() => run.extensionGrants.length === 1)).toBeTrue();
    const grant = run.extensionGrants[0]!;
    await run.flush();
    expect(run.expired()).toBe(0);
    expect(run.pendingTimerDueTimes()).toContain(soft + 15_000);
    expect(run.pendingTimerDueTimes()).not.toContain(soft + 30 * 60_000);
    await run.setClockWithoutFiringTimers(soft + 15_000 + cutoffOffsetMs);
    expect(run.pendingTimerDueTimes()).toContain(soft + 15_000);
    run.transports[0]!.emit({
      version: 1,
      type: "extension_ack",
      attemptId: grant.attemptId,
      descriptorDigest: grant.descriptorDigest,
      agentIncarnation: grant.agentIncarnation,
      nonce: grant.nonce,
      producerSeq: grant.producerSeq,
      milestoneSeq: grant.milestoneSeq,
      grantId: grant.grantId,
      extensionMs: grant.extensionMs,
    });
    await run.flush();
    expect(ackEvents).toHaveLength(0);
    expect(run.expired()).toBe(1);
    expect(run.pendingTimerDueTimes()).not.toContain(soft + 30 * 60_000);
    expect(run.pendingTimerDueTimes()).toHaveLength(0);
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).toBeInstanceOf(RemoteReviewEnvironmentError);
    expect(settled).toBeTrue();
  } finally {
    await run.dispose();
  }
});

test("#439 an acknowledged execution extension with more than one lease left classifies canonical authorization loss as authorization_expired", async () => {
  const ackEvents: Readonly<Record<string, unknown>>[] = [];
  const run = await softDeadlineExecution({
    onStatusRequest: () => {},
    logAttemptEvent: (event, fields) => {
      if (event === "compute_attempt_extension_ack") ackEvents.push(fields);
    },
  });
  try {
    const soft = run.softDeadlineAt();
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    run.respond("running");
    expect(await softDeadlineWait(() => run.extensionGrants.length === 1)).toBeTrue();
    expect(await softDeadlineWait(() => ackEvents.length === 1)).toBeTrue();
    await run.advance(1_000);
    // The original clock is exhausted, but the acknowledged extension still has
    // far more than one authorization lease left. A canonical authorization loss
    // here is not a controller deadline expiry.
    expect(soft - run.clock()).toBeLessThanOrEqual(0);
    expect(soft + 30 * 60_000 - run.clock()).toBeGreaterThan(REVIEW_AGENT_MAX_AUTHORIZATION_MS);
    const digest = run.deliveryDigest();
    const expired = expiredWithoutAnalysisResult(digest);
    run.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result: expired,
      resultDigest: reviewAgentResultDigest(expired),
    });
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).not.toBe("pending");
    expect(outcome).toEqual({
      kind: "authorization_expired",
      reason: "Remote execution authorization expired",
      postResultDeadlinePerfNow: soft + 30 * 60_000,
    });
    expect(run.expired()).toBe(0);
    expect(run.cancels()).toHaveLength(0);
    const receipt = run.registry.negatives.get("attempt");
    expect(receipt).toMatchObject({
      claimToken: "attempt",
      jobId: "job",
      environmentId: "remote",
      agentId: "agent",
      agentIncarnation: "incarnation",
      descriptorDigest: digest,
      resultDigest: reviewAgentResultDigest(expired),
      outcome: { kind: "authorization_expired", reason: "Remote execution authorization expired" },
    });
    expect(run.registry.reservations[0]!.state).toBe("RUNNING");
    expect(run.registry.observations.some((item) => item.status === "blocked")).toBeFalse();
    await until(() =>
      run.transports[0]!.messages.some(
        (frame) => frame.type === "result_ack" && frame.resultDigest === receipt!.resultDigest,
      ),
    );
  } finally {
    await run.dispose();
  }
});

for (const scenario of ["analysis_process_failed", "environment_fault", "authorization_expired"] as const) {
  test(`#439-negative an acknowledged execution extension accepts ${scenario} after the soft cutoff+15s window without expiring`, async () => {
    const ackEvents: Readonly<Record<string, unknown>>[] = [];
    const run = await softDeadlineExecution({
      onStatusRequest: () => {},
      logAttemptEvent: (event, fields) => {
        if (event === "compute_attempt_extension_ack") ackEvents.push(fields);
      },
    });
    try {
      const soft = run.softDeadlineAt();
      await run.advanceTo(soft);
      expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
      expect(run.statusRequests).toHaveLength(1);
      run.respond("running");
      expect(await softDeadlineWait(() => run.extensionGrants.length === 1)).toBeTrue();
      expect(await softDeadlineWait(() => ackEvents.length === 1)).toBeTrue();
      expect(run.pendingTimerDueTimes()).toContain(soft + 30 * 60_000);
      expect(run.pendingTimerDueTimes()).not.toContain(soft + 15_000);
      await run.advance(15_001);
      expect(run.clock()).toBeGreaterThan(soft + 15_000);
      expect(run.clock()).toBeLessThan(soft + 30 * 60_000);
      const digest = run.deliveryDigest();
      const negative: ReviewAgentResult =
        scenario === "authorization_expired"
          ? expiredWithoutAnalysisResult(digest)
          : {
              category: scenario,
              analysis: null,
              diagnostic: scenario === "environment_fault" ? "provider broker unavailable" : "GJC exited 1",
              sourceDigest: null,
              synthesisDigest: null,
            };
      run.transports[0]!.emit({
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: digest,
        agentIncarnation: "incarnation",
        result: negative,
        resultDigest: reviewAgentResultDigest(negative),
      });
      const expected: RemoteReviewNegativeOutcome =
        scenario === "authorization_expired"
          ? { kind: "authorization_expired", reason: "Remote execution authorization expired" }
          : scenario === "environment_fault"
            ? { kind: "environment_fault", reason: "Remote executor reported an environment fault" }
            : { kind: "analysis_process_failed", reason: "Remote analysis process failed" };
      const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
      expect(outcome).not.toBe("pending");
      expect(outcome).toEqual({ ...expected, postResultDeadlinePerfNow: soft + 30 * 60_000 });
      expect(run.expired()).toBe(0);
      expect(run.cancels()).toHaveLength(0);
      const receipt = run.registry.negatives.get("attempt");
      expect(receipt).toMatchObject({
        claimToken: "attempt",
        jobId: "job",
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        descriptorDigest: digest,
        resultDigest: reviewAgentResultDigest(negative),
        outcome: expected,
      });
      expect(receipt?.outcome).toEqual(expected);
      await until(() =>
        run.transports[0]!.messages.some(
          (frame) => frame.type === "result_ack" && frame.resultDigest === receipt!.resultDigest,
        ),
      );
    } finally {
      await run.dispose();
    }
  });
}

test("#439-negative an unacknowledged extension keeps the bounded decision deadline on a negative result", async () => {
  const run = await softDeadlineExecution({ onStatusRequest: () => {}, acknowledgeExtension: false });
  try {
    const soft = run.softDeadlineAt();
    await run.advanceTo(soft);
    expect(await softDeadlineWait(() => run.statusRequests.length === 1)).toBeTrue();
    expect(run.statusRequests).toHaveLength(1);
    run.respond("running");
    expect(await softDeadlineWait(() => run.extensionGrants.length === 1)).toBeTrue();
    await run.flush();
    expect(run.pendingTimerDueTimes()).toContain(soft + 15_000);
    expect(run.pendingTimerDueTimes()).not.toContain(soft + 30 * 60_000);
    const digest = run.deliveryDigest();
    const negative: ReviewAgentResult = {
      category: "analysis_process_failed",
      analysis: null,
      diagnostic: "GJC exited 1",
      sourceDigest: null,
      synthesisDigest: null,
    };
    run.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: digest,
      agentIncarnation: "incarnation",
      result: negative,
      resultDigest: reviewAgentResultDigest(negative),
    });
    const outcome = await Promise.race([run.completion, Bun.sleep(500).then(() => "pending" as const)]);
    expect(outcome).not.toBe("pending");
    expect(outcome).toEqual({
      kind: "analysis_process_failed",
      reason: "Remote analysis process failed",
      postResultDeadlinePerfNow: soft + 15_000,
    });
    expect(run.expired()).toBe(0);
    expect(run.registry.negatives.get("attempt")?.outcome).toEqual({
      kind: "analysis_process_failed",
      reason: "Remote analysis process failed",
    });
  } finally {
    await run.dispose();
  }
});

test("#268 exact regression: SSH extension rejects upstream head drift with unchanged storage and no rerun", async () => {
  const database = new ParangDatabase(":memory:");
  let manager: ComputeSessionManager | undefined;
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  let pending: Promise<unknown> | undefined;
  let claimToken: string | undefined;
  try {
    const repositories = new Repositories(database);
    const source = await evidence();
    const sourceHead = source.graph.headSha;
    const sourceBase = source.graph.baseSha;
    const workspaceRoot = await mkdtemp(join(tmpdir(), "parang-ssh-extension-regression-"));
    roots.push(workspaceRoot);
    const description = createDescriptionObservationV1({ title: "Review fixture", body: "Review body" });
    const pullRequest = {
      number: 1,
      headRefOid: sourceHead,
      baseRefOid: sourceBase,
      baseRefName: "main",
      title: "Review fixture",
      body: "Review body",
      authorLogin: "contributor",
      requestedReviewers: ["reviewer"],
      state: "OPEN" as const,
      isDraft: false,
      mergeable: "MERGEABLE" as const,
    };
    const configured = {
      id: "repo-exact",
      provider: "github" as const,
      externalId: "owner/repo",
      owner: "owner",
      name: "repo",
      defaultBranch: "main",
      githubHost: "github.com",
      enabled: true,
      reviewConfigId: "c".repeat(64),
      policyDigest: gjcReviewPolicyDigest(),
      requirePassedCi: false,
    };
    repositories.upsertRepository(configured);
    setLocalLaneLimit(repositories, 0);
    let environment = repositories.computeEnvironments.add({
      label: "Exact remote",
      laneLimit: 1,
      connection: { host: "worker.example", entrypoint: "/opt/parang/bin/parang" },
    });
    const encoded = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from("ssh-ed25519"),
      Buffer.from([0, 0, 0, 32]),
      Buffer.alloc(32, 7),
    ]);
    const key = {
      publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
      fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
    };
    expect(
      repositories.computeEnvironments.recordHostKeyCandidate(environment.id, environment.revision, key),
    ).toBeTrue();
    environment = repositories.computeEnvironments.approveHostKey(
      environment.id,
      environment.revision,
      key.fingerprint,
    );
    expect(
      repositories.computeEnvironments.recordObservation(environment.id, {
        configurationRevision: environment.revision,
        agentIncarnation: "incarnation",
        status: "ready",
        ready: true,
        compatible: true,
        reconciled: true,
        heartbeatAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBeTrue();
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 1,
      headSha: sourceHead,
      baseSha: sourceBase,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    repositories.recordCiSnapshot(configured.id, 1, sourceHead, "PASSED");
    const requestEpoch = new Date().toISOString();
    const identity = {
      id: "job-exact",
      repositoryId: configured.id,
      pullRequestNumber: 1,
      headSha: sourceHead,
      baseSha: sourceBase,
      reviewConfigId: configured.reviewConfigId,
      state: "RUNNING" as const,
      priority: 0,
      requestedAt: "2026-09-03T00:00:00.000Z",
      evidenceEpoch: "e".repeat(64),
      requestEpoch,
      policyDigest: configured.policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      requestAuthority: "manual" as const,
      claimToken: "claim-exact",
    };
    const queued = repositories.enqueueReviewForPassedHead(
      configured.id,
      1,
      sourceHead,
      identity,
      undefined,
      true,
      0,
      "manual",
    );
    if (queued === null) throw new Error("Expected the remote regression job to be admitted");
    const job = repositories.claimNextReviewJob();
    if (
      job === null ||
      job.claimToken === undefined ||
      job.environmentId !== environment.id ||
      job.environmentIncarnation !== "incarnation" ||
      job.policyDigest === undefined
    )
      throw new Error("Expected a claimed remote regression job");
    claimToken = job.claimToken;
    const transports: TransportFixture[] = [];
    const statusRequests: Extract<ReviewAgentMessage, { type: "status_request" }>[] = [];
    const extensionGrants: Extract<ReviewAgentMessage, { type: "extension_grant" }>[] = [];
    let directStarts = 0;
    const helloForJob = {
      ...hello,
      environmentId: environment.id,
      agentIncarnation: job.environmentIncarnation,
      policyDigest: job.policyDigest,
    };
    const sessionManager = new ComputeSessionManager({
      ...controllerCallbacks(repositories),
      store: repositories.computeEnvironments,
      policyDigest: job.policyDigest,
      runtimeVersion: "test-runtime",
      readPreset: async () => "review-luna",
      hasLiveClaim: (jobId, token) => repositories.hasLiveReviewClaim(jobId, token),
      hasCurrentClaim: (jobId, token) => repositories.hasCurrentReviewClaim(jobId, token),
      heartbeat: (jobId, token, evidence) => repositories.heartbeatRemoteReviewJob(jobId, token, evidence),
      readAcceptedResult: (token) => repositories.readAcceptedComputeResult(token),
      readNegativeResult: (token) => repositories.readNegativeComputeResult(token),
      recordNegativeResult: (receipt) => repositories.recordNegativeComputeResult(receipt),
      cancelUnrestoredAttempt: (jobId, token) => repositories.cancelUnrestoredComputeAttempt(jobId, token),
      convergeRemoteReviewDrain: (proof, phase) => repositories.convergeRemoteReviewDrain(proof, phase),
      readOrphanResult: (token) => repositories.readOrphanComputeResult(token),
      recordOrphanResult: (receipt) => repositories.recordOrphanComputeResult(receipt),
      custody: new RemoteWorktreeCustody(database),
      monotonicNow: () => Date.now(),
      resolveEndpoint: async (endpoint) => endpoint,
      probeLanding: async () => ({ landing: native, unavailableDistributions: [] }),
      verifyResidentReadiness: async () => {},
      connect: async () => {
        const transport = new TransportFixture((message, transport) => {
          if (message.type === "reconcile")
            transport.emit({
              version: 1,
              type: "reconcile_ack",
              attempts: message.attempts.map((attempt) => ({
                ...attempt,
                state: "preparing" as const,
                resultDigest: null,
              })),
            });
          if (message.type === "direct_prepare")
            transport.emit({
              version: 1,
              type: "direct_ready",
              attemptId: message.descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
            });
          if (message.type === "direct_start") {
            directStarts += 1;
            const durationMs = message.descriptor.limits.timeoutMs;
            const startedAtMs = Date.now();
            transport.emit({
              version: 1,
              type: "start_ack",
              attemptId: message.descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
              state: "running",
              executionClock: { startedAtMs, durationMs, deadlineMs: startedAtMs + durationMs },
            });
          }
          if (message.type === "status_request") statusRequests.push(message);
          if (message.type === "extension_grant") {
            extensionGrants.push(message);
            transport.emit({
              version: 1,
              type: "extension_ack",
              attemptId: message.attemptId,
              descriptorDigest: message.descriptorDigest,
              agentIncarnation: message.agentIncarnation,
              nonce: message.nonce,
              producerSeq: message.producerSeq,
              milestoneSeq: message.milestoneSeq,
              grantId: message.grantId,
              extensionMs: message.extensionMs,
            });
          }
        });
        transports.push(transport);
        queueMicrotask(() => transport.emit({ clockSampleMs: Date.now(), ...helloForJob }));
        return transport;
      },
      responseTimeoutMs: 500,
      livenessTimeoutMs: 5_000,
      reconnectBaseMs: 1,
      reconnectMaxMs: 2,
      random: () => 0.5,
    });
    manager = sessionManager;
    await sessionManager.poll();
    expect(
      await softDeadlineWait(() => {
        const sessions = (sessionManager as unknown as { sessions: Map<string, { ready: boolean }> }).sessions;
        return [...sessions.values()].some((session) => session.ready);
      }, 5_000),
    ).toBeTrue();
    let upstreamHead = sourceHead;
    let upstreamReads = 0;
    let posts = 0;
    const gateway = {
      verifyUser: async () => {
        upstreamReads += 1;
        return { login: "reviewer", id: "101" };
      },
      getPullRequest: async () => {
        upstreamReads += 1;
        return { ...pullRequest, headRefOid: upstreamHead };
      },
      getCoherentPullRequestObservation: async () => {
        upstreamReads += 1;
        return {
          pullRequest: { ...pullRequest, headRefOid: upstreamHead },
          checks: ciRollupChecks(null, []),
          description,
        };
      },
      getPullRequestReviews: async () => [],
      run: async (args: readonly string[]) => {
        if (isPullRequestSourceRead(args)) {
          upstreamReads += 1;
          return pullRequestSourceResponse(args, { headRefOid: upstreamHead, baseRefOid: sourceBase });
        }
        if (args.includes("POST")) posts += 1;
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
      },
    } as unknown as GhGateway;
    const workerRuntime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      remoteReviewCompute: sessionManager,
      runner: async () => {
        throw new Error("remote regression must not run local commands");
      },
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: workspaceRoot,
      },
      seams: {
        gateway,
        prepareRemoteEvidence: async (input) => ({ ...source, attemptId: input.attemptId }),
        createWorktree: async () => {
          throw new Error("remote regression must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("remote regression must not start local GJC");
        },
        reviewSessionTimeoutMs: 250,
        remoteObservationIntervalMs: 60_000,
      },
    });
    runtime = workerRuntime;
    pending = workerRuntime.executeReview(job);
    void pending.catch(() => {});
    expect(await softDeadlineWait(() => statusRequests.length === 1, 5_000)).toBeTrue();
    const request = statusRequests[0]!;
    const snapshot = () => ({
      request: database.sqlite
        .query("SELECT * FROM review_requests WHERE repository_id=? AND pull_request_number=1")
        .get(configured.id),
      description: database.sqlite
        .query(
          "SELECT head_sha, base_sha, observed_description_digest FROM review_description_snapshots WHERE repository_id=? AND pull_request_number=1 ORDER BY observed_at DESC, rowid DESC LIMIT 1",
        )
        .get(configured.id),
      job: database.sqlite.query("SELECT head_sha, base_sha, state FROM review_jobs WHERE id=?").get(job.id),
    });
    const before = snapshot();
    upstreamHead = "d".repeat(40);
    expect(snapshot()).toEqual(before);
    const readsBefore = upstreamReads;
    transports[0]!.emit({
      version: 1,
      type: "status_response",
      attemptId: request.attemptId,
      descriptorDigest: request.descriptorDigest,
      agentIncarnation: request.agentIncarnation,
      nonce: request.nonce,
      verdict: "running",
      producerSeq: 7,
      milestoneSeq: 3,
      milestoneAgeMs: 1_000,
      reason: "qualifying_progress",
      phase: "awaiting_children",
    });
    expect(
      await softDeadlineWait(() => repositories.getReviewExtensionDecision(job.id, claimToken!) !== null, 3_000),
    ).toBeTrue();
    expect(repositories.getReviewExtensionDecision(job.id, claimToken!)).toEqual({
      status: "rejected",
      reason: "superseded",
    });
    expect(repositories.getReviewExtensionGrant(job.id, claimToken!)).toBeNull();
    expect(extensionGrants).toHaveLength(0);
    expect(transports[0]!.messages.some((message) => message.type === "extension_grant")).toBeFalse();
    expect(upstreamReads).toBeGreaterThan(readsBefore);
    expect(directStarts).toBe(1);
    expect(snapshot()).toEqual(before);
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_runs").get()).toEqual({ count: 1 });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(posts).toBe(0);
  } finally {
    if (claimToken !== undefined) runtime?.abortReviewJob?.(claimToken, "exact regression complete");
    await manager?.stop().catch(() => {});
    await runtime?.stopReviewRuntime?.().catch(() => {});
    await pending?.catch(() => {});
    database.close();
  }
}, 30_000);

test("scheduling revision edits reuse the approved attachment and reconcile old attempts", async () => {
  const f = await runningAttempt();
  const registry = f.registry;
  const descriptorDigest = registry.reservations[0]!.descriptorDigest!;
  registry.environment = { ...registry.environment, revision: 3, laneLimit: 5, priority: 20 };
  await f.manager.poll();
  expect(f.connections).toHaveLength(1);
  expect(registry.observations.at(-1)?.configurationRevision).toBe(3);
  f.transports[0]!.emit({
    version: 1,
    type: "heartbeat",
    attemptId: "attempt",
    descriptorDigest,
    agentIncarnation: "incarnation",
    supervisorSequence: 2,
    authorizationRemainingMs: 1000,
  });
  await until(() => f.heartbeats.length === 1);
  expect(registry.reservations[0]!.configurationRevision).toBe(2);
});

test("backoff excludes unavailable capacity; queued retry consumes one serialized probe", async () => {
  const f = fixture({ options: { reconnectBaseMs: 1000, reconnectMaxMs: 1000 } });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  await f.transports[0]!.close();
  await until(() => f.registry.environment.status === "offline");
  await f.manager.poll();
  expect(f.connections).toHaveLength(1);
  f.registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 1,
    kind: "retry",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  expect(f.connections).toHaveLength(2);
  expect(f.registry.probes).toHaveLength(0);
});

test("first unpinned approval reason survives two TTLs and a scheduling edit without another discovery", async () => {
  const db = new ParangDatabase(":memory:");
  const store = new Repositories(db).computeEnvironments;
  const remote = store.add({ label: "Remote", connection: { host: "worker" } });
  let discoveries = 0;
  const ttl = 10_000;
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const steady = spyOn(performance, "now").mockReturnValue(0);
  const f = fixture({
    options: {
      store,
      livenessTimeoutMs: ttl,
      reconnectMaxMs: 60_000,
      discoverHostKeys: async () => {
        discoveries++;
        if (discoveries === 2) throw new Error("transient discovery failure");
        const encoded = Buffer.concat([
          Buffer.from([0, 0, 0, 11]),
          Buffer.from("ssh-ed25519"),
          Buffer.from([0, 0, 0, 32]),
          Buffer.alloc(32),
        ]);
        return [computeSshHostKey(`ssh-ed25519 ${encoded.toString("base64")}`)];
      },
    },
  });
  try {
    await f.manager.poll();
    await until(() => store.get(remote.id)?.status === "blocked");
    const diagnostic = store.get(remote.id)!.diagnostic;
    expect(diagnostic).toContain("explicitly approve");
    store.update(remote.id, remote.revision, { priority: 5 });
    clock.mockReturnValue(start + 2 * ttl + 1);
    await f.manager.poll();
    expect(store.get(remote.id, new Date(Date.now()).toISOString())).toMatchObject({
      status: "blocked",
      diagnostic,
      priority: 5,
      availableLanes: 0,
      pinnedHostKey: null,
    });
    expect(discoveries).toBe(1);
    steady.mockReturnValue(60001);
    await f.manager.poll();
    await until(() => discoveries === 2);
    await Bun.sleep(0);
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic,
      availableLanes: 0,
      hostKeyCandidate: null,
    });
    steady.mockReturnValue(120002);
    await f.manager.poll();
    await Bun.sleep(0);
    expect(discoveries).toBe(3);
    expect(store.get(remote.id)?.hostKeyCandidate).not.toBeNull();
    expect(f.connections).toHaveLength(0);
  } finally {
    steady.mockRestore();
    clock.mockRestore();
    await f.manager.stop();
    db.close();
  }
});

test("a scheduling edit at hard failure completion restores automatic key discovery", async () => {
  const db = new ParangDatabase(":memory:");
  const store = new Repositories(db).computeEnvironments;
  const remote = store.add({ label: "Remote", connection: { host: "worker" } });
  const key = computeSshHostKey(
    `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32)]).toString("base64")}`,
  );
  const steady = spyOn(performance, "now").mockReturnValue(0);
  let scans = 0;
  const f = fixture({
    options: {
      store,
      discoverHostKeys: async () => {
        if (++scans === 2) throw new ComputeSshPrerequisiteError("/usr/bin/ssh-keyscan", new Error("not available"));
        return [key];
      },
    },
  });
  const complete = store.completeAdmissionBlockProbe.bind(store);
  const hook = spyOn(store, "completeAdmissionBlockProbe").mockImplementationOnce((...args) => {
    store.update(remote.id, remote.revision, { priority: 8 });
    return complete(...args);
  });
  try {
    await f.manager.poll();
    await Bun.sleep(0);
    expect(store.get(remote.id)?.hostKeyCandidate).toEqual(key);
    store.requestProbe(remote.id, remote.revision, "test");
    await f.manager.poll();
    await Bun.sleep(0);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(store.get(remote.id)?.hostKeyCandidate).toBeNull();
    steady.mockReturnValue(90_000);
    await f.manager.poll();
    await Bun.sleep(0);
    expect(scans).toBe(3);
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      hostKeyCandidate: key,
      pinnedHostKey: null,
      availableLanes: 0,
    });
    expect(f.connections).toHaveLength(0);
  } finally {
    hook.mockRestore();
    steady.mockRestore();
    await f.manager.stop();
    db.close();
  }
});

test("superseded discovery publishes neither a candidate nor its approval latch", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-scan-generation-"));
  roots.push(root);
  const path = join(root, "controller.sqlite");
  const db = new ParangDatabase(path);
  const writer = new ParangDatabase(path);
  const store = new Repositories(db).computeEnvironments;
  const other = new Repositories(writer).computeEnvironments;
  const remote = store.add({ label: "Remote", connection: { host: "worker" } });
  const key = computeSshHostKey(
    `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32)]).toString("base64")}`,
  );
  let scans = 0;
  const failed = new ComputeSshPrerequisiteError("/usr/bin/ssh-keyscan", new Error("missing"));
  const f = fixture({
    options: {
      store,
      discoverHostKeys: async () => {
        if (++scans === 1) throw failed;
        if (scans === 2) return [key];
        throw new Error("temporary");
      },
    },
  });
  const complete = store.completeAdmissionBlockProbe.bind(store);
  const hook = spyOn(store, "completeAdmissionBlockProbe").mockImplementationOnce((...args) => {
    other.requestProbe(remote.id, remote.revision, "test");
    return complete(...args);
  });
  try {
    await f.manager.poll();
    await Bun.sleep(0);
    expect(store.get(remote.id)?.diagnostic).toBe(failed.message);
    store.requestProbe(remote.id, remote.revision, "test");
    await f.manager.poll();
    await Bun.sleep(0);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(store.pendingProbes()[0]?.generation).toBe(2);
    expect(store.get(remote.id)?.hostKeyCandidate).toBeNull();
    await f.manager.poll();
    await Bun.sleep(0);
    expect(store.pendingProbes()).toHaveLength(0);
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: failed.message,
      hostKeyCandidate: null,
      pinnedHostKey: null,
      availableLanes: 0,
    });
    expect(f.connections).toHaveLength(0);
  } finally {
    hook.mockRestore();
    await f.manager.stop();
    writer.close();
    db.close();
  }
});

test("ordinary Test finishes on incompatible hello without automatic reconnection", async () => {
  const f = fixture({ hello: { ...hello, runtimeVersion: "incompatible" } });
  f.registry.probes.push({
    environmentId: "remote",
    configurationRevision: 2,
    generation: 1,
    kind: "test",
    requestedAt: new Date().toISOString(),
  });
  await f.manager.poll();
  await until(() => f.registry.probes.length === 0 && f.transports[0]?.ended === true);
  for (let i = 0; i < 3; i++) await f.manager.poll();
  expect(f.connections).toHaveLength(1);
  expect(f.registry.environment.status).toBe("blocked");
  expect(f.registry.observations.at(-1)?.diagnostic).toContain("incompatible");
});

test("multi-key first-use chooses deterministic candidate but never authenticates or approves", async () => {
  const registry = new RegistryFixture();
  registry.environment = { ...registry.environment, pinnedHostKey: null };
  const ed25519 = { publicKey: "ssh-ed25519 first", fingerprint: "SHA256:first" };
  const f = fixture({
    registry,
    options: {
      discoverHostKeys: async () => [
        { publicKey: "ssh-rsa other", fingerprint: "SHA256:other" },
        ed25519,
        { publicKey: "ecdsa-sha2-nistp256 third", fingerprint: "SHA256:third" },
      ],
    },
  });
  await f.manager.poll();
  await until(() => registry.environment.status === "blocked");
  expect(registry.environment.hostKeyCandidate).toEqual(ed25519);
  expect(registry.environment.pinnedHostKey).toBeNull();
  expect(f.connections).toHaveLength(0);
  expect(registry.environment.onlineLanes).toBe(0);
});

test("changed pinned host key stays blocked and never becomes a new approval candidate", async () => {
  const f = fixture();
  await f.manager.poll();
  await until(() => f.registry.environment.status === "ready");
  const pin = f.registry.environment.pinnedHostKey;
  await f.transports[0]!.close("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! Host key verification failed.");
  await until(() => f.registry.environment.status === "blocked");
  await Bun.sleep(3);
  await f.manager.poll();
  expect(f.connections).toHaveLength(1);
  expect(f.registry.environment.pinnedHostKey).toEqual(pin);
  expect(f.registry.environment.hostKeyCandidate).toBeNull();
  expect(f.registry.environment.onlineLanes).toBe(0);
});

test("operator requeue does not settle unknown native drain without journal admission proof", async () => {
  const registry = new RegistryFixture();
  registry.environment = { ...registry.environment, enabled: false };
  registry.reserve("attempt", "RUNNING", descriptorDigest);
  const target = {
    cursor: 1,
    operationId: "operation",
    environmentId: "remote",
    jobId: "job",
    attempt: 1,
    claimToken: "attempt",
  };
  let physicalProofCalls = 0;
  const f = fixture({
    registry,
    hello: { ...hello, capabilities: [...hello.capabilities, "admission-fence-v1"] },
    options: {
      listCheckingEnvironmentRequeues: () => [target],
      isCheckingEnvironmentRequeue: () => true,
      settleEnvironmentRequeue: (_id, _target, proof) => {
        if (proof) physicalProofCalls++;
        return {
          id: "operation",
          environmentId: "remote",
          environmentRevision: 2,
          items: [{ jobId: "job", attempt: 1, pullRequestNumber: 1, state: "checking", reason: null }],
        };
      },
    },
    onMessage: (message, transport) => {
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((identity) => ({
            ...identity,
            state: "drained",
            resultDigest: null,
            drainReceipt: {
              ...identity,
              environmentId: "remote",
              agentId: "agent",
              agentIncarnation: "incarnation",
              evidence: "not_started",
            },
          })),
        });
    },
  });
  await f.manager.poll();
  await until(() => f.transports[0]?.messages.some((message) => message.type === "reconcile") === true);
  await Bun.sleep(20);
  expect(physicalProofCalls).toBe(0);
  expect(registry.reservations[0]?.state).toBe("RUNNING");
});

for (const upgraded of [false, true]) {
  test(`never-admit operator closure requires upgraded provenance capability: ${upgraded}`, async () => {
    const registry = new RegistryFixture();
    registry.environment = { ...registry.environment, enabled: false };
    registry.reserve("attempt", "RUNNING", descriptorDigest);
    const target = {
      cursor: 1,
      operationId: "operation",
      environmentId: "remote",
      jobId: "job",
      attempt: 1,
      claimToken: "attempt",
    };
    let proofSeen = false;
    const f = fixture({
      registry,
      hello: {
        ...hello,
        capabilities: [...hello.capabilities, "admission-fence-v1", ...(upgraded ? ["operator-unknown-fence-v1"] : [])],
      },
      options: {
        listCheckingEnvironmentRequeues: () => [target],
        isCheckingEnvironmentRequeue: () => true,
        settleEnvironmentRequeue: (_id, _target, proof) => {
          proofSeen ||= proof !== undefined;
          return {
            id: "operation",
            environmentId: "remote",
            environmentRevision: 2,
            items: [{ jobId: "job", attempt: 1, pullRequestNumber: 1, state: "checking", reason: null }],
          };
        },
      },
      onMessage: (message, transport) => {
        if (message.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((identity) => {
              const owner = { ...identity, environmentId: "remote", agentId: "agent", agentIncarnation: "incarnation" };
              return {
                ...identity,
                state: "drained",
                resultDigest: null,
                drainReceipt: { ...owner, evidence: "supervisor_drained" },
                admissionReceipt: { ...owner, decision: "never_admit", closedNoResult: true },
              };
            }),
          });
      },
    });
    await f.manager.poll();
    await until(() => f.transports[0]?.messages.some((message) => message.type === "reconcile") === true);
    if (upgraded) await until(() => proofSeen);
    else await Bun.sleep(30);
    expect(proofSeen).toBe(upgraded);
  });
}

test.each([
  "supervisor_drained",
  "not_started",
] as const)("operator requeue explicitly cancels and waits for original closed-no-result %s journal evidence", async (evidence) => {
  const registry = new RegistryFixture();
  registry.environment = { ...registry.environment, enabled: false };
  registry.reserve("attempt", "RUNNING", descriptorDigest);
  let settled = false;
  let closed = false;
  let cancellations = 0;
  const target = {
    cursor: 1,
    operationId: "operation",
    environmentId: "remote",
    jobId: "job",
    attempt: 1,
    claimToken: "attempt",
  };
  const operation = () => ({
    id: "operation",
    environmentId: "remote",
    environmentRevision: 2,
    items: [
      {
        jobId: "job",
        attempt: 1,
        pullRequestNumber: 1,
        state: settled ? ("requeued" as const) : ("checking" as const),
        reason: null,
      },
    ],
  });
  const f = fixture({
    registry,
    hello: { ...hello, capabilities: [...hello.capabilities, "admission-fence-v1"] },
    options: {
      listCheckingEnvironmentRequeues: () => (settled ? [] : [target]),
      isCheckingEnvironmentRequeue: () => !settled,
      settleEnvironmentRequeue: (_id, _target, proof) => {
        if (proof?.admissionReceipt?.closedNoResult) settled = true;
        return operation();
      },
      cancelUnrestoredAttempt: () => {
        throw new Error("must not discard original claim");
      },
      livenessTimeoutMs: 200,
    },
    onMessage: (message, transport) => {
      if (message.type === "cancel") cancellations++;
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => ({
            ...item,
            state: "drained",
            resultDigest: null,
            drainReceipt: {
              ...item,
              environmentId: "remote",
              agentId: "agent",
              agentIncarnation: "incarnation",
              evidence,
            },
            admissionReceipt: {
              ...item,
              environmentId: "remote",
              agentId: "agent",
              agentIncarnation: "incarnation",
              decision: "admitted",
              closedNoResult: closed,
            },
          })),
        });
    },
  });
  await f.manager.poll();
  await until(() => f.transports[0]?.messages.some((message) => message.type === "reconcile") === true);
  await f.manager.poll();
  expect(cancellations).toBeGreaterThan(0);
  expect(settled).toBe(false);
  expect(registry.reservations[0]?.state).toBe("RUNNING");
  closed = true;
  await Bun.sleep(120);
  await f.manager.poll();
  await until(() => settled);
});

test("#439-follow a stalled operator requeue cancel write cannot pin pollPass past the write deadline", async () => {
  const registry = new RegistryFixture();
  registry.environment = { ...registry.environment, enabled: false };
  registry.reserve("attempt", "RUNNING", descriptorDigest);
  const target = {
    cursor: 1,
    operationId: "operation",
    environmentId: "remote",
    jobId: "job",
    attempt: 1,
    claimToken: "attempt",
  };
  let cancellations = 0;
  const f = fixture({
    registry,
    hello: { ...hello, capabilities: [...hello.capabilities, "admission-fence-v1"] },
    options: {
      listCheckingEnvironmentRequeues: () => [target],
      isCheckingEnvironmentRequeue: () => true,
      settleEnvironmentRequeue: () => ({
        id: "operation",
        environmentId: "remote",
        environmentRevision: 2,
        items: [{ jobId: "job", attempt: 1, pullRequestNumber: 1, state: "checking", reason: null }],
      }),
      livenessTimeoutMs: 300_000,
    },
    onMessage: (message, transport) => {
      if (message.type === "cancel") cancellations++;
      if (message.type === "reconcile")
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((item) => ({
            ...item,
            state: "drained",
            resultDigest: null,
            drainReceipt: {
              ...item,
              environmentId: "remote",
              agentId: "agent",
              agentIncarnation: "incarnation",
              evidence: "supervisor_drained",
            },
            admissionReceipt: {
              ...item,
              environmentId: "remote",
              agentId: "agent",
              agentIncarnation: "incarnation",
              decision: "admitted",
              closedNoResult: false,
            },
          })),
        });
    },
  });
  const realNow = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  const stall = Promise.withResolvers<void>();
  let stalled = false;
  let stalledPoll: Promise<void> | undefined;
  let retriedPoll: Promise<void> | undefined;
  try {
    await f.manager.poll();
    await until(() => f.transports[0]?.messages.some((message) => message.type === "reconcile") === true);
    const transport = f.transports[0]!;
    const originalWrite = transport.write.bind(transport);
    transport.write = async (bytes) => {
      await originalWrite(bytes);
      if (transport.messages.at(-1)?.type === "cancel") {
        stalled = true;
        await stall.promise;
      }
    };
    stalledPoll = f.manager.poll();
    await until(() => stalled);
    expect(cancellations).toBeGreaterThan(0);
    expect(registry.reservations[0]?.state).toBe("RUNNING");

    // Advance past the write bound and retry poll. The actual pollPass must not
    // stay pinned behind the stalled write without a bounded wait here.
    offset = COMPUTE_AGENT_WRITE_TIMEOUT_MS + 1;
    retriedPoll = f.manager.poll();
    const settled = await Promise.race([
      Promise.all([stalledPoll, retriedPoll]).then(() => true),
      Bun.sleep(200).then(() => false),
    ]);
    expect(settled).toBeTrue();
    await until(() => transport.ended);
    const deadline = performance.now() + 5_000;
    while (f.transports.length < 2 && performance.now() < deadline) {
      await Bun.sleep(2);
      await f.manager.poll();
    }
    expect(f.transports.length).toBeGreaterThanOrEqual(2);
    expect(registry.reservations[0]?.state).not.toBe("RELEASED");
  } finally {
    stall.resolve();
    await Promise.allSettled([stalledPoll, retriedPoll].filter((value): value is Promise<void> => value !== undefined));
    await f.manager.stop();
    clock.mockRestore();
  }
});

for (const agentId of ["agent", "replacement"] as const) {
  test(`requeue result replay trusts only original stable agent: ${agentId}`, async () => {
    const registry = new RegistryFixture();
    registry.environment = { ...registry.environment, enabled: false };
    registry.reserve("attempt", "RUNNING", descriptorDigest);
    let results = 0;
    let proof = false;
    const f = fixture({
      registry,
      hello: {
        ...hello,
        agentId,
        agentIncarnation: "restarted",
        capabilities: [...hello.capabilities, "admission-fence-v1"],
      },
      options: {
        listCheckingEnvironmentRequeues: () => [],
        isCheckingEnvironmentRequeue: () => true,
        getCheckingEnvironmentRequeue: () => ({ operationId: "op", jobId: "job", attempt: 1 }),
        recordEnvironmentRequeueResult: () => {
          results++;
          return true;
        },
        settleEnvironmentRequeue: (_id, _target, evidence) => {
          proof ||= evidence?.noResult === false;
          return null;
        },
      },
      onMessage: (message, transport) => {
        if (message.type === "reconcile")
          transport.emit({
            version: 1,
            type: "reconcile_ack",
            attempts: message.attempts.map((item) => ({
              ...item,
              state: "drained",
              resultDigest: reviewAgentResultDigest(result),
              drainReceipt: {
                ...item,
                environmentId: "remote",
                agentId: "agent",
                agentIncarnation: "incarnation",
                evidence: "supervisor_drained",
              },
            })),
          });
      },
    });
    await f.manager.poll();
    await until(() =>
      f.registry.observations.some((entry) => entry.status === "ready" || entry.status === "reconciling"),
    );
    await Bun.sleep(20);
    expect(results > 0).toBe(agentId === "agent");
    expect(proof).toBe(agentId === "agent");
  });
}

test("incompatible resident cannot reconcile a checking attempt or manufacture termination proof", async () => {
  const registry = new RegistryFixture();
  registry.environment = { ...registry.environment, enabled: false };
  registry.reserve("attempt", "RUNNING", descriptorDigest);
  const target = {
    cursor: 1,
    operationId: "operation",
    environmentId: "remote",
    jobId: "job",
    attempt: 1,
    claimToken: "attempt",
  };
  let proof = false;
  const f = fixture({
    registry,
    hello: {
      ...hello,
      capabilities: [...hello.capabilities.filter((value) => value !== "operator-requeue-v1"), "admission-fence-v1"],
    },
    options: {
      listCheckingEnvironmentRequeues: () => [target],
      isCheckingEnvironmentRequeue: () => true,
      settleEnvironmentRequeue: (_id, _target, evidence) => {
        proof ||= evidence !== undefined;
        return {
          id: "operation",
          environmentId: "remote",
          environmentRevision: 2,
          items: [{ jobId: "job", attempt: 1, pullRequestNumber: 1, state: "checking", reason: null }],
        };
      },
    },
  });
  await f.manager.poll();
  await until(() => f.transports[0]?.ended === true);
  expect(f.transports[0]!.messages).toEqual([]);
  expect(registry.reservations[0]!.state).not.toBe("RELEASED");
  expect(proof).toBe(false);
});

test("checking Stop cancels rather than renewing a live validator on heartbeat", async () => {
  let checking = false;
  const f = await runningAttempt({ isCheckingEnvironmentRequeue: () => checking });
  checking = true;
  const reservation = f.registry.reservations[0]!;
  f.transports[0]!.emit({
    version: 1,
    type: "heartbeat",
    attemptId: reservation.claimToken,
    descriptorDigest: reservation.descriptorDigest!,
    agentIncarnation: "incarnation",
    supervisorSequence: 1,
    authorizationRemainingMs: 1000,
  });
  await until(() =>
    f.transports[0]!.messages.some((message) => message.type === "cancel" && message.reason === "operator_requeue"),
  );
  expect(f.heartbeats).not.toContain(reservation.claimToken);
  expect(f.transports[0]!.messages.some((message) => message.type === "authorize")).toBeFalse();
  f.abort.abort();
  await f.completion.catch(() => {});
});

test("admitted no-result closure requires exact durable original drain and fences late results", async () => {
  const f = await runningAttempt();
  const start = f.transports[0]!.messages.find((message) => message.type === "direct_start");
  if (start?.type !== "direct_start") throw new Error("missing descriptor");
  const root = await mkdtemp(join(tmpdir(), "parang-requeue-journal-"));
  roots.push(root);
  await chmod(root, 0o700);
  const journal = new ReviewAgentJournal(join(root, "journal.sqlite"));
  const id = start.descriptor.attemptId;
  const digest = start.descriptorDigest;
  try {
    startPreparedAttempt(journal, start.descriptor, 3, "agent");
    journal.requestOperatorRequeue(id, digest, "agent");
    expect(
      journal.reconcile([{ attemptId: id, descriptorDigest: digest }]).attempts[0]?.admissionReceipt?.closedNoResult,
    ).toBe(false);
    journal.markDrained(
      id,
      digest,
      { waitpidEchild: true, outputEof: true },
      {
        attemptId: id,
        descriptorDigest: digest,
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        evidence: "supervisor_drained",
      },
      true,
    );
    const snapshot = journal.reconcile([{ attemptId: id, descriptorDigest: digest }]);
    expect(snapshot.attempts[0]?.admissionReceipt?.closedNoResult).toBe(true);
    expect(() => encodeReviewAgentFrame(snapshot)).not.toThrow();
    expect(() =>
      journal.recordResult({
        version: 1,
        type: "result",
        attemptId: id,
        descriptorDigest: digest,
        agentIncarnation: "incarnation",
        result,
        resultDigest: reviewAgentResultDigest(result),
      }),
    ).toThrow();
  } finally {
    journal.close();
    f.abort.abort();
    await f.completion.catch(() => {});
  }
});

// #380: the controller keeps the negative outcome and retry policy, but names a worker-side
// result rejection from the closed v1 token instead of reporting a process failure.
function rejectedResult(
  diagnostic: string,
  category: "analysis_process_failed" | "environment_fault" | "pr_checkout_rejected" = "analysis_process_failed",
) {
  return { category, analysis: null, diagnostic, sourceDigest: null, synthesisDigest: null };
}
for (const [diagnostic, reason] of [
  ["result_rejected:v1:commit_binding:baseSha", "Review result rejected: commit binding (baseSha)"],
  ["result_rejected:v1:commit_binding:headSha", "Review result rejected: commit binding (headSha)"],
  ["result_rejected:v1:invalid_result", "Review result rejected: invalid result"],
  ["Review execution analysis_process_failed", "Remote analysis process failed"],
  [`private /home/review/.ssh/id_ed25519 baseSha ${"d".repeat(40)}`, "Remote analysis process failed"],
] as const) {
  test(`analysis_process_failed records exact bounded controller diagnostic: ${diagnostic.slice(0, 48)}`, async () => {
    const f = await runningAttempt();
    try {
      const negative = rejectedResult(diagnostic);
      const resultDigest = reviewAgentResultDigest(negative);
      f.emit(negative);
      const outcome = await f.completion;
      expect(outcome.kind).toBe("analysis_process_failed");
      if (outcome.kind !== "analysis_process_failed") throw new Error("Expected negative outcome");
      expect(outcome.reason).toBe(reason);
      const receipt = f.registry.negatives.get("attempt");
      expect(receipt).toMatchObject({
        claimToken: "attempt",
        agentId: "agent",
        agentIncarnation: "incarnation",
        descriptorDigest: f.registry.reservations[0]!.descriptorDigest!,
        resultDigest,
        outcome: { kind: "analysis_process_failed", reason },
      });
      // Only controller-authored, closed text: never a path, returned value or executor free text.
      const stored = JSON.stringify(receipt!.outcome);
      for (const leaked of ["private", "/home", ".ssh", "d".repeat(40)]) expect(stored).not.toContain(leaked);
      expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(128);
      expect(f.registry.accepted.size).toBe(0);
      await until(() =>
        f.transports[0]!.messages.some((frame) => frame.type === "result_ack" && frame.resultDigest === resultDigest),
      );
      // A rejected result is not an environment fault: the environment is not quarantined.
      expect(f.registry.observations.at(-1)?.status).not.toBe("blocked");
      // Exact duplicate delivery ACKs again without rewriting the first receipt.
      f.emit(negative);
      await until(
        () =>
          f.transports[0]!.messages.filter(
            (frame) => frame.type === "result_ack" && frame.resultDigest === resultDigest,
          ).length === 2,
      );
      expect(f.registry.negatives.get("attempt")).toEqual(receipt);
      // A different token for the same attempt is a conflicting result, never a replacement.
      const swapped = rejectedResult(
        diagnostic === "result_rejected:v1:commit_binding:headSha"
          ? "result_rejected:v1:commit_binding:baseSha"
          : "result_rejected:v1:commit_binding:headSha",
      );
      f.emit(swapped);
      await Bun.sleep(20);
      expect(
        f.transports[0]!.messages.some(
          (frame) => frame.type === "result_ack" && frame.resultDigest === reviewAgentResultDigest(swapped),
        ),
      ).toBeFalse();
      expect(f.registry.negatives.get("attempt")).toEqual(receipt);
    } finally {
      f.abort.abort();
      await f.manager.stop();
    }
  });
}

function rawResultFrame(result: ReturnType<typeof rejectedResult>, descriptorDigest: string): Buffer {
  const message = {
    version: 1,
    type: "result",
    attemptId: "attempt",
    descriptorDigest,
    agentIncarnation: "incarnation",
    result,
    resultDigest: sha256Hex(canonicalizeJson(result)),
  };
  const body = Buffer.from(canonicalizeJson(message));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}
for (const [label, result] of [
  ["unknown field", rejectedResult("result_rejected:v1:commit_binding:schemaVersion")],
  ["model path", rejectedResult("result_rejected:v1:commit_binding:findings[0].title")],
  ["returned value", rejectedResult(`result_rejected:v1:commit_binding:baseSha:${"d".repeat(40)}`)],
  ["trailing data", rejectedResult("result_rejected:v1:invalid_result:missing_field")],
  ["unknown version", rejectedResult("result_rejected:v2:commit_binding:baseSha")],
  ["unknown rule", rejectedResult("result_rejected:v1:not_json")],
  ["other category", rejectedResult("result_rejected:v1:commit_binding:baseSha", "environment_fault")],
  ["checkout category", rejectedResult("result_rejected:v1:invalid_result", "pr_checkout_rejected")],
] as const) {
  test(`malformed result rejection metadata is never recorded or acknowledged: ${label}`, async () => {
    const f = await runningAttempt();
    try {
      // A protocol failure may lose the attachment, but never settles a recorded negative result.
      let resolvedKind: string | undefined;
      void f.completion.then(
        (outcome) => (resolvedKind = outcome.kind),
        () => {},
      );
      const transport = f.transports[0]! as unknown as { controller: ReadableStreamDefaultController<Uint8Array> };
      transport.controller.enqueue(rawResultFrame(result, f.registry.reservations[0]!.descriptorDigest!));
      await Bun.sleep(50);
      expect(resolvedKind).not.toBe("analysis_process_failed");
      expect(f.registry.negatives.size).toBe(0);
      expect(f.registry.accepted.size).toBe(0);
      expect(f.transports.flatMap((item) => item.messages).some((frame) => frame.type === "result_ack")).toBeFalse();
      expect(f.registry.reservations[0]!.state).not.toBe("RELEASED");
      expect(JSON.stringify(f.registry.observations)).not.toContain("result_rejected");
    } finally {
      f.abort.abort();
      await f.completion.catch(() => {});
      await f.manager.stop();
    }
  });
}

test("a valid rejection token for another attempt identity is never mapped to the live attempt", async () => {
  const f = await runningAttempt();
  try {
    const negative = rejectedResult("result_rejected:v1:commit_binding:baseSha");
    f.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: "f".repeat(64),
      agentIncarnation: "incarnation",
      result: negative,
      resultDigest: reviewAgentResultDigest(negative),
    });
    await Bun.sleep(20);
    expect(f.registry.negatives.size).toBe(0);
    expect(f.transports[0]!.messages.some((frame) => frame.type === "result_ack")).toBeFalse();
    f.emit(negative);
    const outcome = await f.completion;
    expect(outcome).toMatchObject({
      kind: "analysis_process_failed",
      reason: "Review result rejected: commit binding (baseSha)",
    });
  } finally {
    f.abort.abort();
    await f.manager.stop();
  }
});

// #409: the v2 result envelope misses, swaps or malforms the admitted commits, cites the
// merge base as the admitted base, goes stale after a head change, or returns another valid
// SHA. The exact field diagnostic and the v2 success after a retry stay isolated per attempt.
function bindingSource(
  headSha = "1".repeat(40),
  baseSha = "2".repeat(40),
  mergeBaseSha = "3".repeat(40),
): RetainedRepositoryEvidence {
  return {
    attemptId: "attempt",
    generationId: "generation",
    gitDir: "/not-used",
    graph: { headSha, baseSha, mergeBaseSha },
  };
}

function bindingAnalysis(headSha: string, baseSha: string) {
  return {
    schemaVersion: 2,
    headSha,
    baseSha,
    verdict: "APPROVED",
    summary: "No verified blocking defects.",
    findings: [] as unknown[],
    verification: ["Inspected the admitted commit binding."],
    limitations: [] as string[],
    axes: {
      A1: { verdict: "APPROVED", coverage: "A1: inspected." },
      A2: { verdict: "APPROVED", coverage: "A2: inspected." },
      A3: { verdict: "APPROVED", coverage: "A3: inspected." },
      A4: { verdict: "APPROVED", coverage: "A4: inspected." },
      A5: { verdict: "APPROVED", coverage: "A5: inspected." },
      A6: { verdict: "APPROVED", coverage: "A6: inspected." },
    },
  };
}

function bindingFixture() {
  const digests = new Map<string, string>();
  const descriptors = new Map<string, ReviewAttemptDescriptor>();
  const f = fixture({
    onMessage: (message, transport) => {
      if (message.type === "reconcile") {
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((attempt) => ({
            ...attempt,
            state: "running",
            resultDigest: null,
          })),
        });
        return;
      }
      if (message.type === "direct_prepare")
        transport.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      if (message.type === "direct_start") {
        digests.set(message.descriptor.attemptId, message.descriptorDigest);
        descriptors.set(message.descriptor.attemptId, message.descriptor);
        transport.emit({
          version: 1,
          type: "start_ack",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
        });
      }
      if (message.type === "result_ack") {
        // Persistence precedes every ACK for both negative and accepted results.
        const recorded = f.registry.negatives.get(message.attemptId) ?? f.registry.accepted.get(message.attemptId);
        expect(recorded?.resultDigest).toBe(message.resultDigest);
      }
    },
  });
  return { ...f, digests, descriptors };
}

async function launchBindingAttempt(
  context: ReturnType<typeof bindingFixture>,
  source: RetainedRepositoryEvidence,
  attemptId: string,
) {
  context.registry.reserve(attemptId);
  const abort = new AbortController();
  const completion = context.manager.execute({ ...computeInput(source, abort.signal), attemptId });
  void completion.catch(() => {});
  await until(() => context.digests.has(attemptId));
  const digest = context.digests.get(attemptId);
  const descriptor = context.descriptors.get(attemptId);
  if (digest === undefined || descriptor === undefined) throw new Error("Attempt did not start");
  return { abort, completion, digest, descriptor };
}

const BINDING_VARIANTS: readonly {
  readonly name: string;
  readonly field: "headSha" | "baseSha";
  readonly mutate: (analysis: Record<string, unknown>) => Record<string, unknown>;
}[] = [
  {
    name: "missing headSha",
    field: "headSha",
    mutate: (analysis) => {
      const { headSha: _omitted, ...rest } = analysis;
      return rest;
    },
  },
  {
    name: "missing baseSha",
    field: "baseSha",
    mutate: (analysis) => {
      const { baseSha: _omitted, ...rest } = analysis;
      return rest;
    },
  },
  {
    name: "swapped admitted commits",
    field: "headSha",
    mutate: (analysis) => ({ ...analysis, headSha: analysis.baseSha, baseSha: analysis.headSha }),
  },
  {
    name: "malformed headSha",
    field: "headSha",
    mutate: (analysis) => ({ ...analysis, headSha: "HeadSha" }),
  },
  {
    name: "merge-base used as admitted base",
    field: "baseSha",
    mutate: (analysis) => ({ ...analysis, baseSha: "3".repeat(40) }),
  },
  {
    name: "stale head after head change",
    field: "headSha",
    mutate: (analysis) => ({ ...analysis, headSha: "4".repeat(40) }),
  },
  {
    name: "unrelated valid head SHA",
    field: "headSha",
    mutate: (analysis) => ({ ...analysis, headSha: "5".repeat(40) }),
  },
  {
    name: "unrelated valid base SHA",
    field: "baseSha",
    mutate: (analysis) => ({ ...analysis, baseSha: "5".repeat(40) }),
  },
];

for (const variant of BINDING_VARIANTS) {
  test(`commit binding diagnostic for ${variant.name} survives the negative receipt and replay`, async () => {
    const b = bindingFixture();
    try {
      await b.manager.poll();
      await until(() => b.registry.environment.status === "ready");
      const source = bindingSource();
      const started = await launchBindingAttempt(b, source, "attempt");
      const envelope = variant.mutate(bindingAnalysis(source.graph.headSha, source.graph.baseSha));
      let error: ReviewResultError | undefined;
      try {
        parseNativeReviewAnalysis(JSON.stringify(envelope), source.graph.headSha, source.graph.baseSha);
      } catch (caught) {
        if (caught instanceof ReviewResultError) error = caught;
        else throw caught;
      }
      expect(error?.code).toBe("commit_binding");
      expect(error?.path).toBe(variant.field);
      expect(error?.repairable).toBeFalse();
      if (error === undefined) throw new Error("Expected commit binding rejection");
      const diagnostic = reviewResultRejectionDiagnostic(error);
      expect(diagnostic).toBe(`result_rejected:v1:commit_binding:${variant.field}`);
      const negative = rejectedResult(diagnostic);
      const resultDigest = reviewAgentResultDigest(negative);
      const expectedReason =
        variant.field === "headSha"
          ? "Review result rejected: commit binding (headSha)"
          : "Review result rejected: commit binding (baseSha)";
      const message: Extract<ReviewAgentMessage, { type: "result" }> = {
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: started.digest,
        agentIncarnation: "incarnation",
        result: negative,
        resultDigest,
      };
      b.transports[0]!.emit(message);
      const outcome = await started.completion;
      expect(outcome).toMatchObject({ kind: "analysis_process_failed", reason: expectedReason });
      const receipt = b.registry.negatives.get("attempt");
      expect(receipt).toMatchObject({
        claimToken: "attempt",
        jobId: "job",
        environmentId: "remote",
        agentId: "agent",
        agentIncarnation: "incarnation",
        descriptorDigest: started.digest,
        resultDigest,
        outcome: {
          kind: "analysis_process_failed",
          reason: expectedReason,
          resultRejection: { rule: "commit_binding", field: variant.field },
        },
      });
      // The durable outcome never copies the expected or model-returned commit SHAs.
      expect(JSON.stringify(receipt?.outcome)).not.toContain(source.graph.headSha);
      expect(JSON.stringify(receipt?.outcome)).not.toContain(source.graph.baseSha);
      expect(b.registry.accepted.size).toBe(0);
      const acknowledgements = () =>
        b.transports[0]!.messages.filter((frame) => frame.type === "result_ack" && frame.resultDigest === resultDigest)
          .length;
      await until(() => acknowledgements() === 1);
      // Exact negative replay ACKs again without rewriting the receipt or accepting a result.
      b.transports[0]!.emit(message);
      await until(() => acknowledgements() === 2);
      expect(b.registry.negatives.get("attempt")).toEqual(receipt);
      expect(b.registry.accepted.size).toBe(0);
    } finally {
      await b.manager.stop();
    }
  });
}

test("mismatched result envelopes cannot invent a commit binding cause", async () => {
  const b = bindingFixture();
  try {
    await b.manager.poll();
    await until(() => b.registry.environment.status === "ready");
    const source = bindingSource();
    const started = await launchBindingAttempt(b, source, "attempt");
    const genuine = rejectedResult("result_rejected:v1:commit_binding:baseSha");
    const digest = reviewAgentResultDigest(genuine);
    const mismatched: ReviewAgentMessage[] = [
      {
        version: 1,
        type: "result",
        attemptId: "attempt-other",
        descriptorDigest: started.digest,
        agentIncarnation: "incarnation",
        result: genuine,
        resultDigest: digest,
      },
      {
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: "f".repeat(64),
        agentIncarnation: "incarnation",
        result: genuine,
        resultDigest: digest,
      },
      {
        version: 1,
        type: "result",
        attemptId: "attempt",
        descriptorDigest: started.digest,
        agentIncarnation: "other-incarnation",
        result: genuine,
        resultDigest: digest,
      },
    ];
    for (const message of mismatched) {
      b.transports[0]!.emit(message);
      await Bun.sleep(20);
      expect(b.registry.negatives.size).toBe(0);
      expect(b.registry.accepted.size).toBe(0);
      expect(b.transports[0]!.messages.some((frame) => frame.type === "result_ack")).toBeFalse();
    }
    // Only the exact envelope records its closed token; none of the mismatches invents a cause.
    b.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: started.digest,
      agentIncarnation: "incarnation",
      result: genuine,
      resultDigest: digest,
    });
    const outcome = await started.completion;
    expect(outcome).toMatchObject({
      kind: "analysis_process_failed",
      reason: "Review result rejected: commit binding (baseSha)",
    });
    expect(b.registry.negatives.get("attempt")).toMatchObject({
      descriptorDigest: started.digest,
      resultDigest: digest,
      outcome: {
        kind: "analysis_process_failed",
        reason: "Review result rejected: commit binding (baseSha)",
        resultRejection: { rule: "commit_binding", field: "baseSha" },
      },
    });
    await until(() =>
      b.transports[0]!.messages.some((frame) => frame.type === "result_ack" && frame.resultDigest === digest),
    );
  } finally {
    await b.manager.stop();
  }
});

test("a successful v2 retry after a commit binding rejection keeps the negative receipt isolated", async () => {
  const b = bindingFixture();
  try {
    await b.manager.poll();
    await until(() => b.registry.environment.status === "ready");
    const source = bindingSource();
    const first = await launchBindingAttempt(b, source, "attempt");
    const stale = { ...bindingAnalysis(source.graph.headSha, source.graph.baseSha), headSha: "4".repeat(40) };
    let rejectionError: ReviewResultError | undefined;
    try {
      parseNativeReviewAnalysis(JSON.stringify(stale), source.graph.headSha, source.graph.baseSha);
    } catch (caught) {
      if (caught instanceof ReviewResultError) rejectionError = caught;
      else throw caught;
    }
    expect(rejectionError?.code).toBe("commit_binding");
    expect(rejectionError?.path).toBe("headSha");
    if (rejectionError === undefined) throw new Error("Expected commit binding rejection");
    const negative = rejectedResult(reviewResultRejectionDiagnostic(rejectionError));
    const negativeDigest = reviewAgentResultDigest(negative);
    const negativeMessage: Extract<ReviewAgentMessage, { type: "result" }> = {
      version: 1,
      type: "result",
      attemptId: "attempt",
      descriptorDigest: first.digest,
      agentIncarnation: "incarnation",
      result: negative,
      resultDigest: negativeDigest,
    };
    b.transports[0]!.emit(negativeMessage);
    const firstOutcome = await first.completion;
    expect(firstOutcome).toMatchObject({
      kind: "analysis_process_failed",
      reason: "Review result rejected: commit binding (headSha)",
    });
    const firstReceipt = b.registry.negatives.get("attempt");
    expect(firstReceipt).toMatchObject({
      claimToken: "attempt",
      descriptorDigest: first.digest,
      resultDigest: negativeDigest,
      outcome: {
        kind: "analysis_process_failed",
        reason: "Review result rejected: commit binding (headSha)",
        resultRejection: { rule: "commit_binding", field: "headSha" },
      },
    });
    expect(JSON.stringify(firstReceipt?.outcome)).not.toContain("4".repeat(40));
    await until(() =>
      b.transports[0]!.messages.some((frame) => frame.type === "result_ack" && frame.resultDigest === negativeDigest),
    );

    const retry = await launchBindingAttempt(b, source, "attempt-2");
    const analysis = bindingAnalysis(retry.descriptor.headSha, retry.descriptor.baseSha);
    const serialized = JSON.stringify(analysis);
    const parsed = parseNativeReviewAnalysis(serialized, retry.descriptor.headSha, retry.descriptor.baseSha);
    const positive = {
      category: "analysis_completed" as const,
      analysis: serialized,
      diagnostic: "",
      sourceDigest: sha256Hex(
        canonicalizeJson({
          headSha: source.graph.headSha,
          baseSha: source.graph.baseSha,
          mergeBaseSha: source.graph.mergeBaseSha,
        }),
      ),
      synthesisDigest: nativeAnalysisDigest(parsed),
    };
    const positiveDigest = reviewAgentResultDigest(positive);
    b.transports[0]!.emit({
      version: 1,
      type: "result",
      attemptId: "attempt-2",
      descriptorDigest: retry.digest,
      agentIncarnation: "incarnation",
      result: positive,
      resultDigest: positiveDigest,
    });
    const retryOutcome = await retry.completion;
    expect(retryOutcome.kind).toBe("analysis_completed");
    if (retryOutcome.kind !== "analysis_completed") throw new Error("Expected successful retry");
    expect(retryOutcome.stdout).toBe(serialized);
    expect(b.registry.negatives.get("attempt")).toEqual(firstReceipt);
    expect(b.registry.negatives.has("attempt-2")).toBeFalse();
    expect(b.registry.accepted.size).toBe(0);
    // Replaying the failed attempt after the retry succeeds ACKs again without replacing it.
    b.transports[0]!.emit(negativeMessage);
    await until(
      () =>
        b.transports[0]!.messages.filter(
          (frame) => frame.type === "result_ack" && frame.resultDigest === negativeDigest,
        ).length === 2,
    );
    expect(b.registry.negatives.get("attempt")).toEqual(firstReceipt);
    expect(b.registry.negatives.has("attempt-2")).toBeFalse();
  } finally {
    await b.manager.stop();
  }
});

function attachedRemoteFixture(timeoutOnProbe = false) {
  const database = new ParangDatabase(":memory:");
  const store = new Repositories(database).computeEnvironments;
  const remote = store.add({
    label: "Remote",
    connection: { host: "worker", entrypoint: "/opt/parang/bin/parang" },
    laneLimit: 2,
  });
  database.sqlite
    .query("UPDATE compute_environments SET pinned_host_key_json=? WHERE id=?")
    .run(JSON.stringify(environments.pinnedHostKey), remote.id);
  const channels: TransportFixture[] = [];
  const f = fixture({
    options: {
      store,
      livenessTimeoutMs: 100_000,
      ...(timeoutOnProbe ? { responseTimeoutMs: 100 } : {}),
      connect: async () => {
        let initial = true;
        const channel = new TransportFixture((message, transport) => {
          if (message.type === "reconcile" && (initial || !timeoutOnProbe)) {
            initial = false;
            transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
          }
        });
        channels.push(channel);
        queueMicrotask(() => channel.emit({ ...hello, environmentId: remote.id }));
        return channel;
      },
    },
  });
  const evidence = () =>
    database.sqlite
      .query<{ agent_incarnation: string; heartbeat_at: string; expires_at: string }, [string]>(
        "SELECT agent_incarnation,heartbeat_at,expires_at FROM compute_environment_observations WHERE environment_id=?",
      )
      .get(remote.id);
  const eligible = () => store.listEligible().some((row) => row.id === remote.id);
  return { database, store, remote, channels, manager: f.manager, evidence, eligible };
}

test.each([
  "revision",
  "generation",
  "replacement",
] as const)("#310 a failed probe losing its %s withdraws only its own readiness without completing a successor", async (race) => {
  const { database, store, manager, channels, remote, eligible } = attachedRemoteFixture(true);
  try {
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    const revision = store.get(remote.id)!.revision;
    store.requestProbe(remote.id, revision, "test");
    const complete = store.completeProbe.bind(store);
    let successor: number | undefined;
    store.completeProbe = (id, generation, observation) => {
      if (observation.status === "offline") {
        const edited = race === "generation" ? store.get(id)! : store.update(id, revision, { laneLimit: 1 });
        if (race === "replacement") {
          database.sqlite
            .query("UPDATE compute_environment_observations SET agent_incarnation='new-owner' WHERE environment_id=?")
            .run(id);
        }
        successor = store.requestProbe(id, edited.revision, "test");
      }
      return complete(id, generation, observation);
    };
    await manager.poll();
    await until(() => channels[0]!.ended);
    expect(successor).toBeDefined();
    expect(store.get(remote.id)).toMatchObject({
      probe: { generation: successor, state: "pending" },
      ...(race === "replacement"
        ? { status: "ready", availableLanes: 1, onlineLanes: 1 }
        : { status: "offline", availableLanes: 0, onlineLanes: 0 }),
    });
    expect(eligible()).toBe(race === "replacement");
  } finally {
    await manager.stop();
    database.close();
  }
});

test("#310 a superseded probe reporting an unresolved execution withdraws readiness without claiming its successor", async () => {
  const database = new ParangDatabase(":memory:");
  const store = seedControllerAttempt(database, descriptorDigest, false, "agent", true).computeEnvironments;
  let polls = 0;
  let generation: number | undefined;
  const { manager, transports } = fixture({
    options: { store, livenessTimeoutMs: 30_000 },
    onMessage(message, transport) {
      if (message.type !== "reconcile") return;
      if (++polls === 1) transport.emit({ version: 1, type: "reconcile_ack", attempts: [] });
      else {
        const saved = store.update("remote", 2, { priority: 7 });
        generation = store.requestProbe("remote", saved.revision, "test");
        transport.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: [{ attemptId: "orphan", descriptorDigest, state: "running", resultDigest: null }],
        });
      }
    },
  });
  try {
    await manager.poll();
    await until(() => store.get("remote")?.status === "ready");
    expect(
      store.reserve({ jobId: "job", claimToken: "attempt", environmentId: "remote", configurationRevision: 2 }),
    ).toBeTrue();
    expect(store.get("remote")?.availableLanes).toBe(2);
    store.requestProbe("remote", 2, "test");
    await manager.poll();
    await until(() => transports[0]!.messages.some((m) => m.type === "cancel"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(generation).toBeDefined();
    expect(store.get("remote")).toMatchObject({
      revision: 3,
      status: "reconciling",
      availableLanes: 0,
      onlineLanes: 0,
      probe: { generation, state: "pending" },
    });
    expect(transports[0]!.ended).toBeFalse();
  } finally {
    await manager.stop();
    database.close();
  }
});

test("#310 a scheduling-only SSH edit keeps the attached executor ready before the next poll without extending expiry", async () => {
  const { database, store, channels, manager, evidence, eligible, ...initial } = attachedRemoteFixture();
  let remote = initial.remote;
  try {
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    remote = store.get(remote.id)!;
    const before = evidence();
    remote = store.update(remote.id, remote.revision, { priority: 7, laneLimit: 3 });
    expect(remote).toMatchObject({ status: "ready", priority: 7, onlineLanes: 3, availableLanes: 3 });
    expect(eligible()).toBeTrue();
    expect(evidence()).toEqual(before);
    remote = store.update(remote.id, remote.revision, { label: "Renamed", laneLimit: 1 });
    expect(remote).toMatchObject({ status: "ready", onlineLanes: 1, availableLanes: 1 });
    expect(evidence()).toEqual(before);
    expect(store.get(remote.id, new Date(Date.parse(before!.expires_at) + 1).toISOString())?.status).toBe("offline");
    await manager.poll();
    expect(store.get(remote.id)).toMatchObject({
      status: "ready",
      revision: remote.revision,
      onlineLanes: 1,
      availableLanes: 1,
    });
    expect(channels).toHaveLength(1);
    // A genuine disconnect after a later unpolled edit is still reported, not masked by carried evidence.
    remote = store.update(remote.id, remote.revision, { priority: 8 });
    await channels[0]!.close();
    await until(() => store.get(remote.id)?.status === "offline");
    expect(store.get(remote.id)).toMatchObject({ onlineLanes: 0, availableLanes: 0 });
    expect(eligible()).toBeFalse();
  } finally {
    await manager.stop();
    database.close();
  }
});

test("#310 stopping the coordinator after an unpolled scheduling edit withdraws carried readiness", async () => {
  const { database, store, manager, eligible, ...initial } = attachedRemoteFixture();
  let remote = initial.remote;
  try {
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    remote = store.update(remote.id, store.get(remote.id)!.revision, { priority: 4 });
    await manager.stop();
    expect(store.get(remote.id)).toMatchObject({ status: "offline", onlineLanes: 0, availableLanes: 0 });
    expect(eligible()).toBeFalse();
  } finally {
    await manager.stop();
    database.close();
  }
});

test("#310 disabling during a pending probe keeps the deliberate idle diagnostic after close", async () => {
  const { database, store, remote, channels, manager } = attachedRemoteFixture(true);
  try {
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    const revision = store.get(remote.id)!.revision;
    store.requestProbe(remote.id, revision, "test");
    await manager.poll();
    await until(() => channels[0]!.messages.filter((m) => m.type === "reconcile").length === 2);
    store.update(remote.id, revision, { enabled: false });
    await manager.poll();
    await until(() => channels[0]!.ended);
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.get(remote.id)).toMatchObject({
      enabled: false,
      availableLanes: 0,
      diagnostic: "Not monitored while disabled and idle",
    });
  } finally {
    await manager.stop();
    database.close();
  }
});

test("#310 re-enabling an idle SSH worker during delayed detach cannot reuse the removed attachment", async () => {
  const { database, store, manager, channels, remote, eligible } = attachedRemoteFixture();
  const release = Promise.withResolvers<void>();
  try {
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    const channel = channels[0]!;
    const close = channel.close.bind(channel);
    const disabled = store.update(remote.id, store.get(remote.id)!.revision, { enabled: false });
    const closing = Promise.withResolvers<ComputeEnvironment>();
    channel.close = async () => {
      if (store.get(remote.id)?.enabled === false)
        closing.resolve(store.update(remote.id, disabled.revision, { enabled: true }));
      await release.promise;
      await close();
    };
    await manager.poll();
    const enabled = await closing.promise;
    expect(channel.ended).toBeFalse();
    expect(enabled).toMatchObject({ status: "reconciling", onlineLanes: 0, availableLanes: 0 });
    expect(eligible()).toBeFalse();
    release.resolve();
    await until(() => channel.ended);
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    expect(channels).toHaveLength(2);
  } finally {
    release.resolve();
    await manager.stop();
    database.close();
  }
});

test.each([
  false,
  true,
])("#310 a disabled idle SSH worker re-enables through reconciling after detach, expired=%s", async (expired) => {
  const { database, store, channels, manager, eligible, ...initial } = attachedRemoteFixture();
  let remote = initial.remote;
  try {
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    remote = store.update(remote.id, store.get(remote.id)!.revision, { enabled: false });
    expect(remote).toMatchObject({ enabled: false, onlineLanes: 0, availableLanes: 0 });
    expect(eligible()).toBeFalse();
    await manager.poll();
    await until(() => channels[0]!.ended);
    // Closing the session removes authority immediately, even before the heartbeat expires.
    if (expired)
      database.sqlite
        .query("UPDATE compute_environment_observations SET heartbeat_at=?,expires_at=? WHERE environment_id=?")
        .run(new Date(Date.now() - 120_000).toISOString(), new Date(Date.now() - 60_000).toISOString(), remote.id);
    await manager.poll();
    const idle = store.get(remote.id)!;
    expect(idle).toMatchObject({ enabled: false, onlineLanes: 0, availableLanes: 0 });
    expect(idle.diagnostic ?? "").not.toMatch(/heartbeat/i);
    expect(channels).toHaveLength(1);
    remote = store.update(remote.id, remote.revision, { enabled: true });
    expect(remote).toMatchObject({ enabled: true, status: "reconciling", onlineLanes: 0, availableLanes: 0 });
    expect(eligible()).toBeFalse();
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    expect(store.get(remote.id)).toMatchObject({ revision: remote.revision, onlineLanes: 2, availableLanes: 2 });
    expect(channels).toHaveLength(2);
  } finally {
    await manager.stop();
    database.close();
  }
});

/** Commits `edit` as if from a second writer immediately before the manager's
 * first observation write after arming, i.e. after the manager has already read
 * the revision it reports against. Wraps every store observation writer (current
 * or future) so an atomic withdrawal is interleaved at the same boundary. */
function interleaveBeforeObservationWrite(store: object, edit: () => void) {
  const state = { armed: false, fired: false };
  const prototype = Object.getPrototypeOf(store) as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(prototype)) {
    const original = prototype[name];
    if (name === "constructor" || typeof original !== "function") continue;
    if (!/observ|withdraw|retract|offline/i.test(name) || /^carry/.test(name)) continue;
    Object.defineProperty(store, name, {
      configurable: true,
      value(this: unknown, ...args: unknown[]) {
        if (state.armed && !state.fired) {
          state.fired = true;
          edit();
        }
        return (original as (...values: unknown[]) => unknown).apply(this, args);
      },
    });
  }
  return state;
}

test.each([
  "coordinator stop",
  "transport disconnect",
])("#057reg #310 a lane edit committed between revision adoption and the %s offline write cannot leave Ready", async (cause) => {
  const { database, store, channels, manager, eligible, evidence, ...initial } = attachedRemoteFixture();
  let remote = initial.remote;
  try {
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    remote = store.get(remote.id)!;
    const before = evidence()!;
    let edited = remote;
    const race = interleaveBeforeObservationWrite(store, () => {
      // A second writer saves a lane change; the scheduling-only edit carries Ready to r+1.
      edited = store.update(remote.id, remote.revision, { laneLimit: 1 });
      expect(edited).toMatchObject({ revision: remote.revision + 1, status: "ready", onlineLanes: 1 });
    });
    race.armed = true;
    if (cause === "coordinator stop") await manager.stop();
    else {
      await channels[0]!.close();
      await until(() => race.fired);
    }
    expect(race.fired).toBeTrue();
    // The save is kept, but the attachment that carried readiness is gone.
    const after = store.get(remote.id)!;
    expect(after).toMatchObject({
      revision: edited.revision,
      laneLimit: 1,
      status: "offline",
      onlineLanes: 0,
      availableLanes: 0,
    });
    expect(eligible()).toBeFalse();
    // Not even until the original heartbeat expiry.
    const beforeExpiry = new Date(Date.parse(before.expires_at) - 1).toISOString();
    expect(store.get(remote.id, beforeExpiry)).toMatchObject({ status: "offline", onlineLanes: 0 });
    expect(store.listEligible(beforeExpiry).some((row) => row.id === remote.id)).toBeFalse();
  } finally {
    await manager.stop();
    database.close();
  }
});

test("#310 late successful periodic reconcile from a removed session cannot republish Ready over deliberate idle", async () => {
  const { database, store, channels, manager, eligible, ...initial } = attachedRemoteFixture();
  let remote = initial.remote;
  // Deterministic seam for the ordinary periodic cadence: min(10s, liveness/2) with liveness 100s.
  const now = performance.now.bind(performance);
  let offset = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now() + offset);
  const waitFor = ComputeAgentChannel.prototype.waitFor;
  let acksDelivered = 0;
  const release = Promise.withResolvers<void>();
  let channel: TransportFixture | undefined;
  let write: TransportFixture["write"] | undefined;
  try {
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    channel = channels[0]!;
    const priorReconciles = channel.messages.filter((m) => m.type === "reconcile").length;
    // Observe only: count acknowledgements actually delivered to a reconcile waiter.
    ComputeAgentChannel.prototype.waitFor = function (this: ComputeAgentChannel, matches, timeoutMs) {
      const response = waitFor.call(this, matches, timeoutMs);
      response.then(
        (message) => {
          if (message.type === "reconcile_ack") acksDelivered++;
        },
        () => {},
      );
      return response;
    };
    // Hold the transport write completion of the next reconcile frame; the fixture
    // has already emitted its ack while handling the write.
    let armed = true;
    let held = false;
    write = channel.write.bind(channel);
    const original = write;
    channel.write = async (bytes) => {
      await original(bytes);
      if (armed && channel!.messages.at(-1)?.type === "reconcile") {
        armed = false;
        held = true;
        await release.promise;
      }
    };
    // Ordinary periodic reconcile: no probe request, no explicit generation.
    offset = 10_001;
    await manager.poll();
    await until(() => held);
    await until(() => acksDelivered === 1);
    expect(channel.messages.filter((m) => m.type === "reconcile")).toHaveLength(priorReconciles + 1);
    expect(store.pendingProbes()).toEqual([]);

    // Intentional removal while the reconcile write is still in flight.
    remote = store.update(remote.id, store.get(remote.id)!.revision, { enabled: false });
    await manager.poll();
    await until(() => channel!.ended);
    expect(store.get(remote.id)).toMatchObject({
      enabled: false,
      onlineLanes: 0,
      availableLanes: 0,
      diagnostic: "Not monitored while disabled and idle",
    });

    // The removed session's write now succeeds; its reconcile continues with a valid ack.
    release.resolve();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(store.get(remote.id)).toMatchObject({
      enabled: false,
      onlineLanes: 0,
      availableLanes: 0,
      diagnostic: "Not monitored while disabled and idle",
    });
    expect(store.get(remote.id)?.status).not.toBe("ready");
    expect(eligible()).toBeFalse();

    // Re-enabling exposes no lanes until a new authenticated handshake reconciles.
    remote = store.update(remote.id, remote.revision, { enabled: true });
    expect(remote).toMatchObject({ enabled: true, status: "reconciling", onlineLanes: 0, availableLanes: 0 });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(store.get(remote.id)).toMatchObject({ status: "reconciling", onlineLanes: 0, availableLanes: 0 });
    expect(eligible()).toBeFalse();
    expect(channels).toHaveLength(1);
    await manager.poll();
    await until(() => store.get(remote.id)?.status === "ready");
    expect(channels).toHaveLength(2);
    expect(channels[1]!.messages.some((m) => m.type === "reconcile")).toBeTrue();
    expect(store.get(remote.id)).toMatchObject({ revision: remote.revision, onlineLanes: 2, availableLanes: 2 });
  } finally {
    release.resolve();
    ComputeAgentChannel.prototype.waitFor = waitFor;
    if (channel && write) channel.write = write;
    await manager.stop();
    clock.mockRestore();
    database.close();
  }
});

test("single-attempt frame bursts avoid full reservation scans while observation and authorization keep advancing", async () => {
  const active = new Set(Array.from({ length: 10 }, (_, index) => `attempt-${index}`));
  const retainedCount = 2_000;
  const custodyCalls: string[] = [];
  const custody = {
    recordHeldOutcome(message: Extract<ReviewAgentMessage, { type: "worktree_custody" }>, claimToken: string) {
      custodyCalls.push(
        `${message.environmentId}:${message.agentIncarnation}:${claimToken}:${message.descriptorDigest}`,
      );
      return "rejected" as const;
    },
    listHeld: () => [],
    pendingReleases: () => [],
    acknowledgeRelease: () => false,
    queueAcceptedRelease: () => {},
  } as unknown as NonNullable<ComputeSessionManagerOptions["custody"]>;
  const f = fixture({
    options: {
      custody,
      livenessTimeoutMs: 100_000,
      responseTimeoutMs: 2_000,
      hasLiveClaim: (_jobId, claimToken) => active.has(claimToken),
    },
  });
  const abort = new AbortController();
  const completions: Promise<unknown>[] = [];
  try {
    await f.manager.poll();
    await until(() => f.registry.environment.status === "ready");
    const source: RetainedRepositoryEvidence = {
      attemptId: "source",
      generationId: "generation",
      gitDir: "/not-used",
      graph: { headSha: "1".repeat(40), baseSha: "2".repeat(40), mergeBaseSha: "1".repeat(40) },
    };
    for (const attemptId of active) {
      f.registry.reserve(attemptId, "RESERVED");
      const completion = f.manager.execute({ ...computeInput(source, abort.signal), attemptId });
      void completion.catch(() => {});
      completions.push(completion);
    }
    await until(
      () =>
        f.registry.reservations
          .filter((row) => active.has(row.claimToken))
          .every((row) => row.state === "DISPATCHING") &&
        f.transports[0]!.messages.filter((message) => message.type === "direct_prepare").length === active.size,
    );
    for (let index = 0; index < retainedCount; index += 1)
      f.registry.reserve(`retained-${index}`, "RELEASED", descriptorDigest);
    const activeDigest = new Map(
      f.registry.reservations
        .filter((row) => active.has(row.claimToken))
        .map((row) => [row.claimToken, row.descriptorDigest!] as const),
    );
    let fullHistoryScans = 0;
    const originalListReservations = f.registry.listReservations.bind(f.registry) as (
      environmentId?: string,
      claimToken?: string,
    ) => readonly ComputeReservation[];
    f.registry.listReservations = ((environmentId?: string, ...scope: unknown[]) => {
      const rows = originalListReservations(environmentId, scope[0] as string | undefined);
      if (scope[0] === undefined && rows.length >= retainedCount) fullHistoryScans += 1;
      return rows;
    }) as typeof f.registry.listReservations;
    const custodyFrame = (
      attemptId: string,
      overrides: Partial<{
        environmentId: string;
        agentIncarnation: string;
        descriptorDigest: string;
        checkoutName: string;
      }> = {},
    ): Extract<ReviewAgentMessage, { type: "worktree_custody" }> => ({
      version: 1,
      type: "worktree_custody",
      environmentId: "remote",
      agentIncarnation: "incarnation",
      attemptId,
      descriptorDigest: activeDigest.get(attemptId) ?? descriptorDigest,
      markerDigest: "c".repeat(64),
      workspaceRoot: "/authenticated/workspaces",
      checkoutName: `checkout-${attemptId}`,
      drained: false,
      ...overrides,
    });
    const heartbeatFrame = (
      attemptId: string,
      supervisorSequence: number,
      overrides: Partial<{ descriptorDigest: string; agentIncarnation: string }> = {},
    ): Extract<ReviewAgentMessage, { type: "heartbeat" }> => ({
      version: 1,
      type: "heartbeat",
      attemptId,
      descriptorDigest: activeDigest.get(attemptId) ?? descriptorDigest,
      agentIncarnation: "incarnation",
      supervisorSequence,
      authorizationRemainingMs: 30_000,
      ...overrides,
    });
    const burst: ReviewAgentMessage[] = [
      custodyFrame("missing-claim"),
      custodyFrame("attempt-0", { descriptorDigest: "f".repeat(64) }),
      custodyFrame("attempt-1", { environmentId: "other" }),
      custodyFrame("attempt-2", { agentIncarnation: "other-incarnation" }),
    ];
    for (let index = 0; index < 200; index += 1)
      burst.push(custodyFrame(`attempt-${index % active.size}`, { checkoutName: `checkout-${index}` }));
    for (const attemptId of active) burst.push(heartbeatFrame(attemptId, 1));
    burst.push(
      heartbeatFrame("attempt-0", 1),
      heartbeatFrame("attempt-1", 1, { descriptorDigest: "f".repeat(64) }),
      heartbeatFrame("attempt-2", 1, { agentIncarnation: "other-incarnation" }),
      heartbeatFrame("missing-claim", 1),
    );
    f.transports[0]!.emitBatch(burst);
    const authorizations = () =>
      f.transports[0]!.messages.filter(
        (message): message is Extract<ReviewAgentMessage, { type: "authorize" }> => message.type === "authorize",
      );
    await until(
      () => custodyCalls.length >= 200 && f.heartbeats.length >= active.size && authorizations().length >= active.size,
    );
    expect(fullHistoryScans).toBe(0);
    expect(custodyCalls).toHaveLength(200);
    expect(custodyCalls.every((entry) => active.has(entry.split(":")[2]!))).toBeTrue();
    expect([...f.heartbeats].sort()).toEqual([...active].sort());
    expect(authorizations()).toHaveLength(active.size);
    expect(
      authorizations().every(
        (message) =>
          active.has(message.attemptId) &&
          message.supervisorSequence === 1 &&
          message.authorizationMs === REVIEW_AGENT_MAX_AUTHORIZATION_MS,
      ),
    ).toBeTrue();

    const readyObservations = () => f.registry.observations.filter((observation) => observation.status === "ready");
    const beforeObservation = readyObservations().at(-1);
    if (!beforeObservation) throw new Error("Expected a ready SSH observation");
    await Bun.sleep(5);
    await f.manager.poll();
    const afterObservation = readyObservations().at(-1);
    expect(afterObservation).toBeDefined();
    expect(Date.parse(afterObservation!.heartbeatAt)).toBeGreaterThan(Date.parse(beforeObservation.heartbeatAt));
    expect(f.registry.environment.status).toBe("ready");

    const priorHeartbeats = f.heartbeats.length;
    const priorAuthorizations = authorizations().length;
    fullHistoryScans = 0;
    f.transports[0]!.emitBatch([...active].map((attemptId) => heartbeatFrame(attemptId, 2)));
    await until(
      () =>
        f.heartbeats.length === priorHeartbeats + active.size &&
        authorizations().length === priorAuthorizations + active.size,
    );
    expect(fullHistoryScans).toBe(0);
    expect(
      authorizations()
        .slice(-active.size)
        .every((message) => message.supervisorSequence === 2),
    ).toBeTrue();
  } finally {
    abort.abort();
    await f.manager.stop();
    await Promise.allSettled(completions);
  }
});
