import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdtemp, open, rename, rm, statfs, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPUTE_REQUIRED_CAPABILITIES,
  COMPUTE_SDK_VERSION,
  computeRuntimeDigest,
} from "../runtime/compute-agent-channel.js";
import {
  type ComputeAgentRootOptions,
  ComputeRootError,
  type ComputeRootStage,
  computeAgentRootArguments,
  prepareComputeAgentRoots,
  validateProvisionedComputeAgentDirectory,
} from "../runtime/compute-wsl.js";
import { gjcReviewPolicyDigest } from "../runtime/gjc-review-session.js";
import { ResidentReviewAgent } from "../runtime/resident-review-agent.js";
import { ReviewAgentFrameDecoder, type ReviewAgentMessage } from "../runtime/review-agent-protocol.js";
import { parangRevision, parangVersion } from "../version.js";

/** The resident socket exists but is not a private socket of this account, or refused connection unusually. */
class ResidentSocketError extends Error {
  constructor(
    readonly path: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "ResidentSocketError";
  }
}

/** The running resident's roots manifest is absent, unsafe or names other roots. Never carries its content. */
class ResidentRootsError extends Error {
  constructor(
    readonly reason: "mismatch" | "unsafe" | "unavailable",
    readonly path: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "ResidentRootsError";
  }
}

interface ReviewAgentBuild {
  readonly version: string;
  readonly revision: string | undefined;
}

/** The resident answering probe is not provably this executor's build. */
class ResidentBuildError extends Error {
  constructor(
    readonly reason: "mismatch" | "unverifiable",
    readonly resident: ReviewAgentBuild,
    readonly local: ReviewAgentBuild,
  ) {
    super(reason === "mismatch" ? "Resident build differs" : "Resident build cannot be verified");
    this.name = "ResidentBuildError";
  }
}

/**
 * Version first, then the full revision. Both builds without a revision are compared by version
 * alone; a revision known on only one side cannot prove the same build.
 */
export function verifyResidentBuild(resident: ReviewAgentBuild, local: ReviewAgentBuild): void {
  if (resident.version !== local.version) throw new ResidentBuildError("mismatch", resident, local);
  if (resident.revision === undefined && local.revision === undefined) return;
  if (resident.revision === undefined || local.revision === undefined)
    throw new ResidentBuildError("unverifiable", resident, local);
  if (resident.revision !== local.revision) throw new ResidentBuildError("mismatch", resident, local);
}

class IncompatibleResidentError extends Error {
  constructor(
    readonly field: "SDK" | "environment" | "policy" | "capabilities" | "preset",
    readonly sdkVersion?: string,
  ) {
    super(`Incompatible resident ${field}`);
  }
}

const ROOT_STAGE_DIAGNOSTICS: Record<ComputeRootStage, string> = {
  "agent-directory": "Provision the executor environment identity and host-local GJC provider directory.",
  "runtime-root":
    "Executor runtime root is unsafe or unavailable; repair it as a private mode 0700 directory owned by this account on Linux-backed durable storage.",
  "workspace-root":
    "Executor workspace root is unsafe or unavailable; repair it as a private mode 0700 directory owned by this account on Linux-backed durable storage.",
  "cache-root":
    "Executor source cache root is unsafe or unavailable; repair it as a private mode 0700 directory owned by this account on Linux-backed durable storage.",
  "private-state":
    "Executor private state directory is unsafe or unavailable; repair it as a private mode 0700 directory owned by this account.",
};

