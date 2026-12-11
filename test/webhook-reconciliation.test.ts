import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionRepositoryWebhooks, startRepositoryWebhookConvergence } from "../src/cli/daemon/run.js";
import {
  interpretGitHubCheckRunEvent,
  interpretGitHubCheckSuiteEvent,
  interpretGitHubPullRequestEvent,
} from "../src/cli/main.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { RateLimitGate } from "../src/github-user/rate-limit.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const repository = {
  id: "repo",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  useWebhook: true,
};
const headSha = "a".repeat(40);

test("pull-request action handling filters review requests to the configured viewer", () => {
  const webhook = {
    deliveryId: "pr-1",
    event: "pull_request",
    payload: {
      action: "review_requested",
      repository: { full_name: "acme/widget" },
      requested_reviewer: { login: "reviewer" },
      pull_request: { number: 7, head: { sha: headSha } },
    },
  };
  expect(interpretGitHubPullRequestEvent([repository], webhook, undefined, "other")).toBeUndefined();
  expect(interpretGitHubPullRequestEvent([repository], webhook, undefined, "reviewer")).toMatchObject({
    repositoryId: "repo",
    pullRequestNumber: 7,
    headSha,
  });
});

test("self-authored pull-request payloads carry transport identity, never automatic admission authority", () => {
  for (const action of ["opened", "reopened", "ready_for_review", "edited", "review_request_removed"]) {
    const observation = interpretGitHubPullRequestEvent(
      [repository],
      {
        deliveryId: `self-${action}`,
        event: "pull_request",
        payload: {
          action,
          repository: { full_name: "acme/widget" },
          requested_reviewer: { login: "reviewer" },
          pull_request: {
            number: 7,
            head: { sha: headSha },
            draft: false,
            user: { id: 101, login: "reviewer" },
            requestAuthority: "auto_self",
            requestEpoch: "2026-09-01T00:00:00.000Z",
          },
        },
      },
      undefined,
      "reviewer",
    );
    expect(observation).toEqual({ repositoryId: "repo", pullRequestNumber: 7, headSha, status: "PENDING" });
  }
});

test("check events associate only by an exact head SHA", () => {
  const suite = {
    deliveryId: "suite-1",
    event: "check_suite",
    payload: { action: "completed", repository: { full_name: "acme/widget" }, check_suite: { head_sha: headSha } },
  };
  const run = {
    deliveryId: "run-1",
    event: "check_run",
    payload: {
      action: "completed",
      repository: { full_name: "acme/widget" },
      check_run: { head_sha: headSha, pull_requests: [] },
    },
  };
  expect(interpretGitHubCheckSuiteEvent([repository], suite)).toEqual({ repositoryId: "repo", headSha });
  expect(interpretGitHubCheckRunEvent([repository], run)).toEqual({ repositoryId: "repo", headSha });
  expect(
    interpretGitHubCheckSuiteEvent([repository], {
      ...suite,
      payload: { ...suite.payload, check_suite: { head_sha: "b".repeat(40) } },
    }),
  ).toMatchObject({ headSha: "b".repeat(40) });
});

const minute = 60_000;
const startedAt = Date.parse("2026-12-04T02:00:00.000Z");
const webhookUrl = "https://parang.example/webhook";
const webhookSecret = "fixture-webhook-secret";
const githubToken = "fixture-token";
const desiredEvents = ["pull_request", "pull_request_review", "check_run", "check_suite"];

