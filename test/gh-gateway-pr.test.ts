import { expect, spyOn, test } from "bun:test";
import { canonicalGitHubHost, createGhGateway } from "../src/github-user/gh-gateway.js";
import {
  type CoherentPullRequestObservation,
  collectPullRequestRollup,
  getCoherentPullRequestObservation,
  getPullRequest,
  getPullRequestGraphQlChecks,
  getPullRequestRestChecks,
  listOpenPullRequests,
} from "../src/github-user/gh-gateway-pr.js";
import {
  CoherentPullRequestObservationError,
  coherentPullRequestDiagnosticOf,
  MAX_PR_BODY_BYTES,
} from "../src/github-user/pr-intent.js";
import type { CommandResult } from "../src/github-user/types.js";
import { ciAuthorizationFingerprint, evaluateCi } from "../src/runtime/production-command.js";
import type { CiRollupState } from "../src/storage/repository-types.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);

type TestCiPolicy = Readonly<{ requiredCiChecks?: readonly string[] }>;
type TestChecks = Parameters<typeof evaluateCi>[3];

function withRollupState<T extends TestChecks>(checks: T, rollupState: CiRollupState): T {
  Object.defineProperty(checks, "rollupState", {
    value: rollupState,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return checks;
}

function ciStatus(policy: TestCiPolicy, checks: TestChecks) {
  return evaluateCi(policy, HEAD_SHA, BASE_SHA, checks).status;
}

function ciProofPassed(policy: TestCiPolicy, checks: TestChecks): boolean {
  return ciStatus(policy, checks) === "PASSED";
}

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

test.each([
  ["CONFLICTING", "UNKNOWN"],
  ["UNKNOWN", "CONFLICTING"],
] as const)("coherent PR observation retains final mergeability %s → %s and stamps final authenticated read before buffering", async (beforeMergeable, afterMergeable) => {
  const beforeReadTime = Date.parse("2026-12-03T01:00:00.000Z");
  const checkReadTime = beforeReadTime + 10_000;
  const finalReadTime = beforeReadTime + 20_000;
  const bufferedTime = beforeReadTime + 90_000;
  let now = beforeReadTime;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const calls: string[] = [];
    let reads = 0;
    const checks = [
      { name: "same-name", state: "FAILURE", bucket: "fail", link: null, workflow: "CI", running: false },
      { name: "same-name", state: "SUCCESS", bucket: "pass", link: null, workflow: "CI", running: false },
    ];
    const originalIterator = checks[Symbol.iterator].bind(checks);
    Object.defineProperty(checks, Symbol.iterator, {
      value: () => {
        calls.push("buffer-checks");
        now = bufferedTime;
        return originalIterator();
      },
    });
    withRollupState(checks, "FAILURE");
    const observation = await getCoherentPullRequestObservation(
      async (args) => {
        expect(args).toEqual([
          "pr",
          "view",
          "42",
          "--repo",
          "acme/widget",
          "--json",
          "number,author,reviewRequests,headRefOid,baseRefOid,baseRefName,title,body,state,isDraft,mergeable",
        ]);
        reads += 1;
        calls.push(reads === 1 ? "before" : "after");
        now = reads === 1 ? beforeReadTime : finalReadTime;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ...JSON.parse(pullRequestResponse()),
            mergeable: reads === 1 ? beforeMergeable : afterMergeable,
          }),
          stderr: "",
        };
      },
      { owner: "acme", repo: "widget", number: 42 },
      HEAD_SHA,
      async (pr, expectedHeadSha) => {
        expect(pr).toEqual({ owner: "acme", repo: "widget", number: 42 });
        expect(expectedHeadSha).toBe(HEAD_SHA);
        calls.push("checks");
        now = checkReadTime;
        return checks;
      },
    );
    expect(reads).toBe(2);
    expect(calls).toEqual(["before", "checks", "after", "buffer-checks"]);
    expect(observation.pullRequest.mergeable).toBe(afterMergeable);
    expect(observation.mergeabilityObservedAt).toBe(new Date(finalReadTime).toISOString());
    expect(observation.mergeabilityObservedAt).not.toBe(new Date(bufferedTime).toISOString());
    expect(observation.checks).toEqual(checks);
    expect(observation.checks.rollupState).toBe("FAILURE");
    expect(Object.keys(observation.checks)).toEqual(observation.checks.map((_check, index) => String(index)));
    expect(observation.checks[0]).toBe(checks[0]);
    expect(observation.checks[1]).toBe(checks[1]);
    expect(observation.pullRequest.title).toBe("PR");
    expect(observation.pullRequest.body).toBe("body");
    expect(ciStatus({ requiredCiChecks: [] }, observation.checks)).toBe("FAILED");
    expect(ciProofPassed({ requiredCiChecks: [] }, observation.checks)).toBeFalse();
    expect(ciAuthorizationFingerprint({ requiredCiChecks: [] }, HEAD_SHA, BASE_SHA, observation.checks)).toBe(
      ciAuthorizationFingerprint({ requiredCiChecks: [] }, HEAD_SHA, BASE_SHA, checks),
    );
  } finally {
    clock.mockRestore();
  }
});

// A description change carries the base both reads reported, so a display row can still
// be checked against it; the other kinds carry none.
test.each([
  ["headRefOid", "c".repeat(40), "head_drift", undefined],
  ["baseRefOid", "c".repeat(40), "base_drift", undefined],
  ["title", "Changed PR title", "description_drift", BASE_SHA],
  ["body", "Changed PR body", "description_drift", BASE_SHA],
  // A body edited past the observation limit no longer projects: a change all the same.
  ["body", "x".repeat(MAX_PR_BODY_BYTES + 1), "description_drift", BASE_SHA],
  ["state", "CLOSED", "state_drift", undefined],
  ["isDraft", true, "draft_drift", undefined],
] as const)("mergeability transitions do not bypass coherent %s guard", async (field, value, code, baseSha) => {
  let reads = 0;
  let checkReads = 0;
  await expect(
    getCoherentPullRequestObservation(
      async () => {
        reads += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ...JSON.parse(pullRequestResponse()),
            mergeable: reads === 1 ? "CONFLICTING" : "UNKNOWN",
            ...(reads === 2 ? { [field]: value } : {}),
          }),
          stderr: "",
        };
      },
      { owner: "acme", repo: "widget", number: 42 },
      HEAD_SHA,
      async () => {
        checkReads += 1;
        return [];
      },
    ),
  ).rejects.toMatchObject({ kind: code, diagnosticCode: code, baseSha });
  expect(reads).toBe(2);
  expect(checkReads).toBe(1);
});

const DIAGNOSTIC_SHA_PREFIX_LENGTH = 12;
const SECRET_PR_TITLE = "SECRET_PR_TITLE_MARKER";
const SECRET_PR_BODY = "SECRET_PR_BODY_MARKER";
const coherentDiagnosticKeys = new Set([
  "pullRequestNumber",
  "phase",
  "reason",
  "expectedHeadPrefix",
  "observedHeadPrefix",
  "correlationKey",
]);

function coherentDiagnostic(error: unknown): Record<string, unknown> {
  expect(error).toBeInstanceOf(CoherentPullRequestObservationError);
  const diagnostic = (error as { diagnostic?: unknown }).diagnostic;
  expect(diagnostic).toBeDefined();
  expect(typeof diagnostic).toBe("object");
  const record = diagnostic as Record<string, unknown>;
  for (const key of Object.keys(record)) expect(coherentDiagnosticKeys.has(key)).toBeTrue();
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(128);
  }
  if (record.correlationKey !== undefined) expect(record.correlationKey).toMatch(/^[A-Za-z0-9:._-]{1,64}$/);
  const serialized = JSON.stringify(record);
  expect(serialized).not.toContain(SECRET_PR_TITLE);
  expect(serialized).not.toContain(SECRET_PR_BODY);
  expect(serialized).not.toContain(HEAD_SHA);
  expect(serialized).not.toContain(BASE_SHA);
  return record;
}

test("coherent PR observation reports bounded before-read head mismatch diagnostics", async () => {
  const observed = "c".repeat(40);
  let reads = 0;
  let checks = 0;
  const error = await getCoherentPullRequestObservation(
    async () => {
      reads += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ...JSON.parse(pullRequestResponse()),
          headRefOid: observed,
          title: SECRET_PR_TITLE,
          body: SECRET_PR_BODY,
        }),
        stderr: "",
      };
    },
    { owner: "acme", repo: "widget", number: 42 },
    HEAD_SHA,
    async () => {
      checks += 1;
      return [];
    },
  ).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toMatchObject({ kind: "expected_head_mismatch", diagnosticCode: "expected_head_mismatch" });
  expect(coherentDiagnostic(error)).toMatchObject({
    pullRequestNumber: 42,
    phase: "initial_head",
    reason: "expected_head_mismatch",
    expectedHeadPrefix: HEAD_SHA.slice(0, DIAGNOSTIC_SHA_PREFIX_LENGTH),
    observedHeadPrefix: observed.slice(0, DIAGNOSTIC_SHA_PREFIX_LENGTH),
  });
  expect(reads).toBe(1);
  expect(checks).toBe(0);
});

test("coherent PR gateway reports reread-phase head drift diagnostics", async () => {
  const observed = "c".repeat(40);
  let reads = 0;
  let checks = 0;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async ({ args }) => {
    expect(args.slice(0, 2)).toEqual(["pr", "view"]);
    reads += 1;
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        ...JSON.parse(pullRequestResponse()),
        headRefOid: reads === 1 ? HEAD_SHA : observed,
        title: SECRET_PR_TITLE,
        body: SECRET_PR_BODY,
      }),
      stderr: "",
    };
  });
  const caught = await gateway.getCoherentPullRequestObservation!(
    { owner: "acme", repo: "widget", number: 42 },
    HEAD_SHA,
    async () => {
      checks += 1;
      return [];
    },
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toMatchObject({ kind: "head_drift", diagnosticCode: "head_drift" });
  expect(coherentDiagnostic(caught)).toMatchObject({
    pullRequestNumber: 42,
    phase: "reread",
    reason: "head_drift",
    expectedHeadPrefix: HEAD_SHA.slice(0, DIAGNOSTIC_SHA_PREFIX_LENGTH),
    observedHeadPrefix: observed.slice(0, DIAGNOSTIC_SHA_PREFIX_LENGTH),
  });
  expect(reads).toBe(2);
  expect(checks).toBe(1);
});

