import { array, number, object, parseGitHubUserJson, parseJson } from "./gh-gateway-json.js";
import {
  assertPullRequestRef,
  assertRepositoryRef,
  type CommandResult,
  type PullRequestRef,
  type RepositoryRef,
  repositorySlug,
} from "./types.js";

type Run = (args: readonly string[], stdin?: string | Uint8Array) => Promise<CommandResult>;

/** A pull request's issue comment; `userId` is null for an account GitHub no longer reports. */
export interface IssueComment {
  readonly id: number;
  readonly body: string;
  readonly userId: string | null;
}

function commentId(value: unknown): number {
  const id = number(object(value).id, "comment.id");
  if (id < 1) throw new Error("gh JSON field comment.id must be a positive integer");
  return id;
}

/** POST repos/{owner}/{repo}/issues/{number}/comments; returns the new comment's id. */
export async function createIssueComment(run: Run, pr: PullRequestRef, body: string): Promise<number> {
  assertPullRequestRef(pr);
  const result = await run(
    ["api", `repos/${repositorySlug(pr)}/issues/${pr.number}/comments`, "--method", "POST", "--input", "-"],
    JSON.stringify({ body }),
  );
  return commentId(parseJson(result.stdout));
}

/** PATCH repos/{owner}/{repo}/issues/comments/{id}: replaces the whole body. */
export async function updateIssueComment(run: Run, repository: RepositoryRef, id: number, body: string): Promise<void> {
  assertRepositoryRef(repository);
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("Issue comment id must be a positive safe integer");
  await run(
    ["api", `repos/${repositorySlug(repository)}/issues/comments/${id}`, "--method", "PATCH", "--input", "-"],
    JSON.stringify({ body }),
  );
}

/** Every issue comment of a pull request, oldest first. */
export async function listIssueComments(run: Run, pr: PullRequestRef): Promise<readonly IssueComment[]> {
  assertPullRequestRef(pr);
  const pages = array(
    parseGitHubUserJson(
      (
        await run([
          "api",
          `repos/${repositorySlug(pr)}/issues/${pr.number}/comments?per_page=100`,
          "--method",
          "GET",
          "--paginate",
          "--slurp",
        ])
      ).stdout,
      "unknown",
    ),
    "gh issue comments must be a slurped array",
  );
  if (!pages.every(Array.isArray)) throw new Error("gh issue comments must be a slurped array");
  return (pages as unknown[][]).flat().map((value) => {
    const comment = object(value);
    const user = comment.user;
    return {
      id: commentId(comment),
      body: typeof comment.body === "string" ? comment.body : "",
      userId:
        user !== null && typeof user === "object" && typeof (user as Record<string, unknown>).id === "string"
          ? ((user as Record<string, unknown>).id as string)
          : null,
    };
  });
}
