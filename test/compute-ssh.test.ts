import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommandRequest, CommandRunner } from "../src/github-user/types.js";
import {
  approveComputeSshHostKey,
  buildComputeSshInvocation,
  COMPUTE_SSH_MAX_PENDING_WRITES,
  COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES,
  COMPUTE_SSH_MAX_WRITE_BYTES,
  type ComputeSshConfig,
  ComputeSshHostKeyError,
  ComputeSshPrerequisiteError,
  computeSshHostKey,
  computeSshKnownHosts,
  discoverComputeSshEntrypoint,
  discoverComputeSshHostKeys,
  openComputeSshSession,
  probeComputeSshAgentReadiness,
  probeComputeSshLanding,
  resolveComputeSshEndpoint,
} from "../src/runtime/compute-ssh.js";

import {
  buildWslAgentCommand,
  COMPUTE_ENTRYPOINT_PROBE_MARKER,
  COMPUTE_LINUX_PROBE_MARKER,
  COMPUTE_WINDOWS_PROBE_MARKER,
  selectComputeExecution,
} from "../src/runtime/compute-wsl.js";

const fish = Bun.which("fish");

function hostKey() {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const type = Buffer.from("ssh-ed25519");
  const blob = Buffer.alloc(4 + type.length + 4 + raw.length);
  blob.writeUInt32BE(type.length, 0);
  type.copy(blob, 4);
  blob.writeUInt32BE(raw.length, 4 + type.length);
  raw.copy(blob, 8 + type.length);
  return computeSshHostKey(`ssh-ed25519 ${blob.toString("base64")}`);
}

function configuration(patch: Partial<ComputeSshConfig> = {}): ComputeSshConfig {
  return {
    environmentId: "test-env",
    host: "localhost",
    hostKey: hostKey(),
    entrypoint: "/opt/parang/bin/parang",
    ...patch,
  };
}

function helloMessage() {
  return {
    version: 1,
    type: "hello",
    environmentId: "test-env",
    agentId: "00000000-0000-4000-8000-000000000001",
    agentIncarnation: "00000000-0000-4000-8000-000000000002",
    runtimeVersion: "0.5.8",
    sdkVersion: "1",
    policyDigest: "digest",
    presets: ["default"],
    capabilities: ["review-agent-v1"],
  };
}

test("SSH pins exactly the environment key even on localhost; no config, auth prompts, forwarding or multiplexing", () => {
  const config = configuration({ user: "review", port: 2207, identityFile: "/home/operator/Private keys/작업 key" });
  const invocation = buildComputeSshInvocation(config, "/tmp/pin directory/known hosts");
  expect(invocation.command).toBe("/usr/bin/ssh");
  expect(invocation.args.slice(0, 3)).toEqual(["-F", "/dev/null", "-T"]);
  for (const option of [
    "StrictHostKeyChecking=yes",
    "NoHostAuthenticationForLocalhost=no",
    "GlobalKnownHostsFile=/dev/null",
    "KnownHostsCommand=none",
    "VerifyHostKeyDNS=no",
    "UpdateHostKeys=no",
    "ForwardAgent=no",
    "ForwardX11=no",
    "ClearAllForwardings=yes",
    "ProxyCommand=none",
    "ProxyJump=none",
    "PermitLocalCommand=no",
    "ControlMaster=no",
    "ControlPath=none",
    "ControlPersist=no",
    "RequestTTY=no",
    "BatchMode=yes",
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "SendEnv=-*",
    "HostKeyAlias=parang-compute-test-env",
    'UserKnownHostsFile="/tmp/pin directory/known hosts"',
  ])
    expect(invocation.args).toContain(option);
  expect(invocation.args).toContain(config.identityFile!);
  expect(invocation.args).toContain("IdentitiesOnly=yes");
  expect(invocation.args.slice(-3)).toEqual([
    "--",
    "localhost",
    `/bin/sh -c 'exec "$@"' parang-compute '/opt/parang/bin/parang' 'review-agent' 'attach'`,
  ]);
  expect(computeSshKnownHosts(config)).toBe(`parang-compute-test-env ${config.hostKey.publicKey}\n`);
  expect(
    Object.keys(invocation.env).every((name) =>
      ["PATH", "HOME", "LANG", "SSH_ASKPASS_REQUIRE", "SSH_AUTH_SOCK"].includes(name),
    ),
  ).toBe(true);
});

