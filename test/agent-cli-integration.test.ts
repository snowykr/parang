import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlHandler } from "../src/http/control.js";
import { ControlError, type ControlOperation } from "../src/control/protocol.js";

const bin = new URL("../src/cli/bin.ts", import.meta.url).pathname;

test("real CLI executes daemon RPC without configuration or SQLite bootstrap", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-cli-control-"));
  const databasePath = join(directory, "must-not-create.sqlite");
  const calls: Array<{ operation: ControlOperation; input: Readonly<Record<string, unknown>> }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createControlHandler({
      token: "executable-test-token",
      service: {
        async execute(operation, input) {
          calls.push({ operation, input });
          if (operation === "review.show") throw new ControlError("NOT_FOUND", "Review job is missing");
          return { outcome: "updated", received: input };
        },
      },
    }),
  });
  const execute = async (args: string[], token = "executable-test-token") => {
    const child = Bun.spawn([process.execPath, bin, ...args], {
      env: {
        PATH: process.env.PATH ?? "",
        PARANG_DATABASE_PATH: databasePath,
        PARANG_CONFIG_PATH: join(directory, "missing-config.toml"),
        PARANG_CONTROL_URL: server.url.origin,
        PARANG_CONTROL_TOKEN: token,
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
    const denied = await execute(["status", "--json"], "wrong-token");
    expect(denied.code).toBe(5);
    expect(JSON.parse(denied.stderr)).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
    expect(calls).toEqual([
      { operation: "repo.update", input: { id: "acme/widget", patch: { enabled: false } } },
      { operation: "review.show", input: { jobId: "missing" } },
      { operation: "repo.show", input: { id: "--endpoint" } },
    ]);
    expect(existsSync(databasePath)).toBe(false);
  } finally {
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
});
