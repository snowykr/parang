# Parang service rollout and recovery

This runbook describes the production contract implemented in the source. It is
not evidence that the new worker has been deployed to an existing installation.
Test results, staged-bundle verification, actual-model prerequisites, a real-PR
quality evaluation, and a production rollout are separate proofs and approvals.

## Service setup

Create the dedicated `parang` account and install the unit and environment file:

```sh
sudo install -d -m 0750 -o parang -g parang /etc/parang
sudo install -m 0640 -o root -g parang systemd/parang.env.example /etc/parang/parang.env
sudo install -m 0644 systemd/parang.service /etc/systemd/system/parang.service
sudo install -m 0644 systemd/parang-review-worker.service /etc/systemd/system/parang-review-worker.service
sudo systemctl daemon-reload
```

Before starting either role, configure credentials and repository policy in
`/etc/parang/config.toml`, and prepare the verified release described below. Omit
`[gjc]` to select the profile name `review-luna`; this does not supply its model
or credential definitions. The selected `gjc.preset` must exist in the private
service-owned `models.yml` with all review roles explicitly configured.

The review worker rereads its original configuration file at the start of each review
execution and captures `gjc.preset` for that run. Changing it requires no restart:
queued reviews use the new value when they execute, while running reviews retain
their captured value. Replace the file atomically to avoid partial reads.
Unreadable or invalid service configuration fails the execution before worktree
creation or native analysis; it does not fall back to the startup preset. The
host model registry rejects unavailable profiles and incomplete role/provider
definitions. Preset-only changes neither invalidate admission identities nor
reopen completed reviews. Repository, CI, prompt, and protocol policy checks remain
in force. Other daemon configuration is not hot-reloaded.

Deploying new execution code requires a verified release and a worker restart.
The queue's policy identity does not change for a preset-only edit. At analysis
admission, the selected profile and role mappings, prompt, and verified runtime
are captured with the original production authority and cannot be replaced at
seal or publication-retry time. A later explicit operator Retry has its own new
admission. New policy identities use normal repository reconciliation,
not acceptance of stale policy digests.

### Verified worker bundle

The production worker must run a manifest-bound bundle, not the source checkout.
`stageReviewWorkerRuntime(sourcePath, privateDestination)` from
`scripts/stage-review-test-runtime.ts` copies source and dependencies into a
separate, empty, caller-owned `0700` application directory at its final realpath.
It applies only the supported pinned SDK patches to copied files, rejects unknown
source drift, and calls `verifyReviewWorkerRuntime` before returning. No dependency
installation, service start, model call, or production database access is part of
staging. Never install dependencies or patch a checkout used by a running GJC
session; do not share writable dependency inodes with a worker release.

For system services, first have the administrator provision an empty release
application directory owned by `parang`, outside the source checkout. As that
same account, stage directly into the intended final directory using the existing
stager exports (replace both absolute example paths):

```sh
export PARANG_STAGE_SOURCE=/absolute/path/to/verified-source
export PARANG_STAGE_APP=/absolute/path/to/private-release/app
bun --no-env-file --eval '
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { stageReviewWorkerRuntime, verifyReviewWorkerRuntime } = await import(
    pathToFileURL(join(process.env.PARANG_STAGE_SOURCE, "scripts/stage-review-test-runtime.ts")).href
  );
  console.log(JSON.stringify(stageReviewWorkerRuntime(process.env.PARANG_STAGE_SOURCE, process.env.PARANG_STAGE_APP)));
  console.log(JSON.stringify(verifyReviewWorkerRuntime(process.env.PARANG_STAGE_APP)));
'
```

Retain the receipt and `runtime-manifest.json` and complete the required focused
verification in that release before promotion. The unit templates default to
`WorkingDirectory=/opt/parang`; a raw copy there is not a verified bundle. Set a
systemd `WorkingDirectory` override to the staged application's stable absolute
path for the worker (and the control plane when deploying both from that release),
then reload units. Do not relocate an already verified application: its manifest
binds its final realpath. Use the staging function again for a different target.
Retain the previous release and a database backup; switching a service path does
not authorize destructive database rollback or analysis replay.

The worker entrypoint verifies the full output inventory, manifest location, and
SDK patch targets before opening the operational database or starting its runtime.
A successful install or a matching Git revision alone is insufficient. The Linux
host must support Bubblewrap and its unprivileged namespaces. The system worker
unit allows `AF_NETLINK` for Bubblewrap's private network namespace setup and
`pivot_root` in its syscall allowlist; these do not restore child access to host
networking or publisher sockets. Retain the other hardening settings.

