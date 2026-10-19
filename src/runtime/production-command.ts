import type { RepositoryConfig } from "../config/types.js";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { CommandRequest, CommandResult, CommandRunner } from "../github-user/types.js";
import { type NativeCommandProcess, spawnNativeCommand, spawnSupervisedCommand } from "./native-child-process.js";

export { UndrainedCommandError } from "./native-child-process.js";
export const MAX_COMMAND_STDIN_BYTES = 1_048_576;
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;
export const MAX_COMMAND_OUTPUT_BYTES = 8_388_608;
export const COMMAND_TERMINATION_GRACE_MS = 250;
export type CommandExecutionFailure = "timeout" | "stdout_overflow" | "stderr_overflow";
export class CommandExecutionError extends Error {
  constructor(readonly kind: CommandExecutionFailure) {
    super(
      kind === "timeout"
        ? "Command timed out"
        : `Command ${kind === "stdout_overflow" ? "stdout" : "stderr"} exceeded output limit`,
    );
    this.name = "CommandExecutionError";
  }
}
function positive(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1) throw new TypeError(`${name} must be a positive safe integer`);
  return result;
}
async function runCommand(
  request: CommandRequest,
  spawn: (stdin: Uint8Array | undefined) => NativeCommandProcess,
  signalProcessGroup: boolean,
): Promise<CommandResult> {
  request.signal?.throwIfAborted();
  const stdin =
    request.stdin === undefined
      ? undefined
      : typeof request.stdin === "string"
        ? new TextEncoder().encode(request.stdin)
        : request.stdin;
  if (stdin !== undefined && stdin.byteLength > MAX_COMMAND_STDIN_BYTES)
    throw new RangeError(`Command stdin exceeds ${MAX_COMMAND_STDIN_BYTES} bytes`);
  const stdoutLimit = request.discardOutput
    ? Infinity
    : positive(request.maxStdoutBytes, MAX_COMMAND_OUTPUT_BYTES, "maxStdoutBytes");
  const stderrLimit = request.discardOutput
    ? Infinity
    : positive(request.maxStderrBytes, MAX_COMMAND_OUTPUT_BYTES, "maxStderrBytes");
  const configuredTimeout =
    request.timeoutMs === null ? Infinity : positive(request.timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, "timeoutMs");
  const timeout = Math.min(
    configuredTimeout,
    request.deadlineMs === undefined ? Infinity : Math.max(0, request.deadlineMs - Date.now()),
  );
  if (timeout < 1) throw new CommandExecutionError("timeout");
  const child = spawn(stdin);
  const childPid = child.pid;
  const stdout = child.stdout.getReader();
  const stderr = child.stderr.getReader();
  const exited = child.exited;
  let failure: CommandExecutionFailure | undefined;
  let aborted = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let termination: Promise<void> | undefined;
  const signal = (value: "SIGTERM" | "SIGKILL"): void => {
    try {
      if (signalProcessGroup && process.platform !== "win32") process.kill(-childPid, value);
      else child.kill(value);
    } catch {
      try {
        child.kill(value);
      } catch {}
    }
  };
  const cancelStreams = (): void => {
    void stdout.cancel().catch(() => undefined);
    void stderr.cancel().catch(() => undefined);
  };
  const stop = (kind: CommandExecutionFailure): void => {
    if (failure !== undefined || aborted) return;
    failure = kind;
    cancelStreams();
    signal("SIGTERM");
    termination = new Promise((resolve) => {
      killTimer = setTimeout(() => {
        signal("SIGKILL");
        setTimeout(resolve, 100);
      }, COMMAND_TERMINATION_GRACE_MS);
    });
  };
  const abort = (): void => {
    if (failure !== undefined || aborted) return;
    aborted = true;
    cancelStreams();
    signal("SIGTERM");
    termination = new Promise((resolve) => {
      killTimer = setTimeout(() => {
        signal("SIGKILL");
        setTimeout(resolve, 100);
      }, COMMAND_TERMINATION_GRACE_MS);
    });
  };
  if (request.signal?.aborted) abort();
  else request.signal?.addEventListener("abort", abort, { once: true });
  const collect = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    limit: number,
    kind: "stdout_overflow" | "stderr_overflow",
  ): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let totalSize = 0;
    let retainedSize = 0;
    let bytesSinceYield = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        totalSize += value.byteLength;
        if (!request.truncateOutput && totalSize > limit) {
          stop(kind);
          break;
        }
        if (!request.discardOutput) {
          chunks.push(value);
          retainedSize += value.byteLength;
          if (request.truncateOutput) {
            while (retainedSize > limit) {
              const first = chunks[0]!;
              const overflow = retainedSize - limit;
              if (first.byteLength <= overflow) {
                chunks.shift();
                retainedSize -= first.byteLength;
              } else {
                chunks[0] = first.subarray(overflow);
                retainedSize -= overflow;
              }
            }
          }
        }
        bytesSinceYield += value.byteLength;
        if (bytesSinceYield >= 262_144) {
          bytesSinceYield = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    } catch (error) {
      if (failure === undefined && !aborted) throw error;
    } finally {
      reader.releaseLock();
    }
    if (failure !== undefined || aborted) return new Uint8Array();
    const bytes = new Uint8Array(request.discardOutput ? 0 : retainedSize);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };
  const timer = timeout === Infinity ? undefined : setTimeout(() => stop("timeout"), timeout);
  try {
    const [stdoutBytes, stderrBytes, exitCode] = await Promise.all([
      collect(stdout, stdoutLimit, "stdout_overflow"),
      collect(stderr, stderrLimit, "stderr_overflow"),
      exited,
    ]);
    if (failure !== undefined) {
      await termination;
      throw new CommandExecutionError(failure);
    }
    if (aborted) {
      await termination;
      throw request.signal?.reason instanceof Error
        ? request.signal.reason
        : new DOMException("Command aborted", "AbortError");
    }
    return {
      exitCode,
      stdout: new TextDecoder().decode(stdoutBytes),
      stdoutBytes,
      stderr: new TextDecoder().decode(stderrBytes),
    };
  } finally {
    request.signal?.removeEventListener("abort", abort);
    if (timer !== undefined) clearTimeout(timer);
    if (killTimer !== undefined) clearTimeout(killTimer);
  }
}

