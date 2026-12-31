import { beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { actionGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { Array as Arr, Option, Schema } from "effect";
import { ADMIN_TEAM } from "jive-abstract-organization/app/index.js";
import {
  dashboardChanges,
  dashboardSpec,
  metricBatchItem,
  monitorChanges,
  monitorSpec,
  type DashboardResource,
  type MetricBatchItem,
  type MonitorResource,
} from "jive-resource-provider-observability";
import * as connectors from "../dist/convex/connectors";
import * as convexTelemetry from "../dist/convex/convexTelemetry";
import {
  buildScrapeHealthMetrics,
  computeDeploymentMetricBatch,
  computeIntervalDelta,
  metricsRecordOf,
  normalizeConvexMetric,
  utcMonthStart,
} from "../dist/convex/convexTelemetryModel";
import crons from "../dist/convex/crons";
import {
  CICD_DASHBOARD_NAMESPACE,
  CICD_PIPELINE_DASHBOARD_KEY,
  CICD_PIPELINE_DASHBOARD_TAG,
  cicdDashboardVariables,
  cicdPipelineDashboardSpec,
  hashDashboardSpec,
  JIVE_OBSERVABILITY_DASHBOARD_KEY,
  JIVE_OBSERVABILITY_DASHBOARD_TAG,
  jiveObservabilityDashboardSpec,
  managedObservabilityDashboards,
} from "../dist/convex/observabilityDashboardSpec";
import {
  CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
  cicdDefaultBranchFailuresMonitorSpec,
  CONVEX_SCRAPE_FAILING_MONITOR_KEY,
  convexScrapeFailingMonitorSpec,
  hashMonitorSpec,
  managedObservabilityMonitors,
} from "../dist/convex/observabilityMonitorSpec";
import schema from "../dist/convex/schema";
import * as workflows from "../dist/convex/workflows";
import { observabilityDashboards, observabilityMonitors, organizationDefinition } from "../src/index";

const collectAndEmit = makeFunctionReference<
  "action",
  Record<string, never>,
  | { readonly status: "emitted"; readonly deploymentsMeasured: number; readonly deploymentsUnavailable: number; readonly samplesAccepted: number }
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "failedOpen"; readonly reason: string }
>("convexTelemetry:collectAndEmit");

const syncDashboard = makeFunctionReference<
  "action",
  Record<string, never> | { readonly key: string },
  | {
      readonly status: "synced";
      readonly action: "created" | "updated" | "unchanged";
      readonly dashboardId: string;
      readonly immutableId: string;
      readonly version: number;
      readonly url: unknown;
    }
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "failedOpen"; readonly reason: string }
>("convexTelemetry:syncDashboard");

const syncDashboards = makeFunctionReference<
  "action",
  Record<string, never>,
  | {
      readonly status: "reconciled";
      readonly dashboards: ReadonlyArray<
        | {
            readonly key: string;
            readonly namespace: string;
            readonly status: "synced";
            readonly action: "created" | "updated" | "unchanged";
            readonly dashboardId: string;
            readonly immutableId: string;
            readonly version: number;
            readonly url: unknown;
          }
        | {
            readonly key: string;
            readonly namespace: string;
            readonly status: "failedOpen";
            readonly reason: string;
          }
      >;
    }
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "failedOpen"; readonly reason: string }
>("convexTelemetry:syncDashboards");

const syncMonitors = makeFunctionReference<
  "action",
  Record<string, never>,
  | {
      readonly status: "reconciled";
      readonly monitors: ReadonlyArray<
        | {
            readonly key: string;
            readonly namespace: string;
            readonly status: "synced";
            readonly action: "created" | "updated" | "unchanged";
            readonly monitorId: string;
            readonly immutableId: string;
            readonly url: unknown;
          }
        | {
            readonly key: string;
            readonly namespace: string;
            readonly status: "failedOpen";
            readonly reason: string;
          }
      >;
    }
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "failedOpen"; readonly reason: string }
>("convexTelemetry:syncMonitors");

