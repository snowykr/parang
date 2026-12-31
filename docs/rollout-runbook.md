# Parang service rollout and recovery

## Dashboard display cache (schema 115)

The service account needs a writable directory beside the controller database. The hidden `.<SHA-256 of database path>.dashboard-heads` directory holds per-PR display epochs and confirmation revocation markers, not review or publication authority. Obsolete confirmation markers are pruned on subsequent fenced reads and revocations; projection checks the active confirmation through an independent read-only connection, reused for the lifetime of each database owner with a fresh autocommit query for each check, so an older WAL snapshot cannot revive revoked or pruned evidence. Cleanup is best-effort for the touched PR only and requires the database and directory to remain accessible. If the read-only connection fails to open, that owner withholds confirmations until it is restarted. Stop all database users before upgrading to this marker cleanup protocol. With **all database users stopped**, the entire cache for that database may be discarded. Do not remove individual markers or restore an old cache alongside a newer database. Missing epochs suppress failure and conflict badges until fresh authenticated reads confirm the current heads.

## Service setup

Create the dedicated `parang` account (not covered here), then install the unit
and environment file. The units run `/usr/bin/bun run src/cli/bin.ts` in
`/opt/parang` with `PARANG_CONFIG_PATH=/etc/parang/config.toml`, so before the
first start also put a checkout of the release at `/opt/parang`, run
`/usr/bin/bun install --frozen-lockfile --ignore-scripts` in it, and write
`/etc/parang/config.toml` (`root:parang`, mode `0640`): the minimal
`[providers.github]` file of the README, or `config/parang.example.toml` without
the chat tables you do not use (its `[ingress.*]` tables are live settings):

```sh
sudo install -d -m 0750 -o parang -g parang /etc/parang
sudo install -m 0640 -o root -g parang systemd/parang.env.example /etc/parang/parang.env
sudo install -m 0644 systemd/parang.service /etc/systemd/system/parang.service
sudo install -m 0644 systemd/parang-review-worker.service /etc/systemd/system/parang-review-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now parang
# Confirm that the control plane stays up (it migrates the database) before starting the worker:
sudo systemctl status parang
sudo systemctl enable --now parang-review-worker
sudo systemctl status parang-review-worker
```

Edit `/etc/parang/parang.env` before the first start: the example leaves the
dashboard off until both of its credentials are set, and `PARANG_HTTP_HOST`
keeps the listener on loopback for the HTTPS reverse proxy.

`/etc/parang/config.toml` holds process wiring only: `providers.github.apiUrl`,
`gjc.preset` and the chat ingress allowlists. Repositories, their settings and
compute environments are saved in the database; manage them on the dashboard, or
with `parang repo ...` and `parang env ...` on the host (with
`PARANG_ENV_FILE=/etc/parang/parang.env` on the system units; see "Ingress"). If the
file still has `[[repositories]]` or `maxConcurrentReviews`, the daemon logs a
warning and ignores them; the dashboard's repository list (or
`parang repo list --json`) shows what the database holds.
### Stop and requeue work on a disabled worker

