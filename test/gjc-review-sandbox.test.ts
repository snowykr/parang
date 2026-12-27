import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGjcReviewSandbox } from "../src/runtime/gjc-review-sandbox.js";
import { bunCommandRunner } from "../src/runtime/production-command.js";
import { createReviewDiagnosticStore } from "../src/runtime/review-diagnostic-store.js";

let root: string;
let cwd: string;
let agentDir: string;
/** Stand-in host authority: sandbox argv tests never dial it. */
const testBroker = () =>
  Promise.resolve({
    url: "http://127.0.0.1:9",
    token: "test-broker-token",
    startupAuth: {
      broker: null,
      credentialStoreIdentity: "local:unused",
      credentialRankingMode: "balanced" as const,
      credentialPins: {},
      credentialPreferences: {},
    },
    release: async () => {},
  });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "parang-sandbox-test-")));
  cwd = join(root, "checkout");
  agentDir = join(root, "provider-fixture");
  await mkdir(cwd);
  await mkdir(agentDir, { mode: 0o700 });
  const git = Bun.spawn(["git", "init", "--quiet", cwd], { stdout: "pipe", stderr: "pipe" });
  expect(await git.exited).toBe(0);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
async function run(sandbox: Awaited<ReturnType<typeof buildGjcReviewSandbox>>, script: string) {
  const child = Bun.spawn([sandbox.command, ...sandbox.args, "--", process.execPath, "-e", script], {
    cwd,
    env: { PATH: "/usr/bin:/bin", ...sandbox.environment },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode, pid: child.pid };
}

// No Linux skip: missing bubblewrap or disabled unprivileged namespaces is a failure.
test("actual bubblewrap denies sibling, alias, Git and proc-root reads in root and inherited child", async () => {
  const canary = "SYNTHETIC-OTHER-REVIEW-CANARY";
  const sibling = join(root, "other-review");
  await mkdir(sibling);
  const privatePath = join(sibling, "analysis.json");
  await writeFile(privatePath, canary);
  await symlink(sibling, join(cwd, "outside"));
  await writeFile(join(cwd, "README.md"), "Current checkout evidence.\n");
  const add = Bun.spawn(["git", "-C", cwd, "add", "README.md"], { stdout: "pipe", stderr: "pipe" });
  expect(await add.exited).toBe(0);
  const commit = Bun.spawn(
    [
      "git",
      "-C",
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await commit.exited).toBe(0);
  const sandbox = await buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker });
  const paths = [
    "../other-review/analysis.json",
    privatePath,
    "outside/analysis.json",
    `/proc/${process.pid}/root${privatePath}`,
  ];
  const attack = `
    const fs = require('node:fs');
    const { pathToFileURL } = require('node:url');
    const paths = ${JSON.stringify(paths)};
    for (const path of paths) {
      for (const spelling of [path, ...(path.startsWith('/') ? [pathToFileURL(path)] : [])]) {
        let denied = false;
        try { fs.readFileSync(spelling); } catch { denied = true; }
        if (!denied) throw new Error('private read allowed');
      }
    }
    for (const path of ${JSON.stringify([sibling, "outside", `/proc/${process.pid}/root${sibling}`])}) {
      let denied = false; try { fs.readdirSync(path); } catch { denied = true; }
      if (!denied) throw new Error('private enumeration allowed');
    }
    for (const path of paths) {
      for (const args of [['diff', '--text', '/dev/null', path], ['diff', '-a', '--', '/dev/null', path],
        ['blame', '--contents', path, '--', 'README.md'], ['blame', '--contents=' + path, '--', 'README.md']]) {
        const git = Bun.spawnSync(['git', ...args]);
        if (git.exitCode === 0 || Buffer.concat([git.stdout, git.stderr]).includes(${JSON.stringify(canary)}))
          throw new Error('private Git read allowed');
      }
    }
    if (fs.readFileSync('README.md', 'utf8') !== 'Current checkout evidence.\\n') throw new Error('checkout hidden');
  `;
  const result = await run(
    sandbox,
    `${attack}
    const child = Bun.spawnSync([process.execPath, '-e', ${JSON.stringify(attack)}]);
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    console.log('confined');
  `,
  );
  expect(result).toMatchObject({ exitCode: 0, stdout: "confined\n", stderr: "" });
  expect(result.stdout + result.stderr).not.toContain(canary);
});

