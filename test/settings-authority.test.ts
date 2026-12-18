// The database is the only authority for what the dashboard and CLI can change.
// These tests start the real control-plane entrypoint (runDaemon) in a child
// process with a fake review runtime, against a file-backed database.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli/main.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { recordCurrentCiSnapshot } from "./fixtures/repositories.js";

const passingCiProof = {
  ciEvaluatorVersion: 1 as const,
  rollupState: "SUCCESS" as const,
  ciPolicyResult: "SATISFIED" as const,
};

const controlEntry = new URL("../src/cli/daemon/run.ts", import.meta.url).href;

let directory: string;
let configPath: string;
let databasePath: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "parang-settings-authority-"));
  configPath = join(directory, "config.toml");
  databasePath = join(directory, "state.sqlite");
  await writeFile(
    join(directory, "daemon.ts"),
    `
import { runDaemon } from ${JSON.stringify(controlEntry)};
// Sends Telegram's Bot API calls to a local receiver.
const telegramApi = process.env.TELEGRAM_API;
if (telegramApi !== undefined) {
  const send = globalThis.fetch;
  globalThis.fetch = (input, init) => send(String(input).replace("https://api.telegram.org", telegramApi), init);
}
const runtime = {
  refreshCi: async (repository, pullRequestNumber, headSha) => {
    const status = process.env.FAKE_CI_STATUS;
    if (status === undefined) return undefined;
    return {
      repositoryId: repository.id,
      pullRequestNumber,
      headSha,
      baseSha: process.env.FAKE_BASE_SHA ?? "b".repeat(40),
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      status,
      running: false,
    };
  },
  ...(process.env.FAKE_AUTOMATIC_ELIGIBILITY === "true"
    ? {
        automaticReviewEligibility: async () => ({
          requested: true,
          requestEpoch: process.env.FAKE_REQUEST_EPOCH ?? "",
          requestAuthority: "assignment",
        }),
      }
    : {}),
  executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
  diagnose: (diagnostic) => console.error(String(diagnostic.error)),
};
try {
  await runDaemon(process.env.CONFIG, runtime);
} catch (error) { console.error(String(error)); process.exitCode = 1; }
`,
  );
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function availablePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

