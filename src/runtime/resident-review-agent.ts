import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, type FileHandle, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import type { AgentReviewExecutor } from "./agent-review-execution.js";
import { AgentWorktreeCustody } from "./agent-worktree-custody.js";
import { type ReviewAgentAttempt, type ReviewAgentDrainProof, ReviewAgentJournal } from "./review-agent-journal.js";
import {
  encodeReviewAgentFrame,
  parseReviewAgentMessage,
  REVIEW_AGENT_MAX_AUTHORIZATION_MS,
  REVIEW_AGENT_MAX_SOURCE_BYTES,
  type ReviewAgentCancelUnknownIdentity,
  type ReviewAgentDrainReceipt,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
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
  started: boolean;
  preparing: boolean;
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
  sdkVersion: string;
  policyDigest: string;
  runtimeDigest: string;
  presets: readonly string[];
  capabilities: readonly string[];
  laneLimit: number;
  execute: AgentReviewExecutor;
  discardPreparedSource?: (descriptor: import("./review-agent-protocol.js").ReviewAttemptDescriptor) => Promise<void>;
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
  /** Original live executor only: durably and irrevocably close native launch admission. */
  fenceNoStart?: (attempt: ReviewAgentAttempt) => ReviewAgentDrainReceipt | null;
  cancelUnknown?: (identity: ReviewAgentCancelUnknownIdentity) => ReviewAgentDrainReceipt | null;
  /** Monotonic test clock; never derived from peer wall clocks. */
  now?: () => number;
}

