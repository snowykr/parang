import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Context, ToolResultMessage } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import type { CustomToolContext } from "@gajae-code/coding-agent";
import { z } from "zod/v4";
import { canonicalizeJson, type JsonValue } from "../src/contracts/canonical.js";
import {
  createFrozenReviewCorpus,
  type FrozenReviewCorpusManifest,
  type FrozenReviewInspection,
  type FrozenReviewInspectionResult,
  FrozenReviewInspectionUsageError,
  withFrozenReviewCorpusInspection,
} from "../src/review/frozen-corpus.js";
import { createFrozenCorpusInspectionTool, type FrozenCorpusToolResult } from "../src/review/frozen-corpus-tool.js";
import { readBaselineNoPostBody, renderBaselineNoPostPrompt } from "../src/review/quality-evaluation.js";
import { runConfinedGjcAnalysis } from "../src/runtime/gjc-review-session.js";
import type { ReviewAnalysisModel, ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import { type ReviewModelGatewayHandle, startReviewModelGateway } from "../src/runtime/review-model-transport.js";

const project = resolve(fileURLToPath(new URL("..", import.meta.url)));
const pageBytes = 4_096;
const historyArgs = [
  "log",
  "--topo-order",
  "--format=raw",
  "--encoding=none",
  "--no-decorate",
  "--no-notes",
  "--no-show-signature",
  "--no-color",
];
const diffArgs = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-renames",
  "--binary",
  "--full-index",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--submodule=short",
  "--ignore-submodules=none",
  "--diff-algorithm=myers",
  "--no-indent-heuristic",
  "--no-relative",
  "--unified=3",
];

function git(cwd: string, args: readonly string[], input?: Buffer): Buffer {
  const child = spawnSync(
    "/usr/bin/git",
    ["--no-pager", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    {
      cwd,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/dev/null",
        XDG_CONFIG_HOME: "/dev/null",
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Static fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Static fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
      ...(input === undefined ? {} : { input }),
      shell: false,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`Local fixture Git failed: ${child.stderr.toString("utf8")}`);
  return child.stdout;
}

function oid(cwd: string, revision: string): string {
  return git(cwd, ["rev-parse", revision]).toString("ascii").trim();
}

function digest(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function cleanup(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    await chmod(path, 0o700);
    for (const name of await readdir(path)) await cleanup(join(path, name));
  }
  await rm(path, { recursive: true, force: true });
}

interface Fixture {
  root: string;
  source: string;
  manifest: FrozenReviewCorpusManifest;
  future: string;
  futureBlob: string;
  ancestor: string;
  binary: Buffer;
  binaryOid: string;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "parang-corpus-native-"));
  try {
    const source = join(root, "source");
    const destination = join(root, "corpora");
    await mkdir(source, { mode: 0o700 });
    await mkdir(destination, { mode: 0o700 });
    git(source, ["init", "--quiet", "--template=", "--object-format=sha1", "--initial-branch=base"]);
    await mkdir(join(source, "src"));
    await writeFile(join(source, "src", "producer.ts"), "export const value = () => 1;\n");
    const consumer = `import { value } from './producer';\n// ${"static context ".repeat(5_000)}\nexport const consume = () => value().toFixed(0);\n`;
    await writeFile(join(source, "src", "consumer.ts"), consumer);
    const binary = Buffer.concat([
      Buffer.from("A".repeat(pageBytes - 1)),
      Buffer.from("가\n"),
      Buffer.from([0xff, 0x00, 0xfe]),
    ]);
    await writeFile(join(source, "bytes.bin"), binary);
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "older required ancestor"]);
    const ancestor = oid(source, "HEAD");
    await writeFile(join(source, "base-context.txt"), "shared base context\n");
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "allowed base"]);
    const base = oid(source, "HEAD");
    git(source, ["checkout", "--quiet", "-b", "head"]);
    await writeFile(join(source, "src", "producer.ts"), "export const value = () => null;\n");
    await writeFile(
      join(source, "src", "consumer.ts"),
      `${consumer}// unchanged call contract still requires a number\n`,
    );
    git(source, ["commit", "--quiet", "-am", "allowed head"]);
    const head = oid(source, "HEAD");
    git(source, ["checkout", "--quiet", "-b", "future-fix"]);
    await writeFile(join(source, "src", "producer.ts"), "export const value = () => 2; // forbidden future fix\n");
    git(source, ["commit", "--quiet", "-am", "future fix excluded"]);
    const future = oid(source, "HEAD");
    const futureBlob = oid(source, "HEAD:src/producer.ts");
    const manifest = await createFrozenReviewCorpus({
      sourceRepository: source,
      destinationDirectory: destination,
      repositoryId: "fixture/static-access",
      headSha: head,
      baseSha: base,
      mergeBaseSha: base,
      ci: {
        head,
        checks: [
          {
            name: "typecheck",
            headSha: head,
            status: "completed",
            conclusion: "failure",
            output: "Host-frozen observation, not executed in review.",
          },
        ],
      },
      forbiddenCommitIds: [future, futureBlob],
    });
    return {
      root,
      source,
      manifest,
      future,
      futureBlob,
      ancestor,
      binary,
      binaryOid: oid(source, `${head}:bytes.bin`),
    };
  } catch (error) {
    await cleanup(root);
    throw error;
  }
}

