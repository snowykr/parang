import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { parseGitHubUserJson } from "../src/github-user/gh-gateway-json.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import {
  type CommandRequest,
  isGitHubPublicationLogin,
  isGitHubRepositoryName,
  isGitHubRepositoryOwner,
  isGitHubUserLogin,
  repositorySlug,
} from "../src/github-user/types.js";
import { verifyGitHubWebhook } from "../src/github-user/webhooks.js";
import {
  GitHubReviewTargetError,
  githubWebhookReviewIntent,
  manualGitHubReviewIntent,
  parseGitHubPullRequestUrl,
} from "../src/ingress/github.js";
import { errorLocation } from "../src/observability/logger.js";
import { resolveReviewRequestAuthority } from "../src/runtime/production.js";

const HEAD_SHA = "a".repeat(40);

test("shared GitHub identity and repository grammars preserve safe names", () => {
  for (const login of ["reviewer", "Another-Reviewer", "mona_cat", `a${"_".repeat(38)}`])
    expect(isGitHubUserLogin(login)).toBe(true);
  for (const login of ["", "_user", "user/name", "user\\name", "user\n", "a".repeat(40)])
    expect(isGitHubUserLogin(login)).toBe(false);
  for (const login of ["reviewer", "mona_cat", "dependabot[bot]", "mona_cat[bot]"])
    expect(isGitHubPublicationLogin(login)).toBe(true);
  for (const login of ["", "-user", "user-", "user_", "user/name", "user[bot]\n", "user[Bot]"])
    expect(isGitHubPublicationLogin(login)).toBe(false);
  for (const owner of ["mona-cat_octo", "octo", `${"a".repeat(37)}_b`])
    expect(isGitHubRepositoryOwner(owner)).toBe(true);
  for (const owner of ["octo--cat", "octo_cat_other", "octo_", "octo/cat", "octo\n", `${"a".repeat(38)}_b`])
    expect(isGitHubRepositoryOwner(owner)).toBe(false);
  for (const name of ["widget_name", ".hidden", "name.", "a".repeat(100)])
    expect(isGitHubRepositoryName(name)).toBe(true);
  for (const name of ["", ".", "..", "a/b", "a\\b", "a\n", "a".repeat(101)])
    expect(isGitHubRepositoryName(name)).toBe(false);
});

test("managed repository references and reviewers reach review authority through the gateway", async () => {
  const calls: string[][] = [];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async ({ args }) => {
    calls.push([...args]);
    return {
      exitCode: 0,
      stdout: pullRequestResponse({ reviewRequests: [{ __typename: "User", login: "reviewer_managed" }] }),
      stderr: "",
    };
  });
  const ref = { owner: "mona-cat_octo", repo: "widget_name", number: 42 };
  const pull = await gateway.getPullRequest(ref);
  expect(repositorySlug(ref)).toBe("mona-cat_octo/widget_name");
  expect(calls[0]).toContain("mona-cat_octo/widget_name");
  expect(pull.requestedReviewers).toEqual(["reviewer_managed"]);
  expect(
    resolveReviewRequestAuthority({
      repositoryIdentity: repositorySlug(ref),
      viewerLogin: "reviewer_managed",
      pullRequestNumber: ref.number,
      headSha: HEAD_SHA,
      requestedPullRequests: [
        { number: ref.number, headSha: HEAD_SHA, baseSha: "b".repeat(40), requestedReviewers: pull.requestedReviewers },
      ],
      requests: [],
      reviews: [],
    }),
  ).toMatchObject({ kind: "requested", reason: "assigned_without_request_event" });
  for (const invalid of [
    { ...ref, owner: "mona/cat" },
    { ...ref, owner: "mona_cat\n" },
    { ...ref, repo: "widget/name" },
    { ...ref, repo: ".." },
  ]) {
    await expect(gateway.getPullRequest(invalid)).rejects.toThrow();
  }
  expect(calls).toHaveLength(1);
});

test("managed GitHub owners route manual and verified webhook review intents", () => {
  for (const owner of ["mona-cat_octo", "octo_admin", `${"a".repeat(37)}_b`]) {
    const url = `https://github.com/${owner}/widget/pull/7`;
    const targets = [
      {
        id: "repo",
        externalId: `${owner}/widget`,
        reviewConfigId: "preset",
        githubHost: "github.com",
        useWebhook: true,
      },
    ];
    expect(parseGitHubPullRequestUrl(url)).toEqual({ host: "github.com", owner, name: "widget", pullRequestNumber: 7 });
    expect(manualGitHubReviewIntent(url, "reviewer", targets)).toMatchObject({
      source: "manual",
      repositoryId: "repo",
      pullRequestNumber: 7,
      pullRequestUrl: url,
    });
    const body = new TextEncoder().encode(
      JSON.stringify({
        action: "opened",
        number: 7,
        repository: { full_name: `${owner}/widget` },
        sender: { login: "reviewer" },
        pull_request: { html_url: url, head: { sha: HEAD_SHA }, base: { sha: "b".repeat(40) } },
      }),
    );
    const webhook = verifyGitHubWebhook(
      body,
      {
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": `sha256=${createHmac("sha256", "test-secret").update(body).digest("hex")}`,
      },
      "test-secret",
    );
    expect(githubWebhookReviewIntent(webhook, targets)).toMatchObject({
      source: "github_webhook",
      repositoryId: "repo",
      pullRequestNumber: 7,
      pullRequestUrl: url,
    });
    expect(githubWebhookReviewIntent(webhook, [{ ...targets[0]!, githubHost: "other.example" }])).toBeUndefined();
  }
});

test("manual GitHub review targets reject malformed and untrusted managed-owner URLs", () => {
  const targets = [{ id: "repo", externalId: "octo_admin/widget", reviewConfigId: "preset", githubHost: "github.com" }];
  expect(() =>
    manualGitHubReviewIntent("https://other.example/octo_admin/widget/pull/7", "reviewer", targets),
  ).toThrow();
  for (const url of [
    "https://github.com/octo_admin%2Fother/widget/pull/7",
    "https://github.com/octo_admin/widget%2Fother/pull/7",
    "https://github.com/octo_admin/widget/pull/7/extra",
    "https://github.com/octo_admin/../widget/pull/7",
    "https://github.com/octo.admin/widget/pull/7",
    `https://github.com/${"a".repeat(38)}_b/widget/pull/7`,
  ]) {
    expect(() => parseGitHubPullRequestUrl(url)).toThrow();
    expect(() => manualGitHubReviewIntent(url, "reviewer", targets)).toThrow();
  }
});

