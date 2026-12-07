<div align="center">

# PARANG

### Automated reviews. Your control.

A self-hosted review service that watches GitHub pull requests, runs GJC, and tracks what actually gets published.

**English** · [Korean](README.ko.md)

[![CI](https://github.com/snowykr/parang/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/snowykr/parang/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.4.0-18181B?style=flat-square&logo=bun&logoColor=white)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-5E6AD2?style=flat-square)](LICENSE)

[Why Parang](#why-parang) · [How it works](#how-it-works) · [Getting started](#getting-started) · [Operations](#operations) · [Development](#development)

More: [How a review runs](docs/architecture.md) · [Dashboard](docs/dashboard.md) · [CLI](docs/cli.md) · [Operations runbook](docs/rollout-runbook.md) · [Changelog](CHANGELOG.md)

</div>

---

## Why Parang

Writing a comment is only part of running a review bot. You also need to know **which commit was reviewed, whether the request is still valid, whether a review was already published, and whether interrupted work is safe to retry**.

Parang keeps that operational state in SQLite. It checks GitHub publication evidence instead of trusting a model's claim that it finished, and it distinguishes an operator's Stop from a process shutting down.

| Capability | What it does |
| :--- | :--- |
| **Request to publication** | Observes review requests, PR heads, and CI, then queues eligible work. |
| **Multi-perspective GJC review** | Critics cover five axes; GJC returns structured analysis, and Parang renders and publishes one consolidated review. |
| **Commit-bound decisions** | Validates requests, policy, CI, and publication against the relevant head. Stale observations do not authorize new work. |
| **Two independent processes** | The control plane handles the web interface and observation; the worker runs models. Same-build restarts are independent; shared-database schema upgrades require stopping and upgrading both roles together. |
| **Operator controls** | Stop, explicit Retry, priorities, concurrency adjustments, and hiding completed or stopped cards. |
| **Optional integrations** | Polling by default, with optional GitHub webhooks, signature-verified Slack and Discord ingress, and notification channels. |

> **Parang is a review service.** It does not automatically merge pull requests, and model-generated reviews do not replace human judgment.

## How it works

```mermaid
flowchart LR
    GH[GitHub PR · Requests · CI] --> CP[Control plane]
    IN[Dashboard · CLI · Chat] --> CP
    CP <--> DB[(SQLite · WAL)]
    DB <--> WK[Review worker]
    WK <--> GJC[GJC · Analysis only]
    WK --> RV[GitHub native review]
    RV --> CP
    CP --> OUT[Dashboard · Metrics · Notifications]
```

| Process | Responsibilities | Command |
| :--- | :--- | :--- |
| **Control plane** | PR, CI, and publication observation; admission; dashboard; ingress; notifications | `parang daemon` |
| **Review worker** | Durable claims, GJC execution, heartbeats, and workspace cleanup | `parang review-worker` |

Both processes share the database and configuration. Run one control plane and one worker per database. A file lock rejects a second worker.

### Automatic self-review

Registered repositories discover the authenticated GitHub account's own OPEN, non-draft PRs without an assignment. **Auto self-review** (`autoSelfReview`) is a database-owned scheduling switch in Settings, also changed with `parang repo update <id> --auto-self-review true|false`. New registrations default ON. The migration that introduced this setting initialized all existing rows ON; later upgrades preserve saved values, including OFF. Previously unrequested eligible PRs can enter the queue on the first successful discovery with this setting ON, never during migration. Existing CI, required-check, concurrency and operator-stop rules still apply.

Turning it OFF stops only new automatic self admissions; admitted queued/running reviews and their retries continue, including through review-identity reconciliation. It does not bypass genuine account/host identity, request, head/base/description or CI safety checks. Relisting preserves saved policy, including later OFF. Self-authored reviews always use native `COMMENT`; an explicit manual request for your own PR works with auto self-review OFF. Genuine GitHub review requests remain independent of this scheduling switch. A positively verified COMMENT completion covers that account/host/exact head across restarts, toggles and metadata changes; new commits are eligible. Repository settings do not belong in TOML.

### PR notices

When a requested review waits because the pull request's CI failed, Parang says so on the pull request, from the account it already uses: one issue comment with the head, the observation time and the failing checks. It edits that comment when a new head also fails or the failing set changes, and adds **Fixed** once CI passes and a review exists for the head. Other endings stop tracking without an edit.

A pull request with a merge conflict gets no `pull_request` workflow runs from GitHub, so a requested review that requires passed CI waits on CI that cannot start. Parang says that too, in a second comment of its own: head, base and observation time, posted when the dashboard's **CONFLICTING** tag holds and a read of the same daemon pass found both the conflict and no check at all on the head. A head that carries any check, whatever its state, gets none, so a repository whose heads always carry one (from a workflow that runs on push, for example) gets no conflict comments; a failed head gets the CI-failed comment only. A new conflicting head or base edits the comment, and **Fixed** is added once GitHub reports the head mergeable or a review exists for the passing head. The tag merely disappearing never counts as fixed.

**PR notices** (`prNotices`) is a per-repository switch in Settings, default ON, also changed with `parang repo update <id> --pr-notices true|false`; it never changes reviews. After the upgrade, every pull request then waiting on failed CI, or on a conflict with no check on its head, gets a comment once its checks are next read, normally in the first pass after the daemon starts (three comments per pass). See [PR notices](docs/architecture.md#pr-notices).

### Review coverage

The default [review prompt](src/runtime/gjc-review-prompt.txt) covers five axes. These are coverage requirements, not finding quotas: the prompt asks for **real defects supported by evidence**, not a complaint for every category.

| Axis | What it examines |
| :--- | :--- |
| **Intent & Contract** | Change intent, policy, and API or data contracts |
| **Correctness & Failure** | State transitions, concurrency, retries, and partial failures |
| **Security & Trust** | Authentication, authorization, secrets, and input or execution boundaries |
| **Verification & CI** | Meaningful tests, edge cases, and CI for the reviewed head |
| **Context & Platform** | Integration with the surrounding system, deployment, and platform assumptions |

### Publication mode is decided just before posting

| PR state at the final read before the POST | Publication mode |
| :--- | :--- |
| Another author's PR with a current review request to the authenticated viewer | `APPROVE` or `REQUEST_CHANGES` |
| The viewer's own PR | A `COMMENT` review with a textual verdict |
| Another author's PR without a current review request to the viewer | A `COMMENT` review with a textual verdict, unless the viewer's latest review on the PR other than a `COMMENT` is a (not dismissed) `CHANGES_REQUESTED`: then `APPROVE` or `REQUEST_CHANGES` |

`COMMENT` here means a commit-bound native GitHub review, not an issue comment. GJC and its critics only analyze: Parang validates their result and posts the review itself, once, behind a durable fence. How the critics run, what the sandbox exposes and what is kept for diagnosis are in [How a review runs](docs/architecture.md).

## Getting started

**The web dashboard is the recommended way to use Parang.** Use the terminal for the one-time installation, credentials, and service startup; then add repositories, request reviews, and manage the queue in your browser.

**Install → Open the dashboard → Add a repository → Review and manage**

The walkthrough below starts with no repositories configured, so you can open the dashboard before enabling any review work. CLI review commands are an optional alternative, not a prerequisite.

### Requirements

- **Linux x86-64 or ARM64 / glibc** — the native process implementation loads `libc.so.6` through the system dynamic loader. CI runs on Ubuntu 24.04, x86-64 and ARM64.
- **Bun 1.4.0 or newer** — required by the pinned GJC SDK; CI uses Bun 1.4.2.
- **Git and GitHub CLI (`gh`)**
- **Linux `setsid` (util-linux)** on PATH for native child-process supervision; development TLS tests also require OpenSSL.
- **Bubblewrap at `/usr/bin/bwrap`** with unprivileged user/mount namespaces permitted — install `bubblewrap` on Ubuntu. Where AppArmor restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`, the Ubuntu 24.04 default), allow them for the worker with an AppArmor profile, as CI does. Missing or unusable isolation fails closed, including under the worker service's `NoNewPrivileges` setting.
- A **GitHub user token** that can access the target repositories and publish reviews
- A **dedicated GJC state directory** with provider credentials and the selected model preset configured

The GJC executable is included as a project dependency. Follow the [GJC documentation](https://github.com/Yeachan-Heo/gajae-code#readme) for model authentication and preset setup. GitHub authentication and model-provider authentication are separate.

### 1. Install

```bash
git clone https://github.com/snowykr/parang.git
cd parang
bun install --frozen-lockfile --ignore-scripts
bun run install:local --prefix "$HOME/.local"
export PATH="$HOME/.local/bin:$PATH"
parang --help
```

The user-prefix installer copies the complete runtime sources/assets and installs production dependencies under `<prefix>/lib/parang`; `<prefix>/bin/parang` links into that installed copy, not into this checkout. Keep Bun **1.4.0 or newer** on PATH (CI pins 1.4.2), matching the bundled GJC engine minimum. Commands work from any directory after installation; Node alone is insufficient. No registry publication, administrator access, services or global runtime configuration are involved. Existing installations are never overwritten: use a fresh prefix for an upgrade, switch your PATH, then remove only the old owned prefix. To uninstall the default installation, remove `$HOME/.local/bin/parang` and `$HOME/.local/lib/parang`. Developer-only source invocation remains `bun run cli -- <command>`.

### 2. Create the service configuration

This example is for a **new instance**. If you already have a configuration file, update the relevant settings rather than overwriting it. You will add your first repository through the dashboard.

```bash
install -d -m 700 "$HOME/.config/parang" "$HOME/.local/share/parang"
cat > "$HOME/.config/parang/config.toml" <<'TOML'
[providers.github]
apiUrl = "https://api.github.com"
TOML

parang config validate "$HOME/.config/parang/config.toml"
```

This setup needs no chat or webhook secrets. Repositories added through the dashboard use polling by default (every two minutes; `PARANG_POLL_INTERVAL_MS`, at least 30 seconds). See the [example configuration](config/parang.example.toml) for advanced settings. Uncomment its Slack or Discord table only when you use that integration: a table that is present is live, and the daemon refuses to start without its secrets in `parang.env` (`PARANG_DISCORD_PUBLIC_KEY`, or `PARANG_SLACK_SIGNING_SECRET` and `PARANG_SLACK_BOT_TOKEN`). The signed endpoints are `/ingress/discord` and `/ingress/slack`. A repository's GitHub webhook needs `PARANG_GITHUB_WEBHOOK_URL` and `PARANG_GITHUB_WEBHOOK_SECRET`. In chat, `review <PR URL>` is a manual request, as **Queue review** on the dashboard (any readable pull request, no CI wait); `status [job-id]` lists queued and running review jobs; `cancel <job-id>` stops one as the dashboard's Stop does (a review that is already posting to GitHub cannot be stopped, and chat says so).

Repositories, their settings and review concurrency are saved in the database and managed only through the dashboard, `parang repo ...` or `parang runtime concurrency ...`; `config.toml` holds process wiring (`providers.github.apiUrl`, `gjc.preset`, chat ingress allowlists). `[[repositories]]` or `maxConcurrentReviews` left in an older file are ignored with a warning. Notification targets go in `parang.env` (`PARANG_DISCORD_WEBHOOK_URL`, `PARANG_SLACK_WEBHOOK_URL`, `PARANG_TELEGRAM_BOT_TOKEN` with `PARANG_TELEGRAM_CHAT_ID`), not in a `[notifications]` table. Each configured target gets one message per review that ends failed: `Review failed: <PR URL> (job <id>, <code>)`. The exception is a review whose POST is unresolved (`publication_reconciliation`), since it may still turn out published; if reconciliation proves the POST absent, that `publication_absent` failure is notified. Cancelled reviews are not notified.

**GitHub Enterprise:** both CI modes require GraphQL access to the PR status-check rollup. Configuring `providers.github.apiUrl` does not certify server compatibility; unsupported queries fail CI observation without REST fallback or passing evidence. `config validate` checks local configuration, not the remote schema.

### 3. Set up credentials and the environment

Apply the same environment in **both execution terminals**. For production, use a dedicated service account and a protected environment file. [`systemd/parang.env.example`](systemd/parang.env.example) lists the service settings with their defaults. Without `PARANG_HTTP_HOST` the daemon listens on all interfaces, so keep it set. `PARANG_GITHUB_USER_LOGIN` optionally pins the account the token must belong to.

```bash
export PARANG_CONFIG_PATH="$HOME/.config/parang/config.toml"
export PARANG_DATABASE_PATH="$HOME/.local/share/parang/parang.sqlite"
export PARANG_WORKSPACE_ROOT="$HOME/.local/share/parang/workspaces"
export PARANG_GJC_AGENT_DIR="$HOME/.local/share/parang/gjc-agent"
export PARANG_HTTP_HOST="127.0.0.1"
export PARANG_HTTP_PORT="8787"
export PARANG_DASHBOARD_USER="operator"

install -d -m 700 "$PARANG_WORKSPACE_ROOT" "$PARANG_GJC_AGENT_DIR"

# Use the user account configured with gh auth login, without printing its token.
export PARANG_GITHUB_USER_TOKEN="$(gh auth token --hostname github.com)"

# Bash: enter the password without displaying it or adding it to shell history.
read -r -s -p 'Dashboard password: ' PARANG_DASHBOARD_PASSWORD
printf '\n'
export PARANG_DASHBOARD_PASSWORD
```

Before starting the worker, use the following command to configure model authentication and presets **in that dedicated directory**. When `[gjc]` is omitted, the default preset is `review-luna`.

```bash
GJC_CODING_AGENT_DIR="$PARANG_GJC_AGENT_DIR" ./node_modules/.bin/gjc
```

To select another preset, add this table to your configuration. The name must match a preset actually configured in the dedicated GJC directory. The worker refuses to start with a preset that is not there and lists the profiles it found; `parang config validate <path>` runs the same check when `PARANG_GJC_AGENT_DIR` is set.

```toml
[gjc]
preset = "your-configured-preset"
```

### 4. Start Parang and open the dashboard

Start the control plane first so it can prepare the database and serve the web interface:

```bash
# Terminal A — observation and the web interface
parang daemon
```

Open **<http://127.0.0.1:8787/dashboard>** and sign in with `operator` and the dashboard password you set above. On a fresh instance, the board and repository list are empty. Both dashboard credentials must be nonempty to enable the dashboard.

After confirming that the dashboard loads, start the worker in a second terminal with the same environment. Leave both processes running:

```bash
# Terminal B — model execution
parang review-worker
```

The address above is local to the Parang host. For remote access, use an authenticated HTTPS reverse proxy or a deliberately restricted private-network setup; do not expose the administrative interface without protection. See [Operations](#operations).

### 5. Add a repository and manage reviews in the browser

1. Open **Settings → Add repository** and enter one canonical repository URL on the configured host, for example `https://github.com/Yeachan-Heo/gajae-code`; any repository the account can read works, private ones included. The dashboard derives the local ID, external ID, owner, and repository name from the URL without reading GitHub, so enter the repository's real **Default branch** (the form starts with `main`): turning on its webhook later checks it against GitHub. `parang repo add` reads the default branch from GitHub instead.

   Keep **Automatic reviews** checked. **Require passed CI** is enabled by default; choose the policy you need, then click **Add repository**.

2. To request a review explicitly, open **Reviews → Manual review request**, paste the full PR URL, and click **Queue review**. Any pull request the configured GitHub account can read on the configured host works, whether or not its repository is in the list or has automatic reviews on. What a request does when a review of the head already exists is in [Dashboard](docs/dashboard.md#manual-review-requests).
3. Return to **Overview** to follow **Queued**, **In progress**, **Completed**, and **Inactive** cards. Use the available card controls to stop or retry work, adjust queued-job priority (`parang review priority` from the CLI), or hide completed and stopped cards. You can also adjust the concurrency target here.

Card order, the **Review executions** tab, the repository list controls and Stop safety are described in [Dashboard](docs/dashboard.md).

No CLI review command is needed for this workflow. Eligible GitHub review requests are also picked up automatically, but only for repositories in the list with **Automatic reviews** on, and only when the review is requested from the configured account itself: a request to a team the account belongs to is not picked up.

**Pause new reviews:** set the concurrency target to **0** in Overview. Eligible PRs stay queued, including manual requests and Retry; already-claimed reviews finish normally. Set it back to **1–32** to resume through the worker's regular polling, without restarting. Discovery, CI observation, webhooks, and the dashboard stay active.

The saved dashboard target survives restarts; with none saved, the worker runs up to **3** reviews at once. The config file has no concurrency setting.

> **This starts real work:** adding a repository with automatic reviews on may allow the running worker to pick up existing eligible requests. **Queue review** is a real manual request, not a preview, and dashboard manual admission can bypass CI and draft admission gates. Head and policy validation remain in force; a manual request releases the pull request's Stop, as Retry does.

### CLI

On the deployment host the CLI needs no setup: `parang status`, `parang review ...`, `parang repo ...` and `parang runtime concurrency ...` read the units' environment file (`~/.config/parang/parang.env`, or `PARANG_ENV_FILE`) and run against the deployment's database directly, as the daemon runs the dashboard's requests, with no token or TLS. To control a daemon on another machine, pass `--endpoint <https-url>` (or set `PARANG_CONTROL_URL`) with the daemon's `PARANG_CONTROL_TOKEN`. `parang --help` and `parang help <command>` work without a daemon. The commands, their outcomes, when each change takes effect and the remote HTTPS setup are in [CLI](docs/cli.md).

## Operations

**Metrics:** control-plane metrics are available at `http://127.0.0.1:8787/metrics`; worker metrics are at `http://127.0.0.1:8788/metrics` with the default local setup above. `parang_api_requests_total` counts logical operations, not HTTP requests: `pr_check_observation` includes the GraphQL rollup and any REST diagnostics, while `refresh_ci_batch` counts a batch outcome. These labels do not measure REST-versus-GraphQL traffic.

### Four things to remember

**1. Stop and Hide are different.**\
Stop is durable state for the head that was stopped: that head is not run again until Retry or a new manual request, and restarts, polling and CI changes do not release it. A new head of the same pull request (a new commit or force-push) is reviewed as usual. Hide only removes the card; the stop and review history remain intact. Only an explicit Retry or a manual review request (**Queue review**, `review request`, chat `review`) validates fresh evidence and releases the Stop. Retry is also offered on the card of a failed or cancelled manual review, and of a failed or cancelled automatic review while its GitHub review request is still open; `review retry <job-id>` works for any failed or cancelled review, except one whose head was already published, one whose pull request is closed or merged, one a rollback cancelled (`blocked_published_before_rollback`; use **Queue review**), and one whose POST is unresolved (see below). It runs at once without waiting for required CI. On the card of a review whose POST is unresolved, Retry first asks you to check the pull request on GitHub: confirm only if no Parang review was posted for that head, since otherwise a second one is posted. The confirmation applies to the head on the card: if the pull request has a new head by then, nothing is settled or queued, so look at the pull request again.

**2. Changing the model preset does not require a worker restart.**\
The worker rereads `gjc.preset` when an execution starts. Queued jobs use the new value; running jobs keep the value captured at launch. Replace the configuration file atomically. This behavior is limited to the preset, not a hot reload of the entire configuration.

**3. A heartbeat is not a progress report.**\
Each native review has its own host execution deadline, 60 minutes by default and set in whole minutes with `PARANG_REVIEW_DEADLINE_MINUTES` in the worker's environment (the worker refuses to start on 0, a non-integer, or a value above 35791); it is a safety ceiling rather than an investigation target. The worker has no aggregate execution deadline; the subordinate command uses `timeoutMs: null`, so the command runner's 10-minute default cannot truncate analysis. The SDK control prompt lease defaults to 60 minutes with a 6-hour maximum runtime; the native helper directly awaits `session.prompt`, not that control transport. Cleanup/drain is awaited separately and may extend total elapsed time beyond the deadline. On deadline, PR closure, claim revocation, or worker shutdown, cancellation aborts the review and drains its child processes before workspace cleanup; the supported system and user worker services allow 90 seconds on shutdown before forced cgroup termination. While analysis runs, PR closure is checked every minute by default; remote reviews do not substitute for a valid result or the host's publication fence. Closed or merged PRs are not retried. An automatic review stopped because its pull request was closed or became a draft runs again when the pull request is reopened or marked ready on the same head while its review request is still open. A review whose analysis fails before anything is posted (`review_analysis_failed`: the review process exits non-zero or overruns its output budget, or its result is malformed, cites source the admitted commits do not hold or cannot be rendered) runs again as a fresh attempt, with a new checkout and five new critics; it shares its three attempts with a deadline overrun, and the next attempt waits a minute. A review that exceeds the deadline, whose publication check fails before anything is posted (for example a configured login pin that no longer matches the token's account), or whose reads of the pull request or fetch of its commits fail with a transient GitHub error such as a 502 or a timeout (`github_unavailable`), gets at most three attempts for the same evidence and then fails visibly, with Retry offered; after a failed publication check or GitHub read the next attempt waits a minute, except a transient failure of the last check just before the POST, which is retried at once, up to three times, and then fails as `publication_retry_exhausted`. A GitHub rate limit on those reads waits out the limit and is not counted. A failed review process reports its own failure, even when a GitHub read after it fails too. A worker shutdown puts each interrupted review whose POST is not yet fenced back in the queue at once, as the same job, and the next worker start runs it; the interrupted run stays in the history as cancelled and does not count as an attempt. A worker killed at the 90-second boundary, or one that crashes, leaves its review to lease recovery, which fails it (`runtime_recovery`) for Retry. Other failures, including a refusal before the review process starts (checkout customization, sandbox or provider configuration) and a review process that refuses its own configuration (exit 78), are not replayed automatically: use Retry on the card or `review retry`. Uncertain publication is never replayed. Actual termination time depends on cancellation handling and remote API responses.

**4. The dashboard is an administrative interface.**\
Use HTTPS and authentication when exposing it. `PARANG_DASHBOARD_TRUST_TAILNET=true` removes Basic authentication. In this mode, **restrict listener binding and network access yourself**. Review execution handles untrusted code and model inputs, so isolate the host and account accordingly.

<details>
<summary><strong>Run as systemd user services</strong></summary>

After configuring credentials, save the environment above in `~/.config/parang/parang.env` using `KEY=value` syntax. Use **literal values and absolute paths**: no `export`, command substitution, or `~`. Restrict the file to mode `0600`.

The stager defaults to `~/coding/parang` as its source checkout. If you cloned elsewhere, set `PARANG_SOURCE_ROOT` in the environment file. Set `PARANG_BUN_SOURCE` too if Bun is not at `~/.bun/bin/bun`. Each service start copies that checkout's sources and `node_modules` into the role's runtime but never installs dependencies. Prefer `parang update` (below), which coordinates both roles. For a manual checkout upgrade, set concurrency to **0**, let running reviews finish, then stop the worker **and** control plane before updating the checkout or opening the database with new code. Back up the stopped deployment, update both roles to the same build, and run `bun install --frozen-lockfile --ignore-scripts` in the checkout. Start the control plane first, confirm successful migration and startup, then start the matching worker and restore concurrency. Follow [manual shared-database upgrades](docs/rollout-runbook.md#manual-shared-database-upgrades); do not use a control-only restart for a schema upgrade.

```bash
install -d -m 700 "$HOME/.local/bin" "$HOME/.config/systemd/user"
chmod 600 "$HOME/.config/parang/parang.env"
install -m 755 systemd/user/parang-stage-runtime "$HOME/.local/bin/parang-stage-runtime"
install -m 644 systemd/user/parang.service "$HOME/.config/systemd/user/parang.service"
install -m 644 systemd/user/parang-review-worker.service "$HOME/.config/systemd/user/parang-review-worker.service"

systemctl --user daemon-reload
systemctl --user enable --now parang.service
# Confirm that the control plane has started successfully before continuing:
systemctl --user enable --now parang-review-worker.service
```

Do not run foreground processes and services for the same roles simultaneously. The control plane and worker are staged into separate runtime directories. The following independent restart commands are for the **same build**, not a checkout/schema upgrade; staging separate runtimes does not make mixed-version database access safe.

```bash
systemctl --user restart parang.service               # Restart only the web interface and observation
systemctl --user stop parang-review-worker.service    # Interrupts active reviews; they run again on start
systemctl --user start parang-review-worker.service   # Process eligible queued work
journalctl --user -u parang.service -u parang-review-worker.service -f
```

See the [operations runbook](docs/rollout-runbook.md) for database backups, role-specific deployment, and recovery procedures.

</details>

### Updating

`parang update` upgrades the user-unit deployment above to the latest GitHub release; system units are refused. It reads `~/.config/parang/parang.env` itself (`--env-file` for another file), uses `gh` with your login, and keeps each release's source tree in `~/.local/share/parang/sources/<tag>`. The first time, run it as `bun run src/cli/bin.ts update` in the current source tree (`PARANG_SOURCE_ROOT`); a `parang` installed from 0.1.0 has no `update`. Every update and rollback started by a 0.2.5 or later CLI (and an `update` that finds nothing newer) writes the launcher `~/.local/bin/parang`, a small `sh` script that reads `PARANG_SOURCE_ROOT` and `PARANG_BUN_SOURCE` at each run from the file selected by `PARANG_ENV_FILE` (default `~/.config/parang/parang.env`) and runs that tree's CLI, following the deployment named by that file through updates and rollbacks. An update to 0.2.5 started by an older CLI does not write it: run `bun run src/cli/bin.ts update` once more in the new tree, which finds nothing newer and writes it. A `~/.local/bin/parang` that is not this launcher (a link, such as the one `install:local` makes, or a file without the `# parang-launcher-v1` line) is left alone and reported in the update's output; remove it and run `update` again to install the launcher. The commands below write `parang update`. The release repository is the first GitHub `origin` of the running tree or of the tree `update` runs from, else the `repository` in its `package.json`.

For a custom deployment file, set `PARANG_ENV_FILE` to the same path before every launcher invocation, including rollback. `update --env-file <path>` selects the file for that update only; it does not configure or persist the launcher's file selection. The launcher selects its file before forwarding CLI arguments, so `--env-file` cannot repair a missing or stale launcher configuration.

The shipped `parang.service` and `parang-review-worker.service` still load `%h/.config/parang/parang.env`. For a custom file, replace the `EnvironmentFile` entry in **both installed user units** with the same absolute path (clear the old entry first when using drop-ins), then run `systemctl --user daemon-reload` before updating or rolling back. `PARANG_ENV_FILE` does not reconfigure these units.

```bash
parang update --check      # the running version and the latest release
parang update --dry-run    # the whole preflight, including a migration of a copy of the database; changes nothing
                           # in the deployment (it does clone and install the release tree under sources/)
parang update              # ask, schedule the update and return (--yes without a terminal)
parang update --to v0.3.0  # a specific release newer than the running one, instead of the latest
parang update --status     # follow it (or journalctl --user -u parang-update-<id>)
parang update --cancel     # before the stop begins: restores concurrency, changes nothing
parang update --rollback   # back to the backup that made the running deployment, one step back
                           # (--backup <id> for another backup)
```

The runner runs in a transient user unit from the new source tree, so it survives logging out (linger must be on; `--foreground` keeps it in the terminal). It holds concurrency at 0, which the dashboard shows (a target set during the hold is saved and applied when the update ends), and waits until no review runs, for at most `--wait-timeout` (default 2h; `--now` does not wait and reports what the stop did to each running review). Then it stops the worker and the control plane, backs up the database to `~/.local/share/parang/backups/<id>` (three are kept: first the running deployment's own chain of backups, the ones `--rollback` steps back through, then the newest others), points `PARANG_SOURCE_ROOT` at the new tree, reinstalls the stager, starts the control plane (which migrates) and the worker, and restores concurrency last. A failure after the stop starts the old version again: a failed backup has changed nothing yet, and a later failure puts the previous tree, stager and database back first. If the runner dies, the next `parang update --status` or `parang update` finishes or undoes its work. A rollback replaces everything recorded since the backup and cancels the queued and running reviews of heads published since then, and those of them a worker stop cancelled (`claim_cancelled`), as `published_before_rollback`, so no review is posted twice. Retry is not offered for them and is refused (`blocked_published_before_rollback`); **Queue review** reviews such a head again. The first upgrade from 0.1.0, which has no `update`, runs it from a release tree cloned by hand from GitHub (no `PARANG_UPDATE_REPOSITORY` needed), with the default drain rather than `--now` (the 0.1.0 units ignore SIGTERM, take 90 seconds each to stop, and a review running at the stop fails); see [Updating](docs/rollout-runbook.md#updating) in the runbook.

## Releases

`version` in `package.json` is the release version; `parang --version` prints it with the source revision (`parang 0.2.5 (7c7d399)`; `--json` for `{version, revision, commit}`). The revision is the checkout's commit, or the one the stager recorded for a staged runtime; a copy installed with `install:local` prints `(unknown)`. A release is the annotated tag `vX.Y.Z` on `main` and its GitHub release, with no build artifact, and `parang update` follows the latest GitHub release. Changes are recorded under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md). Both steps run locally:

```bash
# On a branch from develop: set the version and move [Unreleased] into [X.Y.Z] - <today>.
bun scripts/release.ts prepare 0.3.0
git commit -am "Prepare release 0.3.0"   # then a PR to develop and the promotion PR to main
# On main after the promotion, equal to origin/main:
bun scripts/release.ts publish --dry-run
bun scripts/release.ts publish           # tag vX.Y.Z, push it, create the GitHub release
```

`prepare` refuses a dirty tree, `main` and a version not newer than `package.json` and the latest `v*` tag; an empty `[Unreleased]` needs `--allow-empty`. It commits nothing. `publish` refuses unless `main` is clean and equal to `origin/main`, the version is newer than the latest tag, the tag exists neither locally nor on origin, and `CHANGELOG.md` has a section for the version; that section becomes the release notes. Exit codes: `0` done, `1` refused (nothing changed), `2` usage, `3` failed partway (the message gives the command that finishes it).

## Development

```bash
bun run check   # Biome formatting, imports, lint + TypeScript
bun test        # Full test suite
# Developer-only: validate this checkout rather than an installed snapshot.
bun run cli -- config validate config/parang.example.toml
```

The `CI` workflow runs `Check`, `Test` (x86-64) and `Test (arm64)` on every pull request (draft, stacked and fork PRs included) when it is opened, updated or reopened, and on every push to `develop` and `main`, which tests the merged result. A feature branch commit is therefore tested once, by its PR run (only a `develop` → `main` promotion PR tests a commit that its `develop` push already tested); pushing a branch without a PR does not run CI, and editing or retargeting a PR does not rerun it, because CI always tests the PR's head commit. A fork PR runs under GitHub's fork rules (read-only token, no secrets, and by default approval for first-time contributors). GitHub starts no pull request run while a PR has a merge conflict, and resolving the conflict by retargeting or by changing the base branch starts none either; a new push to the PR branch after the conflict is resolved starts the run. Tag pushes do not trigger CI; manual runs remain available, but checks from a manually started run do not count as a PR's checks. Cancellation is scoped to the event and PR/ref. `Check` also validates the workflow, including its `run:` scripts, with checksum-pinned actionlint and the runner's ShellCheck.

CI checks out and validates the PR's actual head commit (or the pushed commit on `develop` and `main`), not the simulated merge result. Existing branches must carry the updated workflow to use the new policy. When adding tests, prioritize **observable behavior, failure paths, and preservation of state and authority** over output wording.

```text
src/cli/             CLI, control plane, worker and update entrypoints
src/config/          config.toml loading and validation
src/control/         Control operations shared by the dashboard, CLI and chat
src/contracts/       Shared contracts and identifiers
src/github-user/     GitHub observation, authentication, CI evidence and publication
src/http/            Dashboard, webhooks and the HTTP/control API
src/ingress/         GitHub, Slack, and Discord ingress
src/notifications/   Notification outbox and delivery
src/observability/   Logging and metrics
src/review/          Review results and rendering
src/runtime/         GJC execution, sandbox, processes, and review workspaces
src/storage/         SQLite schema, requests, claims, and publication state
src/workers/         Scheduling, recovery, and cleanup
config/              Example configuration
docs/                Internals, dashboard, CLI and the operations runbook
scripts/             Installer and local release script
systemd/             System and user service templates and the stager
test/                Behavioral, regression, and process integration tests
```

---

<div align="center">

**Keep observing. Execute deliberately. Confirm with evidence.**

Built with [GJC](https://github.com/Yeachan-Heo/gajae-code), [Bun](https://bun.sh), TypeScript & SQLite.\
[MIT License](LICENSE)

</div>
