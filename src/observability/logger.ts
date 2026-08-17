import { createHash } from "node:crypto";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Readonly<Record<string, unknown>>;

export interface LogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly message: string;
  readonly fields?: LogFields;
}

export interface LogSink {
  write(entry: string): void;
}

const SECRET_KEY = /(?:token|secret|password|authorization|api[_-]?key|webhook)/i;
const redact = (value: unknown, key?: string): unknown => {
  if (key !== undefined && SECRET_KEY.test(key)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redact(item, name)]));
  return value;
};

export class StructuredLogger {
  constructor(private readonly sink: LogSink = { write: (entry) => console.error(entry) }, private readonly clock: () => Date = () => new Date(), private readonly bindings: LogFields = {}) {}
  child(bindings: LogFields): StructuredLogger { return new StructuredLogger(this.sink, this.clock, { ...this.bindings, ...bindings }); }
  debug(message: string, fields?: LogFields): void { this.log("debug", message, fields); }
  info(message: string, fields?: LogFields): void { this.log("info", message, fields); }
  warn(message: string, fields?: LogFields): void { this.log("warn", message, fields); }
  error(message: string, fields?: LogFields): void { this.log("error", message, fields); }
  log(level: LogLevel, message: string, fields?: LogFields): void {
    const rawFields = { ...this.bindings, ...(fields ?? {}) };
    const entry: LogEntry = Object.keys(rawFields).length === 0
      ? { timestamp: this.clock().toISOString(), level, message }
      : { timestamp: this.clock().toISOString(), level, message, fields: redact(rawFields) as LogFields };
    this.sink.write(`${JSON.stringify(entry)}\n`);
  }
}

export const redactLogFields = (fields: LogFields): LogFields => redact(fields) as LogFields;

export const PI_RSS_SAMPLE_PERIOD_MS = 250;
export const PI_RSS_MAXIMUM_GAP_MS = 500;
export const PI_RSS_SAMPLE_CAPACITY = 172801;
export const PI_RSS_P95_THRESHOLD_BYTES = 1610612736;
export const PI_RSS_DURATION_THRESHOLD_MS = 28800000;

export type PiRssFailureReason = "gap" | "missing-sample" | "capacity-overflow" | "p95-rss-threshold" | "duration-threshold" | "raw-id-absence";

export interface PiRssSampleRecord {
  readonly event: "pi_harness_rss_sample";
  readonly runIdHash: string;
  readonly reviewIdHash: string;
  readonly monotonicMs: number;
  readonly rssBytes: number;
}

export interface PiRssSummaryRecord {
  readonly event: "pi_harness_rss_summary";
  readonly runIdHash: string;
  readonly reviewIdHash: string;
  readonly sampleCount: number;
  readonly maxGapMs: number;
  readonly p95RssBytes: number;
  readonly maxRssBytes: number;
}

export interface PiRssObservationResult {
  readonly summary: PiRssSummaryRecord;
  readonly reasons: readonly PiRssFailureReason[];
  readonly canary: "approved" | "reject-fail-closed";
  readonly mergeReady: "eligible" | "ineligible";
}

export interface PiRssObservationDependencies {
  readonly monotonicNow?: () => number;
  readonly rssBytes?: () => number;
  readonly schedule?: (callback: () => void, periodMs: number) => unknown;
  readonly cancelSchedule?: (handle: unknown) => void;
  /** Called once when observation can no longer safely approve the Pi run. */
  readonly onFailure?: () => void;
}

const hashPiIdentity = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
const defaultSchedule = (callback: () => void, periodMs: number): unknown => setInterval(callback, periodMs);
const defaultCancelSchedule = (handle: unknown): void => clearInterval(handle as ReturnType<typeof setInterval>);

export class PiRssObservation {
  private readonly values = new BigUint64Array(PI_RSS_SAMPLE_CAPACITY);
  private readonly runIdHash: string;
  private readonly reviewIdHash: string;
  private readonly reasons = new Set<PiRssFailureReason>();
  private readonly monotonicNow: () => number;
  private readonly rssBytes: () => number;
  private readonly schedule: (callback: () => void, periodMs: number) => unknown;
  private readonly cancelSchedule: (handle: unknown) => void;
  private readonly onFailure: (() => void) | undefined;
  private startedAt: number | undefined;
  private lastSampleAt: number | undefined;
  private maxGapMs = 0;
  private lastSampleSlot = -1;
  private sampleCount = 0;
  private timer: unknown;
  private settled = false;
  private failed = false;
  private failureNotified = false;

  constructor(
    private readonly logger: StructuredLogger,
    identities: { readonly runId: string; readonly reviewId: string },
    dependencies: PiRssObservationDependencies = {},
  ) {
    this.runIdHash = hashPiIdentity(identities.runId);
    this.reviewIdHash = hashPiIdentity(identities.reviewId);
    if (identities.runId.length === 0 || identities.reviewId.length === 0) this.reasons.add("raw-id-absence");
    this.monotonicNow = dependencies.monotonicNow ?? (() => performance.now());
    this.rssBytes = dependencies.rssBytes ?? (() => process.memoryUsage().rss);
    this.schedule = dependencies.schedule ?? defaultSchedule;
    this.cancelSchedule = dependencies.cancelSchedule ?? defaultCancelSchedule;
    this.onFailure = dependencies.onFailure;
  }

