import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { FrozenReviewInspection, FrozenReviewInspectionResult } from "../src/review/frozen-corpus.js";
import { CitationInvalidError, createFrozenCitationValidator } from "../src/review/frozen-citation-validator.js";

const commit = "a".repeat(40);
const blob = "b".repeat(40);
const manifestDigest = "c".repeat(64);
const location = (lineStart: number, lineEnd = lineStart) => ({ sha: commit, path: "source.ts", lineStart, lineEnd });

function fixture(
  content: Buffer | string,
  options: {
    mode?: string;
    pageBytes?: number;
    mutate?: (page: FrozenReviewInspectionResult, call: number) => FrozenReviewInspectionResult;
  } = {},
) {
  const calls: FrozenReviewInspection[] = [];
  const tree = Buffer.from(`${options.mode ?? "100644"} blob ${blob}\tsource.ts\0`);
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const inspect = async (request: FrozenReviewInspection): Promise<FrozenReviewInspectionResult> => {
    calls.push(request);
    if (request.op !== "tree" && request.op !== "blob") throw new Error("Unexpected inspection operation");
    const bytes = request.op === "tree" ? tree : data;
    const offset = request.offset ?? 0;
    const limit = Math.min(request.limit ?? bytes.length, options.pageBytes ?? Number.MAX_SAFE_INTEGER);
    const chunk = bytes.subarray(offset, offset + limit);
    const end = offset + chunk.length;
    const result: FrozenReviewInspectionResult = {
      op: request.op,
      sha: request.sha,
      manifestDigest,
      encoding: "base64",
      format: request.op === "tree" ? "git-ls-tree-z" : "raw-blob",
      data: chunk.toString("base64"),
      digest: createHash("sha256").update(bytes).digest("hex"),
      page: {
        offset,
        limit,
        returnedBytes: chunk.length,
        totalBytes: bytes.length,
        nextOffset: end < bytes.length ? end : null,
      },
    };
    return options.mutate?.(result, calls.length) ?? result;
  };
  return { calls, inspect };
}

for (const [name, text, validLines] of [
  ["empty", "", 0],
  ["trailing newline", "one\ntwo\n", 2],
  ["no trailing newline", "one\ntwo", 2],
  ["CRLF", "one\r\ntwo\r\n", 2],
  ["blank line", "\n", 1],
] as const) {
  test(`citation bounds use actual frozen lines: ${name}`, async () => {
    const { inspect } = fixture(text);
    const validator = createFrozenCitationValidator(inspect, new AbortController().signal, manifestDigest);
    if (validLines > 0) await validator.location(location(1, validLines), "evidence.source");
    await expect(validator.location(location(1, validLines + 1), "evidence.source")).rejects.toBeInstanceOf(
      CitationInvalidError,
    );
  });
}

test("the PR15 59-line source rejects 16-61 and accepts measured 26-29", async () => {
  const { inspect } = fixture("line\n".repeat(59), { pageBytes: 17 });
  const validator = createFrozenCitationValidator(inspect, new AbortController().signal, manifestDigest);
  await expect(validator.location(location(16, 61), "evidence.source")).rejects.toMatchObject({
    errors: [
      { code: "citation_invalid", path: "evidence.source", message: "Evidence line range exceeds frozen source" },
    ],
  });
  await validator.location(location(26, 29), "evidence.source");
});

test("UTF-8 split across pages remains valid and immutable blobs are counted once", async () => {
  const { inspect, calls } = fixture("한글\nsecond", { pageBytes: 2 });
  const validator = createFrozenCitationValidator(inspect, new AbortController().signal, manifestDigest);
  await validator.location(location(1, 2), "evidence.source");
  const count = calls.length;
  await validator.location(location(2), "evidence.source");
  expect(calls.length).toBe(count);
});

for (const [name, content] of [
  ["NUL byte", Buffer.from([0x61, 0, 0x0a])],
  ["invalid UTF-8", Buffer.from([0xff, 0x0a])],
  ["incomplete UTF-8", Buffer.from([0xe2, 0x82])],
] as const) {
  test(`non-source bytes cannot become code evidence: ${name}`, async () => {
    const { inspect } = fixture(content, { pageBytes: 1 });
    const validator = createFrozenCitationValidator(inspect, new AbortController().signal, manifestDigest);
    await expect(validator.location(location(1), "evidence.source")).rejects.toBeInstanceOf(CitationInvalidError);
  });
}

test("absent paths and symlinks cannot become regular source evidence", async () => {
  const { inspect } = fixture("target\n", { mode: "120000" });
  const validator = createFrozenCitationValidator(inspect, new AbortController().signal, manifestDigest);
  await expect(validator.location(location(1), "evidence.source")).rejects.toBeInstanceOf(CitationInvalidError);
  await expect(validator.location({ ...location(1), path: "missing.ts" }, "evidence.source")).rejects.toBeInstanceOf(
    CitationInvalidError,
  );
});

for (const corruption of ["digest", "offset", "size", "nextOffset", "manifest"] as const) {
  test(`frozen ${corruption} corruption is fatal, not a recoverable citation error`, async () => {
    const { inspect } = fixture("one\ntwo\n", {
      pageBytes: 3,
      mutate: (page) => {
        if (page.op !== "blob") return page;
        if (corruption === "digest") return { ...page, digest: "d".repeat(64) };
        if (corruption === "manifest") return { ...page, manifestDigest: "d".repeat(64) };
        if (corruption === "offset") return { ...page, page: { ...page.page, offset: page.page.offset + 1 } };
        if (corruption === "size")
          return { ...page, page: { ...page.page, returnedBytes: page.page.returnedBytes + 1 } };
        return { ...page, page: { ...page.page, nextOffset: 0 } };
      },
    });
    const validator = createFrozenCitationValidator(inspect, new AbortController().signal, manifestDigest);
    let failure: unknown;
    try {
      await validator.location(location(1), "evidence.source");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(CitationInvalidError);
  });
}

test("native preflight pins manifest across tree and blob even without a bootstrap digest", async () => {
  const { inspect } = fixture("one\n", {
    mutate: (page) => (page.op === "blob" ? { ...page, manifestDigest: "d".repeat(64) } : page),
  });
  const validator = createFrozenCitationValidator(inspect, new AbortController().signal);
  await expect(validator.location(location(1), "evidence.source")).rejects.toThrow("binding mismatch");
});

test("cancellation prevents source inspection", async () => {
  const { inspect, calls } = fixture("one\n");
  const controller = new AbortController();
  controller.abort(new Error("original review deadline expired"));
  const validator = createFrozenCitationValidator(inspect, controller.signal, manifestDigest);
  await expect(validator.location(location(1), "evidence.source")).rejects.toThrow("original review deadline expired");
  expect(calls).toHaveLength(0);
});
