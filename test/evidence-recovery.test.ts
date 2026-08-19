import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { persistEvidence } from "../src/runtime/production.js";

const runOne = "11111111-1111-4111-8111-111111111111";
const runTwo = "22222222-2222-4222-8222-222222222222";
const resultOne = "33333333-3333-4333-8333-333333333333";
const resultTwo = "44444444-4444-4444-8444-444444444444";
const sealed = {
  bundle: { schemaVersion: 1, rootDigest: "a".repeat(64) },
  entries: new Map(),
} as never;
const input = { schemaVersion: 1, inputDigest: "b".repeat(64) } as never;

async function withEvidenceRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "parang-evidence-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("evidence persistence reuses exact bytes, removes stale temps, and fails closed on changes", async () => {
  await withEvidenceRoot(async (root) => {
    const results = { resultId: resultOne, value: "first" } as never;
    await persistEvidence(root, { runId: runOne, attempt: 1 }, sealed, input, results);
    const directory = join(root, "runs", runOne, "attempts", "1");
    await writeFile(join(directory, "results.json.tmp-crashed"), "stale");
    await persistEvidence(root, { runId: runOne, attempt: 1 }, sealed, input, results);
    expect(await readFile(join(directory, "results", `${resultOne}.json`), "utf8")).toContain("first");
    await expect(persistEvidence(root, { runId: runOne, attempt: 1 }, sealed, input, { resultId: resultOne, value: "changed" } as never)).rejects.toThrow("Immutable evidence differs");
  });
});

test("recovered attempts retain prior evidence and append result evidence under their own run IDs", async () => {
  await withEvidenceRoot(async (root) => {
    await persistEvidence(root, { runId: runOne, attempt: 1 }, sealed, input, { resultId: resultOne, value: "before crash" } as never);
    await persistEvidence(root, { runId: runOne, attempt: 1 }, sealed, input, { resultId: resultTwo, value: "same attempt append" } as never);
    await persistEvidence(root, { runId: runTwo, attempt: 2 }, sealed, input, { resultId: resultTwo, value: "after restart" } as never);
    expect(await readFile(join(root, "runs", runOne, "attempts", "1", "results", `${resultOne}.json`), "utf8")).toContain("before crash");
    expect(await readFile(join(root, "runs", runOne, "attempts", "1", "results", `${resultTwo}.json`), "utf8")).toContain("same attempt append");
    expect(await readFile(join(root, "runs", runTwo, "attempts", "2", "results", `${resultTwo}.json`), "utf8")).toContain("after restart");
  });
});

test("evidence persistence rejects absolute, dot-segment, and malformed run IDs", async () => {
  await withEvidenceRoot(async (root) => {
    for (const runId of ["/tmp/parang-escape", "../parang-escape", "not-a-uuid"]) {
      await expect(persistEvidence(root, { runId, attempt: 1 }, sealed, input, { resultId: resultOne } as never)).rejects.toThrow("uuid");
    }
  });
});

test("evidence persistence rejects run directories redirected outside the evidence root", async () => {
  await withEvidenceRoot(async (root) => {
    const outside = await mkdtemp(join(tmpdir(), "parang-evidence-outside-"));
    try {
      await mkdir(join(root, "runs"), { recursive: true });
      await symlink(outside, join(root, "runs", runOne));
      await expect(persistEvidence(root, { runId: runOne, attempt: 1 }, sealed, input, { resultId: resultOne } as never)).rejects.toThrow("escapes evidence root");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
