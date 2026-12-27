import { componentsGeneric } from "convex/server";
import { repositoryAccountFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";
import { organizationDefinition } from "./organizationDefinition";

export const repositoryAccounts = repositoryAccountFunctions(
  {
    organization,
    installed: connectors,
    components: componentsGeneric(),
    module: "repositoryAccounts",
    additionalAccountMounts: ["github"],
  },
  teamAuth(organizationDefinition.policy),
);

export const { ensure, observe, reconcile, reassign } = repositoryAccounts;
