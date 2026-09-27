import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Context, ToolResultMessage } from "@gajae-code/ai/core";
import { encodeStream, parseRequest } from "@gajae-code/ai/providers/pi-native-server";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { stageReviewTestRuntime } from "../scripts/stage-review-test-runtime.js";
import { QUALITY_RUNTIME_SOURCE_FILES } from "../src/cli/review-quality.js";
import { canonicalJsonSha256, sha256Hex } from "../src/contracts/canonical.js";
import { createFrozenReviewCorpus } from "../src/review/frozen-corpus.js";
import { renderBaselineNoPostPrompt } from "../src/review/quality-evaluation.js";
import type { QualityTestReviewOutput } from "../src/runtime/quality-test-runner.js";
import type { ReviewQualityPermit, ReviewQualityStore } from "../src/storage/review-quality-store.js";

const sourceRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const provider = "quality-cli-loopback-fixture";
const modelId = "cli-baseline-fixture";
const preset = "cli-native-fixture";
const dummyKey = "quality-cli-dummy-provider-key-not-a-real-credential";
const childTask = "CliBaselineObservation";
const scope = ["fixture producer", "fixture consumers"];
const hour = 3_600_000;
const retention = 30 * 24 * hour;
const baselineBody = [
  "# **Verdict**",
  "",
  "APPROVED",
  "",
  "## **Summary**",
  "Deterministic local CLI transport fixture. No actionable finding is submitted.  ",
  "## **Findings / Required Changes**",
  "None in this scripted output.",
  "## **Axis Coverage**",
  "This fixture exercises native delegation, immutable metadata inspection, evidence recording and host completion; it does not assess review quality.",
  "## **CI / Verification**",
  "The locally frozen exact-head CI observation contains no checks. No repository code was executed.",
  "## **Observations**",
  "The host retains the native child result, observed metadata digest and complete body rather than manufacturing an empty approval.",
  "## **Limitations**",
  "Model responses are scripted test data, not an independent semantic review, a real-model benchmark or production authorization.",
  "Only the loopback fixture provider was used. No GitHub request or write is part of this test.",
  "",
].join("\r\n");

type ToolCall = { name: string; args: Record<string, unknown> };
type Script = Generator<ToolCall, never, ToolResultMessage>;
type Inspection = ReturnType<ReviewQualityStore["getRecords"]> & {
  run: QualityTestReviewOutput["run"];
  result: QualityTestReviewOutput["result"];
  attempts: ReturnType<ReviewQualityStore["getAttempts"]>;
  receipt: CliReceipt;
};
type CliReceipt = {
  schemaVersion: number;
  purpose: string;
  runId: string;
  runtime: { runtimePath: string; sourcePath: string; manifestDigest: string; outputTreeSha256: string };
  preset: string;
  modelConfigurationDigest: string;
  profileDigest: string;
  promptDigest: string;
  snapshotDigest: string;
  artifactDigest: string;
  bodyDigest: string;
  deadlineDurationMs: number;
  expiresAt: number;
  status: string;
  githubWrites: number;
};
const call = (name: string, args: Record<string, unknown>): ToolCall => ({ name, args });
const toolText = (result: ToolResultMessage): string =>
  result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