test("GitHubReviewTargetError keeps its typed identity and reports the caller frame", () => {
  let error: unknown;
  try {
    parseGitHubPullRequestUrl("https://github.com/acme/widget/pull/7?token=secret");
  } catch (thrown) {
    error = thrown;
  }
  expect(error).toBeInstanceOf(GitHubReviewTargetError);
  expect(error).toBeInstanceOf(TypeError);
  expect((error as Error).name).toBe("GitHubReviewTargetError");
  const location = errorLocation(error);
  // The synthesized constructor frame is dropped, so the diagnostic names the rejecting caller.
  expect(location).not.toContain("new GitHubReviewTargetError");
  expect(location).toMatch(/src\/ingress\/github\.ts:\d+:\d+\)$/);
  expect(location).not.toContain("secret");
});

test("GitHub account IDs retain adjacent unsafe integers without changing review IDs", async () => {
  expect(
    parseGitHubUserJson(
      '[[{"id":555,"user":{"id":9007199254740992,"login":"owner"}},{"id":556,"user":{"login":"owner","id":9007199254740993}}]]',
    ),
  ).toEqual([
    [
      { id: 555, user: { id: "9007199254740992", login: "owner" } },
      { id: 556, user: { login: "owner", id: "9007199254740993" } },
    ],
  ]);
  for (const id of ["9007199254740992", "9007199254740993"]) {
    const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
      exitCode: 0,
      stdout: `{"id":${id},"login":"Owner"}`,
      stderr: "",
    }));
    await expect(gateway.verifyUser("owner")).resolves.toEqual({ id, login: "Owner" });
    await expect(gateway.verifyUser("different-user")).rejects.toThrow("different login");
  }
});

test("GitHub account IDs require canonical positive decimal numeric source tokens", async () => {
  for (const token of [
    '"123"',
    '"9007199254740993"',
    "null",
    "true",
    "{}",
    "[]",
    "0",
    "-0",
    "-1",
    "1.5",
    "1.0",
    "1e3",
    "1e309",
    "01",
  ]) {
    const stdout = `{"login":"owner","id":${token}}`;
    expect(() => parseGitHubUserJson(stdout)).toThrow();
    const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
      exitCode: 0,
      stdout,
      stderr: "",
    }));
    await expect(gateway.verifyUser()).rejects.toThrow();
  }
  for (const stdout of ['{"login":"owner"}', '{"id":123}', '{"id":123,"login":""}']) {
    const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
      exitCode: 0,
      stdout,
      stderr: "",
    }));
    await expect(gateway.verifyUser()).rejects.toThrow();
  }
  expect(parseGitHubUserJson('{"id":555,"node_id":"unrelated"}')).toEqual({ id: 555, node_id: "unrelated" });
});

function rollupResponse(
  contexts: readonly Record<string, unknown>[] | null,
  rollupState: "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED",
  commitOid = HEAD_SHA,
  headRefOid = HEAD_SHA,
): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          headRefOid,
          baseRefOid: "b".repeat(40),
          commits: {
            nodes: [
              {
                commit: {
                  id: "commit-id",
                  oid: commitOid,
                  statusCheckRollup:
                    contexts === null
                      ? null
                      : {
                          state: rollupState,
                          contexts: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: contexts.map((context, index) =>
                              context.__typename === "CheckRun"
                                ? {
                                    id: `check-run-${index + 1}`,
                                    databaseId: index + 1,
                                    startedAt: "2026-08-31T08:00:00Z",
                                    ...context,
                                  }
                                : context,
                            ),
                          },
                        },
                },
              },
            ],
          },
        },
      },
    },
  });
}

function pullRequestResponse(overrides: Readonly<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    number: 42,
    author: { login: "author" },
    reviewRequests: [],
    headRefOid: HEAD_SHA,
    baseRefOid: "b".repeat(40),
    baseRefName: "main",
    title: "PR",
    body: "body",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    ...overrides,
  });
}

test("GitHub gateway forwards request bodies through stdin without placing them in argv", async () => {
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const body = JSON.stringify({ body: "cross-review canary", event: "APPROVE" });
  await gateway.run(["api", "repos/acme/widget/pulls/7/reviews", "--method", "POST", "--input", "-"], body);
  expect(request?.args).toEqual(["api", "repos/acme/widget/pulls/7/reviews", "--method", "POST", "--input", "-"]);
  expect(request?.args.join(" ")).not.toContain("cross-review canary");
  expect(request?.stdin).toBe(body);
});

test("routine pull request checks use the PR rollup and selected failed-run diagnostics", async () => {
  const calls: string[][] = [];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    calls.push([...input.args]);
    if (input.args[0] === "pr" && input.args[1] === "view")
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          number: 42,
          author: { login: "author" },
          reviewRequests: [],
          headRefOid: HEAD_SHA,
          baseRefOid: "b".repeat(40),
          baseRefName: "main",
          title: "PR",
          body: "",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
        }),
        stderr: "",
      };
    if (input.args[1] === "graphql")
      return {
        exitCode: 0,
        stdout: rollupResponse(
          [
            {
              __typename: "CheckRun",
              databaseId: 123,
              name: "unit",
              status: "COMPLETED",
              conclusion: "FAILURE",
              detailsUrl: "https://ci/unit",
              checkSuite: null,
            },
            {
              __typename: "CheckRun",
              databaseId: 124,
              name: "lint",
              startedAt: "2026-08-31T08:00:01Z",
              status: "IN_PROGRESS",
              conclusion: null,
              detailsUrl: "https://ci/lint",
              checkSuite: null,
            },
          ],
          "FAILURE",
        ),
        stderr: "",
      };
    if (input.args[1] === "repos/acme/widget/check-runs/123")
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: 123,
          head_sha: HEAD_SHA,
          output: { title: null, summary: null, text: null, annotations_count: 1 },
        }),
        stderr: "",
      };
    if (input.args[1]?.includes("check-runs/123/annotations?per_page=100&page=1"))
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          { title: "", message: "Verdict needs-human intentionally blocks merge.", raw_details: "" },
        ]),
        stderr: "",
      };
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });
  await expect(gateway.getPullRequestChecks({ owner: "acme", repo: "widget", number: 42 })).resolves.toEqual([
    {
      name: "unit",
      state: "FAILURE",
      bucket: "fail",
      link: "https://ci/unit",
      workflow: null,
      running: false,
      needsHuman: true,
    },
    { name: "lint", state: "IN_PROGRESS", bucket: "pending", link: "https://ci/lint", workflow: null, running: true },
  ]);
  expect(calls.map((args) => args.slice(0, 2))).toEqual([
    ["api", "graphql"],
    ["api", "repos/acme/widget/check-runs/123"],
    ["api", "repos/acme/widget/check-runs/123/annotations?per_page=100&page=1"],
    ["pr", "view"],
  ]);
});

