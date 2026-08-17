import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { PI_RSS_P95_THRESHOLD_BYTES, PI_RSS_SAMPLE_CAPACITY, PiRssObservation, StructuredLogger } from "../src/observability/logger.js";

class FakeClock {
  now = 0;
  callback: (() => void) | undefined;
  schedule = (callback: () => void, periodMs: number): string => {
    expect(periodMs).toBe(250);
    this.callback = callback;
    return "timer";
  };
  tick(milliseconds: number): void {
    this.now += milliseconds;
    this.callback?.();
  }
}

function logger(entries: string[]): StructuredLogger {
  return new StructuredLogger({ write: (entry) => entries.push(entry) }, () => new Date(0));
}

function fields(entries: string[]): Record<string, unknown>[] {
  return entries.map((entry) => JSON.parse(entry).fields as Record<string, unknown>);
}

test("Pi RSS observation uses monotonic 250ms slots and fails closed at a 501ms gap", () => {
  const entries: string[] = [];
  const clock = new FakeClock();
  const observation = new PiRssObservation(logger(entries), { runId: "run-raw-id", reviewId: "review-raw-id" }, {
    monotonicNow: () => clock.now,
    rssBytes: () => 123,
    schedule: clock.schedule,
    cancelSchedule: () => {},
  });

  observation.start();
  clock.tick(250);
  clock.tick(250);
  const equal = observation.settle();
  expect(equal).toMatchObject({
    reasons: [],
    canary: "approved",
    mergeReady: "eligible",
    summary: { sampleCount: 3, maxGapMs: 250, p95RssBytes: 123, maxRssBytes: 123 },
  });

  const lateClock = new FakeClock();
  const late = new PiRssObservation(logger([]), { runId: "run", reviewId: "review" }, {
    monotonicNow: () => lateClock.now,
    rssBytes: () => 1,
    schedule: lateClock.schedule,
    cancelSchedule: () => {},
  });
  late.start();
  lateClock.now = 501;
  const failed = late.settle();
  expect(failed).toMatchObject({ reasons: ["gap", "missing-sample"], canary: "reject-fail-closed", mergeReady: "ineligible" });

  const sample = fields(entries)[0]!;
  const summary = fields(entries)[3]!;
  const runIdHash = createHash("sha256").update("run-raw-id").digest("hex").slice(0, 16);
  const reviewIdHash = createHash("sha256").update("review-raw-id").digest("hex").slice(0, 16);
  expect(sample).toEqual({ event: "pi_harness_rss_sample", runIdHash, reviewIdHash, monotonicMs: 0, rssBytes: 123 });
  expect(summary).toEqual({ event: "pi_harness_rss_summary", runIdHash, reviewIdHash, sampleCount: 3, maxGapMs: 250, p95RssBytes: 123, maxRssBytes: 123 });
  expect(entries.join("")).not.toContain("run-raw-id");
  expect(entries.join("")).not.toContain("review-raw-id");
});

test("Pi RSS observation computes nearest-rank p95 and marks resource failures ineligible", () => {
  const entries: string[] = [];
  const clock = new FakeClock();
  let sample = 0;
  const observation = new PiRssObservation(logger(entries), { runId: "run", reviewId: "review" }, {
    monotonicNow: () => clock.now,
    rssBytes: () => sample++ >= 90 ? PI_RSS_P95_THRESHOLD_BYTES + 1 : 1,
    schedule: clock.schedule,
    cancelSchedule: () => {},
  });

  observation.start();
  for (let index = 0; index < 94; index += 1) clock.tick(250);
  const result = observation.settle();
  expect(result).toMatchObject({
    reasons: ["p95-rss-threshold"],
    canary: "reject-fail-closed",
    mergeReady: "ineligible",
    summary: { sampleCount: 95, p95RssBytes: PI_RSS_P95_THRESHOLD_BYTES + 1, maxRssBytes: PI_RSS_P95_THRESHOLD_BYTES + 1 },
  });
  expect(fields(entries)).toHaveLength(96);
  const capacityClock = new FakeClock();
  const capacity = new PiRssObservation(new StructuredLogger({ write: () => {} }), { runId: "run", reviewId: "review" }, {
    monotonicNow: () => capacityClock.now,
    rssBytes: () => 1,
    schedule: capacityClock.schedule,
    cancelSchedule: () => {},
  });
  capacity.start();
  for (let index = 0; index < PI_RSS_SAMPLE_CAPACITY; index += 1) capacityClock.tick(250);
  expect(capacity.settle()).toMatchObject({
    canary: "reject-fail-closed",
    mergeReady: "ineligible",
    reasons: ["capacity-overflow", "missing-sample", "duration-threshold"],
  });
});

