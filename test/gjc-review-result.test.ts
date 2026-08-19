import { expect, test } from "bun:test";
import { parseHex, parseUuid } from "../src/contracts/schema-primitives.js";
import {
  GJC_DIRECT_LUNAMAXXING_SELECTOR_V1,
  GJC_LUNAMAXXING_EQUIVALENCE_V1,
} from "../contracts/review-policy-v1/policy.js";
import {
  GJC_ROUTE_SPECS_V1,
  buildGjcReviewReceiptV1,
  buildGjcReviewResultV1,
  gjcReviewResultDigest,
  logicalGjcReviewResultV1,
  parseGjcReviewResultV1,
  routeSpecFor,
  validateGjcRouteSpecV1,
  type GjcReviewResultBindingV1,
  type GjcReviewResultV1,
} from "../src/contracts/gjc-review-result.js";

const uuid = (digit: string) => parseUuid(`${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`);
const digest = (digit: string) => parseHex(digit.repeat(64), 64, 64);
const routeId = "P1" as const;
const routeSpec = routeSpecFor(routeId);
const snapshot = Object.freeze({
  runId: uuid("1"),
  inputDigest: digest("a"),
  rootDigest: digest("b"),
  headSha: digest("c"),
  baseSha: digest("d"),
  reviewPolicyId: digest("e"),
  reviewConfigId: digest("f"),
});
const promptDigest = digest("9");
const payload = Object.freeze({ kind: "primary" as const, perspectiveId: routeId, completion: "COMPLETE" as const, findings: [], limitations: [] });

function input() {
  return {
    resultId: uuid("2"),
    routeId,
    snapshot,
    routeSpec,
    promptDigest,
    execution: { sessionId: "session-1", agentId: "agent-1", modelId: routeSpec.modelId, sdkBuild: routeSpec.sdkBuild, startedAt: 100, finishedAt: 101, terminal: "completed" as const, retry: 0 },
    audit: { readerId: uuid("3"), transcriptDigest: digest("7"), rawCoverageDigest: digest("8"), counters: { toolCalls: 1, requestBytes: 2, rawReadBytes: 3, resultBytes: 4, outputBytes: 5 } },
    payload,
  };
}

function binding(overrides: Partial<GjcReviewResultBindingV1> = {}): GjcReviewResultBindingV1 {
  return { routeId, snapshot, routeSpec, promptDigest, ...overrides };
}

test("builds and parses a closed host-owned result with exact bindings", () => {
  const result = buildGjcReviewResultV1(input());
  expect(parseGjcReviewResultV1(result, binding())).toEqual(result);
  expect(result.routeSpecDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(result.resultDigest).toBe(gjcReviewResultDigest(result));
  expect(Object.keys(GJC_ROUTE_SPECS_V1)).toHaveLength(8);
  expect(Object.values(GJC_ROUTE_SPECS_V1).every((spec) => spec.modelId === "openai-codex/gpt-5.6-luna" && spec.reasoning === "xhigh")).toBe(true);
});

test("pins the direct selection to the bundled LunaMaxxing executor contract", () => {
  expect(GJC_LUNAMAXXING_EQUIVALENCE_V1.profile).toBe("lunamaxxing");
  expect(GJC_LUNAMAXXING_EQUIVALENCE_V1.role).toBe("executor");
  expect(GJC_LUNAMAXXING_EQUIVALENCE_V1.selector).toBe(GJC_DIRECT_LUNAMAXXING_SELECTOR_V1);
  expect(GJC_LUNAMAXXING_EQUIVALENCE_V1.rationale).toContain("without activating the high-level SDK session profile");
  const [modelId, reasoning] = GJC_DIRECT_LUNAMAXXING_SELECTOR_V1.split(":");
  expect(Object.values(GJC_ROUTE_SPECS_V1).every((spec) => `${spec.modelId}:${spec.reasoning}` === `${modelId}:${reasoning}`)).toBe(true);
});

test("builds a receipt with a stable logical projection bound to normalized coverage", () => {
  const receipt = buildGjcReviewReceiptV1({ ...input(), normalizedCoverageDigest: digest("5") });
  expect(receipt.result.resultDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(receipt.logical.logicalDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(receipt.logical.normalizedCoverageDigest).toBe(digest("5"));
  expect(receipt.logical).not.toHaveProperty("resultId");
  expect(receipt.logical).not.toHaveProperty("readerId");
  expect(receipt.logical).not.toHaveProperty("transcriptDigest");
  expect(receipt.logical).not.toHaveProperty("rawCoverageDigest");
});

test("rejects expected prompt and route constants that do not match", () => {
  const result = buildGjcReviewResultV1(input());
  expect(() => parseGjcReviewResultV1(result, binding({ promptDigest: digest("6") }))).toThrow("prompt binding");
  expect(() => parseGjcReviewResultV1(result, binding({ routeId: "P2" }))).toThrow("expected route");
});

test("rejects route specs with noncanonical model or reasoning", () => {
  expect(() => validateGjcRouteSpecV1({ ...routeSpec, modelId: "openai-codex/gpt-5.6-sol" })).toThrow("canonical route specification");
  expect(() => validateGjcRouteSpecV1({ ...routeSpec, reasoning: "low" })).toThrow("canonical route specification");
});

test("rejects unknown fields and a tampered self digest", () => {
  const result = buildGjcReviewResultV1(input());
  expect(() => parseGjcReviewResultV1({ ...result, extra: true }, binding())).toThrow("unknown field extra");
  expect(() => parseGjcReviewResultV1({ ...result, resultDigest: digest("0") }, binding())).toThrow("canonical content");
});

test("logical projection excludes volatile audit identity and raw reader coverage", () => {
  const result = buildGjcReviewResultV1(input());
  const logical = logicalGjcReviewResultV1(result, digest("5"));
  const changedVolatile = {
    ...result,
    resultId: uuid("4"),
    execution: { ...result.execution, sessionId: "session-2", agentId: "agent-2", startedAt: 200, finishedAt: 201, retry: 1 },
    audit: { ...result.audit, readerId: uuid("6"), transcriptDigest: digest("1"), rawCoverageDigest: digest("2") },
  } as GjcReviewResultV1;
  const changedLogical = logicalGjcReviewResultV1(changedVolatile, digest("5"));
  expect(changedLogical.logicalDigest).toBe(logical.logicalDigest);
  expect(changedLogical).not.toHaveProperty("rawCoverageDigest");
  expect(changedLogical).not.toHaveProperty("readerId");
  expect(changedLogical.normalizedCoverageDigest).toBe(digest("5"));
});

test("result and logical digests are deterministic", () => {
  const first = buildGjcReviewResultV1(input());
  const second = buildGjcReviewResultV1(input());
  expect(first.resultDigest).toBe(second.resultDigest);
  expect(logicalGjcReviewResultV1(first, digest("5")).logicalDigest).toBe(logicalGjcReviewResultV1(second, digest("5")).logicalDigest);
});
