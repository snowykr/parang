import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, chown, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReviewAgentArguments, verifyResidentBuild } from "../src/cli/review-agent.js";
import {
  COMPUTE_REQUIRED_CAPABILITIES,
  COMPUTE_SDK_VERSION,
  computeRuntimeDigest,
} from "../src/runtime/compute-agent-channel.js";
import { validateComputeLinuxRoot } from "../src/runtime/compute-wsl.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { acquireNativeFileLock } from "../src/runtime/native-child-process.js";
import { ResidentReviewAgent } from "../src/runtime/resident-review-agent.js";
import { encodeReviewAgentFrame, type ReviewAgentMessage } from "../src/runtime/review-agent-protocol.js";
import { parangRevision, parangVersion } from "../src/version.js";

// The review-agent CLI verifies its private roots through /proc and kernel mount identity, so only a
// Linux host can exercise the real process end to end (#367, #368).
const linuxOnly = test.skipIf(process.platform !== "linux");

const bin = fileURLToPath(new URL("../src/cli/bin.ts", import.meta.url));
const ROOT_OR_SOCKET_MESSAGE =
  "Executor private roots or resident socket are unsafe, unavailable, or differ from the active configuration.";
const PROVISION_MESSAGE = "Provision the executor environment identity and host-local GJC provider directory";
const GH_MARKER = "gh-untrusted-output-marker";
const MANIFEST_MARKER = "untrusted-manifest-marker";
type Hello = Extract<ReviewAgentMessage, { type: "hello" }>;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Provisioned {
  readonly base: string;
  readonly runtimeRoot: string;
  readonly agentDir: string;
  readonly env: Record<string, string>;
  readonly socketPath: string;
  readonly manifest: string;
}

/** A private durable base: container /tmp may be tmpfs, which compute roots refuse by design. */
async function durableBase(): Promise<string> {
  const reasons: string[] = [];
  for (const parent of [tmpdir(), homedir()]) {
    const base = await realpath(await mkdtemp(join(parent, ".parang-probe-")));
    try {
      await validateComputeLinuxRoot(base);
      cleanups.push(async () => {
        await chmod(join(base, "runtime"), 0o700).catch(() => {});
        await rm(base, { recursive: true, force: true });
      });
      return base;
    } catch (error) {
      reasons.push(String(error));
      await rm(base, { recursive: true, force: true });
    }
  }
  throw new Error(`No durable private Linux test root is available: ${reasons.join("; ")}`);
}

async function provision(options: { readonly agentDir?: "missing" } = {}): Promise<Provisioned> {
  const base = await durableBase();
  const runtimeRoot = join(base, "runtime");
  const home = join(base, "home");
  const gjcHome = join(home, ".gjc");
  // Mirrors the reported case: ~/.gjc exists (a tmpfs) but the provisioned agent directory is absent.
  const agentDir = join(gjcHome, "agent");
  const fakeBin = join(base, "bin");
  for (const directory of [runtimeRoot, home, gjcHome, fakeBin]) await mkdir(directory, { mode: 0o700 });
  if (options.agentDir !== "missing") await mkdir(agentDir, { mode: 0o700 });
  // A signed-in gh: `gh api user --silent` exits 0. Its output is untrusted and must never be relayed.
  await writeFile(
    join(fakeBin, "gh"),
    `#!/bin/sh\nprintf '%s\\n' '${GH_MARKER}'\nprintf '%s\\n' '${GH_MARKER}' >&2\nexit 0\n`,
    { mode: 0o700 },
  );
  const config = join(base, "config.json");
  await writeFile(config, JSON.stringify({ providers: {} }), { mode: 0o600 });
  const manifest = JSON.stringify({
    runtimeRoot,
    workspaceRoot: join(runtimeRoot, "workspaces"),
    cacheRoot: join(runtimeRoot, "source-cache"),
    agentDir,
  });
  return {
    base,
    runtimeRoot,
    agentDir,
    socketPath: join(runtimeRoot, "agent.sock"),
    manifest,
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      HOME: home,
      LANG: "C.UTF-8",
      PARANG_REVIEW_ENVIRONMENT_ID: "probe-environment",
      PARANG_GJC_AGENT_DIR: agentDir,
      PARANG_CONFIG_PATH: config,
    },
  };
}

async function writeManifest(roots: Provisioned, content: string = roots.manifest): Promise<void> {
  await writeFile(join(roots.runtimeRoot, "roots.json"), content, { mode: 0o600 });
}