  start(): void {
    if (this.startedAt !== undefined) throw new Error("Pi RSS observation already started");
    try {
      this.startedAt = this.readMonotonicNow();
      this.capture(this.startedAt);
      this.timer = this.schedule(() => this.captureScheduled(), PI_RSS_SAMPLE_PERIOD_MS);
    } catch {
      this.startedAt ??= 0;
      this.fail();
    }
  }

  settle(): PiRssObservationResult {
    if (this.startedAt === undefined) throw new Error("Pi RSS observation was not started");
    if (this.settled) throw new Error("Pi RSS observation already settled");
    this.settled = true;
    this.cancel();
    let settledAt = this.lastSampleAt ?? this.startedAt;
    try {
      settledAt = this.readMonotonicNow();
      this.recordGap(settledAt);
    } catch {
      this.fail();
    }
    const durationMs = Math.max(0, settledAt - this.startedAt);
    const requiredSamples = Math.floor(durationMs / PI_RSS_SAMPLE_PERIOD_MS) + 1;
    if (this.sampleCount < requiredSamples) this.reasons.add("missing-sample");
    if (durationMs > PI_RSS_DURATION_THRESHOLD_MS) this.reasons.add("duration-threshold");

    const used = this.values.slice(0, this.sampleCount);
    used.sort();
    const p95RssBytes = this.sampleCount === 0 ? 0 : Number(used[Math.ceil(0.95 * this.sampleCount) - 1]!);
    const maxRssBytes = this.sampleCount === 0 ? 0 : Number(used[this.sampleCount - 1]!);
    if (p95RssBytes > PI_RSS_P95_THRESHOLD_BYTES) this.reasons.add("p95-rss-threshold");
    const summary: PiRssSummaryRecord = {
      event: "pi_harness_rss_summary",
      runIdHash: this.runIdHash,
      reviewIdHash: this.reviewIdHash,
      sampleCount: this.sampleCount,
      maxGapMs: this.maxGapMs,
      p95RssBytes,
      maxRssBytes,
    };
    try {
      this.logger.info("Pi harness RSS summary", { ...summary });
    } catch {
      this.fail();
    }
    const reasons = [...this.reasons];
    return {
      summary,
      reasons,
      canary: reasons.length === 0 ? "approved" : "reject-fail-closed",
      mergeReady: reasons.length === 0 ? "eligible" : "ineligible",
    };
  }

  private captureScheduled(): void {
    if (this.settled || this.startedAt === undefined || this.failed) return;
    try {
      const now = this.readMonotonicNow();
      const slot = Math.floor((now - this.startedAt) / PI_RSS_SAMPLE_PERIOD_MS);
      if (slot <= this.lastSampleSlot) return;
      this.capture(now);
    } catch {
      this.fail();
    }
  }

  private capture(now: number): void {
    if (this.sampleCount === PI_RSS_SAMPLE_CAPACITY) {
      this.reasons.add("capacity-overflow");
      this.fail();
      return;
    }
    this.recordGap(now);
    const rssBytes = this.rssBytes();
    if (!Number.isSafeInteger(rssBytes) || rssBytes < 0) throw new TypeError("process RSS must be a nonnegative safe integer");
    this.values[this.sampleCount] = BigInt(rssBytes);
    this.sampleCount += 1;
    this.lastSampleAt = now;
    this.lastSampleSlot = Math.floor((now - this.startedAt!) / PI_RSS_SAMPLE_PERIOD_MS);
    const record: PiRssSampleRecord = {
      event: "pi_harness_rss_sample",
      runIdHash: this.runIdHash,
      reviewIdHash: this.reviewIdHash,
      monotonicMs: now,
      rssBytes,
    };
    this.logger.info("Pi harness RSS sample", { ...record });
  }

  private recordGap(now: number): void {
    if (this.lastSampleAt === undefined) return;
    const gapMs = now - this.lastSampleAt;
    if (gapMs > this.maxGapMs) this.maxGapMs = gapMs;
    if (gapMs > PI_RSS_MAXIMUM_GAP_MS) this.reasons.add("gap");
  }

  private readMonotonicNow(): number {
    const value = this.monotonicNow();
    if (!Number.isFinite(value) || value < 0) throw new TypeError("monotonic clock must return a finite nonnegative number");
    return value;
  }

  private cancel(): void {
    try {
      this.cancelSchedule(this.timer);
    } catch {
      this.failed = true;
      this.reasons.add("missing-sample");
      this.notifyFailure();
    }
  }

  private fail(): void {
    this.failed = true;
    this.reasons.add("missing-sample");
    this.cancel();
    this.notifyFailure();
  }

  private notifyFailure(): void {
    if (this.failureNotified) return;
    this.failureNotified = true;
    try {
      this.onFailure?.();
    } catch {
      // Observer failures must never escape interval callbacks.
    }
  }
}
