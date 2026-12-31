import type { DashboardSpec, DashboardVariable, DashboardWidget, DashboardWidgetLayout } from "jive-resource-provider-observability";

export const CICD_DASHBOARD_NAMESPACE = "cicd";
export const CICD_PIPELINE_DASHBOARD_KEY = "cicd-pipeline-metrics";
export const CICD_PIPELINE_DASHBOARD_TAG = "cicd-pipeline-metrics";

export const JIVE_OBSERVABILITY_DASHBOARD_KEY = "jive-observability";
export const JIVE_OBSERVABILITY_DASHBOARD_TAG = "jive-observability";

export interface ManagedDashboardSpec {
  readonly key: string;
  readonly tag: string;
  readonly spec: DashboardSpec;
}

const CICD_VARIABLE_MATCH = 'ci_step_duration_count{service_name="cicd"}';
const CICD_FILTER_BASE =
  'service_name="cicd", repository=~"$repository", abstraction=~"$abstraction", step=~"$step", job=~"$job", ref_category=~"$ref_category"';
const CICD_FILTER_WITH_OUTCOME = `${CICD_FILTER_BASE}, outcome=~"$outcome"`;

// Additive totals over `$__interval` sum cleanly across buckets in Maple's `hbar` breakdown fallback
// while `jive-connector-maple@0.4.2` omits `display_type` on PromQL widgets; non-additive averages and
// failure rates use `line` panels so Maple never sums ratios across buckets.
const ciTotalDurationBy = (groupBy: string): string => `sum by (${groupBy}) (sum_over_time(ci_step_duration_sum{${CICD_FILTER_WITH_OUTCOME}}[$__interval]))`;

const ciAvgDurationBy = (groupBy: string, window: string): string =>
  `sum by (${groupBy}) (sum_over_time(ci_step_duration_sum{${CICD_FILTER_WITH_OUTCOME}}[${window}])) / sum by (${groupBy}) (sum_over_time(ci_step_duration_count{${CICD_FILTER_WITH_OUTCOME}}[${window}]))`;

const ciFailureRateBy = (groupBy: string): string =>
  `100 * sum by (${groupBy}) (sum_over_time(ci_step_runs{${CICD_FILTER_BASE}, outcome="failure"}[$__range])) / sum by (${groupBy}) (sum_over_time(ci_step_runs{${CICD_FILTER_BASE}}[$__range]))`;

const WORKFLOW_VARIABLE_MATCH = 'workflow_step_duration_count{service_name="workflows"}';
const WORKFLOW_FILTER = 'service_name="workflows", workflow=~"$workflow", step_id=~"$step_id"';

const workflowAvgWaitBy = (waitFilter: string, groupBy: string, window: string): string =>
  `sum by (${groupBy}) (sum_over_time(workflow_step_wait_duration_sum{${WORKFLOW_FILTER}, ${waitFilter}}[${window}])) / sum by (${groupBy}) (sum_over_time(workflow_step_wait_duration_count{${WORKFLOW_FILTER}, ${waitFilter}}[${window}]))`;

const workflowAvgDuration = (window: string): string =>
  `sum by (workflow, step_id) (sum_over_time(workflow_step_duration_sum{${WORKFLOW_FILTER}}[${window}])) / sum by (workflow, step_id) (sum_over_time(workflow_step_duration_count{${WORKFLOW_FILTER}}[${window}]))`;

/** Shared CI/CD PromQL filter variables reused across both the dedicated CI/CD board and the overview board. */
export function cicdDashboardVariables(): Array<DashboardVariable> {
  return [
    {
      type: "promql",
      name: "repository",
      label: "Repository",
      includeAll: true,
      labelName: "repository",
      match: CICD_VARIABLE_MATCH,
    },
    {
      type: "promql",
      name: "abstraction",
      label: "Abstraction",
      includeAll: true,
      labelName: "abstraction",
      match: CICD_VARIABLE_MATCH,
    },
    {
      type: "promql",
      name: "step",
      label: "Step",
      includeAll: true,
      labelName: "step",
      match: CICD_VARIABLE_MATCH,
    },
    {
      type: "promql",
      name: "job",
      label: "Job",
      includeAll: true,
      labelName: "job",
      match: CICD_VARIABLE_MATCH,
    },
    {
      type: "promql",
      name: "outcome",
      label: "Outcome",
      includeAll: true,
      labelName: "outcome",
      match: CICD_VARIABLE_MATCH,
    },
    {
      type: "promql",
      name: "ref_category",
      label: "Ref Category",
      includeAll: true,
      labelName: "ref_category",
      match: CICD_VARIABLE_MATCH,
    },
  ];
}