function webhookFixture(
  visibleHookExists = false,
  databasePath = ":memory:",
  githubHost: string | null = "github.com",
  configuredHost?: string,
) {
  let database = new ParangDatabase(databasePath);
  let repositories = new Repositories(database);
  repositories.createRepository({ ...repository, ...(githubHost === null ? {} : { githubHost }) });
  const remote = {
    id: 7,
    exists: visibleHookExists,
    active: true,
    events: [...desiredEvents].reverse(),
    config: { url: webhookUrl, content_type: "json" },
    secret: "unobservable-remote-secret",
    admin: true,
    rejectWrite: false,
    loseCreateResponse: false,
    losePatchResponse: false,
    rejectCreate: false,
    rateLimitPatch: undefined as 403 | 429 | undefined,
    unrelatedId: 0,
    wrongReceipt: "",
    listUnavailable: false,
    deleteMiss: false,
    absentTrackedHookId: 0,
    preflightFailure: "",
    beforeList: async () => {},
    beforeWrite: async () => {},
  };
  const methods: string[] = [];
  const requests: [method: string, endpoint: string][] = [];
  const scopedRequests: string[][] = [];
  const runner: CommandRunner = async ({ args, stdin }) => {
    const method = args[args.indexOf("--method") + 1]!;
    const endpoint = args[1]!;
    methods.push(method);
    requests.push([method, endpoint]);
    const hostnameIndex = args.indexOf("--hostname");
    if (hostnameIndex !== -1) scopedRequests.push([method, endpoint, args[hostnameIndex + 1]!]);
    if (endpoint === "user" && remote.preflightFailure !== "")
      return { exitCode: 1, stdout: "", stderr: `gh: HTTP 403: ${remote.preflightFailure}` };
    if (!remote.admin) return { exitCode: 1, stdout: "", stderr: `gh: Forbidden (HTTP 403): ${webhookSecret}` };
    const response = () => ({ id: remote.id, active: remote.active, events: remote.events, config: remote.config });
    if (method === "GET") {
      expect(endpoint).toBe("repos/acme/widget/hooks?per_page=100");
      await remote.beforeList();
      if (remote.listUnavailable) return { exitCode: 1, stdout: "", stderr: "transport timeout" };
      const hooks = remote.exists ? [response()] : [];
      if (remote.unrelatedId !== 0)
        hooks.push({
          ...response(),
          id: remote.unrelatedId,
          config: { url: "https://other.example/hook", content_type: "json" },
        });
      return { exitCode: 0, stdout: JSON.stringify([hooks]), stderr: "" };
    }
    if (method === "DELETE") {
      if (remote.absentTrackedHookId !== 0 && endpoint === `repos/acme/widget/hooks/${remote.absentTrackedHookId}`)
        return { exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      expect(endpoint).toBe(`repos/acme/widget/hooks/${remote.id}`);
      if (remote.deleteMiss) return { exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      remote.exists = false;
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    await remote.beforeWrite();
    const body = JSON.parse(stdin as string) as {
      active: boolean;
      events: string[];
      config: { url: string; content_type: string; secret: string };
    };
    expect(args).not.toContain(body.config.secret);
    if (remote.rejectWrite)
      return { exitCode: 1, stdout: JSON.stringify(body), stderr: `gh: Not Found (HTTP 404): ${body.config.secret}` };
    if (method === "PATCH" && remote.rateLimitPatch !== undefined) {
      const error = JSON.stringify({ message: "You have exceeded a secondary rate limit." });
      const status = remote.rateLimitPatch;
      const reason = status === 403 ? "Forbidden" : "Too Many Requests";
      const headers = `HTTP/2.0 ${status} ${reason}\nX-Github-Request-Id: C3:D4\r\n\r\n`;
      return {
        exitCode: 1,
        stdout: args.includes("--include") ? headers + error : error,
        stderr: `gh: You have exceeded a secondary rate limit. Retry-After: 60 (HTTP ${status})`,
      };
    }
    if (method === "POST") {
      expect(endpoint).toBe("repos/acme/widget/hooks");
      expect(remote.exists).toBe(false);
      expect(args).toContain("--include");
      if (remote.rejectCreate)
        return {
          exitCode: 1,
          stdout:
            'HTTP/2.0 422 Unprocessable Entity\nX-Github-Request-Id: A1:B2\r\n\r\n{"message":"Validation failed"}',
          stderr: "gh: Validation failed (HTTP 422)",
        };
      remote.id += 1;
    } else {
      expect(method).toBe("PATCH");
      expect(endpoint).toBe(`repos/acme/widget/hooks/${remote.id}`);
      expect(remote.exists).toBe(true);
    }
    remote.exists = true;
    remote.active = body.active;
    remote.events = body.events;
    const { secret, ...config } = body.config;
    remote.config = config;
    remote.secret = secret;
    if ((method === "POST" && remote.loseCreateResponse) || (method === "PATCH" && remote.losePatchResponse))
      return { exitCode: 1, stdout: "", stderr: "connection closed without response" };
    const receipt = response();
    if (remote.wrongReceipt === "id") receipt.id += 1;
    if (remote.wrongReceipt === "unrelated") receipt.id = remote.unrelatedId;
    if (remote.wrongReceipt === "content-type") receipt.config = { ...receipt.config, content_type: "form" };
    if (remote.wrongReceipt === "url") receipt.config = { ...receipt.config, url: "https://other.example/hook" };
    if (remote.wrongReceipt === "inactive") receipt.active = false;
    if (remote.wrongReceipt === "events") receipt.events = receipt.events.slice(1);
    const status = method === "POST" ? "201 Created" : "200 OK";
    const headers = args.includes("--include") ? `HTTP/2.0 ${status}\nX-Github-Request-Id: A1:B2\r\n\r\n` : "";
    return { exitCode: 0, stdout: headers + JSON.stringify(receipt), stderr: "" };
  };
  const createLifecycle = (url = webhookUrl, secret = webhookSecret, gate?: RateLimitGate) =>
    createProductionRepositoryCliApi({
      config: { providers: configuredHost === undefined ? {} : { github: { apiUrl: `https://${configuredHost}` } } },
      repositories,
      gateway: createGhGateway(
        { kind: "github_user", token: githubToken, ...(configuredHost === undefined ? {} : { host: configuredHost }) },
        runner,
        {},
        gate,
      ),
      webhookUrl: url,
      webhookSecret: secret,
    });
  const lifecycle = createLifecycle();
  return {
    get database() {
      return database;
    },
    get repositories() {
      return repositories;
    },
    remote,
    methods,
    requests,
    scopedRequests,
    lifecycle,
    createLifecycle,
    reopen() {
      database.close();
      database = new ParangDatabase(databasePath);
      repositories = new Repositories(database);
    },
    sweep: (api = lifecycle) => provisionRepositoryWebhooks(repositories, api),
    stored: () => repositories.getRepository(repository.id)!,
    close: () => {
      setSystemTime();
      database.close();
    },
  };
}

test("repository preflight errors retain only safe webhook diagnostic facts", async () => {
  const f = webhookFixture();
  const target = { ...repository, id: "other-repo", name: "other", externalId: "acme/other" };
  const unrelatedProviderDetail = "fixture-provider-private-diagnostic";
  try {
    f.remote.preflightFailure = unrelatedProviderDetail;
    await f.lifecycle.add(target);
    expect(f.repositories.getRepository(target.id)).toMatchObject({
      webhookState: "enable_retry",
      webhookLastError: expect.stringContaining("HTTP 403"),
    });
    expect(JSON.stringify(f.repositories.getRepository(target.id))).not.toContain(unrelatedProviderDetail);
    expect(JSON.stringify(f.database.sqlite.query("SELECT detail_json FROM audit_log").all())).not.toContain(
      unrelatedProviderDetail,
    );
    expect(f.methods).toEqual(["GET"]);
  } finally {
    f.close();
  }
});

test("stopping periodic webhook convergence waits for the in-flight outcome", async () => {
  const f = webhookFixture(false);
  const enteringWrite = Promise.withResolvers<void>();
  const finishWrite = Promise.withResolvers<void>();
  const diagnosed: unknown[] = [];
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  f.remote.beforeWrite = async () => {
    enteringWrite.resolve();
    await finishWrite.promise;
  };
  const stop = startRepositoryWebhookConvergence(
    () => (inFlight = f.sweep()),
    1,
    (error) => diagnosed.push(error),
  );
  try {
    await enteringWrite.promise;
    const settled = stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBeFalse();
    finishWrite.resolve();
    await settled;
    expect(f.stored()).toMatchObject({ webhookId: f.remote.id, webhookState: "enabled" });
    expect(f.methods).toEqual(["GET", "POST"]);
    expect(diagnosed).toEqual([]);
  } finally {
    finishWrite.resolve();
    await stop();
    await inFlight;
    f.close();
  }
});

test("scheduled webhook convergence skips short polls, probes visible metadata, and reapplies the secret independently", async () => {
  setSystemTime(startedAt);
  const f = webhookFixture(true);
  try {
    await f.sweep();
    expect(f.methods).toEqual(["GET", "PATCH"]);
    expect(f.remote.secret).toBe(webhookSecret);
    f.repositories.upsertRepository({ ...f.stored(), requiredCiChecks: ["unrelated CI policy"] });
    for (let elapsed = 2; elapsed < 15; elapsed += 2) {
      setSystemTime(startedAt + elapsed * minute);
      await f.sweep();
    }
    expect(f.methods).toEqual(["GET", "PATCH"]);

    f.remote.events.reverse();
    f.remote.secret = "secret-changed-outside-parang";
    setSystemTime(startedAt + 15 * minute);
    await f.sweep();
    expect(f.methods).toEqual(["GET", "PATCH", "GET"]);
    expect(f.remote.secret).toBe("secret-changed-outside-parang");
    setSystemTime(startedAt + 359 * minute);
    await f.sweep();
    expect(f.methods).toEqual(["GET", "PATCH", "GET", "GET"]);
    setSystemTime(startedAt + 360 * minute);
    await f.sweep();
    expect(f.methods).toEqual(["GET", "PATCH", "GET", "GET", "GET", "PATCH"]);
    expect(f.remote.secret).toBe(webhookSecret);
    expect(f.stored()).toMatchObject({ webhookId: 7, webhookState: "enabled", webhookAttempts: 0 });
  } finally {
    f.close();
  }
});

test("scheduled webhook verification repairs visible drift on the tracked hook and recreates a deleted hook", async () => {
  setSystemTime(startedAt);
  const f = webhookFixture();
  try {
    await f.sweep();
    expect(f.methods).toEqual(["GET", "POST"]);
    const originalId = f.remote.id;
    const drifts = [
      () => {
        f.remote.active = false;
      },
      () => {
        f.remote.events = ["pull_request"];
      },
      () => {
        f.remote.events.push("push");
      },
      () => {
        f.remote.config = { url: "https://other.example/drift", content_type: "form" };
      },
      () => {
        f.remote.config.content_type = "form";
      },
    ];
    for (const [i, drift] of drifts.entries()) {
      drift();
      setSystemTime(startedAt + (i + 1) * 15 * minute);
      await f.sweep();
      expect(f.methods.slice(-2)).toEqual(["GET", "PATCH"]);
      expect(f.remote).toMatchObject({
        id: originalId,
        active: true,
        events: desiredEvents,
        config: { url: webhookUrl, content_type: "json" },
      });
      expect(f.stored()).toMatchObject({ webhookId: originalId, webhookState: "enabled" });
    }
    f.remote.exists = false;
    setSystemTime(startedAt + (drifts.length + 1) * 15 * minute);
    await f.sweep();
    expect(f.methods).toEqual(["GET", "POST", ...drifts.flatMap(() => ["GET", "PATCH"]), "GET", "POST"]);
    expect(f.stored()).toMatchObject({ webhookId: originalId + 1, webhookState: "enabled" });
  } finally {
    f.close();
  }
});

test("new secret or URL configuration and explicit ON force immediate webhook application", async () => {
  setSystemTime(startedAt);
  const f = webhookFixture(true);
  try {
    await f.sweep();
    const rotatedSecret = "fixture-rotated-secret";
    await f.sweep(f.createLifecycle(webhookUrl, rotatedSecret));
    expect(f.remote.secret).toBe(rotatedSecret);

    const changedUrl = "https://new.parang.example/webhook";
    const updated = f.createLifecycle(changedUrl, rotatedSecret);
    await f.sweep(updated);
    expect(f.stored()).toMatchObject({ webhookId: 7, webhookUrl: changedUrl, webhookState: "enabled" });
    expect(f.remote.config.url).toBe(changedUrl);
    expect(f.methods).toEqual(["GET", "PATCH", "GET", "PATCH", "GET", "PATCH"]);

    expect(await updated.setUseWebhook!(repository.id, true)).toBe("updated");
    expect(f.methods).toEqual(["GET", "PATCH", "GET", "PATCH", "GET", "PATCH", "GET", "PATCH"]);
  } finally {
    f.close();
  }
});

test("lost webhook admin access stays degraded, retries on a bounded schedule, and allows explicit immediate recovery", async () => {
  setSystemTime(startedAt);
  const f = webhookFixture(true);
  try {
    await f.sweep();
    f.remote.admin = false;
    let attemptAt = startedAt + 15 * minute;
    const retryDelays = [1, 2, 4, 8, 16, 30, 30];
    for (const [i, delay] of retryDelays.entries()) {
      setSystemTime(attemptAt);
      await f.sweep();
      expect(f.stored()).toMatchObject({
        useWebhook: true,
        webhookId: 7,
        webhookState: "enable_retry",
        webhookAttempts: i + 1,
        webhookLastError: expect.stringContaining("repository admin access"),
        webhookNextAttemptAt: new Date(attemptAt + delay * minute).toISOString(),
      });
      attemptAt += delay * minute;
      setSystemTime(attemptAt - 1);
      await f.sweep();
      expect(f.methods).toEqual(["GET", "PATCH", ...Array(i + 1).fill("GET")]);
    }
    expect(f.stored().webhookLastError).not.toContain(webhookSecret);
    expect(JSON.stringify(f.database.sqlite.query("SELECT detail_json FROM audit_log").all())).not.toContain(
      webhookSecret,
    );
    f.remote.admin = true;
    expect(await f.lifecycle.setUseWebhook!(repository.id, true)).toBe("updated");
    expect(f.methods.slice(-2)).toEqual(["GET", "PATCH"]);
    expect(f.stored()).toMatchObject({ webhookId: 7, webhookState: "enabled", webhookAttempts: 0 });
    expect(f.stored().webhookNextAttemptAt).toBeUndefined();
  } finally {
    f.close();
  }
});

test("a rejected tracked PATCH never persists an echoed secret or earns verification credit", async () => {
  setSystemTime(startedAt);
  const f = webhookFixture(true);
  try {
    f.repositories.upsertRepository({ ...f.stored(), webhookId: f.remote.id, webhookUrl });
    f.remote.rejectWrite = true;
    await f.sweep();
    expect(f.methods).toEqual(["GET", "PATCH"]);
    expect(f.stored()).toMatchObject({ webhookState: "enable_retry", webhookAttempts: 1 });
    expect(f.stored().webhookLastError).not.toContain(webhookSecret);
    expect(JSON.stringify(f.database.sqlite.query("SELECT detail_json FROM audit_log").all())).not.toContain(
      webhookSecret,
    );
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
    expect(f.remote.secret).not.toBe(webhookSecret);

    f.remote.rejectWrite = false;
    setSystemTime(startedAt + minute);
    await f.sweep();
    expect(f.methods).toEqual(["GET", "PATCH", "GET", "PATCH"]);
    expect(f.remote.secret).toBe(webhookSecret);
    expect(f.stored()).toMatchObject({ webhookState: "enabled", webhookAttempts: 0 });
  } finally {
    f.close();
  }
});

test("a timed-out webhook list never arms or dispatches a create", async () => {
  const f = webhookFixture();
  try {
    f.remote.listUnavailable = true;
    await f.sweep();
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("updated");
    expect(f.stored().webhookState).toBe("disabled");
    expect(f.methods).toEqual(["GET"]);
  } finally {
    f.close();
  }
});

test("a DELETE 404 retains the exact handle until an authorized list confirms absence", async () => {
  const f = webhookFixture();
  try {
    await f.sweep();
    const id = f.remote.id;
    f.remote.deleteMiss = true;
    f.remote.listUnavailable = true;
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.stored()).toMatchObject({ webhookId: id, webhookState: "cleanup_pending" });
    f.remote.listUnavailable = false;
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.stored()).toMatchObject({ webhookId: id, webhookState: "cleanup_pending" });
    f.remote.exists = false;
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("updated");
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.stored().webhookState).toBe("disabled");
    expect(f.methods).toEqual(["GET", "POST", "DELETE", "GET", "DELETE", "GET", "DELETE", "GET"]);
  } finally {
    f.close();
  }
});

