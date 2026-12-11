import { sha256Hex } from "../contracts/canonical.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
import { GhApiError, isGhNotFound } from "../github-user/gh-gateway-repository.js";
import { classifyGhError } from "../github-user/rate-limit.js";
import { StructuredLogger } from "../observability/logger.js";
import type { Repositories } from "../storage/repositories.js";
import type {
  FailedCheckNames,
  PullRequestNotice,
  PullRequestNoticeEntry,
  PullRequestNoticeSubject,
} from "../storage/repository-types.js";

/** GitHub writes (POST or PATCH) one notice pass may make; the rest wait for the next pass. */
export const PULL_REQUEST_NOTICE_WRITE_LIMIT = 3;
/** Entries a notice keeps; older ones are dropped from the comment. */
export const PULL_REQUEST_NOTICE_ENTRY_LIMIT = 5;
const FOOTER = "<sub>Reported by parang.</sub>";

export function pullRequestNoticeMarker(id: string): string {
  return `<!-- parang:pr-notice.v1:${id} -->`;
}

/**
 * Check names come from the PR author's workflows. Every ASCII character other than a
 * letter, digit, space, `.` or `-` becomes a numeric character reference, so no mention,
 * markdown, HTML, `-->` or marker survives inside the `<code>` element.
 */
export function escapeCheckName(name: string): string {
  return [...name]
    .map((character) =>
      /^[A-Za-z0-9 .-]$/.test(character) || character.codePointAt(0)! > 0x7f
        ? character
        : `&#${character.codePointAt(0)};`,
    )
    .join("");
}

