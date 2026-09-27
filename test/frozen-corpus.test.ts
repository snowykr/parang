import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, type JsonValue } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1, MAX_PR_BODY_BYTES, MAX_PR_TITLE_BYTES } from "../src/github-user/pr-intent.js";
import {
  type CreateFrozenReviewCorpusInput,
  createFrozenReviewCorpus,
  type FrozenReviewCorpusManifest,
  type FrozenReviewInspection,
  type FrozenReviewPullRequest,
  inspectFrozenReviewCorpus,
  withFrozenReviewCorpusInspection,
} from "../src/review/frozen-corpus.js";

// Local fixture commands only. No shell, inherited credentials/config, remote, package or service calls.
function git(source: string, args: readonly string[], input?: Buffer): Buffer {
  const result = spawnSync(
    "/usr/bin/git",
    ["--no-pager", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    {
      cwd: source,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/dev/null",
        XDG_CONFIG_HOME: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Corpus fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Corpus fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
      },
      ...(input === undefined ? {} : { input }),
      shell: false,
      timeout: 30_000,
      maxBuffer: 128 * 1024 * 1024,
    },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`Fixture git ${args[0]}: ${result.stderr.toString("utf8")}`);
  return result.stdout;
}

function sha(source: string, revision: string): string {
  return git(source, ["rev-parse", revision]).toString("ascii").trim();
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function cleanup(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    // Tests own these directories; the implementation itself never changes existing source permissions.
    await chmod(path, 0o700);
    for (const name of await readdir(path)) await cleanup(join(path, name));
  }
  await rm(path, { recursive: true, force: true });
}

async function snapshot(path: string): Promise<unknown> {
  const stat = await lstat(path);
  if (stat.isDirectory()) {
    const children: Record<string, unknown> = {};
    for (const name of (await readdir(path)).sort()) children[name] = await snapshot(join(path, name));
    return { mode: stat.mode, mtimeMs: stat.mtimeMs, children };
  }
  return { mode: stat.mode, mtimeMs: stat.mtimeMs, digest: digest(await readFile(path)) };
}

interface Fixture {
  root: string;
  source: string;
  destination: string;
  base: string;
  head: string;
  mergeBase: string;
  ancestor: string;
  future: string;
  orphan: string;
  raw: Buffer;
  rawOid: string;
  input: CreateFrozenReviewCorpusInput;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "parang-corpus-test-"));
  try {
    const source = join(root, "source");
    const destination = join(root, "corpora");
    await mkdir(source, { mode: 0o700 });
    await mkdir(destination, { mode: 0o700 });
    git(source, ["init", "--quiet", "--template=", "--object-format=sha1", "--initial-branch=base"]);
    await mkdir(join(source, "src"));
    await writeFile(join(source, "src", "producer.ts"), "export const value = () => 1;\n");
    await writeFile(
      join(source, "src", "consumer.ts"),
      "import { value } from './producer';\nexport const render = () => String(value());\n",
    );
    await writeFile(join(source, ".gitattributes"), "*.ts diff=canary\n");
    const raw = Buffer.concat([
      Buffer.from("A".repeat(65_535)),
      Buffer.from("가😀\n"),
      Buffer.from([0, 255, 254]),
      Buffer.from("B".repeat(90_000)),
    ]);
    await writeFile(join(source, "bytes.bin"), raw);
    await writeFile(join(source, "empty"), "");
    await writeFile(join(source, "odd\tname\nfile.txt"), "odd path stays lossless\n");
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "older ancestor"]);
    const ancestor = sha(source, "HEAD");
    await writeFile(join(source, "ancestor-context.txt"), "context retained across merge base\n");
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "shared merge base"]);
    const mergeBase = sha(source, "HEAD");
    const rawOid = sha(source, "HEAD:bytes.bin");
    git(source, ["checkout", "--quiet", "-b", "head"]);
    await writeFile(join(source, "src", "producer.ts"), "export const value = () => null;\n");
    git(source, ["commit", "--quiet", "-am", "head regression"]);
    const head = sha(source, "HEAD");
    git(source, ["checkout", "--quiet", "base"]);
    await writeFile(join(source, "base-only.txt"), "advanced base context\n");
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "base advanced"]);
    const base = sha(source, "HEAD");
    git(source, ["checkout", "--quiet", "-b", "future-fix", head]);
    await writeFile(join(source, "src", "producer.ts"), "export const value = () => 2; // future fix must not leak\n");
    await writeFile(join(source, "future-only.txt"), "forbidden future context\n");
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "future fix"]);
    const future = sha(source, "HEAD");
    const orphan = git(source, ["hash-object", "-w", "--stdin"], Buffer.from("unreachable loose future secret\n"))
      .toString("ascii")
      .trim();
    const input: CreateFrozenReviewCorpusInput = {
      sourceRepository: source,
      destinationDirectory: destination,
      repositoryId: "fixture/widget",
      headSha: head,
      baseSha: base,
      mergeBaseSha: mergeBase,
      ci: {
        head,
        checks: [{ name: "unit", status: "completed", conclusion: "failure", headSha: head, details: { attempt: 2 } }],
      },
      forbiddenCommitIds: [future, orphan],
    };
    return { root, source, destination, base, head, mergeBase, ancestor, future, orphan, raw, rawOid, input };
  } catch (error) {
    await cleanup(root);
    throw error;
  }
}

