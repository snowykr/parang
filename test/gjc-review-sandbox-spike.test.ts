import { closeSync, existsSync, openSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  createGjcReviewSandboxCommand,
  GjcReviewSandboxError,
  preflightGjcReviewSandbox,
  runGjcReviewSandbox,
} from "../src/providers/gjc-review-sandbox.js";

const runtimePaths = ["/usr", "/bin", "/lib", "/lib64"].filter(existsSync);
const launcher = ["/bin/sh", "-c", "/usr/bin/env -0"];

function baselineOptions(overrides: Partial<Parameters<typeof createGjcReviewSandboxCommand>[0]> = {}) {
  return {
    bwrapPath: Bun.which("bwrap") ?? "/usr/bin/bwrap",
    runtimePaths,
    ipcFd: 3,
    launcher,
    ...overrides,
  };
}

async function runBaseline(launcherOverride: readonly string[]) {
  const ipcSourceFd = openSync("/dev/null", "r");
  try {
    const argv = createGjcReviewSandboxCommand(baselineOptions({ launcher: launcherOverride }));
    const child = Bun.spawn(argv, {
      stdio: ["ignore", "pipe", "pipe", ipcSourceFd],
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    closeSync(ipcSourceFd);
  }
}

describe("GJC review sandbox blocking spike", () => {
  test("builds only the approved bwrap baseline", () => {
    const argv = createGjcReviewSandboxCommand(baselineOptions());

    expect(argv.slice(0, 6)).toEqual([
      baselineOptions().bwrapPath,
      "--die-with-parent",
      "--new-session",
      "--unshare-all",
      "--clearenv",
      "--ro-bind",
    ]);
    expect(argv).toContain("--tmpfs");
    expect(argv).toContain("/tmp");
    expect(argv).toContain("--chdir");
    expect(argv).not.toContain("--preserve-fd");
    expect(argv).not.toContain("--share-net");
    expect(argv).not.toContain("--bind");
    expect(argv).not.toContain("/workspace");
    expect(argv).not.toContain("/home");
    expect(argv).not.toContain("/config");
    expect(argv).not.toContain("/evidence");
    expect(argv).not.toContain("--seccomp");

    for (const runtimePath of runtimePaths) {
      expect(argv).toContain(runtimePath);
    }
  });

  test("invokes the baseline bwrap command with an empty environment", async () => {
    if (process.platform !== "linux" || Bun.which("bwrap") === null) return;

    const result = await runBaseline(["/usr/bin/env", "-0"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const environment = result.stdout.split("\0").filter((value) => value.length > 0);
    expect(environment.sort()).toEqual(["LANG=C", "LC_ALL=C", "PATH=/usr/bin:/bin", "PWD=/tmp"]);
  });

  test("invokes the baseline bwrap command in /tmp", async () => {
    if (process.platform !== "linux" || Bun.which("bwrap") === null) return;

    const result = await runBaseline(["/bin/pwd"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("/tmp\n");
  });

  test("does not expose the host workspace", async () => {
    if (process.platform !== "linux" || Bun.which("bwrap") === null) return;

    const result = await runBaseline(["/bin/sh", "-c", "test ! -e \"$1\"", "sandbox", process.cwd()]);
    expect(result.exitCode, result.stderr).toBe(0);
  });

  test("fails closed with a typed sandbox_violation when the profile fd is absent", async () => {
    const options = baselineOptions({ bwrapPath: "/definitely/missing/bwrap" });
    let profileError: unknown;
    try {
      preflightGjcReviewSandbox(options);
    } catch (error) {
      profileError = error;
    }
    expect(profileError).toBeInstanceOf(GjcReviewSandboxError);
    expect(profileError).toMatchObject({ diagnosticCode: "sandbox_violation", reason: "seccomp_profile_missing" });

    let spawned = false;
    await expect(
      runGjcReviewSandbox({
        ...options,
        spawn: () => {
          spawned = true;
          throw new Error("spawn must not be reached");
        },
      }),
    ).rejects.toMatchObject({ diagnosticCode: "sandbox_violation", reason: "seccomp_profile_missing" });
    expect(spawned).toBe(false);
  });

  test("fails closed when bwrap is unavailable", () => {
    let bwrapError: unknown;
    try {
      preflightGjcReviewSandbox({
        ...baselineOptions({ bwrapPath: "/definitely/missing/bwrap", seccompProfileFd: 4 }),
      });
    } catch (error) {
      bwrapError = error;
    }
    expect(bwrapError).toBeInstanceOf(GjcReviewSandboxError);
    expect(bwrapError).toMatchObject({ diagnosticCode: "sandbox_violation", reason: "bwrap_unavailable" });
  });

  test("rejects non-runtime and duplicate mount paths", () => {
    for (const runtimePath of ["/", "/workspace", "/home/parang", "/config", "/evidence", "relative/path"]) {
      expect(() => createGjcReviewSandboxCommand(baselineOptions({ runtimePaths: [runtimePath] }))).toThrowError(
        GjcReviewSandboxError,
      );
    }
    expect(() => createGjcReviewSandboxCommand(baselineOptions({ runtimePaths: ["/usr", "/usr/"] }))).toThrowError(
      GjcReviewSandboxError,
    );
  });
});