test("invalid endpoint data and expansion-bearing paths fail before invoking SSH", () => {
  for (const host of ["-oProxyCommand=evil", "private host", "host\nother", "host;id", "user@host", "$(id)", ""]) {
    expect(() => buildComputeSshInvocation(configuration({ host }), "/tmp/pin")).toThrow("SSH host");
  }
  for (const user of ["-root", "user name", "root;id", "root\n", "a@b"]) {
    expect(() => buildComputeSshInvocation(configuration({ user }), "/tmp/pin")).toThrow("SSH user");
  }
  for (const port of [0, -1, 65_536, 1.5, NaN])
    expect(() => buildComputeSshInvocation(configuration({ port }), "/tmp/pin")).toThrow("port");
  for (const entrypoint of ["parang", "/", "/opt/../tmp/parang", "/opt/./parang", "/opt/parang\n", "/proc/parang"]) {
    expect(() => buildComputeSshInvocation(configuration({ entrypoint }), "/tmp/pin")).toThrow();
  }
  for (const field of ["runtimePath", "workspaceRoot", "cacheRoot"] as const) {
    for (const value of ["relative", "/", "/data/../root", "/sys/cache", "/root\nunsafe"])
      expect(() => buildComputeSshInvocation(configuration({ [field]: value }), "/tmp/pin")).toThrow();
  }
  expect(() => buildComputeSshInvocation(configuration(), "/tmp/%h-pin")).toThrow("expansion");
  expect(() => buildComputeSshInvocation(configuration(), "/tmp/pin", "shell" as never)).toThrow(
    "Unknown review agent operation",
  );
  expect(buildComputeSshInvocation(configuration({ host: "::1" }), "/tmp/pin").args.at(-2)).toBe("::1");
});

test("Linux entrypoint shell quoting preserves spaces, Unicode and metacharacters as data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-ssh-quote-"));
  try {
    const path = join(directory, "검토 agent's \\\\ $HOME; not-a-command");
    await writeFile(path, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o700 });
    const roots = {
      runtimePath: "/home/검토/runtime's $HOME; literal",
      workspaceRoot: '/home/작업 space/"workspace"',
      cacheRoot: "/home/cache\\literal & data\\",
    };
    const invocation = buildComputeSshInvocation(configuration({ entrypoint: path, ...roots }), "/tmp/pin");
    for (const shell of ["/bin/sh", ...(fish === null ? [] : [fish])]) {
      const child = Bun.spawn([shell, "-c", invocation.args.at(-1)!], { stdout: "pipe", stderr: "pipe" });
      const [output, error, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exitCode).toBe(0);
      expect(error).toBe("");
      expect(output).toBe(
        `review-agent\nattach\n--runtime-root\n${roots.runtimePath}\n--workspace-root\n${roots.workspaceRoot}\n--cache-root\n${roots.cacheRoot}\n`,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SSH maps registry roots into fixed named WSL arguments for both Windows landings", () => {
  for (const shell of ["cmd", "powershell"] as const) {
    const execution = { mode: "wsl", distribution: "Ubuntu 작업 공간", shell } as const;
    const config = configuration({
      execution,
      runtimePath: "/home/runtime's space",
      workspaceRoot: "/home/작업 & data",
      cacheRoot: '/home/cache"quoted',
    });
    const command = buildComputeSshInvocation(config, "/tmp/pin").args.at(-1);
    expect(command).toBe(
      buildWslAgentCommand(execution, config.entrypoint, {
        runtimeRoot: config.runtimePath!,
        workspaceRoot: config.workspaceRoot!,
        cacheRoot: config.cacheRoot!,
      }),
    );
    expect(command).not.toContain(config.runtimePath!);
  }
});

test("host-key discovery never authenticates or executes a remote command; explicit approval rejects changed keys", async () => {
  const first = hostKey();
  const changed = hostKey();
  let calls = 0;
  const keys = await discoverComputeSshHostKeys(
    { host: "private-alias", port: 2222 },
    {
      runner: async (request) => {
        calls++;
        expect(request.command).toBe("/usr/bin/ssh-keyscan");
        expect(request.args).toEqual(["-T", "5", "-p", "2222", "private-alias"]);
        expect(request.timeoutMs).toBe(10_000);
        expect(request.maxStdoutBytes).toBe(65_536);
        return {
          exitCode: 0,
          stdout: `# banner\n[private-alias]:2222 ${first.publicKey}\n[private-alias]:2222 ${first.publicKey}\n`,
          stderr: "",
        };
      },
    },
  );
  expect(calls).toBe(1);
  expect(keys).toEqual([first]);
  expect(approveComputeSshHostKey(first, first.fingerprint)).toEqual(first);
  expect(() => approveComputeSshHostKey(changed, first.fingerprint)).toThrow("does not match");
  expect(() =>
    computeSshKnownHosts({ environmentId: "test-env", hostKey: { ...changed, fingerprint: first.fingerprint } }),
  ).toThrow();
  expect(() => computeSshHostKey(`${first.publicKey} operator-comment`)).toThrow();
  expect(() => computeSshHostKey("ssh-ed25519 AAAA")).toThrow();
});

