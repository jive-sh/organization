import { afterEach, beforeEach, expect, test } from "bun:test"
import type { WorkflowGraph } from "@jive-sh/workflow-platform"
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts"
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts"
import * as worker from "@jive-sh/workflow-platform/component/worker.ts"
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts"
import { convexTest, defineTestApp } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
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
const connection = manifest.jive.organization.namedResources[0]!.connection
const localConnection = connection.split(":")[1]!
const pool = "jive-compute-test"
const share = pool + "/data"

// Use the installed organization handlers, platform queue and claim transaction. No provider or signing key.
async function fixture(withProofBindings = true, attachments: string[] = [localConnection]) {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/computeProof.ts": async () => computeProof,
    "./app/workers.ts": async () => workers,
    "./app/workflows.ts": async () => installation,
    "./app/computeLauncher.ts": async () => ({
      ...computeLauncher,
      worker: actionGeneric({ args: { worker: v.string(), operation: v.any() }, handler: () => null }),
    }),
  })
  for (const name of [workflow, "computeCheck"]) t.registerComponent(name, platformSchema, {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/tasks.ts": async () => tasks,
    "./platform/worker.ts": async () => worker,
    "./platform/workflows.ts": async () => workflows,
  })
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
          const mount = { resourceType: "filesystem", permission: "mount", instance: share }
          if (args.holder === "workflow:computeCheck") {
            expect(args.grants.some((entry: { resourceType: string }) => entry.resourceType === "filesystem")).toBe(false)
          } else {
            expect(args.holder).toBe("workflow:computeMountCheck")
            const filesystems = args.grants.filter((entry: { resourceType: string }) => entry.resourceType === "filesystem")
            if (filesystems.length) expect(filesystems).toEqual([mount])
          }
          return null
        },
      }),
    }),
    "./connector/workers.ts": async () => ({ create: unavailable, get: unavailable, remove: unavailable }),
  })
  await t.run(async (ctx) => {
    await ctx.db.insert("computePreparation", { organization: "jive-sh", mount: "computeDigitalOcean", active: true, workerScopedPool: pool })
    await ctx.db.insert("resourceBindings", { workflow: "computeCheck", resource: "machines", provider: "compute", connection, type: "worker", instance: pool })
    if (!withProofBindings) return
    for (const [resource, type, instance] of [["inputs", "filesystem", share], ["machines", "worker", pool]] as const) {
      await ctx.db.insert("resourceBindings", { workflow, resource, provider: "compute", connection, type, instance })
    }
  })
  return t
}
const unavailable = actionGeneric({ handler: () => { throw new Error("Unexpected provider call") } })
const registration = { graph: computeMountCheck.graph, package: {
  name: "jive-agentic-workflow-compute-check", version: manifest.dependencies["jive-agentic-workflow-compute-check"],
} }

const issuer = "https://fixture.convex.site"
const original = process.env["CONVEX_SITE_URL"]
beforeEach(() => { process.env["CONVEX_SITE_URL"] = issuer })
afterEach(() => {
  if (original === undefined) delete process.env["CONVEX_SITE_URL"]
  else process.env["CONVEX_SITE_URL"] = original
})
const workflow = "computeMountCheck"
const resource = "machines"
const leaseMs = 60_000
const steps = [{ workflow, step: "onMountedMachine" }]
const available = [{ resource, most: 1, steps: ["onMountedMachine"] }]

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
const owner = { fixture: "proof-0123456789abcdef0123456789abcdef" }
const plan = { ...owner, account: "team", filesystem: share, shareId: "reserved-id", job: "42-1" }
const other = { ...plan, fixture: "proof-123456789abcdef0123456789abcdef0", job: "43-1" }

