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
| **Multi-perspective GJC review** | Six independent critics cover six axes, including product experience and usability; GJC returns structured analysis, and Parang renders and publishes one consolidated review only after attribution and evidence checks. |
| **Commit-bound decisions** | Validates requests, policy, CI, and publication against the relevant head. Stale observations do not authorize new work. |
| **Two independent processes** | The control plane handles the web interface and observation; the worker coordinates Local and SSH review execution, with a resident agent on remote compute. Same-build restarts are independent; shared-database schema upgrades require stopping and upgrading both roles together. |
| **Operator controls** | Stop, explicit Retry, review priorities, per-environment capacity and dispatch priority, and hiding completed or stopped cards. |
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

Registered repositories discover the authenticated GitHub account's own OPEN, non-draft PRs without an assignment. **Auto self-review** (`autoSelfReview`) is a database-owned scheduling switch in Settings, also changed with `parang repo update <id> --auto-self-review true|false`. New registrations default ON. The migration that introduced this setting initialized all existing rows ON; later upgrades preserve saved values, including OFF. Previously unrequested eligible PRs can enter the queue on the first successful discovery with this setting ON, never during migration. Existing configured CI and required-check policy, concurrency and operator-stop rules still apply.

Turning it OFF stops only new automatic self admissions; admitted queued/running reviews and their retries continue, including through review-identity reconciliation. It does not bypass genuine account/host identity, request, head/base/description or the configured CI policy. Relisting preserves saved policy, including later OFF. Self-authored reviews always use native `COMMENT`; an explicit manual request for your own PR works with auto self-review OFF. Genuine GitHub review requests remain independent of this scheduling switch. A positively verified COMMENT completion covers that account/host/exact head across restarts, toggles and metadata changes; new commits are eligible. Repository settings do not belong in TOML.

### PR notices

When a requested review with **Require passed CI** on waits because GitHub's PR status-check rollup failed for its current head, Parang says so on the pull request, from the account it already uses: one issue comment with the head, the observation time and the actual failing checks. Checks marked needs-human and checks generated by the review itself are not named, and the comment is posted only for a settled observation with actual failing check names; a cancelled-only failure gets no comment. It edits that comment when a new head also fails or the failing set changes, and adds **Fixed** once CI passes and a review exists for the head. Other endings stop tracking without an edit.

A pull request with a merge conflict gets no `pull_request` workflow runs from GitHub, so a requested review that requires passed CI waits on CI that cannot start. Parang says that too, in a second comment of its own: head, base and observation time, posted when the dashboard's **CONFLICTING** tag holds and a read of the same daemon pass found both the conflict and no check at all on the head. A head that carries any check, whatever its state, gets none, so a repository whose heads always carry one (from a workflow that runs on push, for example) gets no conflict comments; a head whose settled failing rollup has actual failing checks gets the CI-failed comment only. A new conflicting head or base edits the comment, and **Fixed** is added once GitHub reports the head mergeable or a review exists for the passing head. The tag merely disappearing never counts as fixed.

