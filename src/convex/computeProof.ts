import { componentsGeneric, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, type GenericMutationCtx, type GenericQueryCtx, makeFunctionReference, type DataModelFromSchemaDefinition, type FunctionReference, type FunctionReturnType, type MutationBuilder, type QueryBuilder } from "convex/server"
import { v, type Infer } from "convex/values"
import { computeTakeAllowed } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import manifest from "../../package.json"
import { computeScope } from "./computeScope"
import { workflows } from "./installedWorkflows"
import { filesystemCreation, readyProofShare } from "./schema"
import type schema from "./schema"

type Model = DataModelFromSchemaDefinition<typeof schema>
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric
const internalQuery: QueryBuilder<Model, "internal"> = internalQueryGeneric

// The proof installation may supply only the inputs binding on the manifest worker connection.
const workflow = "computeMountCheck"
const pool = computeScope.workerScopedPool
const temporaryFilesystem = pool + "/compute-check-temporary"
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
const components = componentsGeneric()
const runOf = components.computeMountCheck!.worker!.runOf! as ComponentApi["worker"]["runOf"]
const registeredWorkflow = components.computeMountCheck!.workflows!.get! as ComponentApi["workflows"]["get"]
const proofDefinition = workflows.find(definition => definition.name === workflow)
const resourceOfRun = makeFunctionReference<"query">("workflows:resourceOfRun")
const regularResourceCall = makeFunctionReference<"action">("workflows:callResource")
const regularComplete = makeFunctionReference<"mutation">("workflows:complete")
const owner = { fixture: v.string() }
const providerId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const safeProviderId = (id: string) => id.length === 36 && providerId.test(id)
const proofWorker = new RegExp("^" + pool + "/[a-z0-9-]{1,40}$")
type Proof = Model["computeProofs"]["document"]
const proofStep = v.union(v.literal("seedInputs"), v.literal("onMountedMachine"), v.literal("cleanupInputs"))
const steps = {
  seedInputs: { receipt: "seedPlacement", ends: ["seeded", "partial"], readOnly: false },
  onMountedMachine: { receipt: "placement", ends: ["checked"], readOnly: true },
  cleanupInputs: { receipt: "cleanupPlacement", ends: ["cleaned", "cleanedAfterFailure"], readOnly: false },
} as const
const isProofStep = (step: string): step is keyof typeof steps => Object.hasOwn(steps, step)
const placementRequest = { run: v.string(), step: proofStep }
const foundMachine = v.object({ status: v.literal("found"), dropletId: v.number(), region: v.string(), vpcId: v.string() })
const placementTargetRef = makeFunctionReference<"query", { run: string; step: keyof typeof steps },
  { connection: string; worker: string; id: string; assignmentIdentity: string;
    caller: { organization: string; holder: string } }>("computeProof:placementTarget")
const persistPlacement = makeFunctionReference<"mutation">("computeProof:placed")
const getPlacement = components.computeDigitalOcean!.workers!.getPlacement! as FunctionReference<"action", "internal",
  { connection: string; caller: { organization: string; holder: string }; id: string; worker: string },
  Infer<typeof foundMachine> | { status: "missing" } | { status: "refused"; reason: string }>

function shareIdOf(proof: Proof) {
  return proof.ownership === "reserved" ? proof.reservedShareId :
    proof.creation?.status === "created" ? proof.creation.shareId : undefined
}

async function requirePool(ctx: GenericMutationCtx<Model>) {
  const bindings = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource", q => q.eq("workflow", workflow)).collect()
  const worker = bindings[0]
  if (bindings.length !== 1 || worker?.resource !== "machines" || worker.provider !== "compute" ||
      worker.type !== "worker" || worker.connection !== connection || worker.instance !== pool) {
    throw new Error("The proof needs only its declared worker pool before binding inputs")
  }
}

async function requireDrained(ctx: GenericMutationCtx<Model>) {
  for (const state of ["starting", "running"] as const) {
    const active = await ctx.db.query("computeLaunches").withIndex("by_workflow_state",
      q => q.eq("workflow", workflow).eq("state", state)).first()
    if (active) throw new Error("The proof still has an active worker")
  }
}

