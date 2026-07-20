import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createGhGateway, githubUserEnvironment } from "../src/github-user/gh-gateway.js";
import { mergeExactHead } from "../src/github-user/merge.js";
import type { CommandRequest } from "../src/github-user/types.js";
import { githubCloneUrl } from "../src/workspace/clone.js";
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
  expect(request?.args).toContain("--required");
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

test("merge invokes gh with the exact head pin and no forbidden flags", async () => {
  let request: CommandRequest | undefined;
  const result = await mergeExactHead({ kind: "github_user", token: "test-token" }, async (input) => {
    request = input;
    return { exitCode: 0, stdout: "merged", stderr: "" };
  }, { owner: "acme", repo: "widget", number: 42, headSha: "a".repeat(40) }, "SQUASH", {});
  expect(result).toEqual({ status: "merged", stdout: "merged" });
  expect(request?.args).toEqual(["pr", "merge", "42", "--repo", "acme/widget", "--squash", "--match-head-commit", "a".repeat(40)]);
  expect(request?.args).not.toContain("--auto");
  expect(request?.args).not.toContain("--delete-branch");
  expect(request?.args).not.toContain("--admin");
});
test("merge returns known rejections without probing post-state", async () => {
  let calls = 0;
  const result = await mergeExactHead({ kind: "github_user", token: "test-token" }, async () => {
    calls += 1;
    return { exitCode: 1, stdout: "", stderr: "pull request is not mergeable" };
  }, { owner: "acme", repo: "widget", number: 42, headSha: "a".repeat(40) }, "SQUASH", {});
  expect(result).toEqual({ status: "rejected", exitCode: 1, stderr: "pull request is not mergeable" });
  expect(calls).toBe(1);
});

test("merge treats transport failures as ambiguous without probing post-state", async () => {
  let calls = 0;
  const result = await mergeExactHead({ kind: "github_user", token: "test-token" }, async () => {
    calls += 1;
    return { exitCode: null, stdout: "", stderr: "connection reset" };
  }, { owner: "acme", repo: "widget", number: 42, headSha: "a".repeat(40) }, "SQUASH", {});
  expect(result).toEqual({ status: "ambiguous", exitCode: null, stdout: "", stderr: "connection reset" });
  expect(calls).toBe(1);
});

test("merge confirms a merged exact head after an unknown failure", async () => {
  const result = await mergeExactHead({ kind: "github_user", token: "test-token" }, async (request) => {
    if (request.args[1] === "merge") return { exitCode: 1, stdout: "timed out", stderr: "server error" };
    return { exitCode: 0, stdout: JSON.stringify({ state: "MERGED", headRefOid: "A".repeat(40) }), stderr: "" };
  }, { owner: "acme", repo: "widget", number: 42, headSha: "a".repeat(40) }, "SQUASH", {});
  expect(result).toEqual({ status: "merged", stdout: "timed out" });
});

test("merge fails closed when its post-state is malformed", async () => {
  const result = await mergeExactHead({ kind: "github_user", token: "test-token" }, async (request) => {
    if (request.args[1] === "merge") return { exitCode: 1, stdout: "timed out", stderr: "server error" };
    return { exitCode: 0, stdout: "{", stderr: "" };
  }, { owner: "acme", repo: "widget", number: 42, headSha: "a".repeat(40) }, "SQUASH", {});
  expect(result).toEqual({ status: "ambiguous", exitCode: 0, stdout: "timed out", stderr: "" });
});
test("GitHub user authentication is authoritative and merge methods remain explicit", async () => {
  const environment = githubUserEnvironment(
    { kind: "github_user", token: "authoritative-token", login: "owner" },
    { GH_TOKEN: "wrong-token", GITHUB_TOKEN: "wrong-token", PATH: "/bin" },
  );
  expect(environment).toEqual({ PATH: "/bin", GH_TOKEN: "authoritative-token" });

  const gateway = createGhGateway({ kind: "github_user", token: "authoritative-token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ login: "other-user" }),
    stderr: "",
  }));
  await expect(gateway.verifyUser("owner")).rejects.toThrow("different login");

  let request: CommandRequest | undefined;
  await mergeExactHead({ kind: "github_user", token: "authoritative-token" }, async (input) => {
    request = input;
    return { exitCode: 0, stdout: "", stderr: "" };
  }, { owner: "acme", repo: "widget", number: 42, headSha: "a".repeat(40) }, "REBASE");
  expect(request?.args).toContain("--rebase");
});
test("GHES credentials bind clone and gh commands to the configured host", async () => {
  const credential = { kind: "github_user" as const, token: "test-token", host: "github.example.test" };
  expect(githubCloneUrl({ owner: "acme", repo: "widget" }, credential.host)).toBe("https://github.example.test/acme/widget.git");

  let request: CommandRequest | undefined;
  await mergeExactHead(credential, async (input) => {
    request = input;
    return { exitCode: 0, stdout: "", stderr: "" };
  }, { owner: "acme", repo: "widget", number: 42, headSha: "a".repeat(40) }, "SQUASH");
  expect(request?.env.GH_HOST).toBe("github.example.test");
  expect(request?.args).toContain("--repo");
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
  await expect(gateway.preflightRepository!({ ...repository, mergeMode: "review_only" })).resolves.toMatchObject({ mergeMethods: [] });
  await expect(gateway.preflightRepository!({ ...repository, mergeMode: "auto" })).rejects.toThrow("no enabled merge method");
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
