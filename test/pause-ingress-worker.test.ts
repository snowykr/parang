import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchDaemonWebhook, startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { createReviewIngress, startDaemonReviewPaths } from "../src/cli/daemon/run.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { durableGitHubTargets, githubWebhookReviewIntent } from "../src/ingress/github.js";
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
  githubHost: "github.com",
};
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);

test("poll windows leave room for a managed repository behind paused work", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  repositories.createRepository({ ...repository, id: "z-active", externalId: "acme/active", name: "active" });
  try {
    for (const [id, count] of [
      ["repo", 30],
      ["z-active", 1],
    ] as const) {
      for (let number = 1; number <= count; number++) {
        repositories.upsertReviewRequest({
          repositoryId: id,
          pullRequestNumber: number,
          headSha,
          requestAuthority: "assignment",
          source: "poll",
        });
        repositories.recordCiSnapshot(id, number, headSha, "PENDING");
      }
    }
    expect(repositories.listWaitingMergeabilityCandidates(25).every((item) => item.repositoryId === "repo")).toBe(true);
    repositories.setRepositoryManaged("repo", false, 0);
    expect(repositories.listPendingCiObservations(4, true).map((item) => item.repositoryId)).toEqual(["z-active"]);
    expect(repositories.listWaitingMergeabilityCandidates(25).map((item) => item.repositoryId)).toEqual(["z-active"]);
    const reads: string[] = [];
    const stop = startDaemonLifecycle(repositories, {
      reconciliationIntervalMs: 600_000,
      refreshCi: async (repo) => {
        reads.push(repo.id);
        return undefined;
      },
      refreshWaitingMergeability: async (repo) => {
        reads.push(`display:${repo.id}`);
      },
    });
    try {
      await stop.startupReady;
      expect(reads).toContain("z-active");
      expect(reads).toContain("display:z-active");
      expect(reads).not.toContain("repo");
    } finally {
      await stop();
    }
  } finally {
    database.close();
  }
});

test("queued identity CI window excludes paused jobs before its limit", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const identity = {
    baseSha,
    reviewConfigId: "c".repeat(64),
    policyDigest: "d".repeat(64),
    ...createDescriptionObservationV1({ title: "Title", body: "Body" }),
  };
  try {
    for (const id of ["repo", "z-active"]) {
      repositories.createRepository({
        ...repository,
        id,
        externalId: `acme/${id}`,
        name: id,
        reviewConfigId: identity.reviewConfigId,
        policyDigest: identity.policyDigest,
      });
      for (let number = 1; number <= (id === "repo" ? 30 : 1); number++) {
        const snapshot = repositories.recordCiSnapshot(id, number, headSha, "PASSED");
        const job = repositories.enqueueReviewForPassedHead(
          id,
          number,
          headSha,
          {
            baseSha,
            reviewConfigId: identity.reviewConfigId,
            policyDigest: identity.policyDigest,
            observedDescriptionDigest: identity.observedDescriptionDigest,
            projectionDigest: identity.projection.projectionDigest,
          },
          snapshot,
          true,
          0,
          "manual",
        );
        expect(job).not.toBeNull();
      }
    }
    database.sqlite.query("UPDATE ci_snapshots SET review_config_id = ?").run("f".repeat(64));
    expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi(4).map((item) => item.repositoryId)).toEqual([
      "repo",
      "repo",
      "repo",
      "repo",
    ]);
    repositories.setRepositoryManaged("repo", false, 0);
    expect(repositories.listQueuedHeadsAwaitingCurrentIdentityCi(4).map((item) => item.repositoryId)).toEqual([
      "z-active",
    ]);
    const reads: string[] = [];
    const stop = startDaemonLifecycle(repositories, {
      reconciliationIntervalMs: 600_000,
      refreshCi: async (repo) => {
        reads.push(repo.id);
        return undefined;
      },
    });
    try {
      await stop.startupReady;
      expect(reads).toContain("z-active");
      expect(reads).not.toContain("repo");
    } finally {
      await stop();
    }
  } finally {
    database.close();
  }
});

