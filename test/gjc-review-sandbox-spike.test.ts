import { closeSync, existsSync, openSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  createGjcReviewSandboxCommand,
  GjcReviewSandboxError,
  type GjcReviewSandboxLifecycleError,
  preflightGjcReviewSandbox,
  probeGjcReviewSandboxNamespace,
  runGjcReviewSandbox,
} from "../src/providers/gjc-review-sandbox.js";

const runtimePaths = ["/usr", "/bin", "/lib", "/lib64"].filter(existsSync);
const launcher = ["/bin/sh", "-c", "/usr/bin/env -0"];

function baselineOptions(overrides: Partial<Parameters<typeof createGjcReviewSandboxCommand>[0]> = {}) {
  return {
    bwrapPath: Bun.which("bwrap") ?? "/usr/bin/bwrap",
    runtimePaths,
    agentDir: "/etc/ssl",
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

  test("invokes the baseline bwrap command with only sanitized runtime environment", async () => {
    if (process.platform !== "linux" || Bun.which("bwrap") === null) return;

    const result = await runBaseline(["/usr/bin/env", "-0"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const environment = result.stdout.split("\0").filter((value) => value.length > 0);
    expect(environment.sort()).toEqual(["HOME=/tmp", "LANG=C", "LC_ALL=C", "PATH=/usr/bin:/bin", "PWD=/tmp", "XDG_CONFIG_HOME=/tmp/config"]);
  });

  test("proves the current service confinement permits a nested bwrap namespace", () => {
    if (process.platform !== "linux" || Bun.which("bwrap") === null) return;
    expect(() => probeGjcReviewSandboxNamespace(baselineOptions())).not.toThrow();
  });

  test("does not inherit GitHub credentials into the lane", async () => {
    if (process.platform !== "linux" || Bun.which("bwrap") === null) return;
    const prior = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "host-only-secret";
    try {
      const result = await runBaseline(["/usr/bin/env", "-0"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("GH_TOKEN=");
      expect(result.stdout).not.toContain("host-only-secret");
    } finally {
      if (prior === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prior;
    }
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

  test("fails closed with a typed sandbox_violation when bwrap is absent", async () => {
    const options = baselineOptions({ bwrapPath: "/definitely/missing/bwrap" });
    let profileError: unknown;
    try {
      preflightGjcReviewSandbox(options);
    } catch (error) {
      profileError = error;
    }
    expect(profileError).toBeInstanceOf(GjcReviewSandboxError);
    expect(profileError).toMatchObject({ diagnosticCode: "sandbox_violation", reason: "bwrap_unavailable" });

    let spawned = false;
    await expect(
      runGjcReviewSandbox({
        ...options,
        spawn: () => {
          spawned = true;
          throw new Error("spawn must not be reached");
        },
      }),
    ).rejects.toMatchObject({ diagnosticCode: "sandbox_violation", reason: "bwrap_unavailable" });
    expect(spawned).toBe(false);
  });

  test("fails closed when bwrap is unavailable", () => {
    let bwrapError: unknown;
    try {
      preflightGjcReviewSandbox({
        ...baselineOptions({ bwrapPath: "/definitely/missing/bwrap" }),
      });
    } catch (error) {
      bwrapError = error;
    }
    expect(bwrapError).toBeInstanceOf(GjcReviewSandboxError);
    expect(bwrapError).toMatchObject({ diagnosticCode: "sandbox_violation", reason: "bwrap_unavailable" });
  });

  test("retains bounded worker stderr when the broker lifecycle fails first", async () => {
    if (process.platform !== "linux" || Bun.which("bwrap") === null) return;
    await expect(runGjcReviewSandbox({
      ...baselineOptions({ launcher: ["/bin/sh", "-c", "echo worker-bootstrap-failed >&2; sleep 30"] }),
      async brokerLifecycle() {
        await Bun.sleep(20);
        throw new Error("host broker write failed");
      },
    })).rejects.toMatchObject({
      name: "GjcReviewSandboxLifecycleError",
      diagnosticCode: "sandbox_lifecycle_failure",
      lifecycleError: expect.any(Error),
      stderr: expect.stringContaining("worker-bootstrap-failed"),
    } satisfies Partial<GjcReviewSandboxLifecycleError>);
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

  test("does not mount an operator-home agent profile", () => {
    const argv = createGjcReviewSandboxCommand(baselineOptions());
    expect(argv).not.toContain("/home/operator/.gjc");
    expect(createGjcReviewSandboxCommand(baselineOptions())).not.toContain("/etc/ssl");
  });

  test("fails closed with typed errors for absent runtime and agent mounts", () => {
    expect(() => preflightGjcReviewSandbox(baselineOptions({
      runtimePaths: ["/definitely/missing/runtime"],
    }))).toThrow("required runtime mount is missing");
  });
});
