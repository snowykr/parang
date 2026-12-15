import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";
import { Database } from "bun:sqlite";
import { closeSync, readdirSync, readFileSync, readSync, writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const CONTROL_FD = 3;
const LOCK_FD = 4;
const CONFIG_FD = 5;
const STDIN_FD = 6;
const STATUS_FD = 7;
const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;
const EINTR = 4;
const ECHILD = 10;
const EACCES = 13;
const SIGTERM = 15;
const SIGKILL = 9;
const TERMINATION_GRACE_MS = 250;
const F_SETFL = 4;
const O_NONBLOCK = 0x800;
let terminationRequested = false;

process.on("SIGTERM", () => {
  terminationRequested = true;
});
process.on("SIGINT", () => {
  terminationRequested = true;
});
process.on("SIGHUP", () => {
  terminationRequested = true;
});
process.on("SIGPIPE", () => {});

const libc = dlopen("libc.so.6", {
  prctl: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  kill: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  __errno_location: { args: [], returns: FFIType.ptr },
  posix_spawn_file_actions_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_adddup2: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_addclose: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  posix_spawn_file_actions_addchdir_np: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  posix_spawn_file_actions_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_init: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnattr_setflags: { args: [FFIType.ptr, FFIType.i16], returns: FFIType.i32 },
  posix_spawnattr_setpgroup: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  posix_spawnattr_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
  posix_spawnp: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
}).symbols;

interface SupervisedCommandConfig {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly executionCustody?: {
    readonly databasePath: string;
    readonly executionId: string;
    readonly gatewayClaimToken?: string;
  };
}

class CommandSpawnError extends Error {
  constructor(readonly errno: number) {
    super(`supervisor command spawn failed with errno ${errno}`);
  }

  get exitCode(): number {
    return this.errno === EACCES ? 126 : 127;
  }
}

function pointerVector(values: readonly string[]): { readonly vector: BigUint64Array; readonly storage: Buffer[] } {
  const storage = values.map((value) => Buffer.from(`${value}\0`));
  const vector = new BigUint64Array(storage.length + 1);
  storage.forEach((value, index) => {
    vector[index] = BigInt(ptr(value));
  });
  return { vector, storage };
}

function errno(): number {
  const address = libc.__errno_location();
  if (address === null) throw new Error("supervisor could not read errno");
  return new Int32Array(toArrayBuffer(address, 0, Int32Array.BYTES_PER_ELEMENT))[0]!;
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {}
}

function writeStatus(line: string): void {
  try {
    writeSync(STATUS_FD, `${line}\n`);
  } catch {
    // The worker may have died; draining and durable proof must continue without its reader.
  }
}

function statusDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n\0]/g, " ").slice(0, 240) || "unknown supervisor failure";
}

function readConfig(): SupervisedCommandConfig {
  const chunks: Buffer[] = [];
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const bytesRead = readSync(CONFIG_FD, buffer, 0, buffer.byteLength, null);
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (parsed === null || typeof parsed !== "object") throw new TypeError("supervisor configuration is invalid");
  const config = parsed as SupervisedCommandConfig;
  if (!Array.isArray(config.argv) || config.argv.length === 0 || typeof config.argv[0] !== "string")
    throw new TypeError("supervisor command argv is invalid");
  if (config.env === null || typeof config.env !== "object") throw new TypeError("supervisor command env is invalid");
  return config;
}

function setNonblocking(fd: number): void {
  if (libc.fcntl(fd, F_SETFL, O_NONBLOCK) !== 0) throw new Error("supervisor could not set a pipe nonblocking");
}

