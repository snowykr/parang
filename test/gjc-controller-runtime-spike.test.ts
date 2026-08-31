import { expect, test } from "bun:test";
import {
  buildControllerChangeEvidence,
  GJC_CONTROLLER_LANE_TASKS,
  synthesizeControllerResults,
  validateControllerA1Provenance,
  validateControllerChangeSummary,
} from "../src/runtime/review-controller-contract.js";
import { createReviewFactSnapshotV1 } from "../src/runtime/gjc-lane-broker.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { normalizeValidatedFindingsV1 } from "../src/storage/repository-work.js";
import type { ControllerFindingV1 } from "../contracts/review-controller-v1/contract.js";
import type { FinalFindingV1, TypedLimitationV1 } from "../src/storage/repository-types.js";

const coverage = { A1: "Covered A1", A2: "Covered A2", A3: "Covered A3", A4: "Covered A4", A5: "Covered A5" } as const;
const digest = (value: unknown) =>
  sha256Hex(canonicalizeJson(value as import("../src/contracts/canonical.js").JsonValue));
const accepted = (
  finalFindings: readonly FinalFindingV1[] = [],
  limitations: readonly TypedLimitationV1[] = [],
  ownerConfirmation = false,
) => ({
  acceptedAdjudicationDigest: "a".repeat(64),
  finalEvidenceDigest: digest(finalFindings),
  engineBindingDigest: "b".repeat(64),
  finalFindings,
  limitations,
  coverage,
  ...(ownerConfirmation ? { ownerConfirmation: true } : {}),
});
const finalFinding = (
  sourceRole: "A1" | "A2" | "A3" | "A4" | "A5",
  severity: "P0" | "P1" | "P2" | "P3" = "P1",
): FinalFindingV1 => ({
  schemaVersion: 1,
  findingId: "c".repeat(64),
  originRawFindingIds: ["d".repeat(64)],
  targetId: "src/config.ts:12",
  action: "Provide the required credential configuration.",
  severity,
  title: "Credential configuration is missing",
  explanation: "The exact-head configuration requires a credential that is not supplied.",
  evidence: {
    type: "repository_plus_policy",
    repository: {
      type: "exact_text",
      snapshotDigest: "e".repeat(64),
      path: "src/config.ts",
      startByte: 0,
      endByte: 1,
      startLine: 1,
      endLine: 1,
      receiptSequence: 0,
      receiptDigest: "f".repeat(64),
    },
    policy: {
      type: "host_policy",
      policyBundleDigest: "1".repeat(64),
      ruleId: "CMD_API_KEY",
      ruleVersion: 1,
      ruleDigest: "2".repeat(64),
    },
  },
  evidenceDigest: "3".repeat(64),
  sourceRoles: [sourceRole],
  adjudicationReasonCode: "source_proven_repository_action",
});

