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
service-owned GJC state directory; blank and unknown values fail before database,
webhook, or claim work.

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

## Recovery and rollback

Inspect failures with `systemctl status parang` and `journalctl -u parang`.
Restart with `sudo systemctl restart parang`; startup reaps expired controller
lanes and reconciles uncertain exact-head publication before new work. Do not run
two daemons against one database.

To roll back, stop the service, deploy the previous tested release, retain the
database and service-owned GJC directory, then start it again:

```sh
sudo systemctl stop parang
sudo systemctl start parang
```

Parang never merges pull requests and never posts ordinary PR comments. Its only
GitHub mutation is the exact-commit formal review through the publisher gate.
