import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Model } from "@gajae-code/ai/core";
import type { Effort } from "@gajae-code/ai/model-thinking";
import {
  REVIEW_TEST_RUNTIME_COPIED_PATHS,
  verifyReviewTestRuntimeInventory,
} from "../scripts/stage-review-test-runtime.js";
import { QUALITY_RUNTIME_SOURCE_FILES, runCli, validateQualityRuntime } from "../src/cli/review-quality.js";
import { sha256Hex } from "../src/contracts/canonical.js";
import { parseReviewModels, safeReviewModelFailure, selectReviewProfile } from "../src/runtime/review-profile-host.js";
import { ParangDatabase } from "../src/storage/database.js";
import { ReviewQualityStore } from "../src/storage/review-quality-store.js";

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0).reverse()) rmSync(path, { recursive: true, force: true });
});
function temporary(prefix = "parang-quality-cli-") {
  const path = mkdtempSync(join("/tmp", prefix));
  chmodSync(path, 0o700);
  directories.push(path);
  return path;
}
function write(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, value, { mode: 0o600 });
}
async function dispatch(argv: string[]) {
  let stdout = "",
    stderr = "";
  const status = await runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { status, stdout, stderr };
}
function mark(state: string) {
  const stat = lstatSync(state);
  write(
    join(state, "quality-state.json"),
    JSON.stringify({
      schemaVersion: 1,
      purpose: "parang-quality-no-post",
      statePath: state,
      uid: stat.uid,
      directoryDevice: stat.dev,
      directoryInode: stat.ino,
      database: "quality.sqlite",
    }),
  );
}
function stateFixture(expired = false) {
  const state = temporary();
  mark(state);
  write(join(state, "quality.sqlite"), "");
  const database = new ParangDatabase(join(state, "quality.sqlite"));
  const now = expired ? Date.now() - 31 * 24 * 3_600_000 : Date.now();
  const store = new ReviewQualityStore(database, () => now);
  const run = store.createRun({
    mode: "baseline",
    snapshot: {
      version: 1,
      repositoryId: "fixture/no-network",
      prNumber: 7,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      mergeBaseSha: "c".repeat(40),
      corpusDigest: "d".repeat(64),
      allowedCommitIds: ["a".repeat(40), "b".repeat(40), "c".repeat(40)],
      scope: ["fixture producer and consumers"],
    },
  });
  store.bindRoot(run.runId, { agentId: "main", sessionId: "fixture-session" });
  const payload = {
    observations: [{ request: { op: "metadata" }, digest: "1".repeat(64), manifestDigest: "d".repeat(64) }],
  };
  store.appendRecord({
    runId: run.runId,
    sequence: 1,
    agentId: "main",
    sessionId: "fixture-session",
    taskDepth: 0,
    toolCallId: "fixture-call",
    kind: "evidence",
    payload,
    sha256: sha256Hex(JSON.stringify(payload)),
    bytes: Buffer.byteLength(JSON.stringify(payload)),
  });
  store.finish(run.runId, "FAILED", "fixture execution failed; not an empty approval");
  database.close();
  return { state, runId: run.runId, payload };
}
function runArguments(state: string) {
  return [
    "run",
    "--state",
    state,
    "--corpus",
    "/fixture/manifest.json",
    "--models",
    "/fixture/models.yml",
    "--preset",
    "fixture",
    "--mode",
    "improved",
    "--pr",
    "7",
    "--scope",
    "producer",
    "--scope",
    "consumers",
  ];
}

test("help and invalid arguments are import-safe and leave the filesystem unchanged", async () => {
  const state = temporary();
  const before = readdirSync(state);
  const help = await dispatch(["--help"]);
  expect(help.status).toBe(0);
  for (const phrase of [
    "GitHub writes",
    "60 minutes",
    "30 days",
    "model costs",
    "runtime-manifest.json",
    "--allow-model-inference",
  ])
    expect(help.stdout).toContain(phrase);
  for (const argv of [
    [],
    ["publish"],
    ["compare", "--input", "https://example.invalid/pr"],
    ["purge", "--state", state, "--state", state],
    ["inspect", "--state", state, "--run", "../escape"],
    [...runArguments(state), "--url", "https://example.invalid/pr/7"],
    runArguments(state),
  ]) {
    const result = await dispatch(argv);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  }
  expect(readdirSync(state)).toEqual(before);
});

