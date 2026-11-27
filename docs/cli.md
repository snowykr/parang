# CLI

[English](cli.md) | [한국어](cli.ko.md)

## Commands

| Command | What it does |
| :--- | :--- |
| `parang status` | Control-plane status |
| `parang review request <url>` | Queue a manual review of any pull request the account can read |
| `parang review status <url>` | What the daemon last observed for a pull request, without requesting anything |
| `parang review list` / `review show <job-id>` | Review jobs, newest first, and one job with its cancellation identity |
| `parang review cancel <job-id>` / `review retry <job-id>` | Stop a review; queue a fresh attempt (`--unresolved-post` settles an unresolved POST) |
| `parang review priority <job-id\|url> <level>` | Change a queued review's priority (`critical`, `high`, `normal`, `low` or -100..100) |
| `parang repo list` / `show` / `add` / `update` / `remove` | The repository list and each repository's policy |
| `parang runtime concurrency get` / `set <0-32>` | Reviews run at once (0 pauses new starts) |
| `parang update ...` | Update or roll back the user-unit deployment ([README](../README.md#updating)) |
| `parang config validate <path>` | Check a configuration file (and the preset, when `PARANG_GJC_AGENT_DIR` is set) |
| `parang version` | Version and source revision |
| `parang daemon` / `parang review-worker` | The two service processes |

`parang help <command>` shows every option. `repo update` takes `--enabled`, `--require-passed-ci`, `--use-webhook` and `--comment-on-self-review` (each `true` or `false`), `--ci-source rest_check_runs|graphql_status_check_rollup`, and `--required-ci-checks '<json array>'` (`'[]'` clears it). `repo add <owner/name>` reads the repository and its default branch from GitHub (`--default-branch` must match it). Without `--id` its id is `github-` followed by the SHA-256 of the lowercase `owner/name`, the id the dashboard gives too; `repo list` shows it. `repo bind-host`, `repo recovery-list` and `repo attest-publication` are offline recovery commands described below.


The CLI is a daemon client suitable for external agents. Help works without a daemon, configuration, database, or credentials. Set a separate random `PARANG_CONTROL_TOKEN` in the daemon environment to enable the machine API, then give the CLI only that token and the daemon URL:

```bash
parang --help
parang repo update --help
export PARANG_CONTROL_URL=https://localhost:8787
export PARANG_CONTROL_TOKEN='<same dedicated token as daemon>'
parang repo add YOUR_ORG/YOUR_REPO --id YOUR_ORG/YOUR_REPO --json
parang repo show YOUR_ORG/YOUR_REPO --json
parang repo list --json
parang repo update YOUR_ORG/YOUR_REPO --require-passed-ci true --json
parang repo update YOUR_ORG/YOUR_REPO --require-passed-ci false --json
parang repo update YOUR_ORG/YOUR_REPO --use-webhook true --json
parang repo update YOUR_ORG/YOUR_REPO --use-webhook false --json
parang repo update YOUR_ORG/YOUR_REPO --enabled false --json
parang repo update YOUR_ORG/YOUR_REPO --enabled true --json
parang review request https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --json
parang review status https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --limit 20 --offset 0 --json
parang review list --repo YOUR_ORG/YOUR_REPO --state RUNNING --limit 20 --offset 0 --json
parang review list --repo YOUR_ORG/YOUR_REPO --state QUEUED --limit 20 --offset 0 --json
parang review show '<job-id>' --json
parang review priority '<job-id>' high --json
parang review priority https://github.com/YOUR_ORG/YOUR_REPO/pull/123 -20 --json
parang runtime concurrency get --json
parang runtime concurrency set 3 --json
parang runtime concurrency set 0 --json
```

Concurrency is a durable simultaneous-PR limit from **0 through 32**, not a count of sub-agents inside each review. Zero pauses new starts; reducing it lets existing reviews drain without cancellation.

`review status` reads only daemon-held evidence for a `github.com` PR URL (or an exact registered enterprise host/repository identity). It never registers, enqueues, fetches private PR details or checks GitHub access. `remoteAccess: not_checked` means a missing/private/inaccessible remote PR cannot be distinguished live. `never_seen` and `registration` distinguish an unknown PR from an unregistered repository; `registered_no_review` means an observed PR has no job. `stale_head` means only older-head jobs exist. `observedHead` includes its source and observation time, **not a guarantee of the current GitHub head**. `currentJob` is the newest request for that head, independent of history paging; `latestJob` may refer to an older head. `history.hasMore` supports bounded pagination. Native attempts and publication identity/state/target/verdict are exposed when recorded; a completed job alone is not proof of a published review, and raw errors/tokens are never returned. The PR link is canonical; a review-specific URL is not available in this local projection.

If the latest request and CI observations have the same timestamp but disagree on the head, `review status` reports `ambiguous_head`, with `observedHead.sha` and `currentJob` set to null rather than guessing their order. A historic job for a repository without a bound GitHub host likewise has a null `pullRequestUrl` until the host is explicitly bound.

Publication fields describe only the job's current evidence epoch. When a job is reused for a newer request, earlier publication records remain durable but are not projected by these CLI review views.

The CLI and dashboard share the same daemon control operations, including the existing explicit manual-review admission behavior. Automatic review admission still uses the repository CI policy; CLI requests do not add a new force/bypass flag. Acceptance is not review completion. `review request` returns `{outcome, jobId, message, jobs}`: `accepted` queued a new review (also for a head that was already reviewed, failed, cancelled or stopped), and `live` means the queued or running review `jobId` of the pull request's current head and base already answers the request and nothing was queued (a queued automatic review of the head is taken over instead, as the same job). It queues nothing and fails with `CONFLICT` (exit 4) and a message naming the reason when the pull request is closed or merged (`closed`), a review POST for its current head is unresolved (`publication_unresolved`), or the pull request changed while it was read (`stale`). A changed base or description is not automatically requeued; request the review again. Read the returned outcome and query the job; do not automatically retry mutations after connection failure.

Use the `cancellation` identity returned by `review show`: running work requires `review cancel <job-id> --attempt <n>`; queued work requires `--queued-at <timestamp> --after-attempt <n>`. A stale identity conflicts rather than stopping newer work. `review retry <job-id>` queues a fresh attempt, at the pull request's current head, for a review that failed, was cancelled or stopped, or is waiting out a deferral; the worker claims it at once. It queues nothing and fails with `CONFLICT` (exit 4) when the review is queued or running, was already published, has an unresolved review POST for that head, or the pull request is closed. An unresolved POST is normally settled by reconciliation; if it cannot be (for example after the token was switched to another account), check the pull request on GitHub first, and if no Parang review was posted for that head, run `review retry <job-id> --unresolved-post`: it records the POST of the head of the pull request's newest attempt as not posted, with an audit record, and queues the retry (if a review was posted, this posts a second one). If the pull request has a new head by then, it is refused and nothing is recorded; a plain `review retry <job-id>` reviews the new head. `repo update <id> --enabled false|true` switches automatic reviews off or on. `repo remove` takes a repository out of the list and requests known webhook cleanup; queued and running reviews continue, manual reviews still work, history is kept, and `repo add` lists it again with automatic reviews on and its webhook off. `repo list` shows only listed repositories. Webhook changes can return `pending` while the durable intent awaits reconciliation.

`review priority <job-id|url> <level>` changes the priority of a queued review, as the priority menu on a Queued dashboard card does; a higher priority is claimed first. The level is `critical` (100), `high` (50), `normal` (0) or `low` (-50), in any case, or an integer from -100 to 100 (a negative number is a value, not an option). A pull-request URL names that pull request's queued review, whether its repository is listed or was recorded by a manual review of any repository. It returns `{status: updated, jobId, priority}`; it fails with `NOT_FOUND` (exit 3) when the job is unknown or the pull request has no queued review, and with `CONFLICT` (exit 4) when the review is already running or has finished. `review list` and `review show` report each job's `priority`.

Review reads query durable jobs, including completed work, rather than the dashboard's bounded active-card feed. `review list --limit 200 --offset 0` pages newest requests first (maximum limit 500); filters apply before pagination. `review show <job-id>` is independent of page boundaries. For a literal id beginning with a dash, put options first and use `--`, for example `parang repo show --json -- -widget`.

Repository policy edits are durable in SQLite, and restarting never changes them. Ordinary remote control commands do not open SQLite. The explicit offline recovery commands `repo bind-host`, `repo recovery-list`, and `repo attest-publication` instead open the configured local database; follow the operator recovery procedure before using them. **Every remote CLI connection requires authenticated HTTPS, including loopback**: a different local UID can occupy an unprivileged HTTP port while the daemon is stopped and capture a bearer token. Plaintext HTTP is rejected before transmitting credentials. Direct TLS transport ignores inherited proxies, verifies the certificate chain and hostname, and has no insecure bypass. `--endpoint <URL>` overrides `PARANG_CONTROL_URL`. Dashboard Basic credentials and trusted-tailnet mode do not authenticate `/control/v1`.

Offline recovery requires `PARANG_DATABASE_PATH`; `PARANG_CONFIG_PATH` selects the configuration file and defaults to `/etc/parang/config.toml`. Opening the database can create or migrate its schema. Host binding and publisher attestation write audited durable evidence; use them only under the documented operator procedure.

Use an existing HTTPS reverse proxy with a trusted certificate, or configure both `PARANG_TLS_CERT_FILE` and `PARANG_TLS_KEY_FILE` **before starting the single daemon** to enable TLS on its existing listener (dashboard, webhook and control URLs then use HTTPS). Restrict the private key to the daemon owner. For a private CA, give the CLI its public PEM certificate via `PARANG_CONTROL_CA_FILE`; never distribute the server key. A local development setup can create a private identity without administrator access:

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

The TLS files are optional for a polling/dashboard-only HTTP daemon or when a trusted HTTPS proxy terminates TLS; the CLI itself never permits HTTP. An SSH tunnel must retain verified TLS inside the tunnel. This deliberately tightens #34's original trusted-loopback HTTP exception after the native review identified cross-UID port takeover.

`--json` returns `{ok:true,data}` on stdout or `{ok:false,error:{code,message,diagnosticId?}}` on stderr. When the daemon can log a failure it adds a random per-request `diagnosticId` that matches `[diagnostic …]` on the daemon's diagnostic log line; text mode appends the same suffix and requests without a logged failure omit the field. Exit codes: `0` success, `2` usage, `3` not found, `4` conflict, `5` connection/authentication unavailable, `1` unexpected failure. A successful RPC may still report a domain outcome such as `live` or `pending`; inspect `data`. Credentials must stay in the environment, not command arguments. MCP, wait/watch, transport request deduplication, and Unix sockets are not implemented.
