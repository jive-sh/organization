import { internalMutationGeneric, type GenericMutationCtx, makeFunctionReference, type DataModelFromSchemaDefinition, type FunctionReturnType, type MutationBuilder } from "convex/server"
import { v } from "convex/values"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import manifest from "../../package.json"
import { computeScope } from "./computeScope"
import { filesystemCreation } from "./schema"
import type schema from "./schema"

type Model = DataModelFromSchemaDefinition<typeof schema>
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric

// The proof installation may supply only the inputs binding on the manifest worker connection.
const workflow = "computeMountCheck"
const pool = computeScope.workerScopedPool
const installation = manifest.jive.organization
const workers = installation.resources.filter(entry => entry.workflow === workflow && entry.resource === "machines" &&
  entry.provider === "compute" && entry.type === "worker")
const named = installation.namedResources.filter(entry => entry.name === workers[0]?.name &&
  entry.provider === "compute" && entry.type === "worker" && entry.instance === pool)
const connection = workers.length === 1 && named.length === 1 ? named[0]!.connection : undefined
const bind = makeFunctionReference<"mutation">("workflows:bindResource")
const unbind = makeFunctionReference<"mutation">("workflows:unbindResource")
const create = makeFunctionReference<"mutation", { workflow: string; event: string; fields: { fixture: string; requestedBy: string } }, string>("workflows:createTask")
type Task = FunctionReturnType<ComponentApi["tasks"]["get"]>
const taskOf = makeFunctionReference<"query", { workflow: string; task: string }, Task>("workflows:task")
const counts = makeFunctionReference<"query", { workflow: string }, FunctionReturnType<ComponentApi["workflows"]["counts"]>>("workflows:counts")
const owner = { fixture: v.string() }

async function requirePool(ctx: GenericMutationCtx<Model>) {
  const bindings = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource", q => q.eq("workflow", workflow)).collect()
  const worker = bindings[0]
  if (bindings.length !== 1 || worker?.resource !== "machines" || worker.provider !== "compute" ||
      worker.type !== "worker" || worker.connection !== connection || worker.instance !== pool) {
    throw new Error("The proof needs only its declared worker pool before binding inputs")
  }
}

/** Serialize proof jobs before the first helper starts. A lost reply can be retried with the same fixture. */
export const begin = internalMutation({
  args: {
    ...owner, account: v.string(), job: v.string(), region: v.string(), placementWorker: v.optional(v.string()),
    ownership: v.union(v.literal("reserved"), v.literal("planned")),
    binding: v.object({ workflow: v.literal(workflow), resource: v.literal("inputs"), connection: v.string(), instance: v.string() }),
  },
  handler: async (ctx, { binding, ...identity }) => {
    const args = { ...identity, filesystem: binding.instance, providerName: "jive-" + binding.instance.replace("/", "-") }
    if (!/^[a-z]+[0-9]+$/.test(args.region) || !connection || binding.connection !== connection ||
        !/^proof-[a-f0-9]{32}$/.test(args.fixture) || !/^[0-9]+-[0-9]+$/.test(args.job) ||
        !args.filesystem.startsWith(pool + "/") ||
        !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(args.filesystem.slice(pool.length + 1))) {
      throw new Error("Invalid proof identity")
    }
    if (args.ownership === "planned") {
      if (args.filesystem !== pool + "/compute-check-" + args.job || !args.placementWorker?.startsWith(pool + "/")) {
        throw new Error("Invalid temporary share")
      }
    } else if (args.placementWorker !== undefined) throw new Error("Unexpected temporary placement")
    const previous = await ctx.db.query("computeProofs").order("desc").first()
    if (previous && !previous.cleanedAt) {
      if (previous.fixture === args.fixture && previous.job === args.job && previous.filesystem === args.filesystem &&
          previous.ownership === args.ownership && previous.region === args.region && previous.placementWorker === args.placementWorker &&
          previous.account === args.account && !previous.disabledAt && !previous.task) return previous._id
      throw new Error("Reconcile the previous proof before starting another")
    }
    const queue = await ctx.runQuery(counts, { workflow })
    if ([...queue.lines, ...queue.steps].some(({ tasks }) => tasks > 0)) throw new Error("Reconcile the previous proof queue first")
    await requirePool(ctx)
    return ctx.db.insert("computeProofs", { ...args, connection })
  },
})

