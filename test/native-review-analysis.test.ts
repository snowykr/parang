import { expect, test } from "bun:test";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  nativeAnalysisDigest,
  parseNativeReviewAnalysis,
  renderNativeReview,
  validateNativeReviewEvidence,
} from "../src/review/analysis.js";
import { redactCredentialMaterial, renderFormalReview } from "../src/review/renderer.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
/** A whole-file reader for checks where the cited range alone decides. */
const noFile = async (): Promise<string> => {
  throw new Error("whole file unavailable");
};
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
  "ghp_private",
  '{"summary": private_source_identifier}',
  '{"summary":"private source"',
])("rejects malformed model JSON without retaining parser input %j", (stdout) => {
  try {
    parseNativeReviewAnalysis(stdout, head, base);
    throw new Error("expected rejection");
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("Review result is not valid JSON");
    expect((error as Error).cause).toBeUndefined();
    expect(String((error as Error).stack)).not.toContain(stdout);
  }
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
  await validateNativeReviewEvidence(
    result,
    async (revision, path, startLine, endLine) => {
      reads.push(`${revision}:${path}:${startLine}-${endLine}`);
      return "update();";
    },
    noFile,
  );
  expect(reads).toEqual([`${head}:src/handler.ts:2-2`]);
  await expect(validateNativeReviewEvidence(result, async () => "no matching source", noFile)).rejects.toThrow(
    "immutable source",
  );
  await expect(
    validateNativeReviewEvidence(
      result,
      async () => {
        throw new Error("blob unavailable");
      },
      noFile,
    ),
  ).rejects.toThrow('"predicate":"source_unavailable"');
  await expect(validateNativeReviewEvidence(result, async () => "update();\nextra line", noFile)).rejects.toThrow(
    "immutable source",
  );
  await expect(
    validateNativeReviewEvidence(result, async () => `update();${"x".repeat(1_048_576)}`, noFile),
  ).rejects.toThrow("immutable source");
});

test("caches only identical immutable ranges, not other ranges of the same file", async () => {
  const value = fixture();
  value.findings = [
    { ...finding(), blocking: false },
    { ...finding(), blocking: false, evidence: { ...finding().evidence, startLine: 3, endLine: 3 } },
    { ...finding(), blocking: false },
  ];
  const reads: number[] = [];
  await validateNativeReviewEvidence(
    parse(value),
    async (_revision, _path, startLine) => {
      reads.push(startLine);
      return "update();";
    },
    noFile,
  );
  expect(reads).toEqual([2, 3]);
});

test.each([
  ["quote_mismatch", "UPDATE();"],
  ["quote_mismatch", "update( );"],
  ["source_line_count", "update();\nextra"],
  ["source_byte_budget", `update();${"界".repeat(349_526)}`],
] as const)("retains bounded safe rejection metadata for %s", async (predicate, source) => {
  const value = fixture();
  value.findings = [
    { ...finding(), blocking: false },
    {
      ...finding(),
      blocking: false,
      evidence: { ...finding().evidence, revision: "base", path: "ghp_private/secret.ts" },
    },
  ];
  let reads = 0;
  let message = "";
  try {
    await validateNativeReviewEvidence(parse(value), async () => (++reads === 1 ? "update();" : source), noFile);
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    message = (error as Error).message;
  }
  expect(message).toContain("immutable source");
  expect(Buffer.byteLength(message)).toBeLessThan(1_024);
  expect(message).not.toContain("ghp_private");
  expect(message).not.toContain("secret.ts");
  expect(message).not.toContain("update();");
  const metadata = JSON.parse(message.slice(message.indexOf("{")));
  expect(metadata).toEqual({
    findingIndex: 1,
    predicate,
    revision: "base",
    startLine: 2,
    endLine: 2,
    pathDigest: sha256Hex("ghp_private/secret.ts"),
    quoteDigest: sha256Hex("update();"),
    quoteBytes: 9,
    sourceDigest: sha256Hex(source),
    sourceBytes: Buffer.byteLength(source),
  });
});

