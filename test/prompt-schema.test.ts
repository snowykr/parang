import { expect, test } from "bun:test";

import { canonicalizeJson } from "../src/contracts/canonical.js";
import { MAX_REVIEW_WIDE_ITEMS } from "../src/contracts/schema-models.js";
import { codexOutputSchema } from "../src/providers/codex-output-schema.js";
import { parseRouteOutputEnvelopeJson, type RouteOutputMetadata } from "../src/contracts/schemas.js";
import { parseHex, parseUuid } from "../src/contracts/schemas.js";
import { REVIEW_OUTPUT_SCHEMA, ROUTE_KIND_LINES, composePromptV1 } from "../contracts/review-policy-v1/prompts.js";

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

  expect(REVIEW_POLICY_VERSION).toBe("review-policy-v5");
  for (const [route, kind] of Object.entries(expectedKinds) as [RouteId, string][]) {
    expect(ROUTE_KIND_LINES[route]).toBe(`TRUSTED ROUTE KIND: ${route} uses kind "${kind}".`);
    expect(composePromptV1({ route, canonicalRouteInput: "{}" })).toContain(ROUTE_KIND_LINES[route]);
  }
});
test("evidence-bearing routes define the exact closed finding and challenge shapes", () => {
  const findingFields = ["\"id\":UUID", "\"claim\":Text(160)", "\"description\":Text(4000)", "\"path\":Text(1024)", "\"range\":{\"start\":positive safe integer,\"end\":positive safe integer >= start}", "\"evidence\":[Text(2000)]", "\"impact\":Text(2000)", "\"requiredFix\":Text(4000)", "\"priority\":Priority", "\"confidence\":Probability", "\"evidenceIds\":[UUID]", "\"rawProvenance\"?:[Text(200)]"];
  const challengeFields = ["\"candidateId\":UUID", "\"disposition\":\"CONFIRM\"|\"REJECT\"|\"DUPLICATE\"|\"CHANGE_PRIORITY\"", "\"confidence\":Probability", "\"duplicateOf\":UUID|null", "\"oldPriority\":Priority|null", "\"newPriority\":Priority|null", "\"rationale\":Text(4000)", "\"evidenceIds\":[UUID]", "\"rawProvenance\"?:[Text(200)]"];

  for (const field of findingFields) expect(REVIEW_OUTPUT_SCHEMA).toContain(field);
  for (const field of challengeFields) expect(REVIEW_OUTPUT_SCHEMA).toContain(field);
  expect(REVIEW_OUTPUT_SCHEMA).toContain("all fields except optional rawProvenance are required");
  expect(REVIEW_OUTPUT_SCHEMA).toContain("evidenceIds are manifest-entry UUID foreign keys");
  expect(REVIEW_OUTPUT_SCHEMA).toContain("For CONFIRM or REJECT, duplicateOf, oldPriority, and newPriority are null");
  expect(REVIEW_OUTPUT_SCHEMA).toContain("for DUPLICATE, only duplicateOf is non-null");
  expect(REVIEW_OUTPUT_SCHEMA).toContain("for CHANGE_PRIORITY, duplicateOf is null and oldPriority/newPriority are non-null and different");

  for (const route of ["P1", "P2", "P3", "P4", "P5", "Challenger1"] as const) {
    expect(composePromptV1({ route, canonicalRouteInput: "{}" })).toContain("ReviewFinding=");
  }
  for (const route of ["Challenger1", "Challenger2"] as const) {
    expect(composePromptV1({ route, canonicalRouteInput: "{}" })).toContain("ChallengeDisposition=");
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
test("review-wide arrays accept fifty items and reject overflow in parser and Codex schema", () => {
  const findings = Array.from({ length: MAX_REVIEW_WIDE_ITEMS }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    claim: "claim", description: "description", path: "file.ts", range: { start: 1, end: 1 },
    evidence: ["evidence"], impact: "impact", requiredFix: "fix", priority: "P1", confidence: 1, evidenceIds: ["evidence-id"],
  }));
  const parsed = parseRouteOutputEnvelopeJson(envelope({ payload: { perspectiveId: "P1", completion: "COMPLETE", findings, limitations: [] } }), metadata);
  expect(parsed.payload.kind === "primary" && parsed.payload.findings).toHaveLength(MAX_REVIEW_WIDE_ITEMS);
  const challenger = parseRouteOutputEnvelopeJson(envelope({ kind: "challenger1", payload: { results: [], missedFindings: findings } }), metadata);
  expect(challenger.payload.kind === "challenger1" && challenger.payload.missedFindings).toHaveLength(MAX_REVIEW_WIDE_ITEMS);
  expect(() => parseRouteOutputEnvelopeJson(envelope({ payload: { perspectiveId: "P1", completion: "COMPLETE", findings: [...findings, { ...findings[0], id: "10000000-0000-4000-8000-000000000000" }], limitations: [] } }), metadata)).toThrow("at most 50");
  const schema = codexOutputSchema("Challenger1") as { properties: { payload: { properties: { results: { maxItems: number }; missedFindings: { maxItems: number } } } } };
  expect(schema.properties.payload.properties.results.maxItems).toBe(MAX_REVIEW_WIDE_ITEMS);
  expect(schema.properties.payload.properties.missedFindings.maxItems).toBe(MAX_REVIEW_WIDE_ITEMS);
});