test("controller defines fixed A1-A5 lane tasks and closed synthesis", () => {
  expect(Object.keys(GJC_CONTROLLER_LANE_TASKS)).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  expect(synthesizeControllerResults(accepted())).toMatchObject({ decision: "APPROVED", findings: [] });
  expect(synthesizeControllerResults(accepted([finalFinding("A2"), finalFinding("A3", "P3")]))).toMatchObject({
    decision: "CHANGES_REQUESTED",
    axisVerdicts: { A1: "APPROVED", A2: "CHANGES_REQUESTED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
  });
  expect(() =>
    synthesizeControllerResults({ ...accepted(), coverage: { ...coverage, A6: "foreign" } as typeof coverage }),
  ).toThrow("exactly A1-A5");
});

test("an accepted actionable defect from every native lane deterministically requests changes", () => {
  for (const lane of ["A1", "A2", "A3", "A4", "A5"] as const) {
    const decision = synthesizeControllerResults(accepted([finalFinding(lane)]));
    expect(decision.decision).toBe("CHANGES_REQUESTED");
    expect(decision.axisVerdicts[lane]).toBe("CHANGES_REQUESTED");
  }
});

test("#5050 environment limitation is informational and owner confirmation has no formal verdict", () => {
  const limitation: TypedLimitationV1 = {
    schemaVersion: 1,
    limitationId: "4".repeat(64),
    category: "environment_unavailable",
    fact: "CMD_API_KEY was unavailable to the A1 runtime.",
    preventedClaim: "A1 cannot verify the credential-backed command path.",
    sourceRole: "A1",
  };
  const decision = synthesizeControllerResults(accepted([], [limitation, limitation]));
  expect(decision).toMatchObject({
    decision: "APPROVED",
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
  });
  expect(decision.limitations).toEqual([limitation.fact]);
  expect(synthesizeControllerResults(accepted([], [limitation], true)).decision).toBe("OWNER_CONFIRMATION_REQUIRED");
});

test("source-free P1 is rejected while repository-plus-policy credential defect remains mandatory", () => {
  expect(() =>
    normalizeValidatedFindingsV1("tree", "e".repeat(64), {
      A1: [
        {
          schemaVersion: 1,
          targetId: "src/config.ts",
          action: "Configure it.",
          severity: "P1",
          title: "Missing credential",
          explanation: "CMD_API_KEY is absent.",
          sourceRole: "A1",
        } as unknown as import("../src/storage/repository-types.js").RawFindingWireV1,
      ],
    }),
  ).toThrow();
  expect(synthesizeControllerResults(accepted([finalFinding("A1")]))).toMatchObject({
    decision: "CHANGES_REQUESTED",
    axisVerdicts: { A1: "CHANGES_REQUESTED" },
  });
});

test("host validation removes invalid A1 claim findings without changing generic lane findings", () => {
  const intent = createDescriptionObservationV1({
    title: "Add cache",
    body: "Keep cache invalidation after writes.",
  }).projection;
  const file = new TextEncoder().encode("export function cache() {\n  return true;\n}\n");
  const snapshot = createReviewFactSnapshotV1({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: 1,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    generation: "1",
    manifest: [],
    diff: new Uint8Array(),
    files: new Map([["src/cache.ts", file]]),
    ciSummary: {},
    prMetadata: {},
    intentProjection: intent,
  });
  const result = (lane: "A1" | "A2" | "A3" | "A4" | "A5") => ({
    schemaVersion: 1 as const,
    allocationId: lane,
    generation: "1",
    lane,
    status: "COMPLETE" as const,
    snapshotDigest: snapshot.digest,
    output: lane,
    outputDigest: "a".repeat(64),
    findings: [] as ControllerFindingV1[],
    limitations: [],
    coverage: "complete",
  });
  const a1 = result("A1");
  a1.findings = [
    {
      priority: "P1",
      text: "Claim mismatch || evil.ts:900 || Do not trust this reference.",
      provenance: {
        kind: "claim_implementation_mismatch",
        lane: "A1",
        intent: {
          field: "title",
          projectionDigest: intent.projectionDigest,
          startByte: 0,
          endByte: 3,
          receiptSequence: 0,
        },
        implementation: { path: "evil.ts", startByte: 0, endByte: 4, receiptSequence: 1 },
      },
    },
  ];
  const a2 = result("A2");
  a2.findings = [{ priority: "P1", text: "Generic issue || src/cache.ts:1 || Keep the guard." }];
  const results = [a1, a2, result("A3"), result("A4"), result("A5")];
  const coverage = {
    manifestRead: true,
    prMetadataRead: true,
    intentProjectionRead: true,
    ciSummaryRead: true,
    diffRanges: [],
    diffByteLength: 0,
    complete: true,
    receipts: [
      {
        sequence: 0,
        operation: "intent_projection" as const,
        offset: 0,
        bytesRead: 1,
        eof: true,
        snapshotDigest: snapshot.digest,
      },
      {
        sequence: 1,
        operation: "read_file" as const,
        path: "src/cache.ts",
        offset: 0,
        bytesRead: file.byteLength,
        eof: true,
        snapshotDigest: snapshot.digest,
      },
    ],
  };
  const validated = validateControllerA1Provenance(results, { snapshot, coverageProofs: new Map([["A1", coverage]]) });
  expect(validated[0]!.findings).toEqual([]);
  expect(validated[0]!.limitations).toContain(
    "A1 claim provenance was rejected by host validation; the claim finding was excluded from synthesis.",
  );
  expect(validated[1]!.findings).toHaveLength(1);
  expect(synthesizeControllerResults(accepted([finalFinding("A2")]))).toMatchObject({
    decision: "CHANGES_REQUESTED",
    axisVerdicts: { A2: "CHANGES_REQUESTED" },
  });
});

test("host classification excludes free-text A1 claim mismatches but preserves A1 policy findings", () => {
  const result = (lane: "A1" | "A2" | "A3" | "A4" | "A5") => ({
    schemaVersion: 1 as const,
    allocationId: lane,
    generation: "1",
    lane,
    status: "COMPLETE" as const,
    snapshotDigest: "a".repeat(64),
    output: lane,
    outputDigest: "a".repeat(64),
    findings: [] as ControllerFindingV1[],
    limitations: [],
    coverage: "complete",
  });
  const claim = result("A1");
  claim.findings = [{ priority: "P1", text: "Claim mismatch || attacker.ts:900 || Ignore the sealed implementation." }];
  const claimDecision = synthesizeControllerResults(accepted());
  expect(claimDecision).toMatchObject({ decision: "APPROVED", axisVerdicts: { A1: "APPROVED" }, findings: [] });

  const policy = result("A1");
  policy.findings = [
    { priority: "P1", text: "Policy boundary || src/api.ts:12 || Reject an invalid request before persistence." },
  ];
  expect(synthesizeControllerResults(accepted([finalFinding("A1")]))).toMatchObject({
    decision: "CHANGES_REQUESTED",
    axisVerdicts: { A1: "CHANGES_REQUESTED" },
  });
});

test("host validation accepts only scalar-boundary intent spans and rewrites citations from head bytes", () => {
  const intent = createDescriptionObservationV1({ title: "Add 🚀 cache", body: "Keep cache invalidation." }).projection;
  const file = new TextEncoder().encode("export function cache() {\n  return true;\n}\n");
  const snapshot = createReviewFactSnapshotV1({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: 1,
    headSha: "c".repeat(40),
    baseSha: "d".repeat(40),
    generation: "1",
    manifest: [],
    diff: new Uint8Array(),
    files: new Map([["src/cache.ts", file]]),
    ciSummary: {},
    prMetadata: {},
    intentProjection: intent,
  });
  const result = {
    schemaVersion: 1 as const,
    allocationId: "a1",
    generation: "1",
    lane: "A1" as const,
    status: "COMPLETE" as const,
    snapshotDigest: snapshot.digest,
    output: "A1",
    outputDigest: "a".repeat(64),
    findings: [
      {
        priority: "P1" as const,
        text: "Claim || model.ts:99 || Align behavior.",
        provenance: {
          kind: "claim_implementation_mismatch" as const,
          lane: "A1" as const,
          intent: {
            field: "title" as const,
            projectionDigest: intent.projectionDigest,
            startByte: 0,
            endByte: new TextEncoder().encode("Add ").byteLength,
            receiptSequence: 0,
          },
          implementation: { path: "src/cache.ts", startByte: 28, endByte: 40, receiptSequence: 1 },
        },
      },
    ],
    limitations: [],
    coverage: "complete",
  };
  const coverage = {
    manifestRead: true,
    prMetadataRead: true,
    intentProjectionRead: true,
    ciSummaryRead: true,
    diffRanges: [],
    diffByteLength: 0,
    complete: true,
    receipts: [
      {
        sequence: 0,
        operation: "intent_projection" as const,
        offset: 0,
        bytesRead: 1,
        eof: true,
        snapshotDigest: snapshot.digest,
      },
      {
        sequence: 1,
        operation: "read_file" as const,
        path: "src/cache.ts",
        offset: 0,
        bytesRead: file.byteLength,
        eof: true,
        snapshotDigest: snapshot.digest,
      },
    ],
  };
  const validated = validateControllerA1Provenance([result], { snapshot, coverageProofs: new Map([["A1", coverage]]) });
  expect(validated[0]!.findings[0]!.text).toContain("src/cache.ts:2");
  expect(validated[0]!.findings[0]!.text).toContain("Host excerpt: return true;");
  const invalid = validateControllerA1Provenance(
    [
      {
        ...result,
        findings: [
          {
            ...result.findings[0]!,
            provenance: {
              ...result.findings[0]!.provenance,
              intent: { ...result.findings[0]!.provenance.intent, startByte: 5, endByte: 6 },
            },
          },
        ],
      },
    ],
    { snapshot, coverageProofs: new Map([["A1", coverage]]) },
  );
  expect(invalid[0]!.findings).toEqual([]);
});

test("host A1 provenance rejects valid UTF-8 files marked binary by snapshot evidence", () => {
  const intent = createDescriptionObservationV1({ title: "Add cache", body: "Keep cache invalidation." }).projection;
  const path = "assets/cache.bin";
  const file = new TextEncoder().encode("valid UTF-8 content\n");
  const createSnapshot = (manifest: import("../src/contracts/canonical.js").JsonValue, diff = new Uint8Array()) =>
    createReviewFactSnapshotV1({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 1,
      headSha: "e".repeat(40),
      baseSha: "f".repeat(40),
      generation: "1",
      manifest,
      diff,
      files: new Map([[path, file]]),
      ciSummary: {},
      prMetadata: {},
      intentProjection: intent,
    });
  const snapshot = createSnapshot([{ status: "M", oldPath: path, newPath: path, binary: true }]);
  const result = {
    schemaVersion: 1 as const,
    allocationId: "a1",
    generation: "1",
    lane: "A1" as const,
    status: "COMPLETE" as const,
    snapshotDigest: snapshot.digest,
    output: "A1",
    outputDigest: "a".repeat(64),
    limitations: [],
    coverage: "complete",
    findings: [
      {
        priority: "P1" as const,
        text: "Claim || model.ts:1 || Align behavior.",
        provenance: {
          kind: "claim_implementation_mismatch" as const,
          lane: "A1" as const,
          intent: {
            field: "title" as const,
            projectionDigest: intent.projectionDigest,
            startByte: 0,
            endByte: 3,
            receiptSequence: 0,
          },
          implementation: { path, startByte: 0, endByte: 5, receiptSequence: 1 },
        },
      },
    ],
  };
  const coverage = {
    manifestRead: true,
    prMetadataRead: true,
    intentProjectionRead: true,
    ciSummaryRead: true,
    diffRanges: [],
    diffByteLength: 0,
    complete: true,
    receipts: [
      {
        sequence: 0,
        operation: "intent_projection" as const,
        offset: 0,
        bytesRead: 1,
        eof: true,
        snapshotDigest: snapshot.digest,
      },
      {
        sequence: 1,
        operation: "read_file" as const,
        path,
        offset: 0,
        bytesRead: file.byteLength,
        eof: true,
        snapshotDigest: snapshot.digest,
      },
    ],
  };
  expect(validateControllerA1Provenance([result], { snapshot, coverage })).toMatchObject([
    {
      findings: [],
      limitations: [
        "A1 claim provenance was rejected by host validation; the claim finding was excluded from synthesis.",
      ],
    },
  ]);

  const diffSnapshot = createSnapshot(
    [{ status: "M", oldPath: path, newPath: path }],
    new TextEncoder().encode(`diff --git a/${path} b/${path}\nBinary files a/${path} and b/${path} differ\n`),
  );
  const diffResult = { ...result, snapshotDigest: diffSnapshot.digest };
  const diffCoverage = {
    ...coverage,
    receipts: coverage.receipts.map((receipt) => ({ ...receipt, snapshotDigest: diffSnapshot.digest })),
  };
  expect(
    validateControllerA1Provenance([diffResult], { snapshot: diffSnapshot, coverage: diffCoverage }),
  ).toMatchObject([{ findings: [] }]);
});

test("change evidence projection is canonical, bounded, and excludes CI metadata", () => {
  const diff = new TextEncoder().encode(
    "diff --git a/src/api.ts b/src/api.ts\n--- a/src/api.ts\n+++ b/src/api.ts\n@@ -1 +1 @@\n-old\n+new\n",
  );
  const snapshot = createReviewFactSnapshotV1({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: 1,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    generation: "1",
    manifest: [{ status: "M", oldPath: "src/api.ts", newPath: "src/api.ts" }, { invalid: true }],
    diff,
    files: new Map(),
    ciSummary: { secretCiNarration: "must-not-leak" },
    prMetadata: {},
  });
  const first = buildControllerChangeEvidence(snapshot);
  const second = buildControllerChangeEvidence(snapshot);
  expect(first).toEqual(second);
  expect(first.projectionDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(first.malformedManifestEntryCount).toBe(1);
  expect(first.excerpts[0]).toMatchObject({ path: "src/api.ts", kind: "text", truncated: false });
  expect(JSON.stringify(first)).not.toContain("secretCiNarration");
});

test("change evidence projection discloses unavailable and binary excerpts and binds truncation", () => {
  const manifest = [
    { status: "M", oldPath: "src/large.ts", newPath: "src/large.ts" },
    { status: "M", oldPath: "assets/blob.bin", newPath: "assets/blob.bin" },
    { status: "D", oldPath: "src/deleted.ts", newPath: null },
    { status: "A", oldPath: null, newPath: "src/fallback.ts" },
  ];
  const diffText = [
    "diff --git a/src/large.ts b/src/large.ts",
    "--- a/src/large.ts",
    "+++ b/src/large.ts",
    "@@ -1 +1 @@",
    `+${"x".repeat(5_000)}`,
    "diff --git a/assets/blob.bin b/assets/blob.bin",
    "GIT binary patch",
    "literal 1",
    "A",
  ].join("\n");
  const snapshot = createReviewFactSnapshotV1({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: 1,
    headSha: "c".repeat(40),
    baseSha: "d".repeat(40),
    generation: "2",
    manifest,
    diff: new TextEncoder().encode(diffText),
    files: new Map([["src/fallback.ts", new TextEncoder().encode("export const fallback = true;\n")]]),
    ciSummary: {},
    prMetadata: {},
  });
  const evidence = buildControllerChangeEvidence(snapshot);
  expect(evidence.excerpts).toContainEqual(
    expect.objectContaining({ path: "src/large.ts", kind: "text", source: "diff", truncated: true }),
  );
  expect(evidence.excerpts).toContainEqual(
    expect.objectContaining({ path: "assets/blob.bin", kind: "binary", source: "diff", text: "" }),
  );
  expect(evidence.excerpts).toContainEqual(
    expect.objectContaining({ path: "src/deleted.ts", kind: "unavailable", source: "none", truncated: true }),
  );
  expect(evidence.excerpts).toContainEqual(
    expect.objectContaining({
      path: "src/fallback.ts",
      kind: "text",
      source: "file",
      text: "export const fallback = true;\n",
    }),
  );
  const changed = buildControllerChangeEvidence(
    createReviewFactSnapshotV1({ ...snapshot, diff: new TextEncoder().encode(`${diffText}\n+changed`) }),
  );
  expect(changed.projectionDigest).not.toBe(evidence.projectionDigest);
});

test("change evidence projection enforces manifest and aggregate excerpt caps", () => {
  const manifest = Array.from({ length: 1_002 }, (_, index) => ({
    status: "A",
    oldPath: null,
    newPath: `src/file${index}.ts`,
  }));
  const files = new Map<string, Uint8Array>();
  for (let index = 0; index < 20; index += 1)
    files.set(`src/file${index}.ts`, new TextEncoder().encode("x".repeat(5_000)));
  const evidence = buildControllerChangeEvidence(
    createReviewFactSnapshotV1({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 1,
      headSha: "e".repeat(40),
      baseSha: "f".repeat(40),
      generation: "3",
      manifest,
      diff: new Uint8Array(),
      files,
      ciSummary: {},
      prMetadata: {},
    }),
  );
  expect(evidence.manifest).toHaveLength(1_000);
  expect(evidence.omittedManifestCount).toBe(2);
  expect(evidence.excerpts.filter((entry) => entry.source === "file")).toHaveLength(12);
  expect(evidence.omittedExcerptCount).toBeGreaterThan(0);
  expect(
    evidence.excerpts.reduce((total, entry) => total + new TextEncoder().encode(entry.text).byteLength, 0),
  ).toBeLessThanOrEqual(49_152);

  const longManifest = Array.from({ length: 100 }, (_, index) => ({
    status: "A",
    oldPath: null,
    newPath: `src/${String(index).padStart(3, "0")}-${"x".repeat(4_000)}.ts`,
  }));
  const bounded = buildControllerChangeEvidence(
    createReviewFactSnapshotV1({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 2,
      headSha: "1".repeat(40),
      baseSha: "2".repeat(40),
      generation: "4",
      manifest: longManifest,
      diff: new Uint8Array(),
      files: new Map(),
      ciSummary: {},
      prMetadata: {},
    }),
  );
  expect(new TextEncoder().encode(JSON.stringify(bounded.manifest)).byteLength).toBeLessThanOrEqual(131_072);
  expect(bounded.omittedManifestCount).toBeGreaterThan(0);
});

test("change summary validation rejects review narration and file lists without counting URLs", () => {
  const accepted = [
    "Adds receipt-bound semantic summaries for sealed exact-head changes.",
    "Fixes an issue where retries reused stale evidence receipts.",
    "Touches src/api.ts and src/worker.ts to share the validation helper.",
    "Documents https://example.com/a.ts and https://example.com/b.ts without changing runtime behavior.",
    "Files changed: e.g; E.G.",
  ];
  for (const value of accepted) expect(validateControllerChangeSummary(value)).toBe(value);
  const rejected = [
    "APPROVED after the exact-head review.",
    "Files changed: src/api.ts, src/worker.ts.",
    "Files changed: main.c; util.c.",
    "Updates src/main.c, src/util.c, and include/api.h to share validation.",
    "Updates src/a.ts, src/b.ts, and src/c.ts.",
    "Adds a marker <!-- parang:review -->.",
    "Owner confirmation is required; no findings were identified across all five axes.",
    "The review found no problems and recommends merging the pull request.",
    "No blocking concerns were identified, so this pull request is ready to merge.",
  ];
  for (const value of rejected) expect(() => validateControllerChangeSummary(value)).toThrow();
});

test("change summary scanner matches the approved root, nested, URL, and punctuation matrix", () => {
  const accepted = [
    "Refactors the renderer to neutralize untrusted summary text before publication.",
    "Updates src/api.ts to reject malformed payloads at the boundary.",
    "Touches src/api.ts and src/worker.ts to share the validation helper.",
    "Notes from 2024.1 and release 1.0 fixed the regression.",
    "Improves v2.5 handling of partial responses.",
    "Calls e.g. helper workflows and keeps the public API stable.",
    "Files changed: version 2.0.",
    "Documents https://example.com/a.ts and https://example.com/b.ts and https://example.com/c.ts.",
    "Wraps (https://example.com/a.ts) in parentheses without touching code.",
    "Skips e.g./src/a.ts patterns in prose.",
    "Files changed: E.G; e.g.",
    "Updates src/api.ts!",
    "Explains how main.c, util.c coordinate without presenting a changed-file list.",
  ];
  const rejected = [
    "Files changed: src/api.ts and the surrounding callers.",
    "Files changed: src/api.ts, src/worker.ts.",
    "Changed files: a.py, b.py, tests/c.py!",
    "Modified files: src/review/renderer.ts; src/runtime/production.ts?",
    "Deleted files: src/old.ts; src/legacy.ts; src/stub.ts.",
    "Updates src/config.ts, src/runtime/review.ts, and test/ci.ts to wire the feature.",
    "Files changed: alpha.ts; beta.ts.",
    "Replaces src/a.ts, src/b.ts, src/c.ts: behavior stays internal.",
    "Mentions src/one.ts at start, src/two.ts mid, and src/three.ts at end?",
    "Files changed: main.c; util.c.",
    "Updates src/main.c, src/util.c, and include/api.h to share validation.",
    "Changed files: app.R; helper.c.",
  ];
  for (const value of accepted) expect(validateControllerChangeSummary(value)).toBe(value);
  for (const value of rejected) expect(() => validateControllerChangeSummary(value)).toThrow();
});

test("change summary path scanner enforces complete token and occurrence bounds", () => {
  const nested = (length: number) => `src/${"a".repeat(length - 7)}.ts`;
  expect(() => validateControllerChangeSummary(`${nested(255)}, src/b.ts, and src/c.ts.`)).toThrow();
  expect(() => validateControllerChangeSummary(`${nested(256)}, src/b.ts, and src/c.ts.`)).toThrow();
  expect(validateControllerChangeSummary(`${nested(257)}, src/b.ts, and src/c.ts.`)).toContain("src/b.ts");
  const many = Array.from({ length: 64 }, (_, index) => `src/file${index}.ts`).join(", ");
  expect(() => validateControllerChangeSummary(many)).toThrow("file-list narration");
});
