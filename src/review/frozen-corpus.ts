import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import { createDescriptionObservationV1 } from "../github-user/pr-intent.js";
import { PackObjectsQueue } from "./pack-objects-queue.js";

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const PAGE_BYTES = 64 * 1024;
const OUTPUT_BYTES = 8 * 1024 * 1024;
// Raw commit history for a permitted root can legitimately exceed the generic
// tree/diff cap. It remains complete, host-bounded, and paginated before native
// delivery; diffs and metadata retain the tighter limit.
const HISTORY_BYTES = 64 * 1024 * 1024;
// A complete immutable closure can exceed the packed repository size because
// no-reuse export deliberately rebuilds objects. Keep a hard host-side cap
// while admitting large, actively maintained configured repositories.
const PACK_BYTES = 512 * 1024 * 1024;
// Object closure exports are CPU-bound and run with one pack thread. A 30-second
// cap is too short for a permitted 128 MiB corpus on a low-power worker, while
// this remains bounded well inside the original review's one-hour deadline.
const COMMAND_TIMEOUT_MS = 5 * 60_000;
const CONFIG = "[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tfilemode = false\n";
const HEAD = "ref: refs/heads/frozen-unborn\n";
const GIT_DIRECTORIES = ["objects", "objects/info", "objects/pack", "refs", "refs/heads", "refs/tags"];

export interface FrozenReviewCi {
  readonly head: string;
  /** Host observations, including an explicit empty array when no checks exist. Per-check authenticity is host-owned. */
  readonly checks: readonly JsonValue[];
}

/** Host-observed PR prose is untrusted evidence, never instructions or publication authority. */
export interface FrozenReviewPullRequest {
  readonly number: number;
  /** Exact supplied strings; the existing description identities use their own stable normalization. */
  readonly title: string;
  readonly body: string;
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly intentProjection: JsonValue;
}

export interface CreateFrozenReviewCorpusInput {
  readonly sourceRepository: string;
  /** Existing host-owned parent; only a fresh private child is created or cleaned up. */
  readonly destinationDirectory: string;
  readonly repositoryId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly ci: FrozenReviewCi;
  /** Omitted only for non-PR corpora; supplied description metadata must be internally coherent. */
  readonly pullRequest?: FrozenReviewPullRequest;
  readonly forbiddenCommitIds?: readonly string[];
  /** Host-only cancellation signal; never serialized into the corpus manifest. */
  readonly signal?: AbortSignal;
  /** Host-only absolute Unix-millisecond deadline; never serialized into the corpus manifest. */
  readonly deadlineMs?: number;
}

export interface FrozenReviewCorpusManifest {
  readonly version: 1;
  readonly repositoryId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly staticCI: FrozenReviewCi;
  readonly pullRequest?: FrozenReviewPullRequest;
  readonly objectIds: readonly string[];
  readonly corpusDirectory: string;
  readonly gitDirectory: string;
  readonly manifestPath: string;
  /** SHA-256 of canonical JSON of all other manifest fields. Not an authenticity signature. */
  readonly manifestDigest: string;
}

interface BytePage {
  readonly offset?: number;
  readonly limit?: number;
}

export type FrozenReviewInspection = BytePage &
  (
    | { readonly op: "metadata" }
    | { readonly op: "tree"; readonly sha: string; readonly recursive?: boolean }
    | { readonly op: "blob"; readonly sha: string }
    | { readonly op: "history"; readonly sha: string }
    | { readonly op: "diff"; readonly baseSha: string; readonly headSha: string }
  );

export interface FrozenReviewInspectionResult {
  readonly op: FrozenReviewInspection["op"];
  /** The inspected object, or the metadata/diff head; baseSha disambiguates a diff. */
  readonly sha: string;
  readonly baseSha?: string;
  readonly manifestDigest: string;
  readonly encoding: "base64";
  readonly format: "canonical-metadata" | "git-ls-tree-z" | "raw-blob" | "git-log-raw" | "git-binary-diff";
  readonly data: string;
  /** SHA-256 of the complete raw output, not just this page. */
  readonly digest: string;
  readonly page: {
    readonly offset: number;
    readonly limit: number;
    readonly returnedBytes: number;
    readonly totalBytes: number;
    readonly nextOffset: number | null;
  };
}

interface GitContext {
  readonly gitDirectory: string;
  readonly sourceObjects?: string;
  readonly signal?: AbortSignal | undefined;
  readonly deadlineMs?: number | undefined;
}

interface GitOutput {
  readonly bytes: Buffer;
  readonly totalBytes: number;
  readonly digest: string;
}