test.each(["POST", "PATCH"] as const)("quota refusal after LIST releases reserved webhook %s", async (method) => {
  setSystemTime(startedAt);
  const f = webhookFixture(method === "PATCH");
  const gate = new RateLimitGate();
  const lifecycle = f.createLifecycle(webhookUrl, webhookSecret, gate);
  try {
    let reopensAt = 0;
    f.remote.beforeList = async () => {
      reopensAt = gate.recordBlocked("rest_primary");
    };
    await f.sweep(lifecycle);
    expect(f.methods).toEqual(["GET"]);
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
    expect(f.stored()).toMatchObject({
      webhookState: "enable_retry",
      webhookLastError: "GitHub rate limited webhook enable",
    });
    f.remote.beforeList = async () => {};
    setSystemTime(reopensAt);
    expect(await lifecycle.setUseWebhook!(repository.id, true)).toBe("updated");
    expect(f.stored()).toMatchObject({ webhookState: "enabled", webhookId: f.remote.id });
    expect(f.methods).toEqual(["GET", "GET", method]);
  } finally {
    f.close();
  }
});

test("a verified rate limit rejection of an adoption PATCH leaves scheduled retry available", async () => {
  setSystemTime(startedAt);
  const f = webhookFixture(true);
  const gate = new RateLimitGate();
  const lifecycle = f.createLifecycle(webhookUrl, webhookSecret, gate);
  try {
    const originalSecret = f.remote.secret;
    f.remote.rateLimitPatch = 403;
    await f.sweep(lifecycle);
    const blockedUntil = gate.blockedUntil();
    if (blockedUntil === undefined) throw new Error("expected the dispatched rejection to block the rate-limit gate");
    expect(f.methods).toEqual(["GET", "PATCH"]);
    expect(f.remote.secret).toBe(originalSecret);
    expect(f.stored().webhookId).toBeUndefined();
    const rejection = {
      pendingMutation: f.repositories.hasUnresolvedWebhookMutation(repository.id),
      diagnostic: f.stored().webhookLastError,
    };
    f.remote.rateLimitPatch = undefined;
    await f.sweep(lifecycle);
    expect(f.methods).toEqual(["GET", "PATCH"]);
    setSystemTime(blockedUntil);
    await f.sweep(lifecycle);
    expect({ rejection, state: f.stored().webhookState, methods: f.methods }).toEqual({
      rejection: { pendingMutation: false, diagnostic: "GitHub rate limited webhook enable" },
      state: "enabled",
      methods: ["GET", "PATCH", "GET", "PATCH"],
    });
    expect(f.stored().webhookId).toBe(f.remote.id);
    expect(f.remote.secret).toBe(webhookSecret);
  } finally {
    f.close();
  }
});

