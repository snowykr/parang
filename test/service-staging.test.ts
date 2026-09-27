import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { REVIEW_TEST_RUNTIME_COPIED_PATHS, verifyReviewWorkerRuntime } from "../scripts/stage-review-test-runtime.js";

const script = resolve("systemd/user/parang-stage-runtime");

test("worker policy permits private namespace setup without granting publisher capabilities", () => {
  const worker = readFileSync(resolve("systemd/parang-review-worker.service"), "utf8");
  expect(worker).toContain("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK");
  expect(worker).toContain("SystemCallFilter=clone clone3 unshare mount umount2 pivot_root");
  for (const policy of [
    "User=parang",
    "Group=parang",
    "NoNewPrivileges=yes",
    "MemoryDenyWriteExecute=yes",
    "CapabilityBoundingSet=\n",
    "AmbientCapabilities=\n",
    "SystemCallFilter=@system-service",
    "KillMode=control-group",
  ])
    expect(worker).toContain(policy);
});

test("staging tracked source contracts never replaces the sibling runtime", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-stage-test-"));
  try {
    const source = join(root, "source");
    const runtime = join(root, "runtime");
    const tools = join(root, "tools");
    mkdirSync(tools);
    // The test checks staging ownership, not git revision discovery.
    writeFileSync(join(tools, "git"), "#!/bin/sh\nprintf 'test-revision\\n'\n", { mode: 0o755 });
    for (const directory of ["src/contracts", "node_modules"]) mkdirSync(join(source, directory), { recursive: true });
    for (const file of ["package.json", "bun.lock", "tsconfig.json", "biome.json"])
      writeFileSync(join(source, file), "{}\n");
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), text);
    };
    const packages = [
      {
        name: "@gajae-code/coding-agent",
        patch: "patches/@gajae-code%2Fcoding-agent@0.16.7.patch",
        targets: ["src/index.ts", "src/sdk/session.ts", "src/task/executor.ts", "src/task/index.ts", "src/task/types.ts", "src/tools/subagent.ts"],
      },
      {
        name: "@gajae-code/ai",
        patch: "patches/@gajae-code%2Fai@0.16.7.patch",
        targets: ["src/providers/pi-native-client.ts"],
      },
    ];
    const original = "export const patched = false;\n";
    const patched = "export const patched = true;\n";
    const blob = (text: string) =>
      createHash("sha1")
        .update(`blob ${Buffer.byteLength(text)}\0`)
        .update(text)
        .digest("hex");
    put(
      "package.json",
      JSON.stringify({
        name: "parang",
        type: "module",
        dependencies: Object.fromEntries(packages.map((entry) => [entry.name, "0.16.7"])),
        patchedDependencies: Object.fromEntries(packages.map((entry) => [`${entry.name}@0.16.7`, entry.patch])),
      }),
    );
    for (const path of REVIEW_TEST_RUNTIME_COPIED_PATHS) {
      if (["src", "test", "node_modules"].includes(path)) mkdirSync(join(source, path), { recursive: true });
      else if (!existsSync(join(source, path))) put(path, "static fixture\n");
    }
    copyFileSync(resolve("scripts/stage-review-test-runtime.ts"), join(source, "scripts/stage-review-test-runtime.ts"));
    for (const entry of packages) {
      put(`node_modules/${entry.name}/package.json`, JSON.stringify({ name: entry.name, version: "0.16.7" }));
      let patch = "";
      for (const path of entry.targets) {
        put(`node_modules/${entry.name}/${path}`, original);
        patch += `diff --git a/${path} b/${path}\nindex ${blob(original)}..${blob(patched)} 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${original}+${patched}`;
      }
      put(entry.patch, patch);
    }
    writeFileSync(join(source, "src", "version"), "first");
    const canonicalContract = readFileSync(resolve("src/contracts/canonical.ts"), "utf8");
    writeFileSync(join(source, "src", "contracts", "canonical.ts"), canonicalContract);
    expect(existsSync(join(source, "contracts"))).toBe(false);
    const bun = process.execPath;
    const env = {
      ...process.env,
      PATH: `${tools}:${process.env.PATH}`,
      PARANG_SOURCE_ROOT: source,
      PARANG_RUNTIME_ROOT: runtime,
      PARANG_BUN_SOURCE: bun,
      TMPDIR: "/tmp",
    };
    const stage = (role: string) => {
      execFileSync("sh", [script, role], { env });
      const app = join(runtime, role, "current", "app");
      expect(readFileSync(join(app, "src", "contracts", "canonical.ts"), "utf8")).toBe(canonicalContract);
      expect(existsSync(join(app, "contracts"))).toBe(false);
      if (role === "worker") {
        const receipt = JSON.parse(readFileSync(join(runtime, role, "current", "STAGING-RECEIPT.json"), "utf8"));
        expect(lstatSync(join(runtime, role, "current")).isSymbolicLink()).toBe(true);
        expect(receipt.runtimePath).toBe(realpathSync(app));
        expect(verifyReviewWorkerRuntime(realpathSync(app)).manifestDigest).toBe(receipt.manifestDigest);
        for (const entry of packages) {
          for (const path of entry.targets) {
            expect(readFileSync(join(app, "node_modules", entry.name, path), "utf8")).toBe(patched);
            expect(readFileSync(join(source, "node_modules", entry.name, path), "utf8")).toBe(original);
          }
        }
      }
    };
    stage("control");
    mkdirSync(join(runtime, "worker", "current"), { recursive: true });
    writeFileSync(join(runtime, "worker", "current", "legacy-marker"), "preserve legacy runtime");
    writeFileSync(join(tools, "mv"), '#!/bin/sh\nif [ "$1" = -Tf ]; then exit 1; fi\nexec /usr/bin/mv "$@"\n', {
      mode: 0o755,
    });
    expect(spawnSync("sh", [script, "worker"], { env }).status).not.toBe(0);
    expect(lstatSync(join(runtime, "worker", "current")).isDirectory()).toBe(true);
    expect(readFileSync(join(runtime, "worker", "current", "legacy-marker"), "utf8")).toBe("preserve legacy runtime");
    expect(readdirSync(join(runtime, "worker"))).toEqual(["current"]);
    rmSync(join(tools, "mv"));
    stage("worker");
    const previous = readdirSync(join(runtime, "worker")).find((name) => name.startsWith(".previous."))!;
    expect(readFileSync(join(runtime, "worker", previous, "legacy-marker"), "utf8")).toBe("preserve legacy runtime");
    const firstWorkerRelease = realpathSync(join(runtime, "worker", "current"));
    writeFileSync(join(runtime, "worker", "current", "live-worker-marker"), "do not remove");
    writeFileSync(join(source, "src", "version"), "second");
    stage("control");
    expect(readFileSync(join(runtime, "control", "current", "app", "src", "version"), "utf8")).toBe("second");
    expect(readFileSync(join(runtime, "worker", "current", "app", "src", "version"), "utf8")).toBe("first");
    expect(readFileSync(join(runtime, "worker", "current", "live-worker-marker"), "utf8")).toBe("do not remove");
    writeFileSync(join(runtime, "control", "current", "live-control-marker"), "do not remove");
    stage("worker");
    expect(realpathSync(join(runtime, "worker", "current"))).not.toBe(firstWorkerRelease);
    expect(readFileSync(join(firstWorkerRelease, "live-worker-marker"), "utf8")).toBe("do not remove");
    expect(readFileSync(join(runtime, "worker", "current", "app", "src", "version"), "utf8")).toBe("second");
    const workerBeforeFailure = realpathSync(join(runtime, "worker", "current"));
    const releasesBeforeFailure = readdirSync(join(runtime, "worker")).sort();
    put("node_modules/@gajae-code/ai/src/providers/pi-native-client.ts", "unexpected source SDK drift\n");
    expect(spawnSync("sh", [script, "worker"], { env }).status).not.toBe(0);
    expect(realpathSync(join(runtime, "worker", "current"))).toBe(workerBeforeFailure);
    expect(readdirSync(join(runtime, "worker")).sort()).toEqual(releasesBeforeFailure);
    put("node_modules/@gajae-code/ai/src/providers/pi-native-client.ts", original);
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
}, 60_000);