/** Serialize proof jobs before the first helper starts. A lost reply can be retried with the same fixture. */
export const begin = internalMutation({
  args: {
    ...owner, account: v.string(), job: v.string(), region: v.string(), placementWorker: v.optional(v.string()),
    reservedShareId: v.optional(v.string()),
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
      if (args.filesystem !== temporaryFilesystem || !args.placementWorker ||
          !proofWorker.test(args.placementWorker) || args.reservedShareId !== undefined) {
        throw new Error("Invalid temporary share")
      }
    } else if (args.placementWorker !== undefined || !args.reservedShareId || !safeProviderId(args.reservedShareId)) {
      throw new Error("Missing exact reserved share")
    }
    const previous = await ctx.db.query("computeProofs").order("desc").first()
    if (previous && !previous.cleanedAt) {
      if (previous.fixture === args.fixture && previous.job === args.job && previous.filesystem === args.filesystem &&
          previous.ownership === args.ownership && previous.region === args.region && previous.placementWorker === args.placementWorker &&
          previous.reservedShareId === args.reservedShareId && previous.account === args.account &&
          !previous.disabledAt && !previous.task) return previous._id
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
    const armedAt = Date.now()
    await ctx.db.patch(proof._id, { allocationAttempted: true, armedAt, ownership: "ambiguous" })
    return armedAt
  },
})

/** Only the exact create response establishes ownership. A later get alone cannot do that. */
export const allocated = internalMutation({
  args: { ...owner, creation: filesystemCreation },
  handler: async (ctx, { fixture, creation }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof?.allocationAttempted || !proof.armedAt || proof.fixture !== fixture || proof.cleanedAt ||
        (proof.ownership !== "ambiguous" && proof.ownership !== "owned") ||
        !safeProviderId(creation.shareId) || creation.region !== proof.region ||
        (proof.creation && shareIdOf(proof) !== creation.shareId)) {
      throw new Error("Share identity changed")
    }
    if (!proof.creation) await ctx.db.patch(proof._id, { ownership: "owned", creation, createdAt: Date.now() })
    return creation.shareId
  },
})

export const priorPlacement = internalQuery({
  args: {},
  handler: async (ctx) => {
    const launch = await ctx.db.query("computeLaunches").withIndex("by_workflow_state",
      q => q.eq("workflow", "computeCheck").eq("state", "ended")).order("desc").first()
    if (!launch || launch.connection !== connection?.split(":")[1] || launch.holder !== "workflow:computeCheck" ||
        launch.resource !== "machines" || launch.result !== "succeeded" || launch.cleanupUnconfirmed ||
        !proofWorker.test(launch.worker)) return null
    const legacy = launch.assignment === undefined && launch.receipt === undefined
    if (!legacy && (launch.assignment?.mount !== "computeDigitalOcean" ||
        launch.assignment.machine.filesystems.length !== 0 || launch.receipt?.pool !== pool ||
        launch.receipt.organization !== installation.name)) return null
    return { worker: launch.worker, legacy }
  },
})

async function exactRun({ ctx, proof, run, step }: {
  ctx: GenericQueryCtx<Model>; proof: Proof; run: string; step: keyof typeof steps
}) {
  if (!proof.task || proof.disabledAt || proof.connection !== connection || !proof.share) throw new Error("Proof is not active")
  const { readOnly } = steps[step]
  const [lease, active, task, machines, inputs, registered, preparation] = await Promise.all([
    ctx.db.query("workerRuns").withIndex("by_run", q => q.eq("run", run)).unique(),
    ctx.runQuery(runOf, { run }),
    ctx.runQuery(taskOf, { workflow, task: proof.task }),
    ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
      q => q.eq("workflow", workflow).eq("resource", "machines")).unique(),
    ctx.runQuery(resourceOfRun, { workflow, step, run, resource: "inputs" }),
    ctx.runQuery(registeredWorkflow, { workflow }),
    ctx.db.query("computePreparation").unique(),
  ])
  const worker = lease?.device.startsWith("compute:") ? lease.device.slice("compute:".length) : ""
  if (lease?.workflow !== workflow || lease.task !== proof.task || lease.step !== step || !proofWorker.test(worker) ||
      !task || task.fields.fixture !== proof.fixture || task.fields.requestedBy !== proof.job ||
      active?.workflow !== workflow || active.step !== step || active.task !== proof.task || active.status !== "running" ||
      !machines || machines.connection !== proof.connection || machines.instance !== pool ||
      machines.provider !== "compute" || machines.type !== "worker" ||
      inputs.status !== "bound" || inputs.bound.connection !== proof.connection || inputs.bound.instance !== proof.filesystem ||
      inputs.bound.provider !== "compute" || inputs.bound.type !== "filesystem" || inputs.bound.immutableId !== proof.share.shareId) {
    throw new Error("The run does not own the pinned proof bindings")
  }
  const launch = await ctx.db.query("computeLaunches").withIndex("by_worker", q => q.eq("worker", worker)).unique()
  const mounts = launch?.assignment?.machine.filesystems
  const mount = mounts?.[0]
  if (!launch?.assignment?.identity || launch.workflow !== workflow || launch.holder !== "workflow:" + workflow ||
      launch.resource !== "machines" || launch.step !== step || launch.state === "ended" ||
      launch.cleanupUnconfirmed || Date.now() >= launch.deadline ||
      launch.assignment?.mount + ":" + launch.connection !== proof.connection ||
      launch.receipt?.organization !== installation.name || launch.receipt.pool !== pool ||
      mounts?.length !== 1 || !mount || mount.filesystem !== proof.filesystem ||
      (mount.readOnly === true) !== readOnly || mount.path !== "/mnt/compute-check") {
    throw new Error("The live worker does not match the pinned proof assignment")
  }
  if (!proofDefinition || !preparation?.active || preparation.organization !== installation.name ||
      preparation.workerScopedPool !== pool || !(await computeTakeAllowed({
        // The application schema includes the launcher tables alongside its own tables.
        db: ctx.db as unknown as Parameters<typeof computeTakeAllowed>[0]["db"],
        device: lease.device, workerScopedPool: preparation.workerScopedPool,
        definition: proofDefinition, registered, steps: [{ workflow, step }],
        requirements: [
          { name: "machines", status: "bound", binding: {
            connection: machines.connection, instance: machines.instance, provider: machines.provider, type: machines.type,
          } },
          { name: "inputs", status: "bound", binding: inputs.bound },
        ],
      }))) {
    throw new Error("The live worker's launch assignment no longer matches the proof")
  }
  return { worker: launch.worker, connection: launch.connection, id: launch.receipt.pool, assignmentIdentity: launch.assignment.identity,
    caller: { organization: launch.receipt.organization, holder: launch.holder } }
}

