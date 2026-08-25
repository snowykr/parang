import { canonicalizeJson, sha256Hex, type JsonValue } from "../../src/contracts/canonical.js";
import { DEFAULT_GJC_PRESET } from "../../src/config/gjc-preset.js";
import { CONTROLLER_PROMPT_BINDING_V1, CONTROLLER_PROMPT_DIGEST_V1 } from "./prompts.js";

const LANE_TASK_POLICY_V1 = Object.freeze({
  A1: "intent-policy-contract-with-optional-untrusted-pr-claim-consistency",
  A2: "architecture-correctness-failure",
  A3: "security-privacy-trust",
  A4: "verification-tests-ci",
  A5: "context-compatibility-platform",
});

export const REVIEW_CONTROLLER_PROTOCOL_V1 = "review-controller-v1" as const;
export const REVIEW_LANES_V1 = ["A1", "A2", "A3", "A4", "A5"] as const;
export type ReviewLaneV1 = (typeof REVIEW_LANES_V1)[number];

export type ControllerAllocationV1 = Readonly<{
  schemaVersion: 1;
  allocationId: string;
  controllerSessionId: string;
  generation: string;
  lane: ReviewLaneV1;
  attempt: number;
  retryPermitted: boolean;
}>;

export type ControllerLaneResultV1 = Readonly<{
  schemaVersion: 1;
  allocationId: string;
  generation: string;
  lane: ReviewLaneV1;
  status: "COMPLETE" | "INCONCLUSIVE" | "FAILED" | "CANCELLED";
  snapshotDigest: string;
  /** Strict, bounded original completion text retained for recovery and audit. */
  output: string;
  outputDigest: string;
  findings: readonly ControllerFindingV1[];
  limitations: readonly string[];
  coverage: string;
}>;

/** A regular policy finding carries no claim-to-implementation authority. */
export type ControllerPolicyFindingV1 = Readonly<{
  priority: "P0" | "P1" | "P2" | "P3";
  text: string;
  provenance?: never;
}>;

/** A claim mismatch is a separate finding shape and must carry typed provenance. */
export type ControllerClaimImplementationMismatchFindingV1 = Readonly<{
  priority: "P0" | "P1" | "P2" | "P3";
  text: string;
  /** Host-validated A1-only claim-to-evidence coordinates; never model authority. */
  provenance: ControllerFindingProvenanceV1;
}>;

export type ControllerFindingV1 = ControllerPolicyFindingV1 | ControllerClaimImplementationMismatchFindingV1;

export type ControllerFindingProvenanceV1 = Readonly<{
  kind: "claim_implementation_mismatch";
  lane: "A1";
  intent: Readonly<{
    field: "title" | "body";
    projectionDigest: string;
    startByte: number;
    endByte: number;
    receiptSequence: number;
  }>;
  implementation: Readonly<{
    path: string;
    startByte: number;
    endByte: number;
    receiptSequence: number;
  }>;
}>;

export type ControllerSynthesisInputV1 = Readonly<{
  schemaVersion: 1;
  controllerSessionId: string;
  generation: string;
  results: readonly ControllerLaneResultV1[];
}>;

export type ControllerSynthesisDecisionV1 = Readonly<{
  schemaVersion: 1;
  decision: "APPROVED" | "CHANGES_REQUESTED" | "OWNER_CONFIRMATION_REQUIRED";
  reason: string;
  findings: readonly ControllerFindingV1[];
  limitations: readonly string[];
  coverage: Readonly<Record<ReviewLaneV1, string>>;
  axisVerdicts: Readonly<Record<ReviewLaneV1, "APPROVED" | "CHANGES_REQUESTED">>;
  evidenceDigest: string;
}>;

export type ControllerSynthesisDecisionV2 = Readonly<{
  schemaVersion: 2;
  decision: ControllerSynthesisDecisionV1["decision"];
  /** Internal deterministic decision rationale; not rendered as the PR summary. */
  reason: string;
  /** Bounded controller-authored description of what the exact-head change does. */
  changeSummary: string;
  findings: readonly ControllerFindingV1[];
  limitations: readonly string[];
  coverage: Readonly<Record<ReviewLaneV1, string>>;
  axisVerdicts: Readonly<Record<ReviewLaneV1, "APPROVED" | "CHANGES_REQUESTED">>;
  evidenceDigest: string;
}>;

export type ControllerChangeSummarySubmissionV1 = Readonly<{
  schemaVersion: 1;
  receiptId: string;
  snapshotDigest: string;
  projectionDigest: string;
  changeSummary: string;
}>;

export type ControllerChangeEvidenceV1 = Readonly<{
  schemaVersion: 1;
  snapshotDigest: string;
  projectionDigest: string;
  untrustedData: true;
  complete: false;
  manifest: readonly Readonly<{ status: "A" | "D" | "M" | "R"; oldPath: string | null; newPath: string | null }>[];
  excerpts: readonly Readonly<{ path: string; kind: "text" | "binary" | "unavailable"; source: "diff" | "file" | "none"; text: string; truncated: boolean }>[];
  malformedManifestEntryCount: number;
  omittedManifestCount: number;
  omittedExcerptCount: number;
}>;

export const LANE_BROKER_CAPABILITIES_V1 = Object.freeze({
  protocol: "review-lane-read-broker-v1",
  allowed: ["sealed_evidence_read", "repository_fact_read"] as const,
  denied: ["command", "filesystem", "network", "environment", "credential", "mutation"] as const,
});

export const REVIEW_RENDERER_CAPABILITIES_V1 = Object.freeze({
  protocol: "review-renderer-v1",
  allowed: ["render_review"] as const,
  denied: ["execute", "network", "filesystem", "environment", "credential", "mutation"] as const,
});

export function effectiveGlobalPreset(value: string | undefined): string {
  return value ?? DEFAULT_GJC_PRESET;
}

export function controllerPolicyBindingV1(preset: string) {
  return Object.freeze({
    protocol: REVIEW_CONTROLLER_PROTOCOL_V1,
    effectivePreset: preset,
    lanes: REVIEW_LANES_V1,
    synthesis: "controller" as const,
    broker: LANE_BROKER_CAPABILITIES_V1,
    renderer: REVIEW_RENDERER_CAPABILITIES_V1,
    laneTasks: LANE_TASK_POLICY_V1,
    prompts: CONTROLLER_PROMPT_BINDING_V1,
    promptDigest: CONTROLLER_PROMPT_DIGEST_V1,
  });
}

export function controllerPolicyDigestV1(preset: string): string {
  return sha256Hex(canonicalizeJson(controllerPolicyBindingV1(preset) as JsonValue));
}
