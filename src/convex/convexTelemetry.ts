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
import type { DashboardChanges, DashboardResource, DashboardSpec, MetricBatchItem } from "jive-resource-provider-observability";
import {
  buildScrapeHealthMetrics,
  computeDeploymentMetricBatch,
  metricsRecordOf,
  utcMonthStart,
  type ConvexUsageReading,
  type PreviousDeploymentSnapshot,
} from "./convexTelemetryModel";
import { organization } from "./installed";
import { JIVE_OBSERVABILITY_DASHBOARD_KEY, JIVE_OBSERVABILITY_DASHBOARD_TAG, jiveObservabilityDashboardSpec } from "./observabilityDashboardSpec";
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
    syncedAt: Schema.Number,
  }),
  Schema.Struct({ found: Schema.Literal(false) }),
]);

interface ConnectedAccount {
  readonly connection: string;
}

interface TeamDeploymentUsage {
  readonly deployment: string;
  readonly project: string;
  readonly organization: string;
  readonly environment: string;
  readonly deploymentUrl: string;
  readonly usage:
    | { readonly status: "measured"; readonly seedStatus: string; readonly metrics: ReadonlyArray<ConvexUsageReading> }
    | { readonly status: "unavailable"; readonly reason: string };
}

type TeamUsageAnswer =
  | { readonly status: "measured"; readonly team: number; readonly sampledAt: number; readonly deployments: ReadonlyArray<TeamDeploymentUsage> }
  | { readonly status: "refused"; readonly reason: string };

interface ConvexComponent {
  connection: {
    forOrganization: FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<ConnectedAccount>>;
  };
  usage: {
    teamUsage: FunctionReference<"action", "internal", { connection: string; organization: string }, TeamUsageAnswer>;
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

/**
 * Durable scheduled emitter: reads current-month Convex usage across every cloud deployment in the
 * organization's connected Convex team and emits monthly totals, per-interval deltas, and hourly
 * burn rates to Maple via `jive-connector-maple`.
 *
 * Strictly fail-open: never throws if Convex or Maple is unconnected or unreachable. Snapshots
 * advance only after Maple accepts the batch so transient Maple outages never lose deltas.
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
      const maybeConvexConnection = Option.map(Arr.head(convexAccounts), ({ connection }) => connection);
      if (Option.isNone(maybeConvexConnection)) {
        return { status: "skipped" as const, reason: "No active Convex connection for this organization." };
      }
      const mapleAccounts = await ctx.runQuery(maple.connection.forOrganization, { organization });
      const maybeMapleConnection = Option.map(Arr.head(mapleAccounts), ({ connection }) => connection);
      if (Option.isNone(maybeMapleConnection)) {
        return { status: "skipped" as const, reason: "No active Maple connection for this organization." };
      }

      const teamAnswer = await ctx.runAction(convex.usage.teamUsage, {
        connection: maybeConvexConnection.value,
        organization,
      });
      if (teamAnswer.status === "refused") {
        return { status: "failedOpen" as const, reason: `Convex usage read refused: ${teamAnswer.reason}` };
      }

      const sampledAt = teamAnswer.sampledAt;
      const month = utcMonthStart(sampledAt);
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
      let errorCount = 0;
      for (const entry of teamAnswer.deployments) {
        if (entry.usage.status === "unavailable") {
          errorCount += 1;
          continue;
        }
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

      batch.push(...buildScrapeHealthMetrics({ sampledAt, organization, okCount, errorCount }));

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

/**
 * Idempotently creates or updates the canonical Jive Observability Maple dashboard via `jive-connector-maple`.
 *
 * Strictly fail-open: never throws if Maple is unconnected or unreachable. Discovers existing dashboards
 * tagged `jive-observability` before creating so repeated runs never duplicate dashboards.
 */
export const syncDashboard = internalAction({
  args: {},
  returns: v.union(
    v.object({
      status: v.literal("synced"),
      action: v.union(v.literal("created"), v.literal("updated")),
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

      const spec = jiveObservabilityDashboardSpec(organization);
      const storedRaw = await ctx.runQuery(internalReference<"query">("convexTelemetry:storedDashboard"), {
        key: JIVE_OBSERVABILITY_DASHBOARD_KEY,
      });
      const maybeStored = Option.flatMap(Schema.decodeUnknownOption(StoredDashboardAnswer)(storedRaw), (answer) =>
        answer.found ? Option.some(answer) : Option.none(),
      );

      const changesFromSpec = (expectedVersion: number): DashboardChanges => ({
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
      });

      const persist = async (resource: DashboardResource, action: "created" | "updated") => {
        const maybeUrl = Option.fromNullOr(resource.url);
        await ctx.runMutation(internalReference<"mutation">("convexTelemetry:recordDashboard"), {
          key: JIVE_OBSERVABILITY_DASHBOARD_KEY,
          namespace: organization,
          dashboardId: resource.id,
          immutableId: resource.immutableId,
          version: resource.version,
          ...encodeNullableUrl({ url: maybeUrl }),
          syncedAt: Date.now(),
        });
        return {
          status: "synced" as const,
          action,
          dashboardId: resource.id,
          immutableId: resource.immutableId,
          version: resource.version,
          ...encodeNullableUrl({ url: maybeUrl }),
        };
      };

      if (Option.isSome(maybeStored)) {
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
              changes: changesFromSpec(storedVersion),
            }),
        );
        if (updated.status === "ready") return await persist(updated.resource, "updated");
        if (updated.status === "refused") {
          return { status: "failedOpen" as const, reason: `Maple dashboard update refused: ${updated.reason}` };
        }
        // `missing` falls through to list/create reconciliation below.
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
            parent: { namespace: organization },
          }),
      );
      if (listed.status === "refused") {
        return { status: "failedOpen" as const, reason: `Maple dashboard list refused: ${listed.reason}` };
      }
      const maybeExisting = Arr.findFirst(listed.resources, (dashboard) => dashboard.tags.includes(JIVE_OBSERVABILITY_DASHBOARD_TAG));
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
              changes: changesFromSpec(existingVersion),
            }),
        );
        if (updated.status === "ready") return await persist(updated.resource, "updated");
        return {
          status: "failedOpen" as const,
          reason: updated.status === "refused" ? `Maple dashboard update refused: ${updated.reason}` : "Maple dashboard disappeared during update.",
        };
      }

      const created = await withMapleGrant(
        ctx,
        {
          maple,
          connection,
          operation: "dashboard-create",
          grant: { resourceType: "dashboard", instance: organization, permission: "write" },
        },
        (caller) =>
          ctx.runAction(maple.dashboards.create, {
            connection,
            caller,
            spec,
          }),
      );
      if (created.status === "refused") {
        return { status: "failedOpen" as const, reason: `Maple dashboard create refused: ${created.reason}` };
      }
      return await persist(created.resource, "created");
    } catch (error) {
      return { status: "failedOpen" as const, reason: `Maple dashboard sync failed open: ${reasonOf(error)}` };
    }
  },
});
