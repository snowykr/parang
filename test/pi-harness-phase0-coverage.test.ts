import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../contracts/pi-harness-v1/", import.meta.url);

type ChangedPath = { operation: "A" | "D" | "M" | "R"; source?: string; target?: string };
type SealedEntry = { role: "base" | "head"; path: string; gitOid: string; sha256: string; bytes: number };
type CorpusFixture = {
  corpusId: string;
  repository: string;
  baseOid: string;
  headOid: string;
  capture: { sha256: string; bytes: number; lines: number; changedPaths: number; additions: number; deletions: number };
  bundle: { sealedEntries: number; sealedBytes: number; sealedEntriesSha256: string };
  changedPaths: ChangedPath[];
  sealedEntries: SealedEntry[];
};
type Fixture = { corpora: CorpusFixture[] };
type Manifest = { corpora: Array<{ corpusId: string; coverageFixture: { path: string; sha256: string }; capture: CorpusFixture["capture"]; bundle: CorpusFixture["bundle"] }> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`corpus fixture ${field} must be a string`);
  return value;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number") throw new TypeError(`corpus fixture ${field} must be a number`);
  return value;
}

function requireChangedPath(value: unknown, field: string): ChangedPath {
  if (!isRecord(value)) throw new TypeError(`corpus fixture ${field} must be an object`);
  const operation = value.operation;
  if (operation === "A") return { operation, target: requireString(value.target, `${field}.target`) };
  if (operation === "D") return { operation, source: requireString(value.source, `${field}.source`) };
  if (operation === "M" || operation === "R") {
    return { operation, source: requireString(value.source, `${field}.source`), target: requireString(value.target, `${field}.target`) };
  }
  throw new TypeError(`corpus fixture ${field}.operation must be A, D, M, or R`);
}

function requireCorpus(value: unknown, field: string): CorpusFixture {
  if (!isRecord(value) || !isRecord(value.capture) || !isRecord(value.bundle) || !Array.isArray(value.changedPaths) || !Array.isArray(value.sealedEntries)) {
    throw new TypeError(`corpus fixture ${field} must contain capture, bundle, changedPaths, and sealedEntries`);
  }
  return {
    corpusId: requireString(value.corpusId, `${field}.corpusId`), repository: requireString(value.repository, `${field}.repository`),
    baseOid: requireString(value.baseOid, `${field}.baseOid`), headOid: requireString(value.headOid, `${field}.headOid`),
    capture: { sha256: requireString(value.capture.sha256, `${field}.capture.sha256`), bytes: requireNumber(value.capture.bytes, `${field}.capture.bytes`), lines: requireNumber(value.capture.lines, `${field}.capture.lines`), changedPaths: requireNumber(value.capture.changedPaths, `${field}.capture.changedPaths`), additions: requireNumber(value.capture.additions, `${field}.capture.additions`), deletions: requireNumber(value.capture.deletions, `${field}.capture.deletions`) },
    bundle: { sealedEntries: requireNumber(value.bundle.sealedEntries, `${field}.bundle.sealedEntries`), sealedBytes: requireNumber(value.bundle.sealedBytes, `${field}.bundle.sealedBytes`), sealedEntriesSha256: requireString(value.bundle.sealedEntriesSha256, `${field}.bundle.sealedEntriesSha256`) },
    changedPaths: value.changedPaths.map((entry, index) => requireChangedPath(entry, `${field}.changedPaths[${index}]`)),
    sealedEntries: value.sealedEntries.map((entry, index) => {
      if (!isRecord(entry) || (entry.role !== "base" && entry.role !== "head")) throw new TypeError(`corpus fixture ${field}.sealedEntries[${index}].role must be base or head`);
      return { role: entry.role, path: requireString(entry.path, `${field}.sealedEntries[${index}].path`), gitOid: requireString(entry.gitOid, `${field}.sealedEntries[${index}].gitOid`), sha256: requireString(entry.sha256, `${field}.sealedEntries[${index}].sha256`), bytes: requireNumber(entry.bytes, `${field}.sealedEntries[${index}].bytes`) };
    }),
  };
}

