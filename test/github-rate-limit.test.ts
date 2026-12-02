import { expect, test } from "bun:test";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import {
  classifyGhError,
  GhRateLimitedError,
  MAX_PROVIDER_TEXT_BLOCK_MS,
  MAX_RATE_LIMIT_BLOCK_MS,
  type RateLimitDeadline,
  RateLimitGate,
  rateLimitDeadline,
} from "../src/github-user/rate-limit.js";

/** The deadline the gate receives for a value matched out of the provider's text. */
const textDeadline = (untilMs: number): RateLimitDeadline =>
  rateLimitDeadline(new GhRateLimitedError("secondary", untilMs));

/** The deadline the gate receives for a locally inferred reset epoch, or for none. */
const inferredDeadline = (untilMs?: number): RateLimitDeadline =>
  rateLimitDeadline(new GhRateLimitedError("secondary"), untilMs);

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

test("a repository or branch name with rate-limit words in it is no rate limit; GitHub's own phrases are", () => {
  for (const name of ["acme/express-rate-limit", "acme/abuse-rate-limit", "acme/rate-limit-exceeded"]) {
    const notFound = `GraphQL: Could not resolve to a Repository with the name '${name}'. (repository)`;
    expect(classifyGhError(new GhApiError(1, notFound))).toBeUndefined();
    expect(
      classifyGhError(
        new GhApiError(1, notFound, JSON.stringify({ errors: [{ type: "NOT_FOUND", message: notFound }] })),
      ),
    ).toBeUndefined();
    expect(
      classifyGhError(new GhApiError(1, `HTTP 404: Not Found (https://api.github.com/repos/${name}/pulls/7)`)),
    ).toBeUndefined();
  }
  expect(classifyGhError(new GhApiError(1, "GraphQL: API rate limit exceeded for user ID 123."))).toMatchObject({
    kind: "graphql_primary",
  });
  expect(classifyGhError({ errors: [{ type: "RATE_LIMITED", message: "rate limited" }] })).toMatchObject({
    kind: "graphql_primary",
  });
  expect(
    classifyGhError(
      new GhApiError(1, "HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes."),
    ),
  ).toMatchObject({ kind: "secondary" });
  expect(classifyGhError(new GhApiError(1, "HTTP 429: Too Many Requests"))).toMatchObject({ kind: "rest_primary" });
});

test("rate-limit gate fails fast and resets after a successful probe", () => {
  const gate = new RateLimitGate();
  const failure = new GhRateLimitedError("graphql_primary");
  const blockedUntil = gate.recordBlocked(failure.kind, textDeadline(Date.now() + 60_000));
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
  pending.get("api")!({ exitCode: 1, stdout: "", stderr: "API rate limit exceeded; Retry-After: 30" });
  const shortError = await shorter;
  expect(shortError).toBeInstanceOf(GhRateLimitedError);
  expect(shortError).toMatchObject({ kind: "rest_primary", retryAtMs: longError.retryAtMs });
  await expect(gateway.run(["blocked"])).rejects.toMatchObject({
    kind: "secondary",
    retryAtMs: longError.retryAtMs,
  });
});

test.each([
  "getPullRequestChecks",
  "getPullRequestRestChecks",
  "getPullRequestGraphQlChecks",
] as const)("%s GraphQL selection rate errors trip the gateway", async (method) => {
  const resetSeconds = Math.floor(Date.now() / 1_000) + 600;
  const gateway = createGhGateway({ kind: "github_user", token: "fixture" }, async ({ args }) => ({
    exitCode: 0,
    stdout:
      args[1] === "rate_limit"
        ? JSON.stringify({ resources: { graphql: { reset: resetSeconds } } })
        : JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "rate limit exceeded" }] }),
    stderr: "",
  }));
  await expect(gateway[method]!({ owner: "example", repo: "fixture", number: 1 })).rejects.toMatchObject({
    kind: "graphql_primary",
    retryAtMs: resetSeconds * 1_000,
  });
  await expect(gateway.run(["blocked"])).rejects.toThrow(GhRateLimitedError);
});

test("concurrent rate limits cannot shorten an existing block", () => {
  const gate = new RateLimitGate();
  const now = 1_000;
  expect(gate.recordBlocked("secondary", textDeadline(now + 300_000), now)).toBe(now + 300_000);
  expect(gate.recordBlocked("rest_primary", textDeadline(now + 30_000), now)).toBe(now + 300_000);
  expect(gate.recordBlocked("rest_primary", textDeadline(now - 1), now)).toBe(now + 300_000);
  expect(gate.blockedUntil()).toBe(now + 300_000);
  try {
    gate.assertOpen(now + 30_000);
    throw new Error("expected gate to stay blocked");
  } catch (error) {
    expect(error).toBeInstanceOf(GhRateLimitedError);
    expect(error).toMatchObject({ kind: "secondary", retryAtMs: now + 300_000 });
  }
  expect(gate.recordBlocked("graphql_primary", textDeadline(now + 600_000), now)).toBe(now + 600_000);
  expect(() => gate.assertOpen(now + 300_000)).toThrow(GhRateLimitedError);
  expect(() => gate.assertOpen(now + 600_000)).not.toThrow();
});

