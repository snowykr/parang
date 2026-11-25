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
| **Control plane** | PR, CI, and publication observation; admission; dashboard; ingress; notifications | `parang daemon` |
| **Review worker** | Durable claims, GJC execution, heartbeats, and workspace cleanup | `parang review-worker` |

Both processes share the database and configuration. Run one control plane and one worker per database. A file lock rejects a second worker.

### Review coverage

The default [review prompt](src/runtime/gjc-review-prompt.txt) covers five axes. These are coverage requirements, not finding quotas: the prompt asks for **real defects supported by evidence**, not a complaint for every category.

The policy requires exactly five initial critics to submit independent analyses before exchanging conclusions; an axis is minimum responsibility, not a scope ceiling. The SDK host mechanically requires one initial batch with canonical IDs A1–A5 and explicit `inheritContext: none`, five distinct successful yielded submissions/completions, and no unfinished child work at final-message emission and handoff. Before initial success, another task batch or steering/resuming a critic invalidates the run; an initial failure requires a fresh host attempt. Factual followups may reuse critic context afterward. These checks establish dispatch and completion, not semantic independence, complete investigation or guaranteed defect detection. Reconciliation uses bounded factual followups and independent challenges of material conflicts or high-impact dismissals, not votes or duplicate active investigations. Relevant persistence changes require comparing base-produced state with head startup/recovery, including interruption windows and guard timing. Structured-result and immutable-citation validation remain code-enforced.

Every lane uses the `critic` model role. Parang supplies a read-only [PR code-review critic contract](src/runtime/gjc-review-critic.txt) as `.gjc/agents/critic.md` in the disposable review checkout during execution, replacing GJC's bundled plan-critic contract through project-agent discovery. The file is removed when execution ends; shared provider state and preset mappings are unchanged. Checkout-owned customization makes execution fail without overwriting, running or deleting anything: any `.gjc/` entry other than `agents`, a `.gjc` or `.gjc/agents` that is not a real directory (a symlink, say), `.agent/SYSTEM.md`, `.agents/SYSTEM.md`, `.gemini/system.md`, an existing `.gjc/agents/critic.md`, a symlinked Markdown file in `.gjc/agents`, or any Markdown role there declaring `name: critic`. The role excludes mutating LSP tools and restricts shell access to read-only Git commands. Both the parent prompt and critic contract are bound into review policy identity.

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
| Another author's PR without a current review request to the viewer | A `COMMENT` review with a textual verdict, unless the viewer's latest review on the PR other than a `COMMENT` is a (not dismissed) `CHANGES_REQUESTED`: then `APPROVE` or `REQUEST_CHANGES` |
| The viewer's own PR with `commentOnSelfReview = false` | Self-review publication is not allowed |

Here, `COMMENT` means a **commit-bound native GitHub review**, not an ordinary issue comment or a formal approval. GitHub keeps the viewer's own `CHANGES_REQUESTED` (from any head) blocking until the viewer submits a later `APPROVED` or `CHANGES_REQUESTED`; a later `COMMENT` never clears it. So while that block stands, an unrequested review is formal too: an approve verdict lifts the block and a request-changes verdict keeps it. A dismissed review no longer blocks, and an older `CHANGES_REQUESTED` before it does not come back. A block clears only when a later review is actually published, so a pull request whose re-review is never queued stays blocked until someone dismisses the review. GJC and its critics only analyze. Parang validates their exact-head structured result and source citations, uses the same canonical renderer in both modes, adds exactly one host-owned v2 marker, and executes the deterministic `gh api` review POST behind a durable fence. Malformed output, changed authorization or missing evidence fails closed; an uncertain POST enters reconciliation, never an automatic second POST. If request metadata cannot be verified, the runtime does not guess a publication mode.

The SDK restricts the coordinator to read/search, approved git inspection and critic delegation; critics have bounded read-only shell prefixes. GitHub context is supplied by the host, not a credential-bearing model shell. Generic shell commands, external publication tools, extensions and MCP autoload are not exposed to the coordinator. Linux Bubblewrap additionally confines the filesystem view inherited by the coordinator and every critic: other review checkouts and retained host analyses are unavailable, including through parent paths, symlinks or Git file operands. The admitted checkout, trusted runtime/system files, the per-attempt scrubbed provider view, private temporary files and this attempt's SDK checkpoint/socket remain available; the real provider directory is never mounted. Isolation failure rejects execution; there is no unsandboxed fallback. Network access remains available for providers, and trusted same-user binaries, provider state and SDK internals remain part of the trust boundary. Isolate the service account accordingly. The review runtime never runs PR code or tests.

