import { computeScope } from "./computeScope"
import { makeFunctionReference } from "convex/server"
import { workerFunctions, type WorkerAccessInput } from "jive-abstract-organization/app/index.js"
import { comments } from "./comments"
import { organization, workerModelResources } from "./installed"

const internal = (name: string, module = "workflows") => makeFunctionReference<any>(`${module}:${name}`) as any

/**
 * What the organization's workers may call: today the compute workers the platform starts (`computeLauncher.ts`), each
 * with a token this server signed for that machine and its one workflow. Managed skill-sync intake adds feedback to skillRefinement.
 * `resourceCall` reaches the connector a run's declared resource is bound to, through `workflows:callResource`.
 */
export const access: WorkerAccessInput = {
  ...computeScope,
  organization,
  module: "workers",
  workerModelResources,
  requirePackageVersionFor: ["skillRefinement"],
  feedback: {
    workflow: "skillRefinement",
    fieldsOf: ({ item, machine, earlierTries }) => ({ item, machine, earlierTries }),
    textFile: "item.md",
    earlierTriesFile: "earlier-tries.md",
  },
  workflows: {
    take: internal("take"), complete: internal("complete", "computeProof"), fail: internal("fail"), heartbeat: internal("heartbeat"), findTasks: internal("findTasks"),
    budgets: internal("budgets"), createTask: internal("createTask"), workflow: internal("workflow"), task: internal("task"),
    callResource: internal("callResource", "computeProof"),
  },
}

export const { take, complete, fail, heartbeat, findTasks, budgets, resourceCall, runAllowed, fileAllowed, recordFile, recordFeedback, forgetFile } = workerFunctions(access)

/** The comment calls of `WorkflowComments`, for the runs of `commentAnswering` whose step lists it. */
export const { commentGet, commentReact, commentReply, commentEdit } = comments
