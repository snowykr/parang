import { expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseReviewAgentArguments, verifyReviewAgentRootManifest } from "../src/cli/review-agent.js";
import {
  assertComputeLinuxPath,
  buildComputeWindowsDiscoveryCommand,
  buildComputeWslEntrypointProbeCommand,
  buildComputeWslProbeCommand,
  buildWslAgentCommand,
  COMPUTE_ENTRYPOINT_PROBE_COMMAND,
  COMPUTE_LINUX_PROBE_COMMAND,
  COMPUTE_LINUX_PROBE_MARKER,
  type ComputeLanding,
  type ComputeLinuxFacts,
  decodeWslDistributionNames,
  ensurePrivateComputeDirectory,
  parseComputeLinuxProbe,
  prepareComputeAgentRoots,
  selectComputeExecution,
  validateComputeLinuxRoot,
  validateProvisionedComputeAgentDirectory,
  verifyResolvedComputeMount,
  verifyWslPermitMount,
} from "../src/runtime/compute-wsl.js";
import { startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

const linux: ComputeLinuxFacts = { os: "linux", architecture: "x86_64", libc: "glibc", kernelRelease: "6.8.0" };
const wsl2: ComputeLinuxFacts = { ...linux, kernelRelease: "6.6.87.2-microsoft-standard-WSL2", wslVersion: 2 };
const windows: ComputeLanding = {
  kind: "windows",
  shell: "cmd",
  distributions: [{ name: "Ubuntu 작업 공간", facts: wsl2 }],
};

test("Auto supports direct Linux and already-in-WSL2 SSH without another WSL hop", () => {
  expect(selectComputeExecution({ kind: "linux", facts: linux })).toEqual({ mode: "native-linux" });
  expect(selectComputeExecution({ kind: "linux", facts: wsl2 })).toEqual({ mode: "native-linux" });
  expect(selectComputeExecution({ kind: "linux", facts: wsl2 }, { mode: "native-linux" })).toEqual({
    mode: "native-linux",
  });
  expect(() => selectComputeExecution({ kind: "linux", facts: wsl2 }, { mode: "wsl", distribution: "Ubuntu" })).toThrow(
    "already lands in Linux",
  );
  expect(() =>
    selectComputeExecution({ kind: "linux", facts: linux }, { mode: "auto", distribution: "Ubuntu" }),
  ).toThrow("already lands in Linux");
});

test("unsupported operating systems, architectures, musl and WSL1 fail closed", () => {
  for (const facts of [
    { ...linux, os: "darwin" },
    { ...linux, os: "freebsd" },
    { ...linux, os: "windows" },
    { ...linux, architecture: "i686" },
    { ...linux, architecture: "riscv64" },
    { ...linux, libc: "musl" },
    { ...linux, kernelRelease: "4.4.0-19041-Microsoft", wslVersion: 1 as const },
    { ...linux, kernelRelease: "4.4.0-Microsoft" },
    { ...linux, kernelRelease: "5.15-microsoft-standard" },
  ])
    expect(() => selectComputeExecution({ kind: "linux", facts })).toThrow();
  expect(selectComputeExecution({ kind: "linux", facts: { ...linux, architecture: "aarch64" } })).toEqual({
    mode: "native-linux",
  });
});

test("Windows Auto chooses only an unambiguous Linux-verified WSL2 distribution, with explicit override", () => {
  expect(selectComputeExecution(windows)).toEqual({ mode: "wsl", shell: "cmd", distribution: "Ubuntu 작업 공간" });
  expect(selectComputeExecution({ ...windows, shell: "powershell" })).toEqual({
    mode: "wsl",
    shell: "powershell",
    distribution: "Ubuntu 작업 공간",
  });
  expect(() => selectComputeExecution(windows, { mode: "native-linux" })).toThrow("requires WSL2");
  const multiple: ComputeLanding = {
    kind: "windows",
    shell: "powershell",
    distributions: [
      { name: "Ubuntu 작업 공간", facts: wsl2 },
      { name: "Debian", facts: wsl2 },
      { name: "Old", facts: { ...wsl2, wslVersion: 1 } },
      { name: "Alpine", facts: { ...wsl2, libc: "musl" } },
    ],
  };
  expect(() => selectComputeExecution(multiple)).toThrow("Multiple usable");
  expect(selectComputeExecution(multiple, { mode: "wsl", distribution: "Debian" })).toEqual({
    mode: "wsl",
    shell: "powershell",
    distribution: "Debian",
  });
  for (const distribution of ["Old", "Alpine", "Missing"]) {
    expect(() => selectComputeExecution(multiple, { mode: "wsl", distribution })).toThrow("No selected");
  }
  expect(() => selectComputeExecution({ kind: "windows", shell: "cmd", distributions: [] })).toThrow("No selected");
  expect(() =>
    selectComputeExecution({ kind: "windows", shell: "cmd", distributions: [{ name: "native", facts: linux }] }),
  ).toThrow("No selected");
  expect(() =>
    selectComputeExecution({
      kind: "windows",
      shell: "cmd",
      distributions: [
        { name: "same", facts: wsl2 },
        { name: "same", facts: wsl2 },
      ],
    }),
  ).toThrow("duplicate");
});

test("WSL listing decoding handles UTF-8, UTF-16LE, BOM, NUL bytes, spaces and Unicode without localized version guesses", () => {
  const listing = "Ubuntu 작업 공간\r\nDebian 中文\r\n";
  const expected = ["Ubuntu 작업 공간", "Debian 中文"];
  expect(decodeWslDistributionNames(new TextEncoder().encode(listing))).toEqual(expected);
  expect(decodeWslDistributionNames(Buffer.from(listing, "utf16le"))).toEqual(expected);
  expect(
    decodeWslDistributionNames(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(listing, "utf16le")])),
  ).toEqual(expected);
  expect(decodeWslDistributionNames(new Uint8Array())).toEqual([]);
  // A localized verbose listing is not trusted as WSL2 verification; callers
  // request --list --quiet and supply Linux-side kernel/runtime facts separately.
  expect(() => decodeWslDistributionNames(Buffer.from("Ubuntu\nUbuntu\n"))).toThrow("Duplicate");
  expect(() => decodeWslDistributionNames(Buffer.from([0xff, 0xfe, 0x41]))).toThrow("Truncated");
  expect(() => decodeWslDistributionNames(Buffer.alloc(65_537))).toThrow("byte limit");
  expect(() => decodeWslDistributionNames(new TextEncoder().encode("-distribution\n"))).toThrow("distribution");
});

