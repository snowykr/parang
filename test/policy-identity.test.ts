import { expect, test } from "bun:test";
import {
  GJC_DIRECT_LUNAMAXXING_SELECTOR_V1,
  GJC_LUNAMAXXING_EQUIVALENCE_V1,
  GJC_MODEL_PRESET_V1,
  GJC_PROMPT_POLICY_DIGEST_V1,
  GJC_REVIEW_EXECUTION_POLICY_VERSION,
  GJC_ROUTE_SPECS_V1,
  GJC_SDK_BUILD_V1,
  GJC_SDK_PACKAGE_V1,
  GJC_SDK_VERSION_V1,
} from "../contracts/review-policy-v1/policy.js";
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
      version: GJC_REVIEW_EXECUTION_POLICY_VERSION,
      modelPreset: GJC_MODEL_PRESET_V1,
      directExecutorSelector: GJC_DIRECT_LUNAMAXXING_SELECTOR_V1,
      lunamaxxingEquivalence: GJC_LUNAMAXXING_EQUIVALENCE_V1,
      routes: GJC_ROUTE_SPECS_V1,
      sdkPackage: GJC_SDK_PACKAGE_V1,
      sdkVersion: GJC_SDK_VERSION_V1,
      sdkBuild: GJC_SDK_BUILD_V1,
      promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1,
    },
  } as unknown as JsonValue));
  expect(identity).toBe(expected);
});

test("policy identity changes when the pinned direct selector changes", () => {
  const base = policyReviewConfigId(repository);
  const changed = sha256Hex(canonicalizeJson({
    repository,
    providers: {},
    executionPolicy: {
      version: GJC_REVIEW_EXECUTION_POLICY_VERSION,
      modelPreset: GJC_MODEL_PRESET_V1,
      directExecutorSelector: "openai-codex/gpt-5.6-luna:high",
      lunamaxxingEquivalence: { ...GJC_LUNAMAXXING_EQUIVALENCE_V1, selector: "openai-codex/gpt-5.6-luna:high" },
      routes: GJC_ROUTE_SPECS_V1,
      sdkPackage: GJC_SDK_PACKAGE_V1,
      sdkVersion: GJC_SDK_VERSION_V1,
      sdkBuild: GJC_SDK_BUILD_V1,
      promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1,
    },
  } as unknown as JsonValue));
  expect(changed).not.toBe(base);
});

test("policy identity changes when the direct execution policy version changes", () => {
  const base = policyReviewConfigId(repository);
  const changed = sha256Hex(canonicalizeJson({
    repository,
    providers: {},
    executionPolicy: {
      version: "gjc-review-execution-v1",
      modelPreset: GJC_MODEL_PRESET_V1,
      directExecutorSelector: GJC_DIRECT_LUNAMAXXING_SELECTOR_V1,
      lunamaxxingEquivalence: GJC_LUNAMAXXING_EQUIVALENCE_V1,
      routes: GJC_ROUTE_SPECS_V1,
      sdkPackage: GJC_SDK_PACKAGE_V1,
      sdkVersion: GJC_SDK_VERSION_V1,
      sdkBuild: GJC_SDK_BUILD_V1,
      promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1,
    },
  } as unknown as JsonValue));
  expect(changed).not.toBe(base);
});
