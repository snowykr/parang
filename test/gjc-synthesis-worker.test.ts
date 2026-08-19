import { expect, test } from "bun:test";

import type { GjcPromptV1 } from "../contracts/review-policy-v1/prompts.js";
import { parseHex, parseUuid } from "../src/contracts/schema-primitives.js";
import type { GjcReviewExecutorAdapter, GjcReviewExecutorRequest } from "../src/providers/gjc-review-executor.js";
import type { SealedEvidenceTool } from "../src/review/types.js";
import { createReviewWideBudget } from "../src/workers/review.js";
import { runGjcPrimaryReview } from "../src/workers/gjc-review.js";
import { runGjcSynthesis } from "../src/workers/gjc-synthesis.js";

const expectedOutput = Object.freeze({
  runId: parseUuid("123e4567-e89b-42d3-a456-426614174000"),
  inputDigest: parseHex("a".repeat(64), 64, 64),
  headSha: parseHex("14e5d9bf571126fece88f737cb8e67ab2b3e43db", 40, 40),
  baseSha: parseHex("24e5d9bf571126fece88f737cb8e67ab2b3e43db", 40, 40),
});

const candidateId = "10000000-0000-4000-8000-000000000001";
const otherCandidateId = "10000000-0000-4000-8000-000000000002";
const candidate = {
  id: candidateId,
  claim: "candidate claim",
  description: "candidate description",
  path: "src/example.ts",
  range: { start: 1, end: 1 },
  evidence: [],
  impact: "candidate impact",
  requiredFix: "candidate fix",
  priority: "P1",
  confidence: 0.8,
  evidenceIds: [],
};

const tool: SealedEvidenceTool = {
  name: "parang_bundle_read",
  call: () => ({ status: "ok" }),
  transcript: () => ({ calls: [] }),
  transcriptDigest: () => "b".repeat(64),
};

function prompt(route: string): GjcPromptV1 {
  return Object.freeze({ system: `system-${route}`, user: `user-${route}` });
}

function envelope(request: GjcReviewExecutorRequest, payload: unknown, metadata = expectedOutput): string {
  const kind = request.routeId === "Challenger1" ? "challenger1" : request.routeId === "Challenger2" ? "challenger2" : "synthesizer";
  return JSON.stringify({ schemaVersion: 1, ...metadata, kind, payload });
}

function challengerOnePayload(missedFindings: readonly unknown[] = [candidate]) {
  return { results: [], missedFindings };
}

function challengerTwoPayload(id = candidateId) {
  return {
    result: {
      candidateId: id,
      disposition: "CONFIRM",
      confidence: 0.9,
      duplicateOf: null,
      oldPriority: null,
      newPriority: null,
      rationale: "confirmed",
      evidenceIds: [],
    },
  };
}

function candidates(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...candidate,
    id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  }));
}

function dependencies(
  executor: GjcReviewExecutorAdapter,
  overrides: Partial<Parameters<typeof runGjcSynthesis>[0]> = {},
) {
  const requests: GjcReviewExecutorRequest[] = [];
  const tools: { routeId: string; sessionId?: string }[] = [];
  const base = {
    executor: {
      invoke: async (request: GjcReviewExecutorRequest) => {
        requests.push(request);
        return executor.invoke(request);
      },
    },
    isCurrent: async () => true,
    expectedOutput,
    primary: new Map(),
    buildChallengerOnePrompt: async () => prompt("Challenger1"),
    buildChallengerTwoPrompts: async (challenge: { missedFindings: readonly { id: string }[] }) => challenge.missedFindings.map((finding) => ({ candidateId: finding.id, prompt: prompt(`Challenger2-${finding.id}`) })),
    buildSynthesizerPrompt: async () => prompt("Synthesizer"),
    toolForRoute: (routeId: "Challenger1" | "Challenger2" | "Synthesizer", sessionId?: string) => {
      tools.push(sessionId === undefined ? { routeId } : { routeId, sessionId });
      return tool;
    },
    ...overrides,
  };
  return { ...base, requests, tools };
}

