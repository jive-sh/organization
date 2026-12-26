import { afterEach, beforeEach, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import {
  actionGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
} from "convex/server"
import { v } from "convex/values"
import {
  CI_CALLER_PATH,
  CI_DISCOVER_PATH,
  CI_ON_PATH,
  GITHUB_OWNER_ID_VARIABLE,
  SHARED_PIPELINE_WORKFLOW_REF,
  WORKER_ISSUER,
  organizationAudience,
} from "jive-abstract-organization/app/index.js"
import * as connectors from "../src/convex/connectors"
import http from "../src/convex/http"
import { organization } from "../src/convex/organization"
import * as repositoryAccounts from "../src/convex/repositoryAccounts"
import schema from "../src/convex/schema"

const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com"
const GITHUB_OWNER_ID = "999001"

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
})

const mapleProviderSchema = [
  {
    provider: "observability",
    resourceTypes: [
      {
        name: "metric",
        module: "metrics",
        label: "Metrics",
        description: "Observability metrics",
        permissions: ["read"],
        requires: { create: "", get: "read", list: "read", update: "", remove: "" },
        spec: null,
        resource: null,
        changes: null,
        parent: null,
        operations: [
          {
            name: "query",
            requires: "read",
            idArguments: [],
            args: { expr: { fieldType: { type: "string" }, optional: false } },
            returns: { type: "any" },
          },
        ],
      },
    ],
  },
]

function emptyConnectorModules() {
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: async () => [] }),
      offers: queryGeneric({ args: {}, handler: async () => [] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: async () => [] }),
    }),
  }
}

function mapleComponentModules(calls: Array<{ connection: string; caller: unknown; args: unknown }>) {
  let nextDeviceSeq = 1
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: mapleComponentSchema }),
    "./component/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: async () => [{ provider: "observability", type: "metric", permissions: ["read"] }],
      }),
      offers: queryGeneric({
        args: {},
        handler: async () => [
          {
            provider: "observability",
            resourceType: "metric",
            label: "Metrics",
            description: "Query metrics",
            permissions: ["read"],
          },
        ],
      }),
      schema: queryGeneric({
        args: {},
        handler: async () => mapleProviderSchema,
      }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: async (ctx, { organization: org }) => {
          const rows = await ctx.db
            .query("connections")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .collect()
          return rows.map((row) => ({
            connection: row._id,
            account: { id: row.accountId, name: row.accountName },
            expiresAt: null,
            resources: [{ provider: "observability", resourceType: "metric" }],
          }))
        },
      }),
      activateAdditionalAccounts: mutationGeneric({
        args: { organization: v.string() },
        handler: async () => null,
      }),
      disconnect: actionGeneric({
        args: { connection: v.string(), organization: v.string(), forgetUnreadable: v.optional(v.boolean()) },
        handler: async (ctx, { connection }) => {
          await ctx.runMutation(makeFunctionReference<"mutation">("connection:_remove"), { connection })
          return { status: "disconnected" as const }
        },
      }),
      _remove: mutationGeneric({
        args: { connection: v.string() },
        handler: async (ctx, { connection }) => {
          const id = ctx.db.normalizeId("connections", connection)
          if (id !== null) await ctx.db.delete(id)
          return null
        },
      }),
      _insert: mutationGeneric({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
      }),
    }),
    "./component/deviceSignIn.ts": async () => ({
      start: actionGeneric({
        args: { owner: v.string(), organization: v.string(), requested: v.optional(v.any()), inputs: v.optional(v.any()) },
        handler: async (ctx, { owner, organization: org }) => {
          const requestId = `req-${nextDeviceSeq++}`
          await ctx.runMutation(makeFunctionReference<"mutation">("deviceSignIn:_insertPending"), {
            owner,
            organization: org,
            requestId,
            accountName: `maple-acct-${requestId}`,
          })
          return {
            status: "started" as const,
            requestId,
            verificationUrl: "https://maple.example/device",
            userCode: `CODE-${requestId}`,
            expiresAt: Date.now() + 600_000,
            pollAfterMs: 1_000,
          }
        },
      }),
      poll: actionGeneric({
        args: { owner: v.string(), requestId: v.string(), organization: v.string(), uses: v.any() },
        handler: async (ctx, { requestId, organization: org }) => {
          const pending = await ctx.runQuery(makeFunctionReference<"query">("deviceSignIn:_getPending"), { requestId })
          if (pending === null) return { status: "expired" as const }
          const connectionId = await ctx.runMutation(makeFunctionReference<"mutation">("connection:_insert"), {
            organization: org,
            accountId: `id-${requestId}`,
            accountName: pending.accountName,
          })
          return { status: "connected" as const, account: pending.accountName, connectionId }
        },
      }),
      present: queryGeneric({
        args: { owner: v.string(), organization: v.string(), requestId: v.string() },
        handler: async () => null,
      }),
      _insertPending: mutationGeneric({
        args: { owner: v.string(), organization: v.string(), requestId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => {
          await ctx.db.insert("pendingDevices", { ...args, complete: true })
          return null
        },
      }),
      _getPending: queryGeneric({
        args: { requestId: v.string() },
        handler: async (ctx, { requestId }) =>
          await ctx.db.query("pendingDevices").withIndex("by_request", (q) => q.eq("requestId", requestId)).unique(),
      }),
    }),
    "./component/metrics.ts": async () => ({
      query: actionGeneric({
        args: { connection: v.string(), caller: v.any(), expr: v.string() },
        handler: async (_ctx, { connection, caller, expr }) => {
          calls.push({ connection, caller, args: { expr } })
          return { series: [{ connection, expr, caller }] }
        },
      }),
    }),
  }
}

