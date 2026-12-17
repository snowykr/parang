#!/usr/bin/env bun
/**
 * Source-preparation benchmark (#382).
 *
 * Replays deterministic synthetic workloads against local fixture remotes through
 * the real preparation modules: the Local controller checkout
 * (`createControllerWorktree`), controller evidence for SSH dispatch
 * (`prepareRemoteReviewEvidence`) and the SSH resident direct source
 * (`prepareDirectComputeSource` + `fetchReviewSource`). No external repository,
 * network endpoint, GitHub API or model is used: Git URLs are rewritten to local
 * bare repositories (a `.invalid` host otherwise), and PR metadata is answered
 * from the fixture. Cold and warm caches are measured separately per run.
 *
 * Usage: bun scripts/benchmark-source.ts [--profile quick|full] [--out report.json] [--help]
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { CommandRequest, CommandRunner, GitHubUserCredential } from "../src/github-user/types.js";
import { materializeVerifiedReviewCheckout } from "../src/runtime/agent-review-execution.js";
import { prepareDirectComputeSource } from "../src/runtime/compute-source-cache.js";
import { CONTROLLER_EVIDENCE_SLOTS, ControllerEvidenceSlots } from "../src/runtime/controller-evidence.js";
import {
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
  createControllerWorktree,
  readControllerWorktreeMarker,
} from "../src/runtime/gjc-controller-worktree.js";
import { bunCommandRunner } from "../src/runtime/production-command.js";
import { prepareRemoteReviewEvidence } from "../src/runtime/remote-review-compute.js";
import {
  type ControllerSourcePreparationStage,
  evictInactiveRepositoryCaches,
  releaseRepositoryEvidence,
  repositoryCacheDirectoryName,
} from "../src/runtime/repository-object-cache.js";
import {
  agentWorktreeMarker,
  DIRECT_HOST_PREPARATIONS,
  DIRECT_REPOSITORY_PREPARATIONS,
} from "../src/runtime/review-agent-protocol.js";
import { reviewObjectGitCommand } from "../src/runtime/review-object-transfer.js";
import { fetchReviewSource } from "../src/runtime/review-source-fetch.js";
import type { ReviewSourceIdentity } from "../src/runtime/review-source-identity.js";
import {
  createSourceObservationCollector,
  objectStoreFootprint,
  type SourceObservation,
  type SourceObservationCollector,
  type SourceObservationSnapshot,
  type SourcePhase,
  type SourceRole,
} from "../src/runtime/source-observations.js";
import { parangRevision, parangVersion } from "../src/version.js";
import {
  AdjustableGate,
  acceptanceFailures,
  advanceCapacity,
  type BenchmarkProfile,
  buildSuite,
  type CapacityStep,
  type CommandBreakdown,
  type CommandLimitProfile,
  capacityPlan,
  classifyGitArgs,
  commandLimitProfile,
  commitMark,
  compareRepeats,
  emptyCommandBreakdown,
  fastImportStream,
  gitSubcommand,
  type HeldCleanupOutcome,
  type HeldCleanupSummary,
  type HeldIntegrityReason,
  type HeldIntegritySummary,
  type HeldVerdict,
  type JobFootprint,
  type JobPlan,
  type JobResult,
  type PhaseSummary,
  PreparationPermits,
  parseLaneSchedule,
  type RepeatSample,
  type RepositoryPlan,
  summarizeHeldCleanup,
  summarizeHeldIntegrity,
  summarizePhase,
  WORKLOAD_PATTERNS,
  WORKLOAD_SETS,
  type Workload,
  type WorkloadPattern,
  type WorkloadSet,
} from "./source-workloads.js";

// ---------------------------------------------------------------------------
// Options

const ROLES = ["local", "controller_evidence", "ssh_resident"] as const satisfies readonly SourceRole[];
/** Never resolves: a rewrite that misses a URL fails instead of reaching the network. */
const BENCH_HOST = "bench.invalid";
const MiB = 1_048_576;

interface Options {
  readonly profile: BenchmarkProfile;
  readonly seed: number;
  readonly holdoutSeed: number;
  readonly sets: readonly WorkloadSet[];
  readonly patterns: readonly WorkloadPattern[];
  readonly roles: readonly SourceRole[];
  readonly lanes: readonly number[];
  readonly schedule: readonly number[] | undefined;
  readonly zeroHoldMs: number;
  readonly jobs: number;
  readonly repeats: number;
  readonly interArrivalMs: number;
  readonly jobTimeoutMs: number;
  readonly maxFixtureBytes: number;
  readonly root: string | undefined;
  readonly keep: boolean;
  readonly out: string | undefined;
  readonly blockDevice: string | undefined;
  readonly footprint: boolean;
  readonly fetchBytes: FetchBytesSource;
  readonly includeJobs: boolean;
  readonly peakSampleMs: number;
}

/**
 * Who measures `fetchObjectBytes`. `runtime`: the runtime's own `observeFetchedObjects` scans, attributed
 * to the job through its observation handle; the benchmark adds no scan. `benchmark`: the runner's
 * fallback scans around each fetch command, for cross-checking; the runtime still scans too, so each
 * fetch is scanned twice.
 */
type FetchBytesSource = "runtime" | "benchmark";

const USAGE = `Usage: bun scripts/benchmark-source.ts [options]
  --profile quick|full        Defaults below (quick: 3 patterns, 12 jobs, 1 repeat, development set;
                              full: 6 patterns, 40 jobs, 3 repeats, all sets, larger repositories)
  --seed <n>                  Development suite seed (default 382)
  --holdout-seed <n>          Unseen holdout suite seed (default seed + 1000003)
  --sets <list>               ${WORKLOAD_SETS.join(",")}
  --patterns <list>           ${WORKLOAD_PATTERNS.join(",")}
  --roles <list>              ${ROLES.join(",")}
  --lanes <list>              Fixed lane counts (default 1,4,10,20)
  --capacity-schedule <list>  Changing lanes, e.g. 10,2,0,10; "none" disables (default 10,2,0,10)
  --zero-hold-ms <n>          Duration of each zero-capacity step (default 1000)
  --jobs <n>                  Jobs per window (1-2000; hot_one_hit: 511, or 255 with holdout_window)
  --repeats <n>               Fresh cold+warm repetitions per configuration (1-20)
  --inter-arrival-ms <n>      Mean exponential inter-arrival gap; 0 queues everything at once (default 20)
  --job-timeout-ms <n>        Abort one job after this long (default 600000)
  --max-fixture-bytes <n>     Generated content budget across all fixtures
  --root <dir>                Scratch parent (default: the system temp dir). Each run creates and uses only
                              a new unique parang-bench-XXXXXX child. Use a private path or sticky temp dir.
                              Canonical ancestors must be owned by this user or root, and sticky if shared.
  --keep                      Keep this run's scratch child (fixtures and run directories); without it only
                              that child is removed, on success or failure. The path is logged to stderr
  --out <file>                Write the JSON report here instead of stdout
  --block-device <name>       Linux only: also report /sys/class/block/<name>/stat deltas
  --no-footprint              Skip per-attempt footprint scans
  --fetch-bytes runtime|benchmark
                              Source of fetchObjectBytes (default runtime: the runtime's fetch observation,
                              no extra scan). benchmark: fallback scans around every fetch command as well,
                              doubling object-store scans per fetch; use only to cross-check attribution
  --peak-sample-ms <n>        Interval of peak allocation/memory samples; 0 disables (default 250)
  --include-jobs              Include every job record in the report
  --help`;

function parseList<T extends string>(text: string, allowed: readonly T[], name: string): T[] {
  const values = text.split(",").map((value) => value.trim());
  if (values.length === 0 || values.some((value) => !allowed.includes(value as T)))
    throw new RangeError(`--${name} accepts: ${allowed.join(",")}`);
  return [...new Set(values)] as T[];
}

function parseInteger(text: string, min: number, max: number, name: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(`--${name} must be an integer in [${min}, ${max}]`);
  return value;
}

