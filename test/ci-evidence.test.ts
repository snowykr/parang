import { expect, test } from "bun:test";

import { createBundleV1, validateBundleEvidence } from "../src/contracts/bundle.js";
import { parseHex, parseTimestamp, parseUuid } from "../src/contracts/schemas.js";

const inputDigest = parseHex("a".repeat(64), 64, 64);
const headSha = "b".repeat(40);
const expiresAt = parseTimestamp("2027-01-01T00:00:00.000Z");

test("CI and protection evidence remain sealed, typed, and explicitly bound to the reviewed head", () => {
  const ci = new TextEncoder().encode(JSON.stringify({ headSha, checks: [{ name: "CI", bucket: "pass" }] }));
  const protection = new TextEncoder().encode(JSON.stringify({ headSha, requiredChecks: ["CI"] }));
  const materialized = createBundleV1(inputDigest, [{ kind: "ci", bytes: ci }, { kind: "protection", bytes: protection }], expiresAt);
  const ciEntry = materialized.bundle.entries.find((entry) => entry.kind === "ci");
  const protectionEntry = materialized.bundle.entries.find((entry) => entry.kind === "protection");
  if (ciEntry === undefined || protectionEntry === undefined) throw new Error("Expected sealed CI and protection entries");

  expect(JSON.parse(Buffer.from(materialized.entries.get(ciEntry.entryId)!.bytes).toString("utf8"))).toMatchObject({ headSha });
  expect(JSON.parse(Buffer.from(materialized.entries.get(protectionEntry.entryId)!.bytes).toString("utf8"))).toMatchObject({ headSha });
  expect(() => validateBundleEvidence({
    evidenceId: parseUuid("11111111-1111-4111-8111-111111111111"), kind: "ci", entryId: ciEntry.entryId,
    digest: ciEntry.digest, verifiedAt: parseTimestamp("2026-01-01T00:00:00.000Z"),
  }, materialized.bundle, materialized.entries)).not.toThrow();
  expect(() => validateBundleEvidence({
    evidenceId: parseUuid("22222222-2222-4222-8222-222222222222"), kind: "ci", entryId: protectionEntry.entryId,
    digest: protectionEntry.digest, verifiedAt: parseTimestamp("2026-01-01T00:00:00.000Z"),
  }, materialized.bundle, materialized.entries)).toThrow("does not match bundle entry");
});
