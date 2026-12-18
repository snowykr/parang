import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { sha256Hex } from "../contracts/canonical.js";
import { parseReviewExecutionDiagnostics, type ReviewExecutionDiagnostics } from "./gjc-review-diagnostics.js";
import type { ReviewProgressStatus } from "./review-agent-protocol.js";
import type { ReviewProgress, ReviewProgressPhase } from "./review-progress.js";

/** The isolated producer checkpoints at most once per second while running. */
export const REVIEW_PROGRESS_HOST_POLL_MS = 1_000;
/** A producer snapshot is live only if a new sequence was received within this window. */
export const REVIEW_PROGRESS_HOST_FRESHNESS_MS = 5_000;
/** A fresh producer with no qualifying milestone for this long is stale, not running. */
export const REVIEW_PROGRESS_HOST_MILESTONE_WINDOW_MS = 10 * 60_000;
/** Producer elapsed ahead of the host-owned creation clock beyond this is a clock/correlation failure. */
export const REVIEW_PROGRESS_HOST_MAX_CLOCK_SKEW_MS = 5_000;
const MAX_SNAPSHOT_BYTES = 32_768;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PRODUCER_DIRECTORY = /^[0-9a-f]{64}\.producer$/;
const DIAGNOSTIC_DIRECTORY = ".review-diagnostics";

export interface ReviewProgressHostOptions {
  /** Host-owned per-attempt producer checkpoint path (`.../.review-diagnostics/<digest>.producer/execution.json`). */
  readonly executionPath: string;
  /** Optional session binding known at creation; otherwise the first valid checkpoint's session binds. */
  readonly sessionId?: string;
  /** Host monotonic clock used only for receipt/freshness deltas, never producer timestamps. */
  readonly now?: () => number;
  /** Automatic poll interval; 0 disables the timer for deterministic tests. */
  readonly pollIntervalMs?: number;
  readonly freshnessMs?: number;
  readonly milestoneWindowMs?: number;
  readonly maxClockSkewMs?: number;
  readonly onProgressCheckReady?: (check: () => ReviewProgressStatus) => void;
}

export interface ReviewProgressHost {
  /** Answers from the last verified checkpoint and host receipt time; never reads or refreshes on call. */
  readonly check: () => ReviewProgressStatus;
  /** Reads the isolated producer checkpoint once and advances rolling host observation. */
  poll(): void;
  stop(): void;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function assertExecutionPath(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path || path.slice(path.lastIndexOf("/") + 1) !== "execution.json")
    throw new TypeError("Invalid review producer checkpoint path");
  const directory = dirname(path);
  if (!PRODUCER_DIRECTORY.test(directory.slice(directory.lastIndexOf("/") + 1)))
    throw new TypeError("Invalid review producer directory");
  if (dirname(directory).split("/").at(-1) !== DIAGNOSTIC_DIRECTORY)
    throw new TypeError("Review producer directory is outside review diagnostics");
}

type SnapshotRead =
  | { readonly kind: "missing" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "tampered" }
  | { readonly kind: "ok"; readonly snapshot: ReviewExecutionDiagnostics };

function readProducerSnapshot(path: string): SnapshotRead {
  const directory = dirname(path);
  let directoryMetadata: ReturnType<typeof lstatSync>;
  try {
    directoryMetadata = lstatSync(directory);
  } catch (error) {
    return { kind: errorCode(error) === "ENOENT" ? "missing" : "unreachable" };
  }
  if (
    !directoryMetadata.isDirectory() ||
    directoryMetadata.isSymbolicLink() ||
    directoryMetadata.uid !== process.getuid?.() ||
    (directoryMetadata.mode & 0o077) !== 0
  )
    return { kind: "tampered" };
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ELOOP") return { kind: "tampered" };
    return { kind: "unreachable" };
  }
  try {
    const metadata = fstatSync(fd);
    if (
      !metadata.isFile() ||
      metadata.uid !== process.getuid?.() ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o077) !== 0 ||
      metadata.size > MAX_SNAPSHOT_BYTES
    )
      return { kind: "tampered" };
    const bytes = readFileSync(fd);
    if (bytes.byteLength > MAX_SNAPSHOT_BYTES) return { kind: "tampered" };
    // createReviewDiagnosticStore pre-creates an empty producer file before the child's first checkpoint.
    if (bytes.byteLength === 0) return { kind: "missing" };
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      return { kind: "tampered" };
    }
    try {
      return { kind: "ok", snapshot: parseReviewExecutionDiagnostics(value) };
    } catch {
      return { kind: "tampered" };
    }
  } catch {
    return { kind: "unreachable" };
  } finally {
    closeSync(fd);
  }
}

