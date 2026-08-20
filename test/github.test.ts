import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import type { CommandRequest } from "../src/github-user/types.js";
import { verifyGitHubWebhook } from "../src/github-user/webhooks.js";

test("webhooks require a valid raw-body HMAC before parsing", () => {
  const body = new TextEncoder().encode('{"action":"opened"}');
  const signature = `sha256=${createHmac("sha256", "test-secret").update(body).digest("hex")}`;
  expect(verifyGitHubWebhook(body, {
    "x-github-event": "pull_request", "x-github-delivery": "delivery-1", "x-hub-signature-256": signature,
  }, "test-secret").payload).toEqual({ action: "opened" });
  expect(() => verifyGitHubWebhook(body, {
    "x-github-event": "pull_request", "x-github-delivery": "delivery-1", "x-hub-signature-256": "sha256=bad",
  }, "test-secret")).toThrow("Invalid GitHub webhook signature");
});

test("pending pull request checks are parsed from gh exit code 8 output", async () => {
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    return {
      exitCode: 8,
      stdout: JSON.stringify([{ name: "Test", state: "PENDING", bucket: "pending", link: null, workflow: "CI" }]),
      stderr: "",
    };
  });

  await expect(gateway.getPullRequestChecks!({
    owner: "acme",
    repo: "widget",
    number: 42,
  })).resolves.toEqual([{ name: "Test", state: "PENDING", bucket: "pending", link: null, workflow: "CI" }]);
  expect(request?.args).not.toContain("--required");
});
test("pull request author data is required for self-review safety", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ number: 42, headRefOid: "a".repeat(40), baseRefOid: "b".repeat(40), baseRefName: "main", title: "PR", body: "", state: "OPEN", isDraft: false, mergeable: "MERGEABLE" }),
    stderr: "",
  }));

  await expect(gateway.getPullRequest({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow();
});
test("no required checks reported yet are treated as an empty check list", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "no required checks reported on the 'develop' branch",
  }));

  await expect(gateway.getPullRequestChecks!({
    owner: "acme",
    repo: "widget",
    number: 42,
  })).resolves.toEqual([]);
});
test("unrelated gh exit code 1 check failures are rejected", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "HTTP 401: Bad credentials",
  }));

  await expect(gateway.getPullRequestChecks!({
    owner: "acme",
    repo: "widget",
    number: 42,
  })).rejects.toThrow("Bad credentials");
});
test("no-required-checks response with stdout is rejected as malformed", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 1,
    stdout: "not JSON",
    stderr: "no required checks reported on the 'develop' branch",
  }));

  await expect(gateway.getPullRequestChecks!({
    owner: "acme",
    repo: "widget",
    number: 42,
  })).rejects.toThrow("no required checks");
});
test("webhook creation sends its secret only in the JSON stdin body", async () => {
  const secret = "webhook-secret";
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    if (input.args[1] === "repos/acme/widget/hooks?per_page=100") {
      return { exitCode: 0, stdout: "[]", stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        id: 7,
        active: true,
        config: { url: "https://parang.example/webhook" },
        events: ["pull_request", "pull_request_review"],
      }),
      stderr: "",
    };
  });

  await gateway.createPullRequestWebhook!({ owner: "acme", name: "widget" }, "https://parang.example/webhook", secret);

  expect(request?.args).toEqual(["api", "repos/acme/widget/hooks", "--method", "POST", "--input", "-"]);
  expect(request?.args.join("\0")).not.toContain(secret);
  expect(JSON.parse(request?.stdin as string)).toEqual({
    name: "web",
    active: true,
    events: ["pull_request", "pull_request_review"],
    config: { url: "https://parang.example/webhook", secret, content_type: "json" },
  });
});
test("webhook reconciliation updates a pull-request-only hook with both policy events", async () => {
  const requests: CommandRequest[] = [];
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    requests.push(input);
    if (input.args[1] === "repos/acme/widget/hooks?per_page=100") {
      return { exitCode: 0, stdout: JSON.stringify([[{
        id: 7, active: true, config: { url: "https://parang.example/webhook" }, events: ["pull_request"],
      }]]), stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        id: 7, active: true, config: { url: "https://parang.example/webhook" }, events: ["pull_request", "pull_request_review"],
      }),
      stderr: "",
    };
  });

  await gateway.createPullRequestWebhook!({ owner: "acme", name: "widget" }, "https://parang.example/webhook", "rotated-secret");

  expect(requests[1]?.args).toEqual(["api", "repos/acme/widget/hooks/7", "--method", "PATCH", "--input", "-"]);
  expect(JSON.parse(requests[1]?.stdin as string).events).toEqual(["pull_request", "pull_request_review"]);
});

