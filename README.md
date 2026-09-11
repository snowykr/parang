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
| **Multi-perspective GJC review** | One native GJC main session coordinates reviewers, a separate omission sweep, and independent candidate verification; Parang publishes the sealed result. |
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
    GJC --> SEAL[Validated sealed result]
    SEAL --> PUB[Parang host publisher]
    PUB --> RV[GitHub native review]
    RV --> CP
    CP --> OUT[Dashboard · Metrics · Notifications]
```

| Process | Responsibilities | Command |
| :--- | :--- | :--- |
| **Control plane** | PR, CI, and publication observation; admission; dashboard; ingress; notifications | `bun run cli -- daemon` |
| **Review worker** | Durable claims, native GJC analysis, host-only publication, heartbeats, and cleanup | `bun run cli -- review-worker` from a verified staged release |

Both processes share the database and configuration. Run one control plane and one worker per database. A file lock rejects a second worker.

### Review coverage

The production [review prompt](src/runtime/gjc-quality-review-prompt.txt) covers the following concerns through native task delegation, not a fixed five-worker layout. These are coverage requirements, not finding quotas: it asks for **real defects supported by evidence**, not a complaint for every category.

| Axis | What it examines |
| :--- | :--- |
| **Intent & Contract** | Change intent, policy, and API or data contracts |
| **Correctness & Failure** | State transitions, concurrency, retries, and partial failures |
| **Security & Trust** | Authentication, authorization, secrets, and input or execution boundaries |
| **Verification & CI** | Meaningful tests, edge cases, and CI for the reviewed head |
| **Context & Platform** | Integration with the surrounding system, deployment, and platform assumptions |

Every review requires initial scope coverage and a **separate omission sweep covering the entire scope**, even when no candidate defects were found. Every reportable candidate version needs an explicitly assigned verifier distinct from its discoverer. One native main session preserves evidence, counterevidence, dispositions, and append-only revisions; it does not replace the native task, recovery, or IRC lifecycle.

Analysis uses a frozen corpus of full relevant code, head/base/merge-base history, consumers, and exact-head CI evidence. It is static: reviewers cannot execute PR code, tests, builds, hooks, or arbitrary commands. Missing evidence, failed work, invalid results, or incomplete cleanup do not become a clean review: **nothing is published**.

### Publication mode is selected before execution

| Freshly observed PR state | Publication mode |
| :--- | :--- |
| Another author's PR with a current review request to the authenticated viewer | `APPROVE` or `REQUEST_CHANGES` |
| The viewer's own PR with `commentOnSelfReview = true` | A `COMMENT` review with a textual verdict |
| Another author's PR without a current review request to the viewer | A `COMMENT` review with a textual verdict |
| The viewer's own PR with `commentOnSelfReview = false` | Self-review publication is not allowed |

Here, `COMMENT` means a **commit-bound native GitHub review**, not an ordinary issue comment. **Parang's host publisher alone** submits to GitHub's `/pulls/{number}/reviews` endpoint with the exact `commit_id`. The GJC main session and every child have neither publisher credentials nor publication tools; there is no fallback issue comment. If request metadata cannot be verified, the runtime does not guess a publication mode.

Initial production admission is immutable: it binds the claim, head/base, request and description evidence, policy/CI, authenticated viewer, publication mode, model profile, prompt, and verified runtime identity. Sealing cannot add or replace that authority. Before and after the publication fence, recovery can only handle the same sealed body under its original authority. An uncertain POST permits read-only reconciliation, not another analysis run or a blind repost.

This describes the production contract wired into the source, **not confirmation that an existing installation has deployed it**. The isolated no-post CLI remains a separate evaluation entrypoint; passing tests establishes neither review-accuracy gains nor completion of a live rollout or PR pilot.

## Getting started

**The web dashboard is the recommended way to use Parang.** Use the terminal for the one-time installation, credentials, and service startup; then add repositories, request reviews, and manage the queue in your browser.

**Install → Open the dashboard → Add a repository → Review and manage**

The walkthrough below starts with no repositories configured, so you can open the dashboard before enabling any review work. CLI review commands are an optional alternative, not a prerequisite.

### Requirements

- **Linux x86-64 / glibc** — the current native process implementation uses `/lib/x86_64-linux-gnu/libc.so.6`. CI runs on Ubuntu 24.04.
- **Bun 1.3.14** — the version pinned in CI.
- **Git and GitHub CLI (`gh`)**
- **Bubblewrap (`bwrap`)** with working unprivileged namespace isolation for the confined analysis child
- A **GitHub user token** that can access the target repositories and publish reviews
- A **private, service-owned `models.yml`** with explicit provider definitions, model credentials, and all review-role mappings
- A **verified staged worker bundle**, including the supported pinned SDK patches

The native GJC SDK is included as a project dependency. Production does not launch a credentialed GJC CLI or use ambient interactive GJC authentication. GitHub and model-provider credentials stay on the Parang host, separate from the confined main session and children. See the [credential contract](docs/rollout-runbook.md#credentials).

### 1. Install

```bash
git clone https://github.com/snowykr/parang.git
cd parang
bun install --frozen-lockfile --ignore-scripts
```

Use a fresh, independent checkout for installation. Never run a dependency install or patch the source dependency tree while a GJC session or service is using it. Worker staging below copies dependencies into a separate directory and applies only supported, verified patches there.

### 2. Create the service configuration

This example is for a **new instance**. If you already have a configuration file, update the relevant settings rather than overwriting it. Leave `repositories` empty: you will add your first repository through the dashboard.

```bash
install -d -m 700 "$HOME/.config/parang" "$HOME/.local/share/parang"
cat > "$HOME/.config/parang/config.toml" <<'TOML'
maxConcurrentReviews = 3
repositories = []

