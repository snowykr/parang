/**
 * Deterministic synthetic workloads for the source-preparation benchmark (#382).
 *
 * Everything here is pure: seeded generation of repository histories and job
 * arrival sequences, the `git fast-import` stream that materializes a
 * repository plan, admission gates, capacity schedules and result summaries.
 * Nothing is derived from observed installations; the same seed always yields
 * the same identities, commits and arrival order.
 */

// ---------------------------------------------------------------------------
// Seeded randomness

/** FNV-1a over the textual parts; a stable 32-bit seed for derived streams. */
export function hashSeed(...parts: readonly (string | number)[]): number {
  let hash = 0x811c9dc5;
  for (const part of parts) {
    const text = `${typeof part}:${part}|`;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return hash >>> 0;
}

export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform integer in [0, maxExclusive). */
  int(maxExclusive: number): number;
  /** Uniform integer in [min, max]. */
  range(min: number, max: number): number;
}

/** mulberry32: small, fast and fully reproducible across platforms. */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (maxExclusive) => {
      if (!Number.isSafeInteger(maxExclusive) || maxExclusive < 1) throw new RangeError("Invalid random bound");
      return Math.floor(next() * maxExclusive);
    },
    range: (min, max) => {
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min)
        throw new RangeError("Invalid random range");
      return min + Math.floor(next() * (max - min + 1));
    },
  };
}

function pickWeighted<T extends string>(rng: Rng, weights: Readonly<Record<T, number>>, allowed: readonly T[]): T {
  const total = allowed.reduce((sum, key) => sum + weights[key], 0);
  if (!(total > 0)) return allowed[0]!;
  let roll = rng.next() * total;
  for (const key of allowed) {
    roll -= weights[key];
    if (roll < 0) return key;
  }
  return allowed.at(-1)!;
}

/** Zipf rank in [0, count) with exponent `skew`; rank 0 is the most popular. */
function zipf(rng: Rng, count: number, skew: number): number {
  let total = 0;
  for (let rank = 1; rank <= count; rank += 1) total += 1 / rank ** skew;
  let roll = rng.next() * total;
  for (let rank = 1; rank <= count; rank += 1) {
    roll -= 1 / rank ** skew;
    if (roll < 0) return rank - 1;
  }
  return count - 1;
}

// ---------------------------------------------------------------------------
// Workload model

export const REPOSITORY_CLASSES = ["small", "medium", "large", "very_large"] as const;
export type RepositoryClass = (typeof REPOSITORY_CLASSES)[number];

interface ClassProfile {
  readonly files: readonly [number, number];
  readonly fileBytes: readonly [number, number];
  readonly baseHistory: readonly [number, number];
}

/** Synthetic size bands. They are generator inputs, not targets derived from any installation. */
export const REPOSITORY_CLASS_PROFILES: Readonly<Record<RepositoryClass, ClassProfile>> = {
  small: { files: [30, 150], fileBytes: [256, 2_048], baseHistory: [2, 6] },
  medium: { files: [300, 900], fileBytes: [512, 4_096], baseHistory: [3, 8] },
  large: { files: [1_500, 3_000], fileBytes: [1_024, 6_144], baseHistory: [3, 8] },
  very_large: { files: [6_000, 10_000], fileBytes: [2_048, 8_192], baseHistory: [2, 4] },
};

export const WORKLOAD_PATTERNS = ["uniform", "skew", "hot_one_hit", "stream", "cycle", "reversal"] as const;
export type WorkloadPattern = (typeof WORKLOAD_PATTERNS)[number];

export const SCENARIOS = [
  "new_pr",
  "incremental",
  "force_push",
  "large_delta",
  "disjoint_merge",
  "base_advanced",
  "retry",
] as const;
export type Scenario = (typeof SCENARIOS)[number];

export const WORKLOAD_SETS = ["development", "holdout_window", "holdout_unseen"] as const;
export type WorkloadSet = (typeof WORKLOAD_SETS)[number];

/** Text compresses well; noise is printable but close to incompressible for zlib. */
export type ContentKind = "text" | "noise";
/** `fast-import` keeps the importer's pack; `repacked` runs one full repack. */
export type Packing = "fast-import" | "repacked";

export type CommitOp =
  | { readonly id: number; readonly kind: "root"; readonly files: number }
  | {
      readonly id: number;
      readonly kind: "change";
      readonly parent: number;
      readonly modify: number;
      readonly add: number;
      readonly remove: number;
    }
  | { readonly id: number; readonly kind: "orphan"; readonly files: number }
  | {
      readonly id: number;
      readonly kind: "merge";
      readonly parent: number;
      readonly merge: number;
      readonly modify: number;
    };

export interface PullPlan {
  readonly number: number;
  /** Commit ID of the base branch this PR currently targets. */
  base: number;
  readonly revisions: number[];
}

export interface RepositoryPlan {
  readonly index: number;
  readonly owner: string;
  readonly name: string;
  readonly nodeId: string;
  readonly seed: number;
  readonly repositoryClass: RepositoryClass;
  readonly fileBytes: number;
  readonly content: ContentKind;
  readonly packing: Packing;
  readonly commits: CommitOp[];
  /** Base branch commits in order; the last is the base branch tip. */
  readonly baseHistory: number[];
  readonly pulls: PullPlan[];
}

export interface JobPlan {
  readonly sequence: number;
  readonly window: number;
  /** Milliseconds after the start of its window. */
  readonly arrivalOffsetMs: number;
  readonly repository: number;
  readonly repositoryClass: RepositoryClass;
  readonly pullRequest: number;
  readonly head: number;
  readonly base: number;
  readonly scenario: Scenario;
  /** The attempt keeps its custody (checkout or evidence) until the end of the phase. */
  readonly held: boolean;
}

export interface WorkloadSpec {
  readonly name: string;
  readonly seed: number;
  /** Identity namespace; distinct namespaces never share repository names. */
  readonly namespace: string;
  readonly pattern: WorkloadPattern;
  /** Repositories for fixed-population patterns; `stream` and `hot_one_hit` grow on demand. */
  readonly repositories: number;
  readonly jobsPerWindow: number;
  readonly windows: number;
  readonly skew: number;
  readonly classWeights: Readonly<Record<RepositoryClass, number>>;
  readonly scenarioWeights: Readonly<Record<Scenario, number>>;
  readonly heldProbability: number;
  readonly baseAdvanceProbability: number;
  readonly meanInterArrivalMs: number;
}

export interface Workload {
  readonly spec: WorkloadSpec;
  readonly repositories: readonly RepositoryPlan[];
  readonly jobs: readonly JobPlan[];
}

export const DEFAULT_SCENARIO_WEIGHTS: Readonly<Record<Scenario, number>> = {
  new_pr: 0.25,
  incremental: 0.3,
  force_push: 0.1,
  large_delta: 0.08,
  disjoint_merge: 0.05,
  base_advanced: 0.1,
  retry: 0.12,
};

