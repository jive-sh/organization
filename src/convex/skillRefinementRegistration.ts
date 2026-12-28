import { workforceHooksValidator, type Workflow, type WorkflowPackage } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { internalMutationGeneric, type FunctionReturnType, type GenericDataModel, type MutationBuilder } from "convex/server";
import { ConvexError, v } from "convex/values";
import { Array, Equal, Option } from "effect";
import { platformOf } from "./platform";
import { internalReference } from "./references";
import { canReadPending, compatibleInput, isKnownKind, leavesKnownKinds, type Pending } from "./skillRefinementUpgrade";

const internalMutation: MutationBuilder<GenericDataModel, "internal"> = internalMutationGeneric;
const platform = platformOf("skillRefinement");
const registerDefinition = internalReference<"mutation">("workflows:registerDefinition");
type Queued = FunctionReturnType<ComponentApi["workflows"]["counts"]>["lines"][number];

const isSamePackage = (one: WorkflowPackage, other: WorkflowPackage) =>
  one.name === other.name && one.version === other.version && Equal.equals(Option.fromUndefinedOr(one.repository), Option.fromUndefinedOr(other.repository));
/** Whether `inputs` are all the tasks `queued` counts, each once. */
const isWholeQueue = (inputs: ReadonlyArray<Pending>, queued: ReadonlyArray<Queued>) =>
  new Set(inputs.map((input) => input.task)).size === inputs.length &&
  queued.every((row) => inputs.filter((input) => input.line === row.line).length === row.tasks);

/** An upgrade can preserve waiting inputs. Running and interrupted work stays on its registered worker. */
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
          const queued = lines.filter((row) => row.tasks > 0 && !entries.has(row.line));
          const occupied = steps.some((row) => row.tasks > 0);
          let compatible = Array.isArrayEmpty(queued);
          if (!occupied && !compatible && canReadPending(maybeCurrent.value, source)) {
            // None when the queue is too large to check in one transaction, or holds an interrupted flow.
            const maybeInputs = Option.fromNullOr(await ctx.runQuery(platform.places.pendingForUpgrade, { workflow, lines: queued.map((row) => row.line) }));
            const hasKnownKinds = leavesKnownKinds(maybeCurrent.value);
            const isReadable = (input: Pending) => compatibleInput(input, target.graph) || (hasKnownKinds && isKnownKind(input, target.graph));
            compatible = Option.exists(maybeInputs, (inputs) => isWholeQueue(inputs, queued) && inputs.every(isReadable));
          }
          if (occupied || !compatible) {
            throw new ConvexError({
              tag: "SkillRefinementInProgress",
              message: "Finish running, interrupted or incompatible queued work with the registered worker before changing Skill refinement versions.",
            });
          }
        }
      }
      // A nested mutation shares the reads above with registration, so a racing take or completion forces a retry.
      await ctx.runMutation(registerDefinition, args);
    },
  });
}
