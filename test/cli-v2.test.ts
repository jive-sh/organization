import { adminSession, session, sessionModules } from "./sessions";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import {
  actionGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v } from "convex/values";
import { Array, Option, Schema } from "effect";
import {
  CI_CALLER_PATH,
  CI_DEPLOY_FINALIZE_PATH,
  CI_DEPLOY_PUSH_PATH,
  CI_DEPLOY_UPLOAD_URL_PATH,
  CI_DISCOVER_PATH,
  CONNECTOR_OAUTH_CALLBACK_PATH,
  deriveOrgSessionToken,
  CI_ON_PATH,
  GITHUB_OWNER_ID_VARIABLE,
  SHARED_PIPELINE_WORKFLOW_REF,
} from "jive-abstract-organization/app/index.js";
import * as connectors from "../dist/convex/connectors";
import http from "../dist/convex/http";
import { organization } from "../dist/convex/organization";
import * as repositoryAccounts from "../dist/convex/repositoryAccounts";
import schema from "../dist/convex/schema";
import { at, NOTHING } from "./answers";

const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const GITHUB_OWNER_ID = "999001";

const mapleComponentSchema = defineSchema({
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
  pendingDevices: defineTable({
    owner: v.string(),
    organization: v.string(),
    requestId: v.string(),
    accountName: v.string(),
    complete: v.boolean(),
  }).index("by_request", ["requestId"]),
});

type Model = DataModelFromSchemaDefinition<typeof mapleComponentSchema>;
const mapleQuery: QueryBuilder<Model, "public"> = queryGeneric;
const mapleMutation: MutationBuilder<Model, "public"> = mutationGeneric;

interface MetricCall {
  readonly connection: string;
  readonly organization: string;
  readonly args: unknown;
}
const lastMetricCallOf = (calls: ReadonlyArray<MetricCall>) => Option.map(Array.last(calls), ({ organization: org, args }) => ({ organization: org, args }));

const mapleProviderSchema = [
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
        spec: NOTHING,
        resource: NOTHING,
        changes: NOTHING,
        parent: NOTHING,
        operations: [
          {
            name: "query",
            requires: "read",
            idArguments: [],
            args: {
              id: { fieldType: { type: "string" }, optional: false },
              expr: { fieldType: { type: "string" }, optional: false },
            },
            returns: { type: "any" },
          },
          {
            name: "ingestBatch",
            requires: "ingest",
            idArguments: [],
            args: {
              id: { fieldType: { type: "string" }, optional: false },
              metrics: { fieldType: { type: "array", element: { type: "any" } }, optional: false },
            },
            returns: { type: "any" },
          },
        ],
      },
    ],
  },
];

function emptyConnectorModules() {
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: async () => [] }),
      offers: queryGeneric({ args: {}, handler: async () => [] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: async () => [] }),
    }),
  };
}