/** Host-local execution owner. Attachment lifetime has no bearing on process authorization. */
export class ResidentReviewAgent {
  private journal!: ReviewAgentJournal;
  private custody!: AgentWorktreeCustody;
  private readonly reportedCustody = new Map<string, string>();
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
  private readonly preparingDescriptors = new Map<
    string,
    import("./review-agent-protocol.js").ReviewAttemptDescriptor
  >();
  private readonly coldRetried = new Set<string>();
  private readonly cleanups = new Set<Promise<void>>();
  private readonly handlers = new Set<Promise<void>>();
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private readonly now: () => number;
  constructor(readonly options: ResidentReviewAgentOptions) {
    this.now = options.now ?? (() => performance.now());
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
    for (const attempt of this.journal.list())
      if (attempt.state !== "drained") {
        const proof = this.options.recoverDrainProof?.(attempt);
        if (proof && proof.agentId === this.options.agentId) {
          // Only the journal contains a classified result. The raw terminal
          // checkpoint predates native exit/schema validation and cannot be
          // promoted to success by a drain receipt (which has no exit status).
          this.recordRecoveredDrain(attempt, proof);
          if (attempt.resultDigest !== null)
            await rm(join(this.options.runtimeRoot, "diagnostics", `${attempt.descriptor.attemptId}.analysis.json`), {
              force: true,
            });
        } else this.journal.markUnresolved(attempt.descriptor.attemptId, attempt.descriptorDigest);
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
    for (const attempt of this.journal.list()) await this.reclaimSource(attempt).catch(() => {});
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
    });
    const decoder = new ReviewAgentFrameDecoder();
    let pending = 0;
    let queue = Promise.resolve();
    socket.on("data", (bytes) => {
      try {
        for (const message of decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) {
          if (
            message.type === "authorize" ||
            message.type === "cancel" ||
            message.type === "cancel_unknown" ||
            message.type === "reconcile" ||
            message.type === "result_ack" ||
            message.type === "worktree_release"
          ) {
            void this.dispatch(socket, message).catch(() => socket.destroy());
            continue;
          }
          if (++pending > 64) throw new Error("Agent input backlog exceeded");
          queue = queue
            .then(() => this.dispatch(socket, message))
            .finally(() => {
              pending--;
            });
          queue.catch(() => socket.destroy());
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
  private recordRecoveredDrain(attempt: ReviewAgentAttempt, receipt: ReviewAgentDrainReceipt): void {
    this.journal.markDrained(
      attempt.descriptor.attemptId,
      attempt.descriptorDigest,
      receipt.evidence === "not_started" ? { notStarted: true } : { waitpidEchild: true, outputEof: true },
      receipt,
    );
  }
  private markDrained(attemptId: string, descriptorDigest: string, proof: ReviewAgentDrainProof): void {
    const attempt = this.exact(attemptId, descriptorDigest);
    if (attempt.descriptor.agentIncarnation !== this.options.agentIncarnation)
      throw new Error("Cannot relabel an original drain owner");
    this.journal.markDrained(attemptId, descriptorDigest, proof, {
      attemptId,
      descriptorDigest,
      environmentId: attempt.descriptor.environmentId,
      agentId: this.options.agentId,
      agentIncarnation: attempt.descriptor.agentIncarnation,
      evidence: "notStarted" in proof ? "not_started" : "supervisor_drained",
    });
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
  private async handle(socket: Socket, message: ReviewAgentMessage): Promise<void> {
    parseReviewAgentMessage(message);
    switch (message.type) {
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
        if (!this.options.sourceInventory || !this.options.prepareSource)
          throw new Error("Verified source preparation is unavailable");
        const admitted = this.journal.prepare(descriptor, this.options.laneLimit);
        let run = this.running.get(descriptor.attemptId);
        if (admitted.replayed && (!run || run.started || run.abort.signal.aborted))
          throw new Error("Source preparation attempt already settled");
        if (!run) {
          run = {
            abort: new AbortController(),
            authorizedUntil: this.now() + descriptor.limits.authorizationMs,
            deadline: this.now() + descriptor.limits.timeoutMs,
            sequence: 0,
            started: false,
            preparing: false,
            promise: Promise.resolve(),
          };
          this.running.set(descriptor.attemptId, run);
        }
        this.preparingDescriptors.set(descriptor.attemptId, descriptor);
        run.preparing = true;
        const task = this.options.sourceInventory(descriptor, run.abort.signal);
        run.promise = task.then(
          () => {},
          () => {},
        );
        try {
          const prerequisiteShas = await task;
          run.abort.signal.throwIfAborted();
          this.send(socket, {
            version: 1,
            type: "source_inventory_ack",
            attemptId: descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
            prerequisiteShas,
            preparedSha256:
              this.sources.get(descriptor.attemptId)?.descriptorDigest === message.descriptorDigest
                ? this.sources.get(descriptor.attemptId)!.sha256
                : null,
          });
        } catch (error) {
          this.journal.cancel(descriptor.attemptId, message.descriptorDigest);
          run.abort.abort();
          throw error;
        } finally {
          run.preparing = false;
        }
        return;
      }
      case "source_begin": {
        if (this.reclaimingSources.has(message.attemptId)) throw new Error("Source cleanup is in progress");
        const run = this.running.get(message.attemptId);
        const attempt = this.journal.get(message.attemptId);
        const inCustody =
          run?.started ||
          run?.preparing ||
          run?.abort.signal.aborted ||
          (attempt && attempt.state !== "preparing" && attempt.state !== "drained");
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
          if (
            current.descriptorDigest !== message.descriptorDigest ||
            current.sha256 !== message.sha256 ||
            current.bytes !== message.bytes
          )
            throw new Error("Conflicting source transfer");
          await this.removeSource(message.attemptId);
        }
        if (this.sourceSpool.has(message.attemptId)) throw new Error("Source retained pending drain and cleanup");
        const bytes = [...this.sourceSpool.values()].reduce((n, size) => n + size, 0);
        if (this.sourceSpool.size >= 32 || bytes + message.bytes > REVIEW_AGENT_MAX_SOURCE_BYTES)
          throw new Error("Source spool full");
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
            offset: 0,
            verifying: false,
            file,
            hash: createHash("sha256"),
          });
        } catch (error) {
          this.sourceSpool.delete(message.attemptId);
          throw error;
        }
        return;
      }
      case "source_chunk": {
        if (this.sources.get(message.attemptId)?.descriptorDigest === message.descriptorDigest) return;
        const transfer = this.transfers.get(message.attemptId);
        if (
          !transfer ||
          transfer.verifying ||
          transfer.descriptorDigest !== message.descriptorDigest ||
          transfer.offset !== message.offset
        )
          throw new Error("Source identity or offset mismatch");
        const bytes = Buffer.from(message.dataBase64, "base64");
        if (transfer.offset + bytes.length > transfer.bytes) throw new Error("Source length exceeded");
        await transfer.file.writeFile(bytes);
        transfer.hash.update(bytes);
        transfer.offset += bytes.length;
        return;
      }
      case "source_end": {
        if (this.reclaimingSources.has(message.attemptId)) throw new Error("Source cleanup is in progress");
        const existing = this.sources.get(message.attemptId);
        if (existing) {
          if (existing.descriptorDigest !== message.descriptorDigest) throw new Error("Source identity mismatch");
          this.send(socket, { ...message, type: "source_ack", sha256: existing.sha256 });
          return;
        }
        const transfer = this.transfers.get(message.attemptId);
        if (
          !transfer ||
          transfer.verifying ||
          transfer.descriptorDigest !== message.descriptorDigest ||
          transfer.offset !== transfer.bytes ||
          transfer.hash.digest("hex") !== transfer.sha256
        )
          throw new Error("Source verification failed");
        transfer.verifying = true;
        await transfer.file.sync();
        await transfer.file.close();
        const descriptor = this.preparingDescriptors.get(message.attemptId);
        if (this.options.prepareSource) {
          const run = this.running.get(message.attemptId);
          if (!descriptor || !run || run.started || run.abort.signal.aborted)
            throw new Error("Missing source preparation authority");
          run.preparing = true;
          const task = this.options.prepareSource(
            descriptor,
            join(this.options.runtimeRoot, "transfers", `${message.attemptId}.bundle`),
            run.abort.signal,
          );
          run.promise = task.then(
            () => {},
            () => {},
          );
          try {
            await task;
            run.abort.signal.throwIfAborted();
          } catch (error) {
            if (
              error instanceof Error &&
              error.name === "ComputeSourceColdRequiredError" &&
              !this.coldRetried.has(message.attemptId) &&
              !run.abort.signal.aborted &&
              this.options.recoverDrainProof?.(this.exact(message.attemptId, message.descriptorDigest))
            ) {
              this.coldRetried.add(message.attemptId);
              await this.removeSource(message.attemptId);
              this.send(socket, {
                version: 1,
                type: "source_retry",
                attemptId: message.attemptId,
                descriptorDigest: message.descriptorDigest,
                reason: "cold_required",
              });
              return;
            }
            this.journal.cancel(message.attemptId, message.descriptorDigest);
            run.abort.abort();
            throw error;
          } finally {
            run.preparing = false;
          }
        }
        this.transfers.delete(message.attemptId);
        this.sources.set(message.attemptId, {
          descriptorDigest: message.descriptorDigest,
          sha256: transfer.sha256,
          bytes: transfer.bytes,
          path: join(this.options.runtimeRoot, "transfers", `${message.attemptId}.bundle`),
        });
        this.send(socket, { ...message, type: "source_ack", sha256: transfer.sha256 });
        return;
      }
      case "start": {
        const descriptor = message.descriptor;
        const previous = this.journal.get(descriptor.attemptId);
        const preparation = this.running.get(descriptor.attemptId);
        if (message.descriptorDigest !== reviewAttemptDescriptorDigest(descriptor))
          throw new Error("Descriptor mismatch");
        if (previous && (!preparation || preparation.started)) {
          this.exact(descriptor.attemptId, message.descriptorDigest);
          this.send(socket, {
            version: 1,
            type: "start_ack",
            attemptId: descriptor.attemptId,
            descriptorDigest: message.descriptorDigest,
            state: previous.state,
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
          !source ||
          this.reclaimingSources.has(descriptor.attemptId) ||
          source.descriptorDigest !== message.descriptorDigest ||
          descriptor.environmentId !== this.options.environmentId ||
          descriptor.agentIncarnation !== this.options.agentIncarnation ||
          descriptor.policyDigest !== this.options.policyDigest ||
          descriptor.runtimeDigest !== this.options.runtimeDigest ||
          !this.options.presets.includes(descriptor.preset) ||
          !this.options.capabilities.includes("ready")
        )
          throw new Error("Attempt is not authorized for this ready agent");
        if (preparation?.abort.signal.aborted || preparation?.preparing)
          throw new Error("Source preparation authorization ended");
        this.journal.start(descriptor, this.options.laneLimit);
        const run: Running = preparation ?? {
          abort: new AbortController(),
          authorizedUntil: this.now() + descriptor.limits.authorizationMs,
          deadline: this.now() + descriptor.limits.timeoutMs,
          sequence: 0,
          started: false,
          preparing: false,
          promise: Promise.resolve(),
        };
        run.started = true;
        this.running.set(descriptor.attemptId, run);
        this.send(socket, {
          version: 1,
          type: "start_ack",
          attemptId: descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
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
        run.promise = Promise.resolve()
          .then(() =>
            this.options.execute({ descriptor, bundlePath: source.path, signal: run.abort.signal, retainResult }),
          )
          .then(async ({ result, drainProof }) => {
            // Also covers injected executors; an early executor commit is an
            // exact idempotent replay, never authority to overwrite its result.
            const envelope = retainResult(result);
            this.markDrained(descriptor.attemptId, message.descriptorDigest, drainProof);
            // The durable bounded result journal now owns these bytes; the local
            // terminal checkpoint is disposable only after positive process drain.
            await rm(join(this.options.runtimeRoot, "diagnostics", `${descriptor.attemptId}.analysis.json`), {
              force: true,
            });
            this.publishCustody(undefined, true);
            this.broadcast(envelope);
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
            this.journal.markUnresolved(descriptor.attemptId, message.descriptorDigest);
          })
          .finally(() => {
            this.running.delete(descriptor.attemptId);
            this.preparingDescriptors.delete(descriptor.attemptId);
          });
        return;
      }
      case "authorize": {
        const attempt = this.exact(message.attemptId, message.descriptorDigest);
        const run = this.running.get(message.attemptId);
        if (
          !run ||
          run.abort.signal.aborted ||
          (attempt.state !== "running" && attempt.state !== "preparing") ||
          message.agentIncarnation !== this.options.agentIncarnation ||
          message.agentIncarnation !== attempt.descriptor.agentIncarnation ||
          message.authorizationMs > REVIEW_AGENT_MAX_AUTHORIZATION_MS
        )
          throw new Error("Obsolete execution authorization");
        run.authorizedUntil = this.now() + message.authorizationMs;
        return;
      }
      case "cancel_unknown": {
        if (
          message.environmentId !== this.options.environmentId ||
          message.agentId !== this.options.agentId ||
          message.agentIncarnation !== this.options.agentIncarnation
        )
          throw new Error("Cancel-unknown is not addressed to the original resident incarnation");
        const { attemptId, descriptorDigest, environmentId, agentId, agentIncarnation } = message;
        const identity = { attemptId, descriptorDigest, environmentId, agentId, agentIncarnation };
        const drainReceipt = this.journal.cancelUnknown(identity, () => this.options.cancelUnknown?.(identity) ?? null);
        this.send(socket, { version: 1, type: "cancel_unknown_ack", ...identity, drainReceipt });
        return;
      }
      case "cancel": {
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
        const attempt = this.journal.cancel(message.attemptId, message.descriptorDigest);
        this.running.get(message.attemptId)?.abort.abort(new Error("Execution authorization cancelled"));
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
        const known = new Set(message.attempts.map((item) => item.attemptId));
        for (const attempt of this.journal.list(this.options.environmentId))
          if (attempt.state !== "drained" && !known.has(attempt.descriptor.attemptId)) {
            this.journal.cancel(attempt.descriptor.attemptId, attempt.descriptorDigest);
            this.running.get(attempt.descriptor.attemptId)?.abort.abort(new Error("Unknown controller attempt"));
          }
        const identities = [...message.attempts];
        for (const attempt of this.journal.list(this.options.environmentId))
          if (attempt.state !== "drained" && !known.has(attempt.descriptor.attemptId))
            identities.push({ attemptId: attempt.descriptor.attemptId, descriptorDigest: attempt.descriptorDigest });
        if (identities.length > 256) throw new Error("Reconciliation snapshot exceeds bound");
        // A durable negative receipt can settle directly from reconcile_ack,
        // before result replay. Send custody first so the controller can persist it.
        this.publishCustody(socket);
        this.send(socket, this.journal.reconcile(identities));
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
  tick(): void {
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
      const remaining = Math.max(0, Math.ceil(run.authorizedUntil - this.now()));
      if (!run.abort.signal.aborted && (remaining === 0 || this.now() >= run.deadline)) {
        this.journal.cancel(attemptId, attempt.descriptorDigest);
        run.abort.abort(new Error("Execution authorization expired"));
      }
      this.settlePreparation(attemptId, run);
      if (
        !run.abort.signal.aborted &&
        this.options.supervisorAlive?.(attemptId, attempt.descriptorDigest, this.options.agentIncarnation) === true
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
        this.journal.heartbeat(heartbeat);
        this.broadcast(heartbeat);
      }
    }
  }
  private settlePreparation(attemptId: string, run: Running): void {
    if (!run.abort.signal.aborted || run.started || run.preparing) return;
    const attempt = this.journal.get(attemptId)!;
    let proof: ReviewAgentDrainReceipt | null | undefined;
    try {
      proof = this.options.fenceNoStart?.(attempt) ?? this.options.recoverDrainProof?.(attempt);
    } catch {
      // Failure to persist the fence leaves the reservation in custody.
      return;
    }
    if (!proof || proof.agentId !== this.options.agentId) return;
    this.recordRecoveredDrain(attempt, proof);
    this.running.delete(attemptId);
    this.preparingDescriptors.delete(attemptId);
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
    // Await the whole preparation handler, not just its native operation: it
    // may still be syncing a transfer or leaving the preparation scope.
    await Promise.all(this.handlers);
    await Promise.all([...this.running.values()].map((run) => run.promise));
    for (const [attemptId, run] of this.running) this.settlePreparation(attemptId, run);
    for (const transfer of this.transfers.values()) await transfer.file.close().catch(() => {});
    await Promise.all(this.cleanups);
    this.custody?.close();
    this.journal?.close();
  }
}