test("a structured 429 still cannot settle a dispatched adoption PATCH", async () => {
  const f = webhookFixture(true);
  try {
    f.remote.rateLimitPatch = 429;
    await f.sweep();
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.stored()).toMatchObject({ useWebhook: false, webhookState: "cleanup_pending" });
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.methods).toEqual(["GET", "PATCH"]);
  } finally {
    f.close();
  }
});

test("an authenticated validation rejection releases only its create attempt and permits retry", async () => {
  const f = webhookFixture();
  try {
    f.remote.rejectCreate = true;
    await f.sweep();
    expect(f.stored().webhookState).toBe("enable_retry");
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
    expect(f.remote.exists).toBe(false);
    f.remote.rejectCreate = false;
    expect(await f.lifecycle.setUseWebhook!(repository.id, true)).toBe("updated");
    expect(f.stored()).toMatchObject({ webhookState: "enabled", webhookId: f.remote.id });
    expect(f.methods).toEqual(["GET", "POST", "GET", "POST"]);
  } finally {
    f.close();
  }
});

test.each([
  ["OFF", "POST"],
  ["remove", "POST"],
  ["OFF", "PATCH"],
  ["remove", "PATCH"],
] as const)("%s retires only the exact former hook after lost %s and restart", async (action, method) => {
  setSystemTime(startedAt);
  const directory = mkdtempSync(join(tmpdir(), "parang-hook-replacement-"));
  const f = webhookFixture(false, join(directory, "storage.sqlite"), "github.com");
  try {
    expect(f.stored().githubHost).toBe("github.com");
    await f.sweep();
    const priorId = f.remote.id;
    expect(f.stored()).toMatchObject({ webhookId: priorId, webhookState: "enabled" });
    f.remote.absentTrackedHookId = priorId;
    if (method === "POST") {
      f.remote.exists = false;
      f.remote.loseCreateResponse = true;
    } else {
      f.remote.id += 1;
      f.remote.losePatchResponse = true;
    }
    setSystemTime(startedAt + 15 * minute);
    await f.sweep();
    expect(f.remote.id).not.toBe(priorId);
    expect(f.stored().webhookId).toBe(priorId);
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
    f.reopen();
    const lifecycle = f.createLifecycle();
    if (action === "remove") {
      expect(await lifecycle.remove(repository.id)).toBe(true);
      expect(f.stored().listed).toBe(false);
    } else {
      expect(await lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    }
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.stored().webhookState).toBe("cleanup_pending");
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
    expect(f.remote.exists).toBe(true);
    expect(f.methods).toEqual(["GET", "POST", "GET", method, "DELETE", "GET"]);
    expect(f.scopedRequests).toEqual([
      ["GET", "repos/acme/widget/hooks?per_page=100", "github.com"],
      ["POST", "repos/acme/widget/hooks", "github.com"],
      ["GET", "repos/acme/widget/hooks?per_page=100", "github.com"],
      [method, method === "POST" ? "repos/acme/widget/hooks" : `repos/acme/widget/hooks/${f.remote.id}`, "github.com"],
      ["DELETE", `repos/acme/widget/hooks/${priorId}`, "github.com"],
      ["GET", "repos/acme/widget/hooks?per_page=100", "github.com"],
    ]);
    expect(await lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.methods).toEqual(["GET", "POST", "GET", method, "DELETE", "GET"]);
  } finally {
    f.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  ["POST", "receipt first"],
  ["POST", "retirement first"],
  ["PATCH", "receipt first"],
  ["PATCH", "retirement first"],
] as const)("retaining a %s replacement is safe with %s", (method, ordering) => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const id = repository.id;
  try {
    repositories.createRepository({ ...repository, githubHost: "github.com", webhookId: 7, webhookUrl });
    const on = repositories.webhookIntentVersion(id)!;
    const target = method === "PATCH" ? 8 : null;
    expect(repositories.canPatchWebhook(id, on, "other.example", 7, webhookUrl)).toBe(false);
    expect(repositories.canPatchWebhook(id, on, "github.com", 7, webhookUrl)).toBe(true);
    expect(
      repositories.reserveWebhookMutation(id, on, "other.example", webhookUrl, target, 7, webhookUrl),
    ).toBeUndefined();
    expect(repositories.reserveWebhookMutation(id, on, "github.com", webhookUrl, 7, 7, webhookUrl)).toBeUndefined();
    const token = repositories.reserveWebhookMutation(id, on, "github.com", webhookUrl, target, 7, webhookUrl)!;
    expect(token).toBeDefined();
    repositories.rejectWebhookMutation(id, "wrong-token");
    expect(repositories.hasUnresolvedWebhookMutation(id)).toBe(true);
    expect(repositories.retainWebhookMutation(id, "wrong-token", target, 8, webhookUrl)).toBe(false);
    expect(repositories.retainWebhookMutation(id, token, target === null ? 8 : null, 8, webhookUrl)).toBe(false);
    expect(repositories.retainWebhookMutation(id, token, target, 8, "https://other.example/hook")).toBe(false);
    if (method === "PATCH") expect(repositories.retainWebhookMutation(id, token, target, 9, webhookUrl)).toBe(false);
    expect(repositories.getRepository(id)?.webhookId).toBe(7);
    repositories.setUseWebhookIntent(id, false);
    const off = repositories.webhookIntentVersion(id)!;
    expect(repositories.readPendingWebhookPredecessor(id, on, "github.com")).toBeUndefined();
    expect(repositories.readPendingWebhookPredecessor(id, off, "other.example")).toBeUndefined();
    const predecessor = repositories.readPendingWebhookPredecessor(id, off, "github.com")!;
    expect(predecessor.hookId).toBe(7);
    // ON arrives after the exact predecessor DELETE was admitted under OFF.
    repositories.setUseWebhookIntent(id, true);
    if (ordering === "receipt first") {
      expect(repositories.retainWebhookMutation(id, token, target, 8, webhookUrl)).toBe(true);
      expect(repositories.retirePendingWebhookPredecessor(id, predecessor)).toBe(false);
    } else {
      expect(repositories.retirePendingWebhookPredecessor(id, predecessor)).toBe(true);
      expect(repositories.hasUnresolvedWebhookMutation(id)).toBe(true);
      expect(repositories.getRepository(id)?.webhookId).toBeUndefined();
      expect(repositories.retainWebhookMutation(id, token, target, 8, webhookUrl)).toBe(true);
    }
    expect(repositories.getRepository(id)).toMatchObject({ useWebhook: true, webhookState: "enabling", webhookId: 8 });
    expect(repositories.hasUnresolvedWebhookMutation(id)).toBe(false);
    expect(repositories.retainWebhookMutation(id, token, target, 8, webhookUrl)).toBe(false);
  } finally {
    database.close();
  }
});

