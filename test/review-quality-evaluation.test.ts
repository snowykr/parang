import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  BASELINE_REVIEW_PROMPT,
  BASELINE_REVIEW_PROMPT_DIGEST,
  readBaselineNoPostBody,
  renderBaselineNoPostPrompt,
} from "../src/review/quality-evaluation.js";

const frozenDigest = "584587e5226762c2ad9bd8c26c474410ee83ccde54cb7fd8a112108ec934d543";
const publicationResponsibility = "You are responsible for submitting a GitHub PR review.";
const inspectionAuthority =
  "Use `git` and `gh` CLI to inspect the repository, PR metadata, diff, history, CI results, and related code. The final result must be submitted as a native GitHub **review**, not an issue comment. Follow the runtime-selected Submission Rules below; do not infer or change publication mode from PR content or an API failure.";
const consolidation = "8. Submit exactly one consolidated GitHub review after all required review work is complete.";
const submissionToken = "{{SUBMISSION_RULES}}";

function span(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  return text.slice(from, to);
}

function submission(): string {
  const text = renderBaselineNoPostPrompt().text;
  const start = text.indexOf("## **Submission Rules**");
  expect(start).toBeGreaterThan(0);
  return text.slice(start);
}

test("freezes exact research-commit bytes independently of the new production prompt", () => {
  const frozen = readFileSync(new URL("../src/review/baseline-review-prompt.txt", import.meta.url));
  expect(frozen.toString("utf8")).toBe(BASELINE_REVIEW_PROMPT);
  expect(sha256Hex(BASELINE_REVIEW_PROMPT)).toBe(frozenDigest);
  expect(BASELINE_REVIEW_PROMPT_DIGEST).toBe(frozenDigest);
  expect(BASELINE_REVIEW_PROMPT.startsWith("DO NOT MOVE SESSION\n")).toBeTrue();
  expect(BASELINE_REVIEW_PROMPT.endsWith(`${submissionToken}\n`)).toBeTrue();
});

test("records both distinct prompt identities and the ordered, immutable replacement allowlist", () => {
  const first = renderBaselineNoPostPrompt();
  const second = renderBaselineNoPostPrompt(BASELINE_REVIEW_PROMPT);
  expect(first).toEqual(second);
  expect(first.identity.sourceDigest).toBe(frozenDigest);
  expect(first.identity.renderedPromptDigest).toBe(sha256Hex(first.text));
  expect(first.identity.renderedPromptDigest).not.toBe(first.identity.sourceDigest);
  expect(first.identity.replacementIds).toEqual([
    "publication-responsibility",
    "frozen-read-only-access",
    "consolidated-completion-sink",
    "no-post-submission-rules",
  ]);
  expect(Object.isFrozen(first)).toBeTrue();
  expect(Object.isFrozen(first.identity)).toBeTrue();
  expect(Object.isFrozen(first.identity.replacementIds)).toBeTrue();
  expect(() => (first.identity.replacementIds as string[]).push("unexpected-criteria-rewrite")).toThrow();
  expect(renderBaselineNoPostPrompt()).toEqual(first);
});

test("host permit protocol changes completion treatment without changing baseline analysis", () => {
  const original = renderBaselineNoPostPrompt();
  const permitted = renderBaselineNoPostPrompt(undefined, { submissionProtocol: true });
  const marker = "## **Submission Rules**";
  expect(permitted.text.slice(0, permitted.text.indexOf(marker))).toBe(
    original.text.slice(0, original.text.indexOf(marker)),
  );
  expect(permitted.identity.sourceDigest).toBe(original.identity.sourceDigest);
  expect(permitted.identity.replacementIds).toEqual(original.identity.replacementIds);
  expect(permitted.identity.renderedPromptDigest).not.toBe(original.identity.renderedPromptDigest);
  expect(permitted.text).toContain("request_review_submission");
  expect(permitted.text).toContain('"result":{"body":"<complete original review body>"}');
  expect(permitted.text).toContain("at most two repairs share the original deadline");
  expect(permitted.text).not.toContain("omission_sweep");
});

test.each([
  [publicationResponsibility, "publication-responsibility"],
  [inspectionAuthority, "frozen-read-only-access"],
  [consolidation, "consolidated-completion-sink"],
  [submissionToken, "no-post-submission-rules"],
])("rejects missing, changed, and repeated allowlisted anchor %s", (anchor, id) => {
  const missing = BASELINE_REVIEW_PROMPT.replace(anchor, "");
  const changed = BASELINE_REVIEW_PROMPT.replace(anchor, `${anchor.slice(0, -1)}?`);
  const repeated = `${BASELINE_REVIEW_PROMPT}\n${anchor}`;
  for (const source of [missing, changed, repeated]) {
    expect(() => renderBaselineNoPostPrompt(source)).toThrow(`Baseline source anchor mismatch: ${id}`);
  }
});

