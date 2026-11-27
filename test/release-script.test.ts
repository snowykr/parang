import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every test runs the script in a clone of a temporary bare origin, with a fake gh
// first on PATH that records its arguments. The real repository and GitHub are never used.

const script = join(import.meta.dir, "..", "scripts", "release.ts");
const scratch = mkdtempSync(join(tmpdir(), "parang-release-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const changelog = `# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- Something new.

### Fixed

- Something broken.

## [0.1.0] - 2026-10-13

Initial deployment.
`;

interface Fixture {
  readonly origin: string;
  readonly clone: string;
  readonly ghLog: string;
  readonly env: Record<string, string>;
}

let fixtures = 0;
function fixture(options: { readonly ghFails?: string } = {}): Fixture {
  const base = join(scratch, `f${++fixtures}`);
  const home = join(base, "home");
  const bin = join(base, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin);
  const ghLog = join(base, "gh.log");
  // The fake gh records each call as tab-separated arguments and copies the notes
  // file at call time; with FAKE_GH_FAIL set it fails that subcommand.
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
{ printf 'gh'; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\n'; } >> "$FAKE_GH_LOG"
prev=
for a in "$@"; do
  if [ "$prev" = "--notes-file" ]; then cat "$a" > "$FAKE_GH_LOG.notes"; fi
  prev=$a
done
if [ -n "\${FAKE_GH_FAIL:-}" ] && [ "$1" = "\${FAKE_GH_FAIL}" ]; then echo "fake gh failure" >&2; exit 1; fi
exit 0
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home,
    TMPDIR: base,
    // bun test runs in UTC; the script dates a release in local time.
    TZ: "UTC",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    FAKE_GH_LOG: ghLog,
    ...(options.ghFails === undefined ? {} : { FAKE_GH_FAIL: options.ghFails }),
  };
  const origin = join(base, "origin.git");
  const clone = join(base, "clone");
  git(base, env, "init", "-q", "--bare", "-b", "main", origin);
  git(base, env, "clone", "-q", origin, clone);
  git(clone, env, "symbolic-ref", "HEAD", "refs/heads/main");
  writeFileSync(
    join(clone, "package.json"),
    `{\n  "name": "parang",\n  "version": "0.1.0",\n  "private": true,\n  "dependencies": {\n    "version": "9.9.9"\n  }\n}\n`,
  );
  writeFileSync(join(clone, "CHANGELOG.md"), changelog);
  git(clone, env, "add", ".");
  git(clone, env, "commit", "-q", "-m", "Initial");
  git(clone, env, "push", "-q", "origin", "main");
  git(clone, env, "checkout", "-q", "-b", "develop");
  git(clone, env, "push", "-q", "origin", "develop");
  return { origin, clone, ghLog, env };
}

function git(cwd: string, env: Record<string, string>, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function release(f: Fixture, ...args: string[]): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: f.clone,
    env: f.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function ghCalls(f: Fixture): string[][] {
  if (!existsSync(f.ghLog)) return [];
  return readFileSync(f.ghLog, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => line.split("\t").slice(1));
}

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function packageVersion(f: Fixture): unknown {
  return (JSON.parse(readFileSync(join(f.clone, "package.json"), "utf8")) as { version: unknown }).version;
}

/** prepare 0.2.0 on a branch, merge it into develop and promote develop to main on origin. */
function preparedMain(f: Fixture): void {
  git(f.clone, f.env, "checkout", "-q", "-b", "release-0.2.0", "develop");
  expect(release(f, "prepare", "0.2.0").code).toBe(0);
  git(f.clone, f.env, "commit", "-q", "-am", "Prepare release 0.2.0");
  git(f.clone, f.env, "checkout", "-q", "develop");
  git(f.clone, f.env, "merge", "-q", "--ff-only", "release-0.2.0");
  git(f.clone, f.env, "checkout", "-q", "main");
  git(f.clone, f.env, "merge", "-q", "--ff-only", "develop");
  git(f.clone, f.env, "push", "-q", "origin", "main", "develop");
}

function expectRefused(result: { code: number; stdout: string; stderr: string }, message: string): void {
  expect(result.code).toBe(1);
  expect(result.stderr).toStartWith("release: refused: ");
  expect(result.stderr).toContain(message);
}

const timeout = 30_000;

test(
  "prepare sets the version, moves Unreleased into a dated section and keeps an empty Unreleased",
  () => {
    const f = fixture();
    git(f.clone, f.env, "checkout", "-q", "-b", "release-0.2.0");
    const before = git(f.clone, f.env, "rev-parse", "HEAD");
    const result = release(f, "prepare", "0.2.0");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("bun scripts/release.ts publish");
    expect(readFileSync(join(f.clone, "package.json"), "utf8")).toBe(
      `{\n  "name": "parang",\n  "version": "0.2.0",\n  "private": true,\n  "dependencies": {\n    "version": "9.9.9"\n  }\n}\n`,
    );
    expect(readFileSync(join(f.clone, "CHANGELOG.md"), "utf8")).toBe(
      changelog.replace("## [Unreleased]\n", `## [Unreleased]\n\n## [0.2.0] - ${today()}\n`),
    );
    // It commits and pushes nothing.
    expect(git(f.clone, f.env, "rev-parse", "HEAD")).toBe(before);
    expect(git(f.clone, f.env, "status", "--porcelain")).toBe("M CHANGELOG.md\n M package.json");
    expect(ghCalls(f)).toEqual([]);
  },
  timeout,
);

