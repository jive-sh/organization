import { Option } from "effect";
import {
  ADMIN_TEAM,
  ORGANIZATION_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  TEAM_DEFAULTS,
  connector,
  createOrganization,
  defineTeam,
  orgPermissions,
  resourceGroup,
  resourceProvider,
} from "jive-abstract-organization/app/index.js";
import { cloudflareIdentity } from "jive-connector-cloudflare";
import { convexIdentity } from "jive-connector-convex";
import { digitalOceanIdentity } from "jive-connector-digitalocean";
import { githubIdentity } from "jive-connector-github";
import { jiraIdentity } from "jive-connector-jira";
import { mapleIdentity } from "jive-connector-maple";
import { npmIdentity } from "jive-connector-npm";
import { compute } from "jive-resource-provider-compute";
import { gitHost } from "jive-resource-provider-git-host";
import { observability } from "jive-resource-provider-observability";
import { organization, workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";

export const github = connector({
  mount: "github",
  identity: githubIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

export const packageRegistryNpm = connector({
  mount: "packageRegistryNpm",
  identity: npmIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

export const backendHostConvex = connector({
  mount: "backendHostConvex",
  identity: convexIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

export const taskBoardJira = connector({
  mount: "taskBoardJira",
  identity: jiraIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

export const cloudflare = connector({
  mount: "cloudflare",
  identity: cloudflareIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

export const computeDigitalOcean = connector({
  mount: "computeDigitalOcean",
  identity: digitalOceanIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

export const maple = connector({
  mount: "maple",
  identity: mapleIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

export const gitHostProvider = resourceProvider(gitHost);
export const computeProvider = resourceProvider(compute);
export const observabilityProvider = resourceProvider(observability);

export const organizationRepo = gitHostProvider.resource(
  "repository",
  { connector: github, id: "jive-sh/organization" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("organizationRepo") },
);

export const abstractOrganizationRepo = gitHostProvider.resource(
  "repository",
  { connector: github, id: "jive-sh/jive-abstract-organization" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("abstractOrganizationRepo") },
);

export const coreRepositories = resourceGroup("core-repositories", [organizationRepo, abstractOrganizationRepo]);

export const computeCheckWorkers = computeProvider.resource(
  "worker",
  { connector: computeDigitalOcean, id: "jive-compute-test" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("computeCheckWorkers") },
);

export const renovateWorkers = computeProvider.resource(
  "worker",
  { connector: computeDigitalOcean, id: "renovate" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("renovateWorkers") },
);

export const observabilityMetrics = observabilityProvider.resource(
  "metric",
  { connector: maple, id: "*" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("observabilityMetrics") },
);

export const adminTeam = defineTeam({
  ...TEAM_DEFAULTS,
  name: ADMIN_TEAM,
  maybeDescription: Option.some("Full administrative access to the organization, Renovate compute workers, and Maple observability metrics."),
  permissions: [
    orgPermissions.all,
    computeProvider.grant(renovateWorkers, ["run", "administer"]),
    observabilityProvider.permissions.metric.read(observabilityMetrics),
  ],
});

export const engineeringTeam = defineTeam({
  ...TEAM_DEFAULTS,
  name: "engineering",
  maybeDescription: Option.some("Read connectors, workflows, dependencies, keys, and teams; comment on workflows; and read core repositories."),
  permissions: [
    orgPermissions.connectors.read,
    orgPermissions.workflows.read,
    orgPermissions.workflows.comment,
    orgPermissions.dependencies.read,
    orgPermissions.keys.read,
    orgPermissions.teams.read,
    gitHostProvider.permissions.repository.read(coreRepositories),
  ],
});

export const operatorsTeam = defineTeam({
  ...TEAM_DEFAULTS,
  name: "operators",
  maybeDescription: Option.some("Operate workflows, read organization status and observability metrics, and run compute workers."),
  permissions: [
    orgPermissions.connectors.read,
    orgPermissions.workflows.read,
    orgPermissions.workflows.manage,
    orgPermissions.workflows.comment,
    orgPermissions.dependencies.read,
    orgPermissions.keys.read,
    orgPermissions.teams.read,
    orgPermissions.compute.grant,
    computeProvider.permissions.worker.run(computeCheckWorkers),
    computeProvider.grant(renovateWorkers, ["run", "administer"]),
    observabilityProvider.permissions.metric.read(observabilityMetrics),
  ],
});

/**
 * Declarative Infrastructure-as-Code definition of the `jive-sh` organization: its installed connectors, workflows,
 * declared resources, and teams. The built-in `admin` team (`orgPermissions.all`) carries Renovate compute and Maple
 * observability metric read grants alongside full administrative capabilities.
 */
export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: organization,
  connectors: [github, packageRegistryNpm, backendHostConvex, taskBoardJira, cloudflare, computeDigitalOcean, maple],
  workflowNames,
  workflows,
  resources: [coreRepositories, computeCheckWorkers, renovateWorkers, observabilityMetrics],
  teams: [adminTeam, engineeringTeam, operatorsTeam],
});