function spawnCommand(config: SupervisedCommandConfig): {
  readonly pid: number;
  readonly stdout: number;
  readonly stderr: number;
} {
  const stdoutPipe = new Int32Array(2);
  const stderrPipe = new Int32Array(2);
  if (libc.pipe2(ptr(stdoutPipe), 0x80000) !== 0) throw new Error("supervisor could not create command output pipes");
  if (libc.pipe2(ptr(stderrPipe), 0x80000) !== 0) {
    closeSync(stdoutPipe[0]!);
    closeSync(stdoutPipe[1]!);
    throw new Error("supervisor could not create command output pipes");
  }
  const opened = [stdoutPipe[0]!, stdoutPipe[1]!, stderrPipe[0]!, stderrPipe[1]!];
  const actions = Buffer.alloc(512);
  // glibc posix_spawnattr_t contains two 128-byte sigset_t values (336 bytes on Linux LP64).
  const attributes = Buffer.alloc(512);
  let actionsInitialized = false;
  let attributesInitialized = false;
  try {
    if (libc.posix_spawn_file_actions_init(ptr(actions)) !== 0)
      throw new Error("supervisor could not initialize command spawn actions");
    actionsInitialized = true;
    for (const [source, target] of [
      [STDIN_FD, 0],
      [stdoutPipe[1]!, 1],
      [stderrPipe[1]!, 2],
    ] as const) {
      if (libc.posix_spawn_file_actions_adddup2(ptr(actions), source, target) !== 0)
        throw new Error("supervisor could not configure command descriptors");
    }
    for (const fd of opened)
      if (libc.posix_spawn_file_actions_addclose(ptr(actions), fd) !== 0)
        throw new Error("supervisor could not seal command output descriptors");
    if (
      libc.posix_spawn_file_actions_addclose(ptr(actions), LOCK_FD) !== 0 ||
      libc.posix_spawn_file_actions_addclose(ptr(actions), CONTROL_FD) !== 0 ||
      libc.posix_spawn_file_actions_addclose(ptr(actions), CONFIG_FD) !== 0 ||
      libc.posix_spawn_file_actions_addclose(ptr(actions), STATUS_FD) !== 0 ||
      libc.posix_spawn_file_actions_addclose(ptr(actions), STDIN_FD) !== 0
    )
      throw new Error("supervisor could not seal command control descriptors");
    let cwdStorage: Buffer | undefined;
    if (config.cwd !== undefined) {
      cwdStorage = Buffer.from(`${config.cwd}\0`);
      if (libc.posix_spawn_file_actions_addchdir_np(ptr(actions), ptr(cwdStorage)) !== 0)
        throw new Error("supervisor could not configure command cwd");
    }
    if (libc.posix_spawnattr_init(ptr(attributes)) !== 0)
      throw new Error("supervisor could not initialize command spawn attributes");
    attributesInitialized = true;
    if (
      libc.posix_spawnattr_setflags(ptr(attributes), 2) !== 0 ||
      libc.posix_spawnattr_setpgroup(ptr(attributes), 0) !== 0
    )
      throw new Error("supervisor could not isolate command process group");
    const argv = pointerVector(config.argv);
    const environment = pointerVector(
      Object.entries(config.env)
        .filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(([key, value]) => `${key}=${value}`),
    );
    setNonblocking(stdoutPipe[0]!);
    setNonblocking(stderrPipe[0]!);
    const childPid = new Int32Array(1);
    const previousPath = process.env.PATH;
    if (!config.argv[0]!.includes("/")) {
      if (config.env.PATH === undefined) delete process.env.PATH;
      else process.env.PATH = config.env.PATH;
    }
    let result: number;
    try {
      result = libc.posix_spawnp(
        ptr(childPid),
        ptr(argv.storage[0]!),
        ptr(actions),
        ptr(attributes),
        ptr(argv.vector),
        ptr(environment.vector),
      );
    } finally {
      if (!config.argv[0]!.includes("/")) {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    }
    if (result !== 0) throw new CommandSpawnError(result);
    // The spawned command owns the only remaining reference through fd 0. Drop
    // the supervisor's copy now: holding it for the whole review would keep the
    // credential envelope readable through /proc/<supervisor>/fd/6 by other host
    // processes of this account.
    closeQuietly(STDIN_FD);
    try {
      closeSync(stdoutPipe[1]!);
    } catch {}
    try {
      closeSync(stderrPipe[1]!);
    } catch {}
    return { pid: childPid[0]!, stdout: stdoutPipe[0]!, stderr: stderrPipe[0]! };
  } catch (error) {
    for (const fd of opened) {
      try {
        closeSync(fd);
      } catch {}
    }
    throw error;
  } finally {
    if (attributesInitialized) libc.posix_spawnattr_destroy(ptr(attributes));
    if (actionsInitialized) libc.posix_spawn_file_actions_destroy(ptr(actions));
  }
}

function directChildren(): Set<number> {
  const children = new Set<number>();
  const taskIds = readdirSync(`/proc/${process.pid}/task`);
  for (const taskId of taskIds) {
    let list: string;
    try {
      list = readFileSync(`/proc/${process.pid}/task/${taskId}/children`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const value of list.trim().split(/\s+/)) {
      const pid = Number(value);
      if (Number.isSafeInteger(pid) && pid > 0) children.add(pid);
    }
  }
  return children;
}

function signalOwned(children: ReadonlySet<number>, signal: number): void {
  for (const pid of children) libc.kill(pid, signal);
}

function exitCode(status: number): number {
  const signal = status & 0x7f;
  return signal === 0 ? (status >> 8) & 0xff : signal === 0x7f ? -1 : 128 + signal;
}

function confirmNoChildren(): boolean {
  for (;;) {
    const status = new Int32Array(1);
    const result = libc.waitpid(-1, ptr(status), WNOHANG);
    if (result > 0) continue;
    if (result === 0) return false;
    const waitErrno = errno();
    if (waitErrno === EINTR) continue;
    return waitErrno === ECHILD;
  }
}

function drainOutput(fd: number | undefined, target: number, forwarding: { enabled: boolean }): number | undefined {
  if (fd === undefined) return undefined;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let bytesThisTurn = 0;
  while (bytesThisTurn < 256 * 1024) {
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, buffer, 0, buffer.byteLength, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") return fd;
      closeSync(fd);
      return undefined;
    }
    if (bytesRead === 0) {
      closeSync(fd);
      return undefined;
    }
    bytesThisTurn += bytesRead;
    if (forwarding.enabled) {
      try {
        let offset = 0;
        while (offset < bytesRead) offset += writeSync(target, buffer, offset, bytesRead - offset);
      } catch {
        forwarding.enabled = false;
      }
    }
  }
  return fd;
}

function controlClosed(): boolean {
  const byte = Buffer.allocUnsafe(1);
  try {
    const bytesRead = readSync(CONTROL_FD, byte, 0, 1, null);
    return bytesRead === 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EAGAIN" || code === "EWOULDBLOCK") return false;
    return true;
  }
}

async function drainAllChildren(
  rootPid: number,
  outputPipes: { readonly stdout: number; readonly stderr: number },
  cancelInitially = false,
): Promise<number> {
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  let rootExitCode: number | undefined;
  let terminating = cancelInitially;
  let termStartedAt: number | undefined = cancelInitially ? performance.now() : undefined;
  let killed = false;
  let emptyWaits = 0;
  const stdoutForwarding = { enabled: true };
  const stderrForwarding = { enabled: true };
  const owned = new Set<number>([rootPid]);
  stdoutFd = outputPipes.stdout;
  stderrFd = outputPipes.stderr;

  for (;;) {
    stdoutFd = drainOutput(stdoutFd, 1, stdoutForwarding);
    stderrFd = drainOutput(stderrFd, 2, stderrForwarding);

    for (;;) {
      const status = new Int32Array(1);
      const result = libc.waitpid(-1, ptr(status), WNOHANG);
      if (result > 0) {
        owned.delete(result);
        if (result === rootPid) rootExitCode = exitCode(status[0]!);
        emptyWaits = 0;
        continue;
      }
      if (result === 0) break;
      const waitErrno = errno();
      if (waitErrno === EINTR) continue;
      if (waitErrno === ECHILD) {
        if (rootExitCode === undefined) throw new Error("supervisor lost the command status before ECHILD");
        emptyWaits += 1;
        break;
      }
      throw new Error(`supervisor waitpid failed with errno ${waitErrno}`);
    }

    const children = directChildren();
    for (const pid of children) owned.add(pid);
    if (!terminating && (rootExitCode !== undefined || terminationRequested || controlClosed())) {
      terminating = true;
      termStartedAt = performance.now();
      signalOwned(children, SIGTERM);
      signalOwned(owned, SIGTERM);
    }
    if (terminating && !killed && performance.now() - termStartedAt! >= TERMINATION_GRACE_MS) {
      killed = true;
      signalOwned(children, SIGKILL);
      signalOwned(owned, SIGKILL);
    } else if (terminating && !killed) {
      signalOwned(children, SIGTERM);
      signalOwned(owned, SIGTERM);
    } else if (terminating && killed) {
      signalOwned(children, SIGKILL);
      signalOwned(owned, SIGKILL);
    }

    if (emptyWaits > 0 && children.size === 0 && rootExitCode !== undefined) {
      // Only waitpid returning ECHILD is accepted as the drain proof.
      break;
    }
    await delay(10);
  }

  stdoutFd = drainOutput(stdoutFd, 1, stdoutForwarding);
  stderrFd = drainOutput(stderrFd, 2, stderrForwarding);
  if (stdoutFd !== undefined || stderrFd !== undefined) {
    // ECHILD is the process proof; pipe EOF is separately required to avoid leaving output holders behind.
    while (stdoutFd !== undefined || stderrFd !== undefined) {
      stdoutFd = drainOutput(stdoutFd, 1, stdoutForwarding);
      stderrFd = drainOutput(stderrFd, 2, stderrForwarding);
      await delay(10);
    }
  }
  return rootExitCode!;
}

async function emergencyDrainCurrentChildren(): Promise<void> {
  let termStartedAt: number | undefined;
  for (;;) {
    const children = directChildren();
    if (termStartedAt === undefined && children.size > 0) termStartedAt = performance.now();
    const signal =
      termStartedAt !== undefined && performance.now() - termStartedAt >= TERMINATION_GRACE_MS ? SIGKILL : SIGTERM;
    signalOwned(children, signal);
    for (;;) {
      const status = new Int32Array(1);
      const result = libc.waitpid(-1, ptr(status), WNOHANG);
      if (result > 0) continue;
      if (result === 0) break;
      const waitErrno = errno();
      if (waitErrno === EINTR) continue;
      if (waitErrno === ECHILD) return;
      throw new Error(`supervisor emergency waitpid failed with errno ${waitErrno}`);
    }
    if (terminationRequested && termStartedAt === undefined && children.size > 0) termStartedAt = performance.now();
    // The grace timer only controls escalation; it is never used as evidence of exhaustion.
    await delay(10);
  }
}

function persistDrained(custody: NonNullable<SupervisedCommandConfig["executionCustody"]>): void {
  const database = new Database(custody.databasePath, { create: false, strict: true });
  try {
    database.exec("PRAGMA busy_timeout = 5000;");
    database.exec("BEGIN IMMEDIATE;");
    try {
      const result =
        custody.gatewayClaimToken === undefined
          ? database
              .query("UPDATE controller_worktree_executions_v1 SET state = 'DRAINED' WHERE id = ? AND state = 'OPEN'")
              .run(custody.executionId)
          : database
              .query(
                "UPDATE local_command_executions_v1 SET state = 'DRAINED' WHERE id = ? AND claim_token = ? AND state = 'OPEN'",
              )
              .run(custody.executionId, custody.gatewayClaimToken);
      if (result.changes !== 1) throw new Error("supervisor custody proof row was not OPEN");
      database.exec("COMMIT;");
    } catch (error) {
      try {
        database.exec("ROLLBACK;");
      } catch {}
      throw error;
    }
  } finally {
    database.close();
  }
}

async function runSupervisor(): Promise<void> {
  let commandStarted = false;
  let commandDrained = false;
  let activeCommand: { readonly pid: number; readonly stdout: number; readonly stderr: number } | undefined;
  try {
    if (libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0)
      throw new Error("supervisor could not become a child subreaper");
    if (libc.fcntl(LOCK_FD, 2, 1) !== 0) throw new Error("supervisor could not seal the lock descriptor");
    setNonblocking(CONTROL_FD);
    const config = readConfig();
    // Cancellation can still race with spawn after this check; drain remains mandatory.
    if (controlClosed()) {
      if (!confirmNoChildren()) throw new Error("supervisor could not confirm cancellation before launch");
      writeStatus("cancelled-before-start");
      writeStatus("exit:-1");
      if (config.executionCustody !== undefined) persistDrained(config.executionCustody);
      writeStatus("drained");
      closeQuietly(CONTROL_FD);
      closeQuietly(CONFIG_FD);
      closeQuietly(STDIN_FD);
      closeQuietly(STATUS_FD);
      process.exit(0);
    }
    let command: ReturnType<typeof spawnCommand>;
    try {
      command = spawnCommand(config);
    } catch (error) {
      if (!(error instanceof CommandSpawnError) || !confirmNoChildren()) throw error;
      const code = error.exitCode;
      writeStatus(`launch-failed:${code}`);
      try {
        writeSync(2, `Command could not be started (errno ${error.errno})\n`);
      } catch {}
      writeStatus(`exit:${code}`);
      if (config.executionCustody !== undefined) persistDrained(config.executionCustody);
      writeStatus("drained");
      closeQuietly(CONTROL_FD);
      closeQuietly(CONFIG_FD);
      closeQuietly(STDIN_FD);
      closeQuietly(STATUS_FD);
      process.exit(0);
    }
    activeCommand = command;
    commandStarted = true;
    writeStatus(`started:${command.pid}`);
    const code = await drainAllChildren(command.pid, { stdout: command.stdout, stderr: command.stderr });
    commandDrained = true;
    writeStatus(`exit:${code}`);
    if (config.executionCustody !== undefined) persistDrained(config.executionCustody);
    writeStatus("drained");
    closeQuietly(CONTROL_FD);
    closeQuietly(CONFIG_FD);
    closeQuietly(STDIN_FD);
    closeQuietly(STATUS_FD);
    process.exit(0);
  } catch (error) {
    if (activeCommand !== undefined && !commandDrained) {
      try {
        await emergencyDrainCurrentChildren();
      } catch {}
    }
    writeStatus(`${commandStarted ? "undrained" : "launch-error"}:${statusDetail(error)}`);
    process.exit(1);
  }
}

if (process.argv[2] === "--parang-command-supervisor") void runSupervisor();