export const placementTarget = internalQuery({
  args: placementRequest,
  handler: async (ctx, { run, step }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof) throw new Error("Missing proof")
    return exactRun({ ctx, proof, run, step })
  },
})

/** Called through the existing worker resource RPC after it authenticates the run's device. */
export const callResource = internalActionGeneric({
  args: { workflow: v.string(), step: v.string(), run: v.string(), resource: v.string(),
    module: v.string(), function: v.string(), args: v.optional(v.any()) },
  handler: async (ctx, request): Promise<unknown> => {
    if (request.module !== "workers" || request.function !== "getPlacement") {
      return ctx.runAction(regularResourceCall, request)
    }
    const { step, run, resource, args } = request
    if (request.workflow !== workflow || !isProofStep(step) || resource !== "machines" ||
        (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length))) {
      return { status: "refused", reason: "Placement requires this device's proof run and its declared machines binding" }
    }
    const { assignmentIdentity, ...target } = await ctx.runQuery(placementTargetRef, { run, step })
    const machine = await ctx.runAction(getPlacement, target)
    if (machine.status !== "found") throw new Error("The proof Droplet could not be verified while live")
    await ctx.runMutation(persistPlacement, { run, step, worker: target.worker, connection: target.connection, assignmentIdentity, machine })
    return { status: "verified" }
  },
})

export const placed = internalMutation({
  args: { ...placementRequest, worker: v.string(), connection: v.string(), assignmentIdentity: v.string(), machine: foundMachine },
  handler: async (ctx, { run, step, worker, connection, assignmentIdentity, machine }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    const share = proof?.share
    if (!proof || !share || share.shareId !== shareIdOf(proof) || machine.region !== share.region ||
        !safeProviderId(machine.vpcId) || !share.vpcIds.includes(machine.vpcId) ||
        !Number.isSafeInteger(machine.dropletId) || machine.dropletId <= 0) {
      throw new Error("The worker placement does not match the exact share")
    }
    const current = await exactRun({ ctx, proof, run, step })
    if (current.worker !== worker || current.connection !== connection || current.assignmentIdentity !== assignmentIdentity) {
      throw new Error("Proof placement target changed")
    }
    const receipt = steps[step].receipt
    const previous = proof[receipt]
    if (previous) {
      if (previous.run !== run || previous.worker !== worker || previous.dropletId !== machine.dropletId ||
          previous.vpcId !== machine.vpcId || previous.assignmentIdentity !== assignmentIdentity) throw new Error("Proof placement changed")
      return previous.verifiedAt
    }
    const verifiedAt = Date.now()
    await ctx.db.patch(proof._id, { [receipt]: {
      run, worker, assignmentIdentity, shareId: share.shareId, region: machine.region, vpcId: machine.vpcId, dropletId: machine.dropletId, verifiedAt,
    } })
    return verifiedAt
  },
})