test("accepts exact inclusive ranges and the source byte budget boundary", async () => {
  const value = fixture();
  value.findings = [{ ...finding(), blocking: false }];
  await validateNativeReviewEvidence(parse(value), async () => `update();${"x".repeat(1_048_576 - 9)}`, noFile);
  value.findings = [
    { ...finding(), blocking: false, evidence: { ...finding().evidence, endLine: 3, quote: "update();\nnext();" } },
  ];
  await validateNativeReviewEvidence(parse(value), async () => "update();\nnext();", noFile);
});

test("keeps a quote the cited range misses at the lines its file at that revision holds it", async () => {
  // Production: the model quoted lines 1895-1904 and cited 1895-1903.
  const file = ["one();", "update();", "next();", "other();", "update();", "next();", ""].join("\n");
  const value = fixture();
  value.findings = [
    { ...finding(), blocking: false, evidence: { ...finding().evidence, quote: "update();\nnext();" } },
    {
      ...finding(),
      blocking: false,
      evidence: { ...finding().evidence, startLine: 5, endLine: 5, quote: "other();\nupdate();" },
    },
  ];
  const files: string[] = [];
  const result = await validateNativeReviewEvidence(
    parse(value),
    async (_revision, _path, startLine, endLine) =>
      file
        .split("\n")
        .slice(startLine - 1, endLine)
        .join("\n"),
    async (revision, path) => {
      files.push(`${revision}:${path}`);
      return file;
    },
  );
  expect(result.findings.map((entry) => [entry.evidence.startLine, entry.evidence.endLine])).toEqual([
    [2, 3],
    [4, 5],
  ]);
  // Everything but the line range is the model's own; the file is read once per revision and path.
  expect(result.findings[0]).toEqual({
    ...parse(value).findings[0]!,
    evidence: { ...parse(value).findings[0]!.evidence, endLine: 3 },
  });
  expect(files).toEqual([`${head}:src/handler.ts`]);
  expect(nativeAnalysisDigest(result)).not.toBe(nativeAnalysisDigest(parse(value)));
});

test("picks the occurrence nearest the cited lines and never a line past the end of the file", async () => {
  const value = fixture();
  value.findings = [
    {
      ...finding(),
      blocking: false,
      evidence: { ...finding().evidence, startLine: 6, endLine: 6, quote: "update();" },
    },
    {
      ...finding(),
      blocking: false,
      evidence: { ...finding().evidence, startLine: 1, endLine: 1, quote: "tail();\n" },
    },
  ];
  const file = "update();\nx\nx\nx\nx\nx\nx\nupdate();\ntail();\n";
  const result = validateNativeReviewEvidence(
    parse({ ...value, findings: [value.findings[0]] }),
    async () => "x",
    async () => file,
  );
  expect((await result).findings[0]!.evidence).toMatchObject({ startLine: 8, endLine: 8 });
  // A quote ending in a newline needs the line after it, and the terminal newline ends no further line.
  await expect(
    validateNativeReviewEvidence(
      parse({ ...value, findings: [value.findings[1]] }),
      async () => "x",
      async () => file,
    ),
  ).rejects.toThrow('"predicate":"quote_mismatch"');
});

test.each([
  ["source_unavailable", null],
  ["source_line_count", "update();\nextra"],
  ["quote_mismatch", "different();"],
] as const)("re-anchors after %s when the file holds the quote", async (_predicate, range) => {
  const value = fixture();
  value.findings = [{ ...finding(), blocking: false, evidence: { ...finding().evidence, startLine: 1, endLine: 1 } }];
  const result = await validateNativeReviewEvidence(
    parse(value),
    async () => {
      if (range === null) throw new Error("range past the end of the file");
      return range;
    },
    async () => "first();\nupdate();",
  );
  expect(result.findings[0]!.evidence).toMatchObject({ startLine: 2, endLine: 2 });
});

test("rejects with the cited range's rule when the file does not hold the quote or cannot be read", async () => {
  const value = fixture();
  value.findings = [{ ...finding(), blocking: false }];
  for (const readFile of [async () => "UPDATE();\nupdate( );", async () => `update();${"x".repeat(1_048_576)}`, noFile])
    await expect(validateNativeReviewEvidence(parse(value), async () => "different();", readFile)).rejects.toThrow(
      '"predicate":"quote_mismatch"',
    );
  // A file that holds the quote only across more than 101 lines cannot be cited.
  value.findings = [
    {
      ...finding(),
      blocking: false,
      evidence: { ...finding().evidence, quote: Array(102).fill("l").join("\n") },
    },
  ];
  await expect(
    validateNativeReviewEvidence(
      parse(value),
      async () => "l",
      async () => Array(102).fill("l").join("\n"),
    ),
  ).rejects.toThrow('"predicate":"quote_mismatch"');
});

