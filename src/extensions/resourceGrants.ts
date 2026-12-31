export interface ConnectorGrantEntry {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

export interface RepositoryDeployGrantSpec {
  readonly repository: string;
  readonly repositoryId: string;
  readonly mount: string;
  readonly grants: ReadonlyArray<ConnectorGrantEntry>;
}

export interface WorkflowResourceGrantSpec {
  readonly workflow: string;
  readonly mount: string;
  readonly grants: ReadonlyArray<ConnectorGrantEntry>;
}

/**
 * Declarative CI pipeline repository grants synced to installed connectors on deploy under holder `repository:<id>`
 * (matching `jobHolder` checked by `/ci/connectors/issue`).
 */
export const repositoryDeployGrants: ReadonlyArray<RepositoryDeployGrantSpec> = [
  {
    repository: "jive-sh/edge",
    repositoryId: "1518534141",
    mount: "cloudflare",
    grants: [{ resourceType: "deployment", instance: "jive-edge", permission: "deploy" }],
  },
  {
    // The git mirror proof's one temporary 50 GiB share (jive-sh/workflow-platform#60), which it creates with
    // `createFresh` and removes with `removeExact`. This grant reaches that share and no other, and no droplet.
    repository: "jive-sh/organization",
    repositoryId: "1477074706",
    mount: "computeDigitalOcean",
    grants: [{ resourceType: "filesystem", instance: "jive-compute-test/compute-mirror-temporary", permission: "administer" }],
  },
];

/**
 * Declarative workflow connector grants synced to installed connectors on deploy under holder `workflow:<name>`.
 */
export const workflowResourceGrants: ReadonlyArray<WorkflowResourceGrantSpec> = [
  {
    workflow: "dependencyUpdates",
    mount: "github",
    grants: [
      { resourceType: "repository", instance: "*", permission: "read" },
      { resourceType: "repository", instance: "*", permission: "write-source" },
      { resourceType: "pullRequest", instance: "*", permission: "read" },
      { resourceType: "pullRequest", instance: "*", permission: "write-source" },
      { resourceType: "pullRequest", instance: "*", permission: "comment" },
      { resourceType: "pullRequest", instance: "*", permission: "merge" },
    ],
  },
];