export function parseOptions(argv: readonly string[]): Options | "help" {
  const flags = new Set(["keep", "no-footprint", "include-jobs", "help"]);
  const values = new Map<string, string>();
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) throw new RangeError(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (seen.has(name)) throw new RangeError(`Duplicate option --${name}`);
    seen.add(name);
    if (flags.has(name)) continue;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new RangeError(`--${name} needs a value`);
    values.set(name, value);
    index += 1;
  }
  if (seen.has("help")) return "help";
  const known = new Set([
    "profile",
    "seed",
    "holdout-seed",
    "sets",
    "patterns",
    "roles",
    "lanes",
    "capacity-schedule",
    "zero-hold-ms",
    "jobs",
    "repeats",
    "inter-arrival-ms",
    "job-timeout-ms",
    "max-fixture-bytes",
    "root",
    "out",
    "block-device",
    "peak-sample-ms",
    "fetch-bytes",
  ]);
  for (const name of values.keys()) if (!known.has(name)) throw new RangeError(`Unknown option --${name}`);
  const profile = (values.get("profile") ?? "quick") as BenchmarkProfile;
  if (profile !== "quick" && profile !== "full") throw new RangeError("--profile must be quick or full");
  const full = profile === "full";
  const seed = parseInteger(values.get("seed") ?? "382", 0, 0x7fffffff, "seed");
  const scheduleText = values.get("capacity-schedule") ?? "10,2,0,10";
  const blockDevice = values.get("block-device");
  if (blockDevice !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(blockDevice))
    throw new RangeError("--block-device must be a block device name such as nvme0n1");
  const root = values.get("root");
  const out = values.get("out");
  const fetchBytesText = values.get("fetch-bytes") ?? "runtime";
  if (fetchBytesText !== "runtime" && fetchBytesText !== "benchmark")
    throw new RangeError("--fetch-bytes must be runtime or benchmark");
  const fetchBytes: FetchBytesSource = fetchBytesText === "benchmark" ? "benchmark" : "runtime";
  return {
    profile,
    seed,
    holdoutSeed: parseInteger(values.get("holdout-seed") ?? String(seed + 1_000_003), 0, 0xffffffff, "holdout-seed"),
    sets: parseList(values.get("sets") ?? (full ? WORKLOAD_SETS.join(",") : "development"), WORKLOAD_SETS, "sets"),
    patterns: parseList(
      values.get("patterns") ?? (full ? WORKLOAD_PATTERNS.join(",") : "uniform,hot_one_hit,reversal"),
      WORKLOAD_PATTERNS,
      "patterns",
    ),
    roles: parseList(values.get("roles") ?? ROLES.join(","), ROLES, "roles"),
    lanes: [
      ...new Set((values.get("lanes") ?? "1,4,10,20").split(",").map((v) => parseInteger(v.trim(), 1, 256, "lanes"))),
    ],
    schedule: scheduleText === "none" ? undefined : parseLaneSchedule(scheduleText),
    zeroHoldMs: parseInteger(values.get("zero-hold-ms") ?? "1000", 1, 600_000, "zero-hold-ms"),
    jobs: parseInteger(values.get("jobs") ?? (full ? "40" : "12"), 1, 2_000, "jobs"),
    repeats: parseInteger(values.get("repeats") ?? (full ? "3" : "1"), 1, 20, "repeats"),
    interArrivalMs: parseInteger(values.get("inter-arrival-ms") ?? "20", 0, 60_000, "inter-arrival-ms"),
    jobTimeoutMs: parseInteger(values.get("job-timeout-ms") ?? "600000", 1_000, 3_600_000, "job-timeout-ms"),
    maxFixtureBytes: parseInteger(
      values.get("max-fixture-bytes") ?? String(full ? 4_096 * MiB : 256 * MiB),
      MiB,
      64 * 1_024 * MiB,
      "max-fixture-bytes",
    ),
    root,
    keep: seen.has("keep"),
    out,
    blockDevice,
    footprint: !seen.has("no-footprint"),
    fetchBytes,
    includeJobs: seen.has("include-jobs"),
    peakSampleMs: parseInteger(values.get("peak-sample-ms") ?? "250", 0, 60_000, "peak-sample-ms"),
  };
}

// ---------------------------------------------------------------------------
// Process helpers

function cleanEnvironment(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

async function git(
  home: string,
  gitDir: string | undefined,
  args: readonly string[],
  options: { cwd?: string; stdin?: string } = {},
): Promise<string> {
  const result = await bunCommandRunner({
    command: "git",
    args,
    env: gitDir === undefined ? cleanEnvironment(home) : { ...cleanEnvironment(home), GIT_DIR: gitDir },
    cwd: options.cwd ?? "/",
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    maxStdoutBytes: 64 * MiB,
  });
  if (result.exitCode !== 0) throw new Error(`benchmark git ${args[0]} failed: ${result.stderr.trim().slice(-500)}`);
  return result.stdout.trim();
}

function failureClass(error: unknown): string {
  if (!(error instanceof Error)) return "non_error";
  const code =
    "code" in error && typeof error.code === "string" && /^[A-Za-z0-9_]{1,48}$/.test(error.code)
      ? `:${error.code}`
      : "";
  const name = /^[A-Za-z0-9_]{1,48}$/.test(error.name) ? error.name : "Error";
  return `${name}${code}`;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

async function privateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  return path;
}

const now = (): number => performance.now();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

// ---------------------------------------------------------------------------
// Environment and platform counters

interface CounterSnapshot {
  /** The scratch filesystem was flushed before reading. */
  readonly flushed: boolean;
  readonly procIo: Readonly<Record<string, number>> | undefined;
  readonly cpu: {
    readonly selfUserUs: number;
    readonly selfSystemUs: number;
    readonly childrenTicks: readonly [number, number] | undefined;
  };
  readonly device: { readonly readSectors: number; readonly writeSectors: number } | undefined;
}

/**
 * Flushes deferred writeback of the scratch filesystem only (syncfs via
 * `sync --file-system`), so device and write_bytes deltas include it. Other
 * mounts are never synced. Linux only; elsewhere nothing is flushed.
 */
async function syncScratchFilesystem(root: string): Promise<boolean> {
  if (platform() !== "linux") return false;
  const child = Bun.spawn(["sync", "--file-system", root], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return (await child.exited) === 0;
}

async function readCounters(root: string, blockDevice: string | undefined): Promise<CounterSnapshot> {
  const flushed = await syncScratchFilesystem(root);
  const usage = process.cpuUsage();
  let procIo: Record<string, number> | undefined;
  let childrenTicks: [number, number] | undefined;
  let device: CounterSnapshot["device"];
  if (platform() === "linux") {
    procIo = {};
    for (const line of (await readFile("/proc/self/io", "utf8").catch(() => "")).split("\n")) {
      const [key, value] = line.split(":");
      if (key && value !== undefined) procIo[key.trim()] = Number(value.trim());
    }
    const stat = await readFile("/proc/self/stat", "utf8").catch(() => "");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // Fields 16 and 17 (cutime, cstime): CPU of waited-for descendants, in clock ticks.
    if (fields.length > 14) childrenTicks = [Number(fields[13]), Number(fields[14])];
    if (blockDevice !== undefined) {
      const parts = (await readFile(`/sys/class/block/${blockDevice}/stat`, "utf8")).trim().split(/\s+/).map(Number);
      device = { readSectors: parts[2]!, writeSectors: parts[6]! };
    }
  }
  return { flushed, procIo, cpu: { selfUserUs: usage.user, selfSystemUs: usage.system, childrenTicks }, device };
}

function counterDelta(before: CounterSnapshot, after: CounterSnapshot, clockTicks: number | undefined) {
  const io =
    before.procIo && after.procIo
      ? Object.fromEntries(
          Object.keys(after.procIo).map((key) => [key, after.procIo![key]! - (before.procIo![key] ?? 0)]),
        )
      : { unavailable: "/proc/self/io is Linux-only" };
  const children =
    before.cpu.childrenTicks && after.cpu.childrenTicks && clockTicks
      ? {
          userMs: ((after.cpu.childrenTicks[0] - before.cpu.childrenTicks[0]) * 1_000) / clockTicks,
          systemMs: ((after.cpu.childrenTicks[1] - before.cpu.childrenTicks[1]) * 1_000) / clockTicks,
        }
      : { unavailable: "waited-descendant CPU is read from /proc/self/stat on Linux only" };
  return {
    scratchFlushed: before.flushed && after.flushed,
    // Includes reaped descendants (every Git command). write_bytes is block-layer attribution at dirtying time.
    processIo: io,
    cpu: {
      selfUserMs: (after.cpu.selfUserUs - before.cpu.selfUserUs) / 1_000,
      selfSystemMs: (after.cpu.selfSystemUs - before.cpu.selfSystemUs) / 1_000,
      children,
    },
    device:
      before.device && after.device
        ? {
            readBytes: (after.device.readSectors - before.device.readSectors) * 512,
            writtenBytes: (after.device.writeSectors - before.device.writeSectors) * 512,
            scope: "whole device; includes unrelated activity",
          }
        : { unavailable: "pass --block-device on Linux" },
  };
}

/** Use the kernel's opened mount, not a prefix match on escaped or stacked mount paths. */
export function scratchFilesystem(fdInfo: string, mountInfo: string): string {
  const id = /^mnt_id:\s+(\d+)$/mu.exec(fdInfo)?.[1];
  if (!id) return "unknown";
  const mounts = mountInfo.split("\n").filter((line) => line.startsWith(`${id} `));
  if (mounts.length !== 1) return "unknown";
  return mounts[0]!.split(" - ")[1]?.split(" ")[0] || "unknown";
}

async function filesystemType(path: string): Promise<string> {
  if (platform() !== "linux") return "unknown";
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const [fdInfo, mountInfo] = await Promise.all([
      readFile(`/proc/self/fdinfo/${directory.fd}`, "utf8").catch(() => ""),
      readFile("/proc/self/mountinfo", "utf8").catch(() => ""),
    ]);
    return scratchFilesystem(fdInfo, mountInfo);
  } finally {
    await directory.close();
  }
}

async function reflinkSupported(directory: string): Promise<boolean> {
  const source = join(directory, ".reflink-probe-source");
  const target = join(directory, ".reflink-probe-target");
  await writeFile(source, "probe\n");
  try {
    await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  } finally {
    await rm(source, { force: true });
    await rm(target, { force: true });
  }
}

/** Unique-inode allocation under `root`; a hard link is counted once. A sample, not a continuous peak. */
async function allocationSample(
  root: string,
): Promise<{ allocatedBytes: number; apparentBytes: number; inodes: number }> {
  const seen = new Set<string>();
  let allocatedBytes = 0;
  let apparentBytes = 0;
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      const metadata = await lstat(path).catch(() => undefined);
      if (!metadata) continue;
      const key = `${metadata.dev}:${metadata.ino}`;
      if (!seen.has(key)) {
        seen.add(key);
        allocatedBytes += metadata.blocks * 512;
        apparentBytes += metadata.size;
      }
      if (metadata.isDirectory()) await walk(path);
    }
  };
  await walk(root);
  return { allocatedBytes, apparentBytes, inodes: seen.size };
}

/**
 * Resident set of live descendant processes (Git and the fixture's local
 * upload-pack) summed from /proc. Linux only and requires /proc/<pid>/task/<tid>/children;
 * null when unavailable.
 */