async function collect(
  manifest: FrozenReviewCorpusManifest | string,
  request: FrozenReviewInspection,
  limit = 65_536,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let offset = 0;
  let expectedDigest: string | undefined;
  let totalBytes: number | undefined;
  for (;;) {
    const result = await inspectFrozenReviewCorpus(manifest, { ...request, offset, limit });
    const bytes = Buffer.from(result.data, "base64");
    expectedDigest ??= result.digest;
    totalBytes ??= result.page.totalBytes;
    expect(result.digest).toBe(expectedDigest);
    expect(result.page.totalBytes).toBe(totalBytes);
    expect(result.page.offset).toBe(offset);
    expect(result.page.returnedBytes).toBe(bytes.length);
    expect(bytes.length).toBeLessThanOrEqual(limit);
    chunks.push(bytes);
    if (result.page.nextOffset === null) break;
    expect(result.page.nextOffset).toBe(offset + bytes.length);
    expect(bytes.length).toBeGreaterThan(0);
    offset = result.page.nextOffset;
  }
  const output = Buffer.concat(chunks);
  expect(output.length).toBe(totalBytes as number);
  expect(digest(output)).toBe(expectedDigest as string);
  return output;
}

const historyArgs = [
  "log",
  "--topo-order",
  "--format=raw",
  "--encoding=none",
  "--no-decorate",
  "--no-notes",
  "--no-show-signature",
  "--no-color",
];
const diffArgs = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-renames",
  "--binary",
  "--full-index",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--submodule=short",
  "--ignore-submodules=none",
  "--diff-algorithm=myers",
  "--no-indent-heuristic",
  "--no-relative",
  "--unified=3",
];

test("exports precisely allowed object closure, freezes metadata, excludes future refs and orphan objects without source writes", async () => {
  const f = await fixture();
  try {
    const before = await snapshot(f.source);
    const manifest = await createFrozenReviewCorpus(f.input);
    expect(await snapshot(f.source)).toEqual(before);
    expect((await lstat(manifest.corpusDirectory)).mode & 0o777).toBe(0o700);
    expect((await lstat(manifest.manifestPath)).mode & 0o222).toBe(0);
    expect(Object.isFrozen(manifest)).toBeTrue();
    expect(Object.isFrozen(manifest.objectIds)).toBeTrue();
    expect(Object.isFrozen(manifest.staticCI.checks[0])).toBeTrue();
    expect(JSON.parse(await readFile(manifest.manifestPath, "utf8"))).toEqual(manifest);
    expect(manifest.staticCI).toEqual(f.input.ci);
    const { manifestDigest, ...unsigned } = manifest;
    expect(manifestDigest).toBe(digest(Buffer.from(canonicalizeJson(unsigned as unknown as JsonValue))));
    const expected = git(f.source, ["rev-list", "--objects", "--no-object-names", f.head, f.base, f.mergeBase, "--"])
      .toString("ascii")
      .trim()
      .split("\n")
      .sort();
    const actual = git(f.root, [
      `--git-dir=${manifest.gitDirectory}`,
      "cat-file",
      "--batch-all-objects",
      "--batch-check=%(objectname)",
    ])
      .toString("ascii")
      .trim()
      .split("\n")
      .sort();
    expect(actual).toEqual(expected);
    expect(manifest.objectIds).toEqual(expected);
    for (const forbidden of [f.future, f.orphan, sha(f.source, "future-fix:future-only.txt")]) {
      expect(actual).not.toContain(forbidden);
      expect(() => git(f.root, [`--git-dir=${manifest.gitDirectory}`, "cat-file", "-e", forbidden])).toThrow();
      await expect(inspectFrozenReviewCorpus(manifest, { op: "blob", sha: forbidden })).rejects.toThrow("outside");
    }
    expect(git(f.root, [`--git-dir=${manifest.gitDirectory}`, "for-each-ref"]).length).toBe(0);
    expect((await readdir(manifest.gitDirectory)).sort()).toEqual(["HEAD", "config", "objects", "refs"]);
    expect(await readdir(join(manifest.gitDirectory, "objects", "info"))).toEqual([]);
    const again = await createFrozenReviewCorpus(f.input);
    expect(again.corpusDirectory).not.toBe(manifest.corpusDirectory);
    expect(await snapshot(f.source)).toEqual(before);
  } finally {
    await cleanup(f.root);
  }
});

