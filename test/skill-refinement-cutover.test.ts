import { expect, test } from "bun:test"
import { componentsGeneric } from "convex/server"
import { defineTestApp, type ComponentRegistration } from "convex-test"
import { Option, Schema } from "effect"
import { lineIdOf } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "workflow-component/component/_generated/component.js"
import * as events from "workflow-component/component/events.ts"
import * as places from "workflow-component/component/places.ts"
import platformSchema from "workflow-component/component/schema.ts"
import * as steps from "workflow-component/component/steps.ts"
import * as tasks from "workflow-component/component/tasks.ts"
import * as worker from "workflow-component/component/worker.ts"
import * as workflows from "workflow-component/component/workflows.ts"
import { workflowFunctions } from "jive-abstract-organization/app/index.js"
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"
import { skillRefinement as previous } from "previous-skill-refinement/workflows"
import { organization } from "../src/convex/organization"
import schema from "../src/convex/schema"
import { guardedRegistration } from "../src/convex/skillRefinementRegistration"
import * as workers from "../src/convex/workers"
import * as installation from "../src/convex/workflows"
import * as workflowView from "../src/convex/workflowView"
import { runManagedTurn } from "../src/recovery/skillRefinement"

const workflow = skillRefinement.name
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
const rollback = {
  ...installation,
  registerOne: guardedRegistration(previous),
  registerDefinition: workflowFunctions({
    workflowNames: [workflow], workflows: [previous], components: componentsGeneric(), connectors: { organization, installed: [] },
  }).registerOne,
}

async function fixture(direction: "upgrade" | "rollback" = "upgrade") {
  const app = defineTestApp({ schema, components: { skillRefinement: { register } } })
  const component = app.components.skillRefinement
  const { api, internal, createTest } = app.defineModules({
    workflows: direction === "upgrade" ? installation : rollback, workers, workflowView,
  })
  const t = createTest({ transactionLimits: true })
  const before = direction === "upgrade" ? previous : skillRefinement
  await t.mutation(component.workflows.register, { graph: before.graph, package: Option.getOrThrow(before.package), hooks })
  await t.mutation(component.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } })
  const device = t.withIdentity({
    issuer: "https://api.jive.sh", subject: "machine", organization, purpose: "work",
    device: "machine", deviceName: "machine", workflows: [workflow],
  })
  const take = (step: string, version?: string) => device.mutation(api.workers.take, {
    steps: [{ workflow, step }], leaseMs: 60_000, ...(version ? { packageVersions: { [workflow]: version } } : {}),
  })
  const create = (event: string) => t.mutation(component.tasks.create, {
    workflow, event, fields: { item: event, machine: "machine", earlierTries: true },
    files: [{ name: "item.md", ref: "feedback" }, { name: "earlier-tries.md", ref: "prior" }],
  })
  const queued = async (step: string) => (await t.query(component.places.tasksAt, {
    workflow, place: { inFrontOf: step }, paginationOpts: { cursor: null, numItems: 10 },
  })).page
  const tick = async () => {
    const { generation } = await t.query(component.tasks.migrationOwner, { workflow })
    await t.mutation(component.events.startTimerTurn, { workflow, event: "timer.5.minute", generation })
  }
  return {
    t, component, take, create, queued, tick,
    activity: () => t.withIdentity({ issuer: "https://api.jive.sh", subject: "member", organization, role: "member" })
      .query(api.workflowView.activityRuntime, { workflow, asOf: Date.now() }),
    change: () => t.mutation(internal.workflows.registerOne, { workflow, hooks }),
    read: (task: string) => t.query(component.tasks.get, { task }),
    counts: () => t.query(component.workflows.counts, { workflow }),
    registered: () => t.query(component.workflows.get, { workflow }),
  }
}

test("the published 0.7 queues, files, budgets and five-minute turn survive registration and only 0.8 can claim", async () => {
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
  expect((await f.registered())?.package?.version).toBe("0.7.0")
  expect(await f.take("calibrate", "0.8.0")).toBeNull()
  await f.change()
  const current = await f.registered()
  expect(current?.package?.version).toBe("0.8.0")
  expect(current?.graph.events).toContainEqual(expect.objectContaining({ kind: "timer", everyMs: 300_000 }))
  expect(current?.budgets).toEqual({ agents: 1, cpu: 1 })
  await f.tick()
  for (const step of ["calibrate", "requeueDue"]) {
    expect(await f.take(step)).toBeNull()
    expect(await f.take(step, "0.7.0")).toBeNull()
  }
  expect(await snapshot()).toEqual(before)
  const taken = await f.take("calibrate", "0.8.0")
  expect(taken.task.id).toBe(feedback)
  expect(Schema.decodeUnknownSync(skillRefinement.task.fields)(taken.task.fields)).toMatchObject({ item: "task", earlierTries: true })
  expect((await f.take("requeueDue", "0.8.0")).task.id).toBe(before[3][0]!.task)
})

test("0.7 work blocks registration until it finishes and keeps its A/B visit off both new 0.8 inputs", async () => {
  const f = await fixture()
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
    const { run } = await f.take(step, "0.7.0")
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
})

test("a rollback waits for 0.8 work to end and rejects mismatched workers after switching", async () => {
  const f = await fixture("rollback")
  await f.create("task")
  const waiting = await f.create("request")
  const { run } = await f.take("calibrate", "0.8.0")
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress")
  await f.t.mutation(f.component.worker.complete, { workflow, run, endState: "notUsable" })
  await f.change()
  expect((await f.registered())?.package?.version).toBe("0.7.0")
  expect((await f.counts()).ends).toContainEqual({ end: "judgeNotCalibrated", tasks: 1 })
  expect(await f.take("calibrate", "0.8.0")).toBeNull()
  expect(await f.take("calibrate")).toBeNull()
  expect((await f.take("calibrate", "0.7.0")).task.id).toBe(waiting)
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