test("host-key discovery fails closed on empty, failed or malformed output", async () => {
  for (const result of [
    { exitCode: 1, stdout: "", stderr: "offline" },
    { exitCode: 0, stdout: "", stderr: "" },
    { exitCode: 0, stdout: "malformed", stderr: "" },
  ]) {
    await expect(discoverComputeSshHostKeys({ host: "test" }, { runner: async () => result })).rejects.toThrow();
  }
});

test("SSH prerequisites diagnose only missing command ENOENT across enrollment paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-ssh-prerequisites-"));
  try {
    const configFile = join(directory, "config");
    await writeFile(configFile, "");
    const config = configuration();
    const { entrypoint: _entrypoint, ...hostOnly } = config;
    const operations: [string, (runner: CommandRunner) => Promise<unknown>][] = [
      ["/usr/bin/ssh-keyscan", (runner) => discoverComputeSshHostKeys(config, { runner })],
      ["/usr/bin/ssh", (runner) => resolveComputeSshEndpoint(config, { configFile, runner })],
      ["/usr/bin/ssh", (runner) => probeComputeSshLanding(config, { runner })],
      ["/usr/bin/ssh", (runner) => discoverComputeSshEntrypoint(hostOnly, { runner })],
      [
        "/usr/bin/ssh",
        (runner) =>
          probeComputeSshAgentReadiness(config, { signal: new AbortController().signal, timeoutMs: 5000, runner }),
      ],
    ];
    for (const [command, operation] of operations) {
      const missing = Object.assign(new Error("private details"), { code: "ENOENT" });
      let calls = 0;
      const error = await operation(async (request) => {
        calls++;
        expect(request.command).toBe(command);
        throw missing;
      }).catch((error: unknown) => error);
      expect(calls).toBe(1);
      expect(error).toBeInstanceOf(ComputeSshPrerequisiteError);
      expect((error as Error).cause).toBe(missing);
      expect((error as Error).message).toContain(command);
      expect((error as Error).message).toContain("sudo apt-get install openssh-client");
      expect((error as Error).message).toContain("Local reviews do not require it");
      expect((error as Error).message).not.toContain("private details");
      for (const failure of [
        Object.assign(new Error("permission denied"), { code: "EACCES" }),
        Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }),
        new Error("ENOENT in remote output"),
      ]) {
        await expect(
          operation(async () => {
            throw failure;
          }),
        ).rejects.toBe(failure);
      }
    }
    // A missing operator config file is not a missing SSH executable.
    const missingConfig = await resolveComputeSshEndpoint(config, {
      configFile: join(directory, "absent-config"),
      runner: async () => {
        throw new Error("must not invoke SSH");
      },
    }).catch((error: unknown) => error);
    expect(missingConfig).not.toBeInstanceOf(ComputeSshPrerequisiteError);
    expect(missingConfig).toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SSH prerequisites diagnose real spawn failures and clean private attachment pins", async () => {
  let knownHostsPath = "";
  const missing = Object.assign(new Error("spawn failed"), { code: "ENOENT" });
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
    throw missing;
  }) as typeof Bun.spawn);
  try {
    await expect(discoverComputeSshHostKeys({ host: "test" })).rejects.toThrow("requires /usr/bin/ssh-keyscan");
    await expect(openComputeSshSession(configuration())).rejects.toThrow("requires /usr/bin/ssh");
    const [argv] = spawn.mock.calls[1]!;
    const pinOption = (argv as readonly string[]).find((value) => value.startsWith("UserKnownHostsFile="))!;
    knownHostsPath = pinOption.slice('UserKnownHostsFile="'.length, -1);
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    spawn.mockRestore();
  }
  expect(knownHostsPath).not.toBe("");
  expect(await stat(dirname(knownHostsPath)).catch(() => null)).toBeNull();
  for (const code of ["EACCES", "ECONNREFUSED"]) {
    const failure = Object.assign(new Error("not missing"), { code });
    const denied = spyOn(Bun, "spawn").mockImplementation((() => {
      throw failure;
    }) as typeof Bun.spawn);
    try {
      await expect(openComputeSshSession(configuration())).rejects.toBe(failure);
    } finally {
      denied.mockRestore();
    }
  }
});