test("coherent PR/CI observation returns canonical description evidence on stable reads", async () => {
  let pullReads = 0;
  let observerArgs: { readonly number: number; readonly expectedHeadSha: string } | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[0] === "pr" && input.args[1] === "view") {
      pullReads += 1;
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    }
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });
  const observation = await gateway.getCoherentPullRequestObservation!(
    { owner: "acme", repo: "widget", number: 42 },
    HEAD_SHA,
    async (pr, expectedHeadSha) => {
      observerArgs = { number: pr.number, expectedHeadSha };
      return [{ name: "unit", state: "SUCCESS", bucket: "pass", link: null, workflow: null, running: false }];
    },
  );
  expect(pullReads).toBe(2);
  expect(observerArgs).toEqual({ number: 42, expectedHeadSha: HEAD_SHA });
  expect(observation.pullRequest.headRefOid).toBe(HEAD_SHA);
  expect(observation.checks).toEqual([
    { name: "unit", state: "SUCCESS", bucket: "pass", link: null, workflow: null, running: false },
  ]);
  expect(observation.description).toEqual(createDescriptionObservationV1({ title: "PR", body: "body" }));
});

test("coherent PR/CI observation rejects expected-head mismatch before CI", async () => {
  let checkObserverCalled = false;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[0] === "pr" && input.args[1] === "view") {
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    }
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });
  await expect(
    gateway.getCoherentPullRequestObservation!(
      { owner: "acme", repo: "widget", number: 42 },
      "c".repeat(40),
      async () => {
        checkObserverCalled = true;
        return [];
      },
    ),
  ).rejects.toMatchObject({ name: "CoherentPullRequestObservationError", kind: "expected_head_mismatch" });
  expect(checkObserverCalled).toBeFalse();
});

test("coherent PR/CI observation rejects head, base, state, author, draft, and description drift", async () => {
  const driftCases = [
    ["head_drift", { headRefOid: "c".repeat(40) }],
    ["base_drift", { baseRefOid: "d".repeat(40) }],
    ["state_drift", { state: "CLOSED" }],
    ["state_drift", { author: { login: "changed-author" } }],
    ["draft_drift", { isDraft: true }],
    ["description_drift", { title: "Edited PR" }],
    ["description_drift", { body: "edited body" }],
  ] as const;

  for (const [kind, overrides] of driftCases) {
    let pullReads = 0;
    const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
      if (input.args[0] === "pr" && input.args[1] === "view") {
        pullReads += 1;
        return { exitCode: 0, stdout: pullRequestResponse(pullReads === 1 ? {} : overrides), stderr: "" };
      }
      throw new Error(`unexpected command: ${input.args.join(" ")}`);
    });
    await expect(
      gateway.getCoherentPullRequestObservation!(
        { owner: "acme", repo: "widget", number: 42 },
        HEAD_SHA,
        async () => [],
      ),
    ).rejects.toMatchObject({ name: "CoherentPullRequestObservationError", kind });
  }
});

test("webhooks require a valid raw-body HMAC before parsing", () => {
  const body = new TextEncoder().encode('{"action":"opened"}');
  const signature = `sha256=${createHmac("sha256", "test-secret").update(body).digest("hex")}`;
  expect(
    verifyGitHubWebhook(
      body,
      {
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": signature,
      },
      "test-secret",
    ).payload,
  ).toEqual({ action: "opened" });
  expect(() =>
    verifyGitHubWebhook(
      body,
      {
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": "sha256=bad",
      },
      "test-secret",
    ),
  ).toThrow("Invalid GitHub webhook signature");
});

test("pull request checks are parsed from the GraphQL status-check rollup", async () => {
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[1] === "graphql") request = input;
    if (input.args[0] === "pr" && input.args[1] === "view")
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    if (input.args[0] === "api" && input.args[1] === "graphql")
      return {
        exitCode: 0,
        stdout: rollupResponse(
          [{ __typename: "StatusContext", context: "Test", state: "PENDING", targetUrl: null }],
          "PENDING",
        ),
        stderr: "",
      };
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });

  await expect(
    gateway.getPullRequestGraphQlChecks!({
      owner: "acme",
      repo: "widget",
      number: 42,
    }),
  ).resolves.toEqual([
    { name: "Test", state: "PENDING", bucket: "pending", link: null, workflow: null, running: true },
  ]);
  expect(request?.args.slice(0, 2)).toEqual(["api", "graphql"]);
});
test("pull request author data is required for self-review safety", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      number: 42,
      reviewRequests: [],
      headRefOid: "a".repeat(40),
      baseRefOid: "b".repeat(40),
      baseRefName: "main",
      title: "PR",
      body: "",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    }),
    stderr: "",
  }));

  await expect(gateway.getPullRequest({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow();
});

test("pull request metadata reads direct user review requests without additional commands", async () => {
  const calls: string[][] = [];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async ({ args }) => {
    calls.push([...args]);
    return {
      exitCode: 0,
      stdout: pullRequestResponse({
        reviewRequests: [
          { __typename: "User", login: "reviewer" },
          { __typename: "Team", slug: "maintainers", login: "team-is-not-a-user" },
          { __typename: "User", login: "Another-Reviewer" },
        ],
      }),
      stderr: "",
    };
  });

  const pullRequest = await gateway.getPullRequest({ owner: "acme", repo: "widget", number: 42 });
  expect(pullRequest.requestedReviewers).toEqual(["reviewer", "Another-Reviewer"]);
  expect(calls).toEqual([
    [
      "pr",
      "view",
      "42",
      "--repo",
      "acme/widget",
      "--json",
      "number,author,reviewRequests,headRefOid,baseRefOid,baseRefName,title,body,state,isDraft,mergeable",
    ],
  ]);
});

