import { expect, test } from "bun:test";
import { getPullRequestRestChecks } from "../src/github-user/gh-gateway-pr.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);

function pullRequestResponse(): string {
  return JSON.stringify({
    number: 42,
    author: { login: "author" },
    headRefOid: HEAD_SHA,
    baseRefOid: BASE_SHA,
    baseRefName: "main",
    title: "PR",
    body: "body",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
  });
}

test("REST exact-head check observation paginates more than 200 runs within its maintained bound", async () => {
  const requestedPages: number[] = [];
  let pullRequestReads = 0;
  const checks = await getPullRequestRestChecks(async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      pullRequestReads += 1;
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    }
    const endpoint = args[1];
    if (args[0] !== "api" || typeof endpoint !== "string") throw new Error(`unexpected command: ${args.join(" ")}`);
    const match = endpoint.match(new RegExp(`^repos/acme/widget/commits/${HEAD_SHA}/check-runs\\?per_page=100&page=(\\d+)$`));
    if (!match) throw new Error(`unexpected endpoint: ${endpoint}`);
    const page = Number(match[1]);
    requestedPages.push(page);
    const start = (page - 1) * 100;
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        total_count: 201,
        check_runs: Array.from({ length: Math.max(0, Math.min(100, 201 - start)) }, (_, index) => ({
          name: `check-${start + index + 1}`,
          status: "COMPLETED",
          conclusion: "SUCCESS",
          details_url: null,
          html_url: null,
          app: null,
        })),
      }),
      stderr: "",
    };
  }, { owner: "acme", repo: "widget", number: 42 }, HEAD_SHA);

  expect(requestedPages).toEqual([1, 2, 3]);
  expect(pullRequestReads).toBe(2);
  expect(checks).toHaveLength(201);
  expect(checks[0]).toMatchObject({ name: "check-1", bucket: "pass" });
  expect(checks[200]).toMatchObject({ name: "check-201", bucket: "pass" });
});
