import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { componentsGeneric } from "convex/server"
import { defineTestApp, type ComponentRegistration } from "convex-test"
import { Option, Schema } from "effect"
import { lineIdOf } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import * as events from "@jive-sh/workflow-platform/component/events.ts"
import * as places from "@jive-sh/workflow-platform/component/places.ts"
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts"
import * as steps from "@jive-sh/workflow-platform/component/steps.ts"
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts"
import * as worker from "@jive-sh/workflow-platform/component/worker.ts"
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts"
import { workflowFunctions } from "jive-abstract-organization/app/index.js"
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"
import { skillRefinement as previous } from "../.files/legacy/v07/generated/workflows"
import { skillRefinement as deployed } from "../.files/legacy/v08/generated/workflows"
import manifest from "../package.json"
import { organization, workerModelResources } from "../src/convex/installed"
import schema from "../src/convex/schema"
import { guardedRegistration } from "../src/convex/skillRefinementRegistration"
import * as workers from "../src/convex/workers"
import * as installation from "../src/convex/workflows"
import * as workflowView from "../src/convex/workflowView"
import { runManagedTurn } from "../src/recovery/skillRefinement"

const workflow = skillRefinement.name
const version = manifest.dependencies["jive-agentic-workflow-skill-refinement"]
const issuer = "https://fixture.convex.site"
const originalIssuer = process.env["CONVEX_SITE_URL"]
beforeEach(() => { process.env["CONVEX_SITE_URL"] = issuer })
afterEach(() => {
  if (originalIssuer === undefined) delete process.env["CONVEX_SITE_URL"]
  else process.env["CONVEX_SITE_URL"] = originalIssuer
  setSystemTime()
})

const offers = Object.values(skillRefinement.graph.modelGroups!).flatMap(group =>
  group.choices.map(({ model, resource }) => ({
    workflow, model, resource, connector: "Fixture " + resource, available: true,
    windows: [{ window: "Weekly", remainingPercent: 63 }],
  })))
const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" }
const register: ComponentRegistration<ComponentApi> = (t, name) => t.registerComponent(name, platformSchema, {
  "./platform/_generated/api.ts": async () => ({}),
  "./platform/events.ts": async () => events,
  "./platform/places.ts": async () => places,
  "./platform/steps.ts": async () => steps,
  "./platform/tasks.ts": async () => tasks,
  "./platform/worker.ts": async () => worker,
  "./platform/workflows.ts": async () => workflows,
})

// A rollback changes the workflow pin while keeping the upgraded organization and its claim and registration checks.
function rollback(target: typeof deployed | typeof previous) {
  const functions = workflowFunctions({
    workflowNames: [workflow], workflows: [target], workerModelResources,
    components: componentsGeneric(), connectors: { organization, installed: [] },
  })
  return { ...functions, registerOne: guardedRegistration(target), registerDefinition: functions.registerOne }
}

