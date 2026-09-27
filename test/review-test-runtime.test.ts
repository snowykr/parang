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
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ReviewTestRuntimeReceipt,
  stageReviewTestRuntime,
  stageReviewWorkerRuntime,
  verifyReviewWorkerRuntime,
} from "../scripts/stage-review-test-runtime.js";

const scriptPath = fileURLToPath(new URL("../scripts/stage-review-test-runtime.ts", import.meta.url));
const specifications = [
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
const original = 'export const state = "original";\n';
const patched = 'export const state = "patched";\n';
const executorPath = "node_modules/@gajae-code/coding-agent/src/task/executor.ts";

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function blob(value: string): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(value)}\0`)
    .update(value)
    .digest("hex");
}

function sourcePatch(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    `index ${blob(original)}..${blob(patched)} 100644`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1 @@",
    `-${original.trimEnd()}`,
    `+${patched.trimEnd()}`,
    "",
  ].join("\n");
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "parang-staging-fixture-"));
  const source = join(root, "source");
  const runtimes: string[] = [];
  const put = (path: string, value: string) => {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), value);
  };
  const manifest = {
    name: "parang",
    type: "module",
    dependencies: Object.fromEntries(specifications.map((entry) => [entry.name, "0.16.7"])),
    patchedDependencies: Object.fromEntries(specifications.map((entry) => [`${entry.name}@0.16.7`, entry.patch])),
  };
  put("package.json", JSON.stringify(manifest));
  put(".gitignore", "node_modules/\n");
  for (const path of ["bun.lock", "tsconfig.json", "biome.json"]) put(path, "{}\n");
  put("config/parang.example.toml", "# static example fixture\n");
  put("systemd/parang.service", "# static service fixture\n");
  put("systemd/parang-review-worker.service", "# static worker fixture\n");
  put("systemd/parang.env.example", "# static credential-free environment example\n");
  put("systemd/user/parang-stage-runtime", "# static staging fixture\n");
  put("src/index.ts", "export const application = true;\n");
  put("test/application.test.ts", "// Snapshot fixture, not an executed application test.\n");
  put("node_modules/example/index.js", "module.exports = 7;\n");
  put("node_modules/example/bin.js", "#!/usr/bin/env node\nconsole.log(7);\n");
  mkdirSync(join(source, "node_modules/.bin"));
  symlinkSync("../example/bin.js", join(source, "node_modules/.bin/example"));
  for (const entry of specifications) {
    put(`node_modules/${entry.name}/package.json`, JSON.stringify({ name: entry.name, version: "0.16.7" }));
    for (const path of entry.targets) put(`node_modules/${entry.name}/${path}`, original);
    put(entry.patch, entry.targets.map(sourcePatch).join(""));
  }
  mkdirSync(join(source, "scripts"));
  copyFileSync(scriptPath, join(source, "scripts/stage-review-test-runtime.ts"));
  return {
    root,
    source,
    manifest,
    put,
    saveManifest() {
      put("package.json", JSON.stringify(manifest));
    },
    remember(receipt: ReviewTestRuntimeReceipt) {
      runtimes.push(receipt.runtimePath);
      return receipt;
    },
    stage() {
      const receipt = stageReviewTestRuntime(source);
      runtimes.push(receipt.runtimePath);
      return receipt;
    },
    cleanup() {
      for (const runtime of runtimes) rmSync(runtime, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (path: string) => {
    const absolute = join(root, path);
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) result[path] = `link:${readlinkSync(absolute)}`;
    else if (stat.isDirectory()) for (const name of readdirSync(absolute).sort()) walk(join(path, name));
    else result[path] = `${stat.mode}:${stat.dev}:${stat.ino}:${digest(readFileSync(absolute))}`;
  };
  walk("");
  return result;
}

function runtimeChildren(): string[] {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith("parang-review-test-"))
    .sort();
}

test("stages exact patches into independent files with complete hash evidence and excludes runtime state", () => {
  const f = fixture();
  try {
    for (const path of [
      ".env",
      ".gjc/credentials.json",
      "production.db",
      "config/parang.toml",
      "systemd/production.service",
      "src/.env.local",
      "src/.gjc/session.json",
      "test/prod.sqlite-wal",
      "node_modules/example/.env",
    ])
      f.put(path, "secret-must-stay-in-source");
    const before = snapshot(f.source);
    const receipt = f.stage();
    const manifest = JSON.parse(readFileSync(receipt.manifestPath, "utf8"));
    expect(dirname(receipt.runtimePath)).toBe(realpathSync(tmpdir()));
    expect(lstatSync(receipt.runtimePath).mode & 0o777).toBe(0o700);
    expect(lstatSync(receipt.manifestPath).mode & 0o777).toBe(0o600);
    expect(snapshot(f.source)).toEqual(before);
    expect(manifest.sourcePath).toBe(realpathSync(f.source));
    expect(manifest.patches).toHaveLength(2);
    expect(manifest.patches.flatMap((entry: { targets: unknown[] }) => entry.targets)).toHaveLength(7);
    expect(manifest.sourceTreeSha256).toBe(receipt.sourceTreeSha256);
    expect(manifest.outputTreeSha256).toBe(receipt.outputTreeSha256);
    expect(receipt.sourceTreeSha256).not.toBe(receipt.outputTreeSha256);
    expect(JSON.stringify(manifest)).not.toContain("secret-must-stay-in-source");
    for (const entry of specifications) {
      const patchEvidence = manifest.patches.find((item: { package: string }) => item.package === entry.name);
      expect(patchEvidence.sha256).toBe(digest(readFileSync(join(f.source, entry.patch))));
      expect(patchEvidence.sourceState).toBe("original");
      for (const path of entry.targets) {
        const full = `node_modules/${entry.name}/${path}`;
        expect(readFileSync(join(receipt.runtimePath, full), "utf8")).toBe(patched);
        expect(readFileSync(join(f.source, full), "utf8")).toBe(original);
        expect(patchEvidence.targets.find((target: { path: string }) => target.path === path)).toMatchObject({
          before: blob(original),
          after: blob(patched),
          sourceSha256: digest(original),
          outputSha256: digest(patched),
        });
      }
    }
    const sourceTree = createHash("sha256");
    const outputTree = createHash("sha256");
    for (const file of manifest.files) {
      const output = join(receipt.runtimePath, file.path);
      const stat = lstatSync(output);
      const sourceStat = lstatSync(join(f.source, file.path));
      expect(`${stat.dev}:${stat.ino}`).not.toBe(`${sourceStat.dev}:${sourceStat.ino}`);
      if (file.kind === "file") expect(stat.nlink).toBe(1);
      expect(file.sourceBytes).toBe(sourceStat.size);
      expect(file.outputBytes).toBe(stat.size);
      expect(file.outputSha256).toBe(digest(file.kind === "file" ? readFileSync(output) : readlinkSync(output)));
      sourceTree.update(`${JSON.stringify([file.path, file.kind, file.mode, file.sourceSha256])}\n`);
      outputTree.update(`${JSON.stringify([file.path, file.kind, file.mode, file.outputSha256])}\n`);
    }
    expect(sourceTree.digest("hex")).toBe(receipt.sourceTreeSha256);
    expect(outputTree.digest("hex")).toBe(receipt.outputTreeSha256);
    expect(readlinkSync(join(receipt.runtimePath, "node_modules/.bin/example"))).toBe("../example/bin.js");
    expect(realpathSync(join(receipt.runtimePath, "node_modules/.bin/example"))).toBe(
      join(receipt.runtimePath, "node_modules/example/bin.js"),
    );
    for (const path of [
      ".env",
      ".gjc",
      "production.db",
      "config/parang.toml",
      "systemd/production.service",
      "src/.env.local",
      "src/.gjc",
      "test/prod.sqlite-wal",
    ]) {
      expect(existsSync(join(receipt.runtimePath, path))).toBe(false);
    }
    for (const path of [
      "config/parang.example.toml",
      "systemd/parang.service",
      "systemd/parang-review-worker.service",
      "systemd/user/parang-stage-runtime",
    ]) {
      expect(readFileSync(join(receipt.runtimePath, path), "utf8")).toBe(readFileSync(join(f.source, path), "utf8"));
    }
    writeFileSync(join(receipt.runtimePath, executorPath), "isolated edit");
    writeFileSync(join(receipt.runtimePath, "node_modules/example/index.js"), "isolated dependency edit");
    expect(snapshot(f.source)).toEqual(before);
  } finally {
    f.cleanup();
  }
});

test("repeated staging creates unique children without overwriting an existing runtime", () => {
  const f = fixture();
  try {
    const first = f.stage();
    writeFileSync(join(first.runtimePath, "owner-marker"), "preserve");
    const second = f.stage();
    expect(second.runtimePath).not.toBe(first.runtimePath);
    expect(second.sourceTreeSha256).toBe(first.sourceTreeSha256);
    expect(second.outputTreeSha256).toBe(first.outputTreeSha256);
    expect(readFileSync(join(first.runtimePath, "owner-marker"), "utf8")).toBe("preserve");
  } finally {
    f.cleanup();
  }
});

test("worker staging prepares a stable private app with independent patched files and exact admission receipt", () => {
  const f = fixture();
  try {
    const app = join(f.root, "release", "app");
    mkdirSync(app, { recursive: true, mode: 0o700 });
    symlinkSync("../example/missing-cli", join(f.source, "node_modules/.bin/missing"));
    const before = snapshot(f.source);
    const temporaryBefore = runtimeChildren();
    const receipt = stageReviewWorkerRuntime(f.source, app);
    expect(receipt.runtimePath).toBe(app);
    expect(receipt.manifestPath).toBe(join(app, "runtime-manifest.json"));
    expect(receipt.skippedEntries[0]?.path).toBe("node_modules/.bin/missing");
    expect(verifyReviewWorkerRuntime(app)).toEqual({
      runtimePath: app,
      manifestDigest: receipt.manifestDigest,
      outputTreeSha256: receipt.outputTreeSha256,
    });
    expect(JSON.parse(readFileSync(receipt.manifestPath, "utf8")).sourcePath).toBe(f.source);
    expect(readFileSync(join(app, executorPath), "utf8")).toBe(patched);
    expect(lstatSync(join(app, executorPath)).nlink).toBe(1);
    expect(lstatSync(join(app, executorPath)).ino).not.toBe(lstatSync(join(f.source, executorPath)).ino);
    expect(runtimeChildren()).toEqual(temporaryBefore);
    expect(snapshot(f.source)).toEqual(before);
    const alias = join(f.root, "current");
    symlinkSync("release", alias);
    expect(verifyReviewWorkerRuntime(join(alias, "app")).runtimePath).toBe(app);
    const outputBefore = snapshot(app);
    expect(() => stageReviewWorkerRuntime(f.source, app)).toThrow("empty owned 0700");
    expect(snapshot(app)).toEqual(outputBefore);
    const restaged = join(f.root, "second-app");
    mkdirSync(restaged, { mode: 0o700 });
    const second = stageReviewWorkerRuntime(app, restaged);
    expect(verifyReviewWorkerRuntime(restaged).manifestDigest).toBe(second.manifestDigest);
    expect(
      JSON.parse(readFileSync(second.manifestPath, "utf8")).patches.map(
        (entry: { sourceState: string }) => entry.sourceState,
      ),
    ).toEqual(["patched", "patched"]);
    expect(snapshot(app)).toEqual(outputBefore);
  } finally {
    f.cleanup();
  }
});

test("worker preparation rejects linked destinations and SDK drift without disturbing existing release data", () => {
  const f = fixture();
  try {
    const app = join(f.root, "app");
    mkdirSync(app, { mode: 0o700 });
    const alias = join(f.root, "linked-app");
    symlinkSync(app, alias);
    expect(() => stageReviewWorkerRuntime(f.source, alias)).toThrow("without symlinks");
    f.put(executorPath, "unexpected SDK drift\n");
    expect(() => stageReviewWorkerRuntime(f.source, app)).toThrow("Source drift");
    expect(readdirSync(app)).toEqual([]);
    expect(readFileSync(join(f.source, executorPath), "utf8")).toBe("unexpected SDK drift\n");
  } finally {
    f.cleanup();
  }
});

test("worker admission rejects unpatched SDK even when a stale copy receives a matching inventory hash", () => {
  const f = fixture();
  try {
    const receipt = f.stage();
    writeFileSync(join(receipt.runtimePath, executorPath), original);
    const manifest = JSON.parse(readFileSync(receipt.manifestPath, "utf8"));
    const file = manifest.files.find((entry: { path: string }) => entry.path === executorPath);
    file.outputSha256 = digest(original);
    file.outputBytes = Buffer.byteLength(original);
    const tree = createHash("sha256");
    for (const entry of manifest.files)
      tree.update(`${JSON.stringify([entry.path, entry.kind, entry.mode, entry.outputSha256])}\n`);
    manifest.outputTreeSha256 = tree.digest("hex");
    writeFileSync(receipt.manifestPath, `${JSON.stringify(manifest)}\n`);
    expect(() => verifyReviewWorkerRuntime(receipt.runtimePath)).toThrow("Partially patched package");
  } finally {
    f.cleanup();
  }
});

test("exact already-patched input is checked in reverse and never patched twice", () => {
  const f = fixture();
  try {
    const first = f.stage();
    const before = snapshot(first.runtimePath);
    const second = f.remember(stageReviewTestRuntime(first.runtimePath));
    const manifest = JSON.parse(readFileSync(second.manifestPath, "utf8"));
    expect(manifest.patches.map((entry: { sourceState: string }) => entry.sourceState)).toEqual(["patched", "patched"]);
    expect(second.sourceTreeSha256).toBe(second.outputTreeSha256);
    expect(snapshot(first.runtimePath)).toEqual(before);
    expect(readFileSync(join(second.runtimePath, executorPath), "utf8")).toBe(patched);
  } finally {
    f.cleanup();
  }
});

test("omits only a dangling internal bin link with source evidence and explicit receipt diagnostics", () => {
  const f = fixture();
  try {
    for (const entry of specifications) {
      for (const path of entry.targets) f.put(`node_modules/${entry.name}/${path}`, patched);
    }
    f.put("node_modules/openai/package.json", JSON.stringify({ name: "openai", version: "1.0.0" }));
    const path = "node_modules/.bin/openai";
    const target = "../openai/bin/cli";
    symlinkSync(target, join(f.source, path));
    const before = snapshot(f.source);
    const receipt = f.stage();
    const manifest = JSON.parse(readFileSync(receipt.manifestPath, "utf8"));
    expect(receipt.skippedEntries).toEqual([
      {
        path,
        kind: "symlink",
        mode: lstatSync(join(f.source, path)).mode & 0o777,
        sourceBytes: Buffer.byteLength(target),
        sourceSha256: digest(target),
        linkTarget: target,
        reason: "dangling-internal-bin-link",
      },
    ]);
    expect(manifest.skippedEntries).toEqual(receipt.skippedEntries);
    expect(manifest.files.some((entry: { path: string }) => entry.path === path)).toBe(false);
    expect(readdirSync(join(receipt.runtimePath, "node_modules/.bin"))).toEqual(["example"]);
    expect(snapshot(f.source)).toEqual(before);
    expect(readlinkSync(join(f.source, path))).toBe(target);
    expect(receipt.sourceTreeSha256).not.toBe(receipt.outputTreeSha256);
    const sourceHash = createHash("sha256");
    const sourceEntries = [...manifest.files, ...manifest.skippedEntries].sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
    for (const entry of sourceEntries) {
      sourceHash.update(`${JSON.stringify([entry.path, entry.kind, entry.mode, entry.sourceSha256])}\n`);
    }
    expect(sourceHash.digest("hex")).toBe(receipt.sourceTreeSha256);
    const outputHash = createHash("sha256");
    for (const entry of manifest.files) {
      outputHash.update(`${JSON.stringify([entry.path, entry.kind, entry.mode, entry.outputSha256])}\n`);
    }
    expect(outputHash.digest("hex")).toBe(receipt.outputTreeSha256);
  } finally {
    f.cleanup();
  }
});

test("dangling links outside the direct bin directory or across linked ancestors remain rejected", () => {
  const f = fixture();
  try {
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(f.source, "node_modules/example/escape"));
    symlinkSync("missing", join(f.source, "node_modules/example/linked-missing"));
    for (const [path, target] of [
      ["node_modules/.bin/bad", "../../outside/missing"],
      ["node_modules/.bin/bad", join(outside, "missing")],
      ["node_modules/.bin/bad", "../example/escape/missing"],
      ["node_modules/.bin/bad", "../example/escape/../missing"],
      ["node_modules/.bin/bad", "../example/linked-missing"],
      ["node_modules/example/dangling", "missing"],
    ] as const) {
      symlinkSync(target, join(f.source, path));
      const before = snapshot(f.source);
      const children = runtimeChildren();
      expect(() => f.stage()).toThrow(`Unsafe source symlink: ${path}`);
      expect(runtimeChildren()).toEqual(children);
      expect(snapshot(f.source)).toEqual(before);
      rmSync(join(f.source, path));
    }
  } finally {
    f.cleanup();
  }
});

test("rejects source drift even outside patch context, and rejects partially patched packages", () => {
  const f = fixture();
  try {
    const children = runtimeChildren();
    f.put(executorPath, `${original}// unrelated local SDK edit\n`);
    expect(() => f.stage()).toThrow("Source drift");
    f.put(executorPath, patched);
    expect(() => f.stage()).toThrow("Partially patched package");
    expect(runtimeChildren()).toEqual(children);
  } finally {
    f.cleanup();
  }
});

