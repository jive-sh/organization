import { Option } from "effect";
import { computeAlwaysCheck, computeCheck, computeMirrorCheck, computeMountCheck } from "jive-agentic-workflow-compute-check/workflows";
import { commandDocMaintenance, commandDocMaintenanceHourly } from "jive-agentic-workflow-command-doc-maintenance/workflows";
import { withoutStyleJudge } from "jive-agentic-workflow-comment-answering";
import { commentAnswering } from "jive-agentic-workflow-comment-answering/workflows";
import {
  DEFAULT_PULL_REQUEST_EVENT_MAPPER_CONFIG,
  DEFAULT_REPOSITORY_POLICY,
  withDependencyUpdatesEventMapper,
} from "jive-agentic-workflow-dependency-updates";
import { dependencyUpdates } from "jive-agentic-workflow-dependency-updates/workflows";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";

/** Organization policy for `dependencyUpdates` PR webhook intake: trusts `clanker-jive[bot]` alongside standard Renovate bot logins. */
export const dependencyUpdatesEventMapperConfig = {
  ...DEFAULT_PULL_REQUEST_EVENT_MAPPER_CONFIG,
  policy: {
    ...DEFAULT_REPOSITORY_POLICY,
    allowedPrAuthors: ["clanker-jive[bot]", "renovate[bot]", "renovate"],
  },
} as const;

/**
 * The definitions of the workflows `installed.ts` names, each from its package's `<package>/workflows`, which loads every
 * step's code. Only the modules that run workflows import this list (`workflows.ts`, `workflowView.ts` and
 * `computeLauncher.ts`), never `convex.config.ts`, which installs the workflows' components by their names alone.
 * `workflows.ts` refuses definitions naming other workflows than `installed.ts` does. The compute check proves the
 * compute path: its step runs on a machine the platform starts. Comment answering answers the comments members leave on
 * the workflows' diagrams (`comments.ts`).
 */
export const workflows = [
  computeCheck,
  // Its CPU budget stays 0, so it keeps no machine, except while the always check holds a lease (computeAlwaysCheck.ts).
  computeAlwaysCheck,
  // The manifest binds the worker pool. The proof stays idle without its filesystem.
  computeMountCheck,
  // The git mirror proof (jive-sh/workflow-platform#60). Its CPU budget stays 0, so it starts no machine, and its volume
  // and source repository stay unbound until the proof is approved (README).
  computeMirrorCheck,
  // The original 0.4.0 definition carries its own worker provenance. No style classifier is bound here.
  withoutStyleJudge(commentAnswering.graph),
  {
    ...skillRefinement,
    maybeReview: Option.some({ step: "judge", revision: "draftAgain", approval: "winner", rejection: "noWinner", failure: "failed" }),
  },
  commandDocMaintenance,
  commandDocMaintenanceHourly,
  withDependencyUpdatesEventMapper(dependencyUpdates, dependencyUpdatesEventMapperConfig),
];
