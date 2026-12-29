import { Option } from "effect";
import type { MetricBatchItem } from "jive-resource-provider-observability";

export interface ConvexUsageReading {
  readonly metric: string;
  readonly unit: string;
  readonly currentMonth: number;
}

export interface PreviousDeploymentSnapshot {
  readonly month: number;
  readonly sampledAt: number;
  readonly metrics: Readonly<Record<string, number>>;
}

export interface DeploymentUsageSnapshotInput {
  readonly sampledAt: number;
  readonly deployment: string;
  readonly project: string;
  readonly organization: string;
  readonly environment: string;
  readonly seedStatus: string;
  readonly metrics: ReadonlyArray<ConvexUsageReading>;
  readonly maybePrevious: Option.Option<PreviousDeploymentSnapshot>;
}

interface CanonicalConvexMetric {
  readonly stem: string;
  readonly unit: string;
}

/**
 * Canonical Maple/OTLP metric stems and units for Convex Deployment API `get_current_usage` keys.
 * Every known Convex usage metric maps to a deterministic `jive.convex.<metric>` stem so dashboards
 * and alerts stay stable across deployments.
 */
export const KNOWN_CONVEX_METRICS: Readonly<Record<string, CanonicalConvexMetric>> = {
  databaseIoGb: { stem: "jive.convex.database_io_gb", unit: "GB" },
  functionCalls: { stem: "jive.convex.function_calls", unit: "calls" },
  dataEgressGb: { stem: "jive.convex.data_egress_gb", unit: "GB" },
  queryMutationComputeGbHours: { stem: "jive.convex.query_mutation_compute_gb_hours", unit: "GB-h" },
  actionComputeConvexGbHours: { stem: "jive.convex.action_compute_convex_gb_hours", unit: "GB-h" },
  actionComputeCpuGbHours: { stem: "jive.convex.action_compute_cpu_gb_hours", unit: "GB-h" },
  actionComputeNodeJsGbHours: { stem: "jive.convex.action_compute_node_js_gb_hours", unit: "GB-h" },
  searchQueryGb: { stem: "jive.convex.search_query_gb", unit: "GB" },
  aiGatewayCostDollars: { stem: "jive.convex.ai_gateway_cost_dollars", unit: "USD" },
};

const HOUR_MS = 3_600_000;