describe("convexTelemetryModel (pure metric mapping & delta calculation)", () => {
  test("maps all required Convex usage metrics and fallback camelCase keys to canonical stems and units", () => {
    expect(normalizeConvexMetric("databaseIoGb", "GB")).toEqual({ stem: "jive.convex.database_io_gb", unit: "GB" });
    expect(normalizeConvexMetric("functionCalls", "calls")).toEqual({ stem: "jive.convex.function_calls", unit: "calls" });
    expect(normalizeConvexMetric("dataEgressGb", "GB")).toEqual({ stem: "jive.convex.data_egress_gb", unit: "GB" });
    expect(normalizeConvexMetric("queryMutationComputeGbHours", "GB-h")).toEqual({
      stem: "jive.convex.query_mutation_compute_gb_hours",
      unit: "GB-h",
    });
    expect(normalizeConvexMetric("actionComputeConvexGbHours", "GB-h")).toEqual({
      stem: "jive.convex.action_compute_convex_gb_hours",
      unit: "GB-h",
    });
    expect(normalizeConvexMetric("actionComputeCpuGbHours", "GB-h")).toEqual({
      stem: "jive.convex.action_compute_cpu_gb_hours",
      unit: "GB-h",
    });
    expect(normalizeConvexMetric("actionComputeNodeJsGbHours", "GB-h")).toEqual({
      stem: "jive.convex.action_compute_node_js_gb_hours",
      unit: "GB-h",
    });
    expect(normalizeConvexMetric("searchQueryGb", "GB")).toEqual({ stem: "jive.convex.search_query_gb", unit: "GB" });
    expect(normalizeConvexMetric("futureVectorReads", "reads")).toEqual({ stem: "jive.convex.future_vector_reads", unit: "reads" });
  });

  test("emits monthly_total only on first snapshot (no bootstrap spike) with all required deployment attributes", () => {
    const t0 = Date.UTC(2026, 11, 28, 12, 0, 0);
    const batch = computeDeploymentMetricBatch({
      sampledAt: t0,
      deployment: "fiery-rat-314",
      project: "jive-sh",
      organization: "jive-sh",
      environment: "prod",
      seedStatus: "complete",
      metrics: [
        { metric: "databaseIoGb", unit: "GB", currentMonth: 196.4 },
        { metric: "functionCalls", unit: "calls", currentMonth: 10_000_000 },
      ],
      maybePrevious: Option.none(),
    });
    expect(batch.map(({ name }) => name)).toEqual(["jive.convex.database_io_gb.monthly_total", "jive.convex.function_calls.monthly_total"]);
    expect(Option.getOrThrow(Arr.head(batch))).toEqual({
      name: "jive.convex.database_io_gb.monthly_total",
      unit: "GB",
      samples: [
        {
          timestamp: t0,
          value: 196.4,
          kind: "gauge",
          attributes: {
            deployment: "fiery-rat-314",
            project: "jive-sh",
            organization: "jive-sh",
            environment: "prod",
            seed_status: "complete",
          },
        },
      ],
    });
  });

  test("emits monthly_total, interval_delta, and hourly rate_per_hour on subsequent same-month snapshots", () => {
    const t0 = Date.UTC(2026, 11, 28, 12, 0, 0);
    const t1 = t0 + 15 * 60 * 1000; // 0.25 hours later
    const batch = computeDeploymentMetricBatch({
      sampledAt: t1,
      deployment: "fiery-rat-314",
      project: "jive-sh",
      organization: "jive-sh",
      environment: "prod",
      seedStatus: "complete",
      metrics: [{ metric: "databaseIoGb", unit: "GB", currentMonth: 197.4 }],
      maybePrevious: Option.some({
        month: utcMonthStart(t0),
        sampledAt: t0,
        metrics: { databaseIoGb: 196.4 },
      }),
    });
    expect(batch).toEqual([
      {
        name: "jive.convex.database_io_gb.monthly_total",
        unit: "GB",
        samples: [
          {
            timestamp: t1,
            value: 197.4,
            kind: "gauge",
            attributes: { deployment: "fiery-rat-314", project: "jive-sh", organization: "jive-sh", environment: "prod", seed_status: "complete" },
          },
        ],
      },
      {
        name: "jive.convex.database_io_gb.interval_delta",
        unit: "GB",
        samples: [
          {
            timestamp: t1,
            value: 1,
            kind: "counter",
            attributes: { deployment: "fiery-rat-314", project: "jive-sh", organization: "jive-sh", environment: "prod", seed_status: "complete" },
          },
        ],
      },
      {
        name: "jive.convex.database_io_gb.rate_per_hour",
        unit: "GB/h",
        samples: [
          {
            timestamp: t1,
            value: 4,
            kind: "gauge",
            attributes: { deployment: "fiery-rat-314", project: "jive-sh", organization: "jive-sh", environment: "prod", seed_status: "complete" },
          },
        ],
      },
    ]);
  });

  test("clamps downward same-month revisions to 0, handles UTC month rollover, and skips stale timestamps", () => {
    const dec = Date.UTC(2026, 11, 31, 23, 55, 0);
    const jan = Date.UTC(2027, 0, 1, 0, 5, 0);
    const maybePrevious = Option.some({ month: utcMonthStart(dec), sampledAt: dec, metrics: { databaseIoGb: 50 } });

    // Downward revision within same month clamps to 0.
    expect(
      computeIntervalDelta({
        metric: "databaseIoGb",
        currentValue: 48,
        currentMonthStart: utcMonthStart(dec),
        sampledAt: dec + 60_000,
        maybePrevious,
      }),
    ).toEqual(Option.some({ delta: 0, elapsedMs: 60_000 }));

    // UTC month rollover treats new month's reading as delta from 0.
    expect(
      computeIntervalDelta({
        metric: "databaseIoGb",
        currentValue: 1.5,
        currentMonthStart: utcMonthStart(jan),
        sampledAt: jan,
        maybePrevious,
      }),
    ).toEqual(Option.some({ delta: 1.5, elapsedMs: 10 * 60_000 }));

    // Out-of-order / duplicate timestamp returns None.
    expect(
      computeIntervalDelta({
        metric: "databaseIoGb",
        currentValue: 55,
        currentMonthStart: utcMonthStart(dec),
        sampledAt: dec,
        maybePrevious,
      }),
    ).toEqual(Option.none());
  });

  test("builds scrape health metrics and metrics record cleanly", () => {
    expect(metricsRecordOf([{ metric: "databaseIoGb", unit: "GB", currentMonth: 12.5 }])).toEqual({ databaseIoGb: 12.5 });
    expect(buildScrapeHealthMetrics({ sampledAt: 1000, organization: "jive-sh", okCount: 3, errorCount: 1 })).toEqual([
      {
        name: "jive.convex.scrape.deployments_total",
        unit: "1",
        samples: [
          { timestamp: 1000, value: 3, kind: "gauge", attributes: { organization: "jive-sh", status: "ok" } },
          { timestamp: 1000, value: 1, kind: "gauge", attributes: { organization: "jive-sh", status: "error" } },
        ],
      },
    ]);
  });

  test("declares observabilityDashboards in src/index.ts with admin read+write and operators read grants", () => {
    expect(observabilityDashboards.id).toBe("*");
    const maybeAdminDashboardGrant = Option.flatMap(organizationDefinition.findTeam(ADMIN_TEAM), (team) =>
      Arr.findFirst(team.resourceGrants, (grant) => grant.provider === "observability" && grant.resourceType === "dashboard"),
    );
    expect(Option.map(maybeAdminDashboardGrant, ({ instance, permissions }) => ({ instance, permissions }))).toEqual(
      Option.some({ instance: "*", permissions: ["read", "write"] }),
    );
    const maybeOperatorsDashboardGrant = Option.flatMap(organizationDefinition.findTeam("operators"), (team) =>
      Arr.findFirst(team.resourceGrants, (grant) => grant.provider === "observability" && grant.resourceType === "dashboard"),
    );
    expect(Option.map(maybeOperatorsDashboardGrant, ({ instance, permissions }) => ({ instance, permissions }))).toEqual(
      Option.some({ instance: "*", permissions: ["read"] }),
    );
    const maybeEngineeringDashboardGrant = Option.flatMap(organizationDefinition.findTeam("engineering"), (team) =>
      Arr.findFirst(team.resourceGrants, (grant) => grant.provider === "observability" && grant.resourceType === "dashboard"),
    );
    expect(Option.isNone(maybeEngineeringDashboardGrant)).toBe(true);
  });

  test("declares observabilityMonitors in src/index.ts with admin read+write, operators read, and hourly cron", () => {
    expect(observabilityMonitors.id).toBe("*");
    const maybeAdminMonitorGrant = Option.flatMap(organizationDefinition.findTeam(ADMIN_TEAM), (team) =>
      Arr.findFirst(team.resourceGrants, (grant) => grant.provider === "observability" && grant.resourceType === "monitor"),
    );
    expect(Option.map(maybeAdminMonitorGrant, ({ instance, permissions }) => ({ instance, permissions }))).toEqual(
      Option.some({ instance: "*", permissions: ["read", "write"] }),
    );
    const maybeOperatorsMonitorGrant = Option.flatMap(organizationDefinition.findTeam("operators"), (team) =>
      Arr.findFirst(team.resourceGrants, (grant) => grant.provider === "observability" && grant.resourceType === "monitor"),
    );
    expect(Option.map(maybeOperatorsMonitorGrant, ({ instance, permissions }) => ({ instance, permissions }))).toEqual(
      Option.some({ instance: "*", permissions: ["read"] }),
    );
    const maybeEngineeringMonitorGrant = Option.flatMap(organizationDefinition.findTeam("engineering"), (team) =>
      Arr.findFirst(team.resourceGrants, (grant) => grant.provider === "observability" && grant.resourceType === "monitor"),
    );
    expect(Option.isNone(maybeEngineeringMonitorGrant)).toBe(true);
    expect(Object.keys(crons.crons)).toContain("reconcile maple observability monitors");
  });

  test("defines valid declarative Maple monitor specs for Convex scrape health and CI/CD default-branch failures", async () => {
    const managed = managedObservabilityMonitors("jive-sh");
    expect(managed.map(({ key, spec }) => ({ key, namespace: spec.namespace, name: spec.name }))).toEqual([
      { key: CONVEX_SCRAPE_FAILING_MONITOR_KEY, namespace: "jive-sh", name: "Convex Usage Scrape Failing" },
      { key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY, namespace: "cicd", name: "CI/CD Default-Branch Step Failures" },
    ]);

    const scrapeSpec = convexScrapeFailingMonitorSpec("jive-sh");
    expect(scrapeSpec.query).toEqual({
      kind: "metric",
      metric: "jive.convex.scrape.deployments_total",
      aggregation: "max",
      filter: { status: "error" },
    });
    expect(scrapeSpec.operator).toBe("gt");
    expect(scrapeSpec.threshold).toBe(0);
    expect(scrapeSpec.windowSeconds % 60).toBe(0);
    expect(scrapeSpec.windowSeconds).toBeGreaterThanOrEqual(60);
    expect(scrapeSpec.windowSeconds).toBeLessThanOrEqual(86400);
    expect(Option.fromUndefinedOr(scrapeSpec.severity)).toEqual(Option.some("critical"));
    expect(Option.fromUndefinedOr(scrapeSpec.enabled)).toEqual(Option.some(true));

    const cicdSpec = cicdDefaultBranchFailuresMonitorSpec();
    expect(cicdSpec.query).toEqual({
      kind: "metric",
      metric: "ci.step.runs",
      aggregation: "sum",
      filter: { ref_category: "default_branch", outcome: "failure" },
    });
    expect(cicdSpec.operator).toBe("gt");
    expect(cicdSpec.threshold).toBe(0);
    expect(cicdSpec.windowSeconds % 60).toBe(0);
    expect(cicdSpec.windowSeconds).toBeGreaterThanOrEqual(60);
    expect(cicdSpec.windowSeconds).toBeLessThanOrEqual(86400);
    expect(Option.fromUndefinedOr(cicdSpec.severity)).toEqual(Option.some("warning"));
    expect(Option.fromUndefinedOr(cicdSpec.enabled)).toEqual(Option.some(true));

    const hashA = await hashMonitorSpec(scrapeSpec);
    const hashB = await hashMonitorSpec(convexScrapeFailingMonitorSpec("jive-sh"));
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
  });

  test("CI/CD and Jive Observability specs share single-source-of-truth PromQL queries verified for Maple", async () => {
    const cicdSpec = cicdPipelineDashboardSpec();
    const overviewSpec = jiveObservabilityDashboardSpec("jive-sh");

    expect(cicdSpec.namespace).toBe(CICD_DASHBOARD_NAMESPACE);
    expect(cicdSpec.name).toBe("CI/CD Pipeline Metrics by Step");
    expect(Option.getOrElse(Option.fromUndefinedOr(cicdSpec.tags), () => [])).toContain(CICD_PIPELINE_DASHBOARD_TAG);
    expect(Option.map(Option.fromUndefinedOr(cicdSpec.variables), (variables) => variables.map((variable) => variable.name))).toEqual(
      Option.some(["repository", "abstraction", "step", "job", "outcome", "ref_category"]),
    );
    expect(cicdSpec.widgets).toHaveLength(11);

    expect(overviewSpec.namespace).toBe("jive-sh");
    expect(Option.getOrElse(Option.fromUndefinedOr(overviewSpec.tags), () => [])).toContain(JIVE_OBSERVABILITY_DASHBOARD_TAG);
    expect(Option.map(Option.fromUndefinedOr(overviewSpec.sections), (sections) => sections.map((section) => section.id))).toEqual(
      Option.some(["sec-convex", "sec-ci", "sec-workflow"]),
    );
    expect(Option.map(Option.fromUndefinedOr(overviewSpec.variables), (variables) => variables.map((variable) => variable.name))).toEqual(
      Option.some(["deployment", "project", "repository", "abstraction", "step", "job", "outcome", "ref_category", "workflow", "step_id"]),
    );
    // All 8 Convex widgets remain intact.
    expect(overviewSpec.widgets.filter((widget) => Option.contains(Option.fromUndefinedOr(widget.sectionId), "sec-convex"))).toHaveLength(8);

    // CI/CD widgets on both dashboards come from one single source of truth (identical IDs, panelTypes, units, and PromQL).
    const overviewCiWidgets = overviewSpec.widgets.filter((widget) => Option.contains(Option.fromUndefinedOr(widget.sectionId), "sec-ci"));
    const widgetShape = (widget: (typeof cicdSpec.widgets)[number]) => ({
      id: widget.id,
      title: widget.title,
      panelType: widget.panelType,
      maybeUnit: Option.fromUndefinedOr(widget.unit),
      query: widget.query,
    });
    expect(overviewCiWidgets.map(widgetShape)).toEqual(cicdSpec.widgets.map(widgetShape));

    const declaredCicdVars = new Set(cicdDashboardVariables().map((variable) => variable.name));
    const allowedUnits = new Set(["duration_ms", "number", "percent_100"]);
    for (const variable of cicdDashboardVariables()) {
      expect(variable.type).toBe("promql");
      if (variable.type === "promql") {
        expect(Option.getOrElse(Option.fromUndefinedOr(variable.match), () => "")).toContain('service_name="cicd"');
        expect(Option.getOrElse(Option.fromUndefinedOr(variable.match), () => "")).not.toContain('job=~"cicd');
      }
    }

    const p95Ids = new Set(["ci-p95-duration-by-hook", "ci-p95-duration-by-substep", "ci-p95-duration-by-repo"]);
    const substepIds = new Set(["ci-p95-duration-by-substep", "ci-avg-duration-by-substep"]);
    const allStepIds = new Set(["ci-failure-rate-by-step"]);
    for (const widget of cicdSpec.widgets) {
      expect(widget.query.kind).toBe("promql");
      expect(allowedUnits.has(Option.getOrElse(Option.fromUndefinedOr(widget.unit), () => ""))).toBe(true);
      expect(widget.id).not.toContain("total-time");
      if (widget.query.kind === "promql") {
        const expr = widget.query.query;
        expect(expr).toContain('service_name="cicd"');
        expect(expr).not.toContain('job=~"cicd');
        expect(expr).not.toContain("ci_job_duration");
        // Every hbar PromQL panel must carry explicit displayType: "hbar" so Maple emits one per-series row (lastValue) instead of summing time buckets.
        if (widget.panelType === "hbar") {
          expect(Option.fromUndefinedOr(widget.query.displayType)).toEqual(Option.some("hbar"));
          expect(expr).toContain("[$__range]");
        }
        // Per-run p95 panels use histogram_quantile(0.95, ...) over sum_over_time(ci_step_duration_bucket[...]); avg/failure panels use ratios.
        if (p95Ids.has(widget.id)) {
          expect(expr).toContain("histogram_quantile(0.95,");
          expect(expr).toContain("ci_step_duration_bucket");
        } else {
          expect(expr).not.toContain("histogram_quantile");
        }
        // Parent hooks (step!~".*:.*") and sub-steps (step=~".*:.*") are separated so parent hooks and sub-steps are never double-counted.
        if (substepIds.has(widget.id)) {
          expect(expr).toContain('step=~".*:.*"');
          expect(expr).not.toContain('step!~".*:.*"');
        } else if (!allStepIds.has(widget.id)) {
          expect(expr).toContain('step!~".*:.*"');
          expect(expr).not.toContain('step=~".*:.*"');
        }
        // Every non-builtin `$var` referenced by the query is declared in the dashboard's variables.
        for (const match of expr.matchAll(/\$([a-z][a-z0-9_]*)/g)) {
          const name = Option.getOrThrow(Option.fromUndefinedOr(match[1]));
          expect(declaredCicdVars.has(name)).toBe(true);
        }
      }
    }

    const managed = managedObservabilityDashboards("jive-sh");
    expect(managed.map(({ key, spec }) => ({ key, namespace: spec.namespace }))).toEqual([
      { key: CICD_PIPELINE_DASHBOARD_KEY, namespace: "cicd" },
      { key: JIVE_OBSERVABILITY_DASHBOARD_KEY, namespace: "jive-sh" },
    ]);
    const hashA = await hashDashboardSpec(cicdSpec);
    const hashB = await hashDashboardSpec(cicdPipelineDashboardSpec());
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);

    // Workflow Step Timings variables and widgets use live-verified service_name="workflows", canonical units, and explicit displayType on hbar panels.
    const overviewVars = Option.getOrElse(Option.fromUndefinedOr(overviewSpec.variables), () => []);
    const declaredOverviewVars = new Set(overviewVars.map((variable) => variable.name));
    const workflowVars = overviewVars.filter((variable) => variable.name === "workflow" || variable.name === "step_id");
    expect(workflowVars).toHaveLength(2);
    for (const variable of workflowVars) {
      expect(variable.type).toBe("promql");
      if (variable.type === "promql") {
        const match = Option.getOrElse(Option.fromUndefinedOr(variable.match), () => "");
        expect(match).toContain('service_name="workflows"');
        expect(match).not.toContain('job=~"workflows');
      }
    }

    const overviewWorkflowWidgets = overviewSpec.widgets.filter((widget) => Option.contains(Option.fromUndefinedOr(widget.sectionId), "sec-workflow"));
    expect(overviewWorkflowWidgets).toHaveLength(4);
    for (const widget of overviewWorkflowWidgets) {
      expect(widget.query.kind).toBe("promql");
      expect(allowedUnits.has(Option.getOrElse(Option.fromUndefinedOr(widget.unit), () => ""))).toBe(true);
      expect(Option.getOrElse(Option.fromUndefinedOr(widget.unit), () => "")).toBe("duration_ms");
      if (widget.query.kind === "promql") {
        const expr = widget.query.query;
        expect(expr).toContain('service_name="workflows"');
        expect(expr).not.toContain('job=~"workflows');
        expect(expr).not.toContain("histogram_quantile");
        expect(expr).not.toContain("[5m]");
        if (widget.panelType === "hbar") {
          expect(Option.fromUndefinedOr(widget.query.displayType)).toEqual(Option.some("hbar"));
          expect(expr).toContain("[$__range]");
        }
        for (const match of expr.matchAll(/\$([a-z][a-z0-9_]*)/g)) {
          const name = Option.getOrThrow(Option.fromUndefinedOr(match[1]));
          expect(declaredOverviewVars.has(name)).toBe(true);
        }
      }
    }
  });
});

