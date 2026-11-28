import { existsSync } from "node:fs";
import { join } from "node:path";
import type { UpdateResult } from "./command.js";
import type { StopOutcome, StoppedJob } from "./live-db.js";
import { runnerUnit, type UpdateState } from "./state.js";

const stopOutcomes: Readonly<Record<StopOutcome, (job: StoppedJob) => string>> = {
  requeued: () => "requeued; the next worker runs it again",
  fenced_post_reconciliation: () => "its review POST is fenced; publication reconciliation settles it",
  cancelled_needs_retry: () => "cancelled by the stop (claim_cancelled); press Retry to run it again",
  failed_during_stop: (job) =>
    `ended FAILED during the stop (${job.completionCode ?? "no code"}); press Retry to run it again`,
  killed_runtime_recovery: () =>
    "killed by the stop timeout; it fails as runtime_recovery when its lease expires, then Retry runs it",
  finished: (job) => `ended ${job.state} during the stop`,
};
const needsRetry = new Set<StopOutcome>(["cancelled_needs_retry", "failed_during_stop", "killed_runtime_recovery"]);

const short = (revision: string): string => revision.slice(0, 12);

export function renderState(state: UpdateState, running?: boolean): string {
  const lines = [
    `${state.kind === "update" ? "Update" : "Rollback"} ${state.id}: ${state.outcome ?? state.phase}${running ? " (runner active)" : ""}`,
    `  from ${state.current.version} (${short(state.current.revision)}, schema ${state.current.schemaVersion}) ${state.current.sourceRoot}`,
    `  to   ${state.target.tag ?? state.target.version} (${short(state.target.revision)}, schema ${state.target.schemaVersion}) ${state.target.sourceRoot}`,
  ];
  if (state.savedConcurrency !== undefined)
    lines.push(
      `  concurrency: ${state.savedConcurrency ?? "default"} saved${state.outcome === undefined ? ", held at 0" : ", restored"}`,
    );
  if (state.backupId !== undefined)
    lines.push(
      existsSync(join(state.settings.backupsDir, state.backupId))
        ? `  backup: ${state.backupId}`
        : `  backup: ${state.backupId} (removed: it held the version that runs again)`,
    );
  if (state.workerKilled) lines.push("  the worker was killed by its stop timeout");
  if (state.controlKilled) lines.push("  the control plane was killed by its stop timeout");
  if (state.kind === "rollback" && (state.stoppedJobs ?? []).length > 0)
    lines.push("  in the database the rollback replaced:");
  for (const job of state.stoppedJobs ?? [])
    lines.push(`  stopped ${job.id} (${job.repositoryId}#${job.pullRequestNumber}): ${stopOutcomes[job.outcome](job)}`);
  const cancelled = new Set((state.cancelledJobs ?? []).map((job) => job.id));
  const retry = (state.stoppedJobs ?? [])
    .filter((job) => needsRetry.has(job.outcome) && !cancelled.has(job.id))
    .map((job) => job.id);
  if (retry.length > 0) lines.push(`  needs Retry: ${retry.join(", ")}`);
  for (const head of state.publishedHeads ?? [])
    lines.push(
      `  published after the backup: ${head.repositoryId}#${head.pullRequestNumber} ${short(head.headSha)} (${head.state})`,
    );
  for (const job of state.cancelledJobs ?? [])
    lines.push(
      `  cancelled ${job.requestAuthority} job ${job.id} (${job.repositoryId}#${job.pullRequestNumber}): its head was already published; it is not posted again`,
    );
  if (state.error !== undefined) lines.push(`  error: ${state.error}`);
  if (state.launcher !== undefined) lines.push(`  ${state.launcher}`);
  const last = state.history.at(-1);
  if (last !== undefined)
    lines.push(`  last step: ${last.phase}${last.note === undefined ? "" : ` (${last.note})`} at ${last.at}`);
  return lines.join("\n");
}

export function renderUpdateResult(result: UpdateResult): string {
  switch (result.mode) {
    case "check":
      return `Running ${result.current.version} (${short(result.current.revision)}) from ${result.current.sourceRoot}\nLatest release ${result.latest.tag}${result.latest.publishedAt === null ? "" : ` (${result.latest.publishedAt})`}: ${result.updateAvailable ? "update available" : "up to date"}\n`;
    case "dry-run":
    case "up-to-date": {
      const preflight = result.preflight;
      const lines = preflight.checks.map((check) => `ok: ${check}`);
      lines.push(...preflight.warnings.map((warning) => `warning: ${warning}`));
      if (result.mode === "up-to-date") lines.push(result.launcher);
      lines.push(
        preflight.upToDate
          ? `Up to date: ${preflight.current.version} is the latest release (${preflight.release.tag})`
          : `Dry run passed: ${preflight.current.version} -> ${preflight.target?.tag}; nothing was changed`,
      );
      return `${lines.join("\n")}\n`;
    }
    case "recovered":
      return `${result.recovered.map((state) => renderState(state)).join("\n")}\nThe unfinished update above was finished first. Run parang update again to continue.\n`;
    case "scheduled":
      return result.state === null
        ? "\n"
        : result.state.outcome !== undefined
          ? `${renderState(result.state)}\n`
          : `${renderState(result.state)}\nThe runner continues in ${runnerUnit(result.state.id)}. Follow it with parang update --status or journalctl --user -u ${runnerUnit(result.state.id)}\n`;
    case "rollback":
      return `${renderState(result.state)}\nBackup ${result.backup.id} of ${result.backup.createdAt}. Follow it with parang update --status\n`;
    case "foreground":
    case "run":
    case "cancel":
    case "status":
      return result.state === null ? "No update has run.\n" : `${renderState(result.state, result.running)}\n`;
  }
}
