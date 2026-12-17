export type MetricType = "counter" | "gauge";
export type MetricLabels = Readonly<Record<string, string | number | boolean>>;

interface MetricDefinition {
  readonly name: string;
  readonly help: string;
  readonly type: MetricType;
}

interface Sample {
  readonly labels: MetricLabels;
  value: number;
}

const metricName = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const labelName = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertMetricName(name: string): void {
  if (!metricName.test(name)) throw new TypeError(`Invalid Prometheus metric name: ${name}`);
}

function labelsKey(labels: MetricLabels): string {
  return Object.entries(labels)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join("\u0000");
}

function renderLabels(labels: MetricLabels): string {
  const entries = Object.entries(labels).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) return "";
  return `{${entries
    .map(([key, value]) => {
      if (!labelName.test(key)) throw new TypeError(`Invalid Prometheus label name: ${key}`);
      return `${key}="${String(value).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"')}"`;
    })
    .join(",")}}`;
}

/** An in-memory, dependency-free registry that emits Prometheus' text exposition format. */
export class PrometheusMetrics {
  private readonly definitions = new Map<string, MetricDefinition>();
  private readonly samples = new Map<string, Map<string, Sample>>();

  counter(name: string, help: string, labels: MetricLabels = {}): void {
    this.register(name, help, "counter");
    this.add(name, 1, labels);
  }

  increment(name: string, amount = 1, labels: MetricLabels = {}): void {
    if (!Number.isFinite(amount) || amount < 0)
      throw new TypeError("Counter increments must be finite and non-negative");
    const definition = this.definitions.get(name);
    if (definition?.type !== "counter") throw new TypeError(`Metric ${name} is not a registered counter`);
    this.add(name, amount, labels);
  }

  gauge(name: string, help: string, value: number, labels: MetricLabels = {}): void {
    this.register(name, help, "gauge");
    if (!Number.isFinite(value)) throw new TypeError("Gauge values must be finite");
    this.sample(name, labels).value = value;
  }

  render(): string {
    return (
      [...this.definitions.values()]
        .sort((left, right) => left.name.localeCompare(right.name))
        .flatMap((definition) => {
          const lines = [
            `# HELP ${definition.name} ${definition.help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n")}`,
            `# TYPE ${definition.name} ${definition.type}`,
          ];
          const samples = this.samples.get(definition.name);
          if (samples)
            for (const sample of [...samples.values()].sort((left, right) =>
              labelsKey(left.labels).localeCompare(labelsKey(right.labels)),
            ))
              lines.push(`${definition.name}${renderLabels(sample.labels)} ${sample.value}`);
          return lines;
        })
        .join("\n") + (this.definitions.size === 0 ? "" : "\n")
    );
  }

  private register(name: string, help: string, type: MetricType): void {
    assertMetricName(name);
    if (help.length === 0) throw new TypeError("Prometheus metric help must not be empty");
    const existing = this.definitions.get(name);
    if (existing && (existing.help !== help || existing.type !== type))
      throw new TypeError(`Metric ${name} was registered with a different definition`);
    if (!existing) this.definitions.set(name, { name, help, type });
  }

  private add(name: string, amount: number, labels: MetricLabels): void {
    const sample = this.sample(name, labels);
    sample.value += amount;
  }

  private sample(name: string, labels: MetricLabels): Sample {
    const samples = this.samples.get(name) ?? new Map<string, Sample>();
    this.samples.set(name, samples);
    const key = labelsKey(labels);
    const existing = samples.get(key);
    if (existing) return existing;
    const sample = { labels: { ...labels }, value: 0 };
    samples.set(key, sample);
    return sample;
  }
}

/** Runtime paths that persist the dashboard current head after an authenticated PR read. */
export type DashboardHeadCaller =
  | "completed_discovery"
  | "ci_refresh"
  | "ci_refresh_batch"
  | "waiting_mergeability"
  | "review_request"
  | "open_discovery"
  | "review_snapshot"
  | "resolve_pull_request";
/** Optional dashboard current-head writes that give up instead of waiting for a busy SQLite writer. */
export type DashboardHeadPhase = "capture" | "invalidate" | "commit" | "revoke";

