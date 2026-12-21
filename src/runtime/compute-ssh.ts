import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { CommandRequest, CommandResult, CommandRunner } from "../github-user/types.js";
import {
  assertComputeData,
  assertComputeLinuxPath,
  buildComputeWindowsDiscoveryCommand,
  buildComputeWslEntrypointProbeCommand,
  buildComputeWslProbeCommand,
  buildWslAgentCommand,
  COMPUTE_ENTRYPOINT_PROBE_COMMAND,
  COMPUTE_LINUX_PROBE_COMMAND,
  COMPUTE_WINDOWS_PROBE_MARKER,
  type ComputeAgentOperation,
  type ComputeExecution,
  type ComputeLanding,
  type ComputeWslDistribution,
  computeAgentOperationArguments,
  computeAgentRootArguments,
  decodeWslDistributionNames,
  parseComputeEntrypointProbe,
  parseComputeLinuxProbe,
  type WindowsSshShell,
} from "./compute-wsl.js";

export interface ComputeSshEndpoint {
  readonly host: string;
  readonly user?: string;
  readonly port?: number;
  readonly identityFile?: string;
}
export interface ComputeSshHostKey {
  /** OpenSSH key type and base64 public blob; never a private key. */
  readonly publicKey: string;
  readonly fingerprint: string;
}
export interface ComputeSshConfig extends ComputeSshEndpoint {
  readonly environmentId: string;
  readonly hostKey: ComputeSshHostKey;
  /** Absolute Linux executable, including when reached through WSL. */
  readonly entrypoint: string;
  readonly execution?: ComputeExecution;
  readonly runtimePath?: string;
  readonly workspaceRoot?: string;
  readonly cacheRoot?: string;
}
export type ComputeSshProbeConfig = Omit<ComputeSshConfig, "entrypoint"> & { readonly entrypoint?: string };

export interface ComputeSshInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}
export const COMPUTE_SSH_MAX_WRITE_BYTES = 1_048_576;
export const COMPUTE_SSH_MAX_PENDING_BYTES = 4_194_304;
export const COMPUTE_SSH_MAX_PENDING_WRITES = 64;
export const COMPUTE_SSH_MAX_STDERR_BYTES = 65_536;
export const COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES = 16_384;
const MAX_SESSION_MS = 86_400_000;
const MAX_READINESS_TIMEOUT_MS = 300_000;

function positive(value: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new TypeError(`Invalid ${name}`);
  return value;
}

function endpoint(value: ComputeSshEndpoint): void {
  if (
    typeof value.host !== "string" ||
    (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/u.test(value.host) && isIP(value.host) !== 6)
  )
    throw new TypeError("Invalid SSH host or alias");
  if (value.user !== undefined && !/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,127}$/u.test(value.user))
    throw new TypeError("Invalid SSH user");
  if (value.port !== undefined) positive(value.port, 65535, "SSH port");
  if (value.identityFile !== undefined) localPath(value.identityFile);
}

function localPath(path: string): void {
  assertComputeData(path, "local SSH path");
  if (!isAbsolute(path) || path.includes("%") || path.split(/[\\/]/u).some((part) => part === ".."))
    throw new TypeError("SSH paths must be absolute and may not contain expansion tokens or traversal");
}

function environmentAlias(environmentId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(environmentId)) throw new TypeError("Invalid compute environment ID");
  return `parang-compute-${environmentId}`;
}