export const BENCHMARK_OWNER = "parangbench";
export const MAX_JOBS_PER_WINDOW = 2_000;
export const MAX_WINDOWS = 8;
export const MAX_REPOSITORIES = 512;

function assertInteger(value: number, min: number, max: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(`${name} must be an integer in [${min}, ${max}]`);
}

function assertFinite(value: number, min: number, max: number, name: string): void {
  if (!Number.isFinite(value) || value < min || value > max)
    throw new RangeError(`${name} must be a finite number in [${min}, ${max}]`);
}

export function validateWorkloadSpec(spec: WorkloadSpec): void {
  if (!/^[a-z0-9]{1,16}$/.test(spec.namespace)) throw new RangeError("namespace must be 1-16 lowercase alphanumerics");
  assertInteger(spec.seed, 0, 0xffffffff, "seed");
  assertInteger(spec.repositories, 1, MAX_REPOSITORIES, "repositories");
  assertInteger(spec.jobsPerWindow, 1, MAX_JOBS_PER_WINDOW, "jobsPerWindow");
  assertInteger(spec.windows, 1, MAX_WINDOWS, "windows");
  // Reserve repository zero for hot draws; every other draw can require a new repository.
  if (spec.pattern === "hot_one_hit" && spec.jobsPerWindow * spec.windows >= MAX_REPOSITORIES)
    throw new RangeError(
      `hot_one_hit supports at most ${MAX_REPOSITORIES} repositories; use --jobs ${Math.floor((MAX_REPOSITORIES - 1) / spec.windows)} or fewer for ${spec.windows} window(s)`,
    );
  assertFinite(spec.skew, 0, 4, "skew");
  assertFinite(spec.heldProbability, 0, 1, "heldProbability");
  assertFinite(spec.baseAdvanceProbability, 0, 1, "baseAdvanceProbability");
  assertFinite(spec.meanInterArrivalMs, 0, 60_000, "meanInterArrivalMs");
  if (!WORKLOAD_PATTERNS.includes(spec.pattern)) throw new RangeError("Unknown workload pattern");
  for (const key of REPOSITORY_CLASSES) assertFinite(spec.classWeights[key], 0, 1_000, `classWeights.${key}`);
  if (!REPOSITORY_CLASSES.some((key) => spec.classWeights[key] > 0))
    throw new RangeError("No repository class enabled");
  for (const key of SCENARIOS) assertFinite(spec.scenarioWeights[key], 0, 1_000, `scenarioWeights.${key}`);
  if (spec.scenarioWeights.new_pr <= 0) throw new RangeError("new_pr weight must be positive");
}

/** Counts files exactly as `fastImportStream` applies the operations. */
function fileCountAfter(op: CommitOp, counts: ReadonlyMap<number, number>): number {
  switch (op.kind) {
    case "root":
    case "orphan":
      return op.files;
    case "change": {
      const parent = counts.get(op.parent)!;
      const removed = Math.min(op.remove, Math.max(0, parent - 1));
      return parent - removed + op.add;
    }
    case "merge":
      return counts.get(op.parent)! + counts.get(op.merge)!;
  }
}

/** Generates repositories, PR histories and the arrival sequence for every window. */
export function generateWorkload(spec: WorkloadSpec): Workload {
  validateWorkloadSpec(spec);
  const rng = createRng(hashSeed("workload", spec.seed, spec.namespace, spec.pattern));
  const repositories: RepositoryPlan[] = [];
  const counts: Map<number, number>[] = [];
  const jobs: JobPlan[] = [];
  const enabledClasses = REPOSITORY_CLASSES.filter((key) => spec.classWeights[key] > 0);

  const addCommit = (repo: RepositoryPlan, op: CommitOp): number => {
    repo.commits.push(op);
    counts[repo.index]!.set(op.id, fileCountAfter(op, counts[repo.index]!));
    return op.id;
  };
  const nextId = (repo: RepositoryPlan): number => repo.commits.length;
  const change = (repo: RepositoryPlan, parent: number, modify: number, add: number, remove: number): number =>
    addCommit(repo, { id: nextId(repo), kind: "change", parent, modify, add, remove });
  const advanceBase = (repo: RepositoryPlan): number => {
    const id = change(repo, repo.baseHistory.at(-1)!, rng.range(1, 10), rng.range(0, 2), rng.range(0, 1));
    repo.baseHistory.push(id);
    return id;
  };

  const ensureRepository = (index: number): RepositoryPlan => {
    if (index >= MAX_REPOSITORIES) throw new RangeError("Workload needs more repositories than allowed");
    while (repositories.length <= index) {
      const repositoryIndex = repositories.length;
      const repositoryClass = pickWeighted(rng, spec.classWeights, enabledClasses);
      const profile = REPOSITORY_CLASS_PROFILES[repositoryClass];
      const repo: RepositoryPlan = {
        index: repositoryIndex,
        owner: BENCHMARK_OWNER,
        name: `${spec.namespace}-r${repositoryIndex}`,
        nodeId: `R_${spec.namespace}${repositoryIndex}`,
        seed: hashSeed("repository", spec.seed, spec.namespace, repositoryIndex),
        repositoryClass,
        fileBytes: rng.range(profile.fileBytes[0], profile.fileBytes[1]),
        content: rng.next() < 0.7 ? "text" : "noise",
        packing: rng.next() < 0.5 ? "fast-import" : "repacked",
        commits: [],
        baseHistory: [],
        pulls: [],
      };
      repositories.push(repo);
      counts.push(new Map());
      repo.baseHistory.push(
        addCommit(repo, { id: 0, kind: "root", files: rng.range(profile.files[0], profile.files[1]) }),
      );
      const history = rng.range(profile.baseHistory[0], profile.baseHistory[1]);
      for (let step = 0; step < history; step += 1) advanceBase(repo);
    }
    return repositories[index]!;
  };

  let unusedRepository = 1;
  const total = spec.jobsPerWindow * spec.windows;
  const burst = Math.max(1, Math.round(spec.jobsPerWindow / spec.repositories));
  const pick = (global: number, local: number): number => {
    switch (spec.pattern) {
      case "uniform":
        return rng.int(spec.repositories);
      case "skew":
        return zipf(rng, spec.repositories, spec.skew);
      case "cycle":
        return local % spec.repositories;
      case "reversal": {
        const rank = zipf(rng, spec.repositories, spec.skew);
        return local < Math.ceil(spec.jobsPerWindow / 2) ? rank : spec.repositories - 1 - rank;
      }
      case "stream":
        return Math.floor(global / burst);
      case "hot_one_hit":
        // Repository 0 is hot; every other job reaches a repository never seen before.
        return rng.next() < 0.5 ? 0 : unusedRepository++;
    }
  };

  for (let global = 0; global < total; global += 1) {
    const window = Math.floor(global / spec.jobsPerWindow);
    const local = global % spec.jobsPerWindow;
    const repo = ensureRepository(pick(global, local));
    if (rng.next() < spec.baseAdvanceProbability) advanceBase(repo);
    const previous = jobs.filter((job) => job.repository === repo.index);
    const allowed = SCENARIOS.filter((scenario) => {
      if (scenario === "new_pr") return true;
      if (scenario === "retry") return previous.length > 0;
      return repo.pulls.length > 0;
    });
    const scenario = pickWeighted(rng, spec.scenarioWeights, allowed);
    let pull: PullPlan;
    let head: number;
    let base: number;
    if (scenario === "retry") {
      const earlier = previous[rng.int(previous.length)]!;
      pull = repo.pulls.find((candidate) => candidate.number === earlier.pullRequest)!;
      head = earlier.head;
      base = earlier.base;
    } else if (scenario === "new_pr") {
      pull = { number: repo.pulls.length + 1, base: repo.baseHistory.at(-1)!, revisions: [] };
      repo.pulls.push(pull);
      head = change(repo, pull.base, rng.range(1, 12), rng.range(0, 3), rng.range(0, 1));
      pull.revisions.push(head);
      base = pull.base;
    } else {
      pull = repo.pulls[rng.int(repo.pulls.length)]!;
      const last = pull.revisions.at(-1)!;
      const files = counts[repo.index]!.get(last)!;
      switch (scenario) {
        case "incremental":
          head = change(repo, last, rng.range(1, 8), rng.range(0, 2), rng.range(0, 1));
          break;
        case "force_push":
          head = change(repo, pull.base, rng.range(1, 12), rng.range(0, 3), rng.range(0, 1));
          break;
        case "large_delta":
          head = change(
            repo,
            last,
            Math.floor(files * (0.25 + rng.next() * 0.25)),
            Math.max(1, Math.ceil(files * 0.05)),
            rng.range(0, 3),
          );
          break;
        case "disjoint_merge": {
          const orphan = addCommit(repo, { id: nextId(repo), kind: "orphan", files: rng.range(20, 200) });
          head = addCommit(repo, {
            id: nextId(repo),
            kind: "merge",
            parent: last,
            merge: orphan,
            modify: rng.range(0, 2),
          });
          break;
        }
        case "base_advanced":
          pull.base = repo.baseHistory.at(-1) === pull.base ? advanceBase(repo) : repo.baseHistory.at(-1)!;
          head = last;
          break;
        default:
          throw new Error("Unhandled scenario");
      }
      if (head !== last) pull.revisions.push(head);
      base = pull.base;
    }
    const lastArrival = jobs.at(-1);
    const gap = spec.meanInterArrivalMs === 0 ? 0 : Math.round(-Math.log(1 - rng.next()) * spec.meanInterArrivalMs);
    jobs.push({
      sequence: global,
      window,
      arrivalOffsetMs: local === 0 || lastArrival === undefined ? 0 : lastArrival.arrivalOffsetMs + gap,
      repository: repo.index,
      repositoryClass: repo.repositoryClass,
      pullRequest: pull.number,
      head,
      base,
      scenario,
      held: rng.next() < spec.heldProbability,
    });
  }
  return { spec, repositories, jobs };
}

