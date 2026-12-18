import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { gjcReviewPolicyBinding, gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ciProof } from "./fixtures/ci-rollup.js";

const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
const controlEntry = new URL("../src/cli/daemon/run.ts", import.meta.url).href;

function availablePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

async function until(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function exited(child: ReturnType<typeof Bun.spawn>): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      child.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Child did not exit")), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test.skipIf(process.platform !== "linux")(
  "unprovisioned local executor does not prevent production worker startup or become ready through HTTP",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "parang-unprovisioned-worker-"));
    const databasePath = join(directory, "state.sqlite");
    const database = new ParangDatabase(databasePath);
    const repositories = new Repositories(database);
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const local = repositories.computeEnvironments.get("local")!;
      const saved = repositories.computeEnvironments.confirmLocal(local.revision, { laneLimit: 2 });
      const configPath = join(directory, "config.toml");
      await writeFile(configPath, '[providers.github]\n[gjc]\npreset = "not-provisioned-locally"\n');
      const fixturePath = join(directory, "worker.ts");
      const production = new URL("../src/runtime/production.ts", import.meta.url).pathname;
      await writeFile(
        fixturePath,
        `
import { mock } from "bun:test";
const production = await import(${JSON.stringify(production)});
mock.module(${JSON.stringify(production)}, () => ({
  ...production,
  // Keep real bootstrap, singleton, registry manager and local probe. Only
  // GitHub/network model execution is outside this local startup assertion.
  createProductionReviewWorkerRuntime: async () => ({
    executeReview: async () => { throw new Error("Unprovisioned local executor must never run"); },
    isWorktreeReclaimable: () => false,
  }),
}));
const { runReviewWorker } = await import(${JSON.stringify(workerEntry)});
try { await runReviewWorker(process.env.CONFIG); }
catch (error) { console.error(String(error)); process.exitCode = 1; }
`,
      );
      const port = availablePort();
      const environment: Record<string, string | undefined> = {
        ...process.env,
        CONFIG: configPath,
        PARANG_DATABASE_PATH: databasePath,
        PARANG_WORKSPACE_ROOT: join(directory, "workspaces"),
        PARANG_WORKER_METRICS_PORT: String(port),
      };
      delete environment.PARANG_GJC_AGENT_DIR;
      const worker = Bun.spawn([process.execPath, fixturePath], { env: environment, stdout: "pipe", stderr: "pipe" });
      child = worker;
      const stdout = new Response(worker.stdout).text();
      const stderr = new Response(worker.stderr).text();
      await until(async () => {
        try {
          return (await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(500) })).ok;
        } catch {
          return false;
        }
      }, "unprovisioned worker HTTP listener");
      await until(
        async () => repositories.computeEnvironments.get("local")!.status === "blocked",
        "local-only blocked observation",
      );
      expect(child.exitCode).toBeNull();
      expect(repositories.computeEnvironments.get("local")).toMatchObject({
        revision: saved.revision,
        laneLimit: 2,
        status: "blocked",
        onlineLanes: 0,
        availableLanes: 0,
        diagnostic:
          "Provision PARANG_GJC_AGENT_DIR for local reviews and restart the worker; remote environments remain available.",
      });
      child.kill("SIGTERM");
      expect(await exited(child)).toBe(0);
      expect(await stdout).toBe("");
      expect(await stderr).toBe("");
      expect(repositories.computeEnvironments.get("local")).toMatchObject({
        laneLimit: 2,
        status: "offline",
        onlineLanes: 0,
      });
    } finally {
      if (child?.exitCode === null) child.kill("SIGKILL");
      await child?.exited;
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);