export function reviewAgentFailureDiagnostic(error: unknown): string {
  if (error instanceof ComputeRootError) return ROOT_STAGE_DIAGNOSTICS[error.stage];
  if (error instanceof ResidentSocketError)
    return "Executor resident socket is unsafe or unavailable; it must be a mode 0600 socket owned by this account.";
  if (error instanceof ResidentRootsError)
    return error.reason === "mismatch"
      ? "Resident roots differ from the configured roots; stop the existing resident before changing roots."
      : "Resident roots record is unsafe or unavailable; stop the existing resident so the next attach records the configured roots.";
  if (error instanceof IncompatibleResidentError)
    return `Resident ${error.field} does not match this executor; check the configuration and stop the old resident after draining its work.`;
  if (error instanceof ResidentBuildError)
    return error.reason === "mismatch"
      ? "Resident review agent build differs from this executor; stop the existing resident so the next attach starts this build."
      : "Resident review agent build cannot be verified against this executor; stop the existing resident so the next attach starts this build.";
  const message = error instanceof Error ? error.message : "";
  if (/Resident review agent (?:is not running|stopped during readiness)/i.test(message))
    return "Executor review agent is not running; keep the existing resident running before probing readiness.";
  if (/Resident review agent changed during readiness/i.test(message))
    return "Executor review agent changed during readiness; keep the same resident running and retry.";
  if (/PARANG_REVIEW_ENVIRONMENT_ID|PARANG_GJC_AGENT_DIR/.test(message))
    return "Provision the executor environment identity and host-local GJC provider directory.";
  if (/GitHub login/.test(message))
    return "Executor GitHub login did not work; check that gh is installed, signed in as this account and able to reach GitHub.";
  if (/preset|profile/i.test(message)) return "Executor GJC preset is unavailable; check its host-local configuration.";
  if (/provider|auth|broker|credential/i.test(message))
    return "Executor provider configuration is not ready; repair host-local provider access.";
  if (/bubblewrap|sandbox|bwrap/i.test(message)) return "Executor Bubblewrap or namespace confinement is unavailable.";
  if (/Linux|glibc|library/i.test(message)) return "Executor requires supported Linux glibc and native supervision.";
  if (/root|private|mount|directory|socket|journal/i.test(message))
    return "Executor private roots or resident socket are unsafe, unavailable, or differ from the active configuration.";
  if (/fixed review-agent|unique named/.test(message))
    return "Use only fixed review-agent attach, probe, or capabilities commands and named root arguments.";
  if (/disk|GiB/.test(message)) return "Executor requires at least 1 GiB available on each configured filesystem.";
  return "Review agent command failed; verify executor configuration and readiness.";
}