test("coherent PR observation omits an unvalidated observed SHA prefix", async () => {
  const error = await getCoherentPullRequestObservation(
    async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ...JSON.parse(pullRequestResponse()), headRefOid: "not-a-sha" }),
      stderr: "",
    }),
    { owner: "acme", repo: "widget", number: 42 },
    HEAD_SHA,
    async () => [],
  ).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toMatchObject({ kind: "expected_head_mismatch", diagnosticCode: "expected_head_mismatch" });
  const diagnostic = coherentDiagnostic(error);
  expect(diagnostic).toMatchObject({
    pullRequestNumber: 42,
    phase: "initial_head",
    reason: "expected_head_mismatch",
    expectedHeadPrefix: HEAD_SHA.slice(0, DIAGNOSTIC_SHA_PREFIX_LENGTH),
  });
  expect(Object.hasOwn(diagnostic, "observedHeadPrefix")).toBeFalse();
});

test("a coherent CI-only seam without mergeability timestamp remains valid CI without display freshness", async () => {
  const complete = await getCoherentPullRequestObservation(
    async () => ({ exitCode: 0, stdout: pullRequestResponse(), stderr: "" }),
    { owner: "acme", repo: "widget", number: 42 },
    HEAD_SHA,
    async () =>
      withRollupState(
        [{ name: "CI", state: "SUCCESS", bucket: "pass", link: null, workflow: "CI", running: false }],
        "SUCCESS",
      ),
  );
  const ciOnly: CoherentPullRequestObservation = {
    pullRequest: complete.pullRequest,
    checks: complete.checks,
    description: complete.description,
  };
  expect(complete.checks.rollupState).toBe("SUCCESS");
  expect(Object.hasOwn(ciOnly, "mergeabilityObservedAt")).toBeFalse();
  expect(ciStatus({ requiredCiChecks: ["CI"] }, ciOnly.checks)).toBe("PASSED");
  expect(ciProofPassed({ requiredCiChecks: ["CI"] }, ciOnly.checks)).toBeTrue();
});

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

const PR = { owner: "acme", repo: "widget", number: 42 };
const checkObservers = [getPullRequestRestChecks, getPullRequestGraphQlChecks] as const;

function result(value: unknown): CommandResult {
  return { exitCode: 0, stdout: JSON.stringify(value), stderr: "" };
}

function checkRun(id: number, name: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    __typename: "CheckRun",
    databaseId: id,
    name,
    completedAt: "2026-08-31T08:01:00Z",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    detailsUrl: null,
    checkSuite: { workflowRun: null },
    ...overrides,
  };
}

function legacyStatus(context: string, state = "SUCCESS") {
  return { __typename: "StatusContext", context, state, targetUrl: null };
}

function inferredRollupState(nodes: readonly unknown[] | null): "SUCCESS" | "FAILURE" | "PENDING" {
  if (nodes === null || nodes.length === 0) return "PENDING";
  let failed = false;
  let pending = false;
  for (const node of nodes) {
    if (node === null || typeof node !== "object") continue;
    const value = node as Record<string, unknown>;
    if (value.__typename === "CheckRun") {
      const status = typeof value.status === "string" ? value.status.toUpperCase() : "";
      const conclusion = typeof value.conclusion === "string" ? value.conclusion.toUpperCase() : "";
      if (status !== "COMPLETED") pending = true;
      else if (
        ["FAILURE", "STARTUP_FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED", "STALE"].includes(conclusion)
      )
        failed = true;
    } else if (value.__typename === "StatusContext") {
      const state = typeof value.state === "string" ? value.state.toUpperCase() : "";
      if (["FAILURE", "ERROR"].includes(state)) failed = true;
      else if (["PENDING", "EXPECTED"].includes(state)) pending = true;
    }
  }
  if (failed) return "FAILURE";
  if (pending) return "PENDING";
  return "SUCCESS";
}

function rollup(
  nodes: readonly unknown[] | null,
  hasNextPage = false,
  endCursor: string | null = null,
  overrides: Readonly<Record<string, unknown>> = {},
  state: unknown = inferredRollupState(nodes),
) {
  return {
    data: {
      repository: {
        pullRequest: {
          headRefOid: HEAD_SHA,
          baseRefOid: BASE_SHA,
          commits: {
            nodes: [
              {
                commit: {
                  id: "commit-id",
                  oid: HEAD_SHA,
                  statusCheckRollup:
                    nodes === null ? null : { state, contexts: { nodes, pageInfo: { hasNextPage, endCursor } } },
                },
              },
            ],
          },
          ...overrides,
        },
      },
    },
  };
}

function rollupPage(
  nodes: readonly unknown[],
  hasNextPage = false,
  endCursor: string | null = null,
  state: unknown = inferredRollupState(nodes),
) {
  return {
    data: {
      node: {
        oid: HEAD_SHA,
        statusCheckRollup: { state, contexts: { nodes, pageInfo: { hasNextPage, endCursor } } },
      },
    },
  };
}

function fixtureRunner(
  nodes: readonly unknown[] | null,
  extra?: (args: readonly string[]) => CommandResult | undefined,
) {
  return async (args: readonly string[]): Promise<CommandResult> => {
    const response = extra?.(args);
    if (response !== undefined) return response;
    if (args[0] === "api" && args[1] === "graphql") return result(rollup(nodes));
    if (args[0] === "pr" && args[1] === "view") return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    throw new Error(`unexpected command: ${args.join(" ")}`);
  };
}

function failedDetail(id: number, output: Readonly<Record<string, unknown>> = {}) {
  return {
    id,
    head_sha: HEAD_SHA,
    output: { title: null, summary: null, text: null, annotations_count: 0, ...output },
  };
}

test("PR checks ignore a commit-wide manual failure when the PR rollup selects the matching PR success", async () => {
  // The manual suite is present in raw commit checks but absent from the PR display.
  const rawCommitChecks = [
    checkRun(1, "build", {
      conclusion: "FAILURE",
      checkSuite: {
        app: { id: "app-id" },
        workflowRun: { event: "workflow_dispatch", workflow: { id: "workflow-ci", name: "CI" } },
      },
    }),
    checkRun(2, "build", {
      checkSuite: {
        app: { id: "app-id" },
        workflowRun: { event: "pull_request", workflow: { id: "workflow-ci", name: "CI" } },
      },
    }),
  ];
  for (const observe of checkObservers) {
    const calls: string[][] = [];
    const checks = await observe(
      fixtureRunner([rawCommitChecks[1]], (args) => {
        calls.push([...args]);
        return undefined;
      }),
      PR,
      HEAD_SHA,
    );
    expect(checks).toEqual([
      { name: "build", state: "SUCCESS", bucket: "pass", link: null, workflow: "CI", running: false },
    ]);
    expect(ciStatus({ requiredCiChecks: ["build"] }, checks)).toBe("PASSED");
    expect(calls.map((args) => args.slice(0, 2))).toEqual([
      ["api", "graphql"],
      ["pr", "view"],
    ]);
  }
});

test("manual workflows returned by the PR rollup still count and retain their workflow display names", async () => {
  const nodes = [
    checkRun(1, "build", {
      conclusion: "FAILURE",
      checkSuite: {
        app: { id: "app-id" },
        workflowRun: { event: "workflow_dispatch", workflow: { id: "workflow-ci", name: "CI" } },
      },
    }),
    checkRun(2, "build", {
      checkSuite: {
        app: { id: "app-id" },
        workflowRun: { event: "pull_request", workflow: { id: "workflow-ci", name: "CI" } },
      },
    }),
    checkRun(3, "build", {
      checkSuite: {
        app: { id: "app-id" },
        workflowRun: { event: "pull_request", workflow: { id: "workflow-other", name: "Other CI" } },
      },
    }),
  ];
  for (const observe of checkObservers) {
    const details: string[] = [];
    const checks = await observe(
      fixtureRunner(nodes, (args) => {
        if (args[1] === "repos/acme/widget/check-runs/1") {
          details.push(args[1]);
          return result(failedDetail(1));
        }
        return undefined;
      }),
      PR,
      HEAD_SHA,
    );
    expect(checks.map((check) => [check.name, check.workflow, check.bucket])).toEqual([
      ["build", "CI", "fail"],
      ["build", "CI", "pass"],
      ["build", "Other CI", "pass"],
    ]);
    expect(ciStatus({ requiredCiChecks: ["build"] }, checks)).toBe("FAILED");
    expect(details).toHaveLength(observe === getPullRequestRestChecks ? 1 : 0);
  }
});

test("both modes retain independent same-name jobs in the same App and workflow without inferring supersession", async () => {
  // Keep old-selector metadata valid: RED must demonstrate lost evidence, not a missing-field error.
  const checkSuite = {
    app: { id: "app-id" },
    workflowRun: { event: "pull_request", workflow: { id: "workflow-ci", name: "CI" } },
  };
  for (const observe of checkObservers) {
    for (const { startedAt, conclusion } of [
      { startedAt: "2026-08-31T08:00:00Z", conclusion: "SUCCESS" },
      { startedAt: "2026-08-31T08:01:00Z", conclusion: "SUCCESS" },
      { startedAt: "2026-08-31T08:01:00Z", conclusion: "SKIPPED" },
    ]) {
      const failure = checkRun(101, "build", {
        id: "job-a",
        startedAt: "2026-08-31T08:00:00Z",
        conclusion: "FAILURE",
        checkSuite,
      });
      const success = checkRun(102, "build", { id: "job-b", startedAt, conclusion, checkSuite });
      for (const nodes of [
        [failure, success],
        [success, failure],
      ]) {
        for (const paginated of [false, true]) {
          let pages = 0;
          const checks = await observe(
            fixtureRunner(nodes, (args) => {
              if (args[1] === "graphql" && paginated) {
                pages += 1;
                return result(
                  pages === 1
                    ? rollup([nodes[0]], true, "cursor", {}, "FAILURE")
                    : rollupPage([nodes[1]], false, null, "FAILURE"),
                );
              }
              return args[1] === "repos/acme/widget/check-runs/101" ? result(failedDetail(101)) : undefined;
            }),
            PR,
            HEAD_SHA,
          );
          expect(checks.map((check) => [check.name, check.workflow, check.state])).toEqual(
            nodes.map((node) => [node.name, "CI", node.conclusion]),
          );
          for (const policy of [{ requiredCiChecks: ["build"] }, { requiredCiChecks: [] }]) {
            expect(ciStatus(policy, checks)).toBe("FAILED");
            expect(ciProofPassed(policy, checks)).toBeFalse();
            expect(ciAuthorizationFingerprint(policy, HEAD_SHA, BASE_SHA, checks)).not.toBe(
              ciAuthorizationFingerprint(
                policy,
                HEAD_SHA,
                BASE_SHA,
                withRollupState(
                  checks.filter((check) => check.bucket !== "fail"),
                  "FAILURE",
                ),
              ),
            );
          }
        }
      }
    }
  }
});