SDK and version upgrades of residents are covered in [Upgrading from 0.5.8 to 0.5.9](#upgrading-from-058-to-059). A resident must advertise `operator-requeue-v1` even if its runtime and SDK versions match. Without it, the worker blocks the connection before reconciliation or new placement. Preserve the original resident's private state; verify a successful handshake and journal reconciliation, and actual readiness with `parang review-agent probe --readiness` against that same running 0.5.9 resident, before restoring capacity. The readiness probe never stops, restarts or replaces the resident.

Use HTTPS or localhost for Web Locks. Do not use this action to recover a crashed or disconnected worker. Reconnect the original worker and reconcile its journal first. While termination is being checked, no other review of that PR can start, even on a new commit. Lost termination evidence can block the PR indefinitely.

In dashboard **Overview → Manage workers**, disable the worker with its admission switch. This alone prevents new admissions; it neither stops nor requeues running work. For an explicit stop, choose **Stop and requeue reviews** on the disabled worker. The confirmation lists the snapshot of PRs, jobs and exact attempts and warns that progress will be lost. Confirm **Stop and requeue** only after checking the list; cancelling sends no requeue request. Later or unlisted attempts are not included. Reload changed settings before trying again; an empty target list does not open a confirmation.

Check the worker card's operation results per attempt. `checking` means recovery is still pending, not that it was requeued; `excluded` means it was not requeued, including when it became stale or a result or publication owns it; `requeued` means the job returned to the queue. The operation and its recovery are durable, but an attempt can remain checking while required termination and result evidence is unavailable. A lost claim or connection alone is not evidence of physical exit. Do not assume immediate reassignment, execution or publication after requeue: normal scheduling and safeguards still apply. This explicit worker-wide operation is not the ordinary individual-review **Retry**, which requests a fresh attempt at the PR's current head and refuses queued or running reviews.

### Notifications

Notification targets come from `parang.env` (`PARANG_DISCORD_WEBHOOK_URL`,
`PARANG_SLACK_WEBHOOK_URL`, `PARANG_TELEGRAM_BOT_TOKEN` with
`PARANG_TELEGRAM_CHAT_ID`); a `[notifications]` table in the file is ignored with
a warning. When a review ends FAILED (a failed run, a deferral that reaches its
bound of three, exhausted publication retries, lease recovery after a worker
crash (`runtime_recovery`), or a review POST proven absent), one `review.failed`
message, `Review failed: <PR URL> (job <id>, <code>)`, is enqueued, only if one of
these targets is set in the environment of the process that failed it; the daemon
delivers it to each configured target independently and logs each failed
delivery with its cause. A review whose POST is unresolved is not notified, since
it may yet turn out published: lease recovery fails it as
`publication_reconciliation` and the worker that lost the POST response cancels
it as `publication_ambiguous`, and neither sends a message. If reconciliation
then proves the POST absent, that `publication_absent` failure is notified once.
Cancelled reviews are not notified. Omit `[gjc]` for the
service default preset (`review-luna`), which must then be a profile of the GJC
directory as well. An explicit `gjc.preset`
must name a valid profile in the service-owned GJC state directory. The review
worker checks the preset of its startup configuration against the model profiles
of `PARANG_GJC_AGENT_DIR` and refuses to start, naming the profiles it found, when
the preset is not one of them. `parang config validate <path>` runs the same check
when `PARANG_GJC_AGENT_DIR` is set and otherwise reports it as skipped.

The review worker rereads its original configuration file at the start of each review
execution and captures `gjc.preset` for that run. Changing it requires no restart:
queued reviews use the new value when they execute, while running reviews retain
their captured value. Replace the file atomically to avoid partial reads.
Unreadable or invalid configuration fails the execution before worktree creation
or GJC launch; it does not fall back to the startup preset. GJC rejects unavailable
profile names. Preset-only changes neither invalidate admission identities nor
reopen completed reviews. Repository, CI, prompt, and protocol policy checks remain
in force. Other daemon configuration is not hot-reloaded.

Deploying the hot-reload implementation itself still requires one restart.
Its admission identity no longer includes the execution preset; startup applies
the new policy identity through normal repository reconciliation, not by accepting
old policy digests.

### Separate process ownership

`daemon` is the control plane: dashboard/HTTP, ingress, PR/request/CI/completed
review observation, durable admission and notification delivery. `review-worker`
alone claims queued jobs, runs GJC, renews exact claims and cleans its workspaces.
Both use the same SQLite database and configuration, but have independent
process lifetimes and service cgroups. Neither service depends on the other
through `PartOf` or `BindsTo`.

Stopping only the worker leaves the web UI and GitHub monitoring running. New
requests remain queued, so independent manual review outside Parang is possible
while the worker is down; the control plane still observes formal review results.
Starting the worker claims eligible queued work again. Stopping the worker aborts
its current GJC processes and does not create operator-stop records or
automatically retry failed executions. Existing explicit Stop/Retry state is
preserved. Restarting the control plane must not revoke healthy worker leases.
Durable dashboard cancellations reach worker children on the next claim heartbeat
(10 seconds by default), rather than through an in-process callback.

### Native review execution budget

Each native review receives its own host execution deadline: 60 minutes by
default, or the whole number of minutes in `PARANG_REVIEW_DEADLINE_MINUTES` in the
worker's environment. The worker refuses to start when that value is 0, not an
integer, or above 35791 (the longest timer the platform accepts); restart the
worker after changing it. The failure detail names the configured minutes. This
is a safety ceiling, not an investigation target: finish when the review has
sufficient evidence. It is the soft deadline, not a hard total cap, because one
bounded extension may follow. The timer starts after controller worktree
preparation and before native analysis; workspace preparation and final
cleanup/drain do not share an aggregate worker budget. Concurrent and subsequent
reviews each get their own timer. The worker scheduler and Linux command
supervisor impose no additional aggregate execution deadline.

At the soft deadline the controller enters a bounded 15-second decision before
cancelling. It checks the exact admitted execution: Local through the host
progress checker, SSH through a nonce-bound `status_request` sent to the owning
resident, which keeps a pre-authorized bounded hold for the check. Only a
`running` verdict with `qualifying_progress` for a still-live claim and matching
immutable descriptor, incarnation, PR/request/description/policy, with no Stop or
supersession and an authenticated response before the window's hard cutoff,
receives the one controller-authorized extension of 1,800,000 ms (30 minutes).
The extension deadline is always anchored at the original soft deadline, never
at response time. There is no second extension and no extra decision window at
the hard cap, so the absolute bound is the configured deadline plus 30 minutes
(90 minutes by default). The cutoff is enforced with fresh monotonic time,
including time spent revalidating live identity and waiting on storage; an
authorization or grant resolving at or after it is rejected as
`expired_decision_window` and not applied, and a Local grant already recorded
before the cutoff remains history but is not applied once the runtime cutoff
has elapsed. The immutable clock survives worker restart and reconnect; a
reconnect replays the same grant without granting again, while a controller
restart that finds an applied grant without its monotonic state logs
`compute_attempt_extension_state_lost` and cancels through the existing drain
path instead of re-granting or resetting the deadline. Stop, expired lease,
head/base/request/policy supersession, PR closure and terminal results keep
priority: a terminal result that arrives after the soft deadline but before the
15-second cutoff opens the same decision window before settling and completes
without an extension; a terminal result at or after the cutoff expires without
one. `stale` (`no_qualifying_progress`), `unknown` (`missing`,
`uncorrelatable`, `producer_stale`, `unreachable`), no response, or an
invalid/expired decision uses the existing cancellation path without an
extension. A review that still exceeds its effective deadline keeps the
existing `review_session_stale` retry rules, and the timeout detail includes
`progressReason` when one was observed. For a remote review, the manager hands
off the absolute post-result deadline it confirmed for the result: the soft
deadline, the bounded decision window, or the extension hard cap only once the
resident acknowledged the grant (`extension_ack`). An unacknowledged durable
grant is history and does not extend the publication deadline; the result
keeps only the soft deadline plus the decision window. This deadline bounds
post-result verification and publication. The last synchronous deadline check
runs under the publication POST fence's writer lock after the DB fence write
and immediately before the transaction COMMIT; Local publication rechecks its
confirmed execution deadline the same way. If it finds the deadline expired,
the transaction rolls back the fence and defers publication in pre-POST state
without a POST. A failed COMMIT likewise leaves no durable fence and stays on
the pre-POST transient retry path (`publication_prepost_transient`). Only a
successful COMMIT confirms the durable POST fence: a delay in that COMMIT
itself, including fsync, does not make the confirmed fence an unsent
pre-POST retry, and one POST is attempted immediately. Any failure after
the committed fence is ambiguous and reconciliation-only, never an automatic
second POST.
Expiry detected during post-result verification or before the fence COMMIT
defers as `review_session_stale` with the ordinary 60-second retry rather than
aborting as `controller_context_lost`; once the fence COMMIT succeeds, a later
expiry does not turn the attempted POST into a deferral or a second attempt. A
completed result on a live claim is retained until an accepted or negative
receipt exists.

Qualifying progress is host-observed and deduplicated, never inferred from model
claims or arbitrary traffic. The isolated review process writes a bounded
`progress` snapshot to its diagnostics checkpoint, normally at the one-second
cadence and promptly when a child enters retry backoff. The host reads that file
no faster than once per second, requires a new producer sequence within 5 seconds,
and accepts only session-bound, monotonic, clock-consistent checkpoints. A
`milestoneSeq` increments only for a required critic axis accepted by the review
evidence gate (deduplicated; all six axes in production) and once for the
forward transition to `validating_or_finalizing` after every required axis is
complete. With `milestoneSeq` of 0, or no recorded `lastMilestoneAtMs`,
`milestoneAgeMs` is null: for a fresh, correlated producer there is no age
fallback and the verdict is immediately `stale` (`no_qualifying_progress`). Only a new evidence-authoritative qualifying
milestone within the 10-minute freshness window (`milestoneAgeMs < 600000`) on a
fresh producer yields `running` (`qualifying_progress`). Heartbeats, reconnects,
stream chunks, assistant message or tool starts/completions, running or
unfinished children, retry/backoff phases, watchdog counters, event volume,
repeated identical snapshots and model claims do not qualify. A fresh producer
whose qualifying milestone is 10 minutes old or more yields `stale`
(`no_qualifying_progress`); a missing, stale or uncorrelatable producer yields
`unknown`; neither extends.

For SSH, the resident hello must advertise the required
`review_progress_extension_v1` capability (the controller also requires the
existing capabilities such as `operator-requeue-v1`, `execution-clock-v1` and
`direct-source-v1`) and handle the nonce-bound `status_request`,
`status_response`, `extension_grant` and `extension_ack` messages. A resident
without that capability is rejected as incompatible (`agent_incompatible`), and
`parang review-agent probe` fails its compatibility check. Update and restart
the resident with the matching controller and worker build; `parang update`
updates only the controller's user units, never an SSH resident.

The native subordinate command explicitly uses `timeoutMs: null`, bypassing the
command runner's 10-minute default without disabling cancellation. No absolute
command deadline is supplied on this path. The installed SDK's control prompt
lease defaults to 60 minutes and its maximum runtime to 6 hours. The native helper
directly awaits `session.prompt`, not the SDK control transport that owns those
leases, so they do not impose a shorter outer budget on native analysis. These
are SDK defaults, not new Parang configuration options. Ordinary Git/GitHub helper
commands retain their individual command limits.

Effective-deadline expiry (the soft deadline unless extended, otherwise the
hard cap), PR closure, claim revocation, and worker shutdown abort active
analysis. The host awaits session settlement before workspace cleanup, and the
supervisor requires descendant drain proof and output EOF before acknowledging
completion. Cancellation sends SIGTERM and escalates after 250 milliseconds;
that grace is not a cleanup completion guarantee. Drain/cleanup can extend
total elapsed time beyond the deadline; post-result remote verification and
publication are bounded by the manager-confirmed post-result deadline. There is
no normal service runtime limit in either supported worker unit. On an explicit
service stop, both system and user units instead apply a 90-second stop budget
with `KillMode=control-group`; forced termination at that boundary must not be
treated as successful drain or permission to delete an unproven workspace.

A review that a worker shutdown interrupts is not a result. Unless its review
POST was already fenced (that case is left to publication reconciliation), the
job goes back to `QUEUED` at once, as the same row, and the next worker start
claims it under the ordinary claim rules: the pull request's latest CI
observation must be of the job's head, and an automatic review waits while that
CI is running and, in a repository with **Require passed CI**, until it has
passed; a manual review does not wait for CI.
The interrupted run is recorded as `CANCELLED` `claim_cancelled` with reason
`review worker shutdown`, and no attempt bound counts it. This happens while the
worker drains within the stop budget; a review whose worker is killed at that
boundary (or crashes) is left `RUNNING` until lease recovery fails it as
`runtime_recovery`, and then needs Retry.

### Retained review diagnostics

Before materializing a new analysis checkout, the worker creates private host-owned
evidence under `PARANG_WORKSPACE_ROOT/.review-diagnostics`, outside checkout deletion.
The configured workspace must be owned, non-group/world-writable and non-symlinked;
diagnostic directories/files must be private (0700/0600), owned and not links.
Each record is named by the SHA-256 of its checkout name; job and attempt
identifiers are kept only as digests inside the record. The SDK receives only a
host-created checkpoint path, removed from its environment before tool sessions start.
Its writable checkpoint and atomic temporary occupy a private per-attempt directory,
separate from the host analysis records. The Linux Bubblewrap filesystem view exposes
only that attempt's checkpoint directory, never the retained host record namespace
or another review's checkout. Directory modes alone are not a same-UID model-tool
boundary: confinement applies to the coordinator and every canonical SDK child,
including direct/absolute paths, symlinks, archive/database outer files and Git operands.
The supported SDK does not propagate a mandatory root extension veto into all task
children, so a root-only hook or discovery-only extension is not relied on for privacy.
The dedicated provider profile is never mounted. The host synthesizes a per-attempt
provider view from an explicit non-secret allowlist: only enumerated provider/model
keys (`providers`, model ids, credential-source environment variable names,
`baseUrl` without query/fragment, profiles and bindings) are copied from
`config.yml`, `models.yml` and `settings.json`. Headers, request transforms, extra
bodies, literal keys and every key the pinned SDK schema has not been classified
as non-secret are dropped. Authentication
is not copied into the review at all: a host-side auth broker process owns the real
provider store, refreshes credentials there, and the review receives only its
loopback endpoint, a bearer token and the non-secret startup-auth snapshot over the
review's private stdin channel; the review resolves credentials through that
endpoint. Refreshed rows stay in the host store, so no credential material is
written back into a sandbox path. With the default local credential store, that
bearer token is per credential authority, not process-wide: the broker child
mints one token (32 random bytes) when the worker starts the authority for a
resolved provider directory, concurrent reviews against that same
directory share it, and it stops being accepted when the last of those reviews
releases the authority and the child exits (a child that does not exit within 5 s
is killed). A later review starts a new authority with a new token. The token
is therefore not bound to one review: while reviews against the same provider
directory overlap, the authority and its token stay alive, and a holder can read
the served credential snapshot (API keys and access tokens; refresh tokens are
withheld) and call the broker's refresh and store routes for as long as it does.
The store route writes to the host credential store, and a stored credential
that names an environment variable is served back resolved, so a holder can also
read any variable in the broker's environment, including the provider
directory's `.env`. The envelope that carries the token is the boundary, not
the token's lifetime. When the provider configuration delegates to an external
GJC auth broker (`GJC_AUTH_BROKER_URL` or `auth.broker`), the broker child
starts no local broker: the review receives that broker's URL and its own long-lived token,
which Parang neither mints nor revokes.
The pinned broker API fixes its accepted token set when the broker starts, so a
token per review would require a separate authority and therefore a separate
store refresh lease per review; sharing one authority is deliberate. The stdin memfd that carried the envelope is
truncated and closed before model tools can run, and the command supervisor
drops its inherited copy immediately after spawning the review, so no ancestor
(or its `/proc/<pid>/fd` entry) retains the envelope. A provider or model
`baseUrl` containing a URL query or fragment is dropped as unclassifiable;
because a custom provider then has no usable endpoint, the pinned SDK rejects
the whole `models.yml`, so the review has no models from it, instead of running
with a value that was not provably non-secret. That fail-closed outcome is intended.
A credential stored as an environment-name value in the provider directory's
`.env` is resolved by the host broker, which owns `PARANG_GJC_AGENT_DIR`;
the review process never receives that directory or the file. Only a stored
credential is served: a key that exists solely as a variable in that `.env`,
with no stored credential naming it, is not available to the review, because
the review no longer loads the file itself. Provision the credential in the
registry as described under Credentials.

The review process never starts in the reviewed checkout. Bun loads
`<cwd>/bunfig.toml` (including `preload` modules) and `<cwd>/.env*` before an
entrypoint runs, and the pinned SDK's environment module parses `<cwd>/.env*`
again when it is imported. A pull request controls those files, so a process
started there would run pull-request code and take pull-request environment
before the credential envelope is consumed. The review therefore starts in the
sandbox's empty runtime directory with `--config=/dev/null --no-env-file` and
changes into the checkout only after its imports; the host evidence reader, which
runs outside the sandbox with the checkout as its working directory, passes the
same flags. Any new Bun process whose working directory is a checkout must do
the same (`src/runtime/bun-untrusted-cwd.ts`).

Numeric `auth.credentialPins` (`id:` selectors) apply only when the configured
`auth.credentialPinStoreIdentity` equals the credential-store identity the
review actually uses. For Parang's host broker that identity is
`local:<realpath of PARANG_GJC_AGENT_DIR>/agent.db` (the broker resolves the
directory's symlinks); when the provider configuration itself
delegates to an external GJC auth broker it is `broker:<url>`. A pin bound to
any other identity is discarded fail-closed and never applied. Run `gjc accounts pin` against that canonical path so that the
identity it writes matches. The worker never
rewrites one identity into the other, because that would retarget a numeric pin
after the credential authority changed. The two identities are therefore not
interchangeable, and moving a deployment between local authority and an external
broker — or changing the broker URL, including scheme, host, port or path —
discards existing `id:` pins instead of carrying them to the new authority.
Re-pin on the new authority with `gjc accounts pin`; a `broker:<url>` identity is
the canonical origin without a trailing slash and without query or fragment.

**`/proc` and PID-namespace boundary (deployment precondition).** The
review keeps the host PID namespace and a host-mounted `/proc` on purpose: the
worker's cancellation, stall detection and drain use host-visible child PIDs.
The sandbox's own user namespace denies a review `/proc/<pid>/{mem,root,environ}`
and the open files of every host process of the same UID, also when
`kernel.yama.ptrace_scope=0`, while `stat` and `cmdline` stay readable for
supervision. That covers the `gh` and `git` commands that use a worker's GitHub
login; its login file is not mounted in the sandbox.
The worker, the review process and the auth broker also call
`PR_SET_DUMPABLE=0` at startup. It protects the review process from its own tool
processes, which share its namespace, and the worker and broker from other
processes of the account. Programs that they execute do not inherit it. The review child
applies the call in the first module of its entry graph. Inside the review
`GJC_CODING_AGENT_DIR` is the scrubbed provider view (only `config.yml`,
`models.yml` and `settings.json`), so there is no provider `.env` to load; the
early call protects the stdin credential envelope and the process memory. A failure is recorded
as `dumpable-hardening-failed` in the broker stderr or the worker service log,
and as `execution.hardening: "failed"` in the retained diagnostics (`applied`
otherwise; artifacts written before the field existed omit it).
This is not PID-namespace isolation: host PID entries remain listed and
`/proc` stays host-mounted. If the dumpable call cannot be applied on a host,
treat `kernel.yama.ptrace_scope>=1` as a required deployment setting; with
`ptrace_scope=0` and no dumpable hardening, the tool processes of a review could
read the memory of their own review process.
The worker itself never
imports the pinned SDK: the SDK module graph installs process-wide exit handlers that
would pre-empt the worker's own graceful shutdown. Unknown, opaque or
symlinked provider entries are omitted or rejected, never copied. SDK-generated
resident/blob/session caches are private to each attempt. SDK raw error/crash journals
are unavailable in the review view; use the bounded host diagnostics instead. A shared provider directory is not treated as
safe merely because its configuration is trusted: normal SDK cache/error writers
can otherwise copy review text into it. This scope assumes a dedicated worker
profile, not arbitrary interactive sessions or memory stores sharing its auth DB.
Hosts with AppArmor user-namespace restrictions must explicitly authorize the
required namespace operation through their operator-managed policy. CI uses a
named, test-only AppArmor domain for both the NoNewPrivileges probe and native
tests; it does not disable the kernel-wide restriction. This is not production
service-policy qualification. An unusable production sandbox still fails closed.

The system units carry two constraints that come from the runtime itself, and
both are pinned by `test/recovery.test.ts`. The review worker's seccomp filter
must allow `pivot_root` in addition to `clone clone3 unshare mount umount2`:
bubblewrap calls it, it belongs to `@mount` rather than `@system-service`, and
without it every review ends with the sandbox killed by `SIGSYS` (exit 159).
Neither unit may set `MemoryDenyWriteExecute=yes`: the native command supervisor
uses `bun:ffi`, which fails to load without the JIT (`bun:ffi requires the
JIT`). To qualify a host's service policy, run bubblewrap as the service user
under a subset of the worker unit's directives (`NoNewPrivileges` and
`SystemCallFilter`; the unit also sets `CapabilityBoundingSet=`,
`RestrictAddressFamilies`, `RestrictSUIDSGID` and `LockPersonality`):

```sh
sudo systemd-run --wait --pipe -p User=parang -p NoNewPrivileges=yes \
  -p SystemCallFilter=@system-service \
  -p "SystemCallFilter=clone clone3 unshare mount umount2 pivot_root" \
  /usr/bin/bwrap --unshare-user --cap-drop ALL --die-with-parent --ro-bind / / -- /usr/bin/true
```

Host checkpoints retain stage, exact commits, result size/digest and terminal
completion/timeout/cancel/rejection metadata. Schema-valid final analysis is retained
with environment-secret and recognized credential redaction, even when citations or
publication are later rejected. It is diagnostic evidence, not an accepted review:
check the stage/outcome and normal immutable citation/publication fences. Malformed
or incomplete output and exception/SDK stderr prose are not copied; only bounded
metadata/digests are retained. Separately, a non-zero review process exit writes
up to the last 4,000 characters of its stderr (stdout when stderr is empty),
credential-redacted, to the worker journal. Redaction is not universal DLP for
arbitrary project content; restrict access as for unpublished review results. No
intermediate thoughts, private transcripts, tool arguments/results, prompts or
provider state are collected.

The SDK helper hands off only terminal-eligible assistant text over one private,
bounded local socket. Only the host validates against admitted commits, redacts
known host secrets and credential patterns, then fsyncs and acknowledges retention.
Host credentials are never passed to the helper. The helper awaits that acknowledgement
before stdout or asynchronous disposal. Raw candidate text stays in memory, not in
a producer-owned disk file; errored, aborted and tool-calling messages are not sent.
Timeout or cancellation may discard stdout without losing acknowledged evidence.
An abrupt host death before acknowledgement may lose the unacknowledged candidate;
there is no insecure fallback. The private temporary socket is removed after drain
and stores no content on disk. Neither acknowledgement nor a late valid result
authorizes publication after failure.

Installed SDK `session.subscribe` and task event-bus hooks supply fixed-size,
saturating coordinator/child-role stage, tool, retry/wait, timing and terminal
counters, plus the public session UUID. Streaming traffic never exhausts lifecycle
or terminal observation admission. Counters saturate at `Number.MAX_SAFE_INTEGER`;
a saturated value is a lower bound, not an exact count. These are observation
times, not provider compute times or proof of full process drain. Concurrent critics
share a role aggregate; the last observed role stage can overlap other children.
Role aggregates alone cannot establish individual child completion or timing.

The rolling `progress` field in execution diagnostic schema v2 is the bounded
extension-decision checkpoint. It holds its schema version, producer and
milestone sequences, current phase and phase start, last qualifying milestone
time, required-axis count, and at most 16 child summaries keyed by SHA-256 of the
SDK ID with closed role/axis/phase/status/retry fields and host-monotonic times;
further children are counted in `omittedChildren`. It retains no raw model
message, prompt, tool argument/output, credential or arbitrary provider error
text. Rereading an unchanged checkpoint never refreshes freshness or milestone
age. Decision outcomes are durable in `review_execution_extension_decisions_v1`
and emitted as `review execution extension decision` (controller/Local) or
`compute_attempt_progress_decision`, `compute_attempt_extension_ack` and
`compute_attempt_extension_state_lost` (remote worker), carrying the reason,
producer/milestone sequences and, where applicable, observed phase, milestone
age, decision time and grant/hard-deadline fields.

Execution diagnostic schema v2 also retains at most 64 child lifecycle runs:
SHA-256 of a nonempty, well-formed SDK ID of at most 512 UTF-16 code units, closed role/status,
and host-monotonic start/end observation times. Raw IDs, assignments, task text,
producer timestamps and event contents are not retained. Completed runs are never
evicted; a resumed identity gets a new interval and overlapping identities remain
separate. The roster is lifecycle-hook evidence only, not progress/message-end
inference, provider compute time, yield validation or drain authority. Hashes are
correlation identifiers, not encryption for guessable input.

New starts beyond capacity and invalid identities increment `childLifecycle.omittedEvents`;
their ends without retained starts, duplicate starts/ends, changed roles and invalid
lifecycle statuses increment `unmatchedEvents`. Already admitted runs can still end
at capacity. Never claim full reconciliation unless both counters are zero, every
retained start has a terminal end, and per-role starts/ends independently match the
aggregate lifecycle counts. A nonzero counter or open interval is an explicit
limitation, not an inferred completion. No counter or roster authorizes acceptance.
SDK-originated writes, including lifecycle/terminal bursts, are limited to one per
second; host stage, abort and finish checkpoints persist immediately. This is a
write-rate limit, not a one-second durability guarantee: timer/throttle phasing and
event-loop scheduling delays can extend the interval between checkpoints. An abrupt
death may lose all observations since the last successful fsynced checkpoint.
Unavailable or invalid checkpoints are explicit limitations, never approval evidence.
The host retains final evidence before checkout
cleanup; checkpoint persistence failures refuse that cleanup pass. The pre-materialization
execution checkpoint is also a durable pending-finalization barrier, keyed by the
checkout-name digest. Initialization writes the bounded initial host record directly
through its exclusive descriptor and fsyncs it and its directory before installing
the marker; it creates no pre-marker atomic temporary. Markerless partial host files
remain count-prunable, even when failure precedes checkout materialization. A marker
therefore protects an already durable valid checkpoint; corrupt protected evidence
still refuses deletion. Every authorized owner/live/age/startup reaper uses the same
boundary: after independent custody/drain authorization, recover the last durable
host/SDK checkpoints as `interrupted`, fsync them and only then clear the barrier
and delete the checkout. This does not invent model success or certify drain.
Unrecoverable ownership/storage failures preserve the checkout for repair; historical
checkouts without diagnostic admission keep their existing custody contract.

Each SDK checkpoint is at most 32 KiB, each host artifact at most 128 KiB. Collection
retains fixed-size counters and the bounded lifecycle roster, never an event log.
The strict parser accepts only schema v2; historical v1 checkpoints are not current
lifecycle evidence and are not silently converted or treated as complete.
At most 128 recognized files are admitted (including checkpoint/atomic-write space);
oldest finalized files are count-evicted, not live checkpoints. Recognized artifacts
expire after seven days; pruning runs on admission and the worker's hourly stale
artifact sweep, which runs only on a cycle whose live checkout sweep succeeded
(the fallback workspace scan after a failed live sweep does not prune). Expired pending content is replaced by a durable `expired` receipt
before its barrier is cleared; expiration is not completion or approval. Unknown
entries and unsafe paths are never deleted. Capacity or
ownership failure rejects new diagnostic admission rather than writing elsewhere.

The six-critic protocol uses risk-based evidence assignments for changed persisted
representations/derived identities: compare base producers with head consumers and
old state, crash/restart/upgrade ordering, interruption windows and the strongest
guard's actual execution time. A preexisting guard or passing same-version tests
alone cannot refute a change-induced failure candidate. Bounded followups reuse
reviewer context; fresh independent challenges address material conflicts or
high-impact dismissals after the original investigation, without blanket duplication.
This costs targeted investigation tokens/time and may expose more candidates; require
reachability/counterevidence to control false positives and avoid anchoring on known
examples. Prompt-contract tests establish wording/protocol consistency, not empirical
model-quality improvement or guaranteed prevention of missed defects.

The retained `criticEvidence.controlRecovery` field is bounded, redacted pre-cohort
control-recovery evidence. Its shape is `{limit, omittedAttempts, attempts[],
replacement:{scheduled, axes[]}, outcome}` where each attempt has `order`, `phase`,
`action`, `proof`, `missingAxes[]` and `watchdog` (`null` or a reason). Closed values
are phases `launch`/`initial_cohort`/`replacement`, actions
`steer`/`resume`/`pause`/`cancel`/`missing_or_unknown`, proofs
`blocked_before_dispatch`/`dispatched`/`unknown`, watchdog reasons `stall`/`runtime`,
and outcomes `none`/`pending`/`recovered`/`rejected`. `limit` is always 16; at most
16 attempts are kept in strictly increasing `order`, and later observations are
counted in `omittedAttempts`. Only fixed codes and axis IDs are stored, never
coordinator or critic messages, arguments, provider text or secrets. `replacement`
reports whether a bounded replacement was scheduled and for which axes. Keep
`criticEvidence.rejection` (the first rule that rejected the run, never overwritten
by later recovery state) separate from `controlRecovery.outcome`. `outcome` is
chosen in this order: `none` when no control attempt was observed (a retained
`attempts` entry or a nonzero `omittedAttempts` counts as observed), even when a
rejection exists; otherwise `rejected` when any rejection exists; otherwise
`recovered` when the initial cohort completes; otherwise `pending`. In retained
diagnostic files the whole `controlRecovery` field is
optional: files written before it existed still parse and validate, and an absent
field uses the empty default (`limit: 16`, no attempts, `replacement: {scheduled: 0,
axes: []}`, `outcome: "none"`). Implementation and validation are in
`src/runtime/gjc-review-evidence.ts:133-177, 388-411` and
`src/runtime/gjc-review-diagnostics.ts:632-691`; coverage is in
`test/gjc-review-evidence.test.ts`, `test/gjc-review-real-sdk.test.ts` and
`test/gjc-review-diagnostics.test.ts`.

Until all six axes are complete, the coordinator's model sees a `task` schema
that omits the top-level `context` field and requires each task's `inheritContext`
to be the string `none`. For both initial and replacement batches, the SDK
evidence check rejects shared `context` but still accepts an omitted
`inheritContext` as equivalent to `none`.

Separately, trusted in-memory SDK observations gate terminal acceptance: one initial
root task batch must request critic IDs A1–A6 with each task's `inheritContext`
omitted or set to exactly `none` (GJC 0.23.0 treats omission as equivalent to
`none`; any other inherited context or malformed value is rejected);
each axis must end with one actual critic identity that successfully yields non-null
data and completes, or that ends failed with that submission intact: its last yield
is a successful one with data that the SDK's placeholder check (mirrored by
`placeholderYield`) does not flag, with no setup or retry failure. The SDK still
stores that data as the critic's output, so the axis counts as completed, and the
diagnostics count it as `submitted_then_failed`. In SDK 0.23.0 a successful yield
ends the critic, so a provider failure on a later request cannot happen; the cases
left in the SDK source are a parent abort that lands after the yield and a task output `schema` the
coordinator set that the data misses (the yield tool accepts it on the second
attempt, then the SDK ends the critic failed). Queued starts and provider retries
within one task are allowed. A critic that aborts, pauses, completes without a yield
submission, fails without an intact one (no yield, a yielded abort, a null or
placeholder yield, a setup, retry or output-publication failure) or that the SDK
could not start in a scheduled batch leaves its axis pending: the coordinator
relaunches only those axes in a task batch with the axis ID and `inheritContext`
omitted or set to exactly `none`, at most twice per axis, and a new identity binds only to an
axis whose relaunch was requested. A relaunch may also name an axis whose failed
critic's submission stands, since the coordinator sees that task as failed; the new
critic then counts instead. Before every axis has succeeded, any other task
batch or critic steering/resume is rejected: resuming or steering a critic, or a
new critic task beside the unfinished cohort, would let conclusions reach critics
that have not submitted yet. The coordinator has no `irc` tool, so the SDK writes
the session's compact context (its user, developer and assistant text) to the
`local://subagents/context.md` every critic is told to read, on every task call.
The review process renders that context only from the conversation through the
host's prompt and keeps it, so every critic, initial or relaunched, and every
countercheck reads the same context, never the coordinator's text (a review it
wrote before launching any critic included) or the host's steering messages. The retained diagnostics count these failures by a fixed cause
code (`criticEvidence.criticFailures`); files written before `submitted_then_failed`
existed still parse. Once all six axes are complete, ordinary follow-ups use the
original SDK `task` schema again. Factual resumes and new critic counterchecks
remain available. The independent countercheck rules below still apply.
For ordinary follow-ups, the six-axis gate no longer checks task batches:
one may name any agent and any
`inheritContext` (the SDK's spawn allowlist admits only critics, and the review
session's SDK refuses forked context itself), and no later critic counts toward an
axis. A child whose agent is not `critic` is still rejected at any time. The final message must be emitted after this
barrier and with no pending/running/queued/paused child work, checked again at handoff.
Late completion cannot qualify an earlier conclusion. These checks do not depend on
the diagnostic files, which never authorize acceptance. Public metadata cannot prove
semantic independence, review adequacy or which followups are necessary, and does not
attest that supplied result data is true. Those remain explicit reviewer obligations.

When the coordinator ends its turn with a run the host would reject, the review
process steers it in the same session instead of discarding the run: it waits for
the session to go idle, and for any critic result still queued for delivery to
the coordinator (at most 30 seconds), and sends one follow-up user message starting with
`[Parang review host]`, at most three times in a run (`REVIEW_STEERING_TURN_LIMIT`).
In order, it asks the coordinator to launch the initial cohort if none was
scheduled, to relaunch pending axes that still have relaunches left, to await
unfinished critic work (or reconcile critics that finished after its final
message), to return one JSON object when the final message is missing, empty,
has tool calls or stopped on an error, to fix the rule and field the host result
check names (`checkNativeReviewAnalysis`), to correct a finding whose quote its
file does not hold at the cited revision, to request one fresh independent
countercheck for each consequential candidate dismissed or downgraded without
one, and to supply a stronger PR attribution witness for, or withdraw, a finding
classified `pre_existing` or `attribution_unproven`. Adjudication steering is
requested at most once in a run: it launches every missing countercheck in one
task call (fresh task ids, explicit `inheritContext: none`, assignment first
line `countercheck <axis>:<index>`) and never resumes or steers an earlier
critic. When counterchecks are still missing or the ledger is conflicted or
overflowed, the run fails with `countercheck_incomplete` or `ledger_overflow`
before attribution filtering. Attribution steering is offered once per failed
candidate key: it may replace only that finding's evidence or attribution witness
or withdraw it, rebuild the verdict and narrative fields only as a withdrawal
requires, and fails as unresolved `attribution` if the correction adds a finding
or changes an unrelated one. Candidates still classified pre-existing or unproven
after that bound are removed before handoff. The quote check runs the host's
evidence helper and `validateNativeReviewEvidence` inside the review sandbox, so
a quote at a miscounted line is not steered: the host re-anchors it. Each turn is
judged on the last assistant message it produced, taken from the session's events
(compaction rewrites the message list). A format, citation or substance repair
may not change the finding count, the multiset of findings' severity, blocking
and axes, or the verdict of the first result that passed the result check. Before
one does, the first readable result
(every JSON object the host check could read in it, fenced, prose-wrapped or
several at once) fixes the largest finding count any states (unless the rule that
failed was the findings list's own bound), the largest blocking count, which may
not drop (a P0 or P1 counts unless it says exactly `blocking: false`), and, when
one has a P0 or P1 finding and one states a verdict other than exactly APPROVED
(`null` included), that it may not become an approval: a `verdict_mismatch` there
is cleared only by marking the finding blocking. The coordinator is asked once to
restore them and the run fails if it does not. A result bound to other commits is not steered; it is
handed to the host unchanged, which rejects it. A hard critic-gate rejection, an
axis whose relaunch bound is spent, or a reason still failing after the third
turn fails the run as before. The handed-off text is the model's final text
unchanged, and the host repeats every check. The retained diagnostics record only
`steering`: `turns`, `byReason` (`critic_launch`, `critic_replacement`,
`critic_await`, `final_message`, `result_check`, `evidence`, `adjudication`,
`attribution`, `substance`) and the `unresolved` reason of a failed run; files
written before the field existed still parse.

The review process also watches every running critic and cancels it through the
SDK (`cancelSubagent`) when it has shown no subagent event for 10 minutes
(`REVIEW_CRITIC_STALL_MS`, checked every 15 seconds) or has run for more than 30
minutes (`REVIEW_CRITIC_RUNTIME_MS`, checked by the same timer and on every
lifecycle, progress and child event). With the openai-codex provider a response
that holds only reasoning and an unfinished tool call is buffered for a possible
stream replay, so a working critic can look silent; when a large `yield`
completes, the buffered events are processed in one burst that runs no timer in
the review process (a 100 KB submission measured about a minute, 200 KB about
five), which is why the runtime limit is also checked from the event listeners.
Time the timer could not run is not counted as another critic's silence. A
cancelled critic ends `aborted` (record `cancelled`). Before every axis has a
completed critic, the gate counts it as `interrupted` and its axis is relaunched
like a failed one, by the coordinator or after `critic_replacement` steering.
Afterward, the coordinator's pending `subagent await` returns with the cancelled
result; its prompt says not to wait for the critic, to relaunch it at most once
with a narrower assignment or proceed, and to name the open question in
`limitations` without treating it as confirmation or rebuttal. The SDK's own
per-subagent wall clock (`task.maxRuntimeMs`) is set in the review process to 31
minutes as a backstop, since the provider view drops `task.*` from the mounted
configuration; it is a timer too and cannot fire during a burst. Critics are
asked to keep their `yield` submission to about 20 KB. The retained diagnostics
count cancellations by reason as `criticWatchdog` (`stall`, `runtime`); files
written before the field existed still parse. A 10-minute stall can cancel a
healthy critic whose single response stays buffered longer than that, and each
axis allows two relaunches inside the one-hour review deadline.

At the review deadline (or a cancel), the worker aborts the review command: for
the supervised review process that closes the supervisor's control descriptor,
and the supervisor sends SIGTERM to every descendant and SIGKILL 250 ms later,
then waits until none is left (`command-supervisor.ts`). A review process that
ignores SIGTERM, or is stuck in such a burst, is therefore killed at the
deadline.

The control-plane `/metrics` endpoint covers observation/ingress. Worker execution
metrics are separate at `http://127.0.0.1:8788/metrics`; change the port with
`PARANG_WORKER_METRICS_PORT`. Scrape both processes to retain execution counters.
The worker metrics listener does not serve the dashboard or accept webhook traffic.

Dashboard head evidence uses non-blocking writes. A concurrent SQLite writer can
prevent recording a newly observed PR head; a later successful read refreshes
it. A missing confirmation may temporarily hide a status badge. Reads requiring
an admitted capture defer instead of certifying an untracked response. The
controller and review worker each report `parang_dashboard_head_contention_total`
by caller and write phase, including repeat collisions. Completed discovery
immediately retries a busy confirmation once with the original generation and
management revision, without waiting or repeating the GitHub read. A successful
retry increments `parang_dashboard_head_recovered_total`. Reads still missing
persistence after contention count once in `parang_dashboard_head_skipped_total`
instead of warning on every collision. Compare rates on both
endpoints. The caller is the reader that encountered the lock, **not** proof
of which transaction held it. A conflict on the controller database is not
caused by a writer to a resident's separate journal.

CI discovery and refresh coherent-observation errors also emit bounded structured
context for reconciliation diagnosis. The fields are `component`, `operation`
(`discovery`/`refresh`), stable `repositoryId` (bounded to 128 characters),
`pullRequestNumber`, `phase` (`initial_head`/`reread`), `reason`, 12-character
lowercase hex `expectedHeadPrefix`/`observedHeadPrefix`, and optional `correlationKey`
matching `[A-Za-z0-9:._-]{1,64}`. The closed reason vocabulary is
`expected_head_mismatch`, `head_drift`, `base_drift`, `state_drift`, `draft_drift` and
`description_drift`. `expected_head_mismatch` (requested head did not match the
initial read) stays distinct from `head_drift` (head changed between initial read
and reread); the former maps to `initial_head`, the latter to `reread`. Unavailable
or invalid fields are omitted and are never inferred from error messages or
fabricated; only validated 12-character prefixes, bounded identifiers and closed
codes are logged. Logging contains no secrets, credentials, PR bodies or
descriptions, command lines or paths, performs no additional API reads, and leaves
existing failures, health checks, read budgets and stored snapshots unchanged.
Repeated identical coherent diagnostics are coalesced per pass and bounded in
memory to at most 64 per pull request and 256 per operation/repository bucket,
re-armed after a successful poll or reset, without suppressing different affected
pull requests or real API/storage errors. This is distinct from #366 SQLite
contention (`sqlite_busy` and `parang_dashboard_head_contention_total`) and #396 CI
inspection (`parang review status --inspect-ci` and
`queued_check_in_successful_actions_attempt`, see `docs/cli.md`). Implementation is
in `src/github-user/pr-intent.ts:43-74, 86-130, 162-173`,
`src/github-user/gh-gateway-pr.ts:690-718`, `src/cli/daemon/lifecycle.ts:49-101,
706-739, 793-803` and `src/runtime/production.ts:294-315, 873-886`; tests are in
`test/discovery-robustness.test.ts`.

### Measuring source preparation offline

Use an isolated Linux checkout with frozen dependencies, a fresh scratch path on the filesystem being measured, and no production service or data. This replay uses synthetic Git repositories, not GitHub or a model. The three roles run independently. A Local attempt includes its controller checkout. Controller evidence prepares a graph for a remote attempt; SSH resident prepares and materializes it. They are not three comparable implementations of one operation.

```sh
bun scripts/benchmark-source.ts --root "$PWD/ext4-workload" --patterns skew \
  --jobs 12 --repeats 2 --sets development,holdout_unseen --lanes 1,4,10,20 \
  --capacity-schedule 10,2,0,10 --out report.json
```

`--root` names a scratch parent on the filesystem being measured; it is created if missing but never cleared. Use a private directory or a sticky temporary directory such as `/tmp`. The resolved parent and its ancestors must belong to the current user or root; group- or world-writable directories must be sticky. The `hot_one_hit` pattern reserves room for up to 512 repositories: pass at most `--jobs 511`, or `--jobs 255` when including `holdout_window`. Each run creates and uses only a new `parang-bench-XXXXXX` child and removes that child afterwards unless `--keep` is given. Use `--help` for the full profile, seed, size and arrival controls. Keep the same fixture refs, capacity plan, platform and sampling settings on each side of an optimization comparison. Compare like temperatures; a warm replay is not a candidate optimization. Retain `repeatComparisons`, `byRepositoryClass`, the per-command and bypass counts, and the `acceptance` block. Reject any verification error or contamination. Hold out `holdout_window`, unseen identities and a separate machine; do not tune to the acceptance runs. A 12-job window cannot demonstrate saturation at 20 lanes.

**Baseline, 2026-12-17.** Measured on the benchmark branch at `cc741ee7` with its frozen GJC 0.22.2 dependencies, not the integrated 0.23.0 release build. Linux x86-64 WSL2 (kernel 6.18.58.1), ext4, AMD Ryzen 7 5700X3D with 16 logical CPUs, Bun 1.4.2, Git 2.53.0. Reflink was unavailable and no storage optimization was enabled. The command above ran with `--root` set to an existing parent that already held a marker file; the marker was still present afterwards. It completed 60 runs and 1,440 synthetic jobs. Its `acceptance` total was 0: no failed jobs, verification failures, contaminated held attempts, held-check errors, unchecked held rows, or held-row cleanup failures. Byte attribution used the runtime source: 2,271 Git fetch commands, with no unattributed fetches or unmatched observations. Only ext4 results from this run are reported here. They are not comparable to a tmpfs or any other filesystem run.

Below: ext4, four lanes, development window. Each row is a 12-job phase of a paired cold/warm run. The report numbers repeats 0 and 1; they are shown as 1 and 2. Times are ms. Admission is elapsed time from arrival to lane admission. For Local and controller evidence, that is the lane wait. For SSH, it also includes permit wait and source preparation. Admission ends at lane admission, not at review start. Preparation excludes checkout materialization but includes the runtime's two object-store scans per observed fetch (4,542 scans in the whole run), which cannot be subtracted. Benchmark-only verification and footprint scans are excluded from preparation but included in throughput. Class wait is the sum of permit wait, lane wait and cache lock wait. Writes are process `write_bytes` in KiB. Growth is the sum of each job's receiving object-store growth in KiB. It is **not** network transfer or wire bytes. Peaks are sampled allocated KiB / inodes / process RSS MiB. Fetch is the Git command count. The four Local rows recorded zero direct-fetch fallbacks. That counter does not apply to the other roles.

| Role / repeat | Cache | Admission p50/p95 | Preparation p50/p95 | Wait p95 small/medium | Writes | Growth | Peaks | Fetch | Jobs/s |
|---|---|---:|---:|---:|---:|---:|---|---:|---:|
| Local 1 | cold | 537/1130 | 477/697 | 1382/538 | 64 | 760 | 7352/1631/78 | 24 | 5.74 |
| Local 1 | warm | 447/1071 | 376/630 | 1148/447 | 48 | 0 | 7348/1637/79 | 24 | 6.44 |
| Local 2 | cold | 541/1125 | 475/697 | 1376/541 | 64 | 760 | 6388/1396/76 | 24 | 5.75 |
| Local 2 | warm | 449/1069 | 375/628 | 1144/449 | 48 | 0 | 7300/1611/77 | 24 | 6.47 |
| Evidence 1 | cold | 993/2648 | 563/689 | 3521/1389 | 128 | 760 | 2040/320/83 | 24 | 2.79 |
| Evidence 1 | warm | 896/2480 | 564/769 | 3254/1293 | 96 | 0 | 2036/319/84 | 24 | 2.97 |
| Evidence 2 | cold | 996/2648 | 563/686 | 3523/1392 | 128 | 760 | 2040/320/84 | 24 | 2.78 |
| Evidence 2 | warm | 896/2484 | 564/768 | 3254/1291 | 96 | 0 | 2036/319/83 | 24 | 2.97 |
| SSH 1 | cold | 1134/3672 | 721/1459 | 2439/0 | 2452 | 989 | 4636/1062/98 | 15 | 2.80 |
| SSH 1 | warm | 2109/4158 | 1122/1871 | 3336/1208 | 5528 | 551 | 10160/2312/102 | 2 | 2.52 |
| SSH 2 | cold | 1142/3536 | 735/1500 | 2286/0 | 2252 | 989 | 4936/1135/100 | 15 | 2.88 |
| SSH 2 | warm | 1782/4315 | 1179/1782 | 3496/884 | 6004 | 560 | 7356/1742/101 | 3 | 2.43 |

In both repeats, warm SSH ran fewer fetch commands than cold SSH but had worse admission, preparation p95 and throughput. Fewer fetch commands and smaller growth against a local fixture do not show any network saving. These observations include sampling overhead, concurrent Git activity and cache maintenance. They do not isolate a cause or establish a production speedup. Process I/O is not total device traffic. Use `--block-device` only for a dedicated measured device; no device was attributed here. Fetch timing includes negotiation and payload together. The fixture is local, so real network, model session startup and supervisor/ledger cleanup cost are unknown. The report separates hard links from logical copies, includes deferred cleanup and eviction, and lists its measurement limitations in `unknowns`; read them with the numbers. Collect actual session and reclaim observations separately before extrapolating to a live deployment.

### User-service installation

For the user-service deployment, install the templates under `systemd/user` and
the environment file `~/.config/parang/parang.env` (mode `0600`), which both
units require (`EnvironmentFile=` without `-`): they do not start without it.
Edit it before the first start. The user units do not set `PARANG_CONFIG_PATH`,
so the daemon, the worker and `parang update` read `/etc/parang/config.toml`
unless `parang.env` sets `PARANG_CONFIG_PATH`:

```sh
install -d -m 700 ~/.local/bin ~/.config/systemd/user ~/.config/parang
install -m 0600 systemd/parang.env.example ~/.config/parang/parang.env
# Edit ~/.config/parang/parang.env now.
install -m 0755 systemd/user/parang-stage-runtime ~/.local/bin/parang-stage-runtime
install -m 0644 systemd/user/parang.service ~/.config/systemd/user/parang.service
install -m 0644 systemd/user/parang-review-worker.service ~/.config/systemd/user/parang-review-worker.service
systemctl --user daemon-reload
systemctl --user enable --now parang.service
# Confirm that the control plane stays up (it migrates the database) before starting the worker:
systemctl --user status parang.service
systemctl --user enable --now parang-review-worker.service
```

Each start runs `parang-stage-runtime` first
(`ExecStartPre`): it copies `src`, `node_modules`, `package.json`, `bun.lock`,
`tsconfig.json` and `biome.json` from the checkout at `PARANG_SOURCE_ROOT`
(default `~/coding/parang`) and the Bun binary at `PARANG_BUN_SOURCE` (default
`~/.bun/bin/bun`) into the role's runtime. `PARANG_SOURCE_ROOT` must be a git
checkout: the stager records its `git rev-parse HEAD` and fails the start
without one, and `parang update` refuses a tree that is not a checkout. It does
not run `bun install`: install
the dependencies in that checkout yourself after every update, or let
`parang update` (see "Updating") prepare a new checkout and switch to it. The stager uses separate disk-backed
`~/.local/share/parang/runtime/control/current` and `worker/current` roots.
Restarting one role replaces only its own files, never the sibling's runtime.
Independent role restarts below are for the **same build**, not a checkout/schema
upgrade. Separate runtimes still share one database; use the coordinated
[manual shared-database upgrade procedure](#manual-shared-database-upgrades)
when updating code, or let `parang update` coordinate both roles.

```sh
systemctl --user stop parang-review-worker.service     # Keep web and monitoring
systemctl --user start parang-review-worker.service    # Resume eligible queue
systemctl --user restart parang-review-worker.service  # Restart execution only
systemctl --user restart parang.service                # Restart web/monitoring only
```

Run only one control plane and one worker per database. A kernel file lock rejects
a second worker before it can claim jobs, including direct CLI invocations.

### Runtime and workspace retention

Worker staging keeps the active verified release and two prior verified releases
for rollback. Releases without a valid marker, legacy `current` directories,
symlinks, and malformed entries are preserved for operator inspection rather
than guessed safe to remove.

New controller checkout names bind the durable execution claim:
`owner-repo-prN-aATTEMPT`. Deferred retries keep the original request timestamp
but receive a distinct checkout identity. Reclaimed
custody records remain immutable; they are not deleted or reused to enable a
retry. Existing generation-only checkout names remain recognizable for safe
recovery of previously recorded custody.

New attempt-scoped checkouts keep host custody evidence in
`.git/.parang-custody-v1`, outside the versioned checkout tree. A PR may track a
root `.parang-custody-v1` file without replacing that evidence. Previously
recorded generation-only checkouts retain their root-marker recovery contract.
Failed materializations with intact exact-identity evidence can be reclaimed
through the same fenced owner/quarantine path; missing or tampered evidence
remains preserved rather than authorizing an unsafe deletion.

Authorized reclamation restores owner write permissions on readable directories
inside the validated quarantine through no-follow directory handles; content
symlinks must never grant permission changes to their targets. Operational
reclaim failures remain recoverable in `REAPING` and are diagnosed per record
without preventing other recovery records or worker startup. Competing reapers
must reconcile the recorded quarantine after a lost rename and cannot report
`gone` while either recorded path still exists.

Normal execution-finally cleanup remains the fast path, including for open PRs.
Cancellation revokes that owner's authority; it does not authorize a stale
owner to delete its checkout. After worker readiness, a serialized live sweep
considers at most 50 durable custody records every 30 seconds, independently of
mtime and `PARANG_CLEANUP_MAX_AGE_MS`. A rotating name cursor prevents blocked
records from starving later generations. This is a per-cycle work bound, not a
wall-clock deletion deadline: large trees and filesystem failures can delay a
pass. Shutdown drains the in-flight pass before releasing worker custody.

The latest durable authenticated PR observation supplies the close/merge
trigger only for `STALE` with reason `closed`, `merged`, or `merged_with_fix`.
All owned generations for that repository/PR are considered. Newer observations,
requests, CI evidence, queued/running jobs, active execution, and unresolved
action/publication recovery defer the applicable cleanup claim. The worker
rechecks the lifecycle observation identity when claiming, not from dashboard
visibility or a dashboard GET. `MERGED` (the MERGED WITHOUT FIX card) is excluded
from this **new lifecycle trigger**; this does not promise checkout retention
against normal finally, independent terminal recovery, or existing cleanup.

Every live removal still requires terminal job authority, positive execution
drain proof, exact durable root/name/marker identity,
and the recorded quarantine. Deferred records retry on later passes; filesystem
failures remain `REAPING` for retry/restart, while marker/path refusals become
`PRESERVED`, never successful reclaims. Already-gone paths settle idempotently.
The generic filesystem janitor still scans hourly with the configured age delay
(seven days by default), using the same live fences. Startup preserves interrupted
`MATERIALIZING` trees when there is no durable execution-drain proof; an exact
marker identifies the tree but is not proof that a detached materializer exited.
Live cancellations remain eligible for reclamation after the worker provides
positive execution-drain proof.

The directly invoked worker uses the same crash fence as managed execution:
each native command runs under an isolated Linux child-subreaper supervisor.
The supervisor inherits the singleton database lock, but the command does not.
It retains that lock until all descendants have been reaped, including detached
grandchildren that close their standard streams. Worker death closes a private
control pipe; the supervisor cancels only its owned execution and drains it
before releasing custody. A replacement worker cannot enter startup cleanup
while that lock remains held. Closing the worker's descriptor never explicitly
unlocks a surviving supervisor's shared lock.

Each checkout command also has a durable `OPEN` execution record committed
before launch. Only the supervisor's positive kernel drain proof changes it to
`DRAINED`, before reporting completion. An interrupted launch, helper failure,
or missing durable acknowledgment cannot authorize owner, startup, live, or
quarantine recovery cleanup. A positively certified failure before helper creation
instead records the exact execution as `NOT_STARTED`; no execution tree exists
to drain, so normal fenced cleanup can recover from transient descriptor or spawn
failures. An exception after helper creation may have begun is never such proof.
Startup can retry interrupted materialization only when at least one persisted
execution receipt exists and every execution is settled; an empty registration
alone still preserves the checkout. Terminal/job/action/publication fences remain required.
The concrete runtime rejects generic or omitted command runners rather than
accepting a runner that cannot produce these receipts. Ambiguous records remain blocked rather than guessing
from PID disappearance, lease age, or an empty process-local active set.
Existing pre-protocol custody records have no retroactive execution proof and
remain unreclaimable automatically, including existing `REAPING` grants. New
attempts continue to reclaim normally after verified drain; this does not
authorize deleting the old artifacts.

For legacy controller-local custody, such pre-protocol records and `PRESERVED`
artifacts are **held for the operator**. Each worker start logs `controller worktrees await operator release`
with their names, and the hourly scan passes them without a diagnostic. The
scan also passes the shared `.gjc`, `.review-diagnostics` and `.repository-cache`
children silently. After inspecting a held checkout, `parang worktree list` and
`parang worktree release <checkout-name>` ([CLI](cli.md#held-review-checkouts)),
run as the account that runs the review worker (never root; another account is
refused before anything changes), remove it through the same recorded quarantine. The release requires that the
owning claim no longer runs, that no owner recovery action is unresolved, and
that the custody marker matches. A mismatch stays `PRESERVED`. The operator's
release stands in for the legacy drain proof; nothing is removed automatically.

Environment-scoped custody (including environment `local`) instead uses the
custody ID, never an executor path or the legacy checkout-name release:

```sh
parang worktree list --environment '<environment-id>' --json
# Inspect on the owning host before requesting release.
parang worktree release '<custody-id>' --environment '<environment-id>' --json
parang worktree list --environment '<environment-id>' --json
```

Run these on the deployment host as the database owner, with its environment
file and absolute `PARANG_DATABASE_PATH`; they are not HTTPS control operations.
The filtered path does not require the controller workspace root or access to
executor paths. Unfiltered list includes both custody types. Release returns
`outcome: requested` with an idempotent request ID, **not deletion success**.
Only verified executor drain, a matching host marker and a fenced host
acknowledgement settle `RECLAIMED`. Offline or unsafe custody remains held;
reported remote paths never authorize controller deletion. Do not apply the
legacy manual-removal workaround to environment custody. Retained custody can
block environment connection edits and removal. See
[CLI → Held review checkouts](cli.md#held-review-checkouts) for both contracts.

Unknown/unowned or legacy unmarked children, `QUARANTINED`/`PRESERVED` artifacts,
shared `.gjc` and credentials, external/session worktrees, independently owned
native-facts siblings, releases, verification fixtures, backups, and review/audit
history are not targets of this new policy. Links inside a reclaimed controller
checkout are removed without following their external targets. This change does
not establish that old-server residuals have one cause or that existing storage
has been cleaned: per-attempt history, age, marker and reaper outcomes still need
separate read-only correlation; no production storage deletion is implied.

## Credentials

Set `PARANG_GITHUB_USER_TOKEN` in `/etc/parang/parang.env`. Repository webhooks
also need `PARANG_GITHUB_WEBHOOK_URL` (the public HTTPS URL of `/webhook`, which
GitHub posts to) and `PARANG_GITHUB_WEBHOOK_SECRET`: without both, turning a
repository's webhook on records the error (under the dashboard's **Webhook**
control and as `webhookLastError` in `parang repo show`) and creates no hook;
polling goes on as before. Provision the selected GJC profile's provider
credential in the service-owned registry at `/var/lib/parang/gjc-agent`, as the
`parang` service user. The registry supports either an OAuth session or a
provider API key; do not put either credential in the environment file or an
operator home directory. The worker uses that registry when launching GJC; the
control plane does not require a GJC installation or workspace directory.
For Slack ingress set both `PARANG_SLACK_SIGNING_SECRET` and
`PARANG_SLACK_BOT_TOKEN`. Discord requires `PARANG_DISCORD_PUBLIC_KEY`.
The optional review dashboard is enabled only when both
`PARANG_DASHBOARD_USER` and `PARANG_DASHBOARD_PASSWORD` are set. Use a long,
random password, keep the environment file mode `0640` and owned by
`root:parang`, and never put these credentials in a repository or a reverse
proxy configuration committed to source. Basic authentication protects the
HTML page and every `/dashboard/api/*` request; it is not a substitute for
TLS. `PARANG_DASHBOARD_TRUST_TAILNET=true` instead serves the dashboard without
Basic authentication, whether or not those two are set: set it only with
`PARANG_HTTP_HOST` on the host's Tailscale address, since the network is then
the only access boundary. The same-origin checks still apply, and the mode never
authorizes `/control/v1`.

## Ingress

`parang repo add` accepts an optional `--id`. Without it, the daemon derives a
deterministic `github-` ID from the lowercased canonical repository slug. IDs
containing `/` are percent-encoded in dashboard API paths.

`parang repo add`의 `--id`는 선택 사항입니다. 지정하지 않으면 데몬이 소문자로
정규화한 저장소 slug에서 결정적인 `github-` ID를 생성합니다. `/`가 포함된 ID는
대시보드 API 경로에서 퍼센트 인코딩됩니다.

A durable repository that has no GitHub host binding (a database written before
host binding existed) is bound to the configured GitHub host by the first daemon
start, which then keeps running. That binding puts the repository's queued and
running reviews back in the queue, as any review identity change does; a review
that admission no longer accepts is cancelled as `review_config_changed`, and a
job that owns an unresolved publication fence is left as it is. To bind explicitly with an operator receipt
before starting the daemon, use the offline command:
`parang repo bind-host --id ID --provider github --external-id OWNER/REPO
--host HOST --operator NAME --reason REASON --receipt-id RECEIPT`. `HOST` must
exactly match the configured GitHub host (`github.com` for `api.github.com` or
no `apiUrl`, otherwise the host of `apiUrl`); so must `--publisher-host` of
`parang repo attest-publication` below. This command does not contact
GitHub or start publication work. It refuses an already-bound repository. For
an unresolved fenced legacy publication, it changes only the NULL host binding
and appends the operator receipt; the publication fence, job state and policy
remain unchanged. Binding the host does not attest publisher identity or settle
the POST. Without an unresolved fence, the command retains its ordinary
active-work safeguards.

`parang repo recovery-list` shows bounded exact candidates for unresolved
fenced publications missing a stable publisher account ID, including rows with
a historical login or v1 receipt. It exposes the marker, `postFencedAt`, host,
login and original v1 receipt references; it neither inspects GitHub nor infers
publisher identity. Each JSON response contains up to 100 `candidates` and a
`nextCursor`. To continue, copy the opaque value exactly into
`parang repo recovery-list --cursor CURSOR`; repeat until `nextCursor` is null.
Pages are ordered by the binary action ID, not fence age, and include already
attested and unattestable candidates. A cursor remains usable if its anchor is
settled or otherwise leaves eligibility. This is not a snapshot: newly eligible
rows sorting before the cursor require a fresh scan from the beginning. Listing
does not change fences or receipts. Independently verify historical account ID evidence before
using `parang repo attest-publication`. The account ID is a canonical positive
decimal string scoped to the exact publisher host, not a login or token identity.
Do not infer it from a current login/token or an empty GitHub review list.

Supply the exact listed intent/action, identity digest, action key, body digest,
target and protocol, plus `--marker`, `--post-fenced-at`, `--publisher-user-id`,
historical `--publisher-login`, exact `--publisher-host`, `--operator`, `--reason`,
`--evidence-reference` and a unique `--receipt-id`. Copy `--legacy-receipt-id`
and `--pre-post-receipt-id` exactly when their listed references are non-NULL;
omit them when NULL. Do not normalize the listed fence timestamp. The append-only
v2 receipt references v1 evidence without changing or backfilling historical rows.
It changes no fence/action/job state and authorizes read-only reconciliation only.
Neither recovery command posts a review, infers absence, or retries publication.
Ordinary reconciliation still requires the current authenticated stable account ID
and exact host to match; unknown IDs or protocol remain inconclusive. An explicit
`PARANG_GITHUB_USER_LOGIN` pin remains an admission guard: update it after an account
rename, even though the stable account ID is unchanged.

A migrated, never-fenced intent with no stored publisher ID is not an attestation
candidate. A same-epoch runtime retry may reuse it only after exact source/identity
checks and fresh authentication for the repository's configured host. If historical
login/host provenance is absent, the retry appends a pre-POST binding receipt for the
current account; it leaves those historical fields and the immutable publication
payload unchanged. This also applies to an exact released-but-unfenced native retry:
the stable ID is sealed transactionally with its authorized rearm before any POST.
Fenced intents are never repaired from current credentials and still require the
exact-fence operator attestation above.

저장소 호스트 바인딩이 없는 기존 데이터베이스는 데몬이 처음 시작할 때 해당
저장소를 설정된 GitHub 호스트에 바인딩하고 계속 실행합니다. 이때 그 저장소의
대기 중이거나 실행 중인 리뷰는 다른 리뷰 식별자 변경과 마찬가지로 다시 대기열에
들어갑니다. 승인 조건을 더 이상 만족하지 않는 리뷰는 `review_config_changed`로
취소되며, 미해결 게시 펜스를 소유한 작업은 그대로 둡니다. 데몬을 시작하기 전에 운영자 기록과 함께
명시적으로 바인딩하려면 `parang repo bind-host`를 실행합니다.
지정한 `HOST`는 설정된 GitHub 호스트(`api.github.com`이거나 `apiUrl`이 없으면
`github.com`, 그 밖에는 `apiUrl`의 호스트)와 정확히 같아야 합니다. 이 명령은
GitHub에 접속하거나 리뷰를 게시하지 않으며, 이미 바인딩된 저장소는 변경하지
않습니다. 미해결 게시 펜스가 있는 경우 NULL 호스트와 운영자 감사 기록만
추가하고 게시 펜스, 작업 상태 및 정책은 그대로 보존합니다. 호스트 바인딩은
게시자 신원을 확인하거나 POST 결과를 확정하지 않습니다.

`parang repo recovery-list`는 안정적인 게시자 계정 ID가 없는 미해결 펜스의
정확한 후보를 표시하며, 과거 로그인 또는 v1 기록이 있는 행도 포함합니다.
marker, `postFencedAt`, 호스트, 로그인 및 원래 v1 기록 참조를 표시할 뿐
GitHub를 조회하거나 게시자 신원을 추론하지 않습니다. 보존된 증거로 과거
계정 ID를 독립적으로 검증한 후에만 `parang repo attest-publication`을 사용합니다.
계정 ID는 정확한 게시자 호스트 범위의 정규 양의 십진수 문자열입니다.
현재 로그인/토큰 또는 빈 리뷰 목록으로 과거 ID를 추론하지 마십시오.

목록의 정확한 intent/action, identity digest, action key, body digest, target,
protocol과 함께 `--marker`, `--post-fenced-at`, `--publisher-user-id`, 과거
`--publisher-login`, 정확한 `--publisher-host`, `--operator`, `--reason`,
`--evidence-reference`, 고유한 `--receipt-id`를 지정합니다. NULL이 아닌
v1 참조는 `--legacy-receipt-id`, `--pre-post-receipt-id`로 정확히 복사하고,
NULL이면 생략합니다. 펜스 시각을 정규화하지 마십시오. 추가 전용 v2 기록은
v1 증거를 참조하며 과거 행을 변경하거나 ID를 역으로 채우지 않습니다.
펜스/action/job 상태를 바꾸지 않고 읽기 전용 조정만 허용합니다. 두 명령은
리뷰를 게시/재시도하거나 부재를 추론하지 않습니다. 일반 복구는 현재 인증된
안정적 계정 ID와 정확한 호스트가 일치할 때만 GitHub를 읽으며, ID나 protocol이
불명확하면 inconclusive 상태를 유지합니다. 명시적인 `PARANG_GITHUB_USER_LOGIN`
핀은 계속 admission guard이므로 계정 이름 변경 후에는 ID가 같아도 핀을 갱신합니다.

```sh
# On the deployment host. From another machine, first export PARANG_CONTROL_URL
# and PARANG_CONTROL_TOKEN (see docs/cli.md).
parang repo add example-owner/example-repository --id example-owner/example-repository --json
parang repo update example-owner/example-repository --use-webhook true --json
```

GitHub delivers to `PARANG_GITHUB_WEBHOOK_URL`, the URL the daemon registers on
each hook: every path the listener does not otherwise route goes to the GitHub
webhook handler, so `/webhook` is a convention, not a fixed route. Discord and
Slack use `/ingress/discord` and `/ingress/slack`. The daemon provisions configured repository webhooks at
startup. With a repository's webhook on, a pull request event or a check suite
or check run event (debounced 10 seconds) for a requested pull request queues
its review as soon as GitHub reports its CI passed, without waiting for the next
poll. Restrict the reverse proxy to HTTPS and expose `/metrics` only to the
monitoring network. Publish `/dashboard` only through that HTTPS proxy, with
the proxy forwarding the original host and origin. The dashboard is an
inline, dependency-free board; it polls bounded status data and provides
review priority, cancellation, and per-environment lane/dispatch-priority controls
under Settings → Review compute environments (Overview → Manage workers). Leave both dashboard
variables unset, and `PARANG_DASHBOARD_TRUST_TAILNET` off, when the operator UI
is not required.

The Reviews tab's **Review executions** table reads durable `review_runs`, not
the legacy controller-session store. It pages through the selected time range by start time
(newest first by default), with 50, 100 or 200 attempts per page. Each row
shows its repository's `owner/name`, exact-attempt
start/finish timestamps, safe outcome summaries,
and verified GitHub review links. Times are rendered in the browser's local time
zone; missing terminal timestamps remain explicitly unrecorded. COMMENT reviews
are not approvals, and execution completion alone is not publication proof.
The visible tab polls every five seconds; a refresh failure preserves prior rows
with a stale-data warning. `GET /dashboard/api/sessions` returns a page or an update for its exact attempts.
After upgrading from 0.5.5, reload open dashboard tabs in the browser; the old
inline client expects an array and the Reviews Refresh button cannot replace it. Both Reviews and Overview stop running work through
`POST /dashboard/api/cancel` with required `{jobId, attempt}`. An omitted or invalid
attempt is rejected with 400; a stale attempt returns 409 without changing work.
Overview cancels waiting work separately through `POST /dashboard/api/cancel-queued`
with `{jobId, queuedAt, afterAttempt}` from the displayed card's `cancellation`
target. This succeeds only while that exact queue timestamp and last attempt
number remain current and the job is still unclaimed. A claim or retry invalidates
the old target, including a retry that returns the same job to the queue. Refresh
and confirm the current card after a conflict; neither endpoint accepts an
unfenced job-only cancellation. Both require the existing authentication and
same-origin checks. The legacy session-cancel HTTP route is removed. Chat
`cancel <job-id>` stops a queued or running review job as Stop does (recorded as
`cancelled_by_chat`); a running review whose POST is already fenced cannot be
stopped, and chat answers that it is posting its review now. Chat
`status [job-id]` lists the queued and running jobs. CLI cancellation uses the same
attempt/queue-fenced controls: on the host directly against the database, and
from another machine through authenticated `POST /control/v1`.

The machine endpoint is enabled only when `PARANG_CONTROL_TOKEN` is set; an
explicit empty token is invalid, and the daemon refuses to start unless the
token is at least 32 printable ASCII characters without spaces. Use a separate long random token and restrict
`/control/*` at the proxy/firewall. Browser Origin requests are rejected. There
is no dashboard-auth or trusted-tailnet bypass. Every remote CLI connection requires
authenticated HTTPS, including loopback; an untrusted local UID can capture a bearer
by occupying a stopped daemon's HTTP port. HTTP is rejected before any token is sent.
Use a trusted HTTPS reverse proxy or configure both `PARANG_TLS_CERT_FILE` and
`PARANG_TLS_KEY_FILE` on the existing daemon listener before startup. Private CAs
use `PARANG_CONTROL_CA_FILE` on clients; certificate and hostname checks cannot be
disabled. Protect the server key, and retain verified TLS inside SSH tunnels.
On the deployment host the CLI needs none of this: without `--endpoint` or
`PARANG_CONTROL_URL` in its shell, it reads the units' environment file
(`PARANG_ENV_FILE`, default `~/.config/parang/parang.env`) and runs each control
command against `PARANG_DATABASE_PATH` itself, refusing a database whose schema
is not its own rather than migrating it. Remote CLI clients need no SQLite or
GitHub credentials and never open the database. The explicit offline
`repo bind-host`, `repo recovery-list`, and `repo attest-publication` recovery
commands open the configured local SQLite database. They require `PARANG_DATABASE_PATH` and load
`PARANG_CONFIG_PATH` (default `/etc/parang/config.toml`); opening the database may
create or migrate its schema, while binding and attestation write audited evidence.
Direct TLS transport ignores inherited proxy variables. `parang --help` and nested
help work without production environment variables. Use `--json` for agents and
read domain outcomes as well as exit codes. There are no automatic mutation
retries, transport request-id deduplication, or wait/watch commands.

If the latest request and CI observations share a timestamp but disagree on
the head, `review status` reports `ambiguous_head` with null `observedHead.sha`
and `currentJob` rather than guessing their order. Historic jobs without a bound
GitHub host have a null `pullRequestUrl` until their repository is bound, which
the next daemon start does.

For a user-local executable, run `bun run install:local --prefix "$HOME/.local"`
from a dependency-installed checkout, then put `$HOME/.local/bin` and Bun on PATH.
This copies runtime sources/assets and production dependencies; it does not deploy,
restart services, publish a package or require privileged installation. Existing
paths are refused; upgrades use a fresh prefix. Bun 1.4.0 or newer is required by
the bundled GJC review engine; CI pins 1.4.2.
Use `parang config validate <path>`, `parang daemon`, and `parang review-worker`
outside the checkout; these remain local entrypoints. Operational commands run
on the host as described above, or through the authenticated daemon from another
machine. See the README for installed examples.

`parang review list --state RUNNING` and `--state QUEUED` filter durable jobs before
`--limit`/`--offset` pagination. `parang review status <PR URL>` is read-only local
evidence: no GitHub access check, registration, request or remote-head refresh.
Its observation timestamp/source and `local_observation_not_live` freshness must
not be interpreted as a live remote head guarantee. History paging never changes
the selected current-head job. A completed job is not proof of publication; inspect
native attempt/publication evidence. Missing private and nonexistent PRs cannot be
distinguished without a remote access check, which this operation never performs.
`parang env list` / `show <id>` reads saved environment observations without
connecting. `parang env update <id> <revision> --lanes <0..32>` changes only that
environment's saved capacity; zero drains that environment, not the installation.
Read its latest revision before each action. Full Local/SSH commands, sparse
connection updates, verified key pinning and examples are in
[CLI → Compute environments](cli.md#compute-environments). The CLI and dashboard
use the same revision-fenced operations; there is no current `runtime concurrency`
command.

The daemon never creates or changes repositories from `config.toml`; a removal
and every policy edit survive restart. At start it recomputes each row's review
identity (repository settings, normalised GitHub host and bundled review policy)
and puts queued and running work bound to an older identity back in the queue
under the current one, as a settings change does; work that admission no longer
accepts is cancelled. Such a review, manual or of an unlisted repository too, is
claimed only once CI of its head has been read under the current identity: each
CI pass (at startup and on every polling cadence) first reads up to 25 such
heads, highest priority first. Writing the same host
differently in `apiUrl` (omitted, `https://api.github.com`, a trailing slash)
does not change any identity. A repository row records two facts: listed (shown by `repo list` and the
dashboard) and `enabled` (automatic reviews on). Only automatic paths (open-PR
polling, completed-review discovery, latest-head admission, webhooks, chat) read
them; claim, worker, publication preflight and fence, retry and reconciliation do
not. `repo update <id> --enabled false` and `repo remove` therefore stop only
future automatic admission: queued and running reviews continue (use the review's
Stop), manual reviews still work, and neither changes the review identity. Both
also turn the repository's webhook off; `--enabled true` does not turn it back
on (use `--use-webhook true`). A
closed pull request still ends its queued and running reviews:
`request_not_active` when the CI refresh sees the closure (with **Require passed
CI** on), `pull_request_closed` when the worker running the review sees it first.
Completed-review discovery and webhooks, which also end them as
`pull_request_closed` in a repository that is on, do not read a repository that
is off or removed. Completed-review discovery also re-reads a non-manual
`pull_request_closed` job's ended pull request until a verified observation
whose pull request read began after the job finished is recorded. A snapshot row
alone never retires this terminal discovery seed: a terminal snapshot recorded
before the job finished, or a legacy row whose `observed_at` is storage write
time without verified GET-start provenance, cannot suppress the re-read.
Discovery captures `observedAt` before the GET and records verified observations
as `review.completed_state_observed` or `review.completed_not_resolved` audit
evidence. A terminal observation (merged, or stale `closed`, `merged` or
`merged_with_fix`) retires the non-manual closed seed across heads; other
observations match the job's head. That snapshot read has its own bounded
budget, separate from the closure probe, and stops on worker shutdown. `repo
remove` keeps history and requests known webhook cleanup; webhook intent can
remain pending until the normal reconciliation loop succeeds. `repo add` (or the
dashboard add form) lists a removed repository again with the same id, settings,
identity and history, with automatic reviews on (on the dashboard, as its
**Automatic reviews** box says); its webhook stays off until
`repo update <id> --use-webhook true`. A manual review (`review request`, dashboard **Queue
review**) of a repository with no row creates one once from GitHub metadata with
the `repo add` defaults, not listed and with automatic reviews off; a pull
request GitHub reports as not found is a usage error (dashboard 400).

Overview's **Updated** row has two right-aligned toggles: **Top 5 / All cards**
and, to its right, **Newest first / Oldest first**. Each status column is sorted
independently by the card's recorded `updatedAt` activity timestamp, not by the
API response time or worker heartbeat. Equal timestamps retain their incoming
order and absent timestamps stay last in both directions. Under **Top 5** (the
default) a column shows only its first five cards in that order and ends with
`+N more` when it holds more; column counts and the metrics still count every
card. This includes **In progress**: the **Stop** button of a sixth or later
running review is reachable only under **All cards**. Both choices are local to
the open page and survive polling/tab changes; a full reload starts folded and
newest-first. Toggling either does not make a request, change priority,
overwrite edited compute-environment settings, or replace a refresh error with a
success message. Worker scheduling remains unchanged.
Activity uses the displayed request/job/run, CI status transition, submitted
review, publication event, or operator stop. Repeated unchanged observations and
heartbeat renewals do not make a card newer. A merged card uses first recorded
merge observation, not an upstream merge time. Priority-only edits do not have a
durable event timestamp and therefore do not move a card by time; reconciliation
cards retain their publication fence time until stronger event evidence exists.

To drain an environment, set its configured lanes to **0** or disable it in
Settings → Review compute environments, or use
`parang env update <id> <revision> --lanes 0`. Read `env show <id>` first and
reload after each change: stale settings revisions conflict. **Local at zero
only drains Local; SSH environments can still start reviews.** Record each
saved setting and drain every environment to stop starts installation-wide.
Eligible PRs, manual requests and Retry remain queued when no capacity is
available. Already-claimed work drains without cancellation; a disconnected or
unresolved execution retains its reservation until reconciled. This is not a
publication kill switch. Discovery, CI, webhooks, reconciliation and cleanup
continue. Restore the recorded enabled/lanes values with fresh revisions to resume.

Local is built in and cannot be removed or given SSH settings. Fresh databases
configure it for **3 lanes**; upgraded databases require explicit confirmation
(see [cutover](#compute-environment-cutover)). Missing local provider/preset or
sandbox readiness blocks only Local. A lane is one whole PR review, not a critic.
Configured lanes are desired capacity; online lanes need fresh compatible,
reconciled readiness (SSH also needs a verified pinned host key); available lanes
subtract running, reserved and unresolved work. Offline limits are not usable
capacity. Higher environment priority chooses among eligible executors; queued
review priority orders PRs. Neither bypasses holds or preempts running work.

`env list --json` reports `admissionHold` separately from saved lane limits.
The installation-wide `update`, `local_confirmation` and migrated `operator_pause`
holds force available capacity to zero without rewriting those limits. Editing a
lane does not release a hold. Update completion releases only `update`.
`env confirm-local <revision> <lanes>` clears only Local confirmation; add
`--resume-admission` only to explicitly release a migrated operator pause too.
Confirmation does not prove executor readiness. There is no current global
concurrency editor, `/dashboard/api/concurrency` endpoint or `runtime concurrency`
command; `maxConcurrentReviews` in TOML remains ignored with a warning.

An explicit dashboard/chat stop applies to the head that was stopped: that head
stays in **Inactive** and is not run again until the operator uses **Retry** or
requests a review of the pull request again (a manual request releases the stop
as Retry does); **Hide stopped card** only removes the card. A new head of the same pull request
(a new commit or a force-push) is reviewed by the usual automatic path, and the
card then follows that head; a later Stop or Retry on the pull request
supersedes the earlier stop. Hiding only removes the card from the dashboard; it
preserves the stop, request history, and published reviews. The
dismissal survives restarts and applies to that stop, not a later stop after an
explicit retry. `POST /dashboard/api/dismiss-stopped` requires the displayed
card's `jobId` and `stopToken`; a stale stop identity is rejected with HTTP 409.
A hidden job can still be explicitly retried through
`POST /dashboard/api/retry` with its `jobId`. Polling, CI changes, policy
refreshes, and daemon restarts do not clear the stop or run the stopped head.
Prior completed-review evidence for the stopped head is retained but does not
hide the stopped card. Retry observes the
current GitHub head, description and repository policy, then atomically releases
that stop and queues a new manual attempt. Failed validation leaves the stop
intact; repeated clicks cannot admit duplicate attempts.

**Retry** is not limited to stopped reviews. It applies to every review that is
neither live nor published: a failed review (any completion code,
including `runtime_failure`, `publication_absent` and a deadline failure), a
cancelled one (`claim_cancelled`, `request_not_active`, `pull_request_draft`,
`pull_request_closed` once the pull request is open again, `review_config_changed`,
`controller_policy_changed`), and a queued one still waiting out a deferral.
`parang review retry <job-id>` works for any of them, manual or automatic. The
dashboard's Retry button is on the review's card, and a failed or cancelled
review keeps a card when it is manual, or when it is automatic and its GitHub
review request for that head is still open; an automatic one whose request is
gone has no card, so request the pull request again with **Queue review**
instead. The button and `parang review retry
<job-id>` do the same thing: observe the pull request on GitHub and queue a
fresh manual-authority attempt at its current head, which the worker claims at
once. Required CI is recorded but not waited for, because the attempt is the
operator's own request. A retry is refused, queuing nothing, when a review of the
pull request is queued or running (`terminal`), when it was already published for that head and
request (`blocked_publication_committed`), when a rollback cancelled it because
its head was published before the rollback (`blocked_published_before_rollback`;
use **Queue review**), while a review POST for the head it
would review is unresolved (`blocked_publication_unresolved`), or when the pull
request is closed or merged (`blocked_closed`); the dashboard answers 409 with
the reason as `error` and the code as `code`, and the CLI exits 4 (`CONFLICT`)
with the same reason. A Retry that cannot read the pull request on GitHub is
answered like **Queue review**: 429 on a rate limit, 400 when the pull request
is missing or not accessible, 503 when local storage is busy, and otherwise 502
with a diagnostic id that the daemon log records. While a pull request
is closed, its failed or cancelled manual review has no card; after reopening,
run it again with `parang review retry <job-id>` or a new review request. The same 409 /
`CONFLICT` with `blocked_stale` means the pull request's current state did not
admit an attempt, for example because a stop was recorded or released while the
retry was in flight. A retry is refused only while a review POST of the
same head is unresolved (`POST_FENCED`, `AMBIGUOUS` or `RECONCILING`), since
only then could a second review be posted; an unresolved POST on an older head
of the pull request does not refuse a manual review of the current head.

Reconciliation settles an unresolved POST once it can read the account's
reviews of the pull request (a review by a deleted account, listed with
`user: null`, is not the account's and does not hold it up). It cannot settle
one while the authenticated account differs from the account that made the POST
(the token was switched to another account) or while the read keeps failing.
For that case the operator has an explicit escape: check the pull request on
GitHub first, and if no Parang review was posted for that head, retry with the
confirmation. The card of such a review shows Retry behind a confirmation
dialog ("Check the pull request on GitHub first. If no Parang review was posted
for this head, retry; if one was posted, this posts a second one."), which sends
`POST /dashboard/api/retry` with `{jobId, unresolvedPost: true, headSha}` (the
card's head); the CLI form is `parang review retry <job-id> --unresolved-post`,
which confirms the head of the pull request's newest attempt (also when given an
older job id of the pull request). If GitHub's head is no longer the confirmed
one, nothing is settled or queued (`blocked_head_changed`); a plain Retry (or
Queue review) reviews the new head. The settled run is not notified as failed,
since the retry is queued with it. Only review-channel POSTs are settled, and a failure to record the
settlement is reported with its cause. Without the confirmation
the refusal stays (`blocked_publication_unresolved`, and the CLI message names
the flag). On confirmation, in the same transaction as the retry, every
unresolved POST of that head is marked `ABSENT`, its intent and owner run end as
`publication_absent`, and a `publication.absent_confirmed_by_operator` audit
record names the action, job, head and previous state; then the retry is
queued as usual. If a review had in fact been posted, the retry posts a second
one.

A manual review request (dashboard **Queue review**, `parang review request`,
or chat `review <PR URL>`) is an explicit operator action and always starts a new review, even of
a head whose review was already published and whether or not its base or
description changed, unless a review of the pull request's current head and base
is already queued or running. Then it queues nothing and answers with that review: dashboard 200
`{status: "live", jobId, jobState, message}`, CLI exit 0 with `outcome: "live"`
and `jobId`. Two clicks in a row therefore queue one review. A queued automatic
review of that head is the exception: the request takes it over as the same job
(manual authority, so it no longer waits for required CI) and answers
`accepted`, as it does for a queued review waiting out a deferral. A queued or
running review of an older head or base is replaced by the new one. A new review is
dashboard 202 `{status: "accepted", jobId, message}`, CLI exit 0 with
`outcome: "accepted"`; it also releases the pull request's operator stop, as
Retry does. Only three reasons refuse a request, queuing nothing: the pull request
is closed or merged (`closed`), a review POST of the requested head is
unresolved (`publication_unresolved`), as for a retry, or the pull request
changed while it was being read (`stale`). Each refusal is dashboard 409 with
`{status, code, error}` and CLI exit 4 (`CONFLICT`) with the same message. Whether
the repository is listed or has automatic reviews on does not matter to a retry.
When GitHub cannot be read the dashboard answers as above: 502
`{error, diagnosticId}`, 429 on a rate limit, 400 when the pull request is
missing or not accessible, 503 when local storage is busy; the CLI exits 1
(`FAILED`) with a `diagnosticId`. Nothing is queued and a stop stays in place. A
refusal is 409 `{error, code}` (CLI exit 4, `CONFLICT`), a malformed request 400,
and a failure to record an unresolved-POST confirmation 500 with its cause. An
unknown job is 404 / `NOT_FOUND`. A retried run that fails again stays failed with the Retry
button; nothing runs it again until the operator retries it or the reviewer is
requested anew. Apart from this explicit operator action, failed model
executions are not retried automatically, with bounded exceptions: a review
whose analysis fails before the POST (`review_analysis_failed`, see "Recovery and
rollback"), that exceeds its deadline, or whose publication check fails before a publication
intent exists (for example a configured login pin that no longer matches the
token's account, `publication_prepost_transient`), or whose read of the pull
request at admission or after the analysis fails with a transient GitHub error
such as a 502 or a timeout (`github_unavailable`), is deferred and run again
until its evidence has had three such runs, and then fails visibly with that
code and the Retry button. A run stopped by its deadline waits 60 seconds
before it runs again, including when the deadline fires during post-result
verification or publication preflight; a publication intent deferred under its
own budget without a deadline expiry keeps its own retry time. A
failed publication check or GitHub read waits 60 seconds, so its three runs span
a few minutes. A finished analysis is not kept across such a
deferral: the next run analyses again. A failed analysis is reported with its
own error, never with a GitHub read error after it. A failure before the intent counts against this bound even when an
earlier run of the same evidence deferred its publication intent; only an
intent deferred by the current run takes the deferral under its own budget. A GitHub rate limit (`github_rate_limited`, on any of these reads) or an unavailable GitHub identity
waits out its gate instead, and a publication deferred after its intent exists
has its own budget of three (`publication_retry_exhausted`).

## Releases

The steps and the files they need are in the [README](../README.md#releases).
Publishing a release is not a deployment: nothing here runs `parang update`,
restarts a service or changes a worker. Update hosts separately, as described in
[Updating](#updating).

There is one publisher. `publish X.Y.Z` pushes the annotated tag with the
operator's login, and the tag starts the `Release` workflow, which creates the
GitHub release. Do not run `gh release create` by hand: the workflow refuses a
release that does not record the promotion. GitHub starts no workflow for a tag
that another workflow pushed with the default Actions token, so the tag has to
come from the operator.

A tag cannot change while the workflow publishes it, or later. The active
repository rule `Release tags are immutable` forbids updating and deleting `v*`
tags and has no bypass, not even for administrators. A second rule lets only
administrators create them. Keep both: the workflow checks the tag once and then
relies on them. The repository is public, so the jobs that only read need no
credentials for git.

The workflow guards against mistakes and interruptions, not against somebody with
write access to the repository. They could start it, and could also create a
release or push a workflow of their own without it. Only the owner has that
access.

The record of a release survives the release branch. The manifest
`releases/X.Y.Z.json` is in the commit on `main`. The tag message names the
promotion, the candidate, its `develop` source and the tree. The GitHub release
carries the same values in a hidden `parang:release.v1` comment at the end of its
text; keep that line when editing the notes. Promotion squashes the candidate
onto `main`, so the released tag commit SHA differs from the candidate commit
even when the tree is identical. A `review-activation-receipt` binds both commit
and tree; after a promotion squash, deploy only after re-evaluating the target
identity for the released commit and tree and producing a new approved receipt.

Start every recovery with `watch X.Y.Z`. It needs only a checkout of the
repository, names the first unfinished step, and tells these apart:

| `watch` says | Meaning | Next |
|---|---|---|
| `pending` (exit 6) | A check, a review or a workflow is running. | `watch X.Y.Z --wait 30`. |
| `action_required` with a command (exit 5) | The step is your decision. | Run the command it shows. |
| `action_required` at `Parang review` (exit 5) | The review of this head asks for changes. | Before the merge: fix them on `develop` and prepare the candidate again, or have the same head reviewed again. At the `develop` step, after publication: land the fix on `develop` and run `backmerge X.Y.Z` again, or have the same head reviewed again. |
| `action_required`, `resume would ...` (exit 5) | A step stopped halfway and needs no new decision. | `resume X.Y.Z`. |
| `failed`, `resume would ...` (exit 1) | A workflow ended red and what it makes is missing. | Read the linked run, then `resume X.Y.Z`. |
| `failed` without a next command (exit 1) | A check is red, or a tag, release or branch contradicts the record. | Nothing is retried. Use the table below. |
| `unavailable` (exit 4) | GitHub or origin could not be read. This says nothing about the release. | Look again later. |

`published` stays true while the issues or `develop` still need something; a new
version is never the way to repair those.

| What happened | What to do |
|---|---|
| `publish` exits 1 naming `main Check`, `main Test` or `main Test (arm64)` | Wait for the `CI` push run of the commit on `main`, or rerun its failed jobs, then `publish` again. |
| `publish` or `watch` says that `main` moved past the commit | Nothing was tagged, and running it again does not help. Something other than a promotion wrote to `main`: look at what it was and decide what `main` should contain first. |
| `publish` lost its connection while pushing | Run `publish` again. It finds the tag, or pushes it if it never arrived. |
| The tag is on origin and there is no release | `gh workflow run release.yml --ref main -f version=X.Y.Z -f dry_run=false`. This also works after `main` moved on, and an older version does not become the latest release. |
| The workflow failed after the release was created | Run it again; it finds the release and changes nothing. |
| The `Issues` job or the `Release issues` workflow failed, or lists an issue as `fail` | The release is not affected. `gh workflow run release-issues.yml --ref main -f version=X.Y.Z -f dry_run=false` continues with what is missing. Comments already there are not repeated. |
| The `Backmerge branch` job failed | The release is not affected. Run `backmerge X.Y.Z` with your own login. The Actions token may not push a branch whose workflow files differ from those on `main`. |
| The tag is at another commit, or a draft, prerelease or foreign release is in the way | Nothing is replaced. Find out where it came from and resolve it by hand, or release the next version. |

To rehearse a release before it exists, use `rehearse X.Y.Z --scope <file>
--notes <file>`. To check a pushed tag without publishing, start the workflow from `main` with `dry_run` left on. It runs every
check with read-only access and prints the release it would create. Locally,
`publish-release X.Y.Z --dry-run` does the same.

**Issues.** An issue is concerned only when the scope file given to `prepare`
lists it under `resolved`; list partial, superseded or still unverified work
under `related` with the reason. To change that before the merge, prepare the
candidate again. After the merge the manifest is fixed, and a label withdraws an
issue until its release is published:

```sh
gh label create release-hold --description "Keep open when its release is published"   # once
gh issue edit <number> --add-label release-hold
```

A held issue is listed as `left`. Take the label off and run the workflow again
to continue, or comment and close by hand. The workflow recognizes its own
comments by a hidden `parang:release-issue.v1` line and the `github-actions[bot]`
author, so text can be edited as long as that line stays. An issue that is
reopened after the promotion is never closed again by a rerun.

**Syncing `develop`.** `backmerge X.Y.Z` makes one merge commit with the current
`develop` as its first parent and pushes it to `backmerge/X.Y.Z`. Only
`backmerge X.Y.Z --apply <commit>` moves `develop`, by an ordinary push of the
commit you name. It is refused when `develop` moved since, when CI has not passed,
or when Parang requested changes on that commit. Nothing is ever force-pushed.
Use Git 2.40 or newer for all release commands. `rehearse` uses your local date, just like `prepare`.
`resume` waits for the same version or a queued or running job in the relevant shared group (`Publish` or `Reconcile`, including `Issues / Reconcile`). Another version's backmerge alone does not block recovery. An older run without a version in its title may also cause a wait until its jobs appear. Wait for the linked run to finish and retry. This check is not a lock: avoid starting concurrent manual runs.

| What `backmerge` reports | What to do |
|---|---|
| `develop moved to ...` | Run `backmerge X.Y.Z`. It adds a new merge on top of the same branch. Review that commit; the earlier approval does not carry over. |
| `develop changed an [Unreleased] entry that X.Y.Z released` | Resolve by hand, see below. |
| `backmerge/X.Y.Z ... is left as it is` | The branch is not a sync of this release. Find out whose it is; delete it only if nobody needs it, then run `backmerge` again. |
| `The rules of develop do not allow this push` | Stop. The release stays published. Change the rule or this procedure deliberately; do not squash the branch instead. |
| `backmerge/X.Y.Z ... does not keep the rest of develop's CHANGELOG.md as it is` | The merge on the branch lost or changed other entries. Delete the branch and run `backmerge` again. If that asks for a resolution by hand because of another file, the changelog must be `develop`'s with nothing but the released entries moved out of `[Unreleased]` into the released section, and without the group headings this leaves empty. |
| `The resolution by hand leaves out these lines` | Expected for the entry you resolved. Any other line listed is later work that would be lost: correct the merge before `--apply`. |
| `backmerge/X.Y.Z ... merges <commit>, which ...` | The merge on the branch brings other commits with it. Delete the branch on origin and run `backmerge` again. If that asks for a resolution by hand, start from the tag. |
| `In a pull request to develop` | The release commit is already an ancestor. Correct the indicated version, manifest or dated section from the tag in a regular PR; preserve later edits. After a later sync, the historical manifest and dated section must still match, but never downgrade the package version. Run `watch` again after merge. |
| `Check CHANGELOG.md [Unreleased]` | Check the listed lines. Remove accidental duplicates in a normal PR, but keep deliberate repeats. This warning does not block completion. |
| The branch was squash-merged by mistake | Run `backmerge X.Y.Z` again. The files are already there, and the new merge adds the missing ancestry. |

To resolve a conflict by hand, make the merge yourself and let the tool check it:

```sh
git fetch origin --tags
git switch -c backmerge/X.Y.Z origin/develop
# When origin already has backmerge/X.Y.Z, merge origin/backmerge/X.Y.Z instead of the tag.
git merge --no-ff --no-commit vX.Y.Z   # keep develop's side of every file except the three below
# package.json: develop's text with the released version
# CHANGELOG.md: the released [X.Y.Z] section unchanged, later entries under [Unreleased]
git checkout vX.Y.Z -- releases/X.Y.Z.json
git add package.json CHANGELOG.md
git commit -m "chore: sync main after X.Y.Z" && git push origin backmerge/X.Y.Z
bun scripts/release.ts backmerge X.Y.Z
```

**Cutover.** The first release that contains `.github/workflows/release.yml`
publishes itself: a tag push runs the workflow file of the tagged commit. The
manual start is available once that file is on `main`. Versions up to 0.5.4 were
published from an operator's checkout and have no manifest; do not push or
recover their tags with this workflow.

## Updating

`parang update` upgrades the user-unit deployment ("User-service installation")
to a GitHub release by itself. It is refused on the system units, which are
upgraded by hand (see [Manual shared-database upgrades](#manual-shared-database-upgrades)).
Read [Compute-environment cutover](#compute-environment-cutover) first: crossing
schema 106 requires the fresh new-tree process, not the old launcher. Run it as
the service user. For updates already on the post-cutover side, the first
time, run it from the current source tree, the one `PARANG_SOURCE_ROOT` names
(`<PARANG_BUN_SOURCE> run src/cli/bin.ts update`): a `parang` installed from
0.1.0 has no `update`. Each update and rollback started by a 0.2.5 or later
CLI then ends by writing the launcher `~/.local/bin/parang` (next to the
stager; `PARANG_UPDATE_LAUNCHER` for another path), and an `update` that finds
nothing newer writes it too. The CLI that schedules the update decides this, so
an update to 0.2.5 started from 0.2.4 does not write it: run
`<PARANG_BUN_SOURCE> run src/cli/bin.ts update` once more in the new tree. The
launcher is a POSIX `sh` script (`systemd/user/parang` in the tree) that reads
`PARANG_SOURCE_ROOT` and `PARANG_BUN_SOURCE` from the environment file
(`PARANG_ENV_FILE`, default `~/.config/parang/parang.env`) at every run and
execs `"$PARANG_BUN_SOURCE" "$PARANG_SOURCE_ROOT/src/cli/bin.ts"`, so `parang`
runs the CLI of the deployment selected by that file and follows its updates
and rollbacks without being rewritten. A file at that path without the `# parang-launcher-v1`
line, or a link there (such as the one `install:local` makes), is not replaced:
the update reports `left ~/.local/bin/parang alone` and completes; remove it and
run `update` again to install the launcher. For an update to an approval-required
(0.6.0 or later) target, only successful completion installs or refreshes the
launcher: a refusal, failure, cancellation, rollback or rollback failure,
including recovery of a runner that died (`--status` or `--cancel`), records
its state without touching the launcher. Pre-0.6.0 targets and an explicit
`--rollback` still install or refresh it on every ending. The examples below write
`parang update`. It reads the deployment from
`~/.config/parang/parang.env` (`--env-file` for another file), not from the
shell, and uses `gh` with that user's login.

For a custom deployment file, set `PARANG_ENV_FILE` to the same path before
every launcher invocation, including rollback. `update --env-file <path>`
selects the file for that update only; it does not configure or persist the
launcher's selection. The launcher reads its selected file before forwarding
CLI arguments, so `--env-file` alone cannot correct a missing or stale selection.

The shipped `parang.service` and `parang-review-worker.service` still load
`%h/.config/parang/parang.env`. For a custom file, replace the `EnvironmentFile`
entry in **both installed user units** with the same absolute path (clear the old
entry first when using drop-ins), then run `systemctl --user daemon-reload`
before updating or rolling back. `PARANG_ENV_FILE` does not reconfigure these
units.

```sh
parang update --check               # running version and revision, latest release
parang update --dry-run             # the whole preflight; changes nothing in the running deployment
parang update                       # schedule the update to the latest release
parang update --to <newer-release-tag> # target must support schema 106 or newer
parang update --to <newer-release-tag> --activation-receipt <path> # required for every 0.6.0+ update target
parang update --now                 # refused across cutover; never bypasses remote drain
parang update --status [<id>]       # where it stands (finishes an update whose runner died)
parang update --cancel [<id>]       # before the stop begins: releases only the update hold
parang update --rollback [--backup <id>] [--now]
```

Without `--yes` it asks for confirmation, which needs a terminal (otherwise:
`No terminal to confirm on; pass --yes`). `--json` prints the result as JSON.

Every update to a 0.6.0 or later release requires `--activation-receipt <path>`,
regardless of the target checkout's contents: the approved
`review-activation-receipt` JSON from `scripts/release/activation.ts`. A 0.6.0
or later target whose checkout is missing the review policy module is refused
even when a receipt is supplied, rather than treated as a legacy release. This
includes patch releases whose policy mode and runtime digest are unchanged from
the running build; a matching digest does not replace approval of that build.
Before reserving the update, `parang update` checks the target checkout's commit
SHA, Git tree, clean working tree, policy mode and runtime policy digest against
that receipt; it revalidates the same binding from the target checkout
immediately before the switch. A missing policy module, mismatch or dirty
checkout fails without switching. The update consumes only the approved receipt;
do not ask the deploying operator for the private qualification report, record
or approval. Existing qualification requirements and the separate approval are
preserved: both are still required to produce the receipt. Rollback and
pre-0.6.0 releases need no activation receipt.

### Moving remote workers to 0.5.5

> **Historical 0.5.4 → 0.5.5 procedure only.** For the current release use
> [Upgrading from 0.5.8 to 0.5.9](#upgrading-from-058-to-059).

From 0.5.5 a worker fetches the review source from GitHub itself, and the
controller no longer sends it over SSH. Workers from before 0.5.5 cannot take
reviews from a 0.5.5 controller, nor the reverse, and there is no fallback to
the old transfer. Switch both sides together:

1. On each worker, as the account that runs the resident, install `git` and
   `gh`, run `gh auth login --hostname <host>`, and check that
   `gh api --hostname <host> repos/<owner>/<name>` works for every repository
   that worker reviews. `<host>` is the configured GitHub host, `github.com` or
   a GitHub Enterprise Server. Reading is enough. Parang uses the
   login stored in that account's home directory, not `GH_TOKEN` or
   `GH_CONFIG_DIR` from its environment, and never signs in or changes the login.
2. Record what `parang env show <id>` prints for each environment, set every SSH
   environment to zero lanes, and wait until no remote review is running,
   reserved or unresolved. Finish or stop them with the old version: the new one
   does not release unresolved ownership of the old protocol.
3. Install 0.5.5 on each worker next to the old version, for example with
   `bun run install:local --prefix <new prefix>` from a checkout of the `v0.5.5`
   tag. `parang update` is only for the controller.
4. On each worker, move away the file that the SSH connection runs: the
   `entrypoint` of the connection or, if it has none, every `parang` on the PATH
   of that account's noninteractive shell (in WSL mode, inside the selected
   distribution). While the controller finds the old version there, it starts the
   old resident again about a second after it ended, even at zero lanes.
   Then end the old resident with `SIGTERM`; it is the `review-agent serve`
   process of that account. Wait until it is gone and copy its whole runtime
   root, and the workspace root too if it is somewhere else. Version 0.5.4 cannot
   open this journal any more once 0.5.5 has used it.
5. Put 0.5.5 at the same path: a link to the new installation, or your own
   wrapper script changed to start it. Keep the path, so that the connection
   settings and the approved host key stay valid. The controller may now start
   the new resident but cannot use it yet. That is expected.
6. On each worker run `parang review-agent probe` from that path, with the
   environment variables of the SSH connection and its `--runtime-root`,
   `--workspace-root` and `--cache-root` if they are set. Without
   them it checks a different, default directory. The output must show
   `"runtimeVersion":"0.5.5"`. If it fails just when the controller starts the
   resident, run it again. A probe that finds no running resident prints the
   probing CLI's own handshake and proves only the installed version (see
   [Checking a resident after an upgrade](#checking-a-resident-after-an-upgrade)). The probe also checks the GitHub login for the
   configured host; repository access is checked by the first fetch.
7. Update the controller and go on only when it runs 0.5.5. An environment test
   that the old version answers is used up without success.
   - User units: `parang update --to v0.5.5` only schedules the update. Wait until
     `parang update --status` reports `completed`. After any other
     end, solve the reported cause and update again, or go back.
   - System units: `parang update` is refused. Follow
     [Manual shared-database upgrades](#manual-shared-database-upgrades), and keep
     the SSH environments at zero lanes until step 8.
8. Read the current revision with `parang env show <id>`, run
   `parang env test <id> <revision>`, and wait for the environment to become
   ready. A disabled environment goes offline again right after the test; there,
   `env show` must report the test under `probe` as `succeeded`. Restore the
   recorded lanes and follow one review on each enabled worker to its published
   result.

To go back, follow the steps below. On system units they work only until the
controller has migrated the database; after that there is no supported way back
to 0.5.4 (see [Recovery and rollback](#recovery-and-rollback)).

1. On user units, look at `parang update --status` first. If an update has not
   ended, stop it with `parang update --cancel`, or wait for its end if it can no
   longer be cancelled.
2. Set the SSH environments to zero lanes and wait as in step 2 above. Move the
   file away and end the new resident as in step 4. Move the current directories
   away as well, then put the copies and the old file in their place.
3. On user units, check with `parang update --check` which version the controller
   runs. If it is 0.5.5, run `parang update --rollback` and wait for its end in
   `parang update --status`. That also replaces the jobs and settings recorded
   since the update. If it is 0.5.4, leave it: a rollback would go to the version
   before 0.5.4.
4. Test each environment as in step 8 and restore its recorded lanes. Version
   0.5.4 does not show the result of a test, so a disabled environment only shows
   offline afterwards.

### Upgrading from 0.5.6 to 0.5.7

Start only after the `v0.5.7` GitHub release is published; never deploy a
candidate branch or an unpublished tag. 0.5.7 bundles GJC SDK 0.23.0 (0.5.6:
0.22.2) and migrates the database from schema 120 to 121
([In progress phase display upgrade](#in-progress-phase-display-upgrade-schema-121)).
The bundled SDK does not use or update a separately installed GJC CLI. The
controller accepts a resident only when its handshake reports exactly the
controller's runtime version and SDK version, the same environment ID and review
policy, and every required capability, including `operator-requeue-v1`. Any
difference in either direction, older or newer, leaves that resident unable to
take reviews; there is no mixed 0.5.6/0.5.7 operation. `parang update` moves
only the controller's user units, never an SSH resident, so switch the residents
by hand together with the controller:

1. Before switching, remove `google-gemini-cli` from every configured model API
   in the controller's and each worker's provider directory: SDK 0.23.0 rejects
   it. On each SSH worker, as the resident account, check that
   `gh api --hostname <host> repos/<owner>/<name>` still works.
2. Drain. Record `parang env show <id>` for every environment (enabled state and
   lanes), set every environment to **0** lanes with
   `parang env update <id> <revision> --lanes 0` (Local alone is insufficient),
   and wait on 0.5.6 until no review is running, reserved or unresolved.
3. Install 0.5.7 on each SSH worker next to 0.5.6 (for example
   `bun run install:local --prefix <new prefix>` from a checkout of the `v0.5.7`
   tag). Move away the file the SSH connection runs (its `entrypoint`, or every
   `parang` on the account's noninteractive PATH, inside the selected WSL
   distribution in WSL mode); otherwise the controller restarts the old resident
   about a second after it ends. End the `review-agent serve` process with
   `SIGTERM`, wait until it is gone, and copy its whole runtime root and a
   separate workspace root. Keep these copies for rollback. Then put 0.5.7 at
   the same path so the connection settings and approved host key stay valid.
4. First verification, on each worker. As the resident account, run
   `parang review-agent probe` from that path with the SSH connection's
   environment (including `PARANG_REVIEW_ENVIRONMENT_ID` and
   `PARANG_CONFIG_PATH`) and its `--runtime-root`, `--workspace-root` and
   `--cache-root`. The output must show `"runtimeVersion":"0.5.7"` and
   `"sdkVersion":"0.23.0"`. This proves the installed CLI; it proves a resident
   only while a `review-agent serve` process of that account is running (see
   [Checking a resident after an upgrade](#checking-a-resident-after-an-upgrade)).
5. Update the controller and continue only when it runs 0.5.7.
   - User units: `parang update --to v0.5.7 --yes` (not `--now`) only schedules
     the update; wait until `parang update --status` reports `completed` and
     `parang update --check` shows 0.5.7.
   - System units: follow
     [Manual shared-database upgrades](#manual-shared-database-upgrades): stop the
     worker, then the control plane; back up the database with its `-wal`/`-shm`
     files, GJC state, configuration and environment; put both roles on the
     same 0.5.7 build; start only the control plane, confirm the schema 121
     migration and stable startup, then start the worker.
6. Second verification, through the controller. Once the controller has
   started the 0.5.7 resident, repeat the probe of step 4: with a resident
   running it must succeed against it. For enabled Local, wait until
   `parang env show local` reports `ready` after worker startup. Local is
   checked automatically; `env test` only accepts SSH environments.
   For each SSH environment, read the current revision with `parang env show <id>`,
   run `parang env test <id> <revision>` and wait for that probe generation to
   succeed in `env show`. An enabled environment must also be `ready`; a disabled
   one goes offline again after the test.
   Restore the recorded enabled state and lanes with fresh revisions and follow
   one review on Local and on each enabled SSH worker to its published result.

Rollback keeps the controller, worker and every resident on one build and SDK:

1. Set every environment to **0** lanes and drain as in step 2. On user units,
   check `parang update --status` first; cancel an update that has not ended, or
   wait for its end.
2. On each SSH worker, move the entrypoint away, end the 0.5.7 resident, move
   its current roots away and restore the 0.5.6 copies and the old entrypoint.
   Do not run 0.5.6 against roots that 0.5.7 used.
3. Storage. User units: only if `parang update --check` shows 0.5.7, run
   `parang update --rollback` and wait for its end in `parang update --status`.
   It restores the matched 0.5.6 runtime and database backup taken by that
   update, replaces the jobs and settings recorded since, and cancels reviews of
   heads published since. System units: there is no supported rollback once the
   control plane has migrated to schema 121. 0.5.6 refuses that database, and a
   pre-upgrade database copy must not be restored as a fallback; recover forward
   with a compatible build, or restore only through a separate offline recovery
   plan with both roles stopped. Before migration (startup failed before schema
   121), keep the worker stopped and redeploy 0.5.6 for both roles. Never delete
   migration rows, admission rows or receipts to force an older build.
4. Probe each SSH worker (step 4, expecting 0.5.6 and SDK 0.22.2), check
   Local readiness and SSH tests as in step 6, then restore the recorded lanes.

### Upgrading from 0.5.7 to 0.5.8

Start only after the `v0.5.8` GitHub release is published; never deploy a
candidate branch or an unpublished tag. 0.5.8 bundles the same GJC SDK 0.23.0 as
0.5.7 and migrates the database from schema 121 to 124. Migration 122 adds the
persisted CI evaluator proof columns on `ci_snapshots` (`ci_evaluator_version`,
`rollup_state`, `ci_policy_result` and `ci_activity`); legacy rows stay readable
with NULL proof and cannot authorize new strict work until a fresh evaluator row
exists. Migration 123 adds `repositories.ci_policy_revision` and
`repositories.ci_enforcement_generation`, plus the durable
`repository_policy_wakeups_v1` and `repository_policy_wakeup_retries_v1` tables
for coalesced re-evaluation of waiting requests after a pure CI policy
relaxation without an out-of-transaction network read. A pure true-to-false CI
relaxation advances `ci_policy_revision` but not `ci_enforcement_generation` and
keeps `reviewConfigId` stable, so otherwise valid queued/running reviews are not
killed, cancelled or restarted. This deliberately narrows #90: identity changes
and CI strengthening still supersede/requeue and require fresh current-policy CI
evidence (`ciEvaluatorVersion === 1`, `rollupState === "SUCCESS"`,
`ciPolicyResult === "SATISFIED"`), while pure relaxation preserves running
reviews. The wakeup and retry rows are bounded and coalesced; invalidate them on
strengthening rather than editing them by hand. Admitted attempt identity
(`reviewConfigId`, `policyDigest`, exact head/base, request/evidence epochs) is
immutable and is not rewritten by relaxation; publication revalidation still
checks current identity/policy, host, head/base and authority, and keeps the
synchronous v2 POST fence (`fencePublicationV2`/`POST_FENCED`) and read-only
reconciliation of unresolved POSTs. Implementation references:
`src/cli/policy-identity.ts:1-75`,
`src/storage/repository-lifecycle.ts:444-591, 622-663`,
`src/storage/schema.ts:4678-4711`,
`src/storage/repository-work.ts:751-770`,
`src/runtime/production.ts:4520-4546` and
`src/workers/publication.ts:365-420`. Migration 124 adds the
immutable verified-progress execution clocks and extension decisions
([Verified-progress extension upgrade](#verified-progress-extension-upgrade-schema-124)).
The bundled SDK does not use or update a separately installed GJC CLI. The
controller accepts a resident only when its handshake reports exactly the
controller's runtime version and SDK version, the same environment ID and review
policy, and every required capability, including `operator-requeue-v1` and
`review_progress_extension_v1`. Any difference in either direction, older or
newer, leaves that resident unable to take reviews; there is no mixed
0.5.7/0.5.8 operation. `parang update` moves only the controller's user units,
never an SSH resident, so switch the residents by hand together with the
controller:

1. Before switching, keep `google-gemini-cli` removed from every configured model
   API in the controller's and each worker's provider directory; SDK 0.23.0 still
   rejects it. On each SSH worker, as the resident account, check that
   `gh api --hostname <host> repos/<owner>/<name>` still works.
2. Drain. Record `parang env show <id>` for every environment (enabled state and
   lanes), set every environment to **0** lanes with
   `parang env update <id> <revision> --lanes 0` (Local alone is insufficient),
   and wait on 0.5.7 until no review is running, reserved or unresolved.
3. Install 0.5.8 on each SSH worker next to 0.5.7 (for example
   `bun run install:local --prefix <new prefix>` from a checkout of the `v0.5.8`
   tag). Move away the file the SSH connection runs (its `entrypoint`, or every
   `parang` on the account's noninteractive PATH, inside the selected WSL
   distribution in WSL mode); otherwise the controller restarts the old resident
   about a second after it ends. End the `review-agent serve` process with
   `SIGTERM`, wait until it is gone, and copy its whole runtime root and a
   separate workspace root. Keep these copies for rollback. Then put 0.5.8 at
   the same path so the connection settings and approved host key stay valid.
4. First verification, on each worker. As the resident account, run
   `parang review-agent probe` from that path with the SSH connection's
   environment (including `PARANG_REVIEW_ENVIRONMENT_ID` and
   `PARANG_CONFIG_PATH`) and its `--runtime-root`, `--workspace-root` and
   `--cache-root`. The output must show `"runtimeVersion":"0.5.8"` and
   `"sdkVersion":"0.23.0"`. Against a running resident, the probe checks the
   same required capability set, including `review_progress_extension_v1`.
   This proves the installed CLI; it proves a resident only while a
   `review-agent serve` process of that account is running (see
   [Checking a resident after an upgrade](#checking-a-resident-after-an-upgrade)).
   0.5.8's `review-agent probe` accepts only those three root flags and has no
   `--readiness` option; passing `--readiness` fails before connecting with
   `Expected unique named --runtime-root, --workspace-root, or --cache-root values`.
   The readiness check described under
   [Checking a resident after an upgrade](#checking-a-resident-after-an-upgrade)
   is a 0.5.9 feature; see
   [Upgrading from 0.5.8 to 0.5.9](#upgrading-from-058-to-059).
5. Update the controller and continue only when it runs 0.5.8.
   - User units: `parang update --to v0.5.8 --yes` (not `--now`) only schedules
     the update; wait until `parang update --status` reports `completed` and
     `parang update --check` shows 0.5.8.
   - System units: follow
     [Manual shared-database upgrades](#manual-shared-database-upgrades): stop the
     worker, then the control plane; back up the database with its `-wal`/`-shm`
     files, GJC state, configuration and environment; put both roles on the
     same 0.5.8 build; start only the control plane, confirm the schema 124
     migration and stable startup, then start the worker.
6. Second verification, through the controller. Once the controller has
   started the 0.5.8 resident, repeat the `parang review-agent probe` of step 4
   from the new entrypoint and the same roots. With a resident running it must
   succeed against that same resident: its version and recorded build revision
   must match the probing CLI, and its SDK, environment ID, review policy and
   required capabilities (including `review_progress_extension_v1`) must match.
   When neither build records a revision, only that comparison is skipped; a
   revision known on only one side fails. A probe that finds no resident prints
   the probing CLI's own handshake and proves only the installed CLI. Ordinary
   `parang review-agent probe` remains the installed-CLI, compatibility and
   GitHub-login check; 0.5.8 has no readiness check. If the probe fails, the
   resident is left running and the fault must be recovered manually (fix the
   reported condition, or drain and stop the resident as in step 3 to switch
   it); the probe never restarts or replaces it. For enabled Local, wait until
   `parang env show local` reports `ready` after worker startup. Local is
   checked automatically; `env test` only accepts SSH environments.
   For each SSH environment, read the current revision with `parang env show <id>`,
   run `parang env test <id> <revision>` and wait for that probe generation to
   succeed in `env show`. An enabled environment must also be `ready`; a disabled
   one goes offline again after the test.
   Restore the recorded enabled state and lanes with fresh revisions and follow
   one review on Local and on each enabled SSH worker to its published result.

Durable CI policy wakeups and their retries need no manual replay: once the
control plane runs 0.5.8 it resumes due re-evaluations of waiting requests,
records bounded retries, and invalidates obsolete wakeups when CI policy is
strengthened. Do not insert, edit or delete wakeup, retry or evaluator-proof rows
to force a decision.

Rollback keeps the controller, worker and every resident on one build and SDK:

1. Set every environment to **0** lanes and drain as in step 2. On user units,
   check `parang update --status` first; cancel an update that has not ended, or
   wait for its end.
2. On each SSH worker, move the entrypoint away, end the 0.5.8 resident, move
   its current roots away and restore the 0.5.7 copies and the old entrypoint.
   Do not run 0.5.7 against roots that 0.5.8 used.
3. Storage. User units: only if `parang update --check` shows 0.5.8, run
   `parang update --rollback` and wait for its end in `parang update --status`.
   It restores the matched 0.5.7 runtime and database backup taken by that
   update, replaces the jobs and settings recorded since, and cancels reviews of
   heads published since. System units: there is no supported rollback once any
   0.5.8 migration has been applied (schema 122 or later). 0.5.7 refuses a
   database at schema 122, 123 or 124, and a pre-upgrade database copy must not
   be restored as a fallback. Redeploy 0.5.7 for both roles only when the
   database is still at schema 121 (startup failed before migration 122 began),
   keeping the worker stopped. If startup failed after schema 122 or 123 was
   committed, recover forward by restarting 0.5.8 to complete the remaining
   migrations through 124, or restore only through a separate offline recovery
   plan with both roles stopped. Never delete migration rows, CI evaluator proof,
   wakeup or retry rows, extension decisions, grants or receipts to force an
   older build.
4. Probe each SSH worker (step 4, expecting 0.5.7 and SDK 0.23.0, using
   0.5.7's ordinary `review-agent probe` without `--readiness`), check Local
   readiness and SSH tests as in step 6, then restore the recorded lanes.

### Upgrading from 0.5.8 to 0.5.9

Start only after the `v0.5.9` GitHub release is published; never deploy a
candidate branch or an unpublished tag. 0.5.9 keeps database schema 124 and the
bundled GJC SDK 0.23.0, so there is no database migration from 0.5.8. There is
still no mixed 0.5.8/0.5.9 operation: the controller accepts a resident only when
its handshake reports exactly the controller's runtime version and SDK version,
the same environment ID and review policy, and every required capability
(including `operator-requeue-v1` and `review_progress_extension_v1`). Upgrade
the controller, worker and every SSH or WSL-mode resident together to the same
0.5.9 build. `parang update` moves only the controller's user units, never an
SSH resident, so switch the residents by hand together with the controller:

1. Before switching, retain a consistent backup of the database with its
   `-wal`/`-shm` files (and GJC state, configuration and environment on system
   units). On each SSH worker, as the resident account, check that
   `gh api --hostname <host> repos/<owner>/<name>` still works.
2. Drain naturally. Record `parang env show <id>` for every environment (enabled
   state and lanes), set every environment to **0** lanes with
   `parang env update <id> <revision> --lanes 0` (Local alone is insufficient),
   and wait on 0.5.8 until no review is running, reserved or unresolved. Do not
   use `--now` to bypass remote drain or force-stop running reviews. 0.5.8 does
   not enforce the 0.5.9 exact typed drain receipt rule: for an incarnation that
   recorded a start, a receipt-less ACK or reconciliation snapshot can be
   recorded as `authenticated_drain`, so an empty slot does not prove an exact
   typed drain receipt. If termination evidence is unclear (for example a
   stalled ACK, a completed result awaiting acknowledgement, or a lost
   authorization lease), do not switch; confirm actual termination in the
   resident journal (for example a `supervisor_drained` drain receipt), not just
   the emptied slot, before switching.
3. Install 0.5.9 on each SSH worker next to 0.5.8 (for example
   `bun run install:local --prefix <new prefix>` from a checkout of the `v0.5.9`
   tag). Move away the file the SSH connection runs (its `entrypoint`, or in
   WSL mode every `parang` on the account's noninteractive PATH inside the
   selected WSL distribution); otherwise the controller restarts the old
   resident about a second after it ends. End the old `review-agent serve`
   process with `SIGTERM` and wait until it is gone. Keep the existing configured
   roots unchanged, and keep copies of the whole runtime root and separate
   workspace root from before the switch for rollback. Then put 0.5.9 at the
   same path so the connection settings and approved host key stay valid.
4. First verification, on each worker. As the resident account, run the ordinary
   `parang review-agent probe` from that path with the SSH connection's
   environment (including `PARANG_REVIEW_ENVIRONMENT_ID` and
   `PARANG_CONFIG_PATH`) and its `--runtime-root`, `--workspace-root` and
   `--cache-root`. The output must show `"runtimeVersion":"0.5.9"` and
   `"sdkVersion":"0.23.0"`. This proves the installed CLI; it proves a resident
   only while a `review-agent serve` process of that account is running (see
   [Checking a resident after an upgrade](#checking-a-resident-after-an-upgrade)).
   Do not use `--readiness` for this first verification: `parang review-agent
   probe --readiness` exists only in 0.5.9, must immediately follow `probe`, and
   requires an already running 0.5.9 resident. Without one it fails and prints
   no hello; it never starts `serve` or prints a synthetic hello. Ordinary
   `parang review-agent probe` remains the installed-CLI, compatibility and
   GitHub-login check and does not run the readiness check. The readiness check
   is used only for the second verification in step 6, never to start a
   resident.
5. Update the controller and continue only when it runs 0.5.9.
   - User units: `parang update --to v0.5.9 --yes` (not `--now`) only schedules
     the update; wait until `parang update --status` reports `completed` and
     `parang update --check` shows 0.5.9.
   - System units: follow
     [Manual shared-database upgrades](#manual-shared-database-upgrades): stop the
     worker, then the control plane; back up the database with its `-wal`/`-shm`
     files, GJC state, configuration and environment; put both roles on the
     same 0.5.9 build; start only the control plane, confirm stable startup
     (schema remains 124), then start the worker.
6. Second verification, through the controller. For enabled Local, wait until
   `parang env show local` reports `ready` after worker startup. Local is
   checked automatically; `env test` only accepts SSH environments. For each
   SSH environment, enabled or disabled, read the current revision with
   `parang env show <id>`, run `parang env test <id> <revision>`, and wait until
   that revision's probe generation is the current one and reports `succeeded`
   in `env show`. The test makes the controller connect to the new 0.5.9
   resident, starting it if needed and reconciling its journal, including for a
   disabled SSH environment with no unresolved work or replayable receipt; an
   enabled environment must also be `ready`. Only after that success, while that
   same 0.5.9 resident is running, verify actual readiness with
   `parang review-agent probe --readiness` from the new entrypoint and the same
   roots as step 4. This is valid readiness evidence only against that already
   running, same 0.5.9 resident. It skips the GitHub login check, reruns the
   full executor preparation and sandbox/provider check, matches build, SDK,
   policy, environment, capabilities and configured preset, and confirms the
   same `agentId` and incarnation across two handshakes without stopping,
   restarting or replacing the resident. Without a running resident it fails and
   prints no hello; it never starts `serve` or prints a synthetic hello. If
   readiness fails, the resident is left running and the fault must be recovered
   manually (fix the reported Git, disk, namespace/provider or build condition,
   or drain and stop the resident as in step 3 to switch it); the probe never
   restarts or replaces it. A disabled environment goes offline again after the
   test; preserve its disabled state. After both `env test` and `probe
   --readiness` succeed, restore a disabled SSH environment's recorded lane
   limit with the latest revision from `env show` (`parang env update <id>
   <latest revision> --lanes <recorded>`, without `--enabled`): this restores
   the stored limit for a later re-enable without resuming work placement, as
   the environment stays disabled. Do not restore lanes while an environment is
   blocked or quarantined: an `environment_fault` quarantine clears only after
   the pinned readiness check succeeds against the same resident (`agentId` and
   incarnation), and a failed explicit probe schedules no automatic retry.
   Restore the recorded enabled state and lanes of enabled environments with
   fresh revisions and follow one review on Local and on each enabled SSH worker
   to its published result.

Rollback keeps the controller, worker and every resident on one build and SDK:

1. Set every environment to **0** lanes and drain on the build that is running
   until no review is running, reserved or unresolved; do not use `--now` to
   bypass remote drain or force-stop running reviews. If termination evidence is
   unclear, confirm actual termination in the resident journal before
   continuing. On user units, check `parang update --status` first; cancel an
   update that has not ended, or wait for its end.
2. On each SSH worker, move the entrypoint away, end the 0.5.9 resident, move
   its current roots away and restore the 0.5.8 copies and the old entrypoint.
   Do not run 0.5.8 against roots that 0.5.9 used; restore kept runtime-root and
   workspace copies only with the matching 0.5.8 build.
3. Storage. User units: only if `parang update --check` shows 0.5.9, run
   `parang update --rollback` and wait for its end in `parang update --status`.
   It restores the matched 0.5.8 runtime and database backup taken by that
   update, replaces the jobs and settings recorded since, and cancels reviews of
   heads published since. System units: there is no supported automatic
   rollback. Stop the worker, then the control plane, retain the database and GJC
   state, and deploy a compatible build of both roles (start the control plane
   first, then the worker; 0.5.8 supports the retained schema 124 database); do
   not restore a pre-upgrade database copy as a fallback without a separate
   offline recovery plan with both roles stopped. Never delete migration rows,
   extension decisions, grants or receipts to force an older build.
4. Probe each SSH worker (step 4, expecting 0.5.8 and SDK 0.23.0, using 0.5.8's
   ordinary `review-agent probe` without `--readiness`), then check Local
   readiness and SSH tests as in step 6 of the
   [0.5.7 to 0.5.8 upgrade](#upgrading-from-057-to-058), and restore the recorded
   lanes.

Reopen or refresh dashboard tabs after the upgrade.

### Upgrading from 0.5.9 to 0.6.0

**0.6.0 is the target release for the six-axis and attribution contract; this
document is a procedure and does not claim v0.6.0 is published, deployed or
qualified.** Start only after the `v0.6.0` GitHub release is published; never
deploy a candidate branch or an unpublished tag. The integration branch keeps
database schema 124 and bundled GJC SDK 0.23.0, so it adds no database migration
from 0.5.9; reconfirm the published release's schema and SDK before switching,
and if a release adds a migration follow [Manual shared-database
upgrades](#manual-shared-database-upgrades) with the matching backup. There is
no mixed 0.5.9/0.6.0 operation: a resident is accepted only when its handshake
reports exactly the controller's runtime version and SDK version, the same
environment ID and review policy, and every required capability. Upgrade the
controller, worker and every SSH or WSL-mode resident together to the same
0.6.0 build.

0. **Pre-switch activation check — required before steps 1–5 and any switch
   action.** This preflight produces the single approved receipt consumed by
   every production switch: the manual SSH/WSL resident replacement (step 3),
   the controller and worker switch (step 5), and any later
   `parang update --to` to any 0.6.0 or later target (including a patch release
   with the same mode and runtime digest) all require that receipt first. A 0.6.0
   or later target whose checkout lacks the review policy module is refused, not
   treated as legacy. A matching runtime digest is not build approval;
   each build needs a receipt bound to its exact commit and tree. The release
   operator who holds the qualification evidence runs it from the exact build
   being switched to, before the backup in step 1 and before any lane drain,
   file replacement or update scheduling. The approved receipt it prints is the
   only activation material the switch or update consumes; the private
   qualification report, record and approval stay with that operator and are not
   required from the deployment operator. Public tag/commit/tree verification and
   the post-switch health checks below remain the deployment boundary. Existing
   qualification requirements and the separate approval are preserved, not
   replaced, by the receipt.

   ```sh
   bun scripts/release/activation.ts \
     --mode <v4/off|v4/equivalence-v1> \
     --commit <40-hex> --tree <40-hex> --runtime-digest <64-hex> \
     --record <QualificationActivationRecord.json> \
     --report <qualification-report.json> \
     --approval <activation-approval.json>
   ```

   The target flags are the actual build; the files are the qualification
   evidence. The record binds the mode, evaluated commit and tree, the build's
   runtime policy digest, the passing report's raw-byte SHA-256 and a separate
   `activationApprovalId`. The report must be for the same mode, commit, tree
   and digest, qualified on the fixed `review-luna` model, and carry `evaluation`:
   the exact scoring input (`policyVersions`, `fixtures`, `runs`, `adjudications`)
   passed to `scoreEvaluation()`. Preflight never trusts `qualified: true`
   alone. Its fixtures must match the built-in `EVALUATION_FIXTURES` specs and
   include every qualification-required fixture (`qualification: "required"`,
   `requiresCoverageExplanation`, or `qualificationAudit`); every run and
   adjudication must carry the report commit as `policySha`; and the single
   `v2-candidate` policy must be non-evaluation-only with
   `qualification.passed === true`. Each `runs` entry must also carry the actual
   binding observed for that execution: `policyHeadSha` (checkout HEAD, matching
   the report commit), `policyDigest` (the checkout Git tree digest, matching
   the report tree and never the runtime digest), `runtimeDigest` (the worker's
   runtime policy binding digest, matching the report digest), `policyMode` (the
   observed fixed policy mode, matching the report mode) and `preset`
   (`"review-low"`, the Luna operational preset, separate from the
   `"review-luna"` model label). A run missing any of these observed fields, or
   whose observed mode, tree, runtime digest, policy HEAD or preset differs from
   the report envelope and target build, is refused; runs observed under one
   mode cannot be reused for another by rewriting only the report, record and
   approval envelopes. Preflight recomputes `scoreEvaluation()` with
   the standard minimum of 3 repeats (a report cannot lower it) and refuses a
   missing, empty, malformed, unadjudicated, duplicate, failed, incomplete,
   missing-fixture/repeat, wrong-label, wrong-policy-SHA, missing/different
   per-run binding or below-qualification
   evaluation; scoring configuration errors are refusals, not crashes. The
   approval file is a separate `approved` decision bound to the same report hash
   and build; an `activationApprovalId` string in the record alone is not
   approval. The command exits nonzero with no receipt when the report or
   approval is missing (even if the runtime digest matches), when the approval
   decision is not approved, when evidence is reused from another mode, commit,
   tree, digest or preset, or when any binding differs; it changes nothing and does not
   echo raw rejection details. Exit 0 prints one JSON activation receipt bound
   to those exact values; retain it with the switch record. Do not start step 1,
   drain lanes, replace files, or schedule `parang update --to` without it. The
   receipt binds the commit SHA, Git tree, policy mode and runtime digest. Any
   later update to a 0.6.0 or later target (including a patch release whose mode
   and runtime digest are unchanged) must pass that build's approved receipt
   with `--activation-receipt <path>`, and a target checkout missing the review
   policy module is refused even with a receipt; the updater binds it at
   reservation and revalidates the target checkout's commit SHA, tree, clean
   status, policy mode and runtime digest immediately before the switch. A
   receipt for another build with the same runtime digest does not authorize the
   switch because its commit and tree must also match.
   The runner also refuses every scheduled update to a 0.6.0 or later target
   whose reservation stored no activation receipt, whether or not its checkout
   has the review policy module: it fails at startup before the holding,
   draining or stopping phases, so no service is stopped and no rollback starts
   (visible with `parang update --status <id>`). Earlier reservations for legacy
   0.5.x targets without the binding still run, and `--rollback` never needs an
   activation receipt. When the receipt is present, the runner re-verifies the
   approved checkout and policy binding before draining as well as immediately
   before the switch, so a target changed after reservation or missing its
   review policy module fails before any stop or, when changed after the backup,
   rolls back instead of switching. An update to an approval-required (0.6.0 or
   later) target that ends without completing records its state only and does
   not install or refresh the launcher, including when a dead runner is
   recovered.
   Clean status is stricter than an empty `git status --porcelain`: before
   reservation and before the switch the updater also runs
   `git ls-files -v -z` in the target checkout and refuses any tracked entry
   marked assume-unchanged (a lowercase tag such as `h`) or skip-worktree
   (`S`). Those index flags hide modified tracked content from ordinary status
   checks, so such a checkout is not verifiably clean; clear the flag with
   `git update-index --no-assume-unchanged <path>` or
   `--no-skip-worktree <path>` only after ensuring the file really matches the
   approved commit and tree.
   Because 0.5.9 has no `--activation-receipt` option, do not use its
   `parang update --to v0.6.0` for this first switch: use [Manual shared-database
   upgrades](#manual-shared-database-upgrades) on the same approved v0.6.0
   checkout. Before each controller or worker transition, verify in that
   checkout that `git status --porcelain` is clean, `git ls-files -v -z` lists
   no assume-unchanged or skip-worktree entry, `git rev-parse HEAD` equals
   the receipt commit, `git rev-parse HEAD^{tree}` equals the receipt tree, and
   the build's runtime policy digest and policy mode equal the receipt's
   `runtimeDigest` and `mode`; switch only when all match. The
   default deployment is qualified `v4/off`; enabling `v4/equivalence-v1`
   requires its own qualification, separate approval and this preflight. Neither
   `scripts/release/promotion.ts` nor `scripts/release/backmerge.ts` performs or
   carries activation: the publication fence checks only current
   `policyDigest` equality and is not qualification or activation, so an
   unapproved candidate with the same digest is blocked by this preflight;
   backmerge never propagates activation decisions or policy mode. The common
   release gate is not redesigned.

   **Promotion squash changes the commit SHA.** Promotion squashes the
   candidate onto `main`, so the released tag commit SHA differs from the
   candidate commit the qualification evaluated, even when the Git tree is
   identical. A receipt binds both commit and tree, so a candidate receipt
   cannot be used for the squash commit and its `commit` or `tree` fields must
   not be rewritten. Switching after a promotion squash requires re-evaluating
   the target identity on the released commit and tree and producing a new
   approved receipt through this preflight, preserving the existing
   qualification and separate-approval requirements. Without that identity
   re-evaluation the switch fails.

   **Generating the activation evidence.** These files are operator records
   produced from real runs, not something the preflight generates or proves by
   itself. As the trusted operator, create them outside the repository in
   private storage (for example an owner-only `0700` directory with `0600`
   files); do not commit them to a shared repository or leave them
   world-readable. Starting from the exact candidate commit, run the
   non-publishing evaluation harness against the materialized built-in
   fixtures for every qualification-required fixture for repeats 1–3, then
   collect the actual completed `RunRecord` results (including each run's
   observed `policyHeadSha`, `policyDigest` tree, `runtimeDigest`, `policyMode`
   and `preset: "review-low"`) and explicit
   `RunAdjudication` entries into the report's `evaluation` object with
   `policyVersions: [{ policySha: <commit>, version: "v2-candidate" }]`. Do not
   invent labels, drop repeats, or copy results from another commit or mode: the
   fixtures and labels are checked against the built-in specs, every run binding
   is checked against the report and target, and the runs are
   re-scored at 3 repeats. Set the report's `mode`, `commit`, `tree`,
   `runtimeDigest`, `model: "review-luna"`, `qualified: true` and the exact
   `evaluation` above, write it as `qualification-report.json`, then compute
   the raw-byte hash over the final file (for example
   `shasum -a 256 qualification-report.json`). Put that hex digest in
   `reportSha256` in both the activation record and the separate approval file,
   and give the approval file its own `approvalId` (matching the record's
   `activationApprovalId`) and `decision: "approved"` for the same mode, commit,
   tree and runtime digest. The approval is an independent operator decision,
   not a field in the record alone. This preflight checks file content and
   bindings; no new signature scheme is required or enforced here, and the
   private ownership/access control of the operator's evidence is the trust
   boundary. The switch and update consume only the approved receipt; do not
   require these private raw files from the deployment operator. The existing
   qualification requirements and separate approval remain unchanged.

1. Before switching, retain a consistent backup of the database with its
   `-wal`/`-shm` files (and GJC state, configuration and environment on system
   units). On each SSH worker, as the resident account, verify
   `gh api --hostname <host> repos/<owner>/<name>` still works.
2. Drain naturally. Record `parang env show <id>` for every environment (enabled
   state and lanes), set every environment to **0** lanes with
   `parang env update <id> <revision> --lanes 0` (Local alone is insufficient),
   and wait on 0.5.9 until no review is running, reserved or unresolved. Do not
   use `--now` to bypass remote drain or force-stop running reviews. If
   termination evidence is unclear, confirm actual termination in the resident
   journal before switching.
3. Switch every SSH/WSL resident manually; `parang update` never moves an SSH
   resident. Before each resident switch, verify in the approved v0.6.0 checkout
   that `git status --porcelain` is clean, `git ls-files -v -z` lists no
   assume-unchanged or skip-worktree entry, `git rev-parse HEAD` matches the
   receipt commit, `git rev-parse HEAD^{tree}` matches the receipt tree, and its
   runtime policy digest and policy mode match the receipt's `runtimeDigest`
   and `mode`; do not install or start a resident from another commit or a dirty
   or flag-hidden checkout. Install 0.6.0 next to 0.5.9 (for example `bun run install:local
   --prefix <new prefix>` from that same approved `v0.6.0` checkout), move away the
   file the SSH connection runs (its `entrypoint`, or in WSL mode every `parang`
   on the account's noninteractive PATH), end the old `review-agent serve`
   process with `SIGTERM`, wait until it is gone, and keep copies of the whole
   runtime root and separate workspace root from before the switch for rollback.
   Put 0.6.0 at the same path so connection settings and the approved host key
   stay valid.
4. First verification, on each worker. Run the ordinary `parang review-agent
   probe` from that path with the connection environment and configured roots.
   Expect `"runtimeVersion":"0.6.0"`, `"sdkVersion":"0.23.0"` and the current
   policy/capability set. This proves the installed CLI; it proves a resident
   only while that account's `review-agent serve` process is running. Do not use
   `probe --readiness` before a same-build resident is running; it requires an
   already running resident and never starts or replaces one.
5. Update the controller and worker through the manual shared-database path on
   that same approved v0.6.0 checkout. Because 0.5.9 has no
   `--activation-receipt` option, do not start this first switch with
   `parang update --to v0.6.0`. Follow [Manual shared-database
   upgrades](#manual-shared-database-upgrades) for both user and system units.
   Before switching each role, re-verify in the approved checkout that
   `HEAD`, `HEAD^{tree}`, clean status (including no assume-unchanged or
   skip-worktree index entry), runtime policy digest and policy mode
   match the receipt. Stop the worker, then the control plane; back up the
   database with its `-wal`/`-shm` files, GJC state, configuration and
   environment; put both roles on the same approved 0.6.0 build; start only the
   control plane and confirm stable startup and schema 124 (or the published
   release's expected schema), then start the matching worker. The updater's
   `--activation-receipt <path>` route with the same binding applies to later
   updates to any 0.6.0 or later target (including patches whose policy mode and
   digest are unchanged; a checkout missing the review policy module is
   refused), not this first switch from 0.5.9.
6. Second verification, through the controller. For enabled Local, wait until
   `parang env show local` reports `ready` after worker startup. For each SSH
   environment, enabled or disabled, read the current revision with
   `parang env show <id>`, run `parang env test <id> <revision>`, and wait until
   that revision's probe generation is current and reports `succeeded` in
   `env show`; an enabled environment must also be `ready`. Only after that
   success, while the same 0.6.0 resident is running, verify actual readiness
   with `parang review-agent probe --readiness` from the new entrypoint and the
   same roots. If readiness fails, the resident is left running and the fault
   must be fixed manually or the resident drained and switched; the probe never
   restarts or replaces it. Restore recorded enabled/lane settings with fresh
   revisions once no environment is blocked or quarantined, then follow one
   review on Local and on each enabled SSH worker to its published result.

**Policy identity, evidence and retry conditions.** The six-axis contract changes
the review policy identity/prompt digest, so controller startup reconciles each
repository to a new `reviewConfigId`/`policyDigest`. Queued and running work under
the old identity is superseded; when current-identity proof-bound evidence is not
yet available (the six-axis rotation case), the old row ends as
`review_config_changed` and does not remain claimable under the new identity. This is not a permanent stall for an open
request: the first current-identity **proof-bound** `PASSED` CI observation for the
same exact request/head/base/description (`ciEvaluatorVersion = 1`,
`rollupState = SUCCESS`, `ciPolicyResult = SATISFIED`) automatically admits
exactly one replacement job under the new identity, and repeated or refreshed
observations reuse that job rather than creating duplicates. No manual operator
Retry is needed once that evidence exists. Until it exists, the current-identity
CI gate still applies; do not insert, edit or delete jobs, snapshots, wakeups or
proof rows to force admission. Snapshot rows without proof, or written under the
old identity, never authorize new strict work. Operator Stops survive identity
rotation and block re-admission until an explicit Retry or new manual request;
a closed, draft or cleared request, or an unresolved publication fence, keeps
`review_config_changed` terminal rather than merely evidence-pending. Explicit
Retry still validates fresh evidence, current policy identity, exact head/base
and Stop/publication state; it does not bypass them.

**Historical v1 and quality boundaries.** Historical five-axis schema v1 results
and interrupted v1 checkpoints remain readable in their original shape through
history/diagnostic views only. They are not converted to v2, receive no synthetic
A6, and cannot authorize a new publication or approval; current capture, parsing
and publication accept schema v2 only. Mixed old/new workers, stale policy results and
historical approvals are not silently upgraded or republished. Static review
limits, behavioral evidence versus preference, and attribution suppression
(only `introduced_or_worsened` is publishable; `pre_existing` and
`attribution_unproven` are filtered, and all-suppressed results approve only
with complete coverage/evidence) are described in the [review
architecture](architecture.md). Prompt-contract and deterministic tests verify
protocol/plumbing, not empirical review quality; the non-publishing semantic
evaluation harness must record its own actual per-run qualification results.
This runbook does not claim those runs, a passed release gate, or a live upgrade.

Rollback keeps the controller, worker and every resident on one build and SDK.
Drain every environment, stop both roles and every resident, and never mix
0.5.9 with 0.6.0. On user units use the matching `parang update --rollback`
snapshot only when `parang update --check` shows 0.6.0; it restores the matched
runtime and database backup and cancels reviews of heads published since. On
system units there is no supported automatic rollback: stop the worker then the
control plane, retain the database and GJC state, and redeploy a compatible
matching build of both roles and all residents only under a separate offline
recovery plan; never delete migrations, receipts, fences or proof rows. Restore
kept SSH runtime-root and workspace copies only with the matching 0.5.9 build.
Historical v1 results are not revived as current publication authority.

### Checking a resident after an upgrade

Run `parang review-agent probe` as the worker account from the new entrypoint with the configured roots. When no resident is listening, this probe does not start one and does not fail for that reason: it prints the probing CLI's own handshake, which proves only the installed version and SDK. Ordinary `parang review-agent probe` exists in 0.5.8, 0.5.9 and later 0.6.0 builds and accepts only `--runtime-root`, `--workspace-root` and `--cache-root`. Use `parang review-agent probe --readiness` (0.5.9 and later 0.6.0 builds) for the actual readiness check; `--readiness` must immediately follow `probe`, and the remaining flags are the same roots as attach. Confirm that a `review-agent serve` process of that account is running before treating a successful probe as resident evidence. A running resident must match the probing CLI's version and full build revision. When neither build records a revision, the probe skips only that comparison. The runtime and SDK versions, configured environment ID, review policy and required capabilities must still match; the required capability set includes `review_progress_extension_v1`. If just one revision is known, the probe cannot verify the build and fails. An older resident without `review_progress_extension_v1` is reported as incompatible, and the controller rejects it as `agent_incompatible`. The probe never replaces a resident. Drain the worker and follow the switch procedure before stopping an old resident.

`parang review-agent probe --readiness` exists in 0.5.9 and later 0.6.0 builds and
requires an already running resident of the same build. Without one it
fails and prints no hello; it never starts `serve` and never prints a synthetic
hello. It skips the GitHub login check, reruns the full executor preparation
and sandbox/provider probe even while the resident is alive, verifies build,
SDK, environment, review policy,
required capabilities and configured preset, and handshakes twice to require
the same `agentId` and incarnation. On success it prints exactly one resident
hello JSON line. It never stops, restarts or replaces the resident: it uses its
own private `agent.probe.lock`, leaves `agent.lock` and existing resident
connections untouched, and reports a resident changed between its handshakes as
a failure. Over SSH or WSL it runs the fixed `review-agent probe --readiness`
command with a private pinned known-hosts file, a 16 KiB output limit and a
timeout of up to 300 seconds; raw stderr and provider diagnostics are not
returned. A readiness failure leaves the executor blocked or quarantined and is
recovered manually by fixing the reported Git, disk, namespace/provider or
build condition; if the entrypoint or resident is an older build, switch
it to the matching 0.5.9 or 0.6.0 build as in the upgrade steps. The probe never performs
that recovery or replaces the resident.

For local provisioning failures, read the probe's second stderr line for the failing check, path and system error code when available. A missing GJC directory requires provisioning the worker's provider directory, not changing a socket or deleting a journal. Check root ownership, socket permissions and the configured root manifest separately.

### Diagnosing a remote attempt without a result

Correlate the run ID with the reservation's claim token and the resident journal's attempt ID. Compare descriptor, environment and agent identity before interpreting timestamps; a later attempt on the same PR is not the same execution. Read the first attempt-scoped failure in the worker journal, not just the last environment observation. Check these facts separately:

- For a reservation with no descriptor, inspect `controller review preparation` events for that attempt. `stage` and `remainingMs` distinguish admission, cache lock waits, fetch and retain/pin from execution. `controller_preparation_timeout` and `controller_preparation_failed` consume the controller budget, not a supervisor retry. An ordinary fetch error consumes this bounded preparation budget; it is not evidence of an executor outage. Do not restart a healthy remote worker based on those outcomes alone.
- `controller_preparation_drain_unresolved` means a controller-side cache writer could not prove it had stopped. If the attempt still owns its undispatched claim, the controller ends it with that code and schedules no retry. If the reaper already won, `controller_preparation_timeout` remains the run outcome, including on terminal fourth expiry; any scheduled or active successor is unchanged. The late diagnosis is an audit event, not another failed run or another notification. The worker retains the repository cache lock in either case. Only that attempt owns the terminal outcome: any later job that finds the same repository's cache still held defers as `controller_repository_cache_held` with a 60-second backoff. That deferral is nonterminal and uncounted — no failure notification, no fault, and no spent preparation budget — and a job for a different repository is unaffected. Recover the held cache only after the supervised stop and native descendant verification below; unrelated caches continue normally.
- A descriptor records what was offered. A supervisor heartbeat can come from Git source preparation. Neither records a review start.
- `not_started` proves no supervised child launched; `supervisor_drained` proves physical termination. Neither receipt by itself says whether the resident recorded a result or whether logical start admission occurred. Reconciliation checks the resident's terminal record and result digest separately. An absent row (`unknown`) is not a no-result receipt.
- An `environment_fault` blocks new placement on that worker session and does not cancel healthy siblings. The quarantine survives ordinary reconnects and a coordinator restart on the same environment revision and agent; journal reconciliation or an ACK and a compatible hello never clear it by themselves; a later healthy attachment only arms a separate readiness revalidation, which clears the quarantine only after the pinned `parang review-agent probe --readiness` check succeeds against the same resident (same `agentId` and incarnation, with the full preparation and sandbox/provider probe). Automatic revalidation retries with bounded exponential backoff (1 second doubling to a 60-second cap), and a failed check keeps the session blocked with `Executor capability revalidation failed`. An explicit operator probe preempts that backoff but also keeps the quarantine until readiness succeeds, and a failed explicit probe schedules no automatic retry. The probe never stops, restarts or replaces the resident, and readiness requires the new build; a persistent readiness failure needs manual recovery. Admission requires a compatible agent, successful journal reconciliation and no unresolved quarantine. A quarantine already cleared by a successful readiness verification is not recreated from the old negative receipt on restart.
- In 0.5.9, an `authorization_expired` negative result is deferred as `review_analysis_failed`, not as an `environment_fault`; it does not quarantine the session. Its slot stays occupied until an authenticated drained ACK or reconciliation snapshot supplies the exact typed drain receipt; a receipt-less ACK or snapshot does not release it.
- A stalled agent frame write is detected after a bounded write timeout of up to 30 seconds (capped below the maximum authorization lease), not by the remaining lease, and detaches only that exact attachment as `attachment_write_timeout`, even while a poll is waiting on the write; healthy receives do not prevent it, and it does not quarantine the environment. The timeout is not shortened to the remaining lease: when 1 second remains, the resident authorization lease can expire first (`authorization_expired`), so detach before lease expiry is not guaranteed.
- `Review result rejected: commit binding (baseSha)` or `(headSha)` means the analysis returned but failed validation against that attempt's commits. `resultRejection` in the controller's attempt detail and log records the rule and, for commit binding, the field. `invalid_result` identifies other validation failures. Neither diagnosis permits publishing the result or rewriting its commits. A generic `Remote analysis process failed` without this metadata does not establish a specific cause, especially on older attempts. A later successful retry does not change that evidence.
- A matching accepted or negative result has its own receipt. The acknowledgement wait is bounded by the review abort/deadline; a stalled ACK leaves the durable receipt replayable. Drain alone is not permission to acknowledge a result, publish, retry, or delete a checkout. Inspect custody separately.
- For `review_session_stale`, inspect `review_execution_extension_decisions_v1` for the exact claim (`outcome`, `reason`, `producer_seq`, `milestone_seq`, `decided_at_ms`, `base_deadline_ms`, `extended_deadline_ms`) and the remote worker's `compute_attempt_progress_decision` event (`verdict`, `reason`, `phase`, `producerSeq`, `milestoneSeq`, `milestoneAgeMs`, `decisionAtMs`, `softDeadlineAtMs`, and grant/hard-deadline fields). `compute_attempt_extension_ack` confirms application (including via reconciliation); `compute_attempt_extension_state_lost` means the controller lost its monotonic grant state across a restart and preserves cancellation rather than granting again. A `stale`/`no_qualifying_progress`, `unknown`/`missing`/`producer_stale`, or no-response rejection is a bounded decision observation, not proof of a stalled or dead process; none extends the execution. `expired_decision_window` means the decision resolved at or after the 15-second cutoff and was not applied; a Local grant already recorded before the cutoff remains history but is not applied after it. An unacknowledged extension grant remains history only and does not extend the post-result publication deadline.

For an exact run with `controller_preparation_timeout`, look for its late-drain diagnosis on a read-only controller database connection. Bind `:attempt_id` to the original run ID (the old reservation's claim token), not the job ID or current claim:

```sql
SELECT subject AS attempt_id, repository_id, detail_json, created_at
FROM audit_log
WHERE reconciliation_key = 'review.controller_preparation_drain_unresolved:' || :attempt_id
  AND event_type = 'review.controller_preparation_drain_unresolved';
```

This event records when the controller learned it could not verify drain. No event does not prove drain, and a `RELEASED` descriptorless reservation is not native drain proof. For either an unresolved-drain run outcome or its late audit event, identify the affected controller review worker from the attempt journal. Stop that worker under supervision and verify its native descendants have stopped before restarting it. Check the current job and any successor before requesting another review; do not manually rewrite the settled timeout or reset its retry budget. Do not unlink the lock file, discard the cache, or release pins to bypass drain verification.

In the worker journal, filter `component=remote-review` by `attemptId`. `compute_attempt_phase` identifies the attachment and dispatch stage; compare `compute_attempt_first_failure`, `compute_attempt_first_detach` and `compute_attempt_retired` rather than assuming the last disconnect caused the failure. Lease expiry on a first event describes the then-current claim; null means there was no matching running claim. `remote review preparation failed` logs a controller `stage` of `github_identity_or_pr`, `github_snapshot`, `github_source_identity` or `controller_source` (GitHub read and controller source failures can occur before a descriptor exists), or the manager's `pre_dispatch`, `session_readiness` or `descriptor`; a preparation error without a stage is logged as `descriptor`. `compute_attempt_first_failure` carries the manager's bounded `stage` (`pre_dispatch`, `session_readiness` or `descriptor`) only for an early preparation failure, with bounded session state (`ready`, `hasChannel`, `hasHello`, `agentIncarnationMatch`, `attachment`) on `session_readiness`; the later attempt-failure form logs `phase` instead. On the resident, `agent_source_failures` in its private `attempts.sqlite` records the first source preparation failure for the exact descriptor, with a fixed kind (below) and local observation time in epoch milliseconds. These records contain no exception text or source bytes. `agent_preparation_failures`, where it exists, describes the bundle transfer used before 0.5.5. A missing diagnostic is not proof the stage succeeded, and none of these logs grants execution or publication authority.

A worker that cannot fetch the review source reports one of three kinds, shown as the attempt's first failure reason:

| Reason | Meaning | What happens |
| --- | --- | --- |
| `source_unreadable` | GitHub refused the worker's `gh` login for this repository, or there is no login. This does not say which: GitHub also answers "not found" for a private repository that the account cannot read. | The review fails at once as `remote_source_unreadable`. Run `gh auth status` as the worker's service account, check that the account can read the repository, then retry the review. |
| `source_changed` | The pull request no longer matches the admitted commits or repository. | The review is queued again after a delay, and the controller reads the pull request again first. |
| `source_failed` | Anything else, such as a network error, a rate limit, an HTTP 403 from Git without a stated reason or too little free disk space (below). | The review is queued again after a delay. Repeated failures end as `remote_prestart_retry_exhausted`. |

A repository has no size limit, so the worker protects its disk by free space instead. A preparation starts only with at least 2 GiB free on every file system that holds the runtime root, its `evidence` directory, the workspace root or the cache root, and a running one is stopped when less than 1 GiB is left. Copies kept for running reviews and held checkouts count, because they take up the same space. The shared cache gives way first: a copy that would leave less than 1 GiB is not stored, and a cached copy that cannot be used for that reason is deleted. The whole cache is deleted when less than 2 GiB is free at the start of a preparation. The same 1 GiB holds while the files of a review are checked out: a checkout that goes below it is stopped. Other reviews that are being checked out at that moment can be stopped too. A stopped checkout, or one whose files cannot be written at all, has its files removed, and only that review fails, as `pr_checkout_rejected`; the worker stays available. The checkout keeps its Git objects until you release it: use `parang worktree list` and `parang worktree release <custody-id> --environment <id>`, free more space if needed, then retry the review. Reviews that are past their checkout are not stopped. If several reviews of one worker end with `source_failed`, check `df -h` on those roots first. The cache in `source-cache` under the runtime root, or the configured cache root, can take up to 2 GiB; it may be deleted while the resident is stopped.

In [#246](https://github.com/snowykr/parang/issues/246#issuecomment-7507507091), six final v0.5.0 attempts were cancelled without a recorded start. Three had supervisor heartbeats and `supervisor_drained` (#7970, #7934, #7835); the other three had `not_started` and no heartbeat (#7969, #8026, #8196). The worker did not restart. Those records establish neither six model failures nor which transport frame, timeout or lease event came first. Historical rows are not reclassified by this fix.

### Compute-environment cutover

**Current procedure (schema 106 and newer):** do not use an old updater or the
historical scalar-concurrency procedures below to cross this boundary. The only
supported pre-cutover sources are **v0.4.0 or v0.4.1, each on schema 105**;
other 0.4.x versions are not supported sources. Older deployments must reach
one of those exact baselines with their matching historical release procedures first.
Start a fresh process from the new, installed/prepared source tree, not a launcher
that still resolves to old code:

```sh
bun run /absolute/new-tree/src/cli/bin.ts update --env-file /absolute/parang.env --yes
```

Use the service account and its Bun. The command coordinates user units; system
units require the [manual shared-database procedure](#manual-shared-database-upgrades).
The preflight checks the baseline, source and migration copy before touching the
live schema. Across cutover **`--now` and rollback are refused**. The bootstrap
uses the old scalar only to drain the old build, stops both roles before migration,
and never restores that scalar as active capacity in the new schema. Preserve a
stopped-deployment backup, matched runtime, config and provider state.

After migration, Local stays at zero and `local_confirmation` remains held.
An existing operator pause is preserved separately. Inspect before admitting work:

```sh
parang env list --json
parang env show local --json
# Use the revision just read and the intentionally chosen capacity.
parang env confirm-local <revision> <lanes> --json
# Only when explicitly resuming a migrated operator pause as well:
# parang env confirm-local <revision> <lanes> --resume-admission --json
```

For post-cutover updates, the runner holds `update` in SQLite without changing
saved environment limits, drains all outstanding execution reservations (not just
unexpired local leases), stops both roles, backs up, switches sources/stager,
starts the control plane first and then the matching worker, and releases only
`update`. Its default drain timeout is `2h`; `--now` is not proof of remote drain
and does not bypass post-cutover outstanding-execution reconciliation. Limits
edited during a hold remain saved but cannot admit work while any hold remains.
Read observed readiness/capacity after completion; registration and confirmation
are not connection or sandbox success.

After cutover migration, if a runner dies or fails in `starting`, run
`parang update --status` from
the cutover-aware tree/launcher for **forward recovery**, not old code against the
new database. It verifies target schema, clean revision/version, stager, backup
and recorded operation identities; mismatches fail closed. `update` remains held
during restart/readiness, and retryable failures remain in `starting`. Legacy
updater state must first be recovered with its original release; it cannot be
adopted by this updater. Rollback is supported only within the post-cutover side
with a matched runtime/database backup; cross-cutover rollback is refused.
Rollback still protects published heads (`published_before_rollback`); Retry
cannot intentionally repost one, but an explicit **Queue review** can.

### Manual shared-database upgrades

For a direct-checkout upgrade (user or system units), do not restart only the
control plane on new code while an old worker remains live. Schema 97 removes
the independent COMMENT permission column still read by older workers; a new
control plane migrating the shared database can break their repository reads
and pre-POST publication fences. Schemas 98–100 add immutable checkout-block
receipts, purpose-specific notices and display-only mergeability evidence; use
this same coordinated procedure through schema 100. Schema 106 also changes the
shared capacity contract; follow the cutover constraints above in addition to
this stop/backup/start ordering. Mixed-version operation is
not supported. `parang update` already coordinates the user-unit upgrade; for a
manual upgrade:

1. Record every environment's enabled state and lane limit, then set each to
   **0** lanes or disable it. Local alone is insufficient. Wait for running,
   reserved and unresolved work to reconcile. On the v0.4.0 or v0.4.1 bootstrap on schema 105
   only, use that build's old global zero control to drain; current builds use
   `env update <id> <revision> --lanes 0`. Then stop the worker first and the
   control plane second. Confirm both are
   stopped, including any direct foreground instances, before changing the
   checkout or running any new-code command that opens the shared database.

   ```sh
   systemctl --user stop parang-review-worker.service
   systemctl --user stop parang.service
   # For system units instead:
   # sudo systemctl stop parang-review-worker.service
   # sudo systemctl stop parang.service
   ```

2. Retain an offline backup of the database and its `-wal`/`-shm` files, GJC
   state, configuration and environment. Update both roles to the **same build**
   and install dependencies with `bun install --frozen-lockfile --ignore-scripts`
   using the service's Bun in its source checkout. Update the installed stager
   and service units if changed, and reload systemd after unit changes. Keep
   both roles stopped throughout; staging one role does not update the other.
3. Start **only the control plane**, confirm successful migration and stable
   startup using its status, journal and dashboard, and keep every environment
   drained. Only then start the matching worker and check its status/journal.
   After cutover inspect `env list` and explicitly confirm Local at the chosen
   capacity with its latest revision; retain any operator pause unless explicitly
   resuming it. On later upgrades restore recorded per-environment enabled/lanes
   settings with fresh revisions, then check readiness and available capacity.

   ```sh
   systemctl --user start parang.service
   systemctl --user status parang.service
   journalctl --user -u parang.service -n 50 --no-pager
   # After confirming successful migration and startup:
   systemctl --user start parang-review-worker.service
   systemctl --user status parang-review-worker.service
   # For system units, use sudo systemctl/journalctl without --user.
   ```

If migration or startup fails, keep the worker stopped and investigate; do not
start an older build against the upgraded database. There is no schema downgrade;
rollback requires the matched runtime and database backup, not an older binary
against an unproven upgraded schema.
A post-upgrade database restore needs a separate offline recovery plan with both
roles stopped: restoring a stale backup can discard later publication evidence
and cause duplicate reviews. It also discards the PR notices recorded since the
backup (schema 103): their comments stay on GitHub, and a pull request that still
waits on failed CI, or on a merge conflict with no checks, is commented on a second
time once a build with notices runs again. Never remove migration rows or receipts to force a
rollback. These steps do not deploy anything automatically.

### Preflight (historical pre-cutover updater)

> **Historical scope:** this subsection and the following runner, cancellation,
> recovery, rollback and first-upgrade subsections describe the old updater's
> scalar contract. Keep them only for matching
> old releases and their recovery records. They do not authorize current scalar
> commands, lease-only drain, automatic cross-cutover rollback, or starting old
> code after migration. Current operators must use
> [Compute-environment cutover](#compute-environment-cutover) above.

Nothing stops during the preflight and nothing in the running deployment
changes (it may clone and install the release's source tree and create the
backup directory), and any failure ends the command with its cause:

- the environment file sets `PARANG_DATABASE_PATH` and `PARANG_GJC_AGENT_DIR`;
  `PARANG_SOURCE_ROOT` and `PARANG_BUN_SOURCE` default as in the stager;
- `parang.service` and `parang-review-worker.service` are user units; an
  inactive one is reported as such and started by the update (a system
  unit of that name is refused with a pointer to the appendix);
- linger is on (`loginctl enable-linger`), unless `--foreground`;
- `gh auth status` succeeds, and the release is read with
  `gh api repos/<owner>/<repo>/releases/latest` (or `.../releases/tags/<tag>` for
  `--to`). The repository is the first GitHub URL of the `origin` of
  `PARANG_SOURCE_ROOT`, the `origin` of the tree `update` runs from, and the
  `repository` in that tree's `package.json`, so a 0.1.0 tree cloned from a
  local directory needs no setting. `PARANG_UPDATE_REPOSITORY=owner/name`
  overrides it. The release tag must have the form `vX.Y.Z`;
- the release is newer than the running `package.json` version. Without `--to`,
  a latest release that is not newer ends the command with "Up to date" (exit
  0); `--to` a release that is not newer is refused (going back is `--rollback`);
- `~/.local/share/parang/sources/<tag>` (`--source-root-dir` for another
  directory) is a checkout of the tag: cloned from that GitHub URL when missing
  (`PARANG_UPDATE_REMOTE` overrides the URL; with only `PARANG_UPDATE_REPOSITORY`
  set, the `origin` of `PARANG_SOURCE_ROOT`, or `https://github.com/<owner>/<name>.git`
  when that tree has no `origin`), reused when its HEAD is the tag's
  commit, refused when it is at another commit. Then
  `<PARANG_BUN_SOURCE> install --frozen-lockfile --ignore-scripts` runs in it.
  Its `package.json` version must equal the tag;
- `PARANG_BUN_SOURCE --version` satisfies the release's `engines.bun`;
- the release's tree contains `systemd/user/parang-stage-runtime`, and the
  installed stager (`PARANG_UPDATE_STAGER`) exists;
- the backup directory has room for two copies of the database plus 256 MiB;
- `config validate` runs with the release's code and `PARANG_GJC_AGENT_DIR`, so
  the preset is checked against the worker's profiles;
- the live database is copied with `VACUUM INTO` and the copy is migrated by the
  release's code (`db migrate-copy`), which reports the schema before and after,
  the time, `integrity_check` and `foreign_key_check`. A migrated copy that
  fails `integrity_check` is refused, and so is a migration that adds foreign
  key violations; violations already in the copy are reported, not refused.

Until both units are stopped, the live database is opened only with raw SQLite,
never with Parang's storage layer, which migrates on open.

### The runner (historical pre-cutover updater)

The update itself runs in the transient user unit `parang-update-<id>`
(`systemd-run --user --collect`), from the release's source tree. It survives
an SSH disconnect and never runs from the code it replaces. `--foreground` runs
the same runner attached to the terminal. Follow it with `parang update --status`
or `journalctl --user -u parang-update-<id>`. Its state is in
`~/.local/state/parang/update/<id>.json`.

1. **Hold:** it saves the concurrency target in the state file, then writes 0.
   The dashboard shows "Update <id> … holds concurrency at 0" while it holds
   (only from this version on: the 0.1.0 dashboard just shows concurrency 0).
   A target set on the dashboard or with `runtime concurrency set` while it
   holds is answered "Saved <n>; applied when update <id> finishes": it
   replaces the saved target (in `<id>.concurrency` next to the state file),
   concurrency stays 0, and the update restores the new value when it ends.
   Only a 0.2.0 or later control plane answers so: while a 0.1.0 one serves
   (the drain of the first upgrade, or of a rollback to 0.1.0), a target set
   then goes live and is overwritten when the update restores its saved one.
2. **Drain:** it waits until no `RUNNING` job holds a live lease (a row whose
   lease has expired does not count), at most `--wait-timeout` (default `2h`).
   On a timeout it restores concurrency and stops. `--now` skips the wait.
3. **Stop:** it stops the worker, proves that the worker and all its sandbox
   processes are gone by taking the database `flock` the worker holds for its
   lifetime, then stops the control plane. The result says when the 90-second
   stop timeout killed the worker or the control plane. With `--now`, it lists
   each review that was running and what the stop did to it: requeued (this
   version's worker), cancelled `claim_cancelled`, ended `FAILED` during the
   stop (the 0.1.0 worker: the stop's SIGTERM kills the review's processes,
   typically `runtime_failure`), its review POST fenced and left to publication
   reconciliation, killed at the 90-second stop timeout (it fails as
   `runtime_recovery` when its lease expires), or finished (it ended by itself
   during the stop). The cancelled, failed and killed
   ones are listed again under "needs Retry". In a rollback the list describes
   the database the rollback replaced, and a job the rollback cancelled is not
   listed under "needs Retry".
4. **Backup:** `VACUUM INTO ~/.local/share/parang/backups/<id>/parang.sqlite`,
   checked with `integrity_check`, with copies of the stager and `parang.env`.
   `meta.json` records the previous source root, version, commit, schema, stager
   hash, the saved concurrency and the target. Three backups of completed
   updates are kept: first the ones a plain `--rollback` steps back through
   (the backup that made the running deployment and its parents), then the
   newest others. The backup of an update that failed or rolled back is
   removed, since what it holds is what runs again.
5. **Switch:** only the `PARANG_SOURCE_ROOT=` line of `parang.env` changes, or
   is appended when the file has none (the
   previous file is kept as `parang.env.bak`), the stager is reinstalled from the
   release, and `systemctl --user daemon-reload` runs.
6. **Start:** the control plane starts and migrates; it must reach the release's
   schema and then stay active without a restart for 20 seconds. Then the
   worker must hold the database lock and stay active for 20 seconds. Only then
   is the concurrency target restored.

A failure in step 5 or 6 rolls back by itself: both units are stopped, the
database backup, the previous `PARANG_SOURCE_ROOT` and the previous stager come
back, and the old version starts with concurrency restored. Nothing can have
been posted, because concurrency was 0. A failure before that, including a
backup that fails in step 4, changed nothing yet: the partial backup is removed,
the units start again on the old version (each is started and must stay up for
20 seconds, also one that was inactive at the preflight) and concurrency is
restored (the update ends `failed`). The state ends `completed`,
`rolled_back`, `cancelled`, `failed` or, if the rollback itself fails,
`rollback_failed` (concurrency is restored in every case). An update whose
automatic rollback fails records both errors, keeps its backup and makes it
what a plain `--rollback` restores; a failed `--rollback` records only the
restore error. The runner,
and `update --foreground`, exit 1 unless the outcome is `completed`; a
scheduled `parang update` whose runner ends at its start checks (a changed
deployment, a cancel) fails with that error
too. `--status` shows the last
step, also within a phase (for example, the worker stopped or was killed and
the control plane is stopping).

The unit files themselves are not reinstalled. A release that changes them says
so in its changelog.

### One at a time, cancel, and a runner that dies (historical pre-cutover updater)

The runner and every error print a remote URL without the credentials in it
(`https://user:token@…`).

One lock, `~/.local/state/parang/update/update.lock`, serialises every update
and rollback of the deployment. A command holds it from reading the unfinished
updates through its preflight and confirmation until it has recorded its own;
the runner holds it for its whole life (it waits up to 10 seconds for it at
start). A second command or runner is refused at once with `Another update or rollback is running (<holder>)`,
and within 60 seconds of scheduling, before the runner can have taken the lock,
a command is refused with `Update <id> is starting; follow it with parang update --status`.
`--check` and `--dry-run` never take the lock. `--status` reports a running
update as `(runner active)`, and `--cancel` only asks the runner to stop: it is
refused once the update is past the drain. When the
runner starts it also checks that `PARANG_SOURCE_ROOT`, that tree's commit and
the database schema are still what the preflight saw; if not, it ends `failed`
before changing anything, and you run `parang update` again. The backup records
the schema of the copy it took.

`--cancel` works while the update is scheduled, holding or draining: the runner
starts both units again on the old version, restores concurrency and ends
`cancelled` with nothing else changed. From the start
of the stop phase it is refused; the update then ends on the new version, rolls
back, or, when the stop or the backup fails, ends `failed` on the old version.
A cancel before the runner has started,
or after it died during the drain, ends the update `cancelled` too. If
`systemd-run` itself fails, the update ends `failed` with its error at once.
With `--foreground`, a runner that exits before it finished is recovered by the
command, which names the runner's exit code in its error and exits 1 unless the
recovery completes the update.

If the runner dies (killed, host reboot), its lock is released, and the next
`parang update --status`, `--cancel` or `parang update` takes it and finishes
the work by the step the runner had reached (a cancel that was requested ends
`cancelled`): up to the backup (the stop included) it restores concurrency and
makes sure both units run on the old version; from the switch on it rolls back
to the backup; once both units were healthy on
the new version it only restores concurrency. That recovery runs in the command
itself, attached to the terminal, and can take minutes (stopping the 0.1.0 units
alone takes three); it says so when it starts. If it is interrupted, run
`parang update --status` again: it resumes from the step the recovery reached.
A plain `parang update` that did such a recovery stops after reporting it; run
it again to update.

### Rollback (historical pre-cutover updater)

> This scalar-concurrency procedure is for old builds only. Current rollback is
> post-cutover-only; see [Compute-environment cutover](#compute-environment-cutover).

`parang update --rollback` returns to the version and the database of a backup
(normally of a completed update; after a `rollback_failed` update, the backup
of that update); the backup's source tree must still exist at the commit
the backup recorded (a rollback is refused if it moved). By default it is the
backup whose update made the running deployment, recorded in
`backups/head.json`: each backup records the backup the deployment it was taken
from came from, so a rollback that restores a backup moves the head to that
one. A second `--rollback` therefore goes one update further back along the
deployment's own history, never forward into updates a rollback discarded; when
no recorded update made the running deployment (or its backup was pruned), it
is refused. `--backup <id>` picks any backup that has its `meta.json`, also one
of a discarded timeline. Like an
update it holds concurrency at 0, drains (or `--now`), stops both units and
proves the worker is gone. Then it keeps the current database as
`backups/<backup>/pre-rollback-<id>.sqlite`, restores the backup's database,
`PARANG_SOURCE_ROOT` and stager, starts the old version and restores the
concurrency target you had before the rollback.

Everything recorded since the backup is replaced, including reviews published
by the newer version. So that none is posted twice, the rollback first collects
every pull request head with a review POST that was confirmed or fenced after
the backup, together with every head an earlier rollback collected. Each
rollback appends the heads it collects that are not in it yet to
`backups/published-heads.jsonl` before it replaces the database that knew them;
the file is never pruned, because GitHub has one history and a head published
once must not run again from any restored database. The file is read before
anything stops. A torn last line (a rollback that died while appending, before
it replaced anything) is cut off and collected again; any other line that is
not a JSON record makes `update` and `--rollback` refuse, naming the file and
line. After
restoring the database it cancels every `QUEUED` or `RUNNING`
job of those heads, manual or automatic, with the code
`published_before_rollback` (shown on the card as the reason), and lists each one
in its result. Such a review is treated as published: the card offers no Retry,
and a retry is refused (`blocked_published_before_rollback`, dashboard 409, CLI
exit 4); **Queue review** is a new manual request and reviews the head again. A job of those heads that a worker stop cancelled as
`claim_cancelled` is re-coded the same way, because the 0.1.0 worker replays
such jobs at its start. Heads of jobs an earlier rollback cancelled count as
published too, so a second rollback does not run them either. Its runner runs from the tree of the CLI you started it with;
neither tree is changed by the rollback.

### First upgrade from 0.1.0

> Historical 0.1.0 → 0.2.5 instructions, not a direct route to the current build.
> Reach exactly v0.4.0 or v0.4.1 on schema 105 before the [current cutover](#compute-environment-cutover).

0.1.0 has no `update`. Clone the release from GitHub next to the current source
tree, install it, and run `update` from there; the runner then runs from that
tree as usual. The 0.1.0 tree's `origin` may be a local directory: `update`
then takes the repository from the `origin` of this clone, so no
`PARANG_UPDATE_REPOSITORY` is needed:

```sh
git clone --branch v0.2.5 https://github.com/<owner>/parang.git ~/.local/share/parang/sources/v0.2.5
cd ~/.local/share/parang/sources/v0.2.5
<PARANG_BUN_SOURCE> install --frozen-lockfile --ignore-scripts
<PARANG_BUN_SOURCE> run src/cli/bin.ts update --check
<PARANG_BUN_SOURCE> run src/cli/bin.ts update --dry-run --to v0.2.5
<PARANG_BUN_SOURCE> run src/cli/bin.ts update --to v0.2.5
<PARANG_BUN_SOURCE> run src/cli/bin.ts update --status
```

After the upgrade, `PARANG_SOURCE_ROOT` is that tree, and the update has
installed the launcher `~/.local/bin/parang`, unless a 0.1.0 `parang` is there
(the `install:local` link is left alone and reported): remove it and run
`<PARANG_BUN_SOURCE> run src/cli/bin.ts update` from the current source tree once
more. Until then run `--status`, `--rollback` and later updates that way: the
0.1.0 CLI has no `update`.

The 0.1.0 units do not exit on SIGTERM: systemd stops each of them only at its
90-second stop timeout, with SIGKILL (seen on every stop, in production too). So
the stop takes about three minutes, and the result says both units were killed.
Use the default drain, not `--now`: a review still running when the 0.1.0 worker
is stopped ends `FAILED` (its processes are killed by the SIGTERM) and needs
Retry, unless it is automatic and its review request is still open (see
"Upgrading a schema-82 deployment"). With the drain no review runs at the stop, and nothing is lost but those
three minutes.

The checks 1 and 3 to 5 under "Upgrading a schema-82 deployment" still come
first; `update` does what steps 6 to 8 of the manual procedure did. It restores
the saved concurrency at once. To run one review alone first (step 9 of the
appendix), set concurrency to 0 on the dashboard before `update`: it then saves
and restores 0, and you raise it after that review has published.

### Settings

These variables, in the shell that runs `parang update`, override its defaults
(the rehearsal uses them):

| Variable | Default |
| --- | --- |
| `PARANG_ENV_FILE` | `~/.config/parang/parang.env`. `--env-file` overrides it for that update only; the launcher still selects its file with `PARANG_ENV_FILE`. Neither changes the units' `EnvironmentFile`; configure both installed units for a custom file |
| `PARANG_UPDATE_SOURCES_DIR` | `~/.local/share/parang/sources` (`--source-root-dir` wins) |
| `PARANG_UPDATE_BACKUP_DIR` | `~/.local/share/parang/backups` |
| `PARANG_UPDATE_STATE_DIR` | `~/.local/state/parang/update`. Updater state/locks live here; post-cutover admission holds are authoritative in SQLite, not scalar state-file overrides |
| `PARANG_UPDATE_STAGER` | `~/.local/bin/parang-stage-runtime` |
| `PARANG_UPDATE_LAUNCHER` | `parang` next to the stager (`~/.local/bin/parang`) |
| `PARANG_UPDATE_CONTROL_UNIT`, `PARANG_UPDATE_WORKER_UNIT` | `parang.service`, `parang-review-worker.service` |
| `PARANG_UPDATE_REPOSITORY`, `PARANG_UPDATE_REMOTE` | the first GitHub URL of the `origin` of `PARANG_SOURCE_ROOT`, the `origin` of the tree `update` runs from, and its `package.json` `repository` |
| `PARANG_UPDATE_STABLE_SECONDS` | `20` |
| `PARANG_UPDATE_START_TIMEOUT_SECONDS` | `600` |
| `PARANG_UPDATE_POLL_SECONDS` | `2` |

## Upgrading a schema-82 deployment

> **Historical procedure:** this section targets 0.1.0 → 0.2.5 only, not the
> current compute-environment release. Its scalar controls and old worker startup
> assumptions apply only to those builds. Reach exactly v0.4.0 or v0.4.1 on schema 105 before following
> the current [fresh-process cutover](#compute-environment-cutover); do not run
> these commands against a current-schema database.

This moves a deployment of the previous release (0.1.0: schema 82, engine
launched as the `gjc` CLI) to this one (0.2.5: schema 93, sandboxed SDK review
process). A release is the tag `vX.Y.Z` on `main`; `parang --version` prints the
version and source revision (0.1.0 has no `--version`). Measured
against a file-backed database written by the previous release's own storage
code, when this section was first written (then schema 92): the forward-only
migration, the previous release's schema check, the start order and the
checkouts. Migration 93 is covered by its own migration test. The config-file
warnings and the `config validate` output were measured by running this
release's loader on a file shaped like the production one, not on the
production host. Everything else here, including the requeue at the first start
and the queries, is reasoning from the code and from tests that use
current-schema databases, not a measurement.

It covers both supported deployments. The **user units** (`systemd/user`, see
"User-service installation") run the daemon and the worker from runtimes that
`parang-stage-runtime` copies out of the checkout at `PARANG_SOURCE_ROOT`, with
settings in `~/.config/parang/parang.env`. The **system units** (`systemd/*.service`)
run the checkout at `/opt/parang` with `/usr/bin/bun` and `/etc/parang/parang.env`.
Each step gives the user-unit command first.

The steps use the dashboard for concurrency, repositories and Retry. The CLI's
control commands (`parang runtime concurrency set`, `parang review retry`,
`parang repo list`, …) are an alternative on the host, where they run against the
deployment's database with no control endpoint. The launcher `parang update`
installs (`~/.local/bin/parang`, see "Updating") always runs the CLI of the
running version; before it is installed, run `bun run src/cli/bin.ts` in
`PARANG_SOURCE_ROOT` (a `parang` installed from 0.1.0 predates this, and a CLI
of another schema version refuses the database).
`version` (`--version`), `update`, `config validate`, `daemon`, `review-worker`
and the offline recovery commands (`repo bind-host`, `repo recovery-list`,
`repo attest-publication`) need no daemon either.

What the upgrade does to existing state:

- **The schema change cannot be undone in place.** Migrations 83 to 93 commit one
  at a time, and the previous release refuses any database above 82. The way back
  is a copy of the database taken before any new binary opened it. That includes
  the offline `parang repo ...` commands, which migrate on open.
- **Queued reviews are queued again under the new identity.** The review
  identity is now the repository settings, the normalised GitHub host and the
  bundled review policy, so every identity changes once. The first
  control-plane start moves each `QUEUED` and `RUNNING` job back to the queue
  under the new identity, as a new row with the same request authority (a manual
  review stays manual), head, base and priority; the old row ends `CANCELLED`
  `superseded_evidence_epoch`. A job that admission refuses is cancelled as
  `review_config_changed` and can be retried. Later restarts keep the identities.
  No log line or audit row records this; step 8 checks it with a query.
- **A review the previous worker was running when it stopped is not resumed.**
  That worker does not exit on SIGTERM; the stop's SIGTERM kills the review's
  processes, the review ends `FAILED` (for example `runtime_failure`), or
  `CANCELLED` `claim_cancelled`, and systemd kills the worker at 90 seconds. The
  previous worker replayed `claim_cancelled` reviews at its own next start; this
  release does not. A manual review runs again only through Retry: the button
  on its card or `parang review retry <job-id>`; without the CLI, request the
  pull request again with **Queue review**. An automatic one is queued again by
  the first discovery while its review request is open (next item); otherwise
  it too needs Retry or **Queue review**. Step 6 avoids this by letting running reviews
  finish before the stop. Only a job left `RUNNING` (a worker that was killed or
  crashed) reaches the requeue above.
- **Failed or cancelled automatic reviews run once more.** An automatic review
  that ended `FAILED` or `CANCELLED` under 0.1.0, including one the old worker
  cancelled in step 6, is queued once more by the first discovery under the new
  identity while its review request is open and CI allows it (and no operator
  stop holds its head): admission looks for an earlier job under the new
  identity, finds none and queues a new one, and the first discovery pass reads
  every listed request. Manual reviews, and automatic ones without an open
  request, need Retry or **Queue review**. It happens once: later passes find
  the new job. (The CI fingerprint also changes once for some heads, since the
  single-head CI refresh used to seal only the required checks and now uses
  every check, as the batch refresh did.)
- **The review worker checks the preset at start.** It refuses to start when
  `gjc.preset` (or the default `review-luna` when `[gjc]` is omitted) is not a
  model profile of `PARANG_GJC_AGENT_DIR`. The journal then shows
  `review-worker failed` with `GJC model profile is unavailable: <preset>; the
  profiles in <dir> are …`, and `Restart=on-failure` only restarts it into the
  same refusal. Step 7 runs the same check before the start.
- **The system units changed.** Neither sets `MemoryDenyWriteExecute=yes` any
  more (the native command supervisor uses `bun:ffi`, which fails to load
  without the JIT), and the worker's `SystemCallFilter` adds `pivot_root`
  (bubblewrap calls it, and without it every review ends with the sandbox killed
  by `SIGSYS`). `parang.service` no longer creates `/run/parang`
  (`RuntimeDirectory=`) or allows `unshare`, `mount` and `umount2`: nothing in
  the control plane uses them since review sandboxes moved to the worker. Step 7
  reinstalls them. The user `.service` files are unchanged;
  `parang-stage-runtime` changed (an interrupted promotion no longer blocks the
  next start) and is reinstalled in step 7.
- **Repositories and concurrency come from the database only.** `[[repositories]]`
  and `maxConcurrentReviews` in `config.toml` are ignored; the control plane logs
  a warning naming them at each start. The repositories are the database rows
  (the dashboard's repository list) and concurrency is the saved dashboard
  target, or 3 when none is saved. The previous release already preferred a
  saved target over the file value, so a deployment with a saved target (4 on
  the production host) keeps it. A `[notifications]` table is ignored with a
  warning too; notification targets are `PARANG_DISCORD_WEBHOOK_URL`,
  `PARANG_SLACK_WEBHOOK_URL`, `PARANG_TELEGRAM_BOT_TOKEN` and
  `PARANG_TELEGRAM_CHAT_ID` in `parang.env`.
- **Every requested pull request is discovered.** The previous release took only
  the first 25 per repository on each pass, so the first discovery can admit
  more automatic reviews at once than before.
- **Review requests are discovered on every polling cadence.** The previous
  release looked for them only every fourth cadence (8 minutes at the default
  `PARANG_POLL_INTERVAL_MS` of 120000). Each cadence now lists the requests and
  reads only those that are new or whose head, base, draft state or reviewer
  assignment changed; a request that disappears from that list is cleared on
  that same cadence. Every fourth cadence still re-reads all of them. A
  repository whose pass failed at any step has all of its listed requests read
  again on its next cadence, so a request read just before the failure is not
  skipped. A failing repository (deleted, access lost, a GitHub 502) no longer
  stops the pass for the repositories after it; its failure shows on its row of
  the dashboard repository list (and in `parang repo show <id> --json`). A rate
  limit still stops the whole pass, and a rate-limited full pass is repeated in
  full on the next cadence. A review and a
  re-request of the same head within one cadence leave the list unchanged and
  wait for the next full pass. That list is now fetched four times as often per
  repository.
- **Checkouts on disk at upgrade time are not reclaimed** by the new cleanup.
- **Reviews published by the previous release are not read by the local
  "already reviewed" guards.** A head is reviewed again only if GitHub still lists
  the account as a requested reviewer for it.

Before stopping anything, on the running deployment:

1. Check the stored GitHub hosts:
   `SELECT id, external_id, github_host FROM repositories;`
   Each host must be the one `providers.github.apiUrl` normalises to (`github.com`
   for `https://api.github.com` or no `apiUrl`); any other host makes the new
   control plane exit at start, after it has migrated the database. A `NULL` host
   needs no step: the first start binds it to the configured host and queues
   that repository's queued and running reviews again, like any other identity
   change.
2. Note the saved concurrency on the dashboard (Overview) and list live reviews,
   to check them after the start:
   `SELECT repository_id, pull_request_number, head_sha, request_authority, state FROM review_jobs WHERE state IN ('QUEUED', 'RUNNING');`
   A `QUEUED` row should reappear queued for the same repository, pull request
   and head (a new job id), unless admission refuses it (for example an automatic
   review whose CI is running or has not passed), in which case it is cancelled
   `review_config_changed`. A `RUNNING` row that is still running when the
   worker stops in step 6 ends `FAILED` (or `CANCELLED` `claim_cancelled`); a
   manual one then needs Retry (or **Queue review**), and an automatic one is
   queued again by the first discovery while its review request is open.
3. Check the provider credential. The review no longer reads the provider
   directory; the host auth broker serves stored credentials only. A key that
   exists only as a variable in `<PARANG_GJC_AGENT_DIR>/.env`, a literal `apiKey`,
   `headers`, `requestTransform` or `extraBody` in `models.yml`, and a `baseUrl`
   with a query string are not available to the review. Every provider the
   selected profile uses needs a stored credential. With the store layout of the
   SDK pinned by this release, this query against `<PARANG_GJC_AGENT_DIR>/agent.db`
   lists them without printing secrets (never select `data`). The store written
   by the previous release's SDK was not inspected, so treat a query error there
   as "unknown", not as "missing":
   `SELECT id, provider, credential_type, disabled_cause FROM auth_credentials ORDER BY provider, id;`
4. Check the host, as the service user: the Bun that runs the services
   (`PARANG_BUN_SOURCE` for the user units, `/usr/bin/bun` for the system units)
   reports `--version` 1.4.0 or newer, and
   `setpriv --no-new-privs bwrap --unshare-user --cap-drop ALL --die-with-parent --ro-bind / / -- /usr/bin/true`
   succeeds. On the system units, also run the `systemd-run` probe under
   "Retained review diagnostics", which applies the new worker unit's
   `SystemCallFilter`.
5. If `config.toml` has a `[notifications]` table, copy its targets into
   `parang.env` under the variable names above.

Then run `parang update` as "First upgrade from 0.1.0" under "Updating"
describes. On the system units, or when `update` is not an option, follow
"Appendix: upgrading a schema-82 deployment by hand" instead.

## Recovery and rollback

Inspect each role separately with `systemctl status` and `journalctl -u` for
`parang` or `parang-review-worker` (add `--user` for user services). Only the
review worker reconciles leases, at its start and on a timer, and only expired
ones; the control plane does not, and a control-plane restart leaves the worker's
claims alone.
After a crash, an unexpired claim remains protected until its lease expires;
process exit alone does not prove a formal review was absent. GitHub completion
observation remains authoritative. A thrown runtime failure and lease recovery
(`runtime_recovery`) are not retried automatically. A failed analysis before
the POST (`review_analysis_failed`: the review process exited non-zero,
overran its output budget, the resident reported an expired authorization lease,
or its result was malformed, cited source it does not hold or could not be
rendered) runs again a minute later as a new claim
with its own checkout and critics, sharing at most three runs with a deadline
overrun (`review_session_stale`); the job then fails with the code of its last
run. A failed pre-POST GitHub read, checkout fetch or publication check
(`github_unavailable`, `publication_*`) gets at most three runs of its own.
A pending re-run is a queued card tagged `RETRYING` with "Retry after"
(`RATE LIMITED` only while it waits out a GitHub rate limit), and Retry runs it
at once with a new budget. A known forbidden direct `.gjc` entry is instead the
typed pre-SDK checkout-policy BLOCKED result described below, not a thrown runtime
failure. Other refusals before the review process starts (other checkout
customization, sandbox, provider or worker configuration) remain thrown runtime
failures, as does a review process that refuses its own configuration (a
missing provider directory, a preset the SDK cannot activate, an incomplete
credential envelope or handoff, malformed argv or stdin): it exits 78
(`EX_CONFIG`) and is not run again. A shutdown requeues an unfenced review. An uncertain POST is never
replayed.
Do not delete stop records, claims or publication evidence to force a run.

On the user units, `parang update --rollback` restores a matched runtime and
database backup when the rollback is supported. Never roll back across the
compute-environment cutover. After a failed update, check `parang update
--status`; do not assume rollback occurred. Once cutover has migrated the
database, recover forward as described above. On the system units, for a code
rollback or shared database/schema change, first stop the worker, then stop the
control plane, retain the database and GJC state, and deploy a compatible build
of both roles. Start the control plane first, then the worker.
There is no schema downgrade: a build refuses a database whose schema is newer
than its own, so a compatible build is one that supports the retained schema;
never delete migration rows or execution receipts to force an older build to
open it. On the system units, do not restore a pre-upgrade database copy as a
fallback: it has no record of later requests, publications and checkout custody,
so heads published since could be reviewed and posted again (`parang update
--rollback` cancels those reviews; nothing does on the system units). Restoring
a database there needs a separate offline recovery plan with both roles stopped.
Parang's code-owned publisher is the sole external review writer; neither role merges pull requests.

For otherwise eligible work, assignment changes, title/body edits and CI
changes on the analyzed head do not invalidate analysis. A claimed review is the
analysis of one exact head: an edit, a re-run or newly reported check, or CI
turning pending or red while it runs neither cancels nor re-analyses it, and its
POST is not refused for it. Required CI gates the claim only: a queued automatic
review stays queued until the head's CI passes again. An edit to a queued review
is admitted into that queued review. A manual request while a review of the same
head and base is queued or running is answered by that review. A new head, a closed pull request
(or, for an automatic review, a draft) or a base change still stops the running
review. A closure ends it as `pull_request_closed` when the worker, completed-review
discovery or the `closed` webhook sees it, or as `request_not_active` when the CI
refresh sees it first (with **Require passed CI** on); a draft ends an automatic
review as `pull_request_draft` (seen by the worker or the `converted_to_draft`
webhook). A review stopped because its pull request was closed or became a draft
is not lost:
when the pull request is open and ready again on the same head and its review
request is still open, the next observation (polling or webhook, with Require
passed CI on or off) queues it again; a policy change stops it and queues it again under the new policy, or
cancels it as `review_config_changed` if the new policy does not admit it. If a
posted review turns out wrong, the operator presses Retry.
Immediately before fencing the POST, a fresh authenticated PR
read verifies that the head still matches and selects the publication mode.
A self-authored PR always uses a commit-bound native GitHub `COMMENT` review,
without a separate permission, even for a manual request while Auto self-review
is OFF. A non-self PR with no current direct review request to the authenticated
viewer also uses `COMMENT`, except for the blocking-review case below.
A requested, non-self PR uses `APPROVE`/`REQUEST_CHANGES`. So does an unrequested,
non-self PR whose latest non-`COMMENTED` review by the viewer is `CHANGES_REQUESTED`
(a dismissed latest review does not block, and an older block does not come back):
GitHub keeps that block until the viewer's next such review and a `COMMENT` never
clears it.
The viewer's reviews are read for this, after the PR read, only on that path; a
pull request whose re-review is never published keeps the block until dismissed.
A failed read is not proof of no request and prevents posting. Historical request
events and the manual admission flag do not determine publication mode. Both modes share the
same strict analysis result contract and canonical host renderer. Model output
never supplies publication commands, IDs,
markers or a final body. The host validates exact source citations, binds the accepted
analysis digest to the active job claim, persists the immutable body/digest and one
v2 marker, revalidates authorization, then fences the deterministic native review POST.
Blocking corrections take precedence within the shared renderer budget and are
never silently omitted. Rendering fails closed if all blocking findings cannot
fit; any truncation notice accounts only for omitted non-blocking findings.
Full normalized PR prose stays host-side; the admission identity records its
digests. Model stdin
contains only PR metadata and the bounded title/body intent projection, including
omitted-byte counts and its digests, not duplicate full descriptions.
Serialized CI detail is limited to 64 KiB with explicit omitted-record/byte counts;
authorization, source hashing and host rendering still use every observed check.
Citation validation streams the admitted immutable Git blob and returns only the
cited line range, rather than imposing a 1 MiB limit on the entire source file.
The selected range remains bounded to 101 lines and 1 MiB. When the range does not
hold the quote, the whole file at that revision (at most 1 MiB) is read and the
finding is kept at the occurrence nearest the cited start line, within 101 lines;
a quote the file does not hold, range overflow and reader failures fail closed
before publication.
Checkout-owned SDK customization is rejected before starting the coordinator or
critics: any `.gjc/` entry other than `agents`, a `.gjc` or `.gjc/agents` that is
not a real directory (a symlink, say), `.agent/SYSTEM.md`, `.agents/SYSTEM.md`,
`.gemini/system.md`, a `.gjc/agents/critic.md`, a symlinked `.md` file in
`.gjc/agents` and any `.md` role there that declares `name: critic`. These files
are preserved, not executed or deleted. Actual known forbidden direct `.gjc` entries
are recorded as checkout-policy BLOCKED before SDK launch; the other guard failures
are not reclassified by that result.
The historical durable target token `pr_comment` now denotes native review event
`COMMENT`, never an issue-comment endpoint. Its textual verdict remains independent
of GitHub approval state. A post-fence failure is publication-only reconciliation;
neither missing observations nor model output authorizes a second POST.
Confirmation and matching reconciliation atomically persist the verified remote
submission time in the completed-review snapshot alongside action/run settlement.
Requests after that remote time remain eligible even if the local response arrives
later; requests answered before it cannot reopen through a crash between writes.
Each new fence also seals `publication_protocol = github_review_v1`; the target
token alone is not fence evidence. During the schema-85 to schema-86 upgrade,
retained `formal_review` actions with persisted `post_fenced_at` evidence are
normalized to that same protocol: their review endpoint is unchanged, so existing
GET-only reconciliation authority is preserved. Old `pr_comment` actions used the
issue-comment endpoint; they and formal targets without persisted fence evidence
keep a NULL protocol and require explicit operator recovery. Those unprovable
actions are never queried through the review endpoint, relabeled, or declared
absent by this runtime. There is no legacy issue-comment reader or publication
fallback.
The control plane claims bounded reconciliation work at startup and on its regular
reconciliation interval, reads the sealed review target, and applies observations
using the durable reconciliation token. An unreadable response is not absence;
confirmed absence retains the existing repeated-observation safety requirements.
Only unfenced actions may transfer to a live successor claim for the same job and
immutable publication payload after the prior claim has ended.
A same-epoch unfenced retry reuses that persisted body and source/analysis digests
instead of rerunning GJC or rendering refreshed non-gating context into the old
identity. Fresh authenticated head, request and policy checks still precede
the transfer and POST fence. New semantic epochs cannot reuse
the earlier payload, and fenced actions remain reconciliation-only.
Current epoch authority transactionally retires exact superseded, unfenced native
intents/actions so stale deferrals cannot pin workspaces indefinitely. This never
retires a possibly posted action or bypasses ordinary process-drain and worktree
ownership checks.
Transient target-observation failures keep unfenced publication retryable; a
transport error is not evidence that head or authorization changed. Any failure
after the POST fence remains ambiguous and reconciliation-only.

### Retained pre-POST publication classification

A retained native review intent/action pair stopped before its POST fence can be
inspected read-only with `parang review list --json`, `parang review show
<job-id> --json` and `parang review status <url> --json`; the same fields appear
in default human output. `publication.prePostDisposition` is added only when
the pair validates as a native review intent/action pair before any POST
boundary. `LIVE` means the validated pair still matches its running owner job
and run with an active lease. `SUPERSEDED_PRE_POST` means the pair validates, its
exact owner job ended `CANCELLED`/`head_changed` with the run ended `CANCELLED`
(`claim_cancelled`/`head_changed`), and current evidence shows another head on
the same pull request with no active request or live work on the pair's head;
live work here is a `QUEUED` job, or a `RUNNING` job with a claim token, an
unexpired lease and a `RUNNING` review run. The other-head evidence is an
uncleared review request, or, when that request has been cleared, live work on
another head. A `RUNNING` row without all three running conditions is not live
work. If the other-head request was cleared and no newer job is live, the
validated pair is `UNKNOWN`, not `SUPERSEDED_PRE_POST`. `UNKNOWN` is reserved for validated pairs
whose liveness or supersession cannot otherwise be established (for example a
returned head A→B→A), not for pairs that fail validation. When identity,
provenance or ownership evidence is missing or conflicting (for example missing
synthesis or source digests, provenance rows, a mismatched identity or a
missing owner job/run), the pair is unclassifiable and `prePostDisposition` is
omitted (label absent) rather than set to `UNKNOWN`; `publication.state` and the
top-level `publicationState` may still show raw `PENDING`, and absent
classification is not evidence of actionable publication work.
`publication.state` remains the raw native state; a proven `SUPERSEDED_PRE_POST`
pair omits top-level `publicationState`, while `LIVE`, `UNKNOWN`, unclassified
and post-boundary states keep the existing top-level projection.

This classification is evidence only: it does not authorize publication, retry,
recovery or mutation. The pair is not retired, released, deleted or migrated,
and no schema migration or backfill runs. Conflicting or missing identity,
provenance or ownership leaves the pair unclassified (label absent) or falls
back to existing post-boundary behavior, never to `SUPERSEDED_PRE_POST`.
A→B→A (returning
to an earlier head) can classify an old retained pair as `UNKNOWN` because
current request and head evidence points back to the old head; prior
supersession is not permanently reconstructible from current rows alone.
Inspect with the CLI and do not run SQL cleanup, deletion, replay or manual
state edits.

The supervised analysis subprocess uses the supported GJC embedding API with an
in-memory session and a critic-only spawn allowlist. Its parent shell accepts only
approved git inspection prefixes. Supervised exit observation waits for an explicit
native wait-worker readiness acknowledgment; a failed worker generation rejects
its queued observations and cannot certify process drainage. The parent permits
no shell chaining/substitution or arbitrary
gh/curl commands; host-observed GitHub metadata supplies read-only context. No GitHub
credential is injected into the model process. The host installs the bounded critic
role before launch and removes only its own file after drain. Coordinator extension
discovery, MCP autoload, LSP and PR test/build execution are disabled. This is an
application tool boundary: checkout-owned `.gjc` customization outside role files
is rejected before launch because critic children perform their own discovery.
Such files are not executed or silently deleted. This is an
application tool policy layered with Linux Bubblewrap filesystem confinement, not
network isolation. Install `bubblewrap` and permit unprivileged user/mount namespaces
under the actual worker service policy, including `NoNewPrivileges`; missing or
unusable isolation fails closed. The filesystem view includes only the admitted
checkout, selected trusted runtime/system paths, a synthesized non-secret provider
view and current checkpoint/socket surfaces, with private temporary storage. It
preserves host PID, UID, process-group and `.gjc` custody identities rather than
creating a PID namespace. Same-user binaries and SDK internals remain trusted; the
real provider directory, its credential database and its `.env` are not mounted and
their contents are not reachable by model-invocable filesystem tools. OAuth refresh
and credential mutation run on the worker's host auth authority, so no credential,
refreshed or otherwise, is written to any path inside the sandbox. That authority is
its own host process; the worker holds only its loopback endpoint and bearer token,
and a worker signal drain therefore never depends on SDK signal handlers. Control and worker must agree on the review
protocol, the prompt and critic text, and the execution policy: these form their
policy identity, and a worker whose identity differs stops the jobs it claims as
`controller_policy_changed`. Host implementation source is not part of that
identity, so a deploy that leaves the protocol, prompt and policy unchanged keeps
queued and running reviews. Ordinary
discussion comments do not complete jobs. Auto self-review controls only new
automatic self admissions, not manual self-review or requests for other authors.

## Automatic self-review upgrade (schemas 94–97)

`autoSelfReview` is a database-owned scheduling switch only. New registrations default ON, and the initial scheduling-switch migration upgrades **every existing repository row to ON**, including disabled/unlisted rows; later migrations preserve saved OFF preferences. Existing enabled/listed, authenticated self, canonical host, non-draft OPEN, exact-head CI and operator-stop gates still apply to new automatic self admissions. Migration never queues work. The first successful discovery can admit previously unrequested authored PRs, so account for the initial queue/API load within existing concurrency and rate-limit bounds. No TOML repository flag or environment switch is introduced.

Use Settings **Auto self-review**, or `parang repo update <id> --auto-self-review false`, to stop only new automatic self admissions. Already-admitted queued/running/retrying work continues with its durable authority and epoch, including normal recovery under a changed canonical policy identity while the switch is OFF. An auto-only update does not rotate policy identity or requeue unrelated work. Removing/disabling the repository likewise preserves admitted work. Relisting retains saved policy, including a later OFF preference. Manual self-review remains available while OFF, and genuine requested reviews remain independent. Self-authored reviews always publish as native COMMENT without a separate permission; no setting can retract an already-fenced remote POST.

Automatic self authority is durable `auto_self`; poll/webhook is only transport. A deterministic host/stable-account/repository/PR/head epoch survives rediscovery, restart and toggles. Positively verified same-principal native COMMENT completion is retained across description/base/CI/policy/dismiss/reopen/head cycles and suppresses another automatic review of that head; a new head can qualify. Ordinary comments or missing/ambiguous publication evidence are not completion. Preserve unresolved POST barriers and reconcile read-only rather than changing epochs or retrying another endpoint. Execution and final publication reads still require the authenticated self principal, and COMMENT posts remain commit-bound; GitHub reads and SQLite fences are not a cross-system atomic transaction.

Schema 97 removes the obsolete independent COMMENT permission column; its former configuration/API property and CLI flag are no longer supported. This is a shared-database schema boundary: stop both roles before any new-code database open, then start the migrating control plane and matching worker in that order. Use `parang update` for user units or follow [manual shared-database upgrades](#manual-shared-database-upgrades); restarting control alone leaves an older worker querying the dropped column. It does not rewrite historical identities, jobs or publication evidence, and preserves stored `auto_self_review` values. The canonical policy identity no longer includes the removed permission; normal identity recovery must retain previously admitted automatic self work even when Auto self-review is OFF. Principal/host/authority, exact-head CI, operator-stop and durable publication checks remain in force. Unresolved POSTs still permit only read-only reconciliation, never replay.

Historical reviews cancelled by the removed permission keep their database rows and remain accessible through `parang review list`, `review show <job-id>` and `review status <url>`. The CLI omits the retired `self_review_unpublishable` completion code, and execution history uses a generic cancellation diagnosis rather than the removed permission-specific wording. Inactive/Retry cards are not universally removed: generic manual-job eligibility can still show a historical cancellation. Normal CLI Retry or a fresh manual request remains subject to current-head, publication and unresolved-POST safeguards. The migration itself does not replay those jobs; newly eligible automatic admissions still follow the discovery rules above.

The authority migration uses a transaction-local ID/authority snapshot and native column replacement, not a dependent-table rebuild: historical jobs/runs/claims, publication intents/actions/fences, indexes/triggers and foreign keys remain intact. Verify `PRAGMA foreign_key_check` and `PRAGMA integrity_check` against a copied database during upgrade qualification, not production mutation tests. Unqualified historical remote snapshots are not assigned guessed publisher provenance.

## Checkout-policy blocks and notice recovery (schemas 98–99)

This section covers the implemented checkout-policy block and its optional notice,
not a deployment or release-completion claim. Only actual known forbidden direct
`.gjc` entries produce this pre-SDK block; the direct-entry policy permits `agents`
only. Other guard, filesystem, sandbox or configuration failures are not thereby
classified as BLOCKED. The block launches no review SDK and produces no analysis
or verdict.

Migration 98 adds immutable per-run `review_checkout_policy_blocks_v1` receipts.
A genuine receipt accompanies physical `CANCELLED`, outcome `blocked`, code
`checkout_policy_blocked` and null error/verdict; public CLI and dashboard views
report **BLOCKED**, not runtime failure or cancellation. Code-only historical
cancellations are not block receipts. The public summary is **Review blocked by
checkout policy; no analysis or verdict was produced.** Original receipt and private
custody metadata remain immutable even if Retry reuses the job. They grant no new
filesystem cleanup authority. Resolve the actual forbidden inputs, then use explicit
Retry, or let a new head follow normal admission. Poll/request/CI/description churn
does not automatically reanalyze the same blocked head. Manual Retry is CI-exempt,
not an allowlist bypass; other authority, security and real-review fences remain.

Migration 99 adds purpose-specific `review_checkout_policy_notices_v1`, not a normal
`pub.v2` intent. A genuine fresh blocked run attaches a notice in the same block
transaction. Permanent deduplication binds repository, canonical host, PR, head,
base, checkout-policy digest, reason and complete blocked-input digest, excluding
attempt/request/CI/description/template/publisher churn. A valid sealed account or
host mismatch cannot reseal an existing notice; the actual execution remains BLOCKED.
Do not delete, edit or recreate a receipt/seal to force another delivery. The notice
claim keeps exact original authorizer, custody and epoch evidence under its own
lease, separate from normal review leases. A same-stable-ID account rename does not
change original sealed provenance.

Delivery performs a complete authenticated native-review-history prescan before
claiming. Fresh stable publisher ID/host, exact head/base, open/draft, manual/request,
description/config/policy, custody, Stop, successor and real normal-review fences
precede the synchronous notice CAS, native exact-commit `COMMENT` POST and exact-ID
GET readback. The host-authored body uses `blocked.v1` and final visible line
`Reported by parang`, without LLM analysis, a verdict, approval, normal review
coverage or an issue-comment fallback. Normal reviews retain `Reviewed with parang`;
historical sealed bodies of either purpose are never rewritten.

Pre-fence transient failure uses finite `DEFERRED` retries; confirmed authority
revocation becomes `STOPPED`. After `POST_FENCED`, never resend or rebind: recovery
is independently leased and read-only. Two independent complete absence observations
are required for `ABSENT`; terminal `CONFIRMED`, `ABSENT` and `STOPPED` reserve the
condition permanently. Missing pages, unknown actors, different body/template bytes,
duplicates and authentication ambiguity are inconclusive, not absence. Exact remote
rediscovery may confirm a real review ID and submission time with null local
`post_fenced_at`; that is remote recovery, not proof of a fictional local POST.
Bounded recovery does not guarantee automatic resend or successful delivery.

Execution BLOCKED and notice delivery are separate: pending, deferred, unconfirmed,
reported, not-observed or stopped notice detail never changes the single primary
**Inactive / BLOCKED** result. Only a confirmed notice exposes **View notice**.
Reported is not review-completed; a notice never proves analysis or normal coverage.
Purpose-safe history rediscovery preserves genuine pre-real-review restore coverage
and normal v2 POST fences rather than treating `blocked.v1` as a reviewed head.

Use the existing [update](#updating), [manual shared-database upgrade](#manual-shared-database-upgrades)
and [current cutover/rollback](#compute-environment-cutover) procedures and their commands: hold new starts, drain,
stop both roles, take a consistent backup, qualify an isolated restore, stage the
matching runtime and check control-plane migration/health before its matching worker.
Keep production credentials and live workers out of isolated restore qualification;
do not turn a recovery rehearsal into a live POST. Preserve purpose-specific receipt,
notice and native-history evidence when evaluating a restore; remote notice
rediscovery is not permission to resend or to suppress a genuine normal review.
Rollback requires the matched runtime and database backup, never an older binary
against an unproven upgraded schema. Do not remove migration rows or receipts to
force compatibility. This feature adds no operator setting and changes no concurrency
default, SDK execution deadline or existing retention/cleanup procedure.

## Waiting mergeability display upgrade (schema 100)

Schema 100 adds `pull_request_mergeability_display_v1`, a purpose-specific display
observation/tombstone with its own cursor CAS, separate from the CI snapshot cursor.
It does not rewrite CI evidence or add an admission or execution gate. A fresh final
authenticated positive `CONFLICTING` read for the exact head/base may give a waiting
PR one accessible red **Inactive / CONFLICTING** card, retaining existing action
controls but omitting explanatory and secondary CI-status text. CI fields remain
in the status data. Running, completed, BLOCKED and publication states take precedence; a
queued job's public state remains `QUEUED`. Normal review coverage, publication
fences and the schemas 98–99 blocked-notice behavior above are unchanged.

Positive evidence has a strict **120-second (120000 ms)** freshness ceiling derived
from four 30000 ms polling cadences, not a guarantee to revisit every PR within two
minutes. Backlog, coalescing and rate-limit gates cannot extend that ceiling. There
is no TTL setting. Since schema 104 that ceiling is the age up to which a read is
committed; a committed observation stays for four of the daemon's poll intervals
(see `docs/dashboard.md`), and rows committed before schema 104 keep the ceiling.
Schema 105 adds two flags to the row, 0 on existing rows: `mergeable`, 1 when the
committed observation was an explicit `MERGEABLE` read younger than that ceiling,
and `no_checks`, 1 when the committed observation is a conflict whose read also read
the head's checks and found none. Only the merge-conflict PR notice reads them (see
"PR notices" in `docs/architecture.md`); the card and the polling order do not, and
no step of this procedure changes. Head/base/request/policy changes clear the
indication. `UNKNOWN`, computing, errors, missing timestamps, stale evidence and a
description change during the read never prove or extend a conflict: they leave a
current conflict against the base they saw to its committed lifetime and clear
anything else. Effective request-only visibility changes also invalidate it, including
ABA transitions that return to the previous visible value.

Capture original display authority read-only before network I/O and commit only
against that authority and its original cursor. Effective invalidations rotate the
cursor even without advancing `commit_order`; committed observations, not captures,
order polling fairness. A buffered observation invalidated by CI self-admission must
be rejected and independently read again, never recaptured or rebound. Display
invalidation does not revoke already admitted jobs: they retain the admitted-job
authority introduced in schema 93 when a repository is disabled or unlisted,
including a live manual job targeting another head. This does not grant new
request-only admission while the repository is hidden or disabled.

For the combined schemas 98–100 upgrade, use the existing coordinated
[shared-database procedure](#manual-shared-database-upgrades): drain and stop both
roles, retain a consistent backup, qualify an isolated restore, stage matched
runtimes, check control-plane migration/health, then start the matching worker.
Rollback is only to a matched runtime and database backup; never try an older binary
on an unproven upgraded schema or remove migration/display rows to force it.
No new deployment command, operator setting, capacity assumption, SDK deadline or
cleanup procedure is introduced here. This guidance is not a release, deployment
or full-verification claim.

## In progress phase display upgrade (schema 121)

Upgrading from 0.5.6 advances schema 120 to 121. Migration 121 adds
`local_execution_admissions_v1`, one immutable row per Local attempt
(`claim_token`, `job_id`, `attempt`, `admitted_at`) recorded when that exact live
attempt hands its sandboxed checkout to the GJC runner. It is display evidence for
the Overview **Preparing**, **In progress** and **Finalizing** badges (see
"In progress phases" in `docs/dashboard.md`), not execution, custody, result or
publication authority. The migration never invents an admission: it records each
Local attempt already running at that moment in
`local_execution_admission_unknown_v1` (`claim_token`, `job_id`, `attempt`), an
immutable migration-only table that marks its admission as unknown. SSH phases reuse the existing reservation `started_at` and
`accepted_at` evidence and need no new data.

Use the existing [update](#updating) or
[manual shared-database upgrade](#manual-shared-database-upgrades) procedure: drain
admitted reviews, stop both roles, keep a consistent backup, start the migrating
control plane, then the matching worker. The Local admission is written by the
worker's review runtime, so an older worker never records it. A Local attempt still
running across the upgrade keeps the generic blue **In progress** badge, neither
**Preparing** nor an admitted phase, until it has a result or its own review
publication handoff; a drained upgrade avoids this. Only a review publication of
the card's exact head and evidence epoch, bound to that card's own claim, shows
**Finalizing**; a CI-failure notice or an action without that claim does not. If another writer blocks the Local checkpoint, the card can remain
**Preparing** until the worker records the original handoff. The worker retries
only that display write every 250 ms while the session is running. Exceptions
log `unable to record local review execution admission` once per handoff. If
storage stays unavailable, a result can supersede preparation directly. This
never stops, retries or delays the review. Do not insert, edit or delete admission rows to change a badge.

SSH residents and the bundled SDK change in the same release; follow
[Upgrading from 0.5.6 to 0.5.7](#upgrading-from-056-to-057) for the full order.
There is no schema downgrade and never an older binary on schema 121. On user
units, roll back only with `parang update --rollback` to the matched runtime and
database backup of that update. On system units there is no supported rollback
after migration: do not restore a pre-upgrade database copy as a fallback; use a
separate offline recovery plan with both roles stopped (see
[Recovery and rollback](#recovery-and-rollback)). No operator setting, concurrency
default, scheduler, SDK deadline or cleanup procedure changes.

## Verified-progress extension upgrade (schema 124)

Schema 124 adds two immutable controller tables. `review_execution_clocks_v1`
records the original execution clock once for each exact admitted claim (claim
token, job, attempt, environment, descriptor digest, agent incarnation, and
started/duration/deadline when admitted), and
`review_execution_extension_decisions_v1` records at most one controller
decision for that claim: outcome `granted` or `rejected`, a closed rejection
reason, and for a grant the nonce, grant ID, producer/milestone sequences, fixed
30-minute `extension_ms`, decision time, `base_deadline_ms` and
`extended_deadline_ms = base_deadline_ms + 1800000`. A rejection carries no grant
ID, producer/milestone sequences, extension duration or extended deadline. Both
tables reject update and delete, and checks bind a grant to one
exact execution and to the 15-second decision window. There is no schema
downgrade. 0.5.8 advances schema 121 to 124 through migrations 122–124;
follow [Upgrading from 0.5.7 to 0.5.8](#upgrading-from-057-to-058) for the full
order.

An SSH resident must advertise the new required capability
`review_progress_extension_v1` and implement the nonce-bound progress/extension
messages; an older resident is rejected as `agent_incompatible` and cannot take
reviews. In 0.5.8, `parang review-agent probe` checks the same required
capability set, build, SDK, environment and policy; its only options are
`--runtime-root`, `--workspace-root` and `--cache-root` (0.5.8 has no
`--readiness` option). Use `parang review-agent probe` (against a running
resident when using it as resident evidence), `parang env test <id> <revision>`
and Local readiness. The live `probe --readiness` check is added in 0.5.9 and
requires an already running same-build resident; follow
[Upgrading from 0.5.8 to 0.5.9](#upgrading-from-058-to-059) for that switch. The
resident journal also gains immutable `agent_execution_extension_grants` and
bounded `agent_execution_extension_rejections` tables. Use the existing
[update](#updating) or [manual shared-database upgrade](#manual-shared-database-upgrades)
procedure with the paired resident switch below. `parang update` moves only the
controller's user units, never an SSH resident: drain, stop both roles, retain a
consistent backup, put controller and worker on the same 0.5.8 build, update
every SSH resident to that build, terminate its old `review-agent serve` process
so the controller starts the new build, then verify `parang review-agent probe`
against the running resident, `env test` and Local readiness before restoring
lanes. A failed probe keeps the executor blocked and is recovered manually; the
probe never restarts or replaces the resident. Keep resident runtime-root and
workspace copies from before the switch and restore them with the matching
build; do not run an older resident against roots used by the new build. There
is no mixed-version operation.

There is no schema downgrade and never an older binary on schema 122 or later.
On user units, roll back only with `parang update --rollback` to the matched
runtime and database backup of that update, and restore the pre-upgrade resident
roots and build together. On system units there is no supported rollback once
any 0.5.8 migration has been applied (schema 122 or later): 0.5.7 refuses a
database at schema 122, 123 or 124, so do not restore a pre-upgrade database copy
as a fallback. Return both roles and residents to the previous matched build
only when the database is still at schema 121 (startup failed before migration
122 began), keeping the worker stopped. If startup failed after schema 122 or
123 was committed, recover forward by restarting 0.5.8 to complete the remaining
migrations through 124, or use a separate offline recovery plan with both roles
stopped (see [Recovery and rollback](#recovery-and-rollback)). Never delete
migration rows, extension decisions, grants or receipts to force an older build.
This adds no operator setting: the extension duration is fixed at 30 minutes,
`PARANG_REVIEW_DEADLINE_MINUTES` remains the soft deadline, and concurrency,
scheduler, publication and cleanup procedures are unchanged.

## Appendix: upgrading a schema-82 deployment by hand

> **Historical 0.1.0 → 0.2.5 procedure only.** The `runtime concurrency` commands
> and dashboard scalar below are not present in current builds. For current
> upgrades use [Compute-environment cutover](#compute-environment-cutover) and
> [Manual shared-database upgrades](#manual-shared-database-upgrades).

The fallback for "Upgrading a schema-82 deployment": the steps `parang update`
performs on the user units, and the only way on the system units. Steps 1 to 5
are in that section.

6. Let running reviews finish, then stop both roles. Set concurrency to **0** on
   the dashboard and wait until no card is **In progress**: the previous release
   lets claimed reviews finish at 0, so none is cancelled by the stop. Then stop
   the review worker, then the control plane:

   ```sh
   systemctl --user stop parang-review-worker.service
   systemctl --user stop parang.service
   # System units:
   sudo systemctl stop parang-review-worker
   sudo systemctl stop parang
   ```

   Do not restart one role on the new code while the other still runs the old
   code: a running process has no schema check, and jobs admitted across that
   window can be stranded until a new head, a new request or a manual retry.
7. Copy the database file together with its `-wal` and `-shm` files, the provider
   directory, `config.toml` and `parang.env`. Then update the code.

   User units: update the checkout at `PARANG_SOURCE_ROOT` to this release and
   install its dependencies there with the Bun the services use. The stager copies
   that checkout's `src` and `node_modules` at every start but never installs
   anything, so a skipped install starts the new code on the old dependencies.
   The commands below assume the checkout's `origin` has the release tag; when
   it is a local directory that does not, clone the release from GitHub as
   under "First upgrade from 0.1.0" and set `PARANG_SOURCE_ROOT` in `parang.env`
   to the clone. Reinstall the stager, which changed:

   ```sh
   cd <PARANG_SOURCE_ROOT>
   git fetch --tags && git checkout v0.2.5    # the release tag (or git pull --ff-only on main)
   <PARANG_BUN_SOURCE> install --frozen-lockfile --ignore-scripts
   install -m 0755 systemd/user/parang-stage-runtime ~/.local/bin/parang-stage-runtime
   <PARANG_BUN_SOURCE> run src/cli/bin.ts --version    # parang 0.2.5 (<revision>)
   ```

   System units: update the checkout at `/opt/parang`, run
   `bun install --frozen-lockfile --ignore-scripts` there, and reinstall both unit
   files; the old ones break this release's reviews (see above):

   ```sh
   sudo install -m 0644 systemd/parang.service /etc/systemd/system/parang.service
   sudo install -m 0644 systemd/parang-review-worker.service /etc/systemd/system/parang-review-worker.service
   sudo systemctl daemon-reload
   ```

   Validate the configuration with the new code, with `PARANG_GJC_AGENT_DIR` set
   so the preset is checked against the same directory the worker uses. Without
   that variable the check is skipped (the output then warns
   `gjc.preset was not checked: PARANG_GJC_AGENT_DIR is not set`). Take the
   values from `parang.env`; `parang config validate` does the same where the CLI
   is installed:

   ```sh
   cd <PARANG_SOURCE_ROOT>
   PARANG_GJC_AGENT_DIR=<PARANG_GJC_AGENT_DIR> <PARANG_BUN_SOURCE> run src/cli/bin.ts config validate <PARANG_CONFIG_PATH>
   # System units:
   cd /opt/parang
   sudo -u parang env PARANG_GJC_AGENT_DIR=/var/lib/parang/gjc-agent /usr/bin/bun run src/cli/bin.ts config validate /etc/parang/config.toml
   ```

   It prints `"valid": true` and lists the ignored keys as warnings. An unknown
   preset exits 1 with `GJC model profile is unavailable: <preset>; the profiles
   in <dir> are …`, which is what the worker would refuse at start: fix
   `gjc.preset` or the directory's `models.yml` before going on. Remove the
   ignored keys from the file once the upgrade is accepted.
8. Start the control plane and wait until it stays up:

   ```sh
   systemctl --user start parang.service
   systemctl --user status parang.service
   # System units:
   sudo systemctl start parang
   sudo systemctl status parang
   ```

   Starting both roles at once makes one of them fail its first start while the
   other migrates; `Restart=on-failure` recovers it, but the order avoids it.
   Check the requeue against the list from step 2:
   `SELECT id, repository_id, pull_request_number, head_sha, request_authority, state, completion_code FROM review_jobs WHERE state IN ('QUEUED','RUNNING') OR completion_code IN ('superseded_evidence_epoch','review_config_changed');`
   Each `QUEUED` row from step 2 should now be an old row ended
   `superseded_evidence_epoch` next to a new `QUEUED` row for the same pull
   request and head, or a row ended `review_config_changed`. (Rows from earlier
   identity changes match too; compare by pull request and head.)
   Make sure concurrency is still **0** on the dashboard (set it now if step 6
   was skipped), then start the review worker:

   ```sh
   systemctl --user start parang-review-worker.service
   # System units:
   sudo systemctl start parang-review-worker
   ```

   Its journal must not show `review-worker failed`; at 0 it claims nothing.
9. Run one review alone. Set concurrency to **1**; as soon as one review shows
   **In progress**, set it back to **0**, and leave it at 0 until that review
   publishes (its card moves to **Completed** with the GitHub review link). At 1
   the worker claims the next queued review the moment the first one ends, so a
   fault that fails reviews quickly (a sandbox or credential problem) would run
   through the whole queue and leave every review failed, each needing Retry. If
   nothing is queued, request a review with **Queue review**. If the review goes
   back to **Queued** (a deferral after a failed analysis, the deadline, a
   publication check or a GitHub read, which waits up to a minute), set 1 again until it runs. Once it has published, set concurrency back to the
   value noted in step 2. On the host, the new release's
   `runtime concurrency set <n>` (`src/cli/bin.ts`; on the system units with
   `PARANG_ENV_FILE=/etc/parang/parang.env`) does the same as the dashboard.
   Abort and investigate if either unit restarts, the worker journal shows
   `review-worker failed` (a refused start) or `production review worker failed`,
   or that review ends `FAILED`. A failure of the review process keeps
   only an exit code and a stderr size and digest in the job; the worker journal
   also logs `GJC review session failed` with the same digest and up to the last
   4,000 characters of its stderr (stdout when stderr is empty),
   credential-redacted, in `outputTail`. Read that line, then check the
   credential and sandbox prerequisites above.
