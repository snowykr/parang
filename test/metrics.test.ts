import { expect, test } from "bun:test";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";

test("dashboard head contention is a bounded caller x phase counter", () => {
  const registry = new PrometheusMetrics();
  const metrics = new ControlPlaneMetrics(registry);
  metrics.dashboardHeadContention("completed_discovery", "capture");
  metrics.dashboardHeadContention("completed_discovery", "capture");
  metrics.dashboardHeadContention("completed_discovery", "invalidate");
  metrics.dashboardHeadContention("completed_discovery", "commit");
  metrics.dashboardHeadContention("completed_discovery", "revoke");
  metrics.dashboardHeadContention("ci_refresh", "commit");
  const rendered = registry.render();
  expect(rendered).toContain("# TYPE parang_dashboard_head_contention_total counter");
  expect(rendered.split("\n").filter((line) => line.startsWith("parang_dashboard_head_contention_total{"))).toEqual([
    'parang_dashboard_head_contention_total{caller="ci_refresh",phase="commit"} 1',
    'parang_dashboard_head_contention_total{caller="completed_discovery",phase="capture"} 2',
    'parang_dashboard_head_contention_total{caller="completed_discovery",phase="commit"} 1',
    'parang_dashboard_head_contention_total{caller="completed_discovery",phase="invalidate"} 1',
    'parang_dashboard_head_contention_total{caller="completed_discovery",phase="revoke"} 1',
  ]);
});

test("dashboard head skips are counted per read and caller, separately from contention events", () => {
  const registry = new PrometheusMetrics();
  const metrics = new ControlPlaneMetrics(registry);
  metrics.dashboardHeadSkipped("completed_discovery");
  metrics.dashboardHeadSkipped("completed_discovery");
  metrics.dashboardHeadSkipped("ci_refresh");
  const rendered = registry.render();
  expect(rendered).toContain("# TYPE parang_dashboard_head_skipped_total counter");
  expect(rendered.split("\n").filter((line) => line.startsWith("parang_dashboard_head_skipped_total{"))).toEqual([
    'parang_dashboard_head_skipped_total{caller="ci_refresh"} 1',
    'parang_dashboard_head_skipped_total{caller="completed_discovery"} 2',
  ]);
  expect(rendered).not.toContain("parang_dashboard_head_contention_total");
});