export type BenchmarkProfile = "quick" | "full";

export interface SuiteOptions {
  readonly seed: number;
  readonly namespace: string;
  readonly profile: BenchmarkProfile;
  readonly patterns: readonly WorkloadPattern[];
  readonly jobsPerWindow: number;
  readonly windows: number;
  readonly meanInterArrivalMs: number;
}

/** Random repository counts and skew per pattern, so no single mix is tuned against. */
export function buildSuite(options: SuiteOptions): Workload[] {
  const rng = createRng(hashSeed("suite", options.seed, options.namespace));
  const classWeights: Record<RepositoryClass, number> =
    options.profile === "quick"
      ? { small: 3, medium: 1, large: 0, very_large: 0 }
      : { small: 4, medium: 3, large: 1, very_large: 0.25 };
  return options.patterns.map((pattern, index) =>
    generateWorkload({
      name: `${pattern}`,
      seed: hashSeed("suite-workload", options.seed, index),
      namespace: `${options.namespace}${index}`,
      pattern,
      repositories: options.profile === "quick" ? rng.range(3, 6) : rng.range(4, 24),
      jobsPerWindow: options.jobsPerWindow,
      windows: options.windows,
      skew: 0.8 + rng.next() * 0.8,
      classWeights,
      scenarioWeights: DEFAULT_SCENARIO_WEIGHTS,
      heldProbability: 0.1,
      baseAdvanceProbability: 0.15,
      meanInterArrivalMs: options.meanInterArrivalMs,
    }),
  );
}

// ---------------------------------------------------------------------------
// Repository content and the fast-import stream

const WORDS = [
  "alpha",
  "branch",
  "commit",
  "delta",
  "export",
  "fetch",
  "graph",
  "header",
  "index",
  "journal",
  "kernel",
  "lambda",
  "merge",
  "node",
  "object",
  "packet",
  "query",
  "review",
  "source",
  "tree",
  "update",
  "value",
  "worker",
  "yield",
  "zone",
  "buffer",
  "cache",
  "digest",
  "event",
  "filter",
  "guard",
  "handle",
  "import",
  "join",
  "key",
  "lease",
  "module",
  "number",
  "option",
  "policy",
  "queue",
  "record",
  "schema",
  "token",
  "unit",
  "vector",
  "window",
  "extent",
  "async",
  "bound",
  "client",
  "driver",
  "engine",
  "factor",
  "global",
  "hash",
  "input",
  "label",
  "metric",
  "notice",
  "output",
  "parser",
  "result",
  "status",
];
const NOISE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Stable per-path size in [0.5, 1.5) x the repository's file size. */
export function fileSize(repo: Pick<RepositoryPlan, "seed" | "fileBytes">, path: string): number {
  return Math.max(32, Math.round(repo.fileBytes * (0.5 + (hashSeed(repo.seed, "size", path) % 1_000) / 1_000)));
}

/** ASCII content, unique per (repository, path, version). */
export function fileContent(
  repo: Pick<RepositoryPlan, "seed" | "fileBytes" | "content">,
  path: string,
  version: number,
): string {
  const size = fileSize(repo, path);
  const rng = createRng(hashSeed(repo.seed, "content", path, version));
  const parts: string[] = [`${path} v${version}\n`];
  let length = parts[0]!.length;
  while (length < size) {
    let line = "";
    if (repo.content === "text") {
      while (line.length < 60) line += `${WORDS[rng.int(WORDS.length)]} `;
    } else {
      for (let column = 0; column < 76; column += 1) line += NOISE[rng.int(NOISE.length)];
    }
    line += "\n";
    parts.push(line);
    length += line.length;
  }
  return parts.join("").slice(0, size);
}

