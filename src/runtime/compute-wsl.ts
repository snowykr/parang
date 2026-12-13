import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { release } from "node:os";
import { posix } from "node:path";

export type ComputeExecutionMode = "auto" | "native-linux" | "wsl";
export type WindowsSshShell = "cmd" | "powershell";
export interface ComputeAgentRootOptions {
  readonly runtimeRoot?: string;
  readonly workspaceRoot?: string;
  readonly cacheRoot?: string;
}

/** Fixed named flags only; root values are never interpreted as commands. */
export function computeAgentRootArguments(roots: ComputeAgentRootOptions): string[] {
  const args: string[] = [];
  for (const [name, value] of [
    ["runtime-root", roots.runtimeRoot],
    ["workspace-root", roots.workspaceRoot],
    ["cache-root", roots.cacheRoot],
  ] as const) {
    if (value === undefined) continue;
    assertComputeLinuxPath(value);
    args.push(`--${name}`, value);
  }
  return args;
}
export interface ComputeLinuxFacts {
  readonly os: string;
  readonly architecture: string;
  readonly libc: string;
  readonly kernelRelease: string;
  /** Obtained inside Linux, not inferred from a localized Windows listing. */
  readonly wslVersion?: 1 | 2;
}
export interface ComputeWslDistribution {
  readonly name: string;
  readonly facts: ComputeLinuxFacts;
}
export type ComputeLanding =
  | { readonly kind: "linux"; readonly facts: ComputeLinuxFacts }
  | {
      readonly kind: "windows";
      readonly shell: WindowsSshShell;
      readonly distributions: readonly ComputeWslDistribution[];
    };
export type ComputeExecution =
  | { readonly mode: "native-linux" }
  | { readonly mode: "wsl"; readonly distribution: string; readonly shell: WindowsSshShell };

export function assertComputeData(value: string, name: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096 || /[\x00-\x1f\x7f]/u.test(value))
    throw new TypeError(`Invalid ${name}`);
}

export function assertComputeLinuxPath(value: string): void {
  assertComputeData(value, "Linux path");
  if (!value.startsWith("/") || value === "/" || value.split("/").some((part) => part === ".." || part === "."))
    throw new TypeError("Linux path must be absolute, non-root, and have no traversal components");
  if (["/proc", "/sys", "/dev"].some((root) => value === root || value.startsWith(`${root}/`)))
    throw new TypeError("Linux path uses a reserved filesystem");
}

export function assertComputeWslDistribution(value: string): void {
  assertComputeData(value, "WSL distribution");
  if (value.startsWith("-") || value.trim() !== value || value.length > 256)
    throw new TypeError("Invalid WSL distribution");
}