export function bunCommandRunner(request: CommandRequest): Promise<CommandResult> {
  return runCommand(
    request,
    (stdin) =>
      spawnNativeCommand({
        argv: [request.command, ...request.args],
        env: request.env,
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        ...(stdin === undefined ? {} : { stdin }),
        detached: process.platform !== "win32",
      }),
    true,
  );
}

export function createSupervisedCommandRunner(lockFd: number): CommandRunner {
  if (!Number.isSafeInteger(lockFd) || lockFd < 0) throw new TypeError("lockFd must be a non-negative safe integer");
  return (request) =>
    runCommand(
      request,
      (stdin) =>
        spawnSupervisedCommand({
          argv: [request.command, ...request.args],
          env: request.env,
          lockFd,
          ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
          ...(stdin === undefined ? {} : { stdin }),
          ...(request.executionCustody === undefined ? {} : { executionCustody: request.executionCustody }),
        }),
      false,
    );
}

export function passed(checks: readonly { readonly bucket: string }[]): boolean {
  return checks.length > 0 && checks.every(isPassed);
}
/** GitHub treats successful, neutral, and skipped terminal check runs as non-failing CI authority. */
export function isPassed(check: { readonly bucket: string }): boolean {
  return (
    check.bucket === "pass" || check.bucket === "PASS" || check.bucket === "skipping" || check.bucket === "SKIPPING"
  );
}
type CiCheck = Readonly<{
  readonly name: string;
  readonly state: string;
  readonly bucket: string;
  readonly needsHuman?: boolean;
}>;
type CiPolicy = Readonly<{ readonly requirePassedCi?: boolean; readonly requiredCiChecks?: readonly string[] }>;
export function ciAuthorizationFingerprint(
  repository: Pick<CiPolicy, "requiredCiChecks">,
  headSha: string,
  baseSha: string,
  checks: readonly (CiCheck & { readonly running?: boolean })[],
): string {
  const required = [...(repository.requiredCiChecks ?? [])].sort();
  const evidence = checks
    .map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, running: check.running === true }))
    .sort((left, right) => canonicalizeJson(left).localeCompare(canonicalizeJson(right)));
  return sha256Hex(
    canonicalizeJson({
      headSha: headSha.toLowerCase(),
      baseSha: baseSha.toLowerCase(),
      requiredChecks: required,
      evidence,
    }),
  );
}
export function isNeedsHuman(check: CiCheck): boolean {
  return (
    check.needsHuman === true || `${check.name} ${check.state} ${check.bucket}`.toLowerCase().includes("needs-human")
  );
}
/** Checks whose failure is expected to be resolved by the review being produced. */
export function isReviewGeneratedCheck(check: Pick<CiCheck, "name">): boolean {
  return /^(validate exact-head pr contract|pr contract bootstrap)$/i.test(check.name.trim());
}
/** Proves the exact current CI policy; the gateway supplies only checks for the current PR head. */
export function ciProofPassed(repository: CiPolicy, checks: readonly CiCheck[]): boolean {
  const required = repository.requiredCiChecks ?? [];
  const gating = checks;
  if (required.length === 0) return gating.length > 0 && gating.every(isPassed);
  return (
    required.every((name) => {
      const matches = gating.filter((check) => check.name === name);
      return matches.length === 1 && isPassed(matches[0]!);
    }) && gating.every(isPassed)
  );
}
export function ciStatus(repository: CiPolicy, checks: readonly CiCheck[]): "PASSED" | "FAILED" | "PENDING" {
  if (ciProofPassed(repository, checks)) return "PASSED";
  const required = new Set(repository.requiredCiChecks ?? []);
  const failed = (check: CiCheck): boolean => check.bucket === "fail" || check.bucket === "FAIL";
  return checks.some((check) => failed(check) || (required.has(check.name) && failed(check))) ? "FAILED" : "PENDING";
}
export function storedReviewConfigId(repository: RepositoryConfig): string {
  if (repository.reviewConfigId === undefined || repository.reviewConfigId.length === 0)
    throw new TypeError(`Enabled repository ${repository.id} has no review policy`);
  return repository.reviewConfigId;
}
export function required(environment: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = environment[name];
  if (value === undefined || value.length === 0)
    throw new TypeError(`${name} must be set for the production review runtime`);
  return value;
}
export function githubHost(apiUrl: string | undefined): string | undefined {
  if (apiUrl === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new TypeError("github.apiUrl must be an absolute URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw new TypeError("github.apiUrl must be an HTTPS origin");
  return url.host === "api.github.com" ? "github.com" : url.host;
}
