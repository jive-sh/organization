import { componentsGeneric } from "convex/server";
import { machineLaunchUses, teamAuth, twoFactorAuth, workflowFunctions } from "jive-abstract-organization/app/index.js";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { connectors, organization, workerModelResources, workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";
import { organizationDefinition } from "./organizationDefinition";
import { guardedRegistration } from "./skillRefinementRegistration";

/**
 * The module jive-abstract-organization generates, with two changes. `registerOne` holds a change of Skill refinement's
 * version while any of its tasks has begun (`guardedRegistration`); the platform's own is `registerDefinition`.
 * `bindResource` stays for `computeProof.ts`, which binds one resource at a time.
 */
export const {
  list,
  requirements,
  checkNeeds,
  bind,
  unbind,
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
  timerTurnDue,
  moveToFront,
  requeueTask,
  setTaskFields,
  task,
  counts,
  modelGroups,
  installedWorkflows,
  tasksAt,
  stepStats,
  workflow,
  budgets,
  spendingLimit,
  recordSpendingReading,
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
  _platformCallResource,
  bindingImmutableIds,
} = workflowFunctions(
  {
    workflowNames,
    workflows,
    components: componentsGeneric(),
    connectors: { organization, installed: connectors },
    workerModelResources,
    otherUses: [machineLaunchUses],
  },
  teamAuth(organizationDefinition.policy),
  twoFactorAuth(organizationDefinition.twoFactorPolicy),
);

export const registerOne = guardedRegistration(skillRefinement);
