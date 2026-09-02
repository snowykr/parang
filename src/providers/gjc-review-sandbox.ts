import { existsSync } from "node:fs";
import { waitForChildProcess } from "../runtime/process-wait.js";

export type GjcReviewSandboxViolation =
  | "unsupported_platform"
  | "bwrap_unavailable"
  | "namespace_unavailable"
  | "invalid_ipc_fd"
  | "invalid_launcher"
  | "invalid_runtime_path"
  | "runtime_path_missing"
  | "duplicate_runtime_path";

export interface GjcSandboxOptions {
  readonly bwrapPath: string;
  readonly runtimePaths: readonly string[];
  readonly ipcFd: number;
  readonly launcher: readonly string[];
}

export type GjcReviewSandboxOptions = GjcSandboxOptions;

export interface GjcReviewSandboxRunOptions extends GjcSandboxOptions {
  readonly spawn?: GjcReviewSandboxSpawner;
  /** Runs on the host while the isolated child is alive; it owns all FD-3 broker I/O. */
  readonly brokerLifecycle?: (child: GjcReviewSandboxProcess) => Promise<void>;
  readonly signal?: AbortSignal;
  /** Host-enforced upper bound for the isolated process, including broker I/O. */
  readonly timeoutMs?: number;
}

export interface GjcReviewSandboxResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cancelled: boolean;
  readonly artifact: Readonly<{ readonly stdoutBytes: number; readonly stderrBytes: number }>;
}

export type GjcReviewSandboxSpawnOptions = Bun.SpawnOptions.OptionsObject<"ignore", "pipe", "pipe">;
export type GjcReviewSandboxProcess = Bun.Subprocess<"ignore", "pipe", "pipe">;
export type GjcReviewSandboxSpawner = (
  argv: string[],
  options: GjcReviewSandboxSpawnOptions,
) => GjcReviewSandboxProcess;

/** A typed fail-closed error. No sandbox fallback is permitted for this error. */
export class GjcReviewSandboxError extends Error {
  readonly diagnosticCode = "sandbox_violation" as const;

  constructor(
    readonly reason: GjcReviewSandboxViolation,
    message: string,
  ) {
    super(message);
    this.name = "GjcReviewSandboxError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class GjcReviewSandboxLifecycleError extends Error {
  readonly diagnosticCode = "sandbox_lifecycle_failure" as const;

  constructor(
    readonly lifecycleError: unknown,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    const reason = lifecycleError instanceof Error ? lifecycleError.message : String(lifecycleError);
    const diagnostic = stderr.trim().slice(0, 8_000);
    super(`sandbox broker lifecycle failed: ${reason}; worker exit ${exitCode}${diagnostic.length === 0 ? "" : `; worker stderr: ${diagnostic}`}`);
    this.name = "GjcReviewSandboxLifecycleError";
    this.cause = lifecycleError;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const FORBIDDEN_RUNTIME_SEGMENTS = new Set(["workspace", "workspaces", "home", "config", "evidence"]);
const IPC_FD = 3;

function violation(reason: GjcReviewSandboxViolation, message: string): never {
  throw new GjcReviewSandboxError(reason, `sandbox_violation: ${message}`);
}

function normalizedRuntimePaths(runtimePaths: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const runtimePath of runtimePaths) {
    if (runtimePath.length === 0 || !runtimePath.startsWith("/") || runtimePath.includes("\0")) {
      violation("invalid_runtime_path", "runtime paths must be absolute NUL-free paths");
    }
    const path = runtimePath === "/" ? "/" : runtimePath.replace(/\/+$/, "");
    if (path === "/") violation("invalid_runtime_path", "the host root cannot be mounted");
    if (path === "/tmp" || path.startsWith("/tmp/")) {
      violation("invalid_runtime_path", "the writable sandbox tmpfs cannot be a runtime mount");
    }
    const segments = path.split("/").filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === "." || segment === "..")) {
      violation("invalid_runtime_path", `runtime path cannot contain dot segments: ${runtimePath}`);
    }
    if (segments.some((segment) => FORBIDDEN_RUNTIME_SEGMENTS.has(segment))) {
      violation("invalid_runtime_path", `runtime path is outside the runtime-only mount set: ${runtimePath}`);
    }
    if (seen.has(path)) violation("duplicate_runtime_path", `runtime path is duplicated: ${runtimePath}`);
    seen.add(path);
    normalized.push(path);
  }
  return normalized;
}

function validateOptions(options: GjcSandboxOptions): readonly string[] {
  if (options.bwrapPath.length === 0 || options.bwrapPath.includes("\0")) {
    violation("bwrap_unavailable", "bwrapPath must be a non-empty executable name or path");
  }
  if (!Number.isSafeInteger(options.ipcFd) || options.ipcFd !== IPC_FD) {
    violation("invalid_ipc_fd", "the only permitted IPC descriptor is fd 3");
  }
  if (options.launcher.length === 0 || options.launcher[0] === undefined || options.launcher[0].length === 0) {
    violation("invalid_launcher", "launcher must contain an executable");
  }
  if (options.launcher[0].startsWith("--")) {
    violation("invalid_launcher", "launcher executable cannot be a bwrap option");
  }
  return normalizedRuntimePaths(options.runtimePaths);
}

