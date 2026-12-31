import { workforceHooksValidator, type Workflow, type WorkflowPackage } from "@jive-sh/workflow-platform";
import { internalMutationGeneric, type GenericDataModel, type MutationBuilder } from "convex/server";
import { ConvexError, v } from "convex/values";
import { Equal, Option } from "effect";
import { platformOf } from "./platform";
import { internalReference } from "./references";

const internalMutation: MutationBuilder<GenericDataModel, "internal"> = internalMutationGeneric;
const platform = platformOf("skillRefinement");
const registerDefinition = internalReference<"mutation">("workflows:registerDefinition");

const isSamePackage = (one: WorkflowPackage, other: WorkflowPackage) =>
  one.name === other.name && one.version === other.version && Equal.equals(Option.fromUndefinedOr(one.repository), Option.fromUndefinedOr(other.repository));

/**
 * Registers `target` over another version of it only when no task of the registered one has begun. Only a worker of the
 * registered version takes its steps, and the platform never checks that another version can read what one of its
 * workers stored, so a task begun on one version finishes on it. Tasks still on an entry line haven't begun.
 */
export function guardedRegistration(target: Pick<Workflow.WorkflowDefinition, "graph" | "package">) {
  const source = Option.getOrThrow(target.package);
  const entries = new Set(target.graph.lines.filter((line) => "event" in line.from).map((line) => line.id));
  return internalMutation({
    args: { workflow: v.string(), hooks: workforceHooksValidator },
    returns: v.null(),
    handler: async (ctx, args) => {
      const { workflow } = args;
      if (workflow === target.graph.name) {
        const maybeCurrent = Option.fromNullOr(await ctx.runQuery(platform.workflows.get, { workflow }));
        if (
          Option.isSome(maybeCurrent) &&
          !Option.exists(Option.fromUndefinedOr(maybeCurrent.value.package), (registered) => isSamePackage(registered, source))
        ) {
          // Interrupted flows also occupy a step, even when there is no running lease.
          const { steps, lines } = await ctx.runQuery(platform.workflows.counts, { workflow });
          const hasBegun = steps.some((row) => row.tasks > 0) || lines.some((row) => row.tasks > 0 && !entries.has(row.line));
          if (hasBegun) {
            throw new ConvexError({
              tag: "SkillRefinementInProgress",
              message: "Finish running, interrupted or queued work with the registered worker before changing Skill refinement versions.",
            });
          }
        }
      }
      // A nested mutation shares the reads above with registration, so a racing take or completion forces a retry.
      await ctx.runMutation(registerDefinition, args);
    },
  });
}
