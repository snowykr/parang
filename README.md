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

The policy requires exactly five initial critics to submit independent analyses before exchanging conclusions; an axis is minimum responsibility, not a scope ceiling. The SDK host mechanically requires one initial batch with canonical IDs A1–A5 and explicit `inheritContext: none`, five distinct successful yielded submissions/completions, and no unfinished child work at final-message emission and handoff. Before initial success, another task batch or steering/resuming a critic invalidates the run; an initial failure requires a fresh host attempt. Factual followups may reuse critic context afterward. These checks establish dispatch and completion, not semantic independence, complete investigation or guaranteed defect detection. Reconciliation uses bounded factual followups and independent challenges of material conflicts or high-impact dismissals, not votes or duplicate active investigations. Relevant persistence changes require comparing base-produced state with head startup/recovery, including interruption windows and guard timing. Structured-result and immutable-citation validation remain code-enforced.

Every lane uses the `critic` model role. Parang supplies a read-only [PR code-review critic contract](src/runtime/gjc-review-critic.txt) as `.gjc/agents/critic.md` in the disposable review checkout during execution, replacing GJC's bundled plan-critic contract through project-agent discovery. The file is removed when execution ends; shared provider state and preset mappings are unchanged. Existing critic files, any Markdown role declaring `name: critic`, or symlinked agent directories/Markdown files cause execution to fail without overwriting them. The role excludes mutating LSP tools and restricts shell access to read-only Git commands. Both the parent prompt and critic contract are bound into review policy identity.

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

Here, `COMMENT` means a **commit-bound native GitHub review**, not an ordinary issue comment or a formal approval. GJC and its critics only analyze. Parang validates their exact-head structured result and source citations, uses the same canonical renderer in both modes, adds exactly one host-owned v2 marker, and executes the deterministic `gh api` review POST behind a durable fence. Malformed output, changed authorization or missing evidence fails closed; an uncertain POST enters reconciliation, never an automatic second POST. If request metadata cannot be verified, the runtime does not guess a publication mode.

The SDK restricts the coordinator to read/search, approved git inspection and critic delegation; critics have bounded read-only shell prefixes. GitHub context is supplied by the host, not a credential-bearing model shell. Generic shell commands, external publication tools, extensions and MCP autoload are not exposed to the coordinator. Linux Bubblewrap additionally confines the filesystem view inherited by the coordinator and every critic: other review checkouts and retained host analyses are unavailable, including through parent paths, symlinks or Git file operands. The admitted checkout, trusted runtime/system files, selected existing provider directory, private temporary files and this attempt's SDK checkpoint/socket remain available. Isolation failure rejects execution; there is no unsandboxed fallback. Network access remains available for providers, and trusted same-user binaries, provider state and SDK internals remain part of the trust boundary. Isolate the service account accordingly. The review runtime never runs PR code or tests.

