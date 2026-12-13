import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { ComputeSshSession } from "./compute-ssh.js";
import { encodeReviewAgentFrame, ReviewAgentFrameDecoder, type ReviewAgentMessage } from "./review-agent-protocol.js";

export const COMPUTE_SDK_VERSION = "0.22.2";
export const COMPUTE_REQUIRED_CAPABILITIES = [
  "linux-glibc",
  "bwrap",
  "subreaper",
  "immutable-source",
  "durable-journal",
  "authorization",
  "ready",
  "operator-requeue-v1",
  "execution-clock-v1",
  "direct-source-v1",
] as const;
export function computeRuntimeDigest(runtimeVersion: string, sdkVersion: string): string {
  return sha256Hex(canonicalizeJson({ runtimeVersion, sdkVersion }));
}

interface PendingWrite {
  readonly bytes: Buffer;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}
interface Waiter {
  readonly matches: (message: ReviewAgentMessage) => boolean;
  readonly resolve: (message: ReviewAgentMessage) => void;
  readonly reject: (error: Error) => void;
}

/** A single attachment, not an execution owner. Closing never implies cancellation or drain. */
export class ComputeAgentChannel {
  private readonly control: PendingWrite[] = [];
  private readonly bulk: PendingWrite[] = [];
  private readonly waiters = new Set<Waiter>();
  private readonly listeners = new Set<(message: ReviewAgentMessage, matchedWaiter: boolean) => void>();
  private pendingBytes = 0;
  private writing = false;
  private failure: Error | undefined;
  private lastReceived = performance.now();
  readonly closed: Promise<Error>;
  private finishClosed!: (error: Error) => void;

  constructor(private readonly transport: ComputeSshSession) {
    this.closed = new Promise((resolve) => {
      this.finishClosed = resolve;
    });
    void transport.exited.then(
      () => this.fail(new Error("Compute attachment exited")),
      () => this.fail(new Error("Compute attachment failed")),
    );
    void this.read();
  }
  get lastReceivedAt(): number {
    return this.lastReceived;
  }
  subscribe(listener: (message: ReviewAgentMessage, matchedWaiter: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  waitFor(matches: (message: ReviewAgentMessage) => boolean, timeoutMs: number): Promise<ReviewAgentMessage> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error("Compute protocol response timed out"));
      }, timeoutMs);
      const waiter: Waiter = {
        matches,
        resolve: (message) => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          reject(error);
        },
      };
      this.waiters.add(waiter);
    });
  }
  send(message: ReviewAgentMessage, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.failure !== undefined) return Promise.reject(this.failure);
    const bytes = encodeReviewAgentFrame(message);
    const bulk = message.type === "source_chunk";
    // Bulk cannot consume the control reserve. Each file producer awaits writes,
    // leaving at most one bounded chunk ahead of a cancel/authorization frame.
    if (this.pendingBytes + bytes.length > (bulk ? 2_097_152 : 2_359_296))
      return Promise.reject(new RangeError("Compute channel pending input limit exceeded"));
    this.pendingBytes += bytes.length;
    return new Promise((resolve, reject) => {
      const queue = bulk ? this.bulk : this.control;
      const cleanup = (): void => signal?.removeEventListener("abort", abort);
      const item: PendingWrite = {
        bytes,
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      const abort = (): void => {
        cleanup();
        const index = queue.indexOf(item);
        if (index !== -1) {
          queue.splice(index, 1);
          this.pendingBytes -= bytes.length;
        }
        // An in-flight write still occupies its full budget until it settles.
        reject(signal?.reason);
      };
      queue.push(item);
      signal?.addEventListener("abort", abort, { once: true });
      void this.flush();
    });
  }
  async close(): Promise<void> {
    this.fail(new Error("Compute attachment closed"));
    await this.transport.close();
  }
  private fail(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    for (const waiter of this.waiters) waiter.reject(error);
    for (const item of [...this.control.splice(0), ...this.bulk.splice(0)]) {
      this.pendingBytes -= item.bytes.length;
      item.reject(error);
    }
    this.finishClosed(error);
  }
  private async flush(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.failure === undefined) {
        const item = this.control.shift() ?? this.bulk.shift();
        if (item === undefined) break;
        try {
          await this.transport.write(item.bytes);
          item.resolve();
        } catch {
          const error = new Error("Compute attachment write failed");
          item.reject(error);
          this.fail(error);
        } finally {
          this.pendingBytes -= item.bytes.length;
        }
      }
    } finally {
      this.writing = false;
    }
  }
  private async read(): Promise<void> {
    const decoder = new ReviewAgentFrameDecoder();
    try {
      for await (const chunk of this.transport.stdout) {
        for (const message of decoder.push(chunk)) {
          this.lastReceived = performance.now();
          let matchedWaiter = false;
          for (const waiter of [...this.waiters]) {
            if (waiter.matches(message)) {
              matchedWaiter = true;
              waiter.resolve(message);
            }
          }
          for (const listener of this.listeners) listener(message, matchedWaiter);
        }
      }
      decoder.finish();
      this.fail(new Error("Compute attachment reached EOF"));
    } catch {
      this.fail(new Error("Compute attachment protocol failed"));
    } finally {
      void this.transport.close().catch(() => {});
    }
  }
}
