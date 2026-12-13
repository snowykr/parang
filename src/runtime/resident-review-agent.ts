import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, type FileHandle, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import type { AgentReviewExecutor } from "./agent-review-execution.js";
import { AgentWorktreeCustody } from "./agent-worktree-custody.js";
import { hostPreparationPermitPath } from "./compute-wsl.js";
import {
  ExecutionAuthorizationExpired,
  HostPreparationPermits,
  OperatorRequeueAbort,
  type ReviewAgentAttempt,
  type ReviewAgentDrainProof,
  ReviewAgentJournal,
  ReviewAgentJournalError,
  type ReviewAgentPreparationFailure,
} from "./review-agent-journal.js";
import {
  DIRECT_HOST_PREPARATIONS,
  DIRECT_PREPARATION_DRAIN_MARGIN_MS,
  encodeReviewAgentFrame,
  parseReviewAgentMessage,
  REVIEW_AGENT_MAX_AUTHORIZATION_MS,
  REVIEW_AGENT_MAX_PREPARATION_MS,
  REVIEW_AGENT_MAX_SOURCE_BYTES,
  type ReviewAgentCancelUnknownIdentity,
  type ReviewAgentDrainReceipt,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
  type ReviewAttemptDescriptor,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
} from "./review-agent-protocol.js";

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
    join(path, "transfers"),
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
interface Transfer {
  socket: Socket;
  descriptorDigest: string;
  bytes: number;
  sha256: string;
  offset: number;
  verifying: boolean;
  file: FileHandle;
  hash: ReturnType<typeof createHash>;
}
interface Running {
  abort: AbortController;
  authorizedUntil: number;
  deadline: number;
  sequence: number;
  directProgressAt?: number;
  directGrantOrigins: Map<number, number>;
  executionAdmitted: boolean;
  executorEntered: boolean;
  inventory?: readonly string[];
  directReady?: boolean;
  enteredPreparation: boolean;
  promise: Promise<void>;
}
export interface ResidentReviewAgentOptions {
  runtimeRoot: string;
  hostPermitPath?: string;
  workspaceRoot?: string;
  cacheRoot?: string;
  environmentId: string;
  agentId: string;
  agentIncarnation: string;
  runtimeVersion: string;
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
  sourceInventory?: (
    descriptor: import("./review-agent-protocol.js").ReviewAttemptDescriptor,
    signal: AbortSignal,
  ) => Promise<readonly string[]>;
  prepareSource?: (
    descriptor: import("./review-agent-protocol.js").ReviewAttemptDescriptor,
    bundlePath: string,
    signal: AbortSignal,
  ) => Promise<void>;
  supervisorAlive?: (attemptId: string, descriptorDigest: string, agentIncarnation: string) => boolean;
  recoverDrainProof?: (attempt: ReviewAgentAttempt) => ReviewAgentDrainReceipt | null;
  /** Replays an exact durable native launch fence, not merely physical drain. */
  recoverNoStartFence?: (attempt: ReviewAgentAttempt) => ReviewAgentDrainReceipt | null;
  /** Fence a prior incarnation using its exact positive native execution ledger. */
  fenceRecoveredPreparation?: (
    attempt: ReviewAgentAttempt,
    currentIncarnation: string,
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
  private permits?: HostPreparationPermits;
  private readonly settledExecutors = new Set<string>();
  private server: Server | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly transfers = new Map<string, Transfer>();
  private readonly sources = new Map<
    string,
    { descriptorDigest: string; sha256: string; path: string; bytes: number }
  >();
  // Includes incomplete and recovered files, not just verified in-memory sources.
  // The filesystem is the durable ledger; remove accounting only after unlink succeeds.
  private readonly sourceSpool = new Map<string, number>();
  private readonly reclaimingSources = new Set<string>();
  private readonly running = new Map<string, Running>();
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly stoppedPendingLanes = new Set<string>();
  private readonly preparationWaiters = new Set<() => void>();
  private activePreparations = 0;
  private pendingLaneCommands = 0;
  private readonly coldRetried = new Set<string>();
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
    const permitPath =
      this.options.prepareDirectSource && this.options.capabilities.includes("direct-source-v1")
        ? this.options.hostPermitPath === undefined
          ? await hostPreparationPermitPath()
          : { path: this.options.hostPermitPath }
        : undefined;
    this.journal = new ReviewAgentJournal(join(this.options.runtimeRoot, "attempts.sqlite"));
    this.custody = new AgentWorktreeCustody({
      runtimeRoot: this.options.runtimeRoot,
      ...(this.options.workspaceRoot === undefined ? {} : { workspaceRoot: this.options.workspaceRoot }),
      environmentId: this.options.environmentId,
      agentIncarnation: this.options.agentIncarnation,
    });
    for (const attempt of this.journal.list()) {
      const { attemptId } = attempt.descriptor;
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
    for (const name of await readdir(join(this.options.runtimeRoot, "transfers"))) {
      const metadata = await lstat(join(this.options.runtimeRoot, "transfers", name));
      if (
        !name.endsWith(".bundle") ||
        !metadata.isFile() ||
        metadata.isSymbolicLink() ||
        metadata.nlink !== 1 ||
        metadata.uid !== process.getuid?.() ||
        (metadata.mode & 0o077) !== 0
      )
        throw new Error("Unsafe retained source spool entry");
      this.sourceSpool.set(name.slice(0, -".bundle".length), metadata.size);
    }
    // Recovery receipts may prove drain, but neither restart nor ACK alone does.
    for (const attempt of this.journal.list()) {
      if (attempt.descriptor.sourceIdentity && attempt.state === "drained" && attempt.resultDigest === null) {
        const receipt = this.journal.reconcile([
          { attemptId: attempt.descriptor.attemptId, descriptorDigest: attempt.descriptorDigest },
        ]).attempts[0]?.admissionReceipt;
        if (receipt?.decision === "never_admit" && receipt.closedNoResult && receipt.agentId === this.options.agentId)
          await this.discardPreparation(attempt).catch(() => {});
      } else await this.reclaimSource(attempt).catch(() => {});
    }
    if (permitPath !== undefined) {
      this.permits = new HostPreparationPermits(
        permitPath.path,
        this.options.runtimeRoot,
        this.options.agentId,
        permitPath.pin,
      );
      this.permits.reconcile(this.journal);
    }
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
    const {
      environmentId,
      agentId,
      agentIncarnation,
      runtimeVersion,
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
      capabilities,
      ...(capabilities.includes("execution-clock-v1") ? { clockSampleMs: this.projectedWall() } : {}),
    });
    const decoder = new ReviewAgentFrameDecoder();
    let pending = 0;
    socket.on("data", (bytes) => {
      try {
        for (const message of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
          switch (message.type) {
            case "direct_prepare":
            case "direct_start":
            case "source_inventory":
            case "source_begin":
            case "source_chunk":
            case "source_end":
            case "start": {
              if (pending >= 64 || this.pendingLaneCommands >= 256) throw new Error("Agent input backlog exceeded");
              pending++;
              this.pendingLaneCommands++;
              const attemptId = "descriptor" in message ? message.descriptor.attemptId : message.attemptId;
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
  private async runPreparation<T>(
    run: Running,
    attempt: ReviewAgentAttempt,
    action: (signal: AbortSignal) => Promise<T>,
    onFailure: () => void,
  ): Promise<T> {
    const signal = run.abort.signal;
    // Limit expensive Git import and inventory work independently of review lanes.
    const preparationLimit = attempt.descriptor.sourceIdentity ? DIRECT_HOST_PREPARATIONS : 2;
    while (this.activePreparations >= preparationLimit) {
      signal.throwIfAborted();
      await new Promise<void>((resolve) => {
        const ready = () => {
          this.preparationWaiters.delete(ready);
          signal.removeEventListener("abort", ready);
          resolve();
        };
        this.preparationWaiters.add(ready);
        signal.addEventListener("abort", ready, { once: true });
      });
    }
    this.checkAuthorization(run);
    if (!run.enteredPreparation) {
      this.journal.enterPreparation(attempt.descriptor.attemptId, attempt.descriptorDigest, this.options.agentId);
      run.enteredPreparation = true;
    }
    this.activePreparations++;
    try {
      let result: T;
      try {
        result = await action(signal);
      } catch (error) {
        if (!signal.aborted) onFailure();
        throw error;
      }
      this.checkAuthorization(run);
      return result;
    } finally {
      this.activePreparations--;
      // Waking all admitted waiters avoids losing a permit to an aborted waiter.
      for (const ready of this.preparationWaiters) ready();
    }
  }
  private checkAuthorization(run: Running): number {
    run.abort.signal.throwIfAborted();
    const now = this.now();
    if (now >= Math.min(run.authorizedUntil, run.deadline))
      throw new ExecutionAuthorizationExpired("Execution authorization expired");
    return now;
  }
  private recordPreparationFailure(
    attemptId: string,
    descriptorDigest: string,
    failure: ReviewAgentPreparationFailure,
  ): void {
    try {
      this.journal.recordPreparationFailure(attemptId, descriptorDigest, failure);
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
  private failPreparation(run: Running, attemptId: string, descriptorDigest: string): void {
    this.journal.cancel(attemptId, descriptorDigest);
    run.abort.abort(new Error("Source preparation ended"));
  }
  private async handle(socket: Socket, message: ReviewAgentMessage): Promise<void> {
    parseReviewAgentMessage(message);
    switch (message.type) {
      case "direct_prepare":
      case "source_inventory": {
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
        const direct = message.type === "direct_prepare";
        const prepareDirect = this.options.prepareDirectSource;
        if (
          direct
            ? !prepareDirect ||
              !this.options.capabilities.includes("direct-source-v1") ||
              this.sourceSpool.has(descriptor.attemptId) ||
              this.transfers.has(descriptor.attemptId) ||
              this.sources.has(descriptor.attemptId)
            : !this.options.sourceInventory || !this.options.prepareSource
        )
          throw new Error("Verified source preparation is unavailable");
        const { attemptId } = descriptor;
        const { descriptorDigest } = message;
        const inventory = this.options.sourceInventory;
        let admitted: ReturnType<ReviewAgentJournal["prepare"]>;
        try {
          admitted = this.journal.prepare(descriptor, this.options.laneLimit, this.options.agentId);
        } catch (error) {
          if (
            !direct ||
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
        if (direct && prepareDirect) {
          if (run.executionAdmitted || admitted.attempt.state !== "preparing") {
            this.sendPreparationFailure(socket, attemptId, descriptorDigest);
            return;
          }
          try {
            if (!this.permits?.acquire(admitted.attempt)) {
              this.send(socket, { version: 1, type: "direct_busy", attemptId, descriptorDigest });
              return;
            }
            if (!run.directReady)
              await this.runPreparation(
                run,
                admitted.attempt,
                (signal) =>
                  prepareDirect(descriptor, signal, () => {
                    if (!signal.aborted && !run.executionAdmitted) run.directProgressAt = this.now();
                  }),
                () =>
                  this.recordPreparationFailure(attemptId, descriptorDigest, {
                    stage: "source_import",
                    category: "operation_failed",
                  }),
              );
            this.checkAuthorization(run);
            run.directReady = true;
          } catch {
            this.failPreparation(run, attemptId, descriptorDigest);
            this.sendPreparationFailure(socket, attemptId, descriptorDigest);
            return;
          }
          this.send(socket, { version: 1, type: "direct_ready", attemptId, descriptorDigest });
          return;
        }
        if (!inventory) throw new Error("Missing source inventory");
        const source = this.sources.get(attemptId);
        try {
          if (!run.inventory && !source)
            run.inventory = await this.runPreparation(
              run,
              admitted.attempt,
              (signal) => inventory(descriptor, signal),
              () => {
                this.recordPreparationFailure(attemptId, descriptorDigest, {
                  stage: "source_inventory",
                  category: "operation_failed",
                });
              },
            );
          this.checkAuthorization(run);
        } catch {
          this.failPreparation(run, attemptId, descriptorDigest);
          this.sendPreparationFailure(socket, attemptId, descriptorDigest);
          return;
        }
        this.send(socket, {
          version: 1,
          type: "source_inventory_ack",
          attemptId,
          descriptorDigest,
          prerequisiteShas: this.coldRetried.has(attemptId) ? [] : (run.inventory ?? []),
          preparedSha256: source?.sha256 ?? null,
        });
        return;
      }
      case "source_begin": {
        if (this.reclaimingSources.has(message.attemptId)) throw new Error("Source cleanup is in progress");
        const run = this.running.get(message.attemptId);
        const attempt = this.journal.get(message.attemptId);
        if (attempt?.descriptor.sourceIdentity) throw new Error("Direct source rejects bundle transfer");
        const inCustody =
          run?.executionAdmitted ||
          run?.abort.signal.aborted ||
          (attempt && attempt.state !== "preparing" && attempt.state !== "drained");
        if (this.options.prepareSource && (!attempt || attempt.descriptorDigest !== message.descriptorDigest))
          throw new Error("Missing source preparation authority");
        if (this.options.prepareSource && (!run || run.abort.signal.aborted)) return;
        const existing = this.sources.get(message.attemptId);
        if (existing) {
          if (existing.descriptorDigest !== message.descriptorDigest) throw new Error("Conflicting source replay");
          if (existing.sha256 === message.sha256 && existing.bytes === message.bytes) return;
          if (inCustody) throw new Error("Source remains in execution custody");
          // Git may emit different pack bytes for identical immutable evidence. The
          // prepared graph remains pinned; only the transport spool is replaced.
          await this.removeSource(message.attemptId);
        }
        const current = this.transfers.get(message.attemptId);
        if (current) {
          if (current.verifying || inCustody) throw new Error("Source remains in execution custody");
          if (current.descriptorDigest !== message.descriptorDigest) throw new Error("Conflicting source transfer");
          // A reconnect can restart a partial upload. The admitted graph is
          // immutable even when Git emits different bytes for its new pack.
          await this.removeTransfer(message.attemptId, message.descriptorDigest);
        }
        if (this.sourceSpool.has(message.attemptId)) throw new Error("Source retained pending drain and cleanup");
        const bytes = [...this.sourceSpool.values()].reduce((n, size) => n + size, 0);
        if (this.sourceSpool.size >= 32 || bytes + message.bytes > REVIEW_AGENT_MAX_SOURCE_BYTES) {
          if (!run || !attempt) throw new Error("Source spool full");
          this.failPreparation(run, message.attemptId, message.descriptorDigest);
          this.sendPreparationFailure(socket, message.attemptId, message.descriptorDigest);
          return;
        }
        // Reserve before yielding so concurrent attachments cannot overcommit the spool.
        this.sourceSpool.set(message.attemptId, message.bytes);
        try {
          const file = await open(
            join(this.options.runtimeRoot, "transfers", `${message.attemptId}.bundle`),
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
          );
          this.transfers.set(message.attemptId, {
            ...message,
            socket,
            offset: 0,
            verifying: false,
            file,
            hash: createHash("sha256"),
          });
        } catch (error) {
          this.sourceSpool.delete(message.attemptId);
          this.recordPreparationFailure(message.attemptId, message.descriptorDigest, {
            stage: "source_transfer",
            category: "io_failed",
          });
          // A failed exclusive open may indicate an unowned existing path. Do
          // not treat that ambiguity as an isolated, safely reclaimed spool.
          throw error;
        }
        return;
      }
      case "source_chunk": {
        if (this.sources.get(message.attemptId)?.descriptorDigest === message.descriptorDigest) return;
        const attempt = this.journal.get(message.attemptId);
        if (
          this.options.prepareSource &&
          attempt?.descriptorDigest === message.descriptorDigest &&
          (attempt.state === "cancelling" || attempt.state === "drained")
        )
          return;
        const transfer = this.transfers.get(message.attemptId);
        if (transfer?.descriptorDigest === message.descriptorDigest && transfer.socket !== socket) return;
        if (
          !transfer ||
          transfer.verifying ||
          transfer.descriptorDigest !== message.descriptorDigest ||
          transfer.offset !== message.offset
        )
          throw new Error("Source identity or offset mismatch");
        const bytes = Buffer.from(message.dataBase64, "base64");
        if (transfer.offset + bytes.length > transfer.bytes) throw new Error("Source length exceeded");
        try {
          await transfer.file.writeFile(bytes);
        } catch (error) {
          this.recordPreparationFailure(message.attemptId, message.descriptorDigest, {
            stage: "source_transfer",
            category: "io_failed",
          });
          const run = this.running.get(message.attemptId);
          if (!run || !attempt) throw error;
          this.failPreparation(run, message.attemptId, message.descriptorDigest);
          this.sendPreparationFailure(socket, message.attemptId, message.descriptorDigest);
          return;
        }
        transfer.hash.update(bytes);
        transfer.offset += bytes.length;
        return;
      }
      case "source_end": {
        const { attemptId, descriptorDigest } = message;
        const prepare = this.options.prepareSource;
        const attempt = prepare ? this.exact(attemptId, descriptorDigest) : undefined;
        if (attempt?.state === "cancelling" || attempt?.state === "drained") return;
        const run = this.running.get(attemptId);
        if (prepare && (!run || run.abort.signal.aborted)) {
          this.sendPreparationFailure(socket, attemptId, descriptorDigest);
          return;
        }
        if (this.reclaimingSources.has(attemptId)) throw new Error("Source cleanup is in progress");
        const existing = this.sources.get(attemptId);
        if (existing) {
          if (existing.descriptorDigest !== descriptorDigest) throw new Error("Source identity mismatch");
          this.send(socket, { ...message, type: "source_ack", sha256: existing.sha256 });
          return;
        }
        const transfer = this.transfers.get(attemptId);
        if (transfer?.descriptorDigest === descriptorDigest && transfer.socket !== socket) return;
        if (!transfer && this.coldRetried.has(attemptId)) {
          this.send(socket, { ...message, type: "source_retry", reason: "cold_required" });
          return;
        }
        if (
          !transfer ||
          transfer.verifying ||
          transfer.descriptorDigest !== message.descriptorDigest ||
          transfer.offset !== transfer.bytes ||
          transfer.hash.digest("hex") !== transfer.sha256
        )
          throw new Error("Source verification failed");
        transfer.verifying = true;
        const path = join(this.options.runtimeRoot, "transfers", `${attemptId}.bundle`);
        let importFailed = false;
        try {
          try {
            await transfer.file.sync();
            await transfer.file.close();
          } catch (error) {
            this.recordPreparationFailure(attemptId, descriptorDigest, {
              stage: "source_transfer",
              category: "io_failed",
            });
            throw error;
          }
          if (prepare && attempt && run) {
            if (run.executionAdmitted) throw new Error("Missing source preparation authority");
            await this.runPreparation(
              run,
              attempt,
              (signal) => prepare(attempt.descriptor, path, signal),
              () => {
                importFailed = true;
              },
            );
          }
        } catch (error) {
          if (!attempt || !run) throw error;
          const coldRequired = error instanceof Error && error.name === "ComputeSourceColdRequiredError";
          const coldRetried = this.coldRetried.has(attemptId);
          if (coldRequired && !coldRetried && !run.abort.signal.aborted && this.options.recoverDrainProof?.(attempt)) {
            await this.removeTransfer(attemptId, descriptorDigest);
            this.coldRetried.add(attemptId);
            this.send(socket, { ...message, type: "source_retry", reason: "cold_required" });
            return;
          }
          if (importFailed) {
            this.recordPreparationFailure(attemptId, descriptorDigest, {
              stage: "source_import",
              category: coldRequired && coldRetried ? "cold_retry_exhausted" : "operation_failed",
            });
          }
          this.failPreparation(run, attemptId, descriptorDigest);
          this.sendPreparationFailure(socket, attemptId, descriptorDigest);
          return;
        }
        this.transfers.delete(attemptId);
        this.sources.set(attemptId, { descriptorDigest, sha256: transfer.sha256, bytes: transfer.bytes, path });
        this.send(socket, { ...message, type: "source_ack", sha256: transfer.sha256 });
        return;
      }
      case "direct_start":
      case "start": {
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
        const source = this.sources.get(descriptor.attemptId);
        if (
          (message.type === "direct_start"
            ? !previous ||
              !preparation?.directReady ||
              !this.options.capabilities.includes("direct-source-v1") ||
              !!source
            : source?.descriptorDigest !== message.descriptorDigest) ||
          this.reclaimingSources.has(descriptor.attemptId) ||
          descriptor.environmentId !== this.options.environmentId ||
          descriptor.agentIncarnation !== this.options.agentIncarnation ||
          descriptor.policyDigest !== this.options.policyDigest ||
          descriptor.runtimeDigest !== this.options.runtimeDigest ||
          !this.options.presets.includes(descriptor.preset) ||
          !this.options.capabilities.includes("ready")
        )
          throw new Error("Attempt is not authorized for this ready agent");
        const run = preparation ?? this.newRun(descriptor);
        if (!previous) this.journal.prepare(descriptor, this.options.laneLimit, this.options.agentId);
        this.running.set(descriptor.attemptId, run);
        try {
          this.checkAuthorization(run);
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
                if (admittedAt >= Math.min(run.authorizedUntil, preparationDeadline))
                  throw new ExecutionAuthorizationExpired("Execution authorization expired");
                return this.projectedWall(admittedAt);
              },
              this.options.agentId,
            ).replayed
          )
            throw new Error("Attempt execution admission is closed");
        } catch (error) {
          if (
            message.type === "direct_start" &&
            error instanceof ReviewAgentJournalError &&
            error.code === "capacity"
          ) {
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
        run.deadline = admittedAt + executionClock.durationMs;
        // This ACK records execution admission, not the start of a model child.
        // Git heartbeats during preparation must never substitute for it.
        run.executionAdmitted = true;
        // An unavailable permit database can only delay capacity recovery.
        if (descriptor.sourceIdentity) this.releaseSettledPermits();
        delete run.directProgressAt;
        run.directGrantOrigins.clear();
        this.running.set(descriptor.attemptId, run);
        const checkLaunch = () => {
          const now = this.checkAuthorization(run);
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
                ...(source ? { bundlePath: source.path } : {}),
                signal: run.abort.signal,
                retainResult,
                retainOperatorStopped: (proof) => {
                  if (!(run.abort.signal.reason instanceof OperatorRequeueAbort))
                    throw new Error("No-result completion lacks operator stop authority");
                  this.markDrained(descriptor.attemptId, message.descriptorDigest, proof, true);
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
            if (run.executorEntered) this.running.delete(descriptor.attemptId);
            else this.settlePreparation(descriptor.attemptId, run);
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
          now = this.checkAuthorization(run);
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
        this.running
          .get(message.attemptId)
          ?.abort.abort(
            message.reason === "operator_requeue"
              ? new OperatorRequeueAbort("Operator requested exact-attempt requeue")
              : new Error("Execution authorization cancelled"),
          );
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
        await this.reclaimSource(this.exact(message.attemptId, message.descriptorDigest));
        return;
      }
      default:
        throw new Error("Message is not an agent command");
    }
  }
  private async removeTransfer(attemptId: string, descriptorDigest: string): Promise<void> {
    try {
      await this.removeSource(attemptId);
    } catch (error) {
      this.recordPreparationFailure(attemptId, descriptorDigest, { stage: "source_transfer", category: "io_failed" });
      throw error;
    }
  }
  private async removeSource(attemptId: string): Promise<void> {
    if (this.reclaimingSources.has(attemptId)) throw new Error("Source cleanup is in progress");
    this.reclaimingSources.add(attemptId);
    try {
      await this.transfers.get(attemptId)?.file.close();
      await rm(join(this.options.runtimeRoot, "transfers", `${attemptId}.bundle`), { force: true });
      this.transfers.delete(attemptId);
      this.sources.delete(attemptId);
      this.sourceSpool.delete(attemptId);
    } finally {
      this.reclaimingSources.delete(attemptId);
    }
  }
  private async reclaimSource(attempt: ReviewAgentAttempt): Promise<void> {
    const attemptId = attempt.descriptor.attemptId;
    if (
      attempt.state !== "drained" ||
      (attempt.resultDigest !== null && !attempt.resultAcknowledged) ||
      attempt.descriptor.sourceIdentity !== undefined ||
      !this.sourceSpool.has(attemptId) ||
      this.reclaimingSources.has(attemptId)
    )
      return;
    await this.removeSource(attemptId);
  }
  private async discardPreparation(attempt: ReviewAgentAttempt): Promise<void> {
    await this.options.discardPreparedSource?.(attempt.descriptor);
    await this.reclaimSource(this.exact(attempt.descriptor.attemptId, attempt.descriptorDigest));
    this.coldRetried.delete(attempt.descriptor.attemptId);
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
  private releaseSettledPermits(): void {
    try {
      this.permits?.reconcile(this.journal);
    } catch {
      /* Retain the permit and retry on the next tick. */
    }
  }
  tick(): void {
    this.releaseSettledPermits();
    this.publishCustody(undefined, true);
    for (const attemptId of this.sourceSpool.keys()) {
      const attempt = this.journal.get(attemptId);
      if (!attempt || attempt.state !== "drained" || this.reclaimingSources.has(attemptId)) continue;
      const cleanup = this.reclaimSource(attempt)
        .catch(() => {})
        .finally(() => this.cleanups.delete(cleanup));
      this.cleanups.add(cleanup);
    }
    for (const [attemptId, run] of this.running) {
      const attempt = this.journal.get(attemptId)!;
      if (attempt.state === "drained") continue;
      const remaining = Math.max(0, Math.ceil(run.authorizedUntil - this.now()));
      if (!run.abort.signal.aborted && (remaining === 0 || this.now() >= run.deadline)) {
        this.journal.cancel(attemptId, attempt.descriptorDigest);
        run.abort.abort(new ExecutionAuthorizationExpired("Execution authorization expired"));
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
    const cleanup = this.discardPreparation(attempt)
      .catch(() => {})
      .finally(() => this.cleanups.delete(cleanup));
    this.cleanups.add(cleanup);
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
    // Await whole lanes, including transfer sync and preparation cleanup.
    await Promise.allSettled(this.lanes.values());
    await Promise.all(this.handlers);
    await Promise.all([...this.running.values()].map((run) => run.promise));
    for (const [attemptId, run] of this.running) this.settlePreparation(attemptId, run);
    for (const transfer of this.transfers.values()) await transfer.file.close().catch(() => {});
    await Promise.all(this.cleanups);
    this.releaseSettledPermits();
    this.permits?.close();
    this.custody?.close();
    this.journal?.close();
  }
}
