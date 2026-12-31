import {
  componentsGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type FunctionReference,
  type GenericActionCtx,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v } from "convex/values";
import { Array as Arr, Option, Predicate, Schema } from "effect";
import type {
  DashboardChanges,
  DashboardResource,
  DashboardSpec,
  MetricBatchItem,
  MonitorChanges,
  MonitorResource,
  MonitorSpec,
} from "jive-resource-provider-observability";
import {
  buildScrapeHealthMetrics,
  computeDeploymentMetricBatch,
  metricsRecordOf,
  utcMonthStart,
  type PreviousDeploymentSnapshot,
} from "./convexTelemetryModel";
import { organization } from "./installed";
import { hashDashboardSpec, JIVE_OBSERVABILITY_DASHBOARD_KEY, managedObservabilityDashboards, type ManagedDashboardSpec } from "./observabilityDashboardSpec";
import { hashMonitorSpec, managedObservabilityMonitors, type ManagedMonitorSpec } from "./observabilityMonitorSpec";
import { internalReference } from "./references";
import type schema from "./schema";

type Model = DataModelFromSchemaDefinition<typeof schema>;
const internalQuery: QueryBuilder<Model, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric;
const internalAction: ActionBuilder<Model, "internal"> = internalActionGeneric;

const CONVEX_MOUNT = "backendHostConvex";
const MAPLE_MOUNT = "maple";
const TELEMETRY_HOLDER_PREFIX = "system:convex-telemetry";

const encodeNullableUrl = Schema.encodeSync(Schema.Struct({ url: Schema.OptionFromNullOr(Schema.String) }));

const StoredSnapshotAnswer = Schema.Union([
  Schema.Struct({
    found: Schema.Literal(true),
    month: Schema.Number,
    sampledAt: Schema.Number,
    metrics: Schema.Record(Schema.String, Schema.Number),
  }),
  Schema.Struct({ found: Schema.Literal(false) }),
]);

const StoredDashboardAnswer = Schema.Union([
  Schema.Struct({
    found: Schema.Literal(true),
    key: Schema.String,
    namespace: Schema.String,
    dashboardId: Schema.String,
    immutableId: Schema.String,
    version: Schema.Number,
    url: Schema.OptionFromNullOr(Schema.String),
    specHash: Schema.OptionFromOptionalKey(Schema.String),
    syncedAt: Schema.Number,
  }),
  Schema.Struct({ found: Schema.Literal(false) }),
]);

const StoredMonitorAnswer = Schema.Union([
  Schema.Struct({
    found: Schema.Literal(true),
    key: Schema.String,
    namespace: Schema.String,
    monitorId: Schema.String,
    immutableId: Schema.String,
    url: Schema.OptionFromNullOr(Schema.String),
    specHash: Schema.String,
    syncedAt: Schema.Number,
  }),
  Schema.Struct({ found: Schema.Literal(false) }),
]);

const ConvexUsageReadingSchema = Schema.Struct({
  metric: Schema.String,
  unit: Schema.String,
  currentMonth: Schema.Number,
});

const TeamDeploymentUsageSchema = Schema.Struct({
  deployment: Schema.String,
  project: Schema.String,
  organization: Schema.String,
  environment: Schema.String,
  deploymentUrl: Schema.String,
  usage: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("measured"),
      seedStatus: Schema.String,
      metrics: Schema.Array(ConvexUsageReadingSchema),
    }),
    Schema.Struct({
      status: Schema.Literal("unavailable"),
      reason: Schema.String,
    }),
  ]),
});

const TeamUsageAnswerSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("measured"),
    team: Schema.OptionFromOptionalKey(Schema.Number),
    sampledAt: Schema.Number,
    deployments: Schema.Array(TeamDeploymentUsageSchema),
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: Schema.String,
  }),
]);

type TeamDeploymentUsage = typeof TeamDeploymentUsageSchema.Type;

interface ConnectedAccount {
  readonly connection: string;
}

interface ConvexComponent {
  connection: {
    forOrganization: FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<ConnectedAccount>>;
  };
  usage: {
    teamUsage: FunctionReference<"action", "internal", { connection: string; organization: string }, unknown>;
  };
}

interface MapleGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

interface MapleCaller {
  readonly holder: string;
  readonly organization: string;
}

interface MapleComponent {
  connection: {
    forOrganization: FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<ConnectedAccount>>;
    allow: FunctionReference<"mutation", "internal", { connection: string; organization: string; holder: string; grants: Array<MapleGrant> }, unknown>;
  };
  metrics: {
    ingestBatch: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: MapleCaller; id: string; metrics: Array<MetricBatchItem> },
      { readonly status: "accepted"; readonly count: number } | { readonly status: "refused"; readonly reason: string }
    >;
  };
  dashboards: {
    list: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: MapleCaller; parent: { namespace: string } },
      { readonly status: "listed"; readonly resources: ReadonlyArray<DashboardResource> } | { readonly status: "refused"; readonly reason: string }
    >;
    create: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: MapleCaller; spec: DashboardSpec },
      { readonly status: "ready"; readonly resource: DashboardResource } | { readonly status: "refused"; readonly reason: string }
    >;
    update: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: MapleCaller; id: string; changes: DashboardChanges },
      | { readonly status: "ready"; readonly resource: DashboardResource }
      | { readonly status: "missing" }
      | { readonly status: "refused"; readonly reason: string }
    >;
  };
  monitors: {
    list: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: MapleCaller; parent: { namespace: string } },
      { readonly status: "listed"; readonly resources: ReadonlyArray<MonitorResource> } | { readonly status: "refused"; readonly reason: string }
    >;
    create: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: MapleCaller; spec: MonitorSpec },
      { readonly status: "ready"; readonly resource: MonitorResource } | { readonly status: "refused"; readonly reason: string }
    >;
    update: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: MapleCaller; id: string; changes: MonitorChanges },
      | { readonly status: "ready"; readonly resource: MonitorResource }
      | { readonly status: "missing" }
      | { readonly status: "refused"; readonly reason: string }
    >;
  };
}