interface RunningDaemon {
  readonly http: (path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;
  /** Stops the daemon and returns its stderr. */
  readonly stop: () => Promise<string>;
}

/** Starts the control plane and resolves once its HTTP listener answers; rejects with stderr if it exits. */
async function startDaemon(environment: Readonly<Record<string, string>> = {}): Promise<RunningDaemon> {
  const port = availablePort();
  const child = Bun.spawn([process.execPath, join(directory, "daemon.ts")], {
    env: {
      ...process.env,
      CONFIG: configPath,
      PARANG_DATABASE_PATH: databasePath,
      PARANG_GITHUB_USER_TOKEN: "fixture-token",
      PARANG_GITHUB_USER_LOGIN: "fixture",
      PARANG_HTTP_HOST: "127.0.0.1",
      PARANG_HTTP_PORT: String(port),
      PARANG_POLL_INTERVAL_MS: "30000",
      PARANG_GITHUB_WEBHOOK_SECRET: "",
      PARANG_DASHBOARD_TRUST_TAILNET: "true",
      ...environment,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  void new Response(child.stdout).text();
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`daemon exited ${child.exitCode}: ${await stderr}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(500) })).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`daemon did not start: ${await stderr}`);
    }
    await Bun.sleep(20);
  }
  return {
    http: async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    },
    stop: async () => {
      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
      return await stderr;
    },
  };
}

function withRepositories<T>(use: (repositories: Repositories, database: ParangDatabase) => T): T {
  const database = new ParangDatabase(databasePath);
  try {
    return use(new Repositories(database), database);
  } finally {
    database.close();
  }
}

const warnings = (stderr: string): string[] =>
  stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as { level: string; message: string })
    .filter((entry) => entry.level === "warn")
    .map((entry) => entry.message);

const repositoryPolicyGateway: GhGateway = {
  verifyUser: async () => {
    throw new Error("unexpected GitHub user verification");
  },
  getPullRequest: async () => {
    throw new Error("unexpected GitHub pull request read");
  },
  getPullRequestChecks: async () => {
    throw new Error("unexpected GitHub checks read");
  },
  run: async () => {
    throw new Error("unexpected GitHub command");
  },
};

const widget = {
  id: "widget",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
};

test("writing the same GitHub host differently keeps every review identity and the queue", async () => {
  await writeFile(configPath, "[providers.github]\n");
  withRepositories((repositories) =>
    repositories.createRepository({
      ...widget,
      githubHost: "github.com",
      reviewConfigId: "0".repeat(64),
      policyDigest: gjcReviewPolicyDigest(),
    }),
  );
  // The first start computes the current identity for the row.
  await (await startDaemon()).stop();
  const reviewConfigId = withRepositories((repositories) => repositories.getRepository("widget")?.reviewConfigId);
  expect(reviewConfigId).toMatch(/^[0-9a-f]{64}$/);
  const queued = withRepositories((repositories) => {
    const description = createDescriptionObservationV1({ title: "Fixture", body: "Same host" });
    const job = repositories.recordCiAndEnqueue(
      "widget",
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      {
        baseSha: "b".repeat(40),
        reviewConfigId: reviewConfigId!,
        policyDigest: gjcReviewPolicyDigest(),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      {
        reviewConfigId: reviewConfigId!,
        policyDigest: gjcReviewPolicyDigest(),
        ...passingCiProof,
      },
    );
    if (!job) throw new Error("expected a queued review");
    return job;
  });

  for (const apiUrl of ['"https://api.github.com"', '"https://api.github.com/"']) {
    await writeFile(configPath, `[providers.github]\napiUrl = ${apiUrl}\n`);
    await (await startDaemon()).stop();
    withRepositories((repositories, database) => {
      expect(repositories.getRepository("widget")?.reviewConfigId).toBe(reviewConfigId);
      const job = database.sqlite
        .query<{ review_config_id: string; completion_code: string | null }, [string]>(
          "SELECT review_config_id, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(queued.id);
      expect(job).toEqual({ review_config_id: reviewConfigId!, completion_code: null });
    });
  }
}, 60_000);

test("[[repositories]] and maxConcurrentReviews in the file are ignored with one warning", async () => {
  await writeFile(
    configPath,
    `maxConcurrentReviews = 40
[providers.github]

[[repositories]]
id = "from-file"
provider = "github"
externalId = "acme/from-file"
owner = "acme"
name = "from-file"
defaultBranch = "main"
enabled = true
`,
  );
  const first = await startDaemon();
  expect((await first.http("/dashboard/api/environments")).body).toMatchObject({
    environments: [expect.objectContaining({ id: "local", laneLimit: 3 })],
    admissionHold: { held: false, reasons: [] },
  });
  expect((await first.http("/dashboard/api/concurrency")).status).toBe(404);
  const stderr = await first.stop();
  const messages = warnings(stderr);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("[[repositories]]");
  expect(messages[0]).toContain("maxConcurrentReviews");
  expect(messages[0]).toContain("parang repo");
  expect(withRepositories((repositories) => repositories.listRepositories())).toEqual([]);

  withRepositories((repositories) => setLocalLaneLimit(repositories, 5));
  const second = await startDaemon();
  expect((await second.http("/dashboard/api/environments")).body).toMatchObject({
    environments: [expect.objectContaining({ id: "local", laneLimit: 5 })],
    admissionHold: { held: false, reasons: [] },
  });
  await second.stop();

  const output: string[] = [];
  const errors: string[] = [];
  expect(
    await runCli(["config", "validate", configPath, "--json"], {
      io: { writeStdout: (value) => output.push(value), writeStderr: (value) => errors.push(value) },
    }),
  ).toBe(0);
  expect(errors).toEqual([]);
  const validated = JSON.parse(output.join("")) as { ok: boolean; data: { valid: boolean; warnings: string[] } };
  expect(validated.ok).toBeTrue();
  // The same warning as the daemon's, plus the preset check that needs the GJC directory.
  expect(validated.data.warnings).toEqual([
    ...messages,
    ...(process.env.PARANG_GJC_AGENT_DIR ? [] : ["gjc.preset was not checked: PARANG_GJC_AGENT_DIR is not set"]),
  ]);
}, 60_000);

test("a dashboard-added repository also listed in the file under another id does not stop the daemon", async () => {
  await writeFile(configPath, "[providers.github]\n");
  const first = await startDaemon();
  const added = await first.http("/dashboard/api/repositories", {
    repositoryUrl: "https://github.com/acme/widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: true,
    autoSelfReview: true,
  });
  expect(added.status).toBe(201);
  await first.stop();

  await writeFile(
    configPath,
    `[providers.github]

[[repositories]]
id = "widget"
provider = "github"
externalId = "acme/widget"
owner = "acme"
name = "widget"
defaultBranch = "main"
enabled = true
`,
  );
  const second = await startDaemon();
  expect(((await second.http("/dashboard/api/repositories")).body as { id: string }[]).map((row) => row.id)).toEqual([
    (added.body as { id: string }).id,
  ]);
  await second.stop();
}, 60_000);

test("notification targets come from the environment; [notifications] in the file is ignored with a warning", async () => {
  const received: string[] = [];
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      received.push(new URL(request.url).pathname);
      return new Response(null, { status: 204 });
    },
  });
  try {
    const base = `http://127.0.0.1:${receiver.port}`;
    await writeFile(configPath, `[providers.github]\n\n[notifications]\ndiscordWebhookUrl = "${base}/from-file"\n`);
    withRepositories((repositories) => repositories.enqueueOutbox("review.failed", { pullRequestNumber: 7 }));
    const daemon = await startDaemon({ PARANG_DISCORD_WEBHOOK_URL: `${base}/from-environment` });
    const deadline = Date.now() + 10_000;
    while (received.length === 0 && Date.now() < deadline) await Bun.sleep(20);
    const stderr = await daemon.stop();
    expect(received).toEqual(["/from-environment"]);
    const messages = warnings(stderr);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("[notifications]");
    expect(messages[0]).toContain("PARANG_DISCORD_WEBHOOK_URL");
  } finally {
    receiver.stop(true);
  }
}, 60_000);

test("Slack and Telegram notification targets come from the environment; Telegram needs both values", async () => {
  const received: string[] = [];
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      received.push(new URL(request.url).pathname);
      return Response.json({ ok: true });
    },
  });
  try {
    const base = `http://127.0.0.1:${receiver.port}`;
    await writeFile(configPath, "[providers.github]\n");
    withRepositories((repositories) => {
      repositories.enqueueOutbox("review.failed", { pullRequestNumber: 7, provider: "slack" });
      repositories.enqueueOutbox("review.failed", { pullRequestNumber: 8, provider: "telegram" });
    });
    const telegram = { PARANG_TELEGRAM_BOT_TOKEN: "fixture-bot", TELEGRAM_API: base };
    // A bot token without a chat id starts the daemon without Telegram.
    await (await startDaemon(telegram)).stop();
    expect(received).toEqual([]);

    const daemon = await startDaemon({
      ...telegram,
      PARANG_TELEGRAM_CHAT_ID: "42",
      PARANG_SLACK_WEBHOOK_URL: `${base}/slack`,
    });
    const deadline = Date.now() + 10_000;
    while (received.length < 2 && Date.now() < deadline) await Bun.sleep(20);
    await daemon.stop();
    expect(received.sort()).toEqual(["/botfixture-bot/sendMessage", "/slack"]);
  } finally {
    receiver.stop(true);
  }
}, 60_000);

