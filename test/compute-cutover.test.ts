import { afterEach, beforeEach, expect, test } from "bun:test"
import type { WorkflowGraph } from "@jive-sh/workflow-platform"
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts"
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts"
import * as worker from "@jive-sh/workflow-platform/component/worker.ts"
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts"
import { convexTest, defineTestApp } from "convex-test"
import { internalActionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { newWorkerSigningKey } from "jive-abstract-organization/app/index.js"
import { compute } from "jive-abstract-resource-provider-compute"
import { computeCheck, computeMountCheck } from "jive-agentic-workflow-compute-check/workflows"
import * as computeLauncher from "../src/convex/computeLauncher"
import * as computeProof from "../src/convex/computeProof"
import * as workers from "../src/convex/workers"

import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import * as installation from "../src/convex/workflows"
import schema from "../src/convex/schema"
import manifest from "../package.json"

const component = componentsGeneric().computeMountCheck as unknown as ComponentApi
const take = makeFunctionReference<"mutation">("workers:take")
const claim = makeFunctionReference<"mutation">("computeLauncher:claim")
const workerPool = manifest.jive.organization.namedResources.find(entry => entry.name === "computeCheckWorkers")!
const connection = workerPool.connection
const localConnection = connection.split(":")[1]!
const pool = "jive-compute-test"
const share = pool + "/data"

// Only the provider is simulated. The installed launcher signs a short-lived token with an ephemeral test key.
async function fixture(withProofBindings = true, attachments: string[] = [localConnection], proofGrants: string[][] = []) {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/computeProof.ts": async () => computeProof,
    "./app/workers.ts": async () => workers,
    "./app/workflows.ts": async () => installation,
    "./app/computeLauncher.ts": async () => computeLauncher,
  })
  for (const name of [workflow, "computeCheck"]) t.registerComponent(name, platformSchema, {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/tasks.ts": async () => tasks,
    "./platform/worker.ts": async () => worker,
    "./platform/workflows.ts": async () => workflows,
  })
  const lifecycle: string[] = []
  const permissions = new Map<string, string[]>()
  const creators = new Map<string, string>()
  const bound = {
    connection: v.literal(localConnection), id: v.literal(pool),
    caller: v.object({ organization: v.literal("jive-sh"), holder: v.string() }),
  }
  const lookup = { ...bound, worker: v.string() }
  const resourceOf = (worker: string, ended: boolean) => ({
    id: worker, pool, name: worker.slice(pool.length + 1), state: ended ? "succeeded" : "running",
    exitCode: ended ? 0 : null, output: null, machines: 1, createdAt: 1, endedAt: ended ? 2 : null,
  })
  const owns = (holder: string, worker: string) => worker.startsWith(pool + "/") &&
    creators.get(worker) === holder && permissions.get(holder)?.includes("run")
  const placement = { region: "nyc2", vpcId, available: true }
  t.registerComponent("computeDigitalOcean", defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [
        { provider: "compute", type: "worker", permissions: ["run"] },
        { provider: "compute", type: "filesystem", permissions: ["mount", "administer"] },
      ] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: () => attachments.map(connection => ({
        connection, account: { id: "team", name: "Team" }, expiresAt: null,
        resources: ["worker", "filesystem"].map((resourceType) => ({ provider: "compute", resourceType })),
      })) }),
      allow: mutationGeneric({ args: { organization: v.string(), connection: v.string(), holder: v.string(), grants: v.any() },
        handler: (_, args) => {
          expect(args.connection).toBe(localConnection)
          expect(args.organization).toBe("jive-sh")
          expect(["workflow:computeCheck", "workflow:computeMountCheck"]).toContain(args.holder)
          const expected: Array<{ resourceType: string; permission: string; instance: string; immutableId?: string }> =
            [{ resourceType: "worker", permission: "run", instance: pool }]
          if (args.holder === "workflow:computeMountCheck" && args.grants.length === 2) {
            expected.push({ resourceType: "filesystem", permission: "mount", instance: share, immutableId: reservedShareId })
          }
          const declared = args.grants.map((grant: { permission: string }) => grant.permission).sort()
          permissions.set(args.holder, declared)
          if (args.holder === "workflow:computeMountCheck") proofGrants.push(declared)
          expect(args.grants).toHaveLength(expected.length)
          for (const grant of expected) expect(args.grants).toContainEqual(grant)
          return null
        },
      }),
    }),
    "./connector/workers.ts": async () => ({
      createBound: internalActionGeneric({
        args: { ...bound, spec: compute.resourceTypes.worker.spec },
        handler: (_, { spec, id, caller }) => {
          const worker = id + "/" + spec.name
          const mounted = caller.holder === "workflow:computeMountCheck"
          expect(spec.pool).toBe(id)
          expect(spec.environment.JIVE_WORKER_ID).toBe(worker)
          expect(caller.holder).toBe("workflow:" + spec.environment.JIVE_WORKFLOW)
          expect(permissions.get(caller.holder)).toEqual(mounted ? ["mount", "run"] : ["run"])
          if (mounted) {
            expect(spec.filesystems).toMatchObject([{ filesystem: share, path: "/mnt/compute-check" }])
            expect(spec.filesystems[0]).not.toHaveProperty("immutableId")
            expect(spec.filesystems[0]?.readOnly === true).toBe(spec.environment.JIVE_COMPUTE_STEP === "onMountedMachine")
          } else expect(spec.filesystems).toEqual([])
          if (creators.has(worker) && !owns(caller.holder, worker)) return { status: "refused", reason: "different creator" }
          creators.set(worker, caller.holder)
          lifecycle.push("createBound " + worker)
          return { status: "ready", resource: resourceOf(worker, false) }
        },
      }),
      getPlacement: internalActionGeneric({
        args: lookup,
        handler: (_, { caller, worker }) => {
          expect(caller.holder).toBe("workflow:computeMountCheck")
          lifecycle.push("getPlacement " + worker)
          if (!owns(caller.holder, worker) || !placement.available) return { status: "missing" }
          return { status: "found", dropletId: 10, region: placement.region, vpcId: placement.vpcId }
        },
      }),
      getBound: internalActionGeneric({
        args: lookup,
        handler: (_, { caller, worker }) => {
          if (!owns(caller.holder, worker)) return { status: "refused", reason: "different creator" }
          lifecycle.push("getBound " + worker)
          return { status: "found", resource: resourceOf(worker, true) }
        },
      }),
      removeBound: internalActionGeneric({
        args: lookup,
        handler: (_, { caller, worker }) => {
          if (!owns(caller.holder, worker)) return { status: "refused", reason: "different creator" }
          lifecycle.push("removeBound " + worker)
          creators.delete(worker)
          return { status: "removed" }
        },
      }),
    }),
  })
  await t.run(async (ctx) => {
    await ctx.db.insert("computePreparation", { organization: "jive-sh", mount: "computeDigitalOcean", active: true, workerScopedPool: pool })
  })
  const bind = makeFunctionReference<"mutation">("workflows:bindResource")
  for (const entry of manifest.jive.organization.resources) {
    expect(entry).toMatchObject({ provider: "compute", name: workerPool.name, resource: "machines", type: "worker" })
    await t.mutation(bind, { workflow: entry.workflow, resource: entry.resource, provider: entry.provider,
      type: entry.type, connection, instance: workerPool.instance })
  }
  if (withProofBindings) await t.mutation(bind, { workflow, resource: "inputs", connection, instance: share, immutableId: reservedShareId })
  return Object.assign(t, { lifecycle, placement })
}
const registration = { graph: computeMountCheck.graph, package: {
  name: "jive-agentic-workflow-compute-check", version: manifest.dependencies["jive-agentic-workflow-compute-check"],
} }