test(
  "prepare refuses a dirty tree, main, a detached HEAD, a malformed or old version and an empty Unreleased",
  () => {
    const f = fixture();
    git(f.clone, f.env, "checkout", "-q", "main");
    expectRefused(release(f, "prepare", "0.2.0"), "prepare runs on a branch from develop, not on main");
    git(f.clone, f.env, "checkout", "-q", "--detach", "develop");
    expectRefused(release(f, "prepare", "0.2.0"), "HEAD is detached");
    git(f.clone, f.env, "checkout", "-q", "-b", "release");

    writeFileSync(join(f.clone, "stray.txt"), "untracked\n");
    expectRefused(release(f, "prepare", "0.2.0"), "The working tree is not clean");
    rmSync(join(f.clone, "stray.txt"));

    for (const version of ["v0.2.0", "0.2", "0.2.0-rc.1", "01.2.0"])
      expectRefused(release(f, "prepare", version), `${version} is not a release version of the form X.Y.Z`);
    for (const version of ["0.1.0", "0.0.9"])
      expectRefused(release(f, "prepare", version), `${version} is not newer than package.json's version 0.1.0`);

    git(f.clone, f.env, "tag", "-a", "v0.3.0", "-m", "parang v0.3.0");
    expectRefused(release(f, "prepare", "0.2.0"), "0.2.0 is not newer than the latest tag v0.3.0");
    expectRefused(release(f, "prepare", "0.3.0"), "0.3.0 is not newer than the latest tag v0.3.0");
    git(f.clone, f.env, "tag", "-d", "v0.3.0");

    writeFileSync(join(f.clone, "CHANGELOG.md"), `${changelog}\n## [0.2.0] - 2026-11-01\n\nAlready released.\n`);
    git(f.clone, f.env, "commit", "-q", "-am", "Duplicate section");
    expectRefused(release(f, "prepare", "0.2.0"), "CHANGELOG.md already has a [0.2.0] section");

    writeFileSync(join(f.clone, "CHANGELOG.md"), changelog.replace("## [Unreleased]", "## Unreleased"));
    git(f.clone, f.env, "commit", "-q", "-am", "No unreleased section");
    expectRefused(release(f, "prepare", "0.2.0"), "CHANGELOG.md has no ## [Unreleased] section");

    writeFileSync(
      join(f.clone, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Added\n\n### Fixed\n\n## [0.1.0] - 2026-10-13\n\nInitial deployment.\n",
    );
    git(f.clone, f.env, "commit", "-q", "-am", "Empty unreleased");
    expectRefused(
      release(f, "prepare", "0.2.0"),
      "CHANGELOG.md [Unreleased] is empty; add entries or pass --allow-empty",
    );
    expect(packageVersion(f)).toBe("0.1.0");
    expect(git(f.clone, f.env, "status", "--porcelain")).toBe("");

    expect(release(f, "prepare", "0.2.0", "--allow-empty").code).toBe(0);
    expect(packageVersion(f)).toBe("0.2.0");
    expect(readFileSync(join(f.clone, "CHANGELOG.md"), "utf8")).toContain(
      `## [Unreleased]\n\n## [0.2.0] - ${today()}\n\n### Added\n\n### Fixed\n\n## [0.1.0]`,
    );
  },
  timeout,
);

test(
  "prepare and publish reject usage errors with exit code 2",
  () => {
    const f = fixture();
    for (const args of [[], ["bogus"], ["prepare"], ["prepare", "0.2.0", "0.3.0"], ["publish", "--force"]]) {
      const result = release(f, ...args);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("Usage:");
    }
  },
  timeout,
);

test(
  "publish tags main's HEAD, pushes the tag and creates the release from the CHANGELOG section",
  () => {
    const f = fixture();
    git(f.clone, f.env, "tag", "-a", "v0.1.0", "-m", "parang v0.1.0", "main");
    git(f.clone, f.env, "push", "-q", "origin", "v0.1.0");
    preparedMain(f);
    const head = git(f.clone, f.env, "rev-parse", "HEAD");

    const dry = release(f, "publish", "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain(`git tag -a v0.2.0 -m 'parang v0.2.0' ${head}`);
    expect(dry.stdout).toContain("git push origin refs/tags/v0.2.0");
    expect(dry.stdout).toContain("gh release create v0.2.0 --title 'parang v0.2.0' --notes-file");
    expect(dry.stdout).toContain("- Something new.");
    expect(git(f.clone, f.env, "tag", "--list", "v0.2.0")).toBe("");
    expect(git(f.origin, f.env, "tag", "--list", "v0.2.0")).toBe("");
    expect(ghCalls(f)).toEqual([]);

    const result = release(f, "publish");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Published v0.2.0");
    expect(git(f.origin, f.env, "cat-file", "-t", "refs/tags/v0.2.0")).toBe("tag");
    expect(git(f.origin, f.env, "rev-parse", "refs/tags/v0.2.0^{commit}")).toBe(head);
    expect(git(f.origin, f.env, "for-each-ref", "--format=%(contents)", "refs/tags/v0.2.0")).toBe("parang v0.2.0");
    const calls = ghCalls(f);
    expect(calls).toHaveLength(1);
    const create = calls[0]!;
    expect(create.slice(0, 5)).toEqual(["release", "create", "v0.2.0", "--title", "parang v0.2.0"]);
    expect(create[5]).toBe("--notes-file");
    expect(create.slice(7)).toEqual(["--verify-tag"]);
    expect(readFileSync(`${f.ghLog}.notes`, "utf8")).toBe(
      "### Added\n\n- Something new.\n\n### Fixed\n\n- Something broken.\n",
    );
    // The temporary notes file is removed after a successful release.
    expect(existsSync(create[6]!)).toBe(false);

    // A second publish of the same version is refused.
    expectRefused(release(f, "publish"), "Tag v0.2.0 already exists locally");
  },
  timeout,
);

test(
  "publish refuses off main, on a dirty tree and when main differs from origin/main",
  () => {
    const f = fixture();
    preparedMain(f);
    git(f.clone, f.env, "checkout", "-q", "develop");
    expectRefused(release(f, "publish"), "publish runs on main, not develop");
    git(f.clone, f.env, "checkout", "-q", "main");

    writeFileSync(join(f.clone, "CHANGELOG.md"), `${changelog}\nedit\n`);
    expectRefused(release(f, "publish"), "The working tree is not clean");
    git(f.clone, f.env, "checkout", "-q", "--", "CHANGELOG.md");

    // A local commit not on origin.
    git(f.clone, f.env, "commit", "-q", "--allow-empty", "-m", "Local only");
    expectRefused(release(f, "publish"), "is not equal to origin/main");
    git(f.clone, f.env, "reset", "-q", "--hard", "HEAD~1");

    // origin/main moved on: publish fetches before comparing.
    const other = join(f.clone, "..", "other");
    git(f.clone, f.env, "clone", "-q", "-b", "main", f.origin, other);
    git(other, f.env, "commit", "-q", "--allow-empty", "-m", "Remote only");
    git(other, f.env, "push", "-q", "origin", "main");
    expectRefused(release(f, "publish"), "is not equal to origin/main");

    expect(git(f.origin, f.env, "tag", "--list")).toBe("");
    expect(ghCalls(f)).toEqual([]);
  },
  timeout,
);

test(
  "publish refuses an existing or older tag and a version without a CHANGELOG section",
  () => {
    const f = fixture();
    preparedMain(f);

    // A tag that exists only locally.
    git(f.clone, f.env, "tag", "-a", "v0.2.0", "-m", "parang v0.2.0");
    expectRefused(release(f, "publish"), "Tag v0.2.0 already exists locally");
    git(f.clone, f.env, "tag", "-d", "v0.2.0");

    // A tag that exists only on origin; publish fetches tags, so it is found locally too.
    git(f.origin, f.env, "tag", "-a", "v0.2.0", "-m", "parang v0.2.0", "main");
    expectRefused(release(f, "publish"), "Tag v0.2.0 already exists locally");
    git(f.origin, f.env, "tag", "-d", "v0.2.0");
    git(f.clone, f.env, "tag", "-d", "v0.2.0");

    // A newer release tag already exists.
    git(f.origin, f.env, "tag", "-a", "v0.10.0", "-m", "parang v0.10.0", "main");
    expectRefused(release(f, "publish"), "package.json's version 0.2.0 is not newer than the latest tag v0.10.0");
    git(f.origin, f.env, "tag", "-d", "v0.10.0");
    git(f.clone, f.env, "tag", "-d", "v0.10.0");

    // The version has no CHANGELOG section.
    writeFileSync(join(f.clone, "CHANGELOG.md"), changelog);
    git(f.clone, f.env, "commit", "-q", "-am", "Drop the section");
    git(f.clone, f.env, "push", "-q", "origin", "main");
    expectRefused(release(f, "publish"), "CHANGELOG.md has no [0.2.0] section");

    expect(git(f.origin, f.env, "tag", "--list")).toBe("");
    expect(ghCalls(f).filter((call) => call[0] === "release")).toEqual([]);
  },
  timeout,
);

test(
  "publish refuses a tag that exists on origin under a name fetch cannot bring in",
  () => {
    const f = fixture();
    preparedMain(f);
    // A local tag of the same name pointing elsewhere makes the tag fetch fail; nothing is created.
    git(f.origin, f.env, "tag", "-a", "v0.2.0", "-m", "parang v0.2.0", "main");
    git(f.clone, f.env, "tag", "v0.2.0", "main~1");
    const result = release(f, "publish");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("release: refused: git fetch");
    expect(git(f.origin, f.env, "rev-parse", "refs/tags/v0.2.0^{commit}")).toBe(
      git(f.clone, f.env, "rev-parse", "HEAD"),
    );
    expect(ghCalls(f)).toEqual([]);
  },
  timeout,
);

test(
  "publish reports a failed release creation after the tag push with the command that finishes it",
  () => {
    const f = fixture({ ghFails: "release" });
    preparedMain(f);
    const result = release(f, "publish");
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("release: failed: gh release create v0.2.0");
    expect(result.stderr).toContain("Done so far: tag v0.2.0 created, tag v0.2.0 pushed.");
    expect(git(f.origin, f.env, "cat-file", "-t", "refs/tags/v0.2.0")).toBe("tag");
    // The notes file stays for the printed command.
    const create = ghCalls(f).at(-1)!;
    expect(readFileSync(create[6]!, "utf8")).toContain("- Something new.");
    expect(result.stderr).toContain(`--notes-file ${create[6]}`);
  },
  timeout,
);
