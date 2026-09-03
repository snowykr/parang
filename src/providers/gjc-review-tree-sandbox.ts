import { existsSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnNativeSandbox } from "../runtime/native-child-process.js";
import { GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2, type TreeProtocolLimitsV2 } from "./gjc-review-tree-protocol.js";

export type GjcReviewTreeSandboxViolation =
  | "unsupported_platform"
  | "bwrap_unavailable"
  | "namespace_unavailable"
  | "invalid_input"
  | "invalid_ipc_fd"
  | "invalid_worker"
  | "invalid_runtime_mount"
  | "missing_root"
  | "symlink_root"
  | "state_root_not_private"
  | "ambiguous_state_owner";

export class GjcReviewTreeSandboxError extends Error {
  readonly diagnosticCode = "sandbox_violation" as const;
  constructor(
    readonly reason: GjcReviewTreeSandboxViolation,
    message: string,
  ) {
    super(`review tree sandbox violation: ${message}`);
    this.name = "GjcReviewTreeSandboxError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class GjcReviewTreeSandboxLifecycleError extends Error {
  readonly diagnosticCode = "sandbox_lifecycle_failure" as const;
  constructor(
    readonly lifecycleError: unknown,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    const message = lifecycleError instanceof Error ? lifecycleError.message : String(lifecycleError);
    super(
      `review tree sandbox lifecycle failed: ${message}; worker exit ${exitCode}${stderr.trim() ? `; worker stderr: ${stderr.trim().slice(0, 8_000)}` : ""}`,
    );
    this.name = "GjcReviewTreeSandboxLifecycleError";
    this.cause = lifecycleError;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface GjcReviewTreeAuthorityTupleV2 {
  readonly authorityDigest: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly presetId: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
}

/** The host-owned launch input. No credential, host database or arbitrary path is accepted. */
export interface GjcReviewTreeSandboxInput {
  readonly treeId: string;
  readonly authorityTuple: GjcReviewTreeAuthorityTupleV2;
  readonly snapshotDigest: string;
  readonly readOnlyWorktreePath: string;
  readonly readOnlyFactsPath: string;
  readonly writableSdkStatePath: string;
  readonly brokerFd: 3;
  readonly limits: TreeProtocolLimitsV2 | Partial<TreeProtocolLimitsV2>;
}

export interface GjcReviewTreeSandboxBuildOptions extends GjcReviewTreeSandboxInput {
  readonly bwrapPath?: string;
  readonly workerPath: string;
  /** Private host directory containing the complete worker bundle. */
  readonly workerRootPath?: string;
  readonly runtimePaths: readonly string[];
  /** Arguments passed to the isolated worker entrypoint. */
  readonly workerArgs?: readonly string[];
}

export interface GjcReviewTreeSandboxSpawnOptions {
  readonly stdio: readonly ("ignore" | "pipe")[];
}
export interface GjcReviewTreeSandboxProcess {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly stdio: readonly unknown[];
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  kill(): void;
}
export type GjcReviewTreeSandboxSpawner = (
  argv: string[],
  options: GjcReviewTreeSandboxSpawnOptions,
) => GjcReviewTreeSandboxProcess;

export interface GjcReviewTreeSandboxRunOptions extends GjcReviewTreeSandboxBuildOptions {
  readonly spawn?: GjcReviewTreeSandboxSpawner;
  /** Host owns all fd-3 protocol I/O and must return only after the worker is terminal. */
  readonly brokerLifecycle?: (child: GjcReviewTreeSandboxProcess) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface GjcReviewTreeSandboxResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cancelled: boolean;
  /** Host-observed process terminality. A closed broker is never terminality. */
  readonly observedExit: Readonly<{ readonly exitCode: number; readonly cancelled: boolean }>;
  readonly artifact: Readonly<{ readonly stdoutBytes: number; readonly stderrBytes: number }>;
}

const HEX_DIGEST = /^[0-9a-f]{64}$/i;
const SHA = /^[0-9a-f]{40,64}$/i;
const SAFE_ID = /^[A-Za-z0-9._:@+\-/]{1,256}$/;
const IPC_FD = 3;
const WORKTREE_MOUNT = "/workspace";
const FACTS_MOUNT = "/facts";
const SDK_STATE_MOUNT = "/state";
const WORKER_ROOT_MOUNT = "/worker";
const FILE_WORKER_MOUNT = "/tree-worker.ts";
const BUNDLED_WORKER_ENTRY = `${WORKER_ROOT_MOUNT}/tree-worker.js`;
const FORBIDDEN_PATH_SEGMENTS = new Set([
  "home",
  "config",
  "credentials",
  "credential",
  "secrets",
  "secret",
  "database",
  "db",
  "evidence",
  "workspace",
  "workspaces",
]);

function fail(reason: GjcReviewTreeSandboxViolation, message: string): never {
  throw new GjcReviewTreeSandboxError(reason, message);
}
function boundedPath(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4_096 ||
    value.includes("\0") ||
    !value.startsWith("/")
  )
    fail("invalid_input", `${label} must be an absolute NUL-free path`);
  if (value === "/") fail("invalid_input", `${label} cannot be the host root`);
  const segments = value.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === ".."))
    fail("invalid_input", `${label} contains a dot segment`);
  return value.replace(/\/+$/, "");
}
function safeId(value: unknown, label: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value)) fail("invalid_input", `${label} is not a bounded identity`);
  return value;
}
function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !HEX_DIGEST.test(value)) fail("invalid_input", `${label} must be a SHA-256 digest`);
  return value.toLowerCase();
}
function authorityTuple(value: unknown): GjcReviewTreeAuthorityTupleV2 {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail("invalid_input", "authorityTuple must be an object");
  const source = value as Record<string, unknown>;
  const optional = Object.hasOwn(source, "policyDigest");
  const allowed = optional
    ? [
        "authorityDigest",
        "repositoryId",
        "pullRequestNumber",
        "headSha",
        "baseSha",
        "presetId",
        "reviewConfigId",
        "policyDigest",
      ]
    : ["authorityDigest", "repositoryId", "pullRequestNumber", "headSha", "baseSha", "presetId", "reviewConfigId"];
  const actual = Object.keys(source);
  if (actual.length !== allowed.length || actual.some((key) => !allowed.includes(key)))
    fail("invalid_input", "authorityTuple must be closed");
  if (!Number.isSafeInteger(source.pullRequestNumber) || (source.pullRequestNumber as number) < 1)
    fail("invalid_input", "authorityTuple.pullRequestNumber is invalid");
  return Object.freeze({
    authorityDigest: digest(source.authorityDigest, "authorityTuple.authorityDigest"),
    repositoryId: safeId(source.repositoryId, "authorityTuple.repositoryId"),
    pullRequestNumber: source.pullRequestNumber as number,
    headSha: (() => {
      const value = source.headSha;
      if (typeof value !== "string" || !SHA.test(value)) fail("invalid_input", "authorityTuple.headSha is invalid");
      return value.toLowerCase();
    })(),
    baseSha: (() => {
      const value = source.baseSha;
      if (typeof value !== "string" || !SHA.test(value)) fail("invalid_input", "authorityTuple.baseSha is invalid");
      return value.toLowerCase();
    })(),
    presetId: safeId(source.presetId, "authorityTuple.presetId"),
    reviewConfigId: safeId(source.reviewConfigId, "authorityTuple.reviewConfigId"),
    ...(optional ? { policyDigest: digest(source.policyDigest, "authorityTuple.policyDigest") } : {}),
  });
}
function validateInput(input: GjcReviewTreeSandboxInput): TreeProtocolLimitsV2 {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    fail("invalid_input", "sandbox input must be an object");
  safeId(input.treeId, "treeId");
  authorityTuple(input.authorityTuple);
  digest(input.snapshotDigest, "snapshotDigest");
  boundedPath(input.readOnlyWorktreePath, "readOnlyWorktreePath");
  boundedPath(input.readOnlyFactsPath, "readOnlyFactsPath");
  boundedPath(input.writableSdkStatePath, "writableSdkStatePath");
  if (
    input.readOnlyWorktreePath === input.writableSdkStatePath ||
    input.readOnlyFactsPath === input.writableSdkStatePath
  )
    fail("invalid_input", "SDK state must not overlap read-only roots");
  if (input.brokerFd !== IPC_FD) fail("invalid_ipc_fd", "only fd 3 is permitted for sandbox control");
  const limits = { ...GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2, ...input.limits };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) fail("invalid_input", `limits.${key} must be a positive integer`);
  }
  return limits;
}
function validateRoot(path: string, label: string, writable: boolean): void {
  const normalized = boundedPath(path, label);
  if (!existsSync(normalized)) fail("missing_root", `${label} does not exist`);
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(normalized);
  } catch (error) {
    fail("missing_root", `${label} cannot be inspected: ${String(error)}`);
  }
  if (stats.isSymbolicLink()) fail("symlink_root", `${label} cannot be a symlink`);
  if (!stats.isDirectory()) fail("invalid_input", `${label} must be a directory`);
  const uid = process.getuid?.();
  if (writable && ((uid !== undefined && stats.uid !== uid) || (stats.mode & 0o077) !== 0))
    fail("state_root_not_private", `${label} must be owner-only (0700 or stricter)`);
}
function validateRuntimePaths(paths: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of paths) {
    const path = boundedPath(value, "runtime mount");
    if (path === "/tmp" || path.startsWith("/tmp/"))
      fail("invalid_runtime_mount", `runtime mount cannot use writable tmpfs: ${path}`);
    const segments = path.split("/").filter(Boolean);
    if (segments.some((segment) => FORBIDDEN_PATH_SEGMENTS.has(segment)))
      fail("invalid_runtime_mount", `runtime mount is outside the runtime-only set: ${path}`);
    if (seen.has(path)) fail("invalid_runtime_mount", `runtime mount is duplicated: ${path}`);
    seen.add(path);
    result.push(path);
  }
  return result;
}
function validateBundledWorkerEntry(rootPath: string): void {
  const entryPath = join(rootPath, "tree-worker.js");
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(entryPath);
  } catch (error) {
    fail("invalid_worker", `bundled worker entry cannot be inspected: ${String(error)}`);
  }
  if (stats.isSymbolicLink() || !stats.isFile() || (stats.mode & 0o077) !== 0)
    fail("invalid_worker", `bundled worker entry is not a private regular file: ${entryPath}`);
}
function normalizedBuildOptions(input: GjcReviewTreeSandboxBuildOptions): {
  readonly limits: TreeProtocolLimitsV2;
  readonly bwrapPath: string;
  readonly runtimePaths: readonly string[];
} {
  const limits = validateInput(input);
  const bwrapPath = input.bwrapPath ?? "bwrap";
  if (typeof bwrapPath !== "string" || bwrapPath.length === 0 || bwrapPath.includes("\0") || bwrapPath.startsWith("--"))
    fail("bwrap_unavailable", "bwrapPath is invalid");
  if (typeof input.workerPath !== "string" || input.workerPath.length === 0 || input.workerPath.includes("\0"))
    fail("invalid_worker", "workerPath is invalid");
  boundedPath(input.workerPath, "workerPath");
  if (input.workerRootPath !== undefined) {
    if (
      typeof input.workerRootPath !== "string" ||
      input.workerRootPath.length === 0 ||
      input.workerRootPath.includes("\0")
    )
      fail("invalid_worker", "workerRootPath is invalid");
    boundedPath(input.workerRootPath, "workerRootPath");
  }
  return { limits, bwrapPath, runtimePaths: validateRuntimePaths(input.runtimePaths) };
}
function spawnStdio(): GjcReviewTreeSandboxSpawnOptions["stdio"] {
  const stdio: Array<"ignore" | "pipe"> = ["ignore", "pipe", "pipe"];
  while (stdio.length <= IPC_FD) stdio.push("ignore");
  stdio[IPC_FD] = "pipe";
  return stdio;
}