test("an ID already observed on another hook never gains DELETE authority", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-hook-conflict-"));
  const f = webhookFixture(false, join(directory, "storage.sqlite"));
  try {
    f.remote.unrelatedId = 19;
    f.remote.wrongReceipt = "unrelated";
    await f.sweep();
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
    expect(f.stored().webhookId).toBeUndefined();
    f.reopen();
    expect(await f.createLifecycle().setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.stored().webhookState).toBe("cleanup_pending");
    expect(f.methods).toEqual(["GET", "POST"]);
  } finally {
    f.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("lost PATCH response for an untracked hook leaves explicit OFF cleanup pending after restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-hook-adoption-"));
  const f = webhookFixture(true, join(directory, "storage.sqlite"));
  try {
    const hookId = f.remote.id;
    expect(f.remote.exists).toBe(true);
    expect(f.remote.config.url).toBe(webhookUrl);
    expect(f.remote.secret).not.toBe(webhookSecret);
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.stored().webhookUrl).toBeUndefined();

    f.remote.losePatchResponse = true;
    await f.sweep();
    const enableError = f.stored().webhookLastError;
    f.reopen();
    const off = await f.createLifecycle().setUseWebhook!(repository.id, false);
    const stored = f.stored();

    expect(f.requests).toEqual([
      ["GET", "repos/acme/widget/hooks?per_page=100"],
      ["PATCH", `repos/acme/widget/hooks/${hookId}`],
    ]);
    expect(f.remote).toMatchObject({ id: hookId, exists: true, secret: webhookSecret });
    expect(enableError).toBeDefined();
    const diagnostics = JSON.stringify({
      enableError,
      offError: stored.webhookLastError,
      audit: f.database.sqlite.query("SELECT detail_json FROM audit_log").all(),
    });
    expect(diagnostics).not.toContain(webhookSecret);
    expect(diagnostics).not.toContain(githubToken);
    expect({ off, useWebhook: stored.useWebhook, state: stored.webhookState }).toEqual({
      off: "pending",
      useWebhook: false,
      state: "cleanup_pending",
    });
  } finally {
    f.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  "content-type",
  "url",
  "inactive",
  "events",
  "id",
] as const)("invalid adoption PATCH receipt (%s) leaves the target outside cleanup custody", async (badReceipt) => {
  const f = webhookFixture(true);
  try {
    const hookId = f.remote.id;
    f.remote.wrongReceipt = badReceipt;
    expect(await f.lifecycle.setUseWebhook!(repository.id, true)).toBe("pending");
    expect(f.remote).toMatchObject({ id: hookId, exists: true, secret: webhookSecret });
    expect(f.stored().webhookState).toBe("enable_retry");
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.stored().webhookState).toBe("cleanup_pending");
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.stored().webhookUrl).toBeUndefined();
    expect(f.methods).toEqual(["GET", "PATCH"]);
  } finally {
    f.close();
  }
});

