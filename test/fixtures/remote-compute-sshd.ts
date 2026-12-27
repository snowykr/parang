import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ComputeSshConfig, computeSshHostKey } from "../../src/runtime/compute-ssh.js";
import { parangRevision, parangVersion } from "../../src/version.js";
import { writeReviewSourceCommands } from "./review-source.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const remoteComputeIntegrationFlag = "PARANG_REMOTE_COMPUTE_SSH_INTEGRATION";

async function command(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`${argv[0]} failed (${code}): ${stderr}`);
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

/** An explicit invocation must fail, never become a successful skipped test. */
export async function assertRemoteComputeSshPrerequisites(): Promise<void> {
  if (process.platform !== "linux" || !["arm64", "x64"].includes(process.arch))
    throw new Error(
      "Remote compute SSH integration requires Linux ARM64/x86-64 glibc; use the isolated fixture container",
    );
  if (process.getuid?.() !== 0)
    throw new Error("Remote compute SSH integration requires root inside a disposable isolated container");
  for (const executable of ["/usr/sbin/sshd", "/usr/bin/ssh", "/usr/bin/ssh-keygen", "/usr/bin/ldd"])
    await access(executable, constants.X_OK).catch(() => {
      throw new Error(`Missing required integration executable: ${executable}`);
    });
  const libc = await command(["/usr/bin/ldd", "--version"]);
  if (!/glibc|GNU libc|GLIBC/i.test(libc)) throw new Error("Remote compute SSH integration requires glibc");
  await access("/proc/self/stat", constants.R_OK).catch(() => {
    throw new Error("Remote compute SSH integration requires mounted procfs");
  });
  await access("/run", constants.W_OK).catch(() => {
    throw new Error("Remote compute SSH integration requires writable /run for private StrictModes-safe fixtures");
  });
  await access(join(repositoryRoot, "src/cli/bin.ts"), constants.R_OK);
  const probe = await mkdtemp("/run/parang-compute-mount-");
  try {
    const { validateComputeLinuxRoot } = await import("../../src/runtime/compute-wsl.js");
    await validateComputeLinuxRoot(probe);
  } catch (error) {
    throw new Error(
      "Remote compute SSH integration requires /run on a verified writable Linux-backed durable filesystem; use a fresh Docker volume, not overlay/tmpfs",
      { cause: error },
    );
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

export async function eventually(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Remote compute SSH fixture timed out: ${label}`);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Cannot allocate SSH fixture port");
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}
async function portReady(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

export interface RemoteComputeSshFixture {
  readonly root: string;
  readonly runtimeRoot: string;
  readonly config: ComputeSshConfig;
  rotateHostKey(): Promise<ComputeSshConfig["hostKey"]>;
  launchCount(): Promise<number>;
  /** Source host contacts, in order, made by the resident itself. */
  sourceRequests(): Promise<string[]>;
  releaseProvider(): Promise<void>;
  diagnostics(): string;
  close(): Promise<void>;
}

/** No production endpoints, ambient credentials, system user edits, or host package installation. */
export async function createRemoteComputeSshFixture(
  environmentId: string,
  /** The coordinator variant fetches its review source directly, from this local stand-in for the source host. */
  options: { coordinator?: { readonly repository: string; readonly pullRequestResponse: string } } = {},
): Promise<RemoteComputeSshFixture> {
  await assertRemoteComputeSshPrerequisites();
  // OpenSSH StrictModes validates every authorized_keys ancestor: /tmp is
  // world-writable even when its disposable child is private. /run is root-owned.
  const root = await realpath(await mkdtemp("/run/parang-ssh-integration-"));
  const runtimeRoot = join(root, "agent");
  const home = join(root, "home");
  const agentDir = join(root, "controlled-provider-state");
  const bin = join(root, "bin");
  const sourceLog = join(root, "source-commands.log");
  const parangConfigPath = join(root, "parang-config.json");
  const privateEnvironment = {
    PATH: `${options.coordinator ? `${bin}:` : ""}/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    LANG: "C.UTF-8",
    PARANG_GJC_AGENT_DIR: agentDir,
    TMPDIR: join(runtimeRoot, "tmp"),
    SQLITE_TMPDIR: join(runtimeRoot, "tmp"),
  };
  let sshd: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
  let sshdDiagnostic: Promise<string> | undefined;
  let resident: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let residentDiagnostic: Promise<string> | undefined;
  let closing = false;
  let sshdLog = "";
  let residentLog = "";
  const collect = async (stream: ReadableStream<Uint8Array>, update: (text: string) => void): Promise<string> => {
    let text = "";
    for await (const chunk of stream) {
      text = (text + new TextDecoder().decode(chunk)).slice(-8192);
      update(text);
    }
    return text;
  };
  const diagnostics = () => `sshd: ${sshdLog}\nresident: ${residentLog}`.replaceAll(root, "<fixture-root>");
  const stopSshd = async () => {
    if (!sshd) return;
    sshd.kill("SIGTERM");
    await sshd.exited;
    await sshdDiagnostic;
    sshd = undefined;
  };
  const close = async () => {
    if (closing) return;
    closing = true;
    try {
      await stopSshd();
    } finally {
      if (resident) {
        resident.kill("SIGTERM");
        const timer = setTimeout(() => resident?.kill("SIGKILL"), 8_000);
        try {
          await resident.exited;
          await residentDiagnostic;
        } finally {
          clearTimeout(timer);
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  };
  try {
    await chmod(root, 0o700);
    await mkdir(home, { mode: 0o700 });
    await mkdir(runtimeRoot, { mode: 0o700 });
    await mkdir(agentDir, { mode: 0o700 });
    await writeFile(parangConfigPath, JSON.stringify({ providers: {}, gjc: { preset: "controlled-provider" } }), {
      mode: 0o600,
    });
    await writeFile(
      join(agentDir, "models.yml"),
      "profiles:\n  controlled-provider:\n    required_providers: [openai-codex]\n    model_mapping:\n      default: openai-codex/gpt-6-luna:low\n",
      { mode: 0o600 },
    );
    if (options.coordinator)
      await writeReviewSourceCommands({
        bin,
        log: sourceLog,
        ...options.coordinator,
        host: "github.com",
        fullName: "fixture/widget",
        pullRequestNumber: 1,
      });
    await mkdir("/run/sshd", { recursive: true, mode: 0o755 });
    for (const key of ["client", "host", "changed-host"])
      await command([
        "/usr/bin/ssh-keygen",
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-C",
        "parang-disposable-fixture",
        "-f",
        join(root, key),
      ]);
    const publicKey = async (key: string) =>
      computeSshHostKey((await readFile(join(root, `${key}.pub`), "utf8")).trim().split(/\s+/).slice(0, 2).join(" "));
    await writeFile(join(root, "authorized_keys"), await readFile(join(root, "client.pub")), { mode: 0o600 });
    const entrypoint = join(root, "parang-agent");
    // The only remotely callable entrypoint is the real CLI with a fixed private root.
    await writeFile(
      entrypoint,
      `#!/bin/sh\nexport PARANG_REVIEW_ENVIRONMENT_ID=${shellQuote(environmentId)}\nexport PARANG_GJC_AGENT_DIR=${shellQuote(agentDir)}\nexport PARANG_CONFIG_PATH=${shellQuote(parangConfigPath)}\nexec ${shellQuote(process.execPath)} --no-env-file --no-macros ${shellQuote(join(repositoryRoot, "src/cli/bin.ts"))} "$@" --runtime-root ${shellQuote(runtimeRoot)}\n`,
      { mode: 0o700 },
    );
    resident = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--no-macros",
        fileURLToPath(import.meta.url),
        "--resident-fixture",
        root,
        environmentId,
        options.coordinator ? "coordinator" : "protocol",
      ],
      {
        cwd: repositoryRoot,
        env: privateEnvironment,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    residentDiagnostic = collect(resident.stderr, (text) => {
      residentLog = text;
    });
    const reader = resident.stdout.getReader();
    const readyTimer = setTimeout(() => resident?.kill("SIGKILL"), 15_000);
    try {
      const ready = await reader.read();
      if (ready.done || new TextDecoder().decode(ready.value).trim() !== "fixture-resident-ready")
        throw new Error(`Resident fixture did not start: ${await residentDiagnostic}`);
    } finally {
      clearTimeout(readyTimer);
      reader.releaseLock();
    }
    const port = await unusedPort();
    const startSshd = async (hostKey: string) => {
      const configPath = join(root, "sshd_config");
      await writeFile(
        configPath,
        [
          `Port ${port}`,
          "AddressFamily inet",
          "ListenAddress 127.0.0.1",
          `HostKey ${join(root, hostKey)}`,
          `PidFile ${join(root, "sshd.pid")}`,
          `AuthorizedKeysFile ${join(root, "authorized_keys")}`,
          "StrictModes yes",
          "PermitRootLogin prohibit-password",
          "PubkeyAuthentication yes",
          "PasswordAuthentication no",
          "KbdInteractiveAuthentication no",
          "UsePAM no",
          "AllowUsers root",
          "AllowAgentForwarding no",
          "AllowTcpForwarding no",
          "X11Forwarding no",
          "PermitTunnel no",
          "PermitTTY no",
          "PermitUserEnvironment no",
          `SetEnv HOME=${home}`,
          "LogLevel VERBOSE",
          "PrintMotd no",
          "PrintLastLog no",
          "UseDNS no",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      await command(["/usr/sbin/sshd", "-t", "-f", configPath]);
      sshd = Bun.spawn(["/usr/sbin/sshd", "-D", "-e", "-f", configPath], {
        env: privateEnvironment,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      sshdDiagnostic = collect(sshd.stderr, (text) => {
        sshdLog = text;
      });
      await eventually(async () => {
        if (sshd?.exitCode !== null) throw new Error(`Isolated sshd exited: ${await sshdDiagnostic}`);
        return portReady(port);
      }, "isolated sshd listening");
    };
    await startSshd("host");
    return {
      root,
      runtimeRoot,
      config: {
        environmentId,
        host: "127.0.0.1",
        user: "root",
        port,
        identityFile: join(root, "client"),
        hostKey: await publicKey("host"),
        entrypoint,
        execution: { mode: "native-linux" },
      },
      async rotateHostKey() {
        await stopSshd();
        await startSshd("changed-host");
        return publicKey("changed-host");
      },
      async launchCount() {
        try {
          return (await readFile(join(root, "launches"), "utf8")).trim().split("\n").filter(Boolean).length;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
          throw error;
        }
      },
      sourceRequests: async () =>
        (await readFile(sourceLog, "utf8")).split("\n").filter((line) => line === "gh" || line === "fetch"),
      releaseProvider: () => writeFile(join(root, "provider-release"), "release\n", { mode: 0o600 }),
      diagnostics,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Controlled provider: real resident/journal and native ECHILD+EOF, but no model or credentials. */
async function runResidentFixture(root: string, environmentId: string, coordinator: boolean): Promise<void> {
  const { Database } = await import("bun:sqlite");
  const { acquireNativeFileLock } = await import("../../src/runtime/native-child-process.js");
  const { createSupervisedCommandRunner } = await import("../../src/runtime/production-command.js");
  const { ResidentReviewAgent } = await import("../../src/runtime/resident-review-agent.js");
  const { computeRuntimeDigest, COMPUTE_REQUIRED_CAPABILITIES, COMPUTE_SDK_VERSION } = await import(
    "../../src/runtime/compute-agent-channel.js"
  );
  const { createAgentReviewExecutor } = await import("../../src/runtime/agent-review-execution.js");
  const { gjcReviewPolicyDigest } = await import("../../src/runtime/gjc-review-session.js");
  const { canonicalizeJson } = await import("../../src/contracts/canonical.js");
  const { nativeAnalysisDigest, parseNativeReviewAnalysis, REVIEW_AXES } = await import("../../src/review/analysis.js");
  const { verifyReviewObjectGraph, runReviewObjectGit } = await import("../../src/runtime/review-object-transfer.js");
  const { sha256Hex } = await import("../../src/contracts/canonical.js");
  const runtimeRoot = join(root, "agent");
  const { prepareComputeAgentRoots, validateProvisionedComputeAgentDirectory } = await import(
    "../../src/runtime/compute-wsl.js"
  );
  const { recordReviewAgentRootManifest } = await import("../../src/cli/review-agent.js");
  const computeRoots = await prepareComputeAgentRoots({ runtimeRoot });
  const agentDir = await validateProvisionedComputeAgentDirectory(join(root, "controlled-provider-state"));
  const release = await acquireNativeFileLock(join(runtimeRoot, "agent.lock"), 0, { closeOnExec: true });
  const ledgerPath = join(runtimeRoot, "fixture-supervisors.sqlite");
  const ledger = new Database(ledgerPath, { create: true, strict: true });
  await chmod(ledgerPath, 0o600);
  ledger.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE controller_worktree_executions_v1(id TEXT PRIMARY KEY,state TEXT NOT NULL CHECK(state IN ('OPEN','DRAINED')));",
  );
  const supervisors = new Map<string, () => boolean>();
  const runner = createSupervisedCommandRunner(release.fd, undefined, (request, alive) => {
    if (request.executionCustody) supervisors.set(request.executionCustody.executionId, alive);
  });
  // Only source preparation is delegated to this real backend. The provider below
  // remains deterministic and credential-free, while the Git fetch, verification and
  // cache publication use the production native-supervisor ledger.
  const backend = coordinator
    ? createAgentReviewExecutor({
        ...computeRoots,
        agentId: "isolated-ssh-agent",
        agentDir,
        lockFd: release.fd,
        approvedSourceHost: "github.com",
      })
    : undefined;
  await recordReviewAgentRootManifest({ ...computeRoots, agentDir });
  const runtimeVersion = parangVersion();
  const runtimeRevision = parangRevision();
  const resident = new ResidentReviewAgent({
    runtimeRoot,
    environmentId,
    agentId: "isolated-ssh-agent",
    agentIncarnation: "isolated-ssh-incarnation",
    runtimeVersion,
    ...(runtimeRevision === undefined ? {} : { runtimeRevision }),
    sdkVersion: COMPUTE_SDK_VERSION,
    policyDigest: coordinator ? gjcReviewPolicyDigest() : sha256Hex("controlled-provider-policy"),
    runtimeDigest: computeRuntimeDigest(runtimeVersion, COMPUTE_SDK_VERSION),
    presets: ["controlled-provider"],
    capabilities: coordinator
      ? COMPUTE_REQUIRED_CAPABILITIES
      : ["linux-glibc", "subreaper", "durable-journal", "authorization", "ready"],
    laneLimit: 1,
    ...(backend === undefined
      ? // The protocol variant reviews no real commits.
        { prepareDirectSource: async () => {} }
      : {
          prepareDirectSource: backend.prepareDirectSource,
          discardPreparedSource: backend.discardPreparedSource,
          supervisorAlive: (attemptId: string, digest: string, incarnation: string) =>
            supervisors.get(attemptId)?.() === true || backend.supervisorAlive(attemptId, digest, incarnation),
          recoverDrainProof: (attempt: import("../../src/runtime/review-agent-journal.js").ReviewAgentAttempt) => {
            const provider = ledger
              .query<{ state: string }, [string]>("SELECT state FROM controller_worktree_executions_v1 WHERE id=?")
              .get(attempt.descriptor.attemptId);
            const proof = backend.recoverDrainProof(attempt);
            if (provider?.state === "OPEN" || proof === null) return null;
            return provider ? { ...proof, evidence: "supervisor_drained" as const } : proof;
          },
        }),
    execute: async ({ descriptor, signal }) => {
      ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES (?,'OPEN')").run(descriptor.attemptId);
      const output = await runner({
        command: process.execPath,
        args: [
          "--no-env-file",
          "--eval",
          'const fs=await import("node:fs"); const p=process.argv[1]; fs.appendFileSync(p+"/launches",process.pid+"\\n"); while(!fs.existsSync(p+"/provider-release")) await Bun.sleep(20); process.stdout.write("controlled-provider-complete\\n");',
          root,
        ],
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: join(root, "home"),
          TMPDIR: computeRoots.temporaryRoot,
          SQLITE_TMPDIR: computeRoots.temporaryRoot,
        },
        signal,
        timeoutMs: 60_000,
        maxStdoutBytes: 1024,
        maxStderrBytes: 1024,
        executionCustody: { databasePath: ledgerPath, executionId: descriptor.attemptId },
      });
      if (output.exitCode !== 0 || output.stdout !== "controlled-provider-complete\n")
        throw new Error("Controlled provider failed");
      const receipt = ledger
        .query<{ state: string }, [string]>("SELECT state FROM controller_worktree_executions_v1 WHERE id=?")
        .get(descriptor.attemptId);
      if (receipt?.state !== "DRAINED") throw new Error("Native supervisor did not persist ECHILD/output-EOF receipt");
      if (!coordinator)
        return {
          result: {
            category: "analysis_completed",
            analysis: '{"fixture":"controlled-provider-not-a-model"}',
            diagnostic: "Controlled integration provider; no model invoked",
            sourceDigest: sha256Hex("fixture-source"),
            synthesisDigest: sha256Hex("fixture-analysis"),
          },
          drainProof: { waitpidEchild: true, outputEof: true },
        };
      const gitDir = join(runtimeRoot, "evidence", descriptor.attemptId, "repository.git");
      const graph = await verifyReviewObjectGraph({ gitDir, headSha: descriptor.headSha, baseSha: descriptor.baseSha });
      const quote = await runReviewObjectGit(gitDir, "show", `${descriptor.headSha}:value.ts`);
      const analysis = JSON.stringify({
        schemaVersion: 2,
        headSha: descriptor.headSha,
        baseSha: descriptor.baseSha,
        verdict: "APPROVED",
        summary: "Controlled integration result; no model invoked.",
        findings: [
          {
            severity: "P3",
            title: "Controlled immutable-source citation",
            explanation:
              "This deterministic fixture exercises controller-side citation validation against directly fetched Git data.",
            action: "No change required; integration evidence only.",
            blocking: false,
            axes: ["A1"],
            evidence: { revision: "head", path: "value.ts", startLine: 1, endLine: 1, quote },
            attribution: {
              trigger: "The admitted head updates value.ts to export value = 2.",
              before: "The admitted base exported value = 1 from value.ts.",
              after: "The admitted head exports value = 2 from value.ts.",
              causalPath: "The changed line in value.ts is both the reviewed behavior and the cited evidence.",
              anchors: [{ revision: "head", path: "value.ts", startLine: 1, endLine: 1, quote }],
            },
          },
        ],
        verification: ["Fetched and verified real immutable Git objects on the remote host."],
        limitations: ["Deterministic fixture provider, not a model review."],
        axes: Object.fromEntries(
          REVIEW_AXES.map((axis) => [axis, { verdict: "APPROVED", coverage: "Controlled integration coverage." }]),
        ),
      });
      return {
        result: {
          category: "analysis_completed",
          analysis,
          diagnostic: "Controlled integration provider; no model invoked",
          sourceDigest: sha256Hex(
            canonicalizeJson({ headSha: graph.headSha, baseSha: graph.baseSha, mergeBaseSha: graph.mergeBaseSha }),
          ),
          synthesisDigest: nativeAnalysisDigest(
            parseNativeReviewAnalysis(analysis, descriptor.headSha, descriptor.baseSha),
          ),
        },
        drainProof: { waitpidEchild: true, outputEof: true },
      };
    },
  });
  try {
    await resident.listen();
    process.stdout.write("fixture-resident-ready\n");
    await new Promise<void>((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
    await resident.close();
  } finally {
    backend?.close();
    ledger.close();
    release();
  }
}

if (import.meta.main && process.argv[2] === "--resident-fixture") {
  const [root, environmentId] = process.argv.slice(3);
  if (!root || !environmentId) throw new Error("Missing resident fixture identity");
  await runResidentFixture(root, environmentId, process.argv[5] === "coordinator");
}