function metadataBytes(manifest: FrozenReviewCorpusManifest): Buffer {
  return Buffer.from(
    canonicalizeJson({
      version: manifest.version,
      repositoryId: manifest.repositoryId,
      headSha: manifest.headSha,
      baseSha: manifest.baseSha,
      mergeBaseSha: manifest.mergeBaseSha,
      staticCI: manifest.staticCI as unknown as JsonValue,
      objectCount: manifest.objectIds.length,
      manifestDigest: manifest.manifestDigest,
    }),
  );
}

const unusedContext = {} as CustomToolContext;

test("native inspection factory has a closed host-bound schema, validated paged metadata and lossless binary/UTF-8 output", async () => {
  const f = await fixture();
  try {
    const tool = createFrozenCorpusInspectionTool(f.manifest);
    const providerSchema = z.toJSONSchema(tool.parameters) as unknown as {
      oneOf?: unknown;
      properties: { op: { enum: string[] } };
    };
    expect(providerSchema.oneOf).toBeUndefined();
    expect(providerSchema.properties.op.enum).toEqual(["metadata", "tree", "blob", "history", "diff"]);
    expect(
      tool.parameters.safeParse({
        op: "metadata",
        sha: null,
        baseSha: null,
        headSha: null,
        recursive: null,
        offset: 0,
        limit: 16_384,
      }).success,
    ).toBeTrue();
    const strictMetadata = await tool.execute(
      "strict-metadata",
      { op: "metadata", sha: null, baseSha: null, headSha: null, recursive: null, offset: 0, limit: 16_384 },
      undefined,
      unusedContext,
    );
    expect(Buffer.from(strictMetadata.details!.data, "base64")).toEqual(Buffer.from(metadataBytes(f.manifest)));
    const response = await tool.execute("metadata", { op: "metadata" }, undefined, unusedContext);
    const metadata = response.details;
    if (!metadata) throw new Error("Inspection result omitted details");
    expect(Buffer.from(metadata.data, "base64")).toEqual(Buffer.from(metadataBytes(f.manifest)));
    expect(metadata.digest).toBe(digest(metadataBytes(f.manifest)));
    expect(metadata.text).toBe(metadataBytes(f.manifest).toString("utf8"));
    expect(JSON.stringify(response)).not.toContain(f.manifest.gitDirectory);
    expect(JSON.stringify(response)).not.toContain(f.manifest.manifestPath);
    for (const invalid of [
      { op: "metadata", manifestPath: f.manifest.manifestPath },
      { op: "metadata", headSha: f.future },
      { op: "blob", sha: "--batch" },
      { op: "history", sha: `${f.manifest.headSha}^` },
      { op: "diff", baseSha: f.manifest.baseSha, headSha: f.manifest.headSha, args: ["--ext-diff"] },
      { op: "exec", command: "git status" },
      { op: "tree", sha: f.manifest.headSha, path: "/etc/passwd" },
      { op: "metadata", sha: f.manifest.headSha },
      { op: "diff", baseSha: f.manifest.baseSha },
      { op: "blob", sha: f.binaryOid, recursive: true },
      { op: "metadata", limit: 16_385 },
      { op: "metadata", limit: 65_537 },
    ])
      expect(tool.parameters.safeParse(invalid).success).toBeFalse();
    expect(tool.parameters.safeParse({ op: "blob", sha: f.binaryOid, limit: 16_384 }).success).toBeTrue();
    const defaultBlob = await tool.execute(
      "bounded-default",
      { op: "blob", sha: f.binaryOid },
      undefined,
      unusedContext,
    );
    expect(defaultBlob.details?.page.limit).toBe(16_384);
    expect(defaultBlob.details?.page.nextOffset).toBeNull();
    expect(Buffer.from(defaultBlob.details!.data, "base64")).toEqual(Buffer.from(f.binary));
    const chunks: Buffer[] = [];
    for (const offset of [0, pageBytes]) {
      const result = await tool.execute(
        "binary",
        { op: "blob", sha: f.binaryOid, offset, limit: pageBytes },
        undefined,
        unusedContext,
      );
      if (!result.details) throw new Error("Inspection result omitted details");
      expect(result.details.text).toBeUndefined();
      expect(result.details.digest).toBe(digest(f.binary));
      chunks.push(Buffer.from(result.details.data, "base64"));
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.details) }]);
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(f.binary));
    const metaChunks: Buffer[] = [];
    for (let offset = 0; ; ) {
      const result = await tool.execute(
        "metadata-page",
        { op: "metadata", offset, limit: 79 },
        undefined,
        unusedContext,
      );
      if (!result.details) throw new Error("Inspection result omitted details");
      metaChunks.push(Buffer.from(result.details.data, "base64"));
      if (result.details.page.nextOffset === null) break;
      offset = result.details.page.nextOffset;
    }
    expect(Buffer.concat(metaChunks)).toEqual(Buffer.from(metadataBytes(f.manifest)));
    await expect(
      tool.execute("forbidden", { op: "blob", sha: f.futureBlob }, undefined, unusedContext),
    ).rejects.toThrow("outside");
    await chmod(f.manifest.manifestPath, 0o600);
    await writeFile(f.manifest.manifestPath, JSON.stringify({ ...f.manifest, repositoryId: "changed" }));
    await expect(tool.execute("changed", { op: "metadata" }, undefined, unusedContext)).rejects.toThrow("digest");
  } finally {
    await cleanup(f.root);
  }
}, 60_000);