function parseWindowsArguments(commandLine: string): string[] {
  // Independent CRT argument decoder to check the bootstrap's final process
  // arguments, not merely snapshots of one quoting implementation.
  const args: string[] = [];
  let index = 0;
  while (index < commandLine.length) {
    while (commandLine[index] === " ") index++;
    if (index === commandLine.length) break;
    let argument = "";
    let quoted = false;
    while (index < commandLine.length && (quoted || commandLine[index] !== " ")) {
      let slashes = 0;
      while (commandLine[index] === "\\") {
        slashes++;
        index++;
      }
      if (commandLine[index] === '"') {
        argument += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) argument += '"';
        else quoted = !quoted;
        index++;
      } else {
        argument += "\\".repeat(slashes);
        if (index < commandLine.length && (quoted || commandLine[index] !== " ")) argument += commandLine[index++]!;
      }
    }
    if (quoted) throw new Error("unclosed Windows argument");
    args.push(argument);
  }
  return args;
}

function bootstrapArguments(command: string): { script: string; arguments: string[] } {
  expect(command).toMatch(/^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/u);
  const script = Buffer.from(command.split(" ").at(-1)!, "base64").toString("utf16le");
  const match = /\$s\.Arguments='((?:[^']|'')*)';\$p=/u.exec(script);
  expect(match).not.toBeNull();
  return { script, arguments: parseWindowsArguments(match![1]!.replaceAll("''", "'")) };
}

