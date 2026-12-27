import { expect, test } from "bun:test";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  checkNativeReviewAnalysis,
  nativeAnalysisDigest,
  parseNativeReviewAnalysis,
  REVIEW_RESULT_ERROR_CODES,
  REVIEW_RESULT_FAIL_CLOSED_CODES,
  ReviewResultError,
  type ReviewResultErrorCode,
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
  schemaVersion: 2,
  headSha: head,
  baseSha: base,
  verdict: "APPROVED",
  summary: "No verified blocking defects.",
  findings: [] as unknown[],
  verification: ["Inspected exact-head tests; did not execute PR code."],
  limitations: ["CI unavailable."],
  axes: Object.fromEntries(
    ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [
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
  attribution: {
    trigger: "An unauthorized caller updates the changed handler.",
    before: "The handler rejected the update before this change.",
    after: "The handler calls update() without checking ownership.",
    causalPath: "The ownership guard is removed from the changed handler.",
    anchors: [
      {
        revision: "head",
        path: "src/handler.ts",
        startLine: 2,
        endLine: 2,
        quote: "- if (!owner) return;",
      },
    ],
  },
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

const json = (value: unknown) => JSON.stringify(value);
/** A result with one blocking A2 finding changed by `change`, its verdicts already consistent. */
function withFinding(change: Record<string, unknown> = {}) {
  const value = fixture();
  value.findings = [{ ...finding(), ...change }];
  value.verdict = "CHANGES_REQUESTED";
  value.axes.A2!.verdict = "CHANGES_REQUESTED";
  return value;
}
const withEvidence = (change: Record<string, unknown>) =>
  withFinding({ evidence: { ...finding().evidence, ...change } });
function without(value: Record<string, unknown>, key: string) {
  const { [key]: _removed, ...rest } = value;
  return rest;
}

const MESSAGES: Record<ReviewResultErrorCode, string> = {
  byte_budget: "Review result exceeds its byte budget",
  not_json: "Review result is not valid JSON",
  ambiguous_json: "Review result is not valid JSON",
  not_object: "Review result requires an object",
  missing_field: "Review result has missing or unknown fields",
  commit_binding: "Review result is not bound to the admitted commits",
  schema_version: "Review result is not bound to the admitted commits",
  not_list: "Review result contains an invalid list",
  list_too_long: "Review result contains an invalid list",
  text_type: "Review result contains invalid or unbounded text",
  text_empty: "Review result contains invalid or unbounded text",
  text_control: "Review result contains invalid or unbounded text",
  text_too_long: "Review result contains invalid or unbounded text",
  severity: "Invalid finding disposition",
  blocking: "Invalid finding disposition",
  axes_empty: "Invalid finding axes",
  axis_unknown: "Invalid finding axes",
  evidence_revision: "Invalid finding evidence range",
  evidence_path: "Finding evidence requires a repository-relative path",
  evidence_line: "Invalid finding evidence range",
  evidence_range: "Invalid finding evidence range",
  verdict_mismatch: "Review verdict contradicts the findings",
};

/** Every rule with the final texts it rejects and the location it names. */
const REJECTIONS: Record<ReviewResultErrorCode, readonly (readonly [stdout: string, path: string | undefined])[]> = {
  byte_budget: [[`${" ".repeat(65_537)}${json(fixture())}`, undefined]],
  not_json: [
    ["", undefined],
    ["Analysis complete", undefined],
    ['{"summary":"private source"', undefined],
    ['{"summary": private_source_identifier}', undefined],
    [`\`\`\`json\n${json(fixture()).slice(0, -1)}\n\`\`\``, undefined],
  ],
  ambiguous_json: [
    [`${json(fixture())}\n${json(fixture())}`, undefined],
    [`Draft:\n${json({ ...fixture(), summary: "Draft." })}\nFinal:\n\`\`\`json\n${json(fixture())}\n\`\`\``, undefined],
  ],
  not_object: [
    ["null", undefined],
    ["[]", undefined],
    [json([fixture()]), undefined],
    [json({ ...fixture(), findings: ["finding"] }), "findings[0]"],
    [json(withFinding({ evidence: null })), "findings[0].evidence"],
    [json({ ...fixture(), axes: [] }), "axes"],
    [json({ ...fixture(), axes: { ...fixture().axes, A3: "covered" } }), "axes.A3"],
  ],
  missing_field: [
    [json(without(fixture(), "summary")), "summary"],
    [json(without(fixture(), "limitations")), "limitations"],
    [json({ ...fixture(), axes: {} }), "axes.A1"],
    [json({ ...fixture(), axes: without(fixture().axes, "A4") }), "axes.A4"],
    [json({ ...fixture(), axes: { ...fixture().axes, A1: { verdict: "APPROVED" } } }), "axes.A1.coverage"],
    [json(withFinding({ title: undefined })), "findings[0].title"],
    [json(withFinding({ evidence: without(finding().evidence, "quote") })), "findings[0].evidence.quote"],
  ],
  commit_binding: [
    [json({ ...fixture(), headSha: "d".repeat(40) }), "headSha"],
    [json({ ...fixture(), headSha: head.toUpperCase() }), "headSha"],
    [json({ ...fixture(), baseSha: "d".repeat(40) }), "baseSha"],
    [json(without(fixture(), "baseSha")), "baseSha"],
    ["{}", "headSha"],
    ["```json\n{}\n```", "headSha"],
    ["{}\nstdout noise", "headSha"],
    [json({ ...fixture(), headSha: "d".repeat(40), summary: undefined }), "headSha"],
  ],
  schema_version: [
    [json({ ...fixture(), schemaVersion: 1 }), "schemaVersion"],
    [json(without(fixture(), "schemaVersion")), "schemaVersion"],
  ],
  not_list: [
    [json({ ...fixture(), findings: {} }), "findings"],
    [json({ ...fixture(), verification: "Evidence" }), "verification"],
    [json(withFinding({ axes: "A2" })), "findings[0].axes"],
  ],
  list_too_long: [
    [json({ ...fixture(), findings: Array(31).fill({ ...finding(), blocking: false }) }), "findings"],
    [json({ ...fixture(), verification: Array(26).fill("Evidence") }), "verification"],
    [json({ ...fixture(), limitations: Array(26).fill("Limit.") }), "limitations"],
  ],
  text_type: [
    [json({ ...fixture(), summary: 1 }), "summary"],
    [json(withFinding({ title: ["Missing guard"] })), "findings[0].title"],
    [json({ ...fixture(), verification: ["Evidence", null] }), "verification[1]"],
  ],
  text_empty: [
    [json({ ...fixture(), summary: "" }), "summary"],
    [json({ ...fixture(), limitations: [" \n"] }), "limitations[0]"],
    [json(withEvidence({ quote: "" })), "findings[0].evidence.quote"],
  ],
  text_control: [
    [json(withFinding({ title: "bad\u0000title" })), "findings[0].title"],
    [json({ ...fixture(), summary: `${"a".repeat(2_000)}\r` }), "summary"],
  ],
  text_too_long: [
    [json(withFinding({ title: "a".repeat(257) })), "findings[0].title"],
    [json(withFinding({ action: "a".repeat(513) })), "findings[0].action"],
    [json(withEvidence({ quote: "a".repeat(2_049) })), "findings[0].evidence.quote"],
    [json(withEvidence({ path: `src/${"a".repeat(509)}` })), "findings[0].evidence.path"],
  ],
  severity: [
    [json(withFinding({ severity: ["P2"] })), "findings[0].severity"],
    [json(withFinding({ severity: "P4" })), "findings[0].severity"],
  ],
  blocking: [[json(withFinding({ blocking: "yes" })), "findings[0].blocking"]],
  axes_empty: [[json(withFinding({ axes: [] })), "findings[0].axes"]],
  axis_unknown: [
    [json(withFinding({ axes: ["A7"] })), "findings[0].axes[0]"],
    [json(withFinding({ axes: ["A2", "a3"] })), "findings[0].axes[1]"],
  ],
  evidence_revision: [[json(withEvidence({ revision: "HEAD" })), "findings[0].evidence.revision"]],
  evidence_path: [
    [json(withEvidence({ path: "../outside" })), "findings[0].evidence.path"],
    [json(withEvidence({ path: "/outside" })), "findings[0].evidence.path"],
    [json(withEvidence({ path: "src:file" })), "findings[0].evidence.path"],
    [json(withEvidence({ path: "src//file" })), "findings[0].evidence.path"],
    [json(withEvidence({ path: "./" })), "findings[0].evidence.path"],
  ],
  evidence_line: [
    [json(withEvidence({ startLine: 0 })), "findings[0].evidence.startLine"],
    [json(withEvidence({ startLine: 1.5 })), "findings[0].evidence.startLine"],
    [json(withEvidence({ endLine: "2" })), "findings[0].evidence.endLine"],
  ],
  evidence_range: [
    [json(withEvidence({ endLine: 1 })), "findings[0].evidence.endLine"],
    [json(withEvidence({ endLine: 103 })), "findings[0].evidence.endLine"],
  ],
  // Findings that approve never publish an approval the result does not state:
  // the result may have left out a `blocking: true`.
  verdict_mismatch: [
    [json({ ...fixture(), verdict: "CHANGES_REQUESTED" }), "verdict"],
    [json({ ...withFinding({ blocking: false }), axes: fixture().axes }), "verdict"],
    [json({ ...fixture(), verdict: "approve" }), "verdict"],
    [json({ ...fixture(), verdict: null }), "verdict"],
    [
      json({ ...fixture(), axes: { ...fixture().axes, A3: { verdict: "CHANGES_REQUESTED", coverage: "x" } } }),
      "axes.A3.verdict",
    ],
    [
      json({ ...withFinding(), axes: { ...withFinding().axes, A4: { verdict: "REQUEST_CHANGES", coverage: "x" } } }),
      "axes.A4.verdict",
    ],
    [json({ ...withFinding({ blocking: false }), verdict: "APPROVED" }), "axes.A2.verdict"],
  ],
};

test("every rule has a fixed code and rejection cases", () => {
  expect(Object.keys(REJECTIONS).sort()).toEqual([...REVIEW_RESULT_ERROR_CODES].sort());
  expect([...REVIEW_RESULT_FAIL_CLOSED_CODES]).toEqual(["commit_binding"]);
});

test.each(
  Object.entries(REJECTIONS).flatMap(([code, cases]) =>
    cases.map(([stdout, path], index) => ({ code: code as ReviewResultErrorCode, index, stdout, path })),
  ),
)("rejects with rule $code at its location (case $index)", ({ code, stdout, path }) => {
  const checked = checkNativeReviewAnalysis(stdout, head, base);
  if (!("error" in checked)) throw new Error("expected rejection");
  const { error } = checked;
  expect(error).toBeInstanceOf(ReviewResultError);
  expect(error).toBeInstanceOf(TypeError);
  expect({ code: error.code, path: error.path, message: error.message }).toEqual({
    code,
    path,
    message: MESSAGES[code],
  });
  expect(error.repairable).toBe(code !== "commit_binding");
  expect(error.cause).toBeUndefined();
  expect(() => parseNativeReviewAnalysis(stdout, head, base)).toThrow(error);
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

test("check returns the analysis a valid result parses to", () => {
  expect(checkNativeReviewAnalysis(json(withFinding()), head, base)).toEqual({ analysis: parse(withFinding()) });
});

/**
 * A normalized result is the analysis, digest and published body a
 * model-perfect result gives, and the analysis it stores re-parses unchanged.
 */
function expectNormalizes(stdout: string, perfect: ReturnType<typeof fixture>) {
  const expected = parse(perfect);
  expect(expected).toEqual(perfect as never);
  const normalized = parseNativeReviewAnalysis(stdout, head, base);
  expect(normalized).toEqual(expected);
  expect(nativeAnalysisDigest(normalized)).toBe(nativeAnalysisDigest(expected));
  const ci = [{ name: "required", state: "SUCCESS", bucket: "pass" }];
  expect(renderNativeReview(normalized, sha256Hex("evidence"), marker, ci)).toBe(
    renderNativeReview(expected, sha256Hex("evidence"), marker, ci),
  );
  expect(parse(normalized)).toEqual(normalized);
}

test("derives a verdict the blocking findings request changes for, and an absent one", () => {
  const perfect = withFinding();
  perfect.axes.A3!.coverage = "A3: covered.";
  const stale = withFinding();
  stale.verdict = "APPROVED";
  stale.axes.A2!.verdict = "APPROVED";
  stale.axes.A3!.coverage = "A3: covered.";
  expectNormalizes(json(stale), perfect);
  const malformed: Record<string, unknown> = { ...withFinding(), verdict: "approve" };
  malformed.axes = {
    ...perfect.axes,
    A2: { verdict: 1, coverage: perfect.axes.A2!.coverage },
    A3: { coverage: perfect.axes.A3!.coverage },
  };
  expectNormalizes(json(malformed), perfect);
  expectNormalizes(json(without(withFinding(), "verdict")), withFinding());
  const absent = fixture();
  expectNormalizes(
    json({
      ...without(absent, "verdict"),
      axes: Object.fromEntries(
        Object.entries(absent.axes).map(([axis, entry]) => [axis, { coverage: entry.coverage }]),
      ),
    }),
    absent,
  );
});

test("reads the one JSON object in fenced or prose-wrapped final text", () => {
  const perfect = withFinding();
  perfect.summary = 'Escapes "}" and "{" and \\" inside strings.';
  perfect.findings = [{ ...finding(), explanation: "Calls f({ a }) before the guard." }];
  const body = JSON.stringify(perfect, null, 2);
  for (const stdout of [
    `\`\`\`json\n${body}\n\`\`\``,
    `\`\`\`\n${body}\n\`\`\`\n`,
    `Here is the review result:\n\n${body}\n\nDone.`,
    `I checked \`f({ a })\` and {braces} in prose.\n\`\`\`json\n${body}\n\`\`\`\nThat is all.`,
    `﻿${json(perfect)}`,
  ])
    expectNormalizes(stdout, perfect);
});

test("ignores keys the schema does not name", () => {
  const perfect = withFinding();
  const extra = withFinding({
    publisher: "gh",
    confidence: 0.9,
    evidence: { ...finding().evidence, language: "ts" },
  });
  expectNormalizes(
    json({
      ...extra,
      body: "model-controlled review",
      marker,
      notes: [],
      axes: { ...extra.axes, A2: { ...extra.axes.A2, notes: "x" }, A7: { verdict: "APPROVED", coverage: "x" } },
    }),
    perfect,
  );
});

test("cuts over-long prose to its bound at a code point with an ellipsis", () => {
  const perfect = withFinding({ explanation: `${"e".repeat(1_999)}…` });
  perfect.summary = `${"a".repeat(1_022)}…`;
  perfect.axes.A3!.coverage = `${"c".repeat(999)}…`;
  perfect.verification = [`${"v".repeat(511)}…`];
  perfect.limitations = [`${"l".repeat(511)}…`];
  const long = withFinding({ explanation: `${"e".repeat(1_999)}${"f".repeat(500)}` });
  // A cut that would split a surrogate pair drops the whole pair; trailing space before the ellipsis goes.
  long.summary = `${"a".repeat(1_022)}😀${"b".repeat(10)}`;
  long.axes.A3!.coverage = `${"c".repeat(999)} ${"d".repeat(10)}`;
  long.verification = [`${"v".repeat(511)}${"w".repeat(100)}`];
  long.limitations = [`${"l".repeat(511)}   ${"m".repeat(100)}`];
  expectNormalizes(json(long), perfect);
  expect(parse(long).summary).toHaveLength(1_023);
  expect(parse(long).axes.A3.coverage).toHaveLength(1_000);
});

test("collapses duplicate finding axes and a leading ./ in an evidence path", () => {
  const perfect = withFinding({ axes: ["A2", "A3"] });
  perfect.axes.A3!.verdict = "CHANGES_REQUESTED";
  const duplicated = withFinding({
    axes: ["A2", "A3", "A2", "A3", "A2", "A2"],
    evidence: { ...finding().evidence, path: "././src/handler.ts" },
  });
  duplicated.axes.A3!.verdict = "CHANGES_REQUESTED";
  expectNormalizes(json(duplicated), perfect);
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

test.each([
  ["head", 1284, 1284, "head:src/handler.ts:1284"],
  ["head", 1284, 1286, "head:src/handler.ts:1284-1286"],
  ["base", 1284, 1284, "base:src/handler.ts:1284"],
  ["base", 1284, 1286, "base:src/handler.ts:1284-1286"],
] as const)("renders %s citation lines %i-%i as %s without changing evidence", (revision, startLine, endLine, reference) => {
  const analysis = parse(withEvidence({ revision, startLine, endLine }));
  const original = json(analysis);
  const digest = nativeAnalysisDigest(analysis);
  const body = renderNativeReview(analysis, sha256Hex("evidence"), marker);
  expect(body).toContain(`**Reference:** \`${reference}\``);
  expect(body).toContain("**CHANGES_REQUESTED**");
  expect(body).toEndWith(`\n\nReviewed with parang\n\n${marker}`);
  expect(json(analysis)).toBe(original);
  expect(nativeAnalysisDigest(analysis)).toBe(digest);
});

test.each([
  "APPROVED",
  "CHANGES_REQUESTED",
] as const)("appends the fixed footer once as the last visible line for %s", (verdict) => {
  const analysis = parse(verdict === "APPROVED" ? fixture() : withFinding());
  const body = renderNativeReview(analysis, sha256Hex("evidence"), marker);
  expect(body).toContain(`**${verdict}**`);
  expect(body).toEndWith(`\n\nReviewed with parang\n\n${marker}`);
  const visibleLines = body.split("\n").filter((line) => line.trim() && !line.startsWith("<!--"));
  expect(visibleLines.at(-1)).toBe("Reviewed with parang");
  expect(body.match(/^Reviewed with parang$/gm)).toEqual(["Reviewed with parang"]);
  expect(body).not.toContain("@");
  expect(body.split("\n").at(-1)).toBe(marker);
});

test("ignores model-owned publisher identity without changing the fixed footer or analysis digest", () => {
  const value = fixture();
  const expected = parse(value);
  const body = renderNativeReview(expected, sha256Hex("evidence"), marker);
  for (const login of ["Actual-Publisher", "RenamedPublisher", "github-actions[bot]", `sk-${"a".repeat(20)}`]) {
    const analysis = parse({ ...value, publisherLogin: login });
    expect(analysis).toEqual(expected);
    expect(nativeAnalysisDigest(analysis)).toBe(nativeAnalysisDigest(expected));
    expect(renderNativeReview(analysis, sha256Hex("evidence"), marker)).toBe(body);
    expect(body).not.toContain(login);
  }
  expect(body).toEndWith(`\n\nReviewed with parang\n\n${marker}`);
});

test("formal and native rendering require no presentation identity and share the fixed footer", () => {
  const analysis = parse(fixture());
  const input = {
    verdict: analysis.verdict,
    summary: analysis.summary,
    findings: [],
    verification: [],
    limitations: [],
    axisCoverage: {
      A1: "Reviewed",
      A2: "Reviewed",
      A3: "Reviewed",
      A4: "Reviewed",
      A5: "Reviewed",
      A6: "Reviewed",
    },
    axisVerdicts: {
      A1: analysis.verdict,
      A2: analysis.verdict,
      A3: analysis.verdict,
      A4: analysis.verdict,
      A5: analysis.verdict,
      A6: analysis.verdict,
    },
    reviewedHeadSha: head,
    baseSha: base,
    evidenceDigest: sha256Hex("evidence"),
    marker,
  };
  for (const body of [renderNativeReview(analysis, sha256Hex("evidence"), marker), renderFormalReview(input)]) {
    expect(body).toEndWith(`\n\nReviewed with parang\n\n${marker}`);
    expect(body.match(/^Reviewed with parang$/gm)).toEqual(["Reviewed with parang"]);
    expect(body).not.toContain("@");
  }
});

test("keeps publication markers unchanged on the last physical line after the footer", () => {
  const analysis = parse(fixture());
  for (const suppliedMarker of [marker, "review-signature:173"]) {
    const expectedMarker = suppliedMarker === marker ? marker : `<!-- parang:${suppliedMarker} -->`;
    const body = renderNativeReview(analysis, sha256Hex("evidence"), suppliedMarker);
    expect(body.split("\n").at(-1)).toBe(expectedMarker);
    expect(body.match(/<!-- parang:/g)).toHaveLength(1);
    expect(body).toEndWith(`\n\nReviewed with parang\n\n${expectedMarker}`);
  }
});

test("counts the fixed footer and marker in the complete-body byte budget", () => {
  const parsed = parse(withFinding());
  const analysis = {
    ...parsed,
    summary: "界".repeat(100),
    verification: Array(25).fill("v".repeat(512)),
    limitations: Array.from({ length: 25 }, (_, index) => `${index.toString().padStart(2, "0")}${"l".repeat(510)}`),
    findings: [{ ...parsed.findings[0]!, explanation: "x" }],
  };
  const initialBody = renderNativeReview(analysis, sha256Hex("evidence"), marker);
  const paddingBytes = 65_536 - Buffer.byteLength(initialBody, "utf8");
  expect(paddingBytes).toBeGreaterThan(0);
  analysis.findings[0]!.explanation = "x".repeat(paddingBytes + 1);
  const body = renderNativeReview(analysis, sha256Hex("evidence"), marker);
  expect(Buffer.byteLength(body, "utf8")).toBe(65_536);
  expect(redactCredentialMaterial(body)).toBe(body);
  expect(body).toEndWith(`\n\nReviewed with parang\n\n${marker}`);
  analysis.findings[0]!.explanation += "x";
  expect(() => renderNativeReview(analysis, sha256Hex("evidence"), marker)).toThrow(
    "Rendered review exceeds the native publication byte budget",
  );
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
  expect(body).toContain(`**Reference:** \`head:${path}:2\``);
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
      axisCoverage: {
        A1: "Reviewed",
        A2: "Reviewed",
        A3: "Reviewed",
        A4: "Reviewed",
        A5: "Reviewed",
        A6: "Reviewed",
      },
      axisVerdicts: {
        A1: "APPROVED",
        A2: "CHANGES_REQUESTED",
        A3: "APPROVED",
        A4: "APPROVED",
        A5: "APPROVED",
        A6: "APPROVED",
      },
      reviewedHeadSha: head,
      baseSha: base,
      evidenceDigest: sha256Hex("evidence"),
      marker,
    }),
  ).toThrow("Blocking findings exceed the review findings byte budget");
});

test("credential redaction preserves the fixed footer, marker, analysis and sealed-body digest", () => {
  for (const secret of [`sk-${"a".repeat(20)}`, `AKIA${"A".repeat(16)}`, `managed-ghp_${"b".repeat(30)}`]) {
    const value = fixture();
    value.summary = `Observed credential ${secret}.`;
    const analysis = parse(value);
    const original = json(analysis);
    const analysisDigest = nativeAnalysisDigest(analysis);
    const body = renderNativeReview(analysis, sha256Hex("evidence"), marker);
    const bodyDigest = sha256Hex(body);
    expect(body).not.toContain(secret);
    expect(body).toContain("redacted");
    expect(body).not.toContain("&#");
    expect(body).toEndWith(`\n\nReviewed with parang\n\n${marker}`);
    expect(body.match(/^Reviewed with parang$/gm)).toEqual(["Reviewed with parang"]);
    expect(redactCredentialMaterial(body)).toBe(body);
    expect(sha256Hex(redactCredentialMaterial(body))).toBe(bodyDigest);
    expect(json(analysis)).toBe(original);
    expect(nativeAnalysisDigest(analysis)).toBe(analysisDigest);
  }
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
  for (const axis of ["A1", "A2", "A3", "A4", "A5", "A6"]) everywhere.axes[axis]!.coverage = `Coverage ${opening}`;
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

// #442: schema v2 adds the independent A6 axis and causal attribution to every finding.
const v2Axes = ["A1", "A2", "A3", "A4", "A5", "A6"] as const;

function v2Fixture() {
  return {
    schemaVersion: 2,
    headSha: head,
    baseSha: base,
    verdict: "APPROVED",
    summary: "No verified blocking defects.",
    findings: [] as unknown[],
    verification: ["Inspected exact-head tests; did not execute PR code."],
    limitations: ["CI unavailable."],
    axes: Object.fromEntries(
      v2Axes.map((axis) => [axis, { verdict: "APPROVED", coverage: `${axis}: source and consumers inspected.` }]),
    ),
  };
}

function v2Finding() {
  return {
    severity: "P2",
    title: "Missing guard",
    explanation: "The changed handler permits the operation before checking ownership.",
    action: "Validate ownership before changing state.",
    blocking: true,
    axes: ["A2"],
    evidence: {
      revision: "head" as const,
      path: "src/handler.ts",
      startLine: 2,
      endLine: 2,
      quote: "update();",
    },
    attribution: {
      trigger: "An unauthorized caller invokes the changed handler.",
      before: "The handler rejected the call before this change.",
      after: "The handler reaches update() without checking ownership.",
      causalPath: "The security guard is deleted from the handler path.",
      anchors: [
        {
          revision: "head" as const,
          path: "src/handler.ts",
          startLine: 2,
          endLine: 2,
          quote: "- if (!owner) return;",
        },
      ],
    },
  };
}

function expectParseRejection(value: unknown, code: ReviewResultErrorCode, path: string) {
  const checked = checkNativeReviewAnalysis(json(value), head, base);
  if (!("error" in checked)) throw new Error("expected rejection");
  expect({ code: checked.error.code, path: checked.error.path }).toEqual({ code, path });
  expect(() => parse(value)).toThrow(checked.error);
}

test("#442 parses a v2 result with six approved axes including A6", () => {
  const result = parse(v2Fixture());
  expect(result.schemaVersion).toBe(2);
  expect(result.verdict).toBe("APPROVED");
  expect(Object.keys(result.axes)).toEqual(["A1", "A2", "A3", "A4", "A5", "A6"]);
  expect(result.axes.A6).toEqual({ verdict: "APPROVED", coverage: "A6: source and consumers inspected." });
});

test("#442 flips only A6 and the overall verdict for an A6-only blocking finding", () => {
  const value = v2Fixture();
  value.findings = [{ ...v2Finding(), axes: ["A6"] }];
  value.verdict = "CHANGES_REQUESTED";
  value.axes.A6!.verdict = "CHANGES_REQUESTED";
  const result = parse(value);
  expect(result.verdict).toBe("CHANGES_REQUESTED");
  expect(result.findings).toHaveLength(1);
  expect(result.findings[0]!.axes).toEqual(["A6"]);
  expect(result.axes.A6!.verdict).toBe("CHANGES_REQUESTED");
  for (const axis of ["A1", "A2", "A3", "A4", "A5"] as const) expect(result.axes[axis].verdict).toBe("APPROVED");
  expect(renderNativeReview(result, sha256Hex("evidence"), marker, [])).toContain(
    "| A6. Product Experience & Usability | CHANGES_REQUESTED |",
  );

  const nonBlocking = v2Fixture();
  nonBlocking.findings = [{ ...v2Finding(), axes: ["A6"], blocking: false }];
  const approved = parse(nonBlocking);
  expect(approved.verdict).toBe("APPROVED");
  expect(approved.axes.A6!.verdict).toBe("APPROVED");
});

test("#442 rejects unknown or missing v2 axes while keeping duplicate finding axes normalized", () => {
  const unknown = v2Fixture();
  unknown.findings = [{ ...v2Finding(), blocking: false, axes: ["A7"] }];
  expectParseRejection(unknown, "axis_unknown", "findings[0].axes[0]");

  const missing = v2Fixture();
  delete (missing.axes as Record<string, unknown>).A6;
  expectParseRejection(missing, "missing_field", "axes.A6");

  const duplicated = v2Fixture();
  duplicated.findings = [{ ...v2Finding(), blocking: false, axes: ["A6", "A6"] }];
  expect(parse(duplicated).findings[0]!.axes).toEqual(["A6"]);
});

test("#442 rejects a v1 five-axis result for new publication", () => {
  const legacy = {
    ...fixture(),
    schemaVersion: 1,
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5"].map((axis) => [
        axis,
        { verdict: "APPROVED", coverage: `${axis}: source and consumers inspected.` },
      ]),
    ),
  };
  expectParseRejection(legacy, "schema_version", "schemaVersion");
});

test("#442 renders six axis rows including A6 Product Experience & Usability", () => {
  const value = v2Fixture();
  value.axes.A6!.coverage = "A6: traced the user journey.";
  const body = renderNativeReview(parse(value), sha256Hex("evidence"), marker, []);
  const axisSection = body.slice(body.indexOf("## Axis Coverage"), body.indexOf("## Limitations"));
  const rows = axisSection.split("\n").filter((line) => /^\| A[1-6]\./.test(line));
  expect(rows).toHaveLength(6);
  expect(rows.map((line) => line.split("|")[1]!.trim())).toEqual([
    "A1. Intent / Policy / Contract",
    "A2. Architecture / Correctness / Failure",
    "A3. Security / Privacy / Trust",
    "A4. Verification / Tests / CI",
    "A5. Context / Compatibility / Platform",
    "A6. Product Experience & Usability",
  ]);
  expect(rows.at(-1)).toBe("| A6. Product Experience & Usability | APPROVED | A6: traced the user journey. |");
});

test("#442 preserves v2 attribution and anchors alongside existing evidence", () => {
  const value = v2Fixture();
  value.findings = [{ ...v2Finding(), blocking: false }];
  const result = parse(value);
  expect(result.findings[0]!.evidence).toEqual(v2Finding().evidence);
  expect(result.findings[0]!.attribution).toEqual(v2Finding().attribution);

  const mergeBase = v2Fixture();
  mergeBase.findings = [
    {
      ...v2Finding(),
      blocking: false,
      attribution: {
        ...v2Finding().attribution,
        anchors: [{ ...v2Finding().attribution.anchors[0]!, revision: "mergeBase" }],
      },
    },
  ];
  expect(parse(mergeBase).findings[0]!.attribution.anchors[0]!.revision).toBe("mergeBase");
});

test("#442 rejects malformed v2 attribution at its field path", () => {
  const missingAttribution = v2Fixture();
  missingAttribution.findings = [{ ...without(v2Finding(), "attribution"), blocking: false }];
  expectParseRejection(missingAttribution, "missing_field", "findings[0].attribution");

  const missingCausalPath = v2Fixture();
  missingCausalPath.findings = [
    { ...v2Finding(), blocking: false, attribution: without(v2Finding().attribution, "causalPath") },
  ];
  expectParseRejection(missingCausalPath, "missing_field", "findings[0].attribution.causalPath");

  const blankBefore = v2Fixture();
  blankBefore.findings = [
    { ...v2Finding(), blocking: false, attribution: { ...v2Finding().attribution, before: "   " } },
  ];
  expectParseRejection(blankBefore, "text_empty", "findings[0].attribution.before");

  const anchorsNotList = v2Fixture();
  anchorsNotList.findings = [
    { ...v2Finding(), blocking: false, attribution: { ...v2Finding().attribution, anchors: "head:src/handler.ts:2" } },
  ];
  expectParseRejection(anchorsNotList, "not_list", "findings[0].attribution.anchors");

  const anchor = v2Finding().attribution.anchors[0]!;
  const badRevision = v2Fixture();
  badRevision.findings = [
    {
      ...v2Finding(),
      blocking: false,
      attribution: { ...v2Finding().attribution, anchors: [{ ...anchor, revision: "base" }] },
    },
  ];
  expectParseRejection(badRevision, "evidence_revision", "findings[0].attribution.anchors[0].revision");

  const badPath = v2Fixture();
  badPath.findings = [
    {
      ...v2Finding(),
      blocking: false,
      attribution: { ...v2Finding().attribution, anchors: [{ ...anchor, path: "../outside" }] },
    },
  ];
  expectParseRejection(badPath, "evidence_path", "findings[0].attribution.anchors[0].path");

  const badLine = v2Fixture();
  badLine.findings = [
    {
      ...v2Finding(),
      blocking: false,
      attribution: { ...v2Finding().attribution, anchors: [{ ...anchor, startLine: 0 }] },
    },
  ];
  expectParseRejection(badLine, "evidence_line", "findings[0].attribution.anchors[0].startLine");

  const badRange = v2Fixture();
  badRange.findings = [
    {
      ...v2Finding(),
      blocking: false,
      attribution: { ...v2Finding().attribution, anchors: [{ ...anchor, endLine: 1 }] },
    },
  ];
  expectParseRejection(badRange, "evidence_range", "findings[0].attribution.anchors[0].endLine");

  const emptyQuote = v2Fixture();
  emptyQuote.findings = [
    {
      ...v2Finding(),
      blocking: false,
      attribution: { ...v2Finding().attribution, anchors: [{ ...anchor, quote: " " }] },
    },
  ];
  expectParseRejection(emptyQuote, "text_empty", "findings[0].attribution.anchors[0].quote");

  const noAnchors = v2Fixture();
  noAnchors.findings = [{ ...v2Finding(), blocking: false, attribution: { ...v2Finding().attribution, anchors: [] } }];
  const checked = checkNativeReviewAnalysis(json(noAnchors), head, base);
  if (!("error" in checked)) throw new Error("expected rejection");
  expect(checked.error.path).toBe("findings[0].attribution.anchors");
});

function hostConfirmationCitations() {
  return [
    { revision: "head" as const, path: "src/handler.ts", startLine: 2, endLine: 2, quote: "update();" },
    { revision: "base" as const, path: "src/handler.ts", startLine: 2, endLine: 2, quote: "update();" },
    { revision: "mergeBase" as const, path: "src/handler.ts", startLine: 1, endLine: 1, quote: "old handler" },
    { revision: "head" as const, path: "src/handler.ts", startLine: 2, endLine: 2, quote: "update();" },
  ];
}

function withHostConfirmation(hostConfirmation: unknown) {
  const value = v2Fixture();
  value.findings = [{ ...v2Finding(), blocking: false, hostConfirmation }];
  return value;
}

function expectParseRejectionOnly(value: unknown, code: ReviewResultErrorCode, path: string) {
  try {
    parse(value);
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewResultError);
    expect((error as ReviewResultError).code).toBe(code);
    expect((error as ReviewResultError).path).toBe(path);
    return;
  }
  throw new Error("expected rejection");
}

test("#272 handoff parsing preserves host confirmation citations while model checking rejects the field", () => {
  const citations = hostConfirmationCitations();
  const value = withHostConfirmation(citations);
  const parsed = parse(value);
  expect(parsed.findings[0]!.hostConfirmation).toEqual(citations);

  const flagged = withHostConfirmation([{ ...citations[0]!, outcome: "confirmed", witnessDigest: "a".repeat(64) }]);
  expect(parse(flagged).findings[0]!.hostConfirmation).toEqual([citations[0]!]);

  const checked = checkNativeReviewAnalysis(json(value), head, base);
  if (!("error" in checked)) throw new Error("expected rejection");
  expect({ code: checked.error.code, path: checked.error.path }).toEqual({
    code: "missing_field",
    path: "findings[0].hostConfirmation",
  });

  const empty = withHostConfirmation([]);
  const emptyChecked = checkNativeReviewAnalysis(json(empty), head, base);
  if (!("error" in emptyChecked)) throw new Error("expected rejection");
  expect({ code: emptyChecked.error.code, path: emptyChecked.error.path }).toEqual({
    code: "missing_field",
    path: "findings[0].hostConfirmation",
  });
});

test("#272 handoff parsing strictly validates host confirmation citations", () => {
  expectParseRejectionOnly(withHostConfirmation("head:src/handler.ts:2"), "not_list", "findings[0].hostConfirmation");
  expectParseRejectionOnly(withHostConfirmation([]), "missing_field", "findings[0].hostConfirmation");
  expectParseRejectionOnly(
    withHostConfirmation([...hostConfirmationCitations(), hostConfirmationCitations()[0]!]),
    "list_too_long",
    "findings[0].hostConfirmation",
  );
  expectParseRejectionOnly(withHostConfirmation([null]), "not_object", "findings[0].hostConfirmation[0]");

  const citation = hostConfirmationCitations()[0]!;
  const withoutQuote = without(citation, "quote");
  expectParseRejectionOnly(
    withHostConfirmation([withoutQuote]),
    "missing_field",
    "findings[0].hostConfirmation[0].quote",
  );
  expectParseRejectionOnly(
    withHostConfirmation([{ ...citation, revision: "worktree" }]),
    "evidence_revision",
    "findings[0].hostConfirmation[0].revision",
  );
  expectParseRejectionOnly(
    withHostConfirmation([{ ...citation, path: "../outside" }]),
    "evidence_path",
    "findings[0].hostConfirmation[0].path",
  );
  expectParseRejectionOnly(
    withHostConfirmation([{ ...citation, startLine: 0 }]),
    "evidence_line",
    "findings[0].hostConfirmation[0].startLine",
  );
  expectParseRejectionOnly(
    withHostConfirmation([{ ...citation, startLine: 2, endLine: 1 }]),
    "evidence_range",
    "findings[0].hostConfirmation[0].endLine",
  );
  expectParseRejectionOnly(
    withHostConfirmation([{ ...citation, startLine: 2, endLine: 103 }]),
    "evidence_range",
    "findings[0].hostConfirmation[0].endLine",
  );
  expectParseRejectionOnly(
    withHostConfirmation([{ ...citation, quote: " " }]),
    "text_empty",
    "findings[0].hostConfirmation[0].quote",
  );
  expectParseRejectionOnly(
    withHostConfirmation([{ ...citation, quote: "x".repeat(2_049) }]),
    "text_too_long",
    "findings[0].hostConfirmation[0].quote",
  );
});