const isConvexComponent = (component: unknown): component is ConvexComponent => Predicate.isNotNullish(component);
const isMapleComponent = (component: unknown): component is MapleComponent => Predicate.isNotNullish(component);

const convexComponent = (): Option.Option<ConvexComponent> =>
  Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[CONVEX_MOUNT]), isConvexComponent);
const mapleComponent = (): Option.Option<MapleComponent> => Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[MAPLE_MOUNT]), isMapleComponent);

/** O(1) indexed lookup of a deployment's last emitted usage snapshot. */
export const previousSnapshot = internalQuery({
  args: { deployment: v.string() },
  returns: v.union(
    v.object({
      found: v.literal(true),
      month: v.number(),
      sampledAt: v.number(),
      metrics: v.record(v.string(), v.number()),
    }),
    v.object({ found: v.literal(false) }),
  ),
  handler: async (ctx, args) => {
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("convexUsageSnapshots")
        .withIndex("by_deployment", (q) => q.eq("deployment", args.deployment))
        .unique(),
    );
    return Option.match(maybeRow, {
      onNone: () => ({ found: false as const }),
      onSome: ({ month, sampledAt, metrics }) => ({ found: true as const, month, sampledAt, metrics }),
    });
  },
});

/** O(1) indexed upsert of a deployment's latest emitted usage snapshot; discards stale timestamps. */
export const recordSnapshot = internalMutation({
  args: {
    deployment: v.string(),
    project: v.string(),
    organization: v.string(),
    environment: v.string(),
    month: v.number(),
    sampledAt: v.number(),
    seedStatus: v.string(),
    metrics: v.record(v.string(), v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeExisting = Option.fromNullOr(
      await ctx.db
        .query("convexUsageSnapshots")
        .withIndex("by_deployment", (q) => q.eq("deployment", args.deployment))
        .unique(),
    );
    if (Option.isSome(maybeExisting)) {
      if (maybeExisting.value.sampledAt > args.sampledAt) return;
      await ctx.db.patch(maybeExisting.value._id, args);
      return;
    }
    await ctx.db.insert("convexUsageSnapshots", args);
  },
});

/** O(1) indexed lookup of a synced Maple observability dashboard record. */
export const storedDashboard = internalQuery({
  args: { key: v.string() },
  returns: v.union(
    v.object({
      found: v.literal(true),
      key: v.string(),
      namespace: v.string(),
      dashboardId: v.string(),
      immutableId: v.string(),
      version: v.number(),
      url: v.union(v.string(), v.null()),
      specHash: v.optional(v.string()),
      syncedAt: v.number(),
    }),
    v.object({ found: v.literal(false) }),
  ),
  handler: async (ctx, args) => {
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("observabilityDashboards")
        .withIndex("by_key", (q) => q.eq("key", args.key))
        .unique(),
    );
    return Option.match(maybeRow, {
      onNone: () => ({ found: false as const }),
      onSome: (row) => ({
        found: true as const,
        key: row.key,
        namespace: row.namespace,
        dashboardId: row.dashboardId,
        immutableId: row.immutableId,
        version: row.version,
        ...encodeNullableUrl({ url: Option.fromNullOr(row.url) }),
        ...Option.match(Option.fromUndefinedOr(row.specHash), { onNone: () => ({}), onSome: (specHash) => ({ specHash }) }),
        syncedAt: row.syncedAt,
      }),
    });
  },
});

/** O(1) indexed upsert of a synced Maple observability dashboard record. */
export const recordDashboard = internalMutation({
  args: {
    key: v.string(),
    namespace: v.string(),
    dashboardId: v.string(),
    immutableId: v.string(),
    version: v.number(),
    url: v.union(v.string(), v.null()),
    specHash: v.string(),
    syncedAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeExisting = Option.fromNullOr(
      await ctx.db
        .query("observabilityDashboards")
        .withIndex("by_key", (q) => q.eq("key", args.key))
        .unique(),
    );
    if (Option.isSome(maybeExisting)) {
      await ctx.db.patch(maybeExisting.value._id, args);
      return;
    }
    await ctx.db.insert("observabilityDashboards", args);
  },
});