function toolJson(result: ToolResultMessage): Record<string, unknown> {
  expect(result.isError).not.toBe(true);
  return JSON.parse(toolText(result)) as Record<string, unknown>;
}
function userText(context: Context): string {
  return context.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
    )
    .join("\n");
}
function git(cwd: string, args: string[]): string {
  const child = spawnSync(
    "/usr/bin/git",
    ["--no-pager", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Local CLI fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Local CLI fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
      timeout: 30_000,
      maxBuffer: 1_048_576,
    },
  );
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`Local fixture Git failed: ${child.stderr.toString()}`);
  return child.stdout.toString().trim();
}
async function removeOwnedFixture(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    await chmod(path, 0o700);
    for (const name of await readdir(path)) await removeOwnedFixture(join(path, name));
  }
  await rm(path, { recursive: true, force: true });
}
async function invokeCli(runtime: string, home: string, argv: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(runtime, "src/cli/review-quality.ts"), ...argv], {
    cwd: runtime,
    env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: "/tmp", LANG: "C.UTF-8" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let expired = false;
  let forceKill: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(() => {
    expired = true;
    child.kill("SIGTERM");
    forceKill = setTimeout(() => child.kill("SIGKILL"), 10_000);
  }, 180_000);
  try {
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (expired) throw new Error("Standalone local-fixture CLI exceeded the test deadline");
    return { status, stdout, stderr };
  } finally {
    clearTimeout(deadline);
    clearTimeout(forceKill);
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
}

/** Only the local provider responses are scripted: CLI argv, staging, SDK auth/streams, bwrap, task/yield, storage and sealing are real. */
test("standalone staged quality CLI seals and inspects a native baseline run through the loopback pi-native provider", async () => {
  const fixture = await mkdtemp("/tmp/parang-quality-cli-native-");
  let runtime: string | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const source = join(fixture, "toy-repository"),
      corpora = join(fixture, "corpora"),
      state = join(fixture, "quality-state"),
      home = join(fixture, "home"),
      config = join(fixture, "model-config");
    for (const directory of [source, corpora, state, home, config]) await mkdir(directory, { mode: 0o700 });
    git(source, ["init", "--quiet", "--template=", "--object-format=sha1", "--initial-branch=fixture"]);
    await writeFile(join(source, "producer.ts"), "export const value = () => 1;\n");
    await writeFile(
      join(source, "consumer.ts"),
      "import { value } from './producer';\nexport const consume = () => value().toFixed(0);\n",
    );
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "local fixture base"]);
    const base = git(source, ["rev-parse", "HEAD"]);
    await writeFile(join(source, "producer.ts"), "export const value = () => 2;\n");
    git(source, ["commit", "--quiet", "-am", "local fixture head"]);
    const head = git(source, ["rev-parse", "HEAD"]);
    const corpus = await createFrozenReviewCorpus({
      sourceRepository: source,
      destinationDirectory: corpora,
      repositoryId: "fixture/cli-native",
      headSha: head,
      baseSha: base,
      mergeBaseSha: base,
      ci: { head, checks: [] },
    });
    const corpusBefore = await readFile(corpus.manifestPath);
    const corpusGitBefore = await readFile(join(corpus.gitDirectory, "config"));
    const repositoryBefore = git(source, ["status", "--porcelain=v1"]);
    const pinnedPaths = [
      ...QUALITY_RUNTIME_SOURCE_FILES,
      "patches/@gajae-code%2Fcoding-agent@0.16.7.patch",
      "patches/@gajae-code%2Fai@0.16.7.patch",
      "node_modules/@gajae-code/coding-agent/src/index.ts",
      "node_modules/@gajae-code/coding-agent/src/sdk/session.ts",
      "node_modules/@gajae-code/coding-agent/src/task/executor.ts",
      "node_modules/@gajae-code/coding-agent/src/task/index.ts",
      "node_modules/@gajae-code/coding-agent/src/task/types.ts",
      "node_modules/@gajae-code/coding-agent/src/tools/subagent.ts",
      "node_modules/@gajae-code/ai/src/providers/pi-native-client.ts",
    ];
    const sourceBefore = new Map(
      await Promise.all(
        pinnedPaths.map(
          async (path) => [path, sha256Hex((await readFile(join(sourceRoot, path))).toString("utf8"))] as const,
        ),
      ),
    );
    // The real stager patches only this newly allocated copy. No install or source SDK mutation is performed.
    const staged = stageReviewTestRuntime(sourceRoot);
    runtime = staged.runtimePath;
    const manifestBefore = await readFile(staged.manifestPath);
    let calls = 0,
      rootCalls = 0,
      childCalls = 0;
    let failure: unknown;
    let allocatedId: string | undefined;
    let snapshot: Record<string, unknown> | undefined;
    let permit: ReviewQualityPermit | undefined;
    let observed: { request: { op: "metadata" }; digest: string; manifestDigest: string } | undefined;
    let evidenceAck: Record<string, unknown> | undefined;
    let environmentObserved = false,
      childConfigObserved = false,
      artifactObserved = false,
      childYieldSent = false;
    const inventory: Array<{ lane: string; tools: string[] }> = [];
    const allowedTools = new Set([
      "read",
      "search",
      "find",
      "task",
      "subagent",
      "irc",
      "yield",
      "inspect_review_corpus",
      "record_review_evidence",
      "request_review_submission",
      "submit_review_result",
    ]);
    function* childScript(): Script {
      const childConfig = yield call("read", { path: "/state/agent/models.yml:raw" });
      expect(childConfig.isError).not.toBe(true);
      expect(toolText(childConfig)).toContain(preset);
      expect(toolText(childConfig)).not.toContain(dummyKey);
      expect(toolText(childConfig)).not.toContain("127.0.0.1");
      childConfigObserved = true;
      const metadata = toolJson(yield call("inspect_review_corpus", { op: "metadata" }));
      expect(metadata.manifestDigest).toBe(corpus.manifestDigest);
      expect((metadata.page as { nextOffset: number | null }).nextOffset).toBeNull();
      const bytes = Buffer.from(metadata.data as string, "base64");
      expect(sha256Hex(bytes.toString("utf8"))).toBe(metadata.digest as string);
      expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({
        repositoryId: corpus.repositoryId,
        headSha: head,
        baseSha: base,
        staticCI: { head, checks: [] },
      });
      observed = {
        request: { op: "metadata" },
        digest: metadata.digest as string,
        manifestDigest: metadata.manifestDigest as string,
      };
      evidenceAck = toolJson(yield call("record_review_evidence", { payload: { observations: [observed] } }));
      expect(evidenceAck.digest).toMatch(/^[a-f0-9]{64}$/);
      childYieldSent = true;
      yield call("yield", { result: { data: { observed: true } } });
      throw new Error("Native child continued after its terminal yield");
    }
    function* rootScript(): Script {
      const environment = yield call("read", { path: "/proc/self/environ:raw" });
      expect(environment.isError).not.toBe(true);
      expect(toolText(environment)).toContain("GJC_CODING_AGENT_DIR");
      expect(toolText(environment)).not.toMatch(
        /(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|PARANG_GITHUB_USER_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY)=/,
      );
      expect(toolText(environment)).not.toContain(dummyKey);
      environmentObserved = true;
      const dispatched = yield call("task", {
        agent: "executor",
        schema: JSON.stringify({
          type: "object",
          properties: { observed: { type: "boolean" } },
          required: ["observed"],
          additionalProperties: false,
        }),
        context: `Frozen snapshot ${JSON.stringify(snapshot)}. Metadata must come from the native inspection tool.`,
        tasks: [
          {
            id: childTask,
            description: "Observe the local frozen corpus",
            assignment:
              "QUALITY_CLI_NATIVE_CHILD=metadata\nRead the sanitized model profile, inspect frozen metadata, record its actual digest and yield observed:true.",
            inheritContext: "none",
            executionMode: "default",
          },
        ],
      });
      expect(dispatched.isError).not.toBe(true);
      allocatedId = /\b\d+-CliBaselineObservation\b/.exec(toolText(dispatched))?.[0];
      expect(allocatedId).toBeDefined();
      const settled = yield call("subagent", {
        action: "await",
        ids: [allocatedId!],
        timeout_ms: 120_000,
        heartbeat_ms: 0,
        verbosity: "full",
      });
      expect(settled.isError).not.toBe(true);
      expect(childYieldSent).toBe(true);
      const artifact = yield call("read", { path: `agent://${allocatedId!}:raw` });
      expect(artifact.isError).not.toBe(true);
      expect(toolText(artifact)).toMatch(/"observed"\s*:\s*true/);
      artifactObserved = true;
      permit = toolJson(yield call("request_review_submission", { payload: { kind: "initial" } }))
        .permit as ReviewQualityPermit;
      expect(snapshot!.runId).toBe(permit.runId);
      expect(permit.snapshotDigest).toBe(canonicalJsonSha256(JSON.parse(JSON.stringify(snapshot))));
      expect(permit.rootSessionId).toBeString();
      const unexpected = yield call("submit_review_result", { payload: { permit, result: { body: baselineBody } } });
      throw new Error(`Native root continued after final submission: ${toolText(unexpected)}`);
    }
    const scripts = new Map<string, { script: Script; pending?: string }>();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        try {
          expect(request.method).toBe("POST");
          expect(new URL(request.url).pathname).toBe("/v1/pi/stream");
          expect(request.headers.get("authorization")).toBe(`Bearer ${dummyKey}`);
          const wire: unknown = await request.json();
          expect(JSON.stringify(wire)).not.toContain(dummyKey);
          const parsed = parseRequest(wire, request.headers);
          expect(parsed.modelId).toBe(modelId);
          expect(parsed.stream).toBe(true);
          calls++;
          if (calls > 10) throw new Error("Unexpected extra inference beyond the ten-call native fixture");
          const context = parsed.context;
          const assignment = userText(context);
          const lane = context.tools?.some((tool) => tool.name === "submit_review_result")
            ? "root"
            : assignment.includes("QUALITY_CLI_NATIVE_CHILD=metadata")
              ? "child"
              : "unknown";
          expect(lane).not.toBe("unknown");
          const tools = (context.tools ?? []).map((tool) => tool.name);
          expect(tools.length).toBeGreaterThan(0);
          expect(tools.every((name) => allowedTools.has(name))).toBe(true);
          expect(tools).toContain("inspect_review_corpus");
          expect(tools).toContain("record_review_evidence");
          inventory.push({ lane, tools });
          if (lane === "root") {
            rootCalls++;
            if (!snapshot) {
              const line = assignment.split("\n").find((value) => value.startsWith('{"version":1,"runId":'));
              expect(line).toBeDefined();
              snapshot = JSON.parse(line!) as Record<string, unknown>;
              expect(snapshot).toMatchObject({
                repositoryId: corpus.repositoryId,
                headSha: head,
                baseSha: base,
                corpusDigest: corpus.manifestDigest,
                scope,
              });
              expect(assignment).toContain(renderBaselineNoPostPrompt(undefined, { submissionProtocol: true }).text);
            }
          } else {
            childCalls++;
            expect(tools).toContain("yield");
            expect(tools).not.toContain("submit_review_result");
            expect(tools).not.toContain("request_review_submission");
          }
          let current = scripts.get(lane);
          if (!current) {
            current = { script: lane === "root" ? rootScript() : childScript() };
            scripts.set(lane, current);
          }
          const previous =
            current.pending === undefined
              ? undefined
              : context.messages.find(
                  (message) => message.role === "toolResult" && message.toolCallId === current!.pending,
                );
          if (current.pending) expect(previous?.role).toBe("toolResult");
          const step = previous?.role === "toolResult" ? current.script.next(previous) : current.script.next();
          if (step.done) throw new Error("Fixture script ended without native completion");
          current.pending = `cli-${lane}-${calls}`;
          const message: AssistantMessage = {
            role: "assistant",
            api: "openai-responses",
            provider,
            model: modelId,
            content: [{ type: "toolCall", id: current.pending, name: step.value.name, arguments: step.value.args }],
            usage: {
              input: 10,
              output: 4,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 14,
              cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
            },
            stopReason: "toolUse",
            timestamp: Date.now(),
          };
          const events = new AssistantMessageEventStream();
          events.push({ type: "start", partial: message });
          events.push({ type: "done", reason: "toolUse", message });
          return new Response(encodeStream(events), {
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
          });
        } catch (error) {
          failure ??= error;
          return Response.json(
            { error: { type: "fixture_failure", message: "Deterministic local provider fixture failed" } },
            { status: 500 },
          );
        }
      },
    });
    const profile = {
      required_providers: [provider],
      model_mapping: {
        default: `${provider}/${modelId}`,
        executor: `${provider}/${modelId}`,
        architect: `${provider}/${modelId}`,
        planner: `${provider}/${modelId}`,
        critic: `${provider}/${modelId}`,
      },
    };
    const yaml = Bun.YAML.stringify({
      providers: {
        [provider]: {
          baseUrl: `http://127.0.0.1:${server.port}`,
          api: "openai-responses",
          apiKey: dummyKey,
          transport: "pi-native",
          models: [
            {
              id: modelId,
              name: "Deterministic local CLI fixture",
              api: "openai-responses",
              reasoning: false,
              input: ["text"],
              cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1_000_000,
              maxTokens: 32_768,
            },
          ],
        },
      },
      profiles: { [preset]: profile },
    });
    const modelsPath = join(config, "models.yml"),
      cachePath = join(config, "models.db");
    await writeFile(modelsPath, yaml, { mode: 0o600, flag: "wx" });
    await writeFile(cachePath, "original caller-owned cache sentinel\n", { mode: 0o600, flag: "wx" });
    const started = await invokeCli(runtime, home, [
      "run",
      "--state",
      state,
      "--corpus",
      corpus.manifestPath,
      "--models",
      modelsPath,
      "--preset",
      preset,
      "--mode",
      "baseline",
      "--pr",
      "7",
      "--scope",
      scope[0]!,
      "--scope",
      scope[1]!,
      "--allow-model-inference",
    ]);
    if (failure) throw failure;
    expect(started.stderr).not.toContain(dummyKey);
    expect(started.stdout).not.toContain(dummyKey);
    if (started.status !== 0) throw new Error(`Standalone fixture run failed: ${started.stderr}\n${started.stdout}`);
    const output = JSON.parse(started.stdout) as QualityTestReviewOutput & { receipt: CliReceipt };
    expect(output.run.status).toBe("SEALED_NO_POST");
    expect(output.result).not.toBeNull();
    expect(output.result!.body).toBe(baselineBody);
    expect(output.result!.final).toEqual({ body: baselineBody });
    expect(output.result!.bodyDigest).toBe(sha256Hex(baselineBody));
    expect(output.result!.displayedFindingIds).toEqual([]);
    expect(output.result!.sourceCandidateIds).toEqual([]);
    expect(calls).toBe(10);
    expect(rootCalls).toBe(6);
    expect(childCalls).toBe(4);
    expect(environmentObserved && childConfigObserved && artifactObserved && childYieldSent).toBe(true);
    expect(inventory.some((entry) => entry.lane === "child")).toBe(true);
    expect(output.run.deadlineMs - output.run.startedAt).toBe(hour);
    expect(output.run.purgeAfter! - output.run.terminalAt!).toBe(retention);
    expect(output.run.usage).toMatchObject({ inputTokens: calls * 10, outputTokens: calls * 4 });
    expect(output.run.usage!.costUsd!).toBeCloseTo(calls * 0.003);
    expect(output.run.snapshotDigest).toBe(canonicalJsonSha256(JSON.parse(JSON.stringify(output.run.snapshot))));
    expect(output.result!.nativeCompletion.nativeLineage.attempts).toHaveLength(1);
    const native = output.result!.nativeCompletion.nativeLineage.attempts[0]!;
    expect(native).toMatchObject({
      subagentId: allocatedId,
      status: "completed",
      settlement: "settled",
      explicitSchema: true,
      jobPromiseResolved: true,
      registryRemoved: true,
      disposeResolved: true,
      failures: [],
      evidenceSequences: [1],
    });
    expect(native.sessionId).not.toBe(output.run.root!.sessionId);
    expect(native.resourceRunIds.length).toBeGreaterThan(0);
    expect(output.result!.nativeCompletion.final.payload).toEqual({ permit, result: { body: baselineBody } });
    expect(output.receipt).toMatchObject({
      schemaVersion: 1,
      purpose: "parang-quality-no-post",
      runId: output.run.runId,
      preset,
      status: "SEALED_NO_POST",
      githubWrites: 0,
      deadlineDurationMs: hour,
      expiresAt: output.run.purgeAfter,
      modelConfigurationDigest: sha256Hex(yaml),
      profileDigest: canonicalJsonSha256({ profiles: { [preset]: profile } }),
      promptDigest: sha256Hex(renderBaselineNoPostPrompt(undefined, { submissionProtocol: true }).text),
      snapshotDigest: output.run.snapshotDigest,
      artifactDigest: output.result!.digest,
      bodyDigest: output.result!.bodyDigest,
      runtime: {
        runtimePath: runtime,
        sourcePath: sourceRoot,
        manifestDigest: sha256Hex(manifestBefore.toString("utf8")),
        outputTreeSha256: staged.outputTreeSha256,
      },
    });
    const receiptPath = join(state, "receipts", `${output.run.runId}.json`);
    const receiptBytes = await readFile(receiptPath);
    expect(JSON.parse(receiptBytes.toString("utf8"))).toEqual(output.receipt);
    expect((await lstat(receiptPath)).mode & 0o777).toBe(0o600);
    expect((await lstat(state)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(state, "receipts"))).mode & 0o777).toBe(0o700);
    expect((await lstat(join(state, "model-auth.db"))).mode & 0o777).toBe(0o600);
    const inspected = await invokeCli(runtime, home, ["inspect", "--state", state, "--run", output.run.runId]);
    expect(inspected.status).toBe(0);
    expect(inspected.stderr).toBe("");
    const retained = JSON.parse(inspected.stdout) as Inspection;
    expect(retained.run).toEqual(output.run);
    expect(retained.result).toEqual(output.result);
    expect(retained.receipt).toEqual(output.receipt);
    expect(retained.records.map((record) => record.kind)).toEqual(["evidence", "control", "final"]);
    expect(retained.records[0]!.payload).toEqual({ observations: [observed] });
    expect(retained.records[0]!.sha256).toBe(evidenceAck!.digest as string);
    expect(retained.records[0]!.agentId).toBe(native.agentId);
    expect(retained.records[0]!.sessionId).toBe(native.sessionId);
    expect(retained.records[0]!.taskDepth).toBe(1);
    expect(retained.attempts).toHaveLength(1);
    expect(retained.attempts[0]).toMatchObject({ permit, kind: "initial", state: "sealed", errors: [] });
    const database = new Database(join(state, "quality.sqlite"), { readonly: true, strict: true });
    try {
      const result = database
        .query<{ body: string; body_digest: string; final_json: string }, [string]>(
          "SELECT body, body_digest, final_json FROM review_quality_results WHERE run_id = ?",
        )
        .get(output.run.runId);
      expect(result).toEqual({
        body: baselineBody,
        body_digest: sha256Hex(baselineBody),
        final_json: JSON.stringify({ body: baselineBody }),
      });
      const records = database
        .query<{ payload_json: string; digest: string; agent_id: string }, [string]>(
          "SELECT payload_json, digest, agent_id FROM review_quality_records WHERE run_id = ? ORDER BY sequence",
        )
        .all(output.run.runId);
      expect(records).toHaveLength(3);
      expect(JSON.parse(records[0]!.payload_json)).toEqual({ observations: [observed] });
      expect(records[0]!.digest).toBe(evidenceAck!.digest as string);
      expect(JSON.parse(records[2]!.payload_json)).toEqual({ permit, result: { body: baselineBody } });
      for (const table of ["review_publication_intents", "action_reservations", "review_jobs", "outbox"])
        expect(database.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()!.count).toBe(0);
    } finally {
      database.close();
    }
    const purged = await invokeCli(runtime, home, ["purge", "--state", state]);
    expect(purged.status).toBe(0);
    expect(JSON.parse(purged.stdout)).toMatchObject({
      purgedRuns: 0,
      purgedReceipts: 0,
      purgedReports: 0,
      retentionDays: 30,
      githubWrites: 0,
    });
    expect(await readFile(receiptPath)).toEqual(receiptBytes);
    const afterPurge = await invokeCli(runtime, home, ["inspect", "--state", state, "--run", output.run.runId]);
    expect(afterPurge.status).toBe(0);
    expect(JSON.parse(afterPurge.stdout)).toEqual(retained);
    expect(calls).toBe(10); // inspect/purge do not resolve credentials or issue additional model calls.
    expect((await readdir(state)).some((name) => /^model-(?:host|environment)-/.test(name))).toBe(false);
    expect(await readFile(modelsPath, "utf8")).toBe(yaml);
    expect(await readFile(cachePath, "utf8")).toBe("original caller-owned cache sentinel\n");
    expect((await readdir(config)).sort()).toEqual(["models.db", "models.yml"]);
    expect(await readFile(corpus.manifestPath)).toEqual(corpusBefore);
    expect(await readFile(join(corpus.gitDirectory, "config"))).toEqual(corpusGitBefore);
    expect(await readFile(staged.manifestPath)).toEqual(manifestBefore);
    expect(git(source, ["status", "--porcelain=v1"])).toBe(repositoryBefore);
    expect(git(source, ["rev-parse", "HEAD"])).toBe(head);
    for (const [path, digest] of sourceBefore)
      expect(sha256Hex(await readFile(join(sourceRoot, path), "utf8"))).toBe(digest);
    const receiptExport = process.env.PARANG_QUALITY_TEST_RECEIPT_OUTPUT;
    if (receiptExport)
      await writeFile(
        receiptExport,
        `${JSON.stringify({ receipt: output.receipt, recordKinds: retained.records.map((record) => record.kind) }, null, 2)}\n`,
        { flag: "wx", mode: 0o600 },
      );
  } finally {
    try {
      await server?.stop(true);
    } finally {
      try {
        if (runtime) await removeOwnedFixture(runtime);
      } finally {
        await removeOwnedFixture(fixture);
      }
    }
  }
}, 600_000);
