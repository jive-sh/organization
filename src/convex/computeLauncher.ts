import { computeScope } from "./computeScope"
import { componentsGeneric, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, type DataModelFromSchemaDefinition, type QueryBuilder } from "convex/server"
import { v } from "convex/values"
import { computeLauncherFunctions } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"
import { workflows } from "./installedWorkflows"
import type schema from "./schema"

/** The platform installs its own recurring wake when preparation activates this module. */
export const { prepare: prepareComponent, wake, launch, worker, claim, settle, launched } = computeLauncherFunctions({
  ...computeScope,
  organization,
  module: "computeLauncher",
  mount: "computeDigitalOcean",
  workerModule: "workers",
  workflows,
  connectors: { organization, installed: connectors },
  components: componentsGeneric(),
})

/** Keep the connector's aggregate migration receipt in the same transaction as preparation. */
export const prepare = internalMutationGeneric({
  args: {
    organization: v.string(), activate: v.optional(v.boolean()),
    provision: v.optional(v.array(v.object({ connection: v.string(), instance: v.string() }))),
  },
  returns: v.object({ grants: v.number(), resources: v.number() }),
  handler: async (ctx, args) => {
    const counts = await ctx.runMutation(makeFunctionReference<"mutation">("computeLauncher:prepareComponent"), args)
    if (!args.activate) await ctx.db.insert("computeMigrations", { grants: counts.grants, resources: counts.resources })
    return counts
  },
})

const internalQuery: QueryBuilder<DataModelFromSchemaDefinition<typeof schema>, "internal"> = internalQueryGeneric

/** Deployment CI can read only the launcher state and aggregate migration receipts. */
export const releaseReadback = internalQuery({
  args: {},
  handler: async (ctx) => {
    const preparation = await ctx.db.query("computePreparation").unique()
    const migrations = await ctx.db.query("computeMigrations").collect()
    const schedule = await ctx.db.query("computeSchedules").withIndex("by_module", (q) =>
      q.eq("module", "computeLauncher")).unique()
    const job = schedule && await ctx.db.system.get(schedule.job)
    const bindings = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource", (q) =>
      q.eq("workflow", "computeCheck")).collect()
    const legacy = await ctx.db.query("resourceBindings").withIndex("by_provider_type", (q) =>
      q.eq("provider", "compute").eq("type", "volume")).collect()
    return {
      active: preparation?.active === true && preparation.organization === organization &&
        preparation.mount === "computeDigitalOcean" && preparation.workerScopedPool === computeScope.workerScopedPool,
      scheduled: job?.name === "computeLauncher:wake" && (job.state.kind === "pending" || job.state.kind === "inProgress"),
      preparations: migrations.length,
      migratedGrants: migrations.reduce((sum, row) => sum + row.grants, 0),
      migratedSelections: migrations.reduce((sum, row) => sum + row.resources, 0),
      legacyBindings: legacy.filter((row) => row.connection.startsWith("computeDigitalOcean:")).length,
      workerBindings: bindings.filter((row) => row.provider === "compute" && row.type === "worker" &&
        row.resource === "machines" && row.instance === computeScope.workerScopedPool).length,
      filesystemBindings: bindings.filter((row) => row.provider === "compute" && row.type === "filesystem").length,
    }
  },
})
