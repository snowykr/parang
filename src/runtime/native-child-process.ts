import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { waitForChildProcess } from "./process-wait.js";

const O_CLOEXEC = 0x80000;
const O_NONBLOCK = 0x800;
const F_SETFL = 4;
const libc = dlopen("/lib/x86_64-linux-gnu/libc.so.6", {
  pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  memfd_create: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  socketpair: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_adddup2: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_addclose: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_addchdir_np: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_setflags: { args: [FFIType.ptr, FFIType.i16], returns: FFIType.i32 },
  posix_spawnattr_setpgroup: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  posix_spawnattr_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  posix_spawnp: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
}).symbols;

export interface NativeChildProcess {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly brokerFd: number;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals): void;
}

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function acquireNativeFileLock(path: string, timeoutMs: number): Promise<() => void> {
  const fd = openSync(path, "a", 0o600);
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      if (libc.flock(fd, 2 | 4) === 0) {
        return () => {
          libc.flock(fd, 8);
          closeSync(fd);
        };
      }
      if (Date.now() >= deadline) throw new Error("native file lock is unavailable");
      await delay(25);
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

/** Linux-only posix_spawn wrapper that never registers a Bun subprocess watcher. */
export function spawnNativeSandbox(argv: readonly string[]): NativeChildProcess {
  if (argv.length === 0 || !argv[0]!.startsWith("/")) throw new Error("native sandbox executable must be absolute");
  const stdoutPipe = new Int32Array(2);
  const stderrPipe = new Int32Array(2);
  const brokerPair = new Int32Array(2);
  const statusPipe = new Int32Array(2);
  if (
    libc.pipe2(ptr(stdoutPipe), O_CLOEXEC) !== 0 ||
    libc.pipe2(ptr(stderrPipe), O_CLOEXEC) !== 0 ||
    libc.pipe2(ptr(statusPipe), O_CLOEXEC) !== 0 ||
    libc.socketpair(1, 1 | O_CLOEXEC, 0, ptr(brokerPair)) !== 0
  )
    throw new Error("native sandbox failed to create process descriptors");
  const nullFd = openSync("/dev/null", "r");
  const actions = Buffer.alloc(512);
  const opened = [
    stdoutPipe[0]!,
    stdoutPipe[1]!,
    stderrPipe[0]!,
    stderrPipe[1]!,
    statusPipe[0]!,
    statusPipe[1]!,
    brokerPair[0]!,
    brokerPair[1]!,
    nullFd,
  ];
  let actionsInitialized = false;
  try {
    if (libc.posix_spawn_file_actions_init(ptr(actions)) !== 0)
      throw new Error("native sandbox failed to initialize spawn actions");
    actionsInitialized = true;
    for (const [source, target] of [
      [nullFd, 0],
      [stdoutPipe[1]!, 1],
      [stderrPipe[1]!, 2],
      [brokerPair[1]!, 3],
      [statusPipe[1]!, 4],
    ] as const)
      if (libc.posix_spawn_file_actions_adddup2(ptr(actions), source, target) !== 0)
        throw new Error("native sandbox failed to configure process descriptors");
    for (const fd of opened)
      if (fd > 4 && libc.posix_spawn_file_actions_addclose(ptr(actions), fd) !== 0)
        throw new Error("native sandbox failed to seal process descriptors");
    const pid = new Int32Array(1);
    const wrapperScript = `setsid /bin/sh -c '"$@"; code=$?; printf "exit:%s\\\\n" "$code" >&4' parang-child "$@" & child=$!; printf "pid:%s\\\\n" "$child" >&4`;
    const wrappedArgv = ["/bin/sh", "-c", wrapperScript, "parang-launch", ...argv];
    const args = pointerVector(wrappedArgv);
    const environment = new BigUint64Array(1);
    const result = libc.posix_spawn(
      ptr(pid),
      ptr(args.storage[0]!),
      ptr(actions),
      null,
      ptr(args.vector),
      ptr(environment),
    );
    if (result !== 0) throw new Error(`native sandbox spawn failed with errno ${result}`);
    // Reap only this native launcher. Changing SIGCHLD process-wide breaks
    // Bun.spawn by causing the kernel to discard statuses for unrelated children.
    const launcherExited = waitForChildProcess(
      pid[0]!,
      async () => -1,
      () => null,
    );
    closeSync(stdoutPipe[1]!);
    closeSync(stderrPipe[1]!);
    closeSync(statusPipe[1]!);
    closeSync(brokerPair[1]!);
    closeSync(nullFd);
    const statusBuffer = Buffer.allocUnsafe(256);
    const statusBytes = readSync(statusPipe[0]!, statusBuffer, 0, statusBuffer.byteLength, null);
    const initialStatus = statusBuffer.toString("utf8", 0, statusBytes);
    const pidMatch = /pid:(\d+)\n/.exec(initialStatus);
    if (pidMatch === null) throw new Error("native sandbox launcher did not report its detached pid");
    libc.fcntl(statusPipe[0]!, F_SETFL, O_NONBLOCK);
    if (libc.fcntl(brokerPair[0]!, F_SETFL, O_NONBLOCK) !== 0)
      throw new Error("native sandbox failed to make its host broker nonblocking");
    const childPid = Number(pidMatch[1]);
    let observedExitCode: number | null = null;
    const exited = Promise.all([exitStatusFromPipe(statusPipe[0]!, initialStatus), launcherExited]).then(([value]) => {
      observedExitCode = value;
      return value;
    });
    return {
      pid: childPid,
      stdout: nonblockingStream(stdoutPipe[0]!),
      stderr: nonblockingStream(stderrPipe[0]!),
      brokerFd: brokerPair[0]!,
      exited,
      get exitCode() {
        return observedExitCode;
      },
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
