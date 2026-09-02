import { existsSync } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

const WAIT_NO_HANG = 1;
const WAIT_POLL_MS = 10;

const waitpid =
  process.platform === "linux"
    ? dlopen("/lib/x86_64-linux-gnu/libc.so.6", {
        waitpid: {
          args: [FFIType.i32, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
      }).symbols.waitpid
    : undefined;

function exitCode(status: number): number {
  const signal = status & 0x7f;
  return signal === 0 ? (status >> 8) & 0xff : signal === 0x7f ? -1 : 128 + signal;
}

/** Reaps a direct Linux child without activating Bun's busy subprocess exit watcher. */
export async function waitForChildProcess(
  pid: number,
  fallback: () => Promise<number>,
  observedExitCode: () => number | null,
): Promise<number> {
  if (waitpid === undefined) return fallback();
  const status = new Int32Array(1);
  for (;;) {
    const result = waitpid(pid, ptr(status), WAIT_NO_HANG);
    if (result === pid) return exitCode(status[0]!);
    if (result < 0 && !existsSync(`/proc/${pid}`)) return observedExitCode() ?? -1;
    await new Promise<void>((resolve) => setTimeout(resolve, WAIT_POLL_MS));
  }
}