test("does not retain reader errors or credential-shaped evidence in rejection diagnostics", async () => {
  const value = fixture();
  value.findings = [
    { ...finding(), blocking: false, evidence: { ...finding().evidence, quote: "github_pat_private" } },
  ];
  await expect(
    validateNativeReviewEvidence(
      parse(value),
      async () => {
        throw new Error("ghp_private credential and unrestricted subprocess output");
      },
      noFile,
    ),
  ).rejects.toThrow('"predicate":"source_unavailable"');
  try {
    await validateNativeReviewEvidence(parse(value), async () => "sk-private-source", noFile);
    throw new Error("expected rejection");
  } catch (error) {
    const message = (error as Error).message;
    expect(message).toContain('"predicate":"quote_mismatch"');
    expect(message).not.toContain("github_pat_private");
    expect(message).not.toContain("sk-private-source");
  }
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
  await validateNativeReviewEvidence(
    parse(value),
    async (revision, path, startLine, endLine) => {
      reads.push(`${revision}:${path}:${startLine}-${endLine}`);
      return "update();";
    },
    noFile,
  );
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

test("retains a late-sorting blocker before truncating same-severity nonblocking findings", () => {
  const value = fixture();
  const path = `src/${"z".repeat(500)}.ts`;
  const action = `${"a".repeat(470)} Restore ownership before updating.`;
  value.findings = [
    ...Array.from({ length: 24 }, (_, index) => ({
      ...finding(),
      blocking: false,
      title: `Nonblocking ${index.toString().padStart(2, "0")}`,
      explanation: "<".repeat(1_500),
      evidence: { ...finding().evidence, path: `src/a${index.toString().padStart(2, "0")}.ts` },
    })),
    {
      ...finding(),
      title: "Z blocking correction",
      explanation: `${"x".repeat(2_000 - marker.length)}${marker}`,
      action,
      evidence: { ...finding().evidence, path },
    },
  ];
  value.verdict = "CHANGES_REQUESTED";
  value.axes.A2!.verdict = "CHANGES_REQUESTED";
  const analysis = parse(value);
  const body = renderNativeReview(analysis, sha256Hex("evidence"), marker, []);
  expect(body).toContain("**CHANGES_REQUESTED**");
  expect(body).toContain("1. **[P2] Z blocking correction.**");
  expect(body).toContain(`head:${path}:2-2`);
  expect(body).toContain(`Action: ${action}`);
  expect(body).toContain("&lt;!-- parang:pub.v2:");
  expect(body.match(/<!-- parang:/g)).toHaveLength(1);
  expect(body).toEndWith(marker);
  const renderedCount = body.match(/\*\*\[P2\]/g)!.length;
  expect(renderedCount).toBeLessThan(analysis.findings.length);
  expect(body).toContain(
    `_${analysis.findings.length - renderedCount} additional lower-priority findings were omitted`,
  );
  expect(body.indexOf("Nonblocking 00")).toBeLessThan(body.indexOf("Nonblocking 01"));
  expect(body).toBe(
    renderNativeReview({ ...analysis, findings: [...analysis.findings].reverse() }, sha256Hex("evidence"), marker, []),
  );
});

test("fails closed when schema-valid blockers exceed the findings budget after neutralization", () => {
  const value = fixture();
  value.findings = Array.from({ length: 10 }, (_, index) => ({
    ...finding(),
    title: `Blocking correction ${index}`,
    explanation: "&".repeat(2_000),
  }));
  value.verdict = "CHANGES_REQUESTED";
  value.axes.A2!.verdict = "CHANGES_REQUESTED";
  const analysis = parse(value);
  expect(() => renderNativeReview(analysis, sha256Hex("evidence"), marker, [])).toThrow(
    "Blocking findings exceed the review findings byte budget",
  );
});

test("orders findings by disposition then canonical severity, target, title, and identity", () => {
  const value = fixture();
  value.findings = [
    { ...finding(), blocking: false, severity: "P0", title: "Nonblocking P0" },
    { ...finding(), severity: "P3", title: "Blocking P3" },
    { ...finding(), severity: "P2", title: "Blocking Z" },
    { ...finding(), severity: "P2", title: "Blocking A" },
    { ...finding(), severity: "P2", title: "Blocking earlier path", evidence: { ...finding().evidence, path: "a.ts" } },
    { ...finding(), blocking: false, severity: "P1", title: "Nonblocking P1" },
  ];
  value.verdict = "CHANGES_REQUESTED";
  value.axes.A2!.verdict = "CHANGES_REQUESTED";
  const analysis = parse(value);
  const body = renderNativeReview(analysis, sha256Hex("evidence"), marker, []);
  const expected = [
    ["P2", "Blocking earlier path"],
    ["P2", "Blocking A"],
    ["P2", "Blocking Z"],
    ["P3", "Blocking P3"],
    ["P0", "Nonblocking P0"],
    ["P1", "Nonblocking P1"],
  ];
  for (const [index, [severity, title]] of expected.entries()) {
    expect(body).toContain(`${index + 1}. **[${severity}] ${title}.**`);
  }
  expect(body).toBe(
    renderNativeReview({ ...analysis, findings: [...analysis.findings].reverse() }, sha256Hex("evidence"), marker, []),
  );
});

test("shared renderer fails closed for oversized findings without disposition metadata", () => {
  expect(() =>
    renderFormalReview({
      verdict: "CHANGES_REQUESTED",
      summary: "A correction is required.",
      findings: [
        {
          findingId: "accepted-finding",
          severity: "P2",
          targetId: "src/handler.ts:2",
          title: "Missing guard",
          explanation: "x".repeat(48_000),
          action: "Validate ownership before changing state.",
        },
      ],
      verification: [],
      limitations: [],
      axisCoverage: { A1: "Reviewed", A2: "Reviewed", A3: "Reviewed", A4: "Reviewed", A5: "Reviewed" },
      axisVerdicts: { A1: "APPROVED", A2: "CHANGES_REQUESTED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
      reviewedHeadSha: head,
      baseSha: base,
      evidenceDigest: sha256Hex("evidence"),
      marker,
    }),
  ).toThrow("Blocking findings exceed the review findings byte budget");
});

test("published review bodies redact credential-shaped analysis text without mangling code", () => {
  const openai = `sk-proj-${"A1b2C3d4E5".repeat(3)}`;
  const github = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  const jwt = `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`;
  const slack = `xoxb-${"1234567890-".repeat(3)}abcDEF`;
  const value = fixture();
  value.verdict = "CHANGES_REQUESTED";
  value.axes.A2!.verdict = "CHANGES_REQUESTED";
  value.summary = `Credential material observed: ${openai} and ${github}.`;
  value.findings = [
    {
      ...finding(),
      explanation: `The provider credential ${slack} appears in the diff.`,
      action: `Rotate ${jwt} before publishing.`,
    },
  ];
  const body = renderNativeReview(parse(value), sha256Hex("evidence"), marker, []);
  for (const secret of [openai, github, jwt, slack]) expect(body).not.toContain(secret);
  expect(body).toContain("redacted provider key");
  expect(body).toContain("redacted GitHub token");
  expect(body).toContain("redacted JWT");
  expect(body).toContain("redacted Slack token");

  const harmless = fixture();
  harmless.summary =
    "Uses `scikit-learn`/sk-learn, commit " +
    "0123456789abcdef0123456789abcdef01234567" +
    ", digest " +
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" +
    ", and header `Authorization: Bearer short`.";
  const harmlessBody = renderNativeReview(parse(harmless), sha256Hex("evidence"), marker, []);
  expect(harmlessBody).toContain("scikit-learn");
  expect(harmlessBody).toContain("0123456789abcdef0123456789abcdef01234567");
  expect(harmlessBody).toContain("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
  expect(harmlessBody).toContain("Authorization: Bearer short");
  expect(harmlessBody).not.toContain("redacted");

  // A zero-width or soft-hyphen split must not smuggle a secret past matching,
  // while the same invisible code points never rewrite ordinary evidence.
  const splitOpenai = `sk-proj-${"A1b2C3d4E5".repeat(3)}`;
  const splitGithub = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  const spliced = fixture();
  spliced.summary = `Observed ${splitOpenai.slice(0, 10)}\u200B${splitOpenai.slice(10)} and ${splitGithub.slice(0, 8)}\u00AD${splitGithub.slice(8)}.`;
  const splicedBody = renderNativeReview(parse(spliced), sha256Hex("evidence"), marker, []);
  expect(splicedBody).not.toContain(splitOpenai);
  expect(splicedBody).not.toContain(splitOpenai.replace(/\u200B/g, ""));
  expect(splicedBody).not.toContain(splitGithub);
  expect(splicedBody).toContain("redacted provider key");
  expect(splicedBody).toContain("redacted GitHub token");
  expect(splicedBody).toContain("Observed ");

  // Ordinary invisible characters are removed, but the joiners that carry
  // meaning inside emoji sequences and some scripts are preserved.
  const emojiSummary = "Reviewed 👨\u200D💻 and 👩🏽\u200D🚀: می\u200Cخواهم plus a\u200Bb\uFEFFc.";
  const emojiFixture = fixture();
  emojiFixture.summary = emojiSummary;
  const emojiBody = renderNativeReview(parse(emojiFixture), sha256Hex("evidence"), marker, []);
  expect(emojiBody).toContain("👨\u200D💻");
  expect(emojiBody).toContain("👩🏽\u200D🚀");
  expect(emojiBody).toContain("می\u200Cخواهم");
  expect(emojiBody).toContain("abc");
  expect(emojiBody).not.toContain("\u200B");
  expect(emojiBody).not.toContain("\uFEFF");
});

test("a private key marker in one field cannot make the publication boundary erase the fields after it", () => {
  // The publisher redacts the whole rendered body again. Fields are cleaned one
  // at a time, so an opening marker left in one field and a closing marker in a
  // later one would match as a single block there and delete everything between.
  const value = fixture();
  value.summary = "The fixture starts with -----BEGIN PRIVATE KEY----- and is truncated.";
  value.limitations = ["The trailer -----END PRIVATE KEY----- is absent from the fixture."];
  const body = renderNativeReview(parse(value), sha256Hex("evidence"), marker, []);
  expect(body).not.toContain("BEGIN PRIVATE KEY");
  expect(body).toContain("A3: source and consumers inspected.");
  expect(body).toContain("Inspected exact-head tests");
  expect(redactCredentialMaterial(body)).toBe(body);

  // Every model-supplied field is cleaned on its own, so none of them may leave
  // an opening marker for a later closing marker to pair with at the boundary.
  const opening = "-----BEGIN RSA PRIVATE KEY-----";
  const everywhere = fixture();
  everywhere.verdict = "CHANGES_REQUESTED";
  everywhere.axes.A2!.verdict = "CHANGES_REQUESTED";
  everywhere.summary = `Summary ${opening}`;
  everywhere.verification = [`Verification ${opening}`];
  everywhere.findings = [
    {
      ...finding(),
      title: `Title ${opening}`,
      explanation: `Explanation ${opening}`,
      action: `Action ${opening}`,
      evidence: { ...finding().evidence, quote: `quote ${opening}` },
    },
  ];
  for (const axis of ["A1", "A2", "A3", "A4", "A5"]) everywhere.axes[axis]!.coverage = `Coverage ${opening}`;
  everywhere.limitations = [`Limitation ${opening}`, "Closing -----END RSA PRIVATE KEY----- marker."];
  const everywhereBody = renderNativeReview(parse(everywhere), sha256Hex("evidence"), marker, []);
  expect(everywhereBody).not.toContain("BEGIN RSA PRIVATE KEY");
  expect(everywhereBody).toContain("## Axis Coverage");
  expect(redactCredentialMaterial(everywhereBody)).toBe(everywhereBody);

  // A key cut off before its closing line is still key material.
  const truncated = fixture();
  truncated.summary = `Leaked -----BEGIN OPENSSH PRIVATE KEY----- ${"b3BlbnNzaC1rZXktdjEA".repeat(4)}`;
  const truncatedBody = renderNativeReview(parse(truncated), sha256Hex("evidence"), marker, []);
  expect(truncatedBody).not.toContain("b3BlbnNzaC1rZXktdjEA");
  expect(truncatedBody).toContain("redacted private key");
  expect(redactCredentialMaterial(truncatedBody)).toBe(truncatedBody);
});
