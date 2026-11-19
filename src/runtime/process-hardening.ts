import { dlopen, FFIType } from "bun:ffi";

const PR_SET_DUMPABLE = 4;

/** One machine-readable stderr line for a host that could not remove /proc access. */
export const DUMPABLE_HARDENING_FAILURE_NOTICE = 'PARANG-REVIEW-NOTICE {"code":"dumpable-hardening-failed"}';

let applied: boolean | undefined;

/**
 * Removes this process from same-uid `/proc` inspection.
 *
 * The review sandbox keeps the host PID namespace on purpose (the worker's
 * cancellation and drain design needs host-visible child pids). With
 * `kernel.yama.ptrace_scope=0`, any same-uid process — including a model-invoked
 * shell inside the review sandbox — can otherwise read
 * `/proc/<pid>/root`, `/proc/<pid>/mem`, `/proc/<pid>/fd` and
 * `/proc/<pid>/environ` of the credential-holding worker and broker.
 *
 * `PR_SET_DUMPABLE=0` makes the kernel refuse those access checks for every
 * other process regardless of `ptrace_scope`. `/proc/<pid>/stat` and
 * `cmdline` stay readable, so PID supervision and liveness checks are
 * unaffected. A failure is reported to the caller; it is never silent.
 */
export function disableProcessDumpable(): boolean {
  if (applied !== undefined) return applied;
  if (process.platform !== "linux") {
    applied = false;
    return false;
  }
  for (const libraryName of ["libc.so.6", "libc.so"]) {
    try {
      const library = dlopen(libraryName, {
        prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      });
      const prctl = library.symbols.prctl as (
        option: number,
        arg2: bigint,
        arg3: bigint,
        arg4: bigint,
        arg5: bigint,
      ) => number;
      if (prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) === 0) {
        applied = true;
        return true;
      }
    } catch {
      // Try the next soname; the caller reports a false result.
    }
  }
  applied = false;
  return false;
}