test("a second attachment to the same team blocks submission before either proof binding is written", async () => {
  const attachments = [localConnection]
  const t = await fixture(false, attachments)
  await t.mutation(component.workflows.register, registration)
  await t.mutation(begin, plan)
  attachments.push("shared")
  await expect(t.mutation(submit, owner)).rejects.toThrow("exactly one attachment")
  attachments.shift()
  await expect(t.mutation(submit, owner)).rejects.toThrow("bound connection")
  expect(await t.run(ctx => ctx.db.query("resourceBindings").collect())).toEqual([
    expect.objectContaining({ workflow: "computeCheck", resource: "machines" }),
  ])
  expect(await t.mutation(disable, owner)).toEqual({ disabled: true, verified: false })
})

test("normal requests still launch without storage after a lost proof submission reply", async () => {
  const t = await fixture(false)
  const normal = componentsGeneric().computeCheck as unknown as ComponentApi
  expect(manifest.jive.organization.resources.map(({ workflow, resource }) => [workflow, resource])).toEqual([["computeCheck", "machines"]])
  expect(manifest.jive.organization.namedResources.some((entry) => String(entry.type) === "filesystem")).toBe(false)
  await t.mutation(component.workflows.register, registration)
  const receipt = await t.mutation(begin, plan)
  expect(await t.mutation(begin, plan)).toBe(receipt)
  await expect(t.mutation(begin, other)).rejects.toThrow("previous proof")
  const submitted = await t.mutation(submit, owner)
  expect(await t.mutation(submit, owner)).toBe(submitted)
  expect(await t.mutation(disable, owner)).toEqual({ disabled: true, verified: false })
  expect(await t.mutation(disable, owner)).toEqual({ disabled: true, verified: false })
  await expect(t.mutation(submit, owner)).rejects.toThrow("not active")
  await t.mutation(finish, owner)
  await expect(t.mutation(begin, other)).rejects.toThrow("previous proof queue")
  await t.mutation(claim, { workflow })
  expect(await t.run(ctx => ctx.db.query("computeLaunches").collect())).toEqual([])
  expect(await t.run(ctx => ctx.db.query("resourceBindings").collect())).toMatchObject([
    { workflow: "computeCheck", resource: "machines", instance: pool },
  ])
  await t.mutation(normal.workflows.register, { ...registration, graph: computeCheck.graph })
  const request = { workflow: "computeCheck", event: "request", fields: {} }
  const task = await t.mutation(makeFunctionReference<"mutation">("workflows:createTask"), request)
  await t.mutation(claim, { workflow: "computeCheck" })
  await t.finishAllScheduledFunctions(() => {})
  const row = await t.run((ctx) => ctx.db.query("computeLaunches").unique())
  if (!row?.assignment) throw new Error("Missing ordinary launch")
  expect(row.assignment.machine.filesystems).toEqual([])
  const device = "compute:" + row.worker
  const signed = t.withIdentity({ issuer, subject: device, organization: "jive-sh", purpose: "work",
    device, deviceName: row.worker, workflows: ["computeCheck"] })
  expect(await signed.mutation(take, { steps: [{ workflow: "computeCheck", step: "onMachine" }], leaseMs }))
    .toMatchObject({ task: { id: task } })
})