type CicdWidgetId =
  | "ci-total-time-by-step"
  | "ci-total-time-by-repo"
  | "ci-step-duration-over-time"
  | "ci-avg-duration-by-step"
  | "ci-avg-duration-by-repo"
  | "ci-avg-duration-by-abstraction"
  | "ci-step-runs-by-outcome"
  | "ci-failure-rate-by-step"
  | "ci-failure-rate-by-repo";

interface CicdWidgetPlacement {
  readonly sectionId: string;
  readonly tabId: string;
  readonly layout: DashboardWidgetLayout;
}

type CicdWidgetDefinition = Omit<DashboardWidget, "sectionId" | "tabId" | "layout"> & { readonly id: CicdWidgetId };

const CICD_WIDGET_DEFINITIONS: ReadonlyArray<CicdWidgetDefinition> = [
  {
    id: "ci-total-time-by-step",
    title: "Time by Step",
    description: "Total CI wall-clock time spent per step across the selected range.",
    panelType: "hbar",
    unit: "duration_ms",
    query: {
      kind: "promql",
      query: ciTotalDurationBy("step"),
      legendFormat: "{{step}}",
    },
  },
  {
    id: "ci-total-time-by-repo",
    title: "Time by Repo",
    description: "Total CI wall-clock time spent per repository across the selected range.",
    panelType: "hbar",
    unit: "duration_ms",
    query: {
      kind: "promql",
      query: ciTotalDurationBy("repository"),
      legendFormat: "{{repository}}",
    },
  },
  {
    id: "ci-step-duration-over-time",
    title: "Duration Over Time",
    description: "Average CI step duration per interval to spot regressions and optimization wins.",
    panelType: "line",
    unit: "duration_ms",
    query: {
      kind: "promql",
      query: ciAvgDurationBy("step", "$__rate_interval"),
      legendFormat: "{{step}}",
    },
  },
  {
    id: "ci-avg-duration-by-step",
    title: "Avg by Step",
    description: "Rolling-window average CI step duration across the selected range.",
    panelType: "line",
    unit: "duration_ms",
    query: {
      kind: "promql",
      query: ciAvgDurationBy("step", "$__range"),
      legendFormat: "{{step}}",
    },
  },
  {
    id: "ci-avg-duration-by-repo",
    title: "Avg by Repo",
    description: "Rolling-window average CI step duration by repository.",
    panelType: "line",
    unit: "duration_ms",
    query: {
      kind: "promql",
      query: ciAvgDurationBy("repository", "$__range"),
      legendFormat: "{{repository}}",
    },
  },
  {
    id: "ci-avg-duration-by-abstraction",
    title: "Avg by Abstraction",
    description: "Rolling-window average CI step duration by Jive abstraction.",
    panelType: "line",
    unit: "duration_ms",
    query: {
      kind: "promql",
      query: ciAvgDurationBy("abstraction", "$__range"),
      legendFormat: "{{abstraction}}",
    },
  },
  {
    id: "ci-step-runs-by-outcome",
    title: "Runs by Outcome",
    description: "CI step run counts by step and outcome.",
    panelType: "bar",
    stacked: true,
    unit: "number",
    query: {
      kind: "promql",
      query: `sum by (step, outcome) (sum_over_time(ci_step_runs{${CICD_FILTER_WITH_OUTCOME}}[$__interval]))`,
      legendFormat: "{{step}} · {{outcome}}",
    },
  },
  {
    id: "ci-failure-rate-by-step",
    title: "Failures by Step",
    description: "Rolling-window failure rate by step.",
    panelType: "line",
    unit: "percent_100",
    query: {
      kind: "promql",
      query: ciFailureRateBy("step"),
      legendFormat: "{{step}}",
    },
  },
  {
    id: "ci-failure-rate-by-repo",
    title: "Failures by Repo",
    description: "Rolling-window failure rate by repository.",
    panelType: "line",
    unit: "percent_100",
    query: {
      kind: "promql",
      query: ciFailureRateBy("repository"),
      legendFormat: "{{repository}}",
    },
  },
];