test("cancellation and expired deadlines leave the existing destination unchanged", async () => {
  const f = await fixture();
  try {
    const before = await snapshot(f.destination);
    const aborted = new AbortController();
    aborted.abort();
    await expect(createFrozenReviewCorpus({ ...f.input, signal: aborted.signal })).rejects.toThrow(
      "Frozen corpus preparation aborted",
    );
    await expect(createFrozenReviewCorpus({ ...f.input, deadlineMs: Date.now() - 1 })).rejects.toThrow(
      "Frozen corpus preparation deadline expired",
    );
    expect(await snapshot(f.destination)).toEqual(before);
  } finally {
    await cleanup(f.root);
  }
});

test("G1 prerequisite: full trees, consumers, ancestors and same-base/head diff match real Git, with lossless raw byte pages", async () => {
  const f = await fixture();
  try {
    const manifest = await createFrozenReviewCorpus(f.input);
    for (const root of [f.head, f.base, f.mergeBase]) {
      expect(await collect(manifest.manifestPath, { op: "tree", sha: root }, 257)).toEqual(
        git(f.source, ["ls-tree", "-z", "--full-tree", "-r", "-t", root]),
      );
      expect(await collect(manifest, { op: "tree", sha: root, recursive: false })).toEqual(
        git(f.source, ["ls-tree", "-z", "--full-tree", root]),
      );
      expect(await collect(manifest, { op: "history", sha: root }, 127)).toEqual(
        git(f.source, [...historyArgs, root, "--"]),
      );
    }
    for (const baseSha of [f.base, f.mergeBase, f.head]) {
      expect(await collect(manifest, { op: "diff", baseSha, headSha: f.head }, 73)).toEqual(
        git(f.source, [...diffArgs, baseSha, f.head, "--"]),
      );
    }
    const consumer = sha(f.source, `${f.head}:src/consumer.ts`);
    expect((await collect(manifest, { op: "blob", sha: consumer })).toString("utf8")).toContain("String(value())");
    expect(await collect(manifest, { op: "blob", sha: f.rawOid })).toEqual(f.raw);
    expect(await collect(manifest, { op: "blob", sha: f.rawOid })).toEqual(
      git(f.source, ["cat-file", "blob", f.rawOid]),
    );
    const empty = sha(f.source, `${f.head}:empty`);
    const page = await inspectFrozenReviewCorpus(manifest, { op: "blob", sha: empty });
    expect(page.page).toEqual({ offset: 0, limit: 65_536, returnedBytes: 0, totalBytes: 0, nextOffset: null });
    expect(page.digest).toBe(digest(Buffer.alloc(0)));
    const subtree = sha(f.source, `${f.head}:src`);
    expect(await collect(manifest, { op: "tree", sha: subtree })).toEqual(
      git(f.source, ["ls-tree", "-z", "--full-tree", "-r", "-t", subtree]),
    );
    expect(await collect(manifest, { op: "tree", sha: f.ancestor })).toEqual(
      git(f.source, ["ls-tree", "-z", "--full-tree", "-r", "-t", f.ancestor]),
    );
    for (const objectId of manifest.objectIds) {
      if (git(f.source, ["cat-file", "-t", objectId]).toString("ascii").trim() === "blob") {
        expect(await collect(manifest, { op: "blob", sha: objectId })).toEqual(
          git(f.source, ["cat-file", "blob", objectId]),
        );
      }
    }
  } finally {
    await cleanup(f.root);
  }
}, 60_000);