test("concurrent Pi RSS observations retain distinct hashed identity pairs", () => {
  const entries: string[] = [];
  const leftClock = new FakeClock();
  const rightClock = new FakeClock();
  const dependencies = (clock: FakeClock, rssBytes: number) => ({ monotonicNow: () => clock.now, rssBytes: () => rssBytes, schedule: clock.schedule, cancelSchedule: () => {} });
  const left = new PiRssObservation(logger(entries), { runId: "left-run", reviewId: "left-review" }, dependencies(leftClock, 10));
  const right = new PiRssObservation(logger(entries), { runId: "right-run", reviewId: "right-review" }, dependencies(rightClock, 20));

  left.start();
  right.start();
  leftClock.tick(250);
  rightClock.tick(250);
  left.settle();
  right.settle();

  const records = fields(entries);
  const pairs = new Map<string, Record<string, unknown>[]>();
  for (const record of records) {
    const key = `${record.runIdHash}:${record.reviewIdHash}`;
    pairs.set(key, [...(pairs.get(key) ?? []), record]);
  }
  expect(pairs.size).toBe(2);
  for (const recordsForPair of pairs.values()) {
    expect(recordsForPair.filter((record) => record.event === "pi_harness_rss_sample")).toHaveLength(2);
    expect(recordsForPair.filter((record) => record.event === "pi_harness_rss_summary")).toHaveLength(1);
    expect(recordsForPair[0]!.runIdHash).toMatch(/^[a-f0-9]{16}$/);
    expect(recordsForPair[0]!.reviewIdHash).toMatch(/^[a-f0-9]{16}$/);
  }
  expect(entries.join("")).not.toContain("left-run");
  expect(entries.join("")).not.toContain("right-review");
});
test("Pi RSS observation contains dependency failures, cancels sampling, and rejects deterministically", () => {
  const cases: readonly [string, (clock: FakeClock) => PiRssObservation, FakeClock][] = [
    ["clock", (clock) => new PiRssObservation(logger([]), { runId: "run", reviewId: "review" }, { monotonicNow: () => { throw new Error("clock"); }, rssBytes: () => 1, schedule: clock.schedule, cancelSchedule: () => {} }), new FakeClock()],
    ["rss", (clock) => new PiRssObservation(logger([]), { runId: "run", reviewId: "review" }, { monotonicNow: () => clock.now, rssBytes: () => { throw new Error("rss"); }, schedule: clock.schedule, cancelSchedule: () => {} }), new FakeClock()],
    ["logger", (clock) => new PiRssObservation(new StructuredLogger({ write: () => { throw new Error("logger"); } }), { runId: "run", reviewId: "review" }, { monotonicNow: () => clock.now, rssBytes: () => 1, schedule: clock.schedule, cancelSchedule: () => {} }), new FakeClock()],
    ["scheduler", (clock) => new PiRssObservation(logger([]), { runId: "run", reviewId: "review" }, { monotonicNow: () => clock.now, rssBytes: () => 1, schedule: () => { throw new Error("scheduler"); }, cancelSchedule: () => {} }), new FakeClock()],
  ];

  for (const [name, create, clock] of cases) {
    const observation = create(clock);
    expect(() => observation.start(), name).not.toThrow();
    expect(() => clock.tick(250), name).not.toThrow();
    expect(observation.settle(), name).toMatchObject({
      reasons: ["missing-sample"],
      canary: "reject-fail-closed",
      mergeReady: "ineligible",
    });
  }
});
test("Pi RSS observation ignores a late scheduled callback after cancellation", () => {
  const entries: string[] = [];
  const clock = new FakeClock();
  let cancellations = 0;
  const observation = new PiRssObservation(logger(entries), { runId: "run", reviewId: "review" }, {
    monotonicNow: () => clock.now,
    rssBytes: () => 1,
    schedule: clock.schedule,
    cancelSchedule: () => { cancellations += 1; },
  });

  observation.start();
  observation.settle();
  clock.tick(250);
  expect(cancellations).toBe(1);
  expect(fields(entries)).toHaveLength(2);
});
