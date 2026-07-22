import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const schemaUrl = new URL("../contracts/pi-harness-phase-0/telemetry-schema.json", import.meta.url);
const digestUrl = new URL("../contracts/pi-harness-phase-0/telemetry-schema.sha256", import.meta.url);

async function loadContract() {
  const bytes = await Bun.file(schemaUrl).arrayBuffer();
  const schema = JSON.parse(new TextDecoder().decode(bytes));
  return { bytes, schema };
}

test("Phase-0 telemetry schema bytes match the immutable digest lock", async () => {
  const { bytes } = await loadContract();
  const lock = (await Bun.file(digestUrl).text()).trim();
  const [expectedDigest, filename, unexpected] = lock.split(/\s+/);

  expect(filename).toBe("telemetry-schema.json");
  expect(unexpected).toBeUndefined();
  expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(expectedDigest);
});

test("Phase-0 telemetry records freeze exact bounded and redacted payloads", async () => {
  const { schema } = await loadContract();

  expect(schema.schemaVersion).toBe("pi-harness-telemetry-v1");
  expect(schema.identityHash).toEqual({
    algorithm: "sha256",
    encoding: "lowercase-hex",
    length: 16,
    sourceFields: ["runId", "reviewId"],
    rawIdentifiersForbidden: true,
  });
  expect(schema.records.sample).toEqual({
    event: "pi_harness_rss_sample",
    fields: ["event", "runIdHash", "reviewIdHash", "monotonicMs", "rssBytes"],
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
  expect(schema.records.summary).toEqual({
    event: "pi_harness_rss_summary",
    fields: ["event", "runIdHash", "reviewIdHash", "sampleCount", "maxGapMs", "p95RssBytes", "maxRssBytes"],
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
});

test("Phase-0 resource constants preserve fixed capacity and static canary policy", async () => {
  const { schema } = await loadContract();
  const resources = schema.resources;

  expect(resources.sampleCapacity).toBe(Math.ceil(resources.capMs / resources.samplePeriodMs) + 1);
  expect(resources).toEqual({
    samplePeriodMs: 250,
    maximumGapMsInclusive: 500,
    capMs: 43_200_000,
    sampleCapacity: 172_801,
    sampleStorage: "BigUint64Array",
    maximumSamplesPerMonotonicSlot: 1,
    capacityOverflow: "fail-closed",
    p95Method: "nearest-rank",
    p95Rank: "ceil(0.95*sampleCount)",
    p95RssThresholdBytes: 1_610_612_736,
    durationThresholdMs: 28_800_000,
    canaryObservationDays: 14,
    canaryMinimumComputations: 50,
    canaryPerMemberRequired: true,
    canaryMaximumFailures: 0,
    missingOrIncompleteSampling: "reject",
  });
});
