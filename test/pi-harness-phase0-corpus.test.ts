import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

const root = new URL("../contracts/pi-harness-v1/", import.meta.url);

async function artifact<T>(path: string, sha256: string): Promise<T> {
  const bytes = await Bun.file(new URL(path, root)).bytes();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

describe("Pi harness Phase-0 corpus and safety lock", () => {
  test("locks both approved large-PR corpus identities and dimensions", async () => {
    const manifest = await artifact<{ corpora: Array<Record<string, unknown>> }>(
      "corpus-manifest-v1.json",
      "07e116ae65ce4865ebbe8204c8720cace7856bbb50147086a19481d09420468e",
    );
    expect(manifest.corpora).toEqual([
      {
        corpusId: "parang-pr-1",
        repository: "snowykr/parang",
        pullRequest: 1,
        baseOid: "96e0772fadfe7a9c302c35c4814277438a46f513",
        headOid: "e526b2709e9813569dc95a67198826fcfad1c3db",
        capture: {
          command: "git diff --no-ext-diff --binary 96e0772fadfe7a9c302c35c4814277438a46f513 e526b2709e9813569dc95a67198826fcfad1c3db",
          sha256: "f4984fa6d610aa1fc519163597b9cf938989b3bee09c34540974dcc5e5f5a250",
          bytes: 739375,
          lines: 12919,
          changedPaths: 107,
          additions: 12273,
          deletions: 0,
        },
      },
      {
        corpusId: "pandas-booster-pr-18",
        repository: "snowykr/pandas-booster",
        pullRequest: 18,
        baseOid: "e0c3b24888704ddbd9bb7905d8dd31dcd4e2e866",
        headOid: "47c20a076430e99cdce91c04d1a36c6df434fbb3",
        capture: {
          patchBytes: 256797,
          diffLines: 7687,
          changedPaths: 52,
          additions: 4524,
          deletions: 2154,
          sealedBundleEntries: 94,
          sealedBundleBytes: 863780,
        },
      },
    ]);
  });

  test("keeps acceptedTool evidence and ordinary MERGE_READY authority closed", async () => {
    const contract = await artifact<Record<string, any>>(
      "safety-contract-v1.json",
      "fd6c8ebdfad58e2ab71a18590020e70a45cc28900c428a7a7ab8c65e6141d82b",
    );
    expect(contract.computeSeam).toBe("after-materializeExactHeadBundle");
    expect(contract.acceptedConversation).toEqual({
      requireSuccessOutcome: true,
      requireAcceptedTool: true,
      evidenceAuthority: "acceptedTool-only",
      failedCancelledExhaustedOrRepairedTranscriptAuthority: false,
    });
    expect(contract.currentness).toMatchObject({
      reviewedHeadShaMustEqualExpectedHeadOid: true,
      repositoryReviewConfigIdMustMatch: true,
      liveClaimMustMatch: true,
      checkBeforeFilePersistence: true,
      checkBeforeDatabaseEvidenceRecord: true,
      publicationAndMergeRecheckCurrentness: true,
    });
    expect(contract.mergeReady).toMatchObject({
      authority: "existing-ordinary-lifecycle-only",
      piMayPublishOrMergeDirectly: false,
      requireTerminalVerdict: true,
      requireEvidenceValid: true,
      requireCurrentExactHead: true,
      requireCurrentPassingCi: true,
      failureVerdict: "OWNER_CONFIRMATION_REQUIRED",
    });
  });

  test("locks repair retry indexing and worker-specific outer traces", async () => {
    const fixtures = await artifact<Record<string, any[]>>(
      "fixtures/safety-routes-v1.json",
      "6a080d4b38254fd052eb7fce39941d29118384bba5321ea7233234509daf5ec9",
    );
    const repairFailure = fixtures.correctedEnvelopeRepair?.find((row) => row.caseId === "target-0-repair-schema-failure");
    expect(repairFailure.records).toEqual([
      { retry: 0, outcome: "schema" },
      { retry: 0, outcome: "schema", repaired: true, diagnosticCode: "corrected_envelope_validation_rejected" },
    ]);
    const retryOne = fixtures.correctedEnvelopeRepair?.find((row) => row.caseId === "target-1-repair-server-failure");
    expect(retryOne.records.every((record: { retry: number }) => record.retry === 1)).toBe(true);

    const primaryStale = fixtures.outerBoundaryParity?.find((row) => row.caseId === "primary-pre-route-stale");
    expect(primaryStale).toMatchObject({ result: { kind: "stale" }, append: [] });
    expect(primaryStale.result).not.toHaveProperty("routeId");
    const primaryExhausted = fixtures.outerBoundaryParity?.find((row) => row.caseId === "primary-pre-route-exhausted");
    expect(primaryExhausted).toMatchObject({ result: { kind: "exhausted", routeId: "P1" }, append: [] });
    for (const row of fixtures.outerBoundaryParity?.filter((candidate) => candidate.worker === "synthesis") ?? []) {
      expect(row.append).toEqual([{ kind: row.result.kind, attempts: [] }]);
    }
  });
});