After configuration, release verification, and deployment authorization, start
the control plane first, verify its health, and only then enable the worker:

```sh
sudo systemctl enable --now parang.service
sudo systemctl status parang.service
# Continue only after the control plane is healthy and review execution is authorized.
sudo systemctl enable --now parang-review-worker.service
sudo systemctl status parang-review-worker.service
```

For an existing instance, `enable --now` does not replace an already-running
process. Drain work or obtain interruption authorization, stop the affected roles,
and start the verified release explicitly. Never overwrite a running bundle.

### Separate process ownership

`daemon` is the control plane: dashboard/HTTP, ingress, PR/request/CI/completed
review observation, durable admission and notification delivery. `review-worker`
alone claims queued jobs, runs native GJC analysis, owns the host publisher,
renews exact claims and cleans its workspaces.
Both use the same SQLite database and configuration, but have independent
process lifetimes and service cgroups. Neither service depends on the other
through `PartOf` or `BindsTo`.

Stopping only the worker leaves the web UI and GitHub monitoring running. New
requests remain queued, so independent manual review outside Parang is possible
while the worker is down; the control plane still observes formal review results.
Starting the worker claims eligible queued work again. Stopping the worker aborts
its current GJC processes and does not create PR-wide operator-stop records or
automatically retry failed executions. Existing explicit Stop/Retry state is
preserved. Restarting the control plane must not revoke healthy worker leases.
Durable dashboard cancellations reach worker children on the next claim heartbeat
(10 seconds by default), rather than through an in-process callback.

The control-plane `/metrics` endpoint covers observation/ingress. Worker execution
metrics are separate at `http://127.0.0.1:8788/metrics`; change the port with
`PARANG_WORKER_METRICS_PORT`. Scrape both processes to retain execution counters.
The worker metrics listener does not serve the dashboard or accept webhook traffic.

### User-service installation

For the user-service deployment, install the templates under `systemd/user` only
after the old unified daemon's reviews have drained (or interruption is authorized):

```sh
install -m 0755 systemd/user/parang-stage-runtime ~/.local/bin/parang-stage-runtime
install -m 0644 systemd/user/parang.service ~/.config/systemd/user/parang.service
install -m 0644 systemd/user/parang-review-worker.service ~/.config/systemd/user/parang-review-worker.service
systemctl --user daemon-reload
systemctl --user enable --now parang.service
systemctl --user enable --now parang-review-worker.service
```

Stop the old unified service before this installation; `enable --now` does not
restart an already-running process. The stager uses separate disk-backed
`~/.local/share/parang/runtime/control/current` and `worker/current` roots.
Restarting one role replaces only its own files, never the sibling's runtime.
The worker path calls `stageReviewWorkerRuntime`, verifies the copied SDK patches,
writes `STAGING-RECEIPT.json`, and promotes `current` as a symlink to the stable
manifest-bound release. Previous worker releases remain available for rollback;
the application directory itself is not renamed after verification. The worker
verifies again at startup. A control-plane-only staging copy is not suitable for
worker execution. Do not prune a release still used by any running process.
Do not reuse the former shared tmpfs staging root: it cannot safely be replaced
while the other role runs, and holding two bundles can exhaust the user tmpfs.

```sh
systemctl --user stop parang-review-worker.service     # Keep web and monitoring
systemctl --user start parang-review-worker.service    # Resume eligible queue
systemctl --user restart parang-review-worker.service  # Restart execution only
systemctl --user restart parang.service                # Restart web/monitoring only
```

Run only one control plane and one worker per database. A kernel file lock rejects
a second worker before it can claim jobs, including direct CLI invocations.

## Credentials

Set `PARANG_GITHUB_USER_TOKEN` in `/etc/parang/parang.env` for the Parang host
processes. Set `PARANG_GITHUB_WEBHOOK_SECRET` and the webhook URL only when a
repository explicitly enables webhooks; polling alone needs neither. Never pass
GitHub credentials, `gh`, publisher sockets, or publication tools to the GJC main
session or any child. Parang's host is the sole publisher.