[providers.github]
apiUrl = "https://api.github.com"
TOML

bun run cli -- config validate "$HOME/.config/parang/config.toml"
```

This setup needs no chat or webhook secrets. Repositories added through the dashboard use polling by default. See the [example configuration](config/parang.example.toml) for advanced settings and file-based repository bootstrap. Add its Slack or Discord sections only when you intend to use those integrations.

Dashboard repository settings are stored durably in the database; you do not need to copy them into TOML. File-based repository entries supply initial registration defaults, but durable management state takes precedence after registration.

### 3. Set up credentials and the environment

Apply the service environment in **both Parang execution terminals**, never to an interactive GJC session. For production, use a dedicated service account and a protected environment file. Only the worker host needs model-provider credentials.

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

Before starting the worker, create `$PARANG_GJC_AGENT_DIR/models.yml` as a service-owned regular file with mode `0600`, inside the `0700` directory. Do not use symlinks or hard links. Define the selected providers and exact model selectors, with explicit mappings for **`default`, `executor`, `architect`, `planner`, and `critic`**. Providers requiring authentication need explicit model-only `apiKey` values or `apiKeyEnv` references whose values are available to the worker host. Executable credential commands, ambient OAuth/login state, publisher-token references, and implicit role/model selection are not supported. Do not commit this file or copy it into a staged bundle.

When `[gjc]` is omitted, the selected profile name is `review-luna`; its complete definition must still exist in `models.yml`. To select another profile, add this table to your configuration:

```toml
[gjc]
preset = "your-configured-preset"
```

### 4. Start Parang and open the dashboard

Start the control plane first so it can prepare the database and serve the web interface:

```bash
# Terminal A — observation and the web interface
bun run cli -- daemon
```

Open **<http://127.0.0.1:8787/dashboard>** and sign in with `operator` and the dashboard password you set above. On a fresh instance, the board and repository list are empty. Both dashboard credentials must be nonempty to enable the dashboard.

After confirming that the dashboard loads, stage and start the worker in a second Parang terminal with the same service environment. Run the staging command from the source checkout; it creates a separate manifest-bound release without installing into the source dependency tree:

```bash
# Terminal B — verified worker staging, then model execution and host publication
PARANG_SOURCE_ROOT="$PWD" PARANG_BUN_SOURCE="$(command -v bun)" \
  sh systemd/user/parang-stage-runtime worker
"$HOME/.local/share/parang/runtime/worker/current/bin/bun" run \
  --cwd "$HOME/.local/share/parang/runtime/worker/current/app" src/cli/bin.ts review-worker