test("webhook reconciliation recognizes policy events in any order", async () => {
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    if (input.args[1] === "repos/acme/widget/hooks?per_page=100") {
      return { exitCode: 0, stdout: JSON.stringify([[{
        id: 8, active: true, config: { url: "https://parang.example/webhook" }, events: ["pull_request_review", "pull_request"],
      }]]), stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        id: 8, active: true, config: { url: "https://parang.example/webhook" }, events: ["pull_request", "pull_request_review"],
      }),
      stderr: "",
    };
  });

  await gateway.createPullRequestWebhook!({ owner: "acme", name: "widget" }, "https://parang.example/webhook", "secret");

  expect(request?.args).toEqual(["api", "repos/acme/widget/hooks/8", "--method", "PATCH", "--input", "-"]);
});

test("webhook reconciliation fails closed for duplicate or malformed event subscriptions", async () => {
  const duplicate = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([[
      { id: 7, active: true, config: { url: "https://parang.example/webhook" }, events: ["pull_request", "pull_request_review"] },
      { id: 8, active: true, config: { url: "https://parang.example/webhook" }, events: ["pull_request_review", "pull_request"] },
    ]]),
    stderr: "",
  }));
  await expect(duplicate.createPullRequestWebhook!({ owner: "acme", name: "widget" }, "https://parang.example/webhook", "secret"))
    .rejects.toThrow("Multiple matching pull request webhooks");

  const malformed = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([[{
      id: 7, active: true, config: { url: "https://parang.example/webhook" }, events: ["pull_request", null],
    }]]),
    stderr: "",
  }));
  await expect(malformed.createPullRequestWebhook!({ owner: "acme", name: "widget" }, "https://parang.example/webhook", "secret"))
    .rejects.toThrow("events must be an array of strings");
});