/** The existing device-authenticated completion path accepts success only for the run that rendezvoused. */
export const complete = internalMutation({
  args: { workflow: v.string(), run: v.string(), endState: v.string(), fields: v.optional(v.any()),
    files: v.optional(v.array(v.object({ name: v.string(), ref: v.string() }))), measurements: v.optional(v.any()),
    note: v.optional(v.string()), listed: v.optional(v.array(v.any())), others: v.optional(v.array(v.any())) },
  handler: async (ctx, args) => {
    if (args.workflow === workflow) {
      const lease = await ctx.db.query("workerRuns").withIndex("by_run", q => q.eq("run", args.run)).unique()
      if (!lease || !isProofStep(lease.step)) throw new Error("Unknown proof run")
      const proof = await ctx.db.query("computeProofs").order("desc").first()
      const expected = steps[lease.step]
      const receipt = proof?.[expected.receipt]
      if (proof?.task !== lease.task) {
        // A pre-binding worker can finish its already leased run. It can never satisfy a proof receipt.
        const worker = lease.device.startsWith("compute:") ? lease.device.slice("compute:".length) : ""
        const legacy = await ctx.db.query("computeLaunches").withIndex("by_worker", q => q.eq("worker", worker)).unique()
        if (lease.step !== "onMountedMachine" || !proofWorker.test(worker) || legacy?.workflow !== workflow ||
            legacy.state !== "running" || legacy.assignment !== undefined || legacy.receipt !== undefined) {
          throw new Error("This run does not belong to the proof")
        }
      } else if (!proof || proof.disabledAt ||
          (args.endState !== "failed" && (!expected.ends.some(end => end === args.endState) || !receipt || receipt.run !== args.run ||
            "compute:" + receipt.worker !== lease.device))) {
        throw new Error("This proof run has no matching placement receipt")
      } else if (lease.step === "cleanupInputs" && args.endState !== "failed") {
        const task = await ctx.runQuery(taskOf, { workflow, task: lease.task })
        const checked = task?.stepRuns.some(step => step.step === "onMountedMachine" && step.status === "ended" &&
          step.endState === "checked" && step.worker === "compute:" + proof.placement?.worker)
        if (!task || (args.endState === "cleaned") !== checked) throw new Error("Cleanup cannot change the proof verdict")
      }
    }
    await ctx.runMutation(regularComplete, args)
    return null
  },
})

export const activeWorkers = internalQuery({
  args: { proofOnly: v.boolean() },
  handler: async (ctx, { proofOnly }) => {
    const rows = await Promise.all((["starting", "running"] as const).map(state =>
      ctx.db.query("computeLaunches").withIndex("by_state", q => q.eq("state", state)).collect()))
    return rows.flat().filter(row => row.worker.startsWith(pool + "/") && (!proofOnly || row.workflow === workflow))
      .map(({ worker, workflow, state, deadline }) => ({ worker, workflow, state, deadline }))
  },
})

