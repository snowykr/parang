import { expect, test } from "bun:test";
import { controllerPolicyBindingV1, controllerPolicyDigestV1, effectiveGlobalPreset, REVIEW_CONTROLLER_PROTOCOL_V1 } from "../contracts/review-controller-v1/contract.js";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../src/contracts/canonical.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { DEFAULT_GJC_PRESET } from "../src/config/gjc-preset.js";

const repository = { id: "widget", provider: "github", externalId: "acme/widget", owner: "acme", name: "widget", defaultBranch: "main", enabled: true };

test("omitted and explicit review-luna have identical controller policy identities", () => {
  expect(policyReviewConfigId(repository)).toBe(policyReviewConfigId(repository, {}, DEFAULT_GJC_PRESET));
  expect(effectiveGlobalPreset(undefined)).toBe(DEFAULT_GJC_PRESET);
});

test("policy identity binds effective preset, protocol, lane broker and renderer", () => {
  const preset = "alternate";
  const binding = controllerPolicyBindingV1(preset);
  expect(binding).toMatchObject({ protocol: REVIEW_CONTROLLER_PROTOCOL_V1, effectivePreset: preset, lanes: ["A1", "A2", "A3", "A4", "A5"] });
  expect(binding.broker).toMatchObject({ protocol: "review-lane-read-broker-v1" });
  expect(binding.renderer).toMatchObject({ protocol: "review-renderer-v1" });
  const expected = sha256Hex(canonicalizeJson({ repository: { ...repository, requirePassedCi: true, requiredCiChecks: [], commentOnSelfReview: true, ciSource: "rest_check_runs" }, providers: {}, controllerPolicy: { protocol: REVIEW_CONTROLLER_PROTOCOL_V1, effectivePreset: preset, policyBinding: binding, policyBindingDigest: controllerPolicyDigestV1(preset) } } as unknown as JsonValue));
  expect(policyReviewConfigId(repository, {}, preset)).toBe(expected);
});

test("policy identity rotates for an effective global preset change", () => {
  expect(policyReviewConfigId(repository, {}, DEFAULT_GJC_PRESET)).not.toBe(policyReviewConfigId(repository, {}, "alternate"));
});

test("policy identity rotates when passed-CI admission changes", () => {
  expect(policyReviewConfigId(repository)).not.toBe(policyReviewConfigId({ ...repository, requirePassedCi: false }));
  expect(policyReviewConfigId(repository)).not.toBe(policyReviewConfigId({ ...repository, requiredCiChecks: ["required"] }));
  expect(policyReviewConfigId(repository)).not.toBe(policyReviewConfigId({ ...repository, commentOnSelfReview: false }));
  expect(policyReviewConfigId(repository)).not.toBe(policyReviewConfigId({ ...repository, ciSource: "graphql_status_check_rollup" }));
  expect(policyReviewConfigId(repository)).toBe(policyReviewConfigId({ ...repository, useWebhook: true }));
});
