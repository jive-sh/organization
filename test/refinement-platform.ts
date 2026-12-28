import * as events from "@jive-sh/workflow-platform/component/events.ts";
import * as places from "@jive-sh/workflow-platform/component/places.ts";
import * as steps from "@jive-sh/workflow-platform/component/steps.ts";
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts";
import * as worker from "@jive-sh/workflow-platform/component/worker.ts";
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts";
import { Option } from "effect";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";

/** The workflow platform's own functions, as the component a test registers. */
export const platformModules = {
  "./platform/_generated/api.ts": async () => ({}),
  "./platform/events.ts": async () => events,
  "./platform/places.ts": async () => places,
  "./platform/steps.ts": async () => steps,
  "./platform/tasks.ts": async () => tasks,
  "./platform/worker.ts": async () => worker,
  "./platform/workflows.ts": async () => workflows,
};

export const modelGroups = Option.getOrThrow(Option.fromUndefinedOr(skillRefinement.graph.modelGroups));

/** Every model Skill refinement names, offered by one machine with room in each. */
export const offers = Object.values(modelGroups).flatMap((group) =>
  group.choices.map(({ model, resource }) => ({
    workflow: skillRefinement.name,
    model,
    resource,
    connector: "Fixture " + resource,
    available: true,
    windows: [{ window: "Weekly", remainingPercent: 63 }],
  })),
);