test("both modes retain same-named checks from distinct Apps regardless of response order or pagination", async () => {
  const failure = checkRun(101, "build", {
    conclusion: "FAILURE",
    checkSuite: {
      app: { id: "app-a" },
      workflowRun: { event: "pull_request", workflow: { id: "workflow-ci", name: "CI" } },
    },
  });
  const success = checkRun(102, "build", {
    startedAt: "2026-08-31T08:01:00Z",
    checkSuite: {
      app: { id: "app-b" },
      workflowRun: { event: "pull_request", workflow: { id: "workflow-ci", name: "CI" } },
    },
  });
  for (const observe of checkObservers) {
    for (const nodes of [
      [failure, success],
      [success, failure],
    ]) {
      for (const paginated of [false, true]) {
        let pages = 0;
        const details: string[] = [];
        const checks = await observe(
          fixtureRunner(nodes, (args) => {
            if (args[1] === "graphql" && paginated) {
              pages += 1;
              return result(
                pages === 1
                  ? rollup([nodes[0]], true, "cursor", {}, "FAILURE")
                  : rollupPage([nodes[1]], false, null, "FAILURE"),
              );
            }
            if (args[1] === "repos/acme/widget/check-runs/101") {
              details.push(args[1]);
              return result(failedDetail(101));
            }
            return undefined;
          }),
          PR,
          HEAD_SHA,
        );
        expect(checks.map((check) => [check.name, check.workflow, check.state])).toEqual(
          nodes.map((node) => [node.name, "CI", node.conclusion]),
        );
        for (const policy of [{ requiredCiChecks: ["build"] }, { requiredCiChecks: [] }]) {
          expect(ciStatus(policy, checks)).toBe("FAILED");
          expect(ciProofPassed(policy, checks)).toBeFalse();
        }
        expect(details).toHaveLength(observe === getPullRequestRestChecks ? 1 : 0);
        expect(pages).toBe(paginated ? 2 : 0);
      }
    }
  }
});

test("both modes retain checks with colliding workflow display names across response orders and pages", async () => {
  const failure = checkRun(101, "build", {
    conclusion: "FAILURE",
    checkSuite: {
      app: { id: "app-id" },
      workflowRun: { event: "pull_request", workflow: { id: "workflow-a", name: "CI" } },
    },
  });
  const success = checkRun(102, "build", {
    startedAt: "2026-08-31T08:01:00Z",
    checkSuite: {
      app: { id: "app-id" },
      workflowRun: { event: "pull_request", workflow: { id: "workflow-b", name: "CI" } },
    },
  });
  for (const observe of checkObservers) {
    for (const nodes of [
      [failure, success],
      [success, failure],
    ]) {
      for (const paginated of [false, true]) {
        let pages = 0;
        const checks = await observe(
          fixtureRunner(nodes, (args) => {
            if (args[1] === "graphql" && paginated) {
              pages += 1;
              return result(
                pages === 1
                  ? rollup([nodes[0]], true, "cursor", {}, "FAILURE")
                  : rollupPage([nodes[1]], false, null, "FAILURE"),
              );
            }
            return args[1] === "repos/acme/widget/check-runs/101" ? result(failedDetail(101)) : undefined;
          }),
          PR,
          HEAD_SHA,
        );
        expect(checks.map((check) => [check.workflow, check.state])).toEqual(
          nodes.map((node) => ["CI", node.conclusion]),
        );
        for (const policy of [{ requiredCiChecks: ["build"] }, { requiredCiChecks: [] }]) {
          expect(ciStatus(policy, checks)).toBe("FAILED");
          expect(ciProofPassed(policy, checks)).toBeFalse();
        }
      }
    }
  }
});

test("both modes retain opposite outcomes regardless of numeric ID ordering", async () => {
  for (const observe of checkObservers) {
    for (const failureId of [101, 102]) {
      const failure = checkRun(failureId, "build", { conclusion: "FAILURE" });
      const success = checkRun(failureId === 101 ? 102 : 101, "build");
      for (const nodes of [
        [failure, success],
        [success, failure],
      ]) {
        const details: number[] = [];
        const checks = await observe(
          fixtureRunner(nodes, (args) => {
            if (args[1] === `repos/acme/widget/check-runs/${failureId}`) {
              details.push(failureId);
              return result(failedDetail(failureId));
            }
            return undefined;
          }),
          PR,
          HEAD_SHA,
        );
        expect(checks.map((check) => check.state)).toEqual(nodes.map((node) => node.conclusion));
        for (const policy of [{ requiredCiChecks: ["build"] }, { requiredCiChecks: [] }]) {
          expect(ciStatus(policy, checks)).toBe("FAILED");
          expect(ciProofPassed(policy, checks)).toBeFalse();
        }
        expect(details).toHaveLength(observe === getPullRequestRestChecks ? 1 : 0);
      }
    }
  }
});

test("both modes retain ambiguous null-start terminal checks beside dated success and each other", async () => {
  for (const observe of checkObservers) {
    for (const conclusion of ["FAILURE", "CANCELLED"]) {
      for (const successStart of ["2026-08-31T08:00:00Z", null]) {
        const terminal = checkRun(101, "build", { startedAt: null, conclusion });
        const success = checkRun(102, "build", { startedAt: successStart });
        for (const nodes of [
          [terminal, success],
          [success, terminal],
        ]) {
          for (const paginated of [false, true]) {
            let pages = 0;
            const checks = await observe(
              fixtureRunner(nodes, (args) => {
                if (args[1] === "graphql" && paginated) {
                  pages += 1;
                  return result(
                    pages === 1
                      ? rollup([nodes[0]], true, "cursor", {}, "FAILURE")
                      : rollupPage([nodes[1]], false, null, "FAILURE"),
                  );
                }
                return args[1] === "repos/acme/widget/check-runs/101" ? result(failedDetail(101)) : undefined;
              }),
              PR,
              HEAD_SHA,
            );
            expect(checks).toHaveLength(2);
            expect(checks.map((check) => check.state).sort()).toEqual([conclusion, "SUCCESS"].sort());
            for (const policy of [{ requiredCiChecks: ["build"] }, { requiredCiChecks: [] }]) {
              expect(ciStatus(policy, checks)).toBe("FAILED");
              expect(ciProofPassed(policy, checks)).toBeFalse();
            }
          }
        }
      }
    }
  }
});

test("both modes map every repeated context using only queried workflow display metadata", async () => {
  const repeated = checkRun(101, "build", {
    checkSuite: { workflowRun: { workflow: { name: "CI" } } },
  });
  for (const observe of checkObservers) {
    let pages = 0;
    const checks = await observe(
      fixtureRunner([], (args) => {
        if (args[1] !== "graphql") return undefined;
        pages += 1;
        return result(pages === 1 ? rollup([repeated], true, "cursor") : rollupPage([repeated]));
      }),
      PR,
      HEAD_SHA,
    );
    expect(checks).toEqual([
      { name: "build", state: "SUCCESS", bucket: "pass", link: null, workflow: "CI", running: false },
      { name: "build", state: "SUCCESS", bucket: "pass", link: null, workflow: "CI", running: false },
    ]);
    expect(ciStatus({ requiredCiChecks: ["build"] }, checks)).toBe("PENDING");
    expect(ciProofPassed({ requiredCiChecks: ["build"] }, checks)).toBeFalse();
    expect(ciStatus({ requiredCiChecks: [] }, checks)).toBe("PASSED");
    expect(ciProofPassed({ requiredCiChecks: [] }, checks)).toBeTrue();
  }
});

test("both modes accept nullable database IDs without diagnostics or needs-human exemptions", async () => {
  for (const observe of checkObservers) {
    for (const conclusion of ["SUCCESS", "FAILURE"]) {
      const calls: string[][] = [];
      const checks = await observe(
        fixtureRunner([checkRun(101, "build", { databaseId: null, conclusion })], (args) => {
          calls.push([...args]);
          return undefined;
        }),
        PR,
        HEAD_SHA,
      );
      expect(checks).toEqual([
        {
          name: "build",
          state: conclusion,
          bucket: conclusion === "SUCCESS" ? "pass" : "fail",
          link: null,
          workflow: null,
          running: false,
        },
      ]);
      expect(calls.map((args) => args.slice(0, 2))).toEqual([
        ["api", "graphql"],
        ["pr", "view"],
      ]);
      for (const policy of [{ requiredCiChecks: ["build"] }, { requiredCiChecks: [] }]) {
        expect(ciStatus(policy, checks)).toBe(conclusion === "SUCCESS" ? "PASSED" : "FAILED");
        expect(ciProofPassed(policy, checks)).toBe(conclusion === "SUCCESS");
      }
    }
  }
});

test("both modes still reject final ref drift after observing a check without a numeric ID", async () => {
  for (const observe of checkObservers) {
    for (const field of ["headRefOid", "baseRefOid"]) {
      await expect(
        observe(
          fixtureRunner([checkRun(101, "build", { databaseId: null, conclusion: "FAILURE" })], (args) =>
            args[0] === "pr" ? result({ ...JSON.parse(pullRequestResponse()), [field]: "c".repeat(40) }) : undefined,
          ),
          PR,
          HEAD_SHA,
        ),
      ).rejects.toThrow("head or base changed");
    }
  }
});

