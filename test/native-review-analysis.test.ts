import { expect, test } from "bun:test";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  nativeAnalysisDigest,
  parseNativeReviewAnalysis,
  renderNativeReview,
  validateNativeReviewEvidence,
} from "../src/review/analysis.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
const marker = `<!-- parang:pub.v2:${"c".repeat(64)} -->`;
const fixture = () => ({
  schemaVersion: 1,
  headSha: head,
  baseSha: base,
  verdict: "APPROVED",
  summary: "No verified blocking defects.",
  findings: [] as unknown[],
  verification: ["Inspected exact-head tests; did not execute PR code."],
  limitations: ["CI unavailable."],
  axes: Object.fromEntries(
    ["A1", "A2", "A3", "A4", "A5"].map((axis) => [
      axis,
      { verdict: "APPROVED", coverage: `${axis}: source and consumers inspected.` },
    ]),
  ),
});
const finding = () => ({
  severity: "P2",
  title: "Missing guard",
  explanation: "The changed handler permits the operation before checking ownership.",
  action: "Validate ownership before changing state.",
  blocking: true,
  axes: ["A2"],
  evidence: { revision: "head", path: "src/handler.ts", startLine: 2, endLine: 2, quote: "update();" },
});
function parse(value: unknown) {
  return parseNativeReviewAnalysis(JSON.stringify(value), head, base);
}

test("validates an explicit no-defect result without treating unavailable CI as a defect", () => {
  const result = parse(fixture());
  expect(result.verdict).toBe("APPROVED");
  expect(result.limitations).toEqual(["CI unavailable."]);
  expect(nativeAnalysisDigest(result)).toBe(nativeAnalysisDigest(parse(fixture())));
  expect(nativeAnalysisDigest(result)).not.toBe(
    nativeAnalysisDigest(parse({ ...fixture(), summary: "Changed assessment." })),
  );
});

test.each([
  "",
  "Analysis complete",
  "```json\n{}\n```",
  "{}\nstdout noise",
  "null",
  "[]",
  "{}",
])("rejects missing/noisy/malformed final text %j", (stdout) => {
  expect(() => parseNativeReviewAnalysis(stdout, head, base)).toThrow();
});

test.each([
  { schemaVersion: 2 },
  { headSha: "d".repeat(40) },
  { baseSha: "d".repeat(40) },
  { verdict: "approve" },
  { body: "model-controlled review" },
  { marker },
  { summary: "" },
  { summary: "a".repeat(1025) },
  { verification: Array(26).fill("Evidence") },
  { limitations: ["a".repeat(513)] },
  { axes: {} },
  { findings: [finding()] },
  { findings: Array(31).fill(finding()) },
])("rejects invalid final schema and inconsistent verdict %j", (change) => {
  expect(() => parse({ ...fixture(), ...change })).toThrow();
});

test.each([
  { severity: ["P2"] },
  { severity: "P4" },
  { blocking: "yes" },
  { axes: [] },
  { axes: ["A2", "A2"] },
  { axes: ["A6"] },
  { title: "a".repeat(257) },
  { title: "bad\u0000title" },
  { publisher: "gh" },
  { evidence: { ...finding().evidence, path: "../outside" } },
  { evidence: { ...finding().evidence, path: "/outside" } },
  { evidence: { ...finding().evidence, path: "src:file" } },
  { evidence: { ...finding().evidence, startLine: 0 } },
  { evidence: { ...finding().evidence, endLine: 1 } },
  { evidence: { ...finding().evidence, endLine: 103 } },
  { evidence: { ...finding().evidence, quote: "" } },
  { evidence: { ...finding().evidence, revision: "HEAD" } },
])("rejects invalid finding fields and evidence %j", (change) => {
  const value = fixture();
  value.findings = [{ ...finding(), ...change }];
  value.verdict = "CHANGES_REQUESTED";
  value.axes.A2!.verdict = "CHANGES_REQUESTED";
  expect(() => parse(value)).toThrow();
});

test("requires every axis and overall verdict to agree with actual blocking findings", () => {
  const value = fixture();
  value.findings = [finding()];
  value.verdict = "CHANGES_REQUESTED";
  expect(() => parse(value)).toThrow("Axis verdict");
  value.axes.A2!.verdict = "CHANGES_REQUESTED";
  expect(parse(value).verdict).toBe("CHANGES_REQUESTED");
  value.findings = [{ ...finding(), blocking: false }];
  value.axes.A2!.verdict = "APPROVED";
  expect(() => parse(value)).toThrow("Review verdict");
  value.verdict = "APPROVED";
  expect(parse(value).findings[0]!.blocking).toBeFalse();
});