function mapleComponentModules(calls: Array<MetricCall>) {
  let nextDeviceSeq = 1;
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: mapleComponentSchema }),
    "./component/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: async () => [{ provider: "observability", type: "metric", permissions: ["read", "ingest"] }],
      }),
      offers: queryGeneric({
        args: {},
        handler: async () => [
          {
            provider: "observability",
            resourceType: "metric",
            label: "Metrics",
            description: "Query metrics",
            permissions: ["read", "ingest"],
          },
        ],
      }),
      schema: queryGeneric({
        args: {},
        handler: async () => mapleProviderSchema,
      }),
      forOrganization: mapleQuery({
        args: { organization: v.string() },
        handler: async (ctx, { organization: org }) => {
          const rows = await ctx.db
            .query("connections")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .take(256);
          return rows.map((row) => ({
            connection: row._id,
            account: { id: row.accountId, name: row.accountName },
            expiresAt: NOTHING,
            resources: [{ provider: "observability", resourceType: "metric" }],
          }));
        },
      }),
      activateAdditionalAccounts: mutationGeneric({
        args: { organization: v.string() },
        handler: async () => {},
      }),
      disconnect: actionGeneric({
        args: { connection: v.string(), organization: v.string(), forgetUnreadable: v.optional(v.boolean()) },
        handler: async (ctx, { connection }) => {
          await ctx.runMutation(makeFunctionReference<"mutation">("connection:_remove"), { connection });
          return { status: "disconnected" as const };
        },
      }),
      _remove: mapleMutation({
        args: { connection: v.string() },
        handler: async (ctx, { connection }) => {
          const maybeId = Option.fromNullOr(ctx.db.normalizeId("connections", connection));
          if (Option.isSome(maybeId)) await ctx.db.delete(maybeId.value);
        },
      }),
      _insert: mapleMutation({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
      }),
    }),
    "./component/deviceSignIn.ts": async () => ({
      start: actionGeneric({
        args: { owner: v.string(), organization: v.string(), requested: v.optional(v.any()), inputs: v.optional(v.any()) },
        handler: async (ctx, { owner, organization: org }) => {
          const requestId = `req-${nextDeviceSeq++}`;
          await ctx.runMutation(makeFunctionReference<"mutation">("deviceSignIn:_insertPending"), {
            owner,
            organization: org,
            requestId,
            accountName: `maple-acct-${requestId}`,
          });
          return {
            status: "started" as const,
            requestId,
            verificationUrl: "https://maple.example/device",
            userCode: `CODE-${requestId}`,
            expiresAt: Date.now() + 600_000,
            pollAfterMs: 1_000,
          };
        },
      }),
      poll: actionGeneric({
        args: { owner: v.string(), requestId: v.string(), organization: v.string(), uses: v.any() },
        handler: async (ctx, { requestId, organization: org }) => {
          const maybePending = Array.head<unknown>(
            await ctx.runQuery(makeFunctionReference<"query", { requestId: string }, unknown[]>("deviceSignIn:_getPending"), { requestId }),
          );
          if (Option.isNone(maybePending)) return { status: "expired" as const };
          const accountName = String(at(maybePending.value, "accountName"));
          const connectionId = await ctx.runMutation(makeFunctionReference<"mutation">("connection:_insert"), {
            organization: org,
            accountId: `id-${requestId}`,
            accountName,
          });
          return { status: "connected" as const, account: accountName, connectionId };
        },
      }),
      present: queryGeneric({
        args: { owner: v.string(), organization: v.string(), requestId: v.string() },
        handler: async () => {},
      }),
      _insertPending: mapleMutation({
        args: { owner: v.string(), organization: v.string(), requestId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => {
          await ctx.db.insert("pendingDevices", { ...args, complete: true });
        },
      }),
      _getPending: mapleQuery({
        args: { requestId: v.string() },
        handler: async (ctx, { requestId }) =>
          await ctx.db
            .query("pendingDevices")
            .withIndex("by_request", (q) => q.eq("requestId", requestId))
            .take(256),
      }),
    }),
    "./component/metrics.ts": async () => ({
      query: actionGeneric({
        args: { connection: v.string(), organization: v.string(), id: v.string(), expr: v.string() },
        handler: async (_ctx, { connection, organization: org, id, expr }) => {
          calls.push({ connection, organization: org, args: { id, expr } });
          return { series: [{ connection, organization: org, id, expr }] };
        },
      }),
      ingestBatch: actionGeneric({
        args: { connection: v.string(), organization: v.string(), id: v.string(), metrics: v.array(v.any()) },
        handler: async (_ctx, { connection, organization: org, id, metrics }) => {
          calls.push({ connection, organization: org, args: { id, metrics } });
          return { status: "accepted", count: metrics.length };
        },
      }),
    }),
  };
}

interface Addition {
  readonly package: string;
  readonly version: string;
  readonly commit: string;
  readonly repository: string;
  readonly deployed: boolean;
}