test.each([
  "pre_marker",
  "pr_rollup_v1_default",
  "pr_rollup_v1_graphql",
  "pr_rollup_v2_default",
  "pr_rollup_v2_graphql",
  "both_null",
  "config_null",
  "digest_null",
] as const)("worker-first startup requires fresh non-running passing CI with %s legacy evidence", async (legacyCiIdentity) => {
  const directory = await mkdtemp(join(tmpdir(), "parang-worker-first-"));
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const databasePath = join(directory, "state.sqlite");
  const database = new ParangDatabase(databasePath);
  const repositories = new Repositories(database);
  try {
    const configPath = join(directory, "config.toml");
    await writeFile(configPath, '[providers.github]\napiUrl = "https://api.github.com"\n');
    const repository = {
      id: "worker-first-repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: true,
      ciSource: legacyCiIdentity.endsWith("_default")
        ? ("rest_check_runs" as const)
        : ("graphql_status_check_rollup" as const),
    };
    const policyDigest = gjcReviewPolicyDigest();
    // Reconstruct unversioned, supersession-derived, or unguarded buffered CI
    // explicitly. Never derive historical identity from the current helper.
    const previousContract = legacyCiIdentity.startsWith("pr_rollup_v1")
      ? "pr-rollup-v1"
      : legacyCiIdentity.startsWith("pr_rollup_v2")
        ? "pr-rollup-v2"
        : undefined;
    const previousConfigId = sha256Hex(
      canonicalizeJson({
        repository: {
          ...repository,
          requirePassedCi: true,
          requiredCiChecks: [],
          ...(previousContract === undefined ? {} : { ciObservationContract: previousContract }),
        },
        githubHost: "github.com",
        reviewPolicy: { policyBinding: gjcReviewPolicyBinding(), policyBindingDigest: policyDigest },
      }),
    );
    const reviewConfigId = policyReviewConfigId(repository, "github.com");
    repositories.upsertRepository({
      ...repository,
      githubHost: "github.com",
      reviewConfigId: previousConfigId,
      policyDigest,
    });
    const description = createDescriptionObservationV1({ title: "Worker first", body: "Do not trust pre-rollup CI" });
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const initial = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: previousConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!initial) throw new Error("Fixture did not enqueue a pre-rollup automatic review");
    expect(initial).toMatchObject({ state: "QUEUED", requestAuthority: "assignment" });
    // v83 added nullable snapshot policy columns without backfilling old CI.
    // Keep the valid admitted job and old repository identity intact: startup
    // must rotate that job without treating any unbound PASS as current CI.
    if (["both_null", "config_null", "digest_null"].includes(legacyCiIdentity)) {
      database.sqlite
        .query("UPDATE ci_snapshots SET review_config_id = ?, policy_digest = ?")
        .run(
          legacyCiIdentity === "digest_null" ? reviewConfigId : null,
          legacyCiIdentity === "config_null" ? policyDigest : null,
        );
    }
    const oldSnapshots = database.sqlite.query("SELECT * FROM ci_snapshots").all();
    const eventsPath = join(directory, "worker.events");
    const fixturePath = join(directory, "worker-first.ts");
    const workerPort = availablePort();
    await writeFile(
      fixturePath,
      `
import { appendFileSync } from "node:fs";
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const event = (value) => appendFileSync(process.env.EVENTS, JSON.stringify(value) + "\\n");
let release;
const held = new Promise((resolve) => { release = resolve; });
try {
  await runReviewWorker(process.env.CONFIG, {
    reviewPollIntervalMs: 20,
    reviewHeartbeatIntervalMs: 20,
    // Observe actual pump turns rather than using a sleep as proof of no claim.
    rateLimitGate: { isBlocked: () => { event({ type: "poll" }); return false; } },
    executeReview: async (job) => {
      event({ type: "execute", id: job.id, claimToken: job.claimToken, headSha: job.headSha,
        baseSha: job.baseSha, reviewConfigId: job.reviewConfigId, policyDigest: job.policyDigest,
        requestAuthority: job.requestAuthority });
      await held;
      return { verdict: "APPROVED", detail: {} };
    },
    stopReviewRuntime: async () => { event({ type: "stop" }); release(); },
    isWorktreeReclaimable: () => false,
    diagnose: (diagnostic) => console.error(String(diagnostic.error)),
  });
} catch (error) { console.error(String(error)); process.exitCode = 1; }
`,
    );
    // No daemon process runs: policy reconciliation must belong to worker startup too.
    const child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        EVENTS: eventsPath,
        CONFIG: configPath,
        PARANG_DATABASE_PATH: databasePath,
        PARANG_WORKSPACE_ROOT: join(directory, "workspaces"),
        PARANG_GJC_AGENT_DIR: directory,
        PARANG_WORKER_METRICS_PORT: String(workerPort),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.push(child);
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    const records = async (): Promise<
      Array<{ type: string; id?: string; claimToken?: string; reviewConfigId?: string }>
    > => {
      const text = await readFile(eventsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      return text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };
    await until(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${workerPort}/metrics`, { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        return false;
      }
    }, "worker-only metrics readiness");
    await until(
      async () => (await records()).filter((event) => event.type === "poll").length >= 6,
      "initial worker claim pump turns",
    );
    expect(repositories.getRepository(repository.id)?.reviewConfigId).toBe(reviewConfigId);
    const replacement = repositories.getActiveReviewJobForHead(repository.id, 7, headSha);
    expect(replacement).toMatchObject({
      state: "QUEUED",
      reviewConfigId,
      policyDigest,
      headSha,
      baseSha,
      requestAuthority: "assignment",
    });
    expect(reviewConfigId).not.toBe(previousConfigId);
    expect(replacement?.id).not.toBe(initial.id);
    expect(
      database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(initial.id),
    ).toEqual({
      state: "CANCELLED",
      completion_code: "superseded_evidence_epoch",
    });
    expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(oldSnapshots);
    const waitForPolls = async () => {
      const before = (await records()).filter((event) => event.type === "poll").length;
      await until(
        async () => (await records()).filter((event) => event.type === "poll").length >= before + 6,
        "worker claim pump turns",
      );
    };
    const expectNoClaim = async () => {
      await waitForPolls();
      expect((await records()).filter((event) => event.type === "execute")).toEqual([]);
      expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual([]);
      expect(repositories.getActiveReviewJobForHead(repository.id, 7, headSha)).toMatchObject({
        id: replacement!.id,
        state: "QUEUED",
      });
    };
    await expectNoClaim(); // The retained older-contract PASSED must not unlock the new policy.
    for (const [status, running, proof] of [
      ["FAILED", false, ciProof("FAILURE", "NO_EVIDENCE")],
      ["PENDING", false, ciProof("PENDING", "NO_EVIDENCE")],
      ["PASSED", true, ciProof("SUCCESS", "SATISFIED")],
    ] as const) {
      repositories.recordCiSnapshot(repository.id, 7, headSha, status, undefined, running, undefined, {
        reviewConfigId,
        policyDigest,
        ...proof,
      });
      await expectNoClaim();
    }
    repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    await until(async () => (await records()).some((event) => event.type === "execute"), "fresh-policy exact claim");
    await waitForPolls();
    const executions = (await records()).filter((event) => event.type === "execute");
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({
      id: replacement!.id,
      headSha,
      baseSha,
      reviewConfigId,
      policyDigest,
      requestAuthority: "assignment",
    });
    expect(executions[0]?.claimToken).toBeString();
    expect(database.sqlite.query("SELECT job_id, state FROM review_runs").all()).toEqual([
      { job_id: replacement!.id, state: "RUNNING" },
    ]);
    child.kill("SIGTERM");
    expect(await exited(child)).toBe(0);
    expect((await records()).filter((event) => event.type === "stop")).toHaveLength(1);
    expect((await records()).filter((event) => event.type === "execute")).toHaveLength(1);
    expect(await stderr).toBe("");
    await stdout;
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.all(children.map((child) => child.exited));
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test("separate entrypoints isolate signals and exact claims, and reject a second worker on the database inode", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-process-"));
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const databasePath = join(directory, "state.sqlite");
  const database = new ParangDatabase(databasePath);
  const repositories = new Repositories(database);
  try {
    const configPath = join(directory, "config.toml");
    await writeFile(configPath, '[providers.github]\napiUrl = "https://api.github.com"\n');
    const repository = {
      id: "process-repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: false,
      useWebhook: false,
    };
    const reviewConfigId = policyReviewConfigId(repository, "github.com");
    const policyDigest = gjcReviewPolicyDigest();
    repositories.upsertRepository({ ...repository, githubHost: "github.com", reviewConfigId, policyDigest });
    const description = createDescriptionObservationV1({ title: "Process fixture", body: "Exact claim isolation" });
    const enqueue = (number: number) => {
      const reviewConfigId = repositories.getEnabledRepository("process-repo")?.reviewConfigId;
      if (reviewConfigId === undefined) throw new Error("Fixture repository policy identity is missing");
      const job = repositories.recordCiAndEnqueue("process-repo", number, "a".repeat(40), "PASSED", undefined, {
        baseSha: "b".repeat(40),
        reviewConfigId,
        policyDigest,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      });
      if (!job) throw new Error("Fixture did not enqueue a review");
      return job;
    };
    const workerPort = availablePort();
    let controlPort = availablePort();
    while (controlPort === workerPort) controlPort = availablePort();
    const fixturePath = join(directory, "process.ts");
    await writeFile(
      fixturePath,
      `
import { appendFile } from "node:fs/promises";
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
import { runDaemon } from ${JSON.stringify(controlEntry)};
const event = (value) => appendFile(process.env.EVENTS, JSON.stringify(value) + "\\n");
let release;
const held = new Promise((resolve) => { release = resolve; });
const runtime = {
  refreshCi: async () => undefined,
  discoverCompletedReviews: async () => { await event({ type: "monitor" }); return []; },
  reviewPollIntervalMs: 20,
  reviewHeartbeatIntervalMs: 20,
  executeReview: async (job) => {
    await event({ type: "execute", id: job.id, claimToken: job.claimToken });
    await held;
    return { verdict: "APPROVED", detail: {} };
  },
  stopReviewRuntime: async () => {
    await event({ type: "stop" });
    if (process.env.STOP_GATE) {
      const deadline = Date.now() + 10000;
      while (!await Bun.file(process.env.STOP_GATE).exists()) {
        if (Date.now() > deadline) throw new Error("Stop gate timed out");
        await Bun.sleep(20);
      }
    }
    release();
  },
  isWorktreeReclaimable: () => false,
  diagnose: (diagnostic) => console.error(String(diagnostic.error)),
};
try {
  await (process.env.ROLE === "control" ? runDaemon : runReviewWorker)(process.env.CONFIG, runtime);
} catch (error) { console.error(String(error)); process.exitCode = 1; }
`,
    );
    const spawn = (role: "control" | "worker", name: string, path = databasePath) => {
      const events = join(directory, `${name}.events`);
      const child = Bun.spawn([process.execPath, fixturePath], {
        env: {
          ...process.env,
          ROLE: role,
          EVENTS: events,
          CONFIG: configPath,
          STOP_GATE: name === "worker" ? join(directory, "allow-stop") : "",
          PARANG_DATABASE_PATH: path,
          PARANG_WORKSPACE_ROOT: join(directory, "workspaces"),
          PARANG_GJC_AGENT_DIR: directory,
          PARANG_GITHUB_USER_TOKEN: "fixture-token",
          PARANG_GITHUB_USER_LOGIN: "fixture",
          PARANG_HTTP_HOST: "127.0.0.1",
          PARANG_HTTP_PORT: String(controlPort),
          PARANG_WORKER_METRICS_PORT: String(workerPort),
          PARANG_POLL_INTERVAL_MS: "30000",
          PARANG_GITHUB_WEBHOOK_SECRET: "",
          PARANG_DASHBOARD_TRUST_TAILNET: "false",
          PARANG_DASHBOARD_USER: "",
          PARANG_DASHBOARD_PASSWORD: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      children.push(child);
      const stdout = new Response(child.stdout).text();
      const stderr = new Response(child.stderr).text();
      const records = async (): Promise<Array<{ type: string; id?: string; claimToken?: string }>> => {
        const text = await readFile(events, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        return text
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      };
      return { child, records, stdout, stderr };
    };
    const live = async (port: number) => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        return false;
      }
    };
    const control = spawn("control", "control");
    try {
      await until(() => live(controlPort), "control HTTP readiness");
    } catch (error) {
      if (control.child.exitCode !== null)
        throw new Error(`${error instanceof Error ? error.message : String(error)}: ${await control.stderr}`);
      throw error;
    }
    await until(async () => (await control.records()).some((event) => event.type === "monitor"), "control monitoring");
    const first = enqueue(1);
    const worker = spawn("worker", "worker");
    await until(async () => (await worker.records()).some((event) => event.id === first.id), "first exact claim");
    expect(await live(workerPort)).toBeTrue();
    expect((await fetch(`http://127.0.0.1:${workerPort}/dashboard`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${workerPort}/webhook`, { method: "POST" })).status).toBe(404);
    const alias = join(directory, "alias.sqlite");
    await symlink(databasePath, alias);
    const duplicate = spawn("worker", "duplicate", alias);
    expect(await exited(duplicate.child)).toBe(1);
    expect(await duplicate.stderr).toContain("native file lock is unavailable");
    expect(await duplicate.records()).toEqual([]);
    worker.child.kill("SIGTERM");
    await until(async () => (await worker.records()).some((event) => event.type === "stop"), "worker draining");
    const duringDrain = spawn("worker", "during-drain", alias);
    expect(await exited(duringDrain.child)).toBe(1);
    expect(await duringDrain.stderr).toContain("native file lock is unavailable");
    expect(await duringDrain.records()).toEqual([]);
    await writeFile(join(directory, "allow-stop"), "ready");
    expect(await exited(worker.child)).toBe(0);
    expect(control.child.exitCode).toBeNull();
    expect(await live(controlPort)).toBeTrue();
    expect((await control.records()).some((event) => event.type === "stop")).toBeFalse();

    const second = enqueue(2);
    const replacement = spawn("worker", "replacement");
    await until(
      async () => (await replacement.records()).some((event) => event.id === second.id),
      "replacement exact claim",
    );
    const claim = () =>
      database.sqlite
        .query<{ state: string; claim_token: string | null }, [string]>(
          "SELECT state, claim_token FROM review_jobs WHERE id = ?",
        )
        .get(second.id);
    const claimed = claim();
    expect(claimed?.claim_token).toBeString();
    control.child.kill("SIGTERM");
    expect(await exited(control.child)).toBe(0);
    expect(replacement.child.exitCode).toBeNull();
    expect(await live(workerPort)).toBeTrue();
    expect(claim()).toEqual(claimed);
    expect((await replacement.records()).some((event) => event.type === "stop")).toBeFalse();
    replacement.child.kill("SIGTERM");
    expect(await exited(replacement.child)).toBe(0);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.all(children.map((child) => child.exited));
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

/**
 * A1: the review path must never import the pinned SDK module graph. Its
 * `@gajae-code/utils` import installs `process.on("SIGTERM", () => process.exit(143))`,
 * so a real SIGTERM after a review started would bypass the worker's drain. This
 * test drives the real `runReviewWorker`, builds the real provider view through
 * the real host authority, then signals the process and inspects the durable
 * record and released custody.
 */
test("a real SIGTERM after a review started drains the worker without the SDK exit handler", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-signal-drain-"));
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const databasePath = join(directory, "state.sqlite");
  const database = new ParangDatabase(databasePath);
  const repositories = new Repositories(database);
  const agentRoot = join(directory, "agent");
  try {
    const configPath = join(directory, "config.toml");
    await writeFile(configPath, '[providers.github]\napiUrl = "https://api.github.com"\n');
    const repository = {
      id: "signal-repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: false,
      useWebhook: false,
    };
    const reviewConfigId = policyReviewConfigId(repository, "github.com");
    const policyDigest = gjcReviewPolicyDigest();
    repositories.upsertRepository({ ...repository, githubHost: "github.com", reviewConfigId, policyDigest });
    const description = createDescriptionObservationV1({ title: "Signal fixture", body: "Real SIGTERM drain" });
    const storedConfigId = repositories.getEnabledRepository("signal-repo")?.reviewConfigId;
    if (storedConfigId === undefined) throw new Error("Fixture repository policy identity is missing");
    const job = repositories.recordCiAndEnqueue("signal-repo", 11, "a".repeat(40), "PASSED", undefined, {
      baseSha: "b".repeat(40),
      reviewConfigId: storedConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    });
    if (!job) throw new Error("Fixture did not enqueue a review");
    const eventsPath = join(directory, "worker.events");
    const fixturePath = join(directory, "signal-worker.ts");
    await writeFile(
      fixturePath,
      `
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
import { buildGjcReviewProviderView } from ${JSON.stringify(new URL("../src/runtime/gjc-review-provider-view.ts", import.meta.url).href)};
import { acquireReviewAuthBroker } from ${JSON.stringify(new URL("../src/runtime/review-auth-broker.ts", import.meta.url).href)};
const event = (value) => appendFile(process.env.EVENTS, JSON.stringify(value) + "\\n");
const agentDir = join(process.env.PARANG_GJC_AGENT_DIR, "provider");
await mkdir(agentDir, { recursive: true, mode: 0o700 });
const shutdown = new AbortController();
const runtime = {
  refreshCi: async () => undefined,
  discoverCompletedReviews: async () => [],
  reviewPollIntervalMs: 20,
  reviewHeartbeatIntervalMs: 20,
  executeReview: async (job) => {
    await event({ type: "execute", id: job.id });
    const view = await buildGjcReviewProviderView(agentDir, {
      acquireBroker: () => acquireReviewAuthBroker(agentDir),
    });
    await event({ type: "view", directory: view.directory, sigtermListeners: process.listenerCount("SIGTERM") });
    try {
      await new Promise((resolve, reject) => {
        if (shutdown.signal.aborted) return reject(shutdown.signal.reason);
        shutdown.signal.addEventListener("abort", () => reject(shutdown.signal.reason), { once: true });
      });
    } finally {
      await view.cleanup();
      await event({ type: "cleanup-done" });
    }
  },
  stopReviewRuntime: async () => {
    await event({ type: "drain-start" });
    shutdown.abort(new DOMException("review worker shutdown", "AbortError"));
    await Bun.sleep(1200);
    await event({ type: "drain-complete" });
  },
  isWorktreeReclaimable: () => false,
  diagnose: (diagnostic) => console.error(String(diagnostic.error)),
};
try {
  await runReviewWorker(process.env.CONFIG, runtime);
} catch (error) { console.error(String(error)); process.exitCode = 1; }
`,
    );
    const child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        EVENTS: eventsPath,
        CONFIG: configPath,
        PARANG_DATABASE_PATH: databasePath,
        PARANG_WORKSPACE_ROOT: join(directory, "workspaces"),
        PARANG_GJC_AGENT_DIR: agentRoot,
        PARANG_GITHUB_USER_TOKEN: "fixture-token",
        PARANG_GITHUB_USER_LOGIN: "fixture",
        PARANG_HTTP_HOST: "127.0.0.1",
        PARANG_HTTP_PORT: String(availablePort()),
        PARANG_WORKER_METRICS_PORT: String(availablePort()),
        PARANG_POLL_INTERVAL_MS: "30000",
        PARANG_GITHUB_WEBHOOK_SECRET: "",
        PARANG_DASHBOARD_TRUST_TAILNET: "false",
        PARANG_DASHBOARD_USER: "",
        PARANG_DASHBOARD_PASSWORD: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.push(child);
    const stderr = new Response(child.stderr).text();
    const records = async (): Promise<
      Array<{ type: string; id?: string; directory?: string; sigtermListeners?: number }>
    > => {
      const text = await readFile(eventsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      return text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };
    await until(async () => (await records()).some((event) => event.type === "view"), "the review to build its view");
    const viewEvent = (await records()).find((event) => event.type === "view");
    // The worker owns exactly its own shutdown handler; a second one is the SDK
    // exit-143 hook that this fix removed.
    expect(viewEvent?.sigtermListeners).toBe(1);
    expect(viewEvent?.directory).toStartWith(join(agentRoot, ".review-provider-"));
    child.kill("SIGTERM");
    let exitCode: number;
    try {
      exitCode = await exited(child);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n${await stderr}\n${JSON.stringify(await records())}`,
      );
    }
    expect(exitCode).toBe(0);
    const finished = await records();
    // The review released its provider view before the drain finished and the
    // process exited on its own, so no timeout raced the shutdown.
    expect(finished.map((event) => event.type)).toEqual([
      "execute",
      "view",
      "drain-start",
      "cleanup-done",
      "drain-complete",
    ]);
    expect(await stderr).toBe("");
    const row = database.sqlite
      .query<{ state: string; claim_token: string | null; error: string | null }, [string]>(
        "SELECT state, claim_token, error FROM review_jobs WHERE id = ?",
      )
      .get(job.id);
    // A shutdown puts the running review back in the queue; it is never left claimed or running.
    expect(row).toEqual({ state: "QUEUED", claim_token: null, error: null });
    // Provider-view custody is released with the review, not abandoned on disk.
    expect((await readdir(agentRoot)).filter((name) => name.startsWith(".review-provider-"))).toEqual([]);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.all(children.map((child) => child.exited));
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