const AUTHOR = "Parang Bench <bench@example.invalid>";
/** Fixed commit time base; each commit adds its own ID in seconds. */
export const FIXTURE_EPOCH_SECONDS = 1_767_225_600;

/** Commit marks are `id + 1`; blob marks follow every commit mark. */
export function commitMark(id: number): number {
  return id + 1;
}

/** Refs the fixture publishes for one repository plan, by name to commit ID. */
export function fixtureRefs(repo: RepositoryPlan): Map<string, number> {
  const refs = new Map<string, number>([["refs/heads/main", repo.baseHistory.at(-1)!]]);
  for (const pull of repo.pulls) {
    refs.set(`refs/pull/${pull.number}/head`, pull.revisions.at(-1)!);
    // Older PR revisions (force-pushed or superseded) stay fetchable, as on the hosting service.
    for (const revision of pull.revisions) refs.set(`refs/bench/revision/${revision}`, revision);
  }
  for (const base of repo.baseHistory) refs.set(`refs/bench/base/${base}`, base);
  return refs;
}

function choose(rng: Rng, items: readonly string[], count: number): string[] {
  const pool = [...items];
  const chosen: string[] = [];
  for (let index = 0; index < count && pool.length > 0; index += 1) {
    const at = index + rng.int(pool.length - index);
    [pool[index], pool[at]] = [pool[at]!, pool[index]!];
    chosen.push(pool[index]!);
  }
  return chosen;
}

const basePath = (index: number): string => `src/d${Math.floor(index / 50)}/f${index}.txt`;

/**
 * Yields a complete `git fast-import` stream (with `--date-format=raw`).
 * Commits go to a scratch ref; published refs are reset to their marks at the end.
 * `maxBlobBytes` bounds the generated content so a bad option fails before filling a disk.
 */
export function* fastImportStream(
  repo: RepositoryPlan,
  options: { readonly maxBlobBytes?: number } = {},
): Generator<string> {
  const limit = options.maxBlobBytes ?? Number.POSITIVE_INFINITY;
  let blobBytes = 0;
  let nextMark = repo.commits.length + 1;
  const trees = new Map<number, Map<string, number>>();
  const versions = new Map<string, number>();
  const scratch = "refs/bench/scratch";
  const blob = function* (path: string): Generator<string, number> {
    const version = (versions.get(path) ?? -1) + 1;
    versions.set(path, version);
    const content = fileContent(repo, path, version);
    blobBytes += content.length;
    if (blobBytes > limit) throw new RangeError("Fixture content exceeds the configured byte limit");
    const mark = nextMark++;
    yield `blob\nmark :${mark}\ndata ${content.length}\n${content}\n`;
    return mark;
  };
  for (const op of repo.commits) {
    const rng = createRng(hashSeed(repo.seed, "commit", op.id));
    let parent: Map<string, number> | undefined;
    let tree: Map<string, number>;
    switch (op.kind) {
      case "root":
      case "orphan":
        tree = new Map();
        for (let index = 0; index < op.files; index += 1) {
          const path = op.kind === "root" ? basePath(index) : `vendor/o${op.id}/f${index}.txt`;
          tree.set(path, yield* blob(path));
        }
        break;
      case "change": {
        parent = trees.get(op.parent)!;
        tree = new Map(parent);
        const removed = choose(rng, [...tree.keys()], Math.min(op.remove, Math.max(0, tree.size - 1)));
        for (const path of removed) tree.delete(path);
        for (const path of choose(rng, [...tree.keys()], op.modify)) tree.set(path, yield* blob(path));
        for (let index = 0; index < op.add; index += 1) {
          const path = `src/c${op.id}/f${index}.txt`;
          tree.set(path, yield* blob(path));
        }
        break;
      }
      case "merge": {
        parent = trees.get(op.parent)!;
        tree = new Map(parent);
        for (const [path, mark] of trees.get(op.merge)!) tree.set(path, mark);
        for (const path of choose(rng, [...parent.keys()], op.modify)) tree.set(path, yield* blob(path));
        break;
      }
      default:
        throw new Error("Unhandled commit operation");
    }
    trees.set(op.id, tree);
    const message = `bench ${repo.name} ${op.kind} ${op.id}\n`;
    const when = `${FIXTURE_EPOCH_SECONDS + op.id} +0000`;
    let header = op.kind === "root" || op.kind === "orphan" ? `reset ${scratch}\n` : "";
    header += `commit ${scratch}\nmark :${commitMark(op.id)}\nauthor ${AUTHOR} ${when}\ncommitter ${AUTHOR} ${when}\n`;
    header += `data ${message.length}\n${message}`;
    if (op.kind === "change" || op.kind === "merge") header += `from :${commitMark(op.parent)}\n`;
    if (op.kind === "merge") header += `merge :${commitMark(op.merge)}\n`;
    const lines: string[] = [header];
    for (const [path, mark] of tree) if (parent?.get(path) !== mark) lines.push(`M 100644 :${mark} ${path}\n`);
    if (parent) for (const path of parent.keys()) if (!tree.has(path)) lines.push(`D ${path}\n`);
    lines.push("\n");
    yield lines.join("");
  }
  for (const [ref, id] of fixtureRefs(repo)) yield `reset ${ref}\nfrom :${commitMark(id)}\n\n`;
}

// ---------------------------------------------------------------------------
// Admission and capacity

/** FIFO gate whose limit may change while waiters queue; lowering it never preempts holders. */
export class AdjustableGate {
  #limit: number;
  #active = 0;
  readonly #waiters: (() => void)[] = [];

  #draining = false;

  constructor(
    limit: number,
    private readonly onAdmit?: () => void,
  ) {
    assertInteger(limit, 0, 1_024, "gate limit");
    this.#limit = limit;
  }

  get active(): number {
    return this.#active;
  }

  get waiting(): number {
    return this.#waiters.length;
  }

  get limit(): number {
    return this.#limit;
  }

  setLimit(limit: number): void {
    assertInteger(limit, 0, 1_024, "gate limit");
    this.#limit = limit;
    this.#drain();
  }

  /** An aborted `signal` rejects with its reason and leaves the queue; it is never granted afterwards. */
  acquire(signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const grant = (): void => {
        signal?.removeEventListener("abort", abort);
        resolve(this.#release());
      };
      const abort = (): void => {
        const index = this.#waiters.indexOf(grant);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.#waiters.push(grant);
      this.#drain();
    });
  }

