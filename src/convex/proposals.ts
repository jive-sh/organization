import { proposalFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import { organization } from "./organization";
import { organizationDefinition } from "./organizationDefinition";

/**
 * Proposed versions of the organization's workflows, drawn beside the ones it runs: members read them (`list`, `get`),
 * and only the deployment's own key writes them (`put`, `remove`).
 */
export const { list, get, put, remove } = proposalFunctions({ organization }, teamAuth(organizationDefinition.policy));