test("a dispatched adoption PATCH with a plain HTTP status remains unresolved", async () => {
  const f = webhookFixture(true);
  try {
    f.remote.rejectWrite = true;
    expect(await f.lifecycle.setUseWebhook!(repository.id, true)).toBe("pending");
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
    f.remote.rejectWrite = false;
    expect(await f.lifecycle.setUseWebhook!(repository.id, true)).toBe("pending");
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.stored().webhookState).toBe("cleanup_pending");
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.stored().webhookUrl).toBeUndefined();
    expect(f.methods).toEqual(["GET", "PATCH"]);
    expect(f.remote.exists).toBe(true);
  } finally {
    f.close();
  }
});

test("a webhook bound to another GitHub host cannot adopt a hook from the configured host", async () => {
  const f = webhookFixture(true, ":memory:", "other.example");
  try {
    const originalSecret = f.remote.secret;
    const outcome = await f.lifecycle.setUseWebhook!(repository.id, true);
    const stored = f.stored();
    expect({ outcome, methods: f.methods, hookId: stored.webhookId, secret: f.remote.secret }).toEqual({
      outcome: "pending",
      methods: [],
      hookId: undefined,
      secret: originalSecret,
    });
    expect(stored.webhookState).toBe("enable_retry");
    expect(stored.webhookLastError).toContain("use the bound GitHub host");
    expect(stored.webhookUrl).toBeUndefined();
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
  } finally {
    f.close();
  }
});

test("OFF cannot delete a tracked webhook using credentials for a different GitHub host", async () => {
  const f = webhookFixture(true, ":memory:", "other.example");
  try {
    const hookId = f.remote.id;
    expect(f.repositories.completeWebhookLifecycle(repository.id, true, { id: hookId, url: webhookUrl })).toBe(true);
    const outcome = await f.lifecycle.setUseWebhook!(repository.id, false);
    const stored = f.stored();
    expect({ outcome, methods: f.methods, hookId: stored.webhookId, hookExists: f.remote.exists }).toEqual({
      outcome: "pending",
      methods: [],
      hookId,
      hookExists: true,
    });
    expect(stored.webhookState).toBe("cleanup_pending");
    expect(stored.webhookLastError).toContain("use the bound GitHub host");
    expect(stored.webhookUrl).toBe(webhookUrl);
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
  } finally {
    f.close();
  }
});