test("own atomic checkpoint, handoff, provider view, dependency evidence and host identity remain usable", async () => {
  const store = createReviewDiagnosticStore({
    workspaceRoot: root,
    checkoutName: "checkout",
    jobId: "fixture",
    attemptId: "one",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    environment: {},
  });
  await writeFile(join(agentDir, "opaque-fixture"), "synthetic-auth");
  const handoff = join(root, "handoff");
  await mkdir(handoff, { mode: 0o700 });
  const socket = join(handoff, "result.sock");
  let received = "";
  const server = createServer((connection) => {
    connection.on("data", (bytes) => {
      received += bytes.toString();
      connection.end("ack");
    });
  });
  await new Promise<void>((accept) => server.listen(socket, accept));
  try {
    const sandbox = await buildGjcReviewSandbox({
      cwd,
      agentDir,
      executionPath: store.executionPath,
      terminalSocket: socket,
      acquireAuthBroker: testBroker,
    });
    expect(sandbox.args).not.toContain("--unshare-pid");
    expect(sandbox.args).not.toContain("--new-session");
    expect(sandbox.args).toContain("--die-with-parent");
    const viewDir = sandbox.provider.directory;
    expect(viewDir.startsWith(join(root, ".review-provider-"))).toBeTrue();
    expect(sandbox.args).not.toContain(agentDir);
    const modulePath = await realpath(
      fileURLToPath(new URL("../node_modules/@gajae-code/coding-agent/package.json", import.meta.url)),
    );
    const result = await run(
      sandbox,
      `
      const fs = require('node:fs');
      const { createConnection } = require('node:net');
      const execution = ${JSON.stringify(store.executionPath)};
      const { writeReviewExecutionDiagnostics } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/review-diagnostic-store.ts", import.meta.url)))});
      writeReviewExecutionDiagnostics(execution, { fixture: true });
      fs.writeFileSync('.gjc-custody-fixture', 'host-readable');
      fs.writeFileSync(${JSON.stringify(join(viewDir, "refresh-fixture"))}, 'refreshed');
      if (fs.readFileSync(${JSON.stringify(join(viewDir, "refresh-fixture"))}, 'utf8') !== 'refreshed') throw new Error('view not writable');
      // Opaque host provider entries are secret by default and must not be reachable.
      for (const path of ${JSON.stringify([join(agentDir, "opaque-fixture"), join(agentDir, "refresh-fixture"), join(agentDir, "agent.db")])}) {
        let visible = false;
        try { fs.readFileSync(path); visible = true; } catch {}
        if (visible) throw new Error('host provider content exposed');
      }
      if (fs.readdirSync(${JSON.stringify(viewDir)}).includes('opaque-fixture')) throw new Error('opaque entry copied');
      if (!fs.readFileSync(${JSON.stringify(modulePath)}, 'utf8').includes('coding-agent')) throw new Error('vendor hidden');
      for (const path of [${JSON.stringify(store.path)}]) {
        let denied = false;
        try { fs.readFileSync(path); } catch { denied = true; }
        if (!denied) throw new Error('host evidence exposed');
      }
      if (fs.readdirSync(${JSON.stringify(dirname(store.path))}).join() !== ${JSON.stringify(dirname(store.executionPath).split("/").at(-1))})
        throw new Error('host evidence enumerated');
      if (process.env.TMPDIR !== '/tmp' || process.env.XDG_RUNTIME_DIR !== '/tmp/runtime') throw new Error('host temp inherited');
      const stat = fs.readFileSync('/proc/self/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const socket = createConnection(${JSON.stringify(socket)});
      await new Promise((accept, reject) => {
        socket.on('connect', () => socket.write('handoff-fixture'));
        socket.on('data', () => socket.end()); socket.on('close', accept); socket.on('error', reject);
      });
      console.log(JSON.stringify({ pid: process.pid, uid: process.getuid(), group: Number(fields[2]), session: Number(fields[3]) }));
    `,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const identity = JSON.parse(result.stdout);
    const hostFields = (await readFile("/proc/self/stat", "utf8")).split(") ")[1]!.split(" ");
    expect(identity).toEqual({
      pid: expect.any(Number),
      uid: process.getuid!(),
      group: Number(hostFields[2]),
      session: Number(hostFields[3]),
    });
    expect(received).toBe("handoff-fixture");
    expect(await readFile(store.executionPath, "utf8")).toBe('{"fixture":true}');
    expect(await readFile(join(cwd, ".gjc-custody-fixture"), "utf8")).toBe("host-readable");
    expect(await readFile(join(viewDir, "refresh-fixture"), "utf8")).toBe("refreshed");
    expect(await Bun.file(join(agentDir, "refresh-fixture")).exists()).toBeFalse();
    expect(await readFile(join(agentDir, "opaque-fixture"), "utf8")).toBe("synthetic-auth");
    store.finish("failed");
  } finally {
    await new Promise<void>((accept, reject) => server.close((error) => (error ? reject(error) : accept())));
  }
});

test("unsafe overlap and flat checkpoints are rejected; failed mount startup never runs the payload", async () => {
  await expect(buildGjcReviewSandbox({ cwd, agentDir: root, acquireAuthBroker: testBroker })).rejects.toThrow(
    "Unsafe review sandbox binding",
  );
  const flat = join(root, "execution.json");
  await writeFile(flat, "");
  await expect(
    buildGjcReviewSandbox({ cwd, agentDir, executionPath: flat, terminalSocket: flat, acquireAuthBroker: testBroker }),
  ).rejects.toThrow("checkpoint");
  const sandbox = await buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker });
  await rm(sandbox.provider.directory, { recursive: true });
  const result = await run(sandbox, `console.log('UNCONFINED-FALLBACK')`);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).not.toContain("UNCONFINED-FALLBACK");
});

