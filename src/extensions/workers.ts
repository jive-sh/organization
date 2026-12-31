import { internalMutationGeneric, type GenericDataModel, type MutationBuilder } from "convex/server";
import { v } from "convex/values";
import { computeScope } from "./computeScope";
import { Option } from "effect";
import { WORKER_ACCESS_DEFAULTS, authorizeWorkerSession, teamAuth, workerFunctions, type WorkerAccessInput } from "jive-abstract-organization/app/index.js";
import { workflowNames as computeWorkflows } from "jive-agentic-workflow-compute-check/workflow-names";
import { retraction } from "jive-agentic-workflow-skill-refinement";
import { comments } from "./comments";
import { organization, workerModelResources } from "./installed";
import { organizationDefinition } from "./organizationDefinition";
import { platformOf } from "./platform";
import { internalReference } from "./references";

const internalMutation: MutationBuilder<GenericDataModel, "internal"> = internalMutationGeneric;
const refinement = platformOf("skillRefinement");

/**
 * What the organization's workers may call: today the compute workers the platform starts (`computeLauncher.ts`), each
 * with a session bound to its live launch and workflow. Managed skill-sync intake adds feedback to skillRefinement,
 * and the machine that added an item may retract it (`skill-sync retract`).
 * `resourceCall` reaches the connector a run's declared resource is bound to, through `workflows:callResource`.
 */
export const access: WorkerAccessInput = {
  ...WORKER_ACCESS_DEFAULTS,
  maybeAuthorizeSession: Option.some(authorizeWorkerSession(teamAuth(organizationDefinition.policy))),
  maybeWorkerWorkflows: Option.some({ work: ["skillRefinement", "dependencyUpdates", ...computeWorkflows], intake: ["skillRefinement"] }),
  maybeWorkerScopedPool: Option.some(computeScope.workerScopedPool),
  organization,
  module: "workers",
  workerModelResources,
  requirePackageVersionFor: ["skillRefinement"],
  maybeFeedback: Option.some({
    workflow: "skillRefinement",
    fieldsOf: ({ item, machine, earlierTries }) => ({ item, machine, earlierTries }),
    textFile: "item.md",
    earlierTriesFile: "earlier-tries.md",
    maybeRetraction: Option.some(retraction),
  }),
  workflows: {
    take: internalReference<"mutation">("workflows:take"),
    complete: internalReference<"mutation">("computeProof:complete"),
    fail: internalReference<"mutation">("workflows:fail"),
    heartbeat: internalReference<"mutation">("workflows:heartbeat"),
    findTasks: internalReference<"query">("workflows:findTasks"),
    budgets: internalReference<"query">("workflows:budgets"),
    createTask: internalReference<"mutation">("workflows:createTask"),
    workflow: internalReference<"query">("workflows:workflow"),
    task: internalReference<"query">("workflows:task"),
    maybeCallResource: Option.some(internalReference<"action">("computeProof:callResource")),
    maybeWithdrawTask: Option.some(internalReference<"mutation">("workers:withdrawTask")),
    maybeWaiting: Option.some(internalReference<"query">("workflows:waiting")),
    maybeReportModels: Option.some(internalReference<"mutation">("workflows:reportModels")),
  },
};

/**
 * Withdraws a task of skillRefinement to its retraction end, for `retractFeedback`, which has checked that the machine asking
 * added the item. It takes no other workflow and no other end. The platform refuses a task in a step that writes outside the workflow.
 */
export const withdrawTask = internalMutation({
  args: { workflow: v.literal("skillRefinement"), task: v.string(), endState: v.literal(retraction.endState), note: v.string() },
  handler: (ctx, { task, endState, note }) => ctx.runMutation(refinement.tasks.withdraw, { task, endState, note }),
});

export const {
  take,
  waiting,
  reportModels,
  complete,
  fail,
  heartbeat,
  findTasks,
  budgets,
  resourceCall,
  runAllowed,
  fileAllowed,
  recordFile,
  recordFeedback,
  retractFeedback,
  forgetFile,
  references,
} = workerFunctions(access);

/** The comment calls of `WorkflowComments`, for the runs of `commentAnswering` whose step lists it. */
export const { commentGet, commentReact, commentReply, commentEdit } = comments;