function safeDetailField(value: string): string {
  const escaped = value.replace(/[\p{C}\\]/gu, (character) =>
    character === "\\" ? "\\\\" : `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
  return escaped.length > 512 ? `${escaped.slice(0, 512)}...` : escaped;
}

function errnoCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const code = (current as NodeJS.ErrnoException).code;
    if (typeof code === "string" && /^E[A-Z0-9]{1,31}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/**
 * The probe-only second stderr line: the checked path, errno code or both builds. Fixed fields only,
 * escaped and bounded; never a raw exception message, file content or environment value.
 */
export function reviewAgentProbeDetail(error: unknown): string | undefined {
  const located = (fields: string[], path: string): string => {
    const code = errnoCode(error);
    return [...fields, `path=${safeDetailField(path)}`, ...(code === undefined ? [] : [`code=${code}`])].join(" ");
  };
  if (error instanceof ComputeRootError) return located([`stage=${error.stage}`], error.path);
  if (error instanceof ResidentSocketError) return located(["stage=resident-socket"], error.path);
  if (error instanceof ResidentRootsError) return located(["stage=resident-roots"], error.path);
  if (error instanceof IncompatibleResidentError && error.sdkVersion !== undefined)
    return `resident SDK=${safeDetailField(error.sdkVersion)}; executor SDK=${COMPUTE_SDK_VERSION}`;
  if (error instanceof ResidentBuildError) {
    const build = (name: string, value: ReviewAgentBuild): string =>
      `${name} version=${safeDetailField(value.version)} revision=${value.revision === undefined ? "unknown" : safeDetailField(value.revision)}`;
    return `${build("resident", error.resident)}; ${build("executor", error.local)}`;
  }
  return undefined;
}

export function parseReviewAgentArguments(args: readonly string[]): ComputeAgentRootOptions & {
  command: "attach" | "serve" | "probe" | "capabilities";
  runtimeRoot: string;
  readiness?: true;
} {
  const [command, ...rest] = args;
  if (command !== "attach" && command !== "serve" && command !== "probe" && command !== "capabilities")
    throw new Error("Expected fixed review-agent attach, serve, probe, or capabilities command");
  const readiness = command === "probe" && rest[0] === "--readiness";
  if (readiness) rest.shift();
  const roots: { runtimeRoot: string; workspaceRoot?: string; cacheRoot?: string } = {
    runtimeRoot: join(homedir(), ".parang-review-agent"),
  };
  const flags = new Map([
    ["--runtime-root", "runtimeRoot"],
    ["--workspace-root", "workspaceRoot"],
    ["--cache-root", "cacheRoot"],
  ] as const);
  const seen = new Set<string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]!;
    const key = flags.get(flag as "--runtime-root" | "--workspace-root" | "--cache-root");
    const value = rest[index + 1];
    if (!key || seen.has(flag) || value === undefined)
      throw new Error("Expected unique named --runtime-root, --workspace-root, or --cache-root values");
    seen.add(flag);
    roots[key] = value;
  }
  computeAgentRootArguments(roots);
  return { command, ...(readiness ? { readiness: true as const } : {}), ...roots };
}
type AgentRoots = Required<ComputeAgentRootOptions> & { readonly agentDir: string };
function rootManifest(roots: AgentRoots): string {
  return JSON.stringify({
    runtimeRoot: roots.runtimeRoot,
    workspaceRoot: roots.workspaceRoot,
    cacheRoot: roots.cacheRoot,
    agentDir: roots.agentDir,
  });
}
/** Every failure, including an absent manifest, is a ResidentRootsError: never "no resident". */
export async function verifyReviewAgentRootManifest(roots: AgentRoots): Promise<void> {
  const path = join(roots.runtimeRoot, "roots.json");
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    throw new ResidentRootsError("unavailable", path, "Resident root manifest is unavailable", error);
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > 16_384)
      throw new ResidentRootsError("unsafe", path, "Unsafe resident root manifest");
    if ((await file.readFile("utf8")) !== rootManifest(roots))
      throw new ResidentRootsError(
        "mismatch",
        path,
        "Resident roots differ from configured roots; stop the existing resident before changing roots",
      );
  } catch (error) {
    throw error instanceof ResidentRootsError
      ? error
      : new ResidentRootsError("unavailable", path, "Resident root manifest could not be read", error);
  } finally {
    await file.close();
  }
}
export async function recordReviewAgentRootManifest(roots: AgentRoots): Promise<void> {
  const temporary = join(roots.runtimeRoot, `roots-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, rootManifest(roots), { flag: "wx", mode: 0o600 });
    await rename(temporary, join(roots.runtimeRoot, "roots.json"));
  } finally {
    await rm(temporary, { force: true });
  }
}
function connectionUnavailable(error: unknown): boolean {
  return ["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "");
}
/** Only a raw ENOENT/ECONNREFUSED from socket lstat/connect means "no resident"; all else is typed. */
async function attachSocket(path: string, roots: AgentRoots): Promise<Socket> {
  let stat: Stats;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (connectionUnavailable(error)) throw error;
    throw new ResidentSocketError(path, "Resident socket could not be inspected", error);
  }
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
    throw new ResidentSocketError(path, "Resident socket is not private");
  const socket = await new Promise<Socket>((resolve, reject) => {
    const socket = connect(path);
    const failed = (error: Error): void =>
      reject(connectionUnavailable(error) ? error : new ResidentSocketError(path, "Resident socket refused", error));
    socket.once("error", failed);
    socket.once("connect", () => {
      socket.off("error", failed);
      resolve(socket);
    });
  });
  try {
    await verifyReviewAgentRootManifest(roots);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
type ResidentHello = Extract<ReviewAgentMessage, { type: "hello" }>;

async function readResidentHello(socket: Socket): Promise<ResidentHello> {
  return new Promise<ResidentHello>((resolve, reject) => {
    const decoder = new ReviewAgentFrameDecoder();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Resident readiness handshake timed out"));
    }, 5_000);
    const finish = (): void => {
      clearTimeout(timer);
      socket.destroy();
    };
    socket.on("data", (bytes) => {
      try {
        const message = decoder.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes)[0];
        if (!message) return;
        if (message.type !== "hello") throw new Error("Resident readiness handshake is invalid");
        finish();
        resolve(message);
      } catch (error) {
        finish();
        reject(error);
      }
    });
    socket.once("error", (error) => {
      finish();
      reject(error);
    });
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("Resident readiness handshake closed"));
    });
  });
}

function verifyResidentHello(hello: ResidentHello): void {
  const revisions = hello.capabilities.filter((value) => value.startsWith("runtime-revision-v1:"));
  const revision = revisions[0]?.slice("runtime-revision-v1:".length);
  if (revisions.length > 1 || (revision !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)))
    throw new Error("Resident readiness handshake is invalid");
  verifyResidentBuild(
    { version: hello.runtimeVersion, revision },
    { version: parangVersion(), revision: parangRevision() },
  );
  // Local installs can share the same package version and have no revision.
  // The controller still requires a compatible SDK, policy and feature set.
  if (hello.sdkVersion !== COMPUTE_SDK_VERSION) throw new IncompatibleResidentError("SDK", hello.sdkVersion);
  if (hello.environmentId !== process.env.PARANG_REVIEW_ENVIRONMENT_ID)
    throw new IncompatibleResidentError("environment");
  if (hello.policyDigest !== gjcReviewPolicyDigest()) throw new IncompatibleResidentError("policy");
  if (!COMPUTE_REQUIRED_CAPABILITIES.every((capability) => hello.capabilities.includes(capability)))
    throw new IncompatibleResidentError("capabilities");
}

