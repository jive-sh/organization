import { Option } from "effect";
import {
  ADMIN_TEAM,
  CONNECTOR_SPEC_DEFAULTS,
  ORGANIZATION_COMPUTE_DEFAULTS,
  ORGANIZATION_DEFAULTS,
  ORGANIZATION_DEPENDENCIES_DEFAULTS,
  ORGANIZATION_EXTENSIONS_DEFAULTS,
  ORGANIZATION_FEEDBACK_DEFAULTS,
  ORGANIZATION_REPOSITORY_ACCOUNTS_DEFAULTS,
  ORGANIZATION_WORKERS_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  TEAM_DEFAULTS,
  connector,
  createOrganization,
  defineTeam,
  orgPermissions,
  resourceGroup,
  resourceProvider,
} from "jive-abstract-organization";
import { commandDocMaintenance, commandDocMaintenanceHourly } from "jive-agentic-workflow-command-doc-maintenance/workflows";
import { withoutStyleJudge } from "jive-agentic-workflow-comment-answering";
import { commentAnswering } from "jive-agentic-workflow-comment-answering/workflows";
import { computeAlwaysCheck, computeCheck, computeMirrorCheck, computeMountCheck } from "jive-agentic-workflow-compute-check/workflows";
import { workflowNames as computeWorkflowNames } from "jive-agentic-workflow-compute-check/workflow-names";
import { dependencyUpdates } from "jive-agentic-workflow-dependency-updates/workflows";
import { retraction } from "jive-agentic-workflow-skill-refinement";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { cloudflareIdentity } from "jive-connector-cloudflare";
import { convexIdentity } from "jive-connector-convex";
import { digitalOceanIdentity } from "jive-connector-digitalocean";
import { githubIdentity } from "jive-connector-github";
import { jiraIdentity } from "jive-connector-jira";
import { mapleIdentity } from "jive-connector-maple";
import { npmIdentity } from "jive-connector-npm";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { compute } from "jive-resource-provider-compute";
import { gitHost } from "jive-resource-provider-git-host";
import { observability } from "jive-resource-provider-observability";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import manifest from "../package.json";
import { computeScope } from "./extensions/computeScope";
export {
  repositoryDeployGrants,
  workflowResourceGrants,
  type ConnectorGrantEntry,
  type RepositoryDeployGrantSpec,
  type WorkflowResourceGrantSpec,
} from "./extensions/resourceGrants";

export const github = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "github",
  identity: githubIdentity,
  componentEnv: { REQUIRE_ACCOUNT_ACTIVATION: "true" },
});

export const packageRegistryNpm = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "packageRegistryNpm",
  identity: npmIdentity,
  componentEnv: { REQUIRE_ACCOUNT_ACTIVATION: "true" },
});

export const backendHostConvex = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "backendHostConvex",
  identity: convexIdentity,
});

export const taskBoardJira = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "taskBoardJira",
  identity: jiraIdentity,
  componentEnv: { REQUIRE_ACCOUNT_ACTIVATION: "true" },
});

export const cloudflare = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "cloudflare",
  identity: cloudflareIdentity,
  componentEnv: { REQUIRE_ACCOUNT_ACTIVATION: "true" },
});

export const computeDigitalOcean = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "computeDigitalOcean",
  identity: digitalOceanIdentity,
  componentEnv: { WORKER_SCOPED_POOL: computeScope.workerScopedPool },
});

export const maple = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "maple",
  identity: mapleIdentity,
});

export const backendHostProvider = resourceProvider(backendHostWithDeployments);
export const gitHostProvider = resourceProvider(gitHost);
export const computeProvider = resourceProvider(compute);
export const observabilityProvider = resourceProvider(observability);
export const staticSiteHostProvider = resourceProvider(staticSiteHost);

export const jiveShOrganization = gitHostProvider.resource(
  "organization",
  { connector: github, id: "jive-sh" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeImmutableId: Option.some("214628231"), maybeName: Option.some("jiveShOrganization") },
);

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

export const edgeRepo = gitHostProvider.resource(
  "repository",
  { connector: github, id: "jive-sh/edge" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("edgeRepo") },
);

export const packageIndexRepo = gitHostProvider.resource(
  "repository",
  { connector: github, id: "jive-sh/package-index" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("packageIndexRepo") },
);

export const jiveEdgeDeployment = backendHostProvider.resource(
  "deployment",
  { connector: cloudflare, id: "jive-edge" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("jiveEdgeDeployment") },
);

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

export const observabilityDashboards = observabilityProvider.resource(
  "dashboard",
  { connector: maple, id: "*" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("observabilityDashboards") },
);

