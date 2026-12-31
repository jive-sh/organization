import { componentsGeneric } from "convex/server";
import { machineLaunchUses, teamAuth, workflowFunctions } from "jive-abstract-organization/app/index.js";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { connectors, organization, workerModelResources, workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";
import { organizationDefinition } from "./organizationDefinition";
import { guardedRegistration } from "./skillRefinementRegistration";

/**
 * The functions over the organization's workflows: registering them, giving out their work, binding their resources to
 * its connectors' connections and reading them. Each deploy runs `register` after its push. Every one is internal, so
 * only the deployment's own key reaches it, except `requirements`, which answers a member of the organization with what
 * each workflow's declared resources are bound to. `resourceOfRun` and `callResource` are what a worker's
 * `resourceCall` reaches a connector through, for a step's declared resource; `recordSpendingReading` is where a reading
 * of what the organization has spent is recorded for its spending limit. The definitions come from
 * `installedWorkflows.ts`, and the names `convex.config.ts` installed components under from `installed.ts`; a
 * definition naming another workflow than those is refused.
 */
export const {
  requirements,
  modelGroups,
  register,
  registerOne: registerDefinition,
  remove,
  setBudgets,
  provisionResource,
  bindResource,
  bindResources,
  unbindResource,
  unboundResources,
  resourceRequirements,
  createTask,
  deliverResourceEvent,
  moveToFront,
  requeueTask,
  setTaskFields,
  task,
  counts,
  installedWorkflows,
  tasksAt,
  stepStats,
  workflow,
  budgets,
  spendingLimit,
  recordSpendingReading,
  timerTurnDue,
  take,
  waiting,
  reportModels,
  complete,
  findTasks,
  prune,
  stepRuns,
  fail,
  heartbeat,
  startSubWorkflowTasks,
  subWorkflowTaskEnded,
  emitStepTelemetry,
  sweepSubWorkflowTasks,
  resourceOfRun,
  callResource,
  bindingImmutableIds,
} = workflowFunctions(
  {
    workflowNames,
    workflows,
    workerModelResources,
    components: componentsGeneric(),
    connectors: { organization, installed: connectors },
    otherUses: [machineLaunchUses],
  },
  teamAuth(organizationDefinition.policy),
);

export const registerOne = guardedRegistration(skillRefinement);