async function fixture(direction: "upgrade" | "rollback" = "upgrade", legacy: typeof deployed | typeof previous = deployed) {
  const app = defineTestApp({ schema, components: { skillRefinement: { register } } })
  const component = app.components.skillRefinement
  const { api, internal, createTest } = app.defineModules({
    workflows: direction === "upgrade" ? installation : rollback(legacy), workers, workflowView,
  })
  const t = createTest({ transactionLimits: true })
  const before = direction === "upgrade" ? legacy : skillRefinement
  await t.mutation(component.workflows.register, { graph: before.graph, package: Option.getOrThrow(before.package), hooks })
  await t.mutation(component.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } })
  const identity = {
    issuer, subject: "member", organization, purpose: "work", workerKind: "managed",
    device: "machine", deviceName: "machine", workflows: [workflow],
  }
  const device = t.withIdentity(identity)
  const member = (subject = "member") =>
    t.withIdentity({ issuer: "https://api.jive.sh", subject, organization, role: "member" })
  const take = (step: string, reported?: string, modelOffers?: typeof offers) => device.mutation(api.workers.take, {
    steps: [{ workflow, step }], leaseMs: 60_000, ...(reported ? { packageVersions: { [workflow]: reported } } : {}),
    ...(modelOffers && { modelGroups: true, modelOffers }),
  })
  const create = (event: string) => t.mutation(internal.workflows.createTask, {
    workflow, event, fields: { item: event, machine: "machine", earlierTries: true },
    files: [{ name: "item.md", ref: "feedback" }, { name: "earlier-tries.md", ref: "prior" }],
  })
  const queued = async (step: string) => (await t.query(component.places.tasksAt, {
    workflow, place: { inFrontOf: step }, paginationOpts: { cursor: null, numItems: 10 },
  })).page
  const tick = async () => {
    const { generation } = await t.query(component.tasks.migrationOwner, { workflow })
    await t.mutation(internal.workflows.timerTurnDue, { workflow, event: "timer.5.minute", generation })
  }
  return {
    t, component, take, create, queued, tick,
    takeOnOtherDevice: (modelOffers: typeof offers) =>
      t.withIdentity({ ...identity, device: "second", deviceName: "second" }).mutation(api.workers.take, {
        worker: "machine", steps: [{ workflow, step: "calibrate" }], leaseMs: 60_000,
        packageVersions: { [workflow]: version }, modelGroups: true, modelOffers,
      }),
    heartbeat: (run: string) => device.mutation(api.workers.heartbeat, { workflow, run, leaseMs: 60_000 }),
    workerState: () => t.run(async ctx => ({
      bindings: await ctx.db.query("resourceBindings").collect(),
      reports: await ctx.db.query("workerModelReports").collect(),
      runs: await ctx.db.query("workerRuns").collect(),
      claims: await ctx.db.query("modelRunClaims").collect(),
    })),
    activity: (subject?: string) => member(subject).query(api.workflowView.activityRuntime, { workflow, asOf: Date.now() }),
    steps: (step: string) => member().query(api.workflowView.stepRuns, {
      workflow, step, paginationOpts: { cursor: null, numItems: 20 },
    }),
    resource: (run: string, step: string, resource: string) =>
      t.query(internal.workflows.resourceOfRun, { workflow, run, step, resource }),
    workerActivity: () => device.query(api.workflowView.activityRuntime, { workflow, asOf: Date.now() }),
    unmanaged: () => t.withIdentity({
      issuer: "https://api.jive.sh", subject: "member", organization, purpose: "work",
      device: "machine", deviceName: "machine", workflows: [workflow],
    }).mutation(api.workers.take, {
      steps: [{ workflow, step: "calibrate" }], leaseMs: 60_000, packageVersions: { [workflow]: version },
      modelGroups: true, modelOffers: offers,
    }),
    unauthorized: () => t.withIdentity({ ...identity, workflows: ["computeCheck"] }).mutation(api.workers.take, {
      steps: [{ workflow, step: "calibrate" }], leaseMs: 60_000, packageVersions: { [workflow]: version },
      modelGroups: true, modelOffers: offers,
    }),
    change: () => t.mutation(internal.workflows.registerOne, { workflow, hooks }),
    read: (task: string) => t.query(component.tasks.get, { task }),
    counts: () => t.query(component.workflows.counts, { workflow }),
    registered: () => t.query(component.workflows.get, { workflow }),
  }
}

test("the deployed queues, files, budgets and five-minute turn survive registration and only a compatible worker can claim", async () => {
  const f = await fixture()
  const feedback = await f.create("task")
  const request = await f.create("request")
  await f.tick()
  const snapshot = async () => Promise.all([
    f.read(feedback), f.read(request), f.queued("calibrate"), f.queued("requeueDue"),
  ])
  const before = await snapshot()
  expect(before[2]).toHaveLength(2)
  expect(before[3]).toHaveLength(1)
  expect((await f.registered())?.package?.version).toBe("0.8.0")
  expect(await f.take("calibrate", version, offers)).toBeNull()
  await f.change()
  const current = await f.registered()
  expect(current?.package?.version).toBe(version)
  expect(current?.graph.events).toContainEqual(expect.objectContaining({ kind: "timer", everyMs: 300_000 }))
  expect(current?.budgets).toEqual({ agents: 1, cpu: 1 })
  await f.tick()
  for (const step of ["calibrate", "requeueDue"]) {
    expect(await f.take(step)).toBeNull()
    expect(await f.take(step, "0.8.0")).toBeNull()
    expect(await f.take(step, "0.9.0", offers)).toBeNull()
  }
  expect(await snapshot()).toEqual(before)
  const taken = await f.take("calibrate", version, offers)
  expect(taken.task.id).toBe(feedback)
  expect(Schema.decodeUnknownSync(skillRefinement.task.fields)(taken.task.fields)).toMatchObject({ item: "task", earlierTries: true })
  expect((await f.take("requeueDue", version)).task.id).toBe(before[3][0]!.task)
})