test("later source updates and complete source removal cannot change frozen output or exact-head CI", async () => {
  const f = await fixture();
  try {
    const manifest = await createFrozenReviewCorpus(f.input);
    const request = { op: "diff", baseSha: f.mergeBase, headSha: f.head } as const;
    const before = await collect(manifest, request);
    await writeFile(join(f.source, "future-only.txt"), "even later update\n");
    git(f.source, ["commit", "--quiet", "-am", "later source update"]);
    expect(await collect(manifest, request)).toEqual(before);
    await rm(f.source, { recursive: true });
    expect(await collect(manifest, request)).toEqual(before);
    expect(await collect(manifest, { op: "blob", sha: f.rawOid })).toEqual(f.raw);
    expect(manifest.staticCI).toEqual(f.input.ci);
  } finally {
    await cleanup(f.root);
  }
});

test("ignores hostile source hooks/diff configuration and inherited credentials, config, replacement, and execution canaries", async () => {
  const f = await fixture();
  const previous: Record<string, string | undefined> = {};
  try {
    const marker = join(f.root, "EXECUTED");
    const script = join(f.root, "canary");
    await writeFile(script, `#!/bin/sh\nprintf executed > '${marker}'\nexit 91\n`, { mode: 0o700 });
    git(f.source, ["config", "core.hooksPath", script]);
    git(f.source, ["config", "core.fsmonitor", script]);
    git(f.source, ["config", "diff.external", script]);
    git(f.source, ["config", "diff.canary.command", script]);
    git(f.source, ["config", "diff.canary.textconv", script]);
    git(f.source, ["config", "credential.helper", script]);
    git(f.source, ["replace", f.head, f.future]);
    const before = await snapshot(f.source);
    const poisoned: Record<string, string> = {
      PATH: f.root,
      HOME: f.root,
      GIT_CONFIG_GLOBAL: script,
      GIT_EXTERNAL_DIFF: script,
      GIT_SSH_COMMAND: script,
      GIT_ASKPASS: script,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "include.path",
      GIT_CONFIG_VALUE_0: script,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(f.source, ".git", "objects"),
      GIT_DIR: join(f.source, ".git"),
      GIT_WORK_TREE: f.root,
      GIT_TRACE: marker,
      GH_TOKEN: "fixture-do-not-inherit",
      GITHUB_TOKEN: "fixture-do-not-inherit",
    };
    for (const [key, value] of Object.entries(poisoned)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    const manifest = await createFrozenReviewCorpus(f.input);
    expect(await collect(manifest, { op: "diff", baseSha: f.mergeBase, headSha: f.head })).toEqual(
      git(f.source, [...diffArgs, f.mergeBase, f.head, "--"]),
    );
    expect((await collect(manifest, { op: "history", sha: f.head })).toString("utf8")).not.toContain("future fix");
    expect(await snapshot(f.source)).toEqual(before);
    await expect(lstat(marker)).rejects.toThrow();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanup(f.root);
  }
});

test("rejects contaminated or invalid roots and incoherent CI, retaining existing destination siblings on failure", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.destination, "keep"), "host-owned sentinel\n");
    const invalid: CreateFrozenReviewCorpusInput[] = [
      { ...f.input, headSha: "--all" },
      { ...f.input, baseSha: `${f.base}^` },
      { ...f.input, mergeBaseSha: f.mergeBase.toUpperCase() },
      { ...f.input, headSha: "f".repeat(40), ci: { head: "f".repeat(40), checks: [] } },
      { ...f.input, headSha: f.rawOid, ci: { head: f.rawOid, checks: [] } },
      { ...f.input, mergeBaseSha: f.base },
      { ...f.input, forbiddenCommitIds: [f.mergeBase] },
      { ...f.input, forbiddenCommitIds: [f.ancestor] },
      { ...f.input, headSha: f.future, ci: { head: f.future, checks: [] } },
      { ...f.input, ci: { head: f.base, checks: [] } },
      { ...f.input, destinationDirectory: f.source },
    ];
    for (const input of invalid) {
      await expect(createFrozenReviewCorpus(input)).rejects.toThrow();
      expect(await readdir(f.destination)).toEqual(["keep"]);
    }
    expect(await readFile(join(f.destination, "keep"), "utf8")).toBe("host-owned sentinel\n");
    const emptyChecks = await createFrozenReviewCorpus({ ...f.input, ci: { head: f.head, checks: [] } });
    expect(emptyChecks.staticCI).toEqual({ head: f.head, checks: [] });
  } finally {
    await cleanup(f.root);
  }
});

