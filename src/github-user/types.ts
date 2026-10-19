export const VERDICTS = ["CHANGES_REQUESTED", "APPROVED"] as const;

export type Verdict = (typeof VERDICTS)[number];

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
  /** Cancels the command and its process group. */
  readonly signal?: AbortSignal;
  /** Optional working directory for local, read-only checkout inspection. */
  readonly cwd?: string;
  /** Optional bounded standard input, supplied separately from process arguments. */
  readonly stdin?: string | Uint8Array;
  /** Maximum execution time; `null` disables the timeout and a deadline still takes precedence. */
  readonly timeoutMs?: number | null;
  /** Absolute Unix-millisecond execution deadline. */
  readonly deadlineMs?: number;
  /** Drains stdout and stderr without retaining bytes or enforcing capture limits. */
  readonly discardOutput?: boolean;
  /** Retains only the newest bounded output instead of terminating on overflow. */
  readonly truncateOutput?: boolean;
  /** Maximum captured stdout bytes. */
  readonly maxStdoutBytes?: number;
  /** Maximum captured stderr bytes. */
  readonly maxStderrBytes?: number;
  /** Durable worktree execution identity used by the detached worker supervisor. */
  readonly executionCustody?: { readonly databasePath: string; readonly executionId: string };
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  /** Exact process stdout bytes when the runner can preserve them. */
  readonly stdoutBytes?: Uint8Array;
  readonly stderr: string;
}

export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>;

export function selectGitHubUserCredential(credentials: readonly GitHubUserCredential[]): GitHubUserCredential {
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
  if (!gitCommitSha.test(headSha))
    throw new TypeError("Head SHA must be a lowercase 40- or 64-character Git commit ID");
}

export function repositorySlug(repository: RepositoryRef): string {
  assertRepositoryRef(repository);
  return `${repository.owner}/${repository.repo}`;
}
