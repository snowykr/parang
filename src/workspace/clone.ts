import { lstat, mkdir, mkdtemp } from "node:fs/promises";
import { resolve, sep } from "node:path";

import { assertHeadSha, assertRepositoryRef, repositorySlug, type GitHubUserCredential, type RepositoryRef } from "../github-user/types.js";
import { cleanupWorkspace } from "./cleanup.js";
import { lockWorkspaceReadOnly, runBunGit, runGitOrThrow, type GitCommandRunner } from "./readonly.js";

const workspaceName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface ExactHeadCloneRequest {
  readonly repository: RepositoryRef;
  readonly headSha: string;
  /** Immutable merge-base endpoint required to materialize the reviewed diff. */
  readonly baseSha?: string;
  readonly workspaceRoot: string;
  readonly workspaceName?: string;
}

export interface ClonedWorkspace {
  readonly path: string;
  readonly repository: RepositoryRef;
  readonly headSha: string;
  readonly baseSha?: string;
}

export interface ExactHeadCloneDependencies {
  readonly git?: GitCommandRunner;
  /** Used only as a process-local HTTP authorization header; never persisted by Git. */
  readonly githubUserCredential?: GitHubUserCredential;
}

function assertWorkspaceRoot(workspaceRoot: string): string {
  if (workspaceRoot.length === 0) throw new TypeError("Workspace root must not be empty");
  const root = resolve(workspaceRoot);
  if (root !== workspaceRoot || !root.startsWith(sep)) throw new TypeError("Workspace root must be an absolute normalized path");
  return root;
}

function workspaceDestination(root: string, name: string): string {
  if (!workspaceName.test(name) || name === "." || name === "..") throw new TypeError("Workspace name is unsafe");
  const destination = resolve(root, name);
  if (!destination.startsWith(`${root}${sep}`)) throw new TypeError("Workspace path escapes its root");
  return destination;
}

export function normalizeGitHubHost(host = "github.com"): string {
  if (!/^[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(host)) throw new TypeError("GitHub host is invalid");
  return host;
}

export function githubCloneUrl(repository: RepositoryRef, host = "github.com"): string {
  return `https://${normalizeGitHubHost(host)}/${repositorySlug(repository)}.git`;
}

function githubAuthorizationHeader(token: string): string {
  return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
}

function githubCloneEnvironment(credential: GitHubUserCredential | undefined, host: string): Readonly<Record<string, string | undefined>> | undefined {
  if (credential === undefined) return undefined;
  if (credential.kind !== "github_user" || credential.token.length === 0) {
    throw new TypeError("A non-empty GitHub USER credential is required for authenticated clone");
  }
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
    GIT_CONFIG_VALUE_0: githubAuthorizationHeader(credential.token),
  };
}

function redactGitHubCredential(message: string, token: string): string {
  return message
    .replaceAll(githubAuthorizationHeader(token), "[REDACTED]")
    .replaceAll(Buffer.from(`x-access-token:${token}`).toString("base64"), "[REDACTED]")
    .replaceAll(token, "[REDACTED]");
}

/** Clones only an immutable SHA, verifies it, then locks the checkout before returning it. */
export async function cloneExactHead(request: ExactHeadCloneRequest, dependencies: ExactHeadCloneDependencies = {}): Promise<ClonedWorkspace> {
  assertRepositoryRef(request.repository);
  assertHeadSha(request.headSha);
  if (request.baseSha !== undefined) assertHeadSha(request.baseSha);
  const root = assertWorkspaceRoot(request.workspaceRoot);
  const host = normalizeGitHubHost(dependencies.githubUserCredential?.host);
  const cloneUrl = githubCloneUrl(request.repository, host);
  const cloneEnvironment = githubCloneEnvironment(dependencies.githubUserCredential, host);
  const git = dependencies.git ?? runBunGit;
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink()) throw new TypeError("Workspace root must not be a symbolic link");
  const destination = request.workspaceName === undefined
    ? await mkdtemp(`${root}${sep}parang-`)
    : workspaceDestination(root, request.workspaceName);
  let owned = request.workspaceName === undefined;
  let completed = false;
  try {
    if (!owned) {
      await mkdir(destination, { mode: 0o700 });
      owned = true;
    }
    await runGitOrThrow(git, ["init", "--quiet"], destination, cloneEnvironment);
    await runGitOrThrow(git, ["remote", "add", "origin", cloneUrl], destination, cloneEnvironment);
    await runGitOrThrow(git, ["fetch", "--depth", "1", "origin", request.headSha], destination, cloneEnvironment);
    const resolvedHead = (await runGitOrThrow(git, ["rev-parse", "--verify", "--end-of-options", `${request.headSha}^{commit}`], destination, cloneEnvironment)).trim();
    if (resolvedHead !== request.headSha) throw new Error("Fetched commit does not match the requested exact head SHA");
    if (request.baseSha !== undefined) {
      await runGitOrThrow(git, ["fetch", "--depth", "1", "origin", request.baseSha], destination, cloneEnvironment);
      const resolvedBase = (await runGitOrThrow(git, ["rev-parse", "--verify", "--end-of-options", `${request.baseSha}^{commit}`], destination, cloneEnvironment)).trim();
      if (resolvedBase !== request.baseSha) throw new Error("Fetched commit does not match the requested exact base SHA");
    }
    await runGitOrThrow(git, ["checkout", "--detach", "--force", request.headSha], destination, cloneEnvironment);
    const checkedOutHead = (await runGitOrThrow(git, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], destination, cloneEnvironment)).trim();
    if (checkedOutHead !== request.headSha) throw new Error("Checked out commit does not match the requested exact head SHA");
    await lockWorkspaceReadOnly(destination, git);
    completed = true;
    return { path: destination, repository: request.repository, headSha: request.headSha, ...(request.baseSha === undefined ? {} : { baseSha: request.baseSha }) };
  } catch (error) {
    if (dependencies.githubUserCredential && error instanceof Error) {
      throw new Error(redactGitHubCredential(error.message, dependencies.githubUserCredential.token));
    }
    throw error;
  } finally {
    if (owned && !completed) await cleanupWorkspace(destination);
  }
}

export interface CiGate {
  readonly requirePassedExactHead: (repository: RepositoryRef, headSha: string) => Promise<boolean>;
}

export interface ReviewWorkspaceDispatch<T> {
  readonly ciGate: CiGate;
  readonly clone: ExactHeadCloneRequest;
  readonly dispatch: (workspace: ClonedWorkspace) => Promise<T>;
}

/** The only workspace dispatch entry point: CI approval is checked before any clone occurs. */
export async function dispatchReviewWorkspace<T>(request: ReviewWorkspaceDispatch<T>, dependencies: ExactHeadCloneDependencies = {}): Promise<T> {
  assertRepositoryRef(request.clone.repository);
  assertHeadSha(request.clone.headSha);
  if (request.clone.baseSha !== undefined) assertHeadSha(request.clone.baseSha);
  const passed = await request.ciGate.requirePassedExactHead(request.clone.repository, request.clone.headSha);
  if (!passed) throw new Error("A passed CI result for the exact pull request head is required before cloning");
  const workspace = await cloneExactHead(request.clone, dependencies);
  try {
    return await request.dispatch(workspace);
  } finally {
    await cleanupWorkspace(workspace.path);
  }
}
