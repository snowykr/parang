import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../contracts/canonical.js";
import {
  type ComputeEnvironment,
  type ComputeEnvironmentObservation,
  type ComputeEnvironmentStore,
  type ComputeReservation,
  computeEnvironmentConfigurationIdentity,
} from "../storage/compute-environments.js";
import type { RemoteWorktreeCustody } from "../storage/remote-worktree-custody.js";
import { assertCheckoutPolicyBlock } from "../storage/repository-types.js";
import { parangVersion } from "../version.js";
import {
  COMPUTE_REQUIRED_CAPABILITIES,
  COMPUTE_SDK_VERSION,
  ComputeAgentChannel,
  computeRuntimeDigest,
} from "./compute-agent-channel.js";
import { createComputeSourceBundle } from "./compute-source-cache.js";
import {
  type ComputeSshConfig,
  ComputeSshPrerequisiteError,
  type ComputeSshSession,
  discoverComputeSshEntrypoint,
  discoverComputeSshHostKeys,
  openComputeSshSession,
  probeComputeSshLanding,
  resolveComputeSshEndpoint,
} from "./compute-ssh.js";
import { selectComputeExecution } from "./compute-wsl.js";
import {
  type RemoteReviewCompute,
  type RemoteReviewComputeInput,
  type RemoteReviewDelivery,
  RemoteReviewEnvironmentError,
  type RemoteReviewNegativeOutcome,
  type RemoteReviewOutcome,
} from "./remote-review-compute.js";
import {
  REVIEW_AGENT_MAX_ANALYSIS_BYTES,
  REVIEW_AGENT_MAX_AUTHORIZATION_MS,
  REVIEW_AGENT_MAX_SOURCE_BYTES,
  REVIEW_AGENT_MAX_SOURCE_CHUNK_BYTES,
  type ReviewAgentDrainReceipt,
  type ReviewAgentMessage,
  type ReviewAttemptDescriptor,
  reviewAttemptDescriptorDigest,
} from "./review-agent-protocol.js";
import { isReviewObjectDrainUnresolved } from "./review-object-transfer.js";

type Hello = Extract<ReviewAgentMessage, { type: "hello" }>;
type AcceptedReceipt = Pick<
  RemoteReviewDelivery,
  "environmentId" | "agentIncarnation" | "descriptorDigest" | "resultDigest"
> & { readonly claimToken: string; readonly agentId: string | null };
interface NegativeReceipt {
  readonly claimToken: string;
  readonly jobId: string;
  readonly environmentId: string;
  readonly agentId: string;
  readonly agentIncarnation: string;
  readonly descriptorDigest: string;
  readonly resultDigest: string;
  readonly outcome: RemoteReviewNegativeOutcome;
}
type OrphanReceipt = Omit<NegativeReceipt, "outcome">;
export interface ComputeSessionManagerOptions {
  readonly store: ComputeEnvironmentStore;
  readonly custody?: RemoteWorktreeCustody;
  readonly policyDigest: string;
  /** Current new-job preset; running descriptors retain their admitted preset. */
  readonly readPreset: () => Promise<string>;
  readonly runtimeVersion?: string;
  readonly sdkVersion?: string;
  readonly connect?: (config: ComputeSshConfig, options: { signal: AbortSignal }) => Promise<ComputeSshSession>;
  readonly resolveEndpoint?: typeof resolveComputeSshEndpoint;
  readonly probeLanding?: typeof probeComputeSshLanding;
  readonly discoverHostKeys?: typeof discoverComputeSshHostKeys;
  readonly discoverEntrypoint?: typeof discoverComputeSshEntrypoint;
  readonly sourceGit?: (gitDir: string, args: readonly string[], signal: AbortSignal) => Promise<string>;
  readonly hasLiveClaim: (jobId: string, claimToken: string) => boolean;
  readonly heartbeat: (
    jobId: string,
    claimToken: string,
    evidence: {
      environmentId: string;
      agentIncarnation: string;
      descriptorDigest: string;
      observedAt: string;
      supervisorSequence: number;
    },
  ) => "renewed" | "expired" | "revoked" | "stale";
  readonly readAcceptedResult: (claimToken: string) => AcceptedReceipt | null;
  readonly readNegativeResult: (claimToken: string) => NegativeReceipt | null;
  readonly recordNegativeResult: (receipt: NegativeReceipt) => boolean;
  readonly cancelUnrestoredAttempt: (jobId: string, claimToken: string) => boolean;
  readonly readOrphanResult: (claimToken: string) => OrphanReceipt | null;
  readonly recordOrphanResult: (receipt: OrphanReceipt) => boolean;
  readonly pollIntervalMs?: number;
  readonly responseTimeoutMs?: number;
  readonly livenessTimeoutMs?: number;
  readonly reconnectGraceMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly random?: () => number;
}
interface Session {
  readonly key: string;
  environment: ComputeEnvironment;
  readonly abort: AbortController;
  channel?: ComputeAgentChannel;
  hello?: Hello;
  execution?: ComputeSshConfig["execution"];
  ready: boolean;
  blocked: boolean;
  connecting: boolean;
  failures: number;
  nextConnect: number;
  lastReconcile: number;
  seenSequences: Map<string, number>;
  heldSourceRoot?: string;
  journalReconciled?: boolean;
  readonly retainedAcks: Map<string, RemoteReviewDelivery>;
  readonly retainedNegativeAcks: Map<string, RemoteReviewDelivery>;
  readonly retainedOrphanAcks: Map<string, RemoteReviewDelivery>;
  readonly pendingOrphanResults: Map<string, RemoteReviewDelivery>;
  quarantineAfterAck?: { readonly attemptId: string; readonly channel: ComputeAgentChannel };
  operation?: Promise<void>;
}
interface Attempt {
  readonly input: RemoteReviewComputeInput;
  readonly descriptor: ReviewAttemptDescriptor;
  readonly digest: string;
  readonly resolve: (outcome: RemoteReviewOutcome) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
  readonly abort: AbortController;
  disconnectedAt?: number;
  completedDelivery?: RemoteReviewDelivery;
  dispatching?: ComputeAgentChannel;
  settled: boolean;
}