test("run with explicit consent still refuses source checkout before state/auth/config access", async () => {
  const state = temporary();
  const result = await dispatch([...runArguments(state), "--allow-model-inference"]);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(/staged|Source changed|standalone|Runtime/);
  expect(readdirSync(state)).toEqual([]);
  expect(existsSync(join(state, "model-auth.db"))).toBe(false);
});

test("inspect preserves failed status and every retained evidence byte", async () => {
  const fixture = stateFixture();
  const result = await dispatch(["inspect", "--state", fixture.state, "--run", fixture.runId]);
  expect(result.status).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.run.status).toBe("FAILED");
  expect(output.result).toBeNull();
  expect(output.records).toHaveLength(1);
  expect(output.records[0].payload).toEqual(fixture.payload);
  expect(output.records[0].sha256).toBe(sha256Hex(JSON.stringify(fixture.payload)));
  expect(output.receipt).toBeNull();
  expect(existsSync(join(fixture.state, "model-auth.db"))).toBe(false);
});

test("purge honors store TTL and removes only matching expired CLI receipts", async () => {
  const fixture = stateFixture(true);
  const outside = temporary();
  write(join(outside, "checkout.txt"), "must survive");
  write(
    join(fixture.state, "receipts", `${fixture.runId}.json`),
    JSON.stringify({ runId: fixture.runId, expiresAt: 1 }),
  );
  const result = await dispatch(["purge", "--state", fixture.state]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ purgedRuns: 1, purgedReceipts: 1 });
  expect(readFileSync(join(outside, "checkout.txt"), "utf8")).toBe("must survive");
  expect(existsSync(join(fixture.state, "receipts", `${fixture.runId}.json`))).toBe(false);
  const inspect = JSON.parse((await dispatch(["inspect", "--state", fixture.state, "--run", fixture.runId])).stdout);
  expect(inspect.run.purgedAt).not.toBeNull();
  expect(inspect.run.status).toBe("FAILED");
  expect(inspect.records).toEqual([]);
  expect(inspect.result).toBeNull();
});

test("unexpired runs and receipts survive purge", async () => {
  const fixture = stateFixture();
  const path = join(fixture.state, "receipts", `${fixture.runId}.json`);
  write(path, JSON.stringify({ runId: fixture.runId, expiresAt: Date.now() + 30 * 24 * 3_600_000 }));
  const before = readFileSync(path);
  const result = await dispatch(["purge", "--state", fixture.state]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ purgedRuns: 0, purgedReceipts: 0 });
  expect(readFileSync(path)).toEqual(before);
});

test("comparison keeps private reports for thirty days and purge leaves unexpired reports", async () => {
  const state = temporary();
  const inputPath = join(temporary(), "input.json");
  write(inputPath, "{}");
  const compared = await dispatch(["compare", "--state", state, "--input", inputPath]);
  expect(compared.status).toBe(2);
  const reports = join(state, "reports");
  const path = join(reports, readdirSync(reports)[0]!);
  const report = JSON.parse(readFileSync(path, "utf8"));
  expect(report.input).toEqual({});
  expect(report.inputDigest).toBe(sha256Hex("{}"));
  expect(report.expiresAt - report.createdAt).toBe(30 * 24 * 3_600_000);
  expect(lstatSync(reports).mode & 0o777).toBe(0o700);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(JSON.parse((await dispatch(["purge", "--state", state])).stdout).purgedReports).toBe(0);
  report.createdAt = Date.now() - 31 * 24 * 3_600_000;
  report.expiresAt = report.createdAt + 30 * 24 * 3_600_000;
  write(path, JSON.stringify(report));
  expect(JSON.parse((await dispatch(["purge", "--state", state])).stdout).purgedReports).toBe(1);
  expect(existsSync(path)).toBe(false);
});