test("pull request metadata distinguishes team-only and explicitly empty review requests from user requests", async () => {
  for (const reviewRequests of [[], [{ __typename: "Team", slug: "maintainers" }]]) {
    const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
      exitCode: 0,
      stdout: pullRequestResponse({ reviewRequests }),
      stderr: "",
    }));

    const pullRequest = await gateway.getPullRequest({ owner: "acme", repo: "widget", number: 42 });
    expect(pullRequest.requestedReviewers).toEqual([]);
  }
});

test("pull request metadata rejects missing or malformed review request arrays", async () => {
  for (const reviewRequests of [undefined, null, {}, { nodes: [] }, "[]", 1]) {
    const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
      exitCode: 0,
      stdout: pullRequestResponse({ reviewRequests }),
      stderr: "",
    }));

    await expect(gateway.getPullRequest({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow(
      "reviewRequests must be an array",
    );
  }
});

test("pull request metadata rejects malformed or unrecognized review request entries", async () => {
  for (const entry of [
    null,
    "reviewer",
    [],
    {},
    { login: "reviewer" },
    { __typename: "Bot", login: "reviewer" },
    { __typename: "User" },
    { __typename: "User", login: null },
    { __typename: "User", login: 1 },
    { __typename: "User", login: "" },
    { __typename: "User", login: " " },
    { __typename: "User", login: "reviewer " },
    { __typename: "User", login: "two users" },
    { __typename: "User", login: "@reviewer" },
    { __typename: "User", login: "reviewer/other" },
    { __typename: "User", login: "reviewer\n" },
    { __typename: "User", login: "a".repeat(40) },
    { __typename: "Team" },
    { __typename: "Team", slug: null },
    { __typename: "Team", slug: "" },
    { __typename: "Team", slug: " " },
  ]) {
    const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
      exitCode: 0,
      stdout: pullRequestResponse({ reviewRequests: [{ __typename: "User", login: "reviewer" }, entry] }),
      stderr: "",
    }));

    await expect(gateway.getPullRequest({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow();
  }
});

test("a rollup with no contexts is treated as an empty check list", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[0] === "pr" && input.args[1] === "view")
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    if (input.args[0] === "api" && input.args[1] === "graphql")
      return { exitCode: 0, stdout: rollupResponse(null, "SUCCESS"), stderr: "" };
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });

  await expect(
    gateway.getPullRequestGraphQlChecks!({
      owner: "acme",
      repo: "widget",
      number: 42,
    }),
  ).resolves.toEqual([]);
});
test("all non-completed GraphQL check runs are marked running", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[0] === "pr" && input.args[1] === "view")
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    if (input.args[0] === "api" && input.args[1] === "graphql")
      return {
        exitCode: 0,
        stdout: rollupResponse(
          [
            {
              __typename: "CheckRun",
              name: "running",
              status: "IN_PROGRESS",
              conclusion: null,
              detailsUrl: null,
              checkSuite: null,
            },
            {
              __typename: "CheckRun",
              name: "queued",
              status: "QUEUED",
              conclusion: null,
              detailsUrl: null,
              checkSuite: null,
            },
            {
              __typename: "CheckRun",
              name: "waiting",
              status: "WAITING",
              conclusion: null,
              detailsUrl: null,
              checkSuite: null,
            },
          ],
          "PENDING",
        ),
        stderr: "",
      };
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });

  await expect(
    gateway.getPullRequestGraphQlChecks!({ owner: "acme", repo: "widget", number: 42 }),
  ).resolves.toMatchObject([
    { name: "running", running: true },
    { name: "queued", running: true },
    { name: "waiting", running: true },
  ]);
});

test("stale check runs in the current rollup do not remain running", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[0] === "pr" && input.args[1] === "view")
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    if (input.args[0] === "api" && input.args[1] === "graphql")
      return {
        exitCode: 0,
        stdout: rollupResponse(
          [
            {
              __typename: "CheckRun",
              name: "stale",
              status: "COMPLETED",
              conclusion: "STALE",
              detailsUrl: null,
              checkSuite: null,
            },
          ],
          "FAILURE",
        ),
        stderr: "",
      };
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });
  await expect(gateway.getPullRequestGraphQlChecks!({ owner: "acme", repo: "widget", number: 42 })).resolves.toEqual([
    { name: "stale", state: "STALE", bucket: "cancel", link: null, workflow: null, running: false },
  ]);
});

test("completed rollup failures remain reviewable when passed-CI policy is disabled", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[0] === "pr" && input.args[1] === "view")
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    if (input.args[0] === "api" && input.args[1] === "graphql")
      return {
        exitCode: 0,
        stdout: rollupResponse(
          [
            {
              __typename: "CheckRun",
              name: "failure",
              status: "COMPLETED",
              conclusion: "FAILURE",
              detailsUrl: "https://ci.example/failure",
              checkSuite: null,
            },
          ],
          "FAILURE",
        ),
        stderr: "",
      };
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });
  await expect(gateway.getPullRequestGraphQlChecks!({ owner: "acme", repo: "widget", number: 42 })).resolves.toEqual([
    {
      name: "failure",
      state: "FAILURE",
      bucket: "fail",
      link: "https://ci.example/failure",
      workflow: null,
      running: false,
    },
  ]);
});

test("status-check rollup contexts are paginated from the pinned commit", async () => {
  let calls = 0;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[0] === "pr" && input.args[1] === "view")
      return { exitCode: 0, stdout: pullRequestResponse(), stderr: "" };
    calls += 1;
    if (calls === 1)
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: HEAD_SHA,
                baseRefOid: "b".repeat(40),
                commits: {
                  nodes: [
                    {
                      commit: {
                        id: "commit-id",
                        oid: HEAD_SHA,
                        statusCheckRollup: {
                          state: "FAILURE",
                          contexts: {
                            pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
                            nodes: [
                              { __typename: "StatusContext", context: "first", state: "SUCCESS", targetUrl: null },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
        stderr: "",
      };
    if (calls === 2) {
      expect(input.args).toContain("-F");
      expect(input.args).toContain("after=cursor-1");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          data: {
            node: {
              oid: HEAD_SHA,
              statusCheckRollup: {
                state: "FAILURE",
                contexts: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{ __typename: "StatusContext", context: "second", state: "FAILURE", targetUrl: null }],
                },
              },
            },
          },
        }),
        stderr: "",
      };
    }
    throw new Error(`unexpected command: ${input.args.join(" ")}`);
  });
  await expect(
    gateway.getPullRequestGraphQlChecks!({ owner: "acme", repo: "widget", number: 42 }),
  ).resolves.toMatchObject([
    { name: "first", bucket: "pass", running: false },
    { name: "second", bucket: "fail", running: false },
  ]);
});