test("both Windows DefaultShell variants encode fixed bootstrap tokens while preserving arbitrary valid path/name data", () => {
  for (const shell of ["cmd", "powershell"] as const) {
    for (const [distribution, entrypoint] of [
      ["Ubuntu 中文 공간", "/home/검토 사용자/runtime path/parang"],
      ["Ubuntu & echo pwned", "/home/operator/$HOME; echo pwned/parang"],
      ["distro's $(Write-Host evil)", "/home/operator/quote\" and apostrophe' agent"],
      ['literal "quoted" \\ name', "/home/backslash\\agent"],
    ] as const) {
      const roots = {
        runtimeRoot: "/home/런타임's $HOME; & literal",
        workspaceRoot: '/home/작업/"space name"',
        cacheRoot: "/home/cache\\literal",
      };
      const command = buildWslAgentCommand({ mode: "wsl", shell, distribution }, entrypoint, roots);
      const bootstrap = bootstrapArguments(command);
      expect(bootstrap.arguments).toEqual([
        "--distribution",
        distribution,
        "--exec",
        entrypoint,
        "review-agent",
        "attach",
        "--runtime-root",
        roots.runtimeRoot,
        "--workspace-root",
        roots.workspaceRoot,
        "--cache-root",
        roots.cacheRoot,
      ]);
      expect(bootstrap.script).toContain("$s.UseShellExecute=$false");
      expect(bootstrap.script).toContain("System.Diagnostics.ProcessStartInfo");
      expect(bootstrap.script).not.toContain("Invoke-Expression");
      expect(bootstrap.script).not.toContain("Start-Process");
      expect(command).not.toContain(distribution);
    }
  }
});

test("read-only WSL probe has fixed commands and the same tested Windows argument encoding", () => {
  expect(bootstrapArguments(buildComputeWslProbeCommand("Ubuntu")).script).toContain(
    "$s.Arguments='--distribution Ubuntu --exec /bin/sh -c ",
  );
  const distribution = "Ubuntu 中文 ' & literal";
  const probe = bootstrapArguments(buildComputeWslProbeCommand(distribution));
  expect(probe.arguments).toEqual([
    "--distribution",
    distribution,
    "--exec",
    "/bin/sh",
    "-c",
    COMPUTE_LINUX_PROBE_COMMAND,
  ]);
  expect(bootstrapArguments(buildComputeWslEntrypointProbeCommand(distribution)).arguments).toEqual([
    "--distribution",
    distribution,
    "--exec",
    "/bin/sh",
    "-c",
    COMPUTE_ENTRYPOINT_PROBE_COMMAND,
  ]);
  expect(COMPUTE_LINUX_PROBE_COMMAND).toContain("uname -s; uname -m; uname -r; getconf GNU_LIBC_VERSION");
  const discovery = buildComputeWindowsDiscoveryCommand();
  expect(discovery).toMatch(/-EncodedCommand [A-Za-z0-9+/=]+$/u);
  const script = Buffer.from(discovery.split(" ").at(-1)!, "base64").toString("utf16le");
  expect(script).toContain("HKLM:\\SOFTWARE\\OpenSSH");
  expect(script).toContain("--list --quiet");
  expect(script).toContain("WSL_UTF8");
  expect(script).toContain("65536");
  expect(script).not.toContain("--install");
});

test("Linux runtime probe parsing rejects ambiguous/noisy facts and proves WSL2 from Linux kernel evidence", () => {
  const output = `${COMPUTE_LINUX_PROBE_MARKER}\nLinux\naarch64\n6.6-microsoft-standard-WSL2\nglibc 2.36\n`;
  expect(parseComputeLinuxProbe(`login noise\n${output}`)).toEqual({
    os: "linux",
    architecture: "aarch64",
    kernelRelease: "6.6-microsoft-standard-WSL2",
    libc: "glibc",
    wslVersion: 2,
  });
  expect(parseComputeLinuxProbe(output.replaceAll("\n", "\r\n")).wslVersion).toBe(2);
  expect(parseComputeLinuxProbe(output.replace("glibc 2.36", "musl 1.2")).libc).toBe("unsupported");
  expect(() => parseComputeLinuxProbe(`${output}trailing shell noise\n`)).toThrow("Malformed");
  expect(() => parseComputeLinuxProbe(`${output}${output}`)).toThrow("unambiguous");
  expect(() => parseComputeLinuxProbe("Linux\nx86_64\n")).toThrow("marker");
});