test.each([
  "alternates",
  "http-alternates",
  "promisor",
  "shallow",
  "promisor-config",
  "include",
  "object-symlink",
])("rejects unsupported source indirection: %s", async (kind) => {
  const f = await fixture();
  try {
    const dir = join(f.source, ".git");
    if (kind === "alternates" || kind === "http-alternates")
      await writeFile(join(dir, "objects", "info", kind), `${join(f.root, "outside")}\n`);
    else if (kind === "promisor") await writeFile(join(dir, "objects", "pack", `pack-${"a".repeat(40)}.promisor`), "");
    else if (kind === "shallow") await writeFile(join(dir, "shallow"), `${f.mergeBase}\n`);
    else if (kind === "promisor-config") git(f.source, ["config", "remote.origin.promisor", "true"]);
    else if (kind === "include") git(f.source, ["config", "include.path", join(f.root, "must-not-read")]);
    else await symlink(f.root, join(dir, "objects", "outside"));
    await expect(createFrozenReviewCorpus(f.input)).rejects.toThrow();
    expect(await readdir(f.destination)).toEqual([]);
  } finally {
    await cleanup(f.root);
  }
});

test("rejects revision expressions, arbitrary operations/options/paths and invalid byte pages", async () => {
  const f = await fixture();
  try {
    const manifest = await createFrozenReviewCorpus(f.input);
    const requests: unknown[] = [
      { op: "exec", args: ["status"] },
      { op: "__proto__" },
      { op: "blob", sha: "--batch" },
      { op: "tree", sha: `${f.head}:src` },
      { op: "history", sha: `${f.head}~1` },
      { op: "history", sha: "HEAD" },
      { op: "history", sha: f.ancestor },
      { op: "diff", baseSha: f.base, headSha: f.head, args: ["--ext-diff"] },
      { op: "tree", sha: f.head, path: "../../outside" },
      { op: "tree", sha: f.head, recursive: "false" },
      { op: "blob", sha: f.rawOid, offset: -1 },
      { op: "blob", sha: f.rawOid, offset: 0.5 },
      { op: "blob", sha: f.rawOid, offset: null },
      { op: "blob", sha: f.rawOid, limit: null },
      { op: "blob", sha: f.rawOid, offset: Number.MAX_SAFE_INTEGER + 1 },
      { op: "blob", sha: f.rawOid, limit: 0 },
      { op: "blob", sha: f.rawOid, limit: 65_537 },
      { op: "blob", sha: f.rawOid, limit: Number.NaN },
      { op: "blob", sha: f.head },
      { op: "diff", baseSha: f.rawOid, headSha: f.head },
    ];
    for (const request of requests)
      await expect(inspectFrozenReviewCorpus(manifest, request as FrozenReviewInspection)).rejects.toThrow();
    await expect(
      inspectFrozenReviewCorpus(manifest, { op: "blob", sha: f.rawOid, offset: f.raw.length + 1 }),
    ).rejects.toMatchObject({ name: "FrozenReviewInspectionUsageError", code: "offset_exceeds_complete_output" });
    const eof = await inspectFrozenReviewCorpus(manifest, { op: "blob", sha: f.rawOid, offset: f.raw.length });
    expect(eof.data).toBe("");
    expect(eof.page.nextOffset).toBeNull();
    await expect(
      inspectFrozenReviewCorpus({ ...manifest, gitDirectory: join(f.source, ".git") }, { op: "tree", sha: f.head }),
    ).rejects.toThrow();
    await expect(
      inspectFrozenReviewCorpus(join(f.source, ".git", "config"), { op: "tree", sha: f.head }),
    ).rejects.toThrow();
  } finally {
    await cleanup(f.root);
  }
});

test("rejects manifest tampering and enumerable object contamination even after a cached read", async () => {
  const f = await fixture();
  try {
    const manifest = await createFrozenReviewCorpus(f.input);
    await collect(manifest, { op: "tree", sha: f.head });
    await chmod(manifest.manifestPath, 0o600);
    await writeFile(manifest.manifestPath, JSON.stringify({ ...manifest, repositoryId: "tampered" }));
    await expect(inspectFrozenReviewCorpus(manifest.manifestPath, { op: "tree", sha: f.head })).rejects.toThrow(
      "digest",
    );
    await writeFile(manifest.manifestPath, JSON.stringify(manifest));
    await chmod(join(manifest.gitDirectory, "objects"), 0o700);
    git(
      f.root,
      [`--git-dir=${manifest.gitDirectory}`, "hash-object", "-w", "--stdin"],
      Buffer.from("foreign object\n"),
    );
    await expect(inspectFrozenReviewCorpus(manifest, { op: "tree", sha: f.head })).rejects.toThrow();
  } finally {
    await cleanup(f.root);
  }
});

