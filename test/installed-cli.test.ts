import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardControls, createReviewIngress } from "../src/cli/daemon/run.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createControlHandler } from "../src/http/control.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { testTls } from "./fixtures/tls.js";

const controlToken = "fixture-control-token-0123456789abcdef";

async function capture(command: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("isolated user-prefix executable supports every command outside the checkout and durable authenticated operations", async () => {
  const source = new URL("..", import.meta.url).pathname;
  const packageCache = Bun.spawnSync([process.execPath, "pm", "cache"], {
    cwd: source,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (packageCache.exitCode !== 0) {
    throw new Error(`Cannot locate Bun package cache: ${packageCache.stderr.toString()}`);
  }
  const root = mkdtempSync(join(tmpdir(), "parang-installed-"));
  const home = join(root, "home");
  const prefix = join(home, "local");
  const outside = join(root, "outside");
  const runtime = join(home, "runtime");
  await mkdir(runtime, { recursive: true });
  await mkdir(outside);
  const caPath = join(outside, "control-ca.pem");
  await writeFile(caPath, testTls.cert);
  symlinkSync(process.execPath, join(runtime, "bun"));
  const env = {
    HOME: home,
    PATH: `${join(prefix, "bin")}:${runtime}`,
    // Isolate runtime HOME, not the locked-package cache populated by CI setup.
    BUN_INSTALL_CACHE_DIR: packageCache.stdout.toString().trim(),
    PARANG_CONFIG_PATH: join(outside, "missing.toml"),
    PARANG_DATABASE_PATH: join(outside, "must-not-create.sqlite"),
    PARANG_CONTROL_CA_FILE: caPath,
  };
  const installed = await capture([process.execPath, "run", "install:local", "--prefix", prefix], source, env);
  expect(installed.code).toBe(0);
  const executable = join(prefix, "bin", "parang");
  expect(readlinkSync(executable)).toBe(join(prefix, "lib", "parang", "src", "cli", "bin.ts"));
  expect(existsSync(join(prefix, "lib", "parang", "node_modules", "undici", "index.js"))).toBe(true);
  expect(existsSync(join(prefix, "lib", "parang", "src", "runtime", "gjc-review-prompt.txt"))).toBe(true);
  const engine = await capture([join(prefix, "lib", "parang", "node_modules", ".bin", "gjc"), "--help"], outside, env);
  expect(engine.code).toBe(0);
  expect(engine.stdout).toContain("gjc");
  const collision = await capture([process.execPath, "run", "install:local", "--prefix", prefix], source, env);
  expect(collision.code).not.toBe(0);
  expect(collision.stderr).toContain("already exists");

  let database = new ParangDatabase(join(root, "daemon.sqlite"));
  let repositories = new Repositories(database);
  const gateway = {
    run: async (args: readonly string[]) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        full_name: args.includes("repos/acme/other") ? "Acme/Other" : "Acme/Widget",
        default_branch: "main",
      }),
      stderr: "",
    }),
    getPullRequest: async () => ({
      number: 8,
      headRefOid: "a".repeat(40),
      baseRefOid: "b".repeat(40),
      baseRefName: "main",
      title: "Installed integration",
      body: "Temporary local fixture",
      authorLogin: "author",
      requestedReviewers: [],
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    }),
    getPullRequestChecks: async () => ciRollupChecks("SUCCESS", [{ name: "CI", bucket: "pass", state: "SUCCESS" }]),
    getPullRequestGraphQlChecks: async () =>
      ciRollupChecks("SUCCESS", [{ name: "CI", bucket: "pass", state: "SUCCESS" }]),
    createPullRequestWebhook: async () => {
      throw new Error("Private provider failure must not escape");
    },
  } as unknown as GhGateway;
  const description = createDescriptionObservationV1({
    title: "Installed integration",
    body: "Temporary local fixture",
  });
  let resolutions = 0;
  const observe = async () => {
    resolutions += 1;
    return {
      repositoryId: "widget",
      pullRequestNumber: 8,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      reviewConfigId: repositories.listRepositories()[0]!.reviewConfigId!,
      policyDigest: gjcReviewPolicyDigest(),
      status: "PASSED" as const,
      running: false,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    };
  };
  const observationRuntime = {
    resolvePullRequest: observe,
    refreshCi: observe,
  };
  const makeServer = () => {
    const lifecycle = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway,
      webhookUrl: "https://example.test/webhook",
      webhookSecret: "fixture-secret",
    });
    const controls = createDashboardControls(
      repositories,
      lifecycle,
      createReviewIngress(repositories, observationRuntime, gjcReviewPolicyDigest()),
    );
    return Bun.serve({
      tls: testTls,
      port: 0,
      hostname: "127.0.0.1",
      fetch: createControlHandler({
        token: controlToken,
        service: createControlService(controls, lifecycle, createControlReviewReader(database)),
      }),
    });
  };
  let server = makeServer();
  const run = (args: string[], token = controlToken, endpoint = server.url.origin) =>
    capture([executable, ...args], outside, { ...env, PARANG_CONTROL_URL: endpoint, PARANG_CONTROL_TOKEN: token });
  const json = async (args: string[]) => {
    const result = await run([...args, "--json"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    return JSON.parse(result.stdout).data;
  };
  const url = "https://github.com/acme/widget/pull/8";
  try {
    for (const command of [
      [],
      ["review"],
      ["repo"],
      ["env"],
      ["status"],
      ["review", "status"],
      ["review", "request"],
      ["review", "list"],
      ["review", "show"],
      ["review", "cancel"],
      ["review", "retry"],
      ["review", "priority"],
      ["repo", "list"],
      ["repo", "show"],
      ["repo", "add"],
      ["repo", "update"],
      ["repo", "remove"],
      ["env", "list"],
      ["env", "show"],
      ["env", "add"],
      ["env", "update"],
      ["env", "remove"],
      ["env", "test"],
      ["env", "retry"],
      ["env", "approve-host-key"],
      ["env", "confirm-local"],
      ["config", "validate"],
      ["daemon"],
      ["review-worker"],
    ]) {
      const result = await run([...command, "--help"], "", "not-an-endpoint");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Usage: parang");
    }
    for (const command of [["daemon"], ["review-worker"], ["config", "validate", env.PARANG_CONFIG_PATH]]) {
      const result = await run([...command, "--json"], "");
      expect(result.code).not.toBe(0);
      // A service logs why it stopped (its journal record) before the JSON result.
      expect(JSON.parse(result.stderr.trim().split("\n").at(-1)!).ok).toBe(false);
    }
    const config = join(outside, "config.toml");
    await writeFile(config, await Bun.file(new URL("../config/parang.example.toml", import.meta.url)).text());
    expect((await run(["config", "validate", config])).code).toBe(0);
    expect(existsSync(env.PARANG_DATABASE_PATH)).toBe(false);
    expect((await json(["review", "status", url])).registration).toBe("not_registered");
    const added = await json(["repo", "add", "acme/widget", "--id", "widget"]);
    expect(added.repository.externalId).toBe("Acme/Widget");
    expect(await json(["repo", "list"])).toHaveLength(1);
    expect((await json(["repo", "show", "widget"])).enabled).toBe(true);
    expect((await json(["review", "status", url])).disposition).toBe("never_seen");
    expect(resolutions).toBe(0);
    expect((await json(["repo", "update", "widget", "--require-passed-ci", "false"])).repository.requirePassedCi).toBe(
      false,
    );
    expect((await json(["repo", "update", "widget", "--use-webhook", "true"])).outcome).toBe("pending");
    expect((await json(["repo", "update", "widget", "--use-webhook", "false"])).repository.useWebhook).toBe(false);
    const local = await json(["env", "show", "local"]);
    expect(local).toMatchObject({ id: "local", kind: "local", laneLimit: 3, onlineLanes: 0, availableLanes: 0 });
    const updatedLocal = await json(["env", "update", "local", String(local.revision), "--lanes", "2"]);
    expect(updatedLocal.environment.laneLimit).toBe(2);
    const staleLocal = await run(["env", "update", "local", String(local.revision), "--lanes", "4", "--json"]);
    expect(staleLocal.code).toBe(4);
    expect(JSON.parse(staleLocal.stderr).error.code).toBe("CONFLICT");
    repositories.computeEnvironments.setAdmissionHold("local_confirmation", true);
    repositories.computeEnvironments.setAdmissionHold("operator_pause", true);
    repositories.computeEnvironments.setAdmissionHold("update", true);
    const confirmed = await json(["env", "confirm-local", String(updatedLocal.environment.revision), "2"]);
    expect(confirmed.environment.laneLimit).toBe(2);
    expect(repositories.computeEnvironments.admissionHold().reasons).toEqual(["operator_pause", "update"]);
    const resumed = await json([
      "env",
      "confirm-local",
      String(confirmed.environment.revision),
      "2",
      "--resume-admission",
    ]);
    expect(resumed.environment.availableLanes).toBe(0);
    expect(repositories.computeEnvironments.admissionHold().reasons).toEqual(["update"]);
    repositories.computeEnvironments.setAdmissionHold("update", false);
    markLocalReady(repositories);
    expect((await json(["env", "show", "local"])).availableLanes).toBe(2);
    const remote = (
      await json([
        "env",
        "add",
        "Review worker",
        "review-host",
        "--user",
        "reviewer",
        "--lanes",
        "4",
        "--priority",
        "high",
      ])
    ).environment;
    expect(remote).toMatchObject({ kind: "ssh", laneLimit: 4, priority: 50, onlineLanes: 0, availableLanes: 0 });
    const editedRemote = (await json(["env", "update", remote.id, String(remote.revision), "--port", "2222"]))
      .environment;
    expect(editedRemote.connection).toMatchObject({ host: "review-host", user: "reviewer", port: 2222 });
    // Each request names the probe it created, so a client can match the later result to it.
    for (const [index, action] of (["test", "retry"] as const).entries())
      expect(await json(["env", action, remote.id, String(editedRemote.revision)])).toEqual({
        status: "requested",
        probeGeneration: index + 1,
        probeRevision: editedRemote.revision,
      });
    // A fixture candidate is not a real SSH test: approval must match observed key material exactly.
    const keyType = Buffer.from("ssh-ed25519");
    const keyLength = Buffer.alloc(4);
    keyLength.writeUInt32BE(keyType.length);
    const keyBytes = Buffer.concat([keyLength, keyType, Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]);
    const publicKey = `ssh-ed25519 ${keyBytes.toString("base64")}`;
    const fingerprint = `SHA256:${createHash("sha256").update(keyBytes).digest("base64").replace(/=+$/, "")}`;
    expect(
      repositories.computeEnvironments.recordHostKeyCandidate(remote.id, editedRemote.revision, {
        publicKey,
        fingerprint,
      }),
    ).toBe(true);
    const candidate = await json(["env", "show", remote.id]);
    expect(candidate.hostKeyCandidate).toEqual({ fingerprint });
    expect(JSON.stringify(candidate)).not.toContain(publicKey);
    const wrongKey = await run([
      "env",
      "approve-host-key",
      remote.id,
      String(editedRemote.revision),
      `SHA256:${"A".repeat(43)}`,
      "--json",
    ]);
    expect(wrongKey.code).toBe(2);
    expect((await json(["env", "show", remote.id])).pinnedHostKey).toBeNull();
    const approved = (await json(["env", "approve-host-key", remote.id, String(editedRemote.revision), fingerprint]))
      .environment;
    expect(approved.pinnedHostKey).toEqual({ fingerprint });
    expect(approved.onlineLanes).toBe(0);
    expect((await json(["env", "list"])).environments).toHaveLength(2);
    expect(await json(["env", "remove", remote.id, String(approved.revision)])).toEqual({ status: "removed" });
    const removeLocal = await run(["env", "remove", "local", String(resumed.environment.revision), "--json"]);
    expect(removeLocal.code).toBe(2);
    expect((await json(["env", "list"])).environments.map((environment: { id: string }) => environment.id)).toEqual([
      "local",
    ]);
    const removedConcurrency = await run(["runtime", "concurrency", "get", "--json"]);
    expect(removedConcurrency.code).toBe(2);
    await json(["status"]);
    const accepted = await json(["review", "request", url]);
    expect(accepted.outcome).toBe("accepted");
    expect(accepted.jobs).toHaveLength(1);
    const jobId = accepted.jobs[0].id;
    expect((await json(["review", "status", url])).disposition).toBe("queued");
    expect(
      (await json(["review", "list", "--repo", "widget", "--state", "QUEUED", "--limit", "1", "--offset", "0"]))[0].id,
    ).toBe(jobId);
    const shown = await json(["review", "show", jobId]);
    expect(shown.cancellation.kind).toBe("queued");
    markLocalReady(repositories);
    const claim = repositories.claimNextReviewJob();
    expect(claim?.id).toBe(jobId);
    expect((await json(["review", "status", url])).currentJob.latestAttempt).toMatchObject({
      number: 1,
      state: "RUNNING",
    });
    expect((await json(["review", "list", "--state", "RUNNING"]))[0].id).toBe(jobId);
    const stale = await run([
      "review",
      "cancel",
      jobId,
      "--queued-at",
      shown.cancellation.queuedAt,
      "--after-attempt",
      "0",
      "--json",
    ]);
    expect(stale.code).toBe(4);
    expect((await json(["review", "cancel", jobId, "--attempt", "1"])).status).toBe("cancelled");
    expect((await json(["review", "status", url])).disposition).toBe("stopped");
    await json(["review", "retry", jobId]);
    const queued = await json(["review", "show", jobId]);
    if (queued.cancellation?.kind === "queued")
      await json([
        "review",
        "cancel",
        jobId,
        "--queued-at",
        queued.cancellation.queuedAt,
        "--after-attempt",
        String(queued.cancellation.afterAttempt),
      ]);
    await json(["repo", "update", "widget", "--enabled", "false"]);
    server.stop(true);
    database.close();
    database = new ParangDatabase(join(root, "daemon.sqlite"));
    repositories = new Repositories(database);
    server = makeServer();
    expect(await json(["repo", "show", "widget"])).toMatchObject({
      enabled: false,
      requirePassedCi: false,
      useWebhook: false,
    });
    expect((await json(["env", "show", "local"])).laneLimit).toBe(2);
    await json(["repo", "update", "widget", "--enabled", "true"]);
    await json(["repo", "remove", "widget"]);
    expect((await json(["repo", "list"])).map((repository: { id: string }) => repository.id)).not.toContain("widget");
    const generated = await json(["repo", "add", "acme/other"]);
    const generatedId = "github-5095472c32f2ed39ae001d6394b357bc07cb86ba30ccaf14ab8a03505f31406e";
    expect(generated.repository.id).toBe(generatedId);
    expect((await json(["repo", "show", generatedId])).externalId).toBe("Acme/Other");
    expect((await json(["repo", "update", generatedId, "--enabled", "false"])).repository.enabled).toBe(false);
    expect(await json(["review", "list", "--repo", generatedId])).toEqual([]);
    const missing = await run(["review", "show", "unknown", "--json"]);
    expect(missing.code).toBe(3);
    expect(JSON.parse(missing.stderr).error.code).toBe("NOT_FOUND");
    const denied = await run(["status", "--json"], "bad-token");
    expect(denied.code).toBe(5);
    expect(JSON.parse(denied.stderr).error.code).toBe("UNAUTHORIZED");
    const inaccessible = await run(["review", "status", "https://github.com/private/not-seen/pull/1", "--json"]);
    expect(JSON.parse(inaccessible.stdout).data).toMatchObject({
      disposition: "never_seen",
      remoteAccess: "not_checked",
    });
    for (const badUrl of [
      "https://evil.test/acme/widget/pull/8",
      "https://github.com/acme/widget/pull/-1",
      "https://github.com/acme/widget/pull/0",
      "https://github.com/acme/widget/pull/1?token=secret",
      "https://github.com/acme//widget/pull/1",
    ]) {
      const result = await run(["review", "status", badUrl, "--json"]);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stderr).error.code).toBe("USAGE");
    }
    server.stop(true);
    const unavailable = await run(["status", "--json"]);
    expect(unavailable.code).toBe(5);
    expect(JSON.parse(unavailable.stderr).error.code).toBe("UNAVAILABLE");
  } finally {
    server.stop(true);
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
