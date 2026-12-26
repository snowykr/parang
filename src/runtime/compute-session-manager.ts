import { randomUUID } from "node:crypto";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import {
  type ComputeEnvironment,
  type ComputeEnvironmentObservation,
  type ComputeEnvironmentStore,
  type ComputeProbeRequest,
  type ComputeReservation,
  computeEnvironmentConfigurationIdentity,
  SSH_DISABLED_IDLE_DIAGNOSTIC,
} from "../storage/compute-environments.js";
import type { RemoteWorktreeCustody } from "../storage/remote-worktree-custody.js";
import {
  assertCheckoutPolicyBlock,
  type EnvironmentRequeueOperation,
  type EnvironmentRequeueTarget,
  type RemoteReviewDrainConvergence,
} from "../storage/repository-types.js";
import {
  REVIEW_EXTENSION_REJECTION_REASONS,
  type ReviewExecutionClockInput,
  type ReviewExecutionClockRecord,
  type ReviewExtensionDecisionRecord,
  type ReviewExtensionGrantInput,
  type ReviewExtensionGrantRecord,
  type ReviewExtensionRejectionInput,
  type ReviewExtensionRejectionReason,
} from "../storage/repository-work.js";
import { parangVersion } from "../version.js";
import {
  COMPUTE_AGENT_WRITE_TIMEOUT_MS,
  COMPUTE_REQUIRED_CAPABILITIES,
  COMPUTE_SDK_VERSION,
  ComputeAgentChannel,
  computeRuntimeDigest,
} from "./compute-agent-channel.js";
import {
  type ComputeSshConfig,
  ComputeSshHostKeyError,
  ComputeSshPrerequisiteError,
  type ComputeSshSession,
  discoverComputeSshEntrypoint,
  discoverComputeSshHostKeys,
  openComputeSshSession,
  probeComputeSshAgentReadiness,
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
  RemoteReviewPreparationError,
  type RemoteReviewPreparationStage,
} from "./remote-review-compute.js";
import {
  DIRECT_HOST_PREPARATIONS,
  DIRECT_PREPARATION_DRAIN_MARGIN_MS,
  expiredWithoutAnalysisResult,
  parseReviewAgentMessage,
  parseReviewResultRejection,
  REVIEW_AGENT_MAX_ANALYSIS_BYTES,
  REVIEW_AGENT_MAX_AUTHORIZATION_MS,
  REVIEW_AGENT_MAX_PREPARATION_MS,
  REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS,
  REVIEW_PROGRESS_EXTENSION_MS,
  type ReviewAgentDrainReceipt,
  type ReviewAgentMessage,
  type ReviewAttemptDescriptor,
  type ReviewExecutionClock,
  type ReviewExtensionAckMessage,
  type ReviewExtensionGrantMessage,
  type ReviewInventoryExtensionGrant,
  type ReviewProgressStatus,
  type ReviewStatusRequestMessage,
  type ReviewStatusResponseMessage,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
  reviewResultRejectionReason,
} from "./review-agent-protocol.js";
import type { LocalExtensionDecision } from "./review-execution-budget.js";
import type { ReviewSourceFailure } from "./review-source-identity.js";

const HOST_KEY_APPROVAL_DIAGNOSTIC =
  "Verify and explicitly approve the observed SSH host key fingerprint; discovery is unauthenticated";
const ENVIRONMENT_FAULT_DIAGNOSTIC = "Executor reported an environment fault";
// Unreported off-lane preparations also require inventory before cancellation.
const MAX_RESIDENT_ORPHANS = 32 + DIRECT_HOST_PREPARATIONS;
const EXECUTION_DECISION_WINDOW_MS = 15_000;
const QUARANTINE_REVALIDATION_DIAGNOSTIC = "Executor capability revalidation failed";
const QUARANTINE_REVALIDATION_BASE_MS = 1_000;
const QUARANTINE_REVALIDATION_MAX_MS = 60_000;
// One initial send and one bounded retry per pending request on a healthy attachment.
const MAX_RELEASE_DISPATCHES_PER_ATTACHMENT = 2;
const RELEASE_ACKNOWLEDGED = -1;

type Hello = Extract<ReviewAgentMessage, { type: "hello" }>;
export type ResidentReadinessVerification = (
  environment: ComputeEnvironment,
  hello: Hello,
  signal: AbortSignal,
) => Promise<void>;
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
  readonly monotonicNow?: () => number;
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
  readonly verifyResidentReadiness?: ResidentReadinessVerification;
  readonly discoverHostKeys?: typeof discoverComputeSshHostKeys;
  readonly discoverEntrypoint?: typeof discoverComputeSshEntrypoint;
  readonly hasLiveClaim: (jobId: string, claimToken: string) => boolean;
  /** Exact RUNNING ownership, without requiring a renewable lease. */
  readonly hasCurrentClaim: (jobId: string, claimToken: string) => boolean;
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
  readonly listCheckingEnvironmentRequeues?: (
    limit: number,
    after?: number,
  ) => readonly {
    cursor: number;
    operationId: string;
    environmentId: string;
    jobId: string;
    attempt: number;
    claimToken: string;
  }[];
  readonly isCheckingEnvironmentRequeue?: (claimToken: string) => boolean;
  readonly getCheckingEnvironmentRequeue?: (
    claimToken: string,
  ) => { operationId: string; jobId: string; attempt: number } | null;
  readonly recordEnvironmentRequeueResult?: (receipt: OrphanReceipt) => boolean;
  readonly settleEnvironmentRequeue?: (
    id: string,
    target: EnvironmentRequeueTarget,
    proof?: RemoteReviewDrainConvergence,
    options?: { recoverWithoutValidator: boolean },
  ) => EnvironmentRequeueOperation | null;
  readonly convergeRemoteReviewDrain: (
    proof: RemoteReviewDrainConvergence,
    observedPhase?: Attempt["phase"],
  ) => boolean;
  readonly logAttemptEvent?: (event: string, fields: Readonly<Record<string, unknown>>) => void;
  readonly readOrphanResult: (claimToken: string) => OrphanReceipt | null;
  readonly recordOrphanResult: (receipt: OrphanReceipt) => boolean;
  readonly startExecutionClock?: (input: ReviewExecutionClockInput) => ReviewExecutionClockRecord | null;
  readonly recordExecutionExtension?: (input: ReviewExtensionGrantInput) => ReviewExtensionGrantRecord | null;
  readonly readExecutionExtension?: (jobId: string, claimToken: string) => ReviewExtensionGrantRecord | null;
  readonly readExecutionDecision?: (jobId: string, claimToken: string) => ReviewExtensionDecisionRecord | null;
  readonly recordExecutionExtensionRejection?: (input: ReviewExtensionRejectionInput) => boolean;
  readonly pollIntervalMs?: number;
  readonly responseTimeoutMs?: number;
  readonly livenessTimeoutMs?: number;
  readonly reconnectGraceMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly random?: () => number;
}
interface QuarantineRevalidation {
  failures: number;
  nextAt: number;
  quarantinedAttachment?: number;
  armedAttachment?: number;
}
interface ActiveReadinessVerification {
  readonly controller: AbortController;
}
interface Session {
  readonly key: string;
  environment: ComputeEnvironment;
  readonly abort: AbortController;
  channel?: ComputeAgentChannel;
  attachment?: number;
  attachmentProbeGeneration?: number | undefined;
  hello?: Hello;
  /** Resident minus controller monotonic time at hello; only bounds preparation. */
  clockOffsetMs?: number;
  execution?: ComputeSshConfig["execution"];
  sshConfig?: ComputeSshConfig;
  ready: boolean;
  blocked: boolean;
  replayAttemptsLeft?: number;
  replayUntil?: number;
  pendingReplayWrites?: number;
  admissionBlock?: { diagnostic: string; heartbeatAt: string; awaitingHostKey?: true };
  connecting: boolean;
  failures: number;
  nextConnect: number;
  lastReconcile: number;
  peerContact?: { target: string; at: string };
  peerTarget?: string;
  reconcileReceipts: WeakMap<ReviewAgentMessage, string>;
  lastDrainInventoryClaim?: string;
  seenSequences: Map<string, number>;
  journalReconciled?: boolean;
  readonly retainedAcks: Map<string, RemoteReviewDelivery>;
  readonly retainedNegativeAcks: Map<string, RemoteReviewDelivery>;
  readonly retainedOrphanAcks: Map<string, RemoteReviewDelivery>;
  readonly pendingOrphanResults: Map<string, RemoteReviewDelivery>;
  readonly releaseDispatched: Map<string, number>;
  readonly releaseRetryAttempts: Set<string>;
  releaseWork?: Promise<void>;
  releaseWorkDirty?: boolean;
  releaseReconstruct?: boolean;
  releaseReconcileRetry?: boolean;
  admissionQuarantined?: true;
  quarantineRevalidation?: QuarantineRevalidation;
  readinessVerification?: ActiveReadinessVerification;
  faultQuarantineChecked?: true;
  restoredFaultQuarantine?: { readonly agentId: string | null; readonly agentIncarnation: string };
  admissionIncompatibility?: { kind: "policy" } | { kind: "preset"; admittedPreset: string };
  capabilityProbe?: { generation: number; started?: true; attachment?: number };
  operation?: Promise<void>;
}
interface Attempt {
  readonly input: RemoteReviewComputeInput;
  // A fresh duration-based descriptor is finalized once, at the dispatch fence.
  descriptor: ReviewAttemptDescriptor;
  digest: string;
  readonly resolve: (outcome: RemoteReviewOutcome) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
  readonly abort: AbortController;
  disconnectedAt?: number;
  completedDelivery?: RemoteReviewDelivery;
  dispatching?: ComputeAgentChannel;
  awaitingDirectReady?: ComputeAgentChannel;
  phase?: "direct_prepare" | "start_ack" | "running";
  phaseAttachment?: number;
  firstPhaseAt?: number;
  phaseStartedAt?: number;
  firstFailure?: true;
  firstDetach?: true;
  executionClock?: ReviewExecutionClock;
  executionExpired?: boolean;
  terminalResultDigest?: string;
  clockOffsetMs?: number;
  /** Controller monotonic time of the start request; no remote clock takes part in the execution deadline. */
  startRequestedAt?: number;
  /** Controller wall time of the start request, used only for durable clock/deadline records. */
  startRequestedWallAt?: number;
  executionSoftWallDeadlineMs?: number;
  executionClockRecorded?: boolean;
  executionTimer?: ReturnType<typeof setTimeout>;
  executionDecision?: {
    readonly nonce: string;
    readonly softDeadlineAt: number;
    readonly deadlineAt: number;
    authorizationAbort?: AbortController;
    responseHandled?: boolean;
    rejectionRecorded?: boolean;
  };
  executionExtension?: {
    readonly nonce: string;
    readonly producerSeq: number;
    readonly milestoneSeq: number;
    readonly grantId: string;
    readonly extensionMs: number;
    readonly softDeadlineAt: number;
    readonly hardDeadlineAt: number;
    acknowledged: boolean;
    grantAttachment?: number | undefined;
  };
  pendingResult?: {
    session: Session;
    channel: ComputeAgentChannel;
    message: Extract<ReviewAgentMessage, { type: "result" }>;
  };
  dispatchFenced: boolean;
  settled: boolean;
}