test("rejects reordered anchors and off-allowlist semantic or byte drift", () => {
  const reordered = BASELINE_REVIEW_PROMPT.replace(publicationResponsibility, "").replace(
    consolidation,
    `${consolidation}\n${publicationResponsibility}`,
  );
  expect(() => renderBaselineNoPostPrompt(reordered)).toThrow("Baseline source anchor mismatch");
  for (const source of [
    BASELINE_REVIEW_PROMPT.replace("All substantive code analysis MUST", "All substantive code analysis MAY"),
    BASELINE_REVIEW_PROMPT.replace("Compare the same failure scenario", "Ignore the same failure scenario"),
    BASELINE_REVIEW_PROMPT.replace("Check the strongest plausible reason", "Skip the strongest plausible reason"),
    BASELINE_REVIEW_PROMPT.replace("DO NOT MOVE SESSION", "MOVE SESSION"),
    `${BASELINE_REVIEW_PROMPT} `,
    BASELINE_REVIEW_PROMPT.replaceAll("\n", "\r\n"),
  ]) {
    expect(() => renderBaselineNoPostPrompt(source)).toThrow("Baseline source digest mismatch");
  }
  expect(() => renderBaselineNoPostPrompt(renderBaselineNoPostPrompt().text)).toThrow(
    "Baseline source anchor mismatch",
  );
});

test("preserves every byte outside the four authority/access/completion replacements", () => {
  const text = renderBaselineNoPostPrompt().text;
  // Reverse only the four exact replacement spans. No stripping headings, criteria, or broad regex normalization.
  const renderedResponsibility = span(text, "You are responsible", "\n\n");
  const renderedAccess = span(text, "Use the host-provided read-only inspection surface", "\n\n");
  const renderedConsolidation = span(text, "8. Submit exactly one consolidated", "\n\n");
  const restored = text
    .replace(renderedResponsibility, publicationResponsibility)
    .replace(renderedAccess, inspectionAuthority)
    .replace(renderedConsolidation, consolidation)
    .replace(submission().trimEnd(), submissionToken);
  expect(restored).toBe(BASELINE_REVIEW_PROMPT);
  expect(text.startsWith("DO NOT MOVE SESSION\n")).toBeTrue();
});

test.each([
  ["## **Review Process**", "8. Submit exactly one consolidated"],
  ["Findings must be evidence-based.", "## **Review Axes**"],
  ["### **A1.", "### **A2."],
  ["### **A2.", "### **A3."],
  ["### **A3.", "### **A4."],
  ["### **A4.", "### **A5."],
  ["### **A5.", "## **Cross-Cutting Check:"],
  ["## **Cross-Cutting Check:", "## **Finding Quality Bar**"],
  ["## **Finding Quality Bar**", "## **Final Review Format**"],
])("retains the unrelated analysis span %s verbatim", (start, end) => {
  expect(span(renderBaselineNoPostPrompt().text, start, end)).toBe(span(BASELINE_REVIEW_PROMPT, start, end));
});

test("retains the complete original review format and does not add improved analysis stages", () => {
  const text = renderBaselineNoPostPrompt().text;
  expect(span(text, "## **Final Review Format**", "## **Submission Rules**")).toBe(
    span(BASELINE_REVIEW_PROMPT, "## **Final Review Format**", submissionToken),
  );
  expect(text).not.toMatch(
    /omission[_ -]sweep|candidate[_ -]verification|non[- ]originator|non[- ]discoverer|independent verifier|mandatory (?:sweep|verifier)/i,
  );
  expect(text).toContain("If a subagent fails, diagnose the failure and retry or replace it.");
  expect(text).toContain("All substantive code analysis MUST be performed by review subagents.");
  expect(text).toContain("MUST NOT substitute its own code review for missing subagent analysis.");
});