async function descendantRssBytes(): Promise<number | null> {
  if (platform() !== "linux") return null;
  const childrenOf = async (pid: string): Promise<string[] | null> => {
    const tasks = await readdir(`/proc/${pid}/task`).catch(() => null);
    if (tasks === null) return null;
    const children: string[] = [];
    for (const task of tasks) {
      const text = await readFile(`/proc/${pid}/task/${task}/children`, "utf8").catch(() => null);
      if (text === null) return pid === String(process.pid) ? null : children;
      children.push(...text.split(" ").filter((value) => /^\d+$/.test(value)));
    }
    return children;
  };
  const direct = await childrenOf(String(process.pid));
  if (direct === null) return null;
  let total = 0;
  const queue = [...direct];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
    const match = /^VmRSS:\s+(\d+) kB$/m.exec(status);
    if (match) total += Number(match[1]) * 1_024;
    queue.push(...((await childrenOf(pid)) ?? []));
  }
  return total;
}

interface PeakReport {
  readonly intervalMs: number;
  readonly samples: number;
  /** Wall time the sampler spent walking and reading; it competes with the jobs for CPU and I/O. */
  readonly samplerBusyMs: number;
  readonly start: { readonly allocatedBytes: number; readonly inodes: number } | null;
  readonly allocatedBytes: { readonly peak: number; readonly atMs: number } | null;
  readonly inodes: { readonly peak: number; readonly atMs: number } | null;
  readonly processRssBytes: { readonly peak: number; readonly atMs: number } | null;
  readonly descendantRssBytes: { readonly peak: number; readonly atMs: number } | null;
  /** Lifetime high-water of this process as reported by the runtime (not reset per phase). */
  readonly processMaxRssBytes: number | null;
  readonly caveats: readonly string[];
}

const PEAK_CAVEATS = [
  "Sampled, not continuous: a peak between samples is missed, so every value is a lower bound of the true peak.",
  "Allocated bytes and inodes are separate maxima over unique inodes under the run directory (hard links counted once, reflinked blocks counted in full) and may come from different samples; a walk is not an atomic snapshot.",
  "Process RSS is this benchmark process only (all concurrent jobs plus the collector); descendant RSS sums live Git children and the fixture's local upload-pack, Linux only.",
  "processMaxRssBytes is the runtime's lifetime high-water mark, not reset per phase.",
  "The sampler competes with jobs for CPU and I/O (see samplerBusyMs); compare runs with the same --peak-sample-ms.",
];

/** Samples allocation under `root` and process memory until stopped. `intervalMs` 0 disables sampling. */
function startPeakSampler(root: string, intervalMs: number): { stop(): Promise<PeakReport> } {
  const start = now();
  let stopped = false;
  let samples = 0;
  let busyMs = 0;
  let first: PeakReport["start"] = null;
  let allocated: { peak: number; atMs: number } | null = null;
  let inodes: { peak: number; atMs: number } | null = null;
  let rss: { peak: number; atMs: number } | null = null;
  let descendants: { peak: number; atMs: number } | null = null;
  let wake: (() => void) | undefined;
  const higher = (current: { peak: number; atMs: number } | null, value: number | null) =>
    value !== null && (current === null || value > current.peak)
      ? { peak: value, atMs: Math.round(now() - start) }
      : current;
  const sample = async (): Promise<void> => {
    const began = now();
    rss = higher(rss, process.memoryUsage.rss());
    descendants = higher(descendants, await descendantRssBytes());
    const allocation = await allocationSample(root);
    first ??= { allocatedBytes: allocation.allocatedBytes, inodes: allocation.inodes };
    allocated = higher(allocated, allocation.allocatedBytes);
    inodes = higher(inodes, allocation.inodes);
    rss = higher(rss, process.memoryUsage.rss());
    samples += 1;
    busyMs += now() - began;
  };
  const loop = (async () => {
    if (intervalMs === 0) return;
    while (!stopped) {
      await sample();
      if (stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
    }
    // One final sample after the last activity.
    await sample();
  })();
  return {
    async stop() {
      stopped = true;
      wake?.();
      await loop;
      const maxRss = typeof process.resourceUsage === "function" ? process.resourceUsage().maxRSS * 1_024 : null;
      return {
        intervalMs,
        samples,
        samplerBusyMs: Math.round(busyMs * 1_000) / 1_000,
        start: first,
        allocatedBytes: allocated,
        inodes,
        processRssBytes: rss,
        descendantRssBytes: descendants,
        processMaxRssBytes: maxRss,
        caveats: PEAK_CAVEATS,
      };
    },
  };
}

/** Classifies the attempt's inodes as owned (only linked from its directories) or shared with outside. */
async function footprint(directories: readonly string[]): Promise<JobFootprint> {
  const inodes = new Map<string, { nlink: number; blocks: number; seen: number }>();
  let files = 0;
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      const metadata = await lstat(path).catch(() => undefined);
      if (!metadata?.isFile()) continue;
      files += 1;
      const key = `${metadata.dev}:${metadata.ino}`;
      const inode = inodes.get(key) ?? { nlink: metadata.nlink, blocks: metadata.blocks, seen: 0 };
      inode.seen += 1;
      inodes.set(key, inode);
    }
  };
  for (const directory of directories) await walk(directory);
  let ownedBytes = 0;
  let externallyLinkedBytes = 0;
  for (const inode of inodes.values())
    if (inode.nlink > inode.seen) externallyLinkedBytes += inode.blocks * 512;
    else ownedBytes += inode.blocks * 512;
  return { files, ownedBytes, externallyLinkedBytes };
}

// ---------------------------------------------------------------------------
// Fixtures

interface FixtureRepository {
  readonly plan: RepositoryPlan;
  readonly path: string;
  readonly url: string;
  readonly commits: readonly string[];
  readonly trees: readonly string[];
  readonly packBytes: number;
  readonly buildMs: number;
}

