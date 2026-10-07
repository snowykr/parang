import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("systemd/user/parang-stage-runtime");

test("staging tracked source contracts never replaces the sibling runtime", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-stage-test-"));
  try {
    const source = join(root, "source");
    const runtime = join(root, "runtime");
    const tools = join(root, "tools");
    mkdirSync(tools);
    // The test checks staging ownership, not git revision discovery.
    writeFileSync(join(tools, "git"), "#!/bin/sh\nprintf 'test-revision\\n'\n", { mode: 0o755 });
    for (const directory of ["src/contracts", "node_modules"]) mkdirSync(join(source, directory), { recursive: true });
    for (const file of ["package.json", "bun.lock", "tsconfig.json", "biome.json"])
      writeFileSync(join(source, file), "{}\n");
    writeFileSync(join(source, "src", "version"), "first");
    const canonicalContract = readFileSync(resolve("src/contracts/canonical.ts"), "utf8");
    writeFileSync(join(source, "src", "contracts", "canonical.ts"), canonicalContract);
    expect(existsSync(join(source, "contracts"))).toBe(false);
    const bun = join(root, "bun");
    writeFileSync(bun, "test executable", { mode: 0o755 });
    const env = {
      ...process.env,
      PATH: `${tools}:${process.env.PATH}`,
      PARANG_SOURCE_ROOT: source,
      PARANG_RUNTIME_ROOT: runtime,
      PARANG_BUN_SOURCE: bun,
    };
    const stage = (role: string) => {
      execFileSync("sh", [script, role], { env });
      const app = join(runtime, role, "current", "app");
      expect(readFileSync(join(app, "src", "contracts", "canonical.ts"), "utf8")).toBe(canonicalContract);
      expect(existsSync(join(app, "contracts"))).toBe(false);
    };
    stage("control");
    stage("worker");
    expect(lstatSync(join(runtime, "worker", "current")).isSymbolicLink()).toBe(true);
    writeFileSync(join(runtime, "worker", "current", "live-worker-marker"), "do not remove");
    writeFileSync(join(source, "src", "version"), "second");
    stage("control");
    expect(readFileSync(join(runtime, "control", "current", "app", "src", "version"), "utf8")).toBe("second");
    expect(readFileSync(join(runtime, "worker", "current", "app", "src", "version"), "utf8")).toBe("first");
    expect(readFileSync(join(runtime, "worker", "current", "live-worker-marker"), "utf8")).toBe("do not remove");
    writeFileSync(join(runtime, "control", "current", "live-control-marker"), "do not remove");
    stage("worker");
    expect(readFileSync(join(runtime, "worker", "current", "app", "src", "version"), "utf8")).toBe("second");
    expect(readFileSync(join(runtime, "control", "current", "live-control-marker"), "utf8")).toBe("do not remove");
    expect(spawnSync("sh", [script, "../worker"], { env }).status).toBe(2);
    expect(readFileSync(join(runtime, "control", "current", "live-control-marker"), "utf8")).toBe("do not remove");
    rmSync(join(source, "package.json"));
    expect(spawnSync("sh", [script, "control"], { env }).status).not.toBe(0);
    expect(readFileSync(join(runtime, "control", "current", "live-control-marker"), "utf8")).toBe("do not remove");
    expect(readFileSync(join(runtime, "worker", "current", "app", "src", "version"), "utf8")).toBe("second");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker staging retains current and two validated rollback releases", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-stage-retention-"));
  try {
    const source = join(root, "source");
    const runtime = join(root, "runtime");
    const tools = join(root, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "git"), "#!/bin/sh\nprintf 'test-revision\\n'\n", { mode: 0o755 });
    for (const directory of ["src/contracts", "node_modules"]) mkdirSync(join(source, directory), { recursive: true });
    for (const file of ["package.json", "bun.lock", "tsconfig.json", "biome.json"])
      writeFileSync(join(source, file), "{}\n");
    writeFileSync(join(source, "src", "version"), "one");
    writeFileSync(
      join(source, "src", "contracts", "canonical.ts"),
      readFileSync(resolve("src/contracts/canonical.ts"), "utf8"),
    );
    const bun = join(root, "bun");
    writeFileSync(bun, "test executable", { mode: 0o755 });
    const env = {
      ...process.env,
      PATH: `${tools}:${process.env.PATH}`,
      PARANG_SOURCE_ROOT: source,
      PARANG_RUNTIME_ROOT: runtime,
      PARANG_BUN_SOURCE: bun,
    };
    const stage = () => execFileSync("sh", [script, "worker"], { env });
    stage();
    const worker = join(runtime, "worker");
    mkdirSync(join(worker, ".release-bad"));
    symlinkSync(join(worker, ".release-1"), join(worker, ".release-link"));
    for (const version of ["two", "three", "four"]) {
      writeFileSync(join(source, "src", "version"), version);
      stage();
    }
    const releases = readdirSync(worker).filter((name) => /^\.release-[1-9][0-9]*$/.test(name));
    expect(releases).toHaveLength(3);
    expect(readFileSync(join(worker, "current", "app", "src", "version"), "utf8")).toBe("four");
    expect(existsSync(join(worker, ".release-bad"))).toBe(true);
    expect(lstatSync(join(worker, ".release-link")).isSymbolicLink()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker staging recovers from interrupted current-link promotion without replacing unrelated entries", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-stage-interrupted-promotion-"));
  try {
    const source = join(root, "source");
    const runtime = join(root, "runtime");
    const tools = join(root, "tools");
    const interruptingTools = join(root, "interrupting-tools");
    mkdirSync(tools);
    mkdirSync(interruptingTools);
    writeFileSync(join(tools, "git"), "#!/bin/sh\nprintf 'test-revision\\n'\n", { mode: 0o755 });
    writeFileSync(
      join(interruptingTools, "mv"),
      "#!/bin/sh\n" +
        'if [ "$1" = "-Tf" ]; then\n' +
        "  shift\n" +
        "  source=$1\n" +
        "  target=$2\n" +
        '  case "$source" in\n' +
        '    "$PARANG_RUNTIME_ROOT"/worker/.current-link.*/current)\n' +
        '      [ "$target" = "$PARANG_RUNTIME_ROOT/worker/current" ] || exit 97\n' +
        '      [ -L "$source" ] || exit 98\n' +
        '      [ "$(readlink "$source")" = ".release-1" ] || exit 99\n' +
        '      kill -KILL "$PPID"\n' +
        "      exit 100\n" +
        "      ;;\n" +
        "  esac\n" +
        "fi\n" +
        'exec /bin/mv "$@"\n',
      { mode: 0o755 },
    );
    for (const directory of ["src/contracts", "node_modules"]) mkdirSync(join(source, directory), { recursive: true });
    for (const file of ["package.json", "bun.lock", "tsconfig.json", "biome.json"])
      writeFileSync(join(source, file), "{}\n");
    writeFileSync(join(source, "src", "version"), "first");
    writeFileSync(
      join(source, "src", "contracts", "canonical.ts"),
      readFileSync(resolve("src/contracts/canonical.ts"), "utf8"),
    );
    const bun = join(root, "bun");
    writeFileSync(bun, "test executable", { mode: 0o755 });
    const env = {
      ...process.env,
      PATH: `${tools}:${process.env.PATH}`,
      PARANG_SOURCE_ROOT: source,
      PARANG_RUNTIME_ROOT: runtime,
      PARANG_BUN_SOURCE: bun,
    };

    const interrupted = spawnSync("sh", [script, "worker"], {
      env: { ...env, PATH: `${interruptingTools}:${tools}:${process.env.PATH}` },
    });
    expect(interrupted.signal).toBe("SIGKILL");

    const worker = join(runtime, "worker");
    const abandonedLinkDirectory = readdirSync(worker).find((name) => /^\.current-link\.[A-Za-z0-9]+$/.test(name));
    expect(abandonedLinkDirectory).toBeDefined();
    const abandonedLink = join(worker, abandonedLinkDirectory as string, "current");
    expect(lstatSync(abandonedLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(abandonedLink)).toBe(".release-1");

    const unrelatedTarget = join(root, "unrelated-target");
    mkdirSync(unrelatedTarget);
    const oldFixedLink = join(worker, ".current-link");
    symlinkSync(unrelatedTarget, oldFixedLink);
    writeFileSync(join(worker, ".current-link.keep"), "preserve");
    writeFileSync(join(source, "src", "version"), "second");
    execFileSync("sh", [script, "worker"], { env });

    expect(readFileSync(join(worker, "current", "app", "src", "version"), "utf8")).toBe("second");
    expect(readlinkSync(oldFixedLink)).toBe(unrelatedTarget);
    expect(readFileSync(join(worker, ".current-link.keep"), "utf8")).toBe("preserve");
    expect(readlinkSync(abandonedLink)).toBe(".release-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