test("rejects changed package names, versions, patch paths, and extra manifest keys", () => {
  const f = fixture();
  try {
    const key = "@gajae-code/ai@0.16.7";
    const path = f.manifest.patchedDependencies[key]!;
    f.manifest.patchedDependencies["unexpected@1.0.0"] = "patches/extra.patch";
    f.saveManifest();
    expect(() => f.stage()).toThrow("Unexpected patchedDependencies keys");
    delete f.manifest.patchedDependencies["unexpected@1.0.0"];
    for (const badPath of ["../../outside.patch", "/tmp/outside.patch", "patches/../outside.patch"]) {
      f.manifest.patchedDependencies[key] = badPath;
      f.saveManifest();
      expect(() => f.stage()).toThrow("Unexpected patch path");
    }
    f.manifest.patchedDependencies[key] = path;
    f.manifest.dependencies["@gajae-code/ai"] = "0.17.0";
    f.saveManifest();
    expect(() => f.stage()).toThrow("version 0.16.7");
    f.manifest.dependencies["@gajae-code/ai"] = "0.16.7";
    f.saveManifest();
    for (const identity of [
      { name: "wrong", version: "0.16.6" },
      { name: "@gajae-code/ai", version: "0.17.0" },
    ]) {
      f.put("node_modules/@gajae-code/ai/package.json", JSON.stringify(identity));
      expect(() => f.stage()).toThrow("Unexpected installed package identity");
    }
  } finally {
    f.cleanup();
  }
});