/** Bind the proof input and request work atomically. A late request cannot overtake disable. */
export const submit = internalMutation({
  args: { ...owner, share: readyProofShare },
  handler: async (ctx, { fixture, share }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof || (proof.ownership !== "reserved" && proof.ownership !== "owned") || proof.fixture !== fixture || proof.disabledAt || proof.connection !== connection) throw new Error("Proof is not active")
    if (share.shareId !== shareIdOf(proof) || share.region !== proof.region ||
        !share.vpcIds.length || !share.vpcIds.every(safeProviderId)) throw new Error("The ready share does not match the proof")
    if (proof.task) {
      if (proof.share?.shareId !== share.shareId ||
          [...new Set(proof.share.vpcIds)].sort().join(",") !== [...new Set(share.vpcIds)].sort().join(",")) {
        throw new Error("The ready share changed")
      }
      return proof.task
    }
    await requirePool(ctx)
    await ctx.runMutation(bind, { workflow, resource: "inputs", connection, instance: proof.filesystem, immutableId: share.shareId })
    const pinned = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
      q => q.eq("workflow", workflow).eq("resource", "inputs")).unique()
    if (!pinned || !("immutableId" in pinned) || pinned.immutableId !== share.shareId) {
      throw new Error("The organization did not persist the exact filesystem binding")
    }
    const task = await ctx.runMutation(create, { workflow, event: "request", fields: { fixture, requestedBy: proof.job } })
    await ctx.db.patch(proof._id, { task, share })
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
      const cleaner = proof.cleanupPlacement
      const placement = proof.placement
      const [mountedRun, cleanedRun, cleanupLaunch] = await Promise.all([
        placement ? ctx.runQuery(runOf, { run: placement.run }) : null,
        cleaner ? ctx.runQuery(runOf, { run: cleaner.run }) : null,
        cleaner ? ctx.db.query("computeLaunches").withIndex("by_worker", q => q.eq("worker", cleaner.worker)).unique() : null,
      ])
      const cleanupRun = task?.stepRuns.find(step => step.step === "cleanupInputs" && step.status === "ended" &&
        step.worker === "compute:" + cleaner?.worker &&
        ((step.endState === "cleaned" && task.endedAs === "checked") ||
          (step.endState === "cleanedAfterFailure" && task.endedAs === "failed")))
      const fixtureCleanedAt = task !== null && task.fields.fixture === fixture && task.fields.requestedBy === proof.job &&
        cleaner?.assignmentIdentity && cleaner.shareId === shareIdOf(proof) &&
        cleanedRun?.status === "ended" && cleanedRun.step === "cleanupInputs" && cleanedRun.task === proof.task &&
        cleanupLaunch?.assignment?.identity === cleaner.assignmentIdentity ? cleanupRun?.endedAt : undefined
      const verified = fixtureCleanedAt !== undefined && placement !== undefined && placement.worker === worker &&
        placement.assignmentIdentity !== undefined && launch?.assignment?.identity === placement.assignmentIdentity &&
        mountedRun?.status === "ended" && mountedRun.step === "onMountedMachine" && mountedRun.task === proof.task &&
        placement.shareId === shareIdOf(proof) &&
        task?.endedAs === "checked" &&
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
            !("immutableId" in binding) || binding.immutableId !== shareIdOf(proof) ||
            binding.provider !== "compute" || binding.type !== "filesystem") throw new Error("Proof binding changed")
        await ctx.runMutation(unbind, { workflow, resource: "inputs" })
      }
      await ctx.db.patch(proof._id, {
        disabledAt: Date.now(), verified,
        ...(fixtureCleanedAt === undefined ? {} : { fixtureCleanedAt }),
        ...(report ? { report: report.ref } : {}), ...(run?.worker ? { worker: run.worker } : {}),
      })
    }
    const saved = await ctx.db.get(proof._id)
    return { disabled: !!saved?.disabledAt, verified: saved?.verified === true,
      fixtureCleaned: saved?.fixtureCleanedAt !== undefined, placedWorker: saved?.placement?.worker ?? null }
  },
})

export const removing = internalMutation({
  args: { ...owner, shareId: v.string() },
  handler: async (ctx, { fixture, shareId }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof || proof.fixture !== fixture || !proof.disabledAt || proof.cleanedAt ||
        proof.ownership !== "owned" || shareId !== shareIdOf(proof)) throw new Error("Missing exact removal identity")
    await requireDrained(ctx)
    if (proof.removalRequestedAt) return proof.removalRequestedAt
    const removalRequestedAt = Date.now()
    await ctx.db.patch(proof._id, { removalRequestedAt })
    return removalRequestedAt
  },
})

export const finish = internalMutation({
  args: { ...owner, removed: v.optional(v.object({ shareId: v.string(), status: v.literal("missing") })),
    preserved: v.optional(v.string()), drained: v.optional(v.object({ worker: v.string(), machineRemovedAt: v.number() })) },
  handler: async (ctx, { fixture, removed, preserved, drained }) => {
    const proof = await ctx.db.query("computeProofs").order("desc").first()
    if (!proof || proof.fixture !== fixture || !proof.disabledAt) throw new Error("Disable this proof first")
    if (proof.allocationAttempted ? proof.ownership !== "owned" || !proof.removalRequestedAt ||
        !removed || removed.shareId !== shareIdOf(proof) : removed !== undefined) {
      throw new Error("Missing exact removal receipt")
    }
    if ((proof.ownership === "reserved" && proof.task && (!preserved || !proof.fixtureCleanedAt)) ||
        (preserved !== undefined && (proof.ownership !== "reserved" || preserved !== proof.reservedShareId))) {
      throw new Error("Missing exact reservation cleanup receipt")
    }
    if (proof.placement ? !drained || drained.worker !== proof.placement.worker ||
        !Number.isSafeInteger(drained.machineRemovedAt) || drained.machineRemovedAt <= 0 : drained !== undefined) {
      throw new Error("Missing exact worker cleanup receipt")
    }
    if (proof.cleanedAt) return null
    await requireDrained(ctx)
    const cleanedAt = Date.now()
    await ctx.db.patch(proof._id, { cleanedAt, ...(removed ? { deletedAt: cleanedAt } : {}),
      ...(drained ? { workerRemovedAt: drained.machineRemovedAt } : {}) })
    return null
  },
})
