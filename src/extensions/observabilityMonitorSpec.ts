import type { MonitorSpec } from "jive-resource-provider-observability";
import { CICD_DASHBOARD_NAMESPACE } from "./observabilityDashboardSpec";

export const CONVEX_SCRAPE_FAILING_MONITOR_KEY = "convex-scrape-failing";
export const CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY = "cicd-default-branch-failures";

export interface ManagedMonitorSpec {
  readonly key: string;
  readonly spec: MonitorSpec;
}

/**
 * Monitor alerting when any Convex deployment or connection fails to report usage during the
 * 5-minute `convexTelemetry:collectAndEmit` scrape (`jive.convex.scrape.deployments_total{status="error"} > 0`).
 */
export function convexScrapeFailingMonitorSpec(namespace: string): MonitorSpec {
  return {
    namespace,
    name: "Convex Usage Scrape Failing",
    query: {
      kind: "metric",
      metric: "jive.convex.scrape.deployments_total",
      aggregation: "max",
      filter: { status: "error" },
    },
    message:
      "One or more Convex deployments or connections failed to report usage during the telemetry scrape. Check backendHostConvex connections and Convex Management API health.",
    threshold: 0,
    operator: "gt",
    windowSeconds: 900,
    severity: "critical",
    enabled: true,
  };
}

/**
 * Monitor alerting when any CI/CD step fails on a default branch
 * (`ci.step.runs{ref_category="default_branch", outcome="failure"} > 0`).
 */
export function cicdDefaultBranchFailuresMonitorSpec(): MonitorSpec {
  return {
    namespace: CICD_DASHBOARD_NAMESPACE,
    name: "CI/CD Default-Branch Step Failures",
    query: {
      kind: "metric",
      metric: "ci.step.runs",
      aggregation: "sum",
      filter: { ref_category: "default_branch", outcome: "failure" },
    },
    message: "One or more CI/CD steps failed on a default branch. Inspect the failing GitHub Actions run and the CI/CD Pipeline Metrics dashboard.",
    threshold: 0,
    operator: "gt",
    windowSeconds: 900,
    severity: "warning",
    enabled: true,
  };
}

/** Ordered list of all Maple monitors reconciled from code by `convexTelemetry:syncMonitors`. */
export function managedObservabilityMonitors(organization: string): ReadonlyArray<ManagedMonitorSpec> {
  return [
    {
      key: CONVEX_SCRAPE_FAILING_MONITOR_KEY,
      spec: convexScrapeFailingMonitorSpec(organization),
    },
    {
      key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
      spec: cicdDefaultBranchFailuresMonitorSpec(),
    },
  ];
}

/** Deterministic SHA-256 hex digest of a `MonitorSpec` used to skip no-op Maple monitor updates. */
export async function hashMonitorSpec(spec: MonitorSpec): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(spec));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
