import {
  componentsGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type FunctionReference,
  type GenericQueryCtx,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v } from "convex/values";
import { Array, Option, Predicate, Schema } from "effect";
import { authorizePersonCapability, resolvePersonCaller, teamAuth } from "jive-abstract-organization/app/index.js";
import { organization } from "./installed";
import { organizationDefinition } from "./organizationDefinition";
import { repositoryAccounts } from "./repositoryAccounts";
import audited from "./npmTrustTargets.json";
import { npmTrustTarget as target } from "./npmTrustSchema";
import type schema from "./schema";

type DataModel = DataModelFromSchemaDefinition<typeof schema>;
const query: QueryBuilder<DataModel, "public"> = queryGeneric;
const internalQuery: QueryBuilder<DataModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<DataModel, "internal"> = internalMutationGeneric;

const mount = "packageRegistryNpm";
const publicPrefix = mount + ":";
const workflowFile = "pipeline.yml";
type Target = typeof target.type;
/** A stored private target, as `npmTrustPrivateTargets` keeps it. The repositories' accounts are read with a context that knows no table. */
const PrivateTarget = Schema.Struct({
  packageName: Schema.String,
  repositoryId: Schema.String,
  repository: Schema.Struct({ owner: Schema.String, name: Schema.String }),
  environment: Schema.String,
});
const readPrivateTarget = Schema.decodeUnknownSync(PrivateTarget);
const row = v.object({ ...target.fields, verified: v.boolean() });
type Row = typeof row.type;

/** The functions of jive-connector-npm's component this module calls. */
interface NpmComponent {
  connection: { forOrganization: FunctionReference<"query", "internal", { organization: string }, { connection: string }[]> };
  trustData: {
    targets: FunctionReference<"query", "internal", { organization: string; connection: string; targets: Target[] }, Row[]>;
    ensureAuditedGrants: FunctionReference<"mutation", "internal", { organization: string; connection: string; targets: Target[] }, number>;
  };
}
// Convex types a component's functions only in the generated API. One that isn't there fails when it is called.
const isNpmComponent = (component: unknown): component is NpmComponent => Predicate.isNotNullish(component);
const npm = Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[mount]), isNpmComponent));

const fullNameOf = ({ repository }: Pick<Target, "repository">) => `${repository.owner}/${repository.name}`;
const isRenamed = (live: { readonly name: string }, target: Target) => live.name.toLowerCase() !== fullNameOf(target).toLowerCase();

/** Only accounts with permission to manage connectors can see the trust targets. */
async function canManageConnectors(ctx: Pick<GenericQueryCtx<DataModel>, "db">, sessionToken: string) {
  const answer = await resolvePersonCaller(ctx, { organization, sessionToken });
  if (answer.status !== "allowed") return false;
  return authorizePersonCapability(ctx, {
    organization,
    person: answer.caller,
    teams: teamAuth(organizationDefinition.policy),
    capability: "connectors:manage",
    ownerOnlyFallback: true,
  });
}

/** Observed repositories and any stored npm account pin, checked independently of the multi-account picker. */
async function observedRepositories(ctx: Pick<GenericQueryCtx<DataModel>, "db" | "runQuery">) {
  const known = await repositoryAccounts.knownRepositories(ctx);
  return Promise.all(
    known.map(async (repo) => {
      const maybePin = Option.fromNullOr(
        await ctx.db
          .query("repositoryConnectorAccounts")
          .withIndex("by_repository_and_mount", (q) => q.eq("repositoryId", repo.id).eq("mount", mount))
          .unique(),
      );
      return {
        ...repo,
        maybeConnectionId: Option.map(maybePin, ({ connection }) => publicPrefix + connection),
      };
    }),
  );
}