test("a two-hour provider-text deadline is honored verbatim", () => {
  const gate = new RateLimitGate();
  const now = 1_000;
  const twoHours = 2 * 60 * 60_000;
  expect(gate.recordBlocked("secondary", textDeadline(now + twoHours), now)).toBe(now + twoHours);
  expect(gate.isBlocked(now + twoHours - 1)).toBe(true);
  expect(() => gate.assertOpen(now + twoHours - 1)).toThrow(GhRateLimitedError);
  expect(gate.isBlocked(now + twoHours)).toBe(false);
  expect(() => gate.assertOpen(now + twoHours)).not.toThrow();
});

test("a provider-text deadline past one hour and inside the ceiling is honored verbatim", () => {
  const now = 1_000;
  const twoHours = 2 * 60 * 60_000;
  expect(MAX_PROVIDER_TEXT_BLOCK_MS).toBeGreaterThan(twoHours);
  for (const kind of ["rest_primary", "graphql_primary"] as const) {
    const gate = new RateLimitGate();
    expect(gate.recordBlocked(kind, textDeadline(now + twoHours), now)).toBe(now + twoHours);
    expect(() => gate.assertOpen(now + MAX_RATE_LIMIT_BLOCK_MS)).toThrow(GhRateLimitedError);
    expect(() => gate.assertOpen(now + twoHours)).not.toThrow();
  }
});

test("a provider-text deadline beyond the documented ceiling is clamped and the gate reopens there", () => {
  const now = 1_000;
  const day = 24 * 60 * 60_000;
  expect(MAX_PROVIDER_TEXT_BLOCK_MS).toBeGreaterThanOrEqual(6 * 60 * 60_000);
  expect(MAX_PROVIDER_TEXT_BLOCK_MS).toBeLessThanOrEqual(day);
  const gate = new RateLimitGate();
  expect(gate.recordBlocked("secondary", textDeadline(now + 365 * day), now)).toBe(now + MAX_PROVIDER_TEXT_BLOCK_MS);
  expect(gate.blockedUntil()).toBe(now + MAX_PROVIDER_TEXT_BLOCK_MS);
  expect(() => gate.assertOpen(now + MAX_PROVIDER_TEXT_BLOCK_MS - 1)).toThrow(GhRateLimitedError);
  expect(() => gate.assertOpen(now + MAX_PROVIDER_TEXT_BLOCK_MS)).not.toThrow();
  // Repeated absurd values may re-record at most one ceiling each and cannot walk the maximum out further.
  const repeated = new RateLimitGate();
  repeated.recordBlocked("secondary", textDeadline(now + 365 * day), now);
  expect(repeated.recordBlocked("secondary", textDeadline(now + 365 * day), now + 1)).toBe(
    now + 1 + MAX_PROVIDER_TEXT_BLOCK_MS,
  );
  expect(repeated.recordBlocked("rest_primary", textDeadline(now + 999_999_999_000), now + 2)).toBe(
    now + 2 + MAX_PROVIDER_TEXT_BLOCK_MS,
  );
  expect(repeated.blockedUntil()! - (now + 2)).toBe(MAX_PROVIDER_TEXT_BLOCK_MS);
});

test("a later provider-text deadline cannot shorten an existing longer block", () => {
  const gate = new RateLimitGate();
  const now = 1_000;
  const twoHours = 2 * 60 * 60_000;
  expect(gate.recordBlocked("secondary", textDeadline(now + twoHours), now)).toBe(now + twoHours);
  expect(gate.recordBlocked("rest_primary", textDeadline(now + 30 * 60_000), now + 60_000)).toBe(now + twoHours);
  expect(gate.recordBlocked("graphql_primary", textDeadline(now - 1), now + 60_000)).toBe(now + twoHours);
  expect(gate.blockedUntil()).toBe(now + twoHours);
  try {
    gate.assertOpen(now + twoHours - 1);
    throw new Error("expected gate to stay blocked");
  } catch (error) {
    expect(error).toBeInstanceOf(GhRateLimitedError);
    expect(error).toMatchObject({ kind: "secondary", retryAtMs: now + twoHours });
  }
});

