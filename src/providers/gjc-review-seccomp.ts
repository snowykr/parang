import { dlopen, ptr } from "bun:ffi";

export type GjcReviewSeccompViolation =
  | "unsupported_platform"
  | "unsupported_architecture"
  | "ffi_unavailable"
  | "prctl_failed";

export interface GjcReviewSeccompInstallOptions {
  /** Test seam for the supported host check; defaults to the current platform. */
  readonly platform?: string;
  /** Test seam for the supported host check; defaults to the current architecture. */
  readonly architecture?: string;
}

/** A typed fail-closed error. No post-launch filter fallback is permitted. */
export class GjcReviewSeccompError extends Error {
  readonly diagnosticCode = "sandbox_violation" as const;

  constructor(
    readonly reason: GjcReviewSeccompViolation,
    message: string,
  ) {
    super(message);
    this.name = "GjcReviewSeccompError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const PR_SET_SECCOMP = 22;
const PR_SET_NO_NEW_PRIVS = 38;
const SECCOMP_MODE_FILTER = 2;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO = 0x00050000;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const EPERM = 1;
const AUDIT_ARCH_X86_64 = 0xc000003e;
const SYS_EXECVE = 59;
const SYS_EXECVEAT = 322;
const SYS_SOCKET = 41;
const SYS_SOCKETPAIR = 53;
const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_RET_K = 0x06;
const SECCOMP_FILTER_INSTRUCTION_BYTES = 8;

type BpfInstruction = Readonly<{
  readonly code: number;
  readonly jt: number;
  readonly jf: number;
  readonly k: number;
}>;

const STRICT_FILTER: readonly BpfInstruction[] = [
  { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 4 },
  // A matching architecture skips the kill instruction; all others kill.
  { code: BPF_JMP_JEQ_K, jt: 1, jf: 0, k: AUDIT_ARCH_X86_64 },
  { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_KILL_PROCESS },
  { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 0 },
  { code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: SYS_EXECVE },
  { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ERRNO | EPERM },
  { code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: SYS_EXECVEAT },
  { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ERRNO | EPERM },
  { code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: SYS_SOCKET },
  { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ERRNO | EPERM },
  { code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: SYS_SOCKETPAIR },
  { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ERRNO | EPERM },
  { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ALLOW },
];

function fail(reason: GjcReviewSeccompViolation, message: string): never {
  throw new GjcReviewSeccompError(reason, `sandbox_violation: ${message}`);
}

function encodeFilter(): Uint8Array {
  const bytes = new Uint8Array(STRICT_FILTER.length * SECCOMP_FILTER_INSTRUCTION_BYTES);
  const view = new DataView(bytes.buffer);
  for (const [index, instruction] of STRICT_FILTER.entries()) {
    const offset = index * SECCOMP_FILTER_INSTRUCTION_BYTES;
    view.setUint16(offset, instruction.code, true);
    bytes[offset + 2] = instruction.jt;
    bytes[offset + 3] = instruction.jf;
    view.setUint32(offset + 4, instruction.k, true);
  }
  return bytes;
}

/** Returns a fresh, deterministic classic-BPF program for the post-launch filter. */
export function getGjcReviewSeccompFilterBytes(): Uint8Array {
  return encodeFilter();
}

function validateTarget(options: GjcReviewSeccompInstallOptions): void {
  const platform = options.platform ?? process.platform;
  const architecture = options.architecture ?? process.arch;
  if (platform !== "linux") {
    fail("unsupported_platform", `post-launch seccomp requires Linux (received ${platform})`);
  }
  if (architecture !== "x64") {
    fail("unsupported_architecture", `post-launch seccomp requires x64 (received ${architecture})`);
  }
}

/** Verifies that a lane can install its own filter after bwrap has exec'd it. */
export function preflightGjcReviewSeccompInstallation(options: GjcReviewSeccompInstallOptions = {}): void {
  validateTarget(options);
  try {
    dlopen("libc.so.6", {
      prctl: { args: ["int", "usize", "usize", "usize", "usize"], returns: "int" },
    }).close();
  } catch (error) {
    fail("ffi_unavailable", `unable to load libc prctl: ${String(error)}`);
  }
}

function makeFilterProgram(filter: Uint8Array): Uint8Array {
  const program = new Uint8Array(16);
  const view = new DataView(program.buffer);
  view.setUint16(0, filter.byteLength / SECCOMP_FILTER_INSTRUCTION_BYTES, true);
  view.setBigUint64(8, BigInt(ptr(filter)), true);
  return program;
}

/**
 * Installs only the strict Linux/x64 post-launch filter. Bootstrap bwrap policy
 * is a separate stage and is deliberately not represented by this function.
 */
export function installGjcReviewSeccompFilter(options: GjcReviewSeccompInstallOptions = {}): void {
  validateTarget(options);

  const libc = (() => {
    try {
      return dlopen("libc.so.6", {
        prctl: {
          args: ["int", "usize", "usize", "usize", "usize"],
          returns: "int",
        },
      });
    } catch (error) {
      fail("ffi_unavailable", `unable to load libc prctl: ${String(error)}`);
    }
  })();

  const filter = getGjcReviewSeccompFilterBytes();
  const program = makeFilterProgram(filter);
  try {
    if (libc.symbols.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) !== 0) {
      fail("prctl_failed", "PR_SET_NO_NEW_PRIVS failed");
    }
    if (libc.symbols.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ptr(program), 0, 0) !== 0) {
      fail("prctl_failed", "PR_SET_SECCOMP failed");
    }
  } finally {
    libc.close();
  }
}
