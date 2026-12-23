import { workforceHooksValidator, type Workflow } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { componentsGeneric, internalMutationGeneric, makeFunctionReference } from "convex/server"
import { ConvexError, v } from "convex/values"
import { Option } from "effect"

const component = componentsGeneric().skillRefinement!.workflows!
const registered = component.get! as ComponentApi["workflows"]["get"]
const counts = component.counts! as ComponentApi["workflows"]["counts"]
const registerDefinition = makeFunctionReference<"mutation">("workflows:registerDefinition")

/** Calibration starts a new progress.json in 0.8. Only untouched event queues can cross versions in either direction. */
export function guardedRegistration(target: Pick<Workflow.WorkflowDefinition, "graph" | "package">) {
  const source = Option.getOrThrow(target.package)
  const entries = new Set(target.graph.lines.filter(line => "event" in line.from).map(line => line.id))
  return internalMutationGeneric({
    args: { workflow: v.string(), hooks: workforceHooksValidator },
    returns: v.null(),
    handler: async (ctx, args) => {
      const { workflow } = args
      if (workflow === target.graph.name) {
        const current = await ctx.runQuery(registered, { workflow })
        if (current && (current.package?.name !== source.name || current.package.version !== source.version)) {
          // Interrupted flows also occupy a step, even when there is no running lease.
          const { steps, lines } = await ctx.runQuery(counts, { workflow })
          if (steps.some(row => row.tasks > 0) || lines.some(row => row.tasks > 0 && !entries.has(row.line))) {
            throw new ConvexError({
              tag: "SkillRefinementInProgress",
              message: "Finish running, interrupted and post-calibration work with the registered worker before changing Skill refinement versions.",
            })
          }
        }
      }
      // A nested mutation shares the reads above with registration, so a racing take or completion forces a retry.
      await ctx.runMutation(registerDefinition, args)
      return null
    },
  })
}