/** Cross-snapshot monotonicity; an isolated producer directory is writable by the child. */
function monotonicSnapshot(previous: ReviewExecutionDiagnostics, progress: ReviewProgress): boolean {
  const prior = previous.progress;
  if (!prior) return false;
  if (progress.phase === prior.phase) {
    if (progress.phaseStartedAtMs !== prior.phaseStartedAtMs) return false;
  } else if (progress.phaseStartedAtMs < prior.phaseStartedAtMs) {
    return false;
  }
  if (progress.milestoneSeq === prior.milestoneSeq) {
    if (progress.lastMilestoneAtMs !== prior.lastMilestoneAtMs) return false;
  } else {
    if (progress.lastMilestoneAtMs === null) return false;
    if (progress.lastMilestoneAtMs < previous.elapsedMs) return false;
    if (prior.lastMilestoneAtMs !== null && progress.lastMilestoneAtMs < prior.lastMilestoneAtMs) return false;
  }
  if (progress.omittedChildren < prior.omittedChildren) return false;
  if (progress.children.length > 16) return false;
  for (const child of prior.children) {
    const next = progress.children.find((candidate) => candidate.idDigest === child.idDigest);
    if (!next) return false;
    if (
      next.role !== child.role ||
      next.axis !== child.axis ||
      next.generation !== child.generation ||
      next.firstObservedAtMs !== child.firstObservedAtMs ||
      next.lastObservedAtMs < child.lastObservedAtMs
    )
      return false;
    if (child.status !== "running" && next.status === "running") return false;
    if (child.terminalAtMs !== null && next.terminalAtMs !== child.terminalAtMs) return false;
  }
  return true;
}

/**
 * Rolling host-side reader for one isolated review attempt's progress checkpoint.
 *
 * The producer directory is inside the sandbox and writable by the child; this
 * host only trusts its own per-attempt path binding, the first valid session id,
 * monotonic sequences, and host receipt time. Rereading an unchanged checkpoint
 * never refreshes freshness or milestone age.
 */