const issuer = "https://fixture.convex.site"
const previous = new Map(["CONVEX_SITE_URL", "CONVEX_CLOUD_URL", "WORKER_SIGNING_KEY"].map(key => [key, process.env[key]] as const))
beforeEach(async () => {
  process.env["CONVEX_SITE_URL"] = issuer
  process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud"
  process.env["WORKER_SIGNING_KEY"] = await newWorkerSigningKey()
})
afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})
const workflow = "computeMountCheck"
const resource = "machines"
const leaseMs = 60_000
const steps = [{ workflow, step: "onMountedMachine" }]
const available = [{ resource, most: 1, steps: ["seedInputs", "onMountedMachine", "cleanupInputs"] }]

function machine(t: Awaited<ReturnType<typeof fixture>>, id: string) {
  return t.withIdentity({
    issuer, subject: `compute:${id}`, organization: "jive-sh", purpose: "work",
    device: `compute:${id}`, deviceName: id, workflows: [workflow],
  })
}

async function launch(t: Awaited<ReturnType<typeof fixture>>, id: string) {
  return t.run((ctx) => ctx.db.insert("computeLaunches", {
    worker: id, workflow, resource, holder: "workflow:computeMountCheck", connection: localConnection,
    state: "running", startedAt: Date.now(), deadline: Date.now() + 600_000,
  }))
}

const begin = makeFunctionReference<"mutation">("computeProof:begin")
const submit = makeFunctionReference<"mutation">("computeProof:submit")
const disable = makeFunctionReference<"mutation">("computeProof:disable")
const finish = makeFunctionReference<"mutation">("computeProof:finish")
const resourceCall = makeFunctionReference<"action">("workers:resourceCall")
const complete = makeFunctionReference<"mutation">("workers:complete")
const reservedShareId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const createdShareId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
const vpcId = "cccccccc-cccc-cccc-cccc-cccccccccccc"
const owner = { fixture: "proof-0123456789abcdef0123456789abcdef" }
const identity = { ...owner, account: "team", ownership: "reserved", region: "nyc2", job: "42-1" }
const submission = { ...owner, share: { status: "found", shareId: reservedShareId, region: "nyc2", vpcIds: [vpcId], ready: true } }
const plan = { ...identity, reservedShareId, binding: { workflow, resource: "inputs", connection, instance: share } }
const other = { ...plan, fixture: "proof-123456789abcdef0123456789abcdef0", job: "43-1" }