test("GraphQL rollup errors and head mismatches fail closed", async () => {
  const graphQlError = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ errors: [{ message: "forbidden" }] }),
    stderr: "",
  }));
  await expect(
    graphQlError.getPullRequestGraphQlChecks!({ owner: "acme", repo: "widget", number: 42 }),
  ).rejects.toThrow("GraphQL query returned errors");

  const mismatch = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: rollupResponse([], "SUCCESS", "b".repeat(40)),
    stderr: "",
  }));
  await expect(mismatch.getPullRequestGraphQlChecks!({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow(
    "does not match",
  );
});

test("unrelated gh exit code 1 check failures are rejected", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "HTTP 401: Bad credentials",
  }));

  await expect(
    gateway.getPullRequestGraphQlChecks!({
      owner: "acme",
      repo: "widget",
      number: 42,
    }),
  ).rejects.toThrow("Bad credentials");
});
test("no-required-checks response with stdout is rejected as malformed", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 1,
    stdout: "not JSON",
    stderr: "no required checks reported on the 'develop' branch",
  }));

  await expect(
    gateway.getPullRequestGraphQlChecks!({
      owner: "acme",
      repo: "widget",
      number: 42,
    }),
  ).rejects.toThrow("no required checks");
});
test("webhook creation sends its secret only in the JSON stdin body", async () => {
  const secret = "webhook-secret";
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    if (input.args[1] === "repos/acme/widget/hooks?per_page=100") {
      return { exitCode: 0, stdout: "[[]]", stderr: "" };
    }
    return {
      exitCode: 0,
      stdout:
        "HTTP/2.0 201 Created\nX-Github-Request-Id: A1:B2\r\n\r\n" +
        JSON.stringify({
          id: 7,
          active: true,
          config: { url: "https://parang.example/webhook", content_type: "json" },
          events: ["pull_request", "pull_request_review", "check_run", "check_suite"],
        }),
      stderr: "",
    };
  });

  await gateway.createPullRequestWebhook!({ owner: "acme", name: "widget" }, "https://parang.example/webhook", secret);

  expect(request?.args).toEqual(["api", "repos/acme/widget/hooks", "--method", "POST", "--input", "-", "--include"]);
  expect(request?.args.join("\0")).not.toContain(secret);
  expect(JSON.parse(request?.stdin as string)).toEqual({
    name: "web",
    active: true,
    events: ["pull_request", "pull_request_review", "check_run", "check_suite"],
    config: { url: "https://parang.example/webhook", secret, content_type: "json" },
  });
});
test("webhook reconciliation updates a pull-request-only hook with both policy events", async () => {
  const requests: CommandRequest[] = [];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    requests.push(input);
    if (input.args[1] === "repos/acme/widget/hooks?per_page=100") {
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          [
            {
              id: 7,
              active: true,
              config: { url: "https://parang.example/webhook" },
              events: ["pull_request"],
            },
          ],
        ]),
        stderr: "",
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        id: 7,
        active: true,
        config: { url: "https://parang.example/webhook", content_type: "json" },
        events: ["pull_request", "pull_request_review", "check_run", "check_suite"],
      }),
      stderr: "",
    };
  });

  await gateway.createPullRequestWebhook!(
    { owner: "acme", name: "widget" },
    "https://parang.example/webhook",
    "rotated-secret",
  );

  expect(requests[1]?.args).toEqual(["api", "repos/acme/widget/hooks/7", "--method", "PATCH", "--input", "-"]);
  expect(JSON.parse(requests[1]?.stdin as string).events).toEqual([
    "pull_request",
    "pull_request_review",
    "check_run",
    "check_suite",
  ]);
});

test("webhook reconciliation recognizes policy events in any order", async () => {
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    if (input.args[1] === "repos/acme/widget/hooks?per_page=100") {
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          [
            {
              id: 8,
              active: true,
              config: { url: "https://parang.example/webhook" },
              events: ["pull_request_review", "pull_request"],
            },
          ],
        ]),
        stderr: "",
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        id: 8,
        active: true,
        config: { url: "https://parang.example/webhook", content_type: "json" },
        events: ["pull_request", "pull_request_review", "check_run", "check_suite"],
      }),
      stderr: "",
    };
  });

  await gateway.createPullRequestWebhook!(
    { owner: "acme", name: "widget" },
    "https://parang.example/webhook",
    "secret",
  );

  expect(request?.args).toEqual(["api", "repos/acme/widget/hooks/8", "--method", "PATCH", "--input", "-"]);
});

test("webhook reconciliation fails closed for duplicate or malformed event subscriptions", async () => {
  const duplicate = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([
      [
        {
          id: 7,
          active: true,
          config: { url: "https://parang.example/webhook" },
          events: ["pull_request", "pull_request_review"],
        },
        {
          id: 8,
          active: true,
          config: { url: "https://parang.example/webhook" },
          events: ["pull_request_review", "pull_request"],
        },
      ],
    ]),
    stderr: "",
  }));
  await expect(
    duplicate.createPullRequestWebhook!({ owner: "acme", name: "widget" }, "https://parang.example/webhook", "secret"),
  ).rejects.toThrow("Multiple matching pull request webhooks");

  const malformed = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([
      [
        {
          id: 7,
          active: true,
          config: { url: "https://parang.example/webhook" },
          events: ["pull_request", null],
        },
      ],
    ]),
    stderr: "",
  }));
  await expect(
    malformed.createPullRequestWebhook!({ owner: "acme", name: "widget" }, "https://parang.example/webhook", "secret"),
  ).rejects.toThrow("events must be an array of strings");
});

