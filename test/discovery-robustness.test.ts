// Request discovery, CI refresh and webhooks across several repositories, through the real control runtime,
// the daemon lifecycle, the dashboard handler and the CLI. The GitHub gateway is the only fake.
import { expect, test } from "bun:test";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import {
  createDashboardControls,
  createProductionPassedReviewDispatcher,
  createReviewIngress,
  startDaemonReviewPaths,
} from "../src/cli/daemon/run.js";
import { runCli } from "../src/cli/main.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { GhApiError, isGhNotFound } from "../src/github-user/gh-gateway-repository.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const T = 30_000;

interface Check {
  name: string;
  state: string;
  bucket: string;
  link: null;
  workflow: null;
  running: boolean;
}
const PASSED: Check[] = [{ name: "CI", state: "success", bucket: "pass", link: null, workflow: null, running: false }];
const RUNNING: Check[] = [
  { name: "CI", state: "in_progress", bucket: "pending", link: null, workflow: null, running: true },
];

const repositoryRow = (id: string, name: string, useWebhook = false) => ({
  id,
  provider: "github" as const,
  externalId: `acme/${name}`,
  owner: "acme",
  name,
  defaultBranch: "main",
  enabled: true,
  githubHost: "github.com",
  reviewConfigId: "c".repeat(64),
  policyDigest: gjcReviewPolicyDigest(),
  requirePassedCi: true,
  useWebhook,
});

/** What GitHub says about pull request 7 of one repository; `fail` makes every read of the repository throw. */
interface Live {
  requested: boolean;
  checks: Check[];
  fail?: Error | undefined;
  /** Makes only CI reads of the repository throw. */
  ciFail?: Error | undefined;
}

async function makeWorld(names: readonly string[], options: { useWebhook?: boolean } = {}) {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const live = new Map<string, Live>(names.map((name) => [name, { requested: true, checks: [...PASSED] }]));
  const listed: string[] = [];
  const state = (repo: string): Live => {
    const current = live.get(repo)!;
    if (current.fail !== undefined) throw current.fail;
    return current;
  };
  const pullRequest = (repo: string) => ({
    number: 7,
    headRefOid: HEAD,
    baseRefOid: BASE,
    baseRefName: "main",
    title: "Fixture",
    body: "Fixture body",
    authorLogin: "contributor",
    requestedReviewers: state(repo).requested ? ["reviewer"] : [],
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE" as const,
  });
  const gateway = {
    verifyUser: async () => ({ login: "reviewer", id: "101" }),
    getPullRequest: async ({ repo }: { repo: string }) => pullRequest(repo),
    getCoherentPullRequestObservation: async ({ repo }: { repo: string }) => ({
      pullRequest: pullRequest(repo),
      checks: (() => {
        if (state(repo).ciFail !== undefined) throw state(repo).ciFail;
        return [...state(repo).checks];
      })(),
      description: createDescriptionObservationV1({ title: "Fixture", body: "Fixture body" }),
    }),
    listReviewRequestedPullRequests: async ({ repo }: { repo: string }) => {
      listed.push(repo);
      return state(repo).requested
        ? [{ number: 7, headSha: HEAD, baseSha: BASE, requestedReviewers: ["reviewer"] }]
        : [];
    },
    getPullRequestReviewRequests: async ({ repo }: { repo: string }) =>
      state(repo).requested ? [{ login: "reviewer", requestedAt: "2026-09-03T00:00:00.000Z" }] : [],
    getPullRequestReviews: async ({ repo }: { repo: string }) => {
      state(repo);
      return [];
    },
    getPullRequestCommitShas: async () => [HEAD],
    run: async () => ({ exitCode: 0, stdout: JSON.stringify([[]]), stderr: "" }),
  } as unknown as GhGateway;
  const rows = names.map((name, index) => repositoryRow(`repo-${index}`, name, options.useWebhook));
  for (const row of rows) repositories.upsertRepository(row);
  const config = { providers: { github: {} }, repositories: rows };
  const control = await createProductionControlRuntime({
    config,
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
    seams: { gateway },
  });
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  const controls = createDashboardControls(
    repositories,
    control,
    api,
    createReviewIngress(repositories, control, gjcReviewPolicyDigest()),
  );
  const handler = createDashboardHandler({ controls });
  const service = createControlService(controls, api, createControlReviewReader(database));
  const diagnostics: string[] = [];
  return {
    database,
    repositories,
    control,
    live,
    listed,
    diagnostics,
    jobs: () =>
      database.sqlite
        .query<{ repository_id: string; state: string }, []>(
          "SELECT repository_id, state FROM review_jobs ORDER BY rowid",
        )
        .all(),
    /** One startup pass of the control-plane lifecycle, as the daemon runs it. */
    controlPass: async () => {
      const stop = startDaemonLifecycle(
        repositories,
        {
          ...control,
          diagnose: ({ error }) => diagnostics.push(String(error)),
          reconciliationIntervalMs: 600_000,
        },
        createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
      );
      await stop.startupReady;
      await stop();
    },
    /** The control-plane lifecycle and the webhook dispatch, started as runDaemon starts them. */
    startDaemon: () => {
      const runtime = {
        ...control,
        diagnose: ({ error }: { error: unknown }) => diagnostics.push(String(error)),
        reconciliationIntervalMs: 600_000,
        webhookDebounceMs: 1,
      };
      return startDaemonReviewPaths(
        repositories,
        runtime,
        createReviewIngress(repositories, runtime, gjcReviewPolicyDigest()),
        gjcReviewPolicyDigest(),
      );
    },
    http: async (path: string) => {
      const response = await handler(new Request(`http://localhost${path}`));
      return (await response.json()) as unknown;
    },
    cli: async (argv: readonly string[]) => {
      const stdout: string[] = [];
      const exit = await runCli([...argv, "--json"], {
        control: service,
        io: { writeStdout: (value) => stdout.push(value), writeStderr: () => {} },
      });
      return { exit, out: JSON.parse(stdout.join("")) as unknown };
    },
    close: () => database.close(),
  };
}

