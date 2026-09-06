import { expect, test } from "bun:test";
import { getPullRequestRestChecks } from "../src/github-user/gh-gateway-pr.js";
import { ciAuthorizationFingerprint, ciStatus } from "../src/runtime/production-command.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);

function pullRequestResponse(): string {
  return JSON.stringify({
    number: 42,
    author: { login: "author" },
    reviewRequests: [],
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
  const checks = await getPullRequestRestChecks(
    async (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        pullRequestReads += 1;
        return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
      }
      const endpoint = args[1];
      if (args[0] !== "api" || typeof endpoint !== "string") throw new Error(`unexpected command: ${args.join(" ")}`);
      const match = endpoint.match(
        new RegExp(`^repos/acme/widget/commits/${HEAD_SHA}/check-runs\\?per_page=100&page=(\\d+)$`),
      );
      if (!match) throw new Error(`unexpected endpoint: ${endpoint}`);
      const page = Number(match[1]);
      requestedPages.push(page);
      const start = (page - 1) * 100;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          total_count: 201,
          check_runs: Array.from({ length: Math.max(0, Math.min(100, 201 - start)) }, (_, index) => ({
            id: start + index + 1,
            name: `check-${start + index + 1}`,
            status: "COMPLETED",
            conclusion: "SUCCESS",
            started_at: "2026-08-31T08:00:00Z",
            details_url: null,
            html_url: null,
            app: null,
          })),
        }),
        stderr: "",
      };
    },
    { owner: "acme", repo: "widget", number: 42 },
    HEAD_SHA,
  );

  expect(requestedPages).toEqual([1, 2, 3]);
  expect(pullRequestReads).toBe(2);
  expect(checks).toHaveLength(201);
  expect(checks[0]).toMatchObject({ name: "check-1", bucket: "pass" });
  expect(checks).toContainEqual(expect.objectContaining({ name: "check-201", bucket: "pass" }));
});

async function observeRestChecks(checkRuns: readonly Record<string, unknown>[]) {
  return getPullRequestRestChecks(
    async (args) => {
      if (args[0] === "pr" && args[1] === "view") return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
      if (args[0] === "api" && args[1]?.includes("check-runs?per_page=100&page=1"))
        return {
          exitCode: 0,
          stdout: JSON.stringify({ total_count: checkRuns.length, check_runs: checkRuns }),
          stderr: "",
        };
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
    { owner: "acme", repo: "widget", number: 42 },
    HEAD_SHA,
  );
}

function restCheck(
  id: number,
  name: string,
  startedAt: string,
  status: string,
  conclusion: string | null,
): Record<string, unknown> {
  return { id, name, started_at: startedAt, status, conclusion, details_url: null, html_url: null, app: null };
}

test("REST check normalization keeps the newest occurrence by start time and ignores historical duplicates in CI authority", async () => {
  const newest = restCheck(102, "build", "2026-08-31T08:01:00Z", "COMPLETED", "SKIPPED");
  const historical = restCheck(101, "build", "2026-08-31T08:00:00Z", "COMPLETED", "CANCELLED");
  const normalized = await observeRestChecks([historical, newest]);
  const withoutHistory = await observeRestChecks([newest]);

  expect(normalized).toEqual([
    { name: "build", state: "SKIPPED", bucket: "skipping", link: null, workflow: null, running: false },
  ]);
  expect(ciStatus({ requiredCiChecks: ["build"] }, normalized)).toBe("PASSED");
  expect(normalized.filter((check) => check.bucket === "fail" || check.bucket === "FAIL")).toEqual([]);
  expect(ciAuthorizationFingerprint({ requiredCiChecks: ["build"] }, HEAD_SHA, BASE_SHA, normalized)).toBe(
    ciAuthorizationFingerprint({ requiredCiChecks: ["build"] }, HEAD_SHA, BASE_SHA, withoutHistory),
  );
});

test("REST check normalization breaks equal start-time ties with the higher numeric run ID", async () => {
  const checks = await observeRestChecks([
    restCheck(200, "unit", "2026-08-31T08:00:00Z", "COMPLETED", "FAILURE"),
    restCheck(201, "unit", "2026-08-31T08:00:00Z", "COMPLETED", "SUCCESS"),
  ]);
  expect(checks).toEqual([
    { name: "unit", state: "SUCCESS", bucket: "pass", link: null, workflow: null, running: false },
  ]);
});

test("REST queued and waiting check occurrences are active", async () => {
  const checks = await observeRestChecks([
    restCheck(301, "queued", "2026-08-31T08:00:00Z", "QUEUED", null),
    restCheck(302, "waiting", "2026-08-31T08:00:01Z", "WAITING", null),
  ]);
  expect(checks).toEqual([
    { name: "queued", state: "QUEUED", bucket: "pending", link: null, workflow: null, running: true },
    { name: "waiting", state: "WAITING", bucket: "pending", link: null, workflow: null, running: true },
  ]);
});