test("review gateway accepts the REST review shape and rejects incomplete review records", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([
      [{ id: 1, state: "APPROVED", commit_id: "a".repeat(40), user: { login: "reviewer" } }],
      [{ id: 2, state: "APPROVED", commit_id: "b".repeat(40), user: { login: "reviewer" } }],
    ]),
    stderr: "",
  }));
  await expect(gateway.getPullRequestReviews!({ owner: "acme", repo: "widget", number: 42 }))
    .resolves.toEqual([{ state: "APPROVED", commitId: "b".repeat(40), login: "reviewer" }]);

  const malformed = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0, stdout: JSON.stringify([[{ id: 1, state: "APPROVED", user: { login: "reviewer" } }]]), stderr: "",
  }));
  await expect(malformed.getPullRequestReviews!({ owner: "acme", repo: "widget", number: 42 })).rejects.toThrow("commit_id");
});
test("preflight accepts ruleset-only required checks when classic protection is absent", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (request) => {
    const endpoint = request.args[1];
    if (endpoint === "user") return { exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" };
    if (endpoint === "repos/acme/widget") return { exitCode: 0, stdout: JSON.stringify({ default_branch: "main", allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false }), stderr: "" };
    if (endpoint === "repos/acme/widget/collaborators/owner/permission") return { exitCode: 0, stdout: JSON.stringify({ permission: "admin" }), stderr: "" };
    if (endpoint === "repos/acme/widget/branches/main/protection") return { exitCode: 404, stdout: "", stderr: "HTTP 404 Not Found" };
    if (endpoint === "repos/acme/widget/rules/branches/main?per_page=100") return { exitCode: 0, stdout: JSON.stringify([[{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Rules CI" }] } }]]), stderr: "" };
    throw new Error(`Unexpected gh endpoint: ${endpoint}`);
  });

  await expect(gateway.preflightRepository!({ owner: "acme", name: "widget", defaultBranch: "main" }))
    .resolves.toMatchObject({ requiredChecks: ["Rules CI"] });
});
test("preflight permits no merge method only for review-only repositories", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (request) => {
    const endpoint = request.args[1];
    if (endpoint === "user") return { exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" };
    if (endpoint === "repos/acme/widget") return { exitCode: 0, stdout: JSON.stringify({ default_branch: "main", allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: false }), stderr: "" };
    if (endpoint === "repos/acme/widget/collaborators/owner/permission") return { exitCode: 0, stdout: JSON.stringify({ permission: "admin" }), stderr: "" };
    if (endpoint === "repos/acme/widget/branches/main/protection") return { exitCode: 404, stdout: "", stderr: "HTTP 404 Not Found" };
    if (endpoint === "repos/acme/widget/rules/branches/main?per_page=100") return { exitCode: 0, stdout: JSON.stringify([[{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Rules CI" }] } }]]), stderr: "" };
    throw new Error(`Unexpected gh endpoint: ${endpoint}`);
  });
  const repository = { owner: "acme", name: "widget", defaultBranch: "main" };
  await expect(gateway.preflightRepository!(repository)).resolves.toMatchObject({ requiredChecks: expect.any(Array) });
});
test("open pull request discovery paginates and deduplicates repeated items", async () => {
  let request: CommandRequest | undefined;
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    return {
      exitCode: 0,
      stdout: JSON.stringify([
        [{ number: 2, head: { sha: "a".repeat(40) }, base: { sha: "b".repeat(40) } }],
        [{ number: 2, head: { sha: "a".repeat(40) }, base: { sha: "b".repeat(40) } }, { number: 1, head: { sha: "c".repeat(40) }, base: { sha: "d".repeat(40) } }],
      ]),
      stderr: "",
    };
  });
  await expect(gateway.listOpenPullRequests!({ owner: "acme", repo: "widget" })).resolves.toEqual([
    { number: 2, headSha: "a".repeat(40), baseSha: "b".repeat(40) },
    { number: 1, headSha: "c".repeat(40), baseSha: "d".repeat(40) },
  ]);
  expect(request?.args).toEqual(["api", "repos/acme/widget/pulls?state=open&per_page=100", "--method", "GET", "--paginate", "--slurp"]);
  expect(request?.env.GH_TOKEN).toBe("test-token");
});

test("open pull request discovery rejects malformed or unknown response shapes", async () => {
  const malformed = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0, stdout: JSON.stringify([[{ number: 0, head: { sha: "a".repeat(40) }, base: { sha: "b".repeat(40) } }]]), stderr: "",
  }));
  await expect(malformed.listOpenPullRequests!({ owner: "acme", repo: "widget" })).rejects.toThrow("positive integer");

  const unknown = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0, stdout: JSON.stringify([{ number: 1, head: { sha: "a".repeat(40) }, base: { sha: "b".repeat(40) } }]), stderr: "",
  }));
  await expect(unknown.listOpenPullRequests!({ owner: "acme", repo: "widget" })).rejects.toThrow("slurped array");
});

test("open pull request discovery returns an empty paginated result", async () => {
  const gateway = createGhGateway({ kind: "github_user", token: "test-token" }, async () => ({
    exitCode: 0, stdout: "[]", stderr: "",
  }));
  await expect(gateway.listOpenPullRequests!({ owner: "acme", repo: "widget" })).resolves.toEqual([]);
});