test("only a serialized run with a matching create receipt can remove temporary storage", async () => {
  const t = await fixture(false)
  await t.mutation(component.workflows.register, registration)
  const arm = makeFunctionReference<"mutation">("computeProof:arm")
  const allocated = makeFunctionReference<"mutation">("computeProof:allocated")
  const removing = makeFunctionReference<"mutation">("computeProof:removing")
  const name = "compute-check-temporary"
  const id = pool + "/" + name
  const placementWorker = pool + "/prior"
  const request = { ...identity, ownership: "planned", placementWorker, binding: { ...plan.binding, instance: id } }
  await expect(t.mutation(begin, { ...request, binding: { ...request.binding, instance: pool + "/compute-check-42-1" } }))
    .rejects.toThrow("Invalid temporary")
  await t.mutation(begin, request)
  await expect(t.mutation(arm, owner)).rejects.toThrow("mountless worker")
  await t.run(ctx => ctx.db.insert("computeLaunches", {
    worker: placementWorker, workflow: "computeCheck", resource: "machines", holder: "workflow:computeCheck",
    connection: localConnection, state: "ended", result: "succeeded", startedAt: 1, deadline: 100, endedAt: 2,
  }))
  await t.mutation(arm, owner)
  await expect(t.mutation(arm, owner)).rejects.toThrow("already attempted")
  await expect(t.mutation(submit, submission)).rejects.toThrow("not active")
  await t.mutation(disable, owner)
  const removed = { shareId: createdShareId, status: "missing" }
  await expect(t.mutation(finish, { ...owner, removed })).rejects.toThrow("exact removal")
  expect(await t.run(ctx => ctx.db.query("computeProofs").unique())).toMatchObject({
    ownership: "ambiguous", filesystem: id, allocationAttempted: true, armedAt: expect.any(Number),
  })
  const creation = { status: "created", shareId: createdShareId, region: plan.region }
  for (const changed of [{ shareId: share }, { region: "ams3" }]) {
    await expect(t.mutation(allocated, { ...owner, creation: { ...creation, ...changed } }))
      .rejects.toThrow("identity changed")
  }
  // The provider response was received but the acknowledgment of this mutation was lost.
  expect(await t.mutation(allocated, { ...owner, creation })).toBe(createdShareId)
  expect(await t.mutation(allocated, { ...owner, creation })).toBe(createdShareId)
  await expect(t.mutation(allocated, { ...owner, creation: { ...creation, shareId: reservedShareId } })).rejects.toThrow("identity changed")
  await expect(t.mutation(finish, { ...owner, removed })).rejects.toThrow("exact removal")
  await expect(t.mutation(removing, { ...owner, shareId: reservedShareId })).rejects.toThrow("exact removal identity")
  await t.mutation(removing, { ...owner, shareId: createdShareId })
  await expect(t.mutation(finish, { ...owner, removed: { ...removed, shareId: reservedShareId } })).rejects.toThrow("exact removal")
  await t.mutation(finish, { ...owner, removed })
  expect(await t.run(ctx => ctx.db.query("computeProofs").unique())).toMatchObject({
    ownership: "owned", creation, filesystem: id, providerName: "jive-" + pool + "-" + name,
    createdAt: expect.any(Number), removalRequestedAt: expect.any(Number), deletedAt: expect.any(Number), verified: false,
  })
  await t.mutation(begin, { ...request, fixture: other.fixture, job: other.job })
  await expect(t.mutation(arm, { fixture: other.fixture })).rejects.toThrow("already attempted")
  expect(t.lifecycle).toEqual([])
})