/** One approval covers one create request, including lost replies and later job attempts. */
export const arm = internalMutation({
  args: owner,
  handler: async (ctx, { fixture }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof?.placementWorker || proof.fixture !== fixture || proof.disabledAt || proof.ownership === "reserved") throw new Error("No temporary proof")
    const spent = await ctx.db.query("computeProofs").withIndex("by_allocation", q => q.eq("allocationAttempted", true)).first()
    if (spent) throw new Error("The one temporary share allocation was already attempted")
    await requirePool(ctx)
    const worker = proof.placementWorker
    const launch = await ctx.db.query("computeLaunches").withIndex("by_worker", q => q.eq("worker", worker)).unique()
    if (!launch || !connection || proof.connection !== connection || launch.workflow !== "computeCheck" ||
        launch.resource !== "machines" || launch.holder !== "workflow:computeCheck" || launch.state !== "ended" ||
        launch.result !== "succeeded" || "computeDigitalOcean:" + launch.connection !== connection ||
        (launch.assignment ? launch.assignment.mount !== "computeDigitalOcean" ||
          launch.assignment.machine.filesystems.length !== 0 : launch.receipt !== undefined)) {
      throw new Error("Missing mountless worker placement")
    }
    const absentAt = Date.now()
    await ctx.db.patch(proof._id, { allocationAttempted: true, absentAt, ownership: "ambiguous" })
    return absentAt
  },
})

/** Only the exact create response establishes ownership. A later get alone cannot do that. */
export const allocated = internalMutation({
  args: { ...owner, creation: filesystemCreation },
  handler: async (ctx, { fixture, creation }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    const resource = creation.resource
    if (!proof?.allocationAttempted || !proof.absentAt || proof.fixture !== fixture || proof.cleanedAt ||
        (proof.ownership !== "ambiguous" && proof.ownership !== "owned") ||
        resource.id !== proof.filesystem || resource.pool !== pool || resource.name !== "compute-check-" + proof.job ||
        resource.region !== proof.region || (proof.creation && proof.creation.resource.state !== resource.state)) {
      throw new Error("Share identity changed")
    }
    if (!proof.creation) await ctx.db.patch(proof._id, { ownership: "owned", creation, createdAt: Date.now() })
    return proof.filesystem
  },
})

/** Bind the proof input and request work atomically. A late request cannot overtake disable. */
export const submit = internalMutation({
  args: owner,
  handler: async (ctx, { fixture }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof || (proof.ownership !== "reserved" && proof.ownership !== "owned") || proof.fixture !== fixture || proof.disabledAt || proof.connection !== connection) throw new Error("Proof is not active")
    if (proof.task) return proof.task
    await requirePool(ctx)
    await ctx.runMutation(bind, { workflow, resource: "inputs", connection, instance: proof.filesystem })
    const task = await ctx.runMutation(create, { workflow, event: "request", fields: { fixture, requestedBy: proof.job } })
    await ctx.db.patch(proof._id, { task })
    return task
  },
})

/** Save the task receipt and withdraw only the test input in one transaction. */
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
        launch.receipt?.pool === pool && launch.receipt.organization === installation.name &&
        launch.state === "ended" && (launch.result === "succeeded" || launch.result === "removed") &&
        mounts?.length === 1 && mounts[0].filesystem === proof.filesystem && mounts[0].readOnly === true &&
        mounts[0].path === "/mnt/compute-check"
      const binding = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
        q => q.eq("workflow", workflow).eq("resource", "inputs")).unique()
      if (binding) {
        if (!proof.task || binding.connection !== proof.connection || binding.instance !== proof.filesystem ||
            binding.provider !== "compute" || binding.type !== "filesystem") throw new Error("Proof binding changed")
        await ctx.runMutation(unbind, { workflow, resource: "inputs" })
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
  args: { ...owner, removed: v.optional(v.string()) },
  handler: async (ctx, { fixture, removed }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof || proof.fixture !== fixture || !proof.disabledAt) throw new Error("Disable this proof first")
    if (proof.allocationAttempted ? proof.ownership !== "owned" || !proof.creation || removed !== proof.filesystem : removed !== undefined) {
      throw new Error("Missing exact removal receipt")
    }
    if (proof.cleanedAt) return null
    for (const state of ["starting", "running"] as const) {
      const active = await ctx.db.query("computeLaunches").withIndex("by_workflow_state",
        q => q.eq("workflow", workflow).eq("state", state)).first()
      if (active) throw new Error("The proof still has an active worker")
    }
    const cleanedAt = Date.now()
    await ctx.db.patch(proof._id, { cleanedAt, ...(removed ? { deletedAt: cleanedAt } : {}) })
    return null
  },
})