test("review gateway accepts the REST review shape and rejects incomplete review records", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([
      [
        {
          id: 1,
          state: "APPROVED",
          commit_id: "a".repeat(40),
          submitted_at: "2026-08-20T00:00:00Z",
          user: { login: "reviewer" },
        },
      ],
      [
        {
          id: 2,
          state: "APPROVED",
          commit_id: "b".repeat(40),
          submitted_at: "2026-08-20T00:01:00Z",
          user: { login: "reviewer" },
        },
      ],
    ]),
    stderr: "",
  }));
  await expect(gateway.getPullRequestReviews!({ owner: "acme", repo: "widget", number: 42 })).resolves.toEqual([
    { id: 1, state: "APPROVED", commitId: "a".repeat(40), login: "reviewer", submittedAt: "2026-08-20T00:00:00Z" },
    { id: 2, state: "APPROVED", commitId: "b".repeat(40), login: "reviewer", submittedAt: "2026-08-20T00:01:00Z" },
  ]);

  const malformed = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([[{ id: 1, state: "APPROVED", user: { login: "reviewer" } }]]),
    stderr: "",
  }));
  await expect(malformed.getPullRequestReviews!({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow(
    "commit_id",
  );
});

test("exact-head authority ignores old-head reviews and remains idempotent for the current assignment", () => {
  const head = "b".repeat(40);
  const requestEpoch = "2026-08-24T14:50:19Z";
  expect(
    resolveReviewRequestAuthority({
      repositoryIdentity: "acme/widget",
      viewerLogin: "snowykr",
      pullRequestNumber: 4922,
      headSha: head,
      requestedPullRequests: [
        { number: 4922, headSha: head, baseSha: "c".repeat(40), requestedReviewers: ["snowykr"] },
      ],
      requests: [{ login: "snowykr", requestedAt: requestEpoch }],
      reviews: [
        {
          id: 10,
          state: "CHANGES_REQUESTED",
          commitId: "d".repeat(40),
          login: "snowykr",
          submittedAt: "2026-08-24T22:41:49Z",
        },
      ],
    }),
  ).toEqual({ kind: "requested", requestEpoch, reason: "no_current_head_review" });
});

test("exact-head authority accepts a direct assignment when GitHub omits its timeline event", () => {
  const head = "b".repeat(40);
  const base = {
    repositoryIdentity: "acme/widget",
    viewerLogin: "snowykr",
    pullRequestNumber: 7,
    headSha: head,
    requestedPullRequests: [{ number: 7, headSha: head, baseSha: "c".repeat(40), requestedReviewers: ["snowykr"] }],
    requests: [],
  } as const;
  const assignedWithoutEvent = resolveReviewRequestAuthority({ ...base, reviews: [] });
  expect(assignedWithoutEvent).toEqual({
    kind: "requested",
    requestEpoch: "1970-01-01T00:00:00.05354606779474172477Z",
    reason: "assigned_without_request_event",
  });
  expect(resolveReviewRequestAuthority({ ...base, reviews: [] })).toEqual(assignedWithoutEvent);
  expect(resolveReviewRequestAuthority({ ...base, repositoryIdentity: "acme/other", reviews: [] })).not.toEqual(
    assignedWithoutEvent,
  );
  const otherHead = "d".repeat(40);
  expect(
    resolveReviewRequestAuthority({
      ...base,
      headSha: otherHead,
      requestedPullRequests: [{ ...base.requestedPullRequests[0], headSha: otherHead }],
      reviews: [],
    }),
  ).not.toEqual(assignedWithoutEvent);
  expect(
    resolveReviewRequestAuthority({
      ...base,
      reviews: [{ id: 10, state: "APPROVED", commitId: head, login: "snowykr", submittedAt: "2026-08-24T22:00:00Z" }],
    }),
  ).toEqual({
    kind: "requested",
    requestEpoch: "1970-01-01T00:00:00.05354606779474172477Z",
    reason: "current_head_review_unmatched",
  });
});

test("exact-head authority preserves request epochs across later reviews and honors latest dismissal", () => {
  const head = "b".repeat(40);
  const base = {
    repositoryIdentity: "acme/widget",
    viewerLogin: "snowykr",
    pullRequestNumber: 7,
    headSha: head,
    requestedPullRequests: [{ number: 7, headSha: head, baseSha: "c".repeat(40), requestedReviewers: ["SNOWYKR"] }],
  } as const;
  const review = { id: 10, state: "APPROVED", commitId: head, login: "snowykr", submittedAt: "2026-08-24T22:00:00Z" };
  expect(
    resolveReviewRequestAuthority({
      ...base,
      requests: [{ login: "snowykr", requestedAt: "2026-08-24T21:00:00Z" }],
      reviews: [review],
    }),
  ).toEqual({
    kind: "requested",
    requestEpoch: "2026-08-24T21:00:00Z",
    reason: "current_head_review_unmatched",
  });
  expect(
    resolveReviewRequestAuthority({
      ...base,
      requests: [{ login: "snowykr", requestedAt: "2026-08-24T23:00:00Z" }],
      reviews: [review],
    }),
  ).toEqual({
    kind: "requested",
    requestEpoch: "2026-08-24T23:00:00Z",
    reason: "current_head_review_unmatched",
  });
  expect(
    resolveReviewRequestAuthority({
      ...base,
      requests: [{ login: "snowykr", requestedAt: "2026-08-24T21:00:00Z" }],
      reviews: [review, { ...review, id: 11, state: "DISMISSED" }],
    }),
  ).toEqual({ kind: "requested", requestEpoch: "2026-08-24T21:00:00Z", reason: "current_head_review_dismissed" });
  expect(
    resolveReviewRequestAuthority({
      ...base,
      requests: [{ login: "snowykr", requestedAt: "2026-08-24T21:00:00Z" }],
      reviews: [review, { ...review, id: 11, state: "DISMISSED", submittedAt: "invalid" }],
    }),
  ).toEqual({
    kind: "requested",
    requestEpoch: "2026-08-24T21:00:00Z",
    reason: "current_head_review_dismissed",
  });
});

test("exact-head authority requires direct viewer assignment", () => {
  const head = "b".repeat(40);
  const input = {
    repositoryIdentity: "acme/widget",
    viewerLogin: "snowykr",
    pullRequestNumber: 7,
    headSha: head,
    requests: [{ login: "snowykr", requestedAt: "2026-08-24T21:00:00Z" }],
    reviews: [],
  } as const;
  expect(
    resolveReviewRequestAuthority({
      ...input,
      requestedPullRequests: [
        { number: 7, headSha: head, baseSha: "c".repeat(40), requestedReviewers: ["someone-else"] },
      ],
    }),
  ).toEqual({ kind: "not_requested", reason: "viewer_not_assigned" });
  expect(
    resolveReviewRequestAuthority({
      ...input,
      requestedPullRequests: [{ number: 7, headSha: head, baseSha: "c".repeat(40) }],
    }),
  ).toEqual({ kind: "not_requested", reason: "viewer_not_assigned" });
});
test("pull request commit SHA gateway preserves order and fails closed on malformed or oversized history", async () => {
  const expected = ["a".repeat(40), "b".repeat(40)];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    if (input.args[1] === "repos/acme/widget/pulls/42")
      return { exitCode: 0, stdout: JSON.stringify({ commits: 2 }), stderr: "" };
    return { exitCode: 0, stdout: JSON.stringify([[{ sha: expected[0] }], [{ sha: expected[1] }]]), stderr: "" };
  });
  await expect(gateway.getPullRequestCommitShas!({ owner: "acme", repo: "widget", number: 42 })).resolves.toEqual(
    expected,
  );

  const malformed = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => ({
    exitCode: 0,
    stdout:
      input.args[1] === "repos/acme/widget/pulls/42"
        ? JSON.stringify({ commits: 1 })
        : JSON.stringify([[{ sha: "not-a-sha" }]]),
    stderr: "",
  }));
  await expect(malformed.getPullRequestCommitShas!({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow(
    "Git commit ID",
  );

  const empty = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => ({
    exitCode: 0,
    stdout: input.args[1] === "repos/acme/widget/pulls/42" ? JSON.stringify({ commits: 0 }) : JSON.stringify([[]]),
    stderr: "",
  }));
  await expect(empty.getPullRequestCommitShas!({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow(
    "commit history is empty",
  );

  const oversized = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ commits: 251 }),
    stderr: "",
  }));
  await expect(oversized.getPullRequestCommitShas!({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow(
    "250-commit",
  );
});
test("review request timeline preserves reviewer and request timestamp", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([
      [
        { event: "review_requested", created_at: "2026-08-20T00:02:00Z", requested_reviewer: { login: "reviewer" } },
        { event: "commented", created_at: "2026-08-20T00:03:00Z" },
      ],
    ]),
    stderr: "",
  }));

  await expect(gateway.getPullRequestReviewRequests!({ owner: "acme", repo: "widget", number: 42 })).resolves.toEqual([
    { login: "reviewer", requestedAt: "2026-08-20T00:02:00Z" },
  ]);
});
test("review request history limit counts authority events rather than unrelated timeline activity", async () => {
  const unrelated = Array.from({ length: 1_001 }, (_, id) => ({
    id,
    event: "commented",
    created_at: "2026-08-20T00:01:00Z",
  }));
  const request = {
    event: "review_requested",
    created_at: "2026-08-20T00:02:00Z",
    requested_reviewer: { login: "reviewer" },
  };
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([[...unrelated, request]]),
    stderr: "",
  }));
  await expect(gateway.getPullRequestReviewRequests!({ owner: "acme", repo: "widget", number: 42 })).resolves.toEqual([
    { login: "reviewer", requestedAt: "2026-08-20T00:02:00Z" },
  ]);

  const oversized = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([Array.from({ length: 1_001 }, () => request)]),
    stderr: "",
  }));
  await expect(oversized.getPullRequestReviewRequests!({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow(
    "review-request history exceeds the supported limit",
  );
});
test("preflight accepts ruleset-only required checks when classic protection is absent", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (request) => {
    const endpoint = request.args[1];
    if (endpoint === "user") return { exitCode: 0, stdout: JSON.stringify({ id: 123, login: "owner" }), stderr: "" };
    if (endpoint === "repos/acme/widget")
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          default_branch: "main",
          allow_squash_merge: true,
          allow_merge_commit: false,
          allow_rebase_merge: false,
        }),
        stderr: "",
      };
    if (endpoint === "repos/acme/widget/collaborators/owner/permission")
      return { exitCode: 0, stdout: JSON.stringify({ permission: "admin" }), stderr: "" };
    if (endpoint === "repos/acme/widget/branches/main/protection")
      return { exitCode: 404, stdout: "", stderr: "HTTP 404 Not Found" };
    if (endpoint === "repos/acme/widget/rules/branches/main?per_page=100")
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Rules CI" }] } }],
        ]),
        stderr: "",
      };
    throw new Error(`Unexpected gh endpoint: ${endpoint}`);
  });

  await expect(
    gateway.preflightRepository!({ owner: "acme", name: "widget", defaultBranch: "main" }),
  ).resolves.toMatchObject({ requiredChecks: ["Rules CI"] });
});
test("preflight permits no merge method only for review-only repositories", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (request) => {
    const endpoint = request.args[1];
    if (endpoint === "user") return { exitCode: 0, stdout: JSON.stringify({ id: 123, login: "owner" }), stderr: "" };
    if (endpoint === "repos/acme/widget")
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          default_branch: "main",
          allow_squash_merge: false,
          allow_merge_commit: false,
          allow_rebase_merge: false,
        }),
        stderr: "",
      };
    if (endpoint === "repos/acme/widget/collaborators/owner/permission")
      return { exitCode: 0, stdout: JSON.stringify({ permission: "admin" }), stderr: "" };
    if (endpoint === "repos/acme/widget/branches/main/protection")
      return { exitCode: 404, stdout: "", stderr: "HTTP 404 Not Found" };
    if (endpoint === "repos/acme/widget/rules/branches/main?per_page=100")
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Rules CI" }] } }],
        ]),
        stderr: "",
      };
    throw new Error(`Unexpected gh endpoint: ${endpoint}`);
  });
  const repository = { owner: "acme", name: "widget", defaultBranch: "main" };
  await expect(gateway.preflightRepository!(repository)).resolves.toMatchObject({ requiredChecks: expect.any(Array) });
});
test("open PR discovery retains assigned and unassigned PRs and deduplicates repeated items", async () => {
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    return {
      exitCode: 0,
      stdout: JSON.stringify([
        {
          number: 2,
          user: { login: "contributor" },
          head: { sha: "a".repeat(40) },
          base: { sha: "b".repeat(40) },
          requested_reviewers: [{ login: "reviewer" }],
        },
        {
          number: 2,
          user: { login: "contributor" },
          head: { sha: "a".repeat(40) },
          base: { sha: "b".repeat(40) },
          requested_reviewers: [{ login: "reviewer" }],
        },
        {
          number: 1,
          user: { login: "reviewer" },
          head: { sha: "c".repeat(40) },
          base: { sha: "d".repeat(40) },
          draft: true,
          requested_reviewers: [],
        },
      ]),
      stderr: "",
    };
  });
  await expect(gateway.listOpenPullRequests!({ owner: "acme", repo: "widget" })).resolves.toEqual([
    {
      number: 2,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      authorLogin: "contributor",
      requestedReviewers: ["reviewer"],
      draft: false,
    },
    {
      number: 1,
      headSha: "c".repeat(40),
      baseSha: "d".repeat(40),
      authorLogin: "reviewer",
      requestedReviewers: [],
      draft: true,
    },
  ]);
  expect(request?.args).toEqual(["api", "repos/acme/widget/pulls?state=open&per_page=100&page=1", "--method", "GET"]);
  expect(request?.env.GH_TOKEN).toBe("test-token");
});

