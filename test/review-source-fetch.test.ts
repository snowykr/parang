import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRequest, CommandResult } from "../src/github-user/types.js";
import { runReviewObjectGit, verifyReviewObjectGraph } from "../src/runtime/review-object-transfer.js";
import { fetchReviewSource } from "../src/runtime/review-source-fetch.js";
import type { ReviewSourceIdentity } from "../src/runtime/review-source-identity.js";

const identity: ReviewSourceIdentity = {
  host: "github.com",
  owner: "acme",
  name: "widget",
  repositoryNodeId: "R_123",
  pullRequestNumber: 42,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
};
const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
const pr = () => ({
  number: 42,
  state: "open",
  head: { sha: identity.headSha, repo: { clone_url: "https://evil.invalid/repo" } },
  base: { sha: identity.baseSha, ref: "main", repo: { full_name: "Acme/Widget", node_id: identity.repositoryNodeId } },
});

function fixture() {
  const calls: CommandRequest[] = [];
  const localCalls: string[][] = [];
  const objects = new Set<string>();
  const responses: unknown[] = [pr(), pr()];
  let fetchResult: (ref: string) => CommandResult = (ref) => {
    objects.add(ref);
    return ok();
  };
  let config = "core.repositoryformatversion=0\ncore.bare=true";
  const input = {
    identity,
    approvedHost: "github.com",
    gitDir: "/private/source.git",
    home: "/service/home",
    path: "/service/bin",
    signal: new AbortController().signal,
    runner: async (request: CommandRequest) => {
      calls.push(request);
      if (request.command === "gh") return ok(JSON.stringify(responses.shift()));
      return fetchResult(request.args[request.args.length - 1]!);
    },
    git: async (_dir: string, ...args: string[]) => {
      localCalls.push(args);
      if (args[0] === "config") return config;
      if (args[0] === "cat-file" && !objects.has(args[2]!.slice(0, 40))) throw new Error("missing");
      if (args[0] === "check-ref-format" && args[1]!.includes("..")) throw new Error("bad ref");
      return "";
    },
  };
  return {
    input,
    calls,
    localCalls,
    objects,
    responses,
    setFetch: (fn: typeof fetchResult) => {
      fetchResult = fn;
    },
    setConfig: (value: string) => {
      config = value;
    },
  };
}