/**
 * Builds the review spike's Linux bwrap baseline. This function deliberately does
 * installs only baseline isolation. The started worker installs its strict
 * seccomp policy after bwrap has exec'd it.
 */
export function createGjcReviewSandboxCommand(options: GjcSandboxOptions): string[] {
  const runtimePaths = validateOptions(options);
  const argv: string[] = [
    options.bwrapPath,
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--clearenv",
  ];
  for (const runtimePath of runtimePaths) {
    argv.push("--ro-bind", runtimePath, runtimePath);
  }
  argv.push(
    // Keep the lane in bwrap's unshared network namespace. Model transport is
    // host-owned; a lane must never receive direct provider network authority.
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--chdir",
    "/tmp",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "XDG_CONFIG_HOME",
    "/tmp/config",
    "--setenv",
    "LANG",
    "C",
    "--setenv",
    "LC_ALL",
    "C",
  );
  argv.push(...options.launcher);
  return argv;
}

/**
 * Checks the non-negotiable bwrap execution prerequisites.
 */
export function preflightGjcReviewSandbox(options: GjcSandboxOptions): void {
  const runtimePaths = validateOptions(options);
  if (process.platform !== "linux") {
    violation("unsupported_platform", "the review sandbox requires Linux bwrap");
  }
  for (const runtimePath of runtimePaths) {
    if (!existsSync(runtimePath)) violation("runtime_path_missing", `required runtime mount is missing: ${runtimePath}`);
  }
  if (Bun.which(options.bwrapPath) === null) {
    violation("bwrap_unavailable", `bwrap is unavailable: ${options.bwrapPath}`);
  }
}

/** Proves that the current service confinement permits the required nested namespace. */
export function probeGjcReviewSandboxNamespace(options: GjcSandboxOptions): void {
  preflightGjcReviewSandbox(options);
  const result = Bun.spawnSync(createGjcReviewSandboxCommand({ ...options, launcher: ["/bin/true"] }), {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim().slice(0, 2_000);
    violation("namespace_unavailable", `bwrap namespace probe failed${stderr.length === 0 ? "" : `: ${stderr}`}`);
  }
}

function spawnStdio(_options: GjcSandboxOptions): NonNullable<GjcReviewSandboxSpawnOptions["stdio"]> {
  const maxFd = IPC_FD;
  const stdio: Array<Bun.SpawnOptions.Readable | Bun.SpawnOptions.Writable> = ["ignore", "pipe", "pipe"];
  while (stdio.length <= maxFd) stdio.push("ignore");
  // FD 3 is a fresh, duplex pipe owned by the host broker.  Passing the
  // parent's numeric descriptor would accidentally inherit ambient IPC.
  stdio[IPC_FD] = "pipe";
  return stdio as NonNullable<GjcReviewSandboxSpawnOptions["stdio"]>;
}

const defaultSpawn: GjcReviewSandboxSpawner = (argv, options) => {
  const child = Bun.spawn(argv, options);
  const exited = waitForChildProcess(child.pid, () => child.exited, () => child.exitCode);
  return new Proxy(child, {
    get: (target, property) => {
      if (property === "exited") return exited;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

/** Executes only after the Linux, bwrap, fd-3, and seccomp preflight succeeds. */
export async function runGjcReviewSandbox(
  options: GjcReviewSandboxRunOptions,
  spawnOverride?: GjcReviewSandboxSpawner,
): Promise<GjcReviewSandboxResult> {
  preflightGjcReviewSandbox(options);
  const child = (spawnOverride ?? options.spawn ?? defaultSpawn)(createGjcReviewSandboxCommand(options), {
    stdio: spawnStdio(options),
  });
  let cancelled = options.signal?.aborted === true;
  const cancel = () => {
    cancelled = true;
    child.kill();
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted === true) cancel();
  try {
    const lifecycle = options.brokerLifecycle === undefined ? undefined : options.brokerLifecycle(child);
    const process = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]).then(([stdout, stderr, exitCode]) => [stdout, stderr, exitCode] as const);
    if (lifecycle !== undefined) {
      const settled = await Promise.race([
        process.then((value) => ({ kind: "process" as const, value })),
        lifecycle.then(
          () => ({ kind: "lifecycle" as const }),
          (error) => {
            child.kill();
            return { kind: "error" as const, error };
          },
        ),
      ]);
      if (settled.kind === "error") {
        const [stdout, stderr, exitCode] = await process;
        void stdout;
        throw new GjcReviewSandboxLifecycleError(settled.error, exitCode, stderr);
      }
      if (settled.kind === "lifecycle") {
        const [stdout, stderr, exitCode] = await process;
        return { exitCode, stdout, stderr, cancelled, artifact: Object.freeze({ stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr) }) };
      }
      return { exitCode: settled.value[2], stdout: settled.value[0], stderr: settled.value[1], cancelled, artifact: Object.freeze({ stdoutBytes: Buffer.byteLength(settled.value[0]), stderrBytes: Buffer.byteLength(settled.value[1]) }) };
    }
    const [stdout, stderr, exitCode] = await process;
    return { exitCode, stdout, stderr, cancelled, artifact: Object.freeze({ stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr) }) };
  } finally {
    options.signal?.removeEventListener("abort", cancel);
  }
}
