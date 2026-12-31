import { chmod, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { sha256Hex } from "../contracts/canonical.js";
import type { AgentReviewExecutor } from "./agent-review-execution.js";
import { AgentWorktreeCustody } from "./agent-worktree-custody.js";
import {
  ExecutionAuthorizationExpired,
  OperatorRequeueAbort,
  type ReviewAgentAttempt,
  type ReviewAgentDrainProof,
  ReviewAgentJournal,
  ReviewAgentJournalError,
} from "./review-agent-journal.js";
import {
  DIRECT_PREPARATION_DRAIN_MARGIN_MS,
  encodeReviewAgentFrame,
  parseReviewAgentMessage,
  REVIEW_AGENT_MAX_AUTHORIZATION_MS,
  REVIEW_AGENT_MAX_PREPARATION_MS,
  REVIEW_PROGRESS_EXTENSION_MS,
  type ReviewAgentCancelUnknownIdentity,
  type ReviewAgentDrainReceipt,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
  type ReviewAttemptDescriptor,
  type ReviewProgressStatus,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
} from "./review-agent-protocol.js";
import { pendingReviewDiagnosticHashes } from "./review-diagnostic-store.js";
import { type ReviewSourceFailure, ReviewSourceFetchError } from "./review-source-identity.js";

/** Total resident hold from the original soft deadline while the controller decides once. */
const PROGRESS_DECISION_WINDOW_MS = 15_000;
/**
 * A healthy controller reconciles at least every 10 s. A socket whose SSH pipe
 * lost its controller without EOF receives no frames; reap only that attachment
 * after this bounded idle interval. Attachment lifetime is independent of
 * execution authorization, so closing an idle socket never cancels or drains work.
 */
const ATTACHMENT_IDLE_TIMEOUT_MS = 5 * 60_000;

export async function ensurePrivateAgentRoot(
  path: string,
  roots: { workspaceRoot?: string; cacheRoot?: string } = {},
): Promise<string> {
  if (!isAbsolute(path) || resolve(path) !== path || path === parse(path).root || /[\u0000-\u001f\u007f]/.test(path))
    throw new Error("Agent runtime root must be a canonical absolute private path");
  let ancestor = dirname(path);
  for (;;) {
    const metadata = await lstat(ancestor);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error("Agent runtime ancestors must not be symlinks");
    if (ancestor === parse(ancestor).root) break;
    ancestor = dirname(ancestor);
  }
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const metadata = await lstat(path);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o777) !== 0o700
  )
    throw new Error("Agent runtime root must be UID-owned mode 0700");
  for (const target of [
    join(path, "evidence"),
    join(path, "diagnostics"),
    join(path, "tmp"),
    roots.workspaceRoot ?? join(path, "workspaces"),
    roots.cacheRoot ?? join(path, "source-cache"),
  ]) {
    if (!isAbsolute(target) || resolve(target) !== target || target === parse(target).root)
      throw new Error("Unsafe agent execution root");
    await mkdir(target, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await lstat(target);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (await realpath(target)) !== target ||
      stat.uid !== metadata.uid ||
      (stat.mode & 0o777) !== 0o700
    )
      throw new Error("Agent private directory is unsafe");
  }
  return path;
}
interface Running {
  abort: AbortController;
  authorizedUntil: number;
  /** Resident-monotonic soft cutoff plus the bounded decision hold, or the applied hard cap. */
  deadline: number;
  admittedAt?: number;
  softDeadline?: number;
  progressCheck?: (() => ReviewProgressStatus) | undefined;
  progressDecision?:
    | {
        readonly nonce: string;
        readonly producerSeq: number;
        readonly milestoneSeq: number;
      }
    | undefined;
  sequence: number;
  directProgressAt?: number;
  directGrantOrigins: Map<number, number>;
  executionAdmitted: boolean;
  executorEntered: boolean;
  directReady?: boolean;
  enteredPreparation: boolean;
  promise: Promise<void>;
}
export interface ResidentReviewAgentOptions {
  runtimeRoot: string;
  workspaceRoot?: string;
  cacheRoot?: string;
  environmentId: string;
  agentId: string;
  agentIncarnation: string;
  runtimeVersion: string;
  /** Full build commit captured once at startup; omitted from hello when the build cannot tell it. */
  runtimeRevision?: string;
  sdkVersion: string;
  policyDigest: string;
  runtimeDigest: string;
  presets: readonly string[];
  capabilities: readonly string[];
  laneLimit: number;
  execute: AgentReviewExecutor;
  discardPreparedSource?: (descriptor: import("./review-agent-protocol.js").ReviewAttemptDescriptor) => Promise<void>;
  prepareDirectSource?: (
    descriptor: ReviewAttemptDescriptor,
    signal: AbortSignal,
    onProgress: () => void,
  ) => Promise<void>;
  supervisorAlive?: (attemptId: string, descriptorDigest: string, agentIncarnation: string) => boolean;
  recoverDrainProof?: (attempt: ReviewAgentAttempt) => ReviewAgentDrainReceipt | null;
  /** Replays an exact durable native launch fence, not merely physical drain. */
  recoverNoStartFence?: (attempt: ReviewAgentAttempt) => ReviewAgentDrainReceipt | null;
  /** Fence a prior incarnation using its exact positive native execution ledger. */
  fenceRecoveredPreparation?: (
    attempt: ReviewAgentAttempt,
    currentIncarnation: string,
    enteredPreparation: boolean,
  ) => ReviewAgentDrainReceipt | null;
  /** Original live executor only: durably and irrevocably close native launch admission. */
  fenceNoStart?: (attempt: ReviewAgentAttempt) => ReviewAgentDrainReceipt | null;
  cancelUnknown?: (identity: ReviewAgentCancelUnknownIdentity) => ReviewAgentDrainReceipt | null;
  operatorCancelUnknown?: (
    identity: ReviewAgentCancelUnknownIdentity,
    requireExisting: boolean,
  ) => ReviewAgentDrainReceipt | null;
  recoverOperatorUnknown?: (
    attemptId: string,
    descriptorDigest: string,
    environmentId: string,
  ) => ReviewAgentDrainReceipt | null;
  /** Monotonic test clock; never derived from peer wall clocks. */
  now?: () => number;
}

