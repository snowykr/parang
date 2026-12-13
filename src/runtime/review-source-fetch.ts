import type { CommandRequest, CommandResult, CommandRunner } from "../github-user/types.js";
import { isReviewObjectDrainUnresolved, type ReviewObjectGit } from "./review-object-transfer.js";
import {
  parseReviewSourceIdentity,
  type ReviewSourceIdentity,
  reviewSourceIdentityFromPullRequest,
} from "./review-source-identity.js";

export async function fetchReviewSource(input: {
  readonly identity: ReviewSourceIdentity;
  readonly approvedHost: string;
  readonly gitDir: string;
  readonly runner: CommandRunner;
  readonly git: ReviewObjectGit;
  readonly signal: AbortSignal;
  readonly home: string;
  readonly path: string;
}): Promise<void> {
  const identity = parseReviewSourceIdentity(input.identity, input.approvedHost);
  const { signal, gitDir, git } = input;
  const env = {
    HOME: input.home,
    PATH: input.path,
    LC_ALL: "C",
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  const run = async (request: Omit<CommandRequest, "env" | "signal">): Promise<CommandResult> => {
    signal.throwIfAborted();
    try {
      const result = await input.runner({ ...request, env, signal });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (isReviewObjectDrainUnresolved(error)) throw error;
      signal.throwIfAborted();
      throw new Error("Review source command failed");
    }
  };
  const local = async (...args: string[]): Promise<string> => {
    signal.throwIfAborted();
    try {
      const result = await git(gitDir, ...args);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (isReviewObjectDrainUnresolved(error)) throw error;
      signal.throwIfAborted();
      throw new Error("Review source local Git command failed");
    }
  };
  // Only the configuration written by git init is permitted. In particular,
  // includes, URL rewrites, credential helpers and transport settings cannot
  // influence the authenticated fetch.
  const config = await local("config", "--local", "--no-includes", "--list");
  for (const line of config.split("\n").filter(Boolean)) {
    if (
      !/^(?:core\.repositoryformatversion=[01]|core\.(?:filemode|ignorecase|precomposeunicode)=(?:true|false)|core\.bare=true|core\.logallrefupdates=(?:true|false)|extensions\.objectformat=(?:sha1|sha256))$/i.test(
        line,
      )
    )
      throw new Error("Unsafe review source repository configuration");
  }
  const metadata = async (): Promise<unknown> => {
    const result = await run({
      command: "gh",
      timeoutMs: 30_000,
      args: [
        "api",
        `repos/${identity.owner}/${identity.name}/pulls/${identity.pullRequestNumber}`,
        "--method",
        "GET",
        "--hostname",
        identity.host,
      ],
      cwd: "/",
      maxStdoutBytes: 1_048_576,
      maxStderrBytes: 16_384,
    });
    if (result.exitCode !== 0) throw new Error("Unable to read review source metadata");
    let response: unknown;
    try {
      response = JSON.parse(result.stdout) as unknown;
      const actual = reviewSourceIdentityFromPullRequest(identity, response);
      if (actual.repositoryNodeId !== identity.repositoryNodeId) throw new Error();
    } catch {
      throw new Error("Review source metadata does not match");
    }
    return response;
  };
  const response = await metadata();
  const hasObject = async (oid: string): Promise<boolean> => {
    try {
      await local("cat-file", "-e", `${oid}^{commit}`);
      return true;
    } catch (error) {
      if (isReviewObjectDrainUnresolved(error)) throw error;
      signal.throwIfAborted();
      return false;
    }
  };
  const url = `https://${identity.host}/${identity.owner}/${identity.name}.git`;
  const fetch = async (ref: string): Promise<CommandResult> =>
    run({
      command: "git",
      // The resident's preparation lease and hard cap own this operation.
      timeoutMs: null,
      args: [
        "--no-replace-objects",
        `--git-dir=${gitDir}`,
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "http.followRedirects=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "fetch.recurseSubmodules=false",
        "-c",
        "submodule.recurse=false",
        "-c",
        "credential.helper=",
        "-c",
        "credential.helper=!gh auth git-credential",
        "-c",
        "credential.interactive=never",
        "-c",
        "credential.useHttpPath=true",
        "fetch",
        "--no-auto-maintenance",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--",
        url,
        ref,
      ],
      cwd: "/",
      maxStdoutBytes: 16_384,
      maxStderrBytes: 16_384,
    });
  const ensure = async (oid: string, fallback: () => Promise<string>): Promise<void> => {
    if (await hasObject(oid)) return;
    const result = await fetch(oid);
    if (result.exitCode !== 0) {
      // Fall back only when the server explicitly says this exact object is
      // unavailable, never for authentication, transport or policy failures.
      const unavailable =
        /^(?:fatal: )?(?:remote error: )?(?:upload-pack: )?(?:not our ref|(?:error: Server does not allow request for )?unadvertised object) ([a-f0-9]{40,64})\s*$/im.exec(
          result.stderr,
        );
      if (unavailable?.[1] !== oid) throw new Error("Unable to fetch review source object");
      const refResult = await fetch(await fallback());
      if (refResult.exitCode !== 0) throw new Error("Unable to fetch review source ref");
    }
    if (!(await hasObject(oid))) throw new Error("Exact review source object is unavailable");
  };
  await ensure(identity.headSha, async () => `refs/pull/${identity.pullRequestNumber}/head`);
  await ensure(identity.baseSha, async () => {
    const base = (response as { base?: { ref?: unknown } }).base;
    if (typeof base?.ref !== "string" || base.ref.length === 0 || /[\x00-\x20\x7f\\]/.test(base.ref))
      throw new Error("Invalid review source base ref");
    const ref = `refs/heads/${base.ref}`;
    await local("check-ref-format", ref);
    return ref;
  });
  await metadata();
  await local("update-ref", "refs/parang/head", identity.headSha);
  await local("update-ref", "refs/parang/base", identity.baseSha);
}
