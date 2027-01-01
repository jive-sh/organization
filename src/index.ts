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
  REPOSITORY_GRANTS_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  TEAM_DEFAULTS,
  connector,
  connectorResourceGrant,
  createOrganization,
  defineRepositoryGrants,
  defineTeam,
  defineWorkflowGrants,
  orgPermissions,
  resourceGroup,
  resourceProvider,
} from "jive-abstract-organization";
import { computeCheck } from "jive-agentic-workflow-compute-check/workflows";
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
import { workflows } from "./workflows";

/** The one worker pool the compute connector, the launcher and the worker API are scoped to: the compute check's. */
const workerScopedPool = "jive-compute-test";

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
  componentEnv: { WORKER_SCOPED_POOL: workerScopedPool },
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
  { connector: computeDigitalOcean, id: workerScopedPool },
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
    computeProvider.permissions.worker.run(computeCheckWorkers),
    computeProvider.grant(renovateWorkers, ["run", "administer"]),
    observabilityProvider.permissions.metric.read(observabilityMetrics),
    observabilityProvider.permissions.dashboard.read(observabilityDashboards),
    observabilityProvider.permissions.monitor.read(observabilityMonitors),
  ],
});

/** Declarative Cloudflare deploy grant for `jive-sh/edge` (`repository:1518534141`), evaluated in organization code. */
export const edgeDeployGrants = defineRepositoryGrants({
  ...REPOSITORY_GRANTS_DEFAULTS,
  repositoryId: "1518534141",
  maybeRepository: Option.some("jive-sh/edge"),
  permissions: [backendHostProvider.permissions.deployment.deploy(jiveEdgeDeployment)],
});

/** Declarative Cloudflare Pages and DNS deploy grants for `jive-sh/docs` (`repository:1444982662`), evaluated in organization code. */
export const docsDeployGrants = defineRepositoryGrants({
  ...REPOSITORY_GRANTS_DEFAULTS,
  repositoryId: "1444982662",
  maybeRepository: Option.some("jive-sh/docs"),
  permissions: [
    staticSiteHostProvider.grant(docsSite, ["publish", "administer"]),
    connectorResourceGrant({
      connector: cloudflare,
      provider: "domain-host",
      resourceType: "zone",
      module: "zones",
      instance: "jive.sh",
      maybeImmutableId: Option.none(),
      permissions: ["read"],
    }),
    // `domain-host.record` requires `*` until zone/hostname-scoped record grants exist (jive-sh/jive-resource-provider-domain-host#3).
    connectorResourceGrant({
      connector: cloudflare,
      provider: "domain-host",
      resourceType: "record",
      module: "records",
      instance: "*",
      maybeImmutableId: Option.none(),
      permissions: ["read", "write"],
    }),
  ],
});

/**
 * What `dependencyUpdates` may do on GitHub beyond the resources it is bound to: read and update any repository the
 * connection reaches, and read, update, comment on and merge their pull requests. Evaluated in organization code.
 */
export const dependencyUpdatesGrants = defineWorkflowGrants({
  workflow: dependencyUpdates.name,
  permissions: [
    connectorResourceGrant({
      connector: github,
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      instance: "*",
      maybeImmutableId: Option.none(),
      permissions: ["read", "write-source"],
    }),
    connectorResourceGrant({
      connector: github,
      provider: "git-host",
      resourceType: "pullRequest",
      module: "pullRequests",
      instance: "*",
      maybeImmutableId: Option.none(),
      permissions: ["read", "write-source", "comment", "merge"],
    }),
  ],
});

/**
 * Declarative Infrastructure-as-Code definition of the `jive-sh` organization: its installed connectors, workflows,
 * declared resources, teams, repository and workflow grants, worker/compute/repository-account wiring, and custom Convex
 * extensions under `src/extensions/`. `jive-organization cicd build` compiles this file into `dist/convex/`.
 */
export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: manifest.jive.organization.name,
  connectors: [github, packageRegistryNpm, backendHostConvex, taskBoardJira, cloudflare, computeDigitalOcean, maple],
  workflows,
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
  repositoryGrants: [edgeDeployGrants, docsDeployGrants],
  workflowGrants: [dependencyUpdatesGrants],
  maybeWorkers: Option.some({
    ...ORGANIZATION_WORKERS_DEFAULTS,
    workWorkflows: [skillRefinement.name, dependencyUpdates.name, computeCheck.name],
    intakeWorkflows: [skillRefinement.name],
    workerModelResources: {
      [skillRefinement.name]: ["writer1", "writer2", "writer3", "writer4", "jev"],
      [dependencyUpdates.name]: ["migrator1", "migrator2"],
    },
    requirePackageVersionFor: [skillRefinement.name],
    maybeWorkerScopedPool: Option.some(workerScopedPool),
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
    maybeWorkerScopedPool: Option.some(workerScopedPool),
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
    verifyPublicSourceHead: true,
    maybeInstallBlocked: Option.some("Lockfile preparation is disabled for this organization."),
  }),
  comments: true,
  proposals: true,
  maybeExtensions: Option.some({
    ...ORGANIZATION_EXTENSIONS_DEFAULTS,
    directory: "src/extensions",
    overrideModules: ["workflows"],
  }),
});

export default organizationDefinition;