test("open PR discovery retains unassigned page-one items while paginating", async () => {
  const calls: string[] = [];
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    number: index + 1,
    user: { login: "contributor" },
    head: { sha: (index + 1).toString(16).padStart(40, "0") },
    base: { sha: "b".repeat(40) },
    requested_reviewers: [],
    requested_teams: [],
  }));
  const pageTwo = [
    {
      number: 101,
      user: { login: "reviewer" },
      head: { sha: "a".repeat(40) },
      base: { sha: "b".repeat(40) },
      requested_reviewers: [{ login: "reviewer" }],
    },
  ];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    const endpoint = input.args[1] ?? "";
    calls.push(endpoint);
    if (endpoint.endsWith("page=1")) return { exitCode: 0, stdout: JSON.stringify(pageOne), stderr: "" };
    if (endpoint.endsWith("page=2")) return { exitCode: 0, stdout: JSON.stringify(pageTwo), stderr: "" };
    throw new Error(`unexpected page: ${endpoint}`);
  });

  await expect(gateway.listOpenPullRequests!({ owner: "acme", repo: "widget" })).resolves.toEqual([
    ...pageOne.map((pull) => ({
      number: pull.number,
      headSha: pull.head.sha,
      baseSha: pull.base.sha,
      authorLogin: "contributor",
      requestedReviewers: [],
      draft: false,
    })),
    {
      number: 101,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      authorLogin: "reviewer",
      requestedReviewers: ["reviewer"],
      draft: false,
    },
  ]);
  expect(calls).toEqual([
    "repos/acme/widget/pulls?state=open&per_page=100&page=1",
    "repos/acme/widget/pulls?state=open&per_page=100&page=2",
  ]);
});

