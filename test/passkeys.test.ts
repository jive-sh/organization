import { afterEach, beforeEach, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type FunctionHandle,
} from "convex/server"
import { v } from "convex/values"
import { NPM_PASSKEY_RP_ID, WORKER_ISSUER } from "jive-abstract-organization/app/index.js"
import * as connectors from "../src/convex/connectors"
import * as keys from "../src/convex/keys"
import * as npmTrust from "../src/convex/npmTrust"
import { organization } from "../src/convex/organization"
import schema from "../src/convex/schema"

const makeConnectionKey = (version = 1): string =>
  `${version}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value), (c) => c.charCodeAt(0))

const verifyP256Signature = async (publicKeySpki: string, data: ArrayBuffer, signature: ArrayBuffer): Promise<boolean> => {
  const key = await crypto.subtle.importKey(
    "spki",
    fromBase64(publicKeySpki),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  )
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, data)
}

const npmComponentSchema = defineSchema({
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
  passkeyReferences: defineTable({
    organization: v.string(),
    signerHandle: v.optional(v.string()),
    passkeyId: v.optional(v.string()),
    verifiedConnections: v.optional(
      v.array(v.object({ connection: v.string(), passkeyId: v.string(), verifiedAt: v.number() })),
    ),
  }).index("by_organization", ["organization"]),
})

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

function npmComponentModules() {
  return {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: npmComponentSchema }),
    "./component/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: async () => [{ provider: "package-registry", type: "package", permissions: ["publish"] }],
      }),
      offers: queryGeneric({ args: {}, handler: async () => [] }),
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
          }))
        },
      }),
      seed: mutationGeneric({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
      }),
    }),
    "./component/passkeyReference.ts": async () => ({
      configureSigner: mutationGeneric({
        args: {
          organization: v.string(),
          signerHandle: v.union(v.string(), v.null()),
          passkeyId: v.optional(v.string()),
        },
        handler: async (ctx, { organization: org, signerHandle, passkeyId }) => {
          const existing = await ctx.db
            .query("passkeyReferences")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .unique()
          if (existing === null) {
            if (signerHandle === null && passkeyId === undefined) return null
            await ctx.db.insert("passkeyReferences", {
              organization: org,
              ...(signerHandle === null ? {} : { signerHandle }),
              ...(passkeyId === undefined ? {} : { passkeyId }),
            })
            return null
          }
          await ctx.db.patch(existing._id, {
            signerHandle: signerHandle ?? undefined,
            ...(passkeyId === undefined ? {} : { passkeyId }),
          })
          return null
        },
      }),
      setupStatuses: queryGeneric({
        args: { organization: v.string() },
        handler: async (ctx, { organization: org }) => {
          const connections = await ctx.db
            .query("connections")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .collect()
          const ref = await ctx.db
            .query("passkeyReferences")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .unique()
          return connections.map((conn) => {
            const verified = (ref?.verifiedConnections as ReadonlyArray<{ connection: string; passkeyId: string; verifiedAt: number }> | undefined)?.find((entry) => entry.connection === conn._id)
            return {
              connection: conn._id,
              account: conn.accountName,
              rpId: NPM_PASSKEY_RP_ID,
              tfaSetupUrl: `https://www.npmjs.com/settings/${encodeURIComponent(conn.accountName)}/tfa`,
              instructions: `Add the ${org} organization passkey on npm's 2FA settings page.`,
              signerConfigured: typeof ref?.signerHandle === "string" && ref.signerHandle.startsWith("function://"),
              passkeyId: verified?.passkeyId ?? ref?.passkeyId ?? null,
              verified: verified !== undefined,
              verifiedAt: verified?.verifiedAt ?? null,
            }
          })
        },
      }),
      markVerified: mutationGeneric({
        args: { organization: v.string(), connection: v.string(), passkeyId: v.string() },
        handler: async (ctx, { organization: org, connection, passkeyId }) => {
          const id = ctx.db.normalizeId("connections", connection)
          const conn = id === null ? null : await ctx.db.get(id)
          if (conn === null || conn.organization !== org) {
            return { status: "refused" as const, reason: "The npm connection does not exist for this organization." }
          }
          const verifiedAt = Date.now()
          const existing = await ctx.db
            .query("passkeyReferences")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .unique()
          const verifiedConnections = [
            ...((existing?.verifiedConnections as ReadonlyArray<{ connection: string; passkeyId: string; verifiedAt: number }> | undefined) ?? []).filter((entry) => entry.connection !== conn._id),
            { connection: conn._id, passkeyId, verifiedAt },
          ]
          if (existing === null) {
            await ctx.db.insert("passkeyReferences", { organization: org, passkeyId, verifiedConnections })
          } else {
            await ctx.db.patch(existing._id, { passkeyId, verifiedConnections })
          }
          return { status: "verified" as const, connection: conn._id, account: conn.accountName, passkeyId, verifiedAt }
        },
      }),
      invokeSigner: actionGeneric({
        args: { organization: v.string(), rpId: v.string(), signedBytes: v.bytes() },
        handler: async (ctx, { organization: org, rpId, signedBytes }) => {
          const handle = (await ctx.runQuery(
            makeFunctionReference<"query">("passkeyReference:readSignerHandle"),
            { organization: org },
          )) as string | null
          if (handle === null) throw new Error("No signer handle configured")
          return await ctx.runAction(handle as FunctionHandle<"action">, { rpId, signedBytes })
        },
      }),
      readSignerHandle: queryGeneric({
        args: { organization: v.string() },
        handler: async (ctx, { organization: org }) => {
          const ref = await ctx.db
            .query("passkeyReferences")
            .withIndex("by_organization", (q) => q.eq("organization", org))
            .unique()
          return ref?.signerHandle ?? null
        },
      }),
    }),
    "./component/trustData.ts": async () => ({
      targets: queryGeneric({
        args: { organization: v.string(), connection: v.string(), targets: v.any() },
        handler: async (_ctx, { targets }) => targets.slice(0, 1).map((target: Record<string, unknown>) => ({ ...target, verified: true })),
      }),
      ensureAuditedGrants: mutationGeneric({
        args: { organization: v.string(), connection: v.string(), targets: v.any() },
        handler: async () => 0,
      }),
    }),
  }
}