Prepare `/var/lib/parang/gjc-agent/models.yml` (or
`$PARANG_GJC_AGENT_DIR/models.yml`) as the worker's service user. The directory
must be private (`0700`); the file must be an owned regular file (`0600`), not a
symlink or hard link, at most 4 MiB. The host opens a private model registry from
this file; it does not reuse interactive GJC settings, ambient auth storage,
discovery refreshes, or a credentialed CLI. There is no production CLI-path
override to configure.

The selected profile must define **all five roles**: `default`, `executor`,
`architect`, `planner`, and `critic`. Select exact, unambiguous model IDs from
explicitly configured providers, and keep `required_providers` consistent with
that selection. Do not rely on wildcard selectors, implicit role defaults, or an
ambient provider catalog. Define each selected provider's endpoint, transport/API,
and models as required by the GJC model-registry schema. Each authenticated
provider needs an explicit model-only `apiKey` or `apiKeyEnv` (including the
supported `openaiCompat` equivalents); an explicitly unauthenticated provider may
use `auth: none` only when appropriate for its actual endpoint.

Prefer `apiKeyEnv` to reference a model-only variable whose secret value is in the
protected worker host environment. Do not put an environment-variable name in
`apiKey` and expect it to be resolved. Never use `GH_*`, `GITHUB_*`, `PARANG_*`, or
`COPILOT_GITHUB_TOKEN` as model credential sources. Executable credential commands
(`!command`), relative/file-based configuration, embedded endpoint credentials,
ambient cloud credential chains, and external agent-process credentials are
unsupported. The child receives selected model metadata and a bounded model-only
transport, not provider secrets, registry files, endpoints, or publisher access.

Keep the registry and secret environment file outside the source, staged release,
corpus, and public logs. The control plane needs no model-provider credentials or
review workspace. Rotating a provider credential does not grant a sealed result
new publication authority.

For Slack ingress set both `PARANG_SLACK_SIGNING_SECRET` and
`PARANG_SLACK_BOT_TOKEN`. Discord requires `PARANG_DISCORD_PUBLIC_KEY`.
The optional review dashboard is enabled only when both
`PARANG_DASHBOARD_USER` and `PARANG_DASHBOARD_PASSWORD` are set. Use a long,
random password, keep the environment file mode `0640` and owned by
`root:parang`, and never put these credentials in a repository or a reverse
proxy configuration committed to source. Basic authentication protects the
HTML page and every `/dashboard/api/*` request; it is not a substitute for
TLS.

## Native analysis and publication contract

Each production analysis uses one native GJC main session with native tasks,
recovery, and IRC. It reads a frozen corpus of full relevant code, head/base/
merge-base history, affected consumers, and exact-head CI evidence. This is static
inspection: no PR tests, builds, hooks, or arbitrary commands execute. Every scope
requires completed initial coverage and a separate omission sweep, even for a
small or apparently clean PR. Every reportable candidate version requires an
explicitly assigned independent verifier distinct from its discoverer. Evidence,
counterevidence, and dispositions remain append-only; failed or incomplete work
never becomes an approval or a fallback comment.

The original claim starts a single **60-minute** budget covering preparation,
native recovery, at most **two** meaning-preserving format repairs across the
entire run, and cleanup/settlement. A native revision preserves earlier records;
it does not reset that deadline or repair allowance. Incomplete stages, missing
evidence, rejected results, or failed cleanup produce no sealed publishable result.
Deadline expiry and worker shutdown do not automatically replay model analysis.
An eligible later operator Retry admits a separate run and preserves the failure.

Within an active run, the native session may recover an SDK-proven child runtime
limit through the existing exact-contract replay protocol. The host requires a
runtime-limit event bound to the immutable allocation, child session and resource
run, followed by actual terminal settlement and cleanup; an aborted message or
elapsed time is not authority. User/root cancellation and the overall deadline
remain terminal. Each replay chain permits at most two replacement attempts;
the separate three-response replay-argument correction budget does not reset it.
Partial evidence and failed attempts remain in the ledger, and the replacement
must independently complete its required work. The child runtime limit remains
ten minutes; replay does not extend the original review deadline.

Initial production admission binds the original job/claim and evidence epoch,
exact snapshot, request authority, description, policy/CI, authenticated viewer,
publication mode, selected profile and role mappings, prompt, and verified
runtime identity. This authority is immutable: it cannot be attached, refreshed,
or substituted after analysis has started or when the result is sealed. Isolated
no-post results have no production admission and cannot be promoted into reviews.