interface RecordedGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

interface RecordedAllowCall {
  readonly holder: string;
  readonly grants: ReadonlyArray<RecordedGrant>;
}

interface FakeConvexConnection {
  readonly connection: string;
  readonly answer: unknown;
  readonly throws: boolean;
}

interface FakeState {
  convexConnected: boolean;
  maybeConvexConnections: Option.Option<ReadonlyArray<FakeConvexConnection>>;
  mapleConnected: boolean;
  teamUsageAnswer: unknown;
  mapleIngestFails: boolean;
  mapleIngestThrows: boolean;
  mapleDashboardsError: boolean;
  mapleDashboardsDisabled: boolean;
  mapleDashboardsVersionConflictOnce: boolean;
  mapleDashboardsThrows: boolean;
  mapleMonitorsError: boolean;
  mapleMonitorsDisabled: boolean;
  mapleMonitorsThrows: boolean;
  ingestedBatches: Array<ReadonlyArray<MetricBatchItem>>;
  dashboards: Array<DashboardResource>;
  monitors: Array<MonitorResource>;
  allowCalls: Array<RecordedAllowCall>;
  activeGrants: Map<string, ReadonlyArray<RecordedGrant>>;
  nextDashId: number;
  nextMonitorId: number;
}

const hasExactGrant = (state: FakeState, holder: string, expected: RecordedGrant): boolean =>
  Option.exists(Option.fromUndefinedOr(state.activeGrants.get(holder)), (grants) =>
    grants.some((grant) => grant.resourceType === expected.resourceType && grant.instance === expected.instance && grant.permission === expected.permission),
  );

const assertNoStandingGrants = (state: FakeState) => {
  for (const [, grants] of state.activeGrants) {
    expect(grants).toEqual([]);
  }
  const hasWildcardDashboardWrite = state.allowCalls.some(({ grants }) =>
    grants.some((grant) => grant.resourceType === "dashboard" && grant.instance === "*" && grant.permission === "write"),
  );
  expect(hasWildcardDashboardWrite).toBe(false);
  const hasWildcardMonitorWrite = state.allowCalls.some(({ grants }) =>
    grants.some((grant) => grant.resourceType === "monitor" && grant.instance === "*" && grant.permission === "write"),
  );
  expect(hasWildcardMonitorWrite).toBe(false);
};

const encodeNullableDesc = Schema.encodeSync(Schema.Struct({ description: Schema.OptionFromNullOr(Schema.String) }));
const encodeNullableRefresh = Schema.encodeSync(Schema.Struct({ refreshIntervalSeconds: Schema.OptionFromNullOr(Schema.Number) }));
const encodeNullableMutedUntil = Schema.encodeSync(Schema.Struct({ mutedUntil: Schema.OptionFromNullOr(Schema.Number) }));