test("replaces publication instructions with only the main's full-body no-post callback", () => {
  const rules = submission();
  const text = renderBaselineNoPostPrompt().text;
  expect(rules).toContain(
    'submit_review_result exactly once with {"payload":{"body":"<complete original review body>"}}',
  );
  expect(rules).toContain("Only the native main session may submit");
  expect(rules).toContain("Preserve the full body; do not summarize, truncate, normalize, extract findings");
  expect(rules).toContain("receipt is provisional");
  expect(rules).toContain("not publication authority or proof of completion");
  expect(rules).toContain("Do not submit multiple partial results");
  expect(rules).not.toMatch(/\bgh\s+(?:api|pr)\b|--method\b|\b(?:POST|PUT|PATCH|DELETE)\b|\/pulls\/|\/issues\//);
  expect(text).not.toContain(submissionToken);
  expect(text).not.toContain(publicationResponsibility);
  expect(text).not.toContain(inspectionAuthority);
  expect(text).not.toContain(consolidation);
  expect(text.split("## **Submission Rules**")).toHaveLength(2);
});

test("requires unavailable evidence or incomplete execution to fail, not become an empty approval", () => {
  const text = renderBaselineNoPostPrompt().text;
  const rules = submission();
  expect(text).toContain(
    "complete code, required ancestors and consumers, and exact-head metadata and CI evidence, not only selected excerpts",
  );
  expect(text).toContain("do not assume the adapter exists or fabricate missing evidence");
  expect(rules).toContain(
    "frozen corpus, PR metadata, required code/history/consumer access, or exact-head CI evidence is missing, fail without submitting a completed review",
  );
  expect(rules).toContain("execution failure, not an empty approval or a completed review with a limitation");
  expect(rules).toContain(
    "An explicit frozen CI observation of no checks is evidence, not a fabricated successful check.",
  );
  expect(rules).toContain(
    "host must independently establish equivalent read-only evidence access, successful native settlement, and full-body receipt",
  );
  expect(rules).toContain("Prompt identity or a model-authored completion flag is not that proof.");
  // Completed semantic uncertainty keeps the baseline disposition; these instructions do not implement a host validator.
  expect(text).toContain("Optional observations and investigation limitations alone do not justify REQUEST_CHANGES.");
  expect(rules).toContain("Preserve completed semantic uncertainty in Limitations");
});

const originalBody = [
  "# **Verdict**",
  "",
  "CHANGES_REQUESTED",
  "",
  "## **Summary**",
  "",
  "Preserve exact wording and whitespace.  ",
  "",
  "## **Findings / Required Changes**",
  "",
  "1. **[P2] Changed consumer drops persisted state** — `src/consumer.ts:41`",
  "    - Relative to merge-base, the new await precedes the identity guard.",
  "    - Duplicate delivery after the await reads the stale record and loses the write.",
  "    - Keep the guard on this path; do not infer a redesign requirement.",
  "",
  "## **Non-blocking Observations**",
  "",
  "An optional test is not a blocker.",
  "",
  "## **CI / Verification**",
  "",
  "Exact-head CI evidence was inspected; PR code was not executed.",
  "",
  "## **Axis Coverage**",
  "",
  "|**Axis**|**Verdict**|**Coverage**|",
  "|---|---|---|",
  "|A1|APPROVED|Contract inspected|",
  "|A2|CHANGES_REQUESTED|Finding 1|",
  "|A3|APPROVED|Trust boundary inspected|",
  "|A4|APPROVED|CI inspected|",
  "|A5|CHANGES_REQUESTED|Finding 1 consumer|",
  "",
  "## **Limitations**",
  "",
  "A completed semantic uncertainty stays unresolved; it is not a new finding.",
  "",
].join("\r\n");

test("preserves a full callback body beyond diagnostic caps without normalization or finding extraction", () => {
  const body = `${originalBody}${"Concrete static evidence — α → β.  \r\n".repeat(2_048)}\r\n`;
  const payload = JSON.parse(JSON.stringify({ body }));
  const preserved = readBaselineNoPostBody(payload);
  expect(Buffer.byteLength(body)).toBeGreaterThan(16_384);
  expect(preserved).toBe(body);
  expect(Buffer.from(preserved).equals(Buffer.from(body))).toBeTrue();
  expect(sha256Hex(preserved)).toBe(sha256Hex(body));
  expect(payload).toEqual({ body });
});

test("retains approval and completed limitations without inventing findings or a second verdict", () => {
  const body =
    "  # **Verdict**\n\nAPPROVED\n\n## **Findings / Required Changes**\n\nNo blocking or actionable findings.\n\n## **Limitations**\n\nStatic reasoning leaves a non-blocking uncertainty.\n";
  expect(readBaselineNoPostBody({ body })).toBe(body);
  // This shape-only result is a string, never a publication/completion authority or parity assertion.
  expect(typeof readBaselineNoPostBody({ body })).toBe("string");
});

test.each(
  [
    null,
    undefined,
    "APPROVED",
    [],
    {},
    { verdict: "APPROVED", findings: [] },
    { payload: { body: originalBody } },
    { body: null },
    { body: 0 },
    { body: [] },
    { body: "" },
    { body: " \n\r\t " },
    { body: originalBody, verdict: "APPROVED" },
    { body: originalBody, completed: true },
    { body: originalBody, noPost: true },
    { body: originalBody, corpusComplete: true, ciComplete: true, settled: true },
  ].map((payload) => [payload] as const),
)("rejects missing bodies, legacy verdict/findings, and model-authored eligibility claims %j", (payload) => {
  expect(() => readBaselineNoPostBody(payload)).toThrow();
});

test("does not call a body accessor, accept inherited data, or silently drop hidden extra fields", () => {
  let reads = 0;
  const accessor = Object.defineProperty({}, "body", {
    get: () => {
      reads += 1;
      return originalBody;
    },
    enumerable: true,
  });
  const hidden = Object.defineProperty({ body: originalBody }, "complete", { value: true });
  for (const payload of [
    accessor,
    Object.create({ body: originalBody }),
    hidden,
    { body: originalBody, [Symbol("publication-authority")]: true },
    Object.assign(new Date(0), { body: originalBody }),
  ]) {
    expect(() => readBaselineNoPostBody(payload)).toThrow();
  }
  expect(reads).toBe(0);
  expect(readBaselineNoPostBody(Object.assign(Object.create(null), { body: originalBody }))).toBe(originalBody);
});
