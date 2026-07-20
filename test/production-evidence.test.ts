import { expect, test } from "bun:test";

import { createBundleV1, parseChangedPathManifestV1 } from "../src/contracts/bundle.js";
import { parseReviewInputV1, reviewInputDigest } from "../src/contracts/review-input.js";
import { parseReviewInput, parseTimestamp, parseUuid } from "../src/contracts/schemas.js";
import { BundleTool, type BundleReaderDescriptorV1 } from "../src/review/bundle-tool.js";
import { EvidenceMaterializationError, MAX_CHANGED_PATHS, ModelEvidenceValidationError, hasCompleteChangedPathEvidence, materializeExactHeadBundle, modelEvidenceIsValid } from "../src/runtime/production-evidence.js";

const runId = parseUuid("11111111-1111-4111-8111-111111111111");
const requestedAt = parseTimestamp("2026-01-01T00:00:00.000Z");
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);

test("model evidence failures downgrade safely without masking implementation errors", () => {
  expect(modelEvidenceIsValid(() => {
    throw new ModelEvidenceValidationError("unbound model evidence");
  })).toBeFalse();
  expect(() => modelEvidenceIsValid(() => {
    throw new TypeError("implementation defect");
  })).toThrow("implementation defect");
});
test("a pinned changed-path manifest preserves applicable A/D/M/R paths and rejects unsupported entries", () => {
  expect(parseChangedPathManifestV1([
    { status: "A", oldPath: null, newPath: "added.ts" },
    { status: "D", oldPath: "deleted.ts", newPath: null },
    { status: "M", oldPath: "modified.ts", newPath: "modified.ts" },
    { status: "R", oldPath: "before.ts", newPath: "after.ts" },
  ])).toEqual([
    { status: "A", oldPath: null, newPath: "added.ts" },
    { status: "D", oldPath: "deleted.ts", newPath: null },
    { status: "M", oldPath: "modified.ts", newPath: "modified.ts" },
    { status: "R", oldPath: "before.ts", newPath: "after.ts" },
  ]);
  expect(() => parseChangedPathManifestV1([{ status: "C", oldPath: "before.ts", newPath: "after.ts" }])).toThrow("unsupported");
});
test("materialization fails closed at path, cumulative-blob, and binary-diff bounds", async () => {
  const inputBase = parseReviewInput({ repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7, headSha, baseSha, requestedAt, perspectives: ["security"] });
  const input = parseReviewInputV1({ schemaVersion: 1, ...inputBase, inputDigest: reviewInputDigest({ schemaVersion: 1, ...inputBase }) });
  const materialize = (manifest: string, blob: Uint8Array, diff = new Uint8Array()) => materializeExactHeadBundle(".", async (request) => {
    if (request.args[0] === "diff" && request.args.includes("--name-status")) return { exitCode: 0, stdout: manifest, stderr: "" };
    if (request.args[0] === "show") return { exitCode: 0, stdout: "", stdoutBytes: blob, stderr: "" };
    return { exitCode: 0, stdout: "", stdoutBytes: diff, stderr: "" };
  }, input, {}, { checks: {}, protection: {} });
  await expect(materialize(Array.from({ length: MAX_CHANGED_PATHS + 1 }, (_, index) => `A\0${index}.ts\0`).join(""), new Uint8Array([1]))).rejects.toBeInstanceOf(EvidenceMaterializationError);
  await expect(materialize("A\0a\0A\0b\0A\0c\0", new Uint8Array(6_000_000).fill(1))).rejects.toThrow("Cumulative blob limit");
  await expect(materialize("A\0a\0", new Uint8Array([1]), new Uint8Array(8_388_609))).rejects.toThrow("Binary diff limit");
});
test("changed-path coverage requires every applicable blob plus diff and manifest reads", async () => {
  const inputBase = parseReviewInput({ repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7, headSha, baseSha, requestedAt, perspectives: ["security"] });
  const input = parseReviewInputV1({ schemaVersion: 1, ...inputBase, inputDigest: reviewInputDigest({ schemaVersion: 1, ...inputBase }) });
  const materialInput = { ...input, reviewPolicyId: "c".repeat(64), reviewConfigId: "d".repeat(64), untrustedPullRequestText: { title: "", body: "", commitMessages: [] } } as never;
  const sealed = await materializeExactHeadBundle(".", async (request) => {
    if (request.args.includes("--name-status")) return { exitCode: 0, stdout: "M\0one.ts\0M\0two.ts\0", stderr: "" };
    if (request.args[0] === "show") return request.args[1]?.includes("one.ts")
      ? { exitCode: 0, stdout: "", stdoutBytes: new Uint8Array(1_048_577).fill(1), stderr: "" }
      : { exitCode: 0, stdout: "two\n", stderr: "" };
    return { exitCode: 0, stdout: "diff\n", stderr: "" };
  }, materialInput, {}, { checks: {}, protection: {} });
  const reads = (ids: readonly string[]) => ({
    transcript: () => ({ calls: ids.map((entryId) => {
      const size = sealed.entries.get(entryId as ReturnType<typeof parseUuid>)!.manifest.size;
      return { status: "ok", op: "read", resultEntryIds: [entryId], rawBytes: size, readRange: { entryId, offset: 0, length: size } };
    }) }),
  }) as never;
  const required = sealed.bundle.entries.filter((entry) => entry.kind === "blob" || entry.kind === "diff" || entry.kind === "manifest").map((entry) => entry.entryId);
  expect(hasCompleteChangedPathEvidence(sealed, [reads(required.slice(0, -1))])).toBe(false);
  expect(hasCompleteChangedPathEvidence(sealed, [reads(required)])).toBe(true);
  const large = sealed.bundle.entries.filter((entry) => required.includes(entry.entryId)).sort((left, right) => right.size - left.size)[0]!;
  expect(large.size).toBeGreaterThan(1_048_576);
  const chunked = { transcript: () => ({ calls: [
    { status: "ok", op: "read", resultEntryIds: [large.entryId], rawBytes: 1_048_576, readRange: { entryId: large.entryId, offset: 0, length: 1_048_576 } },
    { status: "ok", op: "read", resultEntryIds: [large.entryId], rawBytes: large.size - 1_048_576, readRange: { entryId: large.entryId, offset: 1_048_576, length: large.size - 1_048_576 } },
  ] }) } as never;
  expect(hasCompleteChangedPathEvidence(sealed, [reads(required.filter((id) => id !== large.entryId)), chunked])).toBe(true);
  const acceptedIncomplete = reads(required.slice(1));
  const failedComplete = reads(required);
  expect(hasCompleteChangedPathEvidence(sealed, [acceptedIncomplete])).toBe(false);
  expect(hasCompleteChangedPathEvidence(sealed, [failedComplete, acceptedIncomplete])).toBe(true);
});
test("invalid UTF-8 changed paths and generated oversized entries fail as evidence materialization", async () => {
  const inputBase = parseReviewInput({ repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7, headSha, baseSha, requestedAt, perspectives: ["security"] });
  const input = parseReviewInputV1({ schemaVersion: 1, ...inputBase, inputDigest: reviewInputDigest({ schemaVersion: 1, ...inputBase }) });
  const materialInput = { ...input, reviewPolicyId: "c".repeat(64), reviewConfigId: "d".repeat(64), untrustedPullRequestText: { title: "", body: "", commitMessages: [] } } as never;
  await expect(materializeExactHeadBundle(".", async (request) =>
    request.args.includes("--name-status") ? { exitCode: 0, stdout: "", stdoutBytes: new Uint8Array([0x41, 0, 0xff, 0]), stderr: "" } : { exitCode: 0, stdout: "", stderr: "" },
  materialInput, {}, { checks: {}, protection: {} })).rejects.toBeInstanceOf(EvidenceMaterializationError);
  const path = "x".repeat(9_000);
  await expect(materializeExactHeadBundle(".", async (request) => {
    if (request.args.includes("--name-status")) return { exitCode: 0, stdout: Array.from({ length: MAX_CHANGED_PATHS }, (_, index) => `A\0${index}${path}\0`).join(""), stderr: "" };
    if (request.args[0] === "show") return { exitCode: 0, stdout: "x", stderr: "" };
    return { exitCode: 0, stdout: "diff", stderr: "" };
  }, materialInput, {}, { checks: {}, protection: {} })).rejects.toBeInstanceOf(EvidenceMaterializationError);
});
test("an exact-head file bundle is exposed only through its sealed reader", () => {
  const inputBase = parseReviewInput({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: 7,
    headSha,
    baseSha,
    requestedAt,
    perspectives: ["security"],
  });
  const input = parseReviewInputV1({ schemaVersion: 1, ...inputBase, inputDigest: reviewInputDigest({ schemaVersion: 1, ...inputBase }) });
  const bytes = new TextEncoder().encode("export const reviewedAtExactHead = true;\n");
  const materialized = createBundleV1(input.inputDigest, [{ kind: "blob", bytes }], parseTimestamp("2027-01-01T00:00:00.000Z"));
  expect(createBundleV1(input.inputDigest, [{ kind: "blob", bytes }], materialized.bundle.expiresAt).bundle.rootDigest).toBe(materialized.bundle.rootDigest);
  const [manifest] = materialized.bundle.entries;
  if (manifest === undefined) throw new Error("Expected materialized bundle entry");
  const rootDigest = materialized.bundle.rootDigest;
  const descriptor: BundleReaderDescriptorV1 = {
    readerId: runId,
    inputDigest: input.inputDigest,
    rootDigest,
    allowedEntryKinds: ["blob"],
    allowedEntryIds: [manifest.entryId],
    maxChunkBytes: 1_048_576,
    maxTotalBytes: 16_777_216,
    expiresAt: materialized.bundle.expiresAt,
  };
  const tool = new BundleTool(descriptor, materialized.bundle, input, materialized.entries, () => new Date(requestedAt));

  expect(tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: manifest.entryId, offset: 0, length: bytes.byteLength } })).toMatchObject({
    status: "ok",
    entryId: manifest.entryId,
    digest: manifest.digest,
  });
  expect(tool.transcript()).toMatchObject({ inputDigest: input.inputDigest, rootDigest, calls: [{ op: "read", status: "ok", resultEntryIds: [manifest.entryId] }] });
});
test("a sealed callsite index is readable only through the bundle reader", () => {
  const inputBase = parseReviewInput({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: 7,
    headSha,
    baseSha,
    requestedAt,
    perspectives: ["security"],
  });
  const input = parseReviewInputV1({ schemaVersion: 1, ...inputBase, inputDigest: reviewInputDigest({ schemaVersion: 1, ...inputBase }) });
  const file = new TextEncoder().encode("export const reviewed = true;\n");
  const index = new TextEncoder().encode('[{"entryId":"sealed-file","path":"reviewed.ts"}]');
  const materialized = createBundleV1(input.inputDigest, [{ kind: "blob", bytes: file }, { kind: "callsite_index", bytes: index }], parseTimestamp("2027-01-01T00:00:00.000Z"));
  const manifest = materialized.bundle.entries.find((entry) => entry.kind === "callsite_index");
  if (manifest === undefined) throw new Error("Expected sealed callsite index");
  const tool = new BundleTool({
    readerId: runId,
    inputDigest: input.inputDigest,
    rootDigest: materialized.bundle.rootDigest,
    allowedEntryKinds: ["callsite_index"],
    allowedEntryIds: [manifest.entryId],
    maxChunkBytes: 1_048_576,
    maxTotalBytes: 16_777_216,
    expiresAt: materialized.bundle.expiresAt,
  }, materialized.bundle, input, materialized.entries, () => new Date(requestedAt));

  expect(tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: manifest.entryId, offset: 0, length: index.byteLength } })).toMatchObject({
    status: "ok",
    entryId: manifest.entryId,
    base64Bytes: Buffer.from(index).toString("base64"),
  });
});
test("CI and branch-protection evidence are separately sealed and readable only through their descriptors", () => {
  const inputBase = parseReviewInput({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: 7,
    headSha,
    baseSha,
    requestedAt,
    perspectives: ["security"],
  });
  const input = parseReviewInputV1({ schemaVersion: 1, ...inputBase, inputDigest: reviewInputDigest({ schemaVersion: 1, ...inputBase }) });
  const ci = new TextEncoder().encode(JSON.stringify({ headSha, checks: [{ name: "CI", bucket: "pass" }] }));
  const protection = new TextEncoder().encode(JSON.stringify({ headSha, requiredChecks: ["CI"] }));
  const materialized = createBundleV1(input.inputDigest, [{ kind: "ci", bytes: ci }, { kind: "protection", bytes: protection }], parseTimestamp("2027-01-01T00:00:00.000Z"));
  const entries = Object.fromEntries(materialized.bundle.entries.map((entry) => [entry.kind, entry]));
  const ciEntry = entries.ci;
  const protectionEntry = entries.protection;
  if (ciEntry === undefined || protectionEntry === undefined) throw new Error("Expected sealed CI and protection entries");
  const tool = new BundleTool({
    readerId: runId,
    inputDigest: input.inputDigest,
    rootDigest: materialized.bundle.rootDigest,
    allowedEntryKinds: ["ci", "protection"],
    allowedEntryIds: [ciEntry.entryId, protectionEntry.entryId],
    maxChunkBytes: 1_048_576,
    maxTotalBytes: 16_777_216,
    expiresAt: materialized.bundle.expiresAt,
  }, materialized.bundle, input, materialized.entries, () => new Date(requestedAt));

  expect(tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: ciEntry.entryId, offset: 0, length: ci.byteLength } })).toMatchObject({ status: "ok", entryId: ciEntry.entryId });
  expect(tool.call({ tool: "parang_bundle_read", callIndex: 1, op: "read", args: { entryId: protectionEntry.entryId, offset: 0, length: protection.byteLength } })).toMatchObject({ status: "ok", entryId: protectionEntry.entryId });
});
