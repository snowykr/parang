import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

const root = new URL("../contracts/pi-harness-v1/", import.meta.url);
const bootstrapContractSha256 = "7a280db5f0b2206ca26e0b117a4be8a480f73dca7b9a1e57d2b04f74c201ee6f";
const bootstrapTracesSha256 = "7b19246a73d8ad59355dc981941e91552f569d5dcd02430d1eeb444b0b5d29b0";

interface Digests {
  approvalDigest: string | null;
  packageDigest: string | null;
  profileDigest: string | null;
}

interface RepositoryTrace {
  repositoryId: string;
  mode: "pi" | "ordinary";
  mutatedFields: string[];
  before: { review_config_id: string | null; updated_at: string; digests: Digests; lifecycle: Record<string, unknown> };
  after: { review_config_id: string; updated_at: string; digests: Digests; lifecycle: Record<string, unknown> };
}

interface BootstrapCase {
  caseId: string;
  candidateNames: string[];
  trace: string[];
  repositories: RepositoryTrace[];
  finalEligibility: string;
  io: { piArtifactLoads: number; piCredentialLoads: number; runtimeConstructs: number };
  staleWork: Array<{ workId: string; status: "queued" | "running"; reviewConfigId: string; after: "stale" }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`bootstrap fixture ${field} must be a string`);
  return value;
}
function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number") throw new TypeError(`bootstrap fixture ${field} must be a number`);
  return value;
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new TypeError(`bootstrap fixture ${field} must be an array of strings`);
  }
  return value;
}

function requireDigests(value: unknown, field: string): Digests {
  if (!isRecord(value)) throw new TypeError(`bootstrap fixture ${field} must be an object`);
  const read = (name: keyof Digests) => {
    const digest = value[name];
    if (digest !== null && typeof digest !== "string") throw new TypeError(`bootstrap fixture ${field}.${name} must be a string or null`);
    return digest;
  };
  return { approvalDigest: read("approvalDigest"), packageDigest: read("packageDigest"), profileDigest: read("profileDigest") };
}

function requireRepository(value: unknown, field: string): RepositoryTrace {
  if (!isRecord(value) || !isRecord(value.before) || !isRecord(value.after)) throw new TypeError(`bootstrap fixture ${field} must contain before and after records`);
  const mode = value.mode;
  if (mode !== "pi" && mode !== "ordinary") throw new TypeError(`bootstrap fixture ${field}.mode must be pi or ordinary`);
  const beforeReviewConfigId = value.before.review_config_id;
  if (beforeReviewConfigId !== null && typeof beforeReviewConfigId !== "string") throw new TypeError(`bootstrap fixture ${field}.before.review_config_id must be a string or null`);
  if (typeof value.after.review_config_id !== "string") throw new TypeError(`bootstrap fixture ${field}.after.review_config_id must be a string`);
  if (!isRecord(value.before.lifecycle) || !isRecord(value.after.lifecycle)) throw new TypeError(`bootstrap fixture ${field} lifecycle must be an object`);
  return {
    repositoryId: requireString(value.repositoryId, `${field}.repositoryId`),
    mode,
    mutatedFields: requireStringArray(value.mutatedFields, `${field}.mutatedFields`),
    before: { review_config_id: beforeReviewConfigId, updated_at: requireString(value.before.updated_at, `${field}.before.updated_at`), digests: requireDigests(value.before.digests, `${field}.before.digests`), lifecycle: value.before.lifecycle },
    after: { review_config_id: value.after.review_config_id, updated_at: requireString(value.after.updated_at, `${field}.after.updated_at`), digests: requireDigests(value.after.digests, `${field}.after.digests`), lifecycle: value.after.lifecycle },
  };
}

function requireBootstrapCase(value: unknown, field: string): BootstrapCase {
  if (!isRecord(value) || !isRecord(value.io) || !Array.isArray(value.repositories) || !Array.isArray(value.staleWork)) {
    throw new TypeError(`bootstrap fixture ${field} must contain io, repositories, and staleWork`);
  }
  const staleWork: BootstrapCase["staleWork"] = value.staleWork.map((work, index) => {
    if (!isRecord(work) || (work.status !== "queued" && work.status !== "running") || work.after !== "stale") {
      throw new TypeError(`bootstrap fixture ${field}.staleWork[${index}] must be stale queued or running work`);
    }
    return { workId: requireString(work.workId, `${field}.staleWork[${index}].workId`), status: work.status, reviewConfigId: requireString(work.reviewConfigId, `${field}.staleWork[${index}].reviewConfigId`), after: work.after };
  });
  const io = {
    piArtifactLoads: requireNumber(value.io.piArtifactLoads, `${field}.io.piArtifactLoads`),
    piCredentialLoads: requireNumber(value.io.piCredentialLoads, `${field}.io.piCredentialLoads`),
    runtimeConstructs: requireNumber(value.io.runtimeConstructs, `${field}.io.runtimeConstructs`),
  };
  return {
    caseId: requireString(value.caseId, `${field}.caseId`),
    candidateNames: requireStringArray(value.candidateNames, `${field}.candidateNames`),
    trace: requireStringArray(value.trace, `${field}.trace`),
    repositories: value.repositories.map((repository, index) => requireRepository(repository, `${field}.repositories[${index}]`)),
    finalEligibility: requireString(value.finalEligibility, `${field}.finalEligibility`),
    io,
    staleWork,
  };
}