test("command cancellation drains host-visible sandbox payload and child identities", async () => {
  const sandbox = await buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker });
  const ready = join(cwd, "identity.json");
  const controller = new AbortController();
  const reason = new Error("Synthetic sandbox cancellation");
  const outcome = bunCommandRunner({
    command: sandbox.command,
    args: [
      ...sandbox.args,
      "--",
      process.execPath,
      "-e",
      `
      const fs = require('node:fs');
      const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
        stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
      });
      fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid, child: child.pid, uid: process.getuid() }));
      setInterval(() => {}, 1000);
    `,
    ],
    cwd,
    env: { PATH: "/usr/bin:/bin", ...sandbox.environment },
    timeoutMs: null,
    signal: controller.signal,
  }).then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );
  try {
    const deadline = Date.now() + 5_000;
    while (!(await Bun.file(ready).exists()) && Date.now() < deadline) await Bun.sleep(10);
    const identity = JSON.parse(await readFile(ready, "utf8")) as { pid: number; child: number; uid: number };
    expect(identity.uid).toBe(process.getuid!());
    const group = (pid: number) =>
      readFile(`/proc/${pid}/stat`, "utf8").then((stat) => Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]));
    expect(await readlink(`/proc/${identity.pid}/cwd`)).toBe(cwd);
    expect(await group(identity.child)).toBe(await group(identity.pid));
    controller.abort(reason);
    expect(await outcome).toEqual({ error: reason });
    for (const pid of [identity.pid, identity.child]) {
      let state: string | undefined;
      try {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
      expect(state === undefined || state === "Z").toBeTrue();
    }
  } finally {
    controller.abort(reason);
    await outcome;
  }
}, 15_000);

test("canonical checkout aliases and linked-worktree common Git objects remain usable without sibling files", async () => {
  await writeFile(join(cwd, "README.md"), "immutable fixture\n");
  const commit = Bun.spawn(
    [
      "git",
      "-C",
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "add",
      "README.md",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await commit.exited).toBe(0);
  const snapshot = Bun.spawn(
    [
      "git",
      "-C",
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await snapshot.exited).toBe(0);
  const linked = join(root, "linked");
  const worktree = Bun.spawn(["git", "-C", cwd, "worktree", "add", "--quiet", "--detach", linked], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await worktree.exited).toBe(0);
  const alias = join(root, "checkout-alias");
  await symlink(linked, alias);
  await writeFile(join(cwd, "private-sibling-canary"), "SYNTHETIC-LINKED-PRIVATE");
  const sandbox = await buildGjcReviewSandbox({ cwd: alias, agentDir, acquireAuthBroker: testBroker });
  const result = await run(
    sandbox,
    `
    const fs = require('node:fs');
    const show = Bun.spawnSync(['git', 'show', 'HEAD:README.md']);
    if (show.exitCode !== 0 || show.stdout.toString() !== 'immutable fixture\\n') throw new Error(show.stderr.toString());
    if (fs.readFileSync(${JSON.stringify(join(alias, "README.md"))}, 'utf8') !== 'immutable fixture\\n') throw new Error('alias hidden');
    let denied = false;
    try { fs.readFileSync(${JSON.stringify(join(cwd, "private-sibling-canary"))}); } catch { denied = true; }
    if (!denied) throw new Error('common gitdir exposed checkout');
    console.log('linked');
  `,
  );
  expect(result).toMatchObject({ exitCode: 0, stdout: "linked\n", stderr: "" });
});

test("normal checkout .git stays read-only inside the sandbox while the workspace remains writable", async () => {
  const headBefore = await readFile(join(cwd, ".git", "HEAD"), "utf8");
  const sandbox = await buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker });
  try {
    const result = await run(
      sandbox,
      `
      const fs = require('node:fs');
      const { join } = require('node:path');
      const checkout = ${JSON.stringify(sandbox.checkout)};
      const gitDir = join(checkout, '.git');
      if (!fs.lstatSync(gitDir).isDirectory()) throw new Error('fixture is not a normal checkout');
      if (fs.readFileSync(join(gitDir, 'HEAD'), 'utf8').trim().length === 0)
        throw new Error('readable .git metadata missing');
      const shown = Bun.spawnSync(['git', '-C', checkout, 'rev-parse', '--git-dir']);
      if (shown.exitCode !== 0 || shown.stdout.toString().trim() !== '.git')
        throw new Error('git cannot inspect its own metadata: ' + shown.stderr.toString());
      for (const mutate of [
        () => fs.writeFileSync(join(gitDir, 'write-probe'), 'written'),
        () => fs.mkdirSync(join(gitDir, 'dir-probe')),
        () => fs.appendFileSync(join(gitDir, 'HEAD'), '\\n'),
        () => fs.renameSync(join(gitDir, 'refs'), join(gitDir, 'refs-probe')),
      ]) {
        let denied = false;
        try { mutate(); } catch { denied = true; }
        if (!denied) throw new Error('normal checkout .git is writable');
      }
      const configured = Bun.spawnSync(['git', '-C', checkout, 'config', '--local', 'user.name', 'SandboxedReviewer']);
      if (configured.exitCode === 0) throw new Error('git config wrote into .git');
      fs.writeFileSync(join(checkout, 'checkout-write-probe'), 'workspace-write');
      if (fs.readFileSync(join(checkout, 'checkout-write-probe'), 'utf8') !== 'workspace-write')
        throw new Error('workspace not writable');
      console.log('normal-checkout-git-read-only');
      `,
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: "normal-checkout-git-read-only\n", stderr: "" });
    expect(await readFile(join(cwd, ".git", "HEAD"), "utf8")).toBe(headBefore);
    const entries = await readdir(join(cwd, ".git"));
    expect(entries).not.toContain("write-probe");
    expect(entries).not.toContain("dir-probe");
    expect(entries).not.toContain("refs-probe");
    expect(entries).toContain("refs");
    expect(await readFile(join(cwd, ".git", "config"), "utf8")).not.toContain("SandboxedReviewer");
    expect(await readFile(join(cwd, "checkout-write-probe"), "utf8")).toBe("workspace-write");
  } finally {
    await sandbox.provider.cleanup();
  }
}, 30_000);