  #release(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active -= 1;
      this.#drain();
    };
  }

  #drain(): void {
    // A grant can change the limit synchronously. Apply it before granting
    // the next waiter, without recursively draining from setLimit().
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#active < this.#limit && this.#waiters.length > 0) {
        this.#active += 1;
        this.#waiters.shift()!();
        this.onAdmit?.();
      }
    } finally {
      this.#draining = false;
    }
  }
}

/**
 * Host-wide and per-repository preparation permits. The first waiting request
 * whose repository has room is granted, so one busy repository cannot block another.
 */
export class PreparationPermits {
  readonly #active = new Map<string, number>();
  readonly #waiters: { readonly key: string; readonly grant: () => void }[] = [];
  #total = 0;

  constructor(
    readonly hostLimit: number,
    readonly repositoryLimit: number,
  ) {
    assertInteger(hostLimit, 1, 1_024, "host limit");
    assertInteger(repositoryLimit, 1, 1_024, "repository limit");
  }

  get total(): number {
    return this.#total;
  }

  /** An aborted `signal` rejects with its reason and leaves the queue; it is never granted afterwards. */
  acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const waiter = {
        key,
        grant: (): void => {
          signal?.removeEventListener("abort", abort);
          resolve(this.#release(key));
        },
      };
      const abort = (): void => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.#waiters.push(waiter);
      this.#drain();
    });
  }

  #release(key: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#total -= 1;
      const remaining = this.#active.get(key)! - 1;
      if (remaining === 0) this.#active.delete(key);
      else this.#active.set(key, remaining);
      this.#drain();
    };
  }

  #drain(): void {
    for (let index = 0; index < this.#waiters.length && this.#total < this.hostLimit; ) {
      const waiter = this.#waiters[index]!;
      const used = this.#active.get(waiter.key) ?? 0;
      if (used >= this.repositoryLimit) {
        index += 1;
        continue;
      }
      this.#waiters.splice(index, 1);
      this.#total += 1;
      this.#active.set(waiter.key, used + 1);
      waiter.grant();
    }
  }
}

export interface CapacityStep {
  readonly lanes: number;
  /** A non-final, nonzero step ends once this many jobs have been admitted in total. */
  readonly untilAdmitted?: number;
  /** A zero step ends after this wall-clock hold. */
  readonly holdMs?: number;
}

/** Parses `10,2,0,10`: at least two steps, nonzero first and last. */
export function parseLaneSchedule(text: string): number[] {
  const lanes = text.split(",").map((part) => Number(part.trim()));
  if (lanes.length < 2 || lanes.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 256))
    throw new RangeError("Lane schedule must list at least two integers in [0, 256]");
  if (lanes[0] === 0 || lanes.at(-1) === 0) throw new RangeError("Lane schedule must start and end with capacity");
  return lanes;
}

/** Nonzero steps split admissions evenly; zero steps hold for `holdMs`. */
export function capacityPlan(lanes: readonly number[], jobs: number, holdMs: number): CapacityStep[] {
  assertInteger(jobs, 1, MAX_JOBS_PER_WINDOW, "jobs");
  assertInteger(holdMs, 1, 600_000, "holdMs");
  const nonZero = lanes.filter((value) => value > 0).length;
  let seen = 0;
  return lanes.map((value, index): CapacityStep => {
    if (value === 0) return { lanes: 0, holdMs };
    seen += 1;
    return index === lanes.length - 1
      ? { lanes: value }
      : { lanes: value, untilAdmitted: Math.round((jobs * seen) / nonZero) };
  });
}

/** Advances past every admission-bounded step already satisfied; zero steps advance only by timer. */
export function advanceCapacity(plan: readonly CapacityStep[], step: number, admitted: number): number {
  let current = step;
  while (current < plan.length - 1) {
    const until = plan[current]!.untilAdmitted;
    if (until === undefined || admitted < until) break;
    current += 1;
  }
  return current;
}

// ---------------------------------------------------------------------------
// Command classification and summaries

export const COMMAND_CLASSES = ["setup", "fetch", "verify", "refs", "gc", "checkout", "other"] as const;
export type CommandClass = (typeof COMMAND_CLASSES)[number];

/** The Git subcommand after global options (`-c k=v`, `-C dir`, `--git-dir=...`, flags). */
export function gitSubcommand(args: readonly string[]): { readonly name: string | undefined; readonly index: number } {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-c" || arg === "-C") {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return { name: arg, index };
  }
  return { name: undefined, index: -1 };
}

export function classifyGitArgs(args: readonly string[]): CommandClass {
  const { name, index } = gitSubcommand(args);
  switch (name) {
    case "init":
    case "remote":
      return "setup";
    case "config":
      return args.slice(index + 1).includes("--list") ? "verify" : "setup";
    case "fetch":
      return "fetch";
    case "cat-file":
    case "rev-parse":
    case "merge-base":
    case "rev-list":
    case "fsck":
    case "for-each-ref":
    case "check-ref-format":
      return "verify";
    case "update-ref":
      return "refs";
    case "gc":
    case "repack":
      return "gc";
    case "checkout":
      return "checkout";
    default:
      return "other";
  }
}

export interface CommandTotals {
  count: number;
  ms: number;
}

export type CommandBreakdown = Record<CommandClass, CommandTotals>;

export function emptyCommandBreakdown(): CommandBreakdown {
  return Object.fromEntries(COMMAND_CLASSES.map((key) => [key, { count: 0, ms: 0 }])) as CommandBreakdown;
}

export interface JobFootprint {
  readonly files: number;
  /** Allocated bytes of inodes referenced only from this attempt's directories. Reflinked blocks are not distinguished. */
  readonly ownedBytes: number;
  /** Allocated bytes of inodes also linked from outside the attempt (for example a cache). Not a copy. */
  readonly externallyLinkedBytes: number;
}

export interface JobResult {
  readonly sequence: number;
  readonly repositoryClass: RepositoryClass;
  readonly scenario: Scenario;
  readonly held: boolean;
  readonly outcome: "ok" | "failed";
  /** Bounded failure class: an error name and optional code, never a message or path. */
  readonly failure?: string;
  /** Checkout HEAD, tree and clean status matched; null where the role makes no checkout. */
  readonly verified: boolean | null;
  readonly arrivalMs: number;
  readonly permitWaitMs: number;
  /** Wait at the lane gate only (SSH: after preparation; see `arrivalToAdmissionMs`). */
  readonly admissionWaitMs: number;
  /**
   * Arrival to lane admission, whatever happened in between: Local and controller evidence wait
   * only for the lane; SSH first waits for a preparation permit and prepares the source.
   * Null if the job never acquired a lane; the interrupted wait is still recorded.
   */
  readonly arrivalToAdmissionMs: number | null;
  readonly prepareMs: number;
  readonly materializeMs: number;
  /** Null while held: its cleanup is part of the phase's deferred cleanup. */
  readonly cleanupMs: number | null;
  readonly finishedMs: number;
  readonly lockWaitMs: number | null;
  readonly commands: CommandBreakdown;
  readonly fetchObjectBytes: number;
  readonly metadataCalls: number;
  readonly cacheEntryPresentAtStart: boolean | null;
  readonly seedCopied: boolean | null;
  readonly directFetchFallback: boolean | null;
  readonly footprint: JobFootprint | null;
  /** Benchmark-only scans and verification: excluded from prepare/materialize/cleanup, included in finishedMs. */
  readonly measurementMs: number;
}