test("webhook work cannot infer a missing durable GitHub host", async () => {
  const f = webhookFixture(true, ":memory:", null);
  try {
    const disabled = { ...repository, enabled: false };
    f.repositories.upsertRepository(disabled);
    const disabledRow = f.stored();
    await f.lifecycle.ensureWebhookEvents!(disabled);
    expect(f.stored()).toEqual(disabledRow);
    f.repositories.upsertRepository(repository);

    const originalSecret = f.remote.secret;
    expect(await f.lifecycle.setUseWebhook!(repository.id, true)).toBe("pending");
    expect(f.stored()).toMatchObject({
      webhookState: "enable_retry",
      webhookLastError: expect.stringContaining("repo bind-host"),
    });
    expect(f.stored().githubHost).toBeUndefined();
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.stored().webhookUrl).toBeUndefined();
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("updated");
    expect(f.stored().webhookState).toBe("disabled");

    const hookId = f.remote.id;
    f.repositories.upsertRepository({ ...f.stored(), webhookId: hookId, webhookUrl });
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.stored()).toMatchObject({
      webhookId: hookId,
      webhookUrl,
      webhookState: "cleanup_pending",
      webhookLastError: expect.stringContaining("repo bind-host"),
    });
    expect(f.stored().githubHost).toBeUndefined();
    expect(f.requests).toEqual([]);
    expect(f.remote).toMatchObject({ exists: true, secret: originalSecret });
  } finally {
    f.close();
  }
});

test("an unbound repository keeps evidence of a possible webhook mutation when OFF", async () => {
  const f = webhookFixture();
  try {
    f.remote.loseCreateResponse = true;
    expect(await f.lifecycle.setUseWebhook!(repository.id, true)).toBe("pending");
    const attempt = f.database.sqlite.query("SELECT * FROM webhook_mutation_attempts").get();
    expect(attempt).not.toBeNull();
    f.database.sqlite.query("UPDATE repositories SET github_host = NULL WHERE id = ?").run(repository.id);
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("pending");
    expect(f.stored()).toMatchObject({
      webhookState: "cleanup_pending",
      webhookLastError: expect.stringContaining("repo bind-host"),
    });
    expect(f.stored().githubHost).toBeUndefined();
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.database.sqlite.query("SELECT * FROM webhook_mutation_attempts").get()).toEqual(attempt);
    expect(f.methods).toEqual(["GET", "POST"]);
    expect(f.remote.exists).toBe(true);
  } finally {
    f.close();
  }
});

test("webhook requests use the exact matched GitHub host, including scheduled repair and masked DELETE", async () => {
  setSystemTime(startedAt);
  const host = "git.example";
  const f = webhookFixture(false, ":memory:", host, "Git.Example");
  try {
    await f.sweep();
    const hookId = f.remote.id;
    expect(f.stored()).toMatchObject({ githubHost: host, webhookId: hookId, webhookState: "enabled" });
    setSystemTime(startedAt + 15 * minute);
    f.remote.active = false;
    await f.sweep();
    expect(f.stored()).toMatchObject({ webhookId: hookId, webhookState: "enabled" });
    expect(f.remote.active).toBe(true);

    f.remote.deleteMiss = true;
    f.remote.exists = false;
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("updated");
    expect(f.stored().webhookState).toBe("disabled");
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.methods).toEqual(["GET", "POST", "GET", "PATCH", "DELETE", "GET"]);
    expect(f.scopedRequests).toEqual([
      ["GET", "repos/acme/widget/hooks?per_page=100", host],
      ["POST", "repos/acme/widget/hooks", host],
      ["GET", "repos/acme/widget/hooks?per_page=100", host],
      ["PATCH", `repos/acme/widget/hooks/${hookId}`, host],
      ["DELETE", `repos/acme/widget/hooks/${hookId}`, host],
      ["GET", "repos/acme/widget/hooks?per_page=100", host],
    ]);
  } finally {
    f.close();
  }
});

test("the webhook provisioning adapter rejects a host different from its GitHub credential", async () => {
  const requests: unknown[] = [];
  const gateway = createGhGateway(
    { kind: "github_user", token: githubToken },
    async (request) => {
      requests.push(request.args);
      return { exitCode: 0, stdout: "[[]]", stderr: "" };
    },
    {},
  );
  await expect(
    gateway.createPullRequestWebhook!(repository, webhookUrl, webhookSecret, undefined, "other.example"),
  ).rejects.toThrow("host does not match the GitHub credential");
  expect(requests).toEqual([]);
});

test("OFF during LIST stops stale PATCH of an untracked hook", async () => {
  const f = webhookFixture(true);
  const listing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.remote.beforeList = async () => {
    listing.resolve();
    await release.promise;
  };
  const sweep = f.sweep();
  try {
    await Promise.race([
      listing.promise,
      sweep.then(() => {
        throw new Error("expected webhook list");
      }),
    ]);
    const turningOff = f.lifecycle.setUseWebhook!(repository.id, false);
    release.resolve();
    await sweep;
    expect(await turningOff).toBe("updated");
    expect(f.stored().webhookState).toBe("disabled");
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
    expect(f.methods).toEqual(["GET"]);
    expect(f.remote.exists).toBe(true);
  } finally {
    release.resolve();
    await sweep;
    f.close();
  }
});