export const observabilityMonitors = observabilityProvider.resource(
  "monitor",
  { connector: maple, id: "*" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("observabilityMonitors") },
);

export const docsSite = staticSiteHostProvider.resource(
  "site",
  { connector: cloudflare, id: "jive-sh/docs" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("docsSite") },
);

export const adminTeam = defineTeam({
  ...TEAM_DEFAULTS,
  name: ADMIN_TEAM,
  maybeDescription: Option.some(
    "Full administrative access to the organization, Renovate compute workers, Maple observability metrics, dashboards, and monitors, and the Cloudflare Pages docs site.",
  ),
  permissions: [
    orgPermissions.all,
    computeProvider.grant(renovateWorkers, ["run", "administer"]),
    observabilityProvider.permissions.metric.read(observabilityMetrics),
    observabilityProvider.grant(observabilityDashboards, ["read", "write"]),
    observabilityProvider.grant(observabilityMonitors, ["read", "write"]),
    staticSiteHostProvider.grant(docsSite, ["preview", "publish", "administer"]),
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
  maybeDescription: Option.some("Operate workflows, read organization status and observability metrics, dashboards, and monitors, and run compute workers."),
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
    observabilityProvider.permissions.dashboard.read(observabilityDashboards),
    observabilityProvider.permissions.monitor.read(observabilityMonitors),
  ],
});

/**
 * Declarative Infrastructure-as-Code definition of the `jive-sh` organization: its installed connectors, workflows,
 * declared resources, teams, worker/compute/repository-account wiring, and custom Convex extensions under
 * `src/extensions/`. `jive-organization cicd build` compiles this file into `dist/convex/`.
 */
export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: manifest.jive.organization.name,
  connectors: [github, packageRegistryNpm, backendHostConvex, taskBoardJira, cloudflare, computeDigitalOcean, maple],
  workflows: [
    computeCheck,
    computeAlwaysCheck,
    computeMountCheck,
    computeMirrorCheck,
    withoutStyleJudge(commentAnswering.graph),
    {
      ...skillRefinement,
      maybeReview: Option.some({ step: "judge", revision: "draftAgain", approval: "winner", rejection: "noWinner", failure: "failed" }),
    },
    commandDocMaintenance,
    commandDocMaintenanceHourly,
    dependencyUpdates,
  ],
  resources: [
    jiveShOrganization,
    coreRepositories,
    edgeRepo,
    packageIndexRepo,
    jiveEdgeDeployment,
    computeCheckWorkers,
    renovateWorkers,
    observabilityMetrics,
    observabilityDashboards,
    observabilityMonitors,
    docsSite,
  ],
  teams: [adminTeam, engineeringTeam, operatorsTeam],
  maybeWorkers: Option.some({
    ...ORGANIZATION_WORKERS_DEFAULTS,
    workWorkflows: [skillRefinement.name, dependencyUpdates.name, ...computeWorkflowNames],
    intakeWorkflows: [skillRefinement.name],
    workerModelResources: {
      [skillRefinement.name]: ["writer1", "writer2", "writer3", "writer4", "jev"],
      [dependencyUpdates.name]: ["migrator1", "migrator2"],
    },
    requirePackageVersionFor: [skillRefinement.name],
    maybeWorkerScopedPool: Option.some(computeScope.workerScopedPool),
    maybeFeedback: Option.some({
      ...ORGANIZATION_FEEDBACK_DEFAULTS,
      workflow: skillRefinement.name,
      maybeRetraction: Option.some(retraction),
    }),
  }),
  maybeCompute: Option.some({
    ...ORGANIZATION_COMPUTE_DEFAULTS,
    mount: "computeDigitalOcean",
    system: "digitalocean",
    maybeWorkerScopedPool: Option.some(computeScope.workerScopedPool),
    launcher: true,
  }),
  maybeRepositoryAccounts: Option.some({
    ...ORGANIZATION_REPOSITORY_ACCOUNTS_DEFAULTS,
    additionalAccountMounts: ["github"],
  }),
  maybeDependencies: Option.some({
    ...ORGANIZATION_DEPENDENCIES_DEFAULTS,
    checkWriteAccess: true,
    trackedLockAdd: true,
    maybeInstallBlocked: Option.some("Lockfile preparation is disabled for this organization."),
  }),
  comments: true,
  proposals: true,
  maybeExtensions: Option.some({
    ...ORGANIZATION_EXTENSIONS_DEFAULTS,
    directory: "src/extensions",
    maybeExtraTablesModule: Option.some("./extraTables"),
    overrideModules: ["installedWorkflows", "workflows", "workers", "computeLauncher", "dependencies", "teams"],
  }),
});

export default organizationDefinition;
