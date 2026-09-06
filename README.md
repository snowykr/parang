<div align="center">

# PARANG

### Automated reviews. Your control.

A self-hosted review service that watches GitHub pull requests, runs GJC, and tracks what actually gets published.

**English** · [Korean](README.ko.md)

[![CI](https://github.com/snowykr/parang/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/snowykr/parang/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/Bun-1.3.14-18181B?style=flat-square&logo=bun&logoColor=white)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-5E6AD2?style=flat-square)](LICENSE)

[Why Parang](#why-parang) · [How it works](#how-it-works) · [Getting started](#getting-started) · [Operations](#operations) · [Development](#development)

</div>

---

## Why Parang

Writing a comment is only part of running a review bot. You also need to know **which commit was reviewed, whether the request is still valid, whether a review was already published, and whether interrupted work is safe to retry**.

Parang keeps that operational state in SQLite. It checks GitHub publication evidence instead of trusting a model's claim that it finished, and it distinguishes an operator's Stop from a process shutting down.

| Capability | What it does |
| :--- | :--- |
| **Request to publication** | Observes review requests, PR heads, and CI, then queues eligible work. |
| **Multi-perspective GJC review** | Subagents cover five review axes; GJC synthesizes and publishes one consolidated review. |
| **Commit-bound decisions** | Validates requests, policy, CI, and publication against the relevant head. Stale observations do not authorize new work. |
| **Two independent processes** | The control plane handles the web interface and observation; the worker runs models. Restarting one does not require restarting the other. |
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
    WK --> GJC[GJC · Review and synthesis]
    GJC --> RV[GitHub native review]
    RV --> CP
    CP --> OUT[Dashboard · Metrics · Notifications]
```

| Process | Responsibilities | Command |
| :--- | :--- | :--- |
| **Control plane** | PR, CI, and publication observation; admission; dashboard; ingress; notifications | `bun run cli -- daemon` |
| **Review worker** | Durable claims, GJC execution, heartbeats, and workspace cleanup | `bun run cli -- review-worker` |

Both processes share the database and configuration. Run one control plane and one worker per database. A file lock rejects a second worker.

### Review coverage

The default [review prompt](src/runtime/gjc-review-prompt.txt) covers five axes. These are coverage requirements, not finding quotas: the prompt asks for **real defects supported by evidence**, not a complaint for every category.

| Axis | What it examines |
| :--- | :--- |
| **Intent & Contract** | Change intent, policy, and API or data contracts |
| **Correctness & Failure** | State transitions, concurrency, retries, and partial failures |
| **Security & Trust** | Authentication, authorization, secrets, and input or execution boundaries |
| **Verification & CI** | Meaningful tests, edge cases, and CI for the reviewed head |
| **Context & Platform** | Integration with the surrounding system, deployment, and platform assumptions |

### Publication mode is selected before execution

| Freshly observed PR state | Publication mode |
| :--- | :--- |
| Another author's PR with a current review request to the authenticated viewer | `APPROVE` or `REQUEST_CHANGES` |
| The viewer's own PR with `commentOnSelfReview = true` | A `COMMENT` review with a textual verdict |
| Another author's PR without a current review request to the viewer | A `COMMENT` review with a textual verdict |
| The viewer's own PR with `commentOnSelfReview = false` | Self-review publication is not allowed |

Here, `COMMENT` means a **commit-bound native GitHub review**, not an ordinary issue comment. GJC is the sole publisher; Parang does not post a separate fallback comment. If request metadata cannot be verified, the runtime does not guess a publication mode.

## Getting started

### Requirements

- **Linux x86-64 / glibc** — the current native process implementation uses `/lib/x86_64-linux-gnu/libc.so.6`. CI runs on Ubuntu 24.04.
- **Bun 1.3.14** — the version pinned in CI.
- **Git and GitHub CLI (`gh`)**
- A **GitHub user token** that can access the target repositories and publish reviews
- A **dedicated GJC state directory** with provider credentials and the selected model preset configured

The GJC executable is included as a project dependency. Follow the [GJC documentation](https://github.com/Yeachan-Heo/gajae-code#readme) for model authentication and preset setup. GitHub authentication and model-provider authentication are separate.

### 1. Install

```bash
git clone https://github.com/snowykr/parang.git
cd parang
bun install --frozen-lockfile --ignore-scripts
```

### 2. Configure a repository

This example is for a **new instance**. If you already have a configuration file, update the relevant settings rather than overwriting it. Replace `YOUR_ORG` and `YOUR_REPO` with a real repository.

```bash
install -d -m 700 "$HOME/.config/parang" "$HOME/.local/share/parang"
cat > "$HOME/.config/parang/config.toml" <<'TOML'
maxConcurrentReviews = 3

[providers.github]
apiUrl = "https://api.github.com"

[[repositories]]
id = "my-repository"
provider = "github"
externalId = "YOUR_ORG/YOUR_REPO"
owner = "YOUR_ORG"
name = "YOUR_REPO"
defaultBranch = "main"
enabled = true
requirePassedCi = true
requiredCiChecks = []
commentOnSelfReview = true
useWebhook = false
TOML

bun run cli -- config validate "$HOME/.config/parang/config.toml"
```

This configuration uses polling only and needs no chat or webhook secrets. See the [example configuration](config/parang.example.toml) for the full set of options. Add its Slack or Discord sections only when you intend to use those integrations.

Repository entries supply initial registration defaults. After registration, durable management state in the database takes precedence. Use the dashboard or CLI to manage repositories and operational settings.

### 3. Set up credentials and the environment

Apply the same environment in **both execution terminals**. For production, use a dedicated service account and a protected environment file.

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

To select another preset, add this table to your configuration. The name must match a preset actually configured in the dedicated GJC directory.

```toml
[gjc]
preset = "your-configured-preset"
```

Start the control plane first so it can prepare the database. Once the dashboard responds, start the worker. Run the commands in separate terminals.

```bash
# Terminal A — observation and the web interface
bun run cli -- daemon
```

```bash
# Terminal B — model execution
bun run cli -- review-worker
```

**Dashboard:** <http://127.0.0.1:8787/dashboard> · **Control metrics:** `/metrics` · **Worker metrics:** `http://127.0.0.1:8788/metrics`

Submit a PR URL under **Reviews → Manual review request** in the dashboard, or use the CLI from a terminal with the same environment:

```bash
bun run cli -- repo list
bun run cli -- review status
bun run cli -- review https://github.com/YOUR_ORG/YOUR_REPO/pull/123
```

> **This starts real work:** the worker may begin reviewing immediately if an enabled repository has an eligible request. Manual submission is a real review request, not a preview. Dashboard manual admission can bypass CI and draft admission gates; CLI admission checks `requirePassedCi`. Head and policy validation, along with operator Stops, remain in force.

## Operations

### Four things to remember

**1. Stop and Hide are different.**\
Stop is durable PR-scoped state that blocks automatic execution. Restarts, new commits, and CI changes do not release it. Hide only removes the card; the stop and review history remain intact. Only an explicit Retry validates fresh evidence and releases the Stop.

**2. Changing the model preset does not require a worker restart.**\
The worker rereads `gjc.preset` when an execution starts. Queued jobs use the new value; running jobs keep the value captured at launch. Replace the configuration file atomically. This behavior is limited to the preset, not a hot reload of the entire configuration.

**3. A heartbeat is not a progress report.**\
Sessions have a default 30-minute execution limit. While a session runs, PR state and review publication are checked every minute by default. Closed or merged PRs are not retried. Timeouts and verified worker shutdowns have narrowly qualified retry paths; generic failures and uncertain publication are not blindly replayed. Actual termination time depends on cancellation handling and remote API responses.

**4. The dashboard is an administrative interface.**\
Use HTTPS and authentication when exposing it. `PARANG_DASHBOARD_TRUST_TAILNET=true` removes Basic authentication. In this mode, **restrict listener binding and network access yourself**. Review execution handles untrusted code and model inputs, so isolate the host and account accordingly.

<details>
<summary><strong>Run as systemd user services</strong></summary>

After configuring credentials, save the environment above in `~/.config/parang/parang.env` using `KEY=value` syntax. Use **literal values and absolute paths**: no `export`, command substitution, or `~`. Restrict the file to mode `0600`.

The stager defaults to `~/coding/parang` as its source checkout. If you cloned elsewhere, set `PARANG_SOURCE_ROOT` in the environment file. Set `PARANG_BUN_SOURCE` too if Bun is not at `~/.bun/bin/bun`.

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

Do not run foreground processes and services for the same roles simultaneously. The control plane and worker are staged into separate runtime directories.

```bash
systemctl --user restart parang.service               # Restart only the web interface and observation
systemctl --user stop parang-review-worker.service    # Also interrupts active reviews
systemctl --user start parang-review-worker.service   # Process eligible queued work
journalctl --user -u parang.service -u parang-review-worker.service -f
```

See the [operations runbook](docs/rollout-runbook.md) for database backups, role-specific deployment, and recovery procedures.

</details>

## Development

```bash
bun run check   # Biome lint + TypeScript
bun test        # Full test suite
bun run cli -- config validate config/parang.example.toml
```

CI checks out and validates the PR's actual head SHA. When adding tests, prioritize **observable behavior, failure paths, and preservation of state and authority** over output wording.

```text
src/cli/             CLI, control plane, and worker entrypoints
src/github-user/     GitHub observation, authentication, and CI evidence
src/runtime/         GJC execution, processes, and review workspaces
src/storage/         SQLite, requests, claims, and publication state
src/http/            Dashboard and HTTP API
src/ingress/         GitHub, Slack, and Discord ingress
src/notifications/   Notification outbox and delivery
src/workers/         Scheduling, recovery, and cleanup
systemd/             System and user service templates
test/                Behavioral, regression, and process integration tests
```

---

<div align="center">

**Keep observing. Execute deliberately. Confirm with evidence.**

Built with [GJC](https://github.com/Yeachan-Heo/gajae-code), [Bun](https://bun.sh), TypeScript & SQLite.\
[MIT License](LICENSE)

</div>