/** Owned only by the singleton review-worker. Registry reads never create sessions. */
export class ComputeSessionManager implements RemoteReviewCompute {
  private readonly sessions = new Map<string, Session>();
  private startupReplayScanned = false;
  private readonly attempts = new Map<string, Attempt>();
  private checkingRequeues = new Map<
    string,
    { operationId: string; environmentId: string; jobId: string; attempt: number; claimToken: string }
  >();
  private requeueCursor = 0;
  private readonly dispatchWork = new Set<Promise<void>>();
  // Durable CANCELLING survives restart; only this process knows it retired the validator locally.
  private locallyCancelling = new Set<string>();
  // A live drained ACK proves physical drain, but only the journal can
  // distinguish no result from a retained result whose frame is still in flight.
  private awaitingDrainInventory = new Set<string>();
  // A resolved target whose write lost to another writer outlives its session; until it
  // lands, the stored contact still belongs to the previous target.
  private readonly unboundPeerTargets = new Map<string, { key: string; target: string }>();
  private nextAttachment = 0;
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
      if (!task.settled) {
        this.traceAttemptFailure(task, "coordinator_stop");
        task.reject(
          task.dispatchFenced
            ? new RemoteReviewEnvironmentError("Compute coordinator stopped")
            : new RemoteReviewPreparationError("assignment_unavailable", { stage: "pre_dispatch" }),
        );
      }
      this.retireAttempt(task, "coordinator_stop");
      task.abort.abort();
    }
    for (const session of this.sessions.values()) {
      this.options.store.invalidateAdmissionBlock(session.environment.id, {
        connection: session.environment.connection,
        pinnedHostKey: session.environment.pinnedHostKey,
      });
      this.cancelReadinessVerification(session, new Error("Compute coordinator stopped"));
      this.observe(session, "offline", "Compute coordinator stopped");
      session.abort.abort();
    }
    await Promise.allSettled(
      [...this.sessions.values()].map(async (session) => {
        await session.channel?.close();
        await session.operation;
      }),
    );
    await Promise.allSettled([...this.dispatchWork]);
    this.sessions.clear();
    this.locallyCancelling.clear();
    this.awaitingDrainInventory.clear();
  }
  /** Exposed for explicit, serialized probe/retry consumption and deterministic drivers. */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pollOperation) {
      const operation = this.pollOperation;
      return Promise.all([operation, this.expireStalledWrites()]).then(() => undefined);
    }
    const operation = this.pollPass();
    this.pollOperation = operation;
    void operation
      .finally(() => {
        if (this.pollOperation === operation) delete this.pollOperation;
      })
      .catch(() => {});
    return operation;
  }
  /** Detach only the exact attachment whose in-flight write exceeded its bound, even while pollPass waits on it. */
  private async expireStalledWrites(): Promise<void> {
    const now = performance.now();
    for (const session of [...this.sessions.values()]) {
      const channel = session.channel;
      if (channel === undefined) continue;
      const oldest = channel.oldestPendingWriteAt;
      if (oldest === undefined || now - oldest <= COMPUTE_AGENT_WRITE_TIMEOUT_MS) continue;
      await this.detach(
        session,
        "Compute protocol write timeout",
        "offline",
        "attachment_write_timeout",
        session.capabilityProbe ? null : (session.attachmentProbeGeneration ?? null),
        { channel, attachment: session.attachment },
      );
    }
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
      const page = this.options.listCheckingEnvironmentRequeues?.(1000, this.requeueCursor) ?? [];
      this.requeueCursor = page.length === 1000 ? page[page.length - 1]!.cursor : 0;
      const checking = page.filter((item) => {
        if (item.environmentId === "local") return false;
        const operation = this.options.settleEnvironmentRequeue?.(item.operationId, item);
        return (
          operation?.items.some(
            (entry) => entry.jobId === item.jobId && entry.attempt === item.attempt && entry.state === "checking",
          ) === true
        );
      });
      this.checkingRequeues = new Map(checking.map((item) => [item.claimToken, item]));
      const allReservations = this.options.store.listReservations();
      if (this.awaitingDrainInventory.size > 0) {
        const environmentIds = new Set(desired.map(({ id }) => id));
        this.awaitingDrainInventory = new Set(
          allReservations
            .filter(
              (row) =>
                this.awaitingDrainInventory.has(row.claimToken) &&
                environmentIds.has(row.environmentId) &&
                (this.isCheckingRequeue(row.claimToken) || this.needsDrainInventory(row)),
            )
            .map(({ claimToken }) => claimToken),
        );
      }
      const reservations = allReservations.filter(
        (row) =>
          row.state !== "RELEASED" ||
          this.awaitingDrainInventory.has(row.claimToken) ||
          this.isCheckingRequeue(row.claimToken),
      );
      if (this.locallyCancelling.size > 0) {
        const active = new Set<string>();
        // The controller owns cancellation until claim settlement, even if
        // physical drain arrives while the terminal PR probe is outstanding.
        for (const row of allReservations) {
          if (
            (row.state === "CANCELLING" || row.state === "RELEASED") &&
            this.locallyCancelling.has(row.claimToken) &&
            this.options.hasLiveClaim(row.jobId, row.claimToken)
          )
            active.add(row.claimToken);
        }
        this.locallyCancelling = active;
      }
      // Process recovery cannot restore an in-memory validator merely by finding
      // a live lease or SSH peer. Revoke before reconnect, even while offline.
      for (const reservation of allReservations) {
        if (!this.isCheckingRequeue(reservation.claimToken) && this.hasLostValidationContext(reservation))
          await this.cancelUnrestored(reservation);
      }
      const held = this.options.custody?.listHeld() ?? [];
      const wanted = new Map<string, ComputeEnvironment>();
      const startupReplay = !this.startupReplayScanned;
      const replayOnly = new Set<string>();
      const hasReleasedReceipt = (key: string, environment: ComputeEnvironment) =>
        environment.pinnedHostKey !== null &&
        allReservations.some(
          (row) =>
            row.state === "RELEASED" &&
            row.environmentId === environment.id &&
            this.key(row.environmentId, row.configuration) === key &&
            this.mayNeedResultReplay(row),
        );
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
        const currentKey = this.key(environment.id, environment);
        // Disabled environments may need a single bounded journal recovery at
        // startup. Never reconnect them for scheduling or poll historical rows forever.
        const existing = this.sessions.get(currentKey);
        if (existing) {
          // The current key confirms the saved transport still matches. Write any
          // waiting contact before this pass can remove the session.
          if (existing.environment.revision !== environment.revision)
            this.cancelReadinessVerification(existing, new Error("Compute environment revision changed"));
          existing.environment = environment;
          this.flushPeerContact(existing);
        }
        if (
          existing?.replayUntil !== undefined &&
          performance.now() >= existing.replayUntil + (existing.pendingReplayWrites ? this.responseTimeoutMs : 0)
        ) {
          delete existing.replayAttemptsLeft;
          delete existing.replayUntil;
        }
        if (
          environment.enabled ||
          held.some((row) => row.environmentId === environment.id) ||
          reservations.some((row) => row.environmentId === environment.id) ||
          this.options.store.pendingProbes().some((probe) => probe.environmentId === environment.id)
        )
          wanted.set(currentKey, environment);
        else if (
          (existing?.replayAttemptsLeft !== undefined &&
            (existing.replayAttemptsLeft > 0 || existing.connecting || existing.replayUntil !== undefined)) ||
          (startupReplay && hasReleasedReceipt(currentKey, environment))
        ) {
          replayOnly.add(currentKey);
          wanted.set(currentKey, environment);
        }
      }
      this.startupReplayScanned = true;
      for (const [id, { key }] of this.unboundPeerTargets) {
        const environment = desired.find((candidate) => candidate.id === id);
        if (!environment || this.key(id, environment) !== key) this.unboundPeerTargets.delete(id);
        else if (!wanted.has(key)) {
          try {
            this.bindPeerTarget(id, key, environment.revision);
          } catch {
            // Display cache failures must not interrupt scheduling.
          }
        }
      }
      for (const [key, session] of this.sessions) {
        if (wanted.has(key)) continue;
        // Remove carried authority while we still own the attachment. A re-enable
        // racing asynchronous close must wait for the next verified session.
        if (!session.environment.enabled && session.ready)
          this.observe(session, "offline", SSH_DISABLED_IDLE_DIAGNOSTIC);
        const channel = session.channel;
        if (channel) this.traceAttachmentDetach(session, "attachment_removed");
        // A delivered ACK can outlive close while its write is still pending.
        // Invalidate the attachment before any continuation can publish again.
        this.cancelReadinessVerification(session, new Error("Compute session removed"));
        delete session.channel;
        session.ready = false;
        session.journalReconciled = false;
        this.resetReleaseDispatch(session);
        this.sessions.delete(key);
        session.abort.abort();
        void channel?.close().catch(() => {});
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
            reconcileReceipts: new WeakMap(),
            seenSequences: new Map(),
            retainedAcks: new Map(),
            retainedNegativeAcks: new Map(),
            retainedOrphanAcks: new Map(),
            pendingOrphanResults: new Map(),
            releaseDispatched: new Map(),
            releaseRetryAttempts: new Set(),
          };
          const block = this.options.store.readAdmissionBlock(environment.id, environment);
          if (!block && replayOnly.has(key)) continue;
          if (block) {
            const discovery = environment.pinnedHostKey === null && block.diagnostic === HOST_KEY_APPROVAL_DIAGNOSTIC;
            session.admissionBlock = discovery ? { ...block, awaitingHostKey: true } : block;
            // A restored admission block must not prevent custody reconciliation.
            if (startupReplay && (replayOnly.has(key) || hasReleasedReceipt(key, environment)))
              session.replayAttemptsLeft = 3;
            session.blocked =
              !discovery &&
              !session.replayAttemptsLeft &&
              !this.reservations(session).length &&
              !held.some(
                (row) => row.environmentId === environment.id && this.key(row.environmentId, row.configuration) === key,
              );
          }
          const currentEnvironment = desired.find((candidate) => candidate.id === environment.id);
          if (
            currentEnvironment !== undefined &&
            this.key(currentEnvironment.id, currentEnvironment) === this.key(environment.id, environment)
          ) {
            const persisted = this.options.store.readQuarantineState(environment.id);
            if (
              persisted !== null &&
              persisted.status === "blocked" &&
              (persisted.diagnostic === ENVIRONMENT_FAULT_DIAGNOSTIC ||
                persisted.diagnostic === QUARANTINE_REVALIDATION_DIAGNOSTIC)
            ) {
              session.admissionQuarantined = true;
              session.restoredFaultQuarantine = {
                agentId: persisted.agentId,
                agentIncarnation: persisted.agentIncarnation,
              };
            }
          }
          this.sessions.set(key, session);
        } else if (session.environment.revision !== environment.revision) session.environment = environment;
        const probe = this.pendingProbe(session);
        // A fresh read can confirm the same supported preset after a stale admitted assignment failed.
        if (
          session.admissionIncompatibility?.kind === "preset" &&
          this.preset !== undefined &&
          session.hello?.presets.includes(this.preset)
        )
          delete session.admissionIncompatibility;
        // The coordinator can maintain its own admission decision, but this is not peer contact.
        if (session.admissionBlock) {
          this.options.store.renewAdmissionBlock(
            environment.id,
            environment.revision,
            { connection: session.environment.connection, pinnedHostKey: session.environment.pinnedHostKey },
            session.admissionBlock.diagnostic,
            new Date(Date.now() + this.livenessTimeoutMs).toISOString(),
            session.admissionBlock.heartbeatAt,
          );
        }
        // Refresh scheduling readiness without consuming an explicit journal probe.
        if (session.ready) {
          if (session.admissionBlock) this.observe(session, "ready", undefined, null);
          else this.recordPlacement(session, this.observation(session, "ready"));
        }
        const capabilityProbe =
          probe !== undefined && !session.admissionQuarantined ? session.capabilityProbe : undefined;
        const canReplaceAttachment =
          probe !== undefined &&
          (session.admissionQuarantined === true || capabilityProbe !== undefined) &&
          !session.connecting &&
          !this.reservations(session, true).some((row) => this.attempts.has(row.claimToken));
        const probeQuarantine = canReplaceAttachment && session.admissionQuarantined === true;
        // Retained attempts forbid replacing a healthy channel, not reconnecting a missing one.
        // Honor each capability probe's immediate reconnect only once, even if the journal stays unresolved.
        const startCapabilityProbe =
          capabilityProbe !== undefined &&
          !capabilityProbe.started &&
          (session.channel === undefined || canReplaceAttachment);
        if ((probeQuarantine || startCapabilityProbe) && session.channel !== undefined)
          await this.detach(session, "Revalidating executor admission", "reconciling", "operator_probe");
        const immediateProbe = probe !== undefined && capabilityProbe === undefined;
        if ((immediateProbe || startCapabilityProbe) && session.channel === undefined && !session.connecting) {
          // A capability retry must report actual custody transport and reconciliation
          // status; its independent incompatibility fence still prevents placement.
          if (startCapabilityProbe) delete session.admissionBlock;
          session.nextConnect = 0;
          session.blocked = false;
        }
        const channel = session.channel;
        if (channel !== undefined) {
          const attachment = session.attachment;
          const now = performance.now();
          const writeTimedOut =
            channel.oldestPendingWriteAt !== undefined &&
            now - channel.oldestPendingWriteAt > COMPUTE_AGENT_WRITE_TIMEOUT_MS;
          const livenessExpired =
            !(replayOnly.has(key) && session.replayUntil !== undefined) &&
            now - channel.lastReceivedAt > this.livenessTimeoutMs;
          if (writeTimedOut || livenessExpired) {
            await this.detach(
              session,
              writeTimedOut ? "Compute protocol write timeout" : "Compute protocol liveness expired",
              "offline",
              writeTimedOut ? "attachment_write_timeout" : "attachment_liveness_timeout",
              session.capabilityProbe ? null : (session.attachmentProbeGeneration ?? null),
              { channel, attachment },
            );
          }
        }
        if (this.stopped) break;
        const revalidation = session.quarantineRevalidation;
        const quarantineRevalidationDue =
          revalidation !== undefined &&
          probe === undefined &&
          session.admissionQuarantined === true &&
          session.journalReconciled === true &&
          session.attachment !== undefined &&
          revalidation.armedAttachment === session.attachment &&
          performance.now() >= revalidation.nextAt;
        if (
          session.channel === undefined &&
          !session.connecting &&
          !session.blocked &&
          performance.now() >= session.nextConnect
        ) {
          session.connecting = true;
          if (session.replayAttemptsLeft) session.replayAttemptsLeft--;
          const probeGeneration = probe?.generation;
          // A manual probe may receive a split result on its own attachment.
          // Zero arms only the response window, never another connection.
          if (
            probeGeneration !== undefined &&
            !environment.enabled &&
            session.replayAttemptsLeft === undefined &&
            hasReleasedReceipt(key, environment)
          )
            session.replayAttemptsLeft = 0;
          if (capabilityProbe) capabilityProbe.started = true;
          session.operation = this.attach(session, probeQuarantine, probeGeneration)
            .catch(async (error: unknown) => {
              if (this.stopped || session!.abort.signal.aborted || this.sessions.get(session!.key) !== session) return;
              if (error instanceof ComputeSshHostKeyError) {
                await this.detach(session!, error.message, "blocked", "host_key_rejected", probeGeneration ?? null);
                return;
              }
              if (error instanceof ComputeSshPrerequisiteError) {
                await this.detach(session!, error.message, "blocked", undefined, probeGeneration ?? null);
                return;
              }
              await this.detach(
                session!,
                "Compute connection, compatibility, or reconciliation failed",
                "offline",
                "attachment_setup_failed",
                probeGeneration ?? null,
              );
            })
            .finally(() => {
              session!.connecting = false;
            });
        } else if (
          session.hello !== undefined &&
          session.channel !== undefined &&
          quarantineRevalidationDue &&
          revalidation !== undefined &&
          !session.connecting
        ) {
          session.connecting = true;
          const channel = session.channel;
          // A healthy reconnect must finish ordinary reconciliation before this
          // separate capability validation can clear the quarantine.
          session.operation = this.reconcile(session, false, undefined, undefined, revalidation)
            .catch(async () => {
              if (this.stopped || this.sessions.get(key) !== session || session.channel !== channel) return;
              this.failQuarantineRevalidation(session, revalidation);
              await this.detach(
                session!,
                QUARANTINE_REVALIDATION_DIAGNOSTIC,
                "offline",
                "quarantine_revalidation_failed",
                null,
              );
            })
            .finally(() => {
              session!.connecting = false;
            });
        } else if (
          session.hello !== undefined &&
          session.channel !== undefined &&
          (immediateProbe ||
            performance.now() - session.lastReconcile >= Math.min(10_000, this.livenessTimeoutMs / 2)) &&
          !session.connecting
        ) {
          session.connecting = true;
          // Only the attachment established for this probe can finish it at normal reconciliation cadence.
          const generation =
            capabilityProbe?.attachment === session.attachment ? capabilityProbe?.generation : undefined;
          const probeGeneration = immediateProbe ? probe?.generation : generation;
          session.attachmentProbeGeneration = probeGeneration;
          const channel = session.channel;
          session.operation = this.reconcile(session, false, generation, probeGeneration)
            .catch(async () => {
              // Intentional removal also rejects a pending reconciliation. Its
              // callback no longer owns the attachment or its diagnostic.
              if (this.stopped || this.sessions.get(key) !== session || session.channel !== channel) return;
              await this.detach(
                session!,
                "Compute journal reconciliation failed",
                "offline",
                "journal_reconcile_failed",
                probeGeneration ?? null,
              );
            })
            .finally(() => {
              session!.connecting = false;
            });
        }
      }
      for (const item of checking) {
        const reservation = allReservations.find(
          (row) =>
            row.claimToken === item.claimToken && row.jobId === item.jobId && row.environmentId === item.environmentId,
        );
        if (!reservation?.descriptorDigest) continue;
        const session = this.findSession(item.environmentId, item.claimToken);
        if (!session?.channel || !session.hello || session.hello.agentId !== reservation.agentId) continue;
        await session.channel
          .send({
            version: 1,
            type: "cancel",
            attemptId: item.claimToken,
            descriptorDigest: reservation.descriptorDigest,
            reason: "operator_requeue",
          })
          .catch(() => {});
      }
      for (const [attemptId, attempt] of this.attempts) {
        if (attempt.settled) {
          // Claim expiry retires only local memory, never the remote spool or occupancy.
          if (attempt.completedDelivery && !this.options.hasLiveClaim(attempt.input.jobId, attemptId))
            this.retireAttempt(attempt, "completed_delivery_claim_lost");
          continue;
        }
        if (!attempt.dispatchFenced && attempt.input.executionTimeoutMs !== undefined) continue;
        // Only the resident knows whether a start sent before the preparation cap was
        // admitted in time. Wait one reconnect grace for its answer.
        if (attempt.executionClock && this.enforceExecutionDeadline(attempt)) continue;
        const awaitingAdmission =
          attempt.input.executionTimeoutMs !== undefined &&
          attempt.startRequestedAt !== undefined &&
          !attempt.executionClock;
        const expired =
          !attempt.executionClock && this.remainingMs(attempt) + (awaitingAdmission ? this.reconnectGraceMs : 0) <= 0;
        if (
          expired ||
          (attempt.disconnectedAt !== undefined && performance.now() - attempt.disconnectedAt >= this.reconnectGraceMs)
        ) {
          const reason = expired ? "attempt_deadline" : "reconnect_grace_expired";
          this.traceAttemptFailure(attempt, reason);
          this.retireAttempt(attempt, reason);
          attempt.abort.abort();
          if (attempt.dispatchFenced) {
            attempt.reject(new RemoteReviewEnvironmentError("Compute reconnect grace or attempt deadline expired"));
            // The store records cancellation synchronously. A blocked transport
            // must not hold the poll loop or imply that the attempt drained.
            void this.cancel(attemptId, "deadline", { local: true }).catch(() => {});
          } else attempt.reject(new RemoteReviewPreparationError("descriptor_failed", { stage: "pre_dispatch" }));
        }
      }
    } finally {
      this.polling = false;
    }
  }
  async execute(input: RemoteReviewComputeInput): Promise<RemoteReviewOutcome> {
    const reservation = this.options.store
      .listReservations(input.environmentId, input.attemptId)
      .find((row) => row.claimToken === input.attemptId && row.jobId === input.jobId);
    const dispatched = reservation !== undefined && reservation.descriptorDigest !== null;
    const traceEarlyFailure = (
      reason: RemoteReviewPreparationError["reason"],
      stage: RemoteReviewPreparationStage,
      sessionState?: Readonly<Record<string, unknown>>,
    ): void => {
      // Do not attribute a second caller's rejection to an already attached task.
      if (!reservation || this.attempts.has(input.attemptId)) return;
      this.options.logAttemptEvent?.("compute_attempt_first_failure", {
        jobId: input.jobId,
        attemptId: input.attemptId,
        environmentId: input.environmentId,
        stage,
        reason,
        ...(sessionState ?? {}),
      });
    };
    const failure = (
      reason: RemoteReviewPreparationError["reason"],
      message: string,
      stage: RemoteReviewPreparationStage,
      sessionState?: Readonly<Record<string, unknown>>,
    ): Error => {
      traceEarlyFailure(reason, stage, sessionState);
      return dispatched
        ? new RemoteReviewEnvironmentError(message)
        : new RemoteReviewPreparationError(reason, { message, stage });
    };
    if (this.stopped) throw failure("assignment_unavailable", "Compute request was stopped", "pre_dispatch");
    if (
      input.signal.aborted ||
      (!dispatched && input.preparationSignal?.aborted) ||
      !this.options.hasLiveClaim(input.jobId, input.attemptId)
    )
      throw failure("claim_lost", "Compute request has no live claim", "pre_dispatch");
    if (this.attempts.has(input.attemptId))
      throw failure("assignment_unavailable", "Compute attempt is already attached", "pre_dispatch");
    const session = reservation && this.sessions.get(this.key(input.environmentId, reservation.configuration));
    const sessionState = {
      ready: session?.ready === true,
      hasChannel: session?.channel !== undefined,
      hasHello: session?.hello !== undefined,
      agentIncarnationMatch: session?.hello?.agentIncarnation === input.agentIncarnation,
      attachment: session?.attachment ?? null,
    };
    if (
      !reservation ||
      !session?.ready ||
      !session.channel ||
      !session.hello ||
      session.hello.agentIncarnation !== input.agentIncarnation
    )
      throw failure(
        "assignment_unavailable",
        "No reconciled compatible session for this remote assignment",
        "session_readiness",
        sessionState,
      );
    const policyMismatch = session.hello.policyDigest !== input.policyDigest;
    if (policyMismatch || !session.hello.presets.includes(input.preset)) {
      if (!dispatched) {
        if (policyMismatch) session.admissionIncompatibility = { kind: "policy" };
        else session.admissionIncompatibility ??= { kind: "preset", admittedPreset: input.preset };
        // Withdraw placement on this exact session, without changing supervision or consuming a probe.
        this.recordPlacement(session, this.observation(session, "ready"));
      }
      throw failure(
        "assignment_incompatible",
        "Executor is incompatible with the admitted review configuration",
        "pre_dispatch",
      );
    }
    const executionTimeoutMs = dispatched ? undefined : input.executionTimeoutMs;
    const now = Date.now();
    const deadlineMs = executionTimeoutMs === undefined ? Date.parse(input.deadline) : now + executionTimeoutMs;
    const timeoutMs = Math.min(86_400_000, deadlineMs - now);
    if (!Number.isSafeInteger(deadlineMs) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      throw failure("descriptor_failed", "Compute deadline expired", "descriptor");
    const descriptor: ReviewAttemptDescriptor = {
      attemptId: input.attemptId,
      jobId: input.jobId,
      environmentId: input.environmentId,
      agentIncarnation: input.agentIncarnation,
      repositoryId: input.repository.id,
      sourceIdentity: {
        host: input.repository.host,
        owner: input.repository.owner.toLowerCase(),
        name: input.repository.name.toLowerCase(),
        repositoryNodeId: input.repositoryNodeId,
        pullRequestNumber: input.pullRequestNumber,
        headSha: input.headSha,
        baseSha: input.baseSha,
      },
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
    let digest: string;
    try {
      digest = reviewAttemptDescriptorDigest(descriptor);
    } catch (error) {
      traceEarlyFailure("descriptor_failed", "descriptor");
      if (dispatched) throw error;
      throw new RemoteReviewPreparationError("descriptor_failed", { cause: error, stage: "descriptor" });
    }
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
      throw failure("claim_lost", "Remote attempt is already cancelled or drained", "pre_dispatch");
    if (dispatched && reservation.descriptorDigest !== digest)
      throw new RemoteReviewEnvironmentError("Compute request conflicts with the dispatched descriptor");
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        if (this.attempts.get(input.attemptId) !== task || task.settled) return;
        this.traceAttemptFailure(task, "attempt_signal_aborted");
        this.retireAttempt(task, "attempt_signal_aborted");
        task.abort.abort();
        if (task.dispatchFenced) {
          reject(new RemoteReviewEnvironmentError("Remote compute claim cancelled"));
          void this.cancel(input.attemptId, "claim_revoked", { local: true }).catch(() => {});
        } else reject(new RemoteReviewPreparationError("claim_lost", { stage: "pre_dispatch" }));
      };
      const task: Attempt = {
        input,
        descriptor,
        digest,
        resolve,
        reject,
        settled: false,
        dispatchFenced: dispatched,
        abort: new AbortController(),
        cleanup: () => {
          input.signal.removeEventListener("abort", abort);
          input.preparationSignal?.removeEventListener("abort", abortPreparation);
          this.clearExecutionTimer(task);
        },
      };
      const abortPreparation = (): void => {
        if (!task.dispatchFenced) abort();
      };
      this.attempts.set(input.attemptId, task);
      input.signal.addEventListener("abort", abort, { once: true });
      if (!dispatched) input.preparationSignal?.addEventListener("abort", abortPreparation, { once: true });
      if (input.signal.aborted || (!dispatched && input.preparationSignal?.aborted)) {
        abort();
        return;
      }
      this.launchDispatch(session, task);
    });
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
    const reservation = this.options.store.listReservations(id, attemptId).find((row) => row.claimToken === attemptId);
    return reservation && this.sessions.get(this.key(id, reservation.configuration));
  }
  private observation(
    session: Session,
    status: ComputeEnvironmentObservation["status"],
    diagnostic?: string,
  ): ComputeEnvironmentObservation {
    if (status === "ready" && session.admissionIncompatibility !== undefined) {
      status = "blocked";
      diagnostic = `Executor lacks the admitted review ${session.admissionIncompatibility.kind}; correct the configuration or probe to revalidate admission`;
    } else if (status === "ready" && (this.preset === undefined || !session.hello?.presets.includes(this.preset))) {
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
      ...(session.peerTarget === undefined ? {} : { peerTarget: session.peerTarget }),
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
  private pendingProbe(session: Session): ComputeProbeRequest | undefined {
    const probe = this.options.store
      .pendingProbes()
      .find(
        (request) =>
          request.environmentId === session.environment.id &&
          request.configurationRevision === session.environment.revision,
      );
    if (session.capabilityProbe?.generation !== probe?.generation) delete session.capabilityProbe;
    // Remember the obligation even if a config refresh clears the preset mismatch before delivery finishes.
    if (probe !== undefined && !session.admissionQuarantined && session.admissionIncompatibility !== undefined)
      session.capabilityProbe ??= { generation: probe.generation };
    return probe;
  }
  private restoreFaultQuarantine(session: Session): void {
    const hello = session.hello;
    if (!hello) return;
    const restored = session.restoredFaultQuarantine;
    delete session.restoredFaultQuarantine;
    if (restored !== undefined) {
      if (restored.agentId !== hello.agentId || restored.agentIncarnation !== hello.agentIncarnation) {
        if (session.quarantineRevalidation === undefined) delete session.admissionQuarantined;
        return;
      }
    } else if (!session.admissionQuarantined || session.quarantineRevalidation !== undefined) return;
    if (this.pendingProbe(session) !== undefined) return;
    session.admissionQuarantined = true;
    // A coordinator restart recovered the persisted quarantine; no attachment in
    // this session observed the fault, so the next healthy reconciliation can
    // arm separate automatic revalidation.
    session.quarantineRevalidation = { failures: 0, nextAt: 0 };
    session.ready = false;
  }
  private failQuarantineRevalidation(session: Session, expected?: QuarantineRevalidation): void {
    const state = session.quarantineRevalidation;
    if (state === undefined || (expected !== undefined && state !== expected)) return;
    state.failures = Math.min(16, state.failures + 1);
    state.nextAt =
      performance.now() +
      Math.min(QUARANTINE_REVALIDATION_MAX_MS, QUARANTINE_REVALIDATION_BASE_MS * 2 ** (state.failures - 1));
  }
  private cancelReadinessVerification(session: Session, reason?: unknown): void {
    const active = session.readinessVerification;
    if (active === undefined) return;
    delete session.readinessVerification;
    if (!active.controller.signal.aborted)
      active.controller.abort(reason ?? new Error("Resident readiness verification cancelled"));
  }
  private async verifyQuarantineReadiness(
    session: Session,
    channel: ComputeAgentChannel,
    environment: ComputeEnvironment,
    hello: Hello,
    expectedQuarantine: QuarantineRevalidation | undefined,
    preset: string | undefined,
  ): Promise<"verified" | "failed" | "stale"> {
    if (session.readinessVerification !== undefined) return "stale";
    const attachment = session.attachment;
    const revision = environment.revision;
    const helloSnapshot = {
      environmentId: hello.environmentId,
      agentId: hello.agentId,
      agentIncarnation: hello.agentIncarnation,
      runtimeVersion: hello.runtimeVersion,
      sdkVersion: hello.sdkVersion,
      policyDigest: hello.policyDigest,
      presets: [...hello.presets],
      capabilities: [...hello.capabilities],
    };
    const sameList = (left: readonly string[], right: readonly string[]): boolean => {
      if (left.length !== right.length) return false;
      const sortedLeft = [...left].sort();
      const sortedRight = [...right].sort();
      return sortedLeft.every((value, index) => value === sortedRight[index]);
    };
    const controller = new AbortController();
    const active: ActiveReadinessVerification = { controller };
    session.readinessVerification = active;
    const abort = (): void => {
      if (!controller.signal.aborted)
        controller.abort(session.abort.signal.reason ?? new Error("Compute session stopped"));
    };
    if (session.abort.signal.aborted) abort();
    else session.abort.signal.addEventListener("abort", abort, { once: true });
    const helloUnchanged = (): boolean => {
      const current = session.hello;
      return (
        current === hello &&
        current.environmentId === helloSnapshot.environmentId &&
        current.agentId === helloSnapshot.agentId &&
        current.agentIncarnation === helloSnapshot.agentIncarnation &&
        current.runtimeVersion === helloSnapshot.runtimeVersion &&
        current.sdkVersion === helloSnapshot.sdkVersion &&
        current.policyDigest === helloSnapshot.policyDigest &&
        sameList(current.presets, helloSnapshot.presets) &&
        sameList(current.capabilities, helloSnapshot.capabilities)
      );
    };
    const stillAttached = (): boolean =>
      !controller.signal.aborted &&
      !this.stopped &&
      !session.abort.signal.aborted &&
      this.sessions.get(session.key) === session &&
      session.channel === channel &&
      session.attachment === attachment &&
      helloUnchanged() &&
      session.journalReconciled === true &&
      session.admissionQuarantined === true &&
      session.quarantineRevalidation === expectedQuarantine;
    const configMatches = (): boolean =>
      stillAttached() &&
      session.environment.revision === revision &&
      this.options.store.get(environment.id)?.revision === revision &&
      this.preset === preset &&
      preset !== undefined &&
      hello.presets.includes(preset);
    let cleanupAbort = (): void => {};
    try {
      if (controller.signal.aborted) return "stale";
      const verify =
        this.options.verifyResidentReadiness ??
        ((target: ComputeEnvironment, residentHello: Hello, signal: AbortSignal) =>
          this.defaultVerifyResidentReadiness(session, target, residentHello, signal));
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => reject(new Error("Resident readiness verification aborted"));
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => controller.signal.removeEventListener("abort", onAbort);
        Promise.resolve(verify(environment, hello, controller.signal)).then(resolve, reject);
      });
      if (!stillAttached()) return "stale";
      return configMatches() ? "verified" : "failed";
    } catch {
      return stillAttached() ? "failed" : "stale";
    } finally {
      cleanupAbort();
      session.abort.signal.removeEventListener("abort", abort);
      if (session.readinessVerification === active) delete session.readinessVerification;
    }
  }
  private async defaultVerifyResidentReadiness(
    session: Session,
    environment: ComputeEnvironment,
    hello: Hello,
    signal: AbortSignal,
  ): Promise<void> {
    const config = session.sshConfig;
    if (config === undefined) throw new Error("Missing executor readiness SSH configuration");
    if (
      environment.connection === null ||
      environment.pinnedHostKey === null ||
      config.environmentId !== environment.id ||
      config.hostKey.publicKey !== environment.pinnedHostKey.publicKey ||
      config.hostKey.fingerprint !== environment.pinnedHostKey.fingerprint
    )
      throw new Error("Executor readiness SSH configuration does not match the environment");
    const result = await probeComputeSshAgentReadiness(config, {
      signal,
      timeoutMs: Math.min(30_000, this.livenessTimeoutMs),
    });
    const probed = parseReviewAgentMessage(result);
    if (probed.type !== "hello") throw new Error("Executor readiness probe did not return a hello message");
    if (!this.matchesResidentReadinessHello(environment, hello, probed))
      throw new Error("Executor readiness probe hello does not match the current resident");
  }
  private matchesResidentReadinessHello(environment: ComputeEnvironment, expected: Hello, actual: Hello): boolean {
    const preset = this.preset;
    const sameList = (left: readonly string[], right: readonly string[]): boolean => {
      if (left.length !== right.length) return false;
      const sortedLeft = [...left].sort();
      const sortedRight = [...right].sort();
      return sortedLeft.every((value, index) => value === sortedRight[index]);
    };
    const revisionCapabilities = (hello: Hello) =>
      hello.capabilities.filter((capability) => capability.startsWith("runtime-revision-v1:"));
    return (
      preset !== undefined &&
      actual.environmentId === environment.id &&
      actual.environmentId === expected.environmentId &&
      actual.agentId === expected.agentId &&
      actual.agentIncarnation === expected.agentIncarnation &&
      actual.runtimeVersion === expected.runtimeVersion &&
      actual.sdkVersion === expected.sdkVersion &&
      actual.policyDigest === expected.policyDigest &&
      actual.policyDigest === this.options.policyDigest &&
      sameList(actual.presets, expected.presets) &&
      actual.presets.includes(preset) &&
      sameList(actual.capabilities, expected.capabilities) &&
      sameList(revisionCapabilities(actual), revisionCapabilities(expected)) &&
      COMPUTE_REQUIRED_CAPABILITIES.every((capability) => actual.capabilities.includes(capability))
    );
  }
  private observe(
    session: Session,
    status: ComputeEnvironmentObservation["status"],
    diagnostic?: string,
    probeGeneration?: number | null,
  ): boolean {
    const reconciling = status === "reconciling";
    if (this.stopped && status !== "offline") return false;
    this.adoptCurrentRevision(session);
    // Stopping interrupts the attachment. The worker did not fail; the next coordinator answers the probe.
    if (this.stopped) probeGeneration = null;
    if (probeGeneration != null && this.pendingProbe(session)?.generation !== probeGeneration) return false;
    if (session.admissionBlock && status !== "ready" && !this.stopped) {
      diagnostic = session.admissionBlock.diagnostic;
      status = "blocked";
    }
    if (session.admissionQuarantined && status !== "ready") {
      status = "blocked";
      if (diagnostic !== QUARANTINE_REVALIDATION_DIAGNOSTIC) diagnostic = ENVIRONMENT_FAULT_DIAGNOSTIC;
    }
    const observation = this.observation(session, status, diagnostic);
    // A matching successful reconciliation supersedes the transport latch,
    // even when the current preset independently keeps placement blocked.
    const revalidated = status === "ready" && probeGeneration != null;
    const latched = revalidated ? undefined : session.admissionBlock;
    const recorded =
      latched && !this.stopped && observation.status !== "ready"
        ? {
            ...observation,
            status: "blocked" as const,
            ready: false,
            reconciled: false,
            diagnostic: latched.diagnostic,
            heartbeatAt: session.channel && session.hello ? observation.heartbeatAt : latched.heartbeatAt,
          }
        : observation;
    let recordedSuccessfully: boolean;
    if (!reconciling && probeGeneration != null) {
      // The generation-fenced transaction is the only terminal publication.
      recordedSuccessfully =
        latched && recorded.status === "blocked"
          ? this.options.store.completeAdmissionBlockProbe(
              session.environment.id,
              session.environment.revision,
              probeGeneration,
              { connection: session.environment.connection, pinnedHostKey: session.environment.pinnedHostKey },
              latched.diagnostic,
              recorded.expiresAt,
              latched.heartbeatAt,
              undefined,
              recorded.peerTarget,
            )
          : this.options.store.completeProbe(session.environment.id, probeGeneration, recorded);
      if (recordedSuccessfully) delete session.capabilityProbe;
    } else if (latched && !this.stopped && recorded.status === "blocked") {
      recordedSuccessfully = this.options.store.recordAdmissionBlock(
        session.environment.id,
        { connection: session.environment.connection, pinnedHostKey: session.environment.pinnedHostKey },
        recorded,
      );
    } else recordedSuccessfully = this.recordPlacement(session, recorded);
    if (recordedSuccessfully && revalidated) delete session.admissionBlock;
    return recordedSuccessfully;
  }
  /** Even an attached channel's Ready refresh can become Blocked on a preset
   * or policy mismatch. Only losses may follow the same owner across a save. */
  private recordPlacement(session: Session, observation: ComputeEnvironmentObservation): boolean {
    if (observation.status !== "ready" && this.sessions.get(session.key) === session)
      return this.options.store.withdrawObservation(session.environment.id, session.environment, observation);
    return this.options.store.recordObservation(session.environment.id, observation);
  }
  /** A scheduling-only edit carries this attachment's evidence to a newer revision
   * before the next poll. Report against that revision so a failure or shutdown
   * withdraws the carried readiness instead of being refused as stale. */
  private adoptCurrentRevision(session: Session): void {
    if (this.sessions.get(session.key) !== session) return;
    const current = this.options.store.get(session.environment.id);
    if (
      current !== null &&
      current.kind === "ssh" &&
      current.revision !== session.environment.revision &&
      this.key(current.id, current) === session.key
    )
      session.environment = current;
  }
  /** False while the resolved target is still unrecorded, so contact must not be recorded for it yet. */
  private bindPeerTarget(id: string, key: string, revision: number): boolean {
    const unbound = this.unboundPeerTargets.get(id);
    if (!unbound) return true;
    if (unbound.key !== key || !this.options.store.bindPeerTarget(id, revision, unbound.target)) return false;
    this.unboundPeerTargets.delete(id);
    return true;
  }
  private flushPeerContact(session: Session): void {
    if (session.abort.signal.aborted || this.sessions.get(session.key) !== session) return;
    const pending = session.peerContact;
    try {
      if (!this.bindPeerTarget(session.environment.id, session.key, session.environment.revision)) return;
      if (
        pending &&
        this.options.store.recordPeerContact(
          session.environment.id,
          session.environment.revision,
          pending.target,
          pending.at,
        )
      )
        delete session.peerContact;
    } catch {
      // Display cache failures must not interrupt the attachment.
    }
  }
  private async attach(session: Session, probeQuarantine: boolean, probeGeneration?: number): Promise<void> {
    const capabilityProbeGeneration =
      !session.admissionQuarantined && session.capabilityProbe?.generation === probeGeneration
        ? probeGeneration
        : undefined;
    const canAttach = () =>
      !this.stopped &&
      !session.abort.signal.aborted &&
      (probeGeneration === undefined || this.pendingProbe(session)?.generation === probeGeneration);
    const environment = session.environment;
    const connection = environment.connection;
    if (!connection) throw new Error("Missing SSH connection");
    this.observe(session, "reconciling", "Connecting and reconciling agent journal");
    const endpoint = await (this.options.resolveEndpoint ?? resolveComputeSshEndpoint)(connection, {
      signal: session.abort.signal,
    });
    if (!canAttach()) return;
    const target = JSON.stringify([endpoint.host, endpoint.user ?? null, endpoint.port ?? null]);
    if (session.peerContact && session.peerContact.target !== target) delete session.peerContact;
    const current = this.options.store.get(environment.id);
    if (current && this.key(current.id, current) === session.key) {
      session.environment = current;
      session.peerTarget = target;
      this.unboundPeerTargets.set(current.id, { key: session.key, target });
      this.flushPeerContact(session);
    }
    if (environment.pinnedHostKey === null) {
      const candidates = await (this.options.discoverHostKeys ?? discoverComputeSshHostKeys)(endpoint, {
        signal: session.abort.signal,
      });
      if (!canAttach()) return;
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
      // Keep the approval reason visible between discoveries, even if a
      // scheduling edit invalidates the candidate. Never approve it here.
      const diagnostic = HOST_KEY_APPROVAL_DIAGNOSTIC;
      const now = Date.now();
      const heartbeatAt = new Date(now).toISOString();
      if (probeGeneration !== undefined) {
        // Discovery is asynchronous. Only the winning generation may publish
        // a candidate or change the reason renewed by future polls.
        if (
          !this.options.store.completeAdmissionBlockProbe(
            environment.id,
            environment.revision,
            probeGeneration,
            { connection, pinnedHostKey: null },
            diagnostic,
            new Date(now + this.livenessTimeoutMs).toISOString(),
            heartbeatAt,
            candidate,
          )
        )
          return;
        delete session.capabilityProbe;
      } else if (
        candidate &&
        !this.options.store.recordHostKeyCandidate(environment.id, environment.revision, candidate)
      )
        return;
      session.admissionBlock = { diagnostic, heartbeatAt, awaitingHostKey: true };
      if (probeGeneration === undefined) this.observe(session, "blocked", diagnostic, null);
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
    if (!canAttach()) return;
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
    const execution = selectComputeExecution(probe.landing, {
      mode: requestedMode === "native" ? "native-linux" : requestedMode,
      ...(requestedDistribution == null ? {} : { distribution: requestedDistribution }),
    });
    session.execution = execution;
    const entrypoint = await (this.options.discoverEntrypoint ?? discoverComputeSshEntrypoint)(
      { ...config, execution },
      { signal: session.abort.signal },
    );
    if (!canAttach()) return;
    delete session.hello;
    session.journalReconciled = false;
    const sshConfig: ComputeSshConfig = { ...config, entrypoint, execution };
    session.sshConfig = sshConfig;
    const transport = await (this.options.connect ?? openComputeSshSession)(sshConfig, {
      signal: session.abort.signal,
    });
    if (!canAttach()) {
      await transport.close();
      return;
    }
    const channel = new ComputeAgentChannel(transport);
    session.channel = channel;
    session.attachment = ++this.nextAttachment;
    session.attachmentProbeGeneration = probeGeneration;
    this.resetReleaseDispatch(session);
    if (session.capabilityProbe && session.capabilityProbe.generation === capabilityProbeGeneration)
      session.capabilityProbe.attachment = session.attachment;
    session.seenSequences.clear();
    void transport.exited.then(
      (result) => {
        if (
          session.channel === channel &&
          result.exitCode !== 0 &&
          /host key verification failed|remote host identification has changed|host key.*mismatch/i.test(result.stderr)
        )
          void this.detach(
            session,
            "SSH host key changed or failed pinned verification; explicit operator approval is required",
            "blocked",
            "host_key_rejected",
            probeGeneration ?? null,
          );
      },
      () => {},
    );
    const validHello = (message: Hello) =>
      message.environmentId === environment.id &&
      message.runtimeVersion === (this.options.runtimeVersion ?? parangVersion()) &&
      message.sdkVersion === (this.options.sdkVersion ?? COMPUTE_SDK_VERSION) &&
      message.policyDigest === this.options.policyDigest &&
      COMPUTE_REQUIRED_CAPABILITIES.every((capability) => message.capabilities.includes(capability));
    let authenticatedHello: Hello | undefined;
    let sawHello = false;
    const helloPromise = channel.waitFor((message) => message.type === "hello", this.responseTimeoutMs);
    channel.subscribe((message, matchedWaiter) => {
      if (this.stopped || session.abort.signal.aborted || session.channel !== channel) return;
      if (message.type === "hello" && !sawHello) {
        sawHello = true;
        if (validHello(message)) authenticatedHello = message;
      }
      const receivedAt = new Date(Date.now()).toISOString();
      if (message.type === "hello" && message === authenticatedHello) this.notePeerContact(session, target, receivedAt);
      else if (message.type === "reconcile_ack" && matchedWaiter && authenticatedHello !== undefined)
        session.reconcileReceipts.set(message, receivedAt);
      else this.receive(session, message, matchedWaiter, () => this.notePeerContact(session, target, receivedAt));
    });
    void channel.closed.then((error) => {
      if (!this.stopped && this.sessions.get(session.key) === session && session.channel === channel)
        void this.detach(
          session,
          "Compute transport disconnected",
          "offline",
          this.attachmentFailure(error),
          session.capabilityProbe ? null : (session.attachmentProbeGeneration ?? null),
        );
    });
    const hello = await helloPromise;
    if (session.channel !== channel) return;
    if (!canAttach()) {
      await this.detach(
        session,
        "Superseded probe attachment",
        "offline",
        "attachment_removed",
        probeGeneration ?? null,
      );
      return;
    }
    if (hello.type !== "hello") throw new Error("Missing agent hello");
    if (!validHello(hello)) {
      await this.detach(
        session,
        "Agent runtime, SDK, policy, or readiness capabilities are incompatible",
        "blocked",
        "agent_incompatible",
        probeGeneration ?? null,
      );
      return;
    }
    // The sample predates delivery, so this offset can only shorten the resident's preparation cap.
    delete session.clockOffsetMs;
    if (hello.clockSampleMs !== undefined) session.clockOffsetMs = hello.clockSampleMs - this.monotonicNow();
    session.hello = hello;
    if (!session.faultQuarantineChecked) {
      session.faultQuarantineChecked = true;
      this.restoreFaultQuarantine(session);
    }
    this.observe(session, "reconciling", "Reconciling authenticated agent journal");
    await this.reconcile(session, probeQuarantine, capabilityProbeGeneration, probeGeneration);
    if (session.channel === channel) session.failures = 0;
  }
  private notePeerContact(session: Session, target: string, at: string): void {
    if (session.peerTarget !== target || (session.peerContact?.target === target && session.peerContact.at >= at))
      return;
    session.peerContact = { target, at };
    queueMicrotask(() => this.flushPeerContact(session));
  }
  private noteReconcileContact(
    session: Session,
    message: ReviewAgentMessage,
    requested: readonly ComputeReservation[],
  ): void {
    if (message.type !== "reconcile_ack" || !session.peerTarget) return;
    const at = session.reconcileReceipts.get(message);
    if (!at) return;
    const expected = new Map(requested.map((row) => [row.claimToken, row.descriptorDigest]));
    const found = new Set<string>();
    for (const entry of message.attempts) {
      if (expected.has(entry.attemptId)) {
        if (found.has(entry.attemptId) || expected.get(entry.attemptId) !== entry.descriptorDigest) return;
        found.add(entry.attemptId);
      }
      // After a worker restart, receipts still name the incarnation that owned the attempt.
      for (const receipt of [entry.drainReceipt, entry.admissionReceipt]) {
        if (
          receipt &&
          (receipt.environmentId !== session.environment.id ||
            receipt.agentId !== session.hello?.agentId ||
            receipt.attemptId !== entry.attemptId ||
            receipt.descriptorDigest !== entry.descriptorDigest)
        )
          return;
      }
    }
    if (found.size === expected.size) this.notePeerContact(session, session.peerTarget, at);
  }
  private reservations(session: Session, includeReleased = false): readonly ComputeReservation[] {
    return this.options.store
      .listReservations(session.environment.id)
      .filter(
        (row) =>
          this.key(row.environmentId, row.configuration) === session.key &&
          (includeReleased || row.state !== "RELEASED"),
      );
  }
  private sessionReservation(session: Session, claimToken: string): ComputeReservation | undefined {
    return this.options.store
      .listReservations(session.environment.id, claimToken)
      .find(
        (row) =>
          row.claimToken === claimToken &&
          this.key(row.environmentId, row.configuration) === session.key &&
          row.state !== "RELEASED",
      );
  }
  // Physical release does not prove delivery of result_ack. Allow one startup
  // reconciliation for this transport; the latch still forbids placement and
  // the normal receipt checks must authenticate any replay before ACK.
  private mayNeedResultReplay(row: ComputeReservation): boolean {
    if (!row.descriptorDigest || !row.agentId || !row.agentIncarnation) return false;
    const receipt =
      this.options.readAcceptedResult(row.claimToken) ??
      this.options.readNegativeResult(row.claimToken) ??
      this.options.readOrphanResult(row.claimToken);
    return (
      !!receipt &&
      receipt.claimToken === row.claimToken &&
      receipt.environmentId === row.environmentId &&
      receipt.agentId === row.agentId &&
      receipt.agentIncarnation === row.agentIncarnation &&
      receipt.descriptorDigest === row.descriptorDigest
    );
  }
  private needsDrainInventory(row: ComputeReservation): boolean {
    return (
      this.options.hasCurrentClaim(row.jobId, row.claimToken) &&
      !this.options.readAcceptedResult(row.claimToken) &&
      !this.options.readNegativeResult(row.claimToken) &&
      !this.options.readOrphanResult(row.claimToken)
    );
  }
  private isCheckingRequeue(claimToken: string): boolean {
    return this.options.isCheckingEnvironmentRequeue?.(claimToken) ?? this.checkingRequeues.has(claimToken);
  }
  private async reconcile(
    session: Session,
    probeQuarantine = false,
    capabilityProbeGeneration?: number,
    probeGeneration?: number,
    quarantineRevalidation?: QuarantineRevalidation,
  ): Promise<void> {
    const channel = session.channel;
    if (!channel || !session.hello) throw new Error("Agent is detached");
    // Protect other approved revisions that happen to attach to the same
    // resident agent. Reconciliation must not cancel their live supervisors.
    const rows = this.options.store.listReservations(session.environment.id);
    const inventory = rows.filter((row) => row.state !== "RELEASED" && row.descriptorDigest !== null);
    const physicalHeadroom = REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS - inventory.length;
    if (physicalHeadroom < 0) throw new Error("Too many unresolved journal entries");
    // The resident appends unrequested occupied attempts to the same bounded reply.
    // Leave room for all of them when adding optional RELEASED follow-ups.
    const remaining = physicalHeadroom - MAX_RESIDENT_ORPHANS;
    if (remaining > 0) {
      const followups = rows.filter(
        (row) =>
          row.state === "RELEASED" &&
          row.descriptorDigest !== null &&
          (this.isCheckingRequeue(row.claimToken) ||
            (this.awaitingDrainInventory.has(row.claimToken) && this.needsDrainInventory(row))) &&
          this.key(row.environmentId, row.configuration) === session.key,
      );
      // Optional no-result checks must never displace protection for a physical
      // reservation. Rotate oversubscribed follow-ups in claim order.
      if (followups.length <= remaining) inventory.push(...followups);
      else {
        followups.sort((a, b) => (a.claimToken < b.claimToken ? -1 : 1));
        const cursor = session.lastDrainInventoryClaim;
        const next = cursor === undefined ? 0 : followups.findIndex((row) => row.claimToken > cursor);
        const start = Math.max(0, next);
        for (let i = 0; i < remaining; i++) inventory.push(followups[(start + i) % followups.length]!);
        session.lastDrainInventoryClaim = inventory[inventory.length - 1]!.claimToken;
      }
    }
    const reservations = inventory.filter((row) => this.key(row.environmentId, row.configuration) === session.key);
    const response = channel.waitFor((message) => message.type === "reconcile_ack", this.responseTimeoutMs);
    const [, message] = await Promise.all([
      channel.send({
        version: 1,
        type: "reconcile",
        ...(session.hello.capabilities.includes("admission-fence-v1") ? { admissionFence: true as const } : {}),
        ...(session.hello.capabilities.includes("admission-fence-v1") &&
        session.hello.capabilities.includes("operator-requeue-v1")
          ? { operatorRequeue: true as const }
          : {}),
        attempts: inventory.map((row) => ({ attemptId: row.claimToken, descriptorDigest: row.descriptorDigest! })),
      }),
      response,
    ]);
    if (message.type !== "reconcile_ack") throw new Error("Missing journal reconciliation");
    if (this.stopped || session.channel !== channel) return;
    if (message.attempts.some((entry) => entry.terminalUnknown === true))
      throw new Error("Unrequested terminal unknown receipt");
    if (
      !session.hello.capabilities.includes("operator-requeue-v1") &&
      message.attempts.some(
        (entry) => entry.admissionReceipt?.decision === "admitted" && entry.admissionReceipt.closedNoResult,
      )
    )
      throw new Error("Unnegotiated operator requeue receipt");
    this.noteReconcileContact(session, message, inventory);
    // Fence only operator-selected attempts, never unrelated inventory entries.
    const unknownTargets = reservations.filter((row) => this.isCheckingRequeue(row.claimToken));
    const fenced = new Map<string, (typeof message.attempts)[number]>();
    if (unknownTargets.length && session.hello.capabilities.includes("terminal-unknown-v1")) {
      const unknownResponse = channel.waitFor((entry) => entry.type === "reconcile_ack", this.responseTimeoutMs);
      const [, unknown] = await Promise.all([
        channel.send({
          version: 1,
          type: "reconcile",
          terminalUnknown: true,
          ...(session.hello.capabilities.includes("admission-fence-v1") ? { admissionFence: true as const } : {}),
          ...(session.hello.capabilities.includes("operator-requeue-v1") &&
          session.hello.capabilities.includes("admission-fence-v1")
            ? { operatorRequeue: true as const }
            : {}),
          attempts: unknownTargets.map((row) => ({
            attemptId: row.claimToken,
            descriptorDigest: row.descriptorDigest!,
          })),
        }),
        unknownResponse,
      ]);
      if (unknown.type !== "reconcile_ack") throw new Error("Missing terminal unknown reconciliation");
      const requested = new Map(unknownTargets.map((row) => [row.claimToken, row.descriptorDigest]));
      for (const entry of unknown.attempts) {
        if (entry.terminalUnknown !== true) continue;
        if (requested.get(entry.attemptId) !== entry.descriptorDigest || fenced.has(entry.attemptId))
          throw new Error("Unexpected terminal unknown receipt");
        fenced.set(entry.attemptId, entry);
      }
      if (!this.stopped && session.channel === channel && unknown.attempts.length === unknownTargets.length)
        this.noteReconcileContact(session, unknown, unknownTargets);
    }
    let reconciled = true;
    const seen = new Set<string>();
    for (const inventoryEntry of message.attempts) {
      const remote = fenced.get(inventoryEntry.attemptId) ?? inventoryEntry;
      if (this.stopped || session.channel !== channel) return;
      if (seen.has(remote.attemptId)) throw new Error("Duplicate reconciled attempt");
      seen.add(remote.attemptId);
      const original = reservations.find((row) => row.claimToken === remote.attemptId);
      const reservation =
        original &&
        this.options.store
          .listReservations(session.environment.id, original.claimToken)
          .find(
            (row) =>
              this.key(row.environmentId, row.configuration) === session.key &&
              row.claimToken === original.claimToken &&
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
      if (
        remote.resultDigest !== null &&
        original &&
        original.agentId !== null &&
        original.agentId === session.hello.agentId &&
        original.agentIncarnation !== null &&
        original.descriptorDigest === remote.descriptorDigest &&
        this.isCheckingRequeue(original.claimToken)
      ) {
        const recorded = this.options.recordEnvironmentRequeueResult?.({
          claimToken: original.claimToken,
          jobId: original.jobId,
          environmentId: original.environmentId,
          agentId: original.agentId,
          agentIncarnation: original.agentIncarnation,
          descriptorDigest: remote.descriptorDigest,
          resultDigest: remote.resultDigest,
        });
        const item =
          this.options.getCheckingEnvironmentRequeue?.(original.claimToken) ??
          this.checkingRequeues.get(original.claimToken);
        if (
          recorded &&
          item &&
          remote.state === "drained" &&
          remote.drainReceipt &&
          remote.drainReceipt.agentId === original.agentId &&
          remote.drainReceipt.agentIncarnation === original.agentIncarnation &&
          remote.drainReceipt.environmentId === original.environmentId &&
          remote.drainReceipt.attemptId === original.claimToken &&
          remote.drainReceipt.descriptorDigest === original.descriptorDigest
        )
          this.options.settleEnvironmentRequeue?.(
            item.operationId,
            item,
            {
              ...remote.drainReceipt,
              claimToken: original.claimToken,
              jobId: original.jobId,
              retainedResultDigest: remote.resultDigest,
              noResult: false,
            },
            { recoverWithoutValidator: this.validationTask(original) === undefined },
          );
      }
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
        if (remote.state === "drained" && reservation !== undefined) {
          if (this.recordDrain(session, reservation, remote.drainReceipt))
            this.awaitingDrainInventory.delete(remote.attemptId);
          else reconciled = false;
        }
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
          .listReservations(session.environment.id, remote.attemptId)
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
        if (original && original.state !== "RELEASED") reconciled = false;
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
        const completed = this.validationTask(reservation);
        // A lost start ACK may leave the first authenticated admission in the
        // final snapshot. Record that admission before releasing physical occupancy.
        const recoveredClock =
          completed &&
          !completed.settled &&
          remote.resultDigest &&
          remote.executionClock &&
          remote.drainReceipt?.evidence === "supervisor_drained" &&
          remote.drainReceipt.agentId === session.hello.agentId &&
          remote.drainReceipt.environmentId === reservation.environmentId &&
          remote.drainReceipt.agentIncarnation === reservation.agentIncarnation &&
          reservation.agentIncarnation === session.hello.agentIncarnation &&
          !this.isCheckingRequeue(reservation.claimToken) &&
          this.options.hasLiveClaim(reservation.jobId, reservation.claimToken) &&
          (!completed.terminalResultDigest || completed.terminalResultDigest === remote.resultDigest) &&
          this.validExecutionClock(completed, remote.executionClock) &&
          (reservation.startedAt !== null ||
            ((reservation.state === "DISPATCHING" || reservation.state === "UNRESOLVED") &&
              this.options.store.transitionReservation(reservation.claimToken, reservation.state, "RUNNING", {
                agentId: session.hello.agentId,
                agentIncarnation: session.hello.agentIncarnation,
                descriptorDigest: remote.descriptorDigest,
              })));
        // An exact typed receipt plus the matching durable journal snapshot
        // can settle no-result. A physical ACK alone cannot.
        if (
          this.isCheckingRequeue(reservation.claimToken) &&
          remote.drainReceipt?.evidence === "not_started" &&
          remote.resultDigest === null &&
          remote.admissionReceipt === undefined &&
          session.hello.capabilities.includes("operator-unknown-fence-v1")
        ) {
          await this.cancelUnknown(session, reservation, remote.drainReceipt);
        }
        if (
          !this.recordDrain(
            session,
            reservation,
            remote.drainReceipt,
            remote.resultDigest === null,
            session.hello.capabilities.includes("admission-fence-v1") ? remote.admissionReceipt : undefined,
            session.hello.capabilities.includes("terminal-unknown-v1") && remote.terminalUnknown === true,
            remote.sourceFailure,
          )
        ) {
          if (reservation.state !== "RELEASED") reconciled = false;
          continue;
        }
        this.awaitingDrainInventory.delete(remote.attemptId);
        if (recoveredClock && completed && remote.resultDigest) {
          completed.terminalResultDigest = remote.resultDigest;
          this.adoptExecutionClock(session, completed, remote.executionClock, "drained");
        }
        if (remote.resultDigest !== null) {
          if (
            !completed?.executionExpired &&
            !receipt &&
            !this.validationTask(reservation) &&
            !this.completedDeliveryTask(reservation)
          )
            await this.cancelUnrestored(reservation);
          this.retireOrphanResult(session, reservation, {
            attemptId: remote.attemptId,
            environmentId: reservation.environmentId,
            agentIncarnation: reservation.agentIncarnation!,
            descriptorDigest: remote.descriptorDigest,
            resultDigest: remote.resultDigest,
          });
        }
        continue;
      }
      if (this.isCheckingRequeue(reservation.claimToken)) {
        reconciled = false;
        if (remote.state === "unknown") await this.cancelUnknown(session, reservation);
        else
          await channel.send({
            version: 1,
            type: "cancel",
            attemptId: reservation.claimToken,
            descriptorDigest: reservation.descriptorDigest!,
            reason: "operator_requeue",
          });
        continue;
      }
      // A snapshot can predate a live drained ACK. Never resurrect occupancy.
      if (reservation.state === "RELEASED") continue;
      const task = this.validationTask(reservation);
      const retained = this.completedDeliveryTask(reservation);
      const live = this.options.hasLiveClaim(reservation.jobId, reservation.claimToken);
      if (reservation.state === "CANCELLING" || !live || (!receipt && !task && !retained)) {
        if (remote.state === "unknown") {
          await this.cancelUnrestored(reservation, false);
          // Absence is not evidence. Only the original authenticated owner may
          // durably close admission for the exact immutable reservation identity.
          if (!(await this.cancelUnknown(session, reservation))) reconciled = false;
        } else {
          reconciled = false;
          await this.cancelUnrestored(reservation);
        }
      } else if (remote.state === "preparing" || remote.state === "unknown") {
        if (
          !task ||
          task.settled ||
          reservation.startedAt !== null ||
          reservation.acceptedAt !== null ||
          (remote.state === "unknown" && reservation.attemptHeartbeatAt !== null) ||
          (reservation.state !== "DISPATCHING" && reservation.state !== "UNRESOLVED") ||
          (reservation.state === "UNRESOLVED" &&
            !this.options.store.transitionReservation(reservation.claimToken, "UNRESOLVED", "DISPATCHING", {
              descriptorDigest: remote.descriptorDigest,
              agentIncarnation: session.hello.agentIncarnation,
              agentId: session.hello.agentId,
            }))
        ) {
          reconciled = false;
          continue;
        }
        delete task.disconnectedAt;
        this.launchDispatch(session, task);
      } else if (remote.state === "running") {
        if (task && !this.validExecutionClock(task, remote.executionClock)) {
          reconciled = false;
          if (!task.executionExpired && !this.completedDeliveryTask(reservation))
            await this.cancelUnrestored(reservation);
          continue;
        }
        if (
          (reservation.state === "DISPATCHING" || reservation.state === "UNRESOLVED") &&
          (!task ||
            !this.options.store.transitionReservation(reservation.claimToken, reservation.state, "RUNNING", {
              ...(reservation.agentId === null ? {} : { agentId: session.hello.agentId }),
              agentIncarnation: session.hello.agentIncarnation,
              descriptorDigest: remote.descriptorDigest,
            }))
        ) {
          reconciled = false;
          continue;
        }
        if (task) {
          this.adoptExecutionClock(session, task, remote.executionClock, "running");
          delete task.disconnectedAt;
          const extension = this.reconcileExecutionExtension(session, task, remote.extensionGrant);
          if (extension === "cancel") {
            reconciled = false;
            if (!this.completedDeliveryTask(reservation)) await this.cancelUnrestored(reservation);
            continue;
          }
          if (!extension) {
            reconciled = false;
          }
        }
      } else reconciled = false;
    }
    if (reservations.some((row) => !seen.has(row.claimToken)))
      throw new Error("Incomplete agent journal reconciliation");
    if (session.channel !== channel) throw new Error("Attachment changed during reconciliation");
    // Arm before awaiting coalesced ACK writes. The resident can also replay
    // results separately after the snapshot. Periodic polls never extend it.
    if (session.replayAttemptsLeft !== undefined) session.replayUntil ??= performance.now() + this.responseTimeoutMs;
    session.journalReconciled = true;
    for (const delivery of session.retainedAcks.values()) await this.sendAcceptedAck(session, delivery);
    session.retainedAcks.clear();
    for (const delivery of session.retainedNegativeAcks.values()) await this.sendNegativeAck(session, delivery);
    session.retainedNegativeAcks.clear();
    for (const delivery of session.retainedOrphanAcks.values()) await this.sendOrphanAck(session, delivery);
    session.retainedOrphanAcks.clear();
    if (this.stopped || session.channel !== channel) return;
    if (
      session.admissionBlock &&
      (probeGeneration === undefined || this.pendingProbe(session)?.generation !== probeGeneration)
    ) {
      session.ready = false;
      session.lastReconcile = performance.now();
      await this.sendReleases(session, { reconstruct: true, retryReconcile: true });
      return;
    }
    const previousQuarantine = session.admissionQuarantined;
    const previousQuarantineRevalidation = session.quarantineRevalidation;
    const previousIncompatibility = session.admissionIncompatibility;
    const validatingQuarantine =
      quarantineRevalidation !== undefined && session.quarantineRevalidation === quarantineRevalidation;
    let readinessFailed = false;
    if (reconciled && session.admissionQuarantined && (probeQuarantine || validatingQuarantine)) {
      const verification = await this.verifyQuarantineReadiness(
        session,
        channel,
        session.environment,
        session.hello,
        previousQuarantineRevalidation,
        this.preset,
      );
      if (verification === "stale") return;
      if (verification === "failed") {
        reconciled = false;
        readinessFailed = true;
      }
    }
    if (reconciled) {
      if (probeQuarantine) {
        delete session.admissionQuarantined;
        delete session.quarantineRevalidation;
      } else if (validatingQuarantine) {
        delete session.admissionQuarantined;
        delete session.quarantineRevalidation;
      }
      if (
        probeQuarantine ||
        (capabilityProbeGeneration !== undefined &&
          this.pendingProbe(session)?.generation === capabilityProbeGeneration) ||
        (session.admissionIncompatibility?.kind === "preset" &&
          session.hello.presets.includes(session.admissionIncompatibility.admittedPreset))
      )
        delete session.admissionIncompatibility;
    } else if (validatingQuarantine) {
      this.failQuarantineRevalidation(session, quarantineRevalidation);
    }
    const ready = reconciled && !session.admissionQuarantined;
    const blockedDiagnostic =
      (validatingQuarantine || readinessFailed) && !reconciled
        ? QUARANTINE_REVALIDATION_DIAGNOSTIC
        : ENVIRONMENT_FAULT_DIAGNOSTIC;
    const published = session.admissionQuarantined
      ? this.observe(session, "blocked", blockedDiagnostic, probeGeneration ?? null)
      : this.observe(
          session,
          reconciled ? "ready" : "reconciling",
          reconciled ? undefined : "Waiting for unresolved executions to drain",
          probeGeneration ?? capabilityProbeGeneration,
        );
    if (!published) {
      // A superseded probe cannot complete its successor, but a newly
      // unresolved journal still disqualifies this attachment for placement.
      if (!ready && session.ready && this.sessions.get(session.key) === session) {
        this.options.store.withdrawObservation(
          session.environment.id,
          session.environment,
          this.observation(session, "reconciling", "Waiting for unresolved executions to drain"),
          "owned-ready",
        );
      }
      if (previousQuarantine) session.admissionQuarantined = previousQuarantine;
      else delete session.admissionQuarantined;
      if (previousQuarantineRevalidation) session.quarantineRevalidation = previousQuarantineRevalidation;
      else delete session.quarantineRevalidation;
      if (previousIncompatibility) session.admissionIncompatibility = previousIncompatibility;
      else delete session.admissionIncompatibility;
    }
    // Only a later healthy attachment can arm automatic capability revalidation;
    // the attachment that observed the fault keeps the operator-only path.
    const attachment = session.attachment;
    if (
      reconciled &&
      published &&
      session.admissionQuarantined &&
      !probeQuarantine &&
      !validatingQuarantine &&
      attachment !== undefined &&
      session.quarantineRevalidation !== undefined &&
      session.quarantineRevalidation.quarantinedAttachment !== attachment
    )
      session.quarantineRevalidation.armedAttachment = attachment;
    // Scheduling edits and superseded probes can race publication. Keep only
    // existing admission on this healthy attachment; never clear a latch here.
    session.ready =
      ready &&
      (published || (session.ready && !session.admissionBlock && !previousQuarantine && !previousIncompatibility));
    session.lastReconcile = performance.now();
    await this.sendReleases(session, { reconstruct: true, retryReconcile: true });
  }
  private async cancelUnknown(
    session: Session,
    reservation: ComputeReservation,
    originalDrain?: ReviewAgentDrainReceipt,
  ): Promise<boolean> {
    const channel = session.channel;
    const hello = session.hello;
    if (
      !channel ||
      !hello ||
      reservation.agentId !== hello.agentId ||
      !reservation.agentIncarnation ||
      !reservation.descriptorDigest
    )
      return false;
    const operator = this.isCheckingRequeue(reservation.claimToken);
    if (operator && !hello.capabilities.includes("operator-unknown-fence-v1")) return false;
    // A restarted resident may revalidate an existing original no-start fence,
    // never create one on behalf of its predecessor or settle on this ACK alone.
    if (
      reservation.agentIncarnation !== hello.agentIncarnation &&
      (!operator ||
        !hello.capabilities.includes("admission-fence-v1") ||
        originalDrain?.evidence !== "not_started" ||
        originalDrain.attemptId !== reservation.claimToken ||
        originalDrain.environmentId !== reservation.environmentId ||
        originalDrain.agentId !== reservation.agentId ||
        originalDrain.agentIncarnation !== reservation.agentIncarnation ||
        originalDrain.descriptorDigest !== reservation.descriptorDigest)
    )
      return false;
    const identity = {
      attemptId: reservation.claimToken,
      descriptorDigest: reservation.descriptorDigest,
      environmentId: reservation.environmentId,
      agentId: reservation.agentId,
      agentIncarnation: reservation.agentIncarnation,
    };
    const matchesContact = (message: ReviewAgentMessage) =>
      message.type === "cancel_unknown_ack" &&
      message.attemptId === identity.attemptId &&
      message.descriptorDigest === identity.descriptorDigest &&
      message.environmentId === identity.environmentId &&
      message.agentId === identity.agentId &&
      message.agentIncarnation === identity.agentIncarnation;
    const response = channel.waitFor(matchesContact, this.responseTimeoutMs);
    const [, message] = await Promise.all([
      channel.send({
        version: 1,
        type: operator ? "operator_cancel_unknown" : "cancel_unknown",
        ...identity,
      }),
      response,
    ]);
    if (
      session.channel !== channel ||
      message.type !== "cancel_unknown_ack" ||
      message.drainReceipt === null ||
      message.drainReceipt.evidence !== "not_started"
    )
      return false;
    // Keep the physical reservation until inventory supplies the paired admission
    // decision. An in-memory follow-up after release would disappear on restart.
    if (hello.capabilities.includes("admission-fence-v1")) return false;
    return this.recordDrain(session, reservation, message.drainReceipt, true);
  }
  private recordDrain(
    session: Session,
    reservation: ComputeReservation,
    receipt?: ReviewAgentDrainReceipt,
    noResult = false,
    admissionReceipt?: RemoteReviewDrainConvergence["admissionReceipt"],
    terminalUnknown = false,
    sourceFailure?: ReviewSourceFailure,
  ): boolean {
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
      // An authorization-expired result is published before its typed drain
      // receipt. Never let a legacy receipt-less ACK or snapshot release it.
      const negative = this.options.readNegativeResult(reservation.claimToken);
      if (negative?.outcome.kind === "authorization_expired") return false;
      // A legacy ACK may drain a durably started execution, but must not seal
      // weaker immutable evidence when its start ACK was lost. Only a typed
      // original-owner receipt can settle that ambiguous admission.
      if (!reservation.startedAt || reservation.agentIncarnation !== hello.agentIncarnation) return false;
    }
    const task = this.validationTask(reservation);
    const delivery = this.attempts.get(reservation.claimToken)?.completedDelivery;
    if (this.isCheckingRequeue(reservation.claimToken)) {
      const item =
        this.options.getCheckingEnvironmentRequeue?.(reservation.claimToken) ??
        this.checkingRequeues.get(reservation.claimToken);
      if (
        !item ||
        !receipt ||
        !noResult ||
        (terminalUnknown && admissionReceipt?.closedNoResult === true) ||
        (!admissionReceipt?.closedNoResult && !(terminalUnknown && receipt.evidence === "supervisor_drained")) ||
        (admissionReceipt?.closedNoResult &&
          admissionReceipt.decision === "admitted" &&
          !hello.capabilities.includes("operator-requeue-v1")) ||
        (admissionReceipt?.closedNoResult &&
          admissionReceipt.decision === "never_admit" &&
          !hello.capabilities.includes("operator-unknown-fence-v1")) ||
        delivery ||
        session.pendingOrphanResults.has(reservation.claimToken)
      )
        return false;
      const operation = this.options.settleEnvironmentRequeue?.(item.operationId, item, {
        ...receipt,
        claimToken: reservation.claimToken,
        jobId: reservation.jobId,
        noResult: true,
        ...(admissionReceipt === undefined ? {} : { admissionReceipt }),
        ...(terminalUnknown ? { terminalUnknown: true } : {}),
      });
      const settled = operation?.items.find((entry) => entry.jobId === item.jobId && entry.attempt === item.attempt);
      if (settled?.state !== "requeued" && settled?.state !== "excluded") return false;
      this.checkingRequeues.delete(reservation.claimToken);
      if (task && !task.settled) {
        this.retireAttempt(task, "operator_requeue");
        task.abort.abort();
        task.reject(new Error("Remote attempt stopped for operator requeue"));
      }
      return true;
    }
    const converged =
      !this.stopped &&
      !(
        delivery &&
        delivery.descriptorDigest === reservation.descriptorDigest &&
        delivery.environmentId === reservation.environmentId &&
        delivery.agentIncarnation === reservation.agentIncarnation
      ) &&
      !session.pendingOrphanResults.has(reservation.claimToken) &&
      receipt !== undefined &&
      noResult &&
      this.options.convergeRemoteReviewDrain(
        {
          ...receipt,
          claimToken: reservation.claimToken,
          jobId: reservation.jobId,
          evidence: receipt.evidence,
          noResult: true,
          ...(admissionReceipt === undefined ? {} : { admissionReceipt }),
          ...(sourceFailure === undefined ? {} : { sourceFailure }),
        },
        task?.phase,
      );
    if (converged) {
      this.options.logAttemptEvent?.("compute_attempt_drain_settled", {
        attemptId: reservation.claimToken,
        environmentId: reservation.environmentId,
        attachment: session.attachment,
        evidence: receipt!.evidence,
      });
      if (task && !task.settled) {
        const evidence = receipt!.evidence;
        const reason = sourceFailure
          ? (`source_${sourceFailure}` as const)
          : evidence === "not_started"
            ? "remote_not_started"
            : "remote_no_result";
        this.traceAttemptFailure(task, reason);
        this.retireAttempt(task, reason);
        task.abort.abort();
        // Storage already fenced the claim. Do not request an environmental retry.
        task.reject(
          new Error(
            evidence === "not_started" ? "Remote attempt did not start" : "Remote attempt drained without a result",
          ),
        );
      }
    }
    const recorded =
      converged ||
      this.options.store.recordReservationDrain(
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
  private receive(
    session: Session,
    message: ReviewAgentMessage,
    matchedWaiter: boolean,
    contact: (() => void) | null,
  ): void {
    const channel = session.channel;
    if (!channel || message.type === "hello" || message.type === "reconcile_ack" || !("attemptId" in message)) return;
    const reservation = this.options.store
      .listReservations(session.environment.id, message.attemptId)
      .find(
        (row) =>
          this.key(row.environmentId, row.configuration) === session.key &&
          row.claimToken === message.attemptId &&
          row.descriptorDigest === message.descriptorDigest,
      );
    if (!reservation || !session.hello) return;
    if (message.type === "direct_ready" || message.type === "direct_busy") {
      const task = this.attempts.get(message.attemptId);
      if (
        !task?.descriptor.sourceIdentity ||
        (message.type === "direct_ready" && task.awaitingDirectReady !== channel) ||
        task.executionClock !== undefined ||
        task.dispatching !== channel ||
        task.digest !== message.descriptorDigest ||
        reservation.agentId !== session.hello.agentId ||
        reservation.agentIncarnation !== session.hello.agentIncarnation ||
        !this.hasDispatchAuthority(session, channel, task)
      )
        return;
      delete task.awaitingDirectReady;
      if (message.type === "direct_busy") {
        // Backpressure is neither a negative result nor drain proof. Only the
        // next normal journal reconciliation can retry this fenced descriptor.
        delete task.dispatching;
        contact?.();
        return;
      }
      // Consume readiness synchronously. A duplicate or an old attachment cannot launch again.
      this.tracePhase(session, task, "start_ack");
      contact?.();
      const signal = AbortSignal.any([task.input.signal, task.abort.signal, session.abort.signal]);
      task.startRequestedAt = this.monotonicNow();
      task.startRequestedWallAt = Date.now();
      void channel
        .send({ version: 1, type: "direct_start", descriptor: task.descriptor, descriptorDigest: task.digest }, signal)
        .catch(() => {
          if (!signal.aborted && session.channel === channel && !task.settled)
            return this.detach(session, "Direct start interrupted", "offline", "dispatch_failed", null);
        });
      return;
    }
    if (
      message.type === "worktree_custody" &&
      reservation.agentId !== null &&
      reservation.agentId === session.hello.agentId &&
      message.environmentId === session.environment.id &&
      message.agentIncarnation === session.hello.agentIncarnation
    ) {
      const custody = this.options.custody;
      const recorded =
        custody === undefined
          ? undefined
          : typeof custody.recordHeldOutcome === "function"
            ? custody.recordHeldOutcome(message, reservation.claimToken, session.hello.agentIncarnation)
            : custody.recordHeld(message, reservation.claimToken, session.hello.agentIncarnation)
              ? "inserted"
              : "rejected";
      if (recorded !== undefined && recorded !== "rejected") {
        contact?.();
        if (recorded !== "unchanged") this.queueAutomaticRelease(session, message.attemptId);
        void this.sendReleases(session, { retryAttemptId: message.attemptId }).catch(() => {
          if (session.channel === channel)
            return this.detach(
              session,
              "Custody release dispatch interrupted",
              "offline",
              "custody_release_failed",
              null,
            );
        });
      }
      return;
    }
    if (
      message.type === "worktree_release_ack" &&
      message.environmentId === session.environment.id &&
      message.agentIncarnation === session.hello.agentIncarnation
    ) {
      if (this.options.custody?.acknowledgeRelease(message, session.hello.agentIncarnation, session.hello.agentId)) {
        session.releaseDispatched.set(message.requestId, RELEASE_ACKNOWLEDGED);
        contact?.();
      }
      return;
    }
    if (
      reservation.agentId === session.hello.agentId &&
      reservation.agentIncarnation === session.hello.agentIncarnation &&
      (!("agentIncarnation" in message) || message.agentIncarnation === session.hello.agentIncarnation) &&
      (!("environmentId" in message) || message.environmentId === session.environment.id) &&
      (!("agentId" in message) || message.agentId === session.hello.agentId) &&
      (!("drainReceipt" in message) ||
        !message.drainReceipt ||
        (message.drainReceipt.environmentId === session.environment.id &&
          message.drainReceipt.agentId === session.hello.agentId &&
          message.drainReceipt.agentIncarnation === session.hello.agentIncarnation &&
          message.drainReceipt.attemptId === message.attemptId &&
          message.drainReceipt.descriptorDigest === message.descriptorDigest)) &&
      (["heartbeat", "progress", "result", "start_ack", "cancel_ack", "status_response", "extension_ack"].includes(
        message.type,
      ) ||
        (matchedWaiter && message.type === "cancel_unknown_ack"))
    )
      contact?.();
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
      if (
        session.hello.capabilities.includes("admission-fence-v1") &&
        message.drainReceipt &&
        (this.isCheckingRequeue(reservation.claimToken) || this.needsDrainInventory(reservation)) &&
        reservation.state !== "RELEASED"
      ) {
        // Keep custody durable across a controller restart until reconciliation
        // pairs the drain with the journal's result and admission disposition.
        this.awaitingDrainInventory.add(message.attemptId);
        session.lastReconcile = -Infinity;
        return;
      }
      if (
        this.recordDrain(session, reservation, message.drainReceipt) &&
        message.drainReceipt !== undefined &&
        reservation.state !== "RELEASED" &&
        !this.options.readAcceptedResult(message.attemptId) &&
        !this.options.readNegativeResult(message.attemptId) &&
        !this.options.readOrphanResult(message.attemptId)
      ) {
        this.awaitingDrainInventory.add(message.attemptId);
        session.lastReconcile = -Infinity;
      }
      return;
    }
    if (
      reservation.agentIncarnation !== session.hello.agentIncarnation ||
      (reservation.agentId !== null && reservation.agentId !== session.hello.agentId)
    )
      return;
    const task = this.validationTask(reservation);
    if (message.type === "status_response") {
      if (task && message.agentIncarnation === session.hello.agentIncarnation)
        this.handleStatusResponse(session, task, message);
      return;
    }
    if (message.type === "extension_ack") {
      if (task && message.agentIncarnation === session.hello.agentIncarnation)
        this.handleExtensionAck(session, task, message);
      return;
    }
    if (
      message.type === "start_ack" &&
      message.state === "running" &&
      task &&
      this.validExecutionClock(task, message.executionClock) &&
      this.options.hasLiveClaim(reservation.jobId, reservation.claimToken) &&
      (reservation.state === "DISPATCHING" || reservation.state === "UNRESOLVED") &&
      this.options.store.transitionReservation(reservation.claimToken, reservation.state, "RUNNING", {
        ...(reservation.agentId === null ? {} : { agentId: session.hello.agentId }),
        agentIncarnation: session.hello.agentIncarnation,
        descriptorDigest: message.descriptorDigest,
      })
    ) {
      this.adoptExecutionClock(session, task, message.executionClock, "running");
      delete task.disconnectedAt;
    }
    if (message.type === "heartbeat" && message.agentIncarnation === session.hello.agentIncarnation) {
      if (this.isCheckingRequeue(reservation.claimToken)) {
        void channel
          .send({
            version: 1,
            type: "cancel",
            attemptId: reservation.claimToken,
            descriptorDigest: reservation.descriptorDigest!,
            reason: "operator_requeue",
          })
          .catch(() => {});
        return;
      }
      if (reservation.state === "CANCELLING" || reservation.state === "RELEASED") {
        void this.cancel(message.attemptId, "claim_revoked").catch(() => {});
        return;
      }
      if (!task) {
        // A settled completed delivery stays valid without active execution
        // authority; never cancel it for an abort that arrived after the result.
        if (this.completedDeliveryTask(reservation)) return;
        void this.cancelUnrestored(reservation).catch(() => {});
        return;
      }
      const previous = session.seenSequences.get(message.attemptId) ?? -1;
      if (message.supervisorSequence <= previous) return;
      session.seenSequences.set(message.attemptId, message.supervisorSequence);
      void this.sendReleases(session, { retryAttemptId: message.attemptId }).catch(() => {
        if (session.channel === channel)
          return this.detach(
            session,
            "Custody release dispatch interrupted",
            "offline",
            "custody_release_failed",
            null,
          );
      });
      const result = this.options.heartbeat(reservation.jobId, reservation.claimToken, {
        environmentId: reservation.environmentId,
        agentIncarnation: message.agentIncarnation,
        descriptorDigest: message.descriptorDigest,
        observedAt: new Date().toISOString(),
        supervisorSequence: message.supervisorSequence,
      });
      if (result === "renewed") {
        void channel
          .send({
            version: 1,
            type: "authorize",
            attemptId: message.attemptId,
            descriptorDigest: message.descriptorDigest,
            agentIncarnation: message.agentIncarnation,
            authorizationMs: REVIEW_AGENT_MAX_AUTHORIZATION_MS,
            ...(task.descriptor.sourceIdentity ? { supervisorSequence: message.supervisorSequence } : {}),
          })
          .catch(() => {
            if (session.channel === channel)
              return this.detach(session, "Authorization write failed", "offline", "authorization_write_failed", null);
          });
      } else if (result !== "stale") {
        this.traceAttemptFailure(task, result === "expired" ? "heartbeat_lease_expired" : "heartbeat_revoked");
        void this.cancel(message.attemptId, "claim_revoked").catch(() => {});
      }
    }
    if (message.type !== "result" || message.agentIncarnation !== session.hello.agentIncarnation) return;
    if (!task || task.settled || !this.options.hasLiveClaim(reservation.jobId, reservation.claimToken)) return;
    if (task.terminalResultDigest && task.terminalResultDigest !== message.resultDigest) return;
    if (task.input.executionTimeoutMs !== undefined && !task.executionClock) {
      // A coalesced result may arrive before the reconcile continuation. Keep
      // one frame per active attempt only; the resident retains the unACKed spool.
      if (task.pendingResult?.channel !== channel) task.pendingResult = { session, channel, message };
      session.lastReconcile = -Infinity;
      return;
    }
    const result = message.result;
    // The reserved authorization-expiry result binds its canonical token and
    // digest to this exact descriptor. Never infer it from a category alone.
    const expiredWithoutAnalysis = expiredWithoutAnalysisResult(task.digest);
    const authorizationExpired =
      result.category === "environment_fault" &&
      result.diagnostic === expiredWithoutAnalysis.diagnostic &&
      message.resultDigest === reviewAgentResultDigest(expiredWithoutAnalysis);
    if (task.executionClock) {
      const remaining = this.remainingMs(task);
      // Either copy of the deadline may end first. With more time left than one
      // authorization lease, the resident lost its lease instead.
      const residentExpired = authorizationExpired && remaining < task.descriptor.limits.authorizationMs;
      if (residentExpired) {
        this.expireExecution(task);
        return;
      }
      const softDeadlineAt = this.softDeadlineAt(task);
      const now = this.monotonicNow();
      if (
        !task.executionDecision &&
        !task.executionExtension &&
        now >= softDeadlineAt &&
        now < softDeadlineAt + EXECUTION_DECISION_WINDOW_MS
      ) {
        // A terminal result can beat the soft-deadline timer. Open the original
        // decision window before settling so result-first matches timer-first.
        this.startExecutionDecision(task);
        if (task.settled || task.executionExpired) return;
      }
      if (this.executionDeadlineReached(task)) {
        this.expireExecution(task);
        return;
      }
      const decision = task.executionDecision;
      if (decision && !decision.rejectionRecorded) {
        decision.responseHandled = true;
        decision.rejectionRecorded = true;
        decision.authorizationAbort?.abort();
        this.recordProgressRejection(task, "terminal", decision.nonce);
      }
    }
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
        postResultDeadlinePerfNow: this.postResultDeadlinePerfNow(task),
      });
      return;
    }
    // Executor diagnostics may contain secrets; retain only a closed, validated outcome.
    let outcome: RemoteReviewNegativeOutcome;
    if (authorizationExpired)
      outcome = { kind: "authorization_expired", reason: "Remote execution authorization expired" };
    else if (result.category === "checkout_policy_blocked") {
      try {
        const checkoutPolicyBlock: unknown = JSON.parse(result.diagnostic);
        assertCheckoutPolicyBlock(checkoutPolicyBlock);
        outcome = { kind: "checkout_policy_blocked", checkoutPolicyBlock };
      } catch {
        this.retireAttempt(task, "malformed_checkout_evidence");
        task.resolve(
          this.negativeResultOutcome(task, {
            kind: "environment_fault",
            reason: "Agent returned malformed checkout policy evidence",
          }),
        );
        return;
      }
    } else if (result.category === "pr_checkout_rejected")
      outcome = { kind: result.category, reason: "Remote pull request checkout was rejected" };
    else if (result.category === "analysis_process_failed") {
      // The shared parser already refused malformed or miscategorized tokens, and the
      // canonical result digest binds the token to this exact attempt's receipt.
      const resultRejection = parseReviewResultRejection(result.diagnostic);
      outcome = resultRejection
        ? { kind: result.category, reason: reviewResultRejectionReason(resultRejection), resultRejection }
        : { kind: result.category, reason: "Remote analysis process failed" };
    } else if (result.category === "environment_fault")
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
    this.retireAttempt(task, "negative_result_recorded");
    if (outcome.kind === "environment_fault") {
      const previous = session.quarantineRevalidation;
      this.cancelReadinessVerification(session, new Error("Executor reported an environment fault"));
      session.admissionQuarantined = true;
      session.quarantineRevalidation = {
        failures: previous?.failures ?? 0,
        nextAt: previous?.nextAt ?? 0,
        ...(session.attachment === undefined ? {} : { quarantinedAttachment: session.attachment }),
      };
      session.ready = false;
      this.observe(session, "blocked", ENVIRONMENT_FAULT_DIAGNOSTIC);
    }
    // A negative result receipt is not physical drain proof. Authorization expiry
    // leaves the slot occupied until an authenticated drained ACK or reconciliation
    // snapshot supplies the exact typed drain receipt.
    this.queueNegativeAck(session, {
      attemptId: message.attemptId,
      environmentId: reservation.environmentId,
      agentIncarnation: message.agentIncarnation,
      descriptorDigest: message.descriptorDigest,
      resultDigest: message.resultDigest,
    });
    task.resolve(this.negativeResultOutcome(task, outcome));
  }
  private validationTask(reservation: ComputeReservation): Attempt | undefined {
    const task = this.attempts.get(reservation.claimToken);
    if (
      task &&
      (!task.settled || task.completedDelivery !== undefined) &&
      !task.input.signal.aborted &&
      !task.abort.signal.aborted &&
      task.input.jobId === reservation.jobId &&
      task.input.environmentId === reservation.environmentId &&
      task.input.agentIncarnation === reservation.agentIncarnation &&
      task.digest === reservation.descriptorDigest
    )
      return task;
  }
  /**
   * Retained completed-delivery validation is separate from active execution
   * authorization. A post-result abort can revoke start/heartbeat/status
   * authority, but it must not discard an exact delivered result while the
   * claim is live and no accepted or negative receipt exists.
   */
  private completedDeliveryTask(reservation: ComputeReservation): Attempt | undefined {
    const task = this.attempts.get(reservation.claimToken);
    const completed = task?.completedDelivery;
    if (
      !task?.settled ||
      completed === undefined ||
      task.input.jobId !== reservation.jobId ||
      task.input.attemptId !== reservation.claimToken ||
      task.input.environmentId !== reservation.environmentId ||
      task.input.agentIncarnation !== reservation.agentIncarnation ||
      task.digest !== reservation.descriptorDigest ||
      completed.attemptId !== reservation.claimToken ||
      completed.environmentId !== reservation.environmentId ||
      completed.agentIncarnation !== reservation.agentIncarnation ||
      completed.descriptorDigest !== reservation.descriptorDigest ||
      !/^[a-f0-9]{64}$/.test(completed.resultDigest) ||
      !this.options.hasLiveClaim(reservation.jobId, reservation.claimToken) ||
      this.options.readAcceptedResult(reservation.claimToken) !== null ||
      this.options.readNegativeResult(reservation.claimToken) !== null
    )
      return undefined;
    return task;
  }
  private hasLostValidationContext(reservation: ComputeReservation): boolean {
    return (
      reservation.environmentId !== "local" &&
      reservation.descriptorDigest !== null &&
      !this.locallyCancelling.has(reservation.claimToken) &&
      !this.awaitingDrainInventory.has(reservation.claimToken) &&
      !this.validationTask(reservation) &&
      !this.completedDeliveryTask(reservation) &&
      this.options.hasLiveClaim(reservation.jobId, reservation.claimToken) &&
      !this.options.readAcceptedResult(reservation.claimToken) &&
      !this.options.readNegativeResult(reservation.claimToken)
    );
  }
  private async cancelUnrestored(reservation: ComputeReservation, send = true): Promise<void> {
    if (this.stopped || this.isCheckingRequeue(reservation.claimToken)) return;
    if (this.hasLostValidationContext(reservation)) {
      if (this.options.cancelUnrestoredAttempt(reservation.jobId, reservation.claimToken))
        this.options.logAttemptEvent?.("compute_attempt_context_unavailable", {
          attemptId: reservation.claimToken,
          environmentId: reservation.environmentId,
          reservationState: reservation.state,
        });
    }
    await this.cancel(reservation.claimToken, "claim_revoked", { send });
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
  private async writeResultAck(
    session: Session,
    channel: ComputeAgentChannel,
    delivery: RemoteReviewDelivery,
  ): Promise<void> {
    const replay = session.replayAttemptsLeft !== undefined;
    if (replay) session.pendingReplayWrites = (session.pendingReplayWrites ?? 0) + 1;
    try {
      await channel.send({
        version: 1,
        type: "result_ack",
        attemptId: delivery.attemptId,
        descriptorDigest: delivery.descriptorDigest,
        resultDigest: delivery.resultDigest,
      });
    } finally {
      if (replay) session.pendingReplayWrites!--;
    }
  }
  private async sendOrphanAck(session: Session, delivery: RemoteReviewDelivery): Promise<void> {
    if (!session.journalReconciled || !this.matchesOrphanReceipt(session, delivery) || !session.channel)
      throw new RemoteReviewEnvironmentError("Orphan result identity is not authorized for acknowledgement");
    await this.writeResultAck(session, session.channel, delivery);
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
      const resolved = this.negativeResultOutcome(task, receipt.outcome);
      this.retireAttempt(task, "negative_receipt_replayed");
      task.resolve(resolved);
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
    // Transport retirement only: unlike accepted success this cannot authorize custody release.
    await this.writeResultAck(session, session.channel, delivery);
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
      this.retireAttempt(task, "accepted_receipt_recorded");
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
    await this.writeResultAck(session, session.channel, delivery);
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
        .listReservations(session.environment.id, attemptId)
        .some((row) => row.claimToken === attemptId && this.key(row.environmentId, row.configuration) === session.key)
    )
      return;
    // Stable identity may reconstruct a missing outbox request after restart;
    // custody still requires the original exact acceptance and durable drain.
    this.options.custody?.queueAcceptedRelease(attemptId);
  }
  private resetReleaseDispatch(session: Session): void {
    session.releaseDispatched.clear();
    session.releaseRetryAttempts.clear();
    delete session.releaseWork;
    delete session.releaseWorkDirty;
    delete session.releaseReconstruct;
    delete session.releaseReconcileRetry;
  }
  private reconstructAutomaticReleases(session: Session): void {
    if (!this.options.custody) return;
    for (const custody of this.options.custody.listHeld(session.environment.id)) {
      if (
        this.key(custody.environmentId, custody.configuration) !== session.key ||
        custody.state !== "HELD" ||
        custody.custodyDisposition !== "normal_success" ||
        custody.dispositionAmbiguous ||
        !custody.drained ||
        custody.releaseRequestId !== null
      )
        continue;
      this.queueAutomaticRelease(session, custody.attemptId);
    }
  }
  private async dispatchPendingReleases(
    session: Session,
    channel: ComputeAgentChannel,
    retryAttempts: ReadonlySet<string>,
    retryReconcile: boolean,
  ): Promise<void> {
    const hello = session.hello;
    if (!hello || !this.options.custody || session.channel !== channel) return;
    const releases = this.options.custody.pendingReleases(
      session.environment.id,
      hello.agentIncarnation,
      hello.agentId,
      session.environment,
    );
    const current = new Set(releases.map((release) => release.requestId));
    for (const requestId of [...session.releaseDispatched.keys()])
      if (!current.has(requestId)) session.releaseDispatched.delete(requestId);
    let retriedOnReconcile = false;
    for (const release of releases) {
      if (session.channel !== channel || this.stopped || session.abort.signal.aborted) return;
      const attempts = session.releaseDispatched.get(release.requestId) ?? 0;
      if (attempts < 0 || attempts >= MAX_RELEASE_DISPATCHES_PER_ATTACHMENT) continue;
      if (attempts > 0 && !retryAttempts.has(release.attemptId)) {
        // A healthy periodic reconcile recovers one unacknowledged request at a
        // time instead of immediately duplicating every pending release.
        if (!retryReconcile || retriedOnReconcile) continue;
        retriedOnReconcile = true;
      }
      session.releaseDispatched.set(release.requestId, attempts + 1);
      try {
        await channel.send(release);
      } catch (error) {
        if (session.channel === channel && session.releaseDispatched.get(release.requestId) === attempts + 1) {
          if (attempts === 0) session.releaseDispatched.delete(release.requestId);
          else session.releaseDispatched.set(release.requestId, attempts);
        }
        throw error;
      }
    }
  }
  private sendReleases(
    session: Session,
    options: {
      readonly retryAttemptId?: string;
      readonly reconstruct?: boolean;
      readonly retryReconcile?: boolean;
    } = {},
  ): Promise<void> {
    if (!session.channel || !session.hello || !this.options.custody || this.stopped || session.abort.signal.aborted)
      return Promise.resolve();
    if (options.retryAttemptId !== undefined) session.releaseRetryAttempts.add(options.retryAttemptId);
    if (options.reconstruct === true) session.releaseReconstruct = true;
    if (options.retryReconcile === true) session.releaseReconcileRetry = true;
    if (session.releaseWork !== undefined) {
      session.releaseWorkDirty = true;
      return session.releaseWork;
    }
    const channel = session.channel;
    let work!: Promise<void>;
    work = Promise.resolve().then(async () => {
      if (session.channel !== channel) return;
      try {
        do {
          if (session.channel !== channel || this.stopped || session.abort.signal.aborted) return;
          session.releaseWorkDirty = false;
          const reconstruct = session.releaseReconstruct === true;
          delete session.releaseReconstruct;
          const retryReconcile = session.releaseReconcileRetry === true;
          delete session.releaseReconcileRetry;
          const retryAttempts = new Set(session.releaseRetryAttempts);
          session.releaseRetryAttempts.clear();
          if (reconstruct) this.reconstructAutomaticReleases(session);
          await this.dispatchPendingReleases(session, channel, retryAttempts, retryReconcile);
        } while (session.releaseWorkDirty);
      } finally {
        if (session.releaseWork === work) delete session.releaseWork;
      }
    });
    session.releaseWork = work;
    return work;
  }
  private launchDispatch(session: Session, task: Attempt): void {
    const channel = session.channel;
    if (this.stopped || !channel || task.dispatching === channel || task.settled) return;
    task.dispatching = channel;
    const operation = Promise.resolve().then(async () => {
      if (task.settled || this.stopped) return;
      if (session.channel === channel) await this.dispatch(session, channel, task);
      else if (!task.dispatchFenced)
        throw new RemoteReviewPreparationError("assignment_unavailable", { stage: "descriptor" });
    });
    const work = operation.catch(async (error: unknown) => {
      if (!task.dispatchFenced) {
        if (!task.settled && this.attempts.get(task.input.attemptId) === task) {
          const failure =
            error instanceof RemoteReviewPreparationError
              ? error
              : new RemoteReviewPreparationError("descriptor_failed", { cause: error, stage: "descriptor" });
          this.traceAttemptFailure(task, failure.reason);
          this.retireAttempt(task, failure.reason);
          task.reject(failure);
        }
      } else if (!this.stopped && !task.settled && session.channel === channel) {
        this.traceAttemptFailure(task, "dispatch_failed");
        await this.detach(session, "Compute dispatch interrupted", "offline", "dispatch_failed", null);
      }
    });
    this.dispatchWork.add(work);
    void work
      .finally(() => {
        this.dispatchWork.delete(work);
      })
      .catch(() => {});
  }
  private async dispatch(session: Session, channel: ComputeAgentChannel, task: Attempt): Promise<void> {
    const signal = AbortSignal.any([task.input.signal, task.abort.signal, session.abort.signal]);
    if (task.settled) return;
    if (!task.dispatchFenced) {
      task.input.onPreparationStage?.("descriptor");
      if (
        signal.aborted ||
        task.input.preparationSignal?.aborted ||
        !this.options.hasLiveClaim(task.input.jobId, task.input.attemptId)
      )
        throw new RemoteReviewPreparationError("claim_lost", { stage: "descriptor" });
      const hello = session.hello;
      if (session.channel !== channel || !hello)
        throw new RemoteReviewPreparationError("assignment_unavailable", { stage: "descriptor" });
      const reservation = this.sessionReservation(session, task.input.attemptId);
      if (reservation?.state !== "RESERVED")
        throw new RemoteReviewPreparationError("descriptor_fence_lost", { stage: "descriptor" });
      if (task.input.executionTimeoutMs !== undefined) {
        if (session.clockOffsetMs === undefined)
          throw new RemoteReviewPreparationError("assignment_incompatible", { stage: "descriptor" });
        task.clockOffsetMs = session.clockOffsetMs;
      }
      const committed = this.options.store.fenceReservationDispatch(reservation.claimToken, (fencedAtMs) => {
        const timeoutMs = task.input.executionTimeoutMs;
        const fence = task.clockOffsetMs === undefined ? fencedAtMs : this.monotonicNow();
        const descriptor =
          timeoutMs === undefined
            ? task.descriptor
            : {
                ...task.descriptor,
                deadlineMs: fence + REVIEW_AGENT_MAX_PREPARATION_MS + (task.clockOffsetMs ?? 0),
              };
        if (fence + (task.clockOffsetMs ?? 0) >= descriptor.deadlineMs)
          throw new RemoteReviewPreparationError("descriptor_failed", { stage: "descriptor" });
        return {
          agentIncarnation: task.input.agentIncarnation,
          agentId: hello.agentId,
          descriptor,
          descriptorDigest: reviewAttemptDescriptorDigest(descriptor),
        };
      });
      if (!committed) throw new RemoteReviewPreparationError("descriptor_fence_lost", { stage: "descriptor" });
      task.descriptor = committed.descriptor;
      task.digest = committed.descriptorDigest;
      task.dispatchFenced = true;
      // The caller's timer is the backstop for the longest wait that poll() allows.
      task.input.onPreparationDispatched?.(this.remainingMs(task) + this.reconnectGraceMs);
    }
    if (!this.hasDispatchAuthority(session, channel, task)) return;
    task.awaitingDirectReady = channel;
    this.tracePhase(session, task, "direct_prepare");
    await channel.send(
      { version: 1, type: "direct_prepare", descriptor: task.descriptor, descriptorDigest: task.digest },
      signal,
    );
  }
  private validExecutionClock(task: Attempt, clock: ReviewExecutionClock | undefined): boolean {
    if (!clock) return task.input.executionTimeoutMs === undefined && task.executionClock === undefined;
    const margin = task.descriptor.sourceIdentity ? DIRECT_PREPARATION_DRAIN_MARGIN_MS : 0;
    if (
      clock.durationMs !== task.descriptor.limits.timeoutMs ||
      clock.startedAtMs >= task.descriptor.deadlineMs - margin
    )
      return false;
    if (task.executionClock && task.executionClock.deadlineMs !== clock.deadlineMs) return false;
    if (task.executionClock) return !this.enforceExecutionDeadline(task);
    if (this.executionRemainingMs(task, clock) <= 0) {
      this.expireExecution(task);
      return false;
    }
    return true;
  }
  private monotonicNow(): number {
    return Math.floor(this.options.monotonicNow?.() ?? performance.now());
  }
  private remainingMs(task: Attempt): number {
    if (task.executionClock) return this.executionDeadlineAt(task) - this.monotonicNow();
    if (task.clockOffsetMs === undefined) return task.descriptor.deadlineMs - Date.now();
    return task.descriptor.deadlineMs - task.clockOffsetMs - this.monotonicNow();
  }
  /**
   * The resident enforces the budget from admission. Admission cannot precede the
   * start request, so late ACKs or clock offsets never extend this copy.
   */
  private executionRemainingMs(task: Attempt, clock: ReviewExecutionClock): number {
    task.startRequestedAt ??= this.monotonicNow();
    return task.startRequestedAt + clock.durationMs - this.monotonicNow();
  }
  private softDeadlineAt(task: Attempt): number {
    task.startRequestedAt ??= this.monotonicNow();
    return task.startRequestedAt + task.executionClock!.durationMs;
  }
  private clearExecutionTimer(task: Attempt): void {
    if (task.executionTimer === undefined) return;
    clearTimeout(task.executionTimer);
    delete task.executionTimer;
  }
  private armExecutionTimer(task: Attempt): void {
    this.clearExecutionTimer(task);
    if (this.stopped || task.settled || task.executionExpired || task.abort.signal.aborted || !task.executionClock)
      return;
    const delay = Math.max(0, this.executionDeadlineAt(task) - this.monotonicNow());
    const timer = setTimeout(() => {
      if (task.executionTimer !== timer) return;
      delete task.executionTimer;
      if (this.stopped || task.settled || task.executionExpired || !task.executionClock) return;
      this.enforceExecutionDeadline(task);
      if (!task.settled && !task.executionExpired && task.executionTimer === undefined) this.armExecutionTimer(task);
    }, delay);
    timer.unref?.();
    task.executionTimer = timer;
  }
  private executionDeadlineAt(task: Attempt): number {
    if (task.executionExtension)
      return task.executionExtension.acknowledged
        ? task.executionExtension.hardDeadlineAt
        : task.executionExtension.softDeadlineAt + EXECUTION_DECISION_WINDOW_MS;
    if (task.executionDecision) return task.executionDecision.deadlineAt;
    return this.softDeadlineAt(task);
  }
  /** Absolute monotonic deadline the manager confirmed for this handed-off result. */
  private postResultDeadlinePerfNow(task: Attempt): number {
    if (task.executionClock) return this.executionDeadlineAt(task);
    // A dispatched recovery without an admission clock keeps only its remaining descriptor budget.
    return this.monotonicNow() + Math.max(0, this.remainingMs(task));
  }
  /** Carry the same manager-confirmed deadline on a handed-off negative result. */
  private negativeResultOutcome(task: Attempt, outcome: RemoteReviewNegativeOutcome): RemoteReviewOutcome {
    return task.executionClock
      ? { ...outcome, postResultDeadlinePerfNow: this.postResultDeadlinePerfNow(task) }
      : outcome;
  }
  private executionDeadlineReached(task: Attempt): boolean {
    if (!task.executionClock) return false;
    return this.monotonicNow() >= this.executionDeadlineAt(task);
  }
  private enforceExecutionDeadline(task: Attempt): boolean {
    if (task.settled || task.executionExpired) return true;
    if (!task.executionClock) return false;
    const now = this.monotonicNow();
    if (task.executionExtension) {
      if (now >= this.executionDeadlineAt(task)) {
        this.expireExecution(task);
        return true;
      }
      if (task.executionTimer === undefined) this.armExecutionTimer(task);
      return false;
    }
    if (task.executionDecision) {
      if (now >= task.executionDecision.deadlineAt) {
        if (!task.executionDecision.rejectionRecorded) {
          task.executionDecision.rejectionRecorded = true;
          task.executionDecision.authorizationAbort?.abort();
          this.recordProgressRejection(task, "no_response");
        }
        this.expireExecution(task);
        return true;
      }
      if (task.executionTimer === undefined) this.armExecutionTimer(task);
      return false;
    }
    if (now >= this.softDeadlineAt(task)) {
      this.startExecutionDecision(task);
      return task.settled || Boolean(task.executionExpired);
    }
    if (task.executionTimer === undefined) this.armExecutionTimer(task);
    return false;
  }
  private recordExecutionClock(task: Attempt, clock: ReviewExecutionClock): void {
    if (task.executionClockRecorded) return;
    task.executionClockRecorded = true;
    task.startRequestedWallAt ??= Date.now();
    task.executionSoftWallDeadlineMs ??= task.startRequestedWallAt + clock.durationMs;
    const startedAtMs = task.executionSoftWallDeadlineMs - clock.durationMs;
    try {
      this.options.startExecutionClock?.({
        jobId: task.input.jobId,
        claimToken: task.input.attemptId,
        descriptorDigest: task.digest,
        agentIncarnation: task.input.agentIncarnation,
        startedAtMs,
        durationMs: clock.durationMs,
      });
    } catch {
      this.traceAttemptFailure(task, "other_failure");
    }
  }
  private startExecutionDecision(task: Attempt): void {
    if (
      this.stopped ||
      task.settled ||
      task.executionExpired ||
      task.abort.signal.aborted ||
      !task.executionClock ||
      task.executionDecision ||
      task.executionExtension
    )
      return;
    const softDeadlineAt = this.softDeadlineAt(task);
    const decisionStart = this.monotonicNow();
    if (decisionStart >= softDeadlineAt + EXECUTION_DECISION_WINDOW_MS) {
      this.recordProgressRejection(task, "no_response");
      this.expireExecution(task);
      return;
    }
    const nonce = randomUUID();
    const decision = {
      nonce,
      softDeadlineAt,
      deadlineAt: softDeadlineAt + EXECUTION_DECISION_WINDOW_MS,
    };
    task.executionDecision = decision;
    this.armExecutionTimer(task);
    this.traceProgressDecision(task, {
      stage: "request",
      decisionAtMs: decisionStart,
      softDeadlineAtMs: softDeadlineAt,
      decisionDeadlineAtMs: decision.deadlineAt,
    });
    const reservation = this.options.store
      .listReservations(task.input.environmentId, task.input.attemptId)
      .find((row) => row.claimToken === task.input.attemptId && row.jobId === task.input.jobId);
    const session = this.findSession(task.input.environmentId, task.input.attemptId);
    const channel = session?.channel;
    const hello = session?.hello;
    if (
      !reservation ||
      !session ||
      !channel ||
      !hello ||
      reservation.descriptorDigest !== task.digest ||
      reservation.agentIncarnation !== hello.agentIncarnation ||
      (reservation.agentId !== null && reservation.agentId !== hello.agentId) ||
      (reservation.state !== "RUNNING" && reservation.state !== "UNRESOLVED") ||
      this.isCheckingRequeue(task.input.attemptId) ||
      this.validationTask(reservation) !== task
    )
      return;
    const request: ReviewStatusRequestMessage = {
      version: 1,
      type: "status_request",
      attemptId: task.input.attemptId,
      descriptorDigest: task.digest,
      agentIncarnation: hello.agentIncarnation,
      nonce,
    };
    const signal = AbortSignal.any([task.input.signal, task.abort.signal, session.abort.signal]);
    void channel.send(request, signal).catch(() => {});
  }
  private handleStatusResponse(session: Session, task: Attempt, message: ReviewStatusResponseMessage): void {
    const decision = task.executionDecision;
    if (
      !decision ||
      decision.responseHandled ||
      task.settled ||
      task.executionExpired ||
      task.abort.signal.aborted ||
      this.stopped ||
      message.attemptId !== task.input.attemptId ||
      message.descriptorDigest !== task.digest ||
      message.agentIncarnation !== session.hello?.agentIncarnation ||
      message.nonce !== decision.nonce
    )
      return;
    if (this.monotonicNow() >= decision.deadlineAt) {
      this.enforceExecutionDeadline(task);
      return;
    }
    decision.responseHandled = true;
    const reasonMatchesVerdict =
      message.verdict === "running"
        ? message.reason === "qualifying_progress"
        : message.verdict === "stale"
          ? message.reason === "no_qualifying_progress"
          : message.verdict === "terminal"
            ? message.reason === "terminal_result"
            : ["missing", "uncorrelatable", "producer_stale", "unreachable"].includes(message.reason);
    const status: ReviewProgressStatus = {
      verdict: message.verdict,
      producerSeq: message.producerSeq,
      milestoneSeq: message.milestoneSeq,
      milestoneAgeMs: message.milestoneAgeMs,
      reason: message.reason,
      phase: message.phase,
    };
    const baseLog = {
      verdict: status.verdict,
      reason: status.reason,
      phase: status.phase,
      producerSeq: status.producerSeq,
      milestoneSeq: status.milestoneSeq,
      milestoneAgeMs: status.milestoneAgeMs,
      decisionAtMs: this.monotonicNow(),
      softDeadlineAtMs: decision.softDeadlineAt,
    };
    if (!reasonMatchesVerdict) {
      decision.rejectionRecorded = true;
      this.recordProgressRejection(task, "invalid_request", decision.nonce);
      this.traceProgressDecision(task, { ...baseLog, granted: false, reason: "invalid_request" });
      return;
    }
    if (message.verdict === "terminal") {
      decision.rejectionRecorded = true;
      this.recordProgressRejection(task, "terminal", decision.nonce);
      this.traceProgressDecision(task, { ...baseLog, granted: false });
      return;
    }
    if (message.verdict !== "running") {
      decision.rejectionRecorded = true;
      this.recordProgressRejection(task, message.verdict, decision.nonce);
      this.traceProgressDecision(task, { ...baseLog, granted: false });
      this.expireExecution(task);
      return;
    }
    const softDeadlineMs = Math.floor(
      task.executionSoftWallDeadlineMs ?? Date.now() + (decision.softDeadlineAt - this.monotonicNow()),
    );
    const decisionNowMs = this.executionDecisionNowMs(decision, softDeadlineMs);
    const liveRejection = this.extensionLiveRejection(task, session, message);
    if (liveRejection !== undefined) {
      this.rejectExecutionDecision(task, decision, liveRejection, baseLog, decisionNowMs);
      return;
    }
    const grantId = sha256Hex(
      canonicalizeJson({
        attemptId: task.input.attemptId,
        descriptorDigest: task.digest,
        agentIncarnation: message.agentIncarnation,
        nonce: decision.nonce,
      }),
    );
    const authorizeExtension = task.input.authorizeExtension;
    if (authorizeExtension === undefined) {
      this.recordExtensionGrantDecision(
        session,
        task,
        message,
        decision,
        softDeadlineMs,
        decisionNowMs,
        grantId,
        baseLog,
      );
      return;
    }
    const binding = {
      attachment: session.attachment,
      channel: session.channel,
      agentId: session.hello?.agentId,
      agentIncarnation: session.hello?.agentIncarnation,
    };
    const authorizationAbort = new AbortController();
    decision.authorizationAbort = authorizationAbort;
    const stopHandler = (): void => {
      if (task.executionDecision !== decision || decision.rejectionRecorded) return;
      decision.rejectionRecorded = true;
      decision.authorizationAbort?.abort();
      const nowMs = this.executionDecisionNowMs(decision, softDeadlineMs);
      this.recordProgressRejection(task, "stopped", decision.nonce, nowMs);
      this.traceProgressDecision(task, { ...baseLog, granted: false, reason: "stopped" });
    };
    task.input.signal.addEventListener("abort", stopHandler, { once: true });
    task.abort.signal.addEventListener("abort", stopHandler, { once: true });
    session.abort.signal.addEventListener("abort", stopHandler, { once: true });
    const signal = AbortSignal.any([
      task.input.signal,
      task.abort.signal,
      session.abort.signal,
      authorizationAbort.signal,
    ]);
    void (async () => {
      let outcome: LocalExtensionDecision = "unknown";
      try {
        outcome = await authorizeExtension({
          attemptId: message.attemptId,
          descriptorDigest: task.digest,
          agentIncarnation: message.agentIncarnation,
          nonce: decision.nonce,
          softDeadlineMs,
          decisionNowMs,
          progress: status,
          signal,
        });
      } catch {
        outcome = "unknown";
      } finally {
        task.input.signal.removeEventListener("abort", stopHandler);
        task.abort.signal.removeEventListener("abort", stopHandler);
        session.abort.signal.removeEventListener("abort", stopHandler);
      }
      if (task.executionDecision !== decision || task.settled || task.executionExpired) return;
      if (decision.rejectionRecorded || authorizationAbort.signal.aborted) return;
      if (this.stopped) {
        this.rejectExecutionDecision(task, decision, "stopped", baseLog, decisionNowMs);
        return;
      }
      if (task.input.signal.aborted || task.abort.signal.aborted) {
        this.rejectExecutionDecision(task, decision, "stopped", baseLog, decisionNowMs);
        return;
      }
      const afterAwaitNowMs = this.executionDecisionNowMs(decision, softDeadlineMs);
      if (
        this.monotonicNow() >= decision.deadlineAt ||
        afterAwaitNowMs >= softDeadlineMs + EXECUTION_DECISION_WINDOW_MS
      ) {
        this.rejectExecutionDecision(task, decision, "expired_decision_window", baseLog, afterAwaitNowMs);
        return;
      }
      if (outcome !== "granted") {
        this.rejectExecutionDecision(task, decision, this.extensionRejectionReason(outcome), baseLog, afterAwaitNowMs);
        return;
      }
      if (
        session.channel !== binding.channel ||
        session.attachment !== binding.attachment ||
        session.hello?.agentId !== binding.agentId ||
        session.hello?.agentIncarnation !== binding.agentIncarnation
      ) {
        this.rejectExecutionDecision(task, decision, "identity_conflict", baseLog, afterAwaitNowMs);
        return;
      }
      const afterRejection = this.extensionLiveRejection(task, session, message, binding);
      if (afterRejection !== undefined) {
        this.rejectExecutionDecision(task, decision, afterRejection, baseLog, afterAwaitNowMs);
        return;
      }
      this.recordExtensionGrantDecision(
        session,
        task,
        message,
        decision,
        softDeadlineMs,
        afterAwaitNowMs,
        grantId,
        baseLog,
      );
    })().catch(() => {
      if (task.executionDecision !== decision || task.settled || task.executionExpired) return;
      if (decision.rejectionRecorded || authorizationAbort.signal.aborted) return;
      this.rejectExecutionDecision(
        task,
        decision,
        "unknown",
        baseLog,
        this.executionDecisionNowMs(decision, softDeadlineMs),
      );
    });
  }
  private executionDecisionNowMs(decision: NonNullable<Attempt["executionDecision"]>, softDeadlineMs: number): number {
    return Math.max(softDeadlineMs, Math.floor(softDeadlineMs + (this.monotonicNow() - decision.softDeadlineAt)));
  }
  private extensionRejectionReason(reason: unknown): ReviewExtensionRejectionReason {
    return typeof reason === "string" && (REVIEW_EXTENSION_REJECTION_REASONS as readonly string[]).includes(reason)
      ? (reason as ReviewExtensionRejectionReason)
      : "unknown";
  }
  private extensionLiveRejection(
    task: Attempt,
    session: Session,
    message: ReviewStatusResponseMessage,
    binding?: {
      readonly attachment: number | undefined;
      readonly channel: ComputeAgentChannel | undefined;
      readonly agentId: string | undefined;
      readonly agentIncarnation: string | undefined;
    },
  ): ReviewExtensionRejectionReason | undefined {
    const reservation = this.options.store
      .listReservations(task.input.environmentId, task.input.attemptId)
      .find((row) => row.claimToken === task.input.attemptId && row.jobId === task.input.jobId);
    const hasCurrentClaim = this.options.hasCurrentClaim(task.input.jobId, task.input.attemptId);
    if (!hasCurrentClaim) return "superseded";
    if (!this.options.hasLiveClaim(task.input.jobId, task.input.attemptId)) return "lease_expired";
    const bindingMatches =
      binding === undefined ||
      (session.channel === binding.channel &&
        session.attachment === binding.attachment &&
        session.hello?.agentId === binding.agentId &&
        session.hello?.agentIncarnation === binding.agentIncarnation);
    const live =
      bindingMatches &&
      reservation !== undefined &&
      reservation.state === "RUNNING" &&
      reservation.descriptorDigest === task.digest &&
      reservation.agentIncarnation === message.agentIncarnation &&
      (reservation.agentId === null || reservation.agentId === session.hello?.agentId) &&
      this.validationTask(reservation) === task &&
      !this.isCheckingRequeue(task.input.attemptId) &&
      !task.input.signal.aborted &&
      !task.abort.signal.aborted;
    if (live) return undefined;
    if (!bindingMatches) return "identity_conflict";
    return reservation?.state === "RUNNING" &&
      reservation.descriptorDigest === task.digest &&
      reservation.agentIncarnation === message.agentIncarnation
      ? "not_live"
      : "identity_conflict";
  }
  private rejectExecutionDecision(
    task: Attempt,
    decision: NonNullable<Attempt["executionDecision"]>,
    reason: ReviewExtensionRejectionReason,
    baseLog: Readonly<Record<string, unknown>>,
    decisionNowMs: number,
  ): void {
    if (task.executionDecision !== decision || decision.rejectionRecorded) return;
    const normalized = this.extensionRejectionReason(reason);
    decision.rejectionRecorded = true;
    decision.authorizationAbort?.abort();
    this.recordProgressRejection(task, normalized, decision.nonce, decisionNowMs);
    this.traceProgressDecision(task, { ...baseLog, granted: false, reason: normalized });
    if (normalized !== "terminal") this.expireExecution(task);
  }
  private recordExtensionGrantDecision(
    session: Session,
    task: Attempt,
    message: ReviewStatusResponseMessage,
    decision: NonNullable<Attempt["executionDecision"]>,
    softDeadlineMs: number,
    decisionNowMs: number,
    grantId: string,
    baseLog: Readonly<Record<string, unknown>>,
  ): void {
    const nowMs = Math.floor(decisionNowMs);
    let record: ReviewExtensionGrantRecord | null = null;
    try {
      record =
        this.options.recordExecutionExtension?.({
          jobId: task.input.jobId,
          claimToken: task.input.attemptId,
          attemptId: task.input.attemptId,
          descriptorDigest: task.digest,
          agentIncarnation: message.agentIncarnation,
          nonce: decision.nonce,
          producerSeq: message.producerSeq,
          milestoneSeq: message.milestoneSeq,
          grantId,
          softDeadlineMs,
          extensionMs: REVIEW_PROGRESS_EXTENSION_MS,
          now: nowMs,
        }) ?? null;
    } catch {
      this.traceAttemptFailure(task, "other_failure");
    }
    if (!record) {
      const stored = this.options.readExecutionDecision?.(task.input.jobId, task.input.attemptId);
      const reason = stored?.status === "rejected" ? this.extensionRejectionReason(stored.reason) : "unknown";
      decision.rejectionRecorded = true;
      if (stored?.status !== "rejected") this.recordProgressRejection(task, reason, decision.nonce, nowMs);
      this.traceProgressDecision(task, { ...baseLog, granted: false, reason });
      if (reason !== "terminal") this.expireExecution(task);
      return;
    }
    if (
      record.grantId !== grantId ||
      record.producerSeq !== message.producerSeq ||
      record.milestoneSeq !== message.milestoneSeq ||
      record.extensionMs !== REVIEW_PROGRESS_EXTENSION_MS ||
      record.descriptorDigest !== task.digest ||
      record.agentIncarnation !== message.agentIncarnation ||
      record.nonce !== decision.nonce
    ) {
      this.traceProgressDecision(task, { ...baseLog, granted: false, reason: "grant_record_conflict" });
      return;
    }
    if (this.monotonicNow() >= decision.deadlineAt) {
      this.rejectExecutionDecision(
        task,
        decision,
        "expired_decision_window",
        baseLog,
        this.executionDecisionNowMs(decision, softDeadlineMs),
      );
      return;
    }
    const hardDeadlineAt = decision.softDeadlineAt + REVIEW_PROGRESS_EXTENSION_MS;
    delete task.executionDecision;
    task.executionExtension = {
      nonce: decision.nonce,
      producerSeq: message.producerSeq,
      milestoneSeq: message.milestoneSeq,
      grantId,
      extensionMs: REVIEW_PROGRESS_EXTENSION_MS,
      softDeadlineAt: decision.softDeadlineAt,
      hardDeadlineAt,
      acknowledged: false,
      grantAttachment: session.attachment,
    };
    this.armExecutionTimer(task);
    this.traceProgressDecision(task, {
      ...baseLog,
      granted: true,
      extensionMs: REVIEW_PROGRESS_EXTENSION_MS,
      hardDeadlineAtMs: hardDeadlineAt,
    });
    const channel = session.channel;
    if (!channel || session.hello?.agentIncarnation !== message.agentIncarnation) return;
    const signal = AbortSignal.any([task.input.signal, task.abort.signal, session.abort.signal]);
    void channel.send(this.extensionGrantMessage(task, task.executionExtension), signal).catch(() => {});
  }
  private extensionGrantMessage(task: Attempt, grant: Attempt["executionExtension"]): ReviewExtensionGrantMessage {
    if (!grant) throw new Error("Missing execution extension grant");
    return {
      version: 1,
      type: "extension_grant",
      attemptId: task.input.attemptId,
      descriptorDigest: task.digest,
      agentIncarnation: task.input.agentIncarnation,
      nonce: grant.nonce,
      producerSeq: grant.producerSeq,
      milestoneSeq: grant.milestoneSeq,
      grantId: grant.grantId,
      extensionMs: REVIEW_PROGRESS_EXTENSION_MS,
    };
  }
  private reconcileExecutionExtension(
    session: Session,
    task: Attempt,
    inventory: ReviewInventoryExtensionGrant | undefined,
  ): true | false | "cancel" {
    const channel = session.channel;
    const hello = session.hello;
    if (!channel || !hello) return false;
    const extension = task.executionExtension;
    if (inventory !== undefined) {
      if (
        inventory.attemptId !== task.input.attemptId ||
        inventory.descriptorDigest !== task.digest ||
        inventory.agentIncarnation !== hello.agentIncarnation
      )
        throw new Error("Reconciliation extension grant conflicts with attempt identity");
      if (!extension) {
        const stored = this.options.readExecutionExtension?.(task.input.jobId, task.input.attemptId);
        if (
          !stored ||
          stored.jobId !== task.input.jobId ||
          stored.claimToken !== task.input.attemptId ||
          stored.attemptId !== task.input.attemptId ||
          stored.descriptorDigest !== task.digest ||
          stored.agentIncarnation !== hello.agentIncarnation ||
          stored.nonce !== inventory.nonce ||
          stored.producerSeq !== inventory.producerSeq ||
          stored.milestoneSeq !== inventory.milestoneSeq ||
          stored.grantId !== inventory.grantId ||
          stored.extensionMs !== REVIEW_PROGRESS_EXTENSION_MS ||
          inventory.extensionMs !== stored.extensionMs
        )
          throw new Error("Reconciliation extension grant has no matching durable decision");
        // The controller cannot reconstruct the original monotonic soft origin
        // across a restart; preserve the existing cancellation/drain path.
        this.options.logAttemptEvent?.("compute_attempt_extension_state_lost", {
          attemptId: task.input.attemptId,
          environmentId: task.input.environmentId,
          grantId: stored.grantId,
        });
        return "cancel";
      }
      if (
        inventory.nonce !== extension.nonce ||
        inventory.producerSeq !== extension.producerSeq ||
        inventory.milestoneSeq !== extension.milestoneSeq ||
        inventory.grantId !== extension.grantId ||
        inventory.extensionMs !== extension.extensionMs
      )
        throw new Error("Reconciliation extension grant conflicts with durable decision");
      if (!extension.acknowledged) {
        extension.acknowledged = true;
        this.options.logAttemptEvent?.("compute_attempt_extension_ack", {
          attemptId: task.input.attemptId,
          environmentId: task.input.environmentId,
          grantId: extension.grantId,
          source: "reconcile",
        });
        this.armExecutionTimer(task);
      }
      return true;
    }
    if (!extension) return true;
    if (extension.grantAttachment === session.attachment) return true;
    extension.grantAttachment = session.attachment;
    const signal = AbortSignal.any([task.input.signal, task.abort.signal, session.abort.signal]);
    void channel.send(this.extensionGrantMessage(task, extension), signal).catch(() => {});
    return true;
  }
  private handleExtensionAck(session: Session, task: Attempt, message: ReviewExtensionAckMessage): void {
    const grant = task.executionExtension;
    if (
      !grant ||
      task.settled ||
      message.attemptId !== task.input.attemptId ||
      message.descriptorDigest !== task.digest ||
      message.agentIncarnation !== session.hello?.agentIncarnation ||
      message.nonce !== grant.nonce ||
      message.producerSeq !== grant.producerSeq ||
      message.milestoneSeq !== grant.milestoneSeq ||
      message.grantId !== grant.grantId ||
      message.extensionMs !== grant.extensionMs
    )
      return;
    if (grant.acknowledged) return;
    if (this.executionDeadlineReached(task)) {
      this.expireExecution(task);
      return;
    }
    grant.acknowledged = true;
    this.options.logAttemptEvent?.("compute_attempt_extension_ack", {
      attemptId: task.input.attemptId,
      environmentId: task.input.environmentId,
      grantId: grant.grantId,
      acknowledgedAtMs: this.monotonicNow(),
    });
    this.armExecutionTimer(task);
  }
  private recordProgressRejection(
    task: Attempt,
    reason: ReviewExtensionRejectionReason,
    nonce?: string,
    now?: number,
  ): void {
    try {
      this.options.recordExecutionExtensionRejection?.({
        jobId: task.input.jobId,
        claimToken: task.input.attemptId,
        attemptId: task.input.attemptId,
        descriptorDigest: task.digest,
        agentIncarnation: task.input.agentIncarnation,
        ...(nonce === undefined ? {} : { nonce }),
        ...(now === undefined ? {} : { now: Math.floor(now) }),
        reason,
      });
    } catch {
      this.traceAttemptFailure(task, "other_failure");
    }
  }
  private traceProgressDecision(task: Attempt, fields: Readonly<Record<string, unknown>>): void {
    this.options.logAttemptEvent?.("compute_attempt_progress_decision", {
      attemptId: task.input.attemptId,
      environmentId: task.input.environmentId,
      ...fields,
    });
  }
  private expireExecution(task: Attempt): void {
    if (task.settled) return;
    task.executionExpired = true;
    task.executionDecision?.authorizationAbort?.abort();
    this.clearExecutionTimer(task);
    task.input.onExecutionExpired?.();
    if (task.settled || task.abort.signal.aborted) return;
    this.retireAttempt(task, "attempt_deadline");
    task.abort.abort();
    task.reject(new RemoteReviewEnvironmentError("Remote execution deadline expired"));
    void this.cancel(task.input.attemptId, "deadline", { local: true }).catch(() => {});
  }
  private adoptExecutionClock(
    session: Session,
    task: Attempt,
    clock: ReviewExecutionClock | undefined,
    state: "running" | "drained",
  ): void {
    if (task.settled) return;
    // Replaying a buffered terminal result can retire the task synchronously.
    // Log admission first; a drained snapshot is not a live executor.
    if (state === "running" || (clock && !task.executionClock)) this.tracePhase(session, task, "running", state);
    if (!clock || task.executionClock) return;
    task.executionClock = clock;
    const remaining = this.remainingMs(task);
    this.recordExecutionClock(task, clock);
    task.input.onExecutionAdmitted?.(remaining);
    if (state === "running" && !task.settled) this.armExecutionTimer(task);
    const pending = task.pendingResult;
    delete task.pendingResult;
    if (pending && !this.stopped && pending.session.channel === pending.channel && !task.settled)
      // The original receive already accounted for this frame's contact time.
      this.receive(pending.session, pending.message, false, null);
  }
  private hasDispatchAuthority(session: Session, channel: ComputeAgentChannel, task: Attempt): boolean {
    if (
      this.stopped ||
      session.channel !== channel ||
      task.settled ||
      this.remainingMs(task) <= (task.descriptor.sourceIdentity ? DIRECT_PREPARATION_DRAIN_MARGIN_MS : 0) ||
      this.isCheckingRequeue(task.input.attemptId) ||
      !this.options.hasLiveClaim(task.input.jobId, task.input.attemptId)
    )
      return false;
    const reservation = this.sessionReservation(session, task.input.attemptId);
    // A live ACK can release the reservation before a delayed source ACK
    // resolves. The local task alone no longer permits a start frame.
    return reservation?.state === "DISPATCHING" && this.validationTask(reservation) === task;
  }
  private tracePhase(
    session: Session,
    task: Attempt,
    phase: NonNullable<Attempt["phase"]>,
    executorState?: "running" | "drained",
  ): void {
    if (task.phase === phase && task.phaseAttachment === session.attachment) return;
    const now = this.monotonicNow();
    task.firstPhaseAt ??= now;
    const previousPhase = task.phase;
    const previousPhaseMs = now - (task.phaseStartedAt ?? now);
    task.phaseStartedAt = now;
    task.phase = phase;
    if (session.attachment !== undefined) task.phaseAttachment = session.attachment;
    this.options.logAttemptEvent?.("compute_attempt_phase", {
      attemptId: task.input.attemptId,
      environmentId: task.input.environmentId,
      attachment: session.attachment,
      phase,
      previousPhase,
      previousPhaseMs,
      executorState,
      elapsedMs: now - task.firstPhaseAt,
    });
  }
  private traceAttemptFailure(task: Attempt, reason: string): void {
    if (task.firstFailure || !this.options.logAttemptEvent) return;
    task.firstFailure = true;
    const session = this.findSession(task.input.environmentId, task.input.attemptId);
    this.options.logAttemptEvent("compute_attempt_first_failure", {
      jobId: task.input.jobId,
      attemptId: task.input.attemptId,
      environmentId: task.input.environmentId,
      attachment: session?.attachment,
      phase: task.phase,
      reason,
      liveClaim: this.options.hasLiveClaim(task.input.jobId, task.input.attemptId),
    });
  }
  private traceAttachmentDetach(session: Session, reason: string): void {
    if (!this.options.logAttemptEvent) return;
    for (const reservation of this.reservations(session, true)) {
      const task = this.attempts.get(reservation.claimToken);
      if (!task || task.firstDetach) continue;
      task.firstDetach = true;
      this.options.logAttemptEvent("compute_attempt_first_detach", {
        attemptId: task.input.attemptId,
        environmentId: task.input.environmentId,
        attachment: session.attachment,
        phase: task.phase,
        reason,
      });
    }
  }
  private attachmentFailure(error: Error): string {
    switch (error.message) {
      case "Compute attachment reached EOF":
        return "attachment_eof";
      case "Compute attachment write failed":
        return "attachment_write_failed";
      case "Compute attachment protocol failed":
        return "attachment_protocol_failed";
      default:
        return "attachment_disconnected";
    }
  }
  private retireAttempt(task: Attempt, reason: string): void {
    if (this.options.logAttemptEvent) {
      const session = this.findSession(task.input.environmentId, task.input.attemptId);
      this.options.logAttemptEvent("compute_attempt_retired", {
        attemptId: task.input.attemptId,
        environmentId: task.input.environmentId,
        attachment: session?.attachment ?? task.phaseAttachment,
        phase: task.phase,
        elapsedMs: task.firstPhaseAt === undefined ? undefined : this.monotonicNow() - task.firstPhaseAt,
        reason,
      });
    }
    task.settled = true;
    task.cleanup();
    if (this.attempts.get(task.input.attemptId) === task) this.attempts.delete(task.input.attemptId);
    // Transport replay and physical occupancy belong to durable receipts.
  }
  private async cancel(
    attemptId: string,
    reason: "claim_revoked" | "deadline",
    { send = true, local = false }: { send?: boolean; local?: boolean } = {},
  ): Promise<void> {
    const reservation = this.options.store
      .listReservations(undefined, attemptId)
      .find((row) => row.claimToken === attemptId);
    if (!reservation) return;
    if (reservation.state === "RELEASED") {
      // Physical release may precede a late result or controller timeout.
      if (local && reservation.descriptorDigest !== null) this.locallyCancelling.add(attemptId);
      return;
    }
    const session = this.findSession(reservation.environmentId, attemptId);
    if (reservation.state === "RESERVED") {
      this.options.store.releaseReservation(attemptId, "not_dispatched");
      return;
    }
    const cancelling =
      reservation.state === "CANCELLING" ||
      this.options.store.transitionReservation(attemptId, reservation.state, "CANCELLING");
    if (local && cancelling) this.locallyCancelling.add(attemptId);
    if (send && reservation.descriptorDigest !== null)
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
  private async detach(
    session: Session,
    diagnostic: string,
    status: "offline" | "blocked" | "reconciling" = "offline",
    reason = "manager_detach",
    probeGeneration?: number | null,
    expectedAttachment?: { readonly channel: ComputeAgentChannel; readonly attachment: number | undefined },
  ): Promise<void> {
    if (
      expectedAttachment !== undefined &&
      (session.channel !== expectedAttachment.channel || session.attachment !== expectedAttachment.attachment)
    )
      return;
    const channel = session.channel;
    if (channel && reason === "attachment_write_timeout")
      channel.rejectActiveWrite(new Error("Compute protocol write timeout"));
    const staleProbe = probeGeneration != null && this.pendingProbe(session)?.generation !== probeGeneration;
    if (staleProbe) {
      status = "offline";
      probeGeneration = null;
    }
    // A hard block may arrive after the probe's attach returns with an unresolved journal.
    // Only the started probe for this attachment can own that terminal observation.
    if (status === "blocked" && probeGeneration === undefined) {
      const probe = session.capabilityProbe;
      probeGeneration = probe?.started && probe.attachment === session.attachment ? probe.generation : null;
    }
    if (channel) this.traceAttachmentDetach(session, reason);
    this.cancelReadinessVerification(session, new Error("Compute attachment detached"));
    session.pendingOrphanResults.clear();
    delete session.channel;
    this.resetReleaseDispatch(session);
    delete session.attachmentProbeGeneration;
    delete session.sshConfig;
    if (session.quarantineRevalidation !== undefined) delete session.quarantineRevalidation.armedAttachment;
    session.ready = false;
    session.journalReconciled = false;
    // A failed ordinary probe does not lift the prerequisite latch. Never block
    // a missing custody transport from reconnecting to a retained attempt.
    const heldCustody = (this.options.custody?.listHeld() ?? []).some(
      (row) =>
        row.environmentId === session.environment.id && this.key(row.environmentId, row.configuration) === session.key,
    );
    const previousBlocked = session.blocked;
    // A transient discovery failure must not freeze an unpinned worker's next scan.
    if (
      session.admissionBlock &&
      !session.admissionBlock.awaitingHostKey &&
      !session.replayAttemptsLeft &&
      status === "offline" &&
      !this.reservations(session).length &&
      !heldCustody
    )
      session.blocked = true;
    if (session.blocked) status = "blocked";
    if (status === "blocked") delete session.replayAttemptsLeft;
    delete session.replayUntil;
    session.blocked ||= status === "blocked";
    const previousBlock = session.admissionBlock;
    if (
      !staleProbe &&
      session.blocked &&
      (!session.admissionBlock ||
        reason === "agent_incompatible" ||
        reason === "manager_detach" ||
        reason === "host_key_rejected")
    ) {
      session.admissionBlock = { diagnostic, heartbeatAt: new Date().toISOString() };
    }
    const published = this.observe(
      session,
      status === "offline" && session.admissionQuarantined ? "blocked" : status,
      diagnostic,
      probeGeneration,
    );
    // A successor may arrive between the generation check and the store CAS.
    // Never renew a losing probe's reason from the next poll.
    if (!published && probeGeneration != null) {
      session.blocked = previousBlocked;
      if (previousBlock) session.admissionBlock = previousBlock;
      else delete session.admissionBlock;
      // The losing probe cannot publish a result, but its channel is gone. Revoke
      // only this attachment's Ready row without touching the successor request.
      if (channel && session.hello && this.sessions.get(session.key) === session) {
        this.options.store.withdrawObservation(
          session.environment.id,
          session.environment,
          this.observation(session, "offline", "Compute transport disconnected"),
          "owned-ready",
        );
      }
    }
    for (const reservation of this.reservations(session)) {
      this.unresolve(reservation);
      const task = this.attempts.get(reservation.claimToken);
      if (task && !task.settled && task.disconnectedAt === undefined) {
        this.traceAttemptFailure(task, reason);
        task.disconnectedAt = performance.now();
      }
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