Only Parang's host publisher submits the canonical sealed body through GitHub's
native `/repos/{owner}/{repo}/pulls/{number}/reviews` endpoint with the exact
`commit_id`. A currently requested non-self PR uses `APPROVE`/`REQUEST_CHANGES`;
self-authored or not-currently-requested PRs use `COMMENT` with the textual
verdict, subject to `commentOnSelfReview`. Missing request metadata fails closed.
Fresh publication gates must still match the immutable original authority.

Publication recovery is **publication-only**, never a reason to run GJC again.
Before POST, retained pending/deferred work can retry only the same sealed body
under the same authority and fresh gates. Once POST may have crossed the durable
fence, uncertain delivery permits only read-only reconciliation against the exact
authenticated, commit-bound review; neither blind reposting nor changed-body
fallbacks are allowed. A reconciliation outcome does not invent new analysis or
publication authority. Operator Retry of a runtime failure remains blocked by
existing, pending, or uncertain publication evidence.

Private analysis, production-admission, final-result, and comparison-report
artifacts expire after **30 days** (terminal-run retention for analysis records).
The worker publication cycle purges expired production artifacts; the isolated
CLI provides its own purge operation. Retention is independent of checkout
cleanup. Public status exposes only safe identifiers and outcome summaries, not
raw evidence, model configuration, review-analysis records, or credentials. Protect
database backups separately; a live-database purge does not erase existing backups.
The default `backupSqlite`/`restoreSqlite` helpers omit private quality payloads
from a private staging copy before atomic publication: raw records, attempts,
sealed bodies, admission JSON and linked publication bodies are not exported.
They retain original states, deadlines, retention times, claim/fence identities
and digests, recording the actual omission time as `backup_export`. The source
database is unchanged. A restored backup cannot resume or republish the omitted
analyses. Unmanaged historical backups remain the operator's retention obligation.

## Ingress

Use the configured public HTTPS address for GitHub:

```sh
parang repo add --id example-owner-example-repository --provider github \
  --external-id example-owner/example-repository --owner example-owner \
  --name example-repository --default-branch main --enabled true
```

GitHub delivers to `/webhook`; Discord and Slack use `/ingress/discord` and
`/ingress/slack`. The daemon provisions configured repository webhooks at
startup. Restrict the reverse proxy to HTTPS and expose `/metrics` only to the
monitoring network. Publish `/dashboard` only through that HTTPS proxy, with
the proxy forwarding the original host and origin. The dashboard is an
inline, dependency-free board; it polls bounded status data and provides
priority, cancellation, and hot concurrency controls. Leave both dashboard
variables unset when the operator UI is not required.

The Reviews tab's **Review executions** table reads durable `review_runs`, not
the legacy controller-session store. It lists up to 200 worker attempts with
active work first, exact-attempt start/finish timestamps, safe outcome summaries,
and verified GitHub review links. Times are rendered in the browser's local time
zone; missing terminal timestamps remain explicitly unrecorded. COMMENT reviews
are not approvals, and execution completion alone is not publication proof.
The visible tab polls every five seconds; a refresh failure preserves prior rows
with a stale-data warning. `GET /dashboard/api/sessions` now returns this execution
projection. Both Reviews and Overview stop running work through
`POST /dashboard/api/cancel` with required `{jobId, attempt}`. An omitted or invalid
attempt is rejected with 400; a stale attempt returns 409 without changing work.
Overview cancels waiting work separately through `POST /dashboard/api/cancel-queued`
with `{jobId, queuedAt, afterAttempt}` from the displayed card's `cancellation`
target. This succeeds only while that exact queue timestamp and last attempt
number remain current and the job is still unclaimed. A claim or retry invalidates
the old target, including a retry that returns the same job to the queue. Refresh
and confirm the current card after a conflict; neither endpoint accepts an
unfenced job-only cancellation. Both require the existing authentication and
same-origin checks. The legacy session-cancel HTTP route is removed; intentional
CLI/chat/lifecycle job cancellation remains internal and unchanged.