test("patch target traversal, extra files, renames, and non-source modes fail closed", () => {
  const f = fixture();
  try {
    const path = specifications[1]!.patch;
    const valid = readFileSync(join(f.source, path), "utf8");
    for (const badPatch of [
      sourcePatch("../../outside.ts"),
      valid + sourcePatch("src/unexpected.ts"),
      valid.replace("b/src/providers/pi-native-client.ts", "b/src/renamed.ts"),
      valid.replace("100644", "120000"),
      valid.replace(blob(original), blob(original).slice(0, 7)),
      valid + valid,
      valid + sourcePatch("src/unexpected.ts").split("\n").slice(2).join("\n"),
      valid.replace("@@ -1 +1 @@", "@@ -1,2 +1,2 @@") +
        sourcePatch("src/unexpected.ts").split("\n").slice(2).join("\n"),
    ]) {
      f.put(path, badPatch);
      const before = snapshot(f.source);
      expect(() => f.stage()).toThrow();
      expect(snapshot(f.source)).toEqual(before);
    }
  } finally {
    f.cleanup();
  }
});

test("git apply failure cleans only its fresh child and preserves source and existing runtimes", () => {
  const f = fixture();
  try {
    const existing = f.stage();
    writeFileSync(join(existing.runtimePath, "owner-marker"), "preserve");
    const patchPath = specifications[1]!.patch;
    f.put(
      patchPath,
      readFileSync(join(f.source, patchPath), "utf8").replace(
        '-export const state = "original";',
        '-export const state = "wrong context";',
      ),
    );
    const children = runtimeChildren();
    const before = snapshot(f.source);
    expect(() => f.stage()).toThrow();
    expect(runtimeChildren()).toEqual(children);
    expect(snapshot(f.source)).toEqual(before);
    expect(readFileSync(join(existing.runtimePath, "owner-marker"), "utf8")).toBe("preserve");
  } finally {
    f.cleanup();
  }
});