test("scoped inspection retains bounded page bindings and rejects corpus changes at its final integrity check", async () => {
  const f = await fixture();
  try {
    const manifest = await createFrozenReviewCorpus(f.input);
    let scoped!: (request: FrozenReviewInspection) => ReturnType<typeof inspectFrozenReviewCorpus>;
    const pages = await withFrozenReviewCorpusInspection(manifest, async (inspect) => {
      scoped = inspect;
      const first = await inspect({ op: "blob", sha: f.rawOid, limit: 7 });
      const second = await inspect({ op: "blob", sha: f.rawOid, offset: 7, limit: 7 });
      expect(first.digest).toBe(second.digest);
      expect(first.page.nextOffset).toBe(7);
      expect(second.page.offset).toBe(7);
      return [first.data, second.data];
    });
    expect(pages.map((page) => Buffer.from(page, "base64").toString("hex")).join("")).toBe(
      f.raw.subarray(0, 14).toString("hex"),
    );
    expect(() => scoped({ op: "metadata" })).toThrow("scope has ended");

    await chmod(manifest.manifestPath, 0o600);
    await expect(
      withFrozenReviewCorpusInspection(manifest.manifestPath, async (inspect) => {
        await inspect({ op: "metadata" });
        await writeFile(manifest.manifestPath, JSON.stringify({ ...manifest, repositoryId: "tampered" }));
        throw new Error("callback citation failure");
      }),
    ).rejects.toThrow("digest");
    await expect(inspectFrozenReviewCorpus(manifest, { op: "metadata" })).rejects.toThrow("digest");
  } finally {
    await cleanup(f.root);
  }
});

test("scoped inspection drains an outstanding read and rejects pack tampering despite a thrown callback", async () => {
  const f = await fixture();
  try {
    const manifest = await createFrozenReviewCorpus(f.input);
    let inspectionSettled = false;
    await expect(
      withFrozenReviewCorpusInspection(manifest, async (inspect) => {
        void inspect({ op: "blob", sha: f.rawOid, limit: 7 })
          .finally(() => {
            inspectionSettled = true;
          })
          .catch(() => {});
        const packName = (await readdir(join(manifest.gitDirectory, "objects", "pack"))).find((name) =>
          name.endsWith(".pack"),
        );
        if (packName === undefined) throw new Error("Fixture did not export a pack");
        const packPath = join(manifest.gitDirectory, "objects", "pack", packName);
        const bytes = await readFile(packPath);
        bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 0xff;
        await chmod(packPath, 0o600);
        await writeFile(packPath, bytes);
        throw new Error("callback failure must not mask pack tampering");
      }),
    ).rejects.not.toThrow("callback failure must not mask pack tampering");
    expect(inspectionSettled).toBeTrue();
  } finally {
    await cleanup(f.root);
  }
});

test("a diff exceeding 8 MiB fails rather than returning a successful excerpt or partial page", async () => {
  const f = await fixture();
  try {
    git(f.source, ["checkout", "--quiet", "head"]);
    await writeFile(join(f.source, "large.txt"), "new data line\n".repeat(700_000));
    git(f.source, ["add", "large.txt"]);
    git(f.source, ["commit", "--quiet", "-m", "large allowed head"]);
    const head = sha(f.source, "HEAD");
    const manifest = await createFrozenReviewCorpus({ ...f.input, headSha: head, ci: { head, checks: [] } });
    await expect(
      inspectFrozenReviewCorpus(manifest, { op: "diff", baseSha: f.mergeBase, headSha: head, limit: 1 }),
    ).rejects.toThrow("output byte limit");
  } finally {
    await cleanup(f.root);
  }
}, 60_000);

test("rejects corrupted pack contents even when the manifest and indexed object names are unchanged", async () => {
  const f = await fixture();
  try {
    const manifest = await createFrozenReviewCorpus(f.input);
    await collect(manifest, { op: "tree", sha: f.head });
    const packName = (await readdir(join(manifest.gitDirectory, "objects", "pack"))).find((name) =>
      name.endsWith(".pack"),
    );
    if (packName === undefined) throw new Error("Fixture did not export a pack");
    const packPath = join(manifest.gitDirectory, "objects", "pack", packName);
    const bytes = await readFile(packPath);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 0xff;
    await chmod(packPath, 0o600);
    await writeFile(packPath, bytes);
    await expect(inspectFrozenReviewCorpus(manifest, { op: "tree", sha: f.head })).rejects.toThrow();
  } finally {
    await cleanup(f.root);
  }
});

