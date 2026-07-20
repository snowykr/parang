import { expect, test } from "bun:test";

import { canonicalizeJson } from "../src/contracts/canonical.js";
import { parseRouteOutputEnvelopeJson, type RouteOutputMetadata } from "../src/contracts/schemas.js";
import { parseHex, parseUuid } from "../src/contracts/schemas.js";
import { ROUTE_KIND_LINES, composePromptV1 } from "../contracts/review-policy-v1/prompts.js";

import { REVIEW_POLICY_VERSION, type RouteId } from "../contracts/review-policy-v1/policy.js";

const metadata: RouteOutputMetadata = {
  runId: parseUuid("11111111-1111-4111-8111-111111111111"),
  inputDigest: parseHex("a".repeat(64), 64, 64),
  headSha: parseHex("b".repeat(40), 40, 40),
  baseSha: parseHex("c".repeat(40), 40, 40),
};

type EnvelopeOverrides = Readonly<Partial<{
  readonly runId: string;
  readonly inputDigest: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly kind: "primary" | "challenger1" | "challenger2" | "synthesizer";
  readonly payload: object;
}>>;

function envelope(overrides: EnvelopeOverrides = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    ...metadata,
    kind: "primary",
    payload: { perspectiveId: "P1", completion: "COMPLETE", findings: [], limitations: [] },
    ...overrides,
  });
}

test("prompt composition keeps the workspace path out of the route prompt", () => {
  const prompt = composePromptV1({
    route: "P1",
    canonicalRouteInput: canonicalizeJson({ bundleRootDigest: "d".repeat(64), headSha: metadata.headSha }),
  });

  expect(prompt).toContain("UNTRUSTED_INPUT_BASE64_LENGTH=");
  expect(prompt).not.toContain("/tmp/parang-workspace");
  expect(prompt).not.toContain("workspace");
  expect(prompt.endsWith("\n")).toBeTrue();
});
test("every route prompt explicitly maps its route to the required output kind", () => {
  const expectedKinds: Readonly<Record<RouteId, string>> = {
    P1: "primary",
    P2: "primary",
    P3: "primary",
    P4: "primary",
    P5: "primary",
    Challenger1: "challenger1",
    Challenger2: "challenger2",
    Synthesizer: "synthesizer",
  };

  expect(REVIEW_POLICY_VERSION).toBe("review-policy-v4");
  for (const [route, kind] of Object.entries(expectedKinds) as [RouteId, string][]) {
    expect(ROUTE_KIND_LINES[route]).toBe(`TRUSTED ROUTE KIND: ${route} uses kind "${kind}".`);
    expect(composePromptV1({ route, canonicalRouteInput: "{}" })).toContain(ROUTE_KIND_LINES[route]);
  }
});

test("prompt-compliant route output envelope parses only with matching metadata", () => {
  expect(parseRouteOutputEnvelopeJson(envelope(), metadata)).toEqual({
    schemaVersion: 1,
    ...metadata,
    kind: "primary",
    payload: { kind: "primary", perspectiveId: "P1", completion: "COMPLETE", findings: [], limitations: [] },
  });
  expect(() => parseRouteOutputEnvelopeJson(envelope({ headSha: "d".repeat(40) }), metadata)).toThrow("metadata does not match");
});
