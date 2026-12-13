import { expect, test } from "bun:test";
import {
  parseReviewSourceIdentity,
  type ReviewSourceIdentity,
  readReviewSourceIdentity,
  reviewSourceIdentityFromPullRequest,
} from "../src/runtime/review-source-identity.js";

const expected = {
  host: "github.com",
  owner: "acme",
  name: "widget",
  pullRequestNumber: 42,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
};
const identity: ReviewSourceIdentity = { ...expected, repositoryNodeId: "R_kgDOExample" };

function pullRequest() {
  return {
    number: 42,
    state: "open",
    head: { sha: expected.headSha, repo: { full_name: "someone/fork" } },
    base: { sha: expected.baseSha, repo: { full_name: "Acme/Widget", node_id: identity.repositoryNodeId } },
  };
}

test("validates an exact canonical identity without rewriting", () => {
  expect(parseReviewSourceIdentity(identity, "github.com")).toEqual(identity);
  const ghes = { ...identity, host: "github.example.com:8443", headSha: "a".repeat(64) };
  expect(parseReviewSourceIdentity(ghes, ghes.host)).toEqual(ghes);
});

test.each([
  [{ ...identity, host: "api.github.com" }, "github.com"],
  [{ ...identity, host: "GITHUB.COM" }, "github.com"],
  [{ ...identity, host: "https://github.com" }, "github.com"],
  [{ ...identity, host: "user:secret@github.com" }, "github.com"],
  [{ ...identity, host: " github.com" }, "github.com"],
  [identity, ""],
  [identity, "https://github.com"],
  [identity, "github.example.com"],
  [{ ...identity, owner: "Acme" }, "github.com"],
  [{ ...identity, name: "Widget" }, "github.com"],
  [{ ...identity, name: "widget.git" }, "github.com"],
  [{ ...identity, name: "../widget" }, "github.com"],
  [{ ...identity, repositoryNodeId: "" }, "github.com"],
  [{ ...identity, repositoryNodeId: "unsafe\n" }, "github.com"],
  [{ ...identity, repositoryNodeId: "secret/other" }, "github.com"],
  [{ ...identity, pullRequestNumber: 0 }, "github.com"],
  [{ ...identity, pullRequestNumber: Number.MAX_SAFE_INTEGER + 1 }, "github.com"],
  [{ ...identity, headSha: "A".repeat(40) }, "github.com"],
  [{ ...identity, baseSha: "b".repeat(39) }, "github.com"],
  [{ ...identity, extra: true }, "github.com"],
  [{ ...identity, host: undefined }, "github.com"],
  [null, "github.com"],
] as const)("rejects malformed or untrusted identity %#", (value, host) => {
  expect(() => parseReviewSourceIdentity(value, host)).toThrow();
});

test("extracts the base repository identity from an open fork PR, ignoring unrelated fields", () => {
  expect(
    reviewSourceIdentityFromPullRequest(expected, {
      ...pullRequest(),
      user: { login: "author", id: "not an account number" },
      html_url: "https://evil.invalid/secret",
    }),
  ).toEqual(identity);
});

test.each([
  { ...pullRequest(), number: 43 },
  { ...pullRequest(), state: "closed" },
  { ...pullRequest(), head: { sha: "c".repeat(40) } },
  { ...pullRequest(), base: { ...pullRequest().base, sha: "c".repeat(40) } },
  { ...pullRequest(), base: { ...pullRequest().base, repo: null } },
  { ...pullRequest(), base: { ...pullRequest().base, repo: { full_name: "acme/renamed", node_id: "R_123" } } },
  { ...pullRequest(), base: { ...pullRequest().base, repo: { full_name: "other/widget", node_id: "R_123" } } },
  { ...pullRequest(), base: { ...pullRequest().base, repo: { full_name: "acme/widget", node_id: "" } } },
  { ...pullRequest(), head: null },
  null,
  [[]],
])("rejects deleted, renamed, drifted or malformed PR metadata %#", (response) => {
  expect(() => reviewSourceIdentityFromPullRequest(expected, response)).toThrow();
});

test("performs one minimal authenticated REST GET and ignores duplicate author fields", async () => {
  const response = JSON.stringify(pullRequest()).replace(/}$/, ',"user":{"id":1},"user":{"id":2}}');
  const calls: string[][] = [];
  const gateway = {
    run: async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: response, stderr: "" };
    },
  };
  expect(await readReviewSourceIdentity(gateway, expected)).toEqual(identity);
  expect(calls).toEqual([["api", "repos/acme/widget/pulls/42", "--method", "GET", "--hostname", "github.com"]]);
  const ghes = { ...expected, host: "github.example.com" };
  expect(await readReviewSourceIdentity(gateway, ghes)).toEqual({ ...identity, host: ghes.host });
  expect(calls[1]?.slice(-2)).toEqual(["--hostname", ghes.host]);
});

test("rejects invalid expected inputs before invoking the gateway", async () => {
  let called = false;
  const gateway = {
    run: async () => {
      called = true;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
  await expect(readReviewSourceIdentity(gateway, { ...expected, name: "../secret" })).rejects.toThrow();
  expect(called).toBe(false);
});

test("does not expose command errors, response bodies or malformed JSON", async () => {
  const secret = "private-response-secret";
  for (const run of [
    async () => {
      throw new Error(secret);
    },
    async () => ({ exitCode: 1, stdout: secret, stderr: secret }),
    async () => ({ exitCode: 0, stdout: secret, stderr: secret }),
    async () => ({ exitCode: 0, stdout: JSON.stringify({ ...pullRequest(), state: secret }), stderr: "" }),
  ]) {
    try {
      await readReviewSourceIdentity({ run }, expected);
      throw new Error("Expected rejection");
    } catch (error) {
      expect(String(error)).not.toContain(secret);
      expect(String(error)).not.toContain("Expected rejection");
    }
  }
});
