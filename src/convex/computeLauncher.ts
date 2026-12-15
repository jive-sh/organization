import { computeScope } from "./computeScope"
import { componentsGeneric, internalMutationGeneric, makeFunctionReference } from "convex/server"
import { v } from "convex/values"
import { computeLauncherFunctions } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"
import { workflows } from "./installedWorkflows"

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