test("incorrect full output hashes cannot produce a successful receipt", () => {
  const f = fixture();
  try {
    const patchPath = specifications[1]!.patch;
    f.put(patchPath, readFileSync(join(f.source, patchPath), "utf8").replace(blob(patched), "a".repeat(40)));
    const children = runtimeChildren();
    expect(() => f.stage()).toThrow("Patched output drift");
    expect(runtimeChildren()).toEqual(children);
    expect(readFileSync(join(f.source, executorPath), "utf8")).toBe(original);
  } finally {
    f.cleanup();
  }
});

test("external dependency links, source links, and linked patch inputs are rejected without reading their data", () => {
  const f = fixture();
  try {
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "external-secret");
    for (const [path, target] of [
      ["node_modules/example/external", outside],
      ["node_modules/example/relative-escape", "../../../outside"],
      ["src/linked.ts", "../node_modules/example/index.js"],
    ]) {
      symlinkSync(target!, join(f.source, path!));
      const children = runtimeChildren();
      expect(() => f.stage()).toThrow("Unsafe source symlink");
      expect(runtimeChildren()).toEqual(children);
      rmSync(join(f.source, path!));
    }
    const patchPath = specifications[1]!.patch;
    rmSync(join(f.source, patchPath));
    symlinkSync(join(outside, "secret"), join(f.source, patchPath));
    expect(() => f.stage()).toThrow("unlinked regular source file");
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("external-secret");
  } finally {
    f.cleanup();
  }
});

