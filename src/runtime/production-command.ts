import type { RepositoryConfig } from "../config/types.js";
import type { CommandRequest, CommandResult } from "../github-user/types.js";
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
  const child = Bun.spawn([request.command, ...request.args], {
    env: request.env,
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(process.platform === "win32" ? {} : { detached: true }),
  });
  const stdout = child.stdout.getReader();
  const stderr = child.stderr.getReader();
  let failure: CommandExecutionFailure | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let termination: Promise<void> | undefined;
  const signal = (value: "SIGTERM" | "SIGKILL"): void => {
    try {
      if (process.platform !== "win32") process.kill(-child.pid, value);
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
      }
    } catch (error) {
      if (failure === undefined) throw error;
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(failure === undefined ? size : 0);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  };
  const timer = setTimeout(() => stop("timeout"), timeout);
  try {
    const [stdoutBytes, stderrBytes, exitCode] = await Promise.all([collect(stdout, stdoutLimit, "stdout_overflow"), collect(stderr, stderrLimit, "stderr_overflow"), child.exited]);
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
export function isPassed(check: { readonly bucket: string }): boolean { return check.bucket === "pass" || check.bucket === "PASS"; }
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
