import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, githubApiHost, loadConfigText, parseConfig } from "../src/config/load.js";
import { bunCommandRunner, githubHost } from "../src/runtime/production-command.js";
import { loadPiHarnessApproval } from "../src/cli/daemon/run.js";

test("configuration accepts GitHub as the only provider", () => {
  const config = parseConfig({
    providers: { github: { apiUrl: "https://api.github.com" } },
    repositories: [{
      id: "acme/widget",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    }],
  });

  expect(config.providers.github).toEqual({ apiUrl: "https://api.github.com" });
  expect(config.repositories[0]?.mergeMode).toBe("auto");
});

test("GitHub API URLs resolve to the corresponding web host", () => {
  expect(githubApiHost("https://api.github.com")).toBe("github.com");
  expect(githubApiHost("https://github.example.com")).toBe("github.example.com");
});

test("production cloning normalizes the public GitHub API host", () => {
  expect(githubHost("https://api.github.com")).toBe("github.com");
  expect(githubHost("https://github.example.com")).toBe("github.example.com");
});

test("production command runner preserves non-UTF-8 stdout bytes", async () => {
  const result = await bunCommandRunner({
    command: "bun",
    args: ["-e", "process.stdout.write(Buffer.from([255, 0, 97]))"],
    env: process.env,
  });

  expect(result.exitCode).toBe(0);
  expect([...result.stdoutBytes ?? []]).toEqual([255, 0, 97]);
});
test("production command runner hard-kills a SIGTERM-ignoring process group", async () => {
  const started = performance.now();
  await expect(bunCommandRunner({
    command: "bun",
    args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000)"],
    env: process.env,
    timeoutMs: 20,
  })).rejects.toMatchObject({ kind: "timeout" });
  expect(performance.now() - started).toBeLessThan(1_000);
});
test("production command runner kills output-overflow processes", async () => {
  const request = (args: readonly string[], limits: Record<string, number>) => bunCommandRunner({ command: "bun", args, env: process.env, ...limits });
  await expect(request(["-e", "process.stdout.write('x'.repeat(32))"], { maxStdoutBytes: 16 })).rejects.toMatchObject({ kind: "stdout_overflow" });
  await expect(request(["-e", "process.stderr.write('x'.repeat(32))"], { maxStderrBytes: 16 })).rejects.toMatchObject({ kind: "stderr_overflow" });
});
test("production command runner cancels locked continuous streams without hanging", async () => {
  const request = (script: string, options: Record<string, number>) => bunCommandRunner({ command: "bun", args: ["-e", script], env: process.env, ...options });
  const started = performance.now();
  await expect(request("process.stdout.write('x'); setInterval(() => process.stdout.write('x'), 1)", { timeoutMs: 20 })).rejects.toMatchObject({ kind: "timeout" });
  await expect(request("setInterval(() => process.stderr.write('x'.repeat(32)), 1)", { maxStderrBytes: 16 })).rejects.toMatchObject({ kind: "stderr_overflow" });
  expect(performance.now() - started).toBeLessThan(1_000);
});
test("production command runner completes SIGKILL escalation after its leader exits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-command-"));
  const pidFile = join(directory, "descendant.pid");
  let descendantPid: number | undefined;
  try {
    await expect(bunCommandRunner({
      command: "bun",
      args: ["-e", "const child = Bun.spawn(['bun', '-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000)\"]); await Bun.write(process.env.PID_FILE!, String(child.pid)); setInterval(() => {}, 1_000)"],
      env: { ...process.env, PID_FILE: pidFile },
      timeoutMs: 100,
    })).rejects.toMatchObject({ kind: "timeout" });
    descendantPid = Number(await readFile(pidFile, "utf8"));
    const status = await readFile(`/proc/${descendantPid}/stat`, "utf8").catch(() => "");
    expect(["", "Z"]).toContain(status === "" ? "" : (status.split(" ")[2] ?? ""));
  } finally {
    if (descendantPid !== undefined) {
      try { process.kill(descendantPid, "SIGKILL"); } catch {}
    }
    await rm(directory, { recursive: true, force: true });
  }
});
test("configuration rejects non-GitHub provider declarations in JSON and TOML", () => {
  expect(() => parseConfig({
    providers: { gitlab: { apiUrl: "https://gitlab.com" } },
    repositories: [],
  })).toThrow(new ConfigError("providers.gitlab: is not supported"));

  expect(() => loadConfigText(`
[providers.gitlab]
apiUrl = "https://gitlab.com"
`)).toThrow(new ConfigError("providers.gitlab: is not supported"));

  expect(() => parseConfig({
    providers: { github: {} },
    repositories: [{
      id: "acme/widget",
      provider: "gitlab",
      externalId: "1",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    }],
  })).toThrow(new ConfigError("repositories[0].provider: must be a supported provider"));
});
test("configuration preserves GitHub owner/name as the repository full_name identity", () => {
  const config = parseConfig({
    providers: { github: {} },
    repositories: [{
      id: "acme/widget",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    }],
  });

  expect(config.repositories[0]?.externalId).toBe("acme/widget");
});
test("configuration accepts a per-repository review-only merge mode", () => {
  const config = parseConfig({
    providers: { github: {} },
    repositories: [{
      id: "acme/widget",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      mergeMode: "review_only",
    }],
  });

  expect(config.repositories[0]?.mergeMode).toBe("review_only");
  expect(() => parseConfig({
    providers: { github: {} },
    repositories: [{
      id: "acme/widget",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      mergeMode: "manual",
    }],
  })).toThrow(new ConfigError('repositories[0].mergeMode: must be "auto" or "review_only"'));
});
test("shipped Pi deployment authority is closed and bootstrappable", async () => {
  const [example, service] = await Promise.all([
    readFile("config/parang.example.toml", "utf8"),
    readFile("systemd/parang.service", "utf8"),
  ]);
  const config = loadConfigText(example);
  const manifestPath = "contracts/pi-harness-v1/runtime-authority-manifest-v1.json";
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    readonly authority: string;
    readonly approvedArtifacts: readonly { readonly path: string }[];
  };

  expect(config.piHarnessApprovalManifest).toBe("/opt/parang/contracts/pi-harness-v1/runtime-authority-manifest-v1.json");
  expect(config.piHarnessProfile).toBe("pi-v1");
  expect(config.repositories).toHaveLength(2);
  expect(config.repositories.every((repository) => repository.piHarnessEnabled === false)).toBe(true);
  expect(service).toContain("LoadCredential=parang-pi-harness-token");
  expect(manifest.authority).toBe("runtime-deployable-v1");
  expect(manifest.approvedArtifacts.map((artifact) => artifact.path)).toEqual([
    "package-lock-v1.json",
    "pi-closure-v1.bun.lock",
    "pi-profile-v1.json",
    "corpus-manifest-v1.json",
  ]);
  for (const artifact of manifest.approvedArtifacts) {
    expect(artifact.path).not.toContain("..");
    expect(artifact.path).not.toContain(".gjc");
    expect(artifact.path).not.toContain("test");
    expect(artifact.path).not.toContain("fixture");
  }
  await expect(loadPiHarnessApproval(manifestPath)).resolves.toMatchObject({
    packageDigest: expect.any(String),
    profileDigest: expect.any(String),
    approvalDigest: expect.any(String),
  });
  await expect(loadPiHarnessApproval("contracts/pi-harness-v1/approval-manifest-v1.json"))
    .rejects.toThrow("is not a runtime-deployable pi-v1 approval manifest");
});

test("runtime Pi authority rejects any non-exact artifact set before artifact I/O", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-pi-authority-"));
  const artifact = (path: string) => ({ path, sha256: "a".repeat(64) });
  const manifest = {
    schemaVersion: "pi-harness-approval-manifest-v1",
    profile: "pi-v1",
    authority: "runtime-deployable-v1",
  };
  try {
    for (const artifacts of [
      ["package-lock-v1.json", "pi-closure-v1.bun.lock", "pi-profile-v1.json", "corpus-manifest-v1.json", "extra.json"],
      ["package-lock-v1.json", "pi-closure-v1.bun.lock", "pi-profile-v1.json", "../corpus-manifest-v1.json"],
    ]) {
      const path = join(directory, `${artifacts.length}-${artifacts.at(-1)}.json`.replaceAll("/", "_"));
      await writeFile(path, JSON.stringify({ ...manifest, approvedArtifacts: artifacts.map(artifact) }));
      await expect(loadPiHarnessApproval(path)).rejects.toThrow("must approve the exact runtime Pi artifact set");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