test("the task file and verified assignment survive proof unbinding and cleanup", async () => {
  const t = await fixture(false)
  await t.mutation(component.workflows.register, registration)
  await t.mutation(begin, plan)
  const task = await t.mutation(submit, owner)
  await t.mutation(claim, { workflow })
  await t.finishAllScheduledFunctions(() => {})
  const row = await t.run(ctx => ctx.db.query("computeLaunches").unique())
  if (!row?.assignment) throw new Error("Missing mounted launch")
  const signed = machine(t, row.worker)
  const taken = await signed.mutation(take, { steps, leaseMs })
  expect(taken).toMatchObject({ task: { id: task }, step: "onMountedMachine" })
  const file = { name: "machine.json", ref: taken.run + "/machine.json" }
  await signed.mutation(makeFunctionReference<"mutation">("workers:recordFile"), { run: taken.run, ...file, size: 128 })
  await signed.mutation(makeFunctionReference<"mutation">("workers:complete"), {
    workflow, run: taken.run, endState: "checked", fields: { ...owner, requestedBy: plan.job, machine: row.worker },
    files: [file], note: "Known bytes, refused write (EROFS)",
  })
  await t.run(ctx => ctx.db.patch(row._id, { state: "ended", result: "succeeded", endedAt: Date.now() }))
  expect(await t.mutation(disable, owner)).toEqual({ disabled: true, verified: true })
  await t.mutation(finish, owner)
  expect(await t.run(ctx => ctx.db.query("computeProofs").unique())).toMatchObject({
    ...plan, task, worker: "compute:" + row.worker, verified: true, report: file.ref,
    disabledAt: expect.any(Number), cleanedAt: expect.any(Number),
  })
  expect((await t.query(component.tasks.get, { task }))?.files).toContainEqual(file)
  expect(await t.run(ctx => ctx.db.query("resourceBindings").collect())).toHaveLength(1)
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
    lines: graph.lines.filter((line) => !("end" in line.to && line.to.end === "failed")),
  }
  await t.mutation(component.workflows.register, { graph: old })
  const task = await t.mutation(component.tasks.create, { workflow, event: "request", fields: { fixture: "proof-0123456789abcdef0123456789abcdef" } })
  const taken = await t.mutation(component.worker.take, { worker: device, steps, leaseMs })
  if (!taken) throw new Error("The pre-upgrade worker did not acquire its run")
  const run = taken.run
  await t.run((ctx) => ctx.db.insert("workerRuns", { run, task, device, workflow, step: "onMountedMachine", takenAt: Date.now() }))
  await t.mutation(component.workflows.register, registration)
  await t.mutation(component.tasks.create, { workflow, event: "request", fields: { fixture: "proof-0123456789abcdef0123456789abcdef" } })
  const demand = () => t.run(async (ctx) => {
    const retained = await ctx.db.get(row)
    const live = retained?.state === "ended" ? [] : [{ worker: id, resource }]
    return ctx.runMutation(component.worker.machineDemand, { workflow, live, available })
  })
  expect(await demand()).toMatchObject({ start: [], drain: [] })
  await legacy.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { workflow, run, leaseMs })
  await legacy.mutation(makeFunctionReference<"mutation">("workers:complete"), { workflow, run, endState: "checked" })
  expect((await t.query(component.tasks.get, { task }))?.endedAs).toBe("checked")
  expect(await legacy.mutation(take, { steps, leaseMs, worker: "spoof" })).toBeNull()
  expect(await demand()).toMatchObject({ start: [], drain: [id] })
  await t.run((ctx) => ctx.db.patch(row, { state: "ended", endedAt: Date.now() }))
  await expect(legacy.mutation(take, { steps, leaseMs })).rejects.toThrow()
  expect(await demand()).toMatchObject({ start: ["onMountedMachine"], drain: [] })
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
  expect(assignment.machine.filesystems).toEqual([{ filesystem: share, path: "/mnt/compute-check", readOnly: true }])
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
  await t.run((ctx) => ctx.db.patch(binding._id, { instance: pool + "/changed" }))
  expect(await signed.mutation(take, offer)).toBeNull()
  await t.run((ctx) => ctx.db.patch(binding._id, { instance: share }))
  expect(await signed.mutation(take, offer)).toMatchObject({ task: { id: task }, step: "onMountedMachine" })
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
  const check = makeFunctionReference<"action">("computeLauncher:check")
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
  await expect(t.action(check, { pool: "jive-compute-test" })).rejects.toThrow("not active")
  await t.mutation(prepare, { organization, activate: true })
  expect(await active()).toMatchObject({ active: true })
  expect(await t.run((ctx) => ctx.db.query("computeMigrations").collect())).toMatchObject([
    { grants: 1, resources: 1 }, { grants: 0, resources: 0 },
  ])
  expect(await t.action(check, { pool: "unrelated" })).toMatchObject({ status: "refused" })
  expect(await t.run((ctx) => ctx.db.query("computeLaunches").collect())).toEqual([])
})