test("fetches exact objects from canonical base repository and pins them after two metadata checks", async () => {
  const f = fixture();
  await fetchReviewSource(f.input);
  expect(f.calls.map((call) => call.command)).toEqual(["gh", "git", "git", "gh"]);
  for (const call of f.calls) {
    expect(call.env.HOME).toBe("/service/home");
    expect(call.env.PATH).toBe("/service/bin");
    expect(call.env.GH_PROMPT_DISABLED).toBe("1");
    expect(call.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(call.signal).toBe(f.input.signal);
  }
  for (const call of f.calls.filter((c) => c.command === "git")) {
    expect(call.args).toContain("https://github.com/acme/widget.git");
    expect(call.args).toContain("http.followRedirects=false");
    expect(call.args).toContain("credential.helper=!gh auth git-credential");
    expect(call.args.join(" ")).not.toContain("evil.invalid");
  }
  expect(f.localCalls.slice(-2)).toEqual([
    ["update-ref", "refs/parang/head", identity.headSha],
    ["update-ref", "refs/parang/base", identity.baseSha],
  ]);
});

test("real Git fetch pins exact objects in a fresh template-free bare repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-fetch-"));
  try {
    const gitDir = join(root, "attempt.git");
    const source = join(root, "source.git");
    for (const dir of [source, gitDir]) await runReviewObjectGit(dir, "init", "--bare", "--quiet", "--template=", dir);
    const tree = await runReviewObjectGit(source, "mktree");
    const commit = (...parents: string[]) =>
      runReviewObjectGit(
        source,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit-tree",
        tree,
        ...parents,
        "-m",
        "fixture",
      );
    const baseSha = await commit();
    const headSha = await commit("-p", baseSha);
    await runReviewObjectGit(source, "update-ref", "refs/heads/main", headSha);
    const f = fixture();
    await fetchReviewSource({
      ...f.input,
      identity: { ...identity, headSha, baseSha },
      gitDir,
      git: runReviewObjectGit,
      runner: async (request) => {
        if (request.command === "gh")
          return ok(JSON.stringify({ ...pr(), base: { ...pr().base, sha: baseSha }, head: { sha: headSha } }));
        expect(request.args).toContain("--no-auto-maintenance");
        expect(request.args.at(-2)).toBe("https://github.com/acme/widget.git");
        // Replace only the network endpoint and permit this fixture's local protocol.
        const args = ["-c", "protocol.file.allow=always", ...request.args.slice(0, -2), source, request.args.at(-1)!];
        const child = Bun.spawn(["git", ...args], {
          cwd: "/",
          env: { ...request.env, HOME: root, PATH: process.env.PATH },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { exitCode, stdout, stderr };
      },
    });
    expect(await runReviewObjectGit(gitDir, "rev-parse", "refs/parang/head")).toBe(headSha);
    expect(await runReviewObjectGit(gitDir, "rev-parse", "refs/parang/base")).toBe(baseSha);
    expect((await verifyReviewObjectGraph({ gitDir, headSha, baseSha })).mergeBaseSha).toBe(baseSha);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("warm objects still require both authoritative metadata checks", async () => {
  const f = fixture();
  f.objects.add(identity.headSha);
  f.objects.add(identity.baseSha);
  await fetchReviewSource(f.input);
  expect(f.calls.map((c) => c.command)).toEqual(["gh", "gh"]);
});

test("falls back only on explicit unavailable exact objects and still requires exact objects", async () => {
  const f = fixture();
  f.setFetch((ref) => {
    if (ref === identity.headSha || ref === identity.baseSha)
      return { exitCode: 1, stdout: "", stderr: `fatal: remote error: upload-pack: not our ref ${ref}` };
    if (ref === "refs/pull/42/head") f.objects.add(identity.headSha);
    if (ref === "refs/heads/main") f.objects.add(identity.baseSha);
    return ok();
  });
  await fetchReviewSource(f.input);
  expect(f.calls.filter((c) => c.command === "git").map((c) => c.args.at(-1))).toEqual([
    identity.headSha,
    "refs/pull/42/head",
    identity.baseSha,
    "refs/heads/main",
  ]);
  const missing = fixture();
  missing.setFetch((ref) =>
    ref === identity.headSha
      ? { exitCode: 1, stdout: "", stderr: `fatal: remote error: upload-pack: not our ref ${ref}` }
      : ok(),
  );
  await expect(fetchReviewSource(missing.input)).rejects.toThrow("Exact review source object is unavailable");
});

test.each([
  true,
  false,
])("unadvertised-object rejection falls back only for the requested OID: match=%s", async (match) => {
  const f = fixture();
  f.objects.add(identity.baseSha);
  f.setFetch((ref) => {
    if (ref === identity.headSha)
      return {
        exitCode: 1,
        stdout: "",
        stderr: `error: Server does not allow request for unadvertised object ${match ? ref : identity.baseSha}`,
      };
    f.objects.add(identity.headSha);
    return ok();
  });
  if (match) await fetchReviewSource(f.input);
  else await expect(fetchReviewSource(f.input)).rejects.toThrow("Unable to fetch review source object");
  expect(f.calls.filter((call) => call.command === "git").map((call) => call.args.at(-1))).toEqual(
    match ? [identity.headSha, "refs/pull/42/head"] : [identity.headSha],
  );
});

test("rejects authentication errors without fallback or leaking output", async () => {
  const f = fixture();
  f.setFetch(() => ({ exitCode: 1, stdout: "secret", stderr: "secret authentication failure" }));
  await expect(fetchReviewSource(f.input)).rejects.toThrow("Unable to fetch review source object");
  expect(f.calls.filter((c) => c.command === "git")).toHaveLength(1);
});

test("rejects untrusted metadata, drift, invalid base refs and local configuration", async () => {
  const wrong = fixture();
  wrong.responses[0] = { ...pr(), base: { ...pr().base, repo: { full_name: "acme/widget", node_id: "R_other" } } };
  await expect(fetchReviewSource(wrong.input)).rejects.toThrow("metadata does not match");
  expect(wrong.calls).toHaveLength(1);
  const drift = fixture();
  drift.responses[1] = { ...pr(), state: "closed" };
  await expect(fetchReviewSource(drift.input)).rejects.toThrow("metadata does not match");
  expect(drift.localCalls.some((c) => c[0] === "update-ref")).toBe(false);
  const unsafe = fixture();
  unsafe.setConfig("core.bare=true\nurl.https://evil.invalid.insteadof=https://github.com");
  await expect(fetchReviewSource(unsafe.input)).rejects.toThrow("Unsafe review source repository configuration");
  expect(unsafe.calls).toHaveLength(0);
  const badRef = fixture();
  badRef.objects.add(identity.headSha);
  badRef.responses[0] = { ...pr(), base: { ...pr().base, ref: "../evil" } };
  badRef.setFetch((ref) => ({
    exitCode: 1,
    stdout: "",
    stderr: `fatal: remote error: upload-pack: not our ref ${ref}`,
  }));
  await expect(fetchReviewSource(badRef.input)).rejects.toThrow();
  expect(badRef.calls.filter((c) => c.command === "git")).toHaveLength(1);
});

test("preserves cancellation and unresolved native drain without exposing ordinary errors", async () => {
  const aborted = new AbortController();
  aborted.abort();
  const f = fixture();
  await expect(fetchReviewSource({ ...f.input, signal: aborted.signal })).rejects.toBe(aborted.signal.reason);
  const undrained = new Error("drain");
  undrained.name = "UndrainedCommandError";
  await expect(
    fetchReviewSource({
      ...f.input,
      runner: async () => {
        throw undrained;
      },
    }),
  ).rejects.toBe(undrained);
  await expect(
    fetchReviewSource({
      ...f.input,
      runner: async () => {
        throw new Error("secret");
      },
    }),
  ).rejects.toThrow("Review source command failed");
});