function placeCicdWidgets(placements: Readonly<Record<CicdWidgetId, CicdWidgetPlacement>>): Array<DashboardWidget> {
  return CICD_WIDGET_DEFINITIONS.map((widget) => {
    const placement = placements[widget.id];
    return {
      ...widget,
      sectionId: placement.sectionId,
      tabId: placement.tabId,
      layout: placement.layout,
    };
  });
}

/**
 * Dedicated Maple dashboard specification for CI/CD pipeline optimization by step (`namespace: "cicd"`).
 *
 * Uses live-verified `service_name="cicd"` selectors over `ci.step.duration` (`_sum` / `_count`) and
 * `ci.step.runs`, reusing the single-source-of-truth CI/CD variables and widget definitions shared with
 * `jiveObservabilityDashboardSpec`.
 */
export function cicdPipelineDashboardSpec(): DashboardSpec {
  return {
    namespace: CICD_DASHBOARD_NAMESPACE,
    name: "CI/CD Pipeline Metrics by Step",
    description: "CI/CD wall-clock time, average step durations, run counts, and failure rates across steps, repositories, and abstractions.",
    tags: [CICD_PIPELINE_DASHBOARD_TAG],
    timeRange: { type: "relative", value: "24h" },
    refreshIntervalSeconds: 60,
    variables: cicdDashboardVariables(),
    sections: [
      {
        id: "sec-ci-duration",
        title: "Duration",
        collapsible: true,
        collapsed: false,
        tabs: [{ id: "tab-ci-duration", title: "Duration" }],
      },
      {
        id: "sec-ci-reliability",
        title: "Runs & Failures",
        collapsible: true,
        collapsed: false,
        tabs: [{ id: "tab-ci-reliability", title: "Runs & Failures" }],
      },
    ],
    widgets: placeCicdWidgets({
      "ci-total-time-by-step": { sectionId: "sec-ci-duration", tabId: "tab-ci-duration", layout: { x: 0, y: 0, w: 6, h: 6 } },
      "ci-total-time-by-repo": { sectionId: "sec-ci-duration", tabId: "tab-ci-duration", layout: { x: 6, y: 0, w: 6, h: 6 } },
      "ci-step-duration-over-time": { sectionId: "sec-ci-duration", tabId: "tab-ci-duration", layout: { x: 0, y: 6, w: 12, h: 6 } },
      "ci-avg-duration-by-step": { sectionId: "sec-ci-duration", tabId: "tab-ci-duration", layout: { x: 0, y: 12, w: 4, h: 6 } },
      "ci-avg-duration-by-repo": { sectionId: "sec-ci-duration", tabId: "tab-ci-duration", layout: { x: 4, y: 12, w: 4, h: 6 } },
      "ci-avg-duration-by-abstraction": { sectionId: "sec-ci-duration", tabId: "tab-ci-duration", layout: { x: 8, y: 12, w: 4, h: 6 } },
      "ci-step-runs-by-outcome": { sectionId: "sec-ci-reliability", tabId: "tab-ci-reliability", layout: { x: 0, y: 0, w: 12, h: 6 } },
      "ci-failure-rate-by-step": { sectionId: "sec-ci-reliability", tabId: "tab-ci-reliability", layout: { x: 0, y: 6, w: 6, h: 6 } },
      "ci-failure-rate-by-repo": { sectionId: "sec-ci-reliability", tabId: "tab-ci-reliability", layout: { x: 6, y: 6, w: 6, h: 6 } },
    }),
  };
}

