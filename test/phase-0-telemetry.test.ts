import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const schemaUrl = new URL("../contracts/pi-harness-phase-0/telemetry-schema.json", import.meta.url);
const digestUrl = new URL("../contracts/pi-harness-phase-0/telemetry-schema.sha256", import.meta.url);

interface TelemetrySchema {
  resources: Record<string, unknown> & {
    maximumGapMsInclusive: number;
    sampleCapacity: number;
    p95RssThresholdBytes: number;
    durationThresholdMs: number;
    capMs: number;
    samplePeriodMs: number;
  };
  canary: { failureDisposition: { canary: string; mergeReady: string } };
  identityHash: unknown;
  records: { sample: Record<string, unknown>; summary: Record<string, unknown> };
  sampling: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number") throw new TypeError(`telemetry schema ${field} must be a number`);
  return value;
}

function loadTelemetrySchema(value: unknown): TelemetrySchema {
  if (!isRecord(value) || !isRecord(value.resources) || !isRecord(value.canary) || !isRecord(value.canary.failureDisposition) || !isRecord(value.records) || !isRecord(value.records.sample) || !isRecord(value.records.summary) || !isRecord(value.sampling)) {
    throw new TypeError("telemetry schema must contain resources, canary.failureDisposition, and records");
  }

  return {
    resources: {
      ...value.resources,
      maximumGapMsInclusive: requireNumber(value.resources.maximumGapMsInclusive, "resources.maximumGapMsInclusive"),
      sampleCapacity: requireNumber(value.resources.sampleCapacity, "resources.sampleCapacity"),
      p95RssThresholdBytes: requireNumber(value.resources.p95RssThresholdBytes, "resources.p95RssThresholdBytes"),
      durationThresholdMs: requireNumber(value.resources.durationThresholdMs, "resources.durationThresholdMs"),
      capMs: requireNumber(value.resources.capMs, "resources.capMs"),
      samplePeriodMs: requireNumber(value.resources.samplePeriodMs, "resources.samplePeriodMs"),
    },
    canary: {
      failureDisposition: {
        canary: typeof value.canary.failureDisposition.canary === "string" ? value.canary.failureDisposition.canary : (() => { throw new TypeError("telemetry schema canary.failureDisposition.canary must be a string"); })(),
        mergeReady: typeof value.canary.failureDisposition.mergeReady === "string" ? value.canary.failureDisposition.mergeReady : (() => { throw new TypeError("telemetry schema canary.failureDisposition.mergeReady must be a string"); })(),
      },
    },
    identityHash: value.identityHash,
    records: { sample: value.records.sample, summary: value.records.summary },
    sampling: value.sampling,
  };
}

async function loadContract(): Promise<{ bytes: ArrayBuffer; schema: TelemetrySchema }> {
  const bytes = await Bun.file(schemaUrl).arrayBuffer();
  return { bytes, schema: loadTelemetrySchema(JSON.parse(new TextDecoder().decode(bytes))) };
}

function evaluateBoundary(
  schema: TelemetrySchema,
  fixture: {
    durationMs: number;
    samples: number[];
    gapMs: number;
    missingSample?: boolean;
    rawIdsPresent?: boolean;
    pairMatches?: boolean;
  },
) {
  const reasons: string[] = [];
  const { resources } = schema;

  if (fixture.rawIdsPresent === false || fixture.pairMatches === false) reasons.push("raw-id-absence");
  if (fixture.missingSample) reasons.push("missing-sample");
  if (fixture.gapMs > resources.maximumGapMsInclusive) reasons.push("gap");
  if (fixture.samples.length > resources.sampleCapacity) reasons.push("capacity-overflow");

  const ordered = [...fixture.samples].sort((left, right) => left - right);
  const p95 = ordered[Math.ceil(0.95 * ordered.length) - 1];
  if (p95 === undefined) throw new TypeError("telemetry fixture samples must not be empty");
  if (p95 > resources.p95RssThresholdBytes) reasons.push("p95-rss-threshold");
  if (fixture.durationMs > resources.durationThresholdMs) reasons.push("duration-threshold");

  return {
    approved: reasons.length === 0,
    canary: reasons.length === 0 ? "approved" : schema.canary.failureDisposition.canary,
    mergeReady: reasons.length === 0 ? "eligible" : schema.canary.failureDisposition.mergeReady,
    p95,
    reasons,
  };
}

test("Phase-0 telemetry schema bytes match the immutable digest lock", async () => {
  const { bytes } = await loadContract();
  const lock = (await Bun.file(digestUrl).text()).trim();
  const [expectedDigest, filename, unexpected] = lock.split(/\s+/);
  if (expectedDigest === undefined || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
    throw new TypeError("telemetry digest lock must start with a SHA-256 digest");
  }

  expect(filename).toBe("telemetry-schema.json");
  expect(unexpected).toBeUndefined();
  expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(expectedDigest);
});

