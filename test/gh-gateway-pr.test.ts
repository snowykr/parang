import { expect, test } from "bun:test";
import { canonicalGitHubHost, createGhGateway } from "../src/github-user/gh-gateway.js";
import { getPullRequest, getPullRequestRestChecks, listOpenPullRequests } from "../src/github-user/gh-gateway-pr.js";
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

test("PR observation accepts managed reviewers and repository names without changing argv boundaries", async () => {
  const calls: string[][] = [];
  const result = await getPullRequest(
    async (args) => {
      calls.push([...args]);
      expect(args).toEqual([
        "pr",
        "view",
        "42",
        "--repo",
        "octo_admin/widget_core",
        "--json",
        "number,author,reviewRequests,headRefOid,baseRefOid,baseRefName,title,body,state,isDraft,mergeable",
      ]);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ...JSON.parse(pullRequestResponse()),
          author: { login: "octo_admin" },
          reviewRequests: [
            { __typename: "User", login: "mona-cat_octo" },
            { __typename: "User", login: "octo_admin" },
            { __typename: "Team", slug: "team" },
          ],
        }),
        stderr: "",
      };
    },
    { owner: "octo_admin", repo: "widget_core", number: 42 },
  );
  expect(calls).toHaveLength(1);
  expect(result.authorLogin).toBe("octo_admin");
  expect(result.requestedReviewers).toEqual(["mona-cat_octo", "octo_admin"]);
});

test.each([
  "",
  "-bad",
  "bad name",
  "bad/name",
  "bad\n--repo=other",
])("PR observation rejects unsafe reviewer login %p", async (login) => {
  await expect(
    getPullRequest(
      async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ...JSON.parse(pullRequestResponse()),
          reviewRequests: [{ __typename: "User", login }],
        }),
        stderr: "",
      }),
      { owner: "octo_admin", repo: "widget_core", number: 42 },
    ),
  ).rejects.toThrow("Invalid gh PR reviewRequests.login");
});

test.each([
  [{ owner: "-owner", repo: "widget", number: 42 }, "Invalid GitHub repository owner"],
  [{ owner: "owner", repo: "widget/other", number: 42 }, "Invalid GitHub repository name"],
  [{ owner: "owner", repo: "widget", number: 0 }, "Pull request number must be a positive safe integer"],
] as const)("PR observation rejects unsafe references before invoking gh", async (ref, message) => {
  let called = false;
  await expect(
    getPullRequest(async () => {
      called = true;
      throw new Error("unexpected invocation");
    }, ref),
  ).rejects.toThrow(message);
  expect(called).toBeFalse();
});

test.each([
  "http://github.com",
  "https://user@github.com",
  "https://github.com/path",
  "https://github.com?x=1",
])("GitHub host validation rejects %p", (host) => expect(() => canonicalGitHubHost(host)).toThrow());

function restPullRequest(number = 42, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    number,
    user: { login: "octo_admin" },
    head: { sha: HEAD_SHA },
    base: { sha: BASE_SHA },
    requested_reviewers: [],
    requested_teams: [],
    draft: false,
    ...overrides,
  };
}

async function listRestPullRequests(values: unknown) {
  return listOpenPullRequests(async () => ({ exitCode: 0, stdout: JSON.stringify(values), stderr: "" }), {
    owner: "acme",
    repo: "widget",
  });
}

test("open PR gateway lists unassigned, reviewer-requested and team-requested PRs with author metadata", async () => {
  const calls: string[][] = [];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    calls.push([...input.args]);
    expect(input.env.GH_TOKEN).toBe("test-token");
    return {
      exitCode: 0,
      stdout: JSON.stringify([
        restPullRequest(1),
        restPullRequest(2, { requested_reviewers: [{ login: "reviewer" }], draft: true }),
        restPullRequest(3, { requested_teams: [{ slug: "team" }] }),
      ]),
      stderr: "",
    };
  });

  await expect(gateway.listOpenPullRequests!({ owner: "acme", repo: "widget" })).resolves.toEqual([
    {
      number: 1,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      authorLogin: "octo_admin",
      requestedReviewers: [],
      draft: false,
    },
    {
      number: 2,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      authorLogin: "octo_admin",
      requestedReviewers: ["reviewer"],
      draft: true,
    },
    {
      number: 3,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      authorLogin: "octo_admin",
      requestedReviewers: [],
      draft: false,
    },
  ]);
  expect(calls).toEqual([["api", "repos/acme/widget/pulls?state=open&per_page=100&page=1", "--method", "GET"]]);
});

test.each([
  "Octo-Admin",
  "octo_admin",
  "mona-cat_octo",
])("open PR listing retains valid author login %p", async (login) => {
  const pulls = await listRestPullRequests([restPullRequest(42, { user: { login } })]);
  expect(pulls[0]?.authorLogin).toBe(login);
});

