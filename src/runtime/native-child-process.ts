import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, constants, openSync, readFileSync, readSync, statSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { waitForChildProcess } from "./process-wait.js";

/** A child handle plus /proc starttime prevents PID reuse from renewing execution authority. */
export function nativeSupervisorLivenessProbe(
  pid: number,
  isChildAlive: () => boolean,
  readIdentity: (pid: number) => string | undefined = (value) => {
    try {
      if (statSync(`/proc/${value}`).uid !== process.getuid?.()) return undefined;
      const text = readFileSync(`/proc/${value}/stat`, "utf8");
      const fields = text
        .slice(text.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/);
      if (fields[0] === "Z" || fields[0] === "X") return undefined;
      return fields[19];
    } catch {
      return undefined;
    }
  },
): () => boolean {
  const starttime = readIdentity(pid);
  return () => isChildAlive() && starttime !== undefined && readIdentity(pid) === starttime;
}

const O_CLOEXEC = 0x80000;
const O_NONBLOCK = 0x800;
const F_SETFL = 4;
const F_DUPFD_CLOEXEC = 1030;
const libc = dlopen("libc.so.6", {
  pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  memfd_create: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  lseek: { args: [FFIType.i32, FFIType.i64, FFIType.i32], returns: FFIType.i64 },
  fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_adddup2: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_addclose: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_addchdir_np: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_setflags: { args: [FFIType.ptr, FFIType.i16], returns: FFIType.i32 },
  posix_spawnattr_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
}).symbols;

export class UndrainedCommandError extends Error {
  readonly code = "COMMAND_UNDRAINED";

  constructor(message = "Supervised command did not prove that all descendants were drained") {
    super(message);
    this.name = "UndrainedCommandError";
  }
}

export class CommandNotStartedError extends Error {
  readonly code = "COMMAND_NOT_STARTED";

  constructor(cause: unknown) {
    super("Supervised command did not start", { cause });
    this.name = "CommandNotStartedError";
  }
}

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

export type NativeFileLockRelease = (() => void) & { readonly fd: number };

export class NativeFileLockUnavailableError extends Error {
  constructor() {
    super("native file lock is unavailable");
    this.name = "NativeFileLockUnavailableError";
  }
}

/**
 * Waits up to `timeoutMs` for an exclusive flock; an aborted `signal` stops the
 * wait. With `closeOnExec`, a child spawned while the lock is held does not
 * inherit it, so the lock ends exactly at release. With `create: false`, a
 * missing lock file is an error rather than created.
 */
export async function acquireNativeFileLock(
  path: string,
  timeoutMs: number,
  options: { readonly signal?: AbortSignal; readonly closeOnExec?: boolean; readonly create?: boolean } = {},
): Promise<NativeFileLockRelease> {
  const { signal } = options;
  signal?.throwIfAborted();
  const fd = openSync(
    path,
    options.closeOnExec === true || options.create === false
      ? constants.O_WRONLY |
          constants.O_APPEND |
          (options.create === false ? 0 : constants.O_CREAT) |
          (options.closeOnExec === true ? O_CLOEXEC : 0)
      : "a",
    0o600,
  );
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      if (libc.flock(fd, 2 | 4) === 0) {
        let released = false;
        const release = (() => {
          if (released) return;
          closeSync(fd);
          released = true;
        }) as NativeFileLockRelease;
        Object.defineProperty(release, "fd", { value: fd, enumerable: true });
        return release;
      }
      if (Date.now() >= deadline) throw new NativeFileLockUnavailableError();
      await delay(25);
      signal?.throwIfAborted();
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function nonblockingStream(fd: number): ReadableStream<Uint8Array> {
  libc.fcntl(fd, F_SETFL, O_NONBLOCK);
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    try {
      closeSync(fd);
    } catch {}
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        if (closed) return;
        try {
          const bytesRead = readSync(fd, buffer, 0, buffer.byteLength, null);
          if (bytesRead === 0) {
            close();
            controller.close();
            return;
          }
          controller.enqueue(buffer.slice(0, bytesRead));
          return;
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
            await delay(25);
            continue;
          }
          close();
          controller.error(error);
          return;
        }
      }
    },
    cancel: close,
  });
}

