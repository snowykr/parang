# Changelog

All notable changes to Parang are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
A release is the annotated tag `vX.Y.Z` on `main` and its GitHub release; see
"Releases" in the README.

## [Unreleased]

## [0.5.9] - 2026-12-21

### CI

- Raise the x64 `Test` matrix job timeout from 30 to 45 minutes, matching arm64, while preserving the required `Test` check name. Ten consecutive x64 runs are still being tracked for #431, which remains open. (PR #443)

### Dashboard

- Remove the redundant "Waiting for required CI to pass; the review starts when it does." sentence from the CI-failed queued card, and stop reporting `waitReason` for failed required CI from `review show` and `review status`. The **CI failed** badge and structured `CI_FAILED` gate carry the state; the source-preparation wait reason remains. (#440)

### Review reliability

- A completed remote result is no longer cancelled as `controller_context_lost` when post-processing crosses the execution deadline. A completed result on a live claim is retained across a post-result abort until an accepted or negative receipt exists; the abort revokes only active execution authority, and a stalled ACK leaves the durable receipt replayable. For a handed-off remote result, the manager-confirmed post-result deadline bounds post-result verification and publication: the soft deadline, the bounded decision window, or the extension hard cap only after the resident acknowledged the grant; an unacknowledged durable grant remains history and does not extend it, and the result keeps only the soft deadline plus the decision window. The last synchronous deadline check runs under the publication POST fence's writer lock after the DB fence write and immediately before the transaction COMMIT; Local publication rechecks its confirmed execution deadline the same way. Expiry during post-result verification or at that pre-COMMIT check defers publication in pre-POST state as `review_session_stale` with the ordinary 60-second retry, without a POST; when found at the check, the transaction rolls back the fence. A failed COMMIT likewise leaves no durable fence and stays on the pre-POST transient retry path (`publication_prepost_transient`); only a successful COMMIT confirms the durable POST fence, a delay in that COMMIT itself (including fsync) does not make the confirmed fence an unsent pre-POST retry, and one POST is attempted immediately. Any failure after the committed fence is ambiguous and reconciliation-only, never an automatic second POST. (#422)
- Execution decision deadlines are enforced with fresh monotonic time, including time spent revalidating live identity and waiting on storage: an authorization or grant resolving at or after the cutoff is rejected as `expired_decision_window` and not applied, and a Local grant already recorded before the cutoff remains history but is not applied once the runtime cutoff has elapsed. A terminal result arriving after the soft deadline but before the 15-second cutoff opens the same decision window and completes without an extension; one at or after the cutoff expires without one. (#429, #432)
- Ended pull request snapshot recording after closure observation has its own bounded budget, separate from the closure probe, and still stops on worker shutdown. Completed-review discovery re-reads the ended pull request of a non-manual job cancelled as `pull_request_closed` until a verified observation whose pull request read began after the job finished is recorded. A snapshot row alone never retires this seed, including a terminal snapshot recorded before the job finished or a legacy row whose `observed_at` is storage write time without verified GET-start provenance. Discovery captures `observedAt` before the GET and records verified observations as `review.completed_state_observed` or `review.completed_not_resolved` audit evidence; a terminal observation (merged, or stale `closed`, `merged` or `merged_with_fix`) retires the non-manual closed seed across heads, while other observations match the job's head. A prior verdict is preserved while the post-completion `not_resolved` observation is recorded. (#423)
- Early remote preparation failures are attributed to a bounded stage (`github_identity_or_pr`, `github_snapshot`, `github_source_identity`, `controller_source`, `pre_dispatch`, `session_readiness` or `descriptor`) instead of a hardcoded `descriptor` stage, and on `session_readiness` the early `compute_attempt_first_failure` event includes bounded session state (`ready`, `hasChannel`, `hasHello`, `agentIncarnationMatch` and `attachment`) to distinguish a readiness withdrawal from a missing session or incarnation mismatch. (#425)
- Remote review authorization lease loss is classified as `authorization_expired` and deferred as a failed analysis, not an `environment_fault`; its execution slot remains occupied until an authenticated drained ACK or reconciliation snapshot supplies the exact typed drain receipt, never a receipt-less ACK or snapshot. An `environment_fault` quarantine survives ordinary reconnects and a coordinator restart on the same environment revision and agent; journal reconciliation, an ACK or a compatible hello never clear it by themselves, and it clears only after live resident readiness verification succeeds. That verification runs the fixed pinned `review-agent probe --readiness` operation with the same root flags as attach (over SSH and WSL the fixed `probe --readiness` argument sequence with a private pinned known-hosts file and bounded output and timeout), requires a running resident, reruns executor preparation and the sandbox/provider check, matches build, SDK, environment, policy, capabilities and configured preset, confirms the same `agentId` and incarnation, and never starts, stops, restarts or replaces the resident. Automatic revalidation retries with bounded exponential backoff (1 second doubling to a 60-second cap); an explicit operator probe preempts that backoff but also keeps the quarantine until readiness succeeds, and a failed explicit probe schedules no automatic retry. A stalled protocol frame write is bounded by a write timeout of up to 30 seconds (capped below the maximum authorization lease) and detaches only that attachment as `attachment_write_timeout` without quarantining the environment. (#439)
- Pre-POST disposition counts a competing `RUNNING` job as live only with a claim token, an unexpired lease and a `RUNNING` review run (`QUEUED` remains live); a stale `RUNNING` row is not supersession proof, so when the other-head request is cleared and no newer job is live the validated pair is `UNKNOWN`, not `SUPERSEDED_PRE_POST`. The classification remains read-only. (#434)
- Automatic re-registration after startup policy rotation and manual retry history gain regression coverage only; the operational cause of #438 remains unproven and the issue stays open. (PR #444)

### Upgrade notes

- No database migration from 0.5.8: the database schema remains 124 and the bundled GJC SDK remains 0.23.0. Back up the database with its `-wal`/`-shm` files before switching.
- Follow the [parang v0.5.9 upgrade and rollback procedure](https://github.com/snowykr/parang/blob/v0.5.9/docs/rollout-runbook.md#upgrading-from-058-to-059). Record the current settings, set every environment to zero lanes and drain until no review is running, reserved or unresolved; an empty 0.5.8 slot is not termination evidence, so when termination is unclear confirm actual termination in the resident journal before switching. Upgrade the controller and every worker, including SSH residents and residents in WSL mode, to the same 0.5.9 build; there is no mixed-version operation, and `parang update` does not switch SSH residents, so switch them manually and keep resident runtime-root and workspace copies from before the switch for rollback. After switching each SSH worker, run the ordinary `parang review-agent probe` as the first verification (expecting 0.5.9 and SDK 0.23.0), then update the controller. Verify through the controller: wait for enabled Local to report `ready`; for each SSH environment, enabled or disabled, run `parang env test <id> <revision>` and wait until that revision's probe generation is the current one and reports `succeeded` in `env show` (an enabled environment must also be `ready`), and only after that success, while that same 0.5.9 resident is running, verify `parang review-agent probe --readiness` from the new entrypoint and the same roots. Only after both `env test` and `probe --readiness` succeed, restore lanes. Leave disabled SSH environments disabled: do not change their enabled state, and restore only their recorded lane limit with the latest revision without `--enabled`. Do not restore lanes while an environment is blocked or quarantined. Ordinary `parang review-agent probe` remains the installed-CLI, compatibility and GitHub-login check and does not run the readiness check; `--readiness` exists only in the new build, requires a running resident, reruns executor preparation and the sandbox/provider check, and never starts, restarts or replaces the resident. A failed readiness check keeps the executor blocked or quarantined and is recovered manually. Restore kept runtime-root and workspace copies only with the matching build; do not run an older resident against roots used by the new build. Reopen or refresh dashboard tabs after the upgrade.
- Publication follows the #422 deadline rule: for a handed-off remote result, the manager-confirmed post-result deadline (the soft deadline, the bounded decision window, or the extension hard cap only after the resident acknowledged the grant; an unacknowledged durable grant remains history and does not extend it) bounds post-result verification and publication. The last synchronous deadline check runs under the publication POST fence's writer lock after the DB fence write and immediately before the transaction COMMIT; Local publication rechecks its confirmed execution deadline the same way. Expiry during post-result verification or at that pre-COMMIT check defers publication in pre-POST state as `review_session_stale` with the ordinary 60-second retry instead of `controller_context_lost`, without a POST; when found at the check, the transaction rolls back the fence. A failed COMMIT leaves no durable fence and stays on the pre-POST transient retry path (`publication_prepost_transient`); only a successful COMMIT confirms the durable POST fence, a delay in that COMMIT itself (including fsync) does not turn the confirmed fence into an unsent pre-POST retry, and one POST is attempted immediately. Once the fence COMMIT succeeds, a later expiry never becomes a deferral or a second POST, and failure after the committed fence is ambiguous and reconciliation-only. A completed result on a live claim is retained across a post-result abort until an accepted or negative receipt exists; the abort revokes only active execution authority, and a stalled ACK leaves the durable receipt replayable.
- Never run 0.5.8 against roots used by 0.5.9. For user units, only the matching `parang update --rollback` snapshot is supported; it restores the matched 0.5.8 runtime and database backup taken by that update, replaces subsequent jobs and settings, and cancels reviews of heads published since. Restore SSH runtimes and roots separately with the matching build. System units have no supported automatic rollback: stop the worker, then the control plane, retain the database and GJC state, and deploy a compatible build of both roles (start the control plane first, then the worker; 0.5.8 supports the retained schema 124 database); do not restore a pre-upgrade database copy as a fallback without a separate offline recovery plan with both roles stopped. Never delete migration rows, extension decisions, grants or receipts to force an older build.
- The 0.5.8 → 0.5.9 upgrade procedure in `docs/rollout-runbook.md` is corrected by PR #445: keep the historical 0.5.7 → 0.5.8 transition separate, confirm 0.5.8 drain termination in the resident journal instead of inferring it from an empty slot, verify 0.5.9 with `parang env test <id> <revision>` before `review-agent probe --readiness` against an already running same-build resident, leave disabled SSH environments disabled, and keep the controller, worker, and every resident on one build and SDK for rollback.

## [0.5.8] - 2026-12-19

### CI accuracy

- With **Require passed CI** on, an automatic review now uses GitHub's exact-head PR rollup state as its CI verdict: `FAILURE` and `ERROR` fail, `PENDING` and `EXPECTED` wait, and `SUCCESS` passes only when explicitly configured required checks are satisfied. A failing rollup shows **Inactive · CI failed** even while other checks are running or queued. Missing, partial, stale or incoherent reads grant no authority, and legacy rows need a fresh exact-head observation before authorizing work. (#402)
- While a required rollup is unresolved (`PENDING` or `EXPECTED`), Overview distinguishes **CI in progress** (a check is running), **CI queued** (all unfinished checks are queued) and **CI pending** (other unresolved cases); the existing **CI approval waiting** hold remains separate. Completed siblings do not hide queued-only activity, and one shared rule applies to waiting requests and queued jobs without extra GitHub requests or scheduling changes. (#403)
- Turning **Require passed CI** off removes CI as an admission, execution and publication prerequisite: running, pending, approval-held, failed, cancelled, skipped, missing checks and CI-only read failures no longer block work or show CI wait cards. With **Require passed CI** on, manual requests, conflicts, Stop and policy checks are unchanged. (#314)
- Relaxing the CI policy promptly re-evaluates waiting requests in bounded, fair batches across affected repositories without waiting for normal CI rotation, deduplicates concurrent events and recovers after restart. Pure CI relaxation preserves otherwise valid running reviews instead of rotating them; tightening or changing policy still requires fresh evidence and keeps publication fences. (#315)
- `parang review status <url> --inspect-ci` compares a queued check with a successful Actions attempt using read-only GitHub requests and reports `queued_check_in_successful_actions_attempt` when GitHub still reports a queued job in the same completed attempt. Missing permissions, partial data or a changed attempt leave the result unknown. Inspection never overrides required CI, reruns jobs or restarts work. (#396)

### Review reliability

- At a review's soft execution deadline, the controller asks the executor that owns the exact admitted GJC attempt whether it is making verifiable progress. A qualifying attempt gets one fixed 30-minute extension (60-minute default soft deadline; the absolute cap is the configured deadline plus 30 minutes, 90 minutes by default); stale, non-qualifying or unknown progress keeps the existing timeout path, and Stop, revocation, lease expiry or head/base/policy changes retain priority. Extension grants are nonce-bound, apply on both Local and SSH, and are not renewed by heartbeat or reconnect. (#268)
- The review runtime blocks forbidden pre-cohort subagent control requests before dispatch and, only when the bundled SDK proves no dispatch, recovers with bounded guidance and a fresh critic for just the missing axis. Dispatched, ambiguous or unproven actions retain the terminal rejection; deadlines, retry allowance, critic independence and publication checks are unchanged. (#397)
- `parang review list`, `review show` and `review status` add `publication.prePostDisposition` for retained pre-POST publication pairs: `LIVE`, `SUPERSEDED_PRE_POST` or `UNKNOWN`. A proven superseded pair omits the top-level `publicationState` while keeping raw `publication.state`. The classification is read-only, does not retire, delete or migrate retained records, and does not authorize publication or recovery. (#398)
- Head-change errors during CI discovery and refresh now carry bounded structured context: stable repository ID, pull request number, operation, observation phase, reason and actually observed short SHA prefixes, preserving the typed mismatch/drift distinction and coalescing repeats. Failures, health, read budgets and stored snapshots are unchanged, with no extra API calls. (#399)

### Operational reliability

- Single-PR control CI refresh reuses its authenticated eligibility view as the opening bracket while keeping configured diagnostics and independent worker and publication authority reads, and confirms persistent base drift before updating the display fence. This partially addresses #198 item 7 through PR #283; #198 itself stays open for its other API-usage items. (PR #283)

### Upgrade notes

- Back up the database with its `-wal`/`-shm` files before migrating from schema 121 to 124. Migration 122 records the CI rollup state, evaluator version, policy result and CI activity on CI snapshots. Migration 123 adds the CI policy revision and enforcement-generation fields and the coalesced policy-relaxation wakeup and retry tables. Migration 124 adds immutable review execution clocks and one extension-decision record per exact admitted attempt.
- Update the controller and every worker, including SSH residents, together to the same 0.5.8 build; there is no mixed-version operation. The bundled GJC SDK remains 0.23.0. Drain, stop both roles, retain consistent backups and keep separate runtime-root and workspace copies before switching. Upgrade SSH residents manually; `parang update` does not switch them. Every resident must advertise `review_progress_extension_v1`; an older resident is rejected as `agent_incompatible` and cannot take reviews. Put the new build in place, stop the old `review-agent serve` process so the controller starts the new one, then verify `parang review-agent probe`, `env test` and Local readiness before restoring lanes. Reopen or refresh dashboard tabs after the upgrade.
- Never run 0.5.7 against schema 122, 123 or 124 or roots used by 0.5.8. For user units, only the matching `parang update --rollback` snapshot is supported; it restores the matched 0.5.7 runtime and database backup taken by that update, replaces subsequent jobs and settings, and cancels reviews of heads published since. Restore SSH runtimes and roots separately with the matching build. System units have no supported post-migration rollback; recover forward with a compatible build or a separate offline recovery plan with both roles stopped. Never delete migration rows, extension decisions, grants or receipts to force an older build. The 30-minute extension is fixed and `PARANG_REVIEW_DEADLINE_MINUTES` remains the soft deadline; no new operator setting or concurrency change is introduced. See the [upgrade and rollback procedure](https://github.com/snowykr/parang/blob/v0.5.8/docs/rollout-runbook.md#recovery-and-rollback).

## [0.5.7] - 2026-12-17

### Review visibility

- Overview distinguishes **Preparing**, **In progress** and **Finalizing** for the current review attempt. Publication retries and reconciliation keep their details. (#376)
- Status badges use sentence case, keeping acronyms such as CI, without repeating the same reason below them. (#377)
- When the board wraps, choose a summary tile to jump to its lane. (#378)
- Retry and Stop show progress on the affected card. Confirmed Hide removes the card immediately and restores it if the server explicitly rejects the action. (#379)
- `review attempts` lists individual executions, including the worker when known, and `review show` reports the latest attempt's worker. The CLI can dismiss a completed, stopped or merged card using the exact target from the status response. Dismissing a card does not cancel the review. (#329)

### Operational reliability

- Editing a worker's name, lane limit or priority no longer discards current health evidence for an unchanged executor. (#310)
- `env update` can clear individual SSH connection overrides without resetting other settings. (#326)
- `review-agent probe` identifies the failing provisioning step. With no resident listening, success verifies only the installed CLI. With a running resident, it checks version, available revision evidence, SDK, required capabilities, environment and review policy. Two unversioned source revisions cannot be distinguished by revision alone. (#367, #368)
- When an SSH worker rejects a returned analysis, the controller now reports a commit-binding failure or another invalid result separately from a failed process. Such results are still never published. (#380)
- `worktree list` separates the hold reason and attempt outcome from the registered cleanup policy, and worker startup logs held environment checkouts. `worktree release-bulk` previews the eligible set before requesting operator release with a matching confirmation. No new automatic deletion policy is enabled. (#365)
- Completed-review discovery retries a busy dashboard head confirmation once without waiting or repeating the GitHub read. The controller and worker count conflicts during optional dashboard head writes separately from pull request reads that skipped a write. A conflict before a required read starts does not count as a skipped write for a completed read. (#366)
- An offline benchmark compares cold and warm Git preparation on synthetic repositories. This release does not change cache strategy. (#382)
- The bundled GJC SDK is 0.23.0. A review now waits while GJC delivers an awaited critic task instead of ending early. This makes no claim about review deadlines or long-running critics. (#269)

### Upgrade notes

- Back up the database before migrating from schema 120 to 121. The new checkpoint is specific to a Local attempt; old rows do not acquire synthetic start times.
- Record the current settings, set every environment to zero lanes and drain. Stop each SSH resident and preserve its 0.5.6 runtime and separate workspace roots before switching the controller, worker and residents to matching builds. Upgrade SSH residents manually; `parang update` does not switch them. Repeat the probe against each running resident and confirm environment readiness before restoring lanes. Remove `google-gemini-cli` from configured model APIs on the controller and every worker before upgrading. The standalone GJC CLI is unchanged. Reopen or refresh dashboard tabs after the upgrade.
- Never run 0.5.6 against schema 121 or roots used by 0.5.7. For user units, only the matching `parang update --rollback` snapshot is supported; it replaces subsequent jobs and settings. Restore SSH runtimes and roots separately. System units have no supported post-migration rollback. See the [upgrade and rollback procedure](https://github.com/snowykr/parang/blob/v0.5.7/docs/rollout-runbook.md#upgrading-from-056-to-057).

## [0.5.6] - 2026-12-16

### Dashboard usability and review history

- Overview shows five cards per lane by default. Expand just the lane you need, or use the filter button to select several repositories and change the order. Polling and sorting preserve expanded lanes. (#332, #333)
- Reviews searches every execution in the selected period, not just the latest 200. Choose the last hour, day, seven days, month or year. Filter by repositories, state and worker, then browse 50, 100 or 200 attempts at a time. The default is seven days, newest first. Polling updates the displayed attempts without moving the page. (#335, #336)
- Overview puts reviews awaiting required CI approval in Inactive. Settled required CI failures and repository source preparation waits have distinct explanations in Overview and the CLI. These are display changes, not new admission rules. (#324, #359, #370)
- Worker settings explain why removal is unavailable, including held worktrees that do not count as occupied lanes. Expanding Used no longer shifts the header. (#334, #372)
- Cards with authors use tighter spacing. Review execution links drop the decorative icon and keep Stop aligned on the right. (#265, #331)

### CI

- Allow 45 minutes for the full ARM64 test job. The x64 job keeps its 30-minute limit. (#369)

### Upgrade notes

- No database migration from 0.5.5 (schema 120). Update the controller and workers together. Reload open dashboard tabs: the Reviews endpoint now returns a page or a current-page update rather than an array.

## [0.5.5] - 2026-12-15

### Added

- Test connection and Retry in worker settings report the result of exactly the request that was made: succeeded, failed or superseded (#313).
- `parang review-agent probe` also checks the worker's GitHub login for the configured host (#262).
- A remote review that cannot get its source says why: GitHub refused the worker's login or repository access, the pull request changed, or something else failed. The first ends at once as `remote_source_unreadable` and can be retried after access is fixed; the other two are queued again within the retry budget (#260).

### Changed

- SSH workers fetch the review source from GitHub themselves, with the `gh` login of their own account. The controller no longer sends Git data over SSH (#262).
- The controller verifies its own copy of the source beside the remote review instead of before it. A result is still published only after that check. A worker prepares up to four reviews at once, two per repository, so one busy repository no longer leaves free lanes empty (#258).

### Fixed

- A slow or failed source of one review can no longer fill or close the SSH connection that other reviews share (#259).
- Source preparation no longer uses up the time limit of a review. Preparation has its own limit of 15 minutes, and its authority is renewed while its commands run and while it copies objects to or from the worker's cache (#261, #323).
- A review whose time limit runs out on a worker is reported as a timeout and no longer blocks that worker for new reviews (#261).
- After a worker restart, a preparation that had not started any command is settled and its lane is free again. A checkout that was interrupted while its files were written can be released (#262).
- A blocked SSH worker keeps its reason until a new check succeeds, instead of turning into a generic Offline (#311).
- Last contact of an SSH worker advances only when the worker really answered (#312).
- Remote review diagnostics record the phase that was reached instead of staying at materialization (#307).
- Cleanup no longer reports Parang's own `.review-evidence` directory as unknown (#306).

### Release process

- Releases are prepared, promoted, published and synced back by `scripts/release.ts`. Issues are commented on when their change reaches `main`, and closed only after the release that contains it is public (#338, #339, #340, #341, #342, #351, #352).

### Upgrade notes

- Upgrading from 0.5.4 advances schema 116 to 120: worker block reasons (117), last authenticated contact (118), connection test results (119), and source failure reasons (120). Keep a consistent backup from before the upgrade and never open the migrated database with 0.5.4.
- Upgrade the controller and all SSH workers together. Residents from before 0.5.5 cannot take reviews from a 0.5.5 controller, nor the reverse, and there is no fallback. First set the SSH workers to zero lanes and let their reviews finish with 0.5.4. Keep a copy of each worker's runtime root from before the switch: 0.5.4 cannot open it once 0.5.5 has used it. The steps are in [Moving remote workers to 0.5.5](https://github.com/snowykr/parang/blob/v0.5.5/docs/rollout-runbook.md#moving-remote-workers-to-055).
- Before the switch, install `git` and `gh` on each worker and run `gh auth login` (with `--hostname <host>` for GitHub Enterprise Server) as the account that runs the resident. Read access to the reviewed repositories is enough. Parang uses that stored login, not `GH_TOKEN`.
- A worker holds its own copy of the repository objects for each running review, and for each checkout held for the operator. Plan up to the size of the repository per lane on file systems without reflinks, plus the shared cache of up to 2 GiB. A worker starts preparing a review only with at least 2 GiB free, and stops a preparation or checkout when less than 1 GiB is left.

## [0.5.4] - 2026-12-13

### Added

- Pause management of a repository without changing Automatic reviews or CI settings. Pause parks queued work and rejects new review requests and retries. Running reviews and publication of sealed results can continue (#254).
- On a disabled worker, stop and requeue the exact attempts shown in the confirmation. Disabling a worker alone still lets reviews finish. The dashboard distinguishes attempts waiting for proof of termination from those requeued or excluded (#250).
- Overview asks for confirmation before hiding a completed or stopped card. A new submission for the same head is not hidden by an old confirmation. A PR later merged without a fix can appear again under Inactive, with its own dismissal (#298).

### Changed

- Overview moves confirmed current-head conflicts and settled required CI failures or cancellations to Inactive. Summary tiles count matching PR cards, including cards beyond Top 5. Queued is a card count, not scheduler queue depth; Active is not a measure of occupied worker lanes (#267, #308).
- Settings shows worker capacity in the header and aligns the Add controls. Overview simplifies activity details and PR links, retains drain warnings, and right-aligns mobile controls (#266, #291, #292, #294).
- Reviews aligns Stop buttons at the right edge of the PR column and shows the latest observed PR author when available, including on historical attempts (#300, #305).

### Fixed

- Selecting an appearance palette no longer loses the tap when focus moves to an ancestor before the click. This was verified in Playwright WebKit, not on a physical iPhone (#293).

### Upgrade notes

- Upgrading from 0.5.3 advances schema 113 to 116: repository management and assignment revisions (114), dashboard head and CI evidence (115), and operator requeue and execution receipts (116). Refresh open dashboard tabs after upgrading.
- Record enabled states and lane limits, set lanes to zero including Local, and let admitted work drain. Reconcile outstanding reservations. Stop the worker before the controller. Keep a consistent pre-upgrade backup of the database, configuration, provider state and resident private state. Never open the migrated database with 0.5.3. On user units, use `parang update --rollback` only when supported. On system units, retain the database and deploy a compatible build of both roles; never restore a pre-upgrade copy as a fallback. A manual restore requires a separate offline recovery plan with both roles stopped: stale data loses later publication and checkout custody records and can cause duplicate reviews. See [Recovery and rollback](https://github.com/snowykr/parang/blob/v0.5.4/docs/rollout-runbook.md#recovery-and-rollback).
- Upgrade the controller, worker and SSH residents together. Replace the running resident process, not just the executable. Preserve its journal. Residents without `operator-requeue-v1` are blocked even if versions match. Use Test connection or Retry after correcting a compatibility block. Verify matching builds and successful reconciliation before restoring capacity.
- Stop and requeue requires browser storage and Web Locks (HTTPS or localhost). Stopping loses progress. Do not use it to recover a crashed worker. While termination is being checked, reviews of that PR, including new commits, cannot start. Preserve and reconnect the original worker and its journal: losing termination evidence can block the PR indefinitely. An acknowledgement cannot replace termination proof.
- For a drained attempt with an unknown result, first check GitHub for an existing review. Only after confirming no review was posted and accepting that analysis may repeat, use `parang review retry <job-id> --ack-unknown-result <attempt>`. This is separate from resolving an uncertain publication POST.

## [0.5.3] - 2026-12-11

### Fixed

- A local source bundle or owned spool write failure no longer disconnects unrelated reviews on the same SSH connection. Actual transport loss still affects the connection (#259).
- Parang can automatically retry a remote pre-start infrastructure failure when the original worker proves that execution was never admitted and cannot start later. A missing start acknowledgment alone is not sufficient. The dashboard shows the first observed failure separately from the final outcome; a heartbeat after confirmed publication is no longer reported as lease expiry (#260).
- Overview restores PR author handles and improves placement of running reviews. Worker settings reject stale actions and distinguish active work from queued work on disabled workers (#265, #271, #247, #249).
- Interrupted operator-held checkout releases remain retryable. CI discovery finds approval-held check suites beyond the first page. Late merge-conflict observations are treated as inconclusive (#210, #213, #236).

### Changed

- Reduced repeated GitHub reads during PR discovery and remote analysis, and unnecessary writes during webhook reconciliation. Webhook mutations refuse missing or mismatched repository host bindings and leave ambiguous disable operations pending (#198, #285).

### Upgrade notes

- Upgrading from 0.5.2 advances the database from schema 109 to 113. Migration 110 records operator-held checkout release provenance; 111 tracks unresolved webhook mutations; 112 and 113 add immutable pre-start retry receipts and first-failure records, respectively.
- Before changing webhooks on a repository without a recorded GitHub host, verify the repository’s actual host and use the documented offline `parang repo bind-host` recovery procedure. For a mismatch, use the already-bound host rather than rebinding blindly. See [host-binding recovery procedure](https://github.com/snowykr/parang/blob/v0.5.3/docs/rollout-runbook.md#ingress).
- For coordinated SSH upgrades, record each enabled environment’s lane limit and set its lanes to zero, including Local. Let admitted reviews drain; `parang update` also holds new admissions during the controller update. Preserve the controller backup and resident private state. Verify matching controller and SSH resident versions and successful reconciliation before restoring the recorded lane limits. Do not start 0.5.2 against the upgraded database; rollback requires the matching pre-upgrade backup. Expired leases and unreclaimed worktrees prevent automatic retry. An open or legacy admission decision also prevents automatic retry: the worker must have durably recorded that this attempt was never admitted and cannot start later. Operator Retry remains available for eligible failed reviews under the existing publication and ownership safeguards. See the [rollout runbook](https://github.com/snowykr/parang/blob/v0.5.3/docs/rollout-runbook.md).

## [0.5.2] - 2026-12-09

### Changed

- Redesigned the dashboard while keeping the same review and worker controls. Overview adds repository filtering and independent lane expansion. Reviews filters and paginates the latest 200 execution attempts. Settings separates worker status and usage from editable settings, and offers browser-local System, Light, and Dark appearance with seven palettes (#253).

### Upgrade notes

- The dashboard changes do not change the review queue, schema, or publication safeguards. For installs with SSH workers, drain admitted work, use matching controller and resident versions, and verify reconciliation before restoring admission. See the [rollout runbook](https://github.com/snowykr/parang/blob/v0.5.2/docs/rollout-runbook.md).

## [0.5.1] - 2026-12-09

### Fixed

- Dashboard worker settings save only edited fields and distinguish configured limits from immediately available lanes. Worker cards retain unsaved edits and show current status, with SSH examples and consistent Settings controls (#244).
- Remote review source preparation no longer serializes every lane on a shared attachment. Reconnection reconciles exact attempt evidence; an authenticated supervisor heartbeat does not prove review start, and another lane's fault no longer cuts off healthy supervision (#246).
- Controller preparation has its own deadline and retry budget. A review that expires before dispatch no longer spends a remote supervisor failure or marks the executor offline. Jobs waiting on a repository cache held by another attempt defer without spending either budget (#248).

### Upgrade notes

- Drain admitted work before upgrading. Use matching controller and SSH resident versions, keep the resident's existing private state and custody, and verify reconciliation before resuming its lanes. See the [rollout runbook](https://github.com/snowykr/parang/blob/v0.5.1/docs/rollout-runbook.md).

## [0.5.0] - 2026-12-08

### Added

- A single review queue can now run local and SSH workers concurrently. Configure per-worker priority and capacity with `parang env` or **Settings → Manage workers**. Offline workers retain their configuration and can rejoin without creating a second review. SSH workers can run on native Linux or Ubuntu under Windows OpenSSH/WSL2; only the controller publishes to GitHub (#233).

### Upgrade notes

- From v0.4.0 or v0.4.1 on schema 105, start the updater from the new source tree, allow it to drain, then explicitly confirm Local capacity. The previous global concurrency target is not silently converted into active lanes. Do not use `--now` or roll back across this schema change. See the compute-environment cutover in the README.
- Before rotating an SSH executor's host key, drain its work and release retained checkouts. Recovery after an unexpected key change with outstanding custody is tracked in #241.

## [0.4.1] - 2026-12-07

### Changed

- The CI-failed comment says that the requested review waits because of the repository's Parang review settings: "Under this repository's Parang review settings, a pull request is reviewed only once its CI passes". It used to say "Parang reviews only a head whose CI passes", which is not true of a repository that does not require passed CI. The comment is posted only for a repository that does (#232).
- The CI-failed and merge-conflict comments end with `Reported by parang.` alone. The sentence "This comment is edited when the state changes." is gone: an edit shows itself, with the earlier entry struck through. After the upgrade, every comment Parang still tracks is rewritten with the new text and footer in the first passes, three comment writes a pass shared with new comments, because its stored body no longer matches what Parang renders. A comment it no longer tracks keeps its old text (#232).

### Fixed

- The **CONFLICTING** tag no longer drops out after a read that says nothing about the conflict. Such reads are:
  - GitHub answering `UNKNOWN` while it computes the mergeability, as after a commit to the base branch;
  - a failed or rate-limited read;
  - a read that reaches the pass more than 120 s after GitHub answered it;
  - a change to the pull request's description during the read.

  Such a read now leaves a conflict an earlier read found against the same base on the card until that conflict's lifetime ends, four poll intervals from its read. Only a read that finds the conflict again extends it, and the read still takes its turn in the polling order.

  The tag still ends at once on a read that reports the pull request mergeable, a new head or base (also one that appears during the read), a closed or draft pull request, and every change of the request or the review policy. A conflict found against another base than the one the read sees ends too.

  The rules for PR notices do not change. A conflict comment still needs a read in the same pass that found the conflict with no check on the head, and a later read that says nothing about the conflict still withdraws that, as when it cleared the tag. A kept conflict whose lifetime ends is read again ahead of heads read more recently, where a cleared one waited behind them. With more waiting heads than a pass reads, a conflict comment's Fixed edit can therefore land in another pass, or not at all if the pull request is mergeable only between reads, and the writes that follow can differ (#231).

## [0.4.0] - 2026-12-07

### Added

- Tell the author on the pull request itself when its requested review waits because CI failed. Parang posts one issue comment from the account it already uses, naming the head, the observation time and the failing checks, and edits that comment as the state changes: a new failing head or a different failing set strikes the earlier entries through and adds one (the last 5 are kept), and a **Fixed** entry is added once CI passes on the current head and a review exists for it, saying whether that review is queued, running or done (and nothing about it when it failed or was cancelled). Other endings (closed, merged, draft, request removed, Stop, automatic reviews or the switch off) stop tracking without editing, because every entry was true when it was written; a comment deleted on GitHub is not posted again for the same head. A comment is posted only for an `assignment` or `auto_self` request in a repository that requires passed CI, with settled `FAILED` CI and at least one failing check name; check names are escaped inside `<code>`, capped at 100 characters and at 20 names. Each repository has a **PR notices** switch, default ON, in Settings and as `parang repo update <id> --pr-notices true|false`; it is kept out of review identity. An idle or unchanged pass calls no GitHub API, a pass makes at most 3 comment writes, and a rate-limited write waits for the next pass without pausing discovery. Comments are written, edited and ended only in a pass that read and stored the repository's review requests: in a pass that did not, and for a pull request whose listing and read disagreed in that pass, nothing is written and no tracking ends, so a comment, a **Fixed** entry or an ending waits for a pass that reads the repository, and a pull request closed meanwhile can keep its comment as it was (#224). After the upgrade, every pull request then waiting on failed CI gets a comment once its CI is next read, normally in the first pass after the daemon starts (three comments per pass), because snapshots from before the upgrade carry no check names; this includes pull requests in other people's repositories. Schema 103 stores the failing check names with each CI snapshot, the switch, and the notice rows (#216).
- Tell the author on the pull request itself when its requested review waits because the pull request has a merge conflict: GitHub runs no pull request workflows while it does, so the CI the review needs cannot start. This is a second kind of comment in the same machinery and under the same **PR notices** switch as the CI-failed one, naming the head, the base and the observation time. It is posted only when the dashboard's **CONFLICTING** tag holds for an `assignment` or `auto_self` request in a repository that requires passed CI, and a read made in the same daemon pass found the conflict, also read the head's checks and found none at all; a head that carries any check, whatever its state, gets none (so neither does a repository whose heads always carry one, from a workflow that runs on push for example), a failed one gets the CI-failed comment only, and neither does a head whose workflows wait for approval or a pull request whose card is a review already queued. While a review asked for by hand is queued or running for the head, no comment of either kind is posted. A new conflicting head or a new base strikes the earlier entry through and adds one; the same head and base make no GitHub call. A **Fixed** entry is added when GitHub explicitly reports the head mergeable, or when CI passed and a review exists for the head, and it says which. The tag merely disappearing (GitHub still computing, a failed read, expiry) never resolves the comment, and a comment deleted on GitHub is not posted again for the head and base of its last entry. A pull request can carry both comments, and the 3 comment writes per pass are shared between the two kinds. After the upgrade, the daemon reads every waiting head's checks when it starts, and every pull request then waiting on a conflict with no check on its head gets a comment: 3 comments a pass, shared with the CI-failed kind, and the passes that follow read the heads still waiting for theirs; this includes pull requests in other people's repositories. Schema 105 adds two flags to the mergeability display row: one records an explicit mergeable read, the other that the read which found the conflict found no check on the head (#216).
- Each dashboard status column shows its first five cards in the current sort order by default and ends with a muted `+N more` line when it holds more; column counts and the metrics still count every card. A **Top 5 / All cards** button directly left of the sort button switches the whole board. Like the sort choice it is kept in memory only: it survives refreshes and tab changes, redraws from the last status without a request, and starts folded after a reload. **In progress** folds too, so the **Stop** button of a sixth or later running review needs **All cards** (#217).
- The dashboard shows the running version in a footer on every tab, as `parang --version` prints it: `parang 0.4.0 (abc1234)`, with `(unknown)` when the revision cannot be told. The daemon reads it once at start and the dashboard's `/dashboard/api/status` carries it, so every status refresh rewrites the footer: a page left open across `parang update` or a rollback shows what is actually running, and a response without it (a daemon from before this change) clears it. `parang status --json` keeps its shape (#218).

### Fixed

- A push to a pull request, or a change of the base commit GitHub reports for it, that lands between a poll pass's listing of open pull requests and its read of that one no longer takes the pull request's review request away for a pass. The request came back with the next pass, which cost a review one pass; with the PR notices of this release it would also have ended the tracking of the pull request's comment. Such a request now stays as it is until a pass has read the pull request in one state (#224).
- The **CONFLICTING** tag no longer drops out and comes back while the pull request still conflicts. A conflict the daemon has read now stays on the card for four of its poll intervals from that read (8 minutes at the default 120 s) instead of 120 s, which at the default interval ended at about the moment of the next read. A read that finds no conflict or a new head still removes the tag at once (a new base too, when a review is already queued for the old one), and a read is still committed only while it is less than 120 s old. The daemon stamps the expiry on the display row, so `parang status` in its own process shows the same card. Recording an unchanged completed-review observation, which every completed-review refresh does, no longer invalidates the display row. Schema 104 adds the expiry column and replaces the two completed-review display triggers (#220).
- The **CONFLICTING** tag now also appears on a queued review whose CI passed. The daemon's passes read the conflict of such a head and did not store it, so the card never showed it; it is tagged from the pass after the one that queued the review (#222).

## [0.3.3] - 2026-12-06

### Added

- Tag a requested PR **CI APPROVAL WAITING** in **Queued** when GitHub holds its workflows for maintainer approval and no check has completed; the tag also replaces **CI in progress** when another check is still pending. The existing PR/CI GraphQL read supplies the check suites; the tag is display-only, styled like **REVIEW REQUESTED**, and CI admission is unchanged. Schema 102 stores the flag on CI snapshots (#200).

### Changed

- Open-PR discovery reads fewer GitHub resources for self-authored PRs. It no longer reads CI: it never used the result, and the CI refresh that follows reads CI for every request it returns. It also skips a self-authored PR whose listed head this account has already reviewed, when the PR has no queued or running review and no open review request. A self PR it does read now costs two GraphQL PR reads instead of four GraphQL reads plus up to ten REST check-run reads. The before/after head, base, state, draft and description checks are unchanged (#198).
- Stop re-reading a failed head that has not changed. A completed failed check run whose diagnostics were read in full without a `needs-human` marker is remembered in memory (bounded; keyed by run ID and completion time; a `needs-human` result is never remembered) and is not read again by routine polling, and a failed head with nothing running that its last read found unchanged leaves the CI window for 5 poll intervals instead of being read every interval (a requested head is still read on every 4th, full, discovery pass). A re-run is seen within 6 intervals (12 minutes at the default 120 s), at once from a check webhook. A fresh read replaces what was remembered of the runs it reads. **Refresh**, webhooks, review requests, retries and the authority and claim reads before a review starts always read fresh, and a remembered result can only keep a failure gating, never admit a review. In a test shaped like production (two failed heads with three annotated failed runs each, one approval-held head) check-run REST went from 12 reads per poll (~360/h) to 12 once, and PR/CI GraphQL reads from 324 to 188 per 24 polls (#198).

### Fixed

- Review checkouts that no automatic cleanup may reclaim no longer stay on disk forever with an error every hour. These are checkouts kept `PRESERVED` after a refused or ambiguous reclaim, left `QUARANTINED` by a failed checkout whose review no longer runs, or recorded before execution-drain receipts existed. `parang worktree list` shows them, and `parang worktree release <checkout-name>` removes one after inspection, only when its review claim no longer runs and its custody marker matches. A failed checkout is listed without a restart and named once at warning level; it has no exact marker, so release refuses and keeps the tree: remove it by hand and release again to settle the record. The hourly cleanup passes these checkouts and the shared `.gjc` and `.review-diagnostics` directories silently, instead of logging `production review worker failed` for each on every pass. A checkout is named once, at warning level, when it becomes `PRESERVED`, and again at each worker start until released. Nothing is removed automatically. Run both commands as the account that runs the review worker: any other account, and a relative `PARANG_DATABASE_PATH` or `PARANG_WORKSPACE_ROOT`, is refused as a usage error before anything changes (#206).

## [0.3.2] - 2026-12-05

### Changed

- Review checkouts reuse a per-repository object cache: only missing objects are fetched from GitHub and the cached objects are hard-linked into the checkout, instead of downloading the full history for every review. For a ~290 MB repository a warm fetch of a new head measured 1–3 s instead of ~28 s; a broken cache is removed and rebuilt, any cache failure (including cached objects that fail the checkout) falls back to the direct fetch, and a cache unused for 14 days is evicted by the stale-workspace cleanup (#192).

### Fixed

- Exit the review process as soon as its result is handed off and its session is disposed. An uncancelled SDK await timer could otherwise keep the process, and its worker slot, alive for up to the coordinator's last await timeout (#147).
- Stop completed-review discovery from appending an identical `completed_review_snapshots` row for every pull request on every pass: a run of identical observations now keeps only its first and last row, and schema 101 compacts the existing history. A production copy went from about 265k to 16k rows with every dashboard and admission reader returning the same result (#196).

## [0.3.1] - 2026-12-04

### Fixed

- Keep **CONFLICTING** PR cards status-only like CI failed cards: remove the explanatory sentence and secondary CI-status text while preserving the status tag, actions and backend CI behavior (#188).

## [0.3.0] - 2026-12-04

### Added

- Known forbidden direct `.gjc` entries now produce public **BLOCKED** before SDK analysis, with an immutable per-run receipt and no analysis or verdict. An optional host-authored, exact-commit native `COMMENT` notice ends with `Reported by parang`; it is not approval or normal review coverage, and delivery detail never changes BLOCKED (#179).
- Fresh exact-head/base conflict evidence can show a waiting PR as one **Queued / CONFLICTING** card without changing CI status, admission, execution gates or the job's `QUEUED` state. The fixed 120-second freshness ceiling is not a polling-revisit guarantee; unknown, failed, stale or invalidated observations clear the indication (#183).

### Upgrade notes

- Schemas 98–100 add immutable checkout-block receipts, purpose-specific notice delivery and display-only mergeability cursor/tombstone evidence. Coordinate both roles through the existing drain, backup, migration and health-check procedure; rollback requires a matched runtime and database backup, never an older binary against an unproven upgraded schema.
- Normal review footers remain `Reviewed with parang`; historical sealed notice and review bodies stay byte-for-byte unchanged.

## [0.2.10] - 2026-12-03

### Changed

- Newly rendered GitHub reviews end with `Reviewed with parang`, without an account name or mention. Authenticated publication checks and byte-for-byte replay of previously sealed bodies remain unchanged.

## [0.2.9] - 2026-12-02

### Added

- Newly rendered GitHub reviews end with `parang @<publisher-login>`, using the authenticated publishing account rather than the PR author or requester. The signature is part of the bounded, hashed publication body for formal reviews and native COMMENT reviews; sealed retry and reconciliation payloads remain unchanged (#173).

### Fixed

- Explicit manual Retry no longer requires its CI observation to be persisted when a concurrent refresh advances the snapshot cursor. Stale CI observations are discarded while existing retry authority, stop, live-work and publication guards remain enforced (#170).
- Single-line review citations display one line number instead of a duplicated range, preserving head/base revisions, paths, multi-line ranges and structured evidence (#148).

## [0.2.8] - 2026-12-02

### Fixed

- CI admission now uses the PR status-check rollup scope shown by default `gh pr checks`, including legacy status contexts, instead of all check runs attached to the commit. Both CI modes retain exact-head/base validation, preserve every returned context without inferring supersession from names, metadata, timestamps or numeric IDs, and version CI selection in durable review identity so old PASS snapshots cannot authorize new-policy automatic work. Automatic required-CI claims and publication reject unbound migrated policy identities; newer unbound observations cannot resurrect older PASS evidence and remain refreshable. Manual and CI-disabled exceptions, valid same-head analysis, and publication custody are preserved. Legacy status duplicates retain all failure evidence. The default enriches selected failed checks with bounded REST diagnostics; optional diagnostic errors preserve the observed failure and final ref checks, rather than leaving an obsolete PASS claimable. Unresolved refreshes conditionally block queued automatic CI-required work with awaiting-observation evidence, without bypassing rate limits, overwriting newer proof, or claiming upstream CI is running. Successful refreshes atomically compare their pre-read PR snapshot cursor before CI persistence or CI-dependent admission, so buffered PASS cannot overwrite intervening evidence or a failure fence. API metrics label logical check observations and refresh batches rather than misclassifying default rollups as REST requests. Unselected workflow failures no longer keep an otherwise green PR blocked (#166).

- Isolate deadline-sensitive real-SDK test cohorts on constrained runners without changing production concurrency, SDK versions, deadlines or behavioral assertions (#168, #169).

### Upgrade notes

- Both CI modes require GraphQL PR status-check rollup access, including on GitHub Enterprise Server. Unsupported queries fail without falling back to commit-wide REST evidence.
- The `pr-rollup-v3` observation contract invalidates older automatic CI authority. Queued automatic work requiring CI may wait for fresh bound evidence after startup. No database schema migration or dependency update is introduced.
- Explicit manual requests remain CI-exempt, including concurrent double-click deduplication; stale CI is discarded without restoring automatic authority.

### Known limitations

- An explicit manual retry can be refused as stale if a same-PR CI snapshot advances during its read, even when the contents are unchanged. Retry after the concurrent refresh; the bounded, non-blocking correction is tracked in #170. This release does not claim to fix it.

## [0.2.7] - 2026-11-30

### Fixed

- The existing Settings Refresh button manually synchronizes GitHub state, including completed-review discovery, before reloading the dashboard. Passive refresh remains read-only; existing UI text and layout are unchanged (#162).

## [0.2.6] - 2026-11-29

Self-authored PRs can now follow automatic review. New repository registrations
start with Auto self-review ON, and the introductory migration enables existing
registrations; later upgrades preserve saved OFF. Migration queues nothing, but
the next discovery can admit eligible existing PRs. COMMENT publication no longer
requires a separate permission, and the retired permission inputs are rejected.
Update from 0.2.5 with `parang update` for a coordinated user-unit upgrade. For a
direct-checkout upgrade, drain and stop both roles before changing code, start
control for migration, then the matching worker, and restore concurrency last.

### Added

- Database-owned **Auto self-review** Settings switch and `repo update --auto-self-review true|false`. Authenticated authored OPEN, non-draft PRs can follow the existing automatic CI and commit-bound COMMENT review path without an assignment. New registrations default ON, and the initial scheduling-switch migration enables all existing repository rows; later upgrades preserve saved OFF. Migration schedules nothing, but the first successful discovery can queue eligible existing PRs. OFF stops only new automatic self admissions; admitted queued/running/retrying work continues, including recovery under a changed canonical policy identity, and relisting preserves saved OFF. Manual self-review remains available while OFF.
- Durable `auto_self` authority and stable principal/host/exact-head identity, with positively verified COMMENT history checked at admission and the native publication fence to prevent automatic same-head repeats across restart, toggle and metadata changes. Manual and genuinely requested re-reviews remain available; unresolved POSTs retain read-only reconciliation barriers.

### Changed

- Self-authored reviews always publish as commit-bound native GitHub COMMENT reviews, without a separate permission. Removed the Self-review COMMENT setting, configuration/API property and CLI flag. Schema 97 drops only the obsolete database column, preserving saved Auto self-review preferences, admitted work and durable publication evidence; authenticated principal/host, authority, exact-head CI and publication fences remain enforced. Historical cancellations caused by the removed permission remain in review history; the CLI omits their retired completion code and execution history uses generic cancellation wording. Generic manual-job eligibility can still provide an Inactive/Retry card.
- The Settings repository table no longer shows Queued/Pending CI counters; Overview queue metrics, repository reconciliation/error status and review scheduling are unchanged (#152).
- Direct-checkout upgrades must drain and stop both roles before changing code or opening the shared database with a new build, then start control for migration, start the matching worker and restore concurrency last. Independent restarts apply only to the same build; the user-unit updater already coordinates the upgrade (#155).

### Fixed

- Authenticated PR description changes retire superseded queued auto-self reviews and their deferred pre-POST payloads through webhook, polling and restart discovery, even when Auto self-review is OFF or replacement CI is not ready. This does not admit replacement work while OFF or cancel unchanged admitted work; running reviews and unresolved POST ownership fences remain protected.
- Embedded `update` help now documents launcher installation/refresh by update and rollback, the launcher path override and unrelated-file preservation. README, CLI and rollout guidance now also distinguish the launcher's `PARANG_ENV_FILE` selection from the update command's `--env-file`: a custom update file does not configure or persist the launcher's selection. Custom deployments must also configure the matching `EnvironmentFile` in both installed user units and reload systemd before update or rollback (#150, #151, #156).

## [0.2.5] - 2026-11-28

`parang` now works on the host without a token: control commands run against the
deployment database, and `parang update` installs a `~/.local/bin/parang` launcher
that always runs the deployed version. The critic gate no longer discards a run for
a post-cohort follow-up task or for a critic whose submission stands. The review
prompt changed, so queued reviews are queued again under the new policy on update.
Update from 0.2.4 with `parang update`.

### Added

- `parang update` and `parang update --rollback` now install `~/.local/bin/parang` (next to the stager; `PARANG_UPDATE_LAUNCHER` for another path), so the host has a `parang` command. It is a small POSIX `sh` launcher that reads `PARANG_SOURCE_ROOT` and `PARANG_BUN_SOURCE` from the units' environment file (`PARANG_ENV_FILE`, default `~/.config/parang/parang.env`) at every run and runs that tree's CLI, so it always runs the deployed version and follows each update and rollback without being rewritten. Every update and rollback rewrites it, whatever its outcome, and so does an `update` that finds nothing newer, so the first update run by this version's CLI installs it (an update to 0.2.5 started from 0.2.4 does not: run `update` once more from the new tree, which finds nothing newer). A file at that path that is not the launcher (no `# parang-launcher-v1` line), or a link, is left alone and reported in the update's output and `--status`. Until now nothing installed a `parang` that matches `parang update`: the 0.1.0 installer never overwrites and copies one fixed version.

### Changed

- The CLI's control commands (`parang status`, `review request|status|list|show|cancel|retry|priority`, `repo list|show|add|update|remove`, `runtime concurrency get|set`) now work on the deployment host with no setup. Without `--endpoint` or `PARANG_CONTROL_URL` in the shell, `parang` reads the units' environment file (`PARANG_ENV_FILE`, default `~/.config/parang/parang.env`; shell variables override it) and runs each command in its own process against `PARANG_DATABASE_PATH`, through the operations the daemon serves to the dashboard, with no control token, TLS or connection to the daemon. Until now every such command needed the daemon's `/control/v1` over authenticated HTTPS with a bearer token, even on loopback, so none of them worked on a host that serves the dashboard over plain HTTP without a control token. A change is a durable row that the daemon and the review worker read as they read the dashboard's: a new concurrency target, priority or queued review reaches the worker within its one-second poll, and cancelling a running review revokes its claim so that the worker's ten-second heartbeat aborts the run. The CLI opens the database with the daemon's busy timeout and transactions and never creates or migrates it; a database of another schema version is refused with `UNAVAILABLE`. The remote mode is otherwise unchanged, but it must now be asked for: with `--endpoint` or `PARANG_CONTROL_URL` set in the shell. A CLI that set only `PARANG_CONTROL_TOKEN` and relied on the default `https://localhost:8787` now runs locally instead.

### Fixed

- A review no longer fails when the coordinator starts a followup or countercheck task after every axis has a completed critic and that task does not set `inheritContext: none`. The critic gate checked every task call for independent context, so such a call rejected the run (`task_context`); in production PR #7321 failed this way twice, 15 and 26 minutes in. Only the initial five-critic call and axis relaunches are axis evidence, so only they still need agent `critic` and `inheritContext: none` (`task_request`, `task_context`). A later task call is left to the SDK: its spawn allowlist admits only critics, the review session refuses forked context itself, and no later critic counts toward an axis.
- A critic that ends failed although its last yield is a successful submission with data now completes its axis instead of needing a relaunch. The SDK keeps that data as the critic's output and reports the task failed. A successful yield ends the critic in SDK 0.22.2, so a provider failure on a later request cannot cause this; the cases left in the SDK source are data that misses an output schema the coordinator set (the yield tool accepts it on its second attempt) and a parent abort that lands after the yield. The gate counted every such critic as `yield_rejected` and asked for a relaunch; in production PR #7048 failed after 15 of them and 10 relaunches. Such a critic is now counted as `submitted_then_failed` in `criticEvidence.criticFailures`, and diagnostics files written before the count existed still parse. A yield the SDK's placeholder check flags, a yielded abort, a null yield, and a setup, retry or output-publication failure still need a relaunch. The coordinator may still relaunch such an axis, and the new critic then counts. The coordinator prompt now says that such a task counts for its axis.

## [0.2.4] - 2026-11-28

A queued manual review now runs after a deploy that changes the review policy, even
when four or more requested reviews wait ahead of it. Update from 0.2.3 with `parang update`.

### Fixed

- After a deploy with another review policy, a queued manual review of a repository that is not listed (a pull request reviewed without registering its repository) or that has automatic reviews off runs again by its priority within one CI pass. The deploy queues each queued or running review again under the new review identity, and a review is claimed only once CI of its head has been read under that identity. That read came only from the pending-CI pass, which reads four heads per pass and puts requested heads first: a manual review has no review request, so while four or more requested heads were waiting it was never read. In production, a critical manual review of an unregistered repository stayed queued for more than ten minutes while lower-priority reviews ran, on the 0.2.2 and 0.2.3 deploys, until it was stopped and retried from the dashboard. Each CI pass now first reads, up to 25, the queued heads that have no CI observation under the current review identity, highest priority first; the same holds after a repository setting change queues reviews again. Only heads with queued work are read: a repository that is not listed or is switched off still gets no review-request discovery (#137).

## [0.2.3] - 2026-11-28

The first review on 0.2.2 ran into its one-hour deadline: one critic's model response
was held back by the openai-codex provider for about 38 minutes and then delivered in
a burst that blocked the review process. The host now cancels a critic that stalls or
runs too long and recovers the axis or moves on. Update from 0.2.2 with `parang update`.

### Added

- `parang review priority <job-id|url> <level>` changes a queued review's priority from the CLI, as the dashboard's priority menu does: `critical`, `high`, `normal` or `low` (100, 50, 0, -50, in any case) or an integer from -100 to 100. A pull-request URL names that pull request's queued review, in a listed repository or one reviewed only manually. It returns `{status: updated, jobId, priority}`, and fails with `NOT_FOUND` when nothing is queued and `CONFLICT` when the review is running or finished (control operation `review.priority`) (#133).

### Changed

- Critics are asked for a compact `yield` submission: about 20 KB of JSON at most, at most 12 findings, each cited by path, line range and a short exact quote rather than pasted code or long prose. The coordinator prompt asks every critic for the same. The investigation itself is not bounded, only what is submitted (#134).

### Fixed

- A critic that runs too long no longer holds the whole review until its one-hour deadline. With the openai-codex provider, a critic's response that holds only reasoning and an unfinished tool call shows no activity at all: the SDK buffers it for a possible stream replay. When a large `yield` completes, the buffered events arrive at once and are processed without yielding, so nothing else in the review process runs until they are done. In production, one countercheck critic's 38-minute response was followed by such a burst that kept the review process at full CPU until the deadline. The review process now cancels a critic (the SDK's `cancelSubagent`) that has shown no activity for 10 minutes, checked every 15 seconds, or that has run for more than 30 minutes, checked by the same timer and on every subagent event, which is the only code that runs during a burst (`REVIEW_CRITIC_STALL_MS`, `REVIEW_CRITIC_RUNTIME_MS`). A cancelled critic of one of the five axes is relaunched the way a failed one is (gate cause `interrupted`, steering `critic_replacement`). For a followup or countercheck, the coordinator's pending `subagent await` returns, and the prompt tells it not to wait: relaunch the critic once with a narrower assignment, or proceed and name the open question in limitations. The SDK's own per-subagent limit (`task.maxRuntimeMs`, which the mounted provider view drops) is now set in the review process to 31 minutes as a backstop. The retained diagnostics count cancellations by reason as `criticWatchdog` (`stall`, `runtime`); files written by 0.2.2 still parse (#134).
- A queued review that waits to run again after a deadline overrun, a failed analysis or an unavailable GitHub read is now tagged `RETRYING` ("Runs again after its retry time.") instead of `RATE LIMITED` ("Retry deferred by the controller."). Only a deferral that waits out a GitHub rate limit (`github_rate_limited`, or `github_identity_unavailable` after a rate-limited startup) keeps `RATE LIMITED` (#134).
- The dashboard's Reviews tab names each pull request by its repository's
  `owner/name`, as the Overview cards do, instead of the internal repository id
  (`github-<sha256>` for a manually reviewed repository, the 0.1.0 slug for a
  registered one). This holds for running, completed, failed, and cancelled
  attempts, including those of a removed repository or of one reviewed without
  being registered. The stop and dismiss dialogs name the repository the same way (#132).

## [0.2.2] - 2026-11-28

A review now recovers from the ways a nondeterministic run can go wrong instead of
failing at the first deviation, which is how both first reviews on 0.2.1 ended: one on
a quote whose cited end line was off by one, one on a critic that ended failed. The
host still posts nothing that is not bound to the admitted commits, quotes source the
commits do not hold, or lacks one completed critic per axis. Update from 0.2.1 with
`parang update`; from 0.1.0 follow 0.2.0's steps with `v0.2.2`.

### Changed

- A critic that completes without a successful `yield` submission (prose only) no longer fails the review with `child_yield`: like a failed critic, its axis is left for a relaunch and counted as `no_submission`. So is a critic the SDK could not start in an otherwise scheduled batch (`not_scheduled`) (#128).
- A critic that fails, is aborted or pauses no longer fails the review. Its axis stays pending, and the coordinator relaunches only the failed axes with a fresh critic (task ID the axis ID, `inheritContext: none`, original context only), at most twice per axis. A relaunch that names an axis whose critic did not fail, or a third relaunch of an axis, is rejected; a review accepts once every axis has one successfully yielded and completed critic (#128).
- A review whose analysis fails before anything is posted now runs again by itself instead of failing as `runtime_failure`: when the review process exits non-zero or overruns its output budget, or its result is malformed, cites source the admitted commits do not hold or cannot be rendered, the review is queued again (`review_analysis_failed`) and the next run, a minute later, gets a new checkout and five new critics. It shares three runs per evidence epoch with a deadline overrun and then fails visibly with Retry offered, which runs it at once with three new runs. A failed fetch of the pull request's commits is deferred like a failed GitHub read (`github_unavailable`). A refusal before the review process starts (checkout customization, sandbox or provider configuration) still fails at once, and an uncertain POST is still never replayed (#127).
- A review process that refuses its own configuration (no provider state directory, a preset the SDK cannot activate, an incomplete credential envelope, auth broker snapshot or diagnostic handoff, malformed argv or stdin) exits 78 (`EX_CONFIG`) and the worker fails the review at once (`GjcReviewSessionConfigError`) instead of running it again: a new run would refuse it the same way (#128).
- A rejected review result now names the failed rule as a fixed code and where it failed, such as `evidence_range` at `findings[2].evidence.endLine`, without model text (`ReviewResultError`, `checkNativeReviewAnalysis`); the retained diagnostics record them as `resultRejectionRule` and `resultRejectionPath` (#126).

### Fixed

- A review process killed with SIGTERM no longer exits 0 with no result and an execution outcome of `running`: the SDK's LSP module answered the signal (and SIGINT) with `process.exit(0)`. The exit status is now left to the SDK's postmortem handler (143 for SIGTERM), and the retained diagnostics record `aborted`. The worker therefore runs a review killed this way again, unless the worker itself stopped it (#128).
- A finding whose quote its cited lines miss by a miscounted line no longer fails the whole review with `quote_mismatch`: when the cited range does not hold the quote but the file at that revision does, the finding is published with the line range that holds it (the occurrence nearest the cited start line, at most 101 lines). A quote the file does not hold is still rejected with the same rule and digest-only diagnostics (#125).
- A review whose final result deviates from its schema only where the intended meaning is unambiguous is no longer discarded as a `runtime_failure`: the host reads the one JSON object in fenced (```` ```json ````) or prose-wrapped text, ignores keys the schema does not name, requests changes overall and on each axis a blocking finding names even where the result approves, derives a verdict the result leaves out, cuts an over-long summary, finding explanation, axis coverage, verification or limitation entry to its bound with an ellipsis, collapses duplicate finding axes and drops a leading `./` from an evidence path. A result bound to other commits, a verdict other than `APPROVED` where no blocking finding requests changes (it may have left out a `blocking: true`, so it is never published as an approval), a list over its bound (such as more than 30 findings), or any other deviation is still rejected (#126).

### Added

- A review run the host would reject is steered in the same GJC session instead of discarded: when the coordinator ends its turn, the review process sends it a follow-up message (at most three per run) to launch or relaunch critics, await unfinished critic work, return one JSON object, fix the rule and field the host result check names, or correct a finding whose quote its file does not hold at the cited revision (checked with the host's git evidence helper inside the review sandbox). A repair that changes the finding count, the findings' severities, blocking flags or axes, or the verdict of the first valid result is asked once to restore them and otherwise fails the run; before any result is valid, a repair may not drop a blocking flag (a P0 or P1 counts unless it says exactly `blocking: false`) or turn a non-approval with a P0 or P1 finding into an approval, read across every JSON object the text holds. Every critic reads the same compact context (`local://subagents/context.md`), rendered only from the conversation through the host's prompt, never the coordinator's text or the steering messages. The host's checks are unchanged and repeated on the handed-off text. The retained diagnostics record `steering` (`turns`, `byReason`, `unresolved`) as fixed codes and counts; files written before the field existed still parse (#128).
- The retained review diagnostics count critic failures by a fixed cause code read from the SDK's final progress (`criticEvidence.criticFailures`: `total`, `replacements`, `byCause` such as `yield_aborted`, `retry_exhausted`, `yield_rejected` or `no_yield`, and `byFailureClass` for provider retry exhaustion). No error text, yield data or assignment is kept, and files written before the field existed still parse (#128).

## [0.2.1] - 2026-11-27

Upgrade from 0.1.0 straight to 0.2.1, not to 0.2.0. 0.2.0 fails a review whose
first `task` call the SDK refuses, which happened on the first production
review. The steps are those of 0.2.0 below, with `v0.2.1` in place of `v0.2.0`
(`docs/rollout-runbook.md`, "Updating" > "First upgrade from 0.1.0").

### Changed

- The dashboard no longer shows the note "Saved in the database; config.toml is not used for these settings." (#118).

### Fixed

- A review no longer fails its critic evidence check when the SDK refuses the first `task` call without starting any critic and the coordinator retries it corrected, and the retained diagnostics now name the rule that rejected a review and why the SDK refused an initial `task` call (`lastRefusal`, a fixed code such as `spawn_gate`) (#119, #121).
- Cards of merged or closed pull requests now leave the dashboard (a "merged without fix" card still shows) however long the review history is, because completed-review discovery reads pull requests with an Inactive card first and then the least recently observed ones, instead of always the newest (#120).
- A pull request merged or closed since its last review leaves the dashboard on the next discovery pass: discovery lists the open pull requests once per pass and reads first the candidates that are no longer open, newest first, before working through the backlog (#123).

## [0.2.0] - 2026-11-27

Upgrading from 0.1.0 (schema 82) is an action-required, forward-only migration
to schema 93. The installed 0.1.0 `parang` has no `update`. On the user units,
clone `v0.2.0` from GitHub into `~/.local/share/parang/sources/v0.2.0`, install its
dependencies there (`<PARANG_BUN_SOURCE> install --frozen-lockfile --ignore-scripts`)
and run `<PARANG_BUN_SOURCE> run src/cli/bin.ts update --to v0.2.0` in that tree,
where `<PARANG_BUN_SOURCE>` is the Bun the units use (default `~/.bun/bin/bun`).
See `docs/rollout-runbook.md`, "Updating" > "First upgrade from 0.1.0". The update
backs up the database and rolls back by itself. The system units, and the manual steps,
are in "Appendix: upgrading a schema-82 deployment by hand".

### Added

- `parang --version` (and `parang version`) prints the version and source revision (#107).
- A local release process: `bun scripts/release.ts prepare <X.Y.Z>` and `publish`, with this changelog (#107).
- `parang update` upgrades a user-unit deployment to the latest release (or `--to vX.Y.Z`) by itself: preflight with a migration dry run, then a detached runner that holds concurrency at 0, drains, stops both units, backs up the database, switches `PARANG_SOURCE_ROOT` to a new source tree, reinstalls the stager, starts both units and restores concurrency, rolling back automatically on failure. `--status`, `--cancel`, `--now`, `--dry-run`, `--check` and `--rollback` (which never posts a review twice). The release repository comes from the GitHub `origin` of the running tree or of the tree `update` runs from, or its `package.json`; a concurrency target set during the update's hold is saved and applied when it ends (#108).
- Retry for any failed or cancelled review: `parang review retry <id>`, and Retry on the card for manual reviews and for automatic ones while the request is open (#81).
- Manual review of any repository the account can read, from the dashboard, the CLI and chat; Remove takes a repository off the list and a toggle switches automatic reviews (#84, #102).
- Custom providers with `credential: store` work in the review sandbox (#99).
- `PARANG_REVIEW_DEADLINE_MINUTES` sets the review deadline (default 60) (#93).
- Check and pull request webhooks queue reviews directly (#101).
- An unresolved review POST can be settled by the operator after checking GitHub: Retry with confirmation on the card, or `review retry <id> --unresolved-post` (#100).
- Chat `status` and `cancel <job-id>` work on review jobs (#102); Slack accepts a pasted pull request link (`<url>` or `<url|label>`), and chat replies show the command's result.

### Changed

- Gajae Code 0.16.x to 0.22.2 for the control plane and the review worker (#68, #99, #114).
  For the `openai-codex` provider 0.22.1 fixes a pooled Codex WebSocket that
  reconnected with a delta input that dropped the turn's context, raises the
  default stream idle and first-event timeouts from 120 s/100 s to 900 s, and no
  longer sends the legacy `conversation_id` header. 0.22.2 stores each ChatGPT
  workspace of one Codex login as its own credential, in the organization fields
  `agent.db` already has; its auth schema is the one GJC 0.20 and 0.22.0 use.
- The README's review internals, dashboard details and CLI reference moved to
  `docs/architecture.md`, `docs/dashboard.md` and `docs/cli.md` (Korean
  alongside), and the README, runbook and example files were checked against
  the code; the example `[ingress.*]` tables and chat secrets are commented out,
  since a present table is live (#115).
- Repositories, their settings and concurrency live only in the database (dashboard, or `parang repo` with the control endpoint). `[[repositories]]`, `maxConcurrentReviews` and `[notifications]` in `config.toml` are warned about and ignored; notification targets come from `parang.env` (#89).
- The publication mode is chosen from the live exact-head state. An unrequested review is posted formally while the account's own undismissed CHANGES_REQUESTED still blocks the pull request, so an approve verdict clears the block (#76, #97).
- Reviewer authority, evidence-epoch and request-epoch handling reworked (#61, #62, #67, #68).
- Deadline runs and failed publication checks stop after three attempts on the same evidence and show Retry; a publication check waits a minute between attempts (#93, #100, #102).
- A worker shutdown requeues its running review; description edits and CI changes no longer stop a running review; Stop applies per head (#82, #83, #85).
- A change to a repository's review identity queues live reviews again instead of cancelling them (#90).
- A closed or merged pull request's failed or cancelled manual reviews leave the dashboard (#90).
- A manual request starts a review unless the same head and base are live, including a head already published, and every outcome is reported as it happened (#94).
- New review requests are discovered on every polling cadence, with one list call per repository (#96).
- A repository whose discovery fails no longer stops the others; its error shows on the dashboard (#101).
- The systemd units can run the review sandbox (#77).
- Retry checkouts are isolated per execution claim; the user-unit stager `parang-stage-runtime` changed and must be reinstalled (#23).

### Fixed

- Provider credentials stay out of the model-readable review sandbox (#75).
- Publication reads are bound to the review's abort signal (#69).
- One CI fingerprint, so a failed review is never re-run by itself when Required checks are set (#100).
- Notifications for failed reviews are sent, per target; before, they never fired (#102).
- Startup failures print and log their real cause, and the worker refuses an unknown `gjc.preset` at start (#102).
- Local commands print the real message of a configuration error (the setting, line or file at fault), and a failed control request says why (connection refused, TLS, DNS).
- An automatic review stopped because its pull request was closed (`pull_request_closed`) or became a draft (`pull_request_draft`, before `head_changed` or `request_not_active`) runs again once the pull request is reopened or ready on the same head with the request still open, on polling and webhooks and with Require passed CI on or off; before, it sometimes stayed cancelled.
- A review cancelled with `claim_cancelled`, `publication_authority_mismatch`, `pull_request_draft` or `pull_request_closed` stays in the stopped-jobs list with Retry.
- A worker shutdown during the review checkout's `git fetch` stops the fetch and requeues the review, instead of waiting for the fetch until the service is killed and the review fails as `runtime_recovery`.
- A failed git command of the review checkout reports its exit code and the end of git's error output, with the token and URL credentials removed, instead of only `git <command> failed`.
- Retry of a review a rollback cancelled as `published_before_rollback` is refused (`blocked_published_before_rollback`) and not offered on the card, so it cannot post a second review before discovery records the first; Queue review still reviews the head again.
- A transient GitHub error (a 502, a timeout) on the worker's pull request reads at admission or after the analysis defers the review under the bound of three (`github_unavailable`) instead of failing it, and a rate limit there waits out the gate uncounted; a failed analysis reports its own error rather than a GitHub read error after it.
- `bun audit` findings reduced from 37 to 2; the two left are in extract-zip, which has no fix and which the review cannot reach (#95, #99).

### Removed

- Deploy-time guards that cancelled, stopped or dropped ordinary work (#79).
- Unused code, including the native review-tree machinery and the stranded-custody gate (#86, #105).

## [0.1.0] - 2026-10-13

Initial deployment.