test("open PR discovery returns every pull request beyond the 25th", async () => {
  const open = Array.from({ length: 30 }, (_, index) => ({
    number: index + 1,
    user: { login: "contributor" },
    head: { sha: (index + 1).toString(16).padStart(40, "0") },
    base: { sha: "b".repeat(40) },
    requested_reviewers: index % 2 === 0 ? [{ login: "reviewer" }] : [],
  }));
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify(open),
    stderr: "",
  }));

  const discovered = await gateway.listOpenPullRequests!({ owner: "acme", repo: "widget" });

  expect(discovered.map((pullRequest) => pullRequest.number)).toEqual(open.map((pull) => pull.number));
  expect(discovered[29]).toEqual({
    number: 30,
    headSha: open[29]!.head.sha,
    baseSha: "b".repeat(40),
    authorLogin: "contributor",
    requestedReviewers: [],
    draft: false,
  });
});

test("open PR discovery fails visibly when bounded REST pagination overflows", async () => {
  const fullPage = Array.from({ length: 100 }, (_, index) => ({
    number: index + 1,
    user: { login: "contributor" },
    head: { sha: (index + 1).toString(16).padStart(40, "0") },
    base: { sha: "b".repeat(40) },
    requested_reviewers: [],
    requested_teams: [],
  }));
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify(fullPage),
    stderr: "",
  }));
  await expect(gateway.listOpenPullRequests!({ owner: "acme", repo: "widget" })).rejects.toThrow(
    "pagination exceeded the supported page limit",
  );

  const oversized = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([...fullPage, { ...fullPage[0], number: 101 }]),
    stderr: "",
  }));
  await expect(oversized.listOpenPullRequests!({ owner: "acme", repo: "widget" })).rejects.toThrow(
    "page exceeds the supported page size",
  );
});

test("open PR discovery rejects malformed response shapes", async () => {
  const malformed = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([
      {
        number: 0,
        head: { sha: "a".repeat(40) },
        base: { sha: "b".repeat(40) },
        requested_reviewers: [{ login: "reviewer" }],
      },
    ]),
    stderr: "",
  }));
  await expect(malformed.listOpenPullRequests!({ owner: "acme", repo: "widget" })).rejects.toThrow("positive integer");

  const unknown = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ number: 1 }),
    stderr: "",
  }));
  await expect(unknown.listOpenPullRequests!({ owner: "acme", repo: "widget" })).rejects.toThrow(
    "REST open pull requests JSON must be an array",
  );
});

test("open PR discovery returns an empty result", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: "[]",
    stderr: "",
  }));
  await expect(gateway.listOpenPullRequests!({ owner: "acme", repo: "widget" })).resolves.toEqual([]);
});

test("open pull request numbers page through every open pull request, requested or not", async () => {
  const calls: string[] = [];
  const pageOne = Array.from({ length: 100 }, (_, index) => ({ number: index + 1, requested_reviewers: [] }));
  const pageTwo = [{ number: 101 }, { number: 102 }];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (request) => {
    calls.push(request.args[1]!);
    return { exitCode: 0, stdout: JSON.stringify(calls.length === 1 ? pageOne : pageTwo), stderr: "" };
  });
  const numbers = await gateway.listOpenPullRequestNumbers!({ owner: "acme", repo: "widget" });
  expect(numbers).toHaveLength(102);
  expect(numbers.at(-1)).toBe(102);
  expect(calls).toEqual([
    "repos/acme/widget/pulls?state=open&per_page=100&page=1",
    "repos/acme/widget/pulls?state=open&per_page=100&page=2",
  ]);
});