test("both modes retain all same-name checks when either diagnostic database ID is null", async () => {
  for (const observe of checkObservers) {
    for (const failureId of [101, null]) {
      for (const successId of [102, null]) {
        if (failureId !== null && successId !== null) continue;
        const failure = checkRun(101, "build", { databaseId: failureId, conclusion: "FAILURE" });
        const success = checkRun(102, "build", { databaseId: successId });
        for (const nodes of [
          [failure, success],
          [success, failure],
        ]) {
          for (const paginated of [false, true]) {
            let pages = 0;
            const details: string[] = [];
            const checks = await observe(
              fixtureRunner(nodes, (args) => {
                if (args[1] === "graphql" && paginated) {
                  pages += 1;
                  return result(
                    pages === 1
                      ? rollup([nodes[0]], true, "cursor", {}, "FAILURE")
                      : rollupPage([nodes[1]], false, null, "FAILURE"),
                  );
                }
                if (args[1] === "repos/acme/widget/check-runs/101") {
                  details.push(args[1]);
                  return result(failedDetail(101));
                }
                return undefined;
              }),
              PR,
              HEAD_SHA,
            );
            expect(checks).toHaveLength(2);
            expect(checks.map((check) => check.bucket).sort()).toEqual(["fail", "pass"]);
            expect(checks.every((check) => check.needsHuman === undefined)).toBeTrue();
            expect(details).toHaveLength(observe === getPullRequestRestChecks && failureId !== null ? 1 : 0);
            for (const policy of [{ requiredCiChecks: ["build"] }, { requiredCiChecks: [] }]) {
              expect(ciStatus(policy, checks)).toBe("FAILED");
              expect(ciProofPassed(policy, checks)).toBeFalse();
            }
          }
        }
      }
    }
  }
});

test("both modes preserve completed checks without provider metadata or numeric IDs", async () => {
  for (const observe of checkObservers) {
    for (const checkSuite of [null, { app: null, workflowRun: null }]) {
      const failure = checkRun(101, "build", { checkSuite, databaseId: null, conclusion: "FAILURE" });
      const success = checkRun(102, "build", { checkSuite, databaseId: null, startedAt: "2026-08-31T08:01:00Z" });
      const knownProvider = checkRun(103, "build", { startedAt: "2026-08-31T08:02:00Z" });
      for (const nodes of [
        [failure, success, knownProvider],
        [knownProvider, success, failure],
      ]) {
        const checks = await observe(
          fixtureRunner(nodes, (args) =>
            args[1] === "repos/acme/widget/check-runs/101" ? result(failedDetail(101)) : undefined,
          ),
          PR,
          HEAD_SHA,
        );
        expect(checks.map((check) => check.state)).toEqual(nodes.map((node) => node.conclusion));
        expect(ciStatus({ requiredCiChecks: ["build"] }, checks)).toBe("FAILED");
        expect(ciProofPassed({ requiredCiChecks: ["build"] }, checks)).toBeFalse();
      }
    }
  }
});

test("legacy statuses count separately from same-named check runs and retain every duplicate context", async () => {
  for (const observe of checkObservers) {
    const checks = await observe(
      fixtureRunner([
        legacyStatus("build", "FAILURE"),
        legacyStatus("build"),
        legacyStatus("build", "PENDING"),
        checkRun(1, "build"),
        checkRun(2, "build", { startedAt: null, status: "QUEUED", conclusion: null, completedAt: null }),
        legacyStatus("pending", "PENDING"),
        legacyStatus("expected", "EXPECTED"),
        legacyStatus("error", "ERROR"),
      ]),
      PR,
      HEAD_SHA,
    );
    expect(checks.map((check) => [check.name, check.bucket, check.running])).toEqual([
      ["build", "fail", false],
      ["build", "pass", false],
      ["build", "pending", true],
      ["build", "pass", false],
      ["build", "pending", true],
      ["pending", "pending", true],
      ["expected", "pending", true],
      ["error", "fail", false],
    ]);
    expect(checks.filter((check) => check.bucket === "fail")).toHaveLength(2);
    expect(ciStatus({ requiredCiChecks: ["build"] }, checks)).toBe("FAILED");
    expect(ciProofPassed({ requiredCiChecks: ["build"] }, checks)).toBeFalse();
  }
});

test("both modes retain legacy duplicate failure evidence in either order and across pages", async () => {
  const failure = legacyStatus("build", "FAILURE");
  const success = legacyStatus("build");
  for (const observe of checkObservers) {
    for (const nodes of [
      [failure, success],
      [success, failure],
    ]) {
      for (const paginated of [false, true]) {
        let pages = 0;
        const calls: string[][] = [];
        const checks = await observe(
          fixtureRunner(nodes, (args) => {
            calls.push([...args]);
            if (args[1] === "graphql" && paginated) {
              pages += 1;
              return result(
                pages === 1
                  ? rollup([nodes[0]], true, "cursor", {}, "FAILURE")
                  : rollupPage([nodes[1]], false, null, "FAILURE"),
              );
            }
            return undefined;
          }),
          PR,
          HEAD_SHA,
        );
        expect(checks.map((check) => check.state)).toEqual(nodes.map((node) => node.state));
        for (const policy of [{ requiredCiChecks: ["build"] }, { requiredCiChecks: [] }]) {
          expect(ciStatus(policy, checks)).toBe("FAILED");
          expect(ciProofPassed(policy, checks)).toBeFalse();
        }
        expect(calls.filter((args) => args[0] === "api").every((args) => args[1] === "graphql")).toBeTrue();
        expect(calls.at(-1)?.slice(0, 2)).toEqual(["pr", "view"]);
      }
    }
  }
});

test("PR queued and waiting check occurrences with null start times remain active", async () => {
  for (const observe of checkObservers) {
    const checks = await observe(
      fixtureRunner([
        checkRun(301, "queued", { startedAt: null, status: "QUEUED", conclusion: null }),
        checkRun(302, "waiting", { startedAt: null, status: "WAITING", conclusion: null }),
      ]),
      PR,
      HEAD_SHA,
    );
    expect(checks).toEqual([
      { name: "queued", state: "QUEUED", bucket: "pending", link: null, workflow: null, running: true },
      { name: "waiting", state: "WAITING", bucket: "pending", link: null, workflow: null, running: true },
    ]);
  }
});

