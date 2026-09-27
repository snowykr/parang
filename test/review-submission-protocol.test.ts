import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Context, Model } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import type { ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import { runConfinedGjcAnalysis } from "../src/runtime/gjc-review-session.js";
import { startReviewModelGateway } from "../src/runtime/review-model-transport.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const model: Model = {
  id: "submission-fixture",
  name: "Native submission fixture",
  provider: "submission",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:1/unreachable",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8_192,
};
const finalPayloadSchema = {
  type: "object",
  properties: {
    permit: { type: "object", additionalProperties: true },
    result: {
      type: "object",
      properties: { body: { type: "string" } },
      required: ["body"],
      additionalProperties: false,
    },
  },
  required: ["permit", "result"],
  additionalProperties: false,
};
type Scenario =
  | "initial"
  | "format_repair"
  | "repair_exhausted"
  | "native_revision"
  | "stale_permit"
  | "missing_decision"
  | "invalid_decision"
  | "oversized_receipt"
  | "abort_pending"
  | "native_schema_repair"
  | "native_schema_accept"
  | "native_schema_metadata"
  | "missing_payload";
type Step = "initial" | "format_repair" | "native_revision" | "submit" | "stale_submit" | "spawn" | "await";
type Stored = { sequence: number; body: string; decision: string | null };
type Permit = { id: string; runId: string; rootSessionId: string; kind: string; basis: number; repairCount: number };
const tool = (id: string, name: string, args: Record<string, unknown>): AssistantMessage["content"] => [
  { type: "toolCall", id, name, arguments: args },
];
async function command(args: string[], cwd: string, home: string): Promise<void> {
  const child = Bun.spawn(args, {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      GJC_CODING_AGENT_DIR: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, "transpiler"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`Local submission fixture command failed (${code}): ${out}\n${err}`);
}

// Only the provider is scripted. The host owns a real, unmounted SQLite journal;
// permits come from native tool results, never from provider-side authority flags.
async function runScenario(scenario: Scenario): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "parang-submission-"));
  const corpus = join(directory, "corpus"),
    state = join(directory, "state"),
    modelDir = join(directory, "model"),
    bundle = join(directory, "plugin");
  const db = new Database(join(directory, "host.sqlite"));
  db.exec(
    "PRAGMA synchronous=FULL; CREATE TABLE records (sequence INTEGER PRIMARY KEY, body TEXT NOT NULL, decision TEXT); CREATE TABLE permits (sequence INTEGER PRIMARY KEY, body TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0); CREATE TABLE host_state (id INTEGER PRIMARY KEY, repairs INTEGER NOT NULL, basis INTEGER NOT NULL); INSERT INTO host_state VALUES (1, 0, 0)",
  );
  const rows = () => db.query<Stored, []>("SELECT sequence, body, decision FROM records ORDER BY sequence").all();
  const records = () => rows().map((row) => JSON.parse(row.body) as ReviewAnalysisRecord);
  const hostState = () =>
    db.query<{ repairs: number; basis: number }, []>("SELECT repairs, basis FROM host_state WHERE id = 1").get()!;
  const strictFinal = [
    "native_schema_repair",
    "native_schema_accept",
    "native_schema_metadata",
    "missing_payload",
  ].includes(scenario);
  const receipt = (context: Context, name: string, first = false): Record<string, unknown> => {
    const messages = context.messages.filter((message) => message.role === "toolResult" && message.toolName === name);
    const message = first ? messages[0] : messages.at(-1);
    if (!message || message.role !== "toolResult" || message.isError)
      throw new Error(`Missing native receipt for ${name}`);
    const value: unknown = JSON.parse(
      message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n"),
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Non-object native receipt");
    const row = rows().find((row) => (JSON.parse(row.body) as ReviewAnalysisRecord).toolCallId === message.toolCallId);
    if (!row || row.decision === null) throw new Error("Native receipt preceded its durable host decision");
    expect(value).toEqual(JSON.parse(row.decision));
    return value as Record<string, unknown>;
  };
  const steps: Step[] = ["initial", "submit"];
  if (
    ["format_repair", "repair_exhausted", "native_revision", "stale_permit", "native_schema_repair"].includes(scenario)
  )
    steps.push("format_repair", scenario === "stale_permit" ? "stale_submit" : "submit");
  // A native schema-error result may reach the next model turn before its host
  // ACK. The next tool must drain that ACK; neither failure may issue a permit.
  if (scenario === "native_schema_accept" || scenario === "missing_payload") steps.push("format_repair");
  if (scenario === "repair_exhausted") steps.push("format_repair", "submit", "format_repair");
  if (scenario === "native_revision") steps.push("spawn", "await", "native_revision", "submit");
  let gateway: Awaited<ReturnType<typeof startReviewModelGateway>> | undefined;
  let rootCalls = 0,
    childCalls = 0;
  let releasePending: (() => void) | undefined;
  const controller = new AbortController();
  const inventories: Array<{ child: boolean; tools: string[] }> = [];
  try {
    for (const path of [corpus, state, modelDir, bundle]) await mkdir(path, { mode: 0o700 });
    await command(["/usr/bin/git", "init", "--quiet", "--initial-branch=fixture"], corpus, state);
    await writeFile(join(corpus, "fixture.txt"), "Trusted static evidence for a native revision.\n");
    await command(["/usr/bin/git", "add", "fixture.txt"], corpus, state);
    await command(
      [
        "/usr/bin/git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "Fixture",
      ],
      corpus,
      state,
    );
    await mkdir(join(corpus, ".gjc", "agents"), { recursive: true });
    await writeFile(
      join(corpus, ".gjc", "agents", "executor.md"),
      [
        "---",
        "name: executor",
        "description: Trusted native submission reviewer",
        "tools: [read, search, find, task, subagent, irc, yield]",
        "spawns: executor",
        "---",
        "SUBMISSION_CHILD: Read the fixture, record new evidence, then yield the host receipt.",
      ].join("\n"),
    );
    await writeFile(
      join(bundle, "evidence.ts"),
      `import {createReviewEvidenceTool} from "/runtime/app/src/runtime/review-analysis-process.ts";\nexport default createReviewEvidenceTool;\n`,
    );
    await writeFile(
      join(bundle, "gajae-plugin.json"),
      JSON.stringify({
        name: "parang-submission-evidence",
        version: "1.0.0",
        kind: "gajae-code-plugin",
        tools: [
          {
            name: "record_review_evidence",
            path: "evidence.ts",
            schema: {
              type: "object",
              properties: { payload: { type: "object", additionalProperties: true } },
              required: ["payload"],
              additionalProperties: false,
            },
          },
        ],
      }),
    );
    await command(
      [process.execPath, join(root, "node_modules/.bin/gjc"), "plugin", "install", bundle, "--project", "--json"],
      corpus,
      state,
    );
    await mkdir(join(state, "agent"));
    await mkdir(join(state, "sessions"));
    gateway = await startReviewModelGateway({
      socketPath: join(modelDir, "gateway.sock"),
      allowedModelIds: [model.id],
      invoke: (_modelId, context) => {
        const child = context.systemPrompt?.some((block) => block.includes("SUBMISSION_CHILD")) === true;
        inventories.push({ child, tools: (context.tools ?? []).map((entry) => entry.name) });
        let content: AssistantMessage["content"];
        if (child) {
          const step = childCalls++;
          if (step === 0) content = tool("read-fixture", "read", { path: join(corpus, "fixture.txt") });
          else if (step === 1) {
            const read = context.messages.find(
              (message) => message.role === "toolResult" && message.toolName === "read",
            );
            expect(JSON.stringify(read)).toContain("Trusted static evidence for a native revision.");
            content = tool("new-evidence", "record_review_evidence", {
              payload: { inspected: "fixture.txt", evidence: "Trusted static evidence for a native revision." },
            });
          } else if (step === 2) {
            const ack = receipt(context, "record_review_evidence");
            expect(ack).toEqual({ id: "evidence-5", digest: records()[4]!.sha256 });
            content = tool("child-yield", "yield", { result: { data: ack } });
          } else throw new Error("Unexpected native child continuation");
        } else {
          const index = rootCalls++,
            step = steps[index];
          if (!step) throw new Error("Unexpected model continuation after final decision");
          if (step === "initial" || step === "format_repair" || step === "native_revision" || step === "spawn") {
            if (step !== "initial" && strictFinal) {
              const rejected = context.messages.find(
                (message) => message.role === "toolResult" && message.toolCallId === "root-1",
              );
              expect(rejected).toMatchObject({ role: "toolResult", toolName: "submit_review_result", isError: true });
              if (!rejected || rejected.role !== "toolResult") throw new Error("Missing native schema rejection");
              const error = rejected.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n");
              if (scenario === "missing_payload") expect(error).toContain("payload");
              else expect(error).toContain("host-bound schema before coercion");
            } else if (step !== "initial")
              expect(receipt(context, "submit_review_result")).toEqual({
                status: "revision_required",
                errors: ["fixture validation rejected this attempt"],
              });
            content =
              step === "spawn"
                ? tool(`root-${index}`, "task", {
                    agent: "executor",
                    schema: '{"properties":{"id":{"type":"string"},"digest":{"type":"string"}}}',
                    context: "Trusted same-bootstrap revision fixture.",
                    tasks: [
                      {
                        id: "NewEvidence",
                        description: "Native evidence revision",
                        assignment:
                          "SUBMISSION_CHILD: Inspect fixture.txt, record evidence, then yield the actual host receipt.",
                        inheritContext: "none",
                        executionMode: "default",
                      },
                    ],
                  })
                : tool(`root-${index}`, "request_review_submission", { payload: { kind: step } });
          } else if (step === "await")
            content = tool(`root-${index}`, "subagent", { action: "await", timeout_ms: 180_000, heartbeat_ms: 0 });
          else {
            const permit = receipt(context, "request_review_submission", step === "stale_submit").permit as Permit;
            expect(permit.id).toMatch(/^permit-\d+$/);
            const payload = strictFinal
              ? {
                  permit,
                  result: { body: "Native schema fixture result." },
                  ...(index === 1 && ["native_schema_repair", "native_schema_accept"].includes(scenario)
                    ? { extraUnknown: "preserve this raw rejected field" }
                    : {}),
                }
              : { permit, result: { basis: permit.basis, format: permit.kind } };
            content = tool(
              `root-${index}`,
              "submit_review_result",
              scenario === "missing_payload"
                ? payload
                : scenario === "native_schema_metadata"
                  ? { payload, _i: "bounded-native-tool-metadata" }
                  : { payload },
            );
          }
        }
        const message: AssistantMessage = {
          role: "assistant",
          content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: 1,
        };
        const stream = new AssistantMessageEventStream();
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "toolUse", message });
        return stream;
      },
    });
    const analysis = runConfinedGjcAnalysis({
      corpusPath: corpus,
      statePath: state,
      modelSocketDirectory: modelDir,
      signal: controller.signal,
      bootstrap: {
        runId: `native-submission-${scenario}`,
        submissionProtocol: true,
        ...(strictFinal ? { finalPayloadSchema } : {}),
        models: [
          {
            provider: model.provider,
            model: {
              id: model.id,
              name: model.name,
              api: model.api,
              reasoning: model.reasoning,
              input: model.input,
              cost: model.cost,
              contextWindow: model.contextWindow,
              maxTokens: model.maxTokens,
            },
          },
        ],
        defaultModel: { provider: model.provider, id: model.id },
        prompt: "Run the trusted local submission fixture.",
        systemPrompt: [
          "Coordinate static native review and obtain host submission decisions; never publish or execute repository code.",
        ],
        deadlineMs: Date.now() + 45_000,
      },
      async onRecord(record) {
        // Commit the original record before deciding or throwing. Failed runs
        // retain their attempted finals and denied controls in the host journal.
        db.transaction(() =>
          db.query("INSERT INTO records (sequence, body) VALUES (?, ?)").run(record.sequence, JSON.stringify(record)),
        )();
        expect(records().at(-1)).toEqual(record);
        let response: unknown;
        const current = hostState();
        if (record.kind === "evidence") {
          expect(record.taskDepth).toBe(1);
          db.query("UPDATE host_state SET basis = basis + 1 WHERE id = 1").run();
          response = { id: `evidence-${record.sequence}`, digest: record.sha256 };
        } else {
          expect(record.taskDepth).toBe(0);
          expect(record.nativeLineage).toMatchObject({ rootSessionId: record.sessionId, rootAgentId: record.agentId });
          for (const attempt of record.nativeLineage!.attempts)
            expect(attempt).toMatchObject({
              status: "completed",
              jobPromiseResolved: true,
              registryRemoved: true,
              disposeResolved: true,
              settlement: "settled",
            });
          const latest = db
            .query<{ body: string; used: number }, []>("SELECT body, used FROM permits ORDER BY sequence DESC LIMIT 1")
            .get();
          if (record.kind === "control") {
            const kind = (record.payload as { kind: string }).kind;
            if (kind === "initial") expect(latest).toBeNull();
            else {
              const previous = rows()
                .slice(0, -1)
                .reverse()
                .find((row) => (JSON.parse(row.body) as ReviewAnalysisRecord).kind === "final");
              expect(JSON.parse(previous!.decision!).status).toBe("revision_required");
            }
            if (kind === "format_repair" && current.repairs >= 2) throw new Error("Host repair budget exhausted");
            if (kind === "native_revision") {
              expect(current.basis).toBeGreaterThan((JSON.parse(latest!.body) as Permit).basis);
              expect(record.nativeLineage!.attempts).toHaveLength(1);
              expect(record.nativeLineage!.attempts[0]!.evidenceSequences).toEqual([5]);
            }
            const permit: Permit = {
              id: `permit-${record.sequence}`,
              runId: record.runId,
              rootSessionId: record.sessionId,
              kind,
              basis: current.basis,
              repairCount: current.repairs + Number(kind === "format_repair"),
            };
            db.transaction(() => {
              db.query("UPDATE host_state SET repairs = ? WHERE id = 1").run(permit.repairCount);
              db.query("INSERT INTO permits (sequence, body) VALUES (?, ?)").run(
                record.sequence,
                JSON.stringify(permit),
              );
            })();
            response = scenario === "oversized_receipt" ? { permit, padding: "x".repeat(1_048_576) } : { permit };
          } else {
            const payload = record.payload as { permit: Permit; result?: unknown; extraUnknown?: unknown };
            if (strictFinal) {
              expect(payload.result).toEqual({ body: "Native schema fixture result." });
              expect(payload.extraUnknown).toBe(
                ["native_schema_repair", "native_schema_accept"].includes(scenario) && record.sequence === 2
                  ? "preserve this raw rejected field"
                  : undefined,
              );
            }
            if (
              !latest ||
              latest.used ||
              JSON.stringify(payload.permit) !== latest.body ||
              payload.permit.basis !== current.basis ||
              payload.permit.rootSessionId !== record.sessionId
            )
              throw new Error("Host rejected stale submission permit");
            db.query("UPDATE permits SET used = 1 WHERE body = ?").run(latest.body);
            if (scenario === "abort_pending")
              return new Promise<void>((resolve) => {
                releasePending = resolve;
                queueMicrotask(() => controller.abort());
              });
            if (scenario === "missing_decision") return undefined;
            if (scenario === "invalid_decision") response = { status: { accepted: true } };
            else {
              const accepted =
                scenario === "initial" ||
                scenario === "native_schema_accept" ||
                scenario === "native_schema_metadata" ||
                (["format_repair", "native_schema_repair"].includes(scenario) &&
                  payload.permit.kind === "format_repair") ||
                (scenario === "native_revision" && payload.permit.kind === "native_revision");
              response = accepted
                ? { status: "accepted" }
                : { status: "revision_required", errors: ["fixture validation rejected this attempt"] };
            }
          }
        }
        db.query("UPDATE records SET decision = ? WHERE sequence = ?").run(JSON.stringify(response), record.sequence);
        return response;
      },
    });
    const failures: Partial<Record<Scenario, string>> = {
      repair_exhausted: "Host repair budget exhausted",
      stale_permit: "Host rejected stale submission permit",
      missing_decision: "Host final decision is invalid",
      invalid_decision: "Host final decision is invalid",
      oversized_receipt: "Host record acknowledgement is oversized",
      abort_pending: "Analysis aborted",
      native_schema_accept: "Host accepted a native schema-rejected submission",
      missing_payload: "Invalid review record arguments",
    };
    const failure = failures[scenario];
    if (failure) {
      await expect(analysis).rejects.toThrow(failure);
      expect(
        rows().filter(
          (row) => row.decision !== null && (JSON.parse(row.decision) as { status?: unknown }).status === "accepted",
        ),
      ).toHaveLength(scenario === "native_schema_accept" ? 1 : 0);
      if (scenario === "oversized_receipt")
        expect(Buffer.byteLength(rows().at(-1)!.decision!)).toBeGreaterThan(1_048_576);
      else if (scenario === "native_schema_accept")
        expect(JSON.parse(rows().at(-1)!.decision!)).toEqual({ status: "accepted" });
      else if (scenario === "missing_payload") expect(JSON.parse(rows()[0]!.decision!).permit.id).toBe("permit-1");
      else
        expect(rows().at(-1)!.decision).toBe(
          scenario === "invalid_decision" ? JSON.stringify({ status: { accepted: true } }) : null,
        );
    } else {
      // This shared launcher returns only after native root ledger settlement,
      // session disposal, bound accepted-final validation and natural exit.
      const completion = await analysis;
      expect(completion.recordCount).toBe(records().length);
      expect(completion.final).toEqual(records().at(-1)!);
      expect(completion.final.kind).toBe("final");
      expect(JSON.parse(rows().at(-1)!.decision!)).toEqual({ status: "accepted" });
      expect(completion.sessionIds).toHaveLength(scenario === "native_revision" ? 2 : 1);
      expect(completion.nativeLineage).toEqual(completion.final.nativeLineage!);
      expect(completion.nativeLineage.attempts).toHaveLength(scenario === "native_revision" ? 1 : 0);
      if (scenario === "native_schema_repair") {
        expect(completion.final.toolCallId).toBe("root-3");
        expect(completion.final.payload).toEqual({
          permit: {
            ...(records()[1]!.payload as { permit: Permit }).permit,
            id: "permit-3",
            kind: "format_repair",
            repairCount: 1,
          },
          result: { body: "Native schema fixture result." },
        });
      }
      if (scenario === "native_schema_metadata") {
        expect(completion.final.toolCallId).toBe("root-1");
        expect(completion.final.payload).toMatchObject({ result: { body: "Native schema fixture result." } });
        expect(completion.final.payload).not.toHaveProperty("_i");
      }
      if (scenario === "native_revision") {
        const attempt = completion.nativeLineage.attempts[0]!;
        expect(attempt).toMatchObject({
          ownerId: completion.nativeLineage.rootAgentId,
          ownerSessionId: completion.nativeLineage.rootSessionId,
          explicitSchema: true,
          status: "completed",
          failures: [],
          evidenceSequences: [5],
          jobPromiseResolved: true,
          registryRemoved: true,
          disposeResolved: true,
          settlement: "settled",
        });
        expect(attempt.resourceRunIds.length).toBeGreaterThan(0);
        expect(attempt.cleanupOrder).toBeGreaterThan(attempt.dispatchOrder);
        expect(attempt.sessionId).toBe(records()[4]!.sessionId);
        expect(attempt.sessionId).not.toBe(completion.final.sessionId);
        expect(attempt.agentId).toBe(records()[4]!.agentId);
        expect((completion.final.payload as { permit: Permit }).permit).toMatchObject({
          kind: "native_revision",
          basis: 1,
          repairCount: 1,
        });
      }
    }
    const expectedKinds: ReviewAnalysisRecord["kind"][] =
      scenario === "native_revision"
        ? ["control", "final", "control", "final", "evidence", "control", "final"]
        : scenario === "repair_exhausted"
          ? ["control", "final", "control", "final", "control", "final", "control"]
          : ["format_repair", "stale_permit", "native_schema_repair"].includes(scenario)
            ? ["control", "final", "control", "final"]
            : ["oversized_receipt", "missing_payload"].includes(scenario)
              ? ["control"]
              : ["control", "final"];
    expect(records().map((record) => record.kind)).toEqual(expectedKinds);
    expect(records().map((record) => record.sequence)).toEqual(expectedKinds.map((_, index) => index + 1));
    const rootRecords = records().filter((record) => record.kind !== "evidence");
    expect(new Set(rootRecords.map((record) => record.sessionId)).size).toBe(1);
    expect(rootRecords[0]!.nativeLineage!.attempts).toEqual([]);
    if (!["oversized_receipt", "missing_payload"].includes(scenario))
      expect(rootRecords[1]!.nativeLineage!.attempts).toEqual([]);
    if (["native_schema_repair", "native_schema_accept"].includes(scenario)) {
      const firstPermit = db.query<{ body: string }, []>("SELECT body FROM permits ORDER BY sequence LIMIT 1").get()!;
      expect(records()[1]!.payload).toEqual({
        permit: JSON.parse(firstPermit.body),
        result: { body: "Native schema fixture result." },
        extraUnknown: "preserve this raw rejected field",
      });
      expect(records()[1]!.toolCallId).toBe("root-1");
    }
    const rejected = rows().filter(
      (row) =>
        row.decision !== null && (JSON.parse(row.decision) as { status?: unknown }).status === "revision_required",
    );
    expect(rejected).toHaveLength(
      scenario === "repair_exhausted"
        ? 3
        : scenario === "native_revision"
          ? 2
          : ["format_repair", "stale_permit", "native_schema_repair"].includes(scenario)
            ? 1
            : 0,
    );
    expect(hostState().repairs).toBe(
      scenario === "repair_exhausted"
        ? 2
        : ["format_repair", "native_revision", "stale_permit", "native_schema_repair"].includes(scenario)
          ? 1
          : 0,
    );
    expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM permits").get()!.count).toBe(
      scenario === "repair_exhausted" || scenario === "native_revision"
        ? 3
        : ["format_repair", "stale_permit", "native_schema_repair"].includes(scenario)
          ? 2
          : 1,
    );
    const issued = db.query<{ used: number }, []>("SELECT used FROM permits ORDER BY sequence").all();
    expect(issued.map((permit) => permit.used)).toEqual(
      scenario === "stale_permit"
        ? [1, 0]
        : ["oversized_receipt", "missing_payload"].includes(scenario)
          ? [0]
          : issued.map(() => 1),
    );
    if (scenario === "native_schema_accept" || scenario === "missing_payload") {
      expect(rootCalls).toBeGreaterThanOrEqual(2);
      expect(rootCalls).toBeLessThanOrEqual(3);
    } else expect(rootCalls).toBe(scenario === "oversized_receipt" ? 1 : steps.length);
    expect(childCalls).toBe(scenario === "native_revision" ? 3 : 0);
    for (const inventory of inventories) {
      expect(inventory.tools.includes("request_review_submission")).toBe(!inventory.child);
      expect(inventory.tools.includes("submit_review_result")).toBe(!inventory.child);
      expect(
        inventory.tools.every((name) =>
          [
            "read",
            "search",
            "find",
            "task",
            "subagent",
            "irc",
            "yield",
            "record_review_evidence",
            "request_review_submission",
            "submit_review_result",
          ].includes(name),
        ),
      ).toBe(true);
    }
  } finally {
    releasePending?.();
    await gateway?.stop();
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

for (const scenario of [
  "initial",
  "format_repair",
  "repair_exhausted",
  "native_revision",
  "stale_permit",
  "native_schema_repair",
  "native_schema_accept",
  "native_schema_metadata",
  "missing_payload",
] as const)
  test(`confined native submission ${scenario}`, () => runScenario(scenario), 75_000);

test("confined native submission rejects invalid host receipts and aborts while final ACK is pending", async () => {
  for (const scenario of ["missing_decision", "invalid_decision", "oversized_receipt", "abort_pending"] as const)
    await runScenario(scenario);
}, 300_000);