function buildFixture(state: FakeState) {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/convexTelemetry.ts": async () => convexTelemetry,
  });

  t.registerComponent("backendHostConvex", defineSchema({}), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/connection.ts": async () => ({
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: () =>
          Option.match(state.maybeConvexConnections, {
            onSome: (connections) => connections.map(({ connection }) => ({ connection })),
            onNone: () => (state.convexConnected ? [{ connection: "conn-convex-1" }] : []),
          }),
      }),
    }),
    "./convex/usage.ts": async () => ({
      teamUsage: actionGeneric({
        args: { connection: v.string(), organization: v.string() },
        handler: async (_, args) => {
          if (Option.isSome(state.maybeConvexConnections)) {
            const maybeFound = Arr.findFirst(state.maybeConvexConnections.value, (entry) => entry.connection === args.connection);
            if (Option.isNone(maybeFound)) return { status: "refused", reason: "unknown connection" };
            if (maybeFound.value.throws) throw new Error(`connection ${args.connection} timed out`);
            return maybeFound.value.answer;
          }
          return state.teamUsageAnswer;
        },
      }),
    }),
  });

  t.registerComponent("maple", defineSchema({}), {
    "./maple/_generated/api.ts": async () => ({}),
    "./maple/connection.ts": async () => ({
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: () => (state.mapleConnected ? [{ connection: "conn-maple-1" }] : []),
      }),
      allow: mutationGeneric({
        args: {
          connection: v.string(),
          organization: v.string(),
          holder: v.string(),
          grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string() })),
        },
        handler: async (_, args) => {
          state.allowCalls.push({ holder: args.holder, grants: args.grants });
          state.activeGrants.set(args.holder, args.grants);
          return { status: "allowed" };
        },
      }),
    }),
    "./maple/metrics.ts": async () => ({
      ingestBatch: actionGeneric({
        args: { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }), id: v.string(), metrics: v.array(metricBatchItem) },
        handler: async (_, args) => {
          if (!hasExactGrant(state, args.caller.holder, { resourceType: "metric", instance: args.id, permission: "ingest" })) {
            return { status: "refused", reason: "missing metric ingest grant" };
          }
          if (state.mapleIngestThrows) throw new Error("network timeout");
          if (state.mapleIngestFails) return { status: "refused", reason: "Maple answered HTTP 503" };
          state.ingestedBatches.push(args.metrics);
          const count = args.metrics.reduce((sum, item) => sum + item.samples.length, 0);
          return { status: "accepted", count };
        },
      }),
    }),
    "./maple/dashboards.ts": async () => ({
      list: actionGeneric({
        args: { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }), parent: v.object({ namespace: v.string() }) },
        handler: async (_, args) => {
          if (!hasExactGrant(state, args.caller.holder, { resourceType: "dashboard", instance: "*", permission: "read" })) {
            return { status: "refused", reason: "missing dashboard list read grant" };
          }
          if (state.mapleDashboardsThrows) throw new Error("dashboard list timeout");
          if (state.mapleDashboardsDisabled) return { status: "refused", reason: "Dashboards isn't enabled on this connection" };
          if (state.mapleDashboardsError) return { status: "refused", reason: "Maple answered HTTP 503" };
          return {
            status: "listed",
            resources: state.dashboards.filter((dash) => dash.namespace === args.parent.namespace),
          };
        },
      }),
      create: actionGeneric({
        args: { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }), spec: dashboardSpec },
        handler: async (_, args) => {
          if (!hasExactGrant(state, args.caller.holder, { resourceType: "dashboard", instance: args.spec.namespace, permission: "write" })) {
            return { status: "refused", reason: "missing dashboard create write grant" };
          }
          if (state.mapleDashboardsThrows) throw new Error("dashboard create timeout");
          if (state.mapleDashboardsDisabled) return { status: "refused", reason: "Dashboards isn't enabled on this connection" };
          if (state.mapleDashboardsError) return { status: "refused", reason: "Maple answered HTTP 503" };
          state.nextDashId += 1;
          const immutableId = `dash_${state.nextDashId}`;
          const resource: DashboardResource = {
            id: `${args.spec.namespace}/${immutableId}`,
            immutableId,
            namespace: args.spec.namespace,
            name: args.spec.name,
            ...encodeNullableDesc({ description: Option.fromUndefinedOr(args.spec.description) }),
            tags: [`ns:${args.spec.namespace}`, ...Option.getOrElse(Option.fromUndefinedOr(args.spec.tags), () => [])],
            timeRange: Option.getOrElse(Option.fromUndefinedOr(args.spec.timeRange), () => ({ type: "relative" as const, value: "24h" })),
            ...encodeNullableRefresh({ refreshIntervalSeconds: Option.fromUndefinedOr(args.spec.refreshIntervalSeconds) }),
            sections: Option.getOrElse(Option.fromUndefinedOr(args.spec.sections), () => []),
            variables: Option.getOrElse(Option.fromUndefinedOr(args.spec.variables), () => []),
            widgets: args.spec.widgets,
            version: 1,
            url: `https://app.maple.dev/dashboards/${immutableId}`,
          };
          state.dashboards.push(resource);
          return { status: "ready", resource };
        },
      }),
      update: actionGeneric({
        args: { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }), id: v.string(), changes: dashboardChanges },
        handler: async (_, args) => {
          if (!hasExactGrant(state, args.caller.holder, { resourceType: "dashboard", instance: args.id, permission: "write" })) {
            return { status: "refused", reason: "missing dashboard update write grant" };
          }
          if (state.mapleDashboardsThrows) throw new Error("dashboard update timeout");
          if (state.mapleDashboardsDisabled) return { status: "refused", reason: "Dashboards isn't enabled on this connection" };
          if (state.mapleDashboardsError) return { status: "refused", reason: "Maple answered HTTP 503" };
          if (state.mapleDashboardsVersionConflictOnce) {
            state.mapleDashboardsVersionConflictOnce = false;
            return { status: "refused", reason: "The Maple dashboard version changed concurrently; reload and retry." };
          }
          const index = state.dashboards.findIndex((dash) => dash.id === args.id);
          if (index === -1) return { status: "missing" };
          const current = Option.getOrThrow(Arr.get(state.dashboards, index));
          const updated: DashboardResource = {
            ...current,
            name: Option.getOrElse(Option.fromUndefinedOr(args.changes.name), () => current.name),
            version: current.version + 1,
          };
          state.dashboards[index] = updated;
          return { status: "ready", resource: updated };
        },
      }),
    }),
    "./maple/monitors.ts": async () => ({
      list: actionGeneric({
        args: { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }), parent: v.object({ namespace: v.string() }) },
        handler: async (_, args) => {
          if (!hasExactGrant(state, args.caller.holder, { resourceType: "monitor", instance: "*", permission: "read" })) {
            return { status: "refused", reason: "missing monitor list read grant" };
          }
          if (state.mapleMonitorsThrows) throw new Error("monitor list timeout");
          if (state.mapleMonitorsDisabled) return { status: "refused", reason: "Monitors isn't enabled on this connection" };
          if (state.mapleMonitorsError) return { status: "refused", reason: "Maple answered HTTP 503" };
          return {
            status: "listed",
            resources: state.monitors.filter((monitor) => monitor.namespace === args.parent.namespace),
          };
        },
      }),
      create: actionGeneric({
        args: { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }), spec: monitorSpec },
        handler: async (_, args) => {
          if (!hasExactGrant(state, args.caller.holder, { resourceType: "monitor", instance: args.spec.namespace, permission: "write" })) {
            return { status: "refused", reason: "missing monitor create write grant" };
          }
          if (state.mapleMonitorsThrows) throw new Error("monitor create timeout");
          if (state.mapleMonitorsDisabled) return { status: "refused", reason: "Monitors isn't enabled on this connection" };
          if (state.mapleMonitorsError) return { status: "refused", reason: "Maple answered HTTP 503" };
          state.nextMonitorId += 1;
          const immutableId = `rule_${state.nextMonitorId}`;
          const resource: MonitorResource = {
            id: `${args.spec.namespace}/${immutableId}`,
            immutableId,
            namespace: args.spec.namespace,
            name: args.spec.name,
            query: args.spec.query,
            message: args.spec.message,
            threshold: args.spec.threshold,
            operator: args.spec.operator,
            windowSeconds: args.spec.windowSeconds,
            severity: Option.getOrElse(Option.fromUndefinedOr(args.spec.severity), () => "warning" as const),
            enabled: Option.getOrElse(Option.fromUndefinedOr(args.spec.enabled), () => true),
            state: "noData",
            ...encodeNullableMutedUntil({ mutedUntil: Option.none() }),
            url: `https://app.maple.dev/alerts/rules/${immutableId}`,
          };
          state.monitors.push(resource);
          return { status: "ready", resource };
        },
      }),
      update: actionGeneric({
        args: { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }), id: v.string(), changes: monitorChanges },
        handler: async (_, args) => {
          if (!hasExactGrant(state, args.caller.holder, { resourceType: "monitor", instance: args.id, permission: "write" })) {
            return { status: "refused", reason: "missing monitor update write grant" };
          }
          if (state.mapleMonitorsThrows) throw new Error("monitor update timeout");
          if (state.mapleMonitorsDisabled) return { status: "refused", reason: "Monitors isn't enabled on this connection" };
          if (state.mapleMonitorsError) return { status: "refused", reason: "Maple answered HTTP 503" };
          const index = state.monitors.findIndex((monitor) => monitor.id === args.id);
          if (index === -1) return { status: "missing" };
          const current = Option.getOrThrow(Arr.get(state.monitors, index));
          const updated: MonitorResource = {
            ...current,
            name: Option.getOrElse(Option.fromUndefinedOr(args.changes.name), () => current.name),
            query: Option.getOrElse(Option.fromUndefinedOr(args.changes.query), () => current.query),
            message: Option.getOrElse(Option.fromUndefinedOr(args.changes.message), () => current.message),
            threshold: Option.getOrElse(Option.fromUndefinedOr(args.changes.threshold), () => current.threshold),
            operator: Option.getOrElse(Option.fromUndefinedOr(args.changes.operator), () => current.operator),
            windowSeconds: Option.getOrElse(Option.fromUndefinedOr(args.changes.windowSeconds), () => current.windowSeconds),
            severity: Option.getOrElse(Option.fromUndefinedOr(args.changes.severity), () => current.severity),
            enabled: Option.getOrElse(Option.fromUndefinedOr(args.changes.enabled), () => current.enabled),
          };
          state.monitors[index] = updated;
          return { status: "ready", resource: updated };
        },
      }),
    }),
  });

  return t;
}