test("an inferred quota deadline cannot pin the gate beyond one hour", () => {
  const gate = new RateLimitGate();
  const now = 1_000;
  const day = 24 * 60 * 60_000;
  expect(gate.recordBlocked("rest_primary", inferredDeadline(now + day), now)).toBe(now + MAX_RATE_LIMIT_BLOCK_MS);
  expect(gate.blockedUntil()).toBe(now + MAX_RATE_LIMIT_BLOCK_MS);
  expect(() => gate.assertOpen(now + MAX_RATE_LIMIT_BLOCK_MS - 1)).toThrow(GhRateLimitedError);
  expect(() => gate.assertOpen(now + MAX_RATE_LIMIT_BLOCK_MS)).not.toThrow();
  expect(gate.recordBlocked("secondary", inferredDeadline(now + day), now + 30_000)).toBe(
    now + 30_000 + MAX_RATE_LIMIT_BLOCK_MS,
  );
  expect(gate.recordBlocked("graphql_primary", inferredDeadline(now + day * 2), now + 90_000)).toBe(
    now + 90_000 + MAX_RATE_LIMIT_BLOCK_MS,
  );
  const absent = new RateLimitGate().recordBlocked("rest_primary", inferredDeadline(), now);
  expect(absent).toBeGreaterThan(now);
  expect(absent).toBeLessThanOrEqual(now + 15 * 60_000);
});

test("a block deadline cannot pair one source with the other source's deadline", () => {
  const gate = new RateLimitGate();
  const now = 1_000;
  // Only rateLimitDeadline() may pair provenance with a deadline; a hand-written pair must not compile.
  // @ts-expect-error - RateLimitDeadline is branded, so a literal cannot claim the provider source over an epoch.
  const mixed: RateLimitDeadline = { source: "provider_text", untilMs: now + 3 * 60 * 60_000 };
  // If the brand regressed, tsc reports the directive as unused and `bun run check` fails.
  expect(gate.recordBlocked("rest_primary", mixed, now)).toBe(now + 3 * 60 * 60_000);
});

test("gateway honors a two-hour provider-text secondary deadline verbatim", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "fixture" }, async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "secondary rate limit exceeded; Retry-After: 7200",
  }));
  const before = Date.now();
  const failure = (await gateway.run(["api", "user"]).catch((error: unknown) => error)) as GhRateLimitedError;
  expect(failure).toBeInstanceOf(GhRateLimitedError);
  expect(failure.kind).toBe("secondary");
  const deadline = failure.retryAtMs!;
  expect(deadline - before).toBeGreaterThanOrEqual(2 * 60 * 60_000);
  expect(deadline - before).toBeLessThan(2 * 60 * 60_000 + 5_000);
  expect(gateway.rateLimitGate?.blockedUntil()).toBe(deadline);
  expect(() => gateway.rateLimitGate!.assertOpen(deadline - 1)).toThrow(GhRateLimitedError);
  expect(() => gateway.rateLimitGate!.assertOpen(deadline)).not.toThrow();
});

test("a gateway provider-text deadline beyond the ceiling still reopens at the ceiling", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "fixture" }, async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "secondary rate limit exceeded; Retry-After: 31536000",
  }));
  const before = Date.now();
  const failure = (await gateway.run(["api", "user"]).catch((error: unknown) => error)) as GhRateLimitedError;
  expect(failure).toMatchObject({ kind: "secondary" });
  const deadline = failure.retryAtMs!;
  expect(deadline - before).toBeLessThanOrEqual(MAX_PROVIDER_TEXT_BLOCK_MS + 5_000);
  expect(deadline - before).toBeGreaterThan(MAX_PROVIDER_TEXT_BLOCK_MS - 5_000);
  expect(() => gateway.rateLimitGate!.assertOpen(deadline - 1)).toThrow(GhRateLimitedError);
  expect(() => gateway.rateLimitGate!.assertOpen(deadline)).not.toThrow();
});

test("a gateway-inferred reset epoch beyond one hour stays bounded", async () => {
  const resetSeconds = Math.floor(Date.now() / 1_000) + 3 * 60 * 60;
  const gateway = createGhGateway({ kind: "github_user", token: "fixture" }, async ({ args }) => ({
    exitCode: 0,
    stdout:
      args[1] === "rate_limit"
        ? JSON.stringify({ resources: { graphql: { reset: resetSeconds } } })
        : JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "rate limit exceeded" }] }),
    stderr: "",
  }));
  const before = Date.now();
  const failure = (await gateway.getPullRequestGraphQlChecks!({ owner: "example", repo: "fixture", number: 1 }).catch(
    (error: unknown) => error,
  )) as GhRateLimitedError;
  expect(failure).toMatchObject({ kind: "graphql_primary" });
  expect(failure.retryAtMs! - before).toBeLessThanOrEqual(MAX_RATE_LIMIT_BLOCK_MS + 10_000);
  expect(failure.retryAtMs! - before).toBeGreaterThan(MAX_RATE_LIMIT_BLOCK_MS - 10_000);
});