function makeFixture({ pendingAdditions }: { readonly pendingAdditions: ReadonlyArray<Addition> } = { pendingAdditions: [] }) {
  const metricCalls = Array.empty<MetricCall>();
  const dependencyAddCalls = Array.empty<string>();

  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/connectors.ts": async () => connectors,
    "./app/repositoryAccounts.ts": async () => repositoryAccounts,
    ...sessionModules,
    "./app/http.ts": async () => ({ default: http }),
    "./app/dependencies.ts": async () => ({
      additions: queryGeneric({
        args: { sessionToken: v.string() },
        handler: async () => ({ status: "read" as const, additions: pendingAdditions }),
      }),
      add: actionGeneric({
        args: { package: v.string(), sessionToken: v.string() },
        handler: async (_ctx, { package: pkg }) => {
          dependencyAddCalls.push(pkg);
          return {
            status: "committed" as const,
            package: pkg,
            version: "0.1.0",
            commit: "abc1234",
            repository: "jive-sh/organization",
          };
        },
      }),
    }),
  });

  t.registerComponent("maple", mapleComponentSchema, mapleComponentModules(metricCalls));
  for (const mount of ["github", "packageRegistryNpm", "backendHostConvex", "taskBoardJira", "cloudflare", "computeDigitalOcean"]) {
    t.registerComponent(mount, defineSchema({}), emptyConnectorModules());
  }
  return { t, metricCalls, dependencyAddCalls };
}

const toBase64Url = (input: Uint8Array | string): string => {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return Buffer.from(bytes).toString("base64url");
};

