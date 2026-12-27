import { componentsGeneric } from "convex/server";
import { teamAuth, workflowViewFunctions } from "jive-abstract-organization/app/index.js";
import { organization } from "./installed";
import { workflows } from "./installedWorkflows";
import { organizationDefinition } from "./organizationDefinition";

/**
 * What a member of the organization sees of its workflows, read with the token Jive's server signs for them: the
 * installed workflows with their counts (`list`), and the reads the workflow platform's dashboard makes, under its own
 * names, so the Jive app hands this module's references to the dashboard as they are, and `setBudgets`, with which an
 * owner changes how many of a workflow's agent and code steps run at once. A member reads the organization's spending
 * limit and workflow admission state. An owner can change both.
 */
export const {
  list,
  workflow,
  activityRuntime,
  counts,
  tasksAt,
  stepStats,
  stepRuns,
  task,
  setBudgets,
  setRunLimit,
  spendingLimit,
  setSpendingLimit,
  workflowPause,
  setWorkflowPause,
} = workflowViewFunctions({ organization, workflows, components: componentsGeneric() }, teamAuth(organizationDefinition.policy));