function hello(runtimeVersion: string, runtimeRevision = parangRevision()): Hello {
  return {
    version: 1,
    type: "hello",
    environmentId: "probe-environment",
    agentId: "untrusted-agent-marker",
    agentIncarnation: "untrusted-incarnation-marker",
    runtimeVersion,
    sdkVersion: COMPUTE_SDK_VERSION,
    policyDigest: gjcReviewPolicyDigest(),
    presets: ["review-luna"],
    capabilities: [
      ...COMPUTE_REQUIRED_CAPABILITIES,
      ...(runtimeRevision === undefined ? [] : [`runtime-revision-v1:${runtimeRevision}`]),
    ],
  };
}

/** A resident stand-in on the real socket path that greets each connection with one framed hello. */
async function listenResident(roots: Provisioned, greeting?: Hello | (() => Hello), mode = 0o600): Promise<Server> {
  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => connections.delete(socket));
    const next = typeof greeting === "function" ? greeting() : greeting;
    if (next) socket.write(encodeReviewAgentFrame(next));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(roots.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of connections) socket.destroy();
        server.close(() => resolve());
      }),
  );
  await chmod(roots.socketPath, mode);
  return server;
}

async function probe(roots: Provisioned): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", bin, "review-agent", "probe", "--runtime-root", roots.runtimeRoot],
    { cwd: roots.base, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: roots.env },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

async function configureReadiness(roots: Provisioned): Promise<void> {
  await writeFile(
    join(roots.agentDir, "models.yml"),
    "profiles:\n  review-luna:\n    required_providers: [openai-codex]\n    model_mapping:\n      default: openai-codex/gpt-6-luna:low\n",
    { mode: 0o600 },
  );
  await writeFile(roots.env.PARANG_CONFIG_PATH!, JSON.stringify({ providers: {}, gjc: { preset: "review-luna" } }), {
    mode: 0o600,
  });
}

async function readinessProbe(roots: Provisioned): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      bin,
      "review-agent",
      "probe",
      "--readiness",
      "--runtime-root",
      roots.runtimeRoot,
      "--workspace-root",
      join(roots.runtimeRoot, "workspaces"),
      "--cache-root",
      join(roots.runtimeRoot, "source-cache"),
    ],
    { cwd: roots.base, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: roots.env },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

/** The short operator message: the first diagnostic line, before any probe cause detail. */
function operatorMessage(stderr: string): string {
  return stderr.split("\n")[0]!.trim();
}

function expectNoUntrustedPayload(output: string): void {
  for (const marker of [
    GH_MARKER,
    MANIFEST_MARKER,
    "untrusted-environment-marker",
    "untrusted-agent-marker",
    "untrusted-incarnation-marker",
    gjcReviewPolicyDigest(),
  ])
    expect(output).not.toContain(marker);
}

async function missingAgentDirectory() {
  const roots = await provision({ agentDir: "missing" });
  return { roots, result: await probe(roots) };
}

async function unreadableRuntimeRoot() {
  const roots = await provision();
  await chmod(roots.runtimeRoot, 0o000);
  return { roots, result: await probe(roots) };
}

async function publicSocket() {
  const roots = await provision();
  await writeManifest(roots);
  await listenResident(roots, hello(parangVersion()), 0o666);
  return { roots, result: await probe(roots) };
}

async function mismatchedManifest() {
  const roots = await provision();
  await writeManifest(
    roots,
    JSON.stringify({ ...JSON.parse(roots.manifest), workspaceRoot: `/home/${MANIFEST_MARKER}/workspaces` }),
  );
  await listenResident(roots, hello(parangVersion()));
  return { roots, result: await probe(roots) };
}

