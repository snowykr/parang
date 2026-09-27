import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyReviewTestRuntimeInventory } from "../../scripts/stage-review-test-runtime.js";
import type { ParangDatabase } from "../storage/database.js";
import type { ReviewQualityStore } from "../storage/review-quality-store.js";

const markerName = "quality-state.json";
const databaseName = "quality.sqlite";
const runIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const hour = 3_600_000;
const retention = 30 * 24 * hour;
export const QUALITY_RUNTIME_SOURCE_FILES = [
  "scripts/stage-review-test-runtime.ts",
  "src/cli/review-quality.ts",
  "src/runtime/review-profile-host.ts",
  "src/runtime/quality-test-runner.ts",
  "src/runtime/review-analysis-process.ts",
  "src/runtime/review-native-lineage.ts",
  "src/runtime/review-model-transport.ts",
  "src/runtime/gjc-review-session.ts",

  "src/runtime/gjc-quality-review-prompt.txt",
  "src/runtime/native-child-process.ts",
  "src/runtime/process-wait.ts",
  "src/runtime/process-wait-worker.ts",
  "src/review/frozen-corpus.ts",
  "src/review/frozen-corpus-tool.ts",
  "src/review/review-result.ts",
  "src/review/quality-renderer.ts",
  "src/review/publication-renderer.ts",
  "src/review/quality-evaluation.ts",
  "src/review/baseline-review-prompt.txt",
  "src/storage/review-quality-store.ts",
  "src/storage/database.ts",
  "src/storage/schema.ts",
  "src/contracts/canonical.ts",
  "package.json",
  "bun.lock",
] as const;
const patches = [
  {
    package: "@gajae-code/coding-agent",
    path: "patches/@gajae-code%2Fcoding-agent@0.16.7.patch",
    targets: [
      "src/index.ts",
      "src/sdk/session.ts",
      "src/task/executor.ts",
      "src/task/index.ts",
      "src/task/types.ts",
      "src/tools/subagent.ts",
    ],
  },
  {
    package: "@gajae-code/ai",
    path: "patches/@gajae-code%2Fai@0.16.7.patch",
    targets: ["src/providers/pi-native-client.ts"],
  },
] as const;

const help = `Usage: bun --no-env-file src/cli/review-quality.ts <command> [options]

  --help
  inspect --state <private-directory> --run <run-id>
  purge --state <private-directory>
  compare --state <private-directory> --input <prepared-host-comparison.json>
  run --state <private-directory> --corpus <frozen-manifest.json>
      --models <explicit-models.yml> --preset <name> --mode baseline|improved
      --pr <positive-integer> --scope <value> [--scope <value> ...]
      --allow-model-inference

One-shot isolated no-post runtime: no daemon, dashboard, GitHub writes, publish
command, PR URL, evaluation-model launch, or automatic twenty-run pilot.
run performs real model inference and incurs model costs only with the explicit
--allow-model-inference flag. Implementation is not authorization for a real PR
pilot. Use only operator-authorized frozen corpora and model credentials.

run requires this module inside a fresh staged runtime with matching source,
patches, SDK import roots and runtime-manifest.json. Stage separately using the
host stager; this command never installs dependencies or changes the source SDK.
The review budget is 60 minutes; local run records and receipts expire after
30 days. purge removes expired local records, never checkouts or frozen corpora.

--state is required: an existing owned 0700 directory outside production paths,
source/runtime trees, and current working-directory data. A first run exclusively
marks an empty directory; inspect/purge require the marker and existing database.
No current/default database or publisher auth store is opened. Models YAML must
explicitly configure credentials (or auth:none) and all five review roles. It is
read-only, with a private transient host copy; provider configuration and secrets
never enter the child catalog. Use --no-env-file to avoid Bun's ambient env load.
After a hard crash, leftover model-host/model-environment directories cause a
refusal. Preserve the database and artifacts for manual private-state recovery;
do not delete the marker, reset the deadline, or treat interrupted work as passed.
This CLI does not recursively clean unknown leftovers or automatically retry.

inspect prints full retained run/result/records/attempts and any CLI receipt as
JSON. compare prints the entire pure comparison result, retains a private 30-day report, and treats
prepared host artifacts as caller-supplied evidence, not authenticated model truth.
Exit codes: 0 = operation completed (run: SEALED_NO_POST; compare: pass),
1 = refusal/error/failed run/failed comparison, 2 = inconclusive comparison.
`;

