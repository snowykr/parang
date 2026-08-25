import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { materializeExactHeadSnapshot } from "../src/runtime/gjc-exact-head-snapshot.js";
import { createProductionLaneLauncher, type GjcHostModelTransport } from "../src/runtime/gjc-production-lane-launcher.js";
import type { CommandRunner } from "../src/github-user/types.js";

async function git(args: readonly string[], cwd: string): Promise<string> {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

const runner: CommandRunner = async (request) => {
  const child = Bun.spawn([request.command, ...request.args], { ...(request.cwd === undefined ? {} : { cwd: request.cwd }), env: { ...process.env, ...request.env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
  const stdoutBytes = new Uint8Array(stdout);
  return { exitCode, stdout: new TextDecoder().decode(stdoutBytes), stdoutBytes, stderr };
};

test("production launcher runs actual bwrap FD-3 worker/seccomp with a hermetic host model and concrete snapshot", async () => {
  // Production deploys Bun beneath /usr or /opt/parang. This workstation's
  // operator-home Bun is intentionally rejected by the sandbox mount policy.
  if (process.execPath.startsWith("/home/")) return;
  if (process.platform !== "linux" || Bun.which("bwrap") === null) return;
  const root = await mkdtemp(join(tmpdir(), "parang-concrete-lane-"));
  try {
    await git(["init", "--quiet"], root);
    await git(["config", "user.email", "test@example.invalid"], root);
    await git(["config", "user.name", "Test"], root);
    await writeFile(join(root, "review.txt"), "base\n");
    await git(["add", "."], root); await git(["commit", "--quiet", "-m", "base"], root);
    const baseSha = await git(["rev-parse", "HEAD"], root);
    await writeFile(join(root, "review.txt"), "exact head\n");
    await git(["commit", "--quiet", "-am", "head"], root);
    const headSha = await git(["rev-parse", "HEAD"], root);
    const snapshot = await materializeExactHeadSnapshot({
      workspacePath: root, runner, repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7, headSha, baseSha,
      reviewPolicyId: "d".repeat(64), reviewConfigId: "e".repeat(64), generation: "1", checks: { passed: true }, protection: { state: "OPEN" },
    });
    expect(new TextDecoder().decode(snapshot.files.get("review.txt"))).toBe("exact head\n");

    const output = "Hermetic host model completed A1.";
    const transport: GjcHostModelTransport = {
      preset: "test-preset",
      async *stream(request) {
        expect(request.snapshotDigest).toBe(snapshot.digest);
        yield { type: "done", reason: "stop", message: {
          role: "assistant", content: [{ type: "text", text: JSON.stringify({ status: "COMPLETE", output, findings: [], limitations: [], coverage: "Read exact-head snapshot." }) }],
          api: "openai-completions", provider: "hermetic", model: "test-preset", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now(),
        } };
      },
    };
    const started: number[] = []; const exited: number[] = []; let identity: [string, string] | undefined;
    const launch = createProductionLaneLauncher({ bwrapPath: Bun.which("bwrap")!, workerPath: resolve("src/runtime/gjc-lane-worker.ts"), modelTransport: transport, laneTimeoutMs: 30_000, onWorkerStarted: (pid) => started.push(pid), onWorkerExited: (pid) => exited.push(pid) });
    const result = await launch({ allocationId: "allocation-1", lane: "A1", task: "Review exact facts.", preset: "test-preset", protocolSessionNonce: "session-nonce", protocolLaneNonce: "lane-nonce", snapshot, signal: new AbortController().signal, onAgentRunStarted: (sessionId, taskId) => { identity = [sessionId, taskId]; } });
    expect(result).toMatchObject({ protocolSessionNonce: "session-nonce", protocolLaneNonce: "lane-nonce", result: { allocationId: "allocation-1", lane: "A1", snapshotDigest: snapshot.digest, status: "INCONCLUSIVE", output, coverage: "Read exact-head snapshot." } });
    expect(result.coverageProof).toMatchObject({ manifestRead: false, intentProjectionRead: false, receipts: [] });
    expect(result.result.limitations).toContain("Host evidence coverage is incomplete; manifest, PR metadata, CI summary, and the full diff must be read.");
    expect(identity).toEqual([result.sdkSessionId, result.sdkTaskId]);
    expect(started).toHaveLength(1); expect(exited).toEqual(started);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