function makeFixture() {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/keys.ts": async () => keys,
    "./app/connectors.ts": async () => connectors,
    "./app/npmTrust.ts": async () => npmTrust,
  })
  t.registerComponent("packageRegistryNpm", npmComponentSchema, npmComponentModules())
  for (const mount of ["github", "backendHostConvex", "taskBoardJira", "cloudflare", "computeDigitalOcean", "maple"]) {
    t.registerComponent(mount, defineSchema({}), emptyConnectorModules())
  }
  return t
}

const originalConnectionKey = process.env["CONNECTION_KEY"]
beforeEach(() => {
  process.env["CONNECTION_KEY"] = makeConnectionKey()
})
afterEach(() => {
  if (originalConnectionKey === undefined) delete process.env["CONNECTION_KEY"]
  else process.env["CONNECTION_KEY"] = originalConnectionKey
})

test("keys:initialize and connectors:configurePasskeySigners wire internal signing and passkeySetup end to end", async () => {
  const t = makeFixture()
  const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" })
  const member = t.withIdentity({ issuer: WORKER_ISSUER, subject: "member-1", organization, role: "member" })
  const npmComponents = componentsGeneric().packageRegistryNpm as unknown as {
    connection: { seed: any }
    passkeyReference: { invokeSigner: any }
  }
  const npmId = await t.mutation(npmComponents.connection.seed, {
    organization,
    accountId: "npm-acct-1",
    accountName: "jive-bot",
  })
  const connectionId = `packageRegistryNpm:${npmId}`

  const firstInit = await t.action(makeFunctionReference<"action">("keys:initialize"), {})
  const secondInit = await t.action(makeFunctionReference<"action">("keys:initialize"), {})
  expect(firstInit.created).toEqual({ passkeyKey: true, sshKey: true })
  expect(secondInit).toEqual({
    passkeyPublicKeySpki: firstInit.passkeyPublicKeySpki,
    sshPublicKey: firstInit.sshPublicKey,
    created: { passkeyKey: false, sshKey: false },
  })

  const wired = await t.action(makeFunctionReference<"action">("connectors:configurePasskeySigners"), {})
  expect(wired).toEqual({ configured: ["packageRegistryNpm"], skipped: [] })

  const groupsBefore = await member.query(makeFunctionReference<"query">("connectors:groups"), {})
  const npmBefore = groupsBefore.categories
    .flatMap((c: any) => c.connectors)
    .find((c: any) => c.mount === "packageRegistryNpm").connections[0]
  expect(npmBefore.passkeySetup).toEqual({
    rpId: NPM_PASSKEY_RP_ID,
    tfaSetupUrl: "https://www.npmjs.com/settings/jive-bot/tfa",
    instructions: `Add the ${organization} organization passkey on npm's 2FA settings page.`,
    signerConfigured: true,
    verified: false,
    verifiedAt: null,
  })

  const created = await owner.action(makeFunctionReference<"action">("keys:createPasskey"), { rpId: NPM_PASSKEY_RP_ID })
  expect(created.rpId).toBe(NPM_PASSKEY_RP_ID)
  expect(created.publicKeySpki).toBe(firstInit.passkeyPublicKeySpki)

  // Verify the mounted npm component can invoke the registered internal FunctionHandle and produce a valid P-256 signature.
  const payload = new TextEncoder().encode("jive-npm-passkey-test").buffer
  const signed = await t.action(npmComponents.passkeyReference.invokeSigner, {
    organization,
    rpId: NPM_PASSKEY_RP_ID,
    signedBytes: payload,
  })
  expect(signed.credentialId).toBe(created.credentialId)
  expect(await verifyP256Signature(created.publicKeySpki, payload, signed.signature)).toBe(true)

  // Non-owners cannot mark passkey verified; owner can.
  expect(await member.mutation(makeFunctionReference<"mutation">("connectors:markPasskeyVerified"), { connectionId })).toMatchObject({
    status: "refused",
  })
  const verified = await owner.mutation(makeFunctionReference<"mutation">("connectors:markPasskeyVerified"), { connectionId })
  expect(verified).toEqual({
    status: "verified",
    connectionId,
    account: "jive-bot",
    passkeyId: created.credentialId,
    verifiedAt: expect.any(Number),
  })

  const groupsAfter = await member.query(makeFunctionReference<"query">("connectors:groups"), {})
  const npmAfter = groupsAfter.categories
    .flatMap((c: any) => c.connectors)
    .find((c: any) => c.mount === "packageRegistryNpm").connections[0]
  expect(npmAfter.passkeySetup).toMatchObject({
    signerConfigured: true,
    verified: true,
    verifiedAt: verified.verifiedAt,
  })
})