/** O(1) indexed lookup of a synced Maple observability monitor record. */
export const storedMonitor = internalQuery({
  args: { key: v.string() },
  returns: v.union(
    v.object({
      found: v.literal(true),
      key: v.string(),
      namespace: v.string(),
      monitorId: v.string(),
      immutableId: v.string(),
      url: v.union(v.string(), v.null()),
      specHash: v.string(),
      syncedAt: v.number(),
    }),
    v.object({ found: v.literal(false) }),
  ),
  handler: async (ctx, args) => {
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("observabilityMonitors")
        .withIndex("by_key", (q) => q.eq("key", args.key))
        .unique(),
    );
    return Option.match(maybeRow, {
      onNone: () => ({ found: false as const }),
      onSome: (row) => ({
        found: true as const,
        key: row.key,
        namespace: row.namespace,
        monitorId: row.monitorId,
        immutableId: row.immutableId,
        ...encodeNullableUrl({ url: Option.fromNullOr(row.url) }),
        specHash: row.specHash,
        syncedAt: row.syncedAt,
      }),
    });
  },
});

/** O(1) indexed upsert of a synced Maple observability monitor record. */
export const recordMonitor = internalMutation({
  args: {
    key: v.string(),
    namespace: v.string(),
    monitorId: v.string(),
    immutableId: v.string(),
    url: v.union(v.string(), v.null()),
    specHash: v.string(),
    syncedAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeExisting = Option.fromNullOr(
      await ctx.db
        .query("observabilityMonitors")
        .withIndex("by_key", (q) => q.eq("key", args.key))
        .unique(),
    );
    if (Option.isSome(maybeExisting)) {
      await ctx.db.patch(maybeExisting.value._id, args);
      return;
    }
    await ctx.db.insert("observabilityMonitors", args);
  },
});

/**
 * Runs one Maple connector action under a fresh single-call holder granted only the minimal permission
 * required for that operation, always revoking the grant (`grants: []`) in `finally`.
 */