test("hard-crash leftovers refuse reopening without deleting or rewriting private evidence", async () => {
  const fixture = stateFixture();
  write(join(fixture.state, "model-host-interrupted", "models.yml"), "private retained configuration");
  const before = readFileSync(join(fixture.state, "quality.sqlite"));
  const result = await dispatch(["purge", "--state", fixture.state]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("manual recovery");
  expect(readFileSync(join(fixture.state, "quality.sqlite"))).toEqual(before);
  expect(readFileSync(join(fixture.state, "model-host-interrupted", "models.yml"), "utf8")).toBe(
    "private retained configuration",
  );
});

test("private state rejects nonempty unmarked, foreign markers, symlinks, hardlinks and wrong modes", async () => {
  for (const kind of [
    "unmarked",
    "marker",
    "symlink",
    "hardlink",
    "mode",
    "database-link",
    "production-name",
  ] as const) {
    const state = temporary();
    const outside = temporary();
    write(join(outside, "sentinel"), "secret sentinel");
    if (kind === "unmarked") write(join(state, "parang.db"), "production sentinel");
    else if (kind === "marker") write(join(state, "quality-state.json"), "{}");
    else if (kind === "symlink") symlinkSync(outside, join(state, "alias"));
    else {
      mark(state);
      if (kind === "hardlink") linkSync(join(outside, "sentinel"), join(state, "quality.sqlite"));
      if (kind === "database-link") symlinkSync(join(outside, "sentinel"), join(state, "quality.sqlite"));
      if (kind === "mode") chmodSync(state, 0o755);
      if (kind === "production-name") write(join(state, "parang.db"), "production sentinel");
    }
    const target = kind === "symlink" ? join(state, "alias") : state;
    const result = await dispatch(["purge", "--state", target]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("secret sentinel");
    expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret sentinel");
  }
});

test("compare emits complete inconclusive JSON for invalid prepared input, never a success fallback", async () => {
  const directory = temporary();
  const input = join(directory, "comparison.json");
  write(input, "{}");
  const result = await dispatch(["compare", "--state", temporary(), "--input", input]);
  expect(result.status).toBe(2);
  const verdict = JSON.parse(result.stdout);
  expect(verdict.status).toBe("inconclusive");
  expect(verdict.reasons.some((reason: { code: string }) => reason.code === "INVALID_INPUT")).toBe(true);
  expect(verdict.totals.requiredRuns).toBe(20);
  expect(verdict).toHaveProperty("costs.combined");
  expect(verdict.caveats.length).toBeGreaterThan(0);
  expect(readdirSync(directory)).toEqual(["comparison.json"]);
});

// Artificial manifest identity fixture ONLY. No native SDK run, corpus validation or inference is claimed here.
function stagedFixture() {
  const source = temporary("parang-quality-source-");
  const runtime = temporary("parang-review-test-");
  const files: Array<Record<string, unknown>> = [];
  const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  const blob = (bytes: string) =>
    createHash("sha1")
      .update(`blob ${Buffer.byteLength(bytes)}\0`)
      .update(bytes)
      .digest("hex");
  const file = (path: string, sourceText: string, outputText = sourceText) => {
    write(join(source, path), sourceText);
    write(join(runtime, path), outputText);
    files.push({
      path,
      kind: "file",
      mode: 0o600,
      sourceBytes: Buffer.byteLength(sourceText),
      outputBytes: Buffer.byteLength(outputText),
      sourceSha256: hash(sourceText),
      outputSha256: hash(outputText),
    });
  };
  for (const path of QUALITY_RUNTIME_SOURCE_FILES)
    file(path, path === "package.json" ? '{"name":"parang","type":"module"}' : "guard fixture source\n");
  for (const path of REVIEW_TEST_RUNTIME_COPIED_PATHS) {
    if (["src", "test", "node_modules"].includes(path)) {
      mkdirSync(join(source, path), { recursive: true, mode: 0o700 });
      mkdirSync(join(runtime, path), { recursive: true, mode: 0o700 });
    } else if (!path.startsWith("patches/") && !files.some((entry) => entry.path === path)) {
      file(path, "static fixture\n");
    }
  }
  const patches = [
    {
      package: "@gajae-code/coding-agent",
      path: "patches/@gajae-code%2Fcoding-agent@0.16.7.patch",
      paths: ["src/index.ts", "src/sdk/session.ts", "src/task/executor.ts", "src/task/index.ts", "src/task/types.ts", "src/tools/subagent.ts"],
    },
    {
      package: "@gajae-code/ai",
      path: "patches/@gajae-code%2Fai@0.16.7.patch",
      paths: ["src/providers/pi-native-client.ts"],
    },
  ].map((patch) => {
    let text = "";
    const targets = patch.paths.map((path) => {
      const before = `before ${path}\n`,
        after = `after ${path}\n`;
      file(`node_modules/${patch.package}/${path}`, before, after);
      text += `diff --git a/${path} b/${path}\nindex ${blob(before)}..${blob(after)} 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${before}+${after}`;
      return { path, before: blob(before), after: blob(after), sourceSha256: hash(before), outputSha256: hash(after) };
    });
    file(patch.path, text);
    return {
      package: patch.package,
      path: patch.path,
      version: "0.16.7",
      sha256: hash(text),
      sourceState: "original",
      targets,
    };
  });
  for (const name of ["@gajae-code/ai", "@gajae-code/coding-agent", "@gajae-code/agent-core"]) {
    file(
      `node_modules/${name}/package.json`,
      JSON.stringify({ name, version: "0.16.7", exports: { ".": "./entry.ts", "./*": "./entry.ts" } }),
    );
    file(`node_modules/${name}/entry.ts`, "export {};\n");
  }
  file("node_modules/@gajae-code/ai/src/utils/transitive.ts", "export const transitive = true;\n");
  file("node_modules/@gajae-code/coding-agent/bin/gjc.js", "// guard-only executable fixture\n");
  mkdirSync(join(runtime, "node_modules/.bin"), { mode: 0o700 });
  mkdirSync(join(source, "node_modules/.bin"), { mode: 0o700 });
  const linkTarget = "../@gajae-code/coding-agent/bin/gjc.js";
  symlinkSync(linkTarget, join(runtime, "node_modules/.bin/gjc"));
  symlinkSync(linkTarget, join(source, "node_modules/.bin/gjc"));
  files.push({
    path: "node_modules/.bin/gjc",
    kind: "symlink",
    mode: lstatSync(join(runtime, "node_modules/.bin/gjc")).mode & 0o777,
    sourceBytes: Buffer.byteLength(linkTarget),
    outputBytes: Buffer.byteLength(linkTarget),
    sourceSha256: hash(linkTarget),
    outputSha256: hash(linkTarget),
    linkTarget,
  });
  const skippedTarget = "../openai/bin/cli";
  symlinkSync(skippedTarget, join(source, "node_modules/.bin/openai"));
  const skippedEntries = [
    {
      path: "node_modules/.bin/openai",
      kind: "symlink",
      mode: 0o777,
      sourceBytes: Buffer.byteLength(skippedTarget),
      sourceSha256: hash(skippedTarget),
      linkTarget: skippedTarget,
      reason: "dangling-internal-bin-link",
    },
  ];
  files.sort((left, right) =>
    String(left.path) < String(right.path) ? -1 : String(left.path) > String(right.path) ? 1 : 0,
  );
  const tree = createHash("sha256");
  for (const entry of files)
    tree.update(`${JSON.stringify([entry.path, entry.kind, entry.mode, entry.outputSha256])}\n`);
  const manifest = {
    schemaVersion: 1,
    sourcePath: source,
    runtimePath: runtime,
    copiedPaths: [...REVIEW_TEST_RUNTIME_COPIED_PATHS],
    skippedEntries,
    outputTreeSha256: tree.digest("hex"),
    files,
    patches,
  };
  write(join(runtime, "runtime-manifest.json"), JSON.stringify(manifest));
  return { source, runtime, manifest };
}

test("stage guard accepts a matching fixture and refuses source drift, output drift and unpatched SDK", () => {
  const good = stagedFixture();
  for (const patch of good.manifest.patches) {
    const sourcePatch = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", patch.path), "utf8");
    const sourceTargets = [...sourcePatch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)];
    expect(sourceTargets.every((match) => match[1] === match[2])).toBeTrue();
    expect(patch.targets.map((target) => target.path)).toEqual(sourceTargets.map((match) => match[1]!));
  }
  expect(validateQualityRuntime(good.runtime).manifestDigest).toBe(
    sha256Hex(readFileSync(join(good.runtime, "runtime-manifest.json"), "utf8")),
  );
  expect(verifyReviewTestRuntimeInventory(good.runtime)).toBe(good.manifest.outputTreeSha256);
  const stale = stagedFixture();
  write(join(stale.source, "src/cli/review-quality.ts"), "changed after staging");
  expect(() => validateQualityRuntime(stale.runtime)).toThrow("Source changed");
  const drift = stagedFixture();
  write(join(drift.runtime, "src/runtime/quality-test-runner.ts"), "changed staged copy");
  expect(() => validateQualityRuntime(drift.runtime)).toThrow("identity");
  const unpatched = stagedFixture();
  write(
    join(unpatched.runtime, "node_modules/@gajae-code/ai/src/providers/pi-native-client.ts"),
    "before src/providers/pi-native-client.ts\n",
  );
  expect(() => validateQualityRuntime(unpatched.runtime)).toThrow("identity");
});

test("stage guard binds the SDK session patch target and rejects missing, duplicate or tampered identity", () => {
  const path = "src/sdk/session.ts";
  for (const change of ["missing", "duplicate", "before", "after", "digest", "unpatched"] as const) {
    const fixture = stagedFixture();
    const patch = fixture.manifest.patches.find((entry) => entry.package === "@gajae-code/coding-agent")!;
    const target = patch.targets.find((entry) => entry.path === path)!;
    expect(target).toBeDefined();
    if (change === "missing") patch.targets = patch.targets.filter((entry) => entry.path !== path);
    else if (change === "duplicate")
      patch.targets = patch.targets.map((entry) => entry.path === "src/tools/subagent.ts" ? { ...target } : entry);
    else if (change === "before") target.before = "0".repeat(40);
    else if (change === "after") target.after = "0".repeat(40);
    else if (change === "digest") target.outputSha256 = "0".repeat(64);
    else write(join(fixture.runtime, "node_modules/@gajae-code/coding-agent", path), `before ${path}\n`);
    write(join(fixture.runtime, "runtime-manifest.json"), JSON.stringify(fixture.manifest));
    expect(() => validateQualityRuntime(fixture.runtime)).toThrow(
      change === "missing" ? "Invalid staged SDK patch identity"
        : change === "duplicate" ? "Missing patched SDK target"
          : change === "unpatched" ? "identity"
            : "Runtime SDK is unpatched or differs from the staged patch",
    );
  }
});

test("stage admission verifies transitive SDK bytes, modes, links and the entire inventory digest", () => {
  const path = "node_modules/@gajae-code/ai/src/utils/transitive.ts";
  for (const change of [
    "bytes",
    "size",
    "mode",
    "missing",
    "hardlink",
    "symlink",
    "digest",
    "duplicate",
    "omitted-record",
    "roots",
  ] as const) {
    const fixture = stagedFixture();
    const target = join(fixture.runtime, path);
    if (change === "bytes") write(target, "export const transitive = null;\n");
    else if (change === "size") write(target, "short\n");
    else if (change === "mode") chmodSync(target, 0o644);
    else if (change === "missing") rmSync(target);
    else if (change === "hardlink") {
      rmSync(target);
      linkSync(join(fixture.source, path), target);
    } else if (change === "symlink") {
      rmSync(target);
      symlinkSync(join(fixture.source, path), target);
    } else {
      if (change === "digest") fixture.manifest.outputTreeSha256 = "0".repeat(64);
      if (change === "duplicate")
        fixture.manifest.files.push(fixture.manifest.files.find((entry) => entry.path === path)!);
      if (change === "omitted-record")
        fixture.manifest.files = fixture.manifest.files.filter((entry) => entry.path !== path);
      if (change === "roots")
        fixture.manifest.copiedPaths = fixture.manifest.copiedPaths.filter((entry) => entry !== "node_modules");
      write(join(fixture.runtime, "runtime-manifest.json"), JSON.stringify(fixture.manifest));
    }
    expect(() => validateQualityRuntime(fixture.runtime)).toThrow();
    expect(readFileSync(join(fixture.source, path), "utf8")).toBe("export const transitive = true;\n");
    expect(existsSync(join(fixture.runtime, "model-auth.db"))).toBe(false);
  }
});

test("stage admission rejects unrecorded SDK additions, altered bin links and reappearing omitted bins", () => {
  for (const path of [
    "node_modules/@gajae-code/ai/src/utils/added.ts",
    "node_modules/@gajae-code/ai/.env",
    "node_modules/@gajae-code/ai/.gjc/config.json",
    "src/added.ts",
    "test/added.ts",
    "node_modules/.bin/unrecorded",
    "node_modules/.bin/gjc",
    "node_modules/.bin/openai",
  ]) {
    const fixture = stagedFixture();
    if (path.startsWith("node_modules/.bin/")) {
      if (path.endsWith("/gjc")) rmSync(join(fixture.runtime, path));
      symlinkSync("../@gajae-code/ai/entry.ts", join(fixture.runtime, path));
    } else write(join(fixture.runtime, path), "unexpected runtime content\n");
    expect(() => validateQualityRuntime(fixture.runtime)).toThrow();
    expect(existsSync(join(fixture.runtime, "model-auth.db"))).toBe(false);
  }
});

test("stage inventory ignores private generated siblings but binds its verifier source", () => {
  const fixture = stagedFixture();
  write(join(fixture.runtime, "private-generated", "receipt.json"), "private data outside copied roots");
  mkdirSync(join(fixture.runtime, "node_modules/empty-generated-directory"));
  expect(validateQualityRuntime(fixture.runtime).outputTreeSha256).toBe(fixture.manifest.outputTreeSha256);
  write(join(fixture.source, "scripts/stage-review-test-runtime.ts"), "source verifier changed");
  expect(() => validateQualityRuntime(fixture.runtime)).toThrow("Source changed");
});

const model: Model = {
  provider: "fixture",
  id: "model-one",
  name: "Fixture model",
  api: "openai-completions",
  baseUrl: "https://provider.invalid/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
  contextWindow: 32000,
  maxTokens: 1024,
  headers: { Authorization: "HOST_SECRET" },
  compat: { supportsReasoningEffort: false },
  thinking: {
    minLevel: "low" as Effort,
    maxLevel: "high" as Effort,
    mode: "effort",
    levels: ["low" as Effort, "high" as Effort],
  },
};
function modelYaml(selector = "fixture/model-one") {
  return Bun.YAML.stringify({
    providers: {
      fixture: { baseUrl: "https://provider.invalid/v1", apiKey: "HOST_SECRET", api: "openai-completions" },
    },
    profiles: {
      chosen: {
        required_providers: ["fixture"],
        model_mapping: {
          default: selector,
          executor: selector,
          architect: selector,
          planner: selector,
          critic: selector,
        },
      },
      ignored: { required_providers: [], model_mapping: {} },
    },
  });
}

test("host failure projection preserves native retry and replay-safety facts", () => {
  const message: AssistantMessage = {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [{ type: "text", text: "Already delivered partial output" }],
    stopReason: "error",
    timestamp: 1,
    usage: {
      input: 7,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 9,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    errorMessage: "Provider debug HOST_SECRET",
    errorStatus: 503,
    transportFailure: {
      kind: "transport",
      status: 503,
      providerCode: "server_error",
      headers: { "retry-after": "2", Authorization: "HOST_SECRET" },
    },
  };
  const result = safeReviewModelFailure(message);
  expect((result as AssistantMessage & { errorCode?: string }).errorCode).toBe("provider_unavailable");
  expect(result.errorStatus).toBe(503);
  expect(result.transportFailure?.status).toBe(503);
  expect(result.transportFailure?.headers).toEqual({ "retry-after": "2" });
  expect(result.content).toEqual(message.content);
  expect(result.usage).toEqual(message.usage);
  expect(JSON.stringify(result)).not.toContain("HOST_SECRET");
});

test("selected profile projection preserves reasoning controls but excludes credentials, endpoints and other profiles", () => {
  const result = selectReviewProfile(modelYaml(), "chosen", [model]);
  expect(result.defaultModel).toEqual({ provider: "fixture", id: "model-one" });
  expect(Object.keys(result.profiles.profiles)).toEqual(["chosen"]);
  expect(result.models[0]?.model.compat).toEqual({ supportsReasoningEffort: false });
  expect(result.models[0]?.model.maxTokens).toBe(1024);
  expect(result.models[0]?.model.thinking).toEqual(model.thinking);
  const child = JSON.stringify({ models: result.models, profiles: result.profiles });
  expect(child).not.toContain("HOST_SECRET");
  expect(child).not.toContain("provider.invalid");
  expect(child).not.toContain("Authorization");
  expect(() => selectReviewProfile(modelYaml("fixture/missing"), "chosen", [model])).toThrow();
  expect(() => selectReviewProfile(modelYaml(), "chosen", [model, { ...model }])).toThrow("ambiguous");
  expect(() => selectReviewProfile(modelYaml("fixture/*"), "chosen", [model])).toThrow("exact");
  const executable = Bun.YAML.parse(modelYaml()) as { providers: { fixture: { apiKey: string } } };
  executable.providers.fixture.apiKey = "!cat credential";
  expect(() => parseReviewModels(Bun.YAML.stringify(executable), "chosen")).toThrow();
  expect(() => parseReviewModels(modelYaml().replace("HOST_SECRET", "GH_TOKEN"), "chosen")).toThrow();
  expect(() =>
    parseReviewModels(modelYaml().replaceAll("https://provider.invalid/v1", "../endpoint"), "chosen"),
  ).toThrow();
  const missingRole = Bun.YAML.parse(modelYaml()) as {
    profiles: { chosen: { model_mapping: Record<string, unknown> } };
  };
  delete missingRole.profiles.chosen.model_mapping.critic;
  expect(() => parseReviewModels(Bun.YAML.stringify(missingRole), "chosen")).toThrow("explicit model");
});

test("standalone non-inference commands never import SDK env/auth or consume home/project canaries", async () => {
  const fixture = stateFixture();
  const directory = temporary();
  const home = join(directory, "home"),
    cwd = join(directory, "project");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  const canary = "QUALITY_CLI_AMBIENT_CANARY=must-not-load\n";
  write(join(home, ".env"), canary);
  write(join(cwd, ".env"), canary);
  write(join(home, ".gjc/agent/.env"), canary);
  write(join(directory, "input.json"), "{}");
  const cli = fileURLToPath(new URL("../src/cli/review-quality.ts", import.meta.url));
  const harness = join(directory, "harness.ts");
  write(
    harness,
    `const before = process.env.QUALITY_CLI_AMBIENT_CANARY;
const { runCli } = await import(${JSON.stringify(cli)});
const status = await runCli(JSON.parse(process.argv[2]), {stdout() {}, stderr() {}});
console.log(JSON.stringify({status, loaded: process.env.QUALITY_CLI_AMBIENT_CANARY !== before}));`,
  );
  for (const argv of [
    ["--help"],
    ["inspect", "--state", fixture.state, "--run", fixture.runId],
    ["purge", "--state", fixture.state],
    ["compare", "--state", fixture.state, "--input", join(directory, "input.json")],
  ]) {
    const process = Bun.spawn([globalThis.process.execPath, "--no-env-file", harness, JSON.stringify(argv)], {
      cwd,
      env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: "/tmp" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ status: argv[0] === "compare" ? 2 : 0, loaded: false });
  }
  expect(readdirSync(join(home, ".gjc/agent"))).toEqual([".env"]);
  expect(readFileSync(join(home, ".env"), "utf8")).toBe(canary);
  expect(readFileSync(join(cwd, ".env"), "utf8")).toBe(canary);
  expect(existsSync(join(fixture.state, "model-auth.db"))).toBe(false);
});

test("private host lifecycle leaves original model YAML and adjacent cache unchanged without network", async () => {
  const directory = temporary();
  const state = join(directory, "state"),
    config = join(directory, "config"),
    home = join(directory, "home");
  for (const path of [state, config, home, join(home, "agent")]) mkdirSync(path, { mode: 0o700 });
  const modelsPath = join(config, "models.yml");
  const parsed = Bun.YAML.parse(modelYaml()) as { providers: Record<string, Record<string, unknown>> };
  parsed.providers.fixture!.models = [
    {
      id: model.id,
      name: model.name,
      api: model.api,
      reasoning: model.reasoning,
      input: model.input,
      cost: model.cost,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      thinking: model.thinking,
      compat: model.compat,
    },
  ];
  write(modelsPath, Bun.YAML.stringify(parsed));
  write(join(config, "models.db"), "original adjacent cache sentinel");
  const before = readFileSync(modelsPath);
  const hostModule = fileURLToPath(new URL("../src/runtime/review-profile-host.ts", import.meta.url));
  const harness = join(directory, "host-harness.ts");
  write(
    harness,
    `let network = 0;
globalThis.fetch = () => { network++; throw new Error("Unexpected network"); };
const { readFile, readdir } = await import("node:fs/promises");
const { openReviewProfileHost } = await import(${JSON.stringify(hostModule)});
const host = await openReviewProfileHost(${JSON.stringify(state)}, await readFile(${JSON.stringify(modelsPath)}, "utf8"), "chosen");
const safe = {models: host.models, profiles: host.profiles};
await host.close();
await host.close();
console.log(JSON.stringify({network, safe, state: await readdir(${JSON.stringify(state)})}));`,
  );
  const child = Bun.spawn([process.execPath, "--no-env-file", harness], {
    cwd: home,
    env: {
      HOME: home,
      GJC_CODING_AGENT_DIR: join(home, "agent"),
      PATH: "/usr/bin:/bin",
      TMPDIR: "/tmp",
      XDG_DATA_HOME: home,
      XDG_STATE_HOME: home,
      XDG_CACHE_HOME: home,
      XDG_CONFIG_HOME: home,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(status).toBe(0);
  expect(stderr).not.toContain("HOST_SECRET");
  const output = JSON.parse(stdout);
  expect(output.network).toBe(0);
  expect(output.state).toEqual(["model-auth.db"]);
  expect(stdout).not.toContain("HOST_SECRET");
  expect(stdout).not.toContain("provider.invalid");
  expect(readFileSync(modelsPath)).toEqual(before);
  expect(readFileSync(join(config, "models.db"), "utf8")).toBe("original adjacent cache sentinel");
  expect(readdirSync(config).sort()).toEqual(["models.db", "models.yml"]);
});

test("quality CLI delegates the model host close exclusively to the runner", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/cli/review-quality.ts", import.meta.url)), "utf8");
  expect(source).toContain("closeModelHost: host.close");
  expect(source).not.toContain("await host.close()");
});

test("production paths are rejected by directory identity rather than a database basename", async () => {
  const directory = temporary();
  const home = join(directory, "home");
  const state = join(home, ".local/share/parang/data/quality-looking");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  mark(state);
  write(join(state, "quality.sqlite"), "live sentinel");
  const cli = fileURLToPath(new URL("../src/cli/review-quality.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, "--no-env-file", cli, "purge", "--state", state], {
    cwd: directory,
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(status).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("Production/source/runtime paths");
  expect(readFileSync(join(state, "quality.sqlite"), "utf8")).toBe("live sentinel");
  expect(readdirSync(state).sort()).toEqual(["quality-state.json", "quality.sqlite"]);
});