test.each([
  undefined,
  null,
  {},
  [],
  "octo_admin",
  { login: null },
  { login: 42 },
  { login: "" },
  { login: "-bad" },
  { login: "bad name" },
  { login: "bad/name" },
  { login: "bad\n--repo=other" },
  { login: "a".repeat(40) },
  { login: "dependabot[bot]" },
])("open PR listing preserves assignments with unavailable or invalid author %p without self evidence", async (user) => {
  const pulls = await listRestPullRequests([
    restPullRequest(42, { user, requested_reviewers: [{ login: "reviewer" }] }),
  ]);
  expect(pulls).toEqual([
    {
      number: 42,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      requestedReviewers: ["reviewer"],
      draft: false,
    },
  ]);
  expect(pulls[0]).not.toHaveProperty("authorLogin");
});

test("open PR listing paginates beyond 200 unassigned PRs without dropping entries", async () => {
  const calls: string[] = [];
  const pulls = await listOpenPullRequests(
    async (args) => {
      const endpoint = args[1] ?? "";
      calls.push(endpoint);
      const page = Number(endpoint.match(/&page=(\d+)$/)?.[1]);
      if (![1, 2, 3].includes(page)) throw new Error(`unexpected page: ${endpoint}`);
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          Array.from({ length: page === 3 ? 1 : 100 }, (_, index) => restPullRequest((page - 1) * 100 + index + 1)),
        ),
        stderr: "",
      };
    },
    { owner: "acme", repo: "widget" },
  );
  expect(calls).toEqual([
    "repos/acme/widget/pulls?state=open&per_page=100&page=1",
    "repos/acme/widget/pulls?state=open&per_page=100&page=2",
    "repos/acme/widget/pulls?state=open&per_page=100&page=3",
  ]);
  expect(pulls.map((pull) => pull.number)).toEqual(Array.from({ length: 201 }, (_, index) => index + 1));
  expect(pulls[200]).toMatchObject({ authorLogin: "octo_admin", requestedReviewers: [] });
});

test("open PR listing accepts the last bounded short page and fails closed on an unterminated tenth page", async () => {
  for (const lastPageLength of [99, 100]) {
    let pages = 0;
    const listing = listOpenPullRequests(
      async () => {
        pages += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify(
            Array.from({ length: pages === 10 ? lastPageLength : 100 }, (_, index) =>
              restPullRequest((pages - 1) * 100 + index + 1),
            ),
          ),
          stderr: "",
        };
      },
      { owner: "acme", repo: "widget" },
    );
    if (lastPageLength === 99) expect(await listing).toHaveLength(999);
    else await expect(listing).rejects.toThrow("pagination exceeded the supported page limit");
    expect(pages).toBe(10);
  }
});

test("open PR listing rejects an oversized page", async () => {
  await expect(
    listRestPullRequests(Array.from({ length: 101 }, (_, index) => restPullRequest(index + 1))),
  ).rejects.toThrow("page exceeds the supported page size");
});

test("open PR listing deduplicates matching exact heads without dropping request metadata", async () => {
  await expect(
    listRestPullRequests([
      restPullRequest(),
      restPullRequest(42, { requested_reviewers: [{ login: "reviewer" }], draft: true }),
    ]),
  ).resolves.toEqual([
    {
      number: 42,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      authorLogin: "octo_admin",
      requestedReviewers: ["reviewer"],
      draft: true,
    },
  ]);
});

test.each(["head", "base"])("open PR listing rejects duplicate PRs with conflicting %s SHAs", async (field) => {
  await expect(
    listRestPullRequests([restPullRequest(), restPullRequest(42, { [field]: { sha: "c".repeat(40) } })]),
  ).rejects.toThrow("Duplicate open pull request has conflicting exact SHAs");
});

test.each(["head", "base"])("open PR listing validates exact %s SHAs even without assignment", async (field) => {
  await expect(listRestPullRequests([restPullRequest(42, { [field]: { sha: "bad" } })])).rejects.toThrow();
  const pulls = await listRestPullRequests([restPullRequest(42, { [field]: { sha: "c".repeat(64) } })]);
  expect(field === "head" ? pulls[0]?.headSha : pulls[0]?.baseSha).toBe("c".repeat(64));
});

test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("open PR listing rejects invalid PR number %p", async (number) => {
  await expect(listRestPullRequests([restPullRequest(number)])).rejects.toThrow();
});

test.each([
  { requested_reviewers: {} },
  { requested_teams: {} },
  { requested_reviewers: [{ login: null }] },
])("open PR listing rejects malformed request metadata %p", async (overrides) => {
  await expect(listRestPullRequests([restPullRequest(42, overrides)])).rejects.toThrow();
});

test("open PR listing handles empty and malformed top-level responses", async () => {
  await expect(listRestPullRequests([])).resolves.toEqual([]);
  await expect(listRestPullRequests({})).rejects.toThrow("REST open pull requests JSON must be an array");
});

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