async function acquirePrivateLock(runtimeRoot: string, name: string) {
  const { acquireNativeFileLock } = await import("../runtime/native-child-process.js");
  const lockPath = join(runtimeRoot, name);
  const lockFile = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = await lockFile.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
      throw new Error("Unsafe resident singleton lock");
  } finally {
    await lockFile.close();
  }
  return acquireNativeFileLock(lockPath, 0, { closeOnExec: true });
}

async function identity(root: string): Promise<string> {
  const path = join(root, "agent-id");
  try {
    await writeFile(path, randomUUID(), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > 128)
      throw new Error("Unsafe resident identity");
    const value = await handle.readFile("utf8");
    if (!/^[0-9a-f-]{36}$/.test(value)) throw new Error("Invalid resident identity");
    return value;
  } finally {
    await handle.close();
  }
}
async function prepare(roots: AgentRoots & { temporaryRoot: string }, lockFd: number) {
  const { configuredGitHubHost, loadConfigFile } = await import("../config/load.js");
  const { validateConfiguredGjcPreset } = await import("../runtime/gjc-profiles.js");
  const { buildGjcReviewSandbox } = await import("../runtime/gjc-review-sandbox.js");
  const { acquireReviewAuthBroker } = await import("../runtime/review-auth-broker.js");
  const { createSupervisedCommandRunner, UndrainedCommandError } = await import("../runtime/production-command.js");
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch))
    throw new Error("Review agent requires Linux x86-64 or ARM64 glibc");
  const environmentId = process.env.PARANG_REVIEW_ENVIRONMENT_ID;
  if (!environmentId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(environmentId))
    throw new Error("Provision PARANG_REVIEW_ENVIRONMENT_ID on the executor");
  const { agentDir } = roots;
  const config = await loadConfigFile(process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml");
  const preset = await validateConfiguredGjcPreset(config.gjc?.preset, agentDir);
  const runner = createSupervisedCommandRunner(lockFd);
  const git = await runner({
    command: "git",
    args: ["--version"],
    env: { PATH: process.env.PATH, TMPDIR: roots.temporaryRoot },
    timeoutMs: 10_000,
    maxStdoutBytes: 1024,
    maxStderrBytes: 1024,
  });
  if (git.exitCode !== 0) throw new Error("Executor Git is unavailable");
  for (const root of [
    agentDir,
    roots.runtimeRoot,
    roots.workspaceRoot,
    roots.cacheRoot,
    roots.temporaryRoot,
    join(roots.workspaceRoot, ".review-diagnostics"),
    ...["evidence", "diagnostics"].map((name) => join(roots.runtimeRoot, name)),
  ]) {
    const disk = await statfs(root);
    if (disk.bavail * disk.bsize < 1_073_741_824)
      throw new Error("Executor requires at least 1 GiB free disk on every root");
  }
  // An actual namespace/pivot_root/provider probe, not executable discovery alone.
  const probe = await mkdtemp(join(roots.workspaceRoot, ".readiness-"));
  let safeToCleanup = true;
  try {
    const initialized = await runner({
      command: "git",
      args: ["-c", "init.templateDir=", "init", "--quiet", probe],
      cwd: "/",
      env: {
        PATH: process.env.PATH,
        HOME: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        TMPDIR: roots.temporaryRoot,
      },
      timeoutMs: 10_000,
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
    });
    if (initialized.exitCode !== 0) throw new Error("Executor Git materialization probe failed");
    const sandbox = await buildGjcReviewSandbox({
      cwd: probe,
      agentDir,
      temporaryRoot: roots.temporaryRoot,
      startOutsideCheckout: true,
      acquireAuthBroker: () => acquireReviewAuthBroker(agentDir, { temporaryRoot: roots.temporaryRoot }),
    });
    try {
      const result = await runner({
        command: sandbox.command,
        args: [...sandbox.args, "--", "/usr/bin/true"],
        env: sandbox.environment,
        timeoutMs: 10_000,
        maxStdoutBytes: 1024,
        maxStderrBytes: 1024,
      });
      if (result.exitCode !== 0) throw new Error("Executor Bubblewrap namespace probe failed");
    } catch (error) {
      if (error instanceof UndrainedCommandError) safeToCleanup = false;
      throw error;
    } finally {
      if (safeToCleanup) await sandbox.provider.cleanup();
    }
  } catch (error) {
    if (error instanceof UndrainedCommandError) safeToCleanup = false;
    throw error;
  } finally {
    if (safeToCleanup) await rm(probe, { recursive: true, force: true });
  }
  return { environmentId, agentDir, preset, approvedSourceHost: configuredGitHubHost(config) ?? "github.com" };
}
export async function runReviewAgent(args: readonly string[]): Promise<number> {
  const parsed = parseReviewAgentArguments(args);
  const { command } = parsed;
  const readiness = command === "probe" && parsed.readiness === true;
  const computeRoots = await prepareComputeAgentRoots(parsed);
  const configuredAgentDir = process.env.PARANG_GJC_AGENT_DIR;
  if (!configuredAgentDir) throw new Error("Provision PARANG_GJC_AGENT_DIR on the executor");
  const agentDir = await validateProvisionedComputeAgentDirectory(configuredAgentDir);
  const roots = { ...computeRoots, agentDir };
  const { runtimeRoot, workspaceRoot, cacheRoot, temporaryRoot } = roots;
  // SQLite spills, terminal sockets and host scratch must not escape to /tmp.
  process.env.TMPDIR = temporaryRoot;
  process.env.SQLITE_TMPDIR = temporaryRoot;
  if (command === "attach") {
    let socket: Socket | undefined;
    try {
      socket = await attachSocket(join(runtimeRoot, "agent.sock"), roots);
    } catch (error) {
      if (!connectionUnavailable(error)) throw error;
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "--no-macros",
          fileURLToPath(new URL("./bin.ts", import.meta.url)),
          "review-agent",
          "serve",
          ...computeAgentRootArguments(roots),
        ],
        {
          cwd: runtimeRoot,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            LANG: "C.UTF-8",
            TMPDIR: temporaryRoot,
            SQLITE_TMPDIR: temporaryRoot,
            PARANG_REVIEW_ENVIRONMENT_ID: process.env.PARANG_REVIEW_ENVIRONMENT_ID,
            PARANG_GJC_AGENT_DIR: process.env.PARANG_GJC_AGENT_DIR,
            PARANG_CONFIG_PATH: process.env.PARANG_CONFIG_PATH,
          },
        },
      );
      child.unref();
      const deadline = performance.now() + 30_000;
      while (!socket && performance.now() < deadline) {
        try {
          socket = await attachSocket(join(runtimeRoot, "agent.sock"), roots);
        } catch (error) {
          if (!connectionUnavailable(error)) throw error;
          await Bun.sleep(100);
        }
      }
      if (!socket) throw new Error("Resident review agent did not become ready; run fixed probe on executor");
    }
    await new Promise<void>((resolve) => {
      const bridge = socket!;
      const closeBridge = (): void => {
        bridge.destroy();
      };
      process.stdin.on("error", closeBridge);
      process.stdout.on("error", closeBridge);
      process.stdin.pipe(bridge);
      bridge.pipe(process.stdout);
      bridge.on("error", closeBridge);
      bridge.on("close", () => {
        process.stdin.unpipe(bridge);
        process.stdin.pause();
        process.stdin.destroy();
        bridge.unpipe(process.stdout);
        resolve();
      });
    });
    return 0;
  }
  if (command === "probe" && !readiness) {
    const { configuredGitHubHost, loadConfigFile } = await import("../config/load.js");
    const { checkReviewSourceLogin } = await import("../runtime/review-source-fetch.js");
    const config = await loadConfigFile(process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml");
    // Running reviews cannot inspect this `gh`: the sandbox's user namespace refuses them every host process.
    // disableProcessDumpable() here would add nothing, because executing `gh` resets it.
    await checkReviewSourceLogin(
      configuredGitHubHost(config) ?? "github.com",
      process.env.HOME ?? "",
      process.env.PATH ?? "/usr/bin:/bin",
    );
  }
  if (command === "probe" || command === "capabilities") {
    let resident: Socket | undefined;
    try {
      resident = await attachSocket(join(runtimeRoot, "agent.sock"), roots);
    } catch (error) {
      if (!connectionUnavailable(error)) throw error;
    }
    if (!resident && readiness) throw new Error("Resident review agent is not running");
    if (resident) {
      const hello = await readResidentHello(resident);
      // A resident of another build is not readiness evidence for this executor; it is never stopped here.
      if (command === "probe") verifyResidentHello(hello);
      if (readiness) {
        const release = await acquirePrivateLock(runtimeRoot, "agent.probe.lock");
        try {
          const settings = await prepare(roots, release.fd);
          if (!hello.presets.includes(settings.preset)) throw new IncompatibleResidentError("preset");
          let next: Socket;
          try {
            next = await attachSocket(join(runtimeRoot, "agent.sock"), roots);
          } catch (error) {
            if (connectionUnavailable(error)) throw new Error("Resident review agent stopped during readiness");
            throw error;
          }
          const after = await readResidentHello(next);
          verifyResidentHello(after);
          if (after.agentId !== hello.agentId || after.agentIncarnation !== hello.agentIncarnation)
            throw new Error("Resident review agent changed during readiness");
          if (!after.presets.includes(settings.preset)) throw new IncompatibleResidentError("preset");
          process.stdout.write(`${JSON.stringify(after)}\n`);
        } finally {
          release();
        }
        return 0;
      }
      process.stdout.write(`${JSON.stringify(hello)}\n`);
      return 0;
    }
  }
  const { disableProcessDumpable } = await import("../runtime/process-hardening.js");
  disableProcessDumpable();
  const release = await acquirePrivateLock(runtimeRoot, "agent.lock");
  try {
    const settings = await prepare(roots, release.fd);
    const agentId = await identity(runtimeRoot);
    const runtimeVersion = parangVersion();
    // Captured once: a later checkout or REVISION change must not alter what this process reports.
    const runtimeRevision = parangRevision();
    const capabilities = [
      ...COMPUTE_REQUIRED_CAPABILITIES,
      "admission-fence-v1",
      "operator-unknown-fence-v1",
      "terminal-unknown-v1",
    ];
    if (command !== "serve") {
      process.stdout.write(
        `${JSON.stringify({
          version: 1,
          type: "hello",
          environmentId: settings.environmentId,
          agentId,
          agentIncarnation: randomUUID(),
          runtimeVersion,
          sdkVersion: COMPUTE_SDK_VERSION,
          policyDigest: gjcReviewPolicyDigest(),
          presets: [settings.preset],
          capabilities,
        })}\n`,
      );
      return 0;
    }
    const { createAgentReviewExecutor } = await import("../runtime/agent-review-execution.js");
    const backend = createAgentReviewExecutor({
      runtimeRoot,
      agentId,
      workspaceRoot,
      cacheRoot,
      agentDir: settings.agentDir,
      approvedSourceHost: settings.approvedSourceHost,
      lockFd: release.fd,
    });
    await recordReviewAgentRootManifest(roots);
    const resident = new ResidentReviewAgent({
      runtimeRoot,
      workspaceRoot,
      cacheRoot,
      discardPreparedSource: backend.discardPreparedSource,
      prepareDirectSource: backend.prepareDirectSource,
      environmentId: settings.environmentId,
      agentId,
      agentIncarnation: randomUUID(),
      runtimeVersion,
      ...(runtimeRevision === undefined ? {} : { runtimeRevision }),
      sdkVersion: COMPUTE_SDK_VERSION,
      policyDigest: gjcReviewPolicyDigest(),
      runtimeDigest: computeRuntimeDigest(runtimeVersion, COMPUTE_SDK_VERSION),
      presets: [settings.preset],
      capabilities,
      laneLimit: 32,
      execute: backend.execute,
      supervisorAlive: backend.supervisorAlive,
      recoverDrainProof: backend.recoverDrainProof,
      recoverNoStartFence: backend.recoverNoStartFence,
      fenceRecoveredPreparation: backend.fenceRecoveredPreparation,
      fenceNoStart: backend.fenceNoStart,
      cancelUnknown: backend.cancelUnknown,
      operatorCancelUnknown: backend.operatorCancelUnknown,
      recoverOperatorUnknown: backend.recoverOperatorUnknown,
    });
    await resident.listen();
    try {
      await new Promise<void>((resolve) => {
        process.once("SIGTERM", resolve);
        process.once("SIGINT", resolve);
      });
    } finally {
      await resident.close();
      backend.close();
    }
    return 0;
  } finally {
    release();
  }
}