function pullRequest(title: string, body: string): FrozenReviewPullRequest {
  const observation = createDescriptionObservationV1({ title, body });
  return {
    number: 42,
    title,
    body,
    observedDescriptionDigest: observation.observedDescriptionDigest,
    projectionDigest: observation.projection.projectionDigest,
    intentProjection: observation.projection,
  };
}

test("freezes complete Unicode PR prose and coherent intent metadata without replacing raw bytes with a projection", async () => {
  const f = await fixture();
  try {
    const title = `계약 변경 é\r\n${"제목 ".repeat(300)}`;
    const body = `## 의도\r\n${"원문 é 와 호출자 계약을 보존합니다.\r\n".repeat(3_000)}마지막 원문  \r\n`;
    const input = pullRequest(title, body);
    const observation = createDescriptionObservationV1({ title, body });
    expect(observation.title).not.toBe(title);
    expect(observation.body).not.toBe(body);
    expect(observation.projection.title.omittedUtf8Bytes).toBeGreaterThan(0);
    expect(observation.projection.body.omittedUtf8Bytes).toBeGreaterThan(0);
    const mutable = structuredClone(input);
    const exporting = createFrozenReviewCorpus({ ...f.input, pullRequest: mutable });
    (mutable as { body: string }).body = "caller mutation must not replace the snapshot";
    const manifest = await exporting;
    expect(manifest.pullRequest).toEqual(input);
    expect(Object.isFrozen(manifest.pullRequest)).toBeTrue();
    expect(Object.isFrozen(manifest.pullRequest?.intentProjection)).toBeTrue();
    const saved = JSON.parse(await readFile(manifest.manifestPath, "utf8")) as FrozenReviewCorpusManifest;
    expect(saved.pullRequest).toEqual(input);
    const { manifestDigest, ...unsigned } = manifest;
    expect(manifestDigest).toBe(digest(Buffer.from(canonicalizeJson(unsigned as unknown as JsonValue))));
    const { pullRequest: _description, ...withoutDescription } = unsigned;
    expect(manifestDigest).not.toBe(digest(Buffer.from(canonicalizeJson(withoutDescription as unknown as JsonValue))));
    const bytes = await collect(manifest.manifestPath, { op: "metadata" });
    expect(bytes.length).toBeGreaterThan(65_536);
    const metadata = JSON.parse(bytes.toString("utf8")) as { pullRequest: FrozenReviewPullRequest; headSha: string };
    expect(metadata.pullRequest).toEqual(input);
    expect(Buffer.from(metadata.pullRequest.title)).toEqual(Buffer.from(title));
    expect(Buffer.from(metadata.pullRequest.body)).toEqual(Buffer.from(body));
    expect(metadata.headSha).toBe(f.head);
    expect(bytes.toString("utf8")).not.toContain(manifest.gitDirectory);
    expect(bytes.toString("utf8")).not.toContain(manifest.manifestPath);
    expect(await inspectFrozenReviewCorpus(manifest, { op: "metadata", limit: 1 })).toMatchObject({
      digest: digest(bytes),
      page: { returnedBytes: 1, totalBytes: bytes.length, nextOffset: 1 },
    });

    const toy = await createFrozenReviewCorpus(f.input);
    expect(Object.hasOwn(toy, "pullRequest")).toBeFalse();
    expect(await collect(toy, { op: "metadata" })).toEqual(
      Buffer.from(
        canonicalizeJson({
          version: toy.version,
          repositoryId: toy.repositoryId,
          headSha: toy.headSha,
          baseSha: toy.baseSha,
          mergeBaseSha: toy.mergeBaseSha,
          staticCI: toy.staticCI as unknown as JsonValue,
          objectCount: toy.objectIds.length,
          manifestDigest: toy.manifestDigest,
        }),
      ),
    );
  } finally {
    await cleanup(f.root);
  }
}, 60_000);