/**
 * Fixed-name control-plane measurements. Labels deliberately describe only
 * bounded operational dimensions; repository IDs, PR numbers, SHA values,
 * delivery IDs, and SDK identities must remain in the durable audit log.
 */
export class ControlPlaneMetrics {
  constructor(private readonly registry: PrometheusMetrics) {}

  preset(preset: string): void {
    this.registry.counter("parang_preset_runs_total", "Controller runs by configured preset", { preset });
  }
  queue(depth: number): void {
    this.registry.gauge("parang_queue_depth", "Durable review queue depth", depth);
  }
  ingress(outcome: "accepted" | "live" | "duplicate" | "stale" | "closed" | "publication_unresolved" | "paused"): void {
    this.registry.counter("parang_ingress_total", "Review ingress outcomes", { outcome });
  }
  finalObservation(status: "pending" | "passed" | "failed" | "cancelled"): void {
    this.registry.counter("parang_final_observations_total", "Final exact-head observations", { status });
  }
  api(
    operation:
      | "refresh_ci"
      | "publish"
      | "discover_open"
      | "discover_completed"
      | "refresh_ci_batch"
      | "pr_check_observation",
    outcome: "success" | "failure" | "rate_limited",
  ): void {
    // Logical operations may include pagination and optional REST diagnostics;
    // this counter is not a count of transport-level HTTP requests.
    this.registry.counter("parang_api_requests_total", "External API logical operations", { operation, outcome });
  }
  reviewRequestAuthority(
    outcome:
      | "no_current_head_review"
      | "assigned_without_request_event"
      | "current_head_review_dismissed"
      | "current_head_review_unmatched"
      | "viewer_not_assigned"
      | "current_head_review_effective"
      | "invalid_timestamp"
      | "epoch_mismatch"
      | "auto_self_eligible"
      | "auto_self_identity_unverified"
      | "auto_self_completed",
  ): void {
    this.registry.counter("parang_review_request_authority_total", "Exact-head review request authority outcomes", {
      outcome,
    });
  }
  githubRateLimit(kind: "graphql_primary" | "rest_primary" | "secondary"): void {
    this.registry.counter("parang_github_rate_limits_total", "GitHub rate-limit responses", { kind });
  }
  githubBlockedSeconds(value: number): void {
    this.registry.gauge(
      "parang_github_rate_limit_blocked_seconds",
      "Seconds remaining in the GitHub rate-limit gate",
      value,
    );
  }
  webhookEvent(
    event: "pull_request" | "pull_request_review" | "check_run" | "check_suite",
    outcome: "accepted" | "ignored" | "duplicate" | "failure",
  ): void {
    this.registry.counter("parang_webhook_events_total", "GitHub webhook event outcomes", { event, outcome });
  }
  reconcile(kind: "startup" | "poll", outcome: "success" | "failure"): void {
    this.registry.counter("parang_reconciliations_total", "Recovery reconciliations", { kind, outcome });
  }
  cleanup(outcome: "success" | "failure"): void {
    this.registry.counter("parang_cleanup_total", "Cleanup runs", { outcome });
  }
  worktreeReclaim(outcome: "removed" | "active" | "ambiguous" | "refused" | "failed"): void {
    this.registry.counter("parang_worktree_reclaims_total", "Controller worktree reclaim decisions", { outcome });
  }
  /** One contended optional write; a single read may contend in several phases. */
  dashboardHeadContention(caller: DashboardHeadCaller, phase: DashboardHeadPhase): void {
    this.registry.counter(
      "parang_dashboard_head_contention_total",
      "Dashboard current-head write attempts that encountered SQLite writer contention",
      { caller, phase },
    );
  }
  dashboardHeadRecovered(caller: DashboardHeadCaller): void {
    this.registry.counter(
      "parang_dashboard_head_recovered_total",
      "Dashboard current-head confirmations recovered on the same read after writer contention",
      { caller },
    );
  }
  /** One authenticated PR read whose dashboard current-head persistence was lost to writer contention. */
  dashboardHeadSkipped(caller: DashboardHeadCaller): void {
    this.registry.counter(
      "parang_dashboard_head_skipped_total",
      "Authenticated PR reads whose dashboard current-head persistence was skipped under writer contention",
      { caller },
    );
  }
}