test("0.7 work blocks registration until it finishes and keeps its A/B visit off both current inputs", async () => {
  const f = await fixture("upgrade", previous)
  const task = await f.create("task")
  const unchanged = async () => {
    const before = await f.read(task)
    await expect(f.change()).rejects.toThrow("SkillRefinementInProgress")
    expect(await f.read(task)).toEqual(before)
    expect((await f.registered())?.package?.version).toBe("0.7.0")
  }
  for (const { step, endState } of [
    { step: "calibrate", endState: "usable" }, { step: "classify", endState: "classified" },
    { step: "draft", endState: "drafted" }, { step: "choose", endState: "chosen" }, { step: "ab", endState: "written" },
  ]) {
    // Calibration was already running before the upgrade. Only later work can be drained.
    const { run } = step === "calibrate"
      ? (await f.t.mutation(f.component.worker.take, { steps: [{ workflow, step }], worker: "machine", leaseMs: 60_000 }))!
      : await f.take(step, "0.7.0")
    await unchanged()
    await f.t.mutation(f.component.worker.complete, { workflow, run, endState })
    await unchanged()
  }
  const { run } = await f.take("judge", "0.7.0")
  await f.t.mutation(f.component.worker.complete, { workflow, run, endState: "noWinner" })
  const oldInput = lineIdOf({ from: { step: "choose", endState: "chosen" }, to: { step: "ab" } })
  expect((await f.activity()).edges[oldInput].windows[24]).toMatchObject({ finishedThrough: 1 })
  await f.change()
  const current = await f.activity()
  expect(current.edges[oldInput]).toBeUndefined()
  for (const hours of [24, 168] as const) {
    expect(current.workflow.windows[hours].completed).toBe(1)
    expect(current.ends?.noWinner.windows[hours].completed).toBe(1)
    expect(current.steps.ab.windows[hours]).toMatchObject({ finishedThrough: 1 })
    for (const from of [{ step: "draft", endState: "covered" }, { step: "retire", endState: "retired" }]) {
      const input = lineIdOf({ from, to: { step: "ab" } })
      expect(current.edges[input].windows[hours]).toMatchObject({ finishedThrough: 0 })
    }
  }
})

test("an interrupted step with no lease still blocks the upgrade", async () => {
  const f = await fixture()
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true })
  const owner = await f.t.query(f.component.tasks.migrationOwner, { workflow })
  const task = await f.t.mutation(f.component.tasks.importTask, {
    workflow, owner, sourceId: "interrupted", startedBy: "task", fields: { item: "unfinished", machine: "machine" },
    at: { step: "calibrate", from: lineIdOf({ from: { event: "task" }, to: { step: "calibrate" } }) },
    enteredAt: Date.now(), notes: [],
  })
  expect((await f.counts()).budgets.agents.inUse).toBe(0)
  const before = await f.read(task)
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress")
  expect(await f.read(task)).toEqual(before)
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: false })
  const waiting = await f.create("task")
  expect(await f.take("calibrate", version, offers)).toBeNull()
  const resumed = await f.take("calibrate", "0.8.0")
  expect(resumed.task.id).toBe(task)
  expect(resumed.modelChoice).toBeUndefined()
  await f.t.mutation(f.component.worker.complete, { workflow, run: resumed.run, endState: "notUsable" })
  expect(await f.take("calibrate", "0.8.0")).toBeNull()
  await f.change()
  expect((await f.take("calibrate", version, offers)).task.id).toBe(waiting)
})

