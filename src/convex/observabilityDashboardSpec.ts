import type { DashboardSpec } from "jive-resource-provider-observability";

export const JIVE_OBSERVABILITY_DASHBOARD_KEY = "jive-observability";
export const JIVE_OBSERVABILITY_DASHBOARD_TAG = "jive-observability";

/**
 * Canonical Maple dashboard specification for Jive Observability.
 *
 * Composes all three telemetry streams on one filterable board:
 * 1. Convex Deployment Metrics (Stream 1, namespace = org): `jive.convex.<metric>.monthly_total`,
 *    `interval_delta`, and `rate_per_hour` grouped by `deployment` (`project`, `organization`, `environment`).
 * 2. CI Pipeline Timings (Stream 2, namespace = `cicd`): `ci.step.duration` and `ci.job.duration`
 *    histograms (ms) by `step`, `abstraction`, and `repository`.
 * 3. Workflow Step Timings (Stream 3, namespace = `workflows`): `workflow.step.wait_duration` (by `wait_kind`:
 *    `queue`, `retry`, `input`) and `workflow.step.duration` histograms (ms) by `workflow` and `step_id`.
 */
export function jiveObservabilityDashboardSpec(namespace: string): DashboardSpec {
  return {
    namespace,
    name: "Jive Observability",
    description: "Convex deployment usage & burn rates, CI timings by step/abstraction/repository, and workflow step wait, input, & execution times.",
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
      {
        type: "promql",
        name: "repository",
        label: "Repository",
        includeAll: true,
        labelName: "repository",
        match: 'ci_step_duration_count{job=~"cicd(/cicd)?"}',
      },
      {
        type: "promql",
        name: "abstraction",
        label: "Abstraction",
        includeAll: true,
        labelName: "abstraction",
        match: 'ci_step_duration_count{job=~"cicd(/cicd)?"}',
      },
      {
        type: "promql",
        name: "workflow",
        label: "Workflow",
        includeAll: true,
        labelName: "workflow",
        match: 'workflow_step_duration_count{job=~"workflows(/workflows)?"}',
      },
      {
        type: "promql",
        name: "step_id",
        label: "Workflow Step",
        includeAll: true,
        labelName: "step_id",
        match: 'workflow_step_duration_count{job=~"workflows(/workflows)?"}',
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
          { id: "tab-ci-step", title: "By Step & Abstraction" },
          { id: "tab-ci-repo", title: "By Repository" },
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

      // Section 2 — Tab 1: CI Timings by Step & Abstraction (Stream 2, namespace = cicd)
      {
        id: "ci-duration-by-step",
        title: "CI Step Duration P95 (ms) by Step",
        description: "P95 CI step & sub-step duration grouped by step name.",
        panelType: "bar",
        unit: "ms",
        sectionId: "sec-ci",
        tabId: "tab-ci-step",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query: 'histogram_quantile(0.95, sum by (step, le) (rate(ci_step_duration_bucket{job=~"cicd(/cicd)?"}[5m])))',
          legendFormat: "{{step}}",
        },
      },
      {
        id: "ci-duration-by-abstraction",
        title: "CI Step Duration P95 (ms) by Abstraction",
        description: "P95 CI step duration grouped by Jive abstract package.",
        panelType: "bar",
        unit: "ms",
        sectionId: "sec-ci",
        tabId: "tab-ci-step",
        layout: { x: 6, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query: 'histogram_quantile(0.95, sum by (abstraction, le) (rate(ci_step_duration_bucket{job=~"cicd(/cicd)?"}[5m])))',
          legendFormat: "{{abstraction}}",
        },
      },

      // Section 2 — Tab 2: CI Timings by Repository (Stream 2, namespace = cicd)
      {
        id: "ci-duration-by-repo-step",
        title: "CI Step Avg Duration (ms) by Repository & Step",
        panelType: "line",
        unit: "ms",
        sectionId: "sec-ci",
        tabId: "tab-ci-repo",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query:
            'sum by (repository, step) (rate(ci_step_duration_sum{job=~"cicd(/cicd)?"}[5m])) / sum by (repository, step) (rate(ci_step_duration_count{job=~"cicd(/cicd)?"}[5m]))',
          legendFormat: "{{repository}} · {{step}}",
        },
      },
      {
        id: "ci-slowest-repo-abstraction",
        title: "CI Job P95 Duration (ms) by Repository & Abstraction",
        panelType: "hbar",
        unit: "ms",
        sectionId: "sec-ci",
        tabId: "tab-ci-repo",
        layout: { x: 6, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query: 'histogram_quantile(0.95, sum by (repository, abstraction, le) (rate(ci_job_duration_bucket{job=~"cicd(/cicd)?"}[5m])))',
          legendFormat: "{{repository}} ({{abstraction}})",
        },
      },

      // Section 3 — Tab 1: Workflow Wait & Input Time (Stream 3, namespace = workflows)
      {
        id: "workflow-step-wait-by-step",
        title: "Workflow Step Queue & Retry Wait P95 (ms) by Workflow & Step ID",
        description: "Time spent waiting in queue or retry per step, viewable by workflow and step_id.",
        panelType: "line",
        unit: "ms",
        sectionId: "sec-workflow",
        tabId: "tab-wf-wait",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query:
            'histogram_quantile(0.95, sum by (workflow, step_id, wait_kind, le) (rate(workflow_step_wait_duration_bucket{job=~"workflows(/workflows)?", wait_kind!="input"}[5m])))',
          legendFormat: "{{workflow}} · {{step_id}} ({{wait_kind}})",
        },
      },
      {
        id: "workflow-step-input-wait",
        title: "Workflow Input Wait Time P95 (ms) by Workflow & Step ID",
        description: "Time waiting on human or external input per step, viewable by workflow and step_id.",
        panelType: "bar",
        unit: "ms",
        sectionId: "sec-workflow",
        tabId: "tab-wf-wait",
        layout: { x: 6, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query:
            'histogram_quantile(0.95, sum by (workflow, step_id, le) (rate(workflow_step_wait_duration_bucket{job=~"workflows(/workflows)?", wait_kind="input"}[5m])))',
          legendFormat: "{{workflow}} · {{step_id}}",
        },
      },

      // Section 3 — Tab 2: Workflow Step Execution Time (Stream 3, namespace = workflows)
      {
        id: "workflow-step-duration-by-step",
        title: "Workflow Step Execution P95 (ms) by Workflow & Step ID",
        description: "Active execution duration on a step, viewable by workflow and step_id.",
        panelType: "line",
        unit: "ms",
        sectionId: "sec-workflow",
        tabId: "tab-wf-exec",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query: 'histogram_quantile(0.95, sum by (workflow, step_id, le) (rate(workflow_step_duration_bucket{job=~"workflows(/workflows)?"}[5m])))',
          legendFormat: "{{workflow}} · {{step_id}}",
        },
      },
      {
        id: "workflow-step-duration-breakdown",
        title: "Workflow Step Avg Execution Time (ms) by Workflow & Step ID",
        panelType: "hbar",
        unit: "ms",
        sectionId: "sec-workflow",
        tabId: "tab-wf-exec",
        layout: { x: 6, y: 0, w: 6, h: 6 },
        query: {
          kind: "promql",
          query:
            'sum by (workflow, step_id) (rate(workflow_step_duration_sum{job=~"workflows(/workflows)?"}[5m])) / sum by (workflow, step_id) (rate(workflow_step_duration_count{job=~"workflows(/workflows)?"}[5m]))',
          legendFormat: "{{workflow}} · {{step_id}}",
        },
      },
    ],
  };
}