async function candidates(ctx: GenericQueryCtx<DataModel>, connection: string): Promise<Row[]> {
  const accounts = await ctx.runQuery(npm.connection.forOrganization, { organization });
  if (!accounts.some((account) => account.connection === connection)) return [];
  const observed = await observedRepositories(ctx);
  const privateTargets = (await ctx.db.query("npmTrustPrivateTargets").withIndex("by_creation_time").take(512)).map((stored): Target =>
    readPrivateTarget(stored),
  );
  const targets = [...audited, ...privateTargets].filter((target) => {
    const maybeLive = Array.findFirst(observed, ({ id }) => id === target.repositoryId);
    if (Option.exists(maybeLive, (live) => isRenamed(live, target))) return false;
    // A repository that uses no account yet takes the only one there is.
    return Option.match(
      Option.flatMap(maybeLive, (live) => live.maybeConnectionId),
      {
        onNone: () => accounts.length === 1,
        onSome: (connectionId) => connectionId === publicPrefix + connection,
      },
    );
  });
  return ctx.runQuery(npm.trustData.targets, { organization, connection, targets });
}

export const eligible = internalQuery({
  args: { connection: v.string() },
  returns: v.array(row),
  handler: (ctx, { connection }) => candidates(ctx, connection),
});

export const list = query({
  args: { sessionToken: v.string() },
  handler: async (ctx, args) => {
    if (!(await canManageConnectors(ctx, args.sessionToken))) return {};
    const accounts = await ctx.runQuery(npm.connection.forOrganization, { organization });
    const lists = await Promise.all(
      accounts.map(
        async ({ connection }) =>
          [
            publicPrefix + connection,
            (await candidates(ctx, connection))
              .map(({ packageName, repository, environment, verified }) => ({
                packageName,
                repository: fullNameOf({ repository }),
                workflowFile,
                environment,
                verified,
              }))
              .sort((a, b) => a.packageName.localeCompare(b.packageName)),
          ] as const,
      ),
    );
    return Object.fromEntries(lists);
  },
});

/** Deploy-time enrolment of the approved publisher migration. Existing grants are preserved. */
export const syncApprovedGrants = internalMutation({
  args: { privateTargets: v.array(target) },
  handler: async (ctx, { privateTargets }) => {
    if (privateTargets.length > 50 || privateTargets.some(({ repository, environment }) => repository.owner !== "jive-sh" || environment !== "latest"))
      throw new Error("A private npm trust target is outside the migration.");
    const accounts = await ctx.runQuery(npm.connection.forOrganization, { organization });
    const maybeOnly = Option.filter(Array.head(accounts), () => accounts.length === 1);
    if (Option.isNone(maybeOnly)) throw new Error("The migration requires one connected npm account.");
    const { connection } = maybeOnly.value;
    const observed = await observedRepositories(ctx);
    const targets = [...audited, ...privateTargets];
    if (
      targets.some((target) =>
        Option.exists(
          Array.findFirst(observed, ({ id }) => id === target.repositoryId),
          (live) => isRenamed(live, target) || Option.exists(live.maybeConnectionId, (connectionId) => connectionId !== publicPrefix + connection),
        ),
      )
    )
      throw new Error("An audited repository's binding changed.");
    const added = await ctx.runMutation(npm.trustData.ensureAuditedGrants, { organization, connection, targets });
    for (const target of privateTargets) {
      const maybePrevious = Option.fromNullOr(
        await ctx.db
          .query("npmTrustPrivateTargets")
          .withIndex("by_package", (q) => q.eq("packageName", target.packageName))
          .unique(),
      );
      if (Option.isNone(maybePrevious)) {
        await ctx.db.insert("npmTrustPrivateTargets", target);
        continue;
      }
      const previous = readPrivateTarget(maybePrevious.value);
      if (
        previous.repositoryId !== target.repositoryId ||
        previous.repository.name !== target.repository.name ||
        previous.repository.owner !== target.repository.owner ||
        previous.environment !== target.environment
      ) {
        throw new Error("A private npm trust target's binding changed.");
      }
    }
    return { packages: targets.length, added };
  },
});
