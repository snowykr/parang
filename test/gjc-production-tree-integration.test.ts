import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/contracts/canonical.js";
import { createReviewFactSnapshotV1 } from "../src/runtime/gjc-lane-broker.js";
import {
  boundedUtf8EvidenceChunkV1,
  nativeLifecycleFailureRequiresOwnerConfirmation,
  runGjcProductionTree,
} from "../src/runtime/gjc-production-tree-launcher.js";
import {
  ciAuthorizationFingerprint,
  ciProofPassed,
  ciStatus,
  isNeedsHuman,
  isReviewGeneratedCheck,
} from "../src/runtime/production-command.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { type PublicationSourceAuthorityV1, publishReview } from "../src/workers/publication.js";

const repository = {
  id: "host-authority-repo",
  provider: "github" as const,
  externalId: "acme/host-authority",
  owner: "acme",
  name: "host-authority",
  defaultBranch: "main",
  reviewConfigId: "1".repeat(64),
};
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const digest = "c".repeat(64);

function descriptionIdentity(): {
  snapshotKey: string;
  descriptionSnapshotKey: string;
  observedDescriptionDigest: string;
  projectionDigest: string;
} {
  const snapshotKey = makeDescriptionSnapshotKey({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: digest,
  });
  return {
    observedDescriptionDigest: digest,
    projectionDigest: "d".repeat(64),
    snapshotKey,
    descriptionSnapshotKey: snapshotKey,
  };
}

function identity(overrides: Partial<PublicationIntentV2Identity> = {}): PublicationIntentV2Identity {
  return {
    channel: "review",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    verdict: "APPROVED",
    evidenceEpoch: digest,
    reviewConfigId: repository.reviewConfigId,
    policyDigest: "e".repeat(64),
    ...descriptionIdentity(),
    ...overrides,
  };
}