/** Builds bwrap argv with isolated runtime/worktree/facts/state/bundle mounts and one host control fd. */
export function buildGjcReviewTreeSandboxArgv(input: GjcReviewTreeSandboxBuildOptions): string[] {
  const { bwrapPath, runtimePaths } = normalizedBuildOptions(input);
  validateRoot(input.readOnlyWorktreePath, "readOnlyWorktreePath", false);
  validateRoot(input.readOnlyFactsPath, "readOnlyFactsPath", false);
  validateRoot(input.writableSdkStatePath, "writableSdkStatePath", true);
  const argv = [bwrapPath, "--die-with-parent", "--new-session", "--unshare-all", "--clearenv", "--cap-drop", "ALL"];
  for (const path of runtimePaths) argv.push("--ro-bind", path, path);
  if (input.workerRootPath !== undefined) {
    validateRoot(input.workerRootPath, "workerRootPath", true);
    validateBundledWorkerEntry(input.workerRootPath);
  }
  // The single-file form is intentionally retained only as a narrow argv
  // construction fixture; production launcher calls always provide a root.
  const workerMountArgs =
    input.workerRootPath === undefined
      ? ["--ro-bind", input.workerPath, FILE_WORKER_MOUNT]
      : [
          "--ro-bind",
          input.workerRootPath,
          WORKER_ROOT_MOUNT,
          "--ro-bind",
          `${input.workerRootPath}/native`,
          "/native",
        ];
  const workerEntry = input.workerRootPath === undefined ? FILE_WORKER_MOUNT : BUNDLED_WORKER_ENTRY;
  const workerArgs = input.workerArgs ?? [
    input.treeId,
    input.snapshotDigest,
    String(input.authorityTuple.authorityDigest),
    String(input.brokerFd),
  ];
  if (
    workerArgs.some((value) => typeof value !== "string" || value.includes("\0") || value.length > 256 * 1024) ||
    workerArgs.reduce((total, value) => total + value.length, 0) > 512 * 1024
  )
    fail("invalid_input", "worker arguments are invalid");
  argv.push(
    ...workerMountArgs,
    "--ro-bind",
    input.readOnlyWorktreePath,
    WORKTREE_MOUNT,
    "--ro-bind",
    input.readOnlyFactsPath,
    FACTS_MOUNT,
    "--bind",
    input.writableSdkStatePath,
    SDK_STATE_MOUNT,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--chdir",
    input.workerRootPath === undefined ? WORKTREE_MOUNT : WORKER_ROOT_MOUNT,
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    SDK_STATE_MOUNT,
    "--setenv",
    "XDG_CONFIG_HOME",
    "/tmp/config",
    "--setenv",
    "GJC_CONFIG_DIR",
    "service-agent",
    "--setenv",
    "GJC_REVIEW_TREE_WORKTREE",
    WORKTREE_MOUNT,
    "--setenv",
    "GJC_REVIEW_TREE_FACTS",
    FACTS_MOUNT,
    "--setenv",
    "GJC_REVIEW_TREE_STATE",
    SDK_STATE_MOUNT,
    "--setenv",
    "GJC_REVIEW_TREE_BROKER_FD",
    String(IPC_FD),
    "--setenv",
    "LANG",
    "C",
    "--setenv",
    "LC_ALL",
    "C",
    runtimePaths[0]!,
    workerEntry,
    ...workerArgs,
  );
  void input.limits;
  return argv;
}

