import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const packagePatches = [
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
] as const;
export const REVIEW_TEST_RUNTIME_COPIED_PATHS = [
  "src",
  "test",
  "node_modules",
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "biome.json",
  ".gitignore",
  "scripts/stage-review-test-runtime.ts",
  "config/parang.example.toml",
  "systemd/parang.service",
  "systemd/parang-review-worker.service",
  "systemd/parang.env.example",
  "systemd/user/parang-stage-runtime",
  ...packagePatches.map((entry) => entry.patch),
];
const excludedNames = new Set([
  ".git", ".gjc", ".ssh", ".aws", ".azure", ".kube", ".config", ".cache",
  ".npmrc", ".netrc", ".pypirc", "auth.json", "credentials.json",
]);

interface FileEvidence {
  path: string;
  kind: "file" | "symlink";
  mode: number;
  sourceBytes: number;
  outputBytes: number;
  sourceSha256: string;
  outputSha256: string;
  linkTarget?: string;
}

interface SkippedEntry {
  path: string;
  kind: "symlink";
  mode: number;
  sourceBytes: number;
  sourceSha256: string;
  linkTarget: string;
  reason: "dangling-internal-bin-link";
}

interface PatchTarget {
  path: string;
  before: string;
  after: string;
}

interface PatchEvidence {
  package: string;
  version: "0.16.7";
  path: string;
  sha256: string;
  sourceState: "original" | "patched";
  targets: Array<PatchTarget & { sourceSha256: string; outputSha256: string }>;
}

export interface ReviewTestRuntimeReceipt {
  runtimePath: string;
  manifestPath: string;
  sourceTreeSha256: string;
  outputTreeSha256: string;
  skippedEntries: SkippedEntry[];
  commands: Array<{ cwd: string; argv: string[] }>;
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

function excluded(path: string): boolean {
  return path.split(sep).some((part) =>
    excludedNames.has(part) || part === ".env" || part.startsWith(".env.") ||
    /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm)|-journal)?$/i.test(part),
  );
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function fileSha256(path: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    let length: number;
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, length));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function blobHash(path: string): string {
  const data = readFileSync(path);
  return createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}

function readManifest(path: string): Record<string, unknown> {
  return record(JSON.parse(readFileSync(path, "utf8")), path);
}

function regularSourceFile(source: string, path: string): void {
  if (realpathSync(join(source, path)) !== join(source, path) || !lstatSync(join(source, path)).isFile()) {
    throw new Error(`Expected an unlinked regular source file: ${path}`);
  }
}

function validateManifest(source: string): void {
  regularSourceFile(source, "package.json");
  const manifest = readManifest(join(source, "package.json"));
  if (manifest.name !== "parang") throw new Error("Expected the parang source package");
  const dependencies = record(manifest.dependencies, "dependencies");
  const patches = record(manifest.patchedDependencies, "patchedDependencies");
  const expectedKeys = packagePatches.map((entry) => `${entry.name}@0.16.7`);
  if (Object.keys(patches).length !== expectedKeys.length || Object.keys(patches).some((key) => !expectedKeys.includes(key))) {
    throw new Error("Unexpected patchedDependencies keys");
  }
  for (const entry of packagePatches) {
    if (dependencies[entry.name] !== "0.16.7") throw new Error(`Expected ${entry.name} version 0.16.7`);
    if (patches[`${entry.name}@0.16.7`] !== entry.patch) throw new Error(`Unexpected patch path for ${entry.name}`);
    const packagePath = `node_modules/${entry.name}/package.json`;
    regularSourceFile(source, packagePath);
    const installed = readManifest(join(source, packagePath));
    if (installed.name !== entry.name || installed.version !== "0.16.7") {
      throw new Error(`Unexpected installed package identity: ${entry.name}`);
    }
  }
}