describe("host authority and production integration seams", () => {
  test("preserves UTF-8 scalar boundaries in bounded exact-head chunks", () => {
    const bytes = new TextEncoder().encode(`${"a".repeat(39_999)}💥tail`);
    const first = boundedUtf8EvidenceChunkV1(bytes, 0, 40_000);
    expect(first).toEqual({ bytesRead: 39_999, eof: false, text: "a".repeat(39_999) });
    expect(boundedUtf8EvidenceChunkV1(bytes, first.bytesRead, 40_000)).toEqual({
      bytesRead: 8,
      eof: true,
      text: "💥tail",
    });
    expect(() => boundedUtf8EvidenceChunkV1(new Uint8Array([0xff]), 0, 40_000)).toThrow(/boundary-aligned UTF-8/);
    expect(boundedUtf8EvidenceChunkV1(bytes, bytes.byteLength, 1)).toEqual({ bytesRead: 0, eof: true, text: "" });
  });

  test("uses all checks for CI admission but identifies review-only exclusions", () => {
    const excluded = { name: "PR contract bootstrap", state: "FAILURE", bucket: "fail", needsHuman: true } as const;
    const passing = { name: "unit", state: "SUCCESS", bucket: "pass" } as const;
    expect(isReviewGeneratedCheck(excluded)).toBe(true);
    expect(isReviewGeneratedCheck({ name: " validate exact-head PR contract " })).toBe(true);
    expect(isReviewGeneratedCheck({ name: "unit" })).toBe(false);
    expect(isNeedsHuman(excluded)).toBe(true);
    expect(ciProofPassed({ requiredCiChecks: ["unit"] }, [passing, excluded])).toBe(false);
    expect(ciStatus({ requiredCiChecks: ["unit"] }, [passing, excluded])).toBe("FAILED");
    expect(ciAuthorizationFingerprint({ requiredCiChecks: ["unit"] }, headSha, baseSha, [passing])).not.toBe(
      ciAuthorizationFingerprint({ requiredCiChecks: ["unit"] }, headSha.toUpperCase(), baseSha.toUpperCase(), [
        passing,
        excluded,
      ]),
    );
  });

  test("requires host-derived native publication authority to match its source", async () => {
    const authority: PublicationSourceAuthorityV1 = {
      schemaVersion: 1,
      treeId: "tree-host",
      sourceTreeId: "tree-host",
      sourceSnapshotDigest: digest,
      engineBindingDigest: "f".repeat(64),
      rawEvidenceDigest: "1".repeat(64),
      receiptLedgerDigest: "2".repeat(64),
      validatedFindingsDigest: "3".repeat(64),
      acceptedAdjudicationDigest: "4".repeat(64),
      finalEvidenceDigest: "5".repeat(64),
      acceptedSynthesisDigest: "6".repeat(64),
      verdict: "APPROVED",
      finalFindings: [],
      limitations: [],
      coverage: { A1: "host", A2: "host", A3: "host", A4: "host", A5: "host" },
    };
    const dependencies = {
      repositories: {} as never,
      repositoryId: repository.id,
      gateway: {} as never,
      isCurrent: async () => true,
      pr: { owner: repository.owner, repo: repository.name, number: 7, headSha } as never,
      body: `review\n${sha256Hex("marker")}`,
      verifyMutationTarget: async () => "formal_review" as const,
      mutationAllowed: () => true,
      evidenceEpoch: digest,
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: "e".repeat(64),
      channel: "review" as const,
      sourceAuthority: authority,
      sourceTreeId: "forged-tree",
      sourceSnapshotDigest: digest,
      acceptedSynthesisDigest: authority.acceptedSynthesisDigest,
      descriptionIdentity: descriptionIdentity(),
    };
    const result = await publishReview("APPROVED", dependencies);
    expect(result).toMatchObject({ kind: "stale", code: "publication_authority_mismatch" });
  });

  test("does not materialize review publication provenance without complete source fields", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const base = identity();
      expect(() =>
        repositories.materializePublicationIntentV2({ ...base, body: `review\n${publicationMarkerV2(base)}` }),
      ).toThrow(/exact native provenance/);
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...base,
          body: `review\n${publicationMarkerV2(base)}`,
          sourceTreeId: "tree",
          sourceSnapshotDigest: digest,
          acceptedSynthesisDigest: digest,
        }),
      ).toThrow(/accepted adjudication authority/);
      expect(
        database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_publication_intents").get()
          ?.count,
      ).toBe(0);
    } finally {
      database.close();
    }
  });

  test("classifies only deterministic native custody failures as owner-confirmation terminal", () => {
    expect(
      nativeLifecycleFailureRequiresOwnerConfirmation("native adjudication allocation lacks complete host authority"),
    ).toBe(true);
    expect(nativeLifecycleFailureRequiresOwnerConfirmation("worker exited before document submission")).toBe(false);
    expect(nativeLifecycleFailureRequiresOwnerConfirmation(undefined)).toBe(false);
  });

  test("fails closed before worker or model execution when exact-head identity differs", async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const engineDigest = repositories.insertOrGetReviewEngineBindingComponentsV1({
        lanePromptDigest: "1".repeat(64),
        masterSystemPromptDigest: "2".repeat(64),
        masterTaskPromptDigest: "3".repeat(64),
        masterAdjudicationPromptDigest: "4".repeat(64),
        workerToolSchemaDigest: "5".repeat(64),
        brokerFrameSchemaDigest: "6".repeat(64),
        hostPolicyBundleDigest: "7".repeat(64),
      });
      const tree = repositories.admitReviewAgentTreeV2({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        presetId: "preset",
        reviewConfigId: repository.reviewConfigId,
        engineDigest,
        snapshotDigest: digest,
      });
      const snapshot = createReviewFactSnapshotV1({
        repository: { owner: repository.owner, name: repository.name },
        pullRequestNumber: 7,
        headSha,
        baseSha,
        generation: "exact-head",
        manifest: [],
        diff: new Uint8Array(),
        files: new Map(),
        ciSummary: { status: "PASSED" },
        prMetadata: { state: "OPEN" },
      });
      let modelStreams = 0;
      await expect(
        runGjcProductionTree({
          repositories,
          tree,
          snapshot,
          worktreePath: "/missing-worktree",
          factsPath: "/missing-facts",
          statePath: "/missing-state",
          workerPath: "/missing-worker",
          bwrapPath: "/missing-bwrap",
          modelTransport: {
            preset: "preset",
            async *stream() {
              modelStreams += 1;
              yield null;
            },
          },
          evidenceEpoch: digest,
        }),
      ).rejects.toThrow(/exact-head identity mismatch/);
      expect(modelStreams).toBe(0);
    } finally {
      database.close();
    }
  });
});