/** Owned only by the singleton review-worker. Registry reads never create sessions. */
export class ComputeSessionManager implements RemoteReviewCompute {
  private readonly sessions = new Map<string, Session>();
  private readonly attempts = new Map<string, Attempt>();
  private readonly sourceWork = new Set<Promise<void>>();
  private readonly preparation = new Map<string, Promise<void>>();
  private preset?: string;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private polling = false;
  private pollOperation?: Promise<void>;
  private readonly responseTimeoutMs: number;
  private readonly livenessTimeoutMs: number;
  private readonly reconnectGraceMs: number;
  constructor(private readonly options: ComputeSessionManagerOptions) {
    this.responseTimeoutMs = options.responseTimeoutMs ?? 15_000;
    this.livenessTimeoutMs = options.livenessTimeoutMs ?? 45_000;
    this.reconnectGraceMs = options.reconnectGraceMs ?? 60_000;
    for (const value of [
      options.pollIntervalMs ?? 1_000,
      this.responseTimeoutMs,
      this.livenessTimeoutMs,
      this.reconnectGraceMs,
      options.reconnectBaseMs ?? 1_000,
      options.reconnectMaxMs ?? 30_000,
    ])
      if (!Number.isSafeInteger(value) || value < 1 || value > REVIEW_AGENT_MAX_AUTHORIZATION_MS)
        throw new TypeError("Invalid compute session timeout");
  }
  start(): void {
    if (this.stopped) throw new Error("Compute session manager has stopped");
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.poll();
    }, this.options.pollIntervalMs ?? 1_000);
    void this.poll();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    await this.pollOperation?.catch(() => {});
    for (const task of this.attempts.values()) {
      if (!task.settled) task.reject(new RemoteReviewEnvironmentError("Compute coordinator stopped"));
      task.settled = true;
      task.abort.abort();
      task.cleanup();
    }
    this.attempts.clear();
    for (const session of this.sessions.values()) {
      this.observe(session, "offline", "Compute coordinator stopped");
      session.abort.abort();
    }
    await Promise.allSettled(
      [...this.sessions.values()].map(async (session) => {
        await session.channel?.close();
        await session.operation;
      }),
    );
    await Promise.allSettled([...this.sourceWork]);
    this.sessions.clear();
  }
  /** Exposed for explicit, serialized probe/retry consumption and deterministic drivers. */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pollOperation) return this.pollOperation;
    const operation = this.pollPass();
    this.pollOperation = operation;
    void operation
      .finally(() => {
        if (this.pollOperation === operation) delete this.pollOperation;
      })
      .catch(() => {});
    return operation;
  }
  private async pollPass(): Promise<void> {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      try {
        this.preset = await this.options.readPreset();
      } catch {
        // Config failures withdraw new-job capacity, never interrupt admitted attempts.
        delete this.preset;
      }
      if (this.stopped) return;
      const desired = this.options.store.list().filter((environment) => environment.kind === "ssh");
      const allReservations = this.options.store.listReservations();
      const reservations = allReservations.filter((row) => row.state !== "RELEASED");
      // Process recovery cannot restore an in-memory validator merely by finding
      // a live lease or SSH peer. Revoke before reconnect, even while offline.
      for (const reservation of allReservations) {
        if (
          reservation.environmentId !== "local" &&
          reservation.descriptorDigest !== null &&
          (reservation.state !== "RELEASED" || this.options.hasLiveClaim(reservation.jobId, reservation.claimToken)) &&
          !this.hasValidationContext(reservation) &&
          !this.options.readAcceptedResult(reservation.claimToken) &&
          !this.options.readNegativeResult(reservation.claimToken)
        )
          await this.cancelUnrestored(reservation);
      }
      const held = this.options.custody?.listHeld() ?? [];
      const wanted = new Map<string, ComputeEnvironment>();
      for (const environment of desired) {
        for (const reservation of reservations.filter(
          (row) => row.environmentId === environment.id && row.configurationRevision !== environment.revision,
        )) {
          wanted.set(this.key(environment.id, reservation.configuration), {
            ...environment,
            revision: reservation.configurationRevision,
            connection: reservation.configuration.connection,
            pinnedHostKey: reservation.configuration.pinnedHostKey,
            enabled: false,
          });
        }
        for (const custody of held.filter((row) => row.environmentId === environment.id)) {
          const key = this.key(environment.id, custody.configuration);
          if (!wanted.has(key))
            wanted.set(key, {
              ...environment,
              revision: custody.configurationRevision,
              connection: custody.configuration.connection,
              pinnedHostKey: custody.configuration.pinnedHostKey,
              enabled: false,
            });
        }
        if (
          environment.enabled ||
          held.some((row) => row.environmentId === environment.id) ||
          reservations.some((row) => row.environmentId === environment.id) ||
          this.options.store.pendingProbes().some((probe) => probe.environmentId === environment.id)
        )
          wanted.set(this.key(environment.id, environment), environment);
      }
      for (const [key, session] of this.sessions) {
        if (wanted.has(key)) continue;
        this.sessions.delete(key);
        session.abort.abort();
        void session.channel?.close().catch(() => {});
      }
      for (const [key, environment] of wanted) {
        let session = this.sessions.get(key);
        if (session === undefined) {
          session = {
            key,
            environment,
            abort: new AbortController(),
            ready: false,
            blocked: false,
            connecting: false,
            failures: 0,
            nextConnect: 0,
            lastReconcile: 0,
            seenSequences: new Map(),
            retainedAcks: new Map(),
            retainedNegativeAcks: new Map(),
            retainedOrphanAcks: new Map(),
            pendingOrphanResults: new Map(),
          };
          this.sessions.set(key, session);
        } else if (session.environment.revision !== environment.revision) {
          session.environment = environment;
        }
        // Refresh scheduling readiness without consuming an explicit journal probe.
        if (session.ready) this.options.store.recordObservation(environment.id, this.observation(session, "ready"));
        const probe = this.options.store
          .pendingProbes()
          .find(
            (request) =>
              request.environmentId === environment.id && request.configurationRevision === environment.revision,
          );
        if (probe !== undefined && session.channel === undefined && !session.connecting) {
          session.nextConnect = 0;
          session.blocked = false;
        }
        if (
          session.channel !== undefined &&
          performance.now() - session.channel.lastReceivedAt > this.livenessTimeoutMs
        ) {
          await this.detach(session, "Compute protocol liveness expired");
        }
        if (this.stopped) break;
        if (
          session.channel === undefined &&
          !session.connecting &&
          !session.blocked &&
          performance.now() >= session.nextConnect
        ) {
          session.connecting = true;
          session.operation = this.attach(session)
            .catch(async (error: unknown) => {
              if (error instanceof ComputeSshPrerequisiteError) {
                await this.detach(session!, error.message, "blocked");
                return;
              }
              await this.detach(session!, "Compute connection, compatibility, or reconciliation failed");
            })
            .finally(() => {
              session!.connecting = false;
            });
        } else if (
          session.hello !== undefined &&
          session.channel !== undefined &&
          (probe !== undefined ||
            performance.now() - session.lastReconcile >= Math.min(10_000, this.livenessTimeoutMs / 2)) &&
          !session.connecting
        ) {
          session.connecting = true;
          session.operation = this.reconcile(session)
            .catch(async () => {
              await this.detach(session!, "Compute journal reconciliation failed");
            })
            .finally(() => {
              session!.connecting = false;
            });
        }
      }
      for (const [attemptId, attempt] of this.attempts) {
        if (attempt.settled) {
          // Claim expiry retires only local memory, never the remote spool or occupancy.
          if (attempt.completedDelivery && !this.options.hasLiveClaim(attempt.input.jobId, attemptId))
            this.retireAttempt(attempt);
          continue;
        }
        if (
          Date.now() >= attempt.descriptor.deadlineMs ||
          (attempt.disconnectedAt !== undefined && performance.now() - attempt.disconnectedAt >= this.reconnectGraceMs)
        ) {
          this.retireAttempt(attempt);
          attempt.abort.abort();
          attempt.reject(new RemoteReviewEnvironmentError("Compute reconnect grace or attempt deadline expired"));
          await this.cancel(attemptId, "deadline");
        }
      }
    } finally {
      this.polling = false;
    }
  }
  async execute(input: RemoteReviewComputeInput): Promise<RemoteReviewOutcome> {
    if (this.stopped || input.signal.aborted) throw new RemoteReviewEnvironmentError("Compute request was stopped");
    if (this.attempts.has(input.attemptId))
      throw new RemoteReviewEnvironmentError("Compute attempt is already attached");
    const reservation = this.options.store
      .listReservations(input.environmentId)
      .find((row) => row.claimToken === input.attemptId && row.jobId === input.jobId);
    const session = reservation && this.sessions.get(this.key(input.environmentId, reservation.configuration));
    if (
      !reservation ||
      !session?.ready ||
      !session.hello ||
      session.hello.agentIncarnation !== input.agentIncarnation ||
      !this.options.hasLiveClaim(input.jobId, input.attemptId)
    )
      throw new RemoteReviewEnvironmentError("No reconciled compatible session for this remote assignment");
    if (session.hello.policyDigest !== input.policyDigest || !session.hello.presets.includes(input.preset)) {
      // A config change can race placement. Reject only this new assignment;
      // detaching would strand other attempts using their original descriptors.
      this.observe(session, "blocked", "Executor lacks the admitted job policy or hot-reloaded preset");
      throw new RemoteReviewEnvironmentError("Executor is incompatible with the admitted review configuration");
    }
    const deadlineMs = Date.parse(input.deadline);
    const timeoutMs = Math.min(86_400_000, deadlineMs - Date.now());
    if (!Number.isSafeInteger(deadlineMs) || timeoutMs <= 0)
      throw new RemoteReviewEnvironmentError("Compute deadline expired");
    const descriptor: ReviewAttemptDescriptor = {
      attemptId: input.attemptId,
      jobId: input.jobId,
      environmentId: input.environmentId,
      agentIncarnation: input.agentIncarnation,
      repositoryId: input.repository.id,
      pullRequestUrl: input.pullRequestUrl,
      headSha: input.headSha,
      baseSha: input.baseSha,
      admissionDigest: input.admissionDigest,
      contextDigest: sha256Hex(input.readonlyContext),
      admittedContext: input.readonlyContext,
      policyDigest: input.policyDigest,
      runtimeDigest: computeRuntimeDigest(session.hello.runtimeVersion, session.hello.sdkVersion),
      preset: input.preset,
      deadlineMs,
      limits: {
        timeoutMs,
        outputBytes: REVIEW_AGENT_MAX_ANALYSIS_BYTES,
        authorizationMs: REVIEW_AGENT_MAX_AUTHORIZATION_MS,
      },
    };
    const digest = reviewAttemptDescriptorDigest(descriptor);
    const negative = this.options.readNegativeResult(input.attemptId);
    if (negative) {
      if (
        negative.jobId !== input.jobId ||
        !this.matchesNegativeReceipt(session, {
          attemptId: input.attemptId,
          environmentId: input.environmentId,
          agentIncarnation: input.agentIncarnation,
          descriptorDigest: digest,
          resultDigest: negative.resultDigest,
        })
      )
        throw new RemoteReviewEnvironmentError("Remote attempt conflicts with its durable negative receipt");
      return negative.outcome;
    }
    if (reservation.state === "CANCELLING" || reservation.state === "RELEASED")
      throw new RemoteReviewEnvironmentError("Remote attempt is already cancelled or drained");
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        const task = this.attempts.get(input.attemptId);
        if (task !== undefined && !task.settled) {
          this.retireAttempt(task);
          task.abort.abort();
          reject(new RemoteReviewEnvironmentError("Remote compute claim cancelled"));
        }
        void this.cancel(input.attemptId, "claim_revoked").catch(() => {});
      };
      const task: Attempt = {
        input,
        descriptor,
        digest,
        resolve,
        reject,
        settled: false,
        abort: new AbortController(),
        cleanup: () => {
          input.signal.removeEventListener("abort", abort);
        },
      };
      this.attempts.set(input.attemptId, task);
      input.signal.addEventListener("abort", abort, { once: true });
      if (input.signal.aborted) {
        abort();
        return;
      }
      this.launchDispatch(session, task, "Compute dispatch interrupted");
    });
  }
  async waitForAttemptPreparation(attemptId: string): Promise<void> {
    for (;;) {
      const operation = this.preparation.get(attemptId);
      if (!operation) return;
      try {
        await operation;
      } catch (error) {
        if (isReviewObjectDrainUnresolved(error)) throw error;
      }
      if (this.preparation.get(attemptId) === operation) {
        this.preparation.delete(attemptId);
        return;
      }
    }
  }
  async acknowledge(delivery: RemoteReviewDelivery): Promise<void> {
    const receipt = this.options.readAcceptedResult(delivery.attemptId);
    if (
      !receipt ||
      receipt.claimToken !== delivery.attemptId ||
      receipt.environmentId !== delivery.environmentId ||
      receipt.agentIncarnation !== delivery.agentIncarnation ||
      receipt.descriptorDigest !== delivery.descriptorDigest ||
      receipt.resultDigest !== delivery.resultDigest
    )
      throw new RemoteReviewEnvironmentError("Result acknowledgement requires an exact durable accepted receipt");
    this.retireAcceptedAttempt(delivery);
    const session = this.findSession(delivery.environmentId, delivery.attemptId);
    if (!session || !this.matchesAcceptedReceipt(session, delivery) || !session.journalReconciled)
      throw new RemoteReviewEnvironmentError("Result acknowledgement waits for a reconciled matching agent identity");
    await this.sendAcceptedAck(session, delivery);
  }
  async reject(delivery: RemoteReviewDelivery): Promise<void> {
    const task = this.attempts.get(delivery.attemptId);
    const completed = task?.completedDelivery;
    const session = this.findSession(delivery.environmentId, delivery.attemptId);
    if (
      !task?.settled ||
      !completed ||
      !session?.hello ||
      session.hello.agentIncarnation !== delivery.agentIncarnation ||
      task.input.signal.aborted ||
      !this.options.hasLiveClaim(task.input.jobId, delivery.attemptId) ||
      completed.environmentId !== delivery.environmentId ||
      completed.agentIncarnation !== delivery.agentIncarnation ||
      completed.descriptorDigest !== delivery.descriptorDigest ||
      completed.resultDigest !== delivery.resultDigest ||
      !this.options.recordNegativeResult({
        claimToken: delivery.attemptId,
        jobId: task.input.jobId,
        environmentId: delivery.environmentId,
        agentId: session.hello.agentId,
        agentIncarnation: delivery.agentIncarnation,
        descriptorDigest: delivery.descriptorDigest,
        resultDigest: delivery.resultDigest,
        outcome: {
          kind: "controller_rejected_analysis",
          reason: "Controller rejected remote analysis against immutable evidence",
        },
      })
    )
      throw new RemoteReviewEnvironmentError(
        "Analysis rejection requires the exact live completed delivery and durable receipt",
      );
    task.cleanup();
    this.attempts.delete(delivery.attemptId);
    // The immutable receipt, not an in-memory decision, authorizes transport retirement.
    await this.sendNegativeAck(session, delivery);
  }
  async send(environmentId: string, message: ReviewAgentMessage): Promise<void> {
    const environment = this.options.store.get(environmentId);
    const session = environment && this.sessions.get(this.key(environmentId, environment));
    if (!session?.ready || !session.channel)
      throw new RemoteReviewEnvironmentError("Compute environment is not reconciled");
    await session.channel.send(message);
  }
  private key(id: string, configuration: Pick<ComputeEnvironment, "connection" | "pinnedHostKey">): string {
    return `${id}@${computeEnvironmentConfigurationIdentity(configuration)}`;
  }
  private findSession(id: string, attemptId: string): Session | undefined {
    const reservation = this.options.store.listReservations(id).find((row) => row.claimToken === attemptId);
    return reservation && this.sessions.get(this.key(id, reservation.configuration));
  }
  private observation(
    session: Session,
    status: ComputeEnvironmentObservation["status"],
    diagnostic?: string,
  ): ComputeEnvironmentObservation {
    if (status === "ready" && (this.preset === undefined || !session.hello?.presets.includes(this.preset))) {
      status = "blocked";
      diagnostic =
        this.preset === undefined
          ? "Review configuration could not be reloaded; repair it to restore new-job readiness"
          : "Executor lacks the configured review preset; provision it to restore new-job readiness";
    }
    const at = Date.now();
    return {
      configurationRevision: session.environment.revision,
      agentIncarnation: session.hello?.agentIncarnation ?? "unverified",
      agentId: session.hello?.agentId ?? null,
      status,
      ready: status === "ready",
      compatible: session.hello !== undefined,
      reconciled: status === "ready",
      heartbeatAt: new Date(at).toISOString(),
      expiresAt: new Date(at + this.livenessTimeoutMs).toISOString(),
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...(status !== "ready" || !session.execution
        ? {}
        : {
            effectiveExecutionMode: session.execution.mode === "wsl" ? ("wsl" as const) : ("native" as const),
            ...(session.execution.mode === "wsl" ? { effectiveWslDistribution: session.execution.distribution } : {}),
          }),
    };
  }
  private observe(session: Session, status: ComputeEnvironmentObservation["status"], diagnostic?: string): void {
    const observation = this.observation(session, status, diagnostic);
    this.options.store.recordObservation(session.environment.id, observation);
    const probe = this.options.store
      .pendingProbes()
      .find(
        (request) =>
          request.environmentId === session.environment.id &&
          request.configurationRevision === session.environment.revision,
      );
    if (probe !== undefined && status !== "reconciling")
      this.options.store.completeProbe(session.environment.id, probe.generation, observation);
  }
  private async attach(session: Session): Promise<void> {
    const environment = session.environment;
    const connection = environment.connection;
    if (!connection) throw new Error("Missing SSH connection");
    this.observe(session, "reconciling", "Connecting and reconciling agent journal");
    const endpoint = await (this.options.resolveEndpoint ?? resolveComputeSshEndpoint)(connection, {
      signal: session.abort.signal,
    });
    if (environment.pinnedHostKey === null) {
      const candidates = await (this.options.discoverHostKeys ?? discoverComputeSshHostKeys)(endpoint, {
        signal: session.abort.signal,
      });
      const preference = [
        "ssh-ed25519",
        "ecdsa-sha2-nistp256",
        "ecdsa-sha2-nistp384",
        "ecdsa-sha2-nistp521",
        "ssh-rsa",
      ];
      const candidate = [...candidates].sort(
        (a, b) =>
          preference.indexOf(a.publicKey.split(" ")[0]!) - preference.indexOf(b.publicKey.split(" ")[0]!) ||
          a.fingerprint.localeCompare(b.fingerprint),
      )[0];
      if (candidate) this.options.store.recordHostKeyCandidate(environment.id, environment.revision, candidate);
      this.observe(
        session,
        "blocked",
        "Verify and explicitly approve the observed SSH host key fingerprint; discovery is unauthenticated",
      );
      session.nextConnect = performance.now() + (this.options.reconnectMaxMs ?? 30_000);
      return;
    }
    const config = {
      ...endpoint,
      environmentId: environment.id,
      hostKey: environment.pinnedHostKey,
      ...(connection.entrypoint === undefined ? {} : { entrypoint: connection.entrypoint }),
      ...(connection.runtimePath === undefined ? {} : { runtimePath: connection.runtimePath }),
      ...(connection.workspaceRoot === undefined ? {} : { workspaceRoot: connection.workspaceRoot }),
      ...(connection.cacheRoot === undefined ? {} : { cacheRoot: connection.cacheRoot }),
    };
    const probe = await (this.options.probeLanding ?? probeComputeSshLanding)(config, { signal: session.abort.signal });
    const snapshots = this.reservations(session)
      .map((row) => row.configuration)
      .filter((configuration) => configuration.effectiveExecutionMode != null);
    const actualModes = new Set(
      snapshots.map(
        (configuration) => `${configuration.effectiveExecutionMode}:${configuration.effectiveWslDistribution ?? ""}`,
      ),
    );
    if (actualModes.size > 1)
      throw new Error("Conflicting active execution environments require operator reconciliation");
    const snapshot = snapshots[0];
    const requestedMode = snapshot?.effectiveExecutionMode ?? connection.executionMode ?? "auto";
    const requestedDistribution = snapshot?.effectiveWslDistribution ?? connection.wslDistribution;
    session.execution = selectComputeExecution(probe.landing, {
      mode: requestedMode === "native" ? "native-linux" : requestedMode,
      ...(requestedDistribution == null ? {} : { distribution: requestedDistribution }),
    });
    const entrypoint = await (this.options.discoverEntrypoint ?? discoverComputeSshEntrypoint)(
      { ...config, execution: session.execution },
      { signal: session.abort.signal },
    );
    delete session.hello;
    session.journalReconciled = false;
    const transport = await (this.options.connect ?? openComputeSshSession)(
      { ...config, entrypoint, execution: session.execution },
      { signal: session.abort.signal },
    );
    if (this.stopped || session.abort.signal.aborted) {
      await transport.close();
      return;
    }
    const channel = new ComputeAgentChannel(transport);
    session.channel = channel;
    void transport.exited.then(
      (result) => {
        if (
          result.exitCode !== 0 &&
          /host key verification failed|remote host identification has changed|host key.*mismatch/i.test(result.stderr)
        )
          void this.detach(
            session,
            "SSH host key changed or failed pinned verification; explicit operator approval is required",
            "blocked",
          );
      },
      () => {},
    );
    const helloPromise = channel.waitFor((message) => message.type === "hello", this.responseTimeoutMs);
    channel.subscribe((message) => {
      this.receive(session, message);
    });
    void channel.closed.then(() => {
      if (session.channel === channel) void this.detach(session, "Compute transport disconnected");
    });
    const hello = await helloPromise;
    if (hello.type !== "hello") throw new Error("Missing agent hello");
    if (
      hello.environmentId !== environment.id ||
      hello.runtimeVersion !== (this.options.runtimeVersion ?? parangVersion()) ||
      hello.sdkVersion !== (this.options.sdkVersion ?? COMPUTE_SDK_VERSION) ||
      hello.policyDigest !== this.options.policyDigest ||
      COMPUTE_REQUIRED_CAPABILITIES.some((capability) => !hello.capabilities.includes(capability))
    ) {
      this.observe(session, "blocked", "Agent runtime, SDK, policy, or readiness capabilities are incompatible");
      await this.detach(session, "Agent compatibility checks failed", "blocked");
      return;
    }
    session.hello = hello;
    await this.reconcile(session);
    session.failures = 0;
  }
  private reservations(session: Session): readonly ComputeReservation[] {
    return this.options.store
      .listReservations(session.environment.id)
      .filter((row) => this.key(row.environmentId, row.configuration) === session.key && row.state !== "RELEASED");
  }
  private async reconcile(session: Session): Promise<void> {
    const channel = session.channel;
    if (!channel || !session.hello) throw new Error("Agent is detached");
    const reservations = this.reservations(session).filter((row) => row.descriptorDigest !== null);
    // Protect other approved revisions that happen to attach to the same
    // resident agent. Reconciliation must not cancel their live supervisors.
    const inventory = this.options.store
      .listReservations(session.environment.id)
      .filter((row) => row.state !== "RELEASED" && row.descriptorDigest !== null);
    if (inventory.length > 256) throw new Error("Too many unresolved journal entries");
    const response = channel.waitFor((message) => message.type === "reconcile_ack", this.responseTimeoutMs);
    const [, message] = await Promise.all([
      channel.send({
        version: 1,
        type: "reconcile",
        attempts: inventory.map((row) => ({ attemptId: row.claimToken, descriptorDigest: row.descriptorDigest! })),
      }),
      response,
    ]);
    if (message.type !== "reconcile_ack") throw new Error("Missing journal reconciliation");
    let reconciled = true;
    const seen = new Set<string>();
    for (const remote of message.attempts) {
      if (seen.has(remote.attemptId)) throw new Error("Duplicate reconciled attempt");
      seen.add(remote.attemptId);
      const reservation = reservations.find(
        (row) =>
          row.claimToken === remote.attemptId &&
          row.descriptorDigest === remote.descriptorDigest &&
          ((row.agentIncarnation === session.hello!.agentIncarnation &&
            (row.agentId === null || row.agentId === session.hello!.agentId)) ||
            (remote.state === "drained" &&
              remote.drainReceipt !== undefined &&
              row.environmentId === remote.drainReceipt.environmentId &&
              row.agentId !== null &&
              row.agentId === remote.drainReceipt.agentId &&
              row.agentId === session.hello!.agentId &&
              row.agentIncarnation === remote.drainReceipt.agentIncarnation &&
              row.claimToken === remote.drainReceipt.attemptId &&
              row.descriptorDigest === remote.drainReceipt.descriptorDigest)),
      );
      const negative = this.options.readNegativeResult(remote.attemptId);
      if (negative) {
        const delivery = {
          attemptId: remote.attemptId,
          environmentId: negative.environmentId,
          agentIncarnation: negative.agentIncarnation,
          descriptorDigest: remote.descriptorDigest,
          resultDigest: negative.resultDigest,
        };
        if (
          !this.matchesNegativeReceipt(session, delivery) ||
          (remote.resultDigest !== null && remote.resultDigest !== negative.resultDigest)
        ) {
          reconciled = false;
          continue;
        }
        if (remote.resultDigest === negative.resultDigest) this.queueNegativeAck(session, delivery);
        // Only exact physical drain (including authenticated recovery of the
        // original owner) releases occupancy; a result receipt and ACK cannot.
        if (
          remote.state === "drained" &&
          reservation !== undefined &&
          !this.recordDrain(session, reservation, remote.drainReceipt)
        )
          reconciled = false;
        continue;
      }
      const receipt = this.options.readAcceptedResult(remote.attemptId);
      if (receipt && remote.resultDigest === receipt.resultDigest) {
        this.queueAcceptedAck(session, {
          attemptId: remote.attemptId,
          environmentId: receipt.environmentId,
          agentIncarnation: receipt.agentIncarnation,
          descriptorDigest: remote.descriptorDigest,
          resultDigest: receipt.resultDigest,
        });
      }
      if (remote.resultDigest !== null) {
        const retained = this.options.store
          .listReservations(session.environment.id)
          .find(
            (row) =>
              row.claimToken === remote.attemptId &&
              row.descriptorDigest === remote.descriptorDigest &&
              this.key(row.environmentId, row.configuration) === session.key,
          );
        if (retained)
          this.retireOrphanResult(session, retained, {
            attemptId: remote.attemptId,
            environmentId: retained.environmentId,
            agentIncarnation: retained.agentIncarnation!,
            descriptorDigest: remote.descriptorDigest,
            resultDigest: remote.resultDigest,
          });
      }
      if (reservation === undefined) {
        const belongsToOtherRevision = inventory.some(
          (row) =>
            row.claimToken === remote.attemptId &&
            row.descriptorDigest === remote.descriptorDigest &&
            row.agentIncarnation === session.hello!.agentIncarnation &&
            (row.agentId === null || row.agentId === session.hello!.agentId),
        );
        if (belongsToOtherRevision) continue;
        // State or absence alone cannot speak for a previous incarnation.
        if (reservations.some((row) => row.claimToken === remote.attemptId)) reconciled = false;
        if (remote.state !== "drained" && remote.state !== "unknown") {
          reconciled = false;
          await channel.send({
            version: 1,
            type: "cancel",
            attemptId: remote.attemptId,
            descriptorDigest: remote.descriptorDigest,
            reason: "reconcile",
          });
        }
        continue;
      }
      if (remote.state === "drained") {
        if (!receipt && !this.hasValidationContext(reservation)) await this.cancelUnrestored(reservation);
        // Physical drain does not discard retained result identity or receipt
        // authority. In particular it must never manufacture start proof.
        if (!this.recordDrain(session, reservation, remote.drainReceipt)) reconciled = false;
        else if (remote.resultDigest !== null)
          this.retireOrphanResult(session, reservation, {
            attemptId: remote.attemptId,
            environmentId: reservation.environmentId,
            agentIncarnation: reservation.agentIncarnation!,
            descriptorDigest: remote.descriptorDigest,
            resultDigest: remote.resultDigest,
          });
      } else if (
        remote.state === "unknown" &&
        (reservation.state === "CANCELLING" || !this.hasValidationContext(reservation))
      ) {
        await this.cancelUnrestored(reservation);
        // Absence is not evidence. Only the original authenticated owner may
        // durably close admission for the exact immutable reservation identity.
        if (!(await this.cancelUnknown(session, reservation))) reconciled = false;
      } else if (!receipt && !this.hasValidationContext(reservation)) {
        reconciled = false;
        await this.cancelUnrestored(reservation);
      } else if (reservation.state === "CANCELLING") {
        reconciled = false;
        if (remote.state !== "unknown")
          await channel.send({
            version: 1,
            type: "cancel",
            attemptId: remote.attemptId,
            descriptorDigest: remote.descriptorDigest,
            reason: "reconcile",
          });
      } else if (remote.state === "unknown") {
        const task = this.attempts.get(remote.attemptId);
        if (
          task &&
          !task.settled &&
          ["DISPATCHING", "UNRESOLVED"].includes(reservation.state) &&
          this.options.hasLiveClaim(reservation.jobId, reservation.claimToken)
        ) {
          delete task.disconnectedAt;
          this.launchDispatch(session, task, "Compute redispatch interrupted");
        } else {
          reconciled = false;
          this.unresolve(reservation);
        }
      } else if (remote.state === "preparing" && this.options.hasLiveClaim(reservation.jobId, reservation.claimToken)) {
        const task = this.attempts.get(remote.attemptId);
        if (task && !task.settled) {
          if (reservation.state === "UNRESOLVED")
            this.options.store.transitionReservation(reservation.claimToken, "UNRESOLVED", "DISPATCHING", {
              descriptorDigest: remote.descriptorDigest,
              agentIncarnation: session.hello.agentIncarnation,
              agentId: session.hello.agentId,
            });
          delete task.disconnectedAt;
          this.launchDispatch(session, task, "Source preparation replay interrupted");
        } else {
          reconciled = false;
          await channel.send({
            version: 1,
            type: "cancel",
            attemptId: remote.attemptId,
            descriptorDigest: remote.descriptorDigest,
            reason: "reconcile",
          });
        }
      } else if (!this.options.hasLiveClaim(reservation.jobId, reservation.claimToken)) {
        reconciled = false;
        await channel.send({
          version: 1,
          type: "cancel",
          attemptId: remote.attemptId,
          descriptorDigest: remote.descriptorDigest,
          reason: "claim_revoked",
        });
      } else if (remote.state === "running") {
        if (reservation.state === "DISPATCHING" || reservation.state === "UNRESOLVED")
          this.options.store.transitionReservation(reservation.claimToken, reservation.state, "RUNNING", {
            ...(reservation.agentId === null ? {} : { agentId: session.hello.agentId }),
            agentIncarnation: session.hello.agentIncarnation,
            descriptorDigest: remote.descriptorDigest,
          });
        const task = this.attempts.get(remote.attemptId);
        if (task) delete task.disconnectedAt;
      } else reconciled = false;
    }
    if (reservations.some((row) => !seen.has(row.claimToken)))
      throw new Error("Incomplete agent journal reconciliation");
    if (session.channel !== channel) throw new Error("Attachment changed during reconciliation");
    session.journalReconciled = true;
    for (const delivery of session.retainedAcks.values()) await this.sendAcceptedAck(session, delivery);
    session.retainedAcks.clear();
    for (const delivery of session.retainedNegativeAcks.values()) await this.sendNegativeAck(session, delivery);
    session.retainedNegativeAcks.clear();
    for (const delivery of session.retainedOrphanAcks.values()) await this.sendOrphanAck(session, delivery);
    session.retainedOrphanAcks.clear();
    if (session.channel !== channel) return;
    session.ready = reconciled;
    session.lastReconcile = performance.now();
    this.observe(
      session,
      reconciled ? "ready" : "reconciling",
      reconciled ? undefined : "Waiting for unresolved executions to drain",
    );
    await this.sendReleases(session);
  }
  private async cancelUnknown(session: Session, reservation: ComputeReservation): Promise<boolean> {
    const channel = session.channel;
    const hello = session.hello;
    if (
      !channel ||
      !hello ||
      reservation.agentId !== hello.agentId ||
      reservation.agentIncarnation !== hello.agentIncarnation ||
      !reservation.descriptorDigest
    )
      return false;
    const identity = {
      attemptId: reservation.claimToken,
      descriptorDigest: reservation.descriptorDigest,
      environmentId: reservation.environmentId,
      agentId: reservation.agentId,
      agentIncarnation: reservation.agentIncarnation,
    };
    const response = channel.waitFor(
      (message) =>
        message.type === "cancel_unknown_ack" &&
        message.attemptId === identity.attemptId &&
        message.descriptorDigest === identity.descriptorDigest &&
        message.environmentId === identity.environmentId &&
        message.agentId === identity.agentId &&
        message.agentIncarnation === identity.agentIncarnation,
      this.responseTimeoutMs,
    );
    const [, message] = await Promise.all([
      channel.send({ version: 1, type: "cancel_unknown", ...identity }),
      response,
    ]);
    return (
      session.channel === channel &&
      message.type === "cancel_unknown_ack" &&
      message.drainReceipt !== null &&
      message.drainReceipt.evidence === "not_started" &&
      this.recordDrain(session, reservation, message.drainReceipt)
    );
  }
  private recordDrain(session: Session, reservation: ComputeReservation, receipt?: ReviewAgentDrainReceipt): boolean {
    const hello = session.hello;
    if (!hello || reservation.agentId !== hello.agentId || !reservation.descriptorDigest) return false;
    if (receipt) {
      if (
        receipt.agentId !== hello.agentId ||
        receipt.attemptId !== reservation.claimToken ||
        receipt.environmentId !== reservation.environmentId ||
        receipt.agentIncarnation !== reservation.agentIncarnation ||
        receipt.descriptorDigest !== reservation.descriptorDigest
      )
        return false;
    } else {
      // A legacy ACK may drain a durably started execution, but must not seal
      // weaker immutable evidence when its start ACK was lost. Only a typed
      // original-owner receipt can settle that ambiguous admission.
      if (!reservation.startedAt || reservation.agentIncarnation !== hello.agentIncarnation) return false;
    }
    const recorded = this.options.store.recordReservationDrain(
      reservation.claimToken,
      receipt ?? {
        environmentId: reservation.environmentId,
        agentId: hello.agentId,
        agentIncarnation: hello.agentIncarnation,
        descriptorDigest: reservation.descriptorDigest,
        evidence: "authenticated_drain",
      },
    );
    if (recorded) {
      const pending = session.pendingOrphanResults.get(reservation.claimToken);
      if (pending) this.retireOrphanResult(session, reservation, pending);
    }
    return recorded;
  }
  private receive(session: Session, message: ReviewAgentMessage): void {
    if (message.type === "hello" || message.type === "reconcile_ack" || !("attemptId" in message)) return;
    const reservation = this.options.store
      .listReservations(session.environment.id)
      .find(
        (row) =>
          this.key(row.environmentId, row.configuration) === session.key &&
          row.claimToken === message.attemptId &&
          row.descriptorDigest === message.descriptorDigest,
      );
    if (!reservation || !session.hello) return;
    if (
      message.type === "worktree_custody" &&
      message.environmentId === session.environment.id &&
      message.agentIncarnation === session.hello.agentIncarnation
    ) {
      if (this.options.custody?.recordHeld(message, reservation.claimToken, session.hello.agentIncarnation)) {
        this.queueAutomaticRelease(session, message.attemptId);
        void this.sendReleases(session).catch(() => this.detach(session, "Custody release dispatch interrupted"));
      }
      return;
    }
    if (
      message.type === "worktree_release_ack" &&
      message.environmentId === session.environment.id &&
      message.agentIncarnation === session.hello.agentIncarnation
    ) {
      this.options.custody?.acknowledgeRelease(message, session.hello.agentIncarnation);
      return;
    }
    if (
      message.type === "result" &&
      this.queueAcceptedAck(session, {
        attemptId: message.attemptId,
        environmentId: reservation.environmentId,
        agentIncarnation: message.agentIncarnation,
        descriptorDigest: message.descriptorDigest,
        resultDigest: message.resultDigest,
      }) &&
      // A receipt may race a still-running local task; preserve its result delivery.
      this.attempts.get(message.attemptId)?.settled !== false
    )
      return;
    if (
      message.type === "result" &&
      this.queueNegativeAck(session, {
        attemptId: message.attemptId,
        environmentId: reservation.environmentId,
        agentIncarnation: message.agentIncarnation,
        descriptorDigest: message.descriptorDigest,
        resultDigest: message.resultDigest,
      })
    )
      return;
    if (
      message.type === "result" &&
      this.retireOrphanResult(session, reservation, {
        attemptId: message.attemptId,
        environmentId: reservation.environmentId,
        agentIncarnation: message.agentIncarnation,
        descriptorDigest: message.descriptorDigest,
        resultDigest: message.resultDigest,
      })
    )
      return;
    if ((message.type === "cancel_ack" || message.type === "start_ack") && message.state === "drained") {
      this.recordDrain(session, reservation, message.drainReceipt);
      return;
    }
    if (
      reservation.agentIncarnation !== session.hello.agentIncarnation ||
      (reservation.agentId !== null && reservation.agentId !== session.hello.agentId)
    )
      return;
    if (message.type === "cancel_ack" || message.type === "start_ack") {
      if (
        message.type === "start_ack" &&
        message.state === "running" &&
        (reservation.state === "DISPATCHING" || reservation.state === "UNRESOLVED")
      )
        this.options.store.transitionReservation(reservation.claimToken, reservation.state, "RUNNING", {
          ...(reservation.agentId === null ? {} : { agentId: session.hello.agentId }),
          agentIncarnation: session.hello.agentIncarnation,
          descriptorDigest: message.descriptorDigest,
        });
    }
    if (message.type === "heartbeat" && message.agentIncarnation === session.hello.agentIncarnation) {
      if (!this.hasValidationContext(reservation)) {
        void this.cancelUnrestored(reservation).catch(() => {});
        return;
      }
      if (reservation.state === "CANCELLING" || reservation.state === "RELEASED") {
        void this.cancel(message.attemptId, "claim_revoked").catch(() => {});
        return;
      }
      const previous = session.seenSequences.get(message.attemptId) ?? -1;
      if (message.supervisorSequence <= previous) return;
      session.seenSequences.set(message.attemptId, message.supervisorSequence);
      void this.sendReleases(session).catch(() => this.detach(session, "Custody release dispatch interrupted"));
      const result = this.options.heartbeat(reservation.jobId, reservation.claimToken, {
        environmentId: reservation.environmentId,
        agentIncarnation: message.agentIncarnation,
        descriptorDigest: message.descriptorDigest,
        observedAt: new Date().toISOString(),
        supervisorSequence: message.supervisorSequence,
      });
      if (result === "renewed") {
        void session.channel
          ?.send({
            version: 1,
            type: "authorize",
            attemptId: message.attemptId,
            descriptorDigest: message.descriptorDigest,
            agentIncarnation: message.agentIncarnation,
            authorizationMs: REVIEW_AGENT_MAX_AUTHORIZATION_MS,
          })
          .catch(() => this.detach(session, "Authorization write failed"));
      } else if (result !== "stale") void this.cancel(message.attemptId, "claim_revoked").catch(() => {});
    }
    if (message.type !== "result" || message.agentIncarnation !== session.hello.agentIncarnation) return;
    const task = this.attempts.get(message.attemptId);
    if (
      !task ||
      task.settled ||
      task.digest !== message.descriptorDigest ||
      !this.options.hasLiveClaim(reservation.jobId, reservation.claimToken)
    )
      return;
    const result = message.result;
    if (result.category === "analysis_completed" && result.analysis !== null) {
      task.completedDelivery = {
        attemptId: message.attemptId,
        environmentId: reservation.environmentId,
        agentIncarnation: message.agentIncarnation,
        descriptorDigest: message.descriptorDigest,
        resultDigest: message.resultDigest,
      };
      task.settled = true;
      task.cleanup();
      task.resolve({
        kind: "analysis_completed",
        stdout: result.analysis,
        result,
        delivery: {
          attemptId: message.attemptId,
          environmentId: reservation.environmentId,
          agentIncarnation: message.agentIncarnation,
          descriptorDigest: message.descriptorDigest,
          resultDigest: message.resultDigest,
        },
      });
      return;
    }
    // Executor diagnostics may contain secrets; retain only a closed, validated outcome.
    let outcome: RemoteReviewNegativeOutcome;
    if (result.category === "checkout_policy_blocked") {
      try {
        const checkoutPolicyBlock: unknown = JSON.parse(result.diagnostic);
        assertCheckoutPolicyBlock(checkoutPolicyBlock);
        outcome = { kind: "checkout_policy_blocked", checkoutPolicyBlock };
      } catch {
        this.retireAttempt(task);
        task.resolve({ kind: "environment_fault", reason: "Agent returned malformed checkout policy evidence" });
        return;
      }
    } else if (result.category === "pr_checkout_rejected")
      outcome = { kind: result.category, reason: "Remote pull request checkout was rejected" };
    else if (result.category === "analysis_process_failed")
      outcome = { kind: result.category, reason: "Remote analysis process failed" };
    else if (result.category === "environment_fault")
      outcome = { kind: result.category, reason: "Remote executor reported an environment fault" };
    else return;
    if (
      !this.options.recordNegativeResult({
        claimToken: message.attemptId,
        jobId: reservation.jobId,
        environmentId: reservation.environmentId,
        agentId: session.hello.agentId,
        agentIncarnation: message.agentIncarnation,
        descriptorDigest: message.descriptorDigest,
        resultDigest: message.resultDigest,
        outcome,
      })
    )
      return;
    this.retireAttempt(task);
    if (outcome.kind === "environment_fault" && session.channel)
      session.quarantineAfterAck = { attemptId: message.attemptId, channel: session.channel };
    this.queueNegativeAck(session, {
      attemptId: message.attemptId,
      environmentId: reservation.environmentId,
      agentIncarnation: message.agentIncarnation,
      descriptorDigest: message.descriptorDigest,
      resultDigest: message.resultDigest,
    });
    task.resolve(outcome);
  }
  private hasValidationContext(reservation: ComputeReservation): boolean {
    const task = this.attempts.get(reservation.claimToken);
    return !!(
      task &&
      (!task.settled || task.completedDelivery !== undefined) &&
      !task.input.signal.aborted &&
      task.input.jobId === reservation.jobId &&
      task.digest === reservation.descriptorDigest
    );
  }
  private async cancelUnrestored(reservation: ComputeReservation): Promise<void> {
    if (
      !this.options.readAcceptedResult(reservation.claimToken) &&
      !this.options.readNegativeResult(reservation.claimToken)
    )
      this.options.cancelUnrestoredAttempt(reservation.jobId, reservation.claimToken);
    await this.cancel(reservation.claimToken, "claim_revoked");
  }
  private matchesOrphanReceipt(session: Session, delivery: RemoteReviewDelivery): boolean {
    const receipt = this.options.readOrphanResult(delivery.attemptId);
    return !!(
      session.channel &&
      session.hello &&
      receipt &&
      receipt.claimToken === delivery.attemptId &&
      receipt.environmentId === session.environment.id &&
      receipt.environmentId === delivery.environmentId &&
      receipt.agentId === session.hello.agentId &&
      receipt.agentIncarnation === delivery.agentIncarnation &&
      receipt.descriptorDigest === delivery.descriptorDigest &&
      receipt.resultDigest === delivery.resultDigest
    );
  }
  private retireOrphanResult(
    session: Session,
    reservation: ComputeReservation,
    delivery: RemoteReviewDelivery,
  ): boolean {
    if (!this.matchesOrphanReceipt(session, delivery)) {
      if (
        !session.hello ||
        !reservation.agentIncarnation ||
        reservation.agentId !== session.hello.agentId ||
        reservation.agentIncarnation !== delivery.agentIncarnation ||
        this.options.hasLiveClaim(reservation.jobId, reservation.claimToken) ||
        this.attempts.has(reservation.claimToken) ||
        this.options.readAcceptedResult(reservation.claimToken) ||
        this.options.readNegativeResult(reservation.claimToken)
      )
        return false;
      if (
        !this.options.recordOrphanResult({
          claimToken: reservation.claimToken,
          jobId: reservation.jobId,
          environmentId: reservation.environmentId,
          agentId: session.hello.agentId,
          agentIncarnation: delivery.agentIncarnation,
          descriptorDigest: delivery.descriptorDigest,
          resultDigest: delivery.resultDigest,
        })
      ) {
        // Results are emitted before the live drained ACK. Retain only bounded
        // delivery identity, not payload or authority, and retry when drain lands.
        if (session.pendingOrphanResults.size >= 256 && !session.pendingOrphanResults.has(delivery.attemptId))
          throw new Error("Pending orphan result backlog exceeded");
        session.pendingOrphanResults.set(delivery.attemptId, delivery);
        return false;
      }
      if (!this.matchesOrphanReceipt(session, delivery)) return false;
    }
    session.pendingOrphanResults.delete(delivery.attemptId);
    if (!session.journalReconciled) {
      if (session.retainedOrphanAcks.size >= 256 && !session.retainedOrphanAcks.has(delivery.attemptId))
        throw new Error("Retained orphan acknowledgement backlog exceeded");
      session.retainedOrphanAcks.set(delivery.attemptId, delivery);
    } else void this.sendOrphanAck(session, delivery).catch(() => {});
    return true;
  }
  private async sendOrphanAck(session: Session, delivery: RemoteReviewDelivery): Promise<void> {
    if (!session.journalReconciled || !this.matchesOrphanReceipt(session, delivery) || !session.channel)
      throw new RemoteReviewEnvironmentError("Orphan result identity is not authorized for acknowledgement");
    await session.channel.send({
      version: 1,
      type: "result_ack",
      attemptId: delivery.attemptId,
      descriptorDigest: delivery.descriptorDigest,
      resultDigest: delivery.resultDigest,
    });
  }
  private matchesNegativeReceipt(session: Session, delivery: RemoteReviewDelivery): boolean {
    const receipt = this.options.readNegativeResult(delivery.attemptId);
    return !!(
      session.channel &&
      session.hello &&
      receipt &&
      receipt.claimToken === delivery.attemptId &&
      delivery.environmentId === session.environment.id &&
      receipt.environmentId === delivery.environmentId &&
      receipt.agentId === session.hello.agentId &&
      receipt.agentIncarnation === delivery.agentIncarnation &&
      receipt.descriptorDigest === delivery.descriptorDigest &&
      receipt.resultDigest === delivery.resultDigest
    );
  }
  private queueNegativeAck(session: Session, delivery: RemoteReviewDelivery): boolean {
    if (!this.matchesNegativeReceipt(session, delivery)) return false;
    const receipt = this.options.readNegativeResult(delivery.attemptId)!;
    const task = this.attempts.get(delivery.attemptId);
    if (task && !task.settled && task.digest === receipt.descriptorDigest && task.input.jobId === receipt.jobId) {
      this.retireAttempt(task);
      task.resolve(receipt.outcome);
    }
    if (!session.journalReconciled) {
      if (session.retainedNegativeAcks.size >= 256 && !session.retainedNegativeAcks.has(delivery.attemptId))
        throw new Error("Retained negative acknowledgement backlog exceeded");
      session.retainedNegativeAcks.set(delivery.attemptId, delivery);
    } else void this.sendNegativeAck(session, delivery).catch(() => {});
    return true;
  }
  private async sendNegativeAck(session: Session, delivery: RemoteReviewDelivery): Promise<void> {
    if (!session.journalReconciled || !this.matchesNegativeReceipt(session, delivery) || !session.channel)
      throw new RemoteReviewEnvironmentError("Negative result identity is not authorized for acknowledgement");
    const channel = session.channel;
    // Transport retirement only: unlike accepted success this cannot authorize custody release.
    await channel.send({
      version: 1,
      type: "result_ack",
      attemptId: delivery.attemptId,
      descriptorDigest: delivery.descriptorDigest,
      resultDigest: delivery.resultDigest,
    });
    if (
      session.quarantineAfterAck?.attemptId === delivery.attemptId &&
      session.quarantineAfterAck.channel === channel &&
      session.channel === channel
    ) {
      delete session.quarantineAfterAck;
      await this.detach(session, "Executor reported an environment fault", "blocked");
    }
  }
  private matchesAcceptedReceipt(session: Session, delivery: RemoteReviewDelivery): boolean {
    const receipt = this.options.readAcceptedResult(delivery.attemptId);
    const hello = session.hello;
    if (
      !session.channel ||
      !hello ||
      !receipt ||
      receipt.claimToken !== delivery.attemptId ||
      delivery.environmentId !== session.environment.id ||
      receipt.environmentId !== delivery.environmentId ||
      receipt.agentIncarnation !== delivery.agentIncarnation ||
      receipt.descriptorDigest !== delivery.descriptorDigest ||
      receipt.resultDigest !== delivery.resultDigest
    )
      return false;
    if (receipt.agentId !== null && receipt.agentId !== hello.agentId) return false;
    // A new incarnation can replay an already accepted result, never claim its
    // ownership. Missing original stable identity fails closed across restart.
    return (
      hello.agentIncarnation === receipt.agentIncarnation ||
      (receipt.agentId !== null && receipt.agentId === hello.agentId)
    );
  }
  /** Exact durable acceptance retires only its already delivered local completion. */
  private retireAcceptedAttempt(delivery: RemoteReviewDelivery): void {
    const task = this.attempts.get(delivery.attemptId);
    const completed = task?.completedDelivery;
    if (
      task?.settled &&
      completed?.attemptId === delivery.attemptId &&
      completed.environmentId === delivery.environmentId &&
      completed.agentIncarnation === delivery.agentIncarnation &&
      completed.descriptorDigest === delivery.descriptorDigest &&
      completed.resultDigest === delivery.resultDigest
    )
      this.retireAttempt(task);
  }
  private queueAcceptedAck(session: Session, delivery: RemoteReviewDelivery): boolean {
    if (!this.matchesAcceptedReceipt(session, delivery)) return false;
    this.retireAcceptedAttempt(delivery);
    if (!session.journalReconciled) {
      if (session.retainedAcks.size >= 256 && !session.retainedAcks.has(delivery.attemptId))
        throw new Error("Retained result acknowledgement backlog exceeded");
      session.retainedAcks.set(delivery.attemptId, delivery);
    } else void this.sendAcceptedAck(session, delivery).catch(() => {});
    return true;
  }
  private async sendAcceptedAck(session: Session, delivery: RemoteReviewDelivery): Promise<void> {
    if (!session.journalReconciled || !this.matchesAcceptedReceipt(session, delivery) || !session.channel)
      throw new RemoteReviewEnvironmentError("Retained result identity is not authorized for acknowledgement");
    await session.channel.send({
      version: 1,
      type: "result_ack",
      attemptId: delivery.attemptId,
      descriptorDigest: delivery.descriptorDigest,
      resultDigest: delivery.resultDigest,
    });
    this.queueAutomaticRelease(session, delivery.attemptId);
  }
  private queueAutomaticRelease(session: Session, attemptId: string): void {
    const receipt = this.options.readAcceptedResult(attemptId);
    if (
      !receipt ||
      !session.hello ||
      receipt.claimToken !== attemptId ||
      receipt.environmentId !== session.environment.id ||
      receipt.agentId === null ||
      receipt.agentId !== session.hello.agentId ||
      !this.options.store
        .listReservations(session.environment.id)
        .some((row) => row.claimToken === attemptId && this.key(row.environmentId, row.configuration) === session.key)
    )
      return;
    // Stable identity may reconstruct a missing outbox request after restart;
    // custody still requires the original exact acceptance and durable drain.
    this.options.custody?.queueAcceptedRelease(attemptId);
  }
  private async sendReleases(session: Session): Promise<void> {
    if (!session.channel || !session.hello || !this.options.custody) return;
    const held = this.options.custody.listHeld(session.environment.id);
    for (const custody of held) {
      if (this.key(custody.environmentId, custody.configuration) === session.key)
        this.queueAutomaticRelease(session, custody.attemptId);
    }
    for (const release of this.options.custody.pendingReleases(
      session.environment.id,
      session.hello.agentIncarnation,
    )) {
      if (
        !held.some(
          (row) =>
            row.attemptId === release.attemptId && this.key(row.environmentId, row.configuration) === session.key,
        )
      )
        continue;
      await session.channel.send(release);
    }
  }
  private launchDispatch(session: Session, task: Attempt, diagnostic: string): void {
    if (this.stopped) return;
    // Publish the barrier before any source Git can start. Cancellation and
    // production's evidence-finally path can therefore never observe an empty
    // lookup while an untracked process still reads the retained generation.
    const previous = this.preparation.get(task.input.attemptId);
    const operation = Promise.resolve().then(async () => {
      if (previous) {
        try {
          await previous;
        } catch (error) {
          if (isReviewObjectDrainUnresolved(error)) throw error;
        }
      }
      if (!this.stopped) await this.dispatch(session, task);
    });
    this.preparation.set(task.input.attemptId, operation);
    const work = operation.catch(async (error: unknown) => {
      if (isReviewObjectDrainUnresolved(error))
        await this.detach(
          session,
          `Controller source process drain is unresolved; staging retained: ${session.heldSourceRoot ?? "unknown"}`,
          "blocked",
        );
      else await this.detach(session, diagnostic);
    });
    this.sourceWork.add(work);
    void work
      .finally(() => {
        this.sourceWork.delete(work);
      })
      .catch(() => {});
  }
  private async dispatch(session: Session, task: Attempt): Promise<void> {
    const channel = session.channel;
    if (!channel || task.dispatching === channel || task.settled) return;
    task.dispatching = channel;
    const root = await mkdtemp(join(tmpdir(), "parang-source-transfer-"));
    const signal = AbortSignal.any([task.input.signal, task.abort.signal, session.abort.signal]);
    let held = false;
    try {
      await writeFile(
        join(root, "transfer.json"),
        JSON.stringify({
          attemptId: task.input.attemptId,
          environmentId: task.input.environmentId,
          descriptorDigest: task.digest,
          sourceGitDir: task.input.source.gitDir,
          generationId: task.input.source.generationId,
        }),
        { mode: 0o600, flag: "wx" },
      );
      if (task.settled || !this.options.hasLiveClaim(task.input.jobId, task.input.attemptId)) return;
      const reservation = this.reservations(session).find((row) => row.claimToken === task.input.attemptId);
      if (!reservation) throw new Error("Missing durable reservation");
      if (
        reservation.state === "RESERVED" &&
        !this.options.store.transitionReservation(reservation.claimToken, "RESERVED", "DISPATCHING", {
          agentIncarnation: task.input.agentIncarnation,
          agentId: session.hello!.agentId,
          descriptorDigest: task.digest,
        })
      )
        throw new Error("Lost dispatch fence");
      const identity = { version: 1 as const, attemptId: task.input.attemptId, descriptorDigest: task.digest };
      const inventoryResponse = channel.waitFor(
        (message) =>
          message.type === "source_inventory_ack" &&
          message.attemptId === identity.attemptId &&
          message.descriptorDigest === identity.descriptorDigest,
        this.responseTimeoutMs,
      );
      const [, inventory] = await Promise.all([
        channel.send({
          version: 1,
          type: "source_inventory",
          descriptor: task.descriptor,
          descriptorDigest: task.digest,
        }),
        inventoryResponse,
      ]);
      if (inventory.type !== "source_inventory_ack") throw new Error("Invalid source inventory response");
      for (let transfer = 0; inventory.preparedSha256 === null && transfer < 2; transfer++) {
        const bundle = await createComputeSourceBundle({
          gitDir: task.input.source.gitDir,
          headSha: task.input.headSha,
          baseSha: task.input.baseSha,
          transferRoot: root,
          transferId: `transfer-${transfer}`,
          prerequisiteShas: transfer === 0 ? inventory.prerequisiteShas : [],
          ...(this.options.sourceGit === undefined
            ? {}
            : { git: (gitDir: string, ...args: string[]) => this.options.sourceGit!(gitDir, args, signal) }),
        });
        const size = (await stat(bundle.bundlePath)).size;
        if (size > REVIEW_AGENT_MAX_SOURCE_BYTES) throw new Error("Source bundle exceeds transfer limit");
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(bundle.bundlePath)) hash.update(chunk);
        const sha256 = hash.digest("hex");
        if (
          task.settled ||
          task.input.signal.aborted ||
          !this.options.hasLiveClaim(task.input.jobId, task.input.attemptId)
        )
          return;
        await channel.send({ ...identity, type: "source_begin", bytes: size, sha256 });
        let offset = 0;
        for await (const chunk of createReadStream(bundle.bundlePath, {
          highWaterMark: REVIEW_AGENT_MAX_SOURCE_CHUNK_BYTES,
        })) {
          if (task.settled || task.input.signal.aborted) throw new Error("Source transfer cancelled");
          await channel.send({
            ...identity,
            type: "source_chunk",
            offset,
            dataBase64: Buffer.from(chunk).toString("base64"),
          });
          offset += chunk.length;
        }
        const acceptance = channel.waitFor(
          (message) =>
            (message.type === "source_retry" || (message.type === "source_ack" && message.sha256 === sha256)) &&
            message.attemptId === identity.attemptId &&
            message.descriptorDigest === identity.descriptorDigest,
          this.responseTimeoutMs,
        );
        const [, accepted] = await Promise.all([channel.send({ ...identity, type: "source_end" }), acceptance]);
        if (accepted.type === "source_ack") break;
        if (transfer === 1) throw new Error("Cold source graph acceptance failed");
      }
      if (
        task.settled ||
        task.input.signal.aborted ||
        !this.options.hasLiveClaim(task.input.jobId, task.input.attemptId)
      )
        return;
      await channel.send({ version: 1, type: "start", descriptor: task.descriptor, descriptorDigest: task.digest });
    } catch (error) {
      held = isReviewObjectDrainUnresolved(error);
      if (held) {
        session.heldSourceRoot = root;
        this.observe(session, "blocked", `Controller source staging retained pending native drain: ${root}`);
      }
      throw error;
    } finally {
      if (!held) await rm(root, { recursive: true, force: true });
    }
  }
  private retireAttempt(task: Attempt): void {
    task.settled = true;
    task.cleanup();
    if (this.attempts.get(task.input.attemptId) === task) this.attempts.delete(task.input.attemptId);
    // Source preparation owns its separate drain barrier until its native work
    // finishes; transport replay and physical occupancy belong to durable receipts.
  }
  private async cancel(attemptId: string, reason: "claim_revoked" | "deadline"): Promise<void> {
    const reservation = this.options.store.listReservations().find((row) => row.claimToken === attemptId);
    if (!reservation || reservation.state === "RELEASED") return;
    const session = this.findSession(reservation.environmentId, attemptId);
    if (reservation.state === "RESERVED") {
      this.options.store.releaseReservation(attemptId, "not_dispatched");
      return;
    }
    if (reservation.state !== "CANCELLING")
      this.options.store.transitionReservation(attemptId, reservation.state, "CANCELLING");
    if (reservation.descriptorDigest !== null)
      await session?.channel?.send({
        version: 1,
        type: "cancel",
        attemptId,
        descriptorDigest: reservation.descriptorDigest,
        reason,
      });
  }
  private unresolve(reservation: ComputeReservation): void {
    // Cancellation intent must survive EOF without retaining the admitted task.
    if (["DISPATCHING", "RUNNING", "RESULT_ACCEPTED"].includes(reservation.state))
      this.options.store.transitionReservation(reservation.claimToken, reservation.state, "UNRESOLVED");
  }
  private async detach(session: Session, diagnostic: string, status: "offline" | "blocked" = "offline"): Promise<void> {
    const channel = session.channel;
    delete session.quarantineAfterAck;
    session.pendingOrphanResults.clear();
    delete session.channel;
    session.ready = false;
    session.journalReconciled = false;
    if (session.blocked) status = "blocked";
    session.blocked = status === "blocked";
    this.observe(session, status, diagnostic);
    for (const reservation of this.reservations(session)) {
      this.unresolve(reservation);
      const task = this.attempts.get(reservation.claimToken);
      if (task && task.disconnectedAt === undefined) task.disconnectedAt = performance.now();
    }
    session.failures = Math.min(16, session.failures + 1);
    const base = Math.min(
      this.options.reconnectMaxMs ?? 30_000,
      (this.options.reconnectBaseMs ?? 1_000) * 2 ** (session.failures - 1),
    );
    session.nextConnect =
      performance.now() +
      Math.min(this.options.reconnectMaxMs ?? 30_000, base * (0.75 + (this.options.random ?? Math.random)() * 0.5));
    await channel?.close().catch(() => {});
  }
}