test("both modes paginate more than 200 PR contexts from the pinned head without REST passing-check reads", async () => {
  for (const observe of checkObservers) {
    const calls: string[][] = [];
    let pages = 0;
    const checks = await observe(
      fixtureRunner([], (args) => {
        calls.push([...args]);
        if (args[1] !== "graphql") return undefined;
        const query = args.find((arg) => arg.startsWith("query="));
        expect(query).toMatch(/workflow\s*\{\s*name\s*\}/);
        expect(query).toMatch(/on CheckRun\s*\{\s*databaseId/);
        expect(query).not.toMatch(/\b(?:startedAt|app|event)\b/);
        expect(query).not.toMatch(/on CheckRun\s*\{\s*id\b/);
        expect(query).not.toMatch(/workflow\s*\{\s*id\b/);
        pages += 1;
        const nodes = Array.from({ length: pages === 3 ? 1 : 100 }, (_, index) =>
          checkRun((pages - 1) * 100 + index + 1, `check-${(pages - 1) * 100 + index + 1}`),
        );
        if (pages === 1) {
          expect(args.join(" ")).toContain("commits(last:1)");
          expect(args.join(" ")).not.toContain("potentialMergeCommit");
          return result(rollup(nodes, true, "cursor-1"));
        }
        expect(args).toContain("id=commit-id");
        expect(args).toContain(`after=cursor-${pages - 1}`);
        return result(rollupPage(nodes, pages < 3, pages === 3 ? null : "cursor-2"));
      }),
      PR,
      HEAD_SHA,
    );
    expect(checks).toHaveLength(201);
    expect(checks[0]).toMatchObject({ name: "check-1", bucket: "pass" });
    expect(checks[200]).toMatchObject({ name: "check-201", bucket: "pass" });
    expect(calls.map((args) => args.slice(0, 2))).toEqual([
      ["api", "graphql"],
      ["api", "graphql"],
      ["api", "graphql"],
      ["pr", "view"],
    ]);
  }
});

test("both modes fail closed on missing, repeated and unterminated rollup cursors", async () => {
  for (const observe of checkObservers) {
    for (const cursor of [null, "", "repeat"]) {
      let pages = 0;
      await expect(
        observe(
          fixtureRunner([], (args) => {
            if (args[1] !== "graphql") return undefined;
            pages += 1;
            return result(pages === 1 ? rollup([], true, cursor) : rollupPage([], true, cursor));
          }),
          PR,
          HEAD_SHA,
        ),
      ).rejects.toThrow("cursor");
      expect(pages).toBe(cursor === "repeat" ? 2 : 1);
    }
    let pages = 0;
    await expect(
      observe(
        fixtureRunner([], (args) => {
          if (args[1] !== "graphql") return undefined;
          pages += 1;
          return result(pages === 1 ? rollup([], true, "1") : rollupPage([], true, String(pages)));
        }),
        PR,
        HEAD_SHA,
      ),
    ).rejects.toThrow("supported page limit");
    expect(pages).toBe(10);
  }
});

test("both modes reject disappearing or changed commits during rollup pagination and revalidate PR refs after it", async () => {
  for (const observe of checkObservers) {
    for (const next of [
      { data: { node: null } },
      { data: { node: { oid: "c".repeat(40), statusCheckRollup: null } } },
      { data: { node: { oid: HEAD_SHA, statusCheckRollup: null } } },
      { errors: [{ message: "forbidden" }], ...rollupPage([]) },
    ]) {
      let pages = 0;
      await expect(
        observe(
          fixtureRunner([], (args) => {
            if (args[1] !== "graphql") return undefined;
            pages += 1;
            return result(pages === 1 ? rollup([], true, "cursor") : next);
          }),
          PR,
          HEAD_SHA,
        ),
      ).rejects.toThrow();
      expect(pages).toBe(2);
    }
    for (const field of ["headRefOid", "baseRefOid"]) {
      let pages = 0;
      await expect(
        observe(
          fixtureRunner([], (args) => {
            if (args[1] === "graphql") {
              pages += 1;
              return result(
                pages === 1
                  ? rollup([], true, "cursor", {}, "SUCCESS")
                  : rollupPage([legacyStatus("CI")], false, null, "SUCCESS"),
              );
            }
            if (args[0] === "pr") {
              expect(pages).toBe(2);
              return result({ ...JSON.parse(pullRequestResponse()), [field]: "c".repeat(40) });
            }
            return undefined;
          }),
          PR,
          HEAD_SHA,
        ),
      ).rejects.toThrow("head or base changed");
    }
  }
});

test("selected failed CheckRuns alone receive exact-ID REST output and annotation diagnostics", async () => {
  const calls: string[][] = [];
  const checks = await getPullRequestRestChecks(
    fixtureRunner(
      [
        checkRun(1, "build", { conclusion: "FAILURE" }),
        checkRun(2, "build"),
        checkRun(3, "failed", {
          conclusion: "FAILURE",
          detailsUrl: "https://selected",
          checkSuite: {
            app: { id: "app-id" },
            workflowRun: { event: "pull_request", workflow: { id: "workflow-ci", name: "CI" } },
          },
        }),
        checkRun(4, "output", { conclusion: "FAILURE" }),
        legacyStatus("legacy", "FAILURE"),
      ],
      (args) => {
        calls.push([...args]);
        if (args[1] === "repos/acme/widget/check-runs/1") return result(failedDetail(1));
        if (args[1] === "repos/acme/widget/check-runs/3")
          return result({
            ...failedDetail(3, { annotations_count: 1 }),
            name: "ignored",
            conclusion: "SUCCESS",
            details_url: "https://ignored",
          });
        if (args[1] === "repos/acme/widget/check-runs/3/annotations?per_page=100&page=1")
          return result([{ title: null, message: "Verdict: needs-human", raw_details: null }]);
        if (args[1] === "repos/acme/widget/check-runs/4")
          return result(failedDetail(4, { summary: "Verdict: needs-human" }));
        return undefined;
      },
    ),
    PR,
    HEAD_SHA,
  );
  expect(checks.find((check) => check.name === "failed")).toEqual({
    name: "failed",
    state: "FAILURE",
    bucket: "fail",
    link: "https://selected",
    workflow: "CI",
    running: false,
    needsHuman: true,
  });
  expect(checks.filter((check) => check.name === "build").map((check) => check.state)).toEqual(["FAILURE", "SUCCESS"]);
  expect(checks.find((check) => check.name === "output")).toMatchObject({ bucket: "fail", needsHuman: true });
  expect(checks.find((check) => check.name === "legacy")).not.toHaveProperty("needsHuman");
  expect(calls.map((args) => args.slice(0, 2))).toEqual([
    ["api", "graphql"],
    ["api", "repos/acme/widget/check-runs/1"],
    ["api", "repos/acme/widget/check-runs/3"],
    ["api", "repos/acme/widget/check-runs/3/annotations?per_page=100&page=1"],
    ["api", "repos/acme/widget/check-runs/4"],
    ["pr", "view"],
  ]);
});

test("many selected failures share a bounded diagnostic budget without hiding failed CI", async () => {
  const details: number[] = [];
  let confirmations = 0;
  const checks = await getPullRequestRestChecks(
    fixtureRunner(
      Array.from({ length: 25 }, (_, index) => checkRun(index + 1, `failure-${index}`, { conclusion: "FAILURE" })),
      (args) => {
        const match = args[1]?.match(/^repos\/acme\/widget\/check-runs\/(\d+)$/);
        if (match) {
          const id = Number(match[1]);
          details.push(id);
          return result(failedDetail(id));
        }
        if (args[0] === "pr") confirmations += 1;
        return undefined;
      },
    ),
    PR,
    HEAD_SHA,
  );
  expect(details).toHaveLength(10);
  expect(confirmations).toBe(1);
  expect(checks).toHaveLength(25);
  expect(checks.every((check) => check.bucket === "fail" && check.needsHuman !== true)).toBeTrue();
});

test("annotation pages consume the same diagnostic budget and exhaustion leaves failures gating", async () => {
  let requests = 0;
  const checks = await getPullRequestRestChecks(
    fixtureRunner(
      [checkRun(1, "large", { conclusion: "FAILURE" }), checkRun(2, "other", { conclusion: "FAILURE" })],
      (args) => {
        if (args[1]?.includes("/check-runs/")) {
          requests += 1;
          if (args[1].includes("/annotations?"))
            return result(
              Array.from({ length: 100 }, () => ({ title: null, message: "needs-human", raw_details: null })),
            );
          const id = Number(args[1].split("/").at(-1));
          return result(failedDetail(id, { annotations_count: id === 1 ? 1_000 : 0 }));
        }
        return undefined;
      },
    ),
    PR,
    HEAD_SHA,
  );
  expect(requests).toBe(10);
  expect(checks.map((check) => [check.name, check.bucket, check.needsHuman === true])).toEqual([
    ["large", "fail", false],
    ["other", "fail", false],
  ]);
});

test("optional diagnostic errors preserve mapped failures, stop diagnostics and still revalidate refs", async () => {
  const invalidJson = { exitCode: 0, stdout: "{", stderr: "" };
  const marker = { title: null, message: "needs-human", raw_details: null };
  const partialPage = Array.from({ length: 100 }, () => marker);
  const cases: readonly {
    detail: CommandResult | Error;
    annotations: CommandResult | Error;
    partialPage?: boolean;
    annotationRequests: number;
  }[] = [
    { detail: new Error("HTTP 403 quota exceeded"), annotations: result([marker]), annotationRequests: 0 },
    { detail: invalidJson, annotations: result([marker]), annotationRequests: 0 },
    { detail: result(null), annotations: result([marker]), annotationRequests: 0 },
    {
      detail: result({ ...failedDetail(1, { summary: "needs-human" }), id: 2 }),
      annotations: result([marker]),
      annotationRequests: 0,
    },
    {
      detail: result({ ...failedDetail(1, { summary: "needs-human" }), head_sha: "c".repeat(40) }),
      annotations: result([marker]),
      annotationRequests: 0,
    },
    { detail: result({ id: 1, head_sha: HEAD_SHA }), annotations: result([marker]), annotationRequests: 0 },
    {
      detail: result(failedDetail(1, { title: "needs-human", text: 42 })),
      annotations: result([marker]),
      annotationRequests: 0,
    },
    {
      detail: result(failedDetail(1, { summary: "needs-human", annotations_count: -1 })),
      annotations: result([marker]),
      annotationRequests: 0,
    },
    {
      detail: result(failedDetail(1, { summary: "needs-human", annotations_count: 1_001 })),
      annotations: result([marker]),
      annotationRequests: 0,
    },
    { detail: result(failedDetail(1, { annotations_count: 1 })), annotations: result([]), annotationRequests: 1 },
    {
      detail: result(failedDetail(1, { annotations_count: 1 })),
      annotations: new Error("HTTP 401 unauthorized"),
      annotationRequests: 1,
    },
    { detail: result(failedDetail(1, { annotations_count: 1 })), annotations: invalidJson, annotationRequests: 1 },
    {
      detail: result(failedDetail(1, { annotations_count: 1 })),
      annotations: result({ message: "needs-human" }),
      annotationRequests: 1,
    },
    {
      detail: result(failedDetail(1, { annotations_count: 2 })),
      annotations: result([marker, { message: 42 }]),
      annotationRequests: 1,
    },
    {
      detail: result(failedDetail(1, { annotations_count: 101 })),
      annotations: result(Array.from({ length: 101 }, () => marker)),
      annotationRequests: 1,
    },
    {
      detail: result(failedDetail(1, { annotations_count: 101 })),
      annotations: new Error("annotation page failed"),
      partialPage: true,
      annotationRequests: 2,
    },
    {
      detail: result(failedDetail(1, { annotations_count: 101 })),
      annotations: result([]),
      partialPage: true,
      annotationRequests: 2,
    },
  ];
  for (const scenario of cases) {
    for (const freshness of ["stable", "headRefOid", "baseRefOid", "error"]) {
      const calls: string[][] = [];
      const observation = getPullRequestRestChecks(
        fixtureRunner(
          [
            checkRun(1, "failed", { conclusion: "FAILURE", detailsUrl: "https://selected" }),
            checkRun(2, "other", { conclusion: "FAILURE" }),
          ],
          (args) => {
            calls.push([...args]);
            if (args[1] === "repos/acme/widget/check-runs/1") {
              if (scenario.detail instanceof Error) throw scenario.detail;
              return scenario.detail;
            }
            if (args[1]?.includes("/annotations?")) {
              if (scenario.partialPage && args[1].endsWith("page=1")) return result(partialPage);
              if (scenario.annotations instanceof Error) throw scenario.annotations;
              return scenario.annotations;
            }
            if (args[0] === "pr") {
              if (freshness === "error") throw new Error("final PR confirmation unavailable");
              if (freshness !== "stable")
                return result({ ...JSON.parse(pullRequestResponse()), [freshness]: "c".repeat(40) });
            }
            return undefined;
          },
        ),
        PR,
        HEAD_SHA,
      );
      if (freshness === "stable") {
        const checks = await observation;
        expect(checks).toEqual([
          {
            name: "failed",
            state: "FAILURE",
            bucket: "fail",
            link: "https://selected",
            workflow: null,
            running: false,
          },
          { name: "other", state: "FAILURE", bucket: "fail", link: null, workflow: null, running: false },
        ]);
        for (const policy of [{ requiredCiChecks: ["failed"] }, { requiredCiChecks: [] }]) {
          expect(ciStatus(policy, checks)).toBe("FAILED");
          expect(ciProofPassed(policy, checks)).toBeFalse();
        }
      } else {
        await expect(observation).rejects.toThrow(
          freshness === "error" ? "final PR confirmation unavailable" : "head or base changed",
        );
      }
      expect(calls.filter((args) => args[1] === "repos/acme/widget/check-runs/1")).toHaveLength(1);
      expect(calls.filter((args) => args[1]?.includes("/annotations?"))).toHaveLength(scenario.annotationRequests);
      expect(calls.some((args) => args[1] === "repos/acme/widget/check-runs/2")).toBeFalse();
      expect(calls.at(-1)?.slice(0, 2)).toEqual(["pr", "view"]);
    }
  }
});

test("selected failure annotations paginate within their bound without querying other checks", async () => {
  const pages: number[] = [];
  const checks = await getPullRequestRestChecks(
    fixtureRunner([checkRun(1, "CI", { conclusion: "FAILURE" })], (args) => {
      if (args[1] === "repos/acme/widget/check-runs/1") return result(failedDetail(1, { annotations_count: 101 }));
      if (args[1]?.includes("/annotations?")) {
        const page = Number(args[1].match(/&page=(\d+)$/)?.[1]);
        pages.push(page);
        return result(
          page === 1
            ? Array.from({ length: 100 }, () => ({ title: null, message: "failure", raw_details: null }))
            : [{ title: "needs-human", message: null, raw_details: null }],
        );
      }
      return undefined;
    }),
    PR,
    HEAD_SHA,
  );
  expect(pages).toEqual([1, 2]);
  expect(checks).toEqual([
    { name: "CI", state: "FAILURE", bucket: "fail", link: null, workflow: null, running: false, needsHuman: true },
  ]);
  const calls: string[][] = [];
  const oversized = await getPullRequestRestChecks(
    fixtureRunner([checkRun(1, "CI", { conclusion: "FAILURE" })], (args) => {
      calls.push([...args]);
      if (args[1] === "repos/acme/widget/check-runs/1") return result(failedDetail(1, { annotations_count: 1_001 }));
      return undefined;
    }),
    PR,
    HEAD_SHA,
  );
  expect(oversized).toEqual([
    { name: "CI", state: "FAILURE", bucket: "fail", link: null, workflow: null, running: false },
  ]);
  expect(ciStatus({ requiredCiChecks: ["CI"] }, oversized)).toBe("FAILED");
  expect(ciProofPassed({ requiredCiChecks: ["CI"] }, oversized)).toBeFalse();
  expect(calls.map((args) => args.slice(0, 2))).toEqual([
    ["api", "graphql"],
    ["api", "repos/acme/widget/check-runs/1"],
    ["pr", "view"],
  ]);
});

test("both modes preserve unfinished null-start duplicates rather than treating unknown start times as stale", async () => {
  for (const observe of checkObservers) {
    for (const status of ["QUEUED", "WAITING", "PENDING", "REQUESTED", "IN_PROGRESS"]) {
      const unfinished = checkRun(1, "CI", { status, conclusion: null, startedAt: null, completedAt: null });
      const success = checkRun(2, "CI", { startedAt: "2026-10-13T05:00:00Z" });
      for (const nodes of [
        [unfinished, success],
        [success, unfinished],
      ]) {
        const checks = await observe(fixtureRunner(nodes), PR, HEAD_SHA);
        expect(checks.map((check) => [check.name, check.state, check.bucket, check.running])).toEqual(
          nodes.map((node) => [
            node.name,
            node.status === "COMPLETED" ? node.conclusion : node.status,
            node.status === "COMPLETED" ? "pass" : "pending",
            node.status !== "COMPLETED",
          ]),
        );
        for (const policy of [{ requiredCiChecks: ["CI"] }, { requiredCiChecks: [] }]) {
          expect(ciStatus(policy, checks)).toBe("PENDING");
          expect(ciProofPassed(policy, checks)).toBeFalse();
        }
      }
    }
  }
});

test("both modes reject head and base drift after collection, including null and empty rollups", async () => {
  for (const observe of checkObservers) {
    for (const nodes of [null, [], [checkRun(1, "CI")]]) {
      for (const field of ["headRefOid", "baseRefOid"]) {
        await expect(
          observe(
            fixtureRunner(nodes, (args) => {
              if (args[0] === "pr") return result({ ...JSON.parse(pullRequestResponse()), [field]: "c".repeat(40) });
              return undefined;
            }),
            PR,
            HEAD_SHA,
          ),
        ).rejects.toThrow("head or base changed");
      }
    }
  }
});

test("head and base are revalidated after failure annotation enrichment, not before", async () => {
  for (const field of ["headRefOid", "baseRefOid"]) {
    let enriched = false;
    await expect(
      getPullRequestRestChecks(
        fixtureRunner([checkRun(1, "CI", { conclusion: "FAILURE" })], (args) => {
          if (args[1] === "repos/acme/widget/check-runs/1") return result(failedDetail(1, { annotations_count: 1 }));
          if (args[1]?.includes("/annotations?")) {
            enriched = true;
            return result([{ message: "needs-human" }]);
          }
          if (args[0] === "pr") {
            expect(enriched).toBeTrue();
            return result({ ...JSON.parse(pullRequestResponse()), [field]: "c".repeat(40) });
          }
          return undefined;
        }),
        PR,
        HEAD_SHA,
      ),
    ).rejects.toThrow("head or base changed");
  }
});

test("gateway routine checks propagate expectedHeadSha and reject a stale requested head before enrichment", async () => {
  const calls: string[][] = [];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async ({ args }) => {
    calls.push([...args]);
    return result(rollup([checkRun(1, "CI", { conclusion: "FAILURE" })]));
  });
  const caught = await gateway.getPullRequestChecks(PR, "c".repeat(40)).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain("requested exact SHA");
  expect(coherentPullRequestDiagnosticOf(caught)).toMatchObject({
    pullRequestNumber: 42,
    phase: "reread",
    reason: "head_drift",
    expectedHeadPrefix: "c".repeat(12),
    observedHeadPrefix: HEAD_SHA.slice(0, 12),
  });
  expect(calls).toHaveLength(1);
});

test("null and empty PR rollups cannot satisfy required-check policy", async () => {
  for (const observe of checkObservers) {
    for (const nodes of [null, []]) {
      const checks = await observe(fixtureRunner(nodes), PR, HEAD_SHA);
      expect(checks).toEqual([]);
      expect(ciStatus({ requiredCiChecks: ["CI"] }, checks)).toBe("PENDING");
    }
  }
});

function checkSuite(status: string, conclusion: string | null, runs: number) {
  return { status, conclusion, checkRuns: { totalCount: runs } };
}

function suitePage(nodes: readonly unknown[], hasNextPage = false, endCursor: string | null = null) {
  return { nodes, pageInfo: { hasNextPage, endCursor } };
}

function suiteContinuation(checkSuites: unknown, oid = HEAD_SHA) {
  return { data: { node: { oid, checkSuites } } };
}

function suiteRunner(
  nodes: readonly unknown[] | null,
  checkSuites: unknown,
  calls: string[][] = [],
  next?: (args: readonly string[]) => CommandResult,
) {
  return async (args: readonly string[]): Promise<CommandResult> => {
    calls.push([...args]);
    if (args[0] === "api" && args[1] === "graphql" && !args.some((arg) => arg.startsWith("after="))) {
      const response = rollup(nodes);
      Object.assign(response.data.repository.pullRequest.commits.nodes[0]!.commit, { checkSuites });
      return result(response);
    }
    if (args[0] === "api" && args[1] === "graphql" && next) return next(args);
    if (args[0] === "pr" && args[1] === "view") return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    throw new Error(`unexpected command: ${args.join(" ")}`);
  };
}

const heldSuite = checkSuite("COMPLETED", "ACTION_REQUIRED", 0);
const queuedSuite = checkSuite("QUEUED", null, 0);
const approvalSuites = suitePage([heldSuite], true, "unneeded");

test("both modes flag workflows awaiting approval from the same bounded rollup query", async () => {
  for (const observe of checkObservers) {
    for (const nodes of [null, []]) {
      const calls: string[][] = [];
      const checks = await observe(suiteRunner(nodes, approvalSuites, calls), PR, HEAD_SHA);
      expect([...checks]).toEqual([]);
      expect(checks.ciApprovalWaiting).toBeTrue();
      // Display-only: CI status and authorization evidence are unchanged.
      expect(ciStatus({ requiredCiChecks: [] }, checks)).toBe("PENDING");
      expect(ciAuthorizationFingerprint({ requiredCiChecks: [] }, HEAD_SHA, BASE_SHA, checks)).toBe(
        ciAuthorizationFingerprint(
          { requiredCiChecks: [] },
          HEAD_SHA,
          BASE_SHA,
          withRollupState([], nodes === null ? null : "PENDING"),
        ),
      );
      expect(calls.map((args) => args.slice(0, 2))).toEqual([
        ["api", "graphql"],
        ["pr", "view"],
      ]);
      const query = calls[0]?.find((arg) => arg.startsWith("query="));
      expect(query).toContain("checkSuites(first:50)");
      expect(query).toContain("checkRuns { totalCount }");
    }
  }
});

test.each([
  ["no check suites", null, { nodes: [] }],
  ["a null check-suite connection", null, null],
  ["queued suites without runs", null, { nodes: [checkSuite("QUEUED", null, 0)] }],
  ["action-required suites with runs", null, { nodes: [checkSuite("COMPLETED", "ACTION_REQUIRED", 1)] }],
  ["other completed suites without runs", [], { nodes: [checkSuite("COMPLETED", "STARTUP_FAILURE", 0)] }],
  [
    "queued and running checks",
    [
      checkRun(1, "queued", { status: "QUEUED", conclusion: null }),
      checkRun(2, "running", { status: "IN_PROGRESS", conclusion: null }),
    ],
    { nodes: [checkSuite("QUEUED", null, 1), checkSuite("IN_PROGRESS", null, 1)] },
  ],
  [
    "a passed check beside an approval-waiting suite",
    [checkRun(1, "CI")],
    { nodes: [checkSuite("COMPLETED", "SUCCESS", 1), checkSuite("COMPLETED", "ACTION_REQUIRED", 0)] },
  ],
  [
    "null suite fields",
    [],
    {
      nodes: [
        null,
        { status: "COMPLETED", conclusion: "ACTION_REQUIRED", checkRuns: null },
        { status: "COMPLETED", conclusion: null, checkRuns: { totalCount: 0 } },
      ],
    },
  ],
] as const)("both modes do not flag approval waiting for %s", async (_name, nodes, checkSuites) => {
  for (const observe of checkObservers) {
    const checks = await observe(suiteRunner(nodes, checkSuites), PR, HEAD_SHA);
    expect(checks.ciApprovalWaiting).toBeUndefined();
    expect(Object.keys(checks)).toEqual(checks.map((_check, index) => String(index)));
  }
});

test("an action-required check run keeps failing CI and is not approval waiting", async () => {
  for (const observe of checkObservers) {
    const checks = await observe(
      suiteRunner([checkRun(1, "CI", { conclusion: "ACTION_REQUIRED" })], {
        nodes: [checkSuite("COMPLETED", "ACTION_REQUIRED", 1)],
      }),
      PR,
      HEAD_SHA,
    );
    expect(checks.ciApprovalWaiting).toBeUndefined();
    expect(ciStatus({ requiredCiChecks: [] }, checks)).toBe("FAILED");
  }
});

test("pending contexts beside an approval-waiting suite still flag approval waiting", async () => {
  for (const observe of checkObservers) {
    const checks = await observe(suiteRunner([legacyStatus("external", "PENDING")], approvalSuites), PR, HEAD_SHA);
    expect(checks.ciApprovalWaiting).toBeTrue();
    expect(checks.map((check) => check.running)).toEqual([true]);
  }
});

test("both modes find the 51st suite with null, empty or all-pending contexts without changing CI", async () => {
  const policy = { requiredCiChecks: [] };
  const first = suitePage(
    Array.from({ length: 50 }, () => queuedSuite),
    true,
    "suite-50",
  );
  const pending = [legacyStatus("external", "PENDING"), checkRun(1, "CI", { status: "IN_PROGRESS", conclusion: null })];
  for (const observe of checkObservers) {
    for (const nodes of [null, [], pending]) {
      const calls: string[][] = [];
      const checks = await observe(
        suiteRunner(nodes, first, calls, () => result(suiteContinuation(suitePage([heldSuite], true, "unneeded")))),
        PR,
        HEAD_SHA,
      );
      const baseline = await observe(suiteRunner(nodes, suitePage([])), PR, HEAD_SHA);
      expect(checks.ciApprovalWaiting).toBeTrue();
      expect([...checks]).toEqual([...baseline]);
      expect(ciStatus(policy, checks)).toBe("PENDING");
      expect(ciProofPassed(policy, checks)).toBeFalse();
      expect(ciAuthorizationFingerprint(policy, HEAD_SHA, BASE_SHA, checks)).toBe(
        ciAuthorizationFingerprint(policy, HEAD_SHA, BASE_SHA, baseline),
      );
      expect(calls.map((args) => args.slice(0, 2))).toEqual([
        ["api", "graphql"],
        ["api", "graphql"],
        ["pr", "view"],
      ]);
      expect(calls[0]?.find((arg) => arg.startsWith("query="))).toContain("pageInfo { hasNextPage endCursor }");
      expect(calls[1]).toContain("id=commit-id");
      expect(calls[1]).toContain("after=suite-50");
      const query = calls[1]?.find((arg) => arg.startsWith("query="));
      expect(query).toContain("checkSuites(first:50, after:$after)");
      expect(query).not.toContain("statusCheckRollup");
    }
  }
});

test("both modes finish required context paging before deciding whether to fetch more suites", async () => {
  for (const observe of checkObservers) {
    for (const state of ["PENDING", "SUCCESS", null]) {
      const first = rollup([legacyStatus("external", "PENDING")], true, "context-next", {}, "PENDING");
      Object.assign(first.data.repository.pullRequest.commits.nodes[0]!.commit, {
        checkSuites: suitePage([queuedSuite], true, "suite-next"),
      });
      const cursors: (string | undefined)[] = [];
      const checks = observe(
        fixtureRunner([], (args) => {
          if (args[1] !== "graphql") return undefined;
          const cursor = args.find((arg) => arg.startsWith("after="));
          cursors.push(cursor);
          if (cursor === undefined) return result(first);
          if (cursor === "after=suite-next") return result(suiteContinuation(suitePage([heldSuite])));
          return result(rollupPage([state === null ? null : legacyStatus("second", state)], false, null, "PENDING"));
        }),
        PR,
        HEAD_SHA,
      );
      if (state === null) {
        await expect(checks).rejects.toThrow("unexpected JSON shape");
      } else {
        const observed = await checks;
        expect(observed.ciApprovalWaiting).toBe(state === "PENDING" ? true : undefined);
        expect(observed.map(({ state }) => state)).toEqual(["PENDING", state]);
      }
      expect(cursors).toEqual(
        state === "PENDING" ? [undefined, "after=context-next", "after=suite-next"] : [undefined, "after=context-next"],
      );
    }
  }
});

test("both modes bound suite scanning independently of the required rollup", async () => {
  for (const observe of checkObservers) {
    for (const heldOnLastPage of [false, true]) {
      const calls: string[][] = [];
      let page = 1;
      const checks = await observe(
        suiteRunner([], suitePage([queuedSuite], true, "1"), calls, () => {
          page += 1;
          const suite = heldOnLastPage && page === 3 ? heldSuite : queuedSuite;
          return result(suiteContinuation(suitePage([suite], true, String(page))));
        }),
        PR,
        HEAD_SHA,
      );
      expect(checks).toHaveLength(0);
      expect(checks.ciApprovalWaiting).toBe(heldOnLastPage ? true : undefined);
      expect(calls.slice(1, -1).map((args) => args.find((arg) => arg.startsWith("after=")))).toEqual([
        "after=1",
        "after=2",
      ]);
      expect(calls.at(-1)?.slice(0, 2)).toEqual(["pr", "view"]);
    }
  }
});

test.each([
  ["missing cursor", null, undefined, 0],
  ["blank cursor", " ", undefined, 0],
  ["repeated cursor", "next", suiteContinuation(suitePage([queuedSuite], true, "next")), 1],
  ["missing commit", "next", { data: { node: null } }, 1],
  ["changed commit with a positive", "next", suiteContinuation(suitePage([heldSuite]), BASE_SHA), 1],
  ["unavailable suites", "next", suiteContinuation(null), 1],
  ["oversized suite page", "next", suiteContinuation(suitePage(Array(51).fill(heldSuite))), 1],
  [
    "partial response with a positive",
    "next",
    { ...suiteContinuation(suitePage([heldSuite])), errors: [{ message: "forbidden" }] },
    1,
  ],
] as const)("both modes leave unavailable suite evidence unset: %s", async (_label, cursor, continuation, reads) => {
  const nodes = [legacyStatus("external", "PENDING")];
  for (const observe of checkObservers) {
    const calls: string[][] = [];
    const checks = await observe(
      suiteRunner(nodes, suitePage([queuedSuite], true, cursor), calls, () => result(continuation)),
      PR,
      HEAD_SHA,
    );
    expect(checks).not.toHaveProperty("ciApprovalWaiting");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ state: "PENDING", running: true });
    expect(calls.filter((args) => args[1] === "graphql")).toHaveLength(1 + reads);
    expect(calls.at(-1)?.slice(0, 2)).toEqual(["pr", "view"]);
  }
});