test("WSL arguments reject option injection, controls and unsafe root traversal rather than falling back to a shell", () => {
  for (const distribution of ["-d", " Ubuntu", "Ubuntu\nother", "Ubuntu\0other", ""]) {
    expect(() => buildWslAgentCommand({ mode: "wsl", shell: "cmd", distribution }, "/opt/parang")).toThrow();
  }
  for (const path of ["parang", "/", "/home/../parang", "/home/./parang", "/home/parang\0", "/dev/shm/parang"]) {
    expect(() => assertComputeLinuxPath(path)).toThrow();
  }
});

test("independent shared-looking WSL trees cannot redeem one Windows host pin", () => {
  const parent = "12 10 0:55 / /mnt/wsl rw shared:2 - tmpfs tmpfs rw";
  const child = "13 12 8:9 /var/lib/parang-agent /mnt/wsl/parang-agent rw shared:3 - ext4 /dev/sdb rw";
  const views = `${parent}\n${child}`;
  const pin = { dev: 0x809n, mountId: 13, inode: 123n, witness: "8:9 /var/lib/parang-agent 123\n" };
  expect(() => verifyWslPermitMount(13, views, pin)).not.toThrow();
  expect(() => verifyWslPermitMount(13, views, { ...pin, dev: 0x80an })).toThrow("host pin");
  expect(() => verifyWslPermitMount(13, views, { ...pin, mountId: 14 })).toThrow("host pin");
  const other = views
    .replace("0:55", "0:88")
    .replace("shared:2", "shared:21")
    .replace("shared:3", "shared:31")
    .replace("8:9 /var/lib/parang-agent", "8:10 /another-permits")
    .replace("/dev/sdb", "/dev/sdc");
  expect(() => verifyWslPermitMount(13, other, pin)).toThrow("host pin");
  expect(() => verifyWslPermitMount(13, views, { ...pin, inode: 124n })).toThrow("host pin");
});

test("WSL host permits require a shared durable mount, never distribution-local roots", () => {
  const parent = "12 10 0:55 / /mnt/wsl rw shared:2 - tmpfs tmpfs rw";
  const shared = "13 12 8:9 /var/lib/parang-agent /mnt/wsl/parang-agent rw shared:3 - ext4 /dev/sdb rw";
  const pin = { dev: 0x809n, mountId: 13, inode: 123n, witness: "8:9 /var/lib/parang-agent 123" };
  for (const device of ["8:1", "8:2"]) {
    const local = `10 1 ${device} / / rw - ext4 /dev/sda rw\n${parent}`;
    expect(() => verifyWslPermitMount(10, local, pin)).toThrow("shared durable");
    expect(() => verifyWslPermitMount(12, local, pin)).toThrow("durable storage");
    const mounted = `${local}\n${shared}`;
    expect(() => verifyWslPermitMount(13, mounted, pin)).not.toThrow();
    for (const invalid of [
      mounted.replace(" shared:2", ""),
      mounted.replace(" shared:3", ""),
      mounted.replace("13 12", "13 10"),
      mounted.replace("ext4 /dev/sdb", "9p C:"),
    ])
      expect(() => verifyWslPermitMount(13, invalid, pin)).toThrow();
  }
});

const mountInfo = [
  "10 1 8:1 / / rw,relatime - ext4 /dev/sda rw",
  "11 10 0:55 / /mnt/c rw,relatime - 9p C: rw",
  "12 10 0:55 / /home/operator/innocent rw,relatime - 9p C: rw",
  "13 10 0:56 / /home/operator/shared rw - drvfs D: rw",
  "14 10 0:57 / /data/cifs rw - cifs //host/share rw",
  "15 10 8:2 / /data/space\\040mount rw - xfs /dev/sdb rw",
  "16 10 0:58 / /data/overlay rw - overlay overlay rw",
].join("\n");