function patchTargets(text: string, allowed: readonly string[]): PatchTarget[] {
  if (!text.startsWith("diff --git ") || text.includes("\0") || text.includes("\r")) {
    throw new Error("Expected a plain Git source patch");
  }
  // Git also recognizes traditional headers without a preceding diff --git line.
  // Reject embedded file-header pairs even if malicious hunk counts try to consume them as data.
  const headers = text.split("\n");
  for (let index = 0; index < headers.length; index++) {
    if (headers[index]?.startsWith("--- ") && headers[index + 1]?.startsWith("+++ ") &&
      !headers[index - 2]?.startsWith("diff --git ")) {
      throw new Error("Unexpected headerless patch target");
    }
  }
  const blocks = (text.endsWith("\n") ? text.slice(0, -1) : text).split(/\n(?=diff --git )/);
  const targets: PatchTarget[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const header = /^diff --git a\/(\S+) b\/(\S+)$/.exec(lines[0] ?? "");
    const path = header?.[1];
    if (!path || path !== header?.[2] || !allowed.includes(path) || targets.some((target) => target.path === path)) {
      throw new Error(`Unexpected patch target: ${lines[0]}`);
    }
    const index = /^index ([0-9a-f]{40})\.\.([0-9a-f]{40}) 100644$/.exec(lines[1] ?? "");
    if (!index || index[1] === index[2] || lines[2] !== `--- a/${path}` || lines[3] !== `+++ b/${path}` ||
      !lines[4]?.startsWith("@@ ")) throw new Error(`Invalid full-index source patch: ${path}`);
    // Count every hunk row: otherwise an appended headerless unified diff could escape the target allowlist.
    let cursor = 4;
    while (cursor < lines.length) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?:.*)$/.exec(lines[cursor++]!);
      if (!hunk) throw new Error(`Unexpected patch metadata: ${path}`);
      let removed = Number(hunk[1] ?? 1);
      let added = Number(hunk[2] ?? 1);
      if (!Number.isSafeInteger(removed) || !Number.isSafeInteger(added) || removed + added === 0) {
        throw new Error(`Invalid patch hunk counts: ${path}`);
      }
      while (removed > 0 || added > 0) {
        const row = lines[cursor++];
        if (row?.startsWith(" ")) { removed--; added--; }
        else if (row?.startsWith("-")) removed--;
        else if (row?.startsWith("+")) added--;
        else throw new Error(`Invalid patch hunk row: ${path}`);
        if (removed < 0 || added < 0) throw new Error(`Invalid patch hunk counts: ${path}`);
        if (lines[cursor] === "\\ No newline at end of file") cursor++;
      }
    }
    targets.push({ path, before: index[1]!, after: index[2]! });
  }
  if (targets.length !== allowed.length) throw new Error("Patch must contain every allowlisted target exactly once");
  return targets;
}

function sourceState(source: string, packageName: string, targets: PatchTarget[]): "original" | "patched" {
  const states: Array<"original" | "patched"> = targets.map((target) => {
    const path = `node_modules/${packageName}/${target.path}`;
    regularSourceFile(source, path);
    const hash = blobHash(join(source, path));
    if (hash === target.before) return "original";
    if (hash === target.after) return "patched";
    throw new Error(`Source drift: ${path}`);
  });
  if (states.some((state) => state !== states[0])) throw new Error(`Partially patched package: ${packageName}`);
  return states[0]!;
}

function missingInternalBinTarget(source: string, path: string, target: string): boolean {
  const moduleRoot = join(source, "node_modules");
  const parent = dirname(join(source, path));
  const lexicalTarget = resolve(parent, target);
  if (dirname(path) !== join("node_modules", ".bin") || isAbsolute(target) ||
    !inside(moduleRoot, lexicalTarget) || excluded(relative(source, lexicalTarget)) ||
    target !== relative(parent, lexicalTarget) || realpathSync(parent) !== parent) return false;
  // Missing targets have no realpath. Inspect every existing ancestor without following links.
  // Canonical relative spelling above prevents hidden symlink/../ traversal in the original link text.
  let current = moduleRoot;
  for (const part of relative(moduleRoot, lexicalTarget).split(sep)) {
    current = join(current, part);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    if (stat.isSymbolicLink() || (current !== lexicalTarget && !stat.isDirectory())) return false;
  }
  return false;
}