Overview's **Updated** row has a right-aligned **Newest first / Oldest first**
toggle. Each status column is sorted independently by the card's recorded
`updatedAt` activity timestamp, not by the API response time or worker heartbeat.
Equal timestamps retain their incoming order and absent timestamps stay last in
both directions. The choice is local to the open page and survives polling/tab
changes; a full reload starts newest-first. Toggling does not make a request,
change priority, overwrite an edited concurrency target, or replace a refresh
error with a success message. Worker scheduling remains unchanged.
Activity uses the displayed request/job/run, CI status transition, submitted
review, publication event, or operator stop. Repeated unchanged observations and
heartbeat renewals do not make a card newer. A merged card uses first recorded
merge observation, not an upstream merge time. Priority-only edits do not have a
durable event timestamp and therefore do not move a card by time; reconciliation
cards retain their publication fence time until stronger event evidence exists.

Set the Overview concurrency target to **0** to pause new review execution, or
POST `{"value":0}` to `/dashboard/api/concurrency` with the dashboard's normal
authentication and same-origin requirements. Eligible queued PRs, manual
requests, and Retry attempts remain queued; priority does not bypass the pause.
Review executions already in progress retain their leases and finish normally;
this is not a publication kill switch. Publication-only recovery and read-only
reconciliation are distinct from admitting another analysis. A claim committed
before the zero-setting write belongs to that draining population. Set **1–32** to
resume on the next worker poll (normally within one second, subject to rate
limits and admission gates), without a restart. Discovery, CI observation,
webhooks, lease reconciliation, and cleanup continue while paused.

Concurrency precedence is the saved dashboard target, an injected runtime
override (embedding/tests), config `maxConcurrentReviews`, then default **3**.
The saved target, including **0**, survives process restarts. A config-only zero
gates the worker but does not create a dashboard settings row; changing the file
does not live-reload concurrency or override a saved positive dashboard target.

An explicit dashboard/chat stop keeps the PR in **Inactive** until the operator
uses **Retry** or **Hide stopped card**. Hiding only removes the card from the
dashboard; it preserves the stop, request history, and published reviews. The
dismissal survives restarts and applies to that stop, not a later stop after an
explicit retry. `POST /dashboard/api/dismiss-stopped` requires the displayed
card's `jobId` and `stopToken`; a stale stop identity is rejected with HTTP 409.
A hidden job can still be explicitly retried through
`POST /dashboard/api/retry` with its `jobId`. Polling, CI changes, new commits, policy
refreshes, and daemon restarts do not clear the stop. Prior completed-review
evidence is retained but does not hide the stopped card. Retry observes the
current GitHub head, description, repository policy, and required CI, then
atomically releases that stop and queues a new manual attempt. Failed validation
leaves the stop intact; repeated clicks cannot admit duplicate attempts. This is
an explicit operator action, not automatic retry of failed model executions.

An **Inactive / FAILED** card with completion code `runtime_failure` can also
offer **Retry**. The server captures the failed attempt and evidence identity,
rechecks the current GitHub PR, authenticated review evidence, policy and CI,
then atomically admits one fresh manual attempt. A newer attempt, competing
live job, operator stop, publication fence or effective review blocks admission.
The failed run remains in history; retry does not release a Stop or automatically
replay model failures. Exhausted, rejected and publication-related failures are
not included in this runtime-failure retry path.

## Isolated review-quality test runtime

The native review-quality path is wired into the production worker in source;
this does not establish that the currently running service has deployed it. The
isolated CLI remains a separate no-post benchmark/test entrypoint, not a prototype
publisher or an automatic pilot. Create an independent source/dependency snapshot
without restarting either service or installing patches into the current GJC
process:

```sh
bun scripts/stage-review-test-runtime.ts
```

The JSON receipt identifies a fresh private directory under `/tmp` or `/var/tmp`,
its `runtime-manifest.json`, source/output digests, and verification commands.
Run those commands with that directory as the working directory. Staging copies
files rather than sharing writable dependency inodes, excludes credentials and
runtime databases, validates exact package patch targets, and never launches the
production daemon or worker. It fails on unknown dependency source drift.

The staged one-shot entrypoint is separate from the operational worker:

```sh
bun --no-env-file src/cli/review-quality.ts --help
bun --no-env-file src/cli/review-quality.ts inspect --state /path/to/private-quality-state --run RUN_ID
bun --no-env-file src/cli/review-quality.ts purge --state /path/to/private-quality-state
bun --no-env-file src/cli/review-quality.ts compare --state /path/to/private-quality-state --input /path/to/comparison.json
```

