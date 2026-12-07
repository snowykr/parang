import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertComputeLinuxPath,
  buildComputeWindowsDiscoveryCommand,
  buildComputeWslProbeCommand,
  buildWslAgentCommand,
  COMPUTE_LINUX_PROBE_COMMAND,
  COMPUTE_LINUX_PROBE_MARKER,
  type ComputeLanding,
  type ComputeLinuxFacts,
  decodeWslDistributionNames,
  parseComputeLinuxProbe,
  selectComputeExecution,
  validateComputeLinuxRoot,
  verifyResolvedComputeMount,
} from "../src/runtime/compute-wsl.js";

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
      const command = buildWslAgentCommand({ mode: "wsl", shell, distribution }, entrypoint);
      const bootstrap = bootstrapArguments(command);
      expect(bootstrap.arguments).toEqual([
        "--distribution",
        distribution,
        "--exec",
        entrypoint,
        "review-agent",
        "attach",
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
  if (process.platform !== "linux")
    await expect(validateComputeLinuxRoot("/home/operator")).rejects.toThrow("inside the Linux");
  else await expect(validateComputeLinuxRoot("/proc/self")).rejects.toThrow("reserved");
});