describe("convexTelemetry component actions (emit, delta persistence, fail-open, dashboard sync)", () => {
  let state: FakeState;

  beforeEach(() => {
    state = {
      convexConnected: true,
      maybeConvexConnections: Option.none(),
      mapleConnected: true,
      teamUsageAnswer: {
        status: "measured",
        team: 551884,
        sampledAt: Date.UTC(2026, 11, 28, 12, 0, 0),
        deployments: [
          {
            deployment: "fiery-rat-314",
            project: "jive-sh",
            organization: "jive-sh",
            environment: "prod",
            deploymentUrl: "https://fiery-rat-314.convex.cloud",
            usage: {
              status: "measured",
              seedStatus: "complete",
              metrics: [
                { metric: "databaseIoGb", unit: "GB", currentMonth: 100 },
                { metric: "functionCalls", unit: "calls", currentMonth: 5_000_000 },
              ],
            },
          },
          {
            deployment: "paused-dev-999",
            project: "jive-sh",
            organization: "jive-sh",
            environment: "dev",
            deploymentUrl: "https://paused-dev-999.convex.cloud",
            usage: { status: "unavailable", reason: "HTTP 503" },
          },
        ],
      },
      mapleIngestFails: false,
      mapleIngestThrows: false,
      mapleDashboardsError: false,
      mapleDashboardsDisabled: false,
      mapleDashboardsVersionConflictOnce: false,
      mapleDashboardsThrows: false,
      mapleMonitorsError: false,
      mapleMonitorsDisabled: false,
      mapleMonitorsThrows: false,
      ingestedBatches: [],
      dashboards: [],
      monitors: [],
      allowCalls: [],
      activeGrants: new Map(),
      nextDashId: 0,
      nextMonitorId: 0,
    };
  });

  test("emits totals on first tick, deltas + hourly rates on second tick, and preserves deltas across a Maple outage", async () => {
    const t = buildFixture(state);

    // Tick 1: initial scrape — monthly_total only + scrape health (no spike delta).
    const firstRun = await t.action(collectAndEmit, {});
    expect(firstRun).toEqual({
      status: "emitted",
      deploymentsMeasured: 1,
      deploymentsUnavailable: 1,
      samplesAccepted: 4,
    });
    expect(state.ingestedBatches).toHaveLength(1);
    const firstBatch = Option.getOrThrow(Arr.head(state.ingestedBatches));
    expect(firstBatch.map((item) => item.name)).toEqual([
      "jive.convex.database_io_gb.monthly_total",
      "jive.convex.function_calls.monthly_total",
      "jive.convex.scrape.deployments_total",
    ]);
    // collectAndEmit grants only metric ingest on the organization namespace and revokes immediately in finally.
    expect(state.allowCalls.map(({ grants }) => grants)).toEqual([[{ resourceType: "metric", instance: "jive-sh", permission: "ingest" }], []]);
    assertNoStandingGrants(state);

    // Tick 2 while Maple is unreachable: fails open without throwing and does NOT advance stored snapshot.
    state.mapleIngestFails = true;
    state.teamUsageAnswer = {
      status: "measured",
      team: 551884,
      sampledAt: Date.UTC(2026, 11, 28, 12, 15, 0),
      deployments: [
        {
          deployment: "fiery-rat-314",
          project: "jive-sh",
          organization: "jive-sh",
          environment: "prod",
          deploymentUrl: "https://fiery-rat-314.convex.cloud",
          usage: {
            status: "measured",
            seedStatus: "complete",
            metrics: [
              { metric: "databaseIoGb", unit: "GB", currentMonth: 102 },
              { metric: "functionCalls", unit: "calls", currentMonth: 5_200_000 },
            ],
          },
        },
      ],
    };
    const outageRun = await t.action(collectAndEmit, {});
    expect(outageRun).toEqual({ status: "failedOpen", reason: "Maple ingest refused: Maple answered HTTP 503" });

    // Tick 3 after Maple recovers (30 min after Tick 1): delta is full 4 GB over 0.5h = 8 GB/h.
    state.mapleIngestFails = false;
    state.teamUsageAnswer = {
      status: "measured",
      team: 551884,
      sampledAt: Date.UTC(2026, 11, 28, 12, 30, 0),
      deployments: [
        {
          deployment: "fiery-rat-314",
          project: "jive-sh",
          organization: "jive-sh",
          environment: "prod",
          deploymentUrl: "https://fiery-rat-314.convex.cloud",
          usage: {
            status: "measured",
            seedStatus: "complete",
            metrics: [
              { metric: "databaseIoGb", unit: "GB", currentMonth: 104 },
              { metric: "functionCalls", unit: "calls", currentMonth: 5_400_000 },
            ],
          },
        },
      ],
    };
    const recoveryRun = await t.action(collectAndEmit, {});
    expect(recoveryRun).toEqual({
      status: "emitted",
      deploymentsMeasured: 1,
      deploymentsUnavailable: 0,
      samplesAccepted: 8,
    });
    const secondBatch = Option.getOrThrow(Arr.last(state.ingestedBatches));
    const dbDelta = Option.getOrThrow(Arr.findFirst(secondBatch, (item) => item.name === "jive.convex.database_io_gb.interval_delta"));
    const dbRate = Option.getOrThrow(Arr.findFirst(secondBatch, (item) => item.name === "jive.convex.database_io_gb.rate_per_hour"));
    expect(Option.getOrThrow(Arr.head(dbDelta.samples)).value).toBe(4);
    expect(Option.getOrThrow(Arr.head(dbRate.samples)).value).toBe(8);
  });

  test("fails open when Maple throws, Convex refuses, or connectors are not connected", async () => {
    const t = buildFixture(state);

    state.mapleIngestThrows = true;
    expect(await t.action(collectAndEmit, {})).toEqual({
      status: "failedOpen",
      reason: "Convex telemetry export failed open: network timeout",
    });
    // Even on throw, the single-call ingest grant is revoked in finally.
    expect(state.allowCalls.map(({ grants }) => grants)).toEqual([[{ resourceType: "metric", instance: "jive-sh", permission: "ingest" }], []]);
    assertNoStandingGrants(state);

    state.mapleIngestThrows = false;
    state.teamUsageAnswer = { status: "refused", reason: "Convex no longer accepts this sign-in" };
    expect(await t.action(collectAndEmit, {})).toEqual({
      status: "failedOpen",
      reason: "Convex usage read refused: Convex no longer accepts this sign-in",
    });

    state.convexConnected = false;
    expect(await t.action(collectAndEmit, {})).toEqual({
      status: "skipped",
      reason: "No active Convex connection for this organization.",
    });

    state.convexConnected = true;
    state.mapleConnected = false;
    expect(await t.action(collectAndEmit, {})).toEqual({
      status: "skipped",
      reason: "No active Maple connection for this organization.",
    });
  });

  test("reconciles cicd-pipeline-metrics and jive-observability by specHash, skips no-ops, recovers conflicts, and fails open when dashboards are disabled", async () => {
    const t = buildFixture(state);

    // First reconciliation creates both dashboards in their own namespaces (`cicd` and `jive-sh`) and stores specHash + url.
    const first = await t.action(syncDashboards, {});
    expect(first).toEqual({
      status: "reconciled",
      dashboards: [
        {
          key: CICD_PIPELINE_DASHBOARD_KEY,
          namespace: "cicd",
          status: "synced",
          action: "created",
          dashboardId: "cicd/dash_1",
          immutableId: "dash_1",
          version: 1,
          url: "https://app.maple.dev/dashboards/dash_1",
        },
        {
          key: JIVE_OBSERVABILITY_DASHBOARD_KEY,
          namespace: "jive-sh",
          status: "synced",
          action: "created",
          dashboardId: "jive-sh/dash_2",
          immutableId: "dash_2",
          version: 1,
          url: "https://app.maple.dev/dashboards/dash_2",
        },
      ],
    });
    expect(state.dashboards).toHaveLength(2);
    expect(state.allowCalls.map(({ grants }) => grants)).toEqual([
      [{ resourceType: "dashboard", instance: "*", permission: "read" }],
      [],
      [{ resourceType: "dashboard", instance: "cicd", permission: "write" }],
      [],
      [{ resourceType: "dashboard", instance: "*", permission: "read" }],
      [],
      [{ resourceType: "dashboard", instance: "jive-sh", permission: "write" }],
      [],
    ]);
    assertNoStandingGrants(state);

    // Second reconciliation with identical specs skips all Maple calls (zero allow calls, action: "unchanged").
    state.allowCalls.length = 0;
    const second = await t.action(syncDashboards, {});
    expect(second).toEqual({
      status: "reconciled",
      dashboards: [
        {
          key: CICD_PIPELINE_DASHBOARD_KEY,
          namespace: "cicd",
          status: "synced",
          action: "unchanged",
          dashboardId: "cicd/dash_1",
          immutableId: "dash_1",
          version: 1,
          url: "https://app.maple.dev/dashboards/dash_1",
        },
        {
          key: JIVE_OBSERVABILITY_DASHBOARD_KEY,
          namespace: "jive-sh",
          status: "synced",
          action: "unchanged",
          dashboardId: "jive-sh/dash_2",
          immutableId: "dash_2",
          version: 1,
          url: "https://app.maple.dev/dashboards/dash_2",
        },
      ],
    });
    expect(state.allowCalls).toEqual([]);

    // Changing only one dashboard's stored specHash updates strictly that dashboard in place with zero wildcard grants.
    await t.run(async (ctx) => {
      const maybeCicd = Option.fromNullOr(
        await ctx.db
          .query("observabilityDashboards")
          .withIndex("by_key", (q) => q.eq("key", CICD_PIPELINE_DASHBOARD_KEY))
          .unique(),
      );
      if (Option.isSome(maybeCicd)) await ctx.db.patch(maybeCicd.value._id, { specHash: "stale-hash" });
    });
    state.allowCalls.length = 0;
    const third = await t.action(syncDashboards, {});
    expect(third).toEqual({
      status: "reconciled",
      dashboards: [
        {
          key: CICD_PIPELINE_DASHBOARD_KEY,
          namespace: "cicd",
          status: "synced",
          action: "updated",
          dashboardId: "cicd/dash_1",
          immutableId: "dash_1",
          version: 2,
          url: "https://app.maple.dev/dashboards/dash_1",
        },
        {
          key: JIVE_OBSERVABILITY_DASHBOARD_KEY,
          namespace: "jive-sh",
          status: "synced",
          action: "unchanged",
          dashboardId: "jive-sh/dash_2",
          immutableId: "dash_2",
          version: 1,
          url: "https://app.maple.dev/dashboards/dash_2",
        },
      ],
    });
    expect(state.allowCalls.map(({ grants }) => grants)).toEqual([[{ resourceType: "dashboard", instance: "cicd/dash_1", permission: "write" }], []]);
    assertNoStandingGrants(state);

    // Concurrent version conflict auto-heals by listing and updating against the latest live version without duplicating.
    await t.run(async (ctx) => {
      const maybeCicd = Option.fromNullOr(
        await ctx.db
          .query("observabilityDashboards")
          .withIndex("by_key", (q) => q.eq("key", CICD_PIPELINE_DASHBOARD_KEY))
          .unique(),
      );
      if (Option.isSome(maybeCicd)) await ctx.db.patch(maybeCicd.value._id, { specHash: "stale-conflict-hash" });
    });
    state.allowCalls.length = 0;
    state.mapleDashboardsVersionConflictOnce = true;
    const recovered = await t.action(syncDashboard, { key: CICD_PIPELINE_DASHBOARD_KEY });
    expect(recovered).toEqual({
      status: "synced",
      action: "updated",
      dashboardId: "cicd/dash_1",
      immutableId: "dash_1",
      version: 3,
      url: "https://app.maple.dev/dashboards/dash_1",
    });
    expect(state.dashboards).toHaveLength(2);
    assertNoStandingGrants(state);

    // Even if local DB row is wiped, rediscovery by tag updates existing Maple dashboard instead of duplicating.
    await t.run(async (ctx) => {
      const maybeExisting = Option.fromNullOr(
        await ctx.db
          .query("observabilityDashboards")
          .withIndex("by_key", (q) => q.eq("key", JIVE_OBSERVABILITY_DASHBOARD_KEY))
          .unique(),
      );
      if (Option.isSome(maybeExisting)) await ctx.db.delete(maybeExisting.value._id);
    });
    state.allowCalls.length = 0;
    const rediscovered = await t.action(syncDashboard, {});
    expect(rediscovered).toMatchObject({ status: "synced", action: "updated", dashboardId: "jive-sh/dash_2", version: 2 });
    expect(state.dashboards).toHaveLength(2);
    expect(state.allowCalls.map(({ grants }) => grants)).toEqual([
      [{ resourceType: "dashboard", instance: "*", permission: "read" }],
      [],
      [{ resourceType: "dashboard", instance: "jive-sh/dash_2", permission: "write" }],
      [],
    ]);
    assertNoStandingGrants(state);

    // Degrades gracefully when `observability.dashboard` isn't enabled on the connection yet (never throws, revokes grants).
    await t.run(async (ctx) => {
      for (const key of [CICD_PIPELINE_DASHBOARD_KEY, JIVE_OBSERVABILITY_DASHBOARD_KEY]) {
        const maybeRow = Option.fromNullOr(
          await ctx.db
            .query("observabilityDashboards")
            .withIndex("by_key", (q) => q.eq("key", key))
            .unique(),
        );
        if (Option.isSome(maybeRow)) await ctx.db.delete(maybeRow.value._id);
      }
    });
    state.allowCalls.length = 0;
    state.mapleDashboardsDisabled = true;
    const disabled = await t.action(syncDashboards, {});
    expect(disabled).toEqual({
      status: "reconciled",
      dashboards: [
        {
          key: CICD_PIPELINE_DASHBOARD_KEY,
          namespace: "cicd",
          status: "failedOpen",
          reason: "Maple dashboard list refused: Dashboards isn't enabled on this connection",
        },
        {
          key: JIVE_OBSERVABILITY_DASHBOARD_KEY,
          namespace: "jive-sh",
          status: "failedOpen",
          reason: "Maple dashboard list refused: Dashboards isn't enabled on this connection",
        },
      ],
    });
    assertNoStandingGrants(state);
    state.mapleDashboardsDisabled = false;

    // Maple outage (HTTP 503 and throw) fails open and revokes the grant in finally.
    state.allowCalls.length = 0;
    state.mapleDashboardsError = true;
    expect(await t.action(syncDashboard, {})).toEqual({
      status: "failedOpen",
      reason: "Maple dashboard list refused: Maple answered HTTP 503",
    });
    assertNoStandingGrants(state);

    state.allowCalls.length = 0;
    state.mapleDashboardsError = false;
    state.mapleDashboardsThrows = true;
    expect(await t.action(syncDashboard, {})).toEqual({
      status: "failedOpen",
      reason: "Maple dashboard sync failed open: dashboard list timeout",
    });
    assertNoStandingGrants(state);
    state.mapleDashboardsThrows = false;

    // Unknown dashboard key fails open cleanly.
    expect(await t.action(syncDashboard, { key: "unknown-board" })).toEqual({
      status: "failedOpen",
      reason: 'Unknown managed Maple dashboard key "unknown-board".',
    });

    // Unconnected Maple skips cleanly.
    state.mapleConnected = false;
    expect(await t.action(syncDashboard, {})).toEqual({
      status: "skipped",
      reason: "No active Maple connection for this organization.",
    });
    expect(await t.action(syncDashboards, {})).toEqual({
      status: "skipped",
      reason: "No active Maple connection for this organization.",
    });
  });

  test("scrapes deployment-key connections (without team), prefers team-wide readings on overlap, and fails open per connection", async () => {
    const t = buildFixture(state);
    const t0 = Date.UTC(2026, 11, 28, 12, 0, 0);

    // 1. Single deployment-key connection omitting `team`.
    state.maybeConvexConnections = Option.some([
      {
        connection: "conn-deploy-key-1",
        throws: false,
        answer: {
          status: "measured",
          sampledAt: t0,
          deployments: [
            {
              deployment: "fiery-rat-314",
              project: "jive-sh-deploy-key",
              organization: "jive-sh",
              environment: "prod",
              deploymentUrl: "https://fiery-rat-314.convex.cloud",
              usage: {
                status: "measured",
                seedStatus: "complete",
                metrics: [{ metric: "databaseIoGb", unit: "GB", currentMonth: 50 }],
              },
            },
          ],
        },
      },
    ]);
    const singleKeyRun = await t.action(collectAndEmit, {});
    expect(singleKeyRun).toEqual({
      status: "emitted",
      deploymentsMeasured: 1,
      deploymentsUnavailable: 0,
      samplesAccepted: 3,
    });
    const singleKeyBatch = Option.getOrThrow(Arr.last(state.ingestedBatches));
    const singleKeyDb = Option.getOrThrow(Arr.findFirst(singleKeyBatch, (item) => item.name === "jive.convex.database_io_gb.monthly_total"));
    expect(Option.getOrThrow(Arr.head(singleKeyDb.samples)).value).toBe(50);

    // 2. Both deployment-key (listed FIRST) and team-wide (listed SECOND) active simultaneously:
    // overlapping deployment `fiery-rat-314` is deduplicated and prefers the team-wide reading.
    const t1 = t0 + 15 * 60 * 1000;
    state.maybeConvexConnections = Option.some([
      {
        connection: "conn-deploy-key-1",
        throws: false,
        answer: {
          status: "measured",
          sampledAt: t1,
          deployments: [
            {
              deployment: "fiery-rat-314",
              project: "deploy-key-fallback-project",
              organization: "jive-sh",
              environment: "prod",
              deploymentUrl: "https://fiery-rat-314.convex.cloud",
              usage: {
                status: "measured",
                seedStatus: "complete",
                metrics: [{ metric: "databaseIoGb", unit: "GB", currentMonth: 51 }],
              },
            },
          ],
        },
      },
      {
        connection: "conn-team-1",
        throws: false,
        answer: {
          status: "measured",
          team: 551884,
          sampledAt: t1,
          deployments: [
            {
              deployment: "fiery-rat-314",
              project: "jive-sh",
              organization: "jive-sh",
              environment: "prod",
              deploymentUrl: "https://fiery-rat-314.convex.cloud",
              usage: {
                status: "measured",
                seedStatus: "complete",
                metrics: [{ metric: "databaseIoGb", unit: "GB", currentMonth: 52 }],
              },
            },
            {
              deployment: "calm-otter-777",
              project: "jive-server",
              organization: "jive-server",
              environment: "prod",
              deploymentUrl: "https://calm-otter-777.convex.cloud",
              usage: {
                status: "measured",
                seedStatus: "complete",
                metrics: [{ metric: "databaseIoGb", unit: "GB", currentMonth: 12 }],
              },
            },
          ],
        },
      },
    ]);
    const dualRun = await t.action(collectAndEmit, {});
    expect(dualRun).toEqual({
      status: "emitted",
      deploymentsMeasured: 2,
      deploymentsUnavailable: 0,
      samplesAccepted: 6,
    });
    const dualBatch = Option.getOrThrow(Arr.last(state.ingestedBatches));
    const monthlyDbItems = dualBatch.filter((item) => item.name === "jive.convex.database_io_gb.monthly_total");
    expect(monthlyDbItems).toHaveLength(2);
    const fierySample = Option.getOrThrow(
      Arr.findFirst(
        monthlyDbItems.flatMap((item) => item.samples),
        (sample) =>
          Option.exists(Option.fromUndefinedOr(sample.attributes), (attrs) => Option.contains(Option.fromUndefinedOr(attrs["deployment"]), "fiery-rat-314")),
      ),
    );
    expect(fierySample.value).toBe(52);
    expect(Option.flatMap(Option.fromUndefinedOr(fierySample.attributes), (attrs) => Option.fromUndefinedOr(attrs["project"]))).toEqual(Option.some("jive-sh"));

    // 3. One broken connection alongside one healthy connection fails open per connection and records error count.
    const t2 = t1 + 15 * 60 * 1000;
    state.maybeConvexConnections = Option.some([
      {
        connection: "conn-broken-1",
        throws: false,
        answer: { status: "refused", reason: "Convex no longer accepts this sign-in" },
      },
      {
        connection: "conn-team-1",
        throws: false,
        answer: {
          status: "measured",
          team: 551884,
          sampledAt: t2,
          deployments: [
            {
              deployment: "calm-otter-777",
              project: "jive-server",
              organization: "jive-server",
              environment: "prod",
              deploymentUrl: "https://calm-otter-777.convex.cloud",
              usage: {
                status: "measured",
                seedStatus: "complete",
                metrics: [{ metric: "databaseIoGb", unit: "GB", currentMonth: 13 }],
              },
            },
          ],
        },
      },
    ]);
    const partialRun = await t.action(collectAndEmit, {});
    expect(partialRun).toEqual({
      status: "emitted",
      deploymentsMeasured: 1,
      deploymentsUnavailable: 1,
      samplesAccepted: 5,
    });
    const partialBatch = Option.getOrThrow(Arr.last(state.ingestedBatches));
    const healthItem = Option.getOrThrow(Arr.findFirst(partialBatch, (item) => item.name === "jive.convex.scrape.deployments_total"));
    const errorSample = Option.getOrThrow(
      Arr.findFirst(healthItem.samples, (sample) =>
        Option.exists(Option.fromUndefinedOr(sample.attributes), (attrs) => Option.contains(Option.fromUndefinedOr(attrs["status"]), "error")),
      ),
    );
    expect(errorSample.value).toBe(1);
    assertNoStandingGrants(state);
  });

  test("reconciles declarative Maple monitors by specHash, skips no-ops, updates on drift, recreates on 404, and revokes grants in finally", async () => {
    const t = buildFixture(state);

    // 1. First reconciliation creates both monitors in their own namespaces (`jive-sh` and `cicd`).
    const first = await t.action(syncMonitors, {});
    expect(first).toEqual({
      status: "reconciled",
      monitors: [
        {
          key: CONVEX_SCRAPE_FAILING_MONITOR_KEY,
          namespace: "jive-sh",
          status: "synced",
          action: "created",
          monitorId: "jive-sh/rule_1",
          immutableId: "rule_1",
          url: "https://app.maple.dev/alerts/rules/rule_1",
        },
        {
          key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
          namespace: "cicd",
          status: "synced",
          action: "created",
          monitorId: "cicd/rule_2",
          immutableId: "rule_2",
          url: "https://app.maple.dev/alerts/rules/rule_2",
        },
      ],
    });
    expect(state.monitors).toHaveLength(2);
    expect(state.allowCalls.map(({ grants }) => grants)).toEqual([
      [{ resourceType: "monitor", instance: "*", permission: "read" }],
      [],
      [{ resourceType: "monitor", instance: "jive-sh", permission: "write" }],
      [],
      [{ resourceType: "monitor", instance: "*", permission: "read" }],
      [],
      [{ resourceType: "monitor", instance: "cicd", permission: "write" }],
      [],
    ]);
    assertNoStandingGrants(state);

    // 2. Second reconciliation with identical specs skips all Maple API calls.
    state.allowCalls.length = 0;
    const second = await t.action(syncMonitors, {});
    expect(second).toEqual({
      status: "reconciled",
      monitors: [
        {
          key: CONVEX_SCRAPE_FAILING_MONITOR_KEY,
          namespace: "jive-sh",
          status: "synced",
          action: "unchanged",
          monitorId: "jive-sh/rule_1",
          immutableId: "rule_1",
          url: "https://app.maple.dev/alerts/rules/rule_1",
        },
        {
          key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
          namespace: "cicd",
          status: "synced",
          action: "unchanged",
          monitorId: "cicd/rule_2",
          immutableId: "rule_2",
          url: "https://app.maple.dev/alerts/rules/rule_2",
        },
      ],
    });
    expect(state.allowCalls).toEqual([]);

    // 3. Stale specHash on one monitor updates strictly that monitor in place with zero wildcard grants.
    await t.run(async (ctx) => {
      const maybeRow = Option.fromNullOr(
        await ctx.db
          .query("observabilityMonitors")
          .withIndex("by_key", (q) => q.eq("key", CONVEX_SCRAPE_FAILING_MONITOR_KEY))
          .unique(),
      );
      if (Option.isSome(maybeRow)) await ctx.db.patch(maybeRow.value._id, { specHash: "stale-monitor-hash" });
    });
    state.allowCalls.length = 0;
    const third = await t.action(syncMonitors, {});
    expect(third).toEqual({
      status: "reconciled",
      monitors: [
        {
          key: CONVEX_SCRAPE_FAILING_MONITOR_KEY,
          namespace: "jive-sh",
          status: "synced",
          action: "updated",
          monitorId: "jive-sh/rule_1",
          immutableId: "rule_1",
          url: "https://app.maple.dev/alerts/rules/rule_1",
        },
        {
          key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
          namespace: "cicd",
          status: "synced",
          action: "unchanged",
          monitorId: "cicd/rule_2",
          immutableId: "rule_2",
          url: "https://app.maple.dev/alerts/rules/rule_2",
        },
      ],
    });
    expect(state.allowCalls.map(({ grants }) => grants)).toEqual([[{ resourceType: "monitor", instance: "jive-sh/rule_1", permission: "write" }], []]);
    assertNoStandingGrants(state);

    // 4. Out-of-band deletion in Maple (404 / missing on update) re-creates cleanly.
    state.monitors = state.monitors.filter((monitor) => monitor.id !== "jive-sh/rule_1");
    await t.run(async (ctx) => {
      const maybeRow = Option.fromNullOr(
        await ctx.db
          .query("observabilityMonitors")
          .withIndex("by_key", (q) => q.eq("key", CONVEX_SCRAPE_FAILING_MONITOR_KEY))
          .unique(),
      );
      if (Option.isSome(maybeRow)) await ctx.db.patch(maybeRow.value._id, { specHash: "deleted-in-maple-hash" });
    });
    state.allowCalls.length = 0;
    const recreated = await t.action(syncMonitors, {});
    expect(recreated).toEqual({
      status: "reconciled",
      monitors: [
        {
          key: CONVEX_SCRAPE_FAILING_MONITOR_KEY,
          namespace: "jive-sh",
          status: "synced",
          action: "created",
          monitorId: "jive-sh/rule_3",
          immutableId: "rule_3",
          url: "https://app.maple.dev/alerts/rules/rule_3",
        },
        {
          key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
          namespace: "cicd",
          status: "synced",
          action: "unchanged",
          monitorId: "cicd/rule_2",
          immutableId: "rule_2",
          url: "https://app.maple.dev/alerts/rules/rule_2",
        },
      ],
    });
    expect(state.monitors).toHaveLength(2);
    assertNoStandingGrants(state);

    // 5. Local DB row wiped rediscovers existing monitor by name and updates instead of duplicating.
    await t.run(async (ctx) => {
      const maybeRow = Option.fromNullOr(
        await ctx.db
          .query("observabilityMonitors")
          .withIndex("by_key", (q) => q.eq("key", CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY))
          .unique(),
      );
      if (Option.isSome(maybeRow)) await ctx.db.delete(maybeRow.value._id);
    });
    state.allowCalls.length = 0;
    const rediscovered = await t.action(syncMonitors, {});
    expect(rediscovered).toEqual({
      status: "reconciled",
      monitors: [
        {
          key: CONVEX_SCRAPE_FAILING_MONITOR_KEY,
          namespace: "jive-sh",
          status: "synced",
          action: "unchanged",
          monitorId: "jive-sh/rule_3",
          immutableId: "rule_3",
          url: "https://app.maple.dev/alerts/rules/rule_3",
        },
        {
          key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
          namespace: "cicd",
          status: "synced",
          action: "updated",
          monitorId: "cicd/rule_2",
          immutableId: "rule_2",
          url: "https://app.maple.dev/alerts/rules/rule_2",
        },
      ],
    });
    expect(state.monitors).toHaveLength(2);
    assertNoStandingGrants(state);

    // 6. Disabled monitors / throw fail open and always revoke ephemeral grants in finally.
    await t.run(async (ctx) => {
      for (const key of [CONVEX_SCRAPE_FAILING_MONITOR_KEY, CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY]) {
        const maybeRow = Option.fromNullOr(
          await ctx.db
            .query("observabilityMonitors")
            .withIndex("by_key", (q) => q.eq("key", key))
            .unique(),
        );
        if (Option.isSome(maybeRow)) await ctx.db.delete(maybeRow.value._id);
      }
    });
    state.allowCalls.length = 0;
    state.mapleMonitorsDisabled = true;
    const disabled = await t.action(syncMonitors, {});
    expect(disabled).toEqual({
      status: "reconciled",
      monitors: [
        {
          key: CONVEX_SCRAPE_FAILING_MONITOR_KEY,
          namespace: "jive-sh",
          status: "failedOpen",
          reason: "Maple monitor list refused: Monitors isn't enabled on this connection",
        },
        {
          key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
          namespace: "cicd",
          status: "failedOpen",
          reason: "Maple monitor list refused: Monitors isn't enabled on this connection",
        },
      ],
    });
    assertNoStandingGrants(state);
    state.mapleMonitorsDisabled = false;

    state.allowCalls.length = 0;
    state.mapleMonitorsThrows = true;
    const thrown = await t.action(syncMonitors, {});
    expect(thrown).toEqual({
      status: "reconciled",
      monitors: [
        {
          key: CONVEX_SCRAPE_FAILING_MONITOR_KEY,
          namespace: "jive-sh",
          status: "failedOpen",
          reason: "Maple monitor sync failed open: monitor list timeout",
        },
        {
          key: CICD_DEFAULT_BRANCH_FAILURES_MONITOR_KEY,
          namespace: "cicd",
          status: "failedOpen",
          reason: "Maple monitor sync failed open: monitor list timeout",
        },
      ],
    });
    assertNoStandingGrants(state);
    state.mapleMonitorsThrows = false;

    // 7. Unconnected Maple skips cleanly.
    state.mapleConnected = false;
    expect(await t.action(syncMonitors, {})).toEqual({
      status: "skipped",
      reason: "No active Maple connection for this organization.",
    });
  });
});