test("both modes treat an optional command failure as unknown but preserve a provider rate limit", async () => {
  for (const observe of checkObservers) {
    const calls: string[][] = [];
    const first = suitePage([queuedSuite], true, "next");
    const unavailable = await observe(
      suiteRunner(null, first, calls, () => {
        throw new Error("optional read unavailable");
      }),
      PR,
      HEAD_SHA,
    );
    expect(unavailable).toEqual([]);
    expect(unavailable).not.toHaveProperty("ciApprovalWaiting");
    expect(calls.at(-1)?.slice(0, 2)).toEqual(["pr", "view"]);
    const limited = suiteRunner(null, first, [], () =>
      result({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }),
    );
    await expect(observe(limited, PR, HEAD_SHA)).rejects.toMatchObject({
      name: "GhRateLimitedError",
      kind: "graphql_primary",
    });
  }
});

test("both modes reject final PR ref drift after finding a later positive suite", async () => {
  for (const observe of checkObservers) {
    for (const field of ["headRefOid", "baseRefOid"]) {
      const continued = suiteRunner(null, suitePage([queuedSuite], true, "next"), [], () =>
        result(suiteContinuation(suitePage([heldSuite]))),
      );
      await expect(
        observe(
          async (args) =>
            args[0] === "pr"
              ? result({ ...JSON.parse(pullRequestResponse()), [field]: "c".repeat(40) })
              : continued(args),
          PR,
          HEAD_SHA,
        ),
      ).rejects.toThrow("head or base changed");
    }
  }
});

