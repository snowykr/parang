import { expect, test } from "bun:test";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";

test("quality measurements retain unknown usage without private identifiers", () => {
  const registry = new PrometheusMetrics();
  const metrics = new ControlPlaneMetrics(registry);
  metrics.qualityRun("SEALED_NO_POST", 4500, 1, { inputTokens: 100, outputTokens: 40, costUsd: 0.2 });
  expect(registry.render()).toContain('parang_quality_last_usage{field="inputTokens"} 100');
  metrics.qualityRun("INCOMPLETE", 6000, 2, { inputTokens: null, outputTokens: 50, costUsd: null });
  const rendered = registry.render();
  expect(rendered).toContain('parang_quality_usage_known{field="inputTokens"} 0');
  expect(rendered).toContain('parang_quality_last_usage{field="inputTokens"} -1');
  expect(rendered).toContain('parang_quality_usage_known{field="outputTokens"} 1');
  expect(rendered).toContain('parang_quality_last_usage{field="outputTokens"} 50');
  expect(rendered).toContain('parang_quality_runs_total{status="INCOMPLETE"} 1');
  expect(rendered).toContain("parang_quality_last_format_repairs 2");
  expect(rendered).not.toMatch(/(?:jobId|claimToken|candidateId|repositoryId|sessionId|bodyDigest)/);
});