interface InspectionCase {
  label: string;
  request: FrozenReviewInspection;
  bytes: Buffer;
  format: FrozenReviewInspectionResult["format"];
}
interface Observation {
  label: string;
  digest: string;
  totalBytes: number;
}

function result(context: Context, id: string): ToolResultMessage {
  for (let index = context.messages.length - 1; index >= 0; index--) {
    const message = context.messages[index];
    if (message?.role === "toolResult" && message.toolCallId === id) return message;
  }
  throw new Error(`Missing native tool result ${id}`);
}

function text(result: ToolResultMessage): string {
  return result.content
    .map((item) => {
      if (item.type !== "text") throw new Error("Unexpected image in static inspection result");
      return item.text;
    })
    .join("");
}

/** Response script consumes actual native tool results; it cannot advance by inventing inspection receipts. */
function inspections(cases: readonly InspectionCase[], manifest: FrozenReviewCorpusManifest, prefix: string) {
  let index = 0;
  let offset = 0;
  let pending: string | undefined;
  let chunks: Buffer[] = [];
  const observed: Observation[] = [];
  const results: ToolResultMessage[] = [];
  const next = (context: Context): AssistantMessage["content"] | undefined => {
    if (pending !== undefined) {
      const item = cases[index];
      if (!item) throw new Error("Inspection case disappeared");
      const message = result(context, pending);
      expect(message.isError).toBeFalse();
      const response = JSON.parse(text(message)) as FrozenCorpusToolResult;
      const bytes = Buffer.from(response.data, "base64");
      expect(response.op).toBe(item.request.op);
      expect(response.format).toBe(item.format);
      expect(response.manifestDigest).toBe(manifest.manifestDigest);
      expect(response.digest).toBe(digest(item.bytes));
      expect(response.page.offset).toBe(offset);
      expect(response.page.totalBytes).toBe(item.bytes.length);
      expect(response.page.returnedBytes).toBe(bytes.length);
      expect(bytes).toEqual(Buffer.from(item.bytes.subarray(offset, offset + pageBytes)));
      if (response.text !== undefined) expect(Buffer.from(response.text, "utf8")).toEqual(bytes);
      chunks.push(bytes);
      results.push(message);
      pending = undefined;
      if (response.page.nextOffset === null) {
        expect(Buffer.concat(chunks)).toEqual(Buffer.from(item.bytes));
        observed.push({ label: item.label, digest: response.digest, totalBytes: item.bytes.length });
        index++;
        offset = 0;
        chunks = [];
      } else {
        expect(response.page.nextOffset).toBe(offset + bytes.length);
        expect(bytes.length).toBeGreaterThan(0);
        offset = response.page.nextOffset;
      }
    }
    const item = cases[index];
    if (!item) return undefined;
    pending = `${prefix}-${index}-${offset}`;
    return [
      {
        type: "toolCall",
        id: pending,
        name: "inspect_review_corpus",
        arguments: { ...item.request, offset, limit: pageBytes },
      },
    ];
  };
  return { next, observed, results };
}

