import { componentsGeneric } from "convex/server";
import { Option } from "effect";
import { dependencyFunctions } from "jive-abstract-organization/app/index.js";
import manifest from "../../package.json";
import { connectors, organization } from "./installed";
import { repositoryAccounts } from "./repositoryAccounts";
import { findSourceHead } from "./sourceHead";

/**
 * Add connector and Add workflow: an owner names a package of Jive's public index, and this server commits it to this
 * repository through its own git host connector; the pipeline then deploys it. `dependencies` is what this server was
 * built with, which tells a deployed addition from one still deploying.
 */
export const { add, additions, recordAddition, bindLockRun, readLockRun, clearLockRun, acceptLockResult, proveLockPreparation, installAvailability } =
  dependencyFunctions({
    organization,
    connectors,
    components: componentsGeneric(),
    dependencies: manifest.dependencies,
    module: "dependencies",
    repositoryAccounts,
    checkWriteAccess: true,
    trackedLockAdd: true,
    sourceHead: (repository) => findSourceHead(repository).then(Option.getOrNull),
    installBlocked: "Lockfile preparation is disabled for this organization.",
  });
