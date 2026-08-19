import { expect, test } from "bun:test";

import { parseHex, parseUuid } from "../src/contracts/schema-primitives.js";
import type { GjcPromptV1 } from "../contracts/review-policy-v1/prompts.js";
import type { GjcReviewExecutorAdapter, GjcReviewExecutorRequest } from "../src/providers/gjc-review-executor.js";
import type { SealedEvidenceTool } from "../src/review/types.js";
import { createReviewWideBudget } from "../src/workers/review.js";
import { runGjcPrimaryReview } from "../src/workers/gjc-review.js";

const expectedOutput = Object.freeze({
  runId: parseUuid("123e4567-e89b-42d3-a456-426614174000"),
  inputDigest: parseHex("a".repeat(64), 64, 64),
  headSha: parseHex("14e5d9bf571126fece88f737cb8e67ab2b3e43db", 40, 40),
  baseSha: parseHex("24e5d9bf571126fece88f737cb8e67ab2b3e43db", 40, 40),
});

const tool: SealedEvidenceTool = {
  name: "parang_bundle_read",
  call: () => ({ status: "ok" }),
  transcript: () => ({ calls: [] }),
  transcriptDigest: () => "b".repeat(64),
};

function output(request: GjcReviewExecutorRequest, metadata = expectedOutput): string {
  return JSON.stringify({
    schemaVersion: 1,
    ...metadata,
    kind: "primary",
    payload: { perspectiveId: request.routeId, completion: "COMPLETE", findings: [], limitations: [] },
  });
}

function dependencies(
  executor: GjcReviewExecutorAdapter,
  overrides: Partial<Parameters<typeof runGjcPrimaryReview>[0]> = {},
) {
  const prompts = new Map<string, GjcPromptV1>();
  return {
    executor,
    isCurrent: async () => true,
    expectedOutput,
    buildPrompt: async (routeId: "P1" | "P2" | "P3" | "P4" | "P5") => {
      const prompt = Object.freeze({ system: `system-${routeId}`, user: `user-${routeId}` });
      prompts.set(routeId, prompt);
      return prompt;
    },
    toolForRoute: () => tool,
    ...overrides,
    prompts,
  };
}

test("runs direct SDK primaries in canonical order and forwards structured prompts and sealed tools", async () => {
  const requests: GjcReviewExecutorRequest[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      requests.push(request);
      return { kind: "success", output: output(request) };
    },
  };
  const deps = dependencies(executor);
  const result = await runGjcPrimaryReview(deps);

  expect(result.kind).toBe("completed");
  expect(requests.map((request) => request.routeId)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
  expect(requests.map((request) => request.prompt)).toEqual([
    { system: "system-P1", user: "user-P1" },
    { system: "system-P2", user: "user-P2" },
    { system: "system-P3", user: "user-P3" },
    { system: "system-P4", user: "user-P4" },
    { system: "system-P5", user: "user-P5" },
  ]);
  expect(requests.every((request) => request.tool === tool)).toBe(true);
  expect(requests.every((request) => request.outputBinding === expectedOutput)).toBe(true);
  expect(requests.every((request) => request.invocation !== undefined)).toBe(true);
});

test("fails closed when currentness changes between primary routes", async () => {
  const routes: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      return { kind: "success", output: output(request) };
    },
  };
  let checks = 0;
  const result = await runGjcPrimaryReview(dependencies(executor, {
    isCurrent: async () => {
      checks++;
      return checks < 4;
    },
  }));

  expect(result).toMatchObject({ kind: "stale" });
  expect(routes).toEqual(["P1"]);
});

test("rejects output bound to a different review context without invoking another route", async () => {
  const routes: string[] = [];
  const wrongMetadata = { ...expectedOutput, inputDigest: parseHex("c".repeat(64), 64, 64) };
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      return { kind: "success", output: output(request, wrongMetadata) };
    },
  };
  const result = await runGjcPrimaryReview(dependencies(executor));

  expect(result).toMatchObject({ kind: "exhausted", routeId: "P1" });
  expect(routes).toEqual(["P1"]);
});

test("maps primary prompt construction overflow to an exhausted route", async () => {
  const routes: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      return { kind: "success", output: output(request) };
    },
  };
  const result = await runGjcPrimaryReview(dependencies(executor, {
    buildPrompt: async () => { throw new RangeError("GJC inter-stage data exceeds limit"); },
  }));

  expect(result).toMatchObject({ kind: "exhausted", routeId: "P1", attempts: [{ routeId: "P1", kind: "exhausted" }] });
  expect(routes).toEqual([]);
});

test("honors the shared review-wide route budget", async () => {
  const routes: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      return { kind: "success", output: output(request) };
    },
  };
  const budget = createReviewWideBudget(Date.now() + 60_000, 1);
  try {
    const result = await runGjcPrimaryReview(dependencies(executor, { budget }));
    expect(result).toMatchObject({ kind: "exhausted", routeId: "P2", attempts: [{ routeId: "P1", kind: "success" }] });
    expect(routes).toEqual(["P1"]);
    expect(budget.remainingRouteAttempts).toBe(0);
  } finally {
    budget.dispose();
  }
});

test("preserves transient direct SDK failures as retryable route outcomes", async () => {
  const result = await runGjcPrimaryReview(dependencies({
    invoke: async () => ({ kind: "transient", diagnosticCode: "response_failed" }),
  }));

  expect(result).toMatchObject({
    kind: "transient",
    routeId: "P1",
    attempts: [{ routeId: "P1", kind: "transient", diagnosticCode: "response_failed" }],
  });
});

test("converts a thrown direct transport failure into a transient route outcome", async () => {
  const result = await runGjcPrimaryReview(dependencies({
    invoke: async () => { throw new Error("transport unavailable"); },
  }));

  expect(result).toMatchObject({ kind: "transient", routeId: "P1", attempts: [{ kind: "transient", diagnosticCode: "response_failed" }] });
});