async function makeOidcSigner() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "test-kid-1", alg: "RS256", use: "sig" };
  const sign = async (claims: Record<string, unknown>): Promise<string> => {
    const header = toBase64Url(JSON.stringify({ alg: "RS256", kid: "test-kid-1", typ: "JWT" }));
    const payload = toBase64Url(JSON.stringify(claims));
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${header}.${payload}`));
    return `${header}.${payload}.${toBase64Url(new Uint8Array(sig))}`;
  };
  return { jwks: { keys: [publicJwk] }, sign };
}

const maybeOriginalOwnerId = Option.fromUndefinedOr(process.env[GITHUB_OWNER_ID_VARIABLE]);
const originalFetch = globalThis.fetch;

beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
});

afterEach(() => {
  if (Option.isSome(maybeOriginalOwnerId)) process.env[GITHUB_OWNER_ID_VARIABLE] = maybeOriginalOwnerId.value;
  else delete process.env[GITHUB_OWNER_ID_VARIABLE];
  globalThis.fetch = originalFetch;
});

test("connectors module preserves existing exports and wires every 0.34.0 CLI v2 endpoint and 0.35.0 runDeploySetup internal action", async () => {
  const expectedExports = [
    // Existing exports
    "connections",
    "serverEnvironment",
    "configurePasskeySigners",
    "runDeploySetup",
    "call",
    "issue",
    "sealForImport",
    "groups",
    "request",
    "startSignIn",
    "pollSignIn",
    "disconnect",
    "markPasskeyVerified",
    // CLI v2 public functions
    "discover",
    "connect",
    "pollConnect",
    "on",
    "setProviderDefault",
    "clearProviderDefault",
    "setBinding",
    "removeBinding",
    // CLI v2 internal state helpers
    "_cliState",
    "_recordConnectionAlias",
    "_deleteConnectionAlias",
    "_recordPendingConnect",
    "_readPendingConnect",
    "_clearPendingConnect",
  ];
  for (const name of expectedExports) {
    expect(Object.hasOwn(connectors, name)).toBe(true);
  }
  expect("allow" in connectors).toBe(false);
  expect("caller" in connectors).toBe(false);
  expect(connectors.runDeploySetup.isAction).toBe(true);
  expect(connectors.runDeploySetup.isInternal).toBe(true);
  expect("isPublic" in connectors.runDeploySetup).toBe(false);

  const { t } = makeFixture();
  const report = await t.action(makeFunctionReference<"action">("connectors:runDeploySetup"), {
    resources: [],
  });
  expect(report).toEqual({ status: "ready", results: [] });
});

test("CLI v2 auth gates: unauthenticated and wrong-org refused; members can discover/on but only owners manage", async () => {
  const { t } = makeFixture();
  const owner = await adminSession(t, { account: "owner-1" });
  const member = await session(t, { account: "member-1" });
  const otherOrgOwner = {
    sessionToken: await deriveOrgSessionToken("other-1", "other-org"),
  };

  // Unauthenticated callers are refused everywhere.
  expect(
    await t.query(makeFunctionReference<"query">("connectors:discover"), {
      sessionToken: "jive_org_unknown",
    }),
  ).toMatchObject({ status: "refused" });

  expect(
    await t.action(makeFunctionReference<"action">("connectors:connect"), {
      sessionToken: "jive_org_unknown",
      connector: "maple",
    }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("connectors:disconnect"), {
      sessionToken: "jive_org_unknown",
      connection: "maple.default",
    }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("connectors:on"), {
      sessionToken: "jive_org_unknown",
      provider: "observability",
      resource: "metric",
      action: "query",
      args: { expr: "up" },
    }),
  ).toMatchObject({ status: "refused" });

  // Wrong-org owner is refused.
  expect(await t.query(makeFunctionReference<"query">("connectors:discover"), otherOrgOwner)).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("connectors:connect"), {
      ...otherOrgOwner,
      connector: "maple",
    }),
  ).toMatchObject({ status: "refused" });

  // Assign member-1 to the engineering team so they can read connectors without managing them.
  await t.mutation(makeFunctionReference<"mutation">("teams:setMemberTeams"), {
    ...owner,
    account: "member-1",
    teams: ["engineering"],
  });

  // Member can discover (canManage: false) but cannot connect/disconnect/set defaults/bindings.
  const memberDiscover = await t.query(makeFunctionReference<"query">("connectors:discover"), member);
  expect(memberDiscover).toMatchObject({ status: "discovered", organization, canManage: false });
  expect(
    await t.action(makeFunctionReference<"action">("connectors:connect"), {
      ...member,
      connector: "maple",
    }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("connectors:pollConnect"), {
      ...member,
      connector: "maple",
      requestId: "req-1",
    }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("connectors:disconnect"), {
      ...member,
      connection: "maple.default",
    }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.mutation(makeFunctionReference<"mutation">("connectors:setProviderDefault"), { ...member, provider: "observability", connection: "maple.default" }),
  ).toMatchObject({ status: "refused" });
  expect(await t.mutation(makeFunctionReference<"mutation">("connectors:clearProviderDefault"), { ...member, provider: "observability" })).toMatchObject({
    status: "refused",
  });
  expect(
    await t.mutation(makeFunctionReference<"mutation">("connectors:setBinding"), {
      ...member,
      scopeKind: "workflow",
      scopeId: "wf",
      provider: "observability",
      connection: "maple.default",
    }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.mutation(makeFunctionReference<"mutation">("connectors:removeBinding"), {
      ...member,
      scopeKind: "workflow",
      scopeId: "wf",
      provider: "observability",
    }),
  ).toMatchObject({ status: "refused" });

  // Owner discovers with canManage: true.
  expect(await t.query(makeFunctionReference<"query">("connectors:discover"), owner)).toMatchObject({
    status: "discovered",
    organization,
    canManage: true,
  });
});

test("connect auto-installs uninstalled connectors via dependencies:add and reports alreadyPending idempotently", async () => {
  const { t, dependencyAddCalls } = makeFixture();
  const owner = await adminSession(t, { account: "owner-1" });

  const installing = await t.action(makeFunctionReference<"action">("connectors:connect"), { ...owner, connector: "linear" });
  expect(installing).toEqual({
    status: "installing",
    connector: "linear",
    package: "jive-connector-linear",
    version: "0.1.0",
    commit: "abc1234",
    repository: "jive-sh/organization",
    alreadyPending: false,
  });
  expect(dependencyAddCalls).toEqual(["jive-connector-linear"]);

  const pendingFixture = makeFixture({
    pendingAdditions: [{ package: "jive-connector-linear", version: "0.1.0", commit: "abc1234", repository: "jive-sh/organization", deployed: false }],
  });
  const pendingOwner = await adminSession(pendingFixture.t, {
    account: "owner-1",
  });
  const already = await pendingFixture.t.action(makeFunctionReference<"action">("connectors:connect"), { ...pendingOwner, connector: "linear" });
  expect(already).toEqual({
    status: "installing",
    connector: "linear",
    package: "jive-connector-linear",
    version: "0.1.0",
    commit: "abc1234",
    repository: "jive-sh/organization",
    alreadyPending: true,
  });
  expect(pendingFixture.dependencyAddCalls).toEqual([]);
});

test("connect, pollConnect, discover, defaults, bindings, on precedence, and disconnect work end to end", async () => {
  const { t, metricCalls } = makeFixture();
  const owner = await adminSession(t, { account: "owner-1" });
  const member = await session(t, { account: "member-1" });
  await t.mutation(makeFunctionReference<"mutation">("teams:setMemberTeams"), {
    ...owner,
    account: "member-1",
    teams: ["operators"],
  });

  // Connect default maple account via device-code flow.
  const startedDefault = await t.action(makeFunctionReference<"action">("connectors:connect"), { ...owner, connector: "maple" });
  expect(startedDefault).toMatchObject({ status: "waiting", connector: "maple", id: "default", ref: "maple.default" });
  const connectedDefault = await t.action(makeFunctionReference<"action">("connectors:pollConnect"), {
    ...owner,
    connector: "maple",
    requestId: at(startedDefault, "requestId"),
  });
  expect(connectedDefault).toMatchObject({ status: "connected", connector: "maple", id: "default", ref: "maple.default" });

  // Duplicate active alias is refused.
  expect(
    await t.action(makeFunctionReference<"action">("connectors:connect"), {
      ...owner,
      connector: "maple",
    }),
  ).toMatchObject({ status: "refused" });

  // Connect second maple account under explicit alias `staging`.
  const startedStaging = await t.action(makeFunctionReference<"action">("connectors:connect"), { ...owner, connector: "maple", id: "staging" });
  expect(startedStaging).toMatchObject({ status: "waiting", connector: "maple", id: "staging", ref: "maple.staging" });
  const connectedStaging = await t.action(makeFunctionReference<"action">("connectors:pollConnect"), {
    ...owner,
    connector: "maple",
    requestId: at(startedStaging, "requestId"),
  });
  expect(connectedStaging).toMatchObject({ status: "connected", connector: "maple", id: "staging", ref: "maple.staging" });

  // Discover reports first-connected default (`maple.default`), switches to configured default (`maple.staging`).
  const discovered1 = await t.query(makeFunctionReference<"query">("connectors:discover"), member);
  expect(at(discovered1, "status")).toBe("discovered");
  expect(at(discovered1, "defaults", "observability")).toMatchObject({ ref: "maple.default", source: "first-connected" });

  expect(
    await t.mutation(makeFunctionReference<"mutation">("connectors:setProviderDefault"), { ...owner, provider: "observability", connection: "maple.staging" }),
  ).toMatchObject({ status: "updated", provider: "observability", ref: "maple.staging" });

  const discovered2 = await t.query(makeFunctionReference<"query">("connectors:discover"), member);
  expect(at(discovered2, "defaults", "observability")).toMatchObject({ ref: "maple.staging", source: "configured" });

  // Bind workflow `alerts` to `maple.default` to test precedence: explicit > binding > default.
  expect(
    await t.mutation(makeFunctionReference<"mutation">("connectors:setBinding"), {
      ...owner,
      scopeKind: "workflow",
      scopeId: "alerts",
      provider: "observability",
      connection: "maple.default",
    }),
  ).toMatchObject({ status: "bound", scopeKind: "workflow", scopeId: "alerts", ref: "maple.default" });

  // Precedence 3: default (`maple.staging`).
  const onDefault = await t.action(makeFunctionReference<"action">("connectors:on"), {
    ...member,
    provider: "observability",
    resource: "metric",
    action: "query",
    args: { id: "workflows", expr: "default_q" },
  });
  expect(onDefault).toMatchObject({ status: "answered", connection: { ref: "maple.staging", source: "default" } });
  expect(lastMetricCallOf(metricCalls)).toEqual(Option.some({ organization, args: { id: "workflows", expr: "default_q" } }));

  // Precedence 2: workflow binding (`maple.default`).
  const onBinding = await t.action(makeFunctionReference<"action">("connectors:on"), {
    ...member,
    provider: "observability",
    resource: "metric",
    action: "query",
    workflow: "alerts",
    args: { id: "workflows", expr: "binding_q" },
  });
  expect(onBinding).toMatchObject({ status: "answered", connection: { ref: "maple.default", source: "binding" } });

  // Precedence 1: explicit override (`maple.staging`) beats workflow binding (`maple.default`).
  const onExplicit = await t.action(makeFunctionReference<"action">("connectors:on"), {
    ...member,
    provider: "observability",
    resource: "metric",
    action: "query",
    workflow: "alerts",
    connector: "maple.staging",
    args: { id: "workflows", expr: "explicit_q" },
  });
  expect(onExplicit).toMatchObject({ status: "answered", connection: { ref: "maple.staging", source: "explicit" } });

  // `resourceFunctionOf` refuses undeclared actions and reserved args (`connection` / `caller`).
  expect(
    await t.action(makeFunctionReference<"action">("connectors:on"), {
      ...member,
      provider: "observability",
      resource: "metric",
      action: "nonexistent",
    }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("connectors:on"), {
      ...member,
      provider: "observability",
      resource: "metric",
      action: "query",
      args: { id: "workflows", expr: "x", caller: { holder: "spoofed" } },
    }),
  ).toMatchObject({ status: "refused" });

  // Disconnect by `<connector>.<id>` cleans up alias and default pointing to `maple.staging`.
  expect(
    await t.action(makeFunctionReference<"action">("connectors:disconnect"), {
      ...owner,
      connection: "maple.staging",
    }),
  ).toMatchObject({
    status: "disconnected",
    ref: "maple.staging",
  });
  const discoveredAfter = await t.query(makeFunctionReference<"query">("connectors:discover"), owner);
  expect(at(discoveredAfter, "defaults", "observability")).toMatchObject({ ref: "maple.default", source: "first-connected" });

  // Remove binding and clear provider default succeed cleanly.
  expect(
    await t.mutation(makeFunctionReference<"mutation">("connectors:removeBinding"), {
      ...owner,
      scopeKind: "workflow",
      scopeId: "alerts",
      provider: "observability",
    }),
  ).toEqual({ status: "removed" });
  expect(await t.mutation(makeFunctionReference<"mutation">("connectors:clearProviderDefault"), { ...owner, provider: "observability" })).toEqual({
    status: "cleared",
    provider: "observability",
  });
});

test("HTTP routes /ci/connectors/discover and /ci/connectors/on enforce OIDC audience, narrow pipelineCiJobOf, and deploy-only separation", async () => {
  const { t, metricCalls } = makeFixture();
  const owner = await adminSession(t, { account: "owner-1" });

  // Seed a maple connection and two repository bindings (one for repo 1001, one for repo 2002).
  const started = await t.action(makeFunctionReference<"action">("connectors:connect"), { ...owner, connector: "maple" });
  await t.action(makeFunctionReference<"action">("connectors:pollConnect"), {
    ...owner,
    connector: "maple",
    requestId: at(started, "requestId"),
  });
  await t.mutation(makeFunctionReference<"mutation">("connectors:setBinding"), {
    ...owner,
    scopeKind: "repository",
    scopeId: "1001",
    provider: "observability",
    connection: "maple.default",
  });
  await t.mutation(makeFunctionReference<"mutation">("connectors:setBinding"), {
    ...owner,
    scopeKind: "repository",
    scopeId: "2002",
    provider: "observability",
    connection: "maple.default",
  });

  const signer = await makeOidcSigner();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === `${GITHUB_OIDC_ISSUER}/.well-known/jwks`) {
        return Response.json(signer.jwks);
      }
      throw new Error(`Unexpected fetch during test: ${target}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const nowSec = Math.floor(Date.now() / 1000);
  const baseClaims = {
    iss: GITHUB_OIDC_ISSUER,
    aud: `jive-organization:${organization}`,
    sub: "repo:jive-sh/jive:pull_request",
    iat: nowSec - 10,
    exp: nowSec + 300,
    repository_id: "1001",
    repository_owner_id: GITHUB_OWNER_ID,
    repository: "jive-sh/jive",
    workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/pull/42/merge",
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    runner_environment: "github-hosted",
  };

  // 1. Missing token -> 401 on both CLI v2 CI routes.
  const noAuthDiscover = await t.fetch(CI_DISCOVER_PATH, { method: "POST", body: "{}" });
  expect(noAuthDiscover.status).toBe(401);
  const noAuthOn = await t.fetch(CI_ON_PATH, {
    method: "POST",
    body: JSON.stringify({ provider: "observability", resource: "metric", action: "query", args: { expr: "up" } }),
  });
  expect(noAuthOn.status).toBe(401);

  // 2. Wrong audience -> 401.
  const wrongAudToken = await signer.sign({ ...baseClaims, aud: "jive-organization:wrong-org", event_name: "pull_request", ref: "refs/pull/42/merge" });
  const wrongAudResp = await t.fetch(CI_DISCOVER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${wrongAudToken}` },
    body: "{}",
  });
  expect(wrongAudResp.status).toBe(401);

  // 3. pull_request_target -> 403.
  const prTargetToken = await signer.sign({ ...baseClaims, event_name: "pull_request_target", ref: "refs/heads/main" });
  const prTargetResp = await t.fetch(CI_DISCOVER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${prTargetToken}` },
    body: "{}",
  });
  expect(prTargetResp.status).toBe(403);

  // The keyless deploy routes (jive-abstract-organization 0.116.0, 0.128.0) admit only a deploy job of this organization's
  // recorded repository: no token is refused, and so is a pull request's job.
  for (const path of [CI_DEPLOY_UPLOAD_URL_PATH, CI_DEPLOY_PUSH_PATH, CI_DEPLOY_FINALIZE_PATH]) {
    expect((await t.fetch(path, { method: "POST", body: "{}" })).status).toBe(401);
    const pullRequestToken = await signer.sign({ ...baseClaims, event_name: "pull_request", ref: "refs/pull/42/merge" });
    const pullRequestResp = await t.fetch(path, { method: "POST", headers: { Authorization: `Bearer ${pullRequestToken}` }, body: "{}" });
    expect(pullRequestResp.status).toBe(403);
  }
  // jive-abstract-organization 0.130.0 exports an OAuth callback route, which this organization doesn't mount.
  expect((await t.fetch(CONNECTOR_OAUTH_CALLBACK_PATH, { method: "GET" })).status).toBe(404);

  // 4. Narrow CI job (pull_request, no environment): allowed on /ci/connectors/discover and built-in CI telemetry ingest
  // on /ci/connectors/on, refused on ungranted actions and deploy-only routes.
  const narrowToken = await signer.sign({ ...baseClaims, event_name: "pull_request", ref: "refs/pull/42/merge" });
  const narrowDiscoverResp = await t.fetch(CI_DISCOVER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: "{}",
  });
  expect(narrowDiscoverResp.status).toBe(200);
  const narrowDiscover: unknown = await narrowDiscoverResp.json();
  expect(narrowDiscover).toMatchObject({ status: "discovered", organization, canManage: false });
  // Only repo 1001's binding is visible to repo 1001's CI job (repo 2002 is filtered out).
  const Bindings = Schema.Array(Schema.Struct({ scopeId: Schema.String }));
  expect(Schema.decodeUnknownSync(Bindings)(at(narrowDiscover, "bindings"))).toEqual([{ scopeId: "1001" }]);

  const narrowOnResp = await t.fetch(CI_ON_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: JSON.stringify({
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "cicd", metrics: [{ name: "pipeline_duration_seconds", samples: [] }] },
    }),
  });
  expect(narrowOnResp.status).toBe(200);
  expect(await narrowOnResp.json()).toMatchObject({
    status: "answered",
    connection: { ref: "maple.default", source: "binding" },
    result: { status: "accepted", count: 1 },
  });
  expect(lastMetricCallOf(metricCalls)).toEqual(
    Option.some({ organization, args: { id: "cicd", metrics: [{ name: "pipeline_duration_seconds", samples: [] }] } }),
  );

  // Ungranted metric query from repo 1001 is refused in organization code before touching the connector.
  const metricCallsBeforeRefused = metricCalls.length;
  const narrowQueryResp = await t.fetch(CI_ON_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: JSON.stringify({ provider: "observability", resource: "metric", action: "query", args: { id: "workflows", expr: "ci_pr" } }),
  });
  expect(narrowQueryResp.status).toBe(200);
  expect(await narrowQueryResp.json()).toMatchObject({ status: "refused" });
  expect(metricCalls).toHaveLength(metricCallsBeforeRefused);

  // Deploy-only routes still refuse narrow CI jobs without an environment.
  const narrowCallerResp = await t.fetch(CI_CALLER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: "{}",
  });
  expect(narrowCallerResp.status).toBe(403);
  const narrowCallResp = await t.fetch("/ci/connectors/call", {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: JSON.stringify({ connection: "maple:1", module: "metrics", function: "query", args: { id: "workflows", expr: "x" } }),
  });
  expect(narrowCallResp.status).toBe(403);

  // 5. Deploy job (push on main + environment): allowed on /ci/connectors/on for built-in CI telemetry AND on /ci/caller.
  const deployToken = await signer.sign({
    ...baseClaims,
    sub: "repo:jive-sh/jive:environment:Production",
    event_name: "push",
    ref: "refs/heads/main",
    workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
    environment: "Production",
  });
  const deployOnResp = await t.fetch(CI_ON_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${deployToken}` },
    body: JSON.stringify({
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "cicd", metrics: [{ name: "deploy_duration_seconds", samples: [] }] },
    }),
  });
  expect(deployOnResp.status).toBe(200);
  expect(await deployOnResp.json()).toMatchObject({
    status: "answered",
    connection: { ref: "maple.default", source: "binding" },
    result: { status: "accepted", count: 1 },
  });
  expect(lastMetricCallOf(metricCalls)).toEqual(
    Option.some({ organization, args: { id: "cicd", metrics: [{ name: "deploy_duration_seconds", samples: [] }] } }),
  );

  const deployCallerResp = await t.fetch(CI_CALLER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${deployToken}` },
    body: "{}",
  });
  expect(deployCallerResp.status).toBe(200);
  expect(await deployCallerResp.json()).toEqual({ status: "allowed", kind: "job", holder: "repository:1001" });
});