`run` requires explicit `--state`, `--corpus`, `--models`, `--preset`, `--mode`,
`--pr`, repeated `--scope` values and `--allow-model-inference`; it incurs model
costs. The state directory must already exist, be owned and mode 0700, and be
empty on first use. Never use an operational database or runtime directory.
The corpus must be an independently frozen manifest created by
`createFrozenReviewCorpus`, not an arbitrary checkout. Both baseline and improved
modes use the same read-only inspection, native orchestration and host-only
completion boundary. The improved mode requires initial scope coverage, a
separate omission sweep, and candidate-version-bound independent verification.

Code-evidence citations are validated against complete host-frozen source bytes
before a durable evidence ACK. An invalid location returns recoverable
`citation_invalid` feedback without a record ID or digest; the originating child
must reinspect and explicitly submit a valid location before its stage can refer
to that evidence. At most eight invalid-citation responses are allowed per native
session; the ninth fails the run. Rejected writes consume neither durable evidence
slots nor format-repair permits, and they never reset the original deadline.
The host never clamps a range, fabricates a source location, or
rewrites an existing record. Integrity and authorization failures remain terminal,
and final source validation remains independently required before sealing.
This prevents an invalid citation from poisoning an immutable stage dependency;
it does not reopen a failed run or grant stage-replacement authority after a final
rejection. Previously failed runs retain their original evidence and status.

Host-issued permits retain rejected submissions and allow at most two
meaning-preserving format repairs. A mistyped unknown attempt ID can enter this
rejection-and-repair path only when all other permit fields match the current
unconsumed host permit and native root/basis binding remains valid. The raw final
is never corrected or accepted automatically: the session must request a fresh
format-repair permit and resubmit the unchanged result. Known stale/cross-run
IDs and additional binding drift do not qualify for this recovery.
New native inspection can produce explicit
append-only disposition revisions without resetting the original 60-minute
deadline. Citation rejection is not approval; missing work or failed cleanup
produces no sealed result. Successful no-post results retain the exact rendered
body and displayed finding IDs in the private database. `purge` removes expired
records and comparison reports after 30 days, independently of checkout cleanup.
Comparison requires a fresh five-PR, twenty-run baseline/improved evaluation and
independent evaluation completion, including clean outputs and never-proposed
defect inspection. That evaluation needs separate explicit approval; a staging,
test, or comparison command does not execute or authorize it, establish objective
truth, or demonstrate an accuracy gain. Do not describe it as completed without
its retained evaluation evidence.

The pinned dependency patches fix native yield teardown ordering, cancellation
during teardown, an uncollected native-await deadline timer, and JSON Schema
serialization on the model-only transport. They do not bypass resource-ledger
settlement, synthesize successful terminal events, or restore a custom scheduler.
Do not run a root-checkout dependency installation or restart production services
as part of this test procedure.

Deterministic native tests prove lossless evidence/final records beyond 16 KiB,
real task lifecycle, and failure boundaries. The opt-in actual-model fixture uses
small exact evidence to exercise configured models and native collaboration; it
is not a quality benchmark or proof of large-output model fidelity. Within the
staged directory, actual model checks require explicit
`PARANG_REVIEW_LIVE_PREREQUISITE=1`, `PARANG_REVIEW_MODELS_PATH`, and
`PARANG_REVIEW_PRESET`. Keep publisher credentials outside its confined child.
Passing these fixtures does not pass the full authority/baseline/preset gates or
authorize real-PR evaluation, publication, or production deployment.

## Recovery and rollback

Inspect each role separately with `systemctl status` and `journalctl -u` for
`parang` or `parang-review-worker` (add `--user` for user services). Independent
starts reconcile expired leases only, not healthy claims held by the sibling.
After a crash, an unexpired claim remains protected until its lease expires;
process exit alone does not prove a formal review was absent. GitHub completion
observation remains authoritative, and runtime failures are not automatically
retried. Do not delete stop records, claims or publication evidence to force a run.

For a code rollback or shared database/schema change, first stop the worker,
then stop the control plane, retain the database and GJC state, and deploy a
compatible build of both roles. Start the control plane first, then the worker.
Parang's host remains the sole native-review publisher; neither role merges pull
requests. Keep the previous manifest-bound release at its original realpath for
rollback. Do not replace SDK files in place or bypass startup verification.

