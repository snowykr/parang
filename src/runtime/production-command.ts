import { spawn } from "node:child_process";
import { constants } from "node:os";
import { Readable } from "node:stream";
import type { RepositoryConfig } from "../config/types.js";
import type { CommandRequest, CommandResult } from "../github-user/types.js";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
export const MAX_COMMAND_STDIN_BYTES = 1_048_576;
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;
export const MAX_COMMAND_OUTPUT_BYTES = 8_388_608;
export const COMMAND_TERMINATION_GRACE_MS = 250;
export type CommandExecutionFailure = "timeout" | "stdout_overflow" | "stderr_overflow";
export class CommandExecutionError extends Error {
  constructor(readonly kind: CommandExecutionFailure) {
    super(kind === "timeout" ? "Command timed out" : `Command ${kind === "stdout_overflow" ? "stdout" : "stderr"} exceeded output limit`);
    this.name = "CommandExecutionError";
  }
}
function positive(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1) throw new TypeError(`${name} must be a positive safe integer`);
  return result;
}
export async function bunCommandRunner(request: CommandRequest): Promise<CommandResult> {
  const stdin = request.stdin === undefined ? undefined : typeof request.stdin === "string" ? new TextEncoder().encode(request.stdin) : request.stdin;
  if (stdin !== undefined && stdin.byteLength > MAX_COMMAND_STDIN_BYTES) throw new RangeError(`Command stdin exceeds ${MAX_COMMAND_STDIN_BYTES} bytes`);
  const stdoutLimit = positive(request.maxStdoutBytes, MAX_COMMAND_OUTPUT_BYTES, "maxStdoutBytes");
  const stderrLimit = positive(request.maxStderrBytes, MAX_COMMAND_OUTPUT_BYTES, "maxStderrBytes");
  const timeout = Math.min(positive(request.timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, "timeoutMs"), request.deadlineMs === undefined ? Infinity : Math.max(0, request.deadlineMs - Date.now()));
  if (timeout < 1 || !Number.isFinite(timeout)) {
    if (timeout === Infinity) throw new TypeError("Invalid command timeout");
    throw new CommandExecutionError("timeout");
  }
  const child = spawn(request.command, [...request.args], {
    env: request.env,
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  if (child.pid === undefined || child.stdout === null || child.stderr === null) {
    child.kill();
    throw new Error("Command failed to expose its process streams");
  }
  const childPid = child.pid;
  if (stdin !== undefined) child.stdin!.end(stdin);
  const stdout = (Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>).getReader();
  const stderr = (Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>).getReader();
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) =>
      resolve(code ?? (signal === null ? -1 : 128 + constants.signals[signal])),
    );
  });
  let failure: CommandExecutionFailure | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let termination: Promise<void> | undefined;
  const signal = (value: "SIGTERM" | "SIGKILL"): void => {
    try {
      if (process.platform !== "win32") process.kill(-childPid, value);
      else child.kill(value);
    } catch {
      try { child.kill(value); } catch {}
    }
  };
  const cancelStreams = (): void => {
    void stdout.cancel().catch(() => undefined);
    void stderr.cancel().catch(() => undefined);
  };
  const stop = (kind: CommandExecutionFailure): void => {
    if (failure !== undefined) return;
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
  const collect = async (reader: ReadableStreamDefaultReader<Uint8Array>, limit: number, kind: "stdout_overflow" | "stderr_overflow"): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let bytesSinceYield = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          stop(kind);
          break;
        }
        chunks.push(value);
        bytesSinceYield += value.byteLength;
        if (bytesSinceYield >= 262_144) {
          bytesSinceYield = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    } catch (error) {
      if (failure === undefined) throw error;
    } finally {
      reader.releaseLock();
    }
    if (failure !== undefined) return new Uint8Array();
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  };
  const timer = setTimeout(() => stop("timeout"), timeout);
  try {
    const [stdoutBytes, stderrBytes, exitCode] = await Promise.all([collect(stdout, stdoutLimit, "stdout_overflow"), collect(stderr, stderrLimit, "stderr_overflow"), exited]);
    if (failure !== undefined) {
      await termination;
      throw new CommandExecutionError(failure);
    }
    return { exitCode, stdout: new TextDecoder().decode(stdoutBytes), stdoutBytes, stderr: new TextDecoder().decode(stderrBytes) };
  } finally {
    clearTimeout(timer);
    if (killTimer !== undefined) clearTimeout(killTimer);
  }
}
export function passed(checks: readonly { readonly bucket: string }[]): boolean { return checks.length > 0 && checks.every(isPassed); }
/** GitHub treats successful, neutral, and skipped terminal check runs as non-failing CI authority. */
export function isPassed(check: { readonly bucket: string }): boolean {
  return check.bucket === "pass" || check.bucket === "PASS" || check.bucket === "skipping" || check.bucket === "SKIPPING";
}
type CiCheck = Readonly<{ readonly name: string; readonly state: string; readonly bucket: string; readonly needsHuman?: boolean }>;
type CiPolicy = Readonly<{ readonly requirePassedCi?: boolean; readonly requiredCiChecks?: readonly string[] }>;
export function ciAuthorizationFingerprint(
  repository: Pick<CiPolicy, "requiredCiChecks">,
  headSha: string,
  baseSha: string,
  checks: readonly (CiCheck & { readonly running?: boolean })[],
): string {
  const required = [...(repository.requiredCiChecks ?? [])].sort();
  const requiredSet = new Set(required);
  const evidence = checks
    .filter(check => !isNeedsHuman(check) && (required.length === 0 || requiredSet.has(check.name)))
    .map(check => ({ name: check.name, state: check.state, bucket: check.bucket, running: check.running === true }))
    .sort((left, right) => canonicalizeJson(left).localeCompare(canonicalizeJson(right)));
  return sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), baseSha: baseSha.toLowerCase(), requiredChecks: required, evidence }));
}
export function isNeedsHuman(check: CiCheck): boolean {
  return check.needsHuman === true
    || /^(validate exact-head pr contract|pr contract bootstrap)$/i.test(check.name.trim())
    || `${check.name} ${check.state} ${check.bucket}`.toLowerCase().includes("needs-human");
}
/** Proves the exact current CI policy; the gateway supplies only checks for the current PR head. */
export function ciProofPassed(repository: CiPolicy, checks: readonly CiCheck[]): boolean {
  const required = repository.requiredCiChecks ?? [];
  const gating = checks.filter((check) => !isNeedsHuman(check));
  if (required.length === 0) return gating.length > 0 && gating.every(isPassed);
  return required.every((name) => {
    const matches = gating.filter((check) => check.name === name);
    return matches.length === 1 && isPassed(matches[0]!);
  }) && gating.every(isPassed);
}
export function ciStatus(repository: CiPolicy, checks: readonly CiCheck[]): "PASSED" | "FAILED" | "PENDING" {
  if (ciProofPassed(repository, checks)) return "PASSED";
  const required = new Set(repository.requiredCiChecks ?? []);
  const failed = (check: CiCheck): boolean => check.bucket === "fail" || check.bucket === "FAIL";
  return checks.some((check) => !isNeedsHuman(check) && (failed(check) || required.has(check.name) && failed(check)))
    ? "FAILED"
    : "PENDING";
}
export function storedReviewConfigId(repository: RepositoryConfig): string {
  if (repository.reviewConfigId === undefined || repository.reviewConfigId.length === 0) throw new TypeError(`Enabled repository ${repository.id} has no review policy`);
  return repository.reviewConfigId;
}
export function required(environment: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = environment[name];
  if (value === undefined || value.length === 0) throw new TypeError(`${name} must be set for the production review runtime`);
  return value;
}
export function githubHost(apiUrl: string | undefined): string | undefined {
  if (apiUrl === undefined) return undefined;
  let url: URL;
  try { url = new URL(apiUrl); } catch { throw new TypeError("github.apiUrl must be an absolute URL"); }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") throw new TypeError("github.apiUrl must be an HTTPS origin");
  return url.host === "api.github.com" ? "github.com" : url.host;
}
