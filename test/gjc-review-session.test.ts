import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { PullRequestReview } from "../src/github-user/gh-gateway.js";
import { getPullRequestReviews } from "../src/github-user/gh-gateway-pr.js";
import type { CommandRequest } from "../src/github-user/types.js";
import {
  commentReviewMarker,
  GJC_REVIEW_PROMPT,
  GJC_REVIEW_PROMPT_DIGEST,
  type GjcReviewSessionInput,
  gjcReviewPolicyBinding,
  gjcReviewPolicyDigest,
  isCommentReviewCompletion,
  runGjcReviewSession,
} from "../src/runtime/gjc-review-session.js";

async function capture(commentReview?: GjcReviewSessionInput["commentReview"]): Promise<CommandRequest> {
  let request: CommandRequest | undefined;
  await runGjcReviewSession({
    runner: async (candidate) => {
      request = candidate;
      return { exitCode: 0, stdout: "done", stderr: "" };
    },
    cwd: "/reviews/acme-widget-pr7",
    agentDir: "/var/lib/parang/gjc-agent",
    preset: "all-astra",
    pullRequestUrl: "https://github.com/acme/widget/pull/7",
    githubToken: "secret",
    githubHost: "github.com",
    environment: { PATH: "/usr/bin", PARANG_DASHBOARD_PASSWORD: "must-not-leak" },
    command: "gjc",
    ...(commentReview === undefined ? {} : { commentReview }),
  });
  return request!;
}

function promptOf(request: CommandRequest): string {
  return request.args.at(-1)!.split("\n").slice(1).join("\n");
}

test("binds common instructions and every rendered submission mode into policy", async () => {
  const headSha = "0".repeat(40);
  const formal = promptOf(await capture());
  const self = promptOf(await capture({ headSha, reason: "self_authored" }));
  const unrequested = promptOf(await capture({ headSha, reason: "not_requested" }));
  expect(GJC_REVIEW_PROMPT.split("{{SUBMISSION_RULES}}")).toHaveLength(2);
  expect(GJC_REVIEW_PROMPT.startsWith("DO NOT MOVE SESSION\n")).toBeTrue();
  expect(GJC_REVIEW_PROMPT_DIGEST).toBe(
    sha256Hex(canonicalizeJson({ formal, comment: { self_authored: self, not_requested: unrequested } })),
  );
  expect(GJC_REVIEW_PROMPT_DIGEST).not.toBe(sha256Hex(GJC_REVIEW_PROMPT));
  expect(gjcReviewPolicyDigest()).toBe(sha256Hex(canonicalizeJson(gjcReviewPolicyBinding())));
  expect(
    sha256Hex(canonicalizeJson({ formal, comment: { self_authored: self, not_requested: `${unrequested}changed` } })),
  ).not.toBe(GJC_REVIEW_PROMPT_DIGEST);
});

test("runs one URL-newline turn with only formal submission rules for requested reviews", async () => {
  const request = await capture();
  expect(request.args.slice(0, 5)).toEqual(["--print", "--no-session", "--no-title", "--mpreset", "all-astra"]);
  expect(request.args.at(-1)!.startsWith("https://github.com/acme/widget/pull/7\nDO NOT MOVE SESSION\n")).toBeTrue();
  const prompt = promptOf(request);
  expect(prompt).toContain("runtime selected formal review mode");
  expect(prompt).toContain("Use **REQUEST_CHANGES**");
  expect(prompt).toContain("Use **APPROVE**");
  expect(prompt).toContain("current requested_reviewers contains the authenticated viewer");
  expect(prompt).not.toContain("runtime selected comment-only");
  expect(prompt).not.toContain("event=COMMENT");
  expect(prompt).not.toContain("{{SUBMISSION_RULES}}");
  expect(prompt.split("## **Submission Rules**")).toHaveLength(2);
  expect(request.env).toEqual({
    PATH: "/usr/bin",
    GJC_CODING_AGENT_DIR: "/var/lib/parang/gjc-agent",
    GH_HOST: "github.com",
    GH_TOKEN: "secret",
    GITHUB_TOKEN: "secret",
  });
  expect(request.timeoutMs).toBeNull();
  expect(request.truncateOutput).toBeTrue();
});

const head = "a".repeat(40);
const review: PullRequestReview = {
  id: 17,
  state: "COMMENTED",
  commitId: head,
  login: "reviewer",
  submittedAt: "2026-09-06T08:00:00Z",
  body: `# Verdict\nAPPROVED\n${commentReviewMarker(head)}`,
};

test.each([
  "self_authored",
  "not_requested",
] as const)("selects one COMMENT-only submission section for %s", async (reason) => {
  const prompt = promptOf(await capture({ headSha: head, reason }));
  expect(prompt).toContain(`reason: ${reason}`);
  expect(prompt).toContain(`event=COMMENT and commit_id=${head}`);
  expect(prompt).toContain(commentReviewMarker(head));
  expect(prompt).toContain("Do not submit APPROVE or REQUEST_CHANGES events");
  expect(prompt).toContain("verdict textually");
  expect(prompt).toContain("Never post an issue comment");
  expect(prompt).toContain("Do not blindly fall back");
  expect(prompt).not.toContain("Use **APPROVE**");
  expect(prompt).not.toContain("Use **REQUEST_CHANGES**");
  expect(prompt).not.toContain("runtime selected formal review mode");
  expect(prompt).not.toContain("{{SUBMISSION_RULES}}");
  expect(prompt.split("## **Submission Rules**")).toHaveLength(2);
  expect(prompt.split("## **Review Process**")[1]!.split("## **Submission Rules**")[0]).toBe(
    GJC_REVIEW_PROMPT.split("## **Review Process**")[1]!.split("{{SUBMISSION_RULES}}")[0],
  );
});