function pointerVector(values: readonly string[]): { vector: BigUint64Array; storage: Buffer[] } {
  const storage = values.map((value) => Buffer.from(`${value}\0`));
  const vector = new BigUint64Array(storage.length + 1);
  storage.forEach((value, index) => {
    vector[index] = BigInt(ptr(value));
  });
  return { vector, storage };
}

function exitStatusFromPipe(fd: number, initial: string): Promise<number> {
  return (async () => {
    let text = initial;
    const buffer = Buffer.allocUnsafe(256);
    for (;;) {
      const match = /exit:(-?\d+)\n/.exec(text);
      if (match !== null) return Number(match[1]);
      try {
        const bytesRead = readSync(fd, buffer, 0, buffer.byteLength, null);
        if (bytesRead === 0) return -1;
        text += buffer.toString("utf8", 0, bytesRead);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
          await delay(25);
          continue;
        }
        throw error;
      }
    }
  })().finally(() => {
    try {
      closeSync(fd);
    } catch {}
  });
}

export interface NativeCommandProcess {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
}

export function spawnNativeCommand(input: {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly stdin?: Uint8Array;
  readonly detached?: boolean;
}): NativeCommandProcess {
  if (input.argv.length === 0) throw new Error("native command argv is empty");
  const stdoutPipe = new Int32Array(2);
  const stderrPipe = new Int32Array(2);
  const statusPipe = new Int32Array(2);
  if (
    libc.pipe2(ptr(stdoutPipe), O_CLOEXEC) !== 0 ||
    libc.pipe2(ptr(stderrPipe), O_CLOEXEC) !== 0 ||
    libc.pipe2(ptr(statusPipe), O_CLOEXEC) !== 0
  )
    throw new Error("native command failed to create process descriptors");
  let stdinFd =
    input.stdin === undefined
      ? openSync("/dev/null", "r")
      : libc.memfd_create(ptr(Buffer.from("parang-command-stdin\0")), 1);
  if (stdinFd < 0) throw new Error("native command failed to create stdin");
  if (input.stdin !== undefined) {
    for (let offset = 0; offset < input.stdin.byteLength; )
      offset += writeSync(stdinFd, input.stdin, offset, input.stdin.byteLength - offset, offset);
    const readableFd = openSync(`/proc/self/fd/${stdinFd}`, "r");
    closeSync(stdinFd);
    stdinFd = readableFd;
  }
  const actions = Buffer.alloc(512);
  const opened = [
    stdoutPipe[0]!,
    stdoutPipe[1]!,
    stderrPipe[0]!,
    stderrPipe[1]!,
    statusPipe[0]!,
    statusPipe[1]!,
    stdinFd,
  ];
  let actionsInitialized = false;
  try {
    if (libc.posix_spawn_file_actions_init(ptr(actions)) !== 0)
      throw new Error("native command failed to initialize spawn actions");
    actionsInitialized = true;
    for (const [source, target] of [
      [stdinFd, 0],
      [stdoutPipe[1]!, 1],
      [stderrPipe[1]!, 2],
      [statusPipe[1]!, 3],
      [stdinFd, 5],
    ] as const)
      if (libc.posix_spawn_file_actions_adddup2(ptr(actions), source, target) !== 0)
        throw new Error("native command failed to configure process descriptors");
    for (const fd of opened)
      if (fd > 5 && libc.posix_spawn_file_actions_addclose(ptr(actions), fd) !== 0)
        throw new Error("native command failed to seal process descriptors");
    let cwdStorage: Buffer | undefined;
    if (input.cwd !== undefined) {
      cwdStorage = Buffer.from(`${input.cwd}\0`);
      if (libc.posix_spawn_file_actions_addchdir_np(ptr(actions), ptr(cwdStorage)) !== 0)
        throw new Error("native command failed to configure cwd");
    }
    const wrapperScript = `setsid /bin/sh -c '"$@"; code=$?; printf "exit:%s\\\\n" "$code" >&3' parang-child "$@" <&5 5<&- & child=$!; printf "pid:%s\\\\n" "$child" >&3`;
    const wrappedArgv = ["/bin/sh", "-c", wrapperScript, "parang-launch", ...input.argv];
    const args = pointerVector(wrappedArgv);
    const environment = pointerVector(
      Object.entries(input.env)
        .filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(([key, value]) => `${key}=${value}`),
    );
    const pid = new Int32Array(1);
    const result = libc.posix_spawn(
      ptr(pid),
      ptr(args.storage[0]!),
      ptr(actions),
      null,
      ptr(args.vector),
      ptr(environment.vector),
    );
    if (result !== 0) throw new Error(`native command spawn failed with errno ${result}`);
    const launcherExited = waitForChildProcess(
      pid[0]!,
      async () => -1,
      () => null,
    );
    closeSync(stdoutPipe[1]!);
    closeSync(stderrPipe[1]!);
    closeSync(statusPipe[1]!);
    closeSync(stdinFd);
    const statusBuffer = Buffer.allocUnsafe(256);
    const statusBytes = readSync(statusPipe[0]!, statusBuffer, 0, statusBuffer.byteLength, null);
    const initialStatus = statusBuffer.toString("utf8", 0, statusBytes);
    const pidMatch = /pid:(\d+)\n/.exec(initialStatus);
    if (pidMatch === null) throw new Error("native command launcher did not report its detached pid");
    libc.fcntl(statusPipe[0]!, F_SETFL, O_NONBLOCK);
    const childPid = Number(pidMatch[1]);
    const exited = Promise.all([exitStatusFromPipe(statusPipe[0]!, initialStatus), launcherExited]).then(
      ([exitCode]) => exitCode,
    );
    return {
      pid: childPid,
      stdout: nonblockingStream(stdoutPipe[0]!),
      stderr: nonblockingStream(stderrPipe[0]!),
      exited,
      kill: (signal = "SIGTERM") => {
        try {
          process.kill(-childPid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      },
    };
  } catch (error) {
    for (const fd of opened)
      try {
        closeSync(fd);
      } catch {}
    throw error;
  } finally {
    if (actionsInitialized) libc.posix_spawn_file_actions_destroy(ptr(actions));
  }
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {}
}

function writeMemfd(fd: number, contents: Uint8Array): void {
  for (let offset = 0; offset < contents.byteLength; )
    offset += writeSync(fd, contents, offset, contents.byteLength - offset);
  if (libc.lseek(fd, 0n, 0) < 0n) throw new Error("native supervisor could not rewind an input descriptor");
}

function duplicateForSpawn(fd: number): number {
  const duplicate = libc.fcntl(fd, F_DUPFD_CLOEXEC, 64);
  if (duplicate < 0) throw new Error("native supervisor could not duplicate an inherited descriptor");
  return duplicate;
}

function readSupervisorStatus(fd: number, onStarted: (pid: number) => void): Promise<number> {
  return (async () => {
    let text = "";
    let exit: number | undefined;
    let reportedStartup = false;
    const buffer = Buffer.allocUnsafe(256);
    for (;;) {
      for (;;) {
        const newline = text.indexOf("\n");
        if (newline < 0) break;
        const line = text.slice(0, newline);
        text = text.slice(newline + 1);
        if (!reportedStartup) {
          const started = /^started:(\d+)$/.exec(line);
          const launchFailure = /^launch-failed:(126|127)$/.exec(line);
          if (started !== null) onStarted(Number(started[1]));
          else if (launchFailure === null && line !== "cancelled-before-start") {
            const startupError = /^(?:undrained|launch-error):(.*)$/.exec(line);
            throw new UndrainedCommandError(
              startupError?.[1] || "Supervisor failed before reporting its command process",
            );
          }
          reportedStartup = true;
          continue;
        }
        const exitMatch = /^exit:(-?\d+)$/.exec(line);
        if (exitMatch !== null) {
          exit = Number(exitMatch[1]);
          continue;
        }
        if (line === "drained") {
          if (exit === undefined)
            throw new UndrainedCommandError("Supervisor acknowledged drain without command status");
          return exit;
        }
        const failure = /^(undrained|launch-error):(.*)$/.exec(line);
        if (failure !== null) throw new UndrainedCommandError(failure[2] || undefined);
        if (line === "undrained" || line === "launch-error") throw new UndrainedCommandError();
      }
      try {
        const bytesRead = readSync(fd, buffer, 0, buffer.byteLength, null);
        if (bytesRead === 0) throw new UndrainedCommandError();
        text += buffer.toString("utf8", 0, bytesRead);
      } catch (error) {
        if (error instanceof UndrainedCommandError) throw error;
        if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
          await delay(25);
          continue;
        }
        throw new UndrainedCommandError();
      }
    }
  })().finally(() => closeQuietly(fd));
}

/** Linux-only worker command launcher; the detached Bun supervisor owns the inherited lock until ECHILD. */
export function spawnSupervisedCommand(input: {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly lockFd: number;
  readonly cwd?: string;
  readonly stdin?: Uint8Array;
  readonly executionCustody?: {
    readonly databasePath: string;
    readonly executionId: string;
    readonly gatewayClaimToken?: string;
  };
  readonly onSupervisorStarted?: (alive: () => boolean) => void;
}): NativeCommandProcess {
  let helperMayExist = false;
  try {
    return spawnSupervisedCommandInternal(input, (value) => {
      helperMayExist = value;
    });
  } catch (error) {
    if (helperMayExist) {
      if (error instanceof UndrainedCommandError) throw error;
      throw new UndrainedCommandError();
    }
    if (error instanceof CommandNotStartedError) throw error;
    throw new CommandNotStartedError(error);
  }
}

function spawnSupervisedCommandInternal(
  input: {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly lockFd: number;
    readonly cwd?: string;
    readonly stdin?: Uint8Array;
    readonly executionCustody?: {
      readonly databasePath: string;
      readonly executionId: string;
      readonly gatewayClaimToken?: string;
    };
    readonly onSupervisorStarted?: (alive: () => boolean) => void;
  },
  setHelperMayExist: (value: boolean) => void,
): NativeCommandProcess {
  if (process.platform !== "linux") throw new Error("supervised commands require Linux");
  if (input.argv.length === 0) throw new Error("native command argv is empty");
  const controlPipe = new Int32Array(2);
  const stdoutPipe = new Int32Array(2);
  const stderrPipe = new Int32Array(2);
  const statusPipe = new Int32Array(2);
  const owned = new Set<number>();
  const closeOwned = (fd: number): void => {
    // Forget ownership before closing: another thread may immediately reuse the number.
    if (owned.delete(fd)) closeQuietly(fd);
  };
  const config = {
    argv: input.argv,
    env: input.env,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.executionCustody === undefined ? {} : { executionCustody: input.executionCustody }),
  };
  const clones: number[] = [];
  let actionsInitialized = false;
  let attributesInitialized = false;
  let helperSpawned = false;
  const actions = Buffer.alloc(512);
  // glibc posix_spawnattr_t contains two 128-byte sigset_t values (336 bytes on Linux LP64).
  const attributes = Buffer.alloc(512);
  try {
    for (const pipe of [controlPipe, stdoutPipe, stderrPipe, statusPipe]) {
      if (libc.pipe2(ptr(pipe), O_CLOEXEC | (pipe === controlPipe ? O_NONBLOCK : 0)) !== 0)
        throw new Error("native supervisor failed to create process descriptors");
      owned.add(pipe[0]!);
      owned.add(pipe[1]!);
    }
    const stdinFd =
      input.stdin === undefined
        ? openSync("/dev/null", "r")
        : libc.memfd_create(ptr(Buffer.from("parang-command-stdin\0")), 1);
    if (stdinFd < 0) throw new Error("native supervisor failed to create stdin");
    owned.add(stdinFd);
    const configFd = libc.memfd_create(ptr(Buffer.from("parang-command-config\0")), 1);
    if (configFd < 0) throw new Error("native supervisor failed to create configuration descriptor");
    owned.add(configFd);
    if (input.stdin !== undefined) writeMemfd(stdinFd, input.stdin);
    writeMemfd(configFd, Buffer.from(JSON.stringify(config)));
    const sources = [controlPipe[0]!, input.lockFd, configFd, stdinFd, statusPipe[1]!, stdoutPipe[1]!, stderrPipe[1]!];
    const inherited = sources.map((fd) => {
      const clone = duplicateForSpawn(fd);
      clones.push(clone);
      owned.add(clone);
      return clone;
    });
    if (libc.posix_spawn_file_actions_init(ptr(actions)) !== 0)
      throw new Error("native supervisor failed to initialize spawn actions");
    actionsInitialized = true;
    for (const [source, target] of [
      [inherited[0]!, 3],
      [inherited[1]!, 4],
      [inherited[2]!, 5],
      [inherited[3]!, 6],
      [inherited[4]!, 7],
      [inherited[5]!, 1],
      [inherited[6]!, 2],
    ] as const)
      if (libc.posix_spawn_file_actions_adddup2(ptr(actions), source, target) !== 0)
        throw new Error("native supervisor failed to configure helper descriptors");
    for (const fd of clones)
      if (libc.posix_spawn_file_actions_addclose(ptr(actions), fd) !== 0)
        throw new Error("native supervisor failed to seal helper descriptors");
    if (libc.posix_spawnattr_init(ptr(attributes)) !== 0)
      throw new Error("native supervisor failed to initialize spawn attributes");
    attributesInitialized = true;
    // POSIX_SPAWN_SETSID keeps the helper out of the worker and command cancellation groups.
    if (libc.posix_spawnattr_setflags(ptr(attributes), 0x80) !== 0)
      throw new Error("native supervisor could not detach the helper");
    const helperPath = fileURLToPath(new URL("./command-supervisor.ts", import.meta.url));
    const argv = pointerVector([process.execPath, helperPath, "--parang-command-supervisor"]);
    // The helper needs no host authority. The command environment arrives in its
    // config memfd, so the worker's credential-bearing environment must not be
    // inherited into a process whose /proc entry an in-sandbox scan can name.
    const environment = pointerVector([`PATH=${process.env.PATH ?? "/usr/bin:/bin"}`]);
    const helperPid = new Int32Array(1);
    setHelperMayExist(true);
    const spawnResult = libc.posix_spawn(
      ptr(helperPid),
      ptr(argv.storage[0]!),
      ptr(actions),
      ptr(attributes),
      ptr(argv.vector),
      ptr(environment.vector),
    );
    if (spawnResult !== 0) {
      setHelperMayExist(false);
      throw new Error(`native supervisor spawn failed with errno ${spawnResult}`);
    }
    helperSpawned = true;
    let helperAlive = true;
    const helperExited = waitForChildProcess(
      helperPid[0]!,
      async () => -1,
      () => null,
    )
      .catch(() => -1)
      .finally(() => {
        helperAlive = false;
      });
    input.onSupervisorStarted?.(nativeSupervisorLivenessProbe(helperPid[0]!, () => helperAlive));
    for (const fd of clones) closeOwned(fd);
    closeOwned(controlPipe[0]!);
    closeOwned(stdoutPipe[1]!);
    closeOwned(stderrPipe[1]!);
    closeOwned(statusPipe[1]!);
    closeOwned(stdinFd);
    closeOwned(configFd);
    if (libc.fcntl(statusPipe[0]!, F_SETFL, O_NONBLOCK) !== 0) {
      throw new UndrainedCommandError("Supervisor status pipe could not be monitored");
    }
    let controlClosed = false;
    const closeControl = (): void => {
      if (controlClosed) return;
      controlClosed = true;
      closeOwned(controlPipe[1]!);
    };
    // Each stream/status reader now owns its descriptor, independent of spawn cleanup.
    owned.delete(stdoutPipe[0]!);
    owned.delete(stderrPipe[0]!);
    owned.delete(statusPipe[0]!);
    const stdout = nonblockingStream(stdoutPipe[0]!);
    const stderr = nonblockingStream(stderrPipe[0]!);
    let commandPid = 0;
    const exited = Promise.all([
      readSupervisorStatus(statusPipe[0]!, (pid) => {
        commandPid = pid;
      }),
      helperExited,
    ])
      .then(([exitCode, helperStatus]) => {
        if (helperStatus !== 0) throw new UndrainedCommandError();
        return exitCode;
      })
      .catch((error) => {
        if (error instanceof UndrainedCommandError) throw error;
        throw new UndrainedCommandError();
      })
      .finally(closeControl);
    return {
      get pid() {
        return commandPid;
      },
      stdout,
      stderr,
      exited,
      kill: closeControl,
    };
  } catch (error) {
    for (const fd of owned) closeOwned(fd);
    if (helperSpawned && !(error instanceof UndrainedCommandError)) throw new UndrainedCommandError();
    throw error;
  } finally {
    if (attributesInitialized) libc.posix_spawnattr_destroy(ptr(attributes));
    if (actionsInitialized) libc.posix_spawn_file_actions_destroy(ptr(actions));
  }
}