test("runs direct SDK synthesis stages in canonical order with structured prompts and sealed tools", async () => {
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      if (request.routeId === "Challenger1") return { kind: "success", output: envelope(request, challengerOnePayload()) };
      if (request.routeId === "Challenger2") return { kind: "success", output: envelope(request, challengerTwoPayload()) };
      return { kind: "success", output: envelope(request, { summary: "No blocker.", limitations: [] }) };
    },
  };
  const deps = dependencies(executor);
  const result = await runGjcSynthesis(deps);

  expect(result.kind).toBe("completed");
  expect(deps.requests.map((request) => request.routeId)).toEqual(["Challenger1", "Challenger2", "Synthesizer"]);
  expect(deps.requests.map((request) => request.prompt)).toEqual([prompt("Challenger1"), prompt(`Challenger2-${candidateId}`), prompt("Synthesizer")]);
  expect(deps.requests.every((request) => request.tool === tool)).toBe(true);
  expect(deps.requests.every((request) => request.outputBinding === expectedOutput)).toBe(true);
  expect(deps.requests.every((request) => request.invocation !== undefined)).toBe(true);
  expect(deps.tools).toEqual([
    { routeId: "Challenger1" },
    { routeId: "Challenger2", sessionId: candidateId },
    { routeId: "Synthesizer" },
  ]);
});

test("maps inter-stage prompt construction overflow to an exhausted route", async () => {
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => ({ kind: "success", output: envelope(request, challengerOnePayload()) }),
  };
  const deps = dependencies(executor, {
    buildChallengerOnePrompt: async () => { throw new RangeError("GJC inter-stage data exceeds limit"); },
  });
  const result = await runGjcSynthesis(deps);

  expect(result).toMatchObject({ kind: "exhausted", routeId: "Challenger1", attempts: [{ routeId: "Challenger1", kind: "exhausted" }] });
  expect(deps.requests).toEqual([]);
});

test("rejects a Challenger2 response bound to a different candidate", async () => {
  const routes: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      if (request.routeId === "Challenger1") return { kind: "success", output: envelope(request, challengerOnePayload()) };
      return { kind: "success", output: envelope(request, challengerTwoPayload(otherCandidateId)) };
    },
  };
  const result = await runGjcSynthesis(dependencies(executor));

  expect(result).toMatchObject({ kind: "exhausted", routeId: "Challenger2" });
  expect(routes).toEqual(["Challenger1", "Challenger2"]);
});

test("rejects malformed Challenger1 envelopes without invoking downstream stages", async () => {
  const routes: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      return { kind: "success", output: "not-json" };
    },
  };
  const result = await runGjcSynthesis(dependencies(executor));

  expect(result).toMatchObject({ kind: "exhausted", routeId: "Challenger1", attempts: [{ diagnosticCode: "output_binding_invalid" }] });
  expect(routes).toEqual(["Challenger1"]);
});

test("fails closed when currentness changes before the next candidate", async () => {
  let checks = 0;
  const routes: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      return { kind: "success", output: envelope(request, challengerOnePayload()) };
    },
  };
  const result = await runGjcSynthesis(dependencies(executor, {
    isCurrent: async () => {
      checks++;
      return checks < 4;
    },
  }));

  expect(result.kind).toBe("stale");
  expect(routes).toEqual(["Challenger1"]);
});

test("honors the shared review-wide route budget before downstream stages", async () => {
  const routes: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      return { kind: "success", output: envelope(request, challengerOnePayload()) };
    },
  };
  const budget = createReviewWideBudget(Date.now() + 60_000, 1);
  try {
    const result = await runGjcSynthesis(dependencies(executor, { budget }));
    expect(result).toMatchObject({ kind: "exhausted", routeId: "Challenger2" });
    expect(result.attempts).toMatchObject([{ routeId: "Challenger1", kind: "success" }, { routeId: "Challenger2", kind: "exhausted" }]);
    expect(routes).toEqual(["Challenger1"]);
    expect(budget.remainingRouteAttempts).toBe(0);
  } finally {
    budget.dispose();
  }
});