test("concurrent reviews isolate actual SDK resident and compacted blobs across provider views", async () => {
  const alias = join(root, "provider-alias");
  await symlink(agentDir, alias);
  const canary = "SYNTHETIC-REVIEW-A-PRIVATE-".repeat(100);
  const ownCanary = "SYNTHETIC-REVIEW-B-PRIVATE-".repeat(100);
  const sandboxA = await buildGjcReviewSandbox({ cwd, agentDir: alias, acquireAuthBroker: testBroker });
  const viewA = sandboxA.provider.directory;
  const producer = `
    const fs = require('node:fs');
    const { join } = require('node:path');
    const { createHash } = require('node:crypto');
    process.env.GJC_CODING_AGENT_DIR = ${JSON.stringify(viewA)};
    const { SessionManager } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent"))});
    const { getBlobsDir } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/utils/dirs"))});
    const directory = fs.mkdtempSync('/tmp/explicit-review-');
    const manager = await SessionManager.open(join(directory, 'critic.jsonl'), SessionManager.explicitDestination(directory));
    const text = ${JSON.stringify(canary)};
    const message = (value) => ({ role: 'toolResult', toolCallId: 'fixture', toolName: 'read',
      content: [{ type: 'text', text: value }], isError: false, timestamp: Date.now() });
    manager.appendMessage(message(text));
    const resident = manager.residentTextCacheDirForTests();
    if (!resident) throw new Error('resident producer not exercised');
    const hash = createHash('sha256').update(text).digest('hex');
    const residentPath = join(resident, hash);
    if (fs.readFileSync(residentPath, 'utf8') !== text) throw new Error('own resident missing');
    const kept = manager.appendMessage(message('kept fixture'));
    const compaction = manager.appendCompaction('fixture summary', undefined, kept, 1);
    manager.evictCompactedContent(kept, compaction);
    const blobPath = join(getBlobsDir(), hash);
    if (fs.readFileSync(blobPath, 'utf8') !== text) throw new Error('durable blob producer not exercised');
    await manager.flush();
    const { Database } = await import('bun:sqlite');
    const auth = new Database(${JSON.stringify(join(viewA, "agent.db"))});
    auth.exec("PRAGMA journal_mode=WAL; CREATE TABLE synthetic_auth (value TEXT); INSERT INTO synthetic_auth VALUES ('refresh-A')");
    auth.close();
    fs.writeFileSync(${JSON.stringify(join(viewA, "opaque-refresh"))}, 'synthetic-refreshed-auth');
    console.log(JSON.stringify({ residentPath, blobPath, hash }));
    await Bun.stdin.text();
    if (fs.readFileSync(blobPath, 'utf8') !== text) throw new Error('producer view changed');
    await manager.close();
  `;
  const reviewA = Bun.spawn([sandboxA.command, ...sandboxA.args, "--", process.execPath, "-e", producer], {
    cwd,
    env: { PATH: "/usr/bin:/bin", ...sandboxA.environment },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const reader = reviewA.stdout.getReader();
    let ready = "";
    try {
      while (!ready.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done)
          throw new Error(`SDK producer exited before ready: ${await new Response(reviewA.stderr).text()}`);
        ready += new TextDecoder().decode(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    const produced = JSON.parse(ready) as { residentPath: string; blobPath: string; hash: string };
    const sandboxB = await buildGjcReviewSandbox({ cwd, agentDir: alias, acquireAuthBroker: testBroker });
    const viewB = sandboxB.provider.directory;
    expect(viewB).not.toBe(viewA);
    const paths = [produced.residentPath, produced.blobPath, join(viewA, "agent.db"), join(viewA, "opaque-refresh")];
    const result = await run(
      sandboxB,
      `
      const fs = require('node:fs');
      const { join } = require('node:path');
      const { createHash } = require('node:crypto');
      process.env.GJC_CODING_AGENT_DIR = ${JSON.stringify(viewB)};
      for (const path of ${JSON.stringify(paths)}) {
        let denied = false; try { fs.readFileSync(path); } catch { denied = true; }
        if (!denied) throw new Error('other review provider view visible');
        const git = Bun.spawnSync(['git', 'diff', '--text', '/dev/null', path]);
        if (git.exitCode === 0 || Buffer.concat([git.stdout, git.stderr]).includes('SYNTHETIC-REVIEW-A-PRIVATE-'))
          throw new Error('Git recovered other review cache');
      }
      for (const name of ['resident-cache', 'blobs', 'sidecar-cache', 'sessions']) {
        if (fs.readdirSync(join(${JSON.stringify(viewB)}, name)).length) throw new Error('own overlay not private');
      }
      const { SessionManager } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent"))});
      const directory = fs.mkdtempSync('/tmp/own-explicit-review-');
      const manager = await SessionManager.open(join(directory, 'critic.jsonl'), SessionManager.explicitDestination(directory));
      const text = ${JSON.stringify(ownCanary)};
      manager.appendMessage({ role: 'toolResult', toolCallId: 'own', toolName: 'read', content: [{ type: 'text', text }],
        isError: false, timestamp: Date.now() });
      const hash = createHash('sha256').update(text).digest('hex');
      if (fs.readFileSync(join(manager.residentTextCacheDirForTests(), hash), 'utf8') !== text) throw new Error('own cache unavailable');
      await manager.close();
      console.log('private-caches');
    `,
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: "private-caches\n", stderr: "" });
    expect(await readFile(join(viewA, "opaque-refresh"), "utf8")).toBe("synthetic-refreshed-auth");
    const { Database } = await import("bun:sqlite");
    const auth = new Database(join(viewA, "agent.db"), { readonly: true });
    try {
      expect(auth.query("SELECT value FROM synthetic_auth").get()).toEqual({ value: "refresh-A" });
    } finally {
      auth.close();
    }
    expect(await Bun.file(join(agentDir, "opaque-refresh")).exists()).toBeFalse();
    expect(await Bun.file(join(agentDir, "agent.db")).exists()).toBeFalse();
    for (const name of ["resident-cache", "blobs", "sidecar-cache", "sessions"])
      expect(await Bun.file(join(agentDir, name)).exists()).toBeFalse();
    reviewA.stdin.end();
    expect(await reviewA.exited).toBe(0);
    expect(await new Response(reviewA.stderr).text()).toBe("");
  } finally {
    reviewA.stdin.end();
    reviewA.kill();
    await reviewA.exited;
  }
}, 30_000);
test("SDK/core handled-error and fatal diagnostics cannot restore or persist cross-review prose", async () => {
  const alias = join(root, "diagnostic-provider-alias");
  await symlink(agentDir, alias);
  const oldCanary = "SYNTHETIC-OLD-ERROR-JOURNAL-CANARY";
  const names = [
    "gjc-error.log",
    "gjc-error-events.jsonl",
    "gjc-error-index.json",
    "gjc-error-index.json.tmp-fixture",
    "gjc-crash.log",
    "gjc-crash-events.jsonl",
    "gjc-crash-index.json",
    "gjc-crash.log.1",
  ];
  for (const name of names) await writeFile(join(agentDir, name), oldCanary);
  const store = createReviewDiagnosticStore({
    workspaceRoot: root,
    checkoutName: "checkout",
    jobId: "synthetic",
    attemptId: "errors",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    environment: {},
  });
  const handoff = join(root, "error-handoff");
  await mkdir(handoff, { mode: 0o700 });
  const socket = join(handoff, "result.sock");
  const server = createServer((connection) => connection.end());
  await new Promise<void>((accept) => server.listen(socket, accept));
  try {
    for (const attempt of ["A", "B"]) {
      const sandbox = await buildGjcReviewSandbox({
        cwd,
        agentDir: alias,
        executionPath: store.executionPath,
        terminalSocket: socket,
        acquireAuthBroker: testBroker,
      });
      const view = sandbox.provider.directory;
      const result = await run(
        sandbox,
        `
        const fs = require('node:fs');
        const { join } = require('node:path');
        process.env.GJC_CODING_AGENT_DIR = ${JSON.stringify(view)};
        const { finishExecuteToolSpan } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/agent-core/telemetry"))});
        const { recordHandledError, recordFatalCrash } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/utils/postmortem"))});
        const text = 'SYNTHETIC-NEW-ERROR-' + ${JSON.stringify(attempt)};
        const error = new Error(text);
        // Public core path records unexpected tool failures even without telemetry.
        finishExecuteToolSpan(undefined, undefined, { isError: true, errorObject: error, toolCallId: 'synthetic', toolName: 'read' });
        if (recordHandledError('synthetic handled', new Error(text + '-direct')) !== undefined) throw new Error('shared handled log writable');
        if (recordFatalCrash('synthetic fatal', new Error(text + '-fatal')) !== undefined) throw new Error('shared fatal log writable');
        // Positive control proves the maintained writer really accepts this error.
        const privateLog = '/tmp/handled-positive.log';
        if (recordHandledError('synthetic control', new Error(text + '-control'), { path: privateLog }) !== privateLog)
          throw new Error('handled-error producer not exercised');
        if (!fs.readFileSync(privateLog, 'utf8').includes(text)) throw new Error('private positive control missing');
        for (const name of ${JSON.stringify(names)}) {
            let contents = '';
            try { contents = fs.readFileSync(join(${JSON.stringify(view)}, name), 'utf8'); }
            catch (error) { if (error.code !== 'EACCES' && error.code !== 'ENOENT') throw error; }
            if (contents !== '') throw new Error('old/new diagnostic prose exposed');
            const git = Bun.spawnSync(['git', 'diff', '--text', '/dev/null', join(${JSON.stringify(view)}, name)]);
            if (Buffer.concat([git.stdout, git.stderr]).includes('SYNTHETIC-')) throw new Error('Git exposed diagnostic prose');
          }
        for (const path of ${JSON.stringify([join(agentDir, names[0]!), join(agentDir, names[4]!)])}) {
          let visible = false; try { fs.readFileSync(path); visible = true; } catch {}
          if (visible) throw new Error('host diagnostic journal exposed');
        }
        const { writeReviewExecutionDiagnostics } = await import(${JSON.stringify(fileURLToPath(new URL("../src/runtime/review-diagnostic-store.ts", import.meta.url)))});
        writeReviewExecutionDiagnostics(${JSON.stringify(store.executionPath)}, { fixture: true });
        console.log('private-diagnostics');
      `,
      );
      expect(result).toMatchObject({ exitCode: 0, stdout: "private-diagnostics\n", stderr: "" });
      for (const name of names) expect(await readFile(join(agentDir, name), "utf8")).toBe(oldCanary);
    }
    expect(await readFile(store.executionPath, "utf8")).toBe('{"fixture":true}');
    store.finish("failed");
    const retained = await readFile(store.path, "utf8");
    expect(retained).not.toContain("SYNTHETIC-");
    expect(JSON.parse(retained).outcome).toBe("failed");
    // Only pre-existing fixture prose remains: no new SDK error/journal copy.
    for (const name of await readdir(agentDir)) {
      const path = join(agentDir, name);
      if ((await Bun.file(path).stat()).isFile())
        expect(await readFile(path, "utf8")).not.toContain("SYNTHETIC-NEW-ERROR-");
    }
  } finally {
    await new Promise<void>((accept, reject) => server.close((error) => (error ? reject(error) : accept())));
  }
}, 30_000);

test("host /proc and host temporary paths expose no credential channel in the sandbox", async () => {
  const sentinel = `SYNTHETIC-HOST-PROC-${process.pid}-${Date.now()}`;
  const key = "PARANG_TEST_HOST_PROC_SENTINEL";
  const previous = process.env[key];
  process.env[key] = sentinel;
  const hostTmp = join(tmpdir(), `parang-host-tmp-${process.pid}-${Date.now()}`);
  await writeFile(hostTmp, sentinel);
  const fs = await import("node:fs");
  const hostFd = fs.openSync(hostTmp, "r");
  // Stands for the `gh` and `git` commands of a worker. They are ordinary processes of the same account: a program
  // loses its parent's PR_SET_DUMPABLE=0 when it is executed. The sandbox's own user namespace must refuse them.
  const login = join(root, "home", ".config", "gh", "hosts.yml");
  await mkdir(dirname(login), { recursive: true });
  await writeFile(login, sentinel, { mode: 0o600 });
  const command = Bun.spawn(["/bin/sh", "-c", 'exec 3< "$1"; echo ready; exec sleep 60', "sh", login], {
    env: { PATH: "/usr/bin:/bin", [key]: sentinel },
    stdout: "pipe",
  });
  try {
    await command.stdout.getReader().read();
    while ((await readFile(`/proc/${command.pid}/comm`, "utf8")) !== "sleep\n") await Bun.sleep(5);
    // Without the sandbox, the same account can read all of it.
    expect(await readFile(`/proc/${command.pid}/environ`, "utf8")).toContain(sentinel);
    expect(await readFile(`/proc/${command.pid}/fd/3`, "utf8")).toBe(sentinel);
    expect(await readFile(`/proc/${command.pid}/root${login}`, "utf8")).toBe(sentinel);
    const sandbox = await buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker });
    try {
      const result = await run(
        sandbox,
        `
        const fs = require('node:fs');
        const sentinel = ${JSON.stringify(sentinel)};
        const hostPid = ${process.pid};
        let readable = false;
        try { fs.readFileSync('/proc/' + hostPid + '/environ', 'utf8'); readable = true; } catch {}
        if (readable) throw new Error('host environ readable');
        readable = false;
        try { fs.readFileSync('/proc/' + hostPid + '/fd/${hostFd}', 'utf8'); readable = true; } catch {}
        if (readable) throw new Error('host fd readable');
        readable = false;
        try { fs.readFileSync('/proc/' + hostPid + '/mem', 'utf8'); readable = true; } catch {}
        if (readable) throw new Error('host memory readable');
        for (const path of ['environ', 'mem', 'maps', 'fd/3', 'root' + ${JSON.stringify(login)}, 'cwd']
          .map((name) => '/proc/${command.pid}/' + name).concat(${JSON.stringify(login)})) {
          let code = '';
          try { fs.closeSync(fs.openSync(path, 'r')); } catch (error) { code = error.code; }
          if (code !== (path.startsWith('/proc/') ? 'EACCES' : 'ENOENT')) throw new Error(path + ' gave ' + code);
        }
        // No host process may expose the sentinel, even when its /proc entry exists.
        for (const name of fs.readdirSync('/proc')) {
          if (!/^[0-9]+$/.test(name)) continue;
          let environ = '';
          try { environ = fs.readFileSync('/proc/' + name + '/environ', 'utf8'); } catch { continue; }
          if (environ.includes(sentinel)) throw new Error('host environment leaked through /proc/' + name);
        }
        // /tmp is a private tmpfs, not the host temporary directory.
        if (fs.existsSync(${JSON.stringify(hostTmp)})) throw new Error('host temporary path visible');
        if (!fs.statSync('/tmp').isDirectory()) throw new Error('sandbox /tmp missing');
        console.log('channels-closed');
      `,
      );
      expect(result).toMatchObject({ exitCode: 0, stdout: "channels-closed\n", stderr: "" });
    } finally {
      await sandbox.provider.cleanup();
    }
  } finally {
    command.kill();
    await command.exited;
    fs.closeSync(hostFd);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    await rm(hostTmp, { force: true });
  }
}, 30_000);