test("the daemon's dashboard status names the running version exactly as parang --version prints it", async () => {
  await writeFile(configPath, "[providers.github]\n");
  const printed: string[] = [];
  expect(
    await runCli(["--version"], { io: { writeStdout: (value) => printed.push(value), writeStderr: () => {} } }),
  ).toBe(0);
  const line = printed.join("").trimEnd();
  expect(line).toMatch(/^parang \S+ \((?:[0-9a-f]{7}|unknown)\)$/);
  const daemon = await startDaemon();
  try {
    expect(await daemon.http("/dashboard/api/status")).toMatchObject({ status: 200, body: { version: line } });
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a daemon whose start fails after the webhook timer started exits non-zero", async () => {
  // The production runtime needs real GitHub credentials, so this runs `parang daemon`
  // the way src/cli/bin.ts does, with the fake runtime.
  await writeFile(
    join(directory, "cli.ts"),
    `
import { runCli } from ${JSON.stringify(new URL("../src/cli/main.ts", import.meta.url).href)};
import { runDaemon } from ${JSON.stringify(controlEntry)};
const runtime = { refreshCi: async () => undefined, executeReview: async () => ({ verdict: "APPROVED", detail: {} }) };
process.exitCode = await runCli(["daemon"], { startDaemon: (path) => runDaemon(path, runtime) });
`,
  );
  await writeFile(
    configPath,
    '[providers.github]\n\n[ingress.slack]\nworkspaceId = "T1"\nchannelId = "C1"\nactorId = "U1"\n',
  );
  const child = Bun.spawn([process.execPath, join(directory, "cli.ts")], {
    env: {
      ...process.env,
      PARANG_CONFIG_PATH: configPath,
      PARANG_DATABASE_PATH: databasePath,
      PARANG_GITHUB_USER_TOKEN: "fixture-token",
      PARANG_GITHUB_USER_LOGIN: "fixture",
      PARANG_HTTP_HOST: "127.0.0.1",
      PARANG_HTTP_PORT: String(availablePort()),
      PARANG_GITHUB_WEBHOOK_SECRET: "",
      PARANG_SLACK_SIGNING_SECRET: "fixture-secret",
      PARANG_SLACK_BOT_TOKEN: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  // A timer left running would keep the process alive.
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    expect(await child.exited).toBe(2);
  } finally {
    clearTimeout(timeout);
  }
  expect(await stderr).toContain("PARANG_SLACK_BOT_TOKEN must be set");
}, 30_000);

test("settings that change the review identity queue reviews again under it; scheduling switches do not", async () => {
  await writeFile(configPath, "[providers.github]\n");
  const daemon = await startDaemon();
  const added = await daemon.http("/dashboard/api/repositories", {
    repositoryUrl: "https://github.com/acme/widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: true,
    autoSelfReview: true,
  });
  const id = (added.body as { id: string }).id;
  let pullRequestNumber = 0;
  const queue = (): string =>
    withRepositories((repositories) => {
      pullRequestNumber += 1;
      const description = createDescriptionObservationV1({ title: "Fixture", body: "Settings" });
      const job = repositories.recordCiAndEnqueue(
        id,
        pullRequestNumber,
        String(pullRequestNumber).repeat(40),
        "PASSED",
        undefined,
        {
          baseSha: "b".repeat(40),
          reviewConfigId: repositories.getRepository(id)!.reviewConfigId!,
          policyDigest: gjcReviewPolicyDigest(),
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        },
        false,
        false,
        0,
        undefined,
        {
          reviewConfigId: repositories.getRepository(id)!.reviewConfigId!,
          policyDigest: gjcReviewPolicyDigest(),
          ...passingCiProof,
        },
      );
      if (!job) throw new Error("expected a queued review");
      return job.id;
    });
  const job = (jobId: string) =>
    withRepositories((_, database) =>
      database.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(jobId),
    );
  const liveJob = () =>
    withRepositories((repositories, database) =>
      database.sqlite
        .query<{ id: string; review_config_id: string }, [string]>(
          "SELECT id, review_config_id FROM review_jobs WHERE repository_id = ? AND state = 'QUEUED'",
        )
        .all(id)
        .map((live) => ({
          ...live,
          current: live.review_config_id === repositories.getRepository(id)!.reviewConfigId,
        })),
    );
  const jobId = queue();
  let liveId = jobId;
  try {
    for (const [setting, requeued] of [
      [{ enabled: false }, false],
      [{ enabled: true }, false],
      [{ requiredCiChecks: [] }, false],
      [{ requirePassedCi: false }, false],
      [{ requirePassedCi: true }, true],
      [{ autoSelfReview: false }, false],
      [{ autoSelfReview: true }, false],
      [{ ciSource: "graphql_status_check_rollup" }, true],
      [{ requiredCiChecks: ["build"] }, true],
      [{ requiredCiChecks: ["build"] }, false],
    ] as const) {
      expect(await daemon.http("/dashboard/api/repositories/settings", { repositoryId: id, ...setting })).toMatchObject(
        {
          status: 200,
          body: { reviewsRequeued: requeued },
        },
      );
      // The one queued review stays queued, as a new job under the new identity when it changed.
      const [live, ...others] = liveJob();
      expect([setting, others, live?.current, live?.id === liveId]).toEqual([setting, [], true, !requeued]);
      if (requeued) {
        expect(job(liveId)).toEqual({ state: "CANCELLED", completion_code: "superseded_evidence_epoch" });
        liveId = live!.id;
      }
    }
    expect(job(jobId)).toEqual({ state: "CANCELLED", completion_code: "superseded_evidence_epoch" });
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("dashboard scheduling, CI source and required checks are saved and survive a restart", async () => {
  await writeFile(configPath, "[providers.github]\n");
  const first = await startDaemon();
  const added = await first.http("/dashboard/api/repositories", {
    repositoryUrl: "https://github.com/acme/widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: true,
    autoSelfReview: true,
  });
  const id = (added.body as { id: string }).id;
  for (const setting of [
    { autoSelfReview: false },
    { ciSource: "graphql_status_check_rollup" },
    { requiredCiChecks: ["build", "lint, strict"] },
  ])
    expect((await first.http("/dashboard/api/repositories/settings", { repositoryId: id, ...setting })).status).toBe(
      200,
    );
  expect((await first.http("/dashboard/api/repositories/settings", { repositoryId: id, ciSource: "x" })).status).toBe(
    400,
  );
  const edited = withRepositories((repositories) => repositories.getRepository(id));
  const invalidScheduling = await first.http("/dashboard/api/repositories/settings", {
    repositoryId: id,
    autoSelfReview: "false",
  });
  expect(invalidScheduling.status).toBe(400);
  for (const patch of [
    { commentOnSelfReview: false },
    { commentOnSelfReview: true, autoSelfReview: true },
    { unknownSetting: false },
  ]) {
    const rejected = await first.http("/dashboard/api/repositories/settings", { repositoryId: id, ...patch });
    expect(rejected).toEqual({
      status: 400,
      body: {
        error:
          "repositoryId and one of enabled, requirePassedCi, autoSelfReview, prNotices, ciSource, requiredCiChecks are required",
      },
    });
  }
  expect(withRepositories((repositories) => repositories.getRepository(id))).toEqual(edited);
  await first.stop();

  const second = await startDaemon();
  const listed = ((await second.http("/dashboard/api/repositories")).body as Record<string, unknown>[])[0];
  await second.stop();
  expect(listed).toMatchObject({
    id,
    autoSelfReview: false,
    ciSource: "graphql_status_check_rollup",
    requiredCiChecks: ["build", "lint, strict"],
  });
  expect(listed).not.toHaveProperty("commentOnSelfReview");
  expect(withRepositories((repositories) => repositories.getRepository(id))).toEqual(edited);
}, 60_000);

test("dashboard require passed CI relaxation preserves a running review claim and policy identity", async () => {
  await writeFile(configPath, "[providers.github]\n");
  const daemon = await startDaemon();
  const added = await daemon.http("/dashboard/api/repositories", {
    repositoryUrl: "https://github.com/acme/widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: true,
    autoSelfReview: true,
  });
  const id = (added.body as { id: string }).id;
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  try {
    const seeded = withRepositories((repositories, database) => {
      markLocalReady(repositories);
      const stored = repositories.getRepository(id)!;
      if (stored.reviewConfigId === undefined) throw new Error("expected stored repository review identity");
      const description = createDescriptionObservationV1({ title: "Running", body: "Policy relaxation" });
      const queued = repositories.recordCiAndEnqueue(
        id,
        7,
        head,
        "PASSED",
        undefined,
        {
          baseSha: base,
          reviewConfigId: stored.reviewConfigId,
          policyDigest: gjcReviewPolicyDigest(),
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        },
        false,
        false,
        0,
        undefined,
        {
          reviewConfigId: stored.reviewConfigId,
          policyDigest: gjcReviewPolicyDigest(),
          ...passingCiProof,
        },
      );
      if (!queued) throw new Error("expected a queued review");
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected a running review");
      return {
        jobId: claimed.id,
        reviewConfigId: stored.reviewConfigId,
        job: database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(claimed.id),
        run: database.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").get(claimed.id),
      };
    });
    expect(
      await daemon.http("/dashboard/api/repositories/settings", { repositoryId: id, requirePassedCi: false }),
    ).toMatchObject({
      status: 200,
      body: { requirePassedCi: false, reviewsRequeued: false },
    });
    withRepositories((repositories, database) => {
      expect(repositories.getRepository(id)).toMatchObject({
        requirePassedCi: false,
        reviewConfigId: seeded.reviewConfigId,
      });
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(seeded.jobId)).toEqual(seeded.job);
      expect(database.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").get(seeded.jobId)).toEqual(seeded.run);
      expect(
        database.sqlite
          .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ?")
          .get(id),
      ).toEqual({ count: 1 });
    });
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a persisted require passed CI relaxation wakes backed-off waiting requests when the daemon restarts", async () => {
  await writeFile(configPath, "[providers.github]\n");
  const first = await startDaemon();
  const added = await first.http("/dashboard/api/repositories", {
    repositoryUrl: "https://github.com/acme/widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: true,
    autoSelfReview: true,
  });
  const id = (added.body as { id: string }).id;
  await first.stop();
  const head = "c".repeat(40);
  const base = "b".repeat(40);
  const requestEpoch = "2026-12-01T00:00:00.000Z";
  let relaxedConfigId = "";
  const setup = new ParangDatabase(databasePath);
  try {
    const repositories = new Repositories(setup);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: id,
      pullRequestNumber: 8,
      headSha: head,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    recordCurrentCiSnapshot(repositories, id, 8, head, "FAILED", undefined, false, "f".repeat(64));
    recordCurrentCiSnapshot(repositories, id, 8, head, "FAILED", undefined, false, "f".repeat(64));
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway: repositoryPolicyGateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const relaxed = await api.update!(id, { requirePassedCi: false });
    expect(relaxed).toMatchObject({ reviewsRequeued: false, repository: { requirePassedCi: false } });
    const relaxedRepository = repositories.getRepository(id)!;
    if (relaxedRepository.reviewConfigId === undefined) throw new Error("expected relaxed repository review identity");
    relaxedConfigId = relaxedRepository.reviewConfigId;
  } finally {
    setup.close();
  }
  const second = await startDaemon({
    FAKE_CI_STATUS: "FAILED",
    FAKE_BASE_SHA: base,
    FAKE_AUTOMATIC_ELIGIBILITY: "true",
    FAKE_REQUEST_EPOCH: requestEpoch,
  });
  const observer = new ParangDatabase(databasePath);
  try {
    const repositories = new Repositories(observer);
    expect(repositories.getRepository(id)).toMatchObject({
      requirePassedCi: false,
      reviewConfigId: relaxedConfigId,
    });
    let waiting: { state: string; review_config_id: string; request_authority: string } | null | undefined;
    for (let attempt = 0; attempt < 750 && waiting == null; attempt += 1) {
      waiting = observer.sqlite
        .query<{ state: string; review_config_id: string; request_authority: string }, [string]>(
          "SELECT state, review_config_id, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = 8",
        )
        .get(id);
      if (waiting == null) await Bun.sleep(20);
    }
    expect(waiting).toMatchObject({
      state: "QUEUED",
      review_config_id: relaxedConfigId,
      request_authority: "assignment",
    });
    expect(
      observer.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND pull_request_number = 8",
        )
        .get(id),
    ).toEqual({ count: 1 });
  } finally {
    observer.close();
    await second.stop();
  }
}, 60_000);