test("admits the final route in the full 5+1+50+1 graph", async () => {
  const budget = createReviewWideBudget(Date.now() + 60_000, 57);
  const primaryExecutor: GjcReviewExecutorAdapter = {
    invoke: async (request) => ({
      kind: "success",
      output: JSON.stringify({
        schemaVersion: 1,
        ...expectedOutput,
        kind: "primary",
        payload: { perspectiveId: request.routeId, completion: "COMPLETE", findings: [], limitations: [] },
      }),
    }),
  };
  const primary = await runGjcPrimaryReview({
    executor: primaryExecutor,
    isCurrent: async () => true,
    expectedOutput,
    buildPrompt: async (routeId) => prompt(routeId),
    toolForRoute: () => tool,
    budget,
  });
  const missedFindings = candidates(50);
  let challengerTwoIndex = 0;
  const routes: string[] = [];
  const synthesisExecutor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      if (request.routeId === "Challenger1") return { kind: "success", output: envelope(request, challengerOnePayload(missedFindings)) };
      if (request.routeId === "Challenger2") {
        const finding = missedFindings[challengerTwoIndex++];
        if (finding === undefined) throw new Error("missing Challenger2 fixture");
        return { kind: "success", output: envelope(request, challengerTwoPayload(finding.id)) };
      }
      return { kind: "success", output: envelope(request, { summary: "No blocker.", limitations: [] }) };
    },
  };

  try {
    expect(primary.kind).toBe("completed");
    expect(budget.remainingRouteAttempts).toBe(52);
    const synthesis = await runGjcSynthesis(dependencies(synthesisExecutor, { budget }));

    expect(synthesis.kind).toBe("completed");
    expect(synthesis.attempts).toHaveLength(52);
    expect(routes).toHaveLength(52);
    expect(routes[0]).toBe("Challenger1");
    expect(routes[51]).toBe("Synthesizer");
    expect(budget.remainingRouteAttempts).toBe(0);
  } finally {
    budget.dispose();
  }
});

test("rejects a subsequent route after the full 57 route capacity is admitted", async () => {
  const budget = createReviewWideBudget(Date.now() + 60_000, 57);
  const primaryExecutor: GjcReviewExecutorAdapter = {
    invoke: async (request) => ({
      kind: "success",
      output: JSON.stringify({
        schemaVersion: 1,
        ...expectedOutput,
        kind: "primary",
        payload: { perspectiveId: request.routeId, completion: "COMPLETE", findings: [], limitations: [] },
      }),
    }),
  };
  const primary = await runGjcPrimaryReview({
    executor: primaryExecutor,
    isCurrent: async () => true,
    expectedOutput,
    buildPrompt: async (routeId) => prompt(routeId),
    toolForRoute: () => tool,
    budget,
  });
  const missedFindings = candidates(50);
  let challengerTwoIndex = 0;
  const routes: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      if (request.routeId === "Challenger1") return { kind: "success", output: envelope(request, challengerOnePayload(missedFindings)) };
      if (request.routeId === "Challenger2") {
        const finding = missedFindings[challengerTwoIndex++];
        if (finding === undefined) throw new Error("missing Challenger2 fixture");
        return { kind: "success", output: envelope(request, challengerTwoPayload(finding.id)) };
      }
      return { kind: "success", output: envelope(request, { summary: "No blocker.", limitations: [] }) };
    },
  };

  try {
    expect(primary.kind).toBe("completed");
    const result = await runGjcSynthesis(dependencies(executor, { budget }));

    expect(result.kind).toBe("completed");
    expect(result.attempts).toHaveLength(52);
    expect(result.attempts.every((attempt) => attempt.kind === "success")).toBe(true);
    expect(routes).toHaveLength(52);
    expect(routes.at(-1)).toBe("Synthesizer");
    expect(budget.remainingRouteAttempts).toBe(0);
    const next = await runGjcPrimaryReview({
      executor: primaryExecutor,
      isCurrent: async () => true,
      expectedOutput,
      buildPrompt: async (routeId) => prompt(routeId),
      toolForRoute: () => tool,
      budget,
    });
    expect(next).toMatchObject({ kind: "exhausted", routeId: "P1" });
  } finally {
    budget.dispose();
  }
});

test("preserves transient direct SDK failures as retryable synthesis outcomes", async () => {
  const result = await runGjcSynthesis(dependencies({
    invoke: async () => ({ kind: "transient", diagnosticCode: "response_failed" }),
  }));

  expect(result).toMatchObject({
    kind: "transient",
    routeId: "Challenger1",
    attempts: [{ routeId: "Challenger1", kind: "transient", diagnosticCode: "response_failed" }],
  });
});