**PR notices** (`prNotices`) is a per-repository switch in Settings, default ON, also changed with `parang repo update <id> --pr-notices true|false`; it never changes reviews. After the upgrade, while **Require passed CI** is on, every pull request then waiting on a settled failing rollup with actual failing checks, or on a conflict with no check on its head, gets a comment once its checks are next read, normally in the first pass after the daemon starts (three comments per pass). See [PR notices](docs/architecture.md#pr-notices).

### Review coverage

The default [review prompt](src/runtime/gjc-review-prompt.txt) covers six axes. These are coverage requirements, not finding quotas: the prompt asks for **real defects supported by evidence**, not a complaint for every category. The current result contract is schema v2 and the host mechanically requires all six initial critics (A1–A6) to submit independent analyses before conclusions are shared.

| Axis | What it examines |
| :--- | :--- |
| **Intent & Contract** | Change intent, policy, and API or data contracts |
| **Correctness & Failure** | State transitions, concurrency, retries, and partial failures |
| **Security & Trust** | Authentication, authorization, secrets, and input or execution boundaries |
| **Verification & CI** | Meaningful tests, edge cases, and CI for the reviewed head |
| **Context & Platform** | Integration with the surrounding system, deployment, and platform assumptions |
| **Product Experience & Usability** | Whether the intended user can discover, perform, understand, verify and recover from the whole task |

**A6 is a mandatory independent critic**, not a frontend-only path or a subtopic of A5. A1 asks whether the change satisfies the evidenced intent; A6 asks whether the intended user can complete the user goal, even when the PR accurately describes its own implementation. A5 remains responsible for integration and platform compatibility. A6 findings require behavioral evidence: a concrete base-to-head delta, reachable preconditions, a concrete sequence, expected versus observable outcome, impact and the strongest alternative route. Static review uses admitted repository evidence only; it does not execute the PR, fetch external designs, invent unseen mocks or usability studies, or claim to have observed unrendered output. Request changes when evidence shows loss of the only usable route to a primary task in a supported setup, materially misleading success or scope that causes wrong-target or consequential action, or failure of a core evidenced requirement (new primary features included); bounded P2 can still block. Shortcuts, accessibility alternatives, list/detail, CLI/GUI and intentionally scoped session/project/global controls are legitimate when equivalent or clearly distinguished; no single physical screen is required. Taste, spacing, speculative confusion, control count alone or a preferred redesign are not required changes, and missing proof is not a fabricated blocking finding. The host derives axis and overall verdicts from blocking findings; incomplete mandatory adjudication cannot authorize approval, and evidence gaps stay in limitations.

**PR attribution gate.** A finding is eligible to publish only when evidence shows the PR introduces the failure, makes an existing failing path newly reachable, or materially worsens it. Pre-existing and unproven candidates are removed before acceptance, and the summary, axis narrative and verdict are rederived from surviving findings; all-suppressed results may approve only when required review coverage and evidence checks still pass. Attribution anchors and pinned quotes are mechanical checks, not semantic proof, and ambiguous merge/rename ancestry is classified `attribution_unproven`. Optional reporting of verified pre-existing bugs as separate issues (#273) is not part of this gate and never changes the review verdict.

Historical five-axis schema v1 results and interrupted v1 checkpoints remain readable as historical diagnostics in their original shape only. They are never converted to v2, never gain a synthetic A6, and cannot authorize a new publication or approval. New capture, parsing and publication accept schema v2 only; old five-axis results must be reviewed again under the current policy.

Prompt-contract and deterministic tests check wording, protocol and plumbing; they do not prove empirical model quality, defect recall or freedom from missed defects. The non-publishing semantic evaluation harness must run paired positive/negative fixtures and the pinned reconstruction on identical inputs, repeat runs and record per-run coverage, findings, disposition, false positives and misses before rollout; this documentation does not claim those runs or gate results.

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

Repositories, their settings and compute environments are saved in the database and managed only through the dashboard, `parang repo ...` or `parang env ...`; `config.toml` holds process wiring (`providers.github.apiUrl`, `gjc.preset`, chat ingress allowlists). `[[repositories]]` or `maxConcurrentReviews` left in an older file are ignored with a warning. Notification targets go in `parang.env` (`PARANG_DISCORD_WEBHOOK_URL`, `PARANG_SLACK_WEBHOOK_URL`, `PARANG_TELEGRAM_BOT_TOKEN` with `PARANG_TELEGRAM_CHAT_ID`), not in a `[notifications]` table. Each configured target gets one message per review that ends failed: `Review failed: <PR URL> (job <id>, <code>)`. The exception is a review whose POST is unresolved (`publication_reconciliation`), since it may still turn out published; if reconciliation proves the POST absent, that `publication_absent` failure is notified. Cancelled reviews are not notified.

**GitHub Enterprise:** both **CI source** modes use GraphQL access to the PR status-check rollup; the default `rest_check_runs` also reads REST check-run diagnostics, while `graphql_status_check_rollup` omits them. Configuring `providers.github.apiUrl` does not certify server compatibility; unsupported queries fail CI observation without REST fallback or passing evidence. `config validate` checks local configuration, not the remote schema.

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

To select another preset, add this table to your configuration. The name must match a preset actually configured in the executor's dedicated GJC directory. Missing local provisioning or an unavailable local preset blocks only Local; the worker still starts and can select healthy remote environments. Local readiness checks the provider registry and an actual sandbox, not HTTP health. Expensive checks run at most once per minute; repairs restore online capacity without changing saved lane limits. Setting a missing `PARANG_GJC_AGENT_DIR` requires a worker restart. `parang config validate <path>` validates the selected local preset when that variable is set.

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

   Keep **Automatic reviews** checked. **Require passed CI** is enabled by default; choose whether automatic reviews wait for CI, then click **Add repository**.

2. To request a review explicitly, open **Reviews → Manual review request**, paste the full PR URL, and click **Queue review**. Any pull request the configured GitHub account can read on the configured host works, whether or not its repository is in the list or has automatic reviews on. What a request does when a review of the head already exists is in [Dashboard](docs/dashboard.md#manual-review-requests).
3. Return to **Overview** to follow **Queued**, **In progress**, **Completed**, and **Inactive** cards. Use the available card controls to stop or retry work, adjust queued-job priority (`parang review priority` from the CLI), or hide completed and stopped cards. The capacity summary links to **Manage workers** in Settings, where **Review compute environments** includes the built-in **Local** environment and registered SSH environments.

Card order, the **Review executions** tab, the repository list controls and Stop safety are described in [Dashboard](docs/dashboard.md).

No CLI review command is needed for this workflow. Eligible GitHub review requests are also picked up automatically, but only for repositories in the list with **Automatic reviews** on, and only when the review is requested from the configured account itself: a request to a team the account belongs to is not picked up.

**Drain an environment:** set its configured lanes to **0** or disable it in Settings. Eligible PRs stay queued when no other environment is available, including manual requests and Retry; already-claimed reviews are not cancelled. Lowering a limit also drains rather than preempts. Restore an enabled environment's lanes to **1–32** to admit new work once it is ready. To drain the whole installation, drain every environment; draining Local alone does not stop SSH environments. Discovery, CI observation, webhooks, and the dashboard stay active.

**Local is a first-class environment**, not a fallback or a separate global concurrency setting: it has its own enabled state, lane limit, dispatch priority and readiness. It cannot be removed or given an SSH connection. Fresh databases start with Local configured for **3** lanes; a worker must still report current readiness before any lane is online. Saved settings survive restarts. There is no TOML concurrency setting, global concurrency editor or `runtime concurrency` command.

**Configured / online / available** are different: configured lanes are desired capacity; online lanes require a fresh, compatible, reconciled executor at the current settings revision (and a verified pinned key for SSH); available lanes subtract running, reserved and unresolved work and are zero while admission is held. Offline or unverified hosts contribute no online capacity. An unresolved/disconnected execution retains its reservation until reconciled, not just until its heartbeat expires. Higher environment priority is preferred among eligible environments; it is separate from queued-review priority, does not create capacity and never preempts a running review.

> **This starts real work:** adding a repository with automatic reviews on may allow the running worker to pick up existing eligible requests. **Queue review** is a real manual request, not a preview, and dashboard manual admission can bypass CI and draft admission gates. Head and policy validation remain in force; a manual request releases the pull request's Stop, as Retry does.

### CLI

On the deployment host the CLI needs no setup: `parang status`, `parang review ...`, `parang repo ...` and `parang env ...` read the units' environment file (`~/.config/parang/parang.env`, or `PARANG_ENV_FILE`) and run against the deployment's database directly, as the daemon runs the dashboard's requests, with no token or TLS. To control a daemon on another machine, pass `--endpoint <https-url>` (or set `PARANG_CONTROL_URL`) with the daemon's `PARANG_CONTROL_TOKEN`. `parang --help` and `parang help <command>` work without a daemon. The commands, their outcomes, when each change takes effect and the remote HTTPS setup are in [CLI](docs/cli.md).

### Compute environment commands

**SSH-only controller prerequisite:** install the OpenSSH client on the Linux controller host running the review worker (Debian/Ubuntu: `sudo apt-get install openssh-client`). SSH environments require `/usr/bin/ssh` and `/usr/bin/ssh-keyscan`; Local reviews do not. A missing-binary diagnostic names the required path: install or repair the client on the controller, then use `env test` or `env retry` with the current revision. Host-key verification, authentication and network failures are separate problems; installing the client does not approve a host key or relax pinned verification.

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

Read the current ID and revision from `env list` or `env show`; edits and actions reject stale revisions, so reload after each change. `env list` and `env show` read saved observations without connecting. `env add` defaults to one lane and priority zero. Add/update also accept `--enabled true|false`, `--user`, `--port` (1–65535), `--mode auto|native|wsl`, `--distro`, `--entrypoint`, `--runtime-path`, `--workspace-root` and `--cache-root`. Update additionally accepts `--label` and `--host`, requires at least one change and changes only supplied fields, including sparse SSH edits. To remove a saved SSH/WSL override, update also accepts `--clear-user`, `--clear-port`, `--clear-distro`, `--clear-entrypoint`, `--clear-runtime-path`, `--clear-workspace-root` and `--clear-cache-root` in the same revision-bound patch, for example `parang env update <id> <revision> --mode native --clear-distro`. A field cannot be set and cleared at once, the host cannot be cleared, and `--mode auto` resets the execution mode. Lanes are integers **0–32**; priority accepts **-100–100** or `critical`, `high`, `normal`, `low` (100, 50, 0, -50). Use `parang help env <verb>` for the full option list.

For example, `parang env add "Review worker" review-host --lanes 2 --priority high` registers an SSH alias; it does not prove that host ready or provision its runtime. Configure the remote runtime and model-provider authentication independently. `env test` requests a bounded connection test; `env retry` requests reconnection, neither claims success immediately. Verify the observed SHA256 host-key fingerprint through a separate trusted channel before passing it to `approve-host-key`; approval must match the saved candidate at that revision, and a changed host key fails closed. Review execution does not receive the coordinator's GitHub publication authority or SSH agent forwarding. Remove is for idle SSH environments only; unresolved execution or retained checkout custody must be resolved first.

On the executor, make `parang` available to the noninteractive SSH account (or set `--entrypoint` to its absolute Linux path). Its launch environment needs `PARANG_REVIEW_ENVIRONMENT_ID` set to the ID returned by `env add`, `PARANG_GJC_AGENT_DIR` pointing to that account’s provisioned provider directory (owned by the account, mode `0700`), and `PARANG_CONFIG_PATH` if the configuration is not `/etc/parang/config.toml`. Use the same configured `gjc.preset` as the coordinator. Check startup locally with `parang review-agent probe` before starting the resident. The executor fetches each review’s commits from GitHub itself. Install `gh` and `git` there and sign in with `gh auth login` (`--hostname <host>` for GitHub Enterprise Server) as the account that runs the resident; it needs read access to the reviewed repositories. Do not copy the coordinator’s deployment environment or token. SSH aliases may specify host, user, port and identity, but `Include`, `Match`, `ProxyJump` and `ProxyCommand` are not supported; use a directly reachable endpoint.

**WSL2 limitations:** execution requires Linux x86-64 or ARM64 with glibc, Bubblewrap user/mount namespaces and the native subreaper; `setsid` alone is insufficient. SSH directly into a WSL2 Linux distribution needs no extra WSL invocation. SSH to Windows OpenSSH must select and verify a WSL2 distribution (`--mode wsl`, optionally `--distro Ubuntu`). Worktrees, cache, journal and temporary files must all live on that distribution's Linux filesystem, not a Windows-mounted filesystem. WSL1, native Windows, macOS/BSD and musl are not execution fallbacks. Windows OpenSSH with a `cmd` landing and Ubuntu WSL2 on x86-64 has been exercised with real model reviews: reconnect during execution did not launch a second attempt, a terminated analysis process retried without duplicate publication, and a restarted resident rejoined without changing its configured limit. This does not certify every Windows shell or distribution, or operator cancellation on Windows.

## Operations

**Metrics:** control-plane metrics are available at `http://127.0.0.1:8787/metrics`; worker metrics are at `http://127.0.0.1:8788/metrics` with the default local setup above. `parang_api_requests_total` counts logical operations, not HTTP requests: `pr_check_observation` includes the GraphQL rollup and any REST diagnostics, while `refresh_ci_batch` counts a batch outcome. These labels do not measure REST-versus-GraphQL traffic.

### Four things to remember

**1. Stop and Hide are different.**\
Stop is durable state for the head that was stopped: that head is not run again until Retry or a new manual request, and restarts, polling and CI changes do not release it. A new head of the same pull request (a new commit or force-push) is reviewed as usual. Hide only removes the card; the stop and review history remain intact. Only an explicit Retry or a manual review request (**Queue review**, `review request`, chat `review`) validates fresh evidence and releases the Stop. Retry is also offered on the card of a failed or cancelled manual review, and of a failed or cancelled automatic review while its GitHub review request is still open; `review retry <job-id>` works for any failed or cancelled review, except one whose head was already published, one whose pull request is closed or merged, one a rollback cancelled (`blocked_published_before_rollback`; use **Queue review**), and one whose POST is unresolved (see below). It runs at once without waiting for required CI. On the card of a review whose POST is unresolved, Retry first asks you to check the pull request on GitHub: confirm only if no Parang review was posted for that head, since otherwise a second one is posted. The confirmation applies to the head on the card: if the pull request has a new head by then, nothing is settled or queued, so look at the pull request again.

**2. Changing the model preset does not require a worker restart.**\
The worker rereads `gjc.preset` when an execution starts. Queued jobs use the new value; running jobs keep the value captured at launch. Replace the configuration file atomically. This behavior is limited to the preset, not a hot reload of the entire configuration.

**3. A heartbeat is not a progress report.**\
Each native review has its own host execution deadline, 60 minutes by default and set in whole minutes with `PARANG_REVIEW_DEADLINE_MINUTES` in the worker's environment (the worker refuses to start on 0, a non-integer, or a value above 35791); it is a safety ceiling rather than an investigation target. At that soft deadline the controller may grant one fixed 30-minute extension anchored at the original deadline, not at decision-response time, so the maximum execution time is the configured deadline plus 30 minutes (90 minutes by default). The decision takes at most 15 seconds and extends only when the exact attempt is still live and current and its host-verified progress has a qualifying milestone within the last 10 minutes: an accepted required-axis critic result, or the transition to validation/finalization after all six axes. Heartbeats, reconnects, streaming, tool or child activity, retry/watchdog events, repeated unchanged checkpoints, and model claims are not qualifying progress; a stale or unknown producer, missing or uncorrelatable evidence, no response, a terminal result, or Stop/lease/head/base/request/policy supersession does not extend the review. There is no second extension and no new decision window at the 30-minute hard cap, and a worker restart or reconnect does not reset the clock. The worker has no aggregate execution deadline; the subordinate command uses `timeoutMs: null`, so the command runner's 10-minute default cannot truncate analysis. The SDK control prompt lease defaults to 60 minutes with a 6-hour maximum runtime; the native helper directly awaits `session.prompt`, not that control transport. Cleanup/drain is awaited separately and may extend total elapsed time beyond the deadline. On the effective deadline (the soft deadline unless extended, otherwise the hard cap), PR closure, claim revocation, or worker shutdown, cancellation aborts the review and drains its child processes before workspace cleanup; the supported system and user worker services allow 90 seconds on shutdown before forced cgroup termination. While analysis runs, PR closure is checked every minute by default; remote reviews do not substitute for a valid result or the host's publication fence. Extension decisions are recorded immutably in `review_execution_extension_decisions_v1` and logged with their reason, sequence counters, and phase/milestone-age or deadline fields, without raw prompts or tool output; retained execution diagnostics carry the bounded progress snapshot. SSH residents must advertise the `review_progress_extension_v1` capability; an older resident is incompatible and must be updated and restarted with the matching controller and worker build. Closed or merged PRs are not retried. An automatic review stopped because its pull request was closed or became a draft runs again when the pull request is reopened or marked ready on the same head while its review request is still open. A review whose analysis fails before anything is posted (`review_analysis_failed`: the review process exits non-zero or overruns its output budget, or its result is malformed, cites source the admitted commits do not hold or cannot be rendered) runs again as a fresh attempt, with a new checkout and six new critics; it shares its three attempts with a deadline overrun, and the next attempt waits a minute. A review that exceeds the deadline, whose publication check fails before anything is posted (for example a configured login pin that no longer matches the token's account), or whose reads of the pull request or fetch of its commits fail with a transient GitHub error such as a 502 or a timeout (`github_unavailable`), gets at most three attempts for the same evidence and then fails visibly, with Retry offered; after a failed publication check or GitHub read the next attempt waits a minute, except a transient failure of the last check just before the POST, which is retried at once, up to three times, and then fails as `publication_retry_exhausted`. A GitHub rate limit on those reads waits out the limit and is not counted. A failed review process reports its own failure, even when a GitHub read after it fails too. A worker shutdown puts each interrupted review whose POST is not yet fenced back in the queue at once, as the same job, and the next worker start runs it; the interrupted run stays in the history as cancelled and does not count as an attempt. A worker killed at the 90-second boundary, or one that crashes, leaves its review to lease recovery, which fails it (`runtime_recovery`) for Retry. Other failures, including a refusal before the review process starts (checkout customization, sandbox or provider configuration) and a review process that refuses its own configuration (exit 78), are not replayed automatically: use Retry on the card or `review retry`. Uncertain publication is never replayed. Actual termination time depends on cancellation handling and remote API responses.

**4. The dashboard is an administrative interface.**\
Use HTTPS and authentication when exposing it. `PARANG_DASHBOARD_TRUST_TAILNET=true` removes Basic authentication. In this mode, **restrict listener binding and network access yourself**. Review execution handles untrusted code and model inputs, so isolate the host and account accordingly.

<details>
<summary><strong>Run as systemd user services</strong></summary>

After configuring credentials, save the environment above in `~/.config/parang/parang.env` using `KEY=value` syntax. Use **literal values and absolute paths**: no `export`, command substitution, or `~`. Restrict the file to mode `0600`.

The stager defaults to `~/coding/parang` as its source checkout. If you cloned elsewhere, set `PARANG_SOURCE_ROOT` in the environment file. Set `PARANG_BUN_SOURCE` too if Bun is not at `~/.bun/bin/bun`. Each service start copies that checkout's sources and `node_modules` into the role's runtime but never installs dependencies. Prefer `parang update` (below), which coordinates both roles. Use the fresh-process updater described below for the compute-environment schema cutover. For a manual upgrade that does not cross that boundary, drain **every** environment to zero lanes, let running and unresolved executions reconcile, then stop the worker **and** control plane before updating the checkout or opening the database with new code. Back up the stopped deployment, update both roles to the same build, and run `bun install --frozen-lockfile --ignore-scripts` in the checkout. Start the control plane first, confirm successful migration and startup, then start the matching worker and restore the chosen per-environment lane limits without clearing unrelated admission holds. Follow [manual shared-database upgrades](docs/rollout-runbook.md#manual-shared-database-upgrades); do not use a control-only restart for a schema upgrade.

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

`parang update` upgrades the user-unit deployment above to a GitHub release; system units are refused. It reads `~/.config/parang/parang.env` itself (`--env-file` for another file), uses `gh` with your login, and keeps release sources in `~/.local/share/parang/sources/<tag>`. The launcher `~/.local/bin/parang` reads `PARANG_SOURCE_ROOT` and `PARANG_BUN_SOURCE` from the selected deployment file on every invocation. An unrelated executable or the `install:local` symlink at that path is left alone and reported rather than overwritten.

**Compute-environment cutover:** only **v0.4.0 or v0.4.1, each on schema 105**, are supported pre-cutover sources for **schema 106+**. Other 0.4.x versions are not supported sources. Start it from a fresh process in the **new** source tree, not the already-loaded old CLI:

```bash
bun run /absolute/new-tree/src/cli/bin.ts update --env-file /absolute/parang.env --yes
```

The upgrade drains existing work, stops both roles before migrating the shared DB, and preserves operator pauses. It does not convert an old concurrency value into silently active capacity. Migrated installations retain a `local_confirmation` admission hold with Local at zero lanes. After upgrade, inspect `parang env show local`, then explicitly choose capacity with `parang env confirm-local <revision> <lanes>`. This clears only the confirmation hold; it neither clears an active `update` hold nor resumes an existing operator pause. Add `--resume-admission` only to explicitly clear that operator pause as well. Confirmation does not establish executor readiness. **`--now` and rollback across this schema cutover are refused.** Older installations must reach the supported source baseline first; do not use an older updater to cross this boundary.

For a custom deployment file, set `PARANG_ENV_FILE` to the same path before every launcher invocation, including rollback. `update --env-file <path>` selects the file for that update only; it does not configure or persist the launcher's file selection. The launcher selects its file before forwarding CLI arguments, so `--env-file` cannot repair a missing or stale launcher configuration.

The shipped `parang.service` and `parang-review-worker.service` still load `%h/.config/parang/parang.env`. For a custom file, replace the `EnvironmentFile` entry in **both installed user units** with the same absolute path (clear the old entry first when using drop-ins), then run `systemctl --user daemon-reload` before updating or rolling back. `PARANG_ENV_FILE` does not reconfigure these units.

```bash
parang update --check      # the running version and the latest release
parang update --dry-run    # the whole preflight, including a migration of a copy of the database; changes nothing
                           # in the deployment (it does clone and install the release tree under sources/)
parang update              # ask, schedule the update and return (--yes without a terminal)
parang update --to <tag>   # a specific release newer than the running one, instead of the latest
parang update --status     # follow it (or journalctl --user -u parang-update-<id>)
parang update --cancel     # before stop begins: releases only the update admission hold
parang update --rollback   # one backup step back, only on the same side of the schema cutover
                           # (--backup <id> for another backup)
```

The runner uses a transient user unit from the new source tree, so it survives logout (linger must be on; `--foreground` keeps it attached). An `update` admission hold drains the entire installation without rewriting saved environment limits. It waits up to `--wait-timeout` (default 2h), stops both roles, backs up the DB under `~/.local/share/parang/backups/<id>`, switches the source/stager and starts the new roles. Successful completion releases only `update`, leaving confirmation and operator-pause holds intact.

After a cutover migration, an interrupted or failed `starting` phase is recovered **forward** with `parang update --status`, not by starting old code against the new schema. Recovery verifies target schema, clean source revision/version, stager, backup and saved operation identities before changes; a mismatch fails closed. The update hold remains during restart/readiness, and a retryable failure stays in `starting`. Cross-cutover rollback remains refused. For rollback on the same side of the cutover, everything recorded after the backup is replaced: published heads are protected as `published_before_rollback`, Retry is refused (`blocked_published_before_rollback`), and **Queue review** is required to intentionally review one again. See [Updating](docs/rollout-runbook.md#updating).

**0.5.9 to 0.6.0:** 0.6.0 is the target release for the six-axis and attribution contract; this document does not claim v0.6.0 is published or that its qualification gate has passed. Start only after the v0.6.0 GitHub release exists. The integration branch keeps schema 124 with no migration; confirm the published release's schema before switching. The six-axis contract changes review-policy identity: startup reconciliation supersedes obsolete-identity work, or cancels it as `review_config_changed` when current-identity proof-bound evidence is not yet available, and an open request is admitted again automatically under the new identity once a current-identity proof-bound `PASSED` CI observation exists (`ciEvaluatorVersion: 1`, `rollupState: SUCCESS`, `ciPolicyResult: SATISFIED`). Operator Stops survive rotation; a closed, draft or cleared request, or an unresolved publication fence, keeps `review_config_changed` terminal. Local user units use coordinated `parang update`; system units stop the worker then the control plane and move both roles to the same build. `parang update` never switches SSH residents, so drain and switch every SSH or WSL resident to 0.6.0 by hand; mixed 0.5.9/0.6.0 operation is rejected. Historical v1 results cannot authorize new publication. Follow [Upgrading from 0.5.9 to 0.6.0](docs/rollout-runbook.md#upgrading-from-059-to-060) for drain, backup, identity, retry and rollback conditions.

## Releases

`version` in `package.json` is the release version; `parang --version` prints it with the source revision (`parang 0.2.5 (7c7d399)`; `--json` for `{version, revision, commit}`). The revision is the checkout's commit, or the one the stager recorded for a staged runtime; a copy installed with `install:local` prints `(unknown)`. A release is the annotated tag `vX.Y.Z` on `main` and its GitHub release, with no build artifact, and `parang update` follows the latest GitHub release. Changes are recorded under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md), or written when the release is prepared. Feature pull requests target `develop`. A release goes to `main` as one commit on a disposable branch `release/X.Y.Z`:

```bash
# What would 0.5.5 contain? Prints the pull requests, the issues they mention and a scope file to fill in.
bun scripts/release.ts prepare 0.5.5 --dry-run
# Write the two inputs outside the working tree, then preview the candidate, the commit message and the pull request.
bun scripts/release.ts prepare 0.5.5 --scope ~/release/scope.json --notes ~/release/notes.md --dry-run
bun scripts/release.ts prepare 0.5.5 --scope ~/release/scope.json --notes ~/release/notes.md
# Review and qualify exactly that commit (the local branch release/0.5.5), then push it and open its pull request.
bun scripts/release.ts promote 0.5.5 --dry-run
bun scripts/release.ts promote 0.5.5
bun scripts/release.ts promote 0.5.5     # again: the gates and, when they hold, the exact merge command
# After the merge, once main's own CI is green:
bun scripts/release.ts publish 0.5.5 --dry-run
bun scripts/release.ts publish 0.5.5     # push the tag v0.5.5; the Release workflow makes the GitHub release
# Bring the released commit back into develop: review the branch backmerge/0.5.5, then apply exactly that commit.
bun scripts/release.ts backmerge 0.5.5
bun scripts/release.ts backmerge 0.5.5 --apply <commit>
```

The scope file says what the release resolves. Nothing is inferred: every issue an included pull request mentions has to be listed as `resolved` (`kind` is `fix` or `change`) or `related` with a reason, every direct commit and revert needs a note under `reviewedCommits`, and `compatibility` states the migration and controller/worker requirements.

```json
{
  "resolved": [{ "number": 306, "kind": "fix" }],
  "related": [{ "number": 307, "reason": "Partial: the operational follow-up is still open." }],
  "reviewedCommits": [],
  "compatibility": "Schema stays at 116. Upgrade the controller and the workers together."
}
```

`prepare` pins `origin/main`, `origin/develop` and the latest release tag. It refuses a dirty tree, a used or older version, a `main` that is not the released tag, and a `develop` that does not contain that release. The candidate is `develop`'s exact tree plus three files: the version in `package.json`, the dated `CHANGELOG.md` section, and the reviewed scope as `releases/X.Y.Z.json`. It has `main` as its only parent, so commits released earlier do not appear again. An existing `release/X.Y.Z` is never replaced. Running `prepare` again accepts only the identical candidate; to change the scope or notes, delete the branch (and close its pull request) and prepare again. Work that reaches `develop` later belongs to the next release.

`promote` rebuilds the candidate from the `develop` commit it names and refuses any other difference. It pushes the branch, opens the pull request and never merges. The merge command appears once `Check`, `Test` and `Test (arm64)` of the pull request run, GitGuardian, and Parang's `APPROVED` for that exact head are there. A GitGuardian `neutral` is no scan: its gate stays open until a comment on the pull request says so, and the output includes the command for that comment. The pull request refers to issues with `Refs #123`, because a closing keyword on a pull request to `main` would close the issue before the release; `promote` refuses one, and also an issue linked by hand. If `main` moved, prepare again.

`publish` finds the merged promotion on GitHub, so it needs neither the release branch nor a checkout of `main`. It checks that the commit on `main` has the pinned parent and the candidate's exact tree, checks the promotion's gates again, and requires the successful `CI` push run of that commit on `main`. A new tag is made only at the tip of `main`. The annotated tag it pushes starts the `Release` workflow, the only publisher: it repeats every check, creates the GitHub release from the version's `CHANGELOG.md` section, and reads it back. An existing tag or release is never moved or replaced, and repeating either step is safe. To recover, or to rehearse without publishing, start the workflow from `main` for the exact version; see [Releases](docs/rollout-runbook.md#releases).

The `Release issues` workflow tells the reporters. Only issues under `resolved` in the reviewed manifest are concerned:

| When | Issue |
|---|---|
| A pull request is merged to `develop`, or the promotion is open | Nothing; the issue stays open. |
| The promotion is merged to `main` | One comment: "The fix is now on `main` via #N" (or "This change"). The issue stays open. |
| The tag is pushed | Nothing. |
| The GitHub release is public | One comment with a link to the release, then closed as completed. |

A closed issue is skipped. One with the `release-hold` label, one reopened after the promotion was merged, and one whose pull request was reverted on `develop` since then stay open for you to decide. `issues X.Y.Z --dry-run` prints the targets and the exact text. A release says nothing about a deployment.

`backmerge` merges the released commit, not today's `main`, into the current `develop` on the branch `backmerge/X.Y.Z`. It changes only the version, the released `CHANGELOG.md` section and the manifest, and keeps everything that reached `develop` since, including newer `[Unreleased]` entries. Review its pull request, but do not merge it with the button: a squash loses the ancestry that the next `prepare` needs. `--apply <commit>` fast-forwards `develop` to the commit you reviewed, once CI has passed for it, or for the identical released tree on `main`. If `develop` moved, run `backmerge` again and review the new commit. A missing sync blocks the next `prepare`, never the published release.

At any point, from any checkout:

```bash
bun scripts/release.ts watch 0.5.5                  # every step with links, and the first unfinished one
bun scripts/release.ts watch 0.5.5 --wait 30        # look again for up to 30 minutes while there is only waiting to do
bun scripts/release.ts watch 0.5.5 --json
bun scripts/release.ts resume 0.5.5 --dry-run       # what it would do next
bun scripts/release.ts resume 0.5.5
bun scripts/release.ts rehearse 0.5.6 --scope ~/release/scope.json --notes ~/release/notes.md
```

`watch` reads origin and GitHub and writes nothing. A failed lookup is `unavailable`, not a failed release, and a release stays `published` while its issues or `develop` still need something. `resume` does the first unfinished step when it needs no decision: opening a missing promotion pull request, starting the `Release` or `Release issues` workflow, or preparing the backmerge. It never prepares a candidate, merges, pushes a tag, moves `develop` or deploys. `rehearse` runs the whole release, with the real commands, in a disposable copy of `develop` with a stand-in for GitHub; it shows the candidate, the notes, the issue comments and every ref, and writes nothing real.

`--dry-run` writes nothing, not even fetched objects. Exit codes: `0` done, `1` refused (nothing changed), `2` usage, `3` failed partway (the message says how to finish), `4` git or GitHub could not be read. `watch` and `resume` return `0` when everything is finished, `1` when a step failed or contradicts the record, `4` when it cannot be read, `5` when the next step needs you or `resume`, and `6` while waiting.

## Development

```bash
bun run check   # Biome formatting, imports, lint + TypeScript
bun test        # Full test suite
# Developer-only: validate this checkout rather than an installed snapshot.
bun run cli -- config validate config/parang.example.toml
```

The `CI` workflow runs `Check`, `Test` (x86-64) and `Test (arm64)` on every pull request (draft, stacked and fork PRs included) when it is opened, updated or reopened, and on every push to `develop` and `main`, which tests the merged result. A feature branch commit is therefore tested once, by its PR run (a promotion PR to `main` tests its release commit the same way); pushing a branch without a PR does not run CI, and editing or retargeting a PR does not rerun it, because CI always tests the PR's head commit. A fork PR runs under GitHub's fork rules (read-only token, no secrets, and by default approval for first-time contributors). GitHub starts no pull request run while a PR has a merge conflict, and resolving the conflict by retargeting or by changing the base branch starts none either; a new push to the PR branch after the conflict is resolved starts the run. Tag pushes do not trigger CI; manual runs remain available, but checks from a manually started run do not count as a PR's checks. Cancellation is scoped to the event and PR/ref. `Check` also validates the workflow, including its `run:` scripts, with checksum-pinned actionlint and the runner's ShellCheck.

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
scripts/             Installer and release script
systemd/             System and user service templates and the stager
test/                Behavioral, regression, and process integration tests
```

---

<div align="center">

**Keep observing. Execute deliberately. Confirm with evidence.**

Built with [GJC](https://github.com/Yeachan-Heo/gajae-code), [Bun](https://bun.sh), TypeScript & SQLite.\
[MIT License](LICENSE)

</div>
