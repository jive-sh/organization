import {
  componentsGeneric, internalMutationGeneric, internalQueryGeneric, queryGeneric,
  type FunctionReference, type GenericDataModel, type GenericQueryCtx,
} from "convex/server"
import { v } from "convex/values"
import { Option } from "effect"
import { callerOf, GITHUB_OWNER_ID_VARIABLE, pipelineIdentitiesOf } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"
import { repositoryAccounts } from "./repositoryAccounts"
import audited from "./npmTrustTargets.json"
import { npmTrustTarget as target } from "./npmTrustSchema"

const mount = "packageRegistryNpm"
const publicPrefix = mount + ":"
const workflowFile = "pipeline.yml"
type Target = typeof target.type
const row = v.object({ ...target.fields, verified: v.boolean() })
type Row = typeof row.type

const npm = componentsGeneric()[mount] as unknown as {
  connection: { forOrganization: FunctionReference<"query", "internal", { organization: string }, { connection: string }[]> }
  trustData: {
    targets: FunctionReference<"query", "internal", { organization: string; connection: string; targets: Target[] }, Row[]>
    ensureAuditedGrants: FunctionReference<"mutation", "internal", { organization: string; connection: string; targets: Target[] }, number>
  }
}

const pipelineIdentities = pipelineIdentitiesOf(connectors)

async function ownerOf(ctx: { auth: { getUserIdentity(): Promise<Record<string, unknown> | null> } }) {
  const answer = callerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), {
    organization, maybeGithubOwnerId: Option.fromUndefinedOr(process.env[GITHUB_OWNER_ID_VARIABLE]), now: Date.now(), pipelineIdentities,
  })
  return answer.status === "allowed" && answer.caller.kind === "person" && answer.caller.role === "owner" ? answer.caller.account : null
}

async function candidates(ctx: GenericQueryCtx<GenericDataModel>, connection: string): Promise<Row[]> {
  const accounts = await ctx.runQuery(npm.connection.forOrganization, { organization })
  if (!accounts.some((account) => account.connection === connection)) return []
  const observed = await repositoryAccounts.list(ctx, mount)
  const privateTargets = (await ctx.db.query("npmTrustPrivateTargets").collect())
    .map(({ packageName, repositoryId, repository, environment }) => ({ packageName, repositoryId, repository, environment } as Target))
  const targets = [...audited, ...privateTargets].filter(({ repository, repositoryId }) => {
    const live = observed.find(({ id }) => id === repositoryId)
    if (live !== undefined && live.name.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase()) return false
    return live?.connectionId === publicPrefix + connection || (live?.connectionId == null && accounts.length === 1)
  })
  return ctx.runQuery(npm.trustData.targets, { organization, connection, targets })
}

export const eligible = internalQueryGeneric({
  args: { connection: v.string() },
  returns: v.array(row),
  handler: (ctx, { connection }) => candidates(ctx, connection),
})

export const list = queryGeneric({
  args: {},
  handler: async (ctx) => {
    if (await ownerOf(ctx) === null) return {}
    const accounts = await ctx.runQuery(npm.connection.forOrganization, { organization })
    const lists = await Promise.all(accounts.map(async ({ connection }) => [publicPrefix + connection,
      (await candidates(ctx, connection)).map(({ packageName, repository, environment, verified }) =>
        ({ packageName, repository: `${repository.owner}/${repository.name}`, workflowFile, environment, verified }))
        .sort((a, b) => a.packageName.localeCompare(b.packageName))] as const))
    return Object.fromEntries(lists)
  },
})

/** Deploy-time enrolment of the approved publisher migration. Existing grants are preserved. */
export const syncApprovedGrants = internalMutationGeneric({
  args: { privateTargets: v.array(target) },
  handler: async (ctx, { privateTargets }) => {
    if (privateTargets.length > 50 || privateTargets.some(({ repository, environment }) =>
      repository.owner !== "jive-sh" || environment !== "latest")) throw new Error("A private npm trust target is outside the migration.")
    const accounts = await ctx.runQuery(npm.connection.forOrganization, { organization })
    if (accounts.length !== 1) throw new Error("The migration requires one connected npm account.")
    const { connection } = accounts[0]!
    const observed = await repositoryAccounts.list(ctx, mount)
    const targets = [...audited, ...privateTargets]
    if (targets.some(({ repository, repositoryId }) => {
      const live = observed.find(({ id }) => id === repositoryId)
      return live !== undefined && (live.name.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase() ||
        (live.connectionId !== null && live.connectionId !== publicPrefix + connection))
    })) throw new Error("An audited repository's binding changed.")
    const added = await ctx.runMutation(npm.trustData.ensureAuditedGrants, { organization, connection, targets })
    for (const target of privateTargets) {
      const previous = await ctx.db.query("npmTrustPrivateTargets").withIndex("by_package", (q) => q.eq("packageName", target.packageName)).unique()
      if (previous === null) await ctx.db.insert("npmTrustPrivateTargets", target)
      else if (previous.repositoryId !== target.repositoryId || previous.repository.name !== target.repository.name ||
        previous.repository.owner !== target.repository.owner || previous.environment !== target.environment) {
        throw new Error("A private npm trust target's binding changed.")
      }
    }
    return { packages: targets.length, added }
  },
})
