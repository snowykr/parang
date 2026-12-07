import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliIo, runCli } from "../src/cli/main.js";
import { parangRevision, parangRoot, parangVersion, shortRevision, versionLine } from "../src/version.js";

const scratch = mkdtempSync(join(tmpdir(), "parang-version-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
function tree(name: string, version = "1.2.3"): string {
  const root = join(scratch, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "parang", version, private: true })}\n`);
  return root;
}
function capture(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    stdout,
    stderr,
  };
}

test("a checkout reports package.json's version and its own HEAD", () => {
  const root = tree("checkout", "4.5.6");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "package.json");
  git(root, "commit", "-q", "-m", "fixture");
  expect(parangVersion(root)).toBe("4.5.6");
  const head = git(root, "rev-parse", "HEAD");
  expect(parangRevision(root)).toBe(head);
  expect(shortRevision(head)).toBe(head.slice(0, 7));
});

test("a staged runtime reports the REVISION the stager wrote next to the app", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const app = tree("runtime/worker/.release-1/app");
  writeFileSync(join(scratch, "runtime/worker/.release-1/REVISION"), `${commit}\n`);
  expect(parangRevision(app)).toBe(commit);
  expect(parangVersion(app)).toBe("1.2.3");
});

test("the revision is read where parang-stage-runtime writes it for both roles", () => {
  const commit = "89abcdef0123456789abcdef0123456789abcdef";
  const source = tree("stager/source", "7.8.9");
  for (const directory of ["src", "node_modules"]) mkdirSync(join(source, directory));
  for (const file of ["bun.lock", "tsconfig.json", "biome.json"]) writeFileSync(join(source, file), "{}\n");
  const tools = join(scratch, "stager", "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "git"), `#!/bin/sh\nprintf '%s\\n' ${commit}\n`, { mode: 0o755 });
  const bun = join(scratch, "stager", "bun");
  writeFileSync(bun, "test executable", { mode: 0o755 });
  const runtime = join(scratch, "stager", "runtime");
  for (const role of ["control", "worker"]) {
    const result = Bun.spawnSync(["sh", join(parangRoot(), "systemd", "user", "parang-stage-runtime"), role], {
      env: {
        ...process.env,
        PATH: `${tools}:${process.env.PATH}`,
        PARANG_SOURCE_ROOT: source,
        PARANG_RUNTIME_ROOT: runtime,
        PARANG_BUN_SOURCE: bun,
      },
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const app = join(runtime, role, "current", "app");
    expect(parangRevision(app)).toBe(commit);
    expect(parangVersion(app)).toBe("7.8.9");
  }
});

test("a tree without .git never reports an enclosing repository's HEAD", () => {
  const enclosing = tree("enclosing");
  git(enclosing, "init", "-q", "-b", "main");
  git(enclosing, "add", "package.json");
  git(enclosing, "commit", "-q", "-m", "fixture");
  const installed = tree("enclosing/lib/parang");
  expect(parangRevision(installed)).toBeUndefined();
  writeFileSync(join(enclosing, "lib", "REVISION"), "not a commit\n");
  expect(parangRevision(installed)).toBeUndefined();
});

test("the version line abbreviates a known revision and names an unknown one", () => {
  const revision = "0123456789abcdef0123456789abcdef01234567";
  expect(versionLine({ version: "1.2.3", revision })).toBe("parang 1.2.3 (0123456)");
  expect(versionLine({ version: "1.2.3", revision: undefined })).toBe("parang 1.2.3 (unknown)");
});

test("parang --version and parang version print the version and revision", async () => {
  const version = (JSON.parse(readFileSync(join(parangRoot(), "package.json"), "utf8")) as { version: string }).version;
  const commit = parangRevision();
  const revision = commit === undefined ? null : shortRevision(commit);
  for (const argv of [["--version"], ["version"]]) {
    const output = capture();
    expect(await runCli(argv, { io: output.io })).toBe(0);
    expect(output.stdout).toEqual([`parang ${version} (${revision ?? "unknown"})\n`]);
    expect(output.stderr).toEqual([]);
  }
  for (const argv of [
    ["--json", "--version"],
    ["version", "--json"],
  ]) {
    const output = capture();
    expect(await runCli(argv, { io: output.io })).toBe(0);
    expect(JSON.parse(output.stdout.join(""))).toEqual({
      ok: true,
      data: { version, revision, commit: commit ?? null },
    });
  }
});

test("--version is refused after a command and takes no arguments", async () => {
  for (const argv of [
    ["repo", "list", "--version"],
    ["--version", "extra"],
  ]) {
    const output = capture();
    expect(await runCli(argv, { io: output.io })).toBe(2);
    expect(output.stdout).toEqual([]);
    expect(output.stderr.join("")).toStartWith("USAGE: ");
  }
});