async function artifact(path: string, sha256: string): Promise<unknown> {
  const bytes = await Bun.file(new URL(path, root)).bytes();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
  return JSON.parse(new TextDecoder().decode(bytes));
}

const emptyTrace = [
  "load",
  "seed",
  "query",
  "candidate-detect",
  "null-digests",
  "project-canonical-policy",
  "reconcile-policy",
  "durable-re-query",
  "final-eligibility",
  "credential-skipped",
  "runtime-ordinary",
];
const piTrace = [
  "load",
  "seed",
  "query",
  "candidate-detect",
  "load-pi-approval-artifact",
  "project-canonical-policy",
  "reconcile-policy",
  "durable-re-query",
  "final-eligibility",
  "load-pi-credential",
  "runtime-pi",
];
const mutationAllowlist = ["review_config_id", "updated_at"];
const protectedLifecycleFields = ["jobs", "claims", "runs", "enabled", "identity", "webhook_data", "merge_mode"];

function expectDigests(digests: Digests, mode: RepositoryTrace["mode"]) {
  for (const digest of Object.values(digests)) {
    if (mode === "pi") expect(digest).toMatch(/^[a-f0-9]{64}$/);
    else expect(digest).toBeNull();
  }
}

describe("Pi harness Phase-0 bootstrap contract", () => {
  test("locks independent per-repository policy projection and policy-only convergence", async () => {
    const contract = await artifact("bootstrap-contract-v1.json", bootstrapContractSha256);
    const fixtureValue = await artifact("fixtures/bootstrap-traces-v1.json", bootstrapTracesSha256);
    if (!isRecord(contract)) throw new TypeError("bootstrap contract must be an object");
    if (!isRecord(fixtureValue) || !Array.isArray(fixtureValue.cases)) throw new TypeError("bootstrap traces fixture must contain cases");
    const fixtures = {
      cases: fixtureValue.cases.map((entry, index) => requireBootstrapCase(entry, `cases[${index}]`)),
      policyOnlyMutationAllowlist: requireStringArray(fixtureValue.policyOnlyMutationAllowlist, "policyOnlyMutationAllowlist"),
      protectedLifecycleFields: requireStringArray(fixtureValue.protectedLifecycleFields, "protectedLifecycleFields"),
    };

    expect(contract).toMatchObject({
      schemaVersion: 1,
      profile: "pi-v1",
      candidateDetection: {
        candidate: "configured Pi approval with an enabled durable Pi member of the same name",
        disabledOrStaticMismatch: "not-a-candidate",
        mixedRepositories: "evaluate-each-repository-independently",
      },
      policyProjection: {
        scope: "each-configured-and-durable-repository-pair",
        piCandidate: { approvalDigest: "sha256-hex", packageDigest: "sha256-hex", profileDigest: "sha256-hex" },
        ordinary: { approvalDigest: null, packageDigest: null, profileDigest: null },
        reconcile: {
          mutationAllowlist,
          precondition: mutationAllowlist,
          unchangedLifecycleFields: protectedLifecycleFields,
        },
      },
      seed: {
        firstOrdinaryReview: {
          reviewConfigId: "canonical-null-digest-policy-id",
          approvalDigest: null,
          packageDigest: null,
          profileDigest: null,
        },
      },
    });
    expect(fixtures.policyOnlyMutationAllowlist).toEqual(mutationAllowlist);
    expect(fixtures.protectedLifecycleFields).toEqual(protectedLifecycleFields);
    expect(fixtures.cases.map(({ caseId }) => caseId)).toEqual([
      "first-ordinary-seed-null-digests",
      "nonempty-candidate-loads-artifact-and-credential-after-eligibility",
      "mixed-candidates-project-per-repository-and-converge",
      "disabled-static-mismatch-is-empty-and-does-no-pi-io",
      "same-name-approval-replacement-stales-old-queued-and-running-work",
      "last-pi-member-disable-restart-replaces-old-policy-and-stales-work",
    ]);

    for (const entry of fixtures.cases) {
      expect(entry.trace).toContain("project-canonical-policy");
      expect(entry.trace).toContain("reconcile-policy");
      expect(entry.trace).toContain("durable-re-query");
      expect(entry.trace.indexOf("project-canonical-policy")).toBeLessThan(entry.trace.indexOf("reconcile-policy"));
      expect(entry.trace.indexOf("reconcile-policy")).toBeLessThan(entry.trace.indexOf("durable-re-query"));
      expect(entry.trace.indexOf("durable-re-query")).toBeLessThan(entry.trace.indexOf("final-eligibility"));
      for (const repository of entry.repositories) {
        expect(repository.mutatedFields).toEqual(mutationAllowlist);
        expect(repository.after.updated_at).not.toBe(repository.before.updated_at);
        expect(repository.after.lifecycle).toEqual(repository.before.lifecycle);
        expect(Object.keys(repository.after.lifecycle)).toEqual(protectedLifecycleFields);
        expectDigests(repository.after.digests, repository.mode);
      }
    }

    const byId = new Map(fixtures.cases.map((entry) => [entry.caseId, entry]));
    const firstOrdinary = byId.get("first-ordinary-seed-null-digests");
    const nonempty = byId.get("nonempty-candidate-loads-artifact-and-credential-after-eligibility");
    const mixed = byId.get("mixed-candidates-project-per-repository-and-converge");
    const mismatch = byId.get("disabled-static-mismatch-is-empty-and-does-no-pi-io");
    const replacement = byId.get("same-name-approval-replacement-stales-old-queued-and-running-work");
    const restart = byId.get("last-pi-member-disable-restart-replaces-old-policy-and-stales-work");

    expect(firstOrdinary).toMatchObject({
      candidateNames: [],
      trace: emptyTrace,
      io: { piArtifactLoads: 0, piCredentialLoads: 0, runtimeConstructs: 1 },
    });
    expect(nonempty).toMatchObject({
      candidateNames: ["alpha"],
      trace: piTrace,
      finalEligibility: "pi",
      io: { piArtifactLoads: 1, piCredentialLoads: 1, runtimeConstructs: 1 },
    });
    expect(mixed).toMatchObject({
      candidateNames: ["alpha"],
      trace: [...piTrace, "runtime-ordinary"],
      finalEligibility: "mixed-pi-and-ordinary",
      io: { piArtifactLoads: 1, piCredentialLoads: 1, runtimeConstructs: 2 },
    });
    expect(
      mixed?.repositories.map(({ repositoryId, mode, before, after }) => ({
        repositoryId,
        mode,
        beforeReviewConfigId: before.review_config_id,
        afterReviewConfigId: after.review_config_id,
        digests: after.digests,
      })),
    ).toEqual([
      {
        repositoryId: "alpha",
        mode: "pi",
        beforeReviewConfigId: "ordinary-policy-id",
        afterReviewConfigId: "pi-alpha-policy-a",
        digests: {
          approvalDigest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          packageDigest: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          profileDigest: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        },
      },
      {
        repositoryId: "ordinary",
        mode: "ordinary",
        beforeReviewConfigId: "pi-alpha-policy-a",
        afterReviewConfigId: "canonical-null-digest-policy-id",
        digests: { approvalDigest: null, packageDigest: null, profileDigest: null },
      },
    ]);

    for (const entry of [firstOrdinary, mismatch, restart]) {
      expect(entry).toBeDefined();
      expect(entry?.candidateNames).toEqual([]);
      expect(entry?.trace).toEqual(emptyTrace);
      expect(entry?.io.piArtifactLoads).toBe(0);
      expect(entry?.io.piCredentialLoads).toBe(0);
    }
    for (const entry of [nonempty, mixed, replacement]) {
      expect(entry).toBeDefined();
      expect(entry?.trace.indexOf("final-eligibility")).toBeLessThan(entry?.trace.indexOf("load-pi-credential") ?? -1);
    }
    expect(mismatch?.staleWork).toEqual([
      { workId: "queued-pi-work", status: "queued", reviewConfigId: "pi-alpha-policy-a", after: "stale" },
    ]);
    expect(replacement?.staleWork).toEqual([
      { workId: "queued-pi-work", status: "queued", reviewConfigId: "pi-alpha-policy-a", after: "stale" },
      { workId: "running-pi-work", status: "running", reviewConfigId: "pi-alpha-policy-a", after: "stale" },
    ]);
    expect(restart?.staleWork).toEqual([
      { workId: "queued-pi-work", status: "queued", reviewConfigId: "pi-alpha-policy-b", after: "stale" },
      { workId: "running-pi-work", status: "running", reviewConfigId: "pi-alpha-policy-b", after: "stale" },
    ]);
  });
});