/** Host-local execution owner. Attachment lifetime has no bearing on process authorization. */
export class ResidentReviewAgent {
  private journal!: ReviewAgentJournal;
  private custody!: AgentWorktreeCustody;
  private readonly reportedCustody = new Map<string, string>();
  private readonly settledExecutors = new Set<string>();
  private server: Server | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly attachmentActivity = new Map<Socket, number>();
  private readonly running = new Map<string, Running>();
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly stoppedPendingLanes = new Set<string>();
  private pendingLaneCommands = 0;
  private readonly cleanups = new Set<Promise<void>>();
  private readonly handlers = new Set<Promise<void>>();
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly clockOrigin: { monotonic: number; wall: number };
  constructor(readonly options: ResidentReviewAgentOptions) {
    this.now = options.now ?? (() => performance.now());
    this.clockOrigin = { monotonic: this.now(), wall: Date.now() };
  }
  private projectedWall(monotonic = this.now()): number {
    return Math.floor(this.clockOrigin.wall + monotonic - this.clockOrigin.monotonic);
  }
  get socketPath(): string {
    return join(this.options.runtimeRoot, "agent.sock");
  }
  async listen(): Promise<void> {
    await ensurePrivateAgentRoot(this.options.runtimeRoot, {
      ...(this.options.workspaceRoot === undefined ? {} : { workspaceRoot: this.options.workspaceRoot }),
      ...(this.options.cacheRoot === undefined ? {} : { cacheRoot: this.options.cacheRoot }),
    });
    this.journal = new ReviewAgentJournal(join(this.options.runtimeRoot, "attempts.sqlite"));
    this.custody = new AgentWorktreeCustody({
      runtimeRoot: this.options.runtimeRoot,
      ...(this.options.workspaceRoot === undefined ? {} : { workspaceRoot: this.options.workspaceRoot }),
      environmentId: this.options.environmentId,
      agentIncarnation: this.options.agentIncarnation,
    });
    let pendingDiagnostics: ReadonlySet<string> = new Set();
    try {
      pendingDiagnostics = pendingReviewDiagnosticHashes(
        this.options.workspaceRoot ?? join(this.options.runtimeRoot, "workspaces"),
      );
    } catch {
      // An unsafe or unreadable diagnostic root retains every pending diagnostic.
    }
    const diagnosticCandidates: { attemptId: string; descriptorDigest: string }[] = [];
    for (const attempt of this.journal.list()) {
      const { attemptId } = attempt.descriptor;
      if (pendingDiagnostics.has(sha256Hex(attemptId)))
        diagnosticCandidates.push({ attemptId, descriptorDigest: attempt.descriptorDigest });
      if (this.closeRecoveredPreparation(attempt)) continue;
      const entry = this.journal.reconcile([{ attemptId, descriptorDigest: attempt.descriptorDigest }]).attempts[0];
      if (entry?.admissionReceipt?.decision === "never_admit" && !entry.admissionReceipt.closedNoResult) {
        try {
          const fence = this.options.recoverNoStartFence?.(attempt);
          if (fence && fence.agentId === this.options.agentId) {
            this.recordRecoveredDrain(attempt, fence, true);
            continue;
          }
        } catch {
          // Conflicting or inaccessible native evidence cannot settle no-result.
        }
      }
      if (attempt.state !== "drained") {
        const physicalDrain = this.options.recoverDrainProof?.(attempt);
        const stoppedQueued = this.journal.isStoppedPreparationQueued(
          attemptId,
          attempt.descriptorDigest,
          this.options.agentId,
        );
        // A generic physical drain cannot complete a prior never-admit decision.
        // Revalidate queued provenance separately only for an open or stopped preparation.
        const queuedFence =
          !physicalDrain || stoppedQueued || !entry?.admissionReceipt ? this.fenceQueuedPreparation(attempt) : null;
        const proof = stoppedQueued ? queuedFence : (queuedFence ?? physicalDrain);
        if (proof && proof.agentId === this.options.agentId) {
          // Only the journal contains a classified result. The raw terminal
          // checkpoint predates native exit/schema validation and cannot be
          // promoted to success by a drain receipt (which has no exit status).
          const closedStoppedQueued = queuedFence !== null && this.journal.fenceStoppedQueuedAdmission(queuedFence);
          this.recordRecoveredDrain(
            attempt,
            proof,
            closedStoppedQueued ||
              (queuedFence !== null &&
                entry?.admissionReceipt?.decision === "never_admit" &&
                entry.admissionReceipt.agentId === this.options.agentId),
            queuedFence !== null,
          );
          if (attempt.resultDigest !== null)
            await rm(join(this.options.runtimeRoot, "diagnostics", `${attempt.descriptor.attemptId}.analysis.json`), {
              force: true,
            });
        } else if (!stoppedQueued) this.journal.markUnresolved(attempt.descriptor.attemptId, attempt.descriptorDigest);
      }
      this.journal.closeOperatorNoResult(attemptId, attempt.descriptorDigest, this.options.agentId);
    }
    for (const candidate of diagnosticCandidates)
      this.finalizeRecoveredDiagnostic(candidate.attemptId, candidate.descriptorDigest);
    // Releases before direct preparation spooled controller bundles here; no admitted attempt reads them now.
    await rm(join(this.options.runtimeRoot, "transfers"), { recursive: true, force: true });
    // Without a checkout no release request will come for a source copy. The executor refuses if one exists.
    for (const attempt of this.journal.list())
      if (attempt.state === "drained") await this.discardPreparation(attempt).catch(() => {});
    // Caller owns the singleton flock; never unlink a socket before acquiring it.
    await rm(this.socketPath, { force: true });
    this.server = createServer((socket) => this.attach(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.socketPath, () => {
        this.server!.off("error", reject);
        resolve();
      });
    });
    await chmod(this.socketPath, 0o600);
    this.timer = setInterval(() => this.tick(), 1000);
  }
  private send(socket: Socket, message: ReviewAgentMessage): void {
    if (socket.destroyed) return;
    if (socket.writableLength > 2_097_152) {
      socket.destroy();
      return;
    }
    socket.write(encodeReviewAgentFrame(message));
  }
  private broadcast(message: ReviewAgentMessage): void {
    for (const socket of this.sockets) this.send(socket, message);
  }
  private attach(socket: Socket): void {
    this.sockets.add(socket);
    this.attachmentActivity.set(socket, this.now());
    const {
      environmentId,
      agentId,
      agentIncarnation,
      runtimeVersion,
      runtimeRevision,
      sdkVersion,
      policyDigest,
      presets,
      capabilities,
    } = this.options;
    this.send(socket, {
      version: 1,
      type: "hello",
      environmentId,
      agentId,
      agentIncarnation,
      runtimeVersion,
      sdkVersion,
      policyDigest,
      presets,
      // The v1 hello envelope rejects additional fields. Build identity is an
      // optional assertion in the extensible capability list, not a new key.
      capabilities:
        runtimeRevision === undefined ? capabilities : [...capabilities, `runtime-revision-v1:${runtimeRevision}`],
      ...(capabilities.includes("execution-clock-v1") ? { clockSampleMs: this.projectedWall() } : {}),
    });
    const decoder = new ReviewAgentFrameDecoder();
    let pending = 0;
    socket.on("data", (bytes) => {
      try {
        const messages = decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes);
        if (messages.length > 0) this.attachmentActivity.set(socket, this.now());
        for (const message of messages) {
          switch (message.type) {
            case "direct_prepare":
            case "direct_start": {
              if (pending >= 64 || this.pendingLaneCommands >= 256) throw new Error("Agent input backlog exceeded");
              pending++;
              this.pendingLaneCommands++;
              const { attemptId } = message.descriptor;
              // A lane belongs to the attempt, not the socket: a new attachment
              // joins already-running preparation and other lanes can progress.
              const task = (this.lanes.get(attemptId) ?? Promise.resolve())
                .then(() => {
                  if (!socket.destroyed && !this.stoppedPendingLanes.has(attemptId))
                    return this.dispatch(socket, message);
                })
                .catch(() => {
                  socket.destroy();
                })
                .finally(() => {
                  pending--;
                  this.pendingLaneCommands--;
                  if (this.lanes.get(attemptId) !== task) return;
                  this.lanes.delete(attemptId);
                  this.stoppedPendingLanes.delete(attemptId);
                  const run = this.running.get(attemptId);
                  if (run) this.settlePreparation(attemptId, run);
                });
              this.lanes.set(attemptId, task);
              void task.catch(() => socket.destroy());
              break;
            }
            default:
              void this.dispatch(socket, message).catch(() => socket.destroy());
          }
        }
      } catch {
        socket.destroy();
      }
    });
    socket.on("end", () => {
      try {
        decoder.finish();
      } catch {
        socket.destroy();
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      this.sockets.delete(socket);
      this.attachmentActivity.delete(socket);
    });
  }
  private fenceQueuedPreparation(attempt: ReviewAgentAttempt): ReviewAgentDrainReceipt | null {
    const { descriptor, descriptorDigest } = attempt;
    const { attemptId, environmentId, agentIncarnation } = descriptor;
    const { agentId, cancelUnknown } = this.options;
    if (
      !cancelUnknown ||
      environmentId !== this.options.environmentId ||
      !this.journal.isPreparationQueued(attemptId, descriptorDigest, agentId)
    )
      return null;
    // The journal proves that the attempt never entered preparation. The native
    // fence must still durably close launch admission before releasing the lane.
    try {
      const receipt = cancelUnknown({ attemptId, descriptorDigest, environmentId, agentId, agentIncarnation });
      if (
        receipt?.evidence === "not_started" &&
        receipt.attemptId === attemptId &&
        receipt.descriptorDigest === descriptorDigest &&
        receipt.environmentId === environmentId &&
        receipt.agentId === agentId &&
        receipt.agentIncarnation === agentIncarnation
      )
        return receipt;
    } catch {
      // Keep the queued evidence and reservation for a later recovery attempt.
    }
    return null;
  }
  private recordRecoveredDrain(
    attempt: ReviewAgentAttempt,
    receipt: ReviewAgentDrainReceipt,
    closeNoResult = false,
    preserveQueued = false,
  ): void {
    this.journal.markDrained(
      attempt.descriptor.attemptId,
      attempt.descriptorDigest,
      receipt.evidence === "not_started" ? { notStarted: true } : { waitpidEchild: true, outputEof: true },
      receipt,
      closeNoResult,
      preserveQueued,
    );
  }
  private markDrained(
    attemptId: string,
    descriptorDigest: string,
    proof: ReviewAgentDrainProof,
    closeNoResult = false,
  ): void {
    const attempt = this.exact(attemptId, descriptorDigest);
    if (attempt.descriptor.agentIncarnation !== this.options.agentIncarnation)
      throw new Error("Cannot relabel an original drain owner");
    this.journal.markDrained(
      attemptId,
      descriptorDigest,
      proof,
      {
        attemptId,
        descriptorDigest,
        environmentId: attempt.descriptor.environmentId,
        agentId: this.options.agentId,
        agentIncarnation: attempt.descriptor.agentIncarnation,
        evidence: "notStarted" in proof ? "not_started" : "supervisor_drained",
      },
      closeNoResult,
    );
  }
  private drainEvidence(attemptId: string, descriptorDigest: string): { drainReceipt?: ReviewAgentDrainReceipt } {
    // Reuse the immutable original receipt, including after incarnation recovery.
    const receipt = this.journal.reconcile([{ attemptId, descriptorDigest }]).attempts[0]?.drainReceipt;
    return receipt ? { drainReceipt: receipt } : {};
  }
  private exact(attemptId: string, descriptorDigest: string) {
    const attempt = this.journal.get(attemptId);
    if (!attempt || attempt.descriptorDigest !== descriptorDigest) throw new Error("Unknown or conflicting attempt");
    return attempt;
  }
  private dispatch(socket: Socket, message: ReviewAgentMessage): Promise<void> {
    if (this.closing) return Promise.reject(new Error("Resident shutdown closed admission"));
    const task = this.handle(socket, message);
    const settled = task.then(
      () => {},
      () => {},
    );
    this.handlers.add(settled);
    void settled.then(() => this.handlers.delete(settled));
    return task;
  }
  private newRun(descriptor: ReviewAttemptDescriptor): Running {
    const now = this.now();
    return {
      abort: new AbortController(),
      authorizedUntil: now + descriptor.limits.authorizationMs,
      deadline:
        now +
        Math.min(REVIEW_AGENT_MAX_PREPARATION_MS, descriptor.deadlineMs - this.projectedWall(now)) -
        (descriptor.sourceIdentity ? DIRECT_PREPARATION_DRAIN_MARGIN_MS : 0),
      sequence: 0,
      directGrantOrigins: new Map(),
      executionAdmitted: false,
      executorEntered: false,
      enteredPreparation: false,
      promise: Promise.resolve(),
    };
  }
  /** The journal already bounds unstarted preparations in the shared host pool. */
  private async runPreparation(
    run: Running,
    attempt: ReviewAgentAttempt,
    prepare: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const { attemptId } = attempt.descriptor;
    const signal = run.abort.signal;
    this.checkAuthorization(run, attempt.descriptor);
    if (!run.enteredPreparation) {
      this.journal.enterPreparation(attemptId, attempt.descriptorDigest, this.options.agentId);
      run.enteredPreparation = true;
    }
    try {
      await prepare(signal);
    } catch (error) {
      if (!signal.aborted)
        this.recordSourceFailure(
          attemptId,
          attempt.descriptorDigest,
          error instanceof ReviewSourceFetchError ? error.failure : "failed",
        );
      throw error;
    }
    this.checkAuthorization(run, attempt.descriptor);
  }
  /** Direct preparation stops early enough to drain while the controller's job lease is still live. */
  private authorityEnd(run: Running, descriptor: ReviewAttemptDescriptor): number {
    return (
      run.authorizedUntil -
      (descriptor.sourceIdentity && !run.executionAdmitted ? DIRECT_PREPARATION_DRAIN_MARGIN_MS : 0)
    );
  }
  private checkAuthorization(run: Running, descriptor: ReviewAttemptDescriptor): number {
    run.abort.signal.throwIfAborted();
    const now = this.now();
    if (now >= Math.min(this.authorityEnd(run, descriptor), run.deadline))
      throw new ExecutionAuthorizationExpired("Execution authorization expired");
    return now;
  }
  private recordSourceFailure(attemptId: string, descriptorDigest: string, failure: ReviewSourceFailure): void {
    try {
      this.journal.recordSourceFailure(attemptId, descriptorDigest, failure);
    } catch {
      // Diagnostic persistence must not change the preparation or drain outcome.
    }
  }
  private sendPreparationFailure(socket: Socket, attemptId: string, descriptorDigest: string): void {
    const attempt = this.exact(attemptId, descriptorDigest);
    this.send(socket, {
      version: 1,
      type: "cancel_ack",
      attemptId,
      descriptorDigest,
      state: attempt.state,
      ...this.drainEvidence(attemptId, descriptorDigest),
    });
  }
  private clearProgress(run: Running): void {
    run.progressCheck = undefined;
    run.progressDecision = undefined;
  }
  private expireExecution(run: Running, attemptId: string, descriptorDigest: string): void {
    if (run.abort.signal.aborted) return;
    this.journal.cancel(attemptId, descriptorDigest);
    this.clearProgress(run);
    run.abort.abort(new ExecutionAuthorizationExpired("Execution authorization expired"));
  }
  private failPreparation(run: Running, attemptId: string, descriptorDigest: string): void {
    this.journal.cancel(attemptId, descriptorDigest);
    this.clearProgress(run);
    run.abort.abort(new Error("Source preparation ended"));
  }
  private async handle(socket: Socket, message: ReviewAgentMessage): Promise<void> {
    parseReviewAgentMessage(message);
    switch (message.type) {
      case "direct_prepare": {
        const descriptor = message.descriptor;
        if (
          message.descriptorDigest !== reviewAttemptDescriptorDigest(descriptor) ||
          descriptor.environmentId !== this.options.environmentId ||
          descriptor.agentIncarnation !== this.options.agentIncarnation ||
          descriptor.policyDigest !== this.options.policyDigest ||
          descriptor.runtimeDigest !== this.options.runtimeDigest ||
          !this.options.presets.includes(descriptor.preset) ||
          !this.options.capabilities.includes("ready")
        )
          throw new Error("Source preparation is not authorized");
        const prepareDirect = this.options.prepareDirectSource;
        if (!prepareDirect) throw new Error("Verified source preparation is unavailable");
        const { attemptId } = descriptor;
        const { descriptorDigest } = message;
        let admitted: ReturnType<ReviewAgentJournal["prepare"]>;
        try {
          admitted = this.journal.prepare(descriptor, this.options.laneLimit, this.options.agentId);
        } catch (error) {
          if (
            !(error instanceof ReviewAgentJournalError) ||
            !["capacity", "spool_capacity", "spool_expired"].includes(error.code)
          )
            throw error;
          this.send(socket, { version: 1, type: "direct_busy", attemptId, descriptorDigest });
          return;
        }
        let run = this.running.get(attemptId);
        if (!admitted.replayed) {
          run = this.newRun(descriptor);
          this.running.set(attemptId, run);
        }
        if (!run || run.abort.signal.aborted) {
          this.sendPreparationFailure(socket, attemptId, descriptorDigest);
          return;
        }
        if (run.executionAdmitted || admitted.attempt.state !== "preparing") {
          this.sendPreparationFailure(socket, attemptId, descriptorDigest);
          return;
        }
        try {
          if (!run.directReady)
            await this.runPreparation(run, admitted.attempt, (signal) =>
              prepareDirect(descriptor, signal, () => {
                if (!signal.aborted && !run.executionAdmitted) run.directProgressAt = this.now();
              }),
            );
          this.checkAuthorization(run, descriptor);
          run.directReady = true;
        } catch {
          this.failPreparation(run, attemptId, descriptorDigest);
          this.sendPreparationFailure(socket, attemptId, descriptorDigest);
          return;
        }
        this.send(socket, { version: 1, type: "direct_ready", attemptId, descriptorDigest });
        return;
      }
      case "direct_start": {
        const descriptor = message.descriptor;
        const previous = this.journal.get(descriptor.attemptId);
        const preparation = this.running.get(descriptor.attemptId);
        if (message.descriptorDigest !== reviewAttemptDescriptorDigest(descriptor))
          throw new Error("Descriptor mismatch");
        if (previous && (!preparation || previous.state !== "preparing")) {
          this.exact(descriptor.attemptId, message.descriptorDigest);
          const clock = this.journal.executionClock(descriptor.attemptId, message.descriptorDigest);
          this.send(socket, {
            version: 1,
            type: "start_ack",
            attemptId: descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
            state: previous.state,
            ...(clock ? { executionClock: clock } : {}),
            ...this.drainEvidence(descriptor.attemptId, message.descriptorDigest),
          });
          const retained = this.journal
            .pendingResults(this.options.environmentId)
            .find((result) => result.attemptId === descriptor.attemptId);
          if (retained) {
            this.publishCustody(socket);
            this.send(socket, retained);
          }
          return;
        }
        if (
          !previous ||
          !preparation?.directReady ||
          descriptor.environmentId !== this.options.environmentId ||
          descriptor.agentIncarnation !== this.options.agentIncarnation ||
          descriptor.policyDigest !== this.options.policyDigest ||
          descriptor.runtimeDigest !== this.options.runtimeDigest ||
          !this.options.presets.includes(descriptor.preset) ||
          !this.options.capabilities.includes("ready")
        )
          throw new Error("Attempt is not authorized for this ready agent");
        const run = preparation;
        try {
          this.checkAuthorization(run, descriptor);
        } catch {
          this.failPreparation(run, descriptor.attemptId, message.descriptorDigest);
          this.sendPreparationFailure(socket, descriptor.attemptId, message.descriptorDigest);
          return;
        }
        const preparationDeadline = run.deadline;
        let admittedAt = 0;
        try {
          if (
            this.journal.start(
              descriptor,
              this.options.laneLimit,
              () => {
                run.abort.signal.throwIfAborted();
                admittedAt = this.now();
                if (admittedAt >= Math.min(this.authorityEnd(run, descriptor), preparationDeadline))
                  throw new ExecutionAuthorizationExpired("Execution authorization expired");
                return this.projectedWall(admittedAt);
              },
              this.options.agentId,
            ).replayed
          )
            throw new Error("Attempt execution admission is closed");
        } catch (error) {
          if (error instanceof ReviewAgentJournalError && error.code === "capacity") {
            // The immutable snapshot and permit remain with the original owner.
            this.send(socket, {
              version: 1,
              type: "direct_busy",
              attemptId: descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
            });
            return;
          }
          if (!(error instanceof ExecutionAuthorizationExpired)) throw error;
          this.running.set(descriptor.attemptId, run);
          this.failPreparation(run, descriptor.attemptId, message.descriptorDigest);
          this.sendPreparationFailure(socket, descriptor.attemptId, message.descriptorDigest);
          return;
        }
        const executionClock = this.journal.executionClock(descriptor.attemptId, message.descriptorDigest);
        if (!executionClock) throw new Error("Missing durable execution clock");
        // Keep the shorter authorization lease intact. Wall-clock changes and ACK replays
        // cannot extend this monotonic cutoff, including time spent committing the journal.
        // Hold only the bounded soft-deadline decision window until one durable grant lands.
        run.admittedAt = admittedAt;
        run.softDeadline = admittedAt + executionClock.durationMs;
        run.deadline = run.softDeadline + PROGRESS_DECISION_WINDOW_MS;
        // This ACK records execution admission, not the start of a model child.
        // Git heartbeats during preparation must never substitute for it.
        run.executionAdmitted = true;
        delete run.directProgressAt;
        run.directGrantOrigins.clear();
        this.running.set(descriptor.attemptId, run);
        const checkLaunch = () => {
          const now = this.checkAuthorization(run, descriptor);
          if (now >= preparationDeadline) throw new ExecutionAuthorizationExpired("Execution authorization expired");
          return now;
        };
        try {
          checkLaunch();
        } catch {
          this.failPreparation(run, descriptor.attemptId, message.descriptorDigest);
          this.sendPreparationFailure(socket, descriptor.attemptId, message.descriptorDigest);
          return;
        }
        this.send(socket, {
          version: 1,
          type: "start_ack",
          attemptId: descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
          executionClock,
        });
        const retainResult = (result: import("./review-agent-protocol.js").ReviewAgentResult) => {
          const envelope: Extract<ReviewAgentMessage, { type: "result" }> = {
            version: 1,
            type: "result",
            attemptId: descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
            agentIncarnation: descriptor.agentIncarnation,
            result,
            resultDigest: reviewAgentResultDigest(result),
          };
          this.journal.recordResult(envelope);
          return envelope;
        };
        let entryElapsed: number | undefined;
        let exitElapsed: number | undefined;
        run.promise = Promise.resolve()
          .then(async () => {
            try {
              entryElapsed = checkLaunch() - admittedAt;
            } catch (error) {
              this.failPreparation(run, descriptor.attemptId, message.descriptorDigest);
              throw error;
            }
            run.executorEntered = true;
            try {
              return await this.options.execute({
                descriptor,
                signal: run.abort.signal,
                deadlineAt: executionClock.deadlineMs,
                retainResult,
                retainOperatorStopped: (proof) => {
                  if (!(run.abort.signal.reason instanceof OperatorRequeueAbort))
                    throw new Error("No-result completion lacks operator stop authority");
                  this.markDrained(descriptor.attemptId, message.descriptorDigest, proof, true);
                },
                registerProgressCheck: (check) => {
                  if (this.running.get(descriptor.attemptId) !== run || run.abort.signal.aborted) return;
                  run.progressCheck = check;
                  if (check === undefined) run.progressDecision = undefined;
                },
              });
            } finally {
              try {
                exitElapsed = this.now() - admittedAt;
              } catch {
                // Diagnostics cannot affect result settlement or drain.
              }
            }
          })
          .then(async ({ result, drainProof }) => {
            // Also covers injected executors; an early executor commit is an
            // exact idempotent replay, never authority to overwrite its result.
            if (result === null && !(run.abort.signal.reason instanceof OperatorRequeueAbort))
              throw new Error("No-result completion lacks operator stop authority");
            const envelope = result === null ? null : retainResult(result);
            this.markDrained(descriptor.attemptId, message.descriptorDigest, drainProof, result === null);
            // The durable bounded result journal now owns these bytes; the local
            // terminal checkpoint is disposable only after positive process drain.
            await rm(join(this.options.runtimeRoot, "diagnostics", `${descriptor.attemptId}.analysis.json`), {
              force: true,
            });
            this.publishCustody(undefined, true);
            if (envelope) this.broadcast(envelope);
            this.broadcast({
              version: 1,
              type: "cancel_ack",
              attemptId: descriptor.attemptId,
              descriptorDigest: message.descriptorDigest,
              state: "drained",
              ...this.drainEvidence(descriptor.attemptId, message.descriptorDigest),
            });
          })
          .catch(() => {
            if (run.executorEntered) this.journal.markUnresolved(descriptor.attemptId, message.descriptorDigest);
          })
          .finally(() => {
            const entry = this.journal.reconcile([
              { attemptId: descriptor.attemptId, descriptorDigest: message.descriptorDigest },
            ]).attempts[0];
            if (entry?.state === "drained" && entry.resultDigest === null && !entry.admissionReceipt?.closedNoResult)
              this.settledExecutors.add(descriptor.attemptId);
            if (run.executorEntered) {
              this.running.delete(descriptor.attemptId);
              if (entry?.state === "drained") this.discardInBackground(this.journal.get(descriptor.attemptId)!);
            } else this.settlePreparation(descriptor.attemptId, run);
            if (entryElapsed !== undefined && exitElapsed !== undefined) {
              try {
                this.journal.recordExecutorElapsed(
                  descriptor.attemptId,
                  message.descriptorDigest,
                  entryElapsed,
                  exitElapsed,
                );
              } catch {
                // Timing is optional and never participates in admission or settlement.
              }
            }
          });
        return;
      }
      case "status_request": {
        if (!this.options.capabilities.includes("review_progress_extension_v1"))
          throw new Error("Review progress extension is not supported");
        if (message.agentIncarnation !== this.options.agentIncarnation)
          throw new Error("Status request is not addressed to this resident incarnation");
        const attempt = this.exact(message.attemptId, message.descriptorDigest);
        if (attempt.descriptor.agentIncarnation !== this.options.agentIncarnation)
          throw new Error("Status request is not addressed to the original attempt incarnation");
        const run = this.running.get(message.attemptId);
        if (run && !run.abort.signal.aborted && run.executionAdmitted && attempt.state === "running") {
          try {
            this.checkAuthorization(run, attempt.descriptor);
          } catch {
            this.expireExecution(run, message.attemptId, attempt.descriptorDigest);
          }
        }
        let status: ReviewProgressStatus;
        if (attempt.resultDigest !== null || attempt.state === "drained") {
          status = {
            verdict: "terminal",
            producerSeq: 0,
            milestoneSeq: 0,
            milestoneAgeMs: null,
            reason: "terminal_result",
            phase: "terminal",
          };
        } else if (
          run &&
          !run.abort.signal.aborted &&
          run.executionAdmitted &&
          attempt.state === "running" &&
          run.progressCheck
        ) {
          try {
            status = run.progressCheck();
          } catch {
            status = {
              verdict: "unknown",
              producerSeq: 0,
              milestoneSeq: 0,
              milestoneAgeMs: null,
              reason: "unreachable",
              phase: "unknown",
            };
          }
        } else {
          status = {
            verdict: "unknown",
            producerSeq: 0,
            milestoneSeq: 0,
            milestoneAgeMs: null,
            reason: "missing",
            phase: "unknown",
          };
        }
        if (
          status.verdict === "running" &&
          run &&
          !run.abort.signal.aborted &&
          attempt.state === "running" &&
          attempt.resultDigest === null
        )
          run.progressDecision = {
            nonce: message.nonce,
            producerSeq: status.producerSeq,
            milestoneSeq: status.milestoneSeq,
          };
        else if (run) run.progressDecision = undefined;
        this.send(socket, {
          version: 1,
          type: "status_response",
          attemptId: message.attemptId,
          descriptorDigest: message.descriptorDigest,
          agentIncarnation: this.options.agentIncarnation,
          nonce: message.nonce,
          ...status,
        });
        return;
      }
      case "extension_grant": {
        if (!this.options.capabilities.includes("review_progress_extension_v1"))
          throw new Error("Review progress extension is not supported");
        if (message.agentIncarnation !== this.options.agentIncarnation)
          throw new Error("Extension grant is not addressed to this resident incarnation");
        const attempt = this.exact(message.attemptId, message.descriptorDigest);
        if (attempt.descriptor.agentIncarnation !== this.options.agentIncarnation)
          throw new Error("Extension grant is not addressed to the original attempt incarnation");
        const acknowledge = (receipt: {
          readonly agentIncarnation: string;
          readonly nonce: string;
          readonly producerSeq: number;
          readonly milestoneSeq: number;
          readonly grantId: string;
          readonly extensionMs: number;
        }) => {
          this.send(socket, {
            version: 1,
            type: "extension_ack",
            attemptId: message.attemptId,
            descriptorDigest: message.descriptorDigest,
            agentIncarnation: receipt.agentIncarnation,
            nonce: receipt.nonce,
            producerSeq: receipt.producerSeq,
            milestoneSeq: receipt.milestoneSeq,
            grantId: receipt.grantId,
            extensionMs: REVIEW_PROGRESS_EXTENSION_MS,
          });
        };
        // Replaying an already-applied grant after a lost ACK must return the
        // same receipt without re-granting, reviving, or touching a stopped run.
        if (this.journal.extensionGrant(message.attemptId, message.descriptorDigest)) {
          // journal.acknowledgeExtensionGrant validates the exact binding and replays the same receipt.
          const receipt = this.journal.acknowledgeExtensionGrant({ ...message, type: "extension_ack" });
          acknowledge(receipt);
          return;
        }
        const run = this.running.get(message.attemptId);
        if (
          !run ||
          run.abort.signal.aborted ||
          !run.executionAdmitted ||
          attempt.state !== "running" ||
          attempt.resultDigest !== null
        )
          return;
        if (
          !run.progressDecision ||
          run.progressDecision.nonce !== message.nonce ||
          run.progressDecision.producerSeq !== message.producerSeq ||
          run.progressDecision.milestoneSeq !== message.milestoneSeq
        )
          return;
        let now: number;
        try {
          now = this.checkAuthorization(run, attempt.descriptor);
        } catch {
          this.expireExecution(run, message.attemptId, message.descriptorDigest);
          return;
        }
        let terminal = false;
        try {
          terminal = run.progressCheck?.().verdict === "terminal";
        } catch {}
        if (now >= run.deadline || terminal) {
          if (now >= run.deadline) this.expireExecution(run, message.attemptId, message.descriptorDigest);
          return;
        }
        let receipt: ReturnType<ReviewAgentJournal["applyExtensionGrant"]>;
        try {
          receipt = this.journal.applyExtensionGrant(message, this.projectedWall(now));
        } catch (error) {
          if (!(error instanceof ReviewAgentJournalError)) throw error;
          if (error.code === "state" && now >= run.deadline)
            this.expireExecution(run, message.attemptId, message.descriptorDigest);
          return;
        }
        const effective = this.journal.effectiveExecutionClock(message.attemptId, message.descriptorDigest);
        if (!effective) throw new Error("Missing effective execution clock");
        const soft = run.softDeadline ?? run.admittedAt! + (effective.deadlineMs - effective.startedAtMs);
        run.deadline = Math.min(
          run.admittedAt! + (effective.deadlineMs - effective.startedAtMs),
          soft + REVIEW_PROGRESS_EXTENSION_MS,
        );
        run.progressDecision = undefined;
        acknowledge(receipt);
        return;
      }
      case "authorize": {
        const attempt = this.exact(message.attemptId, message.descriptorDigest);
        const run = this.running.get(message.attemptId);
        if (
          message.agentIncarnation !== this.options.agentIncarnation ||
          message.agentIncarnation !== attempt.descriptor.agentIncarnation ||
          message.authorizationMs > REVIEW_AGENT_MAX_AUTHORIZATION_MS
        )
          throw new Error("Obsolete execution authorization");
        // An exact renewal may have crossed cancellation on another lane or
        // attachment. Ignore it without reopening admission or dropping the socket.
        if (!run || run.abort.signal.aborted || (attempt.state !== "running" && attempt.state !== "preparing")) return;
        // Resolve the original sample first. The current and proposed lease
        // must both be live at the same final monotonic instant.
        const origin =
          message.supervisorSequence === undefined ? undefined : run.directGrantOrigins.get(message.supervisorSequence);
        let now: number;
        try {
          now = this.checkAuthorization(run, attempt.descriptor);
        } catch {
          this.failPreparation(run, message.attemptId, message.descriptorDigest);
          return;
        }
        if (attempt.descriptor.sourceIdentity) {
          if (origin === undefined || message.supervisorSequence === undefined) return;
          const until = origin + message.authorizationMs;
          if (until <= now) {
            run.directGrantOrigins.delete(message.supervisorSequence);
            return;
          }
          for (const sequence of run.directGrantOrigins.keys()) {
            if (sequence <= message.supervisorSequence) run.directGrantOrigins.delete(sequence);
          }
          run.authorizedUntil = Math.max(run.authorizedUntil, until);
        } else run.authorizedUntil = now + message.authorizationMs;
        return;
      }
      case "cancel_unknown":
      case "operator_cancel_unknown": {
        if (
          message.type === "operator_cancel_unknown" &&
          !this.options.capabilities.includes("operator-unknown-fence-v1")
        )
          throw new Error("Operator unknown fence is not supported");
        if (
          message.environmentId !== this.options.environmentId ||
          message.agentId !== this.options.agentId ||
          (message.agentIncarnation !== this.options.agentIncarnation && message.type !== "operator_cancel_unknown")
        )
          throw new Error("Cancel-unknown is not addressed to the original resident incarnation");
        const { attemptId, descriptorDigest, environmentId, agentId, agentIncarnation } = message;
        const identity = { attemptId, descriptorDigest, environmentId, agentId, agentIncarnation };
        const drainReceipt =
          message.type === "operator_cancel_unknown"
            ? this.journal.operatorCancelUnknown(
                identity,
                (requireExisting) =>
                  message.agentIncarnation !== this.options.agentIncarnation && !requireExisting
                    ? null
                    : (this.options.operatorCancelUnknown?.(identity, requireExisting) ?? null),
                message.agentIncarnation !== this.options.agentIncarnation,
              )
            : this.journal.cancelUnknown(identity, () => this.options.cancelUnknown?.(identity) ?? null);
        this.send(socket, { version: 1, type: "cancel_unknown_ack", ...identity, drainReceipt });
        return;
      }
      case "cancel": {
        if (message.reason === "operator_requeue" && !this.options.capabilities.includes("operator-requeue-v1"))
          throw new Error("Operator requeue is not supported");
        if (!this.journal.get(message.attemptId)) {
          // A generic cancel cannot prove that an unknown attempt never started.
          this.send(socket, {
            version: 1,
            type: "cancel_ack",
            attemptId: message.attemptId,
            descriptorDigest: message.descriptorDigest,
            state: "unresolved",
          });
          return;
        }
        this.exact(message.attemptId, message.descriptorDigest);
        if (message.reason === "operator_requeue" && this.lanes.has(message.attemptId))
          this.stoppedPendingLanes.add(message.attemptId);
        const attempt =
          message.reason === "operator_requeue"
            ? this.journal.requestOperatorRequeue(message.attemptId, message.descriptorDigest, this.options.agentId)
            : this.journal.cancel(message.attemptId, message.descriptorDigest);
        if (message.reason === "operator_requeue") {
          this.closeRecoveredPreparation(attempt);
          if (
            attempt.state === "drained" &&
            this.journal.isPreparationQueued(message.attemptId, message.descriptorDigest, this.options.agentId)
          ) {
            const { descriptor, descriptorDigest } = attempt;
            const identity = {
              attemptId: descriptor.attemptId,
              descriptorDigest,
              environmentId: descriptor.environmentId,
              agentId: this.options.agentId,
              agentIncarnation: descriptor.agentIncarnation,
            };
            try {
              const receipt = this.options.operatorCancelUnknown?.(identity, true);
              if (
                receipt?.evidence === "not_started" &&
                receipt.attemptId === identity.attemptId &&
                receipt.descriptorDigest === identity.descriptorDigest &&
                receipt.environmentId === identity.environmentId &&
                receipt.agentId === identity.agentId &&
                receipt.agentIncarnation === identity.agentIncarnation
              )
                this.journal.fenceStoppedQueuedAdmission(receipt);
            } catch {
              // Missing or conflicting original native evidence cannot close admission.
            }
          }
          this.journal.closeOperatorNoResult(message.attemptId, message.descriptorDigest, this.options.agentId);
        }
        const cancelledRun = this.running.get(message.attemptId);
        if (cancelledRun) {
          this.clearProgress(cancelledRun);
          cancelledRun.abort.abort(
            message.reason === "operator_requeue"
              ? new OperatorRequeueAbort("Operator requested exact-attempt requeue")
              : new Error("Execution authorization cancelled"),
          );
        }
        this.send(socket, {
          version: 1,
          type: "cancel_ack",
          attemptId: message.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: attempt.state,
          ...this.drainEvidence(message.attemptId, message.descriptorDigest),
        });
        return;
      }
      case "reconcile": {
        const selective = message.terminalUnknown === true;
        if (selective && !this.options.capabilities.includes("terminal-unknown-v1"))
          throw new Error("Terminal unknown is not supported");
        if (selective && message.operatorRequeue && !this.options.capabilities.includes("operator-requeue-v1"))
          throw new Error("Operator requeue is not supported");
        const identities = [...message.attempts];
        if (!selective) {
          const known = new Set(message.attempts.map((item) => item.attemptId));
          for (const attempt of this.journal.list(this.options.environmentId))
            if (attempt.state !== "drained" && !known.has(attempt.descriptor.attemptId)) {
              this.journal.cancel(attempt.descriptor.attemptId, attempt.descriptorDigest);
              this.running.get(attempt.descriptor.attemptId)?.abort.abort(new Error("Unknown controller attempt"));
              identities.push({ attemptId: attempt.descriptor.attemptId, descriptorDigest: attempt.descriptorDigest });
            }
        }
        if (identities.length > 256) throw new Error("Reconciliation snapshot exceeds bound");
        // Recover only already-tagged native fences for requested identities. The
        // recovery callback cannot create or relabel an old-incarnation fence.
        if (!selective && message.operatorRequeue && this.options.capabilities.includes("operator-unknown-fence-v1")) {
          for (const identity of message.attempts) {
            if (this.journal.get(identity.attemptId)) continue;
            const receipt = this.options.recoverOperatorUnknown?.(
              identity.attemptId,
              identity.descriptorDigest,
              this.options.environmentId,
            );
            if (
              receipt &&
              receipt.agentId === this.options.agentId &&
              receipt.environmentId === this.options.environmentId &&
              receipt.attemptId === identity.attemptId &&
              receipt.descriptorDigest === identity.descriptorDigest &&
              receipt.evidence === "not_started"
            ) {
              const { evidence: _evidence, ...owner } = receipt;
              this.journal.recoverOperatorUnknown(
                owner,
                () =>
                  this.options.recoverOperatorUnknown?.(
                    identity.attemptId,
                    identity.descriptorDigest,
                    this.options.environmentId,
                  ) ?? null,
              );
            }
          }
        }
        const terminalUnknown = new Set<string>();
        if (message.terminalUnknown) {
          for (const identity of message.attempts) {
            const attempt = this.journal.get(identity.attemptId);
            if (
              !attempt ||
              attempt.descriptorDigest !== identity.descriptorDigest ||
              attempt.descriptor.environmentId !== this.options.environmentId ||
              this.running.has(identity.attemptId)
            )
              continue;
            let safe =
              this.journal.hasTerminalUnknownFence(identity.attemptId, identity.descriptorDigest) ||
              this.settledExecutors.has(identity.attemptId);
            if (!safe && attempt.descriptor.agentIncarnation !== this.options.agentIncarnation) {
              // listen() is entered only under the caller's singleton native ownership.
              // A recovered native receipt must independently match the original drain.
              const original = this.journal.reconcile([identity]).attempts[0]?.drainReceipt;
              const recovered = this.options.recoverDrainProof?.(attempt);
              safe =
                !!original &&
                !!recovered &&
                original.evidence === "supervisor_drained" &&
                original.attemptId === recovered.attemptId &&
                original.descriptorDigest === recovered.descriptorDigest &&
                original.environmentId === recovered.environmentId &&
                original.agentId === recovered.agentId &&
                original.agentIncarnation === recovered.agentIncarnation &&
                original.evidence === recovered.evidence;
            }
            if (
              safe &&
              this.journal.fenceTerminalUnknown(identity.attemptId, identity.descriptorDigest, this.options.agentId)
            ) {
              terminalUnknown.add(identity.attemptId);
              this.settledExecutors.delete(identity.attemptId);
            }
          }
        }
        // A durable negative receipt can settle directly from reconcile_ack,
        // before result replay. Send custody first so the controller can persist it.
        if (!selective) this.publishCustody(socket);
        const reconciled = this.journal.reconcile(identities);
        const snapshot = {
          ...reconciled,
          attempts: reconciled.attempts.map((entry) =>
            terminalUnknown.has(entry.attemptId) ? { ...entry, terminalUnknown: true as const } : entry,
          ),
        };
        if (!selective && message.operatorRequeue && !this.options.capabilities.includes("operator-requeue-v1"))
          throw new Error("Operator requeue is not supported");
        const compatible = message.operatorRequeue
          ? snapshot
          : {
              ...snapshot,
              attempts: snapshot.attempts.map((entry) =>
                entry.admissionReceipt?.decision === "admitted" && entry.admissionReceipt.closedNoResult
                  ? { ...entry, admissionReceipt: { ...entry.admissionReceipt, closedNoResult: false } }
                  : entry,
              ),
            };
        this.send(
          socket,
          message.admissionFence === true && this.options.capabilities.includes("admission-fence-v1")
            ? compatible
            : {
                ...compatible,
                attempts: compatible.attempts.map(({ admissionReceipt: _receipt, ...entry }) => entry),
              },
        );
        if (!selective)
          for (const result of this.journal.pendingResults(this.options.environmentId)) this.send(socket, result);
        return;
      }
      case "worktree_release": {
        const attempt = this.exact(message.attemptId, message.descriptorDigest);
        const release = this.custody.release(message, attempt);
        const cleanup = release.then(
          () => {},
          () => {},
        );
        this.cleanups.add(cleanup);
        try {
          this.send(socket, await release);
        } finally {
          this.cleanups.delete(cleanup);
        }
        return;
      }
      case "result_ack": {
        const attempt = this.exact(message.attemptId, message.descriptorDigest);
        // Keep custody policy and successful-result identity independently of the
        // result spool: an ACK may clear those bytes before release or reconnect.
        this.custody.getCustody(attempt);
        this.journal.acknowledgeResult(message.attemptId, message.descriptorDigest, message.resultDigest);
        // ACK is not drain proof and never authorizes checkout/evidence deletion.
        return;
      }
      default:
        throw new Error("Message is not an agent command");
    }
  }
  private async discardPreparation(attempt: ReviewAgentAttempt): Promise<void> {
    await this.options.discardPreparedSource?.(attempt.descriptor);
  }
  private finalizeRecoveredDiagnostic(attemptId: string, descriptorDigest: string): void {
    try {
      const attempt = this.journal.get(attemptId);
      if (!attempt || attempt.descriptorDigest !== descriptorDigest || attempt.state !== "drained") return;
      const { descriptor } = attempt;
      if (
        descriptor.attemptId !== attemptId ||
        descriptor.environmentId !== this.options.environmentId ||
        descriptor.agentIncarnation === this.options.agentIncarnation ||
        reviewAttemptDescriptorDigest(descriptor) !== attempt.descriptorDigest
      )
        return;
      const original = this.journal.reconcile([{ attemptId, descriptorDigest }]).attempts[0]?.drainReceipt;
      if (
        !original ||
        original.evidence !== "supervisor_drained" ||
        original.attemptId !== attemptId ||
        original.descriptorDigest !== descriptorDigest ||
        original.environmentId !== this.options.environmentId ||
        original.agentId !== this.options.agentId ||
        original.agentIncarnation !== descriptor.agentIncarnation
      )
        return;
      const recovered = this.options.recoverDrainProof?.(attempt);
      if (
        !recovered ||
        recovered.evidence !== "supervisor_drained" ||
        recovered.evidence !== original.evidence ||
        recovered.attemptId !== original.attemptId ||
        recovered.descriptorDigest !== original.descriptorDigest ||
        recovered.environmentId !== original.environmentId ||
        recovered.agentId !== original.agentId ||
        recovered.agentIncarnation !== original.agentIncarnation
      )
        return;
      this.custody.finalizeRecoveredDiagnostics(attempt);
    } catch {
      // A conflicting or damaged diagnostic/custody record is retained; other attempts stay independent.
    }
  }
  private discardInBackground(attempt: ReviewAgentAttempt): void {
    // With a checkout, its release deletes the source copy too. It must never run beside this.
    const cleanup = (async () => {
      if (this.custody.getCustody(attempt) === null) await this.discardPreparation(attempt);
    })()
      .catch(() => {})
      .finally(() => this.cleanups.delete(cleanup));
    this.cleanups.add(cleanup);
  }
  private publishCustody(socket?: Socket, activeOnly = false): void {
    const attempts = activeOnly
      ? [...this.running.keys()].map((attemptId) => this.journal.get(attemptId)!).filter(Boolean)
      : this.journal.list(this.options.environmentId);
    for (const attempt of attempts) {
      const custody = this.custody.getCustody(attempt);
      if (!custody) continue;
      const key = `${custody.markerDigest}:${custody.drained}:${custody.custodyDisposition ?? ""}:${custody.resultDigest ?? ""}`;
      if (socket) this.send(socket, custody);
      else if (this.reportedCustody.get(custody.attemptId) !== key) {
        this.reportedCustody.set(custody.attemptId, key);
        this.broadcast(custody);
      }
    }
  }
  tick(): void {
    this.reapIdleAttachments();
    this.publishCustody(undefined, true);
    for (const [attemptId, run] of this.running) {
      const attempt = this.journal.get(attemptId)!;
      if (attempt.state === "drained") continue;
      const remaining = Math.max(0, Math.ceil(this.authorityEnd(run, attempt.descriptor) - this.now()));
      if (!run.abort.signal.aborted && (remaining === 0 || this.now() >= run.deadline)) {
        this.expireExecution(run, attemptId, attempt.descriptorDigest);
      }
      this.settlePreparation(attemptId, run);
      if (run.abort.signal.aborted || (attempt.state !== "preparing" && attempt.state !== "running")) continue;
      const directPreparation = attempt.descriptor.sourceIdentity && attempt.state === "preparing";
      if (
        directPreparation
          ? run.directProgressAt !== undefined
          : this.options.supervisorAlive?.(attemptId, attempt.descriptorDigest, this.options.agentIncarnation) === true
      ) {
        const heartbeat: Extract<ReviewAgentMessage, { type: "heartbeat" }> = {
          version: 1,
          type: "heartbeat",
          attemptId,
          descriptorDigest: attempt.descriptorDigest,
          agentIncarnation: this.options.agentIncarnation,
          supervisorSequence: ++run.sequence,
          authorizationRemainingMs: remaining,
        };
        const sampledAt = directPreparation ? run.directProgressAt! : this.now();
        this.journal.heartbeat(heartbeat);
        if (attempt.descriptor.sourceIdentity) {
          run.directGrantOrigins.set(heartbeat.supervisorSequence, sampledAt);
          if (run.directGrantOrigins.size > 300)
            run.directGrantOrigins.delete(run.directGrantOrigins.keys().next().value!);
          delete run.directProgressAt;
        }
        this.broadcast(heartbeat);
      }
    }
  }
  private reapIdleAttachments(): void {
    const now = this.now();
    for (const socket of this.sockets) {
      const lastActivity = this.attachmentActivity.get(socket);
      if (lastActivity !== undefined && now - lastActivity >= ATTACHMENT_IDLE_TIMEOUT_MS) socket.destroy();
    }
  }
  private closeRecoveredPreparation(attempt: ReviewAgentAttempt): boolean {
    if (!this.options.fenceRecoveredPreparation) return false;
    try {
      return this.journal.closeRecoveredPreparation(
        attempt.descriptor.attemptId,
        attempt.descriptorDigest,
        this.options.agentId,
        this.options.agentIncarnation,
        this.options.fenceRecoveredPreparation,
      );
    } catch {
      // Missing or conflicting original custody leaves the attempt unresolved.
      return false;
    }
  }
  private settlePreparation(attemptId: string, run: Running): void {
    if (!run.abort.signal.aborted || run.executorEntered || this.lanes.has(attemptId)) return;
    const attempt = this.journal.get(attemptId)!;
    let proof: ReviewAgentDrainReceipt | null | undefined;
    try {
      // The journal decision and native launch fence are separate durable commits.
      // Never turn a generic recovered drain into no-start authority.
      const fenced = this.journal.fenceAdmission(attemptId, attempt.descriptorDigest, this.options.agentId);
      let nativeFenced = false;
      if (!run.executionAdmitted && !run.enteredPreparation && this.options.cancelUnknown) {
        proof = this.fenceQueuedPreparation(attempt);
        nativeFenced = true;
      } else if (this.options.fenceNoStart) {
        proof = this.options.fenceNoStart(attempt);
        nativeFenced = true;
      } else proof = this.options.recoverDrainProof?.(attempt);
      if (!proof || proof.agentId !== this.options.agentId) return;
      this.recordRecoveredDrain(attempt, proof, fenced && nativeFenced);
    } catch {
      // Failure to persist the fence or drain receipt leaves the reservation in custody.
      return;
    }
    this.running.delete(attemptId);
    this.discardInBackground(attempt);
    this.broadcast({
      version: 1,
      type: "cancel_ack",
      attemptId,
      descriptorDigest: attempt.descriptorDigest,
      state: "drained",
      ...this.drainEvidence(attemptId, attempt.descriptorDigest),
    });
  }
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closing = true;
      this.closePromise = this.shutdown();
    }
    return this.closePromise;
  }
  private async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const [attemptId, run] of this.running) {
      const attempt = this.journal.get(attemptId)!;
      this.journal.cancel(attemptId, attempt.descriptorDigest);
      run.abort.abort(new Error("Resident shutdown"));
    }
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => {
      if (this.server) this.server.close(() => resolve());
      else resolve();
    });
    // Await whole lanes, including preparation cleanup.
    await Promise.allSettled(this.lanes.values());
    await Promise.all(this.handlers);
    await Promise.all([...this.running.values()].map((run) => run.promise));
    for (const [attemptId, run] of this.running) this.settlePreparation(attemptId, run);
    await Promise.all(this.cleanups);
    this.custody?.close();
    this.journal?.close();
  }
}