function copyTree(
  source: string, destination: string, path: string, evidence: FileEvidence[], skippedEntries: SkippedEntry[],
): void {
  if (excluded(path)) return;
  const input = join(source, path);
  const output = join(destination, path);
  const stat = lstatSync(input);
  const mode = stat.mode & 0o777;
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(input);
    const moduleRoot = join(source, "node_modules");
    const lexicalTarget = resolve(dirname(input), target);
    if (!path.startsWith(`node_modules${sep}`) || isAbsolute(target) || !inside(moduleRoot, lexicalTarget) ||
      excluded(relative(source, lexicalTarget))) throw new Error(`Unsafe source symlink: ${path}`);
    let resolvedTarget: string;
    try {
      resolvedTarget = realpathSync(input);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !missingInternalBinTarget(source, path, target)) {
        throw new Error(`Unsafe source symlink: ${path}`, { cause: error });
      }
      skippedEntries.push({
        path, kind: "symlink", mode, sourceBytes: Buffer.byteLength(target), sourceSha256: sha256(target),
        linkTarget: target, reason: "dangling-internal-bin-link",
      });
      return;
    }
    if (!inside(moduleRoot, resolvedTarget) ||
      excluded(relative(source, resolvedTarget))) throw new Error(`Unsafe source symlink: ${path}`);
    symlinkSync(target, output);
    evidence.push({
      path, kind: "symlink", mode, sourceBytes: Buffer.byteLength(target), outputBytes: Buffer.byteLength(target),
      sourceSha256: sha256(target), outputSha256: sha256(readlinkSync(output)), linkTarget: target,
    });
    return;
  }
  if (realpathSync(input) !== input) throw new Error(`Source path traverses a symlink: ${path}`);
  if (stat.isDirectory()) {
    mkdirSync(output, { mode: 0o700 });
    for (const name of readdirSync(input).sort()) copyTree(source, destination, join(path, name), evidence, skippedEntries);
    // Keep directories writable for patch application and cleanup; no inherited special mode bits.
    chmodSync(output, mode | 0o700);
    return;
  }
  if (!stat.isFile()) throw new Error(`Unsupported source file type: ${path}`);
  const sourceSha256 = fileSha256(input);
  copyFileSync(input, output, constants.COPYFILE_EXCL);
  chmodSync(output, mode);
  const outputStat = lstatSync(output);
  const outputSha256 = fileSha256(output);
  if (sourceSha256 !== outputSha256 || stat.size !== outputStat.size ||
    (stat.dev === outputStat.dev && stat.ino === outputStat.ino) || outputStat.nlink !== 1) {
    throw new Error(`Source changed or copy is not independent: ${path}`);
  }
  evidence.push({ path, kind: "file", mode, sourceBytes: stat.size, outputBytes: outputStat.size, sourceSha256, outputSha256 });
}