test("pause holds discovery and webhook work without holding publication reconciliation", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let discoveries = 0;
  let refreshes = 0;
  let publications = 0;
  const runtime = {
    reconciliationIntervalMs: 600_000,
    githubLogin: "reviewer",
    refreshCi: async () => {
      refreshes++;
      return undefined;
    },
    reconcilePublications: async () => {
      publications++;
    },
    discoverOpenPullRequests: async () => {
      discoveries++;
      if (discoveries === 1) {
        started();
        await wait;
      }
      return [
        {
          repositoryId: "repo",
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
        },
      ];
    },
  };
  const stop = startDaemonLifecycle(repositories, runtime);
  try {
    await entered;
    expect(repositories.setRepositoryManaged("repo", false, 0).kind).toBe("updated");
    release();
    await stop.startupReady;
    expect(repositories.listOpenReviewRequests("repo")).toEqual([]);
    expect(refreshes).toBe(0);
    await dispatchDaemonWebhook(repositories, runtime, {
      deliveryId: "paused-delivery",
      event: "pull_request",
      payload: {
        action: "review_requested",
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        requested_reviewer: { login: "reviewer" },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });
    expect(
      database.sqlite
        .query<{ state: string }, []>("SELECT state FROM webhook_deliveries WHERE delivery_id = 'paused-delivery'")
        .get()?.state,
    ).toBe("PROCESSED");
    await stop.refresh();
    expect(discoveries).toBe(1);
    expect(publications).toBe(2);
    expect(repositories.setRepositoryManaged("repo", true, 1).kind).toBe("updated");
    await stop.refresh();
    expect(discoveries).toBe(2);
    expect(repositories.listOpenReviewRequests("repo")).toHaveLength(1);
  } finally {
    await stop();
    database.close();
  }
});

test("a debounced check delivery cannot start work after pause and resume", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  let refreshes = 0;
  try {
    repositories.upsertReviewRequest({
      repositoryId: "repo",
      pullRequestNumber: 7,
      headSha,
      requestAuthority: "assignment",
      source: "poll",
    });
    repositories.recordCiSnapshot("repo", 7, headSha, "PENDING");
    await dispatchDaemonWebhook(
      repositories,
      {
        webhookDebounceMs: 30,
        refreshCi: async () => {
          refreshes++;
          return undefined;
        },
      },
      {
        deliveryId: "check-aba",
        event: "check_run",
        payload: {
          action: "completed",
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          check_run: { head_sha: headSha },
        },
      },
    );
    repositories.setRepositoryManaged("repo", false, 0);
    repositories.setRepositoryManaged("repo", true, 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(refreshes).toBe(0);
  } finally {
    database.close();
  }
});