export function createReviewProgressHost(options: ReviewProgressHostOptions): ReviewProgressHost {
  assertExecutionPath(options.executionPath);
  const now = options.now ?? (() => performance.now());
  const pollIntervalMs = options.pollIntervalMs ?? REVIEW_PROGRESS_HOST_POLL_MS;
  const freshnessMs = options.freshnessMs ?? REVIEW_PROGRESS_HOST_FRESHNESS_MS;
  const milestoneWindowMs = options.milestoneWindowMs ?? REVIEW_PROGRESS_HOST_MILESTONE_WINDOW_MS;
  const maxClockSkewMs = options.maxClockSkewMs ?? REVIEW_PROGRESS_HOST_MAX_CLOCK_SKEW_MS;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) throw new TypeError("Invalid progress poll interval");
  if (!Number.isSafeInteger(freshnessMs) || freshnessMs <= 0) throw new TypeError("Invalid progress freshness window");
  if (!Number.isSafeInteger(milestoneWindowMs) || milestoneWindowMs <= 0)
    throw new TypeError("Invalid progress milestone window");
  if (!Number.isFinite(maxClockSkewMs) || maxClockSkewMs < 0) throw new TypeError("Invalid progress clock skew bound");

  let boundSessionId: string | null = null;
  if (options.sessionId !== undefined) {
    const normalized = options.sessionId.toLowerCase();
    if (!SESSION_ID.test(normalized)) throw new TypeError("Invalid review progress session binding");
    boundSessionId = normalized;
  }

  const createdAt = now();
  let lastAccepted: ReviewExecutionDiagnostics | null = null;
  let lastProgress: ReviewProgress | null = null;
  let lastDigest: string | null = null;
  let lastSeq: number | null = null;
  let lastSampleAt: number | null = null;
  let latestReceivedAt: number | null = null;
  let receiptWindowMs = 0;
  let liveProven = false;
  let milestoneObservedAt: number | null = null;
  let terminalSnapshot: ReviewExecutionDiagnostics | null = null;
  let tampered = false;
  let unreachable = false;
  let lastEvaluatedAt = createdAt;

  const poll = (): void => {
    if (tampered || terminalSnapshot !== null) return;
    const at = now();
    if (at < createdAt || at < lastEvaluatedAt || (lastSampleAt !== null && at < lastSampleAt)) {
      tampered = true;
      return;
    }
    const previousSampleAt = lastSampleAt;
    const read = readProducerSnapshot(options.executionPath);
    if (read.kind === "missing") {
      if (lastAccepted !== null) tampered = true;
      else unreachable = false;
      return;
    }
    if (read.kind === "unreachable") {
      unreachable = true;
      return;
    }
    unreachable = false;
    if (read.kind === "tampered") {
      tampered = true;
      return;
    }
    const snapshot = read.snapshot;
    const progress = snapshot.progress;
    if (!progress) {
      tampered = true;
      return;
    }
    if (snapshot.sessionId === null) {
      // No session correlation is possible; after binding, a missing id is tampering.
      if (boundSessionId !== null) tampered = true;
      return;
    }
    if (boundSessionId === null) boundSessionId = snapshot.sessionId;
    else if (boundSessionId !== snapshot.sessionId) {
      tampered = true;
      return;
    }
    const hostElapsed = at - createdAt;
    if (snapshot.elapsedMs > hostElapsed + maxClockSkewMs) {
      tampered = true;
      return;
    }
    const digest = sha256Hex(JSON.stringify(snapshot));
    const seq = progress.producerSeq;
    if (lastAccepted !== null && lastProgress !== null && lastSeq !== null) {
      if (seq < lastSeq) {
        tampered = true;
        return;
      }
      if (seq === lastSeq) {
        if (digest !== lastDigest) {
          tampered = true;
          return;
        }
        // A reread of the same checkpoint proves the host is watching but never refreshes receipt time.
        lastSampleAt = at;
        return;
      }
      if (
        snapshot.elapsedMs < lastAccepted.elapsedMs ||
        progress.milestoneSeq < lastProgress.milestoneSeq ||
        progress.requiredAxesCompleted < lastProgress.requiredAxesCompleted ||
        !monotonicSnapshot(lastAccepted, progress)
      ) {
        tampered = true;
        return;
      }
    }
    // A single sample at start or after an observation gap cannot bound when it was written.
    const observationGap = previousSampleAt === null || at - previousSampleAt > freshnessMs;
    if (lastAccepted === null || observationGap) liveProven = false;
    else liveProven = true;
    receiptWindowMs =
      previousSampleAt === null ? freshnessMs : Math.min(Math.max(0, at - previousSampleAt), freshnessMs);
    latestReceivedAt = at;
    lastSampleAt = at;
    if (progress.milestoneSeq === 0) milestoneObservedAt = null;
    else if (lastProgress === null) milestoneObservedAt = createdAt;
    else if (progress.milestoneSeq > lastProgress.milestoneSeq)
      milestoneObservedAt = observationGap ? (previousSampleAt ?? createdAt) : at;
    lastAccepted = snapshot;
    lastProgress = progress;
    lastDigest = digest;
    lastSeq = seq;
    if (snapshot.outcome !== "running" || progress.phase === "terminal") terminalSnapshot = snapshot;
  };

  const computeAge = (snapshot: ReviewExecutionDiagnostics, progress: ReviewProgress, at: number): number | null => {
    if (progress.milestoneSeq === 0) return null;
    if (progress.lastMilestoneAtMs === null) return null;
    const drift = Math.max(0, at - (latestReceivedAt ?? at));
    const producerAge = Math.max(0, snapshot.elapsedMs - progress.lastMilestoneAtMs) + drift + receiptWindowMs;
    const hostAge = milestoneObservedAt === null ? Math.max(0, at - createdAt) : Math.max(0, at - milestoneObservedAt);
    return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(Math.max(producerAge, hostAge))));
  };

  const computeInitialAge = (snapshot: ReviewExecutionDiagnostics, at: number): number => {
    const drift = Math.max(0, at - (latestReceivedAt ?? at));
    const producerAge = snapshot.elapsedMs + drift + receiptWindowMs;
    const hostAge = Math.max(0, at - createdAt);
    return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(Math.max(producerAge, hostAge))));
  };

  const check = (): ReviewProgressStatus => {
    const at = now();
    const progress = lastProgress;
    const producerSeq = progress?.producerSeq ?? 0;
    const milestoneSeq = progress?.milestoneSeq ?? 0;
    const phase: ReviewProgressPhase = progress?.phase ?? "unknown";
    if (at < lastEvaluatedAt || at < createdAt) {
      tampered = true;
      return {
        verdict: "unknown",
        producerSeq,
        milestoneSeq,
        milestoneAgeMs: null,
        reason: "uncorrelatable",
        phase,
      };
    }
    lastEvaluatedAt = at;
    if (terminalSnapshot !== null && terminalSnapshot.progress) {
      return {
        verdict: "terminal",
        producerSeq: terminalSnapshot.progress.producerSeq,
        milestoneSeq: terminalSnapshot.progress.milestoneSeq,
        milestoneAgeMs: computeAge(terminalSnapshot, terminalSnapshot.progress, at),
        reason: "terminal_result",
        phase: terminalSnapshot.progress.phase,
      };
    }
    if (tampered) {
      return {
        verdict: "unknown",
        producerSeq,
        milestoneSeq,
        milestoneAgeMs: null,
        reason: "uncorrelatable",
        phase,
      };
    }
    if (unreachable) {
      return {
        verdict: "unknown",
        producerSeq,
        milestoneSeq,
        milestoneAgeMs: null,
        reason: "unreachable",
        phase,
      };
    }
    if (lastAccepted === null || progress === null || latestReceivedAt === null) {
      return {
        verdict: "unknown",
        producerSeq: 0,
        milestoneSeq: 0,
        milestoneAgeMs: null,
        reason: "missing",
        phase: "unknown",
      };
    }
    if (boundSessionId === null) {
      return {
        verdict: "unknown",
        producerSeq,
        milestoneSeq,
        milestoneAgeMs: null,
        reason: "uncorrelatable",
        phase,
      };
    }
    if (!liveProven || at - latestReceivedAt > freshnessMs) {
      return {
        verdict: "unknown",
        producerSeq,
        milestoneSeq,
        milestoneAgeMs: null,
        reason: "producer_stale",
        phase,
      };
    }
    const milestoneAgeMs = computeAge(lastAccepted, progress, at);
    const progressAgeMs = milestoneAgeMs ?? computeInitialAge(lastAccepted, at);
    if (progressAgeMs < milestoneWindowMs) {
      return {
        verdict: "running",
        producerSeq,
        milestoneSeq,
        milestoneAgeMs,
        reason: "qualifying_progress",
        phase,
      };
    }
    return {
      verdict: "stale",
      producerSeq,
      milestoneSeq,
      milestoneAgeMs,
      reason: "no_qualifying_progress",
      phase,
    };
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  const pollSafely = (): void => {
    try {
      poll();
    } catch {
      tampered = true;
    }
  };
  const host: ReviewProgressHost = {
    check,
    poll: pollSafely,
    stop(): void {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
  options.onProgressCheckReady?.(host.check);
  if (pollIntervalMs > 0) {
    timer = setInterval(pollSafely, pollIntervalMs);
    timer.unref?.();
  }
  return host;
}