test("a same-team sibling cannot replace the installed connection for the proof or its launch", async () => {
  // The first entry is deliberately the wrong sign-in. Both accounts have the same team ID.
  const t = await fixture(false, ["sibling", localConnection])
  await t.mutation(component.workflows.register, registration)
  const sibling = "computeDigitalOcean:sibling"
  await expect(t.mutation(begin, { ...plan, binding: { ...plan.binding, connection: sibling } }))
    .rejects.toThrow("Invalid proof identity")
  await t.mutation(begin, plan)
  const worker = await t.run(ctx => ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
    q => q.eq("workflow", workflow).eq("resource", "machines")).unique())
  if (!worker) throw new Error("Missing installed worker pool")
  await t.run(ctx => ctx.db.patch(worker._id, { connection: sibling }))
  await expect(t.mutation(submit, submission)).rejects.toThrow("declared worker pool")
  await t.run(ctx => ctx.db.patch(worker._id, { connection }))
  const task = await t.mutation(submit, submission)
  expect(await t.run(ctx => ctx.db.query("computeProofs").unique())).toMatchObject({ task, connection, filesystem: share })
  expect(await t.run(ctx => ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
    q => q.eq("workflow", workflow).eq("resource", "inputs")).unique())).toMatchObject({ connection, instance: share })
  await t.mutation(claim, { workflow })
  await t.finishAllScheduledFunctions(() => {})
  expect(await t.run(ctx => ctx.db.query("computeLaunches").unique())).toMatchObject({
    connection: localConnection, holder: "workflow:computeMountCheck", assignment: { mount: "computeDigitalOcean" },
    receipt: { organization: "jive-sh", pool },
  })
  expect(t.lifecycle).toHaveLength(1)
})

test("normal requests still launch without storage after a lost proof submission reply", async () => {
  const t = await fixture(false)
  const normal = componentsGeneric().computeCheck as unknown as ComponentApi
  expect(manifest.jive.organization.resources.map(({ workflow, resource }) => [workflow, resource])).toEqual([["computeCheck", "machines"], [workflow, "machines"]])
  expect(manifest.jive.organization.namedResources.some((entry) => String(entry.type) === "filesystem")).toBe(false)
  await t.mutation(component.workflows.register, registration)
  const receipt = await t.mutation(begin, plan)
  expect(await t.mutation(begin, plan)).toBe(receipt)
  await expect(t.mutation(begin, other)).rejects.toThrow("previous proof")
  const submitted = await t.mutation(submit, submission)
  expect(await t.mutation(submit, submission)).toBe(submitted)
  expect(await t.mutation(disable, owner)).toEqual({ disabled: true, verified: false, fixtureCleaned: false, placedWorker: null })
  expect(await t.mutation(disable, owner)).toEqual({ disabled: true, verified: false, fixtureCleaned: false, placedWorker: null })
  await expect(t.mutation(submit, submission)).rejects.toThrow("not active")
  await expect(t.mutation(finish, { ...owner, preserved: reservedShareId })).rejects.toThrow("reservation cleanup")
  await expect(t.mutation(begin, other)).rejects.toThrow("previous proof")
  await t.mutation(claim, { workflow })
  expect(await t.run(ctx => ctx.db.query("computeLaunches").collect())).toEqual([])
  expect(await t.run(ctx => ctx.db.query("resourceBindings").collect())).toMatchObject([
    { workflow: "computeCheck", resource: "machines", instance: pool },
    { workflow, resource: "machines", instance: pool },
  ])
  await t.mutation(normal.workflows.register, { ...registration, graph: computeCheck.graph })
  const request = { workflow: "computeCheck", event: "request", fields: {} }
  const task = await t.mutation(makeFunctionReference<"mutation">("workflows:createTask"), request)
  await t.mutation(claim, { workflow: "computeCheck" })
  await t.finishAllScheduledFunctions(() => {})
  const row = await t.run((ctx) => ctx.db.query("computeLaunches").unique())
  if (!row?.assignment) throw new Error("Missing ordinary launch")
  expect(row.assignment.machine.filesystems).toEqual([])
  expect(t.lifecycle).toEqual(["createBound " + row.worker])
  const device = "compute:" + row.worker
  const signed = t.withIdentity({ issuer, subject: device, organization: "jive-sh", purpose: "work",
    device, deviceName: row.worker, workflows: ["computeCheck"] })
  expect(await signed.mutation(take, { steps: [{ workflow: "computeCheck", step: "onMachine" }], leaseMs }))
    .toMatchObject({ task: { id: task } })
})

