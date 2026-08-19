import { expect, test } from "bun:test";
import { GJC_POLICY_BINDING_DIGEST_V1, GJC_POLICY_BINDING_V1, GJC_PROMPT_POLICY_DIGEST_V1, GJC_ROUTE_SPECS_V1, REVIEW_POLICY_ID_V1, REVIEW_POLICY_VERSION } from "../contracts/review-policy-v1/policy.js";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../src/contracts/canonical.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";

const repository = {
  id: "widget",
  provider: "github",
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  mergeMode: "auto" as const,
};

test("policy identity binds the direct LunaMaxxing-equivalent executor selection", () => {
  const provider = { github: { apiUrl: "https://api.github.com" } };
  const identity = policyReviewConfigId(repository, provider);
  const expected = sha256Hex(canonicalizeJson({
    repository,
    providers: provider,
    executionPolicy: {
      policyBinding: GJC_POLICY_BINDING_V1,
      policyBindingDigest: GJC_POLICY_BINDING_DIGEST_V1,
      reviewPolicyId: REVIEW_POLICY_ID_V1,
      reviewPolicyVersion: REVIEW_POLICY_VERSION,
    },
  } as unknown as JsonValue));
  expect(identity).toBe(expected);
});

test("policy identity changes when the pinned direct selector changes", () => {
  const base = policyReviewConfigId(repository);
  const changedBinding = { ...GJC_POLICY_BINDING_V1, execution: { ...GJC_POLICY_BINDING_V1.execution, directExecutorSelector: "openai-codex/gpt-5.6-luna:high", lunamaxxingEquivalence: { ...GJC_POLICY_BINDING_V1.execution.lunamaxxingEquivalence, selector: "openai-codex/gpt-5.6-luna:high" } } };
  const changed = sha256Hex(canonicalizeJson({
    repository,
    providers: {},
    executionPolicy: {
      policyBinding: changedBinding,
      policyBindingDigest: sha256Hex(canonicalizeJson(changedBinding as unknown as JsonValue)),
      reviewPolicyId: REVIEW_POLICY_ID_V1,
      reviewPolicyVersion: REVIEW_POLICY_VERSION,
    },
  } as unknown as JsonValue));
  expect(changed).not.toBe(base);
});

test("the effective policy binding changes when trusted prompt or output policy changes", () => {
  const changedSystem = sha256Hex(canonicalizeJson({
    ...GJC_POLICY_BINDING_V1,
    prompts: { ...GJC_POLICY_BINDING_V1.prompts, systemPrefix: `${GJC_POLICY_BINDING_V1.prompts.systemPrefix} changed` },
  } as unknown as JsonValue));
  const changedOutput = sha256Hex(canonicalizeJson({
    ...GJC_POLICY_BINDING_V1,
    prompts: { ...GJC_POLICY_BINDING_V1.prompts, outputSchema: `${GJC_POLICY_BINDING_V1.prompts.outputSchema} changed` },
  } as unknown as JsonValue));
  const changedRoute = sha256Hex(canonicalizeJson({
    ...GJC_POLICY_BINDING_V1,
    execution: { ...GJC_POLICY_BINDING_V1.execution, routes: { ...GJC_POLICY_BINDING_V1.execution.routes, P1: { ...GJC_POLICY_BINDING_V1.execution.routes.P1, modelId: "changed-model" } } },
  } as unknown as JsonValue));

  expect(changedSystem).not.toBe(GJC_POLICY_BINDING_DIGEST_V1);
  expect(changedOutput).not.toBe(GJC_POLICY_BINDING_DIGEST_V1);
  expect(changedRoute).not.toBe(GJC_POLICY_BINDING_DIGEST_V1);
  expect(GJC_ROUTE_SPECS_V1.P1.promptPolicyDigest).toBe(GJC_PROMPT_POLICY_DIGEST_V1);
  expect(REVIEW_POLICY_VERSION).toMatch(/^review-policy-v7-[0-9a-f]{64}$/);
  expect(REVIEW_POLICY_ID_V1).toBe(sha256Hex(REVIEW_POLICY_VERSION));
});

test("policy identity changes when the direct execution policy version changes", () => {
  const base = policyReviewConfigId(repository);
  const changedBinding = { ...GJC_POLICY_BINDING_V1, execution: { ...GJC_POLICY_BINDING_V1.execution, version: "gjc-review-execution-v2" } };
  const changed = sha256Hex(canonicalizeJson({
    repository,
    providers: {},
    executionPolicy: {
      policyBinding: changedBinding,
      policyBindingDigest: sha256Hex(canonicalizeJson(changedBinding as unknown as JsonValue)),
      reviewPolicyId: REVIEW_POLICY_ID_V1,
      reviewPolicyVersion: REVIEW_POLICY_VERSION,
    },
  } as unknown as JsonValue));
  expect(changed).not.toBe(base);
});