/** Listing is discovery only: the Linux-side facts must still prove WSL2. */
export function decodeWslDistributionNames(bytes: Uint8Array): readonly string[] {
  if (bytes.byteLength > 65_536) throw new RangeError("WSL listing exceeded its byte limit");
  const utf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || bytes.some((byte, index) => index % 2 === 1 && byte === 0);
  if (utf16 && bytes.byteLength % 2 !== 0) throw new TypeError("Truncated UTF-16 WSL listing");
  const text = new TextDecoder(utf16 ? "utf-16le" : "utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/u, "");
  const names = text.split(/\r?\n/u).filter((name) => name.length > 0);
  for (const name of names) assertComputeWslDistribution(name);
  if (new Set(names).size !== names.length) throw new TypeError("Duplicate WSL distributions");
  return names;
}

export function assertSupportedComputeLinux(facts: ComputeLinuxFacts): void {
  assertComputeData(facts.kernelRelease, "Linux kernel release");
  if (
    facts.os !== "linux" ||
    !["x86_64", "aarch64", "x64", "arm64"].includes(facts.architecture) ||
    facts.libc !== "glibc"
  )
    throw new Error("Compute requires Linux x86-64/ARM64 with glibc");
  const microsoft = /microsoft|wsl/iu.test(facts.kernelRelease);
  if (
    facts.wslVersion === 1 ||
    (microsoft && facts.wslVersion !== 2 && !/microsoft-standard.*wsl2/iu.test(facts.kernelRelease))
  )
    throw new Error("WSL1 or unverified WSL version is unsupported; verify WSL2 inside Linux");
}

export function selectComputeExecution(
  landing: ComputeLanding,
  requested: { readonly mode: ComputeExecutionMode; readonly distribution?: string } = { mode: "auto" },
): ComputeExecution {
  if (!["auto", "native-linux", "wsl"].includes(requested.mode)) throw new TypeError("Unknown compute execution mode");
  if (landing.kind === "linux") {
    assertSupportedComputeLinux(landing.facts);
    if (requested.distribution !== undefined || requested.mode === "wsl")
      throw new Error("SSH already lands in Linux; do not add a WSL hop or distribution override");
    return { mode: "native-linux" };
  }
  if (landing.kind !== "windows" || !["cmd", "powershell"].includes(landing.shell))
    throw new Error("Unsupported SSH landing environment");
  if (requested.mode === "native-linux") throw new Error("Windows SSH requires WSL2 execution");
  if (requested.distribution !== undefined) assertComputeWslDistribution(requested.distribution);
  const seen = new Set<string>();
  const usable = landing.distributions.filter((distribution) => {
    assertComputeWslDistribution(distribution.name);
    if (seen.has(distribution.name)) throw new Error("Ambiguous duplicate WSL distribution");
    seen.add(distribution.name);
    try {
      assertSupportedComputeLinux(distribution.facts);
      return distribution.facts.wslVersion === 2 || /microsoft-standard.*wsl2/iu.test(distribution.facts.kernelRelease);
    } catch {
      return false;
    }
  });
  const selected =
    requested.distribution === undefined ? usable : usable.filter((item) => item.name === requested.distribution);
  if (selected.length !== 1)
    throw new Error(
      selected.length > 1
        ? "Multiple usable WSL2 distributions; select one explicitly"
        : "No selected, verified WSL2 distribution is available",
    );
  return { mode: "wsl", distribution: selected[0]!.name, shell: landing.shell };
}

function windowsArgument(value: string): string {
  // wsl.exe examines the raw command line: quoting a simple --distribution
  // makes it a Linux command, and quoting Ubuntu can make the quotes part of its name.
  if (value.length > 0 && !/[\s"]/u.test(value)) return value;
  // This command line goes to ProcessStartInfo, not to a Windows shell.
  return `"${value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`;
}

function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Only this fixed bootstrap is shell text; all variable data is encoded. */
export function buildWslAgentCommand(
  execution: Extract<ComputeExecution, { mode: "wsl" }>,
  entrypoint: string,
  roots: ComputeAgentRootOptions = {},
): string {
  assertComputeWslDistribution(execution.distribution);
  assertComputeLinuxPath(entrypoint);
  if (!["cmd", "powershell"].includes(execution.shell)) throw new TypeError("Unsupported Windows SSH shell");
  return wslProcessCommand([
    "--distribution",
    execution.distribution,
    "--exec",
    entrypoint,
    "review-agent",
    "attach",
    ...computeAgentRootArguments(roots),
  ]);
}

function encodedPowershell(script: string): string {
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
}

function wslProcessCommand(args: readonly string[]): string {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$s=New-Object System.Diagnostics.ProcessStartInfo",
    "$s.FileName=[System.IO.Path]::Combine($env:SystemRoot,'System32','wsl.exe')",
    "$s.UseShellExecute=$false",
    `$s.Arguments=${powershellLiteral(args.map(windowsArgument).join(" "))}`,
    "$p=[System.Diagnostics.Process]::Start($s)",
    "$p.WaitForExit()",
    "exit $p.ExitCode",
  ].join(";");
  return encodedPowershell(script);
}

export const COMPUTE_LINUX_PROBE_MARKER = "PARANG_COMPUTE_LINUX_V1";
/** POSIX source for /bin/sh, not the SSH account shell. Fixed, read-only and stdin-independent. */
export const COMPUTE_LINUX_PROBE_COMMAND = `printf '%s\\n' '${COMPUTE_LINUX_PROBE_MARKER}'; uname -s; uname -m; uname -r; getconf GNU_LIBC_VERSION`;
export const COMPUTE_WINDOWS_PROBE_MARKER = "PARANG_COMPUTE_WINDOWS_V1";
export const COMPUTE_ENTRYPOINT_PROBE_MARKER = "PARANG_COMPUTE_ENTRYPOINT_V1";
/** POSIX source for /bin/sh: discover an existing executable without operator code or installation. */
export const COMPUTE_ENTRYPOINT_PROBE_COMMAND = `p=$(command -v parang) || exit 78; case "$p" in /*) ;; *) exit 78 ;; esac; [ -f "$p" ] && [ -x "$p" ] || exit 78; p=$(realpath -e -- "$p") || exit 78; printf '%s\\n%s\\n' '${COMPUTE_ENTRYPOINT_PROBE_MARKER}' "$p"`;

export function parseComputeEntrypointProbe(output: string): string {
  const lines = output.replaceAll("\r\n", "\n").replace(/\n$/u, "").split("\n");
  const markers = lines.flatMap((line, index) => (line === COMPUTE_ENTRYPOINT_PROBE_MARKER ? [index] : []));
  if (markers.length !== 1 || lines.length !== markers[0]! + 2)
    throw new Error("Executable discovery did not return one unambiguous existing Parang entrypoint");
  const entrypoint = lines[markers[0]! + 1]!;
  assertComputeLinuxPath(entrypoint);
  return entrypoint;
}

export function buildComputeWslEntrypointProbeCommand(distribution: string): string {
  assertComputeWslDistribution(distribution);
  return wslProcessCommand([
    "--distribution",
    distribution,
    "--exec",
    "/bin/sh",
    "-c",
    COMPUTE_ENTRYPOINT_PROBE_COMMAND,
  ]);
}

export function parseComputeLinuxProbe(output: string): ComputeLinuxFacts {
  const lines = output.replaceAll("\r", "").trimEnd().split("\n");
  const markers = lines.flatMap((line, index) => (line === COMPUTE_LINUX_PROBE_MARKER ? [index] : []));
  if (markers.length !== 1) throw new Error("Linux probe has no unambiguous response marker");
  const facts = lines.slice(markers[0]! + 1);
  if (facts.length < 3 || facts.length > 4) throw new Error("Malformed Linux runtime probe response");
  const kernelRelease = facts[2]!;
  const wslVersion = /microsoft-standard.*wsl2/iu.test(kernelRelease)
    ? 2
    : /microsoft|wsl/iu.test(kernelRelease)
      ? 1
      : undefined;
  return {
    os: facts[0]!.toLowerCase(),
    architecture: facts[1]!,
    kernelRelease,
    libc: /^glibc [0-9]+\.[0-9]+(?:\.[0-9]+)?$/u.test(facts[3] ?? "") ? "glibc" : "unsupported",
    ...(wslVersion === undefined ? {} : { wslVersion }),
  };
}

export function buildComputeWslProbeCommand(distribution: string): string {
  assertComputeWslDistribution(distribution);
  return wslProcessCommand(["--distribution", distribution, "--exec", "/bin/sh", "-c", COMPUTE_LINUX_PROBE_COMMAND]);
}

/** Captures bytes rather than asking PowerShell to decode localized/UTF-16 WSL
 * output. Names are decoded by the controller, then verified inside Linux. */
export function buildComputeWindowsDiscoveryCommand(): string {
  return encodedPowershell(
    [
      "$ErrorActionPreference='Stop'",
      "if($env:OS -ne 'Windows_NT'){exit 78}",
      "$default=(Get-ItemProperty 'HKLM:\\SOFTWARE\\OpenSSH' -ErrorAction SilentlyContinue).DefaultShell",
      "$shell='unsupported'",
      "if(!$default -or $default -match '(^|[\\\\/])cmd(\\.exe)?$'){$shell='cmd'}",
      "if($default -match '(^|[\\\\/])(powershell|pwsh)(\\.exe)?$'){$shell='powershell'}",
      "$s=New-Object System.Diagnostics.ProcessStartInfo",
      "$s.FileName=[System.IO.Path]::Combine($env:SystemRoot,'System32','wsl.exe')",
      "$s.UseShellExecute=$false",
      "$s.Arguments='--list --quiet'",
      "$s.EnvironmentVariables['WSL_UTF8']='1'",
      "$s.RedirectStandardOutput=$true",
      "$p=[System.Diagnostics.Process]::Start($s)",
      "$m=New-Object System.IO.MemoryStream",
      "$b=New-Object byte[] 4096",
      "while(($n=$p.StandardOutput.BaseStream.Read($b,0,$b.Length)) -gt 0){if($m.Length+$n -gt 65536){$p.Kill();throw 'WSL listing exceeded byte limit'};$m.Write($b,0,$n)}",
      "$p.WaitForExit()",
      `Write-Output '${COMPUTE_WINDOWS_PROBE_MARKER}'`,
      "@{shell=$shell;listing=[Convert]::ToBase64String($m.ToArray());exitCode=$p.ExitCode}|ConvertTo-Json -Compress",
    ].join(";"),
  );
}

export interface ComputeMountIdentity {
  readonly mountId: number;
  readonly device: string;
  readonly mountPoint: string;
  readonly filesystem: string;
}

function mountPath(value: string): string {
  return value.replace(/\\(040|011|012|134)/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** Resolve by the opened directory's kernel mnt_id, not a /mnt/c path heuristic. */
export function verifyResolvedComputeMount(input: {
  readonly resolvedPath: string;
  readonly mountId: number;
  readonly mountInfo: string;
}): ComputeMountIdentity {
  assertComputeLinuxPath(input.resolvedPath);
  if (!Number.isSafeInteger(input.mountId) || input.mountId <= 0) throw new TypeError("Invalid resolved mount ID");
  const entries = input.mountInfo
    .trim()
    .split("\n")
    .map((line) => {
      const [left, right, ...extra] = line.split(" - ");
      const fields = left?.split(" ") ?? [];
      const fs = right?.split(" ")[0];
      if (
        extra.length !== 0 ||
        fields.length < 6 ||
        fs === undefined ||
        !/^\d+$/u.test(fields[0]!) ||
        !/^\d+:\d+$/u.test(fields[2]!)
      )
        throw new Error("Malformed Linux mount identity");
      return {
        mountId: Number(fields[0]),
        device: fields[2]!,
        mountPoint: mountPath(fields[4]!),
        filesystem: fs,
        writable: fields[5]!.split(",").includes("rw") && !(right?.split(" ")[2] ?? "").split(",").includes("ro"),
      };
    });
  const matching = entries.filter((entry) => entry.mountId === input.mountId);
  if (matching.length !== 1) throw new Error("Resolved mount identity is missing or ambiguous");
  const { writable, ...mount } = matching[0]!;
  if (!writable) throw new Error("Compute roots require a writable filesystem mount");
  const relative = posix.relative(mount.mountPoint, input.resolvedPath);
  if (relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative))
    throw new Error("Resolved path does not belong to mount");
  // Fail closed on network/Windows filesystems and overlay aliases with unproven backing storage.
  if (!["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "zfs"].includes(mount.filesystem))
    throw new Error(`Compute roots require Linux-backed durable storage, not ${mount.filesystem}`);
  return mount;
}

async function privateComputeDirectory(path: string, create: boolean): Promise<string> {
  assertComputeLinuxPath(path);
  if (posix.normalize(path) !== path) throw new Error("Compute root must be a normalized absolute path");
  let current = "/";
  for (const component of path.slice(1).split("/")) {
    const parent = await lstat(current);
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      (parent.uid !== 0 && parent.uid !== process.getuid?.()) ||
      ((parent.mode & 0o022) !== 0 && !(parent.uid === 0 && (parent.mode & 0o1000) !== 0))
    )
      throw new Error("Compute root has an unsafe ancestor");
    current = posix.join(current, component);
    if (create)
      await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    const metadata = await lstat(current);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("Compute root must not contain symlinks");
  }
  const metadata = await lstat(path);
  if (metadata.uid !== process.getuid?.() || (metadata.mode & 0o777) !== 0o700)
    throw new Error("Compute root must be a private UID-owned mode 0700 directory");
  return path;
}

/** Create only private directories; never follow a symlink or repair unsafe permissions. */
export async function ensurePrivateComputeDirectory(path: string): Promise<string> {
  return privateComputeDirectory(path, true);
}

/** Provisioned provider state must already exist; validation never mutates it. */
export async function validateProvisionedComputeAgentDirectory(path: string): Promise<string> {
  if (process.platform !== "linux")
    throw new Error("Filesystem verification must run inside the Linux execution environment");
  return (await validateComputeLinuxRoot(await privateComputeDirectory(path, false))).resolvedPath;
}

export async function prepareComputeAgentRoots(
  input: ComputeAgentRootOptions & { readonly runtimeRoot: string },
): Promise<Required<ComputeAgentRootOptions> & { readonly temporaryRoot: string }> {
  if (process.platform !== "linux")
    throw new Error("Filesystem verification must run inside the Linux execution environment");
  const runtimeRoot = (await validateComputeLinuxRoot(await ensurePrivateComputeDirectory(input.runtimeRoot)))
    .resolvedPath;
  let workspaceRoot = input.workspaceRoot ?? posix.join(runtimeRoot, "workspaces");
  let cacheRoot = input.cacheRoot ?? posix.join(runtimeRoot, "source-cache");
  const temporaryRoot = posix.join(runtimeRoot, "tmp");
  const contains = (root: string, path: string): boolean => root === path || path.startsWith(`${root}/`);
  const overlaps = (left: string, right: string): boolean => contains(left, right) || contains(right, left);
  for (const root of [workspaceRoot, cacheRoot]) {
    if (
      contains(root, runtimeRoot) ||
      ["tmp", "transfers", "evidence", "diagnostics"].some((name) => overlaps(root, posix.join(runtimeRoot, name)))
    )
      throw new Error("Workspace/cache roots must not overlap private agent state");
  }
  if (overlaps(workspaceRoot, cacheRoot)) throw new Error("Workspace and cache roots must not overlap");
  workspaceRoot = (await validateComputeLinuxRoot(await ensurePrivateComputeDirectory(workspaceRoot))).resolvedPath;
  cacheRoot = (await validateComputeLinuxRoot(await ensurePrivateComputeDirectory(cacheRoot))).resolvedPath;
  // Journals and their SQLite companions live directly in runtimeRoot. Validate
  // each allocation directory too: a child may be a separate bind mount.
  for (const root of [
    temporaryRoot,
    posix.join(workspaceRoot, ".review-diagnostics"),
    ...["transfers", "evidence", "diagnostics"].map((name) => posix.join(runtimeRoot, name)),
  ]) {
    await validateComputeLinuxRoot(await ensurePrivateComputeDirectory(root));
  }
  return { runtimeRoot, workspaceRoot, cacheRoot, temporaryRoot };
}

const sharedWslPermits = "/mnt/wsl/parang-agent";

export function verifyWslPermitMount(
  mountId: number,
  mountInfo: string,
  pin: { inode: bigint; witness: string; dev: bigint; mountId: number },
): void {
  const mount = verifyResolvedComputeMount({ resolvedPath: sharedWslPermits, mountId, mountInfo });
  const entries = mountInfo
    .trim()
    .split("\n")
    .map((line) => line.split(" - ")[0]!.split(" "));
  const shared = (fields: string[]) => fields.slice(6).some((value) => /^shared:[1-9]\d*$/u.test(value));
  const parents = entries.filter((fields) => fields[4] === "/mnt/wsl");
  const children = entries.filter((fields) => fields[4] === sharedWslPermits);
  if (
    mount.mountPoint !== sharedWslPermits ||
    parents.length !== 1 ||
    children.length !== 1 ||
    children[0]![1] !== parents[0]![0] ||
    !shared(parents[0]!) ||
    !shared(children[0]!)
  )
    throw new Error("Direct preparation requires one shared durable WSL host mount at /mnt/wsl/parang-agent");
  // Linux dev_t packs the low 8 minor bits below the 12 low major bits.
  const major = ((pin.dev >> 8n) & 0xfffn) | ((pin.dev >> 32n) & 0xfffff000n);
  const minor = (pin.dev & 0xffn) | ((pin.dev >> 12n) & 0xffffff00n);
  if (
    pin.mountId !== mountId ||
    `${major}:${minor}` !== mount.device ||
    pin.witness.trim() !== `${mount.device} ${children[0]![3]} ${pin.inode}`
  )
    throw new Error("Preparation database does not match Windows host pin");
}

export async function hostPreparationPermitPath(): Promise<{ path: string; pin?: { dev: bigint; ino: bigint } }> {
  const wsl = /microsoft|wsl/iu.test(release()) || process.env.WSL_DISTRO_NAME !== undefined;
  const path = wsl ? sharedWslPermits : "/var/lib/parang-agent";
  const { resolvedPath, mount } = await validateComputeLinuxRoot(path);
  if (resolvedPath !== path) throw new Error("Host permit directory cannot be redirected");
  const database = posix.join(path, "preparation.sqlite");
  if (wsl) {
    // The pin is provisioned once on Windows, never by a distribution. The
    // database itself stays on durable Linux storage, not a Windows drive.
    const file = "/mnt/c/ProgramData/Parang/preparation.pin";
    if ((await realpath(file)) !== file) throw new Error("Windows host pin cannot be redirected");
    const witness = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await witness.stat();
      const info = await readFile("/proc/self/mountinfo", "utf8");
      const id = /^mnt_id:\s+(\d+)$/mu.exec(await readFile(`/proc/self/fdinfo/${witness.fd}`, "utf8"))?.[1];
      const line = info.split("\n").find((line) => line.startsWith(`${id} `));
      const drive = line?.split(" - ")[1]?.split(" ");
      if (
        !stat.isFile() ||
        stat.size > 4096 ||
        line?.split(" ")[4] !== "/mnt/c" ||
        line.split(" ")[3] !== "/" ||
        drive?.[0] !== "9p" ||
        mountPath(drive[1] ?? "") !== "C:\\"
      )
        throw new Error("Expected the Windows host pin on the system drive");
      const handle = await open(database, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const db = await handle.stat({ bigint: true });
        const fdInfo = await readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8");
        const mountId = Number(/^mnt_id:\s+(\d+)$/mu.exec(fdInfo)?.[1]);
        if (!db.isFile() || db.nlink !== 1n) throw new Error("Invalid Windows host permit database");
        verifyWslPermitMount(mount.mountId, info, {
          mountId,
          dev: db.dev,
          inode: db.ino,
          witness: await witness.readFile("utf8"),
        });
        return { path: database, pin: { dev: db.dev, ino: db.ino } };
      } finally {
        await handle.close();
      }
    } finally {
      await witness.close();
    }
  }
  return { path: database };
}

export async function validateComputeLinuxRoot(
  path: string,
): Promise<{ readonly resolvedPath: string; readonly mount: ComputeMountIdentity }> {
  if (process.platform !== "linux")
    throw new Error("Filesystem verification must run inside the Linux execution environment");
  assertComputeLinuxPath(path);
  const resolvedPath = await realpath(path);
  assertComputeLinuxPath(resolvedPath);
  const directory = await open(resolvedPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const openedPath = await realpath(`/proc/self/fd/${directory.fd}`);
    if (openedPath !== resolvedPath) throw new Error("Compute root changed during validation");
    const metadata = await directory.stat();
    if (!metadata.isDirectory() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o777) !== 0o700)
      throw new Error("Compute root must be a private UID-owned mode 0700 directory");
    const [fdInfo, mountInfo] = await Promise.all([
      readFile(`/proc/self/fdinfo/${directory.fd}`, "utf8"),
      readFile("/proc/self/mountinfo", "utf8"),
    ]);
    const match = /^mnt_id:\s+(\d+)$/mu.exec(fdInfo);
    if (match === null) throw new Error("Kernel did not provide the resolved filesystem mount identity");
    return {
      resolvedPath: openedPath,
      mount: verifyResolvedComputeMount({ resolvedPath: openedPath, mountId: Number(match[1]), mountInfo }),
    };
  } finally {
    await directory.close();
  }
}