test("Phase-0 telemetry freezes concurrent hashed identity pairing and redacted records", async () => {
  const { schema } = await loadContract();

  expect(schema.identityHash).toEqual({
    algorithm: "sha256",
    encoding: "lowercase-hex",
    length: 16,
    derivation: "first-16-characters",
    sourceFields: ["runId", "reviewId"],
    independentPerId: true,
    rawIdentifiersForbidden: true,
    concurrentPairing: {
      key: ["runIdHash", "reviewIdHash"],
      pairing: "same-source-identifier-pair-only",
      crossPairingForbidden: true,
      missingRawId: "reject",
    },
  });
  expect(schema.records.sample.fields).toEqual(["event", "runIdHash", "reviewIdHash", "monotonicMs", "rssBytes"]);
  expect(schema.records.summary.fields).toEqual([
    "event",
    "runIdHash",
    "reviewIdHash",
    "sampleCount",
    "maxGapMs",
    "p95RssBytes",
    "maxRssBytes",
  ]);
  expect(schema.records.sample).toMatchObject({
    event: "pi_harness_rss_sample",
    types: {
      event: "literal",
      runIdHash: "hex16",
      reviewIdHash: "hex16",
      monotonicMs: "finite-nonnegative-number",
      rssBytes: "nonnegative-safe-integer",
    },
    exactlyOnePerSample: true,
    sampleCollectionForbidden: true,
  });
  expect(schema.records.summary).toMatchObject({
    event: "pi_harness_rss_summary",
    types: {
      event: "literal",
      runIdHash: "hex16",
      reviewIdHash: "hex16",
      sampleCount: "positive-safe-integer",
      maxGapMs: "finite-nonnegative-number",
      p95RssBytes: "nonnegative-safe-integer",
      maxRssBytes: "nonnegative-safe-integer",
    },
    exactlyOnePerSettledComputation: true,
  });

  const valid = evaluateBoundary(schema, {
    durationMs: schema.resources.durationThresholdMs,
    samples: [1],
    gapMs: 500,
  });
  const absentRawId = evaluateBoundary(schema, {
    durationMs: 0,
    samples: [1],
    gapMs: 0,
    rawIdsPresent: false,
  });
  const crossPaired = evaluateBoundary(schema, {
    durationMs: 0,
    samples: [1],
    gapMs: 0,
    pairMatches: false,
  });

  expect(valid).toMatchObject({ approved: true, canary: "approved", mergeReady: "eligible" });
  for (const result of [absentRawId, crossPaired]) {
    expect(result).toMatchObject({
      approved: false,
      canary: "reject-fail-closed",
      mergeReady: "ineligible",
      reasons: ["raw-id-absence"],
    });
  }
});

test("Phase-0 telemetry deterministically applies inclusive gaps, nearest-rank p95, and duration boundaries", async () => {
  const { schema } = await loadContract();
  const threshold = schema.resources.p95RssThresholdBytes;
  const duration = schema.resources.durationThresholdMs;
  const ninetyFiveSamples = Array.from({ length: 95 }, (_, index) => (index >= 90 ? threshold : 1));

  expect(schema.sampling).toMatchObject({
    gapComparison: "gapMs<=500-pass;gapMs>500-fail",
    "500msGap": "pass",
    "501msGap": "fail",
  });
  expect(schema.resources).toMatchObject({
    p95Method: "nearest-rank",
    p95Rank: "ceil(0.95*sampleCount)",
    p95Selection: "ascending-rss[ceil(0.95*sampleCount)-1]",
    p95RssComparison: "p95RssBytes<=p95RssThresholdBytes-pass;p95RssBytes>p95RssThresholdBytes-fail",
    durationComparison: "durationMs<=durationThresholdMs-pass;durationMs>durationThresholdMs-fail",
  });

  const equal = evaluateBoundary(schema, { durationMs: duration, samples: ninetyFiveSamples, gapMs: 500 });
  const plusOne = evaluateBoundary(schema, {
    durationMs: duration + 1,
    samples: Array.from({ length: 95 }, () => threshold + 1),
    gapMs: 501,
  });

  expect(equal).toMatchObject({ approved: true, p95: threshold, reasons: [] });
  expect(plusOne).toMatchObject({
    approved: false,
    p95: threshold + 1,
    reasons: ["gap", "p95-rss-threshold", "duration-threshold"],
    canary: "reject-fail-closed",
    mergeReady: "ineligible",
  });
});

test("Phase-0 telemetry rejects every incomplete or bounded-storage resource failure", async () => {
  const { schema } = await loadContract();
  const fixture = { durationMs: 0, samples: [1], gapMs: 0 };
  const failures = [
    evaluateBoundary(schema, { ...fixture, gapMs: 501 }),
    evaluateBoundary(schema, { ...fixture, missingSample: true }),
    evaluateBoundary(schema, {
      ...fixture,
      samples: Array.from({ length: schema.resources.sampleCapacity + 1 }, () => 1),
    }),
  ];

  expect(schema.resources.sampleCapacity).toBe(Math.ceil(schema.resources.capMs / schema.resources.samplePeriodMs) + 1);
  expect(schema.resources).toMatchObject({
    sampleStorage: "BigUint64Array",
    sampleStorageBound: "fixed-capacity-used-prefix-only",
    capacityOverflow: "fail-closed",
  });
  for (const result of failures) {
    expect(result).toMatchObject({
      approved: false,
      canary: "reject-fail-closed",
      mergeReady: "ineligible",
    });
  }
  expect(failures.map((result) => result.reasons)).toEqual([["gap"], ["missing-sample"], ["capacity-overflow"]]);
});
