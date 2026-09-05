# Parang service rollout and recovery

## Service setup

Create the dedicated `parang` account and install the unit and environment file:

```sh
sudo install -d -m 0750 -o parang -g parang /etc/parang
sudo install -m 0640 -o root -g parang systemd/parang.env.example /etc/parang/parang.env
sudo install -m 0644 systemd/parang.service /etc/systemd/system/parang.service
sudo systemctl daemon-reload
sudo systemctl enable --now parang
sudo systemctl status parang
```

Set repository policy in `/etc/parang/config.toml`. Omit `[gjc]` for the built-in
default preset. An explicit `gjc.preset` must name a valid profile in the
service-owned GJC state directory.

The daemon rereads its original configuration file at the start of each review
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

## Credentials

Set `PARANG_GITHUB_USER_TOKEN` and `PARANG_GITHUB_WEBHOOK_SECRET` in
`/etc/parang/parang.env`. Provision the selected GJC profile's provider
credential in the service-owned registry at `/var/lib/parang/gjc-agent`, as the
`parang` service user. The registry supports either an OAuth session or a
provider API key; do not put either credential in the environment file or an
operator home directory. `ExecStartPre` refreshes that registry and verifies the
selected profile can resolve its credential before the daemon starts.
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

An explicit dashboard/chat stop keeps the PR in **Inactive** until the operator
uses **Retry** on that stopped card. Polling, CI changes, new commits, policy
refreshes, and daemon restarts do not clear the stop. Prior completed-review
evidence is retained but does not hide the stopped card. Retry observes the
current GitHub head, description, repository policy, and required CI, then
atomically releases that stop and queues a new manual attempt. Failed validation
leaves the stop intact; repeated clicks cannot admit duplicate attempts. This is
an explicit operator action, not automatic retry of failed model executions.

## Recovery and rollback

Inspect failures with `systemctl status parang` and `journalctl -u parang`.
Restart with `sudo systemctl restart parang`; startup first closes native claims,
runs the exact-target GET-only publication reconciler, and awaits the native-tree
custody repair barrier until no repair claim remains unresolved. It enables native
claims only after authenticated snapshot, checkout, engine, owner, private
SDK-state, and content-addressed worker-bundle preflight succeeds. A normal
worker loss retains its exact owner for same-tree continuation; only terminal
repair finalization releases that owner. Do
not run two daemons against one database.

Schema 54 classifies an incomplete pre-custody tree with no authenticated launch
material as `legacy_custody_unknown`. That outcome is terminal and must not be
used as synthetic review evidence. Inspect custody before enabling traffic:

```sh
sudo -u parang /usr/bin/bun -e 'import { Database } from "bun:sqlite"; const db = new Database("/var/lib/parang/parang.sqlite", { readonly: true }); console.log(db.query("SELECT MAX(version) AS version FROM schema_migrations").get()); console.log(db.query("SELECT id,state,failure_code FROM review_agent_trees_v2 WHERE state NOT IN (\"COMPLETED\",\"FAILED\",\"CANCELLED\") ORDER BY updated_at").all()); console.log(db.query("SELECT state,reason,COUNT(*) AS count FROM review_tree_repair_work_v2 GROUP BY state,reason ORDER BY state,reason").all()); db.close();'
```

Rollback is forward-fix safe mode, not an old-binary restart after a custody
migration. Stop the service, retain the database and service-owned GJC directory,
deploy a compatible forward fix, and start one daemon:

```sh
sudo systemctl stop parang
sudo systemctl start parang
```

While safe mode is active, native admission, repair model launches, and new POST
invocations remain disabled. Diagnostics and exact post-fence GET-only
reconciliation remain available. Never remove a custody fence, re-arm a sealed
publication action, replace a preserved SDK session, or recreate incomplete SDK
state by hand.

Parang never merges pull requests and never posts ordinary PR comments. Its only
GitHub mutation is the exact-commit formal review through the publisher gate.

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
