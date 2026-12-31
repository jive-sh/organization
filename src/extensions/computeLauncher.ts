import { computeScope } from "./computeScope";
import {
  componentsGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  type DataModelFromSchemaDefinition,
  type QueryBuilder,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Option } from "effect";
import { computeLauncherFunctions } from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";
import { workflows } from "./installedWorkflows";
import type schema from "./schema";

/**
 * The platform installs its own recurring wake when preparation activates this module. `renew` and `waiting` are the only
 * public ones: a warm machine calls them with its own session, and they answer only about that machine's launch.
 */
export const {
  prepare: prepareComponent,
  wake,
  launch,
  worker,
  claim,
  settle,
  launched,
  renew,
  waiting,
} = computeLauncherFunctions({
  maybeWorkerScopedPool: Option.some(computeScope.workerScopedPool),
  organization,
  module: "computeLauncher",
  mount: "computeDigitalOcean",
  workerModule: "workers",
  workflows,
  connectors: { organization, installed: connectors },
  components: componentsGeneric(),
});

const preparation = v.object({
  organization: v.string(),
  activate: v.optional(v.boolean()),
  provision: v.optional(v.array(v.object({ connection: v.string(), instance: v.string() }))),
});
const migrated = v.object({ grants: v.number(), resources: v.number() });
const prepareReference = makeFunctionReference<"mutation", Infer<typeof preparation>, Infer<typeof migrated>>("computeLauncher:prepareComponent");

/** Keep the connector's aggregate migration receipt in the same transaction as preparation. */
export const prepare = internalMutationGeneric({
  args: preparation.fields,
  returns: migrated,
  handler: async (ctx, args) => {
    const counts = await ctx.runMutation(prepareReference, args);
    if (!Option.contains(Option.fromUndefinedOr(args.activate), true))
      await ctx.db.insert("computeMigrations", { grants: counts.grants, resources: counts.resources });
    return counts;
  },
});

const internalQuery: QueryBuilder<DataModelFromSchemaDefinition<typeof schema>, "internal"> = internalQueryGeneric;

/** Deployment CI can read only the launcher state and aggregate migration receipts. */
export const releaseReadback = internalQuery({
  args: {},
  handler: async (ctx) => {
    const maybePreparation = Option.fromNullOr(await ctx.db.query("computePreparation").withIndex("by_creation_time").unique());
    const migrations = await ctx.db.query("computeMigrations").withIndex("by_creation_time").take(512);
    const maybeSchedule = Option.fromNullOr(
      await ctx.db
        .query("computeSchedules")
        .withIndex("by_module", (q) => q.eq("module", "computeLauncher"))
        .unique(),
    );
    const maybeJob = Option.isSome(maybeSchedule) ? Option.fromNullOr(await ctx.db.system.get(maybeSchedule.value.job)) : Option.none();
    const bindings = await ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", "computeCheck"))
      .take(256);
    const legacy = await ctx.db
      .query("resourceBindings")
      .withIndex("by_provider_type", (q) => q.eq("provider", "compute").eq("type", "volume"))
      .take(256);
    return {
      active: Option.exists(
        maybePreparation,
        (preparation) =>
          preparation.active &&
          preparation.organization === organization &&
          preparation.mount === "computeDigitalOcean" &&
          Option.contains(Option.fromUndefinedOr(preparation.workerScopedPool), computeScope.workerScopedPool),
      ),
      scheduled: Option.exists(maybeJob, ({ name, state }) => name === "computeLauncher:wake" && (state.kind === "pending" || state.kind === "inProgress")),
      preparations: migrations.length,
      migratedGrants: migrations.reduce((sum, row) => sum + row.grants, 0),
      migratedSelections: migrations.reduce((sum, row) => sum + row.resources, 0),
      legacyBindings: legacy.filter((row) => row.connection.startsWith("computeDigitalOcean:")).length,
      workerBindings: bindings.filter(
        (row) => row.provider === "compute" && row.type === "worker" && row.resource === "machines" && row.instance === computeScope.workerScopedPool,
      ).length,
      filesystemBindings: bindings.filter((row) => row.provider === "compute" && row.type === "filesystem").length,
    };
  },
});