function applyPatch(runtime: string, packageName: string, patch: string, args: string[]): void {
  // Do not inherit Git configuration, credentials, repository overrides, or hooks from the invoking runtime.
  execFileSync("/usr/bin/git", ["apply", ...args, "--", join(runtime, patch)], {
    cwd: join(runtime, "node_modules", packageName),
    env: {
      PATH: "/usr/bin:/bin",
      HOME: runtime,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CEILING_DIRECTORIES: runtime,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
}

function treeDigest(files: FileEvidence[], field: "sourceSha256" | "outputSha256", skippedEntries: SkippedEntry[]): string {
  const hash = createHash("sha256");
  const entries = files.map((file) => ({ path: file.path, kind: file.kind, mode: file.mode, hash: file[field] }));
  if (field === "sourceSha256") {
    for (const entry of skippedEntries) {
      entries.push({ path: entry.path, kind: entry.kind, mode: entry.mode, hash: entry.sourceSha256 });
    }
  }
  entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  for (const entry of entries) hash.update(`${JSON.stringify([entry.path, entry.kind, entry.mode, entry.hash])}\n`);
  return hash.digest("hex");
}

/** Read-only admission check for every copied file, including transitive dependencies and unexpected additions. */
export function verifyReviewTestRuntimeInventory(runtimePath: string, parsedManifest?: unknown): string {
  const runtime = resolve(runtimePath);
  const owner = process.getuid?.();
  const runtimeStat = lstatSync(runtime);
  if (realpathSync(runtime) !== runtime || !runtimeStat.isDirectory() || runtimeStat.uid !== owner ||
    (runtimeStat.mode & 0o7777) !== 0o700) throw new Error("Invalid runtime inventory root identity");
  regularSourceFile(runtime, "runtime-manifest.json");
  const manifestStat = lstatSync(join(runtime, "runtime-manifest.json"));
  if (manifestStat.uid !== owner || manifestStat.nlink !== 1 || (manifestStat.mode & 0o7777) !== 0o600) {
    throw new Error("Invalid runtime manifest file identity");
  }
  const manifest = record(parsedManifest ?? readManifest(join(runtime, "runtime-manifest.json")), "runtime inventory");
  if (manifest.schemaVersion !== 1 || manifest.runtimePath !== runtime ||
    JSON.stringify(manifest.copiedPaths) !== JSON.stringify(REVIEW_TEST_RUNTIME_COPIED_PATHS) ||
    !Array.isArray(manifest.files) || !Array.isArray(manifest.skippedEntries) ||
    typeof manifest.outputTreeSha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.outputTreeSha256)) {
    throw new Error("Invalid runtime inventory manifest");
  }
  const validPath = (value: unknown): value is string => typeof value === "string" && value.length > 0 &&
    !value.includes("\0") && !isAbsolute(value) && relative(runtime, resolve(runtime, value)) === value &&
    !excluded(value) && REVIEW_TEST_RUNTIME_COPIED_PATHS.some((root) =>
      value === root || (["src", "test", "node_modules"].includes(root) && value.startsWith(`${root}${sep}`)),
    );
  const validHash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const validSize = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const validMode = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0o777;
  const files: FileEvidence[] = [];
  const expected = new Map<string, FileEvidence>();
  for (const raw of manifest.files) {
    const entry = record(raw, "runtime file inventory");
    if (!validPath(entry.path) || expected.has(entry.path) || (entry.kind !== "file" && entry.kind !== "symlink") ||
      !validMode(entry.mode) || !validSize(entry.sourceBytes) || !validSize(entry.outputBytes) ||
      !validHash(entry.sourceSha256) || !validHash(entry.outputSha256) ||
      (entry.kind === "symlink" ? typeof entry.linkTarget !== "string" : entry.linkTarget !== undefined)) {
      throw new Error("Invalid runtime file inventory identity");
    }
    const file = entry as unknown as FileEvidence;
    expected.set(file.path, file);
    files.push(file);
  }
  const skipped = new Set<string>();
  for (const raw of manifest.skippedEntries) {
    const entry = record(raw, "runtime omitted inventory");
    if (!validPath(entry.path) || expected.has(entry.path) || skipped.has(entry.path) || entry.kind !== "symlink" ||
      entry.reason !== "dangling-internal-bin-link" || typeof entry.linkTarget !== "string" ||
      !validMode(entry.mode) || entry.sourceBytes !== Buffer.byteLength(entry.linkTarget) ||
      entry.sourceSha256 !== sha256(entry.linkTarget) || !missingInternalBinTarget(runtime, entry.path, entry.linkTarget)) {
      throw new Error("Invalid runtime omitted link identity");
    }
    skipped.add(entry.path);
    let exists = true;
    try { lstatSync(join(runtime, entry.path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      exists = false;
    }
    if (exists) throw new Error(`Omitted runtime link reappeared: ${entry.path}`);
  }
  const visited = new Set<string>();
  const walk = (path: string): void => {
    const absolute = join(runtime, path);
    const stat = lstatSync(absolute);
    if (stat.uid !== owner || excluded(path)) throw new Error(`Unsafe runtime inventory identity: ${path}`);
    if (stat.isDirectory()) {
      if (expected.has(path) || realpathSync(absolute) !== absolute || (stat.mode & 0o7000) !== 0) {
        throw new Error(`Invalid runtime directory identity: ${path}`);
      }
      for (const name of readdirSync(absolute).sort()) walk(join(path, name));
      return;
    }
    const entry = expected.get(path);
    if (!entry || visited.has(path)) throw new Error(`Unexpected runtime inventory entry: ${path}`);
    if ((stat.mode & 0o7777) !== entry.mode || stat.size !== entry.outputBytes || stat.nlink !== 1) {
      throw new Error(`Stale runtime inventory identity: ${path}`);
    }
    let hash: string;
    if (entry.kind === "symlink") {
      if (!stat.isSymbolicLink() || !path.startsWith(`node_modules${sep}`)) {
        throw new Error(`Invalid runtime symlink identity: ${path}`);
      }
      const target = readlinkSync(absolute);
      const lexicalTarget = resolve(dirname(absolute), target);
      const resolvedTarget = realpathSync(absolute);
      if (target !== entry.linkTarget || isAbsolute(target) ||
        !inside(join(runtime, "node_modules"), lexicalTarget) || !inside(join(runtime, "node_modules"), resolvedTarget) ||
        excluded(relative(runtime, lexicalTarget)) || excluded(relative(runtime, resolvedTarget))) {
        throw new Error(`Unsafe runtime symlink identity: ${path}`);
      }
      hash = sha256(target);
    } else {
      if (!stat.isFile() || realpathSync(absolute) !== absolute) throw new Error(`Invalid runtime file identity: ${path}`);
      hash = fileSha256(absolute);
    }
    if (hash !== entry.outputSha256) throw new Error(`Stale runtime inventory identity: ${path}`);
    visited.add(path);
  };
  for (const path of REVIEW_TEST_RUNTIME_COPIED_PATHS) {
    if (!["src", "test", "node_modules"].includes(path)) regularSourceFile(runtime, path);
    else if (!lstatSync(join(runtime, path)).isDirectory()) throw new Error(`Invalid runtime copied root: ${path}`);
    walk(path);
  }
  if (visited.size !== expected.size) throw new Error("Missing runtime inventory entries");
  const digest = treeDigest(files, "outputSha256", []);
  if (digest !== manifest.outputTreeSha256) throw new Error("Runtime output tree identity digest does not match inventory");
  return digest;
}

/** Startup admission for a promoted worker release; never imports SDK modules or reads source credentials. */
export function verifyReviewWorkerRuntime(runtimePath: string) {
  const runtime = realpathSync(runtimePath);
  const outputTreeSha256 = verifyReviewTestRuntimeInventory(runtime);
  const manifest = readManifest(join(runtime, "runtime-manifest.json"));
  validateManifest(runtime);
  if (!Array.isArray(manifest.patches) || manifest.patches.length !== packagePatches.length) {
    throw new Error("Invalid worker SDK patch inventory");
  }
  const files = new Map((manifest.files as FileEvidence[]).map((file) => [file.path, file]));
  for (const expected of packagePatches) {
    const matching = manifest.patches.map((raw) => record(raw, "worker patch")).filter((patch) => patch.package === expected.name);
    if (matching.length !== 1) throw new Error(`Missing worker SDK patch: ${expected.name}`);
    const patch = matching[0]!;
    const text = readFileSync(join(runtime, expected.patch), "utf8");
    const targets = patchTargets(text, expected.targets);
    if (patch.path !== expected.patch || patch.version !== "0.16.7" || patch.sha256 !== sha256(text) ||
      (patch.sourceState !== "original" && patch.sourceState !== "patched") ||
      !Array.isArray(patch.targets) || patch.targets.length !== targets.length ||
      sourceState(runtime, expected.name, targets) !== "patched") {
      throw new Error(`Unverified worker SDK patch: ${expected.name}`);
    }
    for (const target of targets) {
      const recorded = patch.targets.map((raw) => record(raw, "worker patch target")).filter((entry) => entry.path === target.path);
      const file = files.get(`node_modules/${expected.name}/${target.path}`);
      if (recorded.length !== 1 || !file || recorded[0]!.before !== target.before || recorded[0]!.after !== target.after ||
        recorded[0]!.sourceSha256 !== file.sourceSha256 || recorded[0]!.outputSha256 !== file.outputSha256) {
        throw new Error(`Invalid worker SDK target identity: ${target.path}`);
      }
    }
  }
  return {
    runtimePath: runtime,
    manifestDigest: fileSha256(join(runtime, "runtime-manifest.json")),
    outputTreeSha256,
  };
}

/** Populate only a caller-owned empty release app directory. Promotion is the service stager's responsibility. */
export function stageReviewWorkerRuntime(sourcePath: string, privateDestination: string) {
  const source = realpathSync(sourcePath);
  const destination = resolve(privateDestination);
  const initial = lstatSync(destination);
  if (realpathSync(destination) !== destination || !initial.isDirectory() || initial.uid !== process.getuid?.() ||
    (initial.mode & 0o7777) !== 0o700 || readdirSync(destination).length !== 0 ||
    inside(source, destination) || inside(destination, source)) {
    throw new Error("Worker destination must be a separate empty owned 0700 directory without symlinks");
  }
  const snapshot = stageReviewTestRuntime(source);
  const ownedPaths = new Set<string>();
  try {
    verifyReviewWorkerRuntime(snapshot.runtimePath);
    const ready = lstatSync(destination);
    if (ready.dev !== initial.dev || ready.ino !== initial.ino || realpathSync(destination) !== destination ||
      readdirSync(destination).length !== 0) throw new Error("Worker destination changed during staging");
    for (const path of REVIEW_TEST_RUNTIME_COPIED_PATHS) {
      ownedPaths.add(path.split(sep)[0]!);
      mkdirSync(dirname(join(destination, path)), { recursive: true, mode: 0o700 });
      copyTree(snapshot.runtimePath, destination, path, [], []);
    }
    // Only location metadata changes. The original full input/output inventory and hashes remain authoritative.
    const manifest = { ...readManifest(snapshot.manifestPath), runtimePath: destination };
    ownedPaths.add("runtime-manifest.json");
    writeFileSync(join(destination, "runtime-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    const verification = verifyReviewWorkerRuntime(destination);
    if (verification.outputTreeSha256 !== snapshot.outputTreeSha256) throw new Error("Worker release copy identity changed");
    return {
      ...snapshot,
      ...verification,
      manifestPath: join(destination, "runtime-manifest.json"),
      commands: snapshot.commands.map((command) => ({ ...command, cwd: destination })),
    };
  } catch (error) {
    const current = lstatSync(destination);
    if (current.dev === initial.dev && current.ino === initial.ino && !current.isSymbolicLink()) {
      for (const path of ownedPaths) rmSync(join(destination, path), { recursive: true, force: true });
    }
    throw error;
  } finally {
    rmSync(snapshot.runtimePath, { recursive: true, force: true });
  }
}

/** Copies source and dependencies only. This does not install, run tests, start services, or load user credentials. */
export function stageReviewTestRuntime(sourcePath = fileURLToPath(new URL("..", import.meta.url))): ReviewTestRuntimeReceipt {
  const source = realpathSync(sourcePath);
  const temporaryParent = realpathSync(tmpdir());
  // TMPDIR must not redirect this operation into a checkout, home, or service runtime.
  if (!["/tmp", "/var/tmp"].includes(temporaryParent) || inside(source, temporaryParent)) {
    throw new Error("Temporary parent must be /tmp or /var/tmp and outside source");
  }
  validateManifest(source);
  const prepared = packagePatches.map((entry) => {
    regularSourceFile(source, entry.patch);
    const patch = readFileSync(join(source, entry.patch), "utf8");
    const targets = patchTargets(patch, entry.targets);
    return { ...entry, targets, sha256: sha256(patch), sourceState: sourceState(source, entry.name, targets) };
  });
  const runtime = mkdtempSync(join(temporaryParent, "parang-review-test-"));
  try {
    chmodSync(runtime, 0o700);
    const files: FileEvidence[] = [];
    const skippedEntries: SkippedEntry[] = [];
    for (const path of REVIEW_TEST_RUNTIME_COPIED_PATHS) {
      mkdirSync(dirname(join(runtime, path)), { recursive: true, mode: 0o700 });
      copyTree(source, runtime, path, files, skippedEntries);
    }
    validateManifest(runtime);
    const byPath = new Map(files.map((file) => [file.path, file]));
    const patches: PatchEvidence[] = [];
    for (const entry of prepared) {
      if (fileSha256(join(runtime, entry.patch)) !== entry.sha256 ||
        sourceState(runtime, entry.name, entry.targets) !== entry.sourceState) {
        throw new Error(`Source changed during staging: ${entry.name}`);
      }
      if (entry.sourceState === "patched") applyPatch(runtime, entry.name, entry.patch, ["--reverse", "--check"]);
      else {
        applyPatch(runtime, entry.name, entry.patch, ["--check"]);
        applyPatch(runtime, entry.name, entry.patch, []);
      }
      const targets = entry.targets.map((target) => {
        const path = `node_modules/${entry.name}/${target.path}`;
        if (blobHash(join(runtime, path)) !== target.after) throw new Error(`Patched output drift: ${path}`);
        const file = byPath.get(path)!;
        chmodSync(join(runtime, path), file.mode);
        file.outputSha256 = fileSha256(join(runtime, path));
        file.outputBytes = lstatSync(join(runtime, path)).size;
        return { ...target, sourceSha256: file.sourceSha256, outputSha256: file.outputSha256 };
      });
      patches.push({
        package: entry.name, version: "0.16.7", path: entry.patch, sha256: entry.sha256,
        sourceState: entry.sourceState, targets,
      });
    }
    // Recheck the entire allowlisted input, not just the patched files, before issuing a receipt.
    for (const file of files) {
      const path = join(source, file.path);
      if (file.kind === "file") regularSourceFile(source, file.path);
      const hash = file.kind === "file" ? fileSha256(path) : sha256(readlinkSync(path));
      if (hash !== file.sourceSha256) throw new Error(`Source changed during staging: ${file.path}`);
      if (file.kind === "symlink") {
        const resolved = realpathSync(join(runtime, file.path));
        if (!inside(join(runtime, "node_modules"), resolved)) throw new Error(`Copied symlink escapes: ${file.path}`);
      }
    }
    for (const entry of skippedEntries) {
      if (readlinkSync(join(source, entry.path)) !== entry.linkTarget ||
        !missingInternalBinTarget(source, entry.path, entry.linkTarget)) {
        throw new Error(`Skipped source link changed during staging: ${entry.path}`);
      }
    }
    files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    const sourceTreeSha256 = treeDigest(files, "sourceSha256", skippedEntries);
    const outputTreeSha256 = treeDigest(files, "outputSha256", skippedEntries);
    const manifestPath = join(runtime, "runtime-manifest.json");
    writeFileSync(manifestPath, `${JSON.stringify({
      schemaVersion: 1,
      sourcePath: source,
      runtimePath: runtime,
      copiedPaths: REVIEW_TEST_RUNTIME_COPIED_PATHS,
      excludedNames: [...excludedNames, ".env*", "*.db", "*.sqlite", "*.sqlite3", "database journals"],
      sourceTreeSha256,
      outputTreeSha256,
      patches,
      files,
      skippedEntries,
    }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    return {
      runtimePath: runtime,
      manifestPath,
      sourceTreeSha256,
      outputTreeSha256,
      skippedEntries,
      commands: [
        { cwd: runtime, argv: ["bun", "run", "check:types"] },
        { cwd: runtime, argv: ["bun", "test", "test/review-test-runtime.test.ts", "test/review-native-e2e.test.ts",
          "test/review-native-recovery.test.ts", "test/review-submission-protocol.test.ts", "test/quality-test-runner.test.ts"] },
        { cwd: runtime, argv: ["bun", "src/cli/review-quality.ts", "--help"] },
      ],
    };
  } catch (error) {
    // Only this invocation's newly allocated child is ever removed.
    rmSync(runtime, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2) throw new Error("Usage: bun scripts/stage-review-test-runtime.ts (no arguments)");
    console.log(JSON.stringify(stageReviewTestRuntime(), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