Private diagnostic artifacts under `PARANG_WORKSPACE_ROOT/.review-diagnostics` survive failed checkout cleanup. They retain bounded execution metadata and redacted, schema-valid final analysis when available, never intermediate reasoning, tool prose or provider state. SDK-generated text caches are private per attempt and raw SDK postmortem journals are unavailable in the review view; shared provider authentication/configuration and refresh persistence remain intact. Use a dedicated worker profile. Invalid output is represented only by rejection metadata/digests. See the [runbook](docs/rollout-runbook.md#retained-review-diagnostics) for retention and interpretation limits.

## Getting started

**The web dashboard is the recommended way to use Parang.** Use the terminal for the one-time installation, credentials, and service startup; then add repositories, request reviews, and manage the queue in your browser.

**Install → Open the dashboard → Add a repository → Review and manage**

The walkthrough below starts with no repositories configured, so you can open the dashboard before enabling any review work. CLI review commands are an optional alternative, not a prerequisite.

### Requirements

- **Linux x86-64 or ARM64 / glibc** — the native process implementation loads `libc.so.6` through the system dynamic loader. CI runs on Ubuntu 24.04.
- **Bun 1.4.0 or newer** — required by the pinned GJC SDK; CI uses Bun 1.4.2.
- **Git and GitHub CLI (`gh`)**
- **Bubblewrap (`bwrap`)** with unprivileged user/mount namespaces permitted — install `bubblewrap` on Ubuntu. Missing or unusable isolation fails closed, including under the worker service's `NoNewPrivileges` setting.
- A **GitHub user token** that can access the target repositories and publish reviews
- A **dedicated GJC state directory** with provider credentials and the selected model preset configured

The GJC executable is included as a project dependency. Follow the [GJC documentation](https://github.com/Yeachan-Heo/gajae-code#readme) for model authentication and preset setup. GitHub authentication and model-provider authentication are separate.

### 1. Install

```bash
git clone https://github.com/snowykr/parang.git
cd parang
bun install --frozen-lockfile --ignore-scripts
```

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

### 4. Start Parang and open the dashboard

Start the control plane first so it can prepare the database and serve the web interface:

```bash
# Terminal A — observation and the web interface
bun run cli -- daemon
```

Open **<http://127.0.0.1:8787/dashboard>** and sign in with `operator` and the dashboard password you set above. On a fresh instance, the board and repository list are empty. Both dashboard credentials must be nonempty to enable the dashboard.

After confirming that the dashboard loads, start the worker in a second terminal with the same environment. Leave both processes running:

```bash
# Terminal B — model execution
bun run cli -- review-worker
```

The address above is local to the Parang host. For remote access, use an authenticated HTTPS reverse proxy or a deliberately restricted private-network setup; do not expose the administrative interface without protection. See [Operations](#operations).

### 5. Add a repository and manage reviews in the browser

1. Open **Settings → Add repository** and enter one canonical public GitHub repository URL, for example `https://github.com/Yeachan-Heo/gajae-code`. The dashboard derives the local ID, external ID, owner, and repository name from the URL. **Default branch** defaults to `main`; change it when the repository uses a different default branch.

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

**2. Changing the model preset does not require a worker restart.**\
The worker rereads `gjc.preset` when an execution starts. Queued jobs use the new value; running jobs keep the value captured at launch. Replace the configuration file atomically. This behavior is limited to the preset, not a hot reload of the entire configuration.

**3. A heartbeat is not a progress report.**\
Each native review has its own default 60-minute host execution deadline, a safety ceiling rather than an investigation target. The worker has no aggregate execution deadline; the subordinate command uses `timeoutMs: null`, so the command runner's 10-minute default cannot truncate analysis. The SDK control prompt lease defaults to 60 minutes with a 6-hour maximum runtime; the native helper directly awaits `session.prompt`, not that control transport. Cleanup/drain is awaited separately and may extend total elapsed time beyond 60 minutes. On deadline, PR closure, claim revocation, or worker shutdown, cancellation aborts the review and drains its child processes before workspace cleanup; the supported system and user worker services allow 90 seconds on shutdown before forced cgroup termination. While analysis runs, PR closure is checked every minute by default; remote reviews do not substitute for a valid result or the host's publication fence. Closed or merged PRs are not retried. Timeouts and verified worker shutdowns have narrowly qualified retry paths; generic failures and uncertain publication are not blindly replayed. Actual termination time depends on cancellation handling and remote API responses.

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
bun run check   # Biome formatting, imports, lint + TypeScript
bun test        # Full test suite
bun run cli -- config validate config/parang.example.toml
```

The `CI` workflow runs `Check` and `Test` on every branch push and on pull requests targeting any branch, including draft and stacked PRs. PR creation, updates, reopening, and edits (including target changes) trigger validation. Tag pushes do not trigger CI; manual runs remain available. A push to an open PR can produce both push and PR runs; cancellation is scoped to the event and PR/ref. `Check` also validates workflow syntax and shell scripts with checksum-pinned actionlint and ShellCheck.

CI checks out and validates the PR's actual head SHA, not the simulated merge result. Existing branches must carry the updated workflow to use the new policy. When adding tests, prioritize **observable behavior, failure paths, and preservation of state and authority** over output wording.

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