linuxOnly(
  "#367 probe reports a missing GJC agent directory as provisioning, with its errno code and path",
  async () => {
    const { roots, result } = await missingAgentDirectory();
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(operatorMessage(result.stderr)).toContain(PROVISION_MESSAGE);
    expect(result.stderr).not.toContain(ROOT_OR_SOCKET_MESSAGE);
    expect(result.stderr).toContain("ENOENT");
    expect(result.stderr).toContain(roots.agentDir);
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  20_000,
);

linuxOnly(
  "#367 probe reports an unreadable runtime root as a runtime-root failure and shows its path",
  async () => {
    const { roots, result } = await unreadableRuntimeRoot();
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(operatorMessage(result.stderr)).toMatch(/runtime root/i);
    expect(operatorMessage(result.stderr)).not.toContain(PROVISION_MESSAGE);
    expect(operatorMessage(result.stderr)).not.toMatch(/socket|manifest/i);
    expect(result.stderr).toContain(roots.runtimeRoot);
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  20_000,
);

linuxOnly(
  "#367 probe reports a non-private resident socket as a socket failure and shows its path",
  async () => {
    const { roots, result } = await publicSocket();
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(operatorMessage(result.stderr)).toMatch(/socket/i);
    expect(operatorMessage(result.stderr)).not.toMatch(/manifest|runtime root/i);
    expect(result.stderr).toContain(roots.socketPath);
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  20_000,
);

test.skipIf(process.platform !== "linux" || process.getuid?.() !== 0)(
  "#367 probe reports a resident socket of another owner as a socket failure",
  async () => {
    const roots = await provision();
    await writeManifest(roots);
    await listenResident(roots, hello(parangVersion()));
    await chown(roots.socketPath, 65_534, 65_534);
    const result = await probe(roots);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(operatorMessage(result.stderr)).toMatch(/socket/i);
    expect(operatorMessage(result.stderr)).not.toMatch(/manifest|runtime root/i);
    expect(result.stderr).toContain(roots.socketPath);
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  20_000,
);

linuxOnly(
  "#367 probe reports a roots manifest mismatch as differing resident roots without echoing the manifest",
  async () => {
    const { result } = await mismatchedManifest();
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(operatorMessage(result.stderr)).toMatch(/roots/i);
    expect(operatorMessage(result.stderr)).toMatch(/stop/i);
    expect(operatorMessage(result.stderr)).not.toMatch(/socket/i);
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  20_000,
);

linuxOnly(
  "#367 missing agent dir, runtime root, socket and manifest failures each have their own operator message",
  async () => {
    const messages: string[] = [];
    for (const scenario of [missingAgentDirectory, unreadableRuntimeRoot, publicSocket, mismatchedManifest]) {
      const { result } = await scenario();
      expect(result.code).toBe(1);
      messages.push(operatorMessage(result.stderr));
    }
    expect(messages).not.toContain(ROOT_OR_SOCKET_MESSAGE);
    expect(new Set(messages).size).toBe(messages.length);
  },
  60_000,
);

linuxOnly(
  "#368 probe fails against a resident of an older version and names both versions",
  async () => {
    const roots = await provision();
    await writeManifest(roots);
    await listenResident(roots, hello("0.5.4"));
    const result = await probe(roots);
    expect(result.code).not.toBe(0);
    // The mismatched hello is not readiness evidence and must not be printed as such.
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("0.5.4");
    expect(result.stderr).toContain(parangVersion());
    expect(result.stderr).toMatch(/stop/i);
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  20_000,
);

test("#368 unknown revisions cannot prove equality to a known build", () => {
  const known = { version: parangVersion(), revision: "a".repeat(40) };
  const unknown = { ...known, revision: undefined };
  expect(() => verifyResidentBuild(known, unknown)).toThrow();
  expect(() => verifyResidentBuild(unknown, known)).toThrow();
  expect(() => verifyResidentBuild(unknown, unknown)).not.toThrow();
  expect(() => verifyResidentBuild({ ...known, revision: `${"a".repeat(39)}b` }, known)).toThrow();
});

for (const [field, overrides] of [
  ["SDK", { sdkVersion: "0.22.2" }],
  ["policy", { policyDigest: "0".repeat(64) }],
  [
    "capabilities",
    { capabilities: hello(parangVersion()).capabilities.filter((c) => c !== COMPUTE_REQUIRED_CAPABILITIES[0]) },
  ],
  ["environment", { environmentId: "untrusted-environment-marker" }],
] as const)
  linuxOnly(`#368 a same-version resident with incompatible ${field} is not ready`, async () => {
    const roots = await provision();
    await writeManifest(roots);
    await listenResident(roots, { ...hello(parangVersion()), ...overrides });
    const result = await probe(roots);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(field);
    expect(result.stderr).toMatch(/stop/i);
    if (field === "SDK") {
      expect(result.stderr).toContain("0.22.2");
      expect(result.stderr).toContain(COMPUTE_SDK_VERSION);
    }
    expectNoUntrustedPayload(result.stderr);
  });

linuxOnly("#368 a same-version resident of another revision is not ready", async () => {
  const roots = await provision();
  await writeManifest(roots);
  const runtimeRevision = "f".repeat(40);
  await listenResident(roots, hello(parangVersion(), runtimeRevision));
  const result = await probe(roots);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(runtimeRevision);
  expectNoUntrustedPayload(result.stderr);
});

linuxOnly(
  "#368 probe against a resident of the same version prints its hello unchanged and succeeds",
  async () => {
    const roots = await provision();
    await writeManifest(roots);
    const greeting = hello(parangVersion());
    await listenResident(roots, greeting);
    const result = await probe(roots);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual(greeting);
    expect(result.stdout).not.toContain(GH_MARKER);
  },
  20_000,
);

test("probe accepts --readiness only immediately after the fixed probe command", () => {
  const roots = { runtimeRoot: "/runtime", workspaceRoot: "/workspace", cacheRoot: "/cache" };
  expect(
    parseReviewAgentArguments([
      "probe",
      "--readiness",
      "--runtime-root",
      roots.runtimeRoot,
      "--workspace-root",
      roots.workspaceRoot,
      "--cache-root",
      roots.cacheRoot,
    ]),
  ).toEqual({ command: "probe", readiness: true, ...roots });
  expect(parseReviewAgentArguments(["probe", "--runtime-root", roots.runtimeRoot])).toEqual({
    command: "probe",
    runtimeRoot: roots.runtimeRoot,
  });
  for (const args of [
    ["attach", "--readiness"],
    ["serve", "--readiness"],
    ["capabilities", "--readiness"],
    ["probe", "--runtime-root", roots.runtimeRoot, "--readiness"],
    ["probe", "--readiness", "--readiness"],
    ["probe", "--readiness", "--command", "/bin/sh"],
  ])
    expect(() => parseReviewAgentArguments(args)).toThrow();
});

linuxOnly(
  "readiness probe requires a running resident and never prints a synthetic hello",
  async () => {
    const roots = await provision();
    await writeManifest(roots);
    await configureReadiness(roots);
    const result = await readinessProbe(roots);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(operatorMessage(result.stderr)).toMatch(/not running/i);
    expect(existsSync(join(roots.runtimeRoot, "agent.lock"))).toBe(false);
    expect(existsSync(join(roots.runtimeRoot, "agent.probe.lock"))).toBe(false);
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  20_000,
);

linuxOnly(
  "readiness probe reruns prepare with a live resident and fails without printing hello",
  async () => {
    const roots = await provision();
    await writeManifest(roots);
    await configureReadiness(roots);
    const greeting = hello(parangVersion());
    await listenResident(roots, greeting);
    const attached = connect(roots.socketPath);
    let attachedClosed = false;
    attached.on("close", () => {
      attachedClosed = true;
    });
    attached.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
      attached.once("connect", resolve);
      attached.once("error", reject);
    });
    // The resident is alive, but the actual prepare probe must still run and fail on git.
    // Fail only prepare's `git --version`; parangRevision() still needs git to verify the resident build.
    const realGit = Bun.which("git");
    if (realGit === null) throw new Error("git is required for the review-agent probe test");
    await writeFile(
      join(roots.base, "bin", "git"),
      `#!/bin/sh\n[ "$1" = "--version" ] && exit 1\nexec '${realGit}' "$@"\n`,
      { mode: 0o700 },
    );
    const result = await readinessProbe(roots);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(existsSync(join(roots.runtimeRoot, "agent.lock"))).toBe(false);
    expect(existsSync(join(roots.runtimeRoot, "agent.probe.lock"))).toBe(true);
    expect((await stat(join(roots.runtimeRoot, "agent.probe.lock"))).mode & 0o777).toBe(0o600);
    expect(result.stderr).not.toContain(GH_MARKER);
    await Bun.sleep(20);
    expect(attachedClosed).toBe(false);
    expect(attached.destroyed).toBe(false);
    attached.destroy();
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  60_000,
);

linuxOnly(
  "readiness probe reruns prepare for the live resident and prints its hello without disturbing an existing attachment",
  async () => {
    const roots = await provision();
    await writeManifest(roots);
    await configureReadiness(roots);
    const greeting = hello(parangVersion());
    await listenResident(roots, greeting);
    const attached = connect(roots.socketPath);
    let attachedClosed = false;
    attached.on("close", () => {
      attachedClosed = true;
    });
    attached.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
      attached.once("connect", resolve);
      attached.once("error", reject);
    });
    // Readiness must not depend on the network login check.
    await writeFile(join(roots.base, "bin", "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    // The resident owns agent.lock; readiness must use its own lock without waiting on this one.
    const residentLock = await acquireNativeFileLock(join(roots.runtimeRoot, "agent.lock"), 0);
    try {
      const result = await readinessProbe(roots);
      expect(result.code).toBe(0);
      expect(result.stdout.endsWith("\n")).toBe(true);
      expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
      expect(JSON.parse(result.stdout)).toEqual(greeting);
      expect(result.stderr).not.toContain(GH_MARKER);
      await Bun.sleep(20);
      expect(attachedClosed).toBe(false);
      expect(attached.destroyed).toBe(false);
      attached.destroy();
      expect(existsSync(join(roots.runtimeRoot, "agent.lock"))).toBe(true);
      expect(existsSync(join(roots.runtimeRoot, "agent.probe.lock"))).toBe(true);
    } finally {
      residentLock();
    }
  },
  60_000,
);

linuxOnly(
  "readiness probe fails when the resident changes between the two handshakes",
  async () => {
    const roots = await provision();
    await writeManifest(roots);
    await configureReadiness(roots);
    const first = hello(parangVersion());
    const second = { ...first, agentIncarnation: "replacement-incarnation-marker" };
    let greetings = 0;
    await listenResident(roots, () => (greetings++ === 0 ? first : second));
    const result = await readinessProbe(roots);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(operatorMessage(result.stderr)).toMatch(/changed during readiness/i);
    expect(existsSync(join(roots.runtimeRoot, "agent.lock"))).toBe(false);
    expectNoUntrustedPayload(result.stdout + result.stderr);
  },
  60_000,
);

linuxOnly(
  "#456 attach process exits when the resident reaps its silent socket without stdin EOF",
  async () => {
    const roots = await provision();
    await writeManifest(roots);
    let clock = 0;
    const resident = new ResidentReviewAgent({
      runtimeRoot: roots.runtimeRoot,
      workspaceRoot: join(roots.runtimeRoot, "workspaces"),
      cacheRoot: join(roots.runtimeRoot, "source-cache"),
      environmentId: "probe-environment",
      agentId: "agent-1",
      agentIncarnation: "boot-1",
      runtimeVersion: parangVersion(),
      sdkVersion: COMPUTE_SDK_VERSION,
      policyDigest: gjcReviewPolicyDigest(),
      runtimeDigest: computeRuntimeDigest(parangVersion(), COMPUTE_SDK_VERSION),
      presets: ["review-luna"],
      capabilities: [...COMPUTE_REQUIRED_CAPABILITIES],
      laneLimit: 1,
      now: () => clock,
      execute: async () => {
        throw new Error("unexpected execution");
      },
    });
    await resident.listen();
    cleanups.push(() => resident.close());
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", bin, "review-agent", "attach", "--runtime-root", roots.runtimeRoot],
      { cwd: roots.base, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: roots.env },
    );
    const heldStdin = child.stdin as { end?: () => unknown } | undefined;
    const decoder = new TextDecoder();
    let stdout = "";
    const stdoutDone = (async () => {
      try {
        for await (const chunk of child.stdout) stdout += decoder.decode(chunk, { stream: true });
      } catch {}
    })();
    const stderrDone = new Response(child.stderr).text();
    cleanups.push(async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited.catch(() => {});
      await stdoutDone;
      await stderrDone.catch(() => "");
      try {
        await heldStdin?.end?.();
      } catch {}
    });
    const sockets = (resident as unknown as { sockets: Set<unknown> }).sockets;
    const deadline = performance.now() + 5_000;
    while ((sockets.size === 0 || !stdout.includes('"type":"hello"')) && performance.now() < deadline)
      await Bun.sleep(10);
    expect(sockets.size).toBe(1);
    expect(stdout).toContain('"type":"hello"');

    // Keep stdin open without EOF: only the resident's bounded idle socket
    // reaping can terminate this attach process.
    clock = 5 * 60_000;
    resident.tick();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exitCode = await Promise.race([
      child.exited,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 5_000);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    expect(exitCode).toBe(0);
    await stdoutDone;
    expect(stdout).toContain('"type":"hello"');
    expect(await stderrDone).toBe("");
  },
  20_000,
);
