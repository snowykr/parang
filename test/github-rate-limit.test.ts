import { expect, test } from "bun:test";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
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
  gate.recordSuccess(gate.generation());
  expect(gate.blockedUntil()).toBeUndefined();
  expect(() => gate.assertOpen()).not.toThrow();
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
