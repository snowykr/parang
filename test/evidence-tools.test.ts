import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { bundleRootDigest, parseBundleManifestEntryV1, type BundleManifestEntryV1 } from "../src/contracts/bundle.js";
import { parseReviewInputV1, reviewInputDigest, type ReviewInputV1 } from "../src/contracts/review-input.js";
import { parseHex, parseReviewInput, parseTimestamp, parseUuid } from "../src/contracts/schemas.js";
import { BundleTool, type BundleReaderDescriptorV1 } from "../src/review/bundle-tool.js";

const uuid = "11111111-1111-4111-8111-111111111111";
const otherUuid = "22222222-2222-4222-8222-222222222222";
const digest = (bytes: Uint8Array) => parseHex(createHash("sha256").update(bytes).digest("hex"), 64, 64);
const hex = parseHex("a".repeat(64), 64, 64);
const timestamp = parseTimestamp("2026-01-01T00:00:00.000Z");
const inputBase = parseReviewInput({ repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7, headSha: "b".repeat(40), baseSha: "c".repeat(40), requestedAt: timestamp, perspectives: ["security"] });
const input: ReviewInputV1 = parseReviewInputV1({ schemaVersion: 1, ...inputBase, inputDigest: reviewInputDigest({ schemaVersion: 1, ...inputBase }) });

function toolWith(bytes: Uint8Array): BundleTool {
  const manifest: BundleManifestEntryV1 = parseBundleManifestEntryV1({ entryId: uuid, kind: "blob", digest: digest(bytes), size: bytes.byteLength });
  const rootDigest = bundleRootDigest([manifest]);
  const descriptor: BundleReaderDescriptorV1 = { readerId: parseUuid(otherUuid), inputDigest: input.inputDigest, rootDigest, allowedEntryKinds: ["blob"], allowedEntryIds: [parseUuid(uuid)], maxChunkBytes: 1_048_576, maxTotalBytes: 16_777_216, expiresAt: parseTimestamp("2027-01-01T00:00:00.000Z") };
  return new BundleTool(descriptor, { schemaVersion: 1, inputDigest: input.inputDigest, rootDigest, entries: [manifest], expiresAt: descriptor.expiresAt }, input, new Map([[parseUuid(uuid), { manifest, bytes }]]), () => new Date(timestamp));
}


test("BundleTool search rejects corrupt authorized bytes without returning matches", () => {
  const bytes = new TextEncoder().encode("needle");
  const tool = toolWith(bytes);
  bytes[0] = 0;
  expect(tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "search", args: { query: "needle", maxResults: 1 } })).toMatchObject({ status: "error", error: { code: "CORRUPT" } });
  expect(tool.transcript().calls).toHaveLength(1);
});

test("BundleTool search bounds queries by UTF-8 bytes", () => {
  const tool = toolWith(new TextEncoder().encode("é"));
  expect(tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "search", args: { query: "é".repeat(256), maxResults: 1 } })).toMatchObject({ status: "ok" });
  expect(tool.call({ tool: "parang_bundle_read", callIndex: 1, op: "search", args: { query: "é".repeat(257), maxResults: 1 } })).toMatchObject({
    status: "error",
    error: { code: "INVALID_ARGUMENT" },
  });
});

test("BundleTool construction rejects a descriptor for a different bundle root", () => {
  const bytes = new TextEncoder().encode("needle");
  expect(() => toolWith(bytes)).not.toThrow();
  const manifest: BundleManifestEntryV1 = parseBundleManifestEntryV1({ entryId: uuid, kind: "blob", digest: digest(bytes), size: bytes.byteLength });
  const rootDigest = bundleRootDigest([manifest]);
  const descriptor: BundleReaderDescriptorV1 = { readerId: parseUuid(otherUuid), inputDigest: input.inputDigest, rootDigest: hex, allowedEntryKinds: ["blob"], allowedEntryIds: [parseUuid(uuid)], maxChunkBytes: 1_048_576, maxTotalBytes: 16_777_216, expiresAt: parseTimestamp("2027-01-01T00:00:00.000Z") };
  expect(() => new BundleTool(descriptor, { schemaVersion: 1, inputDigest: input.inputDigest, rootDigest, entries: [manifest], expiresAt: descriptor.expiresAt }, input, new Map([[parseUuid(uuid), { manifest, bytes }]]))).toThrow("root or input");
});
test("BundleTool rejects orphan evidence bytes and seals transcript coverage digest", () => {
  const bytes = new TextEncoder().encode("needle");
  const manifest = parseBundleManifestEntryV1({ entryId: uuid, kind: "blob", digest: digest(bytes), size: bytes.byteLength });
  const rootDigest = bundleRootDigest([manifest]);
  const descriptor: BundleReaderDescriptorV1 = { readerId: parseUuid(otherUuid), inputDigest: input.inputDigest, rootDigest, allowedEntryKinds: ["blob"], allowedEntryIds: [parseUuid(uuid)], maxChunkBytes: 1_048_576, maxTotalBytes: 16_777_216, expiresAt: parseTimestamp("2027-01-01T00:00:00.000Z") };
  const orphanBytes = new TextEncoder().encode("orphan");
  const orphan = parseBundleManifestEntryV1({ entryId: otherUuid, kind: "blob", digest: digest(orphanBytes), size: orphanBytes.byteLength });
  expect(() => new BundleTool(descriptor, { schemaVersion: 1, inputDigest: input.inputDigest, rootDigest, entries: [manifest], expiresAt: descriptor.expiresAt }, input, new Map([
    [parseUuid(uuid), { manifest, bytes }],
    [parseUuid(otherUuid), { manifest: orphan, bytes: orphanBytes }],
  ]), () => new Date(timestamp))).toThrow(TypeError);

  const tool = toolWith(bytes);
  tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 1 } });
  const transcript = tool.transcript();
  expect(transcript.coverageDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(transcript.coverageDigest).toBe(tool.transcript().coverageDigest);
});