test("a post-resume check replaces only the stale debounce generation", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  let refreshes = 0;
  const runtime = {
    webhookDebounceMs: 50,
    refreshCi: async () => {
      refreshes++;
      return undefined;
    },
  };
  const webhook = (deliveryId: string) => ({
    deliveryId,
    event: "check_run",
    payload: {
      action: "completed",
      repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
      check_run: { head_sha: headSha },
    },
  });
  try {
    repositories.upsertReviewRequest({
      repositoryId: "repo",
      pullRequestNumber: 7,
      headSha,
      requestAuthority: "assignment",
      source: "poll",
    });
    repositories.recordCiSnapshot("repo", 7, headSha, "PENDING");
    await dispatchDaemonWebhook(repositories, runtime, webhook("old"));
    repositories.setRepositoryManaged("repo", false, 0);
    repositories.setRepositoryManaged("repo", true, 1);
    await dispatchDaemonWebhook(repositories, runtime, webhook("new"));
    await dispatchDaemonWebhook(repositories, runtime, webhook("coalesced"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(refreshes).toBe(1);
  } finally {
    database.close();
  }
});

test.each([
  "lifecycle",
  "generic",
  "review",
] as const)("%s failure acknowledges only a revoked generation", async (route) => {
  for (const revoked of [false, true]) {
    const database = new ParangDatabase(":memory:");
    const repositories = new Repositories(database);
    repositories.createRepository(repository);
    let calls = 0;
    const fail = async () => {
      calls++;
      if (revoked) {
        repositories.setRepositoryManaged("repo", false, 0);
        repositories.setRepositoryManaged("repo", true, 1);
      }
      throw new Error("network failure");
    };
    const runtime = {
      githubLogin: "reviewer",
      refreshCi: async () => undefined,
      ...(route !== "generic" ? { automaticReviewEligibility: fail } : {}),
    };
    const ingress = { dispatch: fail } as never;
    const webhook = {
      deliveryId: `failure-${route}`,
      event: route === "review" ? "pull_request_review" : "pull_request",
      payload: {
        action: route === "lifecycle" ? "review_requested" : route === "review" ? "dismissed" : "opened",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        requested_reviewer: { login: "reviewer" },
        review: { commit_id: headSha },
        pull_request: {
          number: 7,
          head: { sha: headSha },
          base: { sha: baseSha },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    try {
      const dispatch = () => dispatchDaemonWebhook(repositories, runtime, webhook, undefined, ingress);
      if (revoked) await dispatch();
      else await expect(dispatch()).rejects.toThrow("network failure");
      expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM webhook_deliveries").get()?.state).toBe(
        revoked ? "PROCESSED" : "RECORDED",
      );
      if (revoked) await dispatch();
      else await expect(dispatch()).rejects.toThrow("network failure");
      expect(calls).toBe(revoked ? 1 : 2);
    } finally {
      database.close();
    }
  }
});

test("real generic ingress retains ordinary retries but acknowledges a failed stale read", async () => {
  for (const revoked of [false, true]) {
    const database = new ParangDatabase(":memory:");
    const repositories = new Repositories(database);
    repositories.createRepository({ ...repository, reviewConfigId: "c".repeat(64) });
    let failing = false;
    let calls = 0;
    const runtime = {
      reconciliationIntervalMs: 600_000,
      refreshCi: async () => undefined,
      discoverOpenPullRequests: async () => {
        if (!failing) return [];
        calls++;
        if (revoked) {
          repositories.setRepositoryManaged("repo", false, 0);
          repositories.setRepositoryManaged("repo", true, 1);
        }
        throw new Error("network failure");
      },
    };
    const paths = startDaemonReviewPaths(
      repositories,
      runtime,
      createReviewIngress(repositories, runtime),
      "d".repeat(64),
    );
    const webhook = {
      deliveryId: "generic-real",
      event: "pull_request",
      payload: {
        action: "opened",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        review: { commit_id: headSha },
        pull_request: {
          number: 7,
          head: { sha: headSha },
          base: { sha: baseSha },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    try {
      await paths.stop.startupReady;
      failing = true;
      if (revoked) await paths.dispatchWebhook(webhook);
      else await expect(paths.dispatchWebhook(webhook)).rejects.toThrow("network failure");
      expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM webhook_deliveries").get()?.state).toBe(
        revoked ? "PROCESSED" : "RECORDED",
      );
      if (revoked) await paths.dispatchWebhook(webhook);
      else await expect(paths.dispatchWebhook(webhook)).rejects.toThrow("network failure");
      expect(calls).toBe(revoked ? 1 : 2);
    } finally {
      await paths.stop();
      database.close();
    }
  }
});

test("expired and superseded webhook claims cannot acknowledge revoked work", () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  try {
    const token = repositories.claimWebhookDelivery("github", "delivery", "hash")!;
    repositories.setRepositoryManaged("repo", false, 0);
    database.sqlite
      .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
      .run("2000-01-01T00:00:00.000Z", "delivery");
    expect(repositories.settleFailedWebhookDelivery("delivery", token, { id: "repo", revision: 0 })).toBe("lost");
    const successor = repositories.claimWebhookDelivery("github", "delivery", "hash")!;
    expect(repositories.settleFailedWebhookDelivery("delivery", token, { id: "repo", revision: 0 })).toBe("lost");
    expect(repositories.settleFailedWebhookDelivery("delivery", successor, { id: "repo", revision: 0 })).toBe(
      "processed",
    );
  } finally {
    database.close();
  }
});

test("failure settlement serializes management and delivery claim across connections", () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-webhook-settlement-"));
  const path = join(directory, "test.sqlite");
  const first = new ParangDatabase(path);
  const second = new ParangDatabase(path);
  const owner = new Repositories(first);
  const other = new Repositories(second);
  owner.createRepository(repository);
  try {
    const a = owner.claimWebhookDelivery("github", "a", "hash")!;
    expect(owner.settleFailedWebhookDelivery("a", a, { id: "repo", revision: 0 })).toBe("released");
    expect(other.setRepositoryManaged("repo", false, 0).kind).toBe("updated");
    const a2 = other.claimWebhookDelivery("github", "a", "hash")!;
    expect(a2).not.toBe(a);
    expect(owner.settleFailedWebhookDelivery("a", a, { id: "repo", revision: 0 })).toBe("lost");
    expect(
      second.sqlite.query("SELECT state, claim_token FROM webhook_deliveries WHERE delivery_id = 'a'").get(),
    ).toEqual({ state: "CLAIMED", claim_token: a2 });
    expect(other.settleFailedWebhookDelivery("a", a2, { id: "repo", revision: 0 })).toBe("processed");
    expect(other.claimWebhookDelivery("github", "a", "hash")).toBeNull();
    expect(other.setRepositoryManaged("repo", true, 1).kind).toBe("updated");
    const b = owner.claimWebhookDelivery("github", "b", "hash")!;
    expect(other.setRepositoryManaged("repo", false, 2).kind).toBe("updated");
    expect(other.setRepositoryManaged("repo", true, 3).kind).toBe("updated");
    expect(owner.settleFailedWebhookDelivery("b", b, { id: "repo", revision: 2 })).toBe("processed");
  } finally {
    second.close();
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("failure settlement samples lease expiry after waiting for the writer lock", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-webhook-lock-"));
  const path = join(directory, "test.sqlite");
  const database = new ParangDatabase(path);
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  const token = repositories.claimWebhookDelivery("github", "locked", "hash", 500)!;
  repositories.setRepositoryManaged("repo", false, 0);
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    const { Database } = require("bun:sqlite");
    const db = new Database(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    console.log("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 900);
  `,
      path,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const reader = child.stdout.getReader();
    const ready = await reader.read();
    expect(new TextDecoder().decode(ready.value)).toContain("locked");
    expect(repositories.settleFailedWebhookDelivery("locked", token, { id: "repo", revision: 0 })).toBe("lost");
    expect(
      database.sqlite.query("SELECT state, claim_token FROM webhook_deliveries WHERE delivery_id = 'locked'").get(),
    ).toEqual({ state: "CLAIMED", claim_token: token });
    expect(await child.exited).toBe(0);
  } finally {
    child.kill();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ordinary webhook read failures release the claim for retry", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  try {
    const webhook = {
      deliveryId: "read-failure",
      event: "pull_request",
      payload: {
        action: "review_requested",
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        requested_reviewer: { login: "reviewer" },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };
    await expect(
      dispatchDaemonWebhook(
        repositories,
        {
          githubLogin: "reviewer",
          refreshCi: async () => undefined,
          automaticReviewEligibility: async () => {
            throw new Error("network failure");
          },
        },
        webhook,
      ),
    ).rejects.toThrow("network failure");
    expect(
      database.sqlite.query("SELECT state FROM webhook_deliveries WHERE delivery_id = 'read-failure'").get(),
    ).toEqual({ state: "RECORDED" });
  } finally {
    database.close();
  }
});

test("the production webhook wrapper never redispatches paused or stale deliveries", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let discoveries = 0;
  let refreshes = 0;
  const runtime = {
    reconciliationIntervalMs: 600_000,
    githubLogin: "reviewer",
    refreshCi: async () => {
      refreshes++;
      return undefined;
    },
    discoverOpenPullRequests: async () => {
      discoveries++;
      return [];
    },
    automaticReviewEligibility: async () => {
      started();
      await wait;
      return { requested: true, requestEpoch: "2026-01-01T00:00:00Z", requestAuthority: "assignment" as const };
    },
  };
  const paths = startDaemonReviewPaths(
    repositories,
    runtime,
    createReviewIngress(repositories, runtime),
    "c".repeat(64),
  );
  const webhook = (deliveryId: string) => ({
    deliveryId,
    event: "pull_request",
    payload: {
      action: "review_requested",
      number: 7,
      sender: { login: "reviewer" },
      repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
      requested_reviewer: { login: "reviewer" },
      pull_request: {
        number: 7,
        head: { sha: headSha },
        base: { sha: baseSha },
        html_url: "https://github.com/acme/widget/pull/7",
      },
    },
  });
  try {
    await paths.stop.startupReady;
    expect(githubWebhookReviewIntent(webhook("fixture"), durableGitHubTargets(repositories))).toBeDefined();
    discoveries = 0;
    repositories.setRepositoryManaged("repo", false, 0);
    await paths.dispatchWebhook(webhook("paused-redelivery"));
    repositories.setRepositoryManaged("repo", true, 1);
    await paths.dispatchWebhook(webhook("paused-redelivery"));
    expect(discoveries).toBe(0);
    const inFlight = paths.dispatchWebhook(webhook("aba"));
    await entered;
    repositories.setRepositoryManaged("repo", false, 2);
    repositories.setRepositoryManaged("repo", true, 3);
    release();
    await inFlight;
    expect(discoveries).toBe(0);
    expect(refreshes).toBe(0);
    expect(repositories.listOpenReviewRequests("repo")).toEqual([]);
  } finally {
    await paths.stop();
    database.close();
  }
});

test("a webhook read crossing pause and resume is acknowledged without applying stale work", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  let started!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let refreshes = 0;
  try {
    const work = dispatchDaemonWebhook(
      repositories,
      {
        githubLogin: "reviewer",
        refreshCi: async () => {
          refreshes++;
          return undefined;
        },
        automaticReviewEligibility: async () => {
          started();
          await wait;
          return { requested: true, requestEpoch: "2026-01-01T00:00:00Z", requestAuthority: "assignment" as const };
        },
      },
      {
        deliveryId: "crossing",
        event: "pull_request",
        payload: {
          action: "review_requested",
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          requested_reviewer: { login: "reviewer" },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );
    await entered;
    expect(repositories.setRepositoryManaged("repo", false, 0).kind).toBe("updated");
    expect(repositories.setRepositoryManaged("repo", true, 1).kind).toBe("updated");
    release();
    await work;
    expect(refreshes).toBe(0);
    expect(repositories.listOpenReviewRequests("repo")).toEqual([]);
    expect(
      database.sqlite
        .query<{ state: string }, []>("SELECT state FROM webhook_deliveries WHERE delivery_id = 'crossing'")
        .get()?.state,
    ).toBe("PROCESSED");
  } finally {
    database.close();
  }
});