/** Start of the UTC calendar month (epoch milliseconds) containing `timestampMs`. */
export function utcMonthStart(timestampMs: number): number {
  const date = new Date(timestampMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

/** Converts a camelCase or PascalCase Convex metric key to a canonical `jive.convex.<snake_case>` stem. */
export function normalizeConvexMetric(metric: string, fallbackUnit: string): CanonicalConvexMetric {
  const maybeKnown = Option.fromUndefinedOr(KNOWN_CONVEX_METRICS[metric]);
  if (Option.isSome(maybeKnown)) return maybeKnown.value;
  const snake = metric
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return {
    stem: `jive.convex.${snake === "" ? "unknown" : snake}`,
    unit: fallbackUnit === "" ? "1" : fallbackUnit,
  };
}

/**
 * Computes the per-interval usage delta between a prior snapshot and the current reading.
 *
 * - First-ever snapshot for a deployment returns `None` so bootstrapping never emits a bogus spike.
 * - Within the same UTC calendar month, delta is `max(0, current - previous)` (clamped at 0 if Convex
 *   revises a backfill estimate downward).
 * - Across a UTC calendar month rollover (`currentMonth > previous.month`), Convex resets `current_month`
 *   to 0 at 00:00 UTC on day 1, so the new month's delta is `max(0, current)`.
 * - Out-of-order or duplicate timestamps (`sampledAt <= previous.sampledAt`) return `None`.
 */
export function computeIntervalDelta(input: {
  readonly metric: string;
  readonly currentValue: number;
  readonly currentMonthStart: number;
  readonly sampledAt: number;
  readonly maybePrevious: Option.Option<PreviousDeploymentSnapshot>;
}): Option.Option<{ readonly delta: number; readonly elapsedMs: number }> {
  if (Option.isNone(input.maybePrevious)) return Option.none();
  const previous = input.maybePrevious.value;
  const elapsedMs = input.sampledAt - previous.sampledAt;
  if (elapsedMs <= 0) return Option.none();
  if (input.currentMonthStart > previous.month) {
    return Option.some({ delta: Math.max(0, input.currentValue), elapsedMs });
  }
  if (input.currentMonthStart < previous.month) {
    return Option.none();
  }
  const maybePrevValue = Option.fromUndefinedOr(previous.metrics[input.metric]);
  if (Option.isNone(maybePrevValue)) return Option.none();
  return Option.some({ delta: Math.max(0, input.currentValue - maybePrevValue.value), elapsedMs });
}

/**
 * Produces Maple OTLP `MetricBatchItem` entries for one Convex deployment's usage snapshot:
 * - `<stem>.monthly_total` (`gauge`): cumulative UTC calendar-month total
 * - `<stem>.interval_delta` (`counter`, delta temporality): non-negative increment since previous sample
 * - `<stem>.rate_per_hour` (`gauge`): instantaneous burn rate (`delta / elapsedHours`) for spike alerting
 *
 * Every data point carries `deployment`, `project`, `organization`, `environment`, and `seed_status`.
 */
export function computeDeploymentMetricBatch(input: DeploymentUsageSnapshotInput): Array<MetricBatchItem> {
  const currentMonthStart = utcMonthStart(input.sampledAt);
  const attributes: Record<string, string> = {
    deployment: input.deployment,
    project: input.project,
    organization: input.organization,
    environment: input.environment,
    seed_status: input.seedStatus,
  };
  const items: Array<MetricBatchItem> = [];
  for (const reading of input.metrics) {
    if (!Number.isFinite(reading.currentMonth)) continue;
    const { stem, unit } = normalizeConvexMetric(reading.metric, reading.unit);
    items.push({
      name: `${stem}.monthly_total`,
      unit,
      samples: [{ timestamp: input.sampledAt, value: reading.currentMonth, kind: "gauge", attributes }],
    });
    const maybeDelta = computeIntervalDelta({
      metric: reading.metric,
      currentValue: reading.currentMonth,
      currentMonthStart,
      sampledAt: input.sampledAt,
      maybePrevious: input.maybePrevious,
    });
    if (Option.isSome(maybeDelta)) {
      const { delta, elapsedMs } = maybeDelta.value;
      const ratePerHour = delta / (elapsedMs / HOUR_MS);
      items.push({
        name: `${stem}.interval_delta`,
        unit,
        samples: [{ timestamp: input.sampledAt, value: delta, kind: "counter", attributes }],
      });
      items.push({
        name: `${stem}.rate_per_hour`,
        unit: `${unit}/h`,
        samples: [{ timestamp: input.sampledAt, value: ratePerHour, kind: "gauge", attributes }],
      });
    }
  }
  return items;
}

/** Converts an array of `ConvexUsageReading` items into the stored `metrics` record for O(1) delta lookup. */
export function metricsRecordOf(readings: ReadonlyArray<ConvexUsageReading>): Record<string, number> {
  const record: Record<string, number> = {};
  for (const reading of readings) {
    if (Number.isFinite(reading.currentMonth)) {
      record[reading.metric] = reading.currentMonth;
    }
  }
  return record;
}

/** Builds scrape-health metrics so unavailable deployments surface visibly in Maple. */
export function buildScrapeHealthMetrics(input: {
  readonly sampledAt: number;
  readonly organization: string;
  readonly okCount: number;
  readonly errorCount: number;
}): Array<MetricBatchItem> {
  return [
    {
      name: "jive.convex.scrape.deployments_total",
      unit: "1",
      samples: [
        { timestamp: input.sampledAt, value: input.okCount, kind: "gauge", attributes: { organization: input.organization, status: "ok" } },
        { timestamp: input.sampledAt, value: input.errorCount, kind: "gauge", attributes: { organization: input.organization, status: "error" } },
      ],
    },
  ];
}
