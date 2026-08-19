export type GjcReviewSandboxViolation =
  | "unsupported_platform"
  | "bwrap_unavailable"
  | "seccomp_profile_missing"
  | "invalid_ipc_fd"
  | "invalid_seccomp_profile_fd"
  | "invalid_launcher"
  | "invalid_runtime_path"
  | "duplicate_runtime_path";

export interface GjcSandboxOptions {
  readonly bwrapPath: string;
  readonly runtimePaths: readonly string[];
  readonly ipcFd: number;
  readonly launcher: readonly string[];
  /** A host-owned, already compiled seccomp program descriptor. */
  readonly seccompProfileFd?: number;
}

export type GjcReviewSandboxOptions = GjcSandboxOptions;

export interface GjcReviewSandboxRunOptions extends GjcSandboxOptions {
  readonly spawn?: GjcReviewSandboxSpawner;
}

export interface GjcReviewSandboxResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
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

const FORBIDDEN_RUNTIME_SEGMENTS = new Set(["workspace", "workspaces", "home", "config", "evidence"]);
const IPC_FD = 3;
const MIN_SECCOMP_FD = 4;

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
  if (options.seccompProfileFd !== undefined) {
    if (!Number.isSafeInteger(options.seccompProfileFd) || options.seccompProfileFd < MIN_SECCOMP_FD) {
      violation("invalid_seccomp_profile_fd", "seccompProfileFd must be descriptor 4 or higher");
    }
    if (options.seccompProfileFd === IPC_FD) {
      violation("invalid_seccomp_profile_fd", "seccompProfileFd cannot share fd 3");
    }
  }
  return normalizedRuntimePaths(options.runtimePaths);
}

/**
 * Builds the review spike's Linux bwrap baseline. This function deliberately does
 * not require a seccomp descriptor: the argv is used for tool-independent baseline
 * inspection and direct bwrap smoke tests. `preflightGjcReviewSandbox` and
 * `runGjcReviewSandbox` require the host-owned profile before execution.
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
    "--tmpfs",
    "/tmp",
    "--chdir",
    "/tmp",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "LANG",
    "C",
    "--setenv",
    "LC_ALL",
    "C",
  );
  if (options.seccompProfileFd !== undefined) {
    argv.push("--seccomp", String(options.seccompProfileFd));
  }
  argv.push(...options.launcher);
  return argv;
}

/**
 * Checks the non-negotiable execution prerequisites. In particular, absence of
 * the compiled profile is a typed fail-closed result, never a request to omit it.
 */
export function preflightGjcReviewSandbox(options: GjcSandboxOptions): void {
  validateOptions(options);
  if (process.platform !== "linux") {
    violation("unsupported_platform", "the review sandbox requires Linux bwrap");
  }
  if (options.seccompProfileFd === undefined) {
    violation("seccomp_profile_missing", "the required compiled seccomp profile fd is absent");
  }
  if (Bun.which(options.bwrapPath) === null) {
    violation("bwrap_unavailable", `bwrap is unavailable: ${options.bwrapPath}`);
  }
}

function spawnStdio(options: GjcSandboxOptions): NonNullable<GjcReviewSandboxSpawnOptions["stdio"]> {
  const profileFd = options.seccompProfileFd;
  const maxFd = Math.max(IPC_FD, profileFd ?? IPC_FD);
  const stdio: Array<Bun.SpawnOptions.Readable | Bun.SpawnOptions.Writable> = ["ignore", "pipe", "pipe"];
  while (stdio.length <= maxFd) stdio.push("ignore");
  stdio[IPC_FD] = options.ipcFd;
  if (profileFd !== undefined) stdio[profileFd] = profileFd;
  return stdio as NonNullable<GjcReviewSandboxSpawnOptions["stdio"]>;
}

const defaultSpawn: GjcReviewSandboxSpawner = (argv, options) => Bun.spawn(argv, options);

/** Executes only after the Linux, bwrap, fd-3, and seccomp preflight succeeds. */
export async function runGjcReviewSandbox(
  options: GjcReviewSandboxRunOptions,
  spawnOverride?: GjcReviewSandboxSpawner,
): Promise<GjcReviewSandboxResult> {
  preflightGjcReviewSandbox(options);
  const child = (spawnOverride ?? options.spawn ?? defaultSpawn)(createGjcReviewSandboxCommand(options), {
    stdio: spawnStdio(options),
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}