export interface Distribution {
  readonly count: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly max: number | null;
  readonly mean: number | null;
}

/** Nearest-rank percentile of `values`; null when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!(p > 0 && p <= 100)) throw new RangeError("Percentile must be in (0, 100]");
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1]!;
}

const round = (value: number): number => Math.round(value * 1_000) / 1_000;

export function distribution(values: readonly number[]): Distribution {
  if (values.length === 0) return { count: 0, p50: null, p95: null, max: null, mean: null };
  return {
    count: values.length,
    p50: round(percentile(values, 50)!),
    p95: round(percentile(values, 95)!),
    max: round(Math.max(...values)),
    mean: round(values.reduce((sum, value) => sum + value, 0) / values.length),
  };
}

export interface PhaseSummary {
  readonly jobs: number;
  readonly ok: number;
  readonly failed: number;
  readonly held: number;
  /** Held jobs that succeeded; each must have a held-row integrity verdict. */
  readonly heldOk: number;
  readonly verificationFailures: number;
  readonly throughputJobsPerSecond: number | null;
  readonly latencyMs: Readonly<
    Record<
      | "admissionWait"
      | "arrivalToAdmission"
      | "permitWait"
      | "wait"
      | "prepare"
      | "materialize"
      | "cleanup"
      | "total"
      | "lockWait",
      Distribution
    >
  >;
  readonly byRepositoryClass: Readonly<Partial<Record<RepositoryClass, RepositoryClassSummary>>>;
  readonly byScenario: Readonly<Partial<Record<Scenario, { readonly jobs: number; readonly prepareMs: Distribution }>>>;
  readonly commands: CommandBreakdown;
  readonly fetchObjectBytes: number;
  readonly metadataCalls: number;
  readonly cache: {
    readonly entryPresentAtStart: number;
    readonly seedCopied: number;
    readonly directFetchFallback: number;
  };
  readonly footprint: {
    readonly jobs: number;
    readonly files: number;
    readonly ownedBytes: number;
    readonly externallyLinkedBytes: number;
  };
  readonly failures: Readonly<Record<string, number>>;
  readonly measurementMs: number;
}

/**
 * Wait of one repository class. Distributions cover successful jobs; `waitMs` is
 * permit + admission + lock wait (lock wait only where the role reports it).
 */
export interface RepositoryClassSummary {
  readonly jobs: number;
  readonly ok: number;
  readonly failed: number;
  readonly held: number;
  readonly admissionWaitMs: Distribution;
  readonly arrivalToAdmissionMs: Distribution;
  readonly permitWaitMs: Distribution;
  readonly lockWaitMs: Distribution;
  readonly waitMs: Distribution;
  readonly prepareMs: Distribution;
}

/** Every wait before or inside preparation that is not the job's own work. */
export function jobWaitMs(job: JobResult): number {
  return job.permitWaitMs + job.admissionWaitMs + (job.lockWaitMs ?? 0);
}

/**
 * Aggregates one phase. Timing distributions use successful jobs only; failures
 * are counted by class. Throughput is successful jobs per second of `wallMs`.
 */
export function summarizePhase(jobs: readonly JobResult[], wallMs: number): PhaseSummary {
  if (!Number.isFinite(wallMs) || wallMs < 0) throw new RangeError("wallMs must be finite and non-negative");
  const ok = jobs.filter((job) => job.outcome === "ok");
  const pick = (values: (job: JobResult) => number | null, from: readonly JobResult[] = ok) =>
    distribution(from.map(values).filter((value): value is number => value !== null));
  const commands = emptyCommandBreakdown();
  const failures: Record<string, number> = {};
  const byRepositoryClass: Record<string, unknown> = {};
  const byScenario: Record<string, unknown> = {};
  for (const job of jobs) {
    for (const key of COMMAND_CLASSES) {
      commands[key].count += job.commands[key].count;
      commands[key].ms = round(commands[key].ms + job.commands[key].ms);
    }
    if (job.outcome === "failed") failures[job.failure ?? "unknown"] = (failures[job.failure ?? "unknown"] ?? 0) + 1;
  }
  for (const repositoryClass of REPOSITORY_CLASSES) {
    const all = jobs.filter((job) => job.repositoryClass === repositoryClass);
    if (all.length === 0) continue;
    const members = all.filter((job) => job.outcome === "ok");
    const summary: RepositoryClassSummary = {
      jobs: all.length,
      ok: members.length,
      failed: all.length - members.length,
      held: all.filter((job) => job.held).length,
      admissionWaitMs: pick((job) => job.admissionWaitMs, members),
      arrivalToAdmissionMs: pick((job) => job.arrivalToAdmissionMs, members),
      permitWaitMs: pick((job) => job.permitWaitMs, members),
      lockWaitMs: pick((job) => job.lockWaitMs, members),
      waitMs: pick(jobWaitMs, members),
      prepareMs: pick((job) => job.prepareMs, members),
    };
    byRepositoryClass[repositoryClass] = summary;
  }
  for (const scenario of SCENARIOS) {
    const members = ok.filter((job) => job.scenario === scenario);
    if (members.length > 0)
      byScenario[scenario] = {
        jobs: members.length,
        prepareMs: pick((job) => job.prepareMs, members),
      };
  }
  const footprints = jobs.flatMap((job) => (job.footprint === null ? [] : [job.footprint]));
  const sum = (values: (job: JobResult) => number) => jobs.reduce((total, job) => total + values(job), 0);
  return {
    jobs: jobs.length,
    ok: ok.length,
    failed: jobs.length - ok.length,
    held: jobs.filter((job) => job.held).length,
    heldOk: ok.filter((job) => job.held).length,
    verificationFailures: jobs.filter((job) => job.verified === false).length,
    throughputJobsPerSecond: wallMs > 0 ? round(ok.length / (wallMs / 1_000)) : null,
    latencyMs: {
      admissionWait: pick((job) => job.admissionWaitMs),
      arrivalToAdmission: pick((job) => job.arrivalToAdmissionMs),
      permitWait: pick((job) => job.permitWaitMs),
      wait: pick(jobWaitMs),
      prepare: pick((job) => job.prepareMs),
      materialize: pick((job) => job.materializeMs),
      cleanup: pick((job) => job.cleanupMs),
      total: pick((job) => job.finishedMs - job.arrivalMs),
      lockWait: pick((job) => job.lockWaitMs),
    },
    byRepositoryClass: byRepositoryClass as PhaseSummary["byRepositoryClass"],
    byScenario: byScenario as PhaseSummary["byScenario"],
    commands,
    fetchObjectBytes: sum((job) => job.fetchObjectBytes),
    metadataCalls: sum((job) => job.metadataCalls),
    cache: {
      entryPresentAtStart: jobs.filter((job) => job.cacheEntryPresentAtStart === true).length,
      seedCopied: jobs.filter((job) => job.seedCopied === true).length,
      directFetchFallback: jobs.filter((job) => job.directFetchFallback === true).length,
    },
    footprint: {
      jobs: footprints.length,
      files: footprints.reduce((total, value) => total + value.files, 0),
      ownedBytes: footprints.reduce((total, value) => total + value.ownedBytes, 0),
      externallyLinkedBytes: footprints.reduce((total, value) => total + value.externallyLinkedBytes, 0),
    },
    failures,
    measurementMs: round(sum((job) => job.measurementMs)),
  };
}