test("npmTrust exposes only read-only status and deploy grant sync, with manual approval-session polling retired", async () => {
  expect(Object.keys(npmTrust).sort()).toEqual(["eligible", "list", "syncApprovedGrants"])

  const t = makeFixture()
  const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "owner-1", organization, role: "owner" })
  const member = t.withIdentity({ issuer: WORKER_ISSUER, subject: "member-1", organization, role: "member" })
  const npmComponents = componentsGeneric().packageRegistryNpm as unknown as { connection: { seed: any } }
  const npmId = await t.mutation(npmComponents.connection.seed, {
    organization,
    accountId: "npm-acct-1",
    accountName: "jive-bot",
  })

  expect(await t.query(makeFunctionReference<"query">("npmTrust:list"), {})).toEqual({})
  expect(await member.query(makeFunctionReference<"query">("npmTrust:list"), {})).toEqual({})
  const listed = await owner.query(makeFunctionReference<"query">("npmTrust:list"), {})
  expect(Object.keys(listed)).toEqual([`packageRegistryNpm:${npmId}`])
  expect(listed[`packageRegistryNpm:${npmId}`]).toEqual([
    {
      packageName: "@jive-sh/jive",
      repository: "jive-sh/jive",
      workflowFile: "pipeline.yml",
      environment: "latest",
      verified: true,
    },
  ])
})
