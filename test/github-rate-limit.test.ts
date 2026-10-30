import { expect, test } from "bun:test";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import { classifyGhError, GhRateLimitedError, RateLimitGate } from "../src/github-user/rate-limit.js";

test("classifies GraphQL and REST rate-limit responses", () => {
  expect(classifyGhError({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] })).toMatchObject({
    kind: "graphql_primary",
  });
  expect(classifyGhError(new GhApiError(403, "API rate limit exceeded"))).toMatchObject({ kind: "rest_primary" });
  expect(classifyGhError(new GhApiError(403, "secondary rate limit; Retry-After: 12"))).toMatchObject({
    kind: "secondary",
  });
  expect(classifyGhError(new Error("bad credentials"))).toBeUndefined();
});

test("rate-limit gate fails fast and resets after a successful probe", () => {
  const gate = new RateLimitGate();
  const failure = new GhRateLimitedError("graphql_primary");
  const blockedUntil = gate.recordBlocked(failure.kind, Date.now() + 60_000);
  expect(blockedUntil).toBeGreaterThan(Date.now());
  expect(() => gate.assertOpen()).toThrow(GhRateLimitedError);
  gate.recordSuccess();
  expect(gate.blockedUntil()).toBeUndefined();
  expect(() => gate.assertOpen()).not.toThrow();
});

test("concurrent rate limits cannot shorten an existing block", () => {
  const gate = new RateLimitGate();
  const now = 1_000;
  expect(gate.recordBlocked("secondary", now + 300_000, now)).toBe(now + 300_000);
  expect(gate.recordBlocked("rest_primary", now + 30_000, now)).toBe(now + 300_000);
  expect(gate.recordBlocked("rest_primary", now - 1, now)).toBe(now + 300_000);
  expect(gate.blockedUntil()).toBe(now + 300_000);
  try {
    gate.assertOpen(now + 30_000);
    throw new Error("expected gate to stay blocked");
  } catch (error) {
    expect(error).toBeInstanceOf(GhRateLimitedError);
    expect(error).toMatchObject({ kind: "secondary", retryAtMs: now + 300_000 });
  }
  expect(gate.recordBlocked("graphql_primary", now + 600_000, now)).toBe(now + 600_000);
  expect(() => gate.assertOpen(now + 300_000)).toThrow(GhRateLimitedError);
  expect(() => gate.assertOpen(now + 600_000)).not.toThrow();
});
