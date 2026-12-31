import { adminSession, session, sessionModules } from "./sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type DefaultFunctionArgs,
  type FunctionReference,
  type FunctionVisibility,
  type MutationBuilder,
  type QueryBuilder,
  type RegisteredAction,
  type RegisteredMutation,
  type RegisteredQuery,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Predicate, Record, Schema } from "effect";
import { ADMIN_TEAM, teamHolder, validateOrganizationDefinition } from "jive-abstract-organization/app/index.js";
import * as connectors from "../dist/convex/connectors";
import * as keys from "../dist/convex/keys";
import { organization } from "../dist/convex/organization";
import {
  abstractOrganizationRepo,
  computeCheckWorkers,
  coreRepositories,
  docsSite,
  jiveShOrganization,
  observabilityDashboards,
  observabilityMetrics,
  observabilityMonitors,
  organizationDefinition,
  organizationRepo,
  renovateWorkers,
} from "../src/index";
import * as repositoryAccounts from "../dist/convex/repositoryAccounts";
import schema from "../dist/convex/schema";
import * as teams from "../dist/convex/teams";

const makeConnectionKey = (version = 1): string => `${version}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;

const assertionFor = (rpId: string, text = "challenge"): ArrayBuffer => {
  const sha256 = (value: string) => [...new Bun.CryptoHasher("sha256").update(value).digest()];
  return new Uint8Array([...sha256(rpId), 0x05, 0, 0, 0, 0, ...sha256(text)]).buffer;
};

const actionOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredAction<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"action", Args, Answer>(name);
const mutationOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredMutation<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"mutation", Args, Answer>(name);
const queryOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredQuery<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"query", Args, Answer>(name);

const fns = {
  teams: {
    listTeams: queryOf("teams:listTeams", teams.listTeams),
    listMemberships: queryOf("teams:listMemberships", teams.listMemberships),
    myTeams: queryOf("teams:myTeams", teams.myTeams),
    setMemberTeams: mutationOf("teams:setMemberTeams", teams.setMemberTeams),
    removeMember: mutationOf("teams:removeMember", teams.removeMember),
    syncResourceGrants: actionOf("teams:syncResourceGrants", teams.syncResourceGrants),
  },
  keys: {
    initialize: actionOf("keys:initialize", keys.initialize),
    createPasskey: actionOf("keys:createPasskey", keys.createPasskey),
    listPasskeys: queryOf("keys:listPasskeys", keys.listPasskeys),
    signPasskeyAssertion: actionOf("keys:signPasskeyAssertion", keys.signPasskeyAssertion),
    signWithSshKey: actionOf("keys:signWithSshKey", keys.signWithSshKey),
  },
  connectors: {
    groups: queryOf("connectors:groups", connectors.groups),
    discover: queryOf("connectors:discover", connectors.discover),
    call: actionOf("connectors:call", connectors.call),
    on: actionOf("connectors:on", connectors.on),
  },
};

const fakeConnectorTables = {
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
  grants: defineTable({
    connection: v.string(),
    organization: v.string(),
    holder: v.string(),
    resourceType: v.string(),
    instance: v.string(),
    permission: v.string(),
    immutableId: v.optional(v.string()),
  }).index("by_connection_holder", ["connection", "holder"]),
};
const fakeConnectorSchema = defineSchema(fakeConnectorTables);
type FakeConnectorModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof fakeConnectorTables, true>>;

const fakeQuery: QueryBuilder<FakeConnectorModel, "public"> = queryGeneric;
const fakeMutation: MutationBuilder<FakeConnectorModel, "public"> = mutationGeneric;
const fakeAction: ActionBuilder<FakeConnectorModel, "public"> = actionGeneric;

const readGrantsRef = makeFunctionReference<
  "query",
  { connection: string; holder: string },
  ReadonlyArray<{ resourceType: string; instance: string; permission: string }>
>("connection:readGrants");

const encodeNullExpiresAt = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

interface GitHubComponent {
  connection: {
    seed: FunctionReference<"mutation", "internal", { organization: string; accountId: string; accountName: string }, string>;
  };
}
const isGitHubComponent = (component: unknown): component is GitHubComponent => Predicate.isNotNullish(component);
const githubComponent = Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()["github"]), isGitHubComponent));

function fakeGitHubModules() {
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: fakeConnectorSchema }),
    "./component/connection.ts": async () => ({
      types: fakeQuery({
        args: {},
        handler: async () => [{ provider: "git-host", type: "repository", permissions: ["read", "provision", "administer", "write-source"] }],
      }),
      schema: fakeQuery({
        args: {},
        handler: async () => [
          {
            provider: "git-host",
            resourceTypes: [
              {
                name: "repository",
                module: "repositories",
                label: "Repositories",
                description: "Git repositories",
                permissions: ["read", "provision", "administer", "write-source"],
                requires: { create: "provision", get: "read", list: "read", update: "administer", remove: "administer" },
                spec: {},
                resource: {},
                changes: {},
                parent: {},
                idParts: ["organization", "repository"],
                operations: [],
              },
            ],
          },
        ],
      }),
      offers: fakeQuery({ args: {}, handler: async () => [] }),
      forOrganization: fakeQuery({
        args: { organization: v.string() },
        handler: async (ctx, { organization: org }) => {
          const rows = await ctx.db
            .query("connections")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .take(256);
          return rows.map((row) => ({
            connection: row._id,
            account: { id: row.accountId, name: row.accountName },
            ...encodeNullExpiresAt({ expiresAt: Option.none() }),
          }));
        },
      }),
      allow: fakeMutation({
        args: {
          connection: v.string(),
          organization: v.string(),
          holder: v.string(),
          grants: v.array(
            v.object({
              resourceType: v.string(),
              instance: v.string(),
              permission: v.string(),
              immutableId: v.optional(v.string()),
            }),
          ),
        },
        handler: async (ctx, args) => {
          const existing = await ctx.db
            .query("grants")
            .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
            .take(256);
          for (const row of existing) await ctx.db.delete(row._id);
          for (const grant of args.grants) {
            await ctx.db.insert("grants", {
              connection: args.connection,
              organization: args.organization,
              holder: args.holder,
              resourceType: grant.resourceType,
              instance: grant.instance,
              permission: grant.permission,
              ...Record.getSomes({ immutableId: Option.fromUndefinedOr(grant.immutableId) }),
            });
          }
        },
      }),
      seed: fakeMutation({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
      }),
      readGrants: fakeQuery({
        args: { connection: v.string(), holder: v.string() },
        handler: async (ctx, args) =>
          await ctx.db
            .query("grants")
            .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
            .take(256),
      }),
    }),
    "./component/repositories.ts": async () => ({
      get: fakeAction({
        args: {
          connection: v.string(),
          caller: v.object({ holder: v.string(), organization: v.string() }),
          id: v.string(),
        },
        handler: async (ctx, args) => {
          const grants = await ctx.runQuery(readGrantsRef, {
            connection: args.connection,
            holder: args.caller.holder,
          });
          const ok = grants.some(
            (g) => g.resourceType === "repository" && g.permission === "read" && (g.instance === "*" || g.instance === args.id.toLowerCase()),
          );
          if (!ok) {
            return {
              status: "refused",
              reason: `${args.caller.holder} has no grant of "read" on the repository "${args.id}"`,
            };
          }
          return {
            status: "found",
            resource: { id: args.id.toLowerCase(), holderUsed: args.caller.holder },
          };
        },
      }),
    }),
  };
}

function emptyConnectorModules() {
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: fakeConnectorSchema }),
    "./component/connection.ts": async () => ({
      types: fakeQuery({ args: {}, handler: async () => [] }),
      schema: fakeQuery({ args: {}, handler: async () => [] }),
      offers: fakeQuery({ args: {}, handler: async () => [] }),
      forOrganization: fakeQuery({ args: { organization: v.string() }, handler: async () => [] }),
      allow: fakeMutation({
        args: {
          connection: v.string(),
          organization: v.string(),
          holder: v.string(),
          grants: v.array(
            v.object({
              resourceType: v.string(),
              instance: v.string(),
              permission: v.string(),
              immutableId: v.optional(v.string()),
            }),
          ),
        },
        handler: async () => {},
      }),
    }),
  };
}

function makeFixture() {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    ...sessionModules,
    "./app/keys.ts": async () => keys,
    "./app/connectors.ts": async () => connectors,
    "./app/repositoryAccounts.ts": async () => repositoryAccounts,
  });
  t.registerComponent("github", fakeConnectorSchema, fakeGitHubModules());
  for (const mount of ["packageRegistryNpm", "backendHostConvex", "taskBoardJira", "cloudflare", "computeDigitalOcean", "maple"]) {
    t.registerComponent(mount, fakeConnectorSchema, emptyConnectorModules());
  }
  return t;
}

describe("jive-sh declarative organizationDefinition", () => {
  test("declares default admin, engineering, and operators teams alongside core resources and passes audit validation", () => {
    expect(validateOrganizationDefinition(organizationDefinition, Option.some(organization))).toEqual([]);
    expect(organizationDefinition.name).toBe(organization);
    expect(organizationDefinition.teamNames).toEqual([ADMIN_TEAM, "engineering", "operators"]);
    expect(Option.map(organizationDefinition.findTeam(ADMIN_TEAM), (team) => team.capabilities)).toEqual(Option.some(["*"]));
    expect(jiveShOrganization.id).toBe("jive-sh");
    expect(jiveShOrganization.maybeImmutableId).toEqual(Option.some("214628231"));
    expect(organizationDefinition.resources).toContain(jiveShOrganization);
    expect(organizationRepo.id).toBe("jive-sh/organization");
    expect(abstractOrganizationRepo.id).toBe("jive-sh/jive-abstract-organization");
    expect(coreRepositories.resources.map((resource) => resource.id)).toEqual(["jive-sh/organization", "jive-sh/jive-abstract-organization"]);
    expect(computeCheckWorkers.id).toBe("jive-compute-test");
    expect(renovateWorkers.id).toBe("renovate");
    expect(observabilityMetrics.id).toBe("*");
    expect(observabilityDashboards.id).toBe("*");
    expect(observabilityMonitors.id).toBe("*");
    expect(docsSite.id).toBe("jive-sh/docs");
    expect(Option.map(organizationDefinition.findTeam(ADMIN_TEAM), (team) => team.resourceGrants)).toEqual(
      Option.some([
        {
          kind: "resource",
          provider: "compute",
          resourceType: "worker",
          module: "workers",
          connectorMount: "computeDigitalOcean",
          instance: "renovate",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("renovateWorkers"),
          permissions: ["administer", "run"],
        },
        {
          kind: "resource",
          provider: "observability",
          resourceType: "metric",
          module: "metrics",
          connectorMount: "maple",
          instance: "*",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("observabilityMetrics"),
          permissions: ["read"],
        },
        {
          kind: "resource",
          provider: "observability",
          resourceType: "dashboard",
          module: "dashboards",
          connectorMount: "maple",
          instance: "*",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("observabilityDashboards"),
          permissions: ["read", "write"],
        },
        {
          kind: "resource",
          provider: "observability",
          resourceType: "monitor",
          module: "monitors",
          connectorMount: "maple",
          instance: "*",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("observabilityMonitors"),
          permissions: ["read", "write"],
        },
        {
          kind: "resource",
          provider: "static-site-host",
          resourceType: "site",
          module: "sites",
          connectorMount: "cloudflare",
          instance: "jive-sh/docs",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("docsSite"),
          permissions: ["administer", "preview", "publish"],
        },
      ]),
    );
    expect(Option.map(organizationDefinition.findTeam("engineering"), (team) => team.resourceGrants)).toEqual(
      Option.some([
        {
          kind: "resource",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          instance: "jive-sh/organization",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("organizationRepo"),
          permissions: ["read"],
        },
        {
          kind: "resource",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          instance: "jive-sh/jive-abstract-organization",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("abstractOrganizationRepo"),
          permissions: ["read"],
        },
      ]),
    );
    expect(Option.map(organizationDefinition.findTeam("operators"), (team) => team.resourceGrants)).toEqual(
      Option.some([
        {
          kind: "resource",
          provider: "compute",
          resourceType: "worker",
          module: "workers",
          connectorMount: "computeDigitalOcean",
          instance: "jive-compute-test",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("computeCheckWorkers"),
          permissions: ["run"],
        },
        {
          kind: "resource",
          provider: "compute",
          resourceType: "worker",
          module: "workers",
          connectorMount: "computeDigitalOcean",
          instance: "renovate",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("renovateWorkers"),
          permissions: ["administer", "run"],
        },
        {
          kind: "resource",
          provider: "observability",
          resourceType: "metric",
          module: "metrics",
          connectorMount: "maple",
          instance: "*",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("observabilityMetrics"),
          permissions: ["read"],
        },
        {
          kind: "resource",
          provider: "observability",
          resourceType: "dashboard",
          module: "dashboards",
          connectorMount: "maple",
          instance: "*",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("observabilityDashboards"),
          permissions: ["read"],
        },
        {
          kind: "resource",
          provider: "observability",
          resourceType: "monitor",
          module: "monitors",
          connectorMount: "maple",
          instance: "*",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("observabilityMonitors"),
          permissions: ["read"],
        },
      ]),
    );
  });
});

describe("teams Convex functions and permission enforcement", () => {
  let maybeSavedConnectionKey: Option.Option<string> = Option.none();

  beforeEach(() => {
    maybeSavedConnectionKey = Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
    process.env["CONNECTION_KEY"] = makeConnectionKey();
  });

  afterEach(() => {
    if (Option.isNone(maybeSavedConnectionKey)) delete process.env["CONNECTION_KEY"];
    else process.env["CONNECTION_KEY"] = maybeSavedConnectionKey.value;
  });

  test("manages N-team assignments, enforces keys and connectors permissions, and routes connectors:call through team:engineering", async () => {
    const t = makeFixture();
    const owner = await adminSession(t, { account: "acct-owner" });
    const alice = await session(t, { account: "acct-alice" });
    const bob = await session(t, { account: "acct-bob" });

    // The creator is the initial admin; unassigned member has zero teams.
    const initialOwner = await t.query(fns.teams.listTeams, owner);
    expect(initialOwner.callerTeams).toEqual([ADMIN_TEAM]);
    expect(initialOwner.canManage).toBe(true);
    expect((await t.query(fns.teams.myTeams, alice)).teams).toEqual([]);

    // Unassigned member is refused on keys, connectors, and team management.
    await expect(t.query(fns.keys.listPasskeys, alice)).rejects.toThrow(/KeyAccessRefused/);
    await expect(t.query(fns.connectors.groups, alice)).rejects.toThrow(/Only a member/);
    expect((await t.query(fns.connectors.discover, alice)).status).toBe("refused");
    await expect(
      t.mutation(fns.teams.setMemberTeams, {
        ...alice,
        account: "acct-alice",
        teams: [ADMIN_TEAM],
      }),
    ).rejects.toThrow(/TeamAccessRefused/);

    // Owner assigns Alice to multiple teams (`engineering` + `operators`).
    const assigned = await t.mutation(fns.teams.setMemberTeams, {
      ...owner,
      account: "acct-alice",
      teams: ["operators", "engineering"],
    });
    expect(assigned).toEqual({ account: "acct-alice", teams: ["engineering", "operators"] });
    expect((await t.query(fns.teams.myTeams, alice)).teams).toEqual(["engineering", "operators"]);
    expect((await t.query(fns.teams.listMemberships, owner)).memberships).toEqual([
      { account: "acct-alice", teams: ["engineering", "operators"] },
      { account: "acct-owner", teams: [ADMIN_TEAM] },
    ]);

    // Last-admin protection and unknown team rejection.
    await expect(
      t.mutation(fns.teams.setMemberTeams, {
        ...owner,
        account: "acct-owner",
        teams: ["engineering"],
      }),
    ).rejects.toThrow(/LastAdminRefused/);
    await expect(
      t.mutation(fns.teams.setMemberTeams, {
        ...owner,
        account: "acct-bob",
        teams: ["unknown-team"],
      }),
    ).rejects.toThrow(/TeamNotFound/);

    // Initialize keys and create passkey as admin.
    await t.action(fns.keys.initialize, {});
    const npmPasskey = await t.action(fns.keys.createPasskey, {
      ...owner,
      rpId: "www.npmjs.com",
    });

    // Alice (`engineering` + `operators`) can read keys & connectors, but cannot sign keys or manage connectors.
    expect((await t.query(fns.keys.listPasskeys, alice)).length).toBe(1);
    const groups = await t.query(fns.connectors.groups, alice);
    expect(groups.canConnect).toBe(false);
    const discovered = await t.query(fns.connectors.discover, alice);
    expect(discovered.status).toBe("discovered");
    if (discovered.status === "discovered") {
      expect(discovered.canManage).toBe(false);
      expect(discovered.declaredResources).toContainEqual({
        provider: "git-host",
        resourceType: "organization",
        connectorMount: "github",
        id: "jive-sh",
        immutableId: "214628231",
        name: "jiveShOrganization",
      });
    }
    await expect(
      t.action(fns.keys.signPasskeyAssertion, {
        ...alice,
        rpId: "www.npmjs.com",
        credentialId: npmPasskey.credentialId,
        signedBytes: assertionFor("www.npmjs.com"),
      }),
    ).rejects.toThrow(/KeyAccessRefused/);
    await expect(
      t.action(fns.keys.signWithSshKey, {
        ...alice,
        data: new Uint8Array([1, 2, 3]).buffer,
      }),
    ).rejects.toThrow(/KeyAccessRefused/);

    // Seed a GitHub connection and sync IaC resource grants into the connector.
    const connectionId = await t.mutation(githubComponent.connection.seed, {
      organization,
      accountId: "gh-jive-sh",
      accountName: "jive-sh",
    });

    const syncResult = await t.action(fns.teams.syncResourceGrants, {});
    expect(syncResult.synced).toEqual([{ team: "engineering", mount: "github", connection: connectionId, grants: 2 }]);

    // Alice calls `connectors:call` on both declared core repositories -> routed through `team:engineering`!
    const orgRepoResult = await t.action(fns.connectors.call, {
      ...alice,
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "get",
      args: { id: "jive-sh/organization" },
    });
    expect(orgRepoResult).toEqual({
      status: "found",
      resource: { id: "jive-sh/organization", holderUsed: teamHolder("engineering") },
    });

    const abstractRepoResult = await t.action(fns.connectors.call, {
      ...alice,
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "get",
      args: { id: "jive-sh/jive-abstract-organization" },
    });
    expect(abstractRepoResult).toEqual({
      status: "found",
      resource: { id: "jive-sh/jive-abstract-organization", holderUsed: teamHolder("engineering") },
    });

    // Undeclared repository is refused.
    const otherRepoResult = await t.action(fns.connectors.call, {
      ...alice,
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "get",
      args: { id: "jive-sh/other-secret-repo" },
    });
    expect(Schema.is(Schema.Struct({ status: Schema.Literal("refused") }))(otherRepoResult)).toBe(true);

    // Promote Bob to admin, then Bob removes Alice -> Alice immediately loses access.
    await t.mutation(fns.teams.setMemberTeams, {
      ...owner,
      account: "acct-bob",
      teams: [ADMIN_TEAM],
    });
    await t.mutation(fns.teams.removeMember, { ...bob, account: "acct-alice" });
    await expect(t.query(fns.keys.listPasskeys, alice)).rejects.toThrow(/KeyAccessRefused/);
  });

  test("syncs admin and operators grants for renovate compute workers and wildcard maple observability metrics and routes connectors:on through them", async () => {
    const computeComponent = Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()["computeDigitalOcean"]), isGitHubComponent));
    const mapleComponent = Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()["maple"]), isGitHubComponent));

    const t = convexTest(schema, {
      "./app/_generated/api.ts": async () => ({}),
      ...sessionModules,
      "./app/keys.ts": async () => keys,
      "./app/connectors.ts": async () => connectors,
      "./app/repositoryAccounts.ts": async () => repositoryAccounts,
    });
    t.registerComponent("github", fakeConnectorSchema, emptyConnectorModules());
    for (const mount of ["packageRegistryNpm", "backendHostConvex", "taskBoardJira", "cloudflare"]) {
      t.registerComponent(mount, fakeConnectorSchema, emptyConnectorModules());
    }
    t.registerComponent("computeDigitalOcean", fakeConnectorSchema, {
      "./component/_generated/api.ts": async () => ({}),
      "./component/schema.ts": async () => ({ default: fakeConnectorSchema }),
      "./component/connection.ts": async () => ({
        types: fakeQuery({
          args: {},
          handler: async () => [{ provider: "compute", type: "worker", permissions: ["run", "administer"] }],
        }),
        schema: fakeQuery({
          args: {},
          handler: async () => [
            {
              provider: "compute",
              resourceTypes: [
                {
                  name: "worker",
                  module: "workers",
                  label: "Workers",
                  description: "Compute workers",
                  permissions: ["run", "administer"],
                  requires: { create: "run", get: "run", list: "administer", update: "administer", remove: "run" },
                  spec: {},
                  resource: {},
                  changes: {},
                  parent: {},
                  idParts: ["pool", "name"],
                  operations: [],
                },
              ],
            },
          ],
        }),
        forOrganization: fakeQuery({
          args: { organization: v.string() },
          handler: async (ctx, { organization: org }) => {
            const rows = await ctx.db
              .query("connections")
              .withIndex("by_organization", (q) => q.eq("organization", org))
              .take(256);
            return rows.map((row) => ({
              connection: row._id,
              account: { id: row.accountId, name: row.accountName },
              ...encodeNullExpiresAt({ expiresAt: Option.none() }),
            }));
          },
        }),
        allow: fakeMutation({
          args: {
            connection: v.string(),
            organization: v.string(),
            holder: v.string(),
            grants: v.array(
              v.object({
                resourceType: v.string(),
                instance: v.string(),
                permission: v.string(),
                immutableId: v.optional(v.string()),
              }),
            ),
          },
          handler: async (ctx, args) => {
            const existing = await ctx.db
              .query("grants")
              .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
              .take(256);
            for (const row of existing) await ctx.db.delete(row._id);
            for (const grant of args.grants) {
              await ctx.db.insert("grants", {
                connection: args.connection,
                organization: args.organization,
                holder: args.holder,
                resourceType: grant.resourceType,
                instance: grant.instance,
                permission: grant.permission,
                ...Record.getSomes({ immutableId: Option.fromUndefinedOr(grant.immutableId) }),
              });
            }
          },
        }),
        seed: fakeMutation({
          args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
          handler: async (ctx, args) => await ctx.db.insert("connections", args),
        }),
        readGrants: fakeQuery({
          args: { connection: v.string(), holder: v.string() },
          handler: async (ctx, args) =>
            await ctx.db
              .query("grants")
              .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
              .take(256),
        }),
      }),
      "./component/workers.ts": async () => ({
        create: fakeAction({
          args: {
            connection: v.string(),
            caller: v.object({ holder: v.string(), organization: v.string() }),
            spec: v.object({ pool: v.string(), name: v.string() }),
          },
          handler: async (ctx, args) => {
            const grants = await ctx.runQuery(readGrantsRef, { connection: args.connection, holder: args.caller.holder });
            const ok = grants.some((g) => g.resourceType === "worker" && g.permission === "run" && (g.instance === "*" || g.instance === args.spec.pool));
            if (!ok) {
              return { status: "refused", reason: `${args.caller.holder} has no grant of "run" on worker pool "${args.spec.pool}"` };
            }
            return { status: "created", resource: { id: `${args.spec.pool}/${args.spec.name}`, holderUsed: args.caller.holder } };
          },
        }),
        list: fakeAction({
          args: {
            connection: v.string(),
            caller: v.object({ holder: v.string(), organization: v.string() }),
            parent: v.object({ pool: v.string() }),
          },
          handler: async (ctx, args) => {
            const grants = await ctx.runQuery(readGrantsRef, { connection: args.connection, holder: args.caller.holder });
            const ok = grants.some(
              (g) => g.resourceType === "worker" && g.permission === "administer" && (g.instance === "*" || g.instance === args.parent.pool),
            );
            if (!ok) {
              return { status: "refused", reason: `${args.caller.holder} has no grant of "administer" on worker pool "${args.parent.pool}"` };
            }
            return { status: "listed", items: [], holderUsed: args.caller.holder };
          },
        }),
      }),
    });
    t.registerComponent("maple", fakeConnectorSchema, {
      "./component/_generated/api.ts": async () => ({}),
      "./component/schema.ts": async () => ({ default: fakeConnectorSchema }),
      "./component/connection.ts": async () => ({
        types: fakeQuery({
          args: {},
          handler: async () => [
            { provider: "observability", type: "metric", permissions: ["read", "ingest"] },
            { provider: "observability", type: "dashboard", permissions: ["read", "write"] },
          ],
        }),
        schema: fakeQuery({
          args: {},
          handler: async () => [
            {
              provider: "observability",
              resourceTypes: [
                {
                  name: "metric",
                  module: "metrics",
                  label: "Metrics",
                  description: "Observability metrics",
                  permissions: ["read", "ingest"],
                  requires: { create: "ingest", get: "read", list: "read", update: "ingest", remove: "ingest" },
                  spec: {},
                  resource: {},
                  changes: {},
                  parent: {},
                  idParts: ["namespace", "name"],
                  operations: [
                    {
                      name: "query",
                      requires: "read",
                      idArguments: [],
                      args: { id: { fieldType: { type: "string" }, optional: false } },
                      returns: { type: "any" },
                    },
                  ],
                },
                {
                  name: "dashboard",
                  module: "dashboards",
                  label: "Dashboards",
                  description: "Observability dashboards",
                  permissions: ["read", "write"],
                  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
                  spec: {},
                  resource: {},
                  changes: {},
                  parent: {},
                  idParts: ["namespace", "dashboard"],
                  operations: [],
                },
              ],
            },
          ],
        }),
        forOrganization: fakeQuery({
          args: { organization: v.string() },
          handler: async (ctx, { organization: org }) => {
            const rows = await ctx.db
              .query("connections")
              .withIndex("by_organization", (q) => q.eq("organization", org))
              .take(256);
            return rows.map((row) => ({
              connection: row._id,
              account: { id: row.accountId, name: row.accountName },
              ...encodeNullExpiresAt({ expiresAt: Option.none() }),
            }));
          },
        }),
        allow: fakeMutation({
          args: {
            connection: v.string(),
            organization: v.string(),
            holder: v.string(),
            grants: v.array(
              v.object({
                resourceType: v.string(),
                instance: v.string(),
                permission: v.string(),
                immutableId: v.optional(v.string()),
              }),
            ),
          },
          handler: async (ctx, args) => {
            const existing = await ctx.db
              .query("grants")
              .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
              .take(256);
            for (const row of existing) await ctx.db.delete(row._id);
            for (const grant of args.grants) {
              await ctx.db.insert("grants", {
                connection: args.connection,
                organization: args.organization,
                holder: args.holder,
                resourceType: grant.resourceType,
                instance: grant.instance,
                permission: grant.permission,
                ...Record.getSomes({ immutableId: Option.fromUndefinedOr(grant.immutableId) }),
              });
            }
          },
        }),
        seed: fakeMutation({
          args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
          handler: async (ctx, args) => await ctx.db.insert("connections", args),
        }),
        readGrants: fakeQuery({
          args: { connection: v.string(), holder: v.string() },
          handler: async (ctx, args) =>
            await ctx.db
              .query("grants")
              .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
              .take(256),
        }),
      }),
      "./component/metrics.ts": async () => ({
        list: fakeAction({
          args: {
            connection: v.string(),
            caller: v.object({ holder: v.string(), organization: v.string() }),
            parent: v.object({ namespace: v.string() }),
          },
          handler: async (ctx, args) => {
            const grants = await ctx.runQuery(readGrantsRef, { connection: args.connection, holder: args.caller.holder });
            const ok = grants.some((g) => g.resourceType === "metric" && g.permission === "read" && g.instance === "*");
            if (!ok) {
              return { status: "refused", reason: `${args.caller.holder} has no grant of "read" on metrics "${args.parent.namespace}"` };
            }
            return { status: "listed", items: [{ id: `${args.parent.namespace}/runs`, holderUsed: args.caller.holder }] };
          },
        }),
      }),
      "./component/dashboards.ts": async () => ({
        list: fakeAction({
          args: {
            connection: v.string(),
            caller: v.object({ holder: v.string(), organization: v.string() }),
            parent: v.object({ namespace: v.string() }),
          },
          handler: async (ctx, args) => {
            const grants = await ctx.runQuery(readGrantsRef, { connection: args.connection, holder: args.caller.holder });
            const ok = grants.some((g) => g.resourceType === "dashboard" && g.permission === "read" && g.instance === "*");
            if (!ok) {
              return { status: "refused", reason: `${args.caller.holder} has no grant of "read" on the dashboard "*"` };
            }
            return { status: "listed", items: [{ id: `${args.parent.namespace}/dash_1`, holderUsed: args.caller.holder }] };
          },
        }),
        create: fakeAction({
          args: {
            connection: v.string(),
            caller: v.object({ holder: v.string(), organization: v.string() }),
            spec: v.object({ namespace: v.string(), name: v.string() }),
          },
          handler: async (ctx, args) => {
            const grants = await ctx.runQuery(readGrantsRef, { connection: args.connection, holder: args.caller.holder });
            const ok = grants.some(
              (g) => g.resourceType === "dashboard" && g.permission === "write" && (g.instance === "*" || g.instance === args.spec.namespace),
            );
            if (!ok) {
              return { status: "refused", reason: `${args.caller.holder} has no grant of "write" on dashboard "${args.spec.namespace}"` };
            }
            return { status: "ready", resource: { id: `${args.spec.namespace}/dash_created`, holderUsed: args.caller.holder } };
          },
        }),
      }),
    });

    const owner = await adminSession(t, { account: "acct-owner" });
    const operator = await session(t, { account: "acct-operator" });
    const engineer = await session(t, { account: "acct-engineer" });
    await t.mutation(fns.teams.setMemberTeams, {
      ...owner,
      account: "acct-operator",
      teams: ["operators"],
    });
    await t.mutation(fns.teams.setMemberTeams, {
      ...owner,
      account: "acct-engineer",
      teams: ["engineering"],
    });

    const doConnectionId = await t.mutation(computeComponent.connection.seed, {
      organization,
      accountId: "do-jive-sh",
      accountName: "jive-sh-do",
    });
    const mapleConnectionId = await t.mutation(mapleComponent.connection.seed, {
      organization,
      accountId: "maple-jive-sh",
      accountName: "jive-sh-maple",
    });

    const syncResult = await t.action(fns.teams.syncResourceGrants, {});
    expect(syncResult.synced).toEqual([
      { team: ADMIN_TEAM, mount: "computeDigitalOcean", connection: doConnectionId, grants: 2 },
      { team: "operators", mount: "computeDigitalOcean", connection: doConnectionId, grants: 3 },
      { team: ADMIN_TEAM, mount: "maple", connection: mapleConnectionId, grants: 3 },
      { team: "operators", mount: "maple", connection: mapleConnectionId, grants: 2 },
    ]);

    // Admin and operators can create & list workers in the `renovate` pool; engineering is refused.
    expect(
      await t.action(fns.connectors.on, {
        ...owner,
        provider: "compute",
        resource: "worker",
        action: "create",
        args: { spec: { pool: "renovate", name: "runner" } },
      }),
    ).toMatchObject({
      status: "answered",
      result: { status: "created", resource: { id: "renovate/runner", holderUsed: teamHolder(ADMIN_TEAM) } },
    });
    expect(
      await t.action(fns.connectors.on, {
        ...operator,
        provider: "compute",
        resource: "worker",
        action: "list",
        args: { parent: { pool: "renovate" } },
      }),
    ).toMatchObject({
      status: "answered",
      result: { status: "listed", holderUsed: teamHolder("operators") },
    });
    expect(
      await t.action(fns.connectors.on, {
        ...engineer,
        provider: "compute",
        resource: "worker",
        action: "create",
        args: { spec: { pool: "renovate", name: "runner" } },
      }),
    ).toMatchObject({ status: "refused" });

    // Admin and operators can read metrics in any namespace (wildcard `*`) on maple; engineering is refused.
    expect(
      await t.action(fns.connectors.on, {
        ...owner,
        provider: "observability",
        resource: "metric",
        action: "list",
        args: { parent: { namespace: "cicd" } },
      }),
    ).toMatchObject({
      status: "answered",
      result: { status: "listed", items: [{ id: "cicd/runs", holderUsed: teamHolder(ADMIN_TEAM) }] },
    });
    expect(
      await t.action(fns.connectors.on, {
        ...operator,
        provider: "observability",
        resource: "metric",
        action: "list",
        args: { parent: { namespace: "cicd" } },
      }),
    ).toMatchObject({
      status: "answered",
      result: { status: "listed", items: [{ id: "cicd/runs", holderUsed: teamHolder("operators") }] },
    });
    expect(
      await t.action(fns.connectors.on, {
        ...engineer,
        provider: "observability",
        resource: "metric",
        action: "list",
        args: { parent: { namespace: "cicd" } },
      }),
    ).toMatchObject({ status: "refused" });

    // Admin reads & creates dashboards; operators reads dashboards and is refused on create; engineering is refused.
    expect(
      await t.action(fns.connectors.on, {
        ...owner,
        provider: "observability",
        resource: "dashboard",
        action: "list",
        args: { parent: { namespace: "cicd" } },
      }),
    ).toMatchObject({
      status: "answered",
      result: { status: "listed", items: [{ id: "cicd/dash_1", holderUsed: teamHolder(ADMIN_TEAM) }] },
    });
    expect(
      await t.action(fns.connectors.on, {
        ...owner,
        provider: "observability",
        resource: "dashboard",
        action: "create",
        args: { spec: { namespace: "cicd", name: "CI/CD Pipeline Metrics by Step" } },
      }),
    ).toMatchObject({
      status: "answered",
      result: { status: "ready", resource: { id: "cicd/dash_created", holderUsed: teamHolder(ADMIN_TEAM) } },
    });
    expect(
      await t.action(fns.connectors.on, {
        ...operator,
        provider: "observability",
        resource: "dashboard",
        action: "list",
        args: { parent: { namespace: "cicd" } },
      }),
    ).toMatchObject({
      status: "answered",
      result: { status: "listed", items: [{ id: "cicd/dash_1", holderUsed: teamHolder("operators") }] },
    });
    expect(
      await t.action(fns.connectors.on, {
        ...operator,
        provider: "observability",
        resource: "dashboard",
        action: "create",
        args: { spec: { namespace: "cicd", name: "CI/CD Pipeline Metrics by Step" } },
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await t.action(fns.connectors.on, {
        ...engineer,
        provider: "observability",
        resource: "dashboard",
        action: "list",
        args: { parent: { namespace: "cicd" } },
      }),
    ).toMatchObject({ status: "refused" });
  });
});
