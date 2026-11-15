import { expect, test } from "bun:test";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import {
  classifyGhError,
  GhRateLimitedError,
  MAX_RATE_LIMIT_BLOCK_MS,
  RateLimitGate,
} from "../src/github-user/rate-limit.js";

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
  gate.recordSuccess(gate.generation());
  expect(gate.blockedUntil()).toBeUndefined();
  expect(() => gate.assertOpen()).not.toThrow();
});

test("overlapping gateway responses preserve the effective rate limit deadline", async () => {
  const pending = new Map<string, (result: { exitCode: number; stdout: string; stderr: string }) => void>();
  const gateway = createGhGateway(
    { kind: "github_user", token: "fixture" },
    ({ args }) => new Promise((resolve) => pending.set(args[0]!, resolve)),
  );
  const success = gateway.run(["success"]);
  const longer = gateway.run(["longer"]).catch((error: unknown) => error);
  const shorter = gateway.run(["shorter"]).catch((error: unknown) => error);
  pending.get("longer")!({ exitCode: 1, stdout: "", stderr: "secondary rate limit; Retry-After: 600" });
  const longError = await longer;
  expect(longError).toBeInstanceOf(GhRateLimitedError);
  const deadline = (longError as GhRateLimitedError).retryAtMs;
  expect(deadline).toBeDefined();
  pending.get("success")!({ exitCode: 0, stdout: "ok", stderr: "" });
  await success;
  expect(gateway.rateLimitGate?.blockedUntil()).toBe(deadline);
  pending.get("shorter")!({ exitCode: 1, stdout: "", stderr: "API rate limit exceeded; Retry-After: 30" });
  const shortError = await shorter;
  expect(shortError).toBeInstanceOf(GhRateLimitedError);
  expect((shortError as GhRateLimitedError).kind).toBe("rest_primary");
  expect((shortError as GhRateLimitedError).retryAtMs).toBe(deadline);
  await expect(gateway.run(["blocked"])).rejects.toThrow(GhRateLimitedError);
  expect(pending.has("blocked")).toBe(false);
});

test("a failure arriving after an overlapping success still blocks the gateway", async () => {
  const pending = new Map<string, (result: { exitCode: number; stdout: string; stderr: string }) => void>();
  const gateway = createGhGateway(
    { kind: "github_user", token: "fixture" },
    ({ args }) => new Promise((resolve) => pending.set(args[0]!, resolve)),
  );
  const success = gateway.run(["success"]);
  const failure = gateway.run(["failure"]).catch((error: unknown) => error);
  pending.get("success")!({ exitCode: 0, stdout: "ok", stderr: "" });
  await success;
  pending.get("failure")!({ exitCode: 1, stdout: "", stderr: "secondary rate limit; Retry-After: 30" });
  expect(await failure).toBeInstanceOf(GhRateLimitedError);
  await expect(gateway.run(["blocked"])).rejects.toThrow(GhRateLimitedError);
});

test("wrapped gateway failures retain the controlling rate limit kind and deadline", async () => {
  const pending = new Map<string, (result: { exitCode: number; stdout: string; stderr: string }) => void>();
  const gateway = createGhGateway(
    { kind: "github_user", token: "fixture" },
    ({ args }) => new Promise((resolve) => pending.set(args[0]!, resolve)),
  );
  const longer = gateway.run(["longer"]).catch((error: unknown) => error);
  const shorter = gateway
    .getPullRequestChecks({ owner: "example", repo: "fixture", number: 1 })
    .catch((error: unknown) => error);
  pending.get("longer")!({ exitCode: 1, stdout: "", stderr: "secondary rate limit; Retry-After: 600" });
  const longError = (await longer) as GhRateLimitedError;
  pending.get("pr")!({ exitCode: 1, stdout: "", stderr: "API rate limit exceeded; Retry-After: 30" });
  const shortError = await shorter;
  expect(shortError).toBeInstanceOf(GhRateLimitedError);
  expect(shortError).toMatchObject({ kind: "rest_primary", retryAtMs: longError.retryAtMs });
  await expect(gateway.run(["blocked"])).rejects.toMatchObject({
    kind: "secondary",
    retryAtMs: longError.retryAtMs,
  });
});

test("GraphQL payload rate errors still trip the gateway", async () => {
  const resetSeconds = Math.floor(Date.now() / 1_000) + 600;
  const gateway = createGhGateway({ kind: "github_user", token: "fixture" }, async ({ args }) => ({
    exitCode: 0,
    stdout:
      args[1] === "rate_limit"
        ? JSON.stringify({ resources: { graphql: { reset: resetSeconds } } })
        : JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "rate limit exceeded" }] }),
    stderr: "",
  }));
  await expect(
    gateway.getPullRequestGraphQlChecks!({ owner: "example", repo: "fixture", number: 1 }),
  ).rejects.toMatchObject({
    kind: "graphql_primary",
    retryAtMs: resetSeconds * 1_000,
  });
  await expect(gateway.run(["blocked"])).rejects.toThrow(GhRateLimitedError);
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

test("a far-future quota deadline cannot pin the gate beyond one hour", () => {
  const gate = new RateLimitGate();
  const now = 1_000;
  const day = 24 * 60 * 60_000;
  expect(gate.recordBlocked("rest_primary", now + day, now)).toBe(now + MAX_RATE_LIMIT_BLOCK_MS);
  expect(gate.blockedUntil()).toBe(now + MAX_RATE_LIMIT_BLOCK_MS);
  expect(() => gate.assertOpen(now + MAX_RATE_LIMIT_BLOCK_MS - 1)).toThrow(GhRateLimitedError);
  expect(() => gate.assertOpen(now + MAX_RATE_LIMIT_BLOCK_MS)).not.toThrow();
  expect(gate.recordBlocked("secondary", now + day, now + 30_000)).toBe(now + 30_000 + MAX_RATE_LIMIT_BLOCK_MS);
});
