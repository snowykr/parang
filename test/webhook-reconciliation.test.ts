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
import { createProductionRepositoryCliApiFromEnvironment } from "../src/cli/repository-api.js";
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
const desiredEvents = ["pull_request", "pull_request_review", "check_run", "check_suite"];

function webhookFixture(visibleHookExists = false, databasePath = ":memory:") {
  let database = new ParangDatabase(databasePath);
  let repositories = new Repositories(database);
  repositories.createRepository(repository);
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
    wrongReceipt: "",
    listUnavailable: false,
    preflightFailure: "",
    beforeWrite: async () => {},
  };
  const methods: string[] = [];
  const runner: CommandRunner = async ({ args, stdin }) => {
    const method = args[args.indexOf("--method") + 1]!;
    const endpoint = args[1];
    methods.push(method);
    if (endpoint === "user" && remote.preflightFailure !== "")
      return { exitCode: 1, stdout: "", stderr: `gh: HTTP 403: ${remote.preflightFailure}` };
    if (!remote.admin) return { exitCode: 1, stdout: "", stderr: `gh: Forbidden (HTTP 403): ${webhookSecret}` };
    const response = () => ({ id: remote.id, active: remote.active, events: remote.events, config: remote.config });
    if (method === "GET") {
      expect(endpoint).toBe("repos/acme/widget/hooks?per_page=100");
      if (remote.listUnavailable) return { exitCode: 1, stdout: "", stderr: "transport timeout" };
      return { exitCode: 0, stdout: JSON.stringify([remote.exists ? [response()] : []]), stderr: "" };
    }
    if (method === "DELETE") {
      expect(endpoint).toBe(`repos/acme/widget/hooks/${remote.id}`);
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
      return { exitCode: 1, stdout: JSON.stringify(body), stderr: `gh: rejected ${body.config.secret}` };
    if (method === "POST") {
      expect(endpoint).toBe("repos/acme/widget/hooks");
      expect(remote.exists).toBe(false);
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
    if (method === "POST" && remote.loseCreateResponse)
      return { exitCode: 1, stdout: "", stderr: "connection closed without response" };
    const receipt = response();
    if (remote.wrongReceipt === "id") receipt.id += 1;
    if (remote.wrongReceipt === "content-type") receipt.config = { ...receipt.config, content_type: "form" };
    return { exitCode: 0, stdout: JSON.stringify(receipt), stderr: "" };
  };
  const createLifecycle = (url = webhookUrl, secret = webhookSecret) =>
    createProductionRepositoryCliApiFromEnvironment(
      { providers: {} },
      repositories,
      {
        PARANG_GITHUB_USER_TOKEN: "fixture-token",
        PARANG_GITHUB_WEBHOOK_URL: url,
        PARANG_GITHUB_WEBHOOK_SECRET: secret,
      },
      runner,
    );
  const lifecycle = createLifecycle();
  return {
    database,
    repositories,
    remote,
    methods,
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

test("a rejected webhook write never persists an echoed secret or earns verification credit", async () => {
  setSystemTime(startedAt);
  const f = webhookFixture(true);
  try {
    f.remote.rejectWrite = true;
    await f.sweep();
    expect(f.methods).toEqual(["GET", "PATCH"]);
    expect(f.stored()).toMatchObject({ webhookState: "enable_retry", webhookAttempts: 1 });
    expect(f.stored().webhookLastError).not.toContain(webhookSecret);
    expect(JSON.stringify(f.database.sqlite.query("SELECT detail_json FROM audit_log").all())).not.toContain(
      webhookSecret,
    );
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
    expect(f.repositories.hasUnresolvedWebhookCreate(repository.id)).toBe(false);
    expect(await f.lifecycle.setUseWebhook!(repository.id, false)).toBe("updated");
    expect(f.stored().webhookState).toBe("disabled");
    expect(f.methods).toEqual(["GET"]);
  } finally {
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
    expect(f.repositories.hasUnresolvedWebhookCreate(repository.id)).toBe(false);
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
      expect(f.repositories.hasUnresolvedWebhookCreate(repository.id)).toBe(true);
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

for (const latestIntent of [false, true]) {
  test(`late webhook application remains only a cleanup handle after newer ${latestIntent ? "OFF→ON" : "OFF"} intent`, async () => {
    setSystemTime(startedAt);
    const f = webhookFixture();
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
      f.repositories.setUseWebhookIntent(repository.id, false);
      if (latestIntent) f.repositories.setUseWebhookIntent(repository.id, true);
      release.resolve();
      await pending;
      expect(f.stored()).toMatchObject({
        useWebhook: latestIntent,
        webhookId: f.remote.id,
        webhookState: latestIntent ? "enabling" : "cleanup_pending",
      });
      await f.sweep();
      expect(f.methods).toEqual(latestIntent ? ["GET", "POST", "GET", "PATCH"] : ["GET", "POST", "DELETE"]);
      expect(f.stored().webhookState).toBe(latestIntent ? "enabled" : "disabled");
      expect(f.remote.exists).toBe(latestIntent);
    } finally {
      release.resolve();
      await pending;
      f.close();
    }
  });
}