function makeFixture(options?: {
  readonly pendingAdditions?: ReadonlyArray<{ readonly package: string; readonly version: string; readonly commit: string; readonly repository: string; readonly deployed: boolean }>
  readonly addOutcome?: Record<string, unknown>
}) {
  const metricCalls: Array<{ connection: string; caller: unknown; args: unknown }> = []
  const dependencyAddCalls: Array<string> = []
  const pendingAdditions = options?.pendingAdditions ?? []

  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/connectors.ts": async () => connectors,
    "./app/repositoryAccounts.ts": async () => repositoryAccounts,
    "./app/http.ts": async () => ({ default: http }),
    "./app/dependencies.ts": async () => ({
      additions: queryGeneric({
        args: {},
        handler: async () => ({ status: "read" as const, additions: pendingAdditions }),
      }),
      add: actionGeneric({
        args: { package: v.string() },
        handler: async (_ctx, { package: pkg }) => {
          dependencyAddCalls.push(pkg)
          return (
            options?.addOutcome ?? {
              status: "committed" as const,
              package: pkg,
              version: "0.1.0",
              commit: "abc1234",
              repository: "jive-sh/organization",
            }
          )
        },
      }),
    }),
  })

  t.registerComponent("maple", mapleComponentSchema, mapleComponentModules(metricCalls))
  for (const mount of ["github", "packageRegistryNpm", "backendHostConvex", "taskBoardJira", "cloudflare", "computeDigitalOcean"]) {
    t.registerComponent(mount, defineSchema({}), emptyConnectorModules())
  }
  return { t, metricCalls, dependencyAddCalls }
}

const toBase64Url = (input: Uint8Array | string): string => {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  return Buffer.from(bytes).toString("base64url")
}