test("a rollback waits for grouped work to end and rejects mismatched workers after switching", async () => {
  const f = await fixture("rollback")
  await f.create("task")
  const waiting = await f.create("request")
  const { run } = (await f.t.mutation(f.component.worker.take, {
    worker: "machine", leaseMs: 60_000, steps: [{ workflow, step: "calibrate", modelChoice: {
      ...skillRefinement.graph.modelGroups!.drafting.choices[0]!, connector: "Fixture",
    } }],
  }))!
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress")
  await f.t.mutation(f.component.worker.complete, { workflow, run, endState: "notUsable" })
  await f.change()
  expect((await f.registered())?.package?.version).toBe("0.8.0")
  expect((await f.counts()).ends).toContainEqual({ end: "judgeNotCalibrated", tasks: 1 })
  expect(await f.take("calibrate", version, offers)).toBeNull()
  expect(await f.take("calibrate")).toBeNull()
  expect((await f.take("calibrate", "0.8.0")).task.id).toBe(waiting)
})

test("the recovery worker reports the pinned 0.7 package and never offers to start a pass or a timer", async () => {
  const calls: string[] = []
  const unexpected = () => { throw new Error("An idle recovery turn must not read files or run inference") }
  const result = await runManagedTurn({
    deployment: new URL("https://fixture.convex.cloud"), worker: "machine", token: async () => "fixture",
    cacheRoot: ".files/unused", filesForRun: unexpected, skillSync: unexpected,
    jev: { model: "fixture", apiKey: unexpected }, writer: { runsOn: "fixture", write: unexpected },
    request: (async (url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture")
      const call = JSON.parse(String(init?.body))
      calls.push(call.path)
      if (call.path === "workers:take") {
        expect(call.args).toEqual([{
          worker: "machine", leaseMs: 120_000, packageVersions: { skillRefinement: "0.7.0" },
          steps: ["classify", "draft", "choose", "ab", "judge", "install"].map(step => ({ workflow, step })),
        }])
      }
      return Response.json({ status: "success", value: call.path === "workers:budgets" ? [] : null })
    }) as typeof fetch,
  })
  expect(calls).toEqual(["workers:budgets", "workers:take"])
  expect(result.worked).toBe(false)
})

test("only an authorized, version-matched worker can offer local models and none grant remote access", async () => {
  const f = await fixture()
  await f.change()
  const id = await f.create("task")
  const before = await f.read(id)
  await expect(f.unauthorized()).rejects.toThrow()
  await expect(f.workerActivity()).rejects.toThrow("WorkflowAccessRefused")
  expect(await f.unmanaged()).toBeNull()
  expect((await f.activity()).modelGroups?.drafting.active).toBeNull()
  expect(await f.take("calibrate", "0.8.0", offers)).toBeNull()
  expect(await f.take("calibrate", version)).toBeNull()
  expect(await f.take("calibrate", version, offers.filter(one => one.resource !== "jev"))).toBeNull()
  expect(await f.take("calibrate", version, offers.map(one => ({ ...one, model: "unknown" })))).toBeNull()
  expect(await f.read(id)).toEqual(before)
  const available = offers.map(one => ({ ...one, available: one.resource !== "writer1" })).reverse()
  const taken = await f.take("calibrate", version, available)
  const writer = offers.find(one => one.resource === "writer2")!
  expect(taken.task.id).toBe(id)
  expect(taken.modelChoice).toEqual({ resource: "writer2", model: writer.model, connector: writer.connector })
  expect(Object.keys(taken.resources).sort()).toEqual(["jev", "writer2"])
  for (const resource of ["writer1", "writer2", "jev"]) {
    expect(await f.resource(taken.run, "calibrate", resource)).toMatchObject({ status: "refused" })
  }
  const records = await f.steps("calibrate")
  expect(records.page[0]?.modelChoice).toEqual({ model: writer.model, connector: writer.connector })
  await f.t.mutation(f.component.worker.complete, { workflow, run: taken.run, endState: "usable" })
  expect(await f.take("classify", version, offers.filter(one => one.resource !== "jev"))).toBeNull()
  const classifier = await f.take("classify", version, offers)
  expect(classifier.modelChoice).toMatchObject({ resource: "jev", model: "jev-latest" })
  expect(Object.keys(classifier.resources)).toEqual(["jev"])
  expect(await f.resource(classifier.run, "classify", "jev")).toMatchObject({ status: "refused" })
})