Before analysis, fresh PR metadata selects the host's publication mode.
A self-authored PR (`commentOnSelfReview = true`) or a PR with no current direct
review request to the authenticated viewer uses a GitHub `COMMENT` review.
A requested, non-self PR uses `APPROVE`/`REQUEST_CHANGES`. Missing request data
fails closed; historical request events and the manual admission flag do not
determine publication mode. The native analysis session never receives publishing
instructions or credentials. Parang posts COMMENT reviews with a native
`commit_id` and a Parang comment-review marker. Parang
accepts only that authenticated, head-bound review as `COMMENTED` completion;
ordinary discussion comments do not complete a job. Disabling the setting
disables self-review publication, not review requests for other authors.

## Exact-head review-request authority rollout

Use this sequence when changing how persistent GitHub reviewer assignments are
bound to PR heads and durable request epochs.

The targets below are incident-specific examples, not authorization to run a new
PR pilot. Refresh their eligibility and obtain approval for any live execution.
The single-role commands below assume a control-plane-only deployment with an
already verified independent worker release. For worker, SDK, shared-directory,
or schema changes, use the two-role stop/verified-release/start procedure above;
stopping the daemon alone neither stops publication nor makes worker files safe
to replace.

### Phase 0: stopped-service preflight

Stop the daemon before inspecting or replacing its control-plane runtime. Leave
worker execution enabled only when that live smoke is explicitly authorized.
Record the current GitHub head and direct requested reviewers, then compare them
with the durable request row without changing either system:

```sh
sudo systemctl stop parang.service
gh pr view 4922 --repo Yeachan-Heo/gajae-code --json headRefOid,state,isDraft,reviewRequests
gh pr view 4784 --repo Yeachan-Heo/gajae-code --json headRefOid,state,isDraft,reviewRequests
sudo -u parang /usr/bin/bun -e 'import { Database } from "bun:sqlite"; const db = new Database("/var/lib/parang/parang.sqlite", { readonly: true }); console.log(db.query("SELECT pull_request_number,head_sha,request_epoch,cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number IN (4922,4784) ORDER BY pull_request_number").all("yeachan-heo-gajae-code")); db.close();'
```

Do not continue if either PR is closed, draft, no longer directly requests the
service viewer, or the deployment source fails its verification gates.

### Phase 1: deploy and bounded first poll

Deploy the verified control-plane release, start one daemon, and allow one reconciliation
interval. Publication may occur if every normal exact-head gate is already
satisfied; there is no mixed mode that admits work while globally withholding
publication.