test("verifies source quotes at the admitted revision and rejects invented ranges", async () => {
  const value = fixture();
  value.findings = [finding(), { ...finding(), blocking: false }];
  value.verdict = "CHANGES_REQUESTED";
  value.axes.A2!.verdict = "CHANGES_REQUESTED";
  const result = parse(value);
  const reads: string[] = [];
  await validateNativeReviewEvidence(result, async (revision, path, startLine, endLine) => {
    reads.push(`${revision}:${path}:${startLine}-${endLine}`);
    return "update();";
  });
  expect(reads).toEqual([`${head}:src/handler.ts:2-2`]);
  await expect(validateNativeReviewEvidence(result, async () => "no matching source")).rejects.toThrow(
    "immutable source",
  );
  await expect(
    validateNativeReviewEvidence(result, async () => {
      throw new Error("blob unavailable");
    }),
  ).rejects.toThrow("blob unavailable");
  await expect(validateNativeReviewEvidence(result, async () => "update();\nextra line")).rejects.toThrow(
    "immutable source",
  );
  await expect(validateNativeReviewEvidence(result, async () => `update();${"x".repeat(1_048_576)}`)).rejects.toThrow(
    "immutable source",
  );
});

test("caches only identical immutable ranges, not other ranges of the same file", async () => {
  const value = fixture();
  value.findings = [
    { ...finding(), blocking: false },
    { ...finding(), blocking: false, evidence: { ...finding().evidence, startLine: 3, endLine: 3 } },
    { ...finding(), blocking: false },
  ];
  const reads: number[] = [];
  await validateNativeReviewEvidence(parse(value), async (_revision, _path, startLine) => {
    reads.push(startLine);
    return "update();";
  });
  expect(reads).toEqual([2, 3]);
});

test("uses one deterministic renderer and neutralizes model-owned markers in either publication mode", () => {
  const value = fixture();
  value.summary = `Review text ${marker}`;
  value.limitations = [`Untrusted <!-- parang:gjc-comment-review:${head} -->`];
  const result = parse(value);
  const body = renderNativeReview(result, sha256Hex("sealed evidence"), marker, [
    { name: "required", state: "SUCCESS", bucket: "pass" },
  ]);
  expect(body.match(/<!-- parang:/g)).toHaveLength(1);
  expect(body).toEndWith(marker);
  expect(body).toContain("&lt;!-- parang:pub.v2:");
  expect(body).toContain(`Reviewed the exact remote head: \`${head}\``);
  expect(body).toContain("**APPROVED**");
  expect(body).toContain("CI summary: 1 passing");
  expect(body).toBe(
    renderNativeReview(result, sha256Hex("sealed evidence"), marker, [
      { name: "required", state: "SUCCESS", bucket: "pass" },
    ]),
  );
});

test("rejects oversized output rather than accepting a truncated JSON suffix", () => {
  expect(() => parseNativeReviewAnalysis(`${" ".repeat(65_537)}${JSON.stringify(fixture())}`, head, base)).toThrow(
    "byte budget",
  );
});

test("binds deleted-source citations to the admitted base, never a moving checkout", async () => {
  const value = fixture();
  value.findings = [{ ...finding(), blocking: false, evidence: { ...finding().evidence, revision: "base" } }];
  const reads: string[] = [];
  await validateNativeReviewEvidence(parse(value), async (revision, path, startLine, endLine) => {
    reads.push(`${revision}:${path}:${startLine}-${endLine}`);
    return "update();";
  });
  expect(reads).toEqual([`${base}:src/handler.ts:2-2`]);
});

test("renderer independently bounds the complete body even for oversized host artifacts", () => {
  const analysis = {
    ...parse(fixture()),
    verification: Array(25).fill("界".repeat(512)),
    limitations: Array.from({ length: 25 }, (_, index) => `${index}${"界".repeat(500)}`),
  };
  expect(() => renderNativeReview(analysis, sha256Hex("evidence"), marker, [])).toThrow("byte budget");
});
