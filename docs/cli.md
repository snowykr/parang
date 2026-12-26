# CLI

[English](cli.md) | [한국어](cli.ko.md)

## Commands

| Command | What it does |
| :--- | :--- |
| `parang status` | Control-plane status |
| `parang review request <url>` | Queue a manual review of any pull request the account can read |
| `parang review status <url>` | Show the daemon's last observation without querying GitHub |
| `parang review status <url> --inspect-ci` | Compare queued checks with successful Actions attempts using read-only GitHub requests |
| `ciInspection.reason` | `queued_check_in_successful_actions_attempt` means GitHub still reports a queued job in the same successful workflow attempt. Missing permissions or a changed attempt can leave `status: unknown`. Inspection never overrides CI or restarts work. |
| `parang review list` / `review show <job-id>` | Review jobs, newest first, and one job with its cancellation identity |
| `parang review cancel <job-id>` / `review retry <job-id>` | Stop a review; queue a fresh attempt (`--unresolved-post` settles an unresolved POST) |
| `parang review priority <job-id\|url> <level>` | Change a queued review's priority (`critical`, `high`, `normal`, `low` or -100..100) |
| `parang review attempts` | Every durable review attempt with its environment, newest start first ([below](#review-attempts)) |
| `parang review dismiss <completed\|stopped\|merged> --target <file> --confirm` | Hide one Overview card by the exact identity `status --json` reports ([below](#hiding-overview-cards)) |
| `parang repo list` / `show` / `add` / `update` / `remove` | The repository list and each repository's policy |
| `parang env list` / `show` / `add` / `update` / `remove` | Local and SSH execution capacity, dispatch priority and saved connection settings ([below](#compute-environments)) |
| `parang env test` / `retry` / `approve-host-key` / `confirm-local` | Request connection checks, approve a verified SSH key, and confirm post-upgrade Local capacity |
| `parang update ...` | Update or roll back the user-unit deployment ([README](../README.md#updating)) |
| `parang worktree list [--environment <id>]` / `worktree release <checkout-name-or-custody-id> [--environment <id>]` / `worktree release-bulk --environment <id> [--confirm <digest>]` | Review checkouts that wait for an operator release, removing one after inspection, and requesting release of an environment's bulk-eligible set after a preview ([below](#held-review-checkouts)) |
| `parang config validate <path>` | Check a configuration file (and the preset, when `PARANG_GJC_AGENT_DIR` is set) |
| `parang version` | Version and source revision |
| `parang daemon` / `parang review-worker` | The two service processes |

`parang help <command>` shows every option. `repo update` takes `--enabled`, `--auto-self-review`, `--pr-notices`, `--require-passed-ci` and `--use-webhook` (each exactly lowercase `true` or `false`), `--ci-source rest_check_runs|graphql_status_check_rollup`, and `--required-ci-checks '<json array>'` (`'[]'` clears it). `repo add <owner/name>` reads the repository and its default branch from GitHub (`--default-branch` must match it). Without `--id` its id is `github-` followed by the SHA-256 of the lowercase `owner/name`, the id the dashboard gives too; `repo list` shows it. `repo bind-host`, `repo recovery-list` and `repo attest-publication` are offline recovery commands described below.


Both CI sources read the current PR head's GraphQL status-check rollup, the API scope used by default `gh pr checks`, including legacy status contexts. Every returned CheckRun and StatusContext is retained; the CLI's client-side duplicate filtering is not an authorization rule. They do not aggregate every check run attached to the commit or exclude workflows merely because they were manually triggered.

Names, provider/workflow metadata, timestamps and numeric IDs do not prove that one job supersedes another. The observer therefore does not group, sort away or select a winner among same-named runs. A duplicate success cannot erase an independent failure, and ambiguous terminal checks remain blocking when the API still includes them. A nullable CheckRun database ID only prevents optional REST diagnostic enrichment; it does not remove the check or change its state.

The selector contract is part of the durable review identity, so an older selector's stored PASS cannot authorize automatic work after startup reconciliation without fresh compatible CI evidence. Automatic reviews requiring passed CI reject missing repository or snapshot policy identities, including migrated NULL values; a newer unbound observation blocks admission rather than reviving an older PASS and remains eligible for refresh. Publication validates the actual claimed snapshot, without re-gating later same-head CI status changes. Explicit manual requests and CI-not-required exceptions remain unchanged.

The default `rest_check_runs` mode adds REST diagnostics for selected failed check runs (including existing `needs-human` detection); `graphql_status_check_rollup` uses the rollup without that enrichment. The default shares a maximum of 10 REST diagnostic requests per observation across details and annotation pages; failures without complete diagnostics remain failures, without a `needs-human` exemption. Routine polling does not read a failed run again once its diagnostics were read in full without a `needs-human` marker, until the run's ID or completion time changes; a `needs-human` result is read again every time, and **Refresh**, webhooks, review requests and retries always read fresh. An optional diagnostic fetch/parse error retains the mapped failure and stops further diagnostics; final head/base confirmation still runs. Primary rollup, selection, and final confirmation errors still reject the observation. When a refresh remains unresolved, queued automatic work requiring passed CI cannot keep using the same prior PASS: a conditional, policy-bound `PENDING` snapshot records that a fresh observation is needed, with `running=false` rather than invented upstream activity. This also covers observations discarded by a failed batch. The write only applies while the captured snapshot, head, policy and queued authority remain current; newer evidence and already-running work are not overwritten. Fresh compatible evidence restores normal admission. The shared rate-limit gate and final ref checks are never bypassed.

Successful refresh results also carry the latest PR-wide CI snapshot ID captured before their reads, including when no snapshot exists or the latest state is PENDING. CI persistence and CI-dependent admission atomically discard a result if any intervening snapshot has advanced that cursor. An earlier buffered PASS therefore cannot overwrite a newer failure fence, identical PASS, head or policy observation. The cursor supplies no policy identity; existing authorization checks remain separate. A fresh read after the newer evidence can recover normally, without changing running reviews or publication custody. An explicit manual request remains CI-exempt: it may proceed using its coherent PR identity without persisting stale CI.

Both modes require GraphQL access to the PR status-check rollup, including on GitHub Enterprise Server. They do not request `WorkflowRun.event`, App/workflow IDs or chronology fields for client-side supersession. They retain exact-head/base validation and configured required-check policy. A failed or incomplete read is not a passing result, and there is no automatic fallback to commit-wide checks.

On the deployment host the CLI needs no setup. Each control command (`status`, `review ...`, `repo list|show|add|update|remove`, `env ...`) runs in the `parang` process itself against the deployment's database, through the same operations the daemon serves to the dashboard; there is no token, TLS or connection to the daemon. The CLI finds the deployment the way the units do: it reads the units' environment file (`PARANG_ENV_FILE`, default `~/.config/parang/parang.env` when it exists) for `PARANG_DATABASE_PATH`, `PARANG_CONFIG_PATH` (default `/etc/parang/config.toml`) and the GitHub account (`PARANG_GITHUB_USER_TOKEN`), and a variable set in this shell overrides the file. On a system-unit host, set `PARANG_ENV_FILE=/etc/parang/parang.env` and run as an account that can read it and write the database. Help works without any of this.

The CLI opens the database as the daemon and the worker share it (WAL, a 5 s busy timeout, the same transactions) and never creates or migrates it: if its schema is not the one this `parang` reads, the command fails with `UNAVAILABLE` (exit 5). On a user-unit host, `parang update` installs `~/.local/bin/parang`, a launcher that reads `PARANG_SOURCE_ROOT` and `PARANG_BUN_SOURCE` at every run from the file selected by `PARANG_ENV_FILE` (default `~/.config/parang/parang.env`) and runs that tree's CLI, following the deployment named by that file through updates and rollbacks ([README](../README.md#updating)). Until it is installed (an update started by a CLI older than 0.2.5 does not install it), run `bun run src/cli/bin.ts` in the source tree at `PARANG_SOURCE_ROOT`.

For a custom deployment file, set `PARANG_ENV_FILE` to that path before every launcher invocation, including rollback. `update --env-file <path>` chooses the update's file only; it does not configure or persist the launcher's selection. The launcher reads its selected file before forwarding CLI arguments, so `--env-file` alone cannot correct a missing or stale selection.

The shipped `parang.service` and `parang-review-worker.service` still load `%h/.config/parang/parang.env`. For a custom file, replace the `EnvironmentFile` entry in **both installed user units** with the same absolute path (clear the old entry first when using drop-ins), then run `systemctl --user daemon-reload` before updating or rolling back. `PARANG_ENV_FILE` does not reconfigure these units.

To control a daemon on another machine instead, pass `--endpoint <https-url>` or set `PARANG_CONTROL_URL` in the shell (a value in the environment file does not select it). For remote mode, set a separate random `PARANG_CONTROL_TOKEN` in the daemon environment to enable its machine API, then give the CLI that token and the daemon's HTTPS URL. The examples below run on the host as they are; for a remote daemon, first:

```bash
export PARANG_CONTROL_URL=https://parang.example:8787
export PARANG_CONTROL_TOKEN='<same dedicated token as daemon>'
```

```bash
parang --help
parang repo update --help
parang repo add YOUR_ORG/YOUR_REPO --id YOUR_ORG/YOUR_REPO --json
parang repo show YOUR_ORG/YOUR_REPO --json
parang repo list --json
parang repo update YOUR_ORG/YOUR_REPO --auto-self-review false --json
parang repo update YOUR_ORG/YOUR_REPO --auto-self-review true --json
parang repo update YOUR_ORG/YOUR_REPO --require-passed-ci true --json
parang repo update YOUR_ORG/YOUR_REPO --require-passed-ci false --json
parang repo update YOUR_ORG/YOUR_REPO --use-webhook true --json
parang repo update YOUR_ORG/YOUR_REPO --use-webhook false --json
parang repo update YOUR_ORG/YOUR_REPO --enabled false --json
parang repo update YOUR_ORG/YOUR_REPO --enabled true --json
parang review request https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --json
parang review status https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --inspect-ci --json
parang review status https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --limit 20 --offset 0 --json
parang review list --repo YOUR_ORG/YOUR_REPO --state RUNNING --limit 20 --offset 0 --json
parang review list --repo YOUR_ORG/YOUR_REPO --state QUEUED --limit 20 --offset 0 --json
parang review list --state BLOCKED
parang review show '<job-id>' --json
parang review priority '<job-id>' high --json
parang review priority https://github.com/YOUR_ORG/YOUR_REPO/pull/123 -20 --json
parang review attempts --repo YOUR_ORG/YOUR_REPO --limit 50 --offset 0 --json
parang review attempts --job '<job-id>' --json
parang status --json
# Write the card identity read from status --json to a file first (see Hiding Overview cards).
parang review dismiss stopped --target stopped.json --confirm --json
parang env list --json
parang env show local --json
# Replace <revision> with the revision just read; this drains Local only.
parang env update local <revision> --lanes 0 --json
```

Repository management is controlled by the **Managed / Paused** switch in dashboard Settings, not by a CLI switch. Pausing preserves the registered repository, policy, webhook preference and history; it suppresses new discovery, notices and automatic admissions, and parks undispatched queued reviews without claiming them. Already-started reviews and publication reconciliation may continue. A manual `review request` or `review retry` for a paused repository is refused with a paused reason; resume management in Settings before trying again. Resuming returns eligible parked work to normal scheduling with the saved preferences. `repo update --enabled` controls **Automatic reviews**, not management pause: disabling it also disables Webhook, and enabling it does not restore Webhook. Remove is separate and does not itself park queued work.

Capacity belongs to each compute environment, not a global scalar. See [Compute environments](#compute-environments) before changing limits; Local at zero does not pause SSH reviews.

`review status` reads only daemon-held evidence for a `github.com` PR URL (or an exact registered enterprise host/repository identity). It never registers, enqueues, fetches private PR details or checks GitHub access. `remoteAccess: not_checked` means a missing/private/inaccessible remote PR cannot be distinguished live. `never_seen` and `registration` distinguish an unknown PR from an unregistered repository; `registered_no_review` means an observed PR has no job. `stale_head` means only older-head jobs exist. A receipt-backed `BLOCKED` job on the observed head returns `disposition: blocked`; this is not analysis, a verdict or review completion. `observedHead` includes its source and observation time, **not a guarantee of the current GitHub head**. `currentJob` is the newest request for that head, independent of history paging; `latestJob` may refer to an older head. `history.hasMore` supports bounded pagination. Native attempts and publication identity/state/target/verdict are exposed when recorded; a completed job alone is not proof of a published review, and raw errors/tokens are never returned. The PR link is canonical; a review-specific URL is not available in this local projection.

If the latest request and CI observations have the same timestamp but disagree on the head, `review status` reports `ambiguous_head`, with `observedHead.sha` and `currentJob` set to null rather than guessing their order. A historic job for a repository without a bound GitHub host likewise has a null `pullRequestUrl` until the host is explicitly bound.

Publication fields describe only the job's current evidence epoch. When a job is reused for a newer request, earlier publication records remain durable but are not projected by these CLI review views.

A native review pre-POST publication pair adds `publication.prePostDisposition` to `publication` only when the pair validates as a native review intent/action pair before any POST boundary. `LIVE` means the validated pair still matches its running owner job and run with an active lease. `SUPERSEDED_PRE_POST` means the pair validates, its exact owner job ended `CANCELLED`/`head_changed` with the run ended `CANCELLED` (`claim_cancelled`/`head_changed`), and current evidence shows another head on the same pull request with no active request or live work on the pair's head; the other-head evidence is an uncleared review request, or, when that request has been cleared, a live `QUEUED`/`RUNNING` job on another head. If the other-head request was cleared and no newer job is live, the validated pair is `UNKNOWN`, not `SUPERSEDED_PRE_POST`. `UNKNOWN` is reserved for validated pairs whose liveness or supersession cannot otherwise be established (for example a returned head A→B→A), not for pairs that fail validation. When identity, provenance or ownership evidence is missing or conflicting (for example missing synthesis or source digests, provenance rows, a mismatched identity or a missing owner job/run), the pair is unclassifiable and `prePostDisposition` is omitted (label absent) rather than set to `UNKNOWN`; `publication.state` and the top-level `publicationState` may still show raw `PENDING`, and absent classification is not evidence of actionable publication work. `publication.state` always keeps the raw stored native state (for example `PENDING` for a superseded or unclassified pair). Only a proven `SUPERSEDED_PRE_POST` pair omits top-level `publicationState`; `LIVE`, `UNKNOWN`, unclassified and post-boundary states keep the existing top-level projection. The same fields and labels appear in default human output and `--json` for `review show`, `review list` and the job objects of `review status`.

This classification is read-only evidence, not permission to publish, retry, claim, recover or mutate; existing publication, admission and reconciliation guards remain authoritative. Retained pairs are not retired, released, deleted or migrated, and no durable state changes or backfill occurs. Inspect with the CLI only: do not run SQL cleanup, deletion, replay or manual state edits. A→B→A (returning to an earlier head) can classify an old retained pair as `UNKNOWN` because current request and head evidence points back to the old head; historical supersession is not permanently recoverable from current rows alone. Missing or conflicting identity, provenance or ownership leaves the pair unclassified (label absent) or falls back to existing post-boundary behavior, never to `SUPERSEDED_PRE_POST`.

A `QUEUED` job in `review list`, `review show` and `review status` (`currentJob`, `latestJob` and `history.jobs`) includes `waitReason` only when every eligible remote worker's shared source-preparation pool is full (four unstarted preparations): `Waiting for repository source preparation.` Any other wait, including failed required CI and a CI approval hold, omits the field. The field is display-only and grants no admission or action authority; see [Waiting for source preparation](dashboard.md#waiting-for-source-preparation).

The CLI and dashboard share the same daemon control operations, including the existing explicit manual-review admission behavior. Automatic review admission still uses the repository CI policy; CLI requests do not add a new force/bypass flag. Acceptance is not review completion. `review request` returns `{outcome, jobId, message, jobs}`: `accepted` queued a new review (also for a head that was already reviewed, failed, cancelled or stopped), and `live` means the queued or running review `jobId` of the pull request's current head and base already answers the request and nothing was queued (a queued automatic review of the head is taken over instead, as the same job). It queues nothing and fails with `CONFLICT` (exit 4) and a message naming the reason when the pull request is closed or merged (`closed`), a review POST for its current head is unresolved (`publication_unresolved`), or the pull request changed while it was read (`stale`). A changed base or description is not automatically requeued; request the review again. Read the returned outcome and query the job; do not automatically retry mutations after connection failure.

Use the `cancellation` identity returned by `review show`: running work requires `review cancel <job-id> --attempt <n>`; queued work requires `--queued-at <timestamp> --after-attempt <n>`. A stale identity conflicts rather than stopping newer work. `review retry <job-id>` queues a fresh attempt, at the pull request's current head, for a review that failed, was cancelled, stopped or blocked by checkout policy, or is waiting out a deferral; it is eligible for the next claim when ready capacity is available and admission is not held. It queues nothing and fails with `CONFLICT` (exit 4) when the review is queued or running, was already published, has an unresolved review POST for that head, or the pull request is closed. An unresolved POST is normally settled by reconciliation; if it cannot be (for example after the token was switched to another account), check the pull request on GitHub first, and if no Parang review was posted for that head, run `review retry <job-id> --unresolved-post`: it records the POST of the head of the pull request's newest attempt as not posted, with an audit record, and queues the retry (if a review was posted, this posts a second one). If the pull request has a new head by then, it is refused and nothing is recorded; a plain `review retry <job-id>` reviews the new head. `repo update <id> --enabled false|true` switches automatic reviews off or on. `repo remove` takes a repository out of the list and requests known webhook cleanup; queued and running reviews continue, manual reviews still work, history is kept, and `repo add` lists it again with automatic reviews on and its webhook off. `repo list` shows only listed repositories. Webhook changes can return `pending` while the durable intent awaits reconciliation.

If a stopped local or remote attempt ended physically but its result is unknown (`result_unknown`), ordinary Retry and automatic admission stay blocked for that head. Check GitHub for a review and confirm the job and attempt in the operation history. Only if no review was posted and you accept repeating the computation, use `parang review retry <job-id> --ack-unknown-result <attempt>`. The acknowledgement is recorded only with a successful new admission. It cannot clear a stop still being checked, authorize an unresolved publication, or be combined with `--unresolved-post`.

`review priority <job-id|url> <level>` changes the priority of a queued review, as the priority menu on a Queued dashboard card does. It is not absolute across executors or SSH repositories: environment priority selects among eligible executors, and on an SSH host fewer unstarted preparations and least recent assignment are considered before review priority and FIFO order, which break the remaining ties. The level is `critical` (100), `high` (50), `normal` (0) or `low` (-50), in any case, or an integer from -100 to 100 (a negative number is a value, not an option). A pull-request URL names that pull request's queued review, whether its repository is listed or was recorded by a manual review of any repository. It returns `{status: updated, jobId, priority}`; it fails with `NOT_FOUND` (exit 3) when the job is unknown or the pull request has no queued review, and with `CONFLICT` (exit 4) when the review is already running or has finished. `review list` and `review show` report each job's `priority`.

Review reads query durable jobs, including completed work, rather than the dashboard's bounded active-card feed. `review list --limit 200 --offset 0` pages newest requests first (maximum limit 500); filters apply before pagination. `review show <job-id>` is independent of page boundaries. For a literal id beginning with a dash, put options first and use `--`, for example `parang repo show --json -- -widget`.

`latestAttempt` in `review list`, `review show` and `review status` is the newest attempt of the job's current evidence epoch, `{number, state, verdict, environmentId, environmentLabel}`. `environmentId` and `environmentLabel` name the environment that attempt ran in, from the same run row and with the same label as the dashboard Reviews feed (for example `"environmentId": "local", "environmentLabel": "Local"`); both are absent when the attempt recorded no environment.

### Review attempts

`parang review attempts [--repo <id>] [--job <job-id>] [--limit <n>] [--offset <n>]` is read-only and lists durable attempts, one row per attempt, through the sanitized per-attempt projection that dashboard **Reviews → Review executions** uses. A row has `jobId`, `attempt`, `repositoryId`, `repositoryLabel` (when the owner/name is valid), `pullRequestNumber`, `pullRequestUrl`, `headSha`, `authorLogin` (the latest observed pull-request author; absent when that metadata is missing), `environmentId` and `environmentLabel` (absent when none was recorded), `state` (`RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED` or `BLOCKED`), `startedAt`, `finishedAt` (once ended), `cancellable`, `outcomeCode` and `firstFailure` `{stage, reason}` when recorded, `summary`, and `result` `{reviewState, headSha, submittedAt, reviewUrl}` for a submitted review. Errors, tokens, prompts, private paths and protected diagnostics are never included. Two attempts of one job are two rows with the same `jobId` and attempts `1` and `2`. To act on a job use `review show <job-id>`: its `cancellation` identity, not `cancellable`, is what `review cancel` accepts.

- **Scope.** `--repo` takes a repository id (as `repo list` shows it, not a URL) and `--job` a review job id; both are exact matches, combine with AND and apply before pagination. An id that matches nothing returns `[]`, not `NOT_FOUND`. There is no time window: unlike the dashboard's selected period (seven days by default), it reaches every attempt still in the database.
- **Order.** Normalized UTC `startedAt`, newest first; ties by `jobId` ascending, then `attempt` ascending. An attempt whose start time cannot be parsed sorts last.
- **Limits.** `--limit` defaults to 200 and accepts 1..500; `--offset` defaults to 0. One call returns at most one page; it is not an unbounded dump. A value outside these bounds fails with `USAGE` (exit 2) in the CLI and again in the daemon.
- **Consistency.** Every call reads the database at that moment. A newly started attempt shifts later offsets, so re-read from `--offset 0`, or narrow with `--job`, when you need a fixed set. Human output prints the same JSON array as the `--json` `data`.

```bash
parang review attempts --json
parang review attempts --repo widget --limit 100 --offset 100 --json
parang review attempts --job job-1 --json
# {"ok":true,"data":[{"jobId":"job-1","repositoryId":"widget","environmentId":"local","environmentLabel":"Local","attempt":2,"state":"COMPLETED",...},{"jobId":"job-1","attempt":1,"state":"FAILED",...}]}
```

### Hiding Overview cards

`parang review dismiss <completed|stopped|merged> --target <file> --confirm` does what the Overview hide and dismiss buttons do, for exactly one card identity. It only hides that card: it never cancels, retries, deletes or rewrites review history and makes no GitHub request. The hide is durable daemon state, so a CLI hide disappears from the dashboard on its next refresh and a dashboard hide disappears from `status`. Browser-local preferences (filters, theme, expansion, focus) are not daemon state and have no CLI command.

Read the card from `parang status --json` (`data.cards[]`) and write a JSON file, at most 64 KiB and holding one object, with exactly the target fields of its kind and their values as reported. Extra fields, including `kind`, missing fields and wrong types fail with `USAGE` (exit 2) before anything is sent; the daemon validates again.

| Kind | Card in `status --json` | Target fields |
| :--- | :--- | :--- |
| `completed` | `kind: "COMPLETED"`, `lane: "Completed"` (**Hide completed card**) | `repositoryId`, `pullRequestNumber`, `headSha`, `submittedAt`, `dismissalEpoch` |
| `stopped` | `kind: "INACTIVE"`, `tag: "STOPPED"` with `jobId` and `stopToken` (**Hide stopped card**) | `jobId`, `stopToken` |
| `merged` | `kind: "COMPLETED"`, `mergedWithoutFix: true`, tag `MERGED WITHOUT FIX` (**Dismiss merged review**) | `repositoryId`, `pullRequestNumber`, `headSha`, `submittedAt` |

```bash
# status --json card: {"kind":"INACTIVE","tag":"STOPPED","repositoryId":"widget","pullRequestNumber":12,"jobId":"job-12","stopToken":"3f2b6c1e-8d4a-4f0e-9c1a-2b7d5e6f8a90",...}
printf '%s' '{"jobId":"job-12","stopToken":"3f2b6c1e-8d4a-4f0e-9c1a-2b7d5e6f8a90"}' > stopped.json
parang review dismiss stopped --target stopped.json --confirm --json
# {"ok":true,"data":{"status":"dismissed","kind":"stopped","target":{"jobId":"job-12","stopToken":"3f2b6c1e-8d4a-4f0e-9c1a-2b7d5e6f8a90"}}}

# status --json card: {"kind":"COMPLETED","lane":"Completed","repositoryId":"widget","pullRequestNumber":11,"headSha":"1111111111111111111111111111111111111111","submittedAt":"2026-12-15T09:30:00.000Z","dismissalEpoch":"2026-12-15T09:00:00.000Z",...}
printf '%s' '{"repositoryId":"widget","pullRequestNumber":11,"headSha":"1111111111111111111111111111111111111111","submittedAt":"2026-12-15T09:30:00.000Z","dismissalEpoch":"2026-12-15T09:00:00.000Z"}' > completed.json
parang review dismiss completed --target completed.json --confirm --json

# status --json card: {"kind":"COMPLETED","tag":"MERGED WITHOUT FIX","mergedWithoutFix":true,"repositoryId":"widget","pullRequestNumber":8,"headSha":"8888888888888888888888888888888888888888","submittedAt":"2026-12-14T12:00:00.000Z",...}
printf '%s' '{"repositoryId":"widget","pullRequestNumber":8,"headSha":"8888888888888888888888888888888888888888","submittedAt":"2026-12-14T12:00:00.000Z"}' > merged.json
parang review dismiss merged --target merged.json --confirm --endpoint https://parang.example.test --json
```

Outcomes:

- `{status: "dismissed", kind, target}` (exit 0) hid the card and echoes the submitted identity.
- `{status: "already_dismissed", kind, target}` (exit 0): that exact identity was already hidden, from the CLI or the dashboard; nothing new is recorded. Human output prints the same object as the `--json` `data`.
- `CONFLICT` (exit 4): the identity no longer matches the card, and nothing is hidden. Stopped: `stopToken` is not the job's current stop, or a review of that pull request is queued or running again. Completed: the current job or completion is for a different `headSha`, `submittedAt` or `dismissalEpoch` differs from the current card (a newer request or review), or that head was since merged without a fix. Merged: the pull request's newest completed review is not merged without a fix at exactly that `headSha` and `submittedAt`. Run `parang status --json` again and use the identity it now reports; the command never resolves the latest card for you.
- `NOT_FOUND` (exit 3): the job (stopped) or repository is unknown, or the pull request has no completed review to hide.
- `USAGE` (exit 2): a missing `--confirm` or `--target`, an unreadable or invalid JSON file, a target that is not exactly its kind's fields, or a `merged` `submittedAt` that is not a parseable time (the dashboard's dismiss rule; the value is compared as given, never normalized). Nothing reaches the daemon's dismissal.
- `UNAVAILABLE` (exit 5): the daemon has no completed or stopped dismissal adapter.

Hiding a completed card does not hide a later **MERGED WITHOUT FIX** card for the same head: that card has its own identity, and a `completed` submission for it conflicts. Dismiss it with `merged`.

### Checkout-policy blocks

`parang review list --state BLOCKED` selects reviews blocked by known forbidden direct entries in the checkout's `.gjc` directory. The public states accepted by `--state` are `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED` and `BLOCKED`; `review show <job-id>` reports the same public state. The blocked summary is **Review blocked by checkout policy; no analysis or verdict was produced.** This is not a runtime failure or cancellation: the reviewer was blocked before analysis, without launching the review SDK or producing analysis or a verdict. The dashboard shows one primary **Inactive / BLOCKED** card. Its execution history keeps the original attempt **BLOCKED**, even if Retry reuses the job.

The `.gjc` direct-entry policy permits only `agents`. Resolve the actual forbidden inputs and use `parang review retry <job-id>`, or let a new head follow normal admission. Polling and review-request, CI or description churn do not automatically reanalyze the same blocked head. Explicit manual Retry is CI-exempt, not an allowlist bypass: every other authority, security, checkout-policy and real-review publication fence remains in force.

An optional host-authored notice is a native PR `COMMENT` review bound to the exact commit, with final visible line **Reported by parang**. It uses no LLM and has no issue-comment fallback; it is not analysis, approval, a verdict or normal review coverage. Secondary notice detail—pending, deferred, unconfirmed, reported, not observed or stopped—never changes **BLOCKED**. Only a confirmed notice gets a **View notice** link on the dashboard. Bounded deduplication and recovery promise neither automatic resend nor successful delivery; a notice does not establish analysis completion. Normal reviews retain **Reviewed with parang**, and historical sealed notice and review bodies remain byte-identical.

### Compute environments

Environment controls need the deployment database, not GitHub credentials or a running daemon in host-local mode. They never provision remote hosts or connect during list/show.

One lane runs one whole PR review, not one critic. The controller reserves one configured execution lane at claim time and holds it from the initial preparation reservation through the whole execution until verified physical drain or a proved not-dispatched release; reserved work therefore counts against available lanes. Separately, an SSH host admits at most four not-yet-started preparations from a shared pool with no per-repository static cap: one repository may use all four when uncontended, and competing repositories are scheduled by fewer unstarted preparations, least recent assignment, then review priority and FIFO order. The worker's resident execution journal enforces a hard ceiling of 32 execution lanes, and the controller's own evidence fetch and graph verification uses two separate controller evidence slots independent of worker execution lanes and preparation permits. Local (`id: local`) is built in: fresh databases configure **3 lanes**, but no lane is online until the worker verifies readiness. It has its own enabled state, lane limit and dispatch priority; it cannot be removed or given SSH settings. Missing local providers, preset or sandbox readiness blocks only Local, not healthy SSH environments.

For remote-only deployments on schema 106+, disable Local or set its desired lanes to zero. `parang update` still validates the controller configuration, but skips local provider-directory and preset checks in that case, even if `PARANG_GJC_AGENT_DIR` points to an unusable directory. Enabled Local with positive desired lanes still requires that directory and a valid preset; temporary holds or blocked/offline readiness do not waive those checks. The pre-cutover source must be exactly v0.4.0 or v0.4.1 on schema 105, not any other 0.4.x version; both retain the local provisioning requirement. Start that cutover from a fresh process in the new source tree, preserving admission holds; `--now` and cross-cutover rollback remain refused. Remote presets are verified on each executor, not by this controller-side preflight.

```text
parang env list
parang env show <id>
parang env add <label> <host> [--lanes <n>] [--priority <n>]
parang env update <id> <revision> [--lanes <n>] [--priority <n>]
parang env remove <id> <revision>
parang env test <id> <revision>
parang env retry <id> <revision>
parang env approve-host-key <id> <revision> <fingerprint>
parang env confirm-local <revision> <lanes> [--resume-admission]
```

Read the stable ID and current settings revision with `env list` or `env show`. Mutations reject stale revisions (`CONFLICT`); reload after every change. Add defaults to **one lane**, priority **0**. Add/update accept `--lanes 0..32`, `--priority -100..100` (or `critical`, `high`, `normal`, `low`: 100, 50, 0, -50), `--enabled true|false`, and SSH-only `--user`, `--port 1..65535`, `--mode auto|native|wsl`, `--distro`, `--entrypoint`, `--runtime-path`, `--workspace-root`, `--cache-root`. Update also accepts `--label` and `--host` and requires at least one supplied change. Omitted fields, including SSH fields in a sparse edit, keep their saved values. To remove a saved SSH/WSL override without recreating the environment, update also accepts `--clear-user`, `--clear-port`, `--clear-distro`, `--clear-entrypoint`, `--clear-runtime-path`, `--clear-workspace-root` and `--clear-cache-root`. Each deletes that one optional connection field in the same revision-bound patch, exactly like clearing the field in the dashboard; an empty string is not a reset. A clear cannot be combined with a value for the same field, the host cannot be cleared, `--mode auto` is the execution-mode reset, and Local, which has no SSH connection, refuses connection clears (`USAGE`). The resulting connection is validated as any other edit and still needs fresh host verification and readiness. `--runtime-path` names the executor's private runtime/state directory, **not the Bun executable**; explicit entrypoint and directory paths are absolute Linux paths, including under WSL.

```bash
parang env add "Linux reviews" review-host --lanes 2 --priority high --mode native --json
parang env add "WSL reviews" windows-review-host --lanes 1 --mode wsl --distro Ubuntu --json
parang env show '<id>' --json
# Supply the latest revision separately for each action.
parang env test '<id>' <revision> --json
parang env show '<id>' --json
# Verify this observed SHA256 fingerprint through a separate trusted channel first.
parang env approve-host-key '<id>' <revision> 'SHA256:<verified-fingerprint>' --json
parang env show '<id>' --json
parang env retry '<id>' <revision> --json
parang env show '<id>' --json
# A sparse SSH edit preserves the host, user, mode and other omitted settings.
parang env update '<id>' <revision> --port 2222 --json
# Leave an explicit WSL distribution: native mode, saved distribution removed, one revision.
parang env update '<id>' <revision> --mode native --clear-distro --json
```

Registration neither provisions nor certifies an executor. `test` requests a bounded test and `retry` requests reconnection; a `requested` response is not a successful connection. Host-key approval must match the saved candidate at that revision. A changed key fails closed; never approve it from the connection being authenticated alone. Connection changes invalidate the pin and require fresh verification; retained checkout custody can prevent such edits or removal. `remove` works only for idle SSH environments with no unresolved reservations or retained custody.

Provision the SSH account's noninteractive launch environment independently: an installed `parang` on PATH (or `--entrypoint /absolute/path/to/parang`), `PARANG_REVIEW_ENVIRONMENT_ID` equal to the registered ID, `PARANG_GJC_AGENT_DIR` pointing to its owned, private provider directory, and `PARANG_CONFIG_PATH` when not `/etc/parang/config.toml`. Configure the selected coordinator `gjc.preset` on that executor and check `parang review-agent probe` there. The executor fetches review commits from GitHub directly, so install `gh` and `git` and run `gh auth login` (`--hostname <host>` for GitHub Enterprise Server) there as the resident's account, with read access to the reviewed repositories; `parang review-agent probe` also checks that login. Do not copy the controller's deployment environment or token. Host/user/port/identity SSH aliases are supported; `Include`, `Match`, `ProxyJump` and `ProxyCommand` are refused. Agent forwarding is disabled. Native execution requires Linux x86-64/ARM64 glibc, Bubblewrap namespaces and the native subreaper. SSH directly to WSL2 Linux uses native mode; Windows OpenSSH requires a verified WSL2 distribution (`--mode wsl`, optionally `--distro`). Keep runtime, worktrees and caches on its Linux filesystem. See [README](../README.md#compute-environment-commands) for provisioning constraints.

**Drain versus hold:** `env update local <revision> --lanes 0` drains **only Local**. Set every environment to zero lanes or disable each to stop new starts installation-wide; record each saved setting first. Already-claimed work drains rather than being cancelled, and unresolved/disconnected execution keeps its reservation until reconciled. Discovery, CI, webhooks, cleanup and publication recovery continue; this is not a publication kill switch. Restore each environment's recorded enabled state and chosen lanes (1–32) using its latest revision. There is no current `runtime concurrency` command or `/dashboard/api/concurrency` editor.

`env list` also reports installation-wide `admissionHold` reasons. `update` holds all new starts without rewriting saved limits. An upgraded database retains `local_confirmation` with Local at zero until `env confirm-local <revision> <lanes>` explicitly confirms capacity. This clears only the confirmation hold, not `update` or a migrated `operator_pause`; add `--resume-admission` only to explicitly clear the latter too. A normal lane edit does not clear holds, and confirmation does not prove readiness. Cross-cutover upgrades must use the [fresh-process updater](rollout-runbook.md#compute-environment-cutover).

**Dashboard parity:** Overview's **Manage workers** opens Settings → **Review compute environments**. The cards expose the same enabled/lanes/priority/SSH edits (a cleared optional SSH field is `env update --clear-<field>`), test, retry, verified-key approval, idle removal and Local confirmation. Configured lanes are saved desired capacity; online lanes require fresh compatible, reconciled readiness and a pin for SSH; available lanes subtract running, reserved and unresolved work and are zero while admission is held. Aggregate totals do not make offline limits available. Higher environment priority chooses among eligible executors; review priority orders queued PRs. Neither creates capacity nor preempts running work.

### Held review checkouts

The review worker reclaims each review checkout itself once its review has finished and every process it started has exited. Some checkouts need an operator release: one kept as `PRESERVED` because its marker or path did not match its custody record or an interrupted checkout was kept at startup, one left `QUARANTINED` by a failed checkout whose review claim no longer runs (`reason: materialization_failed`), or one recorded before execution-drain receipts existed (`reason: no_drain_proof`), whose processes no automatic path can prove gone. Each worker start logs `controller worktrees await operator release` with the names still listed; the hourly age-based scan skips those checkouts. The worker can also finish an already-authorized release when it has independent drain proof.

For legacy controller-local custody, `parang worktree list` shows them, with the job, state and reason. Inspect the directory under `PARANG_WORKSPACE_ROOT`, then `parang worktree release <checkout-name>` removes it: only when the review claim that owns it no longer runs and has no unresolved publication, and only when its custody marker matches the record. A mismatch is refused with `CONFLICT` (exit 4) and the checkout stays `PRESERVED`; an unknown name is `NOT_FOUND` (exit 3). Its private review diagnostics are finalized and kept, and the custody record becomes `RECLAIMED`. A failed checkout (`materialization_failed`) is listed without a restart, and the worker names it once with `controller worktree kept after a failed checkout`. It has no exact marker, so release refuses it and keeps the tree: remove the directory by hand, then release again to settle the record.

If a filesystem failure interrupts a local release after it acquires custody, `parang worktree list` continues to show that checkout as `REAPING` with `reason: release_retry` while the grant remains open. Rerun `parang worktree release <checkout-name>` immediately after resolving the error; use the listed checkout name, not the quarantine directory name. It resumes the same quarantine, checks the owner, publication, and marker again, and either reclaims it or keeps it `PRESERVED` on a marker or path refusal. There is no need to wait for the worker. Automatically claimed grants and grants already `REAPING` on upgrade do not gain operator-release provenance.

Like the control commands, both read the deployment's database and `PARANG_WORKSPACE_ROOT` from its environment file, never create or migrate the database, and take effect without restarting the worker. A relative `PARANG_DATABASE_PATH` or `PARANG_WORKSPACE_ROOT` is refused as a usage error (exit 2), because the worker resolves it against its own working directory. Run both as the account that runs the review worker (on a system-unit host, `sudo -u parang env PARANG_ENV_FILE=/etc/parang/parang.env parang worktree list`), never as root: the worker owns the checkouts' private diagnostics, so any other account than the owner of `PARANG_WORKSPACE_ROOT` is refused as a usage error (exit 2) before anything changes.

Environment-scoped custody has a different release contract, even for rows whose environment ID is `local`:

```bash
parang worktree list --environment '<environment-id>' --json
# Inspect on the owning executor, then use the custody ID returned by list, not its path.
parang worktree release '<custody-id>' --environment '<environment-id>' --json
parang worktree list --environment '<environment-id>' --json
```

Without a filter, list includes both legacy local and environment-scoped retained records. `--environment` selects environment custody, not legacy controller-local names. Its release returns `outcome: requested` and a request ID: this is an idempotent durable request, **not proof of deletion**. The owning executor must verify drain and the matching marker and send a fenced acknowledgement before custody becomes `RECLAIMED`; an offline host or unsafe marker leaves it pending/held. No controller path is deleted and no remote-reported path authorizes local deletion. Do not apply the legacy manual-directory-removal workaround to an environment custody record. Filtered commands require an absolute `PARANG_DATABASE_PATH` and the deployment database owner; they do not require access to remote paths or the controller workspace root. All worktree commands are **deployment-host-only**, not remote HTTPS control operations.

Each environment custody row in `worktree list` (filtered or not) also says why it is held, separately from its policy. `custodyDisposition` is only the policy the host registered (`normal_success` is the default), not the outcome. `attemptState` is the `review_runs` state of that exact attempt (`attempt_id`), never the job's final state, so an earlier failed attempt of a job that later succeeded is not shown as successful; it is `null` when the attempt row is missing. `resultAccepted` is true only when the owning reservation has a started, accepted and sealed result whose digest matches the custody. `holdReason` names the first missing release prerequisite, in this order: `release_requested`, `attempt_live`, `attempt_missing`, `publication_unresolved`, `disposition_conflict`, `operator_hold`, `manual`, `not_drained`, `drain_unverified`, `owner_unverified`, `release_refused`, `result_accepted`, `acceptance_unverified`, `result_not_accepted`. Partial or inconsistent acceptance evidence is `acceptance_unverified` and excludes the attempt from bulk release. A result digest retained in custody counts as not accepted only when the controller durably rejected exactly that result: a `controller_rejected_analysis` receipt for the same attempt, job, environment, owner, original incarnation, descriptor and result digest, on a started attempt with no accepted time, seal or accepted digest that did not complete. Any other retained digest, including one with a mismatched or partial receipt, stays `acceptance_unverified`. A rejection never authorizes automatic release. Automatic release still requires an exact accepted result and verified drain; drain alone never authorizes deletion. `bulkEligible` is true only for `result_not_accepted`: a drained, verified attempt of a known owner that ended (failed or cancelled, for example) without an accepted result.

Those rows can be released together, on the deployment host, in two steps:

```bash
# Read-only preview: the sorted bulk-eligible custody IDs and an opaque confirmation for exactly that set.
parang worktree release-bulk --environment '<environment-id>' --json
# Request release of exactly the previewed set.
parang worktree release-bulk --environment '<environment-id>' --confirm '<confirmation>' --json
```

The preview changes nothing and repeats identically while nothing changes. `--environment` is required (usage error, exit 2). The confirmation returns `outcome: requested` and one `{custodyId, requestId}` per previewed row; each becomes an operator release request in one transaction, with the same host-verified, fenced completion as a single release. If any row was added, released, accepted or otherwise changed since the preview, or the confirmation is malformed, belongs to another environment or was already used, nothing is requested and the command fails with `CONFLICT` (exit 4): preview again. A host resending unchanged custody on reconnect or reconcile changes nothing and keeps the confirmation valid; only new evidence, such as a first drain or a newly retained result digest, makes it stale. Rows held for any other reason, including existing automatic requests and other environments, are left untouched; inspect and release them one at a time. Nothing deletes a checkout on its own: a worker start logs `environment worktree custody awaits release` with the count, bulk-eligible count, counts per hold reason and per environment, and at most 20 custody IDs (never host paths), whether or not a local workspace exists, and requests nothing.

Repository policy is database-owned, not configured in TOML: edits are durable in SQLite, and restarting never changes them. `repo list` and `repo show` return the `autoSelfReview` scheduling setting in both normal and `--json` output. `repo update` changes only supplied fields; omitted settings keep their saved values. `repo add` accepts only its registration options above, not policy flags; use `repo update` after registration.

**Auto self-review defaults ON for new registrations.** The migration that introduced this setting initialized all existing repositories ON, including disabled or unlisted rows; later upgrades preserve saved values, including OFF. Migration itself queues nothing. On the first successful discovery with auto self-review ON, existing eligible OPEN, non-draft PRs authored by the authenticated GitHub account can enter the normal CI/review pipeline even without a review request; this can increase queue and GitHub API load. Listing/enabled and CI gates still apply. Self-authored reviews always use a commit-bound native `COMMENT` review with a textual verdict, not an issue comment.

`repo update <id> --auto-self-review false` stops only **NEW** automatic self-review admission. Already-admitted queued/running reviews and their normal retries continue, including through review-identity reconciliation; toggling this scheduling setting does not rotate review identity, cancel work or requeue unrelated reviews. Genuine account/host identity, request, head/base/description and CI safety checks remain unchanged. Explicit manual requests for your own PR work with auto self-review OFF; genuine GitHub-requested reviews are also independent of this scheduling switch. Changing `--enabled` does not rewrite the saved auto-self preference. Removing and later re-adding a repository preserves its saved policy, including an operator's later auto-self OFF, rather than restoring registration defaults.

`repo update <id> --pr-notices false` stops the CI-failed and merge-conflict comments Parang posts on that repository's pull requests (see [PR notices](architecture.md#pr-notices)). It defaults ON. OFF stops tracking open notices without editing their comments; ON again comments on a pull request that is then waiting on failed CI or on a conflict, but not again for a failure or a conflict that was already reported. It never changes reviews, scheduling or review identity.

On the host, a command's change is a durable row that the daemon and the review worker read as they read the dashboard's (the two are separate processes that already coordinate only through SQLite), so it takes effect without restarting or signalling them:

| Command | Takes effect |
| :--- | :--- |
| `status`, `review list/show/status/attempts`, `repo list/show`, `env list/show` | Reads the database at once; environment reads do not connect to executors |
| `review dismiss` | The card is hidden at once, for `status` and the next dashboard refresh; no review, worker or GitHub state changes |
| `env add/update/remove/confirm-local` | Saves revision-fenced settings immediately; new claims require current readiness, capacity and no admission hold. Lowering lanes or disabling drains without cancellation |
| `env test/retry/approve-host-key` | Saves a probe/reconnection request or a verified key approval; inspect later observations rather than treating acceptance as readiness |
| `review priority` | The next eligible claim, subject to ready capacity and admission holds |
| `review cancel` (queued) | At once: the job is cancelled before any worker claims it |
| `review cancel` (running) | The claim is revoked at once; the worker's heartbeat (every 10 s) sees it and aborts the run, which posts nothing |
| `review request`, `review retry` | Reads GitHub with the daemon's account (as the daemon does for the dashboard) and queues the review; execution waits for ready capacity and admission holds to clear |
| `repo add`, `repo update`, `repo remove` | The row changes at once. Discovery of requested reviews and eligible auto-self reviews for a newly added or re-enabled repository starts at the daemon's next reconciliation (`PARANG_POLL_INTERVAL_MS`, every two minutes by default); a webhook change is applied by the command itself or, when it is `pending`, at that reconciliation |

Webhook changes require the repository's recorded GitHub host to match the configured host. Parang does not send webhook requests for an unbound or mismatched repository. If a create request or an update to an untracked hook may have reached GitHub without a verified receipt, turning the webhook off remains `pending`: Parang does not report it removed or delete a hook based only on its URL.

The offline recovery commands `repo bind-host`, `repo recovery-list` and `repo attest-publication` also open the local database, but only the one named by `PARANG_DATABASE_PATH` in this shell (they do not read the environment file), with `PARANG_CONFIG_PATH` selecting the configuration (default `/etc/parang/config.toml`); follow the operator recovery procedure before using them. Unlike the control commands, opening the database there can create or migrate its schema. Host binding and publisher attestation write audited durable evidence; use them only under the documented operator procedure.

In remote mode (`--endpoint` or `PARANG_CONTROL_URL`), the CLI opens no SQLite and needs no GitHub credentials. **Every remote CLI connection requires authenticated HTTPS, including loopback**: a different local UID can occupy an unprivileged HTTP port while the daemon is stopped and capture a bearer token. Plaintext HTTP is rejected before transmitting credentials. Direct TLS transport ignores inherited proxies, verifies the certificate chain and hostname, and has no insecure bypass. `--endpoint <URL>` overrides `PARANG_CONTROL_URL`. Dashboard Basic credentials and trusted-tailnet mode do not authenticate `/control/v1`.

For remote mode, use an existing HTTPS reverse proxy with a trusted certificate, or configure both `PARANG_TLS_CERT_FILE` and `PARANG_TLS_KEY_FILE` **before starting the single daemon** to enable TLS on its existing listener (dashboard, webhook and control URLs then use HTTPS). Restrict the private key to the daemon owner. For a private CA, give the CLI its public PEM certificate via `PARANG_CONTROL_CA_FILE`; never distribute the server key. A local development setup can create a private identity without administrator access:

```bash
mkdir -p "$HOME/.config/parang/tls"
chmod 700 "$HOME/.config/parang/tls"
openssl req -x509 -newkey rsa:3072 -nodes -days 30 -subj '/CN=localhost' \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1' \
  -keyout "$HOME/.config/parang/tls/key.pem" -out "$HOME/.config/parang/tls/cert.pem"
chmod 600 "$HOME/.config/parang/tls/key.pem"
export PARANG_TLS_CERT_FILE="$HOME/.config/parang/tls/cert.pem"
export PARANG_TLS_KEY_FILE="$HOME/.config/parang/tls/key.pem"
export PARANG_CONTROL_CA_FILE="$PARANG_TLS_CERT_FILE"
# Start the one configured daemon with these variables; do not start a second instance.
```

The TLS files are optional for a polling/dashboard-only HTTP daemon, for a host whose CLI runs locally, or when a trusted HTTPS proxy terminates TLS; the remote CLI never permits HTTP. An SSH tunnel must retain verified TLS inside the tunnel. This deliberately tightens #34's original trusted-loopback HTTP exception after the native review identified cross-UID port takeover.

`--json` returns `{ok:true,data}` on stdout or `{ok:false,error:{code,message,diagnosticId?}}` on stderr. In remote mode, when the daemon can log a failure it adds a random per-request `diagnosticId` that matches `[diagnostic …]` on the daemon's diagnostic log line; text mode appends the same suffix and requests without a logged failure omit the field. On the host, an unexpected failure prints its cause instead (`<operation> failed: …`, known secret formats redacted). Exit codes: `0` success, `2` usage (also a missing `PARANG_DATABASE_PATH` or configuration error), `3` not found, `4` conflict, `5` connection/authentication unavailable or a database this `parang` cannot open, `1` unexpected failure. A successful RPC may still report a domain outcome such as `live` or `pending`; inspect `data`. Credentials must stay in the environment, not command arguments. MCP, wait/watch, transport request deduplication, and Unix sockets are not implemented.
