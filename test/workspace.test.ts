import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cloneExactHead, dispatchReviewWorkspace } from "../src/workspace/clone.js";
import { cleanupWorkspace } from "../src/workspace/cleanup.js";
import { lockWorkspaceReadOnly, type GitCommand } from "../src/workspace/readonly.js";

const repository = { owner: "acme", repo: "widget" };
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);

async function temporaryRoot(): Promise<string> {
  return mkdtemp("/tmp/parang-workspace-test-");
}

test("exact-head clone uses safe git argv and locks the checked-out workspace", async () => {
  const root = await temporaryRoot();
  const destination = join(root, "checkout");
  const calls: GitCommand[] = [];
  try {
    const workspace = await cloneExactHead({ repository, headSha, workspaceRoot: root, workspaceName: "checkout" }, {
      git: async (command) => {
        calls.push(command);
        return {
          exitCode: 0,
          stdout: command.args[0] === "rev-parse"
            ? `${command.args.at(-1)?.startsWith(baseSha) ? baseSha : headSha}\n`
            : "",
          stderr: "",
        };
      },
    });

    expect(workspace).toEqual({ path: destination, repository, headSha });
    expect(calls.map(({ args, cwd }) => ({ args, cwd }))).toEqual([
      { args: ["init", "--quiet"], cwd: destination },
      { args: ["remote", "add", "origin", "https://github.com/acme/widget.git"], cwd: destination },
      { args: ["fetch", "--depth", "1", "origin", headSha], cwd: destination },
      { args: ["rev-parse", "--verify", "--end-of-options", `${headSha}^{commit}`], cwd: destination },
      { args: ["checkout", "--detach", "--force", headSha], cwd: destination },
      { args: ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], cwd: destination },
      { args: ["remote", "set-url", "--push", "origin", "disabled://parang-read-only"], cwd: destination },
      { args: ["config", "remote.origin.receivepack", "false"], cwd: destination },
    ]);
    expect((await stat(destination)).mode & 0o222).toBe(0);
  } finally {
    await cleanupWorkspace(root);
  }
});
test("authenticated exact-base clone fetches and verifies an initially absent base SHA", async () => {
  const root = await temporaryRoot();
  const calls: GitCommand[] = [];
  const credential = { kind: "github_user" as const, token: "github-user-token" };
  try {
    await cloneExactHead({ repository, headSha, baseSha, workspaceRoot: root, workspaceName: "base" }, {
      githubUserCredential: credential,
      git: async (command) => {
        calls.push(command);
        if (command.args[0] === "clone") await mkdir(join(root, "base"), { recursive: true });
        if (command.args[0] === "rev-parse") {
          return { exitCode: 0, stdout: `${command.args.at(-1)?.startsWith(baseSha) ? baseSha : headSha}\n`, stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    expect(calls.map((command) => command.args)).toContainEqual(["fetch", "--depth", "1", "origin", baseSha]);
    expect(calls.map((command) => command.args)).toContainEqual(["rev-parse", "--verify", "--end-of-options", `${baseSha}^{commit}`]);
    for (const command of calls.filter((candidate) => candidate.args[0] === "fetch")) {
      const header = command.env?.GIT_CONFIG_VALUE_0;
      if (header === undefined) throw new Error("Authenticated fetch is missing its process-local HTTP header");
      expect(header).toMatch(/^Authorization: Basic [A-Za-z0-9+/]+={0,2}$/);
      expect(Buffer.from(header.slice("Authorization: Basic ".length), "base64").toString()).toBe(`x-access-token:${credential.token}`);
    }
  } finally {
    await cleanupWorkspace(root);
  }
});
test("failed exact-head verification removes only the checkout destination", async () => {
  const root = await temporaryRoot();
  const destination = join(root, "checkout");
  const sibling = join(root, "keep.txt");
  try {
    await writeFile(sibling, "preserve");
    await expect(cloneExactHead({ repository, headSha, workspaceRoot: root, workspaceName: "checkout" }, {
      git: async (command) => {
        if (command.args[0] === "clone") await mkdir(destination, { recursive: true });
        return { exitCode: 0, stdout: command.args[0] === "rev-parse" ? `${"b".repeat(40)}\n` : "", stderr: "" };
      },
    })).rejects.toThrow("does not match");
    await expect(stat(destination)).rejects.toHaveProperty("code", "ENOENT");
    expect(await stat(sibling)).toBeDefined();
  } finally {
    await cleanupWorkspace(root);
  }
});
test("authenticated private clone keeps the token out of git argv, remote URLs, and surfaced failures", async () => {
  const root = await temporaryRoot();
  const token = "github-user-token";
  const calls: GitCommand[] = [];
  try {
    const error = await cloneExactHead({ repository, headSha, workspaceRoot: root, workspaceName: "private" }, {
      githubUserCredential: { kind: "github_user", token },
      git: async (command) => {
        calls.push(command);
        return { exitCode: 1, stdout: "", stderr: `authentication failed with ${command.env?.GIT_CONFIG_VALUE_0}` };
      },
    }).catch((failure: unknown) => failure);

    const encodedCredential = Buffer.from(`x-access-token:${token}`).toString("base64");
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("[REDACTED]");
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).message).not.toContain(encodedCredential);
    const captured = JSON.stringify(calls.map(({ args, cwd }) => ({ args, cwd })));
    expect(captured).not.toContain(token);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["init", "--quiet"]);
    expect(calls[0]?.cwd).toBe(join(root, "private"));
    expect(calls[0]?.env?.GIT_CONFIG_VALUE_0).toMatch(/^Authorization: Basic [A-Za-z0-9+/]+={0,2}$/);
  } finally {
    await cleanupWorkspace(root);
  }
});

test("CI refusal prevents clone and dispatch side effects", async () => {
  let dispatched = false;
  let gitCalled = false;
  await expect(dispatchReviewWorkspace({
    ciGate: { requirePassedExactHead: async () => false },
    clone: { repository, headSha, workspaceRoot: "/tmp/parang-ci-refused", workspaceName: "never-created" },
    dispatch: async () => { dispatched = true; return "unexpected"; },
  }, { git: async () => { gitCalled = true; return { exitCode: 0, stdout: "", stderr: "" }; } })).rejects.toThrow("passed CI result");
  expect(gitCalled).toBeFalse();
  expect(dispatched).toBeFalse();
});

test("read-only lock and cleanup remove a locked workspace without spawning shell commands", async () => {
  const root = await temporaryRoot();
  const workspace = join(root, "locked");
  const calls: GitCommand[] = [];
  await mkdir(join(workspace, "nested"), { recursive: true });
  await writeFile(join(workspace, "nested", "input.txt"), "review me");
  try {
    await lockWorkspaceReadOnly(workspace, async (command) => {
      calls.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    expect((await stat(join(workspace, "nested", "input.txt"))).mode & 0o222).toBe(0);
    expect(calls.map((call) => call.args)).toEqual([
      ["remote", "set-url", "--push", "origin", "disabled://parang-read-only"],
      ["config", "remote.origin.receivepack", "false"],
    ]);
    await cleanupWorkspace(workspace);
    await expect(stat(workspace)).rejects.toHaveProperty("code", "ENOENT");
  } finally {
    await chmod(root, 0o755);
    await cleanupWorkspace(root);
  }
});
test("read-only locking leaves tracked symbolic links intact and untraversed", async () => {
  const root = await temporaryRoot();
  const workspace = join(root, "symlinked");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "target.txt"), "review me");
  await symlink("target.txt", join(workspace, "tracked-link"));
  try {
    await lockWorkspaceReadOnly(workspace, async () => ({ exitCode: 0, stdout: "", stderr: "" }));

    expect(await readlink(join(workspace, "tracked-link"))).toBe("target.txt");
    expect((await stat(join(workspace, "target.txt"))).mode & 0o222).toBe(0);
  } finally {
    await cleanupWorkspace(root);
  }
});
