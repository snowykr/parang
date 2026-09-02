import { closeSync, openSync, readSync } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

const O_CLOEXEC = 0x80000;
const O_NONBLOCK = 0x800;
const F_SETFL = 4;
const WNOHANG = 1;
const libc = dlopen("/lib/x86_64-linux-gnu/libc.so.6", {
  pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  socketpair: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_adddup2: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_addclose: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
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

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function nonblockingStream(fd: number): ReadableStream<Uint8Array> {
  libc.fcntl(fd, F_SETFL, O_NONBLOCK);
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    try { closeSync(fd); } catch {}
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        try {
          const bytesRead = readSync(fd, buffer, 0, buffer.byteLength, null);
          if (bytesRead === 0) { close(); controller.close(); return; }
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

function decodedExitCode(status: number): number {
  const signal = status & 0x7f;
  return signal === 0 ? (status >> 8) & 0xff : signal === 0x7f ? -1 : 128 + signal;
}

function pointerVector(values: readonly string[]): { vector: BigUint64Array; storage: Buffer[] } {
  const storage = values.map((value) => Buffer.from(`${value}\0`));
  const vector = new BigUint64Array(storage.length + 1);
  storage.forEach((value, index) => { vector[index] = BigInt(ptr(value)); });
  return { vector, storage };
}

/** Linux-only posix_spawn wrapper that never registers a Bun subprocess watcher. */
export function spawnNativeSandbox(argv: readonly string[]): NativeChildProcess {
  if (argv.length === 0 || !argv[0]!.startsWith("/")) throw new Error("native sandbox executable must be absolute");
  const stdoutPipe = new Int32Array(2);
  const stderrPipe = new Int32Array(2);
  const brokerPair = new Int32Array(2);
  if (libc.pipe2(ptr(stdoutPipe), O_CLOEXEC) !== 0 || libc.pipe2(ptr(stderrPipe), O_CLOEXEC) !== 0 || libc.socketpair(1, 1 | O_CLOEXEC, 0, ptr(brokerPair)) !== 0)
    throw new Error("native sandbox failed to create process descriptors");
  const nullFd = openSync("/dev/null", "r");
  const actions = Buffer.alloc(512);
  const opened = [stdoutPipe[0]!, stdoutPipe[1]!, stderrPipe[0]!, stderrPipe[1]!, brokerPair[0]!, brokerPair[1]!, nullFd];
  let actionsInitialized = false;
  try {
    if (libc.posix_spawn_file_actions_init(ptr(actions)) !== 0) throw new Error("native sandbox failed to initialize spawn actions");
    actionsInitialized = true;
    for (const [source, target] of [[nullFd, 0], [stdoutPipe[1]!, 1], [stderrPipe[1]!, 2], [brokerPair[1]!, 3]] as const)
      if (libc.posix_spawn_file_actions_adddup2(ptr(actions), source, target) !== 0) throw new Error("native sandbox failed to configure process descriptors");
    for (const fd of opened)
      if (fd > 3 && libc.posix_spawn_file_actions_addclose(ptr(actions), fd) !== 0) throw new Error("native sandbox failed to seal process descriptors");
    const pid = new Int32Array(1);
    const args = pointerVector(argv);
    const environment = new BigUint64Array(1);
    const result = libc.posix_spawn(ptr(pid), ptr(args.storage[0]!), ptr(actions), null, ptr(args.vector), ptr(environment));
    if (result !== 0) throw new Error(`native sandbox spawn failed with errno ${result}`);
    closeSync(stdoutPipe[1]!); closeSync(stderrPipe[1]!); closeSync(brokerPair[1]!); closeSync(nullFd);
    if (libc.fcntl(brokerPair[0]!, F_SETFL, O_NONBLOCK) !== 0)
      throw new Error("native sandbox failed to make its host broker nonblocking");
    const childPid = pid[0]!;
    let observedExitCode: number | null = null;
    const exited = (async (): Promise<number> => {
      const status = new Int32Array(1);
      for (;;) {
        const waited = libc.waitpid(childPid, ptr(status), WNOHANG);
        if (waited === childPid) {
          observedExitCode = decodedExitCode(status[0]!);
          return observedExitCode;
        }
        if (waited < 0) return (observedExitCode ?? -1);
        await delay(10);
      }
    })();
    return {
      pid: childPid,
      stdout: nonblockingStream(stdoutPipe[0]!),
      stderr: nonblockingStream(stderrPipe[0]!),
      brokerFd: brokerPair[0]!,
      exited,
      get exitCode() { return observedExitCode; },
      kill: (signal = "SIGTERM") => {
        process.kill(childPid, signal);
      },
    };
  } catch (error) {
    for (const fd of opened) try { closeSync(fd); } catch {}
    throw error;
  } finally {
    if (actionsInitialized) libc.posix_spawn_file_actions_destroy(ptr(actions));
  }
}