test("resolved kernel mount ID rejects Windows filesystems and symlink/bind aliases outside /mnt/c", () => {
  expect(verifyResolvedComputeMount({ resolvedPath: "/home/operator/cache", mountId: 10, mountInfo })).toEqual({
    mountId: 10,
    device: "8:1",
    mountPoint: "/",
    filesystem: "ext4",
  });
  expect(
    verifyResolvedComputeMount({ resolvedPath: "/data/space mount/cache", mountId: 15, mountInfo }).filesystem,
  ).toBe("xfs");
  for (const [mountId, resolvedPath, type] of [
    [11, "/mnt/c/cache", "9p"],
    [12, "/home/operator/innocent/cache", "9p"],
    [13, "/home/operator/shared/cache", "drvfs"],
    [14, "/data/cifs/cache", "cifs"],
    [16, "/data/overlay/cache", "overlay"],
  ] as const)
    expect(() => verifyResolvedComputeMount({ resolvedPath, mountId, mountInfo })).toThrow(type);
  expect(() => verifyResolvedComputeMount({ resolvedPath: "/home/cache", mountId: 999, mountInfo })).toThrow("missing");
  expect(() => verifyResolvedComputeMount({ resolvedPath: "/home/cache", mountId: 15, mountInfo })).toThrow(
    "does not belong",
  );
  expect(() =>
    verifyResolvedComputeMount({
      resolvedPath: "/home/cache",
      mountId: 10,
      mountInfo: `${mountInfo}\n10 1 8:1 / / rw - ext4 /dev/sda rw`,
    }),
  ).toThrow("ambiguous");
});

test("NTFS and unrecognized mount identity cannot authorize a compute root", () => {
  for (const filesystem of ["ntfs", "ntfs3", "fuseblk", "tmpfs", "nfs", "unknown"]) {
    expect(() =>
      verifyResolvedComputeMount({
        resolvedPath: "/home/cache",
        mountId: 10,
        mountInfo: `10 1 8:1 / / rw - ${filesystem} source rw`,
      }),
    ).toThrow(filesystem);
  }
  expect(() =>
    verifyResolvedComputeMount({ resolvedPath: "/home/cache", mountId: 10, mountInfo: "malformed" }),
  ).toThrow("Malformed");
  for (const info of ["10 1 8:1 / / ro - ext4 /dev/sda rw", "10 1 8:1 / / rw - ext4 /dev/sda ro"])
    expect(() => verifyResolvedComputeMount({ resolvedPath: "/home/cache", mountId: 10, mountInfo: info })).toThrow(
      "writable",
    );
});

