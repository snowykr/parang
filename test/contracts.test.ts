import { expect, test } from "bun:test";
import { canonicalizeJson, canonicalJsonSha256 } from "../src/contracts/canonical.js";
import { parseApplicability, parseReviewInput } from "../src/contracts/schemas.js";

test("canonical JSON sorts keys and produces a stable digest", () => {
  expect(canonicalizeJson({ b: 2, a: [true, -0] })).toBe('{"a":[true,0],"b":2}');
  expect(canonicalJsonSha256({ b: 2, a: 1 })).toBe("43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777");
});

test("schemas reject unknown fields and invalid applicability", () => {
  expect(() => parseReviewInput({
    repository: { owner: "acme", name: "widget", extra: true },
    pullRequestNumber: 1,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    requestedAt: "2026-01-02T03:04:05.678Z",
    perspectives: ["security"],
  })).toThrow("contains unknown field extra");
  expect(() => parseApplicability({ applicable: false })).toThrow("is required when not applicable");
  expect(() => parseApplicability({ applicable: true, reason: "unneeded" })).toThrow("is only allowed when not applicable");
});
