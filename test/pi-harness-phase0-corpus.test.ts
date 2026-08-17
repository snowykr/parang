import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../contracts/pi-harness-v1/", import.meta.url);

async function verifyArtifact(path: string, sha256: string): Promise<Uint8Array> {
  const bytes = await Bun.file(new URL(path, root)).bytes();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
  return bytes;
}

async function artifact<T>(path: string, sha256: string): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await verifyArtifact(path, sha256))) as T;
}
type ApprovedArtifact = { path: string; sha256: string };
type Capture = { sha256: string; bytes: number; lines: number; changedPaths: number; additions: number; deletions: number };
type Corpus = { baseOid: string; headOid: string; capture: Capture };
type RepairRoute = { caseId: string; targetRetry: number; reduction: string; records: Array<{ retry: number; outcome: string }>; repairAttempts: number };
type OuterRoute = { caseId: string; worker: string; phase: string; append: unknown[]; result: { kind: string; routeId?: string } };
type SafetyFixtures = { correctedEnvelopeRepair: RepairRoute[]; outerBoundaryParity: OuterRoute[]; policyConvergence: unknown[] };
type ApprovalManifest = { approvedArtifacts: ApprovedArtifact[] };
type CorpusManifest = { corpora: Corpus[] };

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function requireArray<T>(value: unknown, label: string, isEntry: (entry: unknown) => entry is T): T[] {
  if (!Array.isArray(value) || !value.every(isEntry)) throw new TypeError(`${label} must be a valid array`);
  return value;
}

function isApprovedArtifact(value: unknown): value is ApprovedArtifact {
  const entry = requireRecord(value, "approved artifact");
  return typeof entry.path === "string" && /^[a-f0-9]{64}$/.test(String(entry.sha256));
}

function isCorpus(value: unknown): value is Corpus {
  const entry = requireRecord(value, "corpus");
  const capture = requireRecord(entry.capture, "corpus capture");
  return typeof entry.baseOid === "string" && typeof entry.headOid === "string"
    && typeof capture.sha256 === "string" && ["bytes", "lines", "changedPaths", "additions", "deletions"].every((key) => typeof capture[key] === "number");
}

function isRepairRoute(value: unknown): value is RepairRoute {
  const entry = requireRecord(value, "repair route");
  return typeof entry.caseId === "string" && typeof entry.targetRetry === "number"
    && typeof entry.reduction === "string" && typeof entry.repairAttempts === "number"
    && requireArray(entry.records, "repair records", (record): record is { retry: number; outcome: string } => {
      const value = requireRecord(record, "repair record");
      return typeof value.retry === "number" && typeof value.outcome === "string";
    }) !== undefined;
}

function isOuterRoute(value: unknown): value is OuterRoute {
  const entry = requireRecord(value, "outer route");
  const result = requireRecord(entry.result, "outer route result");
  return typeof entry.caseId === "string" && typeof entry.worker === "string" && typeof entry.phase === "string"
    && Array.isArray(entry.append) && typeof result.kind === "string";
}

