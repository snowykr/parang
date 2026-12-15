import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRequest, CommandResult } from "../src/github-user/types.js";
import { runReviewObjectGit, verifyReviewObjectGraph } from "../src/runtime/review-object-transfer.js";
import { checkReviewSourceLogin, fetchReviewSource } from "../src/runtime/review-source-fetch.js";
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
    expect(call.args).toContain("http.lowSpeedTime=240");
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
    // The base is not an ancestor of the head, but both share most of their history.
    const shared = await commit();
    const baseSha = await commit("-p", shared, "-p", await commit("-m", "base side"));
    const headSha = await commit("-p", shared);
    await runReviewObjectGit(source, "update-ref", "refs/heads/main", baseSha);
    await runReviewObjectGit(source, "update-ref", "refs/pull/42/head", headSha);
    const fetched: string[] = [];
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
        const before = await runReviewObjectGit(gitDir, "for-each-ref", "--format=%(objectname)");
        fetched.push(`${request.args.at(-1)} after ${before}`);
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
    expect((await verifyReviewObjectGraph({ gitDir, headSha, baseSha })).mergeBaseSha).toBe(shared);
    // The base fetch can tell the server about the head's history.
    expect(fetched).toEqual([`${headSha} after `, `${baseSha} after ${headSha}`]);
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

// Measured with gh 2.46.0 and git 2.53.0 on the worker host, except the 403, rate limit and 502 rows, which follow
// the documented message formats.
test.each([
  ["no login", "gh", 4, "To get started with GitHub CLI, please run:  gh auth login\n", "unreadable"],
  ["a rejected token", "gh", 1, "gh: Bad credentials (HTTP 401)\n", "unreadable"],
  ["an unreadable repository", "gh", 1, "gh: Not Found (HTTP 404)\n", "unreadable"],
  [
    "a token without the needed scope",
    "gh",
    1,
    'gh: Not Found (HTTP 404)\ngh: This API operation needs the "repo" scope. To request it, run:  gh auth refresh -h github.com -s repo\n',
    "unreadable",
  ],
  ["a denied repository", "gh", 1, "gh: Resource not accessible by personal access token (HTTP 403)\n", "unreadable"],
  ["a rate limit", "gh", 1, "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n", "failed"],
  ["a server error", "gh", 1, "gh: Server Error (HTTP 502)\n", "failed"],
  ["no network", "gh", 1, "error connecting to api.github.com\ncheck your internet connection\n", "failed"],
  [
    "an unreadable remote",
    "git",
    128,
    "remote: Repository not found.\nfatal: repository 'https://github.com/acme/widget.git/' not found\n",
    "unreadable",
  ],
  ["no remote login", "git", 128, "fatal: unable to get password from user\n", "unreadable"],
  [
    "a rejected remote token",
    "git",
    128,
    "remote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed for 'https://github.com/acme/widget.git/'\n",
    "unreadable",
  ],
  [
    "a denied remote",
    "git",
    128,
    "remote: Write access to repository not granted.\nfatal: unable to access 'https://github.com/acme/widget.git/': The requested URL returned error: 403\n",
    "unreadable",
  ],
  [
    "a remote rate limit",
    "git",
    128,
    "remote: You have exceeded a secondary rate limit.\nfatal: unable to access 'https://github.com/acme/widget.git/': The requested URL returned error: 403\n",
    "failed",
  ],
  [
    // The same login has just read the pull request, so this alone does not show missing access.
    "an unexplained remote 403",
    "git",
    128,
    "fatal: unable to access 'https://github.com/acme/widget.git/': The requested URL returned error: 403\n",
    "failed",
  ],
  [
    "no route to the remote",
    "git",
    128,
    "fatal: unable to access 'https://github.com/acme/widget.git/': Failed to connect to github.com port 443\n",
    "failed",
  ],
] as const)("%s is reported as its own kind of source failure", async (_name, command, exitCode, stderr, failure) => {
  const f = fixture();
  const { runner } = f.input;
  const run = fetchReviewSource({
    ...f.input,
    runner: async (request) => (request.command === command ? { exitCode, stdout: "", stderr } : runner(request)),
  });
  const error = await run.catch((caught: unknown) => caught);
  expect(error).toMatchObject({ name: "ReviewSourceFetchError", failure });
  expect((error as Error).message).not.toContain(stderr.trim());
});

test("the login check uses this account's gh login on the configured host", async () => {
  const bin = await mkdtemp(join(tmpdir(), "parang-gh-"));
  try {
    const login = async (exitCode: number) => {
      await writeFile(
        join(bin, "gh"),
        `#!/bin/sh\n[ "$*" = "api user --silent --hostname github.example" ] && [ "$HOME" = /service/home ] && [ -z "$GH_TOKEN" ] && exit ${exitCode}\nexit 9\n`,
        { mode: 0o700 },
      );
      return checkReviewSourceLogin("github.example", "/service/home", `${bin}:/usr/bin:/bin`);
    };
    await login(0);
    await expect(login(4)).rejects.toThrow("Executor GitHub login is unavailable");
    await expect(checkReviewSourceLogin("github.example", "/service/home", join(bin, "empty"))).rejects.toThrow(
      "Executor GitHub login is unavailable",
    );
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});

test("rejects untrusted metadata, drift, invalid base refs and local configuration", async () => {
  const wrong = fixture();
  wrong.responses[0] = { ...pr(), base: { ...pr().base, repo: { full_name: "acme/widget", node_id: "R_other" } } };
  await expect(fetchReviewSource(wrong.input)).rejects.toMatchObject({
    failure: "changed",
    message: "Review source metadata does not match",
  });
  expect(wrong.calls).toHaveLength(1);
  const drift = fixture();
  drift.responses[1] = { ...pr(), state: "closed" };
  await expect(fetchReviewSource(drift.input)).rejects.toThrow("metadata does not match");
  expect(drift.localCalls.some((c) => c[0] === "update-ref" && c[1] !== "refs/parang/fetched/head")).toBe(false);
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
