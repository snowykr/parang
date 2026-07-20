export const VERDICTS = [
  "OWNER_CONFIRMATION_REQUIRED",
  "REQUEST_CHANGES",
  "MERGE_READY",
] as const;

export type Verdict = (typeof VERDICTS)[number];
export type MergeMethod = "SQUASH" | "MERGE" | "REBASE";

export interface RepositoryRef {
  readonly owner: string;
  readonly repo: string;
}

export interface PullRequestRef extends RepositoryRef {
  readonly number: number;
}

export interface HeadPullRequestRef extends PullRequestRef {
  readonly headSha: string;
}

export interface GitHubUserCredential {
  readonly kind: "github_user";
  readonly token: string;
  readonly login?: string;
  /** GitHub hostname, including GHES; defaults to github.com. */
  readonly host?: string;
}

export interface CommandRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Optional working directory for local, read-only checkout inspection. */
  readonly cwd?: string;
  /** Optional bounded standard input, supplied separately from process arguments. */
  readonly stdin?: string | Uint8Array;
  /** Maximum execution time; deadline takes precedence when sooner. */
  readonly timeoutMs?: number;
  /** Absolute Unix-millisecond execution deadline. */
  readonly deadlineMs?: number;
  /** Maximum captured stdout bytes. */
  readonly maxStdoutBytes?: number;
  /** Maximum captured stderr bytes. */
  readonly maxStderrBytes?: number;
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  /** Exact process stdout bytes when the runner can preserve them. */
  readonly stdoutBytes?: Uint8Array;
  readonly stderr: string;
}

export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>;

export const PARANG_FOOTER = "[repo owner's parang agent 🔹]";
export function selectGitHubUserCredential(
  credentials: readonly GitHubUserCredential[],
): GitHubUserCredential {
  if (credentials.length !== 1) {
    throw new TypeError("Exactly one GitHub USER credential must be configured");
  }
  const credential = credentials[0];
  if (credential === undefined || credential.kind !== "github_user" || credential.token.length === 0) {
    throw new TypeError("A non-empty GitHub USER credential is required");
  }
  return credential;
}

const githubName = /^(?![.-])[A-Za-z0-9][A-Za-z0-9.-]{0,99}(?<![.-])$/;
const gitCommitSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function assertRepositoryRef(value: RepositoryRef): void {
  if (!githubName.test(value.owner)) throw new TypeError("Invalid GitHub repository owner");
  if (!githubName.test(value.repo)) throw new TypeError("Invalid GitHub repository name");
}

export function assertPullRequestRef(value: PullRequestRef): void {
  assertRepositoryRef(value);
  if (!Number.isSafeInteger(value.number) || value.number < 1) {
    throw new TypeError("Pull request number must be a positive safe integer");
  }
}

export function assertHeadSha(headSha: string): void {
  if (!gitCommitSha.test(headSha)) throw new TypeError("Head SHA must be a lowercase 40- or 64-character Git commit ID");
}

export function assertMergeMethod(method: MergeMethod): void {
  if (method !== "SQUASH" && method !== "MERGE" && method !== "REBASE") {
    throw new TypeError("Merge method must be SQUASH, MERGE, or REBASE");
  }
}

export function repositorySlug(repository: RepositoryRef): string {
  assertRepositoryRef(repository);
  return `${repository.owner}/${repository.repo}`;
}

export function renderParangBody(body: string): string {
  if (body.endsWith(PARANG_FOOTER)) return body;
  return body.length === 0 ? PARANG_FOOTER : `${body}\n\n${PARANG_FOOTER}`;
}