test.each([
  { outcome: "checked" },
  { outcome: "partial seed" },
  { outcome: "failed probe" },
  { outcome: "failed cleanup" },
])("only the live pinned run can rendezvous before writing, verifying, or cleaning the fixture ($outcome)", async ({ outcome }) => {
  const grants: string[][] = []
  const t = await fixture(false, [localConnection], grants)
  await t.mutation(component.workflows.register, registration)
  await t.mutation(begin, plan)
  const task = await t.mutation(submit, submission)

  async function start(step: string) {
    // One scheduler turn clears the previous machine before the next may reserve the slot.
    await t.mutation(claim, { workflow, refreshOnly: true })
    await t.finishAllScheduledFunctions(() => {})
    await t.mutation(claim, { workflow })
    await t.finishAllScheduledFunctions(() => {})
    // A provider can deliver the worker before the next observation transitions it to running.
    const row = await t.run(ctx => ctx.db.query("computeLaunches").withIndex("by_workflow_state",
      q => q.eq("workflow", workflow).eq("state", "starting")).unique())
    if (!row?.assignment?.identity || row.awaitingCreate) throw new Error("Missing dispatched launch identity")
    expect(row.assignment.machine.filesystems).toHaveLength(1)
    expect(row.assignment.machine.filesystems[0]).not.toHaveProperty("immutableId")
    const signed = machine(t, row.worker)
    const taken = await signed.mutation(take, { steps: [{ workflow, step }], leaseMs })
    expect(taken).toMatchObject({ task: { id: task }, step })
    return { row, signed, run: taken.run }
  }

  const place = { resource: "machines", module: "workers", function: "getPlacement" }
  const seed = await start("seedInputs")
  await expect(seed.signed.mutation(complete, { workflow, run: seed.run, endState: "seeded" })).rejects.toThrow("placement receipt")
  await expect(machine(t, pool + "/other").action(resourceCall, { ...place, run: seed.run })).rejects.toThrow()
  await expect(seed.signed.action(resourceCall, { ...place, run: seed.run, args: { worker: pool + "/other" } })).resolves.toMatchObject({ status: "refused" })
  const binding = await t.run(ctx => ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
    q => q.eq("workflow", workflow).eq("resource", "inputs")).unique())
  if (!binding) throw new Error("Missing proof input binding")
  const replacement = { instance: share, immutableId: createdShareId }
  const trusted = { instance: share, immutableId: reservedShareId }
  const callsBeforeRebind = t.lifecycle.length
  await t.run(ctx => ctx.db.patch(binding._id, replacement))
  await expect(seed.signed.action(resourceCall, { ...place, run: seed.run })).rejects.toThrow("pinned proof bindings")
  const proof = await t.run(ctx => ctx.db.query("computeProofs").unique())
  if (!proof) throw new Error("Missing proof receipt")
  await t.run(ctx => ctx.db.patch(proof._id, { share: { ...submission.share, status: "found", ready: true, shareId: createdShareId } }))
  await expect(seed.signed.action(resourceCall, { ...place, run: seed.run })).rejects.toThrow("launch assignment no longer matches")
  expect(t.lifecycle).toHaveLength(callsBeforeRebind)
  await t.run(async ctx => {
    await ctx.db.patch(binding._id, trusted)
    await ctx.db.patch(proof._id, { share: { ...submission.share, status: "found", ready: true } })
  })
  expect(await seed.signed.action(resourceCall, { ...place, run: seed.run })).toEqual({ status: "verified" })
  const partial = outcome === "partial seed"
  await seed.signed.mutation(complete, { workflow, run: seed.run, endState: partial ? "partial" : "seeded" })
  await expect(seed.signed.action(resourceCall, { ...place, run: seed.run })).rejects.toThrow()

  if (outcome !== "checked") {
    const fail = makeFunctionReference<"mutation">("workers:fail")
    const probe = partial ? undefined : await start("onMountedMachine")
    if (probe) {
      await probe.signed.action(resourceCall, { ...place, run: probe.run })
      await probe.signed.mutation(fail, { workflow, run: probe.run, error: "Unexpected contents" })
    }
    const cleaner = await start("cleanupInputs")
    const cleaned = { workflow, run: cleaner.run, endState: "cleanedAfterFailure" }
    await expect(cleaner.signed.mutation(complete, cleaned)).rejects.toThrow("placement receipt")
    await t.run(ctx => ctx.db.patch(proof._id, { job: other.job }))
    await expect(cleaner.signed.action(resourceCall, { ...place, run: cleaner.run })).rejects.toThrow("pinned proof bindings")
    await t.run(ctx => ctx.db.patch(proof._id, { job: plan.job }))
    expect(await cleaner.signed.action(resourceCall, { ...place, run: cleaner.run })).toEqual({ status: "verified" })
    await expect(cleaner.signed.mutation(complete, { ...cleaned, endState: "cleaned" })).rejects.toThrow("verdict")
    const fixtureCleaned = outcome !== "failed cleanup"
    if (fixtureCleaned) await cleaner.signed.mutation(complete, cleaned)
    else await cleaner.signed.mutation(fail, { workflow, run: cleaner.run, error: "Unknown fixture owner" })
    expect((await t.query(component.tasks.get, { task }))?.endedAs).toBe("failed")
    await t.mutation(claim, { workflow })
    await t.finishAllScheduledFunctions(() => {})
    expect(await t.mutation(disable, owner)).toEqual({
      disabled: true, verified: false, fixtureCleaned, placedWorker: probe?.row.worker ?? null,
    })
    const receipt = { ...owner, preserved: reservedShareId,
      ...(probe ? { drained: { worker: probe.row.worker, machineRemovedAt: Date.now() } } : {}) }
    if (fixtureCleaned) await t.mutation(finish, receipt)
    else await expect(t.mutation(finish, receipt)).rejects.toThrow("reservation cleanup")
    expect(grants).toEqual([["run"], ["mount", "run"], ["run"]])
    return
  }

  const probe = await start("onMountedMachine")
  t.placement.available = false
  await expect(probe.signed.action(resourceCall, { ...place, run: probe.run })).rejects.toThrow("while live")
  t.placement.available = true
  t.placement.region = "ams3"
  await expect(probe.signed.action(resourceCall, { ...place, run: probe.run })).rejects.toThrow("exact share")
  t.placement.region = "nyc2"
  t.placement.vpcId = createdShareId
  await expect(probe.signed.action(resourceCall, { ...place, run: probe.run })).rejects.toThrow("exact share")
  t.placement.vpcId = vpcId
  await expect(probe.signed.mutation(complete, { workflow, run: probe.run, endState: "checked" })).rejects.toThrow("placement receipt")
  expect(await probe.signed.action(resourceCall, { ...place, run: probe.run })).toEqual({ status: "verified" })
  const report = JSON.stringify({ worker: probe.row.worker, mount: {
    input: `/mnt/compute-check/${owner.fixture}/known.txt`, contents: "jive-compute-check\n", write: "EROFS",
  } })
  const body = new Blob([report], { type: "application/json" })
  const file = { name: "machine.json", ref: await t.run(ctx => ctx.storage.store(body)) }
  await probe.signed.mutation(makeFunctionReference<"mutation">("workers:recordFile"), { run: probe.run, ...file, size: body.size })
  await probe.signed.mutation(complete, {
    workflow, run: probe.run, endState: "checked", fields: { ...owner, requestedBy: plan.job, machine: probe.row.worker },
    files: [file], note: "Known bytes, refused write (EROFS)",
  })

  const cleaner = await start("cleanupInputs")
  expect(await cleaner.signed.action(resourceCall, { ...place, run: cleaner.run })).toEqual({ status: "verified" })
  await cleaner.signed.mutation(complete, { workflow, run: cleaner.run, endState: "cleaned" })
  await t.mutation(claim, { workflow })
  await t.finishAllScheduledFunctions(() => {})
  expect(await t.mutation(disable, owner)).toEqual({
    disabled: true, verified: true, fixtureCleaned: true, placedWorker: probe.row.worker,
  })
  const drained = { worker: probe.row.worker, machineRemovedAt: Date.now() }
  await expect(t.mutation(finish, { ...owner, preserved: reservedShareId })).rejects.toThrow("worker cleanup")
  await t.mutation(finish, { ...owner, preserved: reservedShareId, drained })
  expect(await t.run(ctx => ctx.db.query("computeProofs").unique())).toMatchObject({
    task, verified: true, report: file.ref, fixtureCleanedAt: expect.any(Number), workerRemovedAt: drained.machineRemovedAt,
    placement: { run: probe.run, worker: probe.row.worker, assignmentIdentity: probe.row.assignment?.identity,
      shareId: reservedShareId, vpcId },
  })
  expect((await t.query(component.tasks.get, { task }))?.files).toContainEqual(file)
  expect(await t.run(async ctx => (await ctx.storage.get(file.ref))?.text())).toBe(report)
  expect(grants).toEqual([["run"], ["mount", "run"], ["run"]])
})