test("incoherent write receipts do not enable a hook or move custody to the wrong ID", async () => {
  const f = webhookFixture();
  try {
    f.remote.wrongReceipt = "content-type";
    await f.sweep();
    const id = f.remote.id;
    expect(f.stored()).toMatchObject({ webhookId: id, webhookState: "enable_retry" });
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(false);
    f.remote.wrongReceipt = "id";
    expect(await f.lifecycle.setUseWebhook!(repository.id, true)).toBe("pending");
    expect(f.stored()).toMatchObject({ webhookId: id, webhookState: "enable_retry" });
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("updated");
    expect(f.methods).toEqual(["GET", "POST", "GET", "PATCH", "DELETE"]);
    expect(f.remote.exists).toBe(false);
  } finally {
    f.close();
  }
});

for (const remove of [false, true]) {
  test(`lost create response leaves ${remove ? "unlisted repository" : "explicit OFF"} cleanup pending`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "parang-hook-create-"));
    const f = webhookFixture(false, join(directory, "storage.sqlite"));
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.remote.loseCreateResponse = true;
    f.remote.beforeWrite = async () => {
      writing.resolve();
      await release.promise;
    };
    const sweep = f.sweep();
    try {
      await Promise.race([
        writing.promise,
        sweep.then(() => {
          throw new Error("expected webhook create");
        }),
      ]);
      expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
      const turningOff = remove ? f.lifecycle.remove(repository.id) : f.lifecycle.setUseWebhook!(repository.id, false);
      release.resolve();
      await sweep;
      expect(await turningOff).toBe(remove ? true : "pending");
      expect(f.remote.exists).toBe(true);
      expect(f.stored()).toMatchObject({ useWebhook: false, listed: !remove, webhookState: "cleanup_pending" });
      expect(f.stored().webhookId).toBeUndefined();
      f.reopen();
      const restarted = f.createLifecycle("https://rotated.example/webhook");
      await f.sweep(restarted);
      expect(f.stored().webhookState).toBe("cleanup_pending");
      if (!remove) expect(await restarted.setUseWebhook!(repository.id, true)).toBe("pending");
      expect(f.methods).toEqual(["GET", "POST"]);
    } finally {
      release.resolve();
      await sweep;
      f.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test.each(["owner", "host"] as const)("late exact PATCH cannot grant custody after a %s change", async (scope) => {
  const f = webhookFixture(true, ":memory:", "github.com");
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.remote.beforeWrite = async () => {
    writing.resolve();
    await release.promise;
  };
  const pending = f.sweep();
  try {
    await Promise.race([
      writing.promise,
      pending.then(() => {
        throw new Error("expected an exact webhook PATCH before reconciliation finished");
      }),
    ]);
    expect(f.methods).toEqual(["GET", "PATCH"]);
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
    const original = f.stored();
    expect(original.webhookId).toBeUndefined();
    expect(original.webhookUrl).toBeUndefined();
    const nextScope =
      scope === "owner"
        ? { owner: "other", githubHost: "github.com" }
        : { owner: original.owner, githubHost: "other.example" };
    if (scope === "owner") {
      // The upstream slug used by webhook requests changes while the durable upsert key stays the same.
      f.repositories.upsertRepository({ ...original, owner: nextScope.owner });
    } else {
      // Ordinary upsert preserves the bound host; vary that field independently of the slug.
      f.database.sqlite
        .query("UPDATE repositories SET github_host = ? WHERE id = ?")
        .run(nextScope.githubHost, repository.id);
    }
    expect(f.stored()).toMatchObject({ ...nextScope, useWebhook: true });
    release.resolve();
    await pending;
    expect(f.remote.secret).toBe(webhookSecret);
    const { webhookId, webhookUrl: retainedUrl } = f.stored();

    // Always exercise explicit OFF before asserting on the pre-OFF custody snapshot.
    const outcome = await f.lifecycle.setUseWebhook!(repository.id, false);
    expect({ webhookId, retainedUrl, outcome, methods: f.methods, oldHookExists: f.remote.exists }).toEqual({
      webhookId: undefined,
      retainedUrl: undefined,
      outcome: "pending",
      methods: ["GET", "PATCH"],
      oldHookExists: true,
    });
    expect(f.stored()).toMatchObject({ ...nextScope, useWebhook: false, webhookState: "cleanup_pending" });
    expect(f.stored().webhookId).toBeUndefined();
    expect(f.stored().webhookUrl).toBeUndefined();
    expect(f.repositories.hasUnresolvedWebhookMutation(repository.id)).toBe(true);
  } finally {
    release.resolve();
    await pending;
    f.close();
  }
});

for (const latestIntent of [false, true]) {
  const intent = latestIntent ? "OFF→ON" : "OFF";
  test.each([
    "POST",
    "PATCH",
  ] as const)(`late webhook %s retains only a cleanup handle after ${intent}`, async (method) => {
    setSystemTime(startedAt);
    const f = webhookFixture(method === "PATCH");
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.remote.beforeWrite = async () => {
      writing.resolve();
      await release.promise;
    };
    const pending = f.sweep();
    try {
      await Promise.race([
        writing.promise,
        pending.then(() => {
          throw new Error("expected a webhook write before reconciliation finished");
        }),
      ]);
      expect(f.methods).toEqual(["GET", method]);
      expect(f.stored().webhookId).toBeUndefined();
      expect(f.stored().webhookUrl).toBeUndefined();
      f.repositories.setUseWebhookIntent(repository.id, false);
      if (latestIntent) f.repositories.setUseWebhookIntent(repository.id, true);
      release.resolve();
      await pending;
      expect(f.stored()).toMatchObject({
        useWebhook: latestIntent,
        webhookId: f.remote.id,
        webhookUrl,
        webhookState: latestIntent ? "enabling" : "cleanup_pending",
      });
      await f.sweep();
      expect(f.methods).toEqual(latestIntent ? ["GET", method, "GET", "PATCH"] : ["GET", method, "DELETE"]);
      expect(f.stored().webhookState).toBe(latestIntent ? "enabled" : "disabled");
      expect(f.remote.exists).toBe(latestIntent);
    } finally {
      release.resolve();
      await pending;
      f.close();
    }
  });
}