export interface ReviewQualityCliIO {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}
class CliError extends Error {}
function reject(message: string): never {
  throw new CliError(message);
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) reject("Invalid local metadata.");
  return value as Record<string, unknown>;
}
function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}
function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
function protectedPath(path: string): boolean {
  const home = homedir();
  const denied = [
    join(home, ".local/share/parang"),
    join(home, ".config/parang"),
    join(home, ".gjc"),
    "/var/lib/parang",
    "/var/run/parang",
    "/run/parang",
    "/etc/parang",
    join(process.cwd(), "data"),
  ];
  for (const key of ["PARANG_DATABASE_PATH", "PARANG_WORKSPACE_ROOT", "PARANG_RUNTIME_ROOT", "GJC_CODING_AGENT_DIR"]) {
    const value = process.env[key];
    if (value) denied.push(key === "PARANG_DATABASE_PATH" ? dirname(resolve(value)) : resolve(value));
  }
  if (process.env.XDG_DATA_HOME) denied.push(join(resolve(process.env.XDG_DATA_HOME), "parang"));
  return denied.some((parent) => inside(parent, path));
}
function canonicalFile(path: string): Buffer {
  const stat = lstatSync(path);
  if (realpathSync(path) !== resolve(path) || !stat.isFile() || stat.nlink !== 1)
    reject("Runtime files must be independent regular files.");
  return readFileSync(path);
}