test.skipIf(process.platform !== "linux")(
  "filesystem validation resolves symlinks before applying root policy",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "parang-compute-root-"));
    try {
      const alias = join(directory, "innocent Linux directory");
      await symlink("/proc", alias);
      await expect(validateComputeLinuxRoot(alias)).rejects.toThrow("reserved filesystem");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("filesystem verification must execute inside Linux, and refuses special roots before opening them", async () => {
  if (process.platform !== "linux") {
    await expect(validateComputeLinuxRoot("/home/operator")).rejects.toThrow("inside the Linux");
    await expect(prepareComputeAgentRoots({ runtimeRoot: "/home/operator" })).rejects.toThrow("inside the Linux");
  } else await expect(validateComputeLinuxRoot("/proc/self")).rejects.toThrow("reserved");
});

test("agent accepts only unique fixed root flags and preserves path data", () => {
  const roots = {
    runtimeRoot: "/home/런타임 space",
    workspaceRoot: "/home/작업's $HOME",
    cacheRoot: '/home/cache"literal',
  };
  expect(
    parseReviewAgentArguments([
      "attach",
      "--workspace-root",
      roots.workspaceRoot,
      "--runtime-root",
      roots.runtimeRoot,
      "--cache-root",
      roots.cacheRoot,
    ]),
  ).toEqual({ command: "attach", ...roots });
  for (const args of [
    ["attach", "--command", "/bin/sh"],
    ["attach", "--runtime-root"],
    ["attach", "--cache-root", "/cache", "--cache-root", "/other"],
    ["attach", "--workspace-root", "/proc/data"],
    ["attach", "--workspace-root", "--cache-root"],
    ["exec", "/bin/sh"],
  ])
    expect(() => parseReviewAgentArguments(args)).toThrow();
});

test("all private allocation directories reject symlinks, public modes and unsafe ancestors", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "parang-private-roots-")));
  try {
    const nested = join(root, "검토 space", "private root");
    expect(await ensurePrivateComputeDirectory(nested)).toBe(nested);
    expect((await stat(nested)).mode & 0o777).toBe(0o700);
    await chmod(nested, 0o755);
    await expect(ensurePrivateComputeDirectory(nested)).rejects.toThrow("private");
    const alias = join(root, "alias");
    await symlink(join(root, "검토 space"), alias);
    await expect(ensurePrivateComputeDirectory(join(alias, "nested"))).rejects.toThrow("symlinks");
    const publicParent = join(root, "public");
    await mkdir(publicParent, { mode: 0o777 });
    await chmod(publicParent, 0o777);
    await expect(ensurePrivateComputeDirectory(join(publicParent, "private"))).rejects.toThrow("unsafe ancestor");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("terminal handoff allocates only inside explicit private agent scratch and cleans up", async () => {
  const temporaryRoot = await realpath(await mkdtemp("/tmp/pr-handoff-"));
  try {
    const handoff = await startReviewTerminalHandoff(
      () => {},
      () => {},
      temporaryRoot,
    );
    expect(dirname(handoff.directory)).toBe(temporaryRoot);
    expect((await stat(handoff.path)).isSocket()).toBe(true);
    await handoff.close();
    await expect(stat(handoff.directory)).rejects.toThrow();
    await chmod(temporaryRoot, 0o755);
    await expect(
      startReviewTerminalHandoff(
        () => {},
        () => {},
        temporaryRoot,
      ),
    ).rejects.toThrow("private");
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("an attached resident cannot silently retain different workspace/cache roots", async () => {
  const runtimeRoot = await realpath(await mkdtemp(join(tmpdir(), "parang-root-manifest-")));
  try {
    const roots = {
      runtimeRoot,
      workspaceRoot: "/home/work space",
      cacheRoot: "/home/캐시",
      agentDir: "/home/provisioned provider",
    };
    const path = join(runtimeRoot, "roots.json");
    await writeFile(path, JSON.stringify(roots), { mode: 0o600 });
    await verifyReviewAgentRootManifest(roots);
    for (const field of ["workspaceRoot", "cacheRoot", "agentDir"] as const)
      await expect(verifyReviewAgentRootManifest({ ...roots, [field]: "/home/changed" })).rejects.toThrow("differ");
    await chmod(path, 0o644);
    await expect(verifyReviewAgentRootManifest(roots)).rejects.toThrow("Unsafe");
    await rm(path);
    await writeFile(join(runtimeRoot, "target"), JSON.stringify(roots), { mode: 0o600 });
    await symlink(join(runtimeRoot, "target"), path);
    await expect(verifyReviewAgentRootManifest(roots)).rejects.toThrow();
  } finally {
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("Windows-backed provider mount policy rejects journal allocation without touching provisioned state", async () => {
  const provider = await realpath(await mkdtemp(join(tmpdir(), "parang-provider-policy-")));
  try {
    const before = await stat(provider);
    for (const filesystem of ["9p", "drvfs", "ntfs3", "fuseblk"])
      expect(() =>
        verifyResolvedComputeMount({
          resolvedPath: provider,
          mountId: 42,
          mountInfo: `42 1 0:99 / / rw - ${filesystem} source rw`,
        }),
      ).toThrow(filesystem);
    expect(await readdir(provider)).toEqual([]);
    expect((await stat(provider)).mode).toBe(before.mode);
  } finally {
    await rm(provider, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "provisioned provider validation is read-only and rejects unsafe permissions and symlinks before journals open",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "parang-provisioned-root-")));
    try {
      const provider = join(root, "provider 작업");
      await mkdir(provider, { mode: 0o700 });
      await chmod(provider, 0o755);
      await expect(validateProvisionedComputeAgentDirectory(provider)).rejects.toThrow("private");
      expect((await stat(provider)).mode & 0o777).toBe(0o755);
      expect(await readdir(provider)).toEqual([]);
      await chmod(provider, 0o700);
      const alias = join(root, "alias");
      await symlink(provider, alias);
      await expect(validateProvisionedComputeAgentDirectory(alias)).rejects.toThrow("symlinks");
      expect((await lstat(alias)).isSymbolicLink()).toBe(true);
      expect(await readdir(provider)).toEqual([]);
      const absent = join(root, "absent");
      await expect(validateProvisionedComputeAgentDirectory(absent)).rejects.toThrow();
      await expect(lstat(absent)).rejects.toThrow();
      try {
        expect(await validateProvisionedComputeAgentDirectory(provider)).toBe(provider);
      } catch (error) {
        // A local container mount may itself be intentionally unsupported.
        expect(String(error)).toContain("Linux-backed durable storage");
      }
      expect((await stat(provider)).mode & 0o777).toBe(0o700);
      expect(await readdir(provider)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "actual kernel mount validation covers defaults, overrides, and nested temporary roots",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "parang-actual-mount-")));
    try {
      // Container overlay/tmpfs storage is intentionally unsupported too.
      try {
        await validateComputeLinuxRoot(root);
      } catch (error) {
        expect(String(error)).toContain("Linux-backed durable storage");
        await expect(prepareComputeAgentRoots({ runtimeRoot: root })).rejects.toThrow("Linux-backed durable storage");
        return;
      }
      for (const fields of [
        { workspaceRoot: root },
        { cacheRoot: join(root, "tmp") },
        { workspaceRoot: join(root, "shared"), cacheRoot: join(root, "shared", "nested") },
      ])
        await expect(prepareComputeAgentRoots({ runtimeRoot: root, ...fields })).rejects.toThrow("overlap");
      const defaults = await prepareComputeAgentRoots({ runtimeRoot: root });
      for (const path of [
        defaults.workspaceRoot,
        defaults.cacheRoot,
        defaults.temporaryRoot,
        join(defaults.workspaceRoot, ".review-diagnostics"),
        join(root, "transfers"),
        join(root, "evidence"),
        join(root, "diagnostics"),
      ]) {
        expect((await validateComputeLinuxRoot(path)).resolvedPath).toBe(path);
        expect((await stat(path)).mode & 0o777).toBe(0o700);
      }
      const overrides = {
        runtimeRoot: root,
        workspaceRoot: join(root, "workspace 작업"),
        cacheRoot: join(root, "cache space"),
      };
      expect(await prepareComputeAgentRoots(overrides)).toEqual({ ...overrides, temporaryRoot: join(root, "tmp") });
      for (const path of [
        overrides.workspaceRoot,
        overrides.cacheRoot,
        defaults.temporaryRoot,
        join(overrides.workspaceRoot, ".review-diagnostics"),
        join(root, "transfers"),
      ]) {
        await chmod(path, 0o755);
        await expect(prepareComputeAgentRoots(overrides)).rejects.toThrow("private");
        await chmod(path, 0o700);
      }
      await rm(defaults.temporaryRoot, { recursive: true });
      await symlink("/dev/shm", defaults.temporaryRoot);
      await expect(prepareComputeAgentRoots(overrides)).rejects.toThrow("symlinks");
      expect(await readFile("/proc/self/mountinfo", "utf8")).toContain(" - ");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
