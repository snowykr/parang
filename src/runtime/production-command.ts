import type { RepositoryConfig } from "../config/types.js";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { CommandRequest, CommandResult, CommandRunner } from "../github-user/types.js";
import type { CiProofFields, CiRollupState } from "../storage/repository-types.js";
import {
  CommandNotStartedError,
  type NativeCommandProcess,
  spawnNativeCommand,
  spawnSupervisedCommand,
  UndrainedCommandError,
} from "./native-child-process.js";

export { CommandNotStartedError, UndrainedCommandError };
export const MAX_COMMAND_STDIN_BYTES = 1_048_576;
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;
export const MAX_COMMAND_OUTPUT_BYTES = 8_388_608;
export const COMMAND_TERMINATION_GRACE_MS = 250;
export type CommandExecutionFailure = "timeout" | "stdout_overflow" | "stderr_overflow";
/** A review producer aborted after supervisor exit and complete output EOF. */
export class DrainedReviewAbortError extends Error {
  constructor(
    readonly stdout: string,
    cause: unknown,
  ) {
    super("Review producer aborted after supervised drain", { cause });
    this.name = "DrainedReviewAbortError";
  }
}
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
/** Budget failure after the supervised producer and output readers terminated. */
export class DrainedReviewBudgetError extends CommandExecutionError {
  constructor(kind: CommandExecutionFailure) {
    super(kind);
    this.name = "DrainedReviewBudgetError";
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
  certifyPreSpawnFailure = false,
): Promise<CommandResult> {
  const prepared = (() => {
    try {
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
      return { stdin, stdoutLimit, stderrLimit, timeout };
    } catch (error) {
      if (certifyPreSpawnFailure)
        throw error instanceof CommandNotStartedError ? error : new CommandNotStartedError(error);
      throw error;
    }
  })();
  const { stdin, stdoutLimit, stderrLimit, timeout } = prepared;
  const child = spawn(stdin);
  const childPid = child.pid;
  const stdout = child.stdout.getReader();
  const stderr = child.stderr.getReader();
  const exited = child.exited;
  let failure: CommandExecutionFailure | undefined;
  let aborted = false;
  const preserveReviewOutput = certifyPreSpawnFailure && request.env.PARANG_REVIEW_TERMINAL_SOCKET !== undefined;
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
    if (!preserveReviewOutput) cancelStreams();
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
          if (aborted && preserveReviewOutput) failure = kind;
          else stop(kind);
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
      if ((failure === undefined && !aborted) || (aborted && preserveReviewOutput)) throw error;
    } finally {
      reader.releaseLock();
    }
    if (failure !== undefined || (aborted && !preserveReviewOutput)) return new Uint8Array();
    const bytes = new Uint8Array(request.discardOutput ? 0 : retainedSize);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };
  const timer = timeout === Infinity ? undefined : setTimeout(() => stop("timeout"), timeout);
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let onDrainAbort: (() => void) | undefined;
  try {
    const collected = Promise.all([
      collect(stdout, stdoutLimit, "stdout_overflow"),
      collect(stderr, stderrLimit, "stderr_overflow"),
      exited,
    ]);
    const [stdoutBytes, stderrBytes, exitCode] = await (preserveReviewOutput
      ? Promise.race([
          collected,
          new Promise<never>((_resolve, reject) => {
            const signal = request.signal;
            onDrainAbort = () => {
              drainTimer = setTimeout(() => reject(new UndrainedCommandError()), 5_000);
            };
            if (signal?.aborted) onDrainAbort();
            else signal?.addEventListener("abort", onDrainAbort, { once: true });
          }),
        ])
      : collected);
    if (failure !== undefined) {
      await termination;
      if (preserveReviewOutput) throw new DrainedReviewBudgetError(failure);
      throw new CommandExecutionError(failure);
    }
    if (aborted) {
      await termination;
      if (preserveReviewOutput)
        throw new DrainedReviewAbortError(new TextDecoder().decode(stdoutBytes), request.signal?.reason);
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
  } catch (error) {
    if (certifyPreSpawnFailure) {
      if (error instanceof UndrainedCommandError) {
        cancelStreams();
        signal("SIGKILL");
        throw error;
      }
      cancelStreams();
      signal("SIGTERM");
      // A failed output reader is not proof that the supervisor or its children drained.
      // Do not wait forever for a lost helper with a surviving descendant.
      if (preserveReviewOutput) {
        let bound: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            exited,
            new Promise<never>((_resolve, reject) => {
              bound = setTimeout(() => reject(new UndrainedCommandError()), 5_000);
            }),
          ]);
        } finally {
          if (bound !== undefined) clearTimeout(bound);
        }
      } else await exited;
    }
    throw error;
  } finally {
    request.signal?.removeEventListener("abort", abort);
    if (onDrainAbort) request.signal?.removeEventListener("abort", onDrainAbort);
    if (drainTimer !== undefined) clearTimeout(drainTimer);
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

const supervisedCommandRunnerBrand: unique symbol = Symbol("SupervisedCommandRunner");
const supervisedCommandRunners = new WeakSet<CommandRunner>();

export type SupervisedCommandRunner = CommandRunner & {
  readonly [supervisedCommandRunnerBrand]: true;
};

export function isSupervisedCommandRunner(runner: unknown): runner is SupervisedCommandRunner {
  return typeof runner === "function" && supervisedCommandRunners.has(runner as CommandRunner);
}

function snapshotCommandRequest(
  request: CommandRequest,
  executionCustody: CommandRequest["executionCustody"],
): CommandRequest {
  const command = request.command;
  const args = [...request.args];
  const env = { ...request.env };
  const signal = request.signal;
  const cwd = request.cwd;
  const stdin = request.stdin;
  const timeoutMs = request.timeoutMs;
  const deadlineMs = request.deadlineMs;
  const discardOutput = request.discardOutput;
  const truncateOutput = request.truncateOutput;
  const maxStdoutBytes = request.maxStdoutBytes;
  const maxStderrBytes = request.maxStderrBytes;
  return {
    command,
    args,
    env,
    ...(signal === undefined ? {} : { signal }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(stdin === undefined ? {} : { stdin: typeof stdin === "string" ? stdin : stdin.slice() }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    ...(discardOutput === undefined ? {} : { discardOutput }),
    ...(truncateOutput === undefined ? {} : { truncateOutput }),
    ...(maxStdoutBytes === undefined ? {} : { maxStdoutBytes }),
    ...(maxStderrBytes === undefined ? {} : { maxStderrBytes }),
    ...(executionCustody === undefined
      ? {}
      : {
          executionCustody: {
            databasePath: executionCustody.databasePath,
            executionId: executionCustody.executionId,
            ...(executionCustody.gatewayClaimToken === undefined
              ? {}
              : { gatewayClaimToken: executionCustody.gatewayClaimToken }),
          },
        }),
  };
}

export function createSupervisedCommandRunner(
  lockFd: number,
  prepareRequest?: (request: CommandRequest) => CommandRequest,
  onSupervisorStarted?: (request: CommandRequest, alive: () => boolean) => void,
): SupervisedCommandRunner {
  if (!Number.isSafeInteger(lockFd) || lockFd < 0) throw new TypeError("lockFd must be a non-negative safe integer");
  const runner: CommandRunner = (request) => {
    let prepared: CommandRequest;
    let spawnInput: {
      readonly argv: readonly string[];
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly lockFd: number;
      readonly cwd?: string;
      readonly executionCustody?: NonNullable<CommandRequest["executionCustody"]>;
    };
    try {
      const custody = request.executionCustody;
      const boundCustody = custody === undefined ? undefined : { ...custody };
      prepared = snapshotCommandRequest(prepareRequest === undefined ? request : prepareRequest(request), boundCustody);
      spawnInput = {
        argv: [prepared.command, ...prepared.args],
        env: prepared.env,
        lockFd,
        ...(prepared.cwd === undefined ? {} : { cwd: prepared.cwd }),
        ...(prepared.executionCustody === undefined ? {} : { executionCustody: prepared.executionCustody }),
      };
    } catch (error) {
      return Promise.reject(error instanceof CommandNotStartedError ? error : new CommandNotStartedError(error));
    }
    return runCommand(
      prepared,
      (stdin) =>
        spawnSupervisedCommand({
          ...spawnInput,
          ...(stdin === undefined ? {} : { stdin }),
          ...(onSupervisorStarted === undefined
            ? {}
            : { onSupervisorStarted: (alive: () => boolean) => onSupervisorStarted(prepared, alive) }),
        }),
      false,
      true,
    );
  };
  supervisedCommandRunners.add(runner);
  return runner as SupervisedCommandRunner;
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
  readonly running?: boolean;
}>;
type ObservedChecks = readonly CiCheck[] & { readonly rollupState?: CiRollupState };
type CiPolicy = Readonly<{ readonly requirePassedCi?: boolean; readonly requiredCiChecks?: readonly string[] }>;
export function ciAuthorizationFingerprint(
  repository: Pick<CiPolicy, "requiredCiChecks">,
  headSha: string,
  baseSha: string,
  checks: ObservedChecks,
): string {
  return evaluateCi(repository, headSha, baseSha, checks).ciFingerprint;
}

function requiredCheckResult(required: readonly string[], checks: readonly CiCheck[]): CiProofFields["ciPolicyResult"] {
  if (!checks.some((check) => !isNeedsHuman(check))) return "NO_EVIDENCE";
  for (const name of required) {
    const matches = checks.filter((check) => check.name === name);
    if (!matches.length) return "MISSING";
    if (matches.length > 1) return "DUPLICATE";
    if (isNeedsHuman(matches[0]!) || !isPassed(matches[0]!)) return "UNSATISFIED";
  }
  return "SATISFIED";
}

/** GitHub supplies the verdict. Only explicitly named checks impose additional policy. */
export function evaluateCi(
  repository: CiPolicy,
  headSha: string,
  baseSha: string,
  checks: ObservedChecks,
): CiProofFields & {
  readonly status: "PASSED" | "FAILED" | "PENDING";
  readonly running: boolean;
  readonly ciFingerprint: string;
} {
  const required = [...(repository.requiredCiChecks ?? [])].sort();
  const ciPolicyResult = requiredCheckResult(required, checks);
  const { rollupState } = checks;
  if (rollupState === undefined) throw new Error("Missing GitHub status check rollup state");
  const status =
    rollupState === "ERROR" || rollupState === "FAILURE"
      ? "FAILED"
      : rollupState === "SUCCESS" && ciPolicyResult === "SATISFIED"
        ? "PASSED"
        : "PENDING";
  const unfinished = checks.filter((check) => check.running);
  const running = unfinished.length > 0;
  const proof: CiProofFields = { ciEvaluatorVersion: 1, rollupState, ciPolicyResult };
  let ciActivity: CiProofFields["ciActivity"];
  if (rollupState === "EXPECTED" || rollupState === "PENDING") {
    ciActivity = "pending";
    if (rollupState === "PENDING" && running) {
      if (unfinished.some((check) => check.state === "IN_PROGRESS")) ciActivity = "in_progress";
      else if (unfinished.every((check) => check.state === "QUEUED")) ciActivity = "queued";
    }
  }
  const evidence = checks
    .map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, running: check.running === true }))
    .sort((left, right) => canonicalizeJson(left).localeCompare(canonicalizeJson(right)));
  const ciFingerprint = sha256Hex(
    canonicalizeJson({
      ...proof,
      headSha: headSha.toLowerCase(),
      baseSha: baseSha.toLowerCase(),
      requiredChecks: required,
      evidence,
    }),
  );
  return { ...proof, status, running, ciFingerprint, ...(ciActivity === undefined ? {} : { ciActivity }) };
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