describe("Pi harness Phase-0 corpus and safety lock", () => {
  test("hashes the two approved corpus payloads and measures their dimensions", async () => {
    const approval = await artifact<ApprovalManifest>(
      "approval-manifest-v1.json",
      "d4ed172da4d058900978ab48c86dc310c0506f3e8d4b5597fa2c82d98296f7e8",
    );
    const approvedArtifacts = requireArray(approval.approvedArtifacts, "approved artifacts", isApprovedArtifact);
    const approved = new Map(approvedArtifacts.map((entry) => [entry.path, entry.sha256] as const));
    expect(approved.size).toBe(14);
    expect([...approved.entries()].sort(([left], [right]) => left.localeCompare(right))).toEqual([
      ["../../.gjc/_session-019f89e3-7ad1-7000-91c9-c9ed304846a1/plans/ralplan/019f89e3-7ad1-7000-91c9-c9ed304846a1/stage-84-final.md", "69089a02d538cacb1a69d33ded12077044e09d6c3508853042c128d90aec1e0a"],
      ["../../test/fixtures/pi-harness-v1/phase0/pi-public-api-probe-v1.result.json", "779254aeee13f4d1cd3e45840300b38db9ebf0482fe1bcc9fffe1a78110ff68f"],
      ["../../test/fixtures/pi-harness-v1/phase0/pi-public-api-probe-v1.ts", "090b5eac61735aee2933fec1cd48afcdbadd897186fb879495fbd64974ae36af"],
      ["../pi-harness-phase-0/telemetry-schema.json", "e86b03e3c87ee6fdd225ed04b167af859b35b0892c36d22c4c328f649f813bd7"],
      ["../pi-harness-phase-0/telemetry-schema.sha256", "360f764f0f71345f0d86cc67b84f84100e5ac0826984b6be36c80257b731fe04"],
      ["bootstrap-contract-v1.json", "7a280db5f0b2206ca26e0b117a4be8a480f73dca7b9a1e57d2b04f74c201ee6f"],
      ["corpus-manifest-v1.json", "22c0b1077d9bf60ea45a13ca6fa064b02690054f85923c80b2cb601f387e79b6"],
      ["fixtures/bootstrap-traces-v1.json", "7b19246a73d8ad59355dc981941e91552f569d5dcd02430d1eeb444b0b5d29b0"],
      ["fixtures/corpus-coverage-v1.json", "4238e3e9b28c57b695843803f31c24504024d37540eccb0fa774a1662caa1993"],
      ["fixtures/safety-routes-v1.json", "15dd664f9c1360ff3a0df989ab0265b86c27d935ab0326cf3dad019e9948766a"],
      ["package-lock-v1.json", "cbcc486ad047efa5a7b1c4727fa1d62a7a06c37906068f096b6bb32515b0eede"],
      ["pi-closure-v1.bun.lock", "8452374389bde8b42da63405a1f28f04621aa2f205a5ab260d913e914c12496c"],
      ["pi-profile-v1.json", "3b0f881592fca384294c22acb5e572ebbde82d46aa961f74a6d47046af3060df"],
      ["safety-contract-v1.json", "fd6c8ebdfad58e2ab71a18590020e70a45cc28900c428a7a7ab8c65e6141d82b"],
    ]);
    for (const entry of approvedArtifacts) await verifyArtifact(entry.path, entry.sha256);
    const packageLockSha256 = approved.get("package-lock-v1.json");
    const closureSha256 = approved.get("pi-closure-v1.bun.lock");
    const profileSha256 = approved.get("pi-profile-v1.json");
    const corpusSha256 = approved.get("corpus-manifest-v1.json");
    if (!packageLockSha256 || !closureSha256 || !profileSha256 || !corpusSha256) throw new TypeError("approval root omits a required corpus artifact");
    const profile = await artifact<{ packageLock: { path: string; sha256: string }; packageClosure: { path: string; sha256: string }; apiProbe: { command: string } }>(
      "pi-profile-v1.json",
      profileSha256,
    );
    expect(profile.packageLock).toEqual({
      path: "package-lock-v1.json",
      sha256: packageLockSha256,
    });
    expect(profile.packageClosure).toEqual({
      path: "pi-closure-v1.bun.lock",
      sha256: closureSha256,
    });
    expect(profile.apiProbe.command).toContain("bun install --frozen-lockfile --ignore-scripts");

    const manifest = await artifact<CorpusManifest>("corpus-manifest-v1.json", corpusSha256);
    const corpora = requireArray(manifest.corpora, "corpora", isCorpus);
    expect(corpora).toHaveLength(2);
    const [parang, pandas] = corpora;
    if (!parang || !pandas) throw new TypeError("corpus manifest must contain two corpora");
    const run = (args: string[], cwd: string) => {
      const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
      return new Uint8Array(result.stdout);
    };
    const dimensions = (cwd: string, baseOid: string, headOid: string) => {
      const payload = run(["git", "diff", "--no-ext-diff", "--binary", baseOid, headOid], cwd);
      const numstat = new TextDecoder().decode(run(["git", "diff", "--numstat", baseOid, headOid], cwd)).trim().split("\n");
      return {
        sha256: createHash("sha256").update(payload).digest("hex"),
        bytes: payload.byteLength,
        lines: new TextDecoder().decode(payload).split("\n").length - 1,
        changedPaths: numstat.length,
        additions: numstat.reduce((total, row) => total + Number(row.split("\t")[0]), 0),
        deletions: numstat.reduce((total, row) => total + Number(row.split("\t")[1]), 0),
      };
    };

    expect(dimensions(process.cwd(), parang.baseOid, parang.headOid)).toEqual({
      sha256: parang.capture.sha256,
      bytes: parang.capture.bytes,
      lines: parang.capture.lines,
      changedPaths: parang.capture.changedPaths,
      additions: parang.capture.additions,
      deletions: parang.capture.deletions,
    });

    const checkout = await mkdtemp(join(tmpdir(), "parang-pandas-booster-pr-18-"));
    try {
      run(["git", "init", "-q"], checkout);
      run(["git", "remote", "add", "origin", "https://github.com/snowykr/pandas-booster.git"], checkout);
      run(["git", "fetch", "--quiet", "--depth=1", "origin", pandas.baseOid, pandas.headOid], checkout);
      expect(dimensions(checkout, pandas.baseOid, pandas.headOid)).toEqual({
        sha256: pandas.capture.sha256,
        bytes: pandas.capture.bytes,
        lines: pandas.capture.lines,
        changedPaths: pandas.capture.changedPaths,
        additions: pandas.capture.additions,
        deletions: pandas.capture.deletions,
      });
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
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

  test("locks complete repair, routing, and policy-convergence fixtures", async () => {
    const fixturePayload = await artifact<Record<string, unknown>>(
      "fixtures/safety-routes-v1.json",
      "15dd664f9c1360ff3a0df989ab0265b86c27d935ab0326cf3dad019e9948766a",
    );
    const fixtures: SafetyFixtures = {
      correctedEnvelopeRepair: requireArray(fixturePayload.correctedEnvelopeRepair, "corrected envelope repair routes", isRepairRoute),
      outerBoundaryParity: requireArray(fixturePayload.outerBoundaryParity, "outer boundary routes", isOuterRoute),
      policyConvergence: requireArray(fixturePayload.policyConvergence, "policy convergence routes", (_): _ is unknown => true),
    };
    expect(fixtures.correctedEnvelopeRepair.map((row) => row.caseId)).toEqual([
      "target-0-original-schema", "target-0-repair-success", "target-0-repair-transport-failure",
      "target-0-repair-server-failure", "target-0-repair-timeout-failure", "target-0-repair-permanent-failure",
      "target-0-repair-schema-failure", "target-1-original-schema", "target-1-repair-success",
      "target-1-repair-transport-failure", "target-1-repair-server-failure", "target-1-repair-timeout-failure",
      "target-1-repair-permanent-failure", "target-1-repair-schema-failure",
    ]);
    for (const retry of [0, 1]) {
      const cases = fixtures.correctedEnvelopeRepair.filter((row) => row.targetRetry === retry);
      expect(cases.filter((row) => row.reduction === "exhaust-entered-route").map((row) => {
        const record = row.records.at(-1);
        if (!record) throw new TypeError("exhausted route must include a terminal record");
        return record.outcome;
      }).sort())
        .toEqual(["permanent", "schema", "server", "timeout", "transport"]);
      for (const row of cases) {
        expect(row.records.every((record: { retry: number }) => record.retry === retry)).toBe(true);
        expect(row.repairAttempts).toBeLessThanOrEqual(1);
      }
    }
    expect(fixtures.outerBoundaryParity.map((row) => row.caseId)).toEqual([
      ...(["P1", "P2", "P3", "P4", "P5"] as const).flatMap((phase) => [
        `primary-${phase}-pre-route-stale`, `primary-${phase}-pre-route-exhausted`,
        `primary-${phase}-entered-cancelled`, `primary-${phase}-entered-cancelled-after-existing-child-failures`,
        `primary-${phase}-entered-exhausted-sorted-failures`,
      ]),
      "c1-pre-admission-cancelled", "c1-pre-admission-exhausted", "c1-entered-cancelled",
      "c1-entered-cancelled-after-existing-child-failures", "c1-entered-exhausted-sorted-failures",
      "c2-first-pre-admission-cancelled", "c2-first-pre-admission-exhausted", "c2-first-entered-cancelled",
      "c2-first-entered-cancelled-after-existing-child-failures", "c2-first-entered-exhausted-sorted-failures",
      "c2-next-pre-admission-cancelled", "c2-next-pre-admission-exhausted", "c2-next-entered-cancelled",
      "c2-next-entered-cancelled-after-existing-child-failures", "c2-next-entered-exhausted-sorted-failures",
      "synthesizer-pre-admission-cancelled", "synthesizer-pre-admission-exhausted", "synthesizer-entered-cancelled",
      "synthesizer-entered-cancelled-after-existing-child-failures", "synthesizer-entered-exhausted-sorted-failures",
    ]);
    for (const row of fixtures.outerBoundaryParity) {
      if (row.worker === "primary" && row.caseId.includes("pre-route")) {
        expect(row.append).toEqual([]);
        expect(row.result).toEqual(row.result.kind === "stale"
          ? { kind: "stale" }
          : { kind: "exhausted", routeId: row.phase });
      } else if (row.caseId.includes("entered-exhausted") || row.caseId.includes("entered-cancelled-after-existing-child-failures")) {
        expect(row.append).toEqual([{
          kind: row.result.kind,
          attempts: [
            { routeId: row.phase.startsWith("C2") ? "C2" : row.phase, retry: 0, outcome: "server" },
            { routeId: row.phase.startsWith("C2") ? "C2" : row.phase, retry: 1, outcome: "timeout" },
          ],
        }]);
      } else {
        expect(row.append).toEqual([{ kind: row.result.kind, attempts: [] }]);
      }
    }
    expect(fixtures.policyConvergence).toEqual([
      {
        caseId: "empty-candidates", candidateCount: 0,
        piDigests: { approval: null, package: null, profile: null }, artifactOrCredentialIo: false,
        sequence: ["seed", "query", "detect", "project", "reconcile", "re-query", "final-eligibility", "runtime"],
      },
      {
        caseId: "nonempty-candidates", candidateCount: 1,
        piDigests: { approval: "frozen", package: "frozen", profile: "frozen" }, artifactOrCredentialIo: true,
        sequence: ["seed", "query", "detect", "snapshot", "project", "reconcile", "re-query", "final-eligibility", "credential", "runtime"],
      },
    ]);
  });
});