/** Guard-only export for local fixture verification; runCli never accepts a substitute runtime root. */
export function validateQualityRuntime(runtimeRoot = root) {
  const runtime = resolve(runtimeRoot);
  const stat = lstatSync(runtime);
  if (
    realpathSync(runtime) !== runtime ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7777) !== 0o700 ||
    !["/tmp", "/var/tmp"].includes(dirname(runtime)) ||
    !basename(runtime).startsWith("parang-review-test-") ||
    protectedPath(runtime)
  )
    reject("run requires an owned private staged review-test runtime.");
  const bytes = canonicalFile(join(runtime, "runtime-manifest.json"));
  const manifest = object(JSON.parse(bytes.toString("utf8")));
  if (
    manifest.schemaVersion !== 1 ||
    manifest.runtimePath !== runtime ||
    typeof manifest.sourcePath !== "string" ||
    manifest.sourcePath === runtime ||
    !isAbsolute(manifest.sourcePath) ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(manifest.patches) ||
    manifest.patches.length !== patches.length ||
    typeof manifest.outputTreeSha256 !== "string" ||
    !digestPattern.test(manifest.outputTreeSha256)
  )
    reject("Invalid staged runtime manifest.");
  const source = manifest.sourcePath;
  if (realpathSync(source) !== source || inside(source, runtime) || inside(runtime, source))
    reject("Runtime must be separate from source.");
  const entries = new Map<string, Record<string, unknown>>();
  for (const raw of manifest.files) {
    const entry = object(raw);
    if (typeof entry.path !== "string" || entries.has(entry.path)) reject("Ambiguous runtime file identity.");
    entries.set(entry.path, entry);
  }
  const verify = (path: string, sourceToo: boolean) => {
    const entry = entries.get(path);
    const pathInRuntime = join(runtime, path);
    const data = canonicalFile(pathInRuntime);
    const info = lstatSync(pathInRuntime);
    if (
      !entry ||
      entry.kind !== "file" ||
      entry.outputSha256 !== sha256(data) ||
      entry.outputBytes !== data.length ||
      entry.mode !== (info.mode & 0o777) ||
      info.uid !== process.getuid?.()
    )
      reject("Staged runtime file identity is stale or missing.");
    if (sourceToo) {
      const original = canonicalFile(join(source, path));
      if (
        entry.sourceSha256 !== sha256(original) ||
        entry.sourceBytes !== original.length ||
        entry.outputSha256 !== entry.sourceSha256
      )
        reject("Source changed after staging; stage a fresh review-test runtime.");
    }
    return { data, entry };
  };
  for (const path of QUALITY_RUNTIME_SOURCE_FILES) verify(path, true);
  const outputTreeSha256 = verifyReviewTestRuntimeInventory(runtime, manifest);
  for (const expected of patches) {
    const matching = manifest.patches.filter((raw) => object(raw).package === expected.package);
    if (matching.length !== 1) reject("Missing staged SDK patch identity.");
    const patch = object(matching[0]);
    const patchData = verify(expected.path, true).data;
    if (
      patch.version !== "0.16.7" ||
      patch.path !== expected.path ||
      patch.sha256 !== sha256(patchData) ||
      !Array.isArray(patch.targets) ||
      patch.targets.length !== expected.targets.length
    )
      reject("Invalid staged SDK patch identity.");
    const installed = object(
      JSON.parse(verify(`node_modules/${expected.package}/package.json`, false).data.toString("utf8")),
    );
    if (installed.name !== expected.package || installed.version !== "0.16.7") reject("Unexpected staged SDK package.");
    for (const targetPath of expected.targets) {
      const targets = patch.targets.filter((raw) => object(raw).path === targetPath);
      if (targets.length !== 1) reject("Missing patched SDK target.");
      const target = object(targets[0]);
      const { data, entry } = verify(`node_modules/${expected.package}/${targetPath}`, false);
      const gitBlob = createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
      const headers = patchData
        .toString("utf8")
        .split("diff --git ")
        .filter((block) => block.startsWith(`a/${targetPath} b/${targetPath}\n`));
      const index = /^index ([a-f0-9]{40})\.\.([a-f0-9]{40}) 100644$/m.exec(headers[0] ?? "");
      if (
        headers.length !== 1 ||
        !index ||
        target.before !== index[1] ||
        target.after !== index[2] ||
        gitBlob !== target.after ||
        target.outputSha256 !== entry.outputSha256 ||
        target.before === target.after
      )
        reject("Runtime SDK is unpatched or differs from the staged patch.");
    }
  }
  // Resolve without importing SDK modules: no credential storage or provider startup before admission.
  for (const specifier of [
    "@gajae-code/ai/core",
    "@gajae-code/ai/utils/event-stream",
    "@gajae-code/agent-core",
    "@gajae-code/coding-agent",
    "@gajae-code/coding-agent/sdk",
    "@gajae-code/coding-agent/config/model-registry",
    "@gajae-code/coding-agent/config/models-config-schema",
    "@gajae-code/coding-agent/config/settings",
  ]) {
    const resolved = Bun.resolveSync(specifier, join(runtime, "src/cli"));
    if (
      !inside(join(runtime, "node_modules"), realpathSync(resolved)) ||
      Bun.resolveSync(specifier, join(runtime, "src/runtime")) !== resolved
    )
      reject("SDK import escaped the staged runtime.");
    verify(relative(runtime, resolved), false);
  }
  const gjc = realpathSync(join(runtime, "node_modules/.bin/gjc"));
  if (!inside(join(runtime, "node_modules/@gajae-code/coding-agent"), gjc))
    reject("GJC executable escaped the staged runtime.");
  verify(relative(runtime, gjc), false);
  return {
    runtimePath: runtime,
    sourcePath: source,
    manifestDigest: sha256(bytes),
    outputTreeSha256,
  };
}

function argumentsFor(argv: readonly string[]) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help"))
    return { command: "help" as const, flags: new Map<string, string[]>(), inference: false };
  const command = argv[0];
  const allowed: Record<string, readonly string[]> = {
    inspect: ["state", "run"],
    purge: ["state"],
    compare: ["state", "input"],
    run: ["state", "corpus", "models", "preset", "mode", "pr", "scope"],
  };
  if (!command || !Object.hasOwn(allowed, command)) reject("Expected run, inspect, purge, compare, or --help.");
  const flags = new Map<string, string[]>();
  let inference = false;
  for (let index = 1; index < argv.length; index++) {
    const option = argv[index]!;
    if (option === "--allow-model-inference" && command === "run" && !inference) {
      inference = true;
      continue;
    }
    const name = option.slice(2);
    if (!option.startsWith("--") || !allowed[command]!.includes(name) || (flags.has(name) && name !== "scope"))
      reject("Unknown or repeated command option.");
    const value = argv[++index];
    if (!value || value.startsWith("--") || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || value.length > 4096)
      reject("Each option requires a nonempty value.");
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  if (allowed[command]!.some((name) => !flags.has(name))) reject("Missing required command options; see --help.");
  if (command === "run") {
    if (!inference) reject("run requires --allow-model-inference; model calls incur costs.");
    if (!["baseline", "improved"].includes(flags.get("mode")![0]!)) reject("Mode must be baseline or improved.");
    const pr = flags.get("pr")![0]!;
    if (!/^[1-9][0-9]*$/.test(pr) || !Number.isSafeInteger(Number(pr)))
      reject("PR must be a positive safe integer, not a URL.");
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(flags.get("preset")![0]!)) reject("Preset must be an explicit profile name.");
  }
  if (command === "inspect" && !runIdPattern.test(flags.get("run")![0]!)) reject("Invalid local run ID.");
  return { command, flags, inference };
}