test("a retained worker finishes only its existing run and occupies its slot until removal", async () => {
  const t = await fixture()
  const id = "jive-compute-test/legacy"
  const device = `compute:${id}`
  const legacy = machine(t, id)
  const row = await launch(t, id)
  const graph = computeMountCheck.graph
  const old: WorkflowGraph = {
    name: workflow, events: graph.events, endStates: ["checked"], budgets: graph.budgets,
    steps: [{ id: "onMountedMachine", kind: "code", endStates: ["checked"] }],
    lines: [
      { id: "event.request>step.onMountedMachine", from: { event: "request" }, to: { step: "onMountedMachine" } },
      { id: "step.onMountedMachine.checked>end.checked", from: { step: "onMountedMachine", endState: "checked" }, to: { end: "checked" } },
    ],
  }
  await t.mutation(component.workflows.register, { graph: old })
  const task = await t.mutation(component.tasks.create, { workflow, event: "request", fields: { fixture: "proof-0123456789abcdef0123456789abcdef" } })
  const taken = await t.mutation(component.worker.take, { worker: device, steps, leaseMs })
  if (!taken) throw new Error("The pre-upgrade worker did not acquire its run")
  const run = taken.run
  await t.run((ctx) => ctx.db.insert("workerRuns", { run, task, device, workflow, step: "onMountedMachine", takenAt: Date.now() }))
  await t.mutation(component.workflows.register, registration)
  const demand = () => t.run(async (ctx) => {
    const retained = await ctx.db.get(row)
    const live = retained?.state === "ended" ? [] : [{ worker: id, resource }]
    return ctx.runMutation(component.worker.machineDemand, { workflow, live, available })
  })
  expect(await demand()).toMatchObject({ start: [], drain: [] })
  expect(await t.mutation(claim, { workflow })).toMatchObject({ started: [], refreshed: 0 })
  await legacy.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { workflow, run, leaseMs })
  await legacy.mutation(makeFunctionReference<"mutation">("workers:complete"), { workflow, run, endState: "checked" })
  const transitioned = await t.query(component.tasks.get, { task })
  expect(transitioned?.stepRuns).toMatchObject([{ step: "onMountedMachine", worker: device, status: "ended", endState: "checked" }])
  expect(transitioned?.endedAs).toBeUndefined()
  expect(transitioned?.places).toMatchObject([{ place: "line:step.onMountedMachine.checked>step.cleanupInputs" }])
  const cleanup = [{ workflow, step: "cleanupInputs" }]
  expect(await legacy.mutation(take, { steps: cleanup, leaseMs, worker: "spoof" })).toBeNull()
  expect(await demand()).toMatchObject({ start: [], drain: [id] })
  expect(await t.mutation(claim, { workflow })).toMatchObject({ started: [], refreshed: 0 })
  expect(t.lifecycle).toEqual([])
  await t.run((ctx) => ctx.db.patch(row, { state: "ended", endedAt: Date.now() }))
  await expect(legacy.mutation(take, { steps: cleanup, leaseMs })).rejects.toThrow()
  expect(await demand()).toMatchObject({ start: ["cleanupInputs"], drain: [] })
  // The synthetic old task has no proof owner. Fail its pending cleanup without touching a filesystem.
  const pending = await t.mutation(component.worker.take, { worker: "synthetic", steps: cleanup, leaseMs })
  if (!pending || pending.task.id !== task) throw new Error("Missing legacy cleanup")
  await t.mutation(component.worker.fail, { run: pending.run, error: "No proof owner" })
  expect((await t.query(component.tasks.get, { task }))?.endedAs).toBe("failed")
  await t.mutation(component.tasks.create, { workflow, event: "request", fields: { fixture: other.fixture, requestedBy: other.job } })
  await expect(legacy.mutation(take, { steps: [{ workflow, step: "seedInputs" }], leaseMs })).rejects.toThrow()
  expect(await demand()).toMatchObject({ start: ["seedInputs"], drain: [] })
  await t.mutation(claim, { workflow })
  await t.finishAllScheduledFunctions(() => {})
  expect(t.lifecycle).toHaveLength(1)
  expect(t.lifecycle[0]?.startsWith("createBound " + pool + "/")).toBe(true)
})