function expectedObservations(cases: readonly InspectionCase[]): Observation[] {
  return cases.map((item) => ({ label: item.label, digest: digest(item.bytes), totalBytes: item.bytes.length }));
}

const fullBody = [
  "# **Verdict**",
  "",
  "CHANGES_REQUESTED",
  "",
  "## **Summary**",
  "",
  "Static fixture contract exercise; no real-PR semantic quality claim.  ",
  "",
  "## **Findings / Required Changes**",
  "",
  "1. **[P2] Consumer still requires a numeric producer** — `src/consumer.ts:3`",
  "   - Allowed head returns null while the consumer calls toFixed; the allowed base returns a number.",
  "   - This deterministic body tests lossless receipt, not independent model judgment.",
  "",
  "## **Non-blocking Observations**",
  "",
  "None in this bounded fixture.",
  "",
  "## **CI / Verification**",
  "",
  "Exact-head frozen CI was inspected. PR code was not executed.",
  "",
  "## **Axis Coverage**",
  "",
  "|**Axis**|**Verdict**|**Coverage**|",
  "|---|---|---|",
  ...Array.from(
    { length: 5 },
    (_, index) => `|A${index + 1}|APPROVED|Method/access fixture only; no semantic gate claim|`,
  ),
  "",
  "## **Limitations**",
  "",
  "Scripted provider responses only; actual native SDK, corpus adapter and confinement are exercised.",
  "Forbidden future object access was rejected. Static evidence access is not publication authority.",
  "",
].join("\r\n");

test("host-scoped model inspection reuses checked pages and rejects a forged response", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    await withFrozenReviewCorpusInspection(f.manifest, async (inspect) => {
      const tool = createFrozenCorpusInspectionTool(f.manifest, (request) => {
        calls++;
        return inspect(request);
      });
      for (const offset of [0, 7]) {
        const result = await tool.execute(
          "scoped-page",
          { op: "blob", sha: f.binaryOid, offset, limit: 7 },
          undefined,
          unusedContext,
        );
        expect(result.details?.page.offset).toBe(offset);
        expect(result.details?.manifestDigest).toBe(f.manifest.manifestDigest);
      }
      expect(calls).toBe(2);
      await expect(
        tool.execute(
          "past-eof",
          { op: "blob", sha: f.binaryOid, offset: f.binary.length + 1 },
          undefined,
          unusedContext,
        ),
      ).rejects.toMatchObject({ name: "FrozenReviewInspectionUsageError", code: "offset_exceeds_complete_output" });
      const eof = await tool.execute(
        "at-eof",
        { op: "blob", sha: f.binaryOid, offset: f.binary.length },
        undefined,
        unusedContext,
      );
      expect(eof.details?.page).toMatchObject({ offset: f.binary.length, returnedBytes: 0, nextOffset: null });
      await expect(
        tool.execute("wrong-blob-type", { op: "blob", sha: f.manifest.headSha }, undefined, unusedContext),
      ).rejects.toBeInstanceOf(FrozenReviewInspectionUsageError);
      const forged = createFrozenCorpusInspectionTool(f.manifest, async (request) => ({
        ...(await inspect(request)),
        manifestDigest: "0".repeat(64),
      }));
      await expect(forged.execute("forged-page", { op: "metadata" }, undefined, unusedContext)).rejects.toThrow(
        "page binding mismatch",
      );
    });
  } finally {
    await cleanup(f.root);
  }
});