// ---------------------------------------------------------------------------
// Held-row integrity, acceptance and repeat comparison

/** Bounded reasons a held row no longer matches what its attempt prepared. */
export const HELD_INTEGRITY_REASONS = ["head", "tree", "status", "objects", "marker", "missing"] as const;
export type HeldIntegrityReason = (typeof HELD_INTEGRITY_REASONS)[number];

/** `error`: the check itself could not run, so the row is not known to be intact. */
export type HeldVerdict =
  | { readonly outcome: "intact" }
  | { readonly outcome: "contaminated"; readonly reason: HeldIntegrityReason }
  | { readonly outcome: "error"; readonly reason: string };

export interface HeldIntegritySummary {
  readonly checked: number;
  readonly intact: number;
  readonly contaminated: number;
  readonly errors: number;
  readonly reasons: Readonly<Record<string, number>>;
  /** Benchmark-only re-verification time; not part of any job or phase timing. */
  readonly ms: number;
}

export function summarizeHeldIntegrity(verdicts: readonly HeldVerdict[], ms: number): HeldIntegritySummary {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError("ms must be finite and non-negative");
  const reasons: Record<string, number> = {};
  for (const verdict of verdicts)
    if (verdict.outcome !== "intact") {
      const key = `${verdict.outcome}:${verdict.reason}`;
      reasons[key] = (reasons[key] ?? 0) + 1;
    }
  return {
    checked: verdicts.length,
    intact: verdicts.filter((verdict) => verdict.outcome === "intact").length,
    contaminated: verdicts.filter((verdict) => verdict.outcome === "contaminated").length,
    errors: verdicts.filter((verdict) => verdict.outcome === "error").length,
    reasons,
    ms: round(ms),
  };
}

/** Deferred release of one held row; `reason` is a bounded failure class, never a message or path. */
export type HeldCleanupOutcome =
  | { readonly outcome: "released" }
  | { readonly outcome: "failed"; readonly reason: string };

export interface HeldCleanupSummary {
  readonly attempted: number;
  readonly released: number;
  readonly failed: number;
  readonly reasons: Readonly<Record<string, number>>;
  /** Deferred release time of every held row. */
  readonly ms: number;
}

export function summarizeHeldCleanup(outcomes: readonly HeldCleanupOutcome[], ms: number): HeldCleanupSummary {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError("ms must be finite and non-negative");
  const reasons: Record<string, number> = {};
  for (const outcome of outcomes)
    if (outcome.outcome === "failed") {
      const key = `failed:${outcome.reason}`;
      reasons[key] = (reasons[key] ?? 0) + 1;
    }
  const released = outcomes.filter((outcome) => outcome.outcome === "released").length;
  return {
    attempted: outcomes.length,
    released,
    failed: outcomes.length - released,
    reasons,
    ms: round(ms),
  };
}

export interface AcceptanceFailures {
  readonly failedJobs: number;
  readonly verificationFailures: number;
  readonly contaminatedHeld: number;
  readonly heldCheckErrors: number;
  /** Successful held jobs without an integrity verdict. */
  readonly heldUnchecked: number;
  /** Held rows whose deferred release failed. */
  readonly heldCleanupFailures: number;
  /** Checked held rows whose deferred release was never attempted. */
  readonly heldUncleaned: number;
  readonly total: number;
}

/** Every reported failure; a nonzero total must fail the benchmark process. */
export function acceptanceFailures(
  phases: readonly {
    readonly summary: PhaseSummary;
    readonly heldIntegrity: HeldIntegritySummary;
    readonly heldCleanup: HeldCleanupSummary;
  }[],
): AcceptanceFailures {
  let failedJobs = 0;
  let verificationFailures = 0;
  let contaminatedHeld = 0;
  let heldCheckErrors = 0;
  let heldUnchecked = 0;
  let heldCleanupFailures = 0;
  let heldUncleaned = 0;
  for (const { summary, heldIntegrity, heldCleanup } of phases) {
    failedJobs += summary.failed;
    verificationFailures += summary.verificationFailures;
    contaminatedHeld += heldIntegrity.contaminated;
    heldCheckErrors += heldIntegrity.errors;
    heldUnchecked += Math.max(0, summary.heldOk - heldIntegrity.checked);
    heldCleanupFailures += heldCleanup.failed;
    heldUncleaned += Math.max(0, heldIntegrity.checked - heldCleanup.attempted);
  }
  return {
    failedJobs,
    verificationFailures,
    contaminatedHeld,
    heldCheckErrors,
    heldUnchecked,
    heldCleanupFailures,
    heldUncleaned,
    total:
      failedJobs +
      verificationFailures +
      contaminatedHeld +
      heldCheckErrors +
      heldUnchecked +
      heldCleanupFailures +
      heldUncleaned,
  };
}

/** Sampled peaks of one phase; null where the platform or options give no sample. */
export interface PeakValues {
  readonly allocatedBytes: number | null;
  readonly inodes: number | null;
  readonly processRssBytes: number | null;
  readonly descendantRssBytes: number | null;
}

export interface RepeatSample {
  readonly repeat: number;
  /** Digest of the replayed repository, head and base object IDs in arrival order. */
  readonly refsDigest: string;
  readonly wallMs: number;
  readonly summary: PhaseSummary;
  readonly peak: PeakValues;
}

export interface RepeatSpread {
  readonly values: readonly (number | null)[];
  readonly min: number | null;
  readonly max: number | null;
  /** max - min; reported as observed, never judged against a threshold. */
  readonly spread: number | null;
}