test("ssh -G resolves private aliases into isolated endpoint data, preserving identity paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-ssh-config-"));
  try {
    const configFile = join(directory, "config");
    await writeFile(
      configFile,
      'Host private-alias\n HostName 127.0.0.1\n Port 2222\n User reviewer\n IdentityFile "/keys/개인 private key"\n ForwardAgent yes\n RemoteCommand unsafe\n',
    );
    const resolved = await resolveComputeSshEndpoint(
      { host: "private-alias" },
      {
        configFile,
        runner: async (request) => {
          expect(request.command).toBe("/usr/bin/ssh");
          expect(request.args[0]).toBe("-G");
          const snapshot = request.args[request.args.indexOf("-F") + 1]!;
          expect(await readFile(snapshot, "utf8")).toContain("Host private-alias");
          expect((await stat(snapshot)).mode & 0o777).toBe(0o600);
          expect(request.args).toContain("PermitLocalCommand=no");
          return {
            exitCode: 0,
            stdout: "hostname 127.0.0.1\nuser reviewer\nport 2222\nidentityfile /keys/개인 private key\n",
            stderr: "",
          };
        },
      },
    );
    expect(resolved).toEqual({
      host: "127.0.0.1",
      user: "reviewer",
      port: 2222,
      identityFile: "/keys/개인 private key",
    });
    const command = buildComputeSshInvocation(configuration(resolved), "/tmp/pin");
    expect(command.args).not.toContain("unsafe");
    expect(command.args).toContain("ForwardAgent=no");
    for (const proxy of ["proxyjump gateway", "proxycommand command %h"]) {
      await expect(
        resolveComputeSshEndpoint(
          { host: "private-alias" },
          {
            configFile,
            runner: async () => ({
              exitCode: 0,
              stdout: `hostname 127.0.0.1\nuser reviewer\nport 2222\n${proxy}\n`,
              stderr: "",
            }),
          },
        ),
      ).rejects.toThrow("refusing a direct-connection fallback");
    }
    for (const directive of ['Match exec "touch /tmp/never"', "Include ~/.ssh/other", "include=other"]) {
      await writeFile(configFile, directive);
      let called = false;
      await expect(
        resolveComputeSshEndpoint(
          { host: "private-alias" },
          {
            configFile,
            runner: async () => {
              called = true;
              throw new Error("must not run");
            },
          },
        ),
      ).rejects.toThrow("Include or Match");
      expect(called).toBe(false);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function linuxProbe(os = "Linux", kernel = "6.6-microsoft-standard-WSL2") {
  return `${COMPUTE_LINUX_PROBE_MARKER}\n${os}\nx86_64\n${kernel}\nglibc 2.36\n`;
}

test("host-only Auto discovers an existing native or selected WSL executable with authenticated fixed commands", async () => {
  const { entrypoint: _entrypoint, ...hostOnly } = configuration();
  const expected = "/home/리뷰 사용자/runtime path/parang ";
  for (const execution of [
    { mode: "native-linux" },
    { mode: "wsl", distribution: "Ubuntu 工作 空間", shell: "powershell" },
  ] as const) {
    const discovered = await discoverComputeSshEntrypoint(
      { ...hostOnly, execution },
      {
        runner: async (request) => {
          expect(request.args).toContain("StrictHostKeyChecking=yes");
          expect(request.timeoutMs).toBe(30_000);
          if (execution.mode === "native-linux") {
            expect(request.args.at(-1)).toStartWith("/bin/sh -c ");
            expect(request.args.at(-1)).toContain("command -v parang");
          } else {
            const script = Buffer.from(request.args.at(-1)!.split(" ").at(-1)!, "base64").toString("utf16le");
            expect(script).toContain("Ubuntu 工作 空間");
            expect(script).toContain("command -v parang");
            expect(script).toContain("realpath -e");
            expect(script).not.toContain("--install");
          }
          return { exitCode: 0, stdout: `login noise\n${COMPUTE_ENTRYPOINT_PROBE_MARKER}\n${expected}\n`, stderr: "" };
        },
      },
    );
    expect(discovered).toBe(expected);
  }
  let called = false;
  expect(
    await discoverComputeSshEntrypoint(configuration(), {
      runner: async () => {
        called = true;
        throw new Error("must not run");
      },
    }),
  ).toBe("/opt/parang/bin/parang");
  expect(called).toBe(false);
  for (const result of [
    { exitCode: 78, stdout: "", stderr: "missing" },
    { exitCode: 0, stdout: `${COMPUTE_ENTRYPOINT_PROBE_MARKER}\nparang\n`, stderr: "" },
    { exitCode: 0, stdout: `${COMPUTE_ENTRYPOINT_PROBE_MARKER}\n/opt/parang\ntrailing noise\n`, stderr: "" },
  ])
    await expect(discoverComputeSshEntrypoint(hostOnly, { runner: async () => result })).rejects.toThrow();
});

test("fixed executable discovery resolves a real existing executable with spaces and Unicode", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang existing 空間-"));
  try {
    const entrypoint = join(directory, "parang");
    await writeFile(entrypoint, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const { entrypoint: _entrypoint, ...hostOnly } = configuration();
    const discovered = await discoverComputeSshEntrypoint(hostOnly, {
      runner: async (request) => {
        expect(request.args.at(-1)).toStartWith("/bin/sh -c ");
        const child = Bun.spawn(["/bin/sh", "-c", request.args.at(-1)!], {
          env: { PATH: `${directory}:/usr/bin:/bin` },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { stdout, stderr, exitCode };
      },
    });
    expect(discovered).toBe(await realpath(entrypoint));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux" || fish === null)("native SSH works through real fish", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-fish-"));
  try {
    const install = join(await realpath(directory), "existing 空間's \\\\ $HOME; $(touch injected)");
    await mkdir(install);
    const entrypoint = join(install, "parang");
    await writeFile(entrypoint, '#!/bin/sh\nprintf "%s\\n" "$@"\ncat\n', { mode: 0o700 });
    const config = configuration();
    const { entrypoint: _entrypoint, ...hostOnly } = config;
    const env = { PATH: `${install}:/usr/bin:/bin`, HOME: directory, LANG: "C.UTF-8" };
    const runner = async (request: CommandRequest) => {
      expect(request.command).toBe("/usr/bin/ssh");
      expect(request.args).toContain("StrictHostKeyChecking=yes");
      expect(request.args).toContain("NoHostAuthenticationForLocalhost=no");
      expect(request.args).toContain("HostKeyAlias=parang-compute-test-env");
      const pin = request.args.find((value) => value.startsWith("UserKnownHostsFile="))!;
      expect(await readFile(pin.slice('UserKnownHostsFile="'.length, -1), "utf8")).toBe(computeSshKnownHosts(config));
      const child = Bun.spawn([fish!, "--no-config", "-c", request.args.at(-1)!], {
        cwd: directory,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    };
    const landing = await probeComputeSshLanding(hostOnly, { runner });
    expect(selectComputeExecution(landing.landing)).toEqual({ mode: "native-linux" });
    const discovered = await discoverComputeSshEntrypoint(hostOnly, { runner });
    expect(discovered).toBe(entrypoint);
    const roots = {
      runtimePath: "/home/공간's \\\\ $HOME; $(touch injected)",
      workspaceRoot: '/home/작업/"workspace" & `touch injected`',
      cacheRoot: "/home/cache\\literal\\",
    };
    const invocation = buildComputeSshInvocation({ ...config, entrypoint: discovered, ...roots }, "/tmp/pin");
    expect(invocation.args.at(-1)).toStartWith("/bin/sh -c ");
    const child = Bun.spawn([fish!, "--no-config", "-c", invocation.args.at(-1)!], {
      cwd: directory,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const payload = new Uint8Array([0, 255, 10, 39, 92, 36]);
    child.stdin.write(payload);
    await child.stdin.end();
    const [output, error, exitCode] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(Buffer.from(output)).toEqual(
      Buffer.concat([
        Buffer.from(
          `review-agent\nattach\n--runtime-root\n${roots.runtimePath}\n--workspace-root\n${roots.workspaceRoot}\n--cache-root\n${roots.cacheRoot}\n`,
        ),
        payload,
      ]),
    );
    expect(await stat(join(directory, "injected")).catch(() => null)).toBeNull();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("authenticated fixed Linux probe uses strict pinned trust and tolerates shell initialization noise", async () => {
  let calls = 0;
  const { entrypoint: _entrypoint, ...hostOnly } = configuration();
  const result = await probeComputeSshLanding(hostOnly, {
    runner: async (request) => {
      calls++;
      expect(request.command).toBe("/usr/bin/ssh");
      expect(request.args).toContain("StrictHostKeyChecking=yes");
      expect(request.args.at(-1)).toStartWith("/bin/sh -c ");
      expect(request.args.at(-1)).toContain(COMPUTE_LINUX_PROBE_MARKER);
      expect(request.timeoutMs).toBe(30_000);
      expect(request.maxStdoutBytes).toBe(131_072);
      return { exitCode: 0, stdout: `Welcome to the server\n${linuxProbe()}`, stderr: "" };
    },
  });
  expect(calls).toBe(1);
  expect(result.landing.kind).toBe("linux");
  expect(selectComputeExecution(result.landing)).toEqual({ mode: "native-linux" });
});

test("Windows discovery preserves binary localized listing and verifies each distro inside Linux", async () => {
  for (const shell of ["cmd", "powershell"] as const) {
    let calls = 0;
    const result = await probeComputeSshLanding(configuration(), {
      runner: async (request) => {
        calls++;
        if (calls === 1) return { exitCode: 1, stdout: "", stderr: "printf is not recognized" };
        const script = Buffer.from(request.args.at(-1)!.split(" ").at(-1)!, "base64").toString("utf16le");
        expect(script).toContain("$s.UseShellExecute=$false");
        if (calls === 2) {
          expect(script).toContain("--list --quiet");
          expect(script).toContain("WSL_UTF8");
          const listing = Buffer.from("Ubuntu 工作 空間\r\nLegacy\r\n", "utf16le").toString("base64");
          return {
            exitCode: 0,
            stdout: `shell initialization\n${COMPUTE_WINDOWS_PROBE_MARKER}\n${JSON.stringify({ shell, listing, exitCode: 0 })}\n`,
            stderr: "",
          };
        }
        expect(script).toContain("--distribution");
        expect(script).toContain("--exec");
        expect(script).toContain("/bin/sh");
        return { exitCode: 0, stdout: calls === 3 ? linuxProbe() : linuxProbe("Linux", "4.4.0-Microsoft"), stderr: "" };
      },
    });
    expect(calls).toBe(4);
    expect(result.unavailableDistributions).toEqual([]);
    expect(selectComputeExecution(result.landing)).toEqual({ mode: "wsl", shell, distribution: "Ubuntu 工作 空間" });
  }
});

test("unknown Windows DefaultShell blocks until an explicit safe override and unavailable distributions stay visible", async () => {
  let calls = 0;
  const runner = async () => {
    calls++;
    if (calls % 3 === 1) return { exitCode: 1, stdout: "", stderr: "not Linux" };
    if (calls % 3 === 2)
      return {
        exitCode: 0,
        stdout: `${COMPUTE_WINDOWS_PROBE_MARKER}\n${JSON.stringify({ shell: "unsupported", listing: Buffer.from("Offline\n").toString("base64"), exitCode: 0 })}\n`,
        stderr: "",
      };
    return { exitCode: 1, stdout: "", stderr: "distribution could not start" };
  };
  await expect(probeComputeSshLanding(configuration(), { runner })).rejects.toThrow("DefaultShell");
  calls = 0;
  const result = await probeComputeSshLanding(configuration(), { runner, shell: "powershell" });
  expect(result.unavailableDistributions).toEqual(["Offline"]);
  expect(() => selectComputeExecution(result.landing)).toThrow("No selected");
});

test("probe never retries changed-key/transport failures with an alternate insecure command", async () => {
  for (const stderr of [
    "REMOTE HOST IDENTIFICATION HAS CHANGED",
    "Host key verification failed: private host",
    "Connection refused",
    "Permission denied",
  ]) {
    let calls = 0;
    const error = await probeComputeSshLanding(configuration(), {
      runner: async () => {
        calls++;
        return { exitCode: 255, stdout: "", stderr };
      },
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    if (stderr.startsWith("REMOTE") || stderr.startsWith("Host key")) {
      expect(error).toBeInstanceOf(ComputeSshHostKeyError);
      expect((error as Error).message).not.toContain(stderr);
    } else {
      expect(error).not.toBeInstanceOf(ComputeSshHostKeyError);
      expect((error as Error).message).toBe("Pinned SSH transport failed during environment detection");
    }
    expect(error).not.toBeInstanceOf(ComputeSshPrerequisiteError);
    expect(calls).toBe(1);
  }
  await expect(
    probeComputeSshLanding(configuration(), {
      runner: async () => ({ exitCode: 0, stdout: linuxProbe("Darwin", "24.0"), stderr: "" }),
    }),
  ).rejects.toThrow("Unsupported SSH operating system");
});

test("SSH readiness probe runs fixed probe --readiness with attach roots and returns only one hello JSON", async () => {
  const roots = { runtimePath: "/home/runtime", workspaceRoot: "/home/workspace", cacheRoot: "/home/cache" };
  const config = configuration(roots);
  const hello = helloMessage();
  let knownHostsPath = "";
  const result = await probeComputeSshAgentReadiness(config, {
    signal: new AbortController().signal,
    timeoutMs: 1234,
    runner: async (request) => {
      expect(request.command).toBe("/usr/bin/ssh");
      expect(request.args).toContain("StrictHostKeyChecking=yes");
      expect(request.args).toContain("HostKeyAlias=parang-compute-test-env");
      expect(request.timeoutMs).toBe(1234);
      expect(request.maxStdoutBytes).toBe(COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES);
      expect(request.maxStderrBytes).toBe(COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES);
      expect(request.signal).toBeInstanceOf(AbortSignal);
      const pin = request.args.find((value) => value.startsWith("UserKnownHostsFile="))!;
      knownHostsPath = pin.slice('UserKnownHostsFile="'.length, -1);
      expect(await readFile(knownHostsPath, "utf8")).toBe(computeSshKnownHosts(config));
      expect(request.args.at(-1)).toBe(
        `/bin/sh -c 'exec "$@"' parang-compute '/opt/parang/bin/parang' 'review-agent' 'probe' '--readiness' '--runtime-root' '/home/runtime' '--workspace-root' '/home/workspace' '--cache-root' '/home/cache'`,
      );
      return { exitCode: 0, stdout: `${JSON.stringify(hello)}\n`, stderr: "provider secret diagnostic" };
    },
  });
  expect(result).toEqual(hello);
  expect(knownHostsPath).not.toBe("");
  expect(await stat(knownHostsPath).catch(() => null)).toBeNull();
});

test("SSH WSL readiness probe keeps the fixed probe --readiness command and root arguments", async () => {
  const execution = { mode: "wsl", distribution: "Ubuntu 작업 공간", shell: "cmd" } as const;
  const roots = { runtimeRoot: "/home/runtime", workspaceRoot: "/home/workspace", cacheRoot: "/home/cache" };
  const config = configuration({
    execution,
    runtimePath: roots.runtimeRoot,
    workspaceRoot: roots.workspaceRoot,
    cacheRoot: roots.cacheRoot,
  });
  const hello = helloMessage();
  const result = await probeComputeSshAgentReadiness(config, {
    signal: new AbortController().signal,
    timeoutMs: 5000,
    runner: async (request) => {
      const command = request.args.at(-1)!;
      expect(command).toBe(buildWslAgentCommand(execution, config.entrypoint, roots, "probe-readiness"));
      const script = Buffer.from(command.split(" ").at(-1)!, "base64").toString("utf16le");
      expect(script).toContain(
        "review-agent probe --readiness --runtime-root /home/runtime --workspace-root /home/workspace --cache-root /home/cache",
      );
      return { exitCode: 0, stdout: JSON.stringify(hello), stderr: "" };
    },
  });
  expect(result).toEqual(hello);
});

test("readiness probe sanitizes transport, remote, malformed and oversized failures", async () => {
  const config = configuration();
  const secret = "provider secret token sk-live-12345";
  const run = (result: { exitCode: number; stdout: string; stderr: string }) =>
    probeComputeSshAgentReadiness(config, {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      runner: async () => result,
    });
  for (const stderr of [
    `Host key verification failed: ${secret}`,
    `REMOTE HOST IDENTIFICATION HAS CHANGED ${secret}`,
  ]) {
    const error = await run({ exitCode: 255, stdout: "", stderr }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ComputeSshHostKeyError);
    expect((error as Error).message).not.toContain(secret);
  }
  for (const result of [
    { exitCode: 255, stdout: "", stderr: secret },
    { exitCode: 1, stdout: "", stderr: secret },
    { exitCode: 0, stdout: secret, stderr: secret },
    { exitCode: 0, stdout: `${JSON.stringify(helloMessage())}\n${JSON.stringify(helloMessage())}\n`, stderr: secret },
    { exitCode: 0, stdout: `${JSON.stringify({ ...helloMessage(), type: "other" })}\n`, stderr: "" },
    { exitCode: 0, stdout: "[]\n", stderr: "" },
    { exitCode: 0, stdout: `${JSON.stringify(helloMessage())}x\n`, stderr: "" },
    { exitCode: 0, stdout: "x".repeat(COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES + 1), stderr: "" },
    {
      exitCode: 0,
      stdout: JSON.stringify(helloMessage()),
      stderr: "x".repeat(COMPUTE_SSH_MAX_READINESS_OUTPUT_BYTES + 1),
    },
  ]) {
    const error = await run(result).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(secret);
    expect((error as Error).message).not.toContain("xxxxx");
    expect((error as Error).message).not.toContain("provider");
  }
});

test("readiness probe enforces its timeout and external abort without exposing raw diagnostics", async () => {
  const config = configuration();
  const secret = "provider secret timeout detail";
  const timed = await probeComputeSshAgentReadiness(config, {
    signal: new AbortController().signal,
    timeoutMs: 25,
    runner: async (request) =>
      await new Promise<never>((_, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error(secret)), { once: true });
      }),
  }).catch((error: unknown) => error);
  expect((timed as Error).message).toBe("SSH readiness probe timed out");
  expect((timed as Error).message).not.toContain(secret);

  const controller = new AbortController();
  const running = probeComputeSshAgentReadiness(config, {
    signal: controller.signal,
    timeoutMs: 5000,
    runner: async (request) =>
      await new Promise<never>((_, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error(secret)), { once: true });
      }),
  }).catch((error: unknown) => error);
  controller.abort();
  const aborted = await running;
  expect((aborted as Error).message).toBe("SSH readiness probe aborted");
  expect((aborted as Error).message).not.toContain(secret);

  const preAborted = new AbortController();
  preAborted.abort();
  let calls = 0;
  const immediate = await probeComputeSshAgentReadiness(config, {
    signal: preAborted.signal,
    timeoutMs: 5000,
    runner: async () => {
      calls++;
      return { exitCode: 0, stdout: JSON.stringify(helloMessage()), stderr: "" };
    },
  }).catch((error: unknown) => error);
  expect((immediate as Error).message).toBe("SSH readiness probe aborted");
  expect(calls).toBe(0);
});

test("readiness probe validates timeout and config before invoking SSH", async () => {
  let calls = 0;
  const runner = async () => {
    calls++;
    return { exitCode: 0, stdout: JSON.stringify(helloMessage()), stderr: "" };
  };
  for (const timeoutMs of [0, -1, 1.5, NaN, 300_001]) {
    await expect(
      probeComputeSshAgentReadiness(configuration(), {
        signal: new AbortController().signal,
        timeoutMs,
        runner,
      }),
    ).rejects.toThrow("Invalid SSH readiness probe timeout");
  }
  await expect(
    probeComputeSshAgentReadiness(configuration({ entrypoint: "relative" }), {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      runner,
    }),
  ).rejects.toThrow();
  expect(calls).toBe(0);
});

async function localSession(
  script: string,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
) {
  // Replace only the executable boundary with a real local pipe process. No SSH
  // host (including localhost) is contacted, while stream/lifetime code is real.
  const child = Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => child) as typeof Bun.spawn);
  let knownHostsPath = "";
  try {
    const session = await openComputeSshSession(configuration(), options);
    const [argv] = spawn.mock.calls[0]!;
    const command = argv as readonly string[];
    const pinOption = command.find((value) => value.startsWith("UserKnownHostsFile="))!;
    knownHostsPath = pinOption.slice('UserKnownHostsFile="'.length, -1);
    expect((await stat(knownHostsPath)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(knownHostsPath))).mode & 0o777).toBe(0o700);
    expect(await readFile(knownHostsPath, "utf8")).toStartWith("parang-compute-test-env ssh-ed25519 ");
    return { session, child, knownHostsPath };
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  } finally {
    spawn.mockRestore();
  }
}

test("real stream adapter preserves binary frames and removes its private pin after attachment exit", async () => {
  const { session, knownHostsPath } = await localSession(
    "for await (const bytes of Bun.stdin.stream()) { await Bun.stdout.write(bytes); }",
  );
  try {
    const frame = new Uint8Array([0, 255, 1, ...new TextEncoder().encode("review 空間")]);
    const reader = session.stdout.getReader();
    await session.write(frame);
    const echoed = await reader.read();
    expect(echoed.value).toEqual(frame);
    reader.releaseLock();
    await expect(session.write(new Uint8Array(COMPUTE_SSH_MAX_WRITE_BYTES + 1))).rejects.toThrow("byte limit");
  } finally {
    await session.close();
  }
  expect(await stat(knownHostsPath).catch(() => null)).toBeNull();
  await expect(session.write(new Uint8Array([1]))).rejects.toThrow("closed");
});

test("real stream adapter bounds tiny queued writes and honors explicit abort without a remote cancel command", async () => {
  const controller = new AbortController();
  const { session, child } = await localSession("setInterval(() => {}, 1000)", { signal: controller.signal });
  const writes = Array.from({ length: COMPUTE_SSH_MAX_PENDING_WRITES }, () => session.write(new Uint8Array([1])));
  await expect(session.write(new Uint8Array([2]))).rejects.toThrow("write-count limit");
  await Promise.all(writes);
  await expect(session.write(new Uint8Array())).rejects.toThrow("byte limit");
  controller.abort();
  await expect(session.exited).rejects.toThrow("aborted");
  await child.exited;
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
});

test("real stream adapter bounds lifetime and stderr without interpreting disconnect as remote drain", async () => {
  const timed = await localSession("setInterval(() => {}, 1000)", { timeoutMs: 1000 });
  await expect(timed.session.exited).rejects.toThrow("maximum duration");
  await timed.child.exited;
  expect(timed.child.exitCode !== null || timed.child.signalCode !== null).toBe(true);
  expect(await stat(timed.knownHostsPath).catch(() => null)).toBeNull();
  const noisy = await localSession(
    "await Bun.stdin.stream().getReader().read(); await Bun.stderr.write(new Uint8Array(65537)); setInterval(() => {}, 1000)",
  );
  await noisy.session.write(new Uint8Array([1]));
  await expect(noisy.session.exited).rejects.toThrow("stderr exceeded");
  await noisy.child.exited;
  expect(noisy.child.exitCode !== null || noisy.child.signalCode !== null).toBe(true);
});