test("rejects malformed, oversized or inconsistent supplied PR metadata instead of stripping it", async () => {
  const f = await fixture();
  try {
    const valid = pullRequest("정확한 제목", "원문 본문\r\n");
    const projection = createDescriptionObservationV1(valid).projection;
    const invalid: unknown[] = [
      undefined,
      null,
      { ...valid, number: 0 },
      { ...valid, number: 1.5 },
      { ...valid, number: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, title: 42 },
      { ...valid, body: null },
      { ...valid, observedDescriptionDigest: "--all" },
      { ...valid, observedDescriptionDigest: "f".repeat(64) },
      { ...valid, observedDescriptionDigest: valid.observedDescriptionDigest.toUpperCase() },
      { ...valid, projectionDigest: "f".repeat(64) },
      { ...valid, projectionDigest: valid.projectionDigest.toUpperCase() },
      { ...valid, title: "different description" },
      { ...valid, intentProjection: null },
      { ...valid, intentProjection: { ...projection, untrustedData: false } },
      { ...valid, intentProjection: { ...projection, title: { ...projection.title, totalUtf8Bytes: 0 } } },
      { ...valid, intentProjection: { ...projection, extra: "not in the host projection" } },
      { ...valid, headSha: f.future },
      { ...valid, credentials: "must not be accepted" },
      { ...valid, title: "x".repeat(MAX_PR_TITLE_BYTES + 1) },
      { ...valid, body: "x".repeat(MAX_PR_BODY_BYTES + 1) },
    ];
    for (const description of invalid) {
      await expect(
        createFrozenReviewCorpus({ ...f.input, pullRequest: description } as CreateFrozenReviewCorpusInput),
      ).rejects.toThrow();
      expect(await readdir(f.destination)).toEqual([]);
    }
    await expect(
      createFrozenReviewCorpus({
        ...f.input,
        pullRequest: valid,
        ci: { head: f.base, checks: [] },
      }),
    ).rejects.toThrow("exact-head");
    await expect(
      createFrozenReviewCorpus({
        ...f.input,
        pullRequest: valid,
        ci: { head: f.head, checks: ["x".repeat(8 * 1024 * 1024)] },
      }),
    ).rejects.toThrow("Manifest exceeds its byte limit");
    expect(await readdir(f.destination)).toEqual([]);
  } finally {
    await cleanup(f.root);
  }
}, 60_000);

test("revalidates PR metadata on every load and binds raw bytes beyond normalized description identities", async () => {
  const f = await fixture();
  try {
    const description = pullRequest("제목 é", "본문\r\n");
    const manifest = await createFrozenReviewCorpus({ ...f.input, pullRequest: description });
    await collect(manifest, { op: "metadata" });
    await chmod(manifest.manifestPath, 0o600);
    const { manifestDigest: _digest, ...unsigned } = manifest;
    const reseal = (value: unknown) => ({
      ...unsigned,
      pullRequest: value,
      manifestDigest: digest(
        Buffer.from(canonicalizeJson({ ...unsigned, pullRequest: value } as unknown as JsonValue)),
      ),
    });
    const malformed: unknown[] = [
      null,
      { ...description, number: 0 },
      { ...description, body: "changed content" },
      { ...description, headSha: f.future },
      { ...description, intentProjection: { schemaVersion: 1 } },
    ];
    for (const value of malformed) {
      await writeFile(manifest.manifestPath, JSON.stringify(reseal(value)));
      await expect(inspectFrozenReviewCorpus(manifest.manifestPath, { op: "metadata" })).rejects.toThrow();
    }
    const normalized = createDescriptionObservationV1(description);
    const sameNormalizedIdentity = { ...description, title: normalized.title, body: normalized.body };
    expect(createDescriptionObservationV1(sameNormalizedIdentity).observedDescriptionDigest).toBe(
      description.observedDescriptionDigest,
    );
    await writeFile(manifest.manifestPath, JSON.stringify({ ...manifest, pullRequest: sameNormalizedIdentity }));
    await expect(inspectFrozenReviewCorpus(manifest.manifestPath, { op: "metadata" })).rejects.toThrow(
      "Manifest digest mismatch",
    );
    await writeFile(manifest.manifestPath, JSON.stringify(reseal(sameNormalizedIdentity)));
    await expect(inspectFrozenReviewCorpus(manifest, { op: "metadata" })).rejects.toThrow("Manifest handle differs");
    await writeFile(manifest.manifestPath, JSON.stringify(manifest));
    expect(JSON.parse((await collect(manifest, { op: "metadata" })).toString("utf8")).pullRequest).toEqual(description);
  } finally {
    await cleanup(f.root);
  }
}, 60_000);