export interface RepeatComparison {
  readonly repeats: number;
  readonly refsMatch: boolean;
  readonly jobsMatch: boolean;
  /** ok, failed, held and verification-failure counts are equal across repeats. */
  readonly outcomesMatch: boolean;
  readonly commandCountsMatch: boolean;
  readonly fetchObjectBytesMatch: boolean;
  readonly metrics: Readonly<Record<string, RepeatSpread>>;
}

function spread(values: readonly (number | null)[]): RepeatSpread {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) return { values, min: null, max: null, spread: null };
  const min = Math.min(...present);
  const max = Math.max(...present);
  return { values, min, max, spread: round(max - min) };
}

const allEqual = (values: readonly string[]): boolean => values.every((value) => value === values[0]);

/**
 * Lines up repeats of one configuration and one cache phase (cold or warm,
 * never mixed). Samples are ordered by repeat; values keep that order.
 */
export function compareRepeats(samples: readonly RepeatSample[]): RepeatComparison {
  if (samples.length === 0) throw new RangeError("compareRepeats needs at least one sample");
  const ordered = [...samples].sort((left, right) => left.repeat - right.repeat);
  const metric = (value: (sample: RepeatSample) => number | null) => spread(ordered.map(value));
  const metrics: Record<string, RepeatSpread> = {
    wallMs: metric((sample) => sample.wallMs),
    throughputJobsPerSecond: metric((sample) => sample.summary.throughputJobsPerSecond),
    admissionWaitP50Ms: metric((sample) => sample.summary.latencyMs.admissionWait.p50),
    admissionWaitP95Ms: metric((sample) => sample.summary.latencyMs.admissionWait.p95),
    waitP50Ms: metric((sample) => sample.summary.latencyMs.wait.p50),
    waitP95Ms: metric((sample) => sample.summary.latencyMs.wait.p95),
    prepareP50Ms: metric((sample) => sample.summary.latencyMs.prepare.p50),
    prepareP95Ms: metric((sample) => sample.summary.latencyMs.prepare.p95),
    totalP50Ms: metric((sample) => sample.summary.latencyMs.total.p50),
    totalP95Ms: metric((sample) => sample.summary.latencyMs.total.p95),
    fetchObjectBytes: metric((sample) => sample.summary.fetchObjectBytes),
    metadataCalls: metric((sample) => sample.summary.metadataCalls),
    footprintOwnedBytes: metric((sample) => sample.summary.footprint.ownedBytes),
    peakAllocatedBytes: metric((sample) => sample.peak.allocatedBytes),
    peakInodes: metric((sample) => sample.peak.inodes),
    peakProcessRssBytes: metric((sample) => sample.peak.processRssBytes),
    peakDescendantRssBytes: metric((sample) => sample.peak.descendantRssBytes),
  };
  for (const key of COMMAND_CLASSES)
    metrics[`commands.${key}.count`] = metric((sample) => sample.summary.commands[key].count);
  for (const repositoryClass of REPOSITORY_CLASSES)
    if (ordered.some((sample) => sample.summary.byRepositoryClass[repositoryClass] !== undefined))
      metrics[`${repositoryClass}.waitP95Ms`] = metric(
        (sample) => sample.summary.byRepositoryClass[repositoryClass]?.waitMs.p95 ?? null,
      );
  const outcome = (summary: PhaseSummary) =>
    JSON.stringify([summary.ok, summary.failed, summary.held, summary.verificationFailures]);
  return {
    repeats: ordered.length,
    refsMatch: allEqual(ordered.map((sample) => sample.refsDigest)),
    jobsMatch: allEqual(ordered.map((sample) => String(sample.summary.jobs))),
    outcomesMatch: allEqual(ordered.map((sample) => outcome(sample.summary))),
    commandCountsMatch: allEqual(
      ordered.map((sample) => JSON.stringify(COMMAND_CLASSES.map((key) => sample.summary.commands[key].count))),
    ),
    fetchObjectBytesMatch: allEqual(ordered.map((sample) => String(sample.summary.fetchObjectBytes))),
    metrics,
  };
}

// ---------------------------------------------------------------------------
// Payload limits actually requested

/** Git configuration keys that bound a transfer, pack or command; values are numbers or booleans. */
const LIMIT_KEY =
  /^(?:gc\.(?:auto|autopacklimit)|fetch\.unpacklimit|transfer\.unpacklimit|receive\.unpacklimit|http\.(?:lowspeedlimit|lowspeedtime|postbuffer)|pack\.(?:packsizelimit|windowmemory|threads|depth|window|deltacachesize)|core\.(?:bigfilethreshold|packedgitlimit|packedgitwindowsize)|fetch\.(?:parallel|negotiationalgorithm))$/;

/** Limit settings passed to one Git command as `-c key=value` or `config key value`. Sorted and deduplicated. */
export function gitLimitSettings(args: readonly string[]): string[] {
  const settings = new Set<string>();
  const add = (key: string, value: string) => {
    const normalized = key.toLowerCase();
    if (LIMIT_KEY.test(normalized) && /^[A-Za-z0-9._-]{1,32}$/.test(value)) settings.add(`${normalized}=${value}`);
  };
  const { name, index } = gitSubcommand(args);
  const globals = index === -1 ? args : args.slice(0, index);
  for (let at = 0; at < globals.length; at += 1)
    if (globals[at] === "-c") {
      const pair = globals[at + 1] ?? "";
      const separator = pair.indexOf("=");
      if (separator > 0) add(pair.slice(0, separator), pair.slice(separator + 1));
      at += 1;
    }
  if (name === "config") {
    const operands = args.slice(index + 1).filter((arg) => !arg.startsWith("-"));
    if (operands.length === 2) add(operands[0]!, operands[1]!);
  }
  return [...settings].sort();
}

export interface CommandLimitProfile {
  readonly command: "git" | "gh" | "other";
  readonly commandClass: CommandClass | null;
  readonly timeoutMs: number | null | "default";
  readonly maxStdoutBytes: number | "default";
  readonly maxStderrBytes: number | "default";
  readonly output: "capture" | "discard" | "truncate";
  readonly gitLimits: readonly string[];
}

/** The bounds one command request actually carried; `default` means the runner's own default applied. */
export function commandLimitProfile(request: {
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number | null;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly discardOutput?: boolean;
  readonly truncateOutput?: boolean;
}): CommandLimitProfile {
  const git = request.command === "git";
  return {
    command: git ? "git" : request.command === "gh" ? "gh" : "other",
    commandClass: git ? classifyGitArgs(request.args) : null,
    timeoutMs: request.timeoutMs === undefined ? "default" : request.timeoutMs,
    maxStdoutBytes: request.maxStdoutBytes ?? "default",
    maxStderrBytes: request.maxStderrBytes ?? "default",
    output: request.discardOutput ? "discard" : request.truncateOutput ? "truncate" : "capture",
    gitLimits: git ? gitLimitSettings(request.args) : [],
  };
}