async function withMapleGrant<A>(
  ctx: Pick<GenericActionCtx<Model>, "runMutation">,
  input: {
    readonly maple: MapleComponent;
    readonly connection: string;
    readonly operation: string;
    readonly grant: MapleGrant;
  },
  run: (caller: MapleCaller) => Promise<A>,
): Promise<A> {
  const holder = `${TELEMETRY_HOLDER_PREFIX}:${input.operation}:${crypto.randomUUID()}`;
  const allow = (grants: Array<MapleGrant>) =>
    ctx.runMutation(input.maple.connection.allow, {
      connection: input.connection,
      organization,
      holder,
      grants,
    });
  await allow([input.grant]);
  try {
    return await run({ holder, organization });
  } finally {
    try {
      await allow([]);
    } catch {
      // The holder embeds a single-use UUID not shared with any other call, so the action outcome stands.
    }
  }
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface CandidateDeploymentUsage {
  readonly isTeamWide: boolean;
  readonly sampledAt: number;
  readonly entry: TeamDeploymentUsage;
}

const shouldReplaceDeploymentReading = (existing: CandidateDeploymentUsage, incoming: CandidateDeploymentUsage): boolean => {
  if (existing.entry.usage.status !== incoming.entry.usage.status) {
    return incoming.entry.usage.status === "measured";
  }
  if (existing.isTeamWide !== incoming.isTeamWide) {
    return incoming.isTeamWide;
  }
  return incoming.sampledAt > existing.sampledAt;
};

/**
 * Durable scheduled emitter: reads current-month Convex usage across every active Convex connection
 * for the organization (both team-wide accounts and single-deployment `deployment-key` connections),
 * deduplicates by deployment name preferring team-wide readings, and emits monthly totals,
 * per-interval deltas, and hourly burn rates to Maple via `jive-connector-maple`.
 *
 * Strictly fail-open per connection and overall: never throws if Convex or Maple is unconnected or
 * unreachable. Snapshots advance only after Maple accepts the batch so transient Maple outages never
 * lose deltas.
 */
export const collectAndEmit = internalAction({
  args: {},
  returns: v.union(
    v.object({
      status: v.literal("emitted"),
      deploymentsMeasured: v.number(),
      deploymentsUnavailable: v.number(),
      samplesAccepted: v.number(),
    }),
    v.object({
      status: v.literal("skipped"),
      reason: v.string(),
    }),
    v.object({
      status: v.literal("failedOpen"),
      reason: v.string(),
    }),
  ),
  handler: async (ctx) => {
    const maybeConvex = convexComponent();
    const maybeMaple = mapleComponent();
    if (Option.isNone(maybeConvex) || Option.isNone(maybeMaple)) {
      return { status: "skipped" as const, reason: "Convex or Maple connector component is not mounted." };
    }
    const convex = maybeConvex.value;
    const maple = maybeMaple.value;

    try {
      const convexAccounts = await ctx.runQuery(convex.connection.forOrganization, { organization });
      if (convexAccounts.length === 0) {
        return { status: "skipped" as const, reason: "No active Convex connection for this organization." };
      }
      const mapleAccounts = await ctx.runQuery(maple.connection.forOrganization, { organization });
      const maybeMapleConnection = Option.map(Arr.head(mapleAccounts), ({ connection }) => connection);
      if (Option.isNone(maybeMapleConnection)) {
        return { status: "skipped" as const, reason: "No active Maple connection for this organization." };
      }

      const byDeployment = new Map<string, CandidateDeploymentUsage>();
      const connectionFailures: Array<string> = [];
      let successfulConnections = 0;
      let latestSampledAt = 0;

      for (const { connection } of convexAccounts) {
        try {
          const rawAnswer = await ctx.runAction(convex.usage.teamUsage, {
            connection,
            organization,
          });
          const maybeAnswer = Schema.decodeUnknownOption(TeamUsageAnswerSchema)(rawAnswer);
          if (Option.isNone(maybeAnswer)) {
            connectionFailures.push("Convex usage read returned an unexpected response.");
            continue;
          }
          const answer = maybeAnswer.value;
          if (answer.status === "refused") {
            connectionFailures.push(`Convex usage read refused: ${answer.reason}`);
            continue;
          }
          successfulConnections += 1;
          if (answer.sampledAt > latestSampledAt) {
            latestSampledAt = answer.sampledAt;
          }
          const isTeamWide = Option.isSome(answer.team);
          for (const entry of answer.deployments) {
            const incoming: CandidateDeploymentUsage = { isTeamWide, sampledAt: answer.sampledAt, entry };
            const maybeExisting = Option.fromUndefinedOr(byDeployment.get(entry.deployment));
            if (Option.isNone(maybeExisting) || shouldReplaceDeploymentReading(maybeExisting.value, incoming)) {
              byDeployment.set(entry.deployment, incoming);
            }
          }
        } catch (error) {
          connectionFailures.push(`Convex usage read failed: ${reasonOf(error)}`);
        }
      }

      if (successfulConnections === 0) {
        const reason = Option.getOrElse(Arr.head(connectionFailures), () => "Convex usage read failed.");
        return {
          status: "failedOpen" as const,
          reason: connectionFailures.length > 1 ? connectionFailures.join("; ") : reason,
        };
      }

      const batch: Array<MetricBatchItem> = [];
      const toRecord: Array<{
        readonly deployment: string;
        readonly project: string;
        readonly organization: string;
        readonly environment: string;
        readonly month: number;
        readonly sampledAt: number;
        readonly seedStatus: string;
        readonly metrics: Record<string, number>;
      }> = [];

      let okCount = 0;
      let errorCount = connectionFailures.length;
      for (const { sampledAt, entry } of byDeployment.values()) {
        if (entry.usage.status === "unavailable") {
          errorCount += 1;
          continue;
        }
        const month = utcMonthStart(sampledAt);
        okCount += 1;
        const previousRaw = await ctx.runQuery(internalReference<"query">("convexTelemetry:previousSnapshot"), {
          deployment: entry.deployment,
        });
        const maybePrevious: Option.Option<PreviousDeploymentSnapshot> = Option.flatMap(
          Schema.decodeUnknownOption(StoredSnapshotAnswer)(previousRaw),
          (answer) => (answer.found ? Option.some({ month: answer.month, sampledAt: answer.sampledAt, metrics: answer.metrics }) : Option.none()),
        );
        batch.push(
          ...computeDeploymentMetricBatch({
            sampledAt,
            deployment: entry.deployment,
            project: entry.project,
            organization: entry.organization,
            environment: entry.environment,
            seedStatus: entry.usage.seedStatus,
            metrics: entry.usage.metrics,
            maybePrevious,
          }),
        );
        toRecord.push({
          deployment: entry.deployment,
          project: entry.project,
          organization: entry.organization,
          environment: entry.environment,
          month,
          sampledAt,
          seedStatus: entry.usage.seedStatus,
          metrics: metricsRecordOf(entry.usage.metrics),
        });
      }

      batch.push(...buildScrapeHealthMetrics({ sampledAt: latestSampledAt, organization, okCount, errorCount }));

      const ingested = await withMapleGrant(
        ctx,
        {
          maple,
          connection: maybeMapleConnection.value,
          operation: "ingest",
          grant: { resourceType: "metric", instance: organization, permission: "ingest" },
        },
        (caller) =>
          ctx.runAction(maple.metrics.ingestBatch, {
            connection: maybeMapleConnection.value,
            caller,
            id: organization,
            metrics: batch,
          }),
      );
      if (ingested.status === "refused") {
        return { status: "failedOpen" as const, reason: `Maple ingest refused: ${ingested.reason}` };
      }

      // Advance snapshots only after Maple accepts the batch so transient outages preserve exact deltas.
      for (const snapshot of toRecord) {
        await ctx.runMutation(internalReference<"mutation">("convexTelemetry:recordSnapshot"), snapshot);
      }

      return {
        status: "emitted" as const,
        deploymentsMeasured: okCount,
        deploymentsUnavailable: errorCount,
        samplesAccepted: ingested.count,
      };
    } catch (error) {
      return { status: "failedOpen" as const, reason: `Convex telemetry export failed open: ${reasonOf(error)}` };
    }
  },
});

type DashboardSyncOutcome =
  | {
      readonly key: string;
      readonly namespace: string;
      readonly status: "synced";
      readonly action: "created" | "updated" | "unchanged";
      readonly dashboardId: string;
      readonly immutableId: string;
      readonly version: number;
      readonly maybeUrl: Option.Option<string>;
    }
  | {
      readonly key: string;
      readonly namespace: string;
      readonly status: "failedOpen";
      readonly reason: string;
    };

const dashboardSyncOutcomeValidator = v.union(
  v.object({
    key: v.string(),
    namespace: v.string(),
    status: v.literal("synced"),
    action: v.union(v.literal("created"), v.literal("updated"), v.literal("unchanged")),
    dashboardId: v.string(),
    immutableId: v.string(),
    version: v.number(),
    url: v.union(v.string(), v.null()),
  }),
  v.object({
    key: v.string(),
    namespace: v.string(),
    status: v.literal("failedOpen"),
    reason: v.string(),
  }),
);

function changesFromSpec(spec: DashboardSpec, expectedVersion: number): DashboardChanges {
  return {
    name: spec.name,
    ...Option.match(Option.fromUndefinedOr(spec.description), { onNone: () => ({}), onSome: (description) => ({ description }) }),
    ...Option.match(Option.fromUndefinedOr(spec.tags), { onNone: () => ({}), onSome: (tags) => ({ tags }) }),
    ...Option.match(Option.fromUndefinedOr(spec.timeRange), { onNone: () => ({}), onSome: (timeRange) => ({ timeRange }) }),
    ...Option.match(Option.fromUndefinedOr(spec.refreshIntervalSeconds), {
      onNone: () => ({}),
      onSome: (refreshIntervalSeconds) => ({ refreshIntervalSeconds }),
    }),
    ...Option.match(Option.fromUndefinedOr(spec.sections), { onNone: () => ({}), onSome: (sections) => ({ sections }) }),
    ...Option.match(Option.fromUndefinedOr(spec.variables), { onNone: () => ({}), onSome: (variables) => ({ variables }) }),
    widgets: spec.widgets,
    expectedVersion,
  };
}

/**
 * Reconciles one declared Maple dashboard against `observabilityDashboards` by `specHash`.
 *
 * Skips all Maple API calls when the stored `specHash` and `namespace` match the current spec.
 * Never throws; any refusal (including `"Dashboards isn't enabled on this connection"`) or network
 * failure returns `failedOpen` after revoking its single-call ephemeral grant.
 */
async function reconcileOneDashboard(
  ctx: Pick<GenericActionCtx<Model>, "runQuery" | "runMutation" | "runAction">,
  input: {
    readonly maple: MapleComponent;
    readonly connection: string;
    readonly entry: ManagedDashboardSpec;
  },
): Promise<DashboardSyncOutcome> {
  const { maple, connection, entry } = input;
  const { key, tag, spec } = entry;
  const namespace = spec.namespace;

  try {
    const specHash = await hashDashboardSpec(spec);
    const storedRaw = await ctx.runQuery(internalReference<"query">("convexTelemetry:storedDashboard"), { key });
    const maybeStored = Option.flatMap(Schema.decodeUnknownOption(StoredDashboardAnswer)(storedRaw), (answer) =>
      answer.found ? Option.some(answer) : Option.none(),
    );

    if (Option.isSome(maybeStored) && maybeStored.value.namespace === namespace && Option.exists(maybeStored.value.specHash, (hash) => hash === specHash)) {
      return {
        key,
        namespace,
        status: "synced",
        action: "unchanged",
        dashboardId: maybeStored.value.dashboardId,
        immutableId: maybeStored.value.immutableId,
        version: maybeStored.value.version,
        maybeUrl: maybeStored.value.url,
      };
    }

    const persist = async (resource: DashboardResource, action: "created" | "updated"): Promise<DashboardSyncOutcome> => {
      const maybeUrl = Option.fromNullOr(resource.url);
      await ctx.runMutation(internalReference<"mutation">("convexTelemetry:recordDashboard"), {
        key,
        namespace,
        dashboardId: resource.id,
        immutableId: resource.immutableId,
        version: resource.version,
        ...encodeNullableUrl({ url: maybeUrl }),
        specHash,
        syncedAt: Date.now(),
      });
      return {
        key,
        namespace,
        status: "synced",
        action,
        dashboardId: resource.id,
        immutableId: resource.immutableId,
        version: resource.version,
        maybeUrl,
      };
    };

    if (Option.isSome(maybeStored) && maybeStored.value.namespace === namespace) {
      const storedId = maybeStored.value.dashboardId;
      const storedVersion = maybeStored.value.version;
      const updated = await withMapleGrant(
        ctx,
        {
          maple,
          connection,
          operation: "dashboard-update",
          grant: { resourceType: "dashboard", instance: storedId, permission: "write" },
        },
        (caller) =>
          ctx.runAction(maple.dashboards.update, {
            connection,
            caller,
            id: storedId,
            changes: changesFromSpec(spec, storedVersion),
          }),
      );
      if (updated.status === "ready") return await persist(updated.resource, "updated");
      if (updated.status === "refused" && !updated.reason.includes("version changed concurrently")) {
        return { key, namespace, status: "failedOpen", reason: `Maple dashboard update refused: ${updated.reason}` };
      }
      // `missing` or optimistic-concurrency conflict falls through to tag-based list/update reconciliation below.
    }

    // jive-abstract-connector's `list` handler requires EVERY_INSTANCE ("*") with read permission;
    // this grant is strictly read-only (never "*" write) and revoked immediately in `finally`.
    const listed = await withMapleGrant(
      ctx,
      {
        maple,
        connection,
        operation: "dashboard-list",
        grant: { resourceType: "dashboard", instance: "*", permission: "read" },
      },
      (caller) =>
        ctx.runAction(maple.dashboards.list, {
          connection,
          caller,
          parent: { namespace },
        }),
    );
    if (listed.status === "refused") {
      return { key, namespace, status: "failedOpen", reason: `Maple dashboard list refused: ${listed.reason}` };
    }
    const maybeExisting = Arr.findFirst(listed.resources, (dashboard) => dashboard.tags.includes(tag));
    if (Option.isSome(maybeExisting)) {
      const existingId = maybeExisting.value.id;
      const existingVersion = maybeExisting.value.version;
      const updated = await withMapleGrant(
        ctx,
        {
          maple,
          connection,
          operation: "dashboard-update",
          grant: { resourceType: "dashboard", instance: existingId, permission: "write" },
        },
        (caller) =>
          ctx.runAction(maple.dashboards.update, {
            connection,
            caller,
            id: existingId,
            changes: changesFromSpec(spec, existingVersion),
          }),
      );
      if (updated.status === "ready") return await persist(updated.resource, "updated");
      return {
        key,
        namespace,
        status: "failedOpen",
        reason: updated.status === "refused" ? `Maple dashboard update refused: ${updated.reason}` : "Maple dashboard disappeared during update.",
      };
    }

    const created = await withMapleGrant(
      ctx,
      {
        maple,
        connection,
        operation: "dashboard-create",
        grant: { resourceType: "dashboard", instance: namespace, permission: "write" },
      },
      (caller) =>
        ctx.runAction(maple.dashboards.create, {
          connection,
          caller,
          spec,
        }),
    );
    if (created.status === "refused") {
      return { key, namespace, status: "failedOpen", reason: `Maple dashboard create refused: ${created.reason}` };
    }
    return await persist(created.resource, "created");
  } catch (error) {
    return { key, namespace, status: "failedOpen", reason: `Maple dashboard sync failed open: ${reasonOf(error)}` };
  }
}

/**
 * Durable scheduled reconciler: idempotently creates or updates every declared Maple observability
 * dashboard (`cicd-pipeline-metrics` and `jive-observability`) when its `specHash` changes.
 *
 * Strictly fail-open: never throws if Maple is unconnected, unreachable, or lacks the
 * `observability.dashboard` resource enabled on the connection.
 */
export const syncDashboards = internalAction({
  args: {},
  returns: v.union(
    v.object({
      status: v.literal("reconciled"),
      dashboards: v.array(dashboardSyncOutcomeValidator),
    }),
    v.object({
      status: v.literal("skipped"),
      reason: v.string(),
    }),
    v.object({
      status: v.literal("failedOpen"),
      reason: v.string(),
    }),
  ),
  handler: async (ctx) => {
    const maybeMaple = mapleComponent();
    if (Option.isNone(maybeMaple)) {
      return { status: "skipped" as const, reason: "Maple connector component is not mounted." };
    }
    const maple = maybeMaple.value;

    try {
      const mapleAccounts = await ctx.runQuery(maple.connection.forOrganization, { organization });
      const maybeMapleConnection = Option.map(Arr.head(mapleAccounts), ({ connection }) => connection);
      if (Option.isNone(maybeMapleConnection)) {
        return { status: "skipped" as const, reason: "No active Maple connection for this organization." };
      }
      const connection = maybeMapleConnection.value;
      const encodeOutcome = (outcome: DashboardSyncOutcome) =>
        outcome.status === "failedOpen"
          ? outcome
          : {
              key: outcome.key,
              namespace: outcome.namespace,
              status: outcome.status,
              action: outcome.action,
              dashboardId: outcome.dashboardId,
              immutableId: outcome.immutableId,
              version: outcome.version,
              ...encodeNullableUrl({ url: outcome.maybeUrl }),
            };
      const dashboards = [];
      for (const entry of managedObservabilityDashboards(organization)) {
        dashboards.push(encodeOutcome(await reconcileOneDashboard(ctx, { maple, connection, entry })));
      }
      return { status: "reconciled" as const, dashboards };
    } catch (error) {
      return { status: "failedOpen" as const, reason: `Maple dashboard reconciliation failed open: ${reasonOf(error)}` };
    }
  },
});

/**
 * Idempotently creates or updates one declared Maple dashboard by logical key (defaulting to
 * `jive-observability`) via `jive-connector-maple`.
 *
 * Strictly fail-open: never throws if Maple is unconnected or unreachable. Skips no-op updates when
 * `specHash` is unchanged and discovers existing dashboards by tag before creating.
 */
export const syncDashboard = internalAction({
  args: { key: v.optional(v.string()) },
  returns: v.union(
    v.object({
      status: v.literal("synced"),
      action: v.union(v.literal("created"), v.literal("updated"), v.literal("unchanged")),
      dashboardId: v.string(),
      immutableId: v.string(),
      version: v.number(),
      url: v.union(v.string(), v.null()),
    }),
    v.object({
      status: v.literal("skipped"),
      reason: v.string(),
    }),
    v.object({
      status: v.literal("failedOpen"),
      reason: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    const maybeMaple = mapleComponent();
    if (Option.isNone(maybeMaple)) {
      return { status: "skipped" as const, reason: "Maple connector component is not mounted." };
    }
    const maple = maybeMaple.value;
    const requestedKey = Option.getOrElse(Option.fromUndefinedOr(args.key), () => JIVE_OBSERVABILITY_DASHBOARD_KEY);
    const maybeEntry = Arr.findFirst(managedObservabilityDashboards(organization), (entry) => entry.key === requestedKey);
    if (Option.isNone(maybeEntry)) {
      return { status: "failedOpen" as const, reason: `Unknown managed Maple dashboard key "${requestedKey}".` };
    }

    try {
      const mapleAccounts = await ctx.runQuery(maple.connection.forOrganization, { organization });
      const maybeMapleConnection = Option.map(Arr.head(mapleAccounts), ({ connection }) => connection);
      if (Option.isNone(maybeMapleConnection)) {
        return { status: "skipped" as const, reason: "No active Maple connection for this organization." };
      }
      const outcome = await reconcileOneDashboard(ctx, { maple, connection: maybeMapleConnection.value, entry: maybeEntry.value });
      if (outcome.status === "failedOpen") {
        return { status: "failedOpen" as const, reason: outcome.reason };
      }
      return {
        status: "synced" as const,
        action: outcome.action,
        dashboardId: outcome.dashboardId,
        immutableId: outcome.immutableId,
        version: outcome.version,
        ...encodeNullableUrl({ url: outcome.maybeUrl }),
      };
    } catch (error) {
      return { status: "failedOpen" as const, reason: `Maple dashboard sync failed open: ${reasonOf(error)}` };
    }
  },
});

type MonitorSyncOutcome =
  | {
      readonly key: string;
      readonly namespace: string;
      readonly status: "synced";
      readonly action: "created" | "updated" | "unchanged";
      readonly monitorId: string;
      readonly immutableId: string;
      readonly maybeUrl: Option.Option<string>;
    }
  | {
      readonly key: string;
      readonly namespace: string;
      readonly status: "failedOpen";
      readonly reason: string;
    };

const monitorSyncOutcomeValidator = v.union(
  v.object({
    key: v.string(),
    namespace: v.string(),
    status: v.literal("synced"),
    action: v.union(v.literal("created"), v.literal("updated"), v.literal("unchanged")),
    monitorId: v.string(),
    immutableId: v.string(),
    url: v.union(v.string(), v.null()),
  }),
  v.object({
    key: v.string(),
    namespace: v.string(),
    status: v.literal("failedOpen"),
    reason: v.string(),
  }),
);

function monitorChangesFromSpec(spec: MonitorSpec): MonitorChanges {
  return {
    name: spec.name,
    query: spec.query,
    message: spec.message,
    threshold: spec.threshold,
    operator: spec.operator,
    windowSeconds: spec.windowSeconds,
    ...Option.match(Option.fromUndefinedOr(spec.severity), { onNone: () => ({}), onSome: (severity) => ({ severity }) }),
    ...Option.match(Option.fromUndefinedOr(spec.enabled), { onNone: () => ({}), onSome: (enabled) => ({ enabled }) }),
  };
}

/**
 * Reconciles one declared Maple monitor against `observabilityMonitors` by `specHash`.
 *
 * Skips all Maple API calls when the stored `specHash` and `namespace` match the current spec.
 * Never throws; any refusal (including `"Monitors isn't enabled on this connection"`) or network
 * failure returns `failedOpen` after revoking its single-call ephemeral grant.
 */
async function reconcileOneMonitor(
  ctx: Pick<GenericActionCtx<Model>, "runQuery" | "runMutation" | "runAction">,
  input: {
    readonly maple: MapleComponent;
    readonly connection: string;
    readonly entry: ManagedMonitorSpec;
  },
): Promise<MonitorSyncOutcome> {
  const { maple, connection, entry } = input;
  const { key, spec } = entry;
  const namespace = spec.namespace;

  try {
    const specHash = await hashMonitorSpec(spec);
    const storedRaw = await ctx.runQuery(internalReference<"query">("convexTelemetry:storedMonitor"), { key });
    const maybeStored = Option.flatMap(Schema.decodeUnknownOption(StoredMonitorAnswer)(storedRaw), (answer) =>
      answer.found ? Option.some(answer) : Option.none(),
    );

    if (Option.isSome(maybeStored) && maybeStored.value.namespace === namespace && maybeStored.value.specHash === specHash) {
      return {
        key,
        namespace,
        status: "synced",
        action: "unchanged",
        monitorId: maybeStored.value.monitorId,
        immutableId: maybeStored.value.immutableId,
        maybeUrl: maybeStored.value.url,
      };
    }

    const persist = async (resource: MonitorResource, action: "created" | "updated"): Promise<MonitorSyncOutcome> => {
      const maybeUrl = Option.fromNullOr(resource.url);
      await ctx.runMutation(internalReference<"mutation">("convexTelemetry:recordMonitor"), {
        key,
        namespace,
        monitorId: resource.id,
        immutableId: resource.immutableId,
        ...encodeNullableUrl({ url: maybeUrl }),
        specHash,
        syncedAt: Date.now(),
      });
      return {
        key,
        namespace,
        status: "synced",
        action,
        monitorId: resource.id,
        immutableId: resource.immutableId,
        maybeUrl,
      };
    };

    if (Option.isSome(maybeStored) && maybeStored.value.namespace === namespace) {
      const storedId = maybeStored.value.monitorId;
      const updated = await withMapleGrant(
        ctx,
        {
          maple,
          connection,
          operation: "monitor-update",
          grant: { resourceType: "monitor", instance: storedId, permission: "write" },
        },
        (caller) =>
          ctx.runAction(maple.monitors.update, {
            connection,
            caller,
            id: storedId,
            changes: monitorChangesFromSpec(spec),
          }),
      );
      if (updated.status === "ready") return await persist(updated.resource, "updated");
      if (updated.status === "refused") {
        return { key, namespace, status: "failedOpen", reason: `Maple monitor update refused: ${updated.reason}` };
      }
      // `missing` (deleted out of band in Maple) falls through to name-based list/create reconciliation below.
    }

    // jive-abstract-connector's `list` handler requires EVERY_INSTANCE ("*") with read permission;
    // this grant is strictly read-only (never "*" write) and revoked immediately in `finally`.
    const listed = await withMapleGrant(
      ctx,
      {
        maple,
        connection,
        operation: "monitor-list",
        grant: { resourceType: "monitor", instance: "*", permission: "read" },
      },
      (caller) =>
        ctx.runAction(maple.monitors.list, {
          connection,
          caller,
          parent: { namespace },
        }),
    );
    if (listed.status === "refused") {
      return { key, namespace, status: "failedOpen", reason: `Maple monitor list refused: ${listed.reason}` };
    }
    const maybeExisting = Arr.findFirst(listed.resources, (monitor) => monitor.name === spec.name);
    if (Option.isSome(maybeExisting)) {
      const existingId = maybeExisting.value.id;
      const updated = await withMapleGrant(
        ctx,
        {
          maple,
          connection,
          operation: "monitor-update",
          grant: { resourceType: "monitor", instance: existingId, permission: "write" },
        },
        (caller) =>
          ctx.runAction(maple.monitors.update, {
            connection,
            caller,
            id: existingId,
            changes: monitorChangesFromSpec(spec),
          }),
      );
      if (updated.status === "ready") return await persist(updated.resource, "updated");
      return {
        key,
        namespace,
        status: "failedOpen",
        reason: updated.status === "refused" ? `Maple monitor update refused: ${updated.reason}` : "Maple monitor disappeared during update.",
      };
    }

    const created = await withMapleGrant(
      ctx,
      {
        maple,
        connection,
        operation: "monitor-create",
        grant: { resourceType: "monitor", instance: namespace, permission: "write" },
      },
      (caller) =>
        ctx.runAction(maple.monitors.create, {
          connection,
          caller,
          spec,
        }),
    );
    if (created.status === "refused") {
      return { key, namespace, status: "failedOpen", reason: `Maple monitor create refused: ${created.reason}` };
    }
    return await persist(created.resource, "created");
  } catch (error) {
    return { key, namespace, status: "failedOpen", reason: `Maple monitor sync failed open: ${reasonOf(error)}` };
  }
}

/**
 * Durable scheduled reconciler: idempotently creates or updates every declared Maple observability
 * monitor (`convex-scrape-failing` and `cicd-default-branch-failures`) when its `specHash` changes.
 *
 * Strictly fail-open: never throws if Maple is unconnected, unreachable, or lacks the
 * `observability.monitor` resource enabled on the connection.
 */
export const syncMonitors = internalAction({
  args: {},
  returns: v.union(
    v.object({
      status: v.literal("reconciled"),
      monitors: v.array(monitorSyncOutcomeValidator),
    }),
    v.object({
      status: v.literal("skipped"),
      reason: v.string(),
    }),
    v.object({
      status: v.literal("failedOpen"),
      reason: v.string(),
    }),
  ),
  handler: async (ctx) => {
    const maybeMaple = mapleComponent();
    if (Option.isNone(maybeMaple)) {
      return { status: "skipped" as const, reason: "Maple connector component is not mounted." };
    }
    const maple = maybeMaple.value;

    try {
      const mapleAccounts = await ctx.runQuery(maple.connection.forOrganization, { organization });
      const maybeMapleConnection = Option.map(Arr.head(mapleAccounts), ({ connection }) => connection);
      if (Option.isNone(maybeMapleConnection)) {
        return { status: "skipped" as const, reason: "No active Maple connection for this organization." };
      }
      const connection = maybeMapleConnection.value;
      const encodeOutcome = (outcome: MonitorSyncOutcome) =>
        outcome.status === "failedOpen"
          ? outcome
          : {
              key: outcome.key,
              namespace: outcome.namespace,
              status: outcome.status,
              action: outcome.action,
              monitorId: outcome.monitorId,
              immutableId: outcome.immutableId,
              ...encodeNullableUrl({ url: outcome.maybeUrl }),
            };
      const monitors = [];
      for (const entry of managedObservabilityMonitors(organization)) {
        monitors.push(encodeOutcome(await reconcileOneMonitor(ctx, { maple, connection, entry })));
      }
      return { status: "reconciled" as const, monitors };
    } catch (error) {
      return { status: "failedOpen" as const, reason: `Maple monitor reconciliation failed open: ${reasonOf(error)}` };
    }
  },
});
