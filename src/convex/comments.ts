import { Option } from "effect";
import { teamAuth, workflowCommentFunctions } from "jive-abstract-organization/app/index.js";
import { organization } from "./organization";
import { organizationDefinition } from "./organizationDefinition";
import { internalReference } from "./references";

const encode = encodeURIComponent;

/**
 * The comments people leave on the elements of the organization's workflow diagrams in the Jive app. Each comment, and
 * each newly put 👍, becomes a task of `commentAnswering` (jive-agentic-workflow-comment-answering). `workflowComments.ts`
 * exports the member functions and `workers.ts` the worker functions; a link opens the comment on the app's workflow page.
 */
export const comments = workflowCommentFunctions(
  {
    organization,
    workflows: { createTask: internalReference<"mutation">("workflows:createTask"), workflow: internalReference<"query">("workflows:workflow") },
    maybeAnsweredBy: Option.some("commentAnswering"),
    linkOf: ({ organization, workflow, version, element, comment }) =>
      `https://jive.sh/organizations?name=${encode(organization)}&tab=workflows&workflow=${encode(workflow)}&version=${encode(version.kind === "current" ? "current" : version.ref)}&element=${encode(element)}&comment=${encode(comment)}`,
  },
  teamAuth(organizationDefinition.policy),
);