export function preflightGjcReviewTreeSandbox(input: GjcReviewTreeSandboxBuildOptions): void {
  normalizedBuildOptions(input);
  if (process.platform !== "linux") fail("unsupported_platform", "review tree sandbox requires Linux");
  validateRoot(input.readOnlyWorktreePath, "readOnlyWorktreePath", false);
  validateRoot(input.readOnlyFactsPath, "readOnlyFactsPath", false);
  validateRoot(input.writableSdkStatePath, "writableSdkStatePath", true);
  if (input.workerRootPath !== undefined) {
    validateRoot(input.workerRootPath, "workerRootPath", true);
    validateBundledWorkerEntry(input.workerRootPath);
  }
  if (input.workerRootPath === undefined && !existsSync(input.workerPath))
    fail("invalid_worker", `worker does not exist: ${input.workerPath}`);
  if (Bun.which(input.bwrapPath ?? "bwrap") === null)
    fail("bwrap_unavailable", `bwrap is unavailable: ${input.bwrapPath ?? "bwrap"}`);
}

export function probeGjcReviewTreeSandboxNamespace(input: GjcReviewTreeSandboxBuildOptions): void {
  preflightGjcReviewTreeSandbox(input);
  const result = Bun.spawnSync(buildGjcReviewTreeSandboxArgv({ ...input, workerPath: input.workerPath }), {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0)
    fail(
      "namespace_unavailable",
      `bwrap namespace probe failed${result.stderr.toString().trim() ? `: ${result.stderr.toString().trim().slice(0, 2_000)}` : ""}`,
    );
}

const defaultSpawn: GjcReviewTreeSandboxSpawner = (argv, options) => {
  if (options.stdio.length <= IPC_FD || options.stdio[IPC_FD] !== "pipe")
    throw new Error("review tree sandbox requires its broker descriptor");
  const child = spawnNativeSandbox(argv);
  return {
    pid: child.pid,
    stdout: child.stdout,
    stderr: child.stderr,
    stdio: [null, child.stdout, child.stderr, child.brokerFd],
    exited: child.exited,
    get exitCode() {
      return child.exitCode;
    },
    kill: () => {
      child.kill();
    },
  };
};

/** Executes one tree runtime. There is deliberately no unsandboxed fallback. */
export async function runGjcReviewTreeSandbox(
  input: GjcReviewTreeSandboxRunOptions,
  spawnOverride?: GjcReviewTreeSandboxSpawner,
): Promise<GjcReviewTreeSandboxResult> {
  preflightGjcReviewTreeSandbox(input);
  const child = (spawnOverride ?? input.spawn ?? defaultSpawn)(buildGjcReviewTreeSandboxArgv(input), {
    stdio: spawnStdio(),
  });
  let cancelled = input.signal?.aborted === true;
  const cancel = () => {
    cancelled = true;
    child.kill();
  };
  input.signal?.addEventListener("abort", cancel, { once: true });
  const process = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));
  const timeout =
    input.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          cancelled = true;
          child.kill();
        }, input.timeoutMs);
  try {
    let lifecycleError: unknown;
    if (input.brokerLifecycle !== undefined) {
      try {
        await input.brokerLifecycle(child);
      } catch (error) {
        lifecycleError = error;
        cancelled = true;
        child.kill();
      }
    }
    // Always await the actual subprocess. fd-3 closure, a protocol failure,
    // cancellation and timeout only request termination; none is terminal fact.
    const settled = await process;
    const exitCode = settled.exitCode < 0 && cancelled ? 143 : settled.exitCode;
    if (lifecycleError !== undefined)
      throw new GjcReviewTreeSandboxLifecycleError(lifecycleError, exitCode, settled.stderr);
    return {
      exitCode,
      stdout: settled.stdout,
      stderr: settled.stderr,
      cancelled,
      observedExit: Object.freeze({ exitCode, cancelled }),
      artifact: Object.freeze({
        stdoutBytes: Buffer.byteLength(settled.stdout),
        stderrBytes: Buffer.byteLength(settled.stderr),
      }),
    };
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    input.signal?.removeEventListener("abort", cancel);
  }
}