function parseFixture(value: unknown): Fixture {
  if (!isRecord(value) || !Array.isArray(value.corpora)) throw new TypeError("corpus fixture must contain corpora");
  return { corpora: value.corpora.map((corpus, index) => requireCorpus(corpus, `corpora[${index}]`)) };
}
function parseManifest(value: unknown): Manifest {
  if (!isRecord(value) || !Array.isArray(value.corpora)) throw new TypeError("corpus manifest must contain corpora");
  return {
    corpora: value.corpora.map((corpus, index) => {
      if (!isRecord(corpus) || !isRecord(corpus.coverageFixture) || !isRecord(corpus.capture) || !isRecord(corpus.bundle)) {
        throw new TypeError(`corpus manifest corpora[${index}] must contain coverageFixture, capture, and bundle`);
      }
      const prefix = `manifest.corpora[${index}]`;
      return {
        corpusId: requireString(corpus.corpusId, `${prefix}.corpusId`),
        coverageFixture: { path: requireString(corpus.coverageFixture.path, `${prefix}.coverageFixture.path`), sha256: requireString(corpus.coverageFixture.sha256, `${prefix}.coverageFixture.sha256`) },
        capture: { sha256: requireString(corpus.capture.sha256, `${prefix}.capture.sha256`), bytes: requireNumber(corpus.capture.bytes, `${prefix}.capture.bytes`), lines: requireNumber(corpus.capture.lines, `${prefix}.capture.lines`), changedPaths: requireNumber(corpus.capture.changedPaths, `${prefix}.capture.changedPaths`), additions: requireNumber(corpus.capture.additions, `${prefix}.capture.additions`), deletions: requireNumber(corpus.capture.deletions, `${prefix}.capture.deletions`) },
        bundle: { sealedEntries: requireNumber(corpus.bundle.sealedEntries, `${prefix}.bundle.sealedEntries`), sealedBytes: requireNumber(corpus.bundle.sealedBytes, `${prefix}.bundle.sealedBytes`), sealedEntriesSha256: requireString(corpus.bundle.sealedEntriesSha256, `${prefix}.bundle.sealedEntriesSha256`) },
      };
    }),
  };
}
function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function run(args: string[], cwd: string): Uint8Array {
  const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  return new Uint8Array(result.stdout);
}

function parseChangedPaths(bytes: Uint8Array): ChangedPath[] {
  return new TextDecoder().decode(bytes).trim().split("\n").filter(Boolean).map((row, index) => {
    const fields = row.split("\t");
    const operation = fields[0]?.charAt(0);
    const path = (position: number) => {
      const value = fields[position];
      if (value === undefined || value.length === 0) throw new TypeError(`git name-status row ${index + 1} is missing path ${position}`);
      return value;
    };
    if (operation === "A") return { operation, target: path(1) };
    if (operation === "D") return { operation, source: path(1) };
    if (operation === "M") return { operation, source: path(1), target: path(1) };
    if (operation === "R") return { operation, source: path(1), target: path(2) };
    throw new TypeError(`unsupported git operation: ${fields[0]}`);
  });
}

type CorpusFetchOptions = {
  createCheckout?: () => Promise<string>;
  execute?: (args: string[], cwd: string) => Uint8Array;
};

async function fetchCorpus(
  corpus: Pick<CorpusFixture, "repository" | "baseOid" | "headOid">,
  options: CorpusFetchOptions = {},
): Promise<string> {
  const createCheckout = options.createCheckout ?? (() => mkdtemp(join(tmpdir(), "pi-harness-corpus-")));
  const execute = options.execute ?? run;
  const checkout = await createCheckout();
  try {
    execute(["git", "init", "-q"], checkout);
    execute(["git", "remote", "add", "origin", `https://github.com/${corpus.repository}.git`], checkout);
    execute(["git", "fetch", "--quiet", "--depth=1", "origin", corpus.baseOid, corpus.headOid], checkout);
    return checkout;
  } catch (error) {
    await rm(checkout, { recursive: true, force: true });
    throw error;
  }
}