async function privateFile(path: string) {
  const stat = await lstat(path);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7777) !== 0o600 ||
    (await realpath(path)) !== resolve(path)
  )
    reject("State files must be owned unlinked regular 0600 files.");
  return stat;
}
async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7777) !== 0o700 ||
    (await realpath(path)) !== resolve(path)
  )
    reject("State must be an existing owned 0700 directory without symlinks.");
  return stat;
}
async function readJson(path: string, maxBytes = 64 * 1024 * 1024): Promise<unknown> {
  const resolved = resolve(path);
  if ((await realpath(resolved)) !== resolved) reject("Input files must not traverse symlinks.");
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) reject("Expected a bounded regular input file.");
    const bytes = await handle.readFile();
    if (bytes.length > maxBytes) reject("Input exceeds its byte limit.");
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    await handle.close();
  }
}
async function openState(path: string, initialize: boolean, sourcePath?: string) {
  const state = resolve(path);
  if (protectedPath(state) || inside(root, state) || (sourcePath && inside(sourcePath, state)))
    reject("Production/source/runtime paths cannot be quality state.");
  const stat = await privateDirectory(state);
  const names = await readdir(state);
  const markerPath = join(state, markerName);
  const expected = {
    schemaVersion: 1,
    purpose: "parang-quality-no-post",
    statePath: state,
    uid: stat.uid,
    directoryDevice: stat.dev,
    directoryInode: stat.ino,
    database: databaseName,
  };
  if (!names.includes(markerName)) {
    if (!initialize || names.length)
      reject("Unmarked state must be empty; inspect/purge require existing quality state.");
    await writeFile(markerPath, `${JSON.stringify(expected)}\n`, { flag: "wx", mode: 0o600 });
  } else {
    await privateFile(markerPath);
    const marker = object(await readJson(markerPath, 4096));
    if (
      Object.keys(marker).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => marker[key] !== value)
    )
      reject("Invalid quality-state ownership marker.");
  }
  const allowed = new Set([
    markerName,
    databaseName,
    `${databaseName}-wal`,
    `${databaseName}-shm`,
    `${databaseName}-journal`,
    "model-auth.db",
    "model-auth.db-wal",
    "model-auth.db-shm",
    "model-auth.db-journal",
    "quality.lock",
    "receipts",
    "reports",
  ]);
  for (const name of await readdir(state)) {
    if (/^model-(?:host|environment)-/.test(name))
      reject(
        "Interrupted private model state requires manual recovery; database and artifacts were not opened or deleted.",
      );
    if (!allowed.has(name)) reject("Unexpected state contents; refusing to open any database.");
    if (name === "receipts" || name === "reports") {
      await privateDirectory(join(state, name));
      for (const receipt of await readdir(join(state, name))) {
        if (!receipt.endsWith(".json") || !runIdPattern.test(receipt.slice(0, -5)))
          reject("Unexpected quality receipt path.");
        await privateFile(join(state, name, receipt));
      }
    } else await privateFile(join(state, name));
  }
  if (!initialize && !names.includes(databaseName)) reject("Quality database does not exist.");
  const lockPath = join(state, "quality.lock");
  const { acquireNativeFileLock } = await import("../runtime/native-child-process.js");
  const release = await acquireNativeFileLock(lockPath, 0);
  let database: ParangDatabase | undefined;
  try {
    await privateFile(lockPath);
    const current = await privateDirectory(state);
    if (current.dev !== stat.dev || current.ino !== stat.ino)
      reject("Quality state identity changed while acquiring its lock.");
    const dbPath = join(state, databaseName);
    const existing = (await readdir(state)).includes(databaseName);
    if (!existing) {
      if (!initialize) reject("Quality database does not exist.");
      const file = await open(
        dbPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      await file.close();
    }
    await privateFile(dbPath);
    const { ParangDatabase: Database } = await import("../storage/database.js");
    const { ReviewQualityStore: Store } = await import("../storage/review-quality-store.js");
    database = new Database(dbPath);
    const store = new Store(database);
    let closed = false;
    return {
      state,
      store,
      close: () => {
        if (closed) return;
        closed = true;
        try {
          database!.close();
        } finally {
          release();
        }
      },
    };
  } catch (error) {
    try {
      database?.close();
    } finally {
      release();
    }
    throw error;
  }
}
async function purgeReceipts(state: string, store: ReviewQualityStore): Promise<number> {
  if (!(await readdir(state)).includes("receipts")) return 0;
  let purged = 0;
  for (const file of await readdir(join(state, "receipts"))) {
    const run = store.getRun(file.slice(0, -5));
    if (run.purgedAt !== null || (run.purgeAfter !== null && run.purgeAfter <= Date.now())) {
      await privateFile(join(state, "receipts", file));
      await unlink(join(state, "receipts", file));
      purged++;
    }
  }
  return purged;
}
async function receiptFor(state: string, runId: string) {
  if (
    !(await readdir(state)).includes("receipts") ||
    !(await readdir(join(state, "receipts"))).includes(`${runId}.json`)
  )
    return null;
  return readJson(join(state, "receipts", `${runId}.json`), 1024 * 1024);
}