test(
  "a repository whose discovery fails does not stop discovery of the repositories after it, and shows its error",
  async () => {
    const w = await makeWorld(["gone", "widget"]);
    try {
      w.live.get("gone")!.fail = new GhApiError(1, "gh: Not Found (HTTP 404)");
      await w.controlPass();
      expect(w.jobs()).toEqual([{ repository_id: "repo-1", state: "QUEUED" }]);
      expect(w.diagnostics.some((message) => message.includes("Not Found"))).toBe(true);

      const status = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: unknown }[];
      };
      const byId = new Map(status.repositories.map((row) => [row.id, row]));
      expect(byId.get("repo-0")?.discoveryErrors).toEqual([
        expect.objectContaining({ component: "completed_reviews", kind: "not_found" }),
        expect.objectContaining({ component: "open_prs", kind: "not_found" }),
      ]);
      expect(byId.get("repo-1")?.discoveryErrors).toEqual([]);
      const shown = await w.cli(["repo", "show", "repo-0"]);
      expect(shown.exit).toBe(0);
      expect(JSON.stringify(shown.out)).toContain('"kind":"not_found"');

      // Once the repository answers again its error is gone.
      w.live.get("gone")!.fail = undefined;
      await w.controlPass();
      const recovered = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: unknown }[];
      };
      expect(recovered.repositories.find((row) => row.id === "repo-0")?.discoveryErrors).toEqual([]);
      expect(w.jobs()).toHaveLength(2);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a CI read that fails during discovery is filed under CI, not under review requests",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.ciFail = new GhApiError(1, "gh: Server Error (HTTP 502)");
      await w.controlPass();
      const status = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: { component: string }[] }[];
      };
      expect(status.repositories[0]?.discoveryErrors?.map((error) => error.component)).toEqual(["ci"]);
      // CI answers again: the error clears.
      w.live.get("widget")!.ciFail = undefined;
      await w.controlPass();
      const recovered = (await w.http("/dashboard/api/repositories/status")) as typeof status;
      expect(recovered.repositories[0]?.discoveryErrors).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