function observed(at: string): string {
  const iso = new Date(at).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function failingChecks(checks: FailedCheckNames): string {
  const names = checks.names.map((name) => `<code>${escapeCheckName(name)}</code>`).join(", ");
  const more = checks.total - checks.names.length;
  return more > 0 ? `${names}, and ${more} more` : names;
}

function renderEntry(entry: PullRequestNoticeEntry, struck: boolean): string {
  const strike = (text: string) => (struck ? `<del>${text}</del>` : text);
  if (entry.kind === "fixed")
    return strike(
      `**Fixed.** CI passed on \`${entry.headSha.slice(0, 7)}\` (observed ${observed(entry.observedAt)}).${
        entry.review === undefined ? "" : ` The review is ${entry.review}.`
      }`,
    );
  if (entry.kind === "mergeable")
    return strike(
      `**Fixed.** GitHub reports no merge conflict on \`${entry.headSha.slice(0, 7)}\` (observed ${observed(entry.observedAt)}).`,
    );
  if (entry.kind === "merge_conflict")
    return [
      strike(
        "**This pull request has a merge conflict with its base branch.** GitHub runs no pull request workflows while it does, so CI and the requested review wait. Please resolve the conflict.",
      ),
      "",
      `- ${strike(`Head: \`${entry.headSha.slice(0, 7)}\``)}`,
      `- ${strike(`Base: \`${entry.baseSha.slice(0, 7)}\``)}`,
      `- ${strike(`Observed: ${observed(entry.observedAt)}`)}`,
    ].join("\n");
  return [
    strike(
      "**CI failed on this pull request.** Under this repository's Parang review settings, a pull request is reviewed only once its CI passes, so the requested review waits. Please push a fix.",
    ),
    "",
    `- ${strike(`Head: \`${entry.headSha.slice(0, 7)}\``)}`,
    `- ${strike(`Observed: ${observed(entry.observedAt)}`)}`,
    `- ${strike(`Failing checks: ${failingChecks(entry.checks)}`)}`,
  ].join("\n");
}

/** The whole comment body, rendered only from the stored notice row. */
export function renderPullRequestNotice(notice: Pick<PullRequestNotice, "id" | "entries">): string {
  const last = notice.entries.length - 1;
  return [
    ...notice.entries.map((entry, index) => renderEntry(entry, index < last)),
    FOOTER,
    pullRequestNoticeMarker(notice.id),
  ].join("\n\n");
}

/**
 * GitHub refused this write itself (a deleted comment, a locked conversation, an invalid
 * body), so writing it again cannot succeed and tracking stops. A rate limit or a rejected
 * credential (401) is not a refusal: the notice waits and is written once that clears.
 */
function refusal(error: unknown): string | undefined {
  if (isGhNotFound(error)) return "comment_deleted";
  return error instanceof GhApiError &&
    /\bHTTP 4\d\d\b/.test(error.stderr) &&
    !/\bHTTP 401\b/.test(error.stderr) &&
    !classifyGhError(error)
    ? "write_refused"
    : undefined;
}

function sameChecks(left: FailedCheckNames, right: FailedCheckNames): boolean {
  return (
    left.total === right.total &&
    left.names.length === right.names.length &&
    left.names.every((name, index) => name === right.names[index])
  );
}

type NoticeFacts = Pick<PullRequestNoticeSubject, "failing" | "conflicting" | "fixed" | "mergeable">;

/** The fact that starts a notice of the subject's kind, and adds an entry to it when it changes. */
function dueEntry(subject: Pick<NoticeFacts, "failing" | "conflicting">) {
  return subject.failing ?? subject.conflicting;
}

/** The fact that ends a notice as Fixed. When both hold, the review of the passing head is the one written. */
function fixedEntry(subject: Pick<NoticeFacts, "fixed" | "mergeable">) {
  return subject.fixed ?? subject.mergeable;
}

/**
 * The first entry of a notice that is not on GitHub yet; undefined when it is not due.
 */
function firstNoticeEntries(
  subject: Pick<PullRequestNoticeSubject, "failing" | "conflicting" | "ending">,
): readonly PullRequestNoticeEntry[] | undefined {
  const first = dueEntry(subject);
  return first && !subject.ending ? [first] : undefined;
}

/**
 * The entries a posted notice should carry; undefined when tracking ends without an edit.
 * Fixed outranks the pull request's own endings, never the repository's.
 */
function postedNoticeEntries(
  notice: Pick<PullRequestNotice, "entries">,
  subject: NoticeFacts & Pick<PullRequestNoticeSubject, "ending">,
): readonly PullRequestNoticeEntry[] | undefined {
  if (subject.ending === "repository" || (!fixedEntry(subject) && subject.ending)) return undefined;
  return nextNoticeEntries(notice, subject);
}

/** A reservation's decision: the same entries, only if committed state still asks for them. */
function unchanged(
  planned: readonly PullRequestNoticeEntry[],
  now: readonly PullRequestNoticeEntry[] | undefined,
): readonly PullRequestNoticeEntry[] | undefined {
  return now !== undefined && JSON.stringify(now) === JSON.stringify(planned) ? planned : undefined;
}

/** The entries the notice should show now; the stored ones when nothing new is true. */
export function nextNoticeEntries(
  notice: Pick<PullRequestNotice, "entries">,
  subject: NoticeFacts,
): readonly PullRequestNoticeEntry[] {
  const last = notice.entries.at(-1);
  const next = fixedEntry(subject) ?? dueEntry(subject);
  if (next === undefined) return notice.entries;
  if (last !== undefined && last.kind === next.kind && last.headSha === next.headSha) {
    if (last.kind === "fixed" || last.kind === "mergeable") return notice.entries;
    if (next.kind === "ci_failed" && last.kind === "ci_failed" && sameChecks(last.checks, next.checks))
      return notice.entries;
    if (next.kind === "merge_conflict" && last.kind === "merge_conflict" && last.baseSha === next.baseSha)
      return notice.entries;
  }
  return [...notice.entries, next].slice(-PULL_REQUEST_NOTICE_ENTRY_LIMIT);
}

/**
 * The pull requests whose merge-conflict comment, or a new entry of it, waits for a read of
 * the head's checks: committed state asks for that write, and the read it rests on was made
 * before `passStartedAt`, so the pass will not write it. At most `limit`, in the order a pass
 * writes. The daemon reads these heads before its notice pass.
 */
export function conflictNoticesAwaitingRead(
  repositories: Repositories,
  passStartedAt: string,
  limit = PULL_REQUEST_NOTICE_WRITE_LIMIT,
): readonly Pick<PullRequestNoticeSubject, "repositoryId" | "pullRequestNumber">[] {
  const awaiting: Pick<PullRequestNoticeSubject, "repositoryId" | "pullRequestNumber">[] = [];
  for (const subject of repositories.pullRequestNoticeSubjects()) {
    if (awaiting.length >= limit) break;
    const conflict = subject.conflicting;
    if (!conflict || conflict.observedAt >= passStartedAt) continue;
    const notice = subject.notice;
    const entries = notice?.state === "ACTIVE" ? postedNoticeEntries(notice, subject) : firstNoticeEntries(subject);
    // The pass would write this conflict: a first comment, or an entry the comment does not have.
    if (entries?.at(-1) === conflict)
      awaiting.push({ repositoryId: subject.repositoryId, pullRequestNumber: subject.pullRequestNumber });
  }
  return awaiting;
}

/**
 * What a pass of the daemon did not decide. What is stored about these may be of a state that
 * is no longer theirs, so the notice pass writes nothing about them and ends none of their notices.
 */
export interface PullRequestNoticeUndecided {
  /** Enabled repositories whose review requests the pass did not read and store. */
  readonly repositories: ReadonlySet<string>;
  /**
   * Pull requests, as `repositoryId:number`, whose request the pass left as stored because
   * its listing and its read of them were of two states.
   */
  readonly pullRequests: ReadonlySet<string>;
}

export interface PullRequestNoticeOptions {
  readonly repositories: Repositories;
  /** A gateway whose rate-limit gate is not the one discovery waits on. */
  readonly gateway: Required<Pick<GhGateway, "createIssueComment" | "updateIssueComment" | "listIssueComments">> &
    Pick<GhGateway, "rateLimitGate">;
  /** The authenticated account's stable user id, read only when a notice needs a write. */
  readonly publisherUserId: () => Promise<string>;
  readonly signal: AbortSignal;
  /**
   * When the daemon's pass began. A merge conflict counts only when its read was made since:
   * a conflict an earlier pass read is not written about until a pass reads it again.
   */
  readonly conflictReadSince?: string;
  readonly undecided?: PullRequestNoticeUndecided;
  readonly writeLimit?: number;
  readonly logger?: StructuredLogger;
}

/**
 * One pass over committed state for both kinds of notice, CI failed and merge conflict.
 * Nothing due means no GitHub call. Each notice gets at most one write per pass, the pass
 * makes at most `writeLimit` of them, and a failed write waits for the next pass.
 */
export async function processPullRequestNotices(options: PullRequestNoticeOptions): Promise<void> {
  const { repositories, gateway, signal, conflictReadSince } = options;
  const writeLimit = options.writeLimit ?? PULL_REQUEST_NOTICE_WRITE_LIMIT;
  const logger = options.logger ?? new StructuredLogger();
  let writes = 0;
  let publisher: string | undefined;
  const publisherUserId = async () => {
    publisher ??= await options.publisherUserId();
    return publisher;
  };
  const canCall = () => !signal.aborted && writes < writeLimit && gateway.rateLimitGate?.isBlocked() !== true;

  // A refusal other than a deleted comment (a token that cannot comment, say) is worth a look.
  const stop = (notice: PullRequestNotice, reason: string, error: unknown) => {
    repositories.abandonPullRequestNotice(notice.id, reason);
    if (reason !== "comment_deleted")
      logger.warn("pull request notice refused by GitHub; tracking stopped", {
        repositoryId: notice.repositoryId,
        pullRequestNumber: notice.pullRequestNumber,
        error,
      });
  };

  const handle = async (subject: PullRequestNoticeSubject): Promise<void> => {
    const pr = { owner: subject.owner, repo: subject.name, number: subject.pullRequestNumber };
    let notice = subject.notice;
    if (subject.ending === "repository") {
      // A reserved POST may have reached GitHub. Its row stays open and untouched, and is
      // settled by its marker once the repository is back on.
      if (notice && notice.state !== "POSTING") repositories.abandonPullRequestNotice(notice.id, "switched_off");
      return;
    }
    if (!notice) {
      const first = dueEntry(subject);
      if (!first || subject.ending) return;
      notice = repositories.createPullRequestNotice(subject.repositoryId, subject.pullRequestNumber, first);
      if (!notice) return;
    }
    if (notice.state === "POSTING") {
      // The POST may have reached GitHub before a crash: adopt that comment by its marker.
      if (!canCall()) return;
      const marker = pullRequestNoticeMarker(notice.id);
      const posted = (await gateway.listIssueComments(pr)).find(
        (comment) => comment.userId === notice!.publisherUserId && comment.body.includes(marker),
      );
      if (posted) {
        repositories.activatePullRequestNotice(notice.id, posted.id, sha256Hex(posted.body));
        notice = { ...notice, state: "ACTIVE", commentId: posted.id, appliedBodyDigest: sha256Hex(posted.body) };
      }
    }
    // An ambiguous POST can be reconciled while paused, but no new notice work starts.
    if (repositories.getRepository(subject.repositoryId)?.managed === false) return;
    if (notice.state !== "ACTIVE") {
      // Nothing is on GitHub yet: post only what is still true.
      const first = firstNoticeEntries(subject);
      if (first === undefined) {
        repositories.abandonPullRequestNotice(notice.id, "not_due");
        return;
      }
      if (!canCall()) return;
      const user = await publisherUserId();
      const begun = repositories.beginPullRequestNoticePost(
        notice.id,
        user,
        (current) => unchanged(first, firstNoticeEntries(current)),
        conflictReadSince,
      );
      if (!begun) return;
      const body = renderPullRequestNotice(begun);
      writes += 1;
      let commentId: number;
      try {
        commentId = await gateway.createIssueComment(pr, body);
      } catch (error) {
        const reason = refusal(error);
        if (reason === undefined) throw error;
        // A 404 here is the pull request or repository, not a deleted comment.
        stop(begun, "write_refused", error);
        return;
      }
      repositories.activatePullRequestNotice(begun.id, commentId, sha256Hex(body));
      return;
    }
    const entries = postedNoticeEntries(notice, subject);
    if (entries === undefined) {
      repositories.abandonPullRequestNotice(notice.id, "ended");
      return;
    }
    if (
      entries === notice.entries &&
      sha256Hex(renderPullRequestNotice({ id: notice.id, entries })) === notice.appliedBodyDigest
    )
      return;
    if (!canCall()) return;
    const posted = notice;
    const begun = repositories.beginPullRequestNoticePatch(
      notice.id,
      (current) => unchanged(entries, postedNoticeEntries(current.notice ?? posted, current)),
      conflictReadSince,
    );
    if (!begun || begun.commentId === undefined) return;
    const body = renderPullRequestNotice(begun);
    writes += 1;
    try {
      await gateway.updateIssueComment(pr, begun.commentId, body);
    } catch (error) {
      const reason = refusal(error);
      if (reason === undefined) throw error;
      stop(begun, reason, error);
      return;
    }
    repositories.completePullRequestNoticePatch(begun.id, sha256Hex(body));
  };

  for (const subject of repositories.pullRequestNoticeSubjects(conflictReadSince)) {
    if (signal.aborted) return;
    if (
      !(subject.notice?.state === "POSTING" && repositories.getRepository(subject.repositoryId)?.managed === false) &&
      (options.undecided?.repositories.has(subject.repositoryId) ||
        options.undecided?.pullRequests.has(`${subject.repositoryId}:${subject.pullRequestNumber}`))
    )
      continue;
    try {
      await handle(subject);
    } catch (error) {
      if (classifyGhError(error)) return;
      logger.error("pull request notice failed", {
        repositoryId: subject.repositoryId,
        pullRequestNumber: subject.pullRequestNumber,
        error,
      });
    }
  }
}
