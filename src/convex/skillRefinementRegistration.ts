import { workforceHooksValidator, type Workflow } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { componentsGeneric, internalMutationGeneric, makeFunctionReference } from "convex/server"
import { ConvexError, v } from "convex/values"
import { Option } from "effect"
import { canReadPending, compatibleInput } from "./skillRefinementUpgrade"

const component = componentsGeneric().skillRefinement!.workflows!
const registered = component.get! as ComponentApi["workflows"]["get"]
const counts = component.counts! as ComponentApi["workflows"]["counts"]
const pendingForUpgrade = componentsGeneric().skillRefinement!.places!.pendingForUpgrade! as ComponentApi["places"]["pendingForUpgrade"]
const registerDefinition = makeFunctionReference<"mutation">("workflows:registerDefinition")

/** An upgrade can preserve waiting inputs. Running and interrupted work stays on its registered worker. */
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
        if (current && (current.package?.name !== source.name || current.package.repository !== source.repository || current.package.version !== source.version)) {
          // Interrupted flows also occupy a step, even when there is no running lease.
          const { steps, lines } = await ctx.runQuery(counts, { workflow })
          const queued = lines.filter(row => row.tasks > 0 && !entries.has(row.line))
          const occupied = steps.some(row => row.tasks > 0)
          let compatible = queued.length === 0
          if (!occupied && !compatible && canReadPending(current, source)) {
            const inputs = await ctx.runQuery(pendingForUpgrade, { workflow, lines: queued.map(row => row.line) })
            compatible = inputs !== null && new Set(inputs.map(input => input.task)).size === inputs.length &&
              queued.every(row => inputs.filter(input => input.line === row.line).length === row.tasks) &&
              inputs.every(input => compatibleInput(input, target.graph))
          }
          if (occupied || !compatible) {
            throw new ConvexError({
              tag: "SkillRefinementInProgress",
              message: "Finish running, interrupted or incompatible queued work with the registered worker before changing Skill refinement versions.",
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