test("coherent PR observation carries approval waiting only when the check observer reports it", async () => {
  const run = async (): Promise<CommandResult> => ({ exitCode: 0, stdout: pullRequestResponse(), stderr: "" });
  const flagged = await getCoherentPullRequestObservation(run, PR, HEAD_SHA, async () =>
    Object.assign([], { ciApprovalWaiting: true as const }),
  );
  expect(flagged.ciApprovalWaiting).toBeTrue();
  expect(flagged.checks).toEqual([]);
  expect(flagged.checks.ciApprovalWaiting).toBeTrue();
  expect(Object.keys(flagged.checks)).toEqual([]);
  const plain = await getCoherentPullRequestObservation(run, PR, HEAD_SHA, async () => []);
  expect(plain).not.toHaveProperty("ciApprovalWaiting");
});

test("both modes reject GraphQL validation errors without REST fallback or passing CI", async () => {
  for (const observe of checkObservers) {
    const calls: string[][] = [];
    await expect(
      observe(
        async (args) => {
          calls.push([...args]);
          return result({ errors: [{ message: "Field 'statusCheckRollup' doesn't exist on type 'Commit'" }] });
        },
        PR,
        HEAD_SHA,
      ),
    ).rejects.toThrow("GraphQL query returned errors");
    expect(calls.map((args) => args.slice(0, 2))).toEqual([["api", "graphql"]]);
  }
});

test.each([
  ["first page", 42, "PENDING", 1],
  ["later page", "PENDING", { value: "PENDING" }, 2],
  ["non-string first page", true, ["PENDING"], 1],
] as const)("#402 inspection rejects malformed rollup state strictly on the %s", async (_label, firstState, nextState, expectedCalls) => {
  const calls: string[][] = [];
  await expect(
    collectPullRequestRollup(
      async (args) => {
        calls.push([...args]);
        if (args.some((arg) => arg.startsWith("after="))) {
          return result(rollupPage([checkRun(2, "build")], false, null, nextState));
        }
        return result(rollup([checkRun(1, "CI")], true, "next", {}, firstState));
      },
      PR,
      HEAD_SHA,
    ),
  ).rejects.toThrow("gh GraphQL status-check rollup state must be a string");
  expect(calls.map((args) => args.slice(0, 2))).toEqual(
    Array.from({ length: expectedCalls }, () => ["api", "graphql"]),
  );
});