async function makeOidcSigner() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "test-kid-1", alg: "RS256", use: "sig" }
  const sign = async (claims: Record<string, unknown>): Promise<string> => {
    const header = toBase64Url(JSON.stringify({ alg: "RS256", kid: "test-kid-1", typ: "JWT" }))
    const payload = toBase64Url(JSON.stringify(claims))
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${header}.${payload}`))
    return `${header}.${payload}.${toBase64Url(new Uint8Array(sig))}`
  }
  return { jwks: { keys: [publicJwk] }, sign }
}

const originalOwnerId = process.env[GITHUB_OWNER_ID_VARIABLE]
const originalFetch = globalThis.fetch

beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID
})

afterEach(() => {
  if (originalOwnerId === undefined) delete process.env[GITHUB_OWNER_ID_VARIABLE]
  else process.env[GITHUB_OWNER_ID_VARIABLE] = originalOwnerId
  globalThis.fetch = originalFetch
})

test("connectors module preserves existing exports and wires every 0.34.0 CLI v2 endpoint and 0.35.0 runDeploySetup internal action", async () => {
  const expectedExports = [
    // Existing exports
    "connections",
    "serverEnvironment",
    "configurePasskeySigners",
    "runDeploySetup",
    "call",
    "issue",
    "allow",
    "caller",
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
  ]
  for (const name of expectedExports) {
    expect(Object.hasOwn(connectors, name)).toBe(true)
  }
  expect(connectors.runDeploySetup.isAction).toBe(true)
  expect(connectors.runDeploySetup.isInternal).toBe(true)
  expect("isPublic" in connectors.runDeploySetup).toBe(false)

  const { t } = makeFixture()
  const report = await t.action(makeFunctionReference<"action">("connectors:runDeploySetup"), {
    resources: [],
  })
  expect(report).toEqual({ status: "ready", results: [] })
})

test("CLI v2 auth gates: unauthenticated and wrong-org refused; members can discover/on but only owners manage", async () => {
  const { t } = makeFixture()
  const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" })
  const member = t.withIdentity({ issuer: WORKER_ISSUER, subject: "member-1", organization, role: "member" })
  const otherOrgOwner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "other-1", organization: "other-org", role: "owner" })

  // Unauthenticated callers are refused everywhere.
  expect(await t.query(makeFunctionReference<"query">("connectors:discover"), {})).toMatchObject({ status: "refused" })
  expect(await t.action(makeFunctionReference<"action">("connectors:connect"), { connector: "maple" })).toMatchObject({ status: "refused" })
  expect(await t.action(makeFunctionReference<"action">("connectors:disconnect"), { connection: "maple.default" })).toMatchObject({ status: "refused" })
  expect(await t.action(makeFunctionReference<"action">("connectors:on"), { provider: "observability", resource: "metric", action: "query", args: { expr: "up" } })).toMatchObject({ status: "refused" })

  // Wrong-org owner is refused.
  expect(await otherOrgOwner.query(makeFunctionReference<"query">("connectors:discover"), {})).toMatchObject({ status: "refused" })
  expect(await otherOrgOwner.action(makeFunctionReference<"action">("connectors:connect"), { connector: "maple" })).toMatchObject({ status: "refused" })

  // Member can discover (canManage: false) but cannot connect/disconnect/set defaults/bindings.
  const memberDiscover = await member.query(makeFunctionReference<"query">("connectors:discover"), {})
  expect(memberDiscover).toMatchObject({ status: "discovered", organization, canManage: false })
  expect(await member.action(makeFunctionReference<"action">("connectors:connect"), { connector: "maple" })).toMatchObject({ status: "refused" })
  expect(await member.action(makeFunctionReference<"action">("connectors:pollConnect"), { connector: "maple", requestId: "req-1" })).toMatchObject({ status: "refused" })
  expect(await member.action(makeFunctionReference<"action">("connectors:disconnect"), { connection: "maple.default" })).toMatchObject({ status: "refused" })
  expect(await member.mutation(makeFunctionReference<"mutation">("connectors:setProviderDefault"), { provider: "observability", connection: "maple.default" })).toMatchObject({ status: "refused" })
  expect(await member.mutation(makeFunctionReference<"mutation">("connectors:clearProviderDefault"), { provider: "observability" })).toMatchObject({ status: "refused" })
  expect(await member.mutation(makeFunctionReference<"mutation">("connectors:setBinding"), { scopeKind: "workflow", scopeId: "wf", provider: "observability", connection: "maple.default" })).toMatchObject({ status: "refused" })
  expect(await member.mutation(makeFunctionReference<"mutation">("connectors:removeBinding"), { scopeKind: "workflow", scopeId: "wf", provider: "observability" })).toMatchObject({ status: "refused" })

  // Owner discovers with canManage: true.
  expect(await owner.query(makeFunctionReference<"query">("connectors:discover"), {})).toMatchObject({
    status: "discovered",
    organization,
    canManage: true,
  })
})

test("connect auto-installs uninstalled connectors via dependencies:add and reports alreadyPending idempotently", async () => {
  const { t, dependencyAddCalls } = makeFixture()
  const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" })

  const installing = await owner.action(makeFunctionReference<"action">("connectors:connect"), { connector: "linear" })
  expect(installing).toEqual({
    status: "installing",
    connector: "linear",
    package: "jive-connector-linear",
    version: "0.1.0",
    commit: "abc1234",
    repository: "jive-sh/organization",
    alreadyPending: false,
  })
  expect(dependencyAddCalls).toEqual(["jive-connector-linear"])

  const pendingFixture = makeFixture({
    pendingAdditions: [
      { package: "jive-connector-linear", version: "0.1.0", commit: "abc1234", repository: "jive-sh/organization", deployed: false },
    ],
  })
  const pendingOwner = pendingFixture.t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" })
  const already = await pendingOwner.action(makeFunctionReference<"action">("connectors:connect"), { connector: "linear" })
  expect(already).toEqual({
    status: "installing",
    connector: "linear",
    package: "jive-connector-linear",
    version: "0.1.0",
    commit: "abc1234",
    repository: "jive-sh/organization",
    alreadyPending: true,
  })
  expect(pendingFixture.dependencyAddCalls).toEqual([])
})

test("connect, pollConnect, discover, defaults, bindings, on precedence, and disconnect work end to end", async () => {
  const { t, metricCalls } = makeFixture()
  const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" })
  const member = t.withIdentity({ issuer: WORKER_ISSUER, subject: "member-1", organization, role: "member" })

  // Connect default maple account via device-code flow.
  const startedDefault = await owner.action(makeFunctionReference<"action">("connectors:connect"), { connector: "maple" })
  expect(startedDefault).toMatchObject({ status: "waiting", connector: "maple", id: "default", ref: "maple.default" })
  const connectedDefault = await owner.action(makeFunctionReference<"action">("connectors:pollConnect"), {
    connector: "maple",
    requestId: (startedDefault as { requestId: string }).requestId,
  })
  expect(connectedDefault).toMatchObject({ status: "connected", connector: "maple", id: "default", ref: "maple.default" })

  // Duplicate active alias is refused.
  expect(await owner.action(makeFunctionReference<"action">("connectors:connect"), { connector: "maple" })).toMatchObject({
    status: "refused",
  })

  // Connect second maple account under explicit alias `staging`.
  const startedStaging = await owner.action(makeFunctionReference<"action">("connectors:connect"), { connector: "maple", id: "staging" })
  expect(startedStaging).toMatchObject({ status: "waiting", connector: "maple", id: "staging", ref: "maple.staging" })
  const connectedStaging = await owner.action(makeFunctionReference<"action">("connectors:pollConnect"), {
    connector: "maple",
    requestId: (startedStaging as { requestId: string }).requestId,
  })
  expect(connectedStaging).toMatchObject({ status: "connected", connector: "maple", id: "staging", ref: "maple.staging" })

  // Discover reports first-connected default (`maple.default`), switches to configured default (`maple.staging`).
  const discovered1 = await member.query(makeFunctionReference<"query">("connectors:discover"), {})
  expect(discovered1.status).toBe("discovered")
  expect((discovered1 as any).defaults.observability).toMatchObject({ ref: "maple.default", source: "first-connected" })

  expect(await owner.mutation(makeFunctionReference<"mutation">("connectors:setProviderDefault"), {
    provider: "observability",
    connection: "maple.staging",
  })).toMatchObject({ status: "updated", provider: "observability", ref: "maple.staging" })

  const discovered2 = await member.query(makeFunctionReference<"query">("connectors:discover"), {})
  expect((discovered2 as any).defaults.observability).toMatchObject({ ref: "maple.staging", source: "configured" })

  // Bind workflow `alerts` to `maple.default` to test precedence: explicit > binding > default.
  expect(await owner.mutation(makeFunctionReference<"mutation">("connectors:setBinding"), {
    scopeKind: "workflow",
    scopeId: "alerts",
    provider: "observability",
    connection: "maple.default",
  })).toMatchObject({ status: "bound", scopeKind: "workflow", scopeId: "alerts", ref: "maple.default" })

  // Precedence 3: default (`maple.staging`).
  const onDefault = await member.action(makeFunctionReference<"action">("connectors:on"), {
    provider: "observability",
    resource: "metric",
    action: "query",
    args: { expr: "default_q" },
  })
  expect(onDefault).toMatchObject({ status: "answered", connection: { ref: "maple.staging", source: "default" } })
  expect(metricCalls.at(-1)?.caller).toEqual({ holder: "account:member-1", organization })

  // Precedence 2: workflow binding (`maple.default`).
  const onBinding = await member.action(makeFunctionReference<"action">("connectors:on"), {
    provider: "observability",
    resource: "metric",
    action: "query",
    workflow: "alerts",
    args: { expr: "binding_q" },
  })
  expect(onBinding).toMatchObject({ status: "answered", connection: { ref: "maple.default", source: "binding" } })

  // Precedence 1: explicit override (`maple.staging`) beats workflow binding (`maple.default`).
  const onExplicit = await member.action(makeFunctionReference<"action">("connectors:on"), {
    provider: "observability",
    resource: "metric",
    action: "query",
    workflow: "alerts",
    connector: "maple.staging",
    args: { expr: "explicit_q" },
  })
  expect(onExplicit).toMatchObject({ status: "answered", connection: { ref: "maple.staging", source: "explicit" } })

  // `resourceFunctionOf` refuses undeclared actions and reserved args (`connection` / `caller`).
  expect(await member.action(makeFunctionReference<"action">("connectors:on"), {
    provider: "observability",
    resource: "metric",
    action: "nonexistent",
  })).toMatchObject({ status: "refused" })
  expect(await member.action(makeFunctionReference<"action">("connectors:on"), {
    provider: "observability",
    resource: "metric",
    action: "query",
    args: { expr: "x", caller: { holder: "spoofed" } },
  })).toMatchObject({ status: "refused" })

  // Disconnect by `<connector>.<id>` cleans up alias and default pointing to `maple.staging`.
  expect(await owner.action(makeFunctionReference<"action">("connectors:disconnect"), { connection: "maple.staging" })).toMatchObject({
    status: "disconnected",
    ref: "maple.staging",
  })
  const discoveredAfter = await owner.query(makeFunctionReference<"query">("connectors:discover"), {})
  expect((discoveredAfter as any).defaults.observability).toMatchObject({ ref: "maple.default", source: "first-connected" })

  // Remove binding and clear provider default succeed cleanly.
  expect(await owner.mutation(makeFunctionReference<"mutation">("connectors:removeBinding"), {
    scopeKind: "workflow",
    scopeId: "alerts",
    provider: "observability",
  })).toEqual({ status: "removed" })
  expect(await owner.mutation(makeFunctionReference<"mutation">("connectors:clearProviderDefault"), {
    provider: "observability",
  })).toEqual({ status: "cleared", provider: "observability" })
})

test("HTTP routes /ci/connectors/discover and /ci/connectors/on enforce OIDC audience, narrow pipelineCiJobOf, and deploy-only separation", async () => {
  const { t, metricCalls } = makeFixture()
  const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" })

  // Seed a maple connection and two repository bindings (one for repo 1001, one for repo 2002).
  const started = await owner.action(makeFunctionReference<"action">("connectors:connect"), { connector: "maple" })
  await owner.action(makeFunctionReference<"action">("connectors:pollConnect"), {
    connector: "maple",
    requestId: (started as { requestId: string }).requestId,
  })
  await owner.mutation(makeFunctionReference<"mutation">("connectors:setBinding"), {
    scopeKind: "repository",
    scopeId: "1001",
    provider: "observability",
    connection: "maple.default",
  })
  await owner.mutation(makeFunctionReference<"mutation">("connectors:setBinding"), {
    scopeKind: "repository",
    scopeId: "2002",
    provider: "observability",
    connection: "maple.default",
  })

  const signer = await makeOidcSigner()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (target === `${GITHUB_OIDC_ISSUER}/.well-known/jwks`) {
      return Response.json(signer.jwks)
    }
    throw new Error(`Unexpected fetch during test: ${target}`)
  }) as typeof fetch

  const nowSec = Math.floor(Date.now() / 1000)
  const baseClaims = {
    iss: GITHUB_OIDC_ISSUER,
    aud: organizationAudience(organization),
    sub: "repo:jive-sh/jive:pull_request",
    iat: nowSec - 10,
    exp: nowSec + 300,
    repository_id: "1001",
    repository_owner_id: GITHUB_OWNER_ID,
    repository: "jive-sh/jive",
    workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/pull/42/merge",
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    runner_environment: "github-hosted",
  }

  // 1. Missing token -> 401 on both CLI v2 CI routes.
  const noAuthDiscover = await t.fetch(CI_DISCOVER_PATH, { method: "POST", body: "{}" })
  expect(noAuthDiscover.status).toBe(401)
  const noAuthOn = await t.fetch(CI_ON_PATH, {
    method: "POST",
    body: JSON.stringify({ provider: "observability", resource: "metric", action: "query", args: { expr: "up" } }),
  })
  expect(noAuthOn.status).toBe(401)

  // 2. Wrong audience -> 401.
  const wrongAudToken = await signer.sign({ ...baseClaims, aud: "jive-organization:wrong-org", event_name: "pull_request", ref: "refs/pull/42/merge" })
  const wrongAudResp = await t.fetch(CI_DISCOVER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${wrongAudToken}` },
    body: "{}",
  })
  expect(wrongAudResp.status).toBe(401)

  // 3. pull_request_target -> 403.
  const prTargetToken = await signer.sign({ ...baseClaims, event_name: "pull_request_target", ref: "refs/heads/main" })
  const prTargetResp = await t.fetch(CI_DISCOVER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${prTargetToken}` },
    body: "{}",
  })
  expect(prTargetResp.status).toBe(403)

  // 4. Narrow CI job (pull_request, no environment): allowed on /ci/connectors/discover & /ci/connectors/on under `ci-job:1001`, refused on deploy-only `/ci/caller` & `/ci/connectors/call`.
  const narrowToken = await signer.sign({ ...baseClaims, event_name: "pull_request", ref: "refs/pull/42/merge" })
  const narrowDiscoverResp = await t.fetch(CI_DISCOVER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: "{}",
  })
  expect(narrowDiscoverResp.status).toBe(200)
  const narrowDiscover = await narrowDiscoverResp.json() as any
  expect(narrowDiscover).toMatchObject({ status: "discovered", organization, canManage: false })
  // Only repo 1001's binding is visible to repo 1001's CI job (repo 2002 is filtered out).
  expect(narrowDiscover.bindings.map((b: any) => b.scopeId)).toEqual(["1001"])

  const narrowOnResp = await t.fetch(CI_ON_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: JSON.stringify({ provider: "observability", resource: "metric", action: "query", args: { expr: "ci_pr" } }),
  })
  expect(narrowOnResp.status).toBe(200)
  expect(await narrowOnResp.json()).toMatchObject({
    status: "answered",
    connection: { ref: "maple.default", source: "binding" },
  })
  expect(metricCalls.at(-1)?.caller).toEqual({ holder: "ci-job:1001", organization })

  // Deploy-only routes still refuse narrow CI jobs without an environment.
  const narrowCallerResp = await t.fetch(CI_CALLER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: "{}",
  })
  expect(narrowCallerResp.status).toBe(403)
  const narrowCallResp = await t.fetch("/ci/connectors/call", {
    method: "POST",
    headers: { Authorization: `Bearer ${narrowToken}` },
    body: JSON.stringify({ connection: "maple:1", module: "metrics", function: "query", args: { expr: "x" } }),
  })
  expect(narrowCallResp.status).toBe(403)

  // 5. Deploy job (push on main + environment): allowed on /ci/connectors/on under `repository:1001` AND on /ci/caller.
  const deployToken = await signer.sign({
    ...baseClaims,
    sub: "repo:jive-sh/jive:environment:Production",
    event_name: "push",
    ref: "refs/heads/main",
    workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
    environment: "Production",
  })
  const deployOnResp = await t.fetch(CI_ON_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${deployToken}` },
    body: JSON.stringify({ provider: "observability", resource: "metric", action: "query", args: { expr: "deploy_main" } }),
  })
  expect(deployOnResp.status).toBe(200)
  expect(metricCalls.at(-1)?.caller).toEqual({ holder: "repository:1001", organization })

  const deployCallerResp = await t.fetch(CI_CALLER_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${deployToken}` },
    body: "{}",
  })
  expect(deployCallerResp.status).toBe(200)
  expect(await deployCallerResp.json()).toEqual({ status: "allowed", kind: "job", holder: "repository:1001" })
})