async function purgeReports(state: string): Promise<number> {
  if (!(await readdir(state)).includes("reports")) return 0;
  const directory = join(state, "reports");
  await privateDirectory(directory);
  let removed = 0;
  for (const name of await readdir(directory)) {
    const path = join(directory, name);
    await privateFile(path);
    const report = object(await readJson(path));
    if (
      report.schemaVersion !== 1 ||
      report.purpose !== "parang-quality-comparison" ||
      report.id !== name.slice(0, -5) ||
      typeof report.createdAt !== "number" ||
      !Number.isSafeInteger(report.createdAt) ||
      report.expiresAt !== report.createdAt + retention ||
      report.inputDigest !== sha256(JSON.stringify(report.input))
    )
      reject("Invalid private comparison report.");
    if ((report.expiresAt as number) <= Date.now()) {
      await unlink(path);
      removed++;
    }
  }
  return removed;
}

/** SDK utils eagerly read HOME/cwd env files on first import. This scope is only for the standalone process. */
async function isolatedModelEnvironment(state: string, yaml: string) {
  const credentials = new Map<string, string>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value)) {
      if (key === "apiKey" && typeof entry === "string" && process.env[entry])
        reject("Environment-backed credentials must use explicit apiKeyEnv, not ambiguous apiKey strings.");
      if (key === "apiKeyEnv") {
        if (
          typeof entry !== "string" ||
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry) ||
          /^(?:GH_|GITHUB_|PARANG_|GJC_|PI_|XDG_|BUN_|NODE_|LD_|DYLD_|COPILOT_|HOME$|PATH$|TMPDIR$)/.test(entry)
        )
          reject("Only explicit model-only apiKeyEnv names may enter the host environment.");
        const secret = process.env[entry];
        if (!secret) reject("An explicitly referenced model credential environment variable is missing.");
        credentials.set(entry, secret);
      } else collect(entry);
    }
  };
  collect(Bun.YAML.parse(yaml));
  const directory = await mkdtemp(join(state, "model-environment-"));
  const previousEnvironment = { ...process.env };
  const previousCwd = process.cwd();
  try {
    await mkdir(join(directory, "agent"), { mode: 0o700 });
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, {
      HOME: directory,
      PATH: "/usr/bin:/bin",
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      GJC_CODING_AGENT_DIR: join(directory, "agent"),
      XDG_CONFIG_HOME: directory,
      XDG_DATA_HOME: directory,
      XDG_STATE_HOME: directory,
      XDG_CACHE_HOME: directory,
      ...Object.fromEntries(credentials),
    });
    process.chdir(directory);
  } catch (error) {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, previousEnvironment);
    process.chdir(previousCwd);
    await rm(directory, { recursive: true });
    throw error;
  }
  return async () => {
    try {
      process.chdir(previousCwd);
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, previousEnvironment);
    } finally {
      await rm(directory, { recursive: true });
    }
  };
}

