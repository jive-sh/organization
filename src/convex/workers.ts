import { computeScope } from "./computeScope";
import { Option } from "effect";
import { WORKER_ACCESS_DEFAULTS, workerFunctions, type WorkerAccessInput } from "jive-abstract-organization/app/index.js";
import { comments } from "./comments";
import { organization, workerModelResources } from "./installed";
import { internalReference } from "./references";

/**
 * What the organization's workers may call: today the compute workers the platform starts (`computeLauncher.ts`), each
 * with a token this server signed for that machine and its one workflow. Managed skill-sync intake adds feedback to skillRefinement.
 * `resourceCall` reaches the connector a run's declared resource is bound to, through `workflows:callResource`.
 */
export const access: WorkerAccessInput = {
  ...WORKER_ACCESS_DEFAULTS,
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
    maybeRetraction: Option.none(),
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
    maybeWithdrawTask: Option.none(),
  },
};

export const {
  take,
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
} = workerFunctions(access);

/** The comment calls of `WorkflowComments`, for the runs of `commentAnswering` whose step lists it. */
export const { commentGet, commentReact, commentReply, commentEdit } = comments;