test("a second device cannot claim using another device's offer or bind the run to the supplied worker name", async () => {
  const f = await fixture()
  await f.change()
  expect(await f.take("calibrate", version, offers)).toBeNull()
  const id = await f.create("task")
  expect(await f.takeOnOtherDevice([])).toBeNull()
  const own = offers.map(offer => ({ ...offer, connector: "Second " + offer.resource }))
  const taken = await f.takeOnOtherDevice(own)
  expect(taken.task.id).toBe(id)
  expect(taken.modelChoice.connector).toBe("Second writer1")
  const state = await f.workerState()
  expect(state.bindings).toEqual([])
  expect(state.reports).toMatchObject([{ account: "member", device: "second", version }])
  expect(state.runs).toMatchObject([{ run: taken.run, device: "second" }])
  expect(state.claims).toMatchObject([{
    run: taken.run, connection: JSON.stringify(["worker", "member", "second"]), instance: "writer1",
  }])
  await expect(f.heartbeat(taken.run)).rejects.toThrow("RunNotYours")
  expect(await f.workerState()).toEqual(state)
})

test("a member sees the latest reading only for their account, and a saved reading cannot authorize work", async () => {
  const f = await fixture()
  await f.change()
  const now = Date.now()
  setSystemTime(now)
  expect(await f.take("calibrate", version, offers)).toBeNull()
  const own = await f.activity()
  expect(own.modelGroups?.drafting.active).toBe(0)
  expect(own.modelGroups?.drafting.choices[0]).toMatchObject({
    connector: "Fixture writer1", windows: [{ window: "Weekly", remainingPercent: 63 }],
  })
  const unrelated = await f.activity("other")
  expect(unrelated.modelGroups?.drafting.active).toBeNull()
  expect(unrelated.modelGroups?.drafting.choices[0].connector).toBeUndefined()
  expect(unrelated.modelGroups?.drafting.choices[0].windows).toBeNull()
  const id = await f.create("task")
  expect(await f.take("calibrate", version)).toBeNull()
  setSystemTime(now + 600_000)
  const expired = await f.activity()
  expect(expired.modelGroups?.drafting.active).toBeNull()
  expect(expired.modelGroups?.drafting.choices[0].connector).toBeUndefined()
  expect((await f.queued("calibrate"))[0]?.task).toBe(id)
})

test("a 0.8 worker can finish a queued step after an upgrade is held without receiving new model grants", async () => {
  const f = await fixture()
  const id = await f.create("task")
  const active = await f.t.mutation(f.component.worker.take, {
    worker: "machine", steps: [{ workflow, step: "calibrate" }], leaseMs: 60_000,
  })
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress")
  await f.t.mutation(f.component.worker.complete, { workflow, run: active!.run, endState: "usable" })
  const waiting = await f.create("request")
  await f.tick()
  const queue = await f.queued("requeueDue")
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress")
  expect(await f.take("calibrate", "0.8.0")).toBeNull()
  expect(await f.take("classify", version, offers)).toBeNull()
  expect(await f.take("requeueDue", "0.8.0")).toBeNull()
  const legacy = await f.take("classify", "0.8.0")
  expect(legacy.task.id).toBe(id)
  expect(legacy.modelChoice).toBeUndefined()
  expect(legacy.resources).toBeUndefined()
  await f.t.mutation(f.component.worker.complete, { workflow, run: legacy.run, endState: "failed" })
  await f.change()
  expect((await f.read(id))?.endedAs).toBe("failed")
  expect(await f.queued("requeueDue")).toEqual(queue)
  expect((await f.take("calibrate", version, offers)).task.id).toBe(waiting)
})

const waitingRoutes = [
  ["classify", "classified", "draft", 46],
  ["draft", "drafted", "choose", 4],
  ["draft", "draftAgain", "draft", 8],
  ["choose", "chosen", "retire", 4],
  ["retire", "retired", "ab", 24],
  ["ab", "written", "judge", 1],
] as const