/** A conservative cleanup classification; ambiguous or live state is retained. */
export function classifyGjcReviewTreeSandboxState(
  path: string,
  owner: { readonly pid?: number; readonly heartbeatAt?: number },
): "live" | "stale" | "ambiguous" | "gone" {
  const normalized = boundedPath(path, "state path");
  if (!existsSync(normalized)) return "gone";
  try {
    const stats = statSync(normalized);
    if (!stats.isDirectory()) return "ambiguous";
  } catch {
    return "ambiguous";
  }
  if (owner.pid !== undefined) {
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return "ambiguous";
    try {
      process.kill(owner.pid, 0);
      return "live";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return "ambiguous";
    }
  }
  if (owner.heartbeatAt !== undefined && (!Number.isFinite(owner.heartbeatAt) || owner.heartbeatAt > Date.now()))
    return "ambiguous";
  return "stale";
}

/** Creates a private state root without following a symlink. */
export function createGjcReviewTreeStateRoot(path: string): void {
  const normalized = boundedPath(path, "writableSdkStatePath");
  if (existsSync(normalized)) validateRoot(normalized, "writableSdkStatePath", true);
  else {
    mkdirSync(normalized, { recursive: true, mode: 0o700 });
    validateRoot(normalized, "writableSdkStatePath", true);
  }
}
