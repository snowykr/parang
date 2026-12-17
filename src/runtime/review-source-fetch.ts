import type { CommandRequest, CommandResult, CommandRunner } from "../github-user/types.js";
import { isReviewObjectDrainUnresolved, type ReviewObjectGit } from "./review-object-transfer.js";
import {
  parseReviewSourceIdentity,
  ReviewSourceFetchError,
  type ReviewSourceIdentity,
  reviewSourceIdentityFromPullRequest,
} from "./review-source-identity.js";
import {
  observeFetchedObjects,
  observeSourceEvent,
  observeSourcePhase,
  type SourceObservation,
} from "./source-observations.js";

/** Only this account's own `gh` login is used: no prompt, inherited token or system configuration. */
const sourceEnvironment = (home: string, path: string) => ({
  HOME: home,
  PATH: path,
  LC_ALL: "C",
  GH_PROMPT_DISABLED: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_NO_LAZY_FETCH: "1",
  GIT_LFS_SKIP_SMUDGE: "1",
});

/** Operator diagnosis only. A network failure also fails this check, so it must not gate the resident. */
export async function checkReviewSourceLogin(host: string, home: string, path: string): Promise<void> {
  const env = sourceEnvironment(home, path);
  const gh = Bun.which("gh", { PATH: path });
  // `gh auth status` succeeds with a rejected token in gh 2.46, so make a request with the login instead.
  const check =
    gh &&
    Bun.spawn([gh, "api", "user", "--silent", "--hostname", host], {
      cwd: "/",
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 30_000,
    });
  if (!check || (await check.exited) !== 0) throw new Error("Executor GitHub login is unavailable");
}

// `gh` exits with 4 when it has no login for the host. A rate limit is also HTTP 403.
const metadataUnreadable = ({ exitCode, stderr }: CommandResult): boolean =>
  exitCode === 4 || (/\(HTTP 40[134]\)\s*$/m.test(stderr) && !/rate limit/i.test(stderr));
// Git reports a rate limit as the same bare 403 as a refusal, and this login has just read the pull request.
const fetchUnreadable = ({ stderr }: CommandResult): boolean =>
  /^(?:remote: Repository not found\.|remote: Write access to repository not granted\.|remote: Permission to \S+ denied|fatal: Authentication failed for |fatal: unable to get password from user|fatal: could not read (?:Username|Password) for |fatal: unable to access .*The requested URL returned error: 401)/m.test(
    stderr,
  );

/** Carries a non-zero Git exit through a timed phase so it is recorded as an error, then unwrapped. */
class FetchExit extends Error {
  constructor(readonly result: CommandResult) {
    super("Review source fetch exited non-zero");
  }
}

export async function fetchReviewSource(input: {
  readonly identity: ReviewSourceIdentity;
  readonly approvedHost: string;
  readonly gitDir: string;
  readonly runner: CommandRunner;
  readonly git: ReviewObjectGit;
  readonly signal: AbortSignal;
  readonly home: string;
  readonly path: string;
  readonly observation?: SourceObservation;
}): Promise<void> {
  const identity = parseReviewSourceIdentity(input.identity, input.approvedHost);
  const { signal, gitDir, git, observation } = input;
  const env = sourceEnvironment(input.home, input.path);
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
  const metadata = (): Promise<unknown> => observeSourcePhase(observation, "metadata", readMetadata, signal);
  const readMetadata = async (): Promise<unknown> => {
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
    if (result.exitCode !== 0)
      throw new ReviewSourceFetchError(
        metadataUnreadable(result) ? "unreadable" : "failed",
        "Unable to read review source metadata",
      );
    const response = JSON.parse(result.stdout) as unknown;
    try {
      const actual = reviewSourceIdentityFromPullRequest(identity, response);
      if (actual.repositoryNodeId !== identity.repositoryNodeId) throw new Error();
    } catch {
      throw new ReviewSourceFetchError("changed", "Review source metadata does not match");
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
  // One timed phase per Git command; a non-zero exit is an error outcome even though it may fall back.
  const fetch = (ref: string): Promise<CommandResult> =>
    observation === undefined
      ? fetchCommand(ref)
      : observeSourcePhase(
          observation,
          "fetch",
          () =>
            observeFetchedObjects(observation, gitDir, async () => {
              const result = await fetchCommand(ref);
              if (result.exitCode !== 0) throw new FetchExit(result);
              return result;
            }),
          signal,
        ).catch((error: unknown) => {
          if (error instanceof FetchExit) return error.result;
          throw error;
        });
  const fetchCommand = async (ref: string): Promise<CommandResult> =>
    run({
      command: "git",
      // The resident's hard cap ends this operation. Git itself gives up a transfer that stands still.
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
        "http.lowSpeedLimit=1000",
        "-c",
        "http.lowSpeedTime=240",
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
  const fetchError = (result: CommandResult, message: string) =>
    new ReviewSourceFetchError(fetchUnreadable(result) ? "unreadable" : "failed", message);
  const ensure = async (oid: string, fallback: () => Promise<string>): Promise<void> => {
    if (await hasObject(oid)) {
      observeSourceEvent(observation, "fetch_skipped_present");
      return;
    }
    observeSourceEvent(observation, "fetch_exact");
    const result = await fetch(oid);
    if (result.exitCode !== 0) {
      // Fall back only when the server explicitly says this exact object is
      // unavailable, never for authentication, transport or policy failures.
      const unavailable =
        /^(?:fatal: )?(?:remote error: )?(?:upload-pack: )?(?:not our ref|(?:error: Server does not allow request for )?unadvertised object) ([a-f0-9]{40,64})\s*$/im.exec(
          result.stderr,
        );
      if (unavailable?.[1] !== oid) {
        observeSourceEvent(observation, "fetch_failed");
        throw fetchError(result, "Unable to fetch review source object");
      }
      observeSourceEvent(observation, "fetch_ref_fallback");
      const refResult = await fetch(await fallback());
      if (refResult.exitCode !== 0) {
        observeSourceEvent(observation, "fetch_failed");
        throw fetchError(refResult, "Unable to fetch review source ref");
      }
    }
    if (!(await hasObject(oid))) throw new Error("Exact review source object is unavailable");
  };
  await ensure(identity.headSha, async () => `refs/pull/${identity.pullRequestNumber}/head`);
  // Git negotiates from refs: without one, the base fetch downloads the shared history again.
  await local("update-ref", "refs/parang/fetched/head", identity.headSha);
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
