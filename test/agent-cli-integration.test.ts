import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardControls, createReviewIngress } from "../src/cli/daemon/run.js";
import { ControlError, type ControlOperation } from "../src/control/protocol.js";
import { createControlService } from "../src/control/service.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createControlHandler } from "../src/http/control.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { testCertificatePath, testTls } from "./fixtures/tls.js";

const bin = new URL("../src/cli/bin.ts", import.meta.url).pathname;
const controlToken = "executable-control-token-0123456789abcdef";

test("real CLI executes daemon RPC without configuration or SQLite bootstrap", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-cli-control-"));
  const databasePath = join(directory, "must-not-create.sqlite");
  const calls: Array<{ operation: ControlOperation; input: Readonly<Record<string, unknown>> }> = [];
  let requests = 0;
  const handler = createControlHandler({
    token: controlToken,
    service: {
      async execute(operation, input) {
        calls.push({ operation, input });
        if (operation === "review.show") throw new ControlError("NOT_FOUND", "Review job is missing");
        return { outcome: "updated", received: input };
      },
    },
  });
  const server = Bun.serve({
    tls: testTls,
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      requests += 1;
      return handler(request);
    },
  });
  const execute = async (args: string[], token = controlToken, controlUrl = server.url.origin) => {
    const child = Bun.spawn([process.execPath, bin, ...args], {
      env: {
        PATH: process.env.PATH ?? "",
        PARANG_DATABASE_PATH: databasePath,
        PARANG_CONFIG_PATH: join(directory, "missing-config.toml"),
        PARANG_CONTROL_URL: controlUrl,
        PARANG_CONTROL_TOKEN: token,
        PARANG_CONTROL_CA_FILE: testCertificatePath,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };
  try {
    const help = await execute(["repo", "update", "--help"], "");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--require-passed-ci");
    expect(calls).toEqual([]);
    const endpointHelp = await execute(["--endpoint", "not-a-url", "repo", "update", "--help"], "");
    expect(endpointHelp.code).toBe(0);
    expect(endpointHelp.stderr).toBe("");
    const invalidCases: { args: string[]; json: boolean }[] = [
      { args: ["repo", "update", "widget", "--enabled", "--json", "true"], json: true },
      { args: ["repo", "update", "widget", "--enabled", "--endpoint", server.url.origin, "true"], json: false },
      {
        args: ["repo", "update", "widget", "--enabled", "--endpoint", server.url.origin, "true", "--json"],
        json: true,
      },
      { args: ["status", "--endpoint"], json: false },
      { args: ["--json", "status", "--endpoint"], json: true },
      { args: ["status", "--endpoint", "--json"], json: true },
      { args: ["status", "--endpoint", server.url.origin, "--endpoint", server.url.origin], json: false },
      { args: ["status", "--endpoint", server.url.origin, "--endpoint", server.url.origin, "--json"], json: true },
      { args: ["status", "--endpoint", server.url.origin, "--endpoint", "--json"], json: true },
      { args: ["status", "--endpoint", "--", "--json"], json: false },
      { args: ["repo", "update", "widget", "--enabled", "yes", "--json"], json: true },
      { args: ["status", "--json", "--json"], json: true },
      { args: ["status", "--help", "-h"], json: false },
    ];
    for (const item of invalidCases) {
      const invalid = await execute(item.args, "");
      expect(invalid.code).toBe(2);
      expect(invalid.stdout).toBe("");
      if (item.json) expect(JSON.parse(invalid.stderr)).toMatchObject({ ok: false, error: { code: "USAGE" } });
      else expect(invalid.stderr).toStartWith("USAGE: ");
      expect(requests).toBe(0);
      expect(calls).toEqual([]);
      expect(existsSync(databasePath)).toBe(false);
    }
    const updated = await execute(["repo", "update", "acme/widget", "--enabled", "false", "--json"]);
    expect(updated.code).toBe(0);
    expect(JSON.parse(updated.stdout)).toEqual({
      ok: true,
      data: { outcome: "updated", received: { id: "acme/widget", patch: { enabled: false } } },
    });
    expect(updated.stderr).toBe("");
    const missing = await execute(["review", "show", "missing", "--json"]);
    expect(missing.code).toBe(3);
    expect(missing.stdout).toBe("");
    expect(JSON.parse(missing.stderr)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    const literal = await execute(["repo", "show", "--json", "--", "--endpoint"]);
    expect(literal.code).toBe(0);
    expect(JSON.parse(literal.stdout).data.received).toEqual({ id: "--endpoint" });
    const added = await execute(["repo", "add", "acme/widget", "--id", "-h", "--json"]);
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout).data.received).toEqual({ slug: "acme/widget", id: "-h" });
    const managed = await execute(["repo", "add", "mona-cat_octo/widget", "--json"]);
    expect(managed.code).toBe(0);
    expect(managed.stderr).toBe("");
    expect(JSON.parse(managed.stdout).data.received).toEqual({ slug: "mona-cat_octo/widget" });
    const placements = [
      ["--endpoint", server.url.origin, "--json", "repo", "show", "help"],
      ["repo", "--endpoint", server.url.origin, "--json", "show", "help"],
      ["repo", "show", "help", "--json", "--endpoint", server.url.origin],
      ["repo", "show", "--endpoint", server.url.origin, "--json", "--", "-h"],
    ];
    for (const args of placements) {
      const result = await execute(args, controlToken, "not-a-url");
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout).data.received).toEqual({ id: args.at(-1) === "-h" ? "-h" : "help" });
    }
    const denied = await execute(["status", "--json"], "wrong-token");
    expect(denied.code).toBe(5);
    expect(JSON.parse(denied.stderr)).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
    expect(calls).toEqual([
      { operation: "repo.update", input: { id: "acme/widget", patch: { enabled: false } } },
      { operation: "review.show", input: { jobId: "missing" } },
      { operation: "repo.show", input: { id: "--endpoint" } },
      { operation: "repo.add", input: { slug: "acme/widget", id: "-h" } },
      { operation: "repo.add", input: { slug: "mona-cat_octo/widget" } },
      { operation: "repo.show", input: { id: "help" } },
      { operation: "repo.show", input: { id: "help" } },
      { operation: "repo.show", input: { id: "help" } },
      { operation: "repo.show", input: { id: "-h" } },
    ]);
    expect(requests).toBe(calls.length + 1);
    expect(existsSync(databasePath)).toBe(false);
  } finally {
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

test("real CLI reports the live review for repeated manual requests and replaces it only when the base moved", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const repository = {
    id: "cli-ingress",
    provider: "github" as const,
    externalId: "octo_admin/widget",
    owner: "octo_admin",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    githubHost: "github.com",
    reviewConfigId: "c".repeat(64),
  };
  repositories.upsertRepository(repository);
  let baseSha = "b".repeat(40);
  let description = createDescriptionObservationV1({ title: "Initial", body: "Initial body" });
  const observation = () => ({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: "a".repeat(40),
    baseSha,
    reviewConfigId: repository.reviewConfigId,
    status: "PASSED" as const,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    intentProjection: description.projection,
  });
  const runtime = { resolvePullRequest: async () => observation(), refreshCi: async () => observation() };
  const lifecycle = { list: () => [repository], add: () => undefined, remove: () => false, status: () => ({}) };
  const controls = createDashboardControls(
    repositories,
    runtime,
    lifecycle,
    createReviewIngress(repositories, runtime),
  );
  const handler = createControlHandler({
    token: controlToken,
    service: createControlService(controls, lifecycle, createControlReviewReader(database)),
  });
  const server = Bun.serve({ tls: testTls, port: 0, hostname: "127.0.0.1", fetch: handler });
  const url = "https://github.com/octo_admin/widget/pull/7";
  const request = async (target: string) => {
    const child = Bun.spawn([process.execPath, bin, "review", "request", target, "--json"], {
      env: {
        PATH: process.env.PATH ?? "",
        PARANG_CONTROL_URL: server.url.origin,
        PARANG_CONTROL_TOKEN: controlToken,
        PARANG_CONTROL_CA_FILE: testCertificatePath,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    return JSON.parse(stdout).data.outcome;
  };
  try {
    expect(await request(url)).toBe("accepted");
    // The queued review answers every further request, whatever changed.
    expect(await request(url)).toBe("live");
    const snapshot = () => ({
      receipts: database.sqlite.query("SELECT * FROM review_ingress").all(),
      jobs: database.sqlite.query("SELECT * FROM review_jobs").all(),
      actions: database.sqlite.query("SELECT * FROM action_reservations").all(),
    });
    const before = snapshot();
    expect(await request(`${url}/`)).toBe("live");
    description = createDescriptionObservationV1({ title: "Changed", body: "Changed body" });
    expect(await request(url)).toBe("live");
    expect(snapshot()).toEqual(before);
    // A moved base makes the queued review one of another identity: a new review replaces it.
    baseSha = "e".repeat(40);
    expect(await request(url)).toBe("accepted");
    expect(database.sqlite.query("SELECT base_sha, state FROM review_jobs ORDER BY rowid").all()).toEqual([
      { base_sha: "b".repeat(40), state: "CANCELLED" },
      { base_sha: "e".repeat(40), state: "QUEUED" },
    ]);
    expect(await request(url)).toBe("live");
  } finally {
    server.stop(true);
    database.close();
  }
}, 30_000);