// The release check reads file references. The worker checks each file's content before replay.
function pendingInput(step: string, endState: string, next: string, index: number) {
  const key = "item-" + index
  const sha = "a".repeat(64)
  const classified = {
    skill: "fixture", section: "test", sectionConfidence: 1, kind: "correction", kindConfidence: 1, jevModel: "jev-latest",
  }
  const draft = {
    skill: "fixture", file: "draft.json", sha, draftedOn: sha,
    candidates: [{ summary: "example", applies: true, why: "" }],
  }
  const names = ["item.md", "progress.json"]
  if (step !== "classify") names.push("draft.json")
  if (step === "ab" || step === "judge") names.push("replies.json")
  if (step === "judge") names.push("judged.json")
  return {
    sourceId: key, workflow, startedBy: "task", enteredAt: index + 1,
    at: { line: lineIdOf({ from: { step, endState }, to: { step: next } }) },
    fields: {
      item: key, machine: "machine", inputs: sha, progressSha: sha, round: 1, classified,
      ...(step !== "classify" && { draft }),
      ...(!["classify", "draft"].includes(step) && { chosenCases: ["case"] }),
      ...(step === "judge" && { ranked: { file: "judged.json", sha, winner: 1, why: "verified" } }),
    },
    files: names.map(name => ({ name, ref: key + "-" + name })), notes: [],
  }
}

test("registering 0.9.1 leaves all 87 compatible 0.8 queue entries in place, including delayed retries", async () => {
  const f = await fixture()
  expect((await f.registered())?.version).toBe("eb7880a6")
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true })
  const owner = await f.t.query(f.component.tasks.migrationOwner, { workflow })
  const lines: string[] = []
  let index = 0
  const now = Date.now()
  for (const [step, endState, next, count] of waitingRoutes) {
    lines.push(lineIdOf({ from: { step, endState }, to: { step: next } }))
    for (let i = 0; i < count; i++) {
      await f.t.mutation(f.component.tasks.importTask, {
        owner, ...pendingInput(step, endState, next, index++), notBefore: now + 3_600_000,
      })
    }
  }
  const snapshot = () => f.t.query(f.component.places.pendingForUpgrade, { workflow, lines })
  const before = await snapshot()
  expect(before).toHaveLength(87)
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: false })
  const entry = await f.create("task")
  await f.tick()
  const timer = await f.queued("requeueDue")
  expect(timer).toHaveLength(1)
  await f.change()
  expect((await f.registered())?.package?.version).toBe(version)
  expect(await snapshot()).toEqual(before)
  expect((await f.queued("calibrate"))[0]?.task).toBe(entry)
  expect(await f.queued("requeueDue")).toEqual(timer)
  expect(await f.take("draft", version, offers)).toBeNull()
  setSystemTime(now + 3_600_001)
  expect((await f.take("draft", version, offers)).task.id).toBe(before![0]!.task)
}, 30_000)

test("one incompatible checkpoint holds the whole 0.8 registration and preserves every queue", async () => {
  const f = await fixture()
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true })
  const owner = await f.t.query(f.component.tasks.migrationOwner, { workflow })
  const good = pendingInput("classify", "classified", "draft", 0)
  const bad = pendingInput("ab", "written", "judge", 1)
  bad.files = bad.files.filter(file => file.name !== "replies.json")
  for (const input of [good, bad]) await f.t.mutation(f.component.tasks.importTask, { owner, ...input })
  const snapshot = async () => ({
    registration: await f.registered(),
    counts: await f.counts(),
    workers: await f.workerState(),
    owner: await f.t.query(f.component.tasks.migrationOwner, { workflow }),
    queues: await f.t.query(f.component.places.pendingForUpgrade, { workflow, lines: [good.at.line, bad.at.line] }),
  })
  const before = await snapshot()
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress")
  expect((await f.registered())?.package?.version).toBe("0.8.0")
  expect(await snapshot()).toEqual(before)
})

test("Install stays on its original worker even when the ranked fields and file references are valid", async () => {
  const f = await fixture()
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true })
  const owner = await f.t.query(f.component.tasks.migrationOwner, { workflow })
  const input = pendingInput("judge", "winner", "install", 1)
  for (const definition of [deployed, skillRefinement]) {
    expect(Schema.decodeUnknownSync(definition.task.fields)(input.fields).ranked?.winner).toBe(1)
  }
  const task = await f.t.mutation(f.component.tasks.importTask, { owner, ...input })
  const before = await f.read(task)
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress")
  expect(await f.read(task)).toEqual(before)
})