async function buildFixture(
  repo: RepositoryPlan,
  fixturesRoot: string,
  home: string,
  budget: { remaining: number },
): Promise<FixtureRepository> {
  const start = now();
  const path = join(await privateDirectory(join(fixturesRoot, repo.owner)), `${repo.name}.git`);
  await git(home, undefined, ["init", "--bare", "--quiet", "--template=", path]);
  await git(home, path, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  await git(home, path, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const marks = join(fixturesRoot, `${repo.owner}-${repo.name}.marks`);
  const child = Bun.spawn(["git", "fast-import", "--quiet", "--date-format=raw", `--export-marks=${marks}`], {
    cwd: "/",
    env: { ...cleanEnvironment(home), GIT_DIR: path },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  let written = 0;
  let pending = 0;
  try {
    for (const chunk of fastImportStream(repo, { maxBlobBytes: budget.remaining })) {
      child.stdin.write(chunk);
      written += chunk.length;
      pending += chunk.length;
      if (pending >= 4 * MiB) {
        await child.stdin.flush();
        pending = 0;
      }
    }
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    await child.stdin.end();
  }
  if ((await child.exited) !== 0) throw new Error(`fast-import failed: ${(await stderr).trim().slice(-500)}`);
  budget.remaining -= written;
  if ((await git(home, path, ["for-each-ref", "--format=%(refname)", "refs/bench/scratch"])) !== "")
    await git(home, path, ["update-ref", "-d", "refs/bench/scratch"]);
  if (repo.packing === "repacked") await git(home, path, ["repack", "-adq"]);
  const byMark = new Map<number, string>();
  for (const line of (await readFile(marks, "utf8")).split("\n")) {
    const match = /^:(\d+) ([0-9a-f]{40,64})$/.exec(line);
    if (match) byMark.set(Number(match[1]), match[2]!);
  }
  await rm(marks, { force: true });
  const commits = repo.commits.map((op) => {
    const sha = byMark.get(commitMark(op.id));
    if (sha === undefined) throw new Error("fast-import did not export every commit mark");
    return sha;
  });
  const trees = (
    await git(home, path, ["cat-file", "--batch-check=%(objectname)"], {
      stdin: `${commits.map((sha) => `${sha}^{tree}`).join("\n")}\n`,
    })
  ).split("\n");
  if (trees.length !== commits.length) throw new Error("Could not resolve every fixture tree");
  return {
    plan: repo,
    path,
    url: `https://${BENCH_HOST}/${repo.owner}/${repo.name}.git`,
    commits,
    trees,
    packBytes: (await objectStoreFootprint(path)).bytes,
    buildMs: now() - start,
  };
}

// ---------------------------------------------------------------------------
// Instrumented command execution

interface JobRecorder {
  readonly role: SourceRole;
  readonly commands: CommandBreakdown;
  readonly fetchBytes: FetchBytesSource;
  /** Object-store growth across this job's fetches, from the source named by `fetchBytes`. */
  fetchObjectBytes: number;
  metadataCalls: number;
  seedCopied: boolean;
  directFetchFallback: boolean;
  /** Benchmark-only work excluded from the job's phase timings (fallback scans, verification, footprints). */
  measurementMs: number;
  /** `fetched` transfers the runtime reported through this job's observation (one per observed fetch). */
  runtimeFetchObservations: number;
  /** Fetch commands the runner scanned itself (`--fetch-bytes benchmark`), and the time those scans took. */
  fallbackFetchScans: number;
  fallbackScanMs: number;
}

/** Per-phase measurement cost and fetch attribution, summed over its jobs. */
interface MeasurementTally {
  fetchCommands: number;
  runtimeFetchObservations: number;
  fallbackFetchScans: number;
  fallbackScanMs: number;
  unattributedFetches: number;
  unmatchedObservations: number;
}

const emptyMeasurementTally = (): MeasurementTally => ({
  fetchCommands: 0,
  runtimeFetchObservations: 0,
  fallbackFetchScans: 0,
  fallbackScanMs: 0,
  unattributedFetches: 0,
  unmatchedObservations: 0,
});

const jobScope = new AsyncLocalStorage<JobRecorder>();

function fetchTarget(request: CommandRequest): string | undefined {
  const fromEnv = request.env.GIT_DIR;
  if (fromEnv) return fromEnv;
  const flag = request.args.find((arg) => arg.startsWith("--git-dir="));
  if (flag) return flag.slice("--git-dir=".length);
  return request.cwd === undefined ? undefined : join(request.cwd, ".git");
}

/** Distinct command bounds actually requested, per role, with how often each was used. */
type LimitTally = Map<string, { readonly role: SourceRole; readonly profile: CommandLimitProfile; count: number }>;

function tallyLimits(tally: LimitTally, role: SourceRole, request: CommandRequest): void {
  const profile = commandLimitProfile(request);
  const key = JSON.stringify([role, profile]);
  const entry = tally.get(key);
  if (entry) entry.count += 1;
  else tally.set(key, { role, profile, count: 1 });
}

/** Runs through the production command runner and attributes each Git command to the current job. */
function instrumentedRunner(limits: LimitTally): CommandRunner {
  return async (request) => {
    const recorder = jobScope.getStore();
    if (recorder !== undefined) tallyLimits(limits, recorder.role, request);
    if (request.command !== "git" || recorder === undefined) return bunCommandRunner(request);
    const kind = classifyGitArgs(request.args);
    // Fallback only: with `runtime` the runtime's observeFetchedObjects already scans this store.
    const target = kind === "fetch" && recorder.fetchBytes === "benchmark" ? fetchTarget(request) : undefined;
    let before: Awaited<ReturnType<typeof objectStoreFootprint>> | undefined;
    if (target !== undefined) {
      const scan = now();
      before = await objectStoreFootprint(target);
      const ms = now() - scan;
      recorder.measurementMs += ms;
      recorder.fallbackScanMs += ms;
    }
    if (request.args.includes("refs/parang/cache/head")) recorder.seedCopied = true;
    if (kind === "fetch" && recorder.role === "local" && request.env.GIT_DIR === undefined)
      recorder.directFetchFallback = true;
    const start = now();
    try {
      return await bunCommandRunner(request);
    } finally {
      const ms = now() - start;
      recorder.commands[kind].count += 1;
      recorder.commands[kind].ms += ms;
      if (target !== undefined && before !== undefined) {
        const scan = now();
        const after = await objectStoreFootprint(target);
        recorder.fetchObjectBytes += Math.max(0, after.bytes - before.bytes);
        recorder.fallbackFetchScans += 1;
        const ms = now() - scan;
        recorder.measurementMs += ms;
        recorder.fallbackScanMs += ms;
      }
    }
  };
}

/** Rewrites only the exact fixture URL for `git remote add`; any other HTTPS URL is refused. */
function controllerRunner(base: CommandRunner, fixture: FixtureRepository, home: string): CommandRunner {
  return (request) => {
    let args = request.args;
    if (request.command === "git") {
      const { name, index } = gitSubcommand(args);
      if (name === "remote" && args[index + 1] === "add" && args[index + 2] === "origin") {
        if (args[index + 3] !== fixture.url) throw new Error("benchmark refused an unexpected remote URL");
        args = [...args.slice(0, index + 3), fixture.path, ...args.slice(index + 4)];
      }
      if (args.some((arg) => /^https?:\/\//.test(arg))) throw new Error("benchmark refused a network URL");
    }
    return base({ ...request, args, env: { ...request.env, HOME: home } });
  };
}

/** Answers PR metadata from the fixture and points the exact fetch URL at the fixture remote. */
function residentFetchRunner(
  base: CommandRunner,
  fixture: FixtureRepository,
  identity: ReviewSourceIdentity,
  limits: LimitTally,
): CommandRunner {
  return async (request) => {
    const recorder = jobScope.getStore();
    if (request.command === "gh") {
      if (recorder) {
        recorder.metadataCalls += 1;
        // The answer is synthetic, so the request's bounds are recorded here.
        tallyLimits(limits, recorder.role, request);
      }
      const response = {
        number: identity.pullRequestNumber,
        state: "open",
        head: { sha: identity.headSha },
        base: {
          sha: identity.baseSha,
          ref: "main",
          repo: { full_name: `${identity.owner}/${identity.name}`, node_id: identity.repositoryNodeId },
        },
      };
      return { exitCode: 0, stdout: JSON.stringify(response), stderr: "" };
    }
    if (request.command !== "git" || request.args.at(-2) !== fixture.url)
      throw new Error("benchmark refused an unexpected resident source command");
    const args = ["-c", "protocol.file.allow=always", ...request.args.slice(0, -2), fixture.path, request.args.at(-1)!];
    if (args.some((arg) => /^https?:\/\//.test(arg))) throw new Error("benchmark refused a network URL");
    return base({ ...request, args });
  };
}

// ---------------------------------------------------------------------------
// Runs

interface Capacity {
  readonly label: string;
  readonly lanes: readonly number[];
}

interface RunContext {
  readonly options: Options;
  readonly role: SourceRole;
  readonly capacity: Capacity;
  readonly fixtures: ReadonlyMap<number, FixtureRepository>;
  readonly runRoot: string;
  readonly home: string;
  readonly collector: SourceObservationCollector;
  readonly runner: CommandRunner;
  readonly limits: LimitTally;
  readonly evidenceSlots: ControllerEvidenceSlots;
  readonly permits: PreparationPermits;
  readonly clockTicks: number | undefined;
}

interface PhaseReport {
  readonly wallMs: number;
  readonly deferredCleanupMs: number;
  readonly eviction: { readonly ms: number; readonly evicted: number } | null;
  readonly capacitySteps: readonly { readonly atMs: number; readonly lanes: number }[];
  readonly summary: PhaseSummary;
  /** Held rows re-verified after every later job of the phase, before their deferred cleanup. */
  readonly heldIntegrity: HeldIntegritySummary;
  /** Deferred release of the held rows after their integrity check. */
  readonly heldCleanup: HeldCleanupSummary;
  readonly retainedAtPhaseEnd: Awaited<ReturnType<typeof allocationSample>>;
  readonly peak: PeakReport;
  readonly platform: ReturnType<typeof counterDelta>;
  readonly observations: SourceObservationSnapshot;
  readonly measurement: MeasurementReport;
  readonly jobs?: readonly JobResult[];
}

/** Measurement cost of one phase and how its fetchObjectBytes were attributed. */
interface MeasurementReport {
  readonly fetchBytesSource: FetchBytesSource;
  readonly fetchCommands: number;
  /** Fetches the runtime observed (two object-store scans each, inside its timed `fetch` phase and prepareMs). */
  readonly runtimeObservedFetches: number;
  readonly runtimeFetchScans: number;
  /** Fetch commands without a runtime observation; with `runtime` their growth is missing from fetchObjectBytes. */
  readonly unattributedFetches: number;
  readonly unmatchedObservations: number;
  /** True when fetchObjectBytes covers every fetch command of the phase. */
  readonly fetchObjectBytesComplete: boolean;
  /** Runner fallback scans (`--fetch-bytes benchmark`): count of scanned fetches and their total time. */
  readonly fallbackFetchScans: number;
  readonly fallbackScanMs: number;
  /** All benchmark-only work excluded from per-job phase timings, summed over jobs (equals summary.measurementMs). */
  readonly excludedMs: number;
}

function measurementReport(source: FetchBytesSource, tally: MeasurementTally, excludedMs: number): MeasurementReport {
  const round = (value: number) => Math.round(value * 1_000) / 1_000;
  return {
    fetchBytesSource: source,
    fetchCommands: tally.fetchCommands,
    runtimeObservedFetches: tally.runtimeFetchObservations,
    runtimeFetchScans: tally.runtimeFetchObservations * 2,
    unattributedFetches: tally.unattributedFetches,
    unmatchedObservations: tally.unmatchedObservations,
    fetchObjectBytesComplete:
      source === "benchmark"
        ? tally.fallbackFetchScans === tally.fetchCommands
        : tally.unattributedFetches === 0 && tally.unmatchedObservations === 0,
    fallbackFetchScans: tally.fallbackFetchScans,
    fallbackScanMs: round(tally.fallbackScanMs),
    excludedMs,
  };
}

function roots(ctx: RunContext) {
  return {
    controllerWorkspace: join(ctx.runRoot, "controller"),
    sourceCache: join(ctx.runRoot, "resident", "source-cache"),
    evidence: join(ctx.runRoot, "resident", "evidence"),
    checkouts: join(ctx.runRoot, "resident", "workspaces"),
  };
}

function controllerCachePath(ctx: RunContext, repo: RepositoryPlan): string {
  return join(roots(ctx).controllerWorkspace, repositoryCacheDirectoryName, BENCH_HOST, repo.owner, `${repo.name}.git`);
}

function residentCachePath(ctx: RunContext, repo: RepositoryPlan): string {
  const key = createHash("sha256")
    .update(JSON.stringify([BENCH_HOST, repo.nodeId]))
    .digest("hex");
  return join(roots(ctx).sourceCache, `${key}.git`);
}

async function verifyCheckout(home: string, path: string, headSha: string, treeSha: string): Promise<boolean> {
  try {
    const head = await git(home, undefined, ["rev-parse", "HEAD"], { cwd: path });
    const tree = await git(home, undefined, ["rev-parse", "HEAD^{tree}"], { cwd: path });
    const status = await git(home, undefined, ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: path });
    return head === headSha && tree === treeSha && status === "";
  } catch {
    return false;
  }
}

async function gitSucceeds(home: string, gitDir: string | undefined, args: readonly string[], cwd?: string) {
  const result = await bunCommandRunner({
    command: "git",
    args,
    env: gitDir === undefined ? cleanEnvironment(home) : { ...cleanEnvironment(home), GIT_DIR: gitDir },
    cwd: cwd ?? "/",
    discardOutput: true,
  });
  return result.exitCode === 0;
}

const contaminated = (reason: HeldIntegrityReason): HeldVerdict => ({ outcome: "contaminated", reason });

/**
 * Re-verifies a held checkout after every later job of the phase ran: exact HEAD
 * and tree, a clean tree with no foreign files, intact objects (`fsck` checks
 * hashes, so a shared hard link rewritten by another attempt is caught) and,
 * where present, its own custody marker.
 */
async function checkHeldCheckout(
  home: string,
  path: string,
  headSha: string,
  treeSha: string,
  marker?: { readonly path: string; readonly text: string },
): Promise<HeldVerdict> {
  try {
    if (!(await exists(path))) return contaminated("missing");
    if (marker && (await readFile(marker.path, "utf8").catch(() => null)) !== marker.text)
      return contaminated("marker");
    if (!(await gitSucceeds(home, undefined, ["rev-parse", "--verify", "--quiet", "HEAD"], path)))
      return contaminated("head");
    if ((await git(home, undefined, ["rev-parse", "HEAD"], { cwd: path })) !== headSha) return contaminated("head");
    if ((await git(home, undefined, ["rev-parse", "HEAD^{tree}"], { cwd: path })) !== treeSha)
      return contaminated("tree");
    if ((await git(home, undefined, ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: path })) !== "")
      return contaminated("status");
    if (
      !(await gitSucceeds(home, undefined, ["fsck", "--no-dangling", "--no-reflogs", "--no-progress", headSha], path))
    )
      return contaminated("objects");
    return { outcome: "intact" };
  } catch (error) {
    return { outcome: "error", reason: failureClass(error) };
  }
}

/** Re-verifies held controller evidence: its head tree and both commits with intact, connected objects. */
async function checkHeldEvidence(
  home: string,
  gitDir: string,
  headSha: string,
  baseSha: string,
  treeSha: string,
): Promise<HeldVerdict> {
  try {
    if (!(await exists(gitDir))) return contaminated("missing");
    if (!(await gitSucceeds(home, gitDir, ["cat-file", "-e", `${headSha}^{commit}`]))) return contaminated("head");
    if ((await git(home, gitDir, ["rev-parse", `${headSha}^{tree}`])) !== treeSha) return contaminated("tree");
    if (
      !(await gitSucceeds(home, gitDir, ["fsck", "--no-dangling", "--no-reflogs", "--no-progress", headSha, baseSha]))
    )
      return contaminated("objects");
    return { outcome: "intact" };
  } catch (error) {
    return { outcome: "error", reason: failureClass(error) };
  }
}

/** A held attempt: its custody is released only after the phase, once re-verified. */
interface Held {
  readonly cleanup: () => Promise<void>;
  readonly check: () => Promise<HeldVerdict>;
}

/** Releases every held row in order; a failed release is recorded by failure class and the rest still run. */
export async function releaseHeldRows(
  rows: readonly { readonly cleanup: () => Promise<void> }[],
): Promise<HeldCleanupSummary> {
  const start = now();
  const outcomes: HeldCleanupOutcome[] = [];
  for (const row of rows)
    outcomes.push(
      await row.cleanup().then(
        (): HeldCleanupOutcome => ({ outcome: "released" }),
        (error: unknown): HeldCleanupOutcome => ({ outcome: "failed", reason: failureClass(error) }),
      ),
    );
  return summarizeHeldCleanup(outcomes, now() - start);
}

interface LocalHeldRow {
  /** The absolute, normalized workspace root given to `createControllerWorktree`. */
  readonly workspaceRoot: string;
  readonly leasePath: string;
  readonly headSha: string;
  readonly baseSha: string;
}

/** The custody marker `createControllerWorktree` wrote into the lease's `.git`. */
export function localHeldMarker(row: LocalHeldRow): { readonly path: string; readonly text: string } {
  return {
    path: join(row.leasePath, ".git", controllerWorktreeMarkerName),
    text: controllerWorktreeMarker({
      workspaceRoot: row.workspaceRoot,
      checkoutName: basename(row.leasePath),
      headSha: row.headSha,
      baseSha: row.baseSha,
    }).text,
  };
}

/** The Local role's held check: the checkout and its own custody marker. */
export async function localHeldVerdict(
  home: string,
  row: LocalHeldRow & { readonly treeSha: string },
): Promise<HeldVerdict> {
  if (!(await exists(row.leasePath))) return contaminated("missing");
  const marker = await readControllerWorktreeMarker({ path: row.leasePath, checkoutName: basename(row.leasePath) });
  if (marker !== localHeldMarker(row).text) return contaminated("marker");
  return checkHeldCheckout(home, row.leasePath, row.headSha, row.treeSha);
}

/** Binds the job's deadline to every command, replacing the request's own signal as the resident's runner does. */
export function signalBoundRunner(base: CommandRunner, signal: AbortSignal): CommandRunner {
  return (request) => base({ ...request, signal });
}

/** Lock waits reported by the runtime for one job, by phase. */
const LOCK_PHASES: readonly SourcePhase[] = ["lock_wait", "seed_lock_wait", "writeback_lock_wait"];

export async function acquireLane(
  gate: AdjustableGate,
  signal: AbortSignal,
  timing: { admissionWaitMs: number; arrivalToAdmissionMs: number | null },
  arrival: number,
  requested = arrival,
): Promise<() => void> {
  try {
    const release = await gate.acquire(signal);
    const admitted = now();
    timing.admissionWaitMs = admitted - requested;
    timing.arrivalToAdmissionMs = admitted - arrival;
    return release;
  } catch (error) {
    timing.admissionWaitMs = now() - requested;
    throw error;
  }
}

async function runJob(
  ctx: RunContext,
  job: JobPlan,
  attemptId: string,
  phaseStart: number,
  gate: AdjustableGate,
  held: Held[],
  measurement: MeasurementTally,
): Promise<JobResult> {
  await sleep(phaseStart + job.arrivalOffsetMs - now());
  const arrival = now();
  const fixture = ctx.fixtures.get(job.repository)!;
  const repo = fixture.plan;
  const headSha = fixture.commits[job.head]!;
  const baseSha = fixture.commits[job.base]!;
  const recorder: JobRecorder = {
    role: ctx.role,
    commands: emptyCommandBreakdown(),
    fetchBytes: ctx.options.fetchBytes,
    fetchObjectBytes: 0,
    metadataCalls: 0,
    seedCopied: false,
    directFetchFallback: false,
    measurementMs: 0,
    runtimeFetchObservations: 0,
    fallbackFetchScans: 0,
    fallbackScanMs: 0,
  };
  // Forwards to the run collector and keeps this job's own phase totals (for its lock wait).
  const jobPhaseMs = new Map<SourcePhase, number>();
  const observation: SourceObservation = {
    role: ctx.role,
    observer: {
      phase: (role, phase, outcome, durationMs) => {
        ctx.collector.phase(role, phase, outcome, durationMs);
        jobPhaseMs.set(phase, (jobPhaseMs.get(phase) ?? 0) + durationMs);
      },
      event: (role, event, count) => ctx.collector.event(role, event, count),
      transfer: (role, kind, files, bytes) => {
        ctx.collector.transfer(role, kind, files, bytes);
        // The handle is per job, so the runtime's fetch scan is attributed to exactly this job.
        if (kind !== "fetched") return;
        recorder.runtimeFetchObservations += 1;
        if (recorder.fetchBytes === "runtime") recorder.fetchObjectBytes += bytes;
      },
    },
  };
  const runtimeLockWaitMs = () => LOCK_PHASES.reduce((total, phase) => total + (jobPhaseMs.get(phase) ?? 0), 0);
  const signal = AbortSignal.timeout(ctx.options.jobTimeoutMs);
  const paths = roots(ctx);
  const state = {
    permitWaitMs: 0,
    admissionWaitMs: 0,
    arrivalToAdmissionMs: null as number | null,
    prepareMs: 0,
    materializeMs: 0,
    cleanupMs: null as number | null,
    lockWaitMs: null as number | null,
    verified: null as boolean | null,
    cacheEntryPresentAtStart: null as boolean | null,
    footprint: null as JobFootprint | null,
  };
  /** Elapsed time excluding the benchmark's own object-store scans around fetch commands. */
  const timer = () => {
    const start = now();
    const scans = recorder.measurementMs;
    return () => now() - start - (recorder.measurementMs - scans);
  };
  const measure = async <T>(action: () => Promise<T>): Promise<T> => {
    const start = now();
    try {
      return await action();
    } finally {
      recorder.measurementMs += now() - start;
    }
  };
  const cleanup = async (action: () => Promise<void>, check: () => Promise<HeldVerdict>): Promise<void> => {
    const run = async () => {
      const start = now();
      let outcome: "ok" | "error" = "error";
      try {
        await action();
        outcome = "ok";
      } finally {
        ctx.collector.phase(ctx.role, "cleanup", outcome, now() - start);
      }
      return now() - start;
    };
    if (job.held) held.push({ cleanup: async () => void (await run()), check });
    else state.cleanupMs = await run();
  };
  let release: (() => void) | undefined;
  const acquirePermit = async (acquire: () => Promise<() => void>, start: number) => {
    try {
      return await acquire();
    } finally {
      state.permitWaitMs = now() - start;
    }
  };
  let releasePermit: (() => void) | undefined;
  try {
    await jobScope.run(recorder, async () => {
      if (ctx.role === "local") {
        release = await acquireLane(gate, signal, state, arrival);
        ctx.collector.phase(ctx.role, "admission_wait", "ok", state.admissionWaitMs);
        state.cacheEntryPresentAtStart = await exists(controllerCachePath(ctx, repo));
        const credential: GitHubUserCredential = {
          kind: "github_user",
          token: "benchmark-placeholder",
          host: BENCH_HOST,
        };
        const elapsed = timer();
        const lease = await createControllerWorktree({
          workspaceRoot: paths.controllerWorkspace,
          repository: { owner: repo.owner, name: repo.name },
          pullRequestNumber: job.pullRequest,
          attemptId,
          headSha,
          baseSha,
          runner: controllerRunner(ctx.runner, fixture, ctx.home),
          credential,
          signal,
          observation,
        });
        const total = elapsed();
        state.lockWaitMs = runtimeLockWaitMs();
        // The checkout command is the materialization; the rest is cache population, fetch and verification.
        state.materializeMs = recorder.commands.checkout.ms;
        state.prepareMs = total - state.materializeMs;
        state.verified = await measure(() => verifyCheckout(ctx.home, lease.path, headSha, fixture.trees[job.head]!));
        if (ctx.options.footprint) state.footprint = await measure(() => footprint([lease.path]));
        const treeSha = fixture.trees[job.head]!;
        await cleanup(
          () => rm(lease.path, { recursive: true, force: true }),
          () =>
            localHeldVerdict(ctx.home, {
              workspaceRoot: paths.controllerWorkspace,
              leasePath: lease.path,
              headSha,
              baseSha,
              treeSha,
            }),
        );
      } else if (ctx.role === "controller_evidence") {
        release = await acquireLane(gate, signal, state, arrival);
        const releaseSlot = await acquirePermit(() => ctx.evidenceSlots.acquire(repo.nodeId, signal), now());
        ctx.collector.phase(ctx.role, "admission_wait", "ok", state.permitWaitMs);
        try {
          state.cacheEntryPresentAtStart = await exists(controllerCachePath(ctx, repo));
          const stageStart = new Map<string, number>();
          let lockWaitMs = 0;
          const onPreparationStage = (stage: ControllerSourcePreparationStage): void => {
            if (stage === "populate_lock_wait" || stage === "retain_lock_wait") stageStart.set(stage, now());
            if (stage === "populate_lock_acquired")
              lockWaitMs += now() - (stageStart.get("populate_lock_wait") ?? now());
            if (stage === "retain_lock_acquired") lockWaitMs += now() - (stageStart.get("retain_lock_wait") ?? now());
          };
          const elapsed = timer();
          const evidence = await prepareRemoteReviewEvidence({
            workspaceRoot: paths.controllerWorkspace,
            repository: { owner: repo.owner, name: repo.name },
            pullRequestNumber: job.pullRequest,
            attemptId,
            headSha,
            baseSha,
            credential: {
              kind: "github_user",
              token: "benchmark-placeholder",
              host: BENCH_HOST,
            } as GitHubUserCredential,
            runner: controllerRunner(ctx.runner, fixture, ctx.home),
            signal,
            onPreparationStage,
            observation,
          });
          state.prepareMs = elapsed();
          state.lockWaitMs = lockWaitMs;
          if (ctx.options.footprint) state.footprint = await measure(() => footprint([evidence.gitDir]));
          const treeSha = fixture.trees[job.head]!;
          await cleanup(
            () =>
              releaseRepositoryEvidence({
                workspaceRoot: paths.controllerWorkspace,
                host: BENCH_HOST,
                repository: { owner: repo.owner, name: repo.name },
                attemptId,
                generationId: evidence.generationId,
              }),
            () => checkHeldEvidence(ctx.home, evidence.gitDir, headSha, baseSha, treeSha),
          );
        } finally {
          releaseSlot();
        }
      } else {
        releasePermit = await acquirePermit(() => ctx.permits.acquire(repo.nodeId, signal), arrival);
        ctx.collector.phase(ctx.role, "admission_wait", "ok", state.permitWaitMs);
        state.cacheEntryPresentAtStart = await exists(residentCachePath(ctx, repo));
        const identity: ReviewSourceIdentity = {
          host: BENCH_HOST,
          owner: repo.owner,
          name: repo.name,
          repositoryNodeId: repo.nodeId,
          pullRequestNumber: job.pullRequest,
          headSha,
          baseSha,
        };
        const sourceGit = async (gitDir: string, ...args: string[]): Promise<string> => {
          const result = await ctx.runner({
            ...reviewObjectGitCommand(gitDir, args),
            timeoutMs: null,
            maxStdoutBytes: 32 * MiB,
            maxStderrBytes: 65_536,
            signal,
          });
          if (result.exitCode !== 0) throw new Error("Immutable source verification failed");
          return result.stdout.trim();
        };
        const elapsed = timer();
        const prepared = await prepareDirectComputeSource({
          cacheRoot: paths.sourceCache,
          identity,
          approvedHost: BENCH_HOST,
          evidenceRoot: paths.evidence,
          attemptId,
          git: sourceGit,
          signal,
          observation,
          fetch: (gitDir) =>
            fetchReviewSource({
              identity,
              approvedHost: BENCH_HOST,
              gitDir,
              runner: residentFetchRunner(ctx.runner, fixture, identity, ctx.limits),
              git: sourceGit,
              signal,
              home: ctx.home,
              path: process.env.PATH ?? "/usr/bin:/bin",
              observation,
            }),
        });
        state.prepareMs = elapsed();
        state.lockWaitMs = runtimeLockWaitMs();
        releasePermit();
        releasePermit = undefined;
        release = await acquireLane(gate, signal, state, arrival, now());
        // The resident's own materialization; it times `link` and `checkout` through `observation`.
        const checkout = join(paths.checkouts, attemptId);
        const custodyMarker = agentWorktreeMarker("benchmark", attemptId, "benchmark");
        const materialized = timer();
        await materializeVerifiedReviewCheckout({
          checkout,
          sourceGitDir: prepared.gitDir,
          headSha,
          baseSha,
          custodyMarker,
          // Its checkout has no fixed limit (`timeoutMs: null`); the job deadline ends it.
          runner: signalBoundRunner(ctx.runner, signal),
          environment: cleanEnvironment(ctx.home),
          git: sourceGit,
          observation,
        });
        state.materializeMs = materialized();
        const treeSha = fixture.trees[job.head]!;
        state.verified = await measure(() => verifyCheckout(ctx.home, checkout, headSha, treeSha));
        const attemptDirectory = join(paths.evidence, attemptId);
        if (ctx.options.footprint) state.footprint = await measure(() => footprint([checkout, attemptDirectory]));
        await cleanup(
          async () => {
            await rm(checkout, { recursive: true, force: true });
            await rm(attemptDirectory, { recursive: true, force: true });
          },
          () =>
            checkHeldCheckout(ctx.home, checkout, headSha, treeSha, {
              path: join(checkout, ".git", ".parang-agent-custody-v1"),
              text: custodyMarker,
            }),
        );
      }
    });
    return result("ok");
  } catch (error) {
    return result("failed", signal.aborted ? "timeout" : failureClass(error));
  } finally {
    releasePermit?.();
    release?.();
  }

  function result(outcome: "ok" | "failed", failure?: string): JobResult {
    const round = (value: number) => Math.round(value * 1_000) / 1_000;
    measurement.fetchCommands += recorder.commands.fetch.count;
    measurement.runtimeFetchObservations += recorder.runtimeFetchObservations;
    measurement.fallbackFetchScans += recorder.fallbackFetchScans;
    measurement.fallbackScanMs += recorder.fallbackScanMs;
    const difference = recorder.commands.fetch.count - recorder.runtimeFetchObservations;
    measurement.unattributedFetches += Math.max(0, difference);
    measurement.unmatchedObservations += Math.max(0, -difference);
    for (const totals of Object.values(recorder.commands)) totals.ms = round(totals.ms);
    return {
      sequence: job.sequence,
      repositoryClass: job.repositoryClass,
      scenario: job.scenario,
      held: job.held,
      outcome,
      ...(failure === undefined ? {} : { failure }),
      verified: state.verified,
      arrivalMs: round(arrival - phaseStart),
      permitWaitMs: round(state.permitWaitMs),
      admissionWaitMs: round(state.admissionWaitMs),
      arrivalToAdmissionMs: state.arrivalToAdmissionMs === null ? null : round(state.arrivalToAdmissionMs),
      prepareMs: round(state.prepareMs),
      materializeMs: round(state.materializeMs),
      cleanupMs: state.cleanupMs === null ? null : round(state.cleanupMs),
      finishedMs: round(now() - phaseStart),
      lockWaitMs: state.lockWaitMs === null ? null : round(state.lockWaitMs),
      commands: recorder.commands,
      fetchObjectBytes: recorder.fetchObjectBytes,
      metadataCalls: recorder.metadataCalls,
      cacheEntryPresentAtStart: state.cacheEntryPresentAtStart,
      seedCopied: ctx.role === "ssh_resident" ? recorder.seedCopied : null,
      directFetchFallback: ctx.role === "local" ? recorder.directFetchFallback : null,
      footprint: state.footprint,
      measurementMs: round(recorder.measurementMs),
    };
  }
}

async function runPhase(
  ctx: RunContext,
  jobs: readonly JobPlan[],
  phase: "cold" | "warm",
  repeat: number,
): Promise<PhaseReport> {
  ctx.collector.reset();
  const plan: CapacityStep[] =
    ctx.capacity.lanes.length === 1
      ? [{ lanes: ctx.capacity.lanes[0]! }]
      : capacityPlan(ctx.capacity.lanes, jobs.length, ctx.options.zeroHoldMs);
  const timers: ReturnType<typeof setTimeout>[] = [];
  const capacitySteps: { atMs: number; lanes: number }[] = [];
  const before = await readCounters(ctx.runRoot, ctx.options.blockDevice);
  const sampler = startPeakSampler(ctx.runRoot, ctx.options.peakSampleMs);
  const start = now();
  let step = 0;
  let admitted = 0;
  const enter = (next: number): void => {
    step = next;
    const current = plan[step]!;
    capacitySteps.push({ atMs: Math.round(now() - start), lanes: current.lanes });
    gate.setLimit(current.lanes);
    if (current.holdMs !== undefined)
      timers.push(
        setTimeout(() => enter(advanceCapacity(plan, Math.min(step + 1, plan.length - 1), admitted)), current.holdMs),
      );
  };
  const gate = new AdjustableGate(0, () => {
    admitted += 1;
    const next = advanceCapacity(plan, step, admitted);
    if (next !== step) enter(next);
  });
  enter(advanceCapacity(plan, 0, admitted));
  const held: Held[] = [];
  const tally = emptyMeasurementTally();
  const results = await Promise.all(
    jobs.map((job) => runJob(ctx, job, `${phase[0]}${repeat}n${job.sequence}`, start, gate, held, tally)),
  );
  for (const timer of timers) clearTimeout(timer);
  const wallMs = Math.max(0, ...results.map((job) => job.finishedMs));
  const retainedAtPhaseEnd = await allocationSample(ctx.runRoot);
  // Every later job of the phase has finished: a held row must still be exactly what it prepared.
  const checkStart = now();
  const verdicts: HeldVerdict[] = [];
  for (const row of held) verdicts.push(await row.check());
  const heldIntegrity = summarizeHeldIntegrity(verdicts, now() - checkStart);
  const deferredStart = now();
  const heldCleanup = await releaseHeldRows(held);
  let eviction: PhaseReport["eviction"] = null;
  if (ctx.role !== "ssh_resident") {
    const evictStart = now();
    // Real retention: a fresh run evicts nothing, so this measures the scan only.
    const evicted = await evictInactiveRepositoryCaches(roots(ctx).controllerWorkspace, Date.now());
    eviction = { ms: Math.round((now() - evictStart) * 1_000) / 1_000, evicted };
  }
  const deferredCleanupMs = Math.round((now() - deferredStart) * 1_000) / 1_000;
  const peak = await sampler.stop();
  const after = await readCounters(ctx.runRoot, ctx.options.blockDevice);
  const summary = summarizePhase(results, wallMs);
  return {
    wallMs: Math.round(wallMs * 1_000) / 1_000,
    deferredCleanupMs,
    eviction,
    capacitySteps,
    summary,
    heldIntegrity,
    heldCleanup,
    retainedAtPhaseEnd,
    peak,
    platform: counterDelta(before, after, ctx.clockTicks),
    observations: ctx.collector.snapshot(),
    measurement: measurementReport(ctx.options.fetchBytes, tally, summary.measurementMs),
    ...(ctx.options.includeJobs ? { jobs: results } : {}),
  };
}

// ---------------------------------------------------------------------------
// Main

const UNKNOWNS = [
  "Git negotiation and pack payload are not separated: each fetch is timed as one command; fetchObjectBytes is receiving object-store growth, not wire bytes.",
  "fetchObjectBytes (default --fetch-bytes runtime) comes from the runtime's own fetch observation through each job's observation handle; the benchmark adds no scan. Each observed fetch costs two object-store directory scans inside the runtime's timed fetch phase, so fetch phase durations, prepareMs and wall time include them and they cannot be subtracted (count: measurement.runtimeFetchScans). A fetch the runtime does not observe is counted in measurement.unattributedFetches and makes fetchObjectBytes a lower bound (measurement.fetchObjectBytesComplete false). Growth is measured on the target store; a concurrent writer to the same store during the fetch would be included.",
  "--fetch-bytes benchmark keeps the runner's fallback scans around each fetch command for cross-checking; the runtime still scans, so every fetch is scanned twice. The fallback scans are excluded from net preparation and materialization timings, not from total elapsed time, SSH arrival-to-admission, runtime fetch observations or wall time. Unmatched runtime observations (e.g. cancellation before command launch) are reported separately.",
  "Local role: lock wait, fetch, verify and checkout come from createControllerWorktree's observation; per-job lockWaitMs sums the runtime's lock_wait phases (SSH: seed_lock_wait + writeback_lock_wait).",
  "Session setup and sandbox startup are not measured; every attempt stops after checkout verification.",
  "SSH checkout runs the resident's materializeVerifiedReviewCheckout; the custody ledger, supervisor, disk guard and journal admission around it are not exercised.",
  "Unexported module bounds (controller cache pack limit, resident source cache size/count/age limits, resident pack limit and cache wait) are not observable here; observedCommandLimits lists only bounds carried by actual command requests.",
  "SSH preparation admission mirrors DIRECT_HOST_PREPARATIONS/DIRECT_REPOSITORY_PREPARATIONS with a queue; the journal rejects with a capacity error instead.",
  "admissionWait is the wait at the lane gate only; for SSH it starts after permit wait and preparation. arrivalToAdmission is arrival to lane admission for every role (SSH: permit wait + preparation + lane wait). The job deadline (--job-timeout-ms) bounds lane, permit and evidence-slot waits and the SSH checkout; a job that times out before admission is never admitted, so admission-bounded capacity steps may not advance.",
  "Controller evidence role measures controller custody only; remote execution time is not simulated, so lanes are released right after evidence is released.",
  "Cleanup is direct removal, not quarantine-authorized custody reclaim.",
  "Platform I/O and descendant CPU counters are Linux-only and process-wide (all concurrent jobs, plus held-row checks and peak sampling); device deltas need --block-device and include unrelated activity on that device.",
  "Only the scratch filesystem is flushed (syncfs, Linux) before counters are read; other writers on that filesystem are included, and nothing is flushed on other platforms.",
  "Reflinked copies count as owned logical bytes in footprints and peaks. retainedAtPhaseEnd is a single sample; peak values are periodic samples (see each phase's peak.caveats).",
  "Held-row integrity is re-verified once, after every job of the phase finished and before deferred cleanup and eviction; damage done by deferred cleanup or eviction itself is not covered.",
  "Checkout verification and footprint scans run while the job holds its lane; they are excluded from net preparation and materialization timings (measurementMs, per phase measurement.excludedMs) but included in wall time and throughput. Use --no-footprint to reduce this.",
  "Fixture remotes hold every commit from the start; PR metadata responses are synthetic.",
];

/** Validate from the filesystem root down, before creating even a missing parent.
 * Sticky directories protect our entries in shared locations such as /tmp. */
async function scratchParent(path: string): Promise<string> {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error("Cannot verify scratch parent ownership");
  const missing: string[] = [];
  let existing = resolve(path);
  let canonical: string;
  while (true) {
    try {
      canonical = await realpath(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existing === "/") throw error;
      missing.push(basename(existing));
      existing = dirname(existing);
    }
  }
  let directory = "/";
  for (const part of canonical.split("/")) {
    directory = join(directory, part);
    const stat = await lstat(directory);
    if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o022 && !(stat.mode & 0o1000)))
      throw new Error("Unsafe scratch parent: use a private directory or a trusted sticky temporary directory");
  }
  for (const part of missing.reverse()) {
    directory = join(directory, part);
    await mkdir(directory, { mode: 0o700 });
  }
  return directory;
}

/**
 * Runs `body` in a fresh scratch directory this run owns: a unique `mkdtemp` child of
 * `parent` (default: the system temp dir). `parent` is never cleared; only the owned child is
 * removed afterwards, on success and failure alike, unless `keep` is set. The child path is
 * removed as created, so a symlinked `parent` resolves to its target without touching siblings.
 */
export async function withScratchRoot<T>(
  parent: string | undefined,
  keep: boolean,
  body: (root: string) => Promise<T>,
): Promise<T> {
  const base = await scratchParent(parent ?? tmpdir());
  const owned = await mkdtemp(join(base, "parang-bench-"));
  try {
    return await body(owned);
  } finally {
    if (!keep) await rm(owned, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const parsed = parseOptions(Bun.argv.slice(2));
  if (parsed === "help") {
    console.log(USAGE);
    return;
  }
  const options = parsed;
  const log = (message: string) => console.error(`[bench] ${message}`);
  await withScratchRoot(options.root, options.keep, async (root) => {
    log(`scratch ${root}${options.keep ? " (kept by --keep)" : ""}`);
    const home = await privateDirectory(join(root, "home"));
    const fixturesRoot = await privateDirectory(join(root, "fixtures"));
    let clockTicks: number | undefined;
    if (platform() === "linux") {
      // Read-only query, run inside the scratch home.
      const result = await bunCommandRunner({
        command: "getconf",
        args: ["CLK_TCK"],
        env: cleanEnvironment(home),
        cwd: home,
      }).catch(() => undefined);
      const value = Number(result?.stdout.trim());
      clockTicks = Number.isSafeInteger(value) && value > 0 ? value : undefined;
    }
    const windows = options.sets.includes("holdout_window") ? 2 : 1;
    const suites: { set: WorkloadSet; workload: Workload; window: number }[] = [];
    const development = buildSuite({
      seed: options.seed,
      namespace: "d",
      profile: options.profile,
      patterns: options.patterns,
      jobsPerWindow: options.jobs,
      windows,
      meanInterArrivalMs: options.interArrivalMs,
    });
    for (const workload of development) {
      if (options.sets.includes("development")) suites.push({ set: "development", workload, window: 0 });
      if (options.sets.includes("holdout_window")) suites.push({ set: "holdout_window", workload, window: 1 });
    }
    if (options.sets.includes("holdout_unseen"))
      for (const workload of buildSuite({
        seed: options.holdoutSeed,
        namespace: "h",
        profile: options.profile,
        patterns: options.patterns,
        jobsPerWindow: options.jobs,
        windows: 1,
        meanInterArrivalMs: options.interArrivalMs,
      }))
        suites.push({ set: "holdout_unseen", workload, window: 0 });

    const budget = { remaining: options.maxFixtureBytes };
    const fixtures = new Map<Workload, Map<number, FixtureRepository>>();
    const fixtureReport: unknown[] = [];
    for (const { workload } of suites) {
      if (fixtures.has(workload)) continue;
      const built = new Map<number, FixtureRepository>();
      for (const repo of workload.repositories)
        built.set(repo.index, await buildFixture(repo, fixturesRoot, home, budget));
      fixtures.set(workload, built);
      fixtureReport.push({
        namespace: workload.spec.namespace,
        pattern: workload.spec.pattern,
        seed: workload.spec.seed,
        repositories: [...built.values()].map((fixture) => ({
          index: fixture.plan.index,
          repositoryClass: fixture.plan.repositoryClass,
          content: fixture.plan.content,
          packing: fixture.plan.packing,
          commits: fixture.commits.length,
          pullRequests: fixture.plan.pulls.length,
          packBytes: fixture.packBytes,
          buildMs: Math.round(fixture.buildMs),
        })),
      });
      log(`fixtures ${workload.spec.namespace} (${workload.repositories.length} repositories)`);
    }

    const capacities: Capacity[] = options.lanes.map((lanes) => ({ label: `lanes=${lanes}`, lanes: [lanes] }));
    if (options.schedule) capacities.push({ label: `schedule=${options.schedule.join(",")}`, lanes: options.schedule });
    const runs: {
      key: Record<string, string | number>;
      refsDigest: string;
      jobs: number;
      cold: PhaseReport;
      warm: PhaseReport;
    }[] = [];
    const collector = createSourceObservationCollector();
    const limits: LimitTally = new Map();
    const runner = instrumentedRunner(limits);
    let runIndex = 0;
    for (const { set, workload, window } of suites) {
      const jobs = workload.jobs.filter((job) => job.window === window);
      const built = fixtures.get(workload)!;
      // Identifies the exact replayed refs, so repeats are compared only on matching inputs.
      const refsDigest = createHash("sha256")
        .update(
          JSON.stringify(
            jobs.map((job) => [
              job.sequence,
              job.arrivalOffsetMs,
              built.get(job.repository)!.plan.nodeId,
              job.pullRequest,
              built.get(job.repository)!.commits[job.head],
              built.get(job.repository)!.commits[job.base],
              job.scenario,
              job.held,
            ]),
          ),
        )
        .digest("hex");
      for (const role of options.roles)
        for (const capacity of capacities)
          for (let repeat = 0; repeat < options.repeats; repeat += 1) {
            const runRoot = await privateDirectory(join(root, "runs", `run${runIndex++}`));
            for (const directory of ["controller", "resident/source-cache", "resident/evidence", "resident/workspaces"])
              await privateDirectory(join(runRoot, directory));
            const ctx: RunContext = {
              options,
              role,
              capacity,
              fixtures: fixtures.get(workload)!,
              runRoot,
              home,
              collector,
              runner,
              limits,
              evidenceSlots: new ControllerEvidenceSlots(),
              permits: new PreparationPermits(DIRECT_HOST_PREPARATIONS, DIRECT_REPOSITORY_PREPARATIONS),
              clockTicks,
            };
            log(`${set} ${workload.spec.pattern} ${role} ${capacity.label} repeat ${repeat}`);
            const cold = await runPhase(ctx, jobs, "cold", repeat);
            const warm = await runPhase(ctx, jobs, "warm", repeat);
            runs.push({
              key: {
                set,
                workload: workload.spec.namespace,
                pattern: workload.spec.pattern,
                role,
                capacity: capacity.label,
                repeat,
              },
              refsDigest,
              jobs: jobs.length,
              cold,
              warm,
            });
            if (!options.keep) await rm(runRoot, { recursive: true, force: true });
          }
    }
    // Repeats of one configuration, compared separately for cold and warm caches.
    const groups = new Map<string, typeof runs>();
    for (const run of runs) {
      const { repeat: _repeat, ...configuration } = run.key;
      const id = JSON.stringify(configuration);
      groups.set(id, [...(groups.get(id) ?? []), run]);
    }
    const sample = (run: (typeof runs)[number], phase: PhaseReport): RepeatSample => ({
      repeat: Number(run.key.repeat),
      refsDigest: run.refsDigest,
      wallMs: phase.wallMs,
      summary: phase.summary,
      peak: {
        allocatedBytes: phase.peak.allocatedBytes?.peak ?? null,
        inodes: phase.peak.inodes?.peak ?? null,
        processRssBytes: phase.peak.processRssBytes?.peak ?? null,
        descendantRssBytes: phase.peak.descendantRssBytes?.peak ?? null,
      },
    });
    const repeatComparisons = [...groups.values()].map((group) => {
      const { repeat: _repeat, ...configuration } = group[0]!.key;
      return {
        key: configuration,
        cold: compareRepeats(group.map((run) => sample(run, run.cold))),
        warm: compareRepeats(group.map((run) => sample(run, run.warm))),
      };
    });
    const acceptance = acceptanceFailures(runs.flatMap((run) => [run.cold, run.warm]));
    const phases = runs.flatMap((run) => [run.cold.measurement, run.warm.measurement]);
    const total = (pick: (phase: MeasurementReport) => number) =>
      Math.round(phases.reduce((sum, phase) => sum + pick(phase), 0) * 1_000) / 1_000;
    // Totals over every phase; per-phase values are in runs[].cold/warm.measurement.
    const measurementOverhead = {
      fetchBytesSource: options.fetchBytes,
      fetchCommands: total((phase) => phase.fetchCommands),
      runtimeFetchScans: total((phase) => phase.runtimeFetchScans),
      runtimeFetchScansIncludedInTimings: true,
      unattributedFetches: total((phase) => phase.unattributedFetches),
      unmatchedObservations: total((phase) => phase.unmatchedObservations),
      fallbackFetchScans: total((phase) => phase.fallbackFetchScans),
      fallbackScanMs: total((phase) => phase.fallbackScanMs),
      excludedMs: total((phase) => phase.excludedMs),
      peakSampleMs: options.peakSampleMs,
      footprintScans: options.footprint,
    };
    if (measurementOverhead.unattributedFetches > 0)
      log(
        `${measurementOverhead.unattributedFetches} fetch commands had no runtime observation; fetchObjectBytes is a lower bound`,
      );
    const observedCommandLimits = [...limits.values()].sort(
      (left, right) => left.role.localeCompare(right.role) || right.count - left.count,
    );
    const report = {
      schema: "parang.source-benchmark.v2",
      generatedAt: new Date().toISOString(),
      parang: { version: parangVersion(), revision: parangRevision() ?? null },
      environment: {
        platform: platform(),
        arch: arch(),
        kernel: release(),
        cpus: cpus().length,
        cpuModel: cpus()[0]?.model ?? null,
        totalMemoryBytes: totalmem(),
        bun: Bun.version,
        git: await git(home, undefined, ["--version"]),
        filesystem: await filesystemType(root),
        reflink: await reflinkSupported(root),
        processIoCounters: platform() === "linux",
        // Runtime-reported ru_maxrss (kilobytes) of this process over its lifetime; Git children are not included.
        peakSelfRssBytes: typeof process.resourceUsage === "function" ? process.resourceUsage().maxRSS * 1_024 : null,
      },
      configuration: { ...options, root: undefined, out: undefined },
      limits: {
        controllerEvidenceSlots: CONTROLLER_EVIDENCE_SLOTS,
        directHostPreparations: DIRECT_HOST_PREPARATIONS,
        directRepositoryPreparations: DIRECT_REPOSITORY_PREPARATIONS,
        maxFixtureBytes: options.maxFixtureBytes,
        fixtureBytesUsed: options.maxFixtureBytes - budget.remaining,
        unobservable: [
          "controller repository cache pack limit",
          "resident source cache maxRepositories/maxBytes/maxAgeMs",
          "resident cache pack limit and lock wait",
        ],
        observedCommandLimits,
      },
      fixtures: fixtureReport,
      acceptance,
      repeatComparisons,
      measurementOverhead,
      runs,
      unknowns: UNKNOWNS,
    };
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (options.out === undefined) process.stdout.write(text);
    else await writeFile(options.out, text);
    if (acceptance.total > 0) {
      log(
        `acceptance failed: ${acceptance.failedJobs} failed jobs, ${acceptance.verificationFailures} verification failures, ` +
          `${acceptance.contaminatedHeld} contaminated held rows, ${acceptance.heldCheckErrors} held-check errors, ` +
          `${acceptance.heldUnchecked} unchecked held rows, ${acceptance.heldCleanupFailures} failed held releases, ` +
          `${acceptance.heldUncleaned} unreleased held rows`,
      );
      process.exitCode = 1;
    }
  });
}

if (import.meta.main) await main();
