import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("systemd/user/parang-stage-runtime");

test("staging one role never replaces the sibling runtime", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-stage-test-"));
  try {
    const source = join(root, "source");
    const runtime = join(root, "runtime");
    const tools = join(root, "tools");
    mkdirSync(tools);
    // The test checks staging ownership, not git revision discovery.
    writeFileSync(join(tools, "git"), "#!/bin/sh\nprintf 'test-revision\\n'\n", { mode: 0o755 });
    for (const directory of ["src", "contracts", "node_modules"])
      mkdirSync(join(source, directory), { recursive: true });
    for (const file of ["package.json", "bun.lock", "tsconfig.json", "biome.json"])
      writeFileSync(join(source, file), "{}\n");
    writeFileSync(join(source, "src", "version"), "first");
    const bun = join(root, "bun");
    writeFileSync(bun, "test executable", { mode: 0o755 });
    const env = {
      ...process.env,
      PATH: `${tools}:${process.env.PATH}`,
      PARANG_SOURCE_ROOT: source,
      PARANG_RUNTIME_ROOT: runtime,
      PARANG_BUN_SOURCE: bun,
    };
    const stage = (role: string) => execFileSync("sh", [script, role], { env });
    stage("control");
    stage("worker");
    writeFileSync(join(runtime, "worker", "current", "live-worker-marker"), "do not remove");
    writeFileSync(join(source, "src", "version"), "second");
    stage("control");
    expect(readFileSync(join(runtime, "control", "current", "app", "src", "version"), "utf8")).toBe("second");
    expect(readFileSync(join(runtime, "worker", "current", "app", "src", "version"), "utf8")).toBe("first");
    expect(readFileSync(join(runtime, "worker", "current", "live-worker-marker"), "utf8")).toBe("do not remove");
    writeFileSync(join(runtime, "control", "current", "live-control-marker"), "do not remove");
    stage("worker");
    expect(readFileSync(join(runtime, "worker", "current", "app", "src", "version"), "utf8")).toBe("second");
    expect(readFileSync(join(runtime, "control", "current", "live-control-marker"), "utf8")).toBe("do not remove");
    expect(spawnSync("sh", [script, "../worker"], { env }).status).toBe(2);
    expect(readFileSync(join(runtime, "control", "current", "live-control-marker"), "utf8")).toBe("do not remove");
    rmSync(join(source, "package.json"));
    expect(spawnSync("sh", [script, "control"], { env }).status).not.toBe(0);
    expect(readFileSync(join(runtime, "control", "current", "live-control-marker"), "utf8")).toBe("do not remove");
    expect(readFileSync(join(runtime, "worker", "current", "app", "src", "version"), "utf8")).toBe("second");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