export function computeSshHostKey(publicKey: string): ComputeSshHostKey {
  const match =
    /^(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa) ([A-Za-z0-9+/]+={0,2})$/u.exec(
      publicKey,
    );
  if (match === null || publicKey.length > 16384) throw new TypeError("Invalid SSH public host key");
  const blob = Buffer.from(match[2]!, "base64");
  if (blob.toString("base64") !== match[2] || blob.length < 8) throw new TypeError("Invalid SSH public key encoding");
  let offset = 0;
  const field = (): Buffer => {
    if (offset + 4 > blob.length) throw new TypeError("Truncated SSH public key");
    const length = blob.readUInt32BE(offset);
    offset += 4;
    if (length > blob.length - offset) throw new TypeError("Truncated SSH public key");
    const value = blob.subarray(offset, offset + length);
    offset += length;
    return value;
  };
  if (field().toString("ascii") !== match[1]) throw new TypeError("SSH public key type does not match its blob");
  if (match[1] === "ssh-ed25519") {
    if (field().length !== 32) throw new TypeError("Invalid Ed25519 public key");
  } else if (match[1] === "ssh-rsa") {
    if (field().length === 0 || field().length < 256) throw new TypeError("Invalid RSA public key");
  } else {
    const curve = match[1]!.slice("ecdsa-sha2-".length);
    const pointLengths: Readonly<Record<string, number>> = { nistp256: 65, nistp384: 97, nistp521: 133 };
    const pointLength = pointLengths[curve];
    const encodedCurve = field().toString("ascii");
    const point = field();
    if (encodedCurve !== curve || point.length !== pointLength || point[0] !== 4)
      throw new TypeError("Invalid ECDSA public key");
  }
  if (offset !== blob.length) throw new TypeError("Trailing SSH public key data");
  return { publicKey, fingerprint: `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}` };
}

/** Approval is an explicit equality check; discovery never implicitly approves. */
export function approveComputeSshHostKey(candidate: ComputeSshHostKey, approvedFingerprint: string): ComputeSshHostKey {
  const verified = computeSshHostKey(candidate.publicKey);
  if (verified.fingerprint !== candidate.fingerprint || verified.fingerprint !== approvedFingerprint)
    throw new Error("SSH host key approval does not match the discovered fingerprint");
  return verified;
}

export function computeSshKnownHosts(config: Pick<ComputeSshConfig, "environmentId" | "hostKey">): string {
  const key = approveComputeSshHostKey(config.hostKey, config.hostKey.fingerprint);
  return `${environmentAlias(config.environmentId)} ${key.publicKey}\n`;
}

function sshEnvironment(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: homedir(),
    LANG: "C",
    SSH_ASKPASS_REQUIRE: "never",
  };
  // This socket is used locally for authentication, never forwarded to the worker.
  if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
  return env;
}

function optionPath(path: string): string {
  localPath(path);
  return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function noForwarding(resolvingConfig = false): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "ForwardX11Trusted=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    ...(resolvingConfig ? [] : ["-o", "ProxyCommand=none", "-o", "ProxyJump=none"]),
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-o",
    "RequestTTY=no",
    "-o",
    "Tunnel=no",
    "-o",
    "EscapeChar=none",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "SendEnv=-*",
  ];
}