test.each([
  "",
  "a".repeat(39),
  "a".repeat(41),
  "a".repeat(64),
  "A".repeat(40),
  "g".repeat(40),
  `${head}\n`,
])("rejects invalid bound head %j before launch", async (headSha) => {
  expect(() => commentReviewMarker(headSha)).toThrow("lowercase 40-character");
  await expect(capture({ headSha, reason: "not_requested" })).rejects.toThrow("lowercase 40-character");
});

test("recognizes authenticated COMMENT evidence independently of textual verdict", () => {
  expect(isCommentReviewCompletion(review)).toBeTrue();
  expect(isCommentReviewCompletion({ ...review, body: `CHANGES_REQUESTED\n${commentReviewMarker(head)}` })).toBeTrue();
  const { body: _body, ...withoutBody } = review;
  expect(isCommentReviewCompletion(withoutBody)).toBeFalse();
});

test.each([
  { state: "APPROVED" },
  { state: "CHANGES_REQUESTED" },
  { state: "PENDING" },
  { state: "DISMISSED" },
  { state: "commented" },
  { commitId: "b".repeat(40) },
  { commitId: "A".repeat(40) },
  { commitId: `${head}\n` },
  { commitId: "a".repeat(64) },
  { submittedAt: "" },
  { submittedAt: "not-a-date" },
  { body: "APPROVED without marker" },
  { body: `<!-- parang:gjc-comment-review:${"b".repeat(40)} -->` },
  { body: `<!-- parang:gjc-comment-review:${"A".repeat(40)} -->` },
  { body: `<!-- parang:gjc-comment-review:${head}-->` },
  { body: `<!-- parang:gjc-comment-review:${head}a -->` },
  { body: `${commentReviewMarker(head)}\n${commentReviewMarker(head)}` },
  { body: `${commentReviewMarker(head)}\n${commentReviewMarker("b".repeat(40))}` },
  { body: `<!-- parang:gjc-self-review:${head} -->` },
])("rejects unqualified COMMENT completion %j", (change) => {
  expect(isCommentReviewCompletion({ ...review, ...change })).toBeFalse();
});

test("gateway preserves string review bodies and ignores missing or non-string bodies", async () => {
  const bodies = [review.body, undefined, null, 42, { marker: review.body }];
  const reviews = await getPullRequestReviews(
    async () => ({
      exitCode: 0,
      stdout: JSON.stringify([
        bodies.map((body, index) => ({
          id: index + 1,
          state: "COMMENTED",
          commit_id: head,
          user: { login: "reviewer" },
          submitted_at: review.submittedAt,
          body,
        })),
      ]),
      stderr: "",
    }),
    { owner: "acme", repo: "widget", number: 7 },
  );
  expect(reviews.map(isCommentReviewCompletion)).toEqual([true, false, false, false, false]);
  for (const value of reviews.slice(1)) expect("body" in value).toBeFalse();
});

test("gateway excludes pending drafts without losing submitted review evidence across pages", async () => {
  const entry = {
    id: 1,
    state: "PENDING",
    commit_id: head,
    user: { login: "reviewer" },
    submitted_at: null,
  };
  const reviews = await getPullRequestReviews(
    async () => ({
      exitCode: 0,
      stdout: JSON.stringify([
        [entry],
        [{ ...entry, id: 2, state: "COMMENTED", submitted_at: review.submittedAt, body: review.body }],
      ]),
      stderr: "",
    }),
    { owner: "acme", repo: "widget", number: 7 },
  );
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toMatchObject({ id: 2, state: "COMMENTED", submittedAt: review.submittedAt });
  expect(isCommentReviewCompletion(reviews[0]!)).toBeTrue();
});

test("gateway pending-only history is not a formal verdict", async () => {
  expect(
    await getPullRequestReviews(
      async () => ({
        exitCode: 0,
        stdout: JSON.stringify([[{ id: 1, state: "PENDING", submitted_at: null }]]),
        stderr: "",
      }),
      { owner: "acme", repo: "widget", number: 7 },
    ),
  ).toEqual([]);
});

test.each([
  "COMMENTED",
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
])("gateway rejects missing submitted time for %s", async (state) => {
  await expect(
    getPullRequestReviews(
      async () => ({
        exitCode: 0,
        stdout: JSON.stringify([[{ id: 1, state, commit_id: head, user: { login: "reviewer" }, submitted_at: null }]]),
        stderr: "",
      }),
      { owner: "acme", repo: "widget", number: 7 },
    ),
  ).rejects.toThrow("gh JSON field submitted_at must be a string");
});

test("propagates unsuccessful GJC execution", async () => {
  await expect(
    runGjcReviewSession({
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "failed" }),
      cwd: "/reviews",
      agentDir: "/gjc-agent",
      preset: "all-astra",
      pullRequestUrl: "https://github.com/acme/widget/pull/7",
      githubToken: "token",
      githubHost: "github.com",
      environment: {},
    }),
  ).rejects.toThrow("GJC review session exited with code 1");
});