```sh
set -euo pipefail
cleanup_exact_head_smoke() {
  sudo systemctl stop parang.service
  sudo rm -f /run/systemd/system/parang.service.d/exact-head-smoke.conf \
    /run/parang-exact-head-smoke.env
  sudo systemctl daemon-reload
}
trap cleanup_exact_head_smoke EXIT
sudo install -d /run/systemd/system/parang.service.d
printf 'PARANG_POLL_INTERVAL_MS=3600000\n' | sudo tee /run/parang-exact-head-smoke.env >/dev/null
printf '[Service]\nEnvironmentFile=/run/parang-exact-head-smoke.env\n' | \
  sudo tee /run/systemd/system/parang.service.d/exact-head-smoke.conf >/dev/null
sudo systemctl daemon-reload
sudo systemctl start parang.service
sudo systemctl is-active parang.service
sudo systemctl show parang.service -p MainPID -p ExecMainStatus -p NRestarts
START_PID=$(sudo systemctl show parang.service --value -p MainPID)
START_RESTARTS=$(sudo systemctl show parang.service --value -p NRestarts)
sleep 120 # bounded completion window for the one immediate startup poll
CAPTURE_PATH=${CAPTURE_PATH:-/tmp/parang-exact-head-dashboard.json}
MAIN_PID=$(sudo systemctl show parang.service --value -p MainPID)
END_RESTARTS=$(sudo systemctl show parang.service --value -p NRestarts)
test "$MAIN_PID" = "$START_PID"
test "$END_RESTARTS" = "$START_RESTARTS"
sudo /usr/bin/bun -e 'const [pid,out] = Bun.argv.slice(-2); const bytes = new Uint8Array(await Bun.file(`/proc/${pid}/environ`).arrayBuffer()); const env = Object.fromEntries(new TextDecoder().decode(bytes).split("\0").filter(Boolean).map((entry) => { const at = entry.indexOf("="); return [entry.slice(0, at), entry.slice(at + 1)]; })); if (!env.PARANG_DASHBOARD_USER || !env.PARANG_DASHBOARD_PASSWORD) throw new Error("dashboard basic authentication must be enabled"); const response = await fetch(`http://127.0.0.1:${env.PARANG_HTTP_PORT || "8787"}/dashboard/api/status`, { headers: { Authorization: `Basic ${btoa(`${env.PARANG_DASHBOARD_USER}:${env.PARANG_DASHBOARD_PASSWORD}`)}` }, signal: AbortSignal.timeout(10_000) }); if (!response.ok) throw new Error(`dashboard returned ${response.status}`); await Bun.write(out, await response.arrayBuffer());' "$MAIN_PID" "$CAPTURE_PATH"
cleanup_exact_head_smoke
trap - EXIT
```

Stop immediately if the service restarts, either PR disappears despite a live
direct assignment, the durable head differs from GitHub after a completed poll,
duplicate same-head jobs appear, or an old sealed epoch advances toward
publication.

### Phase 2: authority and dashboard proof

With the daemon stopped after that single poll, inspect the exact durable rows:

```sh
sudo -u parang /usr/bin/bun -e 'import { Database } from "bun:sqlite"; const db = new Database("/var/lib/parang/parang.sqlite", { readonly: true }); const repository = "yeachan-heo-gajae-code"; for (const sql of ["SELECT pull_request_number,head_sha,request_epoch,cleared_at FROM review_requests WHERE repository_id = $repository AND pull_request_number IN (4922,4784) ORDER BY pull_request_number", "SELECT id,pull_request_number,head_sha,request_epoch,state FROM review_jobs WHERE repository_id = $repository AND pull_request_number IN (4922,4784) ORDER BY pull_request_number,requested_at,id", "SELECT pull_request_number,head_sha,request_epoch,COUNT(*) AS duplicates FROM review_jobs WHERE repository_id = $repository AND pull_request_number IN (4922,4784) GROUP BY pull_request_number,head_sha,request_epoch HAVING COUNT(*) > 1", "SELECT id,pull_request_number,head_sha,request_epoch,evidence_epoch,state,action_key FROM review_publication_intents WHERE repository_id = $repository AND pull_request_number IN (4922,4784) ORDER BY pull_request_number,created_at,id"]) console.log(sql, db.query(sql).all({ $repository: repository })); db.close();'
CAPTURE_PATH=${CAPTURE_PATH:-/tmp/parang-exact-head-dashboard.json}
/usr/bin/bun -e 'const path = Bun.argv.at(-1); const status = await Bun.file(path).json(); console.log(status.cards.filter((card) => card.pullRequestNumber === 4922 || card.pullRequestNumber === 4784));' "$CAPTURE_PATH"
```

For PRs #4922 and #4784, verify all rows and the captured dashboard card refer
to the same GitHub head: `snowykr` is directly requested, the open durable row
uses that head and authenticated request-event epoch, no `(head, request_epoch)`
job group has `duplicates` greater than one, no old-epoch publication intent
advanced, and every card remains bound to that head and epoch. Normal workers
remain enabled during the smoke window, so a current job may legitimately move
from queued through execution or publication.

For the idempotency proof, set
`CAPTURE_PATH=/tmp/parang-exact-head-dashboard-second.json`, repeat the complete
Phase 1 block, and repeat both Phase 2 commands against the second capture.
The request epoch must remain unchanged, and job/publication identities must
remain free of duplicates. Job and current-epoch publication states may advance
monotonically under normal execution; identities must not be replaced, and an
old-epoch intent must never advance. The EXIT trap removes the smoke override
before any failure path or rollback can restart normal polling.

### Phase 3: continue or roll back

Continue only when both smoke targets converge and the service remains healthy.
After a clean comparison, confirm the smoke override is absent, start normal
polling, and verify the deployed service:

```sh
test ! -e /run/systemd/system/parang.service.d/exact-head-smoke.conf
test ! -e /run/parang-exact-head-smoke.env
sudo systemctl daemon-reload
sudo systemctl start parang.service
sudo systemctl is-active parang.service
sudo systemctl show parang.service -p MainPID -p ExecMainStatus -p NRestarts
```

On any stop condition, stop the daemon, restore its previous tested release, keep
the database and private GJC state intact, restart one daemon, and verify that
no stale job or publication intent became current during the failed interval:

```sh
sudo systemctl stop parang.service
# deploy the previous tested runtime
sudo systemctl start parang.service
sudo systemctl is-active parang.service
```

After rollback, compare GitHub heads and direct assignments with durable request,
job, and publication-intent rows before permitting another review execution.