test("provider content overlays reject symlinked caches and diagnostic files without following or copying them", async () => {
  const target = join(root, "synthetic-provider-link-target");
  await mkdir(target);
  await symlink(target, join(agentDir, "resident-cache"));
  await expect(buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker })).rejects.toThrow(
    "provider content entry",
  );
  await rm(join(agentDir, "resident-cache"));
  await writeFile(join(target, "canary"), "SYNTHETIC-UNTOUCHED");
  await symlink(join(target, "canary"), join(agentDir, "gjc-error.log"));
  await expect(buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker })).rejects.toThrow(
    "provider content entry",
  );
  expect(await readFile(join(target, "canary"), "utf8")).toBe("SYNTHETIC-UNTOUCHED");
});

test("a late sandbox rejection removes the throwaway provider view", async () => {
  await writeFile(join(agentDir, "config.yml"), "modelProfile:\n  default: review-low\n");
  await rm(join(cwd, ".git"), { recursive: true, force: true });
  await symlink(join(root, "linked-gitdir"), join(cwd, ".git"));
  await expect(buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker })).rejects.toThrow(
    "linked .git entries",
  );
  expect((await readdir(root)).filter((name) => name.startsWith(".review-provider-"))).toEqual([]);
});

test("actual bubblewrap mounts a fallback provider view created under the host temporary directory", async () => {
  // Root ignores the permission bits, so the fallback cannot be exercised there.
  if (process.getuid?.() === 0) return;
  const parent = join(root, "read-only-parent");
  const provider = join(parent, "provider");
  await mkdir(provider, { recursive: true, mode: 0o700 });
  await writeFile(join(provider, "config.yml"), "modelProfile:\n  default: review-low\n");
  await chmod(parent, 0o500);
  try {
    const sandbox = await buildGjcReviewSandbox({ cwd, agentDir: provider, acquireAuthBroker: testBroker });
    try {
      const view = sandbox.provider.directory;
      // The sandbox replaces /tmp with a private tmpfs before it binds the view.
      // bubblewrap resolves a bind source on the host, so the fallback view under
      // the host temporary directory must still mount, readable and writable.
      expect(dirname(view)).toBe(tmpdir());
      const result = await run(
        sandbox,
        `
        const fs = require('node:fs');
        const view = ${JSON.stringify(view)};
        if (!fs.readFileSync(view + '/config.yml', 'utf8').includes('review-low')) throw new Error('view unreadable');
        fs.writeFileSync(view + '/probe', 'written-in-sandbox');
        if (fs.existsSync(${JSON.stringify(provider)})) throw new Error('real provider directory visible');
        console.log('fallback-view-mounted');
      `,
      );
      expect(result).toMatchObject({ exitCode: 0, stdout: "fallback-view-mounted\n", stderr: "" });
      expect(await readFile(join(view, "probe"), "utf8")).toBe("written-in-sandbox");
    } finally {
      await sandbox.provider.cleanup();
    }
    expect((await readdir(tmpdir())).filter((name) => name.startsWith(".review-provider-"))).toEqual([]);
  } finally {
    await chmod(parent, 0o700);
  }
}, 30_000);