test("CLI resolves its source from import.meta.url and returns JSON commands without running them", () => {
  const f = fixture();
  try {
    symlinkSync("../example/missing-cli", join(f.source, "node_modules/.bin/missing"));
    const before = snapshot(f.source);
    const text = execFileSync(process.execPath, [join(f.source, "scripts/stage-review-test-runtime.ts")], {
      cwd: f.root,
      encoding: "utf8",
      env: { ...process.env, GIT_DIR: join(f.root, "must-not-be-used") },
    });
    const receipt = f.remember(JSON.parse(text) as ReviewTestRuntimeReceipt);
    expect(existsSync(receipt.manifestPath)).toBe(true);
    expect(receipt.skippedEntries).toHaveLength(1);
    expect(receipt.skippedEntries[0]).toMatchObject({
      path: "node_modules/.bin/missing",
      linkTarget: "../example/missing-cli",
      reason: "dangling-internal-bin-link",
    });
    expect(receipt.commands).toEqual([
      { cwd: receipt.runtimePath, argv: ["bun", "run", "check:types"] },
      {
        cwd: receipt.runtimePath,
        argv: [
          "bun",
          "test",
          "test/review-test-runtime.test.ts",
          "test/review-native-e2e.test.ts",
          "test/review-native-recovery.test.ts",
          "test/review-submission-protocol.test.ts",
          "test/quality-test-runner.test.ts",
        ],
      },
      { cwd: receipt.runtimePath, argv: ["bun", "src/cli/review-quality.ts", "--help"] },
    ]);
    expect(snapshot(f.source)).toEqual(before);
    const children = runtimeChildren();
    const invalid = spawnSync(
      process.execPath,
      [join(f.source, "scripts/stage-review-test-runtime.ts"), "--parent", f.source],
      {
        cwd: f.root,
        encoding: "utf8",
      },
    );
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("no arguments");
    const unsafeTemporaryParent = spawnSync(
      process.execPath,
      [join(f.source, "scripts/stage-review-test-runtime.ts")],
      {
        cwd: f.root,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: f.source },
      },
    );
    expect(unsafeTemporaryParent.status).toBe(1);
    expect(unsafeTemporaryParent.stderr).toContain("Temporary parent");
    expect(runtimeChildren()).toEqual(children);
  } finally {
    f.cleanup();
  }
});