test("the normal workflow cannot start during preparation or substitute another connection", async () => {
  const t = await fixture(false)
  const normal = componentsGeneric().computeCheck as unknown as ComponentApi
  await t.mutation(normal.workflows.register, { ...registration, graph: computeCheck.graph })
  await t.mutation(normal.tasks.create, { workflow: "computeCheck", event: "request", fields: {} })
  const state = await t.run(ctx => ctx.db.query("computePreparation").unique())
  if (!state) throw new Error("Missing preparation")
  await t.run(ctx => ctx.db.patch(state._id, { active: false }))
  await expect(t.mutation(claim, { workflow: "computeCheck" })).rejects.toThrow("not active")
  await t.run(async ctx => {
    await ctx.db.patch(state._id, { active: true })
    const binding = await ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
      q => q.eq("workflow", "computeCheck").eq("resource", "machines")).unique()
    if (!binding) throw new Error("Missing pool")
    await ctx.db.patch(binding._id, { connection: "computeDigitalOcean:missing" })
  })
  await t.mutation(claim, { workflow: "computeCheck" })
  expect(await t.run(ctx => ctx.db.query("computeLaunches").collect())).toEqual([])
})

test("the trusted launch row prevents a writable worker from directly taking the read-only step", async () => {
  const t = await fixture()
  await t.mutation(component.workflows.register, registration)
  const task = await t.mutation(component.tasks.create, { workflow, event: "request", fields: { fixture: "proof-0123456789abcdef0123456789abcdef" } })
  await t.mutation(claim, { workflow })
  await t.finishAllScheduledFunctions(() => {})
  const row = await t.run((ctx) => ctx.db.query("computeLaunches").unique())
  if (!row?.assignment) throw new Error("The platform did not record the worker assignment")
  const { assignment, worker } = row
  expect(assignment.machine.filesystems).toMatchObject([{ filesystem: share, path: "/mnt/compute-check" }])
  expect(assignment.identity).toEqual(expect.any(String))
  const writable = { ...assignment, machine: { ...assignment.machine,
    filesystems: assignment.machine.filesystems.map((mount) => ({ ...mount, readOnly: false })),
  } }
  const signed = machine(t, worker)
  const offer = { worker: "compute:jive-compute-test/another", steps, leaseMs }
  await t.run((ctx) => ctx.db.patch(row._id, { deadline: Date.now() - 1 }))
  await expect(signed.mutation(take, offer)).rejects.toThrow()
  await t.run((ctx) => ctx.db.patch(row._id, { deadline: row.deadline, step: "fill", assignment: writable }))
  expect(await signed.mutation(take, offer)).toBeNull()
  await t.run((ctx) => ctx.db.patch(row._id, { step: "onMountedMachine" }))
  expect(await signed.mutation(take, offer)).toBeNull()
  await t.run((ctx) => ctx.db.patch(row._id, { assignment }))
  const binding = await t.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_workflow_resource",
    (q) => q.eq("workflow", workflow).eq("resource", "inputs")).unique())
  if (!binding) throw new Error("No test filesystem binding")
  await t.run((ctx) => ctx.db.patch(row._id, { step: "seedInputs" }))
  const seedOffer = { ...offer, steps: [{ workflow, step: "seedInputs" }] }
  await t.run((ctx) => ctx.db.patch(binding._id, { instance: pool + "/changed" }))
  expect(await signed.mutation(take, seedOffer)).toBeNull()
  await t.run((ctx) => ctx.db.patch(binding._id, { instance: share }))
  expect(await signed.mutation(take, seedOffer)).toMatchObject({ task: { id: task }, step: "seedInputs" })
})