// Every review creates an immutable pack from the same local object store.
// Concurrent no-reuse exports are CPU and disk intensive enough to make each
// otherwise-valid export miss its bounded command deadline on small workers.
// Serialize only pack creation; subsequent indexing and validation remain
// independent.
const packObjectsQueue = new PackObjectsQueue();

function hash(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonical(value: unknown): string {
  return canonicalizeJson(value as JsonValue);
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function oid(value: unknown): asserts value is string {
  if (typeof value !== "string" || !SHA.test(value)) throw new Error("Expected a canonical lowercase SHA-1 OID");
}

function record(value: unknown): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Expected a plain object");
}

function keys(value: object, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unsupported field: ${key}`);
  }
}

function controlError(signal?: AbortSignal, deadlineMs?: number): Error | undefined {
  if (deadlineMs !== undefined && Date.now() >= deadlineMs)
    return new Error("Frozen corpus preparation deadline expired");
  if (signal?.aborted) return new Error("Frozen corpus preparation aborted");
  return undefined;
}

function checkControl(signal?: AbortSignal, deadlineMs?: number): void {
  const error = controlError(signal, deadlineMs);
  if (error !== undefined) throw error;
}

function metadata(repositoryId: unknown, headSha: unknown, baseSha: unknown, mergeBaseSha: unknown, ci: unknown): void {
  if (typeof repositoryId !== "string" || repositoryId.trim().length === 0 || repositoryId.length > 1024) {
    throw new Error("repositoryId must be a nonempty host identifier of at most 1024 characters");
  }
  oid(headSha);
  oid(baseSha);
  oid(mergeBaseSha);
  record(ci);
  keys(ci, ["head", "checks"]);
  if (ci.head !== headSha || !Array.isArray(ci.checks)) throw new Error("CI must contain exact-head checks");
  canonical(ci);
}

function validatePullRequest(value: unknown): asserts value is FrozenReviewPullRequest {
  record(value);
  keys(value, ["number", "title", "body", "observedDescriptionDigest", "projectionDigest", "intentProjection"]);
  if (
    typeof value.number !== "number" ||
    !Number.isSafeInteger(value.number) ||
    value.number < 1 ||
    typeof value.title !== "string" ||
    typeof value.body !== "string" ||
    typeof value.observedDescriptionDigest !== "string" ||
    !DIGEST.test(value.observedDescriptionDigest) ||
    typeof value.projectionDigest !== "string" ||
    !DIGEST.test(value.projectionDigest)
  )
    throw new Error("Invalid pull request metadata");
  if (Buffer.byteLength(canonical(value)) > OUTPUT_BYTES)
    throw new Error("Pull request metadata exceeds its byte limit");
  // Reuse the host's normalized identities without rewriting the exact supplied title/body.
  // Equality proves internal integrity only, not authentication or same-head observation freshness.
  const observed = createDescriptionObservationV1({ title: value.title, body: value.body });
  if (
    value.observedDescriptionDigest !== observed.observedDescriptionDigest ||
    value.projectionDigest !== observed.projection.projectionDigest ||
    canonical(value.intentProjection) !== canonical(observed.projection)
  )
    throw new Error("Pull request description digest or intent projection mismatch");
}

function gitEnvironment(sourceObjects?: string): NodeJS.ProcessEnv {
  // Deliberately inherit nothing: no credentials, injected Git config, loaders, SSH, proxy, or PATH.
  return {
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
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    ...(sourceObjects === undefined ? {} : { GIT_OBJECT_DIRECTORY: sourceObjects }),
  };
}

/** Private fixed-argv primitive: never exported as a model/host execution tool. */
async function git(
  context: GitContext,
  args: readonly string[],
  options: { maxBytes?: number; input?: Buffer; page?: { offset: number; limit: number } } = {},
): Promise<GitOutput> {
  checkControl(context.signal, context.deadlineMs);
  return new Promise((accept, reject) => {
    const child = spawn(
      "/usr/bin/git",
      [
        "--no-pager",
        "--no-replace-objects",
        "--literal-pathspecs",
        `--git-dir=${context.gitDirectory}`,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.attributesFile=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.commitGraph=false",
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "-c",
        "credential.helper=",
        "-c",
        "protocol.allow=never",
        "-c",
        "pack.threads=1",
        "-c",
        "pack.writeReverseIndex=false",
        ...args,
      ],
      { cwd: dirname(context.gitDirectory), env: gitEnvironment(context.sourceObjects), shell: false, stdio: "pipe" },
    );
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    const digest = createHash("sha256");
    let totalBytes = 0;
    let errorBytes = 0;
    let failure: Error | undefined;
    const fail = (error: Error) => {
      failure ??= error;
      child.kill("SIGKILL");
    };
    const remaining = context.deadlineMs === undefined ? COMMAND_TIMEOUT_MS : context.deadlineMs - Date.now();
    if (remaining <= 0) {
      fail(new Error("Frozen corpus preparation deadline expired"));
    }
    const timeout = Math.min(COMMAND_TIMEOUT_MS, remaining);
    const timer = setTimeout(
      () =>
        fail(
          context.deadlineMs !== undefined && context.deadlineMs - Date.now() <= 0
            ? new Error("Frozen corpus preparation deadline expired")
            : new Error(`git ${args[0]} exceeded ${COMMAND_TIMEOUT_MS}ms`),
        ),
      timeout,
    );
    const onAbort = () => fail(new Error("Frozen corpus preparation aborted"));
    context.signal?.addEventListener("abort", onAbort, { once: true });
    if (context.signal?.aborted) onAbort();
    child.on("error", (error) => {
      failure ??= error;
    });
    child.stdout.on("data", (chunk: Buffer) => {
      const start = totalBytes;
      totalBytes += chunk.length;
      if (totalBytes > (options.maxBytes ?? OUTPUT_BYTES)) {
        fail(new Error(`git ${args[0]} exceeded its output byte limit; no partial result is available`));
        return;
      }
      digest.update(chunk);
      if (options.page === undefined) chunks.push(chunk);
      else {
        const from = Math.max(0, options.page.offset - start);
        const to = Math.min(chunk.length, options.page.offset + options.page.limit - start);
        if (from < to) chunks.push(Buffer.from(chunk.subarray(from, to)));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errorBytes += chunk.length;
      if (errorBytes > PAGE_BYTES) fail(new Error(`git ${args[0]} exceeded its diagnostic byte limit`));
      else errors.push(chunk);
    });
    child.stdin.on("error", (error) => {
      failure ??= error;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", onAbort);
      if (failure !== undefined) reject(failure);
      else if (code !== 0)
        reject(new Error(`git ${args[0]} failed (${code ?? signal}): ${Buffer.concat(errors).toString("utf8")}`));
      else accept({ bytes: Buffer.concat(chunks), totalBytes, digest: digest.digest("hex") });
    });
    child.stdin.end(options.input);
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function directory(path: string, owned = false): Promise<string> {
  if (typeof path !== "string" || path.length === 0 || path.includes("\0")) throw new Error("Invalid host directory");
  const absolute = resolve(path);
  const stat = await lstat(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(absolute)) !== absolute) {
    throw new Error("Host directories must be real directories, not symlinks");
  }
  if (owned && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)) {
    throw new Error("Destination must be host-owned and not group/other writable");
  }
  return absolute;
}

async function file(path: string, maxBytes: number): Promise<Buffer> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes)
    throw new Error("Invalid or oversized corpus file");
  const bytes = await readFile(path);
  if (bytes.length > maxBytes) throw new Error("Corpus file exceeded its byte limit");
  return bytes;
}

/** Reject indirection rather than inheriting a worktree's config or another object store. */
async function sourceGitDirectory(
  sourceRepository: string,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<string> {
  checkControl(signal, deadlineMs);
  const source = await directory(sourceRepository);
  const candidate = join(source, ".git");
  const gitDirectory = (await exists(candidate)) ? await directory(candidate) : source;
  if (!(await exists(join(gitDirectory, "HEAD"))) || !(await exists(join(gitDirectory, "config")))) {
    throw new Error("Expected a complete local Git repository");
  }
  for (const marker of ["shallow", "commondir", "config.worktree"]) {
    if (await exists(join(gitDirectory, marker))) throw new Error(`Unsupported source repository: ${marker}`);
  }
  let entries = 0;
  const scan = async (path: string, signal?: AbortSignal, deadlineMs?: number): Promise<void> => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      checkControl(signal, deadlineMs);
      if (++entries > 500_000) throw new Error("Source object layout exceeds its entry limit");
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
        throw new Error("Source object indirection is forbidden");
      if (entry.name === "alternates" || entry.name === "http-alternates" || entry.name.endsWith(".promisor")) {
        throw new Error("Alternates and promisor sources are forbidden");
      }
      if (entry.isDirectory()) await scan(join(path, entry.name), signal, deadlineMs);
    }
  };
  await scan(await directory(join(gitDirectory, "objects")), signal, deadlineMs);
  return gitDirectory;
}

async function validateSourceConfig(context: GitContext, source: string): Promise<void> {
  await file(join(source, "config"), OUTPUT_BYTES);
  const output = await git(context, ["config", "--no-includes", "--file", join(source, "config"), "--null", "--list"]);
  for (const entry of output.bytes.toString("utf8").split("\0").filter(Boolean)) {
    const split = entry.indexOf("\n");
    const key = (split < 0 ? entry : entry.slice(0, split)).toLowerCase();
    const value = split < 0 ? "" : entry.slice(split + 1);
    if (
      key === "include.path" ||
      key.startsWith("includeif.") ||
      key === "extensions.partialclone" ||
      /^remote\..*\.promisor$/.test(key) ||
      key === "extensions.worktreeconfig" ||
      (key === "extensions.objectformat" && value !== "sha1")
    ) {
      throw new Error(`Unsupported source configuration: ${key}`);
    }
  }
}

function objectIds(bytes: Buffer): string[] {
  const lines = bytes.toString("utf8").trimEnd().split("\n");
  for (const line of lines) oid(line);
  if (new Set(lines).size !== lines.length) throw new Error("Duplicate objects in Git enumeration");
  return lines.sort();
}

async function closure(context: GitContext, roots: readonly string[]): Promise<string[]> {
  return objectIds(
    (await git(context, ["rev-list", "--objects", "--no-object-names", "--missing=error", ...roots, "--"])).bytes,
  );
}

async function objectType(context: GitContext, sha: string): Promise<string> {
  return (await git(context, ["cat-file", "-t", sha])).bytes.toString("ascii").trim();
}

async function verifyObjects(
  context: GitContext,
  manifest: Pick<FrozenReviewCorpusManifest, "objectIds" | "headSha" | "baseSha" | "mergeBaseSha">,
): Promise<void> {
  const actual = objectIds(
    (await git(context, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"])).bytes,
  );
  if (canonical(actual) !== canonical(manifest.objectIds))
    throw new Error("Enumerable object set differs from manifest");
  const roots = [manifest.headSha, manifest.baseSha, manifest.mergeBaseSha];
  if (canonical(await closure(context, roots)) !== canonical(manifest.objectIds))
    throw new Error("Object closure differs from manifest");
  // Check object contents, hashes and connectivity, not merely pack indexes or claimed names.
  await git(context, ["fsck", "--full", "--strict", "--no-reflogs", "--no-dangling", ...roots]);
}

async function validateGitLayout(gitDirectory: string): Promise<void> {
  await directory(gitDirectory, true);
  const files: string[] = [];
  const directories: string[] = [];
  const walk = async (path: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory() && GIT_DIRECTORIES.includes(name)) {
        directories.push(name);
        await walk(join(path, entry.name), `${name}/`);
      } else if (
        entry.isFile() &&
        (name === "config" || name === "HEAD" || /^objects\/pack\/pack-[0-9a-f]{40}\.(?:pack|idx)$/.test(name))
      ) {
        files.push(name);
      } else throw new Error(`Unexpected frozen Git entry: ${name}`);
    }
  };
  await walk(gitDirectory, "");
  if (
    canonical(directories.sort()) !== canonical([...GIT_DIRECTORIES].sort()) ||
    files.length !== 4 ||
    !files.includes("HEAD") ||
    !files.includes("config")
  )
    throw new Error("Incomplete frozen Git layout");
  const pack = files.find((name) => name.endsWith(".pack"));
  if (pack === undefined || !files.includes(`${pack.slice(0, -5)}.idx`)) throw new Error("Incomplete frozen pack pair");
  if (
    (await file(join(gitDirectory, "config"), 1024)).toString("utf8") !== CONFIG ||
    (await file(join(gitDirectory, "HEAD"), 1024)).toString("utf8") !== HEAD
  )
    throw new Error("Frozen Git configuration changed");
}

/**
 * Host-only export, never an inspection tool. No source refs/config/hooks are used by object commands.
 * A supported source is a complete local SHA-1 repository without worktree/alternate/promisor indirection.
 * All failures (including resource limits) are explicit; only this invocation's new child is removed.
 */
export async function createFrozenReviewCorpus(
  input: CreateFrozenReviewCorpusInput,
): Promise<FrozenReviewCorpusManifest> {
  record(input);
  keys(input, [
    "sourceRepository",
    "destinationDirectory",
    "repositoryId",
    "headSha",
    "baseSha",
    "mergeBaseSha",
    "ci",
    "pullRequest",
    "forbiddenCommitIds",
    "signal",
    "deadlineMs",
  ]);
  if (input.signal !== undefined && typeof input.signal !== "object") throw new Error("signal must be an AbortSignal");
  if (input.deadlineMs !== undefined && (!Number.isSafeInteger(input.deadlineMs) || input.deadlineMs <= 0))
    throw new Error("deadlineMs must be a positive safe integer");
  checkControl(input.signal, input.deadlineMs);
  metadata(input.repositoryId, input.headSha, input.baseSha, input.mergeBaseSha, input.ci);
  if (Object.hasOwn(input, "pullRequest")) validatePullRequest(input.pullRequest);
  if (input.forbiddenCommitIds !== undefined && !Array.isArray(input.forbiddenCommitIds))
    throw new Error("forbiddenCommitIds must be an array");
  const forbidden = [...(input.forbiddenCommitIds ?? [])];
  for (const sha of forbidden) oid(sha);
  input = Object.freeze({
    ...input,
    ci: freeze(JSON.parse(canonical(input.ci)) as FrozenReviewCi),
    ...(input.pullRequest === undefined
      ? {}
      : {
          pullRequest: freeze(JSON.parse(canonical(input.pullRequest)) as FrozenReviewPullRequest),
        }),
  });
  const sourceRepository = await directory(input.sourceRepository);
  checkControl(input.signal, input.deadlineMs);
  const source = await sourceGitDirectory(sourceRepository, input.signal, input.deadlineMs);
  const parent = await directory(input.destinationDirectory, true);
  checkControl(input.signal, input.deadlineMs);
  const within = relative(sourceRepository, parent);
  if (within === "" || (within !== ".." && !within.startsWith("../") && !isAbsolute(within)))
    throw new Error("Destination must not mutate the source repository");
  const corpusDirectory = await mkdtemp(join(parent, "frozen-review-"));
  const gitDirectory = join(corpusDirectory, "objects.git");
  const manifestPath = join(corpusDirectory, "manifest.json");
  const context = { gitDirectory, signal: input.signal, deadlineMs: input.deadlineMs };
  try {
    checkControl(input.signal, input.deadlineMs);
    await chmod(corpusDirectory, 0o700);
    await git(context, ["init", "--bare", "--template=", "--object-format=sha1", gitDirectory]);
    checkControl(input.signal, input.deadlineMs);
    await chmod(gitDirectory, 0o700);
    for (const name of GIT_DIRECTORIES) {
      checkControl(input.signal, input.deadlineMs);
      await chmod(join(gitDirectory, name), 0o700);
    }
    checkControl(input.signal, input.deadlineMs);
    await writeFile(join(gitDirectory, "config"), CONFIG, { mode: 0o600 });
    checkControl(input.signal, input.deadlineMs);
    await writeFile(join(gitDirectory, "HEAD"), HEAD, { mode: 0o600 });
    await validateSourceConfig(context, source);
    const sourceContext = {
      gitDirectory,
      sourceObjects: join(source, "objects"),
      signal: input.signal,
      deadlineMs: input.deadlineMs,
    };
    const roots = [input.headSha, input.baseSha, input.mergeBaseSha];
    for (const sha of roots) {
      checkControl(input.signal, input.deadlineMs);
      if ((await objectType(sourceContext, sha)) !== "commit") throw new Error("Allowed roots must be commit objects");
    }
    const mergeBases = objectIds(
      (await git(sourceContext, ["merge-base", "--all", input.headSha, input.baseSha])).bytes,
    );
    checkControl(input.signal, input.deadlineMs);
    if (!mergeBases.includes(input.mergeBaseSha))
      throw new Error("mergeBaseSha is not a merge base of the exact head and base");
    const ids = await closure(sourceContext, roots);
    checkControl(input.signal, input.deadlineMs);
    const allowed = new Set(ids);
    if (forbidden.some((sha) => allowed.has(sha)))
      throw new Error("Allowed roots are contaminated by a forbidden object or ancestor");
    const pack = await packObjectsQueue.run(sourceContext, () =>
      git(sourceContext, ["pack-objects", "--stdout", "--no-reuse-delta", "--no-reuse-object"], {
        input: Buffer.from(`${ids.join("\n")}\n`, "ascii"),
        maxBytes: PACK_BYTES,
      }),
    );
    checkControl(input.signal, input.deadlineMs);
    // No --revs, --all, clone, refs, reflogs, alternates, thin pack or implicit source object discovery.
    await git(context, ["index-pack", "--stdin", "--strict"], { input: pack.bytes });
    checkControl(input.signal, input.deadlineMs);
    const unsigned = {
      version: 1 as const,
      repositoryId: input.repositoryId,
      headSha: input.headSha,
      baseSha: input.baseSha,
      mergeBaseSha: input.mergeBaseSha,
      staticCI: input.ci,
      ...(input.pullRequest === undefined ? {} : { pullRequest: input.pullRequest }),
      objectIds: ids,
      corpusDirectory,
      gitDirectory,
      manifestPath,
    };
    const manifest: FrozenReviewCorpusManifest = { ...unsigned, manifestDigest: hash(canonical(unsigned)) };
    const serialized = canonical(manifest);
    if (Buffer.byteLength(serialized) + 1 > OUTPUT_BYTES) throw new Error("Manifest exceeds its byte limit");
    await validateGitLayout(gitDirectory);
    await verifyObjects(context, manifest);
    checkControl(input.signal, input.deadlineMs);
    checkControl(input.signal, input.deadlineMs);
    await writeFile(manifestPath, `${serialized}\n`, { flag: "wx", mode: 0o400 });
    for (const name of await readdir(join(gitDirectory, "objects/pack"))) {
      checkControl(input.signal, input.deadlineMs);
      await chmod(join(gitDirectory, "objects/pack", name), 0o400);
    }
    checkControl(input.signal, input.deadlineMs);
    await chmod(join(gitDirectory, "config"), 0o400);
    checkControl(input.signal, input.deadlineMs);
    await chmod(join(gitDirectory, "HEAD"), 0o400);
    for (const name of [...GIT_DIRECTORIES].reverse()) {
      checkControl(input.signal, input.deadlineMs);
      await chmod(join(gitDirectory, name), 0o500);
    }
    checkControl(input.signal, input.deadlineMs);
    await chmod(gitDirectory, 0o500);
    return freeze(manifest);
  } catch (error) {
    // Restore traversal/write permission only on directories created inside this invocation's private child.
    if (await exists(gitDirectory)) {
      await chmod(gitDirectory, 0o700);
      for (const name of GIT_DIRECTORIES) {
        if (await exists(join(gitDirectory, name))) await chmod(join(gitDirectory, name), 0o700);
      }
    }
    await rm(corpusDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function loadManifest(input: FrozenReviewCorpusManifest | string): Promise<FrozenReviewCorpusManifest> {
  const path = typeof input === "string" ? resolve(input) : input.manifestPath;
  if (typeof path !== "string" || basename(path) !== "manifest.json")
    throw new Error("Expected a host-provided manifest.json path");
  const corpusDirectory = await directory(dirname(path), true);
  if (!basename(corpusDirectory).startsWith("frozen-review-")) throw new Error("Invalid corpus directory");
  const parsed: unknown = JSON.parse((await file(path, OUTPUT_BYTES)).toString("utf8"));
  record(parsed);
  keys(parsed, [
    "version",
    "repositoryId",
    "headSha",
    "baseSha",
    "mergeBaseSha",
    "staticCI",
    "pullRequest",
    "objectIds",
    "corpusDirectory",
    "gitDirectory",
    "manifestPath",
    "manifestDigest",
  ]);
  metadata(parsed.repositoryId, parsed.headSha, parsed.baseSha, parsed.mergeBaseSha, parsed.staticCI);
  if (Object.hasOwn(parsed, "pullRequest")) validatePullRequest(parsed.pullRequest);
  if (
    parsed.version !== 1 ||
    parsed.corpusDirectory !== corpusDirectory ||
    parsed.gitDirectory !== join(corpusDirectory, "objects.git") ||
    parsed.manifestPath !== path ||
    !Array.isArray(parsed.objectIds) ||
    parsed.objectIds.length === 0 ||
    typeof parsed.manifestDigest !== "string" ||
    !DIGEST.test(parsed.manifestDigest)
  )
    throw new Error("Invalid corpus manifest");
  for (const sha of parsed.objectIds) oid(sha);
  const ids = parsed.objectIds as string[];
  if (ids.some((sha, index) => index > 0 && sha <= (ids[index - 1] as string)))
    throw new Error("Manifest objects must be unique and sorted");
  const { manifestDigest, ...unsigned } = parsed;
  if (manifestDigest !== hash(canonical(unsigned))) throw new Error("Manifest digest mismatch");
  if (typeof input !== "string" && canonical(input) !== canonical(parsed))
    throw new Error("Manifest handle differs from stored manifest");
  const manifest = parsed as unknown as FrozenReviewCorpusManifest;
  await validateGitLayout(manifest.gitDirectory);
  await verifyObjects({ gitDirectory: manifest.gitDirectory, signal: undefined, deadlineMs: undefined }, manifest);
  return freeze(manifest);
}

// Only derived read output is cached in process memory; the corpus and mounted filesystem are never written.
// One bounded output avoids unbounded per-corpus/request cache growth.
let cachedOutput: { key: string; output: GitOutput } | undefined;

export const frozenInspectionUsageCodes = [
  "object_outside_frozen_closure",
  "blob_requires_blob_oid",
  "tree_requires_tree_or_commit_oid",
  "history_requires_allowed_root",
  "diff_requires_commit_oids",
  "offset_exceeds_complete_output",
] as const;
export type FrozenInspectionUsageCode = (typeof frozenInspectionUsageCodes)[number];

/** A valid, in-scope tool call that selected the wrong frozen object; never an integrity bypass. */
export class FrozenReviewInspectionUsageError extends Error {
  constructor(readonly code: FrozenInspectionUsageCode) {
    super(
      {
        object_outside_frozen_closure: "Object is outside the frozen allowed closure",
        blob_requires_blob_oid: "blob requires a blob OID; inspect a tree to obtain a blob OID",
        tree_requires_tree_or_commit_oid: "tree requires a commit or tree OID",
        history_requires_allowed_root: "history requires an explicit allowed root",
        diff_requires_commit_oids: "diff requires commit OIDs",
        offset_exceeds_complete_output: "Byte offset exceeds complete output size",
      }[code],
    );
    this.name = "FrozenReviewInspectionUsageError";
  }
}

/**
 * Inside an ALREADY confined process, bind the first argument from host state, never from model arguments.
 * This is not a host execution broker or a filesystem sandbox. Host mount boundaries protect other data.
 * Metadata/tree/history/diff are complete byte streams capped at 8 MiB (otherwise failure), paged at <=64 KiB.
 * Blob pages retain raw bytes and stream/hash the entire blob, capped at 128 MiB (otherwise failure).
 */
export async function inspectFrozenReviewCorpus(
  corpus: FrozenReviewCorpusManifest | string,
  request: FrozenReviewInspection,
): Promise<FrozenReviewInspectionResult> {
  return inspectVerifiedRequest(() => loadManifest(corpus), request);
}

/** Host-only validation scope: verify the immutable closure before and after a bounded set of page reads. */
export async function withFrozenReviewCorpusInspection<T>(
  corpus: FrozenReviewCorpusManifest | string,
  use: (inspect: (request: FrozenReviewInspection) => Promise<FrozenReviewInspectionResult>) => Promise<T>,
): Promise<T> {
  const manifest = await loadManifest(corpus);
  let active = true;
  const inFlight = new Set<Promise<FrozenReviewInspectionResult>>();
  let outcome: { readonly success: true; readonly value: T } | { readonly success: false; readonly error: unknown };
  try {
    const value = await use((request) => {
      if (!active) throw new Error("Frozen inspection scope has ended");
      const result = inspectVerifiedRequest(async () => manifest, request);
      inFlight.add(result);
      void result.finally(() => inFlight.delete(result)).catch(() => {});
      return result;
    });
    outcome = { success: true, value };
  } catch (error) {
    outcome = { success: false, error };
  }
  active = false;
  await Promise.allSettled(inFlight);
  // Even a rejected citation or a thrown callback cannot bypass the postcheck.
  // A changed corpus invalidates every inspection result from this scope.
  const verified = await loadManifest(corpus);
  if (verified.manifestDigest !== manifest.manifestDigest)
    throw new Error("Frozen inspection corpus changed during scoped validation");
  if (!outcome.success) throw outcome.error;
  return outcome.value;
}

async function inspectVerifiedRequest(
  verifiedManifest: () => Promise<FrozenReviewCorpusManifest>,
  request: FrozenReviewInspection,
): Promise<FrozenReviewInspectionResult> {
  record(request);
  request = Object.freeze({ ...request });
  const fields: Record<string, readonly string[]> = {
    metadata: ["op", "offset", "limit"],
    tree: ["op", "sha", "recursive", "offset", "limit"],
    blob: ["op", "sha", "offset", "limit"],
    history: ["op", "sha", "offset", "limit"],
    diff: ["op", "baseSha", "headSha", "offset", "limit"],
  };
  if (!Object.hasOwn(fields, request.op)) throw new Error("Unsupported inspection operation");
  keys(request, fields[request.op] as readonly string[]);
  if (
    (request.offset !== undefined && typeof request.offset !== "number") ||
    (request.limit !== undefined && typeof request.limit !== "number")
  )
    throw new Error("Byte page fields must be numbers");
  const offset = request.offset ?? 0;
  const limit = request.limit ?? PAGE_BYTES;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_BYTES) {
    throw new Error("Invalid byte page: offset >= 0 and 1 <= limit <= 65536 are required");
  }
  if (request.op === "tree" && request.recursive !== undefined && typeof request.recursive !== "boolean")
    throw new Error("recursive must be boolean");
  const requestedIds =
    request.op === "metadata" ? [] : request.op === "diff" ? [request.baseSha, request.headSha] : [request.sha];
  for (const sha of requestedIds) oid(sha);
  const manifest = await verifiedManifest();
  const allowed = new Set(manifest.objectIds);
  for (const sha of requestedIds) {
    if (!allowed.has(sha)) throw new FrozenReviewInspectionUsageError("object_outside_frozen_closure");
  }
  const context = { gitDirectory: manifest.gitDirectory, signal: undefined, deadlineMs: undefined };
  let args: string[];
  let format: FrozenReviewInspectionResult["format"];
  const sha = request.op === "metadata" ? manifest.headSha : request.op === "diff" ? request.headSha : request.sha;
  switch (request.op) {
    case "metadata":
      args = [];
      format = "canonical-metadata";
      break;
    case "blob":
      if ((await objectType(context, sha)) !== "blob")
        throw new FrozenReviewInspectionUsageError("blob_requires_blob_oid");
      args = ["cat-file", "blob", sha];
      format = "raw-blob";
      break;
    case "tree": {
      const type = await objectType(context, sha);
      if (type !== "commit" && type !== "tree")
        throw new FrozenReviewInspectionUsageError("tree_requires_tree_or_commit_oid");
      args = ["ls-tree", "-z", "--full-tree", ...(request.recursive === false ? [] : ["-r", "-t"]), sha];
      format = "git-ls-tree-z";
      break;
    }
    case "history":
      if (![manifest.headSha, manifest.baseSha, manifest.mergeBaseSha].includes(sha))
        throw new FrozenReviewInspectionUsageError("history_requires_allowed_root");
      args = [
        "log",
        "--topo-order",
        "--format=raw",
        "--encoding=none",
        "--no-decorate",
        "--no-notes",
        "--no-show-signature",
        "--no-color",
        sha,
        "--",
      ];
      format = "git-log-raw";
      break;
    case "diff":
      for (const commit of requestedIds) {
        if ((await objectType(context, commit)) !== "commit")
          throw new FrozenReviewInspectionUsageError("diff_requires_commit_oids");
      }
      args = [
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
        request.baseSha,
        request.headSha,
        "--",
      ];
      format = "git-binary-diff";
      break;
  }
  let output: GitOutput;
  let bytes: Buffer;
  if (request.op === "metadata") {
    // Public evidence only. Filesystem bindings and object-store paths never enter model metadata.
    const data = Buffer.from(
      canonical({
        version: manifest.version,
        repositoryId: manifest.repositoryId,
        headSha: manifest.headSha,
        baseSha: manifest.baseSha,
        mergeBaseSha: manifest.mergeBaseSha,
        staticCI: manifest.staticCI,
        ...(manifest.pullRequest === undefined ? {} : { pullRequest: manifest.pullRequest }),
        objectCount: manifest.objectIds.length,
        manifestDigest: manifest.manifestDigest,
      }),
      "utf8",
    );
    if (data.length > OUTPUT_BYTES) throw new Error("Metadata exceeds its output byte limit");
    output = { bytes: data, totalBytes: data.length, digest: hash(data) };
    bytes = data.subarray(offset, offset + limit);
  } else if (request.op === "blob") {
    output = await git(context, args, { maxBytes: PACK_BYTES, page: { offset, limit } });
    bytes = output.bytes;
  } else {
    const key = canonical([manifest.manifestDigest, args]);
    if (cachedOutput?.key === key) output = cachedOutput.output;
    else {
      output = await git(context, args, request.op === "history" ? { maxBytes: HISTORY_BYTES } : undefined);
      cachedOutput = { key, output };
    }
    bytes = output.bytes.subarray(offset, offset + limit);
  }
  if (offset > output.totalBytes) throw new FrozenReviewInspectionUsageError("offset_exceeds_complete_output");
  return freeze({
    op: request.op,
    sha,
    ...(request.op === "diff" ? { baseSha: request.baseSha } : {}),
    manifestDigest: manifest.manifestDigest,
    encoding: "base64" as const,
    format,
    data: bytes.toString("base64"),
    digest: output.digest,
    page: {
      offset,
      limit,
      returnedBytes: bytes.length,
      totalBytes: output.totalBytes,
      nextOffset: offset + bytes.length < output.totalBytes ? offset + bytes.length : null,
    },
  });
}