/**
 * Canonical Maple dashboard specification for Jive Observability.
 *
 * Composes all three telemetry streams on one filterable board:
 * 1. Convex Deployment Metrics (Stream 1, namespace = org): `jive.convex.<metric>.monthly_total`,
 *    `interval_delta`, and `rate_per_hour` grouped by `deployment` (`project`, `organization`, `environment`).
 * 2. CI Pipeline Metrics (Stream 2, namespace = `cicd`): shared single-source-of-truth widgets over
 *    `ci.step.duration` (`_sum`/`_count`) and `ci.step.runs` scoped with `service_name="cicd"`.
 * 3. Workflow Step Timings (Stream 3, namespace = `workflows`): `workflow.step.wait_duration` (by `wait_kind`:
 *    `queue`, `retry`, `input`) and `workflow.step.duration` histograms (ms) scoped with `service_name="workflows"`
 *    by `workflow` and `step_id`.
 */
export function jiveObservabilityDashboardSpec(namespace: string): DashboardSpec {
  return {
    namespace,
    name: "Jive Observability",
    description:
      "Convex deployment usage & burn rates, CI timings & failure rates by step/abstraction/repository, and workflow step wait, input, & execution times.",
    tags: [JIVE_OBSERVABILITY_DASHBOARD_TAG],
    timeRange: { type: "relative", value: "24h" },
    refreshIntervalSeconds: 60,
    variables: [
      {
        type: "metric",
        name: "deployment",
        label: "Convex Deployment",
        includeAll: true,
        metricType: "gauge",
        metricNames: ["jive.convex.database_io_gb.monthly_total"],
        attributeKey: "deployment",
      },
      {
        type: "metric",
        name: "project",
        label: "Convex Project",
        includeAll: true,
        metricType: "gauge",
        metricNames: ["jive.convex.database_io_gb.monthly_total"],
        attributeKey: "project",
      },
      ...cicdDashboardVariables(),
      {
        type: "promql",
        name: "workflow",
        label: "Workflow",
        includeAll: true,
        labelName: "workflow",
        match: WORKFLOW_VARIABLE_MATCH,
      },
      {
        type: "promql",
        name: "step_id",
        label: "Workflow Step",
        includeAll: true,
        labelName: "step_id",
        match: WORKFLOW_VARIABLE_MATCH,
      },
    ],
    sections: [
      {
        id: "sec-convex",
        title: "Convex Deployments",
        collapsible: true,
        collapsed: false,
        tabs: [
          { id: "tab-convex-io", title: "Spend & I/O" },
          { id: "tab-convex-compute", title: "Compute & Calls" },
        ],
      },
      {
        id: "sec-ci",
        title: "CI Pipeline Timings",
        collapsible: true,
        collapsed: false,
        tabs: [
          { id: "tab-ci-step", title: "Duration" },
          { id: "tab-ci-repo", title: "Runs & Failures" },
        ],
      },
      {
        id: "sec-workflow",
        title: "Workflow Step Timings",
        collapsible: true,
        collapsed: false,
        tabs: [
          { id: "tab-wf-wait", title: "Wait & Input Time" },
          { id: "tab-wf-exec", title: "Step Execution Time" },
        ],
      },
    ],
    widgets: [
      // Section 1 — Tab 1: Convex Spend & I/O (namespace = org)
      {
        id: "convex-db-io-rate",
        title: "Database I/O Burn Rate by Deployment",
        description: "Hourly Database I/O rate (GB/h) per Convex deployment — spots spending-limit spikes immediately.",
        panelType: "line",
        unit: "GB/h",
        sectionId: "sec-convex",
        tabId: "tab-convex-io",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "metric",
          metric: "jive.convex.database_io_gb.rate_per_hour",
          aggregation: "max",
          metricType: "gauge",
          groupBy: ["deployment"],
          legend: "{{deployment}}",
        },
      },
      {
        id: "convex-db-io-monthly",
        title: "Database I/O Monthly Total by Deployment",
        description: "Cumulative UTC calendar-month Database I/O (GB) per deployment.",
        panelType: "hbar",
        unit: "GB",
        sectionId: "sec-convex",
        tabId: "tab-convex-io",
        layout: { x: 6, y: 0, w: 6, h: 6 },
        query: {
          kind: "metric",
          metric: "jive.convex.database_io_gb.monthly_total",
          aggregation: "max",
          metricType: "gauge",
          groupBy: ["deployment"],
          resultShape: "breakdown",
        },
      },
      {
        id: "convex-egress-rate",
        title: "Data Egress Burn Rate by Deployment",
        description: "Hourly data egress rate (GB/h) per Convex deployment.",
        panelType: "line",
        unit: "GB/h",
        sectionId: "sec-convex",
        tabId: "tab-convex-io",
        layout: { x: 0, y: 6, w: 6, h: 6 },
        query: {
          kind: "metric",
          metric: "jive.convex.data_egress_gb.rate_per_hour",
          aggregation: "max",
          metricType: "gauge",
          groupBy: ["deployment"],
          legend: "{{deployment}}",
        },
      },
      {
        id: "convex-egress-monthly",
        title: "Data Egress Monthly Total by Deployment",
        description: "Cumulative UTC calendar-month data egress (GB) per deployment.",
        panelType: "hbar",
        unit: "GB",
        sectionId: "sec-convex",
        tabId: "tab-convex-io",
        layout: { x: 6, y: 6, w: 6, h: 6 },
        query: {
          kind: "metric",
          metric: "jive.convex.data_egress_gb.monthly_total",
          aggregation: "max",
          metricType: "gauge",
          groupBy: ["deployment"],
          resultShape: "breakdown",
        },
      },

      // Section 1 — Tab 2: Convex Compute, Function Calls & Search (namespace = org)
      {
        id: "convex-function-calls-rate",
        title: "Function Calls / Hour by Deployment",
        panelType: "line",
        unit: "calls/h",
        sectionId: "sec-convex",
        tabId: "tab-convex-compute",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "metric",
          metric: "jive.convex.function_calls.rate_per_hour",
          aggregation: "max",
          metricType: "gauge",
          groupBy: ["deployment"],
          legend: "{{deployment}}",
        },
      },
      {
        id: "convex-qm-compute-rate",
        title: "Query & Mutation Compute Rate by Deployment",
        panelType: "line",
        unit: "GB-h/h",
        sectionId: "sec-convex",
        tabId: "tab-convex-compute",
        layout: { x: 6, y: 0, w: 6, h: 6 },
        query: {
          kind: "metric",
          metric: "jive.convex.query_mutation_compute_gb_hours.rate_per_hour",
          aggregation: "max",
          metricType: "gauge",
          groupBy: ["deployment"],
          legend: "{{deployment}}",
        },
      },
      {
        id: "convex-action-compute-rate",
        title: "Action Compute Rate (Convex + CPU + Node.js) by Deployment",
        panelType: "line",
        unit: "GB-h/h",
        sectionId: "sec-convex",
        tabId: "tab-convex-compute",
        layout: { x: 0, y: 6, w: 6, h: 6 },
        query: {
          kind: "promql",
          query:
            "sum by (deployment) (jive_convex_action_compute_convex_gb_hours_rate_per_hour + jive_convex_action_compute_cpu_gb_hours_rate_per_hour + jive_convex_action_compute_node_js_gb_hours_rate_per_hour)",
          legendFormat: "{{deployment}}",
        },
      },
      {
        id: "convex-search-query-rate",
        title: "Search Query Rate by Deployment",
        panelType: "line",
        unit: "GB/h",
        sectionId: "sec-convex",
        tabId: "tab-convex-compute",
        layout: { x: 6, y: 6, w: 6, h: 6 },
        query: {
          kind: "metric",
          metric: "jive.convex.search_query_gb.rate_per_hour",
          aggregation: "max",
          metricType: "gauge",
          groupBy: ["deployment"],
          legend: "{{deployment}}",
        },
      },

      // Section 2: Shared CI/CD Pipeline Metrics (Stream 2, namespace = cicd)
      ...placeCicdWidgets({
        "ci-total-time-by-step": { sectionId: "sec-ci", tabId: "tab-ci-step", layout: { x: 0, y: 0, w: 6, h: 6 } },
        "ci-total-time-by-repo": { sectionId: "sec-ci", tabId: "tab-ci-step", layout: { x: 6, y: 0, w: 6, h: 6 } },
        "ci-step-duration-over-time": { sectionId: "sec-ci", tabId: "tab-ci-step", layout: { x: 0, y: 6, w: 12, h: 6 } },
        "ci-avg-duration-by-step": { sectionId: "sec-ci", tabId: "tab-ci-step", layout: { x: 0, y: 12, w: 4, h: 6 } },
        "ci-avg-duration-by-repo": { sectionId: "sec-ci", tabId: "tab-ci-step", layout: { x: 4, y: 12, w: 4, h: 6 } },
        "ci-avg-duration-by-abstraction": { sectionId: "sec-ci", tabId: "tab-ci-step", layout: { x: 8, y: 12, w: 4, h: 6 } },
        "ci-step-runs-by-outcome": { sectionId: "sec-ci", tabId: "tab-ci-repo", layout: { x: 0, y: 0, w: 12, h: 6 } },
        "ci-failure-rate-by-step": { sectionId: "sec-ci", tabId: "tab-ci-repo", layout: { x: 0, y: 6, w: 6, h: 6 } },
        "ci-failure-rate-by-repo": { sectionId: "sec-ci", tabId: "tab-ci-repo", layout: { x: 6, y: 6, w: 6, h: 6 } },
      }),

      // Section 3 — Tab 1: Workflow Wait & Input Time (Stream 3, namespace = workflows)
      {
        id: "workflow-step-wait-by-step",
        title: "Workflow Step Queue & Retry Avg Wait (ms) by Workflow & Step ID",
        description: "Average time spent waiting in queue or retry per step, viewable by workflow and step_id.",
        panelType: "line",
        unit: "duration_ms",
        sectionId: "sec-workflow",
        tabId: "tab-wf-wait",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query: workflowAvgWaitBy('wait_kind!="input"', "workflow, step_id, wait_kind", "$__rate_interval"),
          legendFormat: "{{workflow}} · {{step_id}} ({{wait_kind}})",
        },
      },
      {
        id: "workflow-step-input-wait",
        title: "Workflow Input Avg Wait Time (ms) by Workflow & Step ID",
        description: "Average time waiting on human or external input per step, viewable by workflow and step_id.",
        panelType: "line",
        unit: "duration_ms",
        sectionId: "sec-workflow",
        tabId: "tab-wf-wait",
        layout: { x: 6, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query: workflowAvgWaitBy('wait_kind="input"', "workflow, step_id", "$__rate_interval"),
          legendFormat: "{{workflow}} · {{step_id}}",
        },
      },

      // Section 3 — Tab 2: Workflow Step Execution Time (Stream 3, namespace = workflows)
      {
        id: "workflow-step-duration-by-step",
        title: "Workflow Step Avg Execution Time (ms) by Workflow & Step ID",
        description: "Average active execution duration per interval on a step, viewable by workflow and step_id.",
        panelType: "line",
        unit: "duration_ms",
        sectionId: "sec-workflow",
        tabId: "tab-wf-exec",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query: workflowAvgDuration("$__rate_interval"),
          legendFormat: "{{workflow}} · {{step_id}}",
        },
      },
      {
        id: "workflow-step-duration-breakdown",
        title: "Workflow Step Rolling Avg Execution Time (ms) by Workflow & Step ID",
        description: "Rolling-window average active execution duration across the selected range by workflow and step_id.",
        panelType: "line",
        unit: "duration_ms",
        sectionId: "sec-workflow",
        tabId: "tab-wf-exec",
        layout: { x: 6, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query: workflowAvgDuration("$__range"),
          legendFormat: "{{workflow}} · {{step_id}}",
        },
      },
    ],
  };
}

/** Ordered list of all Maple dashboards reconciled from code by `convexTelemetry:syncDashboards`. */
export function managedObservabilityDashboards(organization: string): ReadonlyArray<ManagedDashboardSpec> {
  return [
    {
      key: CICD_PIPELINE_DASHBOARD_KEY,
      tag: CICD_PIPELINE_DASHBOARD_TAG,
      spec: cicdPipelineDashboardSpec(),
    },
    {
      key: JIVE_OBSERVABILITY_DASHBOARD_KEY,
      tag: JIVE_OBSERVABILITY_DASHBOARD_TAG,
      spec: jiveObservabilityDashboardSpec(organization),
    },
  ];
}

/** Deterministic SHA-256 hex digest of a `DashboardSpec` used to skip no-op Maple dashboard updates. */
export async function hashDashboardSpec(spec: DashboardSpec): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(spec));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
