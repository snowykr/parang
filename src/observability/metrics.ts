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

/**
 * Fixed-name control-plane measurements. Labels deliberately describe only
 * bounded operational dimensions; repository IDs, PR numbers, SHA values,
 * delivery IDs, and SDK identities must remain in the durable audit log.
 */
export class ControlPlaneMetrics {
  constructor(private readonly registry: PrometheusMetrics) {}

  qualityRun(
    status: "SEALED_NO_POST" | "FAILED" | "CANCELLED" | "INCOMPLETE",
    durationMs: number,
    repairs: number,
    usage: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null },
  ): void {
    this.registry.counter("parang_quality_runs_total", "Native quality analysis terminal outcomes", { status });
    this.registry.gauge(
      "parang_quality_last_duration_seconds",
      "Latest quality analysis duration",
      Math.max(0, durationMs) / 1000,
    );
    this.registry.gauge("parang_quality_last_format_repairs", "Latest quality analysis formatting permits", repairs);
    for (const field of ["inputTokens", "outputTokens", "costUsd"] as const) {
      const value = usage[field];
      this.registry.gauge(
        "parang_quality_usage_known",
        "Whether latest quality usage is measured",
        value === null ? 0 : 1,
        { field },
      );
      this.registry.gauge(
        "parang_quality_last_usage",
        "Latest native quality usage; -1 means unmeasured",
        value ?? -1,
        { field },
      );
    }
  }

  preset(preset: string): void {
    this.registry.counter("parang_preset_runs_total", "Controller runs by configured preset", { preset });
  }
  queue(depth: number): void {
    this.registry.gauge("parang_queue_depth", "Durable review queue depth", depth);
  }
  ingress(outcome: "accepted" | "duplicate" | "stale"): void {
    this.registry.counter("parang_ingress_total", "Review ingress outcomes", { outcome });
  }
  session(state: "admitted" | "cancelled" | "completed" | "reaped"): void {
    this.registry.counter("parang_controller_sessions_total", "Controller session lifecycle events", { state });
  }
  allocation(state: "allocated" | "running" | "succeeded" | "failed" | "cancelled" | "reaped"): void {
    this.registry.counter("parang_lane_allocations_total", "Lane allocation lifecycle events", { state });
  }
  retry(): void {
    this.registry.counter("parang_lane_retries_total", "Lane retry attempts");
  }
  broker(outcome: "model_success" | "model_failure" | "fact_success" | "fact_failure"): void {
    this.registry.counter("parang_broker_events_total", "Broker protocol events", { outcome });
  }
  sandbox(outcome: "started" | "exited" | "cancelled" | "fault"): void {
    this.registry.counter("parang_sandbox_events_total", "Sandbox lifecycle events", { outcome });
  }
  synthesis(outcome: "succeeded" | "failed"): void {
    this.registry.counter("parang_synthesis_total", "Synthesis outcomes", { outcome });
  }
  adjudication(
    outcome:
      | "validated"
      | "preserved"
      | "demoted"
      | "rejected"
      | "deduplicated"
      | "owner_confirmation"
      | "malformed"
      | "legacy_fence",
  ): void {
    this.registry.counter("parang_adjudications_total", "Host semantic adjudication outcomes", { outcome });
  }
  adjudicationDuration(seconds: number): void {
    this.registry.gauge(
      "parang_adjudication_last_duration_seconds",
      "Duration of the latest host semantic adjudication",
      Math.max(0, seconds),
    );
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
      | "rollup_batch"
      | "rest_check_runs"
      | "graphql_check_rollup",
    outcome: "success" | "failure" | "rate_limited",
  ): void {
    this.registry.counter("parang_api_requests_total", "External API operations", { operation, outcome });
  }
  completion(outcome: string, phase: string): void {
    const boundedOutcome = outcome.replace(/[^a-z0-9_]/gi, "_").slice(0, 48) || "unknown";
    const boundedPhase = phase.replace(/[^a-z0-9_]/gi, "_").slice(0, 24) || "unknown";
    this.registry.counter("parang_review_completions_total", "Durable review execution dispositions", {
      outcome: boundedOutcome,
      phase: boundedPhase,
    });
  }
  publicationReconciliation(outcome: "confirmed" | "absent" | "ambiguous" | "duplicate" | "deferred"): void {
    this.registry.counter("parang_publication_reconciliation_total", "Formal publication reconciliation outcomes", {
      outcome,
    });
  }
  reviewRequestAuthority(
    outcome:
      | "no_current_head_review"
      | "assigned_without_request_event"
      | "current_head_review_dismissed"
      | "requested_after_current_head_review"
      | "viewer_not_assigned"
      | "current_head_review_effective"
      | "invalid_timestamp"
      | "epoch_mismatch",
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
  webhookLifecycle(
    state: "enabling" | "enabled" | "disabling" | "disabled" | "cleanup_pending" | "enable_retry",
    outcome: "success" | "failure" | "pending",
  ): void {
    this.registry.counter("parang_webhook_lifecycle_total", "Per-repository webhook lifecycle convergence", {
      state,
      outcome,
    });
  }
  reconcile(kind: "startup" | "poll", outcome: "success" | "failure"): void {
    this.registry.counter("parang_reconciliations_total", "Recovery reconciliations", { kind, outcome });
  }
  nativeCustodyBarrier(outcome: "ready" | "safe_mode"): void {
    this.registry.counter("parang_native_custody_barriers_total", "Native startup custody barrier outcomes", {
      outcome,
    });
  }
  nativeClaims(enabled: boolean): void {
    this.registry.gauge(
      "parang_native_claims_enabled",
      "Whether native review claims are enabled after custody verification",
      enabled ? 1 : 0,
    );
  }
  nativeRepair(outcome: "launched" | "owner_confirmation" | "claim_lost"): void {
    this.registry.counter("parang_native_tree_repairs_total", "Native tree repair dispatcher outcomes", { outcome });
  }
  cleanup(outcome: "success" | "failure"): void {
    this.registry.counter("parang_cleanup_total", "Cleanup runs", { outcome });
  }
  worktreeReclaim(outcome: "removed" | "active" | "ambiguous" | "refused" | "failed"): void {
    this.registry.counter("parang_worktree_reclaims_total", "Controller worktree reclaim decisions", { outcome });
  }
}
