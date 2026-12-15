import { componentsGeneric, internalMutationGeneric, type GenericMutationCtx, makeFunctionReference, type DataModelFromSchemaDefinition, type FunctionReturnType, type MutationBuilder } from "convex/server"
import { v } from "convex/values"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import type { ComponentApi as DigitalOcean } from "jive-connector-digitalocean/_generated/component.js"
import manifest from "../../package.json"
import { computeScope } from "./computeScope"
import type schema from "./schema"

type Model = DataModelFromSchemaDefinition<typeof schema>
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric

// Only the trusted deploy job calls these mutations. Never take a workflow, holder or connection from the caller.
const workflow = "computeMountCheck"
const pool = computeScope.workerScopedPool
const connection = manifest.jive.organization.namedResources.find((entry) =>
  entry.type === "worker" && entry.instance === pool)?.connection
const bind = makeFunctionReference<"mutation">("workflows:bindResource")
const unbind = makeFunctionReference<"mutation">("workflows:unbindResource")
const create = makeFunctionReference<"mutation", { workflow: string; event: string; fields: { fixture: string; requestedBy: string } }, string>("workflows:createTask")
type Task = FunctionReturnType<ComponentApi["tasks"]["get"]>
const taskOf = makeFunctionReference<"query", { workflow: string; task: string }, Task>("workflows:task")
const counts = makeFunctionReference<"query", { workflow: string }, FunctionReturnType<ComponentApi["workflows"]["counts"]>>("workflows:counts")
const owner = { fixture: v.string() }
const connector = componentsGeneric().computeDigitalOcean as unknown as DigitalOcean

// Recheck the complete attachment list in the transaction that actually enables the proof.
async function requireTeam(ctx: GenericMutationCtx<Model>, account: string) {
  const attached = await ctx.runQuery(connector.connection.forOrganization, { organization: manifest.jive.organization.name })
  const routes = attached.filter(entry => entry.account.id === account)
  if (routes.length !== 1 || "computeDigitalOcean:" + routes[0]!.connection !== connection) {
    throw new Error("The approved team must have exactly one attachment on the bound connection")
  }
}

/** Serialize proof jobs before the first helper starts. A lost reply can be retried with the same fixture. */
export const begin = internalMutation({
  args: { ...owner, account: v.string(), filesystem: v.string(), shareId: v.string(), job: v.string() },
  handler: async (ctx, args) => {
    if (!connection || !/^proof-[a-f0-9]{32}$/.test(args.fixture) || !/^[0-9]+-[0-9]+$/.test(args.job) ||
        !/^[a-zA-Z0-9-]{1,80}$/.test(args.shareId) || !args.filesystem.startsWith(pool + "/") ||
        !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(args.filesystem.slice(pool.length + 1))) {
      throw new Error("Invalid proof identity")
    }
    await requireTeam(ctx, args.account)
    const previous = await ctx.db.query("computeProofs").order("desc").first()
    if (previous && !previous.cleanedAt) {
      if (previous.fixture === args.fixture && previous.job === args.job && previous.filesystem === args.filesystem &&
          previous.account === args.account && previous.shareId === args.shareId && !previous.disabledAt && !previous.task) return previous._id
      throw new Error("Reconcile the previous proof before starting another")
    }
    const queue = await ctx.runQuery(counts, { workflow })
    if ([...queue.lines, ...queue.steps].some(({ tasks }) => tasks > 0)) throw new Error("Reconcile the previous proof queue first")
    const bindings = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource", q => q.eq("workflow", workflow)).first()
    if (bindings) throw new Error("The proof already has a binding")
    return ctx.db.insert("computeProofs", { ...args, connection })
  },
})

/** Bind both resources and request work atomically. A late request cannot overtake disable. */
export const submit = internalMutation({
  args: owner,
  handler: async (ctx, { fixture }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof || proof.fixture !== fixture || proof.disabledAt || proof.connection !== connection) throw new Error("Proof is not active")
    if (proof.task) return proof.task
    await requireTeam(ctx, proof.account)
    const existing = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource", q => q.eq("workflow", workflow)).first()
    if (existing) throw new Error("The proof already has a binding")
    await ctx.runMutation(bind, { workflow, resource: "machines", connection, instance: pool })
    await ctx.runMutation(bind, { workflow, resource: "inputs", connection, instance: proof.filesystem })
    const task = await ctx.runMutation(create, { workflow, event: "request", fields: { fixture, requestedBy: proof.job } })
    await ctx.db.patch(proof._id, { task })
    return task
  },
})

/** Save the task receipt and withdraw only this workflow's bindings in one transaction. */
export const disable = internalMutation({
  args: owner,
  handler: async (ctx, { fixture }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof || proof.fixture !== fixture) throw new Error("Proof owner changed")
    if (!proof.disabledAt) {
      const task = proof.task ? await ctx.runQuery(taskOf, { workflow, task: proof.task }) : null
      const report = task?.files.find((file) => file.name === "machine.json")
      const run = task?.stepRuns.find((step) => step.step === "onMountedMachine" && step.endState === "checked" &&
        step.status === "ended" && step.worker?.startsWith("compute:" + pool + "/") && step.note?.includes("(EROFS)"))
      const worker = run?.worker?.slice("compute:".length)
      const launch = worker ? await ctx.db.query("computeLaunches")
        .withIndex("by_worker", q => q.eq("worker", worker)).unique() : null
      const mounts = launch?.assignment?.machine.filesystems
      const verified = task?.endedAs === "checked" && task.fields.fixture === fixture && task.fields.requestedBy === proof.job &&
        run?.worker === "compute:" + task.fields.machine && report !== undefined &&
        launch?.workflow === workflow && launch.holder === "workflow:" + workflow && launch.step === "onMountedMachine" &&
        launch.assignment?.mount + ":" + launch.connection === proof.connection && launch.resource === "machines" &&
        launch.state === "ended" && (launch.result === "succeeded" || launch.result === "removed") &&
        mounts?.length === 1 && mounts[0].filesystem === proof.filesystem && mounts[0].readOnly === true &&
        mounts[0].path === "/mnt/compute-check"
      const bindings = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
        q => q.eq("workflow", workflow)).collect()
      for (const resource of ["machines", "inputs"]) {
        const binding = bindings.find(row => row.resource === resource)
        if (!binding) continue
        if (binding.connection !== proof.connection || binding.instance !== (resource === "machines" ? pool : proof.filesystem)) {
          throw new Error("Proof binding changed")
        }
        await ctx.runMutation(unbind, { workflow, resource })
      }
      await ctx.db.patch(proof._id, {
        disabledAt: Date.now(), verified,
        ...(report ? { report: report.ref } : {}), ...(run?.worker ? { worker: run.worker } : {}),
      })
    }
    const saved = await ctx.db.get(proof._id)
    return { disabled: !!saved?.disabledAt, verified: saved?.verified === true }
  },
})

export const finish = internalMutation({
  args: owner,
  handler: async (ctx, { fixture }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof || proof.fixture !== fixture || !proof.disabledAt) throw new Error("Disable this proof first")
    if (proof.cleanedAt) return null
    for (const state of ["starting", "running"] as const) {
      const active = await ctx.db.query("computeLaunches").withIndex("by_workflow_state",
        q => q.eq("workflow", workflow).eq("state", state)).first()
      if (active) throw new Error("The proof still has an active worker")
    }
    await ctx.db.patch(proof._id, { cleanedAt: Date.now() })
    return null
  },
})