const emitStepTelemetryRef = makeFunctionReference<"action", { event: Record<string, unknown> }, unknown>("workflows:emitStepTelemetry");

describe("workflows:emitStepTelemetry (fail-open workflow step wait & execution metrics to Maple)", () => {
  test("exports emitStepTelemetry as an internal action, emits wait and execution metrics under workflows namespace, revokes ephemeral grants, and fails open", async () => {
    expect(workflows.emitStepTelemetry.isAction).toBe(true);
    expect(workflows.emitStepTelemetry.isInternal).toBe(true);
    expect("isPublic" in workflows.emitStepTelemetry).toBe(false);

    const ingested: Array<{ readonly id: string; readonly metrics: ReadonlyArray<MetricBatchItem> }> = [];
    const allowCalls: Array<{
      readonly holder: string;
      readonly grants: ReadonlyArray<{ readonly resourceType: string; readonly instance: string; readonly permission: string }>;
    }> = [];
    let shouldThrow = false;

    const t = convexTest(schema, {
      "./app/_generated/api.ts": async () => ({}),
      "./app/connectors.ts": async () => connectors,
      "./app/workflows.ts": async () => workflows,
    });

    const emptyConnector = {
      "./component/_generated/api.ts": async () => ({}),
      "./component/connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: async () => [] }),
        forOrganization: queryGeneric({ args: { organization: v.string() }, handler: async () => [] }),
      }),
    };
    for (const mount of ["github", "packageRegistryNpm", "backendHostConvex", "taskBoardJira", "cloudflare", "computeDigitalOcean"]) {
      t.registerComponent(mount, defineSchema({}), emptyConnector);
    }

    t.registerComponent("maple", defineSchema({}), {
      "./maple/_generated/api.ts": async () => ({}),
      "./maple/connection.ts": async () => ({
        types: queryGeneric({
          args: {},
          handler: async () => [{ provider: "observability", type: "metric", permissions: ["ingest", "read"] }],
        }),
        schema: queryGeneric({
          args: {},
          handler: async () => [
            {
              provider: "observability",
              resourceTypes: [
                {
                  name: "metric",
                  module: "metrics",
                  operations: [{ name: "ingestBatch", requires: "ingest" }],
                },
              ],
            },
          ],
        }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: async () => [{ connection: "conn-maple-1" }],
        }),
        allow: mutationGeneric({
          args: {
            connection: v.string(),
            organization: v.string(),
            holder: v.string(),
            grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string() })),
          },
          handler: async (_ctx, args) => {
            allowCalls.push({ holder: args.holder, grants: args.grants });
            return { status: "allowed" };
          },
        }),
      }),
      "./maple/metrics.ts": async () => ({
        ingestBatch: actionGeneric({
          args: {
            connection: v.string(),
            caller: v.object({ holder: v.string(), organization: v.string() }),
            id: v.string(),
            metrics: v.array(metricBatchItem),
          },
          handler: async (_ctx, args) => {
            if (shouldThrow) throw new Error("maple unreachable");
            ingested.push({ id: args.id, metrics: args.metrics });
            return { status: "accepted", count: args.metrics.length };
          },
        }),
      }),
    });

    const now = Date.UTC(2026, 11, 28, 18, 0, 0);
    await t.action(emitStepTelemetryRef, {
      event: {
        kind: "wait",
        workflow: "skillRefinement",
        stepId: "draft",
        stepKind: "agent",
        waitKind: "queue",
        outcome: "started",
        timestamp: now,
        waitMs: 1250,
      },
    });
    await t.action(emitStepTelemetryRef, {
      event: {
        kind: "execution",
        workflow: "skillRefinement",
        stepId: "draft",
        stepKind: "agent",
        outcome: "completed",
        timestamp: now + 5000,
        durationMs: 4200,
        call: 1,
        endState: "drafted",
      },
    });

    expect(ingested).toHaveLength(2);
    const waitCall = Option.getOrThrow(Arr.head(ingested));
    expect(waitCall.id).toBe("workflows");
    expect(waitCall.metrics.map(({ name }) => name)).toEqual(["workflow.step.wait_duration", "workflow.step.waits"]);

    const execCall = Option.getOrThrow(Arr.last(ingested));
    expect(execCall.id).toBe("workflows");
    expect(execCall.metrics.map(({ name }) => name)).toEqual(["workflow.step.duration", "workflow.step.runs"]);

    // Every single-call grant was revoked in `finally`.
    expect(allowCalls).toHaveLength(4);
    expect(Option.getOrThrow(Arr.get(allowCalls, 0)).grants).toEqual([{ resourceType: "metric", instance: "workflows", permission: "ingest" }]);
    expect(Option.getOrThrow(Arr.get(allowCalls, 1)).grants).toEqual([]);
    expect(Option.getOrThrow(Arr.get(allowCalls, 2)).grants).toEqual([{ resourceType: "metric", instance: "workflows", permission: "ingest" }]);
    expect(Option.getOrThrow(Arr.get(allowCalls, 3)).grants).toEqual([]);

    // Maple outage fails open without throwing and still revokes the ephemeral grant.
    shouldThrow = true;
    await t.action(emitStepTelemetryRef, {
      event: {
        kind: "execution",
        workflow: "skillRefinement",
        stepId: "draft",
        stepKind: "agent",
        outcome: "failed",
        timestamp: now + 9000,
        durationMs: 1000,
        call: 2,
      },
    });
    expect(allowCalls).toHaveLength(6);
    expect(Option.getOrThrow(Arr.get(allowCalls, 5)).grants).toEqual([]);
  });
});
