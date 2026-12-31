import {
  componentsGeneric,
  internalActionGeneric,
  makeFunctionReference,
  type ActionBuilder,
  type FunctionReference,
  type GenericDataModel,
} from "convex/server";
import { v } from "convex/values";
import { Option, Predicate, Schema } from "effect";
import { teamFunctions, workflowHolder } from "jive-abstract-organization/app/index.js";
import { organizationDefinition } from "./organizationDefinition";
import { repositoryDeployGrants, workflowResourceGrants, type ConnectorGrantEntry } from "./resourceGrants";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;

const AttachedConnections = Schema.Array(Schema.Struct({ connection: Schema.String }));

interface GrantConnectorComponent {
  readonly connection: {
    readonly forOrganization: FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<{ readonly connection: string }>>;
    readonly allow: FunctionReference<
      "mutation",
      "internal",
      { connection: string; organization: string; holder: string; grants: Array<ConnectorGrantEntry> },
      unknown
    >;
  };
}

const isGrantConnectorComponent = (component: unknown): component is GrantConnectorComponent =>
  Predicate.isObject(component) &&
  Predicate.isObject(component["connection"]) &&
  Predicate.isNotNullish(component["connection"]["forOrganization"]) &&
  Predicate.isNotNullish(component["connection"]["allow"]);

const findGrantComponent = (components: Readonly<Record<string, object>>, mount: string): Option.Option<GrantConnectorComponent> =>
  Option.filter(Option.fromNullishOr<unknown>(components[mount]), isGrantConnectorComponent);

const teamSyncResultValidator = v.object({
  synced: v.array(v.object({ team: v.string(), mount: v.string(), connection: v.string(), grants: v.number() })),
  skipped: v.array(v.string()),
});

const holderSyncEntryValidator = v.object({
  holder: v.string(),
  mount: v.string(),
  connection: v.string(),
  grants: v.number(),
});

const syncTeamResourceGrantsRef = makeFunctionReference<
  "action",
  Record<string, never>,
  {
    readonly synced: Array<{ readonly team: string; readonly mount: string; readonly connection: string; readonly grants: number }>;
    readonly skipped: Array<string>;
  }
>("teams:syncTeamResourceGrants");

const components = componentsGeneric();

/**
 * Team membership management and IaC resource-grant synchronization for this organization.
 *
 * Team definitions and their permissions are declared as IaC in `src/index.ts`, while user-to-team
 * assignments live as database records in `organizationTeamMemberships`. `syncResourceGrants` runs idempotently on
 * deploy to push team, CI repository deploy, and workflow resource grants into the installed connectors.
 */
export const {
  bootstrapAdmin,
  listTeams,
  listMemberships,
  myTeams,
  setMemberTeams,
  removeMember,
  syncResourceGrants: syncTeamResourceGrants,
  _accountTeams,
} = teamFunctions({
  organization: organizationDefinition,
  components,
});

export const syncResourceGrants = internalAction({
  args: {},
  returns: v.object({
    ...teamSyncResultValidator.fields,
    repositoryGrants: v.array(holderSyncEntryValidator),
    workflowGrants: v.array(holderSyncEntryValidator),
  }),
  handler: async (ctx) => {
    const teamResult = await ctx.runAction(syncTeamResourceGrantsRef, {});
    const organization = organizationDefinition.name;
    const repositoryGrants: Array<{ holder: string; mount: string; connection: string; grants: number }> = [];
    const workflowGrants: Array<{ holder: string; mount: string; connection: string; grants: number }> = [];

    for (const spec of repositoryDeployGrants) {
      const maybeComponent = findGrantComponent(components, spec.mount);
      if (Option.isNone(maybeComponent)) continue;
      const connections = Schema.decodeUnknownSync(AttachedConnections)(await ctx.runQuery(maybeComponent.value.connection.forOrganization, { organization }));
      const holder = `repository:${spec.repositoryId}`;
      for (const { connection } of connections) {
        await ctx.runMutation(maybeComponent.value.connection.allow, {
          connection,
          organization,
          holder,
          grants: [...spec.grants],
        });
        repositoryGrants.push({ holder, mount: spec.mount, connection, grants: spec.grants.length });
      }
    }

    for (const spec of workflowResourceGrants) {
      const maybeComponent = findGrantComponent(components, spec.mount);
      if (Option.isNone(maybeComponent)) continue;
      const connections = Schema.decodeUnknownSync(AttachedConnections)(await ctx.runQuery(maybeComponent.value.connection.forOrganization, { organization }));
      const holder = workflowHolder(spec.workflow);
      for (const { connection } of connections) {
        await ctx.runMutation(maybeComponent.value.connection.allow, {
          connection,
          organization,
          holder,
          grants: [...spec.grants],
        });
        workflowGrants.push({ holder, mount: spec.mount, connection, grants: spec.grants.length });
      }
    }

    return {
      synced: teamResult.synced,
      skipped: teamResult.skipped,
      repositoryGrants,
      workflowGrants,
    };
  },
});