function shellArgument(value: string): string {
  // Fish unescapes backslashes inside single quotes, unlike POSIX shells.
  // Quote those outside the literal so both account shells preserve the bytes.
  return value
    .split("\\")
    .map((part) => `'${part.replaceAll("'", `'"'"'`)}'`)
    .join("\\\\");
}

function nativeCommand(script: string, args: readonly string[] = []): string {
  return ["/bin/sh", "-c", shellArgument(script), "parang-compute", ...args.map(shellArgument)].join(" ");
}

/** No shell-command parameter: this adapter can only invoke fixed Parang agent operations. */
export function buildComputeSshInvocation(
  config: ComputeSshConfig,
  knownHostsPath: string,
  operation: ComputeAgentOperation = "attach",
): ComputeSshInvocation {
  endpoint(config);
  assertComputeLinuxPath(config.entrypoint);
  computeSshKnownHosts(config);
  const algorithm = config.hostKey.publicKey.split(" ")[0]!;
  const args = [
    "-F",
    "/dev/null",
    "-T",
    ...noForwarding(),
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${optionPath(knownHostsPath)}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "KnownHostsCommand=none",
    "-o",
    "VerifyHostKeyDNS=no",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "CheckHostIP=no",
    "-o",
    "NoHostAuthenticationForLocalhost=no",
    "-o",
    `HostKeyAlias=${environmentAlias(config.environmentId)}`,
    "-o",
    `HostKeyAlgorithms=${algorithm === "ssh-rsa" ? "rsa-sha2-512,rsa-sha2-256" : algorithm}`,
    "-o",
    "PreferredAuthentications=publickey",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    "GSSAPIAuthentication=no",
    "-o",
    "RemoteCommand=none",
  ];
  if (config.user !== undefined) args.push("-l", config.user);
  if (config.port !== undefined) args.push("-p", String(config.port));
  if (config.identityFile !== undefined) args.push("-i", config.identityFile, "-o", "IdentitiesOnly=yes");
  const execution = config.execution ?? { mode: "native-linux" };
  if (!["native-linux", "wsl"].includes(execution.mode)) throw new TypeError("Unknown compute execution mode");
  const roots = {
    ...(config.runtimePath === undefined ? {} : { runtimeRoot: config.runtimePath }),
    ...(config.workspaceRoot === undefined ? {} : { workspaceRoot: config.workspaceRoot }),
    ...(config.cacheRoot === undefined ? {} : { cacheRoot: config.cacheRoot }),
  };
  const rootArgs = computeAgentRootArguments(roots);
  const operationArgs = computeAgentOperationArguments(operation);
  const remote =
    execution.mode === "wsl"
      ? buildWslAgentCommand(execution, config.entrypoint, roots, operation)
      : nativeCommand('exec "$@"', [config.entrypoint, "review-agent", ...operationArgs, ...rootArgs]);
  args.push("--", config.host, remote);
  return { command: "/usr/bin/ssh", args, env: sshEnvironment() };
}

export class ComputeSshHostKeyError extends Error {
  constructor() {
    super("SSH host key changed or failed pinned verification; explicit operator approval is required");
    this.name = "ComputeSshHostKeyError";
  }
}

function isPinnedHostKeyFailure(result: CommandResult): boolean {
  return (
    result.exitCode === 255 &&
    /host key verification failed|remote host identification has changed|host key.*mismatch/i.test(result.stderr)
  );
}

export class ComputeSshPrerequisiteError extends Error {
  constructor(command: "/usr/bin/ssh" | "/usr/bin/ssh-keyscan", cause: unknown) {
    super(
      `SSH compute requires ${command} on the Linux controller; install the OpenSSH client (Debian/Ubuntu: sudo apt-get install openssh-client), then retry the SSH environment. Local reviews do not require it.`,
      { cause },
    );
    this.name = "ComputeSshPrerequisiteError";
  }
}

function sshCommandError(error: unknown, command: string): unknown {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "ENOENT" &&
    (command === "/usr/bin/ssh" || command === "/usr/bin/ssh-keyscan")
  )
    return new ComputeSshPrerequisiteError(command, error);
  return error;
}

async function runComputeSshEnrollment(runner: CommandRunner, request: CommandRequest): Promise<CommandResult> {
  try {
    return await runner(request);
  } catch (error) {
    throw sshCommandError(error, request.command);
  }
}