// Exercise the real installation. Simulate the sibling connector only, without a cloud account or credentials.
test("the installed launcher migrates the stored owner before activation and fails closed on a mixed grant set", async () => {
  const t = defineTestApp({ schema })
    .defineModules({ computeLauncher }).createTest()
  const organization = "jive-sh"
  const mount = "computeDigitalOcean"
  const owner = "account:fixture"
  let mixed = true
  let migrated = false
  const address = { organization: v.string(), connection: v.string() }
  t.registerComponent(mount, defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: () => [{ connection: "test" }] }),
      exportSealed: queryGeneric({ args: address, handler: () => ({
        organization: owner, system: "digitalocean", uses: [{ organization }],
      }) }),
      migrateFilesystems: mutationGeneric({ args: address, handler: (_, args) => {
        expect(args).toEqual({ organization: owner, connection: "test" })
        if (mixed) throw new Error("mixed grants")
        if (migrated) return { grants: 0, resources: 0 }
        migrated = true
        return { grants: 1, resources: 1 }
      } }),
    }),
  })
  const prepare = makeFunctionReference<"mutation">("computeLauncher:prepare")
  const active = () => t.run((ctx) => ctx.db.query("computePreparation").unique())
  const binding = await t.run((ctx) => ctx.db.insert("resourceBindings", {
    workflow, resource: "inputs", provider: "compute", type: "volume",
    connection: mount + ":test", instance: "jive-compute-test/compute-check-inputs",
  }))
  await expect(t.mutation(prepare, { organization })).rejects.toThrow("mixed grants")
  expect(await active()).toBeNull()
  expect((await t.run((ctx) => ctx.db.get(binding)))?.type).toBe("volume")
  mixed = false
  expect(await t.mutation(prepare, { organization })).toEqual({ grants: 1, resources: 1 })
  expect(await t.mutation(prepare, { organization })).toEqual({ grants: 0, resources: 0 })
  expect(await active()).toMatchObject({ organization, mount, active: false, workerScopedPool: pool })
  await expect(t.mutation(prepare, { organization, provision: [{
    connection: mount + ":test", instance: "foreign/inputs",
  }] })).rejects.toThrow("outside")
  expect(await t.run((ctx) => ctx.db.get(binding))).toMatchObject({
    type: "filesystem", connection: mount + ":test", instance: "jive-compute-test/compute-check-inputs",
  })
  const scheduled = () => t.run(async ctx => {
    const jobs = await ctx.db.system.query("_scheduled_functions").collect()
    return jobs.filter(job => job.name === "computeLauncher:wake" && job.state.kind === "pending")
  })
  expect(await scheduled()).toEqual([])
  await t.mutation(prepare, { organization, activate: true })
  await t.mutation(prepare, { organization, activate: true })
  expect(await active()).toMatchObject({ active: true })
  const pending = await scheduled()
  expect(pending).toHaveLength(1)
  const wake = pending[0]
  if (!wake) throw new Error("No scheduled wake")
  expect(await t.run(ctx => ctx.db.query("computeSchedules").unique())).toMatchObject({
    module: "computeLauncher", job: wake._id,
  })
  await t.mutation(makeFunctionReference<"mutation">("computeLauncher:wake"), { generation: "stale" })
  expect(await scheduled()).toEqual(pending)
  await t.run(ctx => ctx.scheduler.cancel(wake._id))
  expect(await t.run((ctx) => ctx.db.query("computeMigrations").collect())).toMatchObject([
    { grants: 1, resources: 1 }, { grants: 0, resources: 0 },
  ])
  expect(await t.run((ctx) => ctx.db.query("computeLaunches").collect())).toEqual([])
})