test("only an HTTP 404 status is a not-found answer, not a 404 elsewhere in the message", () => {
  expect(isGhNotFound(new GhApiError(1, "gh: Not Found (HTTP 404)"))).toBeTrue();
  expect(isGhNotFound(new GhApiError(1, "HTTP 404: Not Found (https://api.github.com/repos/acme/widget)"))).toBeTrue();
  expect(
    isGhNotFound(new GhApiError(1, "gh: Server Error (HTTP 502) https://api.github.com/repos/acme/widget/pulls/404")),
  ).toBeFalse();
  expect(isGhNotFound(new GhApiError(1, "error: branch main not found in pull request 404"))).toBeFalse();
});

test(
  "a rate-limited repository still stops the whole discovery pass",
  async () => {
    const w = await makeWorld(["limited", "widget"]);
    try {
      w.live.get("limited")!.fail = new GhApiError(1, "HTTP 403: API rate limit exceeded for user ID 101.");
      await w.controlPass();
      expect(w.listed.filter((repo) => repo === "widget")).toEqual([]);
      expect(w.jobs()).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

async function until(condition: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await Bun.sleep(5);
  return condition();
}

test(
  "a check_suite completed webhook admits the requested review without waiting for a poll",
  async () => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    try {
      w.live.get("widget")!.checks = [...RUNNING];
      const daemon = w.startDaemon();
      try {
        await daemon.stop.startupReady;
        expect(w.jobs()).toEqual([]);
        w.live.get("widget")!.checks = [...PASSED];
        await daemon.dispatchWebhook({
          deliveryId: "suite-1",
          event: "check_suite",
          payload: {
            action: "completed",
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            check_suite: { head_sha: HEAD },
          },
        } as never);
        expect(await until(() => w.jobs().length > 0)).toBe(true);
        expect(w.jobs()).toEqual([{ repository_id: "repo-0", state: "QUEUED" }]);
      } finally {
        await daemon.stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a review_requested webhook with passed CI admits exactly one review without waiting for a poll",
  async () => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    try {
      w.live.get("widget")!.requested = false;
      const daemon = w.startDaemon();
      try {
        await daemon.stop.startupReady;
        expect(w.jobs()).toEqual([]);
        w.live.get("widget")!.requested = true;
        await daemon.dispatchWebhook({
          deliveryId: "requested-1",
          event: "pull_request",
          payload: {
            action: "review_requested",
            number: 7,
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            sender: { login: "contributor" },
            requested_reviewer: { login: "reviewer" },
            pull_request: {
              number: 7,
              head: { sha: HEAD },
              base: { sha: BASE },
              html_url: "https://github.com/acme/widget/pull/7",
            },
          },
        } as never);
        expect(w.jobs()).toEqual([{ repository_id: "repo-0", state: "QUEUED" }]);
      } finally {
        await daemon.stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

type Card = { repositoryId?: string; pullRequestNumber?: number; kind?: string; tag?: string };
const requestCard = async (w: Awaited<ReturnType<typeof makeWorld>>): Promise<Card | undefined> =>
  ((await w.http("/dashboard/api/status")) as { cards: Card[] }).cards.find((card) => card.pullRequestNumber === 7);

test(
  "switching automatic reviews off or removing the repository drops its waiting request card; switching on brings it back",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.checks = [...RUNNING];
      await w.controlPass();
      expect(await requestCard(w)).toMatchObject({ repositoryId: "repo-0", kind: "QUEUED", tag: "CI RUNNING" });

      expect((await w.cli(["repo", "update", "repo-0", "--enabled", "false"])).exit).toBe(0);
      await w.controlPass();
      expect(await requestCard(w)).toBeUndefined();

      expect((await w.cli(["repo", "update", "repo-0", "--enabled", "true"])).exit).toBe(0);
      await w.controlPass();
      expect(await requestCard(w)).toMatchObject({ repositoryId: "repo-0", kind: "QUEUED", tag: "CI RUNNING" });

      expect((await w.cli(["repo", "remove", "repo-0"])).exit).toBe(0);
      await w.controlPass();
      expect(await requestCard(w)).toBeUndefined();
      expect(w.jobs()).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a CI failure recorded earlier clears on the next pass of a repository with no pending CI",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.requested = false;
      w.repositories.recordDiscoveryHealth("repo-0", "ci", "rate_limited");
      await w.controlPass();
      const status = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: unknown }[];
      };
      expect(status.repositories.find((row) => row.id === "repo-0")?.discoveryErrors).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);