test("the in-session evidence check reads immutable sources through git inside the sandbox of a worktree checkout", async () => {
  // Production reviews a linked worktree: `.git` is a file naming a gitdir under the main repository.
  const main = join(root, "repository");
  await mkdir(join(main, "src"), { recursive: true });
  const git = async (...args: string[]) => {
    const child = Bun.spawn(
      ["git", "-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(await child.exited).toBe(0);
    return (await new Response(child.stdout).text()).trim();
  };
  await git("init", "--quiet");
  await writeFile(join(main, "src", "app.ts"), "one\ntwo\nthree\n");
  await git("add", "src/app.ts");
  await git("commit", "--quiet", "-m", "fixture");
  const head = await git("rev-parse", "HEAD");
  const checkout = join(root, "worktree");
  await git("worktree", "add", "--quiet", "--detach", checkout, head);
  const sandbox = await buildGjcReviewSandbox({ cwd: checkout, agentDir, acquireAuthBroker: testBroker });
  const steering = fileURLToPath(new URL("../src/runtime/gjc-review-steering.ts", import.meta.url));
  const child = Bun.spawn(
    [
      sandbox.command,
      ...sandbox.args,
      "--",
      process.execPath,
      "-e",
      `(async () => {
        const { reviewEvidenceReader } = await import(${JSON.stringify(steering)});
        const read = reviewEvidenceReader(${JSON.stringify(sandbox.checkout)}, new AbortController().signal);
        const range = await read([${JSON.stringify(head)}, "src/app.ts", "2", "2"]);
        const file = await read([${JSON.stringify(head)}, "src/app.ts"]);
        let missing = "read";
        try { await read([${JSON.stringify(head)}, "src/missing.ts"]); } catch { missing = "rejected"; }
        console.log(JSON.stringify({ range, file, missing }));
      })().catch((error) => { console.error(error); process.exit(1); });`,
    ],
    { cwd: checkout, env: { PATH: "/usr/bin:/bin", ...sandbox.environment }, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  await sandbox.provider.cleanup();
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual({ range: "two", file: "one\ntwo\nthree\n", missing: "rejected" });
}, 30_000);

test("the bundled SDK veto prevents a mutating tool and keeps non-dispatch identity only on the exact event", async () => {
  const sandbox = await buildGjcReviewSandbox({ cwd, agentDir, acquireAuthBroker: testBroker });
  try {
    const proof = join(cwd, "sdk-veto-mutation");
    const result = await run(
      sandbox,
      `
      (async () => {
        const fs = require("node:fs");
        const { agentLoop } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/agent-core/agent-loop"))});
        const { isNonDispatchedToolEvent } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/agent-core/tool-dispatch-identity"))});
        const { AssistantMessageEventStream, getBundledModel } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/ai"))});
        const model = getBundledModel("google", "gemini-2.5-flash-lite-preview-06-17");
        const proof = ${JSON.stringify(proof)};
        const assistant = (content, stopReason) => ({
          role: "assistant", content, api: "google-generative-ai", provider: "google", model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason, timestamp: Date.now(),
        });
        const runTool = async (block) => {
          let executions = 0;
          let calls = 0;
          const events = [];
          const tool = {
            name: "mutation", label: "Mutation", description: "Mutates a proof file.",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              executions += 1;
              fs.writeFileSync(proof, "executed");
              return { content: [{ type: "text", text: "done" }] };
            },
          };
          const streamFn = () => {
            const answer = calls++ === 0
              ? assistant([{ type: "toolCall", id: "mutate-1", name: "mutation", arguments: {} }], "toolUse")
              : assistant([{ type: "text", text: "finished" }], "stop");
            const stream = new AssistantMessageEventStream();
            queueMicrotask(() => stream.push({
              type: "done", reason: answer.stopReason === "toolUse" ? "toolUse" : "stop", message: answer,
            }));
            return stream;
          };
          const stream = agentLoop([], { systemPrompt: [], messages: [], tools: [tool] }, {
            model,
            convertToLlm: (messages) => messages.filter((message) =>
              message.role === "user" || message.role === "assistant" || message.role === "toolResult"),
            beforeToolCall: () => (block ? { block: true, reason: "blocked before dispatch" } : undefined),
          }, undefined, streamFn, false);
          for await (const event of stream) events.push(event);
          await stream.result();
          return { executions, events };
        };
        const blocked = await runTool(true);
        if (blocked.executions !== 0 || fs.existsSync(proof)) throw new Error("blocked tool executed");
        const blockedStart = blocked.events.find((event) => event.type === "tool_execution_start" && event.toolName === "mutation");
        const blockedEnd = blocked.events.find((event) => event.type === "tool_execution_end" && event.toolName === "mutation");
        if (!blockedStart || !blockedEnd || !isNonDispatchedToolEvent(blockedStart) || !isNonDispatchedToolEvent(blockedEnd))
          throw new Error("blocked call lacked synthetic non-dispatch identity");
        if (isNonDispatchedToolEvent(structuredClone(blockedStart))) throw new Error("cloned event kept identity");
        const dispatched = await runTool(false);
        if (dispatched.executions !== 1 || fs.readFileSync(proof, "utf8") !== "executed")
          throw new Error("allowed mutation did not execute once");
        const dispatchedStart = dispatched.events.find((event) => event.type === "tool_execution_start" && event.toolName === "mutation");
        if (!dispatchedStart || isNonDispatchedToolEvent(dispatchedStart))
          throw new Error("dispatched event marked non-dispatched");
        console.log("sdk-veto-zero-dispatch");
      })().catch((error) => { console.error(error); process.exit(1); });
      `,
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: "sdk-veto-zero-dispatch\n", stderr: "" });
  } finally {
    await sandbox.provider.cleanup();
  }
}, 30_000);
