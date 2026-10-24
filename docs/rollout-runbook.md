# Parang service rollout and recovery

## Service setup

Create the dedicated `parang` account and install the unit and environment file:

```sh
sudo install -d -m 0750 -o parang -g parang /etc/parang
sudo install -m 0640 -o root -g parang systemd/parang.env.example /etc/parang/parang.env
sudo install -m 0644 systemd/parang.service /etc/systemd/system/parang.service
sudo install -m 0644 systemd/parang-review-worker.service /etc/systemd/system/parang-review-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now parang parang-review-worker
sudo systemctl status parang parang-review-worker
```

Set repository policy in `/etc/parang/config.toml`. Omit `[gjc]` for the built-in
default preset. An explicit `gjc.preset` must name a valid profile in the
service-owned GJC state directory.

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

The workspace janitor treats `PARANG_CLEANUP_MAX_AGE_MS` only as a scan delay.
It can remove a checkout only when its durable custody record, terminal job
state, and publication-recovery state authorize the recorded quarantine path.
Closed PR status, mtime, and process-local activity never authorize removal.
Unknown or legacy unmarked workspace children remain preserved. Historical
SQLite backups and `PARANG_GJC_AGENT_DIR` state are operator-owned and are not
Parang cleanup targets.

## Credentials

Set `PARANG_GITHUB_USER_TOKEN` and `PARANG_GITHUB_WEBHOOK_SECRET` in
`/etc/parang/parang.env`. Provision the selected GJC profile's provider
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
TLS.

## Ingress

Use the configured public HTTPS address for GitHub:

```sh
export PARANG_CONTROL_URL=https://localhost:8787
# Set PARANG_CONTROL_TOKEN to the daemon's dedicated random control token.
parang repo add example-owner/example-repository --json
parang repo update example-owner/example-repository --use-webhook true --json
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
chat/lifecycle cancellation remains internal. CLI cancellation now uses the same
attempt/queue-fenced daemon controls through authenticated `POST /control/v1`.

The machine endpoint is enabled only when `PARANG_CONTROL_TOKEN` is set; an
explicit empty token is invalid. Use a separate long random token and restrict
`/control/*` at the proxy/firewall. Browser Origin requests are rejected. There
is no dashboard-auth or trusted-tailnet bypass. Every CLI connection requires
authenticated HTTPS, including loopback; an untrusted local UID can capture a bearer
by occupying a stopped daemon's HTTP port. HTTP is rejected before any token is sent.
Use a trusted HTTPS reverse proxy or configure both `PARANG_TLS_CERT_FILE` and
`PARANG_TLS_KEY_FILE` on the existing daemon listener before startup. Private CAs
use `PARANG_CONTROL_CA_FILE` on clients; certificate and hostname checks cannot be
disabled. Protect the server key, and retain verified TLS inside SSH tunnels.
CLI clients need no SQLite or GitHub credentials and never initialize repository
state. Direct TLS transport ignores inherited proxy variables. `parang --help` and nested
help work without production environment variables. Use `--json` for agents and
read domain outcomes as well as exit codes. There are no automatic mutation
retries, transport request-id deduplication, or wait/watch commands.

For a user-local executable, run `bun run install:local --prefix "$HOME/.local"`
from a dependency-installed checkout, then put `$HOME/.local/bin` and Bun on PATH.
This copies runtime sources/assets and production dependencies; it does not deploy,
restart services, publish a package or require privileged installation. Existing
paths are refused; upgrades use a fresh prefix. Bun 1.4.0 or newer is required by
the bundled GJC review engine; CI pins 1.4.2.
Use `parang config validate <path>`, `parang daemon`, and `parang review-worker`
outside the checkout; these remain local entrypoints. Operational commands use
the existing authenticated daemon only. See the README for installed examples.

`parang review list --state RUNNING` and `--state QUEUED` filter durable jobs before
`--limit`/`--offset` pagination. `parang review status <PR URL>` is read-only local
evidence: no GitHub access check, registration, request or remote-head refresh.
Its observation timestamp/source and `local_observation_not_live` freshness must
not be interpreted as a live remote head guarantee. History paging never changes
the selected current-head job. A completed job is not proof of publication; inspect
native attempt/publication evidence. Missing private and nonexistent PRs cannot be
distinguished without a remote access check, which this operation never performs.
`parang runtime concurrency get` / `set <0..32>` controls simultaneous PRs durably;
zero pauses starts, and lowering the limit drains existing reviews without aborts.

TOML seeds missing repositories; durable policy edits survive restart. Provider
and bundled review-policy identity are still reconciled against durable policies
to revoke stale queued work. `repo remove` disables rather than deletes history;
webhook intent can remain pending until the normal reconciliation loop succeeds.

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
this is not a publication kill switch. Worker-driven recovery of expired
`FINALIZING` reviews waits until the target is positive. A claim committed before
the zero-setting write belongs to that draining population. Set **1–32** to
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
GJC remains the sole formal-review publisher; neither role merges pull requests.

Before starting GJC, fresh PR metadata selects the publication instructions.
A self-authored PR (`commentOnSelfReview = true`) or a PR with no current direct
review request to the authenticated viewer uses a GitHub `COMMENT` review.
A requested, non-self PR uses `APPROVE`/`REQUEST_CHANGES`. Missing request data
fails closed; historical request events and the manual admission flag do not
determine publication mode. Both modes share one review prompt with only the
selected submission rules inserted, never conflicting appended instructions.
GJC posts COMMENT reviews with a native `commit_id` and a Parang comment-review marker. Parang
accepts only that authenticated, head-bound review as `COMMENTED` completion;
ordinary discussion comments do not complete a job. Disabling the setting
disables self-review publication, not review requests for other authors.

## Exact-head review-request authority rollout

Use this sequence when changing how persistent GitHub reviewer assignments are
bound to PR heads and durable request epochs.

### Phase 0: stopped-service preflight

Stop the daemon before inspecting or replacing the deployed runtime. Record the
current GitHub head and direct requested reviewers, then compare them with the
durable request row without changing either system:

```sh
sudo systemctl stop parang.service
gh pr view 4922 --repo Yeachan-Heo/gajae-code --json headRefOid,state,isDraft,reviewRequests
gh pr view 4784 --repo Yeachan-Heo/gajae-code --json headRefOid,state,isDraft,reviewRequests
sudo -u parang /usr/bin/bun -e 'import { Database } from "bun:sqlite"; const db = new Database("/var/lib/parang/parang.sqlite", { readonly: true }); console.log(db.query("SELECT pull_request_number,head_sha,request_epoch,cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number IN (4922,4784) ORDER BY pull_request_number").all("yeachan-heo-gajae-code")); db.close();'
```

Do not continue if either PR is closed, draft, no longer directly requests the
service viewer, or the deployment source fails its verification gates.

### Phase 1: deploy and bounded first poll

Deploy the verified source, start one daemon, and allow one reconciliation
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

On any stop condition, stop the daemon, deploy the previous tested runtime, keep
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