Private diagnostic artifacts under `PARANG_WORKSPACE_ROOT/.review-diagnostics` survive failed checkout cleanup. They retain bounded execution metadata and redacted, schema-valid final analysis when available, never intermediate reasoning, tool prose or provider state. SDK-generated text caches are private per attempt and raw SDK postmortem journals are unavailable in the review view. The review view contains only non-secret provider configuration; a host-side auth broker owns the real provider store and the review receives only its loopback endpoint, a bearer token and the non-secret startup snapshot over its private stdin channel, then resolves credentials through that broker. Refreshed rows stay in the host store, so no credential-bearing provider file is mounted; a stored credential that names a variable in `<GJC_CODING_AGENT_DIR>/.env` is resolved by that host broker, never by the sandbox. A key that exists only as a variable in that file, with no stored credential naming it, is not available to the review. Use a dedicated worker profile.

Provisional boundary: the review keeps the host PID namespace and a host-mounted `/proc`, because cancellation and stall detection rely on host-visible child PIDs. The worker, the review process and the auth broker set `PR_SET_DUMPABLE=0`, so another same-UID process is denied `/proc/<pid>/{mem,root,fd,environ}` even when `kernel.yama.ptrace_scope=0`; `stat` and `cmdline` stay readable. This is not PID-namespace isolation: host PID entries remain listed. Require `kernel.yama.ptrace_scope>=1` as a deployment precondition for the case where the dumpable call cannot be applied. Invalid output is represented only by rejection metadata/digests. See the [runbook](docs/rollout-runbook.md#retained-review-diagnostics) for retention and interpretation limits.

## Getting started

**The web dashboard is the recommended way to use Parang.** Use the terminal for the one-time installation, credentials, and service startup; then add repositories, request reviews, and manage the queue in your browser.

**Install → Open the dashboard → Add a repository → Review and manage**

The walkthrough below starts with no repositories configured, so you can open the dashboard before enabling any review work. CLI review commands are an optional alternative, not a prerequisite.

### Requirements

- **Linux x86-64 or ARM64 / glibc** — the native process implementation loads `libc.so.6` through the system dynamic loader. CI runs on Ubuntu 24.04.
- **Bun 1.4.0 or newer** — required by the pinned GJC SDK; CI uses Bun 1.4.2.
- **Git and GitHub CLI (`gh`)**
- **Linux `setsid` (util-linux)** on PATH for native child-process supervision; development TLS tests also require OpenSSL.
- **Bubblewrap (`bwrap`)** with unprivileged user/mount namespaces permitted — install `bubblewrap` on Ubuntu. Missing or unusable isolation fails closed, including under the worker service's `NoNewPrivileges` setting.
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

The user-prefix installer copies the complete runtime sources/assets and installs production dependencies under `<prefix>/lib/parang`; `<prefix>/bin/parang` is a real executable, not an alias or a link to this checkout. Keep Bun **1.4.0 or newer** on PATH (CI pins 1.4.2), matching the bundled GJC engine minimum. Commands work from any directory after installation; Node alone is insufficient. No registry publication, administrator access, services or global runtime configuration are involved. Existing installations are never overwritten: use a fresh prefix for an upgrade, switch your PATH, then remove only the old owned prefix. To uninstall the default installation, remove `$HOME/.local/bin/parang` and `$HOME/.local/lib/parang`. Developer-only source invocation remains `bun run cli -- <command>`.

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

This setup needs no chat or webhook secrets. Repositories added through the dashboard use polling by default. See the [example configuration](config/parang.example.toml) for advanced settings. Add its Slack or Discord sections only when you intend to use those integrations. In chat, `review <PR URL>` is a manual request, as **Queue review** on the dashboard (any readable pull request, no CI wait); `status [job-id]` lists queued and running review jobs; `cancel <job-id>` stops one as the dashboard's Stop does (a review that is already posting to GitHub cannot be stopped, and chat says so).

Repositories, their settings and review concurrency are saved in the database and managed only through the dashboard or `parang repo ...`; `config.toml` holds process wiring (`providers.github.apiUrl`, `gjc.preset`, chat ingress allowlists). `[[repositories]]` or `maxConcurrentReviews` left in an older file are ignored with a warning. Notification targets go in `parang.env` (`PARANG_DISCORD_WEBHOOK_URL`, `PARANG_SLACK_WEBHOOK_URL`, `PARANG_TELEGRAM_BOT_TOKEN` with `PARANG_TELEGRAM_CHAT_ID`), not in a `[notifications]` table. Each configured target gets one message per review that ends failed: `Review failed: <PR URL> (job <id>, <code>)`. The exception is a review whose POST is unresolved (`publication_reconciliation`), since it may still turn out published; if reconciliation proves the POST absent, that `publication_absent` failure is notified. Cancelled reviews are not notified.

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

1. Open **Settings → Add repository** and enter one canonical public GitHub repository URL, for example `https://github.com/Yeachan-Heo/gajae-code`. The dashboard derives the local ID, external ID, owner, and repository name from the URL. **Default branch** defaults to `main`; change it when the repository uses a different default branch.

   Keep **Automatic reviews** checked. **Require passed CI** and **Comment on self review** are enabled by default; choose the policy you need, then click **Add repository**.

2. To request a review explicitly, open **Reviews → Manual review request**, paste the full PR URL, and click **Queue review**. Any pull request the configured GitHub account can read on the configured host works, whether or not its repository is in the list or has automatic reviews on. A repository you have not added is recorded once, without being listed; its review appears as an ordinary PR card. The review is a formal one when the account is a requested reviewer at the final read or its own latest review on the pull request other than a `COMMENT` is a (not dismissed) `CHANGES_REQUESTED`, and a `COMMENT` review otherwise (always on its own pull request). Every request starts a new review, even of a head that was already reviewed and whatever its base or description, unless a review of that head and base is already queued or running: then the dashboard names that review's job instead of queuing a second one. A queued automatic review of the head is taken over by the request as the same job, and a review of an older head or base is replaced. A request also releases the pull request's Stop, as Retry does. It queues nothing, and says why, only when the pull request is closed or merged, or when a review POST for its current head is still unresolved (a second review could otherwise be posted twice). A missing or inaccessible pull request is reported as such.
3. Return to **Overview** to follow **Queued**, **In progress**, **Completed**, and **Inactive** cards. Use the available card controls to stop or retry work, adjust queued-job priority, or hide completed and stopped cards. You can also adjust the concurrency target here.

**Card order:** the button at the right of the **Updated** row toggles **Newest first** (default) and **Oldest first** within each status column. It sorts recorded card activity, not the dashboard refresh time. The selection survives automatic refreshes and tab changes while the page stays open; reloading starts newest-first. Cards without a recorded time stay last. This only changes presentation, never worker priority or execution order.

**Reviews → Review executions** shows up to 200 actual worker attempts, with active work first, rather than legacy controller-session IDs. It refreshes every five seconds while the tab is visible. Each row shows the attempt's status or safe failure reason, worker start and finish times in your browser's local time zone, and a link to the verified GitHub review when available. **Comment review** is not an approval; **Completed** without a verified result does not imply publication. Retries retain separate rows. Detailed agent/lane progress and raw logs are not available in this feed. **Stop** applies only to the displayed active attempt; queued requests remain in Overview.

No CLI review command is needed for this workflow. Eligible GitHub review requests are also picked up automatically, but only for repositories in the list with **Automatic reviews** on, and only when the review is requested from the configured account itself: a request to a team the account belongs to is not picked up.

**Repository list:** each listed repository has an **Automatic reviews** switch, **Require passed CI**, **Webhook**, **Self-review COMMENT**, **CI source** and **Required checks** (one name per line) controls, and a **Remove** button. **Required checks** only adds names that must be present: with **Require passed CI** on, an automatic review waits until every check of the head has passed or been skipped, and each listed check must appear exactly once among them; it does not narrow the gate to the listed checks, and a head with no checks never passes. No check is set aside, including one that only passes once a review is posted, so such a check keeps automatic reviews of that repository waiting; use **Queue review** or switch Require passed CI off there. Whatever the setting, an automatic review waits while a check of its head is running; a manual review waits for neither. Changing Require passed CI, self-review COMMENT, CI source or required checks puts reviews queued or running under the previous settings back in the queue under the new settings (a running one is stopped and starts again), as `repo update` does; a review whose POST is already fenced is settled by reconciliation instead. Switching automatic reviews off keeps the repository and its other settings in the list, stops new automatic reviews and turns its webhook off; switching them back on does not turn the webhook back on (use the **Webhook** control or `repo update <id> --use-webhook true`). A webhook cannot be turned on while automatic reviews are off; both the control and the command refuse it. When a webhook cannot be set up (for example `PARANG_GITHUB_WEBHOOK_URL` is unset), the reason is shown under the **Webhook** control and in `repo show` (`runtime.repositories[].webhookLastError`). **Remove** takes it out of the list. Neither cancels reviews that are already queued or running (use the review's Stop for that; closing the pull request still ends them), and manual reviews keep working. A review request still waiting for CI or admission, with no review queued or running, leaves the board while automatic reviews are off or the repository is removed, and shows again once they are on. Adding a removed repository again through **Add repository** or `repo add` lists the same repository again with its id, settings and history. When GitHub reads of a repository with automatic reviews on fail (for example *repository not found or not accessible* after it was deleted or the account lost access), its name in the list shows which read fails and when it last succeeded, and `parang repo show <id> --json` reports the same under `runtime.repositories[0].discoveryErrors`; the other repositories are still read on every cadence.

**Stop safety:** both tabs stop only the displayed running attempt. Overview cancels a queued request only while its queue identity is unchanged; if it starts or retries before confirmation, the request is rejected rather than stopping newer work. Refresh and confirm the current card after a conflict.

**Pause new reviews:** set the concurrency target to **0** in Overview. Eligible PRs stay queued, including manual requests and Retry; already-claimed reviews finish normally. Set it back to **1–32** to resume through the worker's regular polling, without restarting. Discovery, CI observation, webhooks, and the dashboard stay active.

The saved dashboard target survives restarts; with none saved, the worker runs up to **3** reviews at once. The config file has no concurrency setting.

> **This starts real work:** adding a repository with automatic reviews on may allow the running worker to pick up existing eligible requests. **Queue review** is a real manual request, not a preview, and dashboard manual admission can bypass CI and draft admission gates. Head and policy validation remain in force; a manual request releases the pull request's Stop, as Retry does.

<details>
<summary><strong>Optional: CLI access for scripts and terminal workflows</strong></summary>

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
parang runtime concurrency get --json
parang runtime concurrency set 3 --json
parang runtime concurrency set 0 --json
```

Concurrency is a durable simultaneous-PR limit from **0 through 32**, not a count of sub-agents inside each review. Zero pauses new starts; reducing it lets existing reviews drain without cancellation.

`review status` reads only daemon-held evidence for a `github.com` PR URL (or an exact registered enterprise host/repository identity). It never registers, enqueues, fetches private PR details or checks GitHub access. `remoteAccess: not_checked` means a missing/private/inaccessible remote PR cannot be distinguished live. `never_seen` and `registration` distinguish an unknown PR from an unregistered repository; `registered_no_review` means an observed PR has no job. `stale_head` means only older-head jobs exist. `observedHead` includes its source and observation time, **not a guarantee of the current GitHub head**. `currentJob` is the newest request for that head, independent of history paging; `latestJob` may refer to an older head. `history.hasMore` supports bounded pagination. Native attempts and publication identity/state/target/verdict are exposed when recorded; a completed job alone is not proof of a published review, and raw errors/tokens are never returned. The PR link is canonical; a review-specific URL is not available in this local projection.

If the latest request and CI observations have the same timestamp but disagree on the head, `review status` reports `ambiguous_head`, with `observedHead.sha` and `currentJob` set to null rather than guessing their order. A historic job for a repository without a bound GitHub host likewise has a null `pullRequestUrl` until the host is explicitly bound.

Publication fields describe only the job's current evidence epoch. When a job is reused for a newer request, earlier publication records remain durable but are not projected by these CLI review views.

The CLI and dashboard share the same daemon control operations, including the existing explicit manual-review admission behavior. Automatic review admission still uses the repository CI policy; CLI requests do not add a new force/bypass flag. Acceptance is not review completion. `review request` returns `{outcome, jobId, message, jobs}`: `accepted` queued a new review (also for a head that was already reviewed, failed, cancelled or stopped), and `live` means the queued or running review `jobId` of the pull request's current head and base already answers the request and nothing was queued (a queued automatic review of the head is taken over instead, as the same job). It queues nothing and fails with `CONFLICT` (exit 4) and a message naming the reason when the pull request is closed or merged (`closed`), a review POST for its current head is unresolved (`publication_unresolved`), or the pull request changed while it was read (`stale`). A changed base or description is not automatically requeued; request the review again. Read the returned outcome and query the job; do not automatically retry mutations after connection failure.

Use the `cancellation` identity returned by `review show`: running work requires `review cancel <job-id> --attempt <n>`; queued work requires `--queued-at <timestamp> --after-attempt <n>`. A stale identity conflicts rather than stopping newer work. `review retry <job-id>` queues a fresh attempt, at the pull request's current head, for a review that failed, was cancelled or stopped, or is waiting out a deferral; the worker claims it at once. It queues nothing and fails with `CONFLICT` (exit 4) when the review is queued or running, was already published, has an unresolved review POST for that head, or the pull request is closed. An unresolved POST is normally settled by reconciliation; if it cannot be (for example after the token was switched to another account), check the pull request on GitHub first, and if no Parang review was posted for that head, run `review retry <job-id> --unresolved-post`: it records the POST of the head of the pull request's newest attempt as not posted, with an audit record, and queues the retry (if a review was posted, this posts a second one). If the pull request has a new head by then, it is refused and nothing is recorded; a plain `review retry <job-id>` reviews the new head. `repo update <id> --enabled false|true` switches automatic reviews off or on. `repo remove` takes a repository out of the list and requests known webhook cleanup; queued and running reviews continue, manual reviews still work, history is kept, and `repo add` lists it again. `repo list` shows only listed repositories. Webhook changes can return `pending` while the durable intent awaits reconciliation.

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

</details>

## Operations

**Metrics:** control-plane metrics are available at `http://127.0.0.1:8787/metrics`; worker metrics are at `http://127.0.0.1:8788/metrics` with the default local setup above.

### Four things to remember

**1. Stop and Hide are different.**\
Stop is durable state for the head that was stopped: that head is not run again until Retry or a new manual request, and restarts, polling and CI changes do not release it. A new head of the same pull request (a new commit or force-push) is reviewed as usual. Hide only removes the card; the stop and review history remain intact. Only an explicit Retry or a manual review request (**Queue review**, `review request`, chat `review`) validates fresh evidence and releases the Stop. Retry is also offered on the card of a failed or cancelled manual review, and of a failed or cancelled automatic review while its GitHub review request is still open; `review retry <job-id>` works for any failed or cancelled review. It runs at once without waiting for required CI. On the card of a review whose POST is unresolved, Retry first asks you to check the pull request on GitHub: confirm only if no Parang review was posted for that head, since otherwise a second one is posted. The confirmation applies to the head on the card: if the pull request has a new head by then, nothing is settled or queued, so look at the pull request again.

**2. Changing the model preset does not require a worker restart.**\
The worker rereads `gjc.preset` when an execution starts. Queued jobs use the new value; running jobs keep the value captured at launch. Replace the configuration file atomically. This behavior is limited to the preset, not a hot reload of the entire configuration.

**3. A heartbeat is not a progress report.**\
Each native review has its own host execution deadline, 60 minutes by default and set in whole minutes with `PARANG_REVIEW_DEADLINE_MINUTES` in the worker's environment (the worker refuses to start on 0, a non-integer, or a value above 35791); it is a safety ceiling rather than an investigation target. The worker has no aggregate execution deadline; the subordinate command uses `timeoutMs: null`, so the command runner's 10-minute default cannot truncate analysis. The SDK control prompt lease defaults to 60 minutes with a 6-hour maximum runtime; the native helper directly awaits `session.prompt`, not that control transport. Cleanup/drain is awaited separately and may extend total elapsed time beyond the deadline. On deadline, PR closure, claim revocation, or worker shutdown, cancellation aborts the review and drains its child processes before workspace cleanup; the supported system and user worker services allow 90 seconds on shutdown before forced cgroup termination. While analysis runs, PR closure is checked every minute by default; remote reviews do not substitute for a valid result or the host's publication fence. Closed or merged PRs are not retried. An automatic review stopped because its pull request was closed or became a draft runs again when the pull request is reopened or marked ready on the same head while its review request is still open. A review that exceeds the deadline, whose publication check fails before anything is posted (for example a configured login pin that no longer matches the token's account), or whose reads of the pull request fail with a transient GitHub error such as a 502 or a timeout (`github_unavailable`), gets at most three attempts for the same evidence and then fails visibly, with Retry offered; after a failed publication check or GitHub read the next attempt waits a minute. A GitHub rate limit on those reads waits out the limit and is not counted. A failed analysis reports its own error, even when a GitHub read after it fails too. A worker shutdown puts each interrupted review whose POST is not yet fenced back in the queue at once, as the same job, and the next worker start runs it; the interrupted run stays in the history as cancelled and does not count as an attempt. A worker killed at the 90-second boundary, or one that crashes, leaves its review to lease recovery, which fails it (`runtime_recovery`) for Retry. Other failures are not replayed automatically: use Retry on the card or `review retry`. Uncertain publication is never replayed. Actual termination time depends on cancellation handling and remote API responses.

**4. The dashboard is an administrative interface.**\
Use HTTPS and authentication when exposing it. `PARANG_DASHBOARD_TRUST_TAILNET=true` removes Basic authentication. In this mode, **restrict listener binding and network access yourself**. Review execution handles untrusted code and model inputs, so isolate the host and account accordingly.

<details>
<summary><strong>Run as systemd user services</strong></summary>

After configuring credentials, save the environment above in `~/.config/parang/parang.env` using `KEY=value` syntax. Use **literal values and absolute paths**: no `export`, command substitution, or `~`. Restrict the file to mode `0600`.

The stager defaults to `~/coding/parang` as its source checkout. If you cloned elsewhere, set `PARANG_SOURCE_ROOT` in the environment file. Set `PARANG_BUN_SOURCE` too if Bun is not at `~/.bun/bin/bun`. Each service start copies that checkout's sources and `node_modules` into the role's runtime but never installs dependencies: after updating the checkout, run `bun install --frozen-lockfile --ignore-scripts` in it before restarting, or let `parang update` (below) do the whole upgrade.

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
systemctl --user stop parang-review-worker.service    # Interrupts active reviews; they run again on start
systemctl --user start parang-review-worker.service   # Process eligible queued work
journalctl --user -u parang.service -u parang-review-worker.service -f
```

See the [operations runbook](docs/rollout-runbook.md) for database backups, role-specific deployment, and recovery procedures.

</details>

### Updating

`parang update` upgrades the user-unit deployment above to the latest GitHub release; system units are refused. It reads `~/.config/parang/parang.env` itself (`--env-file` for another file), uses `gh` with your login, and keeps each release's source tree in `~/.local/share/parang/sources/<tag>`. Run it as `bun run src/cli/bin.ts update` in the current source tree (`PARANG_SOURCE_ROOT`); a `parang` installed from 0.1.0 has no `update`, and the commands below write `parang update` for short. The release repository is the first GitHub `origin` of the running tree or of the tree `update` runs from, else the `repository` in its `package.json`.

```bash
parang update --check      # the running version and the latest release
parang update --dry-run    # the whole preflight, including a migration of a copy of the database; changes nothing
parang update              # schedule the update and return
parang update --status     # follow it (or journalctl --user -u parang-update-<id>)
parang update --cancel     # before the stop begins: restores concurrency, changes nothing
parang update --rollback   # back to the backup that made the running deployment, one step back
```

The runner runs in a transient user unit from the new source tree, so it survives logging out (linger must be on; `--foreground` keeps it in the terminal). It holds concurrency at 0, which the dashboard shows (a target set during the hold is saved and applied when the update ends), and waits until no review runs (`--now` does not wait and reports what the stop did to each running review). Then it stops the worker and the control plane, backs up the database to `~/.local/share/parang/backups/<id>` (three are kept: first the running deployment's own chain of backups, the ones `--rollback` steps back through, then the newest others), points `PARANG_SOURCE_ROOT` at the new tree, reinstalls the stager, starts the control plane (which migrates) and the worker, and restores concurrency last. A failure after the stop starts the old version again: a failed backup has changed nothing yet, and a later failure puts the previous tree, stager and database back first. If the runner dies, the next `parang update --status` or `parang update` finishes or undoes its work. A rollback replaces everything recorded since the backup and cancels the queued and running reviews of heads published since then, and those of them a worker stop cancelled (`claim_cancelled`), as `published_before_rollback`, so no review is posted twice. Retry is not offered for them and is refused (`blocked_published_before_rollback`); **Queue review** reviews such a head again. The first upgrade from 0.1.0, which has no `update`, runs it from a release tree cloned by hand from GitHub (no `PARANG_UPDATE_REPOSITORY` needed), with the default drain rather than `--now` (the 0.1.0 units ignore SIGTERM, take 90 seconds each to stop, and a review running at the stop fails); see [Updating](docs/rollout-runbook.md#updating) in the runbook.

## Releases

`version` in `package.json` is the release version; `parang --version` prints it with the source revision (`parang 0.2.0 (725310b)`; `--json` for `{version, revision, commit}`). The revision is the checkout's commit, or the one the stager recorded for a staged runtime; a copy installed with `install:local` prints `(unknown)`. A release is the annotated tag `vX.Y.Z` on `main` and its GitHub release, with no build artifact, and `parang update` follows the latest GitHub release. Changes are recorded under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md). Both steps run locally:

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