/** Import-safe dispatcher. No global process exit, daemon, default database, or implicit inference. */
export async function runCli(
  argv: readonly string[],
  io: ReviewQualityCliIO = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> {
  try {
    const args = argumentsFor(argv);
    const value = (name: string) => args.flags.get(name)![0]!;
    if (args.command === "help") {
      io.stdout(help);
      return 0;
    }
    if (args.command === "compare") {
      const input = await readJson(value("input"));
      const { evaluateQualityComparison } = await import("../review/quality-comparison.js");
      const verdict = evaluateQualityComparison(input);
      const opened = await openState(value("state"), true);
      try {
        opened.store.purgeExpired();
        await purgeReports(opened.state);
        const reports = join(opened.state, "reports");
        if (!(await readdir(opened.state)).includes("reports")) await mkdir(reports, { mode: 0o700 });
        await privateDirectory(reports);
        const createdAt = Date.now(),
          id = randomUUID();
        const report = JSON.stringify({
          schemaVersion: 1,
          purpose: "parang-quality-comparison",
          id,
          createdAt,
          expiresAt: createdAt + retention,
          inputDigest: sha256(JSON.stringify(input)),
          input,
          verdict,
        });
        if (Buffer.byteLength(report) > 64 * 1024 * 1024) reject("Comparison report exceeds its byte limit.");
        await writeFile(join(reports, `${id}.json`), report, { flag: "wx", mode: 0o600 });
      } finally {
        opened.close();
      }
      io.stdout(`${JSON.stringify(verdict, null, 2)}\n`);
      return verdict.status === "pass" ? 0 : verdict.status === "inconclusive" ? 2 : 1;
    }
    // Refuse an unstaged invocation before corpus/config reads, auth startup, or state writes.
    const runtime = args.command === "run" ? validateQualityRuntime() : undefined;
    let yaml: string | undefined;
    let corpus: import("../review/frozen-corpus.js").FrozenReviewCorpusManifest | undefined;
    if (runtime) {
      if (!import.meta.main) reject("Model inference must use the standalone CLI process, not an embedded dispatcher.");
      if (!process.execArgv.includes("--no-env-file"))
        reject("run requires bun --no-env-file to exclude ambient dotenv credentials.");
      for (const name of [
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "PARANG_GITHUB_USER_TOKEN",
        "COPILOT_GITHUB_TOKEN",
      ])
        if (process.env[name]) reject("Launch the isolated CLI without publisher credentials in its environment.");
      const modelsPath = resolve(value("models"));
      await privateFile(modelsPath);
      if ((await lstat(modelsPath)).size > 4 * 1024 * 1024) reject("Models YAML exceeds its byte limit.");
      yaml = await readFile(modelsPath, "utf8");
      if (Buffer.byteLength(yaml) > 4 * 1024 * 1024) reject("Models YAML exceeds its byte limit.");
      corpus = (await readJson(value("corpus"), 8 * 1024 * 1024)) as typeof corpus;
      const { inspectFrozenReviewCorpus } = await import("../review/frozen-corpus.js");
      if (!corpus || corpus.manifestPath !== resolve(value("corpus"))) reject("Frozen corpus manifest path mismatch.");
      await inspectFrozenReviewCorpus(corpus, { op: "metadata" });
      const statePath = resolve(value("state"));
      if (
        inside(corpus.corpusDirectory, statePath) ||
        inside(statePath, corpus.corpusDirectory) ||
        inside(statePath, modelsPath)
      )
        reject("Quality state, frozen corpus and original model configuration must be separate.");
    }
    const opened = await openState(value("state"), args.command === "run", runtime?.sourcePath);
    let restoreEnvironment: (() => Promise<void>) | undefined;
    let receiptFile: { path: string; content: string } | undefined;
    let output: unknown;
    let status = 0;
    try {
      if (args.command === "purge") {
        const purgedRuns = opened.store.purgeExpired();
        output = {
          purgedRuns,
          purgedReceipts: await purgeReceipts(opened.state, opened.store),
          purgedReports: await purgeReports(opened.state),
          retentionDays: 30,
          githubWrites: 0,
        };
      } else if (args.command === "inspect") {
        opened.store.purgeExpired();
        await purgeReceipts(opened.state, opened.store);
        const runId = value("run");
        output = {
          run: opened.store.getRun(runId),
          result: opened.store.getResult(runId),
          ...opened.store.getRecords(runId),
          attempts: opened.store.getAttempts(runId),
          receipt: await receiptFor(opened.state, runId),
        };
      } else {
        opened.store.recover();
        opened.store.purgeExpired();
        await purgeReceipts(opened.state, opened.store);
        restoreEnvironment = await isolatedModelEnvironment(opened.state, yaml!);
        const { openReviewProfileHost } = await import("../runtime/review-profile-host.js");
        const { runQualityTestReview } = await import("../runtime/quality-test-runner.js");
        const { renderBaselineNoPostPrompt } = await import("../review/quality-evaluation.js");
        const { GJC_QUALITY_REVIEW_PROMPT } = await import("../runtime/gjc-review-session.js");
        const { canonicalJsonSha256 } = await import("../contracts/canonical.js");
        const host = await openReviewProfileHost(opened.state, yaml!, value("preset"));
        const controller = new AbortController();
        const cancel = () => controller.abort(new Error("Operator cancelled quality review"));
        process.once("SIGINT", cancel);
        process.once("SIGTERM", cancel);
        try {
          const mode = value("mode") as "baseline" | "improved";
          const prompt =
            mode === "baseline"
              ? renderBaselineNoPostPrompt(undefined, { submissionProtocol: true }).text
              : GJC_QUALITY_REVIEW_PROMPT;
          const reviewed = await runQualityTestReview({
            store: opened.store,
            mode,
            corpus: corpus!,
            prNumber: Number(value("pr")),
            scope: args.flags.get("scope")!,
            models: host.models,
            defaultModel: host.defaultModel,
            preset: value("preset"),
            profiles: host.profiles,
            invoke: host.invoke,
            closeModelHost: host.close,
            signal: controller.signal,
          });
          const receipt = {
            schemaVersion: 1,
            purpose: "parang-quality-no-post",
            runId: reviewed.run.runId,
            runtime,
            preset: value("preset"),
            modelConfigurationDigest: host.modelConfigurationDigest,
            profileDigest: canonicalJsonSha256(JSON.parse(JSON.stringify(host.profiles))),
            promptDigest: sha256(prompt),
            deadlineDurationMs: hour,
            snapshotDigest: reviewed.run.snapshotDigest,
            artifactDigest: reviewed.result?.digest ?? null,
            bodyDigest: reviewed.result?.bodyDigest ?? null,
            status: reviewed.run.status,
            githubWrites: 0,
            ...(reviewed.v1TaskDispatchRejection === undefined
              ? {}
              : { v1TaskDispatchRejection: reviewed.v1TaskDispatchRejection }),
            createdAt: Date.now(),
            expiresAt: reviewed.run.purgeAfter ?? reviewed.run.deadlineMs + retention,
            caveat:
              "No-post execution integrity is not semantic review truth, independent evaluation, or rollout authorization.",
          };
          const receipts = join(opened.state, "receipts");
          if (!(await readdir(opened.state)).includes("receipts")) await mkdir(receipts, { mode: 0o700 });
          await privateDirectory(receipts);
          receiptFile = {
            path: join(receipts, `${reviewed.run.runId}.json`),
            content: `${JSON.stringify(receipt, null, 2)}\n`,
          };
          output = { ...reviewed, receipt };
          status = reviewed.run.status === "SEALED_NO_POST" && reviewed.result !== null ? 0 : 1;
        } finally {
          process.removeListener("SIGINT", cancel);
          process.removeListener("SIGTERM", cancel);
        }
      }
    } finally {
      try {
        await restoreEnvironment?.();
      } finally {
        opened.close();
      }
    }
    // Persist the CLI receipt only after model resources, environment scope and database all closed successfully.
    if (receiptFile) {
      await privateDirectory(dirname(receiptFile.path));
      await writeFile(receiptFile.path, receiptFile.content, { flag: "wx", mode: 0o600 });
    }
    io.stdout(`${JSON.stringify(output, null, 2)}\n`);
    return status;
  } catch (error) {
    // Never print provider errors, YAML, model credentials, URLs, arbitrary exception text or stacks.
    io.stderr(
      `review-quality: ${error instanceof CliError ? error.message : "Operation failed; no completed CLI receipt was emitted."}\n`,
    );
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runCli(process.argv.slice(2));
