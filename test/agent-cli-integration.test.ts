import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlError, type ControlOperation } from "../src/control/protocol.js";
import { createControlHandler } from "../src/http/control.js";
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
