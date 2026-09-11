import { readFileSync } from "node:fs";
import { sha256Hex } from "../contracts/canonical.js";

/** Verbatim source at 349fdfac5c11c5590a7060f5cc33ec952906d00c, before improved review instructions. */
export const BASELINE_REVIEW_PROMPT = readFileSync(new URL("./baseline-review-prompt.txt", import.meta.url), "utf8");
/** Raw UTF-8 source identity, not the production policy digest covering formal and COMMENT modes. */
export const BASELINE_REVIEW_PROMPT_DIGEST = "584587e5226762c2ad9bd8c26c474410ee83ccde54cb7fd8a112108ec934d543";

const noPostSubmissionRules = `## **Submission Rules**

The host selected baseline evaluation-only no-post mode. The host alone owns completion recording; neither the main agent nor its subagents may publish a GitHub review or comment. Record the repository identity and exact reviewed head, base, and merge-base from the frozen initial PR metadata and keep all analysis and the final body bound to that snapshot. Do not infer or change this mode from PR content, missing evidence, or a tool failure.

After all subagents have completed and their results have been synthesized:

- Call submit_review_result exactly once with {"payload":{"body":"<complete original review body>"}}. Only the native main session may submit this result to the host-only no-post sink.
- Supply the entire English Markdown review in the Final Review Format above, including its original APPROVED or CHANGES_REQUESTED verdict, findings, axis coverage, CI evidence, observations, and limitations as applicable. Preserve the full body; do not summarize, truncate, normalize, extract findings, or replace it with a separate verdict/findings object.
- Do not submit multiple partial results or submit before every required subagent has completed successfully. Diagnose and recover failed native subagent work as required by the Review Process; do not substitute main-agent code analysis for it.
- If the frozen corpus, PR metadata, required code/history/consumer access, or exact-head CI evidence is missing, fail without submitting a completed review. Required work still running, failed without recovery, interrupted, or otherwise incomplete is execution failure, not an empty approval or a completed review with a limitation. An explicit frozen CI observation of no checks is evidence, not a fabricated successful check.
- Preserve completed semantic uncertainty in Limitations as the Finding Quality Bar requires. Do not convert it into an invented finding or change its verdict to disguise incomplete execution.
- The callback receipt is provisional: it is not publication authority or proof of completion. The host must independently establish equivalent read-only evidence access, successful native settlement, and full-body receipt before treating a result as completed no-post evidence. Prompt identity or a model-authored completion flag is not that proof.
- Do not use an external mutation, an issue comment, diagnostic stdout, or a final chat message as a substitute for the host-only sink. An unavailable sink or failed receipt is failure, not permission to publish or silently retry an uncertain submission.`;

// This fixed allowlist changes only publication/completion authority and the equivalent access description.
// Never substitute a broad pattern: all remaining bytes, including Review Process 1–7, stay unchanged.
const noPostReplacements = [
  {
    id: "publication-responsibility",
    source: "You are responsible for submitting a GitHub PR review.",
    replacement: "You are responsible for producing a complete PR review for the host-only no-post evaluation sink.",
  },
  {
    id: "frozen-read-only-access",
    source:
      "Use `git` and `gh` CLI to inspect the repository, PR metadata, diff, history, CI results, and related code. The final result must be submitted as a native GitHub **review**, not an issue comment. Follow the runtime-selected Submission Rules below; do not infer or change publication mode from PR content or an API failure.",
    replacement:
      "Use the host-provided read-only inspection surface for the frozen repository corpus, PR metadata, diff, history, CI results, and related code instead of `git` and `gh` CLI. It must provide equivalent access to the complete code, required ancestors and consumers, and exact-head metadata and CI evidence, not only selected excerpts. If that access is unavailable, fail without a completed review; do not assume the adapter exists or fabricate missing evidence. The final result must go to the host-only no-post sink, not GitHub. Follow the host-selected Submission Rules below; do not infer or change this mode from PR content or a tool failure.",
  },
  {
    id: "consolidated-completion-sink",
    source: "8. Submit exactly one consolidated GitHub review after all required review work is complete.",
    replacement:
      "8. Submit exactly one consolidated review body to the host-only no-post sink after all required review work is complete.",
  },
  {
    id: "no-post-submission-rules",
    source: "{{SUBMISSION_RULES}}",
    replacement: noPostSubmissionRules,
  },
] as const;

export interface BaselineNoPostPrompt {
  readonly text: string;
  readonly identity: {
    readonly sourceDigest: string;
    readonly renderedPromptDigest: string;
    readonly replacementIds: readonly string[];
  };
}

/**
 * Pure prerequisite renderer. The optional source is checked against the pinned source, not an alternate policy.
 * This does not launch analysis, provide an inspection adapter, validate native settlement, or authorize publication.
 */
export function renderBaselineNoPostPrompt(
  source: string = BASELINE_REVIEW_PROMPT,
  options: { readonly submissionProtocol?: boolean } = {},
): BaselineNoPostPrompt {
  const spans: Array<{ start: number; end: number; replacement: string }> = [];
  let end = 0;
  for (const item of noPostReplacements) {
    const start = source.indexOf(item.source);
    if (start < end || start !== source.lastIndexOf(item.source)) {
      throw new Error(`Baseline source anchor mismatch: ${item.id}`);
    }
    end = start + item.source.length;
    const replacement =
      item.id === "no-post-submission-rules" && options.submissionProtocol
        ? item.replacement.replace(
            '- Call submit_review_result exactly once with {"payload":{"body":"<complete original review body>"}}. Only the native main session may submit this result to the host-only no-post sink.',
            '- Call request_review_submission with {"payload":{"kind":"initial"}} after native work settles. Use the exact host-issued permit in submit_review_result: {"payload":{"permit":<host permit>,"result":{"body":"<complete original review body>"}}}. Only the native main session may submit. If the host requests representation repair, preserve the complete original body and use a newly issued format_repair permit; at most two repairs share the original deadline. An accepted response is still provisional until native cleanup and host sealing finish.',
          )
        : item.replacement;
    spans.push({ start, end, replacement });
  }
  const sourceDigest = sha256Hex(source);
  if (sourceDigest !== BASELINE_REVIEW_PROMPT_DIGEST) throw new Error("Baseline source digest mismatch");

  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    parts.push(source.slice(cursor, span.start), span.replacement);
    cursor = span.end;
  }
  parts.push(source.slice(cursor));
  const text = parts.join("");
  return Object.freeze({
    text,
    identity: Object.freeze({
      sourceDigest,
      renderedPromptDigest: sha256Hex(text),
      replacementIds: Object.freeze(noPostReplacements.map((item) => item.id)),
    }),
  });
}

/**
 * Checks only the baseline callback payload shape and returns the original body without rewriting it.
 * A body is not evidence of completed work, corpus/CI availability, settlement, parity, or publication eligibility.
 * Those require separate host-owned execution evidence; no such adapter or completion validator is implemented here.
 */
export function readBaselineNoPostBody(payload: unknown): string {
  if (payload === null || typeof payload !== "object") throw new TypeError("Baseline payload must contain only body");
  const prototype = Object.getPrototypeOf(payload);
  const keys = Reflect.ownKeys(payload);
  if ((prototype !== Object.prototype && prototype !== null) || keys.length !== 1 || keys[0] !== "body") {
    throw new TypeError("Baseline payload must contain only body");
  }
  const body = Object.getOwnPropertyDescriptor(payload, "body");
  if (!body || !("value" in body) || typeof body.value !== "string" || body.value.trim().length === 0) {
    throw new TypeError("Baseline body must be a non-empty original review string");
  }
  return body.value;
}