/** The only production subprocess runner used for bounded, noninteractive enrollment. */
async function runEnrollment(request: CommandRequest): Promise<CommandResult> {
  request.signal?.throwIfAborted();
  const child = Bun.spawn([request.command, ...request.args], {
    env: request.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let failure: Error | undefined;
  const terminate = (error: Error): void => {
    failure ??= error;
    child.kill("SIGKILL");
  };
  const abort = (): void => terminate(new Error("SSH enrollment aborted"));
  const timer = setTimeout(() => terminate(new Error("SSH enrollment timed out")), request.timeoutMs ?? 15_000);
  request.signal?.addEventListener("abort", abort, { once: true });
  if (request.signal?.aborted) abort();
  const collect = async (stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > max) {
        terminate(new Error("SSH enrollment output exceeded limit"));
        break;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  try {
    const [stdoutBytes, stderrBytes, exitCode] = await Promise.all([
      collect(child.stdout, request.maxStdoutBytes ?? 65_536),
      collect(child.stderr, request.maxStderrBytes ?? 65_536),
      child.exited,
    ]);
    if (failure !== undefined) throw failure;
    return {
      exitCode,
      stdout: new TextDecoder().decode(stdoutBytes),
      stdoutBytes,
      stderr: new TextDecoder().decode(stderrBytes),
    };
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", abort);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
}

export interface ComputeSshEnrollmentOptions {
  readonly runner?: CommandRunner;
  readonly signal?: AbortSignal;
}

/** ssh-keyscan performs no authentication and executes no remote command. MITM
 * protection comes from the operator/known-hosts approval, not from this scan. */
export async function discoverComputeSshHostKeys(
  target: ComputeSshEndpoint,
  options: ComputeSshEnrollmentOptions = {},
): Promise<readonly ComputeSshHostKey[]> {
  endpoint(target);
  const request: CommandRequest = {
    command: "/usr/bin/ssh-keyscan",
    args: ["-T", "5", "-p", String(target.port ?? 22), target.host],
    env: sshEnvironment(),
    timeoutMs: 10_000,
    maxStdoutBytes: 65_536,
    maxStderrBytes: 16_384,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const result = await runComputeSshEnrollment(options.runner ?? runEnrollment, request);
  if (result.exitCode !== 0) throw new Error("SSH host-key discovery failed; no authentication was attempted");
  const keys = new Map<string, ComputeSshHostKey>();
  for (const line of result.stdout.split(/\r?\n/u)) {
    if (line === "" || line.startsWith("#")) continue;
    const parts = line.split(/\s+/u);
    if (parts.length !== 3) throw new Error("Malformed SSH host-key discovery output");
    const key = computeSshHostKey(`${parts[1]} ${parts[2]}`);
    keys.set(key.fingerprint, key);
  }
  if (keys.size === 0) throw new Error("SSH endpoint returned no supported host key");
  return [...keys.values()];
}

/** Resolve trusted local config without allowing Include/Match exec side effects.
 * Proxies, forwards, remote/local commands and connection multiplexing are never
 * carried into execution. Unsupported Match/Include configurations fail closed. */
export async function resolveComputeSshEndpoint(
  target: ComputeSshEndpoint,
  options: ComputeSshEnrollmentOptions & { readonly configFile?: string } = {},
): Promise<ComputeSshEndpoint> {
  endpoint(target);
  const configFile = options.configFile ?? join(homedir(), ".ssh", "config");
  localPath(configFile);
  let config = "";
  try {
    config = await readFile(configFile, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT" && options.configFile === undefined))
      throw error;
  }
  if (Buffer.byteLength(config) > 1_048_576 || /^\s*(?:Include|Match)\b/imu.test(config))
    throw new Error("SSH compute config cannot use Include or Match; provide a standalone Host configuration");
  // Snapshot prevents a config edit from racing the safety inspection above.
  const directory = await mkdtemp(join(tmpdir(), "parang-ssh-resolve-"));
  try {
    await chmod(directory, 0o700);
    const snapshot = join(directory, "config");
    await writeFile(snapshot, config, { mode: 0o600, flag: "wx" });
    const args = ["-G", "-F", snapshot, ...noForwarding(true)];
    if (target.user !== undefined) args.push("-l", target.user);
    if (target.port !== undefined) args.push("-p", String(target.port));
    if (target.identityFile !== undefined) args.push("-i", target.identityFile);
    args.push("--", target.host);
    const result = await runComputeSshEnrollment(options.runner ?? runEnrollment, {
      command: "/usr/bin/ssh",
      args,
      env: sshEnvironment(),
      timeoutMs: 10_000,
      maxStdoutBytes: 65_536,
      maxStderrBytes: 16_384,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (result.exitCode !== 0) throw new Error("Cannot resolve SSH endpoint configuration");
    const values = new Map<string, string[]>();
    for (const line of result.stdout.split("\n")) {
      const space = line.indexOf(" ");
      if (space < 1) continue;
      const key = line.slice(0, space);
      values.set(key, [...(values.get(key) ?? []), line.slice(space + 1)]);
    }
    const single = (key: string): string => {
      const entries = values.get(key);
      if (entries?.length !== 1 || entries[0] === "") throw new Error(`Ambiguous or missing SSH ${key}`);
      return entries[0]!;
    };
    for (const key of ["proxyjump", "proxycommand"]) {
      if ((values.get(key) ?? []).some((value) => value !== "none"))
        throw new Error(
          "Compute SSH does not support ProxyJump or ProxyCommand; refusing a direct-connection fallback",
        );
    }
    const identities = values.get("identityfile") ?? [];
    const expandIdentity = (value: string): string =>
      value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
    const explicitIdentity =
      target.identityFile ?? (identities.length === 1 ? expandIdentity(identities[0]!) : undefined);
    if (target.identityFile === undefined && identities.length > 1 && config.match(/^\s*IdentityFile\b/imu))
      throw new Error("Multiple SSH identity files require one explicit identityFile");
    const resolved: ComputeSshEndpoint = {
      host: single("hostname"),
      user: single("user"),
      port: Number(single("port")),
      ...(explicitIdentity === undefined ? {} : { identityFile: explicitIdentity }),
    };
    endpoint(resolved);
    return resolved;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export interface ComputeSshProbeResult {
  readonly landing: ComputeLanding;
  readonly unavailableDistributions: readonly string[];
}

/** Authenticated, pinned, bounded enrollment probes. Each possible remote
 * operation is fixed here; neither callers nor browser data supply shell code.
 * Provider/sandbox readiness is deliberately left to the agent handshake. */
export async function probeComputeSshLanding(
  config: ComputeSshProbeConfig,
  options: ComputeSshEnrollmentOptions & { readonly shell?: WindowsSshShell } = {},
): Promise<ComputeSshProbeResult> {
  if (options.shell !== undefined && !["cmd", "powershell"].includes(options.shell))
    throw new TypeError("Unknown Windows shell override");
  options.signal?.throwIfAborted();
  const probeConfig: ComputeSshConfig = { ...config, entrypoint: config.entrypoint ?? "/parang-read-only-probe" };
  buildComputeSshInvocation(probeConfig, "/tmp/parang-probe-validation");
  const directory = await mkdtemp(join(tmpdir(), "parang-compute-probe-"));
  const controller = new AbortController();
  const abort = (): void => controller.abort(options.signal?.reason);
  const timer = setTimeout(() => controller.abort(new Error("SSH environment probing exceeded its deadline")), 60_000);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    await chmod(directory, 0o700);
    const pin = join(directory, "known_hosts");
    await writeFile(pin, computeSshKnownHosts(config), { mode: 0o600, flag: "wx" });
    const invocation = buildComputeSshInvocation({ ...probeConfig, execution: { mode: "native-linux" } }, pin);
    const run = async (command: string): Promise<CommandResult> => {
      controller.signal.throwIfAborted();
      const result = await runComputeSshEnrollment(options.runner ?? runEnrollment, {
        command: invocation.command,
        args: [...invocation.args.slice(0, -1), command],
        env: invocation.env,
        signal: controller.signal,
        timeoutMs: 30_000,
        maxStdoutBytes: 131_072,
        maxStderrBytes: 16_384,
      });
      controller.signal.throwIfAborted();
      if (result.exitCode === 255) {
        if (isPinnedHostKeyFailure(result)) throw new ComputeSshHostKeyError();
        throw new Error("Pinned SSH transport failed during environment detection");
      }
      if (Buffer.byteLength(result.stdout) > 131_072 || Buffer.byteLength(result.stderr) > 16_384)
        throw new Error("SSH probe output exceeded its byte limit");
      return result;
    };
    const native = await run(nativeCommand(COMPUTE_LINUX_PROBE_COMMAND));
    let direct: ReturnType<typeof parseComputeLinuxProbe> | undefined;
    try {
      direct = parseComputeLinuxProbe(native.stdout);
    } catch {}
    if (direct?.os === "linux") return { landing: { kind: "linux", facts: direct }, unavailableDistributions: [] };
    if (direct !== undefined && ["darwin", "freebsd", "openbsd", "netbsd"].includes(direct.os))
      throw new Error("Unsupported SSH operating system; Linux or Windows with WSL2 is required");
    const discovery = await run(buildComputeWindowsDiscoveryCommand());
    const lines = discovery.stdout.replaceAll("\r", "").trimEnd().split("\n");
    const markers = lines.flatMap((line, index) => (line === COMPUTE_WINDOWS_PROBE_MARKER ? [index] : []));
    if (discovery.exitCode !== 0 || markers.length !== 1 || lines.length !== markers[0]! + 2)
      throw new Error("Cannot identify a supported Linux or Windows SSH landing environment");
    const record: unknown = JSON.parse(lines[markers[0]! + 1]!);
    if (
      record === null ||
      typeof record !== "object" ||
      !("shell" in record) ||
      !("listing" in record) ||
      !("exitCode" in record) ||
      typeof record.listing !== "string" ||
      record.exitCode !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/u.test(record.listing)
    )
      throw new Error("Windows WSL discovery failed or returned malformed facts");
    const shell = options.shell ?? record.shell;
    if (shell !== "cmd" && shell !== "powershell")
      throw new Error("Ambiguous Windows DefaultShell; select cmd or powershell explicitly");
    const listingBytes = Buffer.from(record.listing, "base64");
    if (listingBytes.toString("base64") !== record.listing)
      throw new Error("Malformed binary WSL distribution listing");
    const names = decodeWslDistributionNames(listingBytes);
    if (names.length > 16) throw new Error("Too many WSL distributions for bounded automatic probing");
    const distributions: ComputeWslDistribution[] = [];
    const unavailableDistributions: string[] = [];
    for (const name of names) {
      const response = await run(buildComputeWslProbeCommand(name));
      try {
        distributions.push({ name, facts: parseComputeLinuxProbe(response.stdout) });
      } catch {
        unavailableDistributions.push(name);
      }
    }
    return { landing: { kind: "windows", shell, distributions }, unavailableDistributions };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    await rm(directory, { recursive: true, force: true });
  }
}

/** Discover the executable only after host trust and execution selection. No
 * guessed install path, remote installation, or caller-provided command text. */
export async function discoverComputeSshEntrypoint(
  config: ComputeSshProbeConfig,
  options: ComputeSshEnrollmentOptions = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  if (config.entrypoint !== undefined) {
    assertComputeLinuxPath(config.entrypoint);
    return config.entrypoint;
  }
  const prepared: ComputeSshConfig = { ...config, entrypoint: "/parang-read-only-probe" };
  buildComputeSshInvocation(prepared, "/tmp/parang-probe-validation");
  const execution = config.execution ?? { mode: "native-linux" };
  const command =
    execution.mode === "wsl"
      ? buildComputeWslEntrypointProbeCommand(execution.distribution)
      : nativeCommand(COMPUTE_ENTRYPOINT_PROBE_COMMAND);
  const directory = await mkdtemp(join(tmpdir(), "parang-entrypoint-probe-"));
  try {
    await chmod(directory, 0o700);
    const pin = join(directory, "known_hosts");
    await writeFile(pin, computeSshKnownHosts(prepared), { mode: 0o600, flag: "wx" });
    const invocation = buildComputeSshInvocation(prepared, pin);
    const result = await runComputeSshEnrollment(options.runner ?? runEnrollment, {
      command: invocation.command,
      args: [...invocation.args.slice(0, -1), command],
      env: invocation.env,
      timeoutMs: 30_000,
      maxStdoutBytes: 16_384,
      maxStderrBytes: 16_384,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (isPinnedHostKeyFailure(result)) throw new ComputeSshHostKeyError();
    if (result.exitCode !== 0)
      throw new Error("Existing Parang executable discovery failed in the selected Linux environment");
    if (Buffer.byteLength(result.stdout) > 16_384 || Buffer.byteLength(result.stderr) > 16_384)
      throw new Error("Executable discovery output exceeded its byte limit");
    return parseComputeEntrypointProbe(result.stdout);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function readinessFailure(error: unknown, timedOut: boolean, aborted: boolean): unknown {
  if (error instanceof ComputeSshPrerequisiteError) return error;
  if (timedOut) return new Error("SSH readiness probe timed out");
  if (aborted) return new Error("SSH readiness probe aborted");
  if (error instanceof Error && error.message === "SSH enrollment output exceeded limit")
    return new Error("Executor readiness probe output exceeded its byte limit");
  if (error instanceof Error && error.message === "SSH enrollment timed out")
    return new Error("SSH readiness probe timed out");
  return error;
}

function parseComputeSshAgentHello(stdout: string): unknown {
  const text = stdout.endsWith("\r\n") ? stdout.slice(0, -2) : stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (text.length === 0 || text.includes("\n") || text.includes("\r"))
    throw new Error("Executor readiness probe did not return exactly one hello JSON line");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Executor readiness probe returned malformed hello JSON");
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("type" in value) ||
    value.type !== "hello"
  )
    throw new Error("Executor readiness probe did not return a hello message");
  return value;
}

/** Fixed, pinned readiness probe against the existing resident. Returns only the
 * single hello JSON line; raw stderr and provider diagnostics never cross this boundary. */
export async function probeComputeSshAgentReadiness(
  config: ComputeSshConfig,
  options: {
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly runner?: CommandRunner;
  },
): Promise<unknown> {
  const timeoutMs = positive(options.timeoutMs, MAX_READINESS_TIMEOUT_MS, "SSH readiness probe timeout");
  if (options.signal.aborted) throw new Error("SSH readiness probe aborted");
  buildComputeSshInvocation(config, "/tmp/parang-readiness-validation", "probe-readiness");
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("SSH readiness probe timed out"));
  }, timeoutMs);
  const abort = (): void => controller.abort(options.signal.reason);
  options.signal.addEventListener("abort", abort, { once: true });
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "parang-readiness-probe-"));
    await chmod(directory, 0o700);
    const pin = join(directory, "known_hosts");
    await writeFile(pin, computeSshKnownHosts(config), { mode: 0o600, flag: "wx" });
    if (controller.signal.aborted)
      throw new Error(timedOut ? "SSH readiness probe timed out" : "SSH readiness probe aborted");
    const invocation = buildComputeSshInvocation(config, pin, "probe-readiness");
    let result: CommandResult;
    let removeAbortListener: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_, reject) => {
        const onAbort = (): void => reject(new Error("SSH readiness probe aborted"));
        if (controller.signal.aborted) onAbort();
        else {
          controller.signal.addEventListener("abort", onAbort, { once: true });
          removeAbortListener = () => controller.signal.removeEventListener("abort", onAbort);
        }
      });
      const run = runComputeSshEnrollment(options.runner ?? runEnrollment, {
        command: invocation.command,
        args: invocation.args,
        env: invocation.env,
        timeoutMs,
        maxStdoutBytes: COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES,
        maxStderrBytes: COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES,
        signal: controller.signal,
      });
      void run.catch(() => undefined);
      result = await Promise.race([run, aborted]);
    } catch (error) {
      throw readinessFailure(error, timedOut, options.signal.aborted);
    } finally {
      removeAbortListener?.();
    }
    if (timedOut) throw new Error("SSH readiness probe timed out");
    if (options.signal.aborted) throw new Error("SSH readiness probe aborted");
    if (isPinnedHostKeyFailure(result)) throw new ComputeSshHostKeyError();
    if (result.exitCode === 255) throw new Error("Pinned SSH transport failed during readiness probe");
    if (result.exitCode !== 0) throw new Error("Executor readiness probe failed");
    if (
      Buffer.byteLength(result.stdout) > COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES ||
      Buffer.byteLength(result.stderr) > COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES
    )
      throw new Error("Executor readiness probe output exceeded its byte limit");
    return parseComputeSshAgentHello(result.stdout);
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", abort);
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
}

export interface ComputeSshSession {
  readonly stdout: ReadableStream<Uint8Array>;
  /** Transport exit is not proof of remote process termination or lane release. */
  readonly exited: Promise<{ readonly exitCode: number; readonly stderr: string }>;
  write(bytes: Uint8Array): Promise<void>;
  /** Closes only the SSH attachment; never sends an agent cancellation. */
  close(): Promise<void>;
}

export async function openComputeSshSession(
  config: ComputeSshConfig,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<ComputeSshSession> {
  options.signal?.throwIfAborted();
  const timeoutMs = positive(options.timeoutMs ?? MAX_SESSION_MS, MAX_SESSION_MS, "SSH session timeout");
  // Validate before creating files or starting a process.
  buildComputeSshInvocation(config, "/tmp/parang-known-hosts-validation");
  const directory = await mkdtemp(join(tmpdir(), "parang-compute-ssh-"));
  let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    await chmod(directory, 0o700);
    const knownHostsPath = join(directory, "known_hosts");
    await writeFile(knownHostsPath, computeSshKnownHosts(config), { mode: 0o600, flag: "wx" });
    options.signal?.throwIfAborted();
    const invocation = buildComputeSshInvocation(config, knownHostsPath);
    try {
      child = Bun.spawn([invocation.command, ...invocation.args], {
        env: invocation.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      throw sshCommandError(error, invocation.command);
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  let closing = false;
  let pending = 0;
  let pendingWrites = 0;
  let queue = Promise.resolve();
  let failure: Error | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    if (closing) return;
    closing = true;
    try {
      void Promise.resolve(child.stdin.end()).catch(() => undefined);
    } catch {}
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 250);
  };
  const abort = (): void => {
    failure ??= new Error("SSH session aborted");
    stop();
  };
  const timer = setTimeout(() => {
    failure ??= new Error("SSH session exceeded maximum duration");
    stop();
  }, timeoutMs);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const stderr = (async (): Promise<string> => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of child.stderr) {
        size += chunk.byteLength;
        if (size > COMPUTE_SSH_MAX_STDERR_BYTES) {
          failure ??= new Error("SSH stderr exceeded its byte limit");
          stop();
          break;
        }
        chunks.push(chunk);
      }
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error("SSH stderr read failed");
      stop();
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  })();
  const exited = (async () => {
    try {
      const [exitCode, diagnostic] = await Promise.all([child.exited, stderr]);
      if (failure !== undefined) throw failure;
      return { exitCode, stderr: diagnostic };
    } finally {
      closing = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      await rm(directory, { recursive: true, force: true });
    }
  })();
  return {
    stdout: child.stdout,
    exited,
    write(bytes) {
      if (closing) return Promise.reject(new Error("SSH session is closed"));
      if (
        bytes.byteLength < 1 ||
        bytes.byteLength > COMPUTE_SSH_MAX_WRITE_BYTES ||
        pending + bytes.byteLength > COMPUTE_SSH_MAX_PENDING_BYTES ||
        pendingWrites >= COMPUTE_SSH_MAX_PENDING_WRITES
      )
        return Promise.reject(new RangeError("SSH pending input exceeded its byte limit or write-count limit"));
      const snapshot = bytes.slice();
      pending += snapshot.byteLength;
      pendingWrites++;
      const write = queue
        .then(async () => {
          if (closing) throw new Error("SSH session is closed");
          child.stdin.write(snapshot);
          await child.stdin.flush();
        })
        .finally(() => {
          pending -= snapshot.byteLength;
          pendingWrites--;
        });
      queue = write.catch(() => undefined);
      return write;
    },
    async close() {
      stop();
      await exited;
    },
  };
}