```

Leave both processes running. The worker verifies its complete staged inventory and SDK patches **before opening the database**. An unstaged source checkout is not a production worker bundle. Keep each release at its verified realpath; do not copy or rename it after verification. See the [runbook](docs/rollout-runbook.md#verified-worker-bundle) for system-service staging and rollback.

The address above is local to the Parang host. For remote access, use an authenticated HTTPS reverse proxy or a deliberately restricted private-network setup; do not expose the administrative interface without protection. See [Operations](#operations).

### 5. Add a repository and manage reviews in the browser

1. Open **Repositories → Add repository**. For a GitHub repository such as `YOUR_ORG/YOUR_REPO`, fill in:

   | Field | Example |
   | :--- | :--- |
   | **ID** | `my-repository` — a unique local identifier |
   | **External ID** | `YOUR_ORG/YOUR_REPO` |
   | **Owner** | `YOUR_ORG` |
   | **Name** | `YOUR_REPO` |
   | **Default branch** | `main`, or the repository's actual default branch |

   Keep **Enable pull request reviews** checked. **Require passed CI** and **Comment on self review** are enabled by default; choose the policy you need, then click **Add repository**.

2. To request a review explicitly, open **Reviews → Manual review request**, paste the full PR URL, and click **Queue review**. The PR must belong to an enabled repository you have added.
3. Return to **Overview** to follow **Queued**, **In progress**, **Completed**, and **Inactive** cards. Use the available card controls to stop or retry work, adjust queued-job priority, or hide completed and stopped cards. You can also adjust the concurrency target here.

**Card order:** the button at the right of the **Updated** row toggles **Newest first** (default) and **Oldest first** within each status column. It sorts recorded card activity, not the dashboard refresh time. The selection survives automatic refreshes and tab changes while the page stays open; reloading starts newest-first. Cards without a recorded time stay last. This only changes presentation, never worker priority or execution order.

**Reviews → Review executions** shows up to 200 actual worker attempts, with active work first, rather than legacy controller-session IDs. It refreshes every five seconds while the tab is visible. Each row shows the attempt's status or safe failure reason, worker start and finish times in your browser's local time zone, and a link to the verified GitHub review when available. **Comment review** is not an approval; **Completed** without a verified result does not imply publication. Retries retain separate rows. Detailed agent/lane progress and raw logs are not available in this feed. **Stop** applies only to the displayed active attempt; queued requests remain in Overview.

No CLI review command is needed for this workflow. Eligible GitHub review requests are also picked up automatically for enabled repositories.

**Stop safety:** both tabs stop only the displayed running attempt. Overview cancels a queued request only while its queue identity is unchanged; if it starts or retries before confirmation, the request is rejected rather than stopping newer work. Refresh and confirm the current card after a conflict.

**Pause new reviews:** set the concurrency target to **0** in Overview. Eligible PRs stay queued, including manual requests and Retry; already-claimed reviews finish normally. Set it back to **1–32** to resume through the worker's regular polling, without restarting. Discovery, CI observation, webhooks, and the dashboard stay active.

The saved dashboard target survives restarts and overrides `maxConcurrentReviews` in the config file (default **3**). A config value of **0** pauses startup only when no dashboard target is saved; it does not overwrite that saved target. Editing the file is not a live concurrency update—use the dashboard for a running worker.

> **This starts real work:** adding an enabled repository may allow the running worker to pick up existing eligible requests. **Queue review** is a real manual request, not a preview, and dashboard manual admission can bypass CI and draft admission gates. Head and policy validation, along with operator Stops, remain in force.

<details>
<summary><strong>Optional: CLI access for scripts and terminal workflows</strong></summary>

The dashboard is recommended for day-to-day operation. The CLI is available when you need scripting or terminal access. Apply the same environment before running these commands:

```bash
bun run cli -- repo list
bun run cli -- review status
bun run cli -- review https://github.com/YOUR_ORG/YOUR_REPO/pull/123
```

CLI manual admission checks `requirePassedCi`; it is not identical to the dashboard's manual-admission path. These commands access the same durable state, not a separate queue.

</details>

## Operations

**Metrics:** control-plane metrics are available at `http://127.0.0.1:8787/metrics`; worker metrics are at `http://127.0.0.1:8788/metrics` with the default local setup above.

### Four things to remember

**1. Stop and Hide are different.**\
Stop is durable PR-scoped state that blocks automatic execution. Restarts, new commits, and CI changes do not release it. Hide only removes the card; the stop and review history remain intact. Only an explicit Retry validates fresh evidence and releases the Stop.

Failed executions with `runtime_failure` also expose **Retry** when no newer execution or publication blocks them. Retry rechecks GitHub, the current head, policy and CI, then queues a fresh manual attempt while preserving the failed run. Existing or uncertain publication prevents a retry; failures are never automatically replayed.

**2. Changing the model preset does not require a worker restart.**\
The worker rereads `gjc.preset` when an execution starts. Queued jobs use the new value; running jobs keep the value captured at launch. Replace the configuration file atomically. This behavior is limited to the preset, not a hot reload of the entire configuration.

**3. A heartbeat is not a progress report.**\
Each analysis has **60 minutes from the original claim**, including preparation, native recovery, at most two meaning-preserving format repairs across the whole run, and cleanup. Native revisions are append-only and never reset the deadline or repair budget. Deadline expiry and worker shutdown do not automatically replay analysis. A later eligible operator Retry is a new attempt; publication-only recovery retains the already sealed body, and uncertain publication allows only read-only reconciliation.

Private analysis, production-admission, final-result, and comparison-report artifacts have a **30-day retention period**; artifact expiry is independent of checkout cleanup. Public status exposes safe identifiers and outcomes, not raw analysis, evidence, model configuration, or credentials.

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

Do not run foreground processes and services for the same roles simultaneously. The control plane and worker are staged into separate runtime directories. Worker staging calls `stageReviewWorkerRuntime` and `verifyReviewWorkerRuntime`, records its inventory/patch receipt, and atomically updates `current` to a verified stable release while retaining previous releases for rollback. It does not install dependencies into the source checkout. A service restart interrupts active analyses; it is not an analysis-retry command.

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