test("both modes reject malformed selection inputs and partial GraphQL responses without REST fallback", async () => {
  for (const observe of checkObservers) {
    for (const response of [
      { errors: [{ message: "forbidden" }], ...rollup([]) },
      rollup([], false, null, { baseRefOid: undefined }),
      rollup([], false, null, { headRefOid: "bad" }),
      rollup([], false, null, { commits: { nodes: [] } }),
      rollup([null]),
      rollup([checkRun(1, "CI", { __typename: "UnknownContext" })]),
      rollup([checkRun(1, "CI", { name: null })]),
      rollup([checkRun(1, "CI", { status: "UNSUPPORTED" })]),
      rollup([checkRun(1, "CI", { conclusion: "UNSUPPORTED" })]),
      rollup([checkRun(1, "CI", { detailsUrl: 42 })]),
      rollup([checkRun(1, "CI", { checkSuite: { workflowRun: { workflow: { name: null } } } })]),
      ...[undefined, "1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((databaseId) =>
        rollup([checkRun(1, "CI", { databaseId })]),
      ),
      rollup([legacyStatus("CI", "UNSUPPORTED")]),
      rollup(Array.from({ length: 101 }, (_, index) => checkRun(index + 1, `check-${index}`))),
    ]) {
      let calls = 0;
      await expect(
        observe(
          async () => {
            calls += 1;
            return result(response);
          },
          PR,
          HEAD_SHA,
        ),
      ).rejects.toThrow();
      expect(calls).toBe(1);
    }
  }
});

function statefulRollup(
  state: unknown,
  nodes: readonly unknown[] | null,
  hasNextPage = false,
  endCursor: string | null = null,
  overrides: Readonly<Record<string, unknown>> = {},
) {
  const response = rollup(nodes, hasNextPage, endCursor, overrides);
  const rollupNode = response.data.repository.pullRequest.commits.nodes[0]!.commit.statusCheckRollup;
  if (rollupNode !== null) rollupNode.state = state;
  return response;
}

function statefulRollupPage(
  state: unknown,
  nodes: readonly unknown[],
  hasNextPage = false,
  endCursor: string | null = null,
  oid = HEAD_SHA,
) {
  const response = rollupPage(nodes, hasNextPage, endCursor) as {
    data: { node: { oid: string; statusCheckRollup: Record<string, unknown> } };
  };
  response.data.node.oid = oid;
  response.data.node.statusCheckRollup.state = state;
  return response;
}

function withoutRollupState(response: unknown) {
  const rollupNode = (
    response as {
      data: {
        repository: {
          pullRequest: {
            commits: { nodes: [{ commit: { statusCheckRollup: Record<string, unknown> } }] };
          };
        };
      };
    }
  ).data.repository.pullRequest.commits.nodes[0]!.commit.statusCheckRollup;
  delete rollupNode.state;
  return response;
}

function statefulRollupRunner(respond: (args: readonly string[]) => unknown) {
  return async (args: readonly string[]): Promise<CommandResult> => {
    if (args[0] === "api" && args[1] === "graphql") {
      const response = respond(args);
      if (response === undefined) throw new Error(`unexpected pagination request: ${args.join(" ")}`);
      return result(response);
    }
    if (args[0] === "api" && args[1]?.match(/^repos\/acme\/widget\/check-runs\/(\d+)$/)) {
      const id = Number(args[1].split("/").at(-1));
      return result(failedDetail(id));
    }
    if (args[0] === "pr" && args[1] === "view") return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    throw new Error(`unexpected command: ${args.join(" ")}`);
  };
}

test("both modes expose #729 rollup FAILURE with seven successes and a cancelled same-name check", async () => {
  const contexts = [
    checkRun(101, "darwin-arm64", { conclusion: "CANCELLED", completedAt: "2026-12-17T05:10:08Z" }),
    checkRun(102, "darwin-arm64", { conclusion: "SUCCESS", completedAt: "2026-12-17T05:36:49Z" }),
    ...Array.from({ length: 6 }, (_, index) => checkRun(103 + index, `check-${index + 1}`)),
  ];
  for (const observe of checkObservers) {
    const queries: string[] = [];
    const checks = await observe(
      statefulRollupRunner((args) => {
        queries.push(args.find((arg) => arg.startsWith("query=")) ?? "");
        return statefulRollup("FAILURE", contexts);
      }),
      PR,
      HEAD_SHA,
    );
    expect(checks.rollupState).toBe("FAILURE");
    expect(Object.keys(checks)).toEqual(checks.map((_check, index) => String(index)));
    expect([...checks].filter((check) => check.bucket === "pass")).toHaveLength(7);
    expect([...checks].filter((check) => check.state === "CANCELLED")).toEqual([
      expect.objectContaining({ name: "darwin-arm64", bucket: "cancel", running: false }),
    ]);
    expect([...checks]).toHaveLength(8);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("state");
  }
});

test.each([
  "SUCCESS",
  "FAILURE",
  "ERROR",
  "PENDING",
  "EXPECTED",
] as const)("both modes expose GitHub rollup state %s", async (state) => {
  for (const observe of checkObservers) {
    const checks = await observe(
      statefulRollupRunner(() => statefulRollup(state, [checkRun(1, "CI")])),
      PR,
      HEAD_SHA,
    );
    expect(checks.rollupState).toBe(state);
  }
});

test("both modes treat only an absent rollup object as unobserved and reject explicit null state", async () => {
  for (const observe of checkObservers) {
    await expect(
      observe(
        statefulRollupRunner(() => statefulRollup(null, [checkRun(1, "CI")])),
        PR,
        HEAD_SHA,
      ),
    ).rejects.toThrow();
    const absentRollup = await observe(fixtureRunner(null), PR, HEAD_SHA);
    expect(absentRollup.rollupState).toBeNull();
    expect(absentRollup).toEqual([]);
    expect(Object.keys(absentRollup)).toEqual([]);
  }
});

test.each([
  ["missing", (response: unknown) => withoutRollupState(response)],
  ["unknown", (_response: unknown) => statefulRollup("CANCELLED", [checkRun(1, "CI")])],
  ["non-string", (_response: unknown) => statefulRollup(42, [checkRun(1, "CI")])],
  ["empty", (_response: unknown) => statefulRollup("", [checkRun(1, "CI")])],
] as const)("both modes reject %s rollup state without REST fallback", async (_label, makeResponse) => {
  for (const observe of checkObservers) {
    let calls = 0;
    await expect(
      observe(
        async (args) => {
          calls += 1;
          expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
          return result(makeResponse(statefulRollup("SUCCESS", [checkRun(1, "CI")])));
        },
        PR,
        HEAD_SHA,
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

test("both modes expose FAILURE with unfinished paginated contexts and retain running evidence", async () => {
  const firstPage = [
    ...Array.from({ length: 98 }, (_, index) => checkRun(index + 1, `ok-${index + 1}`)),
    checkRun(201, "gate-a", { conclusion: "FAILURE" }),
    checkRun(202, "gate-b", { conclusion: "FAILURE" }),
  ];
  const secondPage = [
    ...Array.from({ length: 28 }, (_, index) => checkRun(300 + index, `later-${index + 1}`)),
    checkRun(401, "queued-gate", { status: "QUEUED", conclusion: null, completedAt: null }),
    checkRun(402, "waiting-gate", { status: "WAITING", conclusion: null, completedAt: null }),
    checkRun(403, "running-gate", { status: "IN_PROGRESS", conclusion: null, completedAt: null }),
  ];
  for (const observe of checkObservers) {
    const detailReads: number[] = [];
    let pages = 0;
    const runner = statefulRollupRunner((args) => {
      pages += 1;
      if (!args.some((arg) => arg.startsWith("after="))) {
        return statefulRollup("FAILURE", firstPage, true, "cursor-1");
      }
      expect(args).toContain("after=cursor-1");
      return statefulRollupPage("FAILURE", secondPage);
    });
    const checks = await observe(
      async (args) => {
        if (args[0] === "api" && args[1]?.match(/^repos\/acme\/widget\/check-runs\/(\d+)$/)) {
          detailReads.push(Number(args[1].split("/").at(-1)));
        }
        return runner(args);
      },
      PR,
      HEAD_SHA,
    );
    expect(checks.rollupState).toBe("FAILURE");
    expect([...checks]).toHaveLength(131);
    expect([...checks].filter((check) => check.bucket === "fail").map((check) => check.name)).toEqual([
      "gate-a",
      "gate-b",
    ]);
    expect([...checks].filter((check) => check.running === true).map((check) => [check.name, check.state])).toEqual([
      ["queued-gate", "QUEUED"],
      ["waiting-gate", "WAITING"],
      ["running-gate", "IN_PROGRESS"],
    ]);
    expect(detailReads).toEqual(observe === getPullRequestRestChecks ? [201, 202] : []);
    expect(pages).toBe(2);
  }
});

test("both modes reject rollup state drift and missing or invalid continuation state", async () => {
  for (const observe of checkObservers) {
    for (const nextPage of [
      statefulRollupPage("SUCCESS", [legacyStatus("CI")]),
      statefulRollupPage("PENDING", [legacyStatus("CI")]),
      statefulRollupPage(null, [legacyStatus("CI")]),
      statefulRollupPage("CANCELLED", [legacyStatus("CI")]),
      statefulRollupPage(42, [legacyStatus("CI")]),
      (() => {
        const response = statefulRollupPage("FAILURE", [legacyStatus("CI")]);
        delete response.data.node.statusCheckRollup.state;
        return response;
      })(),
    ]) {
      let pages = 0;
      await expect(
        observe(
          statefulRollupRunner(() => {
            pages += 1;
            return pages === 1
              ? statefulRollup("FAILURE", [checkRun(1, "CI", { conclusion: "FAILURE" })], true, "cursor")
              : nextPage;
          }),
          PR,
          HEAD_SHA,
        ),
      ).rejects.toThrow();
      expect(pages).toBe(2);
    }
  }
});