describe("Pi harness Phase-0 corpus coverage", () => {
  test("removes the checkout when setup commands fail", async () => {
    const parent = await mkdtemp(join(tmpdir(), "pi-harness-corpus-cleanup-"));
    try {
      for (const failAt of [1, 2, 3]) {
        let checkout = "";
        let calls = 0;
        await expect(fetchCorpus(
          { repository: "example/corpus", baseOid: "base", headOid: "head" },
          {
            createCheckout: async () => {
              checkout = await mkdtemp(join(parent, `checkout-${failAt}-`));
              return checkout;
            },
            execute: () => {
              calls += 1;
              if (calls === failAt) throw new Error(`injected setup failure ${failAt}`);
              return new Uint8Array();
            },
          },
        )).rejects.toThrow(`injected setup failure ${failAt}`);
        expect(calls).toBe(failAt);
        await expect(access(checkout)).rejects.toThrow();
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
  test("reproduces every changed path and sealed blob from immutable commits", async () => {
    const fixtureBytes = await Bun.file(new URL("fixtures/corpus-coverage-v1.json", root)).bytes();
    const fixture = parseFixture(JSON.parse(new TextDecoder().decode(fixtureBytes)));
    const manifest = parseManifest(JSON.parse(await Bun.file(new URL("corpus-manifest-v1.json", root)).text()));

    expect(fixture.corpora.map((corpus) => corpus.corpusId)).toEqual(["parang-pr-1", "pandas-booster-pr-18"]);
    expect(manifest.corpora.map((corpus) => corpus.corpusId)).toEqual(fixture.corpora.map((corpus) => corpus.corpusId));

    for (const corpus of fixture.corpora) {
      const manifestCorpus = manifest.corpora.find(({ corpusId }) => corpusId === corpus.corpusId);
      expect(manifestCorpus).toBeDefined();
      expect(manifestCorpus?.coverageFixture).toEqual({ path: "fixtures/corpus-coverage-v1.json", sha256: sha256(fixtureBytes) });
      expect(manifestCorpus?.capture).toEqual(corpus.capture);
      expect(manifestCorpus?.bundle).toEqual(corpus.bundle);

      const checkout = await fetchCorpus(corpus);
      try {
        const diff = run(["git", "diff", "--no-ext-diff", "--binary", corpus.baseOid, corpus.headOid], checkout);
        const numstat = new TextDecoder().decode(run(["git", "diff", "--numstat", corpus.baseOid, corpus.headOid], checkout)).trim().split("\n");
        expect({
          sha256: sha256(diff), bytes: diff.byteLength, lines: diff.filter((byte) => byte === 10).length,
          changedPaths: numstat.length,
          additions: numstat.reduce((total, row) => total + Number(row.split("\t")[0]), 0),
          deletions: numstat.reduce((total, row) => total + Number(row.split("\t")[1]), 0),
        }).toEqual(corpus.capture);
        expect(parseChangedPaths(run(["git", "diff", "--name-status", "-M", corpus.baseOid, corpus.headOid], checkout))).toEqual(corpus.changedPaths);

        const reproducedEntries: SealedEntry[] = [];
        for (const changedPath of corpus.changedPaths) {
          for (const [role, revision, path] of [["base", corpus.baseOid, changedPath.source], ["head", corpus.headOid, changedPath.target]] as const) {
            if (!path) continue;
            const bytes = run(["git", "cat-file", "blob", `${revision}:${path}`], checkout);
            reproducedEntries.push({
              role, path,
              gitOid: new TextDecoder().decode(run(["git", "rev-parse", `${revision}:${path}`], checkout)).trim(),
              sha256: sha256(bytes), bytes: bytes.byteLength,
            });
          }
        }
        expect(reproducedEntries).toEqual(corpus.sealedEntries);
        expect(reproducedEntries).toHaveLength(corpus.bundle.sealedEntries);
        expect(reproducedEntries.reduce((total, entry) => total + entry.bytes, 0)).toBe(corpus.bundle.sealedBytes);
        expect(sha256(JSON.stringify(reproducedEntries))).toBe(corpus.bundle.sealedEntriesSha256);
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    }
  });
});