test("host-scoped model inspection rejects completion after a later pack change", async () => {
  const f = await fixture();
  try {
    await expect(
      withFrozenReviewCorpusInspection(f.manifest, async (inspect) => {
        const tool = createFrozenCorpusInspectionTool(f.manifest, inspect);
        const before = await tool.execute("metadata-before", { op: "metadata" }, undefined, unusedContext);
        const packName = (await readdir(join(f.manifest.gitDirectory, "objects", "pack"))).find((name) =>
          name.endsWith(".pack"),
        );
        if (!packName) throw new Error("Fixture did not export a pack");
        const packPath = join(f.manifest.gitDirectory, "objects", "pack", packName);
        const bytes = await readFile(packPath);
        bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 0xff;
        await chmod(packPath, 0o600);
        await writeFile(packPath, bytes);
        const during = await tool.execute("metadata-during", { op: "metadata" }, undefined, unusedContext);
        expect(during.details?.digest).toBe(before.details?.digest);
      }),
    ).rejects.toThrow();
    await expect(
      createFrozenCorpusInspectionTool(f.manifest).execute(
        "public-after",
        { op: "metadata" },
        undefined,
        unusedContext,
      ),
    ).rejects.toThrow();
  } finally {
    await cleanup(f.root);
  }
});

/** No live provider path: the SDK, descendant, Git adapter, records and bwrap are real; only model responses are scripted. */
test("baseline method/access prerequisite uses actual confined native corpus tool in main and child before full-body host ACK", async () => {
  const f = await fixture();
  let gateway: ReviewModelGatewayHandle | undefined;
  try {
    const { manifest, source } = f;
    const corpus = manifest.corpusDirectory;
    const state = join(f.root, "state");
    const modelDir = join(f.root, "model");
    const bundle = join(f.root, "trusted-plugin");
    for (const path of [state, modelDir, bundle]) await mkdir(path, { mode: 0o700 });
    for (const name of ["agent", "sessions"]) await mkdir(join(state, name), { mode: 0o700 });
    await mkdir(join(corpus, ".gjc", "agents"), { recursive: true });
    const roles = ["executor", "architect", "planner", "critic"];
    for (const name of roles)
      await writeFile(
        join(corpus, ".gjc", "agents", `${name}.md`),
        [
          "---",
          `name: ${name}`,
          "description: Trusted static corpus prerequisite reviewer",
          "tools: [read, search, find, task, subagent, irc, yield]",
          `spawns: ${roles.join(",")}`,
          "---",
          "FROZEN_CORPUS_NATIVE_CHILD. Inspect complete allowed code through inspect_review_corpus and record actual digests, then yield.",
          "Never execute repository code or publish. Only host-provisioned metadata/plugins are trusted.",
        ].join("\n"),
      );
    await writeFile(
      join(bundle, "inspection.ts"),
      [
        'import { createFrozenCorpusInspectionTool } from "/runtime/app/src/review/frozen-corpus-tool.ts";',
        'import { inspectHostFrozenCorpus } from "/runtime/app/src/runtime/review-analysis-process.ts";',
        `export default () => createFrozenCorpusInspectionTool(${JSON.stringify(manifest)}, inspectHostFrozenCorpus);`,
      ].join("\n"),
    );
    await writeFile(
      join(bundle, "evidence.ts"),
      [
        'import { createReviewEvidenceTool } from "/runtime/app/src/runtime/review-analysis-process.ts";',
        "export default api => createReviewEvidenceTool(api);",
      ].join("\n"),
    );
    await writeFile(
      join(bundle, "gajae-plugin.json"),
      JSON.stringify({
        name: "parang-frozen-corpus-prerequisite",
        version: "1.0.0",
        kind: "gajae-code-plugin",
        tools: [
          {
            name: "inspect_review_corpus",
            path: "inspection.ts",
            schema: {
              type: "object",
              required: ["op"],
              additionalProperties: false,
              properties: {
                op: { type: "string", enum: ["metadata", "tree", "blob", "history", "diff"] },
                sha: { type: "string" },
                baseSha: { type: "string" },
                headSha: { type: "string" },
                recursive: { type: "boolean" },
                offset: { type: "integer", minimum: 0 },
                limit: { type: "integer", minimum: 1, maximum: 65_536 },
              },
            },
          },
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
    const install = Bun.spawn(
      [process.execPath, join(project, "node_modules/.bin/gjc"), "plugin", "install", bundle, "--project", "--json"],
      {
        cwd: corpus,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: state,
          GJC_CODING_AGENT_DIR: state,
          BUN_INSTALL_CACHE_DIR: join(state, "bun-cache"),
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(state, "transpiler"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [installCode, installOut, installErr] = await Promise.all([
      install.exited,
      new Response(install.stdout).text(),
      new Response(install.stderr).text(),
    ]);
    expect({ installCode, diagnostic: installCode === 0 ? "" : `${installOut}\n${installErr}` }).toEqual({
      installCode: 0,
      diagnostic: "",
    });

    const mainCases: InspectionCase[] = [
      { label: "metadata", request: { op: "metadata" }, bytes: metadataBytes(manifest), format: "canonical-metadata" },
    ];
    for (const [label, root] of [
      ["base", manifest.baseSha],
      ["head", manifest.headSha],
    ] as const) {
      mainCases.push({
        label: `${label}-tree`,
        request: { op: "tree", sha: root },
        bytes: git(source, ["ls-tree", "-z", "--full-tree", "-r", "-t", root]),
        format: "git-ls-tree-z",
      });
      mainCases.push({
        label: `${label}-history`,
        request: { op: "history", sha: root },
        bytes: git(source, [...historyArgs, root, "--"]),
        format: "git-log-raw",
      });
    }
    mainCases.push({
      label: "base-head-diff",
      request: { op: "diff", baseSha: manifest.baseSha, headSha: manifest.headSha },
      bytes: git(source, [...diffArgs, manifest.baseSha, manifest.headSha, "--"]),
      format: "git-binary-diff",
    });
    const childCases: InspectionCase[] = [...mainCases];
    for (const [label, root] of [
      ["base", manifest.baseSha],
      ["head", manifest.headSha],
      ["ancestor", f.ancestor],
    ] as const) {
      for (const name of ["producer", "consumer"]) {
        const sha = oid(source, `${root}:src/${name}.ts`);
        childCases.push({
          label: `${label}-${name}`,
          request: { op: "blob", sha },
          bytes: git(source, ["cat-file", "blob", sha]),
          format: "raw-blob",
        });
      }
    }
    childCases.push({
      label: "binary",
      request: { op: "blob", sha: f.binaryOid },
      bytes: f.binary,
      format: "raw-blob",
    });
    const mainInspections = inspections(mainCases, manifest, "main-inspect");
    const childInspections = inspections(childCases, manifest, "child-inspect");
    const baseline = renderBaselineNoPostPrompt();
    const records: ReviewAnalysisRecord[] = [];
    const inventory: Array<{ child: boolean; names: string[] }> = [];
    const provider = "frozen-static-fixture";
    const model: ReviewAnalysisModel = {
      provider,
      model: {
        id: "native-static-fixture",
        name: "Native frozen static fixture",
        api: "openai-responses",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 32_768,
      },
    };
    let rootPhase = "inspect";
    let childPhase = "inspect";
    let forbiddenResult: ToolResultMessage | undefined;
    let pastEofResult: ToolResultMessage | undefined;
    let observedFullBaseline = false;
    let hostFinalAcknowledged = false;
    const call = (id: string, name: string, args: Record<string, unknown>): AssistantMessage["content"] => [
      { type: "toolCall", id, name, arguments: args },
    ];
    gateway = await startReviewModelGateway({
      socketPath: join(modelDir, "gateway.sock"),
      allowedModelIds: [model.model.id],
      invoke(id, context) {
        const child = context.systemPrompt?.some((block) => block.includes("FROZEN_CORPUS_NATIVE_CHILD")) === true;
        inventory.push({ child, names: (context.tools ?? []).map((tool) => tool.name) });
        if (!child)
          observedFullBaseline ||= context.messages.some(
            (message) =>
              message.role === "user" &&
              (typeof message.content === "string"
                ? message.content.includes(baseline.text)
                : message.content.some((part) => part.type === "text" && part.text.includes(baseline.text))),
          );
        let content: AssistantMessage["content"];
        if (child) {
          const inspection = childPhase === "inspect" ? childInspections.next(context) : undefined;
          if (inspection) content = inspection;
          else if (childPhase === "inspect") {
            childPhase = "forbidden";
            content = call("forbidden-future", "inspect_review_corpus", { op: "blob", sha: f.futureBlob });
          } else if (childPhase === "forbidden") {
            forbiddenResult = result(context, "forbidden-future");
            expect(forbiddenResult.isError).toBeTrue();
            expect(text(forbiddenResult)).toContain("outside the frozen allowed closure");
            expect(text(forbiddenResult)).not.toContain("forbidden future fix");
            expect(childInspections.observed).toEqual(expectedObservations(childCases));
            childPhase = "past-eof";
            content = call("past-eof", "inspect_review_corpus", {
              op: "blob",
              sha: f.binaryOid,
              offset: f.binary.length + 1,
            });
          } else if (childPhase === "past-eof") {
            pastEofResult = result(context, "past-eof");
            expect(pastEofResult.isError).toBeTrue();
            expect(text(pastEofResult)).toContain("Byte offset exceeds complete output size");
            childPhase = "recover";
            content = call("recover-after-eof", "inspect_review_corpus", {
              op: "blob",
              sha: f.binaryOid,
              offset: f.binary.length,
            });
          } else if (childPhase === "recover") {
            const recovered = result(context, "recover-after-eof");
            expect(recovered.isError).toBeFalse();
            expect(recovered.details).toMatchObject({
              page: { offset: f.binary.length, returnedBytes: 0, nextOffset: null },
            });
            childPhase = "evidence";
            content = call("static-evidence", "record_review_evidence", {
              payload: {
                method: "static-only",
                manifestDigest: manifest.manifestDigest,
                observations: childInspections.observed,
                forbiddenRejected: true,
              },
            });
          } else if (childPhase === "evidence") {
            expect(result(context, "static-evidence").isError).toBeFalse();
            childPhase = "yielded";
            content = call("child-yield", "yield", { result: { data: { inspected: true } } });
          } else throw new Error("Unexpected child inference after yield");
        } else {
          const inspection = rootPhase === "inspect" ? mainInspections.next(context) : undefined;
          if (inspection) content = inspection;
          else if (rootPhase === "inspect") {
            expect(mainInspections.observed).toEqual(expectedObservations(mainCases));
            rootPhase = "spawned";
            content = call("spawn-static-review", "task", {
              agent: "executor",
              schema: '{"properties":{"inspected":{"type":"boolean"}},"required":["inspected"]}',
              tasks: [
                {
                  id: "StaticCorpusReview",
                  description: "Inspect complete frozen source and consumers",
                  assignment:
                    "FROZEN_CORPUS_NATIVE_CHILD: inspect metadata and complete allowed base/head/ancestor producer and consumer blobs, reject the known forbidden future OID, record actual digests, then yield inspected:true.",
                },
              ],
            });
          } else if (rootPhase === "spawned") {
            expect(result(context, "spawn-static-review").isError).toBeFalse();
            rootPhase = "awaited";
            content = call("await-static-review", "subagent", {
              action: "await",
              timeout_ms: 180_000,
              heartbeat_ms: 0,
            });
          } else if (rootPhase === "awaited") {
            expect(result(context, "await-static-review").isError).toBeFalse();
            expect(childPhase).toBe("yielded");
            expect(forbiddenResult?.isError).toBeTrue();
            expect(pastEofResult?.isError).toBeTrue();
            expect(childInspections.observed).toEqual(expectedObservations(childCases));
            expect(records.map((record) => record.kind)).toEqual(["evidence"]);
            rootPhase = "submitted";
            content = call("final-body", "submit_review_result", { payload: { body: fullBody } });
          } else throw new Error("Unexpected main inference after final callback");
        }
        const message: AssistantMessage = {
          role: "assistant",
          content,
          api: model.model.api,
          provider,
          model: id,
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
    const completion = await withFrozenReviewCorpusInspection(manifest, (inspect) =>
      runConfinedGjcAnalysis({
        corpusPath: corpus,
        statePath: state,
        modelSocketDirectory: modelDir,
        onInspect: inspect,
        bootstrap: {
          runId: "frozen-baseline-access",
          models: [model],
          defaultModel: { provider, id: model.model.id },
          prompt: baseline.text,
          systemPrompt: [
            "Bounded static method/access prerequisite. Execute only native read-only inspection and delegation tools. Host owns final ACK; no GitHub publication or repository code execution.",
          ],
          deadlineMs: Date.now() + 120_000,
        },
        async onRecord(record) {
          expect(record.sequence).toBe(records.length + 1);
          if (record.kind === "evidence") {
            expect(record.taskDepth).toBe(1);
            expect(record.payload).toEqual({
              method: "static-only",
              manifestDigest: manifest.manifestDigest,
              observations: expectedObservations(childCases),
              forbiddenRejected: true,
            });
            expect(forbiddenResult?.isError).toBeTrue();
          } else {
            expect(record.taskDepth).toBe(0);
            expect(readBaselineNoPostBody(record.payload)).toBe(fullBody);
            expect(mainInspections.observed).toEqual(expectedObservations(mainCases));
            expect(childInspections.observed).toEqual(expectedObservations(childCases));
            expect(records.map((entry) => entry.kind)).toEqual(["evidence"]);
            hostFinalAcknowledged = true;
          }
          records.push(record);
        },
      }),
    );
    expect(hostFinalAcknowledged).toBeTrue();
    expect(observedFullBaseline).toBeTrue();
    expect(rootPhase).toBe("submitted");
    expect(completion.recordCount).toBe(2);
    expect(completion.sessionIds).toHaveLength(2);
    expect(completion.final).toEqual(records[1]!);
    expect(readBaselineNoPostBody(completion.final.payload)).toBe(fullBody);
    expect(completion.nativeLineage.attempts).toHaveLength(1);
    expect(completion.nativeLineage.attempts[0]).toMatchObject({
      status: "completed",
      settlement: "settled",
      registryRemoved: true,
      disposeResolved: true,
      evidenceSequences: [1],
    });
    expect(completion.nativeLineage.replacements).toEqual([]);
    expect(records[0]?.sessionId).not.toBe(records[1]?.sessionId);
    expect(inventory.some((item) => item.child)).toBeTrue();
    expect(inventory.every((item) => item.names.includes("inspect_review_corpus"))).toBeTrue();
    expect(
      inventory.every((item) => !item.names.some((name) => ["bash", "eval", "write", "edit"].includes(name))),
    ).toBeTrue();
    expect(childInspections.results.every((message) => text(message).length <= 16_384)).toBeTrue();
    expect(JSON.stringify(records)).not.toContain("forbidden future fix");
    expect(await readFile(manifest.manifestPath, "utf8")).toContain(manifest.manifestDigest);
    expect(() => git(f.root, [`--git-dir=${manifest.gitDirectory}`, "cat-file", "-e", f.future])).toThrow();
  } finally {
    await gateway?.stop();
    await cleanup(f.root);
  }
}, 150_000);
